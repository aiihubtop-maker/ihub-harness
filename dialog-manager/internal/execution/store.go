// Package execution DialogManager 运行态存储：执行记录与截止时间、终态优先级与幂等、
// 后台并发控制、前端业务事件认领与幂等收结果。
// 唯一状态归 DialogManager（AGENTS.md），这里只做本进程状态机，不持有执行层 checkpoint。
package execution

import (
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"time"

	"ihub-agents/dialog-manager/internal/persist"
)

const (
	TerminalCanceled = "canceled"
	TerminalTimeout  = "timeout"
	TerminalComplete = "complete"
)

var (
	ErrNotFound   = errors.New("event not found")
	ErrForbidden  = errors.New("event forbidden")
	ErrNotPending = errors.New("event already claimed or handled")
)

// Event 前端可交互业务事件（由执行层最终包携带，DM 落库后开放）。
type Event struct {
	EventID     string
	RunID       string
	SessionID   string
	UserID      string
	Type        string
	Blocking    bool
	Payload     map[string]any
	Status      string // pending | processing | succeeded | failed | canceled | expired
	Result      map[string]any
	ClaimedBy   string
	RequestedBy string `json:"requested_by,omitempty"`
	ApprovedBy  string `json:"approved_by,omitempty"`
	OperationID string `json:"operation_id,omitempty"`
	// Desktop v2 事件与调用记录关联字段（v1 保持为空）。
	ToolCallID     string `json:"tool_call_id,omitempty"`
	Revision       string `json:"revision,omitempty"`
	ManifestDigest string `json:"manifest_digest,omitempty"`
	Risk           string `json:"risk,omitempty"`
	Execution      string `json:"execution,omitempty"`
	ToolName       string `json:"tool_name,omitempty"`
	RootRunID      string `json:"root_run_id,omitempty"`
	MessageID      string `json:"message_id,omitempty"`
	ClaimedAt      time.Time
	CompletedAt    time.Time
	Resumed        bool
	// ResumePending 与结果在同一行原子落库；容量不足时保留，恢复成功后清除。
	ResumePending bool
	CreatedAt     time.Time
	UpdatedAt     time.Time
}

// RunRecord 一次执行（含恢复执行的新 run_id）的持久化记录。
type RunRecord struct {
	RunID        string
	ParentRunID  string
	SessionID    string
	UserID       string
	MessageID    string
	Input        string
	DecisionJSON []byte
	ResponseMode string
	Target       string
	Background   bool
	Status       string
	FinalStatus  string
	Terminal     bool
	TerminalKind string
	Deadline     time.Time
	Result       map[string]any
	CreatedAt    time.Time
	UpdatedAt    time.Time

	CardConfirmed  bool
	CardRequired   bool
	Canceled       bool
	MessageWritten bool
	NotifySent     bool
	ResumedOnce    bool
	BGReleased     bool
}

// ApplyOutcome 一次终态应用结果。
type ApplyOutcome struct {
	Record          RunRecord
	Applied         bool // 是否为本记录首次/更高优先级终态
	FirstTerminal   bool // 是否首次终态（决定是否沉淀）
	NeedCardConfirm bool
	Upgraded        bool
	Err             error // 持久化失败（非业务终态冲突），失败时 Applied=false
}

// ApplyResult 优先级：取消 > 超时 > 完成；重复/低优先级终态不重复生效。
func priority(kind string) int {
	switch kind {
	case TerminalCanceled:
		return 3
	case TerminalTimeout:
		return 2
	default:
		return 1
	}
}

// NormalizeTerminalKind 将执行层最终 status 归入三类终态。
func NormalizeTerminalKind(status string) string {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "canceled", "cancelled":
		return TerminalCanceled
	case "timeout", "timed_out", "deadline_exceeded":
		return TerminalTimeout
	default:
		return TerminalComplete
	}
}

