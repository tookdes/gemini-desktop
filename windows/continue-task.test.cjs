'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../userscripts/continue-in-new-task.js'), 'utf8');
const origin = 'https://gemini.google.com';

// Exercise the installed functions without a browser, preload or network.
function fixture(surface = 'main') {
  const location = new URL(`${origin}/u/1/app/abc`);
  const window = new EventTarget();
  window.top = window;
  const document = {addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, adoptedStyleSheets: []};
  class Transfer {
    files = [];
    items = {add: file => this.files.push(file)};
  }
  const run = new Function('window', 'document', 'location', 'geminiUserscript', 'DataTransfer', 'KeyboardEvent', source.replace('// Inject stylesheet', `
    return {parseRoute, pathKey, eligibleFolders, formatHandoffMarkdown, nodeToMarkdown,
      loadFullConversationHistory, composer, taskButton, handleContinueInNewTask,
      override(mocks) {
        ({composer, findChatHistoryScroller, showToast, ask, extractMessages, extractTitle,
          newChatLink, taskButton, loadFullConversationHistory} = mocks);
      }};
    // Inject stylesheet`));
  return {api: run(window, document, location, {surface, t: dict => dict.en}, Transfer, Event), location, document, window};
}

test('handoff epoch follows the primary signed-in Tasks renderer and connection, not an account identifier', t => {
  const {EventEmitter} = require('node:events');
  const vm = require('node:vm');
  const app = new EventEmitter(), ipcMain = new EventEmitter(), powerMonitor = new EventEmitter();
  app.getPath = () => '.';
  const electron = {app, ipcMain, powerMonitor, nativeImage: {createFromPath: () => ({resize() {}})},
    Menu: {buildFromTemplate() {}}, Tray: class extends EventEmitter {setToolTip() {} setContextMenu() {} destroy() {}}};
  const manager = {isSafeMode: () => false, getConfig: () => ({enabledBuiltins: []}), uninstall() {}};
  const context = vm.createContext({module: {exports: {}}, __dirname, console, process: {argv: []}, setTimeout, clearTimeout, scripts: manager,
    require(name) {
      if (name === 'electron') return electron;
      if (name === './computer-use.cjs') return {create: () => ({pause() {}, restore() {}}), preferences() {}};
      return require(name);
    }});
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'windows.cjs'), 'utf8'), context);
  const win = context.module.exports;
  const frame = {url: `${origin}/u/1/app/abc`};
  const wc = {mainFrame: frame, getURL: () => frame.url, isDestroyed: () => false};
  const state = {native: true, mode: 9, enabled: true, connected: true, authorized: true};
  let account = 'mock-user';
  win.ready({account: () => account, mainWindow: () => null, chat: () => wc, status: () => state});
  t.after(() => {app.emit('before-quit'); app.emit('will-quit'); vm.runInContext('clearTimeout(exitWatchdog)', context);});
  const read = (sender = wc, senderFrame = frame) => {
    const event = {sender, senderFrame};
    ipcMain.emit('enhanced:task-handoff-epoch', event);
    return event.returnValue;
  };
  const authorize = () => {
    vm.runInContext('manager=scripts;setGranted(host.account())', context);
    win.notify('registered', account);
  };
  assert.equal(read(), null);
  authorize();
  vm.runInContext('spawnedChildren.add({})', context);
  assert.equal(read(), null); // disabled by default
  manager.getConfig = () => ({enabledBuiltins: ['continue-in-new-task.js']});
  assert.equal(read({...wc}), null);
  assert.equal(read(wc, {...frame}), null);
  const initial = read();
  assert.match(initial, /^[0-9a-f-]{36}$/);
  win.notify('registered', account);
  frame.url = `${origin}/u/1/app`;
  assert.equal(read(), initial); // successful heartbeat and SPA navigation
  for (const url of [`${origin}/mini`, `${origin}/share/abc`, `${origin}/app?authuser=3`, 'https://other.invalid/app']) {
    frame.url = url;
    assert.equal(read(), null);
  }
  frame.url = `${origin}/app`;
  manager.isSafeMode = () => true;
  assert.equal(read(), null);
  manager.isSafeMode = () => false;
  account = 'second'; authorize();
  account = 'mock-user'; authorize();
  const again = read();
  assert.ok(again && again !== initial);
  win.notify('waiting'); win.notify('registered', account);
  const renewed = read();
  assert.ok(renewed && renewed !== again);
  powerMonitor.emit('lock-screen'); powerMonitor.emit('unlock-screen');
  assert.notEqual(read(), renewed);
  state.connected = false;
  assert.equal(read(), null);
});

