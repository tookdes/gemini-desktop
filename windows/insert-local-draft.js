// Internal helper, loaded on demand by windows.cjs. Not a user-visible script.
// Places reviewed text into the Gemini composer. Never sends anything.

(() => {
  'use strict';
  if (window.top !== window) return;

  const QUEUE_KEY = '__geDraftQueue';

  function findEditor() {
    const selectors = [
      'rich-textarea .ql-editor[contenteditable="true"]',
      '.ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      'chat-window [contenteditable="true"][role="textbox"]',
      'main [contenteditable="true"][role="textbox"]',
      'main textarea',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && !el.disabled && el.offsetParent !== null) return el;
    }
    return null;
  }

  function pasteLikeInput(editor, text) {
    editor.focus();
    const ok = document.execCommand('insertText', false, text);
    return ok && (editor.textContent || '').includes(text.trim().slice(0, 24));
  }

  function fallback(editor, text) {
    try {
      editor.focus();
      editor.textContent = text;
      editor.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertText', data: text}));
      editor.dispatchEvent(new Event('change', {bubbles: true}));
      return true;
    } catch {
      return false;
    }
  }

  async function insertText(text) {
    for (let i = 0; i < 20 && !findEditor(); i++) {
      await new Promise(r => setTimeout(r, 150));
    }
    const editor = findEditor();
    if (!editor) return {ok: false, error: 'editor-not-found'};
    if (!pasteLikeInput(editor, text)) fallback(editor, text);
    return {ok: true, filled: (editor.textContent || '').length};
  }

  window.__geInsertDraft = insertText;

  const queue = (window[QUEUE_KEY] = window[QUEUE_KEY] || {items: [], busy: false});
  async function drain() {
    if (queue.busy) return;
    queue.busy = true;
    try {
      while (queue.items.length) {
        const job = queue.items.shift();
        const result = await insertText(job.text);
        job.resolve(result);
      }
    } finally {
      queue.busy = false;
    }
  }
  window.__geDraftDrain = drain;
  if (queue.items.length) void drain();
})();
