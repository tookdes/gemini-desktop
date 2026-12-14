package tools

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"gemini-connector/internal/ipc"
)

const storeVersion = 2

// Status constants matching 1.25.1 ConnectFolders & IPC replies.
const (
	StatusNewlyConnected     = "NEWLY_CONNECTED"
	StatusAlreadyConnected   = "ALREADY_CONNECTED"
	StatusFailedAccessDenied = "FAILED_ACCESS_DENIED"
	StatusFailedDriveRoot    = "FAILED_DRIVE_ROOT"
	StatusFailedUnknown      = "FAILED_UNKNOWN"
	StatusDetached           = "DETACHED"
	StatusUnmounted          = "UNMOUNTED"
	StatusUpdated            = "UPDATED"
)

var (
	ErrPathTraversal    = errors.New("path contains '..' traversal segment or NUL byte")
	ErrPathAccessDenied = errors.New("access denied: path is outside connected folders or restricted")
	ErrDriveRoot        = errors.New("drive and filesystem roots cannot be connected")
	ErrNotDirectory     = errors.New("path is not a directory")
)

type folderStoreFile struct {
	Version  int                            `json:"version"`
	Accounts map[string]*folderStoreAccount `json:"accounts"`
}

type folderStoreAccount struct {
	UserAlias            string              `json:"userAlias,omitempty"`
	AllowFolderSearch    bool                `json:"allowFolderSearch,omitempty"`
	AlertOnBackupFailure *bool               `json:"alertOnBackupFailure,omitempty"`
	PendingPurge         bool                `json:"pendingPurge,omitempty"`
	Mounted              []string            `json:"mounted,omitempty"`
	ByChat               map[string][]string `json:"byChat,omitempty"`
}

// FolderStore manages per-account mounted and per-chat attached folders persisted in XDG data dir.
type FolderStore struct {
	mu            sync.Mutex
	filePath      string
	tasksBaseDir  string
	activeAccount string
	accounts      map[string]*folderStoreAccount
	defaultDirs   []string
	onChanged     func(affectedChats []string)
	sandboxAvail  func() bool
	policy        *SandboxPolicyStore
}

// SetPolicy attaches an optional SandboxPolicyStore controlling file tool path restriction.
func (s *FolderStore) SetPolicy(p *SandboxPolicyStore) {
	s.mu.Lock()
	s.policy = p
	s.mu.Unlock()
}

// RestrictFileTools reports whether file tools are restricted to connected folders.
func (s *FolderStore) RestrictFileTools() bool {
	s.mu.Lock()
	p := s.policy
	s.mu.Unlock()
	if p == nil {
		return !isTruthyEnv("GEMINI_UNRESTRICTED_FILES")
	}
	return p.RestrictFileTools()
}

// DefaultStateBaseDir returns the base directory for connector state. On
// Windows it prefers %LOCALAPPDATA%; XDG_DATA_HOME and ~/.local/share are kept
// as fallbacks so behavior matches the Linux build when those are configured.
func DefaultStateBaseDir() (string, error) {
	if dataHome := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); dataHome != "" {
		return filepath.Join(dataHome, "gemini-desktop"), nil
	}
	if local := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); local != "" {
		return filepath.Join(local, "gemini-desktop"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return "", errors.New("cannot determine user home directory")
	}
	return filepath.Join(home, ".local", "share", "gemini-desktop"), nil
}

// NewFolderStore initializes a multi-account FolderStore at stateDir/connected_folders.json.
// sandboxAvailable may be a bool (static availability) or a func() bool (dynamic probe).
func NewFolderStore(stateDir string, defaultDirs []string, onChanged func([]string), sandboxAvailable any) (*FolderStore, error) {
	if strings.TrimSpace(stateDir) == "" {
		var err error
		stateDir, err = DefaultStateBaseDir()
		if err != nil {
			return nil, err
		}
	}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, fmt.Errorf("create folder store dir: %w", err)
	}
	var canonicalDefaults []string
	for _, d := range defaultDirs {
		if strings.TrimSpace(d) == "" {
			continue
		}
		if c, err := ResolveCanonical(d); err == nil {
			if info, statErr := os.Stat(c); statErr == nil && info.IsDir() {
				canonicalDefaults = appendUnique(canonicalDefaults, c)
			}
		}
	}
	fs := &FolderStore{
		filePath:      filepath.Join(stateDir, "connected_folders.json"),
		tasksBaseDir:  filepath.Join(stateDir, "tasks"),
		activeAccount: "default",
		accounts:      make(map[string]*folderStoreAccount),
		defaultDirs:   canonicalDefaults,
		onChanged:     onChanged,
		sandboxAvail:  normalizeSandboxAvail(sandboxAvailable),
	}
	if err := fs.load(); err != nil {
		return nil, err
	}
	return fs, nil
}

func normalizeSandboxAvail(v any) func() bool {
	switch x := v.(type) {
	case func() bool:
		return x
	case bool:
		val := x
		return func() bool { return val }
	default:
		return nil
	}
}

