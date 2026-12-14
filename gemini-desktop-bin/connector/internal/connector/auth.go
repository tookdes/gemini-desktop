// Package connector coordinates auth, device registration, UDS IPC, and ExecuteRemoteTools sessions.
package connector

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"gemini-connector/internal/tools"
)

const (
	defaultClientID     = "681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j.apps.googleusercontent.com"
	defaultClientSecret = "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"
	authEndpoint        = "https://accounts.google.com/o/oauth2/v2/auth"
	tokenEndpoint       = "https://oauth2.googleapis.com/token"
	tokenRefreshMargin  = 60 * time.Second
	tokenRequestMinGap  = 5 * time.Second
)

// TokenSink stores the current shell-provided (or dev loopback) Bearer token.
type TokenSink struct {
	mu              sync.Mutex
	now             func() time.Time
	token           string
	expiresAt       time.Time
	accountKey      string
	signedIn        bool
	acctSeq         uint64
	setSeq          uint64
	changed         chan struct{}
	lastRequest     time.Time
	onTokenRequest  func()
	onAccountChange func(accountKey string, acctSeq uint64)
	onValidToken    func(reason string)
	log             *log.Logger
}

// NewTokenSink creates a TokenSink.
func NewTokenSink(logger *log.Logger) *TokenSink {
	if logger == nil {
		logger = log.Default()
	}
	return &TokenSink{
		now:     time.Now,
		changed: make(chan struct{}),
		log:     logger,
	}
}

// SetCallbacks wires event handlers for token requests, account switches, and token arrivals.
func (ts *TokenSink) SetCallbacks(onTokenReq func(), onAcctChange func(string, uint64), onValid func(string)) {
	ts.mu.Lock()
	ts.onTokenRequest = onTokenReq
	ts.onAccountChange = onAcctChange
	ts.onValidToken = onValid
	ts.mu.Unlock()
}

// Set updates the held token from a shell TOKEN command (or CLI seed).
func (ts *TokenSink) Set(accessToken string, expiresAtMs int64, accountKey string) {
	ts.mu.Lock()
	now := ts.now()
	wasValid := ts.isValidLocked(now)
	trimmedTok := strings.TrimSpace(accessToken)
	trimmedAcct := strings.TrimSpace(accountKey)

	if trimmedTok != "" && !tools.IsValidAccountKey(trimmedAcct) {
		ts.log.Printf("[connector] Token: rejecting bearer without valid non-PII account_key; treating as signed out.")
		trimmedTok = ""
	}

	var onAcct func(string, uint64)
	var onReq func()
	var onVal func(string)
	var validReason string
	var notifyAcct string
	var notifySeq uint64

	if trimmedTok == "" {
		wasSignedIn := ts.signedIn
		prevAcct := ts.accountKey
		ts.token = ""
		ts.expiresAt = time.Time{}
		ts.signedIn = false
		if prevAcct != "" {
			ts.accountKey = ""
			ts.acctSeq++
			onAcct = ts.onAccountChange
			notifyAcct = ""
			notifySeq = ts.acctSeq
		}
		if wasSignedIn {
			ts.log.Printf("[connector] Token: the app signed out; holding no token.")
		}
		ts.setSeq++
		close(ts.changed)
		ts.changed = make(chan struct{})
		ts.mu.Unlock()
		if onAcct != nil {
			onAcct(notifyAcct, notifySeq)
		}
		return
	}

	var exp time.Time
	if expiresAtMs > 0 {
		exp = time.UnixMilli(expiresAtMs).UTC()
	}
	expired := !exp.IsZero() && !exp.After(now.Add(tokenRefreshMargin))

	if trimmedAcct != ts.accountKey {
		ts.accountKey = trimmedAcct
		ts.acctSeq++
		onAcct = ts.onAccountChange
		notifyAcct = trimmedAcct
		notifySeq = ts.acctSeq
		validReason = "account_switch"
	} else if !wasValid {
		validReason = "token_available"
	}

	if expired {
		ts.token = ""
		ts.expiresAt = exp
		ts.signedIn = false
		ts.log.Printf("[connector] Token: received expired bearer from the app (expires %s); requesting refresh.", exp.Format(time.RFC3339))
		if now.Sub(ts.lastRequest) >= tokenRequestMinGap {
			ts.lastRequest = now
			onReq = ts.onTokenRequest
		}
	} else {
		ts.token = trimmedTok
		ts.expiresAt = exp
		ts.signedIn = true
		if exp.IsZero() {
			ts.log.Printf("[connector] Token: received from the app.")
		} else {
			ts.log.Printf("[connector] Token: received from the app (expires %s).", exp.Format(time.RFC3339))
		}
		if validReason != "" {
			onVal = ts.onValidToken
		}
	}

	ts.setSeq++
	close(ts.changed)
	ts.changed = make(chan struct{})
	ts.mu.Unlock()

	if onAcct != nil {
		onAcct(notifyAcct, notifySeq)
	}
	if onReq != nil {
		onReq()
	}
	if onVal != nil {
		onVal(validReason)
	}
}

