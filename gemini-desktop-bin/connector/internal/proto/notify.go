package proto

// NetworkAccessPolicy corresponds to assistant.proactive.Consent.NetworkAccessPolicy.
type NetworkAccessPolicy int32

const (
	NetworkAccessPolicyUnspecified NetworkAccessPolicy = 0
	NetworkAccessNever             NetworkAccessPolicy = 1
	NetworkAccessAsk               NetworkAccessPolicy = 2
	NetworkAccessAlways            NetworkAccessPolicy = 3
)

// TargetSurfaceType corresponds to assistant.proactive.DeviceRegistration.TargetSurface.Type.
type TargetSurfaceType int32

const (
	TargetSurfaceUnspecified TargetSurfaceType = 0
	TargetSurfaceMacOS       TargetSurfaceType = 9
	TargetSurfaceLinux       TargetSurfaceType = 10
	TargetSurfaceWindows     TargetSurfaceType = 11
)

// RemoteToolErrorCode corresponds to assistant.mobile.robin.RemoteToolErrorCode.
type RemoteToolErrorCode int32

const (
	RemoteToolErrorUnspecified      RemoteToolErrorCode = 0
	RemoteToolInvalidArgs           RemoteToolErrorCode = 1
	RemoteToolExecutionError        RemoteToolErrorCode = 2
	RemoteToolPermissionDenied      RemoteToolErrorCode = 3
	RemoteToolTimeout               RemoteToolErrorCode = 4
	RemoteToolDeviceUnreachable     RemoteToolErrorCode = 5
)

// ClientCapability IDs reported in DesktopDeviceInfo.supported_client_capabilities (1.25.1).
const (
	CapabilityCoreA              int32 = 379
	CapabilityCoreB              int32 = 451
	CapabilityCoreC              int32 = 467
	CapabilityCoreD              int32 = 453
	CapabilityCoreE              int32 = 491
	CapabilityCoreF              int32 = 506
	CapabilityCoreG              int32 = 524
	CapabilityPythonTool         int32 = 471 // CAPABILITY_CLIENT_PYTHON_TOOL
	CapabilityComputerUse        int32 = 492 // CAPABILITY_CLIENT_CUA_VISUAL_TOOLS
	CapabilityFullFSAccess       int32 = 497 // CAPABILITY_JANUS_FULL_FS_ACCESS
	CapabilityNetworkNever       int32 = 503 // when --network_access=never
	CapabilityVMCoexistence      int32 = 559 // when --enable_vm_coexistence
	CapabilityNetworkPerChat     int32 = 567 // when --enable_network_access_allow_for_chat
	CapabilityBrowserTools       int32 = 569 // CAPABILITY_CLIENT_CUA_BROWSER_TOOLS
	CapabilityBrowserScriptTools int32 = 570 // CAPABILITY_CLIENT_CUA_BROWSER_SCRIPT_TOOLS
	CapabilityNetworkAlwaysAllow int32 = 618 // CAPABILITY_JANUS_NETWORK_ACCESS_ALWAYS_ALLOW (1.25.1 proto enum; not yet emitted by connector)
)

// Locale represents assistant.mobile.robin.Locale.
type Locale struct {
	LanguageCode string
	CountryCode  string
}

func (m *Locale) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	e.AppendString(1, m.LanguageCode)
	e.AppendString(2, m.CountryCode)
	return e.Bytes(), nil
}

func (m *Locale) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.LanguageCode, err = d.ReadString()
		case 2:
			m.CountryCode, err = d.ReadString()
		default:
			_, err = d.Skip(fn, wt)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// RequestMetadata represents assistant.mobile.robin.RequestMetadata.
type RequestMetadata struct {
	RequestID string
	Locale    *Locale
	Unknown   []byte
}

func (m *RequestMetadata) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	e.AppendString(1, m.RequestID)
	if m.Locale != nil {
		if err := e.AppendMessage(2, m.Locale); err != nil {
			return nil, err
		}
	}
	e.AppendRaw(m.Unknown)
	return e.Bytes(), nil
}

