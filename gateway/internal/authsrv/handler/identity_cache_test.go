package handler

import (
	"context"
	"testing"
	"time"

	"ihub-agents/gateway/internal/authsrv/store"
)

// TestIdentityCacheInvalidation 验证按 hash 精确失效与按用户全量失效，
// 防止再次出现“hash 后拼分隔符做前缀匹配导致永远删不掉”的回归。
func TestIdentityCacheInvalidation(t *testing.T) {
	c := newIdentityCache(60)
	keyA := store.HashToken("ihub_secret_a")
	keyB := store.HashToken("ihub_secret_b")
	c.put(keyA, Identity{UserID: "u1"})
	c.put(keyB, Identity{UserID: "u2"})

	c.invalidateKey(keyA)
	if _, ok := c.get(keyA); ok {
		t.Fatal("invalidateKey 应删除精确匹配条目")
	}
	if _, ok := c.get(keyB); !ok {
		t.Fatal("invalidateKey 不应影响其他条目")
	}

	c.put(keyA, Identity{UserID: "u1", Roles: []string{"user"}})
	c.invalidateUser("u1")
	if _, ok := c.get(keyA); ok {
		t.Fatal("invalidateUser 应删除该用户全部条目")
	}
	if _, ok := c.get(keyB); !ok {
		t.Fatal("invalidateUser 不应影响其他用户")
	}

	// 空值必须是 no-op，不能 panic。
	c.invalidateKey("")
	c.invalidateUser("")
}

func TestIdentityCacheTTLExpiry(t *testing.T) {
	c := newIdentityCache(1)
	c.put("k", Identity{UserID: "u1"})
	if _, ok := c.get("k"); !ok {
		t.Fatal("未过期条目应命中")
	}
	time.Sleep(1100 * time.Millisecond)
	if _, ok := c.get("k"); ok {
		t.Fatal("TTL 过期后应视为未命中并删除")
	}
}

// stubStore 仅实现校验链路需要的方法，其余接口方法走嵌入的 nil 接口（测试不调用）。
type stubStore struct {
	store.Store
	user *store.User
}

func (s *stubStore) ValidateSession(_ context.Context, _ string) (*store.User, error) {
	return s.user, nil
}

// TestValidateCredentialCachesAndDirectInvalidation 端到端覆盖：
// 首次校验查库并缓存；角色变更后直接按用户失效，下次校验拿到新身份。
func TestValidateCredentialCachesAndDirectInvalidation(t *testing.T) {
	st := &stubStore{user: &store.User{ID: "u1", Roles: []string{"user"}}}
	h := New("test", st, 60)

	id, err := h.ValidateCredential(context.Background(), "session-token")
	if err != nil {
		t.Fatalf("first validate: %v", err)
	}
	if len(id.Roles) != 1 || id.Roles[0] != "user" {
		t.Fatalf("unexpected roles: %v", id.Roles)
	}

	// 库内角色已变更，但缓存未失效前仍返回旧身份（证明缓存确实生效）。
	st.user.Roles = []string{"admin"}
	id, err = h.ValidateCredential(context.Background(), "session-token")
	if err != nil {
		t.Fatalf("cached validate: %v", err)
	}
	if id.Roles[0] != "user" {
		t.Fatalf("缓存应保留首次校验结果，got %v", id.Roles)
	}

	// 管理员变更角色后写路径直接调用按用户失效。
	h.InvalidateByUser("u1")
	id, err = h.ValidateCredential(context.Background(), "session-token")
	if err != nil {
		t.Fatalf("validate after invalidate: %v", err)
	}
	if id.Roles[0] != "admin" {
		t.Fatalf("失效后应重新查库拿到新角色，got %v", id.Roles)
	}

	// 按 hash 失效同样可用（登出/吊销路径）。
	h.InvalidateByKeyHash(store.HashToken("session-token"))
	if _, ok := h.identities.get(store.HashToken("session-token")); ok {
		t.Fatal("InvalidateByKeyHash 应删除缓存条目")
	}
}
