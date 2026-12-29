// @name Hide Suggestions & Chat Mode
// @name:zh-CN 隐藏推荐开场白与 Chat 模式
// @name:zh-TW 隱藏推薦開場白與 Chat 模式
// @description Hide the Share screen button. In the main window, also hide suggested prompts and the Chat mode option. Does not change capture permissions.
// @description:zh-CN 隐藏输入栏的「共享屏幕」按钮，在主窗口同时隐藏推荐开场白和模型选择器里的 Chat 模式。不更改窗口捕获权限。
// @description:zh-TW 隱藏輸入列的「分享螢幕」按鈕，在主視窗同時隱藏建議提示和模型選擇器裡的 Chat 模式。不變更視窗擷取權限。
// @target all

return (() => {
  'use strict';
  if (window.top !== window) return;

  const miniChat = typeof geminiUserscript !== 'undefined' && geminiUserscript?.surface === 'minichat';
  const STYLE_ID = 'ge-hide-suggestions-style';
  const MARK_ATTR = 'data-ge-hide-suggestions';
  const INTERACTIVE_SELECTOR = 'button,[role="button"],[role="menuitem"],[role="option"],[role="radio"]';
  const MENU_CONTAINER_SELECTOR = '[role="menu"],[role="listbox"],[role="radiogroup"],.mat-mdc-menu-panel,.cdk-overlay-pane';
  const CHAT_RE = /^(chat|聊天)$/i;

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    // Keep the host as the auto-allow widget's anchor, but remove its layout slot.
    style.textContent = 'share-screen-button { display: none !important; }';
    if (!miniChat) style.textContent += `
      .zero-state-container,
      .zero-state-block-container,
      .discovery-inline-banner,
      .contextual-discovery-response-promotion,
      [class*="suggestion" i][class*="chip" i],
      [class*="suggested" i][class*="prompt" i],
      [class*="prompt-suggestion" i],
      [class*="suggestion-chip" i],
      [data-test-id*="suggestion" i],
      [data-test-id*="prompt-chip" i],
      [data-test-id*="zero-state" i] {
        display: none !important;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function restoreElement(el) {
    if (!el || el.getAttribute(MARK_ATTR) !== '1') return;
    el.style.display = el.dataset.gePrevDisplay || '';
    if ('gePrevAriaHidden' in el.dataset) {
      el.setAttribute('aria-hidden', el.dataset.gePrevAriaHidden);
      delete el.dataset.gePrevAriaHidden;
    } else {
      el.removeAttribute('aria-hidden');
    }
    delete el.dataset.gePrevDisplay;
    el.removeAttribute(MARK_ATTR);
  }

  function hideElement(el) {
    if (!el || el.getAttribute(MARK_ATTR) === '1') return;
    el.dataset.gePrevDisplay = el.style.display || '';
    const prevAria = el.getAttribute('aria-hidden');
    if (prevAria !== null) el.dataset.gePrevAriaHidden = prevAria;
    el.setAttribute(MARK_ATTR, '1');
    el.style.display = 'none';
    el.setAttribute('aria-hidden', 'true');
  }

  function checkElement(el) {
    if (!el || el.nodeType !== 1) return;
    const inMenu = typeof el.closest === 'function' && Boolean(el.closest(MENU_CONTAINER_SELECTOR));
    const text = (el.textContent || '').trim();
    const shouldHide = inMenu && text && text.length <= 20 && CHAT_RE.test(text);
    if (shouldHide) {
      hideElement(el);
    } else if (el.getAttribute(MARK_ATTR) === '1') {
      restoreElement(el);
    }
  }

  function hideChatOptions(root) {
    if (!root || (root.nodeType !== 1 && root.nodeType !== 9)) return;
    if (root.nodeType === 1 && typeof root.matches === 'function' && root.matches(INTERACTIVE_SELECTOR)) {
      checkElement(root);
    }
    if (typeof root.querySelectorAll !== 'function') return;
    for (const el of root.querySelectorAll(INTERACTIVE_SELECTOR)) {
      checkElement(el);
    }
  }

  ensureStyle();
  if (miniChat) return () => document.getElementById(STYLE_ID)?.remove();
  hideChatOptions(document);

  const pendingRoots = new Set();
  let flushTimer = null;

  function flushPending() {
    flushTimer = null;
    if (pendingRoots.size === 0) return;
    const roots = Array.from(pendingRoots);
    pendingRoots.clear();
    for (const root of roots) {
      if (root.isConnected) hideChatOptions(root);
    }
  }

  function scheduleScan(node) {
    if (!node || node.nodeType !== 1) return;
    pendingRoots.add(node);
    if (flushTimer === null) {
      flushTimer = setTimeout(flushPending, 80);
    }
  }

  const observer = new MutationObserver(mutations => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node && node.nodeType === 1) scheduleScan(node);
      }
      const targetEl = m.target?.nodeType === 1 ? m.target : m.target?.parentElement;
      if (targetEl && typeof targetEl.closest === 'function') {
        const interactive = targetEl.closest(INTERACTIVE_SELECTOR);
        if (interactive) scheduleScan(interactive);
      }
    }
  });
  observer.observe(document.documentElement || document.body, {
    childList: true,
    subtree: true,
    characterData: true,
  });

  if (typeof geminiUserscript !== 'undefined' && typeof geminiUserscript?.log === 'function') {
    geminiUserscript.log('mounted hide-suggestions (no clicks)');
  }

  const cleanup = () => {
    observer.disconnect();
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    pendingRoots.clear();
    document.getElementById(STYLE_ID)?.remove();
    for (const el of document.querySelectorAll(`[${MARK_ATTR}="1"]`)) {
      restoreElement(el);
    }
  };
  if (typeof geminiUserscript !== 'undefined' && typeof geminiUserscript?.onCleanup === 'function') {
    geminiUserscript.onCleanup(cleanup);
  }
  return cleanup;
})();
