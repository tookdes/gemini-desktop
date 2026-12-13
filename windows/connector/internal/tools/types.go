// Package tools implements local filesystem, search, folder, backup, retention,
// and sandboxed command execution tools aligned with Gemini Desktop 1.24.6.
package tools

import (
	"fmt"
	"strconv"
	"strings"

	"gemini-connector/internal/proto"
)

// ExecContext carries per-call execution metadata.
type ExecContext struct {
	ChatID     string
	AccountKey string
}

// ToolAttachment carries an uploaded Scotty blob or inline fallback payload
// attached to a FunctionResponse.
type ToolAttachment struct {
	Name       string
	MimeType   string
	BlobID     string
	FileType   proto.AttachmentBlobFileType
	FileSource proto.FileSource
	CacheKey   string
	RawBytes   []byte
}

// ToolResult holds the structured map returned inside beyond.Struct and optional
// multimodal attachments returned alongside the response.
type ToolResult struct {
	Data        map[string]any
	Attachments []ToolAttachment
}

// SoftError builds a soft ClientFunctionCallResult payload ({"error": msg}).
func SoftError(format string, args ...any) ToolResult {
	return ToolResult{
		Data: map[string]any{
			"error": fmt.Sprintf(format, args...),
		},
	}
}

// ArgString reads the first non-empty string among keys (PascalCase / snake_case aliases).
func ArgString(args map[string]any, keys ...string) (string, bool) {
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

// ArgBool reads a boolean from keys, accepting bool or numeric/string representations.
func ArgBool(args map[string]any, keys ...string) (bool, bool) {
	for _, k := range keys {
		v, ok := args[k]
		if !ok || v == nil {
			continue
		}
		switch x := v.(type) {
		case bool:
			return x, true
		case string:
			if b, err := strconv.ParseBool(strings.TrimSpace(x)); err == nil {
				return b, true
			}
		case float64:
			return x != 0, true
		case int:
			return x != 0, true
		}
	}
	return false, false
}

// ArgInt reads an integer from keys, accepting float64 (Struct numbers), int, int64, or string.
func ArgInt(args map[string]any, keys ...string) (int, bool) {
	for _, k := range keys {
		v, ok := args[k]
		if !ok || v == nil {
			continue
		}
		switch x := v.(type) {
		case int:
			return x, true
		case int64:
			return int(x), true
		case float64:
			return int(x), true
		case string:
			if n, err := strconv.Atoi(strings.TrimSpace(x)); err == nil {
				return n, true
			}
		}
	}
	return 0, false
}

// ArgStringSlice reads a []string from []any, []string, or a single string value.
func ArgStringSlice(args map[string]any, keys ...string) ([]string, bool) {
	for _, k := range keys {
		v, ok := args[k]
		if !ok || v == nil {
			continue
		}
		switch x := v.(type) {
		case []string:
			out := make([]string, len(x))
			copy(out, x)
			return out, true
		case []any:
			out := make([]string, 0, len(x))
			for _, item := range x {
				if s, ok := item.(string); ok {
					out = append(out, s)
				}
			}
			return out, true
		case string:
			if strings.TrimSpace(x) != "" {
				return []string{x}, true
			}
			return []string{}, true
		}
	}
	return nil, false
}