// ClearAccount drops held credentials if they belong to accountKey.
func (ts *TokenSink) ClearAccount(accountKey string) {
	ts.mu.Lock()
	if ts.accountKey != accountKey {
		ts.mu.Unlock()
		return
	}
	ts.token = ""
	ts.expiresAt = time.Time{}
	ts.signedIn = false
	ts.accountKey = ""
	ts.acctSeq++
	seq := ts.acctSeq
	onAcct := ts.onAccountChange
	ts.setSeq++
	close(ts.changed)
	ts.changed = make(chan struct{})
	ts.mu.Unlock()

	if onAcct != nil {
		onAcct("", seq)
	}
}

// AccountKey returns the currently held account key (empty when signed out).
func (ts *TokenSink) AccountKey() string {
	ts.mu.Lock()
	defer ts.mu.Unlock()
	return ts.accountKey
}

// AcctSeq returns the monotonic account-switch sequence number (unchanged across same-account token refreshes).
func (ts *TokenSink) AcctSeq() uint64 {
	ts.mu.Lock()
	defer ts.mu.Unlock()
	return ts.acctSeq
}

// SetSeq returns the monotonic token/account mutation sequence number.
func (ts *TokenSink) SetSeq() uint64 {
	ts.mu.Lock()
	defer ts.mu.Unlock()
	return ts.setSeq
}

// MarkInvalidIfSeq atomically clears the bearer token only if setSeq still matches expectedSetSeq.
func (ts *TokenSink) MarkInvalidIfSeq(expectedSetSeq uint64) {
	ts.mu.Lock()
	if ts.setSeq != expectedSetSeq {
		ts.mu.Unlock()
		return
	}
	ts.token = ""
	ts.signedIn = false
	now := ts.now()
	var onReq func()
	if now.Sub(ts.lastRequest) >= tokenRequestMinGap {
		ts.lastRequest = now
		onReq = ts.onTokenRequest
	}
	ts.setSeq++
	close(ts.changed)
	ts.changed = make(chan struct{})
	ts.mu.Unlock()

	if onReq != nil {
		onReq()
	}
}

// MarkInvalid clears the current bearer token after an UNAUTHENTICATED RPC response
// and requests a fresh token from the shell.
func (ts *TokenSink) MarkInvalid() {
	ts.mu.Lock()
	ts.token = ""
	ts.signedIn = false
	now := ts.now()
	var onReq func()
	if now.Sub(ts.lastRequest) >= tokenRequestMinGap {
		ts.lastRequest = now
		onReq = ts.onTokenRequest
	}
	ts.setSeq++
	close(ts.changed)
	ts.changed = make(chan struct{})
	ts.mu.Unlock()

	if onReq != nil {
		onReq()
	}
}

// RequestRefreshIfExpired requests a token refresh from the shell when a previously
// signed-in account's held bearer has expired passively between operations.
func (ts *TokenSink) RequestRefreshIfExpired() {
	ts.mu.Lock()
	if !ts.signedIn && ts.accountKey == "" {
		ts.mu.Unlock()
		return
	}
	now := ts.now()
	if ts.isValidLocked(now) {
		ts.mu.Unlock()
		return
	}
	var onReq func()
	if now.Sub(ts.lastRequest) >= tokenRequestMinGap {
		ts.lastRequest = now
		onReq = ts.onTokenRequest
		ts.log.Printf("[connector] Token: held bearer expired; requesting refresh from shell.")
	}
	ts.mu.Unlock()

	if onReq != nil {
		onReq()
	}
}

// HasValidToken reports whether a non-empty, unexpired token is currently held.
func (ts *TokenSink) HasValidToken() bool {
	ts.mu.Lock()
	defer ts.mu.Unlock()
	return ts.isValidLocked(ts.now())
}

// State returns (accountKey, accountSeq, hasValidToken).
func (ts *TokenSink) State() (string, uint64, bool) {
	ts.mu.Lock()
	defer ts.mu.Unlock()
	return ts.accountKey, ts.acctSeq, ts.isValidLocked(ts.now())
}

