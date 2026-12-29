// SPDX-License-Identifier: MIT
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const userscripts = require('./linux-userscripts.cjs');

function makeTempEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-userscripts-test-'));
  const builtinDir = path.join(root, 'empty-builtins');
  fs.mkdirSync(builtinDir, {recursive: true});
  t.after(() => {
    fs.rmSync(root, {recursive: true, force: true});
  });
  return {root, builtinDir, env: {XDG_CONFIG_HOME: root, LANG: 'en_US.UTF-8'}};
}

function makeVmWebContents(url) {
  const emitter = new EventEmitter();
  const silentConsole = {log() {}, warn() {}, error() {}};
  const windowObj = {
    setTimeout,
    clearTimeout,
    console: silentConsole,
    Promise,
  };
  windowObj.window = windowObj;
  windowObj.globalThis = windowObj;
  const ctx = vm.createContext(windowObj);

  emitter.getURL = () => url;
  emitter.isDestroyed = () => emitter._destroyed === true;
  emitter.executeJavaScript = async code => {
    const res = vm.runInContext(code, ctx);
    return await res;
  };
  emitter._ctx = ctx;
  emitter._window = windowObj;
  return emitter;
}

test('isAllowedTargetUrl strictly allows only https://gemini.google.com', () => {
  assert.equal(userscripts.isAllowedTargetUrl('https://gemini.google.com/app'), true);
  assert.equal(userscripts.isAllowedTargetUrl('https://gemini.google.com/u/1/mini'), true);

  assert.equal(userscripts.isAllowedTargetUrl('http://gemini.google.com/app'), false);
  assert.equal(userscripts.isAllowedTargetUrl('https://accounts.google.com/'), false);
  assert.equal(userscripts.isAllowedTargetUrl('https://gemini.google.com.evil.com/app'), false);
  assert.equal(userscripts.isAllowedTargetUrl('file:///etc/passwd'), false);
  assert.equal(userscripts.isAllowedTargetUrl('about:blank'), false);
  assert.equal(userscripts.isAllowedTargetUrl(''), false);
  assert.equal(userscripts.isAllowedTargetUrl('not-a-url'), false);
  assert.equal(userscripts.isAllowedTargetUrl(null), false);
});

test('detectSurface identifies main vs minichat paths', () => {
  assert.equal(userscripts.detectSurface('https://gemini.google.com/app'), 'main');
  assert.equal(userscripts.detectSurface('https://gemini.google.com/u/0/app'), 'main');
  assert.equal(userscripts.detectSurface('https://gemini.google.com/gem/123'), 'main');

  assert.equal(userscripts.detectSurface('https://gemini.google.com/mini'), 'minichat');
  assert.equal(userscripts.detectSurface('https://gemini.google.com/u/2/mini'), 'minichat');
  assert.equal(userscripts.detectSurface('https://gemini.google.com/mini/'), 'minichat');
});

test('parseScriptMetadata parses headers and falls back safely', () => {
  const full = [
    '// @name Auto Confirm',
    '// @description Automatically confirms safe prompts',
    '// @target minichat',
    'console.log(1);',
  ].join('\n');
  assert.deepEqual(userscripts.parseScriptMetadata(full, 'auto.js'), {
    name: 'Auto Confirm',
    description: 'Automatically confirms safe prompts',
    target: 'minichat',
  });

  const invalidTarget = '// @target sidebar\n// @name Bad Target\n';
  assert.deepEqual(userscripts.parseScriptMetadata(invalidTarget, 'bad.js'), {
    name: 'Bad Target',
    description: '',
    target: 'all',
  });

  assert.deepEqual(userscripts.parseScriptMetadata('console.log(1);', 'plain.js'), {
    name: 'plain.js',
    description: '',
    target: 'all',
  });
});

test('listScripts filters, ignores hidden/dirs/oversized files, and sorts deterministically', t => {
  const {env, builtinDir} = makeTempEnv(t);
  const mgr = userscripts._createManagerForTests({env, builtinDir});
  const dir = mgr.userscriptsDir();
  fs.mkdirSync(dir, {recursive: true});

  fs.writeFileSync(path.join(dir, 'z-last.js'), '// @name Zebra\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'a-first.js'), '// @name Alpha\n', 'utf8');
  fs.writeFileSync(path.join(dir, '.hidden.js'), 'console.log(1);\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'not js\n', 'utf8');
  fs.mkdirSync(path.join(dir, 'nested.js'));
  fs.writeFileSync(path.join(dir, 'nested.js', 'inner.js'), 'console.log(1);\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'huge.js'), Buffer.alloc(mgr.MAX_SCRIPT_BYTES + 1, 0x20));

  const scripts = mgr.listScripts();
  assert.deepEqual(scripts.map(s => s.filename), ['a-first.js', 'z-last.js']);
  assert.equal(scripts[0].name, 'Alpha');
  assert.equal(scripts[1].name, 'Zebra');
});

test('config persistence and GEMINI_ENABLE_USERSCRIPTS override', t => {
  const {root} = makeTempEnv(t);
  const env = {XDG_CONFIG_HOME: root};
  const mgr = userscripts._createManagerForTests({env});

  assert.equal(mgr.getConfig().enabled, false);
  assert.equal(mgr.getConfig().envForced, false);

  env.GEMINI_ENABLE_USERSCRIPTS = '1';
  const forcedCfg = mgr.getConfig();
  assert.equal(forcedCfg.enabled, true);
  assert.equal(forcedCfg.savedEnabled, false);
  assert.equal(forcedCfg.envForced, true);

  delete env.GEMINI_ENABLE_USERSCRIPTS;
  mgr.applyConfigPatch({enabled: true, toggleScript: {filename: 'foo.js', enabled: false}});
  const saved = mgr.loadRawConfig();
  assert.equal(saved.enabled, true);
  assert.deepEqual(saved.disabledScripts, ['foo.js']);
});

test('VM execution isolates scopes, supports trailing comments, cleanups, runtime and syntax errors', async t => {
  const {env, builtinDir} = makeTempEnv(t);
  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir,
    console: {log() {}, warn() {}, error() {}},
  });
  const dir = mgr.userscriptsDir();
  fs.mkdirSync(dir, {recursive: true});

  // Same top-level const + await + trailing comment without newline + both cleanup hooks
  fs.writeFileSync(
    path.join(dir, '01-first.js'),
    [
      'const sharedName = await Promise.resolve(geminiUserscript.surface);',
      'window.__calls = window.__calls || [];',
      'window.__calls.push("first:" + sharedName + ":" + geminiUserscript.filename);',
      'geminiUserscript.onCleanup(() => window.__calls.push("cleanup-hook-1"));',
      'return () => window.__calls.push("cleanup-return-1");',
      '// trailing comment without newline',
    ].join('\n'),
    'utf8'
  );

  // Second script uses identical top-level const name
  fs.writeFileSync(
    path.join(dir, '02-second.js'),
    'const sharedName = "ok";\nwindow.__calls.push("second:" + sharedName);',
    'utf8'
  );

  // Syntax error script
  fs.writeFileSync(
    path.join(dir, '03-syntax-err.js'),
    'const broken = (;',
    'utf8'
  );

  // Runtime error script that also registers partial cleanup
  fs.writeFileSync(
    path.join(dir, '04-runtime-err.js'),
    [
      'geminiUserscript.onCleanup(() => window.__calls.push("partial-cleanup"));',
      'throw new Error("boom");',
    ].join('\n'),
    'utf8'
  );

  // Script after errors still executes
  fs.writeFileSync(
    path.join(dir, '05-after.js'),
    'window.__calls.push("after-ok");',
    'utf8'
  );

  mgr.saveConfig({enabled: true, disabledScripts: []});

  const wc = makeVmWebContents('https://gemini.google.com/app');
  const res1 = await mgr.injectIntoWebContents(wc);
  assert.equal(res1.ok, true);
  assert.deepEqual([...wc._window.__calls], [
    'first:main:01-first.js',
    'second:ok',
    'partial-cleanup',
    'after-ok',
  ]);

  const status = wc._window.__geminiUserscripts.status();
  assert.equal(status['01-first.js'].status, 'active');
  assert.equal(status['02-second.js'].status, 'active');
  assert.equal(status['04-runtime-err.js'].status, 'error');
  assert.equal(status['04-runtime-err.js'].error, 'boom');
  assert.equal(status['05-after.js'].status, 'active');

  const listed = mgr.listScripts();
  const syntaxItem = listed.find(s => s.filename === '03-syntax-err.js');
  const runtimeItem = listed.find(s => s.filename === '04-runtime-err.js');
  const okItem = listed.find(s => s.filename === '05-after.js');
  assert.ok(syntaxItem.lastError);
  assert.equal(runtimeItem.lastError, 'boom');
  assert.equal(okItem.lastError, null);

  // Re-injection runs cleanups in reverse order (return fn then onCleanup) before re-running
  wc._window.__calls.length = 0;
  await mgr.injectIntoWebContents(wc, {forceReload: true});
  assert.deepEqual([...wc._window.__calls].slice(0, 2), ['cleanup-return-1', 'cleanup-hook-1']);

  // Disabling calls cleanupAll
  wc._window.__calls.length = 0;
  mgr.saveConfig({enabled: false, disabledScripts: []});
  await mgr.injectIntoWebContents(wc, {forceReload: true, cleanupWhenDisabled: true});
  assert.deepEqual([...wc._window.__calls], ['cleanup-return-1', 'cleanup-hook-1']);
});

test('Electron lifecycle and Settings IPC handlers enforce auth, target filter, and reload', async t => {
  const {env, builtinDir} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';

  const openedDirs = [];
  const mockElectron = {
    app: appEmitter,
    shell: {
      async openPath(dir) {
        openedDirs.push(dir);
        return '';
      },
    },
  };

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir,
    electron: mockElectron,
    console: {log() {}, warn() {}, error() {}},
  });

  const dir = mgr.userscriptsDir();
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'main-only.js'), '// @target main\nwindow.__hit = (window.__hit || 0) + 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'mini-only.js'), '// @target minichat\nwindow.__miniHit = (window.__miniHit || 0) + 1;\n', 'utf8');

  mgr.init(mockElectron);
  t.after(() => mgr.stopWatcher());

  const wcMain = makeVmWebContents('https://gemini.google.com/app');
  const wcMini = makeVmWebContents('https://gemini.google.com/u/0/mini');
  const wcOther = makeVmWebContents('https://accounts.google.com/ServiceLogin');

  appEmitter.emit('web-contents-created', {}, wcMain);
  appEmitter.emit('web-contents-created', {}, wcMini);
  appEmitter.emit('web-contents-created', {}, wcOther);

  const handlers = new Map();
  const ipcHelper = {
    handleIpc(channel, fn) {
      handlers.set(channel, fn);
    },
  };
  mgr.registerSettingsIpc(ipcHelper, ev => ev && ev.authorized === true);

  // Unauthorized rejected
  const unauthRes = await handlers.get('settings:get-userscripts')({authorized: false});
  assert.equal(unauthRes.ok, false);

  // Initial state disabled -> dom-ready does nothing
  wcMain.emit('dom-ready');
  wcMini.emit('dom-ready');
  wcOther.emit('dom-ready');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(wcMain._window.__hit, undefined);
  assert.equal(wcMini._window.__miniHit, undefined);
  assert.equal(wcOther._window.__hit, undefined);

  // Enable via IPC -> reloads allowed views respecting @target
  const enabledState = await handlers.get('settings:set-userscripts-config')({authorized: true}, {enabled: true});
  assert.equal(enabledState.enabled, true);
  assert.equal(enabledState.messages.section_title, '自定义脚本');
  assert.equal(wcMain._window.__hit, 1);
  assert.equal(wcMain._window.__miniHit, undefined);
  assert.equal(wcMini._window.__miniHit, 1);
  assert.equal(wcMini._window.__hit, undefined);
  assert.equal(wcOther._window.__hit, undefined);

  // Reload via IPC
  const reloadRes = await handlers.get('settings:reload-userscripts')({authorized: true});
  assert.equal(reloadRes.injectedViews, 2);
  assert.equal(wcMain._window.__hit, 2);
  assert.equal(wcMini._window.__miniHit, 2);

  // Toggle single script off
  const toggledOff = await handlers.get('settings:set-userscripts-config')(
    {authorized: true},
    {toggleScript: {filename: 'main-only.js', enabled: false}}
  );
  assert.equal(toggledOff.scripts.find(s => s.filename === 'main-only.js').enabled, false);
  assert.equal(wcMain._window.__hit, 2); // did not re-run main-only.js

  // Open folder
  const openRes = await handlers.get('settings:open-userscripts-folder')({authorized: true});
  assert.equal(openRes.ok, true);
  assert.deepEqual(openedDirs, [dir]);

  // Destroyed view cleanup
  wcMini._destroyed = true;
  wcMini.emit('destroyed');
  const reloadAfterDestroy = await handlers.get('settings:reload-userscripts')({authorized: true});
  assert.equal(reloadAfterDestroy.injectedViews, 1);
});

test('autoReload config default, live runtime status aggregation, read/open/delete IPCs', async t => {
  const {env, builtinDir} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'en_US';
  const openedPaths = [];
  const mockElectron = {
    app: appEmitter,
    shell: {
      async openPath(p) {
        openedPaths.push(p);
        return '';
      },
    },
  };

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir,
    electron: mockElectron,
    console: {log() {}, warn() {}, error() {}},
  });
  t.after(() => mgr.stopWatcher());

  assert.equal(mgr.getConfig().autoReload, true);

  const dir = mgr.userscriptsDir();
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(
    path.join(dir, 'ok-main.js'),
    '// @target main\nwindow.__cleanups = 0;\nreturn () => { window.__cleanups += 1; };\n',
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'idle-mini.js'), '// @target minichat\nwindow.__mini = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'broken.js'), 'throw new Error("live-fail");\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'huge.js'), Buffer.alloc(mgr.MAX_SCRIPT_BYTES + 1, 0x20));
  fs.writeFileSync(path.join(dir, '.secret.js'), 'console.log(1);\n', 'utf8');

  mgr.init(mockElectron);
  const wcMain = makeVmWebContents('https://gemini.google.com/app');
  appEmitter.emit('web-contents-created', {}, wcMain);

  const handlers = new Map();
  mgr.registerSettingsIpc({handleIpc(ch, fn) { handlers.set(ch, fn); }}, ev => ev?.authorized === true);

  // Enable and disable broken? Keep enabled so all statuses show up
  const state = await handlers.get('settings:set-userscripts-config')(
    {authorized: true},
    {enabled: true, autoReload: false}
  );
  assert.equal(state.autoReload, false);

  const byName = new Map(state.scripts.map(s => [s.filename, s]));
  assert.equal(byName.get('ok-main.js').runtimeStatus, 'active');
  assert.equal(byName.get('idle-mini.js').runtimeStatus, 'idle');
  assert.equal(byName.get('broken.js').runtimeStatus, 'error');
  assert.equal(byName.get('broken.js').lastError, 'live-fail');

  // Disable single script -> status becomes disabled
  const disabledState = await handlers.get('settings:set-userscripts-config')(
    {authorized: true},
    {toggleScript: {filename: 'idle-mini.js', enabled: false}}
  );
  assert.equal(disabledState.scripts.find(s => s.filename === 'idle-mini.js').runtimeStatus, 'disabled');

  // Read script IPC + security checks
  assert.equal((await handlers.get('settings:read-userscript')({authorized: false}, 'ok-main.js')).ok, false);
  assert.equal((await handlers.get('settings:read-userscript')({authorized: true}, '../escape.js')).ok, false);
  assert.equal((await handlers.get('settings:read-userscript')({authorized: true}, '.secret.js')).ok, false);
  assert.equal((await handlers.get('settings:read-userscript')({authorized: true}, 'notes.txt')).ok, false);
  assert.equal((await handlers.get('settings:read-userscript')({authorized: true}, 'huge.js')).ok, false);

  const readOk = await handlers.get('settings:read-userscript')({authorized: true}, 'ok-main.js');
  assert.equal(readOk.ok, true);
  assert.match(readOk.content, /window\.__cleanups = 0/);

  // Open script file IPC + path traversal check
  assert.equal((await handlers.get('settings:open-userscript-file')({authorized: true}, '../ok-main.js')).ok, false);
  const openFileOk = await handlers.get('settings:open-userscript-file')({authorized: true}, 'ok-main.js');
  assert.equal(openFileOk.ok, true);
  assert.deepEqual(openedPaths, [path.join(dir, 'ok-main.js')]);

  // Delete script IPC -> removes file, cleans disabledScripts, and triggers cleanup on live view
  assert.equal((await handlers.get('settings:delete-userscript')({authorized: true}, '../ok-main.js')).ok, false);
  const afterDel = await handlers.get('settings:delete-userscript')({authorized: true}, 'ok-main.js');
  assert.equal(fs.existsSync(path.join(dir, 'ok-main.js')), false);
  assert.equal(afterDel.scripts.some(s => s.filename === 'ok-main.js'), false);
  assert.equal(wcMain._window.__cleanups, 1);

  const afterDelDisabled = await handlers.get('settings:delete-userscript')({authorized: true}, 'idle-mini.js');
  assert.equal(afterDelDisabled.disabledScripts.includes('idle-mini.js'), false);
});

