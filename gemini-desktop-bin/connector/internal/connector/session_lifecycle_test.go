package connector

import (
	"context"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"gemini-connector/internal/proto"
	"gemini-connector/internal/rpc"
	"gemini-connector/internal/tools"
)

// Exercise the real bidirectional stream, including cancellation while waiting
// for headers or a frame. No account, tool process or upstream access is needed.
func newLifecycleManager(t *testing.T, handle http.HandlerFunc) *SessionManager {
	t.Helper()
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, err := rpc.ReadFrame(r.Body); err != nil {
			t.Errorf("read connect: %v", err)
			return
		}
		w.Header().Set("Content-Type", "application/grpc")
		handle(w, r)
	}))
	srv.Config.Protocols = new(http.Protocols)
	srv.Config.Protocols.SetUnencryptedHTTP2(true)
	srv.Start()
	t.Cleanup(srv.Close)
	client, err := rpc.NewClient(rpc.ClientConfig{Endpoint: srv.URL, Insecure: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.Close)
	return NewSessionManager(SessionManagerConfig{
		Opener:     client.ExecuteRemoteTools,
		DeviceID:   func() string { return "test-device" },
		AuthState:  func() (string, uint64, bool) { return "test-account", 1, true },
		Dispatcher: &tools.Dispatcher{},
		Logger:     log.New(io.Discard, "", 0),
	})
}

func sendLifecycleFrame(t *testing.T, w http.ResponseWriter, msg *proto.ExecuteRemoteToolsResponse) {
	t.Helper()
	data, err := proto.Marshal(msg)
	if err == nil {
		err = rpc.WriteFrame(w, data)
	}
	if err != nil {
		t.Errorf("send frame: %v", err)
		return
	}
	w.(http.Flusher).Flush()
}

func TestSessionTerminalDuringRemovalGrace(t *testing.T) {
	for _, tc := range []struct {
		name string
		msg  *proto.ExecuteRemoteToolsResponse
	}{
		{"complete", &proto.ExecuteRemoteToolsResponse{SessionComplete: &proto.RemoteToolSessionComplete{}}},
		{"no-active", &proto.ExecuteRemoteToolsResponse{ConnectAck: &proto.RemoteToolConnectResponse{Connected: false}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			release := make(chan struct{})
			sm := newLifecycleManager(t, func(w http.ResponseWriter, r *http.Request) {
				select {
				case <-release:
					sendLifecycleFrame(t, w, tc.msg)
				case <-r.Context().Done():
				}
			})
			sm.removeGrace = 5 * time.Second
			sm.noActiveRetries = 0
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			sm.SetDesired(ctx, []string{"gone"})
			sm.SetDesired(ctx, nil)
			close(release)
			sm.Wait()
			if ctx.Err() != nil {
				t.Fatal("session did not exit during grace")
			}
			sm.mu.Lock()
			defer sm.mu.Unlock()
			if len(sm.completed) != 0 || len(sm.failed) != 0 || len(sm.keyGen) != 0 {
				t.Fatalf("retired session still tracked: completed=%v failed=%v generations=%v", sm.completed, sm.failed, sm.keyGen)
			}
		})
	}
}

func TestSessionRegistrationOnlyRetriesUnavailable(t *testing.T) {
	for _, first := range []string{"complete", "no-active"} {
		t.Run(first, func(t *testing.T) {
			var opens atomic.Int32
			sm := newLifecycleManager(t, func(w http.ResponseWriter, r *http.Request) {
				if opens.Add(1) == 1 && first == "no-active" {
					sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{ConnectAck: &proto.RemoteToolConnectResponse{Connected: false}})
					return
				}
				sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{SessionComplete: &proto.RemoteToolSessionComplete{}})
			})
			sm.noActiveRetries = 0
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			sm.SetDesired(ctx, []string{"chat"})
			sm.Wait()
			sm.RetryFailed("registered")
			sm.Reconcile(ctx)
			sm.Wait()
			want := int32(1)
			if first == "no-active" {
				want++
			}
			if ctx.Err() != nil || opens.Load() != want {
				t.Fatalf("opens after registration: got %d, want %d (ctx: %v)", opens.Load(), want, ctx.Err())
			}
		})
	}
}

func TestSessionHandshakeNeedsProgress(t *testing.T) {
	const timeout = 250 * time.Millisecond
	for _, mode := range []string{"no-headers", "unfinished-503", "no-frame", "empty", "metadata", "ack", "tool-first", "complete"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			sm := newLifecycleManager(t, func(w http.ResponseWriter, r *http.Request) {
				switch mode {
				case "no-headers":
				case "unfinished-503":
					w.WriteHeader(http.StatusServiceUnavailable)
					w.(http.Flusher).Flush()
				case "no-frame":
					w.(http.Flusher).Flush()
				case "empty":
					sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{})
				case "complete":
					sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{SessionComplete: &proto.RemoteToolSessionComplete{}})
					return
				default:
					sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{Metadata: &proto.ResponseMetadata{}, ConversationID: "chat"})
					if mode == "ack" {
						sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{ConnectAck: &proto.RemoteToolConnectResponse{Connected: true}})
					} else if mode == "tool-first" {
						sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{ToolCall: &proto.ClientFunctionCallArgs{FunctionCalls: []*proto.FunctionCall{{Name: "ListDir", ID: "1"}}}})
						if _, err := rpc.ReadFrame(r.Body); err != nil {
							t.Errorf("read tool result: %v", err)
							return
						}
					}
				}
				if mode == "ack" || mode == "tool-first" {
					// Once the stream is usable a long idle period must not abort it.
					select {
					case <-time.After(2 * timeout):
						sendLifecycleFrame(t, w, &proto.ExecuteRemoteToolsResponse{SessionComplete: &proto.RemoteToolSessionComplete{}})
					case <-r.Context().Done():
					}
					return
				}
				<-r.Context().Done()
			})
			sm.handshakeTimeout = timeout
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			done, _, _, err := sm.runSingleStream(ctx, &managedSession{key: "test"}, "dev")
			if mode == "ack" || mode == "tool-first" || mode == "complete" {
				if !done || err != nil {
					t.Fatalf("valid stream failed: done=%v error=%v", done, err)
				}
			} else if ctx.Err() != nil || err == nil || !strings.Contains(err.Error(), "handshake timeout") {
				t.Fatalf("want stream handshake timeout, got %v (parent: %v)", err, ctx.Err())
			}
		})
	}
}
