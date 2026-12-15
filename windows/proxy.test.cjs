// SPDX-License-Identifier: MIT
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const proxy = require('./proxy.cjs');

const LOOPBACK = '127.0.0.1';
const makeUrl = (scheme, host, port) => `${scheme}://${host}:${port}`;

test('defaultProxyConfig returns system proxy defaults', () => {
  const cfg = proxy.defaultProxyConfig();
  assert.equal(cfg.mode, 'system');
  assert.equal(cfg.scheme, 'http');
  assert.equal(cfg.host, '');
  assert.equal(cfg.port, '');
  assert.equal(cfg.username, '');
  assert.equal(cfg.password, '');
  assert.equal(cfg.bypass, 'localhost,127.0.0.1,::1');
});

test('normalizeProxyConfig validates modes, schemes, ports, and URL shorthands', () => {
  const sys = proxy.normalizeProxyConfig({mode: 'SYSTEM'});
  assert.equal(sys.ok, true);
  assert.equal(sys.config.mode, 'system');

  const direct = proxy.normalizeProxyConfig({mode: 'direct'});
  assert.equal(direct.ok, true);
  assert.equal(direct.config.mode, 'direct');

  const custom = proxy.normalizeProxyConfig({
    mode: 'custom',
    scheme: 'http',
    host: LOOPBACK,
    port: 7890,
    username: 'alice',
    password: 's:p',
    bypass: '*.local; 192.0.2.0/24',
  });
  assert.equal(custom.ok, true);
  assert.deepEqual(custom.config, {
    mode: 'custom',
    scheme: 'http',
    host: LOOPBACK,
    port: '7890',
    username: 'alice',
    password: 's:p',
    bypass: '*.local,192.0.2.0/24',
  });

  // SOCKS5 / SOCKS5H authentication is rejected (unsupported by Chromium).
  assert.equal(proxy.normalizeProxyConfig({
    mode: 'custom',
    scheme: 'socks5h',
    host: LOOPBACK,
    port: 1080,
    username: 'alice',
    password: 'pw',
  }).ok, false);

  const fromUrl = proxy.normalizeProxyConfig({
    mode: 'custom',
    url: makeUrl('socks', '[::1]', 1080),
  });
  assert.equal(fromUrl.ok, true);
  assert.equal(fromUrl.config.scheme, 'socks5');
  assert.equal(fromUrl.config.host, '::1');
  assert.equal(fromUrl.config.port, '1080');

  // Pasting a URL with an explicit default port must NOT inherit a stale old port.
  const defaultPortUrl = proxy.normalizeProxyConfig({
    mode: 'custom',
    host: makeUrl('http', 'proxy.example.com', 80),
    port: '7890',
  });
  assert.equal(defaultPortUrl.ok, true);
  assert.equal(defaultPortUrl.config.host, 'proxy.example.com');
  assert.equal(defaultPortUrl.config.port, '80');

  // Pasting a URL WITHOUT a port must preserve a separately entered port.
  const hostWithoutPortUrl = proxy.normalizeProxyConfig({
    mode: 'custom',
    host: 'http://proxy.example.com',
    port: '7890',
  });
  assert.equal(hostWithoutPortUrl.ok, true);
  assert.equal(hostWithoutPortUrl.config.host, 'proxy.example.com');
  assert.equal(hostWithoutPortUrl.config.port, '7890');

  const hostWithScheme = proxy.normalizeProxyConfig({
    mode: 'custom',
    host: makeUrl('https', 'proxy.example.com', 8443),
  });
  assert.equal(hostWithScheme.ok, true);
  assert.equal(hostWithScheme.config.scheme, 'https');
  assert.equal(hostWithScheme.config.host, 'proxy.example.com');
  assert.equal(hostWithScheme.config.port, '8443');

  assert.equal(proxy.normalizeProxyConfig({mode: 'pac'}).ok, false);
  assert.equal(proxy.normalizeProxyConfig({mode: 'custom', scheme: 'ftp', host: LOOPBACK, port: '21'}).ok, false);
  assert.equal(proxy.normalizeProxyConfig({mode: 'custom', scheme: 'http', host: '', port: '7890'}).ok, false);
  assert.equal(proxy.normalizeProxyConfig({mode: 'custom', scheme: 'http', host: LOOPBACK, port: '0'}).ok, false);
  assert.equal(proxy.normalizeProxyConfig({mode: 'custom', scheme: 'http', host: LOOPBACK, port: '70000'}).ok, false);
  assert.equal(proxy.normalizeProxyConfig({mode: 'custom', scheme: 'http', host: `${LOOPBACK}\nfoo`, port: '7890'}).ok, false);
});

