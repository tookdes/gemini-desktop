package connector

import (
	"context"
	"log"
	"sync"
	"time"

	"gemini-connector/internal/proto"
	"gemini-connector/internal/rpc"
)

const (
	AppVersion = "1.8.0"

	defaultRegisterDebounce  = 2 * time.Second
	// Stay below Gemini Web's 5m online status threshold and keep the pooled HTTP/2 connection warm.
	defaultRegisterHeartbeat = 240 * time.Second
	defaultRetryBase         = 2 * time.Second
	defaultRetryMax          = 60 * time.Second
)

// BuildCapabilities returns the exact ClientCapability numbers for the active flags.
func BuildCapabilities(netPolicy proto.NetworkAccessPolicy, allowPerChat, vmCoexist, fullFSAccess, pythonTool, browserTools, browserScriptTools bool) []int32 {
	caps := []int32{
		proto.CapabilityCoreA,
		proto.CapabilityCoreB,
		proto.CapabilityCoreC,
		proto.CapabilityCoreD,
		proto.CapabilityCoreE,
		proto.CapabilityCoreF,
		proto.CapabilityCoreG,
	}
	if pythonTool {
		caps = append(caps, proto.CapabilityPythonTool)
	}
	if fullFSAccess {
		caps = append(caps, proto.CapabilityFullFSAccess)
	}
	if browserTools {
		caps = append(caps, proto.CapabilityBrowserTools)
		if browserScriptTools {
			caps = append(caps, proto.CapabilityBrowserScriptTools)
		}
	}
	if allowPerChat {
		caps = append(caps, proto.CapabilityNetworkPerChat)
	}
	if vmCoexist {
		caps = append(caps, proto.CapabilityVMCoexistence)
	}
	if netPolicy == proto.NetworkAccessNever {
		caps = append(caps, proto.CapabilityNetworkNever)
	}
	return caps
}

// BuildRegisterDeviceRequest builds a RegisterDeviceRequest aligned 1:1 with 1.25.1.
func BuildRegisterDeviceRequest(
	deviceID string,
	deviceName string,
	mountedFolders []string,
	allowFolderSearch bool,
	enableRemoteCommand bool,
	netPolicy proto.NetworkAccessPolicy,
	capabilities []int32,
	now time.Time,
) *proto.RegisterDeviceRequest {
	cfs := make([]*proto.ConnectedFolder, 0, len(mountedFolders))
	for _, f := range mountedFolders {
		if f != "" {
			cfs = append(cfs, &proto.ConnectedFolder{Name: f})
		}
	}
	return &proto.RegisterDeviceRequest{
		FCMToken: deviceID,
		DeviceInfo: &proto.DeviceInfo{
			AppVersion: AppVersion,
		},
		DesktopDeviceInfo: &proto.DesktopDeviceInfo{
			DeviceName:                  deviceName,
			ConnectedFolders:            cfs,
			LastRegisteredTime:          proto.TimestampFromTime(now.UTC()),
			DeviceID:                    deviceID,
			SupportedClientCapabilities: capabilities,
			EnableRemoteCommand:         enableRemoteCommand,
			Consent: &proto.Consent{
				FindFoldersConsented: allowFolderSearch,
				NetworkAccessPolicy:  netPolicy,
			},
		},
	}
}

// DeviceRegistrar debounces and periodically heartbeats RegisterDevice calls.
type DeviceRegistrar struct {
	debounce         time.Duration
	heartbeat        time.Duration
	retryBase        time.Duration
	retryMax         time.Duration
	hasDeviceID      func() bool
	hasValidToken    func() bool
	acctGen          func() uint64
	authGen          func() uint64
	registerFn       func(context.Context) error
	onRegistered     func(reason string)
	onRegisterFailed func()
	onAuthError      func()
	onAuthErrorSeq   func(uint64)
	onNeedToken      func()
	log              *log.Logger

	mu            sync.Mutex
	pending       bool
	pendingReason string
	triggerSeq    uint64
	wakeCh        chan struct{}
	wakeNowCh     chan struct{}
}

