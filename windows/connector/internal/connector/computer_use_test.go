// SPDX-License-Identifier: MIT
package connector

import (
	"bytes"
	"context"
	"image"
	"image/jpeg"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"gemini-connector/internal/cua"
	"gemini-connector/internal/ipc"
	"gemini-connector/internal/proto"
	"gemini-connector/internal/rpc"
	"gemini-connector/internal/tools"
)

// No delegate to a live desktop. Unexpected actions fail the test via the nil
// embedded interface. All the pixels and accessibility data here are synthetic.
type syntheticDesktop struct {
	cua.Backend
	reads, closed atomic.Int32
	started       chan struct{}
}

func (d *syntheticDesktop) SelfPIDs() map[int]bool                          { return nil }
func (d *syntheticDesktop) CheckScreenLocked(context.Context) (bool, error) { return false, nil }
func (d *syntheticDesktop) ActiveWindow(context.Context) (cua.WindowInfo, error) {
	return cua.WindowInfo{ID: 1, PID: 2, AppName: "Sample", Rect: image.Rect(0, 0, 48, 32)}, nil
}
func (d *syntheticDesktop) IsFocusedPassword(context.Context) (bool, error)      { return false, nil }
func (d *syntheticDesktop) IsPasswordAt(context.Context, int, int) (bool, error) { return false, nil }
func (d *syntheticDesktop) WalkWindowA11y(context.Context, cua.WindowInfo) ([]cua.A11yNode, error) {
	return []cua.A11yNode{{Role: "button", Name: "private label", Rect: image.Rect(1, 1, 24, 16), Enabled: true}}, nil
}
func (d *syntheticDesktop) Capture(ctx context.Context) (cua.CaptureData, error) {
	d.reads.Add(1)
	if d.started != nil {
		close(d.started)
		<-ctx.Done()
		return cua.CaptureData{}, ctx.Err()
	}
	r := image.Rect(0, 0, 48, 32)
	return cua.CaptureData{Image: image.NewRGBA(r), Bounds: r}, nil
}
func (d *syntheticDesktop) Close() error { d.closed.Add(1); return nil }

const testOwner = "acct-1"

type testApproval struct{ id, account, chat, action string }

func setupVisual(t *testing.T, out io.Writer) (*windowsConnector, *syntheticDesktop, chan testApproval) {
	t.Helper()
	w, err := newWindowsConnector(t.TempDir(), log.New(out, "", 0))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { w.computerUse.stop(); w.close() })
	w.tokens.Set("synthetic", 0, testOwner)
	d := new(syntheticDesktop)
	w.computerUse.newBackend = func() (cua.Backend, error) { return d, nil }
	requests := make(chan testApproval, 2)
	w.computerUse.request = func(id, account, chat, action string) bool {
		requests <- testApproval{id, account, chat, action}
		return true
	}
	return w, d, requests
}
func armVisual(t *testing.T, w *windowsConnector) {
	t.Helper()
	r, err := w.ipcServer.OnCUA("CUA_START", testOwner, "", false)
	if err != nil || !r.Enabled || r.Active || r.ExpiresAt != 0 {
		t.Fatalf("start=%+v err=%v", r, err)
	}
}
func visualReceive[T any](t *testing.T, ch <-chan T) T {
	t.Helper()
	select {
	case value := <-ch:
		return value
	case <-time.After(4 * time.Second):
		t.Fatal("timed out waiting for Computer Use")
		var zero T
		return zero
	}
}