func (s *FolderStore) ensureAccountLocked(acct string) *folderStoreAccount {
	if acct == "" {
		acct = s.activeAccount
	}
	if acct == "" {
		acct = "default"
	}
	a, ok := s.accounts[acct]
	if !ok {
		a = &folderStoreAccount{
			ByChat: make(map[string][]string),
		}
		for _, d := range s.defaultDirs {
			a.Mounted = appendUnique(a.Mounted, d)
		}
		s.accounts[acct] = a
	}
	if a.ByChat == nil {
		a.ByChat = make(map[string][]string)
	}
	return a
}

// SetActiveAccount switches the active account key and optional display alias.
// If the account has no saved folder state yet, any non-empty settings configured
// under the pre-auth "default" account are migrated into it.
func (s *FolderStore) SetActiveAccount(accountKey, userAlias string) {
	if strings.TrimSpace(accountKey) == "" {
		accountKey = "default"
	}
	s.mu.Lock()
	s.activeAccount = accountKey
	_, existed := s.accounts[accountKey]
	a := s.ensureAccountLocked(accountKey)
	changed := false
	if !existed && accountKey != "default" {
		if def, ok := s.accounts["default"]; ok && (len(def.Mounted) > 0 || def.AllowFolderSearch || def.AlertOnBackupFailure != nil) {
			for _, p := range def.Mounted {
				a.Mounted = appendUnique(a.Mounted, p)
			}
			if def.AllowFolderSearch {
				a.AllowFolderSearch = true
			}
			if def.AlertOnBackupFailure != nil {
				v := *def.AlertOnBackupFailure
				a.AlertOnBackupFailure = &v
			}
			changed = true
		}
	}
	if a.PendingPurge {
		a.PendingPurge = false
		changed = true
	}
	if userAlias != "" && a.UserAlias != userAlias {
		a.UserAlias = userAlias
		changed = true
	}
	if changed {
		_ = s.saveLocked()
	}
	s.mu.Unlock()
}

// ActiveAccount returns the current active account key.
func (s *FolderStore) ActiveAccount() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.activeAccount
}

// ActiveAccountKey implements ipc.FolderHandler, returning the signed-in account key
// or empty string when using the pre-auth default partition.
func (s *FolderStore) ActiveAccountKey() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.activeAccount == "" || s.activeAccount == "default" {
		return ""
	}
	return s.activeAccount
}

// AlertOnBackupFailure reports whether backup failures should halt edits for accountKey.
// Defaults to true when unset, matching upstream 1.25.1.
func (s *FolderStore) AlertOnBackupFailure(accountKey string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	acct := strings.TrimSpace(accountKey)
	if acct == "" {
		acct = s.activeAccount
	}
	if acct == "" {
		acct = "default"
	}
	a, ok := s.accounts[acct]
	if !ok || a == nil || a.AlertOnBackupFailure == nil {
		return true
	}
	return *a.AlertOnBackupFailure
}

// SetAlertOnBackupFailure persists the per-account backup failure alert preference.
func (s *FolderStore) SetAlertOnBackupFailure(accountKey string, alert bool) (string, error) {
	acct := strings.TrimSpace(accountKey)
	if !IsValidAccountKey(acct) {
		return StatusFailedAccessDenied, errors.New("missing or invalid account_key")
	}
	s.mu.Lock()
	a := s.ensureAccountLocked(acct)
	prev := a.AlertOnBackupFailure
	prevVal := true
	if prev != nil {
		prevVal = *prev
	}
	changed := prev == nil || prevVal != alert
	val := alert
	a.AlertOnBackupFailure = &val
	var err error
	if changed {
		err = s.saveLocked()
		if err != nil {
			a.AlertOnBackupFailure = prev
		}
	}
	s.mu.Unlock()
	if err != nil {
		return StatusFailedUnknown, err
	}
	if changed && s.onChanged != nil {
		s.onChanged(nil)
	}
	return StatusUpdated, nil
}

// BackupInfo reports backup availability, retention hours (24h), and verified backup directory for chat.
func (s *FolderStore) BackupInfo(chat string) (bool, int, string) {
	s.mu.Lock()
	p := s.policy
	s.mu.Unlock()
	if p != nil && !p.FileBackupsEnabled() {
		return false, 0, ""
	}
	acct := s.ActiveAccount()
	if acct == "" || strings.TrimSpace(chat) == "" {
		return false, DefaultBackupRetentionHours, ""
	}
	taskDir := filepath.Join(s.tasksBaseDir, sanitizeSegment(acct), sanitizeSegment(chat))
	backupsDir := filepath.Join(taskDir, "backups")
	if !isPlainDir(taskDir) || !isPlainDir(backupsDir) {
		return false, DefaultBackupRetentionHours, ""
	}
	if ReadBackupOwner(backupsDir) != acct {
		return false, DefaultBackupRetentionHours, ""
	}
	if !hasBackupEntries(backupsDir) {
		return false, DefaultBackupRetentionHours, ""
	}
	if canon, err := ResolveCanonical(backupsDir); err == nil {
		backupsDir = canon
	}
	return true, DefaultBackupRetentionHours, backupsDir
}

