package httpx

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/md5"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
)

const (
	// InternalTokenHeader 服务间内部鉴权请求头。
	InternalTokenHeader = "X-Internal-Token"
	// InternalTokenWindow 时间戳允许的偏差窗口（±5 分钟）。
	InternalTokenWindow = 300 * time.Second
)

const localInternalSecret = "ihub-local-internal-secret"

// ResolveInternalSecret 按环境解析内部令牌对称密钥：优先环境变量 INTERNAL_TOKEN_SECRET，
// local 环境未配置时使用联调默认密钥，其余环境必须显式配置。
func ResolveInternalSecret(env string) string {
	if s := os.Getenv("INTERNAL_TOKEN_SECRET"); s != "" {
		return s
	}
	if env == "local" || env == "" {
		return localInternalSecret
	}
	return ""
}

// IssueInternalToken 签发内部令牌（AES-256-GCM，载荷 timestamp|md5(timestamp)|nonce）。
// 返回令牌与 nonce，nonce 用于服务端一次性防重放。
func IssueInternalToken(secret string, now time.Time) (string, string, error) {
	if secret == "" {
		return "", "", errors.New("empty internal token secret")
	}
	nonce := make([]byte, 16)
	if _, err := rand.Read(nonce); err != nil {
		return "", "", err
	}
	tsStr := strconv.FormatInt(now.Unix(), 10)
	tsSum := md5.Sum([]byte(tsStr))
	nonceHex := hex.EncodeToString(nonce)
	payload := tsStr + "|" + hex.EncodeToString(tsSum[:]) + "|" + nonceHex
	token, err := sealPayload(secret, payload)
	if err != nil {
		return "", "", err
	}
	return token, nonceHex, nil
}

// SignInternalToken 按环境密钥签发令牌，供服务间 HTTP 客户端调用。
func SignInternalToken(env string) (string, error) {
	secret := ResolveInternalSecret(env)
	token, _, err := IssueInternalToken(secret, time.Now())
	return token, err
}

func sealPayload(secret, payload string) (string, error) {
	key := sha256.Sum256([]byte(secret))
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	sealed := gcm.Seal(nonce, nonce, []byte(payload), nil)
	return base64.StdEncoding.EncodeToString(sealed), nil
}

// VerifyInternalToken 校验令牌并返回 nonce；缺失、篡改、过期均返回错误。
func VerifyInternalToken(token, secret string, now time.Time) (string, error) {
	if secret == "" || token == "" {
		return "", errors.New("missing token or secret")
	}
	raw, err := base64.StdEncoding.DecodeString(token)
	if err != nil {
		return "", errors.New("invalid base64 token")
	}
	key := sha256.Sum256([]byte(secret))
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonceSize := gcm.NonceSize()
	if len(raw) < nonceSize+gcm.Overhead() {
		return "", errors.New("token too short")
	}
	plain, err := gcm.Open(nil, raw[:nonceSize], raw[nonceSize:], nil)
	if err != nil {
		return "", errors.New("decrypt failed")
	}
	parts := strings.Split(string(plain), "|")
	if len(parts) != 3 || parts[0] == "" || parts[1] == "" || parts[2] == "" {
		return "", errors.New("invalid payload")
	}
	tsSum := md5.Sum([]byte(parts[0]))
	expectedMD5 := hex.EncodeToString(tsSum[:])
	if subtle.ConstantTimeCompare([]byte(parts[1]), []byte(expectedMD5)) != 1 {
		return "", errors.New("timestamp checksum mismatch")
	}
	ts, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil {
		return "", errors.New("invalid timestamp")
	}
	diff := now.Unix() - ts
	if diff < 0 {
		diff = -diff
	}
	if diff > int64(InternalTokenWindow/time.Second) {
		return "", errors.New("token expired")
	}
	return parts[2], nil
}

// ReplayStore 令牌 nonce 防重放存储（默认进程内内存，集群可注入 Redis 实现）。
type ReplayStore interface {
	MarkOnce(ctx context.Context, nonce string, ttl time.Duration) (bool, error)
}

// MemoryReplayGuard 进程内一次性 nonce 记录，带过期清理。
type MemoryReplayGuard struct {
	mu   sync.Mutex
	seen map[string]time.Time
}

func NewMemoryReplayGuard() *MemoryReplayGuard {
	return &MemoryReplayGuard{seen: map[string]time.Time{}}
}

func (g *MemoryReplayGuard) MarkOnce(_ context.Context, nonce string, ttl time.Duration) (bool, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := time.Now()
	for k, exp := range g.seen {
		if now.After(exp) {
			delete(g.seen, k)
		}
	}
	if exp, ok := g.seen[nonce]; ok && now.Before(exp) {
		return false, nil
	}
	g.seen[nonce] = now.Add(ttl)
	return true, nil
}

// InternalTokenOptions 内网鉴权中间件配置。
type InternalTokenOptions struct {
	Env         string
	Secret      string // 可选覆盖密钥；为空按 Env 解析
	AllowBypass bool   // 仅 local 环境可显式免签调试
	Now         func() time.Time
	Replay      ReplayStore
}

// InternalToken 校验 X-Internal-Token 的非空、签名、时效与一次性防重放。
// 仅当 Env == local 且显式 AllowBypass 时跳过校验；dev/test/prod 永远强制开启。
func InternalToken(opts InternalTokenOptions) gin.HandlerFunc {
	secret := opts.Secret
	if secret == "" {
		secret = ResolveInternalSecret(opts.Env)
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	replay := opts.Replay
	if replay == nil {
		replay = NewMemoryReplayGuard()
	}
	return func(c *gin.Context) {
		if opts.Env == "local" && opts.AllowBypass {
			c.Next()
			return
		}
		nonce, err := VerifyInternalToken(c.GetHeader(InternalTokenHeader), secret, nowFn())
		if err != nil {
			abortInternalToken(c, "invalid internal token")
			return
		}
		ok, err := replay.MarkOnce(c.Request.Context(), nonce, InternalTokenWindow*2)
		if err != nil || !ok {
			abortInternalToken(c, "replayed internal token")
			return
		}
		c.Next()
	}
}

func abortInternalToken(c *gin.Context, message string) {
	c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
		"code": 11001, "message": message,
		"request_id": c.GetString(RequestIDKey), "data": nil,
	})
}
