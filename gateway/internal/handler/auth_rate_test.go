package handler

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"

	"ihub-agents/gateway/internal/config"
)

// TestAuthIPRateLimit 验证公网 /auth/* 按 IP+路由的令牌桶：突发内放行，超出返 429。
func TestAuthIPRateLimit(t *testing.T) {
	gin.SetMode(gin.TestMode)
	cfg := &config.Config{}
	cfg.RateLimit.AuthRPS = 1
	cfg.RateLimit.AuthBurst = 2
	h := New(cfg, nil) // 限流中间件不依赖 validator

	r := gin.New()
	r.Use(h.AuthIPRateLimit())
	r.POST("/api/v1/auth/login", func(c *gin.Context) { c.Status(http.StatusOK) })

	for i := 0; i < 3; i++ {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", nil)
		r.ServeHTTP(w, req)
		if i < 2 && w.Code != http.StatusOK {
			t.Fatalf("第 %d 次请求应放行，got %d", i+1, w.Code)
		}
		if i == 2 && w.Code != http.StatusTooManyRequests {
			t.Fatalf("第 3 次请求应被限流 429，got %d", w.Code)
		}
	}
}

// TestAuthIPRateLimitIndependentRoutes 不同路由各自独立计数。
func TestAuthIPRateLimitIndependentRoutes(t *testing.T) {
	gin.SetMode(gin.TestMode)
	cfg := &config.Config{}
	cfg.RateLimit.AuthRPS = 1
	cfg.RateLimit.AuthBurst = 1
	h := New(cfg, nil)

	r := gin.New()
	r.Use(h.AuthIPRateLimit())
	r.POST("/api/v1/auth/login", func(c *gin.Context) { c.Status(http.StatusOK) })
	r.POST("/api/v1/auth/register", func(c *gin.Context) { c.Status(http.StatusOK) })

	hit := func(path string) int {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, path, nil)
		r.ServeHTTP(w, req)
		return w.Code
	}
	if code := hit("/api/v1/auth/login"); code != http.StatusOK {
		t.Fatalf("login 首次应放行，got %d", code)
	}
	if code := hit("/api/v1/auth/login"); code != http.StatusTooManyRequests {
		t.Fatalf("login 第二次应限流，got %d", code)
	}
	if code := hit("/api/v1/auth/register"); code != http.StatusOK {
		t.Fatalf("register 是独立路由桶，应放行，got %d", code)
	}
}
