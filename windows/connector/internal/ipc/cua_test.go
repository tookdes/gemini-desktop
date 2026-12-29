// SPDX-License-Identifier: MIT
package ipc

import (
	"encoding/json"
	"testing"
)

func TestComputerUseShellMessages(t *testing.T) {
	out := &syncBuffer{}
	s, err := Listen("stdio", Hooks{})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.conn = out
	calls := 0
	s.OnCUA = func(cmd, account, id string, allow bool) (CUAStatus, error) {
		calls++
		if calls == 1 && (cmd != "CUA_DECIDE" || account != "account" || id != "nonce" || !allow) {
			t.Fatal("decision not decoded")
		}
		if calls == 2 && cmd != "CUA_STOP" {
			t.Fatal("stop was not unconditional")
		}
		return CUAStatus{Enabled: true, ExpiresAt: 123456789, Registration: "submitted", Retried: true}, nil
	}
	for _, text := range []string{
		`{"cmd":"CUA_START"}`,
		`{"cmd":"CUA_START_MCP"}`,
		`{"cmd":"CUA_DECIDE","id":"i","account_key":"account","cua_request_id":"nonce","cua_allow":true}`,
		`{"cmd":"CUA_STOP"}`,
	} {
		var msg shellMessage
		if err := json.Unmarshal([]byte(text), &msg); err != nil || s.handleShellMessage(&msg) {
			t.Fatal("bad shell message")
		}
	}
	var rep map[string]any
	if err := json.Unmarshal([]byte(out.String()), &rep); err != nil || calls != 2 || rep["id"] != "i" || rep["cmd"] != "REPLY" || rep["ok"] != true || rep["cua_enabled"] != true || rep["cua_active"] != false || rep["expires_at"] != float64(123456789) || rep["cua_registration"] != "submitted" || rep["cua_retried"] != true {
		t.Fatalf("unexpected reply %q", out.String())
	}
	if !s.RequestCUA("nonce", "account", "chat", "read_screen") {
		t.Fatal("request dropped")
	}
	event := (<-s.pushCh).(map[string]string)
	if len(event) != 5 || event["cmd"] != "CUA_REQUEST" || event["request_id"] != "nonce" || event["account_key"] != "account" || event["chat"] != "chat" || event["action"] != "read_screen" {
		t.Fatal("unexpected request")
	}
}
