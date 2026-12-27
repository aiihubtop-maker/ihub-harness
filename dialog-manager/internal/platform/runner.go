package platform

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"ihub-agents/dialog-manager/internal/agent"
	"ihub-agents/dialog-manager/internal/usermcp"
	"ihub-agents/shared/eventbus"
)

var publishRetryDelays = []time.Duration{0, 60 * time.Millisecond, 180 * time.Millisecond}

// Bus 事件总线抽象（生产为 *eventbus.Bus）。
type Bus interface {
	Publish(ctx context.Context, topic string, e eventbus.Event) error
	PublishSession(ctx context.Context, sessionID string, e eventbus.Event) error
	PublishUser(ctx context.Context, userID string, e eventbus.Event) error
}

// Policy 执行器策略快照（前后台超时梯度）。
type Policy struct {
	Env                 string
	DefaultTimeoutMs    int
	BackgroundTimeoutMs int
}

func (p Policy) normalize() Policy {
	if p.Env == "" {
		p.Env = "local"
	}
	if p.DefaultTimeoutMs <= 0 {
		p.DefaultTimeoutMs = 75000
	}
	if p.BackgroundTimeoutMs <= 0 {
		p.BackgroundTimeoutMs = 600000
	}
	return p
}

// ExecuteRequest 执行请求信封。
type ExecuteRequest struct {
	RequestID        string                            `json:"request_id"`
	RunID            string                            `json:"run_id,omitempty"`
	ParentRunID      string                            `json:"parent_run_id,omitempty"`
	MessageID        string                            `json:"message_id,omitempty"`
	SessionID        string                            `json:"session_id"`
	UserID           string                            `json:"user_id,omitempty"`
	ResponseMode     string                            `json:"response_mode,omitempty"`
	Target           string                            `json:"target"`
	Input            string                            `json:"input,omitempty"`
	Context          map[string]any                    `json:"context,omitempty"`
	StateContext     map[string]any                    `json:"state_context,omitempty"`
	Approved         bool                              `json:"approved,omitempty"`
	ModelID          string                            `json:"model_id,omitempty"`
	ModelConfig      *agent.CustomModelConfig          `json:"model_config,omitempty"`
	RemoteMCPServers []usermcp.ResolvedEncryptedServer `json:"remote_mcp_servers,omitempty"`
	EnableThinking   *bool                             `json:"enable_thinking,omitempty"`
	ReasoningEffort  string                            `json:"reasoning_effort,omitempty"`
	TimeoutMs        int                               `json:"timeout_ms"`
}

// CallbackRequest 通用前端回调事件载荷。
type CallbackRequest struct {
	RequestID string         `json:"request_id"`
	SessionID string         `json:"session_id"`
	MessageID string         `json:"message_id"`
	RunID     string         `json:"run_id"`
	EventID   string         `json:"event_id"`
	EventName string         `json:"event_name"`
	EventData map[string]any `json:"event_data,omitempty"`
	Value     any            `json:"value,omitempty"`
	Kind      string         `json:"kind,omitempty"`
	Target    string         `json:"target"`
	UserID    string         `json:"user_id"`
}

type inflightEntry struct {
	cancel context.CancelFunc
	target string
}

// Runner 是 DialogManager 内置的进程内 Agent 执行编排器：
// 直接驱动 agent.Runtime，负责生成端 (run_id, seq) 定序、公开发布与 run.finished 终态交付。
type Runner struct {
	bus     Bus
	log     *slog.Logger
	runtime *agent.Runtime

	policyMu sync.RWMutex
	policy   Policy

	inflightMu sync.Mutex
	inflight   map[string]inflightEntry
	wg         sync.WaitGroup
}

// NewRunner 组装执行器。
func NewRunner(bus Bus, log *slog.Logger, policy Policy, rt *agent.Runtime) *Runner {
	policy = policy.normalize()
	return &Runner{
		bus:      bus,
		log:      log,
		runtime:  rt,
		policy:   policy,
		inflight: map[string]inflightEntry{},
	}
}

// SetRuntime 注入或替换进程内 agent.Runtime（如 PG 初始化后获得 cipher）。
func (r *Runner) SetRuntime(rt *agent.Runtime) {
	r.policyMu.Lock()
	r.runtime = rt
	r.policyMu.Unlock()
}

func (r *Runner) getRuntime() *agent.Runtime {
	r.policyMu.RLock()
	defer r.policyMu.RUnlock()
	return r.runtime
}

func (r *Runner) currentPolicy() Policy {
	r.policyMu.RLock()
	defer r.policyMu.RUnlock()
	return r.policy
}

