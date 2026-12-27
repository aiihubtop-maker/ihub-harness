package router

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"ihub-agents/gateway/internal/config"
)

func TestPublicAndInternalRouteIsolation(t *testing.T) {
	cfg := &config.Config{}
	cfg.App.Env = "local"
	cfg.Auth.Enabled = false
	cfg.Dependencies.SQLitePath = filepath.Join(t.TempDir(), "auth.db")
	cfg.Upstreams = map[string]string{"dialog_manager": "http://127.0.0.1:8103"}
	cfg.ApplyDefaults()

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	publicEngine, internalEngine, cleanup := NewWithCleanup(cfg, log)
	defer cleanup()

	// 公网 listener 绝不暴露管理接口和 /internal/*。
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/v1/auth/admin/users"},
		{http.MethodPost, "/internal/auth/validate"},
		{http.MethodPost, "/internal/auth/check-user"},
		{http.MethodGet, "/subapps/auth/index.html"},
	} {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(tc.method, tc.path, nil)
		publicEngine.ServeHTTP(w, req)
		if w.Code != http.StatusNotFound {
			t.Fatalf("public listener exposed %s %s: got %d", tc.method, tc.path, w.Code)
		}
	}

	// 内网 listener 必须提供 /healthz 与 /internal/auth/validate（无令牌时返 401）。
	wHealth := httptest.NewRecorder()
	internalEngine.ServeHTTP(wHealth, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if wHealth.Code != http.StatusOK {
		t.Fatalf("internal /healthz expected 200, got %d", wHealth.Code)
	}
	wValidate := httptest.NewRecorder()
	internalEngine.ServeHTTP(wValidate, httptest.NewRequest(http.MethodPost, "/internal/auth/validate", nil))
	if wValidate.Code != http.StatusUnauthorized {
		t.Fatalf("internal /internal/auth/validate without token expected 401, got %d", wValidate.Code)
	}
}

func TestResolveAuthWebDistDirEnvOverride(t *testing.T) {
	custom := filepath.Join(t.TempDir(), "custom-dist")
	if err := os.MkdirAll(custom, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AUTH_WEB_DIST_DIR", custom)
	if got := resolveAuthWebDistDir(); got != custom {
		t.Fatalf("expected %q, got %q", custom, got)
	}
}

func TestRemovedAuthEndpointsReturn404(t *testing.T) {
	cfg := &config.Config{}
	cfg.App.Env = "local"
	cfg.Auth.Enabled = false
	cfg.Dependencies.SQLitePath = filepath.Join(t.TempDir(), "auth.db")
	cfg.Upstreams = map[string]string{"dialog_manager": "http://127.0.0.1:8103"}
	cfg.ApplyDefaults()

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	publicEngine, _, cleanup := NewWithCleanup(cfg, log)
	defer cleanup()

	// 公网注册、邮箱验证码与找回密码端点已全部移除，直接返 404。
	for _, path := range []string{
		"/api/v1/auth/register",
		"/api/v1/auth/email-code",
		"/api/v1/auth/reset-password",
	} {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{}`))
		req.Header.Set("Content-Type", "application/json")
		publicEngine.ServeHTTP(w, req)
		if w.Code != http.StatusNotFound {
			t.Fatalf("%s expected 404 after removal, got %d body=%s", path, w.Code, w.Body.String())
		}
	}
}
