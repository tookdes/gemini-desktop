//go:build windows

package cua

import (
	"context"
	"errors"
	"image"
	"runtime"
	"syscall"
	"time"
	"unsafe"
)

var (
	uiaOle         = syscall.NewLazyDLL("ole32.dll")
	uiaInit        = uiaOle.NewProc("CoInitializeEx")
	uiaUninit      = uiaOle.NewProc("CoUninitialize")
	uiaCreate      = uiaOle.NewProc("CoCreateInstance")
	uiaAut         = syscall.NewLazyDLL("oleaut32.dll")
	uiaClear       = uiaAut.NewProc("VariantClear")
	uiaFree        = uiaAut.NewProc("SysFreeString")
	uiaLen         = uiaAut.NewProc("SysStringLen")
	uiaUser        = syscall.NewLazyDLL("user32.dll")
	uiaDesktop     = uiaUser.NewProc("GetDesktopWindow")
	uiaOwner       = uiaUser.NewProc("GetWindowThreadProcessId")
	uiaAncestor    = uiaUser.NewProc("GetAncestor")
	uiaDPI         = uiaUser.NewProc("SetThreadDpiAwarenessContext")
	uiaCLSID       = syscall.GUID{Data1: 0xff48dba4, Data2: 0x60ef, Data3: 0x4201, Data4: [8]byte{0xaa, 0x87, 0x54, 0x10, 0x3e, 0xef, 0x59, 0x4e}}
	uiaIID         = syscall.GUID{Data1: 0x30cbe57d, Data2: 0xd9d0, Data3: 0x452a, Data4: [8]byte{0xab, 0x13, 0x7a, 0xc5, 0xac, 0x48, 0x25, 0xee}}
	uiaUnavailable = errors.New("UI Automation target or property unavailable")
	uiaSlots       = make(chan struct{}, 2)
)

// Vtable indices from UIAutomationClient.h, including IUnknown.
const (
	uiaFromHandle = 6
	uiaFromPoint  = 7
	uiaFocused    = 8
	uiaRawWalker  = 16
	uiaParent     = 3
	uiaFirst      = 4
	uiaNext       = 6
	uiaPropertyEx = 11
	uiaPID        = 20
	uiaType       = 21
	uiaName       = 23
	uiaHasFocus   = 26
	uiaHWND       = 36
	uiaEnabled    = 28
	uiaOffscreen  = 38
	uiaBounds     = 43
)

type uiaObject struct{ table *[44]uintptr }

func (o *uiaObject) release() {
	syscall.SyscallN(o.table[2], uintptr(unsafe.Pointer(o)))
}

// A blocked provider cannot safely be interrupted by releasing its interfaces
// from another thread. Bound both caller wait time and outstanding MTA workers.
func uiaRun[T any](ctx context.Context, limit time.Duration, fn func(context.Context, *uiaObject) (T, error)) (T, error) {
	var zero T
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	select {
	case <-ctx.Done():
		return zero, ctx.Err()
	case uiaSlots <- struct{}{}:
	}
	type result struct {
		value T
		err   error
	}
	done := make(chan result, 1)
	go func() {
		defer func() { <-uiaSlots }()
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		if ctx.Err() != nil {
			return
		}
		// UIA points and rectangles use physical virtual-desktop pixels.
		if uiaDPI.Find() == nil {
			if old, _, _ := uiaDPI.Call(^uintptr(2)); old != 0 {
				defer uiaDPI.Call(old)
			} // PER_MONITOR_AWARE
		}
		hr, _, _ := uiaInit.Call(0, 0)
		if int32(hr) < 0 {
			done <- result{zero, uiaUnavailable}
			return
		}
		defer uiaUninit.Call()
		var client *uiaObject
		hr, _, _ = uiaCreate.Call(uintptr(unsafe.Pointer(&uiaCLSID)), 0, 1, uintptr(unsafe.Pointer(&uiaIID)), uintptr(unsafe.Pointer(&client)))
		if int32(hr) != 0 || client == nil {
			done <- result{zero, uiaUnavailable}
			return
		}
		defer client.release()
		if ctx.Err() != nil {
			return
		}
		v, err := fn(ctx, client)
		done <- result{v, err}
	}()
	select {
	case <-ctx.Done():
		return zero, ctx.Err()
	case r := <-done:
		if ctx.Err() != nil {
			return zero, ctx.Err()
		}
		return r.value, r.err
	}
}

func (o *uiaObject) get(slot int, out unsafe.Pointer) bool {
	hr, _, _ := syscall.SyscallN(o.table[slot], uintptr(unsafe.Pointer(o)), uintptr(out))
	return int32(hr) == 0
}

func (o *uiaObject) integer(slot int) (int32, bool) {
	var n int32
	ok := o.get(slot, unsafe.Pointer(&n))
	return n, ok
}

