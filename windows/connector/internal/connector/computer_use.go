// SPDX-License-Identifier: MIT
package connector

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"log"
	"slices"
	"strings"
	"sync"
	"time"

	"gemini-connector/internal/cua"
	"gemini-connector/internal/ipc"
	"gemini-connector/internal/proto"
	"gemini-connector/internal/tools"
)

const (
	cuaHeartbeat       = 10 * time.Second
	cuaDecisionTimeout = 10 * time.Second // local route verification, no second dialog
)

// The shell owns the saved switch. A live grant lasts only while the shell
// renews its heartbeat, for one account generation and one conversation.
// Switching conversations replaces the grant, never the target of a live one.
type cuaGrant struct {
	account                string
	seq                    uint64
	boundary               uint64
	registration           string
	mcp, listed, noRequest bool
	openChat               string
	openUntil              time.Time
	openAmbiguous          bool
	retried                bool
	heartbeat, decideBy    time.Time
	ctx                    context.Context
	cancel                 context.CancelFunc
	backend                cua.Backend
	dispatcher             *cua.Dispatcher
	stream                 *toolStream
	detach                 func() bool
	chat, requestID        string
	approved               chan struct{}
}

type computerUse struct {
	mu         sync.Mutex
	grant      *cuaGrant
	tokens     *TokenSink
	logger     *log.Logger
	newBackend func() (cua.Backend, error)
	request    func(id, account, chat, action string) bool
	changed    func()
}

func (c *computerUse) validLocked(g *cuaGrant) bool {
	if g == nil || c.grant != g || g.ctx.Err() != nil || (g.stream != nil && g.stream.Err() != nil) {
		return false
	}
	key, seq, valid := c.tokens.State()
	now := time.Now()
	return valid && key == g.account && seq == g.seq && now.Before(g.heartbeat) && (g.requestID == "" || now.Before(g.decideBy))
}

func (c *computerUse) stop() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.revokeLocked(c.grant)
}

func (c *computerUse) revokeLocked(g *cuaGrant) {
	if g == nil || c.grant != g {
		return
	}
	c.grant = nil
	g.cancel() // cancel waits and input before synchronizing with the dispatcher
	if g.detach != nil {
		g.detach()
	}
	g.dispatcher.Close()
	if err := g.backend.Close(); err != nil {
		c.logger.Print("[connector] Computer Use: input cleanup failed")
	}
	c.changed()
}

// A stalled or lost shell must not leave an active desktop without a stop UI.
func (c *computerUse) watch(g *cuaGrant) {
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-g.ctx.Done():
		case <-ticker.C:
		}
		c.mu.Lock()
		valid := c.validLocked(g)
		if !valid {
			c.revokeLocked(g)
		}
		c.mu.Unlock()
		if !valid {
			return
		}
	}
}

func (c *computerUse) command(cmd, account, id string, allow bool) (ipc.CUAStatus, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	off := ipc.CUAStatus{}
	g := c.grant
	if cmd == "CUA_STOP" {
		c.revokeLocked(g)
		return off, nil
	}
	if !c.validLocked(g) {
		c.revokeLocked(g)
		g = nil
	}
	if cmd == "CUA_STATUS" && g == nil {
		return off, nil
	}
	key, seq, valid := c.tokens.State()
	if !valid || account == "" || key != account {
		return off, errDeviceNotAuthorized
	}
	now := time.Now()
	switch cmd {
	case "CUA_START", "CUA_START_MCP":
		if g != nil {
			return off, errors.New("computer-use-already-enabled")
		}
		backend, err := c.newBackend()
		if err != nil {
			return off, errors.New("computer-use-unavailable")
		}
		g = &cuaGrant{account: key, seq: seq, boundary: toolOrder.Add(1), registration: "pending", heartbeat: now.Add(cuaHeartbeat), backend: backend,
			mcp: cmd == "CUA_START_MCP", dispatcher: cua.NewDispatcher(backend, c.logger)}
		g.ctx, g.cancel = context.WithCancel(context.Background())
		c.grant = g
		go c.watch(g)
		c.changed()
	case "CUA_STATUS":
		g.heartbeat = now.Add(cuaHeartbeat)
	case "CUA_DECIDE":
		if g == nil || id == "" || id != g.requestID {
			return off, errors.New("stale-computer-use-request")
		}
		if !allow {
			c.revokeLocked(g)
			return off, nil
		}
		g.requestID = ""
		close(g.approved)
	default:
		return off, errors.New("unsupported-computer-use-command")
	}
	// Discovery is not authorization. Correlate only the first, recent catalog
	// with a pending launch card. This never replaces the actual RPC route check.
	var openChat string
	if g.mcp && !g.openAmbiguous && g.chat == "" && now.Before(g.openUntil) {
		openChat = g.openChat
	}
	return ipc.CUAStatus{Enabled: true, Active: g.stream != nil && g.requestID == "",
		Registration: g.registration, Retried: g.retried, MCP: g.mcp, Listed: g.listed, NoRequest: g.noRequest, OpenChat: openChat}, nil
}

