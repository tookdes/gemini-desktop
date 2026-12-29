// SPDX-License-Identifier: MIT
package connector

import (
	"bytes"
	"context"
	"image/jpeg"
	"io"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"gemini-connector/internal/cua"
	"gemini-connector/internal/proto"
	"gemini-connector/internal/tools"
)

// Only the synthetic fixture can service these calls. No credentials, real
// desktops, user MCP configuration or external processes are used.
type mcpDesktopFixture struct {
	*syntheticDesktop
	launched, typed string
}

func (d *mcpDesktopFixture) ActiveWindow(ctx context.Context) (cua.WindowInfo, error) {
	win, err := d.syntheticDesktop.ActiveWindow(ctx)
	win.AppName, win.Class = "Notepad3", "Notepad3"
	win.ExePath, win.ProcessStart = `C:\Program Files\Notepad3\Notepad3.exe`, 123456
	return win, err
}

func (d *mcpDesktopFixture) LaunchApp(ctx context.Context, app string) (cua.WindowInfo, error) {
	d.launched = app
	return d.ActiveWindow(ctx)
}
func (d *mcpDesktopFixture) TypeText(ctx context.Context, text string) error {
	d.typed = text
	return ctx.Err()
}
func desktopCall(t *testing.T, name string, params any) *proto.FunctionCall {
	t.Helper()
	args, err := proto.StructFromMap(map[string]any{"server_name": tools.DesktopMCPName, "tool_name": name, "arguments": params})
	if err != nil {
		t.Fatal(err)
	}
	return &proto.FunctionCall{ID: "mock", Name: "execute_mcp", Args: args}
}