// EnsureIDs 补齐缺失的执行与消息 ID。
func EnsureIDs(req *ExecuteRequest) {
	if req.RequestID == "" {
		req.RequestID = newUUID()
	}
	if req.RunID == "" {
		req.RunID = "run_" + newUUID()
	}
	if req.MessageID == "" {
		req.MessageID = "msg_" + newUUID()
	}
}

func newUUID() string {
	if v7, err := uuid.NewV7(); err == nil {
		return v7.String()
	}
	return uuid.NewString()
}

// Execute 解析请求并按 response_mode 在本进程内执行 agent.Runtime。
func (r *Runner) Execute(ctx context.Context, raw []byte, requestID string, _ map[string]string) (map[string]any, error) {
	var req ExecuteRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, fmt.Errorf("invalid request json: %w", err)
	}
	req.Target = strings.TrimSpace(req.Target)
	if req.Target == "" {
		req.Target = "master_agent"
	}
	if req.RequestID == "" {
		req.RequestID = requestID
	}
	EnsureIDs(&req)

	mode := strings.TrimSpace(req.ResponseMode)
	if mode == "" || mode == "auto" {
		mode = "stream"
	}
	req.ResponseMode = mode

	switch mode {
	case "sync":
		pol := r.currentPolicy()
		timeout := time.Duration(pol.DefaultTimeoutMs) * time.Millisecond
		if req.TimeoutMs > 0 {
			if d := time.Duration(req.TimeoutMs) * time.Millisecond; d < timeout {
				timeout = d
			}
		}
		runCtx, runCancel := context.WithTimeout(ctx, timeout)
		r.registerInflight(req.RunID, req.Target, runCancel)
		defer func() {
			runCancel()
			r.unregisterInflight(req.RunID)
		}()
		res := r.execRuntime(runCtx, req, nil)
		out := resultToMap(res, req)
		if err := r.publishRunFinished(context.Background(), req, out); err != nil {
			return nil, fmt.Errorf("publish run.finished failed: %w", err)
		}
		return out, nil
	case "stream", "background":
		pol := r.currentPolicy()
		outerMs := pol.DefaultTimeoutMs
		if mode == "background" {
			outerMs = pol.BackgroundTimeoutMs
		}
		runCtx, runCancel := context.WithTimeout(context.Background(), time.Duration(outerMs)*time.Millisecond)
		r.registerInflight(req.RunID, req.Target, runCancel)
		r.wg.Add(1)
		go func() {
			defer r.wg.Done()
			defer func() {
				runCancel()
				r.unregisterInflight(req.RunID)
			}()
			r.runAsync(runCtx, &req, mode)
		}()
		acceptedStatus := "streaming"
		if mode == "background" {
			acceptedStatus = "background"
		}
		return map[string]any{
			"session_id":    req.SessionID,
			"message_id":    req.MessageID,
			"run_id":        req.RunID,
			"parent_run_id": req.ParentRunID,
			"status":        acceptedStatus,
			"target":        req.Target,
			"request_id":    req.RequestID,
		}, nil
	default:
		return nil, fmt.Errorf("invalid response_mode %q", mode)
	}
}

func (r *Runner) execRuntime(ctx context.Context, req ExecuteRequest, onDelta agent.StreamCallback) *agent.Result {
	rt := r.getRuntime()
	if rt == nil {
		errMsg := "in-process agent runtime unavailable"
		return &agent.Result{
			RequestID: req.RequestID, RunID: req.RunID, ParentRunID: req.ParentRunID,
			MessageID: req.MessageID, Status: "failed", Output: map[string]any{},
			Usage: map[string]any{}, Error: &errMsg,
		}
	}
	return rt.Execute(ctx, agent.Request{
		RequestID:        req.RequestID,
		RunID:            req.RunID,
		ParentRunID:      req.ParentRunID,
		MessageID:        req.MessageID,
		SessionID:        req.SessionID,
		UserID:           req.UserID,
		Target:           req.Target,
		Input:            req.Input,
		Context:          req.Context,
		StateContext:     req.StateContext,
		Approved:         req.Approved,
		ModelID:          req.ModelID,
		ModelConfig:      req.ModelConfig,
		RemoteMCPServers: req.RemoteMCPServers,
		EnableThinking:   req.EnableThinking,
		ReasoningEffort:  req.ReasoningEffort,
		TimeoutMs:        req.TimeoutMs,
	}, onDelta)
}

