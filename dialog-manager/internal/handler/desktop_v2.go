package handler

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/gin-gonic/gin"

	"ihub-agents/dialog-manager/internal/execution"
	"ihub-agents/dialog-manager/internal/persist"
)

// Desktop 动态工具协议（shared/desktop-tools-v2.md「实施决定」）：
// DM 负责请求校验、凭据摘要化、冻结清单与摘要、事件绑定校验、动作路由与回执落库。
const (
	desktopV2ProtocolVersion      = 2
	maxDesktopV2ManifestBytes     = 64 << 10
	maxDesktopV2SchemaDepth       = 8
	maxDesktopV2JSONDepth         = 64
	maxDesktopV2WorkspaceChars    = 4096
	maxDesktopEventArgumentsBytes = 64 << 10
	maxDesktopV2RevisionChars     = 64
	maxDesktopV2DeviceIDChars     = 128
	minDesktopCredentialChars     = 32
	maxDesktopCredentialChars     = 128
	maxDesktopResultBytes         = 128 << 10
	desktopToolEventKey           = "desktop_tool"
)

var desktopToolNameRE = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
var remoteAddressRE = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9+.\-]*://`)

// 与 Platform validate_manifest 对齐：Schema 仅允许内联声明，拒绝引用、远程目标与可执行定义。
var forbiddenDesktopSchemaKeys = map[string]bool{
	"$ref": true, "$defs": true, "$id": true, "$schema": true, "$anchor": true,
	"$dynamicRef": true, "$dynamicAnchor": true, "$recursiveRef": true, "$recursiveAnchor": true,
	"script": true, "scripts": true, "code": true, "exec": true, "executable": true, "shell": true,
	"command": true, "endpoint": true, "url": true, "uri": true, "href": true, "remote": true,
	"handler": true, "module": true, "binary": true, "eval": true, "run": true,
}

var validDesktopSchemaTypes = map[string]bool{
	"object": true, "array": true, "string": true, "number": true,
	"integer": true, "boolean": true, "null": true,
}

type desktopV2Scope struct {
	DeviceDigest   string          `json:"device_digest"`
	DeviceID       string          `json:"device_id"`
	Workspace      string          `json:"workspace"`
	PermissionMode string          `json:"permission_mode"`
	ManifestDigest string          `json:"manifest_digest"`
	Tools          []desktopV2Tool `json:"tools"`
}

type desktopV2Tool struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters"`
	Risk        string          `json:"risk"`
	Execution   string          `json:"execution"`
	Revision    string          `json:"revision"`
}

type desktopV2Error struct {
	Status  int
	Code    int
	Message string
}

func (e *desktopV2Error) Error() string { return e.Message }

func desktopProtoErr(msg string) *desktopV2Error {
	return &desktopV2Error{Status: http.StatusBadRequest, Code: 10001, Message: msg}
}

func desktopForbidErr(msg string) *desktopV2Error {
	return &desktopV2Error{Status: http.StatusForbidden, Code: 11003, Message: msg}
}

func desktopAllowed(c *gin.Context) bool {
	f := c.GetHeader("X-User-Features")
	return hasFeature(f, "master_agent") && hasFeature(f, "master_agent.desktop_tools")
}

func deviceHash(device string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(device))) }

// validateDesktopInput 统一校验 Desktop 动态工具清单与设备凭据分离。
func (h *Handler) validateDesktopInput(c *gin.Context, req *chatInput) (*desktopV2Scope, bool) {
	scope, err := h.prepareDesktopV2(c, req)
	if err != nil {
		envelope(c, err.Status, err.Code, err.Message, nil)
		return nil, false
	}
	return scope, true
}

func (h *Handler) desktopAction(c *gin.Context, sid, user, kind string, a *actionSpec) {
	ev, ok := h.runs.Event(a.TargetID)
	rec, exists := h.runs.Get(ev.RunID)
	var decision routeDecision
	if !ok || !exists || !desktopAllowed(c) || user == "" || sid == "" || ev.SessionID != sid || ev.UserID != user ||
		rec.FinalStatus != "needs_client_execution" || !rec.CardConfirmed || ev.Payload["event_key"] != desktopToolEventKey ||
		json.Unmarshal(rec.DecisionJSON, &decision) != nil || decision.DesktopV2 == nil || decision.Target != "master_agent" {
		envelope(c, 403, 11003, "desktop event forbidden", nil)
		return
	}
	h.desktopActionV2(c, sid, user, kind, a, ev, rec, &decision)
}

func isDesktopRecoveryAction(actType string) bool {
	switch actType {
	case "approve", "reject", "client_execute", "client_result":
		return true
	}
	return false
}