test('main only; strict origins, account prefixes, empty draft and conversation ids', () => {
  assert.equal(fixture('minichat').api, undefined);
  const {parseRoute} = fixture().api;
  assert.deepEqual(parseRoute(`${origin}/u/21/app/c_abc`), {home: '/u/21/app', cid: 'c_abc'});
  assert.deepEqual(parseRoute(`${origin}/app/abc`), {home: '/app', cid: 'c_abc'});
  assert.deepEqual(parseRoute(`${origin}/u/1/app/`), {home: '/u/1/app', cid: ''});
  for (const url of ['http://gemini.google.com/app/a', `${origin}.example/app/a`, `${origin}:404/app/a`,
    `${origin}/app/xyz`, `${origin}/app/c_`, `${origin}/app/1234567890abcdef1`,
    `${origin}/user/0/app`, `${origin}/u/1/app/x/other`, `${origin}/app/x?authuser=1`, `${origin}/app/x#abc`,
    `${origin}/app/a%2fb`, `${origin}/u/x/app`, `${origin}/mini`, 'https://other@gemini.google.com/app/a']) {
    assert.equal(parseRoute(url), null);
  }
});

test('only exact, unique, still-mounted Windows paths; no basename matching', () => {
  const {pathKey, eligibleFolders} = fixture().api;
  for (const invalid of [null, {}, 'C:relative', 'C:/', 'C:/a/../b', 'C:/a./b', 'C:/x:y',
    '../test', '/home/me', '//?/C:/project', '//./device', '//server', 'C:/a//b', 'C:/x\ny']) assert.equal(pathKey(invalid), null);
  const mounted = ['D:/same', 'C:/old', 'C:/OLD/', 'C:/work', '//host/share/proj'].map(path => ({path}));
  assert.deepEqual(eligibleFolders({mounted, attached: ['E:/same', 'C:/old', 'c:\\WORK\\', 'c:/work', '\\\\HOST\\share\\proj', 'same']}),
    ['C:/work']);
  assert.throws(() => eligibleFolders({mounted, attached: [], sandboxAvailable: false}));
  assert.throws(() => eligibleFolders({mounted}));
});

