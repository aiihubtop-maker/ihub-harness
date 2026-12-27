package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"ihub-agents/gateway/internal/config"
	"ihub-agents/gateway/internal/middleware"
	"ihub-agents/shared/httpx"
)

const maxUpstreamResponseBytes int64 = 16 << 20 // 16 MiB

type forwardSpec struct {
	upstreamKey         string
	upstreamPath        string
	upstreamUnavailable string
	inspectChatEnvelope bool
}

// dmProxy 是所有 DM 资源代理的统一链路：
// 鉴权 → 用户级限流 → DM 基址检查 → 可选 :id 参数校验/转义 → POST/PUT 限长读 body → 转发。
// dmPath 中可包含 ":id" 占位符（withID=true 时替换为路径参数 id）；idLabel 用于必填错误提示。
func (h *Handler) dmProxy(c *gin.Context, method, dmPath, idLabel string, withID bool) {
	id, ok := h.authenticate(c)
	if !ok {
		return
	}
	policy := h.cfg.Effective()
	if !h.allowUserRate(c, id, policy) {
		return
	}
	base := strings.TrimRight(h.cfg.Upstreams["dialog_manager"], "/")
	if base == "" {
		envelope(c, http.StatusBadGateway, 10003, "dialog manager unavailable", nil)
		return
	}
	if withID {
		paramID := strings.TrimSpace(c.Param("id"))
		if paramID == "" {
			envelope(c, http.StatusBadRequest, 10001, idLabel+" required", nil)
			return
		}
		dmPath = strings.Replace(dmPath, ":id", url.PathEscape(paramID), 1)
	}
	var body []byte
	if method == http.MethodPost || method == http.MethodPut {
		var readOK bool
		body, readOK = readBoundedBody(c, policy.JSONMaxBytes)
		if !readOK {
			return
		}
	}
	headers := identityHeaders(id)
	if policy.DmMs > 0 {
		headers["X-Timeout-Ms"] = fmt.Sprintf("%d", policy.DmMs)
	}
	h.rawProxy(c, method, base+dmPath, headers, body, time.Duration(policy.DmMs)*time.Millisecond)
}

func (h *Handler) forward(c *gin.Context, spec forwardSpec) {
	id, ok := h.authenticate(c)
	if !ok {
		return
	}
	policy := h.cfg.Effective()
	if !h.allowUserRate(c, id, policy) {
		return
	}
	base := strings.TrimRight(h.cfg.Upstreams[spec.upstreamKey], "/")
	if base == "" {
		envelope(c, http.StatusBadGateway, 10003, spec.upstreamUnavailable, nil)
		return
	}
	body, ok := readBoundedBody(c, policy.JSONMaxBytes)
	if !ok {
		return
	}

	if spec.inspectChatEnvelope {
		inputKind, actionType := peekChatEnvelope(body)
		c.Header("X-Input-Kind", inputKind)
		if actionType != "" {
			c.Header("X-Action-Type", actionType)
		}
	}

	timeoutMs := policy.DmMs
	headers := identityHeaders(id)
	headers["Content-Type"] = c.GetHeader("Content-Type")
	// X-Request-Id 由 rawProxy 统一注入，避免重复设置。
	if sid := strings.TrimSpace(c.GetHeader("X-Session-Id")); sid != "" {
		headers["X-Session-Id"] = sid
	}
	if timeoutMs > 0 {
		headers["X-Timeout-Ms"] = fmt.Sprintf("%d", timeoutMs)
	}

	h.rawProxy(c, http.MethodPost, base+spec.upstreamPath, headers, body, time.Duration(timeoutMs)*time.Millisecond)
}

func (h *Handler) rawProxy(c *gin.Context, method, target string, headers map[string]string, body []byte, timeout time.Duration) {
	requestID := c.GetString(middleware.RequestIDKey)
	ctx := c.Request.Context()
	if timeout <= 0 {
		timeout = time.Duration(h.cfg.Effective().GatewayMs) * time.Millisecond
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, target, reader)
	if err != nil {
		envelope(c, http.StatusInternalServerError, 10000, "build upstream request failed", nil)
		return
	}
	if c.Request.URL.RawQuery != "" {
		req.URL.RawQuery = c.Request.URL.RawQuery
	}
	for k, v := range headers {
		if v != "" {
			req.Header.Set(k, v)
		}
	}
	if body != nil && req.Header.Get("Content-Type") == "" {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("X-Request-Id", requestID)
	// 公网 Gateway 到内网服务的调用统一携带内网令牌；签发失败直接报错，绝不无签裸奔转发。
	token, err := httpx.SignInternalToken(h.cfg.App.Env)
	if err != nil {
		envelope(c, http.StatusInternalServerError, 10000, "sign internal token failed", nil)
		return
	}
	req.Header.Set(httpx.InternalTokenHeader, token)
	resp, err := h.http.Do(req)
	if err != nil {
		envelope(c, http.StatusBadGateway, 10003, "upstream unavailable", nil)
		return
	}
	defer resp.Body.Close()
	// 多读 1 字节探测是否触达上限；超限必须显式失败，禁止把截断的半截响应当成功透传。
	respBody, err := io.ReadAll(io.LimitReader(resp.Body, maxUpstreamResponseBytes+1))
	if err != nil {
		envelope(c, http.StatusBadGateway, 10003, "read upstream response failed", nil)
		return
	}
	if int64(len(respBody)) > maxUpstreamResponseBytes {
		envelope(c, http.StatusBadGateway, 10003, "upstream response too large", nil)
		return
	}
	contentType := resp.Header.Get("Content-Type")
	if contentType == "" {
		contentType = "application/json"
	}
	c.Data(resp.StatusCode, contentType, respBody)
}

func readBoundedBody(c *gin.Context, maxBytes int64) ([]byte, bool) {
	if c.Request.Body == nil {
		return nil, true
	}
	if maxBytes <= 0 {
		maxBytes = config.DefaultJSONMaxBytes
	}
	if c.Request.ContentLength > maxBytes {
		envelope(c, http.StatusRequestEntityTooLarge, 10001, "request body too large", nil)
		return nil, false
	}
	body, err := io.ReadAll(io.LimitReader(c.Request.Body, maxBytes+1))
	if err != nil {
		envelope(c, http.StatusBadRequest, 10001, "read body failed", nil)
		return nil, false
	}
	if int64(len(body)) > maxBytes {
		envelope(c, http.StatusRequestEntityTooLarge, 10001, "request body too large", nil)
		return nil, false
	}
	return body, true
}

func peekChatEnvelope(body []byte) (kind, actionType string) {
	var env struct {
		Kind   string `json:"kind"`
		Action struct {
			Type string `json:"type"`
		} `json:"action"`
	}
	if len(body) > 0 {
		_ = json.Unmarshal(body, &env)
	}
	kind = strings.ToLower(strings.TrimSpace(env.Kind))
	if kind == "" {
		kind = "message"
	}
	actionType = strings.ToLower(strings.TrimSpace(env.Action.Type))
	return kind, actionType
}
