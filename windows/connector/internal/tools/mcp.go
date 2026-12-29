package tools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"gemini-connector/internal/proto"
)

const (
	defaultMcpListTimeout = 30 * time.Second
	defaultMcpCallTimeout = 60 * time.Second
	maxMcpMessageBytes    = 32 << 20
	maxMcpStderrBytes     = 8 << 10
	maxListMcpBytes       = 64 * 1024
	maxMcpOutputBytes     = 256 * 1024
	maxMcpListPages       = 20
	mcpStopGrace          = 250 * time.Millisecond
	defaultMcpIdleTTL     = 3 * time.Minute
	maxMcpListConcurrency = 8
)

// McpConfig mirrors the standard desktop/Antigravity MCP JSON structure.
type McpConfig struct {
	Servers map[string]McpServerConfig `json:"mcpServers"`
}

// McpServerConfig describes a local stdio or remote Streamable HTTP / SSE MCP server.
type McpServerConfig struct {
	Type           string            `json:"type,omitempty"`
	Command        string            `json:"command,omitempty"`
	Args           []string          `json:"args,omitempty"`
	Env            map[string]string `json:"env,omitempty"`
	Cwd            string            `json:"cwd,omitempty"`
	ServerURL      string            `json:"serverUrl,omitempty"`
	URL            string            `json:"url,omitempty"`
	Headers        map[string]string `json:"headers,omitempty"`
	DisplayName    string            `json:"displayName,omitempty"`
	Description    string            `json:"description,omitempty"`
	Disabled       bool              `json:"disabled,omitempty"`
	TimeoutSeconds int               `json:"timeoutSeconds,omitempty"`
}

func (c McpServerConfig) remoteURL() string {
	if u := os.ExpandEnv(strings.TrimSpace(c.ServerURL)); u != "" {
		return u
	}
	return os.ExpandEnv(strings.TrimSpace(c.URL))
}

// AntigravityMcpConfigPath returns ~/.gemini/config/mcp_config.json.
func AntigravityMcpConfigPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return "", errors.New("cannot determine user home directory")
	}
	return filepath.Join(home, ".gemini", "config", "mcp_config.json"), nil
}

// DefaultMcpConfigPath returns %APPDATA%\Gemini Enhanced\tasks\mcp_config.json
// on Windows (or XDG_CONFIG_HOME / ~/.config fallback).
func DefaultMcpConfigPath() (string, error) {
	if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
		return filepath.Join(appData, "Gemini Enhanced", "tasks", "mcp_config.json"), nil
	}
	if cfgHome := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); cfgHome != "" {
		return filepath.Join(cfgHome, "gemini-desktop", "mcp_config.json"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return "", errors.New("cannot determine user config directory")
	}
	return filepath.Join(home, ".config", "gemini-desktop", "mcp_config.json"), nil
}

// ResolveMcpConfigPath returns the Antigravity or Gemini Desktop MCP config path.
func ResolveMcpConfigPath(useAntigravity bool) (string, error) {
	if useAntigravity {
		return AntigravityMcpConfigPath()
	}
	return DefaultMcpConfigPath()
}

type mcpClientKey struct {
	chatID string
	server string
}

type mcpClientEntry struct {
	client *mcpClient
	cfgSig string
}

// McpManager manages MCP server connections cached per chat via the official MCP Go SDK.
type McpManager struct {
	configPath string
	log        *log.Logger

	mu          sync.Mutex
	attachments *AttachmentManager
	hasLoaded   bool
	lastExists  bool
	lastMod     time.Time
	lastSize    int64
	servers     map[string]McpServerConfig
	clients     map[mcpClientKey]*mcpClientEntry
	idleTTL     time.Duration
	idleTimers  map[string]*time.Timer
}

// NewMcpManager creates an McpManager reading configPath (or DefaultMcpConfigPath when empty).
func NewMcpManager(configPath string, logger *log.Logger) *McpManager {
	if strings.TrimSpace(configPath) == "" {
		if p, err := DefaultMcpConfigPath(); err == nil {
			configPath = p
		}
	}
	if logger == nil {
		logger = log.Default()
	}
	return &McpManager{
		configPath: strings.TrimSpace(configPath),
		log:        logger,
		servers:    make(map[string]McpServerConfig),
		clients:    make(map[mcpClientKey]*mcpClientEntry),
		idleTTL:    defaultMcpIdleTTL,
		idleTimers: make(map[string]*time.Timer),
	}
}

// SetIdleTTL configures how long cached MCP clients stay warm after ScheduleStopChat.
func (m *McpManager) SetIdleTTL(d time.Duration) {
	if m == nil {
		return
	}
	if d < 0 {
		d = 0
	}
	m.mu.Lock()
	m.idleTTL = d
	m.mu.Unlock()
}

