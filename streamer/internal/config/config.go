package config

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"gopkg.in/yaml.v3"

	"ihub-agents/shared/httpx"
)

const (
	DefaultHeartbeatSeconds       = 15
	DefaultMaxEventsPerRun        = 10000
	DefaultReplayTTLSeconds       = 1800
	DefaultPendingConfirmTimeoutS = 30
	DefaultSubscriberQueueSize    = 256
)

type Config struct {
	mu sync.RWMutex

	App struct {
		Name string `yaml:"name"`
		Env  string `yaml:"env"`
	} `yaml:"app"`
	Server struct {
		Addr string `yaml:"addr"`
	} `yaml:"server"`
	Log struct {
		Level  string `yaml:"level"`
		Format string `yaml:"format"`
	} `yaml:"log"`
	Upstreams    map[string]string `yaml:"upstreams"`
	Dependencies map[string]string `yaml:"dependencies"`
	Streamer     struct {
		HeartbeatSeconds             int    `yaml:"heartbeat_seconds"`
		BufferSize                   int    `yaml:"buffer_size"`
		MaxEventsPerRun              int    `yaml:"max_events_per_run"`
		ReplayTTLSeconds             int    `yaml:"replay_ttl_seconds"`
		PendingConfirmTimeoutSeconds int    `yaml:"pending_confirm_timeout_seconds"`
		SubscriberQueueSize          int    `yaml:"subscriber_queue_size"`
		TicketSecret                 string `yaml:"ticket_secret"`
	} `yaml:"streamer"`
}

// Settings Streamer 的运行策略快照（仅来自本地 YAML）。
type Settings struct {
	HeartbeatSeconds             int `json:"heartbeat_seconds" yaml:"heartbeat_seconds"`
	MaxEventsPerRun              int `json:"max_events_per_run" yaml:"max_events_per_run"`
	ReplayTTLSeconds             int `json:"replay_ttl_seconds" yaml:"replay_ttl_seconds"`
	PendingConfirmTimeoutSeconds int `json:"pending_confirm_timeout_seconds" yaml:"pending_confirm_timeout_seconds"`
	SubscriberQueueSize          int `json:"subscriber_queue_size" yaml:"subscriber_queue_size"`
}

func (c *Config) baseSettings() Settings {
	maxPerRun := c.Streamer.MaxEventsPerRun
	if maxPerRun <= 0 {
		maxPerRun = c.Streamer.BufferSize
	}
	if maxPerRun <= 0 {
		maxPerRun = DefaultMaxEventsPerRun
	}
	hb := c.Streamer.HeartbeatSeconds
	if hb <= 0 {
		hb = DefaultHeartbeatSeconds
	}
	ttl := c.Streamer.ReplayTTLSeconds
	if ttl <= 0 {
		ttl = DefaultReplayTTLSeconds
	}
	confirmTimeout := c.Streamer.PendingConfirmTimeoutSeconds
	if confirmTimeout <= 0 {
		confirmTimeout = DefaultPendingConfirmTimeoutS
	}
	qSize := c.Streamer.SubscriberQueueSize
	if qSize <= 0 {
		qSize = DefaultSubscriberQueueSize
	}
	return Settings{
		HeartbeatSeconds:             hb,
		MaxEventsPerRun:              maxPerRun,
		ReplayTTLSeconds:             ttl,
		PendingConfirmTimeoutSeconds: confirmTimeout,
		SubscriberQueueSize:          qSize,
	}
}

