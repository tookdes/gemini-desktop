// SPDX-License-Identifier: MIT
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const enhance = require('./enhance.cjs');
const throttle = require('./throttle.cjs');

const LINUX_PATH = path.join(__dirname, '..', 'gemini-desktop-bin', 'linux-userscripts.cjs');
const SILENT = {log() {}, warn() {}, error() {}};

const BUILTIN_FILES = {
  'wide-chat.js': '// @name Full-Width Chat\n// @name:zh-CN 聊天界面全宽显示\nconsole.log("wide");\n',
  'export-chat.js': '// @name Export Conversation\n// @name:zh-CN 导出对话\nconsole.log("export");\n',
  'default-tasks-mode.js': '// @name Default to Tasks Mode\n// @target all\n',
  'batch-delete-chats.js': '// @name Multi-select Conversations\n// @name:zh-CN 多选会话并批量删除\n// @target main\n',
  'auto-allow-actions.js': '// @name Auto Allow Actions\n// @name:zh-CN 自动允许全部操作\nconsole.log("auto");\n',
};

function makeEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-enhance-test-'));
  const userDataDir = path.join(root, 'userData');
  const builtinDir = path.join(root, 'userscripts');
  fs.mkdirSync(userDataDir, {recursive: true});
  fs.mkdirSync(builtinDir, {recursive: true});
  for (const [name, body] of Object.entries(BUILTIN_FILES)) {
    fs.writeFileSync(path.join(builtinDir, name), body, 'utf8');
  }
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return {root, userDataDir, builtinDir};
}

function makeFakeElectron(t, overrides = {}) {
  const app = new EventEmitter();
  app.getPath = key => (key === 'userData' ? overrides.userDataDir || '/tmp/ud' : '/tmp');
  app.setPath = () => {};
  app.getLocale = () => overrides.locale || 'zh_CN';
  app.commandLine = {
    hasSwitch: () => false,
    getSwitchValue: () => '',
    appendSwitch: () => {},
  };
  app.whenReady = () => Promise.resolve();

  const openedPaths = [];
  const shell = {
    async openPath(p) {
      openedPaths.push(p);
      return '';
    },
  };

  const dialogCalls = [];
  const dialogState = {response: 0};
  const dialog = {
    async showMessageBox(...args) {
      const options = args.length > 1 ? args[1] : args[0];
      dialogCalls.push({args, options});
      return {response: dialogState.response};
    },
  };

  const registeredShortcuts = [];
  const unregisteredShortcuts = [];
  const globalShortcut = {
    register(acc, fn) {
      registeredShortcuts.push({acc, fn});
      return true;
    },
    isRegistered: () => false,
    unregister(acc) {
      unregisteredShortcuts.push(acc);
    },
    unregisterAll() {},
  };

  const electron = {
    app,
    shell,
    dialog,
    globalShortcut,
    BrowserWindow: {getFocusedWindow: () => null, getAllWindows: () => []},
  };
  return {electron, app, shell, dialog, dialogCalls, dialogState, registeredShortcuts, unregisteredShortcuts, openedPaths};
}

function makeFakeSpawn() {
  const calls = [];
  function spawn(cmd, args, opts) {
    calls.push({cmd, args, opts});
    const emitter = new EventEmitter();
    emitter.unref = () => {};
    process.nextTick(() => emitter.emit('spawn'));
    return emitter;
  }
  return {spawn, calls};
}

function installWith(env, fake, extraOptions = {}) {
  return enhance.install(fake.electron, Object.assign({
    userscriptsPath: LINUX_PATH,
    userDataDir: env.userDataDir,
    builtinDir: env.builtinDir,
    env: {},
    argv: [],
    logger: SILENT,
    platform: 'win32',
    locale: 'zh',
  }, extraOptions));
}

async function waitFor(fn, timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true;
    await new Promise(r => setTimeout(r, 15));
  }
  return false;
}

// ---------------------------------------------------------------------------
// install / first-run defaults
// ---------------------------------------------------------------------------