func TestDesktopMCPCatalogAndExecution(t *testing.T) {
	var logs bytes.Buffer
	w, d, requests := setupVisual(t, &logs)
	w.sessions.toolLogDetail = "full"
	w.mcp.SetConfigPath(filepath.Join(t.TempDir(), "none.json"))
	backend := &mcpDesktopFixture{syntheticDesktop: d}
	c := &w.computerUse
	c.newBackend = func() (cua.Backend, error) { return backend, nil }
	initial, err := w.ipcServer.OnCUA("CUA_START_MCP", testOwner, "", false)
	if err != nil || !initial.MCP || initial.Listed {
		t.Fatal(initial, err)
	}
	ctx := &toolStream{Context: context.Background(), acctSeq: w.tokens.AcctSeq(), opened: toolOrder.Add(1)}
	meta := tools.ExecContext{AccountKey: testOwner, ChatID: "c_abc"}
	list := &proto.FunctionCall{Name: "list_mcp"}
	results := w.sessions.executeFunctionCalls(ctx, meta, []*proto.FunctionCall{list})
	raw, err := proto.Marshal(results[0])
	if err != nil {
		t.Fatal(err)
	}
	var catalog proto.FunctionResponse
	if err := proto.Unmarshal(raw, &catalog); err != nil {
		t.Fatal(err)
	}
	entries := catalog.Response.AsMap()["servers"].([]any)
	if len(entries) != 1 {
		t.Fatal("no desktop entry")
	}
	srv := entries[0].(map[string]any)
	if srv["name"] != tools.DesktopMCPName {
		t.Fatal("wrong server")
	}
	names := map[string]bool{}
	for _, v := range srv["tools"].([]any) {
		tool := v.(map[string]any)
		names[tool["name"].(string)] = true
		if tool["inputSchema"] == nil || tool["toolAnnotations"] == nil {
			t.Fatal("missing schema or annotation")
		}
		props := tool["inputSchema"].(map[string]any)["properties"].(map[string]any)
		switch tool["name"] {
		case "open_app":
			apps := props["app_name"].(map[string]any)["enum"].([]any)
			if !slices.Contains(apps, any("Notepad3")) || len(apps) != 3 {
				t.Fatal(apps)
			}
		case "read_screen":
			if props["expected_app"] == nil {
				t.Fatal("missing process restriction")
			}
		}
	}
	if !names["type"] || !names["open_app"] || !names["read_screen"] || names["set_clipboard"] || names["open_file"] || len(names) != 9 {
		t.Fatal(names)
	}
	status, _ := c.command("CUA_STATUS", testOwner, "", false)
	if !status.Listed || status.OpenChat != meta.ChatID || status.Active || len(requests) != 0 || d.reads.Load() != 0 {
		t.Fatal("catalog listing must not bind or capture")
	}
	for _, fc := range []*proto.FunctionCall{desktopCall(t, "open_file", nil), desktopCall(t, "get_clipboard", nil), desktopCall(t, "type", `{"text":"private input","press_enter":true}`), desktopCall(t, "take_screenshot", `{"save_path":"file"}`)} {
		if w.sessions.executeFunctionCalls(ctx, meta, []*proto.FunctionCall{fc})[0].Response.AsMap()["error"] == nil {
			t.Fatal("unsafe request accepted")
		}
	}
	if len(requests) != 0 || d.reads.Load() != 0 {
		t.Fatal("rejected calls must not bind")
	}
	open := desktopCall(t, "open_app", `{"app_name":"Notepad3"}`)
	done := make(chan []*proto.FunctionResponse, 1)
	go func() { done <- w.sessions.executeFunctionCalls(ctx, meta, []*proto.FunctionCall{open}) }()
	req := visualReceive(t, requests)
	if req.action != "open_app" || d.reads.Load() != 0 || backend.launched != "" {
		t.Fatal("action before route check")
	}
	if _, err := c.command("CUA_DECIDE", testOwner, req.id, true); err != nil {
		t.Fatal(err)
	}
	answer := visualReceive(t, done)[0]
	if answer.Response.AsMap()["error"] != nil || backend.launched != "Notepad3" {
		t.Fatal(answer.Response.AsMap())
	}
	status, _ = c.command("CUA_STATUS", testOwner, "", false)
	if status.OpenChat != "" {
		t.Fatal("continued auto-open after a real request")
	}
	before := d.reads.Load()
	for _, arg := range []string{`{"expected_app":"WrongApp"}`, `{"expected_app":"Notepad3","save_path":"file"}`, `{"expected_app":null}`} {
		rejected := w.sessions.executeFunctionCalls(ctx, meta, []*proto.FunctionCall{desktopCall(t, "read_screen", arg)})[0]
		if rejected.Response.AsMap()["error"] == nil || len(rejected.Attachments) != 0 || d.reads.Load() != before {
			t.Fatal("invalid app guard read the screen")
		}
	}
	read := desktopCall(t, "read_screen", `{"expected_app":"Notepad3"}`)
	write := desktopCall(t, "type", map[string]any{"text": "private input"})
	write.Name = "client:execute_mcp"
	batch := []*proto.FunctionCall{nil, list, read, write}
	results = w.sessions.executeFunctionCalls(ctx, meta, batch)
	w.sessions.guardSensitiveResults(ctx, meta, batch, results)
	if backend.typed != "private input" || len(requests) != 0 || len(results) != 3 {
		t.Fatal("wrong input, requests or response count")
	}
	raw, err = proto.Marshal(results[1])
	if err != nil {
		t.Fatal(err)
	}
	var received proto.FunctionResponse
	if err := proto.Unmarshal(raw, &received); err != nil {
		t.Fatal(err)
	}
	data := received.Response.AsMap()
	if data["server"] != tools.DesktopMCPName || data["tool"] != "read_screen" || !strings.Contains(data["output"].(string), "private label") || len(received.Attachments) != 1 {
		t.Fatal("bad MCP response")
	}
	file := received.Attachments[0].FileRawContents
	if file == nil || file.MimeType != "image/jpeg" {
		t.Fatal("expected inline JPEG only")
	}
	if _, err := jpeg.Decode(bytes.NewReader(file.FileBytes)); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(logs.String(), "private") {
		t.Fatal("desktop input or result leaked to logs")
	}
	c.stop()
	w.sessions.guardSensitiveResults(ctx, meta, batch, results)
	if results[0].Response.AsMap()["servers"] == nil {
		t.Fatal("ordinary list response suppressed")
	}
	for _, r := range results[1:] {
		if len(r.Attachments) != 0 || r.Response.AsMap()["output"] != nil || r.Response.AsMap()["error_code"] != "USER_STOPPED" {
			t.Fatal("data escaped revocation")
		}
	}
	if backend.closed.Load() != 1 {
		t.Fatal("missing desktop cleanup")
	}
	if got := w.sessions.executeFunctionCalls(ctx, meta, []*proto.FunctionCall{read})[0]; got.Response.AsMap()["error"] == nil || len(got.Attachments) > 0 {
		t.Fatal("cached call remained usable")
	}
}

