package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode"

	"github.com/gin-gonic/gin"

	"ihub-agents/dialog-manager/internal/session"
	"ihub-agents/dialog-manager/internal/usermodels"
)

const (
	MessageKindCompactSummary = "compact_summary"
	defaultMaxInputTokens     = 128000
	compactThresholdRatio     = 0.90
	compactKeepTailMessages   = 2
	compactMaxToolChars       = 800
	compactMaxSourceChars     = 60000
)

// estimateTextTokens 按中英文混排经验系数估算 Token 数（非 ASCII ~1.5 char/token，ASCII ~4 char/token）。
func estimateTextTokens(text string) int {
	if text == "" {
		return 0
	}
	nonASCII := 0
	ascii := 0
	for _, r := range text {
		if r > unicode.MaxASCII {
			nonASCII++
		} else {
			ascii++
		}
	}
	n := int(float64(nonASCII)/1.5 + float64(ascii)/4.0)
	if n < 1 {
		return 1
	}
	return n + 1
}

// estimateHistoryTokens 估算待传给模型的历史消息 + 当前用户输入总 Token。
func estimateHistoryTokens(history []session.Message, nextInput string) int {
	total := estimateTextTokens(nextInput) + 16
	for _, m := range history {
		if len(m.Interactive) > 0 && m.Interactive[0]["event_key"] == "desktop_tool" {
			continue
		}
		total += 4 + estimateTextTokens(m.Content)
		if m.Role == "assistant" && m.ToolTrace != nil && len(m.ToolTrace.History) > 0 {
			if raw, err := json.Marshal(m.ToolTrace.History); err == nil {
				total += estimateTextTokens(string(raw))
			}
		}
	}
	return total
}

func (h *Handler) resolveMaxInputTokens(ctx context.Context, userID, modelID string) int {
	if modelID != "" && h.models != nil {
		owner := usermodels.Owner{UserID: userID}
		if resolved, err := h.models.ResolveForUserEncrypted(ctx, owner, modelID); err == nil && resolved != nil {
			if resolved.MaxInputTokens != nil && *resolved.MaxInputTokens > 0 {
				return *resolved.MaxInputTokens
			}
		}
	}
	return defaultMaxInputTokens
}

func buildCompactSourceText(msgs []session.Message) string {
	var b strings.Builder
	for _, m := range msgs {
		if len(m.Interactive) > 0 && m.Interactive[0]["event_key"] == "desktop_tool" {
			continue
		}
		content := strings.TrimSpace(m.Content)
		if content == "" && (m.ToolTrace == nil || len(m.ToolTrace.History) == 0) {
			continue
		}
		switch {
		case m.Kind == MessageKindCompactSummary:
			b.WriteString("[上一份摘要]\n")
			b.WriteString(content)
			b.WriteString("\n\n")
		case m.Role == "user":
			b.WriteString("用户：")
			b.WriteString(content)
			b.WriteString("\n\n")
		case m.Role == "assistant":
			b.WriteString("助手：")
			b.WriteString(content)
			b.WriteString("\n")
			if m.ToolTrace != nil && len(m.ToolTrace.History) > 0 {
				if raw, err := json.Marshal(m.ToolTrace.History); err == nil {
					s := string(raw)
					if len(s) > compactMaxToolChars {
						s = s[:compactMaxToolChars] + "...(已截断)"
					}
					b.WriteString("工具记录：")
					b.WriteString(s)
					b.WriteString("\n")
				}
			}
			b.WriteString("\n")
		}
	}
	out := strings.TrimSpace(b.String())
	if len(out) > compactMaxSourceChars {
		out = out[len(out)-compactMaxSourceChars:]
	}
	return out
}

type compactOutcome struct {
	Compacted      bool
	Summary        string
	CompactMessage session.Message
	CompactedCount int
}

