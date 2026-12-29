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

const LINUX_PATH = path.join(__dirname, '..', 'gemini-desktop-bin', 'linux-userscripts.cjs');
const SILENT = {log() {}, warn() {}, error() {}};

const BUILTIN_FILES = {
  'wide-chat.js': '// @name Full-Width Chat\n// @name:zh-CN 聊天界面全宽显示\nconsole.log("wide");\n',
  'export-chat.js': '// @name Export Conversation\n// @name:zh-CN 导出对话\nconsole.log("export");\n',
  'continue-in-new-task.js': '// @name Continue in New Task\n// @target main\n',
  'task-thinking-level.js': '// @name Task Thinking Level\n// @run-at document-start\nwindow.early = true;\n',
  'focus-input-after-voice.js': '// @name Focus Input After Voice\n// @target all\n',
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

test('early scripts require an authorized main frame and an enabled builtin', async t => {
  const env = makeEnv(t);
  const fake = makeFakeElectron(t);
  const ipc = fake.electron.ipcMain = new EventEmitter();
  const manager = installWith(env, fake);
  t.after(() => manager.uninstall());
  const mainFrame = {url: 'https://gemini.google.com/u/1/app'};
  const sender = {mainFrame};
  const request = (senderFrame = mainFrame) => {
    const event = {sender, senderFrame};
    ipc.emit('enhanced:early-scripts', event, 'https://gemini.google.com/app');
    return event.returnValue;
  };
  assert.equal(request(), '');
  fs.mkdirSync(manager.userscriptsDir(), {recursive: true});
  fs.writeFileSync(path.join(manager.userscriptsDir(), 'custom.js'), '// @run-at document-start\nwindow.custom = true;');
  manager.applyConfigPatch({enabled: true});
  await manager.setBuiltinEnabled('task-thinking-level.js', true);
  assert.match(request(), /window\.early = true/);
  assert.doesNotMatch(request(), /window\.custom = true/);
  assert.equal(request({...mainFrame}), '');
  assert.equal(request(null), '');
  for (const url of ['https://accounts.google.com/', 'https://gemini.google.com:444/', 'about:blank']) {
    mainFrame.url = url;
    assert.equal(request(), '');
  }
  mainFrame.url = 'https://gemini.google.com/mini';
  await manager.setSafeMode(true);
  assert.equal(request(), '');
  await manager.setSafeMode(false);
  assert.match(request(), /window\.early = true/);
  await manager.disableAllScripts();
  assert.equal(request(), '');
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
  assert.equal(byFile.get('continue-in-new-task.js'), false);
  assert.equal(byFile.get('auto-allow-actions.js'), false);
  assert.equal(byFile.get('default-tasks-mode.js'), false);
  assert.equal(byFile.get('task-thinking-level.js'), false);
  assert.equal(byFile.get('focus-input-after-voice.js'), false);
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

  const handoff = submenu.find(i => i.label === '带记录新开任务');
  assert.equal(handoff.type, 'checkbox');
  assert.equal(handoff.checked, false);
  handoff.click({checked: true});
  assert.ok(await waitFor(() => manager.getConfig().enabledBuiltins.includes('continue-in-new-task.js')));
  const thinking = submenu.find(i => i.label?.startsWith('任务模式思考程度'));
  assert.equal(thinking.type, 'checkbox');
  assert.equal(thinking.checked, false);
  thinking.click({checked: true});
  assert.ok(await waitFor(() => manager.getConfig().enabledBuiltins.includes('task-thinking-level.js')));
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
// Native background throttling and tray behavior
// ---------------------------------------------------------------------------

function windowFixture() {
  const win = new EventEmitter();
  let hidden = false, items, timer;
  const calls = [], commands = [], writes = [];
  const wc = {setBackgroundThrottling: value => calls.push(value)};
  win.contentView = {children: [{webContents: wc}]};
  win.isVisible = () => !hidden;
  const app = Object.assign(new EventEmitter(), {getPath: () => '.'});
  const electron = {
    app, Tray: class extends EventEmitter { setToolTip() {} setContextMenu(menu) { items = menu; } },
    nativeImage: {createFromPath: () => ({resize() {}})}, Menu: {buildFromTemplate: menu => menu},
  };
  const main = vm.createContext({
    module: {exports: {}}, __dirname, setImmediate, console, process: {argv: []},
    setTimeout(fn, ms) { if (ms === 2000) timer = fn; return {}; }, clearTimeout() {},
    require(name) {
      if (name === 'electron') return electron;
      if (name === 'node:fs') return {writeFileSync: f => writes.push(f), rmSync: f => writes.push(f)};
      return require(name);
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'windows.cjs'), 'utf8'), main);
  const {ready, turn} = main.module.exports;
  ready({mainWindow: () => win, chat: () => null, command: ({cmd}) => commands.push(cmd)});
  return {win, calls, turn, commands, writes, closeOption: items.find(i => i.type === 'checkbox'),
    finish: () => timer(), hide() { hidden = true; win.emit('hide'); },
    restore() { hidden = false; win.emit('restore'); }};
}

test('blur leaves animation frames alone; only hidden idle views throttle', () => {
  const f = windowFixture();
  assert.equal(f.win.listenerCount('blur'), 0);
  f.win.emit('blur');
  f.hide();
  f.turn(true, 'start');
  f.turn(true, 'complete');
  assert.equal(f.calls.at(-1), false);
  f.finish();
  f.restore();
  assert.deepEqual(f.calls, [false, true, false, true, false]);
});

test('close defaults to tray; opt-in exits once, even with repeated close events', async () => {
  const f = windowFixture();
  assert.equal(f.closeOption.checked, false);
  f.win.emit('close');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.commands, []);
  f.closeOption.click({checked: true});
  assert.equal(path.basename(f.writes[0]), 'quit-on-close');
  f.win.emit('close');
  f.win.emit('close');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.commands, ['QUIT']);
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
    module: {exports: {}}, hostStub: {chat: () => wc},
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    require(name) {
      if (name === 'electron') return {app: {getPath: () => '.'}};
      if (name === 'node:fs') return {promises: {writeFile: async (file, data) => writes.push([path.basename(file), data])}};
      return require(name);
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'windows.cjs'), 'utf8'), main);
  main.managerStub = {...require(LINUX_PATH), isSafeMode: () => false};
  vm.runInContext('host = hostStub; manager = managerStub', main);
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
  for (url of ['https://gemini.google.com/u/0/mini', 'https://example.com/app']) {
    turn(true, 'complete');
    await finish();
  }
  assert.equal(probes, 3);
  assert.deepEqual(writes.map(([file, data]) => [file, data.replace(/^\S+ /, '').trim()]), [
    ['last-reply.log', 'no-body'], ['last-reply.log', 'body-hidden'], ['last-reply.log', 'body-layout'],
  ]);
  assert.doesNotMatch(JSON.stringify(writes), /private/);
});