func (m *McpManager) cancelIdleTimerLocked(chatKey string) {
	if timer, ok := m.idleTimers[chatKey]; ok {
		timer.Stop()
		delete(m.idleTimers, chatKey)
	}
}

func (m *McpManager) cancelAllIdleTimersLocked() {
	for chatKey, timer := range m.idleTimers {
		timer.Stop()
		delete(m.idleTimers, chatKey)
	}
}

// SetAttachments configures the AttachmentManager used to upload multimodal MCP outputs.
func (m *McpManager) SetAttachments(attachments *AttachmentManager) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.attachments = attachments
	m.mu.Unlock()
}

func (m *McpManager) getAttachments() *AttachmentManager {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	att := m.attachments
	m.mu.Unlock()
	return att
}

// SetConfigPath switches the active MCP config file and closes all cached clients.
func (m *McpManager) SetConfigPath(configPath string) {
	configPath = strings.TrimSpace(configPath)
	m.mu.Lock()
	if m.configPath == configPath {
		m.mu.Unlock()
		return
	}
	m.configPath = configPath
	m.hasLoaded = false
	m.lastExists = false
	m.lastMod = time.Time{}
	m.lastSize = 0
	m.servers = make(map[string]McpServerConfig)
	m.cancelAllIdleTimersLocked()
	var toClose []*mcpClient
	for k, ent := range m.clients {
		toClose = append(toClose, ent.client)
		delete(m.clients, k)
	}
	m.mu.Unlock()
	m.log.Printf("[McpTools] Switched MCP config path to %s", configPath)
	closeMcpClientsAsync(toClose)
}

func normalizeChatKey(chatID string) string {
	chatID = strings.TrimSpace(chatID)
	if chatID == "" {
		return "default"
	}
	return chatID
}

func configSignature(cfg McpServerConfig) string {
	b, _ := json.Marshal(cfg)
	return string(b)
}

func (m *McpManager) reloadConfig() map[string]McpServerConfig {
	m.mu.Lock()
	defer m.mu.Unlock()

	if m.configPath == "" {
		return map[string]McpServerConfig{}
	}
	info, err := os.Stat(m.configPath)
	if err != nil {
		if os.IsNotExist(err) {
			var toClose []*mcpClient
			if !m.hasLoaded || m.lastExists {
				for k, ent := range m.clients {
					toClose = append(toClose, ent.client)
					delete(m.clients, k)
				}
			}
			m.hasLoaded = true
			m.lastExists = false
			m.lastMod = time.Time{}
			m.lastSize = 0
			m.servers = make(map[string]McpServerConfig)
			closeMcpClientsAsync(toClose)
			return map[string]McpServerConfig{}
		}
		m.log.Printf("[McpTools] Failed to stat MCP config %s: %v", m.configPath, err)
		return copyServerMap(m.servers)
	}

	if m.hasLoaded && m.lastExists && info.ModTime().Equal(m.lastMod) && info.Size() == m.lastSize {
		return copyServerMap(m.servers)
	}

	raw, err := os.ReadFile(m.configPath)
	if err != nil {
		m.log.Printf("[McpTools] Failed to read MCP config %s: %v", m.configPath, err)
		return copyServerMap(m.servers)
	}

	var cfg McpConfig
	if len(bytesTrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, &cfg); err != nil {
			m.log.Printf("[McpTools] Failed to parse MCP config %s: %v", m.configPath, err)
			m.hasLoaded = true
			m.lastExists = true
			m.lastMod = info.ModTime()
			m.lastSize = info.Size()
			m.servers = make(map[string]McpServerConfig)
			var toClose []*mcpClient
			for k, ent := range m.clients {
				toClose = append(toClose, ent.client)
				delete(m.clients, k)
			}
			closeMcpClientsAsync(toClose)
			return map[string]McpServerConfig{}
		}
	}

	next := make(map[string]McpServerConfig, len(cfg.Servers))
	for name, srv := range cfg.Servers {
		name = strings.TrimSpace(name)
		if name == "" || isDesktopServer(name) {
			continue // reserved for the in-process, session-authorized provider
		}
		next[name] = srv
	}

	var toClose []*mcpClient
	for k, ent := range m.clients {
		srv, ok := next[k.server]
		if !ok || srv.Disabled || ent.cfgSig != configSignature(srv) {
			toClose = append(toClose, ent.client)
			delete(m.clients, k)
		}
	}
	closeMcpClientsAsync(toClose)

	m.hasLoaded = true
	m.lastExists = true
	m.lastMod = info.ModTime()
	m.lastSize = info.Size()
	m.servers = next
	return copyServerMap(m.servers)
}

