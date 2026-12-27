package buffer

import (
	"encoding/json"
	"log/slog"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

const (
	DefaultMaxEventsPerRun       = 10000
	DefaultReplayTTL             = 30 * time.Minute
	DefaultPendingConfirmTimeout = 30 * time.Second
	DefaultSubscriberQueueSize   = 256
)

// Event 两级流式包信封（shared/README.md）：会话流保留生成端 (run_id, seq) 原序号，
// 用户通知流分配单调递增用户序号；公开包不携带内部 state_context。
type Event struct {
	EventID     string          `json:"event_id"`
	RequestID   string          `json:"request_id,omitempty"`
	RunID       string          `json:"run_id,omitempty"`
	ParentRunID string          `json:"parent_run_id,omitempty"`
	MessageID   string          `json:"message_id,omitempty"`
	SessionID   string          `json:"session_id"`
	UserID      string          `json:"user_id,omitempty"`
	Phase       string          `json:"phase,omitempty"`
	Type        string          `json:"type"`
	Seq         int64           `json:"seq"`
	Payload     json.RawMessage `json:"payload,omitempty"`
	TS          int64           `json:"ts"`
	Persisted   bool            `json:"persisted,omitempty"`
}

// ReplayGap 表示重连请求的连续原包已出现缺口或已过期。
type ReplayGap struct {
	RunID             string `json:"run_id"`
	LastSeq           int64  `json:"last_seq"`
	ExpectedSeq       int64  `json:"expected_seq"`
	FirstAvailableSeq int64  `json:"first_available_seq"`
	Reason            string `json:"reason"`
}

// SubscribeOptions 订阅与重放参数。
type SubscribeOptions struct {
	SessionID   string
	UserID      string
	RunID       string
	LastSeq     int64
	LastEventID string
	QueueSize   int
}

// Subscription 订阅句柄，包含重放帧、缺口诊断、实时流及慢消费溢出信号。
type Subscription struct {
	Replay   []Event
	Gap      *ReplayGap
	Live     <-chan Event
	Overflow <-chan struct{}
	Cancel   func()
}

// StoreOptions 缓冲存储生命周期与容量配置。
type StoreOptions struct {
	MaxEventsPerRun       int
	ReplayTTL             time.Duration
	PendingConfirmTimeout time.Duration
	SubscriberQueueSize   int
	Logger                *slog.Logger
	Now                   func() time.Time
}

func (o StoreOptions) normalized() StoreOptions {
	if o.MaxEventsPerRun <= 0 {
		o.MaxEventsPerRun = DefaultMaxEventsPerRun
	}
	if o.ReplayTTL <= 0 {
		o.ReplayTTL = DefaultReplayTTL
	}
	if o.PendingConfirmTimeout <= 0 {
		o.PendingConfirmTimeout = DefaultPendingConfirmTimeout
	}
	if o.SubscriberQueueSize <= 0 {
		o.SubscriberQueueSize = DefaultSubscriberQueueSize
	}
	if o.Logger == nil {
		o.Logger = slog.Default()
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	return o
}

// Store 重放缓冲与实时分发后端接口（支持 RedisStore 跨副本共享与 MemoryStore 内存回退）。
type Store interface {
	Kind() string
	Publish(env string, e Event, forceUser bool) Event
	Subscribe(env string, opts SubscribeOptions) Subscription
	Sweep()
	Close() error
}

type subscriber struct {
	ch       chan Event
	overflow chan struct{}
}

func (sub *subscriber) deliver(ev Event) {
	select {
	case sub.ch <- ev:
	default:
		select {
		case sub.overflow <- struct{}{}:
		default:
		}
	}
}

type bucketRecord struct {
	events    []Event
	updatedAt time.Time
	truncated bool
}

type pendingEntry struct {
	event     Event
	createdAt time.Time
	warned    bool
}

// MemoryStore 进程内缓冲后端（支持多 Hub 实例在测试中共享，或无 Redis 环境单副本回退）。
// 按 run 独立分桶防跨轮次截断，并具备 TTL 回收与未配对门控超时告警。
type MemoryStore struct {
	mu           sync.Mutex
	opts         StoreOptions
	sessionRuns  map[string][]string      // sessionKey -> 按首次出现顺序记录的 runBucketKey 列表
	buckets      map[string]*bucketRecord // runBucketKey 或 userKey -> 事件序列
	seen         map[string]time.Time     // dedupeKey -> 写入时间
	eventSeq     map[string]int64         // streamKey|eventID -> seq（供 Last-Event-ID 反查）
	userSeq      map[string]int64         // userKey -> 用户通知通道单调递增游标
	persisted    map[string]*pendingEntry // finalKey -> 先到的 persisted 确认
	pendingFinal map[string]*pendingEntry // finalKey -> 等待 persisted 的可操作 final
	subs         map[string]map[*subscriber]struct{}
	lastSweep    time.Time
}

func NewMemoryStore(capacity int) *MemoryStore {
	return NewMemoryStoreWithOptions(StoreOptions{MaxEventsPerRun: capacity})
}

func NewMemoryStoreWithOptions(opts StoreOptions) *MemoryStore {
	norm := opts.normalized()
	return &MemoryStore{
		opts:         norm,
		sessionRuns:  map[string][]string{},
		buckets:      map[string]*bucketRecord{},
		seen:         map[string]time.Time{},
		eventSeq:     map[string]int64{},
		userSeq:      map[string]int64{},
		persisted:    map[string]*pendingEntry{},
		pendingFinal: map[string]*pendingEntry{},
		subs:         map[string]map[*subscriber]struct{}{},
		lastSweep:    norm.Now(),
	}
}

func (s *MemoryStore) Kind() string { return "memory" }

func (s *MemoryStore) Close() error { return nil }

// UpdateLimits 动态更新容量、回放 TTL 与未配对告警阈值。
func (s *MemoryStore) UpdateLimits(maxPerRun int, replayTTL, pendingTimeout time.Duration, queueSize int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if maxPerRun > 0 {
		s.opts.MaxEventsPerRun = maxPerRun
	}
	if replayTTL > 0 {
		s.opts.ReplayTTL = replayTTL
	}
	if pendingTimeout > 0 {
		s.opts.PendingConfirmTimeout = pendingTimeout
	}
	if queueSize > 0 {
		s.opts.SubscriberQueueSize = queueSize
	}
}

// Hub 单实例流式集线器视图。
type Hub struct {
	env   string
	store Store
}

func New(env string, capacity int) *Hub {
	return &Hub{env: env, store: NewMemoryStore(capacity)}
}

// NewWithStore 使用指定共享存储（RedisStore 或 MemoryStore）创建 Hub。
func NewWithStore(env string, store Store) *Hub {
	if store == nil {
		store = NewMemoryStore(DefaultMaxEventsPerRun)
	}
	return &Hub{env: env, store: store}
}

func (h *Hub) Store() Store { return h.store }

func (h *Hub) Close() error {
	if h == nil || h.store == nil {
		return nil
	}
	return h.store.Close()
}

func sessionKey(env, session string) string {
	return env + "|s|" + session
}

func runBucketKey(sKey, runID string) string {
	if runID == "" {
		return sKey + "|r|_default"
	}
	return sKey + "|r|" + runID
}

func userKey(env, user string) string {
	return env + "|u|" + user
}

func finalKey(streamKey string, e Event) string {
	key := streamKey + "|" + e.RunID
	if e.MessageID != "" {
		key += "|" + e.MessageID
	}
	return key
}

// SanitizePayload 剥离公开包不应携带的内部恢复上下文。
func SanitizePayload(raw json.RawMessage) json.RawMessage {
	if len(raw) == 0 {
		return raw
	}
	var m any
	if err := json.Unmarshal(raw, &m); err != nil {
		return raw
	}
	if sanitizeAny(&m, 0) {
		out, err := json.Marshal(m)
		if err == nil {
			return out
		}
	}
	return raw
}

func sanitizeAny(v *any, depth int) bool {
	if depth > 12 || v == nil {
		return false
	}
	changed := false
	switch t := (*v).(type) {
	case map[string]any:
		private := []string{"state_context"}
		if _, ok := t["tool_history"]; ok {
			private = append(private, "tool_history", "step_outputs", "tool_output", "executed_args")
		}
		for _, banned := range private {
			if _, ok := t[banned]; ok {
				delete(t, banned)
				changed = true
			}
		}
		for k, child := range t {
			if sanitizeAny(&child, depth+1) {
				t[k] = child
				changed = true
			}
		}
	case []any:
		for i := range t {
			if sanitizeAny(&t[i], depth+1) {
				changed = true
			}
		}
	}
	return changed
}

// isOperableFinal 判定最终包是否含可操作内容（审批卡片/追问表单/前端业务事件），
// 须等 DM 事务落库并发出 persisted 确认后才开放；普通结果直推不等。
func isOperableFinal(e Event) bool {
	if e.Phase != "final" {
		return false
	}
	if e.Type == "approval" {
		return true
	}
	if len(e.Payload) == 0 {
		return false
	}
	var m map[string]any
	if err := json.Unmarshal(e.Payload, &m); err != nil {
		return false
	}
	if req, _ := m["requires_persisted"].(bool); req {
		return true
	}
	for _, k := range []string{"approval", "clarification"} {
		if v, ok := m[k]; ok && v != nil {
			return true
		}
	}
	if v, ok := m["interactive_events"]; ok {
		if arr, ok := v.([]any); ok && len(arr) > 0 {
			return true
		}
	}
	if st, _ := m["status"].(string); st == "needs_approval" || st == "needs_clarification" || st == "needs_client_execution" {
		return true
	}
	return false
}

func newID() string {
	if v7, err := uuid.NewV7(); err == nil {
		return v7.String()
	}
	return uuid.NewString()
}

// Publish 保存会话事件并按生成端原序号分发。
func (h *Hub) Publish(e Event) Event {
	return h.store.Publish(h.env, e, false)
}

// PublishUser 将事件路由到用户维度通道（stream.user.*）。
func (h *Hub) PublishUser(e Event) Event {
	return h.store.Publish(h.env, e, true)
}

// Subscribe 兼容旧签名：返回补发切片、实时通道与取消函数。
func (h *Hub) Subscribe(sessionID, userID, runID string, lastSeq int64) ([]Event, <-chan Event, func()) {
	sub := h.store.Subscribe(h.env, SubscribeOptions{
		SessionID: sessionID,
		UserID:    userID,
		RunID:     runID,
		LastSeq:   lastSeq,
	})
	return sub.Replay, sub.Live, sub.Cancel
}

// SubscribeStream 返回带缺口检测结果与慢客户端溢出信号的完整订阅句柄。
func (h *Hub) SubscribeStream(opts SubscribeOptions) Subscription {
	return h.store.Subscribe(h.env, opts)
}

func prepareEvent(e Event, now time.Time) Event {
	if e.EventID == "" {
		e.EventID = newID()
	}
	if e.TS == 0 {
		e.TS = now.UnixMilli()
	}
	e.Payload = SanitizePayload(e.Payload)
	return e
}

func buildDedupeKey(streamKey string, isUser bool, e Event) string {
	if isUser {
		if e.RunID != "" {
			return streamKey + "|urun|" + e.RunID + "|" + e.Type
		}
		return streamKey + "|uev|" + e.EventID + "|" + e.Type
	}
	return streamKey + "|" + e.RunID + "|" + strconv.FormatInt(e.Seq, 10) + "|" + e.Type
}

func (s *MemoryStore) Publish(env string, e Event, forceUser bool) Event {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.opts.Now()
	s.maybeSweepLocked(now)

	e = prepareEvent(e, now)
	isUserPrimary := (forceUser && e.UserID != "") || e.SessionID == ""
	var primaryKey string
	if isUserPrimary {
		primaryKey = userKey(env, e.UserID)
	} else {
		primaryKey = sessionKey(env, e.SessionID)
	}

	dedupe := buildDedupeKey(primaryKey, isUserPrimary, e)
	if _, exists := s.seen[dedupe]; exists {
		return e
	}
	s.seen[dedupe] = now

	emitToSession := func(sKey string, ev Event) {
		rbKey := runBucketKey(sKey, ev.RunID)
		rec, ok := s.buckets[rbKey]
		if !ok {
			rec = &bucketRecord{}
			s.buckets[rbKey] = rec
			s.sessionRuns[sKey] = append(s.sessionRuns[sKey], rbKey)
		}
		buf := append(rec.events, ev)
		if len(buf) > s.opts.MaxEventsPerRun {
			buf = buf[len(buf)-s.opts.MaxEventsPerRun:]
			if !rec.truncated {
				rec.truncated = true
				s.opts.Logger.Warn("streamer run buffer reached max_events_per_run, oldest frames evicted",
					"session_id", ev.SessionID, "run_id", ev.RunID, "max_events_per_run", s.opts.MaxEventsPerRun)
			}
		}
		rec.events = buf
		rec.updatedAt = now
		if ev.EventID != "" && ev.Seq > 0 {
			s.eventSeq[sKey+"|"+ev.EventID] = ev.Seq
		}
		for sub := range s.subs[sKey] {
			sub.deliver(ev)
		}
	}

	emitToUser := func(uKey string, ev Event) Event {
		s.userSeq[uKey]++
		ev.Seq = s.userSeq[uKey]
		rec, ok := s.buckets[uKey]
		if !ok {
			rec = &bucketRecord{}
			s.buckets[uKey] = rec
		}
		buf := append(rec.events, ev)
		if len(buf) > s.opts.MaxEventsPerRun {
			buf = buf[len(buf)-s.opts.MaxEventsPerRun:]
		}
		rec.events = buf
		rec.updatedAt = now
		if ev.EventID != "" {
			s.eventSeq[uKey+"|"+ev.EventID] = ev.Seq
		}
		for sub := range s.subs[uKey] {
			sub.deliver(ev)
		}
		return ev
	}

	dispatch := func(ev Event) Event {
		if isUserPrimary {
			return emitToUser(primaryKey, ev)
		}
		emitToSession(primaryKey, ev)
		if ev.Type == "background_notify" && ev.UserID != "" {
			uk := userKey(env, ev.UserID)
			uDedupe := buildDedupeKey(uk, true, ev)
			if _, dup := s.seen[uDedupe]; !dup {
				s.seen[uDedupe] = now
				emitToUser(uk, ev)
			}
		}
		return ev
	}

	if !isUserPrimary {
		if e.Type == "persisted" {
			fk := finalKey(primaryKey, e)
			if pf, ok := s.pendingFinal[fk]; ok {
				delete(s.pendingFinal, fk)
				unlocked := pf.event
				unlocked.Persisted = true
				dispatch(unlocked)
				dispatch(e)
			} else {
				s.persisted[fk] = &pendingEntry{event: e, createdAt: now}
			}
			return e
		}
		if isOperableFinal(e) {
			fk := finalKey(primaryKey, e)
			if pe, ok := s.persisted[fk]; ok {
				delete(s.persisted, fk)
				e.Persisted = true
				dispatch(e)
				dispatch(pe.event)
			} else {
				s.pendingFinal[fk] = &pendingEntry{event: e, createdAt: now}
			}
			return e
		}
	}

	return dispatch(e)
}

func (s *MemoryStore) Subscribe(env string, opts SubscribeOptions) Subscription {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.opts.Now()
	s.maybeSweepLocked(now)

	isUser := opts.SessionID == ""
	var streamKey string
	if isUser {
		streamKey = userKey(env, opts.UserID)
	} else {
		streamKey = sessionKey(env, opts.SessionID)
	}

	lastSeq := opts.LastSeq
	if lastSeq == 0 && opts.LastEventID != "" {
		if resolved, ok := resolveSeqFromEventID(opts.LastEventID, s.eventSeq, streamKey); ok {
			lastSeq = resolved
		}
	}

	var replay []Event
	var gap *ReplayGap

	if isUser {
		var all []Event
		if rec := s.buckets[streamKey]; rec != nil {
			all = rec.events
		}
		for _, e := range all {
			if opts.RunID != "" && e.RunID != opts.RunID {
				continue
			}
			if lastSeq > 0 && e.Seq > 0 && e.Seq <= lastSeq {
				continue
			}
			replay = append(replay, e)
		}
	} else if opts.RunID != "" {
		var runEvents []Event
		var truncated bool
		if rec := s.buckets[runBucketKey(streamKey, opts.RunID)]; rec != nil {
			runEvents = rec.events
			truncated = rec.truncated
		}
		_, hasPendingFinal := s.checkPendingForRunLocked(streamKey, opts.RunID)
		replay, gap = evaluateRunReplay(opts.RunID, lastSeq, runEvents, truncated, hasPendingFinal)
	} else {
		for _, rbKey := range s.sessionRuns[streamKey] {
			rec := s.buckets[rbKey]
			if rec == nil {
				continue
			}
			for _, e := range rec.events {
				if lastSeq > 0 && e.Seq > 0 && e.Seq <= lastSeq {
					continue
				}
				replay = append(replay, e)
			}
		}
	}

	qSize := opts.QueueSize
	if qSize <= 0 {
		qSize = s.opts.SubscriberQueueSize
	}
	sub := &subscriber{
		ch:       make(chan Event, qSize),
		overflow: make(chan struct{}, 1),
	}
	if s.subs[streamKey] == nil {
		s.subs[streamKey] = map[*subscriber]struct{}{}
	}
	s.subs[streamKey][sub] = struct{}{}

	cancel := func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if group := s.subs[streamKey]; group != nil {
			delete(group, sub)
			if len(group) == 0 {
				delete(s.subs, streamKey)
			}
		}
	}

	return Subscription{
		Replay:   replay,
		Gap:      gap,
		Live:     sub.ch,
		Overflow: sub.overflow,
		Cancel:   cancel,
	}
}

func (s *MemoryStore) checkPendingForRunLocked(sKey, runID string) (string, bool) {
	prefix := sKey + "|" + runID
	for k := range s.pendingFinal {
		if k == prefix || strings.HasPrefix(k, prefix+"|") {
			return k, true
		}
	}
	return "", false
}

// Sweep 执行过期回放缓冲清理与未配对门控超时告警。
func (s *MemoryStore) Sweep() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sweepLocked(s.opts.Now())
}

