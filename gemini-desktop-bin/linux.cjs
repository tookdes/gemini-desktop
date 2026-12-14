// SPDX-License-Identifier: MIT
'use strict';

const {app, BaseWindow, Menu, Tray, desktopCapturer, globalShortcut, nativeImage, screen, shell, dialog, webContents} = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');

const desktopId = 'com.google.Gemini.desktop';
const stateDir = () => path.join((process.env.XDG_STATE_HOME || '').trim() || path.join(os.homedir(), '.local', 'state'), 'gemini-desktop');
const dataDir = () => path.join((process.env.XDG_DATA_HOME || '').trim() || path.join(os.homedir(), '.local', 'share'), 'gemini-desktop');
const tasksDir = () => path.join(dataDir(), 'tasks');
const configDir = () => path.join((process.env.XDG_CONFIG_HOME || '').trim() || path.join(os.homedir(), '.config'), 'gemini-desktop');
const electronUserDataDir = () => path.join(configDir(), 'electron');
const logDir = () => path.join(stateDir(), 'logs');
const crashDir = () => path.join(stateDir(), 'Crashpad');
const connectorLogPath = () => path.join(stateDir(), 'connector.log');
const authFile = () => path.join(configDir(), 'connector-auth.json');
const sandboxConfigFile = () => path.join(configDir(), 'sandbox.json');
const autostartFile = () => path.join((process.env.XDG_CONFIG_HOME || '').trim() || path.join(os.homedir(), '.config'), 'autostart', desktopId);

function configureUserData() {
  require('./linux-userscripts.cjs').init();
  if (app.commandLine.hasSwitch('user-data-dir')) return app.getPath('userData');
  const dir = electronUserDataDir();
  try { fs.mkdirSync(dir, {recursive: true, mode: 0o700}); } catch {}
  app.setPath('userData', dir);
  app.setPath('sessionData', dir);
  return dir;
}

function connectorSocketPath() {
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  if (runtimeDir && runtimeDir.trim()) {
    return path.join(runtimeDir.trim(), 'google-gemini-connector.sock');
  }
  const dir = stateDir();
  try { fs.mkdirSync(dir, {recursive: true, mode: 0o700}); } catch {}
  return path.join(dir, 'google-gemini-connector.sock');
}

