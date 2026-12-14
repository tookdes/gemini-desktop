// @name Long Chat Performance Boost
// @name:zh-CN 长对话渲染加速
// @name:zh-TW 長對話渲染加速
// @description Skip off-screen layout and painting for older turns in long Gemini conversations using CSS content-visibility, keeping the latest turns untouched and pausing during chat switches so scroll-to-bottom stays accurate.
// @description:zh-CN 使用 CSS content-visibility 跳过长对话中视口外历史消息的布局与重绘，保留最近两轮即时渲染；切换对话时短暂暂停并在挂载稳定后重新启用，避免滚不到最新消息底部。
// @description:zh-TW 使用 CSS content-visibility 跳過長對話中視口外歷史訊息的版面與重繪，保留最近兩輪即時渲染；切換對話時短暫暫停並在掛載穩定後重新啟用，避免捲不到最新訊息底部。
// @target main

return (() => {
  'use strict';
  if (window.top !== window) return;

  const STYLE_ID = 'ge-perf-long-chat-style';
  const ACTIVE_CLASS = 'ge-perf-long-chat-active';
  const SETTLE_DEBOUNCE_MS = 500;
  const SETTLE_MAX_MS = 6000;
  const SIDEBAR_SELECTOR = 'nav, aside, [role="navigation"], bard-sidenav, side-navigation-content';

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

  function getConversationKey() {
    // Normalize to conversation path only so query changes like ?hl=en do not trigger a chat switch.
    return (location.pathname || '/').replace(/\/+$/, '') || '/';
  }

  function isEditableTarget(target) {
    if (!target || target.nodeType !== 1) return false;
    const tag = target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (target.isContentEditable) return true;
    return Boolean(target.closest?.('[contenteditable="true"],[role="textbox"]'));
  }

  let settleTimer = null;
  let maxTimer = null;
  let pinRafId = null;
  let userScrolledUp = false;
  let lastConvKey = getConversationKey();
  let pendingRouteSettle = false;
  let pendingConvKey = null;
  let sawNewContent = false;
  let lastContentMutationAt = 0;

  function clearTimers() {
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    if (maxTimer) {
      clearTimeout(maxTimer);
      maxTimer = null;
    }
    if (pinRafId !== null) {
      cancelAnimationFrame(pinRafId);
      pinRafId = null;
    }
  }

  function hasMeaningfulContent() {
    const containers = document.querySelectorAll('.conversation-container');
    for (let i = containers.length - 1; i >= 0; i--) {
      const c = containers[i];
      if ((c.textContent || '').trim().length > 0) return true;
      if (c.querySelector('img, svg, pre, code, table, model-response, user-query')) return true;
    }
    return false;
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

  function isInsideChatScroller(target, scroller) {
    if (!scroller || !target) return false;
    if (target.nodeType === 1 && target.closest?.(SIDEBAR_SELECTOR)) return false;
    if (scroller === document.scrollingElement || scroller === document.documentElement || scroller === document.body) {
      return true;
    }
    return scroller.contains(target);
  }

  function activate() {
    clearTimers();
    const convKeyAtActivate = pendingConvKey;
    const shouldPinBottom =
      pendingRouteSettle &&
      sawNewContent &&
      !userScrolledUp &&
      convKeyAtActivate === getConversationKey();

    pendingRouteSettle = false;
    pendingConvKey = null;
    sawNewContent = false;

    const scroller = shouldPinBottom ? findChatScroller() : null;
    document.documentElement.classList.add(ACTIVE_CLASS);

    if (scroller && shouldPinBottom) {
      pinRafId = requestAnimationFrame(() => {
        pinRafId = null;
        if (
          !userScrolledUp &&
          !pendingRouteSettle &&
          convKeyAtActivate === getConversationKey() &&
          scroller.isConnected
        ) {
          scroller.scrollTop = scroller.scrollHeight;
        }
      });
    }
  }

  function pauseForRouteChange(convKey) {
    clearTimers();
    document.documentElement.classList.remove(ACTIVE_CLASS);
    userScrolledUp = false;
    pendingRouteSettle = true;
    pendingConvKey = convKey;
    sawNewContent = false;
    maxTimer = setTimeout(activate, SETTLE_MAX_MS);
    // Handle DOM-before-route switches where new content mounted just before history.pushState.
    if (Date.now() - lastContentMutationAt < 1000 && hasMeaningfulContent()) {
      bumpSettleDebounce();
    }
  }

  function bumpSettleDebounce() {
    if (!pendingRouteSettle) return;
    sawNewContent = true;
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(activate, SETTLE_DEBOUNCE_MS);
  }

  function checkRoute() {
    const next = getConversationKey();
    if (next !== lastConvKey) {
      lastConvKey = next;
      pauseForRouteChange(next);
    }
  }

  function markUserScrollUp() {
    userScrolledUp = true;
    if (pinRafId !== null) {
      cancelAnimationFrame(pinRafId);
      pinRafId = null;
    }
  }

  function onWheel(e) {
    if ((pendingRouteSettle || pinRafId !== null) && e.deltaY < 0) {
      const scroller = findChatScroller();
      if (isInsideChatScroller(e.target, scroller)) {
        markUserScrollUp();
      }
    }
  }

  function onTouchStart(e) {
    if (pendingRouteSettle || pinRafId !== null) {
      const scroller = findChatScroller();
      if (isInsideChatScroller(e.target, scroller)) {
        markUserScrollUp();
      }
    }
  }

  function onKeyDown(e) {
    if (!(pendingRouteSettle || pinRafId !== null)) return;
    if (isEditableTarget(e.target)) return;
    const isScrollUpKey =
      e.key === 'PageUp' ||
      e.key === 'ArrowUp' ||
      e.key === 'Home' ||
      ((e.key === ' ' || e.code === 'Space') && e.shiftKey);
    if (isScrollUpKey) {
      markUserScrollUp();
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

  function isConversationMutation(m) {
    if (m.type === 'characterData') {
      return Boolean(m.target?.parentElement?.closest?.('.conversation-container'));
    }
    if (m.target?.nodeType === 1) {
      if (
        m.target.classList?.contains('conversation-container') ||
        m.target.closest?.('.conversation-container')
      ) {
        return true;
      }
    }
    for (const node of m.addedNodes) {
      if (node.nodeType !== 1) continue;
      if (
        node.classList?.contains('conversation-container') ||
        node.querySelector?.('.conversation-container') ||
        node.closest?.('.conversation-container')
      ) {
        return true;
      }
    }
    return false;
  }

  const observer = new MutationObserver((mutations) => {
    checkRoute();
    let touchedConv = false;
    for (const m of mutations) {
      if (isConversationMutation(m)) {
        touchedConv = true;
        break;
      }
    }
    if (!touchedConv) return;
    if (hasMeaningfulContent()) {
      lastContentMutationAt = Date.now();
      if (pendingRouteSettle) {
        bumpSettleDebounce();
      }
    }
  });

  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });

  // If the conversation is already mounted (e.g. script hot-reload while reading mid-page),
  // activate directly without forcing scrollTop; otherwise wait for initial content mount.
  if (document.querySelector('.conversation-container')) {
    document.documentElement.classList.add(ACTIVE_CLASS);
  } else {
    pauseForRouteChange(lastConvKey);
  }

  const cleanup = () => {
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
  if (typeof geminiUserscript !== 'undefined' && typeof geminiUserscript?.onCleanup === 'function') {
    geminiUserscript.onCleanup(cleanup);
  }
  return cleanup;
})();
