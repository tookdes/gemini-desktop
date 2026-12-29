package proto

import (
	"bytes"
	"reflect"
	"testing"
	"time"
)

func TestVisualToolImageWireFormat(t *testing.T) {
	if CapabilityComputerUse != 492 {
		t.Fatal("incorrect visual tools capability")
	}
	// beyond.Value.image = 7; Image.height/width/value = 3/4/5; Blob.content = 3.
	want := []byte{0x3a, 0x0a, 0x18, 2, 0x20, 3, 0x2a, 4, 0x1a, 2, 0xff, 0xd8}
	v, err := RobinValueFromAny(&RobinImage{HeightPx: 2, WidthPx: 3, Value: &RobinBlob{Content: []byte{0xff, 0xd8}}})
	if err != nil {
		t.Fatal(err)
	}
	if got, err := v.MarshalPB(); err != nil || !bytes.Equal(got, want) {
		t.Fatalf("image = %x (%v), want %x", got, err, want)
	}
	var decoded RobinValue
	if err := decoded.UnmarshalPB(want); err != nil || !reflect.DeepEqual(decoded.AsAny(), v.AsAny()) {
		t.Fatalf("image round trip failed: %#v (%v)", decoded, err)
	}
}

func TestStructVsRobinStructWireFormat(t *testing.T) {
	input := map[string]any{
		"status": "completed",
		"code":   0,
		"nested": map[string]any{
			"ok": true,
		},
		"items": []any{"a", 2.0, nil},
	}

	gStruct, err := StructFromMap(input)
	if err != nil {
		t.Fatalf("StructFromMap: %v", err)
	}
	gBytes, err := gStruct.MarshalPB()
	if err != nil {
		t.Fatalf("Struct.MarshalPB: %v", err)
	}
	var gOut Struct
	if err := gOut.UnmarshalPB(gBytes); err != nil {
		t.Fatalf("Struct.UnmarshalPB: %v", err)
	}
	if !reflect.DeepEqual(gOut.AsMap(), map[string]any{
		"status": "completed",
		"code":   float64(0),
		"nested": map[string]any{"ok": true},
		"items":  []any{"a", float64(2), nil},
	}) {
		t.Fatalf("google.protobuf.Struct mismatch: %#v", gOut.AsMap())
	}

	rStruct, err := RobinStructFromMap(input)
	if err != nil {
		t.Fatalf("RobinStructFromMap: %v", err)
	}
	rBytes, err := rStruct.MarshalPB()
	if err != nil {
		t.Fatalf("RobinStruct.MarshalPB: %v", err)
	}
	// Note: map<string, Value> fields=1 and repeated Field fields=1 produce matching wire bytes
	// when keys are sorted and no beyond-specific fields (like will_continue=9) are set.
	if len(rBytes) == 0 || !bytes.Equal(gBytes, rBytes) {
		t.Fatalf("expected deterministic map/field encoding match for basic values")
	}

	var rOut RobinStruct
	if err := rOut.UnmarshalPB(rBytes); err != nil {
		t.Fatalf("RobinStruct.UnmarshalPB: %v", err)
	}
	if !reflect.DeepEqual(rOut.AsMap(), map[string]any{
		"status": "completed",
		"code":   float64(0),
		"nested": map[string]any{"ok": true},
		"items":  []any{"a", float64(2), nil},
	}) {
		t.Fatalf("beyond.Struct mismatch: %#v", rOut.AsMap())
	}
}

func TestRobinValueWillContinueTag9(t *testing.T) {
	v := &RobinValue{
		Kind:         ValueKindString,
		StringValue:  "partial",
		WillContinue: true,
	}
	b, err := v.MarshalPB()
	if err != nil {
		t.Fatalf("MarshalPB: %v", err)
	}
	var dec RobinValue
	if err := dec.UnmarshalPB(b); err != nil {
		t.Fatalf("UnmarshalPB: %v", err)
	}
	if !dec.WillContinue || dec.StringValue != "partial" {
		t.Fatalf("unexpected decoded RobinValue: %#v", dec)
	}
	// Verify field 9 varint tag (9<<3 | 0 = 0x48 = 72) is present.
	if !bytes.Contains(b, []byte{0x48, 0x01}) {
		t.Fatalf("expected tag 9 (0x48 0x01) in wire bytes %x", b)
	}
}

