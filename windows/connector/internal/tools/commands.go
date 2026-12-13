package tools

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

const (
	defaultOutputCapBytes = 64 * 1024
	maxCommandLifetime    = 30 * time.Minute
	finishedTTL           = 15 * time.Minute
	maxRetainedCommands   = 64
	terminateGraceTimeout = 500 * time.Millisecond
	commandWaitDelay      = 2 * time.Second
)

type outputBuffer struct {
	mu      sync.Mutex
	head    []byte
	tail    []byte
	cap     int
	dropped int64
}

func newOutputBuffer(capBytes int) *outputBuffer {
	if capBytes <= 0 {
		capBytes = defaultOutputCapBytes
	}
	return &outputBuffer{cap: capBytes}
}

func (b *outputBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	n := len(p)
	if n == 0 {
		return 0, nil
	}
	half := b.cap / 2
	if len(b.head) < half {
		take := half - len(b.head)
		if take > n {
			take = n
		}
		b.head = append(b.head, p[:take]...)
		p = p[take:]
	}
	if len(p) > 0 {
		if len(p) >= half {
			b.dropped += int64(len(b.tail)) + int64(len(p)-half)
			b.tail = append(b.tail[:0], p[len(p)-half:]...)
		} else {
			combined := len(b.tail) + len(p)
			if combined > half {
				excess := combined - half
				b.dropped += int64(excess)
				copy(b.tail, b.tail[excess:])
				b.tail = b.tail[:len(b.tail)-excess]
			}
			b.tail = append(b.tail, p...)
		}
	}
	return n, nil
}

func trimIncompleteUTF8End(b []byte) []byte {
	n := len(b)
	for i := 1; i <= utf8.UTFMax-1 && i <= n; i++ {
		pos := n - i
		if utf8.RuneStart(b[pos]) {
			if !utf8.FullRune(b[pos:]) {
				return b[:pos]
			}
			return b
		}
	}
	if n > 0 && !utf8.RuneStart(b[0]) && n < utf8.UTFMax {
		return nil
	}
	return b
}

func trimIncompleteUTF8Start(b []byte) []byte {
	i := 0
	for i < len(b) && i < utf8.UTFMax-1 && !utf8.RuneStart(b[i]) {
		i++
	}
	return b[i:]
}

func (b *outputBuffer) String(limit int) (string, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	var buf bytes.Buffer
	truncated := b.dropped > 0
	if truncated {
		buf.Write(trimIncompleteUTF8End(b.head))
		fmt.Fprintf(&buf, "\n... [%d bytes truncated] ...\n", b.dropped)
		buf.Write(trimIncompleteUTF8Start(b.tail))
	} else {
		buf.Write(b.head)
		buf.Write(b.tail)
	}
	s := buf.String()
	if limit > 0 && len(s) > limit {
		s = string(trimIncompleteUTF8Start([]byte(s[len(s)-limit:])))
		truncated = true
	}
	if !utf8.ValidString(s) {
		s = strings.ToValidUTF8(s, "\uFFFD")
	}
	return s, truncated
}

type runningCommand struct {
	id         string
	chatID     string
	command    string
	workingDir string
	cmd        *exec.Cmd
	job        *winJob
	cancel     context.CancelFunc
	started    time.Time
	stdin      io.WriteCloser
	stdout     *outputBuffer
	stderr     *outputBuffer
	done       chan struct{}

	mu        sync.Mutex
	completed bool
	exitCode  int
	finished  time.Time
	execErr   error
}

// CommandManager manages foreground and background command execution per session.
type CommandManager struct {
	Sandbox *Sandbox

	mu    sync.Mutex
	seq   atomic.Uint64
	items map[string]*runningCommand
}

// NewCommandManager constructs a CommandManager using sb.
func NewCommandManager(sb *Sandbox) *CommandManager {
	if sb == nil {
		sb = NewSandbox()
	}
	return &CommandManager{
		Sandbox: sb,
		items:   make(map[string]*runningCommand),
	}
}

