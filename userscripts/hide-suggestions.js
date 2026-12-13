// @name Hide Suggestions & Chat Mode
// @name:zh-CN 隐藏推荐开场白与 Chat 模式
// @name:zh-TW 隱藏推薦開場白與 Chat 模式
// @description Hide the suggested prompt chips below the input and the Chat mode option in the model picker. Hiding only; never clicks or sends.
// @description:zh-CN 隐藏输入框下方的推荐开场白，以及模型选择器里的 Chat 模式选项。只隐藏，不点击、不发送。
// @description:zh-TW 隱藏輸入框下方的推薦開場白，以及模型選擇器裡的 Chat 模式選項。只隱藏，不點擊、不傳送。
// @target main

(() => {
  'use strict';
  if (window.top !== window) return;

  const STYLE_ID = 'ge-hide-suggestions-style';
  const MARK_ATTR = 'data-ge-hide-suggestions';
  const INTERACTIVE_SELECTOR = 'button,[role="button"],[role="menuitem"],[role="option"],[role="radio"]';
  const CHAT_RE = /^(chat|聊天)$/i;

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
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
    if (!el || el.nodeType !== 1 || el.getAttribute(MARK_ATTR) === '1') return;
    const text = (el.textContent || '').trim();
    if (text && text.length <= 20 && CHAT_RE.test(text)) {
      hideElement(el);
    }
  }

  function hideChatOptions(root) {
    if (!root || root.nodeType !== 1 && root.nodeType !== 9) return;
    if (root.nodeType === 1 && typeof root.matches === 'function' && root.matches(INTERACTIVE_SELECTOR)) {
      checkElement(root);
    }
    if (typeof root.querySelectorAll !== 'function') return;
    for (const el of root.querySelectorAll(INTERACTIVE_SELECTOR)) {
      checkElement(el);
    }
  }

  ensureStyle();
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
      if (m.target && m.target.nodeType === 1 && typeof m.target.closest === 'function') {
        const interactive = m.target.closest(INTERACTIVE_SELECTOR);
        if (interactive) scheduleScan(interactive);
      }
    }
  });
  observer.observe(document.documentElement || document.body, {childList: true, subtree: true});

  geminiUserscript.log('mounted hide-suggestions (no clicks)');

  return () => {
    observer.disconnect();
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    pendingRoots.clear();
    document.getElementById(STYLE_ID)?.remove();
    for (const el of document.querySelectorAll(`[${MARK_ATTR}="1"]`)) {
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
  };
})();