function connectorPath() {
  const candidates = [
    path.join(__dirname, '..', 'gemini-connector'),
    path.join(__dirname, 'gemini-connector'),
    ...(process.resourcesPath ? [path.join(process.resourcesPath, 'gemini-connector')] : []),
    path.join(path.dirname(process.execPath), 'gemini-connector'),
    '/usr/lib/gemini-desktop/gemini-connector',
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return null;
}

app.setDesktopName(desktopId);
// Electron 44 uses this portal on Wayland. GNOME also requires GlobalShortcutsPortalPreferredTrigger.
// Preserve features from the system wrapper.
const features = new Set(app.commandLine.getSwitchValue('enable-features').split(',').filter(Boolean));
features.add('GlobalShortcutsPortal');
features.add('GlobalShortcutsPortalPreferredTrigger');
app.commandLine.appendSwitch('enable-features', [...features].join(','));

let emit;
let setting;
let translate = key => key;
let tray;
let native;
let mainShortcut;
let stcShortcut;
let minichatShortcut;
let shortcutState = {main: null, stc: null, minichat: null};
let quitting = false;

app.on('before-quit', () => {quitting = true;});

function addon() {
  if (!native) native = require('./gemini_native.node');
  return native;
}

function autostartStatus() {
  try {
    const text = fs.readFileSync(autostartFile(), 'utf8');
    return !/^Hidden\s*=\s*true\s*$/mi.test(text);
  } catch {
    return false;
  }
}

function setAutostart(enabled) {
  const filename = autostartFile();
  try {
    if (enabled) {
      const appImage = typeof process.env.APPIMAGE === 'string' && process.env.APPIMAGE.trim()
        ? process.env.APPIMAGE.trim()
        : '';
      const targetExec = appImage && fs.existsSync(appImage) ? appImage : '/usr/bin/gemini-desktop';
      if (!fs.existsSync(targetExec)) {
        return false;
      }
      const escapedExec = /[\s"\\]/.test(targetExec)
        ? `"${targetExec.replace(/([\\"$`])/g, '\\$1')}"`
        : targetExec;
      fs.mkdirSync(path.dirname(filename), {recursive: true});
      const temporary = `${filename}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, '[Desktop Entry]\nType=Application\nName=Gemini\n' +
        `Exec=${escapedExec} --hide\nTryExec=${targetExec}\n` +
        'Icon=gemini-desktop\nTerminal=false\nX-GNOME-Autostart-enabled=true\n', {mode: 0o600});
      fs.renameSync(temporary, filename);
    } else {
      fs.rmSync(filename, {force: true});
    }
    return enabled === autostartStatus();
  } catch (error) {
    console.error('[linux] Cannot change autostart:', error.message);
    return false;
  }
}

function accelerator(shortcut) {
  if (!shortcut || shortcut === 'None') return null;
  return shortcut.split('+').map(key => ({Win: 'Super', Ctrl: 'Control'})[key] || key).join('+');
}

function mainWindow() {
  return BaseWindow.getAllWindows().find(win => !win.isDestroyed() && win.getTitle() === 'Gemini');
}

function isGeminiMainPageUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('https://gemini.google.com/')) return false;
  try {
    const pathname = new URL(rawUrl).pathname;
    return !/^(\/u\/\d+)?\/mini(\/|$)/.test(pathname);
  } catch {
    return false;
  }
}

function isInternalOverlayUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  return /\/(?:settings|top_bar|back_bar|find_bar|permission_dialog|display_capture_dialog|crash_reporting_dialog|update_banner)\.html(?:[?#]|$)/.test(rawUrl);
}

function findMainWebContents() {
  const win = mainWindow();
  const children = win && !win.isDestroyed() ? (win.contentView?.children || []) : [];
  const childWcs = children
    .map(view => view?.webContents)
    .filter(wc => wc && !wc.isDestroyed());

  const fromChildGemini = childWcs.find(wc => isGeminiMainPageUrl(wc.getURL?.()));
  if (fromChildGemini) return fromChildGemini;

  const allWcs = (webContents?.getAllWebContents?.() || []).filter(wc =>
    wc && !wc.isDestroyed() && wc.getType?.() !== 'devtools'
  );
  const fromAllMain = allWcs.find(wc => isGeminiMainPageUrl(wc.getURL?.()));
  if (fromAllMain) return fromAllMain;

  const fromMainChild = childWcs.find(wc => wc.getType?.() !== 'devtools' && !isInternalOverlayUrl(wc.getURL?.()));
  if (fromMainChild) return fromMainChild;

  const fromAllGemini = allWcs.find(wc => String(wc.getURL?.() || '').startsWith('https://gemini.google.com/'));
  return fromAllGemini || null;
}

function isDevToolsMenuEnabled() {
  try {
    return require('./linux-userscripts.cjs').isDevToolsMenuEnabled() === true;
  } catch {
    return false;
  }
}

function hasAnyEnabledUserscripts() {
  try {
    return require('./linux-userscripts.cjs').hasAnyEnabledScripts() === true;
  } catch {
    return false;
  }
}

function disableAllUserscriptsFromTray() {
  try {
    return require('./linux-userscripts.cjs').disableAllScripts({reloadPages: true}).catch(err => {
      console.warn('[linux] Failed to disable all userscripts:', err?.message || err);
    });
  } catch {}
}

function openDevTools(targetWc) {
  let wc = targetWc && !targetWc.isDestroyed?.() ? targetWc : null;
  if (!wc) {
    const win = mainWindow();
    if (!win || !win.isVisible?.() || win.isMinimized?.()) {
      emit?.({cmd: 'SHOW'});
    }
    wc = findMainWebContents();
  }
  if (!wc || wc.isDestroyed()) return false;
  if (wc.isDevToolsOpened?.()) {
    wc.devToolsWebContents?.focus?.();
  } else {
    wc.openDevTools({mode: 'detach'});
  }
  return true;
}

function reloadMainWindow(targetWc) {
  let wc = targetWc && !targetWc.isDestroyed?.() ? targetWc : null;
  if (!wc) {
    emit?.({cmd: 'SHOW'});
    wc = findMainWebContents();
  }
  if (!wc || wc.isDestroyed?.()) {
    emit?.({cmd: 'RELOAD'});
    return false;
  }
  const currentUrl = String(wc.getURL?.() || '');
  if (/\/loading\.html(?:[?#]|$)/.test(currentUrl)) {
    return true;
  }
  if (!currentUrl || /\/offline\.html(?:[?#]|$)/.test(currentUrl)) {
    emit?.({cmd: 'RELOAD'});
    return true;
  }
  if (typeof wc.reloadIgnoringCache === 'function') {
    wc.reloadIgnoringCache();
    return true;
  }
  if (typeof wc.reload === 'function') {
    wc.reload();
    return true;
  }
  return false;
}

function attachMinichatContextMenu(win, buildItems, onPopupChange) {
  const wc = win && !win.isDestroyed?.() ? win.webContents : null;
  if (!wc || wc.isDestroyed?.() || typeof wc.on !== 'function') return;
  wc.on('context-menu', (_ev, params) => {
    if (!win || win.isDestroyed?.()) return;
    let items;
    try {
      items = buildItems(params);
    } catch {
      return;
    }
    if (!Array.isArray(items) || items.length === 0) return;
    const menu = Menu.buildFromTemplate(items);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      try { onPopupChange?.(-1); } catch {}
    };
    try { onPopupChange?.(1); } catch {}
    try {
      menu.popup({window: win, callback: release});
    } catch {
      release();
    }
  });
}

function closeToTray(event) {
  if (quitting || !emit || !tray || tray.isDestroyed()) return false;
  event.preventDefault();
  emit({cmd: 'HIDE'});
  return true;
}

function computeLayoutBounds(contentBounds, topBarHeight = 36, extraTopOffset = 0) {
  const width = Math.max(0, Math.round(Number(contentBounds?.width) || 0));
  const height = Math.max(0, Math.round(Number(contentBounds?.height) || 0));
  const tb = Math.max(0, Math.round(Number(topBarHeight) || 0));
  const extra = Math.max(0, Math.round(Number(extraTopOffset) || 0));
  const topBarActualHeight = Math.min(height, tb);
  const contentY = topBarActualHeight + extra;
  return {
    topBar: {x: 0, y: 0, width, height: topBarActualHeight},
    backBar: {x: 0, y: topBarActualHeight, width, height: Math.min(Math.max(0, height - topBarActualHeight), extra)},
    content: {x: 0, y: contentY, width, height: Math.max(0, height - contentY)},
  };
}

const windowBoundsState = new WeakMap();
const mainBoundsTracked = new WeakSet();
const minichatBoundsTracked = new WeakSet();
const renderThrottleTracked = new WeakSet();
const renderThrottleWcs = new WeakSet();
const BLUR_THROTTLE_GRACE_MS = 400;
const UNFOCUSED_RAF_INTERVAL_MS = 250;

function isBlurThrottleDisabled() {
  return /^(1|true)$/i.test(String(process.env.GEMINI_DISABLE_BLUR_THROTTLE || '').trim());
}

function buildRenderThrottleBootstrap(unfocusedRafIntervalMs = UNFOCUSED_RAF_INTERVAL_MS) {
  const intervalMs = Math.max(16, Math.round(Number(unfocusedRafIntervalMs) || UNFOCUSED_RAF_INTERVAL_MS));
  return `(() => {
  if (window.__geminiLinuxRenderThrottle) return window.__geminiLinuxRenderThrottle;
  const STYLE_ID = 'gemini-linux-perf-throttle-style';
  const UNFOCUSED_CLASS = 'gemini-linux-unfocused';
  const INTERVAL_MS = ${intervalMs};
  const CSS_TEXT = [
    'thinking-dots-animation, .thinking-dots-animation { contain: layout paint; will-change: transform; }',
    'gem-icon.spinning, .badge-icon.in-progress.spinning { will-change: transform; }',
    'html.' + UNFOCUSED_CLASS + ' thinking-dots-animation, html.' + UNFOCUSED_CLASS + ' .thinking-dots-animation, html.' + UNFOCUSED_CLASS + ' gem-icon.spinning, html.' + UNFOCUSED_CLASS + ' .badge-icon.in-progress.spinning, html.' + UNFOCUSED_CLASS + ' mat-spinner, html.' + UNFOCUSED_CLASS + ' .mdc-circular-progress, html.' + UNFOCUSED_CLASS + ' .mdc-linear-progress { animation-play-state: paused !important; }',
  ].join('\\n');

  function ensureStyle() {
    if (typeof document === 'undefined' || !document.getElementById) return;
    if (document.getElementById(STYLE_ID)) return;
    const parent = document.head || document.documentElement;
    if (!parent || typeof document.createElement !== 'function') return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS_TEXT;
    parent.appendChild(style);
  }

  ensureStyle();

  const origRAF = typeof window.requestAnimationFrame === 'function'
    ? window.requestAnimationFrame.bind(window)
    : (cb => setTimeout(() => cb(typeof performance !== 'undefined' ? performance.now() : Date.now()), 16));
  const origCAF = typeof window.cancelAnimationFrame === 'function'
    ? window.cancelAnimationFrame.bind(window)
    : (id => clearTimeout(id));

  let seq = 0;
  const entries = new Map();
  const queuedIds = new Set();
  let unfocused = false;
  let throttleTimer = null;
  let flushRafId = null;

  function flushQueued(ts) {
    flushRafId = null;
    if (queuedIds.size === 0) return;
    const ids = Array.from(queuedIds);
    queuedIds.clear();
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const entry = entries.get(id);
      if (!entry) continue;
      entries.delete(id);
      try {
        entry.cb(ts);
      } catch (err) {
        try { console?.error?.('[linux-render-throttle]', err); } catch {}
      }
    }
  }

  function scheduleThrottledFlush() {
    if (queuedIds.size === 0 || flushRafId !== null || throttleTimer !== null) return;
    if (typeof document !== 'undefined' && document.hidden) {
      flushRafId = origRAF(flushQueued);
      return;
    }
    throttleTimer = setTimeout(() => {
      throttleTimer = null;
      if (queuedIds.size > 0 && flushRafId === null) {
        flushRafId = origRAF(flushQueued);
      }
    }, INTERVAL_MS);
  }

  window.requestAnimationFrame = function throttledRequestAnimationFrame(cb) {
    if (typeof cb !== 'function') {
      return origRAF(cb);
    }
    const id = ++seq;
    if (!unfocused || (typeof document !== 'undefined' && document.hidden)) {
      const entry = {kind: 'native', nativeId: 0, cb};
      entries.set(id, entry);
      entry.nativeId = origRAF(ts => {
        const cur = entries.get(id);
        if (!cur) return;
        entries.delete(id);
        cur.cb(ts);
      });
      return id;
    }
    entries.set(id, {kind: 'queued', nativeId: 0, cb});
    queuedIds.add(id);
    scheduleThrottledFlush();
    return id;
  };

  window.cancelAnimationFrame = function throttledCancelAnimationFrame(id) {
    const entry = entries.get(id);
    if (!entry) {
      try { return origCAF(id); } catch { return; }
    }
    entries.delete(id);
    if (entry.kind === 'native') {
      origCAF(entry.nativeId);
      return;
    }
    queuedIds.delete(id);
    if (queuedIds.size === 0 && throttleTimer !== null) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
  };

  function setUnfocused(next) {
    const flag = Boolean(next);
    ensureStyle();
    if (unfocused !== flag) {
      unfocused = flag;
      document?.documentElement?.classList?.toggle?.(UNFOCUSED_CLASS, flag);
    }
    if (!flag) {
      if (throttleTimer !== null) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
      if (queuedIds.size > 0 && flushRafId === null) {
        flushRafId = origRAF(flushQueued);
      }
    }
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && throttleTimer !== null) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
        if (queuedIds.size > 0 && flushRafId === null) {
          flushRafId = origRAF(flushQueued);
        }
      }
    });
  }

  window.__geminiLinuxRenderThrottle = {
    setUnfocused,
    isUnfocused: () => unfocused,
  };
  return window.__geminiLinuxRenderThrottle;
})();`;
}

function attachWindowRenderThrottle(win) {
  if (isBlurThrottleDisabled() || !win || win.isDestroyed?.() || renderThrottleTracked.has(win)) {
    return false;
  }
  renderThrottleTracked.add(win);

  let currentUnfocused = typeof win.isFocused === 'function' ? !win.isFocused() : false;
  let blurTimer = null;

  const clearBlurTimer = () => {
    if (blurTimer !== null) {
      clearTimeout(blurTimer);
      blurTimer = null;
    }
  };

  const syncTargetWc = (wc, nextUnfocused) => {
    if (!wc || wc.isDestroyed?.() || typeof wc.executeJavaScript !== 'function') return;
    if (!isGeminiMainPageUrl(wc.getURL?.())) return;
    const code = `${buildRenderThrottleBootstrap()}\n;window.__geminiLinuxRenderThrottle?.setUnfocused(${JSON.stringify(Boolean(nextUnfocused))});`;
    try {
      Promise.resolve(wc.executeJavaScript(code, true)).catch(() => {});
    } catch {}
  };

  const bindWc = wc => {
    if (!wc || wc.isDestroyed?.() || wc.getType?.() === 'devtools') return;
    if (!renderThrottleWcs.has(wc)) {
      renderThrottleWcs.add(wc);
      wc.on?.('dom-ready', () => {
        syncTargetWc(wc, currentUnfocused);
      });
    }
    syncTargetWc(wc, currentUnfocused);
  };

  const collectAndSync = nextUnfocused => {
    currentUnfocused = Boolean(nextUnfocused);
    const children = win.isDestroyed?.() ? [] : (win.contentView?.children || []);
    for (const view of children) {
      const wc = view?.webContents;
      if (wc && !wc.isDestroyed?.() && !isInternalOverlayUrl(wc.getURL?.())) {
        bindWc(wc);
      }
    }
  };

  collectAndSync(currentUnfocused);

  win.on?.('blur', () => {
    clearBlurTimer();
    blurTimer = setTimeout(() => {
      blurTimer = null;
      if (win.isDestroyed?.() || win.isFocused?.()) return;
      collectAndSync(true);
    }, BLUR_THROTTLE_GRACE_MS);
    blurTimer.unref?.();
  });

  win.on?.('focus', () => {
    clearBlurTimer();
    collectAndSync(false);
  });

  win.on?.('show', () => {
    if (typeof win.isFocused !== 'function' || win.isFocused()) {
      clearBlurTimer();
      collectAndSync(false);
    }
  });

  win.on?.('closed', clearBlurTimer);
  return true;
}

function isWaylandSession() {
  return Boolean(process.env.WAYLAND_DISPLAY) || String(process.env.XDG_SESSION_TYPE || '').toLowerCase() === 'wayland';
}

function isValidBounds(b) {
  return Boolean(
    b &&
    Number.isFinite(b.x) &&
    Number.isFinite(b.y) &&
    Number.isFinite(b.width) &&
    Number.isFinite(b.height) &&
    b.x > -30000 &&
    b.y > -30000 &&
    b.width > 0 &&
    b.height > 0
  );
}

function boundsCloseEnough(a, b, tol = 8) {
  return Boolean(
    a &&
    b &&
    Math.abs(a.x - b.x) <= tol &&
    Math.abs(a.y - b.y) <= tol &&
    Math.abs(a.width - b.width) <= tol &&
    Math.abs(a.height - b.height) <= tol
  );
}

function isNormalWindow(win) {
  return Boolean(
    win &&
    !win.isDestroyed() &&
    !win.isMinimized?.() &&
    !win.isMaximized?.() &&
    !win.isFullScreen?.()
  );
}

function getBoundsState(win, initialSuppressMs = 0) {
  let state = windowBoundsState.get(win);
  if (!state) {
    state = {
      suppressUntil: initialSuppressMs > 0 ? Date.now() + initialSuppressMs : 0,
      lastNormalBounds: null,
      restoreTimer: null,
      wrappedSetBounds: false,
    };
    windowBoundsState.set(win, state);
  }
  return state;
}

function clearRestoreTimer(state) {
  if (state.restoreTimer !== null) {
    clearTimeout(state.restoreTimer);
    state.restoreTimer = null;
  }
}

function wrapSetBounds(win, state) {
  if (state.wrappedSetBounds || typeof win.setBounds !== 'function') return;
  const originalSetBounds = win.setBounds.bind(win);
  state.wrappedSetBounds = true;
  win.setBounds = (bounds, animate) => {
    state.suppressUntil = Math.max(state.suppressUntil, Date.now() + 250);
    if (isValidBounds(bounds) && isNormalWindow(win)) {
      state.lastNormalBounds = {x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height};
    }
    return originalSetBounds(bounds, animate);
  };
}

function trackMainWindowBounds(win, onBoundsChange) {
  if (!win || win.isDestroyed() || mainBoundsTracked.has(win) || typeof onBoundsChange !== 'function') return;
  mainBoundsTracked.add(win);
  const state = getBoundsState(win, 300);
  state.suppressUntil = Math.max(state.suppressUntil, Date.now() + 300);
  wrapSetBounds(win, state);

  const handleBoundsEvent = () => {
    if (!isNormalWindow(win) || !win.isVisible()) return;
    if (Date.now() < state.suppressUntil) return;
    try {
      const b = win.getBounds();
      if (isValidBounds(b)) state.lastNormalBounds = b;
    } catch {}
    onBoundsChange();
  };

  win.on('move', handleBoundsEvent);
  win.on('resize', handleBoundsEvent);
  win.on('closed', () => clearRestoreTimer(state));
  attachWindowRenderThrottle(win);
}

function hideMainWindow(win) {
  if (!win || win.isDestroyed()) return;
  const state = getBoundsState(win);
  clearRestoreTimer(state);
  if (win.isVisible() && isNormalWindow(win)) {
    try {
      const b = win.getBounds();
      if (isValidBounds(b)) state.lastNormalBounds = b;
    } catch {}
  }
  state.suppressUntil = Math.max(state.suppressUntil, Date.now() + 300);
  win.hide();
}

function showMainWindow(win) {
  if (!win || win.isDestroyed()) return;
  const state = getBoundsState(win);
  clearRestoreTimer(state);
  const wasHidden = !win.isVisible();
  const wayland = isWaylandSession();
  let target = null;

  if (isNormalWindow(win)) {
    let cur = null;
    try {
      cur = win.getBounds();
    } catch {}
    if (isValidBounds(cur)) {
      if (
        !wayland &&
        state.lastNormalBounds &&
        cur.x === 0 &&
        cur.y === 0 &&
        (state.lastNormalBounds.x !== 0 || state.lastNormalBounds.y !== 0)
      ) {
        target = state.lastNormalBounds;
      } else {
        target = cur;
      }
    } else if (isValidBounds(state.lastNormalBounds)) {
      target = state.lastNormalBounds;
    }
  }

  state.suppressUntil = Math.max(state.suppressUntil, Date.now() + 350);
  win.show();

  if (wasHidden && !wayland && target && isNormalWindow(win)) {
    const reapply = () => {
      if (!isNormalWindow(win) || !win.isVisible()) return;
      try {
        const now = win.getBounds();
        if (!boundsCloseEnough(now, target, 8)) {
          state.suppressUntil = Math.max(state.suppressUntil, Date.now() + 250);
          win.setBounds(target);
        }
      } catch {}
    };
    reapply();
    state.restoreTimer = setTimeout(() => {
      state.restoreTimer = null;
      reapply();
    }, 80);
    state.restoreTimer.unref?.();
  }
}

function toggleMainWindow(win, showFn, hideFn) {
  const target = win && !win.isDestroyed() ? win : mainWindow();
  const visible = Boolean(target && !target.isDestroyed() && target.isVisible() && !target.isMinimized?.());
  const shouldHide = visible && (isWaylandSession() || Boolean(target.isFocused?.()));
  if (shouldHide) {
    hideFn?.();
  } else {
    showFn?.();
  }
}

function syncMinichatMouseEvents(win, state, stopPoll) {
  if (!state) return;
  if (state.ignoresMouseEvents) {
    state.ignoresMouseEvents = false;
    stopPoll?.();
    if (win && !win.isDestroyed()) {
      try { win.setIgnoreMouseEvents(false); } catch {}
    }
  }
}

function trackMinichatBounds(win, onMove, onResize) {
  if (!win || win.isDestroyed() || minichatBoundsTracked.has(win)) return;
  minichatBoundsTracked.add(win);
  const state = getBoundsState(win, 250);
  state.suppressUntil = Math.max(state.suppressUntil, Date.now() + 250);
  wrapSetBounds(win, state);
  let showRefreshTimer = null;

  const clearShowRefreshTimer = () => {
    if (showRefreshTimer !== null) {
      clearTimeout(showRefreshTimer);
      showRefreshTimer = null;
    }
  };

  const refreshMinichatSurface = () => {
    if (!win || win.isDestroyed()) return;
    try { win.setIgnoreMouseEvents(false); } catch {}
    try { win.webContents?.invalidate?.(); } catch {}
  };

  win.on('show', () => {
    state.suppressUntil = Math.max(state.suppressUntil, Date.now() + 200);
    if (!isWaylandSession()) return;
    clearShowRefreshTimer();
    refreshMinichatSurface();
    showRefreshTimer = setTimeout(() => {
      showRefreshTimer = null;
      if (!win.isDestroyed() && win.isVisible()) {
        refreshMinichatSurface();
      }
    }, 60);
    showRefreshTimer.unref?.();
  });
  win.on('hide', clearShowRefreshTimer);
  win.on('closed', clearShowRefreshTimer);
  win.on('move', () => {
    if (win.isDestroyed() || !win.isVisible() || Date.now() < state.suppressUntil) return;
    onMove?.();
  });
  win.on('resize', () => {
    if (win.isDestroyed() || !win.isVisible() || Date.now() < state.suppressUntil) return;
    onResize?.();
  });
}

function suppressShortcut() {
  if (!setting('disableShortcutInFullScreen', true)) return false;
  if (isWaylandSession()) return false;
  try {
    const info = addon().getForegroundAppInfo();
    if (!info.hwnd || info.processId === process.pid) return false;
    const b = info.bounds;
    return screen.getAllDisplays().some(({bounds: d}) =>
      Math.abs(b.x - d.x) <= 2 && Math.abs(b.y - d.y) <= 2 &&
      b.width >= d.width - 2 && b.height >= d.height - 2);
  } catch (error) {
    console.error('[linux] Cannot read foreground window:', error.message);
    return false;
  }
}

function registerMainShortcut() {
  const shortcut = setting('shortcut', 'Alt+G');
  const nextAccel = accelerator(shortcut);
  const prev = shortcutState.main;
  if (prev && prev.accel === nextAccel && prev.registered && (!nextAccel || globalShortcut.isRegistered(nextAccel))) {
    return;
  }
  if (prev?.registered && mainShortcut) globalShortcut.unregister(mainShortcut);
  let registered = !nextAccel;
  try {
    if (nextAccel) registered = globalShortcut.register(nextAccel, () => {
      if (suppressShortcut()) return;
      const win = mainWindow();
      emit({cmd: win?.isVisible() && win.isFocused() ? 'HIDE' : 'SHOW'});
    });
  } catch (error) {
    console.error('[linux] Cannot register shortcut:', error.message);
  }
  mainShortcut = registered ? nextAccel : null;
  shortcutState.main = {accel: nextAccel, registered};
  emit({cmd: 'HOTKEY_STATUS', slot: 'main', shortcut, registered, error: registered ? null : 'REGISTRATION_FAILED'});
}

function registerStcShortcut() {
  if (process.env.GEMINI_ENABLE_SPEAK_TO_WINDOW !== 'true') {
    if (stcShortcut) globalShortcut.unregister(stcShortcut);
    stcShortcut = null;
    shortcutState.stc = null;
    return;
  }
  const shortcut = setting('stcShortcut', 'Alt+Shift+D');
  const nextAccel = accelerator(shortcut);
  const prev = shortcutState.stc;
  if (prev && prev.accel === nextAccel && prev.registered && (!nextAccel || globalShortcut.isRegistered(nextAccel))) {
    return;
  }
  if (prev?.registered && stcShortcut) globalShortcut.unregister(stcShortcut);
  let registered = !nextAccel;
  if (nextAccel) {
    try {
      registered = globalShortcut.register(nextAccel, () => {
        if (!suppressShortcut()) emit({cmd: 'STC_TRIGGER'});
      });
      if (!registered) console.error('[linux] Cannot register Speak to Window shortcut');
    } catch (error) {
      console.error('[linux] Cannot register Speak to Window shortcut:', error.message);
    }
  }
  stcShortcut = registered ? nextAccel : null;
  shortcutState.stc = {accel: nextAccel, registered};
  emit({cmd: 'HOTKEY_STATUS', slot: 'stc', shortcut, registered, error: registered ? null : 'REGISTRATION_FAILED'});
}

function registerMinichatShortcut() {
  const enabled = !!setting('minichatEnabled', false);
  if (!enabled) {
    if (minichatShortcut) globalShortcut.unregister(minichatShortcut);
    minichatShortcut = null;
    shortcutState.minichat = null;
    return;
  }
  const shortcut = setting('minichatShortcut', 'None');
  const nextAccel = accelerator(shortcut);
  const prev = shortcutState.minichat;
  if (prev && prev.enabled === enabled && prev.accel === nextAccel && prev.registered && (!nextAccel || globalShortcut.isRegistered(nextAccel))) {
    return;
  }
  if (prev?.registered && minichatShortcut) globalShortcut.unregister(minichatShortcut);
  let registered = !nextAccel;
  if (nextAccel) {
    try {
      registered = globalShortcut.register(nextAccel, () => {
        if (!suppressShortcut()) emit({cmd: 'MINICHAT_TRIGGER'});
      });
      if (!registered) console.error('[linux] Cannot register Mini chat shortcut');
    } catch (error) {
      console.error('[linux] Cannot register Mini chat shortcut:', error.message);
    }
  }
  minichatShortcut = registered ? nextAccel : null;
  shortcutState.minichat = {enabled, accel: nextAccel, registered};
  emit({cmd: 'HOTKEY_STATUS', slot: 'minichat', shortcut, registered, error: registered ? null : 'REGISTRATION_FAILED'});
}

function refreshTrayMenu() {
  if (!tray || tray.isDestroyed?.() || !emit || !translate) return;
  const template = [
    {label: translate('tray_show'), click: () => emit({cmd: 'SHOW'})},
    {label: translate('tray_hide'), click: () => emit({cmd: 'HIDE'})},
    {label: translate('reload_gemini'), click: () => reloadMainWindow()},
    {type: 'separator'},
    {label: translate('tray_settings'), click: () => emit({cmd: 'OPEN_SETTINGS'})},
    ...(isDevToolsMenuEnabled() ? [{label: trayDevToolsLabel(), click: () => openDevTools()}] : []),
    ...(hasAnyEnabledUserscripts() ? [{label: trayDisableAllScriptsLabel(), click: () => disableAllUserscriptsFromTray()}] : []),
    {label: translate('switch_account'), click: () => emit({cmd: 'SWITCH_ACCOUNT'})},
    {label: translate('sign_out'), click: () => emit({cmd: 'SIGN_OUT'})},
    {type: 'separator'},
    {label: translate('tray_quit'), click: () => emit({cmd: 'QUIT'})},
  ];
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function start(callback, getSetting, getTranslation) {
  if (emit) return;
  emit = callback;
  setting = getSetting;
  translate = getTranslation;
  emit({cmd: 'PIPE_CONNECTED'});
  if (!setAutostart(!!setting('openAtLogin', true))) {
    emit({cmd: 'CONFIG_CHANGED', key: 'openAtLogin', value: autostartStatus()});
  }
  const icon = nativeImage.createFromPath(path.join(__dirname, '../assets/icon.png')).resize({width: 24, height: 24});
  tray = new Tray(icon);
  tray.setToolTip('Gemini');
  refreshTrayMenu();
  try {
    require('./linux-userscripts.cjs').onStateChanged(() => refreshTrayMenu());
  } catch {}
  tray.on('click', () => emit({cmd: 'SHOW'}));
  registerMainShortcut();
  registerStcShortcut();
  registerMinichatShortcut();
}

function send(message) {
  if (!emit || !message) return;
  if (message.cmd === 'ROTATE_LOGS') {
    queueMicrotask(() => emit?.({cmd: 'LOGS_ROTATED'}));
    return;
  }
  if (message.cmd !== 'CONFIG_CHANGED') return;
  const keys = String(message.key || '').split(',').filter(Boolean);
  for (const key of keys) {
    switch (key) {
      case 'shortcut': registerMainShortcut(); break;
      case 'stcShortcut':
      case 'speakToWindowEnabled': registerStcShortcut(); break;
      case 'minichatShortcut':
      case 'minichatEnabled': registerMinichatShortcut(); break;
      case 'openAtLogin': {
        setAutostart(!!message.value);
        // Match the result on disk. Do not report a failed write as success.
        queueMicrotask(() => emit?.({cmd: 'CONFIG_CHANGED', key: 'openAtLogin', value: autostartStatus()}));
        break;
      }
    }
  }
}

function stop() {
  if (proactiveRefreshTimer) {
    clearTimeout(proactiveRefreshTimer);
    proactiveRefreshTimer = null;
  }
  globalShortcut.unregisterAll();
  mainShortcut = null;
  stcShortcut = null;
  minichatShortcut = null;
  shortcutState = {main: null, stc: null, minichat: null};
  tray?.destroy();
  tray = null;
  emit = null;
}

function updates() {
  return Promise.resolve({status: 'unavailable', message: 'Updates are managed by your system package manager.'});
}

function removeTreeBestEffort(target) {
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || !st.isDirectory()) return true;
  } catch (err) {
    return err?.code === 'ENOENT';
  }
  try {
    if (addon()?.removeTreeBestEffort?.(target) === true) return true;
  } catch {}
  try {
    fs.rmSync(target, {recursive: true, force: true});
    return true;
  } catch (err) {
    return err?.code === 'ENOENT';
  }
}

function purgeConnectedFoldersStore(accountKey) {
  const storePath = path.join(dataDir(), 'connected_folders.json');
  let raw;
  try {
    raw = fs.readFileSync(storePath, 'utf8');
  } catch (err) {
    return {userAlias: '', storeUpdated: err?.code === 'ENOENT'};
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {userAlias: '', storeUpdated: false};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      parsed.version !== 2 || !parsed.accounts || typeof parsed.accounts !== 'object' || Array.isArray(parsed.accounts)) {
    return {userAlias: '', storeUpdated: false};
  }
  const entry = Object.prototype.hasOwnProperty.call(parsed.accounts, accountKey) ? parsed.accounts[accountKey] : null;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return {userAlias: '', storeUpdated: true};
  }
  const userAlias = typeof entry.userAlias === 'string' && /^user[1-9][0-9]{0,11}$/.test(entry.userAlias)
    ? entry.userAlias
    : '';
  const hasMounted = Array.isArray(entry.mounted) && entry.mounted.length > 0;
  const hasByChat = entry.byChat != null;
  const hasSearch = entry.allowFolderSearch === true;
  const hasAlertsOff = entry.backupAlertsOff === true;
  const isPending = entry.pendingPurge === true;
  if (!hasMounted && !hasByChat && !hasSearch && !hasAlertsOff && isPending && userAlias !== '') {
    return {userAlias, storeUpdated: true};
  }
  const nextAccounts = {};
  for (const [k, v] of Object.entries(parsed.accounts)) {
    nextAccounts[k] = k === accountKey
      ? (userAlias !== '' ? {userAlias, pendingPurge: true} : {pendingPurge: true})
      : v;
  }
  const nextStore = {...parsed, accounts: nextAccounts};
  const tmpPath = `${storePath}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(nextStore, null, 2), {mode: 0o600});
    fs.renameSync(tmpPath, storePath);
    return {userAlias, storeUpdated: true};
  } catch {
    try { fs.unlinkSync(tmpPath); } catch {}
    return {userAlias, storeUpdated: false};
  }
}