// CommandStartOptions configures a sandboxed or host command execution.
type CommandStartOptions struct {
	WorkingDir   string
	WritableDirs []string
	ReadOnlyDirs []string
	ScratchTmp   string
	AllowNetwork bool
	Env          []string
	WaitMs       int
	WaitCtx      context.Context
}

// Start executes commandLine inside workingDir, waiting up to waitMs before moving to background.
func (m *CommandManager) Start(chatID, commandLine, workingDir string, writableDirs []string, scratchTmp string, allowNetwork bool, waitMs int) (map[string]any, error) {
	return m.StartWithOptions(chatID, commandLine, CommandStartOptions{
		WorkingDir:   workingDir,
		WritableDirs: writableDirs,
		ScratchTmp:   scratchTmp,
		AllowNetwork: allowNetwork,
		WaitMs:       waitMs,
	})
}

// StartWithOptions executes commandLine inside opts.WorkingDir with optional read-only binds and extra env.
func (m *CommandManager) StartWithOptions(chatID, commandLine string, opts CommandStartOptions) (map[string]any, error) {
	m.sweepExpired()

	cmdCtx, cancel := context.WithTimeout(context.Background(), maxCommandLifetime)
	cmd, _, err := m.Sandbox.PrepareCommand(cmdCtx, SandboxConfig{
		CommandLine:  commandLine,
		WorkingDir:   opts.WorkingDir,
		WritableDirs: opts.WritableDirs,
		ReadOnlyDirs: opts.ReadOnlyDirs,
		AllowNetwork: opts.AllowNetwork,
		ScratchTmp:   opts.ScratchTmp,
		Env:          opts.Env,
	})
	if err != nil {
		cancel()
		return nil, err
	}
	job := newWinJob()
	// Terminate the whole child tree via Windows Job Object (with taskkill
	// fallback) and bound post-exit pipe draining so daemons do not hang Wait().
	cmd.WaitDelay = commandWaitDelay
	cmd.Cancel = func() error {
		job.Terminate()
		if cmd.Process != nil {
			killProcessTree(cmd.Process.Pid)
			return nil
		}
		return os.ErrProcessDone
	}

	stdinPipe, err := cmd.StdinPipe()
	if err != nil {
		job.Close()
		cancel()
		return nil, err
	}
	outBuf := newOutputBuffer(defaultOutputCapBytes)
	errBuf := newOutputBuffer(defaultOutputCapBytes)
	cmd.Stdout = outBuf
	cmd.Stderr = errBuf

	if err := cmd.Start(); err != nil {
		_ = stdinPipe.Close()
		job.Close()
		cancel()
		return nil, err
	}
	if cmd.Process != nil {
		_ = job.AssignPid(cmd.Process.Pid)
	}

	id := fmt.Sprintf("cmd-%d", m.seq.Add(1))
	rc := &runningCommand{
		id:         id,
		chatID:     chatID,
		command:    commandLine,
		workingDir: opts.WorkingDir,
		cmd:        cmd,
		job:        job,
		cancel:     cancel,
		started:    time.Now(),
		stdin:      stdinPipe,
		stdout:     outBuf,
		stderr:     errBuf,
		done:       make(chan struct{}),
	}

	m.mu.Lock()
	m.items[id] = rc
	m.mu.Unlock()

	go func() {
		waitErr := cmd.Wait()
		if errors.Is(waitErr, exec.ErrWaitDelay) {
			waitErr = nil
		}
		code := 0
		if waitErr != nil {
			var ee *exec.ExitError
			if errors.As(waitErr, &ee) {
				code = ee.ExitCode()
			} else {
				code = -1
			}
		}
		rc.mu.Lock()
		rc.completed = true
		rc.exitCode = code
		rc.finished = time.Now()
		rc.execErr = waitErr
		rc.mu.Unlock()
		_ = stdinPipe.Close()
		job.Close()
		cancel()
		close(rc.done)
	}()

	waitMs := opts.WaitMs
	if waitMs <= 0 {
		waitMs = 5000
	}
	if waitMs > 30000 {
		waitMs = 30000
	}
	timer := time.NewTimer(time.Duration(waitMs) * time.Millisecond)
	defer timer.Stop()

	var waitDone <-chan struct{}
	if opts.WaitCtx != nil {
		waitDone = opts.WaitCtx.Done()
	}
	select {
	case <-rc.done:
	case <-timer.C:
	case <-waitDone:
	}
	return commandOutcomeStruct(rc, 0), nil
}

