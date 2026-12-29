package cua

import (
	"context"
	"errors"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	defaultActionSettleDelay = 120 * time.Millisecond
	defaultWaitSeconds       = 1.0
	maxWaitSeconds           = 25.0
	defaultScrollClicks      = 3
	minScrollClicks          = 1
	maxScrollClicks          = 25
	defaultClickRepeats      = 1
	maxClickRepeats          = 3
)

var knownTools = []string{
	"click",
	"double_click",
	"triple_click",
	"right_click",
	"middle_click",
	"mouse_down",
	"mouse_up",
	"move",
	"drag_and_drop",
	"scroll",
	"type",
	"press_key",
	"key_down",
	"key_up",
	"hotkey",
	"wait",
	"take_screenshot",
	"open_app",
	"open_file",
	"get_clipboard",
	"set_clipboard",
	"read_screen",
	"read_som",
	"click_element",
}

// NormalizeToolName normalizes a raw Gemini function call name matching upstream 1.30.5.
func NormalizeToolName(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.TrimPrefix(s, "client:")
	if strings.HasPrefix(s, "bundled_mcp__") || strings.HasPrefix(s, "custom_local_mcp__") {
		return s
	}
	if idx := strings.LastIndexByte(s, ':'); idx >= 0 {
		s = s[idx+1:]
	}
	return s
}

// IsToolName reports whether raw names one of the 24 CUA tools (1.30.5).
func IsToolName(raw string) bool {
	return slices.Contains(knownTools, NormalizeToolName(raw))
}

// MakeErrorStruct builds the upstream 1.30.5 CUA error payload without screenshot.
func MakeErrorStruct(action, code, msg string) map[string]any {
	return map[string]any{
		"success":    "false",
		"action":     action,
		"error":      msg,
		"error_code": code,
		"platform":   "windows",
	}
}

func parseWaitDuration(args map[string]any) (time.Duration, float64, error) {
	raw, exists := args["seconds"]
	if !exists || raw == nil {
		return time.Duration(defaultWaitSeconds * float64(time.Second)), defaultWaitSeconds, nil
	}
	secs, ok := floatArg(args, "seconds")
	if !ok {
		return 0, 0, &PolicyError{Code: ErrCodeInvalidParams, Message: "seconds must be a finite number"}
	}
	if secs < 0 {
		return 0, 0, &PolicyError{Code: ErrCodeInvalidParams, Message: "seconds must be non-negative"}
	}
	if secs > maxWaitSeconds {
		secs = maxWaitSeconds
	}
	return time.Duration(secs * float64(time.Second)), secs, nil
}

func parseElementIndexArg(args map[string]any) (int, error) {
	var raw any
	var exists bool
	if v, ok := args["element_index"]; ok && v != nil {
		raw, exists = v, true
	} else if v, ok := args["ElementIndex"]; ok && v != nil {
		raw, exists = v, true
	}
	if !exists {
		return 0, &PolicyError{
			Code:    ErrCodeInvalidParams,
			Message: "missing required argument element_index",
		}
	}
	switch v := raw.(type) {
	case int:
		if v < 0 {
			return 0, &PolicyError{Code: ErrCodeInvalidParams, Message: "element_index must be a non-negative integer"}
		}
		return v, nil
	case int32:
		if v < 0 {
			return 0, &PolicyError{Code: ErrCodeInvalidParams, Message: "element_index must be a non-negative integer"}
		}
		return int(v), nil
	case int64:
		if v < 0 {
			return 0, &PolicyError{Code: ErrCodeInvalidParams, Message: "element_index must be a non-negative integer"}
		}
		return int(v), nil
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) || math.Trunc(v) != v || v < 0 {
			return 0, &PolicyError{Code: ErrCodeInvalidParams, Message: "element_index must be a non-negative integer"}
		}
		return int(v), nil
	case string:
		n, err := strconv.Atoi(strings.TrimSpace(v))
		if err != nil || n < 0 {
			return 0, &PolicyError{Code: ErrCodeInvalidParams, Message: "element_index must be a non-negative integer"}
		}
		return n, nil
	default:
		return 0, &PolicyError{Code: ErrCodeInvalidParams, Message: "element_index must be a non-negative integer"}
	}
}

