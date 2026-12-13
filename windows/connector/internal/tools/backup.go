package tools

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const (
	defaultMaxBackupBytes = 50 << 20 // 50 MiB
	minFreeDiskBytes      = 1 << 30  // 1 GiB
	defaultBackupTimeout  = 10 * time.Second
	backupOwnerFilename   = ".owner"
)

// BackupOutcomes matching 1.25.1.
const (
	BackupSaved        = "saved"
	BackupAlreadySaved = "already_saved"
	BackupSkipped      = "skipped"
	BackupFailed       = "failed"
	BackupTooLarge     = "too_large"
	BackupNoSpace      = "no_space"
	BackupTooSlow      = "too_slow"
)

// BackupError represents a failed pre-edit backup.
type BackupError struct {
	Reason  string
	Outcome string
	Cause   error
}

func (e *BackupError) Error() string {
	if e.Cause != nil {
		return fmt.Sprintf("%s: %v", e.Reason, e.Cause)
	}
	return e.Reason
}

func (e *BackupError) Unwrap() error { return e.Cause }

// BackupManager saves original copies of files before editing.
type BackupManager struct {
	Folders      *FolderStore
	Policy       *SandboxPolicyStore
	OnOutcome    func(tool, outcome string, size int64)
	MaxBytes     int64
	MinFreeBytes uint64
	Timeout      time.Duration
	Logger       *log.Logger
	// StatfsFn can be overridden in tests.
	StatfsFn func(path string) (uint64, error)
}

func (b *BackupManager) emit(tool, outcome string, size int64) {
	if b != nil && b.OnOutcome != nil {
		b.OnOutcome(tool, outcome, size)
	}
}

func (b *BackupManager) logger() *log.Logger {
	if b != nil && b.Logger != nil {
		return b.Logger
	}
	return log.Default()
}

// SaveOriginal backs up targetPath once per chat before any edit tool mutates it.
func (b *BackupManager) SaveOriginal(toolName, acct, chat, targetPath string, ignoreFailure bool) error {
	if b == nil || b.Folders == nil {
		return nil
	}
	if b.Policy != nil && !b.Policy.FileBackupsEnabled() {
		return nil
	}
	if strings.TrimSpace(acct) == "" {
		acct = b.Folders.ActiveAccount()
	}
	alertOnFailure := b.Folders.AlertOnBackupFailure(acct)

	info, err := os.Stat(targetPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return b.handleFailure(toolName, 0, BackupFailed, ignoreFailure, alertOnFailure, fmt.Errorf("stat %s: %w", targetPath, err), err)
	}
	if !info.Mode().IsRegular() {
		return nil
	}
	size := info.Size()

	taskDir, err := b.Folders.ChatTaskDir(acct, chat)
	if err != nil {
		return b.handleFailure(toolName, size, BackupFailed, ignoreFailure, alertOnFailure, err, err)
	}
	backupsDir := filepath.Join(taskDir, "backups")
	if err := os.MkdirAll(backupsDir, 0o700); err != nil {
		return b.handleFailure(toolName, size, BackupFailed, ignoreFailure, alertOnFailure, err, err)
	}

	sum := sha256.Sum256([]byte(targetPath))
	backupPath := filepath.Join(backupsDir, hex.EncodeToString(sum[:16])+".orig")
	if _, err := os.Stat(backupPath); err == nil {
		b.markOwner(backupsDir, acct)
		b.emit(toolName, BackupAlreadySaved, size)
		return nil
	}

	maxBytes := b.MaxBytes
	if maxBytes <= 0 {
		maxBytes = defaultMaxBackupBytes
	}
	if size > maxBytes {
		err := fmt.Errorf("%s is too large to back up (%d bytes > %d bytes)", filepath.Base(targetPath), size, maxBytes)
		return b.handleFailure(toolName, size, BackupTooLarge, ignoreFailure, alertOnFailure, err, nil)
	}

	minFree := b.MinFreeBytes
	if minFree == 0 {
		minFree = minFreeDiskBytes
	}
	statfsFn := b.StatfsFn
	if statfsFn == nil {
		statfsFn = availableDiskBytes
	}
	if free, statErr := statfsFn(backupsDir); statErr == nil {
		if free < minFree+uint64(size) {
			err := fmt.Errorf("backing up %s would leave less than %d GB of free disk space", filepath.Base(targetPath), minFree/(1<<30))
			return b.handleFailure(toolName, size, BackupNoSpace, ignoreFailure, alertOnFailure, err, nil)
		}
	}

	timeout := b.Timeout
	if timeout <= 0 {
		timeout = defaultBackupTimeout
	}
	if err := copyFileWithTimeout(targetPath, backupPath, timeout); err != nil {
		outcome := BackupFailed
		if errors.Is(err, errBackupTimeout) {
			outcome = BackupTooSlow
		}
		return b.handleFailure(toolName, size, outcome, ignoreFailure, alertOnFailure, fmt.Errorf("could not copy %s: %w", targetPath, err), err)
	}

	b.markOwner(backupsDir, acct)
	b.emit(toolName, BackupSaved, size)
	return nil
}

func (b *BackupManager) markOwner(backupsDir, acct string) {
	if strings.TrimSpace(acct) == "" {
		return
	}
	if err := WriteBackupOwner(backupsDir, acct); err != nil {
		b.logger().Printf("[connector] Backup: could not record the owner of a backup directory: %v", err)
	}
}

