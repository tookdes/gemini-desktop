package cua

import (
	"context"
	"errors"
	"image"
	"os"
	"path/filepath"
	"slices"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestWinVirtualDesktopPixels(t *testing.T) {
	r := image.Rect(-1920, -1080, 2560, 1440)
	for _, p := range []image.Point{r.Min, image.Pt(-1, -1), image.Pt(0, 0), r.Max.Sub(image.Pt(1, 1))} {
		m := winAbsolute(p, r).m
		got := image.Pt(int(m.x)*r.Dx()/65536, int(m.y)*r.Dy()/65536).Add(r.Min)
		if got != p || m.flags != 0xc001 {
			t.Fatalf("%v -> %+v -> %v", p, m, got)
		}
	}
	pixels := []byte{1, 2, 3, 0, 4, 5, 6, 127}
	winOpaqueRGBA(pixels)
	if !slices.Equal(pixels, []byte{3, 2, 1, 255, 6, 5, 4, 255}) {
		t.Fatal(pixels)
	}
}

func TestWinInputLayout(t *testing.T) {
	var in winInput
	word := unsafe.Sizeof(uintptr(0))
	if unsafe.Sizeof(in) != 16+3*word || unsafe.Offsetof(in.m) != word {
		t.Fatal("unexpected INPUT layout")
	}
	in = winKey(0, 0xd83d, 4)
	if in.kind != 1 || uint32(in.m.x) != 0xd83d0000 || in.m.y != 4 {
		t.Fatal("invalid UTF-16 KEYBDINPUT")
	}
	if vk, flags := winVirtualKey("left"); vk != 37 || flags != 1 {
		t.Fatal("left must be extended")
	}
}

func TestWinCancelledChordReleasesInReverse(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var events []winInput
	b := &windowsBackend{send: func(in winInput) error {
		events = append(events, in)
		if len(events) == 2 {
			cancel()
		}
		return nil
	}}
	err := b.inputTransaction(ctx, false, func() error {
		if err := b.press(ctx, "ctrl", winKey(0xa2, 0, 0), winKey(0xa2, 0, 2)); err != nil {
			return err
		}
		return b.press(ctx, "a", winKey('A', 0, 0), winKey('A', 0, 2))
	})
	want := []winInput{winKey(0xa2, 0, 0), winKey('A', 0, 0), winKey('A', 0, 2), winKey(0xa2, 0, 2)}
	if !errors.Is(err, context.Canceled) || !slices.Equal(events, want) || len(b.held) != 0 {
		t.Fatalf("%v: %+v", err, events)
	}
}

func TestWinHeldButtonCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	events := make(chan winInput, 4)
	b := &windowsBackend{send: func(in winInput) error { events <- in; return nil }}
	if err := b.inputTransaction(ctx, true, func() error { return b.buttonDown(ctx, ButtonLeft) }); err != nil {
		t.Fatal(err)
	}
	cancel()
	if err := b.MouseButton(ctx, -1, -1, ButtonLeft, false); err != nil {
		t.Fatal(err)
	}
	for _, want := range []winInput{winMouse(2), winMouse(4)} {
		select {
		case got := <-events:
			if got != want {
				t.Fatal(got)
			}
		case <-time.After(time.Second):
			t.Fatal("missing button event")
		}
	}
	if err := b.Close(); err != nil || len(events) != 0 {
		t.Fatal("duplicate release", err)
	}
}

func TestWinForegroundFrameClipsOutsidePixels(t *testing.T) {
	if winRendered([]byte{0, 0, 0, 255}) || !winRendered([]byte{1, 0, 0, 0}) {
		t.Fatal("blank PrintWindow guard")
	}
	window := image.Rect(-4, -1, -1, 0)
	bounds := image.Rect(-3, -2, 1, 1)
	img := winFrame([]byte{1, 2, 3, 0, 4, 5, 6, 0, 7, 8, 9, 0}, window, bounds)
	if img.Bounds().Size() != bounds.Size() {
		t.Fatal(img.Bounds())
	}
	for p := 0; p < 12; p++ {
		want := []byte{0, 0, 0, 0}
		if p == 4 {
			want = []byte{6, 5, 4, 255}
		}
		if p == 5 {
			want = []byte{9, 8, 7, 255}
		}
		if !slices.Equal(img.Pix[p*4:p*4+4], want) {
			t.Fatalf("unexpected pixel %d: %v", p, img.Pix)
		}
	}
}

