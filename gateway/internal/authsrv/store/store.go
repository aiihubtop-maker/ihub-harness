package store

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	_ "modernc.org/sqlite"
)

// Open 根据配置打开存储：优先 Neon PostgreSQL，未配置 DATABASE_URL 时降级 SQLite。
// SQLite 默认落盘 data/auth.{env}.db，保证本地重启后登录态与账号不丢。
func Open(ctx context.Context, postgresDSN, sqlitePath, env string) (Store, string, error) {
	if postgresDSN != "" {
		st, err := NewPostgres(ctx, postgresDSN)
		if err != nil {
			return nil, "", err
		}
		return st, "postgres", nil
	}
	if sqlitePath == "" {
		if env == "" {
			env = "local"
		}
		sqlitePath = "data/auth." + env + ".db"
	}
	st, err := NewSQLite(ctx, sqlitePath)
	if err != nil {
		return nil, "", err
	}
	return st, "sqlite", nil
}

// accounts 同时承载 PostgreSQL 与 SQLite 实现。
// 两库统一使用 TEXT 存时间戳/RFC3339 与 JSON 数组，占位符用 $1（modernc.org/sqlite 兼容）。
type accounts struct {
	db *sql.DB
	pg bool
	// lastCleanup 记录上次机会式清理的 unix 纳秒时间戳，配合 CAS 限频。
	lastCleanup atomic.Int64
}

// cleanupMinInterval 机会式清理的最小间隔；仅在有注册/登录等写流量时执行，不引入后台轮询。
const cleanupMinInterval = 10 * time.Minute

func (a *accounts) Close() error { return a.db.Close() }

func (a *accounts) ts(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }

// parseTS 解析统一写入的 RFC3339Nano 时间戳；空串视为零值（无过期时间等可选字段），
// 非空但格式非法时返回错误，避免静默吞掉脏数据。
func (a *accounts) parseTS(s string) (time.Time, error) {
	if s == "" {
		return time.Time{}, nil
	}
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		return time.Time{}, fmt.Errorf("invalid timestamp %q: %w", s, err)
	}
	return t, nil
}

// NewPostgres 连接 Neon PostgreSQL（带连接超时与冷启动重试）。
func NewPostgres(ctx context.Context, dsn string) (Store, error) {
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, err
	}
	cfg.ConnConfig.ConnectTimeout = 12 * time.Second
	cfg.MaxConns = 10
	cfg.MinConns = 0 // 空载零 SQL，保障 Neon 自动休眠

	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	// Neon 免费档休眠唤醒首连可能耗时：10~15s 超时 + 指数退避重试。
	var pingErr error
	backoff := 500 * time.Millisecond
	for i := 0; i < 4; i++ {
		pCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
		pingErr = pool.Ping(pCtx)
		cancel()
		if pingErr == nil {
			break
		}
		if i < 3 {
			time.Sleep(backoff)
			backoff *= 2
		}
	}
	if pingErr != nil {
		pool.Close()
		return nil, pingErr
	}
	db := stdlib.OpenDBFromPool(pool)
	s := &accounts{db: db, pg: true}
	if err := s.initSchema(ctx); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

// NewSQLite 打开或创建 SQLite 存储（dsn 为 ":memory:" 或文件路径）。
func NewSQLite(ctx context.Context, dsn string) (Store, error) {
	if dsn != ":memory:" && !strings.HasPrefix(dsn, "file:") {
		if dir := filepath.Dir(dsn); dir != "" && dir != "." {
			if err := os.MkdirAll(dir, 0o755); err != nil {
				return nil, err
			}
		}
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	// 单连接避免 SQLite 写锁冲突，并确保 :memory: 模式共享同一数据库实例
	db.SetMaxOpenConns(1)
	s := &accounts{db: db}
	if err := s.initSchema(ctx); err != nil {
		_ = db.Close()
		return nil, err
	}
	return s, nil
}