func (m *RequestMetadata) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.RequestID, err = d.ReadString()
		case 2:
			m.Locale = &Locale{}
			err = d.ReadMessage(m.Locale)
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.Unknown = append(m.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// ResponseMetadata represents assistant.mobile.robin.ResponseMetadata.
type ResponseMetadata struct {
	RequestID string
	Unknown   []byte
}

func (m *ResponseMetadata) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	e.AppendString(1, m.RequestID)
	e.AppendRaw(m.Unknown)
	return e.Bytes(), nil
}

func (m *ResponseMetadata) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.RequestID, err = d.ReadString()
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.Unknown = append(m.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// DeviceInfo represents assistant.mobile.robin.notify.DeviceInfo.
type DeviceInfo struct {
	AppVersion string
	Unknown    []byte
}

func (m *DeviceInfo) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	e.AppendString(1, m.AppVersion)
	e.AppendRaw(m.Unknown)
	return e.Bytes(), nil
}

func (m *DeviceInfo) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.AppVersion, err = d.ReadString()
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.Unknown = append(m.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// ConnectedFolder represents assistant.proactive.ConnectedFolder.
type ConnectedFolder struct {
	Name string
}

func (m *ConnectedFolder) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	e.AppendString(1, m.Name)
	return e.Bytes(), nil
}

func (m *ConnectedFolder) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.Name, err = d.ReadString()
		default:
			_, err = d.Skip(fn, wt)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// Consent represents assistant.proactive.Consent.
type Consent struct {
	FindFoldersConsented bool
	NetworkAccessPolicy  NetworkAccessPolicy
}

func (m *Consent) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	e.AppendBool(1, m.FindFoldersConsented)
	e.AppendInt32(2, int32(m.NetworkAccessPolicy))
	return e.Bytes(), nil
}

func (m *Consent) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.FindFoldersConsented, err = d.ReadBool()
		case 2:
			var v int32
			v, err = d.ReadInt32()
			m.NetworkAccessPolicy = NetworkAccessPolicy(v)
		default:
			_, err = d.Skip(fn, wt)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// DesktopOSType represents assistant.proactive.DesktopDeviceInfo.OsType (1.26.0).
type DesktopOSType int32

const (
	DesktopOSTypeUnspecified DesktopOSType = 0
	DesktopOSTypeMacOS       DesktopOSType = 1
	DesktopOSTypeWindows     DesktopOSType = 2
)

// DesktopDeviceInfo represents assistant.proactive.DesktopDeviceInfo.
// Per 1.24.6, tool_declarations(2), bundled_mcp_servers(10), and skill_declarations(11) are omitted on wire.
type DesktopDeviceInfo struct {
	DeviceName                  string
	ToolCount                   int
	ConnectedFolders            []*ConnectedFolder
	LastRegisteredTime          *Timestamp
	DeviceID                    string
	SupportedClientCapabilities []int32
	EnableRemoteCommand         bool
	Consent                     *Consent
	OsType                      DesktopOSType
	Unknown                     []byte
}

func (m *DesktopDeviceInfo) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	e.AppendString(1, m.DeviceName)
	for _, cf := range m.ConnectedFolders {
		if cf != nil {
			if err := e.AppendMessage(3, cf); err != nil {
				return nil, err
			}
		}
	}
	if m.LastRegisteredTime != nil {
		if err := e.AppendMessage(5, m.LastRegisteredTime); err != nil {
			return nil, err
		}
	}
	e.AppendString(6, m.DeviceID)
	e.AppendPackedInt32(7, m.SupportedClientCapabilities)
	e.AppendBool(8, m.EnableRemoteCommand)
	if m.Consent != nil {
		if err := e.AppendMessage(9, m.Consent); err != nil {
			return nil, err
		}
	}
	e.AppendInt32(12, int32(m.OsType))
	e.AppendRaw(m.Unknown)
	return e.Bytes(), nil
}