func hasExtensionsDesktop(extensions map[string]json.RawMessage) bool {
	_, ok := extensions["desktop"]
	return ok
}

func isJSONNull(raw json.RawMessage) bool {
	return bytes.Equal(bytes.TrimSpace(raw), []byte("null"))
}

// looksLikeDesktopV2Declaration 判断 extensions.desktop 是否声明了 v2 协议字段。
// 未授权用户携带不含 v2 字段的旧式通用命名空间（如 {"mode":...}）保持原扩展语义透传，
// 授权用户或含 v2 字段/凭据的声明一律进入严格校验。
func looksLikeDesktopV2Declaration(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return true
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
		return true
	}
	for _, key := range []string{"version", "device_id", "workspace", "permission_mode", "tools"} {
		if _, ok := obj[key]; ok {
			return true
		}
	}
	return false
}

// prepareDesktopV2 校验并净化 v2 请求声明。返回 nil scope 表示请求未携带 v2 声明。
func (h *Handler) prepareDesktopV2(c *gin.Context, req *chatInput) (*desktopV2Scope, *desktopV2Error) {
	rawExt, hasExt := req.Extensions["desktop"]
	hasDevice := req.DesktopDevice != nil
	if hasExt && isJSONNull(rawExt) {
		// null 视为未声明；清掉该键避免把占位值当作清单透传。
		if len(req.Extensions) > 0 {
			sanitized := make(map[string]json.RawMessage, len(req.Extensions))
			for k, v := range req.Extensions {
				if k != "desktop" {
					sanitized[k] = v
				}
			}
			req.Extensions = sanitized
		}
		if hasDevice {
			return nil, desktopProtoErr("desktop_device requires extensions.desktop")
		}
		return nil, nil
	}
	declared := false
	if hasExt {
		if desktopAllowed(c) || hasDevice || looksLikeDesktopV2Declaration(rawExt) {
			declared = true
		}
	}
	if !declared {
		if hasDevice {
			return nil, desktopProtoErr("desktop_device requires extensions.desktop")
		}
		return nil, nil
	}
	if !hasDevice || *req.DesktopDevice == "" {
		return nil, desktopProtoErr("desktop device credential required")
	}
	if len(bytes.TrimSpace(rawExt)) > maxDesktopV2ManifestBytes {
		return nil, desktopProtoErr("desktop manifest exceeds 64 KiB")
	}
	if err := validateDesktopV2Version(rawExt); err != nil {
		return nil, desktopProtoErr(err.Error())
	}
	if !desktopAllowed(c) || normalizeResponseMode(req.ResponseMode) == "sync" {
		return nil, desktopForbidErr("desktop tools unavailable")
	}
	credential := *req.DesktopDevice
	if n := utf8.RuneCountInString(credential); n < minDesktopCredentialChars || n > maxDesktopCredentialChars {
		return nil, desktopProtoErr("desktop device credential must be 32-128 characters")
	}
	scope, err := parseDesktopV2Scope(rawExt, credential)
	if err != nil {
		return nil, desktopProtoErr(err.Error())
	}
	scope.DeviceDigest = deviceHash(credential)
	scope.ManifestDigest = desktopManifestDigest(scope)
	forwarded, err := json.Marshal(forwardedDesktopV2Manifest(scope))
	if err != nil {
		return nil, desktopProtoErr("desktop manifest encoding failed")
	}
	// 转发的 extensions.desktop 附加 manifest_digest 后仍须满足 64 KiB 上限。
	if len(bytes.TrimSpace(forwarded)) > maxDesktopV2ManifestBytes {
		return nil, desktopProtoErr("desktop manifest exceeds 64 KiB")
	}
	sanitized := make(map[string]json.RawMessage, len(req.Extensions))
	for k, v := range req.Extensions {
		if k == "desktop" {
			continue
		}
		sanitized[k] = v
	}
	sanitized["desktop"] = forwarded
	req.Extensions = sanitized
	return scope, nil
}

func validateDesktopV2Version(raw json.RawMessage) error {
	obj, err := decodeRawObject(raw)
	if err != nil {
		return errors.New("desktop manifest must be a JSON object")
	}
	rawVersion, ok := obj["version"]
	if !ok || !jsonNumberEquals(rawVersion, "2") {
		return errors.New("unsupported desktop tools version")
	}
	return nil
}

