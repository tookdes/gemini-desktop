// SPDX-License-Identifier: MIT
package connector

import (
	"context"
	"gemini-connector/internal/proto"
	"gemini-connector/internal/tools"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Exercise the same protobuf->session->file tool->protobuf path used by remote
// FunctionCalls, with a synthetic account and no credentials or network requests.
func TestWindowsFileTaskRoundTrip(t *testing.T) {
	w, err := newWindowsConnector(t.TempDir(), log.New(io.Discard, "", 0))
	if err != nil {
		t.Fatal(err)
	}
	defer w.close()
	key := strings.Repeat("a", 64)
	w.folders.SetActiveAccount(key, "")
	folder := t.TempDir()
	// In restricted mode, file tools operate on folders attached to the chat.
	if _, _, _, err := w.folders.MountFolderWithOptions("preview", folder, ""); err != nil {
		t.Fatal(err)
	}
	call := func(tool string, args map[string]any) *proto.FunctionCall {
		params, err := proto.StructFromMap(args)
		if err != nil {
			t.Fatal(err)
		}
		return &proto.FunctionCall{Name: tool, Args: params}
	}
	file := filepath.Join(folder, "report.md")
	create := call("write_to_file", map[string]any{"TargetFile": file, "CodeContent": "hello from a local task"})
	read := call("view_file", map[string]any{"AbsolutePath": file})
	calls := []*proto.FunctionCall{create, read, call("list_dir", map[string]any{"DirectoryPath": folder}), call("find_by_name", map[string]any{"SearchDirectory": folder, "Pattern": "*.md"}), call("grep_search", map[string]any{"SearchPath": folder, "Query": "hello"}), create, call("run_command", map[string]any{}), call("read_file", map[string]any{"AbsolutePath": filepath.Join(t.TempDir(), "elsewhere.txt")})}
	meta := tools.ExecContext{AccountKey: key, ChatID: "preview"}
	results := make(chan bool, len(calls)+1)
	w.dispatcher.OnResult = func(name string, ok bool) { results <- ok }
	responses := w.sessions.executeFunctionCalls(context.Background(), meta, calls)
	if len(responses) != len(calls) {
		t.Fatal("missing responses")
	}
	errText := make([]string, len(calls))
	for i, res := range responses {
		data := res.Response.AsMap()
		if e, ok := data["error"].(string); ok {
			errText[i] = e
		}
		if (data["error"] != nil) != (i >= 5) {
			t.Fatalf("call %d (%s): %v", i, res.Name, data)
		}
	}
	if len(results) != len(calls) {
		t.Fatal("missing tool activity update")
	}
	passed := 0
	for range calls {
		if <-results {
			passed++
		}
	}
	if passed != 5 {
		t.Fatalf("unexpected successful calls: %d; errors=%v", passed, errText)
	}
	b, err := os.ReadFile(file)
	if err != nil || string(b) != "hello from a local task" {
		t.Fatal("unexpected task result", err)
	}
	// A different account must not see folders attached to another account's chat.
	other := tools.ExecContext{AccountKey: strings.Repeat("b", 64), ChatID: "preview"}
	if w.sessions.executeFunctionCalls(context.Background(), other, []*proto.FunctionCall{read})[0].Response.AsMap()["error"] == nil {
		t.Fatal("cross-account access must be denied")
	}
}
