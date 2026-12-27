package handler

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"ihub-agents/streamer/internal/auth"
	"ihub-agents/streamer/internal/buffer"
	"ihub-agents/streamer/internal/config"
	"ihub-agents/streamer/internal/middleware"
)

const maxPublishBodyBytes int64 = 2 << 20 // 2 MiB

type Handler struct {
	cfg       *config.Config
	hub       *buffer.Hub
	validator auth.BearerValidator
	owner     auth.SessionOwnershipChecker
}

func New(cfg *config.Config, hub *buffer.Hub) *Handler {
	v := &auth.HTTPBearerValidator{BaseURL: cfg.AuthURL(), Env: cfg.App.Env}
	return &Handler{
		cfg: cfg, hub: hub, validator: v,
		owner: &auth.HTTPSessionChecker{BaseURL: cfg.Upstreams["dialog_manager"], Env: cfg.App.Env},
	}
}

// NewWithValidator 注入替身 Bearer 校验器（测试/本地）。
func NewWithValidator(cfg *config.Config, hub *buffer.Hub, v auth.BearerValidator) *Handler {
	if v == nil {
		v = &auth.HTTPBearerValidator{BaseURL: cfg.AuthURL(), Env: cfg.App.Env}
	}
	return &Handler{
		cfg: cfg, hub: hub, validator: v,
		owner: &auth.HTTPSessionChecker{BaseURL: cfg.Upstreams["dialog_manager"], Env: cfg.App.Env},
	}
}

func envelope(c *gin.Context, status, code int, message string, data any) {
	c.JSON(status, gin.H{"code": code, "message": message,
		"request_id": c.GetString(middleware.RequestIDKey), "data": data})
}

func (h *Handler) Health(c *gin.Context) {
	backend := "memory"
	if h.hub != nil && h.hub.Store() != nil {
		backend = h.hub.Store().Kind()
	}
	envelope(c, http.StatusOK, 0, "ok", gin.H{
		"service":        "streamer",
		"env":            h.cfg.App.Env,
		"buffer_backend": backend,
	})
}

// Publish POST /internal/stream/publish：内网发布入口（router 层强制校验 X-Internal-Token）。
func (h *Handler) Publish(c *gin.Context) {
	if c.Request.ContentLength > maxPublishBodyBytes {
		envelope(c, http.StatusRequestEntityTooLarge, 10001, "request body too large", nil)
		return
	}
	raw, err := io.ReadAll(io.LimitReader(c.Request.Body, maxPublishBodyBytes+1))
	if err != nil {
		envelope(c, http.StatusBadRequest, 10001, "read body failed", nil)
		return
	}
	if int64(len(raw)) > maxPublishBodyBytes {
		envelope(c, http.StatusRequestEntityTooLarge, 10001, "request body too large", nil)
		return
	}
	var e buffer.Event
	if err := json.Unmarshal(raw, &e); err != nil || (e.SessionID == "" && e.UserID == "") || e.Type == "" {
		envelope(c, http.StatusBadRequest, 10001, "session_id/user_id and type required", nil)
		return
	}
	if e.RequestID == "" {
		e.RequestID = c.GetString(middleware.RequestIDKey)
	}
	var mismatch bool
	if e.UserID, mismatch = resolveHeaderOrBody(c.GetHeader("X-User-Id"), e.UserID); mismatch {
		envelope(c, http.StatusBadRequest, 10001, "user_id header/body mismatch", nil)
		return
	}
	envelope(c, http.StatusOK, 0, "ok", h.hub.Publish(e))
}

func resolveHeaderOrBody(headerVal, bodyVal string) (string, bool) {
	hv := strings.TrimSpace(headerVal)
	bv := strings.TrimSpace(bodyVal)
	if hv != "" && bv != "" && hv != bv {
		return "", true
	}
	if hv != "" {
		return hv, false
	}
	return bv, false
}