func parseDesktopV2Scope(raw json.RawMessage, credential string) (*desktopV2Scope, error) {
	obj, err := decodeRawObject(raw)
	if err != nil {
		return nil, errors.New("desktop manifest must be a JSON object")
	}
	allowed := map[string]bool{
		"version": true, "device_id": true, "workspace": true,
		"permission_mode": true, "tools": true,
	}
	for key := range obj {
		if !allowed[key] {
			return nil, fmt.Errorf("desktop manifest has unsupported field")
		}
	}
	if err := validateDesktopV2Version(raw); err != nil {
		return nil, err
	}
	deviceID, err := rawString(obj, "device_id", true)
	if err != nil {
		return nil, errors.New("desktop device_id must be a string")
	}
	if strings.TrimSpace(deviceID) == "" {
		return nil, errors.New("desktop device_id must be non-empty")
	}
	if n := utf8.RuneCountInString(deviceID); n < 1 || n > maxDesktopV2DeviceIDChars {
		return nil, errors.New("desktop device_id must be 1-128 characters")
	}
	if deviceID == credential {
		return nil, errors.New("desktop device_id must not equal device credential")
	}
	workspace, err := rawString(obj, "workspace", true)
	if err != nil {
		return nil, errors.New("desktop workspace must be a string")
	}
	if strings.TrimSpace(workspace) == "" || utf8.RuneCountInString(workspace) > maxDesktopV2WorkspaceChars {
		return nil, errors.New("desktop workspace must be non-empty and at most 4096 characters")
	}
	mode, err := rawString(obj, "permission_mode", true)
	if err != nil || !validDesktopPermissionMode(mode) {
		return nil, errors.New("desktop permission_mode is invalid")
	}
	toolsRaw, ok := obj["tools"]
	if !ok {
		return nil, errors.New("desktop tools are required")
	}
	var rawTools []json.RawMessage
	if err := json.Unmarshal(toolsRaw, &rawTools); err != nil || rawTools == nil {
		return nil, errors.New("desktop tools must be an array")
	}
	if len(rawTools) == 0 {
		return nil, errors.New("desktop tools must contain at least 1 definition")
	}
	scope := &desktopV2Scope{
		DeviceID: deviceID, Workspace: workspace, PermissionMode: mode,
		Tools: make([]desktopV2Tool, 0, len(rawTools)),
	}
	seen := make(map[string]bool, len(rawTools))
	for _, rawTool := range rawTools {
		tool, err := parseDesktopV2Tool(rawTool)
		if err != nil {
			return nil, err
		}
		if seen[tool.Name] {
			return nil, errors.New("desktop tool names must be unique")
		}
		seen[tool.Name] = true
		scope.Tools = append(scope.Tools, tool)
	}
	return scope, nil
}

func parseDesktopV2Tool(raw json.RawMessage) (desktopV2Tool, error) {
	var tool desktopV2Tool
	obj, err := decodeRawObject(raw)
	if err != nil {
		return tool, errors.New("desktop tool definition must be an object")
	}
	allowed := map[string]bool{"type": true, "function": true, "metadata": true}
	for key := range obj {
		if !allowed[key] {
			return tool, errors.New("desktop tool definition only allows type, function and metadata")
		}
	}
	typ, err := rawString(obj, "type", true)
	if err != nil || typ != "function" {
		return tool, errors.New("desktop tool type must be function")
	}
	fnRaw, ok := obj["function"]
	if !ok {
		return tool, errors.New("desktop tool function is required")
	}
	fnObj, err := decodeRawObject(fnRaw)
	if err != nil {
		return tool, errors.New("desktop tool function must be an object")
	}
	fnAllowed := map[string]bool{"name": true, "description": true, "parameters": true}
	for key := range fnObj {
		if !fnAllowed[key] {
			return tool, errors.New("desktop tool function only allows inline schema definition")
		}
	}
	name, err := rawString(fnObj, "name", true)
	if err != nil || !desktopToolNameRE.MatchString(name) {
		return tool, errors.New("desktop tool name must match ^[A-Za-z0-9_-]{1,64}$")
	}
	description := ""
	if _, hasDesc := fnObj["description"]; hasDesc {
		description, err = rawString(fnObj, "description", false)
		if err != nil {
			return tool, errors.New("desktop tool description must be a string")
		}
	}
	paramsRaw, ok := fnObj["parameters"]
	if !ok {
		return tool, errors.New("desktop tool parameters are required")
	}
	if err := validateDesktopV2Parameters(paramsRaw); err != nil {
		return tool, err
	}
	metaRaw, ok := obj["metadata"]
	if !ok {
		return tool, errors.New("desktop tool metadata is required")
	}
	metaObj, err := decodeRawObject(metaRaw)
	if err != nil {
		return tool, errors.New("desktop tool metadata must be an object")
	}
	metaAllowed := map[string]bool{"execution": true, "risk": true, "revision": true}
	for key := range metaObj {
		if !metaAllowed[key] {
			return tool, errors.New("desktop tool metadata only allows execution, risk and revision")
		}
	}
	execution, err := rawString(metaObj, "execution", true)
	if err != nil || execution != "desktop" {
		return tool, errors.New("desktop tool metadata execution must be desktop")
	}
	risk, err := rawString(metaObj, "risk", true)
	if err != nil || !validDesktopRisk(risk) {
		return tool, errors.New("desktop tool metadata risk is invalid")
	}
	revision, err := rawString(metaObj, "revision", true)
	if err != nil {
		return tool, errors.New("desktop tool metadata revision must be a string")
	}
	if n := utf8.RuneCountInString(revision); n < 1 || n > maxDesktopV2RevisionChars {
		return tool, errors.New("desktop tool metadata revision must be 1-64 characters")
	}
	return desktopV2Tool{
		Name: name, Description: description, Parameters: append(json.RawMessage(nil), paramsRaw...),
		Risk: risk, Execution: execution, Revision: revision,
	}, nil
}

