'use strict';
// Exact anchors against the verified prod bundle. Fail closed on upstream changes.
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
if (crypto.createHash('sha256').update(main).digest('hex') !== 'e6a5720cd07e800e76e217f7a28990f0f79fb2a53042730d7b48caf5c6a191a7') throw Error('Unsupported Gemini build');
const win='require("./windows.cjs")';
const changes=[
  ['Wd="com.google.gemini.windows"','Wd="local.gemini.enhanced.windows"'],
  // Use the native OAuth UI: a web-only login cannot authorize the official connector.
  ['function fU(){return jd(ue.ENABLE_NATIVE_SIGN_IN,!1)}','function fU(){return !process.argv.includes("--web-login")}'],
  // The web app reads the desktop flag cache (gemini:get-cached-flags) to decide
  // whether to offer local folders and call client tools. The Linux port forces
  // the native sign-in flag there; this build forces it, plus local file system.
  ['let s={...i.rawWizPayload?Ss(La(i.rawWizPayload)):{},...Ss(i.flags)};',`let s={...i.rawWizPayload?Ss(La(i.rawWizPayload)):{},...Ss(i.flags)};${win}.nativeForced()&&(s[ue.ENABLE_NATIVE_SIGN_IN]=!0,s[ue.ENABLE_LOCAL_FILE_SYSTEM]=!0);`],
  ['yt=Object.freeze({}),Ci={},h.info("flag_cache","Initialized empty Mendel flag cache:"',`yt=Object.freeze(${win}.nativeForced()?{[ue.ENABLE_NATIVE_SIGN_IN]:!0,[ue.ENABLE_LOCAL_FILE_SYSTEM]:!0}:{}),Ci={...yt},h.info("flag_cache","Initialized empty Mendel flag cache:"`],
  ['n&&(a[ue.ENABLE_NATIVE_SIGN_IN]=!0)',`(n||${win}.nativeForced())&&(a[ue.ENABLE_NATIVE_SIGN_IN]=!0,a[ue.ENABLE_LOCAL_FILE_SYSTEM]=!0)`],
  ['C&&(w[ue.ENABLE_NATIVE_SIGN_IN]=!0)',`(C||${win}.nativeForced())&&(w[ue.ENABLE_NATIVE_SIGN_IN]=!0,w[ue.ENABLE_LOCAL_FILE_SYSTEM]=!0)`],
  ['e.init(t)&&S2()',`e.init(t||${win}.logs)&&S2()`],
  ['r=cO();F.app.setPath("crashDumps",r)',`r=${win}.crashes;F.app.setPath("crashDumps",r)`],
  // No Google updater, auto-start changes, shared helper process, or shortcuts installer.
  ['Vg(),jH(),F.ipcMain','jH(),F.ipcMain'],
  ['(x!=="dev"||Yd())&&Xw(),a0()','void 0'],
  ['(x!=="dev"||Yd())&&uk($H)','void 0'],
  ['let d=x==="dev"&&!Yd(),p=C1()','let d=!0,p=C1()'],
  ['function Ds(){','function Ds(){return null;'],
  ['function a0(){','function a0(){return;'],
  ['function nx(){','function nx(){return false;'],
  ['openAtLogin:!0,disableShortcutInFullScreen','openAtLogin:!1,disableShortcutInFullScreen'],
  ['function L0(){return pn()||Sr()}',`function L0(){return ${win}.hasTray()}`],
  ['yO(oS),p1(Ae)',`${win}.ready({command:oS,mainWindow:yi,settings:()=>G?.webContents,policy:()=>XC({cmd:"LIST_FOLDERS",chat:""}),setPolicy:p=>XC({cmd:"SET_SANDBOX_POLICY",command_sandbox:p.commandSandbox,restrict_file_tools:p.restrictFileTools,browser_tools:p.browserTools,browser_script_tools:p.browserScriptTools,use_antigravity_mcp:p.useAntigravityMcp,file_backups:p.fileBackups}),setProxy:p=>XC({cmd:"SET_PROXY",proxy_mode:p.mode,proxy_url:p.url,proxy_bypass:p.bypass}),listDevices:accountKey=>XC({cmd:"LIST_DEVICES",accountKey}),unregisterDevice:(id,surface,accountKey)=>XC({cmd:"UNREGISTER_DEVICE",device_id:id,target_surface:surface||0,accountKey}),reregisterDevice:accountKey=>XC({cmd:"REREGISTER_DEVICE",accountKey}),status:()=>{const c=LC();return {native:Ae(),enabled:Ln(),authorized:VC(),bundled:c.bundled,running:c.running,connected:c.connected,localFlag:ug(ue.ENABLE_LOCAL_FILE_SYSTEM,true)===ug(ue.ENABLE_LOCAL_FILE_SYSTEM,false)?ug(ue.ENABLE_LOCAL_FILE_SYSTEM,false):null,mode:Kn(),active:!!pe()?.argoLib}}}),p1(Ae)`],
  ['Te.handleIpc("settings:get-all",',`${win}.register(Te,ev=>B(ev,G)),Te.handleIpc("settings:get-all",`],
  ['Bi(a,e)}}),x==="dev"&&s.push(',`Bi(a,e)}}),s.push(...${win}.menu(e,t)),x==="dev"&&s.push(`],
  ['ap.onIpc(jY,a),ap.bindWindow(t)',`ap.onIpc("enhanced:open",(ev,tab)=>{if(B(ev,r))${win}.open(tab)}),ap.onIpc(jY,a),ap.bindWindow(t)`],
];
// The official helper only accepts its own client. Use our own child process and
// inherited streams. No public pipe, socket, credential file, or Google helper.
const taskExe=path.resolve(root,'../../EnhancedTasks.exe');
const taskHash=crypto.createHash('sha256').update(fs.readFileSync(taskExe)).digest('hex');
function replaceSection(from,to,code){
  const start=main.indexOf(from),end=main.indexOf(to,start+from.length);
  if(start<0||end<0||end-start>5000)throw Error('Unexpected section '+from);
  main=patch(main,main.slice(start,end),code);
}
replaceSection('function wf(t){','function AC(){','function wf(t){return !0}'); // no shared task data
replaceSection('function $x(){','function Kx(){',`function $x(){return ${win}.stateDir}`);
replaceSection('function Bx(){','function Vg(){','function Bx(){return null}');
replaceSection('let n=Px();if(n==null&&!Iz())','qe=r,r.on("data"',
  `if(!nn&&Hg())$c();let r=${win}.stream(nn);if(!r){t(!0);return}`);
