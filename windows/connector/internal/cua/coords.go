package cua

import "image"

// NormMax is the inclusive maximum normalized coordinate value (0..999).
const NormMax = 999

// ClampCoord clamps a normalized coordinate into [0, 999].
func ClampCoord(v int) int {
	if v < 0 {
		return 0
	}
	if v > NormMax {
		return NormMax
	}
	return v
}

// Denormalize converts a normalized (0..999) coordinate inside rect into pixel coordinates,
// matching upstream GeminiConnector.exe normToVirtualAbs arithmetic:
// rect.Min + min(dim-1, (clamp(v,0,999)*dim + 500)/1000).
func Denormalize(normX, normY int, rect image.Rectangle) (int, int) {
	w := rect.Dx()
	h := rect.Dy()
	if w <= 0 || h <= 0 {
		return rect.Min.X, rect.Min.Y
	}
	cx := ClampCoord(normX)
	cy := ClampCoord(normY)
	px := (cx*w + 500) / 1000
	if px >= w {
		px = w - 1
	}
	py := (cy*h + 500) / 1000
	if py >= h {
		py = h - 1
	}
	return rect.Min.X + px, rect.Min.Y + py
}
