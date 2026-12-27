package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"

	"ihub-agents/dialog-manager/internal/approval"
	"ihub-agents/dialog-manager/internal/config"
	"ihub-agents/dialog-manager/internal/execution"
	"ihub-agents/dialog-manager/internal/middleware"
	"ihub-agents/dialog-manager/internal/persist"
	"ihub-agents/dialog-manager/internal/platform"
	"ihub-agents/dialog-manager/internal/session"
	"ihub-agents/dialog-manager/internal/usermcp"
	"ihub-agents/dialog-manager/internal/usermodels"
	"ihub-agents/shared/eventbus"
)

type Handler struct {
	callbacks sync.Map // 仅在请求执行期间保护同一消息的重复提交。
	cfg       *config.Config
	log       *slog.Logger
	sessions  *session.Store
	approvals *approval.Store
	models    *usermodels.Service
	mcps      *usermcp.Service
	runs      *execution.Store
	bus       *eventbus.Bus
	runner    *platform.Runner
	subs      []eventbus.Subscription
	pg        interface {
		Close()
	}
	persistReporter *persist.ErrorReporter
	deadlines       *execution.Deadlines
	redisClose      func()

	baseCtx    context.Context
	baseCancel context.CancelFunc
	closeCh    chan struct{}
	closeOnce  sync.Once
	wgMu       sync.Mutex
	closed     bool
	bgWG       sync.WaitGroup
}

func envelope(c *gin.Context, status, code int, message string, data any) {
	if v, exists := c.Get(ctxHandlerKey); exists {
		if h, ok := v.(*Handler); ok && h != nil && h.persistReporter != nil {
			if start, ok := c.Get(ctxPersistSeqKey); ok {
				if seq, ok := start.(uint64); ok {
					if err := h.persistReporter.Since(seq); err != nil {
						status, code, message, data = http.StatusServiceUnavailable, 10003, "state persistence unavailable", nil
					}
				}
			}
		}
	}
	c.JSON(status, gin.H{"code": code, "message": message,
		"request_id": c.GetString(middleware.RequestIDKey), "data": data})
}

func (h *Handler) Health(c *gin.Context) {
	envelope(c, http.StatusOK, 0, "ok", gin.H{"service": "dialog-manager", "env": h.cfg.App.Env})
}

type routeDecision struct {
	Extensions      map[string]json.RawMessage `json:"extensions,omitempty"`
	DesktopV2       *desktopV2Scope            `json:"desktop_v2,omitempty"`
	Target          string                     `json:"target"`
	ModelID         string                     `json:"model_id,omitempty"`
	EnableThinking  *bool                      `json:"enable_thinking,omitempty"`
	ReasoningEffort string                     `json:"reasoning_effort,omitempty"`
	EventPayload    map[string]any             `json:"event_payload,omitempty"`
	EventResult     map[string]any             `json:"event_result,omitempty"`
	ParentRunID     string                     `json:"parent_run_id,omitempty"`
}

