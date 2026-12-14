package tools

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/color"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"io"
	"log"
	"mime"
	"net/http"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"gemini-connector/internal/proto"
)

const (
	defaultAttachmentUploadURL    = "https://push.clients6.google.com/upload/"
	defaultAttachmentUploadPushID = "feeds/mcudyrk2a4khkz"
	attachmentUploadTenantID      = "bard-storage"

	maxAttachmentFileBytes         = 25 << 20
	maxImageDirectBytes            = 4 << 20
	maxImageDimension              = 4096
	maxInlineFallbackBytes         = 10 << 20
	maxChatAttachmentDownloadBytes = 100 << 20
	attachmentHTTPTimeout          = 60 * time.Second
	attachmentTokenWaitTimeout     = 15 * time.Second
)

// ImageReduceMeta describes whether an attached image was downscaled prior to upload.
type ImageReduceMeta struct {
	Resized        bool
	OriginalWidth  int
	OriginalHeight int
	Width          int
	Height         int
	OriginalBytes  int
	FinalBytes     int
}

// AttachmentManager handles multimodal tool attachment uploads to Scotty and
// downloading user chat attachments from ContribService URLs.
type AttachmentManager struct {
	tokens         SkillTokenProvider
	httpClient     *http.Client
	uploadURL      string
	uploadPushID   string
	tenantID       string
	logger         *log.Logger
	allowTestHosts bool
}

// NewAttachmentManager constructs an AttachmentManager backed by tokens.
func NewAttachmentManager(tokens SkillTokenProvider, logger *log.Logger) *AttachmentManager {
	if logger == nil {
		logger = log.Default()
	}
	var baseTransport *http.Transport
	if dt, ok := http.DefaultTransport.(*http.Transport); ok {
		baseTransport = dt.Clone()
	} else {
		baseTransport = &http.Transport{}
	}
	if baseTransport.Proxy == nil {
		baseTransport.Proxy = http.ProxyFromEnvironment
	}

	m := &AttachmentManager{
		tokens:       tokens,
		uploadURL:    defaultAttachmentUploadURL,
		uploadPushID: defaultAttachmentUploadPushID,
		tenantID:     attachmentUploadTenantID,
		logger:       logger,
	}
	m.httpClient = &http.Client{
		Timeout:       attachmentHTTPTimeout,
		Transport:     baseTransport,
		CheckRedirect: m.checkRedirect,
	}
	return m
}

// CloseIdleConnections drops idle pooled connections on the attachment HTTP client.
func (m *AttachmentManager) CloseIdleConnections() {
	if m == nil || m.httpClient == nil {
		return
	}
	m.httpClient.CloseIdleConnections()
}

// SetUploadURLForTest overrides the Scotty upload endpoint and enables loopback HTTP for tests.
func (m *AttachmentManager) SetUploadURLForTest(uploadURL string) {
	if m == nil {
		return
	}
	if strings.TrimSpace(uploadURL) != "" {
		m.uploadURL = uploadURL
	}
	m.allowTestHosts = true
}

func (m *AttachmentManager) checkRedirect(req *http.Request, via []*http.Request) error {
	if len(via) >= 10 {
		return errors.New("stopped after 10 redirects")
	}
	if !m.isAllowedRemoteURL(req.URL) {
		return fmt.Errorf("disallowed redirect URL scheme or host: %s", req.URL.Scheme)
	}
	if isSSOHost(req.URL.Host) {
		return http.ErrUseLastResponse
	}
	if !m.isTrustedAuthHost(req.URL.Host) {
		req.Header.Del("Authorization")
	}
	return nil
}

