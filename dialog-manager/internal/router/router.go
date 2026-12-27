package router

import (
	"github.com/gin-gonic/gin"

	"ihub-agents/dialog-manager/internal/handler"
	"ihub-agents/dialog-manager/internal/middleware"
	"ihub-agents/shared/httpx"
)

// New 装配 DialogManager HTTP 路由（与 gateway / streamer 保持一致）。
func New(h *handler.Handler) *gin.Engine {
	gin.SetMode(gin.ReleaseMode)
	r := gin.New()
	cfg := h.Config()
	log := h.Logger()
	r.Use(middleware.RequestID(), middleware.Recovery(log), middleware.Logger(log), middleware.CORS(), h.PersistGuard())
	r.GET("/healthz", h.Health)
	// 东西向零信任：/internal/* 统一校验 X-Internal-Token，仅 local 可显式免签调试
	internal := r.Group("/internal", httpx.InternalToken(httpx.InternalTokenOptions{
		Env: cfg.App.Env, AllowBypass: cfg.App.Env == "local" && cfg.App.AllowInternalBypassLocal,
	}))
	internal.POST("/dialog/messages", h.Messages)
	internal.GET("/dialog/sessions", h.Sessions)
	internal.GET("/dialog/sessions/:id/messages", h.SessionMessages)
	internal.DELETE("/dialog/sessions/:id", h.DeleteSession)
	internal.GET("/dialog/models", h.ListCustomModels)
	internal.POST("/dialog/models", h.CreateCustomModel)
	internal.PUT("/dialog/models/:id", h.UpdateCustomModel)
	internal.DELETE("/dialog/models/:id", h.DeleteCustomModel)
	internal.GET("/dialog/mcp-servers", h.ListMCPServers)
	internal.POST("/dialog/mcp-servers", h.CreateMCPServer)
	internal.PUT("/dialog/mcp-servers/:id", h.UpdateMCPServer)
	internal.DELETE("/dialog/mcp-servers/:id", h.DeleteMCPServer)
	internal.POST("/dialog/mcp-servers/:id/refresh", h.RefreshMCPServer)
	return r
}
