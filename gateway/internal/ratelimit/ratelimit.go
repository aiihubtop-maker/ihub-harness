package ratelimit

import (
	"sync"
	"time"
)

const (
	bucketIdleTTL     = 10 * time.Minute
	sweepMinInterval  = 2 * time.Minute
	sweepTriggerCount = 1024
)

// Limiter 按 key 的令牌桶限流（支持按用户/路由等维度动态速率与空闲桶自动回收）。
type Limiter struct {
	mu        sync.Mutex
	buckets   map[string]*bucket
	rps       float64
	burst     float64
	lastSweep time.Time
}

type bucket struct {
	tokens float64
	last   time.Time
}

func New(rps float64, burst int) *Limiter {
	if rps <= 0 {
		rps = 20
	}
	if burst <= 0 {
		burst = 40
	}
	return &Limiter{
		buckets:   map[string]*bucket{},
		rps:       rps,
		burst:     float64(burst),
		lastSweep: time.Now(),
	}
}

// AllowWithRate 使用指定速率与突发桶容量检查并扣减令牌，支持按身份/路由维度动态限流。
func (l *Limiter) AllowWithRate(key string, rps float64, burst int) bool {
	if rps <= 0 {
		rps = l.rps
	}
	burstCap := float64(burst)
	if burstCap <= 0 {
		burstCap = l.burst
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	if len(l.buckets) >= sweepTriggerCount && now.Sub(l.lastSweep) >= sweepMinInterval {
		for k, item := range l.buckets {
			if now.Sub(item.last) > bucketIdleTTL {
				delete(l.buckets, k)
			}
		}
		l.lastSweep = now
	}
	b, ok := l.buckets[key]
	if !ok {
		b = &bucket{tokens: burstCap, last: now}
		l.buckets[key] = b
	} else {
		elapsed := now.Sub(b.last).Seconds()
		if elapsed > 0 {
			b.tokens += elapsed * rps
		}
		if b.tokens > burstCap {
			b.tokens = burstCap
		}
		b.last = now
	}
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}
