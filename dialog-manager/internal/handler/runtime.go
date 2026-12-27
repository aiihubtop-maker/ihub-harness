package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/redis/go-redis/v9"

	"ihub-agents/dialog-manager/internal/agent"
	"ihub-agents/dialog-manager/internal/approval"
	"ihub-agents/dialog-manager/internal/config"
	"ihub-agents/dialog-manager/internal/execution"
	"ihub-agents/dialog-manager/internal/persist"
	"ihub-agents/dialog-manager/internal/platform"
	"ihub-agents/dialog-manager/internal/session"
	"ihub-agents/dialog-manager/internal/usermcp"
	"ihub-agents/dialog-manager/internal/usermodels"
	"ihub-agents/shared/eventbus"
)

const (
	ctxResponseModeKey = "dm_response_mode"
	ctxHandlerKey      = "dm_handler"
	ctxPersistSeqKey   = "dm_persist_seq"
)

// PersistGuard 在请求上下文记录持久化器初始序号；请求期间若有写持久化失败，
// envelope 会把本应返回成功的响应统一改为 503，避免静默把失败当成功。
func (h *Handler) PersistGuard() gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Set(ctxHandlerKey, h)
		if h.persistReporter != nil {
			c.Set(ctxPersistSeqKey, h.persistReporter.Seq())
		}
		c.Next()
	}
}

func normalizeResponseMode(m string) string {
	switch strings.ToLower(strings.TrimSpace(m)) {
	case "sync", "stream", "background":
		return strings.ToLower(strings.TrimSpace(m))
	default:
		return "auto"
	}
}

// NewHandler 组装 DM Handler、运行态存储与事件总线订阅。
func NewHandler(cfg *config.Config, log *slog.Logger) *Handler {
	if cfg.Dialog.BackgroundMaxConcurrency <= 0 {
		cfg.Dialog.BackgroundMaxConcurrency = 4
	}
	if cfg.Dialog.ExecutionDeadlineMs <= 0 {
		cfg.Dialog.ExecutionDeadlineMs = 100000
	}
	baseCtx, baseCancel := context.WithCancel(context.Background())
	h := &Handler{
		cfg: cfg, log: log,
		sessions:        session.New(cfg.Dialog.SessionTTLMinutes),
		approvals:       approval.New(),
		runs:            execution.New(cfg.Dialog.BackgroundMaxConcurrency),
		persistReporter: persist.NewErrorReporter(),
		bus: eventbus.Connect(eventbus.Options{
			URL: cfg.Dependencies["redis_url"], Env: cfg.App.Env, Service: cfg.App.Name, Logger: log,
		}),
		baseCtx:    baseCtx,
		baseCancel: baseCancel,
		closeCh:    make(chan struct{}),
	}
	rt := agent.NewRuntime(agent.RuntimeConfig{
		Search:     cfg.Search,
		Guardrails: cfg.Guardrails,
	})
	h.runner = platform.NewRunner(h.bus, log, platform.Policy{
		Env:                 cfg.App.Env,
		DefaultTimeoutMs:    cfg.Platform.DefaultTimeoutMs,
		BackgroundTimeoutMs: cfg.Platform.BackgroundTimeoutMs,
	}, rt)
	if dsn := cfg.Dependencies["postgres_dsn"]; dsn != "" {
		if pg, err := persist.NewRelationalPG(context.Background(), dsn); err != nil {
			log.Error("postgres init failed; model/mcp stores disabled", "err", err)
		} else {
			pg.Reporter = h.persistReporter
			pg.OnError = func(err error) {
				if log != nil {
					log.Error("persist relational state failed", "err", err)
				}
			}
			h.pg = pg
			modelRepo := usermodels.NewPGRepo(pg.Pool())
			mcpRepo := usermcp.NewPGRepo(pg.Pool())
			if cipher, err := usermodels.NewCipherFromConfig(cfg.Security.ModelKeySecret, cfg.App.Env, log); err != nil {
				log.Error("init custom model cipher failed", "err", err)
			} else {
				h.models = usermodels.NewService(modelRepo, cipher)
				h.mcps = usermcp.NewService(mcpRepo, cipher)
				h.runner.SetRuntime(agent.NewRuntime(agent.RuntimeConfig{
					Search:     cfg.Search,
					Guardrails: cfg.Guardrails,
					Cipher:     cipher,
				}))
			}
			for _, item := range []struct {
				name   string
				bindFn func(*persist.RelationalPG)
				loadFn func() error
			}{
				{"sessions", h.sessions.SetRelationalRepo, h.sessions.LoadFromRepo},
				{"approvals", h.approvals.SetRelationalRepo, h.approvals.LoadFromRepo},
				{"runs", h.runs.SetRelationalRepo, h.runs.LoadFromRepo},
			} {
				item.bindFn(pg)
				if err := item.loadFn(); err != nil {
					// 加载失败时解绑持久化回调，避免用空内存状态覆盖库内已有数据。
					item.bindFn(nil)
					log.Error("load relational state failed", "table", item.name, "err", err)
				}
			}
		}
	}
	h.runs.SetReleaseHook(func() { h.dispatchPendingResumes() })
	if rawURL := cfg.Dependencies["redis_url"]; rawURL != "" {
		if opts, err := redis.ParseURL(rawURL); err == nil {
			client := redis.NewClient(opts)
			h.deadlines = execution.NewDeadlines(client, cfg.App.Env)
			h.redisClose = func() { _ = client.Close() }
			// 重启/切实例后把未终态 run 的截止时间重新装回 Redis 延迟队列
			for _, rec := range h.runs.Runs() {
				if !rec.Terminal && !rec.Canceled && !rec.Deadline.IsZero() {
					if err := h.deadlines.Schedule(rec.RunID, rec.Deadline); err != nil {
						log.Warn("restore deadline failed", "run_id", rec.RunID, "err", err)
					}
				}
			}
		} else {
			log.Warn("invalid redis_url, dialog-manager falls back to local expiry scan", "err", err)
		}
	}
	if sub, err := h.bus.SubscribeRunFinished(func(ctx context.Context, e eventbus.Event) error {
		var handlingErr error
		// 关闭过程中 track 拒绝新任务时返回错误，让消息留在消费组 PEL，
		// 由其他实例（或重启后的本实例）回收重投，避免终态丢失。
		if !h.track(func() { handlingErr = h.HandleRunFinishedErr(ctx, e) }) {
			return fmt.Errorf("handler shutting down")
		}
		return handlingErr
	}); err == nil {
		h.subs = append(h.subs, sub)
	} else {
		log.Warn("subscribe run.finished failed", "err", err)
	}
	return h
}

