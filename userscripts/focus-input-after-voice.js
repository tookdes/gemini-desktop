// @name Focus Input After Voice
// @name:zh-CN 语音结束后自动聚焦输入框
// @name:zh-TW 語音結束後自動聚焦輸入框
// @description Automatically focus the prompt input after voice dictation stops so you can press Enter right away.
// @description:zh-CN 在语音输入停止后自动聚焦消息输入框，方便直接按 Enter 发送。
// @description:zh-TW 在語音輸入停止後自動聚焦訊息輸入框，方便直接按 Enter 傳送。
// @target all

const MIC_CONTROLS =
  'speech-dictation-mic-button, button.speech_dictation_mic_button, ' +
  'button[data-test-id*="mic"], button[data-test-id*="voice"]';

const MIC_SELECTOR = [
  MIC_CONTROLS,
  'speech-dictation-mic-button button',
  'button[aria-label*="micro" i]',
  'button[aria-label*="voice" i]',
  'button[aria-label*="dictat" i]',
  'button[aria-label*="listening" i]',
  'button[aria-label*="recording" i]',
  'button[aria-label*="麦克风"]',
  'button[aria-label*="麥克風"]',
  'button[aria-label*="语音"]',
  'button[aria-label*="語音"]',
].join(', ');

const COMPOSER_ROOT_SELECTOR = 'input-area, .input-area-container, input-container';

const EDITOR_SELECTORS = [
  'rich-textarea .ql-editor[contenteditable="true"]',
  'rich-textarea [contenteditable="true"]',
  '.input-area-container [contenteditable="true"][role="textbox"]',
  'input-area [contenteditable="true"][role="textbox"]',
  '[contenteditable="true"][role="textbox"]',
  'rich-textarea textarea',
];

const STOP_ICON_SELECTOR =
  'mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"], ' +
  'mat-icon[fonticon="stop_circle"], mat-icon[data-mat-icon-name="stop_circle"], ' +
  '[class*="recording"], [class*="listening"]';

const BLOCKED_FOCUS_ANCESTOR_SELECTOR =
  '[role="dialog"], [role="alertdialog"], mat-dialog-container, mat-mdc-dialog-container, ' +
  '[role="menu"], .cdk-overlay-pane, [id^="gdu-"]';

const NAV_CLICK_SELECTOR = 'bard-sidenav, side-navigation-content, [role="navigation"], a[href]';

const IGNORED_STREAMING_CONTAINERS =
  'model-response, message-content, spark-thinking-steps, thinking-dots-animation, ' +
  'user-query, #gdu-export-modal, #gdu-export-toast, #gdu-continue-task-toast';

const LISTENING_LABEL_RE =
  /listening|stop recording|stop microphone|stop dictation|停止|正在聆听|正在聆聽|arrêter/i;
const LISTENING_CLASS_RE = /recording|listening|active-mic|mic-active/i;

const CHECK_DEBOUNCE_MS = 40;
const FALLBACK_SETTLE_MS = 150;
const RETRY_DELAYS_MS = [30, 180, 400];
const RECENT_MIC_WINDOW_MS = 30000;

const COMPOSER_OBSERVER_OPTS = {
  childList: true,
  subtree: true,
  characterData: true,
  attributes: true,
  attributeFilter: ['aria-pressed', 'aria-label', 'data-tooltip', 'class', 'data-mat-icon-name', 'fonticon'],
};

let disposed = false;
let wasListening = false;
let lastEditor = null;
let lastText = '';
let lastHref = '';
let lastMicInteractionAt = 0;
let lastRecordingAt = 0;
let micInteractedSinceRouteChange = false;
let editorTextDirty = false;

let checkTimer = null;
let rebindTimer = null;
let settleTimer = null;
let checkFromMicPending = false;

let observedComposerRoot = null;
let hasObservedMic = false;
let hasExternalMic = false;
let composerObserver = null;
let mountObserver = null;

const observedTargets = new Set();
const retries = new Set();
const unsubscribers = [];

function safeHref() {
  try {
    return typeof location?.href === 'string' ? location.href : '';
  } catch {
    return '';
  }
}

function getTargetElement(node) {
  if (!node) return null;
  if (node.nodeType === 1) return node;
  if (node.nodeType === 3) {
    return node.parentElement || (node.parentNode && node.parentNode.nodeType === 1 ? node.parentNode : null);
  }
  return node.parentElement || null;
}

function isElementConnected(el) {
  if (!el) return false;
  if (typeof el.isConnected === 'boolean') return el.isConnected;
  return Boolean(document.body?.contains?.(el) || document.documentElement?.contains?.(el));
}