func TestDesktopMCPGrantBoundary(t *testing.T) {
	w, d, requests := setupVisual(t, io.Discard)
	w.mcp.SetConfigPath(filepath.Join(t.TempDir(), "none.json"))
	c := &w.computerUse
	ctx := func() *toolStream {
		return &toolStream{Context: context.Background(), acctSeq: w.tokens.AcctSeq(), opened: toolOrder.Add(1)}
	}
	meta := tools.ExecContext{AccountKey: testOwner, ChatID: "c_abc"}
	deny := func(stream *toolStream, m tools.ExecContext) {
		t.Helper()
		if c.DesktopVisible(stream, m, false) {
			t.Fatal("unexpected catalog")
		}
		got := w.sessions.executeFunctionCalls(stream, m, []*proto.FunctionCall{desktopCall(t, "read_screen", nil)})[0]
		if got.Response.AsMap()["error"] == nil || len(requests) != 0 || d.reads.Load() != 0 {
			t.Fatal("unauthorized desktop access")
		}
	}
	deny(ctx(), meta)
	armVisual(t, w)
	deny(ctx(), meta)
	c.stop()
	old := ctx()
	if _, err := c.command("CUA_START_MCP", testOwner, "", false); err != nil {
		t.Fatal(err)
	}
	deny(old, meta)
	wrong := ctx()
	wrong.acctSeq++
	deny(wrong, meta)
	deny(ctx(), tools.ExecContext{AccountKey: "other", ChatID: "c_abc"})
	stream := ctx()
	if !c.DesktopVisible(stream, meta, false) {
		t.Fatal("explicit MCP choice not effective")
	}
	c.registered(c.grant, "test", &proto.RegisterDeviceResponse{DeviceRegistration: &proto.DeviceRegistration{DesktopInfo: &proto.DesktopDeviceInfo{SupportedClientCapabilities: []int32{492}}}}, nil)
	c.StreamCompleted(stream)
	s, err := c.command("CUA_STATUS", testOwner, "", false)
	if err != nil || !s.NoRequest || s.Retried || s.Active || !s.MCP || s.OpenChat != meta.ChatID {
		t.Fatal(s, err)
	}
}

func TestDesktopMCPFirstLaunchCorrelation(t *testing.T) {
	for _, scenario := range []string{"different-chat", "collision", "expired", "stopped"} {
		t.Run(scenario, func(t *testing.T) {
			w, d, requests := setupVisual(t, io.Discard)
			c := &w.computerUse
			if _, err := c.command("CUA_START_MCP", testOwner, "", false); err != nil {
				t.Fatal(err)
			}
			stream := &toolStream{Context: context.Background(), acctSeq: w.tokens.AcctSeq(), opened: toolOrder.Add(1)}
			meta := tools.ExecContext{AccountKey: testOwner, ChatID: "c_abc"}
			if !c.DesktopVisible(stream, meta, false) {
				t.Fatal("missing catalog")
			}
			switch scenario {
			case "different-chat":
				meta.ChatID = "c_def"
			case "expired":
				c.mu.Lock()
				c.grant.openUntil = time.Now().Add(-time.Second)
				c.mu.Unlock()
			case "stopped":
				c.stop()
			}
			c.DesktopVisible(stream, meta, scenario == "collision")
			s, err := c.command("CUA_STATUS", testOwner, "", false)
			if err != nil || s.OpenChat != "" || s.Active || len(requests) != 0 || d.reads.Load() != 0 {
				t.Fatal("unsafe launch correlation")
			}
		})
	}
}
