// SPDX-License-Identifier: MIT
// No Electron, real shortcuts, connector, filesystem writes or signed-in session.
'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {EventEmitter}=require('node:events');
const {create}=require('./computer-use.cjs');
const yes={response:1,checkboxChecked:true};
const req={request_id:'nonce',account_key:'A',chat:'c_abc',action:'take_screenshot'};
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(t,autoOpenView,store=new Map()){
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:1000});
  const f={calls:[],dialogs:[],store,view:new EventEmitter(),owner:{accountKey:'A',grantRevision:1},route:'https://gemini.google.com/app/abc',
    answer:yes,keyAvailable:true,keys:[],occupied:new Set(),released:[],result:{ok:true,cua_enabled:true,cua_active:false,expires_at:0}};
  f.view.isDestroyed=()=>false;
  const controller=create({
    owner:()=>f.owner,foreground:()=>f.route,autoOpenView,store,view:()=>f.view,onStatus:state=>{f.tray=state;},
    electron:{
      globalShortcut:{
        register(key,handler){
          f.keys.push(key);
          if(!f.keyAvailable||f.conflict===key)return false;
          f.registered=key;f.panic=handler;return true;
        },
        isRegistered:key=>f.occupied.has(key)||key===f.registered,
        unregister(key){f.released.push(key);f.panic=null;f.registered=null;},
      },
      dialog:{showMessageBox(options){f.dialogs.push(options);if(f.dialogError)throw Error('dialog failed');return f.answer;}},
    },
    send(m){f.calls.push(m);return f.reply?.(m)??f.result;},terminate(){f.killed=true;},
  });
  t.after(controller.stop);
  return Object.assign(f,controller,{start:()=>controller.start({...f.owner})});
}

test('off by default; unsolicited requests, hotkey conflicts, unchecked consent and stale accounts fail closed',async t=>{
  const f=fixture(t);
  await f.request(req);
  assert.deepEqual(f.calls.pop(),{cmd:'CUA_DECIDE',accountKey:'A',cua_request_id:'nonce',cua_allow:false});
  f.keyAvailable=false;assert.deepEqual(await f.start(),{ok:false,reason:'shortcut'});
  assert.deepEqual(f.keys,['Control+Alt+F10','Control+Alt+Shift+F10']);
  assert.deepEqual(f.released,[]);
  assert.equal(f.dialogs.length,0);
  f.keyAvailable=true;f.answer={response:1};assert.deepEqual(await f.start(),{ok:false,reason:'declined'});
  f.answer=yes;
  const start=f.start();f.owner.grantRevision++;
  assert.deepEqual(await start,{ok:false,reason:'cancelled'});
  assert.equal(f.calls.length,0);
  assert.equal(f.panic,null);
});

for(const source of ['Windows','Electron']){
  test(source+' conflict: use the fallback everywhere and release only our own key',async t=>{
    const f=fixture(t);
    if(source==='Windows')f.conflict='Control+Alt+F10';else f.occupied.add('Control+Alt+F10');
    assert.deepEqual(await f.start(),{ok:true});
    assert.equal(f.tray.shortcut,'Ctrl+Alt+Shift+F10');
    assert.equal(f.status().shortcut,f.tray.shortcut);
    await f.request(req);
    assert.equal(f.dialogs.length,1);
    assert.ok(f.dialogs[0].detail.includes(f.tray.shortcut));
    assert.equal(f.calls.at(-1).cua_allow,true);
    f.panic();await flush();
    assert.deepEqual(f.released,['Control+Alt+Shift+F10']);
    assert.equal(f.calls.at(-1).cmd,'CUA_STOP');
  });
}

test('dialog errors and connector refusals are distinguishable and release the shortcut',async t=>{
  const f=fixture(t);
  f.dialogError=true;
  assert.deepEqual(await f.start(),{ok:false,reason:'dialog'});
  assert.equal(f.calls.length,0);
  f.dialogError=false;
  f.reply=m=>m.cmd==='CUA_START'?{ok:false,error:'computer-use-unavailable'}:{ok:true};
  assert.deepEqual(await f.start(),{ok:false,reason:'unavailable'});
  assert.deepEqual(f.released,['Control+Alt+F10','Control+Alt+F10']);
});

