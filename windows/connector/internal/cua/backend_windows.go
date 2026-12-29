package cua

import (
	"context"
	"errors"
	"image"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	errGeminiForeground = winBlocked("Gemini is in the foreground; switch to the target window or use open_app first")
	errNoForeground     = winBlocked("no foreground window; bring the target to the front or use open_app first")
	winUser             = windows.NewLazySystemDLL("user32.dll")
	winDPI              = winUser.NewProc("SetThreadDpiAwarenessContext")
	winStation          = winUser.NewProc("GetProcessWindowStation")
	winDesktop          = winUser.NewProc("GetThreadDesktop")
	winInputDesktop     = winUser.NewProc("OpenInputDesktop")
	winCloseDesktop     = winUser.NewProc("CloseDesktop")
	winObjectInfo       = winUser.NewProc("GetUserObjectInformationW")
	winSessionInfo      = windows.NewLazySystemDLL("wtsapi32.dll").NewProc("WTSQuerySessionInformationW")
	winMetric           = winUser.NewProc("GetSystemMetrics")
	winWindowAt         = winUser.NewProc("WindowFromPoint")
	winAncestor         = winUser.NewProc("GetAncestor")
	winText             = winUser.NewProc("GetWindowTextW")
	winRect             = winUser.NewProc("GetWindowRect")
	winLastInput        = winUser.NewProc("GetLastInputInfo")
	winTicks            = windows.NewLazySystemDLL("kernel32.dll").NewProc("GetTickCount")
)

type windowsBackend struct {
	mu     sync.Mutex
	closed bool
	held   []winHeld
	send   func(winInput) error
}

func winBlocked(reason string) error {
	return &PolicyError{Code: ErrCodeSecurityBlocked, Message: reason}
}

func NewWindowsBackend() (Backend, error) {
	if err := winDPI.Find(); err != nil {
		return nil, err
	}
	if !winStandardToken(windows.GetCurrentProcessToken()) {
		return nil, winBlocked("computer use requires a standard user process")
	}
	return &windowsBackend{send: winSend}, nil
}

func winStandardToken(t windows.Token) bool {
	var value, size uint32
	for _, class := range []uint32{windows.TokenElevation, windows.TokenUIAccess} {
		if windows.GetTokenInformation(t, class, (*byte)(unsafe.Pointer(&value)), 4, &size) != nil || size != 4 || value != 0 {
			return false
		}
	}
	return true
}

func (*windowsBackend) Name() string { return "windows" }
func (*windowsBackend) SelfPIDs() map[int]bool {
	return map[int]bool{os.Getpid(): true, os.Getppid(): true}
}
func (b *windowsBackend) Close() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.closed = true
	return b.releaseFrom(0)
}

func winNamed(handle uintptr, name string) bool {
	var buf [256]uint16
	var used uint32
	ok, _, _ := winObjectInfo.Call(handle, 2, uintptr(unsafe.Pointer(&buf[0])), unsafe.Sizeof(buf), uintptr(unsafe.Pointer(&used)))
	return ok != 0 && strings.EqualFold(windows.UTF16ToString(buf[:]), name)
}

// WTSINFOEXW has a DWORD level and an 8-byte aligned union. Check the
// prefix only: level 1, WTSActive, WTS_SESSIONSTATE_UNLOCK (Windows 10+).
func winUnlocked() bool {
	var info *[5]uint32
	var n uint32
	ok, _, _ := winSessionInfo.Call(0, 0xffffffff, 25, uintptr(unsafe.Pointer(&info)), uintptr(unsafe.Pointer(&n)))
	if ok == 0 || info == nil {
		return false
	}
	defer windows.WTSFreeMemory(uintptr(unsafe.Pointer(info)))
	return n >= 20 && info[0] == 1 && info[2] != 0 && info[3] == 0 && info[4] == 1
}

func winInteractive() bool {
	station, _, _ := winStation.Call()
	desk, _, _ := winDesktop.Call(uintptr(windows.GetCurrentThreadId()))
	if !winNamed(station, "WinSta0") || !winNamed(desk, "Default") {
		return false
	}
	input, _, _ := winInputDesktop.Call(0, 0, 1) // DESKTOP_READOBJECTS only; never switch desktops.
	if input == 0 {
		return false
	}
	defer winCloseDesktop.Call(input)
	return winNamed(input, "Default") && winUnlocked()
}