func (m *AttachmentManager) isAllowedRemoteURL(u *url.URL) bool {
	if u == nil || strings.TrimSpace(u.Host) == "" {
		return false
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	if scheme == "https" {
		return true
	}
	return m.allowTestHosts && scheme == "http" && isLoopbackHost(u.Host)
}

func (m *AttachmentManager) isTrustedAuthHost(hostPort string) bool {
	if m.allowTestHosts && isLoopbackHost(hostPort) {
		return true
	}
	return isTrustedGoogleHost(hostPort)
}

func (m *AttachmentManager) accessToken(ctx context.Context) (string, error) {
	if m == nil || m.tokens == nil {
		return "", errors.New("no OAuth access token provider configured")
	}
	tctx, cancel := context.WithTimeout(ctx, attachmentTokenWaitTimeout)
	defer cancel()
	tok, err := m.tokens.AccessToken(tctx)
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(tok) == "" {
		return "", errors.New("empty OAuth access token")
	}
	return strings.TrimSpace(tok), nil
}

// BuildAttachment prepares a multimodal payload (downscaling large images if
// needed) and uploads it to Scotty when an OAuth token provider is configured.
// When no token provider is present, small payloads fall back to FileRawContents.
func (m *AttachmentManager) BuildAttachment(ctx context.Context, data []byte, mimeType, fileName string, source proto.FileSource) (ToolAttachment, ImageReduceMeta, error) {
	var meta ImageReduceMeta
	if len(data) == 0 {
		return ToolAttachment{}, meta, errors.New("cannot attach empty file")
	}
	if len(data) > maxAttachmentFileBytes {
		return ToolAttachment{}, meta, fmt.Errorf("file size (%d bytes) exceeds %d byte limit", len(data), maxAttachmentFileBytes)
	}

	normMime := normalizeMimeType(mimeType)
	if normMime == "" {
		normMime = "application/octet-stream"
	}
	cleanName := strings.TrimSpace(filepath.Base(fileName))
	if cleanName == "" || cleanName == "." || cleanName == string(filepath.Separator) {
		cleanName = "attachment" + ExtensionForMIME(normMime)
	}
	if source == proto.FileSourceUnspecified {
		source = proto.FileSourceToolGenerated
	}

	finalData := data
	finalMime := normMime
	if strings.HasPrefix(normMime, "image/") {
		reduced, outMime, rmeta, rerr := reduceImageIfNeeded(data, normMime)
		if rerr != nil {
			return ToolAttachment{}, rmeta, rerr
		}
		finalData = reduced
		finalMime = outMime
		meta = rmeta
	}

	fileType := MimeToBlobFileType(finalMime)
	if m != nil && m.tokens != nil {
		blobID, err := m.UploadBytes(ctx, finalData, finalMime, cleanName)
		if err != nil {
			return ToolAttachment{}, meta, err
		}
		return ToolAttachment{
			Name:       cleanName,
			MimeType:   finalMime,
			BlobID:     blobID,
			FileType:   fileType,
			FileSource: source,
		}, meta, nil
	}

	if len(finalData) > maxInlineFallbackBytes {
		return ToolAttachment{}, meta, fmt.Errorf("file size (%d bytes) exceeds %d byte inline fallback limit", len(finalData), maxInlineFallbackBytes)
	}
	return ToolAttachment{
		Name:       cleanName,
		MimeType:   finalMime,
		FileType:   fileType,
		FileSource: source,
		RawBytes:   append([]byte(nil), finalData...),
	}, meta, nil
}

// UploadBytes uploads data to Scotty using the resumable protocol and returns the blob ID.
func (m *AttachmentManager) UploadBytes(ctx context.Context, data []byte, mimeType, fileName string) (string, error) {
	if m == nil {
		return "", errors.New("attachment manager is nil")
	}
	if len(data) == 0 {
		return "", errors.New("cannot upload empty data")
	}
	if len(data) > maxAttachmentFileBytes {
		return "", fmt.Errorf("upload size (%d bytes) exceeds %d byte limit", len(data), maxAttachmentFileBytes)
	}
	normMime := normalizeMimeType(mimeType)
	if normMime == "" {
		normMime = "application/octet-stream"
	}

	for attempt := 0; attempt < 2; attempt++ {
		tok, err := m.accessToken(ctx)
		if err != nil {
			return "", err
		}
		blobID, authFailed, err := m.performScottyUpload(ctx, tok, data, normMime, fileName)
		if authFailed {
			if attempt == 0 && m.tokens != nil {
				m.tokens.MarkInvalid()
				continue
			}
			return "", errors.New("attachment upload authentication failed")
		}
		if err != nil {
			return "", err
		}
		return blobID, nil
	}
	return "", errors.New("attachment upload failed after auth refresh")
}

func (m *AttachmentManager) performScottyUpload(ctx context.Context, tok string, data []byte, mimeType, fileName string) (blobID string, authFailed bool, err error) {
	startReq, err := http.NewRequestWithContext(ctx, http.MethodPost, m.uploadURL, nil)
	if err != nil {
		return "", false, err
	}
	startReq.Header.Set("Authorization", "Bearer "+tok)
	startReq.Header.Set("Push-ID", m.uploadPushID)
	startReq.Header.Set("X-Tenant-Id", m.tenantID)
	startReq.Header.Set("X-Goog-Upload-Protocol", "resumable")
	startReq.Header.Set("X-Goog-Upload-Command", "start")
	startReq.Header.Set("X-Goog-Upload-Content-Length", strconv.Itoa(len(data)))
	startReq.Header.Set("X-Goog-Upload-Content-Type", mimeType)
	if fileName != "" {
		startReq.Header.Set("X-Goog-Upload-File-Name", fileName)
	}

	startResp, err := m.httpClient.Do(startReq)
	if err != nil {
		return "", false, err
	}
	startBody, startReadErr := readLimitedBody(startResp.Body, 1<<20)
	_ = startResp.Body.Close()

	if startResp.StatusCode == http.StatusUnauthorized || startResp.StatusCode == http.StatusForbidden {
		return "", true, fmt.Errorf("scotty start HTTP %d", startResp.StatusCode)
	}
	if startResp.StatusCode < 200 || startResp.StatusCode >= 300 {
		return "", false, fmt.Errorf("scotty start HTTP %d", startResp.StatusCode)
	}
	if startReadErr != nil {
		return "", false, startReadErr
	}
	if strings.EqualFold(strings.TrimSpace(startResp.Header.Get("X-Goog-Upload-Status")), "final") {
		id := strings.TrimSpace(string(startBody))
		if id == "" {
			return "", false, errors.New("empty blob id in scotty start response")
		}
		return id, false, nil
	}

	sessionURLStr := strings.TrimSpace(startResp.Header.Get("X-Goog-Upload-URL"))
	if sessionURLStr == "" {
		return "", false, errors.New("missing X-Goog-Upload-URL header")
	}
	sessionURL, err := url.Parse(sessionURLStr)
	if err != nil || !m.isAllowedRemoteURL(sessionURL) {
		return "", false, errors.New("invalid X-Goog-Upload-URL")
	}

	chunkSize := len(data)
	if granStr := strings.TrimSpace(startResp.Header.Get("X-Goog-Upload-Chunk-Granularity")); granStr != "" {
		if gran, gerr := strconv.Atoi(granStr); gerr == nil && gran > 0 && len(data) > scottyChunkSize {
			aligned := (scottyChunkSize / gran) * gran
			if aligned < gran {
				aligned = gran
			}
			chunkSize = aligned
		}
	}

	offset := 0
	for offset < len(data) {
		end := offset + chunkSize
		if end > len(data) {
			end = len(data)
		}
		finalChunk := end == len(data)
		cmd := "upload"
		if finalChunk {
			cmd = "upload, finalize"
		}

		chunkReq, err := http.NewRequestWithContext(ctx, http.MethodPut, sessionURL.String(), bytes.NewReader(data[offset:end]))
		if err != nil {
			return "", false, err
		}
		chunkReq.ContentLength = int64(end - offset)
		chunkReq.Header.Set("Content-Type", mimeType)
		chunkReq.Header.Set("X-Goog-Upload-Offset", strconv.Itoa(offset))
		chunkReq.Header.Set("X-Goog-Upload-Command", cmd)
		if m.isTrustedAuthHost(sessionURL.Host) {
			chunkReq.Header.Set("Authorization", "Bearer "+tok)
		}

		chunkResp, err := m.httpClient.Do(chunkReq)
		if err != nil {
			return "", false, err
		}
		chunkBody, chunkReadErr := readLimitedBody(chunkResp.Body, 1<<20)
		_ = chunkResp.Body.Close()

		if chunkResp.StatusCode == http.StatusUnauthorized || chunkResp.StatusCode == http.StatusForbidden {
			return "", true, fmt.Errorf("scotty upload HTTP %d", chunkResp.StatusCode)
		}
		if chunkResp.StatusCode < 200 || chunkResp.StatusCode >= 300 {
			return "", false, fmt.Errorf("scotty upload HTTP %d", chunkResp.StatusCode)
		}
		if chunkReadErr != nil {
			return "", false, chunkReadErr
		}
		offset = end
		if finalChunk {
			id := strings.TrimSpace(string(chunkBody))
			if id == "" {
				return "", false, errors.New("empty blob id in scotty upload response")
			}
			return id, false, nil
		}
	}
	return "", false, errors.New("scotty upload finished without final chunk")
}

// DownloadChatAttachment fetches an attachment referenced by DownloadUri from
// Google ContribService (contribution*.usercontent.google.com).
func (m *AttachmentManager) DownloadChatAttachment(ctx context.Context, rawURL string) ([]byte, error) {
	trimmed := strings.TrimSpace(rawURL)
	u, err := url.Parse(trimmed)
	if err != nil || !m.isAllowedContribURL(u) {
		return nil, errors.New("Invalid DownloadUri: must be an https:// ContribService download URL (contribution*.usercontent.google.com).")
	}

	for attempt := 0; attempt < 2; attempt++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
		if err != nil {
			return nil, err
		}
		if m != nil && m.tokens != nil && m.isTrustedAuthHost(u.Host) {
			if tok, terr := m.accessToken(ctx); terr == nil && tok != "" {
				req.Header.Set("Authorization", "Bearer "+tok)
			}
		}

		resp, err := m.httpClient.Do(req)
		if err != nil {
			return nil, err
		}

		if isAuthOrSSOFailure(resp) {
			_ = resp.Body.Close()
			if attempt == 0 && m != nil && m.tokens != nil {
				m.tokens.MarkInvalid()
				continue
			}
			return nil, fmt.Errorf("download authentication failed (HTTP %d)", resp.StatusCode)
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			_ = resp.Body.Close()
			return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
		}

		body, readErr := readLimitedBody(resp.Body, maxChatAttachmentDownloadBytes+1)
		_ = resp.Body.Close()
		if readErr != nil {
			return nil, readErr
		}
		if int64(len(body)) > maxChatAttachmentDownloadBytes {
			return nil, fmt.Errorf("downloaded file exceeds %d byte limit", maxChatAttachmentDownloadBytes)
		}
		return body, nil
	}
	return nil, errors.New("download failed after auth refresh")
}

