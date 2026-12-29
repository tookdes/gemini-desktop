// SPDX-License-Identifier: MIT
package connector

// Windows connector wiring. File, command, browser and visual tools have
// separate policies. Only the shell may restore a saved switch; this process
// accepts live grants and bearer tokens solely over inherited IPC.
//
// Nothing here logs tokens, account keys, device IDs, or user file paths.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"gemini-connector/internal/cua"
	"gemini-connector/internal/ipc"
	"gemini-connector/internal/proto"
	"gemini-connector/internal/rpc"
	"gemini-connector/internal/tools"
)

const (
	windowsReconcileInterval = 300 * time.Millisecond
	windowsMonitorInterval   = 5 * time.Second
	windowsSleepThreshold    = 15 * time.Second
	windowsDefaultDeviceName = "windows-desktop"
)

// windowsConnector ties together IPC, Auth, FolderStore, Dispatcher, gRPC client,
// DeviceRegistrar, SessionManager and the environment monitor for the Windows
// file-restricted edition.
type windowsConnector struct {
	stateDir   string
	log        *log.Logger
	deviceName string

	devMu        sync.Mutex
	deviceID     string
	registerGate chan struct{} // order automatic and manual capability updates

	tokens        *TokenSink
	folders       *tools.FolderStore
	sandbox       *tools.Sandbox
	sandboxPolicy *tools.SandboxPolicyStore
	mcp           *tools.McpManager
	browser       *tools.BrowserManager
	skills        *tools.SkillManager
	attachments   *tools.AttachmentManager
	drive         *tools.DriveManager
	dispatcher    *tools.Dispatcher
	rpcClient     *rpc.Client
	registrar     *DeviceRegistrar
	sessions      *SessionManager
	monitor       *windowsMonitor
	computerUse   computerUse
	ipcServer     *ipc.Server
}

// RunWindows builds and runs the Windows connector until ctx is canceled, the
// parent shell sends BYE, or the inherited stdio transport closes.
//
// stateDir is where the device ID, mounted-folder state, etc. are persisted.
// logger may be nil (defaults to log.Default(); the Windows main passes a
// discard logger so nothing is written to disk).
func RunWindows(ctx context.Context, stateDir string, logger *log.Logger) error {
	if logger == nil {
		logger = log.Default()
	}
	if ctx == nil {
		ctx = context.Background()
	}

	dir := strings.TrimSpace(stateDir)
	if dir == "" {
		base, err := os.UserConfigDir()
		if err != nil {
			return fmt.Errorf("windows connector: state directory is required: %w", err)
		}
		dir = filepath.Join(base, "Gemini Enhanced", "tasks")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("windows connector: create state directory: %w", err)
	}

	w, err := newWindowsConnector(dir, logger)
	if err != nil {
		return err
	}
	return w.run(ctx)
}

