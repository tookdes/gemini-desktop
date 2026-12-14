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

  const SETTLING_CLASS = 'ge-auto-scroll-settling';
  const SIDEBAR = 'nav, aside, [role="navigation"], bard-sidenav, side-navigation-content, conversations-list';
  const EDITOR = 'input, textarea, select, [contenteditable="true"], [role="textbox"]';
  const QUIET_MS = 1600;
  const MAX_FOLLOW_MS = 8000;
  const MAX_WAIT_MS = 30000;
  const route = () => location.pathname.replace(/\/+$/, '') || '/';
  const isChat = key => /^\/(u\/\d+\/)?(app|gem)\/[^/]+/.test(key);
  const firstTurn = () => document.querySelector('.conversation-container');
  const questionText = turn => turn?.querySelector('user-query')?.textContent;

  let key = route();
  let first = firstTurn();
  let question = questionText(first);
  let recentMount = null;
  let pending = null;
  let disposed = false;

  // The first prompt identifies an in-place replacement better than the last answer:
  // an answer may still be streaming while the next conversation is loading.
  function promptOf(turn) {
    return turn?.querySelector('user-query') || turn?.firstElementChild || turn;
  }

  // pushState can run before the observer delivers a prompt change. Compare
  // with the last snapshot, never with the outgoing answer or generic text.
  function updateFirst() {
    const current = firstTurn();
    const text = questionText(current);
    const changed = current && (current !== first || (text && text !== question));
    first = current;
    question = text;
    return changed;
  }

  function hasContent(turn) {
    return Boolean(turn && (turn.textContent.trim() ||
      turn.querySelector('img[src], video[src], audio[src], canvas, pre code:not(:empty)')));
  }

  function scrollerFor(turn) {
    for (let el = turn?.parentElement; el && el !== document.body; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight + 4 && /^(auto|scroll|overlay)$/.test(getComputedStyle(el).overflowY)) {
        return el;
      }
    }
    return document.scrollingElement;
  }

  function stop() {
    if (!pending) return;
    clearTimeout(pending.quiet);
    clearTimeout(pending.max);
    if (pending.frame != null) cancelAnimationFrame(pending.frame);
    pending.resize?.disconnect();
    pending = null;
    document.documentElement.classList.remove(SETTLING_CLASS);
  }

  function pin(job) {
    if (job !== pending || job.key !== route() || !job.last?.isConnected) return;
    const el = scrollerFor(job.last);
    if (!el || el.scrollHeight <= el.clientHeight + 4) return;
    if (el.scrollHeight - el.clientHeight - el.scrollTop > 1) {
      el.scrollTo({top: el.scrollHeight, behavior: 'instant'});
    }
  }

  function finish(job) {
    if (job !== pending) return;
    // Re-enable content-visibility before measuring the final height.
    document.documentElement.classList.remove(SETTLING_CLASS);
    pin(job);
    stop();
  }

  function schedule(job) {
    if (job !== pending || job.frame != null) return;
    clearTimeout(job.quiet);
    job.quiet = setTimeout(() => finish(job), QUIET_MS);
    job.frame = requestAnimationFrame(() => {
      job.frame = null;
      pin(job);
    });
  }

  function followContent() {
    const job = pending;
    if (!job || !first) return;
    if (job.previous === first) {
      const prompt = promptOf(first);
      if (prompt === job.prompt && prompt.textContent === job.text) return;
    }
    const turns = document.querySelectorAll('.conversation-container');
    const last = turns[turns.length - 1];
    if (!hasContent(first) && !hasContent(last)) return;
    if (!job.last) {
      // Start the bounded follow period at actual content, not at URL change:
      // a slow first response or an empty model-response placeholder is not a mount.
      job.previous = job.prompt = job.text = null;
      document.documentElement.classList.add(SETTLING_CLASS);
      clearTimeout(job.max);
      job.max = setTimeout(() => finish(job), MAX_FOLLOW_MS);
      if (typeof ResizeObserver === 'function') {
        job.resize = new ResizeObserver(() => schedule(job));
      }
    }
    if (job.last !== last) {
      job.last = last;
      job.resize?.disconnect();
      job.resize?.observe(last);
      if (last.parentElement) job.resize?.observe(last.parentElement);
    }
    schedule(job);
  }

  function begin(ready) {
    stop();
    if (!isChat(key)) return;
    const previous = ready ? null : first;
    const prompt = promptOf(previous);
    pending = {key, previous, prompt, text: prompt?.textContent};
    // A failed navigation must not pin a later, unrelated edit in this document.
    pending.max = setTimeout(stop, MAX_WAIT_MS);
    if (ready) followContent();
  }

  function checkRoute() {
    const next = route();
    if (disposed || next === key) return;
    key = next;
    const mounted = updateFirst() ||
      (first && recentMount?.turn === first && Date.now() - recentMount.at < 1000);
    recentMount = null;
    begin(mounted);
  }

  function onUserInput(event) {
    if (!pending) return;
    const target = event.target;
    if (target?.closest?.(SIDEBAR)) return;
    if (event.type === 'keydown') {
      if (target?.isContentEditable || target?.closest?.(EDITOR)) return;
      if (!['PageUp', 'ArrowUp', 'Home'].includes(event.key) &&
          !(event.shiftKey && (event.key === ' ' || event.code === 'Space'))) return;
    } else {
      if (event.type === 'wheel' && event.deltaY >= 0) return;
      const el = scrollerFor(pending.last || first);
      if (el && el !== document.scrollingElement && !el.contains(target)) return;
    }
    stop();
  }

  // Chromium's Navigation API covers pushState, replaceState and traversal
  // without patching history or retaining a previous script's wrappers.
  const navigation = window.navigation;
  navigation?.addEventListener('currententrychange', checkRoute);
  window.addEventListener('popstate', checkRoute);
  window.addEventListener('wheel', onUserInput, {passive: true});
  window.addEventListener('touchstart', onUserInput, {passive: true});
  window.addEventListener('keydown', onUserInput);

  const observer = new MutationObserver(records => {
    if (disposed) return;
    checkRoute();
    if (!pending && first?.isConnected && !records.some(m => first.contains(m.target))) return;
    if (updateFirst()) {
      // A waiting route consumes its own mount. While following a mounted
      // chat, a new turn or prompt may already belong to the next route.
      recentMount = !pending || pending.last ? {turn: first, at: Date.now()} : null;
    } else if (!pending || !records.some(m =>
      (m.target.nodeType === 1 ? m.target : m.target.parentElement)?.closest('.conversation-container') ||
      Array.from(m.addedNodes).some(node => node.nodeType === 1 &&
        (node.matches('.conversation-container') || node.querySelector('.conversation-container')))
    )) return;
    followContent();
  });
  observer.observe(document.documentElement, {childList: true, subtree: true, characterData: true});

  // Re-enabling a script or changing an unrelated setting is not opening a chat.
  if (geminiUserscript.pageLoad) begin(true);

  return () => {
    disposed = true;
    stop();
    observer.disconnect();
    navigation?.removeEventListener('currententrychange', checkRoute);
    window.removeEventListener('popstate', checkRoute);
    window.removeEventListener('wheel', onUserInput);
    window.removeEventListener('touchstart', onUserInput);
    window.removeEventListener('keydown', onUserInput);
  };
})();
