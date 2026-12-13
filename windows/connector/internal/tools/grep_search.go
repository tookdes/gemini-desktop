// SPDX-License-Identifier: MIT
package tools

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	grepSearchTimeout     = 20 * time.Second
	grepMaxFilesScanned   = 20000
	grepMaxBytesScanned   = 256 * 1024 * 1024 // 256 MiB
	grepLineTruncateBytes = 300
)

var grepSkipDirs = map[string]struct{}{
	".git":          {},
	"node_modules":  {},
	"target":        {},
	"build":         {},
	"dist":          {},
	".gradle":       {},
	".venv":         {},
	"venv":          {},
	"__pycache__":   {},
	".next":         {},
	".nuxt":         {},
	".cache":        {},
	"vendor":        {},
	".idea":         {},
	".tox":          {},
	".mypy_cache":   {},
	".pytest_cache": {},
	"coverage":      {},
	".turbo":        {},
	".svelte-kit":   {},
}

var grepSkipExts = map[string]struct{}{
	".png": {}, ".jpg": {}, ".jpeg": {}, ".gif": {}, ".webp": {}, ".ico": {}, ".bmp": {},
	".pdf": {}, ".zip": {}, ".tar": {}, ".gz": {}, ".bz2": {}, ".xz": {}, ".zst": {}, ".7z": {}, ".rar": {},
	".jar": {}, ".war": {}, ".ear": {}, ".class": {},
	".o": {}, ".a": {}, ".so": {}, ".dylib": {}, ".dll": {}, ".exe": {}, ".rlib": {}, ".rmeta": {}, ".wasm": {},
	".pyc": {}, ".pyo": {},
	".mp3": {}, ".mp4": {}, ".mov": {}, ".avi": {}, ".mkv": {}, ".wav": {}, ".flac": {},
	".woff": {}, ".woff2": {}, ".ttf": {}, ".otf": {}, ".eot": {},
	".db": {}, ".sqlite": {}, ".sqlite3": {},
	".bin": {}, ".dat": {}, ".pack": {}, ".idx": {}, ".bundle": {},
}

type grepMatcher struct {
	useRegex        bool
	caseInsensitive bool
	queryBytes      []byte
	lowerASCII      []byte
	prefixBytes     []byte
	prefixComplete  bool
	re              *regexp.Regexp
}

func newGrepMatcher(query string, isRegex, caseInsensitive bool) (*grepMatcher, error) {
	m := &grepMatcher{
		useRegex:        isRegex,
		caseInsensitive: caseInsensitive,
	}
	if isRegex {
		pat := query
		if caseInsensitive {
			pat = "(?i)" + pat
		}
		re, err := regexp.Compile(pat)
		if err != nil {
			return nil, err
		}
		m.re = re
		if !caseInsensitive {
			if prefix, complete := re.LiteralPrefix(); prefix != "" {
				m.prefixBytes = []byte(prefix)
				m.prefixComplete = complete
			}
		}
		return m, nil
	}

	m.queryBytes = []byte(query)
	if caseInsensitive {
		if isASCIIString(query) {
			m.lowerASCII = []byte(strings.ToLower(query))
		} else {
			m.re = regexp.MustCompile("(?i)" + regexp.QuoteMeta(query))
		}
	}
	return m, nil
}

func (m *grepMatcher) matchLine(line []byte) bool {
	if m.useRegex {
		if len(m.prefixBytes) > 0 {
			if !bytes.Contains(line, m.prefixBytes) {
				return false
			}
			if m.prefixComplete {
				return true
			}
		}
		return m.re.Match(line)
	}
	if !m.caseInsensitive {
		return bytes.Contains(line, m.queryBytes)
	}
	if len(m.lowerASCII) > 0 {
		return containsFoldASCII(line, m.lowerASCII)
	}
	return m.re.Match(line)
}

func isASCIIString(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}