// Messages Gateway 转发入口：恢复会话 → 清除过期挂起 →
// 默认构造 master_agent 决策，由内置执行器直连 AgentPlatform。
func (h *Handler) Messages(c *gin.Context) {
	requestID := c.GetString(middleware.RequestIDKey)
	userID := c.GetHeader("X-User-Id")
	var req chatInput
	if err := c.ShouldBindJSON(&req); err != nil {
		envelope(c, http.StatusBadRequest, 10001, "invalid request", nil)
		return
	}
	if strings.EqualFold(strings.TrimSpace(req.Kind), "action") {
		if !validResponseMode(req.ResponseMode) {
			envelope(c, http.StatusBadRequest, 10001, "invalid response_mode", nil)
			return
		}
		c.Set(ctxResponseModeKey, normalizeResponseMode(req.ResponseMode))
		h.handleActionInput(c, requestID, userID, req)
		return
	}
	if req.Kind != "" && !strings.EqualFold(strings.TrimSpace(req.Kind), "message") {
		envelope(c, http.StatusBadRequest, 10001, "unsupported kind: "+req.Kind, nil)
		return
	}
	if req.Message == "" {
		envelope(c, http.StatusBadRequest, 10001, "message required", nil)
		return
	}
	if !validResponseMode(req.ResponseMode) {
		envelope(c, http.StatusBadRequest, 10001, "invalid response_mode", nil)
		return
	}
	desktopV2, valid := h.validateDesktopInput(c, &req)
	if !valid {
		return
	}
	c.Set(ctxResponseModeKey, normalizeResponseMode(req.ResponseMode))
	tStart := time.Now()
	sessID := c.GetHeader("X-Session-Id")
	if sessID == "" {
		sessID = req.SessionID
	}
	sess := h.sessions.GetOrCreate(sessID, userID)
	c.Header("X-Session-Id", sess.ID)
	// 历史取本轮之前，供 Pre-Process 改写补全；前台抢占下沉到确定启动新前台轮次前（DM-02 / R20）。
	history := h.sessions.History(sess.ID, h.cfg.Dialog.HistoryWindow)
	userMsg := h.sessions.Append(sess.ID, session.Message{
		Role: "user", Content: req.Message, RequestID: requestID,
		ReplyToMessageID: req.ReplyToMessageID, CreatedAt: time.Now(),
	})
	sessionDBMs := time.Since(tStart).Milliseconds()

	// 挂起来源只可能是执行层事件（审批/追问卡片）；自由文本不做槽位回填，
	// 清挂起后作为新消息处理，上下文由会话历史带给 master_agent。
	if pending := h.sessions.Pending(sess.ID); pending != nil {
		if pending.MessageID != "" && req.ReplyToMessageID == "" {
			h.sessions.UpdateMessageRun(sess.ID, userMsg.ID, func(m *session.Message) {
				m.ReplyToMessageID = pending.MessageID
			})
		}
		h.clearPendingWithState(sess.ID, "superseded")
	}

	// 所有新消息默认直达 AgentPlatform 的 master_agent（主助手），
	// 指代消解/槽位理解由大模型结合会话历史自行完成。
	decision := h.defaultMasterDecision(req, desktopV2)
	c.Set("dm_timing_session_db_ms", sessionDBMs)
	c.Set("dm_timing_start", tStart)
	h.executeDecision(c, sess.ID, requestID, userID, req.Message, decision, history, "", nil)
}

// defaultMasterDecision 构造默认直达 master_agent 的路由决策。
func (h *Handler) defaultMasterDecision(req chatInput, desktopV2 *desktopV2Scope) routeDecision {
	return routeDecision{
		Target:          "master_agent",
		DesktopV2:       desktopV2,
		Extensions:      req.Extensions,
		ModelID:         strings.TrimSpace(req.ModelID),
		EnableThinking:  req.EnableThinking,
		ReasoningEffort: strings.TrimSpace(req.ReasoningEffort),
	}
}

// hasFeature 判断 features 头是否精确包含目标特性。
func hasFeature(header, target string) bool {
	if strings.TrimSpace(header) == "" || strings.TrimSpace(target) == "" {
		return false
	}
	for _, item := range strings.Split(header, ",") {
		if strings.TrimSpace(item) == target {
			return true
		}
	}
	return false
}

// executeDecision 执行主助手决策：前台轮次先做原子抢占，再交由内置执行器转发 Platform。
// 审批恢复等路径直接调 callEngine，不走这里。
func (h *Handler) executeDecision(c *gin.Context, sessID, requestID, userID, input string, decision routeDecision, history []session.Message, parentMsgID string, resume *resumeSpec) map[string]any {
	if normalizeResponseMode(c.GetString(ctxResponseModeKey)) != "background" {
		tPre := time.Now()
		h.preemptForeground(sessID)
		c.Set("dm_timing_preempt_ms", time.Since(tPre).Milliseconds())
	}
	return h.executeWithOpts(c, sessID, requestID, userID, input, decision, history, false, resume, parentMsgID)
}

// clearPendingWithState 将当前挂起卡片标为指定状态并清除会话挂起。
func (h *Handler) clearPendingWithState(sessID, state string) {
	if p := h.sessions.Pending(sessID); p != nil && p.MessageID != "" && state != "" {
		h.sessions.UpdateMessageRun(sessID, p.MessageID, func(m *session.Message) {
			if m.Clarification == nil {
				m.Clarification = map[string]any{"ask_id": p.AskID, "kind": p.Kind}
			}
			m.Clarification["state"] = state
		})
	}
	h.sessions.ClearPending(sessID)
}