func hasBackupEntries(backupsDir string) bool {
	entries, err := os.ReadDir(backupsDir)
	if err != nil {
		return false
	}
	for _, e := range entries {
		name := e.Name()
		if name == backupOwnerFilename || name == ".staging" || strings.HasSuffix(name, ".tmp") {
			continue
		}
		return true
	}
	return false
}

// ClearAccount removes persisted folder state for accountKey, drops backup owner markers,
// purges per-account task directories, and retains a pendingPurge tombstone if cleanup fails.
func (s *FolderStore) ClearAccount(accountKey string) bool {
	if !IsValidAccountKey(accountKey) {
		return false
	}
	s.mu.Lock()
	var affected []string
	var userAlias string
	if a, ok := s.accounts[accountKey]; ok && a != nil {
		for chat := range a.ByChat {
			affected = append(affected, chat)
		}
		if isUserAlias(a.UserAlias) {
			userAlias = a.UserAlias
		}
	}
	s.accounts[accountKey] = &folderStoreAccount{
		UserAlias:    userAlias,
		PendingPurge: true,
	}
	if s.activeAccount == accountKey {
		s.activeAccount = "default"
	}
	_ = s.saveLocked()
	tasksBase := s.tasksBaseDir
	onChanged := s.onChanged
	s.mu.Unlock()

	ok := purgeAccountDirs(tasksBase, accountKey, userAlias)
	if ok {
		s.mu.Lock()
		if s.activeAccount != accountKey {
			if cur, exists := s.accounts[accountKey]; exists && cur != nil && cur.PendingPurge {
				delete(s.accounts, accountKey)
				_ = s.saveLocked()
			}
		}
		s.mu.Unlock()
	}

	if len(affected) > 0 && onChanged != nil {
		go onChanged(affected)
	}
	return ok
}

// RetryPendingPurges retries cleanup for accounts marked pendingPurge in connected_folders.json.
func (s *FolderStore) RetryPendingPurges() {
	type pendingTarget struct {
		key       string
		userAlias string
	}
	s.mu.Lock()
	var targets []pendingTarget
	for key, acct := range s.accounts {
		if acct == nil || !acct.PendingPurge || key == s.activeAccount || !IsValidAccountKey(key) {
			continue
		}
		alias := ""
		if isUserAlias(acct.UserAlias) {
			alias = acct.UserAlias
		}
		targets = append(targets, pendingTarget{key: key, userAlias: alias})
	}
	tasksBase := s.tasksBaseDir
	s.mu.Unlock()

	if len(targets) == 0 {
		return
	}
	for _, tgt := range targets {
		if !purgeAccountDirs(tasksBase, tgt.key, tgt.userAlias) {
			continue
		}
		s.mu.Lock()
		if s.activeAccount != tgt.key {
			if cur, exists := s.accounts[tgt.key]; exists && cur != nil && cur.PendingPurge {
				delete(s.accounts, tgt.key)
				_ = s.saveLocked()
			}
		}
		s.mu.Unlock()
	}
}

func isUserAlias(v string) bool {
	if len(v) < 5 || len(v) > 16 || !strings.HasPrefix(v, "user") {
		return false
	}
	if v[4] < '1' || v[4] > '9' {
		return false
	}
	for i := 5; i < len(v); i++ {
		if v[i] < '0' || v[i] > '9' {
			return false
		}
	}
	return true
}

func purgeAccountDirs(tasksBase, accountKey, userAlias string) bool {
	ok := true
	if _, err := DropBackupOwners(tasksBase, accountKey); err != nil {
		ok = false
	}
	if !removeDirTree(filepath.Join(tasksBase, sanitizeSegment(accountKey))) {
		ok = false
	}
	if isUserAlias(userAlias) && !removeDirTree(filepath.Join(tasksBase, userAlias)) {
		ok = false
	}
	return ok
}

func removeDirTree(dir string) bool {
	info, err := os.Lstat(dir)
	if err != nil {
		return os.IsNotExist(err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return true
	}
	if err := os.RemoveAll(dir); err != nil && !os.IsNotExist(err) {
		return false
	}
	return true
}

// TasksBaseDir returns the root directory containing per-task workspaces and backups.
func (s *FolderStore) TasksBaseDir() string {
	return s.tasksBaseDir
}

// ChatTaskDir returns the persistent task scratch/backup directory for (account, chat).
func (s *FolderStore) ChatTaskDir(acct, chat string) (string, error) {
	if acct == "" {
		acct = "default"
	}
	if chat == "" {
		chat = "default"
	}
	safeAcct := sanitizeSegment(acct)
	safeChat := sanitizeSegment(chat)
	dir := filepath.Join(s.tasksBaseDir, safeAcct, safeChat)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	return ResolveCanonical(dir)
}

func sanitizeSegment(v string) string {
	var b strings.Builder
	for _, r := range v {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_':
			b.WriteRune(r)
		default:
			b.WriteByte('_')
		}
	}
	res := b.String()
	if res == "" {
		return "default"
	}
	return res
}