func (m *DesktopDeviceInfo) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.DeviceName, err = d.ReadString()
		case 2:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.ToolCount++
				m.Unknown = append(m.Unknown, raw...)
			}
		case 3:
			cf := &ConnectedFolder{}
			if err = d.ReadMessage(cf); err == nil {
				m.ConnectedFolders = append(m.ConnectedFolders, cf)
			}
		case 5:
			m.LastRegisteredTime = &Timestamp{}
			err = d.ReadMessage(m.LastRegisteredTime)
		case 6:
			m.DeviceID, err = d.ReadString()
		case 7:
			var caps []int32
			caps, err = d.ReadPackedInt32(wt)
			if err == nil {
				m.SupportedClientCapabilities = append(m.SupportedClientCapabilities, caps...)
			}
		case 8:
			m.EnableRemoteCommand, err = d.ReadBool()
		case 9:
			m.Consent = &Consent{}
			err = d.ReadMessage(m.Consent)
		case 12:
			var v int32
			v, err = d.ReadInt32()
			if err == nil {
				m.OsType = DesktopOSType(v)
			}
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.Unknown = append(m.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// RegisterDeviceRequest represents assistant.mobile.robin.notify.RegisterDeviceRequest.
type RegisterDeviceRequest struct {
	RequestMetadata   *RequestMetadata
	FCMToken          string
	DeviceInfo        *DeviceInfo
	DesktopDeviceInfo *DesktopDeviceInfo
	TargetSurface     TargetSurfaceType
	Unknown           []byte
}

func (m *RegisterDeviceRequest) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	if m.RequestMetadata != nil {
		if err := e.AppendMessage(1, m.RequestMetadata); err != nil {
			return nil, err
		}
	}
	e.AppendString(2, m.FCMToken)
	if m.DeviceInfo != nil {
		if err := e.AppendMessage(4, m.DeviceInfo); err != nil {
			return nil, err
		}
	}
	if m.DesktopDeviceInfo != nil {
		if err := e.AppendMessage(5, m.DesktopDeviceInfo); err != nil {
			return nil, err
		}
	}
	e.AppendInt32(6, int32(m.TargetSurface))
	e.AppendRaw(m.Unknown)
	return e.Bytes(), nil
}

func (m *RegisterDeviceRequest) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.RequestMetadata = &RequestMetadata{}
			err = d.ReadMessage(m.RequestMetadata)
		case 2:
			m.FCMToken, err = d.ReadString()
		case 4:
			m.DeviceInfo = &DeviceInfo{}
			err = d.ReadMessage(m.DeviceInfo)
		case 5:
			m.DesktopDeviceInfo = &DesktopDeviceInfo{}
			err = d.ReadMessage(m.DesktopDeviceInfo)
		case 6:
			var v int32
			v, err = d.ReadInt32()
			m.TargetSurface = TargetSurfaceType(v)
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.Unknown = append(m.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// DeviceRegistration represents assistant.proactive.DeviceRegistration (partial).
type DeviceRegistration struct {
	TargetSurface TargetSurfaceType
	AppVersion    string
	DesktopInfo   *DesktopDeviceInfo
	Unknown       []byte
}

func (m *DeviceRegistration) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	e.AppendInt32(1, int32(m.TargetSurface))
	e.AppendString(4, m.AppVersion)
	if m.DesktopInfo != nil {
		if err := e.AppendMessage(7, m.DesktopInfo); err != nil {
			return nil, err
		}
	}
	e.AppendRaw(m.Unknown)
	return e.Bytes(), nil
}

func (m *DeviceRegistration) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			var v int32
			v, err = d.ReadInt32()
			m.TargetSurface = TargetSurfaceType(v)
		case 4:
			m.AppVersion, err = d.ReadString()
		case 7:
			m.DesktopInfo = &DesktopDeviceInfo{}
			err = d.ReadMessage(m.DesktopInfo)
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.Unknown = append(m.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// RegisterDeviceResponse represents assistant.mobile.robin.notify.RegisterDeviceResponse.
type RegisterDeviceResponse struct {
	ResponseMetadata   *ResponseMetadata
	FCMToken           string
	DeviceRegistration *DeviceRegistration
	Unknown            []byte
}

func (m *RegisterDeviceResponse) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	if m.ResponseMetadata != nil {
		if err := e.AppendMessage(1, m.ResponseMetadata); err != nil {
			return nil, err
		}
	}
	e.AppendString(2, m.FCMToken)
	if m.DeviceRegistration != nil {
		if err := e.AppendMessage(3, m.DeviceRegistration); err != nil {
			return nil, err
		}
	}
	e.AppendRaw(m.Unknown)
	return e.Bytes(), nil
}