// NeedsCardConfirm 终态是否携带可操作结果（审批卡片/追问表单/前端业务事件）。
func NeedsCardConfirm(status string, payload map[string]any) bool {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "needs_approval", "needs_clarification", "needs_confirmation", "needs_client_execution":
		return true
	}
	if payload == nil {
		return false
	}
	if v, ok := payload["approval"]; ok && v != nil {
		return true
	}
	if v, ok := payload["clarification"]; ok && v != nil {
		return true
	}
	if v, ok := payload["interactive_events"]; ok && v != nil {
		if arr, ok := v.([]any); ok && len(arr) > 0 {
			return true
		}
		if m, ok := v.(map[string]any); ok && len(m) > 0 {
			return true
		}
	}
	return false
}

type Store struct {
	mu            sync.Mutex
	runs          map[string]*RunRecord
	order         []string
	maxBackground int
	activeBg      int
	events        map[string]*Event
	eventOrder    []string
	byMessage     map[string]string // message_id -> run_id
	bySession     map[string][]string
	repo          *persist.RelationalPG
	releaseHook   func()
}

// SetReleaseHook 在后台并发额度实际释放后回调（锁外执行），用于补发待恢复任务。
func (s *Store) SetReleaseHook(fn func()) {
	s.mu.Lock()
	s.releaseHook = fn
	s.mu.Unlock()
}

// SetRelationalRepo 绑定正规 PG 关系表行级持久化后端（runs + interactive_events）。
func (s *Store) SetRelationalRepo(r *persist.RelationalPG) {
	s.mu.Lock()
	s.repo = r
	s.mu.Unlock()
}

// LoadFromRepo 从正规关系表预热执行记录与交互事件。
func (s *Store) LoadFromRepo() error {
	s.mu.Lock()
	r := s.repo
	s.mu.Unlock()
	if r == nil {
		return nil
	}
	runRows, err := r.LoadRuns()
	if err != nil {
		return err
	}
	evRows, err := r.LoadEvents()
	if err != nil {
		return err
	}

	runs := make(map[string]*RunRecord, len(runRows))
	order := make([]string, 0, len(runRows))
	byMessage := map[string]string{}
	bySession := map[string][]string{}
	activeBg := 0
	for _, rr := range runRows {
		var rec RunRecord
		if len(rr.Payload) == 0 || json.Unmarshal(rr.Payload, &rec) != nil || rec.RunID == "" {
			continue
		}
		runs[rec.RunID] = &rec
		order = append(order, rec.RunID)
		if rec.MessageID != "" {
			byMessage[rec.MessageID] = rec.RunID
		}
		if rec.SessionID != "" {
			bySession[rec.SessionID] = append(bySession[rec.SessionID], rec.RunID)
		}
		if rec.Background && !rec.BGReleased && !rec.Terminal {
			activeBg++
		}
	}

	events := make(map[string]*Event, len(evRows))
	eventOrder := make([]string, 0, len(evRows))
	for _, er := range evRows {
		var ev Event
		if len(er.Payload) == 0 || json.Unmarshal(er.Payload, &ev) != nil || ev.EventID == "" {
			continue
		}
		events[ev.EventID] = &ev
		eventOrder = append(eventOrder, ev.EventID)
	}

	s.mu.Lock()
	s.runs = runs
	s.order = order
	s.byMessage = byMessage
	s.bySession = bySession
	s.activeBg = activeBg
	s.events = events
	s.eventOrder = eventOrder
	s.mu.Unlock()
	return nil
}

func (s *Store) saveRunRowLocked(r *RunRecord) error {
	if s.repo == nil || r == nil || r.RunID == "" {
		return nil
	}
	payload, _ := json.Marshal(r)
	var deadline *time.Time
	if !r.Deadline.IsZero() {
		t := r.Deadline
		deadline = &t
	}
	return s.repo.UpsertRun(
		r.RunID, r.SessionID, r.MessageID, r.UserID,
		r.Status, r.Terminal, r.Canceled, r.Background, deadline, payload,
	)
}