// track 在当前 goroutine 内执行业务回调并纳入 Close 等待；关闭后不再受理新回调。
func (h *Handler) track(fn func()) bool {
	h.wgMu.Lock()
	if h.closed {
		h.wgMu.Unlock()
		return false
	}
	h.bgWG.Add(1)
	h.wgMu.Unlock()
	defer h.bgWG.Done()
	fn()
	return true
}

// goTracked 启动受 Close 管理的后台 goroutine，关闭后返回 false。
func (h *Handler) goTracked(fn func()) bool {
	h.wgMu.Lock()
	if h.closed {
		h.wgMu.Unlock()
		return false
	}
	h.bgWG.Add(1)
	h.wgMu.Unlock()
	go func() {
		defer h.bgWG.Done()
		fn()
	}()
	return true
}

// Close 释放事件订阅、等待在途后台任务退出后关闭持久化连接。
func (h *Handler) Close() {
	h.closeOnce.Do(func() {
		h.wgMu.Lock()
		h.closed = true
		h.wgMu.Unlock()
		if h.closeCh != nil {
			close(h.closeCh)
		}
		if h.baseCancel != nil {
			h.baseCancel()
		}
		for _, sub := range h.subs {
			_ = sub.Close()
		}
		if h.runner != nil {
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			h.runner.Shutdown(shutdownCtx)
			cancel()
		}
		h.bgWG.Wait()
		if h.bus != nil {
			h.bus.Close()
		}
		if h.pg != nil {
			h.pg.Close()
		}
		if h.redisClose != nil {
			h.redisClose()
		}
	})
}

func (h *Handler) registerRun(r *execution.RunRecord) execution.RunRecord {
	rec := h.runs.Register(r)
	if h.deadlines != nil && !rec.Deadline.IsZero() {
		if err := h.deadlines.Schedule(rec.RunID, rec.Deadline); err != nil && h.log != nil {
			h.log.Warn("schedule deadline failed", "run_id", rec.RunID, "err", err)
		}
	}
	return rec
}

// Config 返回只读配置引用，供路由层装配中间件使用。
func (h *Handler) Config() *config.Config { return h.cfg }

// Logger 返回服务日志实例，供路由层装配中间件使用。
func (h *Handler) Logger() *slog.Logger { return h.log }

// Sessions GET /internal/dialog/sessions 个人历史列表（仅本人，Gateway 透传已校验身份）。
func (h *Handler) Sessions(c *gin.Context) {
	userID := c.GetHeader("X-User-Id")
	if userID == "" {
		envelope(c, http.StatusUnauthorized, 11001, "identity headers required", nil)
		return
	}
	list := h.sessions.List(userID)
	out := make([]map[string]any, 0, len(list))
	for _, s := range list {
		title := ""
		count := len(s.Messages)
		for _, m := range s.Messages {
			if m.Role == "user" && strings.TrimSpace(m.Content) != "" {
				title = m.Content
				if rs := []rune(title); len(rs) > 40 {
					title = string(rs[:40])
				}
				break
			}
		}
		out = append(out, map[string]any{
			"session_id": s.ID, "id": s.ID, "title": title,
			"message_count": count, "updated_at": s.UpdatedAt,
			"user_id": s.UserID,
		})
	}
	envelope(c, http.StatusOK, 0, "ok", gin.H{
		"sessions": out,
	})
}

// DeleteSession DELETE /internal/dialog/sessions/:id 删除本人的会话。
func (h *Handler) DeleteSession(c *gin.Context) {
	userID := c.GetHeader("X-User-Id")
	if userID == "" {
		envelope(c, http.StatusUnauthorized, 11001, "identity headers required", nil)
		return
	}
	sessID := strings.TrimSpace(c.Param("id"))
	if sessID == "" {
		envelope(c, http.StatusBadRequest, 10001, "session id required", nil)
		return
	}
	err := h.sessions.Delete(sessID, userID)
	switch {
	case errors.Is(err, session.ErrNotFound):
		envelope(c, http.StatusNotFound, 10002, "session not found", nil)
	case errors.Is(err, session.ErrForbidden):
		envelope(c, http.StatusForbidden, 11003, "session forbidden", nil)
	case err != nil:
		envelope(c, http.StatusInternalServerError, 10000, "delete session failed", nil)
	default:
		envelope(c, http.StatusOK, 0, "ok", gin.H{"session_id": sessID, "deleted": true})
	}
}

