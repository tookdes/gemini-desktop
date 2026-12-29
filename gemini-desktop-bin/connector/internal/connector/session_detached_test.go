// SPDX-License-Identifier: MIT
package connector

import (
	"context"
	"io"
	"log"
	"net/http"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"gemini-connector/internal/proto"
	"gemini-connector/internal/rpc"
)

// Exercise real grace timers under virtual time. The blocked dial gives us
// deterministic control over ACK, dispatch and reply boundaries without a server.
func TestDetachedStreamLifetime(t *testing.T) {
	for _, scenario := range []string{"no-ack", "late-ack", "idle", "in-flight", "adjacent", "fresh", "switch", "reconnect", "abort", "default"} {
		t.Run(scenario, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				ctx, cancel := context.WithCancel(t.Context())
				seq := uint64(1)
				var ends atomic.Int32
				sm := NewSessionManager(SessionManagerConfig{
					Opener: func(ctx context.Context) (*rpc.Stream[*proto.ExecuteRemoteToolsRequest, proto.ExecuteRemoteToolsResponse, *proto.ExecuteRemoteToolsResponse], error) {
						<-ctx.Done()
						return nil, ctx.Err()
					},
					DeviceID:            func() string { return "dev" },
					AuthState:           func() (string, uint64, bool) { return "a", seq, true },
					OnSessionEnd:        func(string) { ends.Add(1) },
					DetachedIdleTimeout: 10 * time.Minute,
					Logger:              log.New(io.Discard, "", 0),
				})
				defer func() { cancel(); sm.Wait() }()
				if scenario == "default" {
					sm.detachedIdleTimeout = 0
				}
				advance := func(d time.Duration) { time.Sleep(d); synctest.Wait() }
				sm.SetDesired(ctx, []string{"chat"})
				synctest.Wait()
				sess := sm.active["chat"]
				if scenario != "no-ack" && scenario != "late-ack" {
					sm.streamActivity(sess, false)
				}
				if scenario == "in-flight" || scenario == "switch" {
					sm.streamActivity(sess, true)
				}
				sm.SetDesired(ctx, nil)
				advance(100 * time.Millisecond)
				switch scenario {
				case "no-ack", "default":
					advance(151 * time.Millisecond)
				case "late-ack", "idle":
					if scenario == "late-ack" {
						sm.streamActivity(sess, false)
					}
					advance(9 * time.Minute)
					sm.SetDesired(ctx, nil)
					sm.streamActivity(sess, false) // duplicate ACK must not renew the idle timer
					if ends.Load() != 0 {
						t.Fatal("connected stream ended early")
					}
					advance(time.Minute)
				case "in-flight":
					advance(25 * time.Minute)
					sm.Reconcile(ctx)
					if ends.Load() != 0 || sm.graceTimer != nil {
						t.Fatal("active tool treated as idle")
					}
					sm.streamActivity(sess, false)
					advance(9 * time.Minute)
					sm.streamActivity(sess, true)
					advance(2 * time.Minute)
					sm.streamActivity(sess, false)
					advance(9 * time.Minute)
					if ends.Load() != 0 {
						t.Fatal("idle clock not restarted after send")
					}
					advance(time.Minute)
				case "adjacent", "fresh":
					if scenario == "fresh" {
						advance(time.Second)
					}
					sm.SetDesired(ctx, []string{"chat"})
					synctest.Wait()
					if (sess == sm.active["chat"]) != (scenario == "adjacent") || sm.active["chat"] == nil {
						t.Fatal("wrong stream selected for follow-up")
					}
					advance(12 * time.Minute)
					if ends.Load() != 0 || sm.graceTimer != nil {
						t.Fatal("stale timer or premature cleanup after handoff")
					}
					return
				case "switch":
					seq++
					sm.Reconcile(ctx)
				case "reconnect":
					sm.ReconnectAll("sleep")
				case "abort":
					sm.AbortAccountAndWait("a")
				}
				synctest.Wait()
				if ends.Load() != 1 || len(sm.active) != 0 || sm.graceTimer != nil {
					t.Fatalf("incomplete cleanup: ends=%d active=%d", ends.Load(), len(sm.active))
				}
			})
		})
	}
}