// Stream GET /api/v1/stream：SSE 长连接。
// 支持 ?ticket= 短时效 HMAC 票据 与 Authorization: Bearer 双凭证；
// 强制校验连接身份 (user_id) 与目标会话归属一致，不一致返 403。
// 支持 ?user_channel=1 订阅用户级通知通道；禁止会话专用 ticket 串用用户通道。
// 重连按 run_id 从 last_seq + 1 逐包补发，发现缺口显式下发 replay_gap 并闭合连接。
func (h *Handler) Stream(c *gin.Context) {
	identity, ok := h.authenticate(c)
	if !ok {
		return
	}

	userChannelFlag := isTruthyQuery(c.Query("user_channel"))
	sessionID := strings.TrimSpace(c.Query("session_id"))
	if sessionID == "" {
		sessionID = strings.TrimSpace(c.GetHeader("X-Session-Id"))
	}

	if userChannelFlag {
		if sessionID != "" {
			envelope(c, http.StatusBadRequest, 10001, "user_channel cannot specify session_id", nil)
			return
		}
		if identity.SessionID != "" {
			envelope(c, http.StatusForbidden, 11003, "session-scoped ticket forbidden on user channel", nil)
			return
		}
	} else {
		if identity.SessionID != "" {
			if sessionID == "" {
				sessionID = identity.SessionID
			} else if sessionID != identity.SessionID {
				envelope(c, http.StatusForbidden, 11003, "session mismatch with ticket", nil)
				return
			}
		}
		if sessionID != "" {
			// 归属事实源唯一在 DialogManager；Streamer 不维护也不信任本地归属缓存
			if h.owner == nil {
				envelope(c, http.StatusBadGateway, 10003, "session ownership unavailable", nil)
				return
			}
			owned, err := h.owner.CheckSession(c.Request.Context(), identity, sessionID)
			if err != nil {
				var authErr *auth.Error
				if errors.As(err, &authErr) {
					envelope(c, authErr.HTTPStatus, authErr.Code, authErr.Message, nil)
					return
				}
				envelope(c, http.StatusBadGateway, 10003, "session ownership unavailable", nil)
				return
			}
			if !owned {
				envelope(c, http.StatusForbidden, 11003, "session ownership mismatch", nil)
				return
			}
		}
	}

	if sessionID == "" && identity.UserID == "" {
		envelope(c, http.StatusForbidden, 11003, "user identity required", nil)
		return
	}

	settings := h.cfg.Effective()
	runID := strings.TrimSpace(c.Query("run_id"))
	lastSeq, lastEventID := parseReconnectCursor(c)

	sub := h.hub.SubscribeStream(buffer.SubscribeOptions{
		SessionID:   sessionID,
		UserID:      identity.UserID,
		RunID:       runID,
		LastSeq:     lastSeq,
		LastEventID: lastEventID,
		QueueSize:   settings.SubscriberQueueSize,
	})
	defer sub.Cancel()

	c.Header("Content-Type", "text/event-stream")
	c.Header("Cache-Control", "no-cache")
	c.Header("Connection", "keep-alive")
	c.Header("X-Accel-Buffering", "no")
	flusher, ok := c.Writer.(http.Flusher)
	if !ok {
		envelope(c, http.StatusInternalServerError, 50000, "streaming unsupported", nil)
		return
	}

	// Q23：发现缓冲过期或序列缺口时显式发送 replay_gap 并结束本次连接，绝不静默跳号。
	if sub.Gap != nil {
		gapPayload, _ := json.Marshal(map[string]any{
			"type":                "replay_gap",
			"run_id":              sub.Gap.RunID,
			"session_id":          sessionID,
			"last_seq":            sub.Gap.LastSeq,
			"expected_seq":        sub.Gap.ExpectedSeq,
			"first_available_seq": sub.Gap.FirstAvailableSeq,
			"reason":              sub.Gap.Reason,
		})
		fmt.Fprintf(c.Writer, "event: replay_gap\ndata: %s\n\n", gapPayload)
		flusher.Flush()
		return
	}

	sent := map[string]bool{}
	write := func(e buffer.Event) bool {
		key := e.RunID + "|" + strconv.FormatInt(e.Seq, 10) + "|" + e.Type + "|" + e.EventID
		if sent[key] {
			return false
		}
		seqKey := e.RunID + "|" + strconv.FormatInt(e.Seq, 10) + "|" + e.Type
		if sent[seqKey] {
			return false
		}
		sent[key] = true
		sent[seqKey] = true
		data, _ := json.Marshal(e)
		fmt.Fprintf(c.Writer, "id: %s\nevent: %s\ndata: %s\n\n", e.EventID, e.Type, data)
		flusher.Flush()
		return true
	}
	liveOnly := isTruthyQuery(c.Query("live_only"))
	if !liveOnly {
		for _, e := range sub.Replay {
			write(e)
		}
	} else {
		_, _ = fmt.Fprintf(c.Writer, ": connected\n\n")
		flusher.Flush()
	}

	// 连接建立时按本地配置解析心跳并固定。
	heartbeat := time.Duration(settings.HeartbeatSeconds) * time.Second
	if heartbeat <= 0 {
		heartbeat = 15 * time.Second
	}
	ticker := time.NewTicker(heartbeat)
	defer ticker.Stop()
	for {
		select {
		case <-c.Request.Context().Done():
			return
		case <-sub.Overflow:
			// 慢客户端实时队列溢出：主动闭合连接，触发客户端携带 last_seq 重连从缓冲无损追赶。
			return
		case e := <-sub.Live:
			if runID != "" && e.RunID != runID {
				continue
			}
			write(e)
		case <-ticker.C:
			fmt.Fprintf(c.Writer, ": heartbeat %d\n\n", time.Now().UnixMilli())
			flusher.Flush()
		}
	}
}