func (r *Runner) runAsync(runCtx context.Context, req *ExecuteRequest, mode string) {
	var seq int64
	nextSeq := func() int64 {
		seq++
		return seq
	}

	var onDelta agent.StreamCallback
	if mode == "stream" {
		onDelta = func(evType string, payload map[string]any) error {
			s := nextSeq()
			raw, _ := json.Marshal(payload)
			delta := eventbus.Event{
				EventID:     fmt.Sprintf("delta_%s_%d", req.RunID, s),
				RequestID:   req.RequestID,
				RunID:       req.RunID,
				ParentRunID: req.ParentRunID,
				MessageID:   req.MessageID,
				SessionID:   req.SessionID,
				UserID:      req.UserID,
				Phase:       "delta",
				Type:        evType,
				Seq:         s,
				Payload:     sanitizeRawJSON(raw),
				TS:          time.Now().UnixMilli(),
			}
			if err := r.publishSessionWithRetry(runCtx, req.SessionID, delta); err != nil && r.log != nil {
				r.log.Warn("publish stream delta failed", "request_id", req.RequestID, "run_id", req.RunID, "seq", s, "err", err)
			}
			return nil
		}
	}

	res := r.execRuntime(runCtx, *req, onDelta)
	resMap := resultToMap(res, *req)
	publicPayload := marshalSanitized(resMap)

	// 1. 先向 Redis Streams 持久化交付 run.finished，保证 DM 终态不滞后于前端终包。
	if err := r.publishRunFinished(context.Background(), *req, resMap); err != nil && r.log != nil {
		r.log.Error("publish run.finished exhausted, reconcile required",
			"reconcile_required", true,
			"request_id", req.RequestID,
			"run_id", req.RunID,
			"message_id", req.MessageID,
			"session_id", req.SessionID,
			"status", res.Status,
			"err", err,
		)
	}

	// 2. 再按生成端连续序号发布公开终包或用户级后台完成通知（均已剥离内部 state_context）。
	finalSeq := nextSeq()
	finalEv := eventbus.Event{
		EventID:     "final_" + req.RunID,
		RequestID:   req.RequestID,
		RunID:       req.RunID,
		ParentRunID: req.ParentRunID,
		MessageID:   req.MessageID,
		SessionID:   req.SessionID,
		UserID:      req.UserID,
		Phase:       "final",
		Type:        terminalType(res.Status),
		Seq:         finalSeq,
		Payload:     publicPayload,
		TS:          time.Now().UnixMilli(),
	}
	if mode == "stream" {
		if err := r.publishSessionWithRetry(context.Background(), req.SessionID, finalEv); err != nil && r.log != nil {
			r.log.Error("publish final stream event failed", "request_id", req.RequestID, "seq", finalSeq, "err", err)
		}
	} else {
		finalEv.Type = "background_notify"
		if req.UserID != "" {
			if err := r.publishUserWithRetry(context.Background(), req.UserID, finalEv); err != nil && r.log != nil {
				r.log.Error("publish background notify failed", "request_id", req.RequestID, "err", err)
			}
		}
	}
	if r.log != nil {
		r.log.Info("in-process agent execute async done", "request_id", req.RequestID, "run_id", req.RunID, "mode", mode, "status", res.Status, "final_seq", finalSeq)
	}
}

func (r *Runner) publishRunFinished(baseCtx context.Context, req ExecuteRequest, result map[string]any) error {
	payload, _ := json.Marshal(result)
	ev := eventbus.Event{
		EventID:     "rf_" + req.RunID,
		RequestID:   req.RequestID,
		RunID:       req.RunID,
		ParentRunID: req.ParentRunID,
		MessageID:   req.MessageID,
		SessionID:   req.SessionID,
		UserID:      req.UserID,
		Phase:       "final",
		Type:        "run.finished",
		Seq:         0,
		Payload:     payload,
		TS:          time.Now().UnixMilli(),
	}
	var lastErr error
	for attempt, delay := range publishRetryDelays {
		if delay > 0 {
			time.Sleep(delay)
		}
		attemptCtx, cancel := context.WithTimeout(baseCtx, 3*time.Second)
		err := r.bus.Publish(attemptCtx, eventbus.TopicRunFinished, ev)
		cancel()
		if err == nil {
			return nil
		}
		lastErr = err
		if r.log != nil {
			r.log.Warn("publish run.finished retry", "request_id", req.RequestID, "run_id", req.RunID, "attempt", attempt+1, "err", err)
		}
	}
	return lastErr
}

func (r *Runner) publishSessionWithRetry(baseCtx context.Context, sessionID string, ev eventbus.Event) error {
	var lastErr error
	for _, delay := range publishRetryDelays[:2] {
		if delay > 0 {
			time.Sleep(delay)
		}
		attemptCtx, cancel := context.WithTimeout(baseCtx, 2*time.Second)
		err := r.bus.PublishSession(attemptCtx, sessionID, ev)
		cancel()
		if err == nil {
			return nil
		}
		lastErr = err
	}
	return lastErr
}