func (s *Store) saveEventRowLocked(ev *Event) error {
	if s.repo == nil || ev == nil || ev.EventID == "" {
		return nil
	}
	payload, _ := json.Marshal(ev)
	return s.repo.UpsertEvent(ev.EventID, ev.RunID, ev.SessionID, ev.Status, ev.Blocking, payload)
}

// applyLocked 在持锁状态下执行变更并由调用方精确写单行。
func (s *Store) applyLocked(mutate func() error) error {
	return mutate()
}

func New(maxBackground int) *Store {
	if maxBackground <= 0 {
		maxBackground = 4
	}
	return &Store{
		runs: map[string]*RunRecord{}, maxBackground: maxBackground,
		events:    map[string]*Event{},
		byMessage: map[string]string{}, bySession: map[string][]string{},
	}
}

// Register 异步返回前持久化执行记录及截止时间。
// 同 RunID 重复登记（例如 run.finished 重投/并发到达）幂等返回已有记录，
// 不覆盖已落库状态，也不重复写入顺序与会话索引。
func (s *Store) Register(r *RunRecord) RunRecord {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out RunRecord
	_ = s.applyLocked(func() error {
		out = RunRecord{}
		if existing, ok := s.runs[r.RunID]; ok {
			out = *existing
			return nil
		}
		out = s.insertLocked(r, time.Now())
		return s.saveRunRowLocked(s.runs[r.RunID])
	})
	return out
}

// insertLocked 写入新执行记录并维护索引，调用方须持有 s.mu。
func (s *Store) insertLocked(r *RunRecord, now time.Time) RunRecord {
	if r.CreatedAt.IsZero() {
		r.CreatedAt = now
	}
	r.UpdatedAt = now
	if r.Status == "" {
		r.Status = "running"
	}
	if r.Deadline.IsZero() {
		r.Deadline = now.Add(60 * time.Second)
	}
	cp := *r
	s.runs[r.RunID] = &cp
	s.order = append(s.order, r.RunID)
	if r.MessageID != "" {
		s.byMessage[r.MessageID] = r.RunID
	}
	if r.SessionID != "" {
		s.bySession[r.SessionID] = append(s.bySession[r.SessionID], r.RunID)
	}
	return cp
}

func (s *Store) Get(runID string) (RunRecord, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.runs[runID]
	if !ok {
		return RunRecord{}, false
	}
	cp := *r
	return cp, true
}

// Update 更新执行记录可变字段。
func (s *Store) Update(runID string, fn func(r *RunRecord)) (RunRecord, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var (
		out RunRecord
		ok  bool
	)
	perr := s.applyLocked(func() error {
		out = RunRecord{}
		ok = false
		r, exists := s.runs[runID]
		if !exists {
			return nil
		}
		fn(r)
		r.UpdatedAt = time.Now()
		out = *r
		ok = true
		return s.saveRunRowLocked(r)
	})
	if perr != nil {
		return RunRecord{}, false
	}
	return out, ok
}

// AcquireBackground 申请后台并发额度，超限返回 false（不锁前台会话）。
func (s *Store) AcquireBackground() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	acquired := false
	perr := s.applyLocked(func() error {
		acquired = false
		if s.activeBg >= s.maxBackground {
			return nil
		}
		s.activeBg++
		acquired = true
		return nil
	})
	return perr == nil && acquired
}

// ReleaseBackgroundOnce 释放该后台轮次的并发额度；每轮次只释放一次。
func (s *Store) ReleaseBackgroundOnce(runID string) bool {
	s.mu.Lock()
	released := false
	perr := s.applyLocked(func() error {
		released = false
		r, ok := s.runs[runID]
		if !ok || r.BGReleased {
			return nil
		}
		r.BGReleased = true
		if s.activeBg > 0 {
			s.activeBg--
		}
		released = true
		return s.saveRunRowLocked(r)
	})
	hook := s.releaseHook
	s.mu.Unlock()
	if perr == nil && released && hook != nil {
		hook()
	}
	return perr == nil && released
}

