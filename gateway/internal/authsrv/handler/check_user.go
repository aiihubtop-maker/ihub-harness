package handler

import (
	"errors"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"

	"ihub-agents/gateway/internal/authsrv/store"
)

type checkUserReq struct {
	UserID string `json:"user_id"`
}

// CheckUser 供内网服务在后台触发前复核用户是否仍有效，
// 防止撤权广播在断线窗口内漏收。明确无权返回 HTTP 200 + allowed=false。
func (h *Handler) CheckUser(c *gin.Context) {
	var req checkUserReq
	if err := c.ShouldBindJSON(&req); err != nil {
		envelope(c, http.StatusBadRequest, 10001, "invalid request", nil)
		return
	}
	userID := strings.TrimSpace(req.UserID)
	if userID == "" {
		envelope(c, http.StatusBadRequest, 10001, "user_id required", nil)
		return
	}
	u, err := h.store.GetUser(c.Request.Context(), userID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			envelope(c, http.StatusOK, 0, "ok", gin.H{"allowed": false, "reason": "user_not_found"})
			return
		}
		envelope(c, http.StatusInternalServerError, 10000, "load user failed", nil)
		return
	}
	if u.Disabled {
		envelope(c, http.StatusOK, 0, "ok", gin.H{"allowed": false, "reason": "user_disabled"})
		return
	}
	envelope(c, http.StatusOK, 0, "ok", gin.H{
		"allowed": true, "user_id": u.ID, "roles": u.Roles,
	})
}
