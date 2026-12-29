// SPDX-License-Identifier: MIT
package connector

import (
	"context"
	"io"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	"gemini-connector/internal/proto"
	"gemini-connector/internal/rpc"
)

// A redial keeps a long task alive, not the right to acquire a new grant.
func TestDetachedRedialPredatesNewGrant(t *testing.T) {
	w, d, requests := setupVisual(t, io.Discard)
	var opens atomic.Int32
	var clock atomic.Int64
	ready, release := make(chan struct{}), make(chan struct{})
	loop := newLifecycleManager(t, func(rw http.ResponseWriter, r *http.Request) {
		attempt := opens.Add(1)
		if attempt > 2 {
			t.Error("unexpected third dial")
			return
		}
		rw.Header().Set("Trailer", "Grpc-Status")
		sendLifecycleFrame(t, rw, &proto.ExecuteRemoteToolsResponse{ConnectAck: &proto.RemoteToolConnectResponse{Connected: true}})
		sendLifecycleFrame(t, rw, &proto.ExecuteRemoteToolsResponse{
			ConversationID: "c_abc", ToolCall: &proto.ClientFunctionCallArgs{FunctionCalls: []*proto.FunctionCall{{Name: "client:read_screen", ID: "prior"}}},
		})
		buf, err := rpc.ReadFrame(r.Body)
		var reply proto.ExecuteRemoteToolsRequest
		if err != nil || proto.Unmarshal(buf, &reply) != nil || reply.ToolResult == nil || len(reply.ToolResult.FunctionResponses) != 1 || reply.ToolResult.FunctionResponses[0].Response.AsMap()["error"] == nil {
			t.Error("expected refusal on both transports")
			return
		}
		if attempt == 1 {
			close(ready)
			select {
			case <-release:
			case <-r.Context().Done():
			}
		} else {
			sendLifecycleFrame(t, rw, &proto.ExecuteRemoteToolsResponse{SessionComplete: &proto.RemoteToolSessionComplete{}})
		}
		rw.Header().Set("Grpc-Status", "0")
	})
	sm := w.sessions
	sm.opener, sm.deviceID = loop.opener, loop.deviceID
	sm.now = func() time.Time { return time.Unix(clock.Load(), 0) }
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer func() { cancel(); sm.Wait() }()
	sm.SetDesired(ctx, []string{"old"})
	visualReceive(t, ready)
	sm.SetDesired(ctx, nil)
	clock.Store(120)
	sm.Reconcile(ctx)
	armVisual(t, w)
	close(release)
	sm.Wait()
	if ctx.Err() != nil || opens.Load() != 2 || len(requests) != 0 || d.reads.Load() != 0 {
		t.Fatalf("redials=%d requests=%d reads=%d", opens.Load()-1, len(requests), d.reads.Load())
	}
}

// Hold the first synthetic read at its route check. Premature Web completion
// must not lose the reply, but it must never extend access to the desktop.
func TestWindowsDetachedVisualBoundary(t *testing.T) {
	for _, mode := range []string{"finish", "stop", "switch", "reset"} {
		t.Run(mode, func(t *testing.T) {
			w, d, requests := setupVisual(t, io.Discard)
			result := make(chan *proto.FunctionResponse, 1)
			loop := newLifecycleManager(t, func(rw http.ResponseWriter, r *http.Request) {
				sendLifecycleFrame(t, rw, &proto.ExecuteRemoteToolsResponse{
					ConversationID: "c_abc", ToolCall: &proto.ClientFunctionCallArgs{FunctionCalls: []*proto.FunctionCall{{Name: "client:read_screen", ID: "read"}}},
				})
				buf, err := rpc.ReadFrame(r.Body)
				if err != nil {
					return
				} // account change or explicit reconnect
				var reply proto.ExecuteRemoteToolsRequest
				if proto.Unmarshal(buf, &reply) != nil || reply.ToolResult == nil || len(reply.ToolResult.FunctionResponses) != 1 {
					t.Error("invalid reply")
					return
				}
				result <- reply.ToolResult.FunctionResponses[0]
				sendLifecycleFrame(t, rw, &proto.ExecuteRemoteToolsResponse{SessionComplete: &proto.RemoteToolSessionComplete{}})
			})
			sm := w.sessions
			if sm.detachedIdleTimeout != 10*time.Minute {
				t.Fatal("Windows idle grace missing")
			}
			sm.opener = loop.opener
			sm.deviceID = loop.deviceID
			var seconds atomic.Int64
			sm.now = func() time.Time { return time.Unix(seconds.Load(), 0) }
			ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
			defer func() { cancel(); sm.Wait() }()
			armVisual(t, w)
			sm.SetDesired(ctx, []string{"route"})
			req := visualReceive(t, requests)
			sm.SetDesired(ctx, nil)
			seconds.Store(1800)
			sm.Reconcile(ctx)
			sm.mu.Lock()
			s := sm.active["route"]
			busy := s != nil && s.toolInFlight && s.removeAfter.IsZero()
			sm.mu.Unlock()
			if !busy {
				t.Fatal("Web completion interrupted a pending call")
			}
			switch mode {
			case "finish":
				if _, err := w.computerUse.command("CUA_DECIDE", testOwner, req.id, true); err != nil {
					t.Fatal(err)
				}
			case "stop":
				w.computerUse.stop()
			case "switch":
				w.tokens.Set("other", 0, "acct-2")
				sm.Reconcile(ctx)
			case "reset":
				sm.ReconnectAll("sleep")
			}
			sm.Wait()
			if ctx.Err() != nil {
				t.Fatal("stream did not terminate")
			}
			if mode == "finish" || mode == "stop" {
				data := visualReceive(t, result).Response.AsMap()
				if (data["screenshot"] != nil) != (mode == "finish") {
					t.Fatal("wrong visual result after premature completion")
				}
			}
			if mode != "finish" && d.reads.Load() != 0 {
				t.Fatal("access survived revocation")
			}
		})
	}
}
