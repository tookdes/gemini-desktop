'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {BaseWindow, WebContentsView, session} = require('electron');

// No preload, real partition, OS input, or remote requests. Chromium dispatches
// trusted clicks only into this isolated renderer, never to the user's desktop.
module.exports = async function(until) {
  const ses = session.fromPartition('continue-task-fixture');
  const url = 'https://gemini.google.com/u/1/app/abc';
  const html = `<!doctype html><meta charset="utf-8"><title>Demo</title>
    <style>infinite-scroller,input-container,.ql-editor{display:block;min-height:30px}gem-menu{display:block;width:260px}</style>
    <top-bar-actions><gem-menu role="menu"><button id="gdu-export-menu-item">Export</button></gem-menu></top-bar-actions>
    <side-nav-action-button><a href="/u/1/app">New chat</a></side-nav-action-button>
    <infinite-scroller data-test-id="chat-history-container"><div class="conversation-container">
      <user-query><div class="query-text-line">Second question</div></user-query>
      <model-response><message-content><div class="markdown"><strong>Important</strong><pre>sample()</pre></div></message-content></model-response>
    </div></infinite-scroller>
    <input-container><rich-textarea><div class="ql-editor" contenteditable="true"><p><br></p></div></rich-textarea>
      <input type="file" accept=".md,.txt" hidden><button class="send-button" disabled>Send</button>
    </input-container>`;
  ses.protocol.handle('https', () => new Response(html, {headers: {'Content-Type': 'text/html; charset=utf-8'}}));
  ses.webRequest.onBeforeRequest((req, done) => done({cancel: req.url !== url}));
  const view = new WebContentsView({webPreferences: {session: ses, backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false}});
  // Give Chromium a native surface for hit testing, never a visible window.
  const host = new BaseWindow({show: false, focusable: false, width: 940, height: 700, skipTaskbar: true});
  host.contentView.addChildView(view);
  view.setBounds({x: 0, y: 0, width: 900, height: 620});
  const wc = view.webContents;
  const js = code => wc.executeJavaScript(code);
  const click = async selector => {
    // Layout precedes compositor hit-test data on the first frame.
    wc.focus();
    await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
    const point = await until(() => js(`(() => {
      const r = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect();
      return r?.width && {x:r.left+r.width/2, y:r.top+r.height/2};
    })()`));
    for (const type of ['mousePressed', 'mouseReleased']) {
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', {...point, type, button: 'left', clickCount: 1});
    }
  };
  try {
    await wc.loadURL(url);
    wc.debugger.attach();
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {enabled: true});
    const source = fs.readFileSync(path.join(__dirname, 'resources/app/userscripts/continue-in-new-task.js'), 'utf8');
    await js(`(() => {
      const $ = s => document.querySelector(s);
      const counts = window.counts = {sends:0, opens:0, modes:0, uploads:0, folders:0};
      window.geTaskHandoffEpoch = () => 'fixture';
      window.geminiNative = {
        async listConnectedFolders(id) {
          if (id !== '' && id !== 'c_abc') throw Error();
          return {mounted:[{path:'D:/fixture'},{path:'E:/other'}],attached:id ? ['d:/FIXTURE','F:/other'] : []};
        },
        async setConnectedFolderAttached(id, folder, on) {
          if (id !== '' || location.pathname !== '/u/1/app' || folder !== 'D:/fixture' || !on || !counts.uploads) throw Error();
          counts.folders++; return {ok:true};
        }
      };
      $('.send-button').onclick = () => counts.sends++;
      document.addEventListener('keydown', e => { if (e.key === 'Enter') counts.sends++; });
      $('infinite-scroller').addEventListener('scroll', () => {
        $('infinite-scroller').insertAdjacentHTML('afterbegin', '<div class="conversation-container"><user-query>First question</user-query><model-response><message-content>Answer</message-content></model-response></div>');
      }, {once:true});
      $('a').onclick = e => {
        e.preventDefault(); counts.opens++;
        history.pushState({}, '', '/u/1/app');
        $('infinite-scroller').remove();
        $('input-container').insertAdjacentHTML('beforeend','<chat-spark-toggle><gem-segmented-button data-value="40"><button type="button">Tasks</button></gem-segmented-button></chat-spark-toggle>');
        $('chat-spark-toggle button').onclick = e => { counts.modes++; e.target.setAttribute('aria-pressed','true'); };
      };
      $('input').onchange = async e => {
        counts.uploads++;
        const file = e.target.files[0];
        const md = await file.text();
        window.validHistory = file.type === 'text/markdown' && file.name.endsWith('.md') && md.includes('First question') &&
          md.indexOf('First question') < md.indexOf('Second question') && md.includes('**Important**') && md.includes('sample()') && !md.includes('fixture');
        const preview = document.createElement('file-preview');
        preview.textContent = file.name;
        $('input-container').append(preview);
        $('.send-button').disabled = false;
      };
      window.stopTask = (function(geminiUserscript){${source}\n})({surface:'main',t:dict=>dict.zh_CN});
    })()`);
    const menu = '#gdu-continue-task-menu-item';
    assert.equal(await js(`document.querySelector('${menu}').nextElementSibling.id`), 'gdu-export-menu-item');
    await js(`document.querySelector('${menu}').click();true`);
    assert.equal(await js(`!!document.querySelector('#gdu-continue-task-toast')`), false);
    await click(menu);
    const confirm = '#gdu-continue-task-confirm button:last-child';
    await until(() => js(`!!document.querySelector('${confirm}')`));
    assert.equal(await js(`document.querySelector('${confirm}').click(); counts.opens`), 0);
    await click(confirm);
    await until(() => js(`document.querySelector('.ql-editor').textContent.length > 0`));
    assert.equal(await js('window.validHistory'), true);
    const result = await js('counts');
    assert.deepEqual(result, {sends:0, opens:1, modes:1, uploads:1, folders:1});
    assert.equal(await js(`stopTask(); !document.querySelector('${menu}') && !sessionStorage.length && !localStorage.length`), true);
    return result;
  } finally {
    if (wc.debugger.isAttached()) wc.debugger.detach();
    if (!wc.isDestroyed()) wc.close();
    if (!host.isDestroyed()) host.destroy();
    ses.protocol.unhandle('https');
  }
};