test('fs.watch auto-reload reloads modified scripts and stops when disabled', async t => {
  const {env, builtinDir} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  const mockElectron = {app: appEmitter, shell: {async openPath() { return ''; }}};

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir,
    electron: mockElectron,
    console: {log() {}, warn() {}, error() {}},
  });
  t.after(() => mgr.stopWatcher());

  const dir = mgr.userscriptsDir();
  fs.mkdirSync(dir, {recursive: true});
  const scriptPath = path.join(dir, 'live.js');
  fs.writeFileSync(scriptPath, 'window.__ver = 1;\n', 'utf8');

  mgr.saveConfig({enabled: true, autoReload: true, disabledScripts: []});
  mgr.init(mockElectron);

  const wc = makeVmWebContents('https://gemini.google.com/app');
  appEmitter.emit('web-contents-created', {}, wc);
  wc.emit('dom-ready');
  await new Promise(r => setTimeout(r, 30));
  assert.equal(wc._window.__ver, 1);

  // Modify script on disk -> watcher debounces 300ms and reloads automatically
  fs.writeFileSync(scriptPath, 'window.__ver = 2;\n', 'utf8');
  const deadline = Date.now() + 2500;
  while (wc._window.__ver !== 2 && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 50));
  }
  assert.equal(wc._window.__ver, 2);

  // Turning off autoReload closes watcher
  mgr.applyConfigPatch({autoReload: false});
  assert.equal(mgr.syncWatcher(), false);
  fs.writeFileSync(scriptPath, 'window.__ver = 3;\n', 'utf8');
  await new Promise(r => setTimeout(r, 450));
  assert.equal(wc._window.__ver, 2);
});

test('built-in scripts discovery, isolation from same-named user scripts, and read/protect IPCs', async t => {
  const {root, env} = makeTempEnv(t);
  const builtinDir = path.join(root, 'builtins');
  fs.mkdirSync(builtinDir, {recursive: true});
  fs.writeFileSync(
    path.join(builtinDir, 'wide-chat.js'),
    '// @name Built-in Wide\nwindow.__builtinRan = (window.__builtinRan || 0) + 1;\n',
    'utf8'
  );

  const appEmitter = new EventEmitter();
  const mockElectron = {app: appEmitter, shell: {async openPath() { return ''; }}};
  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir,
    electron: mockElectron,
    console: {log() {}, warn() {}, error() {}},
  });
  t.after(() => mgr.stopWatcher());

  const userDir = mgr.userscriptsDir();
  fs.mkdirSync(userDir, {recursive: true});
  fs.writeFileSync(
    path.join(userDir, 'wide-chat.js'),
    '// @name User Wide\nwindow.__userRan = (window.__userRan || 0) + 1;\n',
    'utf8'
  );

  mgr.init(mockElectron);
  const wc = makeVmWebContents('https://gemini.google.com/app');
  appEmitter.emit('web-contents-created', {}, wc);

  const handlers = new Map();
  mgr.registerSettingsIpc({handleIpc(ch, fn) { handlers.set(ch, fn); }}, () => true);

  // Built-in is disabled by default even when master toggle turns on
  let state = await handlers.get('settings:set-userscripts-config')({}, {enabled: true, autoReload: false});
  const builtinItem = state.scripts.find(s => s.id === 'builtin:wide-chat.js');
  const userItem = state.scripts.find(s => s.id === 'wide-chat.js');
  assert.equal(builtinItem.builtin, true);
  assert.equal(builtinItem.enabled, false);
  assert.equal(builtinItem.runtimeStatus, 'disabled');
  assert.equal(userItem.builtin, false);
  assert.equal(userItem.enabled, true);
  assert.equal(userItem.runtimeStatus, 'active');
  assert.equal(wc._window.__builtinRan, undefined);
  assert.equal(wc._window.__userRan, 1);

  // Enable built-in -> both run cleanly without ID collision
  state = await handlers.get('settings:set-userscripts-config')(
    {},
    {toggleScript: {id: 'builtin:wide-chat.js', filename: 'wide-chat.js', enabled: true}}
  );
  assert.equal(state.scripts.find(s => s.id === 'builtin:wide-chat.js').runtimeStatus, 'active');
  assert.equal(wc._window.__builtinRan, 1);
  assert.equal(wc._window.__userRan, 2);

  // Built-in allows read, rejects open/delete
  const readBuiltin = await handlers.get('settings:read-userscript')({}, 'builtin:wide-chat.js');
  assert.equal(readBuiltin.ok, true);
  assert.equal(readBuiltin.builtin, true);
  assert.match(readBuiltin.content, /__builtinRan/);

  const openBuiltin = await handlers.get('settings:open-userscript-file')({}, 'builtin:wide-chat.js');
  assert.equal(openBuiltin.ok, false);
  const delBuiltin = await handlers.get('settings:delete-userscript')({}, 'builtin:wide-chat.js');
  assert.equal(delBuiltin.ok, false);
  assert.equal(fs.existsSync(path.join(builtinDir, 'wide-chat.js')), true);
});

test('script i18n headers and runtime geminiUserscript.locale / t() helper', async t => {
  const {env, builtinDir} = makeTempEnv(t);
  const src = [
    '// @name Default Name',
    '// @name:zh-CN 中文名称',
    '// @name:zh-TW 繁體名稱',
    '// @description Default Desc',
    '// @description:zh-CN 中文说明',
    'window.__i18nResult = {',
    '  locale: geminiUserscript.locale,',
    '  label: geminiUserscript.t({"zh_CN": "确定", "zh-TW": "確定", "en": "OK"}, "Fallback"),',
    '  fallback: geminiUserscript.t({"ja": "はい"}, "DefaultLabel"),',
    '};',
  ].join('\n');

  assert.equal(userscripts.parseScriptMetadata(src, 'x.js', 'zh_CN').name, '中文名称');
  assert.equal(userscripts.parseScriptMetadata(src, 'x.js', 'zh_CN').description, '中文说明');
  assert.equal(userscripts.parseScriptMetadata(src, 'x.js', 'zh_TW').name, '繁體名稱');
  assert.equal(userscripts.parseScriptMetadata(src, 'x.js', 'zh_TW').description, 'Default Desc');
  assert.equal(userscripts.parseScriptMetadata(src, 'x.js', 'en').name, 'Default Name');

  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh-CN';
  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir,
    electron: {app: appEmitter, shell: {async openPath() { return ''; }}},
    console: {log() {}, warn() {}, error() {}},
  });
  const dir = mgr.userscriptsDir();
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'i18n.js'), src, 'utf8');
  mgr.saveConfig({enabled: true, autoReload: false, disabledScripts: []});

  const wc = makeVmWebContents('https://gemini.google.com/app');
  await mgr.injectIntoWebContents(wc);
  assert.deepEqual(
    {...wc._window.__i18nResult},
    {locale: 'zh_CN', label: '确定', fallback: 'DefaultLabel'}
  );
});

test('showDevToolsMenu default false, change listener, and GEMINI_SHOW_DEVTOOLS env override', t => {
  const {root, builtinDir} = makeTempEnv(t);
  const env = {XDG_CONFIG_HOME: root};
  const mgr = userscripts._createManagerForTests({env, builtinDir});

  assert.equal(mgr.isDevToolsMenuEnabled(), false);

  const observed = [];
  const off = mgr.onDevToolsMenuChanged(val => observed.push(val));

  mgr.applyConfigPatch({showDevToolsMenu: true});
  assert.equal(mgr.isDevToolsMenuEnabled(), true);
  assert.deepEqual(observed, [true]);

  mgr.applyConfigPatch({showDevToolsMenu: false});
  assert.equal(mgr.isDevToolsMenuEnabled(), false);
  assert.deepEqual(observed, [true, false]);
  off();

  env.GEMINI_SHOW_DEVTOOLS = '1';
  assert.equal(mgr.isDevToolsMenuEnabled(), true);
  assert.equal(mgr.getConfig().devToolsEnvForced, true);
});

test('configureCdp handles CLI switch, setting-based random port 0, DevToolsActivePort, and restartRequired', async t => {
  // 1. CLI override mode
  {
    const {root, builtinDir, env} = makeTempEnv(t);
    const mockApp = {
      getPath: () => root,
      commandLine: {
        hasSwitch: name => name === 'remote-debugging-port',
        getSwitchValue: name => (name === 'remote-debugging-port' ? '9224' : ''),
        appendSwitch() { throw new Error('should not append when CLI switch present'); },
      },
    };
    const mgr = userscripts._createManagerForTests({env, builtinDir, userDataDir: root, electron: {app: mockApp}});
    const info = mgr.configureCdp();
    assert.equal(info.active, true);
    assert.equal(info.source, 'cli');
    assert.equal(info.port, 9224);
    assert.equal(info.url, 'http://127.0.0.1:9224');
    assert.equal(info.restartRequired, false);
  }

  // 2. Setting-based random port + stale DevToolsActivePort removal + fresh file parsing
  {
    const {root, builtinDir, env} = makeTempEnv(t);
    const activePortFile = path.join(root, 'DevToolsActivePort');
    fs.writeFileSync(activePortFile, '12345\n/devtools/browser/stale\n', 'utf8');

    const appended = [];
    let resolveReady;
    const readyPromise = new Promise(r => { resolveReady = r; });
    const mockApp = {
      getPath: () => root,
      whenReady: () => readyPromise,
      commandLine: {
        hasSwitch: () => false,
        getSwitchValue: () => '',
        appendSwitch(k, v) { appended.push([k, v]); },
      },
    };

    const mgr = userscripts._createManagerForTests({env, builtinDir, userDataDir: root, electron: {app: mockApp}});
    mgr.applyConfigPatch({cdpEnabled: true});

    const initialInfo = mgr.configureCdp();
    assert.equal(fs.existsSync(activePortFile), false);
    assert.deepEqual(appended, [
      ['remote-debugging-port', '0'],
      ['remote-debugging-address', '127.0.0.1'],
    ]);
    assert.equal(initialInfo.active, true);
    assert.equal(initialInfo.source, 'setting');
    assert.equal(initialInfo.port, 0);
    assert.equal(initialInfo.restartRequired, false);

    // Simulate Chromium writing fresh DevToolsActivePort after app ready
    fs.writeFileSync(activePortFile, '41987\n/devtools/browser/abc-123\n', 'utf8');
    resolveReady();
    await new Promise(r => setTimeout(r, 30));

    const updated = mgr.getCdpInfo();
    assert.equal(updated.port, 41987);
    assert.equal(updated.url, 'http://127.0.0.1:41987');
    assert.equal(updated.wsUrl, 'ws://127.0.0.1:41987/devtools/browser/abc-123');
    assert.equal(updated.restartRequired, false);

    // Toggling off flags restartRequired = true
    mgr.applyConfigPatch({cdpEnabled: false});
    assert.equal(mgr.getCdpInfo().restartRequired, true);
  }

  // 3. Starting disabled then enabling flags restartRequired = true + i18n keys
  {
    const {root, builtinDir, env} = makeTempEnv(t);
    let locale = 'en';
    const mockApp = {
      getLocale: () => locale,
      getPath: () => root,
      commandLine: {
        hasSwitch: () => false,
        getSwitchValue: () => '',
        appendSwitch() { throw new Error('should not append when cdpEnabled is false'); },
      },
    };
    const mgr = userscripts._createManagerForTests({env, builtinDir, userDataDir: root, electron: {app: mockApp}});
    const offInfo = mgr.configureCdp();
    assert.equal(offInfo.active, false);
    assert.equal(offInfo.restartRequired, false);

    mgr.applyConfigPatch({cdpEnabled: true});
    const enabledInfo = mgr.getCdpInfo();
    assert.equal(enabledInfo.enabled, true);
    assert.equal(enabledInfo.active, false);
    assert.equal(enabledInfo.restartRequired, true);

    for (const loc of ['en', 'zh-CN', 'zh-TW']) {
      locale = loc;
      const m = mgr.getState().messages;
      assert.ok(m.cdp_restart_to_enable && m.cdp_restart_to_enable.length > 0);
      assert.ok(m.cdp_restart_to_disable && m.cdp_restart_to_disable.length > 0);
      assert.ok(m.cdp_cli_override && m.cdp_cli_override.length > 0);
    }
  }
});

test('built-in scripts run independently of custom enabled flag', async t => {
  const {root, env} = makeTempEnv(t);
  const builtinDir = path.join(root, 'builtins');
  fs.mkdirSync(builtinDir, {recursive: true});
  fs.writeFileSync(
    path.join(builtinDir, 'builtin-only.js'),
    'window.__builtinCleaned = 0; window.__builtinActive = true; return () => { window.__builtinActive = false; window.__builtinCleaned++; };\n',
    'utf8'
  );

  const appEmitter = new EventEmitter();
  const mockElectron = {app: appEmitter, shell: {async openPath() { return ''; }}};
  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir,
    electron: mockElectron,
    console: {log() {}, warn() {}, error() {}},
  });
  t.after(() => mgr.stopWatcher());

  const userDir = mgr.userscriptsDir();
  fs.mkdirSync(userDir, {recursive: true});
  fs.writeFileSync(
    path.join(userDir, 'custom.js'),
    'window.__customActive = true; return () => { window.__customActive = false; };\n',
    'utf8'
  );

  mgr.init(mockElectron);
  const wc = makeVmWebContents('https://gemini.google.com/app');
  appEmitter.emit('web-contents-created', {}, wc);

  const handlers = new Map();
  mgr.registerSettingsIpc({handleIpc(ch, fn) { handlers.set(ch, fn); }}, () => true);

  // Enable built-in while custom master toggle stays false
  let state = await handlers.get('settings:set-userscripts-config')(
    {},
    {toggleScript: {id: 'builtin:builtin-only.js', filename: 'builtin-only.js', enabled: true}}
  );
  assert.equal(state.enabled, false);
  assert.equal(wc._window.__builtinActive, true);
  assert.equal(wc._window.__customActive, undefined);
  assert.equal(state.scripts.find(s => s.id === 'builtin:builtin-only.js').runtimeStatus, 'active');
  assert.equal(state.scripts.find(s => s.id === 'custom.js').runtimeStatus, 'disabled');

  // Enable custom then disable custom -> built-in remains active
  await handlers.get('settings:set-userscripts-config')({}, {enabled: true, autoReload: false});
  assert.equal(wc._window.__builtinActive, true);
  assert.equal(wc._window.__customActive, true);

  state = await handlers.get('settings:set-userscripts-config')({}, {enabled: false});
  assert.equal(wc._window.__customActive, false);
  assert.equal(wc._window.__builtinActive, true);
  assert.equal(state.scripts.find(s => s.id === 'builtin:builtin-only.js').runtimeStatus, 'active');
  assert.equal(state.scripts.find(s => s.id === 'custom.js').runtimeStatus, 'disabled');
});

