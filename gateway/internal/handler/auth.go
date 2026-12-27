package handler

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"

	authsrvhandler "ihub-agents/gateway/internal/authsrv/handler"
	"ihub-agents/gateway/internal/config"
)

// identity 是转发给下游时重建的用户级身份（无 tenant/project）。
type identity struct {
	UserID   string
	Roles    []string
	Features []string
}

// credentialValidator 由进程内 authsrv.Handler 实现。
type credentialValidator interface {
	ValidateCredential(ctx context.Context, credential string) (authsrvhandler.Identity, error)
}

// identityHeaders 下游身份头只保留用户级字段；客户端伪造头一律由转发层覆盖。
func identityHeaders(id identity) map[string]string {
	headers := map[string]string{
		"X-User-Id": id.UserID,
	}
	if len(id.Roles) > 0 {
		headers["X-User-Roles"] = strings.Join(id.Roles, ",")
	}
	if len(id.Features) > 0 {
		headers["X-User-Features"] = strings.Join(id.Features, ",")
	}
	return headers
}

func extractCredential(c *gin.Context) string {
	if authz := c.GetHeader("Authorization"); strings.HasPrefix(strings.ToLower(authz), "bearer ") {
		if v := strings.TrimSpace(authz[7:]); v != "" {
			return v
		}
	}
	if v := strings.TrimSpace(c.GetHeader("X-API-Key")); v != "" {
		return v
	}
	// 仅接受 Header 凭证，拒绝 URL 查询参数传凭证防日志泄露。
	return ""
}

// authenticate 双凭证（Session Token / 个人 API Key）统一经进程内 authsrv 校验。
func (h *Handler) authenticate(c *gin.Context) (identity, bool) {
	if !h.cfg.Auth.Enabled {
		if h.cfg.App.Env != "" && h.cfg.App.Env != "local" {
			envelope(c, http.StatusInternalServerError, 10000, "auth cannot be disabled in non-local environment", nil)
			return identity{}, false
		}
		// local 关闭鉴权时的开发身份。
		return identity{UserID: "local-dev", Roles: []string{"user"}}, true
	}
	cred := extractCredential(c)
	if cred == "" {
		envelope(c, http.StatusUnauthorized, 11001, "missing credential", nil)
		return identity{}, false
	}
	id, err := h.auth.ValidateCredential(c.Request.Context(), cred)
	if err != nil {
		var credentialErr *authsrvhandler.CredentialError
		if errors.As(err, &credentialErr) {
			envelope(c, credentialErr.HTTPStatus, credentialErr.Code, credentialErr.Message, nil)
			return identity{}, false
		}
		envelope(c, http.StatusInternalServerError, 10000, "credential validation failed", nil)
		return identity{}, false
	}
	return identity{
		UserID: id.UserID, Roles: id.Roles, Features: id.Features,
	}, true
}

func (h *Handler) allowUserRate(c *gin.Context, id identity, policy config.Policy) bool {
	key := id.UserID + ":" + routeKey(c)
	if !h.limiter.AllowWithRate(key, policy.RPS, policy.Burst) {
		envelope(c, http.StatusTooManyRequests, 12001, "rate limited", nil)
		return false
	}
	return true
}

func routeKey(c *gin.Context) string {
	if fp := c.FullPath(); fp != "" {
		return fp
	}
	return c.Request.URL.Path
}