function offlinePurgeAccount(accountKey) {
  if (typeof accountKey !== 'string' || !/^[0-9a-f]{64}$/.test(accountKey)) return true;
  const {userAlias, storeUpdated} = purgeConnectedFoldersStore(accountKey);
  const root = tasksDir();
  let removed = removeTreeBestEffort(path.join(root, accountKey));
  if (userAlias && !removeTreeBestEffort(path.join(root, userAlias))) {
    removed = false;
  }
  return Boolean(storeUpdated && removed);
}

async function openSettings(kind) {
  if (kind === 'startupapps') {
    fs.mkdirSync(path.dirname(autostartFile()), {recursive: true});
    const error = await shell.openPath(path.dirname(autostartFile()));
    if (!error) return true;
  }
  if (kind === 'windowsupdate') {
    await dialog.showMessageBox({
      type: 'info',
      title: 'Gemini',
      message: 'Updates and sandboxing are managed by your Linux system.',
      detail: 'Install bubblewrap (bwrap) via your package manager if isolated command sandboxing is unavailable.'
    });
    return true;
  }
  const desktops = (process.env.XDG_CURRENT_DESKTOP || '').toLowerCase();
  const isSound = kind === 'sound';
  const command = desktops.includes('kde') ? 'systemsettings' : desktops.includes('gnome') ? 'gnome-control-center' : null;
  const args = isSound ? (command === 'systemsettings' ? ['kcm_pulseaudio'] : ['sound']) : [];
  if (command) {
    const child = spawn(command, args, {detached: true, stdio: 'ignore'});
    child.once('error', () => dialog.showMessageBox({
      type: 'info',
      message: isSound ? 'Open your desktop sound settings.' : 'Open your desktop privacy settings.',
    }));
    child.unref();
  } else if (isSound) {
    await dialog.showMessageBox({
      type: 'info',
      message: 'Open your desktop sound settings.',
      detail: 'Check your microphone input device and volume.'
    });
  } else {
    await dialog.showMessageBox({type: 'info', message: 'Open your desktop privacy settings.',
      detail: 'Check camera and microphone access. You can also change site permissions in Gemini settings.'});
  }
  return true;
}