func (walker *uiaObject) relative(slot int, el *uiaObject) (*uiaObject, error) {
	var next *uiaObject
	hr, _, _ := syscall.SyscallN(walker.table[slot], uintptr(unsafe.Pointer(walker)), uintptr(unsafe.Pointer(el)), uintptr(unsafe.Pointer(&next)))
	if int32(hr) != 0 {
		return nil, uiaUnavailable
	}
	return next, nil
}

// GetCurrentPropertyValueEx(ignoreDefaultValue=TRUE): the ordinary getter
// substitutes FALSE even when the provider does not support IsPassword.
func (el *uiaObject) password(container bool) (bool, error) {
	var v struct {
		kind     uint16
		reserved [3]uint16
		data     [2]uintptr
	}
	hr, _, _ := syscall.SyscallN(el.table[uiaPropertyEx], uintptr(unsafe.Pointer(el)), 30019, 1, uintptr(unsafe.Pointer(&v)))
	defer uiaClear.Call(uintptr(unsafe.Pointer(&v)))
	// Native dialogs can return the VT_UNKNOWN NotSupported sentinel for
	// the outer frame itself. Only cross such a frame as a structural
	// boundary, never when it is the actual input target.
	if int32(hr) == 0 && v.kind == 13 && v.data[0] != 0 && container && el.windowFrame() {
		return false, nil
	}
	if int32(hr) != 0 || v.kind != 11 { // VT_BOOL
		return true, uiaUnavailable
	}
	switch int16(v.data[0]) {
	case 0:
		return false, nil
	case -1:
		return true, nil
	default:
		return true, uiaUnavailable
	}
}

func (el *uiaObject) windowFrame() bool {
	if kind, ok := el.integer(uiaType); !ok || kind != 50032 {
		return false
	}
	var hwnd uintptr
	if !el.get(uiaHWND, unsafe.Pointer(&hwnd)) || hwnd == 0 {
		return false
	}
	root, _, _ := uiaAncestor.Call(hwnd, 2) // GA_ROOT
	return root == hwnd
}

func (el *uiaObject) name() string {
	var s *uint16
	if !el.get(uiaName, unsafe.Pointer(&s)) || s == nil {
		return ""
	}
	defer uiaFree.Call(uintptr(unsafe.Pointer(s)))
	n, _, _ := uiaLen.Call(uintptr(unsafe.Pointer(s)))
	return sanitizeSingleLine(syscall.UTF16ToString(unsafe.Slice(s, min(n, 2*maxA11yNameRunes))), maxA11yNameRunes)
}

var uiaRoles = map[int32]string{
	50000: "button", 50002: "checkbox", 50003: "combobox", 50004: "text_field", 50005: "link", 50006: "image",
	50007: "listitem", 50011: "menuitem", 50013: "radio", 50015: "slider", 50016: "spinner", 50019: "tab",
	50020: "label", 50021: "toolbar", 50024: "treeitem", 50029: "dataitem", 50030: "document", 50032: "window", 50035: "headeritem",
}