test('install seeds first-run config (full-width + export on, auto-allow off) in userData', t => {
  const env = makeEnv(t);
  const fake = makeFakeElectron(t);
  const manager = installWith(env, fake);
  t.after(() => manager.uninstall());

  assert.equal(typeof manager.registerSettingsIpc, 'function', 'exposes registerSettingsIpc');
  assert.equal(typeof manager.buildContextMenuItems, 'function');
  assert.equal(typeof manager.toggleAutoAllow, 'function');

  const configFile = path.join(env.userDataDir, 'gemini-userscripts', 'userscripts.json');
  assert.equal(fs.existsSync(configFile), true, 'config is created under userData');
  assert.equal(manager.installOptions.seededFirstRun, true);

  const cfg = manager.getConfig();
  assert.deepEqual(cfg.enabledBuiltins.slice().sort(), ['export-chat.js', 'wide-chat.js']);
  assert.equal(cfg.enabledBuiltins.includes('auto-allow-actions.js'), false);
  assert.equal(cfg.enabled, false, 'custom userscripts master stays off');
  assert.equal(cfg.autoReload, true);

  const onDisk = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.deepEqual(onDisk.enabledBuiltins.slice().sort(), ['export-chat.js', 'wide-chat.js']);

  // Re-installing must not overwrite an existing config.
  fs.writeFileSync(configFile, JSON.stringify({enabled: true, enabledBuiltins: ['auto-allow-actions.js']}, null, 2));
  const fake2 = makeFakeElectron(t);
  const manager2 = installWith(env, fake2);
  t.after(() => manager2.uninstall());
  assert.equal(manager2.installOptions.seededFirstRun, false);
  assert.deepEqual(manager2.getConfig().enabledBuiltins, ['auto-allow-actions.js']);
});

test('config directory is independent from the Linux XDG default', t => {
  const env = makeEnv(t);
  const fake = makeFakeElectron(t);
  const manager = installWith(env, fake, {env: {XDG_CONFIG_HOME: path.join(env.root, 'xdg')}});
  t.after(() => manager.uninstall());
  const configFile = manager.userscriptsConfigFile();
  assert.ok(configFile.startsWith(env.userDataDir), 'config lives under userData');
  assert.equal(configFile.includes('xdg'), false);
  assert.equal(manager.userscriptsDir().startsWith(env.userDataDir), true);
});

// ---------------------------------------------------------------------------
// context menu
// ---------------------------------------------------------------------------

test('buildContextMenuItems returns a Chinese submenu reflecting builtin state', async t => {
  const env = makeEnv(t);
  const fake = makeFakeElectron(t);
  const manager = installWith(env, fake);
  t.after(() => manager.uninstall());

  const snapshot = manager.getMenuSnapshot();
  const byFile = new Map(snapshot.builtins.map(b => [b.filename, b.enabled]));
  assert.equal(byFile.get('wide-chat.js'), true);
  assert.equal(byFile.get('export-chat.js'), true);
  assert.equal(byFile.get('auto-allow-actions.js'), false);
  assert.equal(byFile.get('default-tasks-mode.js'), false);
  assert.equal(byFile.get('batch-delete-chats.js'), false);

  const reloads = [];
  const devtools = [];
  const inspected = [];
  const wc = {
    reloadIgnoringCache: () => reloads.push(1),
    reload: () => {},
    isDevToolsOpened: () => false,
    openDevTools: opts => devtools.push(opts),
    inspectElement: (x, y) => inspected.push([x, y]),
  };

  const items = manager.buildContextMenuItems({webContents: wc, params: {x: 12, y: 34}});
  assert.equal(Array.isArray(items), true);
  assert.equal(items[0].type, 'separator');
  assert.equal(items[1].label, 'Gemini 脚本增强');
  const submenu = items[1].submenu;
  const labels = submenu.map(i => i.label).filter(Boolean);
  assert.ok(labels.includes('聊天界面全宽显示'));
  assert.ok(labels.includes('导出对话'));
  assert.ok(labels.some(l => l.startsWith('自动允许全部操作（有风险）：') && l.endsWith('已关闭')));
  assert.ok(labels.includes('安全模式（暂停全部脚本）'));
  assert.ok(labels.includes('检查元素'));
  assert.ok(labels.includes('打开开发者工具'));
  assert.ok(labels.includes('刷新页面'));

  const tasks = submenu.find(i => i.label === '默认使用任务模式');
  assert.equal(tasks.type, 'checkbox');
  assert.equal(tasks.checked, false);
  tasks.click({checked: true});
  assert.ok(await waitFor(() => manager.getConfig().enabledBuiltins.includes('default-tasks-mode.js')));
  const batch = submenu.find(i => i.label === '多选会话并批量删除');
  assert.equal(batch.type, 'checkbox');
  assert.equal(batch.checked, false);
  batch.click({checked: true});
  assert.ok(await waitFor(() => manager.getConfig().enabledBuiltins.includes('batch-delete-chats.js')));
  assert.equal(manager.getConfig().enabledBuiltins.includes('auto-allow-actions.js'), false);

  // width is a checkbox item seeded as checked
  const wideItem = submenu.find(i => i.label === '聊天界面全宽显示');
  assert.equal(wideItem.type, 'checkbox');
  assert.equal(wideItem.checked, true);

  // Toggling the checkbox off (Electron flips checked before click) disables it.
  wideItem.click({checked: false});
  assert.equal(
    await waitFor(() => manager.getConfig().enabledBuiltins.includes('wide-chat.js') === false),
    true,
    'wide-chat disabled through menu',
  );

  // Devtools + refresh items call the supplied webContents.
  submenu.find(i => i.label === '检查元素').click();
  assert.deepEqual(devtools, [{mode: 'detach'}]);
  assert.deepEqual(inspected, [[12, 34]]);
  submenu.find(i => i.label === '刷新页面').click();
  assert.equal(reloads.length, 1);

  // flat mode returns items without the wrapping group
  const flat = manager.buildContextMenuItems({webContents: wc, flat: true});
  assert.ok(flat.some(i => i.label === '导出对话'));
  assert.equal(flat.some(i => i.label === 'Gemini 脚本增强'), false);
});

