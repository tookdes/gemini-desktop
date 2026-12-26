// Offline Chromium regression test. Run with smoke.py, not a real Gemini account.
'use strict';
const {BrowserWindow} = require('electron');
const fs = require('node:fs');
const path = require('node:path');

async function exercise(source) {
  const route = {pathname: '/app'};
  const load = new Function('geminiUserscript', 'location', source);
  let reset, shown, cleanup, clicks, submits = 0, sends = 0, cases = 0;
  window.geminiNative = {
    onResetMiniChat(fn) { reset = fn; return () => { reset = null; }; },
    onMiniChatShown(fn) { shown = fn; return () => { shown = null; }; },
  };
  document.addEventListener('submit', e => { e.preventDefault(); submits++; }, true);
  document.addEventListener('click', e => {
    if (e.target.id === 'tasks') clicks++;
    if (e.target.id === 'send') sends++;
  }, true);
  const wait = (ms = 190) => new Promise(resolve => setTimeout(resolve, ms));
  const toggle = `<chat-spark-toggle><gem-segmented-button data-value="0"><button id="chat" type="button">Chat</button></gem-segmented-button>
    <gem-segmented-button data-value="40"><button id="tasks" aria-pressed="false">Tasks</button></gem-segmented-button></chat-spark-toggle>`;
  const composer = '<input-container><rich-textarea><div class="ql-editor" contenteditable="true"><p><br></p></div></rich-textarea></input-container>';
  function start(url = '/app', html = composer + toggle) {
    cleanup?.();
    clicks = 0;
    route.pathname = url;
    document.body.innerHTML = html + '<button id="send" type="button">Send</button>';
    cleanup = load({surface: url.includes('/mini') ? 'minichat' : 'main'}, route);
  }
  async function expect(name, count, ms) {
    await wait(ms);
    if (clicks !== count || sends || submits) throw Error(`${name}: ${JSON.stringify({clicks, count, sends, submits})}`);
    cases++;
  }
  start();
  await expect('only once even if selection stays stale', 1, 2200);
  document.querySelector('#chat').click();
  document.querySelector('chat-spark-toggle').outerHTML = toggle;
  await expect('manual Chat survives remount', 1);
  start('/app/old');
  await expect('history', 0);
  document.body.insertAdjacentHTML('beforeend', '<model-response></model-response>');
  route.pathname = '/u/2/app';
  window.dispatchEvent(new PopStateEvent('popstate'));
  await expect('outgoing response still mounted', 0);
  document.querySelector('model-response').remove();
  await expect('new chat via navigation', 1);
  start('/mini', '<textarea></textarea>' + toggle);
  await expect('mini', 1);
  document.querySelector('#chat').click();
  shown();
  await expect('mini show respects manual choice', 1);
  reset();
  await expect('mini reset', 2);
  reset();
  cleanup();
  if (reset || shown) throw Error('Mini Chat listeners leaked');
  await expect('cleanup cancels queued work', 2);
  start('/app', composer);
  await expect('wait for toggle', 0);
  document.body.insertAdjacentHTML('beforeend', toggle);
  await expect('late toggle', 1);
  start();
  document.querySelector('#chat').click();
  await expect('manual choice before timer', 0);
  start();
  document.querySelector('.ql-editor').dispatchEvent(new Event('compositionstart', {bubbles:true}));
  await expect('IME', 0);
  for (const [name, html] of [
    ['implicit submit', composer + `<form>${toggle}</form>`],
    ['explicit submit', composer + `<form>${toggle.replace('id="tasks"', 'id="tasks" type="submit"')}</form>`],
    ['external form', composer + '<form id="f"></form>' + toggle.replace('id="tasks"', 'id="tasks" form="f"')],
    ['type button inside form', composer + `<form>${toggle.replace('id="tasks"', 'id="tasks" type="button"')}</form>`],
    ['textarea draft', '<textarea>draft</textarea>' + toggle],
    ['hidden composer draft', composer + toggle + '<input-container><textarea hidden>draft</textarea></input-container>'],
    ['rich draft', composer.replace('<br>', 'draft') + toggle],
    ['attachment', composer.replace('</input-container>', '<file-preview></file-preview></input-container>') + toggle],
    ['active response', composer + toggle + '<model-response></model-response>'],
    ['stop button', composer + toggle + '<button class="stop-button">Stop</button>'],
    ['send enabled', composer + toggle + '<button class="send-button">Send</button>'],
    ['unrecognized label', composer + toggle.replace('Tasks', 'Send')],
    ['multiple targets', composer + toggle + toggle],
    ['missing composer', toggle],
    ['disabled', composer + toggle.replace('id="tasks"', 'id="tasks" disabled')],
    ['already selected', composer + toggle.replace('aria-pressed="false"', 'aria-pressed="true"')],
  ]) {
    start('/app', html);
    await expect(name, 0);
  }
  cleanup();
  return {cases, sends, submits};
}

module.exports = async function probe() {
  const source = fs.readFileSync(path.join(__dirname, 'resources/app/userscripts/default-tasks-mode.js'), 'utf8');
  const win = new BrowserWindow({show:false, webPreferences:{sandbox:true, contextIsolation:true, backgroundThrottling:false}});
  try {
    await win.loadURL('data:text/html,<html><body></body></html>');
    return await win.webContents.executeJavaScript(`(${exercise})(${JSON.stringify(source)})`);
  } finally {
    win.destroy();
  }
};