function visible(el) {
  if (!el || !isElementConnected(el) || el.hidden || el.getAttribute?.('aria-hidden') === 'true') {
    return false;
  }
  if (typeof el.getBoundingClientRect !== 'function') return true;
  const rect = el.getBoundingClientRect();
  return Boolean(rect && (rect.width !== 0 || rect.height !== 0));
}

function getMicElements() {
  if (observedComposerRoot && isElementConnected(observedComposerRoot) && !hasExternalMic) {
    return observedComposerRoot.querySelectorAll?.(MIC_SELECTOR) || [];
  }
  return document.querySelectorAll?.(MIC_SELECTOR) || [];
}

function isListening() {
  for (const mic of getMicElements()) {
    if (!visible(mic)) continue;
    if (mic.getAttribute?.('aria-pressed') === 'true') return true;

    const label = [mic.getAttribute?.('aria-label'), mic.getAttribute?.('data-tooltip')]
      .filter(Boolean)
      .join(' ');
    if (label && LISTENING_LABEL_RE.test(label)) return true;

    const cls = typeof mic.className === 'string' ? mic.className : (mic.getAttribute?.('class') || '');
    if (cls && LISTENING_CLASS_RE.test(cls)) return true;

    const icon = mic.querySelector?.(STOP_ICON_SELECTOR);
    if (visible(icon)) return true;
  }

  return false;
}

function findEditorIn(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return null;
  for (const selector of EDITOR_SELECTORS) {
    const matches = root.querySelectorAll(selector);
    for (let i = 0; i < matches.length; i++) {
      if (visible(matches[i])) return matches[i];
    }
  }
  return null;
}

function findEditor() {
  // Prefer the composer over unrelated textboxes earlier in the page.
  if (lastEditor && lastEditor.closest?.('rich-textarea') && visible(lastEditor)) {
    return lastEditor;
  }
  if (observedComposerRoot && isElementConnected(observedComposerRoot)) {
    const scoped = findEditorIn(observedComposerRoot);
    if (scoped) return scoped;
  }
  return findEditorIn(document);
}

function findComposerRoot(editor) {
  if (editor && typeof editor.closest === 'function') {
    const root = editor.closest(COMPOSER_ROOT_SELECTOR);
    if (root) return root;
  }
  return document.querySelector?.(COMPOSER_ROOT_SELECTOR) || null;
}

function readEditorText(editor) {
  if (!editor) return '';
  const raw = editor.matches?.('textarea, input')
    ? (editor.value || '')
    : (editor.textContent || '');
  return String(raw).replace(/\u200b/g, '').trim();
}

function isActiveInsideEditor() {
  const active = document.activeElement;
  if (!active || active === document.body || active === document.documentElement) return false;
  if (lastEditor && isElementConnected(lastEditor) && lastEditor.contains?.(active)) return true;
  if (active.closest?.('rich-textarea, input-area, .input-area-container, input-container')) {
    return Boolean(
      active.isContentEditable ||
      active.matches?.('textarea, [contenteditable="true"], [role="textbox"]')
    );
  }
  return false;
}

function canFocus(editor) {
  const active = document.activeElement;
  if (!editor || !isElementConnected(editor) || editor.contains?.(active)) return false;
  if (!active || active === document.body || active === document.documentElement) return true;

  return (
    !active.isContentEditable &&
    !active.matches?.('input, textarea, select, [contenteditable="true"], [role="textbox"]') &&
    !active.closest?.(BLOCKED_FOCUS_ANCESTOR_SELECTOR)
  );
}

function findLastTextNode(root) {
  const children = root?.childNodes;
  if (!children || children.length === 0) return null;
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i];
    if (!child) continue;
    if (child.nodeType === 3) {
      if ((child.nodeValue || '').length > 0) return child;
    } else if (child.nodeType === 1) {
      const found = findLastTextNode(child);
      if (found) return found;
    }
  }
  return null;
}

function findLastBlockElement(editor) {
  const children = editor?.childNodes;
  if (!children || children.length === 0) return null;
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i];
    if (child && child.nodeType === 1) {
      const tag = String(child.tagName || '').toUpperCase();
      if (tag === 'P' || tag === 'DIV' || tag === 'LI' || tag === 'PRE' || tag === 'BLOCKQUOTE') {
        return child;
      }
    }
  }
  return null;
}