// --- Linux OAuth Loopback & Token Management for GeminiConnector ---

const OAUTH_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/auth';
const OAUTH_TOKEN_ENDPOINT = 'https://www.googleapis.com/oauth2/v4/token';
const OAUTH_USERINFO_ENDPOINT = 'https://www.googleapis.com/oauth2/v2/userinfo';
const OAUTH_DEFAULT_CLIENT_ID = '839509190550-l232s7lupkp6f57818eshd7u4sl4920h.apps.googleusercontent.com';
const OAUTH_SECRET_ENC = [
  0x1d, 0x15, 0x19, 0x09, 0x0a, 0x02, 0x77, 0x39, 0x3e, 0x3f, 0x38, 0x6a,
  0x1d, 0x19, 0x31, 0x0e, 0x17, 0x16, 0x03, 0x1c, 0x0e, 0x1f, 0x32, 0x11,
  0x1b, 0x69, 0x6b, 0x2a, 0x32, 0x1c, 0x19, 0x18, 0x08, 0x29, 0x34,
];
const OAUTH_DEFAULT_SCOPES = [
  'openid',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/assistant',
  'https://www.googleapis.com/auth/client_channel',
  'https://www.googleapis.com/auth/gemini',
  'https://www.googleapis.com/auth/experimentsandconfigs',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/supportcontent',
  'https://www.googleapis.com/auth/flexible-api',
  'https://www.googleapis.com/auth/drive',
].join(' ');
const DRIVE_OAUTH_SCOPE = 'https://www.googleapis.com/auth/drive';

let authHooks = null;
let cachedAuth = null;
let refreshPromise = null;
let oauthPromise = null;
let lastRefreshAt = 0;
let proactiveRefreshTimer = null;

function oauthClientId() {
  return process.env.GEMINI_OAUTH_CLIENT_ID || OAUTH_DEFAULT_CLIENT_ID;
}

function oauthClientSecret() {
  return process.env.GEMINI_OAUTH_CLIENT_SECRET || Buffer.from(OAUTH_SECRET_ENC.map(b => b ^ 0x5a)).toString('utf8');
}

function computeAccountKey(subject) {
  return crypto.createHash('sha256').update(`gemini-linux-connector-acct-v1:${subject || 'default'}`, 'utf8').digest('hex');
}

