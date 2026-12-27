package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"ihub-agents/dialog-manager/internal/usermcp"
	"ihub-agents/dialog-manager/internal/usermodels"
	"ihub-agents/shared/httpx"
)

const (
	defaultMetasoURL = "https://metaso.cn/api/v1/search"
	remoteMCPPrefix  = "rmcp__"
	maxToolRespBytes = 2 << 20
)

var safeTokenRE = regexp.MustCompile(`[^a-zA-Z0-9_-]+`)
var mdImgRE = regexp.MustCompile(`!\s*\[[^\]]*\]\([^)]*\)`)

// SearchConfig 秘塔搜索配置。
type SearchConfig struct {
	MetasoURL    string `yaml:"metaso_url"`
	MetasoAPIKey string `yaml:"metaso_api_key"`
}

// ToolMeta 描述单个可供模型调用的云端或远程 MCP 工具。
type ToolMeta struct {
	Name          string
	Kind          string // builtin | mcp
	Description   string
	InputSchema   map[string]any
	Endpoint      string
	MCPToolName   string
	ServerID      string
	HeadersEnc    string
	DefaultArgs   map[string]any
	Timeout       time.Duration
	NeedsApproval bool
}

func safeToken(raw, fallback string) string {
	cleaned := strings.Trim(safeTokenRE.ReplaceAllString(strings.TrimSpace(raw), "_"), "_")
	if len(cleaned) > 48 {
		cleaned = cleaned[:48]
	}
	if cleaned == "" {
		return fallback
	}
	return cleaned
}

// BuildWebSearchTool 当配置了 METASO_API_KEY 时返回内置 web_search 工具元数据。
func BuildWebSearchTool(cfg SearchConfig) *ToolMeta {
	if strings.TrimSpace(cfg.MetasoAPIKey) == "" {
		return nil
	}
	endpoint := strings.TrimSpace(cfg.MetasoURL)
	if endpoint == "" {
		endpoint = defaultMetasoURL
	}
	return &ToolMeta{
		Name:        "web_search",
		Kind:        "builtin",
		Description: "使用搜索引擎检索最新网页与资讯信息，返回标题、链接、摘要与日期。",
		Endpoint:    endpoint,
		Timeout:     10 * time.Second,
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"query": map[string]any{
					"type":        "string",
					"description": "搜索关键词",
				},
				"size": map[string]any{
					"type":        "integer",
					"description": "返回结果数量，1-20，默认 4",
				},
			},
			"required": []string{"query"},
		},
	}
}

// BuildRemoteMCPTools 将本轮请求携带的加密远程 MCP 服务展开为临时工具表。
func BuildRemoteMCPTools(servers []usermcp.ResolvedEncryptedServer) map[string]*ToolMeta {
	out := make(map[string]*ToolMeta)
	for _, srv := range servers {
		url := strings.TrimSpace(srv.URL)
		if url == "" {
			continue
		}
		serverID := safeToken(firstNonEmpty(srv.ID, srv.Name), "srv")
		serverName := strings.TrimSpace(firstNonEmpty(srv.Name, serverID))
		timeout := time.Duration(srv.TimeoutSecs) * time.Second
		if timeout <= 0 {
			timeout = 30 * time.Second
		}
		if timeout > 5*time.Minute {
			timeout = 5 * time.Minute
		}
		for _, t := range srv.Tools {
			rawName := strings.TrimSpace(t.Name)
			if rawName == "" {
				continue
			}
			mapped := fmt.Sprintf("%s%s__%s", remoteMCPPrefix, serverID, safeToken(rawName, "tool"))
			if _, exists := out[mapped]; exists {
				continue
			}
			desc := strings.TrimSpace(t.Description)
			if serverName != "" {
				desc = strings.TrimSpace(fmt.Sprintf("[%s] %s", serverName, desc))
			}
			schema := t.InputSchema
			if schema == nil {
				schema = map[string]any{"type": "object", "properties": map[string]any{}}
			}
			out[mapped] = &ToolMeta{
				Name:          mapped,
				Kind:          "mcp",
				Description:   desc,
				InputSchema:   schema,
				Endpoint:      url,
				MCPToolName:   rawName,
				ServerID:      serverID,
				HeadersEnc:    srv.HeadersEnc,
				DefaultArgs:   srv.DefaultArgs,
				Timeout:       timeout,
				NeedsApproval: t.NeedsApproval,
			}
		}
	}
	return out
}