func validDesktopPermissionMode(mode string) bool {
	switch mode {
	case "write_approval", "auto_review", "full_access":
		return true
	}
	return false
}

func validDesktopRisk(risk string) bool {
	switch risk {
	case "read", "write", "execute":
		return true
	}
	return false
}

func desktopRiskRank(risk string) int {
	switch risk {
	case "read":
		return 1
	case "write":
		return 2
	case "execute":
		return 3
	}
	return 0
}

// stricterDesktopRisk 取声明风险与冻结清单风险的更严格者，禁止事件降级真实风险。
func stricterDesktopRisk(eventRisk, frozenRisk string) string {
	if desktopRiskRank(eventRisk) >= desktopRiskRank(frozenRisk) {
		return eventRisk
	}
	return frozenRisk
}

func validateDesktopV2Parameters(raw json.RawMessage) error {
	value, err := decodeJSONUseNumber(raw)
	if err != nil {
		return errors.New("desktop tool parameters must be valid JSON")
	}
	root, ok := value.(map[string]any)
	if !ok {
		return errors.New("desktop tool parameters must be a JSON object")
	}
	if typ, _ := root["type"].(string); typ != "object" {
		return errors.New("desktop tool parameters root type must be object")
	}
	return validateInlineSchema(root, 1, 1)
}

// validateInlineSchema 限制内联 JSON Schema：嵌套深度 ≤8，禁止引用/远程地址/可执行定义，
// 并对任意嵌套值做绝对深度保护。schemaDepth 仅对子 Schema 递增，避免把 properties 等容器误算一层。
func validateInlineSchema(node any, schemaDepth, jsonDepth int) error {
	if schemaDepth > maxDesktopV2SchemaDepth {
		return errors.New("desktop tool schema nesting exceeds 8 levels")
	}
	if jsonDepth > maxDesktopV2JSONDepth {
		return errors.New("desktop tool schema nesting exceeds supported depth")
	}
	if node == nil {
		return errors.New("desktop tool schema node must be an object or boolean")
	}
	switch v := node.(type) {
	case bool:
		return nil
	case map[string]any:
		for key, child := range v {
			if forbiddenDesktopSchemaKeys[key] {
				return fmt.Errorf("desktop tool schema uses forbidden keyword: %s", key)
			}
			if s, ok := child.(string); ok && looksLikeRemoteAddress(s) {
				return errors.New("desktop tool schema must not contain remote addresses")
			}
			switch key {
			case "properties", "patternProperties", "dependentSchemas":
				sub, ok := child.(map[string]any)
				if !ok {
					return fmt.Errorf("desktop tool schema %s must be an object", key)
				}
				for _, childSchema := range sub {
					if err := validateInlineSchema(childSchema, schemaDepth+1, jsonDepth+2); err != nil {
						return err
					}
				}
			case "items", "additionalProperties", "additionalItems", "not", "contains", "if", "then", "else",
				"propertyNames", "unevaluatedProperties", "unevaluatedItems":
				if arr, ok := child.([]any); ok && key == "items" {
					for _, item := range arr {
						if err := validateInlineSchema(item, schemaDepth+1, jsonDepth+2); err != nil {
							return err
						}
					}
					continue
				}
				if isSchemaNode(child) {
					if err := validateInlineSchema(child, schemaDepth+1, jsonDepth+1); err != nil {
						return err
					}
					continue
				}
				return fmt.Errorf("desktop tool schema %s must be a schema object or boolean", key)
			case "allOf", "anyOf", "oneOf", "prefixItems":
				arr, ok := child.([]any)
				if !ok {
					return fmt.Errorf("desktop tool schema %s must be an array", key)
				}
				for _, item := range arr {
					if err := validateInlineSchema(item, schemaDepth+1, jsonDepth+2); err != nil {
						return err
					}
				}
			case "dependencies":
				dep, ok := child.(map[string]any)
				if !ok {
					return errors.New("desktop tool schema dependencies must be an object")
				}
				for _, depVal := range dep {
					if sub, ok := depVal.(map[string]any); ok {
						if err := validateInlineSchema(sub, schemaDepth+1, jsonDepth+2); err != nil {
							return err
						}
						continue
					}
					arr, ok := depVal.([]any)
					if !ok {
						return errors.New("invalid desktop tool schema dependency")
					}
					for _, name := range arr {
						if _, ok := name.(string); !ok {
							return errors.New("invalid desktop tool schema dependency")
						}
					}
				}
			case "required":
				arr, ok := child.([]any)
				if !ok {
					return errors.New("desktop tool schema required must be an array of strings")
				}
				for _, name := range arr {
					if _, ok := name.(string); !ok {
						return errors.New("desktop tool schema required must be an array of strings")
					}
				}
			case "type":
				if s, ok := child.(string); ok {
					if !validDesktopSchemaTypes[s] {
						return errors.New("desktop tool schema has invalid type")
					}
					continue
				}
				arr, ok := child.([]any)
				if !ok || len(arr) == 0 {
					return errors.New("desktop tool schema has invalid type")
				}
				for _, item := range arr {
					t, ok := item.(string)
					if !ok || !validDesktopSchemaTypes[t] {
						return errors.New("desktop tool schema has invalid type")
					}
				}
			case "enum":
				arr, ok := child.([]any)
				if !ok {
					return errors.New("desktop tool schema enum must be an array")
				}
				for _, item := range arr {
					if err := scanSchemaLiteral(item, jsonDepth+1); err != nil {
						return err
					}
				}
			default:
				if err := scanSchemaLiteral(child, jsonDepth+1); err != nil {
					return err
				}
			}
		}
		return nil
	default:
		return errors.New("desktop tool schema must be an object or boolean")
	}
}

