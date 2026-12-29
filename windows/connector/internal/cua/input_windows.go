package cua

import (
	"context"
	"errors"
	"image"
	"strings"
	"time"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	winSendInput = winUser.NewProc("SendInput")
	winAsyncKey  = winUser.NewProc("GetAsyncKeyState")
	winCursor    = winUser.NewProc("GetPhysicalCursorPos")
)

// INPUT's union has MOUSEINPUT's alignment and size on both Win32 and
// Win64. KEYBDINPUT uses the first two DWORDs and a zeroed tail.
type winMouseInput struct {
	x, y               int32
	data, flags, stamp uint32
	extra              uintptr
}
type winInput struct {
	kind uint32
	m    winMouseInput
}

func winKey(vk, scan uint16, flags uint32) winInput {
	return winInput{kind: 1, m: winMouseInput{x: int32(uint32(vk) | uint32(scan)<<16), y: int32(flags)}}
}
func winMouse(flags uint32) winInput { return winInput{m: winMouseInput{flags: flags}} }
func winSend(in winInput) error {
	n, _, _ := winSendInput.Call(1, uintptr(unsafe.Pointer(&in)), unsafe.Sizeof(in))
	if n != 1 {
		return winBlocked("Windows refused input")
	}
	return nil
}

type winHeld struct {
	name string
	up   winInput
}

// Record only successful presses. Cleanup never consults a cancelled context
// and continues even if Windows rejects one of the releases.
func (b *windowsBackend) press(ctx context.Context, name string, down, up winInput) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := b.send(down); err != nil {
		return err
	}
	b.held = append(b.held, winHeld{name, up})
	return ctx.Err()
}
func (b *windowsBackend) releaseFrom(start int) error {
	var result error
	for i := len(b.held) - 1; i >= start; i-- {
		if err := b.send(b.held[i].up); err != nil {
			result = err
			continue
		}
		b.held = append(b.held[:i], b.held[i+1:]...)
	}
	return result
}

func (b *windowsBackend) inputTransaction(ctx context.Context, hold bool, fn func() error) (err error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return errors.New("Windows backend closed")
	}
	defer func() {
		if err == nil {
			err = ctx.Err()
		}
		// Dispatcher owns successful explicit holds until *_up or session
		// cancellation. Its per-operation context ends even on success.
		if err != nil || !hold {
			err = errors.Join(err, b.releaseFrom(0))
		}
	}()
	if err := ctx.Err(); err != nil {
		return err
	}
	return fn()
}

func (b *windowsBackend) withInput(ctx context.Context, hold bool, fn func() error) error {
	return b.inputTransaction(ctx, hold, func() error {
		if len(b.held) != 0 {
			return winBlocked("another input is still held")
		}
		leave, err := winEnter(ctx)
		if err != nil {
			return err
		}
		defer leave()
		// Never combine injected input with physical modifiers or a user's drag.
		for _, vk := range []uintptr{1, 2, 4, 0x10, 0x11, 0x12, 0x5b, 0x5c} {
			if state, _, _ := winAsyncKey.Call(vk); state&0x8000 != 0 {
				return winBlocked("physical input in progress")
			}
		}
		return fn()
	})
}

func (b *windowsBackend) releaseHeld(name string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(b.held) == 0 {
		return nil
	}
	if b.held[len(b.held)-1].name != name {
		return winBlocked("unmatched input release")
	}
	return b.releaseFrom(0)
}

func winAbsolute(p image.Point, r image.Rectangle) winInput {
	// Address the center of the pixel's interval on the 16-bit virtual desktop.
	axis := func(offset, size int) int32 { return int32((2*int64(offset) + 1) * 32768 / int64(size)) }
	m := winMouse(0xc001) // ABSOLUTE | VIRTUALDESK | MOVE
	m.m.x, m.m.y = axis(p.X-r.Min.X, r.Dx()), axis(p.Y-r.Min.Y, r.Dy())
	return m
}

