package main

import (
	"context"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"ihub-agents/gateway/internal/config"
	"ihub-agents/gateway/internal/router"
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

	var handler slog.Handler
	opts := &slog.HandlerOptions{Level: parseLevel(cfg.Log.Level)}
	if cfg.Log.Format == "json" {
		handler = slog.NewJSONHandler(os.Stdout, opts)
	} else {
		handler = slog.NewTextHandler(os.Stdout, opts)
	}
	log := slog.New(handler)

	// 公网 listener 与内网 listener 共用同一套 authsrv store、进程内身份缓存与 Redis 防重放缓存。
	publicEngine, internalEngine, stopHandler := router.NewWithCleanup(cfg, log)
	defer stopHandler()

	publicSrv := &http.Server{
		Addr:         cfg.Server.Addr,
		Handler:      publicEngine,
		ReadTimeout:  30 * time.Second,
		WriteTimeout: 125 * time.Second,
		IdleTimeout:  60 * time.Second,
	}
	// 管理面/内部接口独立 listener，默认仅绑定回环，绝不走公网端口。
	internalSrv := &http.Server{
		Addr:         cfg.Auth.InternalAddr,
		Handler:      internalEngine,
		ReadTimeout:  30 * time.Second,
		WriteTimeout: 90 * time.Second,
		IdleTimeout:  60 * time.Second,
	}

	go func() {
		log.Info("gateway public listening", "addr", cfg.Server.Addr, "env", cfg.App.Env)
		if err := publicSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Error("public serve", "err", err)
			os.Exit(1)
		}
	}()
	go func() {
		log.Info("gateway internal listening", "addr", cfg.Auth.InternalAddr)
		if err := internalSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Error("internal serve", "err", err)
			os.Exit(1)
		}
	}()

	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)
	<-quit
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = publicSrv.Shutdown(ctx)
	_ = internalSrv.Shutdown(ctx)
	log.Info("gateway stopped")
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