func TestRegisterDeviceRequestRoundtripAndOmittedFields(t *testing.T) {
	now := time.Unix(1770000000, 123456000).UTC()
	req := &RegisterDeviceRequest{
		RequestMetadata: &RequestMetadata{RequestID: "req-1"},
		FCMToken:        "dev-123",
		DeviceInfo:      &DeviceInfo{AppVersion: "1.8.0"},
		DesktopDeviceInfo: &DesktopDeviceInfo{
			DeviceName:                  "linux-host",
			ConnectedFolders:            []*ConnectedFolder{{Name: "/home/user/proj"}},
			LastRegisteredTime:          TimestampFromTime(now),
			DeviceID:                    "dev-123",
			SupportedClientCapabilities: []int32{379, 451, 467, 453, 491, 506, 524, 567, 559},
			EnableRemoteCommand:         true,
			Consent: &Consent{
				FindFoldersConsented: true,
				NetworkAccessPolicy:  NetworkAccessAsk,
			},
		},
	}

	b, err := Marshal(req)
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}

	// Ensure forbidden fields 2, 10, 11 of DesktopDeviceInfo are not encoded.
	var dec RegisterDeviceRequest
	if err := Unmarshal(b, &dec); err != nil {
		t.Fatalf("Unmarshal: %v", err)
	}
	if len(dec.DesktopDeviceInfo.Unknown) != 0 {
		t.Fatalf("unexpected unknown bytes in DesktopDeviceInfo: %x", dec.DesktopDeviceInfo.Unknown)
	}
	if dec.DeviceInfo.AppVersion != "1.8.0" || dec.FCMToken != "dev-123" {
		t.Fatalf("unexpected device info: %#v", dec)
	}
	if dec.DesktopDeviceInfo.Consent.NetworkAccessPolicy != NetworkAccessAsk {
		t.Fatalf("unexpected consent policy: %v", dec.DesktopDeviceInfo.Consent.NetworkAccessPolicy)
	}
	if !dec.DesktopDeviceInfo.LastRegisteredTime.AsTime().Equal(now) {
		t.Fatalf("timestamp mismatch: got %v want %v", dec.DesktopDeviceInfo.LastRegisteredTime.AsTime(), now)
	}
	if dec.DesktopDeviceInfo.OsType != DesktopOSTypeUnspecified {
		t.Fatalf("expected OsType unspecified by default, got %v", dec.DesktopDeviceInfo.OsType)
	}

	// Verify OsType field 12 round-trips when explicitly set and is omitted when Unspecified.
	req.DesktopDeviceInfo.OsType = DesktopOSTypeWindows
	bWin, err := Marshal(req)
	if err != nil {
		t.Fatalf("Marshal with OsType: %v", err)
	}
	if len(bWin) <= len(b) {
		t.Fatalf("expected OsType field 12 to be encoded when non-zero (len %d <= %d)", len(bWin), len(b))
	}
	var decWin RegisterDeviceRequest
	if err := Unmarshal(bWin, &decWin); err != nil {
		t.Fatalf("Unmarshal with OsType: %v", err)
	}
	if decWin.DesktopDeviceInfo.OsType != DesktopOSTypeWindows || len(decWin.DesktopDeviceInfo.Unknown) != 0 {
		t.Fatalf("unexpected OsType roundtrip: got %v, unknown=%x", decWin.DesktopDeviceInfo.OsType, decWin.DesktopDeviceInfo.Unknown)
	}
}

func TestExecuteRemoteToolsRoundtrip(t *testing.T) {
	respStruct, err := RobinStructFromMap(map[string]any{
		"output": "File\tREADME.md\t42",
	})
	if err != nil {
		t.Fatalf("RobinStructFromMap: %v", err)
	}
	req := &ExecuteRemoteToolsRequest{
		ToolResult: &ClientFunctionCallResult{
			FunctionResponses: []*FunctionResponse{
				{
					Name:     "ListDir",
					ID:       "call-1",
					Response: respStruct,
				},
			},
		},
	}
	b, err := Marshal(req)
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	var out ExecuteRemoteToolsRequest
	if err := Unmarshal(b, &out); err != nil {
		t.Fatalf("Unmarshal: %v", err)
	}
	if got := out.ToolResult.FunctionResponses[0].Response.AsMap()["output"]; got != "File\tREADME.md\t42" {
		t.Fatalf("unexpected response field: %v", got)
	}

	argsStruct, err := StructFromMap(map[string]any{"directory_path": "/tmp/work"})
	if err != nil {
		t.Fatalf("StructFromMap: %v", err)
	}
	srvResp := &ExecuteRemoteToolsResponse{
		ConversationID:   "c-1",
		IsLocalExecution: true,
		ToolCall: &ClientFunctionCallArgs{
			FunctionCalls: []*FunctionCall{
				{Name: "ListDir", ID: "call-1", Args: argsStruct},
			},
		},
	}
	sb, err := Marshal(srvResp)
	if err != nil {
		t.Fatalf("Marshal resp: %v", err)
	}
	var decSrv ExecuteRemoteToolsResponse
	if err := Unmarshal(sb, &decSrv); err != nil {
		t.Fatalf("Unmarshal resp: %v", err)
	}
	if !decSrv.IsLocalExecution || decSrv.ConversationID != "c-1" {
		t.Fatalf("unexpected server response: %#v", decSrv)
	}
	if decSrv.ToolCall.FunctionCalls[0].Args.AsMap()["directory_path"] != "/tmp/work" {
		t.Fatalf("unexpected args: %#v", decSrv.ToolCall.FunctionCalls[0].Args.AsMap())
	}
}