func (m *AttachmentManager) isAllowedContribURL(u *url.URL) bool {
	if u == nil || strings.TrimSpace(u.Host) == "" {
		return false
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	if m != nil && m.allowTestHosts && (scheme == "http" || scheme == "https") && isLoopbackHost(u.Host) {
		return true
	}
	if scheme != "https" {
		return false
	}
	h := hostWithoutPort(u.Host)
	return strings.HasPrefix(h, "contribution") &&
		(strings.HasSuffix(h, ".usercontent.google.com") || strings.HasSuffix(h, ".usercontent.corp.google.com"))
}

func reduceImageIfNeeded(data []byte, mimeType string) ([]byte, string, ImageReduceMeta, error) {
	meta := ImageReduceMeta{
		OriginalBytes: len(data),
		FinalBytes:    len(data),
	}
	img, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		// Formats like WebP/HEIC cannot be decoded with stdlib; pass through if within limit.
		return data, mimeType, meta, nil
	}
	bounds := img.Bounds()
	origW := bounds.Dx()
	origH := bounds.Dy()
	meta.OriginalWidth = origW
	meta.OriginalHeight = origH
	meta.Width = origW
	meta.Height = origH

	if origW <= 0 || origH <= 0 {
		return data, mimeType, meta, nil
	}
	if len(data) <= maxImageDirectBytes && origW <= maxImageDimension && origH <= maxImageDimension {
		return data, mimeType, meta, nil
	}

	targetW, targetH := fitDimensions(origW, origH, maxImageDimension)
	qualities := []int{85, 75, 65}
	for pass := 0; pass < 4; pass++ {
		scaled := resizeBilinear(img, targetW, targetH)
		for _, q := range qualities {
			var buf bytes.Buffer
			if encErr := jpeg.Encode(&buf, flattenWhite(scaled), &jpeg.Options{Quality: q}); encErr != nil {
				return nil, "", meta, fmt.Errorf("encode resized image: %w", encErr)
			}
			if buf.Len() <= maxImageDirectBytes {
				meta.Resized = true
				meta.Width = targetW
				meta.Height = targetH
				meta.FinalBytes = buf.Len()
				return buf.Bytes(), "image/jpeg", meta, nil
			}
		}
		targetW = max(1, targetW*3/4)
		targetH = max(1, targetH*3/4)
	}
	return nil, "", meta, fmt.Errorf("image (%d bytes) exceeds %d byte limit and could not be reduced to fit", len(data), maxImageDirectBytes)
}