func TestWinBlockedPrintDoesNotSpawnAnotherWorker(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	unblock := make(chan struct{})
	defer func() {
		close(unblock)
		select {
		case winPrintSlot <- struct{}{}:
			<-winPrintSlot
		case <-time.After(time.Second):
			t.Error("slot not returned")
		}
	}()
	_, err := winBoundedPrint(ctx, func(context.Context) (CaptureData, error) { cancel(); <-unblock; return CaptureData{}, nil })
	if !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	_, err = winBoundedPrint(context.Background(), func(context.Context) (CaptureData, error) {
		t.Error("started concurrent PrintWindow")
		return CaptureData{}, nil
	})
	if err == nil {
		t.Fatal("busy capture accepted")
	}
}

func TestWinTaskSwitcherInterruptsChord(t *testing.T) {
	for _, current := range []uint64{7, 8} {
		var events []winInput
		b := &windowsBackend{send: func(in winInput) error { events = append(events, in); return nil }}
		ctx := context.Background()
		err := b.inputTransaction(ctx, false, func() error {
			if err := b.press(ctx, "ctrl", winKey(0xa2, 0, 0), winKey(0xa2, 0, 2)); err != nil {
				return err
			}
			if !winKeyTargetSafe(7, current, b.held, func(vk uintptr) bool { return current == 7 && vk == 0x12 }) {
				return winBlocked("focus lost")
			}
			return b.press(ctx, "a", winKey('A', 0, 0), winKey('A', 0, 2))
		})
		if err == nil || !slices.Equal(events, []winInput{winKey(0xa2, 0, 0), winKey(0xa2, 0, 2)}) {
			t.Fatalf("%v: %v", err, events)
		}
	}
}

func TestWinSystemAppStart(t *testing.T) {
	// Exercise CreateProcess and the exact stdio setup without launching a
	// desktop application. Only a no-op instance of this test binary runs.
	path, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := systemAppCommand(path)
	if cmd.Dir != filepath.Dir(path) || !slices.Equal(cmd.Args, []string{path}) || cmd.Stdin != nil || cmd.Stdout != nil || cmd.Stderr != nil {
		t.Fatal("unexpected launch environment")
	}
	cmd.Args = append(cmd.Args, "-test.run=^$")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	var start int64
	err = cmd.Process.WithHandle(func(h uintptr) { start = winProcessStart(windows.Handle(h)) })
	if wait := cmd.Wait(); wait != nil || err != nil || start == 0 {
		t.Fatalf("no launch timestamp: %v %v", err, wait)
	}
}

func TestWinAppNamesAndProtectedTargets(t *testing.T) {
	for name, want := range map[string]string{"Notepad": "notepad.exe", "NOTEPAD3": notepad3Exe, "notepad3.exe": notepad3Exe, "\u8ba1\u7b97\u5668": "calc.exe"} {
		if got, err := winAppExecutable(name); err != nil || got != want {
			t.Fatalf("%q: %q %v", name, got, err)
		}
	}
	for _, name := range []string{`C:\Windows\notepad.exe`, `..\calc.exe`, "notepad file.txt", "notepad3 /c", "notepad3.exe /u", `C:\Program Files\Notepad3\Notepad3.exe`, "calc.exe&cmd", "calc.exe\x00", "cmd", "Gemini Enhanced"} {
		if _, err := winAppExecutable(name); err == nil {
			t.Fatalf("allowed %q", name)
		}
	}
	b := &windowsBackend{}
	for _, app := range []string{"Gemini Enhanced", "EnhancedTasks", "consent", "CredentialUIBroker", "powershell", "KeePass"} {
		w := WindowInfo{ID: 1, PID: 12345, AppName: app, Rect: image.Rect(0, 0, 100, 100)}
		if b.winAllowed(w) == nil {
			t.Fatalf("allowed %q", app)
		}
	}
}