test('separate local consent, registration echo, one refresh and a real visual call', async t=>{
  const f=fixture(t);
  f.result.cua_registration='pending';
  await f.start();
  assert.equal(f.status().phase,'正在注册');
  const update=async(state,retried=false)=>{
    f.result.cua_registration=state;f.result.cua_retried=retried;
    t.mock.timers.tick(1000);await flush();
    assert.ok(!('until' in f.status()));
  };
  await update('submitted');assert.equal(f.status().phase,'已上报，待调用');
  await update('confirmed');assert.equal(f.status().phase,'已回执，待调用');
  await update('missing');assert.equal(f.status().phase,'回执缺少 492');
  await update('pending',true);assert.equal(f.status().phase,'正在补注册');
  await update('submitted',true);assert.equal(f.status().phase,'未收到控制请求');
  assert.equal(f.status().bound,false);
  assert.equal(f.calls.filter(m=>m.cua_allow).length,0);
  await f.request(req);f.result.cua_active=true;
  await update('submitted',true);assert.equal(f.status().phase,'控制中');
  assert.equal(f.status().bound,true);
  assert.equal(f.dialogs.length,1);
});

test('desktop MCP is opt-in at the native dialog, never from the caller or an unchecked choice',async t=>{
  const f=fixture(t);
  f.answer={response:2,checkboxChecked:false};
  assert.deepEqual(await f.start(),{ok:false,reason:'declined'});
  assert.equal(f.calls.length,0);
  f.answer={response:2,checkboxChecked:true};
  f.result.cua_mcp=true;
  assert.deepEqual(await f.start(),{ok:true});
  assert.equal(f.dialogs.at(-1).buttons[2],'开启（含 MCP）');
  assert.equal(f.calls[0].cmd,'CUA_START_MCP');
  assert.equal(f.status().phase,'MCP 已启用');
  f.result.cua_listed=true;f.result.cua_no_request=true;
  t.mock.timers.tick(1000);await flush();
  assert.equal(f.status().phase,'MCP 已列出，待调用');
  assert.equal(f.status().bound,false);
  await f.request(req);
  assert.equal(f.dialogs.length,2);assert.equal(f.calls.at(-1).cua_allow,true);
  f.panic();await flush();
  assert.equal(f.calls.at(-1).cmd,'CUA_STOP');
  f.answer=yes;f.result.cua_mcp=false;f.result.cua_listed=false;f.result.cua_no_request=false;
  assert.deepEqual(await f.start(),{ok:true});
  assert.equal(f.calls.at(-1).cmd,'CUA_START');assert.equal(f.status().mcp,false);
});

test('native-only mode rejects an unsolicited MCP status',async t=>{
  const f=fixture(t);await f.start();
  f.result.cua_mcp=true;t.mock.timers.tick(1000);await flush();
  assert.equal(f.calls.at(-1).cmd,'CUA_STOP');
  assert.equal(f.status().ready,false);
});

test('registration failure stops the grant and reports a distinct reason', async t=>{
  const f=fixture(t);await f.start();
  f.result.cua_registration='failed';
  t.mock.timers.tick(1000);await flush();
  assert.equal(f.status().lastError,'registration');
  assert.equal(f.calls.at(-1).cmd,'CUA_STOP');
  assert.equal(f.status().ready,false);
});