// replyWithParent 组织非执行类回复（审批挂起等），并追加 assistant 消息落库。
func (h *Handler) replyWithParent(c *gin.Context, sessID, requestID, status, reply string, extra gin.H, parentMsgID string) map[string]any {
	msg := h.sessions.Append(sessID, session.Message{
		ID: c.GetString("dm_msg_id"), Role: "assistant", Content: reply, RequestID: requestID,
		ParentMessageID: parentMsgID, ReplyToMessageID: parentMsgID, CreatedAt: time.Now(),
	})
	c.Set("dm_msg_id", "")
	data := map[string]any{
		"session_id": sessID, "message_id": msg.ID,
		"status": status, "reply": reply,
	}
	if parentMsgID != "" {
		data["parent_message_id"] = parentMsgID
	}
	for k, v := range extra {
		data[k] = v
	}
	envelope(c, http.StatusOK, 0, "ok", data)
	return data
}

// suspendApproval 审批挂起：保存执行层返回的审批快照包
// （approval_id + action_snapshot + args_hash + state_context），用户确认时按指纹与挂起上下文恢复执行。
func (h *Handler) suspendApproval(c *gin.Context, sessID, requestID, userID, input string, decision routeDecision, bundle *approvalBundle, parentMsgID string, trace *session.ToolTrace) map[string]any {
	raw, _ := json.Marshal(decision)
	var decisionMap approval.DecisionMap
	_ = json.Unmarshal(raw, &decisionMap)

	runID := c.GetString("dm_run_id")
	pending := &approval.Pending{
		SessionID: sessID, UserID: userID,
		RequestedBy: userID, Input: input, Decision: decisionMap, RunID: runID,
	}
	if bundle != nil {
		pending.ID = bundle.ApprovalID
		pending.ToolOrIntent = bundle.ToolOrIntent
		pending.ActionSnapshot = bundle.ActionSnapshot
		pending.ArgsHash = bundle.ArgsHash
		if pending.ArgsHash == "" && bundle.ActionSnapshot != nil {
			pending.ArgsHash = computeLocalArgsHash(bundle.ActionSnapshot)
		}
		pending.StateContext = bundle.StateContext
		pending.ApproverRoles = bundle.ApproverRoles
		if exp, err := time.Parse(time.RFC3339, bundle.ExpiresAt); err == nil {
			pending.ExpiresAt = exp
		}
	} else {
		snap := map[string]any{"target": decision.Target}
		pending.ToolOrIntent = decision.Target
		pending.ActionSnapshot = snap
		pending.ArgsHash = computeLocalArgsHash(snap)
	}
	p := h.approvals.Create(pending)
	outBundle := bundle
	if bundle != nil {
		public := *bundle
		public.StateContext = nil
		outBundle = &public
	}
	if outBundle == nil {
		outBundle = &approvalBundle{
			ApprovalID:     p.ID,
			ToolOrIntent:   p.ToolOrIntent,
			ActionSnapshot: p.ActionSnapshot,
			ArgsHash:       p.ArgsHash,
			ExpiresAt:      p.ExpiresAt.UTC().Format(time.RFC3339),
		}
	}
	reply := fmt.Sprintf("该操作需要确认：%s（%s）", input, decision.Target)
	extra := gin.H{"approval_id": p.ID, "approval": outBundle, "run_id": runID}
	if trace != nil {
		extra["execution_trace"] = trace.Steps
	}
	data := h.replyWithParent(c, sessID, requestID, "needs_approval", reply, extra, parentMsgID)
	if mid, _ := data["message_id"].(string); mid != "" {
		h.approvals.AttachMeta(p.ID, mid, runID)
		h.sessions.UpdateMessageRun(sessID, mid, func(m *session.Message) {
			m.RunID = runID
			m.ToolTrace = trace
			m.ApprovalID = p.ID
			m.ApprovalState = "pending"
			m.Approval = map[string]any{
				"approval_id": p.ID, "tool_or_intent": outBundle.ToolOrIntent,
				"action_snapshot": outBundle.ActionSnapshot, "args_hash": outBundle.ArgsHash,
				"approver_roles": outBundle.ApproverRoles, "expires_at": outBundle.ExpiresAt,
				"toolOrIntent": outBundle.ToolOrIntent, "argsHash": outBundle.ArgsHash,
				"actionSnapshot": outBundle.ActionSnapshot,
			}
		})
	}
	h.finalizeRun(runID, "needs_approval", data)
	return data
}