func isSchemaNode(v any) bool {
	switch v.(type) {
	case map[string]any, bool:
		return true
	}
	return false
}

// scanSchemaLiteral 扫描注解/默认值等字面量中的远程地址与绝对深度。
func scanSchemaLiteral(node any, jsonDepth int) error {
	if jsonDepth > maxDesktopV2JSONDepth {
		return errors.New("desktop tool schema nesting exceeds supported depth")
	}
	switch v := node.(type) {
	case nil:
		return nil
	case string:
		if looksLikeRemoteAddress(v) {
			return errors.New("desktop tool schema must not contain remote addresses")
		}
		return nil
	case bool, json.Number, float64:
		return nil
	case []any:
		for _, item := range v {
			if err := scanSchemaLiteral(item, jsonDepth+1); err != nil {
				return err
			}
		}
		return nil
	case map[string]any:
		for _, child := range v {
			if err := scanSchemaLiteral(child, jsonDepth+1); err != nil {
				return err
			}
		}
		return nil
	default:
		return nil
	}
}

func looksLikeRemoteAddress(s string) bool {
	trimmed := strings.TrimSpace(s)
	if trimmed == "" {
		return false
	}
	if strings.HasPrefix(trimmed, "//") {
		return true
	}
	return remoteAddressRE.MatchString(trimmed)
}

func decodeRawObject(raw json.RawMessage) (map[string]json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, errors.New("not a JSON object")
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
		return nil, errors.New("invalid JSON object")
	}
	return obj, nil
}

func rawString(obj map[string]json.RawMessage, key string, required bool) (string, error) {
	raw, ok := obj[key]
	if !ok {
		if required {
			return "", errors.New("missing field")
		}
		return "", nil
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return "", errors.New("not a string")
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err != nil {
		return "", errors.New("not a string")
	}
	return s, nil
}

func jsonNumberEquals(raw json.RawMessage, want string) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] == '"' {
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return false
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return false
	}
	num, ok := v.(json.Number)
	return ok && num.String() == want
}

func decodeJSONUseNumber(raw []byte) (any, error) {
	dec := json.NewDecoder(bytes.NewReader(bytes.TrimSpace(raw)))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, err
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return nil, errors.New("trailing JSON data")
	}
	return v, nil
}

