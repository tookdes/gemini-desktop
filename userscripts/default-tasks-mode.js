// @name Default to Tasks Mode
// @name:zh-CN 默认使用任务模式
// @name:zh-TW 預設使用任務模式
// @description Switch once on empty new chats in the main window or Mini Chat. Skip drafts, attachments, active replies and form controls. Manual mode changes take priority.
// @description:zh-CN 主窗口和 Mini Chat 仅在空白新对话中切换一次。遇到草稿、附件、正在生成或表单按钮时跳过，尊重手动切换。
// @description:zh-TW 主視窗和 Mini Chat 僅在空白新對話中切換一次。遇到草稿、附件、正在生成或表單按鈕時略過，尊重手動切換。
// @target all

// Adapted from xxnuo/gemini-desktop-linux 4591539. Wait for the controls,
// never retry a click: the selected state may arrive asynchronously.
return (() => {
  'use strict';
  if (window.top !== window) return;

  const EDITOR = 'rich-textarea [contenteditable="true"], .ql-editor[contenteditable="true"], ' +
    '[contenteditable="true"][role="textbox"], textarea';
  const HISTORY = '.conversation-container, user-query, model-response';
  const ACTIVE = 'thinking-dots-animation, ' +
    'button.stop, .stop-button, [data-test-id*="stop-response"], [data-test-id*="stop-button"], ' +
    'button[aria-label^="Stop" i], button[aria-label^="停止"], input-container[aria-busy="true"]';
  const SEND = 'button.send-button, button[data-test-id="send-button"], button[aria-label="Send message" i], ' +
    'button[aria-label="发送消息"], button[aria-label="傳送訊息"]';
  const ATTACHMENT = 'input-container file-preview, input-container attachment-chip, ' +
    'input-container [data-test-id*="file-preview"], input-container [data-test-id*="attachment-chip"], ' +
    'input-container .file-preview, input-container .attachment-preview, input-container uploaded-file, ' +
    'input-container .uploading, input-container [role="progressbar"]';
  const route = () => location.pathname.replace(/\/+$/, '');
  const mini = geminiUserscript.surface === 'minichat';
  const newChat = mini ? /^(?:\/u\/\d+)?\/mini$/ : /^(?:\/u\/\d+)?\/app$/;
  let key, pending = false, disposed = false, timer, deadline;
  const listeners = new AbortController();
  const observer = new MutationObserver(schedule);

  function stop() {
    pending = false;
    clearTimeout(timer);
    clearTimeout(deadline);
    timer = deadline = null;
    observer.disconnect();
  }

  function visible(el) {
    return el.checkVisibility({opacityProperty: true, visibilityProperty: true}) && el.getClientRects().length > 0;
  }

  function check() {
    timer = null;
    if (!pending || disposed) return;
    if (route() !== key) return navigate();
    if (document.hidden) return;
    if (document.querySelector(ACTIVE) || document.querySelector(ATTACHMENT) ||
        window.__geDraftQueue?.busy || window.__geDraftQueue?.items?.length ||
        [...document.querySelectorAll(SEND)].some(el => visible(el) && !el.matches(':disabled, [aria-disabled="true"]')) ||
        [...document.querySelectorAll('input[type="file"]')].some(el => el.files?.length)) return stop();

    // Route changes can precede the outgoing turn's removal. Never touch its
    // controls, but allow the new blank composer to mount within the deadline.
    if (document.querySelector(HISTORY)) return;
    const editors = [...document.querySelectorAll(EDITOR)].filter(el =>
      visible(el) || el.closest('input-container, rich-textarea, chat-window'));
    if (editors.some(el => (el.value ?? el.textContent).length > 0 ||
        el.querySelector('img, video, audio, [contenteditable="false"], [data-mention]'))) return stop();
    if (editors.length !== 1 || !visible(editors[0]) || editors[0].matches(':disabled, [readonly], [aria-disabled="true"]')) return;

    const toggles = document.querySelectorAll('chat-spark-toggle');
    if (toggles.length !== 1) return;
    const segments = toggles[0].querySelectorAll('gem-segmented-button[data-value="40"]');
    if (segments.length !== 1) return;
    const seg = segments[0];
    const buttons = seg.querySelectorAll('button');
    if (buttons.length !== 1) return;
    const button = buttons[0];
    if (seg.classList.contains('gem-segmented-button-selected') || button.getAttribute('aria-pressed') === 'true') return stop();
    if (!visible(button) || button.closest('[inert], [aria-hidden="true"], [aria-disabled="true"]') || button.matches(':disabled')) return;
    // Require positive identification, not a text search or a click on the
    // wrapper. A button without type defaults to submit when associated with
    // a form, even if the form is elsewhere in the document.
    const label = (button.getAttribute('aria-label') || button.textContent).trim();
    if (!/^(tasks?|任务|任務)$/i.test(label) || button.closest('form') || button.form || button.hasAttribute('form') ||
        (button.hasAttribute('type') && button.type !== 'button') || button.hasAttribute('formaction')) return stop();
    stop();
    button.click();
  }

  function schedule() {
    if (pending && !disposed && timer == null) timer = setTimeout(check, 120);
  }

  function begin() {
    stop();
    key = route();
    if (disposed || !newChat.test(key)) return;
    pending = true;
    watchVisiblePage();
  }
  function watchVisiblePage() {
    if (!pending || disposed) return;
    if (document.hidden) {
      stop();
      pending = true;
      return;
    }
    if (deadline != null) return;
    // Mini Chat can be preloaded long before its first show.
    observer.observe(document.documentElement, {subtree: true, childList: true, attributes: true,
      attributeFilter: ['disabled', 'aria-disabled', 'aria-pressed', 'contenteditable', 'data-value', 'hidden', 'class']});
    deadline = setTimeout(stop, 15000);
    schedule();
  }
  function navigate() {
    if (route() !== key) begin();
  }
  function yieldToUser(event) {
    if (!pending) return;
    if (event.target.closest?.('chat-spark-toggle, input-container, rich-textarea, textarea, [contenteditable="true"]')) stop();
  }

  const {signal} = listeners;
  for (const type of ['pointerdown', 'click', 'keydown', 'beforeinput', 'input', 'compositionstart', 'paste', 'drop']) {
    document.addEventListener(type, yieldToUser, {capture: true, signal});
  }
  window.navigation?.addEventListener('currententrychange', navigate, {signal});
  window.addEventListener('popstate', navigate, {signal});
  document.addEventListener('visibilitychange', watchVisiblePage, {signal});
  const offReset = mini && window.geminiNative?.onResetMiniChat?.(begin);
  const offShown = mini && window.geminiNative?.onMiniChatShown?.(schedule);
  begin();
  return () => {
    disposed = true;
    stop();
    listeners.abort();
    if (typeof offReset === 'function') offReset();
    if (typeof offShown === 'function') offShown();
  };
})();