// RegistrarConfig configures a DeviceRegistrar.
type RegistrarConfig struct {
	Debounce         time.Duration
	Heartbeat        time.Duration
	RetryBase        time.Duration
	RetryMax         time.Duration
	HasDeviceID      func() bool
	HasValidToken    func() bool
	AcctGen          func() uint64
	AuthGen          func() uint64
	RegisterFn       func(context.Context) error
	OnRegistered     func(reason string)
	OnRegisterFailed func()
	OnAuthError      func()
	OnAuthErrorSeq   func(uint64)
	OnNeedToken      func()
	Logger           *log.Logger
}

// NewDeviceRegistrar constructs a DeviceRegistrar with default timings (2s debounce, 240s heartbeat).
func NewDeviceRegistrar(cfg RegistrarConfig) *DeviceRegistrar {
	debounce := cfg.Debounce
	if debounce <= 0 {
		debounce = defaultRegisterDebounce
	}
	heartbeat := cfg.Heartbeat
	if heartbeat <= 0 {
		heartbeat = defaultRegisterHeartbeat
	}
	retryBase := cfg.RetryBase
	if retryBase <= 0 {
		retryBase = defaultRetryBase
	}
	retryMax := cfg.RetryMax
	if retryMax <= 0 {
		retryMax = defaultRetryMax
	}
	logger := cfg.Logger
	if logger == nil {
		logger = log.Default()
	}
	return &DeviceRegistrar{
		debounce:         debounce,
		heartbeat:        heartbeat,
		retryBase:        retryBase,
		retryMax:         retryMax,
		hasDeviceID:      cfg.HasDeviceID,
		hasValidToken:    cfg.HasValidToken,
		acctGen:          cfg.AcctGen,
		authGen:          cfg.AuthGen,
		registerFn:       cfg.RegisterFn,
		onRegistered:     cfg.OnRegistered,
		onRegisterFailed: cfg.OnRegisterFailed,
		onAuthError:      cfg.OnAuthError,
		onAuthErrorSeq:   cfg.OnAuthErrorSeq,
		onNeedToken:      cfg.OnNeedToken,
		log:              logger,
		wakeCh:           make(chan struct{}, 1),
		wakeNowCh:        make(chan struct{}, 1),
	}
}

func (r *DeviceRegistrar) setPendingLocked(reason string) {
	r.triggerSeq++
	r.pending = true
	if r.pendingReason == "" {
		r.pendingReason = reason
	} else if reason == "capabilities_changed" {
		r.pendingReason = reason
	} else if reason != "" && r.pendingReason != "capabilities_changed" && r.pendingReason != reason {
		r.pendingReason = reason
	}
}

// Trigger schedules a debounced RegisterDevice call with reason.
func (r *DeviceRegistrar) Trigger(reason string) {
	r.mu.Lock()
	r.setPendingLocked(reason)
	r.mu.Unlock()

	select {
	case r.wakeCh <- struct{}{}:
	default:
	}
}

// TriggerImmediate schedules a RegisterDevice call bypassing the debounce window.
func (r *DeviceRegistrar) TriggerImmediate(reason string) {
	r.mu.Lock()
	r.setPendingLocked(reason)
	r.mu.Unlock()

	select {
	case r.wakeNowCh <- struct{}{}:
	default:
	}
}