func (*windowsBackend) CheckScreenLocked(ctx context.Context) (bool, error) {
	if err := ctx.Err(); err != nil {
		return true, err
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	return !winInteractive(), nil
}

// Pin all coordinate-sensitive calls, including GDI cleanup, to the same
// per-monitor-aware thread. Never change the host's process-wide DPI mode.
func winEnter(ctx context.Context) (func(), error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	runtime.LockOSThread()
	if !winInteractive() {
		runtime.UnlockOSThread()
		return nil, winBlocked("locked or non-interactive desktop")
	}
	old, _, _ := winDPI.Call(^uintptr(3)) // PER_MONITOR_AWARE_V2
	if old == 0 {
		old, _, _ = winDPI.Call(^uintptr(2))
	}
	if old == 0 {
		runtime.UnlockOSThread()
		return nil, errors.New("cannot enable per-monitor DPI awareness")
	}
	return func() { winDPI.Call(old); runtime.UnlockOSThread() }, nil
}

func winBounds() (image.Rectangle, error) {
	metric := func(id uintptr) int { v, _, _ := winMetric.Call(id); return int(int32(v)) }
	x, y, w, h := metric(76), metric(77), metric(78), metric(79)
	if w <= 0 || h <= 0 || w > 65536 || h > 65536 {
		return image.Rectangle{}, errors.New("invalid virtual desktop size")
	}
	return image.Rect(x, y, x+w, y+h), nil
}

func (*windowsBackend) ScreenBounds(ctx context.Context) (image.Rectangle, error) {
	leave, err := winEnter(ctx)
	if err != nil {
		return image.Rectangle{}, err
	}
	defer leave()
	return winBounds()
}

func winProcessStart(p windows.Handle) int64 {
	var created, exited, kernel, user windows.Filetime
	if windows.GetProcessTimes(p, &created, &exited, &kernel, &user) != nil {
		return 0
	}
	return created.Nanoseconds()
}

func winInfo(hwnd uintptr) (WindowInfo, error) {
	var pid uint32
	if hwnd == 0 {
		return WindowInfo{}, errNoForeground
	}
	if tid, _ := windows.GetWindowThreadProcessId(windows.HWND(hwnd), &pid); tid == 0 || pid == 0 {
		return WindowInfo{}, winBlocked("no verifiable window")
	}
	p, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return WindowInfo{}, winBlocked("cannot verify window process")
	}
	defer windows.CloseHandle(p)
	started := winProcessStart(p)
	if started == 0 {
		return WindowInfo{}, winBlocked("cannot verify window process identity")
	}
	var token windows.Token
	if windows.OpenProcessToken(p, windows.TOKEN_QUERY, &token) != nil {
		return WindowInfo{}, winBlocked("cannot verify process token")
	}
	defer token.Close()
	if !winStandardToken(token) {
		return WindowInfo{}, winBlocked("privileged window; bring a non-elevated target app to the front")
	}
	var path [1024]uint16
	n := uint32(len(path))
	if windows.QueryFullProcessImageName(p, 0, &path[0], &n) != nil {
		return WindowInfo{}, winBlocked("unknown window executable")
	}
	var class [256]uint16
	var title [2048]uint16
	var r windows.Rect
	ok, _, _ := winRect.Call(hwnd, uintptr(unsafe.Pointer(&r)))
	if c, _ := windows.GetClassName(windows.HWND(hwnd), &class[0], int32(len(class))); c == 0 || ok == 0 {
		return WindowInfo{}, winBlocked("cannot identify target window")
	}
	winText.Call(hwnd, uintptr(unsafe.Pointer(&title[0])), uintptr(len(title)))
	exe := windows.UTF16ToString(path[:n])
	base := filepath.Base(exe)
	w := WindowInfo{
		ID: uint64(hwnd), PID: int(pid), ProcessStart: started, ExePath: exe,
		AppName: strings.TrimSuffix(base, filepath.Ext(base)),
		Class:   windows.UTF16ToString(class[:]), Title: windows.UTF16ToString(title[:]),
		Rect: image.Rect(int(r.Left), int(r.Top), int(r.Right), int(r.Bottom)),
	}
	w.IsDock = strings.HasPrefix(strings.ToLower(w.Class), "shell_")
	return w, nil
}

func (b *windowsBackend) winAllowed(w WindowInfo) error {
	app := strings.ToLower(w.AppName)
	if w.PID == os.Getppid() || app == "gemini enhanced" || app == "gemini desktop" || app == "gemini" {
		return errGeminiForeground
	}
	if err := CheckWindowAllowed(w, b.SelfPIDs()); err != nil {
		return err
	}
	if app == "enhancedtasks" || app == "electron" || strings.Contains(app, "gemini") || strings.Contains(app, "connector") {
		return winBlocked("protected desktop or connector window")
	}
	return nil
}

func (b *windowsBackend) verifyTarget(ctx context.Context, w WindowInfo) error {
	if expected, ok := ctx.Value(approvedWindowKey{}).(WindowInfo); ok && (!sameWindowIdentity(expected, w) || expected.ExePath != w.ExePath) {
		return stale()
	}
	return b.winAllowed(w)
}

func (b *windowsBackend) ActiveWindow(ctx context.Context) (WindowInfo, error) {
	leave, err := winEnter(ctx)
	if err != nil {
		return WindowInfo{}, err
	}
	defer leave()
	w, err := winInfo(uintptr(windows.GetForegroundWindow()))
	if err != nil {
		return WindowInfo{}, err
	}
	return w, b.verifyTarget(ctx, w)
}

func winHit(x, y int) uintptr {
	var h uintptr
	if unsafe.Sizeof(h) == 8 {
		h, _, _ = winWindowAt.Call(uintptr(uint64(uint32(x)) | uint64(uint32(y))<<32))
	} else {
		h, _, _ = winWindowAt.Call(uintptr(x), uintptr(y))
	}
	root, _, _ := winAncestor.Call(h, 2) // GA_ROOT
	return root
}

func (b *windowsBackend) WindowAt(ctx context.Context, x, y int) (WindowInfo, error) {
	leave, err := winEnter(ctx)
	if err != nil {
		return WindowInfo{}, err
	}
	defer leave()
	w, err := winInfo(winHit(x, y))
	if err != nil {
		return WindowInfo{}, err
	}
	return w, b.verifyTarget(ctx, w)
}

func (*windowsBackend) UserIdle(ctx context.Context) (time.Duration, error) {
	leave, err := winEnter(ctx)
	if err != nil {
		return 0, err
	}
	defer leave()
	last := [2]uint32{8, 0}
	if ok, _, _ := winLastInput.Call(uintptr(unsafe.Pointer(&last))); ok == 0 {
		return 0, errors.New("GetLastInputInfo failed")
	}
	now, _, _ := winTicks.Call()
	return time.Duration(uint32(now)-last[1]) * time.Millisecond, nil
}
