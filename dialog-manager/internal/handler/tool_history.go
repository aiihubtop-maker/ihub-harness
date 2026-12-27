package handler

import (
	"encoding/json"

	"ihub-agents/dialog-manager/internal/session"
)

// The public output must never carry the private replay messages or their legacy copies.
func takeToolTrace(output map[string]any) *session.ToolTrace {
	raw, ok := output["tool_history"]
	if !ok {
		return nil
	}
	for _, key := range []string{"tool_history", "step_outputs", "executed_args", "tool_output"} {
		delete(output, key)
	}
	// Avoid encoding large tool results twice. Only surface the small public
	// summary onto an allowlist of fields, independently of the private history.
	history, _ := raw.([]any)
	trace := &session.ToolTrace{History: history}
	steps, _ := output["execution_trace"].([]any)
	for _, step := range steps {
		var summary session.ToolStep
		data, err := json.Marshal(step)
		if err != nil || json.Unmarshal(data, &summary) != nil || summary.Name == "" {
			continue
		}
		trace.Steps = append(trace.Steps, summary)
	}
	output["execution_trace"] = trace.Steps
	return trace
}

// takeContextHistory strips the private pre-user context replay list from public output.
func takeContextHistory(output map[string]any) []any {
	if output == nil {
		return nil
	}
	raw, ok := output["context_history"]
	if !ok {
		return nil
	}
	delete(output, "context_history")
	items, _ := raw.([]any)
	if len(items) == 0 {
		return nil
	}
	return items
}

func (h *Handler) attachContextHistory(sessID, userMsgID string, ctxHist []any) {
	if sessID == "" || userMsgID == "" || len(ctxHist) == 0 {
		return
	}
	h.sessions.UpdateMessageRun(sessID, userMsgID, func(m *session.Message) {
		if m.Role != "user" {
			return
		}
		if m.ToolTrace == nil {
			m.ToolTrace = &session.ToolTrace{}
		}
		m.ToolTrace.ContextHistory = ctxHist
	})
}

func masterHistory(history []session.Message) []map[string]any {
	messages := make([]map[string]any, 0, len(history))
	for _, m := range history {
		if len(m.Interactive) > 0 && m.Interactive[0]["event_key"] == "desktop_tool" {
			continue
		}
		if m.Role == "user" && m.ToolTrace != nil && len(m.ToolTrace.ContextHistory) > 0 {
			for _, raw := range m.ToolTrace.ContextHistory {
				cm, ok := raw.(map[string]any)
				if !ok {
					continue
				}
				cp := make(map[string]any, len(cm))
				for k, v := range cm {
					cp[k] = v
				}
				messages = append(messages, cp)
			}
		}
		item := map[string]any{"role": m.Role, "content": m.Content}
		if m.Kind != "" {
			item["kind"] = m.Kind
		}
		if m.Role == "assistant" && m.ToolTrace != nil {
			item["tool_history"] = m.ToolTrace.History
		}
		messages = append(messages, item)
	}
	return messages
}
