// SPDX-License-Identifier: MIT
'use strict';

// Windows userscript enhancement bootstrap.
//
// Usage (main process, *before* the first window is created and after
// `app.setPath('userData', ...)` has been called):
//
//   const {app} = require('electron');
//   const manager = require('./enhance.cjs').install(electron);
//   // ... create windows ...
//   manager.registerSettingsIpc(ipcHelper, ev => isAuthorized(ev));
//
// `install(electron)` only wires the userscript manager, the Windows-specific
// open-file safety shim, the context-menu template builder and the
// Ctrl+Alt+Y hotkey. It deliberately does **not** register any main-process
// settings IPC channel, does not touch the application menu and does not
// replace any existing menu; the host main process owns all of that.

const path = require('node:path');

const DEFAULT_ACCELERATOR = 'Control+Alt+Y';

// Last manager returned by install(); convenient for main.js patches that need
// to build the context menu from another module scope.
let activeManager = null;

// Bundled userscripts. Filenames are stable in `userscripts/`.
const BUILTIN_SCRIPTS = [
  {
    filename: 'wide-chat.js',
    match: /wide/i,
    defaultEnabled: true,
    labels: {zh: '聊天界面全宽显示', en: 'Full-Width Chat'},
  },
  {
    filename: 'export-chat.js',
    match: /export/i,
    defaultEnabled: true,
    labels: {zh: '导出对话', en: 'Export Conversation'},
  },
  {
    filename: 'continue-in-new-task.js',
    match: /continue[-_]?in[-_]?new[-_]?task/i,
    defaultEnabled: false,
    labels: {zh: '带记录新开任务', en: 'Continue in New Task'},
  },
  {
    filename: 'auto-allow-actions.js',
    match: /auto[-_]?allow/i,
    defaultEnabled: false,
    risky: true,
    labels: {zh: '自动允许全部操作', en: 'Auto Allow Actions'},
  },
  {
    filename: 'default-tasks-mode.js',
    match: /default[-_]?tasks[-_]?mode/i,
    defaultEnabled: false,
    labels: {zh: '默认使用任务模式', en: 'Default to Tasks Mode'},
  },
  {
    filename: 'task-thinking-level.js',
    match: /task[-_]?thinking[-_]?level/i,
    defaultEnabled: false,
    labels: {zh: '任务模式思考程度（切换后刷新）', en: 'Task Thinking Level (reload after switching)'},
  },
  {
    filename: 'focus-input-after-voice.js',
    match: /focus[-_]?input[-_]?after[-_]?voice/i,
    defaultEnabled: false,
    labels: {zh: '语音结束后自动聚焦输入框', en: 'Focus Input After Voice'},
  },
  {
    filename: 'batch-delete-chats.js',
    match: /batch[-_]?delete[-_]?chats/i,
    defaultEnabled: false,
    labels: {zh: '多选会话并批量删除', en: 'Multi-select Conversations'},
  },
  {
    filename: 'hide-suggestions.js',
    match: /hide[-_]?suggestions/i,
    defaultEnabled: true,
    labels: {zh: '隐藏推荐开场白与 Chat 模式', en: 'Hide Suggestions & Chat Mode'},
  },
  {
    filename: 'perf-long-chat.js',
    match: /perf[-_]?long[-_]?chat/i,
    defaultEnabled: true,
    labels: {zh: '长对话渲染加速', en: 'Long Chat Performance Boost'},
  },
  {
    filename: 'auto-scroll-bottom.js',
    match: /auto[-_]?scroll[-_]?bottom/i,
    defaultEnabled: true,
    labels: {zh: '切换对话自动滚到底部', en: 'Auto Scroll to Latest Message'},
  },
];

