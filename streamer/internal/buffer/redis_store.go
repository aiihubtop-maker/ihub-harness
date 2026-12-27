package buffer

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

// RedisStore 基于共享 Redis 的跨副本重放缓冲实现。
// 键空间统一按 {env}:stream: 隔离，会话流按 session_id、用户通知流按 user_id 归属；
// 通过 Lua 脚本原子执行幂等去重、可操作 final 与 persisted 乱序配对、
// 用户通知流单调序号分配与 TTL 过期清理。
type RedisStore struct {
	cli        *redis.Client
	opts       StoreOptions
	instanceID string

	mu        sync.Mutex
	subs      map[string]map[*subscriber]struct{}
	cancelCtx context.CancelFunc
	subWG     sync.WaitGroup
}

// NewRedisStore 连接并验证 Redis，创建共享重放缓冲存储。
// 若显式配置了 redisURL 但解析或 Ping 失败，直接返回错误，不静默降级。
func NewRedisStore(ctx context.Context, env, redisURL string, opts StoreOptions) (*RedisStore, error) {
	if strings.TrimSpace(redisURL) == "" {
		return nil, fmt.Errorf("empty redis_url")
	}
	rOpts, err := redis.ParseURL(redisURL)
	if err != nil {
		return nil, fmt.Errorf("parse redis_url: %w", err)
	}
	cli := redis.NewClient(rOpts)
	pingCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := cli.Ping(pingCtx).Err(); err != nil {
		_ = cli.Close()
		return nil, fmt.Errorf("ping redis: %w", err)
	}
	norm := opts.normalized()
	subCtx, subCancel := context.WithCancel(context.Background())
	rs := &RedisStore{
		cli:        cli,
		opts:       norm,
		instanceID: newID(),
		subs:       map[string]map[*subscriber]struct{}{},
		cancelCtx:  subCancel,
	}
	rs.startPubSub(subCtx, env)
	return rs, nil
}

// NewRedisStoreWithClient 使用已有 Redis 客户端创建存储（供测试复用）。
func NewRedisStoreWithClient(env string, cli *redis.Client, opts StoreOptions) *RedisStore {
	norm := opts.normalized()
	subCtx, subCancel := context.WithCancel(context.Background())
	rs := &RedisStore{
		cli:        cli,
		opts:       norm,
		instanceID: newID(),
		subs:       map[string]map[*subscriber]struct{}{},
		cancelCtx:  subCancel,
	}
	rs.startPubSub(subCtx, env)
	return rs
}

func (s *RedisStore) Kind() string { return "redis" }

func (s *RedisStore) Close() error {
	if s.cancelCtx != nil {
		s.cancelCtx()
	}
	s.subWG.Wait()
	if s.cli != nil {
		return s.cli.Close()
	}
	return nil
}

func (s *RedisStore) Sweep() {
	// Redis 键由 EXPIRE 自动回收；本方法保留接口兼容。
}