func (r *Runner) publishUserWithRetry(baseCtx context.Context, userID string, ev eventbus.Event) error {
	var lastErr error
	for _, delay := range publishRetryDelays[:2] {
		if delay > 0 {
			time.Sleep(delay)
		}
		attemptCtx, cancel := context.WithTimeout(baseCtx, 2*time.Second)
		err := r.bus.PublishUser(attemptCtx, userID, ev)
		cancel()
		if err == nil {
			return nil
		}
		lastErr = err
	}
	return lastErr
}

func (r *Runner) registerInflight(runID, target string, cancel context.CancelFunc) {
	if runID == "" || cancel == nil {
		return
	}
	r.inflightMu.Lock()
	r.inflight[runID] = inflightEntry{cancel: cancel, target: target}
	r.inflightMu.Unlock()
}

func (r *Runner) unregisterInflight(runID string) {
	if runID == "" {
		return
	}
	r.inflightMu.Lock()
	delete(r.inflight, runID)
	r.inflightMu.Unlock()
}

// Cancel 中断本进程内正在执行的 run。
func (r *Runner) Cancel(_ context.Context, runID, _, _, _ string) (upstreamConfirmed, candidatesTotal int, localAborted bool, err error) {
	if runID == "" {
		return 0, 0, false, nil
	}
	r.inflightMu.Lock()
	entry, ok := r.inflight[runID]
	if ok {
		delete(r.inflight, runID)
	}
	r.inflightMu.Unlock()
	if !ok {
		return 0, 0, false, nil
	}
	entry.cancel()
	return 1, 1, true, nil
}

// ForwardCallback 在进程内受理通用前端回调事件（反馈/选项等由 DM 直接落库）。
func (r *Runner) ForwardCallback(_ context.Context, req CallbackRequest) error {
	if strings.TrimSpace(req.EventName) == "" {
		return fmt.Errorf("event_name required")
	}
	if r.log != nil {
		r.log.Info("callback handled in-process",
			"request_id", req.RequestID, "session_id", req.SessionID,
			"run_id", req.RunID, "event_id", req.EventID, "event_name", req.EventName)
	}
	return nil
}

// Shutdown 等待在途执行排空；超时后中断残留 context。
func (r *Runner) Shutdown(ctx context.Context) {
	done := make(chan struct{})
	go func() {
		r.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-ctx.Done():
		r.inflightMu.Lock()
		entries := make([]inflightEntry, 0, len(r.inflight))
		for k, e := range r.inflight {
			entries = append(entries, e)
			delete(r.inflight, k)
		}
		r.inflightMu.Unlock()
		for _, e := range entries {
			e.cancel()
		}
		select {
		case <-done:
		case <-time.After(500 * time.Millisecond):
		}
	}
}

func resultToMap(res *agent.Result, req ExecuteRequest) map[string]any {
	m := map[string]any{}
	raw, _ := json.Marshal(res)
	_ = json.Unmarshal(raw, &m)
	for k, v := range map[string]string{
		"request_id": req.RequestID, "run_id": req.RunID, "message_id": req.MessageID,
	} {
		if cur, ok := m[k].(string); !ok || cur == "" {
			m[k] = v
		}
	}
	if req.ParentRunID != "" {
		if cur, ok := m["parent_run_id"].(string); !ok || cur == "" {
			m["parent_run_id"] = req.ParentRunID
		}
	}
	return m
}

func terminalType(status string) string {
	switch status {
	case "failed", "timeout", "budget_exceeded":
		return "error"
	default:
		return "done"
	}
}

// sanitizeInternal 递归剥离公开流式包不得携带的内部恢复上下文。
func sanitizeInternal(v any) any {
	switch t := v.(type) {
	case map[string]any:
		private := []string{"state_context"}
		if _, ok := t["tool_history"]; ok {
			private = append(private, "tool_history", "step_outputs", "tool_output", "executed_args")
		}
		for _, b := range private {
			delete(t, b)
		}
		for k, child := range t {
			t[k] = sanitizeInternal(child)
		}
	case []any:
		for i := range t {
			t[i] = sanitizeInternal(t[i])
		}
	}
	return v
}

func sanitizeRawJSON(raw json.RawMessage) json.RawMessage {
	if len(raw) == 0 {
		return json.RawMessage(`{}`)
	}
	var parsed any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return raw
	}
	cleaned := sanitizeInternal(parsed)
	out, err := json.Marshal(cleaned)
	if err != nil {
		return raw
	}
	return out
}

func marshalSanitized(m map[string]any) json.RawMessage {
	cp := map[string]any{}
	raw, _ := json.Marshal(m)
	_ = json.Unmarshal(raw, &cp)
	cp = sanitizeInternal(cp).(map[string]any)
	out, _ := json.Marshal(cp)
	return out
}
