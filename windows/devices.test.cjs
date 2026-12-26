// SPDX-License-Identifier: MIT
// Offline: exercise the real settings script, preload methods and IPC handlers,
// replacing only the DOM, Electron and the connector with deterministic doubles.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = name => fs.readFileSync(path.join(__dirname, name), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
const row = (id, current = false) => ({device_id:id, device_name:id, target_surface:10, is_current:current});
const list = (...ids) => ({ok:true, devices:ids.map(id => row(id))});
function pending() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return {resolve, promise};
}

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.listeners = {};
    this.dataset = {};
    this.text = '';
  }
  setAttribute(k,v) { this[k]=v; }
  append(...nodes) { for (const n of nodes) { n.parent=this; this.children.push(n); } }
  after(n) { n.parent=this.parent; this.parent.children.splice(this.parent.children.indexOf(this)+1,0,n); }
  get lastElementChild() { return this.children.at(-1); }
  set textContent(s) { this.children=[]; this.text=s; }
  get textContent() { return this.text+this.children.map(n=>n.textContent).join(''); }
  *walk() { yield this; for(const node of this.children) yield* node.walk(); }
  contains(n) { return [...this.walk()].includes(n); }
  querySelectorAll(selector) {
    const [tag,cls]=selector.split('.');
    return [...this.walk()].filter(n=>(!tag || n.tag===tag) && n.className?.split(' ').includes(cls));
  }
  addEventListener(name,cb) { this.listeners[name]=cb; }
  async click() { if(!this.disabled) this.listeners.click({isTrusted:true}); await flush(); }
}

async function fixture(onCommand, {build='prepare.cjs', registered=true}={}) {
  const source=read(build);
  const deviceCode=source.slice(source.indexOf('listDevices:'),source.indexOf(',status:()=>{const c='));
  const methods=vm.runInNewContext('({'+deviceCode+'})',{[build==='prepare-teamfood.cjs'?'iE':'XC']:onCommand});
  const events={};
  let active='A';
  const host={
    ...methods,account:()=>active,authorize(){},disconnect(){},policy:()=>({ok:true}),
    status:()=>({mode:9,bundled:true,native:true,active:true,connected:true,authorized:true}),
  };
  const electron={app:{getPath:()=>'.'}};
  const main=vm.createContext({
    module:{exports:{}},hostStub:host,
    require:name=>name==='electron'?electron:name==='node:fs'?{writeFileSync(){}}:require(name),
  });
  vm.runInContext(read('windows.cjs'),main);
  vm.runInContext('host=hostStub;manager={registerSettingsIpc(){}}',main);
  const win=main.module.exports;
  win.register({handleIpc:(name,cb)=>{events[name]=cb;}},()=>true);
  const frame={url:'app://bundle/src/settings/settings.html'};
  const ev={senderFrame:frame,sender:{mainFrame:frame}};
  const invoke=async(name,arg)=>events[name](ev,arg);
  const generated=vm.runInNewContext(source.slice(source.indexOf('const methods='),source.indexOf('const extra='))+'api');
  const api=vm.runInNewContext('({'+generated+'})',{t:{ipcRenderer:{invoke}}});
  await api.setEnhancedTasks(true);
  if(registered)win.notify('registered','A');
  const pane=new Element('section');
  pane.id='pane-tasks';
  const desc=new Element('p');
  desc.id='desc-pane-tasks';
  pane.append(desc);
  const el=id=>[...pane.walk()].find(n=>n.id===id);
  const document={head:new Element('head'),createElement:t=>new Element(t),getElementById:el,addEventListener(){}};
  let poll, opened, confirmTimeout;
  Object.assign(api,{onTasksUpdated(){},onEnhancedTab(){},onOpened(cb){opened=cb;}});
  const window={settingsApi:api,addEventListener(){}};
  vm.runInNewContext(read('windows-settings.js'),{
    window,document,setInterval(cb){poll=cb;return 1;},
    setTimeout(cb){confirmTimeout=cb;return 2;},clearTimeout(){confirmTimeout=null;},
  });
  await flush();
  assert.equal(window.__geLastError,undefined);
  return {
    win,api,el,
    names:()=>pane.querySelectorAll('.ge-dev-name').map(n=>n.textContent),
    buttons:()=>pane.querySelectorAll('.ge-dev-unreg'),
    status:()=>el('ge-devices-status').textContent,
    expire:()=>confirmTimeout(),
    poll:async()=>{poll();await flush();},
    open:async()=>{opened();await flush();},
    switch:async key=>{active=key;await api.setEnhancedTasks(true);poll();await flush();},
    refresh:()=>el('ge-devices-refresh').click(),
    reregister:()=>el('ge-devices-reregister').click(),
  };
}

