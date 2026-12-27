package handler

import (
	"errors"
	"net/http"
	"slices"
	"strings"

	"github.com/gin-gonic/gin"

	"ihub-agents/gateway/internal/authsrv/middleware"
	"ihub-agents/gateway/internal/authsrv/store"
)

func fail(c *gin.Context, err error) {
	switch {
	case errors.Is(err, store.ErrExists):
		envelope(c, 409, 11002, "username or email already taken", nil)
	case errors.Is(err, store.ErrInvalid):
		envelope(c, 401, 11001, "invalid credentials", nil)
	case errors.Is(err, store.ErrNotFound):
		envelope(c, 404, 10002, "not found", nil)
	case errors.Is(err, store.ErrNicknameExhausted):
		envelope(c, 503, 11006, err.Error(), nil)
	default:
		envelope(c, 500, 10000, "auth operation failed", nil)
	}
}

func current(c *gin.Context) *store.User {
	return c.MustGet(middleware.CurrentUserKey).(*store.User)
}

func platform(c *gin.Context) bool {
	return slices.Contains(current(c).Roles, "platform_admin")
}

type credentials struct {
	Username string `json:"username" binding:"omitempty,max=64"`
	Email    string `json:"email" binding:"omitempty,email"`
	Password string `json:"password"`
}

type signup struct {
	Username string   `json:"username" binding:"required,max=64"`
	Email    string   `json:"email" binding:"required,email"`
	Password string   `json:"password" binding:"required"`
	Roles    []string `json:"roles"`
}

func bad(c *gin.Context) { envelope(c, http.StatusBadRequest, 10001, "invalid request", nil) }

// AdminCreateUser 管理端直接建用户。
func (h *Handler) AdminCreateUser(c *gin.Context) {
	var r signup
	if c.ShouldBindJSON(&r) != nil || strings.TrimSpace(r.Username) == "" || len(r.Password) < 8 || len(r.Password) > 72 {
		bad(c)
		return
	}
	if !platform(c) && slices.Contains(r.Roles, "platform_admin") {
		envelope(c, http.StatusForbidden, 11003, "platform_admin role required", nil)
		return
	}
	u, err := h.store.CreateUser(c.Request.Context(), store.Input{
		Username: r.Username, Email: r.Email, Password: r.Password, Admin: true, Roles: r.Roles,
	})
	if err != nil {
		fail(c, err)
		return
	}
	profile, _ := h.store.Profile(c.Request.Context(), u, nil)
	envelope(c, 201, 0, "ok", identity(u, profile))
}

func (h *Handler) Login(c *gin.Context) {
	var r struct {
		Username string `json:"username" binding:"required,max=64"`
		Password string `json:"password" binding:"required"`
	}
	if c.ShouldBindJSON(&r) != nil || strings.TrimSpace(r.Username) == "" || r.Password == "" {
		bad(c)
		return
	}
	res, err := h.store.Login(c.Request.Context(), store.Input{
		Username: r.Username, Password: r.Password,
	})
	if err != nil {
		fail(c, err)
		return
	}
	data := identity(res.User, res.Profile)
	data["token"] = res.Session.Token
	data["expires_at"] = res.Session.ExpiresAt
	envelope(c, 200, 0, "ok", data)
}

func identity(u *store.User, profile *store.Profile) gin.H {
	features := u.Features
	if features == nil {
		features = []string{}
	}
	nickname, avatar := "", ""
	if profile != nil {
		nickname, avatar = profile.Nickname, profile.Avatar
	}
	return gin.H{
		"user_id": u.ID, "username": u.Username, "email": u.Email,
		"roles": u.Roles, "features": features,
		"nickname": nickname, "avatar_url": avatar,
	}
}

func (h *Handler) Me(c *gin.Context) {
	u := current(c)
	var patch *store.ProfilePatch
	if c.Request.Method == "PATCH" {
		patch = &store.ProfilePatch{}
		if c.ShouldBindJSON(patch) != nil || patch.Email != nil ||
			(patch.Nickname != nil && strings.TrimSpace(*patch.Nickname) == "") {
			bad(c)
			return
		}
	}
	profile, err := h.store.Profile(c.Request.Context(), u, patch)
	if err != nil {
		fail(c, err)
		return
	}
	envelope(c, 200, 0, "ok", identity(u, profile))
}
