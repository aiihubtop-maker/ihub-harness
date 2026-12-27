package router

import (
	"context"
	"log/slog"
	"time"

	"github.com/gin-gonic/gin"

	"ihub-agents/shared/eventbus"
	"ihub-agents/shared/httpx"
	"ihub-agents/streamer/internal/auth"
	"ihub-agents/streamer/internal/buffer"
	"ihub-agents/streamer/internal/config"
	"ihub-agents/streamer/internal/handler"
	"ihub-agents/streamer/internal/middleware"
)

// NewWithHub 返回引擎与 stop；可注入共享 Hub（多副本共享缓冲）与 Bearer 校验器（测试）。
func NewWithHub(cfg *config.Config, log *slog.Logger, hub *buffer.Hub, validator auth.BearerValidator) (*gin.Engine, func()) {
	gin.SetMode(gin.ReleaseMode)
	if log == nil {
		log = slog.Default()
	}
	if cfg != nil {
		cfg.ApplyDefaults()
	}
	r := gin.New()
	r.Use(middleware.RequestID(), middleware.Recovery(log), middleware.Logger(log), middleware.CORS())

	ownHub := false
	if hub == nil {
		eff := cfg.Effective()
		hub = buffer.NewWithStore(cfg.App.Env, buffer.NewMemoryStoreWithOptions(buffer.StoreOptions{
			MaxEventsPerRun:       eff.MaxEventsPerRun,
			ReplayTTL:             time.Duration(eff.ReplayTTLSeconds) * time.Second,
			PendingConfirmTimeout: time.Duration(eff.PendingConfirmTimeoutSeconds) * time.Second,
			SubscriberQueueSize:   eff.SubscriberQueueSize,
			Logger:                log,
		}))
		ownHub = true
	}
	h := handler.NewWithValidator(cfg, hub, validator)
	r.GET("/healthz", h.Health)
	r.GET("/api/v1/stream", h.Stream)
	// 内部发布强制校验 X-Internal-Token（所有环境，无免验旁路）
	r.POST("/internal/stream/publish",
		httpx.InternalToken(httpx.InternalTokenOptions{Env: cfg.App.Env, AllowBypass: false}), h.Publish)

	bus := eventbus.Connect(eventbus.Options{
		URL:     cfg.Dependencies["redis_url"],
		Env:     cfg.App.Env,
		Service: cfg.App.Name,
		Logger:  log,
	})
	subs := make([]eventbus.Subscription, 0, 2)
	makeHandle := func(forceUser bool) func(context.Context, eventbus.Event) {
		return func(_ context.Context, e eventbus.Event) {
			if e.Type == "" || (e.SessionID == "" && e.UserID == "") {
				log.Warn("stream event dropped: type and session/user required", "request_id", e.RequestID)
				return
			}
			out := buffer.Event{
				EventID: e.EventID, RequestID: e.RequestID,
				RunID: e.RunID, ParentRunID: e.ParentRunID, MessageID: e.MessageID,
				SessionID: e.SessionID, UserID: e.UserID,
				Phase: e.Phase, Type: e.Type, Seq: e.Seq, Payload: e.Payload, TS: e.TS, Persisted: e.Persisted,
			}
			if forceUser {
				hub.PublishUser(out)
			} else {
				hub.Publish(out)
			}
		}
	}
	// 常驻订阅：会话维度 {env}:bus:s:* 与用户维度 {env}:bus:u:*（Redis Pub/Sub，连接内有序）。
	if sub, err := bus.SubscribeSessions(makeHandle(false)); err != nil {
		log.Warn("subscribe session stream failed", "err", err)
	} else {
		subs = append(subs, sub)
	}
	if sub, err := bus.SubscribeUsers(makeHandle(true)); err != nil {
		log.Warn("subscribe user stream failed", "err", err)
	} else {
		subs = append(subs, sub)
	}

	// 周期性清理过期回放与触发未配对门控告警（MemoryStore 下生效；RedisStore 由 EXPIRE 自动回收）。
	sweepCtx, sweepCancel := context.WithCancel(context.Background())
	go func() {
		ticker := time.NewTicker(15 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-sweepCtx.Done():
				return
			case <-ticker.C:
				hub.Store().Sweep()
			}
		}
	}()

	stop := func() {
		sweepCancel()
		for _, sub := range subs {
			_ = sub.Close()
		}
		bus.Close()
		if ownHub {
			_ = hub.Close()
		}
	}
	return r, stop
}

func New(cfg *config.Config, log *slog.Logger) (*gin.Engine, func()) {
	return NewWithHub(cfg, log, nil, nil)
}
