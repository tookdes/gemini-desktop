package cua

import (
	"path"
	"strings"
	"unicode"
	"unicode/utf8"
)

const maxTypedBytes = 64 * 1024

func blocked(message string) error {
	return &PolicyError{Code: ErrCodeSecurityBlocked, Message: message}
}

func compact(s string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) || unicode.Is(unicode.Cf, r) || r == '-' || r == '_' {
			return -1
		}
		return unicode.ToLower(r)
	}, s)
}

func sensitiveText(s string) bool {
	s = compact(s)
	for _, marker := range []string{
		"1password", "bitwarden", "keepass", "dashlane", "lastpass", "keeper", "protonpass", "enpass", "roboform", "password", "passkey", "credential", "authentication", "securitykey", "windowshello", "windowssecurity", "useraccountcontrol", "privatekey", "recoverycode", "recoveryphrase", "secretkey", "apikey", ".env", "idrsa", "ided25519", ".ssh", ".pem", ".pfx", ".kdbx",
		"geminienhanced", "geminidesktop", "geminiconnector", "commandprompt", "terminal", "powershell", "devtools", "developertools", "controlpanel", "systemsettings", "windowssettings", "registryeditor", "taskmanager", "remotedesktop", "gitbash", "consolewindowclass", "cascadiahostingwindowclass", "shelltraywnd", "#32770",
		"密码", "口令", "密钥", "凭据", "验证码", "用户帐户控制", "用户账户控制", "安全中心", "命令提示符", "终端", "控制面板", "注册表编辑器", "任务管理器", "系统设置", "开发者工具",
	} {
		if strings.Contains(s, marker) {
			return true
		}
	}
	return false
}

func CheckWindowAllowed(win WindowInfo, selfPIDs map[int]bool) error {
	if win.PID <= 0 || (win.ID == 0 && win.NativeRef == "") || win.Rect.Empty() || win.IsDock || selfPIDs[win.PID] || (win.ExePath == "" && win.AppName == "") {
		return blocked("unverified or protected window")
	}
	exe := path.Base(strings.ReplaceAll(win.ExePath, `\`, "/"))
	for _, s := range []string{exe, win.AppName, win.Class, win.Title} {
		if sensitiveText(s) {
			return blocked("protected window")
		}
		switch strings.TrimSuffix(compact(s), ".exe") {
		case "cmd", "pwsh", "wt", "conhost", "openconsole", "bash", "sh", "wsl", "mintty", "putty", "kitty", "alacritty", "wezterm", "conemu", "conemu64", "python", "node", "ssh", "mstsc", "mmc", "regedit", "taskmgr", "control", "settings", "设置", "run", "运行", "rundll32", "mshta", "wscript", "cscript", "consent", "creduibroker", "logonui", "winlogon", "lockapp", "securityhealthsystray", "sechealthui", "explorer", "progman", "workerw", "cabinetwclass", "startmenuexperiencehost", "shellexperiencehost", "searchui", "searchhost", "searchapp", "gemini", "open", "saveas", "打开", "另存为":
			return blocked("protected system or application window")
		}
	}
	return nil
}

// Permit only atomic, known editing/navigation chords. Never allow a Windows,
// Alt, or clipboard modifier sequence to be built across separate calls.
func CheckHotkeyAllowed(keys []KeySpec) error {
	if len(keys) == 1 {
		k := keys[0].Canonical
		if len(k) == 1 && ((k[0] >= 'a' && k[0] <= 'z') || (k[0] >= '0' && k[0] <= '9')) {
			return nil
		}
		switch k {
		case "return", "tab", "backspace", "escape", "space", "home", "end", "page_up", "page_down", "left", "right", "up", "down", "comma", "period", "minus", "equal", "apostrophe", "question", "exclam", "at", "plus", "underscore":
			return nil
		}
	}
	if len(keys) == 2 {
		switch keys[0].Canonical {
		case "ctrl", "control_r":
			switch keys[1].Canonical {
			case "a", "f", "z", "y", "left", "right", "home", "end":
				return nil
			}
		case "shift", "shift_r":
			switch keys[1].Canonical {
			case "tab", "home", "end", "left", "right", "up", "down":
				return nil
			}
		}
	}
	return blocked("shortcut blocked by Windows safety policy")
}

func CheckTypedTextAllowed(text string) error {
	if !utf8.ValidString(text) || len(text) > maxTypedBytes || strings.IndexFunc(text, unicode.IsControl) >= 0 || sensitiveText(text) {
		return blocked("unsafe text")
	}
	s := strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) || unicode.Is(unicode.Cf, r) {
			return -1
		}
		return unicode.ToLower(r)
	}, text)
	for _, prefix := range []string{`\`, ":/", "../", "%userprofile%", "%appdata%", "%windir%", "%temp%", "file:", "about:", "javascript:", "vbscript:", "data:", "chrome:", "chrome-untrusted:", "edge:", "chrome-extension:", "moz-extension:", "devtools:", "view-source:", "shell:", "ms-", "search-ms:", "powershell:", "%3a", "%5c"} {
		if strings.Contains(s, prefix) {
			if prefix == ":/" && !strings.Contains(strings.NewReplacer("https://", "", "http://", "").Replace(s), ":/") {
				continue
			}
			return blocked("local paths, scripts and privileged URIs are blocked")
		}
	}
	if strings.HasPrefix(s, "//") || strings.Contains(s, "//") && !strings.Contains(s, "https://") && !strings.Contains(s, "http://") {
		return blocked("network paths are blocked")
	}
	return nil
}

func CheckWindowQueryAllowed(raw string) error {
	_, err := winAppExecutable(raw)
	return err
}
