package tools

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// SandboxPolicy controls Linux command isolation, file tool path restrictions,
// opt-in built-in CDP browser automation tools, Antigravity MCP config sharing,
// and opt-in pre-edit file backups.
type SandboxPolicy struct {
	CommandSandbox     bool `json:"commandSandbox"`
	RestrictFileTools  bool `json:"restrictFileTools"`
	BrowserTools       bool `json:"browserTools"`
	BrowserScriptTools bool `json:"browserScriptTools"`
	UseAntigravityMcp  bool `json:"useAntigravityMcp"`
	FileBackups        bool `json:"fileBackups"`
}

// DefaultSandboxPolicy returns the default policy matching upstream Windows 1.24.6 behavior
// (with pre-edit file backups opt-in / off by default on Linux).
func DefaultSandboxPolicy() SandboxPolicy {
	return SandboxPolicy{
		CommandSandbox:     true,
		RestrictFileTools:  true,
		BrowserTools:       false,
		BrowserScriptTools: false,
		UseAntigravityMcp:  true,
		FileBackups:        false,
	}
}

// DefaultSandboxConfigPath returns $XDG_CONFIG_HOME/gemini-desktop/sandbox.json
// or ~/.config/gemini-desktop/sandbox.json.
func DefaultSandboxConfigPath() (string, error) {
	if cfgHome := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); cfgHome != "" {
		return filepath.Join(cfgHome, "gemini-desktop", "sandbox.json"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return "", errors.New("cannot determine user config directory")
	}
	return filepath.Join(home, ".config", "gemini-desktop", "sandbox.json"), nil
}

// SandboxPolicyStore persists SandboxPolicy and applies environment overrides.
type SandboxPolicyStore struct {
	mu         sync.Mutex
	filePath   string
	policy     SandboxPolicy
	lastExists bool
	lastInfo   os.FileInfo
}

// NewSandboxPolicyStore loads or initializes a SandboxPolicyStore at filePath.
// When filePath is empty, DefaultSandboxConfigPath() is used.
func NewSandboxPolicyStore(filePath string) (*SandboxPolicyStore, error) {
	if strings.TrimSpace(filePath) == "" {
		var err error
		filePath, err = DefaultSandboxConfigPath()
		if err != nil {
			return nil, err
		}
	}
	s := &SandboxPolicyStore{
		filePath: filePath,
		policy:   DefaultSandboxPolicy(),
	}
	if err := s.load(); err != nil {
		return nil, err
	}
	return s, nil
}

// FilePath returns the backing configuration file path.
func (s *SandboxPolicyStore) FilePath() string {
	return s.filePath
}

func (s *SandboxPolicyStore) load() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	info, err := os.Stat(s.filePath)
	if err != nil {
		if os.IsNotExist(err) {
			s.lastExists = false
			s.lastInfo = nil
			return nil
		}
		return fmt.Errorf("read sandbox policy %s: %w", s.filePath, err)
	}
	raw, err := os.ReadFile(s.filePath)
	if err != nil {
		if os.IsNotExist(err) {
			s.lastExists = false
			s.lastInfo = nil
			return nil
		}
		return fmt.Errorf("read sandbox policy %s: %w", s.filePath, err)
	}
	s.applyFileBytesLocked(raw, info)
	return nil
}

func (s *SandboxPolicyStore) reloadIfChangedLocked() {
	info, err := os.Stat(s.filePath)
	if err != nil {
		if os.IsNotExist(err) && s.lastExists {
			s.policy = DefaultSandboxPolicy()
			s.lastExists = false
			s.lastInfo = nil
		}
		return
	}
	if s.lastExists && s.lastInfo != nil &&
		os.SameFile(s.lastInfo, info) &&
		info.ModTime().Equal(s.lastInfo.ModTime()) &&
		info.Size() == s.lastInfo.Size() {
		return
	}
	raw, err := os.ReadFile(s.filePath)
	if err != nil {
		if os.IsNotExist(err) && s.lastExists {
			s.policy = DefaultSandboxPolicy()
			s.lastExists = false
			s.lastInfo = nil
		}
		return
	}
	s.applyFileBytesLocked(raw, info)
}