func fitDimensions(w, h, maxDim int) (int, int) {
	if w <= maxDim && h <= maxDim {
		return w, h
	}
	if w >= h {
		nh := max(1, (h*maxDim)/w)
		return maxDim, nh
	}
	nw := max(1, (w*maxDim)/h)
	return nw, maxDim
}

func resizeBilinear(src image.Image, dstW, dstH int) *image.RGBA {
	sb := src.Bounds()
	srcW := sb.Dx()
	srcH := sb.Dy()
	if srcW == dstW && srcH == dstH {
		dst := image.NewRGBA(image.Rect(0, 0, dstW, dstH))
		for y := 0; y < dstH; y++ {
			for x := 0; x < dstW; x++ {
				dst.Set(x, y, src.At(sb.Min.X+x, sb.Min.Y+y))
			}
		}
		return dst
	}

	dst := image.NewRGBA(image.Rect(0, 0, dstW, dstH))
	xRatio := float64(srcW-1) / float64(max(1, dstW-1))
	yRatio := float64(srcH-1) / float64(max(1, dstH-1))
	if dstW == 1 {
		xRatio = 0
	}
	if dstH == 1 {
		yRatio = 0
	}

	for dy := 0; dy < dstH; dy++ {
		sy := float64(dy) * yRatio
		y0 := int(sy)
		y1 := min(srcH-1, y0+1)
		wy := sy - float64(y0)
		for dx := 0; dx < dstW; dx++ {
			sx := float64(dx) * xRatio
			x0 := int(sx)
			x1 := min(srcW-1, x0+1)
			wx := sx - float64(x0)

			c00 := color.NRGBAModel.Convert(src.At(sb.Min.X+x0, sb.Min.Y+y0)).(color.NRGBA)
			c10 := color.NRGBAModel.Convert(src.At(sb.Min.X+x1, sb.Min.Y+y0)).(color.NRGBA)
			c01 := color.NRGBAModel.Convert(src.At(sb.Min.X+x0, sb.Min.Y+y1)).(color.NRGBA)
			c11 := color.NRGBAModel.Convert(src.At(sb.Min.X+x1, sb.Min.Y+y1)).(color.NRGBA)

			r := bilerp(c00.R, c10.R, c01.R, c11.R, wx, wy)
			g := bilerp(c00.G, c10.G, c01.G, c11.G, wx, wy)
			b := bilerp(c00.B, c10.B, c01.B, c11.B, wx, wy)
			a := bilerp(c00.A, c10.A, c01.A, c11.A, wx, wy)
			dst.SetRGBA(dx, dy, color.RGBA{
				R: uint8((uint16(r)*uint16(a) + 127) / 255),
				G: uint8((uint16(g)*uint16(a) + 127) / 255),
				B: uint8((uint16(b)*uint16(a) + 127) / 255),
				A: a,
			})
		}
	}
	return dst
}

