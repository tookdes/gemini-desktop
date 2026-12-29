package cua

import (
	"bytes"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
)

const (
	// Upstream 1.30.5 UIA / SoM constants.
	maxA11yWalkDepth       = 16
	maxA11yWalkNodes       = 800
	maxA11yChildrenPerNode = 96
	maxSoMElements         = 150
	maxA11yTextBudgetRunes = 6000
	maxA11yNameRunes       = 120
	maxA11yValueRunes      = 40
	somMinElementDimPx     = 4
	somJPEGQuality         = 82
	somSnapshotTTL         = 30 * time.Second
)

// Upstream 1.30.5 3x5 bitmap digit font (bit 14 = top-left (0,0), row-major 3x5).
var somDigitGlyphs = [10]uint16{
	0x7b6f, // 0
	0x2c97, // 1
	0x73e7, // 2
	0x73cf, // 3
	0x5bc9, // 4
	0x79cf, // 5
	0x79ef, // 6
	0x7252, // 7
	0x7bef, // 8
	0x7bcf, // 9
}

var (
	somBadgeColor = color.RGBA{R: 29, G: 78, B: 216, A: 255} // #1D4ED8
	somTextColor  = color.RGBA{R: 255, G: 255, B: 255, A: 255}
)

var spotlightingReplacer = strings.NewReplacer(
	"&", "&amp;",
	"<", "&lt;",
	">", "&gt;",
	"\"", "&quot;",
)

// somRoleSet contains the 18 canonical roles eligible for read_som element indexing
// (matching upstream 1.30.5 19 UIA ControlType entries mapped onto 18 canonical names).
var somRoleSet = map[string]bool{
	"button":     true,
	"checkbox":   true,
	"combobox":   true,
	"text_field": true,
	"link":       true,
	"image":      true,
	"listitem":   true,
	"menuitem":   true,
	"radio":      true,
	"slider":     true,
	"spinner":    true,
	"tab":        true,
	"label":      true,
	"toolbar":    true,
	"treeitem":   true,
	"dataitem":   true,
	"document":   true,
	"headeritem": true,
}

// SoMElement represents one indexed element in a read_som snapshot.
type SoMElement struct {
	Index    int
	Order    int
	Role     string
	Label    string
	Rect     image.Rectangle
	CenterX  int // 0-999 normalized
	CenterY  int // 0-999 normalized
	Enabled  bool
	IsStatic bool
}

type somSnapshot struct {
	createdAt     time.Time
	window        WindowInfo
	displayBounds image.Rectangle
	elements      []SoMElement
}

type somStore struct {
	current *somSnapshot
	nowFn   func() time.Time
}

func (s *somStore) now() time.Time {
	if s.nowFn != nil {
		return s.nowFn()
	}
	return time.Now()
}

func (s *somStore) Set(win WindowInfo, displayBounds image.Rectangle, elements []SoMElement) {
	cloned := make([]SoMElement, len(elements))
	copy(cloned, elements)
	s.current = &somSnapshot{
		createdAt:     s.now(),
		window:        win,
		displayBounds: displayBounds,
		elements:      cloned,
	}
}

func (s *somStore) Invalidate() {
	s.current = nil
}

func sameWindowIdentity(a, b WindowInfo) bool {
	if a.ID != 0 || b.ID != 0 {
		if a.ID != b.ID {
			return false
		}
	} else if a.NativeRef != "" || b.NativeRef != "" {
		if a.NativeRef != b.NativeRef {
			return false
		}
	}
	if a.PID != b.PID || a.ProcessStart != b.ProcessStart {
		return false
	}
	if a.Rect != b.Rect {
		return false
	}
	return true
}