// ---------------------------------------------------------------------------
// auto-allow hotkey / confirmation
// ---------------------------------------------------------------------------

test('toggleAutoAllow requires a Chinese risk confirmation before enabling', async t => {
  const env = makeEnv(t);
  const fake = makeFakeElectron(t);
  const manager = installWith(env, fake);
  t.after(() => manager.uninstall());

  // Cancel path
  fake.dialogState.response = 0;
  const beforeCalls = fake.dialogCalls.length;
  const cancelled = await manager.toggleAutoAllow();
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.enabled, false);
  assert.equal(manager.getConfig().enabledBuiltins.includes('auto-allow-actions.js'), false);
  assert.equal(fake.dialogCalls.length, beforeCalls + 1);
  const opts = fake.dialogCalls[fake.dialogCalls.length - 1].options;
  assert.equal(opts.type, 'warning');
  assert.match(opts.message, /自动允许全部操作/);
  assert.match(opts.detail, /风险/);
  assert.deepEqual(opts.buttons, ['取消', '我已知晓风险，仍然启用']);
  assert.equal(opts.defaultId, 0);

  // Confirm path
  fake.dialogState.response = 1;
  const enabled = await manager.toggleAutoAllow();
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.cancelled, false);
  assert.equal(manager.getConfig().enabledBuiltins.includes('auto-allow-actions.js'), true);

  // Disabling does not require confirmation.
  const callsBeforeDisable = fake.dialogCalls.length;
  const disabled = await manager.toggleAutoAllow();
  assert.equal(disabled.enabled, false);
  assert.equal(fake.dialogCalls.length, callsBeforeDisable, 'no confirm dialog when disabling');
});

test('Ctrl+Alt+Y is registered after app ready and toggles auto-allow', async t => {
  const env = makeEnv(t);
  const fake = makeFakeElectron(t);
  const manager = installWith(env, fake);
  t.after(() => manager.uninstall());

  assert.equal(await waitFor(() => fake.registeredShortcuts.length > 0), true, 'hotkey registered');
  const hotkey = fake.registeredShortcuts.find(s => s.acc === 'Control+Alt+Y');
  assert.ok(hotkey, 'Control+Alt+Y accelerator used');

  fake.dialogState.response = 1;
  hotkey.fn();
  assert.equal(
    await waitFor(() => manager.getConfig().enabledBuiltins.includes('auto-allow-actions.js')),
    true,
    'hotkey enables auto-allow after confirmation',
  );
});

// ---------------------------------------------------------------------------
// safe .js opening
// ---------------------------------------------------------------------------

