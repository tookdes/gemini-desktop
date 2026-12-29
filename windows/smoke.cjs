// Run against a disposable copy, never using a real browser profile.
'use strict';
const {app,webContents}=require('electron');
const fs=require('node:fs'),path=require('node:path');
const dir=__dirname;
const profile=fs.mkdtempSync(path.join(dir,'profile-'));
app.setPath('appData',profile);
app.on('session-created',session=>session.webRequest.onBeforeRequest({urls:['https://*/*','http://*/*']},(_,done)=>done({cancel:true})));
const file=path.join(dir,'smoke.json');
const result={events:[]};
function save(){fs.writeFileSync(file,JSON.stringify(result,null,2));}
function finish(code,reason){result.exit=code;result.reason=reason;save();app.exit(code);}
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){for(let i=0;i<100;i++){const r=await fn();if(r)return r;await delay(110);}throw Error('Timed out: '+fn.toString())}
const contents=page=>webContents.getAllWebContents().find(wc=>wc.getURL()==='app://bundle/src/'+page);
const watch=setTimeout(()=>finish(1,'Watchdog'),32000);
app.on('web-contents-created',(_e,wc)=>{
  wc.on('did-finish-load',()=>{const url=wc.getURL();result.events.push(url.startsWith('app://bundle/')?url.split('?')[0]:'network');save()});
  wc.on('console-message',(_,d)=>{if(d.level==='error'&&wc.getURL().startsWith('app://bundle/') && !wc.getURL().includes('sign_in')){result.events.push(String(d.message).slice(0,400));save()}});
  wc.on('did-finish-load',()=>wc.executeJavaScript('window.addEventListener("error",e=>console.error("GE-ERR",e.message,e.filename,e.lineno,e.colno));window.addEventListener("unhandledrejection",e=>console.error("GE-REJ",String(e.reason&&e.reason.stack||e.reason)));').catch(()=>{}));
});
process.on('uncaughtException',e=>finish(1,String(e.stack).slice(0,600)));
// Exercise the installed Electron accelerator parser and OS registration, not
// just a mocked success. The test dialog always refuses and has no transport.
async function probeComputerPrompt(){
  const {globalShortcut}=require('electron');
  const {create}=require('./resources/app/src/computer-use.cjs');
  const owner=()=>({accountKey:'smoke',grantRevision:1});
  let shortcut,registered=false,commands=0;
  const controller=create({owner,send(){commands++;},electron:{globalShortcut,dialog:{
    async showMessageBox(options){
      shortcut=controller.status().shortcut;
      registered=globalShortcut.isRegistered(shortcut.replace('Ctrl+','Control+')) && options.detail.includes(shortcut);
      return {response:0,checkboxChecked:false};
    }
  }}});
  const reply=await controller.start(owner());
  if(!registered||reply.reason!=='declined'||commands||globalShortcut.isRegistered(shortcut.replace('Ctrl+','Control+')))
    throw Error('Computer Use prompt/stop shortcut check failed: '+reply.reason);
  return {shortcut,registered,commands,released:true};
}
async function run(){
  const top=await until(()=>contents('top_bar/top_bar.html'));
  await until(()=>top.executeJavaScript('!!document.querySelector("#ge-tasks")'));
  const open=tab=>top.executeJavaScript(`document.getElementById('ge-${tab}').click()`);
  await delay(600);
  await open('tasks');
  const settings=await until(()=>contents('settings/settings.html'));
  const js=code=>settings.executeJavaScript(code);
  await until(()=>js('!!document.getElementById("btn-tab-tasks")'));
  await until(()=>js('document.querySelector(".tab-content.active")?.id==="pane-tasks"'));
  await until(()=>js('document.querySelector("#ge-task-card strong")?.textContent?.trim().length>0'));
  await delay(300);
  result.status=await js('window.settingsApi.getEnhancedStatus()');
  result.computerUse=await js(`({
    loaded: typeof window.settingsApi.setComputerSession==='function',
    locked: document.querySelector('#ge-computer-toggle')?.disabled===true,
    off: document.querySelector('#ge-computer-toggle')?.getAttribute('aria-checked')==='false',
    persistent: document.querySelector('#ge-computer-toggle')?.getAttribute('role')==='switch' && document.querySelector('#ge-computer')?.textContent.includes('不限时，重启后自动恢复'),
    singleConsent: document.querySelector('#ge-computer')?.textContent.includes('开启时确认一次'),
    shortcut: document.querySelector('#ge-computer')?.textContent.includes('Ctrl+Alt+F10')
  })`);
  if(!Object.values(result.computerUse).every(Boolean) || result.status?.computer?.available!==false)
    throw Error('Computer Use should be disabled without native login');
  result.dom=await js(`({tabs:[...document.querySelectorAll('.nav-item')].map(t=>t.id),active:document.querySelector('.tab-content.active')?.id,card:document.querySelector('#ge-task-card')?.innerText,hasAddFolder:!!document.getElementById('label-add-connected-folder')})`);
  save();
  const image=async name=>{try{const img=await settings.capturePage();fs.writeFileSync(path.join(dir,name+'.png'),img.toPNG())}catch{result.screenshotUnavailable=true}};
  await image('tasks');
  const fixture=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'gemini-inventory-'));
  const example=path.join(fixture,'文档示例.md');
  fs.writeFileSync(example,'test','utf8');
  const dialog=require('electron').dialog,original=dialog.showOpenDialog;
  try {
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[fixture]});
    const inventory=await js('window.settingsApi.runInventory()');
    result.inventory=!!inventory?.output?.includes('文档示例.md');
    result.stateText=await js(`({card:document.querySelector('#ge-task-card').innerText,live:document.querySelector('#ge-task-card').dataset.live})`);
  } finally {
    dialog.showOpenDialog=original;
    fs.unlinkSync(example);fs.rmdirSync(fixture);
  }
  try{const title=await top.capturePage();fs.writeFileSync(path.join(dir,'title.png'),title.toPNG())}catch{result.screenshotUnavailable=true}
  await js('document.getElementById("btn-tab-userscripts").click()');
  await delay(650);
  result.scripts=await js(`({active:document.querySelector('.tab-content.active')?.id,text:document.getElementById('pane-userscripts')?.innerText.slice(0,500)})`);
  await image('scripts');
  result.config=JSON.parse(fs.readFileSync(path.join(profile,'Gemini Enhanced','gemini-userscripts','userscripts.json'),'utf8')).enabledBuiltins;
  if (result.config.includes('default-tasks-mode.js')) throw Error('Default Tasks must be opt-in');
  if (result.config.includes('focus-input-after-voice.js')) throw Error('Voice focus must be opt-in');
  if (result.config.includes('batch-delete-chats.js')) throw Error('Batch delete must be opt-in');
  if (result.config.includes('task-thinking-level.js')) throw Error('Task thinking must be opt-in');
  if (result.config.includes('continue-in-new-task.js') || !await js(`window.settingsApi.getUserscripts().then(r=>r.scripts.some(s=>s.id==='builtin:continue-in-new-task.js' && !s.enabled))`))
    throw Error('Continue in New Task must be present and opt-in');
  result.thinkingLevels = await require('./task-thinking.smoke.cjs')(js, until);
  save();
  result.taskMode = await require('./task-mode.smoke.cjs')();
  save();
  result.batchDelete = await require('./batch-delete.smoke.cjs')();
  save();
  result.continueTask=await require('./continue-task.smoke.cjs')(until);
  save();
  result.computerPrompt=await probeComputerPrompt();
  result.desktopLaunchCard=await require('./computer-use.smoke.cjs')(until);
  save();
  result.connectorProbe=await require('./resources/app/src/main.js').probe();
  const pass = result.inventory && result.connectorProbe === 'connected' &&
    result.stateText?.card && result.stateText?.live === 'false' &&
    result.dom.active === 'pane-tasks' && result.dom.hasAddFolder && result.dom.card &&
    result.scripts.active === 'pane-userscripts' && result.status?.active && !result.status?.native &&
    result.status?.bundled && result.status?.enabled &&
    ['export-chat.js', 'wide-chat.js', 'hide-suggestions.js'].every(name => result.config.includes(name)) &&
    result.continueTask?.sends === 0 && result.continueTask?.uploads === 1 &&
    result.taskMode?.sends === 0 && result.taskMode?.submits === 0 &&
    result.batchDelete?.nativeDeletes === 2 && result.batchDelete?.sends === 0;
  clearTimeout(watch);finish(pass?0:1,pass?'passed':'Unexpected state');
}
app.whenReady().then(run).catch(err=>finish(1,err.stack.slice(0,500)));