const LABELS = {
  zh: {
    group: 'Gemini 脚本增强',
    on: '已开启',
    off: '已关闭',
    riskySuffix: '（有风险）',
    safeOn: '退出安全模式（恢复全部脚本）',
    safeOff: '安全模式（暂停全部脚本）',
    inspect: '检查元素',
    devtools: '打开开发者工具',
    refresh: '刷新页面',
    riskTitle: '启用“自动允许全部操作”脚本？',
    riskMessage:
      '开启后，该脚本会自动批准 Gemini 页面上的操作授权与确认（例如自动浏览、Workspace 关联应用、任务方案、Deep Research 等），可能在你未逐条确认的情况下执行动作，存在数据被修改或删除的风险。',
    riskDetail: '仅在你完全信任当前页面与任务时启用。你可以随时通过右键菜单或 Ctrl+Alt+Y 关闭。',
    cancel: '取消',
    confirmEnable: '我已知晓风险，仍然启用',
  },
  en: {
    group: 'Gemini scripts',
    on: 'On',
    off: 'Off',
    riskySuffix: ' (risky)',
    safeOn: 'Leave safe mode (resume scripts)',
    safeOff: 'Safe mode (pause all scripts)',
    inspect: 'Inspect element',
    devtools: 'Open DevTools',
    refresh: 'Reload page',
    riskTitle: 'Enable the "Auto Allow Actions" script?',
    riskMessage:
      'This script will automatically approve Gemini action prompts and confirmations (browsing, Workspace apps, task plans, Deep Research, ...). It may perform actions without your per-step confirmation and can modify or delete data.',
    riskDetail: 'Only enable it when you fully trust the current page and task. Disable it any time via the context menu or Ctrl+Alt+Y.',
    cancel: 'Cancel',
    confirmEnable: 'I understand the risk, enable it',
  },
};

function normalizeLocale(raw) {
  const v = String(raw || '').trim().replace(/-/g, '_').toLowerCase();
  if (v === 'zh' || v.startsWith('zh_')) return 'zh';
  return 'en';
}

function labelForBuiltin(meta, locale) {
  const base = meta.labels[locale] || meta.labels.zh || meta.filename;
  return meta.risky && locale === 'zh' ? `${base}${LABELS.zh.riskySuffix}` : base;
}

// ---------------------------------------------------------------------------
// Module / file resolution
// ---------------------------------------------------------------------------

function loadUserscriptsModule(options, fs) {
  if (options && options.userscriptsModule && typeof options.userscriptsModule.createUserscriptsManager === 'function') {
    return options.userscriptsModule;
  }
  const candidates = [];
  if (options && options.userscriptsPath) candidates.push(options.userscriptsPath);
  candidates.push(
    // Runtime layout: enhance.cjs and linux-userscripts.cjs both live in src/.
    path.join(__dirname, 'linux-userscripts.cjs'),
    // Nested layout: windows/enhance.cjs next to the copied bundle.
    path.join(__dirname, '..', 'linux-userscripts.cjs'),
    path.join(__dirname, '..', 'src', 'linux-userscripts.cjs'),
    path.join(__dirname, '..', '..', 'src', 'linux-userscripts.cjs'),
  );
  let lastErr = null;
  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const mod = require(candidate);
      if (mod && typeof mod.createUserscriptsManager === 'function') return mod;
    } catch (err) {
      lastErr = err;
    }
  }
  const detail = lastErr ? ` (last error: ${lastErr.message || lastErr})` : '';
  throw new Error(
    'enhance: cannot locate linux-userscripts.cjs. Copy it next to enhance.cjs or pass options.userscriptsPath.' + detail,
  );
}

function computeDefaultBuiltins(builtinDir, fs) {
  const out = [];
  const defaultMatchers = BUILTIN_SCRIPTS.filter(meta => meta.defaultEnabled).map(meta => meta.match);
  try {
    const names = fs.readdirSync(builtinDir);
    for (const name of names) {
      if (typeof name !== 'string' || name.startsWith('.') || !name.endsWith('.js')) continue;
      if (defaultMatchers.some(re => re.test(name))) out.push(name);
    }
  } catch {}
  if (out.length === 0) {
    // Builtin folder missing/unreadable: keep the documented defaults. Enabling a
    // filename that does not exist is harmless because the scanner skips it.
    return BUILTIN_SCRIPTS.filter(meta => meta.defaultEnabled).map(meta => meta.filename);
  }
  out.sort((a, b) => a.localeCompare(b, 'en'));
  return out;
}