// Status waits up to waitSeconds and returns the current command outcome.
func (m *CommandManager) Status(chatID, id string, waitSeconds, outputLimit int) (map[string]any, error) {
	return m.StatusWithContext(context.Background(), chatID, id, waitSeconds, outputLimit)
}

// StatusWithContext waits up to waitSeconds (or until ctx is done) and returns the command outcome.
func (m *CommandManager) StatusWithContext(ctx context.Context, chatID, id string, waitSeconds, outputLimit int) (map[string]any, error) {
	rc, err := m.lookup(chatID, id)
	if err != nil {
		return nil, err
	}
	if waitSeconds > 0 {
		if waitSeconds > 60 {
			waitSeconds = 60
		}
		timer := time.NewTimer(time.Duration(waitSeconds) * time.Second)
		defer timer.Stop()
		var waitDone <-chan struct{}
		if ctx != nil {
			waitDone = ctx.Done()
		}
		select {
		case <-rc.done:
		case <-timer.C:
		case <-waitDone:
		}
	}
	return commandOutcomeStruct(rc, outputLimit), nil
}

// SendInput writes input to stdin or terminates a running command.
func (m *CommandManager) SendInput(chatID, id, input string, terminate bool, waitMs int) (map[string]any, error) {
	return m.SendInputWithContext(context.Background(), chatID, id, input, terminate, waitMs)
}

// SendInputWithContext writes input to stdin or terminates a running command,
// unblocking its post-action wait if ctx is cancelled.
func (m *CommandManager) SendInputWithContext(ctx context.Context, chatID, id, input string, terminate bool, waitMs int) (map[string]any, error) {
	if input != "" && terminate {
		return nil, errors.New("Input and Terminate cannot both be specified.")
	}
	if input == "" && !terminate {
		return nil, errors.New("One of Input or Terminate must be specified.")
	}
	rc, err := m.lookup(chatID, id)
	if err != nil {
		return nil, err
	}

	rc.mu.Lock()
	done := rc.completed
	rc.mu.Unlock()

	if terminate {
		if !done {
			rc.job.Terminate()
			if rc.cmd.Process != nil {
				killProcessTree(rc.cmd.Process.Pid)
			}
			select {
			case <-rc.done:
			case <-time.After(1500 * time.Millisecond):
				if rc.cmd.Process != nil {
					_ = rc.cmd.Process.Kill()
				}
			}
		}
		rc.cancel()
	} else {
		if done {
			return nil, fmt.Errorf("command %s has already exited", id)
		}
		if _, err := io.WriteString(rc.stdin, input); err != nil {
			return nil, err
		}
	}

	if waitMs <= 0 {
		waitMs = 500
	}
	if waitMs > 10000 {
		waitMs = 10000
	}
	timer := time.NewTimer(time.Duration(waitMs) * time.Millisecond)
	defer timer.Stop()
	var waitDone <-chan struct{}
	if ctx != nil {
		waitDone = ctx.Done()
	}
	select {
	case <-rc.done:
	case <-timer.C:
	case <-waitDone:
	}
	return commandOutcomeStruct(rc, 0), nil
}

// TerminateChat terminates all running commands belonging to chatID and removes
// them from tracking.
func (m *CommandManager) TerminateChat(chatID string) {
	if m == nil {
		return
	}
	m.mu.Lock()
	var toStop []*runningCommand
	for id, rc := range m.items {
		if rc.chatID == chatID {
			toStop = append(toStop, rc)
			delete(m.items, id)
		}
	}
	m.mu.Unlock()
	terminateCommands(toStop)
}

