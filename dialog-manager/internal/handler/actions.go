package handler

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"ihub-agents/dialog-manager/internal/approval"
	"ihub-agents/dialog-manager/internal/execution"
	"ihub-agents/dialog-manager/internal/persist"
	"ihub-agents/dialog-manager/internal/session"
)

type actionSpec struct {
	Type     string         `json:"type"`
	TargetID string         `json:"target_id"`
	EventKey string         `json:"event_key"`
	ArgsHash string         `json:"args_hash"`
	Payload  map[string]any `json:"payload"`
}

type chatInput struct {
	Extensions       map[string]json.RawMessage `json:"extensions,omitempty"`
	DesktopDevice    *string                    `json:"desktop_device"`
	Kind             string                     `json:"kind"` // message（缺省） | action
	Message          string                     `json:"message"`
	SessionID        string                     `json:"session_id"`
	ReplyToMessageID string                     `json:"reply_to_message_id"`
	ResponseMode     string                     `json:"response_mode"`    // auto | sync | stream | background
	ModelID          string                     `json:"model_id"`         // 透传给下游执行的模型标识
	EnableThinking   *bool                      `json:"enable_thinking"`  // 可选：单次请求覆盖思考模式开关
	ReasoningEffort  string                     `json:"reasoning_effort"` // 可选：low | medium | high
	IdempotencyKey   string                     `json:"idempotency_key"`
	Action           *actionSpec                `json:"action"`
}

func validResponseMode(m string) bool {
	switch strings.ToLower(strings.TrimSpace(m)) {
	case "", "auto", "sync", "stream", "background":
		return true
	}
	return false
}

// withMapValue 复制 map 后写入键值；会话快照/历史返回的 map 可能与其它请求共享，
// 不得在原 map 上原地修改，避免并发 map 读写竞争。
func withMapValue(src map[string]any, key string, value any) map[string]any {
	cp := make(map[string]any, len(src)+1)
	for k, v := range src {
		cp[k] = v
	}
	cp[key] = value
	return cp
}

func computeLocalArgsHash(snapshot map[string]any) string {
	raw, _ := json.Marshal(snapshot)
	sum := sha256.Sum256(raw)
	return "sha256:" + hex.EncodeToString(sum[:])
}