test('safe mode (env & CLI) pauses all built-in and custom scripts including env-forced custom scripts', async t => {
  // 1. Env safe mode overrides GEMINI_ENABLE_USERSCRIPTS and built-ins
  {
    const {root, env} = makeTempEnv(t);
    const builtinDir = path.join(root, 'builtins');
    fs.mkdirSync(builtinDir, {recursive: true});
    fs.writeFileSync(path.join(builtinDir, 'b.js'), 'window.__bRan = true;\n', 'utf8');

    env.GEMINI_ENABLE_USERSCRIPTS = '1';
    env.GEMINI_DISABLE_USERSCRIPTS = '1';
    const appEmitter = new EventEmitter();
    const mgr = userscripts._createManagerForTests({
      env,
      argv: ['node', 'app'],
      builtinDir,
      electron: {app: appEmitter},
      console: {log() {}, warn() {}, error() {}},
    });
    t.after(() => mgr.stopWatcher());

    const userDir = mgr.userscriptsDir();
    fs.mkdirSync(userDir, {recursive: true});
    fs.writeFileSync(path.join(userDir, 'u.js'), 'window.__uRan = true;\n', 'utf8');
    mgr.saveConfig({enabled: true, autoReload: true, enabledBuiltins: ['b.js']});
    mgr.init();

    assert.equal(mgr.isSafeMode(), true);
    assert.equal(mgr.syncWatcher(), false);

    const wc = makeVmWebContents('https://gemini.google.com/app');
    const res = await mgr.injectIntoWebContents(wc);
    assert.equal(res.injected, 0);
    assert.equal(wc._window.__bRan, undefined);
    assert.equal(wc._window.__uRan, undefined);

    const state = await mgr.getLiveState();
    assert.equal(state.safeMode.active, true);
    assert.equal(state.safeMode.source, 'env');
    assert.equal(state.scripts.find(s => s.id === 'builtin:b.js').runtimeStatus, 'paused');
    assert.equal(state.scripts.find(s => s.id === 'u.js').runtimeStatus, 'paused');
  }

  // 2. CLI --safe-mode & --disable-userscripts
  for (const flag of ['--safe-mode', '--disable-userscripts']) {
    const {builtinDir, env} = makeTempEnv(t);
    const mgr = userscripts._createManagerForTests({
      env,
      argv: ['electron', flag],
      builtinDir,
      electron: {app: {commandLine: {hasSwitch: () => false}}},
    });
    const info = mgr.getSafeModeInfo();
    assert.equal(info.active, true);
    assert.equal(info.source, 'cli');
    assert.equal(info.flag, flag);
  }
});

test('render-process-gone crash guard pauses scripts and supports resuming', async t => {
  const {env, builtinDir} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  let stateNotifications = 0;
  const mgr = userscripts._createManagerForTests({
    env,
    argv: ['node'],
    builtinDir,
    electron: {app: appEmitter, shell: {async openPath() { return ''; }}},
    console: {log() {}, warn() {}, error() {}},
  });
  t.after(() => mgr.stopWatcher());
  mgr.onStateChanged(() => { stateNotifications++; });

  const userDir = mgr.userscriptsDir();
  fs.mkdirSync(userDir, {recursive: true});
  fs.writeFileSync(path.join(userDir, 'crasher.js'), 'window.__runs = (window.__runs || 0) + 1;\n', 'utf8');
  mgr.saveConfig({enabled: true, autoReload: false});
  mgr.init();

  const wc1 = makeVmWebContents('https://gemini.google.com/app');
  appEmitter.emit('web-contents-created', {}, wc1);

  // clean-exit does not trip crash guard
  wc1.emit('render-process-gone', {}, {reason: 'clean-exit'});
  assert.equal(mgr.getState().crashGuard.paused, false);

  // Inject first, then emit non-clean crash
  wc1.emit('dom-ready');
  await new Promise(r => setTimeout(r, 30));
  assert.equal(wc1._window.__runs, 1);

  wc1.emit('render-process-gone', {}, {reason: 'crashed'});
  const guardedState = await mgr.getLiveState();
  assert.equal(guardedState.crashGuard.paused, true);
  assert.equal(guardedState.crashGuard.reason, 'crashed');
  assert.deepEqual(guardedState.crashGuard.scripts, ['crasher.js']);
  assert.equal(guardedState.scripts.find(s => s.id === 'crasher.js').runtimeStatus, 'paused');
  assert.ok(stateNotifications >= 1);

  // Subsequent dom-ready skips execution while paused
  const wc2 = makeVmWebContents('https://gemini.google.com/app');
  appEmitter.emit('web-contents-created', {}, wc2);
  wc2.emit('dom-ready');
  await new Promise(r => setTimeout(r, 30));
  assert.equal(wc2._window.__runs, undefined);

  // Resuming via IPC allows scripts again
  const handlers = new Map();
  mgr.registerSettingsIpc({handleIpc(ch, fn) { handlers.set(ch, fn); }}, () => true);
  const resumed = await handlers.get('settings:set-userscripts-config')({}, {resumeCrashGuard: true});
  assert.equal(resumed.crashGuard.paused, false);
  assert.equal(wc2._window.__runs, 1);
});