func (s *MemoryStore) maybeSweepLocked(now time.Time) {
	interval := s.opts.PendingConfirmTimeout / 2
	if interval <= 0 || interval > 15*time.Second {
		interval = 15 * time.Second
	}
	if now.Sub(s.lastSweep) >= interval {
		s.sweepLocked(now)
	}
}

func (s *MemoryStore) sweepLocked(now time.Time) {
	s.lastSweep = now
	ttl := s.opts.ReplayTTL
	confirmTimeout := s.opts.PendingConfirmTimeout

	for k, rec := range s.buckets {
		if now.Sub(rec.updatedAt) > ttl {
			delete(s.buckets, k)
		}
	}
	for sKey, runs := range s.sessionRuns {
		alive := runs[:0]
		for _, rbKey := range runs {
			if _, ok := s.buckets[rbKey]; ok {
				alive = append(alive, rbKey)
			}
		}
		if len(alive) == 0 {
			delete(s.sessionRuns, sKey)
		} else {
			s.sessionRuns[sKey] = alive
		}
	}
	for k, ts := range s.seen {
		if now.Sub(ts) > ttl {
			delete(s.seen, k)
		}
	}
	if len(s.eventSeq) > s.opts.MaxEventsPerRun*8 {
		// 随缓冲淘汰重建 eventID 索引，避免长期累积。
		nextIdx := map[string]int64{}
		for sKey, runs := range s.sessionRuns {
			for _, rbKey := range runs {
				if rec := s.buckets[rbKey]; rec != nil {
					for _, ev := range rec.events {
						if ev.EventID != "" && ev.Seq > 0 {
							nextIdx[sKey+"|"+ev.EventID] = ev.Seq
						}
					}
				}
			}
		}
		s.eventSeq = nextIdx
	}

	checkPending := func(table map[string]*pendingEntry, kind string) {
		for k, item := range table {
			age := now.Sub(item.createdAt)
			if age >= confirmTimeout && !item.warned {
				item.warned = true
				s.opts.Logger.Warn("streamer unpaired operable confirmation timeout",
					"kind", kind,
					"session_id", item.event.SessionID,
					"run_id", item.event.RunID,
					"message_id", item.event.MessageID,
					"age_ms", age.Milliseconds(),
				)
			}
			if age > ttl {
				delete(table, k)
			}
		}
	}
	checkPending(s.pendingFinal, "pending_final_without_persisted")
	checkPending(s.persisted, "persisted_without_final")

	for k, group := range s.subs {
		if len(group) == 0 {
			delete(s.subs, k)
		}
	}
}

