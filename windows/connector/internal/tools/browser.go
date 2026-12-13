package tools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	defaultBrowserCallTimeout  = 15 * time.Second
	defaultBrowserListLimit    = 30
	maxBrowserListLimit        = 200
	defaultBrowserSnapshotChar = 12000
	maxBrowserSnapshotChar     = 50000
	minBrowserSnapshotChar     = 500
	defaultBrowserFindLimit    = 20
	maxBrowserFindLimit        = 100
	maxBrowserFindPatternLen   = 200
	maxBrowserPatternLineChars = 2000
	defaultWaitForTimeoutMs    = 5000
	maxWaitForTimeoutMs        = 12000
	browserProbeCacheTTL       = 15 * time.Second
)

// BrowserConfig optionally persists browser CDP preferences under $XDG_CONFIG_HOME/gemini-desktop/browser.json.
type BrowserConfig struct {
	CDPURL            string `json:"cdpUrl,omitempty"`
	EnableScriptTools *bool  `json:"enableScriptTools,omitempty"`
	TimeoutSeconds    int    `json:"timeoutSeconds,omitempty"`
}

// DefaultBrowserConfigPath returns %APPDATA%\Gemini Enhanced\tasks\browser.json
// on Windows (or XDG_CONFIG_HOME / ~/.config fallback).
func DefaultBrowserConfigPath() (string, error) {
	if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
		return filepath.Join(appData, "Gemini Enhanced", "tasks", "browser.json"), nil
	}
	if cfgHome := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); cfgHome != "" {
		return filepath.Join(cfgHome, "gemini-desktop", "browser.json"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return "", errors.New("cannot determine user config directory")
	}
	return filepath.Join(home, ".config", "gemini-desktop", "browser.json"), nil
}

type pendingBrowserDialog struct {
	Type          string
	Message       string
	DefaultPrompt string
}

type cachedBrowserSnapshot struct {
	ID    string
	URL   string
	Title string
	Lines []string
}

type cdpTargetInfo struct {
	TargetID string `json:"targetId"`
	Type     string `json:"type"`
	Title    string `json:"title"`
	URL      string `json:"url"`
	Attached bool   `json:"attached"`
}

// BrowserManager bridges Gemini desktop_browser_tools_agent operations to Chrome/Cromite CDP.
type BrowserManager struct {
	explicitCDPURL string
	configPath     string
	enableScripts  bool
	forceEnabled   bool
	forceScripts   bool
	policy         *SandboxPolicyStore
	log            *log.Logger

	snapSeq atomic.Uint64

	mu           sync.Mutex
	client       *cdpClient
	sessions     map[string]string // targetID -> cdp sessionID
	sessToTarget map[string]string // cdp sessionID -> targetID
	currentPage  map[string]string // chatID -> targetID
	dialogs      map[string]*pendingBrowserDialog
	snapshots    map[string]*cachedBrowserSnapshot

	probeAt time.Time
	probeOK bool
}

// NewBrowserManager constructs a BrowserManager.
// If configPath is empty, DefaultBrowserConfigPath() is used; pass "none" to skip reading host config files in tests.
func NewBrowserManager(cdpURL string, enableScripts bool, configPath string, logger *log.Logger) *BrowserManager {
	if logger == nil {
		logger = log.Default()
	}
	cfgP := strings.TrimSpace(configPath)
	if cfgP == "" {
		if p, err := DefaultBrowserConfigPath(); err == nil {
			cfgP = p
		}
	} else if cfgP == "none" {
		cfgP = ""
	}
	return &BrowserManager{
		explicitCDPURL: strings.TrimSpace(cdpURL),
		configPath:     cfgP,
		enableScripts:  enableScripts,
		forceEnabled:   true,
		forceScripts:   enableScripts,
		log:            logger,
		sessions:       make(map[string]string),
		sessToTarget:   make(map[string]string),
		currentPage:    make(map[string]string),
		dialogs:        make(map[string]*pendingBrowserDialog),
		snapshots:      make(map[string]*cachedBrowserSnapshot),
	}
}

// SetPolicy attaches a SandboxPolicyStore controlling runtime browserTools and browserScriptTools toggles.
func (m *BrowserManager) SetPolicy(p *SandboxPolicyStore) {
	m.mu.Lock()
	m.policy = p
	m.forceEnabled = false
	m.mu.Unlock()
}

// SetForceFlags configures explicit CLI overrides (--enable_browser_tools / --enable_browser_script_tools).
func (m *BrowserManager) SetForceFlags(enableTools, enableScripts bool) {
	m.mu.Lock()
	m.forceEnabled = enableTools
	m.forceScripts = enableScripts
	m.mu.Unlock()
}

// ToolsEnabled reports whether built-in CDP browser tools are currently permitted.
func (m *BrowserManager) ToolsEnabled() bool {
	m.mu.Lock()
	force := m.forceEnabled
	p := m.policy
	m.mu.Unlock()
	if force {
		return true
	}
	if p != nil {
		return p.BrowserToolsEnabled()
	}
	return true
}

// ScriptsEnabled reports whether browser_evaluate_script is currently permitted.
func (m *BrowserManager) ScriptsEnabled() bool {
	return m.scriptsEnabled()
}

func (m *BrowserManager) ensureToolsEnabled() (ToolResult, bool) {
	if !m.ToolsEnabled() {
		return SoftError("Built-in browser tools (CDP) are disabled in Tasks settings."), false
	}
	return ToolResult{}, true
}

func (m *BrowserManager) loadFileConfig() BrowserConfig {
	if m.configPath == "" {
		return BrowserConfig{}
	}
	raw, err := os.ReadFile(m.configPath)
	if err != nil {
		return BrowserConfig{}
	}
	var cfg BrowserConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return BrowserConfig{}
	}
	return cfg
}

func (m *BrowserManager) effectiveCDPURL() string {
	if m.explicitCDPURL != "" {
		return m.explicitCDPURL
	}
	if envURL := strings.TrimSpace(os.Getenv("GEMINI_BROWSER_CDP_URL")); envURL != "" {
		return envURL
	}
	return strings.TrimSpace(m.loadFileConfig().CDPURL)
}

func (m *BrowserManager) scriptsEnabled() bool {
	if !m.ToolsEnabled() {
		return false
	}
	m.mu.Lock()
	forceScr := m.forceScripts
	p := m.policy
	m.mu.Unlock()
	if forceScr {
		return true
	}
	if p != nil {
		return p.BrowserScriptToolsEnabled()
	}
	if !m.enableScripts {
		return false
	}
	cfg := m.loadFileConfig()
	if cfg.EnableScriptTools != nil {
		return *cfg.EnableScriptTools
	}
	return true
}

func (m *BrowserManager) callTimeout() time.Duration {
	if cfg := m.loadFileConfig(); cfg.TimeoutSeconds > 0 {
		return time.Duration(cfg.TimeoutSeconds) * time.Second
	}
	return defaultBrowserCallTimeout
}

// Available reports whether a reachable Chrome/Cromite CDP endpoint exists (cached for 15s).
func (m *BrowserManager) Available() bool {
	m.mu.Lock()
	if m.client != nil && !m.client.isClosed() {
		m.mu.Unlock()
		return true
	}
	if time.Since(m.probeAt) < browserProbeCacheTTL {
		ok := m.probeOK
		m.mu.Unlock()
		return ok
	}
	m.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	_, err := resolveCDPWebSocketURL(ctx, m.effectiveCDPURL())
	ok := err == nil

	m.mu.Lock()
	m.probeAt = time.Now()
	m.probeOK = ok
	m.mu.Unlock()
	return ok
}

// InvalidateProbeCache clears the cached CDP reachability probe so the next
// Available() call probes immediately.
func (m *BrowserManager) InvalidateProbeCache() {
	m.mu.Lock()
	m.probeAt = time.Time{}
	m.probeOK = false
	m.mu.Unlock()
}

// StopChat clears per-chat browser page tracking without closing the user's browser.
func (m *BrowserManager) StopChat(chatID string) {
	chatKey := normalizeChatKey(chatID)
	m.mu.Lock()
	delete(m.currentPage, chatKey)
	m.mu.Unlock()
}

