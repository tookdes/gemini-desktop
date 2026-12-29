'use strict';
// Exact anchors against the verified teamfood 1.30.6 bundle. Fail closed on changes.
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
if (crypto.createHash('sha256').update(main).digest('hex') !== '9374662de74706b2a636b6ac79fc8e553b5621174c1b3d64a1595be3e1d4c8a6') throw Error('Unsupported Gemini build');
const win='require("./windows.cjs")';
const taskExe=path.resolve(root,'../../EnhancedTasks.exe');
const taskHash=crypto.createHash('sha256').update(fs.readFileSync(taskExe)).digest('hex');
const changes=[
  ['rh="com.google.gemini.windows"','rh="local.gemini.enhanced.windows"'],
  ['function l2(){return xl(te.ENABLE_NATIVE_SIGN_IN,!1)}','function l2(){return !process.argv.includes("--web-login")}'],
  // Keep cold boot, account changes and live flag refresh in sync.
  ['let a={...i.rawWizPayload?pa(Rl(i.rawWizPayload)):{},...pa(i.flags)};',`let a={...i.rawWizPayload?pa(Rl(i.rawWizPayload)):{},...pa(i.flags)};${win}.nativeForced()&&(a[te.ENABLE_NATIVE_SIGN_IN]=!0,a[te.ENABLE_LOCAL_FILE_SYSTEM]=!0);`],
  ['gt=Object.freeze({}),Mn={},h.info("flag_cache","Initialized empty Mendel flag cache:"',`gt=Object.freeze(${win}.nativeForced()?{[te.ENABLE_NATIVE_SIGN_IN]:!0,[te.ENABLE_LOCAL_FILE_SYSTEM]:!0}:{}),Mn={...gt},h.info("flag_cache","Initialized empty Mendel flag cache:"`],
  ['n&&(a[te.ENABLE_NATIVE_SIGN_IN]=!0)',`(n||${win}.nativeForced())&&(a[te.ENABLE_NATIVE_SIGN_IN]=!0,a[te.ENABLE_LOCAL_FILE_SYSTEM]=!0)`],
  ['y&&(F[te.ENABLE_NATIVE_SIGN_IN]=!0)',`(y||${win}.nativeForced())&&(F[te.ENABLE_NATIVE_SIGN_IN]=!0,F[te.ENABLE_LOCAL_FILE_SYSTEM]=!0)`],
  ['e&&e.init(t)&&Wq()',`e&&e.init(t||${win}.logs)&&Wq()`],
  ['r=Sk();W.app.setPath("crashDumps",r)',`r=${win}.crashes;W.app.setPath("crashDumps",r)`],
  // No Google updater, auto-start changes, shared helper process, or shortcuts installer.
  ['Hv(),oq(),W.ipcMain','oq(),W.ipcMain'],
  ['(P!=="dev"||hh())&&ZD(sq)','void 0'],
  ['let p=P==="dev"&&!hh(),g=fG()','let p=!0,g=fG()'],
  ['function Ta(){','function Ta(){return null;'],
  ['async function CL(){','async function CL(){return false;'],
  ['openAtLogin:!0,disableShortcutInFullScreen','openAtLogin:!1,disableShortcutInFullScreen'],
  ['function Mx(){return rn()||Kc()}',`function Mx(){return ${win}.hasTray()}`],
  // Our own connector child process and inherited streams; no official helper.
  ['wj="GeminiConnector.exe"','wj="EnhancedTasks.exe"'],
  ['r=go.spawn(t,i,{windowsHide:!0,stdio:"ignore"})',`r=${win}.spawn(t,"${taskHash}")`],
  ['function Jl(t,e,n=""){',`function Jl(t,e,n=""){if(!${win}.consented(n,!!t)){t="";e=0;n="";}`],
  // Disable Google's persistent toggle, including HELLO and flag refresh.
  ['function Dn(){let t=process.env.GEMINI_ENABLE_COMPUTER_USE;return t==="1"||t==="true"?!0:t==="0"||t==="false"?!1:Ru(te.ENABLE_COMPUTER_USE,!1)}','function Dn(){return !1}'],
  ['...uM()?{computer_use_flag:!0}:{}',''],
  ['Ue.write(_o({cmd:"SET_COMPUTER_USE_FLAG",computer_use_flag:uM()}))','void 0'],
  ['return Zl({cmd:"SET_COMPUTER_USE_ENABLED",computerUseEnabled:t===!0,accountKey:e})','return {ok:!1,status:"FAILED_ACCESS_DENIED"}'],
  ['Le.handleIpc("settings:set-computer-use-enabled",async(t,e,n)=>B(t,$)?{...await NF(e,n),...af(await pc())}:null)','Le.handleIpc("settings:set-computer-use-enabled",async()=>null)'],
  ['function Zu(t=!0){Dv=!1;',`function Zu(t=!0){${win}.notify('waiting');Dv=!1;`],
  ['let n=e,i=n.cmd;',`let n=e,i=n.cmd;if(i==="CUA_REQUEST"){void ${win}.computerRequest(n);return}if(i==="TASK_STATE"){${win}.notify(n.status,n.account_key);return}if(i==="FILE_TOOL"){${win}.tool(n);return}`],
  ['...t.computerUseEnabled!==void 0?{computer_use_enabled:t.computerUseEnabled}:{}','...t.cua_request_id!==void 0?{cua_request_id:t.cua_request_id,cua_allow:t.cua_allow===true}:{}'],
  ['if(Ue){Ue.removeAllListeners();try{Ue.destroy()',`if(et&&Ue&&!Ue.destroyed)return;${win}.notify('waiting');if(Ue){Ue.removeAllListeners();Ue.on("error",()=>{});try{Ue.destroy()`],
  ['Ue=r,r.on("data"','zn&&(clearTimeout(zn),zn=null),Ue=r,r.on("data"'],
  ['function zh(t){let e=await wE(',`function zh(t){if(!gE())return {mounted:[],attached:[],connectorUnavailable:true};let e=await wE(`],
  ['...t.accountKey!==void 0?{account_key:t.accountKey}:{}','...t.accountKey!==void 0?{account_key:t.accountKey}:{},...t.command_sandbox!==void 0?{command_sandbox:t.command_sandbox}:{},...t.restrict_file_tools!==void 0?{restrict_file_tools:t.restrict_file_tools}:{},...t.browser_tools!==void 0?{browser_tools:t.browser_tools}:{},...t.browser_script_tools!==void 0?{browser_script_tools:t.browser_script_tools}:{},...t.use_antigravity_mcp!==void 0?{use_antigravity_mcp:t.use_antigravity_mcp}:{},...t.file_backups!==void 0?{file_backups:t.file_backups}:{},...t.proxy_mode!==void 0?{proxy_mode:t.proxy_mode}:{},...t.proxy_url!==void 0?{proxy_url:t.proxy_url}:{},...t.proxy_bypass!==void 0?{proxy_bypass:t.proxy_bypass}:{},...t.device_id!==void 0?{device_id:t.device_id}:{},...t.target_surface!==void 0?{target_surface:t.target_surface}:{}'],
  ['if(ye(n)&&!(!t&&Date.now()-On<oa)','if(t&&ye(n)'],
  ['let o=_u(A),s=Date.now()-On>=oa;','let o=_u(A),s=!1;'],
  ['Le.handleIpc("settings:get-all",',`${win}.register(Le,ev=>B(ev,$)),Le.handleIpc("settings:get-all",`],
  ['cr(a,e)}}),P==="dev"&&s.push(',`cr(a,e)}}),s.push(...${win}.menu(e,t)),P==="dev"&&s.push(`],
  ['Mg.onIpc(sQ,a),Mg.bindWindow(t)',`Mg.onIpc("enhanced:open",(ev,tab)=>{if(B(ev,r))${win}.open(tab)}),Mg.onIpc(sQ,a),Mg.bindWindow(t)`],
  ['Ok(vw),oG(ae)',`${win}.ready({command:vw,mainWindow:Wi,settings:()=>$?.webContents,chat:yi,account:fN,authorize:()=>{rl();Ig()},refreshToken:()=>{NQ()},disconnect:()=>{Jl("",0,"");nd();Ig()},folders:()=>zh(""),attach:(wc,key,folder)=>Q4(wc,key,folder,true),policy:()=>wE({cmd:"LIST_FOLDERS",chat:""}),setPolicy:p=>wE({cmd:"SET_SANDBOX_POLICY",command_sandbox:p.commandSandbox,restrict_file_tools:p.restrictFileTools,browser_tools:p.browserTools,browser_script_tools:p.browserScriptTools,use_antigravity_mcp:p.useAntigravityMcp,file_backups:p.fileBackups}),setProxy:p=>wE({cmd:"SET_PROXY",proxy_mode:p.mode,proxy_url:p.url,proxy_bypass:p.bypass}),listDevices:accountKey=>wE({cmd:"LIST_DEVICES",accountKey}),unregisterDevice:(id,surface,accountKey)=>wE({cmd:"UNREGISTER_DEVICE",device_id:id,target_surface:surface||0,accountKey}),reregisterDevice:accountKey=>wE({cmd:"REREGISTER_DEVICE",accountKey}),status:()=>{const c=tE();return {native:ae(),enabled:Mt(),authorized:gE(),bundled:c.bundled,running:c.running,connected:c.connected,localFlag:Ru(te.ENABLE_LOCAL_FILE_SYSTEM,true)===Ru(te.ENABLE_LOCAL_FILE_SYSTEM,false)?Ru(te.ENABLE_LOCAL_FILE_SYSTEM,false):null,mode:Vt(),active:!!Se()?.argoLib}}}),oG(ae)`],
  ['let o=t.id;if(n==="start"&&Cy.size>0)',`let o=t.id;if((n==="start"||n==="complete")&&t===yi())${win}.turn(i,n);if(n==="start"&&Cy.size>0)`],
  ['mainWindow:Wi,settings:()=>$?.webContents,chat:yi,','mainWindow:Wi,computer:wE,settings:()=>$?.webContents,chat:yi,'],
  // Upstream d68db96: defer app.quit() re-entry out of prevented will-quit microtask.
  ['finally(()=>{clearTimeout(i),la(),W.app.quit()})','finally(()=>{clearTimeout(i),la(),setTimeout(()=>{W.app.quit()},0)})'],
  // Prevent evicting the main Gemini view after 5 minutes hidden to tray (keeps Tasks sessions alive).
  ['function qV(){if(vl(),!Mx())return;','function qV(){vl();return;'],
];
function replaceSection(from,to,code){
  const start=main.indexOf(from),end=main.indexOf(to,start+from.length);
  if(start<0||end<0||end-start>5000)throw Error('Unexpected section '+from);
  main=patch(main,main.slice(start,end),code);
}
replaceSection('function Hh(t){','function Fh(){','function Hh(t){return !0}'); // no shared task data
replaceSection('function mM(){','function jv(){',`function mM(){return mt.join(${win}.stateDir,Gj)}`);
replaceSection('function sM(){','function Hv(){','function sM(){return null}');
replaceSection('let n=XL();if(n==null&&!f$())','Ue=r,r.on("data"',
  `if(!yn&&Bh())Yl();let r=${win}.stream(yn);if(!r){t(!0);return}`);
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
const pkg={name:'gemini-enhanced',productName:'Gemini Enhanced',version:'1.30.6',main:'src/main.js',private:true,license:'UNLICENSED'};
fs.writeFileSync(path.join(root,'package.json'),JSON.stringify(pkg,null,2)+'\n');
console.log(`Patched ${changes.length} main-process anchors; Windows ${pkg.version} teamfood`);