func isTruthyQuery(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "1", "true", "yes":
		return true
	default:
		return false
	}
}

func parseReconnectCursor(c *gin.Context) (lastSeq int64, lastEventID string) {
	candidates := []string{
		strings.TrimSpace(c.Query("last_seq")),
		strings.TrimSpace(c.Query("last_event_id")),
		strings.TrimSpace(c.GetHeader("Last-Event-ID")),
	}
	for _, raw := range candidates {
		if raw == "" {
			continue
		}
		if seq, ok := buffer.ResolveLastSeq(raw); ok {
			return seq, raw
		}
		// 非数字/非 delta_ 前缀的事件 ID（如 UUID），交给缓冲的 eventSeq 索引反查。
		if _, err := strconv.ParseInt(raw, 10, 64); err != nil && lastEventID == "" {
			lastEventID = raw
		}
	}
	return 0, lastEventID
}

func (h *Handler) authenticate(c *gin.Context) (auth.Identity, bool) {
	if ticket := c.Query("ticket"); ticket != "" {
		id, err := auth.VerifyTicket(h.cfg.Streamer.TicketSecret, ticket)
		if err != nil {
			envelope(c, http.StatusUnauthorized, 11001, "invalid stream ticket: "+err.Error(), nil)
			return auth.Identity{}, false
		}
		return id, true
	}
	authz := c.GetHeader("Authorization")
	if strings.HasPrefix(strings.ToLower(authz), "bearer ") {
		bearer := strings.TrimSpace(authz[7:])
		if h.validator == nil {
			envelope(c, http.StatusBadGateway, 10003, "auth unavailable", nil)
			return auth.Identity{}, false
		}
		id, err := h.validator.Validate(c.Request.Context(), bearer)
		if err != nil {
			var authErr *auth.Error
			if errors.As(err, &authErr) {
				envelope(c, authErr.HTTPStatus, authErr.Code, authErr.Message, nil)
				return auth.Identity{}, false
			}
			envelope(c, http.StatusUnauthorized, 11001, "invalid bearer: "+err.Error(), nil)
			return auth.Identity{}, false
		}
		return id, true
	}
	envelope(c, http.StatusUnauthorized, 11001, "missing ticket or bearer", nil)
	return auth.Identity{}, false
}
