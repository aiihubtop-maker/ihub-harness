package middleware

import (
	"context"
	"time"

	"github.com/gin-gonic/gin"

	"ihub-agents/gateway/internal/authsrv/cache"
	"ihub-agents/shared/httpx"
)

type cacheReplay struct {
	ch cache.Cache
}

func (c cacheReplay) MarkOnce(ctx context.Context, nonce string, ttl time.Duration) (bool, error) {
	return c.ch.SetNX(ctx, "inonce:"+nonce, "1", ttl)
}

// InternalToken 校验内部服务间令牌与一次性防重放：无有效令牌不得信任身份头。
func InternalToken(env string, ch cache.Cache) gin.HandlerFunc {
	var replay httpx.ReplayStore
	if ch != nil {
		replay = cacheReplay{ch: ch}
	} else {
		replay = httpx.NewMemoryReplayGuard()
	}
	return httpx.InternalToken(httpx.InternalTokenOptions{Env: env, Replay: replay})
}