test('opening a .js userscript uses a text editor, never shell.openPath', async t => {
  const env = makeEnv(t);
  const fake = makeFakeElectron(t);
  const spawn = makeFakeSpawn();
  const manager = installWith(env, fake, {spawn: spawn.spawn});
  t.after(() => manager.uninstall());

  fs.mkdirSync(manager.userscriptsDir(), {recursive: true});
  const scriptPath = path.join(manager.userscriptsDir(), 'custom-note.js');
  fs.writeFileSync(scriptPath, 'console.log(1);\n', 'utf8');

  const handlers = new Map();
  manager.registerSettingsIpc({handleIpc(channel, fn) { handlers.set(channel, fn); }}, () => true);

  const openRes = await handlers.get('settings:open-userscript-file')({}, 'custom-note.js');
  assert.equal(openRes.ok, true);
  assert.equal(fake.openedPaths.includes(scriptPath), false, '.js must not reach shell.openPath');
  const spawnCall = spawn.calls.find(c => c.args && c.args[0] === scriptPath);
  assert.ok(spawnCall, 'editor launched with the script path');
  assert.equal(spawnCall.cmd, 'notepad.exe');
  assert.equal(spawnCall.opts.detached, true);

  // Opening the folder still delegates to the real shell (Explorer).
  const folderRes = await handlers.get('settings:open-userscripts-folder')({});
  assert.equal(folderRes.ok, true);
  assert.ok(fake.openedPaths.includes(manager.userscriptsDir()));

  // Path traversal stays rejected by the manager.
  const bad = await handlers.get('settings:open-userscript-file')({}, '../escape.js');
  assert.equal(bad.ok, false);
});

test('createSafeOpenPath routes non-js through the real shell and .js through the editor', async () => {
  const calls = [];
  const spawn = (cmd, args) => {
    calls.push({cmd, args});
    const emitter = new EventEmitter();
    emitter.unref = () => {};
    process.nextTick(() => emitter.emit('spawn'));
    return emitter;
  };
  const opened = [];
  const realShell = {openPath: async p => { opened.push(p); return ''; }};
  const fakeFs = {statSync: () => ({isFile: () => true})};
  const safeOpen = enhance._internal.createSafeOpenPath({
    realShell,
    spawn,
    fs: fakeFs,
    logger: SILENT,
    editor: 'notepad.exe',
    platform: 'win32',
  });

  assert.equal(await safeOpen('/tmp/readme.txt'), '');
  assert.deepEqual(opened, ['/tmp/readme.txt']);
  assert.equal(calls.length, 0);

  assert.equal(await safeOpen('/tmp/evil.js'), '');
  assert.deepEqual(calls, [{cmd: 'notepad.exe', args: ['/tmp/evil.js']}]);
  assert.deepEqual(opened, ['/tmp/readme.txt'], 'shell never opens the .js');
});

// ---------------------------------------------------------------------------
// session safe mode
// ---------------------------------------------------------------------------

test('session safe mode pauses and restores all scripts', async t => {
  const env = makeEnv(t);
  const fake = makeFakeElectron(t);
  const manager = installWith(env, fake);
  t.after(() => manager.uninstall());

  const initial = manager.getConfig().enabledBuiltins.slice().sort();
  assert.deepEqual(initial, ['export-chat.js', 'wide-chat.js']);

  const on = await manager.setSafeMode(true);
  assert.equal(on.active, true);
  assert.equal(manager.isSessionSafeMode(), true);
  assert.deepEqual(manager.getConfig().enabledBuiltins, []);

  // Menu now offers to leave safe mode.
  const items = manager.buildContextMenuItems({flat: true});
  assert.ok(items.some(i => i.label === '退出安全模式（恢复全部脚本）'));

  const off = await manager.setSafeMode(false);
  assert.equal(off.active, false);
  assert.deepEqual(manager.getConfig().enabledBuiltins.slice().sort(), ['export-chat.js', 'wide-chat.js']);
});

// ---------------------------------------------------------------------------
// render throttle (ported from linux.cjs)
// ---------------------------------------------------------------------------

