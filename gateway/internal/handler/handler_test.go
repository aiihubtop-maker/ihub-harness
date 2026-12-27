package handler

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	"ihub-agents/gateway/internal/config"
)

func TestIdentityHeadersOnlyUserScoped(t *testing.T) {
	headers := identityHeaders(identity{
		UserID:   "u-123",
		Roles:    []string{"user", "admin"},
		Features: []string{"web_search"},
	})
	if headers["X-User-Id"] != "u-123" ||
		headers["X-User-Roles"] != "user,admin" ||
		headers["X-User-Features"] != "web_search" {
		t.Fatalf("unexpected identity headers: %+v", headers)
	}
	if len(headers) != 3 {
		t.Fatalf("expected exactly 3 user-scoped headers, got %d", len(headers))
	}
}

func TestReadBoundedBodyAndDMProxyRespectsJSONMaxBytes(t *testing.T) {
	gin.SetMode(gin.TestMode)
	var receivedBody string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-User-Id") != "local-dev" {
			t.Errorf("expected forged X-User-Id to be overwritten, got %q", r.Header.Get("X-User-Id"))
		}
		if r.Header.Get("X-Internal-Token") == "" {
			t.Errorf("expected X-Internal-Token header")
		}
		buf := new(bytes.Buffer)
		_, _ = buf.ReadFrom(r.Body)
		receivedBody = buf.String()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"code":0}`))
	}))
	defer upstream.Close()

	cfg := &config.Config{}
	cfg.App.Env = "local"
	cfg.Auth.Enabled = false
	cfg.Limits.JSONMaxBytes = 16
	cfg.Upstreams = map[string]string{"dialog_manager": upstream.URL}
	h := New(cfg, nil)

	r := gin.New()
	r.POST("/api/v1/me/models", h.MeModelsProxy(http.MethodPost, false))

	// 超限请求应返回 413。
	wLarge := httptest.NewRecorder()
	reqLarge := httptest.NewRequest(http.MethodPost, "/api/v1/me/models", strings.NewReader(`{"name":"too-long-payload"}`))
	r.ServeHTTP(wLarge, reqLarge)
	if wLarge.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversized dmProxy body, got %d", wLarge.Code)
	}

	// 合法大小请求应转发成功并覆盖客户端伪造头。
	wOK := httptest.NewRecorder()
	reqOK := httptest.NewRequest(http.MethodPost, "/api/v1/me/models", strings.NewReader(`{"a":1}`))
	reqOK.Header.Set("X-User-Id", "forged")
	r.ServeHTTP(wOK, reqOK)
	if wOK.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", wOK.Code)
	}
	if receivedBody != `{"a":1}` {
		t.Fatalf("unexpected upstream body %q", receivedBody)
	}
}