// desktopManifestDigest 是 DM 唯一的 manifest_digest 实现：字段顺序固定，
// parameters 保留客户端原始字节（原始声明中的空白不被规范化）。
func desktopManifestDigest(scope *desktopV2Scope) string {
	var b bytes.Buffer
	b.WriteString(`{"permission_mode":`)
	b.WriteString(canonicalJSONString(scope.PermissionMode))
	b.WriteString(`,"tools":[`)
	for i, tool := range scope.Tools {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(`{"description":`)
		b.WriteString(canonicalJSONString(tool.Description))
		b.WriteString(`,"execution":`)
		b.WriteString(canonicalJSONString(tool.Execution))
		b.WriteString(`,"name":`)
		b.WriteString(canonicalJSONString(tool.Name))
		b.WriteString(`,"parameters":`)
		b.Write(bytes.TrimSpace(tool.Parameters))
		b.WriteString(`,"revision":`)
		b.WriteString(canonicalJSONString(tool.Revision))
		b.WriteString(`,"risk":`)
		b.WriteString(canonicalJSONString(tool.Risk))
		b.WriteByte('}')
	}
	b.WriteString(`],"workspace":`)
	b.WriteString(canonicalJSONString(scope.Workspace))
	b.WriteByte('}')
	sum := sha256.Sum256(b.Bytes())
	return "sha256:" + hex.EncodeToString(sum[:])
}

func canonicalJSONString(s string) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(s); err != nil {
		raw, _ := json.Marshal(s)
		return string(raw)
	}
	return strings.TrimSuffix(buf.String(), "\n")
}

// validDesktopArgsHash 校验审批摘要格式：sha256: 加 64 位小写十六进制。
// 摘要覆盖的字段由 Platform 保证，DM 只要求格式合法且与客户端批准值一致。
func validDesktopArgsHash(value string) bool {
	const prefix = "sha256:"
	if !strings.HasPrefix(value, prefix) {
		return false
	}
	digest := value[len(prefix):]
	if len(digest) != 64 {
		return false
	}
	for i := 0; i < len(digest); i++ {
		ch := digest[i]
		if (ch < '0' || ch > '9') && (ch < 'a' || ch > 'f') {
			return false
		}
	}
	return true
}

type forwardedDesktopV2 struct {
	Version        int                    `json:"version"`
	DeviceID       string                 `json:"device_id"`
	Workspace      string                 `json:"workspace"`
	PermissionMode string                 `json:"permission_mode"`
	ManifestDigest string                 `json:"manifest_digest"`
	Tools          []forwardedDesktopTool `json:"tools"`
}

type forwardedDesktopTool struct {
	Type     string                   `json:"type"`
	Function forwardedDesktopFunction `json:"function"`
	Metadata forwardedDesktopMetadata `json:"metadata"`
}

type forwardedDesktopFunction struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters"`
}

type forwardedDesktopMetadata struct {
	Execution string `json:"execution"`
	Risk      string `json:"risk"`
	Revision  string `json:"revision"`
}

// forwardedDesktopV2Manifest 重建校验后的清单并附加 manifest_digest，不包含设备凭据。
func forwardedDesktopV2Manifest(scope *desktopV2Scope) forwardedDesktopV2 {
	out := forwardedDesktopV2{
		Version: desktopV2ProtocolVersion, DeviceID: scope.DeviceID,
		Workspace: scope.Workspace, PermissionMode: scope.PermissionMode,
		ManifestDigest: scope.ManifestDigest,
		Tools:          make([]forwardedDesktopTool, 0, len(scope.Tools)),
	}
	for _, tool := range scope.Tools {
		out.Tools = append(out.Tools, forwardedDesktopTool{
			Type: "function",
			Function: forwardedDesktopFunction{
				Name: tool.Name, Description: tool.Description,
				Parameters: append(json.RawMessage(nil), tool.Parameters...),
			},
			Metadata: forwardedDesktopMetadata{Execution: tool.Execution, Risk: tool.Risk, Revision: tool.Revision},
		})
	}
	return out
}

func findDesktopV2Tool(scope *desktopV2Scope, name string) (desktopV2Tool, bool) {
	for _, tool := range scope.Tools {
		if tool.Name == name {
			return tool, true
		}
	}
	return desktopV2Tool{}, false
}

// validateDesktopV2Result 校验回执 result 形状与 128 KiB 上限。
func validateDesktopV2Result(result map[string]any) error {
	if result == nil {
		return errors.New("result must be an object")
	}
	if result["rejected"] != nil {
		return errors.New("result must not carry rejected")
	}
	ok, isBool := result["ok"].(bool)
	if !isBool {
		return errors.New("result.ok must be boolean")
	}
	if ok {
		if _, exists := result["data"]; !exists {
			return errors.New("result.data required when ok=true")
		}
		if rawUnknown, exists := result["unknown"]; exists {
			unknown, isBool := rawUnknown.(bool)
			if !isBool || unknown {
				return errors.New("result.unknown not allowed when ok=true")
			}
		}
	} else {
		errMsg, isStr := result["error"].(string)
		if !isStr || strings.TrimSpace(errMsg) == "" {
			return errors.New("result.error required when ok=false")
		}
		if rawUnknown, exists := result["unknown"]; exists {
			if _, isBool := rawUnknown.(bool); !isBool {
				return errors.New("result.unknown must be boolean")
			}
		}
	}
	if v, exists := result["duration_ms"]; exists {
		if !isJSONNumber(v) || jsonNumberNonNegative(v) == false {
			return errors.New("result.duration_ms must be a non-negative number")
		}
	}
	if v, exists := result["truncated"]; exists {
		if _, isBool := v.(bool); !isBool {
			return errors.New("result.truncated must be boolean")
		}
	}
	if v, exists := result["exit_code"]; exists && v != nil {
		if !isJSONNumber(v) {
			return errors.New("result.exit_code must be a number")
		}
	}
	raw, _ := json.Marshal(result)
	if len(raw) > maxDesktopResultBytes {
		return errors.New("result exceeds 128 KiB")
	}
	return nil
}

