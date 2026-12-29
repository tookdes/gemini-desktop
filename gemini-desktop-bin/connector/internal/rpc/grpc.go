// Package rpc implements a zero-dependency HTTP/2 gRPC client using Go stdlib.
package rpc

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/tls"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"gemini-connector/internal/proto"
)

// Standard gRPC status codes.
const (
	CodeOK                 = 0
	CodeCancelled          = 1
	CodeUnknown            = 2
	CodeInvalidArgument    = 3
	CodeDeadlineExceeded   = 4
	CodeNotFound           = 5
	CodeAlreadyExists      = 6
	CodePermissionDenied   = 7
	CodeResourceExhausted  = 8
	CodeFailedPrecondition = 9
	CodeAborted            = 10
	CodeOutOfRange         = 11
	CodeUnimplemented      = 12
	CodeInternal           = 13
	CodeUnavailable        = 14
	CodeDataLoss           = 15
	CodeUnauthenticated    = 16
)

// StatusError represents a non-OK gRPC response status.
type StatusError struct {
	Code    int
	Message string
	HTTP    int
}

func (e *StatusError) Error() string {
	if e.HTTP != 0 && e.Code == CodeUnknown {
		return fmt.Sprintf("rpc status %d (http %d): %s", e.Code, e.HTTP, e.Message)
	}
	return fmt.Sprintf("rpc status %d: %s", e.Code, e.Message)
}

// IsAuthError reports whether err represents UNAUTHENTICATED or HTTP 401/403.
func IsAuthError(err error) bool {
	var se *StatusError
	if errors.As(err, &se) {
		return se.Code == CodeUnauthenticated || se.HTTP == http.StatusUnauthorized || se.HTTP == http.StatusForbidden
	}
	return false
}

// TokenProvider returns an OAuth2 Bearer access token.
type TokenProvider interface {
	AccessToken(ctx context.Context) (string, error)
}

// StaticTokenProvider returns a fixed token string.
type StaticTokenProvider string

func (s StaticTokenProvider) AccessToken(context.Context) (string, error) {
	return string(s), nil
}

// ClientConfig configures the HTTP/2 gRPC client.
type ClientConfig struct {
	Endpoint      string
	Insecure      bool
	TLSConfig     *tls.Config
	TokenProvider TokenProvider
	ExtraHeaders  http.Header
}

// Client speaks gRPC over HTTP/2 using Go stdlib net/http.
type Client struct {
	scheme    string
	host      string
	tlsConfig *tls.Config

	mu     sync.RWMutex
	http   *http.Client
	tokens TokenProvider
	extra  http.Header
}

// NewClient creates a gRPC Client for cfg.Endpoint.
func NewClient(cfg ClientConfig) (*Client, error) {
	ep := strings.TrimSpace(cfg.Endpoint)
	if ep == "" {
		return nil, errors.New("rpc: endpoint is required")
	}

	scheme := "https"
	host := ep
	if strings.Contains(ep, "://") {
		u, err := url.Parse(ep)
		if err != nil {
			return nil, fmt.Errorf("rpc: invalid endpoint %q: %w", ep, err)
		}
		scheme = u.Scheme
		host = u.Host
	}
	if cfg.Insecure && scheme == "https" {
		scheme = "http"
	}
	if !strings.Contains(host, ":") {
		if scheme == "http" {
			host += ":80"
		} else {
			host += ":443"
		}
	}

	var tlsCfg *tls.Config
	if scheme != "http" {
		tlsCfg = &tls.Config{
			MinVersion: tls.VersionTLS12,
			NextProtos: []string{"h2"},
		}
		if cfg.TLSConfig != nil {
			tlsCfg = cfg.TLSConfig.Clone()
			if len(tlsCfg.NextProtos) == 0 {
				tlsCfg.NextProtos = []string{"h2"}
			}
		}
	}

	return &Client{
		scheme:    scheme,
		host:      host,
		tlsConfig: tlsCfg,
		http:      buildHTTPClient(scheme, tlsCfg),
		tokens:    cfg.TokenProvider,
		extra:     cfg.ExtraHeaders,
	}, nil
}

const (
	// Stay above Google gRPC's 5m minimum interval for pings without data to avoid ENHANCE_YOUR_CALM too_many_pings.
	http2SendPingTimeout = 310 * time.Second
	http2PingTimeout     = 15 * time.Second
	// Exceed the 4m RegisterDevice heartbeat so the pooled HTTP/2 connection stays warm for new turns.
	http2IdleConnTimeout = 5 * time.Minute
)