// TerminateAll terminates all tracked commands across all chats and clears tracking.
func (m *CommandManager) TerminateAll() {
	if m == nil {
		return
	}
	m.mu.Lock()
	toStop := make([]*runningCommand, 0, len(m.items))
	for _, rc := range m.items {
		toStop = append(toStop, rc)
	}
	clear(m.items)
	m.mu.Unlock()
	terminateCommands(toStop)
}

func terminateCommands(toStop []*runningCommand) {
	if len(toStop) == 0 {
		return
	}
	var active []*runningCommand
	for _, rc := range toStop {
		rc.mu.Lock()
		done := rc.completed
		rc.mu.Unlock()
		rc.job.Terminate()
		if rc.cmd != nil && rc.cmd.Process != nil {
			killProcessTree(rc.cmd.Process.Pid)
		}
		if done {
			rc.cancel()
		} else {
			active = append(active, rc)
		}
	}
	if len(active) == 0 {
		return
	}

	isAlive := func(rc *runningCommand) bool {
		select {
		case <-rc.done:
			return false
		default:
			return true
		}
	}

	deadline := time.Now().Add(terminateGraceTimeout)
	for time.Now().Before(deadline) {
		anyAlive := false
		for _, rc := range active {
			if isAlive(rc) {
				anyAlive = true
				break
			}
		}
		if !anyAlive {
			for _, rc := range active {
				rc.cancel()
			}
			return
		}
		time.Sleep(15 * time.Millisecond)
	}

	for _, rc := range active {
		if isAlive(rc) && rc.cmd != nil && rc.cmd.Process != nil {
			_ = rc.cmd.Process.Kill()
		}
		rc.cancel()
	}

	reapDeadline := time.Now().Add(time.Second)
	for time.Now().Before(reapDeadline) {
		anyAlive := false
		for _, rc := range active {
			if isAlive(rc) {
				anyAlive = true
				break
			}
		}
		if !anyAlive {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func (m *CommandManager) lookup(chatID, id string) (*runningCommand, error) {
	m.mu.Lock()
	rc, ok := m.items[strings.TrimSpace(id)]
	m.mu.Unlock()
	if !ok || (chatID != "" && rc.chatID != "" && rc.chatID != chatID) {
		return nil, fmt.Errorf("command %q not found", id)
	}
	return rc, nil
}

func (m *CommandManager) sweepExpired() {
	now := time.Now()
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.items) <= maxRetainedCommands {
		return
	}
	for id, rc := range m.items {
		rc.mu.Lock()
		expired := rc.completed && now.Sub(rc.finished) > finishedTTL
		rc.mu.Unlock()
		if expired {
			delete(m.items, id)
		}
	}
}

func commandOutcomeStruct(rc *runningCommand, outputLimit int) map[string]any {
	rc.mu.Lock()
	completed := rc.completed
	exitCode := rc.exitCode
	rc.mu.Unlock()

	outStr, outTrunc := rc.stdout.String(outputLimit)
	errStr, errTrunc := rc.stderr.String(outputLimit)

	if completed {
		res := map[string]any{
			"command_id":        rc.id,
			"command":           rc.command,
			"working_directory": rc.workingDir,
			"status":            "completed",
			"exit_code":         exitCode,
			"stdout":            outStr,
			"stderr":            errStr,
		}
		if outTrunc || errTrunc {
			res["note"] = "Output was truncated due to size limits."
		}
		return res
	}

	res := map[string]any{
		"command_id":        rc.id,
		"command":           rc.command,
		"working_directory": rc.workingDir,
		"status":            "background",
		"message":           fmt.Sprintf("Command %s is still running in the background; poll with CommandStatus.", rc.id),
		"stdout_snapshot":   outStr,
		"stderr_snapshot":   errStr,
	}
	if outTrunc || errTrunc {
		res["note"] = "Output snapshot was truncated due to size limits."
	}
	return res
}
