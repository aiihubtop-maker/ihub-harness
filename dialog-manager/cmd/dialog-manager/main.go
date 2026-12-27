package main

import (
	"context"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"ihub-agents/dialog-manager/internal/config"
	"ihub-agents/dialog-manager/internal/handler"
	"ihub-agents/dialog-manager/internal/router"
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
	log := slog.New(lh).With("service", cfg.App.Name, "env", cfg.App.Env)

	h := handler.NewHandler(cfg, log)
	defer h.Close()
	runCtx, stopRun := context.WithCancel(context.Background())
	defer stopRun()
	h.StartExpiry(runCtx)
	srv := &http.Server{
		Addr:         cfg.Server.Addr,
		Handler:      router.New(h),
		ReadTimeout:  30 * time.Second,
		WriteTimeout: 120 * time.Second,
	}
	go func() {
		log.Info("listening", "addr", cfg.Server.Addr)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Error("serve", "err", err)
			os.Exit(1)
		}
	}()
	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)
	<-quit
	stopRun()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
	log.Info("stopped")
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