function getCaretTarget(editor) {
  const lastBlock = findLastBlockElement(editor);
  if (lastBlock) {
    const blockText = findLastTextNode(lastBlock);
    if (blockText) {
      return {node: blockText, offset: (blockText.nodeValue || '').length};
    }
    const len = lastBlock.childNodes ? lastBlock.childNodes.length : 0;
    const onlyBr = len === 1 && String(lastBlock.childNodes[0]?.tagName || '').toUpperCase() === 'BR';
    return {node: lastBlock, offset: onlyBr ? 0 : len};
  }

  const lastText = findLastTextNode(editor);
  if (lastText) {
    return {node: lastText, offset: (lastText.nodeValue || '').length};
  }

  return {node: editor, offset: editor.childNodes ? editor.childNodes.length : 0};
}

function clearRetries() {
  for (const timer of retries) {
    clearTimeout(timer);
  }
  retries.clear();
}

function clearPendingFocus() {
  if (settleTimer !== null) {
    clearTimeout(settleTimer);
    settleTimer = null;
  }
  clearRetries();
}

function scheduleRetries() {
  if (disposed) return;
  clearPendingFocus();
  for (const delay of RETRY_DELAYS_MS) {
    const timer = setTimeout(() => {
      retries.delete(timer);
      if (!disposed) focusPrompt();
    }, delay);
    retries.add(timer);
  }
}

function canUseFallbackFocus(now) {
  if (safeHref() !== lastHref) return false;
  if (!micInteractedSinceRouteChange) return false;
  const recentMic = lastMicInteractionAt > 0 && (now - lastMicInteractionAt) <= RECENT_MIC_WINDOW_MS;
  const recentRec = lastRecordingAt > 0 && (now - lastRecordingAt) <= RECENT_MIC_WINDOW_MS;
  return recentMic || recentRec;
}

function focusPrompt() {
  if (disposed) return;

  const href = safeHref();
  if (href !== lastHref) {
    handleRouteChange(href);
    return;
  }

  if (isActiveInsideEditor()) return;
  if (isListening()) return;

  const editor = findEditor();
  if (!canFocus(editor)) return;

  try {
    editor.focus({preventScroll: true});
  } catch {
    try {
      editor.focus();
    } catch {
      return;
    }
  }

  try {
    if (editor.matches?.('textarea, input')) {
      const len = String(editor.value || '').length;
      if (typeof editor.setSelectionRange === 'function') {
        editor.setSelectionRange(len, len);
      }
    } else {
      const selection = typeof window.getSelection === 'function' ? window.getSelection() : null;
      if (selection) {
        const {node, offset} = getCaretTarget(editor);
        if (typeof selection.collapse === 'function') {
          selection.collapse(node, offset);
        } else if (
          typeof document.createRange === 'function' &&
          typeof selection.removeAllRanges === 'function' &&
          typeof selection.addRange === 'function'
        ) {
          const range = document.createRange();
          range.setStart(node, offset);
          range.collapse(true);
          selection.removeAllRanges();
          selection.addRange(range);
        }
      }
    }
  } catch {
    // Focus still works if the editor does not support selection.
  }
}

function hasStableComposerBinding() {
  if (!lastEditor || !isElementConnected(lastEditor)) return false;
  if (observedComposerRoot) {
    if (!isElementConnected(observedComposerRoot)) return false;
    return Boolean(observedComposerRoot.contains?.(lastEditor));
  }
  if (!hasObservedMic || observedTargets.size === 0) return false;
  for (const target of observedTargets) {
    if (!isElementConnected(target)) return false;
  }
  return true;
}

function bindComposerObserver(editorHint) {
  if (disposed || !composerObserver) return;

  const editor = editorHint !== undefined ? editorHint : findEditor();
  const root = findComposerRoot(editor);
  const nextTargets = new Set();
  let nextHasMic = false;
  let nextHasExternalMic = false;

  if (root && isElementConnected(root)) {
    nextTargets.add(root);
  } else if (editor && isElementConnected(editor)) {
    const editorHost = editor.closest?.('rich-textarea') || editor;
    if (isElementConnected(editorHost)) nextTargets.add(editorHost);
  }

  const mics = document.querySelectorAll?.(MIC_SELECTOR) || [];
  for (let i = 0; i < mics.length; i++) {
    const mic = mics[i];
    if (!isElementConnected(mic)) continue;
    nextHasMic = true;
    const micHost = mic.closest?.('speech-dictation-mic-button') || mic;
    let covered = false;
    for (const target of nextTargets) {
      if (target === micHost || target.contains?.(micHost)) {
        covered = true;
        break;
      }
    }
    if (!covered) {
      nextTargets.add(micHost);
      if (root) nextHasExternalMic = true;
    }
  }

  observedComposerRoot = root && isElementConnected(root) ? root : null;
  hasObservedMic = nextHasMic;
  hasExternalMic = nextHasExternalMic;

  let same = nextTargets.size === observedTargets.size;
  if (same) {
    for (const target of nextTargets) {
      if (!observedTargets.has(target)) {
        same = false;
        break;
      }
    }
  }
  if (same) return;

  composerObserver.disconnect();
  observedTargets.clear();
  for (const target of nextTargets) {
    try {
      composerObserver.observe(target, COMPOSER_OBSERVER_OPTS);
      observedTargets.add(target);
    } catch {}
  }
}