test('loadProxyConfig and saveProxyConfig persist and recover safely', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-proxy-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  assert.deepEqual(proxy.loadProxyConfig(dir), proxy.defaultProxyConfig());

  const saved = proxy.saveProxyConfig(dir, {
    mode: 'custom',
    scheme: 'socks5',
    host: LOOPBACK,
    port: '10808',
    bypass: 'localhost,*.corp.local',
  });
  assert.equal(saved.ok, true);
  const loaded = proxy.loadProxyConfig(dir);
  assert.equal(loaded.mode, 'custom');
  assert.equal(loaded.scheme, 'socks5');
  assert.equal(loaded.host, LOOPBACK);
  assert.equal(loaded.port, '10808');

  // Legacy SOCKS5 config with saved credentials must migrate by stripping creds, not drop to system.
  fs.writeFileSync(path.join(dir, proxy.PROXY_FILE), JSON.stringify({
    mode: 'custom',
    scheme: 'socks5',
    host: LOOPBACK,
    port: '10808',
    username: 'legacy-user',
    password: 'legacy-pass',
    bypass: 'localhost',
  }), 'utf8');
  const migrated = proxy.loadProxyConfig(dir);
  assert.equal(migrated.mode, 'custom');
  assert.equal(migrated.scheme, 'socks5');
  assert.equal(migrated.host, LOOPBACK);
  assert.equal(migrated.port, '10808');
  assert.equal(migrated.username, '');
  assert.equal(migrated.password, '');

  fs.writeFileSync(path.join(dir, proxy.PROXY_FILE), '{corrupt json', 'utf8');
  assert.deepEqual(proxy.loadProxyConfig(dir), proxy.defaultProxyConfig());
});

test('parseWindowsProxyServer and parseRegQueryOutput parse Windows Internet Settings', () => {
  assert.equal(proxy.parseWindowsProxyServer(`${LOOPBACK}:7890`), makeUrl('http', LOOPBACK, 7890));
  assert.equal(
    proxy.parseWindowsProxyServer(`http=${LOOPBACK}:7890;https=${LOOPBACK}:7891;socks=${LOOPBACK}:1080`),
    makeUrl('http', LOOPBACK, 7891),
  );
  assert.equal(proxy.parseWindowsProxyServer(`socks=${LOOPBACK}:1080`), makeUrl('socks5', LOOPBACK, 1080));

  const regEnabled = [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    '    ProxyEnable    REG_DWORD    0x1',
    `    ProxyServer    REG_SZ    ${LOOPBACK}:7897`,
    '    ProxyOverride    REG_SZ    localhost;127.*;*.local;<local>',
  ].join('\r\n');
  const parsed = proxy.parseRegQueryOutput(regEnabled);
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.url, makeUrl('http', LOOPBACK, 7897));
  assert.equal(parsed.bypass, 'localhost,127.*,*.local');

  const regDisabled = [
    '    ProxyEnable    REG_DWORD    0x0',
    `    ProxyServer    REG_SZ    ${LOOPBACK}:7897`,
  ].join('\r\n');
  const disabled = proxy.parseRegQueryOutput(regDisabled);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.url, '');
});