// Run the real authenticated bidirectional stream against loopback HTTP/2.
// Includes the raw capability number, Robin image wire encoding and stream EOF.
func TestVisualToolLoopback(t *testing.T) {
	var logs bytes.Buffer
	w, d, requests := setupVisual(t, &logs)
	w.sessions.toolLogDetail = "full"
	c := &w.computerUse
	owner := deviceAuth{accountKey: testOwner, acctSeq: w.tokens.AcctSeq()}
	if caps, grant := c.capabilities(nil, owner); len(caps) != 0 || grant != nil {
		t.Fatal("advertised by default")
	}
	advertised := make(chan bool, 1)
	responses := make(chan *proto.ExecuteRemoteToolsRequest, 1)
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if r.URL.Path == rpc.MethodRegister {
			frame, err := rpc.ReadFrame(r.Body)
			var register proto.RegisterDeviceRequest
			if err != nil || proto.Unmarshal(frame, &register) != nil || register.DesktopDeviceInfo == nil {
				t.Error("invalid registration")
				rw.WriteHeader(http.StatusBadRequest)
				return
			}
			advertised <- slices.Contains(register.DesktopDeviceInfo.SupportedClientCapabilities, int32(492))
			rw.Header().Set("Content-Type", "application/grpc")
			rw.Header().Set("Trailer", "Grpc-Status")
			buf, err := proto.Marshal(&proto.RegisterDeviceResponse{DeviceRegistration: &proto.DeviceRegistration{DesktopInfo: &proto.DesktopDeviceInfo{
				DeviceID: register.DesktopDeviceInfo.DeviceID, SupportedClientCapabilities: register.DesktopDeviceInfo.SupportedClientCapabilities,
			}}})
			if err != nil || rpc.WriteFrame(rw, buf) != nil {
				t.Error("registration reply failed")
			}
			rw.Header().Set("Grpc-Status", "0")
			return
		}
		read := func() *proto.ExecuteRemoteToolsRequest {
			b, err := rpc.ReadFrame(r.Body)
			var req proto.ExecuteRemoteToolsRequest
			if err != nil || proto.Unmarshal(b, &req) != nil {
				t.Errorf("invalid request: %v", err)
				return nil
			}
			return &req
		}
		write := func(resp *proto.ExecuteRemoteToolsResponse) {
			b, err := proto.Marshal(resp)
			if err != nil || rpc.WriteFrame(rw, b) != nil {
				t.Errorf("write frame: %v", err)
			}
			rw.(http.Flusher).Flush()
		}
		first := read()
		if first == nil || first.Connect == nil || first.Connect.SessionRoutingKey != "route" {
			t.Error("missing connect")
			return
		}
		rw.Header().Set("Content-Type", "application/grpc")
		rw.Header().Set("Trailer", "Grpc-Status")
		args, _ := proto.StructFromMap(map[string]any{"text": "private argument"})
		write(&proto.ExecuteRemoteToolsResponse{ConversationID: "c_123", ToolCall: &proto.ClientFunctionCallArgs{FunctionCalls: []*proto.FunctionCall{{Name: "client:read_screen", ID: "call-1", Args: args}}}})
		responses <- read()
		write(&proto.ExecuteRemoteToolsResponse{SessionComplete: &proto.RemoteToolSessionComplete{}})
		rw.Header().Set("Grpc-Status", "0")
	}))
	server.EnableHTTP2 = true
	server.StartTLS()
	defer server.Close()
	client, err := rpc.NewClient(rpc.ClientConfig{Endpoint: server.URL, TLSConfig: server.Client().Transport.(*http.Transport).TLSClientConfig, TokenProvider: w.tokens})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	w.rpcClient.Close()
	w.rpcClient = client
	w.sessions.opener = client.ExecuteRemoteTools
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	checkRegistration := func(want bool) {
		t.Helper()
		if err := w.registerDeviceOnce(ctx); err != nil {
			t.Fatal(err)
		}
		if visualReceive(t, advertised) != want {
			t.Fatalf("capability 492: expected enabled=%v", want)
		}
	}
	checkRegistration(false)
	armVisual(t, w)
	checkRegistration(true)
	if status, err := c.command("CUA_STATUS", testOwner, "", false); err != nil || status.Registration != "confirmed" || status.Retried {
		t.Fatal("registration acknowledgement not reflected in shell status", status, err)
	}
	if caps, grant := c.capabilities(nil, deviceAuth{}); len(caps) != 0 || grant != nil {
		t.Fatal("advertised to wrong account")
	}
	done := make(chan bool, 1)
	go func() {
		completed, _, _, err := w.sessions.runSingleStream(ctx, &managedSession{key: "route", acctKey: testOwner, acctSeq: owner.acctSeq}, "local-device")
		done <- completed && err == nil
	}()
	req := visualReceive(t, requests)
	if len(req.id) != 32 || req.chat != "c_123" || req.account != testOwner || req.action != "read_screen" || d.reads.Load() != 0 {
		t.Fatal("invalid first-call consent")
	}
	if _, err := c.command("CUA_DECIDE", testOwner, "wrong", true); err == nil {
		t.Fatal("stale nonce")
	}
	if _, err := c.command("CUA_DECIDE", "acct-2", req.id, true); err == nil {
		t.Fatal("foreign approval")
	}
	if status, err := c.command("CUA_DECIDE", testOwner, req.id, true); err != nil || !status.Active {
		t.Fatalf("decision: %v %v", status, err)
	}
	if _, err := c.command("CUA_DECIDE", testOwner, req.id, true); err == nil {
		t.Fatal("nonce replay")
	}
	res := visualReceive(t, responses)
	if res == nil || res.ToolResult == nil || len(res.ToolResult.FunctionResponses) != 1 {
		t.Fatal("missing tool result")
	}
	f := res.ToolResult.FunctionResponses[0]
	m := f.Response.AsMap()
	img, ok := m["screenshot"].(*proto.RobinImage)
	if f.ID != "call-1" || f.Name != "client:read_screen" || !ok || img.Value == nil || m["success"] != "true" || m["platform"] != "windows" || !strings.Contains(m["accessibility_tree"].(string), "private label") {
		t.Fatalf("bad result: %v", m["error"])
	}
	if _, err := jpeg.Decode(bytes.NewReader(img.Value.Content)); err != nil {
		t.Fatal(err)
	}
	if !visualReceive(t, done) {
		t.Fatal("stream failed")
	}
	caps, _ := c.capabilities(nil, owner)
	if enabled, err := c.command("CUA_STATUS", testOwner, "", false); err != nil || !enabled.Enabled || enabled.Active || enabled.Retried || len(caps) != 1 || d.closed.Load() != 0 {
		t.Fatal("clean turn boundary should preserve the grant, not the active stream")
	}
	checkRegistration(true)
	c.stop()
	checkRegistration(false)
	if strings.Contains(logs.String(), "private") || strings.Contains(logs.String(), "screenshot") {
		t.Fatal("tool data leaked to logs")
	}
}