test('registering after the first list refreshes once, not on every status poll', async()=>{
  let calls=0;
  const f=await fixture(()=>++calls===1?list():{ok:true,devices:[row('here',true)]},{registered:false});
  assert.deepEqual(f.names(),[]);
  f.win.notify('registered','A');
  await f.poll(); await f.poll();
  assert.equal(calls,2);
  assert.deepEqual(f.names(),['here']);
  assert.equal(f.buttons().length,0);
});

test('late initial list cannot replace a newer manual refresh; a clean reload clears warnings', async()=>{
  const old=pending();
  const replies=[old.promise,{...list('current'),partial_errors:['Linux: offline']},list('online')];
  const f=await fixture(()=>replies.shift());
  await f.refresh();
  old.resolve(list('obsolete'));
  await flush();
  assert.deepEqual(f.names(),['current']);
  assert.match(f.status(),/Linux: offline/);
  await f.open();
  assert.deepEqual(f.names(),['online']);
  assert.doesNotMatch(f.status(),/offline|正在/);
});

test('only one confirmation is armed, and timeout / failed mutation disarms its button', async()=>{
  const f=await fixture(req=>req.cmd==='LIST_DEVICES'?list('one','two'):{ok:false,error:'offline'});
  const [one,two]=f.buttons();
  await one.click(); await two.click();
  assert.equal(one.textContent,'注销设备');
  assert.equal(two.textContent,'确认注销？');
  f.expire();
  assert.equal(two.textContent,'注销设备');
  await one.click(); await one.click();
  assert.equal(one.dataset.confirm,undefined);
  assert.equal(one.textContent,'注销设备');
  assert.match(f.status(),/offline/);
});

for(const build of ['prepare.cjs','prepare-teamfood.cjs']){
  test(build+': all device commands carry their account; an old refresh cannot restore a removed row',async()=>{
    const old=pending(), calls=[];
    const replies=[list('old'),old.promise,{ok:true},list(),{ok:true},{ok:false,error:'offline'}];
    const f=await fixture(req=>{calls.push({...req});return replies.shift();},{build});
    await f.open();
    const [button]=f.buttons();
    await button.click();await button.click();
    old.resolve(list('old'));await flush();
    assert.deepEqual(f.names(),[]);
    assert.match(f.status(),/已注销设备/);
    await f.reregister();
    assert.match(f.status(),/重新注册成功.*刷新列表失败/);
    assert.deepEqual(calls[2],{cmd:'UNREGISTER_DEVICE',device_id:'old',target_surface:10,accountKey:'A'});
    assert.equal(calls[4].cmd,'REREGISTER_DEVICE');
    assert.ok(calls.every(r=>r.accountKey==='A'));
    assert.match(read(build),/\.notify\(n\.status,n\.account_key\)/);
    assert.match(read(build),/account_key:t\.accountKey/);
  });
}

test('a stale registration and its completion cannot mutate the next account or unlock its pending action',async()=>{
  const a=pending(), b=pending();
  let calls=0, lists=0;
  const f=await fixture(req=>{
    if(req.cmd==='LIST_DEVICES')return list(++lists===2?'B':'A');
    return ++calls===1?a.promise:b.promise;
  });
  const old=await f.api.getEnhancedStatus();
  await f.reregister();
  await f.switch('B');
  assert.deepEqual(f.names(),['B']);
  assert.doesNotMatch(f.status(),/正在/);
  f.win.notify('registered','A');
  assert.equal((await f.api.getEnhancedStatus()).registration,'waiting');
  assert.equal((await f.api.reregisterDevice(old)).error,'account-changed');
  await f.reregister();
  a.resolve({ok:true}); await flush();
  assert.equal(f.el('ge-devices-reregister').disabled,true);
  assert.match(f.status(),/正在重新注册/);
  b.resolve({ok:true}); await flush();
  assert.equal(f.el('ge-devices-reregister').disabled,false);
  assert.equal(calls,2);
  await f.switch('A');
  assert.equal((await f.api.reregisterDevice(old)).error,'account-changed');
});

test('disconnect during post-unregister readback discards stale status and disables actions',async()=>{
  const readback=pending();
  const replies=[list('old'),{ok:true},readback.promise];
  const f=await fixture(()=>replies.shift());
  const [button]=f.buttons();
  await button.click();await button.click();
  await f.api.setEnhancedTasks(false);await f.poll();
  readback.resolve({ok:false,error:'offline'});await flush();
  assert.deepEqual(f.names(),[]);
  assert.match(f.status(),/已断开/);
  assert.doesNotMatch(f.status(),/old|已注销/);
  assert.equal(f.el('ge-devices-refresh').disabled,true);
});