func newWindowsConnector(stateDir string, logger *log.Logger) (*windowsConnector, error) {
	w := &windowsConnector{
		stateDir:     stateDir,
		log:          logger,
		deviceName:   windowsDeviceName(),
		tokens:       NewTokenSink(logger),
		registerGate: make(chan struct{}, 1),
	}

	// Persisted device identity (not a credential). The shell may override it via HELLO.
	if id, err := windowsLoadOrCreateDeviceID(w.deviceIDPath()); err == nil {
		w.deviceID = id
	} else {
		logger.Printf("[connector] Windows connector: could not prepare device identity: %v", err)
	}

	policyPath := filepath.Join(stateDir, "sandbox.json")
	policyStore, err := tools.NewSandboxPolicyStore(policyPath)
	if err != nil {
		return nil, fmt.Errorf("windows connector: init sandbox policy: %w", err)
	}
	w.sandboxPolicy = policyStore
	w.sandbox = tools.NewSandbox()
	w.sandbox.SetPolicy(policyStore)

	// Folder association is owned by tools.FolderStore; its change callback pushes
	// FOLDERS_CHANGED to the shell and schedules a re-registration.
	folders, err := tools.NewFolderStore(stateDir, nil, func(affectedChats []string) {
		if w.ipcServer != nil {
			if len(affectedChats) == 0 {
				w.ipcServer.NotifyFoldersChanged("")
			} else {
				for _, ch := range affectedChats {
					w.ipcServer.NotifyFoldersChanged(ch)
				}
			}
		}
		if w.registrar != nil {
			w.registrar.Trigger("folders_changed")
		}
	}, w.sandbox.EffectiveAvailable())
	if err != nil {
		return nil, fmt.Errorf("windows connector: init folder store: %w", err)
	}
	folders.SetPolicy(policyStore)
	w.folders = folders

	backupMgr := &tools.BackupManager{
		Folders: folders,
		Policy:  policyStore,
		Logger:  logger,
		OnOutcome: func(tool, outcome string, size int64) {
			if w.ipcServer != nil {
				w.ipcServer.NotifyBackupOutcome(tool, outcome, size)
			}
		},
	}

	// Initialize dynamic proxy and install rpc.ProxyFunc on DefaultTransport BEFORE
	// constructing AttachmentManager/MCP/Skills/Drive so cloned transports inherit it.
	if err := rpc.InitProxyFromEnv(); err != nil {
		logger.Printf("[connector] Warning: invalid startup proxy config: %v", err)
	}
	if dt, ok := http.DefaultTransport.(*http.Transport); ok {
		dt.Proxy = rpc.ProxyFunc
	}

	w.attachments = tools.NewAttachmentManager(w.tokens, logger)
	w.mcp = tools.NewMcpManager(resolveWindowsMcpConfigPath(stateDir, policyStore.UseAntigravityMcp()), logger)
	w.mcp.SetAttachments(w.attachments)
	w.browser = tools.NewBrowserManager("", false, filepath.Join(stateDir, "browser.json"), logger)
	w.browser.SetPolicy(policyStore)
	w.browser.SetForceFlags(false, false)
	w.skills = tools.NewSkillManager(filepath.Join(stateDir, "skills-cache"), w.tokens, logger)
	w.drive = tools.NewDriveManager(w.tokens, folders, backupMgr, logger)

	w.dispatcher = tools.NewDispatcher(tools.Config{
		Folders:             folders,
		Backup:              backupMgr,
		Commands:            tools.NewCommandManager(w.sandbox),
		MCP:                 w.mcp,
		Browser:             w.browser,
		Skills:              w.skills,
		Attachments:         w.attachments,
		Drive:               w.drive,
		EnableRemoteCommand: true,
		EnablePythonTool:    true,
		NetworkPolicy:       proto.NetworkAccessAsk,
		Logger:              logger,
	})

	// Real production gRPC endpoint; authentication is supplied by the TokenSink.
	endpoint, err := rpc.ResolveEndpoint(rpc.EnvProd, "")
	if err != nil {
		return nil, fmt.Errorf("windows connector: resolve endpoint: %w", err)
	}
	rpcClient, err := rpc.NewClient(rpc.ClientConfig{
		Endpoint:      endpoint,
		TokenProvider: w.tokens,
	})
	if err != nil {
		return nil, fmt.Errorf("windows connector: init rpc client: %w", err)
	}
	w.rpcClient = rpcClient

	opener := newWindowsStreamOpener(rpcClient.ExecuteRemoteTools, rpcClient.Close, nil, logger)

	w.computerUse = computerUse{
		tokens: w.tokens, logger: logger, newBackend: cua.NewWindowsBackend,
		request: func(id, account, chat, action string) bool {
			return w.ipcServer != nil && w.ipcServer.RequestCUA(id, account, chat, action)
		},
		changed: func() {
			// Advertise immediately without cancelling unrelated running tasks.
			w.registrar.TriggerImmediate("computer_use_changed")
		},
	}
	w.dispatcher.ComputerUse = w.computerUse.execute
	w.dispatcher.DesktopMCP = &w.computerUse
	w.sessions = NewSessionManager(SessionManagerConfig{
		SensitiveTools:      &w.computerUse,
		DetachedIdleTimeout: 10 * time.Minute, // Tasks web completion can precede the last tool result.
		Opener:              opener.Open,
		DeviceID:            w.getDeviceID,
		AuthState:           w.tokens.State,
		AuthGen:             w.tokens.SetSeq,
		OnAuthError:         w.tokens.MarkInvalid,
		OnAuthErrorSeq:      w.tokens.MarkInvalidIfSeq,
		OnNeedToken:         w.tokens.RequestRefreshIfExpired,
		OnSessionEnd: func(chatID string) {
			if w.dispatcher != nil && w.dispatcher.Commands != nil {
				w.dispatcher.Commands.TerminateChat(chatID)
			}
			if w.mcp != nil {
				w.mcp.ScheduleStopChat(chatID)
			}
			if w.browser != nil {
				w.browser.StopChat(chatID)
			}
		},
		Dispatcher:    w.dispatcher,
		Folders:       w.folders,
		ToolLogDetail: windowsToolLogDetail(),
		Logger:        logger,
	})
	sessMgr := w.sessions

	w.registrar = NewDeviceRegistrar(RegistrarConfig{
		HasDeviceID:   func() bool { return w.getDeviceID() != "" },
		HasValidToken: w.tokens.HasValidToken,
		AuthGen:       w.tokens.SetSeq,
		AcctGen:       w.tokens.AcctSeq,
		RegisterFn:    w.registerDeviceOnce,
		OnRegisterFailed: func() {
			w.notifyStatus("registration-failed", w.tokens.AccountKey())
		},
		OnRegistered: func(reason string) {
			w.notifyStatus("registered", w.tokens.AccountKey())
			if sessMgr != nil {
				if reason == "capabilities_changed" {
					sessMgr.ReconnectAll(reason)
				} else {
					sessMgr.RetryFailed("registered")
				}
			}
		},
		OnAuthError:    w.tokens.MarkInvalid,
		OnAuthErrorSeq: w.tokens.MarkInvalidIfSeq,
		OnNeedToken:    w.tokens.RequestRefreshIfExpired,
		Logger:         logger,
	})

	w.monitor = newWindowsMonitor(windowsMonitorConfig{
		OnEnvChange: w.handleEnvChange,
		Logger:      logger,
	})

	// Token sink callbacks: drive the shell token request and account switching.
	w.tokens.SetCallbacks(
		func() {
			if w.ipcServer != nil {
				w.ipcServer.NotifyTokenRequest()
			}
		},
		func(accountKey string, _ uint64) {
			w.computerUse.stop()
			if w.mcp != nil {
				w.mcp.CloseAll()
			}
			if w.browser != nil {
				w.browser.CloseAll()
			}
			if w.folders != nil {
				w.folders.SetActiveAccount(accountKey, "")
			}
			if w.registrar != nil {
				w.registrar.Trigger("account_switch")
			}
		},
		func(reason string) {
			if w.registrar != nil {
				w.registrar.Trigger(reason)
			}
		},
	)

	srv, err := ipc.Listen("stdio", ipc.Hooks{
		OnHello: func(deviceID string) {
			if strings.TrimSpace(deviceID) != "" {
				w.setDeviceID(deviceID)
			} else if w.getDeviceID() == "" {
				if id, e := windowsLoadOrCreateDeviceID(w.deviceIDPath()); e == nil {
					w.setDeviceID(id)
				}
			}
			if w.registrar != nil {
				w.registrar.Trigger("hello")
			}
		},
		OnToken: func(accessToken string, expiresAtMs int64, accountKey string) {
			w.tokens.Set(accessToken, expiresAtMs, accountKey)
		},
		OnClearAccount: func(accountKey string) bool {
			wasActive := w.tokens.AccountKey() == accountKey
			if wasActive {
				w.computerUse.stop()
			}
			w.tokens.ClearAccount(accountKey)
			if sessMgr != nil {
				sessMgr.AbortAccountAndWait(accountKey)
			}
			if wasActive {
				if w.mcp != nil {
					w.mcp.CloseAll()
				}
				if w.browser != nil {
					w.browser.CloseAll()
				}
			}
			if w.folders != nil {
				return w.folders.ClearAccount(accountKey)
			}
			return false
		},
		OnSetSessions: func(keys []string) {
			if sessMgr != nil {
				sessMgr.SetDesired(nil, keys)
			}
		},
		Folders: w.folders,
		SandboxAvail: func() bool {
			return w.sandbox.EffectiveAvailable()
		},
		SandboxPolicy: func() (bool, bool) {
			p := w.sandboxPolicy.Policy()
			return p.CommandSandbox, p.RestrictFileTools
		},
		OnSetSandboxPolicy: func(commandSandbox, restrictFileTools *bool) (bool, bool, bool, error) {
			prev := w.sandboxPolicy.Policy()
			next, err := w.sandboxPolicy.Update(commandSandbox, restrictFileTools)
			if err != nil {
				return false, false, false, err
			}
			avail := w.sandbox.EffectiveAvailable()
			if w.ipcServer != nil {
				w.ipcServer.NotifyFoldersChanged("")
			}
			if prev.RestrictFileTools != next.RestrictFileTools {
				if w.registrar != nil {
					w.registrar.TriggerImmediate("capabilities_changed")
				}
			}
			return next.CommandSandbox, next.RestrictFileTools, avail, nil
		},
		BrowserPolicy: func() (bool, bool) {
			p := w.sandboxPolicy.Policy()
			return p.BrowserTools, p.BrowserScriptTools
		},
		OnSetBrowserPolicy: func(browserTools, browserScriptTools *bool) (bool, bool, error) {
			prev := w.sandboxPolicy.Policy()
			next, err := w.sandboxPolicy.UpdateAll(nil, nil, browserTools, browserScriptTools)
			if err != nil {
				return false, false, err
			}
			if !next.BrowserTools && w.browser != nil {
				w.browser.CloseAll()
			}
			if next.BrowserTools && w.browser != nil {
				w.browser.InvalidateProbeCache()
			}
			if prev.BrowserTools != next.BrowserTools || prev.BrowserScriptTools != next.BrowserScriptTools {
				if w.registrar != nil {
					w.registrar.TriggerImmediate("capabilities_changed")
				}
			}
			return next.BrowserTools, next.BrowserScriptTools, nil
		},
		McpPolicy: func() bool {
			return w.sandboxPolicy.UseAntigravityMcp()
		},
		OnSetMcpPolicy: func(useAntigravityMcp *bool) (bool, error) {
			next, err := w.sandboxPolicy.UpdateMcp(useAntigravityMcp)
			if err != nil {
				return false, err
			}
			if w.mcp != nil {
				w.mcp.SetConfigPath(resolveWindowsMcpConfigPath(w.stateDir, next.UseAntigravityMcp))
			}
			return next.UseAntigravityMcp, nil
		},
		BackupPolicy: func() bool {
			return w.sandboxPolicy.FileBackupsEnabled()
		},
		OnSetBackupPolicy: func(fileBackups *bool) (bool, error) {
			next, err := w.sandboxPolicy.UpdateFileBackups(fileBackups)
			if err != nil {
				return false, err
			}
			return next.FileBackups, nil
		},
		OnSetProxy: func(mode, rawURL, bypass string) error {
			changed, err := rpc.SetProxyIfChanged(mode, rawURL, bypass)
			if err != nil {
				return err
			}
			if !changed {
				return nil
			}
			w.computerUse.stop()
			if dt, ok := http.DefaultTransport.(*http.Transport); ok {
				dt.CloseIdleConnections()
			}
			if w.attachments != nil {
				w.attachments.CloseIdleConnections()
			}
			if w.rpcClient != nil {
				w.rpcClient.Close()
			}
			if w.sessions != nil {
				w.sessions.ReconnectAll("proxy_changed")
			}
			if w.registrar != nil {
				w.registrar.TriggerImmediate("proxy_changed")
			}
			return nil
		},
		DeviceContext:      w.deviceContext,
		OnListDevices:      w.listRegisteredDevices,
		OnUnregisterDevice: w.unregisterRegisteredDevice,
		OnReregisterDevice: w.reregisterCurrentDevice,
		Logger:             logger,
	})
	if err != nil {
		rpcClient.Close()
		return nil, fmt.Errorf("windows connector: init ipc: %w", err)
	}
	w.ipcServer = srv
	srv.OnCUA = w.computerUse.command
	w.dispatcher.OnResultDetail = srv.NotifyToolDetail

	return w, nil
}