function createFakePageContext() {
  const docListeners = new Map();
  const appended = [];
  const classSet = new Set();
  const rootEl = {
    classList: {
      toggle(cls, force) {
        if (force === undefined) {
          if (classSet.has(cls)) classSet.delete(cls);
          else classSet.add(cls);
          return classSet.has(cls);
        }
        if (force) classSet.add(cls);
        else classSet.delete(cls);
        return Boolean(force);
      },
      contains: cls => classSet.has(cls),
    },
  };
  const document = {
    hidden: false,
    documentElement: rootEl,
    head: {appendChild: node => { appended.push(node); return node; }},
    getElementById: id => appended.find(n => n.id === id) || null,
    createElement: tag => ({tagName: tag.toUpperCase(), id: '', textContent: ''}),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    dispatchVisibilityChange(hidden) {
      document.hidden = Boolean(hidden);
      for (const fn of docListeners.get('visibilitychange') || []) fn();
    },
  };
  let nativeSeq = 0;
  const nativeCallbacks = new Map();
  const win = {
    setTimeout,
    clearTimeout,
    console: SILENT,
    performance: {now: () => Date.now()},
    document,
    requestAnimationFrame(cb) {
      const id = ++nativeSeq;
      nativeCallbacks.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      nativeCallbacks.delete(id);
    },
  };
  win.window = win;
  const ctx = vm.createContext(win);
  const flushNative = (ts = 100) => {
    const batch = Array.from(nativeCallbacks.entries());
    nativeCallbacks.clear();
    for (const [, cb] of batch) cb(ts);
    return batch.length;
  };
  return {win, ctx, document, appended, nativeCallbacks, flushNative};
}

test('throttle bootstrap is idempotent, passes focused frames, throttles unfocused frames', async t => {
  const {win, ctx, document: doc, appended, nativeCallbacks, flushNative} = createFakePageContext();
  const bootstrap = throttle.buildRenderThrottleBootstrap(40);
  vm.runInContext(bootstrap, ctx);
  vm.runInContext(bootstrap, ctx);
  assert.equal(appended.length, 1);
  assert.match(appended[0].textContent, /animation-play-state:\s*paused !important/);

  const ctrl = win.__geminiLinuxRenderThrottle;
  assert.equal(ctrl.isUnfocused(), false);

  let calls = [];
  win.requestAnimationFrame(ts => calls.push(['focused', ts]));
  flushNative(10);
  assert.deepEqual(calls, [['focused', 10]]);

  ctrl.setUnfocused(true);
  assert.equal(doc.documentElement.classList.contains('gemini-linux-unfocused'), true);
  calls = [];
  win.requestAnimationFrame(ts => calls.push(['queued', ts]));
  assert.equal(nativeCallbacks.size, 0, 'unfocused rAF is queued behind the interval');
  await new Promise(r => setTimeout(r, 70));
  assert.equal(nativeCallbacks.size, 1);
  flushNative(55);
  assert.deepEqual(calls, [['queued', 55]]);

  // Focus flushes queued work immediately.
  calls = [];
  win.requestAnimationFrame(ts => calls.push(['resume', ts]));
  ctrl.setUnfocused(false);
  assert.equal(nativeCallbacks.size, 1);
  flushNative(77);
  assert.deepEqual(calls, [['resume', 77]]);
});

test('canceling an old queued frame cannot cancel the next focused reply', () => {
  const {win, ctx, flushNative} = createFakePageContext();
  vm.runInContext(throttle.buildRenderThrottleBootstrap(), ctx);
  const ctrl = win.__geminiLinuxRenderThrottle;
  ctrl.setUnfocused(true);
  win.requestAnimationFrame(() => {});
  const old = win.requestAnimationFrame(() => {});
  ctrl.setUnfocused(false);
  flushNative(); // Two queued callbacks shared one native frame.

  let painted = false;
  win.requestAnimationFrame(() => { painted = true; });
  win.cancelAnimationFrame(old);
  flushNative();
  assert.equal(painted, true);
});

test('repeat cancellation cannot strand the shared flush on focus', () => {
  const {win, ctx, flushNative} = createFakePageContext();
  vm.runInContext(throttle.buildRenderThrottleBootstrap(), ctx);
  const ctrl = win.__geminiLinuxRenderThrottle;
  const calls = [];
  ctrl.setUnfocused(true);
  const canceled = win.requestAnimationFrame(() => calls.push('canceled'));
  win.requestAnimationFrame(() => calls.push('reply'));
  win.cancelAnimationFrame(canceled);
  ctrl.setUnfocused(false);
  win.cancelAnimationFrame(canceled);
  flushNative();
  assert.deepEqual(calls, ['reply']);
});