func isJSONNumber(v any) bool {
	switch v.(type) {
	case json.Number, float64, float32, int, int64, int32:
		return true
	}
	return false
}

func jsonNumberNonNegative(v any) bool {
	switch n := v.(type) {
	case json.Number:
		f, err := n.Float64()
		return err == nil && f >= 0
	case float64:
		return n >= 0
	case float32:
		return n >= 0
	case int:
		return n >= 0
	case int64:
		return n >= 0
	case int32:
		return n >= 0
	}
	return false
}

// verifyDesktopV2Lineage 校验事件所属 run 及其父链共享同一冻结清单与身份归属。
func (h *Handler) verifyDesktopV2Lineage(rec execution.RunRecord, scope *desktopV2Scope) bool {
	if scope == nil || scope.ManifestDigest == "" || scope.DeviceDigest == "" {
		return false
	}
	seen := map[string]bool{}
	cur := rec
	for i := 0; i < 64; i++ {
		curID := cur.RunID
		if curID == "" {
			return false
		}
		if seen[curID] {
			return false
		}
		seen[curID] = true
		if cur.UserID != rec.UserID || cur.SessionID != rec.SessionID {
			return false
		}
		var decision routeDecision
		if len(cur.DecisionJSON) > 0 {
			if err := json.Unmarshal(cur.DecisionJSON, &decision); err != nil {
				return false
			}
		}
		if decision.DesktopV2 == nil || decision.DesktopV2.ManifestDigest != scope.ManifestDigest ||
			decision.DesktopV2.DeviceDigest != scope.DeviceDigest {
			return false
		}
		if cur.ParentRunID == "" {
			return true
		}
		parent, ok := h.runs.Get(cur.ParentRunID)
		if !ok {
			return false
		}
		cur = parent
	}
	return false
}

