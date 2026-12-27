// Package agent 是 DialogManager 内置的无状态智能体运行时（State-in, State-out），
// 支持 master_agent（ReAct 工具循环）与 compact_agent（上下文压缩）。
package agent

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"ihub-agents/dialog-manager/internal/usermodels"
)

// CustomModelConfig 请求透传的用户自定义模型配置（密文 api_key_enc 在真正调用前解密）。
type CustomModelConfig struct {
	ID              string   `json:"id"`
	Provider        string   `json:"provider"`
	ModelID         string   `json:"model_id"`
	ModelName       string   `json:"model_name"`
	BaseURL         string   `json:"base_url"`
	APIKeyEnc       string   `json:"api_key_enc"`
	MaxInputTokens  *int     `json:"max_input_tokens"`
	MaxOutputTokens *int     `json:"max_output_tokens"`
	Thinking        bool     `json:"thinking"`
	Temperature     *float64 `json:"temperature"`
	TopP            *float64 `json:"top_p"`
	TopK            *int     `json:"top_k"`
}

// ResolvedModel 调用 LLM 时生效的模型参数。
type ResolvedModel struct {
	Provider        string
	Endpoint        string
	Model           string
	APIKey          string
	Timeout         time.Duration
	Temperature     *float64
	TopP            *float64
	MaxOutputTokens int
	EnableThinking  *bool
	ReasoningEffort string
}

// ToolCall 表示模型产出的单个工具调用。
type ToolCall struct {
	ID       string           `json:"id"`
	Type     string           `json:"type"`
	Function ToolCallFunction `json:"function"`
}

type ToolCallFunction struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// ModelResponse 是单次模型调用的归一化结果。
type ModelResponse struct {
	Content          string
	ReasoningContent string
	ToolCalls        []ToolCall
	InputTokens      int
	OutputTokens     int
	Model            string
}

// StreamCallback 逐帧接收增量文本/思考内容。
type StreamCallback func(eventType string, payload map[string]any) error

const (
	maxModelResponseBytes = 8 << 20
	maxSSELineBytes       = 4 << 20
)

// ResolveModel 仅从用户端上报并经 DM 解析的自定义 model_config 构建调用参数（不配置默认模型）。
func ResolveModel(
	modelID string,
	custom *CustomModelConfig,
	cipher *usermodels.Cipher,
	defaultTemp float64,
	defaultMaxTokens int,
	enableThinking *bool,
	reasoningEffort string,
) (*ResolvedModel, error) {
	if custom == nil || strings.TrimSpace(custom.ModelID) == "" {
		if strings.TrimSpace(modelID) == "" {
			return nil, errors.New("model_id required: no custom model selected")
		}
		return nil, fmt.Errorf("custom model %q not found", modelID)
	}
	if cipher == nil {
		return nil, errors.New("custom model cipher unavailable")
	}
	apiKey, err := cipher.Decrypt(custom.APIKeyEnc)
	if err != nil {
		return nil, fmt.Errorf("decrypt custom model api_key: %w", err)
	}
	provider := strings.ToLower(strings.TrimSpace(custom.Provider))
	if provider == "" {
		provider = "openai"
	}
	baseURL := strings.TrimRight(strings.TrimSpace(custom.BaseURL), "/")
	endpoint := baseURL
	if provider == "anthropic" {
		if !strings.HasSuffix(endpoint, "/messages") {
			if strings.HasSuffix(endpoint, "/v1") {
				endpoint += "/messages"
			} else {
				endpoint += "/v1/messages"
			}
		}
	} else {
		if !strings.HasSuffix(endpoint, "/chat/completions") {
			if strings.HasSuffix(endpoint, "/v1") {
				endpoint += "/chat/completions"
			} else {
				endpoint += "/v1/chat/completions"
			}
		}
	}
	maxOut := defaultMaxTokens
	if custom.MaxOutputTokens != nil && *custom.MaxOutputTokens > 0 {
		maxOut = *custom.MaxOutputTokens
	}
	temp := defaultTemp
	if custom.Temperature != nil {
		temp = *custom.Temperature
	}
	return &ResolvedModel{
		Provider:        provider,
		Endpoint:        endpoint,
		Model:           strings.TrimSpace(custom.ModelID),
		APIKey:          apiKey,
		Timeout:         60 * time.Second,
		Temperature:     &temp,
		TopP:            custom.TopP,
		MaxOutputTokens: maxOut,
		EnableThinking:  enableThinking,
		ReasoningEffort: reasoningEffort,
	}, nil
}

