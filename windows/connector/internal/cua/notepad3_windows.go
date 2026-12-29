// SPDX-License-Identifier: MIT
package cua

import (
	"os/exec"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const notepad3Exe = "Notepad3.exe"

// A replacement may be registered for system Notepad. Never execute a command
// from the registry. Recognize just Notepad3's standard machine-wide mapping;
// a filtered, ambiguous or unreadable mapping is not launch authorization.
func winAppRedirect(exe string) (string, error) {
	const base = `SOFTWARE\Microsoft\Windows NT\CurrentVersion\Image File Execution Options\`
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, base+exe, registry.QUERY_VALUE|registry.WOW64_64KEY)
	if err == registry.ErrNotExist {
		return "", nil
	}
	if err != nil {
		return "", winBlocked("cannot verify application registration")
	}
	defer k.Close()
	filter, _, err := k.GetIntegerValue("UseFilter")
	if (err != nil && err != registry.ErrNotExist) || filter != 0 {
		return "", winBlocked("unsupported application launch filter")
	}
	value, kind, err := k.GetStringValue("Debugger")
	if err == registry.ErrNotExist {
		return "", nil
	}
	if err != nil || kind != registry.SZ || value == "" {
		return "", winBlocked("cannot verify application replacement")
	}
	return value, nil
}

func isNotepad3Redirect(value, path string) bool {
	return path != "" && strings.EqualFold(strings.TrimSpace(value), `"`+path+`" /z`)
}

// Check the installed binary, not PATH, user App Paths or a model-provided
// path. No UI or network retrieval while validating the Authenticode signature.
func verifiedEditor(path string) bool {
	for _, component := range []string{filepath.Dir(filepath.Dir(path)), filepath.Dir(path), path} {
		p, err := windows.UTF16PtrFromString(component)
		if err != nil {
			return false
		}
		attr, err := windows.GetFileAttributes(p)
		if err != nil || attr&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || (component == path && attr&windows.FILE_ATTRIBUTE_DIRECTORY != 0) {
			return false
		}
	}
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return false
	}
	file := windows.WinTrustFileInfo{Size: uint32(unsafe.Sizeof(windows.WinTrustFileInfo{})), FilePath: p}
	trust := windows.WinTrustData{
		Size: uint32(unsafe.Sizeof(windows.WinTrustData{})), UIChoice: windows.WTD_UI_NONE,
		UnionChoice: windows.WTD_CHOICE_FILE, FileOrCatalogOrBlobOrSgnrOrCert: unsafe.Pointer(&file),
		ProvFlags: windows.WTD_CACHE_ONLY_URL_RETRIEVAL | windows.WTD_DISABLE_MD2_MD4,
	}
	return windows.WinVerifyTrustEx(windows.InvalidHWND, &windows.WINTRUST_ACTION_GENERIC_VERIFY_V2, &trust) == nil
}

func winLaunchCommand(name string) (*exec.Cmd, error) {
	exe, err := winAppExecutable(name)
	if err != nil {
		return nil, err
	}
	redirect, err := winAppRedirect(exe)
	if err != nil {
		return nil, err
	}
	if exe != notepad3Exe && redirect == "" {
		dir, err := windows.GetSystemDirectory()
		if err != nil {
			return nil, err
		}
		return systemAppCommand(filepath.Join(dir, exe)), nil
	}
	dir, err := windows.KnownFolderPath(windows.FOLDERID_ProgramFiles, windows.KF_FLAG_DEFAULT)
	if err != nil || !filepath.IsAbs(dir) || strings.HasPrefix(dir, `\\`) {
		return nil, winBlocked("cannot verify Program Files")
	}
	path := filepath.Join(dir, "Notepad3", notepad3Exe)
	if exe == "notepad.exe" && isNotepad3Redirect(redirect, path) {
		redirect, err = winAppRedirect(notepad3Exe)
	} else if exe != notepad3Exe {
		return nil, winBlocked("unsupported Windows app replacement; do not retry open_app. Start a fresh control session and use read_screen on a manually opened window instead")
	}
	if err != nil || redirect != "" || !verifiedEditor(path) {
		return nil, winBlocked("a signed, non-redirected Notepad3 installation in Program Files is required; do not retry open_app")
	}
	// /n requests a new instance; /f0 ignores saved preferences and does not
	// save settings. No files, clipboard, elevation, or caller-supplied switches.
	cmd := systemAppCommand(path)
	cmd.Args = append(cmd.Args, "/n", "/f0")
	return cmd, nil
}
