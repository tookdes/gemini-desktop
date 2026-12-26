// @name Multi-select Conversations
// @name:zh-CN 多选会话并批量删除
// @name:zh-TW 多選會話並批次刪除
// @description Click chats in the sidebar to tick them, then delete through Gemini's own menu and confirmation. Unloaded history is not included.
// @description:zh-CN 点「多选会话」后，直接点侧边栏里的对话即可勾选，再点删除。未滚到的更早记录不会被选中。
// @description:zh-TW 點「多選會話」後，直接點側邊欄裡的對話即可勾選，再點刪除。未捲到的較早紀錄不會被選中。
// @target main

return (() => {
  'use strict';
  if (window.top !== window) return;

  const BAR_ID = 'gdu-batch-bar';
  const MODAL_ID = 'gdu-batch-modal';
  const STYLE_ID = 'gdu-batch-style';
  const CHECK_CLASS = 'gdu-batch-check';
  const SELECTING = 'gdu-batch-selecting';
  const PICKED = 'gdu-batch-picked';
  const DELETE_ITEM = '[data-test-id="delete-button"]';
  const DELETE_DIALOG_RE = /(?:删除此?(?:对话|聊天)|刪除此?(?:對話|聊天)|delete (?:this )?(?:chat|conversation))/i;
  const CONFIRM_RE = /^(删除|刪除|delete)(\s+(this\s+)?(chat|conversation))?$/i;
  const CANCEL_RE = /^(取消|cancel)$/i;
  const DELETE_LABEL_RE = /^(delete|删除|刪除)$/i;
  const loc = String(geminiUserscript.locale || '').toLowerCase();
  const zhTW = loc.startsWith('zh_tw') || loc.startsWith('zh-tw');
  const zh = loc.startsWith('zh');
  const t = (cn, tw, en) => (zhTW ? tw : zh ? cn : en);

  let disposed = false;
  let selecting = false;
  let busy = false;
  let abort = false;
  const selected = new Set();
  const decorated = new Set();
  const rowIds = new WeakMap();
  let nextRowId = 0;
  let anchor = null;
  let syncTimer = null;
  const observer = new MutationObserver(onMutate);

  function h(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'className') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'hidden') node.hidden = Boolean(value);
      else node.setAttribute(key, value);
    }
    for (const child of children) node.append(child);
    return node;
  }

  function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function visit(node, fn) {
    if (!node || disposed) return;
    const type = node.nodeType;
    if (type === 1) fn(node);
    if (type === 1 && node.shadowRoot) visit(node.shadowRoot, fn);
    const kids = type === 1 || type === 9 || type === 11 ? node.children : null;
    if (kids) for (const child of kids) visit(child, fn);
  }

  function closestDeep(el, match) {
    let cur = el;
    while (cur) {
      if (cur.nodeType === 1 && match(cur)) return cur;
      const root = typeof cur.getRootNode === 'function' ? cur.getRootNode() : null;
      cur = cur.parentElement || (root && root.host) || null;
    }
    return null;
  }

  function ours(node) {
    return closestDeep(node, el => el.id === BAR_ID || el.id === MODAL_ID || el.id === STYLE_ID);
  }

  function listRoot() {
    return document.querySelector('conversations-list') ||
      document.querySelector('[data-test-id="conversations-list"]');
  }

  function titleOf(el) {
    let text = '';
    visit(el, node => {
      if (text) return;
      const cls = node.classList;
      if (node.getAttribute?.('data-test-id') === 'conversation-title' || cls?.contains('conversation-title')) {
        text = (node.textContent || '').replace(/\s+/g, ' ').trim();
      }
    });
    if (!text) text = (el.getAttribute?.('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim();
    return text || t('未命名对话', '未命名對話', 'Untitled chat');
  }

  function hrefOf(el) {
    if (el.matches?.('a[href]')) return el.getAttribute('href')?.split(/[?#]/)[0] || '';
    let href = '';
    visit(el, node => {
      if (href) return;
      const value = node.getAttribute?.('href') || '';
      if (/\/(app|gem)\//.test(value)) href = value.split(/[?#]/)[0];
    });
    return href;
  }

  function idOf(el) {
    const href = hrefOf(el);
    if (href && /\/(app|gem)\/.+/.test(href)) return href;
    // Titles are not unique. Remounted linkless rows need a new selection.
    if (!rowIds.has(el)) rowIds.set(el, ++nextRowId);
    return `row:${rowIds.get(el)}:${titleOf(el)}`;
  }

  function items() {
    const root = listRoot();
    if (!root) return [];
    const rows = [];
    const seen = new Set();
    const add = el => {
      const row = closestDeep(el, node =>
        node.classList?.contains('conversation') ||
        node.getAttribute?.('data-test-id') === 'conversation' ||
        node.getAttribute?.('role') === 'listitem' ||
        node.tagName === 'LI' ||
        (node.tagName === 'A' && /\/(app|gem)\//.test(node.getAttribute('href') || ''))
      ) || el.parentElement || el;
      if (!row || seen.has(row) || ours(row) || closestDeep(row.parentElement, parent => seen.has(parent))) return;
      if (!actionTrigger(row)) return;
      seen.add(row);
      rows.push(row);
    };
    visit(root, node => {
      const tag = node.tagName?.toLowerCase();
      if (node.getAttribute?.('data-test-id') === 'conversation' || node.classList?.contains('conversation')) add(node);
      else if (tag === 'conversation-actions-icon') add(node);
      else if (tag === 'a' && /\/(app|gem)\//.test(node.getAttribute('href') || '')) add(node);
    });
    return rows;
  }

  function actionTrigger(row) {
    let trigger = null;
    visit(row, node => {
      if (trigger) return;
      const tag = node.tagName?.toLowerCase();
      if (tag === 'conversation-actions-icon') {
        trigger = node.querySelector('button, [role="button"]') ||
          node.shadowRoot?.querySelector('button, [role="button"]') || node;
      } else if (node.getAttribute?.('aria-haspopup') === 'menu' || node.getAttribute?.('aria-haspopup') === 'true') {
        trigger = node;
      }
    });
    return trigger;
  }

  function visible(node) {
    return node.isConnected && !node.closest('[hidden], [inert], [aria-hidden="true"]') &&
      (node.checkVisibility({visibilityProperty: true}) ||
        (getComputedStyle(node).display === 'contents' && [...node.children].some(visible)));
  }

  function visibleMenu() {
    let found = null;
    visit(document.documentElement, node => {
      if (found || !node.isConnected) return;
      const tag = node.tagName?.toLowerCase();
      const role = node.getAttribute?.('role');
      if (tag !== 'gem-menu' && role !== 'menu' && !node.classList?.contains('conversation-actions-gem-menu')) return;
      if (visible(node) && menuDeleteButton(node)) found = node;
    });
    return found;
  }

  function menuDeleteButton(menu) {
    let btn = menu.querySelector?.(DELETE_ITEM);
    if (btn) return btn;
    visit(menu, node => {
      if (btn) return;
      const role = node.getAttribute?.('role');
      if (role !== 'menuitem' && node.tagName !== 'BUTTON' && node.tagName !== 'GEM-MENU-ITEM') return;
      const label = (node.getAttribute('aria-label') || node.textContent || '').replace(/\s+/g, ' ').trim();
      if (DELETE_LABEL_RE.test(label)) btn = node;
    });
    return btn;
  }

  function deleteDialog() {
    let found = null;
    visit(document.documentElement, node => {
      if (found) return;
      const role = node.getAttribute?.('role');
      const tag = node.tagName?.toLowerCase();
      if (node.id === MODAL_ID) return;
      if (role !== 'dialog' && role !== 'alertdialog' && tag !== 'mat-dialog-container' &&
          !node.classList?.contains('mat-mdc-dialog-container')) return;
      if (!ours(node) && visible(node) && DELETE_DIALOG_RE.test(node.textContent || '')) found = node;
    });
    return found;
  }

  function labeledButton(root, allow) {
    let found = null;
    visit(root, node => {
      if (found) return;
      if (node.tagName !== 'BUTTON' && node.getAttribute?.('role') !== 'button') return;
      if (node.disabled || node.getAttribute('aria-disabled') === 'true' || !visible(node)) return;
      const label = (node.getAttribute('aria-label') || node.textContent || '').replace(/\s+/g, ' ').trim();
      if (allow.test(label)) found = node;
    });
    return found;
  }

  async function waitFor(fn, ms = 4000) {
    const start = Date.now();
    while (!disposed && !abort) {
      const value = fn();
      if (value) return value;
      if (Date.now() - start > ms) throw new Error('timeout');
      await delay(50);
    }
    throw new Error('aborted');
  }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      #${BAR_ID} { display:flex; flex-wrap:wrap; gap:8px; align-items:center; padding:8px 12px 10px;
        font:500 12px var(--font-family, inherit); color:var(--gem-sys-color--on-surface, inherit); }
      #${BAR_ID} button { cursor:pointer; border:none; border-radius:16px; height:28px; padding:0 12px;
        background:var(--gem-sys-color--surface-container-high, #f2f0f0); color:inherit; font:inherit; }
      #${BAR_ID} button.primary { background:var(--gem-sys-color--error, #b3261e); color:#fff; }
      #${BAR_ID} button:disabled { opacity:.45; cursor:not-allowed; }
      #${BAR_ID} button[hidden] { display:none; }
      .${CHECK_CLASS} { position:absolute; inset-inline-start:8px; top:50%; transform:translateY(-50%); z-index:5;
        width:18px; height:18px; margin:0; accent-color:var(--gem-sys-color--primary, #0b57d0); pointer-events:none; }
      .${PICKED} { outline:2px solid var(--gem-sys-color--primary, #8ab4f8); outline-offset:-2px; border-radius:12px; }
      html.${SELECTING} conversations-list .conversation,
      html.${SELECTING} conversations-list [data-test-id="conversation"],
      html.${SELECTING} conversations-list a[href] { position:relative; padding-inline-start:28px; cursor:pointer; }
      #${MODAL_ID} { position:fixed; inset:0; z-index:2147483000; display:flex; align-items:center; justify-content:center;
        background:rgb(0 0 0 / 45%); }
      #${MODAL_ID} .panel { width:min(420px, calc(100vw - 32px)); max-height:min(70vh, 560px); overflow:auto;
        background:var(--gem-sys-color--surface, #fff); color:var(--gem-sys-color--on-surface, #1f1f1f);
        border-radius:24px; padding:20px 20px 16px; box-shadow:0 16px 40px rgb(0 0 0 / 18%); }
      #${MODAL_ID} h2 { margin:0 0 8px; font-size:18px; }
      #${MODAL_ID} p, #${MODAL_ID} li { font-size:13px; line-height:1.45; }
      #${MODAL_ID} ul { margin:8px 0 16px; padding-inline-start:18px; max-height:220px; overflow:auto; overflow-wrap:anywhere; }
      #${MODAL_ID} .actions { display:flex; justify-content:flex-end; gap:8px; }
      #${MODAL_ID} .actions button { cursor:pointer; border:none; border-radius:16px; height:36px; padding:0 16px; font:500 13px inherit; }
      #${MODAL_ID} .actions .danger { background:var(--gem-sys-color--error, #b3261e); color:#fff; }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function ensureBar(root) {
    let bar = document.getElementById(BAR_ID);
    if (!bar) {
      bar = h('div', {id: BAR_ID}, [
        h('button', {type: 'button', className: 'gdu-batch-start', text: t('多选会话', '多選會話', 'Select chats')}),
        h('button', {type: 'button', className: 'gdu-batch-all', hidden: 'true'}),
        h('button', {type: 'button', className: 'gdu-batch-del primary', hidden: 'true'}),
        h('button', {type: 'button', className: 'gdu-batch-cancel', hidden: 'true'}),
      ]);
    }
    if (bar.nextElementSibling !== root) root.parentElement?.insertBefore(bar, root);
    if (bar.dataset.gduBound !== '1') {
      bar.dataset.gduBound = '1';
      bar.addEventListener('click', event => {
        const btn = event.target.closest?.('button');
        if (!btn || !bar.contains(btn)) return;
        event.preventDefault();
        event.stopPropagation();
        if (btn.classList.contains('gdu-batch-start')) setSelecting(true);
        else if (btn.classList.contains('gdu-batch-all')) {
          const rows = items();
          rows.forEach(row => selected.add(idOf(row)));
          anchor = rows.length ? idOf(rows.at(-1)) : null;
          sync();
        } else if (btn.classList.contains('gdu-batch-del')) void confirmAndDelete();
        else if (btn.classList.contains('gdu-batch-cancel')) {
          if (busy) abort = true;
          else setSelecting(false);
        }
      }, true);
    }
    return bar;
  }

  function clearRow(row) {
    row.querySelector('.' + CHECK_CLASS)?.remove();
    row.classList.remove(PICKED);
    decorated.delete(row);
  }

  function setSelecting(next) {
    selecting = Boolean(next);
    sync();
  }

  function sync() {
    if (disposed) return;
    ensureStyle();
    const root = listRoot();
    if (!root) selecting = false;
    document.documentElement.classList.toggle(SELECTING, selecting);
    if (!selecting) {
      selected.clear();
      anchor = null;
      abort = true;
      closeModal();
      decorated.forEach(clearRow);
    }
    if (!root) {
      document.getElementById(BAR_ID)?.remove();
      return;
    }
    const bar = ensureBar(root);
    const rows = selecting ? items() : [];
    const liveRows = new Set(rows);
    for (const row of decorated) if (!liveRows.has(row)) clearRow(row);
    const ids = rows.map(idOf);
    const live = new Set(ids);
    for (const id of selected) if (!live.has(id) && !busy) selected.delete(id);
    const count = selected.size;
    const start = bar.querySelector('.gdu-batch-start');
    const all = bar.querySelector('.gdu-batch-all');
    const del = bar.querySelector('.gdu-batch-del');
    const cancel = bar.querySelector('.gdu-batch-cancel');
    all.disabled = busy || !rows.length;
    start.hidden = selecting;
    all.hidden = !selecting;
    del.hidden = !selecting;
    cancel.hidden = !selecting;
    if (selecting) {
      all.textContent = t(`全选已加载 (${rows.length})`, `全選已載入 (${rows.length})`, `Select loaded (${rows.length})`);
      del.disabled = busy || count === 0;
      del.textContent = busy
        ? t('正在删除…', '正在刪除…', 'Deleting...')
        : t(`删除已选 (${count})`, `刪除已選 (${count})`, `Delete selected (${count})`);
      cancel.textContent = busy ? t('停止', '停止', 'Stop') : t('取消多选', '取消多選', 'Cancel');
    }
    rows.forEach((row, index) => {
      decorated.add(row);
      const id = ids[index];
      row.classList?.toggle(PICKED, selected.has(id));
      let box = row.querySelector?.('.' + CHECK_CLASS);
      if (!box) {
        box = document.createElement('input');
        box.type = 'checkbox';
        box.className = CHECK_CLASS;
        box.tabIndex = -1;
        row.appendChild(box);
      }
      box.checked = selected.has(id);
      box.setAttribute('aria-label', titleOf(row));
    });
  }

  function toggleRow(row, shift) {
    const rows = items();
    const index = rows.indexOf(row);
    const id = idOf(row);
    const on = !selected.has(id);
    const lastIndex = shift ? rows.findIndex(item => idOf(item) === anchor) : -1;
    if (lastIndex >= 0 && index >= 0) {
      const from = Math.min(lastIndex, index);
      const to = Math.max(lastIndex, index);
      for (let i = from; i <= to; i++) selected.add(idOf(rows[i]));
    } else if (on) selected.add(id);
    else selected.delete(id);
    anchor = id;
    sync();
  }

  function closeModal() {
    document.getElementById(MODAL_ID)?.remove();
  }

  function confirmAndDelete() {
    if (busy || !selecting) return;
    // Snapshot what was shown, not DOM nodes that the sidebar can recycle.
    const targets = items().filter(row => selected.has(idOf(row)))
      .map(row => ({id: idOf(row), title: titleOf(row)}));
    if (!targets.length || targets.length !== selected.size || new Set(targets.map(t => t.id)).size !== targets.length) return sync();
    closeModal();
    const list = h('ul');
    for (const {title} of targets) list.append(h('li', {text: title}));
    const cancel = h('button', {type: 'button', className: 'cancel', text: t('取消', '取消', 'Cancel')});
    const danger = h('button', {type: 'button', className: 'danger', text: t('仍然删除', '仍然刪除', 'Delete anyway')});
    const modal = h('div', {id: MODAL_ID}, [
      h('div', {className: 'panel', role: 'dialog', 'aria-modal': 'true'}, [
        h('h2', {text: t('删除选中的会话？', '刪除選中的會話？', 'Delete selected chats?')}),
        h('p', {text: t(
          `将通过官方删除确认逐条移除 ${targets.length} 个已加载会话，不可恢复。`,
          `將透過官方刪除確認逐條移除 ${targets.length} 個已載入會話，不可恢復。`,
          `${targets.length} loaded chats will be removed one by one with Gemini's own confirmation. This cannot be undone.`,
        )}),
        list,
        h('div', {className: 'actions'}, [cancel, danger]),
      ]),
    ]);
    cancel.addEventListener('click', closeModal);
    danger.addEventListener('click', () => {
      if (!modal.isConnected || disposed || busy || !selecting) return;
      closeModal();
      void runDelete(targets);
    });
    modal.addEventListener('click', event => { if (event.target === modal) closeModal(); });
    document.documentElement.appendChild(modal);
  }

  async function deleteOne({id, title}) {
    const matches = items().filter(el => idOf(el) === id);
    const row = matches[0];
    if (matches.length !== 1 || !selected.has(id) || titleOf(row) !== title) throw new Error('changed-row');
    const checkTarget = () => {
      if (disposed || abort || !row.isConnected || idOf(row) !== id) throw new Error('aborted');
    };
    // Do not adopt a menu or confirmation left open by another action.
    if (visibleMenu() || deleteDialog()) throw new Error('existing-overlay');
    const trigger = actionTrigger(row);
    if (!trigger || trigger.matches(':disabled, [aria-disabled="true"]')) throw new Error('missing-menu');
    trigger.click();
    const menu = await waitFor(visibleMenu);
    const controlled = trigger.getAttribute('aria-controls');
    if (controlled && menu.id && controlled !== menu.id && !menu.closest(`#${CSS.escape(controlled)}`)) {
      throw new Error('unrelated-menu');
    }
    const item = menuDeleteButton(menu);
    checkTarget();
    if (!item || deleteDialog() || !visible(item) || item.matches(':disabled, [aria-disabled="true"]')) throw new Error('unexpected-menu');
    item.click();
    const dialog = await waitFor(deleteDialog);
    checkTarget();
    const confirm = labeledButton(dialog, CONFIRM_RE);
    if (!confirm || !labeledButton(dialog, CANCEL_RE)) throw new Error('missing-confirm');
    confirm.click();
    await waitFor(() => !visible(dialog));
    await waitFor(() => listRoot() && !items().some(el => idOf(el) === id));
    selected.delete(id);
  }

  async function runDelete(queue) {
    busy = true;
    abort = false;
    sync();
    let done = 0;
    try {
      for (const target of queue) {
        if (abort || disposed) break;
        await deleteOne(target);
        done++;
        await delay(280);
      }
    } catch (err) {
      geminiUserscript.warn?.('batch delete stopped:', err?.message || err);
    } finally {
      busy = false;
      sync();
      geminiUserscript.log?.(`batch delete finished ${done}/${queue.length}`);
    }
  }

  function onMutate(records) {
    if (disposed || syncTimer !== null) return;
    const root = listRoot();
    const bar = document.getElementById(BAR_ID);
    if (!root && !bar && !selecting) return;
    if (root && bar?.nextElementSibling === root &&
        (!selecting || !records.some(rec => root.contains(rec.target)))) return;
    syncTimer = setTimeout(() => { syncTimer = null; sync(); }, 80);
  }

  function onCaptureClick(event) {
    if (!selecting || disposed) return;
    if (busy) {
      // Hand control back if the user opens a different menu mid-batch.
      if (event.isTrusted && !ours(event.target)) abort = true;
      return;
    }
    if (ours(event.target) || event.target.closest?.('.cdk-overlay-container, [role="menu"], gem-menu')) return;
    const path = event.composedPath();
    const row = items().find(item => path.includes(item));
    if (!row) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
    toggleRow(row, event.shiftKey);
  }

  observer.observe(document.documentElement, {childList: true, subtree: true});
  document.addEventListener('click', onCaptureClick, true);
  function onKeyDown(event) {
    if (event.key !== 'Escape' || !selecting || busy) return;
    if (document.getElementById(MODAL_ID)) closeModal();
    else setSelecting(false);
  }
  document.addEventListener('keydown', onKeyDown, true);
  sync();
  return () => {
    disposed = true;
    abort = true;
    selecting = false;
    observer.disconnect();
    document.removeEventListener('click', onCaptureClick, true);
    document.removeEventListener('keydown', onKeyDown, true);
    clearTimeout(syncTimer);
    document.documentElement.classList.remove(SELECTING);
    document.getElementById(STYLE_ID)?.remove();
    document.getElementById(BAR_ID)?.remove();
    closeModal();
    decorated.forEach(clearRow);
  };
})();