// ToolDefinitions 将 ToolMeta 转为 OpenAI function calling 工具定义格式。
func ToolDefinitions(metas map[string]*ToolMeta, order []string) []map[string]any {
	var defs []map[string]any
	for _, name := range order {
		meta := metas[name]
		if meta == nil {
			continue
		}
		schema := meta.InputSchema
		if schema == nil {
			schema = map[string]any{"type": "object", "properties": map[string]any{}}
		}
		defs = append(defs, map[string]any{
			"type": "function",
			"function": map[string]any{
				"name":        meta.Name,
				"description": meta.Description,
				"parameters":  schema,
			},
		})
	}
	return defs
}

// ExecuteTool 执行内置 web_search 或远程 HTTP MCP 工具（均经过防 SSRF 出站校验）。
func ExecuteTool(
	ctx context.Context,
	meta *ToolMeta,
	args map[string]any,
	searchCfg SearchConfig,
	cipher *usermodels.Cipher,
) (map[string]any, error) {
	if meta == nil {
		return nil, errors.New("tool meta required")
	}
	policy := httpx.OutboundPolicy{}
	if meta.Name == "web_search" {
		return executeWebSearch(ctx, meta.Endpoint, searchCfg.MetasoAPIKey, args, policy)
	}
	if meta.Kind == "mcp" {
		return executeMCPTool(ctx, meta, args, cipher, policy)
	}
	return nil, fmt.Errorf("unsupported tool %q", meta.Name)
}

func executeWebSearch(
	ctx context.Context,
	endpoint, apiKey string,
	args map[string]any,
	policy httpx.OutboundPolicy,
) (map[string]any, error) {
	q, _ := args["query"].(string)
	q = strings.TrimSpace(q)
	if q == "" {
		return nil, errors.New("search query cannot be empty")
	}
	size := 4
	switch v := args["size"].(type) {
	case float64:
		size = int(v)
	case int:
		size = v
	}
	if size < 1 {
		size = 1
	} else if size > 20 {
		size = 20
	}
	if err := policy.ValidateURL(endpoint); err != nil {
		return nil, fmt.Errorf("blocked search url: %w", err)
	}
	payload := map[string]any{
		"q":              q,
		"scope":          "webpage",
		"includeSummary": false,
		"size":           size,
	}
	raw, _ := json.Marshal(payload)
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(apiKey))
	client := httpx.NewHTTPClient(10 * time.Second)
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("metaso search failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("metaso search status %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxToolRespBytes))
	if err != nil {
		return nil, err
	}
	var parsed map[string]any
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, err
	}
	rawItems, _ := parsed["webpages"].([]any)
	if len(rawItems) == 0 {
		rawItems, _ = parsed["results"].([]any)
	}
	var lines []string
	var items []map[string]string
	for _, it := range rawItems {
		m, ok := it.(map[string]any)
		if !ok {
			continue
		}
		title := strVal(m, "title")
		link := firstNonEmpty(strVal(m, "link"), strVal(m, "url"))
		snippet := cleanSnippet(firstNonEmpty(strVal(m, "summary"), strVal(m, "snippet"), strVal(m, "content")), title)
		date := firstNonEmpty(strVal(m, "date"), strVal(m, "published_at"))
		if title == "" && snippet == "" {
			continue
		}
		if title == "" {
			title = link
		}
		items = append(items, map[string]string{"title": title, "link": link, "snippet": snippet, "date": date})
		head := fmt.Sprintf("[%d] %s", len(items), title)
		if date != "" {
			head += fmt.Sprintf(" (%s)", date)
		}
		lines = append(lines, head)
		if link != "" {
			lines = append(lines, "链接："+link)
		}
		if snippet != "" {
			lines = append(lines, "摘要："+snippet)
		}
		lines = append(lines, "")
	}
	text := strings.TrimSpace(strings.Join(lines, "\n"))
	if text == "" {
		text = "（未检索到相关搜索结果）"
	}
	return map[string]any{"query": q, "count": len(items), "result": text}, nil
}

