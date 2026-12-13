package tools

import (
	"context"
	"log"
	"os"
	"path/filepath"
	"time"
)

const (
	DefaultBackupRetentionHours = 24
	DefaultBackupRetention      = DefaultBackupRetentionHours * time.Hour
	DefaultUnusedTaskRetention  = 14 * 24 * time.Hour
	DefaultSweepInterval        = 6 * time.Hour
)

// StartPeriodicSweep executes SweepTasks immediately and then repeats at interval
// until ctx is cancelled.
func StartPeriodicSweep(ctx context.Context, tasksBaseDir string, interval, backupTTL, unusedTaskTTL time.Duration, logger *log.Logger) {
	StartPeriodicSweepWithHook(ctx, tasksBaseDir, interval, backupTTL, unusedTaskTTL, logger, nil)
}

// StartPeriodicSweepWithHook executes SweepTasks (and optional hook) immediately
// and then repeats at interval until ctx is cancelled.
func StartPeriodicSweepWithHook(ctx context.Context, tasksBaseDir string, interval, backupTTL, unusedTaskTTL time.Duration, logger *log.Logger, hook func()) {
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return
	}
	if interval <= 0 {
		interval = DefaultSweepInterval
	}
	if hook != nil {
		hook()
	}
	SweepTasks(tasksBaseDir, time.Now(), backupTTL, unusedTaskTTL, logger)

	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			if hook != nil {
				hook()
			}
			SweepTasks(tasksBaseDir, now, backupTTL, unusedTaskTTL, logger)
		}
	}
}

// SweepTasks removes expired backup directories and unused expired task directories
// under tasksBaseDir (<tasks>/<account>/<chat>).
func SweepTasks(tasksBaseDir string, now time.Time, backupTTL, unusedTaskTTL time.Duration, logger *log.Logger) (unusedDeleted, backupsDeleted int) {
	if logger == nil {
		logger = log.Default()
	}
	if backupTTL <= 0 {
		backupTTL = DefaultBackupRetention
	}
	if unusedTaskTTL <= 0 {
		unusedTaskTTL = DefaultUnusedTaskRetention
	}

	accts, err := os.ReadDir(tasksBaseDir)
	if err != nil {
		if !os.IsNotExist(err) {
			logger.Printf("[connector] Retention: could not open the task directories: %v", err)
		}
		return 0, 0
	}

	var delErrCount int
	var lastErr error

	for _, acctEntry := range accts {
		if !acctEntry.IsDir() {
			continue
		}
		acctDir := filepath.Join(tasksBaseDir, acctEntry.Name())
		chats, err := os.ReadDir(acctDir)
		if err != nil {
			logger.Printf("[connector] Retention: could not list the task directories: %v", err)
			continue
		}
		for _, chatEntry := range chats {
			if !chatEntry.IsDir() {
				continue
			}
			chatDir := filepath.Join(acctDir, chatEntry.Name())
			cInfo, cErr := os.Stat(chatDir)
			var chatMtime time.Time
			if cErr == nil {
				chatMtime = cInfo.ModTime()
			}

			backupsDir := filepath.Join(chatDir, "backups")
			if bInfo, err := os.Stat(backupsDir); err == nil && bInfo.IsDir() {
				newest := newestModTime(backupsDir, bInfo.ModTime())
				if now.Sub(newest) > backupTTL {
					if rerr := os.RemoveAll(backupsDir); rerr != nil {
						delErrCount++
						lastErr = rerr
					} else {
						backupsDeleted++
					}
				}
			}

			if cErr != nil {
				continue
			}
			entries, err := os.ReadDir(chatDir)
			if err == nil && len(entries) == 0 && now.Sub(chatMtime) > unusedTaskTTL {
				if rerr := os.RemoveAll(chatDir); rerr != nil {
					delErrCount++
					lastErr = rerr
				} else {
					unusedDeleted++
				}
			}
		}
	}

	if unusedDeleted > 0 || backupsDeleted > 0 {
		logger.Printf("[connector] Retention: deleted %d unused task directories and %d expired backup directories.", unusedDeleted, backupsDeleted)
	}
	if delErrCount > 0 {
		logger.Printf("[connector] Retention: could not delete %d expired directories: %v", delErrCount, lastErr)
	}
	return unusedDeleted, backupsDeleted
}

func newestModTime(root string, fallback time.Time) time.Time {
	newest := fallback
	_ = filepath.WalkDir(root, func(_ string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if info, ierr := d.Info(); ierr == nil {
			if info.ModTime().After(newest) {
				newest = info.ModTime()
			}
		}
		return nil
	})
	return newest
}
