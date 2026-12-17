// SPDX-License-Identifier: MIT
package main

import (
	"context"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"sync"

	"gemini-connector/internal/connector"
	"gemini-connector/internal/ipc"
)

const (
	connectorLogMaxBytes = 5 << 20 // 5 MiB
	connectorLogBackups  = 2
)

type rotatingFileWriter struct {
	mu       sync.Mutex
	path     string
	maxBytes int64
	backups  int
	file     *os.File
	size     int64
}

func newRotatingFileWriter(path string, maxBytes int64, backups int) (*rotatingFileWriter, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, err
	}
	var size int64
	if info, err := f.Stat(); err == nil {
		size = info.Size()
	}
	return &rotatingFileWriter{
		path:     path,
		maxBytes: maxBytes,
		backups:  backups,
		file:     f,
		size:     size,
	}, nil
}

func (w *rotatingFileWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.file == nil {
		return 0, os.ErrClosed
	}
	if w.maxBytes > 0 && w.size+int64(len(p)) > w.maxBytes {
		w.rotateLocked()
	}
	n, err := w.file.Write(p)
	w.size += int64(n)
	return n, err
}

func (w *rotatingFileWriter) rotateLocked() {
	_ = w.file.Close()
	w.file = nil
	for i := w.backups; i >= 1; i-- {
		dst := fmt.Sprintf("%s.%d", w.path, i)
		src := w.path
		if i > 1 {
			src = fmt.Sprintf("%s.%d", w.path, i-1)
		}
		_ = os.Remove(dst)
		_ = os.Rename(src, dst)
	}
	f, err := os.OpenFile(w.path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err == nil {
		w.file = f
		w.size = 0
	}
}

func (w *rotatingFileWriter) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.file == nil {
		return nil
	}
	err := w.file.Close()
	w.file = nil
	return err
}

// No standalone credentials, configurable server, shell, or remote command mode.
func main() {
	if len(os.Args) == 2 && os.Args[1] == "--watch-quit" {
		watchQuit()
		return
	}
	if len(os.Args) == 2 && os.Args[1] == "--inventory" {
		runInventory()
		return
	}
	if (len(os.Args) == 2 && os.Args[1] == "--doctor") ||
		(len(os.Args) == 3 && os.Args[1] == "--doctor" && os.Args[2] == "--json") {
		runDoctor(len(os.Args) == 3)
		return
	}
	if len(os.Args) != 2 || os.Args[1] != "--stdio" {
		os.Exit(2)
	}

	// Preserve the inherited stdout exclusively for NDJSON IPC frames and
	// redirect os.Stdout to os.Stderr so library prints cannot corrupt IPC.
	ipc.SetDefaultOutput(os.Stdout)
	os.Stdout = os.Stderr

	dir, err := os.UserConfigDir()
	if err != nil {
		os.Exit(2)
	}
	stateDir := filepath.Join(dir, "Gemini Enhanced", "tasks")

	var logWriter io.Writer = os.Stderr
	if rw, rerr := newRotatingFileWriter(filepath.Join(stateDir, "connector.log"), connectorLogMaxBytes, connectorLogBackups); rerr == nil {
		defer rw.Close()
		logWriter = rw
	}
	logger := log.New(logWriter, "", log.LstdFlags|log.LUTC)

	if err := connector.RunWindows(context.Background(), stateDir, logger); err != nil {
		logger.Printf("[connector] exiting with error: %v", err)
		os.Exit(1)
	}
}
