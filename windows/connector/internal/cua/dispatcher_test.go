package cua

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"testing"
	"time"

	"gemini-connector/internal/proto"
)

// Embedding a nil Backend makes unanticipated calls fail without touching Windows.
type portableFake struct {
	Backend
	win                        WindowInfo
	node                       A11yNode
	locked, secret, change     bool
	lockErr, focusErr          error
	captures, inputs, releases int
	started                    chan struct{}
	launch                     WindowInfo
	activeErr                  error
	launches, activeCalls      int
	onActive                   func()
}

func fakeDispatcher(t *testing.T) (*Dispatcher, *portableFake) {
	t.Helper()
	f := &portableFake{win: WindowInfo{ID: 12, PID: 34, AppName: "notepad", Rect: image.Rect(0, 0, 64, 64)}, node: A11yNode{Role: "button", Name: "OK", Enabled: true, Rect: image.Rect(12, 12, 36, 36)}}
	d := NewDispatcher(f, nil)
	d.SetSettleDelay(0)
	t.Cleanup(d.Close)
	return d, f
}
func (f *portableFake) CheckScreenLocked(context.Context) (bool, error) {
	if f.started != nil {
		close(f.started)
		f.started = nil
	}
	return f.locked, f.lockErr
}
func (f *portableFake) ActiveWindow(context.Context) (WindowInfo, error) {
	f.activeCalls++
	if f.onActive != nil {
		f.onActive()
	}
	return f.win, f.activeErr
}
func (f *portableFake) LaunchApp(context.Context, string) (WindowInfo, error) {
	f.launches++
	if f.launch.ID != 0 {
		f.activeErr = nil
		f.win = f.launch
	}
	return f.launch, nil
}
func (f *portableFake) WindowAt(context.Context, int, int) (WindowInfo, error) { return f.win, nil }
func (f *portableFake) SelfPIDs() map[int]bool                                 { return map[int]bool{99: true} }
func (f *portableFake) WalkWindowA11y(context.Context, WindowInfo) ([]A11yNode, error) {
	return []A11yNode{f.node}, nil
}
func (f *portableFake) IsFocusedPassword(context.Context) (bool, error) { return f.secret, f.focusErr }
func (f *portableFake) IsPasswordAt(context.Context, int, int) (bool, error) {
	return f.secret, f.focusErr
}
func (f *portableFake) ScreenBounds(context.Context) (image.Rectangle, error) {
	return image.Rect(-64, 0, 64, 64), nil
}
func (f *portableFake) Capture(ctx context.Context) (CaptureData, error) {
	f.captures++
	r, _ := f.ScreenBounds(ctx)
	img := image.NewRGBA(image.Rectangle{Max: r.Size()})
	draw.Draw(img, img.Rect, image.NewUniform(color.White), image.Point{}, draw.Src)
	if f.change {
		f.win.ID++
	}
	return CaptureData{Image: img, Bounds: r}, nil
}
func (f *portableFake) Click(context.Context, int, int, MouseButton, int) error {
	f.inputs++
	return nil
}
func (f *portableFake) KeyEvent(ctx context.Context, _ KeySpec, down, up bool) error {
	if down {
		f.inputs++
	} else if up && ctx.Err() == nil {
		f.releases++
	}
	return ctx.Err()
}
func (f *portableFake) MouseButton(ctx context.Context, _, _ int, _ MouseButton, down bool) error {
	return f.KeyEvent(ctx, KeySpec{}, down, !down)
}

func TestOpenAppDoesNotReadPreviousWindow(t *testing.T) {
	ctx := context.Background()
	d, f := fakeDispatcher(t)
	args := map[string]any{"app_name": "Notepad"}
	f.launch = f.win
	f.activeErr = errGeminiForeground
	f.locked = true
	if r := d.Execute(ctx, "open_app", args); r["error_code"] != ErrCodeSecurityBlocked || f.launches != 0 {
		t.Fatal("launch on locked desktop", r)
	}
	f.locked = false
	if r := d.Execute(ctx, "open_app", map[string]any{"app_name": "notepad file.txt"}); r["error_code"] != ErrCodeSecurityBlocked || f.launches != 0 {
		t.Fatal("unsafe arguments", r)
	}
	r := d.Execute(ctx, "open_app", args)
	if r["success"] != "true" || r["foreground"] != "true" || r["screenshot"] == nil || f.captures != 1 || f.launches != 1 {
		t.Fatal(r)
	}
	// Force the final verification (after encoding) to fail, not the launch.
	last := f.activeCalls
	f.activeCalls = 0
	f.onActive = func() {
		if f.activeCalls == last {
			f.win.ID++
		}
	}
	r = d.Execute(ctx, "open_app", args)
	if r["launched"] != "true" || r["preview_error"] == nil || r["screenshot"] != nil || f.captures != 2 {
		t.Fatal("preview leak or incorrect launch result", r)
	}
}

