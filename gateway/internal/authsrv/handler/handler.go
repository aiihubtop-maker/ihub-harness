package handler

import (
	"context"
	"errors"
	"net/http"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"ihub-agents/gateway/internal/authsrv/middleware"
	"ihub-agents/gateway/internal/authsrv/store"
)

type Handler struct {
	env        string
	store      store.Store
	identities *identityCache
}

// New 装配认证处理器；env 用于健康检查等环境标识，cacheTTLSeconds 为进程内身份缓存 TTL。
func New(env string, st store.Store, cacheTTLSeconds int) *Handler {
	return &Handler{
		env:        env,
		store:      st,
		identities: newIdentityCache(cacheTTLSeconds),
	}
}

// Identity 是用户级身份（无租户、无项目）。
type Identity struct {
	UserID   string   `json:"user_id"`
	Roles    []string `json:"roles"`
	Features []string `json:"features"`
	AuthType string   `json:"auth_type"`
}

// CredentialError 区分 401 无效凭证与 500 内部错误。
type CredentialError struct {
	HTTPStatus int
	Code       int
	Message    string
}

func (e *CredentialError) Error() string {
	return e.Message
}

// SeedLocal local 环境注入开发管理员用户与 Key，便于联调。
func SeedLocal(st store.Store) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	email := strings.TrimSpace(os.Getenv("AUTH_DEV_EMAIL"))
	if email == "" {
		email = "dev@ihub.local"
	}
	u, err := st.CreateUser(ctx, store.Input{
		Username: "dev", Email: email, Password: "dev-password",
		Roles: []string{"admin", "platform_admin", "user"},
	})
	if errors.Is(err, store.ErrExists) {
		// 已存在则读取后补种子 Key
		if u, err = st.GetUser(ctx, "dev"); err != nil {
			// username 大小写/邮箱不可知时忽略：Key 仅在新库首次播种
			return nil
		}
	}
	if err != nil {
		return err
	}
	key := os.Getenv("AUTH_DEV_API_KEY")
	if key == "" {
		key = "ihub-dev-key"
	}
	return st.SeedKey(ctx, key, u)
}

func envelope(c *gin.Context, status, code int, message string, data any) {
	c.JSON(status, gin.H{
		"code": code, "message": message,
		"request_id": c.GetString(middleware.RequestIDKey), "data": data,
	})
}

func (h *Handler) Health(c *gin.Context) {
	envelope(c, http.StatusOK, 0, "ok", gin.H{"service": "auth", "env": h.env})
}

type validateReq struct {
	APIKey       string `json:"api_key"`
	SessionToken string `json:"session_token"`
}

// ValidateCredential 进程内校验个人 API Key 或登录 Session Token，返回用户级身份。
// 成功结果按凭证哈希做本地缓存（TTL 由 auth.cache_ttl_seconds 配置）；
// 吊销/变更由写路径直接调用 identities.invalidate* 即时失效。
func (h *Handler) ValidateCredential(ctx context.Context, credential string) (Identity, error) {
	credential = strings.TrimSpace(credential)
	if credential == "" {
		return Identity{}, &CredentialError{HTTPStatus: http.StatusUnauthorized, Code: 11001, Message: "missing credential"}
	}
	cacheKey := store.HashToken(credential)
	if id, ok := h.identities.get(cacheKey); ok {
		return id, nil
	}
	var (
		u        *store.User
		err      error
		authType string
	)
	if strings.HasPrefix(credential, "ihub_") {
		authType = "api_key"
		u, err = h.store.ValidateAPIKey(ctx, credential)
	} else {
		authType = "session"
		u, err = h.store.ValidateSession(ctx, credential)
	}
	if err != nil {
		return Identity{}, &CredentialError{HTTPStatus: http.StatusUnauthorized, Code: 11001, Message: "invalid credential"}
	}
	id := Identity{
		UserID: u.ID, Roles: u.Roles, Features: u.Features, AuthType: authType,
	}
	h.identities.put(cacheKey, id)
	return id, nil
}

// InvalidateByKeyHash 按 key_hash/token_hash 清除凭证缓存（供同进程其他组件调用）。
func (h *Handler) InvalidateByKeyHash(keyHash string) {
	h.identities.invalidateKey(keyHash)
}

// InvalidateByUser 清除指定用户的全部凭证缓存（角色/特性/套餐变更、禁用等）。
func (h *Handler) InvalidateByUser(userID string) {
	h.identities.invalidateUser(userID)
}

// Validate 供内网 listener 的 /internal/auth/validate 调用。
func (h *Handler) Validate(c *gin.Context) {
	var req validateReq
	if err := c.ShouldBindJSON(&req); err != nil {
		envelope(c, http.StatusBadRequest, 10001, "invalid request", nil)
		return
	}
	credential := strings.TrimSpace(req.APIKey)
	if credential == "" {
		credential = strings.TrimSpace(req.SessionToken)
	}
	if credential == "" {
		credential = middleware.BearerToken(c.GetHeader("Authorization"))
	}
	id, err := h.ValidateCredential(c.Request.Context(), credential)
	if err != nil {
		var ce *CredentialError
		if errors.As(err, &ce) {
			envelope(c, ce.HTTPStatus, ce.Code, ce.Message, nil)
			return
		}
		envelope(c, http.StatusUnauthorized, 11001, "invalid credential", nil)
		return
	}
	envelope(c, http.StatusOK, 0, "ok", id)
}

