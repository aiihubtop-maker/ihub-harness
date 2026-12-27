// Package session 会话状态内存存储（首版，接口按 PG+Redis 落地设计）。
// 会话状态唯一归 DialogManager。
package session

import (
	"encoding/json"
	"errors"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"ihub-agents/dialog-manager/internal/persist"
)

var (
	ErrNotFound  = errors.New("session not found")
	ErrForbidden = errors.New("session forbidden")
)

type Feedback struct {
	Rating    string    `json:"rating"` // up | down
	Reason    string    `json:"reason,omitempty"`
	Comment   string    `json:"comment,omitempty"`
	UpdatedAt time.Time `json:"updated_at"`
}

type ToolTrace struct {
	History        []any      `json:"history,omitempty"`
	ContextHistory []any      `json:"context_history,omitempty"`
	Steps          []ToolStep `json:"steps,omitempty"`
}

type ToolStep struct {
	Parameters  []string `json:"parameters,omitempty"`
	Name        string   `json:"name"`
	Kind        string   `json:"kind"`
	Status      string   `json:"status"`
	DurationMS  int64    `json:"duration_ms"`
	ResultBytes int64    `json:"result_bytes"`
	ResultCount *int     `json:"result_count,omitempty"`
}

type Message struct {
	ToolTrace        *ToolTrace       `json:"-"`
	ID               string           `json:"id"`
	ParentMessageID  string           `json:"parent_message_id,omitempty"`
	ReplyToMessageID string           `json:"reply_to_message_id,omitempty"`
	RunID            string           `json:"run_id,omitempty"`
	ParentRunID      string           `json:"parent_run_id,omitempty"`
	Role             string           `json:"role"`           // user | assistant | system
	Kind             string           `json:"kind,omitempty"` // compact_summary 等特殊标记
	Content          string           `json:"content"`
	RequestID        string           `json:"request_id"`
	Feedback         *Feedback        `json:"feedback,omitempty"`
	ChangeRecords    []map[string]any `json:"change_records,omitempty"`
	Interactive      []map[string]any `json:"interactive_events,omitempty"`
	Approval         map[string]any   `json:"approval,omitempty"`
	ApprovalID       string           `json:"approval_id,omitempty"`
	ApprovalState    string           `json:"approval_state,omitempty"`
	Clarification    map[string]any   `json:"clarification,omitempty"`
	Usage            map[string]any   `json:"usage,omitempty"`
	CreatedAt        time.Time        `json:"created_at"`
}

// PendingState 挂起待续的决策：缺槽反问（clarification）或
// 置信度复述确认（confirmation）。DecisionJSON 为 Planner RouteDecision 原样保存，
// 避免 session 包依赖 handler 的决策类型；向后兼容，旧会话无此字段即无挂起。
type PendingState struct {
	AskID        string // ask_<uuid>，供 select_option / submit_form 精确对齐
	Kind         string // clarification | confirmation
	Input        string // 原始用户输入
	MessageID    string // 原提问消息 ID（reply_to 因果指针）
	RunID        string
	DecisionJSON []byte
	CreatedAt    time.Time
}

type Session struct {
	ID          string
	UserID      string
	Messages    []Message
	Pending     *PendingState
	Idempotency map[string]map[string]any
	UpdatedAt   time.Time
}

type Store struct {
	mu       sync.RWMutex
	sessions map[string]*Session
	ttl      time.Duration
	repo     *persist.RelationalPG
}

// SetRelationalRepo 绑定正规 PG 关系表行级持久化后端（sessions + messages）。
func (s *Store) SetRelationalRepo(r *persist.RelationalPG) {
	s.mu.Lock()
	s.repo = r
	s.mu.Unlock()
}