func (h *Handler) executeWithOpts(c *gin.Context, sessID, requestID, userID, input string, decision routeDecision, history []session.Message, approved bool, resume *resumeSpec, parentMsgID string) map[string]any {
	mode := normalizeResponseMode(c.GetString(ctxResponseModeKey))
	if mode == "auto" {
		mode = "stream"
	}
	if mode == "background" && !approved && resume == nil {
		return h.startBackground(c, sessID, requestID, userID, input, decision, history, parentMsgID)
	}
	runID := "run_" + session.NewID()
	parentRunID := ""
	if resume != nil {
		if resume.RunID != "" {
			runID = resume.RunID
		}
		parentRunID = resume.ParentRunID
	}
	msgID := "msg_" + session.NewID()
	c.Set("dm_run_id", runID)
	c.Set("dm_msg_id", msgID)
	decisionJSON, _ := json.Marshal(decision)
	// 异步返回前持久化执行记录及截止时间。
	tReg := time.Now()
	h.registerRun(&execution.RunRecord{
		RunID: runID, ParentRunID: parentRunID, SessionID: sessID,
		UserID:    userID,
		MessageID: msgID, Input: input, DecisionJSON: decisionJSON,
		ResponseMode: mode, Target: decision.Target,
		Deadline: time.Now().Add(h.executionDeadline()),
	})
	registerRunMs := time.Since(tReg).Milliseconds()

	logTiming := func(stage string, execMs int64, status string) {
		var totalMs int64
		if v, ok := c.Get("dm_timing_start"); ok {
			if ts, ok := v.(time.Time); ok {
				totalMs = time.Since(ts).Milliseconds()
			}
		}
		h.log.Info("dialog timing",
			"request_id", requestID,
			"session_id", sessID,
			"run_id", runID,
			"mode", mode,
			"stage", stage,
			"target", decision.Target,
			"status", status,
			"session_db_ms", c.GetInt64("dm_timing_session_db_ms"),
			"preempt_ms", c.GetInt64("dm_timing_preempt_ms"),
			"register_run_ms", registerRunMs,
			"exec_ms", execMs,
			"total_ms", totalMs,
		)
	}

	tExec := time.Now()
	result, err := h.callEngine(c.Request.Context(), requestID, sessID, userID, input, decision, history, approved, resume, runID, parentRunID, msgID, mode, platformForwardHeaders(c))
	execMs := time.Since(tExec).Milliseconds()
	if err != nil {
		logTiming("platform", execMs, "error")
		h.log.Error("platform execute failed", "request_id", requestID, "err", err)
		h.runs.Update(runID, func(r *execution.RunRecord) { r.Status = "failed" })
		envelope(c, http.StatusBadGateway, 14002, "platform unavailable", gin.H{"session_id": sessID})
		return nil
	}
	logTiming("platform", execMs, result.Status)
	if result.Status == "streaming" || result.Status == "background" {
		mid := result.MessageID
		if mid == "" {
			mid = msgID
		}
		h.runs.Update(runID, func(r *execution.RunRecord) { r.Status = result.Status; r.MessageID = mid })
		data := map[string]any{
			"session_id": sessID, "message_id": mid, "run_id": runID,
			"status": result.Status,
		}
		if parentRunID != "" {
			data["parent_run_id"] = parentRunID
		}
		envelope(c, http.StatusOK, 0, "ok", data)
		return data
	}
	if result.Status == "needs_approval" && !approved {
		return h.suspendApproval(c, sessID, requestID, userID, input, decision, result.Approval, parentMsgID, takeToolTrace(result.Output))
	}
	if result.Status != "success" {
		msg := "执行失败"
		if result.Status == "needs_approval" {
			msg = "该操作仍需要审批，未执行"
		}
		if result.Error != nil {
			msg = *result.Error
		}
		return h.finishFailed(c, sessID, requestID, userID, parentMsgID, runID, parentRunID, msgID, result.Status, msg, result.Usage, takeToolTrace(result.Output))
	}
	return h.completeRun(c, sessID, requestID, userID, parentMsgID, runID, parentRunID, msgID, "success", result.Output, result.Usage, result.InteractiveEvents)
}