// desktopActionV2 处理 v2 桌面事件动作：read -> client_execute，write/execute -> approve（校验 args_hash），
// 拒绝 -> reject，回执 -> client_result；全部基于持久化事件与冻结清单校验，禁止用回执参数替换原调用。
func (h *Handler) desktopActionV2(c *gin.Context, sid, user, kind string, a *actionSpec, ev execution.Event, rec execution.RunRecord, decision *routeDecision) {
	scope := decision.DesktopV2
	if scope == nil || rec.SessionID != sid || rec.UserID != user ||
		!h.verifyDesktopV2Lineage(rec, scope) {
		envelope(c, 403, 11003, "desktop binding mismatch", nil)
		return
	}
	deviceRaw, _ := a.Payload["device"].(string)
	if deviceRaw == "" || deviceHash(deviceRaw) != scope.DeviceDigest {
		envelope(c, 403, 11003, "desktop binding mismatch", nil)
		return
	}
	name := strOf(ev.Payload, "name")
	tool, found := findDesktopV2Tool(scope, name)
	if !found {
		envelope(c, 403, 11003, "desktop binding mismatch", nil)
		return
	}
	toolCallID := strOf(ev.Payload, "tool_call_id")
	eventRevision := strOf(ev.Payload, "revision")
	eventDigest := strOf(ev.Payload, "manifest_digest")
	eventRisk := strOf(ev.Payload, "risk")
	if toolCallID == "" || eventRevision != tool.Revision || eventDigest != scope.ManifestDigest ||
		!validDesktopRisk(eventRisk) {
		envelope(c, 403, 11003, "desktop binding mismatch", nil)
		return
	}
	if evWorkspace, hasWorkspace := ev.Payload["workspace"]; hasWorkspace {
		ws, _ := evWorkspace.(string)
		if ws != scope.Workspace {
			envelope(c, 403, 11003, "desktop binding mismatch", nil)
			return
		}
	}
	eventMode := firstNonEmpty(strOf(ev.Payload, "permission_mode"), strOf(ev.Payload, "mode"))
	if eventMode != "" && eventMode != scope.PermissionMode {
		envelope(c, 403, 11003, "desktop binding mismatch", nil)
		return
	}
	if execName := strOf(ev.Payload, "execution"); execName != "" && execName != tool.Execution {
		envelope(c, 403, 11003, "desktop binding mismatch", nil)
		return
	}
	arguments, argsOK := ev.Payload["arguments"].(map[string]any)
	if !argsOK {
		envelope(c, 403, 11003, "desktop binding mismatch", nil)
		return
	}
	if rawArgs, err := json.Marshal(arguments); err != nil || len(rawArgs) > maxDesktopEventArgumentsBytes {
		envelope(c, 403, 11003, "desktop binding mismatch", nil)
		return
	}
	// args_hash 由 Platform 计算并随事件持久化。DM 只把它当作审批绑定标识，不重复实现规范化算法：
	// Go 与 Python 的 JSON 规范化在数字和个别转义上并不等价，重复实现会让合法审批被误拒。
	persistedHash := strOf(ev.Payload, "args_hash")
	if !validDesktopArgsHash(persistedHash) {
		envelope(c, 403, 11003, "desktop binding mismatch", nil)
		return
	}
	effectiveRisk := stricterDesktopRisk(eventRisk, tool.Risk)

	var result map[string]any
	switch kind {
	case "reject":
		if ev.Result["rejected"] == true {
			result = ev.Result
		} else {
			_, already, err := h.runs.ClaimDesktop(ev.EventID, sid, user, kind)
			if persist.IsError(err) {
				envelope(c, 503, 10003, "desktop claim persistence unavailable", nil)
				return
			}
			if err != nil || already {
				envelope(c, 409, 13005, "desktop event already claimed or unavailable", nil)
				return
			}
			result = map[string]any{"ok": false, "rejected": true, "error": "user rejected desktop operation"}
		}
	case "client_result":
		rawResult, hasResult := a.Payload["result"]
		resObj, ok := rawResult.(map[string]any)
		if !hasResult || !ok {
			envelope(c, 400, 10001, "invalid desktop result", nil)
			return
		}
		if err := validateDesktopV2Result(resObj); err != nil {
			envelope(c, 400, 10001, "invalid desktop result", nil)
			return
		}
		if ev.ClaimedBy != user || (ev.Status != "processing" && ev.Status != "succeeded" && ev.Status != "failed") {
			envelope(c, 400, 10001, "invalid desktop result", nil)
			return
		}
		result = resObj
	case "client_execute", "approve":
		if effectiveRisk == "read" {
			if kind != "client_execute" {
				envelope(c, 403, 11003, "desktop approval required", nil)
				return
			}
		} else {
			if kind != "approve" || a.ArgsHash == "" || a.ArgsHash != persistedHash {
				envelope(c, 403, 11003, "desktop approval required", nil)
				return
			}
		}
		claimed, already, err := h.runs.ClaimDesktop(ev.EventID, sid, user, kind)
		if persist.IsError(err) {
			envelope(c, 503, 10003, "desktop claim persistence unavailable", nil)
			return
		}
		if err != nil || already {
			envelope(c, 409, 13005, "desktop event already claimed or unavailable", nil)
			return
		}
		envelope(c, 200, 0, "ok", gin.H{"granted": true, "event": claimed.Payload, "operation_id": claimed.OperationID, "event_id": ev.EventID, "session_id": sid})
		return
	default:
		envelope(c, 403, 11003, "desktop event forbidden", nil)
		return
	}

	done, _, err := h.runs.CompleteEvent(ev.EventID, user, result)
	if err != nil {
		switch {
		case persist.IsError(err):
			envelope(c, 503, 10003, "desktop result unavailable", nil)
		case errors.Is(err, execution.ErrForbidden):
			envelope(c, 403, 11003, "desktop binding mismatch", nil)
		case errors.Is(err, execution.ErrNotPending):
			envelope(c, 409, 13005, "desktop event already claimed or unavailable", nil)
		default:
			envelope(c, 404, 10002, "desktop event not found", nil)
		}
		return
	}
	h.resumeBlockingEvent(done)
	if parent, ok := h.runs.Get(ev.RunID); !ok || !parent.ResumedOnce {
		// 容量不足时结果与 ResumePending 已同事务落库，由释放回调/后续重试按父轮次补发。
		envelope(c, 503, 10003, "retry desktop result", nil)
		return
	}
	data := gin.H{
		"event_id": ev.EventID, "session_id": sid,
		"status": "client_result_recorded", "event_status": done.Status,
		"result": done.Result,
	}
	envelope(c, 200, 0, "ok", data)
}
