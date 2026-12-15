// SPDX-License-Identifier: MIT
'use strict';

const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const PROXY_FILE = 'proxy.json';
const PROXY_ENV_KEYS = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
];
const VALID_MODES = new Set(['system', 'direct', 'custom']);
const VALID_SCHEMES = new Set(['http', 'https', 'socks5', 'socks5h']);
const DEFAULT_BYPASS = 'localhost,127.0.0.1,::1';

function defaultProxyConfig() {
  return {
    mode: 'system',
    scheme: 'http',
    host: '',
    port: '',
    username: '',
    password: '',
    bypass: DEFAULT_BYPASS,
  };
}

function hasUnsafeControlChars(s) {
  return /[\r\n\0]/.test(s);
}

function stripBrackets(host) {
  const h = String(host || '').trim();
  if (h.startsWith('[') && h.endsWith(']')) {
    return h.slice(1, -1);
  }
  return h;
}

function formatHostPort(host, port) {
  const bare = stripBrackets(host);
  const formattedHost = bare.includes(':') ? `[${bare}]` : bare;
  return port ? `${formattedHost}:${port}` : formattedHost;
}

function normalizeScheme(raw) {
  const s = String(raw || 'http').trim().toLowerCase();
  if (s === 'socks') return 'socks5';
  return s;
}

function parseBypassTokens(raw) {
  const seen = new Set();
  const out = [];
  for (const part of String(raw || '').split(/[,;\s]+/)) {
    const item = part.trim();
    if (!item || hasUnsafeControlChars(item)) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function ensureLoopbackBypass(raw, includeLocalTag) {
  const tokens = parseBypassTokens(raw);
  const seen = new Set(tokens.map(t => t.toLowerCase()));
  const required = includeLocalTag
    ? ['localhost', '127.0.0.1', '::1', '<local>']
    : ['localhost', '127.0.0.1', '::1'];
  for (const item of required) {
    if (!seen.has(item)) {
      seen.add(item);
      tokens.push(item);
    }
  }
  return tokens.join(',');
}

function normalizeProxyConfig(input) {
  if (!input || typeof input !== 'object') {
    return {ok: false, error: 'Invalid proxy configuration'};
  }
  const mode = String(input.mode ?? 'system').trim().toLowerCase() || 'system';
  if (!VALID_MODES.has(mode)) {
    return {ok: false, error: `Unsupported proxy mode: ${mode}`};
  }

  let scheme = normalizeScheme(input.scheme);
  let host = String(input.host ?? '').trim();
  let port = input.port === undefined || input.port === null ? '' : String(input.port).trim();
  let username = typeof input.username === 'string' ? input.username : '';
  let password = typeof input.password === 'string' ? input.password : '';
  const bypassRaw = input.bypass === undefined || input.bypass === null ? DEFAULT_BYPASS : String(input.bypass);

  if (hasUnsafeControlChars(bypassRaw)) {
    return {ok: false, error: 'Proxy bypass list contains invalid characters'};
  }
  const bypass = parseBypassTokens(bypassRaw).join(',');

  // Support shorthand URL input (either in `url` or pasted into `host`).
  const rawUrl = typeof input.url === 'string' && input.url.trim()
    ? input.url.trim()
    : (host.includes('://') ? host : '');

  if (rawUrl) {
    if (hasUnsafeControlChars(rawUrl)) {
      return {ok: false, error: 'Proxy URL contains invalid characters'};
    }
    let parsed;
    try {
      parsed = new URL(rawUrl.includes('://') ? rawUrl : `http://${rawUrl}`);
    } catch {
      return {ok: false, error: 'Invalid proxy URL'};
    }
    scheme = normalizeScheme(parsed.protocol.replace(/:$/, ''));
    host = stripBrackets(parsed.hostname);
    const authority = rawUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '').split(/[/?#]/)[0];
    const hostPart = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority;
    const hasExplicitPort = /:\d+$/.test(hostPart);
    const defaultPorts = {http: '80', https: '443', socks5: '1080', socks5h: '1080'};
    if (parsed.port) {
      port = parsed.port;
    } else if (hasExplicitPort || !port) {
      port = defaultPorts[scheme] || '';
    }
    if (!username && parsed.username) {
      try { username = decodeURIComponent(parsed.username); } catch { username = parsed.username; }
    }
    if (!password && parsed.password) {
      try { password = decodeURIComponent(parsed.password); } catch { password = parsed.password; }
    }
  } else {
    host = stripBrackets(host);
  }

  if (!VALID_SCHEMES.has(scheme)) {
    return {ok: false, error: `Unsupported proxy scheme: ${scheme}`};
  }
  if (hasUnsafeControlChars(host) || hasUnsafeControlChars(username) || hasUnsafeControlChars(password)) {
    return {ok: false, error: 'Proxy fields contain invalid characters'};
  }

  if (mode === 'custom') {
    if (!host || /[\s;/@]/.test(host)) {
      return {ok: false, error: 'Valid proxy host is required'};
    }
    if (!/^\d{1,5}$/.test(port)) {
      return {ok: false, error: 'Valid proxy port (1-65535) is required'};
    }
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return {ok: false, error: 'Proxy port must be between 1 and 65535'};
    }
    port = String(portNum);
    if ((scheme === 'socks5' || scheme === 'socks5h') && (username || password)) {
      return {ok: false, error: 'SOCKS5 proxy authentication is not supported by Chromium; use HTTP/HTTPS or leave credentials blank'};
    }
  } else if (port) {
    if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
      port = '';
    } else {
      port = String(Number(port));
    }
  }

  return {
    ok: true,
    config: {mode, scheme, host, port, username, password, bypass},
  };
}

function loadProxyConfig(baseDir) {
  try {
    const file = path.join(baseDir, PROXY_FILE);
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    const norm = normalizeProxyConfig(parsed);
    if (norm.ok) return norm.config;
    if (parsed && typeof parsed === 'object') {
      const mode = String(parsed.mode ?? '').trim().toLowerCase();
      const scheme = normalizeScheme(parsed.scheme);
      if (mode === 'custom' && (scheme === 'socks5' || scheme === 'socks5h') && (parsed.username || parsed.password)) {
        const migrated = normalizeProxyConfig({...parsed, username: '', password: ''});
        if (migrated.ok) return migrated.config;
      }
    }
  } catch {}
  return defaultProxyConfig();
}

function saveProxyConfig(baseDir, input) {
  const norm = normalizeProxyConfig(input);
  if (!norm.ok) return norm;
  try {
    fs.mkdirSync(baseDir, {recursive: true});
    const file = path.join(baseDir, PROXY_FILE);
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(norm.config, null, 2) + '\n', {encoding: 'utf8', mode: 0o600});
    try {
      fs.renameSync(tmp, file);
    } catch {
      fs.writeFileSync(file, JSON.stringify(norm.config, null, 2) + '\n', {encoding: 'utf8', mode: 0o600});
      try { fs.unlinkSync(tmp); } catch {}
    }
    return {ok: true, config: norm.config};
  } catch (err) {
    return {ok: false, error: err?.message || String(err)};
  }
}