func bytesTrimSpace(b []byte) string {
	return strings.TrimSpace(string(b))
}

func closeMcpClientsAsync(clients []*mcpClient) {
	if len(clients) == 0 {
		return
	}
	if len(clients) == 1 {
		if clients[0] != nil {
			_ = clients[0].Close()
		}
		return
	}
	var wg sync.WaitGroup
	for _, c := range clients {
		if c == nil {
			continue
		}
		wg.Add(1)
		go func(client *mcpClient) {
			defer wg.Done()
			_ = client.Close()
		}(c)
	}
	wg.Wait()
}

func copyServerMap(src map[string]McpServerConfig) map[string]McpServerConfig {
	out := make(map[string]McpServerConfig, len(src))
	for k, v := range src {
		out[k] = v
	}
	return out
}

func (m *McpManager) getOrStartClient(ctx context.Context, chatID, serverName string, srv McpServerConfig) (*mcpClient, error) {
	key := mcpClientKey{chatID: normalizeChatKey(chatID), server: serverName}
	sig := configSignature(srv)

	m.mu.Lock()
	ent, ok := m.clients[key]
	if ok && ent.client != nil && ent.cfgSig == sig && !ent.client.isClosed() {
		m.cancelIdleTimerLocked(key.chatID)
		client := ent.client
		m.mu.Unlock()
		return client, nil
	}
	var stale *mcpClient
	if ok && ent.client != nil {
		stale = ent.client
		delete(m.clients, key)
		m.log.Printf("[McpTools] Cached client for '%s' in chat '%s' disconnected, restarting", serverName, key.chatID)
	}
	m.mu.Unlock()

	if stale != nil {
		_ = stale.Close()
	}

	client, err := startMcpClient(ctx, serverName, srv)
	if err != nil {
		m.log.Printf("[McpTools] Failed to start MCP server '%s': %v", serverName, err)
		return nil, err
	}

	m.mu.Lock()
	if prev, exists := m.clients[key]; exists && prev.client != nil && !prev.client.isClosed() && prev.cfgSig == sig {
		m.cancelIdleTimerLocked(key.chatID)
		existing := prev.client
		m.mu.Unlock()
		_ = client.Close()
		return existing, nil
	}
	m.cancelIdleTimerLocked(key.chatID)
	m.clients[key] = &mcpClientEntry{client: client, cfgSig: sig}
	m.log.Printf("[McpTools] Started and cached MCP client for '%s' in chat '%s'", serverName, key.chatID)
	m.mu.Unlock()
	return client, nil
}

func (m *McpManager) evictClient(chatID, serverName string, target *mcpClient) {
	key := mcpClientKey{chatID: normalizeChatKey(chatID), server: serverName}
	m.mu.Lock()
	ent, ok := m.clients[key]
	var toClose *mcpClient
	if ok && (target == nil || ent.client == target) {
		toClose = ent.client
		delete(m.clients, key)
	}
	m.mu.Unlock()
	if toClose != nil {
		_ = toClose.Close()
	}
}

// ScheduleStopChat keeps cached MCP clients warm until idleTTL elapses without reuse.
func (m *McpManager) ScheduleStopChat(chatID string) {
	if m == nil {
		return
	}
	chatKey := normalizeChatKey(chatID)
	m.mu.Lock()
	count := 0
	for k := range m.clients {
		if k.chatID == chatKey {
			count++
		}
	}
	if count == 0 {
		m.cancelIdleTimerLocked(chatKey)
		m.mu.Unlock()
		return
	}
	ttl := m.idleTTL
	if ttl <= 0 {
		m.mu.Unlock()
		m.StopChat(chatID)
		return
	}
	m.cancelIdleTimerLocked(chatKey)
	m.log.Printf("[McpTools] Keeping %d MCP client(s) warm for chat '%s' (%s idle TTL)", count, chatKey, ttl)
	var timer *time.Timer
	timer = time.AfterFunc(ttl, func() {
		m.mu.Lock()
		if m.idleTimers[chatKey] != timer {
			m.mu.Unlock()
			return
		}
		delete(m.idleTimers, chatKey)
		var toClose []*mcpClient
		for k, ent := range m.clients {
			if k.chatID == chatKey {
				toClose = append(toClose, ent.client)
				delete(m.clients, k)
			}
		}
		if len(toClose) > 0 {
			m.log.Printf("[McpTools] Stopping %d idle MCP client(s) for chat '%s'", len(toClose), chatKey)
		}
		m.mu.Unlock()
		closeMcpClientsAsync(toClose)
	})
	m.idleTimers[chatKey] = timer
	m.mu.Unlock()
}

