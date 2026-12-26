'use strict';
// Exact anchors against the verified teamfood 1.28.5 bundle. Fail closed on changes.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const root = process.argv[2];
const src = path.join(root,'src');
const read = name => fs.readFileSync(path.join(src,name),'utf8');
const write = (name,value) => {
  if (/\.[cm]?js$/.test(name)) new vm.Script(value,{filename:name});
  fs.writeFileSync(path.join(src,name),value);
};
function patch(text,from,to){
  if(text.split(from).length!==2) throw Error(`Expected exactly one match: ${from}`);
  return text.replace(from,()=>to);
}
let main=read('main.js');
if (crypto.createHash('sha256').update(main).digest('hex') !== 'e3175730810dbef362685cba005307836f69173773ba554ec1ab411cf701e02b') throw Error('Unsupported Gemini build');
const win='require("./windows.cjs")';
const taskExe=path.resolve(root,'../../EnhancedTasks.exe');
const taskHash=crypto.createHash('sha256').update(fs.readFileSync(taskExe)).digest('hex');
const changes=[
  ['jf="com.google.gemini.windows"','jf="local.gemini.enhanced.windows"'],
  ['function NG(){return bl(ie.ENABLE_NATIVE_SIGN_IN,!1)}','function NG(){return !process.argv.includes("--web-login")}'],
  // Keep cold boot, account changes and live flag refresh in sync.
  ['let a={...i.rawWizPayload?oa(_l(i.rawWizPayload)):{},...oa(i.flags)};',`let a={...i.rawWizPayload?oa(_l(i.rawWizPayload)):{},...oa(i.flags)};${win}.nativeForced()&&(a[ie.ENABLE_NATIVE_SIGN_IN]=!0,a[ie.ENABLE_LOCAL_FILE_SYSTEM]=!0);`],
  ['pt=Object.freeze({}),kn={},h.info("flag_cache","Initialized empty Mendel flag cache:"',`pt=Object.freeze(${win}.nativeForced()?{[ie.ENABLE_NATIVE_SIGN_IN]:!0,[ie.ENABLE_LOCAL_FILE_SYSTEM]:!0}:{}),kn={...pt},h.info("flag_cache","Initialized empty Mendel flag cache:"`],
  ['n&&(a[ie.ENABLE_NATIVE_SIGN_IN]=!0)',`(n||${win}.nativeForced())&&(a[ie.ENABLE_NATIVE_SIGN_IN]=!0,a[ie.ENABLE_LOCAL_FILE_SYSTEM]=!0)`],
  ['C&&(U[ie.ENABLE_NATIVE_SIGN_IN]=!0)',`(C||${win}.nativeForced())&&(U[ie.ENABLE_NATIVE_SIGN_IN]=!0,U[ie.ENABLE_LOCAL_FILE_SYSTEM]=!0)`],
  ['e&&e.init(t)&&sq()',`e&&e.init(t||${win}.logs)&&sq()`],
  ['r=Qx();F.app.setPath("crashDumps",r)',`r=${win}.crashes;F.app.setPath("crashDumps",r)`],
  // No Google updater, auto-start changes, shared helper process, or shortcuts installer.
  ['Nv(),RV(),F.ipcMain','RV(),F.ipcMain'],
  ['(P!=="dev"||nh())&&CL(IV)','void 0'],
  ['let d=P==="dev"&&!nh(),p=kH()','let d=!0,p=kH()'],
  ['function ma(){','function ma(){return null;'],
  ['async function eM(){','async function eM(){return false;'],
  ['openAtLogin:!0,disableShortcutInFullScreen','openAtLogin:!1,disableShortcutInFullScreen'],
  ['function pP(){return tn()||Wc()}',`function pP(){return ${win}.hasTray()}`],
  // Our own connector child process and inherited streams; no official helper.
  ['V3="GeminiConnector.exe"','V3="EnhancedTasks.exe"'],
  ['r=ao.spawn(t,i,{windowsHide:!0,stdio:"ignore"})',`r=${win}.spawn(t,"${taskHash}")`],
  ['function zl(t,e,n=""){',`function zl(t,e,n=""){if(!${win}.consented(n,!!t)){t="";e=0;n="";}`],
  ['let n=e,i=n.cmd;',`let n=e,i=n.cmd;if(i==="TASK_STATE"){${win}.notify(n.status,n.account_key);return}if(i==="FILE_TOOL"){${win}.tool(n);return}`],
  ['if(Qe){Qe.removeAllListeners();try{Qe.destroy()',`if(ut&&Qe&&!Qe.destroyed)return;${win}.notify('waiting');if(Qe){Qe.removeAllListeners();Qe.on("error",()=>{});try{Qe.destroy()`],
  ['Qe=r,r.on("data"','Hn&&(clearTimeout(Hn),Hn=null),Qe=r,r.on("data"'],
  ['function xh(t){let e=await iE(',`function xh(t){if(!Jb())return {mounted:[],attached:[],connectorUnavailable:true};let e=await iE(`],
  ['...t.accountKey!==void 0?{account_key:t.accountKey}:{}','...t.accountKey!==void 0?{account_key:t.accountKey}:{},...t.command_sandbox!==void 0?{command_sandbox:t.command_sandbox}:{},...t.restrict_file_tools!==void 0?{restrict_file_tools:t.restrict_file_tools}:{},...t.browser_tools!==void 0?{browser_tools:t.browser_tools}:{},...t.browser_script_tools!==void 0?{browser_script_tools:t.browser_script_tools}:{},...t.use_antigravity_mcp!==void 0?{use_antigravity_mcp:t.use_antigravity_mcp}:{},...t.file_backups!==void 0?{file_backups:t.file_backups}:{},...t.proxy_mode!==void 0?{proxy_mode:t.proxy_mode}:{},...t.proxy_url!==void 0?{proxy_url:t.proxy_url}:{},...t.proxy_bypass!==void 0?{proxy_bypass:t.proxy_bypass}:{},...t.device_id!==void 0?{device_id:t.device_id}:{},...t.target_surface!==void 0?{target_surface:t.target_surface}:{}'],
  ['if(ve(n)&&!(!t&&Date.now()-Rn<Xs)','if(t&&ve(n)'],
  ['let o=cu(A),s=Date.now()-Rn>=Xs;','let o=cu(A),s=!1;'],
  ['Le.handleIpc("settings:get-all",',`${win}.register(Le,ev=>B(ev,$)),Le.handleIpc("settings:get-all",`],
  ['rr(a,e)}}),P==="dev"&&s.push(',`rr(a,e)}}),s.push(...${win}.menu(e,t)),P==="dev"&&s.push(`],
  ['bg.onIpc(vZ,a),bg.bindWindow(t)',`bg.onIpc("enhanced:open",(ev,tab)=>{if(B(ev,r))${win}.open(tab)}),bg.onIpc(vZ,a),bg.bindWindow(t)`],
  ['lk(ow),AH(ae)',`${win}.ready({command:ow,mainWindow:Di,settings:()=>$?.webContents,chat:pi,account:qO,authorize:()=>{Xa();DS()},refreshToken:()=>{HZ()},disconnect:()=>{zl("",0,"");ju();DS()},folders:()=>xh(""),attach:(wc,key,folder)=>u4(wc,key,folder,true),policy:()=>iE({cmd:"LIST_FOLDERS",chat:""}),setPolicy:p=>iE({cmd:"SET_SANDBOX_POLICY",command_sandbox:p.commandSandbox,restrict_file_tools:p.restrictFileTools,browser_tools:p.browserTools,browser_script_tools:p.browserScriptTools,use_antigravity_mcp:p.useAntigravityMcp,file_backups:p.fileBackups}),setProxy:p=>iE({cmd:"SET_PROXY",proxy_mode:p.mode,proxy_url:p.url,proxy_bypass:p.bypass}),listDevices:accountKey=>iE({cmd:"LIST_DEVICES",accountKey}),unregisterDevice:(id,surface,accountKey)=>iE({cmd:"UNREGISTER_DEVICE",device_id:id,target_surface:surface||0,accountKey}),reregisterDevice:accountKey=>iE({cmd:"REREGISTER_DEVICE",accountKey}),status:()=>{const c=Hb();return {native:ae(),enabled:Yn(),authorized:Jb(),bundled:c.bundled,running:c.running,connected:c.connected,localFlag:Qf(ie.ENABLE_LOCAL_FILE_SYSTEM,true)===Qf(ie.ENABLE_LOCAL_FILE_SYSTEM,false)?Qf(ie.ENABLE_LOCAL_FILE_SYSTEM,false):null,mode:zt(),active:!!Ce()?.argoLib}}}),AH(ae)`],
  ['let o=t.id;if(n==="start"&&dy.size>0)',`let o=t.id;if((n==="start"||n==="complete")&&t===pi())${win}.turn(i,n);if(n==="start"&&dy.size>0)`],
  // Upstream d68db96: defer app.quit() re-entry out of prevented will-quit microtask.
  ['finally(()=>{clearTimeout(i),Qs(),F.app.quit()})','finally(()=>{clearTimeout(i),Qs(),setTimeout(()=>{F.app.quit()},0)})'],
  // Prevent evicting the main Gemini view after 5 minutes hidden to tray (keeps Tasks sessions alive).
  ['function hV(){if(cl(),!pP())return;','function hV(){cl();return;'],
];
function replaceSection(from,to,code){
  const start=main.indexOf(from),end=main.indexOf(to,start+from.length);
  if(start<0||end<0||end-start>5000)throw Error('Unexpected section '+from);
  main=patch(main,main.slice(start,end),code);
}
replaceSection('function Nh(t){','function Ah(){','function Nh(t){return !0}'); // no shared task data
replaceSection('function $M(){','function Dv(){',`function $M(){return gt.join(${win}.stateDir,uj)}`);
replaceSection('function WM(){','function Nv(){','function WM(){return null}');
replaceSection('let n=OM();if(n==null&&!Nj())','Qe=r,r.on("data"',
  `if(!mn&&Oh())Hl();let r=${win}.stream(mn);if(!r){t(!0);return}`);
