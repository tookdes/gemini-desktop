// SPDX-License-Identifier: MIT
package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

// Re-run just this test with disposable binaries under the packaged names.
// Verify the handle, never terminate a process from the tests.
func TestQuitGuardOnlyRecognizesOwnPackagedParent(t *testing.T) {
	const stage = "GEMINI_QUIT_TEST_STAGE"
	switch os.Getenv(stage) {
	case "parent":
		time.Sleep(40 * time.Millisecond) // distinct creation times even with coarse system clocks
		helper, err := filepath.Abs("EnhancedTasks.exe")
		if err != nil {
			t.Fatal(err)
		}
		child := exec.Command(helper, "-test.run=^TestQuitGuardOnlyRecognizesOwnPackagedParent$")
		child.Env = append(os.Environ(), stage+"=child")
		if out, err := child.CombinedOutput(); err != nil {
			t.Fatalf("child: %v: %s", err, out)
		}
		return
	case "child":
		handle := quitParent()
		if handle != 0 {
			defer windows.CloseHandle(handle)
			pid, err := windows.GetProcessId(handle)
			if err != nil || pid != uint32(os.Getppid()) {
				t.Fatalf("unexpected parent handle: pid=%d err=%v", pid, err)
			}
		}
		if (handle != 0) != (os.Getenv("GEMINI_QUIT_TEST_MATCH") == "yes") {
			t.Fatalf("unexpected guard result: matched=%v", handle != 0)
		}
		return
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	binary, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	helper := filepath.Join(root, "EnhancedTasks.exe")
	if err := os.WriteFile(helper, binary, 0700); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ dir, name, match string }{
		{root, "Gemini Enhanced.exe", "yes"},
		{root, "Unrelated.exe", "no"},
		{t.TempDir(), "Gemini Enhanced.exe", "no"},
	} {
		parent := filepath.Join(tc.dir, tc.name)
		if err := os.WriteFile(parent, binary, 0700); err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(parent, "-test.run=^TestQuitGuardOnlyRecognizesOwnPackagedParent$")
		cmd.Dir = root
		cmd.Env = append(os.Environ(), stage+"=parent", "GEMINI_QUIT_TEST_MATCH="+tc.match)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%s: %v: %s", parent, err, out)
		}
	}
}
