package tools

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWindowsPathCaseInsensitiveIsWithin(t *testing.T) {
	if !IsWithin(`C:\Users\Alice\Project`, `c:\users\alice\project\sub\file.txt`) {
		t.Fatal("IsWithin must be case-insensitive on Windows")
	}
	if IsWithin(`C:\Users\Alice\Project`, `C:\Users\Alice\Project2\file.txt`) {
		t.Fatal("IsWithin must not match sibling prefix")
	}
}

func TestWindowsUnsafePathRejection(t *testing.T) {
	cases := []string{
		`\\server\share\dir`,
		`//server/share/dir`,
		`\\?\C:\Windows\System32`,
		`C:\work\note.txt:hidden`,
		`C:\work\CON`,
		`C:\work\sub\nul.txt`,
		`C:\work\COM1`,
		`C:\work\LPT9.log`,
	}
	for _, tc := range cases {
		if !HasTraversal(tc) {
			t.Errorf("expected HasTraversal(%q) == true", tc)
		}
	}
	if HasTraversal(`C:\work\normal\file.txt`) {
		t.Error("expected normal Windows path not to trigger HasTraversal")
	}
}

func TestWindowsExpandPathBackslash(t *testing.T) {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		t.Skip("no user home dir")
	}
	got := ExpandPath(`~\Documents\demo`)
	want := filepath.Join(home, "Documents", "demo")
	if !samePath(got, want) {
		t.Fatalf("ExpandPath(~\\...) = %q, want %q", got, want)
	}
}

func TestWindowsSensitivePathsBlocked(t *testing.T) {
	appData := os.Getenv("APPDATA")
	if appData == "" {
		t.Skip("APPDATA not set")
	}
	target := filepath.Join(appData, "Gemini Enhanced", "tasks", "folders.json")
	if !isForbiddenSystemPath(strings.ToLower(target)) {
		t.Fatalf("expected %q (lowercased) to be blocked as sensitive", target)
	}
}

func TestWindowsPrepareCommandPreservesQuotes(t *testing.T) {
	sb := NewSandbox()
	cmd, _, err := sb.PrepareCommand(context.Background(), SandboxConfig{
		CommandLine: `echo "hello world"`,
		WorkingDir:  t.TempDir(),
	})
	if err != nil {
		t.Fatalf("PrepareCommand: %v", err)
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("cmd failed: %v (out=%q)", err, string(out))
	}
	got := strings.TrimSpace(string(out))
	if got != `"hello world"` {
		t.Fatalf("echo output = %q, want %q", got, `"hello world"`)
	}
}

func TestWindowsHostEnvCaseInsensitiveDedup(t *testing.T) {
	env := hostEnv([]string{"path=C:\\Custom", "GEMINI_TEST_KEY=1", "gemini_test_key=2"})
	pathCount := 0
	testVal := ""
	for _, entry := range env {
		eq := strings.IndexByte(entry, '=')
		if eq <= 0 {
			continue
		}
		k := strings.ToUpper(entry[:eq])
		if k == "PATH" {
			pathCount++
		}
		if k == "GEMINI_TEST_KEY" {
			testVal = entry[eq+1:]
		}
	}
	if pathCount != 1 {
		t.Fatalf("PATH appeared %d times in hostEnv, want 1", pathCount)
	}
	if testVal != "2" {
		t.Fatalf("GEMINI_TEST_KEY = %q, want 2", testVal)
	}
}

func TestWindowsSafeReadFileHandleVerification(t *testing.T) {
	dir := t.TempDir()
	fp := filepath.Join(dir, "sample.txt")
	if err := os.WriteFile(fp, []byte("ok"), 0o600); err != nil {
		t.Fatal(err)
	}
	data, err := safeReadFileInRoots(fp, []string{dir}, 1024)
	if err != nil {
		t.Fatalf("safeReadFileInRoots: %v", err)
	}
	if string(data) != "ok" {
		t.Fatalf("data = %q, want ok", string(data))
	}
}
