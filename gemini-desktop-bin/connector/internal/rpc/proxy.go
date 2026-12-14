package rpc

import (
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
)

type dynamicProxyConfig struct {
	mode   string // "", "direct", "custom"
	target *url.URL
	bypass []string
}

var (
	activeProxy atomic.Pointer[dynamicProxyConfig]
	proxyMu     sync.Mutex
)

func dynamicProxyEqual(a, b *dynamicProxyConfig) bool {
	var am, bm string
	var au, bu string
	var ab, bb []string
	if a != nil {
		am = a.mode
		if a.target != nil {
			au = a.target.String()
		}
		ab = a.bypass
	}
	if b != nil {
		bm = b.mode
		if b.target != nil {
			bu = b.target.String()
		}
		bb = b.bypass
	}
	return am == bm && au == bu && slices.Equal(ab, bb)
}

func buildDynamicProxyConfig(mode, rawURL, bypass string) (*dynamicProxyConfig, error) {
	m := strings.ToLower(strings.TrimSpace(mode))
	switch m {
	case "", "env", "system":
		return &dynamicProxyConfig{mode: ""}, nil
	case "direct":
		return &dynamicProxyConfig{mode: "direct"}, nil
	case "custom":
		u, err := parseProxyURL(rawURL)
		if err != nil {
			return nil, err
		}
		return &dynamicProxyConfig{
			mode:   "custom",
			target: u,
			bypass: parseBypassList(bypass),
		}, nil
	default:
		return nil, fmt.Errorf("unsupported proxy mode %q", mode)
	}
}

// InitProxyFromEnv initializes the dynamic proxy from GEMINI_PROXY_* startup
// environment variables so startup routing matches runtime SET_PROXY routing.
func InitProxyFromEnv() error {
	mode := strings.TrimSpace(os.Getenv("GEMINI_PROXY_MODE"))
	rawURL := strings.TrimSpace(os.Getenv("GEMINI_PROXY_URL"))
	bypass := strings.TrimSpace(os.Getenv("GEMINI_PROXY_BYPASS"))
	if mode == "" && rawURL == "" && bypass == "" {
		return nil
	}
	return SetProxy(mode, rawURL, bypass)
}

// SetProxy updates the process-wide dynamic proxy used by gRPC and HTTP clients.
// mode may be "" / "env" / "system" (use environment variables), "direct"
// (bypass all proxies), or "custom" (route through rawURL except bypass hosts).
func SetProxy(mode, rawURL, bypass string) error {
	_, err := SetProxyIfChanged(mode, rawURL, bypass)
	return err
}

// SetProxyIfChanged updates the process-wide dynamic proxy and reports whether
// the effective proxy configuration actually changed.
func SetProxyIfChanged(mode, rawURL, bypass string) (bool, error) {
	next, err := buildDynamicProxyConfig(mode, rawURL, bypass)
	if err != nil {
		return false, err
	}
	proxyMu.Lock()
	defer proxyMu.Unlock()
	prev := activeProxy.Load()
	if dynamicProxyEqual(prev, next) {
		return false, nil
	}
	activeProxy.Store(next)
	return true, nil
}

// ProxyFunc implements http.Transport.Proxy using the latest SetProxy config,
// falling back to http.ProxyFromEnvironment when no override is active.
func ProxyFunc(req *http.Request) (*url.URL, error) {
	cfg := activeProxy.Load()
	if cfg == nil || cfg.mode == "" {
		return http.ProxyFromEnvironment(req)
	}
	if cfg.mode == "direct" || cfg.target == nil {
		return nil, nil
	}
	if req != nil && req.URL != nil && shouldBypassProxy(req.URL.Hostname(), cfg.bypass) {
		return nil, nil
	}
	return cfg.target, nil
}

func parseProxyURL(raw string) (*url.URL, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, fmt.Errorf("proxy URL is required when mode is custom")
	}
	u, err := url.Parse(s)
	if err != nil {
		return nil, fmt.Errorf("invalid proxy URL: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "http", "https", "socks5", "socks5h":
		u.Scheme = scheme
	case "socks":
		u.Scheme = "socks5"
	default:
		return nil, fmt.Errorf("unsupported proxy scheme %q (use http, https, socks5, or socks5h)", u.Scheme)
	}
	if strings.TrimSpace(u.Hostname()) == "" {
		return nil, fmt.Errorf("proxy URL missing host")
	}
	if port := u.Port(); port != "" {
		var p int
		if _, err := fmt.Sscanf(port, "%d", &p); err != nil || p < 1 || p > 65535 {
			return nil, fmt.Errorf("invalid proxy port %q", port)
		}
	}
	return u, nil
}

func parseBypassList(raw string) []string {
	seen := map[string]bool{}
	var out []string
	add := func(item string) {
		item = strings.ToLower(strings.TrimSpace(item))
		if item == "" || item == "<local>" {
			return
		}
		item = strings.TrimPrefix(item, "*.")
		item = strings.Trim(item, "[]")
		if item == "" || seen[item] {
			return
		}
		seen[item] = true
		out = append(out, item)
	}
	// Always bypass loopback so local CDP and local MCP never loop through a proxy.
	add("localhost")
	add("127.0.0.1")
	add("::1")
	for _, part := range strings.FieldsFunc(raw, func(r rune) bool {
		return r == ',' || r == ';' || r == ' ' || r == '\t' || r == '\n'
	}) {
		add(part)
	}
	return out
}

func shouldBypassProxy(host string, bypass []string) bool {
	h := strings.ToLower(strings.Trim(strings.TrimSpace(host), "[]"))
	if h == "" {
		return false
	}
	ip := net.ParseIP(h)
	if ip != nil && ip.IsLoopback() {
		return true
	}
	if h == "localhost" || strings.HasSuffix(h, ".localhost") {
		return true
	}
	for _, rule := range bypass {
		if rule == "*" {
			return true
		}
		if strings.Contains(rule, "/") {
			if ip != nil {
				if _, cidr, err := net.ParseCIDR(rule); err == nil && cidr.Contains(ip) {
					return true
				}
			}
			continue
		}
		clean := strings.TrimPrefix(rule, ".")
		if h == clean || strings.HasSuffix(h, "."+clean) {
			return true
		}
	}
	return false
}