func (w *windowsConnector) run(ctx context.Context) error {
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	defer func() {
		if w.dispatcher != nil && w.dispatcher.Commands != nil {
			w.dispatcher.Commands.TerminateAll()
		}
		if w.mcp != nil {
			w.mcp.CloseAll()
		}
		if w.browser != nil {
			w.browser.CloseAll()
		}
	}()

	// Prompt the handshake once goroutines are up (registrar asks for a token when needed).
	if w.registrar != nil {
		w.registrar.Trigger("startup")
	}

	reconcileStop := make(chan struct{})
	go func() {
		defer close(reconcileStop)
		ticker := time.NewTicker(windowsReconcileInterval)
		defer ticker.Stop()
		for {
			select {
			case <-runCtx.Done():
				return
			case <-ticker.C:
				if w.sessions != nil {
					w.sessions.Reconcile(runCtx)
				}
			}
		}
	}()

	if w.registrar != nil {
		go w.registrar.Run(runCtx)
	}
	if w.monitor != nil {
		go w.monitor.Run(runCtx)
	}
	go tools.StartPeriodicSweepWithHook(
		runCtx,
		filepath.Join(w.stateDir, "tasks"),
		tools.DefaultSweepInterval,
		tools.DefaultBackupRetention,
		tools.DefaultUnusedTaskRetention,
		w.log,
		func() {
			if w.folders != nil {
				w.folders.RetryPendingPurges()
			}
		},
	)

	if w.ipcServer == nil {
		<-runCtx.Done()
		cancel()
		<-reconcileStop
		if w.sessions != nil {
			w.sessions.Wait()
		}
		w.close()
		return nil
	}

	w.log.Printf("[connector] Windows connector ready on inherited stdio.")
	err := w.ipcServer.Serve(runCtx)
	w.computerUse.stop()
	cancel()
	<-reconcileStop
	if w.sessions != nil {
		w.sessions.Wait()
	}
	w.close()

	if err != nil && !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	return nil
}