func buildHTTPClient(scheme string, tlsCfg *tls.Config) *http.Client {
	var transport *http.Transport
	h2Cfg := &http.HTTP2Config{
		SendPingTimeout: http2SendPingTimeout,
		PingTimeout:     http2PingTimeout,
	}
	if scheme == "http" {
		protocols := new(http.Protocols)
		protocols.SetUnencryptedHTTP2(true)
		transport = &http.Transport{
			Protocols:         protocols,
			ForceAttemptHTTP2: true,
			HTTP2:             h2Cfg,
		}
	} else {
		var cloned *tls.Config
		if tlsCfg != nil {
			cloned = tlsCfg.Clone()
		}
		protocols := new(http.Protocols)
		protocols.SetHTTP2(true)
		transport = &http.Transport{
			Proxy:             ProxyFunc,
			TLSClientConfig:   cloned,
			Protocols:         protocols,
			ForceAttemptHTTP2: true,
			HTTP2:             h2Cfg,
			DialContext: (&net.Dialer{
				Timeout:   15 * time.Second,
				KeepAlive: 30 * time.Second,
			}).DialContext,
			IdleConnTimeout:     http2IdleConnTimeout,
			TLSHandshakeTimeout: 10 * time.Second,
		}
	}
	return &http.Client{Transport: transport}
}

func (c *Client) httpClient() *http.Client {
	c.mu.RLock()
	hc := c.http
	c.mu.RUnlock()
	return hc
}

// Close closes idle connections on the current transport and installs a fresh transport
// so subsequent calls do not reuse half-open HTTP/2 connections after sleep or network changes.
func (c *Client) Close() {
	if c == nil {
		return
	}
	c.mu.Lock()
	old := c.http
	c.http = buildHTTPClient(c.scheme, c.tlsConfig)
	c.mu.Unlock()
	if old != nil {
		old.CloseIdleConnections()
	}
}

// Endpoint returns the resolved target scheme://host.
func (c *Client) Endpoint() string {
	return c.scheme + "://" + c.host
}

// applyHeaders sets standard gRPC headers and Bearer authorization (no macOS/iOS headers).
func (c *Client) applyHeaders(ctx context.Context, req *http.Request) error {
	req.Header.Set("Content-Type", "application/grpc")
	req.Header.Set("Te", "trailers")
	req.Header.Set("Grpc-Accept-Encoding", "identity,gzip")
	if c.tokens != nil {
		tok, err := c.tokens.AccessToken(ctx)
		if err != nil {
			return fmt.Errorf("rpc: fetch token: %w", err)
		}
		if tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
	}
	for k, vals := range c.extra {
		for _, v := range vals {
			req.Header.Add(k, v)
		}
	}
	return nil
}

// EncodeFrame wraps a serialized protobuf payload into a 5-byte gRPC length-prefixed frame.
func EncodeFrame(payload []byte) []byte {
	frame := make([]byte, 5+len(payload))
	frame[0] = 0
	binary.BigEndian.PutUint32(frame[1:5], uint32(len(payload)))
	copy(frame[5:], payload)
	return frame
}

// WriteFrame encodes and writes a single gRPC frame to w.
func WriteFrame(w io.Writer, payload []byte) error {
	_, err := w.Write(EncodeFrame(payload))
	return err
}

// ReadFrame reads a single gRPC length-prefixed frame (handling optional gzip compression).
func ReadFrame(r io.Reader) ([]byte, error) {
	var hdr [5]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return nil, err
	}
	compressed := hdr[0]
	n := binary.BigEndian.Uint32(hdr[1:5])
	const maxFrameSize = 64 << 20
	if n > maxFrameSize {
		return nil, fmt.Errorf("rpc: frame size %d exceeds max %d", n, maxFrameSize)
	}
	buf := make([]byte, n)
	if _, err := io.ReadFull(r, buf); err != nil {
		return nil, err
	}
	switch compressed {
	case 0:
		return buf, nil
	case 1:
		gz, err := gzip.NewReader(bytes.NewReader(buf))
		if err != nil {
			return nil, fmt.Errorf("rpc: gzip frame reader: %w", err)
		}
		defer gz.Close()
		out, err := io.ReadAll(io.LimitReader(gz, maxFrameSize))
		if err != nil {
			return nil, fmt.Errorf("rpc: gzip decompress: %w", err)
		}
		return out, nil
	default:
		return nil, fmt.Errorf("rpc: unsupported gRPC compression flag %d", compressed)
	}
}

