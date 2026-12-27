// Package eventbus 基于 Redis 的事件总线公共封装：
//   - 过程包（delta/final）走 Redis Pub/Sub（火后即忘，等价原 NATS Core）：
//     会话通道 {env}:bus:s:{session_id}、用户通道 {env}:bus:u:{user_id}；
//   - 终态 run.finished 走 Redis Streams（消费组 + 显式 ACK + 崩溃回收）：
//     stream {env}:bus:events:run_finished，等价原 NATS JetStream。
//
// 未配置 REDIS_URL 或 URL 非法时返回 disabled bus：Publish 只打日志不报错、
// Subscribe 直接返回空订阅，不阻塞服务启动（本地/无 Redis 环境降级）。
package eventbus

import (
	"context"
	"encoding/json"
	"log/slog"
	"os"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
)

// 主题常量。实际 Redis 键/频道由 key/channel 函数统一加 env 前缀。
const (
	TopicRunFinished = "run.finished" // DM 内置执行器发布、DM 消费，Redis Streams 持久化
)

// streamField 是 Streams 消息中存放事件 JSON 的字段名。
const streamField = "data"

// Event 统一事件信封。字段对齐 shared/README.md（两级流式包信封）：
// 分层 ID、phase（delta|final）、persisted（DM 落库确认）、幂等 usage_id。
type Event struct {
	EventID     string          `json:"event_id"`
	RequestID   string          `json:"request_id,omitempty"`
	SessionID   string          `json:"session_id,omitempty"`
	UserID      string          `json:"user_id,omitempty"`
	RunID       string          `json:"run_id,omitempty"`
	ParentRunID string          `json:"parent_run_id,omitempty"`
	MessageID   string          `json:"message_id,omitempty"`
	Phase       string          `json:"phase,omitempty"` // delta | final
	Persisted   bool            `json:"persisted,omitempty"`
	UsageID     string          `json:"usage_id,omitempty"`
	Type        string          `json:"type"`
	Seq         int64           `json:"seq,omitempty"`
	Payload     json.RawMessage `json:"payload,omitempty"`
	TS          int64           `json:"ts"`                    // Unix 毫秒
	CreatedAt   time.Time       `json:"created_at,omitempty"`  // 与 TS 同一时刻的 RFC3339 形式
	Redelivered bool            `json:"redelivered,omitempty"` // 消费端重投标记
	Deliveries  uint64          `json:"deliveries,omitempty"`  // 投递次数（首次为 1）
}

// Handler 订阅回调。回调内不应长时间阻塞；慢处理请自行转 goroutine/队列。
type Handler func(ctx context.Context, e Event)

// HandlerE 可返回错误的订阅回调：持久化 Stream 消息返回非 nil 时不 ACK，
// 由消费组在最小空闲时间后回收重投。
type HandlerE func(ctx context.Context, e Event) error

// Subscription 订阅句柄，Close 退订并停止后台消费。
type Subscription interface {
	Close() error
}

type noopSubscription struct{}

func (noopSubscription) Close() error { return nil }

// Bus 事件总线。零值不可用，经 Connect 创建；disabled 时全部操作安全降级。
type Bus struct {
	cli     *redis.Client
	env     string
	service string
	log     *slog.Logger
}

// Options 连接选项。URL 为空时读环境变量 REDIS_URL。
type Options struct {
	URL     string
	Env     string // APP_ENV，缺省 local
	Service string // 服务名，进日志与消费组命名
	Logger  *slog.Logger
}

// Connect 连接 Redis。未配置 URL 或 URL 非法时不返回错误，而是返回 disabled bus
// 并打警告日志，调用方无需分支处理，服务照常启动。go-redis 自身负责断线重连，
// 故启动时不做 Ping 探活，避免 Redis 短暂不可用导致进程永久降级。
func Connect(opts Options) *Bus {
	log := opts.Logger
	if log == nil {
		log = slog.Default()
	}
	env := opts.Env
	if env == "" {
		env = os.Getenv("APP_ENV")
	}
	if env == "" {
		env = "local"
	}
	b := &Bus{env: env, service: opts.Service, log: log}
	url := opts.URL
	if url == "" {
		url = os.Getenv("REDIS_URL")
	}
	if url == "" {
		log.Warn("eventbus disabled: REDIS_URL not configured", "service", opts.Service, "env", env)
		return b
	}
	rOpts, err := redis.ParseURL(url)
	if err != nil {
		log.Warn("eventbus disabled: invalid REDIS_URL", "service", opts.Service, "err", err)
		return b
	}
	b.cli = redis.NewClient(rOpts)
	log.Info("eventbus connected", "service", opts.Service, "env", env)
	return b
}

// Enabled 是否已连接真实 Redis（false 为 disabled 降级模式）。
func (b *Bus) Enabled() bool { return b != nil && b.cli != nil }

// Env 当前环境（键前缀）。
func (b *Bus) Env() string {
	if b == nil || b.env == "" {
		return "local"
	}
	return b.env
}

// redisPrefix 统一键前缀 {env}:bus:，与 Streamer 缓冲键 {env}:stream:* 隔离。
func (b *Bus) redisPrefix() string { return b.Env() + ":bus" }

// sessionChannel 会话级 Pub/Sub 频道：{env}:bus:s:{session_id}。
func (b *Bus) sessionChannel(sessionID string) string {
	return b.redisPrefix() + ":s:" + sessionID
}