function seedFirstRunConfig(manager, fs, defaultEnabledFiles) {
  const file = manager.userscriptsConfigFile();
  try {
    if (fs.existsSync(file)) return false;
  } catch {
    return false;
  }
  const cfg = {
    enabled: false,
    autoReload: true,
    showDevToolsMenu: false,
    cdpEnabled: false,
    disabledScripts: [],
    enabledBuiltins: Array.isArray(defaultEnabledFiles) ? defaultEnabledFiles.slice() : [],
  };
  try {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Safe `.js` opening (never execute userscripts)
// ---------------------------------------------------------------------------

function launchInEditor(cmd, filePath, spawn, logger) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(cmd, [filePath], {detached: true, stdio: 'ignore', windowsHide: false});
    } catch (err) {
      resolve(err && err.message ? err.message : String(err));
      return;
    }
    let settled = false;
    const done = value => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    if (!child || typeof child.once !== 'function') {
      done('');
      return;
    }
    try {
      child.once('error', err => {
        try {
          logger?.warn?.('[enhance] Failed to launch text editor:', err?.message || err);
        } catch {}
        done(err && err.message ? err.message : String(err));
      });
    } catch {}
    try {
      child.once('spawn', () => {
        try {
          child.unref?.();
        } catch {}
        done('');
      });
    } catch {}
    const timer = setTimeout(() => done(''), 2000);
    timer.unref?.();
  });
}

// Returns an `openPath`-compatible function. Non-.js paths are delegated to the
// real Electron shell; `.js` paths are opened in a plain text editor and are
// never handed to the OS default handler (which on Windows may execute them).
function createSafeOpenPath({realShell, spawn, fs, logger, editor, platform}) {
  const delegate = async target => {
    if (realShell && typeof realShell.openPath === 'function') {
      return await realShell.openPath(target);
    }
    return '';
  };
  return async function safeOpenPath(target) {
    const raw = typeof target === 'string' ? target : target == null ? '' : String(target);
    if (!raw || !/\.js$/i.test(raw)) {
      return delegate(raw);
    }
    try {
      const stat = fs.statSync(raw);
      if (!stat.isFile()) return delegate(raw);
    } catch (err) {
      return err && err.message ? err.message : String(err);
    }
    const cmd = editor || (platform === 'win32' || platform === undefined ? 'notepad.exe' : '');
    if (!cmd) return 'No safe text editor configured for .js files.';
    return launchInEditor(cmd, raw, spawn, logger);
  };
}