func bilerp(v00, v10, v01, v11 uint8, wx, wy float64) uint8 {
	top := float64(v00)*(1-wx) + float64(v10)*wx
	bot := float64(v01)*(1-wx) + float64(v11)*wx
	val := top*(1-wy) + bot*wy + 0.5
	if val < 0 {
		return 0
	}
	if val > 255 {
		return 255
	}
	return uint8(val)
}

func flattenWhite(img *image.RGBA) image.Image {
	b := img.Bounds()
	out := image.NewRGBA(b)
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			c := img.RGBAAt(x, y)
			if c.A == 255 {
				out.SetRGBA(x, y, c)
				continue
			}
			invA := 255 - uint16(c.A)
			out.SetRGBA(x, y, color.RGBA{
				R: uint8(uint16(c.R) + (255*invA+127)/255),
				G: uint8(uint16(c.G) + (255*invA+127)/255),
				B: uint8(uint16(c.B) + (255*invA+127)/255),
				A: 255,
			})
		}
	}
	return out
}

func normalizeMimeType(mt string) string {
	mt = strings.ToLower(strings.TrimSpace(strings.Split(mt, ";")[0]))
	if mt == "image/jpg" {
		return "image/jpeg"
	}
	return mt
}

// DetectMultimodalMime returns the detected MIME type and whether the file
// should be attached as a multimodal UserQueryAttachment instead of text.
func DetectMultimodalMime(filePath string, data []byte) (string, bool) {
	ext := strings.ToLower(filepath.Ext(filePath))
	if m := multimodalExtMIME(ext); m != "" {
		return m, true
	}

	if len(data) > 0 {
		if m := sniffMultimodalMagic(data); m != "" {
			return m, true
		}
	}

	if m := normalizeMimeType(mime.TypeByExtension(ext)); m != "" && isMultimodalMIME(m) {
		return m, true
	}
	return "", false
}