// compactSession 调用 AgentPlatform 的 compact_agent 生成摘要，并作为锚点消息落库到当前会话（不删除历史原文）。
func (h *Handler) compactSession(
	ctx context.Context,
	sessID, requestID, userID, modelID string,
	keepTail int,
) (compactOutcome, error) {
	history := h.sessions.HistoryFromLastCompact(sessID)
	if keepTail < 0 {
		keepTail = 0
	}
	if len(history) <= keepTail {
		return compactOutcome{Compacted: false}, nil
	}
	cutoff := len(history) - keepTail
	toCompact := history[:cutoff]
	sourceText := buildCompactSourceText(toCompact)
	if sourceText == "" {
		return compactOutcome{Compacted: false}, nil
	}

	if h.runner == nil {
		return compactOutcome{}, errors.New("platform runner unavailable")
	}

	execCtx := map[string]any{
		"request_id": requestID,
		"session_id": sessID,
		"user_id":    userID,
	}
	payload := map[string]any{
		"request_id":    requestID,
		"run_id":        "cmp_" + requestID,
		"session_id":    sessID,
		"user_id":       userID,
		"response_mode": "sync",
		"target":        "compact_agent",
		"intent":        "compact",
		"input":         sourceText,
		"context":       execCtx,
		"approved":      true,
		"timeout_ms":    45000,
	}
	if modelID != "" && h.models != nil {
		owner := usermodels.Owner{UserID: userID}
		if resolved, err := h.models.ResolveForUserEncrypted(ctx, owner, modelID); err == nil && resolved != nil {
			payload["model_id"] = resolved.ModelID
			execCtx["model_id"] = resolved.ModelID
			payload["model_config"] = map[string]any{
				"id":                resolved.ID,
				"provider":          resolved.Provider,
				"model_id":          resolved.ModelID,
				"model_name":        resolved.ModelName,
				"base_url":          resolved.BaseURL,
				"api_key_enc":       resolved.APIKeyEnc,
				"max_input_tokens":  resolved.MaxInputTokens,
				"max_output_tokens": resolved.MaxOutputTokens,
				"thinking":          false,
				"temperature":       0.2,
			}
		} else if modelID != "" {
			payload["model_id"] = modelID
		}
	}

	body, err := json.Marshal(payload)
	if err != nil {
		return compactOutcome{}, err
	}
	data, err := h.runner.Execute(ctx, body, requestID, nil)
	if err != nil {
		return compactOutcome{}, fmt.Errorf("compact_agent execute failed: %w", err)
	}
	outMap, _ := data["output"].(map[string]any)
	summary := strings.TrimSpace(strOf(outMap, "reply"))
	if summary == "" {
		return compactOutcome{}, errors.New("compact_agent returned empty summary")
	}

	msg := h.sessions.Append(sessID, session.Message{
		Role:      "system",
		Kind:      MessageKindCompactSummary,
		Content:   summary,
		RequestID: requestID,
		CreatedAt: time.Now(),
	})
	return compactOutcome{
		Compacted:      true,
		Summary:        summary,
		CompactMessage: msg,
		CompactedCount: len(toCompact),
	}, nil
}

// maybeAutoCompact 在上下文估算 Token 达到当前模型 max_input_tokens 的 90% 时自动触发压缩；
// 失败仅记录告警日志，绝不阻塞主对话。
func (h *Handler) maybeAutoCompact(
	ctx context.Context,
	sessID, requestID, userID, modelID, nextInput string,
) []session.Message {
	history := h.sessions.HistoryFromLastCompact(sessID)
	maxInput := h.resolveMaxInputTokens(ctx, userID, modelID)
	est := estimateHistoryTokens(history, nextInput)
	threshold := int(float64(maxInput) * compactThresholdRatio)
	if est < threshold || len(history) <= compactKeepTailMessages {
		return history
	}
	h.log.Info("auto compact triggered",
		"request_id", requestID, "session_id", sessID,
		"estimated_tokens", est, "threshold", threshold, "max_input_tokens", maxInput)
	outcome, err := h.compactSession(ctx, sessID, requestID, userID, modelID, compactKeepTailMessages)
	if err != nil {
		h.log.Warn("auto compact failed, continue with existing history",
			"request_id", requestID, "session_id", sessID, "err", err)
		return history
	}
	if !outcome.Compacted {
		return history
	}
	return h.sessions.HistoryFromLastCompact(sessID)
}

func (h *Handler) handleCompactAction(
	c *gin.Context,
	sessID, requestID, userID, modelID string,
) {
	outcome, err := h.compactSession(c.Request.Context(), sessID, requestID, userID, modelID, 0)
	if err != nil {
		envelope(c, http.StatusBadGateway, 13004, "上下文压缩失败: "+err.Error(), gin.H{"session_id": sessID})
		return
	}
	if !outcome.Compacted {
		envelope(c, http.StatusOK, 0, "ok", gin.H{
			"session_id":      sessID,
			"compacted":       false,
			"compacted_count": 0,
			"summary":         "",
		})
		return
	}
	envelope(c, http.StatusOK, 0, "ok", gin.H{
		"session_id":      sessID,
		"compacted":       true,
		"compacted_count": outcome.CompactedCount,
		"summary":         outcome.Summary,
		"compact_message": gin.H{
			"id":         outcome.CompactMessage.ID,
			"message_id": outcome.CompactMessage.ID,
			"role":       outcome.CompactMessage.Role,
			"kind":       outcome.CompactMessage.Kind,
			"content":    outcome.CompactMessage.Content,
			"created_at": outcome.CompactMessage.CreatedAt,
		},
	})
}