// handleActionInput 处理 kind=action 结构化交互动作，严禁进入 Pre-Process 与 NLU。
func (h *Handler) handleActionInput(c *gin.Context, requestID, userID string, req chatInput) {
	if req.Action == nil || strings.TrimSpace(req.Action.Type) == "" {
		envelope(c, http.StatusBadRequest, 10001, "action.type required", nil)
		return
	}
	if strings.TrimSpace(req.IdempotencyKey) == "" {
		envelope(c, http.StatusBadRequest, 10001, "idempotency_key required for action", nil)
		return
	}
	sessID := c.GetHeader("X-Session-Id")
	if sessID == "" {
		sessID = req.SessionID
	}
	act := req.Action
	if strings.EqualFold(strings.TrimSpace(act.Type), "regenerate") && act.TargetID == "" {
		act.TargetID = req.ReplyToMessageID
	}
	actType := strings.ToLower(strings.TrimSpace(act.Type))
	var desktopV2 *desktopV2Scope
	if actType == "regenerate" {
		// 路由参数与 handleRegenerateAction 取自同一份动作，禁止以顶层值覆盖。
		var valid bool
		desktopV2, valid = h.validateDesktopInput(c, &req)
		if !valid {
			return
		}
	} else if req.DesktopDevice != nil || hasExtensionsDesktop(req.Extensions) {
		// 恢复类动作不得携带清单或设备凭据：必须沿用父轮次冻结清单，禁止替换。
		envelope(c, http.StatusBadRequest, 10001, "desktop declaration forbidden on recovery action", nil)
		return
	}
	if strings.HasPrefix(act.TargetID, "desktop_") && isDesktopRecoveryAction(actType) {
		h.desktopAction(c, sessID, userID, actType, act)
		return
	}
	var sess *session.Session
	if actType == "approve" || actType == "reject" {
		// 授权角色代批允许同用户体系内的其他角色操作目标会话审批单，
		// 但必须解析到原会话 ID 交由归属校验判定；会话归属不可用即不复用。
		if existing, ok := h.sessions.Find(sessID); ok {
			sess = existing
		}
	}
	if actType == "feedback" || actType == "callback" || actType == "callback-func" {
		if sessID == "" || act.TargetID == "" {
			envelope(c, http.StatusBadRequest, 10001, "session and message required", nil)
			return
		}
		existing, ok := h.sessions.Find(sessID)
		if !ok || existing.UserID != userID {
			envelope(c, http.StatusNotFound, 10002, "session not found", nil)
			return
		}
		sess = existing
		group := "feedback"
		if actType != "feedback" && callbackRating(firstNonEmpty(strings.TrimSpace(act.EventKey), strOf(act.Payload, "event_name"))) == "" {
			group, _ = act.Payload["event_id"].(string)
		}
		key := [3]string{sess.ID, act.TargetID, group}
		if _, busy := h.callbacks.LoadOrStore(key, true); busy {
			envelope(c, http.StatusConflict, 13005, "callback in progress", nil)
			return
		}
		defer h.callbacks.Delete(key)
	}

	if sess == nil {
		sess = h.sessions.GetOrCreate(sessID, userID)
	}
	c.Header("X-Session-Id", sess.ID)

	// 幂等防重放：同一会话下相同 idempotency_key 直接返回上次处理结果
	if cached, ok := h.sessions.GetIdempotent(sess.ID, req.IdempotencyKey); ok {
		cached["idempotent_replay"] = true
		envelope(c, http.StatusOK, 0, "ok", cached)
		return
	}

	roles := parseRoles(c.GetHeader("X-User-Roles"))
	switch actType {
	case "approve":
		h.handleApproveAction(c, sess.ID, requestID, userID, roles, req.IdempotencyKey, act)
	case "reject":
		h.handleRejectAction(c, sess.ID, requestID, userID, roles, req.IdempotencyKey, act)
	case "event":
		h.handleEventAction(c, sess.ID, requestID, userID, req.IdempotencyKey, act)
	case "select_option", "submit_form":
		h.handleFormOrOptionAction(c, sess.ID, requestID, userID, req.IdempotencyKey, act)
	case "cancel":
		h.handleCancelAction(c, sess.ID, requestID, req.IdempotencyKey, act)
	case "regenerate":
		h.handleRegenerateAction(c, sess.ID, requestID, userID, req.IdempotencyKey, act, req, desktopV2)
	case "feedback":
		h.handleFeedbackAction(c, sess.ID, requestID, userID, req.IdempotencyKey, act)
	case "compact":
		modelID := strings.TrimSpace(req.ModelID)
		if modelID == "" {
			if p, ok := act.Payload["model_id"].(string); ok {
				modelID = strings.TrimSpace(p)
			}
		}
		h.handleCompactAction(c, sess.ID, requestID, userID, modelID)
	case "callback", "callback-func":
		h.handleCallbackAction(c, sess.ID, requestID, userID, req.IdempotencyKey, actType, act)
	case "client_execute":
		h.handleClientExecuteAction(c, sess.ID, requestID, userID, req.IdempotencyKey, act)
	case "client_result":
		h.handleClientResultAction(c, sess.ID, requestID, userID, req.IdempotencyKey, act)
	default:
		envelope(c, http.StatusBadRequest, 10001, "unsupported action.type: "+act.Type, nil)
	}
}

func parseRoles(header string) []string {
	if strings.TrimSpace(header) == "" {
		return nil
	}
	parts := strings.Split(header, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if r := strings.TrimSpace(p); r != "" {
			out = append(out, r)
		}
	}
	return out
}

// approvalAuthorized 批准与拒绝共用归属与权限校验：
// 目标审批单必须属于当前会话，且为本人自确认或角色命中 approver_roles。
func approvalAuthorized(p *approval.Pending, sessID, userID string, roles []string) bool {
	if p.SessionID != sessID {
		return false
	}
	requestedBy := p.RequestedBy
	if requestedBy == "" {
		requestedBy = p.UserID
	}
	if userID != "" && userID == requestedBy {
		return true
	}
	for _, need := range p.ApproverRoles {
		need = strings.TrimSpace(need)
		if need == "" {
			continue
		}
		for _, have := range roles {
			if have == need {
				return true
			}
		}
	}
	return false
}