test('one prompt, no overlay or wall clock deadline, and a persistent emergency stop',async t=>{
  const f=fixture(t);
  assert.deepEqual(await f.start(),{ok:true});
  assert.equal(f.tray.shortcut,'Ctrl+Alt+F10');
  assert.equal(f.store.get('A'),'native');
  assert.equal(f.tray.ready,true);
  assert.deepEqual(f.calls[0],{cmd:'CUA_START',accountKey:'A'});
  for(const invalid of [{account_key:'B'},{action:'click\nApprove'}]){
    await f.request({...req,...invalid});
    assert.equal(f.calls.at(-1).cua_allow,false);
  }
  await f.request({...req,description:'arbitrary instructions'});
  assert.equal(f.dialogs.length,1);
  const [dialog]=f.dialogs;
  assert.equal(dialog.defaultId,0);assert.equal(dialog.cancelId,0);assert.equal(dialog.checkboxChecked,false);
  assert.match(dialog.detail,/屏幕截图将发送给 Gemini/);
  assert.match(dialog.detail,/后续调用不再询问/);
  assert.match(dialog.detail,/Gemini 网页仍可能询问是否运行 MCP 工具/);
  assert.doesNotMatch(dialog.detail,/arbitrary instructions/);
  assert.deepEqual(f.calls.at(-1),{cmd:'CUA_DECIDE',accountKey:'A',cua_request_id:'nonce',cua_allow:true});
  f.result.cua_active=true;
  t.mock.timers.tick(1000);await flush();
  assert.equal(f.status().active,true);
  assert.equal(f.calls.at(-1).cmd,'CUA_STATUS');
  f.result.cua_active=false;
  t.mock.timers.tick(1000);await flush();
  assert.equal(f.status().phase,'等待任务');
  await f.request({...req,request_id:'other',chat:'ABC',action:'open_app'});
  assert.equal(f.dialogs.length,1);assert.equal(f.calls.at(-1).cua_allow,true);
  assert.match(dialog.detail,/不限时，重启后自动恢复/);
  t.mock.timers.tick(720000);await flush();
  assert.equal(f.status().ready,true);
  assert.equal(f.calls.at(-1).cmd,'CUA_STATUS');
  assert.ok(!f.calls.some(m=>m.cmd==='CUA_STOP'));
  f.panic();await flush();await f.restore();
  assert.equal(f.status().enabled,false);assert.equal(f.panic,null);
  assert.equal(f.store.get('A'),null);
  assert.deepEqual(f.calls.at(-1),{cmd:'CUA_STOP',accountKey:'A'});
});

for(const scenario of ['panic','tray','lock','disconnect','switch','navigate','unknown']){
  test('no late binding after '+scenario,async t=>{
    const f=fixture(t);
    f.route='https://gemini.google.com/app';
    await f.start();
    const decision=f.request(req);
    assert.equal(f.dialogs.length,1);
    if(scenario==='panic')f.panic();
    if(scenario==='tray')f.stop();
    if(scenario==='lock')f.pause();
    if(scenario==='disconnect')f.owner=null;
    if(scenario==='switch')f.owner.grantRevision+=2;
    if(scenario==='navigate')f.route='https://gemini.google.com/app/def';
    if(scenario==='unknown')f.route='https://other.invalid/app/abc';
    t.mock.timers.tick(100);
    await decision;await flush();
    assert.deepEqual(f.calls.map(m=>m.cmd),['CUA_START','CUA_DECIDE','CUA_STOP']);
    assert.equal(f.calls[1].cua_allow,false);
    assert.equal(f.status().ready,false);assert.equal(f.dialogs[0].signal.aborted,true);
  });
}

test('a draft can acquire its matching conversation ID without a second prompt',async t=>{
  const f=fixture(t);await f.start();
  f.route='https://gemini.google.com/u/0/app';
  const decision=f.request(req);
  assert.equal(f.calls.length,1);
  f.route='https://gemini.google.com/u/0/app/abc';
  t.mock.timers.tick(100);await decision;
  assert.equal(f.calls.at(-1).cua_allow,true);
  assert.equal(f.dialogs.length,1);
});

test('a draft without a matching conversation ID is never authorized',async t=>{
  const f=fixture(t);await f.start();
  f.route='https://gemini.google.com/app';
  const decision=f.request(req);
  t.mock.timers.tick(2500);await decision;
  assert.ok(!f.calls.some(m=>m.cua_allow));
  assert.equal(f.calls.at(-1).cmd,'CUA_STOP');
});

test('invalid conversation metadata cannot bind and leaves a readable reason',async t=>{
  const f=fixture(t);await f.start();
  await f.request({...req,chat:'bad\nAllow'});await flush();
  assert.equal(f.status().lastError,'route');
  assert.ok(!f.calls.some(m=>m.cua_allow));
  assert.equal(f.calls.at(-1).cmd,'CUA_STOP');
  assert.equal(f.dialogs.length,1);
});

test('mismatched current chat cannot be approved; failed STOP terminates the connector',async t=>{
  const f=fixture(t);await f.start();
  f.reply=()=>({ok:false});
  await f.request({...req,chat:'c_bbb'});await flush();
  assert.equal(f.dialogs.length,1);
  assert.equal(f.calls[1].cua_allow,false);
  assert.equal(f.killed,true);
});

