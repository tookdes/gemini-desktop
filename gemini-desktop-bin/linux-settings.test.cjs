// SPDX-License-Identifier: MIT
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const rules = require('./linux-patches.json');
const {createUserscriptsManager} = require('./linux-userscripts.cjs');

function tempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-settings-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}

for (const native of [true, false]) {
  test(`Linux ${native ? 'native' : 'fallback'} settings: environment overrides stay out of disk and connector IPC`, async t => {
    const root = tempDir(t);
    const env = {
      XDG_CONFIG_HOME: root, GEMINI_DISABLE_SANDBOX: '1', GEMINI_UNRESTRICTED_FILES: '1',
      GEMINI_ENABLE_BROWSER_TOOLS: '1', GEMINI_ENABLE_BROWSER_SCRIPT_TOOLS: '1', GEMINI_ENABLE_FILE_BACKUPS: '1',
    };
    const app = {on() {}, setDesktopName() {}, commandLine: {getSwitchValue: () => '', appendSwitch() {}}};
    const mod = {};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'linux.cjs'), 'utf8'), {
      module: mod, process: {env, pid: process.pid}, console,
      require: id => id === 'electron' ? {app} : require(id),
    });

    // Execute the actual production patch replacements, including both IPC routes.
    const handlers = {};
    const messages = [];
    const modules = {
      './linux.cjs': mod.exports,
      './linux-auth.cjs': {isNativeSignInEnabled: () => native, initConnectorBridge() {}, connectorAuthFields: () => ({})},
      './linux-userscripts.cjs': {registerSettingsIpc() {}},
    };
    const context = {
      require: id => modules[id], $K: {handleIpc(key, fn) { handlers[key] = fn; }}, $HANDLER() {},
      B: () => true, G: {}, UC() {}, df: {}, Qa() {}, zC() {}, YC() {}, Qi: '', jy() {},
      XC(msg) { messages.push({...msg}); return {ok: true}; },
    };
    for (const id of ['linux-connector-auth-init', 'linux-settings-authorize-tasks-ipc']) {
      vm.runInNewContext(rules.find(rule => rule.id === id).fix, context);
    }

    const result = await handlers['settings:set-sandbox-policy']({}, {useAntigravityMcp: false});
    assert.equal(result.ok, true);
    assert.equal(result.fileBackups, true);
    assert.equal(result.commandSandbox, false);
    assert.deepEqual(messages, [{
      cmd: 'SET_SANDBOX_POLICY', command_sandbox: true, restrict_file_tools: true,
      browser_tools: false, browser_script_tools: false, use_antigravity_mcp: false, file_backups: false,
    }]);
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'gemini-desktop', 'sandbox.json'), 'utf8'));
    assert.deepEqual(saved, {
      commandSandbox: true, restrictFileTools: true, browserTools: false,
      browserScriptTools: false, useAntigravityMcp: false, fileBackups: false,
    });
  });
}

test('Scripts banner distinguishes session safe mode from CLI flags and environment overrides', async t => {
  const root = tempDir(t);
  const script = fs.readFileSync(path.join(__dirname, 'linux-settings-userscripts.js'), 'utf8');
  async function banner(locale, argv = [], env = {}) {
    const manager = createUserscriptsManager({
      configDir: root, builtinDir: root, argv, env, electron: {app: {getLocale: () => locale}},
    });
    manager.setSessionSafeMode(true);
    const elements = {
      'linux-userscripts-styles': {}, 'btn-tab-userscripts': {}, 'pane-userscripts': {},
      'userscripts-viewer-modal': {}, 'userscripts-guard-banner': {style: {}}, 'text-userscripts-guard': {},
    };
    vm.runInNewContext(script, {
      document: {getElementById: id => elements[id], querySelector: () => ({})},
      window: {settingsApi: {getUserscripts: manager.getState}},
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(elements['userscripts-guard-banner'].style.display, 'flex');
    return elements['text-userscripts-guard'].textContent;
  }
  assert.match(await banner('en'), /this session only/);
  assert.match(await banner('zh-CN'), /本次会话/);
  assert.match(await banner('zh-TW'), /本次工作階段/);
  assert.match(await banner('en', ['--disable-userscripts']), /--disable-userscripts/);
  assert.match(await banner('en', [], {GEMINI_DISABLE_USERSCRIPTS: '1'}), /GEMINI_DISABLE_USERSCRIPTS/);
});
