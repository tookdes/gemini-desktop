package rpc

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"gemini-connector/internal/proto"
)

func TestResolveEndpoint(t *testing.T) {
	cases := []struct {
		env    string
		server string
		want   string
		err    bool
	}{
		{"", "", "robinfrontend-pa.googleapis.com:443", false},
		{"prod", "", "robinfrontend-pa.googleapis.com:443", false},
		{"preprod", "", "preprod-robinfrontend-pa.googleapis.com:443", false},
		{"staging", "", "staging-robinfrontend-pa.sandbox.googleapis.com:443", false},
		{"autopush", "", "autopush-robinfrontend-pa.sandbox.googleapis.com:443", false},
		{"staging", "localhost:8443", "localhost:8443", false},
		{"invalid", "", "", true},
	}
	for _, tc := range cases {
		got, err := ResolveEndpoint(tc.env, tc.server)
		if tc.err && err == nil {
			t.Fatalf("ResolveEndpoint(%q, %q) expected error", tc.env, tc.server)
		}
		if !tc.err && (err != nil || got != tc.want) {
			t.Fatalf("ResolveEndpoint(%q, %q) = (%q, %v), want %q", tc.env, tc.server, got, err, tc.want)
		}
	}
}

func TestUnaryHeadersAndRegisterDevice(t *testing.T) {
	var gotAuth, gotAPIKey, gotBundle, gotPath string

	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotAPIKey = r.Header.Get("X-Goog-Api-Key")
		gotBundle = r.Header.Get("X-Ios-Bundle-Identifier")
		gotPath = r.URL.Path

		frame, err := ReadFrame(r.Body)
		if err != nil {
			t.Errorf("server ReadFrame: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var req proto.RegisterDeviceRequest
		if err := proto.Unmarshal(frame, &req); err != nil {
			t.Errorf("server Unmarshal: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if req.DeviceInfo == nil || req.DeviceInfo.AppVersion != "1.8.0" {
			t.Errorf("unexpected AppVersion: %#v", req.DeviceInfo)
		}

		resp := &proto.RegisterDeviceResponse{
			FCMToken: req.FCMToken,
		}
		rb, _ := proto.Marshal(resp)
		w.Header().Set("Content-Type", "application/grpc")
		w.Header().Set("Trailer", "Grpc-Status, Grpc-Message")
		w.WriteHeader(http.StatusOK)
		_ = WriteFrame(w, rb)
		w.Header().Set("Grpc-Status", "0")
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	defer srv.Close()

	client, err := NewClient(ClientConfig{
		Endpoint:      srv.URL,
		TLSConfig:     srv.Client().Transport.(*http.Transport).TLSClientConfig,
		TokenProvider: StaticTokenProvider("ya29.test-token"),
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer client.Close()

	resp, err := client.RegisterDevice(context.Background(), &proto.RegisterDeviceRequest{
		FCMToken:   "dev-1",
		DeviceInfo: &proto.DeviceInfo{AppVersion: "1.8.0"},
	})
	if err != nil {
		t.Fatalf("RegisterDevice: %v", err)
	}
	if resp.FCMToken != "dev-1" {
		t.Fatalf("unexpected FCMToken: %q", resp.FCMToken)
	}
	const wantRegisterPath = "/assistant.mobile.robin.notify.GeminiNotifyService/RegisterDevice"
	if gotPath != wantRegisterPath {
		t.Fatalf("unexpected path: got %q want %q", gotPath, wantRegisterPath)
	}
	if gotAuth != "Bearer ya29.test-token" {
		t.Fatalf("unexpected Authorization header: %q", gotAuth)
	}
	if gotAPIKey != "" || gotBundle != "" {
		t.Fatalf("forbidden macOS/iOS headers sent: api=%q bundle=%q", gotAPIKey, gotBundle)
	}
}

func TestExecuteRemoteToolsStreamAndUnauthenticated(t *testing.T) {
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Bearer expired" {
			w.Header().Set("Content-Type", "application/grpc")
			w.Header().Set("Grpc-Status", "16")
			w.Header().Set("Grpc-Message", "token expired")
			w.WriteHeader(http.StatusOK)
			return
		}
		const wantExecPath = "/assistant.mobile.robin.notify.GeminiNotifyService/ExecuteRemoteTools"
		if r.URL.Path != wantExecPath {
			t.Errorf("unexpected stream path: got %q want %q", r.URL.Path, wantExecPath)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		f1, err := ReadFrame(r.Body)
		if err != nil {
			t.Errorf("read connect frame: %v", err)
			return
		}
		var req1 proto.ExecuteRemoteToolsRequest
		if err := proto.Unmarshal(f1, &req1); err != nil || req1.Connect == nil {
			t.Errorf("expected Connect request, got %#v (%v)", req1, err)
			return
		}
		w.Header().Set("Content-Type", "application/grpc")
		w.Header().Set("Trailer", "Grpc-Status")
		w.WriteHeader(http.StatusOK)
		ack, _ := proto.Marshal(&proto.ExecuteRemoteToolsResponse{
			ConnectAck: &proto.RemoteToolConnectResponse{Connected: true, SessionID: "sess-1"},
		})
		_ = WriteFrame(w, ack)
		if fl, ok := w.(http.Flusher); ok {
			fl.Flush()
		}

		f2, err := ReadFrame(r.Body)
		if err != nil {
			t.Errorf("read result frame: %v", err)
			return
		}
		var req2 proto.ExecuteRemoteToolsRequest
		if err := proto.Unmarshal(f2, &req2); err != nil || req2.ToolResult == nil {
			t.Errorf("expected ToolResult, got %#v (%v)", req2, err)
			return
		}
		done, _ := proto.Marshal(&proto.ExecuteRemoteToolsResponse{
			SessionComplete: &proto.RemoteToolSessionComplete{},
		})
		_ = WriteFrame(w, done)
		w.Header().Set("Grpc-Status", "0")
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	defer srv.Close()

	badClient, err := NewClient(ClientConfig{
		Endpoint:      srv.URL,
		TLSConfig:     srv.Client().Transport.(*http.Transport).TLSClientConfig,
		TokenProvider: StaticTokenProvider("expired"),
	})
	if err != nil {
		t.Fatalf("NewClient bad: %v", err)
	}
	defer badClient.Close()
	_, err = badClient.RegisterDevice(context.Background(), &proto.RegisterDeviceRequest{})
	if !IsAuthError(err) {
		t.Fatalf("expected IsAuthError, got %v", err)
	}

	okClient, err := NewClient(ClientConfig{
		Endpoint:      srv.URL,
		TLSConfig:     srv.Client().Transport.(*http.Transport).TLSClientConfig,
		TokenProvider: StaticTokenProvider("valid"),
	})
	if err != nil {
		t.Fatalf("NewClient ok: %v", err)
	}
	defer okClient.Close()

	stream, err := okClient.ExecuteRemoteTools(context.Background())
	if err != nil {
		t.Fatalf("ExecuteRemoteTools: %v", err)
	}
	defer stream.Close()

	if err := stream.Send(&proto.ExecuteRemoteToolsRequest{
		Connect: &proto.RemoteToolConnectRequest{SessionRoutingKey: "rk-1", DeviceID: "dev-1"},
	}); err != nil {
		t.Fatalf("Send connect: %v", err)
	}
	m1, err := stream.Recv()
	if err != nil || m1.ConnectAck == nil || !m1.ConnectAck.Connected {
		t.Fatalf("Recv connect ack = (%#v, %v)", m1, err)
	}

	rs, _ := proto.RobinStructFromMap(map[string]any{"output": "ok"})
	if err := stream.Send(&proto.ExecuteRemoteToolsRequest{
		ToolResult: &proto.ClientFunctionCallResult{
			FunctionResponses: []*proto.FunctionResponse{{Name: "ListDir", ID: "1", Response: rs}},
		},
	}); err != nil {
		t.Fatalf("Send result: %v", err)
	}
	m2, err := stream.Recv()
	if err != nil || m2.SessionComplete == nil {
		t.Fatalf("Recv session complete = (%#v, %v)", m2, err)
	}
	_, err = stream.Recv()
	if err != io.EOF {
		t.Fatalf("expected EOF on stream end, got %v", err)
	}
}

func TestClientCloseDropsConnectionForNextCall(t *testing.T) {
	var mu sync.Mutex
	remotes := make(map[string]bool)

	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		remotes[r.RemoteAddr] = true
		mu.Unlock()
		_, _ = ReadFrame(r.Body)
		rb, _ := proto.Marshal(&proto.RegisterDeviceResponse{FCMToken: "ok"})
		w.Header().Set("Content-Type", "application/grpc")
		w.Header().Set("Trailer", "Grpc-Status")
		w.WriteHeader(http.StatusOK)
		_ = WriteFrame(w, rb)
		w.Header().Set("Grpc-Status", "0")
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	defer srv.Close()

	client, err := NewClient(ClientConfig{
		Endpoint:      srv.URL,
		TLSConfig:     srv.Client().Transport.(*http.Transport).TLSClientConfig,
		TokenProvider: StaticTokenProvider("tok"),
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer client.Close()

	if _, err := client.RegisterDevice(context.Background(), &proto.RegisterDeviceRequest{}); err != nil {
		t.Fatalf("first RegisterDevice: %v", err)
	}
	client.Close()
	if _, err := client.RegisterDevice(context.Background(), &proto.RegisterDeviceRequest{}); err != nil {
		t.Fatalf("second RegisterDevice after Close: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(remotes) != 2 {
		t.Fatalf("expected 2 distinct TCP connections after Close(), got %d (%v)", len(remotes), remotes)
	}
}

func TestClientConfiguresHTTP2Keepalive(t *testing.T) {
	for _, tc := range []struct {
		name     string
		insecure bool
	}{
		{name: "https", insecure: false},
		{name: "h2c", insecure: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client, err := NewClient(ClientConfig{
				Endpoint: "example.com:443",
				Insecure: tc.insecure,
			})
			if err != nil {
				t.Fatalf("NewClient: %v", err)
			}
			defer client.Close()

			tr, ok := client.httpClient().Transport.(*http.Transport)
			if !ok {
				t.Fatalf("expected *http.Transport, got %T", client.httpClient().Transport)
			}
			if tr.HTTP2 == nil {
				t.Fatal("expected Transport.HTTP2 to be configured")
			}
			if tr.HTTP2.SendPingTimeout != http2SendPingTimeout {
				t.Fatalf("SendPingTimeout = %v, want %v", tr.HTTP2.SendPingTimeout, http2SendPingTimeout)
			}
			if tr.HTTP2.SendPingTimeout < 5*time.Minute {
				t.Fatalf("SendPingTimeout = %v, want >= 5m to avoid gRPC too_many_pings", tr.HTTP2.SendPingTimeout)
			}
			if tr.HTTP2.PingTimeout != http2PingTimeout {
				t.Fatalf("PingTimeout = %v, want %v", tr.HTTP2.PingTimeout, http2PingTimeout)
			}
			if !tc.insecure && tr.IdleConnTimeout < 5*time.Minute {
				t.Fatalf("IdleConnTimeout = %v, want >= 5m to keep HTTP/2 warm across heartbeats", tr.IdleConnTimeout)
			}
		})
	}
}

func TestListDevicesAndUnregisterDeviceRPC(t *testing.T) {
	var paths []string
	var unregID string
	var unregSurface proto.TargetSurfaceType

	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths = append(paths, r.URL.Path)
		frame, err := ReadFrame(r.Body)
		if err != nil {
			t.Errorf("ReadFrame: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var rb []byte
		switch r.URL.Path {
		case MethodListDevices:
			var req proto.ListDevicesRequest
			if err := proto.Unmarshal(frame, &req); err != nil {
				t.Errorf("Unmarshal ListDevicesRequest: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			rb, _ = proto.Marshal(&proto.ListDevicesResponse{
				Devices: []*proto.RegisteredDevice{
					{
						DeliveryToken: "tok-1",
						DesktopDeviceInfo: &proto.DesktopDeviceInfo{
							DeviceName:          "WORKSTATION",
							DeviceID:            "DEV-1",
							EnableRemoteCommand: true,
							OsType:              proto.DesktopOSTypeWindows,
						},
					},
				},
			})
		case MethodUnregister:
			var req proto.UnregisterDeviceRequest
			if err := proto.Unmarshal(frame, &req); err != nil {
				t.Errorf("Unmarshal UnregisterDeviceRequest: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			unregID = req.DeviceID
			unregSurface = req.TargetSurface
			rb, _ = proto.Marshal(&proto.UnregisterDeviceResponse{})
		default:
			t.Errorf("unexpected RPC path: %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/grpc")
		w.Header().Set("Trailer", "Grpc-Status, Grpc-Message")
		w.WriteHeader(http.StatusOK)
		_ = WriteFrame(w, rb)
		w.Header().Set("Grpc-Status", "0")
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	defer srv.Close()

	client, err := NewClient(ClientConfig{
		Endpoint:      srv.URL,
		TLSConfig:     srv.Client().Transport.(*http.Transport).TLSClientConfig,
		TokenProvider: StaticTokenProvider("ya29.test-token"),
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer client.Close()

	listResp, err := client.ListDevices(context.Background(), &proto.ListDevicesRequest{
		TargetSurfaces: []proto.TargetSurfaceType{proto.TargetSurfaceWindows},
	})
	if err != nil {
		t.Fatalf("ListDevices: %v", err)
	}
	if len(listResp.Devices) != 1 || listResp.Devices[0].DesktopDeviceInfo.DeviceID != "DEV-1" {
		t.Fatalf("unexpected ListDevicesResponse: %#v", listResp)
	}

	if _, err := client.UnregisterDevice(context.Background(), &proto.UnregisterDeviceRequest{
		TargetSurface: proto.TargetSurfaceWindows,
		DeviceID:      "DEV-1",
	}); err != nil {
		t.Fatalf("UnregisterDevice: %v", err)
	}
	if unregID != "DEV-1" || unregSurface != proto.TargetSurfaceWindows {
		t.Fatalf("unexpected unregister params: id=%q surface=%d", unregID, unregSurface)
	}
	if len(paths) != 2 || paths[0] != MethodListDevices || paths[1] != MethodUnregister {
		t.Fatalf("unexpected RPC paths: %v", paths)
	}
}