// CancelForeground 新前台消息抢占：取消同会话所有在途前台轮次，后台任务不受影响。
func (s *Store) CancelForeground(sessionID string) []RunRecord {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []RunRecord
	perr := s.applyLocked(func() error {
		out = nil
		for _, id := range s.bySession[sessionID] {
			r, ok := s.runs[id]
			if !ok || r.Background || r.Terminal {
				continue
			}
			r.Canceled = true
			r.Terminal = true
			r.TerminalKind = TerminalCanceled
			r.FinalStatus = "canceled"
			r.Status = "canceled"
			r.UpdatedAt = time.Now()
			if err := s.saveRunRowLocked(r); err != nil {
				return err
			}
			out = append(out, *r)
		}
		return nil
	})
	if perr != nil {
		return nil
	}
	return out
}

// CancelRun 取消指定 run：仅未终态时生效，取消优先级最高。
func (s *Store) CancelRun(runID string) (RunRecord, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out RunRecord
	canceled := false
	perr := s.applyLocked(func() error {
		out = RunRecord{}
		canceled = false
		r, ok := s.runs[runID]
		if !ok || r.Terminal {
			return nil
		}
		r.Canceled = true
		r.Terminal = true
		r.TerminalKind = TerminalCanceled
		r.FinalStatus = "canceled"
		r.Status = "canceled"
		r.UpdatedAt = time.Now()
		out = *r
		canceled = true
		return s.saveRunRowLocked(r)
	})
	if perr != nil || !canceled {
		return RunRecord{}, false
	}
	return out, true
}

// ExpireDue 失联超时收尾：超过截止时间且未终态的轮次置为超时，绝不重新派发。
func (s *Store) ExpireDue(now time.Time) []RunRecord {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []RunRecord
	perr := s.applyLocked(func() error {
		out = nil
		for _, id := range s.order {
			r, ok := s.runs[id]
			if !ok || r.Terminal || r.Deadline.IsZero() || !now.After(r.Deadline) {
				continue
			}
			if r.Canceled {
				continue
			}
			r.Terminal = true
			r.TerminalKind = TerminalTimeout
			r.FinalStatus = "timeout"
			r.Status = "timeout"
			r.UpdatedAt = now
			if err := s.saveRunRowLocked(r); err != nil {
				return err
			}
			out = append(out, *r)
		}
		return nil
	})
	if perr != nil {
		return nil
	}
	return out
}

// ExpireOne 仅对指定 run 做超时终态判定（Redis 延迟队列到点消费）。
func (s *Store) ExpireOne(runID string, now time.Time) (RunRecord, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out RunRecord
	expired := false
	perr := s.applyLocked(func() error {
		out = RunRecord{}
		expired = false
		r, ok := s.runs[runID]
		if !ok || r.Terminal || r.Canceled || r.Deadline.IsZero() || !now.After(r.Deadline) {
			return nil
		}
		r.Terminal = true
		r.TerminalKind = TerminalTimeout
		r.FinalStatus = "timeout"
		r.Status = "timeout"
		r.UpdatedAt = now
		out = *r
		expired = true
		return s.saveRunRowLocked(r)
	})
	if perr != nil || !expired {
		return RunRecord{}, false
	}
	return out, true
}

// Runs 返回全部执行记录副本（启动时恢复截止队列）。
func (s *Store) Runs() []RunRecord {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]RunRecord, 0, len(s.runs))
	for _, id := range s.order {
		if r, ok := s.runs[id]; ok {
			out = append(out, *r)
		}
	}
	return out
}

