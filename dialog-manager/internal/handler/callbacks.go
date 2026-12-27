package handler

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"ihub-agents/dialog-manager/internal/execution"
	"ihub-agents/dialog-manager/internal/platform"
	"ihub-agents/dialog-manager/internal/session"
)

func callbackRating(name string) string {
	switch name {
	case "feedback.up":
		return "up"
	case "feedback.down":
		return "down"
	}
	return ""
}

// A single rating determines both buttons, including legacy feedback actions.
func callbackHistory(ev execution.Event, feedback *session.Feedback) (string, map[string]any) {
	rating := callbackRating(strOf(ev.Payload, "event_name"))
	if ev.Type == "callback" && rating != "" && feedback != nil {
		if feedback.Rating == rating {
			return "succeeded", map[string]any{"rating": rating}
		}
		return "pending", nil
	}
	return ev.Status, ev.Result
}

// Resolve names and metadata from the registered event, never from a client-supplied target.
func callbackSpec(ev execution.Event, kind, name string, input map[string]any) (map[string]any, bool) {
	raw := ev.Payload
	expected := strOf(raw, "event_name")
	data, _ := raw["event_data"].(map[string]any)
	if ev.Type == "callback-func" && expected == "" {
		expected = strOf(raw, "func")
	}
	if kind == "callback-func" {
		return data, ev.Type == kind && expected == name
	}
	switch ev.Type {
	case "callback", "event_input":
		return data, expected == name
	case "event_select":
		selected, ok := input["selected"].(string)
		if !ok {
			return nil, false
		}
		options, _ := raw["options"].([]any)
		for _, opt := range toMapSlice(options) {
			if strOf(opt, "value") != selected {
				continue
			}
			optionName := firstNonEmpty(strOf(opt, "event_name"), expected)
			nested, _ := opt["event_input"].(map[string]any)
			if nested == nil {
				nested, _ = opt["input"].(map[string]any)
			}
			if nested != nil {
				optionName = firstNonEmpty(strOf(nested, "event_name"), optionName)
			}
			merged := withMapValue(data, "selected", selected)
			for _, spec := range []map[string]any{opt, nested} {
				extra, _ := spec["event_data"].(map[string]any)
				for k, v := range extra {
					merged[k] = v
				}
			}
			merged["selected"] = selected
			return merged, name == optionName
		}
	}
	return nil, false
}

func (h *Handler) handleCallbackAction(c *gin.Context, sessID, requestID, userID, idemKey, kind string, act *actionSpec) {
	name := firstNonEmpty(strings.TrimSpace(act.EventKey), strOf(act.Payload, "event_name"))
	if name == "" && kind == "callback-func" {
		name = strOf(act.Payload, "func")
	}
	id := strOf(act.Payload, "event_id")
	if id == "" || name == "" {
		envelope(c, 400, 10001, "callback event id and name required", nil)
		return
	}
	msg, found := h.sessions.FindMessage(sessID, act.TargetID)
	ev, ok := h.runs.Event(id)
	if !found || msg.Role != "assistant" || !ok || msg.RunID == "" || ev.RunID != msg.RunID || ev.SessionID != sessID ||
		ev.UserID != userID {
		envelope(c, 404, 10002, "callback event not found", nil)
		return
	}
	input, _ := act.Payload["event_data"].(map[string]any)
	data, valid := callbackSpec(ev, kind, name, input)
	run := strOf(act.Payload, "run_id")
	if !valid || ev.Blocking || (run != "" && run != ev.RunID) {
		envelope(c, 400, 10001, "callback does not match registered event", nil)
		return
	}
	const target = "master_agent"
	status, _ := callbackHistory(ev, msg.Feedback)
	rating := ""
	if ev.Type == "callback" {
		rating = callbackRating(name)
	}
	if status == "pending" {
		if err := h.forwardCallbackToEngine(requestID, sessID, userID, msg.ID, ev.RunID, id, name, kind, target, data, act.Payload["value"]); err != nil {
			h.log.Warn("callback forward failed", "request_id", requestID, "event_id", id, "err", err)
			envelope(c, http.StatusBadGateway, 15001, "callback unavailable", nil)
			return
		}
		var err error
		if rating != "" {
			_, err = h.sessions.SetFeedback(sessID, msg.ID, rating, "", "")
		} else {
			result := map[string]any{"event_name": name}
			if ev.Type == "event_select" {
				result["selected"] = data["selected"]
			}
			_, _, err = h.runs.CompleteEvent(id, userID, result)
		}
		if err != nil {
			h.log.Error("callback persistence failed", "request_id", requestID, "event_id", id, "err", err)
			envelope(c, 503, 10003, "callback persistence failed", nil)
			return
		}
	} else if status != "succeeded" {
		envelope(c, 409, 13005, "callback unavailable", nil)
		return
	}
	response := map[string]any{"session_id": sessID, "message_id": msg.ID, "status": "callback_dispatched", "event_status": "succeeded", "kind": kind, "target": target, "event_name": name, "event_id": id}
	h.sessions.SaveIdempotent(sessID, idemKey, response)
	envelope(c, 200, 0, "ok", response)
}

func (h *Handler) forwardCallbackToEngine(requestID, sessID, userID, msgID, runID, eventID, eventName, kind, target string, eventData map[string]any, val any) error {
	if h.runner == nil {
		return errors.New("platform runner unavailable")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return h.runner.ForwardCallback(ctx, platform.CallbackRequest{
		RequestID: requestID,
		SessionID: sessID,
		UserID:    userID,
		MessageID: msgID,
		RunID:     runID,
		EventID:   eventID,
		EventName: eventName,
		EventData: eventData,
		Value:     val,
		Kind:      kind,
		Target:    target,
	})
}