// CloseAll closes the CDP WebSocket client cleanly.
func (m *BrowserManager) CloseAll() {
	m.mu.Lock()
	c := m.client
	m.client = nil
	clear(m.sessions)
	clear(m.sessToTarget)
	clear(m.currentPage)
	clear(m.dialogs)
	clear(m.snapshots)
	m.mu.Unlock()
	if c != nil {
		_ = c.Close()
	}
}

func (m *BrowserManager) getClient(ctx context.Context) (*cdpClient, error) {
	m.mu.Lock()
	if m.client != nil && !m.client.isClosed() {
		c := m.client
		m.mu.Unlock()
		return c, nil
	}
	stale := m.client
	m.client = nil
	clear(m.sessions)
	clear(m.sessToTarget)
	m.mu.Unlock()

	if stale != nil {
		_ = stale.Close()
	}

	wsURL, err := resolveCDPWebSocketURL(ctx, m.effectiveCDPURL())
	if err != nil {
		m.mu.Lock()
		m.probeAt = time.Now()
		m.probeOK = false
		m.mu.Unlock()
		return nil, err
	}

	c, err := dialCDPClient(ctx, wsURL, m.log, m.handleCDPEvent)
	if err != nil {
		m.mu.Lock()
		m.probeAt = time.Now()
		m.probeOK = false
		m.mu.Unlock()
		return nil, fmt.Errorf("connect CDP %s: %w", wsURL, err)
	}

	m.mu.Lock()
	if m.client != nil && !m.client.isClosed() {
		existing := m.client
		m.mu.Unlock()
		_ = c.Close()
		return existing, nil
	}
	m.client = c
	m.probeAt = time.Now()
	m.probeOK = true
	m.mu.Unlock()
	return c, nil
}

func (m *BrowserManager) handleCDPEvent(sessionID, method string, params json.RawMessage) {
	m.mu.Lock()
	targetID := m.sessToTarget[sessionID]
	defer m.mu.Unlock()

	switch method {
	case "Page.javascriptDialogOpening":
		if targetID == "" {
			return
		}
		var ev struct {
			Type          string `json:"type"`
			Message       string `json:"message"`
			DefaultPrompt string `json:"defaultPrompt"`
		}
		if json.Unmarshal(params, &ev) == nil {
			m.dialogs[targetID] = &pendingBrowserDialog{
				Type:          ev.Type,
				Message:       ev.Message,
				DefaultPrompt: ev.DefaultPrompt,
			}
		}
	case "Page.javascriptDialogClosed":
		if targetID != "" {
			delete(m.dialogs, targetID)
		}
	case "Page.frameNavigated":
		if targetID == "" {
			return
		}
		var ev struct {
			Frame struct {
				ParentID string `json:"parentId"`
			} `json:"frame"`
		}
		if json.Unmarshal(params, &ev) == nil && ev.Frame.ParentID == "" {
			delete(m.snapshots, targetID)
		}
	case "Target.targetDestroyed":
		var ev struct {
			TargetID string `json:"targetId"`
		}
		if json.Unmarshal(params, &ev) == nil && ev.TargetID != "" {
			if sid, ok := m.sessions[ev.TargetID]; ok {
				delete(m.sessToTarget, sid)
			}
			delete(m.sessions, ev.TargetID)
			delete(m.dialogs, ev.TargetID)
			delete(m.snapshots, ev.TargetID)
			for chat, cur := range m.currentPage {
				if cur == ev.TargetID {
					delete(m.currentPage, chat)
				}
			}
		}
	}
}

func stripTargetPrefix(raw string) string {
	s := strings.TrimSpace(raw)
	for _, prefix := range []string{"in_app:", "cua_extension:", "user_browser:"} {
		if strings.HasPrefix(s, prefix) {
			return strings.TrimPrefix(s, prefix)
		}
	}
	return s
}

func validateBrowserHTTPURL(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", errors.New("url is required")
	}
	u, err := url.Parse(s)
	if err != nil {
		return "", fmt.Errorf("invalid url %q: %w", s, err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", fmt.Errorf("only http:// and https:// URLs are allowed (got %q)", u.Scheme)
	}
	if u.Host == "" {
		return "", fmt.Errorf("url %q must include a host", s)
	}
	return s, nil
}

func (m *BrowserManager) listPageTargets(ctx context.Context, client *cdpClient) ([]cdpTargetInfo, error) {
	var res struct {
		TargetInfos []cdpTargetInfo `json:"targetInfos"`
	}
	if err := client.Call(ctx, "", "Target.getTargets", map[string]any{}, &res); err != nil {
		return nil, err
	}
	var pages []cdpTargetInfo
	for _, ti := range res.TargetInfos {
		if ti.Type != "page" {
			continue
		}
		if strings.HasPrefix(ti.URL, "devtools://") {
			continue
		}
		pages = append(pages, ti)
	}
	return pages, nil
}

func (m *BrowserManager) resolveTargetID(ctx context.Context, client *cdpClient, chatID, rawPageID string) (string, error) {
	chatKey := normalizeChatKey(chatID)
	pid := stripTargetPrefix(rawPageID)

	pages, err := m.listPageTargets(ctx, client)
	if err != nil {
		return "", err
	}
	if pid == "" {
		m.mu.Lock()
		pid = m.currentPage[chatKey]
		m.mu.Unlock()
	}
	if pid != "" {
		for _, p := range pages {
			if p.TargetID == pid {
				m.mu.Lock()
				m.currentPage[chatKey] = pid
				m.mu.Unlock()
				return pid, nil
			}
		}
		return "", fmt.Errorf("unknown or closed page_id %q; call browser_list_pages to inspect open tabs", pid)
	}
	if len(pages) == 0 {
		return "", errors.New("no open browser tabs found; call browser_new_page first")
	}
	pid = pages[0].TargetID
	m.mu.Lock()
	m.currentPage[chatKey] = pid
	m.mu.Unlock()
	return pid, nil
}

func (m *BrowserManager) ensureSession(ctx context.Context, client *cdpClient, targetID string) (string, error) {
	m.mu.Lock()
	sid := m.sessions[targetID]
	m.mu.Unlock()
	if sid != "" {
		return sid, nil
	}

	var attachRes struct {
		SessionID string `json:"sessionId"`
	}
	if err := client.Call(ctx, "", "Target.attachToTarget", map[string]any{
		"targetId": targetID,
		"flatten":  true,
	}, &attachRes); err != nil {
		return "", err
	}
	if attachRes.SessionID == "" {
		return "", fmt.Errorf("empty CDP sessionId for target %s", targetID)
	}
	sid = attachRes.SessionID

	m.mu.Lock()
	m.sessions[targetID] = sid
	m.sessToTarget[sid] = targetID
	m.mu.Unlock()

	_ = client.Call(ctx, sid, "Page.enable", map[string]any{}, nil)
	_ = client.Call(ctx, sid, "Runtime.enable", map[string]any{}, nil)
	return sid, nil
}

func (m *BrowserManager) dropSession(targetID string) {
	m.mu.Lock()
	if sid, ok := m.sessions[targetID]; ok {
		delete(m.sessToTarget, sid)
		delete(m.sessions, targetID)
	}
	m.mu.Unlock()
}

func (m *BrowserManager) checkPendingDialog(targetID string) error {
	m.mu.Lock()
	dlg := m.dialogs[targetID]
	m.mu.Unlock()
	if dlg == nil {
		return nil
	}
	return fmt.Errorf("a JavaScript %s dialog (%q) is blocking the page; call browser_handle_dialog first, then retry", dlg.Type, dlg.Message)
}