func (s *SandboxPolicyStore) applyFileBytesLocked(raw []byte, info os.FileInfo) {
	var loaded struct {
		CommandSandbox     *bool `json:"commandSandbox"`
		RestrictFileTools  *bool `json:"restrictFileTools"`
		BrowserTools       *bool `json:"browserTools"`
		BrowserScriptTools *bool `json:"browserScriptTools"`
		UseAntigravityMcp  *bool `json:"useAntigravityMcp"`
		FileBackups        *bool `json:"fileBackups"`
	}
	if err := json.Unmarshal(raw, &loaded); err != nil {
		// Preserve defaults/current policy if config is corrupt rather than blocking connector startup.
		s.lastExists = true
		s.lastInfo = info
		return
	}
	next := DefaultSandboxPolicy()
	if loaded.CommandSandbox != nil {
		next.CommandSandbox = *loaded.CommandSandbox
	}
	if loaded.RestrictFileTools != nil {
		next.RestrictFileTools = *loaded.RestrictFileTools
	}
	if loaded.BrowserTools != nil {
		next.BrowserTools = *loaded.BrowserTools
	}
	if loaded.BrowserScriptTools != nil {
		next.BrowserScriptTools = *loaded.BrowserScriptTools
	}
	if loaded.UseAntigravityMcp != nil {
		next.UseAntigravityMcp = *loaded.UseAntigravityMcp
	}
	if loaded.FileBackups != nil {
		next.FileBackups = *loaded.FileBackups
	}
	s.policy = next
	s.lastExists = true
	s.lastInfo = info
}

// Policy returns the effective SandboxPolicy including GEMINI_DISABLE_SANDBOX,
// GEMINI_UNRESTRICTED_FILES, GEMINI_ENABLE_BROWSER_TOOLS, GEMINI_ENABLE_BROWSER_SCRIPT_TOOLS,
// and GEMINI_ENABLE_FILE_BACKUPS overrides.
func (s *SandboxPolicyStore) Policy() SandboxPolicy {
	s.mu.Lock()
	s.reloadIfChangedLocked()
	p := s.policy
	s.mu.Unlock()
	return applyPolicyEnvOverrides(p)
}

func applyPolicyEnvOverrides(p SandboxPolicy) SandboxPolicy {
	if isTruthyEnv("GEMINI_DISABLE_SANDBOX") {
		p.CommandSandbox = false
	}
	if isTruthyEnv("GEMINI_UNRESTRICTED_FILES") {
		p.RestrictFileTools = false
	}
	if isTruthyEnv("GEMINI_ENABLE_BROWSER_TOOLS") {
		p.BrowserTools = true
	}
	if isTruthyEnv("GEMINI_ENABLE_BROWSER_SCRIPT_TOOLS") {
		p.BrowserScriptTools = true
	}
	if isTruthyEnv("GEMINI_ENABLE_FILE_BACKUPS") {
		p.FileBackups = true
	}
	return p
}

// CommandSandboxEnabled reports whether bubblewrap command isolation is active.
func (s *SandboxPolicyStore) CommandSandboxEnabled() bool {
	return s.Policy().CommandSandbox
}

// RestrictFileTools reports whether file tools are restricted to connected folders.
func (s *SandboxPolicyStore) RestrictFileTools() bool {
	return s.Policy().RestrictFileTools
}

// BrowserToolsEnabled reports whether built-in CDP browser tools (569) are enabled.
func (s *SandboxPolicyStore) BrowserToolsEnabled() bool {
	return s.Policy().BrowserTools
}