function loadSavedAuth() {
  try {
    const raw = fs.readFileSync(authFile(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  return null;
}

function saveAuth(data) {
  const filename = authFile();
  try {
    fs.mkdirSync(path.dirname(filename), {recursive: true, mode: 0o700});
    const tmp = `${filename}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), {mode: 0o600});
    fs.renameSync(tmp, filename);
  } catch (error) {
    console.error('[linux] Cannot save connector auth:', error.message);
  }
}

function scheduleProactiveRefresh(auth) {
  if (proactiveRefreshTimer) {
    clearTimeout(proactiveRefreshTimer);
    proactiveRefreshTimer = null;
  }
  if (!auth?.refreshToken || !auth?.expiresAtMs) return;
  const delay = Math.min(2_147_483_647, Math.max(5_000, Number(auth.expiresAtMs) - 90_000 - Date.now()));
  proactiveRefreshTimer = setTimeout(() => {
    proactiveRefreshTimer = null;
    refreshConnectorToken(true).catch(() => {});
  }, delay);
  proactiveRefreshTimer.unref?.();
}

function pushTokenToConnector(auth) {
  scheduleProactiveRefresh(auth);
  if (!authHooks?.setToken) return;
  if (auth && auth.accessToken && auth.accountKey) {
    authHooks.setToken(auth.accessToken, Number(auth.expiresAtMs) || 0, auth.accountKey);
  } else {
    authHooks.setToken('', 0, '');
  }
  try {
    const res = authHooks.onAuthChanged?.();
    if (res && typeof res.catch === 'function') res.catch(() => {});
  } catch {}
}

function decodeJwtPayload(jwt) {
  if (typeof jwt !== 'string') return null;
  const parts = jwt.split('.');
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

async function fetchAccountIdentity(accessToken, idToken) {
  const claims = decodeJwtPayload(idToken);
  if (claims && (claims.sub || claims.email)) {
    return {subject: String(claims.sub || claims.email), email: String(claims.email || '')};
  }
  try {
    const resp = await fetch(OAUTH_USERINFO_ENDPOINT, {
      headers: {Authorization: `Bearer ${accessToken}`},
    });
    if (resp.ok) {
      const info = await resp.json();
      if (info && (info.id || info.email)) {
        return {subject: String(info.id || info.email), email: String(info.email || '')};
      }
    }
  } catch {}
  return {subject: 'default', email: ''};
}

async function refreshConnectorToken(force = false) {
  if (process.env.GEMINI_ACCESS_TOKEN) {
    const envAuth = {
      accessToken: process.env.GEMINI_ACCESS_TOKEN,
      expiresAtMs: Date.now() + 3600_000,
      accountKey: computeAccountKey('env-token'),
    };
    cachedAuth = envAuth;
    pushTokenToConnector(envAuth);
    return true;
  }
  if (!cachedAuth) cachedAuth = loadSavedAuth();
  if (!cachedAuth?.refreshToken) return false;
  if (!force && cachedAuth.accessToken && cachedAuth.expiresAtMs > Date.now() + 60_000 && Date.now() - lastRefreshAt < 10_000) {
    pushTokenToConnector(cachedAuth);
    return true;
  }
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    try {
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: cachedAuth.clientId || oauthClientId(),
        client_secret: cachedAuth.clientSecret || oauthClientSecret(),
        refresh_token: cachedAuth.refreshToken,
      });
      const resp = await fetch(OAUTH_TOKEN_ENDPOINT, {
        method: 'POST',
        headers: {'Content-Type': 'application/x-www-form-urlencoded'},
        body: body.toString(),
      });
      const text = await resp.text();
      if (!resp.ok) {
        console.warn('[linux] Connector token refresh failed:', resp.status, text);
        if (resp.status === 400 || resp.status === 401) {
          let errCode = '';
          try { errCode = JSON.parse(text)?.error || ''; } catch {}
          if (errCode === 'invalid_grant' || errCode === 'unauthorized_client') {
            const oldKey = cachedAuth?.accountKey;
            cachedAuth = null;
            try { fs.rmSync(authFile(), {force: true}); } catch {}
            pushTokenToConnector(null);
            if (oldKey) authHooks?.clearAccount?.(oldKey);
          }
        }
        return false;
      }
      const tokenResp = JSON.parse(text);
      if (!tokenResp?.access_token) return false;
      const expiresIn = Number(tokenResp.expires_in) || 3600;
      cachedAuth = {
        ...cachedAuth,
        accessToken: tokenResp.access_token,
        expiresAtMs: Date.now() + expiresIn * 1000,
        ...(tokenResp.refresh_token ? {refreshToken: tokenResp.refresh_token} : {}),
        ...(typeof tokenResp.scope === 'string' && tokenResp.scope.trim()
          ? {scopes: tokenResp.scope.trim().split(/\s+/).filter(Boolean)}
          : {}),
        accountKey: cachedAuth.accountKey || computeAccountKey(cachedAuth.email || 'default'),
      };
      lastRefreshAt = Date.now();
      saveAuth(cachedAuth);
      pushTokenToConnector(cachedAuth);
      return true;
    } catch (error) {
      console.warn('[linux] Connector token refresh error:', error.message);
      return false;
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

const LINUX_SETTINGS_MESSAGES = {
  en: {
    linux_tasks_auth_label: 'Google Tasks authorization',
    linux_tasks_auth_desc_unauth: 'Authorize Google OAuth to enable cloud tasks and per-chat folder attachment.',
    linux_tasks_auth_desc_auth: 'Authorized for cloud tasks and per-chat folder attachment.',
    linux_tasks_auth_desc_auth_as: 'Authorized as $1',
    linux_tasks_auth_btn_authorize: 'Authorize Tasks',
    linux_tasks_auth_btn_signout: 'Sign out Tasks',
    linux_tasks_auth_failed: 'Tasks authorization failed: $1',
    linux_tasks_command_sandbox_label: 'Command sandbox (bubblewrap)',
    linux_tasks_command_sandbox_desc: 'Run local task commands inside bubblewrap isolation. Turn off to execute directly on the host.',
    linux_tasks_restrict_files_label: 'Restrict file tools to connected folders',
    linux_tasks_restrict_files_desc: 'Limit file reading, search, and editing to connected folders. Turn off for full user filesystem access.',
    linux_tasks_browser_tools_label: 'Built-in browser tools (CDP)',
    linux_tasks_browser_tools_desc: 'Enable built-in browser tools via local CDP (9222/9223). Keep this off if you already configured chrome-devtools-mcp or another browser MCP server to avoid tool conflicts.',
    linux_tasks_browser_scripts_label: 'Allow Gemini to run scripts on pages',
    linux_tasks_browser_scripts_desc: 'Enable browser_evaluate_script to read structured page data. Only active when built-in browser tools are enabled.',
    linux_tasks_antigravity_mcp_label: 'Use Antigravity MCP configuration',
    linux_tasks_antigravity_mcp_desc_on: 'Currently using Antigravity config: ~/.gemini/config/mcp_config.json. Turn off to use ~/.config/gemini-desktop/mcp_config.json.',
    linux_tasks_antigravity_mcp_desc_off: 'Currently using default config: ~/.config/gemini-desktop/mcp_config.json. Turn on to use Antigravity (~/.gemini/config/mcp_config.json).',
    linux_tasks_file_backups_label: 'Back up files before editing',
    linux_tasks_file_backups_desc: 'Save a copy of existing files before Gemini file tools overwrite or edit them (kept for 24 hours). Off by default.',
    linux_tasks_connector_starting: 'Local connector is starting or unavailable.',
    linux_oauth_connected_title: 'Gemini Tasks Connected',
    linux_oauth_connected_detail: 'Authorization succeeded. You can close this browser tab and return to Gemini.',
    linux_oauth_failed_title: 'Authorization Failed',
    linux_oauth_failed_detail: 'Unable to authorize local tasks. Please try again from Gemini.',
    linux_desktop_settings_menu_item: 'Desktop settings',
    linux_tray_devtools: 'Open DevTools',
    linux_tray_disable_all_scripts: 'Disable all scripts',
    linux_capture_entire_screen: 'Entire screen',
    linux_capture_shared_source: 'Shared screen or window',
  },
  zh_CN: {
    linux_tasks_auth_label: 'Google 任务授权',
    linux_tasks_auth_desc_unauth: '完成 Google OAuth 授权以启用云端任务及对话内文件夹关联。',
    linux_tasks_auth_desc_auth: '已授权云端任务及对话内文件夹关联。',
    linux_tasks_auth_desc_auth_as: '已授权账号：$1',
    linux_tasks_auth_btn_authorize: '授权任务',
    linux_tasks_auth_btn_signout: '取消授权',
    linux_tasks_auth_failed: '任务授权失败：$1',
    linux_tasks_command_sandbox_label: '命令沙盒（bubblewrap）',
    linux_tasks_command_sandbox_desc: '在 bubblewrap 隔离环境中执行本地任务命令。关闭后将直接在宿主机执行。',
    linux_tasks_restrict_files_label: '将文件工具限制在已关联文件夹内',
    linux_tasks_restrict_files_desc: '仅允许读写和搜索已关联文件夹内的文件。关闭后将允许访问当前用户的完整文件系统。',
    linux_tasks_browser_tools_label: '内置浏览器工具（CDP）',
    linux_tasks_browser_tools_desc: '通过本地 CDP（9222/9223）启用内置浏览器工具。如果你已在 MCP 中配置了 chrome-devtools-mcp 等浏览器服务，请关闭此项以避免冲突。',
    linux_tasks_browser_scripts_label: '允许 Gemini 在页面上运行脚本',
    linux_tasks_browser_scripts_desc: '启用 browser_evaluate_script 以读取结构化页面数据。仅在开启内置浏览器工具时生效。',
    linux_tasks_antigravity_mcp_label: '接入 Antigravity MCP 配置',
    linux_tasks_antigravity_mcp_desc_on: '当前使用 Antigravity 配置：~/.gemini/config/mcp_config.json。关闭后将改用 ~/.config/gemini-desktop/mcp_config.json。',
    linux_tasks_antigravity_mcp_desc_off: '当前使用默认配置：~/.config/gemini-desktop/mcp_config.json。开启后将接入 ~/.gemini/config/mcp_config.json。',
    linux_tasks_file_backups_label: '文件修改前备份',
    linux_tasks_file_backups_desc: '在 Gemini 文件工具覆盖或编辑现有文件前保存副本（保留 24 小时）。默认关闭。',
    linux_tasks_connector_starting: '本地连接器正在启动或暂不可用。',
    linux_oauth_connected_title: 'Gemini 任务已连接',
    linux_oauth_connected_detail: '授权成功，你可以关闭此浏览器标签页并返回 Gemini。',
    linux_oauth_failed_title: '授权失败',
    linux_oauth_failed_detail: '无法授权本地任务，请返回 Gemini 重试。',
    linux_desktop_settings_menu_item: '桌面版设置',
    linux_tray_devtools: '打开开发者工具',
    linux_tray_disable_all_scripts: '禁用全部脚本',
    linux_capture_entire_screen: '整个屏幕',
    linux_capture_shared_source: '共享的屏幕或窗口',
  },
  zh_TW: {
    linux_tasks_auth_label: 'Google 任務授權',
    linux_tasks_auth_desc_unauth: '完成 Google OAuth 授權以啟用雲端任務及對話內資料夾連結。',
    linux_tasks_auth_desc_auth: '已授權雲端任務及對話內資料夾連結。',
    linux_tasks_auth_desc_auth_as: '已授權帳號：$1',
    linux_tasks_auth_btn_authorize: '授權任務',
    linux_tasks_auth_btn_signout: '取消授權',
    linux_tasks_auth_failed: '任務授權失敗：$1',
    linux_tasks_command_sandbox_label: '指令沙盒（bubblewrap）',
    linux_tasks_command_sandbox_desc: '在 bubblewrap 隔離環境中執行本機任務指令。關閉後將直接在主機執行。',
    linux_tasks_restrict_files_label: '將檔案工具限制於已連結資料夾內',
    linux_tasks_restrict_files_desc: '僅允許讀寫與搜尋已連結資料夾內的檔案。關閉後將允許存取目前使用者的完整檔案系統。',
    linux_tasks_browser_tools_label: '內建瀏覽器工具（CDP）',
    linux_tasks_browser_tools_desc: '透過本機 CDP（9222/9223）啟用內建瀏覽器工具。若你已在 MCP 中設定 chrome-devtools-mcp 等瀏覽器服務，請關閉此項以避免衝突。',
    linux_tasks_browser_scripts_label: '允許 Gemini 在頁面上執行指令碼',
    linux_tasks_browser_scripts_desc: '啟用 browser_evaluate_script 以讀取結構化頁面資料。僅在開啟內建瀏覽器工具時生效。',
    linux_tasks_antigravity_mcp_label: '接入 Antigravity MCP 設定',
    linux_tasks_antigravity_mcp_desc_on: '目前使用 Antigravity 設定：~/.gemini/config/mcp_config.json。關閉後將改用 ~/.config/gemini-desktop/mcp_config.json。',
    linux_tasks_antigravity_mcp_desc_off: '目前使用預設設定：~/.config/gemini-desktop/mcp_config.json。開啟後將接入 ~/.gemini/config/mcp_config.json。',
    linux_tasks_file_backups_label: '修改檔案前備份',
    linux_tasks_file_backups_desc: '在 Gemini 檔案工具覆寫或編輯現有檔案前儲存副本（保留 24 小時）。預設關閉。',
    linux_tasks_connector_starting: '本機連接器正在啟動或暫時無法使用。',
    linux_oauth_connected_title: 'Gemini 任務已連線',
    linux_oauth_connected_detail: '授權成功，你可以關閉此瀏覽器分頁並返回 Gemini。',
    linux_oauth_failed_title: '授權失敗',
    linux_oauth_failed_detail: '無法授權本機任務，請返回 Gemini 重試。',
    linux_desktop_settings_menu_item: '桌面版設定',
    linux_tray_devtools: '開啟開發人員工具',
    linux_tray_disable_all_scripts: '停用全部腳本',
    linux_capture_entire_screen: '整個螢幕',
    linux_capture_shared_source: '共用的螢幕或視窗',
  },
  ja: {
    linux_tasks_auth_label: 'Google タスク認証',
    linux_tasks_auth_desc_unauth: 'Google OAuth を認証して、クラウドタスクとチャット内のフォルダ連携を有効にします。',
    linux_tasks_auth_desc_auth: 'クラウドタスクとチャット内のフォルダ連携が認証されています。',
    linux_tasks_auth_desc_auth_as: '認証済みアカウント: $1',
    linux_tasks_auth_btn_authorize: 'タスクを認証',
    linux_tasks_auth_btn_signout: '認証を解除',
    linux_tasks_auth_failed: 'タスクの認証に失敗しました: $1',
    linux_tasks_command_sandbox_label: 'コマンド サンドボックス（bubblewrap）',
    linux_tasks_command_sandbox_desc: 'ローカル タスクのコマンドを bubblewrap の隔離環境で実行します。オフにするとホスト上で直接実行されます。',
    linux_tasks_restrict_files_label: 'ファイルツールを接続済みフォルダに制限',
    linux_tasks_restrict_files_desc: 'ファイルの読み取り、検索、編集を接続済みフォルダ内に制限します。オフにするとユーザーのファイルシステム全体にアクセスできます。',
    linux_tasks_browser_tools_label: '組み込みブラウザツール（CDP）',
    linux_tasks_browser_tools_desc: 'ローカル CDP（9222/9223）経由で組み込みブラウザツールを有効にします。MCP で chrome-devtools-mcp 等を設定済みの場合は競合を避けるためオフにしてください。',
    linux_tasks_browser_scripts_label: 'ページ上で Gemini のスクリプト実行を許可',
    linux_tasks_browser_scripts_desc: '構造化されたページデータを読み取る browser_evaluate_script を有効にします。組み込みブラウザツールがオンの場合のみ有効です。',
    linux_tasks_antigravity_mcp_label: 'Antigravity MCP 設定を使用',
    linux_tasks_antigravity_mcp_desc_on: '現在 Antigravity 設定を使用中: ~/.gemini/config/mcp_config.json。オフにすると ~/.config/gemini-desktop/mcp_config.json を使用します。',
    linux_tasks_antigravity_mcp_desc_off: '現在デフォルト設定を使用中: ~/.config/gemini-desktop/mcp_config.json。オンにすると ~/.gemini/config/mcp_config.json を使用します。',
    linux_tasks_file_backups_label: '編集前にファイルをバックアップ',
    linux_tasks_file_backups_desc: 'Gemini のファイルツールが既存ファイルを上書きまたは編集する前にコピーを保存します（24 時間保持）。デフォルトではオフです。',
    linux_tasks_connector_starting: 'ローカル コネクタを起動中または利用できません。',
    linux_oauth_connected_title: 'Gemini タスクに接続しました',
    linux_oauth_connected_detail: '認証が完了しました。このタブを閉じて Gemini に戻ることができます。',
    linux_oauth_failed_title: '認証に失敗しました',
    linux_oauth_failed_detail: 'ローカル タスクを認証できませんでした。Gemini からもう一度お試しください。',
    linux_desktop_settings_menu_item: 'デスクトップ設定',
    linux_tray_devtools: '開発者ツールを開く',
    linux_tray_disable_all_scripts: 'すべてのスクリプトを無効化',
    linux_capture_entire_screen: '画面全体',
    linux_capture_shared_source: '共有画面またはウィンドウ',
  },
  ko: {
    linux_tasks_auth_label: 'Google 작업 인증',
    linux_tasks_auth_desc_unauth: 'Google OAuth를 인증하여 클라우드 작업 및 채팅별 폴더 연결을 활성화합니다.',
    linux_tasks_auth_desc_auth: '클라우드 작업 및 채팅별 폴더 연결이 인증되었습니다.',
    linux_tasks_auth_desc_auth_as: '인증된 계정: $1',
    linux_tasks_auth_btn_authorize: '작업 인증',
    linux_tasks_auth_btn_signout: '인증 해제',
    linux_tasks_auth_failed: '작업 인증 실패: $1',
    linux_tasks_command_sandbox_label: '명령 샌드박스(bubblewrap)',
    linux_tasks_command_sandbox_desc: 'bubblewrap 격리 환경에서 로컬 작업 명령을 실행합니다. 끄면 호스트에서 직접 실행됩니다.',
    linux_tasks_restrict_files_label: '파일 도구를 연결된 폴더로 제한',
    linux_tasks_restrict_files_desc: '파일 읽기, 검색 및 편집을 연결된 폴더로 제한합니다. 끄면 현재 사용자의 전체 파일 시스템에 액세스합니다.',
    linux_tasks_browser_tools_label: '내장 브라우저 도구(CDP)',
    linux_tasks_browser_tools_desc: '로컬 CDP(9222/9223)를 통해 내장 브라우저 도구를 활성화합니다. MCP에 chrome-devtools-mcp 등을 이미 설정한 경우 충돌을 피하려면 꺼 두세요.',
    linux_tasks_browser_scripts_label: '페이지에서 Gemini 스크립트 실행 허용',
    linux_tasks_browser_scripts_desc: '구조화된 페이지 데이터를 읽기 위해 browser_evaluate_script를 활성화합니다. 내장 브라우저 도구가 켜져 있을 때만 적용됩니다.',
    linux_tasks_antigravity_mcp_label: 'Antigravity MCP 설정 사용',
    linux_tasks_antigravity_mcp_desc_on: '현재 Antigravity 설정 사용 중: ~/.gemini/config/mcp_config.json. 끄면 ~/.config/gemini-desktop/mcp_config.json을 사용합니다.',
    linux_tasks_antigravity_mcp_desc_off: '현재 기본 설정 사용 중: ~/.config/gemini-desktop/mcp_config.json. 켜면 ~/.gemini/config/mcp_config.json을 사용합니다.',
    linux_tasks_file_backups_label: '편집 전 파일 백업',
    linux_tasks_file_backups_desc: 'Gemini 파일 도구가 기존 파일을 덮어쓰거나 편집하기 전에 복사본을 저장합니다(24시간 보관). 기본값은 꺼짐입니다.',
    linux_tasks_connector_starting: '로컬 커넥터를 시작 중이거나 사용할 수 없습니다.',
    linux_oauth_connected_title: 'Gemini 작업이 연결됨',
    linux_oauth_connected_detail: '인증이 완료되었습니다. 이 브라우저 탭을 닫고 Gemini로 돌아가세요.',
    linux_oauth_failed_title: '인증 실패',
    linux_oauth_failed_detail: '로컬 작업을 인증할 수 없습니다. Gemini에서 다시 시도하세요.',
    linux_desktop_settings_menu_item: '데스크톱 설정',
    linux_tray_devtools: '개발자 도구 열기',
    linux_tray_disable_all_scripts: '모든 스크립트 비활성화',
    linux_capture_entire_screen: '전체 화면',
    linux_capture_shared_source: '공유 화면 또는 창',
  },
};

function normalizeLocale(raw) {
  const norm = String(raw || '').split('.')[0].trim().replace(/-/g, '_').toLowerCase();
  if (!norm) return null;
  if (norm === 'zh' || norm === 'zh_cn' || norm === 'zh_sg' || norm.startsWith('zh_hans')) return 'zh_CN';
  if (norm === 'zh_tw' || norm === 'zh_hk' || norm === 'zh_mo' || norm.startsWith('zh_hant')) return 'zh_TW';
  if (norm === 'ja' || norm.startsWith('ja_')) return 'ja';
  if (norm === 'ko' || norm.startsWith('ko_')) return 'ko';
  if (norm === 'en' || norm.startsWith('en_')) return 'en';
  return null;
}

function resolveLocale() {
  let raw = '';
  try { raw = app.getLocale() || ''; } catch {}
  if (!raw) raw = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '';
  return normalizeLocale(raw) || 'en';
}

function desktopSettingsLabel(preferredLocale) {
  const locale = normalizeLocale(preferredLocale) || resolveLocale();
  const dict = LINUX_SETTINGS_MESSAGES[locale] || LINUX_SETTINGS_MESSAGES.en;
  return dict.linux_desktop_settings_menu_item;
}

function trayDevToolsLabel() {
  const dict = LINUX_SETTINGS_MESSAGES[resolveLocale()] || LINUX_SETTINGS_MESSAGES.en;
  return dict.linux_tray_devtools;
}

function trayDisableAllScriptsLabel() {
  const dict = LINUX_SETTINGS_MESSAGES[resolveLocale()] || LINUX_SETTINGS_MESSAGES.en;
  return dict.linux_tray_disable_all_scripts;
}

function settingsMessages() {
  const dict = LINUX_SETTINGS_MESSAGES[resolveLocale()] || LINUX_SETTINGS_MESSAGES.en;
  return {
    linux_tasks_auth_label: dict.linux_tasks_auth_label,
    linux_tasks_auth_desc_unauth: dict.linux_tasks_auth_desc_unauth,
    linux_tasks_auth_desc_auth: dict.linux_tasks_auth_desc_auth,
    linux_tasks_auth_desc_auth_as: dict.linux_tasks_auth_desc_auth_as,
    linux_tasks_auth_btn_authorize: dict.linux_tasks_auth_btn_authorize,
    linux_tasks_auth_btn_signout: dict.linux_tasks_auth_btn_signout,
    linux_tasks_auth_failed: dict.linux_tasks_auth_failed,
    linux_tasks_command_sandbox_label: dict.linux_tasks_command_sandbox_label,
    linux_tasks_command_sandbox_desc: dict.linux_tasks_command_sandbox_desc,
    linux_tasks_restrict_files_label: dict.linux_tasks_restrict_files_label,
    linux_tasks_restrict_files_desc: dict.linux_tasks_restrict_files_desc,
    linux_tasks_browser_tools_label: dict.linux_tasks_browser_tools_label,
    linux_tasks_browser_tools_desc: dict.linux_tasks_browser_tools_desc,
    linux_tasks_browser_scripts_label: dict.linux_tasks_browser_scripts_label,
    linux_tasks_browser_scripts_desc: dict.linux_tasks_browser_scripts_desc,
    linux_tasks_antigravity_mcp_label: dict.linux_tasks_antigravity_mcp_label,
    linux_tasks_antigravity_mcp_desc_on: dict.linux_tasks_antigravity_mcp_desc_on,
    linux_tasks_antigravity_mcp_desc_off: dict.linux_tasks_antigravity_mcp_desc_off,
    linux_tasks_file_backups_label: dict.linux_tasks_file_backups_label,
    linux_tasks_file_backups_desc: dict.linux_tasks_file_backups_desc,
    linux_tasks_connector_starting: dict.linux_tasks_connector_starting,
  };
}

function completionHtml(ok, message) {
  const dict = LINUX_SETTINGS_MESSAGES[resolveLocale()] || LINUX_SETTINGS_MESSAGES.en;
  const title = ok ? dict.linux_oauth_connected_title : dict.linux_oauth_failed_title;
  const detail = ok
    ? dict.linux_oauth_connected_detail
    : (message || dict.linux_oauth_failed_detail);
  const escapedDetail = String(detail).replace(/[&<>"']/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[ch]));
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#131314;color:#e3e3e3}.card{max-width:420px;padding:28px 32px;border-radius:16px;background:#1e1f20;border:1px solid #3c4043;text-align:center}h1{font-size:18px;margin:0 0 10px}p{font-size:14px;color:#c4c7c5;line-height:1.5;margin:0}</style></head><body><div class="card"><h1>${title}</h1><p>${escapedDetail}</p>${ok ? '<script>setTimeout(()=>window.close(),1500)</script>' : ''}</div></body></html>`;
}

async function authorizeTasks() {
  if (process.env.GEMINI_ACCESS_TOKEN) {
    await refreshConnectorToken(true);
    return {ok: true};
  }
  if (!cachedAuth) cachedAuth = loadSavedAuth();
  const hasDriveScope = !cachedAuth || (cachedAuth.clientId && cachedAuth.clientId !== OAUTH_DEFAULT_CLIENT_ID)
    || (Array.isArray(cachedAuth.scopes) && cachedAuth.scopes.includes(DRIVE_OAUTH_SCOPE));
  if (hasDriveScope && cachedAuth?.accessToken && cachedAuth.expiresAtMs > Date.now() + 60_000) {
    pushTokenToConnector(cachedAuth);
    return {ok: true};
  }
  if (hasDriveScope && cachedAuth?.refreshToken) {
    const refreshed = await refreshConnectorToken(true);
    if (refreshed) return {ok: true};
  }
  if (oauthPromise) return oauthPromise;

  oauthPromise = new Promise(resolve => {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const state = crypto.randomBytes(16).toString('hex');
    const clientId = oauthClientId();
    const clientSecret = oauthClientSecret();
    let settled = false;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { server.close(); } catch {}
      oauthPromise = null;
      resolve(result);
    };

    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        if (reqUrl.pathname !== '/') {
          res.writeHead(404);
          res.end();
          return;
        }
        const errParam = reqUrl.searchParams.get('error');
        if (errParam) {
          res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
          res.end(completionHtml(false, `OAuth error: ${errParam}`));
          finish({ok: false, error: errParam});
          return;
        }
        const code = reqUrl.searchParams.get('code');
        const gotState = reqUrl.searchParams.get('state');
        if (!code || gotState !== state) {
          res.writeHead(400, {'Content-Type': 'text/html; charset=utf-8'});
          res.end(completionHtml(false, 'Invalid or mismatched OAuth state.'));
          finish({ok: false, error: 'invalid_state'});
          return;
        }
        const port = server.address().port;
        const redirectUri = `http://127.0.0.1:${port}/`;
        const body = new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: clientId,
          client_secret: clientSecret,
          code,
          code_verifier: verifier,
          redirect_uri: redirectUri,
        });
        const resp = await fetch(OAUTH_TOKEN_ENDPOINT, {
          method: 'POST',
          headers: {'Content-Type': 'application/x-www-form-urlencoded'},
          body: body.toString(),
        });
        const text = await resp.text();
        if (!resp.ok) {
          res.writeHead(500, {'Content-Type': 'text/html; charset=utf-8'});
          res.end(completionHtml(false, `Token exchange failed (${resp.status}).`));
          finish({ok: false, error: 'token_exchange_failed'});
          return;
        }
        const tokenResp = JSON.parse(text);
        if (!tokenResp?.access_token) {
          res.writeHead(500, {'Content-Type': 'text/html; charset=utf-8'});
          res.end(completionHtml(false, 'No access token returned.'));
          finish({ok: false, error: 'no_access_token'});
          return;
        }
        const identity = await fetchAccountIdentity(tokenResp.access_token, tokenResp.id_token);
        const accountKey = computeAccountKey(identity.subject);
        const expiresIn = Number(tokenResp.expires_in) || 3600;
        cachedAuth = {
          clientId,
          clientSecret,
          refreshToken: tokenResp.refresh_token || '',
          accessToken: tokenResp.access_token,
          expiresAtMs: Date.now() + expiresIn * 1000,
          scopes: typeof tokenResp.scope === 'string' && tokenResp.scope.trim()
            ? tokenResp.scope.trim().split(/\s+/).filter(Boolean)
            : [],
          accountKey,
          email: identity.email,
        };
        lastRefreshAt = Date.now();
        saveAuth(cachedAuth);
        pushTokenToConnector(cachedAuth);
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
        res.end(completionHtml(true));
        finish({ok: true});
      } catch (error) {
        try {
          res.writeHead(500, {'Content-Type': 'text/html; charset=utf-8'});
          res.end(completionHtml(false, error.message));
        } catch {}
        finish({ok: false, error: error.message});
      }
    });

    server.on('error', error => {
      finish({ok: false, error: error.message});
    });

    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const redirectUri = `http://127.0.0.1:${port}/`;
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: OAUTH_DEFAULT_SCOPES,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        access_type: 'offline',
        prompt: 'consent',
        state,
      });
      shell.openExternal(`${OAUTH_AUTH_ENDPOINT}?${params.toString()}`).catch(error => {
        finish({ok: false, error: error.message});
      });
    });

    timer = setTimeout(() => {
      finish({ok: false, error: 'timeout'});
    }, 180_000);
    timer.unref?.();
  });
  return oauthPromise;
}

