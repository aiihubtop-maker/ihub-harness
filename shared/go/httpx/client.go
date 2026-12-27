package httpx

import (
	"net/http"
	"time"
)

const (
	// DefaultMaxIdleConns 进程内所有目标主机共享的最大空闲连接数。
	DefaultMaxIdleConns = 200
	// DefaultMaxIdleConnsPerHost 单个目标主机最大空闲连接数（Go 默认仅 2，高并发下易频繁重建 TLS）。
	DefaultMaxIdleConnsPerHost = 50
	// DefaultIdleConnTimeout 空闲连接保活时长。
	DefaultIdleConnTimeout = 90 * time.Second
)

// NewPooledTransport 返回基于标准默认 Transport 克隆并调大连接池上限的传输层配置。
// 每个服务进程应创建并复用自己的实例，避免跨请求反复建立 TCP/TLS 连接。
func NewPooledTransport() *http.Transport {
	var tr *http.Transport
	if base, ok := http.DefaultTransport.(*http.Transport); ok && base != nil {
		tr = base.Clone()
	} else {
		tr = &http.Transport{
			Proxy: http.ProxyFromEnvironment,
		}
	}
	tr.MaxIdleConns = DefaultMaxIdleConns
	tr.MaxIdleConnsPerHost = DefaultMaxIdleConnsPerHost
	tr.IdleConnTimeout = DefaultIdleConnTimeout
	return tr
}

// NewHTTPClient 创建使用统一连接池配置的 HTTP 客户端。
func NewHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout:   timeout,
		Transport: NewPooledTransport(),
	}
}