// Several routing streams may report the same conversation ID. Retiring
// the old stream should not tear down the active chat's command processes.
func TestDetachedOverlappingRoutes(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		ended := make(chan string, 8)
		sm := NewSessionManager(SessionManagerConfig{
			Opener: func(ctx context.Context) (*rpc.Stream[*proto.ExecuteRemoteToolsRequest, proto.ExecuteRemoteToolsResponse, *proto.ExecuteRemoteToolsResponse], error) {
				<-ctx.Done()
				return nil, ctx.Err()
			},
			DeviceID:            func() string { return "device" },
			AuthState:           func() (string, uint64, bool) { return "a", 1, true },
			OnSessionEnd:        func(id string) { ended <- id },
			DetachedIdleTimeout: 10 * time.Minute,
			Logger:              log.New(io.Discard, "", 0),
		})
		defer func() { cancel(); sm.Wait() }()
		sm.SetDesired(ctx, []string{"one"})
		synctest.Wait()
		first := sm.active["one"]
		sm.streamActivity(first, false)
		sm.recordChatID(first, "shared")
		sm.SetDesired(ctx, []string{"two"})
		synctest.Wait()
		second := sm.active["two"]
		sm.streamActivity(second, false)
		sm.recordChatID(second, "shared")
		time.Sleep(11 * time.Minute)
		synctest.Wait()
		if len(ended) != 1 || <-ended != "one" || sm.active["two"] != second {
			t.Fatal("retired route terminated a live conversation")
		}
		sm.SetDesired(ctx, nil)
		time.Sleep(time.Second)
		sm.SetDesired(ctx, []string{"two"})
		synctest.Wait()
		if len(ended) != 0 || sm.active["two"] == second || !sm.active["two"].chatIDs["shared"] {
			t.Fatal("new turn lost ownership of prior commands")
		}
		sm.AbortAccountAndWait("a")
		synctest.Wait()
		if len(ended) != 2 || <-ended != "two" || <-ended != "shared" {
			t.Fatal("missing or duplicate final cleanup")
		}
	})
}

// A real bidirectional RPC can deliver further tools after the web turn has
// disappeared. Neither server completion nor a negative ACK should redial it.
func TestDetachedStreamServerEnd(t *testing.T) {
	for _, end := range []string{"complete", "no-active"} {
		t.Run(end, func(t *testing.T) {
			var opens, ends atomic.Int32
			var clock atomic.Int64
			first := make(chan struct{})
			resume := make(chan struct{})
			sm := newLifecycleManager(t, func(w http.ResponseWriter, r *http.Request) {
				if opens.Add(1) != 1 {
					t.Error("unexpected reconnect")
					return
				}
				for _, id := range []string{"one", "two"} {
					// Tool-first streams are valid even without a separate ConnectAck.
					sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{ToolCall: &proto.ClientFunctionCallArgs{FunctionCalls: []*proto.FunctionCall{{Name: "ListDir", ID: id}}}})
					b, err := rpc.ReadFrame(r.Body)
					var result proto.ExecuteRemoteToolsRequest
					if err != nil || proto.Unmarshal(b, &result) != nil || result.ToolResult == nil || len(result.ToolResult.FunctionResponses) != 1 || result.ToolResult.FunctionResponses[0].ID != id {
						t.Errorf("missing tool reply %s: %v", id, err)
						return
					}
					if id == "one" {
						close(first)
						select {
						case <-resume:
						case <-r.Context().Done():
							return
						}
					}
				}
				if end == "complete" {
					sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{SessionComplete: &proto.RemoteToolSessionComplete{}})
				} else {
					sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{ConnectAck: &proto.RemoteToolConnectResponse{Connected: false}})
				}
			})
			sm.detachedIdleTimeout = 10 * time.Minute
			sm.now = func() time.Time { return time.Unix(clock.Load(), 0) }
			sm.onSessionEnd = func(string) { ends.Add(1) }
			ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
			defer cancel()
			sm.SetDesired(ctx, []string{"chat"})
			select {
			case <-first:
			case <-ctx.Done():
				t.Fatal("no first reply")
			}
			sm.SetDesired(ctx, nil)
			clock.Store(540)
			sm.Reconcile(ctx)
			close(resume)
			sm.Wait()
			if ctx.Err() != nil || opens.Load() != 1 || ends.Load() != 1 || len(sm.completed) != 0 || len(sm.failed) != 0 || sm.graceTimer != nil {
				t.Fatal("detached session did not complete cleanly")
			}
		})
	}
}