// IsValidAccountKey validates non-PII account keys (rejects empty, '@', whitespace, traversal).
func IsValidAccountKey(key string) bool {
	if key == "" || len(key) > 128 {
		return false
	}
	if strings.ContainsAny(key, "@ \t\r\n/\\") || strings.Contains(key, "..") {
		return false
	}
	return true
}

// ListFolders implements ipc.FolderHandler.
func (s *FolderStore) ListFolders(chat string) ([]ipc.FolderEntry, []string, bool, bool, error) {
	s.mu.Lock()
	a := s.ensureAccountLocked(s.activeAccount)
	mounted := toFolderEntries(a.Mounted)
	var attached []string
	if chat != "" {
		attached = append([]string(nil), a.ByChat[chat]...)
	}
	allowSearch := a.AllowFolderSearch
	s.mu.Unlock()

	avail := true
	if s.sandboxAvail != nil {
		avail = s.sandboxAvail()
	}
	return mounted, attached, allowSearch, avail, nil
}

// MountFolder adds a folder to the mounted list after canonical + safety checks.
func (s *FolderStore) MountFolder(rawPath string) (string, []ipc.FolderEntry, error) {
	status, _, entries, err := s.MountFolderWithOptions("", rawPath, "")
	return status, entries, err
}

// MountFolderWithOptions validates confirmedPath (if given), mounts rawPath, and optionally attaches it to chat.
func (s *FolderStore) MountFolderWithOptions(chat, rawPath, confirmedPath string) (string, string, []ipc.FolderEntry, error) {
	if strings.TrimSpace(confirmedPath) != "" {
		canonRaw, err1 := ResolveCanonical(rawPath)
		canonConf, err2 := ResolveCanonical(confirmedPath)
		if err1 != nil || err2 != nil || !samePath(canonRaw, canonConf) {
			s.mu.Lock()
			a := s.ensureAccountLocked(s.activeAccount)
			entries := toFolderEntries(a.Mounted)
			s.mu.Unlock()
			return StatusFailedAccessDenied, "", entries, ErrPathAccessDenied
		}
	}

	canon, status, err := validateConnectPath(rawPath)
	if err != nil {
		s.mu.Lock()
		a := s.ensureAccountLocked(s.activeAccount)
		entries := toFolderEntries(a.Mounted)
		s.mu.Unlock()
		return status, "", entries, err
	}

	trimmedChat := strings.TrimSpace(chat)

	s.mu.Lock()
	a := s.ensureAccountLocked(s.activeAccount)
	prevMounted := append([]string(nil), a.Mounted...)
	prevChat, hadChat := a.ByChat[trimmedChat]
	if hadChat {
		prevChat = append([]string(nil), prevChat...)
	}
	alreadyMounted := containsPath(a.Mounted, canon)
	changed := false
	if !alreadyMounted {
		a.Mounted = append(a.Mounted, canon)
		changed = true
	}
	alreadyAttached := false
	if trimmedChat != "" {
		list := a.ByChat[trimmedChat]
		alreadyAttached = containsPath(list, canon)
		if !alreadyAttached {
			a.ByChat[trimmedChat] = append(list, canon)
			changed = true
		}
	}
	if changed {
		if err := s.saveLocked(); err != nil {
			a.Mounted = prevMounted
			if trimmedChat != "" {
				if hadChat {
					a.ByChat[trimmedChat] = prevChat
				} else {
					delete(a.ByChat, trimmedChat)
				}
			}
			s.mu.Unlock()
			return StatusFailedUnknown, "", toFolderEntries(prevMounted), err
		}
	}
	entries := toFolderEntries(a.Mounted)
	s.mu.Unlock()

	if changed && s.onChanged != nil {
		if trimmedChat != "" {
			s.onChanged([]string{trimmedChat})
		} else {
			s.onChanged(nil)
		}
	}
	if alreadyMounted && (trimmedChat == "" || alreadyAttached) {
		return StatusAlreadyConnected, canon, entries, nil
	}
	return StatusNewlyConnected, canon, entries, nil
}

// AttachFolder attaches an authorized folder to chat (also mounts it if not already mounted).
func (s *FolderStore) AttachFolder(chat, rawPath string) (string, []string, error) {
	if strings.TrimSpace(chat) == "" {
		return StatusFailedUnknown, nil, errors.New("chat is required")
	}
	canon, status, err := validateConnectPath(rawPath)
	if err != nil {
		s.mu.Lock()
		a := s.ensureAccountLocked(s.activeAccount)
		attached := append([]string(nil), a.ByChat[chat]...)
		s.mu.Unlock()
		return status, attached, err
	}

	s.mu.Lock()
	a := s.ensureAccountLocked(s.activeAccount)
	prevMounted := append([]string(nil), a.Mounted...)
	prevChat, hadChat := a.ByChat[chat]
	if hadChat {
		prevChat = append([]string(nil), prevChat...)
	}
	mountedChanged := false
	if !containsPath(a.Mounted, canon) {
		a.Mounted = append(a.Mounted, canon)
		mountedChanged = true
	}
	list := a.ByChat[chat]
	already := containsPath(list, canon)
	if !already {
		list = append(list, canon)
		a.ByChat[chat] = list
	}
	if mountedChanged || !already {
		if err := s.saveLocked(); err != nil {
			a.Mounted = prevMounted
			if hadChat {
				a.ByChat[chat] = prevChat
			} else {
				delete(a.ByChat, chat)
			}
			s.mu.Unlock()
			return StatusFailedUnknown, prevChat, err
		}
	}
	attached := append([]string(nil), a.ByChat[chat]...)
	s.mu.Unlock()

	if (mountedChanged || !already) && s.onChanged != nil {
		s.onChanged([]string{chat})
	}
	if already {
		return StatusAlreadyConnected, attached, nil
	}
	return StatusNewlyConnected, attached, nil
}