// SessionMessages GET /internal/dialog/sessions/:id/messages 消息与前端事件最新状态（严格归属隔离）。
func (h *Handler) SessionMessages(c *gin.Context) {
	userID := c.GetHeader("X-User-Id")
	if userID == "" {
		envelope(c, http.StatusUnauthorized, 11001, "identity headers required", nil)
		return
	}
	sessID := c.Param("id")
	sess, ok := h.sessions.Find(sessID)
	if !ok {
		envelope(c, http.StatusNotFound, 10002, "session not found", nil)
		return
	}
	if sess.UserID != userID {
		envelope(c, http.StatusForbidden, 11003, "session forbidden", nil)
		return
	}
	limit := 100
	if rawLimit := strings.TrimSpace(c.Query("limit")); rawLimit != "" {
		if n, err := fmt.Sscanf(rawLimit, "%d", &limit); n != 1 || err != nil || limit <= 0 || limit > 500 {
			limit = 100
		}
	}
	beforeID := strings.TrimSpace(c.Query("before_id"))
	msgs, hasMore, nextBeforeID := h.sessions.MessagesPage(sessID, limit, beforeID)
	out := make([]map[string]any, 0, len(msgs))
	for _, m := range msgs {
		item := map[string]any{
			"id": m.ID, "message_id": m.ID, "role": m.Role, "content": m.Content,
			"request_id": m.RequestID, "parent_message_id": m.ParentMessageID,
			"reply_to_message_id": m.ReplyToMessageID, "run_id": m.RunID,
			"parent_run_id": m.ParentRunID, "created_at": m.CreatedAt,
		}
		if m.Kind != "" {
			item["kind"] = m.Kind
		}
		if m.Feedback != nil {
			item["feedback"] = m.Feedback
		}
		if len(m.ChangeRecords) > 0 {
			item["change_records"] = m.ChangeRecords
		}
		if m.Approval != nil || m.ApprovalID != "" {
			item["approval"] = m.Approval
			item["approval_id"] = m.ApprovalID
			item["approval_state"] = m.ApprovalState
		}
		if m.Clarification != nil {
			item["clarification"] = m.Clarification
		}
		if m.ToolTrace != nil {
			item["execution_trace"] = m.ToolTrace.Steps
		}
		if len(m.Usage) > 0 {
			item["usage"] = m.Usage
		}
		events := make([]map[string]any, 0)
		for _, ev := range h.runs.EventsForRun(m.RunID) {
			status, result := callbackHistory(ev, m.Feedback)
			item := map[string]any{
				"event_id": ev.EventID, "run_id": ev.RunID, "type": ev.Type,
				"blocking": ev.Blocking, "status": status, "result": result,
				"payload": ev.Payload, "updated_at": ev.UpdatedAt, "created_at": ev.CreatedAt,
			}
			if ev.RootRunID != "" {
				item["root_run_id"] = ev.RootRunID
			}
			if ev.MessageID != "" {
				item["message_id"] = ev.MessageID
			}
			if ev.ToolName != "" {
				item["tool_name"] = ev.ToolName
			}
			if ev.ToolCallID != "" {
				item["tool_call_id"] = ev.ToolCallID
			}
			if ev.Revision != "" {
				item["revision"] = ev.Revision
			}
			if ev.ManifestDigest != "" {
				item["manifest_digest"] = ev.ManifestDigest
			}
			if ev.Risk != "" {
				item["risk"] = ev.Risk
			}
			if ev.Execution != "" {
				item["execution"] = ev.Execution
			}
			if ev.RequestedBy != "" {
				item["requested_by"] = ev.RequestedBy
			}
			if ev.ApprovedBy != "" {
				item["approved_by"] = ev.ApprovedBy
			}
			if ev.OperationID != "" {
				item["operation_id"] = ev.OperationID
			}
			if !ev.ClaimedAt.IsZero() {
				item["claimed_at"] = ev.ClaimedAt
			}
			if !ev.CompletedAt.IsZero() {
				item["completed_at"] = ev.CompletedAt
			}
			for _, key := range []string{"exit_code", "truncated", "duration_ms", "unknown"} {
				if v, ok := ev.Result[key]; ok {
					item[key] = v
				}
			}
			events = append(events, item)
		}
		if len(events) == 0 && len(m.Interactive) > 0 {
			for _, raw := range m.Interactive {
				events = append(events, raw)
			}
		}
		if len(events) > 0 {
			item["interactive_events"] = events
		}
		out = append(out, item)
	}
	envelope(c, http.StatusOK, 0, "ok", gin.H{
		"session_id":     sessID,
		"messages":       out,
		"has_more":       hasMore,
		"next_before_id": nextBeforeID,
	})
}

// StartExpiry 周期扫描在途执行记录，对失联超期 run 做超时收尾且不重派。
func (h *Handler) StartExpiry(ctx context.Context) {
	interval := h.executionDeadline() / 2
	if interval <= 0 || interval > time.Second {
		interval = time.Second
	}
	h.goTracked(func() {
		h.dispatchPendingResumes()
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-h.closeCh:
				return
			case now := <-ticker.C:
				h.ExpireRuns(now)
				h.dispatchPendingResumes()
			}
		}
	})
}

func (h *Handler) executionDeadline() time.Duration {
	ms := h.cfg.Dialog.ExecutionDeadlineMs
	if ms <= 0 {
		ms = 100000
	}
	return time.Duration(ms) * time.Millisecond
}

// preemptForeground 同会话新前台消息取消上一条在途前台轮次，后台轮次不受影响。
func (h *Handler) preemptForeground(sessionID string) {
	canceled := h.runs.CancelForeground(sessionID)
	for _, rec := range canceled {
		h.log.Info("foreground preempted", "session_id", sessionID, "run_id", rec.RunID, "target", rec.Target)
		h.cancelUpstream(rec)
	}
}

func (h *Handler) cancelUpstream(rec execution.RunRecord) {
	if h.runner == nil || rec.RunID == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_, _, _, _ = h.runner.Cancel(ctx, rec.RunID, rec.SessionID, rec.Target, rec.RunID)
}

// applyTerminal 事务前置：注册前端事件、按终态优先级幂等应用（重复终态不重复生效/沉淀）。
func (h *Handler) applyTerminal(runID, status string, payload map[string]any) execution.ApplyOutcome {
	rec, ok := h.runs.Get(runID)
	if !ok {
		rec = h.registerRun(&execution.RunRecord{
			RunID: runID, CreatedAt: time.Now(), Deadline: time.Now().Add(h.executionDeadline()),
		})
	}
	if payload != nil {
		if raw := payload["interactive_events"]; raw != nil {
			h.runs.RegisterEvents(runID, rec, raw)
		}
		if out, ok := payload["output"].(map[string]any); ok {
			if raw := out["interactive_events"]; raw != nil {
				h.runs.RegisterEvents(runID, rec, raw)
			}
		}
	}
	outcome := h.runs.ApplyFinal(runID, status, payload, time.Now())
	if outcome.Err != nil {
		if h.log != nil {
			h.log.Error("apply terminal persist failed", "run_id", runID, "err", outcome.Err)
		}
		return outcome
	}
	if !outcome.Applied {
		return outcome
	}
	if h.deadlines != nil {
		_ = h.deadlines.Remove(runID)
	}
	return outcome
}

