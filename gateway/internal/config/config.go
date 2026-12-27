package config

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"

	"gopkg.in/yaml.v3"

	"ihub-agents/shared/httpx"
)

const DefaultJSONMaxBytes int64 = 1 << 20 // 1 MiB

type Config struct {
	App struct {
		Name string `yaml:"name" json:"name"`
		Env  string `yaml:"env" json:"env"`
	} `yaml:"app" json:"app"`
	Server struct {
		Addr           string   `yaml:"addr" json:"addr"`
		TrustedProxies []string `yaml:"trusted_proxies" json:"trusted_proxies"`
	} `yaml:"server" json:"server"`
	Log struct {
		Level  string `yaml:"level" json:"level"`
		Format string `yaml:"format" json:"format"`
	} `yaml:"log" json:"log"`
	Auth struct {
		Enabled         bool   `yaml:"enabled" json:"enabled"`
		CacheTTLSeconds int    `yaml:"cache_ttl_seconds" json:"cache_ttl_seconds"`
		InternalAddr    string `yaml:"internal_addr" json:"internal_addr"`
	} `yaml:"auth" json:"auth"`
	RateLimit struct {
		RPS       float64 `yaml:"rps" json:"rps"`
		Burst     int     `yaml:"burst" json:"burst"`
		AuthRPS   float64 `yaml:"auth_rps" json:"auth_rps"`
		AuthBurst int     `yaml:"auth_burst" json:"auth_burst"`
	} `yaml:"ratelimit" json:"ratelimit"`
	// Timeout 同步超时梯度（毫秒）：Gateway 120s > DM 100s > Auth 15s。
	Timeout struct {
		GatewayMs int `yaml:"gateway_ms" json:"gateway_ms"`
		DmMs      int `yaml:"dm_ms" json:"dm_ms"`
		AuthMs    int `yaml:"auth_ms" json:"auth_ms"`
	} `yaml:"timeout" json:"timeout"`
	Limits struct {
		JSONMaxBytes int64 `yaml:"json_max_bytes" json:"json_max_bytes"`
	} `yaml:"limits" json:"limits"`
	Dependencies struct {
		RedisURL    string `yaml:"redis_url" json:"redis_url"`
		PostgresDSN string `yaml:"postgres_dsn" json:"postgres_dsn"`
		SQLitePath  string `yaml:"sqlite_path" json:"sqlite_path"`
	} `yaml:"dependencies" json:"dependencies"`
	Upstreams map[string]string `yaml:"upstreams" json:"upstreams"`
}

// Policy 全局限流与超时策略（身份已降为纯用户级，不再按项目分配置）。
type Policy struct {
	CacheTTLSeconds int
	RPS             float64
	Burst           int
	AuthRPS         float64
	AuthBurst       int
	GatewayMs       int
	DmMs            int
	AuthMs          int
	JSONMaxBytes    int64
}

// ApplyDefaults 补齐超时梯度、分级大小、限流与内网 listener 默认值。
func (c *Config) ApplyDefaults() {
	if c.Auth.CacheTTLSeconds <= 0 {
		c.Auth.CacheTTLSeconds = 60
	}
	if c.Auth.InternalAddr == "" {
		// 默认仅绑定回环，由部署侧保证内网可达；可通过 auth.internal_addr 调整。
		c.Auth.InternalAddr = "127.0.0.1:8112"
	}
	if c.Timeout.GatewayMs <= 0 {
		c.Timeout.GatewayMs = 120000
	}
	if c.Timeout.DmMs <= 0 {
		c.Timeout.DmMs = 100000
	}
	if c.Timeout.AuthMs <= 0 {
		c.Timeout.AuthMs = 15000
	}
	if c.RateLimit.RPS <= 0 {
		c.RateLimit.RPS = 20
	}
	if c.RateLimit.Burst <= 0 {
		c.RateLimit.Burst = 40
	}
	if c.RateLimit.AuthRPS <= 0 {
		c.RateLimit.AuthRPS = 10
	}
	if c.RateLimit.AuthBurst <= 0 {
		c.RateLimit.AuthBurst = 20
	}
	if c.Limits.JSONMaxBytes <= 0 {
		c.Limits.JSONMaxBytes = DefaultJSONMaxBytes
	}
}