// completeRun 同步完成路径：消息落库、注册前端事件、按终态优先级入账/沉淀与卡片确认。
func (h *Handler) completeRun(c *gin.Context, sessID, requestID, userID string, parentMsgID, runID, parentRunID, msgID, status string, output map[string]any, usage map[string]any, interactive []any) map[string]any {
	trace := takeToolTrace(output)
	ctxHist := takeContextHistory(output)
	h.attachContextHistory(sessID, parentMsgID, ctxHist)
	reply, _ := output["reply"].(string)
	if reply == "" {
		reply = "处理完成"
	}
	var m session.Message
	if _, exists := h.sessions.FindMessage(sessID, msgID); exists {
		// 与 Redis Streams run.finished 并发到达时按 message_id 幂等，避免重复落库
		h.sessions.UpdateMessageRun(sessID, msgID, func(existing *session.Message) {
			existing.Content = reply
			if trace != nil {
				existing.ToolTrace = trace
			}
			existing.RunID = runID
			existing.ParentRunID = parentRunID
			existing.ParentMessageID = parentMsgID
			existing.ReplyToMessageID = parentMsgID
			if len(usage) > 0 {
				existing.Usage = usage
			}
		})
		m, _ = h.sessions.FindMessage(sessID, msgID)
	} else {
		m = h.sessions.Append(sessID, session.Message{
			ID: msgID, Role: "assistant", Content: reply, RequestID: requestID,
			ParentMessageID: parentMsgID, ReplyToMessageID: parentMsgID,
			RunID: runID, ParentRunID: parentRunID, Usage: usage, ToolTrace: trace, CreatedAt: time.Now(),
		})
	}
	data := map[string]any{
		"session_id": sessID, "message_id": m.ID,
		"status": status, "reply": reply,
		"output": output,
		"run_id": runID,
	}
	if parentMsgID != "" {
		data["reply_to_message_id"] = parentMsgID
	}
	if parentRunID != "" {
		data["parent_run_id"] = parentRunID
	}
	if usage != nil {
		data["usage"] = usage
	}
	if len(interactive) > 0 {
		data["interactive_events"] = interactive
	}
	h.finalizeRun(runID, status, data)
	envelope(c, http.StatusOK, 0, "ok", data)
	return data
}

// finishFailed 非 success 终态（failed/timeout/canceled 等）落库与终态处理。
func (h *Handler) finishFailed(c *gin.Context, sessID, requestID, userID string, parentMsgID, runID, parentRunID, msgID, status, msg string, usage map[string]any, trace *session.ToolTrace) map[string]any {
	var m session.Message
	if _, exists := h.sessions.FindMessage(sessID, msgID); exists {
		h.sessions.UpdateMessageRun(sessID, msgID, func(existing *session.Message) {
			existing.Content = msg
			existing.ToolTrace = trace
			existing.RunID = runID
			existing.ParentRunID = parentRunID
		})
		m, _ = h.sessions.FindMessage(sessID, msgID)
	} else {
		m = h.sessions.Append(sessID, session.Message{
			ID: msgID, Role: "assistant", Content: msg, RequestID: requestID, ToolTrace: trace,
			ParentMessageID: parentMsgID, ReplyToMessageID: parentMsgID,
			RunID: runID, ParentRunID: parentRunID, CreatedAt: time.Now(),
		})
	}
	data := map[string]any{
		"session_id": sessID, "message_id": m.ID,
		"status": status, "reply": msg,
		"usage":  usage,
		"run_id": runID,
	}
	if trace != nil {
		data["execution_trace"] = trace.Steps
	}
	if parentMsgID != "" {
		data["reply_to_message_id"] = parentMsgID
		data["parent_message_id"] = parentMsgID
	}
	if parentRunID != "" {
		data["parent_run_id"] = parentRunID
	}
	h.finalizeRun(runID, status, data)
	envelope(c, http.StatusOK, 0, "ok", data)
	return data
}