// ApplyFinal 应用终态（来自同步执行结果或 run.finished 最终包）：
// 取消优先于超时，超时优先于完成；重复/低优先级终态不重复生效。
func (s *Store) ApplyFinal(runID, finalStatus string, payload map[string]any, now time.Time) ApplyOutcome {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out ApplyOutcome
	perr := s.applyLocked(func() error {
		out = ApplyOutcome{}
		status := finalStatus
		r, ok := s.runs[runID]
		if !ok {
			r = &RunRecord{RunID: runID, CreatedAt: now, Deadline: now.Add(60 * time.Second)}
			s.runs[runID] = r
			s.order = append(s.order, runID)
		}
		kind := NormalizeTerminalKind(status)
		// 失联超时未到或已过：若调用方带来 canceled 仍可覆盖。
		if r.Terminal && priority(kind) <= priority(r.TerminalKind) {
			out = ApplyOutcome{Record: *r, Applied: false}
			return nil
		}
		// 已过截止时间但未收到明确终态，按超时处理且不重派。
		if !r.Terminal && !r.Deadline.IsZero() && now.After(r.Deadline) && kind != TerminalCanceled {
			kind = TerminalTimeout
			status = "timeout"
		}
		first := !r.Terminal
		upgraded := r.Terminal && priority(kind) > priority(r.TerminalKind)
		r.Terminal = true
		r.TerminalKind = kind
		r.FinalStatus = status
		r.Status = status
		if kind == TerminalCanceled {
			r.Canceled = true
		}
		if payload != nil {
			// 复制顶层 map：调用方在终态应用后仍可能补充字段（如 approval/clarification），
			// 不能与落库快照共享可变 map，否则并发读/序列化会与外部写竞争。
			r.Result = cloneMap(payload)
		}
		r.CardRequired = NeedsCardConfirm(status, payload)
		r.UpdatedAt = now
		out = ApplyOutcome{Record: *r, Applied: true, FirstTerminal: first, Upgraded: upgraded}
		if r.CardRequired && !r.CardConfirmed {
			out.NeedCardConfirm = true
		}
		return s.saveRunRowLocked(r)
	})
	if perr != nil {
		return ApplyOutcome{Err: perr}
	}
	return out
}

// ConfirmCard 事务提交后发出落库确认；每轮次只确认一次。
func (s *Store) ConfirmCard(runID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	confirmed := false
	perr := s.applyLocked(func() error {
		confirmed = false
		r, ok := s.runs[runID]
		if !ok || r.CardConfirmed || !r.CardRequired {
			return nil
		}
		r.CardConfirmed = true
		r.UpdatedAt = time.Now()
		confirmed = true
		return s.saveRunRowLocked(r)
	})
	return perr == nil && confirmed
}

