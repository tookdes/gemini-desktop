package connector

import (
	"context"
	"slices"
	"testing"
	"testing/synctest"
	"time"

	"gemini-connector/internal/rpc"
)

func TestRegistrationWarmsPooledConnection(t *testing.T) {
	if defaultRegisterHeartbeat != 4*time.Minute {
		t.Fatalf("registration heartbeat = %s; keep it below the 5-minute online window", defaultRegisterHeartbeat)
	}
}

func TestDeviceRegistrarStatusGeneration(t *testing.T) {
	unauthorized := &rpc.StatusError{Code: rpc.CodeUnauthenticated}
	unavailable := &rpc.StatusError{Code: rpc.CodeUnavailable}
	for _, tc := range []struct {
		name       string
		newAccount string // if nonempty, deliver a new token during the first RPC
		firstErr   error
		wantFirst  string
	}{
		{"switch during failure", "B", unauthorized, ""},
		{"switch during success", "B", nil, ""},
		{"refresh during failure", "A", unauthorized, ""},
		{"refresh during success", "A", nil, "registered"},
		{"current failure", "", unavailable, "registration-failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				tokens := NewTokenSink(nil)
				var events []string
				calls := 0
				reg := NewDeviceRegistrar(RegistrarConfig{
					HasValidToken:  tokens.HasValidToken,
					AcctGen:        tokens.AcctSeq,
					AuthGen:        tokens.SetSeq,
					OnAuthErrorSeq: tokens.MarkInvalidIfSeq,
					RegisterFn: func(context.Context) error {
						calls++
						if calls == 1 {
							if tc.newAccount != "" {
								tokens.Set("new", 0, tc.newAccount)
							}
							return tc.firstErr
						}
						return nil
					},
					OnRegistered:     func(string) { events = append(events, "registered") },
					OnRegisterFailed: func() { events = append(events, "registration-failed") },
				})
				tokens.SetCallbacks(nil, func(string, uint64) { reg.Trigger("account_switch") }, reg.Trigger)
				go reg.Run(ctx)
				tokens.Set("original", 0, "A")
				synctest.Wait()
				time.Sleep(defaultRegisterDebounce)
				synctest.Wait()
				var want []string
				if tc.wantFirst != "" {
					want = append(want, tc.wantFirst)
				}
				if calls != 1 || !tokens.HasValidToken() || !slices.Equal(events, want) {
					t.Fatalf("initial registration: calls=%d valid=%v events=%v, want %v", calls, tokens.HasValidToken(), events, want)
				}
				// A replacement account or a failed RPC must register again
				// promptly, without waiting for the next heartbeat.
				wantCalls := 1
				if tc.wantFirst != "registered" {
					want = append(want, "registered")
					wantCalls++
				}
				time.Sleep(defaultRetryBase)
				synctest.Wait()
				if calls != wantCalls || !slices.Equal(events, want) {
					t.Fatalf("after retry: calls=%d events=%v, want %d %v", calls, events, wantCalls, want)
				}
				time.Sleep(defaultRegisterHeartbeat - defaultRegisterDebounce - defaultRetryBase - time.Second)
				synctest.Wait()
				if calls != wantCalls {
					t.Fatalf("unexpected registration before heartbeat: %d calls", calls)
				}
				time.Sleep(time.Second)
				synctest.Wait()
				if calls != wantCalls+1 || !slices.Equal(events, append(want, "registered")) {
					t.Fatalf("missing heartbeat: calls=%d events=%v", calls, events)
				}
			})
		})
	}
}