func multimodalExtMIME(ext string) string {
	switch ext {
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".bmp":
		return "image/bmp"
	case ".heic":
		return "image/heic"
	case ".heif":
		return "image/heif"
	case ".pdf":
		return "application/pdf"
	case ".doc":
		return "application/msword"
	case ".docx":
		return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
	case ".dotx":
		return "application/vnd.openxmlformats-officedocument.wordprocessingml.template"
	case ".xls":
		return "application/vnd.ms-excel"
	case ".xlsx":
		return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
	case ".ppt":
		return "application/vnd.ms-powerpoint"
	case ".pptx":
		return "application/vnd.openxmlformats-officedocument.presentationml.presentation"
	case ".odt":
		return "application/vnd.oasis.opendocument.text"
	case ".hwp":
		return "application/x-hwp"
	case ".mp3":
		return "audio/mpeg"
	case ".wav":
		return "audio/wav"
	case ".ogg":
		return "audio/ogg"
	case ".flac":
		return "audio/flac"
	case ".m4a":
		return "audio/mp4"
	case ".aac":
		return "audio/aac"
	case ".mp4":
		return "video/mp4"
	case ".webm":
		return "video/webm"
	case ".mov":
		return "video/quicktime"
	case ".mkv":
		return "video/x-matroska"
	default:
		return ""
	}
}

func sniffMultimodalMagic(data []byte) string {
	if len(data) >= 8 && bytes.Equal(data[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}) {
		return "image/png"
	}
	if len(data) >= 3 && data[0] == 0xff && data[1] == 0xd8 && data[2] == 0xff {
		return "image/jpeg"
	}
	if len(data) >= 6 && (bytes.HasPrefix(data, []byte("GIF87a")) || bytes.HasPrefix(data, []byte("GIF89a"))) {
		return "image/gif"
	}
	if len(data) >= 12 && bytes.Equal(data[:4], []byte("RIFF")) && bytes.Equal(data[8:12], []byte("WEBP")) {
		return "image/webp"
	}
	if len(data) >= 2 && data[0] == 'B' && data[1] == 'M' {
		return "image/bmp"
	}
	if len(data) >= 12 && bytes.Equal(data[4:8], []byte("ftyp")) {
		brand := string(data[8:12])
		switch brand {
		case "heic", "heix", "hevc", "hevx":
			return "image/heic"
		case "mif1", "msf1", "heif":
			return "image/heif"
		case "mp41", "mp42", "isom", "avc1":
			return "video/mp4"
		case "qt  ":
			return "video/quicktime"
		}
	}
	if len(data) >= 5 && bytes.HasPrefix(data, []byte("%PDF-")) {
		return "application/pdf"
	}
	if hasZIPMagicBytes(data) {
		if ooxml := sniffOOXMLMime(data); ooxml != "" {
			return ooxml
		}
	}
	ct := normalizeMimeType(http.DetectContentType(data))
	if isMultimodalMIME(ct) {
		return ct
	}
	return ""
}

