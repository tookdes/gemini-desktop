// SPDX-License-Identifier: MIT
package connector

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"gemini-connector/internal/proto"
	"gemini-connector/internal/rpc"
)

func TestWindowsReportedCapabilities(t *testing.T) {
	caps := BuildCapabilities(windowsNetworkPolicy(), false, false, false, windowsPythonAvailable(), false, false)
	set := make(map[int32]bool, len(caps))
	for _, c := range caps {
		set[c] = true
	}

	// Registration must match the Linux connector for the same host.
	wantPresent := []int32{
		proto.CapabilityCoreA, proto.CapabilityCoreB, proto.CapabilityCoreC,
		proto.CapabilityCoreD, proto.CapabilityCoreE, proto.CapabilityCoreF,
		proto.CapabilityCoreG,
	}
	for _, c := range wantPresent {
		if !set[c] {
			t.Errorf("expected capability %d to be advertised", c)
		}
	}
	if got := windowsNetworkPolicy(); got != proto.NetworkAccessAsk {
		t.Errorf("network policy = %v, want ask (Linux default)", got)
	}
	if set[proto.CapabilityNetworkNever] {
		t.Errorf("capability NetworkNever (%d) must not be advertised", proto.CapabilityNetworkNever)
	}
	if want, got := windowsPythonAvailable(), set[proto.CapabilityPythonTool]; want != got {
		t.Errorf("python capability advertised = %v, want %v", got, want)
	}

	// Subsystems that are off under the default policy stay off.
	mustNotPresent := map[string]int32{
		"full_fs":         proto.CapabilityFullFSAccess,
		"browser":         proto.CapabilityBrowserTools,
		"browser_script":  proto.CapabilityBrowserScriptTools,
		"network_perchat": proto.CapabilityNetworkPerChat,
		"vm_coexistence":  proto.CapabilityVMCoexistence,
	}
	for name, c := range mustNotPresent {
		if set[c] {
			t.Errorf("capability %s (%d) must not be advertised by the default policy", name, c)
		}
	}

	req := BuildRegisterDeviceRequest("device", "name", nil, false, true, windowsNetworkPolicy(), caps, time.Now())
	if req.DesktopDeviceInfo.EnableRemoteCommand != true {
		t.Errorf("EnableRemoteCommand = false, want true (Linux connector registration)")
	}
	if req.DesktopDeviceInfo.Consent.NetworkAccessPolicy != proto.NetworkAccessAsk {
		t.Errorf("registered network policy = %v, want ask", req.DesktopDeviceInfo.Consent.NetworkAccessPolicy)
	}
}

func TestWindowsPythonAvailabilityIsProbed(t *testing.T) {
	got := windowsPythonAvailable()
	ran := false
	for _, bin := range []string{"python", "python3"} {
		if path, err := exec.LookPath(bin); err == nil && exec.Command(path, "--version").Run() == nil {
			ran = true
		}
	}
	if got != ran {
		t.Fatalf("windowsPythonAvailable() = %v, but a real interpreter runs = %v", got, ran)
	}
}

func TestWindowsLoadOrCreateDeviceIDPersists(t *testing.T) {
	path := filepath.Join(t.TempDir(), "device_id")

	id1, err := windowsLoadOrCreateDeviceID(path)
	if err != nil {
		t.Fatalf("first loadOrCreate: %v", err)
	}
	if id1 == "" {
		t.Fatal("device id is empty")
	}
	uuidRe := regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	if !uuidRe.MatchString(id1) {
		t.Fatalf("device id %q is not a v4 UUID", id1)
	}

	id2, err := windowsLoadOrCreateDeviceID(path)
	if err != nil {
		t.Fatalf("second loadOrCreate: %v", err)
	}
	if id1 != id2 {
		t.Fatalf("device id changed between reads: %q != %q", id1, id2)
	}
}

func TestWindowsSandboxAvailable(t *testing.T) {
	// The restricted file-access mode is always available; must agree with
	// tools.FolderStore.ListFolders so the shell does not show it unavailable.
	if !windowsSandboxAvailable() {
		t.Fatal("windowsSandboxAvailable must be true for the restricted file edition")
	}
}

func TestWindowsIsSleepOrStallEnvChange(t *testing.T) {
	cases := map[string]bool{
		"clock_skew(15s)":       true,
		"tick_stall(2s)":        true,
		"clock_skew+tick_stall": true,
		"network_change":        false,
		"":                      false,
	}
	for reason, want := range cases {
		if got := windowsIsSleepOrStallEnvChange(reason); got != want {
			t.Errorf("windowsIsSleepOrStallEnvChange(%q) = %v, want %v", reason, got, want)
		}
	}
}