// Run executes the registration debounce/heartbeat/retry loop until ctx is canceled.
func (r *DeviceRegistrar) Run(ctx context.Context) {
	var debounceTimer *time.Timer
	var debounceC <-chan time.Time
	heartbeatTicker := time.NewTicker(r.heartbeat)
	defer heartbeatTicker.Stop()

	retryDelay := r.retryBase
	var retryTimer *time.Timer
	var retryC <-chan time.Time

	stopTimers := func() {
		if debounceTimer != nil {
			debounceTimer.Stop()
		}
		if retryTimer != nil {
			retryTimer.Stop()
		}
	}
	defer stopTimers()

	for {
		select {
		case <-ctx.Done():
			return
		case <-r.wakeNowCh:
			if debounceTimer != nil {
				if !debounceTimer.Stop() {
					select {
					case <-debounceTimer.C:
					default:
					}
				}
				debounceC = nil
			}
			if retryTimer != nil {
				if !retryTimer.Stop() {
					select {
					case <-retryTimer.C:
					default:
					}
				}
				retryC = nil
			}
			r.attempt(ctx, &retryDelay, &retryTimer, &retryC)
		case <-r.wakeCh:
			if debounceTimer == nil {
				debounceTimer = time.NewTimer(r.debounce)
			} else {
				if !debounceTimer.Stop() {
					select {
					case <-debounceTimer.C:
					default:
					}
				}
				debounceTimer.Reset(r.debounce)
			}
			debounceC = debounceTimer.C
		case <-heartbeatTicker.C:
			r.mu.Lock()
			r.triggerSeq++
			r.pending = true
			if r.pendingReason == "" {
				r.pendingReason = "heartbeat"
			}
			r.mu.Unlock()
			r.attempt(ctx, &retryDelay, &retryTimer, &retryC)
		case <-debounceC:
			debounceC = nil
			r.attempt(ctx, &retryDelay, &retryTimer, &retryC)
		case <-retryC:
			retryC = nil
			r.attempt(ctx, &retryDelay, &retryTimer, &retryC)
		}
	}
}

func (r *DeviceRegistrar) attempt(ctx context.Context, retryDelay *time.Duration, retryTimer **time.Timer, retryC *<-chan time.Time) {
	r.mu.Lock()
	if !r.pending {
		r.mu.Unlock()
		return
	}
	seq := r.triggerSeq
	reason := r.pendingReason
	r.mu.Unlock()

	if r.hasDeviceID != nil && !r.hasDeviceID() {
		return
	}
	if r.hasValidToken != nil && !r.hasValidToken() {
		if r.onNeedToken != nil {
			r.onNeedToken()
		}
		return
	}

	var startAcctGen, startAuthGen uint64
	if r.acctGen != nil {
		startAcctGen = r.acctGen()
	}
	if r.authGen != nil {
		startAuthGen = r.authGen()
	}
	callCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	err := r.registerFn(callCtx)
	cancel()

	if err == nil {
		if r.acctGen != nil && r.acctGen() != startAcctGen {
			r.log.Printf("[connector] RegisterDevice succeeded (%s) for superseded account; ignoring.", reason)
			return
		}
		r.mu.Lock()
		if r.triggerSeq == seq {
			r.pending = false
			r.pendingReason = ""
		}
		r.mu.Unlock()
		*retryDelay = r.retryBase
		r.log.Printf("[connector] RegisterDevice succeeded (%s).", reason)
		if r.onRegistered != nil {
			r.onRegistered(reason)
		}
		return
	}

	if ctx.Err() != nil {
		return
	}
	r.log.Printf("[connector] RegisterDevice failed (%s): %v", reason, err)
	// A late failure must not replace the active account's status. Still
	// schedule the normal retry: a same-account refresh need not trigger one.
	staleAuth := r.authGen != nil && r.authGen() != startAuthGen
	if r.onRegisterFailed != nil && !staleAuth && (r.acctGen == nil || r.acctGen() == startAcctGen) {
		r.onRegisterFailed()
	}
	if rpc.IsAuthError(err) {
		if r.onAuthErrorSeq != nil && r.authGen != nil {
			r.onAuthErrorSeq(startAuthGen)
		} else if r.onAuthError != nil && !staleAuth {
			r.onAuthError()
		}
	}

	delay := *retryDelay
	if *retryTimer == nil {
		*retryTimer = time.NewTimer(delay)
	} else {
		(*retryTimer).Reset(delay)
	}
	*retryC = (*retryTimer).C
	*retryDelay *= 2
	if *retryDelay > r.retryMax {
		*retryDelay = r.retryMax
	}
}