func (ts *TokenSink) isValidLocked(now time.Time) bool {
	if !ts.signedIn || ts.token == "" {
		return false
	}
	if !ts.expiresAt.IsZero() && !ts.expiresAt.After(now.Add(15*time.Second)) {
		return false
	}
	return true
}

// A device operation may outlive the shell TOKEN that initiated it. Record
// identity, not the bearer, on dispatch and recheck it when signing the RPC.
type deviceAuth struct {
	accountKey      string
	acctSeq, setSeq uint64
}
type deviceAuthKey struct{}

var (
	errDeviceAccountChanged = errors.New("account-changed")
	errDeviceNotAuthorized  = errors.New("not-authorized")
)

func (ts *TokenSink) bindDeviceAuth(ctx context.Context, expected string) (context.Context, error) {
	ts.mu.Lock()
	owner := deviceAuth{ts.accountKey, ts.acctSeq, ts.setSeq}
	valid := ts.isValidLocked(ts.now())
	ts.mu.Unlock()
	if !valid {
		ts.RequestRefreshIfExpired()
		return nil, errDeviceNotAuthorized
	}
	// Older shells omit account_key. They still bind to the account at dispatch.
	if expected != "" && expected != owner.accountKey {
		return nil, errDeviceAccountChanged
	}
	return context.WithValue(ctx, deviceAuthKey{}, owner), nil
}

// AccessToken implements rpc.TokenProvider, waiting until a valid token arrives or ctx ends.
func (ts *TokenSink) AccessToken(ctx context.Context) (string, error) {
	if owner, bound := ctx.Value(deviceAuthKey{}).(deviceAuth); bound {
		ts.mu.Lock()
		defer ts.mu.Unlock()
		if ts.acctSeq != owner.acctSeq {
			return "", errDeviceAccountChanged
		}
		if !ts.isValidLocked(ts.now()) {
			return "", errDeviceNotAuthorized
		}
		return ts.token, nil
	}
	for {
		ts.mu.Lock()
		now := ts.now()
		if ts.isValidLocked(now) {
			tok := ts.token
			ts.mu.Unlock()
			return tok, nil
		}
		var onReq func()
		if now.Sub(ts.lastRequest) >= tokenRequestMinGap {
			ts.lastRequest = now
			onReq = ts.onTokenRequest
		}
		ch := ts.changed
		ts.mu.Unlock()

		if onReq != nil {
			onReq()
		}

		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-ch:
		}
	}
}

// AccessTokenForAccount waits for a valid bearer belonging specifically to accountKey.
// If accountKey is non-empty and the active account is signed out or switched to a
// different account, it returns tools.ErrAccountSignedOut instead of leaking another account's token.
func (ts *TokenSink) AccessTokenForAccount(ctx context.Context, accountKey string) (string, error) {
	want := strings.TrimSpace(accountKey)
	for {
		ts.mu.Lock()
		if want != "" && ts.accountKey != want {
			ts.mu.Unlock()
			return "", tools.ErrAccountSignedOut
		}
		now := ts.now()
		if ts.isValidLocked(now) {
			tok := ts.token
			ts.mu.Unlock()
			return tok, nil
		}
		var onReq func()
		if now.Sub(ts.lastRequest) >= tokenRequestMinGap {
			ts.lastRequest = now
			onReq = ts.onTokenRequest
		}
		ch := ts.changed
		ts.mu.Unlock()

		if onReq != nil {
			onReq()
		}

		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-ch:
		}
	}
}

// CachedOAuthToken stores loopback dev sign-in tokens in XDG state dir.
type CachedOAuthToken struct {
	AccessToken  string    `json:"access_token"`
	RefreshToken string    `json:"refresh_token,omitempty"`
	Expiry       time.Time `json:"expiry,omitempty"`
}