func (h *Handler) handleApproveAction(c *gin.Context, sessID, requestID, userID string, roles []string, idemKey string, act *actionSpec) {
	if act.TargetID == "" {
		envelope(c, http.StatusBadRequest, 10001, "action.target_id (approval_id) required", nil)
		return
	}
	argsHash := strings.TrimSpace(act.ArgsHash)
	if argsHash == "" {
		envelope(c, http.StatusBadRequest, 10001, "action.args_hash required for approve", nil)
		return
	}
	peeked, ok := h.approvals.Peek(act.TargetID)
	if !ok {
		envelope(c, http.StatusNotFound, 15001, "approval not found or expired", nil)
		return
	}
	if !approvalAuthorized(peeked, sessID, userID, roles) {
		h.log.Warn("approval forbidden", "request_id", requestID, "approval_id", act.TargetID,
			"session_id", sessID, "user_id", userID)
		envelope(c, http.StatusForbidden, 11003, "approval forbidden", nil)
		return
	}
	p, err := h.approvals.Claim(act.TargetID, argsHash, userID)
	if err != nil {
		switch {
		case persist.IsError(err):
			envelope(c, http.StatusServiceUnavailable, 10003, "state persistence unavailable", nil)
		case errors.Is(err, approval.ErrArgsHashMismatch):
			envelope(c, http.StatusConflict, 15002, "approval args_hash mismatch", nil)
		case errors.Is(err, approval.ErrAlreadyHandled):
			envelope(c, http.StatusConflict, 15001, "approval already handled", nil)
		default:
			envelope(c, http.StatusNotFound, 15001, "approval not found or expired", nil)
		}
		return
	}
	h.log.Info("approval.audit", "request_id", requestID, "approval_id", p.ID,
		"session_id", p.SessionID,
		"action", "approve", "requested_by", p.RequestedBy, "approved_by", userID,
		"operation_id", p.OperationID, "args_hash", p.ArgsHash)
	raw, _ := json.Marshal(p.Decision)
	var decision routeDecision
	_ = json.Unmarshal(raw, &decision)
	history := h.sessions.History(p.SessionID, h.cfg.Dialog.HistoryWindow)
	// 恢复执行：分配新 run_id + parent_run_id，沿用稳定 operation_id 与参数快照（无本地 checkpoint）。
	newRunID := "run_" + session.NewID()
	res := &resumeSpec{
		ApprovalID:     p.ID,
		Approved:       true,
		ArgsHash:       p.ArgsHash,
		ActionSnapshot: p.ActionSnapshot,
		StateContext:   p.StateContext,
		OperationID:    p.OperationID,
		RequestedBy:    p.RequestedBy,
		ApprovedBy:     userID,
		RunID:          newRunID,
		ParentRunID:    p.RunID,
	}
	data := h.executeWithOpts(c, p.SessionID, requestID, p.UserID, p.Input, decision, history, true, res, p.MessageID)
	status := fmt.Sprint(data["status"])
	if data == nil || (status != "success" && status != "streaming" && status != "background") {
		// 执行失败不丢单：还原为 pending，允许重试（沿用同一 operation_id）。
		if h.approvals.Release(p.ID) {
			h.log.Warn("approval released after failed execution", "request_id", requestID, "approval_id", p.ID)
		}
	} else {
		h.approvals.Complete(p.ID, approval.StatusApproved)
		// 原审批卡片消息保留变更记录，不覆盖历史；审批状态更新为已批准
		if p.MessageID != "" {
			h.sessions.UpdateMessageRun(p.SessionID, p.MessageID, func(m *session.Message) {
				m.ApprovalState = "approved"
				m.Approval = withMapValue(m.Approval, "state", "approved")
			})
			h.sessions.RecordChange(p.SessionID, p.MessageID, map[string]any{
				"type": "approval_resumed", "approved_by": userID, "operation_id": p.OperationID,
				"run_id": newRunID, "parent_run_id": p.RunID, "status": "approved",
			})
		}
	}
	if data != nil {
		h.sessions.SaveIdempotent(sessID, idemKey, data)
	}
}