// Validate 校验安全红线与外大内小超时梯度。
func (c *Config) Validate() error {
	if c.App.Env != "" && c.App.Env != "local" {
		if !c.Auth.Enabled {
			return fmt.Errorf("auth.enabled cannot be false in %s environment", c.App.Env)
		}
		if httpx.ResolveInternalSecret(c.App.Env) == "" {
			return fmt.Errorf("INTERNAL_TOKEN_SECRET is required in %s environment", c.App.Env)
		}
	}
	for _, proxy := range c.Server.TrustedProxies {
		p := strings.TrimSpace(proxy)
		if p == "" {
			return fmt.Errorf("trusted_proxies contains empty entry")
		}
		if strings.Contains(p, "/") {
			if _, _, err := net.ParseCIDR(p); err != nil {
				return fmt.Errorf("invalid trusted_proxies cidr %q: %w", p, err)
			}
		} else if net.ParseIP(p) == nil {
			return fmt.Errorf("invalid trusted_proxies ip %q", p)
		}
	}
	if c.Timeout.DmMs <= 0 || c.Timeout.AuthMs <= 0 || c.Timeout.GatewayMs <= 0 {
		return fmt.Errorf("timeout values must be positive")
	}
	if c.Timeout.GatewayMs <= c.Timeout.DmMs || c.Timeout.GatewayMs <= c.Timeout.AuthMs {
		return fmt.Errorf("timeout gradient violated: gateway_ms(%d) must exceed dm_ms(%d), auth_ms(%d)",
			c.Timeout.GatewayMs, c.Timeout.DmMs, c.Timeout.AuthMs)
	}
	if c.RateLimit.RPS <= 0 || c.RateLimit.Burst <= 0 || c.RateLimit.AuthRPS <= 0 || c.RateLimit.AuthBurst <= 0 {
		return fmt.Errorf("ratelimit values must be positive")
	}
	if c.Limits.JSONMaxBytes <= 0 {
		return fmt.Errorf("body size limits must be positive")
	}
	if c.Auth.CacheTTLSeconds <= 0 {
		return fmt.Errorf("cache ttl must be positive")
	}
	return nil
}

// Effective 返回全局生效策略（用户级身份，不再按项目区分）。
func (c *Config) Effective() Policy {
	cp := *c
	cp.ApplyDefaults()
	return Policy{
		CacheTTLSeconds: cp.Auth.CacheTTLSeconds,
		RPS:             cp.RateLimit.RPS,
		Burst:           cp.RateLimit.Burst,
		AuthRPS:         cp.RateLimit.AuthRPS,
		AuthBurst:       cp.RateLimit.AuthBurst,
		GatewayMs:       cp.Timeout.GatewayMs,
		DmMs:            cp.Timeout.DmMs,
		AuthMs:          cp.Timeout.AuthMs,
		JSONMaxBytes:    cp.Limits.JSONMaxBytes,
	}
}

// Load 按优先级深合并：config.yaml（最低）< config.{env}.yaml < 环境变量。
// APP_ENV 缺省 local，非法值直接失败，避免误连 prod。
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
		if err := yaml.Unmarshal(raw, &m); err != nil {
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
	applyEnvOverrides(&cfg)
	cfg.ApplyDefaults()
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	return &cfg, nil
}

func applyEnvOverrides(cfg *Config) {
	if v := os.Getenv("GATEWAY_ADDR"); v != "" {
		cfg.Server.Addr = v
	}
	if cfg.Server.Addr == "" {
		cfg.Server.Addr = ":8101"
	}
	if v := os.Getenv("AUTH_INTERNAL_ADDR"); v != "" {
		cfg.Auth.InternalAddr = v
	}
	if v := os.Getenv("REDIS_URL"); v != "" {
		cfg.Dependencies.RedisURL = v
	} else if cfg.Dependencies.RedisURL == "${REDIS_URL}" {
		cfg.Dependencies.RedisURL = ""
	}
	if v := os.Getenv("DATABASE_URL"); v != "" {
		cfg.Dependencies.PostgresDSN = v
	} else if cfg.Dependencies.PostgresDSN == "${DATABASE_URL}" {
		cfg.Dependencies.PostgresDSN = ""
	}
	if v := os.Getenv("SQLITE_PATH"); v != "" {
		cfg.Dependencies.SQLitePath = v
	}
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