function snapshotProxyEnv(env = process.env) {
  const snap = {};
  for (const key of PROXY_ENV_KEYS) {
    snap[key] = Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
  }
  return snap;
}

function buildProxyUrl(cfg) {
  if (!cfg || !cfg.host || !cfg.port) return '';
  const scheme = normalizeScheme(cfg.scheme);
  const hostPort = formatHostPort(cfg.host, cfg.port);
  let authPart = '';
  if (cfg.username) {
    const u = encodeURIComponent(cfg.username);
    const p = cfg.password ? `:${encodeURIComponent(cfg.password)}` : '';
    authPart = `${u}${p}@`;
  }
  return `${scheme}://${authPart}${hostPort}`;
}

function parseWindowsProxyServer(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || hasUnsafeControlChars(trimmed)) return '';

  const normalizeEntry = (entry, fallbackScheme = 'http') => {
    const val = entry.trim();
    if (!val) return '';
    const withScheme = val.includes('://') ? val : `${fallbackScheme}://${val}`;
    try {
      const u = new URL(withScheme);
      const scheme = normalizeScheme(u.protocol.replace(/:$/, ''));
      if (!VALID_SCHEMES.has(scheme) || !u.hostname) return '';
      return `${scheme}://${u.host}`;
    } catch {
      return '';
    }
  };

  if (trimmed.includes('=')) {
    const byScheme = new Map();
    for (const part of trimmed.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const key = part.slice(0, idx).trim().toLowerCase();
      const val = part.slice(idx + 1).trim();
      if (val) byScheme.set(key, val);
    }
    for (const [key, fallback] of [['https', 'http'], ['http', 'http'], ['socks', 'socks5'], ['socks5', 'socks5']]) {
      if (byScheme.has(key)) {
        const parsed = normalizeEntry(byScheme.get(key), fallback);
        if (parsed) return parsed;
      }
    }
    return '';
  }

  return normalizeEntry(trimmed, 'http');
}

