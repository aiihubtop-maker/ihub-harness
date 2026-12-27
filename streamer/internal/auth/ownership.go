package auth

import (
	"context"
	"net/http"
	"net/url"
	"strings"
	"time"

	"ihub-agents/shared/httpx"
)

// SessionOwnershipChecker 向状态事实源 DialogManager 校验会话归属，Streamer 不维护归属副本。
type SessionOwnershipChecker interface {
	CheckSession(ctx context.Context, id Identity, sessionID string) (bool, error)
}

type HTTPSessionChecker struct {
	BaseURL string
	Env     string
	Client  *http.Client
}

func (c *HTTPSessionChecker) CheckSession(ctx context.Context, id Identity, sessionID string) (bool, error) {
	base := strings.TrimRight(c.BaseURL, "/")
	if base == "" {
		return false, &Error{HTTPStatus: http.StatusBadGateway, Code: 10003, Message: "dialog manager upstream not configured"}
	}
	client := c.Client
	if client == nil {
		client = &http.Client{Timeout: 3 * time.Second}
	}
	target := base + "/internal/dialog/sessions/" + url.PathEscape(sessionID) + "/messages"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return false, &Error{HTTPStatus: http.StatusInternalServerError, Code: 50000, Message: "build ownership request failed"}
	}
	req.Header.Set("X-User-Id", id.UserID)
	token, err := httpx.SignInternalToken(c.Env)
	if err != nil {
		return false, &Error{HTTPStatus: http.StatusInternalServerError, Code: 50000, Message: "sign internal token failed"}
	}
	req.Header.Set(httpx.InternalTokenHeader, token)
	resp, err := client.Do(req)
	if err != nil {
		return false, &Error{HTTPStatus: http.StatusBadGateway, Code: 10003, Message: "dialog manager unavailable"}
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK:
		return true, nil
	case http.StatusForbidden, http.StatusNotFound:
		return false, nil
	default:
		return false, &Error{HTTPStatus: http.StatusBadGateway, Code: 10003, Message: "dialog manager unavailable"}
	}
}
