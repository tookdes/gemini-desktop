package tools

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const (
	defaultRunPythonTimeout = 60 * time.Second
	maxPythonOutputBytes    = 256 * 1024
)

// PythonBinary returns the path to a working python interpreter. It probes
// "python" first and "python3" second, and actually runs `<bin> --version` to
// reject the Microsoft Store alias stubs (which exit 9009 and only open the
// Store).
func PythonBinary() (string, error) {
	var lastErr error
	for _, name := range []string{"python", "python3"} {
		bin, err := exec.LookPath(name)
		if err != nil || strings.TrimSpace(bin) == "" {
			if err != nil {
				lastErr = err
			}
			continue
		}
		probeCtx, probeCancel := context.WithTimeout(context.Background(), 3*time.Second)
		probeCmd := exec.CommandContext(probeCtx, bin, "--version")
		hideWindow(probeCmd)
		vErr := probeCmd.Run()
		probeCancel()
		if vErr == nil {
			return bin, nil
		} else {
			lastErr = vErr
		}
	}
	if lastErr == nil {
		lastErr = errors.New("python interpreter not found on PATH")
	}
	return "", lastErr
}

// PythonAvailable reports whether a working python interpreter is installed.
func PythonAvailable() bool {
	_, err := PythonBinary()
	return err == nil
}

func (d *Dispatcher) handleRunPython(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	if !d.EnableRemoteCommand || !d.EnablePythonTool {
		return SoftError("Running Python is unavailable on this device: remote command or Python execution is disabled.")
	}

	code, ok := ArgString(args, "Code", "code")
	if !ok || strings.TrimSpace(code) == "" {
		return SoftError("Missing required parameter: Code")
	}

	pyBin, err := PythonBinary()
	if err != nil {
		return SoftError("The Python environment could not be set up on this Windows machine: python is not installed.")
	}

	var chatFolders []string
	var writableDirs []string
	var taskDir string
	if d.Folders != nil {
		chatFolders = d.Folders.ChatFolders(execCtx.AccountKey, execCtx.ChatID)
		writableDirs = append(writableDirs, chatFolders...)
		if td, err := d.Folders.ChatTaskDir(execCtx.AccountKey, execCtx.ChatID); err == nil && td != "" {
			taskDir = td
			writableDirs = appendUnique(writableDirs, td)
		}
	}

	var cwd string
	switch {
	case taskDir != "":
		cwd = taskDir
	case len(chatFolders) > 0:
		cwd = chatFolders[0]
	case d.Folders != nil && !d.Folders.RestrictFileTools():
		if home, herr := os.UserHomeDir(); herr == nil && strings.TrimSpace(home) != "" {
			cwd = home
		} else {
			cwd = os.TempDir()
		}
	case len(writableDirs) > 0:
		cwd = writableDirs[0]
	default:
		return SoftError("No sandbox directory is connected for this chat.")
	}

	scratchTmp := ""
	if taskDir != "" {
		scratchTmp = filepath.Join(taskDir, "tmp")
		_ = os.MkdirAll(scratchTmp, 0o700)
	}

	var argv []string
	var scriptPath string
	if scratchTmp != "" {
		f, fErr := os.CreateTemp(scratchTmp, "run_python_*.py")
		if fErr == nil {
			scriptPath = f.Name()
			if _, wErr := f.WriteString(code); wErr != nil {
				_ = f.Close()
				_ = os.Remove(scriptPath)
				return SoftError("Failed to stage Python script: %v", wErr)
			}
			_ = f.Close()
			_ = os.Chmod(scriptPath, 0o600)
			defer os.Remove(scriptPath)
			argv = []string{pyBin, "-u", scriptPath}
		}
	}
	if len(argv) == 0 {
		argv = []string{pyBin, "-u", "-c", code}
	}

	envExtras := []string{
		"PYTHONUNBUFFERED=1",
		"PYTHONDONTWRITEBYTECODE=1",
	}
	if taskDir != "" {
		envExtras = append(envExtras, "GEMINI_WORKSPACE_DIR="+taskDir)
	}

	var sb *Sandbox
	if d.Commands != nil && d.Commands.Sandbox != nil {
		sb = d.Commands.Sandbox
	} else {
		sb = NewSandbox()
	}

	timeout := d.RunPythonTimeout
	if timeout <= 0 {
		timeout = defaultRunPythonTimeout
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var roDirs []string
	if sc := d.skillCacheDir(); sc != "" {
		roDirs = append(roDirs, sc)
	}

	cmd, _, err := sb.PrepareExec(context.Background(), SandboxConfig{
		WorkingDir:   cwd,
		WritableDirs: writableDirs,
		ReadOnlyDirs: roDirs,
		AllowNetwork: false,
		ScratchTmp:   scratchTmp,
		Env:          envExtras,
	}, argv)
	if err != nil {
		return SoftError("Failed to prepare Python sandbox: %v", err)
	}
	cmd.WaitDelay = commandWaitDelay
	cmd.Stdin = nil

	outBuf := newOutputBuffer(maxPythonOutputBytes)
	errBuf := newOutputBuffer(maxPythonOutputBytes)
	cmd.Stdout = outBuf
	cmd.Stderr = errBuf

	job := newWinJob()
	defer job.Close()
	if err := cmd.Start(); err != nil {
		return SoftError("Failed to start Python: %v", err)
	}
	pid := 0
	if cmd.Process != nil {
		pid = cmd.Process.Pid
		_ = job.AssignPid(pid)
	}

	waitCh := make(chan error, 1)
	go func() {
		waitCh <- cmd.Wait()
	}()

	var waitErr error
	select {
	case waitErr = <-waitCh:
	case <-runCtx.Done():
		job.Terminate()
		if pid > 0 {
			killProcessTree(pid)
		}
		select {
		case <-waitCh:
		case <-time.After(terminateGraceTimeout):
			if cmd.Process != nil {
				_ = cmd.Process.Kill()
			}
			<-waitCh
		}
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			return SoftError("run_python timed out after %s. The script was killed and nothing it printed was returned; any files it wrote before that remain. Do not rerun it unchanged: split the work into smaller run_python calls and save intermediate results to files.", timeout)
		}
		return SoftError("run_python cancelled: %v", runCtx.Err())
	}
	if errors.Is(waitErr, exec.ErrWaitDelay) {
		waitErr = nil
	}

	exitCode := 0
	if waitErr != nil {
		var exitErr *exec.ExitError
		if errors.As(waitErr, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			return SoftError("Failed to execute Python: %v", waitErr)
		}
	}

	stdoutStr, _ := outBuf.String(maxPythonOutputBytes)
	stderrStr, _ := errBuf.String(maxPythonOutputBytes)
	return ToolResult{Data: map[string]any{
		"stdout":    stdoutStr,
		"stderr":    stderrStr,
		"exit_code": exitCode,
	}}
}