func TestWindowsDetectSleepWake(t *testing.T) {
	base := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	const interval = 5 * time.Second
	const threshold = 15 * time.Second

	// Normal tick: wall and mono advance together -> no sleep.
	if slept, _ := windowsDetectSleepWake(base, base.Add(interval), 0, interval, interval, threshold); slept {
		t.Fatal("normal tick incorrectly detected as sleep")
	}

	// Wall jumped 60s while mono advanced 5s -> clock skew.
	slept, reason := windowsDetectSleepWake(base, base.Add(55*time.Second), 0, interval, interval, threshold)
	if !slept {
		t.Fatal("clock skew not detected")
	}
	if reason == "" {
		t.Fatal("clock skew reason is empty")
	}

	// Mono stalled beyond interval+threshold -> tick stall.
	if slept, _ := windowsDetectSleepWake(base, base.Add(interval), 0, interval+threshold+time.Second, interval, threshold); !slept {
		t.Fatal("tick stall not detected")
	}
}

func TestWindowsNetworkFingerprint(t *testing.T) {
	ifaces := []windowsNetInterface{
		{Name: "Loopback", Flags: net.FlagUp | net.FlagLoopback, Addrs: []string{"127.0.0.1/8"}},
		{Name: "Down0", Flags: 0, Addrs: []string{"10.0.0.5/24"}},
		{Name: "vEthernet (WSL)", Flags: net.FlagUp, Addrs: []string{"172.20.0.1/20"}},
		{Name: "Ethernet", Flags: net.FlagUp, Addrs: []string{"192.168.1.10/24", "fe80::1/64"}},
		{Name: "WiFi", Flags: net.FlagUp, Addrs: []string{"10.0.0.20/24", "192.168.1.10/24"}},
	}

	fp1 := windowsNetworkFingerprint(ifaces)
	// Order of input must not matter.
	reversed := make([]windowsNetInterface, len(ifaces))
	for i := range ifaces {
		reversed[len(ifaces)-1-i] = ifaces[i]
	}
	fp2 := windowsNetworkFingerprint(reversed)
	if fp1 != fp2 {
		t.Fatalf("fingerprint not deterministic: %q != %q", fp1, fp2)
	}

	// Virtual/loopback/down interfaces must be ignored.
	for _, banned := range []string{"vEthernet", "Loopback", "Down0", "172.20"} {
		if strings.Contains(fp1, banned) {
			t.Fatalf("fingerprint should ignore %q: %q", banned, fp1)
		}
	}
	// Real interfaces must be present.
	for _, want := range []string{"Ethernet", "WiFi", "192.168.1.10", "10.0.0.20"} {
		if !strings.Contains(fp1, want) {
			t.Fatalf("fingerprint missing %q: %q", want, fp1)
		}
	}
}