func (m *BrowserManager) evalJS(ctx context.Context, client *cdpClient, sessionID, expr string, out any) error {
	var res struct {
		Result struct {
			Type        string `json:"type"`
			Subtype     string `json:"subtype"`
			Value       any    `json:"value"`
			Description string `json:"description"`
		} `json:"result"`
		ExceptionDetails *struct {
			Text      string `json:"text"`
			Exception *struct {
				Description string `json:"description"`
			} `json:"exception"`
		} `json:"exceptionDetails"`
	}
	if err := client.Call(ctx, sessionID, "Runtime.evaluate", map[string]any{
		"expression":    expr,
		"awaitPromise":  true,
		"returnByValue": true,
	}, &res); err != nil {
		return err
	}
	if res.ExceptionDetails != nil {
		msg := res.ExceptionDetails.Text
		if res.ExceptionDetails.Exception != nil && res.ExceptionDetails.Exception.Description != "" {
			msg = res.ExceptionDetails.Exception.Description
		}
		if msg == "" {
			msg = "JavaScript evaluation threw an exception"
		}
		return errors.New(msg)
	}
	if out != nil {
		b, err := json.Marshal(res.Result.Value)
		if err != nil {
			return err
		}
		return json.Unmarshal(b, out)
	}
	return nil
}

func (m *BrowserManager) getPageURLTitle(ctx context.Context, client *cdpClient, sessionID string) (string, string) {
	var info struct {
		URL   string `json:"url"`
		Title string `json:"title"`
	}
	_ = m.evalJS(ctx, client, sessionID, `({url: location.href, title: document.title || ""})`, &info)
	return info.URL, info.Title
}