func (h *Handler) handleRejectAction(c *gin.Context, sessID, requestID, userID string, roles []string, idemKey string, act *actionSpec) {
	if act.TargetID == "" {
		envelope(c, http.StatusBadRequest, 10001, "action.target_id (approval_id) required", nil)
		return
	}
	peeked, ok := h.approvals.Peek(act.TargetID)
	if !ok {
		envelope(c, http.StatusNotFound, 15001, "approval not found or expired", nil)
		return
	}
	if !approvalAuthorized(peeked, sessID, userID, roles) {
		h.log.Warn("approval forbidden", "request_id", requestID, "approval_id", act.TargetID,
			"session_id", sessID, "user_id", userID)
		envelope(c, http.StatusForbidden, 11003, "approval forbidden", nil)
		return
	}
	p, err := h.approvals.Claim(act.TargetID, "", userID)
	if err != nil {
		if persist.IsError(err) {
			envelope(c, http.StatusServiceUnavailable, 10003, "state persistence unavailable", nil)
		} else if errors.Is(err, approval.ErrAlreadyHandled) {
			envelope(c, http.StatusConflict, 15001, "approval already handled", nil)
		} else {
			envelope(c, http.StatusNotFound, 15001, "approval not found or expired", nil)
		}
		return
	}
	h.log.Info("approval.audit", "request_id", requestID, "approval_id", p.ID,
		"session_id", p.SessionID,
		"action", "reject", "requested_by", p.RequestedBy, "approved_by", userID,
		"operation_id", p.OperationID)
	h.approvals.Complete(p.ID, approval.StatusRejected)
	if p.RunID != "" {
		h.runs.CancelRun(p.RunID)
	}
	if p.MessageID != "" {
		h.sessions.UpdateMessageRun(p.SessionID, p.MessageID, func(m *session.Message) {
			m.ApprovalState = "rejected"
			m.Approval = withMapValue(m.Approval, "state", "rejected")
		})
		h.sessions.RecordChange(p.SessionID, p.MessageID, map[string]any{
			"type": "approval_resumed", "approved_by": userID, "operation_id": p.OperationID,
			"run_id": p.RunID, "status": "rejected",
		})
	}
	reply := "已取消该操作"
	msg := h.sessions.Append(p.SessionID, session.Message{Role: "assistant", Content: reply, RequestID: requestID, CreatedAt: time.Now()})
	data := map[string]any{
		"session_id": p.SessionID, "message_id": msg.ID,
		"status": "rejected", "reply": reply, "approval_id": p.ID,
	}
	h.sessions.SaveIdempotent(sessID, idemKey, data)
	envelope(c, http.StatusOK, 0, "ok", data)
}

func (h *Handler) handleEventAction(c *gin.Context, sessID, requestID, userID, idemKey string, act *actionSpec) {
	eventKey := strings.TrimSpace(act.EventKey)
	if eventKey == "" {
		envelope(c, http.StatusBadRequest, 10001, "action.event_key required", nil)
		return
	}
	// 前端业务事件统一交由 master_agent 处理，事件载荷随输入透传。
	decision := routeDecision{Target: "master_agent", EventPayload: act.Payload}
	history := h.sessions.History(sessID, h.cfg.Dialog.HistoryWindow)
	inputDesc := fmt.Sprintf("[event:%s]", eventKey)
	data := h.executeDecision(c, sessID, requestID, userID, inputDesc, decision, history, "", nil)
	if data != nil {
		h.sessions.SaveIdempotent(sessID, idemKey, data)
	}
}

// handleFormOrOptionAction 处理执行层追问卡片的 select_option/submit_form 回答：
// 按 ask_id 精确定位挂起项，清除挂起后以原轮次上下文开启新执行段。
func (h *Handler) handleFormOrOptionAction(c *gin.Context, sessID, requestID, userID, idemKey string, act *actionSpec) {
	pending := h.sessions.Pending(sessID)
	if pending == nil {
		envelope(c, http.StatusNotFound, 10002, "no pending question in session", nil)
		return
	}
	if act.TargetID != "" && pending.AskID != "" && act.TargetID != pending.AskID {
		envelope(c, http.StatusConflict, 10001, "ask_id mismatch", nil)
		return
	}
	var decision routeDecision
	if err := json.Unmarshal(pending.DecisionJSON, &decision); err != nil {
		h.clearPendingWithState(sessID, "superseded")
		envelope(c, http.StatusInternalServerError, 10000, "corrupted pending state", nil)
		return
	}
	if decision.Target == "" {
		decision.Target = "master_agent"
	}
	h.clearPendingWithState(sessID, "answered")
	history := h.sessions.History(sessID, h.cfg.Dialog.HistoryWindow)
	data := h.executeDecision(c, sessID, requestID, userID, pending.Input, decision, history, "", nil)
	if data != nil {
		h.sessions.SaveIdempotent(sessID, idemKey, data)
	}
}

