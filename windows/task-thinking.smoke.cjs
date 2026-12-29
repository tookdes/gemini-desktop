// Exercise both packaged preloads against an in-memory HTTPS fixture, never a real account.
'use strict';
const assert = require('node:assert/strict');
const {WebContentsView, session} = require('electron');
const path = require('node:path');

module.exports = async function checkThinking(js, until) {
  const id = 'builtin:task-thinking-level.js';
  const checkbox = `[...document.querySelectorAll('#pane-userscripts .userscript-entry')]
    .find(row => row.querySelector('.userscript-file-meta')?.textContent.startsWith('task-thinking-level.js'))
    ?.querySelector('input[role=switch]')`;
  const toggle = async enabled => {
    assert.equal(await js(`${checkbox}?.checked`), !enabled);
    await js(`${checkbox}.click()`);
    await until(() => js(`(() => { const box = ${checkbox}; return box && !box.disabled && box.checked === ${enabled}; })()`));
    const state = await js('window.settingsApi.getUserscripts()');
    assert.equal(state.scripts.find(item => item.id === id)?.enabled, enabled);
  };
  const fixture = session.fromPartition('thinking-fixture');
  const origin = 'https://gemini.google.com';
  const rpc = '/_/BardChatUi/data/batchexecute?rpcids=otAQ7b';
  const routes = new Map([['/u/1/app', 'preload.js'], ['/mini', 'minichat/minichat_preload.js']]);
  const payload = Array(25).fill(null);
  payload[24] = ['policy', [
    [[null, 1], [[1, 'Low'], [4, 'Medium'], [2, 'High']], null, [1]],
    [[null, 1], [[1, 'Low']], 1, [2]],
  ]];
  const body = JSON.stringify([['wrb.fr', 'otAQ7b', JSON.stringify(payload)]]);
  const html = `<!DOCTYPE html><script>
    window.startedEarly = !!window.__geminiUserscripts?.loaded['${id}'];
    window.firstCatalog = fetch('${rpc}').then(r => r.json()).then(frames => JSON.parse(frames[0][2])[24][1][1][1].length);
  </script>`;
  fixture.protocol.handle('https', req => {
    if (req.url === origin + rpc) return new Response(body, {headers: {'content-type': 'application/json'}});
    if (routes.has(new URL(req.url).pathname)) return new Response(html, {headers: {'content-type': 'text/html; charset=utf-8'}});
    return new Response('', {status: 404});
  });
  const allowed = new Set([...routes.keys(), rpc].map(p => origin + p));
  fixture.webRequest.onBeforeRequest((req, done) => done({cancel: !allowed.has(req.url)}));
  const counts = [];
  try {
    for (const [route, file] of routes) {
      const preload = path.join(__dirname, 'resources/app/src', file);
      // Match the app's chat view, not an auxiliary OAuth popup.
      const view = new WebContentsView({webPreferences: {
        session: fixture, preload, contextIsolation: true, sandbox: true, nodeIntegration: false,
      }});
      try {
        for (const [index, enabled] of [false, true, false].entries()) {
          if (index) await toggle(enabled);
          await view.webContents.loadURL(origin + route);
          const [early, levels] = await view.webContents.executeJavaScript('Promise.all([window.startedEarly, window.firstCatalog])');
          assert.equal(early, enabled, `early injection on ${route}`);
          const epoch = await view.webContents.executeJavaScript(`typeof window.geTaskHandoffEpoch === 'function' ? window.geTaskHandoffEpoch() : 'absent'`);
          assert.equal(epoch, route === '/mini' ? 'absent' : null, 'no authorization for auxiliary views');
          assert.equal(levels, enabled ? 3 : 1, `first catalog on ${route}`);
          counts.push(levels);
        }
      } finally {
        if (!view.webContents.isDestroyed()) view.webContents.close();
      }
    }
  } finally {
    fixture.webRequest.onBeforeRequest((_req, done) => done({cancel: true}));
    fixture.protocol.unhandle('https');
  }
  return counts;
};