test('toChromiumProxyConfig maps modes, socks5h, auth, and bypass rules', () => {
  const sys = proxy.toChromiumProxyConfig({mode: 'system'});
  assert.deepEqual(sys.proxyConfig, {mode: 'system'});
  assert.equal(sys.auth, null);
  assert.deepEqual(sys.switches, []);

  const direct = proxy.toChromiumProxyConfig({mode: 'direct'});
  assert.deepEqual(direct.proxyConfig, {mode: 'direct'});
  assert.deepEqual(direct.switches, [['no-proxy-server']]);

  const socks = proxy.toChromiumProxyConfig({
    mode: 'custom',
    scheme: 'socks5h',
    host: LOOPBACK,
    port: '1080',
    username: 'bob',
    password: 'pw1',
    bypass: '*.internal',
  });
  assert.equal(socks.proxyConfig.mode, 'fixed_servers');
  assert.equal(socks.proxyConfig.proxyRules, makeUrl('socks5', LOOPBACK, 1080));
  assert.ok(socks.proxyConfig.proxyBypassRules.includes('*.internal'));
  assert.ok(socks.proxyConfig.proxyBypassRules.includes('localhost'));
  assert.ok(socks.proxyConfig.proxyBypassRules.includes('<local>'));
  assert.equal(socks.auth, null);

  const httpAuth = proxy.toChromiumProxyConfig({
    mode: 'custom',
    scheme: 'http',
    host: LOOPBACK,
    port: '7890',
    username: 'bob',
    password: 'pw1',
    bypass: '',
  });
  assert.deepEqual(httpAuth.auth, {username: 'bob', password: 'pw1'});
});

test('toConnectorProxyConfig resolves custom, direct, and active Windows system proxy', () => {
  assert.deepEqual(
    proxy.toConnectorProxyConfig({mode: 'direct'}, {enabled: true, url: makeUrl('http', LOOPBACK, 7890)}),
    {mode: 'direct', url: '', bypass: ''},
  );

  const custom = proxy.toConnectorProxyConfig({
    mode: 'custom',
    scheme: 'socks5h',
    host: LOOPBACK,
    port: '1080',
    username: 'a',
    password: 'b@c',
    bypass: '*.corp',
  });
  assert.equal(custom.mode, 'custom');
  assert.equal(custom.url, `socks5h://a:b%40c@${LOOPBACK}:1080`);
  assert.ok(custom.bypass.includes('localhost'));
  assert.ok(custom.bypass.includes('*.corp'));

  const sysActive = proxy.toConnectorProxyConfig(
    {mode: 'system'},
    {enabled: true, url: makeUrl('http', LOOPBACK, 7890), bypass: '*.lan'},
  );
  assert.equal(sysActive.mode, 'custom');
  assert.equal(sysActive.url, makeUrl('http', LOOPBACK, 7890));
  assert.ok(sysActive.bypass.includes('*.lan'));

  const sysOff = proxy.toConnectorProxyConfig({mode: 'system'}, {enabled: false, url: ''});
  assert.deepEqual(sysOff, {mode: 'system', url: '', bypass: ''});
});

