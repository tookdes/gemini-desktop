// SPDX-License-Identifier: MIT
package tools

import (
	"context"
	"encoding/json"
	"strings"

	"gemini-connector/internal/proto"
)

// An in-process MCP catalog entry, never a socket, subprocess or configuration
// file. The name is reserved even while off: a cached call must never be routed
// to a third-party server after consent expires.
const DesktopMCPName = "gemini_desktop_control"

type DesktopMCPProvider interface {
	DesktopVisible(context.Context, ExecContext, bool) bool
	RunDesktop(context.Context, ExecContext, string, map[string]any) ToolResult
}

func isDesktopServer(name string) bool {
	return strings.EqualFold(strings.TrimSpace(name), DesktopMCPName)
}

// Use the same server selector as dispatch, including all supported aliases.
func IsDesktopMCPCall(name string, args map[string]any) bool {
	if canonicalToolName(name) != "ExecuteMcp" {
		return false
	}
	server, _ := ArgString(args, "ServerName", "server_name")
	return isDesktopServer(server)
}

type desktopTool struct {
	name, description string
	writes            bool
	params            []string
}

// Deliberately narrower than the native API. No file access, clipboard,
// exports, shell, arbitrary application paths, or held keys/buttons.
var desktopTools = []desktopTool{
	{"open_app", "Open Notepad, Notepad3 (signed Program Files installation, new blank window) or Calculator. Notepad also recognizes the standard Notepad3 replacement. These choices limit launching only. If foreground=false, focus the new window; do not relaunch.", true, []string{"app_name"}},
	{"read_screen", "Read only the foreground target window: JPEG and controls. For an already open app, use this first instead of open_app. Optionally require its exact process name (e.g. Notepad3) via expected_app. Never switches an existing binding.", false, nil},
	{"take_screenshot", "Capture the foreground target window as a JPEG, without saving it.", false, nil},
	{"read_som", "Read the target window and return numbered visible controls for click_element.", false, nil},
	{"click_element", "Click an element_index from the most recent read_som of this window.", true, []string{"element_index"}},
	{"click", "Left click in the target window. x and y are each normalized to 0..999 over the full returned image.", true, []string{"x", "y"}},
	{"scroll", "Scroll at normalized coordinates x,y (0..999) in the target window.", true, []string{"x", "y", "direction"}},
	{"type", "Type a single line of literal text at the focused control in the target window, without pressing Enter.", true, []string{"text"}},
	{"press_key", "Press a single permitted editing or navigation key, e.g. tab, left, backspace.", true, []string{"key"}},
}

func desktopEntry() map[string]any {
	tools := make([]map[string]any, 0, len(desktopTools))
	for _, t := range desktopTools {
		props := map[string]any{}
		for _, name := range t.params {
			p := map[string]any{"type": "string"}
			switch name {
			case "app_name":
				p["enum"] = []string{"Notepad", "Notepad3", "Calculator"}
			case "direction":
				p["enum"] = []string{"up", "down", "left", "right"}
			case "x", "y":
				p = map[string]any{"type": "integer", "minimum": 0, "maximum": 999}
			case "element_index":
				p = map[string]any{"type": "integer", "minimum": 0}
			}
			props[name] = p
		}
		if t.name == "read_screen" {
			props["expected_app"] = map[string]any{"type": "string", "description": "Optional executable basename, e.g. Notepad3. Not a path or window title."}
		}
		schema := map[string]any{"type": "object", "properties": props, "additionalProperties": false}
		if len(t.params) != 0 {
			schema["required"] = t.params
		}
		tools = append(tools, map[string]any{"name": t.name, "description": t.description, "inputSchema": schema,
			"toolAnnotations": map[string]any{"destructiveHint": t.writes}})
	}
	return map[string]any{"name": DesktopMCPName, "displayName": "Gemini Enhanced Computer Use", "description": "Windows desktop GUI tools enabled for the current account. Start with read_screen or open_app. Actions affect the foreground window and can return screenshots. No shell or Python.", "tools": tools}
}

// Gemini's inline confirmation may show the operation but not its server.
// A colliding name must leave the decision to the user.
func hasExternalOpenApp(entries []any) bool {
	for _, raw := range entries {
		server, ok := raw.(map[string]any)
		if !ok {
			return true
		}
		list, ok := server["tools"].([]map[string]any)
		if !ok {
			return true
		}
		for _, tool := range list {
			name, _ := tool["name"].(string)
			if strings.EqualFold(strings.TrimSpace(name), "open_app") {
				return true
			}
		}
	}
	return false
}

func (d *Dispatcher) listWithDesktop(ctx context.Context, meta ExecContext, filter string, entries []any) ToolResult {
	if entries == nil {
		entries = []any{}
	}
	if (filter == "" || isDesktopServer(filter)) && d.DesktopMCP != nil && d.DesktopMCP.DesktopVisible(ctx, meta, hasExternalOpenApp(entries)) {
		entries = append([]any{desktopEntry()}, entries...)
		all := make([]map[string]any, 0, len(entries))
		for _, entry := range entries {
			all = append(all, entry.(map[string]any))
		}
		enforceListMcpBudget(all, maxListMcpBytes)
	}
	return ToolResult{Data: map[string]any{"servers": entries}}
}

func (d *Dispatcher) executeDesktop(ctx context.Context, meta ExecContext, name string, args map[string]any) ToolResult {
	if d.DesktopMCP == nil {
		return SoftError("Desktop control is unavailable.")
	}
	var spec *desktopTool
	for i := range desktopTools {
		if desktopTools[i].name == name {
			spec = &desktopTools[i]
			break
		}
	}
	if spec == nil {
		return SoftError("Unknown desktop operation. Use list_mcp to check available tools.")
	}
	params, err := parseMcpArguments(args)
	_, expected := params["expected_app"]
	if err != nil || (len(params) != len(spec.params) && !(name == "read_screen" && expected && len(params) == 1)) {
		return SoftError("Invalid desktop arguments; check the tool schema.")
	}
	for _, key := range spec.params {
		if params[key] == nil {
			return SoftError("Missing required parameter: %s", key)
		}
	}
	res := d.DesktopMCP.RunDesktop(ctx, meta, name, params)
	if res.Data == nil || res.Data["error"] != nil {
		return res
	}
	// Use the existing MCP response format. Return images inline only, never
	// upload or write pixels to disk before the send-time revocation check.
	out := map[string]any{}
	for k, v := range res.Data {
		if _, img := v.(*proto.RobinImage); !img {
			out[k] = v
		}
	}
	body, err := json.Marshal(out)
	if err != nil {
		return SoftError("Cannot encode desktop result.")
	}
	result := ToolResult{Data: map[string]any{"server": DesktopMCPName, "tool": name, "output": truncateMcpOutput(string(body), maxMcpOutputBytes)}}
	for _, k := range []string{"screenshot", "screenshot_som"} {
		if img, ok := res.Data[k].(*proto.RobinImage); ok && img != nil && img.Value != nil && len(img.Value.Content) > 0 {
			result.Attachments = append(result.Attachments, ToolAttachment{Name: k + ".jpg", MimeType: "image/jpeg", RawBytes: img.Value.Content})
		}
	}
	return result
}
