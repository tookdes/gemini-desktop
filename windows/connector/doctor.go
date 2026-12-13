// SPDX-License-Identifier: MIT
package main

import (
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

type doctorStatus string

const (
	doctorPass doctorStatus = "PASS"
	doctorWarn doctorStatus = "WARN"
	doctorFail doctorStatus = "FAIL"
)

type doctorCheck struct {
	Name   string       `json:"name"`
	Status doctorStatus `json:"status"`
	Detail string       `json:"detail"`
	Hint   string       `json:"hint,omitempty"`
}

type doctorReport struct {
	OK     bool          `json:"ok"`
	Checks []doctorCheck `json:"checks"`
}

func runDoctor(jsonMode bool) {
	var checks []doctorCheck

	// 1. State directory & log writability
	cfgDir, err := os.UserConfigDir()
	stateDir := ""
	if err != nil {
		checks = append(checks, doctorCheck{
			Name:   "state_dir",
			Status: doctorFail,
			Detail: fmt.Sprintf("os.UserConfigDir failed: %v", err),
		})
	} else {
		stateDir = filepath.Join(cfgDir, "Gemini Enhanced", "tasks")
		if mkErr := os.MkdirAll(stateDir, 0o700); mkErr != nil {
			checks = append(checks, doctorCheck{
				Name:   "state_dir",
				Status: doctorFail,
				Detail: fmt.Sprintf("%s: %v", stateDir, mkErr),
			})
		} else {
			checks = append(checks, doctorCheck{
				Name:   "state_dir",
				Status: doctorPass,
				Detail: stateDir,
			})
		}
	}

	// 2. Local CLI tools (ripgrep & Python)
	if rgPath, err := exec.LookPath("rg"); err == nil {
		checks = append(checks, doctorCheck{
			Name:   "ripgrep",
			Status: doctorPass,
			Detail: rgPath,
		})
	} else {
		checks = append(checks, doctorCheck{
			Name:   "ripgrep",
			Status: doctorWarn,
			Detail: "rg not found in PATH (GrepSearch will use pure Go fallback)",
			Hint:   "Install ripgrep (e.g. winget install BurntSushi.ripgrep.MSVC) for 10x faster code search.",
		})
	}

	pyFound := ""
	for _, cand := range []string{"python", "python3", "py"} {
		if p, err := exec.LookPath(cand); err == nil {
			pyFound = p
			break
		}
	}
	if pyFound != "" {
		checks = append(checks, doctorCheck{
			Name:   "python",
			Status: doctorPass,
			Detail: pyFound,
		})
	} else {
		checks = append(checks, doctorCheck{
			Name:   "python",
			Status: doctorWarn,
			Detail: "No python/python3/py found in PATH",
			Hint:   "Install Python 3 if you plan to use run_python tasks.",
		})
	}

	// 3. Proxy environment
	var proxies []string
	for _, key := range []string{"HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			proxies = append(proxies, key+"="+v)
		}
	}
	if len(proxies) > 0 {
		checks = append(checks, doctorCheck{
			Name:   "proxy_env",
			Status: doctorPass,
			Detail: strings.Join(proxies, "; "),
		})
	} else {
		checks = append(checks, doctorCheck{
			Name:   "proxy_env",
			Status: doctorPass,
			Detail: "direct (no HTTP_PROXY/HTTPS_PROXY set)",
		})
	}

	// 4. MCP config files
	mcpPaths := []struct {
		name string
		path string
	}{}
	if stateDir != "" {
		mcpPaths = append(mcpPaths, struct {
			name string
			path string
		}{"mcp_config", filepath.Join(stateDir, "mcp_config.json")})
	}
	if home, herr := os.UserHomeDir(); herr == nil {
		mcpPaths = append(mcpPaths, struct {
			name string
			path string
		}{"antigravity_mcp", filepath.Join(home, ".gemini", "config", "mcp_config.json")})
	}
	for _, mp := range mcpPaths {
		raw, rerr := os.ReadFile(mp.path)
		if rerr != nil {
			if os.IsNotExist(rerr) {
				checks = append(checks, doctorCheck{
					Name:   mp.name,
					Status: doctorPass,
					Detail: fmt.Sprintf("not configured (%s)", mp.path),
				})
			} else {
				checks = append(checks, doctorCheck{
					Name:   mp.name,
					Status: doctorWarn,
					Detail: fmt.Sprintf("unreadable (%s): %v", mp.path, rerr),
				})
			}
			continue
		}
		var parsed map[string]any
		if jerr := json.Unmarshal(raw, &parsed); jerr != nil {
			checks = append(checks, doctorCheck{
				Name:   mp.name,
				Status: doctorFail,
				Detail: fmt.Sprintf("invalid JSON in %s: %v", mp.path, jerr),
				Hint:   "Fix JSON syntax in the MCP config file.",
			})
		} else {
			count := 0
			if servers, ok := parsed["mcpServers"].(map[string]any); ok {
				count = len(servers)
			}
			checks = append(checks, doctorCheck{
				Name:   mp.name,
				Status: doctorPass,
				Detail: fmt.Sprintf("%s (%d server(s))", mp.path, count),
			})
		}
	}

	// 5. Local browser CDP port probe (9222 / 9223)
	var openPorts []string
	for _, port := range []string{"9222", "9223"} {
		conn, derr := net.DialTimeout("tcp", "127.0.0.1:"+port, 250*time.Millisecond)
		if derr == nil {
			_ = conn.Close()
			openPorts = append(openPorts, port)
		}
	}
	if len(openPorts) > 0 {
		checks = append(checks, doctorCheck{
			Name:   "browser_cdp",
			Status: doctorPass,
			Detail: "listening on 127.0.0.1:" + strings.Join(openPorts, ", "),
		})
	} else {
		checks = append(checks, doctorCheck{
			Name:   "browser_cdp",
			Status: doctorPass,
			Detail: "no local CDP listener on 9222/9223 (optional; enable in Settings -> Tasks if needed)",
		})
	}

	ok := true
	for _, c := range checks {
		if c.Status == doctorFail {
			ok = false
			break
		}
	}
	report := doctorReport{OK: ok, Checks: checks}

	if jsonMode {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(report)
	} else {
		for _, c := range checks {
			fmt.Printf("[%s] %-16s %s\n", c.Status, c.Name, c.Detail)
			if c.Hint != "" {
				fmt.Printf("       hint: %s\n", c.Hint)
			}
		}
	}
	if !ok {
		os.Exit(1)
	}
}