// CallModel 统一发起 OpenAI 兼容或 Anthropic 模型调用（支持流式增量回调）。
func CallModel(
	ctx context.Context,
	client *http.Client,
	m *ResolvedModel,
	messages []map[string]any,
	tools []map[string]any,
	onDelta StreamCallback,
) (*ModelResponse, error) {
	if client == nil {
		client = &http.Client{}
	}
	callCtx, cancel := context.WithTimeout(ctx, m.Timeout)
	defer cancel()

	if m.Provider == "anthropic" {
		return callAnthropic(callCtx, client, m, messages, tools, onDelta)
	}
	return callOpenAI(callCtx, client, m, messages, tools, onDelta)
}

func callOpenAI(
	ctx context.Context,
	client *http.Client,
	m *ResolvedModel,
	messages []map[string]any,
	tools []map[string]any,
	onDelta StreamCallback,
) (*ModelResponse, error) {
	stream := onDelta != nil
	body := map[string]any{
		"model":    m.Model,
		"messages": messages,
		"stream":   stream,
	}
	if m.Temperature != nil {
		body["temperature"] = *m.Temperature
	}
	if m.TopP != nil {
		body["top_p"] = *m.TopP
	}
	if m.MaxOutputTokens > 0 {
		body["max_tokens"] = m.MaxOutputTokens
	}
	if len(tools) > 0 {
		body["tools"] = tools
	}
	if m.ReasoningEffort != "" && m.ReasoningEffort != "off" {
		body["reasoning_effort"] = m.ReasoningEffort
	}
	if stream {
		body["stream_options"] = map[string]any{"include_usage": true}
	}

	raw, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, m.Endpoint, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if m.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+m.APIKey)
	}
	if stream {
		req.Header.Set("Accept", "text/event-stream")
	}

	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("model request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, fmt.Errorf("model status %d: %s", resp.StatusCode, strings.TrimSpace(string(errBody)))
	}

	if stream && strings.Contains(strings.ToLower(resp.Header.Get("Content-Type")), "text/event-stream") {
		return readOpenAISSE(resp.Body, m.Model, onDelta)
	}
	return readOpenAIJSON(resp.Body, m.Model)
}

