package eventbus

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
)

const (
	runFinishedMaxLen    = 100000
	runFinishedBlock     = 2 * time.Second
	runFinishedCount     = 10
	reclaimInterval      = 15 * time.Second
	reclaimMinIdle       = 30 * time.Second
	reclaimCount         = 50
	maxDeliveries        = 10
	groupCreateTimeout   = 5 * time.Second
)

// streamSubscription 封装一个 Redis Streams 消费组订阅：
// 新消息走 XREADGROUP，崩溃/处理失败的遗留消息由 XAUTOCLAIM 回收重投。
type streamSubscription struct {
	bus      *Bus
	stream   string
	group    string
	consumer string
	handler  HandlerE

	ctx    context.Context
	cancel context.CancelFunc
	done   chan struct{}

	mu       sync.Mutex
	attempts map[string]int
}

func (s *streamSubscription) Close() error {
	s.cancel()
	<-s.done
	return nil
}

// subscribeRunFinished 建立消费组并启动读取/回收两个后台循环。
// 同服务多实例共用同一消费组，Redis 在实例间负载均衡、每条消息只投一份；
// 消费组在本环境所有 DM 实例间共享（组名按服务命名，不随实例变化）。
func (b *Bus) subscribeRunFinished(h HandlerE) (Subscription, error) {
	if !b.Enabled() {
		b.log.Debug("eventbus subscribe skipped (disabled)", "stream", b.runFinishedStream())
		return noopSubscription{}, nil
	}
	stream := b.runFinishedStream()
	// 组名保留 run.finished 主题点号（Redis 消费组名允许该字符），仅清洗服务名。
	group := sanitizeName(b.service) + "-" + TopicRunFinished
	consumer := sanitizeName(b.service) + "-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:8]

	createCtx, cancel := context.WithTimeout(context.Background(), groupCreateTimeout)
	err := b.cli.XGroupCreateMkStream(createCtx, stream, group, "0").Err()
	cancel()
	if err != nil && !strings.Contains(err.Error(), "BUSYGROUP") {
		return noopSubscription{}, fmt.Errorf("eventbus: create group %s on %s: %w", group, stream, err)
	}

	ctx, cancel2 := context.WithCancel(context.Background())
	sub := &streamSubscription{
		bus:      b,
		stream:   stream,
		group:    group,
		consumer: consumer,
		handler:  h,
		ctx:      ctx,
		cancel:   cancel2,
		done:     make(chan struct{}),
		attempts: make(map[string]int),
	}
	go sub.readLoop()
	go sub.reclaimLoop()
	b.log.Info("eventbus stream consumer started",
		"stream", stream, "group", group, "consumer", consumer)
	return sub, nil
}

func (s *streamSubscription) readLoop() {
	defer close(s.done)
	for {
		select {
		case <-s.ctx.Done():
			return
		default:
		}
		res, err := s.bus.cli.XReadGroup(s.ctx, &redis.XReadGroupArgs{
			Group:    s.group,
			Consumer: s.consumer,
			Streams:  []string{s.stream, ">"},
			Count:    runFinishedCount,
			Block:    runFinishedBlock,
		}).Result()
		if err != nil {
			if s.ctx.Err() != nil {
				return
			}
			// 阻塞超时返回 redis.Nil 属正常；其余错误（连接中断等）由 go-redis 自动重连。
			if err != redis.Nil {
				s.bus.log.Warn("eventbus xreadgroup failed", "stream", s.stream, "err", err)
				select {
				case <-s.ctx.Done():
					return
				case <-time.After(time.Second):
				}
			}
			continue
		}
		for _, sr := range res {
			for _, msg := range sr.Messages {
				s.processMessage(msg, false)
			}
		}
	}
}

func (s *streamSubscription) reclaimLoop() {
	ticker := time.NewTicker(reclaimInterval)
	defer ticker.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-ticker.C:
			s.claimPending()
		}
	}
}

// claimPending 回收本消费组中空闲超过阈值的遗留消息（进程崩溃、处理中 panic 等）。
func (s *streamSubscription) claimPending() {
	res, _, err := s.bus.cli.XAutoClaim(s.ctx, &redis.XAutoClaimArgs{
		Stream:   s.stream,
		Group:    s.group,
		Consumer: s.consumer,
		MinIdle:  reclaimMinIdle,
		Start:    "0",
		Count:    reclaimCount,
	}).Result()
	if err != nil {
		if s.ctx.Err() != nil {
			return
		}
		if err != redis.Nil {
			s.bus.log.Warn("eventbus xautoclaim failed", "stream", s.stream, "err", err)
		}
		return
	}
	for _, msg := range res {
		s.processMessage(msg, true)
	}
}

// processMessage 解码并执行回调；成功才 XACK，失败保留在 PEL 等待回收重投。
// 超过 maxDeliveries 次仍失败视为毒消息，ACK 丢弃并记录错误，避免无限循环。
func (s *streamSubscription) processMessage(msg redis.XMessage, redelivered bool) {
	var e Event
	raw, _ := msg.Values[streamField].(string)
	if raw == "" {
		s.bus.log.Error("eventbus stream message missing payload, ack-drop",
			"stream", s.stream, "id", msg.ID)
		_ = s.bus.cli.XAck(s.ctx, s.stream, s.group, msg.ID).Err()
		return
	}
	if err := json.Unmarshal([]byte(raw), &e); err != nil {
		// 坏消息重投也解不开，直接确认丢弃（与原 JetStream 实现一致）。
		s.bus.log.Warn("eventbus decode failed, dropping", "stream", s.stream, "id", msg.ID, "err", err)
		_ = s.bus.cli.XAck(s.ctx, s.stream, s.group, msg.ID).Err()
		return
	}
	if e.Deliveries == 0 {
		e.Deliveries = 1
	}
	if redelivered {
		e.Redelivered = true
	}

	s.mu.Lock()
	s.attempts[msg.ID]++
	attempt := s.attempts[msg.ID]
	s.mu.Unlock()

	var handlerErr error
	func() {
		defer func() {
			if r := recover(); r != nil {
				s.bus.log.Error("eventbus handler panic, message stays pending",
					"stream", s.stream, "event_id", e.EventID, "panic", r)
				handlerErr = fmt.Errorf("handler panic: %v", r)
			}
		}()
		handlerErr = s.handler(context.Background(), e)
	}()

	if handlerErr != nil {
		if attempt >= maxDeliveries {
			s.bus.log.Error("eventbus message exceeded max deliveries, ack-drop",
				"stream", s.stream, "id", msg.ID, "event_id", e.EventID,
				"attempts", attempt, "err", handlerErr)
			_ = s.bus.cli.XAck(s.ctx, s.stream, s.group, msg.ID).Err()
			s.forgetAttempt(msg.ID)
			return
		}
		s.bus.log.Warn("eventbus handler failed, message stays pending for reclaim",
			"stream", s.stream, "event_id", e.EventID, "attempt", attempt, "err", handlerErr)
		return
	}

	if err := s.bus.cli.XAck(s.ctx, s.stream, s.group, msg.ID).Err(); err != nil {
		s.bus.log.Warn("eventbus xack failed, message will be reclaimed",
			"stream", s.stream, "id", msg.ID, "err", err)
		return
	}
	s.forgetAttempt(msg.ID)
}

func (s *streamSubscription) forgetAttempt(id string) {
	s.mu.Lock()
	delete(s.attempts, id)
	s.mu.Unlock()
}