type approvalBundle struct {
	ApprovalID     string         `json:"approval_id"`
	ToolOrIntent   string         `json:"tool_or_intent"`
	ActionSnapshot map[string]any `json:"action_snapshot"`
	ArgsHash       string         `json:"args_hash"`
	ApproverRoles  []string       `json:"approver_roles,omitempty"`
	StateContext   map[string]any `json:"state_context,omitempty"`
	ExpiresAt      string         `json:"expires_at"`
}

type resumeSpec struct {
	ApprovalID     string         `json:"approval_id"`
	Approved       bool           `json:"approved"`
	ArgsHash       string         `json:"args_hash,omitempty"`
	ActionSnapshot map[string]any `json:"action_snapshot,omitempty"`
	StateContext   map[string]any `json:"state_context,omitempty"`
	OperationID    string         `json:"operation_id,omitempty"`
	RequestedBy    string         `json:"requested_by,omitempty"`
	ApprovedBy     string         `json:"approved_by,omitempty"`
	RunID          string         `json:"run_id,omitempty"`
	ParentRunID    string         `json:"parent_run_id,omitempty"`
}

type executeResult struct {
	RequestID         string          `json:"request_id"`
	RunID             string          `json:"run_id,omitempty"`
	ParentRunID       string          `json:"parent_run_id,omitempty"`
	MessageID         string          `json:"message_id,omitempty"`
	Status            string          `json:"status"`
	Output            map[string]any  `json:"output"`
	Approval          *approvalBundle `json:"approval,omitempty"`
	Usage             map[string]any  `json:"usage"`
	Error             *string         `json:"error"`
	StateContext      map[string]any  `json:"state_context,omitempty"`
	InteractiveEvents []any           `json:"interactive_events,omitempty"`
}