test('snapshotProxyEnv and applyProxyEnv update and restore environment variables', () => {
  const env = {HTTP_PROXY: makeUrl('http', 'orig.local', 8080), OTHER: 'keep'};
  const orig = proxy.snapshotProxyEnv(env);
  const socksUrl = makeUrl('socks5', LOOPBACK, 1080);

  proxy.applyProxyEnv(env, {mode: 'custom', url: socksUrl, bypass: '*.lan'}, orig);
  assert.equal(env.HTTP_PROXY, socksUrl);
  assert.equal(env.HTTPS_PROXY, socksUrl);
  assert.equal(env.ALL_PROXY, socksUrl);
  assert.equal(env.http_proxy, socksUrl);
  assert.ok(env.NO_PROXY.includes('.lan'));
  assert.equal(env.NO_PROXY.includes('*.lan'), false);
  assert.equal(env.OTHER, 'keep');

  proxy.applyProxyEnv(env, {mode: 'direct', url: '', bypass: ''}, orig);
  for (const k of proxy.PROXY_ENV_KEYS) {
    assert.equal(k in env, false);
  }
  assert.equal(env.OTHER, 'keep');

  proxy.applyProxyEnv(env, {mode: 'system', url: '', bypass: ''}, orig);
  assert.equal(env.HTTP_PROXY, makeUrl('http', 'orig.local', 8080));
  assert.equal('HTTPS_PROXY' in env, false);
  assert.equal(env.OTHER, 'keep');

  const connEnv = {HTTP_PROXY: socksUrl, OTHER: 'keep'};
  proxy.applyConnectorStartupEnv(connEnv, {mode: 'custom', url: socksUrl, bypass: '*.lan'}, orig);
  assert.equal(connEnv.HTTP_PROXY, makeUrl('http', 'orig.local', 8080));
  assert.equal('HTTPS_PROXY' in connEnv, false);
  assert.equal(connEnv.GEMINI_PROXY_MODE, 'custom');
  assert.equal(connEnv.GEMINI_PROXY_URL, socksUrl);
  assert.ok(connEnv.GEMINI_PROXY_BYPASS.includes('*.lan'));
});

test('applyChromiumSwitches and applySessionProxy delegate to Electron APIs', async () => {
  const added = [];
  const fakeApp = {
    commandLine: {
      hasSwitch: () => false,
      appendSwitch: (k, v) => added.push([k, v]),
    },
  };
  const cfg = {mode: 'custom', scheme: 'http', host: LOOPBACK, port: '7890', bypass: ''};
  proxy.applyChromiumSwitches(fakeApp, cfg);
  assert.equal(added[0][0], 'proxy-server');
  assert.equal(added[0][1], makeUrl('http', LOOPBACK, 7890));
  assert.equal(added[1][0], 'proxy-bypass-list');

  let received = null;
  const fakeSess = {
    async setProxy(p) { received = p; },
  };
  await proxy.applySessionProxy(fakeSess, cfg);
  assert.equal(received.mode, 'fixed_servers');
  assert.equal(received.proxyRules, makeUrl('http', LOOPBACK, 7890));
});

test('nativeProxyResolverFlags and syncNativeProxyResolver sync Windows registry flags', () => {
  assert.deepEqual(proxy.nativeProxyResolverFlags({mode: 'system'}), {enableProxyResolver: 1, directConnection: 0});
  assert.deepEqual(proxy.nativeProxyResolverFlags({mode: 'custom'}), {enableProxyResolver: 1, directConnection: 0});
  assert.deepEqual(proxy.nativeProxyResolverFlags({mode: 'direct'}), {enableProxyResolver: 0, directConnection: 1});

  const nonWin = proxy.syncNativeProxyResolver({mode: 'system'}, {platform: 'linux'});
  assert.equal(nonWin.ok, true);
  assert.equal(nonWin.skipped, true);

  const calls = [];
  const winSys = proxy.syncNativeProxyResolver(
    {mode: 'system'},
    {
      platform: 'win32',
      execFileSync: (bin, args) => { calls.push([bin, args]); },
    },
  );
  assert.equal(winSys.ok, true);
  assert.equal(winSys.skipped, false);
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], 'reg.exe');
  assert.deepEqual(calls[0][1], ['add', proxy.NATIVE_PREFS_REG_KEY, '/v', 'EnableProxyResolver', '/t', 'REG_DWORD', '/d', '1', '/f']);
  assert.deepEqual(calls[1][1], ['add', proxy.NATIVE_PREFS_REG_KEY, '/v', 'DirectConnection', '/t', 'REG_DWORD', '/d', '0', '/f']);

  const failed = proxy.syncNativeProxyResolver(
    {mode: 'direct'},
    {
      platform: 'win32',
      execFileSync: () => { throw new Error('access denied'); },
    },
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.enableProxyResolver, 0);
  assert.equal(failed.directConnection, 1);
});