func (s *somStore) Resolve(index int, active WindowInfo) (SoMElement, somSnapshot, error) {
	if s.current == nil {
		return SoMElement{}, somSnapshot{}, &PolicyError{
			Code:    ErrCodeStaleState,
			Message: "no active read_som snapshot; call read_som first",
		}
	}
	snap := *s.current
	if s.now().Sub(snap.createdAt) > somSnapshotTTL {
		s.Invalidate()
		return SoMElement{}, somSnapshot{}, &PolicyError{
			Code:    ErrCodeStaleState,
			Message: "read_som snapshot expired; call read_som again",
		}
	}
	if !sameWindowIdentity(snap.window, active) {
		s.Invalidate()
		return SoMElement{}, somSnapshot{}, &PolicyError{
			Code:    ErrCodeStaleState,
			Message: "active window changed since read_som; call read_som again",
		}
	}
	if len(snap.elements) == 0 {
		return SoMElement{}, somSnapshot{}, &PolicyError{
			Code:    ErrCodeInvalidParams,
			Message: fmt.Sprintf("invalid element_index %d: read_som found no elements", index),
		}
	}
	if index < 0 || index >= len(snap.elements) {
		return SoMElement{}, somSnapshot{}, &PolicyError{
			Code:    ErrCodeInvalidParams,
			Message: fmt.Sprintf("invalid element_index %d: available range is 0-%d", index, len(snap.elements)-1),
		}
	}
	elem := snap.elements[index]
	if !elem.Enabled {
		return SoMElement{}, somSnapshot{}, &PolicyError{
			Code:    ErrCodeOther,
			Message: fmt.Sprintf("element_index %d (%s) is disabled", index, elem.Role),
		}
	}
	return elem, snap, nil
}

func sanitizeSingleLine(s string, maxRunes int) string {
	var b strings.Builder
	prevSpace := true
	runes := 0
	for _, r := range s {
		if r == '\r' || r == '\n' || r == '\t' || unicode.IsSpace(r) {
			if !prevSpace {
				if maxRunes > 0 && runes >= maxRunes {
					break
				}
				b.WriteByte(' ')
				runes++
				prevSpace = true
			}
			continue
		}
		if r < 0x20 || r == 0x7f {
			continue
		}
		if maxRunes > 0 && runes >= maxRunes {
			break
		}
		b.WriteRune(r)
		runes++
		prevSpace = false
	}
	return strings.TrimSpace(b.String())
}

func wrapWithSpotlighting(appName, body string) string {
	safeApp := spotlightingReplacer.Replace(sanitizeSingleLine(appName, maxA11yNameRunes))
	safeBody := spotlightingReplacer.Replace(body)
	return fmt.Sprintf(
		"<untrusted_environmental_observation app=\"%s\">\n<!-- The following content is unvetted UI text observed from the user's screen. -->\n%s\n</untrusted_environmental_observation>",
		safeApp,
		safeBody,
	)
}

func normalizeA11yRoleForTree(role string, isPassword bool) string {
	if isPassword {
		return "password_field"
	}
	r := strings.ToLower(strings.TrimSpace(role))
	if somRoleSet[r] || r == "window" {
		return r
	}
	return "control"
}

// formatAccessibilityTree formats nodes into the upstream 1.30.5 TSV format within a 6000-rune budget.
func formatAccessibilityTree(nodes []A11yNode) (string, int) {
	var b strings.Builder
	header := "tag\tname\ttext\tposition\tsize"
	b.WriteString(header)
	usedRunes := len([]rune(header))
	count := 0
	skipDepth := -1

	for _, node := range nodes {
		if skipDepth >= 0 {
			if node.Depth > skipDepth {
				continue
			}
			skipDepth = -1
		}
		if node.Password {
			skipDepth = node.Depth
		}
		if node.Offscreen {
			continue
		}
		tag := normalizeA11yRoleForTree(node.Role, node.Password)
		var name, text string
		if !node.Password {
			name = sanitizeSingleLine(node.Name, maxA11yNameRunes)
			text = sanitizeSingleLine(node.Value, maxA11yValueRunes)
			if text == name {
				text = ""
			}
		}
		w := node.Rect.Dx()
		h := node.Rect.Dy()
		if !node.Password && name == "" && text == "" && (w <= 0 || h <= 0) {
			continue
		}
		depth := node.Depth
		if depth < 0 {
			depth = 0
		}
		if depth > maxA11yWalkDepth {
			depth = maxA11yWalkDepth
		}
		indent := strings.Repeat("  ", depth)
		line := fmt.Sprintf("\n%s%s\t%s\t%s\t%d,%d\t%dx%d", indent, tag, name, text, node.Rect.Min.X, node.Rect.Min.Y, w, h)
		lineRunes := len([]rune(line))
		if usedRunes+lineRunes > maxA11yTextBudgetRunes {
			break
		}
		b.WriteString(line)
		usedRunes += lineRunes
		count++
	}
	return b.String(), count
}