// evaluateRunReplay 按 Q23 规则校验指定 run 的补发序列连续性，禁止静默跳号或截断。
func evaluateRunReplay(runID string, lastSeq int64, runEvents []Event, truncated, hasPendingFinal bool) ([]Event, *ReplayGap) {
	if len(runEvents) == 0 {
		if lastSeq > 0 && !hasPendingFinal {
			return nil, &ReplayGap{
				RunID:             runID,
				LastSeq:           lastSeq,
				ExpectedSeq:       lastSeq + 1,
				FirstAvailableSeq: 0,
				Reason:            "buffer_expired_or_missing",
			}
		}
		return nil, nil
	}

	// 按正序号稳定排序（保留同序号 persisted 在 final 后的原始顺序）
	ordered := make([]Event, len(runEvents))
	copy(ordered, runEvents)
	sort.SliceStable(ordered, func(i, j int) bool {
		if ordered[i].Seq == 0 || ordered[j].Seq == 0 {
			return false
		}
		return ordered[i].Seq < ordered[j].Seq
	})

	var minPositive, maxPositive int64
	for _, e := range ordered {
		if e.Seq <= 0 || e.Type == "persisted" {
			continue
		}
		if minPositive == 0 || e.Seq < minPositive {
			minPositive = e.Seq
		}
		if e.Seq > maxPositive {
			maxPositive = e.Seq
		}
	}

	if minPositive > 0 && minPositive > lastSeq+1 {
		reason := "sequence_gap"
		if truncated {
			reason = "head_evicted_by_capacity"
		}
		return nil, &ReplayGap{
			RunID:             runID,
			LastSeq:           lastSeq,
			ExpectedSeq:       lastSeq + 1,
			FirstAvailableSeq: minPositive,
			Reason:            reason,
		}
	}

	var replay []Event
	for _, e := range ordered {
		if lastSeq > 0 && e.Seq > 0 && e.Seq <= lastSeq {
			continue
		}
		replay = append(replay, e)
	}

	if maxPositive > 0 && lastSeq > maxPositive {
		return nil, &ReplayGap{
			RunID:             runID,
			LastSeq:           lastSeq,
			ExpectedSeq:       lastSeq + 1,
			FirstAvailableSeq: minPositive,
			Reason:            "cursor_ahead_of_buffer",
		}
	}

	expected := lastSeq + 1
	for _, e := range replay {
		if e.Seq <= 0 || e.Type == "persisted" {
			continue
		}
		if e.Seq > expected {
			return nil, &ReplayGap{
				RunID:             runID,
				LastSeq:           lastSeq,
				ExpectedSeq:       expected,
				FirstAvailableSeq: e.Seq,
				Reason:            "sequence_hole",
			}
		}
		if e.Seq == expected {
			expected++
		}
	}
	return replay, nil
}

// ResolveLastSeq 从显式整数或标准事件标识（如 delta_<run_id>_<seq>）解析续传序号。
func ResolveLastSeq(raw string) (int64, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0, false
	}
	if v, err := strconv.ParseInt(trimmed, 10, 64); err == nil {
		if v < 0 {
			return 0, false
		}
		return v, true
	}
	if strings.HasPrefix(trimmed, "delta_") {
		if idx := strings.LastIndexByte(trimmed, '_'); idx > len("delta_") && idx+1 < len(trimmed) {
			if v, err := strconv.ParseInt(trimmed[idx+1:], 10, 64); err == nil && v >= 0 {
				return v, true
			}
		}
	}
	return 0, false
}

func resolveSeqFromEventID(eventID string, index map[string]int64, streamKey string) (int64, bool) {
	if seq, ok := ResolveLastSeq(eventID); ok {
		return seq, true
	}
	if index != nil {
		if seq, ok := index[streamKey+"|"+strings.TrimSpace(eventID)]; ok && seq >= 0 {
			return seq, true
		}
	}
	return 0, false
}