func TestShouldReconnectImmediately(t *testing.T) {
	unavailable := fmt.Errorf("recv: %w", &rpc.StatusError{Code: rpc.CodeUnavailable})
	for _, tc := range []struct {
		name      string
		connected bool
		uptime    time.Duration
		err       error
		want      bool
	}{
		{"clean close at threshold", true, 5 * time.Second, nil, true},
		{"short stream", true, 5*time.Second - time.Nanosecond, unavailable, false},
		{"closed pipe", true, time.Minute, fmt.Errorf("send tool result: %w", io.ErrClosedPipe), true},
		{"unavailable", true, time.Minute, unavailable, true},
		{"internal", true, time.Minute, fmt.Errorf("recv: %w", &rpc.StatusError{Code: rpc.CodeInternal}), true},
		{"dial failed", false, time.Minute, unavailable, false},
		{"closed before ack", false, time.Minute, nil, false},
		{"unauthenticated", true, time.Minute, &rpc.StatusError{Code: rpc.CodeUnauthenticated}, false},
		{"http auth failure", true, time.Minute, &rpc.StatusError{Code: rpc.CodeInternal, HTTP: http.StatusForbidden}, false},
		{"other error", true, time.Minute, errors.New("unexpected error"), false},
	} {
		if got := shouldReconnectImmediately(tc.connected, tc.uptime, tc.err); got != tc.want {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestWindowsStreamOpenerResetsTransportOnRetryAndError(t *testing.T) {
	var resets, retries int
	var nextErr error
	opener := newWindowsStreamOpener(
		func(ctx context.Context) (*rpc.Stream[*proto.ExecuteRemoteToolsRequest, proto.ExecuteRemoteToolsResponse, *proto.ExecuteRemoteToolsResponse], error) {
			return nil, nextErr
		},
		func() { resets++ },
		func() { retries++ },
		log.New(io.Discard, "", 0),
	)

	// First attempt succeeds: must NOT reset transport or trigger retry callback.
	ctx1, cancel1 := context.WithCancel(context.Background())
	if _, err := opener.Open(ctx1); err != nil {
		t.Fatalf("first open error = %v, want nil", err)
	}
	if resets != 0 || retries != 0 {
		t.Fatalf("first open resets=%d retries=%d, want 0, 0", resets, retries)
	}

	// Retry on the SAME session context: must reset transport and trigger retry callback.
	if _, err := opener.Open(ctx1); err != nil {
		t.Fatalf("retry open error = %v, want nil", err)
	}
	if resets != 1 || retries != 1 {
		t.Fatalf("retry open resets=%d retries=%d, want 1, 1", resets, retries)
	}
	cancel1()

	// New session context with a direct transport error: resets once after error, no retry trigger.
	ctx2, cancel2 := context.WithCancel(context.Background())
	defer cancel2()
	nextErr = errors.New("send connect: EOF")
	if _, err := opener.Open(ctx2); err == nil {
		t.Fatal("expected transport error")
	}
	if resets != 2 || retries != 1 {
		t.Fatalf("transport error resets=%d retries=%d, want 2, 1", resets, retries)
	}

	// New session context canceled: must NOT reset transport.
	ctx3, cancel3 := context.WithCancel(context.Background())
	defer cancel3()
	nextErr = context.Canceled
	if _, err := opener.Open(ctx3); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled err = %v, want context.Canceled", err)
	}
	if resets != 2 || retries != 1 {
		t.Fatalf("canceled resets=%d retries=%d, want 2, 1", resets, retries)
	}
}

func TestWindowsDeviceManagementPartialErrorsAndSelfGuard(t *testing.T) {
	var winDevices []*proto.RegisteredDevice
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		frame, err := rpc.ReadFrame(r.Body)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var req proto.ListDevicesRequest
		if err := proto.Unmarshal(frame, &req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		// Simulate Linux surface failing with gRPC Internal (13).
		if len(req.TargetSurfaces) == 1 && req.TargetSurfaces[0] == proto.TargetSurfaceLinux {
			w.Header().Set("Content-Type", "application/grpc")
			w.Header().Set("Grpc-Status", "13")
			w.Header().Set("Grpc-Message", "linux backend error")
			w.WriteHeader(http.StatusOK)
			return
		}
		var resp proto.ListDevicesResponse
		if len(req.TargetSurfaces) == 1 && req.TargetSurfaces[0] == proto.TargetSurfaceWindows {
			resp.Devices = winDevices
		}
		rb, _ := proto.Marshal(&resp)
		w.Header().Set("Content-Type", "application/grpc")
		w.Header().Set("Trailer", "Grpc-Status")
		w.WriteHeader(http.StatusOK)
		_ = rpc.WriteFrame(w, rb)
		w.Header().Set("Grpc-Status", "0")
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	defer srv.Close()

	tokens := NewTokenSink(log.New(io.Discard, "", 0))
	tokens.Set("ya29.test", time.Now().Add(time.Hour).UnixMilli(), "acct-1")
	client, err := rpc.NewClient(rpc.ClientConfig{
		Endpoint:      srv.URL,
		TLSConfig:     srv.Client().Transport.(*http.Transport).TLSClientConfig,
		TokenProvider: tokens,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer client.Close()

	wc := &windowsConnector{
		log:       log.New(io.Discard, "", 0),
		deviceID:  "DEV-SELF",
		tokens:    tokens,
		rpcClient: client,
	}

	ctx, err := wc.deviceContext("acct-1")
	if err != nil {
		t.Fatal(err)
	}
	// Case 1: One surface fails and other surfaces return 0 devices -> MUST return an error, not an empty list.
	if _, _, partial, err := wc.listRegisteredDevices(ctx); err == nil || len(partial) == 0 {
		t.Fatalf("expected error + partialErrors when a surface fails and 0 devices found, got err=%v partial=%v", err, partial)
	}

	// Case 2: One surface fails while Windows returns a device -> returns device AND non-empty partialErrors.
	winDevices = []*proto.RegisteredDevice{
		{
			DeliveryToken: "tok-self",
			DesktopDeviceInfo: &proto.DesktopDeviceInfo{
				DeviceName: "THIS-PC",
				DeviceID:   "DEV-SELF",
			},
		},
	}
	devs, curID, partial, err := wc.listRegisteredDevices(ctx)
	if err != nil {
		t.Fatalf("unexpected error when partial devices available: %v", err)
	}
	if curID != "DEV-SELF" || len(devs) != 1 || !devs[0].IsCurrent || len(partial) != 1 {
		t.Fatalf("unexpected result: curID=%q devs=%+v partial=%v", curID, devs, partial)
	}

	// Case 3: Unregistering the current active device must be rejected.
	if err := wc.unregisterRegisteredDevice(ctx, "dev-self", int32(proto.TargetSurfaceWindows)); err == nil {
		t.Fatal("expected error when unregistering current active device")
	}
}

func TestDeviceRPCPinsAccountAtDispatch(t *testing.T) {
	tokens := NewTokenSink(log.New(io.Discard, "", 0))
	wc := &windowsConnector{tokens: tokens}
	if _, err := wc.deviceContext(""); !errors.Is(err, errDeviceNotAuthorized) {
		t.Fatalf("signed out: %v", err)
	}
	tokens.Set("initial", 0, "acct-1")
	if _, err := wc.deviceContext("acct-2"); !errors.Is(err, errDeviceAccountChanged) {
		t.Fatalf("stale account: %v", err)
	}
	// The legacy call without account_key is still pinned before the worker starts.
	ctx, err := wc.deviceContext("")
	if err != nil {
		t.Fatal(err)
	}
	tokens.Set("refreshed", 0, "acct-1")
	if token, err := tokens.AccessToken(ctx); err != nil || token != "refreshed" {
		t.Fatalf("same-account refresh: %v", err)
	}
	tokens.Set("other", 0, "acct-2")
	tokens.Set("new", 0, "acct-1")
	if _, err := tokens.AccessToken(ctx); !errors.Is(err, errDeviceAccountChanged) {
		t.Fatalf("previous account session was reused: %v", err)
	}
}

func TestDeviceListLateAuthFailure(t *testing.T) {
	for _, next := range []string{"acct-1", "acct-2"} {
		t.Run(next, func(t *testing.T) {
			started := make(chan struct{}, 3)
			release := make(chan struct{})
			srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = rpc.ReadFrame(r.Body)
				started <- struct{}{}
				select {
				case <-release:
				case <-r.Context().Done():
					return
				}
				w.Header().Set("Content-Type", "application/grpc")
				w.Header().Set("Grpc-Status", "16")
				w.WriteHeader(http.StatusOK)
			}))
			srv.EnableHTTP2 = true
			srv.StartTLS()
			defer srv.Close()

			tokens := NewTokenSink(log.New(io.Discard, "", 0))
			tokens.Set("initial", 0, "acct-1")
			client, err := rpc.NewClient(rpc.ClientConfig{
				Endpoint: srv.URL, TokenProvider: tokens,
				TLSConfig: srv.Client().Transport.(*http.Transport).TLSClientConfig,
			})
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			wc := &windowsConnector{rpcClient: client, tokens: tokens}
			ctx, err := wc.deviceContext("acct-1")
			if err != nil {
				t.Fatal(err)
			}
			result := make(chan error, 1)
			go func() {
				_, _, _, err := wc.listRegisteredDevices(ctx)
				result <- err
			}()
			for range 3 {
				select {
				case <-started:
				case err := <-result:
					t.Fatalf("list finished early: %v", err)
				case <-time.After(windowsDeviceRPCTimeout):
					t.Fatal("list did not send all three requests")
				}
			}
			tokens.Set("fresh", 0, next)
			close(release)
			err = <-result
			if next == "acct-2" && !errors.Is(err, errDeviceAccountChanged) {
				t.Fatalf("account switch returned %v", err)
			}
			if next == "acct-1" && !rpc.IsAuthError(err) {
				t.Fatalf("expected initial request's auth error, got %v", err)
			}
			if !tokens.HasValidToken() || tokens.AccountKey() != next {
				t.Fatal("late response invalidated the fresh token")
			}
		})
	}
}