changes.push(
  ['JG="GeminiConnector.exe"','JG="EnhancedTasks.exe"'],
  ['i=Ro.spawn(t,n,{windowsHide:!0,stdio:"ignore"})',`i=${win}.spawn(t,"${taskHash}")`],
  ['function Za(t,e,n=""){',`function Za(t,e,n=""){if(!${win}.consented(n,!!t)){t="";e=0;n="";}`],
  ['let n=e,i=n.cmd;if(i==="REPLY"',`let n=e,i=n.cmd;if(i==="TASK_STATE"){${win}.notify(n.status,n.account_key);return}if(i==="REPLY"`],
  ['mainWindow:yi,settings:()=>G?.webContents,','mainWindow:yi,account:II,authorize:()=>{fa();jy()},disconnect:()=>{Za("",0,"");Xg();jy()},settings:()=>G?.webContents,'],
  ['function Qx(){',`function Qx(){if(st&&qe&&!qe.destroyed)return;${win}.notify('waiting');`],
  ['qe=r,r.on("data"','Nn&&(clearTimeout(Nn),Nn=null),qe=r,r.on("data"'],
  ['let o=t.id;if(n==="start"&&ib)',`let o=t.id;if((n==="start"||n==="complete")&&t===Qn())${win}.turn(i,n);if(n==="start"&&ib)`],
  ['if(i==="TASK_STATE"){',`if(i==="FILE_TOOL"){${win}.tool(n);return}if(i==="TASK_STATE"){`],
  ['mainWindow:yi,account:II,','mainWindow:yi,computer:XC,chat:Qn,account:II,folders:()=>Ef(""),attach:(wc,key,folder)=>GV(wc,key,folder,true),'],
  ['function Cf(){Bg=!1;',`function Cf(){${win}.notify('waiting');Bg=!1;`],
  ['if(i==="FILE_TOOL"){',`if(i==="CUA_REQUEST"){void ${win}.computerRequest(n);return}if(i==="FILE_TOOL"){`],
  ['...t.accountKey!==void 0?{account_key:t.accountKey}:{}','...t.cua_request_id!==void 0?{cua_request_id:t.cua_request_id,cua_allow:t.cua_allow===true}:{},...t.accountKey!==void 0?{account_key:t.accountKey}:{}'],
  ['if(qe){qe.removeAllListeners();try{qe.destroy()','if(qe){qe.removeAllListeners();qe.on("error",()=>{});try{qe.destroy()'],
  ['function Ef(t){let e=await XC(',`function Ef(t){if(!VC())return {mounted:[],attached:[],connectorUnavailable:true};let e=await XC(`],
  ['...t.accountKey!==void 0?{account_key:t.accountKey}:{}','...t.accountKey!==void 0?{account_key:t.accountKey}:{},...t.command_sandbox!==void 0?{command_sandbox:t.command_sandbox}:{},...t.restrict_file_tools!==void 0?{restrict_file_tools:t.restrict_file_tools}:{},...t.browser_tools!==void 0?{browser_tools:t.browser_tools}:{},...t.browser_script_tools!==void 0?{browser_script_tools:t.browser_script_tools}:{},...t.use_antigravity_mcp!==void 0?{use_antigravity_mcp:t.use_antigravity_mcp}:{},...t.file_backups!==void 0?{file_backups:t.file_backups}:{},...t.proxy_mode!==void 0?{proxy_mode:t.proxy_mode}:{},...t.proxy_url!==void 0?{proxy_url:t.proxy_url}:{},...t.proxy_bypass!==void 0?{proxy_bypass:t.proxy_bypass}:{},...t.device_id!==void 0?{device_id:t.device_id}:{},...t.target_surface!==void 0?{target_surface:t.target_surface}:{}'],
  ['if(Ne(n)&&!(!t&&Date.now()-Er<Fd))','if(t&&Ne(n))'],
  ['let o=Lp(A),s=Date.now()-Er>=Fd;','let o=Lp(A),s=!1;'],
);
for(const [from,to] of changes)main=patch(main,from,to);
write('main.js',`${win}.boot();\n` + main);
const scriptEngine=read('linux-userscripts.cjs')
  .replace('随应用附带的内置脚本，默认关闭，可按需手动开启。','首次启动时开启全宽聊天与导出。自动允许默认关闭，仅在信任当前任务时启用（Ctrl+Alt+Y）。')
  .replace('隨應用程式附帶的內建腳本，預設關閉，可依需求手動開啟。','全寬聊天與匯出預設開啟。自動允許預設關閉，只在信任任務時啟用（Ctrl+Alt+Y）。')
  .replace('Bundled scripts included with Gemini Desktop. Disabled by default; enable as needed.', 'Wide chat and export start enabled. Only enable Auto Allow for trusted tasks (Ctrl+Alt+Y).');