// DetachFolder removes a folder from chat's attached list.
func (s *FolderStore) DetachFolder(chat, rawPath string) (string, []string, error) {
	if strings.TrimSpace(chat) == "" {
		return StatusFailedUnknown, nil, errors.New("chat is required")
	}
	canon, err := ResolveCanonical(rawPath)
	if err != nil {
		canon = filepath.Clean(ExpandPath(rawPath))
	}
	s.mu.Lock()
	a := s.ensureAccountLocked(s.activeAccount)
	prevChat, hadChat := a.ByChat[chat]
	if hadChat {
		prevChat = append([]string(nil), prevChat...)
	}
	list := a.ByChat[chat]
	next := make([]string, 0, len(list))
	removed := false
	for _, p := range list {
		if samePath(p, canon) || samePath(p, rawPath) {
			removed = true
			continue
		}
		next = append(next, p)
	}
	if len(next) == 0 {
		delete(a.ByChat, chat)
	} else {
		a.ByChat[chat] = next
	}
	if removed {
		if err := s.saveLocked(); err != nil {
			if hadChat {
				a.ByChat[chat] = prevChat
			} else {
				delete(a.ByChat, chat)
			}
			s.mu.Unlock()
			return StatusFailedUnknown, prevChat, err
		}
	}
	s.mu.Unlock()

	if removed && s.onChanged != nil {
		s.onChanged([]string{chat})
	}
	return StatusDetached, next, nil
}

// UnmountFolder removes a folder from mounted and all chats' attached lists.
func (s *FolderStore) UnmountFolder(rawPath string) (string, []ipc.FolderEntry, error) {
	canon, err := ResolveCanonical(rawPath)
	if err != nil {
		canon = filepath.Clean(ExpandPath(rawPath))
	}
	s.mu.Lock()
	a := s.ensureAccountLocked(s.activeAccount)
	prevMounted := append([]string(nil), a.Mounted...)
	prevByChat := make(map[string][]string, len(a.ByChat))
	for k, v := range a.ByChat {
		prevByChat[k] = append([]string(nil), v...)
	}
	nextMounted := make([]string, 0, len(a.Mounted))
	removed := false
	for _, p := range a.Mounted {
		if samePath(p, canon) || samePath(p, rawPath) {
			removed = true
			continue
		}
		nextMounted = append(nextMounted, p)
	}
	a.Mounted = nextMounted
	var affected []string
	for chat, list := range a.ByChat {
		nextChat := make([]string, 0, len(list))
		chatRemoved := false
		for _, p := range list {
			if samePath(p, canon) || samePath(p, rawPath) {
				chatRemoved = true
				removed = true
				continue
			}
			nextChat = append(nextChat, p)
		}
		if chatRemoved {
			affected = append(affected, chat)
		}
		if len(nextChat) == 0 {
			delete(a.ByChat, chat)
		} else {
			a.ByChat[chat] = nextChat
		}
	}
	if removed {
		if err := s.saveLocked(); err != nil {
			a.Mounted = prevMounted
			a.ByChat = prevByChat
			entries := toFolderEntries(prevMounted)
			s.mu.Unlock()
			return StatusFailedUnknown, entries, err
		}
	}
	entries := toFolderEntries(a.Mounted)
	s.mu.Unlock()

	if removed && s.onChanged != nil {
		s.onChanged(affected)
	}
	return StatusUnmounted, entries, nil
}

// SetAllowFolderSearch updates allow_folder_search for the active account.
func (s *FolderStore) SetAllowFolderSearch(allow bool) error {
	s.mu.Lock()
	a := s.ensureAccountLocked(s.activeAccount)
	changed := a.AllowFolderSearch != allow
	a.AllowFolderSearch = allow
	var err error
	if changed {
		err = s.saveLocked()
	}
	s.mu.Unlock()
	if changed && err == nil && s.onChanged != nil {
		s.onChanged(nil)
	}
	return err
}

// AllowFolderSearch reports whether FindFolders is allowed for the active account.
func (s *FolderStore) AllowFolderSearch() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ensureAccountLocked(s.activeAccount).AllowFolderSearch
}

// MountedNames returns basenames/paths of mounted folders for RegisterDevice.
func (s *FolderStore) MountedPaths() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	a := s.ensureAccountLocked(s.activeAccount)
	return append([]string(nil), a.Mounted...)
}