// Unary executes a unary gRPC call.
func (c *Client) Unary(ctx context.Context, method string, req, resp proto.Message) error {
	payload, err := proto.Marshal(req)
	if err != nil {
		return fmt.Errorf("rpc: marshal %s: %w", method, err)
	}

	u := fmt.Sprintf("%s://%s%s", c.scheme, c.host, method)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, u, bytes.NewReader(EncodeFrame(payload)))
	if err != nil {
		return err
	}
	if err := c.applyHeaders(ctx, httpReq); err != nil {
		return err
	}

	httpResp, err := c.httpClient().Do(httpReq)
	if err != nil {
		return err
	}
	defer httpResp.Body.Close()

	if httpResp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(httpResp.Body, 4096))
		if st := checkGRPCStatus(httpResp.Header, httpResp.Trailer, httpResp.StatusCode); st != nil {
			return st
		}
		return &StatusError{
			Code:    CodeUnknown,
			HTTP:    httpResp.StatusCode,
			Message: strings.TrimSpace(string(body)),
		}
	}

	if st := checkGRPCStatus(httpResp.Header, nil, httpResp.StatusCode); st != nil {
		return st
	}

	br := bufio.NewReader(httpResp.Body)
	frame, err := ReadFrame(br)
	if err != nil {
		_, _ = io.Copy(io.Discard, br)
		if st := checkGRPCStatus(httpResp.Header, httpResp.Trailer, httpResp.StatusCode); st != nil {
			return st
		}
		if errors.Is(err, io.EOF) {
			return &StatusError{Code: CodeInternal, Message: "empty gRPC response stream without status"}
		}
		return fmt.Errorf("rpc: read response frame: %w", err)
	}
	if _, derr := io.Copy(io.Discard, br); derr != nil {
		if st := checkGRPCStatus(httpResp.Header, httpResp.Trailer, httpResp.StatusCode); st != nil {
			return st
		}
		return fmt.Errorf("rpc: drain response stream: %w", derr)
	}

	if st := checkGRPCStatus(httpResp.Header, httpResp.Trailer, httpResp.StatusCode); st != nil {
		return st
	}
	if !hasGRPCStatus(httpResp.Header, httpResp.Trailer) {
		return &StatusError{Code: CodeInternal, HTTP: httpResp.StatusCode, Message: "missing grpc-status trailer"}
	}
	if resp != nil {
		if err := proto.Unmarshal(frame, resp); err != nil {
			return fmt.Errorf("rpc: unmarshal %s: %w", method, err)
		}
	}
	return nil
}

type streamDialResult struct {
	resp *http.Response
	err  error
}

// Stream represents a bidirectional streaming gRPC call.
type Stream[Req proto.Message, Resp any, RespPtr interface {
	*Resp
	proto.Message
}] struct {
	pw         *io.PipeWriter
	dialCh     chan streamDialResult
	dialOnce   sync.Once
	resp       *http.Response
	br         *bufio.Reader
	dialErr    error
	sendMu     sync.Mutex
	closeMu    sync.Mutex
	closed     bool
	cancel     context.CancelFunc
	stopCancel func() bool
}

// OpenStream starts a bidirectional gRPC stream.
func OpenStream[Req proto.Message, Resp any, RespPtr interface {
	*Resp
	proto.Message
}](ctx context.Context, c *Client, method string) (*Stream[Req, Resp, RespPtr], error) {
	streamCtx, streamCancel := context.WithCancel(ctx)
	pr, pw := io.Pipe()
	u := fmt.Sprintf("%s://%s%s", c.scheme, c.host, method)
	httpReq, err := http.NewRequestWithContext(streamCtx, http.MethodPost, u, pr)
	if err != nil {
		streamCancel()
		_ = pw.Close()
		_ = pr.Close()
		return nil, err
	}
	if err := c.applyHeaders(streamCtx, httpReq); err != nil {
		streamCancel()
		_ = pw.Close()
		_ = pr.Close()
		return nil, err
	}

	hc := c.httpClient()
	ch := make(chan streamDialResult, 1)
	go func() {
		r, e := hc.Do(httpReq)
		ch <- streamDialResult{resp: r, err: e}
	}()

	st := &Stream[Req, Resp, RespPtr]{
		pw:     pw,
		dialCh: ch,
		cancel: streamCancel,
	}
	st.closeMu.Lock()
	st.stopCancel = context.AfterFunc(ctx, func() {
		_ = st.Close()
	})
	st.closeMu.Unlock()
	return st, nil
}