func (b *BackupManager) handleFailure(toolName string, size int64, outcome string, ignoreFailure, alertOnFailure bool, msgErr, cause error) error {
	if ignoreFailure {
		if outcome == BackupTooLarge {
			b.logger().Printf("[connector] Backup: continuing without the backup of a large file, as the user confirmed.")
		} else {
			b.logger().Printf("[connector] Backup: continuing without a backup, as the user confirmed: %v", msgErr)
		}
		b.emit(toolName, BackupSkipped, size)
		return nil
	}
	if !alertOnFailure {
		b.logger().Printf("[connector] Backup: continuing without a backup, as backup failure alerts are off: %v", msgErr)
		b.emit(toolName, BackupSkipped, size)
		return nil
	}
	b.emit(toolName, outcome, size)
	return &BackupError{Reason: msgErr.Error(), Outcome: outcome, Cause: cause}
}

// WriteBackupOwner records the owning account key in <backupsDir>/.owner without following symlinks.
func WriteBackupOwner(backupsDir, owner string) error {
	owner = strings.TrimSpace(owner)
	if owner == "" {
		return nil
	}
	root, err := os.OpenRoot(backupsDir)
	if err != nil {
		return err
	}
	defer root.Close()

	if existing, err := root.ReadFile(backupOwnerFilename); err == nil {
		if strings.TrimSpace(string(existing)) == owner {
			return nil
		}
	}
	return root.WriteFile(backupOwnerFilename, []byte(owner), 0o600)
}

// ReadBackupOwner reads <backupsDir>/.owner without following symlinks.
func ReadBackupOwner(backupsDir string) string {
	root, err := os.OpenRoot(backupsDir)
	if err != nil {
		return ""
	}
	defer root.Close()
	raw, err := root.ReadFile(backupOwnerFilename)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

// DropBackupOwners removes .owner files belonging to accountKey under tasksBaseDir
// while preserving each backup directory's mtime so retention timing is unaffected.
func DropBackupOwners(tasksBaseDir, accountKey string) (int, error) {
	accountKey = strings.TrimSpace(accountKey)
	if accountKey == "" {
		return 0, nil
	}
	entries, err := os.ReadDir(tasksBaseDir)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}

	var dropped int
	var lastErr error
	dropIn := func(backupsDir string) {
		if !isPlainDir(backupsDir) {
			return
		}
		if ReadBackupOwner(backupsDir) != accountKey {
			return
		}
		bInfo, statErr := os.Lstat(backupsDir)
		root, oerr := os.OpenRoot(backupsDir)
		if oerr != nil {
			lastErr = oerr
			return
		}
		rerr := root.Remove(backupOwnerFilename)
		_ = root.Close()
		if rerr != nil {
			if !os.IsNotExist(rerr) {
				lastErr = rerr
			}
			return
		}
		dropped++
		if statErr == nil {
			_ = os.Chtimes(backupsDir, bInfo.ModTime(), bInfo.ModTime())
		}
	}

	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		p1 := filepath.Join(tasksBaseDir, e.Name())
		// Check 1-level layout (<tasks>/<chat>/backups)
		dropIn(filepath.Join(p1, "backups"))
		// Check 2-level layout (<tasks>/<acct>/<chat>/backups)
		sub, serr := os.ReadDir(p1)
		if serr != nil {
			continue
		}
		for _, se := range sub {
			if !se.IsDir() {
				continue
			}
			dropIn(filepath.Join(p1, se.Name(), "backups"))
		}
	}
	return dropped, lastErr
}

func isPlainDir(path string) bool {
	info, err := os.Lstat(path)
	if err != nil {
		return false
	}
	return info.Mode().IsDir() && info.Mode()&os.ModeSymlink == 0
}

var errBackupTimeout = errors.New("backup copy timed out")

func copyFileWithTimeout(srcPath, dstPath string, timeout time.Duration) error {
	src, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer src.Close()

	dst, err := os.CreateTemp(filepath.Dir(dstPath), filepath.Base(dstPath)+".*.tmp")
	if err != nil {
		return err
	}
	tmpPath := dst.Name()
	defer func() {
		_ = dst.Close()
		if tmpPath != "" {
			_ = os.Remove(tmpPath)
		}
	}()

	deadline := time.Now().Add(timeout)
	buf := make([]byte, 64*1024)
	for {
		if time.Now().After(deadline) {
			return fmt.Errorf("%s %w", filepath.Base(srcPath), errBackupTimeout)
		}
		n, readErr := src.Read(buf)
		if n > 0 {
			if _, werr := dst.Write(buf[:n]); werr != nil {
				return werr
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return readErr
		}
	}
	if err := dst.Sync(); err != nil {
		return err
	}
	if err := dst.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		return err
	}
	tmpPath = ""
	return nil
}

var (
	kernel32DLL            = syscall.NewLazyDLL("kernel32.dll")
	procGetDiskFreeSpaceEx = kernel32DLL.NewProc("GetDiskFreeSpaceExW")
)

// availableDiskBytes returns the free disk space available to the caller for
// the volume containing path, using the Windows GetDiskFreeSpaceExW API.
func availableDiskBytes(path string) (uint64, error) {
	dir, err := syscall.UTF16PtrFromString(filepath.Clean(path))
	if err != nil {
		return 0, err
	}
	var freeToCaller, totalBytes, totalFree uint64
	r, _, callErr := procGetDiskFreeSpaceEx.Call(
		uintptr(unsafe.Pointer(dir)),
		uintptr(unsafe.Pointer(&freeToCaller)),
		uintptr(unsafe.Pointer(&totalBytes)),
		uintptr(unsafe.Pointer(&totalFree)),
	)
	if r == 0 {
		return 0, callErr
	}
	return freeToCaller, nil
}
