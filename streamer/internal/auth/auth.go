// Package auth Streamer 连接鉴权：短时效 HMAC 签名 stream_ticket 与 Bearer 双凭证，
// 校验通过后返回连接身份 (user_id)，由 handler 强制校验会话归属。
package auth

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"ihub-agents/shared/httpx"
)

type Identity struct {
	UserID    string `json:"user_id"`
	SessionID string `json:"session_id,omitempty"`
	Exp       int64  `json:"exp,omitempty"`
}

// Error 鉴权分类错误，区分 401 无效凭证、403 越权、502 上游故障。
type Error struct {
	HTTPStatus int
	Code       int
	Message    string
}

func (e *Error) Error() string {
	return fmt.Sprintf("auth error status=%d code=%d: %s", e.HTTPStatus, e.Code, e.Message)
}

// SignTicket 签发短时效 stream_ticket：base64url(payload).base64url(hmac_sha256)。
func SignTicket(secret string, id Identity) (string, error) {
	if secret == "" {
		return "", errors.New("empty stream ticket secret")
	}
	if id.Exp == 0 {
		id.Exp = time.Now().Add(2 * time.Minute).Unix()
	}
	payload, err := json.Marshal(id)
	if err != nil {
		return "", err
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(payload)
	sig := mac.Sum(nil)
	return base64.RawURLEncoding.EncodeToString(payload) + "." + base64.RawURLEncoding.EncodeToString(sig), nil
}

// VerifyTicket 校验票据签名与有效期。
func VerifyTicket(secret, ticket string) (Identity, error) {
	if secret == "" {
		return Identity{}, errors.New("empty stream ticket secret")
	}
	parts := strings.Split(strings.TrimSpace(ticket), ".")
	if len(parts) != 2 {
		return Identity{}, errors.New("malformed ticket")
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return Identity{}, errors.New("malformed ticket payload")
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return Identity{}, errors.New("malformed ticket signature")
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(payload)
	if !hmac.Equal(sig, mac.Sum(nil)) {
		return Identity{}, errors.New("ticket signature mismatch")
	}
	var id Identity
	if err := json.Unmarshal(payload, &id); err != nil {
		return Identity{}, errors.New("invalid ticket claims")
	}
	if id.Exp > 0 && time.Now().Unix() > id.Exp {
		return Identity{}, errors.New("ticket expired")
	}
	if id.UserID == "" {
		return Identity{}, errors.New("ticket identity incomplete")
	}
	return id, nil
}

// BearerValidator 通过 Auth 服务校验 Authorization Bearer（Session Token / API Key）。
type BearerValidator interface {
	Validate(ctx context.Context, bearer string) (Identity, error)
}

type HTTPBearerValidator struct {
	BaseURL string
	Env     string
	Client  *http.Client
}

func (v *HTTPBearerValidator) Validate(ctx context.Context, bearer string) (Identity, error) {
	if strings.TrimSpace(v.BaseURL) == "" {
		return Identity{}, &Error{HTTPStatus: http.StatusBadGateway, Code: 10003, Message: "auth upstream not configured"}
	}
	payload := map[string]any{}
	if strings.HasPrefix(bearer, "ihub_") {
		payload["api_key"] = bearer
	} else {
		payload["session_token"] = bearer
	}
	body, _ := json.Marshal(payload)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(v.BaseURL, "/")+"/internal/auth/validate", bytes.NewReader(body))
	if err != nil {
		return Identity{}, &Error{HTTPStatus: http.StatusInternalServerError, Code: 50000, Message: "build auth request failed"}
	}
	req.Header.Set("Content-Type", "application/json")
	token, err := httpx.SignInternalToken(v.Env)
	if err != nil {
		return Identity{}, &Error{HTTPStatus: http.StatusInternalServerError, Code: 50000, Message: "sign internal token failed"}
	}
	req.Header.Set(httpx.InternalTokenHeader, token)
	client := v.Client
	if client == nil {
		client = &http.Client{Timeout: 5 * time.Second}
	}
	resp, err := client.Do(req)
	if err != nil {
		return Identity{}, &Error{HTTPStatus: http.StatusBadGateway, Code: 10003, Message: "auth upstream unavailable"}
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))

	var env struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
		Data    struct {
			UserID string `json:"user_id"`
		} `json:"data"`
	}
	decodeErr := json.Unmarshal(raw, &env)

	if resp.StatusCode >= 500 {
		return Identity{}, &Error{HTTPStatus: http.StatusBadGateway, Code: 10003, Message: "auth upstream unavailable"}
	}
	if resp.StatusCode == http.StatusForbidden || env.Code == 11003 {
		msg := env.Message
		if msg == "" {
			msg = "forbidden"
		}
		return Identity{}, &Error{HTTPStatus: http.StatusForbidden, Code: 11003, Message: msg}
	}
	if resp.StatusCode != http.StatusOK || decodeErr != nil || env.Code != 0 {
		return Identity{}, &Error{HTTPStatus: http.StatusUnauthorized, Code: 11001, Message: "invalid bearer"}
	}
	if env.Data.UserID == "" {
		return Identity{}, &Error{HTTPStatus: http.StatusUnauthorized, Code: 11001, Message: "auth identity incomplete"}
	}
	return Identity{UserID: env.Data.UserID}, nil
}

// StaticValidator 测试/本地替身。
type StaticValidator struct {
	Identities map[string]Identity
}

func (v *StaticValidator) Validate(_ context.Context, bearer string) (Identity, error) {
	id, ok := v.Identities[bearer]
	if !ok {
		return Identity{}, &Error{HTTPStatus: http.StatusUnauthorized, Code: 11001, Message: "invalid bearer"}
	}
	return id, nil
}
