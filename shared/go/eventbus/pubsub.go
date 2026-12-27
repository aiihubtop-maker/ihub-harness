package eventbus

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/redis/go-redis/v9"
)

type errUnknownTopic string

func (e errUnknownTopic) Error() string { return fmt.Sprintf("eventbus: unknown durable topic %q", string(e)) }

type errMissingKey string

func (e errMissingKey) Error() string { return "eventbus: " + string(e) + " required" }

// pubSubSubscription 封装一个 Redis 模式订阅，Close 时退订并等待接收循环退出。
type pubSubSubscription struct {
	pubsub *redis.PubSub
	cancel context.CancelFunc
	done   chan struct{}
}

func (s *pubSubSubscription) Close() error {
	s.cancel()
	_ = s.pubsub.Close()
	<-s.done
	return nil
}

// subscribePattern 用 PSUBSCRIBE 订阅模式；等待服务端订阅确认后再返回，
// 避免调用方紧接着发布的消息因订阅尚未生效而丢失（等价原 NATS FlushTimeout）。
func (b *Bus) subscribePattern(pattern string, h HandlerE) (Subscription, error) {
	if !b.Enabled() {
		b.log.Debug("eventbus subscribe skipped (disabled)", "pattern", pattern)
		return noopSubscription{}, nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	pubsub := b.cli.PSubscribe(ctx, pattern)
	if _, err := pubsub.ReceiveTimeout(ctx, 5_000_000_000); err != nil {
		cancel()
		_ = pubsub.Close()
		return noopSubscription{}, fmt.Errorf("eventbus: psubscribe %s: %w", pattern, err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer func() { _ = pubsub.Close() }()
		ch := pubsub.Channel()
		for {
			select {
			case <-ctx.Done():
				return
			case msg, ok := <-ch:
				if !ok {
					return
				}
				var e Event
				if err := json.Unmarshal([]byte(msg.Payload), &e); err != nil {
					b.log.Warn("eventbus decode failed", "channel", msg.Channel, "err", err)
					continue
				}
				if err := h(context.Background(), e); err != nil {
					// Pub/Sub 无重投语义，仅记录警告（与原 NATS Core 行为一致）。
					b.log.Warn("eventbus handler failed (pub/sub has no redelivery)",
						"channel", msg.Channel, "event_id", e.EventID, "err", err)
				}
			}
		}
	}()
	b.log.Info("eventbus subscribed", "pattern", pattern, "service", b.service)
	return &pubSubSubscription{pubsub: pubsub, cancel: cancel, done: done}, nil
}