// StopChat closes and removes all cached MCP clients belonging to chatID.
func (m *McpManager) StopChat(chatID string) {
	chatKey := normalizeChatKey(chatID)
	m.mu.Lock()
	m.cancelIdleTimerLocked(chatKey)
	var toClose []*mcpClient
	for k, ent := range m.clients {
		if k.chatID == chatKey {
			toClose = append(toClose, ent.client)
			delete(m.clients, k)
		}
	}
	if len(toClose) > 0 {
		m.log.Printf("[McpTools] Stopping %d MCP client(s) for chat '%s'", len(toClose), chatKey)
	}
	m.mu.Unlock()
	closeMcpClientsAsync(toClose)
}

// CloseAll closes all cached MCP clients.
func (m *McpManager) CloseAll() {
	m.mu.Lock()
	m.cancelAllIdleTimersLocked()
	var toClose []*mcpClient
	for k, ent := range m.clients {
		toClose = append(toClose, ent.client)
		delete(m.clients, k)
	}
	m.mu.Unlock()
	closeMcpClientsAsync(toClose)
}

// ListServers implements upstream ListMcpTool: returns {"servers": [...]}.
func (m *McpManager) ListServers(ctx context.Context, chatID, serverFilter string) map[string]any {
	serversCfg := m.reloadConfig()
	serverFilter = strings.TrimSpace(serverFilter)

	names := make([]string, 0, len(serversCfg))
	for name, srv := range serversCfg {
		if srv.Disabled {
			continue
		}
		if serverFilter != "" && name != serverFilter {
			continue
		}
		names = append(names, name)
	}
	sort.Strings(names)

	if len(names) == 0 {
		return map[string]any{"servers": []any{}}
	}

	listOne := func(name string) map[string]any {
		srv := serversCfg[name]
		entry := map[string]any{
			"name":  name,
			"tools": []map[string]any{},
		}
		if dn := strings.TrimSpace(srv.DisplayName); dn != "" {
			entry["displayName"] = dn
		}
		desc := strings.TrimSpace(srv.Description)

		listCtx, cancel := context.WithTimeout(ctx, mcpListTimeout(srv))
		client, err := m.getOrStartClient(listCtx, chatID, name, srv)
		var listed []mcpToolDef
		if err == nil {
			listed, err = client.listTools(listCtx)
			if err != nil {
				m.evictClient(chatID, name, client)
			}
		}
		cancel()

		if err != nil {
			m.log.Printf("[McpTools] Failed to list tools for '%s': %v", name, err)
			errSuffix := fmt.Sprintf(" (Failed to load tools: %v)", err)
			if desc != "" {
				entry["description"] = desc + errSuffix
			} else {
				entry["description"] = strings.TrimPrefix(errSuffix, " ")
			}
			return entry
		}
		if desc != "" {
			entry["description"] = desc
		}

		toolMaps := make([]map[string]any, 0, len(listed))
		for _, td := range listed {
			if td.Name == "" {
				continue
			}
			tm := map[string]any{
				"name": td.Name,
				"toolAnnotations": map[string]any{
					"destructiveHint": td.DestructiveHint,
				},
			}
			if td.Description != "" {
				tm["description"] = td.Description
			}
			if len(td.InputSchema) > 0 {
				tm["inputSchema"] = td.InputSchema
			}
			toolMaps = append(toolMaps, tm)
		}
		entry["tools"] = toolMaps
		return entry
	}

	entries := make([]map[string]any, len(names))
	if len(names) == 1 {
		entries[0] = listOne(names[0])
	} else {
		workers := len(names)
		if workers > maxMcpListConcurrency {
			workers = maxMcpListConcurrency
		}
		sem := make(chan struct{}, workers)
		var wg sync.WaitGroup
		for i, name := range names {
			wg.Add(1)
			go func(idx int, srvName string) {
				defer wg.Done()
				sem <- struct{}{}
				defer func() { <-sem }()
				entries[idx] = listOne(srvName)
			}(i, name)
		}
		wg.Wait()
	}

	enforceListMcpBudget(entries, maxListMcpBytes)
	out := make([]any, len(entries))
	for i, e := range entries {
		out[i] = e
	}
	return map[string]any{"servers": out}
}

func enforceListMcpBudget(entries []map[string]any, maxBytes int) {
	payloadSize := func() int {
		b, err := json.Marshal(map[string]any{"servers": entries})
		if err != nil {
			return 0
		}
		return len(b)
	}
	if payloadSize() <= maxBytes {
		return
	}
	for _, srv := range entries {
		toolsList, _ := srv["tools"].([]map[string]any)
		for _, tm := range toolsList {
			delete(tm, "inputSchema")
		}
	}
	if payloadSize() <= maxBytes {
		return
	}
	const omittedNotice = " (Tool descriptions omitted to fit the output limit.)"
	for _, srv := range entries {
		toolsList, _ := srv["tools"].([]map[string]any)
		if len(toolsList) == 0 {
			continue
		}
		for _, tm := range toolsList {
			delete(tm, "description")
		}
		if desc, _ := srv["description"].(string); desc != "" {
			if !strings.Contains(desc, omittedNotice) {
				srv["description"] = desc + omittedNotice
			}
		} else {
			srv["description"] = strings.TrimSpace(omittedNotice)
		}
	}
}