func ctxError(ctx context.Context) error {
	if ctx == nil {
		return nil
	}
	if err := ctx.Err(); err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return &PolicyError{Code: ErrCodeClientTimeout, Message: "computer use action timed out"}
		}
		return &PolicyError{Code: ErrCodeUserStopped, Message: "computer use was stopped"}
	}
	return nil
}

func errResult(action string, err error) map[string]any {
	var pe *PolicyError
	if errors.As(err, &pe) && pe != nil {
		code := pe.Code
		if code == "" {
			code = ErrCodeExecutionFailed
		}
		return MakeErrorStruct(action, code, pe.Message)
	}
	if errors.Is(err, context.Canceled) {
		return MakeErrorStruct(action, ErrCodeUserStopped, "computer use was stopped")
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return MakeErrorStruct(action, ErrCodeClientTimeout, "computer use action timed out")
	}
	return MakeErrorStruct(action, ErrCodeExecutionFailed, "computer use operation failed")
}

func sleepContext(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctxError(ctx)
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctxError(ctx)
	case <-t.C:
		return nil
	}
}

func hasNonNullArg(args map[string]any, key string) bool {
	v, ok := args[key]
	return ok && v != nil
}

func firstStringArg(args map[string]any, keys ...string) (string, bool) {
	for _, k := range keys {
		v, ok := args[k]
		if !ok || v == nil {
			continue
		}
		if s, ok := v.(string); ok {
			return s, true
		}
	}
	return "", false
}

func boolArg(args map[string]any, key string) bool {
	v, ok := args[key]
	if !ok || v == nil {
		return false
	}
	switch x := v.(type) {
	case bool:
		return x
	case string:
		b, err := strconv.ParseBool(strings.TrimSpace(x))
		return err == nil && b
	case float64:
		return x != 0
	case int:
		return x != 0
	default:
		return false
	}
}

func floatArg(args map[string]any, key string) (float64, bool) {
	v, ok := args[key]
	if !ok || v == nil {
		return 0, false
	}
	var f float64
	switch x := v.(type) {
	case float64:
		f = x
	case float32:
		f = float64(x)
	case int:
		f = float64(x)
	case int32:
		f = float64(x)
	case int64:
		f = float64(x)
	case uint:
		f = float64(x)
	case uint64:
		f = float64(x)
	case string:
		parsed, err := strconv.ParseFloat(strings.TrimSpace(x), 64)
		if err != nil {
			return 0, false
		}
		f = parsed
	default:
		return 0, false
	}
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, false
	}
	return f, true
}

func coordArgs(args map[string]any, xKey, yKey string) (int, int, bool) {
	fx, okX := floatArg(args, xKey)
	fy, okY := floatArg(args, yKey)
	if !okX || !okY || fx < 0 || fy < 0 || fx > NormMax || fy > NormMax {
		return 0, 0, false
	}
	return int(math.Round(fx)), int(math.Round(fy)), true
}

func stringListArg(args map[string]any, key string) []string {
	v, ok := args[key]
	if !ok || v == nil {
		return nil
	}
	switch x := v.(type) {
	case []string:
		return x
	case []any:
		out := make([]string, 0, len(x))
		for _, item := range x {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				out = append(out, s)
			} else {
				return nil
			}
		}
		return out
	case string:
		s := strings.TrimSpace(x)
		if s == "" {
			return nil
		}
		if s == "+" {
			return []string{"+"}
		}
		parts := strings.Split(s, "+")
		out := make([]string, 0, len(parts))
		for i := 0; i < len(parts); i++ {
			t := strings.TrimSpace(parts[i])
			if t != "" {
				out = append(out, t)
				continue
			}
			// Preserve literal "+" keys when written as "++" (e.g. "ctrl++", "ctrl+shift++").
			if i+1 < len(parts) && strings.TrimSpace(parts[i+1]) == "" {
				out = append(out, "+")
				i++
			}
		}
		return out
	default:
		return nil
	}
}
