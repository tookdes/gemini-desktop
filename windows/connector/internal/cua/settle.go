package cua

import (
	"bytes"
	"context"
	"image"
	"maps"
	"time"
)

const (
	// Upstream 1.30.5 settle.go constants.
	typeSettleMaxDuration   = 2 * time.Second
	typeSettleCtxHeadroom   = 1 * time.Second
	typeSettlePollInterval  = 10 * time.Millisecond
	typeSettleConfirmQuiet  = 60 * time.Millisecond
	typeSettleMinDiffSpanPx = 4
)

type typeSettle struct {
	rect       image.Rectangle
	last       *image.RGBA
	lastChange time.Time
	deadline   time.Time
}

func (d *Dispatcher) captureTypeArea(ctx context.Context, rect image.Rectangle) *typeSettle {
	if rect.Empty() {
		return nil
	}
	img, err := d.captureArea(ctx, rect)
	if err != nil || img == nil {
		return nil
	}
	return &typeSettle{
		rect: rect,
		last: img,
	}
}

func (d *Dispatcher) captureArea(ctx context.Context, rect image.Rectangle) (*image.RGBA, error) {
	if ab, ok := d.backend.(areaCaptureBackend); ok {
		return ab.CaptureArea(ctx, rect)
	}
	capData, err := d.backend.Capture(ctx)
	if err != nil || capData.Image == nil {
		return nil, err
	}
	return cropRGBARect(capData.Image, capData.Bounds, rect), nil
}

func cropRGBARect(img *image.RGBA, screenBounds, target image.Rectangle) *image.RGBA {
	if img == nil {
		return nil
	}
	ib := img.Bounds()
	if screenBounds.Empty() {
		screenBounds = ib
	}
	clipped := target.Intersect(screenBounds)
	if clipped.Empty() {
		return nil
	}
	rel := image.Rect(
		clipped.Min.X-screenBounds.Min.X+ib.Min.X,
		clipped.Min.Y-screenBounds.Min.Y+ib.Min.Y,
		clipped.Max.X-screenBounds.Min.X+ib.Min.X,
		clipped.Max.Y-screenBounds.Min.Y+ib.Min.Y,
	).Intersect(ib)
	if rel.Empty() {
		return nil
	}
	out := image.NewRGBA(image.Rect(0, 0, rel.Dx(), rel.Dy()))
	rowBytes := rel.Dx() * 4
	for y := range rel.Dy() {
		srcOff := (rel.Min.Y+y-ib.Min.Y)*img.Stride + (rel.Min.X-ib.Min.X)*4
		dstOff := y * out.Stride
		copy(out.Pix[dstOff:dstOff+rowBytes], img.Pix[srcOff:srcOff+rowBytes])
	}
	return out
}

// visiblyDiffers matches upstream 1.30.5 settle.go: ignores narrow blinking caret changes (<= 4px wide).
func visiblyDiffers(a, b *image.RGBA) bool {
	if a == nil || b == nil {
		return a != b
	}
	ab := a.Bounds()
	bb := b.Bounds()
	w, h := ab.Dx(), ab.Dy()
	if w != bb.Dx() || h != bb.Dy() {
		return true
	}
	if w == 0 || h == 0 {
		return false
	}
	minX := w
	maxX := -1
	rowBytes := w * 4
	for y := range h {
		rowA := a.Pix[y*a.Stride : y*a.Stride+rowBytes]
		rowB := b.Pix[y*b.Stride : y*b.Stride+rowBytes]
		if bytes.Equal(rowA, rowB) {
			continue
		}
		for x := range w {
			off := x * 4
			if rowA[off] != rowB[off] || rowA[off+1] != rowB[off+1] || rowA[off+2] != rowB[off+2] || rowA[off+3] != rowB[off+3] {
				if x < minX {
					minX = x
				}
				if x > maxX {
					maxX = x
				}
			}
		}
		if maxX-minX+1 > typeSettleMinDiffSpanPx {
			return true
		}
	}
	return maxX >= minX && (maxX-minX+1) > typeSettleMinDiffSpanPx
}