func (w *windowsConnector) close() {
	if w.rpcClient != nil {
		w.rpcClient.Close()
	}
}

// windowsNetworkPolicy matches the Linux connector default ("ask").
func windowsNetworkPolicy() proto.NetworkAccessPolicy {
	return proto.NetworkAccessAsk
}

func (w *windowsConnector) registerDeviceOnce(ctx context.Context) error {
	// Manual requests are already bound on the IPC reader. Pin automatic
	// heartbeat/retry attempts too, before probing capabilities and folders.
	if _, bound := ctx.Value(deviceAuthKey{}).(deviceAuth); !bound {
		var err error
		ctx, err = w.tokens.bindDeviceAuth(ctx, "")
		if err != nil {
			return err
		}
	}
	owner := ctx.Value(deviceAuthKey{}).(deviceAuth)
	// A manual registration may overlap a grant change. Serialize the RPCs
	// and build capabilities AFTER taking the gate, never under the grant lock.
	select {
	case w.registerGate <- struct{}{}:
		defer func() { <-w.registerGate }()
	case <-ctx.Done():
		return ctx.Err()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	devID := w.getDeviceID()
	if devID == "" {
		return errors.New("cannot register device: device_id is empty")
	}
	fullFS := w.sandboxPolicy != nil && !w.sandboxPolicy.RestrictFileTools()
	pythonTool := tools.PythonAvailable()
	browserEnabled := w.browser != nil && w.browser.ToolsEnabled()
	browserTools := browserEnabled && w.browser.Available()
	browserScripts := browserTools && w.browser.ScriptsEnabled()
	caps := BuildCapabilities(windowsNetworkPolicy(), false, false, fullFS, pythonTool, browserTools, browserScripts)
	caps, grant := w.computerUse.capabilities(caps, owner)
	if w.folders.ActiveAccountKey() != owner.accountKey {
		return errDeviceAccountChanged
	}
	req := BuildRegisterDeviceRequest(
		devID,
		w.deviceName,
		w.folders.MountedPaths(),
		w.folders.AllowFolderSearch(),
		true, // remote command: matches the Linux connector registration
		windowsNetworkPolicy(),
		caps,
		time.Now(),
	)
	resp, err := w.rpcClient.RegisterDevice(ctx, req)
	if w.tokens.AcctSeq() != owner.acctSeq || w.getDeviceID() != devID {
		return errDeviceAccountChanged
	}
	w.computerUse.registered(grant, devID, resp, err)
	if err != nil && !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded) && !rpc.IsAuthError(err) {
		w.rpcClient.Close()
	}
	return err
}

