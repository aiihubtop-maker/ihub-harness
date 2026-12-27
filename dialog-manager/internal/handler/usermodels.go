package handler

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"

	"ihub-agents/dialog-manager/internal/usermodels"
)

func parseRemoteMCPIDs(ext map[string]json.RawMessage) []string {
	if len(ext) == 0 {
		return nil
	}
	raw, ok := ext["remote_mcp_ids"]
	if !ok || len(raw) == 0 {
		return nil
	}
	var ids []string
	if err := json.Unmarshal(raw, &ids); err != nil {
		return nil
	}
	return ids
}

func extractModelOwner(c *gin.Context) (usermodels.Owner, bool) {
	owner := usermodels.Owner{
		UserID: strings.TrimSpace(c.GetHeader("X-User-Id")),
	}
	if owner.UserID == "" {
		envelope(c, http.StatusUnauthorized, 10002, "missing identity headers", nil)
		return usermodels.Owner{}, false
	}
	return owner, true
}

func writeModelErr(c *gin.Context, err error) {
	switch {
	case errors.Is(err, usermodels.ErrInvalid):
		envelope(c, http.StatusBadRequest, 10001, err.Error(), nil)
	case errors.Is(err, usermodels.ErrNotFound):
		envelope(c, http.StatusNotFound, 10004, "custom model not found", nil)
	default:
		envelope(c, http.StatusInternalServerError, 10000, "custom model operation failed", nil)
	}
}

// ListCustomModels GET /internal/dialog/models 仅返回当前用户的脱敏模型配置。
func (h *Handler) ListCustomModels(c *gin.Context) {
	owner, ok := extractModelOwner(c)
	if !ok {
		return
	}
	if h.models == nil {
		envelope(c, http.StatusServiceUnavailable, 10003, "custom models store unavailable", nil)
		return
	}
	items, err := h.models.List(c.Request.Context(), owner)
	if err != nil {
		writeModelErr(c, err)
		return
	}
	envelope(c, http.StatusOK, 0, "ok", gin.H{"models": items})
}

// CreateCustomModel POST /internal/dialog/models 新增当前用户的自定义模型。
func (h *Handler) CreateCustomModel(c *gin.Context) {
	owner, ok := extractModelOwner(c)
	if !ok {
		return
	}
	if h.models == nil {
		envelope(c, http.StatusServiceUnavailable, 10003, "custom models store unavailable", nil)
		return
	}
	var in usermodels.SaveInput
	if err := c.ShouldBindJSON(&in); err != nil {
		envelope(c, http.StatusBadRequest, 10001, "invalid request body", nil)
		return
	}
	created, err := h.models.Create(c.Request.Context(), owner, in)
	if err != nil {
		writeModelErr(c, err)
		return
	}
	envelope(c, http.StatusOK, 0, "ok", created)
}

// UpdateCustomModel PUT /internal/dialog/models/:id 更新当前用户的自定义模型（api_key 留空保留原密钥）。
func (h *Handler) UpdateCustomModel(c *gin.Context) {
	owner, ok := extractModelOwner(c)
	if !ok {
		return
	}
	if h.models == nil {
		envelope(c, http.StatusServiceUnavailable, 10003, "custom models store unavailable", nil)
		return
	}
	var in usermodels.SaveInput
	if err := c.ShouldBindJSON(&in); err != nil {
		envelope(c, http.StatusBadRequest, 10001, "invalid request body", nil)
		return
	}
	updated, err := h.models.Update(c.Request.Context(), owner, c.Param("id"), in)
	if err != nil {
		writeModelErr(c, err)
		return
	}
	envelope(c, http.StatusOK, 0, "ok", updated)
}

// DeleteCustomModel DELETE /internal/dialog/models/:id 删除当前用户的自定义模型。
func (h *Handler) DeleteCustomModel(c *gin.Context) {
	owner, ok := extractModelOwner(c)
	if !ok {
		return
	}
	if h.models == nil {
		envelope(c, http.StatusServiceUnavailable, 10003, "custom models store unavailable", nil)
		return
	}
	if err := h.models.Delete(c.Request.Context(), owner, c.Param("id")); err != nil {
		writeModelErr(c, err)
		return
	}
	envelope(c, http.StatusOK, 0, "ok", gin.H{"deleted": true})
}