test('disableAllScripts turns off custom and built-in scripts, clears crashGuard, and notifies tray listeners', async t => {
  const {root, env} = makeTempEnv(t);
  const builtinDir = path.join(root, 'builtins');
  fs.mkdirSync(builtinDir, {recursive: true});
  fs.writeFileSync(path.join(builtinDir, 'b.js'), 'window.__b = true; return () => { window.__b = false; };\n', 'utf8');

  const appEmitter = new EventEmitter();
  const mgr = userscripts._createManagerForTests({
    env,
    argv: ['node'],
    builtinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  t.after(() => mgr.stopWatcher());

  const userDir = mgr.userscriptsDir();
  fs.mkdirSync(userDir, {recursive: true});
  fs.writeFileSync(path.join(userDir, 'u.js'), 'window.__u = true; return () => { window.__u = false; };\n', 'utf8');
  mgr.saveConfig({enabled: true, autoReload: false, enabledBuiltins: ['b.js']});
  mgr.init();

  let trayRefreshes = 0;
  mgr.onStateChanged(() => { trayRefreshes++; });

  const wc = makeVmWebContents('https://gemini.google.com/app');
  let reloads = 0;
  wc.reload = () => { reloads++; };
  appEmitter.emit('web-contents-created', {}, wc);
  wc.emit('dom-ready');
  await new Promise(r => setTimeout(r, 30));
  assert.equal(wc._window.__b, true);
  assert.equal(wc._window.__u, true);

  // Trip crash guard first, then emergency-disable everything
  wc.emit('render-process-gone', {}, {reason: 'oom'});
  assert.equal(mgr.getState().crashGuard.paused, true);
  assert.equal(mgr.hasAnyEnabledScripts(), true);

  const afterDisable = await mgr.disableAllScripts({reloadPages: true});
  assert.equal(afterDisable.enabled, false);
  assert.deepEqual(afterDisable.enabledBuiltins, []);
  assert.equal(afterDisable.hasAnyEnabledScripts, false);
  assert.equal(afterDisable.crashGuard.paused, false);
  assert.equal(wc._window.__b, false);
  assert.equal(wc._window.__u, false);
  assert.equal(reloads, 1);
  assert.ok(trayRefreshes >= 2);
});

test('bundled built-in scripts have valid metadata, i18n, and syntax', () => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const locales = ['en', 'zh_CN', 'zh_TW'];

  for (const locale of locales) {
    const mgr = userscripts._createManagerForTests({
      builtinDir: realBuiltinDir,
      electron: {app: {getLocale: () => locale}},
    });
    const builtins = mgr.listScripts().filter(s => s.builtin);
    const filenames = builtins.map(s => s.filename);
    assert.ok(filenames.includes('wide-chat.js'));
    assert.ok(filenames.includes('export-chat.js'));
    assert.ok(filenames.includes('auto-scroll-bottom.js'));
    assert.ok(filenames.includes('perf-long-chat.js'));
    assert.equal(builtins.find(s => s.filename === 'default-tasks-mode.js')?.target, 'all');
    assert.equal(builtins.find(s => s.filename === 'task-thinking-level.js')?.runAt, 'document-start');
    assert.equal(builtins.find(s => s.filename === 'batch-delete-chats.js')?.target, 'main');
    assert.equal(builtins.find(s => s.filename === 'focus-input-after-voice.js')?.target, 'all');
    assert.ok(filenames.includes('auto-allow-actions.js'));

    const messages = mgr.getState().messages;
    assert.ok(messages.btn_wrap_on && messages.btn_wrap_on.length > 0, `${locale} should define btn_wrap_on`);
    assert.ok(messages.btn_wrap_off && messages.btn_wrap_off.length > 0, `${locale} should define btn_wrap_off`);

    for (const s of builtins) {
      assert.ok(s.name && s.name !== s.filename, `${s.filename} (${locale}) should have localized @name`);
      assert.ok(s.description && s.description.length > 0, `${s.filename} (${locale}) should have @description`);
      assert.ok(['all', 'main', 'minichat'].includes(s.target), `${s.filename} has valid @target`);
      if (s.filename === 'export-chat.js') {
        assert.equal(s.target, 'main');
        assert.match(s.description, /top-right menu|右上角/);
      }
      if (s.filename === 'auto-allow-actions.js') {
        assert.equal(s.target, 'all');
        assert.match(s.description, /bottom-left toolbar|左下角/);
      }
      const source = fs.readFileSync(path.join(realBuiltinDir, s.filename), 'utf8');
      const wrapped = userscripts.buildScriptCode({...s, source}, 'main', locale);
      assert.doesNotThrow(() => new vm.Script(wrapped), `${s.filename} wrapped code should compile`);
    }
  }
});

test('task thinking levels: early, per model/variant, preserves native choices and restores fetch', async t => {
  const {env} = makeTempEnv(t);
  const mgr = userscripts._createManagerForTests({env, builtinDir: path.join(__dirname, '..', 'userscripts')});
  const wc = makeVmWebContents('https://gemini.google.com/u/1/app');
  mgr.attachWebContents(wc);
  const location = {href: wc.getURL()};
  const endpoint = '/u/1/_/BardChatUi/data/batchexecute?rpcids=ESY5D%2CotAQ7b&rt=c';
  const levels = [[1, '低'], [4, '中'], [2, '高']];
  const entry = (id, surface, options, variant = null, locked = null) => {
    const h = Array(17).fill(null);
    h[1] = id; h[3] = variant; h[14] = locked;
    if (surface === 1) { h[15] = 2; h[16] = '思考程度'; }
    return [h, options, 1, [surface]];
  };
  const single = levels.slice(0, 1);
  const untouched = [
    entry(1, 2, levels.slice(1)), entry(1, 2, single, 'different'),
    entry(1, 2, single, null, [1]), entry(3, 1, levels, null, [1]), entry(3, 2, single),
    entry(4, 1, levels), entry(4, 1, levels), entry(4, 2, single), entry(5, 2, null),
  ];
  const frames = entries => {
    const payload = Array(25).fill(null);
    payload[24] = ['policy', entries];
    return [['wrb.fr', 'otAQ7b', JSON.stringify(payload)]];
  };
  const catalog = frames([entry(1, 1, levels), entry(1, 2, single), entry(2, 1, levels, 'v'), entry(2, 2, null, 'v'), ...untouched]);
  const chunk = data => {
    const body = '\n' + JSON.stringify(data) + '\n';
    return String(body.length) + body;
  };
  const prefix = ")]}'\n\n";
  const first = prefix + chunk([['wrb.fr', 'ESY5D', '保留 😀']]);
  const last = chunk([['di', 13]]);
  const raw = first + chunk(catalog) + last;
  let original, args;
  const fetch = async (...request) => { args = request; return original; };
  Object.assign(wc._ctx, {fetch, location, URL, Headers, Response});
  assert.equal(mgr.getEarlyScriptsCode(wc, wc.getURL()), '');
  const toggle = enabled => mgr.applyConfigPatch({toggleScript: {id: 'builtin:task-thinking-level.js', enabled}});
  toggle(true);
  const start = wc.executeJavaScript(mgr.getEarlyScriptsCode(wc, wc.getURL()));
  const hook = wc._window.fetch;
  assert.notEqual(hook, fetch, 'installed synchronously');
  assert.equal((await start).ok, true);
  await mgr.injectIntoWebContents(wc, {pageLoad: true, forceReload: false});
  await mgr.reloadAll();
  assert.equal(wc._window.fetch, hook, 'no duplicate wrapper after DOM ready or unrelated toggles');
  const url = new URL(endpoint, location.href);
  const init = {method: 'POST', body: 'unchanged'};
  original = new Response(raw, {headers: {'content-length': '9999', 'content-encoding': 'gzip'}});
  Object.defineProperty(original, 'url', {value: url.href});
  const patched = await hook(url, init);
  assert.equal(args[0], url);
  assert.equal(args[1], init);
  assert.equal(patched.url, url.href);
  assert.equal(patched.headers.has('content-length'), false);
  assert.equal(patched.headers.has('content-encoding'), false);
  const text = await patched.text();
  const mid = text.slice(first.length, -last.length);
  const nl = mid.indexOf('\n');
  assert.equal(Number(mid.slice(0, nl)), mid.length - nl);
  const parsed = JSON.parse(mid.slice(nl));
  assert.equal(text, first + chunk(parsed) + last);
  const entries = JSON.parse(parsed[0][2])[24][1];
  assert.deepEqual(entries[1][1], levels);
  assert.deepEqual(entries[3][1], levels);
  assert.deepEqual(entries[1][0].slice(15), [2, '思考程度']);
  assert.equal(entries[1][2], 1);
  assert.deepEqual(entries.slice(4), untouched);
  original = new Response(prefix + JSON.stringify(catalog));
  const plain = await hook({url: endpoint});
  assert.deepEqual(JSON.parse(JSON.parse((await plain.text()).slice(prefix.length))[0][2])[24][1], entries);
  for (const [input, body] of [
    [endpoint, 'bad data'], [endpoint, raw + '13\nshort'], [endpoint, JSON.stringify(frames(untouched))],
    [endpoint.replace('otAQ7b', 'other'), raw], ['https://example.com' + endpoint, raw],
  ]) {
    original = new Response(body);
    assert.equal(await hook(input), original);
  }
  original = new Response(raw);
  const pending = hook(endpoint);
  toggle(false);
  wc._window.__geminiUserscripts.cleanupAll();
  assert.equal(await pending, original);
  assert.equal(await hook(endpoint), original, 'cached references also stop patching');
  assert.equal(wc._window.fetch, fetch);
  assert.equal(mgr.getEarlyScriptsCode(wc, wc.getURL()), '');
  toggle(true);
  await wc.executeJavaScript(mgr.getEarlyScriptsCode(wc, wc.getURL()));
  wc.emit('render-process-gone', {}, {reason: 'crashed'});
  assert.equal(mgr.getEarlyScriptsCode(wc, wc.getURL()), '');
});

function createMiniDomStub() {
  function splitSelectorList(sel) {
    return String(sel || '').split(',').map(s => s.trim()).filter(Boolean);
  }

  function matchSimple(el, part) {
    if (!el || el.nodeType !== 1) return false;
    let rest = part.trim();
    if (!rest) return false;

    const attrMatches = [];
    rest = rest.replace(/\[([A-Za-z0-9_-]+)(?:([\^*]?=)"([^"]*)"(?:\s+([iIsS]))?)?\]/g, (_m, k, op, v, flag) => {
      attrMatches.push([k.trim(), op || '', v, (flag || '').toLowerCase()]);
      return '';
    });

    const classMatches = [];
    rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_m, cls) => {
      classMatches.push(cls);
      return '';
    });

    const idMatch = /#([A-Za-z0-9_-]+)/.exec(rest);
    let targetId = null;
    if (idMatch) {
      targetId = idMatch[1];
      rest = rest.replace(idMatch[0], '');
    }

    const tag = rest.trim().toLowerCase();
    if (tag && tag !== '*' && el.tagName.toLowerCase() !== tag) return false;
    if (targetId && el.id !== targetId) return false;
    for (const cls of classMatches) {
      if (!el.classList.contains(cls)) return false;
    }
    for (const [k, op, v, flag] of attrMatches) {
      const actual = el.getAttribute(k);
      if (!op) {
        if (actual === null) return false;
      } else if (actual === null) {
        return false;
      } else {
        const left = flag === 'i' ? actual.toLowerCase() : actual;
        const right = flag === 'i' ? v.toLowerCase() : v;
        if (op === '^=') {
          if (!left.startsWith(right)) return false;
        } else if (op === '*=') {
          if (!left.includes(right)) return false;
        } else if (left !== right) {
          return false;
        }
      }
    }
    return true;
  }

  function splitDescendantTokens(selector) {
    const tokens = [];
    let cur = '';
    let bracketDepth = 0;
    const s = String(selector || '').trim();
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '[') bracketDepth++;
      else if (ch === ']' && bracketDepth > 0) bracketDepth--;
      if (bracketDepth === 0 && /\s/.test(ch)) {
        if (cur) {
          tokens.push(cur);
          cur = '';
        }
      } else {
        cur += ch;
      }
    }
    if (cur) tokens.push(cur);
    return tokens;
  }

  function matchSingleSelector(el, selector) {
    const tokens = splitDescendantTokens(selector);
    if (tokens.length === 0) return false;
    if (!matchSimple(el, tokens[tokens.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = tokens.length - 2; i >= 0; i--) {
      while (cur && !matchSimple(cur, tokens[i])) {
        cur = cur.parentElement;
      }
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  }

  function matchesAny(el, selector) {
    return splitSelectorList(selector).some(part => matchSingleSelector(el, part));
  }

  class MiniText {
    constructor(text) {
      this.nodeType = 3;
      this.nodeValue = String(text);
      this.parentNode = null;
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get textContent() {
      return this.nodeValue;
    }
    set textContent(v) {
      this.nodeValue = String(v);
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
  }

  class MiniElement {
    constructor(tagName) {
      this.nodeType = 1;
      this.tagName = String(tagName).toUpperCase();
      this.childNodes = [];
      this.parentNode = null;
      this.attrs = new Map();
      this.listeners = new Map();
      this.style = {};
      this._className = '';
      this._id = '';
      this.checked = false;
      this.disabled = false;
      this.type = '';
      this.value = '';
      this.title = '';
      this.href = '';
      this.download = '';
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get children() {
      return this.childNodes.filter(n => n.nodeType === 1);
    }
    get id() {
      return this._id;
    }
    set id(v) {
      this._id = String(v || '');
      this.attrs.set('id', this._id);
    }
    get className() {
      return this._className;
    }
    set className(v) {
      this._className = String(v || '');
      this.attrs.set('class', this._className);
    }
    get classList() {
      const self = this;
      const getSet = () => new Set(self._className.split(/\s+/).filter(Boolean));
      return {
        contains: cls => getSet().has(cls),
        add: (...clss) => {
          const s = getSet();
          for (const c of clss) s.add(c);
          self.className = [...s].join(' ');
        },
        remove: (...clss) => {
          const s = getSet();
          for (const c of clss) s.delete(c);
          self.className = [...s].join(' ');
        },
      };
    }
    get textContent() {
      return this.childNodes.map(n => n.textContent).join('');
    }
    set textContent(v) {
      this.childNodes = [];
      if (v !== null && v !== undefined && v !== '') {
        this.appendChild(new MiniText(v));
      }
    }
    setAttribute(k, v) {
      const val = String(v);
      this.attrs.set(k, val);
      if (k === 'id') this._id = val;
      if (k === 'class') this._className = val;
    }
    getAttribute(k) {
      if (k === 'href' && this.href) return this.href;
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    appendChild(node) {
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.childNodes.push(node);
      return node;
    }
    insertBefore(node, ref) {
      if (!ref) return this.appendChild(node);
      if (node.parentNode) node.parentNode.removeChild(node);
      const idx = this.childNodes.indexOf(ref);
      node.parentNode = this;
      if (idx === -1) this.childNodes.push(node);
      else this.childNodes.splice(idx, 0, node);
      return node;
    }
    removeChild(node) {
      const idx = this.childNodes.indexOf(node);
      if (idx !== -1) {
        this.childNodes.splice(idx, 1);
        node.parentNode = null;
      }
      return node;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    matches(sel) {
      return matchesAny(this, sel);
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (matchesAny(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = node => {
        for (const ch of node.children) {
          if (matchesAny(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(ev) {
      const evt = ev || {type: 'click', target: this, preventDefault() {}, stopPropagation() {}};
      if (!evt.target) evt.target = this;
      for (const fn of [...(this.listeners.get(evt.type) || [])]) {
        fn.call(this, evt);
      }
    }
    click() {
      if (this.tagName === 'INPUT' && this.type === 'checkbox') {
        this.checked = !this.checked;
        this.dispatchEvent({type: 'change', target: this, preventDefault() {}, stopPropagation() {}});
      }
      if (typeof this.onClickHook === 'function') this.onClickHook(this);
      this.dispatchEvent({type: 'click', target: this, preventDefault() {}, stopPropagation() {}});
    }
    select() {}
    getBoundingClientRect() {
      return {left: 900, right: 1000, top: 8, bottom: 48, width: 40, height: 40};
    }
  }

  const docListeners = new Map();
  const rootEl = new MiniElement('html');
  const headEl = new MiniElement('head');
  const bodyEl = new MiniElement('body');
  rootEl.appendChild(headEl);
  rootEl.appendChild(bodyEl);

  const document = {
    title: 'Sample Math & Code Chat - Google Gemini',
    documentElement: rootEl,
    head: headEl,
    body: bodyEl,
    adoptedStyleSheets: [],
    createElement: tag => new MiniElement(tag),
    createElementNS: (_ns, tag) => new MiniElement(tag),
    createTextNode: text => new MiniText(text),
    querySelector: sel => rootEl.querySelector(sel),
    querySelectorAll: sel => rootEl.querySelectorAll(sel),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    _listeners: docListeners,
  };

  return {document, MiniElement, MiniText};
}

test('built-in export-chat.js mounts, exports md/json/txt, copies markdown, and cleans up completely', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['export-chat.js']});

  const wc = makeVmWebContents('https://gemini.google.com/app/test-chat');
  const {document, MiniElement, MiniText} = createMiniDomStub();
  const h = (tag, attrs = {}, children = []) => {
    const el = new MiniElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') el.className = v;
      else if (k === 'id') el.id = v;
      else el.setAttribute(k, v);
    }
    for (const c of children) {
      el.appendChild(typeof c === 'string' ? new MiniText(c) : c);
    }
    return el;
  };

  // Build simulated Gemini page DOM with conversation-actions-icon dropdown menu
  const pinItem = h('gem-menu-item', {role: 'menuitem', 'data-test-id': 'pin-button'}, ['固定']);
  const renameItem = h('gem-menu-item', {role: 'menuitem', 'data-test-id': 'rename-button'}, ['重命名']);
  const deleteItem = h('gem-menu-item', {role: 'menuitem', 'data-test-id': 'delete-button'}, ['删除']);
  const convGemMenu = h('gem-menu', {class: 'conversation-actions-gem-menu', role: 'menu'}, [
    pinItem,
    renameItem,
    deleteItem,
  ]);
  let backdropClicks = 0;
  const cdkBackdrop = h('div', {class: 'cdk-overlay-backdrop'});
  cdkBackdrop.addEventListener('click', () => { backdropClicks++; });
  const convActionsIcon = h('conversation-actions-icon', {}, [
    h('button', {type: 'button'}),
    h('div', {class: 'cdk-overlay-popover'}, [
      cdkBackdrop,
      h('div', {class: 'cdk-overlay-pane'}, [convGemMenu]),
    ]),
  ]);
  const topBar = h('top-bar-actions', {}, [
    h('div', {class: 'right-section'}, [
      h('div', {class: 'buttons-container'}, [convActionsIcon]),
    ]),
  ]);
  const titleBar = h('div', {class: 'conversation-title-container'}, [
    h('span', {class: 'conversation-title'}, ['测试对话标题']),
  ]);
  const conv = h('div', {class: 'conversation-container'}, [
    h('user-query', {}, [
      h('div', {class: 'query-text'}, [
        h('p', {class: 'query-text-line'}, ['请写一个快速排序并解释复杂度']),
      ]),
      h('span', {'data-test-id': 'file-name'}, ['notes.txt']),
    ]),
    h('model-response', {}, [
      h('model-thoughts', {}, [
        h('div', {class: 'markdown'}, [
          h('p', {}, ['先分析分区过程和平均时间复杂度。']),
        ]),
      ]),
      h('message-content', {}, [
        h('div', {class: 'markdown'}, [
          h('h2', {}, ['算法实现']),
          h('p', {}, [
            '使用 ',
            h('code', {}, ['pivot']),
            ' 进行划分，行内公式 ',
            h('span', {class: 'math-inline', 'data-math': 'O(n \\log n)'}, ['O(n log n)']),
            '。',
          ]),
          h('div', {class: 'math-block', 'data-math': 'T(n) = 2T(n/2) + O(n)'}, ['T(n)']),
          h('code-block', {}, [
            h('div', {class: 'code-block-decoration'}, [h('span', {}, ['python'])]),
            h('pre', {}, [h('code', {}, ['def sort():\n    # ```triple```\n    pass\n'])]),
          ]),
          h('table', {}, [
            h('thead', {}, [h('tr', {}, [h('th', {}, ['情况']), h('th', {}, ['复杂度'])])]),
            h('tbody', {}, [h('tr', {}, [h('td', {}, ['平均']), h('td', {}, ['O(n log n)'])])]),
          ]),
        ]),
      ]),
    ]),
  ]);
  const conv2 = h('div', {class: 'conversation-container'}, [
    h('user-query', {}, [
      h('div', {class: 'query-text'}, [
        h('p', {class: 'query-text-line'}, ['继续检查步骤']),
      ]),
    ]),
    h('model-response', {}, [
      h('spark-thinking-steps', {}, [
        h('div', {class: 'spark-thinking-container'}, [
          h('div', {class: 'thinking-header clickable done'}, [
            h('span', {class: 'gds-body-l'}, ['完成了安全检查']),
            h('gem-icon', {class: 'chevron-icon'}, [h('mat-icon', {}, ['expand_more'])]),
          ]),
          h('div', {class: 'thinking-collapsible'}, [
            h('div', {class: 'steps-list'}, [
              h('div', {class: 'step-row'}, [
                h('div', {class: 'step-marker'}, [h('gem-icon', {}, [h('mat-icon', {}, ['check'])])]),
                h('div', {class: 'step-text'}, ['读取环境信息']),
              ]),
              h('div', {class: 'step-row'}, [
                h('div', {class: 'step-text'}, ['已完成']),
              ]),
            ]),
          ]),
        ]),
      ]),
      h('message-content', {}, [
        h('div', {class: 'markdown'}, [
          h('p', {}, ['检查结果正常。']),
          // A fence may be the first token in a numbered or nested list item.
          h('ol', {}, [
            h('li', {}, [h('pre', {}, [h('code', {}, ['first A\n\n\nB'])])]),
            h('li', {}, ['nested', h('ul', {}, [
              h('li', {}, [h('pre', {}, [h('code', {}, ['nested C\n\n\nD'])])]),
            ])]),
          ]),
        ]),
      ]),
    ]),
  ]);
  document.body.appendChild(topBar);
  document.body.appendChild(titleBar);
  document.body.appendChild(conv);
  document.body.appendChild(conv2);

  const downloads = [];
  const blobContents = new Map();
  let blobSeq = 0;
  let clipboardText = '';
  let observerDisconnects = 0;

  class FakeCSSStyleSheet {
    replaceSync(text) { this.cssText = text; }
  }
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; }
    observe() {}
    disconnect() { observerDisconnects++; }
  }

  const origCreateElement = document.createElement.bind(document);
  document.createElement = tag => {
    const el = origCreateElement(tag);
    if (String(tag).toLowerCase() === 'a') {
      el.onClickHook = a => {
        downloads.push({download: a.download, content: blobContents.get(a.href)});
      };
    }
    return el;
  };

  Object.assign(wc._ctx, {
    document,
    location: {href: 'https://gemini.google.com/app/test-chat'},
    innerWidth: 1280,
    innerHeight: 800,
    CSSStyleSheet: FakeCSSStyleSheet,
    MutationObserver: FakeMutationObserver,
    Blob: class FakeBlob {
      constructor(parts) { this._text = parts.join(''); }
    },
    URL: {
      createObjectURL(blob) {
        const u = `blob:test/${++blobSeq}`;
        blobContents.set(u, blob._text);
        return u;
      },
      revokeObjectURL(u) {
        blobContents.delete(u);
      },
    },
    navigator: {
      clipboard: {
        async writeText(text) { clipboardText = text; },
      },
    },
    localStorage: {
      _map: new Map(),
      getItem(k) { return this._map.has(k) ? this._map.get(k) : null; },
      setItem(k, v) { this._map.set(k, String(v)); },
    },
  });

  const res = await mgr.injectIntoWebContents(wc);
  assert.equal(res.ok, true);
  assert.equal(res.injected, 1);

  const status = wc._window.__geminiUserscripts.status();
  assert.equal(status['builtin:export-chat.js'].status, 'active');
  assert.equal(document.adoptedStyleSheets.length, 1);

  // Old top-bar standalone button / floating host must not be mounted
  assert.equal(topBar.querySelector('.gdu-export-btn'), null);
  assert.equal(document.querySelector('#gdu-export-host'), null);

  // Menu item is injected inside conversation-actions-gem-menu right before delete-button
  const menuItem = convGemMenu.querySelector('#gdu-export-menu-item');
  assert.ok(menuItem, 'export menu item should be injected into gem-menu');
  const menuChildren = convGemMenu.children;
  assert.equal(menuChildren.indexOf(menuItem), menuChildren.indexOf(deleteItem) - 1);

  // Click menu item -> closes native CDK menu and opens centered modal dialog
  menuItem.click();
  assert.equal(backdropClicks, 1);
  const modal = document.querySelector('#gdu-export-modal');
  assert.ok(modal, 'export modal should open');
  assert.match(modal.querySelector('.gdu-export-chat-title').textContent, /测试对话标题/);
  const badgesText = modal.querySelectorAll('.gdu-export-badge').map(b => b.textContent).join(' | ');
  assert.match(badgesText, /2 轮对话/);
  assert.match(badgesText, /4 条消息/);
  assert.match(badgesText, /2 条思考/);

  const fmtCards = modal.querySelectorAll('.gdu-export-format-card');
  assert.equal(fmtCards.length, 3);
  assert.equal(fmtCards[0].classList.contains('gdu-export-selected'), true);
  assert.match(modal.querySelector('.gdu-export-filename-val').textContent, /\.md$/);

  // 1. Default Markdown format: Export file & Copy
  modal.querySelector('.gdu-export-btn-primary').click();
  assert.equal(document.querySelector('#gdu-export-modal'), null);
  assert.equal(downloads.length, 1);
  assert.match(downloads[0].download, /^测试对话标题-\d{8}-\d{4}\.md$/);
  const md = downloads[0].content;
  assert.match(md, /# 测试对话标题/);
  assert.match(md, /<summary>思考过程<\/summary>/);
  assert.match(md, /先分析分区过程/);
  assert.match(md, /\*\*完成了安全检查\*\*/);
  assert.match(md, /- 读取环境信息/);
  assert.doesNotMatch(md, /expand_more/);
  assert.match(md, /`pivot`/);
  assert.match(md, /\$O\(n \\log n\)\$/);
  assert.match(md, /\$\$\nT\(n\) = 2T\(n\/2\) \+ O\(n\)\n\$\$/);
  assert.match(md, /````python\ndef sort\(\):/);
  assert.match(md, /\| 情况 \| 复杂度 \|/);
  assert.match(md, /> 附件: notes\.txt/);

  // Reopen & Copy Markdown
  menuItem.click();
  document.querySelector('#gdu-export-modal').querySelector('.gdu-export-btn-secondary').click();
  await new Promise(r => setTimeout(r, 10));
  const stripExportedAt = s => s.replace(/^- 导出时间: .+$/m, '- 导出时间: <ts>');
  assert.equal(stripExportedAt(clipboardText), stripExportedAt(md));

  // 2. Switch to JSON card and export (with meta + thoughts)
  menuItem.click();
  let curModal = document.querySelector('#gdu-export-modal');
  curModal.querySelectorAll('.gdu-export-format-card')[1].click();
  assert.match(curModal.querySelector('.gdu-export-filename-val').textContent, /\.json$/);
  curModal.querySelector('.gdu-export-btn-primary').click();
  assert.equal(downloads.length, 2);
  assert.match(downloads[1].download, /\.json$/);
  const parsedJson = JSON.parse(downloads[1].content);
  assert.equal(parsedJson.title, '测试对话标题');
  assert.equal(parsedJson.turnCount, 2);
  assert.equal(parsedJson.messageCount, 4);
  assert.equal(parsedJson.messages[0].attachments[0], 'notes.txt');
  assert.match(parsedJson.messages[1].thoughts, /先分析分区过程/);
  assert.match(parsedJson.messages[3].thoughts, /完成了安全检查/);
  assert.match(parsedJson.messages[3].thoughts, /读取环境信息/);

  // 3. Switch to Plain Text card and export (with meta + thoughts)
  menuItem.click();
  curModal = document.querySelector('#gdu-export-modal');
  curModal.querySelectorAll('.gdu-export-format-card')[2].click();
  assert.match(curModal.querySelector('.gdu-export-filename-val').textContent, /\.txt$/);
  curModal.querySelector('.gdu-export-btn-primary').click();
  assert.equal(downloads.length, 3);
  assert.match(downloads[2].download, /\.txt$/);
  assert.match(downloads[2].content, /\[用户\]/);
  for (const output of [md, parsedJson.messages[3].content, downloads[2].content]) {
    assert.match(output, /first A\n\n\n +B/);
    assert.match(output, /nested C\n\n\n +D/);
  }
  assert.match(downloads[2].content, /\[Gemini\]/);
  assert.match(downloads[2].content, /\[思考过程\]/);

  // 4. Uncheck both switches, test MD / JSON / TXT all omit metadata & thoughts
  menuItem.click();
  curModal = document.querySelector('#gdu-export-modal');
  const checkboxes = curModal.querySelectorAll('input');
  assert.equal(checkboxes.length, 2);
  checkboxes[0].click();
  checkboxes[1].click();
  assert.equal(checkboxes[0].checked, false);
  assert.equal(checkboxes[1].checked, false);
  curModal.querySelectorAll('.gdu-export-format-card')[0].click();
  curModal.querySelector('.gdu-export-btn-primary').click();
  assert.equal(downloads.length, 4);
  assert.doesNotMatch(downloads[3].content, /# 测试对话标题/);
  assert.doesNotMatch(downloads[3].content, /导出时间:/);
  assert.doesNotMatch(downloads[3].content, /<summary>思考过程<\/summary>/);
  assert.doesNotMatch(downloads[3].content, /先分析分区过程/);
  assert.doesNotMatch(downloads[3].content, /完成了安全检查/);

  menuItem.click();
  curModal = document.querySelector('#gdu-export-modal');
  curModal.querySelectorAll('.gdu-export-format-card')[1].click();
  curModal.querySelector('.gdu-export-btn-primary').click();
  assert.equal(downloads.length, 5);
  const parsedNoMetaJson = JSON.parse(downloads[4].content);
  assert.deepEqual(Object.keys(parsedNoMetaJson), ['messages']);
  assert.equal(parsedNoMetaJson.messages.length, 4);
  assert.equal('thoughts' in parsedNoMetaJson.messages[1], false);
  assert.equal('thoughts' in parsedNoMetaJson.messages[3], false);

  menuItem.click();
  curModal = document.querySelector('#gdu-export-modal');
  curModal.querySelectorAll('.gdu-export-format-card')[2].click();
  curModal.querySelector('.gdu-export-btn-primary').click();
  assert.equal(downloads.length, 6);
  assert.doesNotMatch(downloads[5].content, /导出时间:/);
  assert.doesNotMatch(downloads[5].content, /\[思考过程\]/);
  assert.doesNotMatch(downloads[5].content, /完成了安全检查/);

  // Close button closes modal cleanly
  menuItem.click();
  assert.ok(document.querySelector('#gdu-export-modal'));
  document.querySelector('#gdu-export-modal').querySelector('.gdu-export-close-btn').click();
  assert.equal(document.querySelector('#gdu-export-modal'), null);

  // Cleanup removes injected menu item, modal, toast, styles, and observer
  menuItem.click();
  wc._window.__geminiUserscripts.cleanupAll();
  assert.equal(convGemMenu.querySelector('#gdu-export-menu-item'), null);
  assert.equal(document.querySelector('#gdu-export-modal'), null);
  assert.equal(document.querySelector('#gdu-export-toast'), null);
  assert.equal(document.adoptedStyleSheets.length, 0);
  assert.equal(observerDisconnects, 1);
});

test('built-in auto-allow-actions.js approves safe actions by policy, blocks destructive/excluded contexts, wraps confirm, and cleans up', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['auto-allow-actions.js']});

  const wc = makeVmWebContents('https://gemini.google.com/app/chat-1');
  const {document, MiniElement, MiniText} = createMiniDomStub();
  const h = (tag, attrs = {}, children = []) => {
    const el = new MiniElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') el.className = v;
      else if (k === 'id') el.id = v;
      else el.setAttribute(k, v);
    }
    for (const c of children) {
      el.appendChild(typeof c === 'string' ? new MiniText(c) : c);
    }
    return el;
  };

  const clicks = [];
  const trackBtn = (tag, label, extraAttrs = {}) => {
    const btn = h(tag, extraAttrs, [label]);
    btn.addEventListener('click', () => clicks.push(label));
    return btn;
  };

  // 1. Safe action group inside model-response: should prefer "始终允许" over "允许一次"
  const allowOnceBtn = trackBtn('button', '允许一次');
  const alwaysAllowBtn = trackBtn('button', '始终允许');
  const researchBtn = trackBtn('button', '开始研究');

  const chatWin = h('chat-window', {}, [
    h('model-response', {}, [
      h('div', {}, [allowOnceBtn, alwaysAllowBtn]),
    ]),
    h('model-response', {}, [
      h('div', {}, [researchBtn]),
    ]),
  ]);

  // 2. Destructive dialog: must NEVER be clicked
  const destructiveConfirmBtn = trackBtn('button', '确认');
  const destructiveDialog = h('div', {role: 'dialog'}, [
    h('p', {}, ['确定要删除此对话？此操作无法撤销。']),
    destructiveConfirmBtn,
  ]);

  // 3. Excluded containers (sidebar & code-block): must NEVER be clicked
  const sidebarAllowBtn = trackBtn('button', '允许');
  const sideNav = h('bard-sidenav', {}, [sidebarAllowBtn]);
  const codeAllowBtn = trackBtn('button', '允许');
  const codeBlock = h('code-block', {}, [codeAllowBtn]);
  chatWin.appendChild(codeBlock);

  // 4. Input area toolbar with share-screen-button: widget should mount inline after share-screen-button
  const shareScreenBtn = h('share-screen-button', {}, [h('button', {}, ['共享屏幕'])]);
  const leadingActions = h('div', {class: 'leading-actions-wrapper'}, [
    h('simplified-input-menu', {}),
    h('connect-folder-button', {}, [h('button', {class: 'folder-chip'}, ['文件夹'])]),
    shareScreenBtn,
  ]);
  const inputArea = h('div', {class: 'input-area-container'}, [
    h('div', {class: 'text-input-field'}, [leadingActions]),
  ]);

  document.body.appendChild(sideNav);
  document.body.appendChild(chatWin);
  document.body.appendChild(destructiveDialog);
  document.body.appendChild(inputArea);

  let observerDisconnects = 0;
  class FakeCSSStyleSheet {
    replaceSync(text) { this.cssText = text; }
  }
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; }
    observe() {}
    disconnect() { observerDisconnects++; }
  }

  const origConfirmCalls = [];
  function origConfirm(msg) {
    origConfirmCalls.push(msg);
    return false;
  }

  const storageMap = new Map([
    ['gemini-userscript:auto-allow-actions:config', JSON.stringify({clickDelayMs: 10})],
  ]);

  Object.assign(wc._ctx, {
    document,
    location: {href: 'https://gemini.google.com/app/chat-1', pathname: '/app/chat-1'},
    innerWidth: 1280,
    innerHeight: 800,
    setInterval,
    clearInterval,
    CSSStyleSheet: FakeCSSStyleSheet,
    MutationObserver: FakeMutationObserver,
    getComputedStyle: () => ({display: 'inline-flex', visibility: 'visible', pointerEvents: 'auto', opacity: '1'}),
    localStorage: {
      getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
    },
  });
  wc._window.confirm = origConfirm;
  wc._window.self = wc._window;
  wc._window.top = wc._window;

  const res = await mgr.injectIntoWebContents(wc);
  assert.equal(res.ok, true);
  assert.equal(res.injected, 1);

  const status = wc._window.__geminiUserscripts.status();
  assert.equal(status['builtin:auto-allow-actions.js'].status, 'active');

  // Wait for scheduled scan (120ms) + clickDelayMs (10ms)
  await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(clicks.sort(), ['始终允许', '开始研究'].sort());

  // Widget & settings popover
  const widget = document.querySelector('#gdu-auto-allow-widget');
  assert.ok(widget, 'inline widget should be mounted');
  assert.equal(widget.parentElement, leadingActions);
  assert.equal(widget.classList.contains('gdu-auto-allow-floating'), false);
  const shareIdx = leadingActions.children.indexOf(shareScreenBtn);
  const widgetIdx = leadingActions.children.indexOf(widget);
  assert.equal(widgetIdx, shareIdx + 1, 'widget should be placed immediately after share-screen-button');

  const settingsBtn = widget.querySelector('.gdu-auto-allow-settings-btn');
  settingsBtn.click();
  const popover = document.querySelector('#gdu-auto-allow-popover');
  assert.ok(popover, 'settings popover should open');

  // window.confirm interception while enabled
  assert.equal(wc._window.confirm('Allow tool execution?'), true);
  assert.equal(origConfirmCalls.length, 0);
  // Destructive confirm passes through to original confirm
  assert.equal(wc._window.confirm('Are you sure you want to delete this chat?'), false);
  assert.equal(origConfirmCalls.length, 1);

  // Pause via main widget button -> confirm passes through
  widget.querySelector('.gdu-auto-allow-main-btn').click();
  assert.equal(wc._window.confirm('Allow tool execution?'), false);
  assert.equal(origConfirmCalls.length, 2);

  // Cleanup restores window.confirm, removes widget/popover/styles, disconnects observer
  wc._window.__geminiUserscripts.cleanupAll();
  assert.equal(wc._window.confirm, origConfirm);
  assert.equal(document.querySelector('#gdu-auto-allow-widget'), null);
  assert.equal(document.querySelector('#gdu-auto-allow-popover'), null);
  assert.equal(document.adoptedStyleSheets.length, 0);
  assert.equal(observerDisconnects, 1);
});

test('built-in auto-allow-actions.js falls back to floating on main, migrates inline on DOM mount, and stays inline-only on minichat', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['auto-allow-actions.js']});

  const makeHelper = docCtx => {
    const h = (tag, attrs = {}, children = []) => {
      const el = new docCtx.MiniElement(tag);
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') el.className = v;
        else if (k === 'id') el.id = v;
        else el.setAttribute(k, v);
      }
      for (const c of children) {
        el.appendChild(typeof c === 'string' ? new docCtx.MiniText(c) : c);
      }
      return el;
    };
    return h;
  };

  // 1. Main page without input area -> floating fallback, then migrates inline when toolbar arrives
  {
    const wc = makeVmWebContents('https://gemini.google.com/app');
    const dom = createMiniDomStub();
    const h = makeHelper(dom);
    let activeObserver = null;
    class FakeCSSStyleSheet { replaceSync() {} }
    class FakeMutationObserver {
      constructor(cb) { this.cb = cb; activeObserver = this; }
      observe() {}
      disconnect() {}
    }
    const storageMap = new Map();
    Object.assign(wc._ctx, {
      document: dom.document,
      location: {href: 'https://gemini.google.com/app', pathname: '/app'},
      innerWidth: 1280,
      innerHeight: 800,
      setInterval,
      clearInterval,
      CSSStyleSheet: FakeCSSStyleSheet,
      MutationObserver: FakeMutationObserver,
      getComputedStyle: () => ({display: 'inline-flex', visibility: 'visible', pointerEvents: 'auto', opacity: '1'}),
      localStorage: {
        getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
        setItem: (k, v) => storageMap.set(k, String(v)),
      },
    });
    wc._window.self = wc._window;
    wc._window.top = wc._window;

    await mgr.injectIntoWebContents(wc);
    const widget = dom.document.querySelector('#gdu-auto-allow-widget');
    assert.ok(widget);
    assert.equal(widget.parentElement, dom.document.body);
    assert.equal(widget.classList.contains('gdu-auto-allow-floating'), true);

    // Dynamically render leading-actions-wrapper + share-screen-button
    const shareBtn = h('share-screen-button', {}, [h('button', {}, ['共享屏幕'])]);
    const leading = h('div', {class: 'leading-actions-wrapper'}, [shareBtn]);
    dom.document.body.appendChild(h('div', {class: 'input-area-container'}, [leading]));
    activeObserver.cb([{type: 'childList', target: dom.document.body, addedNodes: [leading]}]);

    await new Promise(r => setTimeout(r, 200));
    assert.equal(widget.parentElement, leading);
    assert.equal(widget.classList.contains('gdu-auto-allow-floating'), false);
    assert.equal(leading.children.indexOf(widget), leading.children.indexOf(shareBtn) + 1);
    wc._window.__geminiUserscripts.cleanupAll();
  }

  // 2. Minichat surface: no floating fallback without toolbar, inline mounts when toolbar exists
  {
    const wc = makeVmWebContents('https://gemini.google.com/mini');
    const dom = createMiniDomStub();
    const h = makeHelper(dom);
    let activeObserver = null;
    class FakeCSSStyleSheet { replaceSync() {} }
    class FakeMutationObserver {
      constructor(cb) { this.cb = cb; activeObserver = this; }
      observe() {}
      disconnect() {}
    }
    const storageMap = new Map();
    Object.assign(wc._ctx, {
      document: dom.document,
      location: {href: 'https://gemini.google.com/mini', pathname: '/mini'},
      innerWidth: 542,
      innerHeight: 502,
      setInterval,
      clearInterval,
      CSSStyleSheet: FakeCSSStyleSheet,
      MutationObserver: FakeMutationObserver,
      getComputedStyle: () => ({display: 'inline-flex', visibility: 'visible', pointerEvents: 'auto', opacity: '1'}),
      localStorage: {
        getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
        setItem: (k, v) => storageMap.set(k, String(v)),
      },
    });
    wc._window.self = wc._window;
    wc._window.top = wc._window;

    await mgr.injectIntoWebContents(wc);
    assert.equal(dom.document.querySelector('#gdu-auto-allow-widget'), null);

    const shareBtn = h('share-screen-button', {}, [h('button', {}, ['共享屏幕'])]);
    const leading = h('div', {class: 'leading-actions-wrapper'}, [shareBtn]);
    dom.document.body.appendChild(h('div', {class: 'input-area-container'}, [leading]));
    activeObserver.cb([{type: 'childList', target: dom.document.body, addedNodes: [leading]}]);

    await new Promise(r => setTimeout(r, 200));
    const widget = dom.document.querySelector('#gdu-auto-allow-widget');
    assert.ok(widget);
    assert.equal(widget.parentElement, leading);
    assert.equal(widget.classList.contains('gdu-auto-allow-floating'), false);
    wc._window.__geminiUserscripts.cleanupAll();
  }
});