func (m *BrowserManager) waitDocumentReady(ctx context.Context, client *cdpClient, sessionID string, maxWait time.Duration) {
	deadline := time.Now().Add(maxWait)
	for time.Now().Before(deadline) {
		var ready string
		if err := m.evalJS(ctx, client, sessionID, `document.readyState`, &ready); err == nil {
			if ready == "complete" || ready == "interactive" {
				return
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(120 * time.Millisecond):
		}
	}
}

func (m *BrowserManager) withPageSession(ctx context.Context, chatID, rawPageID string) (*cdpClient, string, string, error) {
	if !m.ToolsEnabled() {
		return nil, "", "", errors.New("built-in browser tools (CDP) are disabled in Tasks settings")
	}
	client, err := m.getClient(ctx)
	if err != nil {
		return nil, "", "", err
	}
	targetID, err := m.resolveTargetID(ctx, client, chatID, rawPageID)
	if err != nil {
		return nil, "", "", err
	}
	sid, err := m.ensureSession(ctx, client, targetID)
	if err != nil {
		m.dropSession(targetID)
		sid, err = m.ensureSession(ctx, client, targetID)
		if err != nil {
			return nil, "", "", err
		}
	}
	return client, targetID, sid, nil
}

func (m *BrowserManager) invalidateSnapshot(targetID string) {
	m.mu.Lock()
	delete(m.snapshots, targetID)
	m.mu.Unlock()
}

// ListPages implements browser_list_pages.
func (m *BrowserManager) ListPages(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	if errRes, ok := m.ensureToolsEnabled(); !ok {
		return errRes
	}
	limit, hasLimit := ArgInt(args, "limit")
	if !hasLimit || limit <= 0 {
		limit = defaultBrowserListLimit
	}
	if limit > maxBrowserListLimit {
		limit = maxBrowserListLimit
	}

	callCtx, cancel := context.WithTimeout(ctx, m.callTimeout())
	defer cancel()

	client, err := m.getClient(callCtx)
	if err != nil {
		return SoftError("Browser CDP unavailable: %v", err)
	}
	pages, err := m.listPageTargets(callCtx, client)
	if err != nil {
		return SoftError("browser_list_pages failed: %v", err)
	}

	chatKey := normalizeChatKey(execCtx.ChatID)
	m.mu.Lock()
	selectedID := m.currentPage[chatKey]
	m.mu.Unlock()
	if selectedID == "" && len(pages) > 0 {
		selectedID = pages[0].TargetID
	}

	ordered := make([]cdpTargetInfo, 0, len(pages))
	if selectedID != "" {
		for _, p := range pages {
			if p.TargetID == selectedID {
				ordered = append(ordered, p)
				break
			}
		}
	}
	for _, p := range pages {
		if p.TargetID != selectedID {
			ordered = append(ordered, p)
		}
	}

	total := len(ordered)
	omitted := 0
	if total > limit {
		omitted = total - limit
		ordered = ordered[:limit]
	}

	var lines []string
	pageList := make([]map[string]any, 0, len(ordered))
	for _, p := range ordered {
		selected := p.TargetID == selectedID
		marker := ""
		if selected {
			marker = " [selected]"
		}
		lines = append(lines, fmt.Sprintf("%s%s | %s | %s", p.TargetID, marker, p.Title, p.URL))
		pageList = append(pageList, map[string]any{
			"page_id":  p.TargetID,
			"title":    p.Title,
			"url":      p.URL,
			"selected": selected,
		})
	}
	if omitted > 0 {
		lines = append(lines, fmt.Sprintf("[%d more tabs not shown]", omitted))
	}

	return ToolResult{Data: map[string]any{
		"output":           strings.Join(lines, "\n"),
		"pages":            pageList,
		"selected_page_id": selectedID,
		"total":            total,
	}}
}

// NewPage implements browser_new_page.
func (m *BrowserManager) NewPage(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	if errRes, ok := m.ensureToolsEnabled(); !ok {
		return errRes
	}
	rawURL, _ := ArgString(args, "url")
	validURL, err := validateBrowserHTTPURL(rawURL)
	if err != nil {
		return SoftError("%v", err)
	}
	background, _ := ArgBool(args, "background")

	callCtx, cancel := context.WithTimeout(ctx, m.callTimeout())
	defer cancel()

	client, err := m.getClient(callCtx)
	if err != nil {
		return SoftError("Browser CDP unavailable: %v", err)
	}
	var createRes struct {
		TargetID string `json:"targetId"`
	}
	if err := client.Call(callCtx, "", "Target.createTarget", map[string]any{
		"url":        validURL,
		"background": background,
	}, &createRes); err != nil {
		return SoftError("browser_new_page failed: %v", err)
	}

	chatKey := normalizeChatKey(execCtx.ChatID)
	m.mu.Lock()
	m.currentPage[chatKey] = createRes.TargetID
	m.mu.Unlock()

	sid, err := m.ensureSession(callCtx, client, createRes.TargetID)
	var finalURL, title string = validURL, ""
	if err == nil {
		m.waitDocumentReady(callCtx, client, sid, 4*time.Second)
		u, t := m.getPageURLTitle(callCtx, client, sid)
		if u != "" {
			finalURL = u
		}
		title = t
	}
	return ToolResult{Data: map[string]any{
		"page_id": createRes.TargetID,
		"url":     finalURL,
		"title":   title,
	}}
}

// SelectPage implements browser_select_page.
func (m *BrowserManager) SelectPage(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	if errRes, ok := m.ensureToolsEnabled(); !ok {
		return errRes
	}
	rawID, ok := ArgString(args, "page_id")
	if !ok || strings.TrimSpace(rawID) == "" {
		return SoftError("Missing required parameter: page_id")
	}
	bringToFront := true
	if b, has := ArgBool(args, "bring_to_front"); has {
		bringToFront = b
	}

	callCtx, cancel := context.WithTimeout(ctx, m.callTimeout())
	defer cancel()

	client, err := m.getClient(callCtx)
	if err != nil {
		return SoftError("Browser CDP unavailable: %v", err)
	}
	targetID, err := m.resolveTargetID(callCtx, client, execCtx.ChatID, rawID)
	if err != nil {
		return SoftError("%v", err)
	}
	if bringToFront {
		if err := client.Call(callCtx, "", "Target.activateTarget", map[string]any{
			"targetId": targetID,
		}, nil); err != nil {
			return SoftError("browser_select_page failed: %v", err)
		}
	}

	pages, _ := m.listPageTargets(callCtx, client)
	var u, title string
	for _, p := range pages {
		if p.TargetID == targetID {
			u = p.URL
			title = p.Title
			break
		}
	}
	return ToolResult{Data: map[string]any{
		"page_id": targetID,
		"url":     u,
		"title":   title,
	}}
}

// Navigate implements browser_navigate.
func (m *BrowserManager) Navigate(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	if errRes, ok := m.ensureToolsEnabled(); !ok {
		return errRes
	}
	navType, _ := ArgString(args, "type")
	navType = strings.ToLower(strings.TrimSpace(navType))
	if navType == "" {
		navType = "url"
	}
	rawPageID, _ := ArgString(args, "page_id")
	ignoreCache, _ := ArgBool(args, "ignore_cache")

	if navType == "url" {
		rawURL, _ := ArgString(args, "url")
		validURL, err := validateBrowserHTTPURL(rawURL)
		if err != nil {
			return SoftError("%v", err)
		}
		chatKey := normalizeChatKey(execCtx.ChatID)
		m.mu.Lock()
		hasCurrent := m.currentPage[chatKey] != ""
		m.mu.Unlock()
		if strings.TrimSpace(rawPageID) == "" && !hasCurrent {
			return m.NewPage(ctx, execCtx, map[string]any{"url": validURL})
		}

		callCtx, cancel := context.WithTimeout(ctx, m.callTimeout())
		defer cancel()
		client, targetID, sid, err := m.withPageSession(callCtx, execCtx.ChatID, rawPageID)
		if err != nil {
			return SoftError("browser_navigate failed: %v", err)
		}
		if err := m.checkPendingDialog(targetID); err != nil {
			return SoftError("%v", err)
		}
		var navRes struct {
			ErrorText string `json:"errorText"`
		}
		if err := client.Call(callCtx, sid, "Page.navigate", map[string]any{"url": validURL}, &navRes); err != nil {
			return SoftError("browser_navigate failed: %v", err)
		}
		if navRes.ErrorText != "" {
			return SoftError("browser_navigate failed: %s", navRes.ErrorText)
		}
		m.invalidateSnapshot(targetID)
		m.waitDocumentReady(callCtx, client, sid, 4*time.Second)
		u, t := m.getPageURLTitle(callCtx, client, sid)
		if u == "" {
			u = validURL
		}
		return ToolResult{Data: map[string]any{
			"page_id": targetID,
			"url":     u,
			"title":   t,
		}}
	}

	callCtx, cancel := context.WithTimeout(ctx, m.callTimeout())
	defer cancel()
	client, targetID, sid, err := m.withPageSession(callCtx, execCtx.ChatID, rawPageID)
	if err != nil {
		return SoftError("browser_navigate failed: %v", err)
	}
	if err := m.checkPendingDialog(targetID); err != nil {
		return SoftError("%v", err)
	}

	switch navType {
	case "back", "forward":
		var hist struct {
			CurrentIndex int `json:"currentIndex"`
			Entries      []struct {
				ID int `json:"id"`
			} `json:"entries"`
		}
		if err := client.Call(callCtx, sid, "Page.getNavigationHistory", map[string]any{}, &hist); err != nil {
			return SoftError("browser_navigate (%s) failed: %v", navType, err)
		}
		nextIdx := hist.CurrentIndex - 1
		if navType == "forward" {
			nextIdx = hist.CurrentIndex + 1
		}
		if nextIdx < 0 || nextIdx >= len(hist.Entries) {
			return SoftError("Cannot navigate %s: no history entry available.", navType)
		}
		if err := client.Call(callCtx, sid, "Page.navigateToHistoryEntry", map[string]any{
			"entryId": hist.Entries[nextIdx].ID,
		}, nil); err != nil {
			return SoftError("browser_navigate (%s) failed: %v", navType, err)
		}
	case "reload":
		if err := client.Call(callCtx, sid, "Page.reload", map[string]any{
			"ignoreCache": ignoreCache,
		}, nil); err != nil {
			return SoftError("browser_navigate (reload) failed: %v", err)
		}
	default:
		return SoftError("Invalid navigate type %q: expected url, back, forward, or reload", navType)
	}

	m.invalidateSnapshot(targetID)
	m.waitDocumentReady(callCtx, client, sid, 4*time.Second)
	u, t := m.getPageURLTitle(callCtx, client, sid)
	return ToolResult{Data: map[string]any{
		"page_id": targetID,
		"url":     u,
		"title":   t,
	}}
}

// Snapshot implements browser_snapshot.
func (m *BrowserManager) Snapshot(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	if errRes, ok := m.ensureToolsEnabled(); !ok {
		return errRes
	}
	rawPageID, _ := ArgString(args, "page_id")
	scope, hasScope := ArgString(args, "scope")
	filter, hasFilter := ArgString(args, "filter")
	verbose, hasVerbose := ArgBool(args, "verbose")
	snapshotID, hasSnapID := ArgString(args, "snapshot_id")
	startLine, hasStart := ArgInt(args, "start_line")
	endLine, hasEnd := ArgInt(args, "end_line")
	maxChars, hasMax := ArgInt(args, "max_chars")

	if !hasMax || maxChars <= 0 {
		maxChars = defaultBrowserSnapshotChar
	}
	if maxChars < minBrowserSnapshotChar {
		maxChars = minBrowserSnapshotChar
	}
	if maxChars > maxBrowserSnapshotChar {
		maxChars = maxBrowserSnapshotChar
	}

	readingCached := (hasSnapID && strings.TrimSpace(snapshotID) != "") || hasStart || hasEnd
	if readingCached && (hasScope || hasFilter || hasVerbose) {
		return SoftError("snapshot_id/start_line/end_line cannot be combined with scope, filter, or verbose")
	}

	callCtx, cancel := context.WithTimeout(ctx, m.callTimeout())
	defer cancel()

	client, targetID, sid, err := m.withPageSession(callCtx, execCtx.ChatID, rawPageID)
	if err != nil {
		return SoftError("browser_snapshot failed: %v", err)
	}

	if readingCached {
		m.mu.Lock()
		cached := m.snapshots[targetID]
		m.mu.Unlock()
		if cached == nil || (hasSnapID && strings.TrimSpace(snapshotID) != "" && cached.ID != strings.TrimSpace(snapshotID)) {
			return ToolResult{Data: map[string]any{
				"error":                "Snapshot is stale because the page changed. Take a new browser_snapshot.",
				"extension_error_code": "stale_snapshot",
			}}
		}
		return formatSnapshotSlice(cached, targetID, startLine, endLine, maxChars)
	}

	if err := m.checkPendingDialog(targetID); err != nil {
		return SoftError("%v", err)
	}

	if scope == "" {
		scope = "viewport"
	} else {
		if scope != "viewport" && scope != "full" && !strings.HasPrefix(scope, "uid:") {
			return SoftError("Invalid scope %q: expected viewport, full, or uid:<id>", scope)
		}
		if strings.HasPrefix(scope, "uid:") && strings.TrimSpace(strings.TrimPrefix(scope, "uid:")) == "" {
			return SoftError("scope uid: requires an element uid, e.g. uid:s1_3")
		}
	}
	if filter == "" {
		filter = "all"
	} else if filter != "all" && filter != "interactive" {
		return SoftError("Invalid filter %q: expected all or interactive", filter)
	}

	snap, err := m.captureSnapshot(callCtx, client, targetID, sid, scope, filter, verbose)
	if err != nil {
		return SoftError("browser_snapshot failed: %v", err)
	}
	return formatSnapshotSlice(snap, targetID, 1, 0, maxChars)
}

func (m *BrowserManager) captureSnapshot(ctx context.Context, client *cdpClient, targetID, sessionID, scope, filter string, verbose bool) (*cachedBrowserSnapshot, error) {
	snapID := fmt.Sprintf("s%d", m.snapSeq.Add(1))
	paramsJSON, _ := json.Marshal(map[string]any{
		"snapshotId": snapID,
		"scope":      scope,
		"filter":     filter,
		"verbose":    verbose,
	})
	expr := fmt.Sprintf("(%s)(%s)", browserSnapshotJS, string(paramsJSON))
	var res struct {
		URL   string   `json:"url"`
		Title string   `json:"title"`
		Error string   `json:"error"`
		Lines []string `json:"lines"`
	}
	if err := m.evalJS(ctx, client, sessionID, expr, &res); err != nil {
		return nil, err
	}
	if res.Error != "" {
		return nil, errors.New(res.Error)
	}
	snap := &cachedBrowserSnapshot{
		ID:    snapID,
		URL:   res.URL,
		Title: res.Title,
		Lines: res.Lines,
	}
	m.mu.Lock()
	m.snapshots[targetID] = snap
	m.mu.Unlock()
	return snap, nil
}

func formatSnapshotSlice(snap *cachedBrowserSnapshot, targetID string, startLine, endLine, maxChars int) ToolResult {
	total := len(snap.Lines)
	if startLine < 1 {
		startLine = 1
	}
	if total == 0 {
		out := fmt.Sprintf("snapshot_id=%s url=%s title=%q (no lines of 0)", snap.ID, snap.URL, snap.Title)
		return ToolResult{Data: map[string]any{
			"snapshot_id": snap.ID,
			"page_id":     targetID,
			"url":         snap.URL,
			"title":       snap.Title,
			"snapshot":    out,
			"start_line":  1,
			"end_line":    0,
			"total_lines": 0,
		}}
	}
	if startLine > total {
		return SoftError("start_line %d exceeds snapshot line count %d", startLine, total)
	}
	if endLine <= 0 || endLine > total {
		endLine = total
	}
	if endLine < startLine {
		return SoftError("end_line (%d) must be >= start_line (%d)", endLine, startLine)
	}

	var shown []string
	chars := 0
	actualEnd := startLine - 1
	for ln := startLine; ln <= endLine; ln++ {
		line := snap.Lines[ln-1]
		if len(shown) > 0 && chars+len(line)+1 > maxChars {
			break
		}
		shown = append(shown, line)
		chars += len(line) + 1
		actualEnd = ln
	}

	header := fmt.Sprintf("snapshot_id=%s url=%s title=%q (lines %d-%d of %d)", snap.ID, snap.URL, snap.Title, startLine, actualEnd, total)
	var b strings.Builder
	b.WriteString(header)
	b.WriteByte('\n')
	for _, line := range shown {
		b.WriteString(line)
		b.WriteByte('\n')
	}
	if actualEnd < total {
		fmt.Fprintf(&b, "[lines %d-%d not shown. Read on with browser_snapshot(snapshot_id=%q, start_line=%d), or search all lines with browser_find(by=\"pattern\", query=...).]",
			actualEnd+1, total, snap.ID, actualEnd+1)
	}

	return ToolResult{Data: map[string]any{
		"snapshot_id": snap.ID,
		"page_id":     targetID,
		"url":         snap.URL,
		"title":       snap.Title,
		"snapshot":    strings.TrimRight(b.String(), "\n"),
		"start_line":  startLine,
		"end_line":    actualEnd,
		"total_lines": total,
	}}
}

// Find implements browser_find.
func (m *BrowserManager) Find(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	query, ok := ArgString(args, "query")
	if !ok || query == "" {
		return SoftError("Missing required parameter: query")
	}
	by, _ := ArgString(args, "by")
	by = strings.ToLower(strings.TrimSpace(by))
	if by == "" {
		by = "text"
	}
	if by != "text" && by != "role" && by != "selector" && by != "pattern" {
		return SoftError("Parameter 'by' must be 'text', 'role', 'selector', or 'pattern'")
	}

	rawPageID, _ := ArgString(args, "page_id")
	snapID, hasSnapID := ArgString(args, "snapshot_id")
	if hasSnapID && strings.TrimSpace(snapID) != "" && by != "pattern" {
		return SoftError("snapshot_id applies only to by=\"pattern\"")
	}
	limit, hasLimit := ArgInt(args, "limit")
	if !hasLimit || limit <= 0 {
		limit = defaultBrowserFindLimit
	}
	if limit > maxBrowserFindLimit {
		limit = maxBrowserFindLimit
	}

	callCtx, cancel := context.WithTimeout(ctx, m.callTimeout())
	defer cancel()

	client, targetID, sid, err := m.withPageSession(callCtx, execCtx.ChatID, rawPageID)
	if err != nil {
		return SoftError("browser_find failed: %v", err)
	}
	if err := m.checkPendingDialog(targetID); err != nil {
		return SoftError("%v", err)
	}

	if by == "pattern" {
		if len(query) > maxBrowserFindPatternLen {
			return SoftError("query pattern exceeds %d characters", maxBrowserFindPatternLen)
		}
		re, err := regexp.Compile("(?i)" + query)
		if err != nil {
			return SoftError("Invalid pattern: %v", err)
		}

		m.mu.Lock()
		cached := m.snapshots[targetID]
		m.mu.Unlock()
		if hasSnapID && strings.TrimSpace(snapID) != "" {
			if cached == nil || cached.ID != strings.TrimSpace(snapID) {
				return ToolResult{Data: map[string]any{
					"error":                "Snapshot is stale because the page changed. Take a new browser_snapshot.",
					"extension_error_code": "stale_snapshot",
				}}
			}
		} else if cached == nil {
			cached, err = m.captureSnapshot(callCtx, client, targetID, sid, "full", "all", false)
			if err != nil {
				return SoftError("browser_find failed: %v", err)
			}
		}

		var hits []string
		totalMatches := 0
		for idx, line := range cached.Lines {
			searchable := line
			if len(searchable) > maxBrowserPatternLineChars {
				searchable = searchable[:maxBrowserPatternLineChars]
			}
			if re.MatchString(searchable) {
				totalMatches++
				if len(hits) < limit {
					hits = append(hits, fmt.Sprintf("%d: %s", idx+1, line))
				}
			}
		}
		return ToolResult{Data: map[string]any{
			"page_id":       targetID,
			"snapshot_id":   cached.ID,
			"by":            by,
			"query":         query,
			"matches":       hitsOrEmpty(hits),
			"output":        strings.Join(hits, "\n"),
			"match_count":   len(hits),
			"total_matches": totalMatches,
		}}
	}

	paramsJSON, _ := json.Marshal(map[string]any{
		"query": query,
		"by":    by,
		"limit": limit,
	})
	expr := fmt.Sprintf("(%s)(%s)", browserFindJS, string(paramsJSON))
	var res struct {
		Matches      []string `json:"matches"`
		TotalMatches int      `json:"totalMatches"`
		Error        string   `json:"error"`
	}
	if err := m.evalJS(callCtx, client, sid, expr, &res); err != nil {
		return SoftError("browser_find failed: %v", err)
	}
	if res.Error != "" {
		return SoftError("browser_find failed: %s", res.Error)
	}
	return ToolResult{Data: map[string]any{
		"page_id":       targetID,
		"by":            by,
		"query":         query,
		"matches":       hitsOrEmpty(res.Matches),
		"output":        strings.Join(res.Matches, "\n"),
		"match_count":   len(res.Matches),
		"total_matches": res.TotalMatches,
	}}
}

func hitsOrEmpty(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// Scroll implements browser_scroll.
func (m *BrowserManager) Scroll(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	rawPageID, _ := ArgString(args, "page_id")
	uid, _ := ArgString(args, "uid")
	direction, _ := ArgString(args, "direction")
	amount, _ := ArgString(args, "amount")
	includeSnap, _ := ArgBool(args, "include_snapshot")

	if direction == "" {
		direction = "down"
	}
	if amount == "" {
		amount = "page"
	}

	callCtx, cancel := context.WithTimeout(ctx, m.callTimeout())
	defer cancel()

	client, targetID, sid, err := m.withPageSession(callCtx, execCtx.ChatID, rawPageID)
	if err != nil {
		return SoftError("browser_scroll failed: %v", err)
	}
	if err := m.checkPendingDialog(targetID); err != nil {
		return SoftError("%v", err)
	}

	paramsJSON, _ := json.Marshal(map[string]any{
		"uid":       uid,
		"direction": strings.ToLower(strings.TrimSpace(direction)),
		"amount":    strings.ToLower(strings.TrimSpace(amount)),
	})
	expr := fmt.Sprintf("(%s)(%s)", browserScrollJS, string(paramsJSON))
	var res struct {
		ScrollX      float64 `json:"scrollX"`
		ScrollY      float64 `json:"scrollY"`
		ScrollWidth  float64 `json:"scrollWidth"`
		ScrollHeight float64 `json:"scrollHeight"`
		Error        string  `json:"error"`
	}
	if err := m.evalJS(callCtx, client, sid, expr, &res); err != nil {
		return SoftError("browser_scroll failed: %v", err)
	}
	if res.Error != "" {
		return SoftError("%s", res.Error)
	}
	m.invalidateSnapshot(targetID)

	out := map[string]any{
		"page_id":       targetID,
		"scroll_x":      res.ScrollX,
		"scroll_y":      res.ScrollY,
		"scroll_width":  res.ScrollWidth,
		"scroll_height": res.ScrollHeight,
	}
	if includeSnap {
		if snap, serr := m.captureSnapshot(callCtx, client, targetID, sid, "viewport", "all", false); serr == nil {
			out["snapshot"] = formatSnapshotSlice(snap, targetID, 1, 0, defaultBrowserSnapshotChar).Data["snapshot"]
			out["snapshot_id"] = snap.ID
		}
	}
	return ToolResult{Data: out}
}

// Click implements browser_click.
func (m *BrowserManager) Click(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	uid, ok := ArgString(args, "uid")
	if !ok || strings.TrimSpace(uid) == "" {
		return SoftError("Missing required parameter: uid")
	}
	rawPageID, _ := ArgString(args, "page_id")
	doubleClick, _ := ArgBool(args, "double_click")
	includeSnap, _ := ArgBool(args, "include_snapshot")

	callCtx, cancel := context.WithTimeout(ctx, m.callTimeout())
	defer cancel()

	client, targetID, sid, err := m.withPageSession(callCtx, execCtx.ChatID, rawPageID)
	if err != nil {
		return SoftError("browser_click failed: %v", err)
	}
	if err := m.checkPendingDialog(targetID); err != nil {
		return SoftError("%v", err)
	}

	paramsJSON, _ := json.Marshal(map[string]any{"uid": uid})
	expr := fmt.Sprintf("(%s)(%s)", browserResolveClickTargetJS, string(paramsJSON))
	var target struct {
		X     float64 `json:"x"`
		Y     float64 `json:"y"`
		HasXY bool    `json:"hasXY"`
		Error string  `json:"error"`
	}
	if err := m.evalJS(callCtx, client, sid, expr, &target); err != nil {
		return SoftError("browser_click failed: %v", err)
	}
	if target.Error != "" {
		return SoftError("%s", target.Error)
	}

	if target.HasXY {
		_ = client.Call(callCtx, sid, "Input.dispatchMouseEvent", map[string]any{
			"type": "mouseMoved", "x": target.X, "y": target.Y,
		}, nil)
		clicks := 1
		if doubleClick {
			clicks = 2
		}
		for c := 1; c <= clicks; c++ {
			if err := client.Call(callCtx, sid, "Input.dispatchMouseEvent", map[string]any{
				"type": "mousePressed", "button": "left", "x": target.X, "y": target.Y, "clickCount": c,
			}, nil); err != nil {
				return SoftError("browser_click failed: %v", err)
			}
			if err := client.Call(callCtx, sid, "Input.dispatchMouseEvent", map[string]any{
				"type": "mouseReleased", "button": "left", "x": target.X, "y": target.Y, "clickCount": c,
			}, nil); err != nil {
				return SoftError("browser_click failed: %v", err)
			}
		}
	} else {
		var clickRes struct {
			Error string `json:"error"`
		}
		fbExpr := fmt.Sprintf("(%s)(%s)", browserFallbackClickJS, string(paramsJSON))
		if err := m.evalJS(callCtx, client, sid, fbExpr, &clickRes); err != nil {
			return SoftError("browser_click failed: %v", err)
		}
		if clickRes.Error != "" {
			return SoftError("%s", clickRes.Error)
		}
	}

	m.invalidateSnapshot(targetID)
	time.Sleep(150 * time.Millisecond)

	out := map[string]any{
		"page_id": targetID,
		"clicked": uid,
	}
	if dlgErr := m.checkPendingDialog(targetID); dlgErr != nil {
		out["dialog_opened"] = dlgErr.Error()
		return ToolResult{Data: out}
	}
	if includeSnap {
		if snap, serr := m.captureSnapshot(callCtx, client, targetID, sid, "viewport", "all", false); serr == nil {
			out["snapshot"] = formatSnapshotSlice(snap, targetID, 1, 0, defaultBrowserSnapshotChar).Data["snapshot"]
			out["snapshot_id"] = snap.ID
		}
	}
	return ToolResult{Data: out}
}

// Fill implements browser_fill.
func (m *BrowserManager) Fill(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	uid, ok := ArgString(args, "uid")
	if !ok || strings.TrimSpace(uid) == "" {
		return SoftError("Missing required parameter: uid")
	}
	val, ok := ArgString(args, "value")
	if !ok {
		return SoftError("Missing required parameter: value")
	}
	rawPageID, _ := ArgString(args, "page_id")
	includeSnap, _ := ArgBool(args, "include_snapshot")

	return m.fillMany(ctx, execCtx, rawPageID, []browserFillItem{{UID: uid, Value: val}}, includeSnap, false)
}

type browserFillItem struct {
	UID   string `json:"uid"`
	Value string `json:"value"`
}

// FillForm implements browser_fill_form.
func (m *BrowserManager) FillForm(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	rawElems, exists := args["elements"]
	if !exists || rawElems == nil {
		return SoftError("Missing required parameter: elements")
	}
	b, err := json.Marshal(rawElems)
	if err != nil {
		return SoftError("Invalid elements parameter: %v", err)
	}
	var items []browserFillItem
	if err := json.Unmarshal(b, &items); err != nil || len(items) == 0 {
		return SoftError("elements must be a non-empty array of {uid, value}")
	}
	for i, it := range items {
		if strings.TrimSpace(it.UID) == "" {
			return SoftError("elements[%d].uid is required", i)
		}
	}
	rawPageID, _ := ArgString(args, "page_id")
	includeSnap, _ := ArgBool(args, "include_snapshot")

	return m.fillMany(ctx, execCtx, rawPageID, items, includeSnap, true)
}

func (m *BrowserManager) fillMany(ctx context.Context, execCtx ExecContext, rawPageID string, items []browserFillItem, includeSnap, multi bool) ToolResult {
	callCtx, cancel := context.WithTimeout(ctx, m.callTimeout())
	defer cancel()

	client, targetID, sid, err := m.withPageSession(callCtx, execCtx.ChatID, rawPageID)
	if err != nil {
		return SoftError("browser_fill failed: %v", err)
	}
	if err := m.checkPendingDialog(targetID); err != nil {
		return SoftError("%v", err)
	}

	for _, it := range items {
		paramsJSON, _ := json.Marshal(it)
		expr := fmt.Sprintf("(%s)(%s)", browserFillJS, string(paramsJSON))
		var res struct {
			OK    bool   `json:"ok"`
			Error string `json:"error"`
		}
		if err := m.evalJS(callCtx, client, sid, expr, &res); err != nil {
			return SoftError("browser_fill failed on uid %s: %v", it.UID, err)
		}
		if res.Error != "" {
			return SoftError("%s", res.Error)
		}
	}
	m.invalidateSnapshot(targetID)

	out := map[string]any{
		"page_id": targetID,
		"filled":  len(items),
	}
	if !multi && len(items) == 1 {
		out["uid"] = items[0].UID
	}
	if includeSnap {
		if snap, serr := m.captureSnapshot(callCtx, client, targetID, sid, "viewport", "all", false); serr == nil {
			out["snapshot"] = formatSnapshotSlice(snap, targetID, 1, 0, defaultBrowserSnapshotChar).Data["snapshot"]
			out["snapshot_id"] = snap.ID
		}
	}
	return ToolResult{Data: out}
}

// WaitFor implements browser_wait_for.
func (m *BrowserManager) WaitFor(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	text, ok := ArgString(args, "text")
	if !ok || text == "" {
		return SoftError("Missing required parameter: text")
	}
	rawPageID, _ := ArgString(args, "page_id")
	timeoutMs, hasTimeout := ArgInt(args, "timeout_ms")
	if !hasTimeout || timeoutMs <= 0 {
		timeoutMs = defaultWaitForTimeoutMs
	}
	if timeoutMs > maxWaitForTimeoutMs {
		timeoutMs = maxWaitForTimeoutMs
	}

	callCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond+3*time.Second)
	defer cancel()

	client, targetID, sid, err := m.withPageSession(callCtx, execCtx.ChatID, rawPageID)
	if err != nil {
		return SoftError("browser_wait_for failed: %v", err)
	}

	needleJSON, _ := json.Marshal(text)
	expr := fmt.Sprintf(`((document.body && document.body.innerText) || "").includes(%s)`, string(needleJSON))
	deadline := time.Now().Add(time.Duration(timeoutMs) * time.Millisecond)

	for {
		if err := m.checkPendingDialog(targetID); err != nil {
			return SoftError("%v", err)
		}
		var found bool
		if err := m.evalJS(callCtx, client, sid, expr, &found); err == nil && found {
			return ToolResult{Data: map[string]any{
				"page_id": targetID,
				"found":   true,
				"text":    text,
			}}
		}
		if time.Now().After(deadline) {
			return SoftError("Timed out after %dms waiting for text %q", timeoutMs, text)
		}
		select {
		case <-callCtx.Done():
			return SoftError("browser_wait_for cancelled: %v", callCtx.Err())
		case <-time.After(200 * time.Millisecond):
		}
	}
}

// HandleDialog implements browser_handle_dialog.
func (m *BrowserManager) HandleDialog(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	action, ok := ArgString(args, "action")
	action = strings.ToLower(strings.TrimSpace(action))
	if !ok || (action != "accept" && action != "dismiss") {
		return SoftError("Invalid action %q: expected \"accept\" or \"dismiss\"", action)
	}
	promptText, _ := ArgString(args, "prompt_text")
	rawPageID, _ := ArgString(args, "page_id")

	callCtx, cancel := context.WithTimeout(ctx, m.callTimeout())
	defer cancel()

	client, targetID, sid, err := m.withPageSession(callCtx, execCtx.ChatID, rawPageID)
	if err != nil {
		return SoftError("browser_handle_dialog failed: %v", err)
	}

	params := map[string]any{
		"accept": action == "accept",
	}
	if promptText != "" && action == "accept" {
		params["promptText"] = promptText
	}
	if err := client.Call(callCtx, sid, "Page.handleJavaScriptDialog", params, nil); err != nil {
		return SoftError("browser_handle_dialog failed: %v", err)
	}
	m.mu.Lock()
	delete(m.dialogs, targetID)
	m.mu.Unlock()
	return ToolResult{Data: map[string]any{
		"page_id": targetID,
		"handled": true,
		"action":  action,
	}}
}

// EvaluateScript implements browser_evaluate_script.
func (m *BrowserManager) EvaluateScript(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	if errRes, ok := m.ensureToolsEnabled(); !ok {
		return errRes
	}
	if !m.scriptsEnabled() {
		return SoftError("Running scripts on pages is disabled. Enable --enable_browser_script_tools or use browser_snapshot / browser_click / browser_fill instead.")
	}
	fnSrc, ok := ArgString(args, "function")
	if !ok || strings.TrimSpace(fnSrc) == "" {
		return SoftError("Missing required parameter: function")
	}
	strArgs, _ := ArgStringSlice(args, "args")
	if strArgs == nil {
		strArgs = []string{}
	}
	argsJSON, _ := json.Marshal(strArgs)
	rawPageID, _ := ArgString(args, "page_id")

	callCtx, cancel := context.WithTimeout(ctx, m.callTimeout())
	defer cancel()

	client, targetID, sid, err := m.withPageSession(callCtx, execCtx.ChatID, rawPageID)
	if err != nil {
		return SoftError("browser_evaluate_script failed: %v", err)
	}
	if err := m.checkPendingDialog(targetID); err != nil {
		return SoftError("%v", err)
	}

	expr := fmt.Sprintf("(%s).apply(null, %s)", fnSrc, string(argsJSON))
	var val any
	if err := m.evalJS(callCtx, client, sid, expr, &val); err != nil {
		return SoftError("browser_evaluate_script failed: %v", err)
	}
	return ToolResult{Data: map[string]any{
		"page_id": targetID,
		"result":  val,
	}}
}

// --- Injected Page Helpers (ES2020+, Shadow DOM aware) ---

const browserUIDHelperJS = `
const __uidMap = (window.__geminiBrowserUids = window.__geminiBrowserUids || new Map());
const __elToUid = (window.__geminiBrowserElToUid = window.__geminiBrowserElToUid || new WeakMap());
let __genSeq = (window.__geminiBrowserGenSeq = (window.__geminiBrowserGenSeq || 0) + 1);
let __uidIdx = 0;
function __uidFor(el) {
  let id = __elToUid.get(el);
  if (id && __uidMap.get(id) === el) return id;
  id = "b" + __genSeq + "_" + (++__uidIdx);
  __uidMap.set(id, el);
  __elToUid.set(el, id);
  return id;
}
function __resolveUid(uid) {
  if (!uid) return null;
  const el = __uidMap.get(uid);
  if (el && el.isConnected) return el;
  return null;
}
function __isVisible(el) {
  if (!(el instanceof Element)) return false;
  const st = getComputedStyle(el);
  if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 || r.height > 0;
}
function __inViewport(el) {
  const r = el.getBoundingClientRect();
  const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
  const vh = window.innerHeight || document.documentElement.clientHeight || 800;
  return r.bottom >= 0 && r.right >= 0 && r.top <= vh && r.left <= vw && (r.width > 0 || r.height > 0);
}
function __roleOf(el) {
  const explicit = (el.getAttribute("role") || "").trim().toLowerCase();
  if (explicit) return explicit;
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute("type") || "").toLowerCase();
  if (tag === "a" && el.hasAttribute("href")) return "link";
  if (tag === "button" || (tag === "input" && ["button","submit","reset","image"].includes(type))) return "button";
  if (tag === "input" && type === "checkbox") return "checkbox";
  if (tag === "input" && type === "radio") return "radio";
  if (tag === "input" || tag === "textarea") return "textbox";
  if (tag === "select") return "combobox";
  if (tag === "img") return "img";
  if (/^h[1-6]$/.test(tag)) return "heading";
  if (tag === "nav" || tag === "main" || tag === "header" || tag === "footer" || tag === "aside") return tag;
  if (tag === "li") return "listitem";
  if (tag === "table") return "table";
  if (tag === "tr") return "row";
  if (tag === "td" || tag === "th") return "cell";
  if (el.isContentEditable) return "textbox";
  return "generic";
}
function __isInteractive(el, role) {
  if (["link","button","checkbox","radio","textbox","combobox","switch","slider","tab","menuitem"].includes(role)) return true;
  if (el.hasAttribute("tabindex") && el.getAttribute("tabindex") !== "-1") return true;
  if (typeof el.onclick === "function" || el.hasAttribute("onclick")) return true;
  return false;
}
function __nameOf(el) {
  const aria = (el.getAttribute("aria-label") || "").trim();
  if (aria) return aria;
  const labelledBy = (el.getAttribute("aria-labelledby") || "").trim();
  if (labelledBy) {
    const parts = labelledBy.split(/\s+/).map(id => document.getElementById(id)?.innerText?.trim() || "").filter(Boolean);
    if (parts.length) return parts.join(" ");
  }
  const tag = el.tagName.toLowerCase();
  if (tag === "img") return (el.getAttribute("alt") || el.getAttribute("title") || "").trim();
  if (tag === "input" || tag === "textarea" || tag === "select") {
    if (el.labels && el.labels.length) {
      const lbl = Array.from(el.labels).map(l => l.innerText.trim()).filter(Boolean).join(" ");
      if (lbl) return lbl;
    }
    return (el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name") || "").trim();
  }
  let txt = "";
  if (["button","a","h1","h2","h3","h4","h5","h6","label","summary","li"].includes(tag) || el.getAttribute("role")) {
    txt = (el.innerText || el.textContent || "").trim();
  } else {
    for (const ch of el.childNodes) {
      if (ch.nodeType === Node.TEXT_NODE) txt += ch.textContent;
    }
    txt = txt.trim();
  }
  txt = txt.replace(/\s+/g, " ");
  if (txt.length > 240) txt = txt.slice(0, 240) + "...";
  return txt;
}
function __formatEl(el, verbose) {
  const role = __roleOf(el);
  const name = __nameOf(el);
  const uid = __uidFor(el);
  let states = [];
  if (el.disabled || el.getAttribute("aria-disabled") === "true") states.push("disabled");
  if (el.checked || el.getAttribute("aria-checked") === "true") states.push("checked");
  if (el.getAttribute("aria-selected") === "true") states.push("selected");
  if (el.getAttribute("aria-expanded") === "true") states.push("expanded");
  if (el.required || el.getAttribute("aria-required") === "true") states.push("required");
  if (document.activeElement === el) states.push("focused");
  const tag = el.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") {
    const t = (el.getAttribute("type") || "").toLowerCase();
    if (t === "password" && el.value) states.push("value=***");
    else if (el.value && t !== "checkbox" && t !== "radio") states.push("value=" + JSON.stringify(String(el.value).slice(0, 120)));
  }
  let line = "[" + uid + "] " + role;
  if (name) line += " " + JSON.stringify(name);
  if (states.length) line += " (" + states.join(", ") + ")";
  if (tag === "a" && el.href) line += " -> " + el.href;
  if (verbose) line += " <" + tag + ">";
  return line;
}
function __walkElements(root, fn) {
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    if (!cur) continue;
    if (cur instanceof Element) {
      fn(cur);
      if (cur.shadowRoot) {
        const srKids = Array.from(cur.shadowRoot.children);
        for (let i = srKids.length - 1; i >= 0; i--) stack.push(srKids[i]);
      }
      const kids = Array.from(cur.children);
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    } else if (cur.children) {
      const kids = Array.from(cur.children);
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
  }
}
`

const browserSnapshotJS = `function(opts) {
` + browserUIDHelperJS + `
  let root = document.body || document.documentElement;
  if (!root) return {url: location.href, title: document.title || "", lines: []};
  if (opts.scope && opts.scope.startsWith("uid:")) {
    const targetUid = opts.scope.slice(4);
    const el = __resolveUid(targetUid);
    if (!el) return {error: "no_such_uid: " + targetUid + " is not on the page. Take a new browser_snapshot."};
    root = el;
  }
  const lines = [];
  __walkElements(root, (el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") return;
    if (!__isVisible(el)) return;
    if (opts.scope === "viewport" && !__inViewport(el)) return;
    const role = __roleOf(el);
    const interactive = __isInteractive(el, role);
    if (opts.filter === "interactive" && !interactive) return;
    const name = __nameOf(el);
    if (!opts.verbose && !interactive && role === "generic" && !name) return;
    if (!opts.verbose && !interactive && !name && !["main","nav","header","footer","table"].includes(role)) return;
    lines.push(__formatEl(el, !!opts.verbose));
  });
  return {url: location.href, title: document.title || "", lines};
}`

const browserFindJS = `function(opts) {
` + browserUIDHelperJS + `
  const root = document.body || document.documentElement;
  if (!root) return {matches: [], totalMatches: 0};
  const q = String(opts.query || "").toLowerCase();
  const limit = Number(opts.limit) || 20;
  const matches = [];
  let totalMatches = 0;

  if (opts.by === "selector") {
    let nodes;
    try {
      nodes = document.querySelectorAll(opts.query);
    } catch (e) {
      return {error: "Invalid CSS selector: " + (e && e.message ? e.message : String(e))};
    }
    for (const el of nodes) {
      if (!__isVisible(el)) continue;
      totalMatches++;
      if (matches.length < limit) matches.push(__formatEl(el, false));
    }
    return {matches, totalMatches};
  }

  __walkElements(root, (el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === "script" || tag === "style" || tag === "noscript") return;
    if (!__isVisible(el)) return;
    const role = __roleOf(el);
    const name = __nameOf(el);
    let hit = false;
    if (opts.by === "role") {
      hit = role.toLowerCase() === q;
    } else {
      if (!name) return;
      hit = name.toLowerCase().includes(q);
    }
    if (hit) {
      totalMatches++;
      if (matches.length < limit) matches.push(__formatEl(el, false));
    }
  });
  return {matches, totalMatches};
}`

const browserScrollJS = `function(opts) {
` + browserUIDHelperJS + `
  if (opts.uid) {
    const el = __resolveUid(opts.uid);
    if (!el) return {error: "no_such_uid: " + opts.uid + " is not on the page. Take a new browser_snapshot."};
    el.scrollIntoView({block: "center", inline: "center", behavior: "instant"});
  } else {
    const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
    const vh = window.innerHeight || document.documentElement.clientHeight || 800;
    const dx = opts.amount === "half" ? vw * 0.5 : opts.amount === "end" ? document.documentElement.scrollWidth : vw * 0.9;
    const dy = opts.amount === "half" ? vh * 0.5 : opts.amount === "end" ? document.documentElement.scrollHeight : vh * 0.9;
    switch (opts.direction) {
      case "up": window.scrollBy(0, -dy); break;
      case "left": window.scrollBy(-dx, 0); break;
      case "right": window.scrollBy(dx, 0); break;
      default: window.scrollBy(0, dy); break;
    }
  }
  return {
    scrollX: window.scrollX || 0,
    scrollY: window.scrollY || 0,
    scrollWidth: document.documentElement.scrollWidth || 0,
    scrollHeight: document.documentElement.scrollHeight || 0
  };
}`

const browserResolveClickTargetJS = `function(opts) {
` + browserUIDHelperJS + `
  const el = __resolveUid(opts.uid);
  if (!el) return {error: "no_such_uid: " + opts.uid + " is not on the page. Take a new browser_snapshot."};
  el.scrollIntoView({block: "center", inline: "center", behavior: "instant"});
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return {hasXY: false};
  return {hasXY: true, x: r.left + r.width / 2, y: r.top + r.height / 2};
}`

const browserFallbackClickJS = `function(opts) {
` + browserUIDHelperJS + `
  const el = __resolveUid(opts.uid);
  if (!el) return {error: "no_such_uid: " + opts.uid + " is not on the page. Take a new browser_snapshot."};
  el.click();
  return {ok: true};
}`

const browserFillJS = `function(opts) {
` + browserUIDHelperJS + `
  const el = __resolveUid(opts.uid);
  if (!el) return {error: "no_such_uid: " + opts.uid + " is not on the page. Take a new browser_snapshot."};
  el.scrollIntoView({block: "center", inline: "center", behavior: "instant"});
  el.focus();
  const v = String(opts.value ?? "");
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute("type") || "").toLowerCase();
  const role = (el.getAttribute("role") || "").toLowerCase();
  const fire = (n) => el.dispatchEvent(new Event(n, {bubbles: true, composed: true}));

  if (type === "checkbox" || role === "checkbox" || role === "switch") {
    const want = v.toLowerCase() === "true";
    const cur = Boolean(el.checked || el.getAttribute("aria-checked") === "true");
    if (cur !== want) el.click();
    return {ok: true};
  }
  if (type === "radio" || role === "radio") {
    if (v.toLowerCase() === "true" && !el.checked) el.click();
    return {ok: true};
  }
  if (tag === "select") {
    let matched = false;
    for (const opt of el.options) {
      if (opt.value === v || opt.text.trim() === v) {
        el.value = opt.value;
        matched = true;
        break;
      }
    }
    if (!matched) return {error: "Option " + JSON.stringify(v) + " not found in <select>"};
    fire("input");
    fire("change");
    return {ok: true};
  }
  if (el.isContentEditable) {
    el.textContent = v;
    fire("input");
    fire("change");
    return {ok: true};
  }
  const proto = tag === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, "value");
  if (desc && desc.set) desc.set.call(el, v);
  else el.value = v;
  fire("input");
  fire("change");
  return {ok: true};
}`
