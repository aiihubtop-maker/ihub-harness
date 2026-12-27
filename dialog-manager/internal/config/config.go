package config

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"gopkg.in/yaml.v3"

	"ihub-agents/dialog-manager/internal/agent"
)

type Config struct {
	App struct {
		Name                     string `yaml:"name"`
		Env                      string `yaml:"env"`
		AllowInternalBypassLocal bool   `yaml:"allow_internal_bypass_local"`
	} `yaml:"app"`
	Server struct {
		Addr string `yaml:"addr"`
	} `yaml:"server"`
	Log struct {
		Level  string `yaml:"level"`
		Format string `yaml:"format"`
	} `yaml:"log"`
	Dialog struct {
		HistoryWindow            int `yaml:"history_window"`
		SessionTTLMinutes        int `yaml:"session_ttl_minutes"`
		BackgroundMaxConcurrency int `yaml:"background_max_concurrency"`
		ExecutionDeadlineMs      int `yaml:"execution_deadline_ms"`
	} `yaml:"dialog"`
	Upstreams    map[string]string `yaml:"upstreams"`
	Dependencies map[string]string `yaml:"dependencies"`
	// Platform 进程内执行器超时策略。
	Platform struct {
		DefaultTimeoutMs    int `yaml:"default_timeout_ms"`
		BackgroundTimeoutMs int `yaml:"background_timeout_ms"`
	} `yaml:"platform"`
	Search     agent.SearchConfig     `yaml:"search"`
	Guardrails agent.GuardrailsConfig `yaml:"guardrails"`
	Security   struct {
		ModelKeySecret string `yaml:"model_key_secret"`
	} `yaml:"security"`
}

// Load 深合并 config.yaml（最低）< config.{env}.yaml，环境变量最高。
// APP_ENV 缺省 local，非法值直接失败，避免误连 prod。
// ${VAR} 从环境变量展开，未设置时展开为空串（依赖未配置即禁用相关能力）。
func Load(dir string) (*Config, error) {
	env := os.Getenv("APP_ENV")
	if env == "" {
		env = "local"
	}
	switch env {
	case "local", "dev", "test", "prod":
	default:
		return nil, fmt.Errorf("invalid APP_ENV %q", env)
	}
	merged := map[string]any{}
	for _, name := range []string{"config.yaml", "config." + env + ".yaml"} {
		raw, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			return nil, fmt.Errorf("read %s: %w", name, err)
		}
		var m map[string]any
		if err := yaml.Unmarshal([]byte(os.ExpandEnv(string(raw))), &m); err != nil {
			return nil, fmt.Errorf("parse %s: %w", name, err)
		}
		deepMerge(merged, m)
	}
	out, err := yaml.Marshal(merged)
	if err != nil {
		return nil, err
	}
	var cfg Config
	if err := yaml.Unmarshal(out, &cfg); err != nil {
		return nil, err
	}
	cfg.App.Env = env
	if v := os.Getenv("DIALOG_MANAGER_ADDR"); v != "" {
		cfg.Server.Addr = v
	}
	if cfg.Server.Addr == "" {
		cfg.Server.Addr = ":8103"
	}
	if !strings.HasPrefix(cfg.Server.Addr, ":") && !strings.Contains(cfg.Server.Addr, ":") {
		cfg.Server.Addr = ":" + cfg.Server.Addr
	}
	return &cfg, nil
}

func deepMerge(dst, src map[string]any) {
	for k, v := range src {
		if vm, ok := v.(map[string]any); ok {
			if dm, ok := dst[k].(map[string]any); ok {
				deepMerge(dm, vm)
				continue
			}
		}
		dst[k] = v
	}
}
