package tools

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	"gemini-connector/internal/proto"
)

func TestEditLocalLineEndings(t *testing.T) {
	for _, tc := range []struct {
		name, original, target, replacement, want string
	}{
		{"mixed context", "#!/bin/sh\n# note\r\necho done\n", "#!/bin/sh\n# note\necho done", "#!/bin/sh\n# memo\necho done", "#!/bin/sh\n# memo\r\necho done\n"},
		{"unterminated last line", "one\r\ntwo\r\nthree", "three", "three\nfour", "one\r\ntwo\r\nthree\r\nfour"},
		{"LF last line", "one\r\ntwo\nthree", "three", "three\r\nfour", "one\r\ntwo\nthree\nfour"},
		{"new lines in middle", "alpha\nbeta\r\ngamma\n", "alpha\nbeta\ngamma", "alpha\nNEW\nbeta\ngamma", "alpha\nNEW\r\nbeta\r\ngamma\n"},
		{"insert before unchanged CRLF", "A\nkeep\r\nB\nend", "A\nkeep\nB", "A2\nextra\nkeep\nB2", "A2\nextra\nkeep\r\nB2\nend"},
		{"delete before unchanged CRLF", "A\nextra\nkeep\r\nB\nend", "A\nextra\nkeep\nB", "A2\nkeep\nB2", "A2\nkeep\r\nB2\nend"},
		{"insert before unchanged LF", "A\r\nkeep\nB\r\nend", "A\nkeep\nB", "A2\nextra\nkeep\nB2", "A2\r\nextra\r\nkeep\nB2\r\nend"},
		{"repeated line in order", "A\nkeep\r\nmid\nkeep\nB", "A\nkeep\nmid\nkeep\nB", "A2\nextra\nkeep\nMID\nkeep\nB2", "A2\nextra\nkeep\r\nMID\nkeep\nB2"},
		{"ambiguous duplicate uses first", "A\nkeep\r\nkeep\nB", "A\nkeep\nkeep\nB", "A2\nkeep\nB2", "A2\nkeep\r\nB2"},
		{"same count insert and delete", "A\nkeep\r\nremove\nB", "A\nkeep\nremove\nB", "A2\nextra\nkeep\nB2", "A2\nextra\nkeep\r\nB2"},
		{"whole block", "x\ny\r\nz", "x\ny\nz", "A\nB\nC", "A\nB\r\nC"},
		{"delete CRLF", "x\r\ny\nz", "\ny", "", "x\nz"},
		{"Unicode", "首行\r\n中间\n末行\r\n", "中间\n末行", "🚄\n末行", "首行\r\n🚄\n末行\r\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			out, count, err := applyEditChunks(tc.original, []editChunk{{target: tc.target, replacement: tc.replacement}})
			if err != nil || count != 1 || out != tc.want {
				t.Fatalf("got %q, count=%d err=%v; want %q", out, count, err, tc.want)
			}
		})
	}
	original := "head\r\na\r\nb\na\nb\r\ntail"
	got, count, err := applyEditChunks(original, []editChunk{
		{target: "a\nb", replacement: "A\nB", allowMultiple: true},
		{target: "tail", replacement: "end\nnext", startLine: 6, endLine: 6},
	})
	if err != nil || count != 3 || got != "head\r\nA\r\nB\nA\nB\r\nend\r\nnext" {
		t.Fatalf("multiple: got %q count=%d err=%v", got, count, err)
	}
	if _, _, err := applyEditChunks(original, []editChunk{
		{target: "head\na", replacement: "one"},
		{target: "a\r\nb", replacement: "two", startLine: 2, endLine: 3},
	}); err == nil {
		t.Fatal("overlapping ranges must still fail")
	}
}