func (m *RegisterDeviceResponse) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.ResponseMetadata = &ResponseMetadata{}
			err = d.ReadMessage(m.ResponseMetadata)
		case 2:
			m.FCMToken, err = d.ReadString()
		case 3:
			m.DeviceRegistration = &DeviceRegistration{}
			err = d.ReadMessage(m.DeviceRegistration)
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.Unknown = append(m.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// ListDevicesRequest represents assistant.mobile.robin.notify.ListDevicesRequest.
type ListDevicesRequest struct {
	RequestMetadata *RequestMetadata
	TargetSurfaces  []TargetSurfaceType
	Unknown         []byte
}

func (m *ListDevicesRequest) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	if m.RequestMetadata != nil {
		if err := e.AppendMessage(1, m.RequestMetadata); err != nil {
			return nil, err
		}
	}
	for _, surface := range m.TargetSurfaces {
		e.AppendInt32(4, int32(surface))
	}
	e.AppendRaw(m.Unknown)
	return e.Bytes(), nil
}

func (m *ListDevicesRequest) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.RequestMetadata = &RequestMetadata{}
			err = d.ReadMessage(m.RequestMetadata)
		case 4:
			var vals []int32
			vals, err = d.ReadPackedInt32(wt)
			if err == nil {
				for _, v := range vals {
					m.TargetSurfaces = append(m.TargetSurfaces, TargetSurfaceType(v))
				}
			}
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.Unknown = append(m.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// RegisteredDevice represents an entry in ListDevicesResponse.
type RegisteredDevice struct {
	DeliveryToken     string
	DesktopDeviceInfo *DesktopDeviceInfo
	Unknown           []byte
}

func (m *RegisteredDevice) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	e.AppendString(1, m.DeliveryToken)
	if m.DesktopDeviceInfo != nil {
		if err := e.AppendMessage(2, m.DesktopDeviceInfo); err != nil {
			return nil, err
		}
	}
	e.AppendRaw(m.Unknown)
	return e.Bytes(), nil
}

func (m *RegisteredDevice) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.DeliveryToken, err = d.ReadString()
		case 2:
			m.DesktopDeviceInfo = &DesktopDeviceInfo{}
			err = d.ReadMessage(m.DesktopDeviceInfo)
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.Unknown = append(m.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// ListDevicesResponse represents assistant.mobile.robin.notify.ListDevicesResponse.
type ListDevicesResponse struct {
	Devices []*RegisteredDevice
	Unknown []byte
}

func (m *ListDevicesResponse) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	for _, dev := range m.Devices {
		if dev != nil {
			if err := e.AppendMessage(1, dev); err != nil {
				return nil, err
			}
		}
	}
	e.AppendRaw(m.Unknown)
	return e.Bytes(), nil
}

func (m *ListDevicesResponse) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			dev := &RegisteredDevice{}
			if err = d.ReadMessage(dev); err == nil {
				m.Devices = append(m.Devices, dev)
			}
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.Unknown = append(m.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// UnregisterDeviceRequest represents assistant.mobile.robin.notify.UnregisterDeviceRequest.
type UnregisterDeviceRequest struct {
	RequestMetadata *RequestMetadata
	TargetSurface   TargetSurfaceType
	DeviceID        string
	Unknown         []byte
}

func (m *UnregisterDeviceRequest) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	if m.RequestMetadata != nil {
		if err := e.AppendMessage(1, m.RequestMetadata); err != nil {
			return nil, err
		}
	}
	e.AppendInt32(4, int32(m.TargetSurface))
	e.AppendString(5, m.DeviceID)
	e.AppendRaw(m.Unknown)
	return e.Bytes(), nil
}