// ExecuteTool implements upstream ExecuteMcpTool: returns {"server", "tool", "output"}
// (plus any multimodal Attachments) or SoftError.
func (m *McpManager) ExecuteTool(ctx context.Context, chatID, serverName, toolName string, args map[string]any, destructiveHint bool) ToolResult {
	serversCfg := m.reloadConfig()
	srv, ok := serversCfg[serverName]
	if !ok || srv.Disabled {
		return SoftError("Unknown MCP server: '%s'. Use list_mcp to see available servers.", serverName)
	}

	m.log.Printf("[McpTools] Calling '%s' on server '%s' (destructiveHint: %v)", toolName, serverName, destructiveHint)

	callCtx, cancel := context.WithTimeout(ctx, mcpCallTimeout(srv))
	defer cancel()

	client, err := m.getOrStartClient(callCtx, chatID, serverName, srv)
	if err != nil {
		return SoftError("Failed to start MCP server '%s': %v", serverName, err)
	}

	output, atts, isErr, err := client.callTool(callCtx, m.getAttachments(), serverName, toolName, args)
	if err != nil {
		m.evictClient(chatID, serverName, client)
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(callCtx.Err(), context.DeadlineExceeded) {
			m.log.Printf("[McpTools] Timed out calling '%s' on server '%s'", toolName, serverName)
			return SoftError("Tool execution timed out on client: '%s' on server '%s'", toolName, serverName)
		}
		return SoftError("MCP tool '%s' on server '%s' failed: %v", toolName, serverName, err)
	}
	if isErr {
		return SoftError("MCP tool '%s' on server '%s' returned error: %s", toolName, serverName, output)
	}

	return ToolResult{
		Data: map[string]any{
			"server": serverName,
			"tool":   toolName,
			"output": truncateMcpOutput(output, maxMcpOutputBytes),
		},
		Attachments: atts,
	}
}

func mcpListTimeout(srv McpServerConfig) time.Duration {
	if srv.TimeoutSeconds > 0 {
		d := time.Duration(srv.TimeoutSeconds) * time.Second
		if d < defaultMcpListTimeout {
			return d
		}
	}
	return defaultMcpListTimeout
}

func mcpCallTimeout(srv McpServerConfig) time.Duration {
	if srv.TimeoutSeconds > 0 {
		return time.Duration(srv.TimeoutSeconds) * time.Second
	}
	return defaultMcpCallTimeout
}

func truncateMcpOutput(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut] + fmt.Sprintf("\n[...output truncated at %d bytes]", maxBytes)
}

type mcpToolDef struct {
	Name            string
	Description     string
	InputSchema     map[string]any
	DestructiveHint bool
}

type ringStderr struct {
	mu  sync.Mutex
	buf []byte
	max int
}

func (r *ringStderr) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.max <= 0 {
		return len(p), nil
	}
	if len(p) >= r.max {
		r.buf = append(r.buf[:0], p[len(p)-r.max:]...)
		return len(p), nil
	}
	if len(r.buf)+len(p) > r.max {
		drop := len(r.buf) + len(p) - r.max
		r.buf = append([]byte(nil), r.buf[drop:]...)
	}
	r.buf = append(r.buf, p...)
	return len(p), nil
}

func (r *ringStderr) Tail() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return strings.TrimSpace(string(r.buf))
}

type mcpClient struct {
	name     string
	client   *mcp.Client
	session  *mcp.ClientSession
	pgid     int
	stderr   *ringStderr
	waitDone chan struct{}

	mu     sync.Mutex
	closed bool
}

func newSDKClient() *mcp.Client {
	return mcp.NewClient(&mcp.Implementation{
		Name:    "gemini-desktop-windows",
		Version: "1.27.4",
	}, nil)
}

func newMCPClientWrapper(name string, client *mcp.Client, session *mcp.ClientSession, pgid int, stderr *ringStderr) *mcpClient {
	c := &mcpClient{
		name:     name,
		client:   client,
		session:  session,
		pgid:     pgid,
		stderr:   stderr,
		waitDone: make(chan struct{}),
	}
	go func() {
		if session != nil {
			_ = session.Wait()
		}
		c.mu.Lock()
		c.closed = true
		c.mu.Unlock()
		close(c.waitDone)
	}()
	return c
}

