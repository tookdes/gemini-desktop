package cua

import (
	"context"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func winAppExecutable(name string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "notepad", "notepad.exe", "\u8bb0\u4e8b\u672c":
		return "notepad.exe", nil
	case "notepad3", "notepad3.exe":
		return notepad3Exe, nil
	case "calc", "calc.exe", "calculator", "\u8ba1\u7b97\u5668":
		return "calc.exe", nil
	}
	return "", winBlocked("unsupported Windows app")
}

var (
	winFindChild = winUser.NewProc("FindWindowExW")
	winFamily    = windows.NewLazySystemDLL("kernel32.dll").NewProc("GetPackageFamilyName")
)

// The Windows 11 Notepad and Calculator stubs can hand off to a packaged
// process. Match the installed package identity, not a lookalike filename.
func winLaunched(w, started WindowInfo) bool {
	exe := filepath.Base(started.ExePath)
	if w.PID == started.PID && w.ProcessStart == started.ProcessStart && strings.EqualFold(w.ExePath, started.ExePath) {
		// Never attach to some other Notepad3 process or to a dialog owned
		// by this one. The editor is launched as its own new instance.
		return !strings.EqualFold(exe, notepad3Exe) || (started.ProcessStart != 0 && strings.EqualFold(w.Class, "Notepad3"))
	}
	// Windows 10's packaged Calculator can be hosted by ApplicationFrameHost.
	if exe == "calc.exe" && strings.EqualFold(w.AppName, "ApplicationFrameHost") {
		class, _ := windows.UTF16PtrFromString("Windows.UI.Core.CoreWindow")
		child, _, _ := winFindChild.Call(uintptr(w.ID), 0, uintptr(unsafe.Pointer(class)), 0)
		if child == 0 {
			return false
		}
		var err error
		w, err = winInfo(child)
		if err != nil {
			return false
		}
	}
	var family string
	switch {
	case exe == "notepad.exe" && strings.EqualFold(w.AppName, "Notepad"):
		family = "Microsoft.WindowsNotepad_8wekyb3d8bbwe"
	case exe == "calc.exe" && (strings.EqualFold(w.AppName, "CalculatorApp") || strings.EqualFold(w.AppName, "Calculator")):
		family = "Microsoft.WindowsCalculator_8wekyb3d8bbwe"
	default:
		return false
	}
	p, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(w.PID))
	if err != nil {
		return false
	}
	defer windows.CloseHandle(p)
	var buf [128]uint16
	n := uint32(len(buf))
	code, _, _ := winFamily.Call(uintptr(p), uintptr(unsafe.Pointer(&n)), uintptr(unsafe.Pointer(&buf[0])))
	return code == 0 && strings.EqualFold(windows.UTF16ToString(buf[:]), family)
}

func systemAppCommand(path string) *exec.Cmd {
	// exec.Cmd supplies NUL for all three unused streams. os.StartProcess
	// with an empty Files slice fails with EINVAL on Windows. Never pass on
	// the connector's inherited RPC stdin/stdout.
	cmd := exec.Command(path)
	cmd.Dir = filepath.Dir(path)
	return cmd
}

func (b *windowsBackend) LaunchApp(ctx context.Context, name string) (WindowInfo, error) {
	cmd, err := winLaunchCommand(name)
	if err != nil {
		return WindowInfo{}, err
	}
	leave, err := winEnter(ctx)
	if err != nil {
		return WindowInfo{}, err
	}
	if err := ctx.Err(); err != nil {
		leave()
		return WindowInfo{}, err
	}
	// Never search PATH, invoke a shell, pass user arguments or force focus.
	err = cmd.Start()
	leave()
	if err != nil {
		return WindowInfo{}, &PolicyError{Code: ErrCodeExecutionFailed, Message: "Windows could not start the system application"}
	}
	started := WindowInfo{PID: cmd.Process.Pid, ExePath: cmd.Path}
	// Bind to the process returned by CreateProcess, even if a PID is later reused.
	err = cmd.Process.WithHandle(func(h uintptr) { started.ProcessStart = winProcessStart(windows.Handle(h)) })
	_ = cmd.Process.Release()
	if err != nil || started.ProcessStart == 0 {
		return WindowInfo{}, winBlocked("process started but its identity could not be verified; stop this control session and do not relaunch")
	}
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	deadline := time.NewTimer(5 * time.Second)
	defer deadline.Stop()
	for {
		select {
		case <-ctx.Done():
			return WindowInfo{}, ctx.Err()
		case <-deadline.C:
			// No HWND means the process started without a verified foreground
			// window. Keep the launch identity to constrain subsequent calls.
			return started, nil
		case <-tick.C:
			if w, err := b.ActiveWindow(ctx); err == nil && winLaunched(w, started) {
				return w, nil
			}
		}
	}
}