func (s *RedisStore) UpdateLimits(maxPerRun int, replayTTL, pendingTimeout time.Duration, queueSize int) {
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

func (s *RedisStore) getOpts() StoreOptions {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.opts
}

func redisPrefix(env string) string {
	if env == "" {
		env = "local"
	}
	return env + ":stream"
}

func redisSessionBase(env, sessionID string) string {
	return redisPrefix(env) + ":s:" + sessionID
}

func redisRunEventsKey(env, sessionID, runID string) string {
	if runID == "" {
		runID = "_default"
	}
	return redisSessionBase(env, sessionID) + ":r:" + runID + ":events"
}

func redisRunTruncKey(env, sessionID, runID string) string {
	if runID == "" {
		runID = "_default"
	}
	return redisSessionBase(env, sessionID) + ":r:" + runID + ":trunc"
}

func redisSessionRunsKey(env, sessionID string) string {
	return redisSessionBase(env, sessionID) + ":runs"
}

func redisUserBase(env, userID string) string {
	return redisPrefix(env) + ":u:" + userID
}

func redisUserEventsKey(env, userID string) string {
	return redisUserBase(env, userID) + ":events"
}

func redisUserSeqKey(env, userID string) string {
	return redisUserBase(env, userID) + ":seq"
}

func redisEventSeqKey(base string) string {
	return base + ":evseq"
}

func redisDedupeKey(base string) string {
	return base + ":seen"
}

func redisPendingFinalKey(base, runID, messageID string) string {
	return base + ":pf:" + runID + ":" + messageID
}

func redisPersistedKey(base, runID, messageID string) string {
	return base + ":ps:" + runID + ":" + messageID
}

func redisLiveChannel(env string) string {
	if env == "" {
		env = "local"
	}
	return redisPrefix(env) + ":live"
}

type liveBroadcast struct {
	Origin    string `json:"origin"`
	StreamKey string `json:"stream_key"`
	Event     Event  `json:"event"`
}

func (s *RedisStore) startPubSub(ctx context.Context, env string) {
	chName := redisLiveChannel(env)
	s.subWG.Add(1)
	go func() {
		defer s.subWG.Done()
		for {
			if ctx.Err() != nil {
				return
			}
			sub := s.cli.Subscribe(ctx, chName)
			ch := sub.Channel()
			closed := false
			for !closed {
				select {
				case <-ctx.Done():
					_ = sub.Close()
					return
				case msg, ok := <-ch:
					if !ok {
						closed = true
						break
					}
					var b liveBroadcast
					if err := json.Unmarshal([]byte(msg.Payload), &b); err != nil {
						continue
					}
					if b.Origin == s.instanceID {
						continue
					}
					s.deliverLocal(b.StreamKey, b.Event)
				}
			}
			_ = sub.Close()
			select {
			case <-ctx.Done():
				return
			case <-time.After(time.Second):
			}
		}
	}()
}

func (s *RedisStore) deliverLocal(streamKey string, ev Event) {
	s.mu.Lock()
	group := s.subs[streamKey]
	if len(group) == 0 {
		s.mu.Unlock()
		return
	}
	targets := make([]*subscriber, 0, len(group))
	for sub := range group {
		targets = append(targets, sub)
	}
	s.mu.Unlock()
	for _, sub := range targets {
		sub.deliver(ev)
	}
}

func (s *RedisStore) broadcastLive(ctx context.Context, env, streamKey string, ev Event) {
	s.deliverLocal(streamKey, ev)
	raw, err := json.Marshal(liveBroadcast{Origin: s.instanceID, StreamKey: streamKey, Event: ev})
	if err != nil {
		return
	}
	_ = s.cli.Publish(ctx, redisLiveChannel(env), raw).Err()
}

// publishSessionLua 原子完成会话流去重、可操作 final/persisted 双向乱序配对、
// 单 run 容量保护（保留最新窗口并置 truncated 标记）及 TTL 续期。
// 返回数组: [status, event_json_1, event_json_2, ...]
// status: "dup" | "held" | "emitted" | "truncated"
var publishSessionLua = redis.NewScript(`
local dedupeKey = KEYS[1]
local eventsKey = KEYS[2]
local truncKey = KEYS[3]
local runsKey = KEYS[4]
local evSeqKey = KEYS[5]
local pfKey = KEYS[6]
local psKey = KEYS[7]

local dedupeMember = ARGV[1]
local eventJSON = ARGV[2]
local runID = ARGV[3]
local eventID = ARGV[4]
local seq = ARGV[5]
local kind = ARGV[6] -- "normal" | "operable_final" | "persisted"
local maxPerRun = tonumber(ARGV[7])
local ttlSec = tonumber(ARGV[8])

if redis.call("SISMEMBER", dedupeKey, dedupeMember) == 1 then
  return {"dup"}
end
redis.call("SADD", dedupeKey, dedupeMember)
redis.call("EXPIRE", dedupeKey, ttlSec)

local function appendEvent(raw, eid, eseq)
  redis.call("RPUSH", eventsKey, raw)
  local truncated = 0
  local len = redis.call("LLEN", eventsKey)
  if len > maxPerRun then
    redis.call("LTRIM", eventsKey, len - maxPerRun, -1)
    redis.call("SET", truncKey, "1", "EX", ttlSec)
    truncated = 1
  end
  redis.call("EXPIRE", eventsKey, ttlSec)
  if runID ~= "" then
    redis.call("RPUSH", runsKey, runID)
    redis.call("EXPIRE", runsKey, ttlSec)
  end
  if eid ~= "" and tonumber(eseq) and tonumber(eseq) > 0 then
    redis.call("HSET", evSeqKey, eid, eseq)
    redis.call("EXPIRE", evSeqKey, ttlSec)
  end
  return truncated
end

if kind == "persisted" then
  local pf = redis.call("GET", pfKey)
  if pf then
    redis.call("DEL", pfKey)
    local decoded = cjson.decode(pf)
    decoded["persisted"] = true
    local unlocked = cjson.encode(decoded)
    local t1 = appendEvent(unlocked, decoded["event_id"] or "", tostring(decoded["seq"] or 0))
    local t2 = appendEvent(eventJSON, eventID, seq)
    local status = "emitted"
    if t1 == 1 or t2 == 1 then status = "truncated" end
    return {status, unlocked, eventJSON}
  else
    redis.call("SET", psKey, eventJSON, "EX", ttlSec)
    return {"held"}
  end
end

if kind == "operable_final" then
  local ps = redis.call("GET", psKey)
  if ps then
    redis.call("DEL", psKey)
    local decoded = cjson.decode(eventJSON)
    decoded["persisted"] = true
    local unlocked = cjson.encode(decoded)
    local t1 = appendEvent(unlocked, eventID, seq)
    local t2 = appendEvent(ps, "", "0")
    local status = "emitted"
    if t1 == 1 or t2 == 1 then status = "truncated" end
    return {status, unlocked, ps}
  else
    redis.call("SET", pfKey, eventJSON, "EX", ttlSec)
    return {"held"}
  end
end

local t = appendEvent(eventJSON, eventID, seq)
if t == 1 then
  return {"truncated", eventJSON}
end
return {"emitted", eventJSON}
`)

// publishUserLua 原子完成用户通知流去重、单调递增用户游标分配与 TTL 续期。
var publishUserLua = redis.NewScript(`
local dedupeKey = KEYS[1]
local seqKey = KEYS[2]
local eventsKey = KEYS[3]
local evSeqKey = KEYS[4]

local dedupeMember = ARGV[1]
local eventJSON = ARGV[2]
local eventID = ARGV[3]
local maxPerRun = tonumber(ARGV[4])
local ttlSec = tonumber(ARGV[5])

if redis.call("SISMEMBER", dedupeKey, dedupeMember) == 1 then
  return {"dup"}
end
redis.call("SADD", dedupeKey, dedupeMember)
redis.call("EXPIRE", dedupeKey, ttlSec)

local nextSeq = redis.call("INCR", seqKey)
redis.call("EXPIRE", seqKey, ttlSec)

local decoded = cjson.decode(eventJSON)
decoded["seq"] = nextSeq
local updated = cjson.encode(decoded)

redis.call("RPUSH", eventsKey, updated)
local len = redis.call("LLEN", eventsKey)
if len > maxPerRun then
  redis.call("LTRIM", eventsKey, len - maxPerRun, -1)
end
redis.call("EXPIRE", eventsKey, ttlSec)

if eventID ~= "" then
  redis.call("HSET", evSeqKey, eventID, tostring(nextSeq))
  redis.call("EXPIRE", evSeqKey, ttlSec)
end
return {"emitted", updated}
`)

func (s *RedisStore) Publish(env string, e Event, forceUser bool) Event {
	opts := s.getOpts()
	now := opts.Now()
	e = prepareEvent(e, now)
	ttlSec := int(opts.ReplayTTL.Seconds())
	if ttlSec <= 0 {
		ttlSec = int(DefaultReplayTTL.Seconds())
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	isUserPrimary := (forceUser && e.UserID != "") || e.SessionID == ""
	if isUserPrimary {
		return s.publishUser(ctx, env, e, opts, ttlSec)
	}

	sBase := redisSessionBase(env, e.SessionID)
	sKey := sessionKey(env, e.SessionID)
	dedupeMember := e.RunID + "|" + strconv.FormatInt(e.Seq, 10) + "|" + e.Type
	kind := "normal"
	if e.Type == "persisted" {
		kind = "persisted"
	} else if isOperableFinal(e) {
		kind = "operable_final"
	}
	raw, err := json.Marshal(e)
	if err != nil {
		return e
	}

	res, err := publishSessionLua.Run(ctx, s.cli, []string{
		redisDedupeKey(sBase),
		redisRunEventsKey(env, e.SessionID, e.RunID),
		redisRunTruncKey(env, e.SessionID, e.RunID),
		redisSessionRunsKey(env, e.SessionID),
		redisEventSeqKey(sBase),
		redisPendingFinalKey(sBase, e.RunID, e.MessageID),
		redisPersistedKey(sBase, e.RunID, e.MessageID),
	}, dedupeMember, string(raw), e.RunID, e.EventID, strconv.FormatInt(e.Seq, 10), kind, opts.MaxEventsPerRun, ttlSec).Slice()
	if err != nil {
		opts.Logger.Error("redis publish session event failed", "session_id", e.SessionID, "run_id", e.RunID, "err", err)
		return e
	}
	if len(res) == 0 {
		return e
	}
	status, _ := res[0].(string)
	if status == "truncated" {
		opts.Logger.Warn("streamer redis run buffer reached max_events_per_run, oldest frames evicted",
			"session_id", e.SessionID, "run_id", e.RunID, "max_events_per_run", opts.MaxEventsPerRun)
	}
	if status == "dup" || status == "held" {
		return e
	}
	for i := 1; i < len(res); i++ {
		rawEv, ok := res[i].(string)
		if !ok {
			continue
		}
		var outEv Event
		if json.Unmarshal([]byte(rawEv), &outEv) != nil {
			continue
		}
		s.broadcastLive(ctx, env, sKey, outEv)
		if outEv.Type == "background_notify" && outEv.UserID != "" {
			s.publishUser(ctx, env, outEv, opts, ttlSec)
		}
	}
	return e
}

func (s *RedisStore) publishUser(ctx context.Context, env string, e Event, opts StoreOptions, ttlSec int) Event {
	uBase := redisUserBase(env, e.UserID)
	uKey := userKey(env, e.UserID)
	dedupeMember := "urun|" + e.RunID + "|" + e.Type
	if e.RunID == "" {
		dedupeMember = "uev|" + e.EventID + "|" + e.Type
	}
	raw, err := json.Marshal(e)
	if err != nil {
		return e
	}
	res, err := publishUserLua.Run(ctx, s.cli, []string{
		redisDedupeKey(uBase),
		redisUserSeqKey(env, e.UserID),
		redisUserEventsKey(env, e.UserID),
		redisEventSeqKey(uBase),
	}, dedupeMember, string(raw), e.EventID, opts.MaxEventsPerRun, ttlSec).Slice()
	if err != nil {
		opts.Logger.Error("redis publish user event failed", "user_id", e.UserID, "run_id", e.RunID, "err", err)
		return e
	}
	if len(res) < 2 {
		return e
	}
	status, _ := res[0].(string)
	if status != "emitted" {
		return e
	}
	rawEv, ok := res[1].(string)
	if !ok {
		return e
	}
	var outEv Event
	if json.Unmarshal([]byte(rawEv), &outEv) == nil {
		s.broadcastLive(ctx, env, uKey, outEv)
		return outEv
	}
	return e
}

func (s *RedisStore) Subscribe(env string, opts SubscribeOptions) Subscription {
	stOpts := s.getOpts()
	isUser := opts.SessionID == ""
	var streamKey, base string
	if isUser {
		streamKey = userKey(env, opts.UserID)
		base = redisUserBase(env, opts.UserID)
	} else {
		streamKey = sessionKey(env, opts.SessionID)
		base = redisSessionBase(env, opts.SessionID)
	}

	qSize := opts.QueueSize
	if qSize <= 0 {
		qSize = stOpts.SubscriberQueueSize
	}
	sub := &subscriber{
		ch:       make(chan Event, qSize),
		overflow: make(chan struct{}, 1),
	}
	// 先注册实时通道，再读 Redis 历史快照（与 handler 去重水位配合，避免重连窗口漏包）。
	s.mu.Lock()
	if s.subs[streamKey] == nil {
		s.subs[streamKey] = map[*subscriber]struct{}{}
	}
	s.subs[streamKey][sub] = struct{}{}
	s.mu.Unlock()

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

	ctx, ctxCancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer ctxCancel()

	lastSeq := opts.LastSeq
	if lastSeq == 0 && opts.LastEventID != "" {
		if resolved, ok := ResolveLastSeq(opts.LastEventID); ok {
			lastSeq = resolved
		} else if rawSeq, err := s.cli.HGet(ctx, redisEventSeqKey(base), strings.TrimSpace(opts.LastEventID)).Result(); err == nil {
			if v, pErr := strconv.ParseInt(rawSeq, 10, 64); pErr == nil && v >= 0 {
				lastSeq = v
			}
		}
	}

	var replay []Event
	var gap *ReplayGap

	if isUser {
		events := s.readEvents(ctx, redisUserEventsKey(env, opts.UserID), stOpts.Logger)
		for _, e := range events {
			if opts.RunID != "" && e.RunID != opts.RunID {
				continue
			}
			if lastSeq > 0 && e.Seq > 0 && e.Seq <= lastSeq {
				continue
			}
			replay = append(replay, e)
		}
	} else if opts.RunID != "" {
		runEvents := s.readEvents(ctx, redisRunEventsKey(env, opts.SessionID, opts.RunID), stOpts.Logger)
		truncated, _ := s.cli.Exists(ctx, redisRunTruncKey(env, opts.SessionID, opts.RunID)).Result()
		hasPending := s.hasPendingFinal(ctx, base, opts.RunID)
		replay, gap = evaluateRunReplay(opts.RunID, lastSeq, runEvents, truncated > 0, hasPending)
	} else {
		runIDs, err := s.cli.LRange(ctx, redisSessionRunsKey(env, opts.SessionID), 0, -1).Result()
		if err == nil {
			seenRuns := map[string]bool{}
			for _, rid := range runIDs {
				if seenRuns[rid] {
					continue
				}
				seenRuns[rid] = true
				for _, e := range s.readEvents(ctx, redisRunEventsKey(env, opts.SessionID, rid), stOpts.Logger) {
					if lastSeq > 0 && e.Seq > 0 && e.Seq <= lastSeq {
						continue
					}
					replay = append(replay, e)
				}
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

func (s *RedisStore) readEvents(ctx context.Context, key string, log *slog.Logger) []Event {
	rawList, err := s.cli.LRange(ctx, key, 0, -1).Result()
	if err != nil {
		if err != redis.Nil && log != nil {
			log.Warn("redis read replay events failed", "key", key, "err", err)
		}
		return nil
	}
	out := make([]Event, 0, len(rawList))
	for _, item := range rawList {
		var e Event
		if json.Unmarshal([]byte(item), &e) == nil {
			out = append(out, e)
		}
	}
	return out
}

func (s *RedisStore) hasPendingFinal(ctx context.Context, base, runID string) bool {
	pattern := base + ":pf:" + runID + ":*"
	keys, _, err := s.cli.Scan(ctx, 0, pattern, 10).Result()
	return err == nil && len(keys) > 0
}