func readOpenAIJSON(r io.Reader, fallbackModel string) (*ModelResponse, error) {
	data, err := io.ReadAll(io.LimitReader(r, maxModelResponseBytes))
	if err != nil {
		return nil, err
	}
	var parsed struct {
		Model   string `json:"model"`
		Choices []struct {
			Message struct {
				Content          string     `json:"content"`
				ReasoningContent string     `json:"reasoning_content"`
				ToolCalls        []ToolCall `json:"tool_calls"`
			} `json:"message"`
		} `json:"choices"`
		Usage struct {
			PromptTokens     int `json:"prompt_tokens"`
			CompletionTokens int `json:"completion_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(data, &parsed); err != nil {
		return nil, fmt.Errorf("decode model response: %w", err)
	}
	out := &ModelResponse{
		Model:        firstNonEmpty(parsed.Model, fallbackModel),
		InputTokens:  parsed.Usage.PromptTokens,
		OutputTokens: parsed.Usage.CompletionTokens,
	}
	if len(parsed.Choices) > 0 {
		out.Content = parsed.Choices[0].Message.Content
		out.ReasoningContent = parsed.Choices[0].Message.ReasoningContent
		out.ToolCalls = parsed.Choices[0].Message.ToolCalls
	}
	return out, nil
}

func readOpenAISSE(r io.Reader, fallbackModel string, onDelta StreamCallback) (*ModelResponse, error) {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 64*1024), maxSSELineBytes)

	out := &ModelResponse{Model: fallbackModel}
	var contentBuf, reasoningBuf strings.Builder
	type tcAccum struct {
		id   string
		typ  string
		name string
		args strings.Builder
	}
	tcMap := map[int]*tcAccum{}
	var tcOrder []int

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		payload := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if payload == "" || payload == "[DONE]" {
			continue
		}
		var chunk struct {
			Model   string `json:"model"`
			Choices []struct {
				Delta struct {
					Content          string `json:"content"`
					ReasoningContent string `json:"reasoning_content"`
					ToolCalls        []struct {
						Index    int    `json:"index"`
						ID       string `json:"id"`
						Type     string `json:"type"`
						Function struct {
							Name      string `json:"name"`
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"delta"`
			} `json:"choices"`
			Usage *struct {
				PromptTokens     int `json:"prompt_tokens"`
				CompletionTokens int `json:"completion_tokens"`
			} `json:"usage"`
		}
		if err := json.Unmarshal([]byte(payload), &chunk); err != nil {
			continue
		}
		if chunk.Model != "" {
			out.Model = chunk.Model
		}
		if chunk.Usage != nil {
			out.InputTokens = chunk.Usage.PromptTokens
			out.OutputTokens = chunk.Usage.CompletionTokens
		}
		if len(chunk.Choices) == 0 {
			continue
		}
		d := chunk.Choices[0].Delta
		if d.ReasoningContent != "" {
			reasoningBuf.WriteString(d.ReasoningContent)
			if err := onDelta("token", map[string]any{"thinking": d.ReasoningContent}); err != nil {
				return nil, err
			}
		}
		if d.Content != "" {
			contentBuf.WriteString(d.Content)
			if err := onDelta("token", map[string]any{"text": d.Content}); err != nil {
				return nil, err
			}
		}
		for _, tc := range d.ToolCalls {
			acc, exists := tcMap[tc.Index]
			if !exists {
				acc = &tcAccum{typ: "function"}
				tcMap[tc.Index] = acc
				tcOrder = append(tcOrder, tc.Index)
			}
			if tc.ID != "" {
				acc.id = tc.ID
			}
			if tc.Type != "" {
				acc.typ = tc.Type
			}
			if tc.Function.Name != "" {
				acc.name += tc.Function.Name
			}
			if tc.Function.Arguments != "" {
				acc.args.WriteString(tc.Function.Arguments)
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	out.Content = contentBuf.String()
	out.ReasoningContent = reasoningBuf.String()
	for _, idx := range tcOrder {
		acc := tcMap[idx]
		out.ToolCalls = append(out.ToolCalls, ToolCall{
			ID:   acc.id,
			Type: acc.typ,
			Function: ToolCallFunction{
				Name:      acc.name,
				Arguments: acc.args.String(),
			},
		})
	}
	return out, nil
}

func callAnthropic(
	ctx context.Context,
	client *http.Client,
	m *ResolvedModel,
	messages []map[string]any,
	tools []map[string]any,
	onDelta StreamCallback,
) (*ModelResponse, error) {
	var systemParts []string
	var antMsgs []map[string]any
	for _, msg := range messages {
		role, _ := msg["role"].(string)
		if role == "system" {
			if c, ok := msg["content"].(string); ok && strings.TrimSpace(c) != "" {
				systemParts = append(systemParts, c)
			}
			continue
		}
		antMsgs = append(antMsgs, msg)
	}
	maxTok := m.MaxOutputTokens
	if maxTok <= 0 {
		maxTok = 2048
	}
	body := map[string]any{
		"model":      m.Model,
		"max_tokens": maxTok,
		"messages":   antMsgs,
	}
	if len(systemParts) > 0 {
		body["system"] = strings.Join(systemParts, "\n\n")
	}
	if m.Temperature != nil {
		body["temperature"] = *m.Temperature
	}
	if len(tools) > 0 {
		var antTools []map[string]any
		for _, t := range tools {
			fn, _ := t["function"].(map[string]any)
			if fn == nil {
				continue
			}
			antTools = append(antTools, map[string]any{
				"name":         fn["name"],
				"description":  fn["description"],
				"input_schema": fn["parameters"],
			})
		}
		if len(antTools) > 0 {
			body["tools"] = antTools
		}
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, m.Endpoint, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("anthropic-version", "2023-06-01")
	if m.APIKey != "" {
		req.Header.Set("x-api-key", m.APIKey)
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("anthropic request failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, fmt.Errorf("anthropic status %d: %s", resp.StatusCode, strings.TrimSpace(string(errBody)))
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxModelResponseBytes))
	if err != nil {
		return nil, err
	}
	var parsed struct {
		Model   string `json:"model"`
		Content []struct {
			Type  string         `json:"type"`
			Text  string         `json:"text"`
			ID    string         `json:"id"`
			Name  string         `json:"name"`
			Input map[string]any `json:"input"`
		} `json:"content"`
		Usage struct {
			InputTokens  int `json:"input_tokens"`
			OutputTokens int `json:"output_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(data, &parsed); err != nil {
		return nil, fmt.Errorf("decode anthropic response: %w", err)
	}
	out := &ModelResponse{
		Model:        firstNonEmpty(parsed.Model, m.Model),
		InputTokens:  parsed.Usage.InputTokens,
		OutputTokens: parsed.Usage.OutputTokens,
	}
	var txt strings.Builder
	for _, blk := range parsed.Content {
		switch blk.Type {
		case "text":
			txt.WriteString(blk.Text)
			if onDelta != nil && blk.Text != "" {
				_ = onDelta("token", map[string]any{"text": blk.Text})
			}
		case "tool_use":
			argsBytes, _ := json.Marshal(blk.Input)
			out.ToolCalls = append(out.ToolCalls, ToolCall{
				ID:   blk.ID,
				Type: "function",
				Function: ToolCallFunction{
					Name:      blk.Name,
					Arguments: string(argsBytes),
				},
			})
		}
	}
	out.Content = txt.String()
	return out, nil
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}