func (h *Handler) callEngine(ctx context.Context, requestID, sessID, userID, input string, decision routeDecision, history []session.Message, approved bool, resume *resumeSpec, runID, parentRunID, messageID, mode string, forwardHeaders map[string]string) (executeResult, error) {
	execCtx := map[string]any{"history": history}
	if len(decision.Extensions) > 0 {
		execCtx["extensions"] = decision.Extensions
	}
	if decision.Target == "master_agent" {
		masterHist := h.maybeAutoCompact(ctx, sessID, requestID, userID, decision.ModelID, input)
		execCtx["history"] = masterHistory(masterHist)
	}
	if decision.ModelID != "" {
		execCtx["model_id"] = decision.ModelID
	}
	if decision.EnableThinking != nil {
		execCtx["enable_thinking"] = *decision.EnableThinking
	}
	if decision.ReasoningEffort != "" {
		execCtx["reasoning_effort"] = decision.ReasoningEffort
	}
	payload := map[string]any{
		"request_id":    requestID,
		"run_id":        runID,
		"parent_run_id": parentRunID,
		"message_id":    messageID,
		"session_id":    sessID,
		"user_id":       userID,
		"response_mode": normalizeResponseMode(mode),
		"target":        decision.Target,
		"input":         input,
		"context":       execCtx,
		"approved":      approved,
		"timeout_ms":    75000,
	}
	// 预算由执行层按 agent 配置护栏收紧（DM 不再透传 Planner 决策预算）。
	// 若用户传了自定义模型记录 ID（在 DM user_custom_models 表中），直接透传密文 api_key_enc 给 AgentPlatform 解密，
	// 避免沿途日志/抓包接触明文密钥。
	// 若查无此记录（如传的是平台内置模型名），则原样透传 model_id。
	if decision.ModelID != "" && h.models != nil {
		owner := usermodels.Owner{UserID: userID}
		resolved, err := h.models.ResolveForUserEncrypted(ctx, owner, decision.ModelID)
		if err != nil && !errors.Is(err, usermodels.ErrNotFound) {
			return executeResult{}, fmt.Errorf("resolve custom model: %w", err)
		}
		if resolved != nil {
			payload["model_id"] = resolved.ModelID
			execCtx["model_id"] = resolved.ModelID
			payload["model_config"] = map[string]any{
				"id":                resolved.ID,
				"provider":          resolved.Provider,
				"model_id":          resolved.ModelID,
				"model_name":        resolved.ModelName,
				"base_url":          resolved.BaseURL,
				"api_key_enc":       resolved.APIKeyEnc,
				"max_input_tokens":  resolved.MaxInputTokens,
				"max_output_tokens": resolved.MaxOutputTokens,
				"thinking":          resolved.Thinking,
				"thinking_levels":   resolved.ThinkingLevels,
				"temperature":       resolved.Temperature,
				"top_p":             resolved.TopP,
				"top_k":             resolved.TopK,
			}
		} else {
			payload["model_id"] = decision.ModelID
		}
	} else if decision.ModelID != "" {
		payload["model_id"] = decision.ModelID
	}
	if resume != nil {
		payload["resume"] = resume
		payload["approval_context"] = approvalContext(resume)
		payload["operation_id"] = resume.OperationID
		if resume.StateContext != nil {
			payload["state_context"] = resume.StateContext
		}
	}
	if decision.EventResult != nil {
		if decision.DesktopV2 != nil {
			parent, ok := h.runs.Get(parentRunID)
			state, _ := parent.Result["state_context"].(map[string]any)
			valid := ok && state["desktop"] != nil && parent.SessionID == sessID && parent.UserID == userID
			if valid {
				// 恢复必须沿用父轮次冻结清单，禁止任何替换。
				var parentDecision routeDecision
				if json.Unmarshal(parent.DecisionJSON, &parentDecision) != nil || parentDecision.DesktopV2 == nil ||
					parentDecision.DesktopV2.ManifestDigest != decision.DesktopV2.ManifestDigest ||
					parentDecision.DesktopV2.DeviceDigest != decision.DesktopV2.DeviceDigest {
					valid = false
				}
			}
			if !valid {
				return executeResult{}, fmt.Errorf("missing desktop continuation")
			}
			payload["state_context"] = state
		}
		payload["event_result"] = decision.EventResult
		payload["context"].(map[string]any)["event_result"] = decision.EventResult
	}
	// 解析本轮 @ 选中的用户级远程 HTTP MCP（恢复轮次若未显式传递则延续父轮次选择）。
	if h.mcps != nil {
		remoteMCPIDs := parseRemoteMCPIDs(decision.Extensions)
		if len(remoteMCPIDs) == 0 && decision.EventResult != nil && parentRunID != "" {
			if parent, ok := h.runs.Get(parentRunID); ok &&
				parent.SessionID == sessID && parent.UserID == userID {
				var parentDecision routeDecision
				if json.Unmarshal(parent.DecisionJSON, &parentDecision) == nil {
					remoteMCPIDs = parseRemoteMCPIDs(parentDecision.Extensions)
				}
			}
		}
		if len(remoteMCPIDs) > 0 {
			owner := usermcp.Owner{UserID: userID}
			resolvedMCPs, err := h.mcps.ResolveSelectedEncrypted(ctx, owner, remoteMCPIDs)
			if err != nil {
				return executeResult{}, fmt.Errorf("resolve remote mcp servers: %w", err)
			}
			if len(resolvedMCPs) > 0 {
				payload["remote_mcp_servers"] = resolvedMCPs
			}
		}
	}
	body, _ := json.Marshal(payload)
	data, err := h.runner.Execute(ctx, body, requestID, forwardHeaders)
	if err != nil {
		return executeResult{}, err
	}
	raw, _ := json.Marshal(data)
	var result executeResult
	if err := json.Unmarshal(raw, &result); err != nil {
		return executeResult{}, fmt.Errorf("decode platform result: %w", err)
	}
	return result, nil
}

// platformForwardHeaders 提取原 AgentEngine 会透传给 Platform 的请求头。
func platformForwardHeaders(c *gin.Context) map[string]string {
	out := map[string]string{}
	if c == nil {
		return out
	}
	for _, k := range []string{"X-User-Id", "X-User-Roles"} {
		if v := strings.TrimSpace(c.GetHeader(k)); v != "" {
			out[k] = v
		}
	}
	return out
}

func approvalContext(resume *resumeSpec) map[string]any {
	return map[string]any{
		"approval_id":  resume.ApprovalID,
		"operation_id": resume.OperationID,
		"requested_by": resume.RequestedBy,
		"approved_by":  resume.ApprovedBy,
		"args_hash":    resume.ArgsHash,
	}
}
