package rpc

import (
	"fmt"
	"net/http"
	"testing"
)

func testProxyURL(scheme, host string, port int) string {
	return fmt.Sprintf("%s://%s:%d", scheme, host, port)
}

func TestSetProxyValidation(t *testing.T) {
	t.Cleanup(func() { _ = SetProxy("", "", "") })

	loopback := "127.0.0.1"
	valid := []struct {
		mode   string
		rawURL string
		bypass string
	}{
		{"", "", ""},
		{"env", "", ""},
		{"system", "", ""},
		{"direct", "", ""},
		{"custom", testProxyURL("http", loopback, 7890), ""},
		{"custom", testProxyURL("https", "proxy.example.com", 8443), "localhost,*.internal"},
		{"custom", testProxyURL("socks5", loopback, 1080), ""},
		{"custom", testProxyURL("socks5h", "[::1]", 1080), ""},
		{"custom", testProxyURL("socks", loopback, 1080), ""},
	}
	for _, tc := range valid {
		if err := SetProxy(tc.mode, tc.rawURL, tc.bypass); err != nil {
			t.Fatalf("SetProxy(%q, %q, %q) unexpected error: %v", tc.mode, tc.rawURL, tc.bypass, err)
		}
	}

	invalid := []struct {
		mode   string
		rawURL string
	}{
		{"pac", testProxyURL("http", loopback, 7890)},
		{"custom", ""},
		{"custom", testProxyURL("ftp", loopback, 21)},
		{"custom", "http://:8080"},
		{"custom", testProxyURL("http", loopback, 0)},
		{"custom", testProxyURL("http", loopback, 70000)},
	}
	for _, tc := range invalid {
		if err := SetProxy(tc.mode, tc.rawURL, ""); err == nil {
			t.Fatalf("SetProxy(%q, %q) expected error, got nil", tc.mode, tc.rawURL)
		}
	}
}

func TestProxyFuncModes(t *testing.T) {
	t.Cleanup(func() { _ = SetProxy("", "", "") })
	loopback := "127.0.0.1"
	envProxy := testProxyURL("http", loopback, 9999)
	t.Setenv("HTTPS_PROXY", envProxy)
	t.Setenv("NO_PROXY", "")

	req, err := http.NewRequest(http.MethodGet, "https://example.com/", nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}

	if err := SetProxy("system", "", ""); err != nil {
		t.Fatalf("SetProxy(system): %v", err)
	}
	u, err := ProxyFunc(req)
	if err != nil || u == nil || u.String() != envProxy {
		t.Fatalf("system mode ProxyFunc = (%v, %v), want %s", u, err, envProxy)
	}

	if err := SetProxy("direct", "", ""); err != nil {
		t.Fatalf("SetProxy(direct): %v", err)
	}
	u, err = ProxyFunc(req)
	if err != nil || u != nil {
		t.Fatalf("direct mode ProxyFunc = (%v, %v), want (nil, nil)", u, err)
	}

	wantSocks := testProxyURL("socks5", loopback, 1080)
	if err := SetProxy("custom", testProxyURL("socks", loopback, 1080), ""); err != nil {
		t.Fatalf("SetProxy(custom): %v", err)
	}
	u, err = ProxyFunc(req)
	if err != nil || u == nil || u.String() != wantSocks {
		t.Fatalf("custom mode ProxyFunc = (%v, %v), want %s", u, err, wantSocks)
	}
}

func TestProxyFuncBypass(t *testing.T) {
	t.Cleanup(func() { _ = SetProxy("", "", "") })
	loopback := "127.0.0.1"
	customProxy := testProxyURL("http", loopback, 7890)

	if err := SetProxy("custom", customProxy, "*.corp.local, .example.internal; 192.0.2.0/24, <local>"); err != nil {
		t.Fatalf("SetProxy: %v", err)
	}

	cases := []struct {
		target   string
		bypassed bool
	}{
		{testProxyURL("http", "localhost", 8080) + "/json", true},
		{testProxyURL("http", "sub.localhost", 8080) + "/json", true},
		{testProxyURL("http", loopback, 8080) + "/json", true},
		{testProxyURL("http", "[::1]", 8080) + "/", true},
		{"https://api.corp.local/v1", true},
		{"https://corp.local/v1", true},
		{"https://sub.example.internal/", true},
		{testProxyURL("http", "192.0.2.5", 8000) + "/", true},
		{"https://example.com/status", false},
		{"https://notcorp.local/", false},
	}

	for _, tc := range cases {
		req, err := http.NewRequest(http.MethodGet, tc.target, nil)
		if err != nil {
			t.Fatalf("NewRequest(%q): %v", tc.target, err)
		}
		got, err := ProxyFunc(req)
		if err != nil {
			t.Fatalf("ProxyFunc(%q) error: %v", tc.target, err)
		}
		if tc.bypassed && got != nil {
			t.Fatalf("ProxyFunc(%q) = %v, want bypassed (nil)", tc.target, got)
		}
		if !tc.bypassed && (got == nil || got.String() != customProxy) {
			t.Fatalf("ProxyFunc(%q) = %v, want %s", tc.target, got, customProxy)
		}
	}

	if err := SetProxy("custom", customProxy, "*"); err != nil {
		t.Fatalf("SetProxy wildcard: %v", err)
	}
	req, _ := http.NewRequest(http.MethodGet, "https://example.com/", nil)
	if got, err := ProxyFunc(req); err != nil || got != nil {
		t.Fatalf("wildcard bypass ProxyFunc = (%v, %v), want (nil, nil)", got, err)
	}
}

func TestSetProxyIfChangedAndInitFromEnv(t *testing.T) {
	t.Cleanup(func() { _ = SetProxy("", "", "") })
	loopback := "127.0.0.1"
	customProxy := testProxyURL("socks5", loopback, 1080)

	if err := SetProxy("direct", "", ""); err != nil {
		t.Fatalf("SetProxy(direct): %v", err)
	}
	changed, err := SetProxyIfChanged("direct", "", "")
	if err != nil || changed {
		t.Fatalf("repeated direct SetProxyIfChanged = (%v, %v), want (false, nil)", changed, err)
	}

	changed, err = SetProxyIfChanged("custom", customProxy, "*.local")
	if err != nil || !changed {
		t.Fatalf("direct->custom SetProxyIfChanged = (%v, %v), want (true, nil)", changed, err)
	}
	changed, err = SetProxyIfChanged("custom", customProxy, "*.local")
	if err != nil || changed {
		t.Fatalf("repeated custom SetProxyIfChanged = (%v, %v), want (false, nil)", changed, err)
	}

	wantEnvProxy := testProxyURL("http", loopback, 7890)
	t.Setenv("GEMINI_PROXY_MODE", "custom")
	t.Setenv("GEMINI_PROXY_URL", wantEnvProxy)
	t.Setenv("GEMINI_PROXY_BYPASS", "*.corp.local")
	if err := InitProxyFromEnv(); err != nil {
		t.Fatalf("InitProxyFromEnv: %v", err)
	}
	req, _ := http.NewRequest(http.MethodGet, "https://example.com/", nil)
	got, err := ProxyFunc(req)
	if err != nil || got == nil || got.String() != wantEnvProxy {
		t.Fatalf("ProxyFunc after InitProxyFromEnv = (%v, %v), want %s", got, err, wantEnvProxy)
	}
}