func (d *Dispatcher) computeTypeSettleDeadline(ctx context.Context, now time.Time) time.Time {
	maxDur := d.typeSettleMax
	if maxDur <= 0 {
		maxDur = typeSettleMaxDuration
	}
	deadline := now.Add(maxDur)
	if ctx != nil {
		if ctxDeadline, ok := ctx.Deadline(); ok {
			headroom := d.typeSettleHeadroom
			if headroom <= 0 {
				headroom = typeSettleCtxHeadroom
			}
			tight := ctxDeadline.Add(-headroom)
			if tight.Before(deadline) {
				deadline = tight
			}
		}
	}
	return deadline
}

func (d *Dispatcher) typeSettlePoll() time.Duration {
	if d.typeSettlePollInterval > 0 {
		return d.typeSettlePollInterval
	}
	return typeSettlePollInterval
}

func (d *Dispatcher) typeSettleConfirm() time.Duration {
	if d.typeSettleConfirmQuiet > 0 {
		return d.typeSettleConfirmQuiet
	}
	return typeSettleConfirmQuiet
}

func (d *Dispatcher) waitForTypedText(ctx context.Context, settle *typeSettle) error {
	poll := d.typeSettlePoll()
	for time.Now().Before(settle.deadline) {
		if err := ctxError(ctx); err != nil {
			return err
		}
		if err := d.checkPreconditions(ctx); err != nil {
			return err
		}
		img, err := d.captureArea(ctx, settle.rect)
		if err != nil || img == nil {
			return nil
		}
		if visiblyDiffers(settle.last, img) {
			settle.last = img
			settle.lastChange = time.Now()
		} else if !settle.lastChange.IsZero() {
			return nil
		}
		remaining := time.Until(settle.deadline)
		if remaining <= 0 {
			return nil
		}
		wait := min(poll, remaining)
		if err := sleepContext(ctx, wait); err != nil {
			return err
		}
	}
	return nil
}

func (d *Dispatcher) changedSince(ctx context.Context, settle *typeSettle) (bool, error) {
	if settle.lastChange.IsZero() {
		return false, nil
	}
	now := time.Now()
	if !now.Before(settle.deadline) {
		return false, nil
	}
	confirmUntil := settle.lastChange.Add(d.typeSettleConfirm())
	if settle.deadline.Before(confirmUntil) {
		confirmUntil = settle.deadline
	}
	if wait := time.Until(confirmUntil); wait > 0 {
		if err := sleepContext(ctx, wait); err != nil {
			return false, err
		}
	}
	if err := ctxError(ctx); err != nil {
		return false, err
	}
	if err := d.checkPreconditions(ctx); err != nil {
		return false, err
	}
	img, err := d.captureArea(ctx, settle.rect)
	if err != nil || img == nil {
		return false, nil
	}
	if visiblyDiffers(settle.last, img) {
		settle.last = img
		settle.lastChange = time.Now()
		return true, nil
	}
	return false, nil
}

func (d *Dispatcher) captureSettledResult(ctx context.Context, action string, fields map[string]any, settle *typeSettle) map[string]any {
	if settle == nil {
		return d.captureResult(ctx, action, fields)
	}
	settle.deadline = d.computeTypeSettleDeadline(ctx, time.Now())
	if err := d.waitForTypedText(ctx, settle); err != nil {
		d.releaseHeldKeysLocked(context.Background())
		return errResult(action, err)
	}
	for {
		if err := ctxError(ctx); err != nil {
			d.releaseHeldKeysLocked(context.Background())
			return errResult(action, err)
		}
		if err := d.checkPreconditions(ctx); err != nil {
			d.releaseHeldKeysLocked(context.Background())
			return errResult(action, err)
		}
		res := d.captureResult(ctx, action, maps.Clone(fields))
		if res["success"] != "true" {
			return res
		}
		changed, err := d.changedSince(ctx, settle)
		if err != nil {
			d.releaseHeldKeysLocked(context.Background())
			return errResult(action, err)
		}
		if !changed {
			return res
		}
	}
}
