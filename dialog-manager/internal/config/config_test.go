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

func TestLoadMergesLayersAndExpandsEnv(t *testing.T) {
	dir := t.TempDir()
	base := `
app:
  name: dialog-manager
server:
  addr: :8103
dependencies:
  redis_url: ${REDIS_URL}
  postgres_dsn: ${DATABASE_URL}
dialog:
  history_window: 60
`
	local := `
app:
  env: local
dialog:
  history_window: 30
`
	if err := os.WriteFile(filepath.Join(dir, "config.yaml"), []byte(base), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "config.local.yaml"), []byte(local), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("APP_ENV", "local")
	t.Setenv("REDIS_URL", "rediss://example:6379")
	t.Setenv("DATABASE_URL", "")
	t.Setenv("DIALOG_MANAGER_ADDR", "9103")

	cfg, err := Load(dir)
	if err != nil {
		t.Fatalf("Load failed: %v", err)
	}
	if cfg.Server.Addr != ":9103" {
		t.Fatalf("expected normalized addr :9103, got %q", cfg.Server.Addr)
	}
	if cfg.Dependencies["redis_url"] != "rediss://example:6379" {
		t.Fatalf("expected expanded REDIS_URL, got %q", cfg.Dependencies["redis_url"])
	}
	if cfg.Dependencies["postgres_dsn"] != "" {
		t.Fatalf("expected empty DATABASE_URL, got %q", cfg.Dependencies["postgres_dsn"])
	}
	if cfg.Dialog.HistoryWindow != 30 {
		t.Fatalf("expected local override history_window=30, got %d", cfg.Dialog.HistoryWindow)
	}
}