func sniffOOXMLMime(data []byte) string {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return ""
	}
	for _, f := range zr.File {
		name := strings.ToLower(f.Name)
		switch {
		case strings.HasPrefix(name, "word/"):
			return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
		case strings.HasPrefix(name, "xl/"):
			return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
		case strings.HasPrefix(name, "ppt/"):
			return "application/vnd.openxmlformats-officedocument.presentationml.presentation"
		case name == "mimetype":
			if rc, oerr := f.Open(); oerr == nil {
				b, _ := io.ReadAll(io.LimitReader(rc, 256))
				_ = rc.Close()
				if strings.TrimSpace(string(b)) == "application/vnd.oasis.opendocument.text" {
					return "application/vnd.oasis.opendocument.text"
				}
			}
		}
	}
	return ""
}

func isMultimodalMIME(mt string) bool {
	mt = normalizeMimeType(mt)
	switch {
	case strings.HasPrefix(mt, "image/"):
		return mt != "image/svg+xml"
	case strings.HasPrefix(mt, "audio/"):
		return true
	case strings.HasPrefix(mt, "video/"):
		return true
	case mt == "application/pdf",
		mt == "application/msword",
		mt == "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		mt == "application/vnd.openxmlformats-officedocument.wordprocessingml.template",
		mt == "application/vnd.ms-excel",
		mt == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		mt == "application/vnd.ms-powerpoint",
		mt == "application/vnd.openxmlformats-officedocument.presentationml.presentation",
		mt == "application/vnd.oasis.opendocument.text",
		mt == "application/x-hwp":
		return true
	default:
		return false
	}
}

// MimeToBlobFileType maps a MIME type to UserQueryAttachment.Blob.FileType.
func MimeToBlobFileType(mimeType string) proto.AttachmentBlobFileType {
	mt := normalizeMimeType(mimeType)
	switch {
	case strings.HasPrefix(mt, "image/"):
		return proto.FileTypeImage
	case strings.HasPrefix(mt, "video/"):
		return proto.FileTypeVideo
	case strings.HasPrefix(mt, "audio/"):
		return proto.FileTypeAudio
	case mt == "application/pdf":
		return proto.FileTypePDF
	case mt == "application/json":
		return proto.FileTypeJSON
	case mt == "application/zip" || mt == "application/x-zip-compressed":
		return proto.FileTypeZip
	case mt == "application/msword" ||
		mt == "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
		mt == "application/vnd.openxmlformats-officedocument.wordprocessingml.template":
		return proto.FileTypeWord
	case mt == "application/vnd.ms-excel" ||
		mt == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
		return proto.FileTypeExcel
	case mt == "application/vnd.ms-powerpoint" ||
		mt == "application/vnd.openxmlformats-officedocument.presentationml.presentation":
		return proto.FileTypePowerPoint
	case mt == "application/vnd.oasis.opendocument.text":
		return proto.FileTypeODT
	case mt == "application/x-hwp":
		return proto.FileTypeHWP
	case strings.HasPrefix(mt, "text/"):
		return proto.FileTypeText
	default:
		return proto.FileTypeUnknown
	}
}

// ExtensionForMIME returns a preferred filename extension (including dot) for mimeType.
func ExtensionForMIME(mimeType string) string {
	switch normalizeMimeType(mimeType) {
	case "image/png":
		return ".png"
	case "image/jpeg":
		return ".jpg"
	case "image/gif":
		return ".gif"
	case "image/webp":
		return ".webp"
	case "image/bmp":
		return ".bmp"
	case "image/heic":
		return ".heic"
	case "image/heif":
		return ".heif"
	case "application/pdf":
		return ".pdf"
	case "audio/mpeg":
		return ".mp3"
	case "audio/wav", "audio/x-wav":
		return ".wav"
	case "audio/ogg":
		return ".ogg"
	case "audio/flac":
		return ".flac"
	case "audio/mp4":
		return ".m4a"
	case "video/mp4":
		return ".mp4"
	case "video/webm":
		return ".webm"
	default:
		if exts, err := mime.ExtensionsByType(normalizeMimeType(mimeType)); err == nil && len(exts) > 0 {
			return exts[0]
		}
		return ".bin"
	}
}