// LoadFromRepo 从正规关系表预热 TTL 内的活跃会话与消息。
func (s *Store) LoadFromRepo() error {
	s.mu.Lock()
	r := s.repo
	ttl := s.ttl
	s.mu.Unlock()
	if r == nil {
		return nil
	}
	rows, err := r.LoadSessions(ttl)
	if err != nil {
		return err
	}
	loaded := make(map[string]*Session, len(rows))
	for _, sr := range rows {
		sess := &Session{
			ID:        sr.ID,
			UserID:    sr.UserID,
			UpdatedAt: sr.UpdatedAt,
		}
		if len(sr.PendingJSON) > 0 {
			var p PendingState
			if json.Unmarshal(sr.PendingJSON, &p) == nil {
				sess.Pending = &p
			}
		}
		if len(sr.IdempotencyJSON) > 0 {
			var idemp map[string]map[string]any
			if json.Unmarshal(sr.IdempotencyJSON, &idemp) == nil {
				sess.Idempotency = idemp
			}
		}
		for _, mr := range sr.Messages {
			m := Message{
				ID:               mr.MessageID,
				ParentMessageID:  mr.ParentMessageID,
				ReplyToMessageID: mr.ReplyToMessageID,
				RunID:            mr.RunID,
				ParentRunID:      mr.ParentRunID,
				Role:             mr.Role,
				Content:          mr.Content,
				RequestID:        mr.RequestID,
				ApprovalID:       mr.ApprovalID,
				ApprovalState:    mr.ApprovalState,
				CreatedAt:        mr.CreatedAt,
			}
			if len(mr.FeedbackJSON) > 0 {
				var fb Feedback
				if json.Unmarshal(mr.FeedbackJSON, &fb) == nil {
					m.Feedback = &fb
				}
			}
			if len(mr.ChangeRecordsJSON) > 0 {
				_ = json.Unmarshal(mr.ChangeRecordsJSON, &m.ChangeRecords)
			}
			if len(mr.InteractiveJSON) > 0 {
				_ = json.Unmarshal(mr.InteractiveJSON, &m.Interactive)
			}
			if len(mr.ApprovalJSON) > 0 {
				_ = json.Unmarshal(mr.ApprovalJSON, &m.Approval)
			}
			if len(mr.ClarificationJSON) > 0 {
				_ = json.Unmarshal(mr.ClarificationJSON, &m.Clarification)
			}
			if len(mr.ToolTraceJSON) > 0 {
				if err := json.Unmarshal(mr.ToolTraceJSON, &m.ToolTrace); err != nil {
					return err
				}
			}
			if len(mr.UsageJSON) > 0 {
				_ = json.Unmarshal(mr.UsageJSON, &m.Usage)
			}
			sess.Messages = append(sess.Messages, m)
		}
		loaded[sess.ID] = sess
	}
	s.mu.Lock()
	s.sessions = loaded
	s.mu.Unlock()
	return nil
}

func (s *Store) saveSessionRowLocked(sess *Session) {
	if s.repo == nil || sess == nil {
		return
	}
	var pendingJSON, idempJSON []byte
	if sess.Pending != nil {
		pendingJSON, _ = json.Marshal(sess.Pending)
	}
	if len(sess.Idempotency) > 0 {
		idempJSON, _ = json.Marshal(sess.Idempotency)
	}
	_ = s.repo.UpsertSession(persist.SessionRow{
		ID:              sess.ID,
		UserID:          sess.UserID,
		PendingJSON:     pendingJSON,
		IdempotencyJSON: idempJSON,
		UpdatedAt:       sess.UpdatedAt,
	})
}

func (s *Store) saveMessageRowLocked(sessID string, m Message) {
	if s.repo == nil || sessID == "" || m.ID == "" {
		return
	}
	var fb, changes, interactive, approval, clar []byte
	if m.Feedback != nil {
		fb, _ = json.Marshal(m.Feedback)
	}
	if len(m.ChangeRecords) > 0 {
		changes, _ = json.Marshal(m.ChangeRecords)
	}
	if len(m.Interactive) > 0 {
		interactive, _ = json.Marshal(m.Interactive)
	}
	if len(m.Approval) > 0 {
		approval, _ = json.Marshal(m.Approval)
	}
	if len(m.Clarification) > 0 {
		clar, _ = json.Marshal(m.Clarification)
	}
	var trace []byte
	if m.ToolTrace != nil {
		trace, _ = json.Marshal(m.ToolTrace)
	}
	var usage []byte
	if len(m.Usage) > 0 {
		usage, _ = json.Marshal(m.Usage)
	}
	_ = s.repo.UpsertMessage(persist.MessageRow{
		MessageID:         m.ID,
		SessionID:         sessID,
		Role:              m.Role,
		Content:           m.Content,
		RequestID:         m.RequestID,
		ParentMessageID:   m.ParentMessageID,
		ReplyToMessageID:  m.ReplyToMessageID,
		RunID:             m.RunID,
		ParentRunID:       m.ParentRunID,
		FeedbackJSON:      fb,
		ChangeRecordsJSON: changes,
		InteractiveJSON:   interactive,
		ApprovalJSON:      approval,
		ApprovalID:        m.ApprovalID,
		ApprovalState:     m.ApprovalState,
		ClarificationJSON: clar,
		UsageJSON:         usage,
		ToolTraceJSON:     trace,
		CreatedAt:         m.CreatedAt,
	})
}