test('Markdown preserves roles, attachments and nested fences, not folder metadata', () => {
  const {formatHandoffMarkdown, nodeToMarkdown} = fixture().api;
  const block = nodeToMarkdown({nodeType: 1, tagName: 'pre', textContent: '```js\ncode\n```'});
  assert.match(block, /````\n```js\ncode\n```\n````/);
  const markdown = formatHandoffMarkdown({title: 'demo', turnCount: 1, exportedAt: 'now', messages: [
    {role: 'user', markdown: 'question', attachments: ['test.txt']}, {role: 'model', markdown: block},
  ]}, ['C:/private']);
  assert.match(markdown, /## User\n\n> Attachments: test.txt\n\nquestion\n\n## Gemini/);
  assert.doesNotMatch(markdown, /private/);
  assert.doesNotMatch(source, /sessionStorage|localStorage|clipboard|console\.|geminiUserscript\.(log|warn)|location\.assign/i);
});

test('lazy history pagination restores scroll position and rejects a page cap', async () => {
  const {loadFullConversationHistory} = fixture().api;
  const nodes = [{tagName:'user-query'}];
  const scroller = {scrollHeight: 100, scrollTop: 30, querySelectorAll: selector => selector.startsWith('user-query') ? nodes : [],
    dispatchEvent() { if (nodes.length < 3) { nodes.unshift({tagName:'user-query'}); this.scrollHeight += 20; } }};
  const options = {debounceWaitMs: 0, pageTimeoutMs: 0, retryTimeoutMs: 0, settleMs: 0};
  assert.deepEqual(await loadFullConversationHistory(scroller, {...options, maxPages: 1}), {pagesLoaded: 1, cancelled: false, timedOut: true});
  assert.deepEqual(await loadFullConversationHistory(scroller, options), {pagesLoaded: 1, cancelled: false, timedOut: false});
  assert.equal(scroller.scrollTop, 70);
});

test('refuse active replies, drafts, attachment previews and form task buttons', () => {
  const {api, document} = fixture();
  const visible = {checkVisibility: () => true, getClientRects: () => [1], matches: () => false};
  const editor = {...visible, textContent: ' ', closest: sel => sel === 'input-container' ? root : null, querySelector: () => null};
  const root = {querySelectorAll: () => [{}], querySelector: () => null};
  document.querySelectorAll = sel => sel.includes('rich-textarea') ? [editor] : [];
  assert.throws(() => api.composer());
  editor.textContent = '';
  assert.throws(() => api.composer());
  root.querySelectorAll = () => [];
  assert.equal(api.composer().editor, editor);
  document.querySelector = () => ({});
  assert.throws(() => api.composer());
  const button = {...visible, textContent: 'Tasks', form: {}, closest: () => null};
  document.querySelectorAll = () => [{querySelectorAll: () => [{querySelectorAll: () => [button]}]}];
  assert.throws(() => api.taskButton());
});

test('missing, stale or changed authorization and wrong routes stop before the next side effect', async () => {
  for (const scenario of ['missing', 'empty', 'during-history', 'during-list', 'during-confirm', 'wrong-account', 'wrong-chat', 'pagehide', 'draft-epoch']) {
    const {api, window, location} = fixture();
    let epoch = scenario === 'empty' ? '' : 'a';
    if (scenario !== 'missing') window.geTaskHandoffEpoch = () => epoch;
    let opened = 0, toggled = 0, failed = 0, lists = 0;
    const scroller = {scrollHeight: 20, isConnected: true, querySelectorAll: sel => sel.startsWith('user-query') ? [{tagName:'user-query'}] : []};
    const editor = {};
    window.geminiNative = {async listConnectedFolders() {
      lists++;
      if (scenario === 'during-list' || (scenario === 'draft-epoch' && lists === 2)) epoch = null;
      return {mounted: [], attached: []};
    }};
    api.override({composer: () => ({editor}), findChatHistoryScroller: () => scroller,
      showToast: text => { if (text.includes('Could not finish')) failed++; },
      loadFullConversationHistory: async () => { if (scenario === 'during-history') epoch = 'b'; return {}; },
      ask: async () => { if (scenario === 'during-confirm') epoch = 'b'; return true; },
      extractMessages: () => [{role:'user', markdown:'test'}], extractTitle: () => 'test',
      newChatLink: () => ({addEventListener(){}, click() {
        opened++;
        location.pathname = scenario === 'wrong-account' ? '/u/2/app' : scenario === 'wrong-chat' ? '/u/1/app/xyz' : '/u/1/app';
        if (scenario === 'pagehide') window.dispatchEvent(new Event('pagehide'));
      }}), taskButton: () => ({selected: true, btn: {click(){toggled++;}}})});
    await api.handleContinueInNewTask(new EventTarget());
    assert.equal(failed, 1, scenario);
    assert.equal(toggled, 0, scenario);
    assert.equal(opened, ['wrong-account', 'wrong-chat', 'pagehide', 'draft-epoch'].includes(scenario) ? 1 : 0, scenario);
    assert.equal(lists, ['missing','empty','during-history'].includes(scenario) ? 0 : scenario === 'draft-epoch' ? 2 : 1, scenario);
  }
});

test('bind folder grants and prefill to the same verified draft, upload and epoch', async () => {
  for (const scenario of ['success', 'revoked', 'other-folder', 'new-draft', 'changed-after-upload', 'changed-after-grant']) {
    const {api, window, document, location} = fixture();
    let epoch = 'epoch';
    window.geTaskHandoffEpoch = () => epoch;
    const calls = [];
    const scroller = {scrollHeight: 20, isConnected: true, querySelectorAll: sel => sel.startsWith('user-query') ? [{tagName:'user-query'}] : []};
    const editor = {isConnected:true, textContent:'', focus() {document.activeElement = editor;}};
    document.getSelection = () => ({collapse() {}});
    document.execCommand = (cmd, _, prompt) => { calls.push(cmd); editor.textContent = prompt; return true; };
    const input = {accept:'.md', dispatchEvent() {
      calls.push('upload');
      if (scenario === 'changed-after-upload') epoch = 'new';
      if (scenario === 'new-draft') editor.textContent = 'mine';
    }};
    window.geminiNative = {
      async listConnectedFolders(cid) {
        const mounted = [{path:'C:/chosen'}];
        if (cid) return {mounted, attached: scenario === 'revoked' && calls.length ? [] : ['c:/CHOSEN']};
        return {mounted, attached: scenario === 'other-folder' ? ['E:/other'] : []};
      },
      async setConnectedFolderAttached(...args) {
        calls.push(args);
        if (scenario === 'changed-after-grant') epoch = null;
        return {ok:true};
      },
    };
    api.override({composer(file) {
      if (editor.textContent || (file && file !== input.files[0])) throw Error();
      return {editor, root:{querySelectorAll: () => [input]}};
    }, findChatHistoryScroller: () => scroller, showToast() {}, loadFullConversationHistory: async () => ({}),
    ask: async () => true, extractMessages: () => [{role:'user', markdown:'test'}], extractTitle: () => 'test',
    newChatLink: () => ({addEventListener(){}, click() {location.pathname = '/u/1/app';}}), taskButton: () => ({selected:true})});
    await api.handleContinueInNewTask(new EventTarget());
    const expected = scenario === 'other-folder' ? [] : ['upload'];
    if (['success', 'changed-after-grant'].includes(scenario)) expected.push(['', 'C:/chosen', true]);
    if (['success', 'revoked'].includes(scenario)) expected.push('insertText');
    assert.deepEqual(calls, expected, scenario);
    if (scenario === 'new-draft') assert.equal(editor.textContent, 'mine');
  }
});