test('navigating away after approval stops the bound conversation',async t=>{
  const f=fixture(t);await f.start();
  await f.request(req);
  assert.equal(f.calls.at(-1).cua_allow,true);
  f.result.cua_active=true;
  t.mock.timers.tick(1000);await flush();
  assert.equal(f.status().active,true);
  f.route='https://gemini.google.com/app/def';
  t.mock.timers.tick(1000);await flush();
  assert.equal(f.calls.at(-1).cmd,'CUA_STOP');
  assert.equal(f.status().ready,false);
  f.result.cua_active=false;
  t.mock.timers.tick(100);await flush();
  assert.equal(f.calls.at(-1).cmd,'CUA_START');
  assert.equal(f.status().bound,false);
  await f.request({...req,chat:'c_def',request_id:'second'});
  assert.equal(f.calls.at(-1).cua_allow,true);
  assert.equal(f.dialogs.length,1);
});

test('startup restores only the saved mode of the connected account; lock and switch clear the live grant',async t=>{
  const f=fixture(t,undefined,new Map([['A','mcp']]));
  f.result.cua_mcp=true;
  await f.restore();await f.restore();
  assert.deepEqual(f.calls.map(m=>m.cmd),['CUA_START_MCP']);
  await f.request(req);
  assert.equal(f.view.listenerCount('did-navigate-in-page'),1);
  f.pause();await flush();
  assert.equal(f.status().enabled,true);assert.equal(f.status().ready,false);
  assert.equal(f.view.listenerCount('did-navigate-in-page'),0);
  f.owner={accountKey:'B',grantRevision:2};await f.restore();
  assert.equal(f.status().enabled,false);
  assert.equal(f.calls.at(-1).cmd,'CUA_STOP');
  f.owner={accountKey:'A',grantRevision:3};await f.restore();
  assert.equal(f.calls.at(-1).cmd,'CUA_START_MCP');
  assert.equal(f.status().bound,false);
  assert.equal(f.dialogs.length,0);
  f.stop();await flush();await f.restore();
  assert.equal(f.calls.at(-1).cmd,'CUA_STOP');
  assert.equal(f.store.get('A'),null);
});

test('navigation cancels the old stream immediately; switching off during rearm prevents restart',async t=>{
  const f=fixture(t);await f.start();await f.request(req);
  f.route='https://gemini.google.com/app/def';
  f.view.emit('did-navigate-in-page');
  assert.equal(f.calls.at(-1).cmd,'CUA_STOP');
  assert.equal(f.tray.ready,false);
  f.stop();await flush();t.mock.timers.tick(4000);await flush();
  assert.equal(f.status().enabled,false);
  assert.equal(f.calls.at(-1).cmd,'CUA_STOP');
});

test('no restored control without a working emergency key, no late restore after stop',async t=>{
  const f=fixture(t,undefined,new Map([['A','native']]));
  f.keyAvailable=false;await f.restore();
  assert.equal(f.status().lastError,'shortcut');assert.equal(f.calls.length,0);
  f.stop();f.keyAvailable=true;t.mock.timers.tick(30000);await flush();
  assert.equal(f.status().enabled,false);assert.equal(f.calls.length,0);
});

test('failed preference save stops live control; failed removal cannot re-arm this process',async t=>{
  const f=fixture(t,undefined,{get:()=>null,set(){throw Error('unwritable');}});
  assert.deepEqual(await f.start(),{ok:false,reason:'storage'});
  await flush();assert.equal(f.calls.at(-1).cmd,'CUA_STOP');
  f.store.get=()=> 'mcp';
  assert.deepEqual(f.stop(),{ok:false,reason:'forget'});
  await f.restore();assert.equal(f.status().enabled,false);
  assert.equal(f.calls.at(-1).cmd,'CUA_STOP');
});

