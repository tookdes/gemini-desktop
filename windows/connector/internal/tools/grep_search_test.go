// SPDX-License-Identifier: MIT
package tools

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestGrepMatcherFastPaths(t *testing.T) {
	m, err := newGrepMatcher("HelloWorld", false, true)
	if err != nil {
		t.Fatalf("newGrepMatcher error: %v", err)
	}
	if !m.matchLine([]byte("prefix helloworld suffix")) {
		t.Fatal("expected ASCII fold match")
	}
	if m.matchLine([]byte("prefix hello_world suffix")) {
		t.Fatal("unexpected ASCII fold match")
	}

	reM, err := newGrepMatcher(`foo_bar\d+`, true, false)
	if err != nil {
		t.Fatalf("regex newGrepMatcher error: %v", err)
	}
	if string(reM.prefixBytes) != "foo_bar" {
		t.Fatalf("expected literal prefix foo_bar, got %q", string(reM.prefixBytes))
	}
	if !reM.matchLine([]byte("x foo_bar42 y")) {
		t.Fatal("expected regex match")
	}
	if reM.matchLine([]byte("x foo_baz42 y")) {
		t.Fatal("unexpected regex match")
	}
}

func TestTruncateGrepLineUTF8Safe(t *testing.T) {
	s := strings.Repeat("中", 120) // 360 bytes
	got := truncateGrepLine(s, 300)
	if !strings.HasSuffix(got, "...") {
		t.Fatalf("expected ellipsis suffix, got %q", got)
	}
	if len(got) > 303 {
		t.Fatalf("expected truncated length <= 303, got %d", len(got))
	}
}

func TestGrepSearchSkipsDirsAndBinaryExts(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "keep.txt"), []byte("needle_token_123\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "fake.png"), []byte("needle_token_123\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	distDir := filepath.Join(dir, "dist")
	if err := os.MkdirAll(distDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(distDir, "bundle.js"), []byte("needle_token_123\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	store, err := NewFolderStore("", []string{dir}, nil, nil)
	if err != nil {
		t.Fatalf("NewFolderStore error: %v", err)
	}
	disp := NewDispatcher(Config{Folders: store})
	res := disp.handleGrepSearch(context.Background(), ExecContext{}, map[string]any{
		"SearchPath": dir,
		"Query":      "needle_token_123",
	})
	if errStr, _ := res.Data["error"].(string); errStr != "" {
		t.Fatalf("handleGrepSearch error: %s", errStr)
	}
	results, ok := res.Data["results"].([]map[string]any)
	if !ok {
		t.Fatalf("unexpected results type: %T", res.Data["results"])
	}
	for _, r := range results {
		p, _ := r["path"].(string)
		if strings.Contains(strings.ToLower(p), string(filepath.Separator)+"dist"+string(filepath.Separator)) {
			t.Fatalf("expected dist/ to be skipped, got match in %s", p)
		}
	}
	foundKeep := false
	for _, r := range results {
		if filepath.Base(r["path"].(string)) == "keep.txt" {
			foundKeep = true
		}
	}
	if !foundKeep {
		t.Fatalf("expected match in keep.txt, got %+v", results)
	}
}
