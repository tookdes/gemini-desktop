package cua

import (
	"context"
	"fmt"
	"path/filepath"
	"strconv"
	"strings"
)

func (d *Dispatcher) runOpLocked(ctx context.Context, action string, args map[string]any, result map[string]any) (bool, *typeSettle, error) {
	switch action {
	case "click", "double_click", "triple_click", "right_click", "middle_click":
		x, y, ok := coordArgs(args, "x", "y")
		if !ok {
			return false, nil, &PolicyError{Code: ErrCodeInvalidParams, Message: "missing required coordinates x and y (0-999)"}
		}
		btn := ButtonLeft
		repeats := defaultClickRepeats
		switch action {
		case "double_click":
			repeats = 2
		case "triple_click":
			repeats = 3
		case "right_click":
			btn = ButtonRight
		case "middle_click":
			btn = ButtonMiddle
		}
		if action != "click" {
			if hasNonNullArg(args, "button") {
				return false, nil, &PolicyError{Code: ErrCodeInvalidParams, Message: fmt.Sprintf("%s does not accept a button override", action)}
			}
			if hasNonNullArg(args, "repeats") {
				return false, nil, &PolicyError{Code: ErrCodeInvalidParams, Message: fmt.Sprintf("%s does not accept a repeats override", action)}
			}
		} else {
			if rawBtn, ok := firstStringArg(args, "button"); ok && strings.TrimSpace(rawBtn) != "" {
				switch strings.ToLower(strings.TrimSpace(rawBtn)) {
				case "left":
					btn = ButtonLeft
				case "right":
					btn = ButtonRight
				case "middle":
					btn = ButtonMiddle
				default:
					return false, nil, &PolicyError{Code: ErrCodeInvalidParams, Message: "invalid mouse button"}
				}
			}
			if hasNonNullArg(args, "repeats") {
				rv, ok := floatArg(args, "repeats")
				if !ok {
					return false, nil, &PolicyError{Code: ErrCodeInvalidParams, Message: "invalid repeats value"}
				}
				repeats = int(rv)
				if repeats < 1 {
					repeats = 1
				}
				if repeats > maxClickRepeats {
					repeats = maxClickRepeats
				}
			}
		}
		if err := d.checkPointerTarget(ctx, x, y); err != nil {
			return false, nil, err
		}
		if err := d.backend.Click(ctx, x, y, btn, repeats); err != nil {
			return false, nil, err
		}
		result["x"] = strconv.Itoa(x)
		result["y"] = strconv.Itoa(y)
		return true, nil, nil

	case "mouse_down", "mouse_up":

		x, y, ok := coordArgs(args, "x", "y")
		if !ok {
			return false, nil, &PolicyError{Code: ErrCodeInvalidParams, Message: "missing required coordinates x and y (0-999)"}
		}
		if hasNonNullArg(args, "repeats") {
			return false, nil, &PolicyError{Code: ErrCodeInvalidParams, Message: fmt.Sprintf("%s does not accept a repeats override", action)}
		}
		btn := ButtonLeft
		if rawBtn, ok := firstStringArg(args, "button"); ok && strings.TrimSpace(rawBtn) != "" {
			switch strings.ToLower(strings.TrimSpace(rawBtn)) {
			case "left":
				btn = ButtonLeft
			case "right":
				btn = ButtonRight
			case "middle":
				btn = ButtonMiddle
			default:
				return false, nil, &PolicyError{Code: ErrCodeInvalidParams, Message: "invalid mouse button"}
			}
		}
		pb, ok := d.backend.(pointerButtonBackend)
		if !ok {
			return false, nil, &PolicyError{Code: ErrCodeUnsupportedPlatform, Message: fmt.Sprintf("%s is not supported by backend %s", action, d.backend.Name())}
		}
		if err := d.checkPointerTarget(ctx, x, y); err != nil {
			return false, nil, err
		}
		down := action == "mouse_down"
		if down {
			d.heldButton = btn
		} else if d.heldButton != btn {
			return false, nil, blocked("button not held")
		}
		if err := pb.MouseButton(ctx, x, y, btn, down); err != nil {
			return false, nil, err
		}
		if !down {
			d.heldButton = ""
		}
		result["x"] = strconv.Itoa(ClampCoord(x))
		result["y"] = strconv.Itoa(ClampCoord(y))
		result["button"] = string(btn)
		return true, nil, nil

	case "move":
		x, y, ok := coordArgs(args, "x", "y")
		if !ok {
			return false, nil, &PolicyError{Code: ErrCodeInvalidParams, Message: "missing required coordinates x and y (0-999)"}
		}
		if err := d.checkPointerTarget(ctx, x, y); err != nil {
			return false, nil, err
		}
		if err := d.backend.Move(ctx, x, y); err != nil {
			return false, nil, err
		}
		result["x"] = strconv.Itoa(ClampCoord(x))
		result["y"] = strconv.Itoa(ClampCoord(y))
		return true, nil, nil

	case "drag_and_drop":
		sx, sy, ok1 := coordArgs(args, "start_x", "start_y")
		ex, ey, ok2 := coordArgs(args, "end_x", "end_y")
		if !ok1 || !ok2 {
			return false, nil, &PolicyError{Code: ErrCodeInvalidParams, Message: "missing required start_x/start_y/end_x/end_y coordinates"}
		}
		if err := d.checkPointerTarget(ctx, sx, sy); err != nil {
			return false, nil, err
		}
		if err := d.checkPointerTarget(ctx, ex, ey); err != nil {
			return false, nil, err
		}
		if err := d.backend.Drag(ctx, sx, sy, ex, ey); err != nil {
			return false, nil, err
		}
		return true, nil, nil

	case "scroll":
		x, y, ok := coordArgs(args, "x", "y")
		if !ok {
			return false, nil, &PolicyError{Code: ErrCodeInvalidParams, Message: "missing required scroll coordinates x and y"}
		}
		rawDir, _ := firstStringArg(args, "direction")
		dir := ScrollDirection(strings.ToLower(strings.TrimSpace(rawDir)))
		switch dir {
		case ScrollUp, ScrollDown, ScrollLeft, ScrollRight:
		default:
			return false, nil, &PolicyError{Code: ErrCodeInvalidParams, Message: fmt.Sprintf("invalid scroll direction %q", rawDir)}
		}
		clicks := defaultScrollClicks
		if hasNonNullArg(args, "magnitude_in_wheel_clicks") {
			mag, ok := floatArg(args, "magnitude_in_wheel_clicks")
			if !ok {
				return false, nil, &PolicyError{Code: ErrCodeInvalidParams, Message: "magnitude_in_wheel_clicks must be a finite number"}
			}
			if mag < minScrollClicks {
				mag = minScrollClicks
			}
			if mag > maxScrollClicks {
				mag = maxScrollClicks
			}
			clicks = int(mag)
		}
		if err := d.checkPointerTarget(ctx, x, y); err != nil {
			return false, nil, err
		}
		if err := d.backend.Scroll(ctx, x, y, dir, clicks); err != nil {
			return false, nil, err
		}
		result["direction"] = string(dir)
		return true, nil, nil

	case "type":
		text, ok := firstStringArg(args, "text")
		if !ok || text == "" {
			return false, nil, &PolicyError{Code: ErrCodeInvalidParams, Message: "missing required argument text"}
		}
		text = strings.ReplaceAll(text, "\r\n", "\n")
		if err := CheckTypedTextAllowed(text); err != nil {
			return false, nil, err
		}
		pressEnter := boolArg(args, "press_enter")
		if err := d.checkKeyboardTarget(ctx); err != nil {
			return false, nil, err
		}
		settle := d.captureTypeArea(ctx, d.target.Rect)
		if err := d.checkKeyboardTarget(ctx); err != nil {
			return false, nil, err
		}
		if err := d.backend.TypeText(ctx, text); err != nil {
			return false, nil, err
		}
		if pressEnter {
			if err := d.checkKeyboardTarget(ctx); err != nil {
				return false, nil, err
			}
			enterSpec, _, _ := LookupKey("return")
			if err := d.backend.KeyEvent(ctx, enterSpec, true, true); err != nil {
				return false, nil, err
			}
		}
		result["length"] = strconv.Itoa(len([]rune(text)))
		return true, settle, nil

	case "press_key", "key_down", "key_up":
		rawKey, ok := firstStringArg(args, "key")
		if !ok || strings.TrimSpace(rawKey) == "" {
			return false, nil, &PolicyError{Code: ErrCodeInvalidParams, Message: "missing required argument key"}
		}
		spec, mappedCmd, err := LookupKey(rawKey)
		if err != nil {
			return false, nil, err
		}
		if err := d.checkKeyboardTarget(ctx); err != nil {
			return false, nil, err
		}
		if mappedCmd {
			result["key_mapping_note"] = "mapped macOS cmd to Windows ctrl"
		}
		if err := CheckHotkeyAllowed([]KeySpec{spec}); err != nil {
			return false, nil, err
		}
		if action == "key_up" && (d.heldKey == nil || d.heldKey.Canonical != spec.Canonical) {
			return false, nil, blocked("key not held")
		}
		if action == "key_down" {
			d.heldKey = &spec
		}
		if err := d.backend.KeyEvent(ctx, spec, action != "key_up", action != "key_down"); err != nil {
			return false, nil, err
		}
		if action == "key_up" {
			d.heldKey = nil
		}
		result["key"] = spec.Canonical
		return true, nil, nil

	case "hotkey":
		names := stringListArg(args, "keys")
		specs, mappedCmd, err := ParseKeyList(names)
		if err != nil {
			return false, nil, err
		}
		if err := CheckHotkeyAllowed(specs); err != nil {
			return false, nil, err
		}
		if err := d.checkKeyboardTarget(ctx); err != nil {
			return false, nil, err
		}
		if err := d.backend.Hotkey(ctx, specs); err != nil {
			return false, nil, err
		}
		canonNames := make([]string, len(specs))
		for i, s := range specs {
			canonNames[i] = s.Canonical
		}
		result["keys"] = strings.Join(canonNames, "+")
		if mappedCmd {
			result["key_mapping_note"] = "mapped macOS cmd modifier to Windows ctrl"
		}
		return true, nil, nil

	case "take_screenshot":
		if hasNonNullArg(args, "save_path") || boolArg(args, "deliverable") {
			return false, nil, blocked("screenshot export disabled")
		}
		return false, nil, nil

	case "open_app":
		appName, ok := firstStringArg(args, "app_name", "AppName")
		if !ok || strings.TrimSpace(appName) == "" {
			return false, nil, &PolicyError{Code: ErrCodeInvalidParams, Message: "missing required argument AppName"}
		}
		if err := CheckWindowQueryAllowed(appName); err != nil {
			return false, nil, err
		}
		win, err := d.backend.LaunchApp(ctx, strings.TrimSpace(appName))
		if err != nil {
			return false, nil, err
		}
		result["launched"] = "true"
		if strings.EqualFold(filepath.Base(win.ExePath), notepad3Exe) {
			result["app_name"] = "Notepad3"
		}
		if win.ID == 0 {
			if win.PID <= 0 || win.ExePath == "" {
				return false, nil, blocked("unknown application launch identity")
			}
			d.target = win
			result["foreground"] = "false"
			result["message"] = "Process started, but the new window was not verified in the foreground. Focus that exact window and use read_screen; do not launch again."
			return false, nil, nil
		}
		if err := CheckWindowAllowed(win, d.backend.SelfPIDs()); err != nil {
			return false, nil, err
		}
		d.target = win
		result["foreground"] = "true"
		return true, nil, nil

	case "click_element":
		mutated, err := d.runClickElementLocked(ctx, args, result)
		return mutated, nil, err

	default:
		return false, nil, &PolicyError{Code: ErrCodeUnknownOperation, Message: fmt.Sprintf("%s is not supported on Windows", action)}
	}
}
