// Package cua implements Windows Computer Use (CAPABILITY_CLIENT_CUA_VISUAL_TOOLS = 492).
package cua

import (
	"context"
	"errors"
	"image"
	"time"
)

// Error codes matching upstream 1.30.5 GeminiConnector.exe.
const (
	ErrCodeInvalidParams       = "INVALID_PARAMS"
	ErrCodeSecurityBlocked     = "SECURITY_BLOCKED"
	ErrCodeUnsupportedPlatform = "UNSUPPORTED_PLATFORM"
	ErrCodeUserStopped         = "USER_STOPPED"
	ErrCodeClientTimeout       = "CLIENT_TIMEOUT"
	ErrCodeUnknownOperation    = "UNKNOWN_OPERATION"
	ErrCodeStaleState          = "STALE_STATE"
	ErrCodeAppNotRunning       = "APP_NOT_RUNNING"
	ErrCodeOther               = "OTHER"
	ErrCodeExecutionFailed     = ErrCodeOther
)

// ErrWindowInfoUnavailable indicates the active display backend or compositor
// does not expose window metadata for the active window or screen coordinates.
var ErrWindowInfoUnavailable = errors.New("cua: window metadata unavailable")

// PolicyError represents a structured CUA safety or validation refusal.
type PolicyError struct {
	Code    string
	Message string
}

func (e *PolicyError) Error() string {
	if e == nil {
		return ""
	}
	return e.Message
}

// MouseButton identifies a pointer button.
type MouseButton string

const (
	ButtonLeft   MouseButton = "left"
	ButtonRight  MouseButton = "right"
	ButtonMiddle MouseButton = "middle"
)

// ScrollDirection identifies a scroll axis direction.
type ScrollDirection string

const (
	ScrollUp    ScrollDirection = "up"
	ScrollDown  ScrollDirection = "down"
	ScrollLeft  ScrollDirection = "left"
	ScrollRight ScrollDirection = "right"
)

// WindowInfo describes a desktop window for target safety checks and result reporting.
type WindowInfo struct {
	ID           uint64
	NativeRef    string
	AppName      string
	ExePath      string
	Class        string
	Title        string
	PID          int
	ProcessStart int64 // creation timestamp; never sent to the model
	Rect         image.Rectangle
	IsDock       bool
}

type boundsProvider interface {
	ScreenBounds(ctx context.Context) (image.Rectangle, error)
}

type areaCaptureBackend interface {
	CaptureArea(ctx context.Context, rect image.Rectangle) (*image.RGBA, error)
}

type pointerButtonBackend interface {
	MouseButton(ctx context.Context, normX, normY int, btn MouseButton, down bool) error
}

type focusPasswordProvider interface {
	IsFocusedPassword(ctx context.Context) (bool, error)
}

// A11yNode represents a single accessibility tree node collected for read_screen / read_som.
type A11yNode struct {
	Depth     int
	Role      string
	Name      string
	Value     string
	Rect      image.Rectangle
	Offscreen bool
	Password  bool
	Enabled   bool
}

type a11yBackend interface {
	WalkWindowA11y(ctx context.Context, win WindowInfo) ([]A11yNode, error)
	IsPasswordAt(ctx context.Context, px, py int) (bool, error)
}

// CaptureData holds a raw RGBA desktop screenshot and its logical coordinate bounds.
type CaptureData struct {
	Image       *image.RGBA
	Bounds      image.Rectangle
	ActiveTitle string
	ActiveApp   string
}

// EncodedScreenshot holds a downscaled JPEG screenshot ready for proto.RobinImage.
type EncodedScreenshot struct {
	JPEG   []byte
	Width  int
	Height int
}

// BackendConfig is retained for compatibility with upstream callers.
type BackendConfig struct {
	StateDir  string
	ParentPID int
	Display   string
}

// Backend abstracts OS display capture, window introspection, input injection, and app launch.
type Backend interface {
	Name() string
	Capture(ctx context.Context) (CaptureData, error)
	ActiveWindow(ctx context.Context) (WindowInfo, error)
	WindowAt(ctx context.Context, px, py int) (WindowInfo, error)
	CheckScreenLocked(ctx context.Context) (bool, error)
	Click(ctx context.Context, normX, normY int, btn MouseButton, repeats int) error
	Move(ctx context.Context, normX, normY int) error
	Drag(ctx context.Context, startX, startY, endX, endY int) error
	Scroll(ctx context.Context, normX, normY int, dir ScrollDirection, clicks int) error
	TypeText(ctx context.Context, text string) error
	KeyEvent(ctx context.Context, key KeySpec, down bool, up bool) error
	Hotkey(ctx context.Context, keys []KeySpec) error
	LaunchApp(ctx context.Context, appName string) (WindowInfo, error)
	UserIdle(ctx context.Context) (time.Duration, error)
	SelfPIDs() map[int]bool
	Close() error
}

// LaunchOptions controls safe desktop application launching.
type LaunchOptions struct {
	AppName string
}