// applyLocked 在持锁状态下执行变更并由调用方精确写单行。
func (s *Store) applyLocked(mutate func() error) error {
	return mutate()
}

func New(ttlMinutes int) *Store {
	if ttlMinutes <= 0 {
		ttlMinutes = 1440
	}
	return &Store{sessions: map[string]*Session{}, ttl: time.Duration(ttlMinutes) * time.Minute}
}

func NewID() string {
	v7, err := uuid.NewV7()
	if err != nil {
		return uuid.NewString()
	}
	return v7.String()
}

// GetOrCreate 按 session_id 恢复会话；为空或已过期则新建。
// 身份不一致（跨用户）时不复用旧会话，防串话。
func (s *Store) GetOrCreate(id, userID string) *Session {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out *Session
	// 预先生成新会话 ID，冲突重放时保持同一 ID。
	generatedID := ""
	_ = s.applyLocked(func() error {
		out = nil
		if id != "" {
			if sess, ok := s.sessions[id]; ok &&
				time.Since(sess.UpdatedAt) < s.ttl &&
				sess.UserID == userID {
				out = sess
				return nil
			}
		}
		if generatedID == "" {
			generatedID = NewID()
		}
		sess := &Session{
			ID: generatedID, UserID: userID,
			UpdatedAt: time.Now(),
		}
		s.sessions[sess.ID] = sess
		out = sess
		s.saveSessionRowLocked(sess)
		return nil
	})
	if out == nil {
		return nil
	}
	// 返回副本，避免调用方在锁外持有并读取 store 内的可变 Session 指针。
	cp := *out
	return &cp
}

// Find 按 ID 查找未过期会话（不校验用户，供角色代批等跨用户动作解析目标会话）。
func (s *Store) Find(id string) (*Session, bool) {
	if id == "" {
		return nil, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sess, ok := s.sessions[id]
	if !ok || time.Since(sess.UpdatedAt) >= s.ttl {
		return nil, false
	}
	cp := *sess
	return &cp, true
}

func (s *Store) Append(id string, msg Message) Message {
	s.mu.Lock()
	defer s.mu.Unlock()
	_ = s.applyLocked(func() error {
		if msg.ID == "" {
			msg.ID = "msg_" + NewID()
		}
		if msg.CreatedAt.IsZero() {
			msg.CreatedAt = time.Now()
		}
		if sess, ok := s.sessions[id]; ok {
			sess.Messages = append(sess.Messages, msg)
			sess.UpdatedAt = time.Now()
			s.saveSessionRowLocked(sess)
			s.saveMessageRowLocked(id, msg)
		}
		return nil
	})
	return msg
}

// SetPending 挂起待续决策（覆盖旧挂起）。
func (s *Store) SetPending(id string, p *PendingState) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	_ = s.applyLocked(func() error {
		if p.AskID == "" {
			p.AskID = "ask_" + NewID()
		}
		if sess, ok := s.sessions[id]; ok {
			p.CreatedAt = time.Now()
			sess.Pending = p
			sess.UpdatedAt = time.Now()
			s.saveSessionRowLocked(sess)
		}
		return nil
	})
	return p.AskID
}

// Pending 返回挂起决策副本，无挂起返回 nil。
func (s *Store) Pending(id string) *PendingState {
	s.mu.Lock()
	defer s.mu.Unlock()
	sess, ok := s.sessions[id]
	if !ok || sess.Pending == nil {
		return nil
	}
	cp := *sess.Pending
	return &cp
}

// ClearPending 清除挂起决策。
func (s *Store) ClearPending(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	_ = s.applyLocked(func() error {
		if sess, ok := s.sessions[id]; ok {
			sess.Pending = nil
			sess.UpdatedAt = time.Now()
			s.saveSessionRowLocked(sess)
		}
		return nil
	})
}

