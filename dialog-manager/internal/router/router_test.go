package router

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"ihub-agents/dialog-manager/internal/config"
	"ihub-agents/dialog-manager/internal/handler"
)

func TestHealthzAndInternalTokenGuard(t *testing.T) {
	cfg := &config.Config{}
	cfg.App.Name = "dialog-manager"
	cfg.App.Env = "prod"
	cfg.App.AllowInternalBypassLocal = false
	t.Setenv("INTERNAL_TOKEN_SECRET", "test-secret")

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	h := handler.NewHandler(cfg, log)
	defer h.Close()

	engine := New(h)

	// /healthz 免验放行。
	wHealth := httptest.NewRecorder()
	engine.ServeHTTP(wHealth, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if wHealth.Code != http.StatusOK {
		t.Fatalf("expected 200 on /healthz, got %d", wHealth.Code)
	}

	// 所有 /internal/dialog/* 端点无令牌必须返 401。
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodPost, "/internal/dialog/messages"},
		{http.MethodGet, "/internal/dialog/sessions"},
		{http.MethodGet, "/internal/dialog/models"},
		{http.MethodGet, "/internal/dialog/mcp-servers"},
	} {
		w := httptest.NewRecorder()
		engine.ServeHTTP(w, httptest.NewRequest(tc.method, tc.path, nil))
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401 for %s %s without token, got %d", tc.method, tc.path, w.Code)
		}
	}
}
