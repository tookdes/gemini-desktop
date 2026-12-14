// SPDX-License-Identifier: MIT
package ipc

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"strings"
	"sync"
	"testing"
	"time"
)

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func TestDeviceListDoesNotBlockSubsequentTokenIPC(t *testing.T) {
	out := &syncBuffer{}
	SetDefaultOutput(out)
	defer SetDefaultOutput(nil)

	listStarted := make(chan struct{})
	releaseList := make(chan struct{})
	tokenDone := make(chan struct{})

	srv, err := Listen("stdio", Hooks{
		OnListDevices: func(context.Context) ([]DeviceEntry, string, []string, error) {
			close(listStarted)
			<-releaseList
			return []DeviceEntry{{DeviceID: "DEV-1", DeviceName: "PC-1"}}, "DEV-1", nil, nil
		},
		OnToken: func(accessToken string, expiresAtMs int64, accountKey string) {
			close(tokenDone)
		},
		Logger: log.New(io.Discard, "", 0),
	})
	if err != nil {
		t.Fatalf("Listen: %v", err)
	}
	defer srv.Close()

	// Dispatch slow LIST_DEVICES; handleMessage must return immediately without blocking.
	if srv.handleMessage(&Message{ID: "req-list", Cmd: "LIST_DEVICES"}) {
		t.Fatal("LIST_DEVICES unexpectedly requested shutdown")
	}
	<-listStarted

	// Immediately dispatch TOKEN while LIST_DEVICES is still blocked.
	if srv.handleMessage(&Message{ID: "req-tok", Cmd: "TOKEN", AccessToken: "ya29.new", AccountKey: "acct-1"}) {
		t.Fatal("TOKEN unexpectedly requested shutdown")
	}
	select {
	case <-tokenDone:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("TOKEN was blocked by in-flight LIST_DEVICES")
	}

	close(releaseList)

	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		lines := strings.Split(strings.TrimSpace(out.String()), "\n")
		if len(lines) >= 2 {
			seen := make(map[string]Reply)
			for _, line := range lines {
				var rep Reply
				if err := json.Unmarshal([]byte(line), &rep); err != nil {
					t.Fatalf("unmarshal reply %q: %v", line, err)
				}
				seen[rep.ID] = rep
			}
			if !seen["req-tok"].OK || !seen["req-list"].OK || len(seen["req-list"].Devices) != 1 {
				t.Fatalf("unexpected replies: %+v", seen)
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for both replies; output=%q", out.String())
}

func TestDeviceCommandsRejectMismatchedAccountBeforeDispatch(t *testing.T) {
	out := &syncBuffer{}
	SetDefaultOutput(out)
	defer SetDefaultOutput(nil)
	unexpected := func() error {
		t.Error("unexpected device RPC")
		return errors.New("unexpected device RPC")
	}
	srv, err := Listen("stdio", Hooks{
		DeviceContext: func(accountKey string) (context.Context, error) {
			if accountKey != "previous" {
				t.Fatalf("wrong account: %q", accountKey)
			}
			return nil, errors.New("account-changed")
		},
		OnListDevices: func(context.Context) ([]DeviceEntry, string, []string, error) {
			return nil, "", nil, unexpected()
		},
		OnUnregisterDevice: func(context.Context, string, int32) error { return unexpected() },
		OnReregisterDevice: func(context.Context) error { return unexpected() },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	for _, cmd := range []string{"LIST_DEVICES", "UNREGISTER_DEVICE", "REREGISTER_DEVICE"} {
		srv.handleMessage(&Message{ID: cmd, Cmd: cmd, DeviceID: "old", AccountKey: "previous"})
	}
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 3 {
		t.Fatalf("expected immediate errors: %s", out.String())
	}
	for _, line := range lines {
		var r Reply
		if err := json.Unmarshal([]byte(line), &r); err != nil || r.OK || r.Error != "account-changed" {
			t.Fatalf("unexpected reply: %s", line)
		}
	}
}