func (b *windowsBackend) point(ctx context.Context, x, y int, checkField bool) error {
	if x < 0 || x > NormMax || y < 0 || y > NormMax {
		return winBlocked("invalid pointer coordinates")
	}
	r, err := winBounds()
	if err != nil {
		return err
	}
	px, py := Denormalize(x, y, r)
	w, err := b.WindowAt(ctx, px, py)
	if err != nil {
		return err
	}
	if checkField {
		if secret, err := b.IsPasswordAt(ctx, px, py); err != nil || secret {
			return winBlocked("protected or unverified pointer target")
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if !winInteractive() || uint64(windows.GetForegroundWindow()) != w.ID || uint64(winHit(px, py)) != w.ID {
		return winBlocked("pointer target changed")
	}
	if err := b.send(winAbsolute(image.Pt(px, py), r)); err != nil {
		return err
	}
	var pos [2]int32
	ok, _, _ := winCursor.Call(uintptr(unsafe.Pointer(&pos)))
	if ok == 0 || int(pos[0]) != px || int(pos[1]) != py || uint64(winHit(px, py)) != w.ID {
		return winBlocked("cursor missed verified window")
	}
	return ctx.Err()
}

func (b *windowsBackend) buttonDown(ctx context.Context, btn MouseButton) error {
	flag := map[MouseButton]uint32{ButtonLeft: 2, ButtonRight: 8, ButtonMiddle: 32}[btn]
	if flag == 0 {
		return winBlocked("unknown mouse button")
	}
	return b.press(ctx, "mouse:"+string(btn), winMouse(flag), winMouse(flag<<1))
}
func (b *windowsBackend) MouseButton(ctx context.Context, x, y int, btn MouseButton, down bool) error {
	if !down {
		if x < 0 || y < 0 || ctx.Err() != nil {
			return b.releaseHeld("mouse:" + string(btn))
		}
		return b.inputTransaction(ctx, false, func() error {
			if len(b.held) != 1 || b.held[0].name != "mouse:"+string(btn) {
				return winBlocked("button not held")
			}
			return b.movePointer(ctx, x, y, true)
		})
	}
	return b.withInput(ctx, true, func() error {
		if err := b.point(ctx, x, y, true); err != nil {
			return err
		}
		return b.buttonDown(ctx, btn)
	})
}

func (b *windowsBackend) Click(ctx context.Context, x, y int, btn MouseButton, repeats int) error {
	if repeats < 1 || repeats > 3 {
		return winBlocked("invalid click count")
	}
	return b.withInput(ctx, false, func() error {
		for range repeats {
			if err := b.point(ctx, x, y, true); err != nil {
				return err
			}
			if err := b.buttonDown(ctx, btn); err != nil {
				return err
			}
			if err := b.releaseFrom(0); err != nil {
				return err
			}
		}
		return nil
	})
}
func (b *windowsBackend) Move(ctx context.Context, x, y int) error {
	return b.inputTransaction(ctx, true, func() error {
		if len(b.held) > 0 && !strings.HasPrefix(b.held[0].name, "mouse:") {
			return winBlocked("key still held")
		}
		return b.movePointer(ctx, x, y, len(b.held) > 0)
	})
}

func (b *windowsBackend) movePointer(ctx context.Context, x, y int, checkField bool) error {
	leave, err := winEnter(ctx)
	if err != nil {
		return err
	}
	defer leave()
	return b.point(ctx, x, y, checkField)
}
func (b *windowsBackend) Drag(ctx context.Context, x, y, endX, endY int) error {
	return b.withInput(ctx, false, func() error {
		if err := b.point(ctx, x, y, true); err != nil {
			return err
		}
		if err := b.buttonDown(ctx, ButtonLeft); err != nil {
			return err
		}
		const steps = 16
		for i := 1; i <= steps; i++ {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(12 * time.Millisecond):
			}
			if err := b.point(ctx, x+(endX-x)*i/steps, y+(endY-y)*i/steps, i == steps); err != nil {
				return err
			}
		}
		return nil
	})
}
func (b *windowsBackend) Scroll(ctx context.Context, x, y int, dir ScrollDirection, clicks int) error {
	if clicks < 1 || clicks > 25 {
		return winBlocked("invalid scroll count")
	}
	in := winMouse(0x800)
	switch dir {
	case ScrollLeft, ScrollRight:
		in.m.flags = 0x1000
	case ScrollUp, ScrollDown:
	default:
		return winBlocked("invalid scroll direction")
	}
	if dir == ScrollLeft || dir == ScrollDown {
		clicks = -clicks
	}
	in.m.data = uint32(120 * clicks)
	return b.withInput(ctx, false, func() error {
		if err := b.point(ctx, x, y, false); err != nil {
			return err
		}
		if _, err := b.ActiveWindow(ctx); err != nil {
			return err
		}
		return b.send(in)
	})
}

var winVK = map[string]uint16{
	"ctrl": 0xa2, "control_r": 0xa3, "shift": 0xa0, "shift_r": 0xa1,
	"return": 13, "tab": 9, "backspace": 8, "escape": 27, "space": 32,
	"page_up": 33, "page_down": 34, "end": 35, "home": 36, "left": 37, "up": 38, "right": 39, "down": 40,
	"comma": 0xbc, "period": 0xbe, "minus": 0xbd, "equal": 0xbb, "apostrophe": 0xde,
	"question": 0xbf, "exclam": '1', "at": '2', "plus": 0xbb, "underscore": 0xbd,
}

func winVirtualKey(name string) (uint16, uint32) {
	if len(name) == 1 {
		c := name[0]
		if c >= 'a' && c <= 'z' {
			return uint16(c - 'a' + 'A'), 0
		}
		if c >= '0' && c <= '9' {
			return uint16(c), 0
		}
	}
	vk := winVK[name]
	if vk >= 33 && vk <= 40 || vk == 0xa3 {
		return vk, 1
	}
	return vk, 0
}

// Check immediately before each key down, not just before the UIA call:
// the user may be holding Alt for the task switcher before focus changes.
// Only key ups already recorded in held may proceed after focus loss.
func winKeyTargetSafe(target, current uint64, held []winHeld, pressed func(uintptr) bool) bool {
	if target == 0 || current != target || pressed(0x12) || pressed(0x5b) || pressed(0x5c) {
		return false
	}
	var shift, ctrl bool
	for _, h := range held {
		switch h.name {
		case "shift", "shift_r":
			shift = true
		case "ctrl", "control_r":
			ctrl = true
		}
	}
	return (shift || !pressed(0x10)) && (ctrl || !pressed(0x11))
}

func (b *windowsBackend) keyTarget(hwnd uint64) bool {
	return winKeyTargetSafe(hwnd, uint64(windows.GetForegroundWindow()), b.held, func(vk uintptr) bool {
		state, _, _ := winAsyncKey.Call(vk)
		return state&0x8000 != 0
	})
}

func (b *windowsBackend) keyboard(ctx context.Context, hold bool, fn func(uint64) error) error {
	return b.withInput(ctx, hold, func() error {
		w, err := b.ActiveWindow(ctx)
		if err != nil {
			return err
		}
		if secret, err := b.IsFocusedPassword(ctx); err != nil || secret {
			return winBlocked("protected or unverified keyboard focus")
		}
		if !winInteractive() || !b.keyTarget(w.ID) {
			return winBlocked("keyboard target changed")
		}
		return fn(w.ID)
	})
}
func (b *windowsBackend) KeyEvent(ctx context.Context, key KeySpec, down, up bool) error {
	if !down && up {
		return b.releaseHeld(key.Canonical)
	}
	if !down {
		return winBlocked("missing key action")
	}
	return b.chord(ctx, []KeySpec{key}, !up)
}
func (b *windowsBackend) Hotkey(ctx context.Context, keys []KeySpec) error {
	return b.chord(ctx, keys, false)
}
func (b *windowsBackend) chord(ctx context.Context, keys []KeySpec, hold bool) error {
	if err := CheckHotkeyAllowed(keys); err != nil {
		return err
	}
	return b.keyboard(ctx, hold, func(hwnd uint64) error {
		for _, key := range keys {
			vk, flags := winVirtualKey(key.Canonical)
			if vk == 0 {
				return winBlocked("unsupported virtual key")
			}
			if key.NeedsShift {
				if err := b.press(ctx, "shift", winKey(0xa0, 0, 0), winKey(0xa0, 0, 2)); err != nil {
					return err
				}
			}
			if !b.keyTarget(hwnd) {
				return winBlocked("keyboard target changed")
			}
			if err := b.press(ctx, key.Canonical, winKey(vk, 0, flags), winKey(vk, 0, flags|2)); err != nil {
				return err
			}
		}
		return nil
	})
}
func (b *windowsBackend) TypeText(ctx context.Context, text string) error {
	if err := CheckTypedTextAllowed(text); err != nil {
		return err
	}
	return b.keyboard(ctx, false, func(hwnd uint64) error {
		for i, unit := range utf16.Encode([]rune(text)) {
			if (i%32 == 0 && !winInteractive()) || !b.keyTarget(hwnd) {
				return winBlocked("keyboard target changed")
			}
			if err := b.press(ctx, "unicode", winKey(0, unit, 4), winKey(0, unit, 6)); err != nil {
				return err
			}
			if err := b.releaseFrom(0); err != nil {
				return err
			}
		}
		return nil
	})
}
