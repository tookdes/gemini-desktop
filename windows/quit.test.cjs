// SPDX-License-Identifier: MIT
// Offline lifecycle tests. Exercise the real tray, inventory IPC and shutdown
// code with the two pinned hosts' patch expressions and a fake Electron loop.
'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {EventEmitter}=require('node:events');
const {createHash}=require('node:crypto');
const {Readable}=require('node:stream');
const read=name=>fs.readFileSync(path.join(__dirname,name),'utf8');
const hash=createHash('sha256').update('fixture').digest('hex');

function fixture(t,{build='prepare.cjs',slowFlush=false,dialog}={}){
  t.mock.timers.enable({apis:['Date','setTimeout']});
  const tick=ms=>t.mock.timers.tick(ms);
  const app=new EventEmitter(), main=new EventEmitter(), wc=new EventEmitter();
  const ipc={}, helpers=[], launches=[];
  let menu,closed=false,quitting=false,prevented=false;
  const seen={exits:0,forced:0,reentered:0,authorizations:0};
  Object.assign(wc,{isDestroyed:()=>closed,close(){closed=true;}});
  Object.assign(app,{
    getPath:()=>'.',setPath(){},whenReady:async()=>{},commandLine:{hasSwitch:()=>true},
    relaunch({args}){launches.push([...args]);},
    exit(){seen.forced++;app.emit('quit');},
    quit(){
      if(quitting){seen.reentered++;return;}
      quitting=true;
      app.emit('before-quit',{});
      const event={preventDefault(){this.defaultPrevented=true;}};
      app.emit('will-quit',event);
      if(!event.defaultPrevented){seen.exits++;app.emit('quit');}
      quitting=false;
    },
  });
  function spawn(file,[mode],options){
    const child=Object.assign(new EventEmitter(),{
      pid:100+helpers.length,mode,options,kills:0,exitCode:null,stdin:Object.assign(new EventEmitter(),{end(){}}),
      kill(){this.kills++;return this.killed=this.kills>1;},
      unref(){this.unrefed=true;},
    });
    helpers.push(child);
    return child;
  }
  const attrs={size:7,mtimeMs:1};
  const mocks={
    electron:{
      app,webContents:{getAllWebContents:()=>[wc]},dialog:{showOpenDialog:dialog||(()=>({filePaths:['example']}))},
      nativeImage:{createFromPath:()=>({resize(){}})},Menu:{buildFromTemplate:m=>m},
      Tray:class extends EventEmitter {setToolTip(){} setContextMenu(m){menu=m;} destroy(){}},
    },
    'node:child_process':{spawn,execFile:spawn},
    'node:fs':{mkdirSync(){},readFileSync:()=>'fixture',statSync:()=>attrs,promises:{stat:async()=>attrs},createReadStream:()=>Readable.from(['fixture'])},
    './proxy.cjs':new Proxy({}, {get:()=>()=>({})}),
    './enhance.cjs':{install:()=>({registerSettingsIpc(){},attachRenderThrottle(){},uninstall(){}})},
  };
  const ctx=vm.createContext({
    module:{exports:{}},require:n=>mocks[n]||require(n),console,Date,setTimeout,clearTimeout,
    __dirname,process:{platform:'win32',execPath:'Gemini Enhanced.exe',argv:[],env:{SystemRoot:'.'}},
  });
  vm.runInContext(read('windows.cjs').replace('__INVENTORY_HASH__',hash),ctx);
  const win=ctx.module.exports;
  win.boot();
  app.emit('web-contents-created',{},wc);
  win.ready({
    mainWindow:()=>main,account:()=>'A',status:()=>({mode:9,native:true}),
    authorize(){seen.authorizations++;},command({cmd}){if(cmd==='QUIT')app.quit();},
  });
  win.register({handleIpc:(channel,cb)=>ipc[channel]=cb},()=>true);
  const frame={url:'app://bundle/src/settings/settings.html'};

  // The host prevents the first will-quit. It sends BYE, detaches listeners,
  // and resumes either on immediate log flush or after its 500 ms fallback.
  const source=read(build);
  const changes=vm.runInNewContext(source.slice(source.indexOf('const changes=['),source.indexOf('\n];')+3)+'changes',{win:'win',taskHash:hash});
  const [timeout,flush]=changes.map(([,to])=>to).filter(to=>to.includes('win.finishQuit()'));
  const run=vm.runInNewContext('slow=>{'+timeout+'if(!slow){'+flush+'}}',{setTimeout,clearTimeout,win,hs(){},fs(){}});
  app.on('will-quit',event=>{
    if(prevented)return;
    prevented=true;
    event.preventDefault();
    for(const child of helpers)if(child.mode==='--stdio')child.removeAllListeners();
    run(slowFlush);
  });
  return {app,main,wc,win,seen,helpers,launches,tick,
    open(...args){ctx.process.argv=['app',...args];return win.relaunchIfQuitting(win.launchInfo());},
    quit:()=>menu.find(o=>o.label==='退出').click(),
    connect:()=>win.spawn('EnhancedTasks.exe',hash),
    inventory:()=>ipc['settings:enhanced-inventory']({senderFrame:frame,sender:{mainFrame:frame}}),
  };
}