func TestVisualRegistrationStateAndRetry(t *testing.T) {
	w, d, requests := setupVisual(t, io.Discard)
	c := &w.computerUse
	changes := 0
	c.changed = func() { changes++ }
	owner := deviceAuth{accountKey: testOwner, acctSeq: w.tokens.AcctSeq()}
	status := func() ipc.CUAStatus {
		s, err := c.command("CUA_STATUS", testOwner, "", false)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	turn := func(seq uint64) *toolStream {
		return &toolStream{Context: context.Background(), acctSeq: seq, opened: toolOrder.Add(1)}
	}
	early := turn(owner.acctSeq)
	armVisual(t, w)
	initial := status()
	if initial.Registration != "pending" || changes != 1 {
		t.Fatal(initial, changes)
	}
	_, grant := c.capabilities(nil, owner)
	ack := func(id string, caps ...int32) *proto.RegisterDeviceResponse {
		return &proto.RegisterDeviceResponse{DeviceRegistration: &proto.DeviceRegistration{DesktopInfo: &proto.DesktopDeviceInfo{DeviceID: id, SupportedClientCapabilities: caps}}}
	}
	c.StreamCompleted(turn(owner.acctSeq)) // registration still pending
	c.registered(grant, "device", nil, nil)
	if status().Registration != "submitted" {
		t.Fatal("missing echo must remain unconfirmed")
	}
	c.registered(grant, "device", ack("other", 492), nil)
	if status().Registration != "submitted" {
		t.Fatal("wrong device")
	}
	c.registered(grant, "device", ack("device", 379, 451), nil)
	if status().Registration != "missing" {
		t.Fatal("omitted 492")
	}
	c.StreamCompleted(early)
	c.StreamCompleted(turn(owner.acctSeq + 1))
	if changes != 1 || status().Retried {
		t.Fatal("unrelated stream triggered registration")
	}
	c.StreamCompleted(turn(owner.acctSeq))
	if s := status(); changes != 2 || !s.Retried || s.Registration != "pending" || s.ExpiresAt != initial.ExpiresAt {
		t.Fatal("missing one-shot recovery", s, changes)
	}
	c.registered(grant, "device", ack("device", 492), nil)
	c.StreamCompleted(turn(owner.acctSeq))
	if s := status(); changes != 2 || !s.Retried || s.Registration != "confirmed" || s.Active || len(requests) != 0 || d.reads.Load() != 0 {
		t.Fatal("repeated registration or unintended action", s, changes)
	}
	c.stop()
	armVisual(t, w)
	c.registered(grant, "device", ack("device", 492), nil)
	if s := status(); s.Retried || s.Registration != "pending" {
		t.Fatal("stale reply certified a new grant", s)
	}
	_, current := c.capabilities(nil, owner)
	c.registered(current, "device", nil, context.DeadlineExceeded)
	if status().Registration != "failed" {
		t.Fatal("missing failure")
	}
}

func TestVisualToolMultipleTurns(t *testing.T) {
	w, d, requests := setupVisual(t, io.Discard)
	armVisual(t, w)
	c := &w.computerUse
	initial, _ := c.command("CUA_STATUS", testOwner, "", false)
	meta := tools.ExecContext{AccountKey: testOwner, ChatID: "c_abc"}
	var previous string
	for turn := range 2 {
		base, cancel := context.WithCancel(context.Background())
		t.Cleanup(cancel)
		stream := &toolStream{Context: base, acctSeq: w.tokens.AcctSeq(), opened: toolOrder.Add(1)}
		if turn == 1 && c.claim(stream, tools.ExecContext{AccountKey: testOwner, ChatID: "c_other"}, "read_screen", false) != nil {
			t.Fatal("grant followed another conversation")
		}
		answer := make(chan tools.ToolResult, 1)
		go func() { answer <- c.execute(stream, meta, "read_screen", nil) }()
		req := visualReceive(t, requests)
		if req.id == previous || req.chat != meta.ChatID || d.reads.Load() != int32(turn*2) {
			t.Fatal("missing per-stream route check")
		}
		if _, err := c.command("CUA_DECIDE", testOwner, req.id, true); err != nil {
			t.Fatal(err)
		}
		if visualReceive(t, answer).Data["screenshot"] == nil || c.execute(stream, meta, "take_screenshot", nil).Data["screenshot"] == nil || len(requests) != 0 {
			t.Fatal("tool calls should share a verified stream")
		}
		previous = req.id
		c.StreamCompleted(stream)
		cancel()
		status, err := c.command("CUA_STATUS", testOwner, "", false)
		if err != nil || !status.Enabled || status.Active || status.ExpiresAt != initial.ExpiresAt || c.AllowResult(stream, meta) {
			t.Fatalf("turn boundary: %+v, %v", status, err)
		}
	}
	c.stop()
	if d.closed.Load() != 1 || d.reads.Load() != 4 {
		t.Fatal("expected one desktop session and four captures")
	}
}

func TestVisualSwitchHasNoDeadlineAndRearmRejectsOldStreams(t *testing.T) {
	w, d, requests := setupVisual(t, io.Discard)
	c := &w.computerUse
	armVisual(t, w)
	c.mu.Lock()
	first := c.grant
	c.mu.Unlock()
	if _, limited := first.ctx.Deadline(); limited {
		t.Fatal("grant must not have an absolute timeout")
	}
	if s, err := c.command("CUA_STATUS", testOwner, "", false); err != nil || !s.Enabled || s.ExpiresAt != 0 {
		t.Fatal("healthy heartbeat lost after long idle", s, err)
	}
	stream := func() *toolStream {
		return &toolStream{Context: context.Background(), acctSeq: w.tokens.AcctSeq(), opened: toolOrder.Add(1)}
	}
	old := stream()
	meta := tools.ExecContext{AccountKey: testOwner, ChatID: "c_abc"}
	for i := range 2 {
		ctx := old
		if i == 1 {
			if _, err := c.command("CUA_STOP", testOwner, "", false); err != nil {
				t.Fatal(err)
			}
			if _, err := c.command("CUA_START_MCP", testOwner, "", false); err != nil {
				t.Fatal(err)
			}
			if d.closed.Load() != 1 || first.ctx.Err() == nil || first.dispatcher == c.grant.dispatcher || c.AllowResult(old, meta) {
				t.Fatal("previous conversation or window survived rearm")
			}
			meta.ChatID = "c_def"
			if c.DesktopVisible(old, meta, false) || c.claim(old, meta, "read_screen", false) != nil || c.claim(old, meta, "read_screen", true) != nil {
				t.Fatal("pre-stop stream rebound")
			}
			ctx = stream()
			if !c.DesktopVisible(ctx, meta, false) {
				t.Fatal("new conversation missing catalog")
			}
		}
		answer := make(chan tools.ToolResult, 1)
		go func() { answer <- c.run(ctx, meta, "read_screen", nil, i == 1) }()
		req := visualReceive(t, requests)
		if req.chat != meta.ChatID || d.reads.Load() != int32(i) {
			t.Fatal("missing independent route check")
		}
		if _, err := c.command("CUA_DECIDE", testOwner, req.id, true); err != nil {
			t.Fatal(err)
		}
		if visualReceive(t, answer).Data["screenshot"] == nil {
			t.Fatal("missing capture")
		}
	}
}

func TestVisualToolRevocation(t *testing.T) {
	for _, how := range []string{"deny", "stop", "switch", "watchdog", "disconnect", "timeout", "during-capture", "before-send"} {
		t.Run(how, func(t *testing.T) {
			w, d, requests := setupVisual(t, io.Discard)
			c := &w.computerUse
			if how == "during-capture" {
				d.started = make(chan struct{})
			}
			base, cancel := context.WithCancel(context.Background())
			defer cancel()
			ctx := &toolStream{Context: base, acctSeq: w.tokens.AcctSeq(), opened: toolOrder.Add(1)}
			meta := tools.ExecContext{AccountKey: testOwner, ChatID: "c_abc"}
			call := func(ctx context.Context, info tools.ExecContext) []*proto.FunctionResponse {
				return w.sessions.executeFunctionCalls(ctx, info, []*proto.FunctionCall{{Name: "take_screenshot"}})
			}
			if call(ctx, meta)[0].Response.AsMap()["error"] == nil {
				t.Fatal("not disabled by default")
			}
			armVisual(t, w)
			ctx.opened = toolOrder.Add(1)
			if _, err := c.command("CUA_START", testOwner, "", false); err == nil {
				t.Fatal("renewed grant")
			}
			if call(&toolStream{Context: base}, meta)[0].Response.AsMap()["error"] == nil {
				t.Fatal("wrong account generation")
			}
			answers := make(chan []*proto.FunctionResponse, 1)
			go func() { answers <- call(ctx, meta) }()
			req := visualReceive(t, requests)
			if d.reads.Load() != 0 {
				t.Fatal("captured without permission")
			}
			var result []*proto.FunctionResponse
			switch how {
			case "deny":
				_, _ = c.command("CUA_DECIDE", testOwner, req.id, false)
			case "stop":
				_, _ = c.command("CUA_STOP", "", "", false)
			case "switch":
				w.tokens.Set("other", 0, "acct-2")
				w.tokens.Set("again", 0, testOwner)
			case "watchdog", "timeout":
				c.mu.Lock()
				switch how {
				case "watchdog":
					c.grant.heartbeat = time.Time{}
				case "timeout":
					c.grant.decideBy = time.Time{}
				}
				c.mu.Unlock()
			case "disconnect":
				cancel()
			case "during-capture", "before-send":
				if _, err := c.command("CUA_DECIDE", testOwner, req.id, true); err != nil {
					t.Fatal(err)
				}
				if how == "during-capture" {
					visualReceive(t, d.started)
				} else {
					result = visualReceive(t, answers)
					if result[0].Response.AsMap()["screenshot"] == nil {
						t.Fatal("no synthetic screenshot")
					}
					if call(&toolStream{Context: base, acctSeq: ctx.acctSeq}, meta)[0].Response.AsMap()["error"] == nil || call(ctx, tools.ExecContext{AccountKey: testOwner, ChatID: "other"})[0].Response.AsMap()["error"] == nil {
						t.Fatal("grant crossed stream/chat boundary")
					}
				}
				c.stop()
			}
			if result == nil {
				result = visualReceive(t, answers)
			}
			w.sessions.guardSensitiveResults(ctx, meta, []*proto.FunctionCall{{Name: "take_screenshot"}}, result)
			m := result[0].Response.AsMap()
			if m["error"] == nil || m["screenshot"] != nil || d.closed.Load() != 1 {
				t.Fatalf("revocation failed: %v closes=%d", m["error"], d.closed.Load())
			}
			if how != "before-send" && how != "during-capture" && d.reads.Load() != 0 {
				t.Fatal("unapproved capture")
			}
		})
	}
}
