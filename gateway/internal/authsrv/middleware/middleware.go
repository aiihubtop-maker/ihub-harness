package middleware

import (
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"

	"ihub-agents/gateway/internal/authsrv/store"
)

const (
	// RequestIDKey 与 gateway/internal/middleware 的同名键保持一致，
	// 通用 RequestID/Logger/Recovery/CORS 中间件统一复用网关公共包。
	RequestIDKey    = "request_id"
	CurrentUserKey  = "current_user"
	CurrentTokenKey = "current_session_token"
)

// BearerToken 大小写不敏感地提取 Authorization: Bearer <token>，
// 与公网 gateway 的凭证提取口径保持一致；缺失或非 Bearer 方案返回空串。
func BearerToken(authz string) string {
	const prefix = "bearer "
	if len(authz) >= len(prefix) && strings.EqualFold(authz[:len(prefix)], prefix) {
		return strings.TrimSpace(authz[len(prefix):])
	}
	return ""
}

// SessionAuth 校验 Authorization Bearer Session Token 并注入当前用户。
func SessionAuth(st store.Store) gin.HandlerFunc {
	return func(c *gin.Context) {
		token := BearerToken(c.GetHeader("Authorization"))
		if token == "" {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
				"code": 11001, "message": "missing session token",
				"request_id": c.GetString(RequestIDKey), "data": nil,
			})
			return
		}
		ctx := c.Request.Context()
		u, err := st.ValidateSession(ctx, token)
		if err != nil {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
				"code": 11001, "message": "invalid session token",
				"request_id": c.GetString(RequestIDKey), "data": nil,
			})
			return
		}
		c.Set(CurrentUserKey, u)
		c.Set(CurrentTokenKey, token)
		c.Next()
	}
}

// RequireAdmin 校验当前登录用户是否具备 admin 角色。
func RequireAdmin() gin.HandlerFunc {
	return func(c *gin.Context) {
		v, ok := c.Get(CurrentUserKey)
		u, castOK := v.(*store.User)
		if !ok || !castOK || u == nil {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
				"code": 11001, "message": "unauthorized",
				"request_id": c.GetString(RequestIDKey), "data": nil,
			})
			return
		}
		for _, r := range u.Roles {
			if r == "admin" {
				c.Next()
				return
			}
		}
		c.AbortWithStatusJSON(http.StatusForbidden, gin.H{
			"code": 11003, "message": "admin role required",
			"request_id": c.GetString(RequestIDKey), "data": nil,
		})
	}
}
