package persist

import (
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"
)

// opTimeout 单次 PG 读写上限：持久化调用可能在 Store 锁内执行，
// 避免数据库失联时无限阻塞业务请求。
const opTimeout = 10 * time.Second

// Error 包装持久化失败，便于上层区分业务错误（如审批已处理）与存储不可用。
type Error struct {
	Key string
	Op  string
	Err error
}

func (e *Error) Error() string {
	return fmt.Sprintf("persist %s %s: %v", e.Op, e.Key, e.Err)
}

func (e *Error) Unwrap() error { return e.Err }

// IsError 判断 err 是否来自持久化失败。
func IsError(err error) bool {
	var pe *Error
	return errors.As(err, &pe)
}

// ErrorReporter 记录持久化失败序号，供 HTTP 层判定请求期间是否发生持久化失败。
type ErrorReporter struct {
	seq  atomic.Uint64
	mu   sync.Mutex
	last error
}

func NewErrorReporter() *ErrorReporter { return &ErrorReporter{} }

func (r *ErrorReporter) Report(err error) {
	if r == nil || err == nil {
		return
	}
	r.mu.Lock()
	r.last = err
	r.mu.Unlock()
	r.seq.Add(1)
}

func (r *ErrorReporter) Seq() uint64 {
	if r == nil {
		return 0
	}
	return r.seq.Load()
}

// Since 返回 start 之后发生的最近一次持久化失败；没有新失败时返回 nil。
func (r *ErrorReporter) Since(start uint64) error {
	if r == nil || r.Seq() <= start {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.last == nil {
		return errors.New("persist failed")
	}
	return r.last
}