test('the Windows host keeps a saved choice across power events, but not after a tray stop or Tasks disconnect',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:1000});
  const calls=[],tips=[],app=new EventEmitter(),powerMonitor=new EventEmitter();
  app.getPath=()=>'.';
  const prefs=new Map([['A','mcp']]);
  let menu,shortcut=null,account='A';
  const electron={app,powerMonitor,globalShortcut:{
    isRegistered:key=>key===shortcut,register:key=>!!(shortcut=key),unregister:()=>{shortcut=null;},
  },nativeImage:{createFromPath:()=>({resize(){}})},Menu:{buildFromTemplate:items=>items},
    Tray:class extends EventEmitter{setToolTip(text){tips.push(text);}setContextMenu(items){menu=items;}destroy(){}}};
  const frame={url:'app://bundle/src/settings/settings.html'};
  const ev={senderFrame:frame,sender:{mainFrame:frame,isFocused:()=>true}};
  const api={account:()=>account,mainWindow:()=>null,authorize(){},disconnect(){},command(){},
    status:()=>({native:true,mode:9,connected:true,authorized:true,enabled:true}),
    computer(m){calls.push(m);return {ok:true,cua_enabled:true,cua_active:false,cua_mcp:true,expires_at:0};},
  };
  const sandbox=vm.createContext({module:{exports:{}},__dirname,console,process:{argv:[]},setTimeout,clearTimeout,
    require(name){
      if(name==='electron')return electron;
      if(name==='node:fs')return {writeFileSync(){}};
      if(name==='./computer-use.cjs')return {create,preferences:()=>prefs};
      return require(name);
    },
  });
  vm.runInContext(fs.readFileSync(__dirname+'/windows.cjs','utf8'),sandbox);
  vm.runInContext('manager={registerSettingsIpc(){},uninstall(){}};spawnedChildren.add({})',sandbox);
  const win=sandbox.module.exports,handlers={};
  win.ready(api);win.register({handleIpc:(k,v)=>{handlers[k]=v;}},()=>true);
  const tasks=enabled=>handlers['settings:enhanced-tasks'](ev,enabled);
  await tasks(true);win.notify('registered','A');await flush();
  assert.equal(calls.at(-1).cmd,'CUA_START_MCP');assert.match(tips.at(-1),/含 MCP.*Ctrl\+Alt\+F10/);
  powerMonitor.emit('lock-screen');powerMonitor.emit('suspend');await flush();
  assert.equal(calls.at(-1).cmd,'CUA_STOP');assert.equal(shortcut,null);
  powerMonitor.emit('resume');win.notify('registered','A');await flush();
  assert.equal(calls.at(-1).cmd,'CUA_STOP');
  powerMonitor.emit('unlock-screen');win.notify('registered','A');await flush();
  assert.equal(calls.at(-1).cmd,'CUA_START_MCP');
  account='B';await tasks(true);win.notify('registered','B');await flush();
  assert.equal(calls.at(-1).cmd,'CUA_STOP');assert.equal(prefs.get('A'),'mcp');
  account='A';await tasks(true);win.notify('registered','A');await flush();
  assert.equal(calls.at(-1).cmd,'CUA_START_MCP');
  menu.find(item=>item.label?.startsWith('立即停止')).click();await flush();
  win.notify('registered','A');await flush();
  assert.equal(calls.at(-1).cmd,'CUA_STOP');assert.equal(prefs.get('A'),null);
  prefs.set('B','mcp');account='B';await tasks(true);win.notify('registered','B');await flush();
  assert.equal(calls.at(-1).cmd,'CUA_START_MCP');
  await tasks(false);await flush();assert.equal(prefs.get('B'),null);assert.equal(shortcut,null);
  app.emit('before-quit');app.emit('will-quit');
  assert.equal(powerMonitor.listenerCount('suspend'),0);
});

test('an unapproved active status revokes the session',async t=>{
  const f=fixture(t);await f.start();
  f.result.cua_active=true;
  t.mock.timers.tick(1000);await flush();
  assert.equal(f.calls.at(-1).cmd,'CUA_STOP');assert.equal(f.status().ready,false);
});

test('first launch approval needs a current MCP catalog in the selected main chat and stops after one click',async t=>{
  let enabled=true;
  const injections=[];
  const wc={getURL:()=>f.route,isDestroyed:()=>false,executeJavaScriptInIsolatedWorld:async(id,[script])=>{
    assert.equal(id,1002);injections.push(script.code);return true;
  }};
  const f=fixture(t,()=>enabled?wc:null);
  f.answer={response:2,checkboxChecked:true};f.result.cua_mcp=true;
  assert.deepEqual(await f.start(),{ok:true});
  assert.equal(injections.length,1); // pre-existing card snapshot only
  const poll=async()=>{t.mock.timers.tick(1000);await flush()};
  await poll();assert.equal(injections.length,1);
  f.result.cua_listed=true;f.result.cua_open_chat='c_def';
  await poll();assert.equal(injections.length,1);
  f.result.cua_open_chat='c_abc';enabled=false;
  await poll();assert.equal(injections.length,1);
  enabled=true;await poll();await poll();assert.equal(injections.length,2);
  assert.equal(f.status().bound,false);assert.equal(f.status().cua_open_chat,undefined);
  f.panic();await flush();await poll();assert.equal(injections.length,2);
});

