package cua

import "strings"

// Key names come from Gemini; only the Windows policy's allowlist may be
// translated to virtual keys. Unicode text uses the separate type operation.
type KeySpec struct {
	Canonical  string
	NeedsShift bool
}

var keyAliases = map[string]string{
	"enter": "return", "kp_enter": "return", "back_space": "backspace", "esc": "escape",
	"pageup": "page_up", "prior": "page_up", "pagedown": "page_down", "next": "page_down",
	"arrowleft": "left", "arrow_left": "left", "arrowright": "right", "arrow_right": "right",
	"arrowup": "up", "arrow_up": "up", "arrowdown": "down", "arrow_down": "down",
	"shift_l": "shift", "control": "ctrl", "control_l": "ctrl", "ctrl_r": "control_r",
	"cmd": "ctrl", "command": "ctrl", "cmd_l": "ctrl", "cmd_r": "ctrl",
	",": "comma", ".": "period", "-": "minus", "=": "equal", "equals": "equal", "'": "apostrophe",
	"+": "plus", "add": "plus", "_": "underscore", "?": "question", "!": "exclam", "@": "at",
}

func LookupKey(raw string) (KeySpec, bool, error) {
	name := strings.ToLower(strings.TrimSpace(raw))
	if name == "" || len(name) > 32 {
		return KeySpec{}, false, &PolicyError{Code: ErrCodeInvalidParams, Message: "invalid key name"}
	}
	mapped := name == "cmd" || name == "cmd_l" || name == "cmd_r" || name == "command"
	if alias, ok := keyAliases[name]; ok {
		name = alias
	}
	spec := KeySpec{Canonical: name}
	switch name {
	case "plus", "underscore", "question", "exclam", "at":
		spec.NeedsShift = true
	}
	return spec, mapped, nil
}

func ParseKeyList(names []string) ([]KeySpec, bool, error) {
	if len(names) == 0 || len(names) > 8 {
		return nil, false, &PolicyError{Code: ErrCodeInvalidParams, Message: "invalid key list"}
	}
	out := make([]KeySpec, 0, len(names))
	mappedCmd := false
	for _, name := range names {
		spec, mapped, err := LookupKey(name)
		if err != nil {
			return nil, false, err
		}
		mappedCmd = mappedCmd || mapped
		out = append(out, spec)
	}
	return out, mappedCmd, nil
}