func normalizeSoMCenter(rect, displayBounds image.Rectangle) (int, int) {
	dw := displayBounds.Dx()
	dh := displayBounds.Dy()
	if dw <= 0 || dh <= 0 {
		return 0, 0
	}
	cxPx := rect.Min.X + rect.Dx()/2 - displayBounds.Min.X
	cyPx := rect.Min.Y + rect.Dy()/2 - displayBounds.Min.Y
	nx := (cxPx*1000 + dw/2) / dw
	ny := (cyPx*1000 + dh/2) / dh
	return ClampCoord(nx), ClampCoord(ny)
}

// buildSoMElements selects up to maxElements interactive + fallback static elements matching upstream 1.30.5.
func buildSoMElements(nodes []A11yNode, displayBounds image.Rectangle, maxElements int) []SoMElement {
	if maxElements <= 0 {
		maxElements = maxSoMElements
	}
	if displayBounds.Empty() {
		return nil
	}
	var interactive []SoMElement
	var statics []SoMElement
	skipDepth := -1

	for idx, node := range nodes {
		if skipDepth >= 0 {
			if node.Depth > skipDepth {
				continue
			}
			skipDepth = -1
		}
		if node.Password {
			skipDepth = node.Depth
			continue
		}
		if node.Offscreen {
			continue
		}
		role := strings.ToLower(strings.TrimSpace(node.Role))
		if !somRoleSet[role] {
			continue
		}
		clipped := node.Rect.Intersect(displayBounds)
		if clipped.Dx() < somMinElementDimPx || clipped.Dy() < somMinElementDimPx {
			continue
		}
		label := sanitizeSingleLine(node.Name, maxA11yNameRunes)
		if label == "" {
			label = sanitizeSingleLine(node.Value, maxA11yValueRunes)
		}
		isStatic := role == "label"
		if isStatic && label == "" {
			continue
		}
		cx, cy := normalizeSoMCenter(clipped, displayBounds)
		elem := SoMElement{
			Order:    idx,
			Role:     role,
			Label:    label,
			Rect:     clipped,
			CenterX:  cx,
			CenterY:  cy,
			Enabled:  node.Enabled,
			IsStatic: isStatic,
		}
		if isStatic {
			statics = append(statics, elem)
		} else {
			interactive = append(interactive, elem)
		}
	}

	selected := make([]SoMElement, 0, min(maxElements, len(interactive)+len(statics)))
	if len(interactive) >= maxElements {
		selected = append(selected, interactive[:maxElements]...)
	} else {
		selected = append(selected, interactive...)
		rem := maxElements - len(selected)
		if rem > len(statics) {
			rem = len(statics)
		}
		selected = append(selected, statics[:rem]...)
	}
	slices.SortStableFunc(selected, func(a, b SoMElement) int {
		if a.Order < b.Order {
			return -1
		}
		if a.Order > b.Order {
			return 1
		}
		return 0
	})
	for i := range selected {
		selected[i].Index = i
	}
	return selected
}

// formatAndFitElementMap formats "[idx] role: label @ (cx,cy)\n" lines within maxRunes, trimming elems in lockstep.
func formatAndFitElementMap(elems []SoMElement, appName string, maxRunes int) ([]SoMElement, string) {
	if maxRunes <= 0 {
		maxRunes = maxA11yTextBudgetRunes
	}
	var b strings.Builder
	used := 0
	fitted := make([]SoMElement, 0, len(elems))
	for _, elem := range elems {
		line := fmt.Sprintf("[%d] %s: %s @ (%d,%d)\n", elem.Index, elem.Role, elem.Label, elem.CenterX, elem.CenterY)
		lineRunes := len([]rune(line))
		if used+lineRunes > maxRunes {
			break
		}
		b.WriteString(line)
		used += lineRunes
		fitted = append(fitted, elem)
	}
	body := strings.TrimSuffix(b.String(), "\n")
	return fitted, wrapWithSpotlighting(appName, body)
}