test('frames requested before injection remain independently cancelable', () => {
  const {win, ctx, flushNative} = createFakePageContext();
  const calls = [];
  const before = win.requestAnimationFrame(() => calls.push('before'));
  vm.runInContext(throttle.buildRenderThrottleBootstrap(), ctx);
  win.requestAnimationFrame(() => calls.push('after'));
  win.cancelAnimationFrame(before);
  flushNative();
  assert.deepEqual(calls, ['after']);
});

test('completion checks the latest reply only and stores no chat content', async () => {
  const timers = new Set();
  const writes = [];
  let url = 'https://gemini.google.com/app/private-id';
  let probes = 0;
  let bodies = [];
  const response = {querySelectorAll: () => bodies};
  const last = {querySelectorAll: () => [response]};
  const document = {querySelectorAll: () => [null, last]};
  const wc = {
    isDestroyed: () => false,
    getURL: () => url,
    async executeJavaScriptInIsolatedWorld(world, [{code}]) {
      assert.equal(world, 1001);
      probes++;
      return vm.runInNewContext(code, {document});
    },
  };
  const main = vm.createContext({
    module: {exports: {}}, hostStub: {chat: () => wc}, throttle,
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    require(name) {
      if (name === 'electron') return {app: {getPath: () => '.'}};
      if (name === 'node:fs') return {promises: {writeFile: async (file, data) => writes.push([path.basename(file), data])}};
      return require(name);
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'windows.cjs'), 'utf8'), main);
  vm.runInContext('host = hostStub; manager = {throttle, isSafeMode: () => false}', main);
  const {turn} = main.module.exports;
  const finish = async () => {
    assert.equal(timers.size, 1);
    const [fn] = timers;
    timers.clear();
    fn();
    await new Promise(resolve => setImmediate(resolve));
  };
  const body = {
    closest: () => null, querySelector: () => null, textContent: 'private answer',
    checkVisibility: () => false, getBoundingClientRect: () => ({height: 50}),
  };
  bodies = [{...body, closest: () => ({})}]; // Thinking only.
  turn(true, 'start');
  turn(true, 'complete');
  await finish();
  bodies = [body];
  turn(true, 'complete');
  await finish();
  body.checkVisibility = () => true;
  turn(true, 'complete');
  await finish();
  turn(true, 'complete');
  url += '-other';
  await finish();
  assert.equal(probes, 3);
  assert.deepEqual(writes.map(([file, data]) => [file, data.replace(/^\S+ /, '').trim()]), [
    ['last-reply.log', 'no-body'], ['last-reply.log', 'body-hidden'], ['last-reply.log', 'body-layout'],
  ]);
  assert.doesNotMatch(JSON.stringify(writes), /private/);
});

test('attachWindowRenderThrottle injects on dom-ready and honors opt-out env', async t => {
  {
    const win = new EventEmitter();
    win.isDestroyed = () => false;
    win.isFocused = () => true;
    const wc = new EventEmitter();
    let url = 'file:///app/src/loading.html';
    const executed = [];
    wc.isDestroyed = () => false;
    wc.getType = () => 'window';
    wc.getURL = () => url;
    wc.executeJavaScript = async code => { executed.push(code); };
    win.contentView = {children: [{webContents: wc}]};

    assert.equal(throttle.attachWindowRenderThrottle(win, {env: {}}), true);
    assert.equal(throttle.attachWindowRenderThrottle(win, {env: {}}), false, 'not attached twice');
    assert.equal(executed.length, 0, 'non-Gemini URL skipped');

    url = 'https://gemini.google.com/app/x';
    wc.emit('dom-ready');
    assert.equal(executed.length, 1);
    assert.match(executed[0], /setUnfocused\(false\)/);
    win.emit('closed');
  }

  const win2 = new EventEmitter();
  win2.isDestroyed = () => false;
  win2.isFocused = () => true;
  win2.contentView = {children: []};
  assert.equal(throttle.attachWindowRenderThrottle(win2, {env: {GEMINI_DISABLE_BLUR_THROTTLE: '1'}}), false);
});