// History 返回会话上下文消息：未超过上限 window 时全量保留；
// 超过上限后按 step = window/4 块级对齐淘汰最老前缀（避免每轮顶掉 1 条导致前缀缓存全部失效）。
func (s *Store) History(id string, window int) []Message {
	s.mu.Lock()
	defer s.mu.Unlock()
	sess, ok := s.sessions[id]
	if !ok {
		return nil
	}
	msgs := sess.Messages
	if window > 0 && len(msgs) > window {
		step := window / 4
		if step < 1 {
			step = 1
		}
		excess := len(msgs) - window
		drop := ((excess + step - 1) / step) * step
		if drop > len(msgs)-1 {
			drop = len(msgs) - window
		}
		msgs = msgs[drop:]
	}
	out := make([]Message, len(msgs))
	copy(out, msgs)
	return out
}

// HistoryFromLastCompact 返回给模型使用的上下文窗口：
// 若存在 compact_summary 摘要锚点，只返回 [最后一条摘要] + [摘要之后的全部消息]；否则返回全量。
func (s *Store) HistoryFromLastCompact(id string) []Message {
	s.mu.Lock()
	defer s.mu.Unlock()
	sess, ok := s.sessions[id]
	if !ok || len(sess.Messages) == 0 {
		return nil
	}
	msgs := sess.Messages
	start := 0
	for i := len(msgs) - 1; i >= 0; i-- {
		if msgs[i].Kind == "compact_summary" {
			start = i
			break
		}
	}
	out := make([]Message, len(msgs)-start)
	copy(out, msgs[start:])
	return out
}

// MessagesPage 返回供前端展示的历史消息分页视图（绝不隐藏压缩前的原始记录）。
// 默认 limit=100；传 beforeID 时返回该消息之前的最近 limit 条记录。
func (s *Store) MessagesPage(id string, limit int, beforeID string) (msgs []Message, hasMore bool, nextBeforeID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sess, ok := s.sessions[id]
	if !ok || len(sess.Messages) == 0 {
		return nil, false, ""
	}
	end := len(sess.Messages)
	if beforeID != "" {
		found := false
		for i := range sess.Messages {
			if sess.Messages[i].ID == beforeID {
				end = i
				found = true
				break
			}
		}
		if !found {
			return nil, false, ""
		}
	}
	if limit <= 0 {
		limit = 100
	}
	start := end - limit
	if start < 0 {
		start = 0
	}
	out := make([]Message, end-start)
	copy(out, sess.Messages[start:end])
	if start > 0 && len(out) > 0 {
		return out, true, out[0].ID
	}
	return out, false, ""
}

// RecordFeedback 在指定消息上记录点赞/点踩反馈。
func (s *Store) RecordFeedback(sessID, msgID, rating, reason, comment string) (Message, bool) {
	msg, err := s.SetFeedback(sessID, msgID, rating, reason, comment)
	return msg, err == nil
}

// SetFeedback publishes the new rating to readers only after the row write succeeds.
func (s *Store) SetFeedback(sessID, msgID, rating, reason, comment string) (Message, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out Message
	err := s.applyLocked(func() error {
		sess := s.sessions[sessID]
		if sess == nil {
			return ErrNotFound
		}
		for i := range sess.Messages {
			m := &sess.Messages[i]
			if m.ID != msgID || m.Role != "assistant" {
				continue
			}
			next := &Feedback{Rating: rating, Reason: reason, Comment: comment, UpdatedAt: time.Now()}
			if s.repo != nil {
				raw, err := json.Marshal(next)
				if err != nil {
					return err
				}
				if err := s.repo.UpdateFeedback(sessID, msgID, raw); err != nil {
					return err
				}
			}
			m.Feedback = next
			sess.UpdatedAt = next.UpdatedAt
			out = *m
			return nil
		}
		return ErrNotFound
	})
	return out, err
}

// FindTurnForRegenerate 查找待重生成消息对应的原始用户输入及其之前的历史窗口。
func (s *Store) FindTurnForRegenerate(sessID, msgID string, window int) (string, []Message, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sess, ok := s.sessions[sessID]
	if !ok {
		return "", nil, false
	}
	idx := -1
	for i, m := range sess.Messages {
		if m.ID == msgID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return "", nil, false
	}
	userIdx := idx
	if sess.Messages[idx].Role == "assistant" {
		userIdx = -1
		for j := idx - 1; j >= 0; j-- {
			if sess.Messages[j].Role == "user" {
				userIdx = j
				break
			}
		}
		if userIdx < 0 {
			return "", nil, false
		}
	}
	before := sess.Messages[:userIdx]
	if window > 0 && len(before) > window {
		before = before[len(before)-window:]
	}
	hist := make([]Message, len(before))
	copy(hist, before)
	return sess.Messages[userIdx].Content, hist, true
}

