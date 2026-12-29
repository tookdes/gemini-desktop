package cua

import (
	"context"
	"fmt"
	"image"
	"image/draw"
	"log"
	"maps"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"gemini-connector/internal/proto"
)

// Carry the approved target down to the last Win32 check. A global focus
// change between UIA and SendInput must not silently select another window.
type approvedWindowKey struct{}

// Dispatcher belongs to one host-authorized session. The host owns the backend
// and must cancel its session context and Close the dispatcher on revocation.
type Dispatcher struct {
	backend                Backend
	log                    *log.Logger
	session                context.Context
	stop                   context.CancelFunc
	gate                   chan struct{}
	mu                     sync.Mutex
	a11y                   a11yBackend
	som                    somStore
	target                 WindowInfo
	holdCtx                context.Context
	heldKey                *KeySpec
	heldButton             MouseButton
	settleDelay            time.Duration
	endHold                context.CancelFunc
	typeSettleMax          time.Duration
	typeSettleHeadroom     time.Duration
	typeSettlePollInterval time.Duration
	typeSettleConfirmQuiet time.Duration
}

func NewDispatcher(backend Backend, logger *log.Logger) *Dispatcher {
	if logger == nil {
		logger = log.Default()
	}
	session, stop := context.WithCancel(context.Background())
	ab, _ := backend.(a11yBackend)
	return &Dispatcher{backend: backend, log: logger, session: session, stop: stop, gate: make(chan struct{}, 1), a11y: ab, settleDelay: defaultActionSettleDelay}
}
func (d *Dispatcher) SetA11yBackend(ab a11yBackend) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.a11y = ab
	d.som.Invalidate()
}
func (d *Dispatcher) SetSettleDelay(delay time.Duration) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.settleDelay = delay
}
func (d *Dispatcher) Close() { d.stop(); d.ReleaseHeldKeys(context.Background()) }

