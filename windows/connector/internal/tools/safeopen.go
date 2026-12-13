package tools

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unicode/utf16"
	"unicode/utf8"
	"unsafe"
)

const maxViewFileBytes = 4 << 20 // 4 MiB

var errSymlinkRace = errors.New("symlink escape or file swap detected")

type fileTooLargeError struct {
	path  string
	size  int64
	limit int64
}

func (e *fileTooLargeError) Error() string {
	return fmt.Sprintf("file %s is too large (%d bytes; maximum is %d bytes)", e.path, e.size, e.limit)
}

var procGetFinalPathNameByHandleW = kernel32DLL.NewProc("GetFinalPathNameByHandleW")

// finalPathByHandle resolves the canonical path of an already-open file handle
// via GetFinalPathNameByHandleW, preventing path-based TOCTOU races.
func finalPathByHandle(f *os.File) (string, error) {
	if f == nil {
		return "", errors.New("nil file handle")
	}
	h := syscall.Handle(f.Fd())
	buf := make([]uint16, 260)
	for {
		n, _, callErr := procGetFinalPathNameByHandleW.Call(
			uintptr(h),
			uintptr(unsafe.Pointer(&buf[0])),
			uintptr(len(buf)),
			0,
		)
		if n == 0 {
			return "", callErr
		}
		if int(n) < len(buf) {
			s := syscall.UTF16ToString(buf[:n])
			switch {
			case strings.HasPrefix(s, `\\?\UNC\`):
				s = `\\` + s[len(`\\?\UNC\`):]
			case strings.HasPrefix(s, `\\?\`):
				s = s[len(`\\?\`):]
			}
			return filepath.Clean(s), nil
		}
		buf = make([]uint16, n+1)
	}
}

// isReparsePointInfo reports whether the file mode denotes a reparse point
// (symlink or junction/irregular reparse point) that must be rejected.
func isReparsePointInfo(mode os.FileMode) bool {
	return mode&os.ModeSymlink != 0 || mode&os.ModeIrregular != 0
}

// safeReadFile reads a regular file while guarding against reparse-point
// (symlink/junction) escapes and enforcing a strict maxBytes cap.
func safeReadFile(target string, verifyFn func(realPath string) error, maxBytes int64) ([]byte, error) {
	linfo, err := os.Lstat(target)
	if err != nil {
		return nil, err
	}
	if isReparsePointInfo(linfo.Mode()) {
		return nil, fmt.Errorf("%w: %s is a reparse point (symlink or junction)", errSymlinkRace, target)
	}
	if !linfo.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", target)
	}
	if maxBytes > 0 && linfo.Size() > maxBytes {
		return nil, &fileTooLargeError{path: target, size: linfo.Size(), limit: maxBytes}
	}

	f, err := os.OpenFile(target, os.O_RDONLY, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	finfo, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !os.SameFile(linfo, finfo) {
		return nil, fmt.Errorf("%w: file changed during open (%s)", errSymlinkRace, target)
	}
	if !finfo.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", target)
	}
	if maxBytes > 0 && finfo.Size() > maxBytes {
		return nil, &fileTooLargeError{path: target, size: finfo.Size(), limit: maxBytes}
	}

	if verifyFn != nil {
		realPath, ferr := finalPathByHandle(f)
		if ferr != nil {
			return nil, fmt.Errorf("%w: cannot resolve open handle path: %v", errSymlinkRace, ferr)
		}
		if verr := verifyFn(realPath); verr != nil {
			return nil, fmt.Errorf("%w: %v", errSymlinkRace, verr)
		}
	}

	var reader io.Reader = f
	if maxBytes > 0 {
		reader = io.LimitReader(f, maxBytes+1)
	}
	data, err := io.ReadAll(reader)
	if err != nil {
		return nil, err
	}
	if maxBytes > 0 && int64(len(data)) > maxBytes {
		return nil, &fileTooLargeError{path: target, size: int64(len(data)), limit: maxBytes}
	}
	return data, nil
}

func safeReadFileInRoots(target string, allowedRoots []string, maxBytes int64) ([]byte, error) {
	canonRoots := make([]string, 0, len(allowedRoots))
	for _, r := range allowedRoots {
		if r == "" {
			continue
		}
		if c, err := ResolveCanonical(r); err == nil {
			canonRoots = append(canonRoots, c)
		} else {
			canonRoots = append(canonRoots, filepath.Clean(r))
		}
	}
	return safeReadFile(target, func(realPath string) error {
		if isForbiddenSystemPath(realPath) {
			return ErrPathAccessDenied
		}
		for _, root := range canonRoots {
			if IsWithin(root, realPath) {
				return nil
			}
		}
		return ErrPathAccessDenied
	}, maxBytes)
}

// decodeUTF16 detects a UTF-16 LE or UTF-16 BE BOM and decodes the payload into UTF-8 bytes.
func decodeUTF16(data []byte) ([]byte, bool) {
	if len(data) < 2 {
		return data, false
	}
	var order binary.ByteOrder
	switch {
	case data[0] == 0xFF && data[1] == 0xFE:
		order = binary.LittleEndian
	case data[0] == 0xFE && data[1] == 0xFF:
		order = binary.BigEndian
	default:
		return data, false
	}

	payload := data[2:]
	pairs := len(payload) / 2
	u16s := make([]uint16, pairs)
	for i := 0; i < pairs; i++ {
		u16s[i] = order.Uint16(payload[i*2:])
	}
	runes := utf16.Decode(u16s)
	var b strings.Builder
	b.Grow(len(runes))
	for _, r := range runes {
		b.WriteRune(r)
	}
	if len(payload)%2 != 0 {
		b.WriteRune(utf8.RuneError)
	}
	return []byte(b.String()), true
}