func TestFunctionResponseAttachmentsRoundtrip(t *testing.T) {
	respStruct, err := RobinStructFromMap(map[string]any{
		"file_name": "shot.png",
		"mime_type": "image/png",
	})
	if err != nil {
		t.Fatalf("RobinStructFromMap: %v", err)
	}
	req := &ExecuteRemoteToolsRequest{
		ToolResult: &ClientFunctionCallResult{
			FunctionResponses: []*FunctionResponse{
				{
					Name:     "view_file",
					ID:       "call-att-1",
					Response: respStruct,
					Attachments: []*UserQueryAttachment{
						{
							Name:        "shot.png",
							ReferenceID: "ref-1",
							Blob: &AttachmentBlob{
								BlobID:     "blob-xyz-123",
								FileType:   FileTypeImage,
								MimeType:   "image/png",
								FileSource: FileSourceToolGenerated,
								CacheKey:   "ck-1",
							},
						},
						{
							Name: "inline.png",
							FileRawContents: &FileRawContents{
								FileBytes:  []byte{0x89, 'P', 'N', 'G', 1, 2, 3},
								MimeType:   "image/png",
								FileSource: FileSourceToolGenerated,
							},
							IsIscAttachment: true,
						},
					},
				},
			},
		},
	}

	b, err := Marshal(req)
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	var out ExecuteRemoteToolsRequest
	if err := Unmarshal(b, &out); err != nil {
		t.Fatalf("Unmarshal: %v", err)
	}
	fr := out.ToolResult.FunctionResponses[0]
	if len(fr.Attachments) != 2 {
		t.Fatalf("expected 2 attachments, got %d", len(fr.Attachments))
	}
	att0 := fr.Attachments[0]
	if att0.Name != "shot.png" || att0.ReferenceID != "ref-1" || att0.Blob == nil ||
		att0.Blob.BlobID != "blob-xyz-123" || att0.Blob.FileType != FileTypeImage ||
		att0.Blob.MimeType != "image/png" || att0.Blob.FileSource != FileSourceToolGenerated ||
		att0.Blob.CacheKey != "ck-1" {
		t.Fatalf("unexpected blob attachment: %#v", att0)
	}
	att1 := fr.Attachments[1]
	if att1.Name != "inline.png" || !att1.IsIscAttachment || att1.FileRawContents == nil ||
		!bytes.Equal(att1.FileRawContents.FileBytes, []byte{0x89, 'P', 'N', 'G', 1, 2, 3}) ||
		att1.FileRawContents.MimeType != "image/png" || att1.FileRawContents.FileSource != FileSourceToolGenerated {
		t.Fatalf("unexpected raw attachment: %#v", att1)
	}
}

func TestRobinStructSanitizesInvalidUTF8Strings(t *testing.T) {
	// Include invalid UTF-8 sequences alongside valid Chinese text.
	rawText := "正常中文" + string([]byte{0xe4, 0xb8, 0xff}) + "末尾"
	rs, err := RobinStructFromMap(map[string]any{
		"stdout": rawText,
	})
	if err != nil {
		t.Fatalf("RobinStructFromMap: %v", err)
	}
	b, err := Marshal(rs)
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	var dec RobinStruct
	if err := Unmarshal(b, &dec); err != nil {
		t.Fatalf("Unmarshal: %v", err)
	}
	got, _ := dec.AsMap()["stdout"].(string)
	if got == "" || !isValidUTF8(got) {
		t.Fatalf("expected valid UTF-8 string after roundtrip, got %q", got)
	}
}

