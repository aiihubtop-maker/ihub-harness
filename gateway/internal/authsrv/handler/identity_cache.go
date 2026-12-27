package handler

import (
	"sync"
	"time"
)

// maxIdentityCacheEntries 身份缓存容量上限；与 gateway 公网请求量匹配，避免无界增长。
const maxIdentityCacheEntries = 10000

// identityCache 是 authsrv 进程内的凭证校验缓存：
// 缓存键为凭证的 SHA-256（与 store.HashToken 同算法），值为权威库校验后的身份。
// 吊销/变更在写事务成功后由同一组件直接调用 invalidate* 方法即时清理，
// 不再经过 Redis 广播（gateway 单实例部署，同进程调用即可覆盖全部读请求）。
type identityCache struct {
	ttl     time.Duration
	mu      sync.Mutex
	entries map[string]identityCacheEntry
}

type identityCacheEntry struct {
	id     Identity
	expiry time.Time
}

func newIdentityCache(ttlSeconds int) *identityCache {
	if ttlSeconds <= 0 {
		ttlSeconds = 60
	}
	return &identityCache{
		ttl:     time.Duration(ttlSeconds) * time.Second,
		entries: make(map[string]identityCacheEntry),
	}
}

func (c *identityCache) get(key string) (Identity, bool) {
	now := time.Now()
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[key]
	if !ok {
		return Identity{}, false
	}
	if !now.Before(e.expiry) {
		delete(c.entries, key)
		return Identity{}, false
	}
	return e.id, true
}

func (c *identityCache) put(key string, id Identity) {
	now := time.Now()
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.entries) >= maxIdentityCacheEntries {
		// 先清过期项；仍满时淘汰最早过期的一条。
		var oldestKey string
		var oldestExpiry time.Time
		for k, e := range c.entries {
			if !now.Before(e.expiry) {
				delete(c.entries, k)
				continue
			}
			if oldestKey == "" || e.expiry.Before(oldestExpiry) {
				oldestKey = k
				oldestExpiry = e.expiry
			}
		}
		if len(c.entries) >= maxIdentityCacheEntries && oldestKey != "" {
			delete(c.entries, oldestKey)
		}
	}
	c.entries[key] = identityCacheEntry{id: id, expiry: now.Add(c.ttl)}
}

// invalidateKey 按 key_hash/token_hash 精确删除单条凭证缓存。
// 缓存键为定长 SHA-256 hex，禁止使用分隔符前缀匹配，否则会因键中无分隔符而永远失配。
func (c *identityCache) invalidateKey(keyHash string) {
	if keyHash == "" {
		return
	}
	c.mu.Lock()
	delete(c.entries, keyHash)
	c.mu.Unlock()
}

// invalidateUser 删除指定用户的全部凭证缓存（Session Token 与 API Key 同表缓存）。
func (c *identityCache) invalidateUser(userID string) {
	if userID == "" {
		return
	}
	c.mu.Lock()
	for key, e := range c.entries {
		if e.id.UserID == userID {
			delete(c.entries, key)
		}
	}
	c.mu.Unlock()
}