func (b *windowsBackend) WalkWindowA11y(ctx context.Context, win WindowInfo) ([]A11yNode, error) {
	hwnd := uintptr(win.ID)
	if hwnd == 0 || uint64(hwnd) != win.ID {
		return nil, uiaUnavailable
	}
	return uiaRun(ctx, 4*time.Second, func(ctx context.Context, client *uiaObject) ([]A11yNode, error) {
		desktop, _, _ := uiaDesktop.Call()
		var pid uint32
		tid, _, _ := uiaOwner.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
		if hwnd == desktop || tid == 0 || pid == 0 || (win.PID != 0 && win.PID != int(pid)) {
			return nil, uiaUnavailable
		}
		var root, walker *uiaObject
		hr, _, _ := syscall.SyscallN(client.table[uiaFromHandle], uintptr(unsafe.Pointer(client)), hwnd, uintptr(unsafe.Pointer(&root)))
		if int32(hr) != 0 || root == nil {
			return nil, uiaUnavailable
		}
		defer root.release()
		var native uintptr
		if !root.get(uiaHWND, unsafe.Pointer(&native)) || native != hwnd {
			return nil, uiaUnavailable
		}
		if id, ok := root.integer(uiaPID); !ok || uint32(id) != pid {
			return nil, uiaUnavailable
		}
		if !client.get(uiaRawWalker, unsafe.Pointer(&walker)) || walker == nil {
			return nil, uiaUnavailable
		}
		defer walker.release()
		var nodes []A11yNode
		var walkErr error
		var walk func(*uiaObject, int)
		walk = func(el *uiaObject, depth int) {
			if ctx.Err() != nil || walkErr != nil {
				return
			}
			secret, _ := el.password(depth == 0) // failed queries are protected
			n := A11yNode{Depth: depth, Password: secret, Role: "password_field"}
			var r [4]int32
			if el.get(uiaBounds, unsafe.Pointer(&r)) && r[2] > r[0] && r[3] > r[1] {
				n.Rect = image.Rect(int(r[0]), int(r[1]), int(r[2]), int(r[3]))
			}
			off, ok := el.integer(uiaOffscreen)
			n.Offscreen = !ok || off != 0 || n.Rect.Empty()
			if !secret && ctx.Err() == nil {
				kind, _ := el.integer(uiaType)
				n.Role = uiaRoles[kind]
				if n.Role == "" {
					n.Role = "control"
				}
				enabled, ok := el.integer(uiaEnabled)
				n.Enabled = ok && enabled != 0
				// Never request Value/Text patterns or names of editable controls.
				switch n.Role {
				case "button", "checkbox", "radio", "tab", "menuitem", "link", "headeritem", "toolbar":
					if !n.Offscreen && ctx.Err() == nil {
						n.Name = el.name()
					}
				}
			}
			nodes = append(nodes, n)
			if secret || n.Role == "text_field" || n.Role == "combobox" || n.Role == "spinner" || ctx.Err() != nil {
				return
			}
			// Never return a successful partial scan: an omitted subtree might
			// contain a protected field in the pixels about to be transmitted.
			child, err := walker.relative(uiaFirst, el)
			for i := 0; child != nil; i++ {
				if i >= maxA11yChildrenPerNode || len(nodes) >= maxA11yWalkNodes || depth >= maxA11yWalkDepth {
					child.release()
					walkErr = uiaUnavailable
					return
				}
				walk(child, depth+1)
				if walkErr != nil || ctx.Err() != nil {
					child.release()
					return
				}
				next, nextErr := walker.relative(uiaNext, child)
				child.release()
				child, err = next, nextErr
			}
			if err != nil {
				walkErr = err
			}
		}
		walk(root, 0)
		if walkErr != nil {
			return nil, walkErr
		}
		return nodes, ctx.Err()
	})
}

func (b *windowsBackend) IsPasswordAt(ctx context.Context, px, py int) (bool, error) {
	if int(int32(px)) != px || int(int32(py)) != py {
		return true, uiaUnavailable
	}
	return uiaCheck(ctx, &image.Point{X: px, Y: py})
}

// IsFocusedPassword checks only the current keyboard target and its ancestors.
// Both password checks return true on error; dispatch must deny on either signal.
func (b *windowsBackend) IsFocusedPassword(ctx context.Context) (bool, error) {
	return uiaCheck(ctx, nil)
}

func uiaCheck(ctx context.Context, p *image.Point) (bool, error) {
	secret, err := uiaRun(ctx, 1500*time.Millisecond, func(ctx context.Context, client *uiaObject) (bool, error) {
		var el, walker *uiaObject
		if p == nil {
			if !client.get(uiaFocused, unsafe.Pointer(&el)) || el == nil {
				return true, uiaUnavailable
			}
		} else {
			// POINT is passed by value (two signed LONGs), not by address.
			x, y := uint32(p.X), uint32(p.Y)
			var hr uintptr
			if unsafe.Sizeof(uintptr(0)) == 8 {
				hr, _, _ = syscall.SyscallN(client.table[uiaFromPoint], uintptr(unsafe.Pointer(client)), uintptr(uint64(x)|uint64(y)<<32), uintptr(unsafe.Pointer(&el)))
			} else {
				hr, _, _ = syscall.SyscallN(client.table[uiaFromPoint], uintptr(unsafe.Pointer(client)), uintptr(x), uintptr(y), uintptr(unsafe.Pointer(&el)))
			}
			if int32(hr) != 0 || el == nil {
				return true, uiaUnavailable
			}
		}
		defer func() { el.release() }()
		if !client.get(uiaRawWalker, unsafe.Pointer(&walker)) || walker == nil {
			return true, uiaUnavailable
		}
		defer walker.release()
		if p == nil {
			if focused, ok := el.integer(uiaHasFocus); !ok || focused == 0 {
				return true, uiaUnavailable
			}
		}
		// A point can hit a decorative child of a password edit.
		for depth := 0; depth <= maxA11yWalkDepth && ctx.Err() == nil; depth++ {
			if protected, err := el.password(depth > 0); protected || err != nil {
				return true, err
			}
			if el.windowFrame() {
				return false, nil
			}
			parent, err := walker.relative(uiaParent, el)
			if err != nil || parent == nil {
				return true, uiaUnavailable
			}
			el.release()
			el = parent
		}
		return true, uiaUnavailable
	})
	return secret || err != nil, err
}