func (c *mcpClient) isClosed() bool {
	if c == nil || c.session == nil {
		return true
	}
	c.mu.Lock()
	closed := c.closed
	c.mu.Unlock()
	if closed {
		return true
	}
	select {
	case <-c.waitDone:
		return true
	default:
		return false
	}
}

func (c *mcpClient) Close() error {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	if c.closed && c.session == nil {
		c.mu.Unlock()
		return nil
	}
	c.closed = true
	sess := c.session
	pgid := c.pgid
	c.mu.Unlock()

	var err error
	if sess != nil {
		err = sess.Close()
	}
	if pgid > 0 {
		// Reap any child processes remaining in the server process tree.
		killProcessTree(pgid)
	}
	if c.waitDone != nil {
		<-c.waitDone
	}
	return err
}

func (c *mcpClient) listTools(ctx context.Context) ([]mcpToolDef, error) {
	if c.isClosed() {
		return nil, errors.New("MCP client closed")
	}
	var all []mcpToolDef
	cursor := ""
	for page := 0; page < maxMcpListPages; page++ {
		params := &mcp.ListToolsParams{}
		if cursor != "" {
			params.Cursor = cursor
		}
		res, err := c.session.ListTools(ctx, params)
		if err != nil {
			return nil, err
		}
		for _, item := range res.Tools {
			if item == nil {
				continue
			}
			td := mcpToolDef{
				Name:        item.Name,
				Description: item.Description,
				InputSchema: normalizeInputSchema(item.InputSchema),
			}
			if item.Annotations != nil && item.Annotations.DestructiveHint != nil {
				td.DestructiveHint = *item.Annotations.DestructiveHint
			}
			all = append(all, td)
		}
		if res.NextCursor == "" {
			break
		}
		cursor = res.NextCursor
	}
	return all, nil
}

func normalizeInputSchema(raw any) map[string]any {
	if raw == nil {
		return nil
	}
	if m, ok := raw.(map[string]any); ok {
		return m
	}
	b, err := json.Marshal(raw)
	if err != nil {
		return nil
	}
	var out map[string]any
	if err := json.Unmarshal(b, &out); err != nil {
		return nil
	}
	return out
}