// BrowserScriptToolsEnabled reports whether page script evaluation (570) is enabled
// (only active while built-in browser tools are enabled).
func (s *SandboxPolicyStore) BrowserScriptToolsEnabled() bool {
	p := s.Policy()
	return p.BrowserTools && p.BrowserScriptTools
}

// UseAntigravityMcp reports whether Antigravity's MCP config path should be used.
func (s *SandboxPolicyStore) UseAntigravityMcp() bool {
	return s.Policy().UseAntigravityMcp
}

// FileBackupsEnabled reports whether pre-edit file backups are enabled.
func (s *SandboxPolicyStore) FileBackupsEnabled() bool {
	return s.Policy().FileBackups
}

// UpdateFileBackups updates FileBackups, persists sandbox.json atomically, and returns
// the resulting effective policy.
func (s *SandboxPolicyStore) UpdateFileBackups(fileBackups *bool) (SandboxPolicy, error) {
	if fileBackups == nil {
		return s.Policy(), nil
	}
	s.mu.Lock()
	s.reloadIfChangedLocked()
	next := s.policy
	next.FileBackups = *fileBackups
	if err := s.saveLocked(next); err != nil {
		s.mu.Unlock()
		return SandboxPolicy{}, err
	}
	s.policy = next
	s.mu.Unlock()
	return applyPolicyEnvOverrides(next), nil
}

// UpdateMcp updates UseAntigravityMcp, persists sandbox.json atomically, and returns
// the resulting effective policy.
func (s *SandboxPolicyStore) UpdateMcp(useAntigravityMcp *bool) (SandboxPolicy, error) {
	if useAntigravityMcp == nil {
		return s.Policy(), nil
	}
	s.mu.Lock()
	s.reloadIfChangedLocked()
	next := s.policy
	next.UseAntigravityMcp = *useAntigravityMcp
	if err := s.saveLocked(next); err != nil {
		s.mu.Unlock()
		return SandboxPolicy{}, err
	}
	s.policy = next
	s.mu.Unlock()
	return applyPolicyEnvOverrides(next), nil
}

// Update modifies non-nil sandbox/file fields, persists sandbox.json atomically, and returns
// the resulting effective policy.
func (s *SandboxPolicyStore) Update(commandSandbox, restrictFileTools *bool) (SandboxPolicy, error) {
	return s.UpdateAll(commandSandbox, restrictFileTools, nil, nil)
}

// UpdateAll modifies any non-nil policy fields, persists sandbox.json atomically, and returns
// the resulting effective policy.
func (s *SandboxPolicyStore) UpdateAll(commandSandbox, restrictFileTools, browserTools, browserScriptTools *bool) (SandboxPolicy, error) {
	if commandSandbox == nil && restrictFileTools == nil && browserTools == nil && browserScriptTools == nil {
		return s.Policy(), nil
	}
	s.mu.Lock()
	s.reloadIfChangedLocked()
	next := s.policy
	if commandSandbox != nil {
		next.CommandSandbox = *commandSandbox
	}
	if restrictFileTools != nil {
		next.RestrictFileTools = *restrictFileTools
	}
	if browserTools != nil {
		next.BrowserTools = *browserTools
	}
	if browserScriptTools != nil {
		next.BrowserScriptTools = *browserScriptTools
	}
	if err := s.saveLocked(next); err != nil {
		s.mu.Unlock()
		return SandboxPolicy{}, err
	}
	s.policy = next
	s.mu.Unlock()
	return applyPolicyEnvOverrides(next), nil
}

func (s *SandboxPolicyStore) saveLocked(p SandboxPolicy) error {
	dir := filepath.Dir(s.filePath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(p, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp := fmt.Sprintf("%s.%d.tmp", s.filePath, os.Getpid())
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, s.filePath); err != nil {
		return err
	}
	if info, err := os.Stat(s.filePath); err == nil {
		s.lastExists = true
		s.lastInfo = info
	}
	return nil
}

func isTruthyEnv(name string) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(name))) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}
