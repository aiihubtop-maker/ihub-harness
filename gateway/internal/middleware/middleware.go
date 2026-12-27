package middleware

import (
	"log/slog"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

const RequestIDKey = "request_id"

// RequestID 生成 UUID v7 并注入上下文与响应头；客户端传入的合法值透传。
func RequestID() gin.HandlerFunc {
	return func(c *gin.Context) {
		id := c.GetHeader("X-Request-Id")
		if _, err := uuid.Parse(id); err != nil {
			v7, err := uuid.NewV7()
			if err != nil {
				id = uuid.NewString()
			} else {
				id = v7.String()
			}
		}
		c.Set(RequestIDKey, id)
		c.Header("X-Request-Id", id)
		c.Next()
	}
}

func Logger(log *slog.Logger) gin.HandlerFunc {
	return func(c *gin.Context) {
		start := time.Now()
		c.Next()
		log.Info("access",
			"request_id", c.GetString(RequestIDKey),
			"method", c.Request.Method,
			"path", c.Request.URL.Path,
			"status", c.Writer.Status(),
			"latency_ms", time.Since(start).Milliseconds(),
		)
	}
}

func Recovery(log *slog.Logger) gin.HandlerFunc {
	return func(c *gin.Context) {
		defer func() {
			if r := recover(); r != nil {
				log.Error("panic", "request_id", c.GetString(RequestIDKey), "recover", r)
				c.AbortWithStatusJSON(http.StatusInternalServerError, gin.H{
					"code": 10000, "message": "internal error",
					"request_id": c.GetString(RequestIDKey), "data": nil,
				})
			}
		}()
		c.Next()
	}
}

// CORSConfig 按 listener 差异配置 CORS 允许头与暴露头。
type CORSConfig struct {
	AllowHeaders  string
	ExposeHeaders string
}

// CORS 公网 listener 默认 CORS（允许 X-API-Key，暴露输入类型响应头）。
func CORS() gin.HandlerFunc {
	return CORSWithConfig(CORSConfig{
		AllowHeaders:  "Authorization, Content-Type, X-Request-Id, X-Session-Id, X-API-Key",
		ExposeHeaders: "X-Request-Id, X-Input-Kind, X-Action-Type",
	})
}

// CORSWithConfig 为内网 listener 等场景提供可配置版本；跨域方法集保持一致。
func CORSWithConfig(cfg CORSConfig) gin.HandlerFunc {
	if cfg.AllowHeaders == "" {
		cfg.AllowHeaders = "Authorization, Content-Type, X-Request-Id, X-Session-Id"
	}
	return func(c *gin.Context) {
		c.Header("Access-Control-Allow-Origin", "*")
		c.Header("Access-Control-Allow-Headers", cfg.AllowHeaders)
		c.Header("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, DELETE, OPTIONS")
		if cfg.ExposeHeaders != "" {
			c.Header("Access-Control-Expose-Headers", cfg.ExposeHeaders)
		}
		if c.Request.Method == http.MethodOptions {
			c.AbortWithStatus(http.StatusNoContent)
			return
		}
		c.Next()
	}
}