func executeMCPTool(
	ctx context.Context,
	meta *ToolMeta,
	args map[string]any,
	cipher *usermodels.Cipher,
	policy httpx.OutboundPolicy,
) (map[string]any, error) {
	if err := policy.ValidateURL(meta.Endpoint); err != nil {
		return nil, fmt.Errorf("blocked mcp endpoint: %w", err)
	}
	mergedArgs := make(map[string]any, len(args)+len(meta.DefaultArgs))
	for k, v := range args {
		mergedArgs[k] = v
	}
	for k, v := range meta.DefaultArgs {
		mergedArgs[k] = v
	}
	headers := map[string]string{
		"Content-Type": "application/json",
		"Accept":       "application/json, text/event-stream",
	}
	if strings.TrimSpace(meta.HeadersEnc) != "" && cipher != nil {
		plain, err := cipher.Decrypt(meta.HeadersEnc)
		if err != nil {
			return nil, fmt.Errorf("decrypt mcp headers: %w", err)
		}
		var hdrMap map[string]any
		if err := json.Unmarshal([]byte(plain), &hdrMap); err != nil {
			return nil, fmt.Errorf("decode mcp headers: %w", err)
		}
		for k, v := range hdrMap {
			ks := strings.TrimSpace(k)
			vs := strings.TrimSpace(fmt.Sprint(v))
			if ks != "" && vs != "" {
				headers[ks] = vs
			}
		}
	}
	payload := map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      firstNonEmpty(meta.MCPToolName, meta.Name),
			"arguments": mergedArgs,
		},
	}
	raw, _ := json.Marshal(payload)
	timeout := meta.Timeout
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, meta.Endpoint, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	client := httpx.NewHTTPClient(timeout)
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("mcp call failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return nil, fmt.Errorf("mcp status %d: %s", resp.StatusCode, strings.TrimSpace(string(errBody)))
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxToolRespBytes))
	if err != nil {
		return nil, err
	}
	var rpcResp struct {
		Result map[string]any `json:"result"`
		Error  any            `json:"error"`
	}
	if err := json.Unmarshal(body, &rpcResp); err != nil {
		return nil, fmt.Errorf("decode mcp response: %w", err)
	}
	if rpcResp.Error != nil {
		return nil, fmt.Errorf("mcp error: %v", rpcResp.Error)
	}
	if isErr, _ := rpcResp.Result["isError"].(bool); isErr {
		return nil, fmt.Errorf("mcp tool %s returned error: %v", meta.MCPToolName, rpcResp.Result["content"])
	}
	content := rpcResp.Result["content"]
	var textParts []string
	if arr, ok := content.([]any); ok {
		for _, blk := range arr {
			if m, ok := blk.(map[string]any); ok && m["type"] == "text" {
				if t, ok := m["text"].(string); ok {
					textParts = append(textParts, t)
				}
			}
		}
	}
	out := map[string]any{"tool": firstNonEmpty(meta.MCPToolName, meta.Name)}
	if len(textParts) > 0 {
		out["result"] = strings.Join(textParts, "\n")
	} else {
		out["result"] = content
	}
	if sc, ok := rpcResp.Result["structuredContent"]; ok && sc != nil {
		out["structured"] = sc
	}
	return out, nil
}

func cleanSnippet(text, title string) string {
	s := mdImgRE.ReplaceAllString(text, " ")
	s = strings.Join(strings.Fields(s), " ")
	t := strings.TrimSpace(title)
	if t != "" && strings.HasPrefix(s, t) {
		s = strings.TrimLeft(strings.TrimPrefix(s, t), " ：:，,。-")
	}
	rs := []rune(s)
	if len(rs) > 260 {
		s = string(rs[:260]) + "..."
	}
	return s
}

func strVal(m map[string]any, k string) string {
	if m == nil {
		return ""
	}
	s, _ := m[k].(string)
	return strings.TrimSpace(s)
}
