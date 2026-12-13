package tools

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
)

// SandboxConfig describes isolation parameters for PrepareCommand.
type SandboxConfig struct {
	CommandLine  string
	WorkingDir   string
	WritableDirs []string
	ReadOnlyDirs []string
	AllowNetwork bool
	ScratchTmp   string
	Env          []string
}

// Sandbox runs commands on Windows in a file-restricted mode: there is no
// bubblewrap/namespace isolation. The caller is responsible for confining the
// working directory to directories the user authorized.
type Sandbox struct {
	mu     sync.Mutex
	policy *SandboxPolicyStore
}

// NewSandbox constructs a Sandbox runner.
func NewSandbox() *Sandbox {
	return &Sandbox{}
}

// SetPolicy attaches an optional SandboxPolicyStore controlling whether the
// command sandbox preference is active.
func (s *Sandbox) SetPolicy(p *SandboxPolicyStore) {
	s.mu.Lock()
	s.policy = p
	s.mu.Unlock()
}

// CommandSandboxEnabled reports whether command sandboxing is currently enabled.
func (s *Sandbox) CommandSandboxEnabled() bool {
	s.mu.Lock()
	p := s.policy
	s.mu.Unlock()
	if p == nil {
		return !isTruthyEnv("GEMINI_DISABLE_SANDBOX")
	}
	return p.CommandSandboxEnabled()
}

// EffectiveAvailable reports sandbox availability to the desktop shell and cloud.
// On Windows the restricted file-access mode is always available, so this always
// returns true.
func (s *Sandbox) EffectiveAvailable() bool {
	return true
}

// Available reports whether an OS-level command sandbox is installed. Windows
// uses file-restricted mode rather than an OS process sandbox, so this is true.
func (s *Sandbox) Available() bool {
	return true
}

// SetForceFallbackForTest is retained for API parity with the Linux build. On
// Windows there is no bubblewrap path to fall back from, so it is a no-op.
func (s *Sandbox) SetForceFallbackForTest(disable bool) {}

// PrepareCommand constructs an exec.Cmd running `cmd.exe /d /s /c "<CommandLine>"`.
// Using SysProcAttr.CmdLine avoids Go's default argv escaping, which would
// turn embedded quotes into `\"` and break cmd.exe parsing.
func (s *Sandbox) PrepareCommand(ctx context.Context, cfg SandboxConfig) (cmd *exec.Cmd, sandboxed bool, err error) {
	wd := cfg.WorkingDir
	if wd == "" && len(cfg.WritableDirs) > 0 {
		wd = cfg.WritableDirs[0]
	}

	if ctx != nil {
		cmd = exec.CommandContext(ctx, "cmd.exe")
	} else {
		cmd = exec.Command("cmd.exe")
	}
	cmd.Dir = wd
	cmd.Env = hostEnv(cfg.Env)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CmdLine:       `cmd.exe /d /s /c "` + cfg.CommandLine + `"`,
		HideWindow:    true,
		CreationFlags: createNoWindow,
	}
	return cmd, false, nil
}

// PrepareExec constructs an exec.Cmd running argv with the configured working
// directory and environment.
func (s *Sandbox) PrepareExec(ctx context.Context, cfg SandboxConfig, argv []string) (cmd *exec.Cmd, sandboxed bool, err error) {
	if len(argv) == 0 {
		return nil, false, errors.New("empty exec argv")
	}
	wd := cfg.WorkingDir
	if wd == "" && len(cfg.WritableDirs) > 0 {
		wd = cfg.WritableDirs[0]
	}

	if ctx != nil {
		cmd = exec.CommandContext(ctx, argv[0], argv[1:]...)
	} else {
		cmd = exec.Command(argv[0], argv[1:]...)
	}
	cmd.Dir = wd
	cmd.Env = hostEnv(cfg.Env)
	hideWindow(cmd)
	return cmd, false, nil
}

func hostEnv(extra []string) []string {
	base := os.Environ()
	if len(extra) == 0 {
		return base
	}
	out := make([]string, 0, len(base)+len(extra))
	idx := make(map[string]int, len(base)+len(extra))
	add := func(entry string) {
		eq := strings.IndexByte(entry, '=')
		if eq <= 0 {
			out = append(out, entry)
			return
		}
		key := strings.ToUpper(entry[:eq])
		if pos, ok := idx[key]; ok {
			out[pos] = entry
			return
		}
		idx[key] = len(out)
		out = append(out, entry)
	}
	for _, e := range base {
		add(e)
	}
	for _, e := range extra {
		add(e)
	}
	return out
}