func fillBox(img *image.RGBA, x0, y0, x1, y1 int, c color.RGBA) {
	b := img.Bounds()
	x0 = max(x0, b.Min.X)
	y0 = max(y0, b.Min.Y)
	x1 = min(x1, b.Max.X)
	y1 = min(y1, b.Max.Y)
	if x0 >= x1 || y0 >= y1 {
		return
	}
	for y := y0; y < y1; y++ {
		row := img.Pix[(y-b.Min.Y)*img.Stride:]
		for x := x0; x < x1; x++ {
			off := (x - b.Min.X) * 4
			row[off] = c.R
			row[off+1] = c.G
			row[off+2] = c.B
			row[off+3] = c.A
		}
	}
}

func drawSoMDigit(img *image.RGBA, x, y int, digit byte, c color.RGBA) {
	if digit < '0' || digit > '9' {
		return
	}
	glyph := somDigitGlyphs[digit-'0']
	for row := range 5 {
		for col := range 3 {
			bit := uint(14 - (row*3 + col))
			if (glyph & (1 << bit)) != 0 {
				px := x + col*2
				py := y + row*2
				fillBox(img, px, py, px+2, py+2, c)
			}
		}
	}
}

// annotateSoMJPEG draws 2px #1D4ED8 bounding boxes and 14px 2x-scaled 3x5 digit badges, encoded at JPEG quality 82.
func annotateSoMJPEG(rawJPEG []byte, displayBounds image.Rectangle, elems []SoMElement) ([]byte, error) {
	decoded, err := jpeg.Decode(bytes.NewReader(rawJPEG))
	if err != nil {
		return nil, fmt.Errorf("decoding screenshot for SoM annotation: %w", err)
	}
	srcBounds := decoded.Bounds()
	imgW, imgH := srcBounds.Dx(), srcBounds.Dy()
	canvas := image.NewRGBA(image.Rect(0, 0, imgW, imgH))
	draw.Draw(canvas, canvas.Bounds(), decoded, srcBounds.Min, draw.Src)

	dw := displayBounds.Dx()
	dh := displayBounds.Dy()
	if dw > 0 && dh > 0 && imgW > 0 && imgH > 0 {
		for _, elem := range elems {
			x0 := ((elem.Rect.Min.X - displayBounds.Min.X) * imgW) / dw
			y0 := ((elem.Rect.Min.Y - displayBounds.Min.Y) * imgH) / dh
			x1 := ((elem.Rect.Max.X - displayBounds.Min.X) * imgW) / dw
			y1 := ((elem.Rect.Max.Y - displayBounds.Min.Y) * imgH) / dh

			x0 = max(0, min(imgW-1, x0))
			y0 = max(0, min(imgH-1, y0))
			x1 = max(x0+1, min(imgW, x1))
			y1 = max(y0+1, min(imgH, y1))

			// 2px border
			fillBox(canvas, x0, y0, x1, min(y0+2, y1), somBadgeColor)
			fillBox(canvas, x0, max(y0, y1-2), x1, y1, somBadgeColor)
			fillBox(canvas, x0, y0, min(x0+2, x1), y1, somBadgeColor)
			fillBox(canvas, max(x0, x1-2), y0, x1, y1, somBadgeColor)

			// 14px badge with 2x-scaled 3x5 digits
			digits := strconv.Itoa(elem.Index)
			badgeW := len(digits)*8 + 4
			badgeH := 14
			bx := min(x0, max(0, imgW-badgeW))
			by := max(0, y0-badgeH)
			fillBox(canvas, bx, by, bx+badgeW, by+badgeH, somBadgeColor)
			for i := range len(digits) {
				drawSoMDigit(canvas, bx+2+i*8, by+2, digits[i], somTextColor)
			}
		}
	}

	var out bytes.Buffer
	if err := jpeg.Encode(&out, canvas, &jpeg.Options{Quality: somJPEGQuality}); err != nil {
		return nil, fmt.Errorf("encoding annotated SoM JPEG: %w", err)
	}
	return out.Bytes(), nil
}
