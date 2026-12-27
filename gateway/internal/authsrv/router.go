package authsrv

import (
	"log/slog"
	"net/http"

	"github.com/gin-gonic/gin"

	"ihub-agents/gateway/internal/authsrv/handler"
	"ihub-agents/gateway/internal/authsrv/middleware"
	"ihub-agents/gateway/internal/authsrv/store"
	gwmw "ihub-agents/gateway/internal/middleware"
)

// RegisterPublicAuth 在已指向 /api/v1/auth 的路由组上注册用户级认证白名单。
// 调用方负责在组上挂载 listener 专属中间件（公网 listener 挂 IP 限流；内网不挂）。
// 该组同时用于公网 listener（gateway 路由）与内网 listener（管理台自身依赖 /me、logout）。
func RegisterPublicAuth(auth *gin.RouterGroup, h *handler.Handler, st store.Store) {
	auth.POST("/login", h.Login)
	auth.POST("/logout", middleware.SessionAuth(st), h.Logout)
	auth.GET("/me", middleware.SessionAuth(st), h.Me)
	auth.PATCH("/me", middleware.SessionAuth(st), h.Me)
}

// RegisterAdminAuth 注册管理接口：审计（最先执行，覆盖未认证/越权拒绝）+ SessionAuth + RequireAdmin，
// 绝不挂公网 listener。
func RegisterAdminAuth(auth *gin.RouterGroup, h *handler.Handler, st store.Store, log *slog.Logger) {
	admin := auth.Group("/admin")
	// 审计必须在鉴权之前：即便 SessionAuth/RequireAdmin 直接 Abort，
	// 审计中间件仍会在 c.Next() 返回后记录本次访问（含 401/403 越权尝试）。
	admin.Use(func(c *gin.Context) {
		c.Next()
		actor := "anonymous"
		if v, ok := c.Get(middleware.CurrentUserKey); ok {
			if u, castOK := v.(*store.User); castOK && u != nil {
				actor = u.ID
			}
		}
		log.Info("auth admin audit",
			"request_id", c.GetString(middleware.RequestIDKey),
			"actor", actor,
			"client_ip", c.ClientIP(),
			"method", c.Request.Method,
			"path", c.Request.URL.Path,
			"status", c.Writer.Status())
	})
	admin.Use(middleware.SessionAuth(st))
	admin.Use(middleware.RequireAdmin())
	admin.GET("/users", h.AdminListUsers)
	admin.POST("/users", h.AdminCreateUser)
	admin.PATCH("/users/:id", h.AdminUpdateUser)
	admin.GET("/api-keys", h.AdminListAPIKeys)
	admin.POST("/api-keys", h.CreateAPIKey)
	admin.DELETE("/api-keys/:id", h.RevokeAPIKey)
}

// NewInternalRouter 构建内网 listener 路由：healthz、/internal/*、管理接口与管理台静态资源。
func NewInternalRouter(svc *Service, log *slog.Logger, webDistDir string) *gin.Engine {
	gin.SetMode(gin.ReleaseMode)
	r := gin.New()
	// 通用 RequestID/日志/恢复/CORS 复用网关公共中间件；内网 CORS 不暴露 X-API-Key 与流响应头。
	r.Use(
		gwmw.RequestID(),
		gwmw.Recovery(log),
		gwmw.Logger(log),
		gwmw.CORSWithConfig(gwmw.CORSConfig{
			AllowHeaders: "Authorization, Content-Type, X-Request-Id, X-Session-Id",
		}),
	)

	h := svc.Handler
	st := svc.Store
	env := svc.Env

	r.GET("/healthz", h.Health)
	r.POST("/internal/auth/validate", middleware.InternalToken(env, svc.Cache), h.Validate)
	r.POST("/internal/auth/check-user", middleware.InternalToken(env, svc.Cache), h.CheckUser)

	api := r.Group("/api/v1")
	authGroup := api.Group("/auth")
	RegisterPublicAuth(authGroup, h, st)
	RegisterAdminAuth(authGroup, h, st, log)

	// 管理台静态资源（gateway/web/auth/dist）；目录缺失时 FileServer 返回 404，不影响启动。
	fileServer := http.StripPrefix("/subapps/auth/", http.FileServer(http.Dir(webDistDir)))
	r.GET("/subapps/auth/*filepath", gin.WrapH(fileServer))
	return r
}