test('built-in auto-allow-actions.js avoids redundant full-DOM walks, style flushes, and classList churn', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['auto-allow-actions.js']});

  const wc = makeVmWebContents('https://gemini.google.com/app/chat-perf');
  t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });
  const {document, MiniElement, MiniText} = createMiniDomStub();
  const h = (tag, attrs = {}, children = []) => {
    const el = new MiniElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') el.className = v;
      else if (k === 'id') el.id = v;
      else el.setAttribute(k, v);
    }
    for (const c of children) {
      el.appendChild(typeof c === 'string' ? new MiniText(c) : c);
    }
    return el;
  };

  let styleCalls = 0;
  const matchClicks = [];
  const chatWin = h('chat-window', {}, []);
  const ordinaryGroup = h('div', {}, []);
  for (let i = 0; i < 20; i++) {
    ordinaryGroup.appendChild(h('button', {}, [`普通按钮-${i}`]));
  }
  const allowBtn = h('button', {}, ['允许']);
  allowBtn.addEventListener('click', () => matchClicks.push('允许'));
  chatWin.appendChild(h('model-response', {}, [ordinaryGroup, allowBtn]));

  const shareScreenBtn = h('share-screen-button', {}, [h('button', {}, ['共享屏幕'])]);
  const leadingActions = h('div', {class: 'leading-actions-wrapper'}, [shareScreenBtn]);
  document.body.appendChild(chatWin);
  document.body.appendChild(h('div', {class: 'input-area-container'}, [leadingActions]));

  let wildcardQueries = 0;
  const origBodyQsa = document.body.querySelectorAll.bind(document.body);
  document.body.querySelectorAll = sel => {
    if (sel === '*') wildcardQueries++;
    return origBodyQsa(sel);
  };

  let activeObserver = null;
  class FakeCSSStyleSheet { replaceSync() {} }
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; activeObserver = this; }
    observe() {}
    disconnect() {}
  }

  const storageMap = new Map([
    ['gemini-userscript:auto-allow-actions:config', JSON.stringify({clickDelayMs: 10})],
  ]);

  Object.assign(wc._ctx, {
    document,
    location: {href: 'https://gemini.google.com/app/chat-perf', pathname: '/app/chat-perf'},
    innerWidth: 1280,
    innerHeight: 800,
    setInterval,
    clearInterval,
    CSSStyleSheet: FakeCSSStyleSheet,
    MutationObserver: FakeMutationObserver,
    getComputedStyle: () => {
      styleCalls++;
      return {display: 'inline-flex', visibility: 'visible', pointerEvents: 'auto', opacity: '1'};
    },
    localStorage: {
      getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
    },
  });
  wc._window.self = wc._window;
  wc._window.top = wc._window;

  await mgr.injectIntoWebContents(wc);
  await new Promise(r => setTimeout(r, 200));

  assert.deepEqual(matchClicks, ['允许']);
  assert.equal(styleCalls, 2, 'getComputedStyle should only be called for the single matched button (scan + click)');
  assert.equal(wildcardQueries, 1, 'initial shadow host discovery should only run querySelectorAll("*") once');

  // Track widget className churn across subsequent DOM mutations
  const widget = document.querySelector('#gdu-auto-allow-widget');
  assert.ok(widget);
  let classListWrites = 0;
  const rawClassList = widget.classList;
  Object.defineProperty(widget, 'classList', {
    configurable: true,
    get() {
      return {
        contains: cls => rawClassList.contains(cls),
        add: (...clss) => { classListWrites++; return rawClassList.add(...clss); },
        remove: (...clss) => { classListWrites++; return rawClassList.remove(...clss); },
      };
    },
  });

  // Trigger multiple mutations (e.g. text streaming inside model-response)
  const newSpan = h('span', {}, ['流式输出']);
  chatWin.appendChild(newSpan);
  activeObserver.cb([{type: 'childList', target: chatWin, addedNodes: [newSpan]}]);
  activeObserver.cb([{type: 'attributes', target: chatWin, attributeName: 'class'}]);
  await new Promise(r => setTimeout(r, 200));

  assert.equal(styleCalls, 2, 'no extra style flushes when no new matching buttons appear');
  assert.equal(classListWrites, 0, 'inline widget must not rewrite classList redundantly');
  // Note: collectShadowHostsFromNode scans newly added node itself (not document.body), so document.body wildcardQueries stays 1
  assert.equal(wildcardQueries, 1, 'repeated scans must not re-run document.body.querySelectorAll("*")');

  wc._window.__geminiUserscripts.cleanupAll();
});

