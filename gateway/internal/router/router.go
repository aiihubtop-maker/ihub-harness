package router

import (
	"context"
	"log/slog"
	"os"
	"time"

	"github.com/gin-gonic/gin"

	"ihub-agents/gateway/internal/authsrv"
	"ihub-agents/gateway/internal/config"
	"ihub-agents/gateway/internal/handler"
	"ihub-agents/gateway/internal/middleware"
)

// defaultAuthWebDistDir 是管理台构建产物默认目录（相对进程工作目录）。
const defaultAuthWebDistDir = "web/auth/dist"

// resolveAuthWebDistDir 解析管理台静态资源目录：
// 优先取 AUTH_WEB_DIST_DIR 环境变量；否则兼容从 gateway/ 或仓库根目录启动。
func resolveAuthWebDistDir() string {
	if v := os.Getenv("AUTH_WEB_DIST_DIR"); v != "" {
		return v
	}
	for _, candidate := range []string{defaultAuthWebDistDir, "gateway/web/auth/dist"} {
		if info, err := os.Stat(candidate); err == nil && info.IsDir() {
			return candidate
		}
	}
	return defaultAuthWebDistDir
}

// New 创建公网 Gateway 路由（无清理函数的便捷入口，主要用于测试）。
func New(cfg *config.Config, log *slog.Logger) *gin.Engine {
	pub, _, _ := NewWithCleanup(cfg, log)
	return pub
}

// NewWithCleanup 装配公网 listener 与内网 listener 两套路由，共享同一 authsrv
// store、进程内身份缓存与 Redis 防重放缓存；返回统一优雅停机清理函数。
func NewWithCleanup(cfg *config.Config, log *slog.Logger) (public, internal *gin.Engine, cleanup func()) {
	gin.SetMode(gin.ReleaseMode)

	initCtx, initCancel := context.WithTimeout(context.Background(), 15*time.Second)
	svc, err := authsrv.Open(initCtx, cfg.App.Env,
		cfg.Dependencies.PostgresDSN, cfg.Dependencies.SQLitePath,
		cfg.Dependencies.RedisURL,
		cfg.Auth.CacheTTLSeconds)
	initCancel()
	if err != nil {
		// 装配失败直接 panic 由进程退出码体现；调用方 main 可先行检查。
		panic(err)
	}
	if cfg.App.Env == "local" {
		if err := authsrv.SeedLocal(svc); err != nil {
			panic(err)
		}
	}

	// 公网代理与内网管理接口共用同一个 authsrv.Handler（含进程内身份缓存与直接失效）。
	h := handler.New(cfg, svc.Handler)

	public = newPublicEngine(cfg, log, h, svc)
	internal = authsrv.NewInternalRouter(svc, log, resolveAuthWebDistDir())

	cleanup = func() {
		svc.Close()
	}
	return public, internal, cleanup
}

func newPublicEngine(cfg *config.Config, log *slog.Logger, h *handler.Handler, svc *authsrv.Service) *gin.Engine {
	r := gin.New()
	var trusted []string
	if cfg != nil && len(cfg.Server.TrustedProxies) > 0 {
		trusted = cfg.Server.TrustedProxies
	}
	// 默认 trusted 为 nil（不信任客户端伪造的 X-Forwarded-For / X-Real-IP，防绕过 IP 限流）。
	_ = r.SetTrustedProxies(trusted)
	r.Use(middleware.RequestID(), middleware.Recovery(log), middleware.Logger(log), middleware.CORS())

	r.GET("/healthz", h.Health)
	api := r.Group("/api/v1")
	api.POST("/chat", h.Chat)
	// 用户认证白名单：进程内直接调用 authsrv handler，不再经 HTTP 转发；
	// 公网 listener 对 /auth/* 先挂 IP 限流（防爆破/刷验证码）；管理接口绝不挂此 listener。
	authsrv.RegisterPublicAuth(api.Group("/auth", h.AuthIPRateLimit()), svc.Handler, svc.Store)
	// 用户自定义模型配置（经 DM 加密托管，按本人用户隔离）
	api.GET("/me/models", h.MeModelsProxy("GET", false))
	api.POST("/me/models", h.MeModelsProxy("POST", false))
	api.PUT("/me/models/:id", h.MeModelsProxy("PUT", true))
	api.DELETE("/me/models/:id", h.MeModelsProxy("DELETE", true))
	// 用户级远程 HTTP MCP 服务配置（经 DM 加密托管）
	api.GET("/me/mcp-servers", h.DMUserProxy("GET", "/internal/dialog/mcp-servers", false))
	api.POST("/me/mcp-servers", h.DMUserProxy("POST", "/internal/dialog/mcp-servers", false))
	api.PUT("/me/mcp-servers/:id", h.DMUserProxy("PUT", "/internal/dialog/mcp-servers/:id", true))
	api.DELETE("/me/mcp-servers/:id", h.DMUserProxy("DELETE", "/internal/dialog/mcp-servers/:id", true))
	api.POST("/me/mcp-servers/:id/refresh", h.DMUserProxy("POST", "/internal/dialog/mcp-servers/:id/refresh", true))
	// 个人历史查询与删除
	api.GET("/sessions", h.Sessions)
	api.GET("/sessions/:id/messages", h.SessionMessages)
	api.DELETE("/sessions/:id", h.DeleteSession)
	return r
}
