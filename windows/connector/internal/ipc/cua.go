// SPDX-License-Identifier: MIT
package ipc

import "strings"

// These messages are available only over the inherited Windows shell streams.
// The connector never reads a preference or accepts consent from remote tools.
type shellMessage struct {
	Message
	RequestID string `json:"cua_request_id"`
	Allow     bool   `json:"cua_allow"`
}

type CUAStatus struct {
	Enabled      bool   `json:"cua_enabled"`
	Active       bool   `json:"cua_active"`
	ExpiresAt    int64  `json:"expires_at"` // legacy wire field, zero: no wall-clock deadline
	Registration string `json:"cua_registration,omitempty"`
	Retried      bool   `json:"cua_retried,omitempty"`
	MCP          bool   `json:"cua_mcp,omitempty"`
	Listed       bool   `json:"cua_listed,omitempty"`
	// Private shell-only correlation; never copy to settings or logs.
	OpenChat  string `json:"cua_open_chat,omitempty"`
	NoRequest bool   `json:"cua_no_request,omitempty"`
}

func (s *Server) handleShellMessage(m *shellMessage) bool {
	cmd := strings.ToUpper(strings.TrimSpace(m.Cmd))
	switch cmd {
	case "CUA_START", "CUA_START_MCP", "CUA_STOP", "CUA_DECIDE", "CUA_STATUS":
		if s.OnCUA == nil || (cmd != "CUA_STOP" && m.ID == "") {
			if m.ID != "" {
				s.sendReply(Reply{ID: m.ID, Error: "computer-use-unavailable"})
			}
			return false
		}
		status, err := s.OnCUA(cmd, m.AccountKey, m.RequestID, m.Allow)
		if m.ID != "" {
			reply := Reply{Cmd: "REPLY", ID: m.ID, OK: err == nil}
			if err != nil {
				reply.Error = err.Error()
			}
			if s.writeJSON(struct {
				Reply
				CUAStatus
			}{reply, status}) != nil {
				// A grant whose acknowledgement could not reach the shell is unsafe.
				_, _ = s.OnCUA("CUA_STOP", "", "", false)
			}
		}
		return false
	default:
		return s.handleMessage(&m.Message)
	}
}

func (s *Server) RequestCUA(id, account, chat, action string) bool {
	event := map[string]string{"cmd": "CUA_REQUEST", "request_id": id, "account_key": account, "chat": chat, "action": action}
	select {
	case <-s.done:
		return false
	case s.pushCh <- event:
		return true
	default:
		return false
	}
}