func (c *mcpClient) callTool(ctx context.Context, attachments *AttachmentManager, serverName, toolName string, args map[string]any) (string, []ToolAttachment, bool, error) {
	if c.isClosed() {
		return "", nil, false, errors.New("MCP client closed")
	}
	if args == nil {
		args = map[string]any{}
	}
	res, err := c.session.CallTool(ctx, &mcp.CallToolParams{
		Name:      toolName,
		Arguments: args,
	})
	if err != nil {
		return "", nil, false, err
	}

	var parts []string
	var atts []ToolAttachment
	attIdx := 0

	for _, content := range res.Content {
		switch blk := content.(type) {
		case *mcp.TextContent:
			parts = append(parts, blk.Text)
		case *mcp.ImageContent:
			attIdx++
			mt := normalizeMimeType(blk.MIMEType)
			if mt == "" {
				mt = "image/png"
			}
			if res.IsError || len(blk.Data) == 0 {
				parts = append(parts, fmt.Sprintf("[image: %s, %d bytes]", mt, len(blk.Data)))
				continue
			}
			name := fmt.Sprintf("%s_%s_%d%s", sanitizeFileToken(serverName), sanitizeFileToken(toolName), attIdx, ExtensionForMIME(mt))
			att, meta, aerr := buildMcpAttachment(ctx, attachments, blk.Data, mt, name)
			if aerr != nil {
				parts = append(parts, fmt.Sprintf("[image %s (%d bytes) attachment failed: %v]", mt, len(blk.Data), aerr))
				continue
			}
			atts = append(atts, att)
			if meta.Resized {
				parts = append(parts, fmt.Sprintf("[attached image %s: %s (%dx%d -> %dx%d, %d bytes)]", att.Name, att.MimeType, meta.OriginalWidth, meta.OriginalHeight, meta.Width, meta.Height, meta.FinalBytes))
			} else {
				parts = append(parts, fmt.Sprintf("[attached image %s: %s (%d bytes)]", att.Name, att.MimeType, len(blk.Data)))
			}
		case *mcp.AudioContent:
			attIdx++
			mt := normalizeMimeType(blk.MIMEType)
			if mt == "" {
				mt = "audio/wav"
			}
			if res.IsError || len(blk.Data) == 0 {
				parts = append(parts, fmt.Sprintf("[audio: %s, %d bytes]", mt, len(blk.Data)))
				continue
			}
			name := fmt.Sprintf("%s_%s_%d%s", sanitizeFileToken(serverName), sanitizeFileToken(toolName), attIdx, ExtensionForMIME(mt))
			att, _, aerr := buildMcpAttachment(ctx, attachments, blk.Data, mt, name)
			if aerr != nil {
				parts = append(parts, fmt.Sprintf("[audio %s (%d bytes) attachment failed: %v]", mt, len(blk.Data), aerr))
				continue
			}
			atts = append(atts, att)
			parts = append(parts, fmt.Sprintf("[attached audio %s: %s (%d bytes)]", att.Name, att.MimeType, len(blk.Data)))
		case *mcp.EmbeddedResource:
			if blk.Resource == nil {
				continue
			}
			if blk.Resource.Text != "" {
				parts = append(parts, blk.Resource.Text)
				continue
			}
			if len(blk.Resource.Blob) > 0 {
				mt := normalizeMimeType(blk.Resource.MIMEType)
				if mt == "" {
					if sniffed, ok := DetectMultimodalMime(blk.Resource.URI, blk.Resource.Blob); ok {
						mt = sniffed
					}
				}
				if !res.IsError && isMultimodalMIME(mt) {
					attIdx++
					name := mcpResourceFilename(blk.Resource.URI, serverName, toolName, attIdx, mt)
					att, _, aerr := buildMcpAttachment(ctx, attachments, blk.Resource.Blob, mt, name)
					if aerr != nil {
						parts = append(parts, fmt.Sprintf("[resource %s (%s, %d bytes) attachment failed: %v]", blk.Resource.URI, mt, len(blk.Resource.Blob), aerr))
						continue
					}
					atts = append(atts, att)
					parts = append(parts, fmt.Sprintf("[attached resource %s: %s (%d bytes)]", att.Name, att.MimeType, len(blk.Resource.Blob)))
					continue
				}
				parts = append(parts, fmt.Sprintf("[resource: %s (%s, %d bytes)]", blk.Resource.URI, mt, len(blk.Resource.Blob)))
				continue
			}
			if blk.Resource.URI != "" {
				parts = append(parts, fmt.Sprintf("[resource: %s (%s)]", blk.Resource.URI, blk.Resource.MIMEType))
			}
		case *mcp.ResourceLink:
			if blk.URI != "" {
				parts = append(parts, fmt.Sprintf("[resource_link: %s (%s)]", blk.URI, blk.Name))
			}
		default:
			if b, merr := json.Marshal(content); merr == nil {
				parts = append(parts, string(b))
			}
		}
	}
	if len(parts) == 0 && res.StructuredContent != nil {
		if b, merr := json.MarshalIndent(res.StructuredContent, "", "  "); merr == nil {
			parts = append(parts, string(b))
		}
	}
	if res.IsError {
		return strings.Join(parts, "\n"), nil, true, nil
	}
	return strings.Join(parts, "\n"), atts, false, nil
}

func buildMcpAttachment(ctx context.Context, attachments *AttachmentManager, data []byte, mimeType, fileName string) (ToolAttachment, ImageReduceMeta, error) {
	mgr := attachments
	if mgr == nil {
		mgr = &AttachmentManager{}
	}
	return mgr.BuildAttachment(ctx, data, mimeType, fileName, proto.FileSourceToolGenerated)
}

func mcpResourceFilename(rawURI, serverName, toolName string, idx int, mimeType string) string {
	if u, err := url.Parse(rawURI); err == nil {
		base := strings.TrimSpace(path.Base(u.Path))
		if base != "" && base != "." && base != "/" {
			return base
		}
	}
	return fmt.Sprintf("%s_%s_%d%s", sanitizeFileToken(serverName), sanitizeFileToken(toolName), idx, ExtensionForMIME(mimeType))
}

func sanitizeFileToken(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' {
			b.WriteByte(c)
		} else {
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "mcp"
	}
	return b.String()
}

