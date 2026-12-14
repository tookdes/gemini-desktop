package rpc

import (
	"context"
	"fmt"
	"strings"

	"gemini-connector/internal/proto"
)

const (
	// ServiceMethodPrefix is the GeminiNotifyService gRPC service path.
	ServiceMethodPrefix = "/assistant.mobile.robin.notify.GeminiNotifyService/"
	MethodRegister      = ServiceMethodPrefix + "RegisterDevice"
	MethodListDevices   = ServiceMethodPrefix + "ListDevices"
	MethodUnregister    = ServiceMethodPrefix + "UnregisterDevice"
	MethodExecuteRemote = ServiceMethodPrefix + "ExecuteRemoteTools"
)

// Known Gemini Robin environments matching 1.24.6 nonprodtarget.
const (
	EnvProd     = "prod"
	EnvPreprod  = "preprod"
	EnvStaging  = "staging"
	EnvAutopush = "autopush"
)

var envEndpoints = map[string]string{
	EnvProd:     "robinfrontend-pa.googleapis.com:443",
	EnvPreprod:  "preprod-robinfrontend-pa.googleapis.com:443",
	EnvStaging:  "staging-robinfrontend-pa.sandbox.googleapis.com:443",
	EnvAutopush: "autopush-robinfrontend-pa.sandbox.googleapis.com:443",
}

// ResolveEndpoint returns the server address for env (--env) or an explicit --server override.
func ResolveEndpoint(env, serverOverride string) (string, error) {
	if s := strings.TrimSpace(serverOverride); s != "" {
		return s, nil
	}
	key := strings.ToLower(strings.TrimSpace(env))
	if key == "" {
		key = EnvProd
	}
	ep, ok := envEndpoints[key]
	if !ok {
		return "", fmt.Errorf("unknown --env %q (expected prod, preprod, staging, or autopush)", env)
	}
	return ep, nil
}

// RegisterDevice calls GeminiNotifyService.RegisterDevice.
func (c *Client) RegisterDevice(ctx context.Context, req *proto.RegisterDeviceRequest) (*proto.RegisterDeviceResponse, error) {
	resp := &proto.RegisterDeviceResponse{}
	if err := c.Unary(ctx, MethodRegister, req, resp); err != nil {
		return nil, err
	}
	return resp, nil
}

// ListDevices calls GeminiNotifyService.ListDevices.
func (c *Client) ListDevices(ctx context.Context, req *proto.ListDevicesRequest) (*proto.ListDevicesResponse, error) {
	resp := &proto.ListDevicesResponse{}
	if err := c.Unary(ctx, MethodListDevices, req, resp); err != nil {
		return nil, err
	}
	return resp, nil
}

// UnregisterDevice calls GeminiNotifyService.UnregisterDevice.
func (c *Client) UnregisterDevice(ctx context.Context, req *proto.UnregisterDeviceRequest) (*proto.UnregisterDeviceResponse, error) {
	resp := &proto.UnregisterDeviceResponse{}
	if err := c.Unary(ctx, MethodUnregister, req, resp); err != nil {
		return nil, err
	}
	return resp, nil
}

// ExecuteRemoteTools opens a bidirectional ExecuteRemoteTools stream.
func (c *Client) ExecuteRemoteTools(ctx context.Context) (*Stream[*proto.ExecuteRemoteToolsRequest, proto.ExecuteRemoteToolsResponse, *proto.ExecuteRemoteToolsResponse], error) {
	return OpenStream[*proto.ExecuteRemoteToolsRequest, proto.ExecuteRemoteToolsResponse](ctx, c, MethodExecuteRemote)
}