// Logout 销毁当前登录会话并直接失效该会话的身份缓存。
func (h *Handler) Logout(c *gin.Context) {
	token := c.GetString(middleware.CurrentTokenKey)
	ctx := c.Request.Context()
	if err := h.store.DeleteSession(ctx, token); err != nil {
		envelope(c, http.StatusInternalServerError, 10000, "logout failed", nil)
		return
	}
	h.identities.invalidateKey(store.HashToken(token))
	envelope(c, http.StatusOK, 0, "ok", gin.H{"logged_out": true})
}

type createKeyReq struct {
	UserID  string `json:"user_id" binding:"required"`
	TTLDays int    `json:"ttl_days"`
}

// CreateAPIKey 签发 Key，明文只在本次响应返回一次。
func (h *Handler) CreateAPIKey(c *gin.Context) {
	var req createKeyReq
	if err := c.ShouldBindJSON(&req); err != nil {
		envelope(c, http.StatusBadRequest, 10001, "invalid request", nil)
		return
	}
	plain, k, err := h.store.CreateAPIKey(c.Request.Context(), strings.TrimSpace(req.UserID), time.Duration(req.TTLDays)*24*time.Hour)
	if errors.Is(err, store.ErrNotFound) {
		envelope(c, http.StatusNotFound, 10002, "user not found", nil)
		return
	}
	if err != nil {
		envelope(c, http.StatusInternalServerError, 10000, "create key failed", nil)
		return
	}
	data := gin.H{
		"key_id": k.ID, "api_key": plain, "user_id": k.UserID,
	}
	if !k.ExpiresAt.IsZero() {
		data["expires_at"] = k.ExpiresAt.Format(time.RFC3339)
	}
	envelope(c, http.StatusCreated, 0, "ok", data)
}

func (h *Handler) RevokeAPIKey(c *gin.Context) {
	ctx := c.Request.Context()
	keyHash, err := h.store.RevokeAPIKey(ctx, c.Param("id"))
	if err != nil {
		envelope(c, http.StatusNotFound, 10002, "key not found", nil)
		return
	}
	h.identities.invalidateKey(keyHash)
	envelope(c, http.StatusOK, 0, "ok", gin.H{"key_id": c.Param("id"), "revoked": true})
}

func (h *Handler) AdminListAPIKeys(c *gin.Context) {
	list, err := h.store.ListAPIKeys(c.Request.Context(), c.Query("user_id"))
	if err != nil {
		envelope(c, http.StatusInternalServerError, 10000, "list keys failed", nil)
		return
	}
	items := make([]gin.H, 0, len(list))
	for _, k := range list {
		item := gin.H{
			"key_id": k.ID, "user_id": k.UserID, "revoked": k.Revoked,
			"created_at": k.CreatedAt.Format(time.RFC3339),
		}
		if !k.ExpiresAt.IsZero() {
			item["expires_at"] = k.ExpiresAt.Format(time.RFC3339)
		}
		items = append(items, item)
	}
	envelope(c, http.StatusOK, 0, "ok", gin.H{"items": items})
}

func (h *Handler) AdminListUsers(c *gin.Context) {
	list, err := h.store.ListUsers(c.Request.Context())
	if err != nil {
		envelope(c, http.StatusInternalServerError, 10000, "list users failed", nil)
		return
	}
	items := make([]gin.H, 0, len(list))
	for _, u := range list {
		features := u.Features
		if features == nil {
			features = []string{}
		}
		items = append(items, gin.H{
			"user_id": u.ID, "username": u.Username, "email": u.Email,
			"roles": u.Roles, "features": features,
			"disabled": u.Disabled, "created_at": u.CreatedAt.Format(time.RFC3339),
		})
	}
	envelope(c, http.StatusOK, 0, "ok", gin.H{"items": items})
}

type adminUpdateUserReq struct {
	Roles    *[]string `json:"roles"`
	Features *[]string `json:"features"`
	Disabled *bool     `json:"disabled"`
}

func (h *Handler) AdminUpdateUser(c *gin.Context) {
	var req adminUpdateUserReq
	if err := c.ShouldBindJSON(&req); err != nil {
		envelope(c, http.StatusBadRequest, 10001, "invalid request", nil)
		return
	}
	ctx := c.Request.Context()
	userID := c.Param("id")
	before, err := h.store.GetUser(ctx, userID)
	if err != nil {
		fail(c, err)
		return
	}
	// 非 platform_admin 不能授予或剥夺 platform_admin 角色。
	if !platform(c) && (slices.Contains(before.Roles, "platform_admin") ||
		(req.Roles != nil && slices.Contains(*req.Roles, "platform_admin"))) {
		envelope(c, http.StatusForbidden, 11003, "platform_admin role required", nil)
		return
	}
	u, err := h.store.UpdateUser(ctx, userID, req.Roles, req.Features, req.Disabled)
	if errors.Is(err, store.ErrNotFound) {
		envelope(c, http.StatusNotFound, 10002, "user not found", nil)
		return
	}
	if err != nil {
		fail(c, err)
		return
	}
	// 角色/特性/套餐/启用状态变更后，直接清空该用户全部凭证缓存
	// （含 Session Token 与 API Key），保证权限变更即时生效。
	h.identities.invalidateUser(u.ID)
	envelope(c, http.StatusOK, 0, "ok", gin.H{
		"user_id": u.ID, "username": u.Username, "email": u.Email,
		"roles": u.Roles, "features": u.Features, "disabled": u.Disabled,
	})
}
