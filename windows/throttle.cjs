// SPDX-License-Identifier: MIT
'use strict';

// Windows port of the Linux render-throttle helpers from
// `gemini-desktop-bin/linux.cjs` (`buildRenderThrottleBootstrap` +
// `attachWindowRenderThrottle`). The logic is intentionally identical so the
// two platforms behave the same; this copy exists only because linux.cjs is
// Linux specific and is not shipped in the Windows bundle.
//
// Design goals (matching the Linux original):
//   * Only `requestAnimationFrame` and CSS animations are throttled, and only
//     while the window is unfocused. Timers, network I/O and agent tasks keep
//     running normally, so background work is never paused by default.
//   * Opt out with `GEMINI_DISABLE_BLUR_THROTTLE=1`.
//   * When the page is hidden we hand queued frames back to the native rAF so
//     Chromium's own throttling takes over instead of double-throttling.

const BLUR_THROTTLE_GRACE_MS = 400;
const UNFOCUSED_RAF_INTERVAL_MS = 250;

function isBlurThrottleDisabled(env = process.env) {
  return /^(1|true)$/i.test(String((env && env.GEMINI_DISABLE_BLUR_THROTTLE) || '').trim());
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
  return /\/(?:settings|top_bar|back_bar|find_bar|permission_dialog|display_capture_dialog|crash_reporting_dialog|update_banner)\.html(?:[?#]|$)/.test(
    rawUrl,
  );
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
    // Only pause decorative spinner/shimmer/skeleton animations when unfocused.
    // Never pause all animations globally so streaming response fade-in/reveal
    // animations cannot freeze at opacity: 0 when the window loses focus.
    'html.' + UNFOCUSED_CLASS + ' thinking-dots-animation, ' +
      'html.' + UNFOCUSED_CLASS + ' .thinking-dots-animation, ' +
      'html.' + UNFOCUSED_CLASS + ' .spinning, ' +
      'html.' + UNFOCUSED_CLASS + ' mat-spinner, ' +
      'html.' + UNFOCUSED_CLASS + ' .mat-mdc-progress-spinner, ' +
      'html.' + UNFOCUSED_CLASS + ' [class*="shimmer" i], ' +
      'html.' + UNFOCUSED_CLASS + ' [class*="skeleton" i] { animation-play-state: paused !important; }',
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
      if (document.hidden) {
        if (throttleTimer !== null) {
          clearTimeout(throttleTimer);
          throttleTimer = null;
          if (queuedIds.size > 0 && flushRafId === null) {
            flushRafId = origRAF(flushQueued);
          }
        }
      } else if (queuedIds.size > 0 && flushRafId === null) {
        if (throttleTimer !== null) {
          clearTimeout(throttleTimer);
          throttleTimer = null;
        }
        flushRafId = origRAF(flushQueued);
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

// Shared across calls so a window/webContents is only ever tracked once.
const renderThrottleTracked = new WeakSet();
const renderThrottleWcs = new WeakSet();
const renderThrottleControllers = new WeakMap();

function setWindowGenerating(win, active) {
  const ctrl = win ? renderThrottleControllers.get(win) : null;
  if (ctrl && typeof ctrl.setGenerating === 'function') {
    ctrl.setGenerating(Boolean(active));
    return true;
  }
  return false;
}

function attachWindowRenderThrottle(win, options = {}) {
  const env = options.env || process.env;
  const isGemini = typeof options.isGeminiMainPageUrl === 'function' ? options.isGeminiMainPageUrl : isGeminiMainPageUrl;
  const isOverlay = typeof options.isInternalOverlayUrl === 'function' ? options.isInternalOverlayUrl : isInternalOverlayUrl;
  const graceMs = Number.isFinite(options.graceMs) ? options.graceMs : BLUR_THROTTLE_GRACE_MS;
  const intervalMs = Number.isFinite(options.intervalMs) ? options.intervalMs : UNFOCUSED_RAF_INTERVAL_MS;

  if (isBlurThrottleDisabled(env) || !win || win.isDestroyed?.() || renderThrottleTracked.has(win)) {
    return false;
  }
  renderThrottleTracked.add(win);

  let generating = false;
  let currentUnfocused = typeof win.isFocused === 'function' ? !win.isFocused() : false;
  let blurTimer = null;

  const clearBlurTimer = () => {
    if (blurTimer !== null) {
      clearTimeout(blurTimer);
      blurTimer = null;
    }
  };

  const effectiveUnfocused = () => !generating && currentUnfocused;

  const syncTargetWc = (wc, nextUnfocused) => {
    if (!wc || wc.isDestroyed?.() || typeof wc.executeJavaScript !== 'function') return;
    if (!isGemini(wc.getURL?.())) return;
    const code = `${buildRenderThrottleBootstrap(intervalMs)}\n;window.__geminiLinuxRenderThrottle?.setUnfocused(${JSON.stringify(Boolean(nextUnfocused))});`;
    try {
      Promise.resolve(wc.executeJavaScript(code, true)).catch(() => {});
    } catch {}
  };

  const bindWc = wc => {
    if (!wc || wc.isDestroyed?.() || wc.getType?.() === 'devtools') return;
    if (!renderThrottleWcs.has(wc)) {
      renderThrottleWcs.add(wc);
      wc.on?.('dom-ready', () => {
        syncTargetWc(wc, effectiveUnfocused());
      });
    }
    syncTargetWc(wc, effectiveUnfocused());
  };

  const collectAndSync = nextUnfocused => {
    currentUnfocused = Boolean(nextUnfocused);
    const applied = effectiveUnfocused();
    const children = win.isDestroyed?.() ? [] : (win.contentView?.children || []);
    for (const view of children) {
      const wc = view?.webContents;
      if (wc && !wc.isDestroyed?.() && !isOverlay(wc.getURL?.())) {
        bindWc(wc);
      }
    }
    return applied;
  };

  const scheduleBlur = () => {
    clearBlurTimer();
    if (generating) return;
    blurTimer = setTimeout(() => {
      blurTimer = null;
      if (generating || win.isDestroyed?.() || win.isFocused?.()) return;
      collectAndSync(true);
    }, graceMs);
    blurTimer.unref?.();
  };

  renderThrottleControllers.set(win, {
    setGenerating(active) {
      const next = Boolean(active);
      if (generating === next) return;
      generating = next;
      if (generating) {
        clearBlurTimer();
        collectAndSync(false);
      } else if (!win.isDestroyed?.() && typeof win.isFocused === 'function' && !win.isFocused()) {
        scheduleBlur();
      }
    },
  });

  collectAndSync(currentUnfocused);

  win.on?.('blur', scheduleBlur);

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

  win.on?.('closed', () => {
    clearBlurTimer();
    renderThrottleControllers.delete(win);
  });
  return true;
}

module.exports = {
  BLUR_THROTTLE_GRACE_MS,
  UNFOCUSED_RAF_INTERVAL_MS,
  isBlurThrottleDisabled,
  isGeminiMainPageUrl,
  isInternalOverlayUrl,
  buildRenderThrottleBootstrap,
  attachWindowRenderThrottle,
  setWindowGenerating,
};