// Wraps the Electron module so only the userscript manager sees the safe
// `shell.openPath`. The rest of the main process keeps the real shell.
function createElectronFacade(electron, openPathImpl) {
  const realShell = electron && electron.shell ? electron.shell : {};
  const shellFacade = new Proxy(realShell, {
    get(target, prop) {
      if (prop === 'openPath') return openPathImpl;
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return new Proxy(electron, {
    get(target, prop) {
      if (prop === 'shell') return shellFacade;
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

// ---------------------------------------------------------------------------
// Global hotkey
// ---------------------------------------------------------------------------

function createShortcutController(electron, {toggleAutoAllow, logger, accelerator}) {
  const app = electron && electron.app;
  const gs = electron && electron.globalShortcut;
  const accel = accelerator || DEFAULT_ACCELERATOR;
  let registered = false;
  let disposed = false;

  function register() {
    if (disposed || !gs || typeof gs.register !== 'function') return false;
    try {
      if (typeof gs.isRegistered === 'function' && gs.isRegistered(accel)) return true;
      const ok = gs.register(accel, () => {
        Promise.resolve()
          .then(() => toggleAutoAllow())
          .catch(err => logger?.warn?.('[enhance] hotkey toggle failed:', err?.message || err));
      });
      registered = ok !== false;
    } catch (err) {
      logger?.warn?.('[enhance] Failed to register', accel, err?.message || err);
      registered = false;
    }
    return registered;
  }

  function unregister() {
    if (registered && gs && typeof gs.unregister === 'function') {
      try {
        gs.unregister(accel);
      } catch {}
    }
    registered = false;
  }

  function install() {
    if (app && typeof app.whenReady === 'function') {
      Promise.resolve(app.whenReady())
        .then(register)
        .catch(() => {});
    } else {
      register();
    }
    try {
      app?.on?.('will-quit', unregister);
    } catch {}
  }

  function dispose() {
    disposed = true;
    unregister();
  }

  return {install, unregister, dispose, accelerator: accel, isRegistered: () => registered};
}

// ---------------------------------------------------------------------------
// install()
// ---------------------------------------------------------------------------

function install(electron, options = {}) {
  if (!electron || !electron.app) {
    throw new Error('enhance.install(electron): a valid Electron module with `app` is required.');
  }
  const fs = options.fs || require('node:fs');
  const childProcess = options.childProcess || require('node:child_process');
  const logger = options.logger || console;
  const app = electron.app;
  const spawn = options.spawn || childProcess.spawn;
  const editor = options.editor || process.env.GEMINI_JS_EDITOR || 'notepad.exe';
  const platform = options.platform || process.platform;
  const env = options.env || process.env;

  const userDataDir =
    options.userDataDir || (typeof app.getPath === 'function' ? String(app.getPath('userData') || '') : '');
  if (!userDataDir) {
    throw new Error('enhance.install: cannot resolve app userData path (set it before calling install).');
  }
  const configDir = options.configDir || path.join(userDataDir, 'gemini-userscripts');

  const userscriptsModule = loadUserscriptsModule(options, fs);

  const openPathImpl = createSafeOpenPath({
    realShell: electron.shell,
    spawn,
    fs,
    logger,
    editor,
    platform,
  });
  const electronFacade = createElectronFacade(electron, openPathImpl);

  const deps = {
    electron: electronFacade,
    fs,
    env,
    argv: options.argv || process.argv,
    console: logger,
    configDir,
    userDataDir,
  };
  if (options.builtinDir) deps.builtinDir = options.builtinDir;
  if (typeof options.homedir === 'function') deps.homedir = options.homedir;

  const manager = userscriptsModule.createUserscriptsManager(deps);

  // Resolve the builtin dir the manager will use so first-run defaults match the
  // actually bundled scripts.
  const builtinDir = options.builtinDir || manager.builtinUserscriptsDir();
  const seededFirstRun = seedFirstRunConfig(manager, fs, computeDefaultBuiltins(builtinDir, fs));

  manager.init(electronFacade);
  // The model catalog may be fetched before dom-ready. Authorize the actual
  // main frame, never a URL supplied by the renderer, and always answer sync IPC.
  function onEarlyScripts(event) {
    let code = '';
    try {
      const frame = event.senderFrame;
      if (frame && frame === event.sender.mainFrame) {
        code = manager.getEarlyScriptsCode(event.sender, frame.url);
      }
    } catch (err) {
      logger?.warn?.('[enhance] early userscripts unavailable:', err?.message || err);
    } finally {
      event.returnValue = code;
    }
  }
  electron.ipcMain?.on('enhanced:early-scripts', onEarlyScripts);
  // Must be decided before the first window is created so the CDP switch applies.
  try {
    manager.configureCdp(electronFacade);
  } catch (err) {
    logger?.warn?.('[enhance] configureCdp failed:', err?.message || err);
  }

  // Session-only safe mode (does not touch persistent config beyond a snapshot).
  const sessionSafeMode = {active: false, snapshot: null};

  function defaultWindow() {
    try {
      const BW = electron.BrowserWindow;
      if (BW && typeof BW.getFocusedWindow === 'function') {
        const focused = BW.getFocusedWindow();
        if (focused) return focused;
      }
      if (BW && typeof BW.getAllWindows === 'function') {
        const all = BW.getAllWindows();
        if (all && all.length) return all[0];
      }
      const Base = electron.BaseWindow;
      if (Base && typeof Base.getAllWindows === 'function') {
        const all = Base.getAllWindows();
        if (all && all.length) return all[0];
      }
    } catch {}
    return null;
  }

  function isBuiltinEnabled(filename) {
    const cfg = manager.getConfig();
    return Array.isArray(cfg.enabledBuiltins) && cfg.enabledBuiltins.includes(filename);
  }

  async function setBuiltinEnabled(filename, enabled) {
    const target = enabled === true;
    manager.applyConfigPatch({toggleScript: {id: `builtin:${filename}`, enabled: target}});
    try {
      manager.syncWatcher?.();
    } catch {}
    try {
      await manager.reloadAll({forceReload: true, cleanupWhenDisabled: true});
    } catch (err) {
      logger?.warn?.('[enhance] reload after toggle failed:', err?.message || err);
    }
    return isBuiltinEnabled(filename);
  }

  function toggleBuiltin(filename, enabled) {
    return setBuiltinEnabled(filename, enabled);
  }

  async function confirmAutoAllow(ctx = {}) {
    const dialog = electron.dialog;
    if (!dialog || typeof dialog.showMessageBox !== 'function') return false;
    const locale = normalizeLocale(ctx.locale || options.locale || 'zh');
    const L = LABELS[locale] || LABELS.zh;
    const boxOptions = {
      type: 'warning',
      buttons: [L.cancel, L.confirmEnable],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: L.riskTitle,
      message: L.riskTitle,
      detail: `${L.riskMessage}\n\n${L.riskDetail}`,
    };
    const candidate = ctx.window || defaultWindow();
    // Only attach the dialog to a visible window; a hidden/tray window would
    // make the confirmation effectively invisible.
    const visible =
      candidate && (typeof candidate.isVisible !== 'function' || (candidate.isVisible() && !candidate.isMinimized?.()));
    const win = visible ? candidate : null;
    try {
      const res = win ? await dialog.showMessageBox(win, boxOptions) : await dialog.showMessageBox(boxOptions);
      return Boolean(res && res.response === 1);
    } catch (err) {
      logger?.warn?.('[enhance] auto-allow confirmation failed:', err?.message || err);
      return false;
    }
  }

  async function toggleAutoAllow(ctx = {}) {
    const filename = 'auto-allow-actions.js';
    if (isBuiltinEnabled(filename)) {
      await setBuiltinEnabled(filename, false);
      return {ok: true, enabled: false, cancelled: false};
    }
    const confirmed = await confirmAutoAllow(ctx);
    if (!confirmed) return {ok: true, enabled: false, cancelled: true};
    await setBuiltinEnabled(filename, true);
    return {ok: true, enabled: true, cancelled: false};
  }

  function isSessionSafeMode() {
    return sessionSafeMode.active === true;
  }

  async function setSessionSafeMode(active) {
    const want = typeof active === 'boolean' ? active : !sessionSafeMode.active;
    const forced = manager.getSafeModeInfo().active;
    if (forced) {
      // Env / CLI safe mode cannot be toggled at runtime.
      return {active: true, forced: true};
    }
    if (want === sessionSafeMode.active) return {active: sessionSafeMode.active, forced: false};
    sessionSafeMode.active = want;
    if (typeof manager.setSessionSafeMode === 'function') {
      manager.setSessionSafeMode(want);
    }
    if (!want) {
      manager.applyConfigPatch({resumeCrashGuard: true});
    }
    try {
      manager.syncWatcher?.();
    } catch {}
    try {
      await manager.reloadAll({forceReload: true, cleanupWhenDisabled: true});
    } catch {}
    return {active: sessionSafeMode.active, forced: false};
  }

  function getMenuSnapshot() {
    const cfg = manager.getConfig();
    const enabledSet = new Set(sessionSafeMode.active ? [] : (cfg.enabledBuiltins || []));
    const safeInfo = manager.getSafeModeInfo();
    return {
      builtins: BUILTIN_SCRIPTS.map(meta => ({filename: meta.filename, enabled: enabledSet.has(meta.filename)})),
      autoAllow: enabledSet.has('auto-allow-actions.js'),
      safeMode: {session: sessionSafeMode.active, forced: safeInfo.active, source: safeInfo.source},
      devToolsMenuEnabled: typeof manager.isDevToolsMenuEnabled === 'function' ? manager.isDevToolsMenuEnabled() : false,
    };
  }

  function buildContextMenuItems(ctx = {}) {
    const locale = normalizeLocale(ctx.locale || options.locale || 'zh');
    const L = LABELS[locale] || LABELS.zh;
    const cfg = manager.getConfig();
    const enabledSet = new Set(sessionSafeMode.active ? [] : (cfg.enabledBuiltins || []));
    const wc = ctx.webContents || (ctx.window && ctx.window.webContents) || null;
    const params = ctx.params || {};
    const items = [];

    for (const meta of BUILTIN_SCRIPTS) {
      const on = enabledSet.has(meta.filename);
      if (meta.risky) {
        items.push({
          label: `${labelForBuiltin(meta, locale)}：${on ? L.on : L.off}`,
          click: () => {
            void toggleAutoAllow({window: ctx.window || defaultWindow()}).catch(err =>
              logger?.warn?.('[enhance] toggle auto-allow failed:', err?.message || err),
            );
          },
        });
      } else {
        items.push({
          label: labelForBuiltin(meta, locale),
          type: 'checkbox',
          checked: on,
          click: menuItem => {
            void setBuiltinEnabled(meta.filename, menuItem && menuItem.checked === true).catch(err =>
              logger?.warn?.('[enhance] toggle builtin failed:', err?.message || err),
            );
          },
        });
      }
    }

    const forcedSafe = manager.getSafeModeInfo().active;
    const safeOn = forcedSafe || sessionSafeMode.active;
    items.push({type: 'separator'});
    items.push({
      label: safeOn ? L.safeOn : L.safeOff,
      enabled: !forcedSafe,
      click: () => {
        void setSessionSafeMode(!sessionSafeMode.active).catch(err =>
          logger?.warn?.('[enhance] safe mode toggle failed:', err?.message || err),
        );
      },
    });

    if (ctx.includeDevTools !== false) {
      items.push({type: 'separator'});
      items.push({
        label: L.inspect,
        click: () => {
          try {
            if (!wc) return;
            if (!wc.isDevToolsOpened?.()) wc.openDevTools?.({mode: 'detach'});
            wc.inspectElement?.(Number(params.x) || 0, Number(params.y) || 0);
          } catch {}
        },
      });
      items.push({
        label: L.devtools,
        click: () => {
          try {
            wc?.openDevTools?.({mode: 'detach'});
          } catch {}
        },
      });
    }

    if (ctx.includeRefresh !== false) {
      items.push({
        label: L.refresh,
        click: () => {
          try {
            if (!wc) return;
            if (typeof wc.reloadIgnoringCache === 'function') wc.reloadIgnoringCache();
            else wc.reload?.();
          } catch {}
        },
      });
    }

    if (ctx.asSubmenu === false || ctx.flat === true) return items;
    return [{type: 'separator'}, {label: L.group, submenu: items}];
  }

  const shortcutController = createShortcutController(electron, {
    toggleAutoAllow: ctx => toggleAutoAllow(ctx || {}),
    logger,
    accelerator: options.accelerator,
  });

  const enhanced = Object.assign({}, manager, {
    enhanceVersion: 1,
    installOptions: {configDir, userDataDir, builtinDir, seededFirstRun},
    BUILTIN_SCRIPTS,
    buildContextMenuItems,
    getMenuSnapshot,
    setBuiltinEnabled,
    toggleBuiltin,
    toggleAutoAllow,
    setSafeMode: setSessionSafeMode,
    isSessionSafeMode,
    shortcuts: shortcutController,
    uninstall() {
      electron.ipcMain?.removeListener('enhanced:early-scripts', onEarlyScripts);
      try {
        shortcutController.dispose();
      } catch {}
      try {
        manager.stopWatcher();
      } catch {}
    },
  });

  if (options.registerShortcuts !== false) {
    shortcutController.install();
  }

  activeManager = enhanced;
  return enhanced;
}

function getManager() {
  return activeManager;
}

module.exports = {
  install,
  getManager,
  DEFAULT_ACCELERATOR,
  BUILTIN_SCRIPTS,
  LABELS,
  // Exposed for unit tests only.
  _internal: {
    loadUserscriptsModule,
    computeDefaultBuiltins,
    seedFirstRunConfig,
    createSafeOpenPath,
    createElectronFacade,
    createShortcutController,
    normalizeLocale,
    labelForBuiltin,
  },
};
