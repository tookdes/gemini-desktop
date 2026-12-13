package tools

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gemini-connector/internal/proto"
)

func TestCanonicalToolNameCoverage(t *testing.T) {
	cases := map[string]string{
		"list_dir":                   "ListDir",
		"ListDir":                    "ListDir",
		"view_file":                  "ViewFile",
		"read_file":                  "ViewFile",
		"write_to_file":              "WriteToFile",
		"replace_file_content":       "ReplaceFileContent",
		"multi_replace_file_content": "MultiReplaceFileContent",
		"find_by_name":               "FindByName",
		"grep_search":                "GrepSearch",
		"run_command":                "RunCommand",
		"command_status":             "CommandStatus",
		"send_command_input":         "SendCommandInput",
		"run_python":                 "RunPython",
		"find_folders":               "FindFolders",
		"connect_folders":            "ConnectFolders",
		"download_from_drive":        "DownloadFromDrive",
		"export_from_drive":          "ExportFromDrive",
		"upload_to_drive":            "UploadToDrive",
		"list_mcp":                   "ListMcpServers",
		"execute_mcp":                "ExecuteMcp",
		"browser_click":              "BrowserClick",
		"SomeUnknownTool":            "SomeUnknownTool",
	}
	for in, want := range cases {
		if got := canonicalToolName(in); got != want {
			t.Fatalf("canonicalToolName(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestApplyEditChunksSingleMultiAndWindow(t *testing.T) {
	content := "alpha\nbeta\ngamma\ndelta\n"

	out, n, err := applyEditChunks(content, []editChunk{{target: "beta", replacement: "BETA"}})
	if err != nil || n != 1 {
		t.Fatalf("single: n=%d err=%v", n, err)
	}
	if !strings.Contains(out, "BETA") || strings.Contains(out, "beta") {
		t.Fatalf("single replacement produced %q", out)
	}

	multi := "x x x"
	if _, _, err := applyEditChunks(multi, []editChunk{{target: "x", replacement: "y"}}); err == nil {
		t.Fatal("expected an error for an ambiguous match without AllowMultiple")
	}
	out2, n2, err := applyEditChunks(multi, []editChunk{{target: "x", replacement: "y", allowMultiple: true}})
	if err != nil || n2 != 3 || out2 != "y y y" {
		t.Fatalf("multi: n=%d out=%q err=%v", n2, out2, err)
	}

	win := "one\ntwo\none\n"
	out3, n3, err := applyEditChunks(win, []editChunk{{startLine: 3, endLine: 3, target: "one", replacement: "three"}})
	if err != nil || n3 != 1 {
		t.Fatalf("window: n=%d err=%v", n3, err)
	}
	if !strings.HasPrefix(out3, "one\ntwo\n") || !strings.Contains(out3, "three") {
		t.Fatalf("window replacement produced %q", out3)
	}
}

func TestFolderPersistenceAcrossRestarts(t *testing.T) {
	stateDir := t.TempDir()
	mountDir := t.TempDir()

	fs, err := NewFolderStore(stateDir, nil, func([]string) {}, true)
	if err != nil {
		t.Fatalf("NewFolderStore: %v", err)
	}
	status, _, err := fs.MountFolder(mountDir)
	if err != nil {
		t.Fatalf("MountFolder: %v", err)
	}
	if status != StatusNewlyConnected {
		t.Fatalf("mount status = %q, want %q", status, StatusNewlyConnected)
	}
	want, err := ResolveCanonical(mountDir)
	if err != nil {
		t.Fatalf("ResolveCanonical: %v", err)
	}
	if len(fs.MountedPaths()) == 0 {
		t.Fatal("no mounted paths after mount")
	}

	// Simulate an app restart: a fresh store must reload from disk.
	fs2, err := NewFolderStore(stateDir, nil, nil, nil)
	if err != nil {
		t.Fatalf("reload NewFolderStore: %v", err)
	}
	found := false
	for _, p := range fs2.MountedPaths() {
		if strings.EqualFold(filepath.Clean(p), want) {
			found = true
		}
	}
	if !found {
		t.Fatalf("persisted mounts %v did not include %q", fs2.MountedPaths(), want)
	}
}

func TestRunCommandEchoViaCmdExe(t *testing.T) {
	cm := NewCommandManager(NewSandbox())
	dir := t.TempDir()
	res, err := cm.StartWithOptions("chat-echo", "echo hello_windows", CommandStartOptions{
		WorkingDir: dir,
		WaitMs:     10000,
	})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	defer cm.TerminateAll()
	if res["status"] != "completed" {
		t.Fatalf("status = %v, result = %v", res["status"], res)
	}
	stdout, _ := res["stdout"].(string)
	if !strings.Contains(strings.ToLower(stdout), "hello_windows") {
		t.Fatalf("stdout = %q, want it to contain hello_windows", stdout)
	}
}

func TestFindAndConnectFolders(t *testing.T) {
	stateDir := t.TempDir()
	mountDir := t.TempDir()

	fs, err := NewFolderStore(stateDir, nil, func([]string) {}, func() bool { return true })
	if err != nil {
		t.Fatalf("NewFolderStore: %v", err)
	}
	if _, _, err := fs.MountFolder(mountDir); err != nil {
		t.Fatalf("MountFolder: %v", err)
	}
	if err := fs.SetAllowFolderSearch(true); err != nil {
		t.Fatalf("SetAllowFolderSearch: %v", err)
	}

	d := NewDispatcher(Config{Folders: fs, EnableRemoteCommand: true})
	execCtx := ExecContext{ChatID: "chat-1", AccountKey: "default"}

	// connect_folders attaches an already-mounted folder to the chat.
	connectRes := d.Dispatch(context.Background(), execCtx, "connect_folders", map[string]any{
		"Paths": []any{mountDir},
	})
	if connectRes.Data == nil || connectRes.Data["error"] != nil {
		t.Fatalf("connect_folders error: %v", connectRes.Data)
	}
	connected, _ := connectRes.Data["connected_folders"].([]string)
	if len(connected) == 0 {
		t.Fatalf("connect_folders returned no connected folders: %v", connectRes.Data)
	}

	// find_folders searches under the user profile; point it at an isolated tree.
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, "workspace", "ProjectAtlas"), 0o755); err != nil {
		t.Fatalf("prepare home: %v", err)
	}
	t.Setenv("USERPROFILE", home)
	t.Setenv("HOME", home)

	findRes := d.Dispatch(context.Background(), execCtx, "find_folders", map[string]any{
		"FolderPattern": "Project*",
	})
	if findRes.Data == nil || findRes.Data["error"] != nil {
		t.Fatalf("find_folders error: %v", findRes.Data)
	}
	matches, _ := findRes.Data["matches"].([]map[string]any)
	if len(matches) == 0 {
		t.Fatalf("find_folders found no matches: %v", findRes.Data)
	}
}

func TestRobinStructFromMapResultCompatibility(t *testing.T) {
	result := ToolResult{Data: map[string]any{
		"status":    "completed",
		"exit_code": 0,
		"stdout":    "hello",
		"matches":   []string{"a", "b"},
		"nested":    map[string]any{"k": 1.0},
	}}
	rs, err := proto.RobinStructFromMap(result.Data)
	if err != nil {
		t.Fatalf("RobinStructFromMap: %v", err)
	}
	back := rs.AsMap()
	if back["stdout"] != "hello" {
		t.Fatalf("round-trip stdout = %v", back["stdout"])
	}
	if _, ok := back["matches"]; !ok {
		t.Fatalf("round-trip lost matches: %v", back)
	}
}

// TestDispatchOnResult verifies the Windows compatibility hook: Dispatch reports
// the canonical tool name and success flag to OnResult.
func TestDispatchOnResult(t *testing.T) {
	d := NewDispatcher(Config{})
	var gotName string
	var gotOK bool
	called := false
	d.OnResult = func(name string, ok bool) {
		called = true
		gotName = name
		gotOK = ok
	}
	// Unknown tool yields a soft error -> ok=false, canonical name unchanged.
	d.Dispatch(context.Background(), ExecContext{ChatID: "c"}, "TotallyUnknown", map[string]any{})
	if !called || gotName != "TotallyUnknown" || gotOK {
		t.Fatalf("OnResult called=%v name=%q ok=%v", called, gotName, gotOK)
	}
	// list_dir without Folders still resolves and reports ListDir.
	called = false
	d.Dispatch(context.Background(), ExecContext{ChatID: "c"}, "list_dir", map[string]any{})
	if !called || gotName != "ListDir" {
		t.Fatalf("OnResult called=%v name=%q", called, gotName)
	}
}
