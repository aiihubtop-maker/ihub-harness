package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoadInvalidAppEnv(t *testing.T) {
	t.Setenv("APP_ENV", "staging")
	if _, err := Load(t.TempDir()); err == nil {
		t.Fatal("expected error for invalid APP_ENV")
	}
}

func TestLoadMergesBaseAndEnvAndAppliesDefaults(t *testing.T) {
	dir := t.TempDir()
	base := `
app:
  name: gateway
server:
  addr: :8101
auth:
  enabled: true
timeout:
  gateway_ms: 120000
  dm_ms: 100000
  auth_ms: 15000
dependencies:
  redis_url: ${REDIS_URL}
  postgres_dsn: ${DATABASE_URL}
upstreams:
  dialog_manager: http://127.0.0.1:8103
`
	local := `
app:
  env: local
auth:
  enabled: false
upstreams:
  dialog_manager: http://localhost:8103
`
	if err := os.WriteFile(filepath.Join(dir, "config.yaml"), []byte(base), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "config.local.yaml"), []byte(local), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("APP_ENV", "local")
	t.Setenv("REDIS_URL", "")
	t.Setenv("DATABASE_URL", "")
	t.Setenv("GATEWAY_ADDR", ":9101")
	t.Setenv("AUTH_INTERNAL_ADDR", "127.0.0.1:9112")

	cfg, err := Load(dir)
	if err != nil {
		t.Fatalf("Load failed: %v", err)
	}
	if cfg.Server.Addr != ":9101" {
		t.Fatalf("expected env override :9101, got %q", cfg.Server.Addr)
	}
	if cfg.Auth.InternalAddr != "127.0.0.1:9112" {
		t.Fatalf("expected env override 127.0.0.1:9112, got %q", cfg.Auth.InternalAddr)
	}
	if cfg.Dependencies.RedisURL != "" || cfg.Dependencies.PostgresDSN != "" {
		t.Fatalf("unresolved placeholders should expand to empty string")
	}
	if cfg.Upstreams["dialog_manager"] != "http://localhost:8103" {
		t.Fatalf("expected local override upstream, got %q", cfg.Upstreams["dialog_manager"])
	}
	if cfg.Limits.JSONMaxBytes != DefaultJSONMaxBytes {
		t.Fatalf("expected default JSONMaxBytes %d, got %d", DefaultJSONMaxBytes, cfg.Limits.JSONMaxBytes)
	}
}

func TestValidateNonLocalSafetyAndTimeoutGradient(t *testing.T) {
	cfg := &Config{}
	cfg.ApplyDefaults()
	cfg.App.Env = "prod"
	cfg.Auth.Enabled = false
	if err := cfg.Validate(); err == nil {
		t.Fatal("expected error when auth is disabled in prod")
	}

	cfg.Auth.Enabled = true
	t.Setenv("INTERNAL_TOKEN_SECRET", "")
	if err := cfg.Validate(); err == nil {
		t.Fatal("expected error when INTERNAL_TOKEN_SECRET is missing in prod")
	}

	t.Setenv("INTERNAL_TOKEN_SECRET", "test-secret")
	cfg.Timeout.GatewayMs = 1000
	cfg.Timeout.DmMs = 1000
	if err := cfg.Validate(); err == nil {
		t.Fatal("expected timeout gradient error when gateway_ms <= dm_ms")
	}

	cfg.Timeout.GatewayMs = 120000
	cfg.Timeout.DmMs = 100000
	cfg.Server.TrustedProxies = []string{"not-an-ip"}
	if err := cfg.Validate(); err == nil {
		t.Fatal("expected error for invalid trusted_proxies")
	}

	cfg.Server.TrustedProxies = []string{"10.0.0.0/8", "127.0.0.1"}
	if err := cfg.Validate(); err != nil {
		t.Fatalf("expected valid config, got %v", err)
	}
}