func TestBackgroundLaunchRequiresMatchingTarget(t *testing.T) {
	d, f := fakeDispatcher(t)
	ctx := context.Background()
	f.launch = WindowInfo{PID: 567, ExePath: `C:\Windows\System32\notepad.exe`}
	f.activeErr = errGeminiForeground
	r := d.Execute(ctx, "open_app", map[string]any{"app_name": "Notepad"})
	if r["success"] != "true" || r["foreground"] != "false" || f.activeCalls != 0 || f.captures != 0 {
		t.Fatal(r)
	}
	f.activeErr = nil
	f.win.AppName = "Other"
	if r = d.Execute(ctx, "read_screen", nil); r["error"] == nil || f.captures != 0 {
		t.Fatal("read unrelated foreground window", r)
	}
	f.win.PID, f.win.ExePath = f.launch.PID, f.launch.ExePath
	if r = d.Execute(ctx, "take_screenshot", nil); r["screenshot"] == nil || f.captures != 1 || f.launches != 1 {
		t.Fatal(r)
	}
}

func TestReadWaitsOnlyForGeminiOrTransientFocus(t *testing.T) {
	ctx := context.Background()
	d, f := fakeDispatcher(t)
	f.activeErr = errGeminiForeground
	if got := d.Execute(ctx, "press_key", map[string]any{"key": "a"}); got["error"] != errGeminiForeground.Error() || f.inputs != 0 || f.activeCalls != 1 {
		t.Fatal(got)
	}
	f.onActive = func() {
		if f.activeCalls == 3 {
			f.activeErr = errNoForeground
		}
		if f.activeCalls == 4 {
			f.activeErr = nil
		}
	}
	if got := d.Execute(ctx, "take_screenshot", nil); got["screenshot"] == nil || f.captures != 1 {
		t.Fatal(got)
	}
	f.activeErr = blocked("privileged window")
	if got := d.Execute(ctx, "take_screenshot", nil); got["error"] != "privileged window" || f.captures != 1 {
		t.Fatal(got)
	}
}

func TestPortablePolicy(t *testing.T) {
	for _, s := range []string{"win+r", "super_r+r", "ctrl+shift+escape", "ctrl+v", "control_r+c", "shift+insert", "cmd+o", "alt+tab", "ctrl+shift+i", "printscreen", "f12", "meta"} {
		keys, _, err := ParseKeyList(stringListArg(map[string]any{"keys": s}, "keys"))
		if err != nil || CheckHotkeyAllowed(keys) == nil {
			t.Errorf("shortcut %q: %v", s, err)
		}
	}
	for _, s := range []string{`C:\Users\data`, `\\server\path`, "file:///c:/data", "java\u200bscript:alert(1)", "ms-settings:privacy", "a\tb", "a\nb"} {
		if CheckTypedTextAllowed(s) == nil {
			t.Errorf("accepted %q", s)
		}
	}
	d, f := fakeDispatcher(t)
	for _, s := range []string{"cmd.exe", "SystemSettings.exe", "WindowsTerminal.exe", "KeePassXC", "Gemini Enhanced", "#32770", "CredentialUIBroker", "powershell", "Windows Security"} {
		f.win.AppName = s
		if got := d.Execute(context.Background(), "take_screenshot", nil); got["error_code"] != ErrCodeSecurityBlocked {
			t.Fatal(s, got)
		}
	}
	for _, action := range []string{"get_clipboard", "set_clipboard", "open_file"} {
		if got := d.Execute(context.Background(), action, nil); got["error_code"] != ErrCodeSecurityBlocked || got["platform"] != "windows" {
			t.Fatal(got)
		}
	}
	if f.captures != 0 {
		t.Fatal("blocked capture")
	}
}
func TestPortableFailClosed(t *testing.T) {
	d, f := fakeDispatcher(t)
	ctx := context.Background()
	args := map[string]any{"key": "a", "keys": "ctrl+a", "text": "abc", "x": 750, "y": 500}
	for _, configure := range []func(){func() { f.locked = true }, func() { f.locked = false; f.lockErr = errors.New("unknown") }, func() { f.lockErr = nil; f.secret = true }, func() { f.secret = false; f.focusErr = errors.New("UIA failed") }} {
		configure()
		for _, action := range []string{"press_key", "key_down", "hotkey", "type", "click", "take_screenshot", "read_screen"} {
			if got := d.Execute(ctx, action, args); got["error_code"] != ErrCodeSecurityBlocked || got["screenshot"] != nil {
				t.Fatal(action, got)
			}
		}
	}
	if f.inputs+f.captures != 0 {
		t.Fatal("protected window touched")
	}
	f.focusErr = nil
	f.node.Password = true
	if got := d.Execute(ctx, "read_som", nil); got["error_code"] != ErrCodeSecurityBlocked || f.captures != 0 {
		t.Fatal(got)
	}
	f.node.Password = false
	f.change = true
	if got := d.Execute(ctx, "take_screenshot", nil); got["error_code"] != ErrCodeStaleState || got["screenshot"] != nil {
		t.Fatal(got)
	}
}
func TestFreshConversationCannotBindByInput(t *testing.T) {
	d, f := fakeDispatcher(t)
	for _, action := range []string{"type", "press_key", "click", "scroll"} {
		got := d.Execute(context.Background(), action, map[string]any{"key": "a", "text": "a", "x": 750, "y": 500})
		if got["error_code"] != ErrCodeSecurityBlocked || f.inputs != 0 || f.captures != 0 || d.target.ID != 0 {
			t.Fatalf("%s implicitly selected a foreground window", action)
		}
	}
}

