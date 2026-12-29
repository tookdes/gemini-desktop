package cua

import (
	"bytes"
	"fmt"
	"image"
	"image/jpeg"
)

const (
	// DefaultMaxScreenshotWidth matches upstream 1.28.7 encodeScreenCapture (0x400 = 1024).
	DefaultMaxScreenshotWidth = 1024
	// DefaultScreenshotJPEGQuality matches upstream 1.28.7 encodeScreenCapture (0x48 = 72).
	DefaultScreenshotJPEGQuality = 72
)

// DownscaleRGBA proportionally downscales src so its width does not exceed maxWidth.
// If maxWidth <= 0 or src is already narrow enough, src is returned unchanged.
func DownscaleRGBA(src *image.RGBA, maxWidth int) *image.RGBA {
	if src == nil {
		return nil
	}
	b := src.Bounds()
	srcW := b.Dx()
	srcH := b.Dy()
	if maxWidth <= 0 || srcW <= 0 || srcH <= 0 || srcW <= maxWidth {
		return src
	}
	dstW := maxWidth
	dstH := (srcH*dstW + srcW/2) / srcW
	if dstH < 1 {
		dstH = 1
	}
	dst := image.NewRGBA(image.Rect(0, 0, dstW, dstH))
	scaleX := float64(srcW) / float64(dstW)
	scaleY := float64(srcH) / float64(dstH)

	for dy := range dstH {
		sy0 := float64(dy) * scaleY
		sy1 := float64(dy+1) * scaleY
		yStart := int(sy0)
		yEnd := int(sy1)
		if yEnd >= srcH {
			yEnd = srcH - 1
		}
		if yEnd < yStart {
			yEnd = yStart
		}
		dstRow := dst.Pix[dy*dst.Stride:]
		for dx := range dstW {
			sx0 := float64(dx) * scaleX
			sx1 := float64(dx+1) * scaleX
			xStart := int(sx0)
			xEnd := int(sx1)
			if xEnd >= srcW {
				xEnd = srcW - 1
			}
			if xEnd < xStart {
				xEnd = xStart
			}

			var rSum, gSum, bSum, aSum, wSum float64
			for sy := yStart; sy <= yEnd; sy++ {
				wy := 1.0
				if float64(sy) < sy0 {
					wy -= sy0 - float64(sy)
				}
				if float64(sy+1) > sy1 {
					wy -= float64(sy+1) - sy1
				}
				if wy <= 0 {
					continue
				}
				srcRow := src.Pix[(sy)*src.Stride:]
				for sx := xStart; sx <= xEnd; sx++ {
					wx := 1.0
					if float64(sx) < sx0 {
						wx -= sx0 - float64(sx)
					}
					if float64(sx+1) > sx1 {
						wx -= float64(sx+1) - sx1
					}
					if wx <= 0 {
						continue
					}
					w := wx * wy
					si := sx * 4
					rSum += float64(srcRow[si]) * w
					gSum += float64(srcRow[si+1]) * w
					bSum += float64(srcRow[si+2]) * w
					aSum += float64(srcRow[si+3]) * w
					wSum += w
				}
			}
			di := dx * 4
			if wSum > 0 {
				dstRow[di] = clampU8(rSum / wSum)
				dstRow[di+1] = clampU8(gSum / wSum)
				dstRow[di+2] = clampU8(bSum / wSum)
				dstRow[di+3] = clampU8(aSum / wSum)
			} else {
				si := yStart*src.Stride + xStart*4
				dstRow[di] = src.Pix[si]
				dstRow[di+1] = src.Pix[si+1]
				dstRow[di+2] = src.Pix[si+2]
				dstRow[di+3] = src.Pix[si+3]
			}
		}
	}
	return dst
}

func clampU8(v float64) uint8 {
	if v <= 0 {
		return 0
	}
	if v >= 255 {
		return 255
	}
	return uint8(v + 0.5)
}

// EncodeScreenCapture downscales src (default maxWidth=1024) and encodes it as JPEG (quality=72).
func EncodeScreenCapture(src *image.RGBA, maxWidth int) (EncodedScreenshot, error) {
	if src == nil {
		return EncodedScreenshot{}, fmt.Errorf("empty screenshot image")
	}
	b := src.Bounds()
	if b.Dx() <= 0 || b.Dy() <= 0 {
		return EncodedScreenshot{}, fmt.Errorf("invalid screenshot bounds %dx%d", b.Dx(), b.Dy())
	}
	if maxWidth <= 0 {
		maxWidth = DefaultMaxScreenshotWidth
	}
	scaled := DownscaleRGBA(src, maxWidth)
	sb := scaled.Bounds()
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, scaled, &jpeg.Options{Quality: DefaultScreenshotJPEGQuality}); err != nil {
		return EncodedScreenshot{}, fmt.Errorf("encoding screenshot jpeg: %w", err)
	}
	return EncodedScreenshot{
		JPEG:   buf.Bytes(),
		Width:  sb.Dx(),
		Height: sb.Dy(),
	}, nil
}
