// SPDX-License-Identifier: MIT
// The Windows edition uses only the inherited parent/child streams, never a listening socket.
package ipc

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"sync"
)

var (
	defaultOutputMu sync.Mutex
	defaultOutput   io.Writer = os.Stdout
)

// SetDefaultOutput overrides the writer used by Listen("stdio", ...).
// Call this before redirecting os.Stdout so IPC frames remain isolated from
// stray stdout writes by third-party packages.
func SetDefaultOutput(w io.Writer) {
	defaultOutputMu.Lock()
	defer defaultOutputMu.Unlock()
	if w != nil {
		defaultOutput = w
	} else {
		defaultOutput = os.Stdout
	}
}

func getDefaultOutput() io.Writer {
	defaultOutputMu.Lock()
	defer defaultOutputMu.Unlock()
	return defaultOutput
}

type Server struct {
	hooks  Hooks
	log    *log.Logger
	wmu    sync.Mutex
	conn   io.Writer
	done   chan struct{}
	pushCh chan any
	once   sync.Once
	OnCUA  func(cmd, account, requestID string, allow bool) (CUAStatus, error)
}

func Listen(name string, h Hooks) (*Server, error) {
	if name != "stdio" {
		return nil, errors.New("inherited transport required")
	}
	if h.Logger == nil {
		h.Logger = log.Default()
	}
	return &Server{
		hooks:  h,
		log:    h.Logger,
		conn:   getDefaultOutput(),
		done:   make(chan struct{}),
		pushCh: make(chan any, 64),
	}, nil
}

func (s *Server) Close() error {
	s.once.Do(func() { close(s.done) })
	return nil
}

func (s *Server) NotifyTool(name string, ok bool) {
	s.enqueueEvent(map[string]any{"cmd": "FILE_TOOL", "tool": name, "ok": ok})
}

func (s *Server) NotifyToolDetail(name string, ok bool, status string, exitCode *int) {
	evt := map[string]any{"cmd": "FILE_TOOL", "tool": name, "ok": ok}
	if status != "" {
		evt["status"] = status
	}
	if exitCode != nil {
		evt["exitCode"] = *exitCode
	}
	s.enqueueEvent(evt)
}

func (s *Server) NotifyStatus(status, accountKey string) {
	if status == "registered" || status == "registration-failed" {
		s.enqueueEvent(map[string]string{"cmd": "TASK_STATE", "status": status, "account_key": accountKey})
	}
}

func (s *Server) Serve(ctx context.Context) error {
	defer s.Close()
	go s.pushLoop(ctx)
	in := bufio.NewReaderSize(os.Stdin, 64*1024)
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-s.done:
			return nil
		default:
		}
		b, err := readLineLimited(in, maxNDJSONLineBytes)
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		if len(b) == 0 {
			continue
		}
		var msg shellMessage
		if uerr := json.Unmarshal(b, &msg); uerr != nil {
			s.log.Printf("[connector] IPC: ignoring malformed parent message: %v", uerr)
			continue
		}
		if s.handleShellMessage(&msg) {
			return nil
		}
	}
}