func TestVisualWindowBinding(t *testing.T) {
	d, f := fakeDispatcher(t)
	ctx := context.Background()
	if got := d.Execute(ctx, "read_screen", nil); got["success"] != "true" {
		t.Fatal(got["error"])
	}
	ctx = context.WithValue(ctx, approvedWindowKey{}, f.win)
	f.win.ID++
	b := &windowsBackend{}
	if b.verifyTarget(ctx, f.win) == nil {
		t.Fatal("backend accepted a different HWND")
	}
	for _, action := range []string{"read_screen", "take_screenshot", "read_som", "press_key", "click"} {
		got := d.Execute(context.Background(), action, map[string]any{"key": "a", "x": 750, "y": 500})
		if got["error_code"] != ErrCodeStaleState || got["screenshot"] != nil || f.captures != 1 || f.inputs != 0 {
			t.Fatalf("%s followed focus to a different application", action)
		}
	}
	f.win.ID--
	f.win.Rect.Max.X--
	if got := d.Execute(context.Background(), "take_screenshot", nil); got["success"] != "true" {
		t.Fatal("cannot refresh same window after resize")
	}
}

func TestPortableMaskedSoM(t *testing.T) {
	d, f := fakeDispatcher(t)
	ctx := context.Background()
	got := d.Execute(ctx, "client:read_som", nil)
	if got["platform"] != "windows" || got["element_count"] != "1" || got["screenshot_som"] == nil {
		t.Fatal(got)
	}
	img, err := jpeg.Decode(bytes.NewReader(got["screenshot"].(*proto.RobinImage).Value.Content))
	if err != nil {
		t.Fatal(err)
	}
	bg, _, _, _ := img.At(8, 8).RGBA()
	fg, _, _, _ := img.At(88, 8).RGBA()
	if bg > 1000 || fg < 64000 {
		t.Fatal(bg, fg)
	}
	f.node.Name = "Changed"
	args := map[string]any{"element_index": 0}
	if got := d.Execute(ctx, "click_element", args); got["error_code"] != ErrCodeStaleState || f.inputs != 0 {
		t.Fatal(got)
	}
	d.Execute(ctx, "read_som", nil)
	if got := d.Execute(ctx, "click_element", args); got["success"] != "true" || f.inputs != 1 {
		t.Fatal(got)
	}
}
func TestPortableReleaseAndClose(t *testing.T) {
	d, f := fakeDispatcher(t)
	ctx := context.Background()
	if got := d.Execute(ctx, "read_screen", nil); got["success"] != "true" {
		t.Fatal(got["error"])
	}
	for _, action := range []string{"key_down", "mouse_down"} {
		if got := d.Execute(ctx, action, map[string]any{"key": "a", "x": 750, "y": 500}); got["success"] != "true" {
			t.Fatal(got)
		}
		cancelled, cancel := context.WithCancel(ctx)
		cancel()
		d.ReleaseHeldKeys(cancelled)
	}
	if f.releases != 2 {
		t.Fatal(f.releases)
	}
	started := make(chan struct{})
	f.started = started
	done := make(chan map[string]any, 1)
	go func() { done <- d.Execute(ctx, "wait", map[string]any{"seconds": 20}) }()
	<-started
	go d.Close()
	select {
	case got := <-done:
		if got["error_code"] != ErrCodeUserStopped {
			t.Fatal(got)
		}
	case <-time.After(time.Second):
		t.Fatal("Close did not interrupt wait")
	}
	if got := d.Execute(ctx, "take_screenshot", nil); got["error_code"] != ErrCodeUserStopped {
		t.Fatal(got)
	}
}