test('built-in auto-allow-actions.js skips remote computer / cloud sandbox approval prompts while preserving local approvals', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['auto-allow-actions.js']});

  const wc = makeVmWebContents('https://gemini.google.com/app/chat-remote-guard');
  t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });
  const {document, MiniElement, MiniText} = createMiniDomStub();
  const h = (tag, attrs = {}, children = []) => {
    const el = new MiniElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') el.className = v;
      else if (k === 'id') el.id = v;
      else el.setAttribute(k, v);
    }
    for (const c of children) {
      el.appendChild(typeof c === 'string' ? new MiniText(c) : c);
    }
    return el;
  };

  const clicks = [];
  const trackBtn = (name, label) => {
    const btn = h('button', {}, [label]);
    btn.addEventListener('click', () => clicks.push(name));
    return btn;
  };

  // 1. Real Gemini English remote computer inline prompt
  const enRemoteTurn = h('model-response', {}, [
    h('div', {}, [
      h('p', {}, ['Let Gemini run this task on a remote computer with network access?']),
      h('p', {}, ['ls -la /working_dir/c_2821c200a3010c70']),
      h('p', {}, ['This chat includes information from your Mac.']),
      h('div', {}, [
        trackBtn('en-once', 'Allow once'),
        trackBtn('en-chat', 'Allow for this chat'),
      ]),
    ]),
  ]);

  // 2. zh-CN and zh-TW remote computer inline prompts
  const zhCnRemoteTurn = h('model-response', {}, [
    h('div', {}, [
      h('p', {}, ['允许 Gemini 在具有网络访问权限的远程计算机上运行此任务吗？']),
      h('div', {}, [trackBtn('zh-cn-chat', '在此对话中允许')]),
    ]),
  ]);
  const zhTwRemoteTurn = h('model-response', {}, [
    h('div', {}, [
      h('p', {}, ['允許 Gemini 在具有網路存取權限的遠端電腦上執行此任務嗎？']),
      h('div', {}, [trackBtn('zh-tw-chat', '允許在此對話中使用')]),
    ]),
  ]);

  // 3. Modal [role="dialog"] mentioning remote computer / cloud sandbox
  const remoteDialog = h('div', {role: 'dialog'}, [
    h('p', {}, ['Run this command in a cloud sandbox on a remote computer?']),
    trackBtn('dialog-chat', 'Allow for this chat'),
  ]);

  // 4. Long model-response (> 1000 chars before nested remote-computer consent card with footer label > 12 chars)
  const longRemoteTurn = h('model-response', {}, [
    h('div', {}, ['Thinking step details. '.repeat(60)]),
    h('div', {}, [
      h('p', {}, ['Let Gemini run this task on a remote computer with network access?']),
      h('div', {}, [
        h('span', {}, ['Footer confirmation notice']),
        h('div', {}, [trackBtn('long-chat', 'Allow for this chat')]),
      ]),
    ]),
  ]);

  // 5. False-positive guard: casual prose mentions 云端沙箱 / remote computer, separate local card
  const casualProseTurn = h('model-response', {}, [
    h('p', {}, ['刚刚排查了云端沙箱和 remote computer 的区别，下面直接操作本地目录。']),
    h('div', {}, [
      h('p', {}, ['Allow Gemini to run command on this computer?']),
      h('div', {}, [trackBtn('local-card-chat', 'Allow for this chat')]),
    ]),
  ]);

  // 6. Turn-isolation guard: later turn with normal local approval button
  const laterLocalTurn = h('model-response', {}, [
    h('div', {}, [trackBtn('later-always', '始终允许')]),
  ]);

  const chatWin = h('chat-window', {}, [
    enRemoteTurn,
    zhCnRemoteTurn,
    zhTwRemoteTurn,
    longRemoteTurn,
    casualProseTurn,
    laterLocalTurn,
  ]);
  document.body.appendChild(chatWin);
  document.body.appendChild(remoteDialog);

  class FakeCSSStyleSheet { replaceSync() {} }
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; }
    observe() {}
    disconnect() {}
  }

  const origConfirmCalls = [];
  function origConfirm(msg) {
    origConfirmCalls.push(msg);
    return false;
  }

  const storageMap = new Map([
    ['gemini-userscript:auto-allow-actions:config', JSON.stringify({clickDelayMs: 10})],
  ]);

  Object.assign(wc._ctx, {
    document,
    location: {href: 'https://gemini.google.com/app/chat-remote-guard', pathname: '/app/chat-remote-guard'},
    innerWidth: 1280,
    innerHeight: 800,
    setInterval,
    clearInterval,
    CSSStyleSheet: FakeCSSStyleSheet,
    MutationObserver: FakeMutationObserver,
    getComputedStyle: () => ({display: 'inline-flex', visibility: 'visible', pointerEvents: 'auto', opacity: '1'}),
    localStorage: {
      getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
    },
  });
  wc._window.confirm = origConfirm;
  wc._window.self = wc._window;
  wc._window.top = wc._window;

  await mgr.injectIntoWebContents(wc);
  await new Promise(r => setTimeout(r, 200));

  assert.deepEqual(clicks.sort(), ['later-always', 'local-card-chat']);

  // 7. Native window.confirm guards
  assert.equal(wc._window.confirm('Let Gemini run this task on a remote computer?'), false);
  assert.equal(origConfirmCalls.length, 1);
  assert.equal(wc._window.confirm('Allow local tool execution?'), true);
  assert.equal(origConfirmCalls.length, 1);

  wc._window.__geminiUserscripts.cleanupAll();
});

test('built-in export-chat.js skips streaming chat mutations and debounces menu injection', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['export-chat.js']});

  const wc = makeVmWebContents('https://gemini.google.com/app/test-debounce');
  t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });
  const {document, MiniElement, MiniText} = createMiniDomStub();
  const h = (tag, attrs = {}, children = []) => {
    const el = new MiniElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') el.className = v;
      else if (k === 'id') el.id = v;
      else el.setAttribute(k, v);
    }
    for (const c of children) {
      el.appendChild(typeof c === 'string' ? new MiniText(c) : c);
    }
    return el;
  };

  const responseNode = h('model-response', {}, [
    h('message-content', {}, [h('div', {class: 'markdown'}, ['initial'])]),
  ]);
  document.body.appendChild(responseNode);

  let qsaCalls = 0;
  const origDocQsa = document.querySelectorAll.bind(document);
  document.querySelectorAll = sel => {
    qsaCalls++;
    return origDocQsa(sel);
  };

  let activeObserver = null;
  class FakeCSSStyleSheet { replaceSync() {} }
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; activeObserver = this; }
    observe() {}
    disconnect() {}
  }

  Object.assign(wc._ctx, {
    document,
    location: {href: 'https://gemini.google.com/app/test-debounce'},
    innerWidth: 1280,
    innerHeight: 800,
    CSSStyleSheet: FakeCSSStyleSheet,
    MutationObserver: FakeMutationObserver,
    localStorage: {getItem: () => null, setItem() {}},
  });

  await mgr.injectIntoWebContents(wc);
  const initialCalls = qsaCalls;
  assert.ok(initialCalls >= 1);

  // Streaming nodes inside model-response / thinking-dots-animation must be ignored
  const streamEl = h('span', {}, ['chunk']);
  responseNode.appendChild(streamEl);
  activeObserver.cb([
    {type: 'childList', target: responseNode, addedNodes: [streamEl]},
    {type: 'childList', target: new MiniText('txt'), addedNodes: []},
  ]);
  await new Promise(r => setTimeout(r, 120));
  assert.equal(qsaCalls, initialCalls, 'streaming mutations inside model-response should not trigger injectMenuItems');

  // Dynamically adding conversation menu should debounce and inject menu item
  const deleteItem = h('gem-menu-item', {role: 'menuitem', 'data-test-id': 'delete-button'}, ['删除']);
  const dynMenu = h('gem-menu', {class: 'conversation-actions-gem-menu', role: 'menu'}, [deleteItem]);
  const convActions = h('conversation-actions-icon', {}, [dynMenu]);
  document.body.appendChild(convActions);
  activeObserver.cb([{type: 'childList', target: document.body, addedNodes: [convActions]}]);

  await new Promise(r => setTimeout(r, 120));
  assert.ok(qsaCalls > initialCalls);
  assert.ok(dynMenu.querySelector('#gdu-export-menu-item'), 'export menu item should be injected after debounce');

  wc._window.__geminiUserscripts.cleanupAll();
});

test('scroll owner follows SPA content, not script reloads, stale answers or side-panel keys', async t => {
  const {env} = makeTempEnv(t);
  const mgr = userscripts._createManagerForTests({env, electron: {app: {}}});
  const auto = 'auto-scroll-bottom.js';
  const perf = 'perf-long-chat.js';
  const wc = makeVmWebContents('https://gemini.google.com/app/A');
  const {document, MiniElement} = createMiniDomStub();
  const side = document.body.appendChild(new MiniElement('aside'));
  const box = document.body.appendChild(new MiniElement('main'));
  const turn = box.appendChild(new MiniElement('div'));
  turn.className = 'conversation-container';
  turn.isConnected = true;
  const prompt = turn.appendChild(new MiniElement('user-query'));
  const answer = turn.appendChild(new MiniElement('model-response'));
  prompt.textContent = 'A';
  Object.assign(box, {
    scrollHeight: 1200, clientHeight: 200, scrollTop: 0,
    scrollTo({top}) { this.scrollTop = Math.min(top, this.scrollHeight - this.clientHeight); },
  });

  const events = new EventEmitter();
  const nav = {addEventListener: events.on.bind(events), removeEventListener: events.off.bind(events)};
  const location = {pathname: '/app/A'};
  let mutate, frame;
  Object.assign(wc._ctx, nav, {
    top: wc._window, navigation: nav, document, location,
    getComputedStyle: () => ({overflowY: 'auto'}),
    requestAnimationFrame(cb) { frame = cb; return 1; },
    cancelAnimationFrame() { frame = null; },
    MutationObserver: class {
      constructor(cb) { mutate = () => cb([{target: turn, addedNodes: []}]); }
      observe() {}
      disconnect() { mutate = null; }
    },
  });
  const paint = () => { const cb = frame; frame = null; cb?.(); };
  const go = id => { location.pathname = '/app/' + id; events.emit('currententrychange'); };
  mgr.attachWebContents(wc);
  mgr.saveConfig({enabledBuiltins: [auto, perf]});
  t.after(() => mgr.disableAllScripts());
  wc.emit('dom-ready');
  await new Promise(resolve => setImmediate(resolve));
  paint();
  assert.equal(box.scrollTop, 1000, 'initial page load');
  box.scrollTop = 340;
  await mgr.reloadAll();
  paint();
  assert.equal(box.scrollTop, 340, 'reinjecting in the current document does not move it');

  answer.textContent = 'last edit in A';
  mutate();
  go('B');
  answer.textContent = 'one last token from A';
  mutate();
  paint();
  assert.equal(box.scrollTop, 340);
  events.emit('keydown', {type: 'keydown', key: 'ArrowUp', target: side});
  prompt.textContent = 'B';
  mutate();
  paint();
  assert.equal(box.scrollTop, 1000, 'reuse of the same turn, including its prompt node');
  box.scrollHeight = 2300;
  answer.textContent = 'more content';
  mutate();
  paint();
  assert.equal(box.scrollTop, 2100);
  box.scrollTop = 600;
  events.emit('wheel', {type: 'wheel', deltaY: -10, target: turn});
  mutate();
  paint();
  assert.equal(box.scrollTop, 600);

  prompt.textContent = 'C';
  go('C');
  answer.textContent = 'C answer';
  mutate();
  paint();
  assert.equal(box.scrollTop, 2100, 'prompt changed before pushState in the same task');
  box.scrollTop = 600;
  go('D');
  answer.textContent = 'one last token from C';
  mutate();
  paint();
  assert.equal(box.scrollTop, 600, 'evidence that identified C must not also identify D');
  prompt.textContent = 'D';
  mutate();
  paint();
  assert.equal(box.scrollTop, 2100);
  prompt.textContent = 'E';
  mutate();
  paint();
  go('E');
  box.scrollHeight = 3100;
  answer.textContent = 'E answer';
  mutate();
  paint();
  assert.equal(box.scrollTop, 2900, 'reuse before pushState while still following D');
  box.scrollTop = 600;
  mgr.saveConfig({enabledBuiltins: [perf]});
  await mgr.reloadAll();
  assert.equal(events.listenerCount('currententrychange'), 0);
  assert.equal(mutate, null);
  go('F');
  paint();
  assert.equal(box.scrollTop, 600, 'performance mode alone never pins');
});