// FindMessage 按会话内消息 ID 查找消息副本。
func (s *Store) FindMessage(sessID, msgID string) (Message, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sess, ok := s.sessions[sessID]
	if !ok {
		return Message{}, false
	}
	for _, m := range sess.Messages {
		if m.ID == msgID {
			return m, true
		}
	}
	return Message{}, false
}

// RecordChange 在指定消息上保留变更记录（审批恢复/重新生成等不覆盖原消息）。
func (s *Store) RecordChange(sessID, msgID string, change map[string]any) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	changed := false
	_ = s.applyLocked(func() error {
		changed = false
		sess, ok := s.sessions[sessID]
		if !ok {
			return nil
		}
		for i := range sess.Messages {
			if sess.Messages[i].ID == msgID {
				sess.Messages[i].ChangeRecords = append(sess.Messages[i].ChangeRecords, change)
				sess.UpdatedAt = time.Now()
				s.saveMessageRowLocked(sessID, sess.Messages[i])
				s.saveSessionRowLocked(sess)
				changed = true
				return nil
			}
		}
		return nil
	})
	return changed
}

// UpdateMessageRun 在异步最终落库时更新消息的业务字段（run 指针、交互事件、变更记录）。
func (s *Store) UpdateMessageRun(sessID, msgID string, fn func(m *Message)) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	changed := false
	_ = s.applyLocked(func() error {
		changed = false
		sess, ok := s.sessions[sessID]
		if !ok {
			return nil
		}
		for i := range sess.Messages {
			if sess.Messages[i].ID == msgID {
				fn(&sess.Messages[i])
				sess.UpdatedAt = time.Now()
				s.saveMessageRowLocked(sessID, sess.Messages[i])
				s.saveSessionRowLocked(sess)
				changed = true
				return nil
			}
		}
		return nil
	})
	return changed
}

// List 返回归属校验匹配的会话副本（仅本人），按最近活跃时间倒序排列。
func (s *Store) List(userID string) []*Session {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []*Session{}
	for _, sess := range s.sessions {
		if time.Since(sess.UpdatedAt) >= s.ttl {
			continue
		}
		if sess.UserID != userID {
			continue
		}
		cp := *sess
		cp.Messages = append([]Message{}, sess.Messages...)
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].UpdatedAt.Equal(out[j].UpdatedAt) {
			return out[i].UpdatedAt.After(out[j].UpdatedAt)
		}
		return out[i].ID > out[j].ID
	})
	return out
}

// Delete 删除归属校验匹配的会话（仅本人）。
func (s *Store) Delete(id, userID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	found := false
	err := s.applyLocked(func() error {
		found = false
		sess, ok := s.sessions[id]
		if !ok {
			return nil
		}
		found = true
		if sess.UserID != userID {
			return ErrForbidden
		}
		delete(s.sessions, id)
		if s.repo != nil {
			_ = s.repo.DeleteSession(id)
		}
		return nil
	})
	if err != nil {
		return err
	}
	if !found {
		return ErrNotFound
	}
	return nil
}

func (s *Store) GetIdempotent(sessID, key string) (map[string]any, bool) {
	if key == "" {
		return nil, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sess, ok := s.sessions[sessID]
	if !ok || sess.Idempotency == nil {
		return nil, false
	}
	val, exists := sess.Idempotency[key]
	if !exists {
		return nil, false
	}
	cp := make(map[string]any, len(val))
	for k, v := range val {
		cp[k] = v
	}
	return cp, true
}

func (s *Store) SaveIdempotent(sessID, key string, data map[string]any) {
	if key == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_ = s.applyLocked(func() error {
		sess, ok := s.sessions[sessID]
		if !ok {
			return nil
		}
		if sess.Idempotency == nil {
			sess.Idempotency = map[string]map[string]any{}
		}
		cp := make(map[string]any, len(data))
		for k, v := range data {
			cp[k] = v
		}
		sess.Idempotency[key] = cp
		s.saveSessionRowLocked(sess)
		return nil
	})
}