for(const build of ['prepare.cjs','prepare-teamfood.cjs']){
  test(build+': hide keeps the view alive; tray Quit drains the connector then resumes on another tick',t=>{
    const f=fixture(t,{build}), child=f.connect();
    f.main.emit('hide');
    assert.equal(f.wc.isDestroyed(),false);
    assert.equal(f.open(),false);
    f.quit();
    assert.equal(f.wc.isDestroyed(),true);
    assert.equal(f.seen.reentered,0);
    assert.throws(f.connect,/quitting/);
    f.main.emit('focus');
    f.tick(100);
    assert.equal(child.kills,0);
    assert.equal(f.seen.exits,0);
    assert.equal(f.open('--hide'),false);
    assert.equal(f.win.relaunchIfQuitting({launch:['--other-flag']}),false);
    f.open('--original-process-start-time=123');
    f.open();
    assert.deepEqual(f.launches,[[]]);
    child.exitCode=0; // Upstream removed listeners; no exit callback.
    f.tick(30);
    f.tick(3000);
    assert.deepEqual(f.seen,{exits:1,forced:0,reentered:0,authorizations:0});
    assert.equal(child.kills,0);
    const guard=f.helpers.filter(h=>h.mode==='--watch-quit');
    assert.equal(guard.length,1);
    assert.equal(guard[0].options.stdio,'ignore');
    assert.equal(guard[0].unrefed,true);
    assert.equal(guard[0].kills,0);
  });
  test(build+': keyboard quit with a stalled log flush takes the timeout path once',t=>{
    const f=fixture(t,{build,slowFlush:true});
    f.app.quit();
    f.tick(499);
    assert.equal(f.seen.exits,0);
    f.tick(2);
    f.tick(3000);
    assert.equal(f.seen.exits,1);
    assert.equal(f.seen.forced,0);
  });
}

test('a pending inventory dialog cannot start a new helper during quit',async t=>{
  let resolve;
  const f=fixture(t,{dialog:()=>new Promise(r=>resolve=r)});
  const task=f.inventory();
  f.quit();
  resolve({filePaths:['example']});
  assert.equal((await task).error,'quitting');
  assert.deepEqual(f.helpers.map(h=>h.mode),['--watch-quit']);
});

test('an in-flight inventory is reaped; a failed kill is not treated as an exit',async t=>{
  const f=fixture(t);
  void f.inventory();
  await new Promise(resolve=>setImmediate(resolve));
  const child=f.helpers[0];
  assert.equal(child.mode,'--inventory');
  child.emit('error',new Error('process still running'));
  f.quit();
  f.tick(0);
  f.tick(1500);
  assert.equal(child.kills,2);
  assert.equal(f.seen.exits,1);
});

test('the independent quit timer covers a stalled window close',t=>{
  const f=fixture(t);
  f.app.quit=()=>{};
  f.quit();
  f.quit();
  f.tick(2500);
  assert.equal(f.seen.forced,1);
  assert.equal(f.helpers.length,1);
});

test('a failed relaunch request can be retried without forwarding arbitrary switches',t=>{
  const f=fixture(t);
  let attempts=0;
  f.app.relaunch=({args})=>{
    assert.deepEqual([...args],['--safe-mode']);
    return ++attempts>1;
  };
  f.quit();
  f.open('--safe-mode','--unrelated');
  f.open('--safe-mode');
  f.open('--safe-mode');
  f.open('--safe-mode');
  assert.equal(attempts,2);
});
