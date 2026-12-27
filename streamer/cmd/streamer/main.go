package main

import (
	"context"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"ihub-agents/streamer/internal/buffer"
	"ihub-agents/streamer/internal/config"
	"ihub-agents/streamer/internal/router"
)

func main() {
	dir := os.Getenv("CONFIG_DIR")
	if dir == "" {
		dir = "configs"
	}
	cfg, err := config.Load(dir)
	if err != nil {
		slog.Error("load config", "err", err)
		os.Exit(1)
	}
	var lh slog.Handler
	opts := &slog.HandlerOptions{Level: parseLevel(cfg.Log.Level)}
	if cfg.Log.Format == "json" {
		lh = slog.NewJSONHandler(os.Stdout, opts)
	} else {
		lh = slog.NewTextHandler(os.Stdout, opts)
	}
	log := slog.New(lh)

	eff := cfg.Effective()
	storeOpts := buffer.StoreOptions{
		MaxEventsPerRun:       eff.MaxEventsPerRun,
		ReplayTTL:             time.Duration(eff.ReplayTTLSeconds) * time.Second,
		PendingConfirmTimeout: time.Duration(eff.PendingConfirmTimeoutSeconds) * time.Second,
		SubscriberQueueSize:   eff.SubscriberQueueSize,
		Logger:                log,
	}

	var store buffer.Store
	if redisURL := cfg.Dependencies["redis_url"]; redisURL != "" {
		rs, err := buffer.NewRedisStore(context.Background(), cfg.App.Env, redisURL, storeOpts)
		if err != nil {
			log.Error("open redis replay store failed", "err", err)
			os.Exit(1)
		}
		store = rs
		log.Info("streamer replay store initialized", "backend", "redis")
	} else {
		store = buffer.NewMemoryStoreWithOptions(storeOpts)
		log.Warn("REDIS_URL not configured, falling back to in-memory replay store", "env", cfg.App.Env)
	}
	hub := buffer.NewWithStore(cfg.App.Env, store)
	defer hub.Close()

	engine, stopRouter := router.NewWithHub(cfg, log, hub, nil)
	defer stopRouter()

	srv := &http.Server{
		Addr: cfg.Server.Addr, Handler: engine,
		ReadTimeout: 30 * time.Second,
		// SSE 长连接需要无写超时；普通接口靠 handler 内 context 控制
		WriteTimeout: 0,
	}
	go func() {
		log.Info("streamer listening", "addr", cfg.Server.Addr, "env", cfg.App.Env, "buffer_backend", store.Kind())
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Error("serve", "err", err)
			os.Exit(1)
		}
	}()
	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)
	<-quit
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
	log.Info("streamer stopped")
}

func parseLevel(s string) slog.Level {
	switch s {
	case "debug":
		return slog.LevelDebug
	case "warn":
		return slog.LevelWarn
	case "error":
		return slog.LevelError
	default:
		return slog.LevelInfo
	}
}