const windowsDeviceRPCTimeout = 4 * time.Second

func targetSurfaceLabel(s proto.TargetSurfaceType) string {
	switch s {
	case proto.TargetSurfaceWindows:
		return "Windows"
	case proto.TargetSurfaceLinux:
		return "Linux"
	case proto.TargetSurfaceMacOS:
		return "macOS"
	default:
		return fmt.Sprintf("surface-%d", s)
	}
}

func (w *windowsConnector) deviceContext(accountKey string) (context.Context, error) {
	return w.tokens.bindDeviceAuth(context.Background(), accountKey)
}

func deviceRPCError(err error) error {
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return errors.New("timeout-or-disconnected")
	}
	return err
}

func (w *windowsConnector) listRegisteredDevices(ctx context.Context) ([]ipc.DeviceEntry, string, []string, error) {
	if w.rpcClient == nil {
		return nil, w.getDeviceID(), nil, errors.New("rpc client unavailable")
	}
	owner := ctx.Value(deviceAuthKey{}).(deviceAuth)
	ctx, cancel := context.WithTimeout(ctx, windowsDeviceRPCTimeout)
	defer cancel()

	surfaces := []proto.TargetSurfaceType{
		proto.TargetSurfaceWindows,
		proto.TargetSurfaceLinux,
		proto.TargetSurfaceMacOS,
	}
	type surfaceResult struct {
		surface proto.TargetSurfaceType
		resp    *proto.ListDevicesResponse
		err     error
	}
	results := make([]surfaceResult, len(surfaces))
	var wg sync.WaitGroup
	for i, s := range surfaces {
		wg.Add(1)
		go func(idx int, surf proto.TargetSurfaceType) {
			defer wg.Done()
			resp, err := w.rpcClient.ListDevices(ctx, &proto.ListDevicesRequest{
				TargetSurfaces: []proto.TargetSurfaceType{surf},
			})
			results[idx] = surfaceResult{surface: surf, resp: resp, err: err}
		}(i, s)
	}
	wg.Wait()
	if w.tokens.AcctSeq() != owner.acctSeq {
		return nil, "", nil, errDeviceAccountChanged
	}

	currentID := w.getDeviceID()
	byKey := make(map[string]ipc.DeviceEntry)
	var firstErr error
	var partialErrors []string
	authFailed := false
	succeeded := 0
	for _, r := range results {
		if r.err != nil {
			if firstErr == nil {
				firstErr = r.err
			}
			partialErrors = append(partialErrors, fmt.Sprintf("%s: %v", targetSurfaceLabel(r.surface), r.err))
			if rpc.IsAuthError(r.err) {
				authFailed = true
			}
			continue
		}
		succeeded++
		if r.resp == nil {
			continue
		}
		for _, dev := range r.resp.Devices {
			if dev == nil {
				continue
			}
			info := dev.DesktopDeviceInfo
			entry := ipc.DeviceEntry{
				DeliveryToken: dev.DeliveryToken,
				TargetSurface: int32(r.surface),
			}
			if info != nil {
				entry.DeviceID = strings.TrimSpace(info.DeviceID)
				entry.DeviceName = strings.TrimSpace(info.DeviceName)
				entry.OsType = int32(info.OsType)
				entry.RemoteEnabled = info.EnableRemoteCommand
				entry.ToolCount = info.ToolCount
				for _, cf := range info.ConnectedFolders {
					if cf != nil && strings.TrimSpace(cf.Name) != "" {
						entry.ConnectedFolders = append(entry.ConnectedFolders, cf.Name)
					}
				}
				if info.LastRegisteredTime != nil && (info.LastRegisteredTime.Seconds != 0 || info.LastRegisteredTime.Nanos != 0) {
					entry.LastRegisteredMs = info.LastRegisteredTime.Seconds*1000 + int64(info.LastRegisteredTime.Nanos)/1e6
				}
			}
			if entry.DeviceID == "" {
				entry.DeviceID = strings.TrimSpace(dev.DeliveryToken)
			}
			if entry.DeviceID == "" {
				continue
			}
			entry.IsCurrent = currentID != "" && strings.EqualFold(entry.DeviceID, currentID)
			key := strings.ToUpper(entry.DeviceID)
			if prev, exists := byKey[key]; !exists || entry.LastRegisteredMs > prev.LastRegisteredMs || (entry.IsCurrent && !prev.IsCurrent) {
				byKey[key] = entry
			}
		}
	}
	if authFailed {
		w.tokens.MarkInvalidIfSeq(owner.setSeq)
	}
	if (succeeded == 0 || len(byKey) == 0) && firstErr != nil {
		if !errors.Is(firstErr, context.Canceled) && !errors.Is(firstErr, context.DeadlineExceeded) && !authFailed {
			w.rpcClient.Close()
		}
		return nil, currentID, partialErrors, deviceRPCError(firstErr)
	}
	entries := make([]ipc.DeviceEntry, 0, len(byKey))
	for _, e := range byKey {
		entries = append(entries, e)
	}
	slices.SortFunc(entries, func(a, b ipc.DeviceEntry) int {
		if a.IsCurrent != b.IsCurrent {
			if a.IsCurrent {
				return -1
			}
			return 1
		}
		if a.LastRegisteredMs != b.LastRegisteredMs {
			if a.LastRegisteredMs > b.LastRegisteredMs {
				return -1
			}
			return 1
		}
		return strings.Compare(strings.ToLower(a.DeviceName), strings.ToLower(b.DeviceName))
	})
	return entries, currentID, partialErrors, nil
}