for(const [from,to] of changes)main=patch(main,from,to);
write('main.js',`${win}.boot();\n` + main);
const scriptEngine=read('linux-userscripts.cjs')
  .replace('随应用附带的内置脚本，默认关闭，可按需手动开启。','首次启动时开启全宽聊天与导出。自动允许默认关闭，仅在信任当前任务时启用（Ctrl+Alt+Y）。')
  .replace('隨應用程式附帶的內建腳本，預設關閉，可依需求手動開啟。','全寬聊天與匯出預設開啟。自動允許預設關閉，只在信任任務時啟用（Ctrl+Alt+Y）。')
  .replace('Bundled scripts included with Gemini Desktop. Disabled by default; enable as needed.', 'Wide chat and export start enabled. Only enable Auto Allow for trusted tasks (Ctrl+Alt+Y).');
write('linux-userscripts.cjs',scriptEngine);
const settings='settings/settings_preload.js';
const methods={getUserscripts:'get-userscripts',setUserscriptsConfig:'set-userscripts-config',reloadUserscripts:'reload-userscripts',openUserscriptsFolder:'open-userscripts-folder',readUserscript:'read-userscript',openUserscriptFile:'open-userscript-file',deleteUserscript:'delete-userscript',getEnhancedStatus:'enhanced-status',getPolicy:'enhanced-policy',setPolicy:'enhanced-set-policy',getProxy:'enhanced-get-proxy',setProxy:'enhanced-set-proxy',testProxy:'enhanced-test-proxy',getDevices:'enhanced-devices',unregisterDevice:'enhanced-unregister-device',reregisterDevice:'enhanced-reregister-device',setEnhancedTasks:'enhanced-tasks',runInventory:'enhanced-inventory',attachFolderToChat:'enhanced-attach',copyLocalDraft:'enhanced-copy'};
const api=Object.entries(methods).map(([name,channel])=>`${name}:arg=>t.ipcRenderer.invoke('settings:${channel}',arg)`).join(',');
const extra='fillInput:arg=>t.ipcRenderer.invoke(\'settings:enhanced-fill\',arg)';
write(settings,patch(read(settings),'"settingsApi",{','"settingsApi",{'+api+','+extra+',onEnhancedTab:cb=>t.ipcRenderer.on("enhanced:tab",(_,tab)=>cb(tab)), '));
const settingsHtml='settings/settings.html';
write(settingsHtml,patch(read(settingsHtml),'</body>','<script src="linux-settings-userscripts.js"></script><script src="windows-settings.js"></script></body>'));
const top='top_bar/top_bar_preload.js';
write(top,read(top)+'\n'+fs.readFileSync(path.join(__dirname,'topbar.js'),'utf8'));
for(const name of ['windows.cjs','proxy.cjs','task-bridge.cjs','task-mode.js','enhance.cjs','throttle.cjs','windows-settings.js']) {
  const from=path.join(__dirname,name);
  if(name==='throttle.cjs'&&!fs.existsSync(from))continue;
  const code=fs.readFileSync(from,'utf8');
  write(name==='windows-settings.js'?'settings/'+name:name,name==='windows.cjs'?patch(code,'__INVENTORY_HASH__',taskHash):code);
}
fs.writeFileSync(path.join(src,'_insert-local-draft.js'),fs.readFileSync(path.join(__dirname,'insert-local-draft.js'),'utf8'));
const pkg={name:'gemini-enhanced',productName:'Gemini Enhanced',version:'1.28.5',main:'src/main.js',private:true,license:'UNLICENSED'};
fs.writeFileSync(path.join(root,'package.json'),JSON.stringify(pkg,null,2)+'\n');
console.log(`Patched ${changes.length} main-process anchors; Windows ${pkg.version} teamfood`);