func (h *Handler) handleCancelAction(c *gin.Context, sessID, requestID, idemKey string, act *actionSpec) {
	if act.TargetID == "" {
		envelope(c, http.StatusBadRequest, 10001, "action.target_id (run_id) required", nil)
		return
	}
	// 取消只作用于指定 run；归属校验防跨会话取消。
	rec, hasRec := h.runs.Get(act.TargetID)
	if hasRec && rec.SessionID != "" && rec.SessionID != sessID {
		envelope(c, http.StatusForbidden, 11003, "run forbidden", nil)
		return
	}
	h.runs.CancelRun(act.TargetID)
	if hasRec && rec.MessageID != "" {
		if _, exists := h.sessions.FindMessage(sessID, rec.MessageID); !exists {
			h.sessions.Append(sessID, session.Message{
				ID: rec.MessageID, Role: "assistant", Content: "已停止生成",
				RequestID: requestID, RunID: act.TargetID, ParentRunID: rec.ParentRunID,
				CreatedAt: time.Now(),
			})
		}
	}
	if h.runner != nil {
		ctx, cancel := context.WithTimeout(c.Request.Context(), 3*time.Second)
		_, _, _, _ = h.runner.Cancel(ctx, act.TargetID, sessID, rec.Target, requestID)
		cancel()
	}
	data := map[string]any{
		"session_id": sessID, "status": "canceled",
		"run_id": act.TargetID, "reply": "已停止生成",
	}
	h.sessions.SaveIdempotent(sessID, idemKey, data)
	envelope(c, http.StatusOK, 0, "ok", data)
}

func (h *Handler) handleRegenerateAction(c *gin.Context, sessID, requestID, userID, idemKey string, act *actionSpec, req chatInput, desktopV2 *desktopV2Scope) {
	if act.TargetID == "" {
		envelope(c, http.StatusBadRequest, 10001, "action.target_id (message_id) required", nil)
		return
	}
	origInput, historyBefore, ok := h.sessions.FindTurnForRegenerate(sessID, act.TargetID, h.cfg.Dialog.HistoryWindow)
	if !ok || origInput == "" {
		// 兼容已取消/尚未落库的在途消息：回退到当前会话最近一条 user 消息
		hist := h.sessions.History(sessID, h.cfg.Dialog.HistoryWindow)
		for i := len(hist) - 1; i >= 0; i-- {
			if hist[i].Role == "user" && strings.TrimSpace(hist[i].Content) != "" {
				origInput = hist[i].Content
				historyBefore = hist[:i]
				ok = true
				break
			}
		}
	}
	if !ok || origInput == "" {
		envelope(c, http.StatusNotFound, 10002, "target message not found for regenerate", nil)
		return
	}
	// 重新生成固定直达 master_agent；动作载荷仅可覆盖模型与思考参数。
	decision := h.defaultMasterDecision(req, desktopV2)
	if modelID, ok := act.Payload["model_id"].(string); ok && strings.TrimSpace(modelID) != "" {
		decision.ModelID = strings.TrimSpace(modelID)
	}
	if v, ok := act.Payload["enable_thinking"].(bool); ok {
		decision.EnableThinking = &v
	}
	if effort, ok := act.Payload["reasoning_effort"].(string); ok && strings.TrimSpace(effort) != "" {
		decision.ReasoningEffort = strings.TrimSpace(effort)
	}
	decision.Extensions = req.Extensions
	decision.DesktopV2 = desktopV2
	data := h.executeDecision(c, sessID, requestID, userID, origInput, decision, historyBefore, act.TargetID, nil)
	if data != nil {
		h.sessions.SaveIdempotent(sessID, idemKey, data)
	}
}