func (m *UnregisterDeviceRequest) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.RequestMetadata = &RequestMetadata{}
			err = d.ReadMessage(m.RequestMetadata)
		case 4:
			var v int32
			v, err = d.ReadInt32()
			m.TargetSurface = TargetSurfaceType(v)
		case 5:
			m.DeviceID, err = d.ReadString()
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.Unknown = append(m.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// UnregisterDeviceResponse represents assistant.mobile.robin.notify.UnregisterDeviceResponse.
type UnregisterDeviceResponse struct {
	ResponseMetadata *ResponseMetadata
	Unknown          []byte
}

func (m *UnregisterDeviceResponse) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	if m.ResponseMetadata != nil {
		if err := e.AppendMessage(1, m.ResponseMetadata); err != nil {
			return nil, err
		}
	}
	e.AppendRaw(m.Unknown)
	return e.Bytes(), nil
}

func (m *UnregisterDeviceResponse) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.ResponseMetadata = &ResponseMetadata{}
			err = d.ReadMessage(m.ResponseMetadata)
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.Unknown = append(m.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// FileSource corresponds to assistant.mobile.robin.FileSource.
type FileSource int32

const (
	FileSourceUnspecified         FileSource = 0
	FileSourceUserUploaded        FileSource = 1
	FileSourceToolGenerated       FileSource = 2
	FileSourceIceGenerated        FileSource = 3
	FileSourceUserDrive           FileSource = 4
	FileSourceUserCreated         FileSource = 5
	FileSourceUserPhotos          FileSource = 6
	FileSourceBrowserContext      FileSource = 7
	FileSourceUserShared          FileSource = 8
	FileSourceScreenContext       FileSource = 9
	FileSourceVideoFrameCamera    FileSource = 10
	FileSourceVideoFrameScreen    FileSource = 11
	FileSourceBrowserAutomation   FileSource = 12
	FileSourceWebHosted           FileSource = 13
	FileSourceCanvasScreenContext FileSource = 14
	FileSourcePlannerGenerated    FileSource = 15
	FileSourceUserNotebook        FileSource = 16
	FileSourceRobinAutomation     FileSource = 17
	FileSourceGoogleOwned         FileSource = 18
	FileSourceAimGenGenerated     FileSource = 19
	FileSourceResponseScreenshot  FileSource = 20
)

// AttachmentBlobFileType corresponds to assistant.mobile.robin.UserQueryAttachment.Blob.FileType.
type AttachmentBlobFileType int32

const (
	FileTypeUnknown      AttachmentBlobFileType = 0
	FileTypeImage        AttachmentBlobFileType = 1
	FileTypeVideo        AttachmentBlobFileType = 2
	FileTypeText         AttachmentBlobFileType = 3
	FileTypeAudio        AttachmentBlobFileType = 4
	FileTypeJSON         AttachmentBlobFileType = 5
	FileTypeSheet        AttachmentBlobFileType = 6
	FileTypeExcel        AttachmentBlobFileType = 7
	FileTypeGDoc         AttachmentBlobFileType = 8
	FileTypeZip          AttachmentBlobFileType = 9
	FileTypeWord         AttachmentBlobFileType = 10
	FileTypePDF          AttachmentBlobFileType = 11
	FileTypePowerPoint   AttachmentBlobFileType = 12
	FileTypeGSlide       AttachmentBlobFileType = 13
	FileTypeODT          AttachmentBlobFileType = 14
	FileTypeHWP          AttachmentBlobFileType = 15
	FileTypeCode         AttachmentBlobFileType = 16
	FileTypeGitHub       AttachmentBlobFileType = 17
	FileTypeGDriveFolder AttachmentBlobFileType = 18
	FileTypeEmail        AttachmentBlobFileType = 19
	FileTypeNotebook     AttachmentBlobFileType = 20
)

// AttachmentBlob represents assistant.mobile.robin.UserQueryAttachment.Blob.
type AttachmentBlob struct {
	BlobID     string
	FileType   AttachmentBlobFileType
	MimeType   string
	FileSource FileSource
	CacheKey   string
	Unknown    []byte
}

func (m *AttachmentBlob) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	e.AppendString(1, m.BlobID)
	e.AppendInt32(2, int32(m.FileType))
	e.AppendString(3, m.MimeType)
	e.AppendInt32(4, int32(m.FileSource))
	e.AppendString(5, m.CacheKey)
	e.AppendRaw(m.Unknown)
	return e.Bytes(), nil
}