// finalizeRun 同步路径终态应用 + 事务提交后的卡片确认/后台通知。
func (h *Handler) finalizeRun(runID, status string, payload map[string]any) execution.ApplyOutcome {
	outcome := h.applyTerminal(runID, status, payload)
	if !outcome.Applied {
		return outcome
	}
	h.confirmAndNotify(outcome, payload)
	return outcome
}

// confirmAndNotify 事务提交后才确认可操作卡片（persisted），后台轮次额外按用户通知。
func (h *Handler) confirmAndNotify(outcome execution.ApplyOutcome, payload map[string]any) {
	rec := outcome.Record
	if outcome.NeedCardConfirm && h.runs.ConfirmCard(rec.RunID) {
		h.publishPersisted(rec, payload)
	}
	if rec.Background {
		h.publishBackgroundNotify(rec, payload)
		h.runs.ReleaseBackgroundOnce(rec.RunID)
	}
}

// dispatchPendingResumes 容量释放后补发已落库待恢复的阻塞事件；按父轮次 ResumedOnce 幂等，已恢复过不重复。
func (h *Handler) dispatchPendingResumes() {
	if h == nil || h.runs == nil {
		return
	}
	h.wgMu.Lock()
	closed := h.closed
	h.wgMu.Unlock()
	if closed {
		return
	}
	for _, id := range h.runs.QueuedResumes() {
		h.dispatchQueuedResume(id)
	}
	for _, ev := range h.runs.PendingResumeEvents() {
		h.resumeBlockingEvent(ev)
	}
}

// finalCardMetadata 最终包携带审批/追问时，在 DM 侧持久化挂起单与卡片元数据（历史/重连可还原）。
func (h *Handler) finalCardMetadata(rec execution.RunRecord, payload map[string]any, msgID string) (map[string]any, string, map[string]any) {
	var approvalMap map[string]any
	approvalState := ""
	var clarMap map[string]any
	if payload == nil {
		return approvalMap, approvalState, clarMap
	}
	bundleMap, _ := payload["approval"].(map[string]any)
	approvalID := firstNonEmpty(strOf(payload, "approval_id"), strOf(bundleMap, "approval_id"), strOf(bundleMap, "approvalId"))
	if approvalID != "" || bundleMap != nil {
		if approvalID == "" {
			approvalID = "apr_" + session.NewID()
		}
		toolIntent := firstNonEmpty(strOf(bundleMap, "tool_or_intent"), strOf(bundleMap, "toolOrIntent"), "agent")
		snapshot, _ := bundleMap["action_snapshot"].(map[string]any)
		if snapshot == nil {
			snapshot, _ = bundleMap["actionSnapshot"].(map[string]any)
		}
		if snapshot == nil {
			snapshot = map[string]any{"run_id": rec.RunID, "target": rec.Target}
		}
		argsHash := firstNonEmpty(strOf(bundleMap, "args_hash"), strOf(bundleMap, "argsHash"), strOf(payload, "args_hash"))
		if argsHash == "" {
			argsHash = computeLocalArgsHash(snapshot)
		}
		expiresAt := strOf(bundleMap, "expires_at")
		if expiresAt == "" {
			expiresAt = time.Now().Add(15 * time.Minute).UTC().Format(time.RFC3339)
		}
		stateContext, _ := bundleMap["state_context"].(map[string]any)
		var roles []string
		if rr, ok := bundleMap["approver_roles"].([]any); ok {
			for _, v := range rr {
				if s, ok := v.(string); ok && s != "" {
					roles = append(roles, s)
				}
			}
		}
		var decision approval.DecisionMap
		_ = json.Unmarshal(rec.DecisionJSON, &decision)
		p := &approval.Pending{
			ID: approvalID, SessionID: rec.SessionID,
			UserID: rec.UserID, RequestedBy: firstNonEmpty(rec.UserID, "system"),
			Input: firstNonEmpty(rec.Input, strOf(payload, "input")), MessageID: msgID, RunID: rec.RunID,
			Decision: decision, ToolOrIntent: toolIntent, ActionSnapshot: snapshot,
			ArgsHash: argsHash, StateContext: stateContext, ApproverRoles: roles,
			OperationID: strOf(bundleMap, "operation_id"),
		}
		if exp, err := time.Parse(time.RFC3339, expiresAt); err == nil {
			p.ExpiresAt = exp
		}
		h.approvals.Create(p)
		approvalMap = map[string]any{
			"approval_id": approvalID, "approvalId": approvalID,
			"tool_or_intent": toolIntent, "toolOrIntent": toolIntent,
			"action_snapshot": snapshot, "actionSnapshot": snapshot,
			"args_hash": argsHash, "argsHash": argsHash,
			"approver_roles": roles, "expires_at": expiresAt,
			"state": "pending",
		}
		approvalState = "pending"
	}
	clarRaw, _ := payload["clarification"].(map[string]any)
	askID := firstNonEmpty(strOf(payload, "ask_id"), strOf(clarRaw, "ask_id"), strOf(clarRaw, "askId"))
	if askID != "" || clarRaw != nil {
		if askID == "" {
			askID = "ask_" + session.NewID()
		}
		var missing []string
		rawMissing := payload["missing_slots"]
		if rawMissing == nil {
			rawMissing = clarRaw["missing_slots"]
		}
		if arr, ok := rawMissing.([]any); ok {
			for _, v := range arr {
				if s, ok := v.(string); ok {
					missing = append(missing, s)
				}
			}
		}
		kind := firstNonEmpty(strOf(clarRaw, "kind"), "clarification")
		decisionJSON := rec.DecisionJSON
		if len(decisionJSON) == 0 {
			decisionJSON = []byte("{}")
		}
		if rec.SessionID != "" {
			h.sessions.SetPending(rec.SessionID, &session.PendingState{
				AskID: askID, Kind: kind, Input: rec.Input, MessageID: msgID, RunID: rec.RunID, DecisionJSON: decisionJSON,
			})
		}
		clarMap = map[string]any{
			"ask_id": askID, "askId": askID, "kind": kind,
			"missing_slots": missing, "missingSlots": missing, "state": "pending",
		}
	}
	return approvalMap, approvalState, clarMap
}