func testAttachedText(t *testing.T) (*FolderStore, ExecContext, string) {
	t.Helper()
	dir := t.TempDir()
	store, err := NewFolderStore(t.TempDir(), nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	ec := ExecContext{AccountKey: "test", ChatID: "view"}
	store.SetActiveAccount(ec.AccountKey, "")
	if _, _, err := store.AttachFolder(ec.ChatID, dir); err != nil {
		t.Fatal(err)
	}
	return store, ec, filepath.Join(dir, "lines.txt")
}

func TestEditCanceledDuringBackup(t *testing.T) {
	for _, tool := range []string{"WriteToFile", "ReplaceFileContent", "MultiReplaceFileContent"} {
		t.Run(tool, func(t *testing.T) {
			store, ec, path := testAttachedText(t)
			if err := os.WriteFile(path, []byte("before"), 0600); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			backup := &BackupManager{Folders: store, MinFreeBytes: 1, OnOutcome: func(_, outcome string, _ int64) {
				if outcome == BackupSaved {
					cancel()
				}
			}}
			d := NewDispatcher(Config{Folders: store, Backup: backup})
			args := map[string]any{"TargetFile": path, "TargetContent": "before", "ReplacementContent": "after"}
			switch tool {
			case "WriteToFile":
				args = map[string]any{"TargetFile": path, "Content": "after", "Overwrite": true}
			case "MultiReplaceFileContent":
				args = map[string]any{"TargetFile": path, "ReplacementChunks": []any{args}}
			}
			res := d.Dispatch(ctx, ec, tool, args)
			got, err := os.ReadFile(path)
			if ctx.Err() == nil || res.Data["error"] == nil || err != nil || string(got) != "before" {
				t.Fatalf("after cancellation: file=%q err=%v response=%v", got, err, res.Data)
			}
		})
	}
}

func TestViewFileLineContinuation(t *testing.T) {
	store, ec, path := testAttachedText(t)
	d := NewDispatcher(Config{Folders: store})
	long := "x" + strings.Repeat("日🚄", 30000) + "END_MARK"
	if err := os.WriteFile(path, []byte("first\r\n"+long+"\r\nexcluded\n"), 0600); err != nil {
		t.Fatal(err)
	}
	var joined strings.Builder
	start := 1
	for page := 0; ; page++ {
		if page > 10 {
			t.Fatal("continuation did not complete")
		}
		args, err := proto.StructFromMap(map[string]any{"AbsolutePath": path, "StartLine": start, "EndLine": 2})
		if err != nil {
			t.Fatal(err)
		}
		r := d.Dispatch(context.Background(), ec, "ViewFile", args.AsMap())
		payload, err := proto.RobinStructFromMap(r.Data)
		if err != nil {
			t.Fatal(err)
		}
		got := payload.AsMap()
		view, ok := got["content"].(string)
		if !ok || len(view) > maxViewBytes || !utf8.ValidString(view) || strings.Contains(view, "excluded") {
			t.Fatalf("bad page %d: %d bytes, error=%v", page, len(view), got["error"])
		}
		data, _, _ := strings.Cut(view, "\n")
		if page == 0 {
			if data != "   1: first" {
				t.Fatalf("bad first row %q", data)
			}
		} else {
			if !strings.HasPrefix(data, "   2: ") {
				t.Fatalf("wrong physical line on page %d", page)
			}
			joined.WriteString(strings.TrimPrefix(data, "   2: "))
		}
		next, more := ArgInt(got, "next_start_line")
		if !more {
			break
		}
		if next <= start || next > 1<<31-1 || !strings.Contains(view, fmt.Sprintf("StartLine=%d", next)) {
			t.Fatalf("bad continuation: %d -> %d", start, next)
		}
		start = next
	}
	if joined.String() != long {
		t.Fatalf("lost or duplicated bytes: got %d, want %d", joined.Len(), len(long))
	}
	for _, invalid := range []int{4, viewCursorBase, viewCursorBase + 1, viewCursorBase + viewPageStride + 200, 1<<31 - 1} {
		if got := viewTextPage([]string{"short", long}, invalid, 2); got.Data["content"] != "" {
			t.Fatalf("out-of-range StartLine=%d returned unexpected content", invalid)
		}
	}
}

func TestViewFileReturnsToOrdinaryLineNumbers(t *testing.T) {
	lines := []string{strings.Repeat("a", viewPageBytes+1), strings.Repeat("b", viewPageBytes+1), "tail"}
	start := 1
	for _, want := range []int{viewCursorBase + 1, 2, viewCursorBase + viewPageStride + 1, 0} {
		res := viewTextPage(lines, start, len(lines))
		next, more := ArgInt(res.Data, "next_start_line")
		if next != want || more != (want != 0) {
			t.Fatalf("StartLine %d: next=%d, want %d", start, next, want)
		}
		if !more && res.Data["content"] != "   2: b\n   3: tail\n" {
			t.Fatal("missing tail after long lines")
		}
		start = next
	}
}

func TestEditRejectsDamagedUTF16(t *testing.T) {
	for _, raw := range [][]byte{
		{0xff, 0xfe, 'x', 0, 1}, {0xff, 0xfe, 'x', 0, 0, 0xd8}, {0xfe, 0xff, 0, 'x', 0xdc, 0},
	} {
		if _, _, err := decodeEditableText(raw); err == nil {
			t.Fatalf("accepted damaged UTF-16: %x", raw)
		}
	}
	for _, enc := range []textFileEncoding{textEncodingUTF16LE, textEncodingUTF16BE} {
		meta := textFileMeta{encoding: enc, hasBOM: true}
		raw := encodeEditableText("🚄\n名字\r\n末行", meta)
		s, got, err := decodeEditableText(raw)
		if err != nil || got != meta || !bytes.Equal(encodeEditableText(s, got), raw) {
			t.Fatalf("UTF-16 round trip failed: encoding=%d err=%v", enc, err)
		}
	}
}

func BenchmarkEdit16Chunks1MiB(b *testing.B) {
	var text strings.Builder
	var chunks []editChunk
	for i := 0; i < 16; i++ {
		token := fmt.Sprintf("key_%02d", i)
		text.WriteString(token + "=" + strings.Repeat("a", 56) + "\n")
		text.WriteString(strings.Repeat(strings.Repeat("b", 63)+"\n", 1023))
		chunks = append(chunks, editChunk{target: token, replacement: "new"})
	}
	input := text.String()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, n, err := applyEditChunks(input, chunks); err != nil || n != 16 {
			b.Fatalf("edits=%d err=%v", n, err)
		}
	}
}
