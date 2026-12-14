// SPDX-License-Identifier: MIT
// Optional real-layout regression: node --test gemini-desktop-bin/chat-scroll.chromium.test.cjs
// Requires Playwright + its Chromium or GEMINI_TEST_CHROMIUM. No Gemini/network access.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createUserscriptsManager} = require('./linux-userscripts.cjs');
let chromium;
try { ({chromium} = require('playwright')); } catch (err) {
  if (err.code !== 'MODULE_NOT_FOUND') throw err;
}
const executablePath = process.env.GEMINI_TEST_CHROMIUM || chromium?.executablePath();
const skip = !chromium || !fs.existsSync(executablePath) ? 'Playwright + Chromium unavailable' : false;

test('real SPA layout: late mount, follow growth, yield and cleanly unload both scripts', {skip}, async t => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-chat-scroll-'));
  t.after(() => fs.rmSync(configDir, {recursive: true, force: true}));
  const browser = await chromium.launch({executablePath});
  t.after(() => browser.close());
  const page = await browser.newPage({offline: true});
  await page.route('**/*', route => route.fulfill({contentType: 'text/html', body: `
    <!doctype html><aside tabindex="0">History</aside>
    <main style="height:200px;overflow-y:auto">
      <div class="conversation-container"><div style="height:1200px">A</div></div>
    </main>`}));
  await page.goto('https://fixture.invalid/app/A');
  await page.evaluate(() => {
    window.box = document.querySelector('main');
    window.originalPush = history.pushState;
    window.originalReplace = history.replaceState;
    window.mount = text => {
      box.innerHTML = '<div class="conversation-container"><div style="height:2500px"></div></div>';
      box.firstElementChild.firstElementChild.textContent = text;
    };
  });
  const manager = createUserscriptsManager({configDir, electron: {app: {}}});
  const both = ['auto-scroll-bottom.js', 'perf-long-chat.js'];
  manager.attachWebContents({
    getURL: () => 'https://gemini.google.com/app/A',
    executeJavaScript: script => page.evaluate(script),
  });
  const reload = async enabledBuiltins => {
    manager.saveConfig({enabledBuiltins});
    await manager.reloadAll();
  };
  const atBottom = () => page.waitForFunction(() =>
    box.scrollHeight > box.clientHeight && box.scrollTop === box.scrollHeight - box.clientHeight,
    null, {timeout: 2500});
  await reload([...both, 'export-chat.js']);
  await page.evaluate(() => { box.scrollTop = 340; });
  await reload(both);
  await page.waitForTimeout(850);
  assert.equal(await page.evaluate(() => box.scrollTop), 340);

  await page.evaluate(() => { box.firstElementChild.firstElementChild.textContent = 'A just finished'; });
  await page.waitForTimeout(100);
  await page.evaluate(() => history.pushState({}, '', '/app/B'));
  await page.waitForTimeout(1100);
  assert.equal(await page.evaluate(() => box.scrollTop), 340);
  await page.evaluate(() => { box.firstElementChild.innerHTML = '<model-response></model-response>'; });
  await page.locator('aside').focus();
  await page.keyboard.press('ArrowUp');
  await page.waitForTimeout(820);
  await page.evaluate(() => { box.firstElementChild.innerHTML = '<div style="height:500px">B</div>'; });
  await atBottom();
  await page.waitForTimeout(820);
  await page.evaluate(() => { box.firstElementChild.firstElementChild.style.height = '3000px'; });
  await atBottom();

  await page.evaluate(() => {
    box.dispatchEvent(new WheelEvent('wheel', {bubbles: true, deltaY: -60}));
    box.scrollTop = 250;
    history.replaceState({}, '', '?hl=en');
  });
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => box.scrollTop), 250);
  await page.evaluate(() => { mount('C'); box.scrollTop = 0; });
  await page.waitForTimeout(100);
  await page.evaluate(() => history.pushState({}, '', '/app/C'));
  await atBottom();

  // The next chat can already be in the DOM while C's follow window is active.
  await page.evaluate(() => {
    mount('D');
    box.firstElementChild.innerHTML = '<user-query style="display:block;height:2200px">D</user-query><model-response></model-response>';
  });
  await page.waitForTimeout(140);
  await page.evaluate(() => {
    history.pushState({}, '', '/app/D');
    box.querySelector('user-query').style.height = '3600px';
  });
  await atBottom();
  await page.evaluate(() => {
    box.dispatchEvent(new WheelEvent('wheel', {bubbles: true, deltaY: -60}));
    box.scrollTop = 340;
    box.querySelector('user-query').textContent = 'E';
    history.pushState({}, '', '/app/E');
    box.querySelector('model-response').textContent = 'E answer';
  });
  await atBottom();

  await reload(both);
  await reload([]);
  await page.evaluate(() => {
    history.pushState({}, '', '/app/F');
    mount('F');
    box.scrollTop = 350;
  });
  await page.waitForTimeout(800);
  assert.deepEqual(await page.evaluate(() => [box.scrollTop, history.pushState === originalPush,
    history.replaceState === originalReplace, document.adoptedStyleSheets.length]), [350, true, true, 0]);
});
