// SPDX-License-Identifier: MIT
package main

import (
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

// A JavaScript timer cannot run if Electron stalls in native teardown.
// Accept no caller-supplied PID. Bind to the parent once, and retain this
// exact handle across the wait so a relaunched instance cannot be targeted.
func watchQuit() {
	parent := quitParent()
	if parent == 0 {
		return
	}
	defer windows.CloseHandle(parent)
	if result, err := windows.WaitForSingleObject(parent, 8000); err == nil && result == uint32(windows.WAIT_TIMEOUT) {
		_ = windows.TerminateProcess(parent, 1)
	}
}

// Fail closed on any identity or access error. A parent may have already
// exited and its PID been reused by the time the helper starts.
func quitParent() windows.Handle {
	pid := os.Getppid()
	self, err := os.Executable()
	if err != nil || pid <= 0 || !strings.EqualFold(filepath.Base(self), "EnhancedTasks.exe") {
		return 0
	}
	parent, err := windows.OpenProcess(windows.SYNCHRONIZE|windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.PROCESS_TERMINATE, false, uint32(pid))
	if err != nil {
		return 0
	}
	var image [32768]uint16
	size := uint32(len(image))
	var parentSession, childSession uint32
	var start, childStart, end, kernel, user windows.Filetime
	if windows.QueryFullProcessImageName(parent, 0, &image[0], &size) != nil ||
		!strings.EqualFold(windows.UTF16ToString(image[:size]), filepath.Join(filepath.Dir(self), "Gemini Enhanced.exe")) ||
		windows.ProcessIdToSessionId(uint32(pid), &parentSession) != nil ||
		windows.ProcessIdToSessionId(windows.GetCurrentProcessId(), &childSession) != nil ||
		parentSession != childSession ||
		windows.GetProcessTimes(parent, &start, &end, &kernel, &user) != nil ||
		windows.GetProcessTimes(windows.CurrentProcess(), &childStart, &end, &kernel, &user) != nil ||
		start.Nanoseconds() >= childStart.Nanoseconds() {
		windows.CloseHandle(parent)
		return 0
	}
	return parent
}