// RegisterEvents 从最终包 interactive_events 注册前端业务事件（默认 pending）。
func (s *Store) RegisterEvents(runID string, rec RunRecord, raw any) {
	var list []map[string]any
	switch v := raw.(type) {
	case []any:
		for _, item := range v {
			if m, ok := item.(map[string]any); ok {
				list = append(list, m)
			}
		}
	case []map[string]any:
		list = v
	case map[string]any:
		list = []map[string]any{v}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_ = s.applyLocked(func() error {
		for _, m := range list {
			id, _ := m["event_id"].(string)
			if id == "" {
				id, _ = m["id"].(string)
			}
			if id == "" {
				continue
			}
			blocking, _ := m["blocking"].(bool)
			typ, _ := m["type"].(string)
			now := time.Now()
			ev := &Event{
				EventID: id, RunID: runID, SessionID: rec.SessionID,
				UserID: rec.UserID, Type: typ, Blocking: blocking,
				Payload: m, Status: "pending", CreatedAt: now, UpdatedAt: now,
				ToolCallID:     strField(m, "tool_call_id"),
				Revision:       strField(m, "revision"),
				ManifestDigest: strField(m, "manifest_digest"),
				Risk:           strField(m, "risk"),
				Execution:      strField(m, "execution"),
				ToolName:       strField(m, "name"),
				RootRunID:      s.rootRunIDLocked(runID, rec),
				MessageID:      rec.MessageID,
			}
			if _, exists := s.events[id]; !exists {
				s.events[id] = ev
				s.eventOrder = append(s.eventOrder, id)
				_ = s.saveEventRowLocked(ev)
			}
		}
		return nil
	})
}

// rootRunIDLocked 沿父链定位根轮次，供本地调用记录归属根轮次；调用方须持有 s.mu。
func (s *Store) rootRunIDLocked(runID string, rec RunRecord) string {
	root := firstNonEmptyStr(rec.RunID, runID)
	parent := rec.ParentRunID
	if r, ok := s.runs[runID]; ok && r != nil {
		if root == "" {
			root = r.RunID
		}
		parent = r.ParentRunID
	}
	seen := map[string]bool{root: true}
	for parent != "" && !seen[parent] && len(seen) < 256 {
		seen[parent] = true
		root = parent
		if p, ok := s.runs[parent]; ok && p != nil {
			parent = p.ParentRunID
			continue
		}
		break
	}
	if root == "" {
		return runID
	}
	return root
}

func strField(m map[string]any, key string) string {
	v, _ := m[key].(string)
	return v
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

// EventsForRun 返回该 run 注册的前端事件（回放/历史用）。
func (s *Store) EventsForRun(runID string) []Event {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Event
	for _, id := range s.eventOrder {
		if ev := s.events[id]; ev != nil && ev.RunID == runID {
			out = append(out, *ev)
		}
	}
	return out
}

// ClaimEvent 原子认领前端业务事件：校验归属后 pending -> processing。
func (s *Store) ClaimEvent(eventID, sessionID, userID string) (Event, bool, error) {
	return s.claim(eventID, sessionID, userID, "")
}

func (s *Store) ClaimDesktop(eventID, sessionID, userID, action string) (Event, bool, error) {
	return s.claim(eventID, sessionID, userID, action)
}

func (s *Store) claim(eventID, sessionID, userID, action string) (Event, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var (
		out       Event
		already   bool
		domainErr error
	)
	perr := s.applyLocked(func() error {
		out = Event{}
		already = false
		domainErr = nil
		ev, ok := s.events[eventID]
		if !ok {
			domainErr = ErrNotFound
			return nil
		}
		if (sessionID != "" && ev.SessionID != sessionID) ||
			(userID != "" && ev.UserID != "" && ev.UserID != userID) {
			domainErr = ErrForbidden
			return nil
		}
		if ev.Status == "processing" {
			if ev.ClaimedBy == userID {
				out = *ev
				already = true
				return nil // 同用户重复认领幂等
			}
			domainErr = ErrNotPending
			return nil
		}
		if ev.Status != "pending" {
			domainErr = ErrNotPending
			return nil
		}
		next := *ev
		if ev.Payload["event_key"] == "desktop_tool" {
			if action == "" {
				domainErr = ErrForbidden
				return nil
			}
			next.RequestedBy = ev.UserID
			next.OperationID = ev.EventID
			if action == "approve" {
				next.ApprovedBy = userID
			}
		}
		next.Status = "processing"
		next.ClaimedBy = userID
		next.ClaimedAt = time.Now()
		next.UpdatedAt = next.ClaimedAt
		if s.repo != nil && action != "" {
			raw, err := json.Marshal(next)
			if err != nil {
				return err
			}
			granted, err := s.repo.ClaimPendingEvent(eventID, ev.RunID, sessionID, raw)
			if err != nil {
				return err
			}
			if !granted {
				domainErr = ErrNotPending
				return nil
			}
		} else if err := s.saveEventRowLocked(&next); err != nil {
			return err
		}
		*ev = next
		out = next
		return nil
	})
	if perr != nil {
		return Event{}, false, perr
	}
	if domainErr != nil {
		return Event{}, false, domainErr
	}
	return out, already, nil
}

// CompleteEvent 幂等收前端执行结果：同事件重复上报不重复生效；
// 阻塞事件仅在首次有效结果时返回 needResume=true（只恢复一次）。
// 结果与待恢复标记（ResumePending）在同一次行更新内原子落库。
func (s *Store) CompleteEvent(eventID, userID string, result map[string]any) (Event, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var (
		out       Event
		need      bool
		domainErr error
	)
	perr := s.applyLocked(func() error {
		out = Event{}
		need = false
		domainErr = nil
		ev, ok := s.events[eventID]
		if !ok {
			domainErr = ErrNotFound
			return nil
		}
		if ev.UserID != "" && userID != "" && ev.UserID != userID {
			domainErr = ErrForbidden
			return nil
		}
		desktop := ev.Payload["event_key"] == "desktop_tool"
		if desktop && ev.ClaimedBy == "" {
			domainErr = ErrForbidden
			return nil
		}
		now := time.Now()
		if ev.Status == "succeeded" || (desktop && (ev.Status == "failed" || ev.Status == "canceled")) {
			// v2 结果未知（failed + unknown=true）后的后续回执允许幂等更新结果，
			// 但不得重置恢复标记或触发重新执行。
			if desktop && ev.ManifestDigest != "" && ev.Status == "failed" &&
				ev.Result != nil && ev.Result["unknown"] == true && result != nil {
				next := *ev
				next.Result = cloneMap(result)
				next.Status = desktopEventStatus(next.Result)
				next.CompletedAt = now
				next.UpdatedAt = now
				// A late receipt does not consume an unscheduled resume.
				next.ResumePending = ev.ResumePending
				if err := s.saveEventRowLocked(&next); err != nil {
					return err
				}
				s.events[eventID] = &next
				out = next
				return nil
			}
			out = *ev
			return nil // 幂等收结果
		}
		if ev.Status != "processing" && ev.Status != "pending" {
			domainErr = ErrNotPending
			return nil
		}
		next := *ev
		next.Status = "succeeded"
		if desktop {
			next.Status = desktopEventStatus(result)
		}
		next.Result = cloneMap(result)
		next.CompletedAt = now
		next.UpdatedAt = now
		need = next.Blocking && !next.Resumed
		if need {
			next.Resumed = true
			next.ResumePending = true
		}
		if err := s.saveEventRowLocked(&next); err != nil {
			return err
		}
		s.events[eventID] = &next
		out = next
		return nil
	})
	if perr != nil {
		return Event{}, false, perr
	}
	if domainErr != nil {
		return Event{}, false, domainErr
	}
	return out, need, nil
}

// desktopEventStatus 由桌面前端回执推导事件终态：拒绝为 canceled，失败/结果未知为 failed。
func desktopEventStatus(result map[string]any) string {
	if result == nil {
		return "failed"
	}
	if ok, _ := result["ok"].(bool); ok {
		return "succeeded"
	}
	if result["rejected"] == true {
		return "canceled"
	}
	return "failed"
}

// ClearResumePending 清除某轮次全部事件的待恢复标记（恢复调度成功或已恢复过）。
func (s *Store) ClearResumePending(runID string) {
	if runID == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_ = s.applyLocked(func() error {
		for _, id := range s.eventOrder {
			ev := s.events[id]
			if ev == nil || ev.RunID != runID || !ev.ResumePending {
				continue
			}
			next := *ev
			next.ResumePending = false
			if err := s.saveEventRowLocked(&next); err != nil {
				return err
			}
			s.events[id] = &next
		}
		return nil
	})
}

// PendingResumeEvents 返回已落库终态但仍待恢复调度的阻塞事件。
func (s *Store) PendingResumeEvents() []Event {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Event
	for _, id := range s.eventOrder {
		ev := s.events[id]
		if ev == nil || !ev.Blocking || !ev.ResumePending {
			continue
		}
		switch ev.Status {
		case "succeeded", "failed", "canceled", "expired":
			out = append(out, *ev)
		}
	}
	return out
}

func cloneMap(src map[string]any) map[string]any {
	if src == nil {
		return nil
	}
	cp := make(map[string]any, len(src))
	for k, v := range src {
		cp[k] = v
	}
	return cp
}

func (s *Store) Event(eventID string) (Event, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	ev, ok := s.events[eventID]
	if !ok {
		return Event{}, false
	}
	return *ev, true
}