func containsFoldASCII(haystack, lowerNeedle []byte) bool {
	nLen := len(lowerNeedle)
	if nLen == 0 {
		return true
	}
	hLen := len(haystack)
	if nLen > hLen {
		return false
	}
	first := lowerNeedle[0]
	limit := hLen - nLen
	for i := 0; i <= limit; i++ {
		b := haystack[i]
		if b >= 'A' && b <= 'Z' {
			b += 'a' - 'A'
		}
		if b != first {
			continue
		}
		matched := true
		for j := 1; j < nLen; j++ {
			c := haystack[i+j]
			if c >= 'A' && c <= 'Z' {
				c += 'a' - 'A'
			}
			if c != lowerNeedle[j] {
				matched = false
				break
			}
		}
		if matched {
			return true
		}
	}
	return false
}

func truncateGrepLine(s string, maxBytes int) string {
	if maxBytes <= 0 || len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut] + "..."
}

func shouldSkipGrepDir(name string) bool {
	_, skip := grepSkipDirs[strings.ToLower(name)]
	return skip
}

func shouldSkipGrepExt(fp string) bool {
	_, skip := grepSkipExts[strings.ToLower(filepath.Ext(fp))]
	return skip
}

type rgJSONEvent struct {
	Type string `json:"type"`
	Data struct {
		Path struct {
			Text string `json:"text"`
		} `json:"path"`
		Lines struct {
			Text string `json:"text"`
		} `json:"lines"`
		LineNumber int `json:"line_number"`
	} `json:"data"`
}

func readLineNoLimit(r *bufio.Reader) ([]byte, error) {
	var buf []byte
	for {
		chunk, isPrefix, err := r.ReadLine()
		if len(chunk) > 0 {
			buf = append(buf, chunk...)
		}
		if !isPrefix || err != nil {
			return buf, err
		}
	}
}

func (d *Dispatcher) grepWithRG(
	parentCtx, searchCtx context.Context,
	execCtx ExecContext,
	rgPath, root, query string,
	isRegex, caseInsensitive bool,
) ([]map[string]any, bool, bool, error) {
	rgCtx, rgCancel := context.WithCancel(searchCtx)
	defer rgCancel()

	rgArgs := []string{
		"--json",
		"--no-follow",
		"--hidden",
		fmt.Sprintf("--max-filesize=%d", maxGrepFileBytes),
	}
	for dir := range grepSkipDirs {
		rgArgs = append(rgArgs, "--glob=!"+dir+"/")
	}
	if caseInsensitive {
		rgArgs = append(rgArgs, "-i")
	} else {
		rgArgs = append(rgArgs, "-s")
	}
	if !isRegex {
		rgArgs = append(rgArgs, "-F")
	}
	rgArgs = append(rgArgs, "-e", query, "--", root)

	cmd := exec.CommandContext(rgCtx, rgPath, rgArgs...)
	hideWindow(cmd)

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, false, false, err
	}
	if err := cmd.Start(); err != nil {
		return nil, false, false, err
	}

	job := newWinJob()
	if job != nil {
		_ = job.AssignPid(cmd.Process.Pid)
		defer job.Close()
	}

	var results []map[string]any
	truncated := false
	reader := bufio.NewReaderSize(stdout, 64*1024)
	matchMarker := []byte(`"type":"match"`)

	for {
		line, readErr := readLineNoLimit(reader)
		if len(line) > 0 && bytes.Contains(line, matchMarker) {
			var ev rgJSONEvent
			if json.Unmarshal(line, &ev) == nil && ev.Type == "match" && ev.Data.Path.Text != "" {
				fp := filepath.Clean(ev.Data.Path.Text)
				if _, authErr := d.authorizeReadOnly(execCtx, fp); authErr == nil {
					text := strings.TrimRight(ev.Data.Lines.Text, "\r\n")
					results = append(results, map[string]any{
						"path":         fp,
						"line_number":  ev.Data.LineNumber,
						"line_content": truncateGrepLine(text, grepLineTruncateBytes),
					})
					if len(results) >= maxGrepMatches {
						truncated = true
						rgCancel()
						if job != nil {
							job.Terminate()
						}
						break
					}
				}
			}
		}
		if readErr != nil {
			break
		}
	}

	if searchCtx.Err() != nil && job != nil {
		job.Terminate()
	}
	waitErr := cmd.Wait()

	if truncated {
		return results, true, false, nil
	}
	if parentCtx != nil && parentCtx.Err() != nil {
		return nil, false, false, parentCtx.Err()
	}
	if errors.Is(searchCtx.Err(), context.DeadlineExceeded) {
		return results, true, true, nil
	}
	if waitErr != nil {
		var exitErr *exec.ExitError
		if errors.As(waitErr, &exitErr) && exitErr.ExitCode() == 1 {
			return results, false, false, nil
		}
		return nil, false, false, waitErr
	}
	return results, false, false, nil
}