function handleRouteChange(href) {
  lastHref = href;
  wasListening = false;
  lastMicInteractionAt = 0;
  lastRecordingAt = 0;
  micInteractedSinceRouteChange = false;
  editorTextDirty = false;
  if (checkTimer !== null) {
    clearTimeout(checkTimer);
    checkTimer = null;
  }
  if (rebindTimer !== null) {
    clearTimeout(rebindTimer);
    rebindTimer = null;
  }
  checkFromMicPending = false;
  clearPendingFocus();

  const editor = findEditor();
  lastEditor = editor;
  lastText = readEditorText(editor);
  bindComposerObserver(editor);
}

function check(fromMic = false) {
  if (disposed) return;

  const href = safeHref();
  if (href !== lastHref) {
    handleRouteChange(href);
    return;
  }

  // Short-circuit while user is actively typing in the editor and dictation is inactive.
  if (!wasListening && !fromMic && isActiveInsideEditor()) {
    editorTextDirty = true;
    return;
  }

  if (!hasStableComposerBinding()) {
    bindComposerObserver();
  }

  const now = Date.now();
  const recording = isListening();
  const stopped = wasListening && !recording;
  wasListening = recording;

  if (recording) {
    lastRecordingAt = now;
    micInteractedSinceRouteChange = true;
    clearPendingFocus();
  }

  const editor = findEditor();
  if (editor !== lastEditor) {
    lastEditor = editor;
    lastText = readEditorText(editor);
    editorTextDirty = false;
    if (stopped) {
      scheduleRetries();
    }
    return;
  }

  const text = readEditorText(editor);
  const wasDirty = editorTextDirty;
  editorTextDirty = false;
  const added = Boolean(editor) && !wasDirty && text !== lastText && text.length >= lastText.length;
  lastText = text;

  if (stopped) {
    scheduleRetries();
  } else if (added && !recording && canFocus(editor) && canUseFallbackFocus(now)) {
    // Some versions insert the transcript without exposing a microphone state change.
    if (settleTimer !== null) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = null;
      if (!disposed) focusPrompt();
    }, FALLBACK_SETTLE_MS);
  }
}

function scheduleCheck(fromMic = false) {
  if (disposed) return;
  if (fromMic) checkFromMicPending = true;
  if (checkTimer !== null) clearTimeout(checkTimer);
  checkTimer = setTimeout(() => {
    checkTimer = null;
    const isMicTriggered = checkFromMicPending;
    checkFromMicPending = false;
    check(isMicTriggered);
  }, CHECK_DEBOUNCE_MS);
}

function scheduleRebindAndCheck() {
  if (disposed) return;
  if (rebindTimer !== null) clearTimeout(rebindTimer);
  rebindTimer = setTimeout(() => {
    rebindTimer = null;
    if (disposed) return;
    bindComposerObserver();
    check(false);
  }, CHECK_DEBOUNCE_MS);
}

function isMicRelatedRecord(record) {
  if (!record) return false;
  const el = getTargetElement(record.target);
  if (el && el.closest?.(MIC_SELECTOR)) return true;
  if (record.type === 'childList' && record.addedNodes && record.addedNodes.length > 0) {
    for (let i = 0; i < record.addedNodes.length; i++) {
      const added = record.addedNodes[i];
      if (added && added.nodeType === 1 && (added.matches?.(MIC_SELECTOR) || added.querySelector?.(MIC_SELECTOR))) {
        return true;
      }
    }
  }
  return false;
}

function markEditorDirtyIfMutated(records) {
  if (!Array.isArray(records) || records.length === 0) return;
  const active = document.activeElement;
  const editorRoot = (lastEditor && isElementConnected(lastEditor))
    ? lastEditor
    : (isActiveInsideEditor() ? active : null);
  if (!editorRoot || typeof editorRoot.contains !== 'function') return;
  for (let i = 0; i < records.length; i++) {
    if (records[i]?.target && editorRoot.contains(records[i].target)) {
      editorTextDirty = true;
      return;
    }
  }
}

