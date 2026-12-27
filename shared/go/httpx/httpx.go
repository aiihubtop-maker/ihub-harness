// Package httpx 各服务共用的 HTTP 基础件：统一响应信封、request_id 中间件、
// recovery 与 access log。行为与各服务原 internal/middleware 实现一致，
// 新服务直接引用本包，老服务逐步替换，禁止再复制一份。
package httpx

import (
	"log/slog"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

// RequestIDKey gin 上下文里 request_id 的键，与各服务现有实现一致。
const RequestIDKey = "request_id"

// Envelope 写统一响应信封（shared/README.md）：code/message/request_id/data。
func Envelope(c *gin.Context, status, code int, message string, data any) {
	c.JSON(status, gin.H{
		"code":       code,
		"message":    message,
		"request_id": c.GetString(RequestIDKey),
		"data":       data,
	})
}

// RequestID 生成 UUID v7 并注入上下文与响应头；客户端传入的合法值透传。
func RequestID() gin.HandlerFunc {
	return func(c *gin.Context) {
		id := c.GetHeader("X-Request-Id")
		if _, err := uuid.Parse(id); err != nil {
			if v7, err := uuid.NewV7(); err == nil {
				id = v7.String()
			} else {
				id = uuid.NewString()
			}
		}
		c.Set(RequestIDKey, id)
		c.Header("X-Request-Id", id)
		c.Next()
	}
}

// Logger access log：slog 带 request_id/service/env（AGENTS.md 可观测性）。
func Logger(log *slog.Logger, service, env string) gin.HandlerFunc {
	return func(c *gin.Context) {
		start := time.Now()
		c.Next()
		log.Info("access",
			"request_id", c.GetString(RequestIDKey),
			"service", service,
			"env", env,
			"method", c.Request.Method,
			"path", c.Request.URL.Path,
			"status", c.Writer.Status(),
			"latency_ms", time.Since(start).Milliseconds(),
		)
	}
}

// Recovery panic 兜底：打日志（带 request_id）并回统一信封 10000。
func Recovery(log *slog.Logger) gin.HandlerFunc {
	return func(c *gin.Context) {
		defer func() {
			if r := recover(); r != nil {
				log.Error("panic", "request_id", c.GetString(RequestIDKey), "recover", r)
				Envelope(c, http.StatusInternalServerError, 10000, "internal error", nil)
				c.Abort()
			}
		}()
		c.Next()
	}
}

// CORS 与各服务现有实现一致的宽松跨域（内部服务，网关层另行收紧）。
func CORS() gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Header("Access-Control-Allow-Origin", "*")
		c.Header("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Request-Id, X-Session-Id")
		c.Header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
		if c.Request.Method == http.MethodOptions {
			c.AbortWithStatus(http.StatusNoContent)
			return
		}
		c.Next()
	}
}