// Capture the specific grant along with the advertised bit. A reply to an
// earlier registration cannot certify a new grant, even for the same user.
func (c *computerUse) capabilities(caps []int32, owner deviceAuth) ([]int32, *cuaGrant) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if g := c.grant; c.validLocked(g) && g.account == owner.accountKey && g.seq == owner.acctSeq {
		return append(caps, proto.CapabilityComputerUse), g
	}
	return caps, nil
}

func (c *computerUse) registered(g *cuaGrant, deviceID string, resp *proto.RegisterDeviceResponse, err error) {
	if g == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.validLocked(g) {
		return
	}
	// Some responses omit the device or all capabilities. A successful RPC
	// alone is not evidence that Gemini attached the tools to a conversation.
	state := "submitted"
	if err != nil {
		state = "failed"
	} else if resp != nil && resp.DeviceRegistration != nil {
		info := resp.DeviceRegistration.DesktopInfo
		if info != nil && (info.DeviceID == "" || strings.EqualFold(info.DeviceID, deviceID)) && len(info.SupportedClientCapabilities) > 0 {
			state = "missing"
			if slices.Contains(info.SupportedClientCapabilities, proto.CapabilityComputerUse) {
				state = "confirmed"
			}
		}
	}
	g.registration = state
	c.logger.Printf("[connector] CUA registration: sent=492 response=%s retried=%t", state, g.retried)
}

func (c *computerUse) IsSensitiveTool(name string, args map[string]any) bool {
	return cua.IsToolName(name) || tools.IsDesktopMCPCall(name, args)
}

// Listing a static schema neither selects a conversation nor touches the desktop.
// A later invocation must independently pass claim and the shell route check.
func (c *computerUse) DesktopVisible(ctx context.Context, meta tools.ExecContext, collision bool) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	g := c.grant
	stream, ok := ctx.(*toolStream)
	if !ok || stream.Err() != nil || !c.validLocked(g) || !g.mcp || stream.opened <= g.boundary || stream.acctSeq != g.seq || meta.AccountKey != g.account || strings.TrimSpace(meta.ChatID) == "" || (g.chat != "" && g.chat != meta.ChatID) || (g.stream != nil && g.stream != stream) {
		return false
	}
	if collision || (g.openChat != "" && g.openChat != meta.ChatID) {
		g.openAmbiguous = true
	}
	if !g.listed {
		g.openChat, g.openUntil = meta.ChatID, time.Now().Add(90*time.Second)
		g.listed = true
		c.logger.Print("[connector] CUA: included built-in desktop tools in MCP catalog")
	}
	return true
}

func (c *computerUse) AllowResult(ctx context.Context, meta tools.ExecContext) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	g := c.grant
	if !c.validLocked(g) {
		// Cancellation can wake the tool before the stream's AfterFunc runs.
		// Finish input cleanup before returning a stopped response in either order.
		c.revokeLocked(g)
		return false
	}
	return g.stream != nil && g.stream == ctx && g.chat == meta.ChatID && g.account == meta.AccountKey && g.requestID == ""
}