function parseRegQueryOutput(stdout) {
  const result = {
    enabled: false,
    url: '',
    bypass: '',
    rawServer: '',
    autoConfigUrl: '',
  };
  const lines = String(stdout || '').split(/\r?\n/);
  let proxyEnable = 0;
  for (const line of lines) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s+REG_[A-Z0-9_]+\s+(.*)$/);
    if (!m) continue;
    const [, name, valRaw] = m;
    const val = valRaw.trim();
    if (name === 'ProxyEnable') {
      proxyEnable = /^0x/i.test(val) ? parseInt(val, 16) : parseInt(val, 10);
    } else if (name === 'ProxyServer') {
      result.rawServer = val;
    } else if (name === 'ProxyOverride') {
      result.bypass = parseBypassTokens(val).filter(t => t.toLowerCase() !== '<local>').join(',');
    } else if (name === 'AutoConfigURL') {
      result.autoConfigUrl = val;
    }
  }
  result.enabled = proxyEnable === 1;
  if (result.enabled && result.rawServer) {
    result.url = parseWindowsProxyServer(result.rawServer);
  }
  return result;
}

function readWindowsSystemProxy() {
  if (process.platform !== 'win32') {
    return {enabled: false, url: '', bypass: '', rawServer: '', autoConfigUrl: ''};
  }
  try {
    const stdout = execFileSync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      {encoding: 'utf8', timeout: 2000, windowsHide: true},
    );
    return parseRegQueryOutput(stdout);
  } catch {
    return {enabled: false, url: '', bypass: '', rawServer: '', autoConfigUrl: ''};
  }
}

function formatNoProxyEnv(raw) {
  const tokens = parseBypassTokens(ensureLoopbackBypass(raw, false))
    .filter(t => t.toLowerCase() !== '<local>')
    .map(t => (t.startsWith('*.') ? t.slice(1) : t));
  return [...new Set(tokens)].join(',');
}

function toChromiumProxyConfig(cfg) {
  const c = cfg || defaultProxyConfig();
  if (c.mode === 'direct') {
    return {
      proxyConfig: {mode: 'direct'},
      auth: null,
      switches: [['no-proxy-server']],
    };
  }
  if (c.mode === 'custom' && c.host && c.port) {
    const chromeScheme = c.scheme === 'socks5h' ? 'socks5' : normalizeScheme(c.scheme);
    const proxyRules = `${chromeScheme}://${formatHostPort(c.host, c.port)}`;
    const proxyBypassRules = ensureLoopbackBypass(c.bypass, true);
    const allowAuth = chromeScheme === 'http' || chromeScheme === 'https';
    const auth = allowAuth && c.username ? {username: c.username, password: c.password || ''} : null;
    return {
      proxyConfig: {mode: 'fixed_servers', proxyRules, proxyBypassRules},
      auth,
      switches: [
        ['proxy-server', proxyRules],
        ['proxy-bypass-list', proxyBypassRules],
      ],
    };
  }
  return {
    proxyConfig: {mode: 'system'},
    auth: null,
    switches: [],
  };
}

function toConnectorProxyConfig(cfg, sysProxy) {
  const c = cfg || defaultProxyConfig();
  if (c.mode === 'direct') {
    return {mode: 'direct', url: '', bypass: ''};
  }
  if (c.mode === 'custom' && c.host && c.port) {
    return {
      mode: 'custom',
      url: buildProxyUrl(c),
      bypass: ensureLoopbackBypass(c.bypass, false),
    };
  }
  if (sysProxy && sysProxy.enabled && sysProxy.url) {
    return {
      mode: 'custom',
      url: sysProxy.url,
      bypass: ensureLoopbackBypass(sysProxy.bypass, false),
    };
  }
  return {mode: 'system', url: '', bypass: ''};
}

function applyProxyEnv(env, connCfg, originalEnv = {}) {
  const target = env || {};
  const cfg = connCfg || {mode: 'system', url: '', bypass: ''};
  if (cfg.mode === 'direct') {
    for (const key of PROXY_ENV_KEYS) delete target[key];
    return target;
  }
  if (cfg.mode === 'custom' && cfg.url) {
    const bypass = formatNoProxyEnv(cfg.bypass);
    target.HTTP_PROXY = cfg.url;
    target.HTTPS_PROXY = cfg.url;
    target.ALL_PROXY = cfg.url;
    target.NO_PROXY = bypass;
    target.http_proxy = cfg.url;
    target.https_proxy = cfg.url;
    target.all_proxy = cfg.url;
    target.no_proxy = bypass;
    return target;
  }
  for (const key of PROXY_ENV_KEYS) {
    if (originalEnv && originalEnv[key] !== undefined) {
      target[key] = originalEnv[key];
    } else {
      delete target[key];
    }
  }
  return target;
}