// ReleaseHeldKeys is also safe after the session context has been cancelled.
func (d *Dispatcher) ReleaseHeldKeys(ctx context.Context) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.som.Invalidate()
	d.releaseHeldKeysLocked(ctx)
}
func (d *Dispatcher) releaseHeldKeysLocked(ctx context.Context) {
	if d.endHold != nil {
		d.endHold()
		d.endHold = nil
		d.holdCtx = nil
	}
	if d.heldKey == nil && d.heldButton == "" {
		return
	}
	if ctx == nil || ctx.Err() != nil {
		ctx = context.Background()
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if d.heldKey != nil {
		if d.backend.KeyEvent(ctx, *d.heldKey, false, true) == nil {
			d.heldKey = nil
		} else {
			d.log.Print("[cua] key release failed")
		}
	}
	if d.heldButton != "" {
		if d.backend.(pointerButtonBackend).MouseButton(ctx, -1, -1, d.heldButton, false) == nil {
			d.heldButton = ""
		} else {
			d.log.Print("[cua] button release failed")
		}
	}
}

func (d *Dispatcher) Execute(ctx context.Context, name string, args map[string]any) (out map[string]any) {
	action := NormalizeToolName(name)
	if ctx == nil {
		return MakeErrorStruct(action, ErrCodeUserStopped, "missing session context")
	}
	ctx, cancel := context.WithCancel(ctx)
	defer func() {
		if cancel != nil {
			cancel()
		}
	}()
	detach := context.AfterFunc(d.session, cancel)
	defer detach()
	select {
	case d.gate <- struct{}{}:
		defer func() { <-d.gate }()
	case <-ctx.Done():
		return errResult(action, ctx.Err())
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	defer func() {
		if err := ctx.Err(); err != nil {
			out = errResult(action, err)
		} else if err := d.session.Err(); err != nil {
			out = errResult(action, err)
		}
		if out["success"] != "true" {
			d.som.Invalidate()
			d.releaseHeldKeysLocked(context.Background())
		} else if action == "key_down" || action == "mouse_down" {
			// The backend observes cancellation to release held input. Transfer
			// ownership of the call context until matching up, stop, or timeout.
			d.endHold = cancel
			timer := time.AfterFunc(10*time.Second, cancel)
			context.AfterFunc(ctx, func() {
				timer.Stop()
				d.mu.Lock()
				defer d.mu.Unlock()
				if d.holdCtx == ctx {
					d.releaseHeldKeysLocked(context.Background())
				}
			})
			d.holdCtx = ctx
			cancel = nil
		} else if d.endHold != nil && d.heldKey == nil && d.heldButton == "" {
			d.endHold()
			d.endHold = nil
			d.holdCtx = nil
		}
	}()
	if !IsToolName(action) {
		return MakeErrorStruct(action, ErrCodeUnknownOperation, "unknown CUA tool")
	}
	if action == "open_file" || action == "get_clipboard" || action == "set_clipboard" {
		return errResult(action, blocked("local file and clipboard access disabled"))
	}
	if d.backend == nil {
		return MakeErrorStruct(action, ErrCodeUnsupportedPlatform, "no Windows backend")
	}
	if action != "click_element" {
		d.som.Invalidate()
	}
	// Never compose chords or cross-window drags across tool calls.
	if d.heldKey != nil && action != "key_up" || d.heldButton != "" && action != "mouse_up" {
		return errResult(action, blocked("release held input first"))
	}
	// Launching a known app does not read or inject into the current
	// foreground window. Check the desktop now and the NEW target after launch.
	if action == "open_app" {
		if err := d.checkDesktop(ctx); err != nil {
			return errResult(action, err)
		}
	} else {
		read := action == "take_screenshot" || action == "read_som" || action == "read_screen"
		expected := ""
		if raw, present := args["expected_app"]; present {
			value, _ := raw.(string)
			expected = strings.TrimSpace(value)
			if action != "read_screen" || expected == "" || len(expected) > 255 || strings.ContainsAny(expected, `\/:*?"<>|`+"\x00\r\n\t") {
				return MakeErrorStruct(action, ErrCodeInvalidParams, "expected_app requires a plain executable name on read_screen")
			}
		}
		if err := d.selectTarget(ctx, read, expected); err != nil {
			return errResult(action, err)
		}
		ctx = context.WithValue(ctx, approvedWindowKey{}, d.target)
	}
	fields := map[string]any{"success": "true", "action": action, "platform": "windows"}
	switch action {
	case "wait":
		dur, secs, err := parseWaitDuration(args)
		if err != nil {
			return errResult(action, err)
		}
		if err := sleepContext(ctx, dur); err != nil {
			return errResult(action, err)
		}
		fields["seconds"] = fmt.Sprintf("%.2f", secs)
	case "read_screen", "read_som":
	default:
		mutated, settle, err := d.runOpLocked(ctx, action, args, fields)
		if err != nil {
			return errResult(action, err)
		}
		if action == "open_app" {
			if d.target.ID == 0 {
				return fields // started, but Windows kept another application focused
			}
			ctx = context.WithValue(ctx, approvedWindowKey{}, d.target)
		}
		if settle != nil {
			return d.captureSettledResult(ctx, action, fields, settle)
		}
		if mutated {
			if err := sleepContext(ctx, d.settleDelay); err != nil {
				return errResult(action, err)
			}
		}
	}
	// A preview may populate the screenshot before the last focus recheck.
	// Keep launch-only metadata separate in case verification fails.
	preview := fields
	if action == "open_app" {
		preview = maps.Clone(fields)
	}
	result := d.captureResult(ctx, action, preview)
	if action == "open_app" && result["error"] != nil && ctx.Err() == nil {
		// Starting a process and reading its UI are separate outcomes. Don't
		// encourage another launch when only the optional preview failed.
		fields["preview_error"] = result["error"]
		fields["preview_error_code"] = result["error_code"]
		return fields
	}
	return result
}

func stale() error {
	return &PolicyError{Code: ErrCodeStaleState, Message: "window or element changed; refresh the screen"}
}
func (d *Dispatcher) checkDesktop(ctx context.Context) error {
	if err := ctxError(ctx); err != nil {
		return err
	}
	if err := d.session.Err(); err != nil {
		return err
	}
	if locked, err := d.backend.CheckScreenLocked(ctx); err != nil || locked {
		return blocked("locked or unverified desktop")
	}
	return nil
}

func (d *Dispatcher) checkPreconditions(ctx context.Context) error {
	return d.selectTarget(ctx, false, "")
}

func (d *Dispatcher) selectTarget(ctx context.Context, read bool, expectedApp string) error {
	// A prompt submitted from Gemini normally leaves Gemini focused. Give the
	// user time to switch for a read only. Never defer an input to a new target.
	until := time.Now().Add(5 * time.Second)
	var w WindowInfo
	var err error
	for {
		if err := d.checkDesktop(ctx); err != nil {
			return err
		}
		w, err = d.backend.ActiveWindow(ctx)
		if !read || (err != errGeminiForeground && err != errNoForeground) || !time.Now().Before(until) {
			break
		}
		if err := sleepContext(ctx, 100*time.Millisecond); err != nil {
			return err
		}
	}
	if err != nil {
		if (err == errGeminiForeground || err == errNoForeground) && (d.target.PID != 0 || expectedApp != "") {
			return blocked("the target is not in the foreground. After any Gemini tool prompt, return to the intended window and use read_screen; do not launch again")
		}
		if _, ok := err.(*PolicyError); ok || ctx.Err() != nil {
			return err
		}
		return blocked("no accessible foreground app; use open_app or bring the target to the front")
	}
	if err := CheckWindowAllowed(w, d.backend.SelfPIDs()); err != nil {
		return err
	}
	// Optional additional restriction, never a way to replace an existing
	// launch/window binding. A mismatch must not bind or capture the wrong app.
	if expectedApp != "" {
		exe := filepath.Base(w.ExePath)
		if !strings.EqualFold(filepath.Ext(expectedApp), ".exe") {
			expectedApp += ".exe"
		}
		if w.ExePath == "" || !strings.EqualFold(exe, expectedApp) {
			return blocked("foreground process does not match expected_app; no screen was read. Ask the user to focus the intended app; do not drop expected_app")
		}
	}
	// A fresh conversation must first inspect or explicitly launch its own
	// target. Never make a blind input the operation that binds a window.
	if !read && d.target.ID == 0 {
		return blocked("use read_screen on the intended foreground window before sending input")
	}
	if d.target.PID != 0 {
		if d.target.ID == 0 {
			if !winLaunched(w, d.target) {
				return blocked("foreground window does not match the launched instance; no screen was read. Focus the newly opened window, not an older instance. If the problem persists, stop and renew local control, then use read_screen with expected_app on the intended window instead of open_app")
			}
		} else {
			// Reads may refresh geometry, never the identity of the target.
			expected := d.target
			if read {
				expected.Rect = w.Rect
			}
			if !sameWindowIdentity(expected, w) || expected.ExePath != w.ExePath {
				return stale()
			}
		}
	}
	d.target = w
	return ctxError(ctx)
}
func (d *Dispatcher) checkKeyboardTarget(ctx context.Context) error {
	focus, ok := d.a11y.(focusPasswordProvider)
	if !ok {
		focus, ok = d.backend.(focusPasswordProvider)
	}
	if !ok {
		return blocked("cannot verify keyboard focus")
	}
	if pwd, err := focus.IsFocusedPassword(ctx); pwd || err != nil {
		return blocked("protected or unverified keyboard focus")
	}
	return d.checkPreconditions(ctx)
}
func (d *Dispatcher) desktopBounds(ctx context.Context) (image.Rectangle, error) {
	if bp, ok := d.backend.(boundsProvider); ok {
		if r, err := bp.ScreenBounds(ctx); err == nil && !r.Empty() {
			return r, nil
		}
	}
	return image.Rectangle{}, blocked("unverified display bounds")
}
func (d *Dispatcher) checkPointerTarget(ctx context.Context, x, y int) error {
	r, err := d.desktopBounds(ctx)
	if err != nil {
		return err
	}
	px, py := Denormalize(x, y, r)
	w, err := d.backend.WindowAt(ctx, px, py)
	if err != nil {
		return blocked("unverified pointer target")
	}
	if err := CheckWindowAllowed(w, d.backend.SelfPIDs()); err != nil {
		return err
	}
	if !sameWindowIdentity(d.target, w) || !image.Pt(px, py).In(w.Rect) {
		return stale()
	}
	if d.a11y == nil {
		return blocked("UI Automation unavailable")
	}
	if pwd, err := d.a11y.IsPasswordAt(ctx, px, py); pwd || err != nil {
		return blocked("protected or unverified pointer target")
	}
	return d.checkPreconditions(ctx)
}

func (d *Dispatcher) nodes(ctx context.Context) ([]A11yNode, error) {
	if d.a11y == nil {
		return nil, blocked("UI Automation unavailable")
	}
	nodes, err := d.a11y.WalkWindowA11y(ctx, d.target)
	if err != nil || len(nodes) == 0 {
		return nil, blocked("unverified accessibility tree")
	}
	safe := make([]A11yNode, 0, len(nodes))
	for _, n := range nodes {
		if n.Password || sensitiveText(n.Role) || sensitiveText(n.Name) || sensitiveText(n.Value) {
			return nil, blocked("protected content in foreground window")
		}
		if n.Offscreen || !n.Rect.Overlaps(d.target.Rect) {
			continue
		}
		n.Value = ""
		n.Rect = n.Rect.Intersect(d.target.Rect)
		safe = append(safe, n)
	}
	if len(safe) == 0 {
		return nil, blocked("no visible UI verified")
	}
	return safe, d.checkKeyboardTarget(ctx)
}

func (d *Dispatcher) runClickElementLocked(ctx context.Context, args, result map[string]any) (bool, error) {
	defer d.som.Invalidate()
	idx, err := parseElementIndexArg(args)
	if err != nil {
		return false, err
	}
	e, snap, err := d.som.Resolve(idx, d.target)
	if err != nil {
		return false, err
	}
	if win := snap.window; win != d.target {
		return false, stale()
	}
	bounds, err := d.desktopBounds(ctx)
	if err != nil || bounds != snap.displayBounds {
		return false, stale()
	}
	nodes, err := d.nodes(ctx)
	if err != nil {
		return false, err
	}
	current := buildSoMElements(nodes, bounds, maxSoMElements)
	if idx >= len(current) || current[idx] != e {
		return false, stale()
	}
	if err := d.checkPointerTarget(ctx, e.CenterX, e.CenterY); err != nil {
		return false, err
	}
	if err := d.backend.Click(ctx, e.CenterX, e.CenterY, ButtonLeft, 1); err != nil {
		return false, err
	}
	result["element_index"] = strconv.Itoa(idx)
	result["element_role"] = e.Role
	result["element_label"] = e.Label
	result["x"] = strconv.Itoa(e.CenterX)
	result["y"] = strconv.Itoa(e.CenterY)
	return true, nil
}

func (d *Dispatcher) captureResult(ctx context.Context, action string, result map[string]any) map[string]any {
	if err := d.checkKeyboardTarget(ctx); err != nil {
		return errResult(action, err)
	}
	win := d.target
	nodes, err := d.nodes(ctx)
	if err != nil {
		return errResult(action, err)
	}
	frame, err := d.backend.Capture(ctx)
	if err != nil {
		return errResult(action, err)
	}
	if err := d.checkKeyboardTarget(ctx); err != nil {
		return errResult(action, err)
	}
	if win != d.target || frame.ActiveApp != "" && frame.ActiveApp != win.AppName || frame.ActiveTitle != "" && frame.ActiveTitle != win.Title {
		return errResult(action, stale())
	}
	// A dialog or password field can appear without changing the HWND.
	after, err := d.nodes(ctx)
	if err != nil {
		return errResult(action, err)
	}
	if !slices.Equal(nodes, after) || d.target != win {
		return errResult(action, stale())
	}
	// Keep desktop coordinates but never transmit background windows. The backend
	// must exclude foreign overlays inside the foreground rectangle as well.
	bounds := frame.Bounds
	if frame.Image == nil || bounds.Empty() || frame.Image.Bounds().Size() != bounds.Size() || !bounds.Overlaps(win.Rect) {
		return errResult(action, blocked("invalid display frame"))
	}
	img := image.NewRGBA(image.Rectangle{Max: bounds.Size()})
	visible := win.Rect.Intersect(bounds).Sub(bounds.Min)
	draw.Draw(img, visible, frame.Image, frame.Image.Rect.Min.Add(visible.Min), draw.Src)
	enc, err := EncodeScreenCapture(img, DefaultMaxScreenshotWidth)
	if err != nil {
		return errResult(action, err)
	}
	blob := func(jpeg []byte) *proto.RobinImage {
		return &proto.RobinImage{WidthPx: int32(enc.Width), HeightPx: int32(enc.Height), Value: &proto.RobinBlob{Content: jpeg}}
	}
	result["screen_width"] = strconv.Itoa(enc.Width)
	result["screen_height"] = strconv.Itoa(enc.Height)
	result["screenshot"] = blob(enc.JPEG)
	result["app_name"] = win.AppName
	switch action {
	case "read_screen":
		body, count := formatAccessibilityTree(nodes)
		result["accessibility_tree"] = wrapWithSpotlighting(win.AppName, body)
		result["element_count"] = strconv.Itoa(count)
	case "read_som":
		elems, text := formatAndFitElementMap(buildSoMElements(nodes, bounds, maxSoMElements), win.AppName, maxA11yTextBudgetRunes)
		jpg, err := annotateSoMJPEG(enc.JPEG, bounds, elems)
		if err != nil {
			return errResult(action, err)
		}
		result["screenshot_som"] = blob(jpg)
		result["element_map"] = text
		result["element_count"] = strconv.Itoa(len(elems))
		d.som.Set(win, bounds, elems)
	}
	if err := d.checkPreconditions(ctx); err != nil {
		return errResult(action, err)
	}
	if d.target != win {
		return errResult(action, stale())
	}
	return result
}