// Keep the window binding, but never carry held input, element IDs or a
// stream authorization into another turn. EOF, cancellation and transport
// errors do not take this path: the stream cancellation revokes the grant.
func (c *computerUse) StreamCompleted(ctx context.Context) {
	c.mu.Lock()
	defer c.mu.Unlock()
	g := c.grant
	if !c.validLocked(g) {
		c.revokeLocked(g)
		return
	}
	if g.stream == nil {
		// A newly opened turn completed without any visual request. Refresh
		// the device once for the next turn. Never replay a prompt, renew the
		// grant, or disconnect unrelated tasks to force a new tool list.
		stream, ok := ctx.(*toolStream)
		if !ok || stream.Err() != nil || stream.acctSeq != g.seq || stream.opened <= g.boundary || g.chat != "" || g.retried || g.registration == "pending" || g.registration == "failed" {
			return
		}
		g.noRequest = true
		if g.registration == "confirmed" {
			c.logger.Print("[connector] CUA: 492 confirmed but no visual request received; not repeating registration")
			return
		}
		g.retried, g.registration = true, "pending"
		c.logger.Print("[connector] CUA: turn ended without a visual request; refreshing registration once")
		c.changed()
		return
	}
	if g.stream != ctx {
		return
	}
	if g.requestID != "" || g.detach == nil || !g.detach() {
		c.revokeLocked(g)
		return
	}
	g.dispatcher.ReleaseHeldKeys(context.Background())
	g.stream, g.detach, g.approved = nil, nil, nil
}

func (c *computerUse) claim(ctx context.Context, meta tools.ExecContext, action string, viaMCP bool) *cuaGrant {
	c.mu.Lock()
	defer c.mu.Unlock()
	g := c.grant
	stream, ok := ctx.(*toolStream)
	if !ok || stream.Err() != nil || !c.validLocked(g) || stream.acctSeq != g.seq || meta.AccountKey != g.account || strings.TrimSpace(meta.ChatID) == "" {
		return nil
	}
	// Neither native nor MCP calls from a pre-stop stream may attach to a
	// fresh grant after navigation, unlock, reconnect or manual re-enabling.
	if stream.opened <= g.boundary || (viaMCP && !g.mcp) {
		return nil
	}
	if g.stream != nil {
		if g.stream != stream || g.chat != meta.ChatID || g.requestID != "" {
			return nil
		}
		return g
	}
	if g.chat != "" && g.chat != meta.ChatID {
		return nil
	}
	g.stream, g.chat = stream, meta.ChatID
	g.noRequest = false
	c.logger.Printf("[connector] CUA: first visual request received on stream (built-in MCP=%t); checking foreground conversation", viaMCP)
	g.approved = make(chan struct{})
	g.detach = context.AfterFunc(stream, func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		c.revokeLocked(g)
	})
	var nonce [16]byte
	rand.Read(nonce[:])
	g.requestID, g.decideBy = hex.EncodeToString(nonce[:]), time.Now().Add(cuaDecisionTimeout)
	if !c.request(g.requestID, g.account, g.chat, action) {
		c.revokeLocked(g)
		return nil
	}
	return g
}

func (c *computerUse) execute(ctx context.Context, meta tools.ExecContext, action string, args map[string]any) tools.ToolResult {
	return c.run(ctx, meta, action, args, false)
}

func (c *computerUse) RunDesktop(ctx context.Context, meta tools.ExecContext, action string, args map[string]any) tools.ToolResult {
	return c.run(ctx, meta, action, args, true)
}

func (c *computerUse) run(ctx context.Context, meta tools.ExecContext, action string, args map[string]any, viaMCP bool) tools.ToolResult {
	blocked := func(code, reason string) tools.ToolResult {
		return tools.ToolResult{Data: cua.MakeErrorStruct(action, code, reason)}
	}
	if action == "get_clipboard" || action == "set_clipboard" || action == "open_file" {
		return blocked(cua.ErrCodeSecurityBlocked, "file and clipboard access disabled")
	}
	g := c.claim(ctx, meta, action, viaMCP)
	if g == nil {
		return blocked(cua.ErrCodeSecurityBlocked, "computer use is not enabled for this task")
	}
	select {
	case <-g.approved:
	case <-g.ctx.Done():
	case <-ctx.Done():
	}
	if c.AllowResult(ctx, meta) && g.ctx.Err() == nil {
		data := g.dispatcher.Execute(g.ctx, action, args)
		if c.AllowResult(ctx, meta) && g.ctx.Err() == nil {
			return tools.ToolResult{Data: data}
		}
	}
	return blocked(cua.ErrCodeUserStopped, "computer use stopped or the active Gemini conversation could not be verified")
}