// ApplyDefaults 补齐运行默认值（不覆盖显式传入的非法负数，交由 Validate 拦截）。
func (c *Config) ApplyDefaults() {
	if c.App.Name == "" {
		c.App.Name = "streamer"
	}
	if c.Server.Addr == "" {
		c.Server.Addr = ":8102"
	}
	if c.Log.Level == "" {
		c.Log.Level = "info"
	}
	if c.Log.Format == "" {
		c.Log.Format = "json"
	}
	if c.Streamer.HeartbeatSeconds == 0 {
		c.Streamer.HeartbeatSeconds = DefaultHeartbeatSeconds
	}
	if c.Streamer.MaxEventsPerRun == 0 {
		if c.Streamer.BufferSize > 0 {
			c.Streamer.MaxEventsPerRun = c.Streamer.BufferSize
		} else {
			c.Streamer.MaxEventsPerRun = DefaultMaxEventsPerRun
		}
	}
	if c.Streamer.BufferSize == 0 {
		c.Streamer.BufferSize = c.Streamer.MaxEventsPerRun
	}
	if c.Streamer.ReplayTTLSeconds == 0 {
		c.Streamer.ReplayTTLSeconds = DefaultReplayTTLSeconds
	}
	if c.Streamer.PendingConfirmTimeoutSeconds == 0 {
		c.Streamer.PendingConfirmTimeoutSeconds = DefaultPendingConfirmTimeoutS
	}
	if c.Streamer.SubscriberQueueSize == 0 {
		c.Streamer.SubscriberQueueSize = DefaultSubscriberQueueSize
	}
}

// Validate 校验生产双密钥与正数配置项。
func (c *Config) Validate() error {
	if c.App.Env != "" && c.App.Env != "local" {
		if strings.TrimSpace(c.Streamer.TicketSecret) == "" {
			return fmt.Errorf("STREAM_TICKET_SECRET is required in %s environment", c.App.Env)
		}
		if httpx.ResolveInternalSecret(c.App.Env) == "" {
			return fmt.Errorf("INTERNAL_TOKEN_SECRET is required in %s environment", c.App.Env)
		}
	}
	if c.Streamer.HeartbeatSeconds <= 0 {
		return fmt.Errorf("streamer.heartbeat_seconds must be > 0")
	}
	if c.Streamer.MaxEventsPerRun <= 0 {
		return fmt.Errorf("streamer.max_events_per_run must be > 0")
	}
	if c.Streamer.ReplayTTLSeconds <= 0 {
		return fmt.Errorf("streamer.replay_ttl_seconds must be > 0")
	}
	if c.Streamer.PendingConfirmTimeoutSeconds <= 0 {
		return fmt.Errorf("streamer.pending_confirm_timeout_seconds must be > 0")
	}
	if c.Streamer.SubscriberQueueSize <= 0 {
		return fmt.Errorf("streamer.subscriber_queue_size must be > 0")
	}
	return nil
}

// Load 按优先级深合并：config.yaml（最低）< config.{env}.yaml < 环境变量。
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
	if v := os.Getenv("STREAMER_ADDR"); v != "" {
		cfg.Server.Addr = v
	}
	if v := os.Getenv("STREAM_TICKET_SECRET"); v != "" {
		cfg.Streamer.TicketSecret = v
	}
	if cfg.Streamer.TicketSecret == "" && env == "local" {
		cfg.Streamer.TicketSecret = "ihub-local-stream-ticket-secret"
	}
	if v := os.Getenv("REDIS_URL"); v != "" {
		if cfg.Dependencies == nil {
			cfg.Dependencies = map[string]string{}
		}
		cfg.Dependencies["redis_url"] = v
	} else if cfg.Dependencies != nil && strings.Contains(cfg.Dependencies["redis_url"], "${") {
		cfg.Dependencies["redis_url"] = ""
	}
	cfg.ApplyDefaults()
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	return &cfg, nil
}

// Effective 返回当前生效的只读运行策略快照（配置仅来自本地 YAML）。
func (c *Config) Effective() Settings {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.baseSettings()
}

// AuthURL 返回 Auth 服务内网地址。
func (c *Config) AuthURL() string {
	if v := strings.TrimSpace(os.Getenv("AUTH_URL")); v != "" {
		return v
	}
	return strings.TrimRight(c.Upstreams["auth"], "/")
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