func expandMcpPath(raw string) string {
	s := os.ExpandEnv(strings.TrimSpace(raw))
	if s == "~" || strings.HasPrefix(s, "~/") || strings.HasPrefix(s, `~\`) {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			if s == "~" {
				return home
			}
			return filepath.Join(home, s[2:])
		}
	}
	return s
}

func startMcpClient(ctx context.Context, name string, cfg McpServerConfig) (*mcpClient, error) {
	if expandMcpPath(cfg.Command) != "" {
		return startStdioMcpClient(ctx, name, cfg)
	}
	if cfg.remoteURL() != "" {
		return startHTTPMcpClient(ctx, name, cfg)
	}
	return nil, errors.New("MCP server config must specify command or serverUrl/url")
}

func startStdioMcpClient(ctx context.Context, name string, cfg McpServerConfig) (*mcpClient, error) {
	cmdPath := expandMcpPath(cfg.Command)
	if cmdPath == "" {
		return nil, errors.New("empty command in MCP server config")
	}
	args := make([]string, len(cfg.Args))
	for i, a := range cfg.Args {
		args[i] = os.ExpandEnv(a)
	}

	cmd := exec.Command(cmdPath, args...)
	hideWindow(cmd)
	if cwd := expandMcpPath(cfg.Cwd); cwd != "" {
		cmd.Dir = cwd
	}
	if len(cfg.Env) > 0 {
		extras := make([]string, 0, len(cfg.Env))
		for k, v := range cfg.Env {
			extras = append(extras, k+"="+os.ExpandEnv(v))
		}
		cmd.Env = hostEnv(extras)
	}

	stderrBuf := &ringStderr{max: maxMcpStderrBytes}
	cmd.Stderr = stderrBuf

	sdkClient := newSDKClient()
	tr := &mcp.CommandTransport{
		Command:           cmd,
		TerminateDuration: mcpStopGrace,
		MaxLineLength:     maxMcpMessageBytes,
	}
	session, err := sdkClient.Connect(ctx, tr, nil)
	if err != nil {
		if cmd.Process != nil && cmd.Process.Pid > 0 {
			killProcessTree(cmd.Process.Pid)
		}
		tail := stderrBuf.Tail()
		if tail != "" {
			return nil, fmt.Errorf("%w (stderr: %s)", err, tail)
		}
		return nil, err
	}
	pgid := 0
	if cmd.Process != nil {
		pgid = cmd.Process.Pid
	}
	return newMCPClientWrapper(name, sdkClient, session, pgid, stderrBuf), nil
}

type headerRoundTripper struct {
	base    http.RoundTripper
	headers map[string]string
}

func (rt *headerRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if len(rt.headers) == 0 {
		return rt.base.RoundTrip(req)
	}
	cloned := req.Clone(req.Context())
	for k, v := range rt.headers {
		if cloned.Header.Get(k) == "" {
			cloned.Header.Set(k, v)
		}
	}
	return rt.base.RoundTrip(cloned)
}

func startHTTPMcpClient(ctx context.Context, name string, cfg McpServerConfig) (*mcpClient, error) {
	endpoint := cfg.remoteURL()
	if endpoint == "" {
		return nil, errors.New("empty serverUrl in MCP server config")
	}
	headers := make(map[string]string, len(cfg.Headers))
	for k, v := range cfg.Headers {
		k = strings.TrimSpace(k)
		if k == "" {
			continue
		}
		headers[k] = os.ExpandEnv(v)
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

	httpClient := &http.Client{
		Transport: &headerRoundTripper{
			base:    baseTransport,
			headers: headers,
		},
	}

	sdkClient := newSDKClient()
	if strings.EqualFold(strings.TrimSpace(cfg.Type), "sse") {
		tr := &mcp.SSEClientTransport{
			Endpoint:     endpoint,
			HTTPClient:   httpClient,
			MaxEventSize: maxMcpMessageBytes,
		}
		session, err := sdkClient.Connect(ctx, tr, nil)
		if err != nil {
			return nil, err
		}
		return newMCPClientWrapper(name, sdkClient, session, 0, nil), nil
	}

	streamTr := &mcp.StreamableClientTransport{
		Endpoint:     endpoint,
		HTTPClient:   httpClient,
		MaxEventSize: maxMcpMessageBytes,
	}
	session, err := sdkClient.Connect(ctx, streamTr, nil)
	if err == nil {
		return newMCPClientWrapper(name, sdkClient, session, 0, nil), nil
	}

	// Fallback to legacy HTTP+SSE transport when explicitly pointed at an SSE endpoint
	// or when Streamable HTTP is rejected.
	if ctx.Err() == nil && shouldFallbackToSSE(endpoint, err) {
		sseTr := &mcp.SSEClientTransport{
			Endpoint:     endpoint,
			HTTPClient:   httpClient,
			MaxEventSize: maxMcpMessageBytes,
		}
		if sseSess, sseErr := sdkClient.Connect(ctx, sseTr, nil); sseErr == nil {
			return newMCPClientWrapper(name, sdkClient, sseSess, 0, nil), nil
		}
	}
	return nil, err
}

func shouldFallbackToSSE(endpoint string, err error) bool {
	if u, perr := url.Parse(endpoint); perr == nil {
		if strings.HasSuffix(strings.ToLower(strings.TrimRight(u.Path, "/")), "/sse") {
			return true
		}
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "404") ||
		strings.Contains(msg, "405") ||
		strings.Contains(msg, "method not allowed") ||
		strings.Contains(msg, "not found")
}