func (m *AttachmentBlob) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.BlobID, err = d.ReadString()
		case 2:
			var v int32
			v, err = d.ReadInt32()
			m.FileType = AttachmentBlobFileType(v)
		case 3:
			m.MimeType, err = d.ReadString()
		case 4:
			var v int32
			v, err = d.ReadInt32()
			m.FileSource = FileSource(v)
		case 5:
			m.CacheKey, err = d.ReadString()
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.Unknown = append(m.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// FileRawContents represents assistant.mobile.robin.FileRawContents.
type FileRawContents struct {
	FileBytes  []byte
	MimeType   string
	FileSource FileSource
	Unknown    []byte
}

func (m *FileRawContents) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder(len(m.FileBytes) + len(m.MimeType) + 16)
	e.AppendBytes(1, m.FileBytes)
	e.AppendString(2, m.MimeType)
	e.AppendInt32(3, int32(m.FileSource))
	e.AppendRaw(m.Unknown)
	return e.Bytes(), nil
}

func (m *FileRawContents) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.FileBytes, err = d.ReadBytes()
		case 2:
			m.MimeType, err = d.ReadString()
		case 3:
			var v int32
			v, err = d.ReadInt32()
			m.FileSource = FileSource(v)
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.Unknown = append(m.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// UserQueryAttachment represents assistant.mobile.robin.UserQueryAttachment.
type UserQueryAttachment struct {
	Blob            *AttachmentBlob
	Name            string
	ReferenceID     string
	FileRawContents *FileRawContents
	IsScreenContext bool
	IsIscAttachment bool
	Unknown         []byte
}

func (m *UserQueryAttachment) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	if m.Blob != nil {
		if err := e.AppendMessage(1, m.Blob); err != nil {
			return nil, err
		}
	}
	e.AppendString(2, m.Name)
	e.AppendString(3, m.ReferenceID)
	if m.FileRawContents != nil {
		if err := e.AppendMessage(11, m.FileRawContents); err != nil {
			return nil, err
		}
	}
	e.AppendBool(1000, m.IsScreenContext)
	e.AppendBool(1001, m.IsIscAttachment)
	e.AppendRaw(m.Unknown)
	return e.Bytes(), nil
}

func (m *UserQueryAttachment) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.Blob = &AttachmentBlob{}
			err = d.ReadMessage(m.Blob)
		case 2:
			m.Name, err = d.ReadString()
		case 3:
			m.ReferenceID, err = d.ReadString()
		case 11:
			m.FileRawContents = &FileRawContents{}
			err = d.ReadMessage(m.FileRawContents)
		case 1000:
			m.IsScreenContext, err = d.ReadBool()
		case 1001:
			m.IsIscAttachment, err = d.ReadBool()
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.Unknown = append(m.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// FunctionCall represents ClientFunctionCallArgs.FunctionCall (args is google.protobuf.Struct).
type FunctionCall struct {
	Name    string
	ID      string
	Args    *Struct
	Unknown []byte
}

func (m *FunctionCall) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	e.AppendString(1, m.Name)
	e.AppendString(2, m.ID)
	if m.Args != nil {
		if err := e.AppendMessage(3, m.Args); err != nil {
			return nil, err
		}
	}
	e.AppendRaw(m.Unknown)
	return e.Bytes(), nil
}

func (m *FunctionCall) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.Name, err = d.ReadString()
		case 2:
			m.ID, err = d.ReadString()
		case 3:
			m.Args = &Struct{}
			err = d.ReadMessage(m.Args)
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.Unknown = append(m.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// ClientFunctionCallArgs represents assistant.mobile.robin.robinop.ClientFunctionCallArgs.
type ClientFunctionCallArgs struct {
	FunctionCalls []*FunctionCall
	Unknown       []byte
}

func (m *ClientFunctionCallArgs) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	for _, fc := range m.FunctionCalls {
		if fc != nil {
			if err := e.AppendMessage(1, fc); err != nil {
				return nil, err
			}
		}
	}
	e.AppendRaw(m.Unknown)
	return e.Bytes(), nil
}

