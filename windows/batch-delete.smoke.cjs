'use strict';
const {BrowserWindow} = require('electron');
const fs = require('node:fs');
const path = require('node:path');

async function exercise(source) {
  const load = new Function('geminiUserscript', source);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  let cases = 0, nativeDeletes = 0, sends = 0, navigationClicks = 0;
  document.addEventListener('click', e => { if (e.target.id === 'send') sends++; }, true);

  function row(id, title, deletable = true) {
    return `<div class="conversation" data-test-id="conversation">
      <a href="/app/${id}"><span class="conversation-title">${title}</span></a>
      ${deletable ? `<conversation-actions-icon><button type="button" class="open-menu" data-id="${id}"></button></conversation-actions-icon>` : ''}
    </div>`;
  }

  document.body.innerHTML = `<bard-sidenav><conversations-list>
    ${row('a', 'Chat A')}${row('b', 'Chat B')}${row('c', 'Chat C')}${row('d', 'Pinned', false)}
  </conversations-list></bard-sidenav>
  <button id="send" type="button">Send</button>`;

  const root = document.querySelector('conversations-list');
  root.addEventListener('click', event => {
    if (event.target.closest('a')) {
      event.preventDefault();
      navigationClicks++;
      return;
    }
    const open = event.target.closest?.('.open-menu');
    if (!open) return;
    document.querySelector('gem-menu:not([hidden])')?.remove();
    const menu = document.createElement('gem-menu');
    menu.className = 'conversation-actions-gem-menu';
    menu.setAttribute('role', 'menu');
    menu.innerHTML = '<gem-menu-item data-test-id="delete-button">Delete</gem-menu-item>';
    const item = menu.querySelector('[data-test-id="delete-button"]');
    item.addEventListener('click', () => {
      document.querySelector('[role="dialog"]')?.remove();
      const dialog = document.createElement('div');
      dialog.setAttribute('role', 'dialog');
      dialog.textContent = 'Delete this chat?';
      dialog.innerHTML += '<button type="button" class="cancel">Cancel</button><button type="button" class="ok">Delete</button>';
      dialog.querySelector('.ok').addEventListener('click', () => {
        nativeDeletes++;
        document.querySelector(`a[href="/app/${open.dataset.id}"]`)?.closest('.conversation')?.remove();
        dialog.remove();
        menu.remove();
      });
      document.body.appendChild(dialog);
    });
    document.body.appendChild(menu);
  });

  const cleanup = load({locale: 'en', log() {}, warn() {}});
  await wait(120);
  const bar = document.getElementById('gdu-batch-bar');
  if (!bar || bar.innerText.trim() !== 'Select chats' || bar.querySelectorAll('button:not([hidden])').length !== 1) {
    throw Error('expected a single toolbar button with no instructions');
  }
  cases++;

  bar.querySelector('button').click();
  await wait(80);
  const boxes = [...document.querySelectorAll('.gdu-batch-check')];
  if (boxes.length !== 3) throw Error('expected 3 deletable rows, got ' + boxes.length);
  cases++;

  const titles = [...document.querySelectorAll('.conversation-title')];
  const del = bar.querySelector('.primary');
  const confirm = () => document.querySelector('#gdu-batch-modal .danger');
  titles[0].click();
  titles[2].dispatchEvent(new MouseEvent('click', {bubbles:true, cancelable:true, shiftKey:true}));
  if (boxes.some(box => !box.checked) || !del.textContent.includes('(3)')) throw Error('Shift selection failed');
  titles[2].click();
  if (!boxes[0].checked || !boxes[1].checked || boxes[2].checked) throw Error('title selection failed');
  del.click();
  const stale = confirm();
  document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape'}));
  if (stale.isConnected || del.hidden) throw Error('Escape did not dismiss only the confirmation');
  stale.click();
  if (document.querySelector('gem-menu') || nativeDeletes) throw Error('stale confirmation still active');
  cases++;

  del.click();
  const link = titles[0].closest('a');
  link.setAttribute('href', '/app/recycled');
  confirm().click();
  await wait(100);
  if (document.querySelector('gem-menu') || nativeDeletes) throw Error('recycled row was targeted');
  link.setAttribute('href', '/app/a');
  bar.querySelector('.gdu-batch-cancel').click();
  cases++;

  root.insertAdjacentHTML('beforeend', row('x', 'Delete notes') + row('y', 'Delete notes'));
  const twins = [...root.querySelectorAll('.conversation')].slice(-2);
  for (const twin of twins) twin.querySelector('a').removeAttribute('href');
  bar.querySelector('.gdu-batch-start').click();
  twins[0].querySelector('.conversation-title').click();
  del.click();
  const list = document.querySelectorAll('#gdu-batch-modal li');
  if (list.length !== 1 || list[0].textContent !== 'Delete notes' || twins[1].querySelector('input').checked) {
    throw Error('duplicate linkless titles were merged or modified');
  }
  document.querySelector('#gdu-batch-modal .cancel').click();
  twins.forEach(twin => twin.remove());
  await wait(150);
  if (!del.disabled) throw Error('removed row still selected');
  cases++;

  titles[0].click();
  titles[1].click();
  const other = document.createElement('div');
  other.setAttribute('role', 'dialog');
  other.innerHTML = 'Delete this chat?<button>Cancel</button><button>Delete</button>';
  let unrelatedClicks = 0;
  other.onclick = () => unrelatedClicks++;
  document.body.append(other);
  del.click();
  confirm().click();
  await wait(100);
  if (unrelatedClicks || !other.isConnected || document.querySelector('gem-menu') || nativeDeletes) throw Error('unrelated dialog used');
  other.remove();
  cases++;

  del.click();
  await wait(40);
  document.querySelector('#gdu-batch-modal .cancel').click();
  await wait(40);
  if (nativeDeletes !== 0) throw Error('cancel must not delete');
  cases++;

  const hiddenMenu = document.createElement('gem-menu');
  hiddenMenu.hidden = true;
  hiddenMenu.innerHTML = '<button data-test-id="delete-button">Delete</button>';
  hiddenMenu.onclick = () => unrelatedClicks++;
  document.body.append(hiddenMenu);
  document.querySelector('#gdu-batch-bar .primary').click();
  await wait(40);
  document.querySelector('#gdu-batch-modal .danger').click();
  await wait(1200);
  if (nativeDeletes !== 2) throw Error('expected 2 native deletes, got ' + nativeDeletes);
  if (document.querySelector('a[href="/app/c"]') == null) throw Error('unselected chat was removed');
  if (unrelatedClicks) throw Error('hidden menu was used');
  hiddenMenu.remove();
  if (sends) throw Error('send was clicked');
  cases++;
  titles[2].click();
  cleanup();
  if (document.querySelector('#gdu-batch-bar, .gdu-batch-picked, .gdu-batch-check, #gdu-batch-modal')) throw Error('selection UI leaked');
  const disable = load({locale: 'zh-CN'});
  if (document.getElementById('gdu-batch-bar').innerText.trim() !== '多选会话') throw Error('Chinese toolbar not compact');
  disable();
  cases++;
  if (navigationClicks) throw Error('selection leaked a navigation click');
  return {cases, nativeDeletes, sends, navigationClicks};
}

module.exports = async function probe() {
  const source = fs.readFileSync(path.join(__dirname, 'resources/app/userscripts/batch-delete-chats.js'), 'utf8');
  const win = new BrowserWindow({show:false, webPreferences:{sandbox:true, contextIsolation:true, backgroundThrottling:false}});
  try {
    await win.loadURL('data:text/html,<html><body></body></html>');
    return await win.webContents.executeJavaScript(`(${exercise})(${JSON.stringify(source)})`);
  } finally {
    win.destroy();
  }
};