func (w *windowsConnector) unregisterRegisteredDevice(ctx context.Context, deviceID string, targetSurface int32) error {
	if w.rpcClient == nil {
		return errors.New("rpc client unavailable")
	}
	devID := strings.TrimSpace(deviceID)
	if devID == "" {
		return errors.New("device_id is required")
	}
	if cur := w.getDeviceID(); cur != "" && strings.EqualFold(devID, cur) {
		return errors.New("cannot unregister current active device; disconnect Tasks instead")
	}
	owner := ctx.Value(deviceAuthKey{}).(deviceAuth)
	surface := proto.TargetSurfaceType(targetSurface)
	if surface == proto.TargetSurfaceUnspecified {
		surface = proto.TargetSurfaceWindows
	}
	ctx, cancel := context.WithTimeout(ctx, windowsDeviceRPCTimeout)
	defer cancel()
	_, err := w.rpcClient.UnregisterDevice(ctx, &proto.UnregisterDeviceRequest{
		TargetSurface: surface,
		DeviceID:      devID,
	})
	if w.tokens.AcctSeq() != owner.acctSeq {
		return errDeviceAccountChanged
	}
	if err != nil {
		if rpc.IsAuthError(err) {
			w.tokens.MarkInvalidIfSeq(owner.setSeq)
		} else if !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded) {
			w.rpcClient.Close()
		}
	}
	return deviceRPCError(err)
}

func (w *windowsConnector) reregisterCurrentDevice(ctx context.Context) error {
	owner := ctx.Value(deviceAuthKey{}).(deviceAuth)
	ctx, cancel := context.WithTimeout(ctx, windowsDeviceRPCTimeout)
	defer cancel()
	if err := w.registerDeviceOnce(ctx); err != nil {
		if w.tokens.AcctSeq() != owner.acctSeq {
			return errDeviceAccountChanged
		}
		if w.tokens.SetSeq() == owner.setSeq {
			w.notifyStatus("registration-failed", owner.accountKey)
			if rpc.IsAuthError(err) {
				w.tokens.MarkInvalidIfSeq(owner.setSeq)
			}
		}
		return deviceRPCError(err)
	}
	w.notifyStatus("registered", owner.accountKey)
	if w.sessions != nil {
		w.sessions.RetryFailed("manual_reregister")
	}
	return nil
}

// windowsStreamOpener wraps an rpc StreamOpener so that stream retries on the
// same session context (and direct non-auth transport errors) reset the
// underlying HTTP/2 transport. Without this, long-lived connections that go
// half-open or are dropped by a proxy/NAT can leave retries stuck on a stale
// HTTP/2 connection pool.
type windowsStreamOpener struct {
	open     StreamOpener
	reset    func()
	onRetry  func()
	log      *log.Logger
	mu       sync.Mutex
	attempts map[context.Context]int
}

func newWindowsStreamOpener(open StreamOpener, reset func(), onRetry func(), logger *log.Logger) *windowsStreamOpener {
	return &windowsStreamOpener{
		open:     open,
		reset:    reset,
		onRetry:  onRetry,
		log:      logger,
		attempts: make(map[context.Context]int),
	}
}

func (o *windowsStreamOpener) Open(ctx context.Context) (*rpc.Stream[*proto.ExecuteRemoteToolsRequest, proto.ExecuteRemoteToolsResponse, *proto.ExecuteRemoteToolsResponse], error) {
	o.mu.Lock()
	o.attempts[ctx]++
	attempt := o.attempts[ctx]
	if attempt == 1 && ctx != nil {
		context.AfterFunc(ctx, func() {
			o.mu.Lock()
			delete(o.attempts, ctx)
			o.mu.Unlock()
		})
	}
	o.mu.Unlock()

	if attempt > 1 {
		if o.log != nil {
			o.log.Printf("[connector] Session stream retry (attempt %d); resetting HTTP/2 transport", attempt)
		}
		if o.reset != nil {
			o.reset()
		}
		if o.onRetry != nil {
			o.onRetry()
		}
	}

	stream, err := o.open(ctx)
	if err != nil && !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded) && !rpc.IsAuthError(err) {
		if o.reset != nil {
			o.reset()
		}
	}
	return stream, err
}