func (s *Stream[Req, Resp, RespPtr]) ensureResponse() error {
	s.dialOnce.Do(func() {
		res := <-s.dialCh
		if res.err != nil {
			s.dialErr = res.err
			return
		}
		s.resp = res.resp
		if s.resp.StatusCode != http.StatusOK {
			body, _ := io.ReadAll(io.LimitReader(s.resp.Body, 4096))
			_ = s.resp.Body.Close()
			if st := checkGRPCStatus(s.resp.Header, s.resp.Trailer, s.resp.StatusCode); st != nil {
				s.dialErr = st
				return
			}
			s.dialErr = &StatusError{
				Code:    CodeUnknown,
				HTTP:    s.resp.StatusCode,
				Message: strings.TrimSpace(string(body)),
			}
			return
		}
		if st := checkGRPCStatus(s.resp.Header, nil, s.resp.StatusCode); st != nil {
			_ = s.resp.Body.Close()
			s.dialErr = st
			return
		}
		s.br = bufio.NewReader(s.resp.Body)
	})
	return s.dialErr
}

// Send writes a protobuf request frame to the stream.
func (s *Stream[Req, Resp, RespPtr]) Send(msg Req) error {
	payload, err := proto.Marshal(msg)
	if err != nil {
		return err
	}
	s.sendMu.Lock()
	defer s.sendMu.Unlock()
	if err := WriteFrame(s.pw, payload); err != nil {
		// Surface the HTTP/gRPC response status if the pipe broke because the server rejected the stream.
		if derr := s.ensureResponse(); derr != nil {
			return derr
		}
		return err
	}
	return nil
}

// CloseSend closes the outbound half of the stream.
func (s *Stream[Req, Resp, RespPtr]) CloseSend() error {
	s.closeMu.Lock()
	defer s.closeMu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	return s.pw.Close()
}

// Close shuts down both outbound write pipe and inbound response body.
func (s *Stream[Req, Resp, RespPtr]) Close() error {
	s.closeMu.Lock()
	stop := s.stopCancel
	s.stopCancel = nil
	cancel := s.cancel
	s.cancel = nil
	s.closeMu.Unlock()
	if stop != nil {
		stop()
	}
	if cancel != nil {
		cancel()
	}
	err := s.CloseSend()
	s.dialOnce.Do(func() {
		select {
		case res := <-s.dialCh:
			if res.err != nil {
				s.dialErr = res.err
				return
			}
			s.resp = res.resp
		default:
			s.dialErr = context.Canceled
		}
	})
	if s.resp != nil && s.resp.Body != nil {
		_ = s.resp.Body.Close()
	}
	return err
}

// Recv reads and decodes the next response message from the stream.
// Returns io.EOF when the server closes the stream with grpc-status=0.
func (s *Stream[Req, Resp, RespPtr]) Recv() (*Resp, error) {
	if err := s.ensureResponse(); err != nil {
		return nil, err
	}
	frame, err := ReadFrame(s.br)
	if err != nil {
		if st := checkGRPCStatus(s.resp.Header, s.resp.Trailer, s.resp.StatusCode); st != nil {
			return nil, st
		}
		return nil, err
	}
	var out Resp
	var ptr RespPtr = &out
	if err := proto.Unmarshal(frame, ptr); err != nil {
		return nil, fmt.Errorf("rpc: unmarshal stream frame: %w", err)
	}
	return &out, nil
}

func hasGRPCStatus(header, trailer http.Header) bool {
	if trailer != nil && strings.TrimSpace(trailer.Get("Grpc-Status")) != "" {
		return true
	}
	if header != nil && strings.TrimSpace(header.Get("Grpc-Status")) != "" {
		return true
	}
	return false
}

func checkGRPCStatus(header, trailer http.Header, httpStatus int) error {
	raw := ""
	msg := ""
	if trailer != nil {
		raw = trailer.Get("Grpc-Status")
		msg = trailer.Get("Grpc-Message")
	}
	if raw == "" && header != nil {
		raw = header.Get("Grpc-Status")
		if msg == "" {
			msg = header.Get("Grpc-Message")
		}
	}
	if raw == "" {
		return nil
	}
	code, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil {
		return &StatusError{Code: CodeUnknown, HTTP: httpStatus, Message: raw}
	}
	if code == CodeOK {
		return nil
	}
	decoded, err := url.PathUnescape(msg)
	if err == nil {
		msg = decoded
	}
	return &StatusError{Code: code, HTTP: httpStatus, Message: msg}
}
