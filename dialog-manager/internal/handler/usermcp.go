package handler

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"

	"ihub-agents/dialog-manager/internal/usermcp"
)

func writeMCPErr(c *gin.Context, err error) {
	switch {
	case errors.Is(err, usermcp.ErrInvalid):
		envelope(c, http.StatusBadRequest, 10001, err.Error(), nil)
	case errors.Is(err, usermcp.ErrNotFound):
		envelope(c, http.StatusNotFound, 10004, "mcp server not found", nil)
	default:
		envelope(c, http.StatusInternalServerError, 10000, "mcp server operation failed", nil)
	}
}

// ListMCPServers GET /internal/dialog/mcp-servers 仅返回当前用户的脱敏远程 MCP 配置。
func (h *Handler) ListMCPServers(c *gin.Context) {
	owner, ok := extractModelOwner(c)
	if !ok {
		return
	}
	if h.mcps == nil {
		envelope(c, http.StatusServiceUnavailable, 10003, "mcp servers store unavailable", nil)
		return
	}
	items, err := h.mcps.List(c.Request.Context(), owner)
	if err != nil {
		writeMCPErr(c, err)
		return
	}
	envelope(c, http.StatusOK, 0, "ok", gin.H{"servers": items})
}

// CreateMCPServer POST /internal/dialog/mcp-servers 新增当前用户的远程 HTTP MCP 服务。
func (h *Handler) CreateMCPServer(c *gin.Context) {
	owner, ok := extractModelOwner(c)
	if !ok {
		return
	}
	if h.mcps == nil {
		envelope(c, http.StatusServiceUnavailable, 10003, "mcp servers store unavailable", nil)
		return
	}
	var in usermcp.SaveInput
	if err := c.ShouldBindJSON(&in); err != nil {
		envelope(c, http.StatusBadRequest, 10001, "invalid request body", nil)
		return
	}
	created, err := h.mcps.Create(c.Request.Context(), owner, in)
	if err != nil {
		writeMCPErr(c, err)
		return
	}
	envelope(c, http.StatusOK, 0, "ok", created)
}

// UpdateMCPServer PUT /internal/dialog/mcp-servers/:id 更新当前用户的远程 HTTP MCP 服务。
func (h *Handler) UpdateMCPServer(c *gin.Context) {
	owner, ok := extractModelOwner(c)
	if !ok {
		return
	}
	if h.mcps == nil {
		envelope(c, http.StatusServiceUnavailable, 10003, "mcp servers store unavailable", nil)
		return
	}
	var in usermcp.SaveInput
	if err := c.ShouldBindJSON(&in); err != nil {
		envelope(c, http.StatusBadRequest, 10001, "invalid request body", nil)
		return
	}
	updated, err := h.mcps.Update(c.Request.Context(), owner, c.Param("id"), in)
	if err != nil {
		writeMCPErr(c, err)
		return
	}
	envelope(c, http.StatusOK, 0, "ok", updated)
}

// DeleteMCPServer DELETE /internal/dialog/mcp-servers/:id 删除当前用户的远程 HTTP MCP 服务。
func (h *Handler) DeleteMCPServer(c *gin.Context) {
	owner, ok := extractModelOwner(c)
	if !ok {
		return
	}
	if h.mcps == nil {
		envelope(c, http.StatusServiceUnavailable, 10003, "mcp servers store unavailable", nil)
		return
	}
	if err := h.mcps.Delete(c.Request.Context(), owner, c.Param("id")); err != nil {
		writeMCPErr(c, err)
		return
	}
	envelope(c, http.StatusOK, 0, "ok", gin.H{"deleted": true})
}

// RefreshMCPServer POST /internal/dialog/mcp-servers/:id/refresh 调用远端 tools/list 更新工具快照。
func (h *Handler) RefreshMCPServer(c *gin.Context) {
	owner, ok := extractModelOwner(c)
	if !ok {
		return
	}
	if h.mcps == nil {
		envelope(c, http.StatusServiceUnavailable, 10003, "mcp servers store unavailable", nil)
		return
	}
	updated, err := h.mcps.Refresh(c.Request.Context(), owner, c.Param("id"))
	if err != nil {
		// 刷新失败时已在 Store 记录 last_error；返回错误 Envelope。
		writeMCPErr(c, err)
		return
	}
	envelope(c, http.StatusOK, 0, "ok", updated)
}