func (w *windowsConnector) notifyStatus(status, accountKey string) {
	if w.ipcServer != nil {
		w.ipcServer.NotifyStatus(status, accountKey)
	}
}

func (w *windowsConnector) handleEnvChange(reason string) {
	w.computerUse.stop()
	if w.rpcClient != nil {
		w.rpcClient.Close()
	}
	if w.registrar != nil {
		w.registrar.Trigger("env_change")
	}
	if w.sessions != nil {
		if windowsIsSleepOrStallEnvChange(reason) {
			w.sessions.ReconnectAll("env_change")
		} else {
			w.sessions.RetryFailed("env_change")
		}
	}
}

func (w *windowsConnector) deviceIDPath() string {
	return filepath.Join(w.stateDir, "device_id")
}

func (w *windowsConnector) getDeviceID() string {
	w.devMu.Lock()
	defer w.devMu.Unlock()
	return w.deviceID
}

func (w *windowsConnector) setDeviceID(id string) {
	w.devMu.Lock()
	changed := w.deviceID != id
	w.deviceID = id
	w.devMu.Unlock()
	if changed && w.registrar != nil {
		w.registrar.Trigger("device_id_changed")
	}
}

func windowsDeviceName() string {
	if h, err := os.Hostname(); err == nil {
		if name := strings.TrimSpace(h); name != "" {
			return name
		}
	}
	return windowsDefaultDeviceName
}

// windowsLoadOrCreateDeviceID reads a persisted random device ID or creates one.
// This is an opaque identifier, never a credential.
func windowsLoadOrCreateDeviceID(path string) (string, error) {
	if raw, err := os.ReadFile(path); err == nil {
		if id := strings.TrimSpace(string(raw)); id != "" {
			return id, nil
		}
	}
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	id := fmt.Sprintf("%s-%s-%s-%s-%s",
		hex.EncodeToString(b[0:4]),
		hex.EncodeToString(b[4:6]),
		hex.EncodeToString(b[6:8]),
		hex.EncodeToString(b[8:10]),
		hex.EncodeToString(b[10:16]),
	)
	if err := os.WriteFile(path, []byte(id+"\n"), 0o600); err != nil {
		return "", err
	}
	return id, nil
}

func windowsIsSleepOrStallEnvChange(reason string) bool {
	return strings.Contains(reason, "clock_skew") || strings.Contains(reason, "tick_stall")
}

// windowsSandboxAvailable reports that the Windows edition always runs in the
// restricted file-access mode. This mirrors tools.FolderStore.ListFolders, which
// advertises the same "sandbox_available" flag so the shell shows the restricted
// file tools as available rather than unavailable.
func windowsSandboxAvailable() bool { return true }

func resolveWindowsMcpConfigPath(stateDir string, useAntigravity bool) string {
	if useAntigravity {
		if p, err := tools.AntigravityMcpConfigPath(); err == nil && strings.TrimSpace(p) != "" {
			return p
		}
	}
	return filepath.Join(stateDir, "mcp_config.json")
}

func windowsToolLogDetail() string {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("GEMINI_CONNECTOR_TOOL_LOG"))) {
	case "summary", "full":
		return strings.ToLower(strings.TrimSpace(os.Getenv("GEMINI_CONNECTOR_TOOL_LOG")))
	default:
		return "off"
	}
}

// ---------------------------------------------------------------------------
// Minimal environment monitor (replaces monitor.go for the Windows build).
// Detects suspend/resume wall-vs-monotonic skew and active network changes so
// stale HTTP/2 connections are recycled promptly.
// ---------------------------------------------------------------------------

type windowsNetInterface struct {
	Name  string
	Flags net.Flags
	Addrs []string
}

type windowsMonitorConfig struct {
	Interval       time.Duration
	SleepThreshold time.Duration
	OnEnvChange    func(reason string)
	Logger         *log.Logger
}

type windowsMonitor struct {
	interval       time.Duration
	sleepThreshold time.Duration
	onEnvChange    func(reason string)
	log            *log.Logger
	monoBase       time.Time

	mu              sync.Mutex
	initialized     bool
	lastWall        time.Time
	lastMono        time.Duration
	lastFingerprint string
}

func newWindowsMonitor(cfg windowsMonitorConfig) *windowsMonitor {
	interval := cfg.Interval
	if interval <= 0 {
		interval = windowsMonitorInterval
	}
	threshold := cfg.SleepThreshold
	if threshold <= 0 {
		threshold = windowsSleepThreshold
	}
	logger := cfg.Logger
	if logger == nil {
		logger = log.Default()
	}
	return &windowsMonitor{
		interval:       interval,
		sleepThreshold: threshold,
		onEnvChange:    cfg.OnEnvChange,
		log:            logger,
		monoBase:       time.Now(),
	}
}