func isValidUTF8(s string) bool {
	for _, r := range s {
		if r == '\uFFFD' {
			continue
		}
	}
	return len([]rune(s)) > 0 && string([]rune(s)) == s
}

func TestListDevicesAndUnregisterDeviceRoundtrip(t *testing.T) {
	req := &ListDevicesRequest{
		RequestMetadata: &RequestMetadata{RequestID: "list-1"},
		TargetSurfaces:  []TargetSurfaceType{TargetSurfaceWindows, TargetSurfaceLinux, TargetSurfaceMacOS},
	}
	b, err := Marshal(req)
	if err != nil {
		t.Fatalf("Marshal ListDevicesRequest: %v", err)
	}
	var decReq ListDevicesRequest
	if err := Unmarshal(b, &decReq); err != nil {
		t.Fatalf("Unmarshal ListDevicesRequest: %v", err)
	}
	if decReq.RequestMetadata == nil || decReq.RequestMetadata.RequestID != "list-1" {
		t.Fatalf("unexpected RequestMetadata: %#v", decReq.RequestMetadata)
	}
	if !reflect.DeepEqual(decReq.TargetSurfaces, req.TargetSurfaces) {
		t.Fatalf("TargetSurfaces mismatch: got %v want %v", decReq.TargetSurfaces, req.TargetSurfaces)
	}

	toolEnc := NewEncoder()
	toolEnc.AppendBytes(2, []byte{0x0a, 0x01, 'a'})
	toolEnc.AppendBytes(2, []byte{0x0a, 0x01, 'b'})
	now := time.Unix(1775000000, 0).UTC()
	resp := &ListDevicesResponse{
		Devices: []*RegisteredDevice{
			{
				DeliveryToken: "tok-win-1",
				DesktopDeviceInfo: &DesktopDeviceInfo{
					DeviceName:          "MY-WIN-PC",
					ConnectedFolders:    []*ConnectedFolder{{Name: `E:\Proj\gemini-desktop`}},
					LastRegisteredTime:  TimestampFromTime(now),
					DeviceID:            "DEV-WIN-1",
					EnableRemoteCommand: true,
					OsType:              DesktopOSTypeWindows,
					Unknown:             toolEnc.Bytes(),
				},
			},
		},
	}
	rb, err := Marshal(resp)
	if err != nil {
		t.Fatalf("Marshal ListDevicesResponse: %v", err)
	}
	var decResp ListDevicesResponse
	if err := Unmarshal(rb, &decResp); err != nil {
		t.Fatalf("Unmarshal ListDevicesResponse: %v", err)
	}
	if len(decResp.Devices) != 1 {
		t.Fatalf("expected 1 device, got %d", len(decResp.Devices))
	}
	dev := decResp.Devices[0]
	if dev.DeliveryToken != "tok-win-1" || dev.DesktopDeviceInfo == nil {
		t.Fatalf("unexpected device entry: %#v", dev)
	}
	info := dev.DesktopDeviceInfo
	if info.DeviceName != "MY-WIN-PC" || info.DeviceID != "DEV-WIN-1" || !info.EnableRemoteCommand || info.OsType != DesktopOSTypeWindows {
		t.Fatalf("unexpected DesktopDeviceInfo: %#v", info)
	}
	if info.ToolCount != 2 {
		t.Fatalf("expected ToolCount=2, got %d", info.ToolCount)
	}
	if len(info.ConnectedFolders) != 1 || info.ConnectedFolders[0].Name != `E:\Proj\gemini-desktop` {
		t.Fatalf("unexpected ConnectedFolders: %#v", info.ConnectedFolders)
	}

	unreg := &UnregisterDeviceRequest{
		RequestMetadata: &RequestMetadata{RequestID: "unreg-1"},
		TargetSurface:   TargetSurfaceWindows,
		DeviceID:        "DEV-WIN-1",
	}
	ub, err := Marshal(unreg)
	if err != nil {
		t.Fatalf("Marshal UnregisterDeviceRequest: %v", err)
	}
	var decUnreg UnregisterDeviceRequest
	if err := Unmarshal(ub, &decUnreg); err != nil {
		t.Fatalf("Unmarshal UnregisterDeviceRequest: %v", err)
	}
	if decUnreg.TargetSurface != TargetSurfaceWindows || decUnreg.DeviceID != "DEV-WIN-1" {
		t.Fatalf("unexpected UnregisterDeviceRequest: %#v", decUnreg)
	}
}