// RunLoopbackSignIn performs a local browser OAuth2 PKCE login for standalone debugging
// (`--dev_sign_in=loopback`) and caches tokens in stateDir/dev_token.json.
func RunLoopbackSignIn(ctx context.Context, stateDir string, logger *log.Logger) (*CachedOAuthToken, error) {
	if logger == nil {
		logger = log.Default()
	}
	cacheFile := filepath.Join(stateDir, "dev_token.json")
	if raw, err := os.ReadFile(cacheFile); err == nil {
		var tok CachedOAuthToken
		if json.Unmarshal(raw, &tok) == nil && tok.AccessToken != "" {
			if tok.Expiry.IsZero() || tok.Expiry.After(time.Now().Add(time.Minute)) {
				return &tok, nil
			}
			if tok.RefreshToken != "" {
				if refreshed, rerr := refreshOAuthToken(ctx, tok.RefreshToken); rerr == nil {
					_ = saveCachedToken(cacheFile, refreshed)
					return refreshed, nil
				}
			}
		}
	}

	verifier, err := randomBase64URL(32)
	if err != nil {
		return nil, err
	}
	state, err := randomBase64URL(16)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(sum[:])

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("loopback listen: %w", err)
	}
	defer ln.Close()

	redirectURI := fmt.Sprintf("http://127.0.0.1:%d/callback", ln.Addr().(*net.TCPAddr).Port)
	q := url.Values{
		"client_id":             {defaultClientID},
		"redirect_uri":          {redirectURI},
		"response_type":         {"code"},
		"scope":                 {"openid email profile https://www.googleapis.com/auth/bard.frontend https://www.googleapis.com/auth/drive"},
		"code_challenge":        {challenge},
		"code_challenge_method": {"S256"},
		"access_type":           {"offline"},
		"prompt":                {"consent"},
		"state":                 {state},
	}
	loginURL := authEndpoint + "?" + q.Encode()

	codeCh := make(chan string, 1)
	errCh := make(chan error, 1)
	mux := http.NewServeMux()
	mux.HandleFunc("/callback", func(w http.ResponseWriter, r *http.Request) {
		if e := r.URL.Query().Get("error"); e != "" {
			errCh <- fmt.Errorf("oauth error: %s", e)
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, "Sign-in failed: "+html.EscapeString(e))
			return
		}
		if r.URL.Query().Get("state") != state {
			errCh <- errors.New("oauth state mismatch")
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, "Invalid state.")
			return
		}
		code := r.URL.Query().Get("code")
		if code == "" {
			errCh <- errors.New("missing authorization code")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		_, _ = io.WriteString(w, "<html><body><h3>Gemini Connector signed in. You may close this tab.</h3></body></html>")
		codeCh <- code
	})

	srv := &http.Server{Handler: mux}
	go func() {
		if serr := srv.Serve(ln); serr != nil && !errors.Is(serr, http.ErrServerClosed) {
			errCh <- serr
		}
	}()
	defer srv.Shutdown(context.Background())

	logger.Printf("[connector] Open this URL to sign in: %s", loginURL)
	_ = exec.Command("xdg-open", loginURL).Start()

	var code string
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case err := <-errCh:
		return nil, err
	case code = <-codeCh:
	}

	tok, err := exchangeOAuthCode(ctx, code, verifier, redirectURI)
	if err != nil {
		return nil, err
	}
	_ = saveCachedToken(cacheFile, tok)
	return tok, nil
}

func exchangeOAuthCode(ctx context.Context, code, verifier, redirectURI string) (*CachedOAuthToken, error) {
	form := url.Values{
		"client_id":     {defaultClientID},
		"client_secret": {defaultClientSecret},
		"code":          {code},
		"code_verifier": {verifier},
		"grant_type":    {"authorization_code"},
		"redirect_uri":  {redirectURI},
	}
	return postTokenForm(ctx, form)
}

func refreshOAuthToken(ctx context.Context, refreshTok string) (*CachedOAuthToken, error) {
	form := url.Values{
		"client_id":     {defaultClientID},
		"client_secret": {defaultClientSecret},
		"refresh_token": {refreshTok},
		"grant_type":    {"refresh_token"},
	}
	tok, err := postTokenForm(ctx, form)
	if err != nil {
		return nil, err
	}
	if tok.RefreshToken == "" {
		tok.RefreshToken = refreshTok
	}
	return tok, nil
}

func postTokenForm(ctx context.Context, form url.Values) (*CachedOAuthToken, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, tokenEndpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := (&http.Client{Timeout: 15 * time.Second}).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("token endpoint http %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var parsed struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		ExpiresIn    int64  `json:"expires_in"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, err
	}
	if parsed.AccessToken == "" {
		return nil, errors.New("empty access_token in OAuth response")
	}
	var exp time.Time
	if parsed.ExpiresIn > 0 {
		exp = time.Now().Add(time.Duration(parsed.ExpiresIn) * time.Second).UTC()
	}
	return &CachedOAuthToken{
		AccessToken:  parsed.AccessToken,
		RefreshToken: parsed.RefreshToken,
		Expiry:       exp,
	}, nil
}

func saveCachedToken(path string, tok *CachedOAuthToken) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(tok, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o600)
}

func randomBase64URL(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}