func (m *windowsMonitor) Run(ctx context.Context) {
	m.Step()
	ticker := time.NewTicker(m.interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			m.Step()
		}
	}
}

func (m *windowsMonitor) Step() (bool, string) {
	curWall := time.Now()
	curMono := time.Since(m.monoBase)
	fp, fpErr := windowsCurrentFingerprint()
	if fpErr != nil {
		m.log.Printf("[connector] Windows monitor: network interface inspection failed: %v", fpErr)
	}

	m.mu.Lock()
	if !m.initialized {
		m.initialized = true
		m.lastWall = curWall
		m.lastMono = curMono
		if fpErr == nil {
			m.lastFingerprint = fp
		}
		m.mu.Unlock()
		return false, ""
	}
	prevWall := m.lastWall
	prevMono := m.lastMono
	prevFP := m.lastFingerprint
	m.lastWall = curWall
	m.lastMono = curMono
	if fpErr == nil {
		m.lastFingerprint = fp
	}
	m.mu.Unlock()

	var reasons []string
	if slept, sleepReason := windowsDetectSleepWake(prevWall, curWall, prevMono, curMono, m.interval, m.sleepThreshold); slept {
		reasons = append(reasons, sleepReason)
	}
	if fpErr == nil && fp != prevFP {
		reasons = append(reasons, "network_change")
	}
	if len(reasons) == 0 {
		return false, ""
	}
	combined := strings.Join(reasons, "+")
	m.log.Printf("[connector] Environment change detected (%s); refreshing connections.", combined)
	if m.onEnvChange != nil {
		m.onEnvChange(combined)
	}
	return true, combined
}

func windowsDetectSleepWake(prevWall, curWall time.Time, prevMono, curMono, interval, threshold time.Duration) (bool, string) {
	wallDelta := curWall.Round(0).Sub(prevWall.Round(0))
	monoDelta := curMono - prevMono

	skew := wallDelta - monoDelta
	if skew < 0 {
		skew = -skew
	}
	if skew > threshold {
		return true, fmt.Sprintf("clock_skew(%s)", skew.Round(time.Millisecond))
	}
	if monoDelta > interval+threshold {
		return true, fmt.Sprintf("tick_stall(%s)", monoDelta.Round(time.Millisecond))
	}
	return false, ""
}

func windowsCurrentFingerprint() (string, error) {
	ifaces, err := windowsListInterfaces()
	if err != nil {
		return "", err
	}
	return windowsNetworkFingerprint(ifaces), nil
}

// windowsNetworkFingerprint builds a deterministic sorted fingerprint of active
// non-loopback interfaces and their routable addresses, ignoring ephemeral
// container/VM virtual adapters.
func windowsNetworkFingerprint(ifaces []windowsNetInterface) string {
	entries := make([]string, 0, len(ifaces))
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 || windowsIsIgnoredVirtualInterface(iface.Name) {
			continue
		}
		validAddrs := make([]string, 0, len(iface.Addrs))
		seenAddr := make(map[string]bool, len(iface.Addrs))
		for _, raw := range iface.Addrs {
			norm, ok := windowsNormalizeNonLoopbackAddr(raw)
			if !ok || seenAddr[norm] {
				continue
			}
			seenAddr[norm] = true
			validAddrs = append(validAddrs, norm)
		}
		if len(validAddrs) == 0 {
			continue
		}
		slices.Sort(validAddrs)
		entries = append(entries, iface.Name+"="+strings.Join(validAddrs, ","))
	}
	slices.Sort(entries)
	return strings.Join(entries, "|")
}

func windowsIsIgnoredVirtualInterface(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	if lower == "" {
		return false
	}
	for _, prefix := range []string{
		"veth", "docker", "br-", "virbr", "vmnet", "podman", "cni",
		"flannel", "cali", "kube", "lxc", "lxd", "vboxnet", "vnic",
		"vethernet", "hyper-v", "loopback",
	} {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	return false
}

func windowsNormalizeNonLoopbackAddr(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", false
	}
	if ip, ipNet, err := net.ParseCIDR(s); err == nil {
		if ip == nil || ip.IsLoopback() || ip.IsUnspecified() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() {
			return "", false
		}
		ipNet.IP = ip
		return ipNet.String(), true
	}
	if ip := net.ParseIP(s); ip != nil {
		if ip.IsLoopback() || ip.IsUnspecified() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() {
			return "", false
		}
		return ip.String(), true
	}
	return "", false
}

func windowsListInterfaces() ([]windowsNetInterface, error) {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	out := make([]windowsNetInterface, 0, len(ifaces))
	for _, iface := range ifaces {
		addrs, aerr := iface.Addrs()
		if aerr != nil {
			continue
		}
		strAddrs := make([]string, 0, len(addrs))
		for _, a := range addrs {
			if a != nil {
				strAddrs = append(strAddrs, a.String())
			}
		}
		out = append(out, windowsNetInterface{
			Name:  iface.Name,
			Flags: iface.Flags,
			Addrs: strAddrs,
		})
	}
	return out, nil
}
