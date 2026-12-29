package cua

import (
	"context"
	"errors"
	"image"
	"image/draw"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	winGDI          = windows.NewLazySystemDLL("gdi32.dll")
	winPrint        = winUser.NewProc("PrintWindow")
	winMinimized    = winUser.NewProc("IsIconic")
	winVisible      = winUser.NewProc("IsWindowVisible")
	winCreateDC     = winGDI.NewProc("CreateCompatibleDC")
	winDeleteDC     = winGDI.NewProc("DeleteDC")
	winCreateDIB    = winGDI.NewProc("CreateDIBSection")
	winDeleteObject = winGDI.NewProc("DeleteObject")
	winSelect       = winGDI.NewProc("SelectObject")
	winFlush        = winGDI.NewProc("GdiFlush")
	winPrintSlot    = make(chan struct{}, 1)
)

func (b *windowsBackend) Capture(ctx context.Context) (CaptureData, error) {
	return b.winCapture(ctx, nil)
}

func (b *windowsBackend) CaptureArea(ctx context.Context, rect image.Rectangle) (*image.RGBA, error) {
	data, err := b.winCapture(ctx, &rect)
	return data.Image, err
}

// PrintWindow is synchronous and can hang inside the target. The worker
// owns every GDI resource until the call actually returns. Bound outstanding
// workers across sessions; never fall back to reading the composited desktop.
func (b *windowsBackend) winCapture(ctx context.Context, area *image.Rectangle) (CaptureData, error) {
	return winBoundedPrint(ctx, func(ctx context.Context) (CaptureData, error) { return b.printForeground(ctx, area) })
}

func winBoundedPrint(ctx context.Context, printFn func(context.Context) (CaptureData, error)) (CaptureData, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return CaptureData{}, err
	}
	select {
	case winPrintSlot <- struct{}{}:
	default:
		return CaptureData{}, winBlocked("window capture busy")
	}
	type result struct {
		data CaptureData
		err  error
	}
	done := make(chan result, 1)
	go func() {
		data, err := printFn(ctx)
		<-winPrintSlot
		done <- result{data, err}
	}()
	select {
	case <-ctx.Done():
		return CaptureData{}, ctx.Err()
	case res := <-done:
		if err := ctx.Err(); err != nil {
			return CaptureData{}, err
		}
		return res.data, res.err
	}
}

func winCaptureSize(r image.Rectangle) bool {
	return !r.Empty() && r.Dx() > 0 && r.Dy() > 0 && r.Dx() <= 65536 && r.Dy() <= 65536 && int64(r.Dx())*int64(r.Dy()) <= 32<<20
}

func (b *windowsBackend) printForeground(ctx context.Context, area *image.Rectangle) (CaptureData, error) {
	leave, err := winEnter(ctx)
	if err != nil {
		return CaptureData{}, err
	}
	defer leave()
	r, err := winBounds()
	if err != nil {
		return CaptureData{}, err
	}
	if area != nil {
		r = r.Intersect(*area)
	}
	w, err := b.ActiveWindow(ctx)
	if err != nil {
		return CaptureData{}, err
	}
	if !winCaptureSize(r) || !winCaptureSize(w.Rect) || !r.Overlaps(w.Rect) {
		return CaptureData{}, winBlocked("invalid capture geometry")
	}
	hwnd := uintptr(w.ID)
	minimized, _, _ := winMinimized.Call(hwnd)
	visible, _, _ := winVisible.Call(hwnd)
	if minimized != 0 || visible == 0 {
		return CaptureData{}, winBlocked("window is not visible")
	}
	img, err := winPrintPixels(ctx, hwnd, w.Rect, r)
	if err != nil {
		return CaptureData{}, err
	}
	after, err := b.ActiveWindow(ctx)
	if err != nil || after != w {
		return CaptureData{}, winBlocked("window changed during capture")
	}
	return CaptureData{Image: img, Bounds: r, ActiveTitle: w.Title, ActiveApp: w.AppName}, nil
}

func winPrintPixels(ctx context.Context, hwnd uintptr, window, bounds image.Rectangle) (*image.RGBA, error) {
	mem, _, _ := winCreateDC.Call(0)
	if mem == 0 {
		return nil, errors.New("CreateCompatibleDC failed")
	}
	defer winDeleteDC.Call(mem)
	// BITMAPINFOHEADER: top-down, one plane, 32 bits/pixel, BI_RGB.
	header := [10]int32{40, int32(window.Dx()), -int32(window.Dy()), 1 | 32<<16}
	var bits *byte
	bmp, _, _ := winCreateDIB.Call(mem, uintptr(unsafe.Pointer(&header)), 0, uintptr(unsafe.Pointer(&bits)), 0, 0)
	if bmp == 0 {
		return nil, errors.New("CreateDIBSection failed")
	}
	defer winDeleteObject.Call(bmp)
	if bits == nil {
		return nil, errors.New("invalid DIB section")
	}
	old, _, _ := winSelect.Call(mem, bmp)
	if old == 0 {
		return nil, errors.New("SelectObject failed")
	}
	defer winSelect.Call(mem, old)
	pixels := unsafe.Slice(bits, 4*window.Dx()*window.Dy())
	clear(pixels)
	if ctx.Err() != nil || !winInteractive() || uintptr(windows.GetForegroundWindow()) != hwnd {
		return nil, winBlocked("capture target changed")
	}
	ok, _, _ := winPrint.Call(hwnd, mem, 2) // PW_RENDERFULLCONTENT; only the requested HWND.
	flushed, _, _ := winFlush.Call()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if ok == 0 || flushed == 0 || !winRendered(pixels) {
		return nil, winBlocked("window did not render")
	}
	return winFrame(pixels, window, bounds), nil
}

// Some accelerated windows report success without painting into the DIB.
// Reject an untouched/black frame rather than acting on an unseen target.
func winRendered(pixels []byte) bool {
	for i := 0; i < len(pixels); i += 4 {
		if pixels[i]|pixels[i+1]|pixels[i+2] != 0 {
			return true
		}
	}
	return false
}

func winFrame(pixels []byte, window, bounds image.Rectangle) *image.RGBA {
	winOpaqueRGBA(pixels)
	src := &image.RGBA{Pix: pixels, Stride: 4 * window.Dx(), Rect: window}
	out := image.NewRGBA(image.Rectangle{Max: bounds.Size()})
	visible := window.Intersect(bounds)
	draw.Draw(out, visible.Sub(bounds.Min), src, visible.Min, draw.Src)
	return out
}

func winOpaqueRGBA(p []byte) {
	for i := 0; i < len(p); i += 4 {
		p[i], p[i+2], p[i+3] = p[i+2], p[i], 255
	}
}
