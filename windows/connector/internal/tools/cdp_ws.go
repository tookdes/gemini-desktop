package tools

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/textproto"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	wsMagicGUID        = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
	defaultCDPProbeTTL = 800 * time.Millisecond
	maxCDPMessageBytes = 16 << 20
)

type wsConn struct {
	conn    net.Conn
	rw      *bufio.ReadWriter
	writeMu sync.Mutex
	closed  atomic.Bool
}

func dialWebSocket(ctx context.Context, wsURL string) (*wsConn, error) {
	u, err := url.Parse(strings.TrimSpace(wsURL))
	if err != nil {
		return nil, fmt.Errorf("parse ws url: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "ws" && scheme != "wss" {
		return nil, fmt.Errorf("unsupported websocket scheme %q", u.Scheme)
	}
	host := u.Host
	if !strings.Contains(host, ":") {
		if scheme == "wss" {
			host += ":443"
		} else {
			host += ":80"
		}
	}

	dialer := &net.Dialer{Timeout: 5 * time.Second}
	var nc net.Conn
	if scheme == "wss" {
		td := &tls.Dialer{NetDialer: dialer, Config: &tls.Config{MinVersion: tls.VersionTLS12}}
		nc, err = td.DialContext(ctx, "tcp", host)
	} else {
		nc, err = dialer.DialContext(ctx, "tcp", host)
	}
	if err != nil {
		return nil, fmt.Errorf("dial %s: %w", host, err)
	}

	var keyBytes [16]byte
	if _, err := rand.Read(keyBytes[:]); err != nil {
		_ = nc.Close()
		return nil, err
	}
	secKey := base64.StdEncoding.EncodeToString(keyBytes[:])

	reqURI := u.EscapedPath()
	if reqURI == "" {
		reqURI = "/"
	}
	if u.RawQuery != "" {
		reqURI += "?" + u.RawQuery
	}

	var reqBuf strings.Builder
	fmt.Fprintf(&reqBuf, "GET %s HTTP/1.1\r\n", reqURI)
	fmt.Fprintf(&reqBuf, "Host: %s\r\n", u.Host)
	reqBuf.WriteString("Upgrade: websocket\r\n")
	reqBuf.WriteString("Connection: Upgrade\r\n")
	fmt.Fprintf(&reqBuf, "Sec-WebSocket-Key: %s\r\n", secKey)
	reqBuf.WriteString("Sec-WebSocket-Version: 13\r\n\r\n")

	if dl, ok := ctx.Deadline(); ok {
		_ = nc.SetDeadline(dl)
	} else {
		_ = nc.SetDeadline(time.Now().Add(5 * time.Second))
	}

	rw := bufio.NewReadWriter(bufio.NewReaderSize(nc, 64*1024), bufio.NewWriter(nc))
	if _, err := rw.WriteString(reqBuf.String()); err != nil {
		_ = nc.Close()
		return nil, fmt.Errorf("write upgrade request: %w", err)
	}
	if err := rw.Flush(); err != nil {
		_ = nc.Close()
		return nil, fmt.Errorf("flush upgrade request: %w", err)
	}

	tp := textproto.NewReader(rw.Reader)
	statusLine, err := tp.ReadLine()
	if err != nil {
		_ = nc.Close()
		return nil, fmt.Errorf("read upgrade status: %w", err)
	}
	if !strings.HasPrefix(statusLine, "HTTP/1.1 101") && !strings.HasPrefix(statusLine, "HTTP/1.0 101") {
		_ = nc.Close()
		return nil, fmt.Errorf("websocket upgrade rejected: %s", statusLine)
	}
	hdrs, err := tp.ReadMIMEHeader()
	if err != nil {
		_ = nc.Close()
		return nil, fmt.Errorf("read upgrade headers: %w", err)
	}
	sum := sha1.Sum([]byte(secKey + wsMagicGUID))
	wantAccept := base64.StdEncoding.EncodeToString(sum[:])
	if gotAccept := strings.TrimSpace(hdrs.Get("Sec-WebSocket-Accept")); gotAccept != wantAccept {
		_ = nc.Close()
		return nil, fmt.Errorf("invalid Sec-WebSocket-Accept %q", gotAccept)
	}
	_ = nc.SetDeadline(time.Time{})

	return &wsConn{conn: nc, rw: rw}, nil
}

func (w *wsConn) WriteText(payload []byte) error {
	return w.writeFrame(0x1, payload)
}

func (w *wsConn) WriteControl(opcode byte, payload []byte) error {
	if len(payload) > 125 {
		payload = payload[:125]
	}
	return w.writeFrame(opcode, payload)
}

func (w *wsConn) writeFrame(opcode byte, payload []byte) error {
	if w.closed.Load() {
		return net.ErrClosed
	}
	var maskKey [4]byte
	if _, err := rand.Read(maskKey[:]); err != nil {
		return err
	}

	var hdr [14]byte
	hdr[0] = 0x80 | (opcode & 0x0f)
	n := len(payload)
	hdrLen := 2
	switch {
	case n <= 125:
		hdr[1] = 0x80 | byte(n)
	case n <= 65535:
		hdr[1] = 0x80 | 126
		binary.BigEndian.PutUint16(hdr[2:4], uint16(n))
		hdrLen = 4
	default:
		hdr[1] = 0x80 | 127
		binary.BigEndian.PutUint64(hdr[2:10], uint64(n))
		hdrLen = 10
	}
	copy(hdr[hdrLen:hdrLen+4], maskKey[:])
	hdrLen += 4

	masked := make([]byte, n)
	for i := 0; i < n; i++ {
		masked[i] = payload[i] ^ maskKey[i&3]
	}

	w.writeMu.Lock()
	defer w.writeMu.Unlock()
	if w.closed.Load() {
		return net.ErrClosed
	}
	if _, err := w.rw.Write(hdr[:hdrLen]); err != nil {
		return err
	}
	if n > 0 {
		if _, err := w.rw.Write(masked); err != nil {
			return err
		}
	}
	return w.rw.Flush()
}

func (w *wsConn) ReadMessage(maxBytes int) ([]byte, error) {
	if maxBytes <= 0 {
		maxBytes = maxCDPMessageBytes
	}
	var assembled []byte
	var msgOpcode byte

	for {
		var hdr [2]byte
		if _, err := io.ReadFull(w.rw.Reader, hdr[:]); err != nil {
			return nil, err
		}
		fin := (hdr[0] & 0x80) != 0
		opcode := hdr[0] & 0x0f
		masked := (hdr[1] & 0x80) != 0
		plen := uint64(hdr[1] & 0x7f)

		switch plen {
		case 126:
			var ext [2]byte
			if _, err := io.ReadFull(w.rw.Reader, ext[:]); err != nil {
				return nil, err
			}
			plen = uint64(binary.BigEndian.Uint16(ext[:]))
		case 127:
			var ext [8]byte
			if _, err := io.ReadFull(w.rw.Reader, ext[:]); err != nil {
				return nil, err
			}
			plen = binary.BigEndian.Uint64(ext[:])
		}
		if plen > uint64(maxBytes) || uint64(len(assembled))+plen > uint64(maxBytes) {
			return nil, fmt.Errorf("websocket message exceeded %d bytes", maxBytes)
		}

		var maskKey [4]byte
		if masked {
			if _, err := io.ReadFull(w.rw.Reader, maskKey[:]); err != nil {
				return nil, err
			}
		}

		payload := make([]byte, int(plen))
		if plen > 0 {
			if _, err := io.ReadFull(w.rw.Reader, payload); err != nil {
				return nil, err
			}
			if masked {
				for i := range payload {
					payload[i] ^= maskKey[i&3]
				}
			}
		}

		// Control frames can appear in the middle of fragmented data frames.
		switch opcode {
		case 0x8: // Close
			_ = w.WriteControl(0x8, nil)
			return nil, io.EOF
		case 0x9: // Ping
			_ = w.WriteControl(0xA, payload)
			continue
		case 0xA: // Pong
			continue
		case 0x0: // Continuation
			if msgOpcode == 0 {
				return nil, errors.New("unexpected continuation websocket frame")
			}
			assembled = append(assembled, payload...)
		case 0x1, 0x2: // Text / Binary
			msgOpcode = opcode
			assembled = append(assembled[:0], payload...)
		default:
			return nil, fmt.Errorf("unsupported websocket opcode %d", opcode)
		}

		if fin {
			return assembled, nil
		}
	}
}

func (w *wsConn) Close() error {
	if w.closed.CompareAndSwap(false, true) {
		var maskKey [4]byte
		_, _ = rand.Read(maskKey[:])
		var frame [6]byte
		frame[0] = 0x88
		frame[1] = 0x80
		copy(frame[2:6], maskKey[:])
		w.writeMu.Lock()
		_ = w.conn.SetWriteDeadline(time.Now().Add(200 * time.Millisecond))
		_, _ = w.rw.Write(frame[:])
		_ = w.rw.Flush()
		w.writeMu.Unlock()
		return w.conn.Close()
	}
	return nil
}

// resolveCDPWebSocketURL resolves an explicit override or auto-discovers Chrome/Cromite CDP endpoints.
func resolveCDPWebSocketURL(ctx context.Context, explicit string) (string, error) {
	explicit = strings.TrimSpace(explicit)
	if explicit != "" {
		lower := strings.ToLower(explicit)
		if strings.HasPrefix(lower, "ws://") || strings.HasPrefix(lower, "wss://") {
			return explicit, nil
		}
		if wsURL, err := fetchJSONVersionWS(ctx, explicit); err == nil {
			return wsURL, nil
		} else {
			return "", err
		}
	}

	for _, base := range []string{"http://127.0.0.1:9222", "http://127.0.0.1:9223"} {
		if wsURL, err := fetchJSONVersionWS(ctx, base); err == nil {
			return wsURL, nil
		}
	}

	for _, path := range devToolsActivePortPaths() {
		if wsURL, err := readDevToolsActivePort(ctx, path); err == nil {
			return wsURL, nil
		}
	}
	return "", errors.New("no reachable Chrome/Cromite CDP browser found (checked 127.0.0.1:9222, 127.0.0.1:9223, and DevToolsActivePort)")
}

func fetchJSONVersionWS(ctx context.Context, baseURL string) (string, error) {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if !strings.HasPrefix(strings.ToLower(baseURL), "http://") && !strings.HasPrefix(strings.ToLower(baseURL), "https://") {
		baseURL = "http://" + baseURL
	}
	probeCtx, cancel := context.WithTimeout(ctx, defaultCDPProbeTTL)
	defer cancel()

	req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, baseURL+"/json/version", nil)
	if err != nil {
		return "", err
	}
	client := &http.Client{Timeout: defaultCDPProbeTTL}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("HTTP %d from %s/json/version", resp.StatusCode, baseURL)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if err != nil {
		return "", err
	}
	var parsed struct {
		WebSocketDebuggerURL string `json:"webSocketDebuggerUrl"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return "", err
	}
	wsURL := strings.TrimSpace(parsed.WebSocketDebuggerURL)
	if wsURL == "" {
		return "", fmt.Errorf("empty webSocketDebuggerUrl from %s", baseURL)
	}
	return wsURL, nil
}

func devToolsActivePortPaths() []string {
	var paths []string
	if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
		paths = append(paths,
			filepath.Join(localAppData, "Google", "Chrome", "User Data", "DevToolsActivePort"),
			filepath.Join(localAppData, "Google", "Chrome Beta", "User Data", "DevToolsActivePort"),
			filepath.Join(localAppData, "Google", "Chrome SxS", "User Data", "DevToolsActivePort"),
			filepath.Join(localAppData, "Chromium", "User Data", "DevToolsActivePort"),
			filepath.Join(localAppData, "Microsoft", "Edge", "User Data", "DevToolsActivePort"),
			filepath.Join(localAppData, "BraveSoftware", "Brave-Browser", "User Data", "DevToolsActivePort"),
		)
	}
	if cfgHome := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); cfgHome != "" {
		paths = append(paths,
			filepath.Join(cfgHome, "google-chrome", "DevToolsActivePort"),
			filepath.Join(cfgHome, "chromium", "DevToolsActivePort"),
		)
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		paths = append(paths,
			filepath.Join(home, ".config", "google-chrome", "DevToolsActivePort"),
			filepath.Join(home, ".config", "chromium", "DevToolsActivePort"),
		)
	}
	return paths
}

func readDevToolsActivePort(ctx context.Context, filePath string) (string, error) {
	raw, err := os.ReadFile(filePath)
	if err != nil {
		return "", err
	}
	lines := strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n")
	if len(lines) < 2 {
		return "", fmt.Errorf("invalid DevToolsActivePort format in %s", filePath)
	}
	port, err := strconv.Atoi(strings.TrimSpace(lines[0]))
	if err != nil || port <= 0 || port > 65535 {
		return "", fmt.Errorf("invalid port in %s", filePath)
	}
	wsPath := strings.TrimSpace(lines[1])
	if !strings.HasPrefix(wsPath, "/") {
		return "", fmt.Errorf("invalid wsPath in %s", filePath)
	}
	addr := fmt.Sprintf("127.0.0.1:%d", port)
	d := &net.Dialer{Timeout: defaultCDPProbeTTL}
	c, err := d.DialContext(ctx, "tcp", addr)
	if err != nil {
		return "", err
	}
	_ = c.Close()
	return fmt.Sprintf("ws://%s%s", addr, wsPath), nil
}

type cdpEnvelope struct {
	ID        int64           `json:"id,omitempty"`
	Method    string          `json:"method,omitempty"`
	Params    json.RawMessage `json:"params,omitempty"`
	Result    json.RawMessage `json:"result,omitempty"`
	SessionID string          `json:"sessionId,omitempty"`
	Error     *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
		Data    string `json:"data,omitempty"`
	} `json:"error,omitempty"`
}

type cdpClient struct {
	ws      *wsConn
	log     *log.Logger
	onEvent func(sessionID, method string, params json.RawMessage)

	nextID atomic.Int64

	mu      sync.Mutex
	pending map[int64]chan cdpEnvelope
	closed  bool
	readErr error
	done    chan struct{}
}

func dialCDPClient(ctx context.Context, wsURL string, logger *log.Logger, onEvent func(sessionID, method string, params json.RawMessage)) (*cdpClient, error) {
	ws, err := dialWebSocket(ctx, wsURL)
	if err != nil {
		return nil, err
	}
	if logger == nil {
		logger = log.Default()
	}
	c := &cdpClient{
		ws:      ws,
		log:     logger,
		onEvent: onEvent,
		pending: make(map[int64]chan cdpEnvelope),
		done:    make(chan struct{}),
	}
	go c.readLoop()
	return c, nil
}

func (c *cdpClient) readLoop() {
	defer close(c.done)
	var readErr error
	for {
		raw, err := c.ws.ReadMessage(maxCDPMessageBytes)
		if err != nil {
			readErr = err
			break
		}
		var env cdpEnvelope
		if err := json.Unmarshal(raw, &env); err != nil {
			continue
		}
		if env.ID != 0 {
			c.mu.Lock()
			ch, ok := c.pending[env.ID]
			if ok {
				delete(c.pending, env.ID)
			}
			c.mu.Unlock()
			if ok {
				ch <- env
			}
			continue
		}
		if env.Method != "" && c.onEvent != nil {
			c.onEvent(env.SessionID, env.Method, env.Params)
		}
	}

	if readErr == nil || errors.Is(readErr, io.EOF) {
		readErr = errors.New("CDP websocket closed")
	}
	c.mu.Lock()
	c.closed = true
	c.readErr = readErr
	for id, ch := range c.pending {
		delete(c.pending, id)
		close(ch)
	}
	c.mu.Unlock()
}

func (c *cdpClient) isClosed() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closed
}

func (c *cdpClient) Call(ctx context.Context, sessionID, method string, params any, resultOut any) error {
	id := c.nextID.Add(1)
	req := struct {
		ID        int64  `json:"id"`
		Method    string `json:"method"`
		Params    any    `json:"params,omitempty"`
		SessionID string `json:"sessionId,omitempty"`
	}{
		ID:        id,
		Method:    method,
		Params:    params,
		SessionID: sessionID,
	}
	payload, err := json.Marshal(req)
	if err != nil {
		return err
	}

	ch := make(chan cdpEnvelope, 1)
	c.mu.Lock()
	if c.closed {
		err := c.readErr
		c.mu.Unlock()
		if err == nil {
			err = errors.New("CDP client closed")
		}
		return err
	}
	c.pending[id] = ch
	c.mu.Unlock()

	if err := c.ws.WriteText(payload); err != nil {
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
		return err
	}

	select {
	case <-ctx.Done():
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
		return ctx.Err()
	case env, ok := <-ch:
		if !ok {
			c.mu.Lock()
			err := c.readErr
			c.mu.Unlock()
			if err == nil {
				err = errors.New("CDP connection closed")
			}
			return err
		}
		if env.Error != nil {
			if env.Error.Data != "" {
				return fmt.Errorf("CDP error %d: %s (%s)", env.Error.Code, env.Error.Message, env.Error.Data)
			}
			return fmt.Errorf("CDP error %d: %s", env.Error.Code, env.Error.Message)
		}
		if resultOut != nil && len(env.Result) > 0 {
			if err := json.Unmarshal(env.Result, resultOut); err != nil {
				return fmt.Errorf("decode %s result: %w", method, err)
			}
		}
		return nil
	}
}

func (c *cdpClient) Close() error {
	c.mu.Lock()
	c.closed = true
	for id, ch := range c.pending {
		delete(c.pending, id)
		close(ch)
	}
	c.mu.Unlock()
	err := c.ws.Close()
	<-c.done
	return err
}
