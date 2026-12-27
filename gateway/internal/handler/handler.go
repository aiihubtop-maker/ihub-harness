package handler

import (
	"net/http"

	"github.com/gin-gonic/gin"

	"ihub-agents/gateway/internal/config"
	"ihub-agents/gateway/internal/middleware"
	"ihub-agents/gateway/internal/ratelimit"
	"ihub-agents/shared/httpx"
)

// Handler 负责公网网关的鉴权、分层限流与到 DialogManager 的白名单代理转发。
type Handler struct {
	cfg         *config.Config
	auth        credentialValidator
	limiter     *ratelimit.Limiter
	authLimiter *ratelimit.Limiter
	http        *http.Client
}

// New 创建转发处理器；validator 由 router 装配为进程内 authsrv.Handler（自带身份缓存与直接失效）。
func New(cfg *config.Config, validator credentialValidator) *Handler {
	if cfg == nil {
		cfg = &config.Config{}
	}
	cfg.ApplyDefaults()
	return &Handler{
		cfg:         cfg,
		auth:        validator,
		limiter:     ratelimit.New(cfg.RateLimit.RPS, cfg.RateLimit.Burst),
		authLimiter: ratelimit.New(cfg.RateLimit.AuthRPS, cfg.RateLimit.AuthBurst),
		// 具体超时由每次转发请求的 context.WithTimeout 控制。
		http: httpx.NewHTTPClient(0),
	}
}

// AuthIPRateLimit 对未认证的 /api/v1/auth/* 端点按“客户端 IP + 路由”限流，
// 防止密码暴力破解与验证码邮件刷量；IP 取直连地址（TrustedProxies 为空时不信任 XFF）。
func (h *Handler) AuthIPRateLimit() gin.HandlerFunc {
	return func(c *gin.Context) {
		policy := h.cfg.Effective()
		key := c.ClientIP() + ":" + routeKey(c)
		if !h.authLimiter.AllowWithRate(key, policy.AuthRPS, policy.AuthBurst) {
			envelope(c, http.StatusTooManyRequests, 12001, "rate limited", nil)
			c.Abort()
			return
		}
		c.Next()
	}
}

func envelope(c *gin.Context, status, code int, message string, data any) {
	c.JSON(status, gin.H{
		"code": code, "message": message,
		"request_id": c.GetString(middleware.RequestIDKey), "data": data,
	})
}

func (h *Handler) Health(c *gin.Context) {
	envelope(c, http.StatusOK, 0, "ok", gin.H{"service": "gateway", "env": h.cfg.App.Env})
}

// Chat 文本与交互动作入口：鉴权 → 单用户限流 → 请求体上限校验 → 带内网令牌转发 DialogManager。
func (h *Handler) Chat(c *gin.Context) {
	h.forward(c, forwardSpec{
		upstreamKey:         "dialog_manager",
		upstreamPath:        "/internal/dialog/messages",
		upstreamUnavailable: "dialog manager unavailable",
		inspectChatEnvelope: true,
	})
}

// Sessions GET /api/v1/sessions：只返回本人会话。
func (h *Handler) Sessions(c *gin.Context) {
	h.dmProxy(c, http.MethodGet, "/internal/dialog/sessions", "session id", false)
}

// SessionMessages GET /api/v1/sessions/:id/messages：只返回本人消息与最新事件状态。
func (h *Handler) SessionMessages(c *gin.Context) {
	h.dmProxy(c, http.MethodGet, "/internal/dialog/sessions/:id/messages", "session id", true)
}

// DeleteSession DELETE /api/v1/sessions/:id：删除本人会话。
func (h *Handler) DeleteSession(c *gin.Context) {
	h.dmProxy(c, http.MethodDelete, "/internal/dialog/sessions/:id", "session id", true)
}

// MeModelsProxy 透传当前用户自定义模型配置 CRUD 到 DialogManager /internal/dialog/models*。
func (h *Handler) MeModelsProxy(method string, withID bool) gin.HandlerFunc {
	dmPath := "/internal/dialog/models"
	if withID {
		dmPath += "/:id"
	}
	return func(c *gin.Context) {
		h.dmProxy(c, method, dmPath, "model id", withID)
	}
}

// DMUserProxy 透传当前用户的会话文件夹等轻量配置 CRUD 到 DialogManager。
func (h *Handler) DMUserProxy(method, dmPath string, withID bool) gin.HandlerFunc {
	return func(c *gin.Context) {
		h.dmProxy(c, method, dmPath, "id", withID)
	}
}
