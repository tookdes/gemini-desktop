//go:build windows

package cua

import (
	"context"
	"errors"
	"os"
	"runtime"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestUIACanceledChecksDeny(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	b := new(windowsBackend)
	for _, check := range []func(context.Context) (bool, error){b.IsFocusedPassword, func(ctx context.Context) (bool, error) { return b.IsPasswordAt(ctx, -1, -1) }} {
		if blocked, err := check(ctx); !blocked || !errors.Is(err, context.Canceled) {
			t.Fatalf("blocked=%v err=%v", blocked, err)
		}
	}
	if _, err := b.WalkWindowA11y(context.Background(), WindowInfo{}); err == nil {
		t.Fatal("accepted null HWND")
	}
}

func TestUIAProviderTimeout(t *testing.T) {
	release := make(chan struct{})
	defer close(release)
	_, err := uiaRun(context.Background(), 100*time.Millisecond, func(context.Context, *uiaObject) (bool, error) {
		<-release
		return false, nil
	})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected provider timeout, got %v", err)
	}
}

// Use only our own hidden, never activated HWND. Pump sent messages on its
// owner thread while UIA calls run in the separate client apartment.
func TestUIAHiddenWindow(t *testing.T) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	create := uiaUser.NewProc("CreateWindowExW")
	destroy := uiaUser.NewProc("DestroyWindow")
	peek := uiaUser.NewProc("PeekMessageW")
	makeWindow := func(class string, style, parent uintptr) uintptr {
		name, err := syscall.UTF16PtrFromString(class)
		if err != nil {
			t.Fatal(err)
		}
		h, _, err := create.Call(0, uintptr(unsafe.Pointer(name)), 0, style, 0, 0, 200, 80, parent, 0, 0, 0)
		if h == 0 {
			t.Fatal(err)
		}
		return h
	}
	root := makeWindow("#32770", 0x80cf0000, 0) // WS_POPUP | WS_OVERLAPPEDWINDOW, no WS_VISIBLE
	defer destroy.Call(root)
	// Verify the actual Win32 process/token/class/geometry lookup without
	// querying any foreground user window, even when tests run elevated.
	info, infoErr := winInfo(root)
	if winStandardToken(windows.GetCurrentProcessToken()) {
		if infoErr != nil || info.ID != uint64(root) || info.PID != os.Getpid() || info.ProcessStart == 0 || info.ExePath == "" || info.Class != "#32770" || info.Rect.Empty() {
			t.Fatalf("native window lookup failed: %v", infoErr)
		}
	} else if infoErr == nil || infoErr.Error() != "privileged window; bring a non-elevated target app to the front" {
		t.Fatalf("elevated test process was not rejected correctly: %v", infoErr)
	}
	edit := makeWindow("EDIT", 0x50000000, root)
	makeWindow("BUTTON", 0x50000000, root)
	b := new(windowsBackend)
	readTree := func(hwnd uintptr) ([]A11yNode, error) {
		var nodes []A11yNode
		var err error
		done := make(chan struct{})
		go func() {
			defer close(done)
			nodes, err = b.WalkWindowA11y(context.Background(), WindowInfo{ID: uint64(hwnd), PID: os.Getpid()})
		}()
		var msg [8]uintptr
	pump:
		for {
			select {
			case <-done:
				break pump
			default:
				peek.Call(uintptr(unsafe.Pointer(&msg)), root, 0, 0, 0)
				time.Sleep(time.Millisecond)
			}
		}
		return nodes, err
	}
	ordinary, err := readTree(root)
	if err != nil || len(ordinary) == 0 {
		t.Fatalf("ordinary window: %v", err)
	}
	for _, node := range ordinary {
		if node.Password {
			t.Errorf("ordinary window falsely protected: %+v", node)
		}
	}
	password := makeWindow("EDIT", 0x50000020, root) // ES_PASSWORD
	for _, tc := range []struct {
		hwnd     uintptr
		password bool
	}{{root, false}, {edit, false}, {password, true}} {
		nodes, err := readTree(tc.hwnd)
		if tc.hwnd == root {
			if err != nil || len(nodes) == 0 || nodes[0].Role != "window" || nodes[0].Name != "" || nodes[0].Password {
				t.Fatalf("unexpected dialog: nodes=%d err=%v", len(nodes), err)
			}
			continue
		}
		if err != nil || len(nodes) != 1 {
			t.Fatalf("nodes=%d err=%v", len(nodes), err)
		}
		n := nodes[0]
		if n.Password != tc.password || n.Name != "" || n.Value != "" || (tc.password && n.Role != "password_field") || (!tc.password && n.Role != "text_field") {
			t.Fatalf("unexpected edit role=%s protected=%v", n.Role, n.Password)
		}
	}
}
