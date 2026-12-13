// SPDX-License-Identifier: MIT
package main

import (
	"context"
	"encoding/json"
	"gemini-connector/internal/proto"
	"gemini-connector/internal/tools"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// One local, read-only task. Separate process: no RPC client, session or account.
func inventory(in io.Reader) map[string]any {
	var req struct{ Folder string }
	if json.NewDecoder(io.LimitReader(in, 131072)).Decode(&req) != nil || !filepath.IsAbs(req.Folder) {
		return map[string]any{"error": "invalid_folder"}
	}
	store, err := tools.NewFolderStore("", nil, nil, true)
	if err != nil {
		return map[string]any{"error": "init"}
	}
	store.SetActiveAccount(strings.Repeat("0", 64), "")
	if _, _, _, err := store.MountFolderWithOptions("offline", req.Folder, ""); err != nil {
		return map[string]any{"error": "restricted"}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	disp := tools.NewDispatcher(tools.Config{Folders: store, EnableRemoteCommand: true, EnablePythonTool: true, NetworkPolicy: proto.NetworkAccessAsk})
	res := disp.Dispatch(ctx, tools.ExecContext{AccountKey: store.ActiveAccount(), ChatID: "offline"}, "list_dir", map[string]any{"DirectoryPath": req.Folder})
	if res.Data["error"] != nil {
		return map[string]any{"error": "list_failed"}
	}
	return map[string]any{"output": res.Data["output"]}
}

func runInventory() { _ = json.NewEncoder(os.Stdout).Encode(inventory(os.Stdin)) }