// ChatFolders returns the writable/readable authorized folders for chat (plus task dir).
func (s *FolderStore) ChatFolders(acct, chat string) []string {
	s.mu.Lock()
	if acct == "" {
		acct = s.activeAccount
	}
	a := s.ensureAccountLocked(acct)
	var dirs []string
	if chat != "" && len(a.ByChat[chat]) > 0 {
		dirs = append(dirs, a.ByChat[chat]...)
	} else if len(s.defaultDirs) > 0 {
		dirs = append(dirs, s.defaultDirs...)
	}
	s.mu.Unlock()
	return dirs
}

// AuthorizePath verifies rawPath is free of traversal and sits inside an authorized folder for chat
// (or the chat's own task scratch directory). Relative paths resolve against the first chat folder.
func (s *FolderStore) AuthorizePath(acct, chat, rawPath string) (string, error) {
	if !s.RestrictFileTools() {
		if strings.IndexByte(rawPath, 0) >= 0 {
			return "", ErrPathTraversal
		}
		expanded := ExpandPath(rawPath)
		if !filepath.IsAbs(expanded) {
			allowed := s.ChatFolders(acct, chat)
			base := ""
			if len(allowed) > 0 {
				base = allowed[0]
			} else if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
				base = home
			} else {
				base = "/"
			}
			expanded = filepath.Join(base, expanded)
		}
		return ResolveCanonical(expanded)
	}
	if HasTraversal(rawPath) {
		return "", ErrPathTraversal
	}
	expanded := ExpandPath(rawPath)
	allowed := s.ChatFolders(acct, chat)
	taskDir, err := s.ChatTaskDir(acct, chat)
	if err == nil && taskDir != "" {
		allowed = appendUnique(allowed, taskDir)
	}

	if !filepath.IsAbs(expanded) {
		if len(allowed) == 0 {
			return "", ErrPathAccessDenied
		}
		expanded = filepath.Join(allowed[0], expanded)
	}
	canon, err := ResolveCanonical(expanded)
	if err != nil {
		return "", err
	}
	if err := s.verifyCanonicalAllowed(canon, allowed, taskDir); err != nil {
		return "", err
	}
	return canon, nil
}

// VerifyResolvedPath verifies an already-resolved canonical path (such as from /proc/self/fd)
// remains within authorized folders or the chat's own task directory and outside forbidden paths.
func (s *FolderStore) VerifyResolvedPath(acct, chat, realPath string) error {
	if !s.RestrictFileTools() {
		return nil
	}
	canon := filepath.Clean(realPath)
	allowed := s.ChatFolders(acct, chat)
	taskDir, err := s.ChatTaskDir(acct, chat)
	if err == nil && taskDir != "" {
		allowed = appendUnique(allowed, taskDir)
	}
	return s.verifyCanonicalAllowed(canon, allowed, taskDir)
}

func (s *FolderStore) verifyCanonicalAllowed(canon string, allowed []string, taskDir string) error {
	if isForbiddenOSRoot(canon) {
		return ErrPathAccessDenied
	}
	// The chat's own task scratch directory lives under Gemini's data dir, so allow it
	// explicitly before applying sensitive-user-path checks.
	if taskDir != "" && IsWithin(taskDir, canon) {
		return nil
	}
	if isForbiddenSystemPath(canon) {
		return ErrPathAccessDenied
	}
	for _, root := range allowed {
		if IsWithin(root, canon) {
			return nil
		}
	}
	return ErrPathAccessDenied
}

// hasUnsafeWindowsPath rejects UNC/device paths, NTFS Alternate Data Streams
// (colons outside the drive prefix), and Windows reserved DOS device names.
func hasUnsafeWindowsPath(p string) bool {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return false
	}
	if strings.HasPrefix(trimmed, `\\`) || strings.HasPrefix(trimmed, `//`) {
		return true
	}
	rest := trimmed
	if len(rest) >= 2 && ((rest[0] >= 'A' && rest[0] <= 'Z') || (rest[0] >= 'a' && rest[0] <= 'z')) && rest[1] == ':' {
		rest = rest[2:]
	}
	if strings.ContainsRune(rest, ':') {
		return true
	}
	cleaned := strings.ReplaceAll(rest, "\\", "/")
	for _, part := range strings.Split(cleaned, "/") {
		part = strings.TrimRight(part, " .")
		if part == "" {
			continue
		}
		if dot := strings.IndexByte(part, '.'); dot >= 0 {
			part = part[:dot]
		}
		switch strings.ToUpper(part) {
		case "CON", "PRN", "AUX", "NUL",
			"COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
			"LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9":
			return true
		}
	}
	return false
}

// HasTraversal checks for NUL bytes, '..' path elements, UNC/device paths, ADS,
// or Windows reserved device names before resolution.
func HasTraversal(p string) bool {
	if strings.ContainsRune(p, 0) {
		return true
	}
	if hasUnsafeWindowsPath(p) {
		return true
	}
	cleaned := strings.ReplaceAll(p, "\\", "/")
	for _, part := range strings.Split(cleaned, "/") {
		if part == ".." {
			return true
		}
	}
	return false
}