func (h *Handler) publishPersisted(rec execution.RunRecord, payload map[string]any) {
	if h.bus == nil {
		return
	}
	pub := map[string]any{
		"message_id": rec.MessageID, "run_id": rec.RunID, "status": rec.FinalStatus, "persisted": true,
	}
	if payload != nil {
		if v, ok := payload["interactive_events"]; ok {
			pub["interactive_events"] = v
		}
		if v, ok := payload["approval_id"]; ok && v != nil {
			pub["approval_id"] = v
		}
		if ap, ok := payload["approval"].(map[string]any); ok {
			if v, ok := ap["approval_id"]; ok && v != nil {
				pub["approval_id"] = v
			}
		}
		if v, ok := payload["ask_id"]; ok && v != nil {
			pub["ask_id"] = v
		}
		if cl, ok := payload["clarification"].(map[string]any); ok {
			if v, ok := cl["ask_id"]; ok && v != nil {
				pub["ask_id"] = v
			}
		}
	}
	raw, _ := json.Marshal(pub)
	e := eventbus.Event{
		EventID: "persisted_" + rec.RunID, RunID: rec.RunID, ParentRunID: rec.ParentRunID,
		MessageID: rec.MessageID, SessionID: rec.SessionID,
		UserID: rec.UserID, Phase: "final", Type: "persisted",
		Payload: raw, TS: time.Now().UnixMilli(),
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	var err error
	if rec.Background && rec.UserID != "" {
		err = h.bus.PublishUser(ctx, rec.UserID, e)
	} else {
		err = h.bus.PublishSession(ctx, rec.SessionID, e)
	}
	if err != nil && h.log != nil {
		h.log.Warn("publish persisted failed", "run_id", rec.RunID, "err", err)
	}
}

func (h *Handler) publishBackgroundNotify(rec execution.RunRecord, payload map[string]any) {
	if h.bus == nil || rec.UserID == "" {
		return
	}
	notified := false
	h.runs.Update(rec.RunID, func(r *execution.RunRecord) {
		notified = false
		if r.NotifySent {
			return
		}
		r.NotifySent = true
		notified = true
	})
	if !notified {
		return
	}
	pub := map[string]any{
		"session_id": rec.SessionID, "message_id": rec.MessageID, "run_id": rec.RunID,
		"status": rec.FinalStatus,
	}
	if payload != nil {
		for _, k := range []string{"reply", "output", "status", "approval", "approval_id", "clarification", "ask_id", "missing_slots", "interactive_events", "usage"} {
			if v, ok := payload[k]; ok && v != nil {
				pub[k] = v
			}
		}
	}
	if rec.ParentRunID != "" {
		pub["parent_run_id"] = rec.ParentRunID
	}
	raw, _ := json.Marshal(pub)
	e := eventbus.Event{
		EventID: "bg_notify_" + rec.RunID, RunID: rec.RunID, ParentRunID: rec.ParentRunID,
		MessageID: rec.MessageID, SessionID: rec.SessionID,
		UserID: rec.UserID, Phase: "final", Type: "background_notify",
		Payload: raw, TS: time.Now().UnixMilli(),
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := h.bus.PublishUser(ctx, rec.UserID, e); err != nil && h.log != nil {
		h.log.Warn("publish background notify failed", "run_id", rec.RunID, "err", err)
	}
}

// ExpireRuns 失联超时收尾：到截止时间未终态则置为超时，绝不重新派发。
func (h *Handler) ExpireRuns(now time.Time) []execution.RunRecord {
	var timedOut []execution.RunRecord
	if h.deadlines != nil {
		ids, err := h.deadlines.Due(now, 200)
		if err != nil {
			if h.log != nil {
				h.log.Warn("scan redis deadlines failed, fallback to local expiry scan", "err", err)
			}
			// Redis 不可用时降级本地扫描，避免在途执行永不超时。
			timedOut = h.runs.ExpireDue(now)
		} else {
			for _, id := range ids {
				rec, ok := h.runs.Get(id)
				if !ok {
					// 该 run 不在本实例内存/快照中，保留队项等待归属实例处理
					continue
				}
				if rec.Terminal || rec.Canceled {
					_ = h.deadlines.Remove(id)
					continue
				}
				expired, ok := h.runs.ExpireOne(id, now)
				if !ok {
					continue
				}
				_ = h.deadlines.Remove(id)
				timedOut = append(timedOut, expired)
			}
		}
	} else {
		timedOut = h.runs.ExpireDue(now)
	}
	for _, rec := range timedOut {
		h.handleExpiredRecord(rec, now)
	}
	return timedOut
}

func (h *Handler) handleExpiredRecord(rec execution.RunRecord, now time.Time) {
	msgID := rec.MessageID
	if msgID == "" {
		msgID = "msg_" + session.NewID()
	}
	reply := "执行超时，请稍后重试"
	if rec.SessionID != "" {
		if _, ok := h.sessions.FindMessage(rec.SessionID, msgID); ok {
			h.sessions.UpdateMessageRun(rec.SessionID, msgID, func(m *session.Message) {
				m.Content = reply
			})
		} else {
			h.sessions.Append(rec.SessionID, session.Message{
				ID: msgID, Role: "assistant", Content: reply, RequestID: rec.RunID,
				RunID: rec.RunID, CreatedAt: now,
			})
		}
		h.sessions.RecordChange(rec.SessionID, msgID, map[string]any{"type": "timeout", "run_id": rec.RunID})
	}
	payload := map[string]any{"message_id": msgID, "reply": reply, "status": "timeout", "run_id": rec.RunID}
	updated, _ := h.runs.Get(rec.RunID)
	out := execution.ApplyOutcome{Record: updated, Applied: true}
	h.confirmAndNotify(out, payload)
}

// HandleRunFinishedErr 消费 Redis Streams 最终包：按终态优先级幂等落库、事务提交后再确认卡片；
// 关键字段缺失时返回 error 供消费端触发重投（DM-03 / R11）。
func (h *Handler) HandleRunFinishedErr(ctx context.Context, e eventbus.Event) error {
	var payload map[string]any
	if len(e.Payload) > 0 {
		if err := json.Unmarshal(e.Payload, &payload); err != nil {
			return fmt.Errorf("decode run.finished payload: %w", err)
		}
	}
	if payload == nil {
		payload = map[string]any{}
	}
	runID := e.RunID
	if runID == "" {
		runID, _ = payload["run_id"].(string)
	}
	if runID == "" {
		return fmt.Errorf("run.finished missing run_id")
	}
	status, _ := payload["status"].(string)
	if status == "" {
		status = "success"
	}
	rec, ok := h.runs.Get(runID)
	if !ok {
		decisionJSON, _ := json.Marshal(map[string]any{})
		rec = h.registerRun(&execution.RunRecord{
			RunID: runID, ParentRunID: e.ParentRunID, SessionID: firstNonEmpty(e.SessionID, strOf(payload, "session_id")),
			UserID:       firstNonEmpty(e.UserID, strOf(payload, "user_id")),
			MessageID:    firstNonEmpty(e.MessageID, strOf(payload, "message_id")),
			DecisionJSON: decisionJSON, Background: firstNonEmpty(e.Type, "") == "background_notify",
			Deadline: time.Now().Add(h.executionDeadline()),
		})
	}
	if e.MessageID != "" && rec.MessageID == "" {
		h.runs.Update(runID, func(r *execution.RunRecord) { r.MessageID = e.MessageID })
		rec.MessageID = e.MessageID
	}
	output, _ := payload["output"].(map[string]any)
	trace := takeToolTrace(output)
	ctxHist := takeContextHistory(output)
	outcome := h.applyTerminal(runID, status, payload)
	if !outcome.Applied {
		return nil
	}
	rec = outcome.Record
	msgID := firstNonEmpty(e.MessageID, strOf(payload, "message_id"), rec.MessageID)
	if msgID == "" {
		msgID = "msg_" + session.NewID()
	}
	if msgID != rec.MessageID {
		h.runs.Update(runID, func(r *execution.RunRecord) { r.MessageID = msgID })
		rec.MessageID = msgID
	}
	reply := extractReply(payload)
	if reply == "" {
		switch status {
		case "canceled":
			reply = "已停止生成"
		case "budget_exceeded":
			reply = "内容超出本次预算上限，已停止生成。"
		case "timeout":
			reply = "执行超时，请稍后重试。"
		case "failed":
			reply = "执行失败，请稍后重试。"
		}
	}
	interactive := extractInteractive(payload)
	usageMap, _ := payload["usage"].(map[string]any)
	approvalMap, approvalState, clarMap := h.finalCardMetadata(rec, payload, msgID)
	if rec.SessionID != "" {
		userMsgID := firstNonEmpty(strOf(payload, "parent_message_id"), strOf(payload, "reply_to_message_id"))
		if userMsgID == "" {
			if existing, exists := h.sessions.FindMessage(rec.SessionID, msgID); exists {
				userMsgID = firstNonEmpty(existing.ReplyToMessageID, existing.ParentMessageID)
			}
		}
		h.attachContextHistory(rec.SessionID, userMsgID, ctxHist)
		if _, exists := h.sessions.FindMessage(rec.SessionID, msgID); exists {
			h.sessions.UpdateMessageRun(rec.SessionID, msgID, func(m *session.Message) {
				if reply != "" {
					m.Content = reply
				}
				m.RunID = runID
				m.ParentRunID = rec.ParentRunID
				m.Interactive = interactive
				if trace != nil {
					m.ToolTrace = trace
				}
				if len(usageMap) > 0 {
					m.Usage = usageMap
				}
				if approvalMap != nil {
					m.Approval = approvalMap
					m.ApprovalID = firstNonEmpty(strOf(approvalMap, "approval_id"), strOf(approvalMap, "approvalId"))
					m.ApprovalState = approvalState
				}
				if clarMap != nil {
					m.Clarification = clarMap
				}
				m.ChangeRecords = append(m.ChangeRecords, map[string]any{"type": "run_finished", "status": status, "run_id": runID})
			})
		} else {
			h.sessions.Append(rec.SessionID, session.Message{
				ID: msgID, Role: "assistant", Content: reply, RequestID: e.RequestID,
				RunID: runID, ParentRunID: rec.ParentRunID, Interactive: interactive,
				Approval: approvalMap, ApprovalID: firstNonEmpty(strOf(approvalMap, "approval_id"), strOf(approvalMap, "approvalId")),
				ApprovalState: approvalState, Clarification: clarMap, Usage: usageMap, ToolTrace: trace,
				CreatedAt: time.Now(),
			})
		}
		h.sessions.RecordChange(rec.SessionID, msgID, map[string]any{"type": "run_finished", "status": status, "run_id": runID})
		if approvalMap != nil {
			payload["approval"] = approvalMap
			payload["approval_id"] = firstNonEmpty(strOf(approvalMap, "approval_id"), strOf(approvalMap, "approvalId"))
		}
		if clarMap != nil {
			payload["clarification"] = clarMap
			payload["ask_id"] = firstNonEmpty(strOf(clarMap, "ask_id"), strOf(clarMap, "askId"))
		}
	}
	h.confirmAndNotify(outcome, payload)
	h.log.Info("run.finished handled", "run_id", runID, "status", status, "applied", outcome.Applied)
	return nil
}

func extractReply(payload map[string]any) string {
	if payload == nil {
		return ""
	}
	if s, ok := payload["reply"].(string); ok && s != "" {
		return s
	}
	if out, ok := payload["output"].(map[string]any); ok {
		if s, ok := out["reply"].(string); ok {
			return s
		}
	}
	return ""
}

func extractInteractive(payload map[string]any) []map[string]any {
	var raw any
	if payload != nil {
		raw = payload["interactive_events"]
		if raw == nil {
			if out, ok := payload["output"].(map[string]any); ok {
				raw = out["interactive_events"]
			}
		}
	}
	var out []map[string]any
	if arr, ok := raw.([]any); ok {
		for _, item := range arr {
			if m, ok := item.(map[string]any); ok {
				out = append(out, m)
			}
		}
	}
	return out
}

func strOf(m map[string]any, k string) string {
	s, _ := m[k].(string)
	return s
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

// startBackground 受理 background 模式：并发额度校验、先持久化执行记录再立即返回。
func (h *Handler) startBackground(c *gin.Context, sessID, requestID, userID, input string, decision routeDecision, history []session.Message, parentMsgID string) map[string]any {
	if !h.runs.AcquireBackground() {
		envelope(c, http.StatusTooManyRequests, 12004, "background_concurrency_exceeded", nil)
		return nil
	}
	runID := "run_" + session.NewID()
	msgID := "msg_" + session.NewID()
	rec := h.launchBackground(sessID, requestID, userID, input, decision, history, parentMsgID, runID, msgID)
	data := map[string]any{
		"session_id": sessID, "message_id": msgID,
		"status": "background", "run_id": runID,
	}
	if rec.ParentRunID != "" {
		data["parent_run_id"] = rec.ParentRunID
	}
	envelope(c, http.StatusOK, 0, "ok", data)
	return data
}

// launchBackground 创建后台轮次并异步执行（调用方须已获后台并发额度）。
func (h *Handler) launchBackground(sessID, requestID, userID, input string, decision routeDecision, history []session.Message, parentMsgID, runID, msgID string) execution.RunRecord {
	if msgID == "" {
		msgID = "msg_" + session.NewID()
	}
	if runID == "" {
		runID = "run_" + session.NewID()
	}
	decisionJSON, _ := json.Marshal(decision)
	rec := h.registerRun(&execution.RunRecord{
		RunID: runID, ParentRunID: decision.ParentRunID, SessionID: sessID,
		UserID:    userID,
		MessageID: msgID, Input: input, DecisionJSON: decisionJSON,
		ResponseMode: "background", Target: decision.Target,
		Background: true, Deadline: time.Now().Add(h.executionDeadline()),
	})
	if rec.SessionID != "" {
		h.sessions.Append(sessID, session.Message{
			ID: msgID, Role: "assistant", Content: "", RequestID: requestID,
			ParentMessageID: parentMsgID, ReplyToMessageID: parentMsgID,
			RunID: runID, ParentRunID: decision.ParentRunID, CreatedAt: time.Now(),
		})
	}
	decisionCopy := decision
	historyCopy := append([]session.Message{}, history...)
	if !h.goTracked(func() {
		h.runBackgroundTask(rec, requestID, input, decisionCopy, historyCopy, parentMsgID)
	}) {
		h.runs.ReleaseBackgroundOnce(runID)
	}
	return rec
}

func (h *Handler) runBackgroundTask(rec execution.RunRecord, requestID, input string, decision routeDecision, history []session.Message, parentMsgID string) {
	ctx, cancel := context.WithTimeout(h.baseCtx, h.executionDeadline())
	defer cancel()
	result, err := h.callEngine(ctx, requestID, rec.SessionID, rec.UserID, input, decision, history, false, nil, rec.RunID, rec.ParentRunID, rec.MessageID, "background", nil)
	if err != nil {
		h.finishBackgroundFailed(rec, requestID, "failed", "执行失败", nil, parentMsgID)
		return
	}
	if result.Status == "background" || result.Status == "streaming" {
		// 最终包经 run.finished 到达，届时释放后台额度。
		return
	}
	if result.Status == "needs_approval" {
		h.finishBackgroundApproval(rec, requestID, input, decision, result.Approval, parentMsgID)
		return
	}
	if result.Status == "success" {
		if result.MessageID != "" && result.MessageID != rec.MessageID {
			h.runs.Update(rec.RunID, func(r *execution.RunRecord) { r.MessageID = result.MessageID })
			rec.MessageID = result.MessageID
		}
		h.finishBackground(rec, requestID, "success", result.Output, result.Usage, result.InteractiveEvents, parentMsgID)
		return
	}
	msg := "执行失败"
	if result.Error != nil {
		msg = *result.Error
	}
	h.finishBackgroundFailed(rec, requestID, result.Status, msg, result.Usage, parentMsgID)
}

func (h *Handler) updatePlaceholder(rec execution.RunRecord, reply string, runID, parentRunID string, interactive []map[string]any) {
	if rec.SessionID == "" {
		return
	}
	if _, exists := h.sessions.FindMessage(rec.SessionID, rec.MessageID); exists {
		h.sessions.UpdateMessageRun(rec.SessionID, rec.MessageID, func(m *session.Message) {
			if reply != "" {
				m.Content = reply
			}
			m.RunID = runID
			m.ParentRunID = parentRunID
			if interactive != nil {
				m.Interactive = interactive
			}
		})
		return
	}
	h.sessions.Append(rec.SessionID, session.Message{
		ID: rec.MessageID, Role: "assistant", Content: reply, RequestID: runID,
		RunID: runID, ParentRunID: parentRunID, Interactive: interactive, CreatedAt: time.Now(),
	})
}

func (h *Handler) finishBackground(rec execution.RunRecord, requestID, status string, output map[string]any, usage map[string]any, interactive []any, parentMsgID string) {
	reply, _ := output["reply"].(string)
	if reply == "" {
		reply = "处理完成"
	}
	trace := takeToolTrace(output)
	ctxHist := takeContextHistory(output)
	h.attachContextHistory(rec.SessionID, parentMsgID, ctxHist)
	h.updatePlaceholder(rec, reply, rec.RunID, rec.ParentRunID, toMapSlice(interactive))
	if trace != nil {
		h.sessions.UpdateMessageRun(rec.SessionID, rec.MessageID, func(m *session.Message) { m.ToolTrace = trace })
	}
	payload := map[string]any{
		"session_id": rec.SessionID, "message_id": rec.MessageID, "run_id": rec.RunID,
		"status": status, "reply": reply, "output": output, "usage": usage,
	}
	if len(interactive) > 0 {
		payload["interactive_events"] = interactive
	}
	if parentMsgID != "" {
		payload["parent_message_id"] = parentMsgID
	}
	h.finalizeRun(rec.RunID, status, payload)
}

func (h *Handler) finishBackgroundFailed(rec execution.RunRecord, requestID, status, msg string, usage map[string]any, parentMsgID string) {
	h.updatePlaceholder(rec, msg, rec.RunID, rec.ParentRunID, nil)
	payload := map[string]any{
		"session_id": rec.SessionID, "message_id": rec.MessageID, "run_id": rec.RunID,
		"status": status, "reply": msg, "usage": usage,
	}
	h.finalizeRun(rec.RunID, status, payload)
}

// finishBackgroundApproval 后台任务遇 needs_approval：正常落 DM 会话挂起单并持久化审批单。
func (h *Handler) finishBackgroundApproval(rec execution.RunRecord, requestID, input string, decision routeDecision, bundle *approvalBundle, parentMsgID string) {
	raw, _ := json.Marshal(decision)
	var decisionMap approval.DecisionMap
	_ = json.Unmarshal(raw, &decisionMap)
	pending := &approval.Pending{
		SessionID: rec.SessionID, UserID: rec.UserID,
		RequestedBy: rec.UserID, Input: input, Decision: decisionMap,
		MessageID: rec.MessageID, RunID: rec.RunID,
	}
	if bundle != nil {
		pending.ID = bundle.ApprovalID
		pending.ToolOrIntent = bundle.ToolOrIntent
		pending.ActionSnapshot = bundle.ActionSnapshot
		pending.ArgsHash = bundle.ArgsHash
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
	if outBundle == nil {
		outBundle = &approvalBundle{
			ApprovalID: p.ID, ToolOrIntent: p.ToolOrIntent, ActionSnapshot: p.ActionSnapshot,
			ArgsHash: p.ArgsHash, ExpiresAt: p.ExpiresAt.UTC().Format(time.RFC3339),
		}
	}
	reply := fmt.Sprintf("该操作需要确认：%s（%s）", input, decision.Target)
	h.updatePlaceholder(rec, reply, rec.RunID, rec.ParentRunID, nil)
	payload := map[string]any{
		"session_id": rec.SessionID, "message_id": rec.MessageID, "run_id": rec.RunID,
		"status": "needs_approval", "reply": reply,
		"approval_id": p.ID, "approval": outBundle,
	}
	if parentMsgID != "" {
		payload["parent_message_id"] = parentMsgID
	}
	h.finalizeRun(rec.RunID, "needs_approval", payload)
}

func toMapSlice(raw []any) []map[string]any {
	var out []map[string]any
	for _, item := range raw {
		if m, ok := item.(map[string]any); ok {
			out = append(out, m)
		}
	}
	return out
}

// resumeBlockingEvent 阻塞事件收到有效结果后恢复执行一次（新 run_id + parent_run_id）。
// R03 护栏：须等待同一 run_id 关联的全部阻塞事件均已收到终态结果；
// 且必须先成功取得后台并发槽位后再置位 ResumedOnce，防止并发耗尽时永久锁死无法重试。
func (h *Handler) resumeBlockingEvent(ev execution.Event) {
	rec, ok := h.runs.Get(ev.RunID)
	if !ok {
		return
	}
	if rec.ResumedOnce {
		h.runs.ClearResumePending(ev.RunID)
		return
	}
	events := h.runs.EventsForRun(ev.RunID)
	results := make([]map[string]any, 0, len(events))
	latestResult := ev.Result
	for _, item := range events {
		if !item.Blocking {
			continue
		}
		if item.Status != "succeeded" && item.Status != "failed" && item.Status != "expired" && item.Status != "canceled" {
			return
		}
		results = append(results, map[string]any{
			"event_id": item.EventID,
			"status":   item.Status,
			"result":   item.Result,
		})
		if item.EventID == ev.EventID {
			latestResult = item.Result
		}
	}
	var decision routeDecision
	if err := json.Unmarshal(rec.DecisionJSON, &decision); err != nil {
		h.log.Error("invalid resume decision", "request_id", ev.RunID, "err", err)
		return
	}
	eventResult := map[string]any{"event_id": ev.EventID, "status": ev.Status, "result": latestResult}
	if len(results) > 1 {
		eventResult["results"] = results
	}
	decision.EventResult = eventResult
	decision.ParentRunID = ev.RunID
	raw, err := json.Marshal(decision)
	if err != nil {
		h.log.Error("encode resume decision", "request_id", rec.RunID, "err", err)
		return
	}
	id := "run_" + session.NewID()
	queued, err := h.runs.QueueResume(execution.RunRecord{
		RunID: id, ParentRunID: rec.RunID, MessageID: "msg_" + session.NewID(),
		Target: decision.Target, DecisionJSON: raw, Deadline: time.Now().Add(h.executionDeadline()),
	})
	if err != nil {
		h.log.Error("queue resume", "request_id", rec.RunID, "err", err)
		return
	}
	if queued {
		h.dispatchQueuedResume(id)
	}
}

// Only the worker that claims a durably queued child may call the engine.
func (h *Handler) dispatchQueuedResume(id string) {
	h.goTracked(func() {
		rec, started, err := h.runs.StartQueuedResume(id)
		if err != nil {
			h.log.Error("claim resume", "request_id", id, "err", err)
			return
		}
		if !started {
			return
		}
		if h.deadlines != nil {
			if err := h.deadlines.Schedule(id, rec.Deadline); err != nil {
				h.log.Warn("resume deadline", "request_id", id, "err", err)
			}
		}
		parent, ok := h.runs.Get(rec.ParentRunID)
		var decision routeDecision
		if !ok || json.Unmarshal(rec.DecisionJSON, &decision) != nil {
			h.finishBackgroundFailed(rec, id, "failed", "无法读取恢复快照", nil, parent.MessageID)
			return
		}
		if rec.SessionID != "" {
			if _, exists := h.sessions.FindMessage(rec.SessionID, rec.MessageID); !exists {
				h.sessions.Append(rec.SessionID, session.Message{
					ID: rec.MessageID, Role: "assistant", RequestID: id, ParentMessageID: parent.MessageID, ReplyToMessageID: parent.MessageID,
					RunID: id, ParentRunID: rec.ParentRunID, CreatedAt: time.Now(),
				})
			}
		}
		h.runBackgroundTask(rec, id, rec.Input, decision, nil, parent.MessageID)
	})

}