function onComposerMutations(records) {
  if (disposed) return;

  const href = safeHref();
  if (href !== lastHref) {
    handleRouteChange(href);
    return;
  }

  let hasMicMutation = false;
  if (Array.isArray(records)) {
    for (let i = 0; i < records.length; i++) {
      if (isMicRelatedRecord(records[i])) {
        hasMicMutation = true;
        break;
      }
    }
  }

  // While dictation is inactive and no mic element mutated, skip non-mic composer churn
  // when either the user is actively typing in the editor or no recent mic interaction occurred.
  if (!wasListening && !hasMicMutation && hasStableComposerBinding()) {
    if (isActiveInsideEditor() || !canUseFallbackFocus(Date.now())) {
      markEditorDirtyIfMutated(records);
      return;
    }
  }

  scheduleCheck(hasMicMutation);
}

function onMountMutations(records) {
  if (disposed) return;

  const href = safeHref();
  if (href !== lastHref) {
    handleRouteChange(href);
    return;
  }

  if (hasStableComposerBinding()) return;

  if (Array.isArray(records) && records.length > 0) {
    let sawRelevantAdd = false;
    for (let i = 0; i < records.length; i++) {
      const m = records[i];
      if (!m || !m.addedNodes || m.addedNodes.length === 0) continue;
      const el = getTargetElement(m.target);
      if (el && el.closest?.(IGNORED_STREAMING_CONTAINERS)) continue;
      for (let j = 0; j < m.addedNodes.length; j++) {
        if (m.addedNodes[j]?.nodeType === 1) {
          sawRelevantAdd = true;
          break;
        }
      }
      if (sawRelevantAdd) break;
    }
    if (!sawRelevantAdd && !wasListening) return;
  }

  scheduleRebindAndCheck();
}

function onClick(event) {
  if (disposed) return;
  const el = getTargetElement(event?.target);
  if (!el || typeof el.closest !== 'function') return;

  const micEl = el.closest(MIC_SELECTOR);
  if (micEl) {
    const href = safeHref();
    if (href !== lastHref) {
      handleRouteChange(href);
    }
    if (editorTextDirty) {
      const editor = findEditor();
      lastEditor = editor;
      lastText = readEditorText(editor);
      editorTextDirty = false;
    }
    lastMicInteractionAt = Date.now();
    micInteractedSinceRouteChange = true;
    let covered = false;
    for (const target of observedTargets) {
      if (target === micEl || target.contains?.(micEl)) {
        covered = true;
        break;
      }
    }
    if (!covered) {
      bindComposerObserver();
    }
    scheduleCheck(true);
    return;
  }

  if (el.closest(NAV_CLICK_SELECTOR)) {
    lastMicInteractionAt = 0;
    lastRecordingAt = 0;
    micInteractedSinceRouteChange = false;
    clearPendingFocus();
  }
}

function onRouteEvent() {
  if (disposed) return;
  handleRouteChange(safeHref());
}

lastHref = safeHref();
const initialEditor = findEditor();
lastEditor = initialEditor;
lastText = readEditorText(initialEditor);
wasListening = isListening();
if (wasListening) {
  lastRecordingAt = Date.now();
  micInteractedSinceRouteChange = true;
}

if (typeof MutationObserver === 'function') {
  composerObserver = new MutationObserver(onComposerMutations);
  bindComposerObserver(initialEditor);

  const rootObserveTarget = document.body || document.documentElement || document;
  if (rootObserveTarget) {
    mountObserver = new MutationObserver(onMountMutations);
    mountObserver.observe(rootObserveTarget, {childList: true, subtree: true});
  }
}

document.addEventListener?.('click', onClick, true);
window.addEventListener?.('popstate', onRouteEvent);

try {
  const unsubReset = window.geminiNative?.onResetMiniChat?.(onRouteEvent);
  if (typeof unsubReset === 'function') unsubscribers.push(unsubReset);
} catch {}

return () => {
  disposed = true;
  if (composerObserver) {
    composerObserver.disconnect();
    composerObserver = null;
  }
  if (mountObserver) {
    mountObserver.disconnect();
    mountObserver = null;
  }
  observedTargets.clear();
  observedComposerRoot = null;
  hasObservedMic = false;
  hasExternalMic = false;
  document.removeEventListener?.('click', onClick, true);
  window.removeEventListener?.('popstate', onRouteEvent);
  for (const unsub of unsubscribers) {
    try {
      unsub();
    } catch {}
  }
  unsubscribers.length = 0;
  if (checkTimer !== null) {
    clearTimeout(checkTimer);
    checkTimer = null;
  }
  if (rebindTimer !== null) {
    clearTimeout(rebindTimer);
    rebindTimer = null;
  }
  checkFromMicPending = false;
  clearPendingFocus();
};