test('built-in export-chat.js auto-loads full paginated infinite-scroller history, restores scroll, and cancels on close', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';
  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['export-chat.js']});

  const wc = makeVmWebContents('https://gemini.google.com/app/long-chat');
  t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });

  const {document, MiniElement, MiniText} = createMiniDomStub();
  const h = (tag, attrs = {}, children = []) => {
    const el = new MiniElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') el.className = v;
      else if (k === 'id') el.id = v;
      else el.setAttribute(k, v);
    }
    for (const c of children) {
      el.appendChild(typeof c === 'string' ? new MiniText(c) : c);
    }
    return el;
  };
  const deleteItem = h('gem-menu-item', {'data-test-id': 'delete-button'}, ['删除']);
  const gemMenu = h('gem-menu', {class: 'conversation-actions-gem-menu', role: 'menu'}, [deleteItem]);
  const convActions = h('conversation-actions-icon', {}, [gemMenu]);
  document.body.appendChild(convActions);

  const makeTurn = (idx, q, a) => h('div', {class: 'conversation-container', id: `turn-${idx}`}, [
    h('user-query', {}, [h('div', {class: 'query-text'}, [h('p', {class: 'query-text-line'}, [q])])]),
    h('model-response', {}, [h('message-content', {}, [h('div', {class: 'markdown'}, [h('p', {}, [a])])])]),
  ]);

  const sidebarScroller = h('infinite-scroller', {class: 'lr26-theme'}, [
    h('div', {class: 'loading-content-spinner-container'}, [
      h('mat-progress-spinner', {role: 'progressbar'}),
    ]),
  ]);
  sidebarScroller.scrollHeight = 1248;
  sidebarScroller.clientHeight = 718;
  sidebarScroller.scrollTop = 25;
  let sidebarScrollEvents = 0;
  sidebarScroller.addEventListener('scroll', () => { sidebarScrollEvents++; });
  document.body.appendChild(h('bard-sidenav', {}, [
    h('side-navigation-content', {}, [sidebarScroller]),
  ]));

  const scroller = h('infinite-scroller', {'data-test-id': 'chat-history-container'}, [makeTurn(3, '问题3', '回答3')]);
  scroller.scrollHeight = 1200;
  scroller.clientHeight = 600;
  scroller.scrollTop = 400;

  const chatWindowContent = h('chat-window-content', {}, [
    h('div', {id: 'chat-history'}, [scroller]),
  ]);

  let pageStep = 0;
  let cancelMode = false;
  let scrollEvents = 0;
  scroller.addEventListener('scroll', () => {
    scrollEvents++;
    if (scroller.scrollTop !== 0) return;
    if (cancelMode) {
      return;
    }
    if (pageStep === 0) {
      pageStep = 1;
      setTimeout(() => {
        scroller.insertBefore(makeTurn(2, '问题2', '回答2'), scroller.childNodes[0]);
        scroller.scrollHeight += 600;
      }, 40);
    } else if (pageStep === 1) {
      pageStep = 2;
      const bar = h('mat-progress-bar', {mode: 'indeterminate', role: 'progressbar'});
      chatWindowContent.insertBefore(bar, chatWindowContent.childNodes[0]);
      setTimeout(() => {
        bar.remove();
        scroller.insertBefore(makeTurn(1, '问题1', '回答1'), scroller.childNodes[0]);
        scroller.scrollHeight += 600;
      }, 1700);
    }
  });
  document.body.appendChild(chatWindowContent);

  const downloads = [];
  const blobs = new Map();
  let blobSeq = 0;
  const origCreate = document.createElement.bind(document);
  document.createElement = tag => {
    const el = origCreate(tag);
    if (String(tag).toLowerCase() === 'a') {
      el.onClickHook = a => downloads.push({download: a.download, content: blobs.get(a.href)});
    }
    return el;
  };

  Object.assign(wc._ctx, {
    document,
    location: {href: 'https://gemini.google.com/app/long-chat'},
    Event: class FakeEvent { constructor(type) { this.type = type; } },
    Blob: class FakeBlob { constructor(parts) { this._text = parts.join(''); } },
    URL: {
      createObjectURL(blob) { const u = `blob:exp/${++blobSeq}`; blobs.set(u, blob._text); return u; },
      revokeObjectURL(u) { blobs.delete(u); },
    },
    localStorage: {
      _m: new Map(),
      getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
      setItem(k, v) { this._m.set(k, String(v)); },
    },
  });

  await mgr.injectIntoWebContents(wc);
  const menuItem = gemMenu.querySelector('#gdu-export-menu-item');
  assert.ok(menuItem);

  // Open modal -> begins loading older pages, temporarily disables export/copy
  menuItem.click();
  const modal = document.querySelector('#gdu-export-modal');
  assert.ok(modal);
  assert.equal(modal.querySelector('.gdu-export-btn-primary').disabled, true);
  assert.equal(modal.querySelector('.gdu-export-btn-secondary').disabled, true);
  assert.match(modal.querySelector('.gdu-export-hint').textContent, /正在加载完整对话历史/);

  // Wait for 2 prepends (including slow 1700ms mat-progress-bar page) + idle retries to finish
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline && modal.querySelector('.gdu-export-btn-primary').disabled) {
    await new Promise(r => setTimeout(r, 50));
  }
  assert.equal(sidebarScrollEvents, 0, 'sidebar infinite-scroller must never be scrolled');
  assert.equal(sidebarScroller.scrollTop, 25, 'sidebar scrollTop must stay untouched');
  assert.ok(scrollEvents >= 3);
  assert.equal(modal.querySelector('.gdu-export-btn-primary').disabled, false);
  const badgesText = modal.querySelectorAll('.gdu-export-badge').map(b => b.textContent).join(' | ');
  assert.match(badgesText, /3 轮对话/);
  assert.match(badgesText, /6 条消息/);
  assert.match(modal.querySelector('.gdu-export-hint').textContent, /已自动加载全部 3 轮对话/);
  // scrollTop restored with scrollHeight delta (+1200)
  assert.equal(scroller.scrollTop, 1600);

  modal.querySelector('.gdu-export-btn-primary').click();
  assert.equal(downloads.length, 1);
  const md = downloads[0].content;
  const i1 = md.indexOf('问题1');
  const i2 = md.indexOf('问题2');
  const i3 = md.indexOf('问题3');
  assert.ok(i1 !== -1 && i2 !== -1 && i3 !== -1 && i1 < i2 && i2 < i3);

  // Closing mid-load cancels cleanly without errors
  cancelMode = true;
  menuItem.click();
  const modal2 = document.querySelector('#gdu-export-modal');
  assert.equal(modal2.querySelector('.gdu-export-btn-primary').disabled, true);
  modal2.querySelector('.gdu-export-close-btn').click();
  assert.equal(document.querySelector('#gdu-export-modal'), null);
  await new Promise(r => setTimeout(r, 120));

  // A reused SPA scroller must not receive the old conversation's scroll position.
  menuItem.click();
  await new Promise(r => setTimeout(r, 20));
  wc._ctx.location.pathname = '/app/another-chat';
  scroller.scrollTop = 73;
  await new Promise(r => setTimeout(r, 500));
  assert.equal(document.querySelector('#gdu-export-modal'), null);
  assert.equal(scroller.scrollTop, 73);
  assert.equal(downloads.length, 1);
});

