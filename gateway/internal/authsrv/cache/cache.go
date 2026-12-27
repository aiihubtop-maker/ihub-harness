package cache

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

// Cache KV 缓存接口：有 REDIS_URL 走 Upstash Redis，否则降级进程内内存缓存。
// 当前主要用于内网令牌防重放（SetNX）；身份校验 TTL 缓存见 handler/identity_cache.go。
type Cache interface {
	Get(ctx context.Context, key string) (string, bool, error)
	Set(ctx context.Context, key, val string, ttl time.Duration) error
	SetNX(ctx context.Context, key, val string, ttl time.Duration) (bool, error)
	Del(ctx context.Context, key string) error
	Close() error
}

// Open 根据配置创建缓存实例。
func Open(ctx context.Context, env, redisURL string) (Cache, error) {
	prefix := env + ":auth:global:"
	if redisURL != "" {
		opts, err := redis.ParseURL(redisURL)
		if err != nil {
			return nil, err
		}
		if opts.DialTimeout == 0 {
			opts.DialTimeout = 5 * time.Second
		}
		cli := redis.NewClient(opts)
		if err := cli.Ping(ctx).Err(); err != nil {
			_ = cli.Close()
			return nil, err
		}
		return &redisCache{cli: cli, prefix: prefix}, nil
	}
	return newMemoryCache(prefix), nil
}

type redisCache struct {
	cli    *redis.Client
	prefix string
}

func (c *redisCache) Get(ctx context.Context, key string) (string, bool, error) {
	val, err := c.cli.Get(ctx, c.prefix+key).Result()
	if errors.Is(err, redis.Nil) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return val, true, nil
}

func (c *redisCache) Set(ctx context.Context, key, val string, ttl time.Duration) error {
	return c.cli.Set(ctx, c.prefix+key, val, ttl).Err()
}

func (c *redisCache) SetNX(ctx context.Context, key, val string, ttl time.Duration) (bool, error) {
	return c.cli.SetNX(ctx, c.prefix+key, val, ttl).Result()
}

func (c *redisCache) Del(ctx context.Context, key string) error {
	return c.cli.Del(ctx, c.prefix+key).Err()
}

func (c *redisCache) Close() error {
	return c.cli.Close()
}

type memEntry struct {
	val    string
	expiry time.Time
}

type memoryCache struct {
	mu     sync.RWMutex
	prefix string
	items  map[string]memEntry
}

func newMemoryCache(prefix string) *memoryCache {
	return &memoryCache{prefix: prefix, items: map[string]memEntry{}}
}

func (m *memoryCache) Get(_ context.Context, key string) (string, bool, error) {
	full := m.prefix + key
	m.mu.RLock()
	e, ok := m.items[full]
	m.mu.RUnlock()
	if !ok {
		return "", false, nil
	}
	if !e.expiry.IsZero() && time.Now().After(e.expiry) {
		m.mu.Lock()
		delete(m.items, full)
		m.mu.Unlock()
		return "", false, nil
	}
	return e.val, true, nil
}

func (m *memoryCache) Set(_ context.Context, key, val string, ttl time.Duration) error {
	var exp time.Time
	if ttl > 0 {
		exp = time.Now().Add(ttl)
	}
	m.mu.Lock()
	m.items[m.prefix+key] = memEntry{val: val, expiry: exp}
	m.mu.Unlock()
	return nil
}

func (m *memoryCache) SetNX(_ context.Context, key, val string, ttl time.Duration) (bool, error) {
	full := m.prefix + key
	now := time.Now()
	m.mu.Lock()
	defer m.mu.Unlock()
	if e, ok := m.items[full]; ok && (e.expiry.IsZero() || now.Before(e.expiry)) {
		return false, nil
	}
	var exp time.Time
	if ttl > 0 {
		exp = now.Add(ttl)
	}
	m.items[full] = memEntry{val: val, expiry: exp}
	return true, nil
}

func (m *memoryCache) Del(_ context.Context, key string) error {
	m.mu.Lock()
	delete(m.items, m.prefix+key)
	m.mu.Unlock()
	return nil
}

func (m *memoryCache) Close() error { return nil }