// Prepare environment for the Go connector child process: keep standard HTTP_PROXY/HTTPS_PROXY
// at originalEnv (so Go's http.ProxyFromEnvironment is never poisoned by a startup custom proxy)
// and pass the effective route through GEMINI_PROXY_* so startup and SET_PROXY share one path.
function applyConnectorStartupEnv(env, connCfg, originalEnv = {}) {
  const target = env || {};
  const cfg = connCfg || {mode: 'system', url: '', bypass: ''};
  for (const key of PROXY_ENV_KEYS) {
    if (originalEnv && originalEnv[key] !== undefined) {
      target[key] = originalEnv[key];
    } else {
      delete target[key];
    }
  }
  target.GEMINI_PROXY_MODE = cfg.mode || 'system';
  if (cfg.mode === 'custom' && cfg.url) {
    target.GEMINI_PROXY_URL = cfg.url;
    target.GEMINI_PROXY_BYPASS = ensureLoopbackBypass(cfg.bypass, false);
  } else {
    delete target.GEMINI_PROXY_URL;
    delete target.GEMINI_PROXY_BYPASS;
  }
  return target;
}

function applyChromiumSwitches(app, cfg) {
  try {
    if (!app || !app.commandLine) return;
    const {switches} = toChromiumProxyConfig(cfg);
    for (const [name, value] of switches) {
      if (typeof app.commandLine.hasSwitch === 'function' && app.commandLine.hasSwitch(name)) continue;
      if (value === undefined) app.commandLine.appendSwitch(name);
      else app.commandLine.appendSwitch(name, value);
    }
  } catch {}
}

async function applySessionProxy(sess, cfg) {
  if (!sess || typeof sess.setProxy !== 'function') return;
  const {proxyConfig} = toChromiumProxyConfig(cfg);
  await sess.setProxy(proxyConfig);
}

const NATIVE_PREFS_REG_KEY = 'HKCU\\Software\\Google\\GeminiApp';

function nativeProxyResolverFlags(cfg) {
  const mode = String(cfg?.mode ?? 'system').trim().toLowerCase();
  if (mode === 'direct') {
    return {enableProxyResolver: 0, directConnection: 1};
  }
  return {enableProxyResolver: 1, directConnection: 0};
}

// Sync EnableProxyResolver / DirectConnection to HKCU\Software\Google\GeminiApp so
// gemini_native.node's ArgoLib WinHTTP proxy resolver follows Windows system proxy
// instead of blocking all proxies with CURLOPT_NOPROXY="*".
function syncNativeProxyResolver(cfg, opts = {}) {
  const flags = nativeProxyResolverFlags(cfg);
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') {
    return {ok: true, skipped: true, ...flags};
  }
  const runExec = opts.execFileSync || execFileSync;
  try {
    runExec(
      'reg.exe',
      ['add', NATIVE_PREFS_REG_KEY, '/v', 'EnableProxyResolver', '/t', 'REG_DWORD', '/d', String(flags.enableProxyResolver), '/f'],
      {timeout: 2000, windowsHide: true, stdio: 'ignore'},
    );
    runExec(
      'reg.exe',
      ['add', NATIVE_PREFS_REG_KEY, '/v', 'DirectConnection', '/t', 'REG_DWORD', '/d', String(flags.directConnection), '/f'],
      {timeout: 2000, windowsHide: true, stdio: 'ignore'},
    );
    return {ok: true, skipped: false, ...flags};
  } catch (err) {
    return {ok: false, skipped: false, error: err?.message || String(err), ...flags};
  }
}

module.exports = {
  PROXY_FILE,
  PROXY_ENV_KEYS,
  DEFAULT_BYPASS,
  NATIVE_PREFS_REG_KEY,
  defaultProxyConfig,
  normalizeProxyConfig,
  loadProxyConfig,
  saveProxyConfig,
  snapshotProxyEnv,
  buildProxyUrl,
  parseWindowsProxyServer,
  parseRegQueryOutput,
  readWindowsSystemProxy,
  toChromiumProxyConfig,
  toConnectorProxyConfig,
  applyProxyEnv,
  applyConnectorStartupEnv,
  applyChromiumSwitches,
  applySessionProxy,
  nativeProxyResolverFlags,
  syncNativeProxyResolver,
};
