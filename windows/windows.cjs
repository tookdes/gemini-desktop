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
const consentFile=path.join(base,'consent.json');
let consentSet=new Set();
const userDisconnected=new Set();
const hashCache=new Map();
const trackedSessions=new Set();
const TEST_PROXY_URL='https://www.googleapis.com/generate_204';
let originalProxyEnv={};
let currentProxy=proxyMod.defaultProxyConfig();
let bootConnectorProxy=null;
let tempTestProxyAuth=null;
let manager, tray, host, pendingTab, granted='', registration='waiting';
let activeTurns = 0, postTurnTimer = null, turnWatchdog = null, syncThrottlingState = () => {};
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
function consented(key,present){
  if(!present || !key){activity.clear();granted='';registration='waiting';return false;}
  if(userDisconnected.has(key)){activity.clear();granted='';registration='waiting';return false;}
  if(granted===key || consentSet.has(key)){granted=key;return true;}
  activity.clear();granted='';registration='waiting';return false;
}
function notify(status){
  if(['registered','registration-failed','waiting'].includes(status)) registration=status;
}
function spawn(file,sha){
  if(!verifyHashSync(file,sha))throw Error('Enhanced Tasks integrity check failed. Rebuild the preview.');
  const sysProxy=proxyMod.readWindowsSystemProxy();
  const childEnv=proxyMod.applyConnectorStartupEnv({...process.env},proxyMod.toConnectorProxyConfig(currentProxy,sysProxy),originalProxyEnv);
  const child=require('node:child_process').spawn(file,['--stdio'],{stdio:['pipe','pipe','pipe'],windowsHide:true,env:childEnv});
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
  originalProxyEnv=proxyMod.snapshotProxyEnv(process.env);
  currentProxy=proxyMod.loadProxyConfig(base);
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
    registerShortcuts:false, autoThrottle:false, locale:'zh',
    editor:path.join(process.env.SystemRoot,'System32','notepad.exe'),
  });
  // NOTE: no page-side auto-clicking is injected. The earlier task-mode helper
  // that clicked the model picker was disabled because it could trigger sends.
  app.on('web-contents-created',(_event,wc)=>{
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
    return {...host.status(),accountKey,tab,registration,consent:!!granted&&granted===accountKey,...activity.state()};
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
    const restartRecommended=Boolean(
      bootConnectorProxy &&
      (bootConnectorProxy.mode!==connCfg.mode || bootConnectorProxy.url!==connCfg.url || bootConnectorProxy.bypass!==connCfg.bypass)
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
  ipc.handleIpc('settings:enhanced-devices',async ev=>{
    if(!guard(ev)||!host||typeof host.listDevices!=='function') return {ok:false,error:'connector-unavailable'};
    const accountKey=host.account()||'';
    if(!accountKey || !granted || granted!==accountKey) return {ok:false,error:'not-authorized',accountKey};
    try{
      const r=await host.listDevices();
      if(!r) return {ok:false,error:'timeout-or-disconnected',accountKey};
      if(r.ok!==true) return {ok:false,error:r.error||'failed',partialErrors:Array.isArray(r.partial_errors)?r.partial_errors:[],accountKey};
      if((host.account()||'')!==accountKey) return {ok:false,error:'account-changed',accountKey:host.account()||''};
      return {
        ok:true,
        accountKey,
        currentDeviceId: typeof r.current_device_id==='string'?r.current_device_id:'',
        devices: Array.isArray(r.devices)?r.devices:[],
        partialErrors: Array.isArray(r.partial_errors)?r.partial_errors:[],
      };
    }catch(err){
      return {ok:false,error:err?.message||String(err),accountKey};
    }
  });
  ipc.handleIpc('settings:enhanced-unregister-device',async(ev,arg)=>{
    if(!guard(ev)||!host||typeof host.unregisterDevice!=='function') return {ok:false,error:'connector-unavailable'};
    const accountKey=host.account()||'';
    if(!accountKey || !granted || granted!==accountKey) return {ok:false,error:'not-authorized'};
    const expectedAccount=typeof arg?.accountKey==='string'?arg.accountKey:'';
    if(expectedAccount && expectedAccount!==accountKey) return {ok:false,error:'account-changed'};
    const deviceId=typeof arg==='string'?arg.trim():typeof arg?.deviceId==='string'?arg.deviceId.trim():'';
    const targetSurface=Number.isInteger(arg?.targetSurface)?arg.targetSurface:0;
    if(!deviceId) return {ok:false,error:'device_id is required'};
    try{
      const r=await host.unregisterDevice(deviceId,targetSurface);
      if(!r) return {ok:false,error:'timeout-or-disconnected'};
      if(r.ok!==true) return {ok:false,error:r.error||'failed'};
      return {ok:true};
    }catch(err){
      return {ok:false,error:err?.message||String(err)};
    }
  });
  ipc.handleIpc('settings:enhanced-reregister-device',async ev=>{
    if(!guard(ev)||!host||typeof host.reregisterDevice!=='function') return {ok:false,error:'connector-unavailable'};
    const accountKey=host.account()||'';
    if(!accountKey || !granted || granted!==accountKey) return {ok:false,error:'not-authorized'};
    try{
      const r=await host.reregisterDevice();
      if(!r) return {ok:false,error:'timeout-or-disconnected'};
      if(r.ok!==true) return {ok:false,error:r.error||'failed'};
      return {ok:true};
    }catch(err){
      return {ok:false,error:err?.message||String(err)};
    }
  });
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
      granted='';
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
    granted=key;consentSet.add(key);saveConsent();host.authorize();return true;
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
  const command=cmd=>host.command({cmd});
  manager.attachRenderThrottle(host.mainWindow());
  try {
    const icon=nativeImage.createFromPath(path.resolve(__dirname,'../assets/icon.png'));
    tray=new Tray(icon.resize({width:20,height:20}));
    tray.setToolTip('Gemini Enhanced · Windows');
    tray.on('click',()=>command(host.mainWindow()?.isVisible()&&!host.mainWindow().isMinimized()?'HIDE':'SHOW'));
    tray.setContextMenu(Menu.buildFromTemplate([
      {label:'显示 Gemini Enhanced',click:()=>command('SHOW')},
      {label:'Tasks · 本地任务',click:()=>open('tasks')},
      {label:'脚本管理',click:()=>open('userscripts')},
      {label:'重新加载',click:()=>command('RELOAD')},
      {label:'停用所有脚本',click:()=>manager.disableAllScripts({reloadPages:true})},
      {type:'separator'},{label:'退出',click:()=>command('QUIT')},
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
      manager?.throttle?.setWindowGenerating?.(win, generating);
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
    mainWin.on('hide', syncThrottlingState);
    mainWin.on('minimize', syncThrottlingState);
    mainWin.on('show', syncThrottlingState);
    mainWin.on('restore', syncThrottlingState);
    mainWin.on('focus', syncThrottlingState);
  }
  syncThrottlingState();
  app.once('before-quit',()=>{
    if(postTurnTimer){clearTimeout(postTurnTimer);postTurnTimer=null;}
    if(turnWatchdog){clearTimeout(turnWatchdog);turnWatchdog=null;}
    activeTurns=0;
    tray?.destroy();tray=null;manager.uninstall();
  });
  // Auto-consent + auto-register with adaptive backoff: poll quickly (1.5s)
  // until the active account is authorized, then back off to 15s (and skip
  // work while hidden & already authorized) to avoid main-process wakeups.
  let autoTimer = null;
  let quitting = false;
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
    if (hidden && key && granted === key) {
      scheduleAutoConsent(15000);
      return;
    }
    const s = host.status();
    if (s.native && s.mode === 9 && key) {
      if (granted !== key && !userDisconnected.has(key)) {
        granted = key;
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
  app.once('before-quit',()=>{quitting=true;if(autoTimer){clearTimeout(autoTimer);autoTimer=null;}});
  if(process.argv.includes('--tasks'))open('tasks');
  if(process.argv.includes('--scripts'))open('userscripts');
}
function turn(enabled, phase) {
  if (phase === 'complete') {
    activeTurns = Math.max(0, activeTurns - 1);
    if (activeTurns === 0) {
      if (turnWatchdog) { clearTimeout(turnWatchdog); turnWatchdog = null; }
      if (postTurnTimer) clearTimeout(postTurnTimer);
      postTurnTimer = setTimeout(() => {
        postTurnTimer = null;
        syncThrottlingState();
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
module.exports={turn,tool:msg=>{if(granted)activity.tool(msg)},nativeForced:()=>!process.argv.includes('--web-login'),boot,register,open,ready,menu,logs,crashes,stateDir,consented,notify,stream,spawn,hasTray:()=>!!tray};