// ExpandPath expands leading ~, ~/, or ~\ using os.UserHomeDir.
func ExpandPath(p string) string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "~" {
		if h, err := os.UserHomeDir(); err == nil {
			return h
		}
	}
	if strings.HasPrefix(trimmed, "~/") || strings.HasPrefix(trimmed, `~\`) {
		if h, err := os.UserHomeDir(); err == nil {
			return filepath.Join(h, trimmed[2:])
		}
	}
	return trimmed
}

// ResolveCanonical resolves symlinks for existing paths or the deepest existing ancestor.
func ResolveCanonical(rawPath string) (string, error) {
	if HasTraversal(rawPath) {
		return "", ErrPathTraversal
	}
	p := ExpandPath(rawPath)
	if p == "" {
		return "", errors.New("empty path")
	}
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", err
	}
	if realPath, err := filepath.EvalSymlinks(abs); err == nil {
		return filepath.Clean(realPath), nil
	}
	// Walk upward until an existing ancestor is found, resolve symlinks there, and re-append tail.
	var tail []string
	cur := abs
	for {
		parent := filepath.Dir(cur)
		base := filepath.Base(cur)
		if cur == parent {
			return "", fmt.Errorf("cannot resolve ancestor for %q", rawPath)
		}
		tail = append([]string{base}, tail...)
		cur = parent
		if realParent, err := filepath.EvalSymlinks(cur); err == nil {
			joined := append([]string{realParent}, tail...)
			return filepath.Clean(filepath.Join(joined...)), nil
		}
	}
}

// samePath compares two Windows paths case-insensitively after cleaning.
func samePath(a, b string) bool {
	return strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
}

func containsPath(list []string, target string) bool {
	for _, item := range list {
		if samePath(item, target) {
			return true
		}
	}
	return false
}

// IsWithin reports whether target equals root or resides inside root
// (case-insensitive on Windows).
func IsWithin(root, target string) bool {
	rel, err := filepath.Rel(strings.ToLower(filepath.Clean(root)), strings.ToLower(filepath.Clean(target)))
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func validateConnectPath(rawPath string) (string, string, error) {
	if HasTraversal(rawPath) {
		return "", StatusFailedAccessDenied, ErrPathTraversal
	}
	expanded := ExpandPath(rawPath)
	if abs, aerr := filepath.Abs(expanded); aerr == nil {
		if linfo, lerr := os.Lstat(abs); lerr == nil && isReparsePointInfo(linfo.Mode()) {
			return "", StatusFailedAccessDenied, ErrPathAccessDenied
		}
	}
	canon, err := ResolveCanonical(rawPath)
	if err != nil {
		return "", StatusFailedUnknown, err
	}
	if canon == "" {
		return "", StatusFailedUnknown, errors.New("resolved to empty path")
	}
	if isVolumeRoot(canon) {
		return "", StatusFailedDriveRoot, ErrDriveRoot
	}
	if home, herr := os.UserHomeDir(); herr == nil && strings.TrimSpace(home) != "" {
		if homeCanon, cerr := ResolveCanonical(home); cerr == nil && samePath(canon, homeCanon) {
			return "", StatusFailedAccessDenied, ErrPathAccessDenied
		} else if samePath(canon, home) {
			return "", StatusFailedAccessDenied, ErrPathAccessDenied
		}
	}
	if isForbiddenSystemPath(canon) {
		return "", StatusFailedAccessDenied, ErrPathAccessDenied
	}
	info, err := os.Stat(canon)
	if err != nil {
		if os.IsPermission(err) {
			return "", StatusFailedAccessDenied, err
		}
		return "", StatusFailedUnknown, err
	}
	if !info.IsDir() {
		return "", StatusFailedUnknown, ErrNotDirectory
	}
	return canon, "", nil
}

var (
	sensitiveHomeDirs = []string{
		".ssh",
		".gnupg",
		".aws",
		".kube",
		".azure",
		".config/gemini-desktop",
		".config/Gemini",
		".local/share/gemini-desktop",
		".local/state/gemini-desktop",
		".config/google-chrome",
		".config/chromium",
		".mozilla",
		".password-store",
		".local/share/keyrings",
	}
	sensitiveHomeFiles = []string{
		".netrc",
		"_netrc",
		".npmrc",
		".pypirc",
		".git-credentials",
	}
)

func sensitiveDirsForHost() []string {
	var dirs []string
	if home, err := os.UserHomeDir(); err == nil && home != "" && home != "/" {
		for _, sub := range sensitiveHomeDirs {
			dirs = appendUnique(dirs, filepath.Join(home, filepath.FromSlash(sub)))
		}
	}
	if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
		for _, sub := range []string{
			"Gemini Enhanced",
			"Gemini",
			"Mozilla",
			filepath.Join("Microsoft", "Credentials"),
			filepath.Join("Microsoft", "Protect"),
			filepath.Join("Microsoft", "Vault"),
		} {
			dirs = appendUnique(dirs, filepath.Join(appData, sub))
		}
	}
	if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
		for _, sub := range []string{
			"Gemini",
			"Gemini Enhanced",
			filepath.Join("Google", "Chrome"),
			"Chromium",
			filepath.Join("Microsoft", "Edge"),
			"BraveSoftware",
			"Mozilla",
			filepath.Join("Microsoft", "Credentials"),
			filepath.Join("Microsoft", "Vault"),
		} {
			dirs = appendUnique(dirs, filepath.Join(localAppData, sub))
		}
	}
	if xdgCfg := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); xdgCfg != "" {
		for _, sub := range []string{"gemini-desktop", "Gemini", "google-chrome", "chromium"} {
			dirs = appendUnique(dirs, filepath.Join(xdgCfg, sub))
		}
	}
	if xdgData := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); xdgData != "" {
		for _, sub := range []string{"gemini-desktop", "keyrings"} {
			dirs = appendUnique(dirs, filepath.Join(xdgData, sub))
		}
	}
	if xdgState := strings.TrimSpace(os.Getenv("XDG_STATE_HOME")); xdgState != "" {
		dirs = appendUnique(dirs, filepath.Join(xdgState, "gemini-desktop"))
	}
	return dirs
}

func sensitiveFilesForHost() []string {
	var files []string
	if home, err := os.UserHomeDir(); err == nil && home != "" && home != "/" {
		for _, name := range sensitiveHomeFiles {
			files = appendUnique(files, filepath.Join(home, name))
		}
	}
	return files
}

func isVolumeRoot(canon string) bool {
	if canon == "/" {
		return true
	}
	vol := filepath.VolumeName(canon)
	if vol != "" {
		rest := strings.Trim(strings.TrimPrefix(canon, vol), `\/`)
		return rest == ""
	}
	return false
}

func isForbiddenOSRoot(canon string) bool {
	if canon == "/" {
		return true
	}
	forbiddenRoots := []string{
		"/bin", "/sbin", "/boot", "/dev", "/etc", "/lib", "/lib64",
		"/proc", "/root", "/run", "/sys", "/usr", "/var/run",
	}
	for _, r := range forbiddenRoots {
		if samePath(canon, r) || IsWithin(r, canon) {
			return true
		}
	}
	// Windows guarded system locations.
	for _, env := range []string{
		"SystemRoot", "windir",
		"ProgramFiles", "ProgramFiles(x86)", "ProgramW6432",
		"ProgramData", "CommonProgramFiles", "CommonProgramFiles(x86)",
	} {
		if v := strings.TrimSpace(os.Getenv(env)); v != "" {
			if samePath(canon, v) || IsWithin(v, canon) {
				return true
			}
		}
	}
	return false
}

func isForbiddenSystemPath(canon string) bool {
	if isForbiddenOSRoot(canon) {
		return true
	}
	for _, sens := range sensitiveDirsForHost() {
		sensCanon := sens
		if c, err := ResolveCanonical(sens); err == nil {
			sensCanon = c
		}
		if samePath(canon, sensCanon) || IsWithin(sensCanon, canon) {
			return true
		}
	}
	for _, sensFile := range sensitiveFilesForHost() {
		sensCanon := sensFile
		if c, err := ResolveCanonical(sensFile); err == nil {
			sensCanon = c
		}
		if samePath(canon, sensCanon) {
			return true
		}
	}
	return false
}

func toFolderEntries(paths []string) []ipc.FolderEntry {
	out := make([]ipc.FolderEntry, 0, len(paths))
	for _, p := range paths {
		out = append(out, ipc.FolderEntry{
			Path: p,
			Name: filepath.Base(p),
		})
	}
	return out
}

func appendUnique(list []string, item string) []string {
	if containsPath(list, item) {
		return list
	}
	return append(list, item)
}

func (s *FolderStore) load() error {
	data, err := os.ReadFile(s.filePath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("read %s: %w", s.filePath, err)
	}
	var f folderStoreFile
	if err := json.Unmarshal(data, &f); err == nil && len(f.Accounts) > 0 {
		for acctKey, acct := range f.Accounts {
			if acct == nil {
				continue
			}
			if acct.ByChat == nil {
				acct.ByChat = make(map[string][]string)
			}
			s.accounts[acctKey] = acct
		}
		return nil
	}
	// Fallback: tolerate v1 flat structure {"mounted":[...],"allowFolderSearch":bool}.
	var legacy struct {
		AllowFolderSearch bool                `json:"allowFolderSearch"`
		Mounted           []string            `json:"mounted"`
		ByChat            map[string][]string `json:"byChat"`
	}
	if err := json.Unmarshal(data, &legacy); err == nil {
		if legacy.ByChat == nil {
			legacy.ByChat = make(map[string][]string)
		}
		s.accounts["default"] = &folderStoreAccount{
			AllowFolderSearch: legacy.AllowFolderSearch,
			Mounted:           legacy.Mounted,
			ByChat:            legacy.ByChat,
		}
	}
	return nil
}

func (s *FolderStore) saveLocked() error {
	payload := folderStoreFile{
		Version:  storeVersion,
		Accounts: s.accounts,
	}
	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.filePath + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.filePath)
}
