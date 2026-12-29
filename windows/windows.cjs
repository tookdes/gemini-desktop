// SPDX-License-Identifier: MIT
'use strict';
const electron = require('electron');
const {app, Tray, Menu, nativeImage} = electron;
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const base = path.join(app.getPath('appData'), 'Gemini Enhanced');
const logs = path.join(base, 'logs');
const crashes = path.join(base, 'Crashpad');
const stateDir = path.join(base,'tasks');
const bridge=require('./task-bridge.cjs');
const proxyMod=require('./proxy.cjs');
const activity=bridge.activity();
const quitOnCloseFile=path.join(base,'quit-on-close');
let quitOnClose=false;
function setQuitOnClose(item){
  try {
    if(item.checked) fs.writeFileSync(quitOnCloseFile,'1','utf8');
    else fs.rmSync(quitOnCloseFile,{force:true});
    quitOnClose=item.checked;
  } catch(error) {
    item.checked=quitOnClose;
    console.warn('Could not save close preference:',error.message);
  }
}
const consentFile=path.join(base,'consent.json');
let consentSet=new Set();
const userDisconnected=new Set();
const hashCache=new Map();
const trackedSessions=new Set();
const TEST_PROXY_URL='https://www.googleapis.com/generate_204';
let originalProxyEnv={};
let currentProxy=proxyMod.defaultProxyConfig();
let bootConnectorProxy=null;
let bootNativeProxyFlags=null;
let tempTestProxyAuth=null;
let manager, tray, host, pendingTab, granted='', registration='waiting';
let activeTurns = 0, postTurnTimer = null, turnWatchdog = null, syncThrottlingState = () => {};
let isQuitting = false, exitWatchdog = null, hardExitTimer = null;
const spawnedChildren = new Set();
const computerUse=require('./computer-use.cjs');
let locked=false, suspended=false, trayTip='';
const computer=computerUse.create({
  electron,
  store:computerUse.preferences(path.join(base,'computer-use'),electron.safeStorage),
  account:()=>host?.account?.(),
  view:()=>host?.chat?.(),
  onStatus(state){
    if(!tray)return;
    const mode=state.mcp?'含 MCP':'仅原生';
    const key=state.shortcut?` · ${state.shortcut} 急停`:'';
    const text=state.enabled?`${mode} · ${state.phase}${key}`:'已关闭';
    const tip=`Gemini Enhanced · 电脑控制：${text}`;
    if(tip!==trayTip){tray.setToolTip(tip);trayTip=tip;}
  },
  owner(){
    if(isQuitting||locked||suspended||!tray||!host?.computer||!granted||host.account()!==granted||registration!=='registered')return null;
    const s=host.status();
    if(!s.native||s.mode!==9||!s.connected||!s.authorized||!s.enabled)return null;
    const child=[...spawnedChildren].at(-1);
    return child?{accountKey:granted,grantRevision,child}:null;
  },
  send:msg=>host.computer(msg),
  terminate(child){
    if(spawnedChildren.has(child))try{child.kill();}catch{}
  },
  foreground:()=>host.chat()?.getURL(),
  autoOpenView(){
    const conf=manager?.getMenuSnapshot?.();
    if(!conf?.autoAllow || conf.safeMode?.session || conf.safeMode?.forced)return null;
    return host?.chat();
  },
});
function killSpawnedChildren(){
  for(const child of [...spawnedChildren]){
    spawnedChildren.delete(child);
    try{if(child.exitCode===null && !child.killed) child.kill();}catch{}
  }
}
function armHardExit(delayMs=1500){
  if(hardExitTimer)return;
  hardExitTimer=setTimeout(()=>{
    hardExitTimer=null;
    killSpawnedChildren();
    try{process.exit(0);}catch{}
  },delayMs);
  hardExitTimer.unref?.();
}
function armExitWatchdog(delayMs=2500){
  if(exitWatchdog)return;
  exitWatchdog=setTimeout(()=>{
    exitWatchdog=null;
    killSpawnedChildren();
    try{tray?.destroy();tray=null;}catch{}
    armHardExit(500);
    try{app.exit(0);}catch{}
  },delayMs);
  exitWatchdog.unref?.();
}
function loadConsent(){
  try{consentSet=new Set(JSON.parse(fs.readFileSync(consentFile,'utf8')));}catch{consentSet=new Set();}
}
function saveConsent(){
  try{fs.writeFileSync(consentFile,JSON.stringify([...consentSet]),'utf8');}catch{}
}
function verifyHashSync(file, expectedSha){
  const st=fs.statSync(file);
  const cached=hashCache.get(file);
  if(cached && cached.size===st.size && cached.mtimeMs===st.mtimeMs) return cached.hash===expectedSha;
  const hash=crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  hashCache.set(file,{size:st.size,mtimeMs:st.mtimeMs,hash});
  return hash===expectedSha;
}
async function verifyHashAsync(file, expectedSha){
  const st=await fs.promises.stat(file);
  const cached=hashCache.get(file);
  if(cached && cached.size===st.size && cached.mtimeMs===st.mtimeMs) return cached.hash===expectedSha;
  const hash=await new Promise((resolve,reject)=>{
    const h=crypto.createHash('sha256');
    const s=fs.createReadStream(file);
    s.on('error',reject);
    s.on('data',chunk=>h.update(chunk));
    s.on('end',()=>resolve(h.digest('hex')));
  });
  hashCache.set(file,{size:st.size,mtimeMs:st.mtimeMs,hash});
  return hash===expectedSha;
}
// Grant changes invalidate pending device responses, including A -> B -> A.
let grantRevision=0;
// A read-only continuity check for the optional same-document task handoff.
// Never expose the native account key, an IPC handle or a durable identifier.
let handoffEpoch=null;
function onHandoffEpoch(event){
  let value=null;
  try {
    const wc=event.sender, frame=event.senderFrame;
    if(!wc || wc!==host?.chat?.() || wc.isDestroyed() || !frame || frame!==wc.mainFrame ||
       frame.url!==wc.getURL() || bridge.chatKey(frame.url)===null || /[?#]/.test(frame.url))return;
    const s=host.status();
    if(isQuitting || locked || suspended || !granted || host.account()!==granted || registration!=='registered' ||
       !s.native || s.mode!==9 || !s.enabled || !s.authorized || !s.connected || spawnedChildren.size!==1){
      handoffEpoch=null;
      return;
    }
    if(manager.isSafeMode() || !manager.getConfig().enabledBuiltins.includes('continue-in-new-task.js'))return;
    value=handoffEpoch??=crypto.randomUUID();
  } catch {} finally {
    event.returnValue=value;
  }
}
function setGranted(key){
  if(key!==granted){
    handoffEpoch=null;
    computer.pause();
    grantRevision++;
    granted=key;
    activity.clear();
    registration='waiting';
  }
}
function consented(key,present){
  const allowed=!!(present && key && !userDisconnected.has(key) && (granted===key || consentSet.has(key)));
  setGranted(allowed?key:'');
  return allowed;
}
function notify(status,accountKey){
  if(accountKey && (accountKey!==granted || (host && accountKey!==host.account())))return;
  if(['registered','registration-failed','waiting'].includes(status)) registration=status;
  if(status==='waiting'||status==='registration-failed'){
    handoffEpoch=null;
    computer.pause(status==='registration-failed'?'registration':undefined);
  }
  if(status==='registered')void computer.restore();
}
function spawn(file,sha){
  if(!verifyHashSync(file,sha))throw Error('Enhanced Tasks integrity check failed. Rebuild the preview.');
  const sysProxy=proxyMod.readWindowsSystemProxy();
  const childEnv=proxyMod.applyConnectorStartupEnv({...process.env},proxyMod.toConnectorProxyConfig(currentProxy,sysProxy),originalProxyEnv);
  const child=require('node:child_process').spawn(file,['--stdio'],{stdio:['pipe','pipe','pipe'],windowsHide:true,env:childEnv});
  handoffEpoch=null;
  spawnedChildren.add(child);
  const untrack=()=>{if(spawnedChildren.delete(child)){handoffEpoch=null;computer.pause();}};
  child.once('exit',untrack);
  child.once('error',untrack);
  child.stdin.on('error',()=>{});
  if(child.stderr){
    try{
      fs.mkdirSync(logs,{recursive:true});
      const logStream=fs.createWriteStream(path.join(logs,'connector-stderr.log'),{flags:'a'});
      logStream.on('error',()=>{});
      child.stderr.pipe(logStream);
      child.once('exit',()=>{try{logStream.end();}catch{}});
    }catch{
      child.stderr.resume();
    }
  }
  return child;
}
function stream(child){
  if(!child?.stdin?.writable || !child.stdout?.readable || child.exitCode!==null)return null;
  return require('node:stream').Duplex.from({writable:child.stdin,readable:child.stdout});
}

function appendDisabledFeatures(extra) {
  try {
    const cur = new Set(String(app.commandLine.getSwitchValue('disable-features') || '').split(',').map(s => s.trim()).filter(Boolean));
    for (const f of extra) cur.add(f);
    app.commandLine.appendSwitch('disable-features', [...cur].join(','));
  } catch {}
}

async function applyProxyToAllSessions(cfg){
  if(electron.session?.defaultSession) trackedSessions.add(electron.session.defaultSession);
  await Promise.all([...trackedSessions].map(s=>proxyMod.applySessionProxy(s,cfg)));
}

function boot() {
  fs.mkdirSync(logs, {recursive:true});
  fs.mkdirSync(crashes, {recursive:true});
  loadConsent();
  quitOnClose=fs.existsSync(quitOnCloseFile);
  originalProxyEnv=proxyMod.snapshotProxyEnv(process.env);
  currentProxy=proxyMod.loadProxyConfig(base);
  bootNativeProxyFlags=proxyMod.syncNativeProxyResolver(currentProxy);
  const sysProxy=proxyMod.readWindowsSystemProxy();
  bootConnectorProxy=proxyMod.toConnectorProxyConfig(currentProxy,sysProxy);
  proxyMod.applyProxyEnv(process.env,bootConnectorProxy,originalProxyEnv);
  proxyMod.applyChromiumSwitches(app,currentProxy);
  app.on('session-created',sess=>{
    trackedSessions.add(sess);
    void proxyMod.applySessionProxy(sess,currentProxy);
  });
  app.on('login',(event,wc,details,authInfo,callback)=>{
    if(!authInfo?.isProxy)return;
    const isTestReq=!wc && details?.url===TEST_PROXY_URL;
    if(isTestReq){
      if(tempTestProxyAuth && !tempTestProxyAuth.used && tempTestProxyAuth.username){
        tempTestProxyAuth.used=true;
        event.preventDefault();
        callback(tempTestProxyAuth.username,tempTestProxyAuth.password||'');
      }
      return;
    }
    const auth=proxyMod.toChromiumProxyConfig(currentProxy).auth;
    if(auth && auth.username){
      event.preventDefault();
      callback(auth.username,auth.password||'');
    }
  });
  app.whenReady().then(()=>applyProxyToAllSessions(currentProxy)).catch(()=>{});
  app.setPath('userData',base);
  app.setPath('sessionData',base);
  app.setPath('crashDumps',crashes);
  // Lightweight Chromium switches: disable unused background components and cap disk cache.
  appendDisabledFeatures(['MediaRouter', 'OptimizationHints', 'Translate']);
  try {
    if (!app.commandLine.hasSwitch('disk-cache-size')) {
      app.commandLine.appendSwitch('disk-cache-size', String(100 * 1024 * 1024));
    }
  } catch {}
  process.env.GEMINI_ENABLE_LOCAL_FILE_SYSTEM ??= 'true';
  manager = require('./enhance.cjs').install(electron, {
    registerShortcuts:false, locale:'zh',
    editor:path.join(process.env.SystemRoot,'System32','notepad.exe'),
  });
  // Never inject the legacy picker helper. The optional default-tasks-mode
  // userscript is managed separately and is disabled by default.
  app.on('web-contents-created',(_event,wc)=>{
    wc.on('will-prevent-unload',event=>{
      if(isQuitting) event.preventDefault();
    });
    wc.on('before-input-event',(event,key)=>{
      if(!host || key.type!=='keyDown' || key.isAutoRepeat || !key.control || key.meta) return;
      if(key.shift && !key.alt && ['KeyT','KeyU'].includes(key.code)) {
        event.preventDefault(); open(key.code==='KeyT'?'tasks':'userscripts');
      } else if(!key.shift && key.alt && key.code==='KeyY') {
        event.preventDefault(); void manager.toggleAutoAllow();
      }
    });
  });
}

function register(ipc, authorized) {
  // Keep all new IPC scoped to the packaged settings view, never to the chat page.
  const guard = ev => authorized(ev) && ev.senderFrame===ev.sender.mainFrame &&
    ev.senderFrame.url==='app://bundle/src/settings/settings.html';
  manager.registerSettingsIpc({handleIpc(channel,handler){
    ipc.handleIpc(channel,async(ev,arg)=>{
      if(!guard(ev)) return null;
      const toggle=arg?.toggleScript;
      if(channel==='settings:set-userscripts-config' && toggle?.enabled===true &&
          (toggle.id||toggle.filename)==='builtin:auto-allow-actions.js') {
        if(!manager.getConfig().enabledBuiltins.includes('auto-allow-actions.js')) await manager.toggleAutoAllow();
        return manager.getLiveState();
      }
      return handler(ev,arg);
    });
  }},guard);
  ipc.handleIpc('settings:enhanced-status',ev=>{
    if(!guard(ev)||!host) return null;
    const tab=pendingTab; pendingTab=undefined;
    const accountKey=host.account()||'';
    const consent=!!granted&&granted===accountKey;
    return {...host.status(),computer:computer.status(),accountKey,grantRevision,tab,registration:consent?registration:'waiting',consent,...(consent?activity.state():{})};
  });
  ipc.handleIpc('settings:enhanced-computer-session',(ev,arg)=>{
    if(!guard(ev))return {ok:false,reason:'settings'};
    if(arg?.enabled===false){
      if(arg.accountKey!==host.account()||arg.grantRevision!==grantRevision)return {ok:false,reason:'account'};
      return computer.stop();
    }
    if(arg?.enabled!==true||!ev.sender.isFocused())return {ok:false,reason:'focus'};
    return computer.start(arg);
  });
  ipc.handleIpc('settings:enhanced-policy',async ev=>{
    if(!guard(ev)||!host||typeof host.policy!=='function') return null;
    const r=await host.policy();
    if(!r) return null;
    return {
      commandSandbox: r.command_sandbox===true,
      restrictFileTools: r.restrict_file_tools!==false,
      browserTools: r.browser_tools===true,
      browserScriptTools: r.browser_script_tools===true,
      useAntigravityMcp: r.use_antigravity_mcp===true,
      fileBackups: r.file_backups===true,
    };
  });
  ipc.handleIpc('settings:enhanced-set-policy',async(ev,p)=>{
    if(!guard(ev)||!host||typeof host.setPolicy!=='function'||!p||typeof p!=='object') return false;
    const patchObj={};
    for(const k of ['commandSandbox','restrictFileTools','browserTools','browserScriptTools','useAntigravityMcp','fileBackups']){
      if(typeof p[k]==='boolean') patchObj[k]=p[k];
    }
    if(Object.keys(patchObj).length===0) return false;
    const res=await host.setPolicy(patchObj);
    return !!res;
  });
  ipc.handleIpc('settings:enhanced-get-proxy',ev=>{
    if(!guard(ev)) return null;
    return {...currentProxy, systemProxy: proxyMod.readWindowsSystemProxy()};
  });
  ipc.handleIpc('settings:enhanced-set-proxy',async(ev,input)=>{
    if(!guard(ev)||!input||typeof input!=='object') return {ok:false,error:'invalid'};
    const saved=proxyMod.saveProxyConfig(base,input);
    if(!saved.ok) return saved;
    currentProxy=saved.config;
    const nativeRes=proxyMod.syncNativeProxyResolver(currentProxy);
    const sysProxy=proxyMod.readWindowsSystemProxy();
    const connCfg=proxyMod.toConnectorProxyConfig(currentProxy,sysProxy);
    proxyMod.applyProxyEnv(process.env,connCfg,originalProxyEnv);
    await applyProxyToAllSessions(currentProxy);
    let connectorApplied=false;
    if(host && typeof host.setProxy==='function'){
      try{
        const r=await host.setProxy(connCfg);
        connectorApplied=Boolean(r && r.ok===true);
      }catch{}
    }
    const nativeChanged=Boolean(
      bootNativeProxyFlags &&
      (bootNativeProxyFlags.enableProxyResolver!==nativeRes.enableProxyResolver || bootNativeProxyFlags.directConnection!==nativeRes.directConnection)
    );
    const restartRecommended=Boolean(
      nativeChanged ||
      (bootConnectorProxy &&
        (bootConnectorProxy.mode!==connCfg.mode || bootConnectorProxy.url!==connCfg.url || bootConnectorProxy.bypass!==connCfg.bypass))
    );
    return {ok:true,config:currentProxy,systemProxy:sysProxy,connectorApplied,restartRecommended};
  });
  ipc.handleIpc('settings:enhanced-test-proxy',async(ev,input)=>{
    if(!guard(ev)) return {ok:false,error:'unauthorized'};
    const norm=proxyMod.normalizeProxyConfig(input && typeof input==='object' ? input : currentProxy);
    if(!norm.ok) return {ok:false,error:norm.error};
    const testCfg=norm.config;
    const chrome=proxyMod.toChromiumProxyConfig(testCfg);
    const start=Date.now();
    const part=`temp-proxy-test-${start}-${Math.random().toString(36).slice(2,7)}`;
    const sess=electron.session.fromPartition(part,{cache:false});
    tempTestProxyAuth=chrome.auth ? {...chrome.auth,used:false} : null;
    try{
      await proxyMod.applySessionProxy(sess,testCfg);
      if(typeof sess.fetch!=='function'){
        return {ok:false,error:'Session fetch is unavailable',latencyMs:Date.now()-start};
      }
      const controller=new AbortController();
      const timer=setTimeout(()=>controller.abort(),8000);
      try{
        const resp=await sess.fetch(TEST_PROXY_URL,{signal:controller.signal,redirect:'manual'});
        return {ok:resp.status>=200 && resp.status<400,status:resp.status,latencyMs:Date.now()-start};
      }finally{
        clearTimeout(timer);
      }
    }catch(err){
      return {ok:false,error:err?.message||String(err),latencyMs:Date.now()-start};
    }finally{
      tempTestProxyAuth=null;
      try{await sess.closeAllConnections?.();}catch{}
    }
  });
  function deviceCommand(channel,method,params=()=>[]){
    ipc.handleIpc('settings:'+channel,async(ev,arg)=>{
      if(!guard(ev)||typeof host?.[method]!=='function')return {ok:false,error:'connector-unavailable'};
      const accountKey=host.account()||'';
      if(!accountKey || granted!==accountKey)return {ok:false,error:'not-authorized'};
      const revision=grantRevision;
      if(arg?.accountKey!==accountKey || arg.grantRevision!==revision)return {ok:false,error:'account-changed'};
      const stale=()=>revision!==grantRevision || host.account()!==accountKey;
      try{
        const r=await host[method](...params(arg),accountKey);
        if(stale())return {ok:false,error:'account-changed'};
        if(!r)return {ok:false,error:'timeout-or-disconnected'};
        const partialErrors=Array.isArray(r.partial_errors)?r.partial_errors:[];
        if(r.ok!==true)return {ok:false,error:r.error||'failed',partialErrors};
        if(method!=='listDevices')return {ok:true};
        return {
          ok:true,accountKey,partialErrors,
          currentDeviceId:typeof r.current_device_id==='string'?r.current_device_id:'',
          devices:Array.isArray(r.devices)?r.devices:[],
        };
      }catch(err){
        return {ok:false,error:stale()?'account-changed':err?.message||String(err)};
      }
    });
  }
  deviceCommand('enhanced-devices','listDevices');
  deviceCommand('enhanced-unregister-device','unregisterDevice',arg=>{
    const id=typeof arg.deviceId==='string'?arg.deviceId.trim():'';
    if(!id)throw Error('device_id is required');
    return [id,Number.isInteger(arg.targetSurface)?arg.targetSurface:0];
  });
  deviceCommand('enhanced-reregister-device','reregisterDevice');
  ipc.handleIpc('settings:enhanced-attach',async(ev,folder)=>{
    if(!guard(ev)||!host)return null;
    return bridge.attach(host,()=>granted,folder);
  });
  ipc.handleIpc('settings:enhanced-copy',(ev,text)=>{
    if(!guard(ev)||typeof text!=='string'||!text.trim()||text.length>120000)return false;
    electron.clipboard.writeText(text);
    return true;
  });
  // Place a reviewed draft into the Gemini input box. Never sends anything.
  // The helper script is tiny, bundled, and loaded on demand; it does not depend
  // on the user's script toggles, but still obeys safe mode and the URL allow-list.
  ipc.handleIpc('settings:enhanced-fill',async(ev,text)=>{
    if(!guard(ev)||typeof text!=='string'||!text.trim()||text.length>120000)return {error:'text'};
    const wc=host.chat();
    if(!wc||wc.isDestroyed()||!manager.isAllowedTargetUrl(wc.getURL()))return {error:'page'};
    if(manager.isSafeMode())return {error:'safe-mode'};
    try{
      if(!await wc.executeJavaScript('typeof window.__geInsertDraft==="function"')){
        const src=fs.readFileSync(path.join(__dirname,'_insert-local-draft.js'),'utf8');
        await wc.executeJavaScript(src,{userGesture:false});
      }
      const res=await wc.executeJavaScript(`window.__geInsertDraft(${JSON.stringify(text)})`);
      return res?.ok?{ok:true}:{error:'input'};
    }catch{return {error:'input'};}
  });
  ipc.handleIpc('settings:enhanced-inventory',async(ev,folder)=>{
    if(!guard(ev)||!host)return null;
    let selected;
    if(folder!==undefined){
      if(!await bridge.mounted(host,granted,folder)||!guard(ev))return {error:'not-mounted'};
      selected=folder;
    }else{
      const pick=await electron.dialog.showOpenDialog(host.mainWindow(),{
        title:'生成离线清单 · 只读，不上传',buttonLabel:'列出此文件夹',properties:['openDirectory','dontAddToRecent'],
      });
      if(pick.canceled||!pick.filePaths[0]||!guard(ev))return null;
      selected=pick.filePaths[0];
    }
    const file=path.join(path.dirname(process.execPath),'EnhancedTasks.exe');
    let okHash=false;
    try{okHash=await verifyHashAsync(file,'__INVENTORY_HASH__');}catch{okHash=false;}
    if(!okHash)return {error:'integrity'};
    return new Promise(resolve=>{
      const child=require('node:child_process').execFile(file,['--inventory'],{windowsHide:true,timeout:9000,maxBuffer:2*1024*1024},(error,out)=>{
        if(error)return resolve({error:'failed'});
        try{resolve(JSON.parse(out))}catch{resolve({error:'invalid'})}
      });
      child.stdin.on('error',()=>{});
      child.stdin.end(JSON.stringify({folder:selected}));
    });
  });
  ipc.handleIpc('settings:enhanced-tasks',async(ev,enabled)=>{
    if(!guard(ev)||!host || typeof enabled!=='boolean')return false;
    const key=host.account();
    if(!enabled){
      computer.stop();
      setGranted('');
      if(key){
        userDisconnected.add(key);
        consentSet.delete(key);
      }
      saveConsent();
      host.disconnect();
      return true;
    }
    if(!key || host.status().mode!==9)return false;
    userDisconnected.delete(key);
    setGranted(key);consentSet.add(key);saveConsent();host.authorize();return true;
  });
}
function open(tab) {
  if(!host || !['tasks','userscripts'].includes(tab)) return;
  pendingTab=tab;
  const existing=host.settings();
  host.command({cmd:'OPEN_SETTINGS'});
  if(existing && !existing.isDestroyed() && !existing.isLoading()) existing.send('enhanced:tab',tab);
}
function menu(wc,params) {
  if(!manager.isAllowedTargetUrl(wc.getURL()))return [];
  return manager.buildContextMenuItems({webContents:wc,params,includeDevTools:manager.isDevToolsMenuEnabled(),includeRefresh:false,locale:'zh'});
}
function ready(api) {
  host=api;
  electron.ipcMain?.on('enhanced:task-handoff-epoch',onHandoffEpoch);
  const command=cmd=>host.command({cmd});
  const quit=()=>{
    if(isQuitting)return;
    isQuitting=true;
    computer.pause();
    armExitWatchdog(2500);
    command('QUIT');
  };
  try {
    const icon=nativeImage.createFromPath(path.resolve(__dirname,'../assets/icon.png'));
    tray=new Tray(icon.resize({width:20,height:20}));
    tray.setToolTip('Gemini Enhanced · 电脑控制：已关闭');
    tray.on('click',()=>command(host.mainWindow()?.isVisible()&&!host.mainWindow().isMinimized()?'HIDE':'SHOW'));
    tray.setContextMenu(Menu.buildFromTemplate([
      {label:'显示 Gemini Enhanced',click:()=>command('SHOW')},
      {label:'立即停止并关闭电脑控制',click:()=>computer.stop()},
      {label:'Tasks · 本地任务',click:()=>open('tasks')},
      {label:'脚本管理',click:()=>open('userscripts')},
      {label:'重新加载',click:()=>command('RELOAD')},
      {label:'停用所有脚本',click:()=>manager.disableAllScripts({reloadPages:true})},
      {type:'separator'},
      {label:'关闭主窗口时退出',type:'checkbox',checked:quitOnClose,click:setQuitOnClose},
      {label:'退出',click:quit},
    ]));
  } catch(error) { tray?.destroy(); tray=null; console.warn('Tray unavailable:',error.message); }
  // Keep rendering unthrottled while visible OR while a reply turn is actively
  // generating (matching upstream syncBackgroundThrottling), and only enable
  // Chromium background throttling when hidden/minimized and idle.
  const mainWin = host.mainWindow();
  syncThrottlingState = () => {
    try {
      const win = host?.mainWindow?.();
      if (!win || win.isDestroyed?.()) return;
      const generating = activeTurns > 0 || postTurnTimer !== null;
      // Do not wrap page rAF or pause CSS on blur: both can stall Angular rendering.
      const hiddenOrMin = Boolean(
        (typeof win.isVisible === 'function' && !win.isVisible()) ||
        (typeof win.isMinimized === 'function' && win.isMinimized())
      );
      const shouldBgThrottle = !generating && hiddenOrMin;
      for (const view of (win.contentView?.children || [])) {
        const wc = view?.webContents;
        if (wc && !wc.isDestroyed?.() && typeof wc.setBackgroundThrottling === 'function') {
          wc.setBackgroundThrottling(shouldBgThrottle);
        }
      }
    } catch {}
  };
  if (mainWin && typeof mainWin.on === 'function') {
    mainWin.on('close',()=>{
      // The native close handler may already have hidden the window to tray.
      if(quitOnClose && tray && !isQuitting) setImmediate(quit);
    });
    mainWin.on('hide', syncThrottlingState);
    mainWin.on('minimize', syncThrottlingState);
    mainWin.on('show', syncThrottlingState);
    mainWin.on('restore', syncThrottlingState);
    mainWin.on('focus', syncThrottlingState);
  }
  syncThrottlingState();
  let autoTimer = null;
  let resumeReconnectTimer = null;
  let quitting = false;
  const scheduleResumeReconnect = () => {
    if (quitting || !host) return;
    if (resumeReconnectTimer) clearTimeout(resumeReconnectTimer);
    resumeReconnectTimer = setTimeout(() => {
      resumeReconnectTimer = null;
      if (quitting || !host) return;
      try { host.refreshToken?.(); } catch {}
      const key = granted || host.account?.() || '';
      if (key && granted === key && typeof host.reregisterDevice === 'function') {
        void Promise.resolve(host.reregisterDevice(key)).catch(() => {});
      }
      scheduleAutoConsent(1500);
    }, 1500);
    resumeReconnectTimer.unref?.();
  };
  const pm = electron.powerMonitor;
  // Windows may resume while the sign-in screen is still locked. Both
  // conditions must clear before even a previously enabled account can arm.
  const powerEvents={
    'lock-screen':()=>{locked=true;handoffEpoch=null;computer.pause();},
    'unlock-screen':()=>{locked=false;scheduleResumeReconnect();},
    suspend:()=>{suspended=true;handoffEpoch=null;computer.pause();},
    resume:()=>{suspended=false;scheduleResumeReconnect();},
  };
  for(const [event,handler] of Object.entries(powerEvents))pm?.on?.(event,handler);
  let cleanedUp = false;
  const cleanupUi = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    electron.ipcMain?.removeListener('enhanced:task-handoff-epoch',onHandoffEpoch);
    if (resumeReconnectTimer) { clearTimeout(resumeReconnectTimer); resumeReconnectTimer = null; }
    for(const [event,handler] of Object.entries(powerEvents))pm?.removeListener?.(event,handler);
    try { tray?.destroy(); } catch {}
    tray = null;
    try { manager.uninstall(); } catch {}
  };
  // Auto-consent + auto-register with adaptive backoff: poll quickly (1.5s)
  // until the active account is authorized, then back off to 15s (and skip
  // work while hidden & already authorized) to avoid main-process wakeups.
  app.on('before-quit',()=>{
    isQuitting=true;
    quitting=true;
    computer.pause();
    if(autoTimer){clearTimeout(autoTimer);autoTimer=null;}
    if(resumeReconnectTimer){clearTimeout(resumeReconnectTimer);resumeReconnectTimer=null;}
    if(postTurnTimer){clearTimeout(postTurnTimer);postTurnTimer=null;}
    if(turnWatchdog){clearTimeout(turnWatchdog);turnWatchdog=null;}
    activeTurns=0;
    armExitWatchdog(2500);
  });
  app.on('will-quit',cleanupUi);
  app.once('quit',()=>{
    if(exitWatchdog){clearTimeout(exitWatchdog);exitWatchdog=null;}
    cleanupUi();
    killSpawnedChildren();
    armHardExit(1500);
  });
  const scheduleAutoConsent = delay => {
    if (quitting) return;
    if (autoTimer) clearTimeout(autoTimer);
    autoTimer = setTimeout(runAutoConsent, delay);
    autoTimer.unref?.();
  };
  const runAutoConsent = () => {
    autoTimer = null;
    if (quitting || !host) return;
    const win = host.mainWindow();
    const hidden = !!(win && !win.isDestroyed?.() && typeof win.isVisible === 'function' && !win.isVisible());
    const key = host.account();
    if(key&&granted===key&&registration==='registered')void computer.restore();
    if (hidden && key && granted === key) {
      scheduleAutoConsent(15000);
      return;
    }
    const s = host.status();
    if (s.native && s.mode === 9 && key) {
      if (granted !== key && !userDisconnected.has(key)) {
        setGranted(key);
        consentSet.add(key);
        saveConsent();
        host.authorize();
      }
      scheduleAutoConsent(granted === key || userDisconnected.has(key) ? 15000 : 1500);
      return;
    }
    scheduleAutoConsent(2000);
  };
  scheduleAutoConsent(1200);
  if (mainWin && typeof mainWin.on === 'function') {
    mainWin.on('focus', () => { if (!granted) scheduleAutoConsent(300); });
  }

  if(process.argv.includes('--tasks'))open('tasks');
  if(process.argv.includes('--scripts'))open('userscripts');
}
// Runs in an isolated renderer world. Inspect only the last turn: a previous
// answer or a completed thinking panel is not evidence of a rendered reply.
function replyLayoutState() {
  const turn = document.querySelectorAll('.conversation-container');
  const last = turn[turn.length - 1];
  if (!last) return 'no-turn';
  const responses = last.querySelectorAll('model-response');
  const response = responses[responses.length - 1];
  if (!response) return 'no-response';
  let state = 'no-body';
  const thoughts = 'spark-thinking-steps, .spark-thinking-container, model-thoughts, .thoughts-container, .thoughts-wrapper, .thoughts-content, [data-test-id="thoughts-content"]';
  for (const body of response.querySelectorAll('message-content, .response-container-content .markdown')) {
    if (body.closest(thoughts)) continue;
    const el = body.querySelector('.markdown') || body;
    if (!el.textContent.trim() && !el.querySelector('img[src], video, audio, canvas')) continue;
    if (el.checkVisibility({opacityProperty:true, visibilityProperty:true, contentVisibilityAuto:true}) && el.getBoundingClientRect().height > 0) {
      return 'body-layout';
    }
    state = 'body-hidden';
  }
  return state;
}

async function checkCompletedReply(wc, url) {
  try {
    const current = () => !isQuitting && !wc.isDestroyed() && host.chat() === wc && wc.getURL() === url;
    if (!wc || !manager.isAllowedTargetUrl(url) || manager.detectSurface(url) !== 'main' || !current() || manager.isSafeMode()) return;
    const state = await wc.executeJavaScriptInIsolatedWorld(1001, [{code:`(${replyLayoutState})()`}]);
    if (!current() || activeTurns || postTurnTimer) return;
    if (!['no-turn', 'no-response', 'no-body', 'body-hidden', 'body-layout'].includes(state)) return;
    // Keep just the latest observation. Never persist page text or identifiers.
    await fs.promises.writeFile(path.join(logs, 'last-reply.log'), `${new Date().toISOString()} ${state}\n`);
  } catch { /* Navigation or shutdown can invalidate the renderer mid-check. */ }
}

function turn(enabled, phase) {
  if (phase === 'complete') {
    activeTurns = Math.max(0, activeTurns - 1);
    if (activeTurns === 0) {
      if (turnWatchdog) { clearTimeout(turnWatchdog); turnWatchdog = null; }
      if (postTurnTimer) clearTimeout(postTurnTimer);
      const wc = host?.chat?.();
      const url = wc && !wc.isDestroyed() ? wc.getURL() : null;
      postTurnTimer = setTimeout(() => {
        postTurnTimer = null;
        syncThrottlingState();
        void checkCompletedReply(wc, url);
      }, 2000);
      postTurnTimer.unref?.();
    }
    return;
  }
  if (granted) activity.turn(enabled);
  activeTurns += 1;
  if (postTurnTimer) { clearTimeout(postTurnTimer); postTurnTimer = null; }
  if (turnWatchdog) clearTimeout(turnWatchdog);
  turnWatchdog = setTimeout(() => {
    turnWatchdog = null;
    activeTurns = 0;
    syncThrottlingState();
  }, 5 * 60 * 1000);
  turnWatchdog.unref?.();
  syncThrottlingState();
}
module.exports={computerRequest:computer.request,turn,tool:msg=>{if(granted)activity.tool(msg)},nativeForced:()=>!process.argv.includes('--web-login'),boot,register,open,ready,menu,logs,crashes,stateDir,consented,notify,stream,spawn,hasTray:()=>!!tray};
