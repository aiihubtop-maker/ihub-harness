package store

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"time"

	"github.com/google/uuid"
)

// Store 用户级持久化接口：PostgreSQL（生产/开发）或 SQLite（本地降级/测试）。
type Store interface {
	// 登录
	Login(ctx context.Context, in Input) (*Result, error)

	// 会话
	ValidateSession(ctx context.Context, token string) (*User, error)
	DeleteSession(ctx context.Context, token string) error

	// 个人资料
	Profile(ctx context.Context, u *User, patch *ProfilePatch) (*Profile, error)

	// 管理端用户
	ListUsers(ctx context.Context) ([]*User, error)
	GetUser(ctx context.Context, userID string) (*User, error)
	CreateUser(ctx context.Context, in Input) (*User, error)
	UpdateUser(ctx context.Context, userID string, roles *[]string, features *[]string, disabled *bool) (*User, error)

	// API Key
	CreateAPIKey(ctx context.Context, userID string, ttl time.Duration) (string, *APIKey, error)
	SeedKey(ctx context.Context, plain string, u *User) error
	RevokeAPIKey(ctx context.Context, keyID string) (string, error)
	ListAPIKeys(ctx context.Context, userID string) ([]*APIKey, error)
	ValidateAPIKey(ctx context.Context, plain string) (*User, error)

	// CleanupExpired 删除过期会话与验证码，返回删除行数；由写流量机会式触发。
	CleanupExpired(ctx context.Context, now time.Time) (int64, error)

	Close() error
}

type User struct {
	ID           string
	Username     string
	Email        string
	PasswordHash string
	Roles        []string
	Features     []string
	Disabled     bool
	CreatedAt    time.Time
}

type APIKey struct {
	ID        string
	Hash      string
	UserID    string
	ExpiresAt time.Time
	Revoked   bool
	CreatedAt time.Time
}

type Session struct {
	Token     string
	TokenHash string
	UserID    string
	ExpiresAt time.Time
}

type Profile struct {
	Nickname string `json:"nickname"`
	Avatar   string `json:"avatar_url"`
}

type ProfilePatch struct {
	Email    *string `json:"email"`
	Nickname *string `json:"nickname"`
	Avatar   *string `json:"avatar_url"`
}

// Input 登录/管理员建用户的入参（纯用户级，无租户与项目）。
type Input struct {
	Username, Email, Password string
	Login, Admin              bool
	Roles                     []string
}

type Result struct {
	*User
	Session *Session
	Profile *Profile
}

var (
	ErrExists            = errors.New("already exists")
	ErrNotFound          = errors.New("not found")
	ErrInvalid           = errors.New("invalid credentials")
	ErrNicknameExhausted = errors.New("nickname allocation failed")
)

func HashToken(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

func newID(prefix string) string {
	v7, err := uuid.NewV7()
	if err != nil {
		return prefix + uuid.NewString()
	}
	return prefix + v7.String()
}

func randomHex(nBytes int) (string, error) {
	buf := make([]byte, nBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}