// userChannel 用户级 Pub/Sub 频道：{env}:bus:u:{user_id}。
func (b *Bus) userChannel(userID string) string {
	return b.redisPrefix() + ":u:" + userID
}

// sessionPattern 会话频道通配：{env}:bus:s:*（Redis glob 中 * 可匹配冒号，
// 因此 s:/u: 必须分前缀，不能共用一个 * 模式）。
func (b *Bus) sessionPattern() string { return b.redisPrefix() + ":s:*" }

// userPattern 用户频道通配：{env}:bus:u:*。
func (b *Bus) userPattern() string { return b.redisPrefix() + ":u:*" }

// runFinishedStream run.finished 持久化 Stream 键。
func (b *Bus) runFinishedStream() string {
	return b.redisPrefix() + ":events:run_finished"
}

// sanitizeName 把名字里的非法字符替换为 -，满足 Redis 消费组命名习惯。
func sanitizeName(s string) string {
	return strings.Map(func(r rune) rune {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_':
			return r
		default:
			return '-'
		}
	}, s)
}

// newEvent 补齐事件 ID 与时间戳。
func newEvent(e Event) Event {
	if e.EventID == "" {
		if v7, err := uuid.NewV7(); err == nil {
			e.EventID = v7.String()
		} else {
			e.EventID = uuid.NewString()
		}
	}
	now := time.Now()
	if e.TS == 0 {
		e.TS = now.UnixMilli()
	}
	if e.CreatedAt.IsZero() {
		e.CreatedAt = time.UnixMilli(e.TS)
	}
	return e
}

// Publish 发布持久化主题事件（目前仅 run.finished）到 Redis Streams，
// 等待 XADD 成功返回；disabled 时只打日志、返回 nil，绝不阻塞主链路。
func (b *Bus) Publish(ctx context.Context, topic string, e Event) error {
	if topic != TopicRunFinished {
		return errUnknownTopic(topic)
	}
	e = newEvent(e)
	stream := b.runFinishedStream()
	if !b.Enabled() {
		b.log.Debug("eventbus publish skipped (disabled)", "stream", stream,
			"type", e.Type, "request_id", e.RequestID)
		return nil
	}
	data, err := json.Marshal(e)
	if err != nil {
		return err
	}
	// MAXLEN 近似裁剪：终态消息量很小（每 run 一条），10 万条足以覆盖离线积压，
	// 同时防止异常消费导致 Stream 无限增长；消息处理成功后即 ACK。
	_, err = b.cli.XAdd(ctx, &redis.XAddArgs{
		Stream:     stream,
		ID:         "*",
		MaxLen:     runFinishedMaxLen,
		Approx:     true,
		Values:     map[string]any{streamField: string(data), "event_id": e.EventID},
	}).Result()
	if err != nil {
		b.log.Warn("eventbus durable publish failed", "stream", stream,
			"request_id", e.RequestID, "err", err)
		return err
	}
	return nil
}

// PublishSession 发布到会话级 Pub/Sub 频道 {env}:bus:s:{session_id}。
func (b *Bus) PublishSession(ctx context.Context, sessionID string, e Event) error {
	if sessionID == "" {
		return errMissingKey("session_id")
	}
	if e.SessionID == "" {
		e.SessionID = sessionID
	}
	return b.publishChannel(ctx, b.sessionChannel(sessionID), e)
}

// PublishUser 发布到用户级 Pub/Sub 频道 {env}:bus:u:{user_id}。
func (b *Bus) PublishUser(ctx context.Context, userID string, e Event) error {
	if userID == "" {
		return errMissingKey("user_id")
	}
	if e.UserID == "" {
		e.UserID = userID
	}
	return b.publishChannel(ctx, b.userChannel(userID), e)
}

func (b *Bus) publishChannel(ctx context.Context, channel string, e Event) error {
	e = newEvent(e)
	if !b.Enabled() {
		b.log.Debug("eventbus publish skipped (disabled)", "channel", channel,
			"type", e.Type, "run_id", e.RunID, "seq", e.Seq)
		return nil
	}
	data, err := json.Marshal(e)
	if err != nil {
		return err
	}
	if err := b.cli.Publish(ctx, channel, string(data)).Err(); err != nil {
		b.log.Warn("eventbus publish failed", "channel", channel, "err", err)
		return err
	}
	return nil
}

// SubscribeSessions 订阅全部会话频道（PSUBSCRIBE {env}:bus:s:*）。
func (b *Bus) SubscribeSessions(h Handler) (Subscription, error) {
	return b.subscribePattern(b.sessionPattern(), func(ctx context.Context, e Event) error {
		h(ctx, e)
		return nil
	})
}

// SubscribeUsers 订阅全部用户频道（PSUBSCRIBE {env}:bus:u:*）。
func (b *Bus) SubscribeUsers(h Handler) (Subscription, error) {
	return b.subscribePattern(b.userPattern(), func(ctx context.Context, e Event) error {
		h(ctx, e)
		return nil
	})
}

// SubscribeRunFinished 订阅 run.finished 持久化 Stream（消费组 at-least-once）。
func (b *Bus) SubscribeRunFinished(h HandlerE) (Subscription, error) {
	return b.subscribeRunFinished(h)
}

// Close 关闭 Redis 连接。disabled 时无操作；会先等待订阅循环退出。
func (b *Bus) Close() {
	if b != nil && b.cli != nil {
		_ = b.cli.Close()
	}
}