func (d *Dispatcher) handleGrepSearch(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	rawPath, ok := ArgString(args, "SearchPath", "search_path")
	if !ok || strings.TrimSpace(rawPath) == "" {
		return SoftError("Missing required parameter: SearchPath")
	}
	query, ok := ArgString(args, "Query", "query")
	if !ok || query == "" {
		return SoftError("Missing required parameter: Query")
	}
	caseInsensitive, _ := ArgBool(args, "CaseInsensitive", "case_insensitive")
	isRegex, _ := ArgBool(args, "IsRegex", "is_regex")

	root, err := d.authorizeReadOnly(execCtx, rawPath)
	if err != nil {
		return SoftError("%v", err)
	}
	info, err := os.Stat(root)
	if err != nil {
		return SoftError("Failed to read %s: %v", root, err)
	}

	matcher, err := newGrepMatcher(query, isRegex, caseInsensitive)
	if err != nil {
		return SoftError("Invalid regular expression: %v", err)
	}

	if ctx == nil {
		ctx = context.Background()
	}
	searchCtx, cancel := context.WithTimeout(ctx, grepSearchTimeout)
	defer cancel()

	// Fast path: delegate directory searches to ripgrep (`rg`) when installed.
	// Single-file searches stay on the Go path so UTF-16 files are decoded reliably.
	if info.IsDir() {
		if rgPath, lookErr := exec.LookPath("rg"); lookErr == nil && rgPath != "" {
			if rgResults, rgTrunc, rgTimedOut, rgErr := d.grepWithRG(ctx, searchCtx, execCtx, rgPath, root, query, isRegex, caseInsensitive); rgErr == nil {
				out := map[string]any{
					"results":     rgResults,
					"match_count": len(rgResults),
					"query":       query,
				}
				if rgResults == nil {
					out["results"] = []map[string]any{}
				}
				var notes []string
				if rgTimedOut {
					notes = append(notes, fmt.Sprintf("Search timed out after %s; partial results returned.", grepSearchTimeout))
				} else if rgTrunc {
					notes = append(notes, fmt.Sprintf("Results truncated at %d matches.", maxGrepMatches))
				}
				if len(notes) > 0 {
					out["note"] = strings.Join(notes, " ")
				}
				return ToolResult{Data: out}
			}
		}
	}

	var results []map[string]any
	var unreadable []string
	var skippedLarge []string
	truncated := false
	timedOut := false
	budgetReached := false
	filesScanned := 0
	var bytesScanned int64

	searchFile := func(fp string) error {
		if searchCtx.Err() != nil {
			timedOut = errors.Is(searchCtx.Err(), context.DeadlineExceeded)
			return fs.SkipAll
		}
		if info.IsDir() && shouldSkipGrepExt(fp) {
			return nil
		}
		linfo, lerr := os.Lstat(fp)
		if lerr != nil {
			unreadable = append(unreadable, fp)
			return nil
		}
		if linfo.Mode()&os.ModeSymlink != 0 && !d.isAuthorizedSymlinkTargetReadOnly(execCtx, fp) {
			unreadable = append(unreadable, fp)
			return nil
		}
		st, err := os.Stat(fp)
		if err != nil {
			unreadable = append(unreadable, fp)
			return nil
		}
		if !st.Mode().IsRegular() {
			return nil
		}
		if st.Size() > maxGrepFileBytes {
			skippedLarge = append(skippedLarge, fp)
			return nil
		}
		if filesScanned >= grepMaxFilesScanned || bytesScanned+st.Size() > grepMaxBytesScanned {
			budgetReached = true
			return fs.SkipAll
		}
		data, err := os.ReadFile(fp)
		if err != nil {
			unreadable = append(unreadable, fp)
			return nil
		}
		filesScanned++
		bytesScanned += int64(len(data))

		if decoded, isUTF16 := decodeUTF16(data); isUTF16 {
			data = decoded
		}
		if isBinaryData(data) {
			return nil
		}

		lineNum := 0
		rem := data
		for len(rem) > 0 {
			lineNum++
			idx := bytes.IndexByte(rem, '\n')
			var line []byte
			if idx < 0 {
				line = rem
				rem = nil
			} else {
				line = rem[:idx]
				rem = rem[idx+1:]
			}
			line = bytes.TrimSuffix(line, []byte{'\r'})
			if matcher.matchLine(line) {
				results = append(results, map[string]any{
					"path":         fp,
					"line_number":  lineNum,
					"line_content": truncateGrepLine(string(line), grepLineTruncateBytes),
				})
				if len(results) >= maxGrepMatches {
					truncated = true
					return fs.SkipAll
				}
			}
		}
		return nil
	}

	if !info.IsDir() {
		_ = searchFile(root)
	} else {
		_ = filepath.WalkDir(root, func(p string, entry fs.DirEntry, walkErr error) error {
			if searchCtx.Err() != nil {
				timedOut = errors.Is(searchCtx.Err(), context.DeadlineExceeded)
				return fs.SkipAll
			}
			if walkErr != nil {
				unreadable = append(unreadable, p)
				return nil
			}
			if entry.Type()&fs.ModeSymlink != 0 && !d.isAuthorizedSymlinkTargetReadOnly(execCtx, p) {
				unreadable = append(unreadable, p)
				return nil
			}
			if entry.IsDir() {
				if p != root && shouldSkipGrepDir(entry.Name()) {
					return filepath.SkipDir
				}
				return nil
			}
			return searchFile(p)
		})
	}

	out := map[string]any{
		"results":     results,
		"match_count": len(results),
		"query":       query,
	}
	if results == nil {
		out["results"] = []map[string]any{}
	}
	var notes []string
	if timedOut {
		notes = append(notes, fmt.Sprintf("Search timed out after %s; partial results returned.", grepSearchTimeout))
	} else if truncated {
		notes = append(notes, fmt.Sprintf("Results truncated at %d matches.", maxGrepMatches))
	} else if budgetReached {
		notes = append(notes, fmt.Sprintf("Search stopped after scan budget (%d files / %d MiB).", grepMaxFilesScanned, grepMaxBytesScanned>>20))
	}
	if len(unreadable) > 0 {
		out["unreadable"] = unreadable
		notes = append(notes, fmt.Sprintf("Skipped %d unreadable or unconnected path(s).", len(unreadable)))
	}
	if len(skippedLarge) > 0 {
		out["skipped_large_files"] = skippedLarge
		notes = append(notes, fmt.Sprintf("Skipped %d file(s) exceeding %d bytes.", len(skippedLarge), maxGrepFileBytes))
	}
	if len(notes) > 0 {
		out["note"] = strings.Join(notes, " ")
	}
	return ToolResult{Data: out}
}
