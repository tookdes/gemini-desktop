// @name Auto Scroll to Latest Message
// @name:zh-CN 切换对话自动滚到底部
// @name:zh-TW 切換對話自動捲到底部
// @description Automatically scrolls to the newest message at the bottom when switching conversations, yielding immediately if you scroll up.
// @description:zh-CN 切换对话或打开历史会话时自动滚动到最底部最新消息，检测到手动上滚时立即停止接管。
// @description:zh-TW 切換對話或開啟歷史會話時自動捲動到最底部最新訊息，偵測到手動上捲時立即停止接管。
// @target main

return (() => {
  'use strict';
  if (window.top !== window) return;

  const SETTLE_QUIET_MS = 700;
  const SETTLE_MAX_MS = 4500;
  const SIDEBAR_SELECTOR = 'nav, aside, [role="navigation"], bard-sidenav, side-navigation-content';

  function getConversationKey() {
    return location.pathname.replace(/\/+$/, '') || '/';
  }

  function isConversationRoute(pathname) {
    return /^\/(u\/\d+\/)?(app|gem)\/[^/]+/.test(pathname);
  }

  function isEditableTarget(target) {
    if (!target || target.nodeType !== 1) return false;
    if (target.isContentEditable) return true;
    const tag = target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    return Boolean(target.closest?.('input, textarea, select, [contenteditable="true"], [role="textbox"]'));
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
    if (containers.length) {
      let el = containers[containers.length - 1].parentElement;
      while (el && el !== document.body && el !== document.documentElement) {
        const overflowY = getComputedStyle(el).overflowY;
        if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
          return el;
        }
        el = el.parentElement;
      }
    }
    const fallback = document.querySelector(
      'infinite-scroller.chat-history, [data-test-id="chat-history-container"], main'
    );
    if (fallback) return fallback;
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

  let lastConvKey = getConversationKey();
  let active = false;
  let activeConvKey = null;
  let userScrolledUp = false;
  let lastScrollHeight = 0;
  let quietTimer = null;
  let maxTimer = null;
  let rafId = null;
  let resizeObserver = null;
  let observedTarget = null;

  function clearTimers() {
    if (quietTimer) {
      clearTimeout(quietTimer);
      quietTimer = null;
    }
    if (maxTimer) {
      clearTimeout(maxTimer);
      maxTimer = null;
    }
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function detachResizeObserver() {
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    observedTarget = null;
  }

  function finish() {
    if (!active) return;
    const convKey = activeConvKey;
    const shouldFinalPin = !userScrolledUp && convKey === getConversationKey() && hasMeaningfulContent();
    active = false;
    activeConvKey = null;
    clearTimers();
    detachResizeObserver();
    if (shouldFinalPin) {
      scrollToBottomNow(convKey);
    }
  }

  function scrollToBottomNow(expectedConvKey) {
    if (userScrolledUp || expectedConvKey !== getConversationKey()) return;
    const scroller = findChatScroller();
    if (!scroller || !scroller.isConnected) return;
    if (scroller.scrollHeight <= scroller.clientHeight + 4) return;
    try {
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'instant' });
    } catch {
      scroller.scrollTop = scroller.scrollHeight;
    }
    lastScrollHeight = scroller.scrollHeight;
  }

  function schedulePinAndBumpQuiet() {
    if (!active || userScrolledUp) return;
    const convKey = activeConvKey;
    if (convKey !== getConversationKey()) return;

    const scroller = findChatScroller();
    if (scroller && typeof ResizeObserver === 'function' && observedTarget !== scroller) {
      detachResizeObserver();
      observedTarget = scroller;
      resizeObserver = new ResizeObserver(() => {
        if (!active || userScrolledUp) return;
        if (scroller.scrollHeight > lastScrollHeight + 2 && hasMeaningfulContent()) {
          schedulePinAndBumpQuiet();
        }
      });
      resizeObserver.observe(scroller);
      if (scroller.firstElementChild) {
        resizeObserver.observe(scroller.firstElementChild);
      }
    }

    if (rafId === null) {
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (!active || userScrolledUp || convKey !== getConversationKey()) return;
        if (hasMeaningfulContent()) {
          scrollToBottomNow(convKey);
        }
      });
    }

    if (quietTimer) clearTimeout(quietTimer);
    quietTimer = setTimeout(finish, SETTLE_QUIET_MS);
  }

  function beginScrollForRoute(convKey) {
    clearTimers();
    detachResizeObserver();
    userScrolledUp = false;
    lastScrollHeight = 0;
    active = true;
    activeConvKey = convKey;
    maxTimer = setTimeout(finish, SETTLE_MAX_MS);
    if (hasMeaningfulContent()) {
      schedulePinAndBumpQuiet();
    }
  }

  function cancelForUserIntent() {
    userScrolledUp = true;
    active = false;
    activeConvKey = null;
    clearTimers();
    detachResizeObserver();
  }

  function checkRoute() {
    const next = getConversationKey();
    if (next !== lastConvKey) {
      lastConvKey = next;
      if (isConversationRoute(next)) {
        beginScrollForRoute(next);
      } else {
        active = false;
        activeConvKey = null;
        clearTimers();
        detachResizeObserver();
      }
    }
  }

  function onWheel(e) {
    if (!active || e.deltaY >= 0) return;
    const scroller = findChatScroller();
    if (isInsideChatScroller(e.target, scroller)) {
      cancelForUserIntent();
    }
  }

  function onTouchStart(e) {
    if (!active) return;
    const scroller = findChatScroller();
    if (isInsideChatScroller(e.target, scroller)) {
      cancelForUserIntent();
    }
  }

  function onKeyDown(e) {
    if (!active || isEditableTarget(e.target)) return;
    const isScrollUpKey =
      e.key === 'PageUp' ||
      e.key === 'ArrowUp' ||
      e.key === 'Home' ||
      ((e.key === ' ' || e.code === 'Space') && e.shiftKey);
    if (isScrollUpKey) {
      cancelForUserIntent();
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
    if (!active || userScrolledUp) return;
    for (const m of mutations) {
      if (
        m.target?.nodeType === 1 &&
        (m.target.classList?.contains('conversation-container') ||
          m.target.closest?.('.conversation-container'))
      ) {
        if (hasMeaningfulContent()) {
          schedulePinAndBumpQuiet();
        }
        return;
      }
      if (m.type === 'characterData' && m.target?.parentElement?.closest?.('.conversation-container')) {
        if (hasMeaningfulContent()) {
          schedulePinAndBumpQuiet();
        }
        return;
      }
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (
          node.classList?.contains('conversation-container') ||
          node.querySelector?.('.conversation-container') ||
          node.closest?.('.conversation-container')
        ) {
          if (hasMeaningfulContent()) {
            schedulePinAndBumpQuiet();
          }
          return;
        }
      }
    }
  });

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    characterData: true,
  });

  if (isConversationRoute(lastConvKey)) {
    beginScrollForRoute(lastConvKey);
  }

  const cleanup = () => {
    active = false;
    activeConvKey = null;
    clearTimers();
    detachResizeObserver();
    observer.disconnect();
    history.pushState = origPushState;
    history.replaceState = origReplaceState;
    window.removeEventListener('popstate', checkRoute);
    window.removeEventListener('wheel', onWheel);
    window.removeEventListener('touchstart', onTouchStart);
    window.removeEventListener('keydown', onKeyDown);
  };
  if (typeof geminiUserscript !== 'undefined' && typeof geminiUserscript?.onCleanup === 'function') {
    geminiUserscript.onCleanup(cleanup);
  }
  return cleanup;
})();