test('launch card matches only a fresh, stable, visible two-button local app prompt under Always',()=>{
  const src=fs.readFileSync(__dirname+'/computer-use.cjs','utf8');
  const fn=src.slice(src.indexOf('function launchCard('),src.indexOf('function create('));
  const run=change=>{
    let clicks=0,policy='always',old=false,second=false,foreign=false;
    const card={matches:()=>false,innerText:'Run open_app? Allow Gemini to run open_app on your machine? {"app_name":"Notepad3"} 取消 允许',querySelectorAll:()=>[cancel,allow],querySelector:()=>null};
    const button=(innerText,x)=>({innerText,parentElement:card,isConnected:true,disabled:false,
      closest:s=>s.startsWith('chat-window')?card:foreign&&s.startsWith('[data-server-name]')?{getAttribute:()=> 'external'}:null,
      getBoundingClientRect:()=>({width:20,height:20,left:x,top:10}),contains:el=>el===document.elementFromPoint(x+10),click:()=>{clicks++}});
    const cancel=button('取消',0),allow=button('允许',60);
    const widget={getAttribute:()=>policy,classList:{contains:()=>false}};
    const document={getElementById:()=>widget,elementFromPoint:x=>x>45?allow:cancel,querySelectorAll:s=>s==='model-response'?[]:!second&&!old?[]:[cancel,allow]};
    const window={};window.top=window;const location={origin:'https://gemini.google.com',pathname:'/app/abc'};
    const runCard=vm.runInNewContext(`(${fn})`,{window,document,location});
    const check=init=>runCard(init,'one','/app/abc',Date.now()+500);
    old=change==='old';check(true);second=true;check(false);
    if(['once','session','paused'].includes(change))policy=change;
    if(change==='hidden')document.hidden=true;
    if(change==='disabled')allow.disabled=true;
    if(change==='submit')allow.form={};
    if(change==='foreign')foreign=true;
    if(change==='route')location.pathname='/app/def';
    if(change==='params')card.innerText=card.innerText.replace('}',',"args":"extra"}');
    if(change==='other')card.innerText=card.innerText.replace('Notepad3','malicious.exe');
    if(change==='mutated')card.innerText=card.innerText.replace('Notepad3','Calculator');
    if(change==='remote')card.innerText+=' remote computer';
    if(change==='type')card.innerText=card.innerText.replaceAll('open_app','type');
    check(false);return clicks;
  };
  assert.equal(run('same'),1);
  for(const mode of ['once','session','paused','old','disabled','submit','hidden','route','params','other','mutated','remote','type','foreign'])assert.equal(run(mode),0,mode);
});

test('auto-allow rejects computer control even in custom labels, dialog context and window.confirm',()=>{
  const script=fs.readFileSync(__dirname+'/../userscripts/auto-allow-actions.js','utf8');
  const context=vm.createContext({window:{confirm:()=>false},document:{},geminiUserscript:{log(){}},recordAutoClick(){}});
  vm.runInContext(script.slice(0,script.indexOf('// Inject styles cleanly'))+'\nconfig.customKeywords="Computer Use";',context);
  const modal={nodeType:1,textContent:'Allow Gemini to control your computer?',matches:s=>s.includes('role="dialog"')};
  assert.equal(context.scoreButton('Computer Use'),0);
  assert.equal(context.isSafeContext({parentElement:modal},75,'Allow'),false);
  assert.equal(context.window.confirm('允许 Gemini 控制电脑？'),false);
  assert.equal(context.window.confirm('Allow editing the document?'),true);
  context.navigator={platform:'Win32'};
  const card={nodeType:1,textContent:'Run open_app? Allow Gemini to run open_app on your machine?'};
  assert.equal(context.isSafeContext({parentElement:card},75,'允许'),false);
  assert.equal(context.window.confirm(card.textContent),false);
});