func (m *ClientFunctionCallArgs) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			fc := &FunctionCall{}
			if err = d.ReadMessage(fc); err == nil {
				m.FunctionCalls = append(m.FunctionCalls, fc)
			}
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.Unknown = append(m.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// FunctionResponse represents ClientFunctionCallResult.FunctionResponse.
// Field 3 MUST be beyond.Struct (*RobinStruct) per 1.24.6 client_function_call_result.proto.
type FunctionResponse struct {
	Name        string
	ID          string
	Response    *RobinStruct
	Attachments []*UserQueryAttachment
	Unknown     []byte
}

func (m *FunctionResponse) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	e.AppendString(1, m.Name)
	e.AppendString(2, m.ID)
	if m.Response != nil {
		if err := e.AppendMessage(3, m.Response); err != nil {
			return nil, err
		}
	}
	for _, att := range m.Attachments {
		if att != nil {
			if err := e.AppendMessage(4, att); err != nil {
				return nil, err
			}
		}
	}
	e.AppendRaw(m.Unknown)
	return e.Bytes(), nil
}

func (m *FunctionResponse) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.Name, err = d.ReadString()
		case 2:
			m.ID, err = d.ReadString()
		case 3:
			m.Response = &RobinStruct{}
			err = d.ReadMessage(m.Response)
		case 4:
			att := &UserQueryAttachment{}
			if err = d.ReadMessage(att); err == nil {
				m.Attachments = append(m.Attachments, att)
			}
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.Unknown = append(m.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// ClientFunctionCallResult represents assistant.mobile.robin.robinop.ClientFunctionCallResult.
type ClientFunctionCallResult struct {
	FunctionResponses []*FunctionResponse
	Unknown           []byte
}

func (m *ClientFunctionCallResult) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	for _, fr := range m.FunctionResponses {
		if fr != nil {
			if err := e.AppendMessage(1, fr); err != nil {
				return nil, err
			}
		}
	}
	e.AppendRaw(m.Unknown)
	return e.Bytes(), nil
}

func (m *ClientFunctionCallResult) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			fr := &FunctionResponse{}
			if err = d.ReadMessage(fr); err == nil {
				m.FunctionResponses = append(m.FunctionResponses, fr)
			}
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.Unknown = append(m.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// RemoteToolConnectRequest represents assistant.mobile.robin.RemoteToolConnectRequest.
type RemoteToolConnectRequest struct {
	SessionRoutingKey string
	DeviceID          string
	RoutingToken      []byte
}

func (m *RemoteToolConnectRequest) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	e.AppendString(1, m.SessionRoutingKey)
	e.AppendString(2, m.DeviceID)
	e.AppendBytes(3, m.RoutingToken)
	return e.Bytes(), nil
}

func (m *RemoteToolConnectRequest) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.SessionRoutingKey, err = d.ReadString()
		case 2:
			m.DeviceID, err = d.ReadString()
		case 3:
			m.RoutingToken, err = d.ReadBytes()
		default:
			_, err = d.Skip(fn, wt)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// RemoteToolConnectResponse represents assistant.mobile.robin.RemoteToolConnectResponse.
type RemoteToolConnectResponse struct {
	Connected bool
	SessionID string
}

func (m *RemoteToolConnectResponse) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	e.AppendBool(1, m.Connected)
	e.AppendString(2, m.SessionID)
	return e.Bytes(), nil
}

func (m *RemoteToolConnectResponse) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.Connected, err = d.ReadBool()
		case 2:
			m.SessionID, err = d.ReadString()
		default:
			_, err = d.Skip(fn, wt)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// RemoteToolFailure represents assistant.mobile.robin.RemoteToolFailure.
type RemoteToolFailure struct {
	CallID       string
	ErrorMessage string
	ErrorCode    RemoteToolErrorCode
}

func (m *RemoteToolFailure) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	e.AppendString(1, m.CallID)
	e.AppendString(2, m.ErrorMessage)
	e.AppendInt32(3, int32(m.ErrorCode))
	return e.Bytes(), nil
}

func (m *RemoteToolFailure) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.CallID, err = d.ReadString()
		case 2:
			m.ErrorMessage, err = d.ReadString()
		case 3:
			var v int32
			v, err = d.ReadInt32()
			m.ErrorCode = RemoteToolErrorCode(v)
		default:
			_, err = d.Skip(fn, wt)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// RemoteToolSessionComplete represents assistant.mobile.robin.RemoteToolSessionComplete.