test('built-in focus-input-after-voice.js restores focus & Quill caret, supports click fallback/minichat, guards overlays/SPA/reflows, and cleans up', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');

  function setupVoiceEnv(url, opts = {}) {
    const {env} = makeTempEnv(t);
    const mgr = userscripts._createManagerForTests({
      env,
      builtinDir: realBuiltinDir,
      console: {log() {}, warn() {}, error() {}},
    });
    mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['focus-input-after-voice.js']});

    const wc = makeVmWebContents(url);
    t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });

    const {document, MiniElement, MiniText} = createMiniDomStub();
    const h = (tag, attrs = {}, children = []) => {
      const el = new MiniElement(tag);
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') el.className = v;
        else if (k === 'id') el.id = v;
        else el.setAttribute(k, v);
      }
      for (const c of children) {
        el.appendChild(typeof c === 'string' ? new MiniText(c) : c);
      }
      return el;
    };

    const observers = [];
    class ScopedMutationObserver {
      constructor(cb) {
        this.cb = cb;
        this.registrations = [];
        this.disconnected = false;
        observers.push(this);
      }
      observe(target, config = {}) {
        this.disconnected = false;
        this.registrations.push({target, config});
      }
      disconnect() {
        this.registrations.length = 0;
        this.disconnected = true;
      }
    }

    function emitMutation(record) {
      const normalized = {
        type: record.type || 'childList',
        target: record.target,
        addedNodes: record.addedNodes || [],
        attributeName: record.attributeName || null,
      };
      for (const obs of observers) {
        if (obs.registrations.length === 0) continue;
        const matched = obs.registrations.some(({target, config}) => {
          if (!target) return false;
          const within = target === normalized.target || (config.subtree && target.contains?.(normalized.target));
          if (!within) return false;
          if (normalized.type === 'childList') return Boolean(config.childList);
          if (normalized.type === 'characterData') return Boolean(config.characterData);
          if (normalized.type === 'attributes') {
            if (!config.attributes) return false;
            if (Array.isArray(config.attributeFilter) && normalized.attributeName) {
              return config.attributeFilter.includes(normalized.attributeName);
            }
            return true;
          }
          return true;
        });
        if (matched) obs.cb([normalized]);
      }
    }

    function simulateDocClick(target) {
      for (const fn of [...(document._listeners.get('click') || [])]) {
        fn({target});
      }
    }

    const winListeners = new Map();
    const locationObj = {href: url};
    const selectionCalls = [];
    const selectionStub = {
      collapse(node, offset) {
        selectionCalls.push({node, offset});
      },
    };

    let resetMiniChatCb = null;
    let unsubResetMiniChatCalls = 0;
    const geminiNative = opts.withMiniChatHooks
      ? {
          onResetMiniChat(cb) {
            resetMiniChatCb = cb;
            return () => { unsubResetMiniChatCalls++; };
          },
        }
      : undefined;

    Object.assign(wc._ctx, {
      document,
      location: locationObj,
      Date,
      MutationObserver: ScopedMutationObserver,
      getSelection: () => selectionStub,
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        winListeners.get(type)?.delete(fn);
      },
      ...(geminiNative ? {geminiNative} : {}),
    });

    return {
      mgr,
      wc,
      document,
      MiniElement,
      MiniText,
      h,
      locationObj,
      observers,
      winListeners,
      selectionCalls,
      emitMutation,
      simulateDocClick,
      triggerResetMiniChat: () => resetMiniChatCb?.(),
      getUnsubResetCalls: () => unsubResetMiniChatCalls,
    };
  }

  // 1. aria-pressed start -> stop focuses Quill editor and places caret accurately (text node, trailing <p><br></p>, empty)
  {
    const env = setupVoiceEnv('https://gemini.google.com/app/voice-1');
    const {document, h, MiniText, selectionCalls, emitMutation} = env;

    const editor = h('div', {class: 'ql-editor', contenteditable: 'true'});
    let focusCount = 0;
    editor.focus = () => {
      focusCount++;
      document.activeElement = editor;
    };
    const micLabelText = new MiniText('Mic');
    const micBtn = h('button', {'aria-pressed': 'false', 'aria-label': 'Use microphone'}, [
      h('span', {}, [micLabelText]),
    ]);
    const composer = h('input-container', {}, [
      h('div', {class: 'input-area-container'}, [
        h('rich-textarea', {}, [editor]),
        h('speech-dictation-mic-button', {}, [micBtn]),
      ]),
    ]);
    document.body.appendChild(composer);
    document.activeElement = micBtn;

    await env.mgr.injectIntoWebContents(env.wc);

    // Start recording -> must NOT steal focus while recording
    micBtn.setAttribute('aria-pressed', 'true');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    t.mock.timers.tick(500);
    assert.equal(document.activeElement, micBtn);
    assert.equal(focusCount, 0);

    // Insert multi-paragraph Quill content & stop recording -> focuses editor and collapses at last text node end
    const lastText = new MiniText('dictated text');
    editor.appendChild(h('p', {}, ['First line']));
    editor.appendChild(h('p', {}, [lastText]));
    micBtn.setAttribute('aria-pressed', 'false');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    t.mock.timers.tick(30);

    assert.equal(document.activeElement, editor);
    assert.equal(focusCount, 1);
    assert.equal(selectionCalls.length, 1);
    assert.equal(selectionCalls[0].node, lastText);
    assert.equal(selectionCalls[0].offset, 'dictated text'.length);

    // Subsequent retry ticks while already focused must NOT re-focus or move selection
    t.mock.timers.tick(500);
    assert.equal(focusCount, 1);
    assert.equal(selectionCalls.length, 1);

    // Trailing <p><br></p> block element -> caret collapses inside last <p> at offset 0
    const emptyP = h('p', {}, [h('br')]);
    editor.appendChild(emptyP);
    document.activeElement = micBtn;
    micBtn.setAttribute('aria-pressed', 'true');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    micBtn.setAttribute('aria-pressed', 'false');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    t.mock.timers.tick(30);
    assert.equal(document.activeElement, editor);
    assert.equal(selectionCalls.at(-1).node, emptyP);
    assert.equal(selectionCalls.at(-1).offset, 0);

    // Empty editor fallback -> caret collapses at (editor, 0)
    editor.childNodes = [];
    document.activeElement = micBtn;
    micBtn.setAttribute('aria-pressed', 'true');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    micBtn.setAttribute('aria-pressed', 'false');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    t.mock.timers.tick(30);
    assert.equal(document.activeElement, editor);
    assert.equal(selectionCalls.at(-1).node, editor);
    assert.equal(selectionCalls.at(-1).offset, 0);

    // Overlapping stopped batches clear previous retry timers before scheduling new batch
    document.activeElement = micBtn;
    micBtn.setAttribute('aria-pressed', 'true');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    micBtn.setAttribute('aria-pressed', 'false');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40); // batch 1 scheduled at +30/+180/+400
    const beforeOverlap = focusCount;
    // Immediately restart and stop again before batch 1's 30ms fires
    micBtn.setAttribute('aria-pressed', 'true');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    assert.equal(focusCount, beforeOverlap, 'restarting recording must cancel pending retries');
    micBtn.setAttribute('aria-pressed', 'false');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    t.mock.timers.tick(30);
    assert.equal(focusCount, beforeOverlap + 1);

    // 1b. Textarea composer + aria-label listening indicator -> calls setSelectionRange at value end
    const taEnv = setupVoiceEnv('https://gemini.google.com/app/voice-textarea');
    const ta = taEnv.h('textarea');
    ta.value = '';
    let selectionRange = null;
    ta.focus = () => { taEnv.document.activeElement = ta; };
    ta.setSelectionRange = (start, end) => { selectionRange = [start, end]; };
    const taMic = taEnv.h('button', {'aria-label': 'Use microphone'});
    taEnv.document.body.appendChild(taEnv.h('input-area', {}, [
      taEnv.h('rich-textarea', {}, [ta]),
      taMic,
    ]));
    taEnv.document.activeElement = taMic;
    await taEnv.mgr.injectIntoWebContents(taEnv.wc);
    taMic.setAttribute('aria-label', 'Stop dictation');
    taEnv.emitMutation({type: 'attributes', target: taMic, attributeName: 'aria-label'});
    t.mock.timers.tick(40);
    ta.value = 'spoken textarea prompt';
    taMic.setAttribute('aria-label', 'Use microphone');
    taEnv.emitMutation({type: 'attributes', target: taMic, attributeName: 'aria-label'});
    t.mock.timers.tick(40);
    t.mock.timers.tick(30);
    assert.equal(taEnv.document.activeElement, ta);
    assert.deepEqual(selectionRange, [ta.value.length, ta.value.length]);
  }

  // 2. onClick with Text node inside aria-label mic button (micSelector) + delayed text insertion + expiry
  {
    const env = setupVoiceEnv('https://gemini.google.com/app/voice-click');
    const {document, h, MiniText, selectionCalls, emitMutation, simulateDocClick} = env;

    const editor = h('div', {class: 'ql-editor', contenteditable: 'true'});
    editor.focus = () => { document.activeElement = editor; };
    const textTarget = new MiniText('Voice');
    // Matched ONLY by MIC_SELECTOR (`button[aria-label*="micro" i]`), not MIC_CONTROLS
    const ariaMicBtn = h('button', {'aria-label': 'Start Microphone Dictation'}, [
      h('span', {}, [textTarget]),
    ]);
    const composer = h('input-area', {}, [
      h('rich-textarea', {}, [editor]),
      ariaMicBtn,
    ]);
    document.body.appendChild(composer);
    document.activeElement = document.body;

    await env.mgr.injectIntoWebContents(env.wc);

    // Without mic interaction, delayed text insertion must NOT steal focus
    const nonMicText = new MiniText('background text');
    editor.appendChild(h('p', {}, [nonMicText]));
    emitMutation({type: 'childList', target: editor, addedNodes: [editor.childNodes[0]]});
    t.mock.timers.tick(40);
    t.mock.timers.tick(500);
    assert.equal(document.activeElement, document.body, 'text change without recent mic interaction must not steal focus');

    // Click Text node inside aria-label mic button -> baseline syncs existing text, opens recent mic window
    simulateDocClick(textTarget);
    t.mock.timers.tick(40);
    t.mock.timers.tick(200);
    assert.equal(document.activeElement, document.body, 'clicking mic alone must not immediately steal focus from baseline text');

    // Delayed transcript arrives without any aria-pressed transition -> focuses after debounce + settle
    const dictatedNode = new MiniText(' dictated words');
    editor.childNodes[0].appendChild(dictatedNode);
    emitMutation({type: 'childList', target: editor.childNodes[0], addedNodes: [dictatedNode]});
    t.mock.timers.tick(40);
    t.mock.timers.tick(150);
    assert.equal(document.activeElement, editor);
    assert.equal(selectionCalls.at(-1).node, dictatedNode);
    assert.equal(selectionCalls.at(-1).offset, ' dictated words'.length);

    // After recent-mic window expires (> 30s), subsequent text insertion without mic must NOT steal focus
    document.activeElement = document.body;
    t.mock.timers.tick(31000);
    const lateNode = new MiniText(' late text');
    editor.childNodes[0].appendChild(lateNode);
    emitMutation({type: 'childList', target: editor.childNodes[0], addedNodes: [lateNode]});
    t.mock.timers.tick(40);
    t.mock.timers.tick(500);
    assert.equal(document.activeElement, document.body, 'expired mic interaction window must not trigger fallback focus');
  }

  // 3. Mini Chat surface + onResetMiniChat guard & unsubscribe
  {
    const env = setupVoiceEnv('https://gemini.google.com/u/0/mini', {withMiniChatHooks: true});
    const {document, h, MiniText, selectionCalls, emitMutation, simulateDocClick} = env;

    const editor = h('div', {class: 'ql-editor', contenteditable: 'true'});
    editor.focus = () => { document.activeElement = editor; };
    const micBtn = h('button', {'data-test-id': 'mini-mic-button', 'aria-pressed': 'false'});
    document.body.appendChild(h('input-area', {}, [
      h('rich-textarea', {}, [editor]),
      micBtn,
    ]));
    document.activeElement = micBtn;

    await env.mgr.injectIntoWebContents(env.wc);

    micBtn.setAttribute('aria-pressed', 'true');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);

    const miniText = new MiniText('mini chat prompt');
    editor.appendChild(h('p', {}, [miniText]));
    micBtn.setAttribute('aria-pressed', 'false');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    t.mock.timers.tick(30);

    assert.equal(document.activeElement, editor);
    assert.equal(selectionCalls.at(-1).node, miniText);
    assert.equal(selectionCalls.at(-1).offset, 'mini chat prompt'.length);

    // Mini Chat reset clears recent mic context so post-reset text does not steal focus
    simulateDocClick(micBtn);
    t.mock.timers.tick(40);
    document.activeElement = document.body;
    env.triggerResetMiniChat();
    editor.appendChild(h('p', {}, ['reset draft']));
    emitMutation({type: 'childList', target: editor, addedNodes: [editor.childNodes.at(-1)]});
    t.mock.timers.tick(40);
    t.mock.timers.tick(300);
    assert.equal(document.activeElement, document.body);

    env.wc._window.__geminiUserscripts.cleanupAll();
    assert.equal(env.getUnsubResetCalls(), 1);
  }

  // 4. Focus guards: other inputs, dialog, mat-dialog-container, gdu-* overlay, [role="menu"], .cdk-overlay-pane
  {
    const env = setupVoiceEnv('https://gemini.google.com/app/voice-guards');
    const {document, h, emitMutation} = env;

    const editor = h('div', {class: 'ql-editor', contenteditable: 'true'});
    editor.focus = () => { document.activeElement = editor; };
    const micBtn = h('button', {'aria-pressed': 'false'});
    document.body.appendChild(h('input-area', {}, [
      h('rich-textarea', {}, [editor]),
      h('speech-dictation-mic-button', {}, [micBtn]),
    ]));

    const otherInput = h('input');
    const dialogBtn = h('button', {}, ['Confirm']);
    const dialog = h('div', {role: 'dialog'}, [dialogBtn]);
    const matDialogBtn = h('button', {}, ['Close']);
    const matDialog = h('mat-dialog-container', {}, [matDialogBtn]);
    const gduBtn = h('button', {}, ['Export']);
    const gduModal = h('div', {id: 'gdu-export-modal'}, [gduBtn]);
    const menuItemBtn = h('button', {role: 'menuitem'}, ['Rename']);
    const menu = h('gem-menu', {role: 'menu'}, [menuItemBtn]);
    const overlayBtn = h('button', {}, ['Overlay action']);
    const overlayPane = h('div', {class: 'cdk-overlay-pane'}, [overlayBtn]);

    for (const el of [otherInput, dialog, matDialog, gduModal, menu, overlayPane]) {
      document.body.appendChild(el);
    }

    await env.mgr.injectIntoWebContents(env.wc);

    for (const [label, blockedEl] of [
      ['other input', otherInput],
      ['role=dialog', dialogBtn],
      ['mat-dialog-container', matDialogBtn],
      ['gdu-* modal', gduBtn],
      ['role=menu', menuItemBtn],
      ['cdk-overlay-pane', overlayBtn],
    ]) {
      document.activeElement = blockedEl;
      micBtn.setAttribute('aria-pressed', 'true');
      emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
      t.mock.timers.tick(40);
      editor.textContent = `dictated while in ${label}`;
      micBtn.setAttribute('aria-pressed', 'false');
      emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
      t.mock.timers.tick(40);
      t.mock.timers.tick(500);
      assert.equal(document.activeElement, blockedEl, `must not steal focus from ${label}`);
    }

    // Positive control: once focus returns to body, stop transition DOES focus editor
    document.activeElement = document.body;
    micBtn.setAttribute('aria-pressed', 'true');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    micBtn.setAttribute('aria-pressed', 'false');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    t.mock.timers.tick(30);
    assert.equal(document.activeElement, editor, 'positive control: unblocked focus should move to editor');
  }

  // 5. SPA conversation-switch draft non-stealing guard (reused rich-textarea DOM)
  {
    const env = setupVoiceEnv('https://gemini.google.com/app/chat-a');
    const {document, h, MiniText, locationObj, emitMutation, simulateDocClick} = env;

    const editor = h('div', {class: 'ql-editor', contenteditable: 'true'});
    editor.focus = () => { document.activeElement = editor; };
    const micBtn = h('button', {'aria-label': 'Use microphone'});
    const composer = h('input-area', {}, [
      h('rich-textarea', {}, [editor]),
      h('speech-dictation-mic-button', {}, [micBtn]),
    ]);
    const chatBLink = h('a', {href: '/app/chat-b'}, ['Chat B with draft']);
    const sidebar = h('bard-sidenav', {}, [chatBLink]);
    document.body.appendChild(sidebar);
    document.body.appendChild(composer);

    await env.mgr.injectIntoWebContents(env.wc);

    // Even if user recently clicked mic on Chat A, switching to Chat B via sidebar must NOT steal focus
    simulateDocClick(micBtn);
    t.mock.timers.tick(40);

    document.activeElement = chatBLink;
    simulateDocClick(chatBLink);
    locationObj.href = 'https://gemini.google.com/app/chat-b';

    // Gemini reuses the same editor DOM node and hydrates Chat B's saved draft
    const draftP = h('p', {}, ['Saved draft from chat B']);
    editor.appendChild(draftP);
    emitMutation({type: 'childList', target: editor, addedNodes: [draftP]});
    t.mock.timers.tick(40);
    t.mock.timers.tick(500);
    assert.equal(document.activeElement, chatBLink, 'switching to conversation with existing draft must not steal sidebar focus');

    // Switching again to Chat C (without clicking sidebar link, e.g. pushState/popstate) + late draft hydration
    const chatCLink = h('a', {href: '/app/chat-c'}, ['Chat C']);
    sidebar.appendChild(chatCLink);
    document.activeElement = chatCLink;
    locationObj.href = 'https://gemini.google.com/app/chat-c';
    const draftC = h('p', {}, ['Chat C longer existing draft content']);
    editor.appendChild(draftC);
    emitMutation({type: 'childList', target: editor, addedNodes: [draftC]});
    t.mock.timers.tick(40);
    t.mock.timers.tick(500);
    assert.equal(document.activeElement, chatCLink, 'route-change draft hydration must not steal focus');

    // Clicking mic AFTER arriving on Chat C still enables fallback focus on Chat C
    simulateDocClick(micBtn);
    t.mock.timers.tick(40);
    document.activeElement = document.body;
    const newSpeech = new MiniText(' new speech on chat C');
    draftC.appendChild(newSpeech);
    emitMutation({type: 'childList', target: draftC, addedNodes: [newSpeech]});
    t.mock.timers.tick(40);
    t.mock.timers.tick(150);
    assert.equal(document.activeElement, editor, 'mic click after route change should still focus on dictated text');
  }

  // 6. Performance guard: zero querySelectorAll / getBoundingClientRect / innerText during streaming & typing
  {
    const env = setupVoiceEnv('https://gemini.google.com/app/voice-perf');
    const {document, h, MiniText, emitMutation} = env;

    const pNode = h('p', {}, [new MiniText('initial')]);
    const editor = h('div', {class: 'ql-editor', contenteditable: 'true'}, [pNode]);
    editor.focus = () => { document.activeElement = editor; };

    let innerTextReads = 0;
    Object.defineProperty(editor, 'innerText', {
      configurable: true,
      get() {
        innerTextReads++;
        return editor.textContent;
      },
    });

    let rectCalls = 0;
    const origEditorRect = editor.getBoundingClientRect.bind(editor);
    editor.getBoundingClientRect = () => {
      rectCalls++;
      return origEditorRect();
    };

    const micBtn = h('button', {'aria-pressed': 'false', 'aria-label': 'Use microphone'});
    const origMicRect = micBtn.getBoundingClientRect.bind(micBtn);
    micBtn.getBoundingClientRect = () => {
      rectCalls++;
      return origMicRect();
    };

    const sendBtn = h('button', {class: 'send-button'}, ['Send']);
    const composer = h('input-container', {}, [
      h('div', {class: 'input-area-container'}, [
        h('rich-textarea', {}, [editor]),
        h('speech-dictation-mic-button', {}, [micBtn]),
        sendBtn,
      ]),
    ]);
    const streamMarkdown = h('div', {class: 'markdown'}, [h('p', {}, ['Thinking...'])]);
    const modelResponse = h('model-response', {}, [h('message-content', {}, [streamMarkdown])]);
    document.body.appendChild(modelResponse);
    document.body.appendChild(composer);
    document.activeElement = document.body;

    let docQsaCalls = 0;
    const origDocQsa = document.querySelectorAll.bind(document);
    document.querySelectorAll = sel => {
      docQsaCalls++;
      return origDocQsa(sel);
    };
    let composerQsaCalls = 0;
    const origComposerQsa = composer.querySelectorAll.bind(composer);
    composer.querySelectorAll = sel => {
      composerQsaCalls++;
      return origComposerQsa(sel);
    };

    await env.mgr.injectIntoWebContents(env.wc);
    assert.equal(innerTextReads, 0, 'script must never read layout-forcing innerText');

    // Reset counters after one-time initialization
    docQsaCalls = 0;
    composerQsaCalls = 0;
    rectCalls = 0;

    // 6a. Simulate 30 streaming response mutations outside composer (childList, characterData, class attr)
    for (let i = 0; i < 30; i++) {
      const chunk = h('span', {class: `chunk-${i}`}, [`tok-${i} `]);
      streamMarkdown.appendChild(chunk);
      emitMutation({type: 'childList', target: streamMarkdown, addedNodes: [chunk]});
      emitMutation({type: 'characterData', target: chunk.childNodes[0]});
      emitMutation({type: 'attributes', target: chunk, attributeName: 'class'});
    }
    t.mock.timers.tick(40);
    t.mock.timers.tick(500);
    assert.equal(docQsaCalls, 0, 'streaming mutations must not call document.querySelectorAll');
    assert.equal(composerQsaCalls, 0, 'streaming mutations must not scan composer');
    assert.equal(rectCalls, 0, 'streaming mutations must not call getBoundingClientRect');
    assert.equal(innerTextReads, 0, 'streaming mutations must not read innerText');

    // 6b. Simulate normal user typing inside focused editor (plus Send button class toggle)
    document.activeElement = editor;
    const textNode = pNode.childNodes[0];
    for (let i = 0; i < 20; i++) {
      textNode.nodeValue += 'a';
      emitMutation({type: 'characterData', target: textNode});
      sendBtn.className = i % 2 === 0 ? 'send-button active' : 'send-button';
      emitMutation({type: 'attributes', target: sendBtn, attributeName: 'class'});
    }
    t.mock.timers.tick(40);
    t.mock.timers.tick(500);
    assert.equal(docQsaCalls, 0, 'typing in focused editor must not call document.querySelectorAll');
    assert.equal(composerQsaCalls, 0, 'typing in focused editor must not call composer.querySelectorAll');
    assert.equal(rectCalls, 0, 'typing in focused editor must not call getBoundingClientRect');
    assert.equal(innerTextReads, 0, 'typing in focused editor must not read innerText');

    // 6c. Typing inside focused editor right after a mic click STILL causes zero reflows
    env.simulateDocClick(micBtn);
    t.mock.timers.tick(40);
    docQsaCalls = 0;
    composerQsaCalls = 0;
    rectCalls = 0;
    document.activeElement = editor;
    for (let i = 0; i < 10; i++) {
      textNode.nodeValue += 'b';
      emitMutation({type: 'characterData', target: textNode});
    }
    t.mock.timers.tick(40);
    t.mock.timers.tick(500);
    assert.equal(docQsaCalls, 0, 'post-mic typing in focused editor must not call document.querySelectorAll');
    assert.equal(composerQsaCalls, 0, 'post-mic typing in focused editor must not call composer.querySelectorAll');
    assert.equal(rectCalls, 0, 'post-mic typing in focused editor must not call getBoundingClientRect');
    assert.equal(innerTextReads, 0, 'post-mic typing in focused editor must not read innerText');
  }

  // 7. Full cleanup disconnects all observers, removes listeners, and cancels pending retries
  {
    const env = setupVoiceEnv('https://gemini.google.com/app/voice-cleanup', {withMiniChatHooks: true});
    const {document, h, observers, winListeners, emitMutation, simulateDocClick} = env;

    const editor = h('div', {class: 'ql-editor', contenteditable: 'true'});
    editor.focus = () => { document.activeElement = editor; };
    const micBtn = h('button', {'aria-pressed': 'false'});
    document.body.appendChild(h('input-area', {}, [
      h('rich-textarea', {}, [editor]),
      h('speech-dictation-mic-button', {}, [micBtn]),
    ]));
    document.activeElement = micBtn;

    await env.mgr.injectIntoWebContents(env.wc);
    assert.ok(observers.length >= 1);
    assert.equal(document._listeners.get('click')?.size || 0, 1);
    assert.equal(winListeners.get('popstate')?.size || 0, 1);

    // Trigger pending retry batch, then cleanup before retries fire
    micBtn.setAttribute('aria-pressed', 'true');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    micBtn.setAttribute('aria-pressed', 'false');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);

    env.wc._window.__geminiUserscripts.cleanupAll();
    t.mock.timers.tick(1000);

    assert.equal(document.activeElement, micBtn, 'cleanup must cancel pending retry timers');
    assert.ok(observers.every(o => o.disconnected), 'cleanup must disconnect all MutationObservers');
    assert.equal(document._listeners.get('click')?.size || 0, 0, 'cleanup must remove click listener');
    assert.equal(winListeners.get('popstate')?.size || 0, 0, 'cleanup must remove popstate listener');
    assert.equal(env.getUnsubResetCalls(), 1, 'cleanup must unsubscribe onResetMiniChat');

    // Post-cleanup click / mutation must be a safe no-op
    simulateDocClick(micBtn);
    t.mock.timers.tick(500);
    assert.equal(document.activeElement, micBtn);
  }
});