function clearConnectorAuth() {
  const oldKey = cachedAuth?.accountKey || loadSavedAuth()?.accountKey || '';
  cachedAuth = null;
  lastRefreshAt = 0;
  try { fs.rmSync(authFile(), {force: true}); } catch {}
  pushTokenToConnector(null);
  if (oldKey) authHooks?.clearAccount?.(oldKey);
}

function hasConnectorAuth() {
  return Boolean(authHooks?.isAuthenticated?.());
}

function connectorAuthStatus() {
  const saved = cachedAuth || loadSavedAuth();
  const authorized = hasConnectorAuth() || Boolean(process.env.GEMINI_ACCESS_TOKEN);
  const email = String(cachedAuth?.email || saved?.email || '').trim();
  return {authorized, email};
}

function isTruthyEnv(name) {
  const v = String(process.env[name] || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function loadRawSandboxPolicy() {
  const policy = {
    commandSandbox: true,
    restrictFileTools: true,
    browserTools: false,
    browserScriptTools: false,
    useAntigravityMcp: true,
    fileBackups: false,
  };
  try {
    const raw = fs.readFileSync(sandboxConfigFile(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (typeof parsed.commandSandbox === 'boolean') policy.commandSandbox = parsed.commandSandbox;
      if (typeof parsed.restrictFileTools === 'boolean') policy.restrictFileTools = parsed.restrictFileTools;
      if (typeof parsed.browserTools === 'boolean') policy.browserTools = parsed.browserTools;
      if (typeof parsed.browserScriptTools === 'boolean') policy.browserScriptTools = parsed.browserScriptTools;
      if (typeof parsed.useAntigravityMcp === 'boolean') policy.useAntigravityMcp = parsed.useAntigravityMcp;
      if (typeof parsed.fileBackups === 'boolean') policy.fileBackups = parsed.fileBackups;
    }
  } catch {}
  return policy;
}

function getSandboxPolicy() {
  const policy = loadRawSandboxPolicy();
  if (isTruthyEnv('GEMINI_DISABLE_SANDBOX')) policy.commandSandbox = false;
  if (isTruthyEnv('GEMINI_UNRESTRICTED_FILES')) policy.restrictFileTools = false;
  if (isTruthyEnv('GEMINI_ENABLE_BROWSER_TOOLS')) policy.browserTools = true;
  if (isTruthyEnv('GEMINI_ENABLE_BROWSER_SCRIPT_TOOLS')) policy.browserScriptTools = true;
  if (isTruthyEnv('GEMINI_ENABLE_FILE_BACKUPS')) policy.fileBackups = true;
  return policy;
}

async function setSandboxPolicy(patch, sendSandboxPolicy = authHooks?.sendSandboxPolicy) {
  const next = loadRawSandboxPolicy();
  if (patch && typeof patch === 'object') {
    if (typeof patch.commandSandbox === 'boolean') next.commandSandbox = patch.commandSandbox;
    if (typeof patch.restrictFileTools === 'boolean') next.restrictFileTools = patch.restrictFileTools;
    if (typeof patch.browserTools === 'boolean') next.browserTools = patch.browserTools;
    if (typeof patch.browserScriptTools === 'boolean') next.browserScriptTools = patch.browserScriptTools;
    if (typeof patch.useAntigravityMcp === 'boolean') next.useAntigravityMcp = patch.useAntigravityMcp;
    if (typeof patch.fileBackups === 'boolean') next.fileBackups = patch.fileBackups;
  }
  const filename = sandboxConfigFile();
  try {
    fs.mkdirSync(path.dirname(filename), {recursive: true, mode: 0o700});
    const tmp = `${filename}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, {mode: 0o600});
    fs.renameSync(tmp, filename);
  } catch (error) {
    console.error('[linux] Cannot save sandbox policy:', error.message);
    return {ok: false, error: error.message, ...getSandboxPolicy()};
  }
  const effective = getSandboxPolicy();
  try {
    // Both connector paths persist IPC fields. Send raw preferences, not
    // the temporary environment overrides that the settings UI displays.
    const ipcRes = await sendSandboxPolicy?.(next);
    if (sendSandboxPolicy && (!ipcRes || ipcRes.ok === false)) {
      console.warn('[linux] SET_SANDBOX_POLICY did not apply cleanly:', ipcRes?.error || 'no reply');
    }
  } catch (error) {
    console.warn('[linux] SET_SANDBOX_POLICY failed:', error?.message || error);
  }
  return {ok: true, ...effective};
}

function connectorAuthFields() {
  const status = connectorAuthStatus();
  const sandbox = getSandboxPolicy();
  return {
    tasksAuthorized: status.authorized,
    tasksAccountEmail: status.email,
    commandSandbox: sandbox.commandSandbox,
    restrictFileTools: sandbox.restrictFileTools,
    browserTools: sandbox.browserTools,
    browserScriptTools: sandbox.browserScriptTools,
    useAntigravityMcp: sandbox.useAntigravityMcp,
    fileBackups: sandbox.fileBackups,
  };
}

function initConnectorAuth(hooks) {
  authHooks = hooks;
  hooks?.onTokenRequest?.(() => {
    refreshConnectorToken(true).catch(() => {});
  });
  if (process.env.GEMINI_ACCESS_TOKEN) {
    refreshConnectorToken(true).catch(() => {});
    return;
  }
  cachedAuth = loadSavedAuth();
  if (cachedAuth?.accessToken && cachedAuth.expiresAtMs > Date.now() + 60_000 && cachedAuth.accountKey) {
    pushTokenToConnector(cachedAuth);
  } else if (cachedAuth?.refreshToken) {
    refreshConnectorToken(true).catch(() => {});
  }
}

// --- Linux Wayland Screen & Window Capture (xdg-desktop-portal + PipeWire) ---

const WINDOW_THUMBNAIL_SIZE = {width: 320, height: 200};
const WINDOW_CAPTURE_MAX_EDGE = 2560;
const WINDOW_CAPTURE_FALLBACK_SIZE = {width: 1920, height: 1080};
const WINDOW_CAPTURE_MAX_SOURCES = 50;
const WAYLAND_CAPTURE_CACHE_MS = 15_000;

const captureSourceRegistry = new Map();
let nextSyntheticSourceId = 900000;
let windowCaptureInProgress = false;

function computeCaptureSize() {
  let maxW = 0;
  let maxH = 0;
  try {
    for (const display of screen.getAllDisplays()) {
      const scale = display.scaleFactor > 0 ? display.scaleFactor : 1;
      maxW = Math.max(maxW, Math.round(display.size.width * scale));
      maxH = Math.max(maxH, Math.round(display.size.height * scale));
    }
  } catch {}
  if (!(maxW > 0 && maxH > 0)) return {...WINDOW_CAPTURE_FALLBACK_SIZE};
  const maxEdge = Math.max(maxW, maxH);
  if (maxEdge <= WINDOW_CAPTURE_MAX_EDGE) return {width: maxW, height: maxH};
  const ratio = WINDOW_CAPTURE_MAX_EDGE / maxEdge;
  return {
    width: Math.max(1, Math.round(maxW * ratio)),
    height: Math.max(1, Math.round(maxH * ratio)),
  };
}

function nativeImageToDataUrl(img) {
  if (!img) return '';
  try {
    if (img.isEmpty()) return '';
    const size = img.getSize();
    if (!size || size.width <= 0 || size.height <= 0) return '';
    return img.toDataURL();
  } catch {
    return '';
  }
}

function nativeImageToThumbnailDataUrl(img, maxW = WINDOW_THUMBNAIL_SIZE.width, maxH = WINDOW_THUMBNAIL_SIZE.height) {
  if (!img) return '';
  try {
    if (img.isEmpty()) return '';
    const size = img.getSize();
    if (!size || size.width <= 0 || size.height <= 0) return '';
    if (size.width <= maxW && size.height <= maxH) {
      return img.toDataURL();
    }
    const scale = Math.min(maxW / size.width, maxH / size.height);
    const width = Math.max(1, Math.round(size.width * scale));
    const height = Math.max(1, Math.round(size.height * scale));
    return img.resize({width, height}).toDataURL();
  } catch {
    return '';
  }
}

function defaultCaptureName(rawId, index) {
  const dict = LINUX_SETTINGS_MESSAGES[resolveLocale()] || LINUX_SETTINGS_MESSAGES.en;
  if (String(rawId || '').startsWith('screen:')) {
    return `${dict.linux_capture_entire_screen}${index > 0 ? ` ${index + 1}` : ''}`;
  }
  return dict.linux_capture_shared_source;
}

function pruneCaptureRegistry(keepIds) {
  for (const [id, entry] of captureSourceRegistry) {
    if (!keepIds.has(id)) {
      entry.fullDataUrl = '';
    }
  }
  while (captureSourceRegistry.size > 64) {
    const oldestKey = captureSourceRegistry.keys().next().value;
    if (oldestKey === undefined) break;
    if (keepIds.has(oldestKey) && captureSourceRegistry.size <= keepIds.size) break;
    captureSourceRegistry.delete(oldestKey);
  }
}

async function listWindowSources() {
  const result = [];
  let sources;
  try {
    sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: computeCaptureSize(),
      fetchWindowIcons: false,
    });
  } catch (err) {
    console.warn('[linux] window_capture: Wayland getSources failed:', err?.message || err);
    return [];
  }

  for (const src of sources) {
    const fullDataUrl = nativeImageToDataUrl(src.thumbnail);
    if (!fullDataUrl) {
      console.warn('[linux] window_capture: skipping Wayland source with empty thumbnail:', src.id, src.name);
      continue;
    }
    const thumbnailDataUrl = nativeImageToThumbnailDataUrl(src.thumbnail, WINDOW_THUMBNAIL_SIZE.width, WINDOW_THUMBNAIL_SIZE.height);
    if (!thumbnailDataUrl) continue;

    const exposedId = `window:${++nextSyntheticSourceId}:0`;
    const name = (typeof src.name === 'string' ? src.name.trim() : '') || defaultCaptureName(src.id, result.length);
    const appIconDataUrl = nativeImageToDataUrl(src.appIcon);

    captureSourceRegistry.set(exposedId, {
      rawId: src.id,
      fullDataUrl,
      capturedAtMs: Date.now(),
      consumed: false,
    });
    result.push({
      id: exposedId,
      name,
      thumbnailDataUrl,
      ...(appIconDataUrl ? {appIconDataUrl} : {}),
    });
    if (result.length >= WINDOW_CAPTURE_MAX_SOURCES) break;
  }

  if (result.length > 0) {
    pruneCaptureRegistry(new Set(result.map(item => item.id)));
  }
  return result;
}

async function captureWindowSource(exposedId) {
  if (typeof exposedId !== 'string') throw new Error('Invalid window source.');
  const entry = captureSourceRegistry.get(exposedId);
  if (!entry) throw new Error('Invalid window source.');

  if (windowCaptureInProgress) {
    throw new Error('A window capture is already in progress.');
  }
  windowCaptureInProgress = true;
  try {
    if (entry.fullDataUrl && (!entry.consumed || Date.now() - entry.capturedAtMs < WAYLAND_CAPTURE_CACHE_MS)) {
      entry.consumed = true;
      return entry.fullDataUrl;
    }
    let sources;
    try {
      sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: computeCaptureSize(),
        fetchWindowIcons: false,
      });
    } catch (err) {
      console.warn('[linux] window_capture: Wayland capture failed:', err?.message || err);
      throw new Error('Failed to capture window.');
    }
    const matched = sources.find(s => s.id === entry.rawId && nativeImageToDataUrl(s.thumbnail));
    const png = nativeImageToDataUrl(matched?.thumbnail);
    if (!png) {
      throw new Error('Window is no longer available.');
    }
    entry.fullDataUrl = png;
    entry.capturedAtMs = Date.now();
    entry.consumed = true;
    return png;
  } finally {
    windowCaptureInProgress = false;
  }
}

module.exports = {
  start,
  send,
  stop,
  closeToTray,
  computeLayoutBounds,
  isWaylandSession,
  logDir,
  crashDir,
  stateDir,
  dataDir,
  tasksDir,
  configDir,
  electronUserDataDir,
  configureUserData,
  connectorLogPath,
  connectorSocketPath,
  connectorPath,
  autostartStatus,
  updates,
  openSettings,
  offlinePurgeAccount,
  openDevTools,
  reloadMainWindow,
  isDevToolsMenuEnabled,
  attachMinichatContextMenu,
  refreshTrayMenu,
  initConnectorAuth,
  authorizeTasks,
  refreshConnectorToken,
  clearConnectorAuth,
  hasConnectorAuth,
  connectorAuthStatus,
  connectorAuthFields,
  getSandboxPolicy,
  setSandboxPolicy,
  settingsMessages,
  desktopSettingsLabel,
  trayDevToolsLabel,
  trackMainWindowBounds,
  attachWindowRenderThrottle,
  _buildRenderThrottleBootstrap: buildRenderThrottleBootstrap,
  hideMainWindow,
  showMainWindow,
  toggleMainWindow,
  trackMinichatBounds,
  syncMinichatMouseEvents,
  listWindowSources,
  captureWindowSource,
};