write('linux-userscripts.cjs',scriptEngine);
const early=fs.readFileSync(path.join(__dirname,'early-preload.js'),'utf8');
for(const name of ['preload.js','minichat/minichat_preload.js']) write(name,read(name)+'\n'+early);
const settings='settings/settings_preload.js';
const methods={getUserscripts:'get-userscripts',setUserscriptsConfig:'set-userscripts-config',reloadUserscripts:'reload-userscripts',openUserscriptsFolder:'open-userscripts-folder',readUserscript:'read-userscript',openUserscriptFile:'open-userscript-file',deleteUserscript:'delete-userscript',getEnhancedStatus:'enhanced-status',getPolicy:'enhanced-policy',setPolicy:'enhanced-set-policy',getProxy:'enhanced-get-proxy',setProxy:'enhanced-set-proxy',testProxy:'enhanced-test-proxy',getDevices:'enhanced-devices',unregisterDevice:'enhanced-unregister-device',reregisterDevice:'enhanced-reregister-device',setEnhancedTasks:'enhanced-tasks',runInventory:'enhanced-inventory',attachFolderToChat:'enhanced-attach',copyLocalDraft:'enhanced-copy'};
methods.setComputerSession='enhanced-computer-session';
const api=Object.entries(methods).map(([name,channel])=>`${name}:arg=>t.ipcRenderer.invoke('settings:${channel}',arg)`).join(',');
const extra='fillInput:arg=>t.ipcRenderer.invoke(\'settings:enhanced-fill\',arg)';
write(settings,patch(read(settings),'"settingsApi",{','"settingsApi",{'+api+','+extra+',onEnhancedTab:cb=>t.ipcRenderer.on("enhanced:tab",(_,tab)=>cb(tab)), '));
const settingsHtml='settings/settings.html';
write(settingsHtml,patch(read(settingsHtml),'</body>','<script src="linux-settings-userscripts.js"></script><script src="windows-settings.js"></script></body>'));
const top='top_bar/top_bar_preload.js';
write(top,read(top)+'\n'+fs.readFileSync(path.join(__dirname,'topbar.js'),'utf8'));
for(const name of ['windows.cjs','computer-use.cjs','proxy.cjs','task-bridge.cjs','task-mode.js','enhance.cjs','windows-settings.js']) {
  const from=path.join(__dirname,name);
  const code=fs.readFileSync(from,'utf8');
  write(name==='windows-settings.js'?'settings/'+name:name,name==='windows.cjs'?patch(code,'__INVENTORY_HASH__',taskHash):code);
}
fs.writeFileSync(path.join(src,'_insert-local-draft.js'),fs.readFileSync(path.join(__dirname,'insert-local-draft.js'),'utf8'));
const pkg={name:'gemini-enhanced',productName:'Gemini Enhanced',version:'1.27.4',main:'src/main.js',private:true,license:'UNLICENSED'};
fs.writeFileSync(path.join(root,'package.json'),JSON.stringify(pkg,null,2)+'\n');
console.log(`Patched ${changes.length} main-process anchors; Windows 1.27.4 prod`);