type RemoteToolSessionComplete struct{}

func (m *RemoteToolSessionComplete) MarshalPB() ([]byte, error) { return nil, nil }
func (m *RemoteToolSessionComplete) UnmarshalPB(b []byte) error {
	return (&Empty{}).UnmarshalPB(b)
}

// ExecuteRemoteToolsRequest represents assistant.mobile.robin.ExecuteRemoteToolsRequest.
type ExecuteRemoteToolsRequest struct {
	Connect     *RemoteToolConnectRequest
	ToolResult  *ClientFunctionCallResult
	ToolFailure *RemoteToolFailure
	Metadata    *RequestMetadata
	Unknown     []byte
}

func (m *ExecuteRemoteToolsRequest) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	if m.Connect != nil {
		if err := e.AppendMessage(1, m.Connect); err != nil {
			return nil, err
		}
	}
	if m.ToolResult != nil {
		if err := e.AppendMessage(2, m.ToolResult); err != nil {
			return nil, err
		}
	}
	if m.ToolFailure != nil {
		if err := e.AppendMessage(3, m.ToolFailure); err != nil {
			return nil, err
		}
	}
	if m.Metadata != nil {
		if err := e.AppendMessage(4, m.Metadata); err != nil {
			return nil, err
		}
	}
	e.AppendRaw(m.Unknown)
	return e.Bytes(), nil
}

func (m *ExecuteRemoteToolsRequest) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.Connect = &RemoteToolConnectRequest{}
			err = d.ReadMessage(m.Connect)
		case 2:
			m.ToolResult = &ClientFunctionCallResult{}
			err = d.ReadMessage(m.ToolResult)
		case 3:
			m.ToolFailure = &RemoteToolFailure{}
			err = d.ReadMessage(m.ToolFailure)
		case 4:
			m.Metadata = &RequestMetadata{}
			err = d.ReadMessage(m.Metadata)
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.Unknown = append(m.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// ExecuteRemoteToolsResponse represents assistant.mobile.robin.ExecuteRemoteToolsResponse.
type ExecuteRemoteToolsResponse struct {
	ConnectAck       *RemoteToolConnectResponse
	ToolCall         *ClientFunctionCallArgs
	SessionComplete  *RemoteToolSessionComplete
	Metadata         *ResponseMetadata
	ConversationID   string
	IsLocalExecution bool
	Unknown          []byte
}

func (m *ExecuteRemoteToolsResponse) MarshalPB() ([]byte, error) {
	if m == nil {
		return nil, nil
	}
	e := NewEncoder()
	if m.ConnectAck != nil {
		if err := e.AppendMessage(1, m.ConnectAck); err != nil {
			return nil, err
		}
	}
	if m.ToolCall != nil {
		if err := e.AppendMessage(2, m.ToolCall); err != nil {
			return nil, err
		}
	}
	if m.SessionComplete != nil {
		if err := e.AppendMessage(3, m.SessionComplete); err != nil {
			return nil, err
		}
	}
	if m.Metadata != nil {
		if err := e.AppendMessage(4, m.Metadata); err != nil {
			return nil, err
		}
	}
	e.AppendString(5, m.ConversationID)
	e.AppendBool(6, m.IsLocalExecution)
	e.AppendRaw(m.Unknown)
	return e.Bytes(), nil
}

func (m *ExecuteRemoteToolsResponse) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			m.ConnectAck = &RemoteToolConnectResponse{}
			err = d.ReadMessage(m.ConnectAck)
		case 2:
			m.ToolCall = &ClientFunctionCallArgs{}
			err = d.ReadMessage(m.ToolCall)
		case 3:
			m.SessionComplete = &RemoteToolSessionComplete{}
			err = d.ReadMessage(m.SessionComplete)
		case 4:
			m.Metadata = &ResponseMetadata{}
			err = d.ReadMessage(m.Metadata)
		case 5:
			m.ConversationID, err = d.ReadString()
		case 6:
			m.IsLocalExecution, err = d.ReadBool()
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				m.Unknown = append(m.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}
