// Package authsrv 是原 auth 服务合并进 gateway 后的进程内身份能力：
// 存储（PostgreSQL/SQLite）、缓存、HTTP 处理器与路由装配全部在同一进程内，
// 公网 listener 只挂用户级认证白名单，管理面与 /internal 只挂内网 listener。
package authsrv

import (
	"context"

	"ihub-agents/gateway/internal/authsrv/cache"
	"ihub-agents/gateway/internal/authsrv/handler"
	"ihub-agents/gateway/internal/authsrv/store"
)

// Service 持有共享的 store/cache 与处理器，公网、内网两个 listener 共用同一实例。
type Service struct {
	Env     string
	Handler *handler.Handler
	Store   store.Store
	Cache   cache.Cache
	kind    string
}

// Open 装配 store、cache 与处理器；sqlitePath 为空时按 env 使用默认落盘路径。
// cacheTTLSeconds 为进程内身份校验缓存 TTL。
func Open(ctx context.Context, env, postgresDSN, sqlitePath, redisURL string, cacheTTLSeconds int) (*Service, error) {
	st, kind, err := store.Open(ctx, postgresDSN, sqlitePath, env)
	if err != nil {
		return nil, err
	}
	ch, err := cache.Open(ctx, env, redisURL)
	if err != nil {
		_ = st.Close()
		return nil, err
	}
	return &Service{
		Env:     env,
		Handler: handler.New(env, st, cacheTTLSeconds),
		Store:   st,
		Cache:   ch,
		kind:    kind,
	}, nil
}

// StoreKind 返回实际使用的存储类型（postgres/sqlite），仅用于启动日志。
func (s *Service) StoreKind() string { return s.kind }

// SeedLocal 播种本地开发管理员与默认 API Key（仅 local 环境调用）。
func SeedLocal(svc *Service) error {
	return handler.SeedLocal(svc.Store)
}

func (s *Service) Close() {
	if s == nil {
		return
	}
	_ = s.Cache.Close()
	_ = s.Store.Close()
}