func (h *Handler) handleFeedbackAction(c *gin.Context, sessID, requestID, userID, idemKey string, act *actionSpec) {
	if act.TargetID == "" {
		envelope(c, http.StatusBadRequest, 10001, "action.target_id (message_id) required", nil)
		return
	}
	rating, _ := act.Payload["rating"].(string)
	rating = strings.ToLower(strings.TrimSpace(rating))
	if rating != "up" && rating != "down" {
		envelope(c, http.StatusBadRequest, 10001, "payload.rating must be up or down", nil)
		return
	}
	reason, _ := act.Payload["reason"].(string)
	comment, _ := act.Payload["comment"].(string)
	msg, err := h.sessions.SetFeedback(sessID, act.TargetID, rating, reason, comment)
	if err != nil && !errors.Is(err, session.ErrNotFound) {
		envelope(c, http.StatusServiceUnavailable, 10003, "state persistence unavailable", nil)
		return
	}
	if err != nil {
		envelope(c, http.StatusNotFound, 10002, "message not found", nil)
		return
	}
	h.log.Info("feedback recorded",
		"request_id", requestID, "session_id", sessID,
		"user_id", userID,
		"message_id", msg.ID, "rating", rating, "reason", reason, "ts", time.Now().UnixMilli(),
	)
	data := map[string]any{
		"session_id": sessID, "status": "feedback_recorded",
		"message_id": msg.ID, "rating": rating,
	}
	h.sessions.SaveIdempotent(sessID, idemKey, data)
	envelope(c, http.StatusOK, 0, "ok", data)
}

// handleClientExecuteAction 前端业务事件认领：校验归属后原子 pending→processing。
func (h *Handler) handleClientExecuteAction(c *gin.Context, sessID, requestID, userID, idemKey string, act *actionSpec) {
	if strings.TrimSpace(act.TargetID) == "" {
		envelope(c, http.StatusBadRequest, 10001, "action.target_id (event_id) required", nil)
		return
	}
	ev, already, err := h.runs.ClaimEvent(act.TargetID, sessID, userID)
	if err != nil {
		switch {
		case persist.IsError(err):
			envelope(c, http.StatusServiceUnavailable, 10003, "state persistence unavailable", nil)
		case errors.Is(err, execution.ErrForbidden):
			envelope(c, http.StatusForbidden, 11003, "event forbidden", nil)
		case errors.Is(err, execution.ErrNotPending):
			envelope(c, http.StatusConflict, 13005, "event already claimed or handled", nil)
		default:
			envelope(c, http.StatusNotFound, 10002, "event not found", nil)
		}
		return
	}
	data := map[string]any{
		"session_id": sessID, "event_id": ev.EventID, "status": "processing",
		"granted": true, "already_claimed": already, "blocking": ev.Blocking,
		"event": ev.Payload,
	}
	h.sessions.SaveIdempotent(sessID, idemKey, data)
	envelope(c, http.StatusOK, 0, "ok", data)
}

// handleClientResultAction 前端回传执行结果：幂等；阻塞事件仅在首次有效结果时恢复一次。
func (h *Handler) handleClientResultAction(c *gin.Context, sessID, requestID, userID, idemKey string, act *actionSpec) {
	if strings.TrimSpace(act.TargetID) == "" {
		envelope(c, http.StatusBadRequest, 10001, "action.target_id (event_id) required", nil)
		return
	}
	result := act.Payload
	if inner, ok := act.Payload["result"].(map[string]any); ok {
		result = inner
	}
	ev, needResume, err := h.runs.CompleteEvent(act.TargetID, userID, result)
	if err != nil {
		switch {
		case persist.IsError(err):
			envelope(c, http.StatusServiceUnavailable, 10003, "state persistence unavailable", nil)
		case errors.Is(err, execution.ErrForbidden):
			envelope(c, http.StatusForbidden, 11003, "event forbidden", nil)
		case errors.Is(err, execution.ErrNotPending):
			envelope(c, http.StatusConflict, 13005, "event already handled", nil)
		default:
			envelope(c, http.StatusNotFound, 10002, "event not found", nil)
		}
		return
	}
	if needResume {
		h.resumeBlockingEvent(ev)
	}
	data := map[string]any{
		"session_id": sessID, "event_id": ev.EventID,
		"status": "client_result_recorded", "event_status": ev.Status,
		"blocking": ev.Blocking, "resumed": needResume,
	}
	h.sessions.SaveIdempotent(sessID, idemKey, data)
	envelope(c, http.StatusOK, 0, "ok", data)
}
