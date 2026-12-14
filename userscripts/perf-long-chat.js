// @name Long Chat Performance Boost
// @name:zh-CN 长对话渲染加速
// @name:zh-TW 長對話渲染加速
// @description Skip off-screen layout and painting for older turns in long Gemini conversations using CSS content-visibility, keeping the latest turns untouched and pausing during chat switches so scroll-to-bottom stays accurate.
// @description:zh-CN 使用 CSS content-visibility 跳过长对话中视口外历史消息的布局与重绘，保留最近两轮即时渲染；切换对话时短暂暂停并在挂载稳定后重新启用，避免滚不到最新消息底部。
// @description:zh-TW 使用 CSS content-visibility 跳過長對話中視口外歷史訊息的版面與重繪，保留最近兩輪即時渲染；切換對話時短暫暫停並在掛載穩定後重新啟用，避免捲不到最新訊息底部。
// @target main

(() => {
  'use strict';
  if (window.top !== window) return;

  const STYLE_ID = 'ge-perf-long-chat-style';
  const ACTIVE_CLASS = 'ge-perf-long-chat-active';
  const SETTLE_INITIAL_MS = 900;
  const SETTLE_DEBOUNCE_MS = 500;
  const SETTLE_MAX_MS = 2200;

  const CSS_TEXT = `
    html.${ACTIVE_CLASS} .conversation-container:has(~ .conversation-container ~ .conversation-container) {
      content-visibility: auto;
      contain-intrinsic-size: auto 420px;
    }
    html.${ACTIVE_CLASS} .conversation-container:has(~ .conversation-container ~ .conversation-container) pre,
    html.${ACTIVE_CLASS} .conversation-container:has(~ .conversation-container ~ .conversation-container) table {
      contain: content;
    }
  `;

  let adoptedSheet = null;
  if (typeof CSSStyleSheet === 'function' && Array.isArray(document.adoptedStyleSheets)) {
    adoptedSheet = new CSSStyleSheet();
    adoptedSheet.replaceSync(CSS_TEXT);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, adoptedSheet];
  } else {
    let style = document.getElementById(STYLE_ID);
    if (!style) {
      style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = CSS_TEXT;
      (document.head || document.documentElement).appendChild(style);
    }
  }

  let settleTimer = null;
  let maxTimer = null;
  let userScrolledUp = false;
  let lastRoute = location.pathname + location.search;
  let pendingRouteSettle = false;

  function clearTimers() {
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    if (maxTimer) {
      clearTimeout(maxTimer);
      maxTimer = null;
    }
  }

  function findChatScroller() {
    const containers = document.querySelectorAll('.conversation-container');
    if (!containers.length) return null;
    let el = containers[containers.length - 1].parentElement;
    while (el && el !== document.body && el !== document.documentElement) {
      if (el.scrollHeight > el.clientHeight + 4) {
        const overflowY = getComputedStyle(el).overflowY;
        if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
          return el;
        }
      }
      el = el.parentElement;
    }
    return document.scrollingElement || null;
  }

  function activate() {
    clearTimers();
    const shouldPinBottom = pendingRouteSettle && !userScrolledUp;
    pendingRouteSettle = false;

    const scroller = shouldPinBottom ? findChatScroller() : null;
    const wasNearBottom = scroller
      ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 240
      : false;

    document.documentElement.classList.add(ACTIVE_CLASS);

    if (scroller && (wasNearBottom || shouldPinBottom)) {
      requestAnimationFrame(() => {
        if (!userScrolledUp && scroller.isConnected) {
          scroller.scrollTop = scroller.scrollHeight;
        }
      });
    }
  }

  function pauseForRouteChange() {
    document.documentElement.classList.remove(ACTIVE_CLASS);
    userScrolledUp = false;
    pendingRouteSettle = true;
    clearTimers();
    settleTimer = setTimeout(activate, SETTLE_INITIAL_MS);
    maxTimer = setTimeout(activate, SETTLE_MAX_MS);
  }

  function bumpSettleDebounce() {
    if (!pendingRouteSettle) return;
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(activate, SETTLE_DEBOUNCE_MS);
  }

  function checkRoute() {
    const next = location.pathname + location.search;
    if (next !== lastRoute) {
      lastRoute = next;
      pauseForRouteChange();
    }
  }

  function onWheel(e) {
    if (pendingRouteSettle && e.deltaY < 0) {
      userScrolledUp = true;
    }
  }

  function onTouchStart() {
    if (pendingRouteSettle) {
      userScrolledUp = true;
    }
  }

  function onKeyDown(e) {
    if (pendingRouteSettle && (e.key === 'PageUp' || e.key === 'ArrowUp' || e.key === 'Home')) {
      userScrolledUp = true;
    }
  }

  const origPushState = history.pushState;
  const origReplaceState = history.replaceState;
  history.pushState = function (...args) {
    const ret = origPushState.apply(this, args);
    checkRoute();
    return ret;
  };
  history.replaceState = function (...args) {
    const ret = origReplaceState.apply(this, args);
    checkRoute();
    return ret;
  };

  window.addEventListener('popstate', checkRoute);
  window.addEventListener('wheel', onWheel, { passive: true });
  window.addEventListener('touchstart', onTouchStart, { passive: true });
  window.addEventListener('keydown', onKeyDown, { passive: true });

  const observer = new MutationObserver((mutations) => {
    checkRoute();
    if (!pendingRouteSettle) return;
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (
          node.classList?.contains('conversation-container') ||
          node.querySelector?.('.conversation-container')
        ) {
          bumpSettleDebounce();
          return;
        }
      }
    }
  });

  observer.observe(document.documentElement, { childList: true, subtree: true });

  // Pause briefly on initial load so the opened conversation lands cleanly at the bottom.
  pauseForRouteChange();

  return () => {
    clearTimers();
    observer.disconnect();
    history.pushState = origPushState;
    history.replaceState = origReplaceState;
    window.removeEventListener('popstate', checkRoute);
    window.removeEventListener('wheel', onWheel);
    window.removeEventListener('touchstart', onTouchStart);
    window.removeEventListener('keydown', onKeyDown);
    document.documentElement.classList.remove(ACTIVE_CLASS);
    if (adoptedSheet && Array.isArray(document.adoptedStyleSheets)) {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== adoptedSheet);
    } else {
      document.getElementById(STYLE_ID)?.remove();
    }
  };
})();
