// SPDX-License-Identifier: MIT
'use strict';
const {chatKey}=require('./task-bridge.cjs');
// Windows can reserve shortcuts globally. Only arm after the chosen key has
// been registered and verified, and show that same key on every surface.
const STOP_KEYS=['Control+Alt+F10','Control+Alt+Shift+F10'];
const keyLabel=key=>key.replace('Control+','Ctrl+');
// The shell only matches a fresh request against the currently displayed
// conversation. Never infer consent from a missing or unsupported URL.
const ROUTE_WAIT=2500;
// Store only the explicit local choice, never a task, window or live grant.
// Windows safeStorage binds the record to this OS user. An account-specific
// payload also prevents swapping preferences by renaming the files.
function preferences(directory,safeStorage){
  const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
  const cache=new Map();
  const id=key=>crypto.createHash('sha256').update('computer-use-v1:'+key).digest('hex');
  const file=key=>path.join(directory,id(key)+'.bin');
  return {
    get(key){
      if(!key)return null;
      if(cache.has(key))return cache.get(key);
      let value=null;
      try{
        const bytes=fs.readFileSync(file(key));
        if(bytes.length>8192 || !safeStorage.isEncryptionAvailable())return null;
        const raw=safeStorage.decryptString(bytes);
        for(const mode of ['native','mcp'])if(raw===`computer-use-v1:${id(key)}:${mode}`)value=mode;
      }catch(error){if(error.code!=='ENOENT')return null;}
      cache.set(key,value);
      return value;
    },
    set(key,mode){
      if(!key)throw Error('missing account');
      const dest=file(key);
      if(mode===null){
        // A failed disk operation must never re-arm this running process.
        cache.set(key,null);
        try{fs.rmSync(dest,{force:true});}
        catch{fs.truncateSync(dest,0);}
        return;
      }
      if(!['native','mcp'].includes(mode)||!safeStorage.isEncryptionAvailable())throw Error('storage unavailable');
      const bytes=safeStorage.encryptString(`computer-use-v1:${id(key)}:${mode}`);
      fs.mkdirSync(directory,{recursive:true});
      const temp=dest+'.'+crypto.randomUUID();
      try{
        fs.writeFileSync(temp,bytes,{flag:'wx',flush:true});
        fs.renameSync(temp,dest);
      }finally{try{fs.rmSync(temp,{force:true});}catch{}}
      cache.set(key,mode);
    },
  };
}

// Runs synchronously in an isolated world of the main Gemini view. The page
// receives neither IPC nor a way to grant control. Remember old buttons before
// advertising the catalog; re-evaluate the entire card on two separate polls.
function launchCard(init, stamp, path, deadline) {
  if (location.origin !== 'https://gemini.google.com' || location.pathname !== path ||
      window !== window.top || Date.now() >= deadline) return false;
  const widget=document.getElementById('gdu-auto-allow-widget');
  if (!widget || widget.getAttribute('data-ge-policy')!=='always' || widget.classList.contains('gdu-auto-allow-paused')) return false;
  const selector='button, [role="button"]';
  if (init) {
    window.__geLaunch={stamp,old:new WeakSet(document.querySelectorAll(selector))};
    return true;
  }
  const state=window.__geLaunch;
  if (!state || state.stamp!==stamp || state.done || document.hidden) return false;
  const label=el=>(el.innerText||el.textContent||'').replace(/\s+/g,' ').trim();
  const visible=el=>{
    if (!el.isConnected || el.disabled || el.closest('[hidden],[inert],[aria-hidden="true"],[aria-disabled="true"],:disabled')) return false;
    if (el.checkVisibility && !el.checkVisibility({opacityProperty:true,visibilityProperty:true})) return false;
    const r=el.getBoundingClientRect();
    if (r.width<8 || r.height<8) return false;
    const top=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
    return !!top && el.contains(top);
  };
  // Match only the complete built-in launch schema. Never approve arbitrary
  // paths, switches, additional JSON fields, typing, or generic Allow buttons.
  const exact=/^Run\s+open_app\s*\?\s*Allow\s+Gemini\s+to\s+run\s+open_app\s+on\s+your\s+machine\s*\?\s*\{\s*"app_name"\s*:\s*"(Notepad3|Notepad|Calculator)"\s*\}\s*(?:取消|Cancel)\s*(?:允许|允許|Allow)$/i;
  const turns=document.querySelectorAll('model-response');
  const last=turns[turns.length-1];
  const prev=state.pending;
  state.pending=null;
  let candidate=null;
  for (const btn of document.querySelectorAll(selector)) {
    if (state.old.has(btn) || btn.form || !/^(?:允许|允許|Allow)$/i.test(label(btn)) || !visible(btn)) continue;
    if (!btn.closest('chat-window,main,[role="main"],model-response,.conversation-container') ||
        btn.closest('nav,header,aside,a,form,[role="link"],user-query,pre,code,code-block,.markdown,[role="dialog"],[role="alertdialog"],input-area,[contenteditable="true"],[id^="gdu-"]')) continue;
    const turn=btn.closest('model-response');
    if (turn && turn!==last) continue;
    let card=btn.parentElement;
    for(let i=0;card&&i<12;i++,card=card.parentElement){
      if(card.matches('body,main,chat-window,[role="main"]') || card.childElementCount>32)break;
      const text=label(card);
      if(text.length>320)break;
      if(!exact.test(text))continue;
      const buttons=card.querySelectorAll(selector);
      if(buttons.length!==2 || buttons[1]!==btn || !/^(?:取消|Cancel)$/i.test(label(buttons[0])) || !visible(buttons[0]) ||
        card.querySelector('a,input,textarea,select,iframe,[contenteditable="true"]') || candidate) return false;
      const server=btn.closest('[data-server-name],[data-mcp-server]');
      if(server && (server.getAttribute('data-server-name')||server.getAttribute('data-mcp-server'))!=='gemini_desktop_control')return false;
      candidate={btn,card,text};break;
    }
  }
  state.pending=candidate;
  if(!candidate || prev?.btn!==candidate.btn || prev.card!==candidate.card || prev.text!==candidate.text || Date.now()>=deadline) return false;
  state.done=true;
  state.pending=null;
  candidate.btn.click();
  return true;
}

function create({electron,owner,send,terminate,foreground,autoOpenView,view,store,account=()=>owner()?.accountKey,onStatus}){
  let session=null,stopping=false,lastError=null,retry=null;
  const disabled=new Set(),launchUsed=new Set();
  const saved=key=>key&&!disabled.has(key)?store?.get(key):null;
  const changed=()=>{try{onStatus?.(status());}catch{}};
  const {dialog,globalShortcut}=electron;
  function registerStop(s){
    for(const key of STOP_KEYS){
      if(globalShortcut.isRegistered(key))continue;
      if(!globalShortcut.register(key,s.panic))continue;
      s.key=key;
      if(globalShortcut.isRegistered(key))return true;
      globalShortcut.unregister(key);
      s.key=null;
    }
    return false;
  }
  const route=()=>chatKey(foreground?.())?.toLowerCase();
  function valid(s){
    if(!s || s!==session || !s.key || !globalShortcut.isRegistered(s.key))return false;
    const current=owner();
    return current?.accountKey===s.accountKey && current.grantRevision===s.grantRevision && current.child===s.child &&
      (!s.route || (route()===s.route && (!view || view()===s.view)));
  }
  async function command(cmd,accountKey,extra){
    try{return await send({cmd,accountKey,...extra});}catch{return null;}
  }
  const decide=(req,allow)=>command('CUA_DECIDE',req.account_key,{cua_request_id:req.request_id,cua_allow:allow});
  // Suspension clears all live state. Only a user stop also forgets the
  // saved choice. Restore never reuses the previous child's stream or target.
  function pause(reason){
    clearTimeout(retry);retry=null;
    const s=session;
    lastError=reason||null;
    if(!s){changed();return;}
    session=null;
    clearInterval(s.poll);
    s.unwatch?.();
    if(s.pending)void decide(s.pending,false);
    if(s.sent){
      stopping=true;
      const timer=setTimeout(()=>terminate(s.child),1000);
      void command('CUA_STOP',s.accountKey).then(r=>{
        clearTimeout(timer);
        if(r?.ok!==true)terminate(s.child);
        stopping=false;
        changed();
      });
    }
    s.abort.abort();
    if(s.key)globalShortcut.unregister(s.key);
    changed();
  }
  function stop(){
    const key=session?.accountKey||account();
    if(key)disabled.add(key);
    pause();
    if(key){
      try{store?.set(key,null);}catch{lastError='forget';changed();return {ok:false,reason:lastError};}
    }
    return {ok:true};
  }
  function schedule(delay){
    clearTimeout(retry);
    retry=setTimeout(()=>{retry=null;void restore();},delay);
    retry.unref?.();
  }
  async function restore(){
    if(session||retry)return;
    const key=account(),mode=saved(key);
    if(mode!=='native'&&mode!=='mcp'){changed();return;}
    if(stopping){schedule(250);return;}
    const current=owner();
    if(!current||current.accountKey!==key){changed();return;}
    const result=await arm(current,mode);
    if(!result.ok&&!session&&account()===key&&saved(key)===mode&&result.reason!=='cancelled'){
      lastError=result.reason;
      changed();
      schedule(15000);
    }
  }
  async function confirm(s){
    const choice=await dialog.showMessageBox({title:'Gemini Enhanced · 电脑控制',type:'warning',message:'为当前账号保持电脑控制开启？',
      detail:`开关保存在本机，不限时，重启后自动恢复。主窗口中的新对话也可调用，本机对后续调用不再询问。切换对话会解除原窗口绑定。\n「开启（含 MCP）」还提供内置 gemini_desktop_control。Gemini 网页仍可能询问是否运行 MCP 工具。选择「始终允许」时，可自动确认首次打开记事本、Notepad3 或计算器的网页请求。\n目标窗口的屏幕截图将发送给 Gemini，可能暴露敏感信息。点击或输入可能误删文件、发送消息。请全程监督。按 ${keyLabel(s.key)} 或通过托盘关闭，关闭后不会自动恢复。`,
      buttons:['拒绝','开启（仅原生）','开启（含 MCP）'],defaultId:0,cancelId:0,checkboxLabel:'我了解风险并同意为此账号保存开关',checkboxChecked:false,signal:s.abort.signal});
    if(![1,2].includes(choice.response)||choice.checkboxChecked!==true||!valid(s))return false;
    s.mcp=choice.response===2;
    return true;
  }
  function status(){
    if(!session){
      const mode=saved(account());
      return {enabled:!!mode,mcp:mode==='mcp',ready:false,phase:'已暂停，等待恢复',available:!stopping&&!!owner(),lastError};
    }
    return {enabled:true,ready:!!session.ready,shortcut:keyLabel(session.key),active:session.active,phase:session.phase,
      registration:session.registration,retried:session.retried,bound:!!session.route,
      mcp:!!session.mcp,listed:!!session.listed,noRequest:!!session.noRequest};
  }
  function apply(s,r){
    if(!valid(s)||r?.ok!==true||r.cua_enabled!==true||typeof r.cua_active!=='boolean'||r.expires_at!==0||
       (r.cua_active&&!s.route)||(r.cua_mcp===true)!==s.mcp)return false;
    s.active=r.cua_active;
    s.registration=r.cua_registration;
    s.retried=r.cua_retried===true;
    s.listed=r.cua_listed===true;
    s.noRequest=r.cua_no_request===true;
    if(s.registration==='failed'){s.cancel('registration');return false;}
    if(s.pending)s.phase='核对对话';
    else if(s.active)s.phase=electron.BrowserWindow?.getFocusedWindow()?'请切到目标窗口':'控制中';
    else if(s.route)s.phase='等待任务';
    else if(s.registration==='pending')s.phase=s.retried?'正在补注册':'正在注册';
    else if(s.openDone)s.phase='已点击允许，等待调用';
    else if(s.mcp)s.phase=s.listed?'MCP 已列出，待调用':'MCP 已启用';
    else if(s.registration==='missing')s.phase='回执缺少 492';
    else if(s.noRequest||s.retried)s.phase='未收到控制请求';
    else if(s.registration==='confirmed')s.phase='已回执，待调用';
    else if(s.registration==='submitted')s.phase='已上报，待调用';
    else s.phase='等待任务';
    changed();
    return true;
  }
  async function checkLaunch(s,init,chat){
    if(!autoOpenView||!s.mcp||s.pending||s.route||s.openDone||(!s.manual&&launchUsed.has(s.accountKey))||!valid(s))return;
    try{
      const wc=autoOpenView();
      if(!wc || wc.isDestroyed())return;
      const url=wc.getURL();
      const key=chatKey(url)?.toLowerCase();
      if(key==null || foreground()!==url)return;
      if(init){
        s.openView=wc;
        s.openStamp=require('node:crypto').randomUUID();
      }else if(wc!==s.openView || !s.openReady || !s.listed || !key || typeof chat!=='string' ||
        !/^(?:c_)?[a-f\d]{1,16}$/i.test(chat) || key!=='c_'+chat.toLowerCase().replace(/^c_/,''))return;
      const deadline=Date.now()+600;
      const args=[init,s.openStamp,new URL(url).pathname,deadline].map(x=>JSON.stringify(x)).join(',');
      const ok=await wc.executeJavaScriptInIsolatedWorld(1002,[{code:`(${launchCard})(${args})`}]);
      if(ok!==true||!valid(s))return;
      if(init)s.openReady=true;
      else {s.openDone=true;launchUsed.add(s.accountKey);}
    }catch{} // Unknown layout or stale view: keep manual approval available.
  }
  async function poll(s){
    if(!valid(s))return s.cancel();
    if(!s.ready)return;
    // Keep the Go watchdog alive across turns and reject out-of-order replies.
    const seq=++s.sequence;
    const r=await command('CUA_STATUS',s.accountKey);
    if(seq<=s.lastReply)return;
    s.lastReply=seq;
    if(!apply(s,r))s.cancel('connector');
    else if(!s.openReady&&!s.listed&&s.mcp&&!s.checkingOpen&&s.sequence<=15){
      s.checkingOpen=true;
      try{await checkLaunch(s,true);}finally{s.checkingOpen=false;}
    }else if(s.openReady && !s.openDone && !s.route && r.cua_open_chat && !s.checkingOpen){
      s.checkingOpen=true;
      try{await checkLaunch(s,false,r.cua_open_chat);}finally{s.checkingOpen=false;}
    }
  }
  // Only this entry point is reachable from settings. Never accept a restore
  // flag, a mode, or an authorization from a renderer-provided argument.
  const start=arg=>arm(arg,null);
  async function arm(arg,mode){
    const current=owner();
    if(session||stopping)return {ok:false,reason:'busy'};
    if(!current)return {ok:false,reason:'disconnected'};
    if(current.accountKey!==arg.accountKey||current.grantRevision!==arg.grantRevision)return {ok:false,reason:'account'};
    lastError=null;
    const s=session={...current,abort:new AbortController(),manual:!mode,mcp:mode==='mcp',phase:mode?'正在恢复':'等待授权',active:false,sequence:0,lastReply:0};
    s.panic=()=>{if(session===s)stop();};
    s.cancel=reason=>{
      if(session!==s)return;
      const resume=s.ready&&saved(s.accountKey);
      pause(reason);
      if(resume)schedule(reason?3000:100);
    };
    let stage='shortcut';
    try{
      if(!registerStop(s))return {ok:false,reason:stage};
      s.poll=setInterval(()=>{void poll(s).catch(()=>s.cancel('connector'));},1000);
      changed();
      stage='dialog';
      if(!mode&&!await confirm(s))return {ok:false,reason:valid(s)?'declined':'cancelled'};
      if(!valid(s))return {ok:false,reason:'cancelled'};
      if(s.mcp && autoOpenView){
        // Optional auto-allow must not hold up local authorization on a stalled renderer.
        await Promise.race([checkLaunch(s,true),new Promise(resolve=>setTimeout(resolve,650))]);
        if(!valid(s))return {ok:false,reason:'cancelled'};
      }
      s.sent=true;
      stage='connector';
      const r=await command(s.mcp?'CUA_START_MCP':'CUA_START',s.accountKey);
      if(!apply(s,r))return {ok:false,reason:r?.error==='computer-use-unavailable'?'unavailable':stage};
      if(!mode){
        stage='storage';
        store?.set(s.accountKey,s.mcp?'mcp':'native');
        disabled.delete(s.accountKey);
        launchUsed.delete(s.accountKey);
      }
      s.ready=true;
      changed();
      return {ok:true};
    }catch{return {ok:false,reason:stage};}
    finally{if(!s.ready)s.cancel();}
  }
  async function request(req){
    const s=session;
    const {account_key,request_id,chat,action}=req;
    if(typeof request_id!=='string'||!request_id||typeof account_key!=='string'||!account_key)return;
    if(!s?.ready||s.pending||account_key!==s.accountKey||
        typeof action!=='string'||!/^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/.test(action))return decide(req,false);
    s.pending=req;
    try{
      if(typeof chat!=='string'||!/^(?:c_)?[a-f0-9]{1,16}$/i.test(chat)){
        return s.cancel('route');
      }
      const expected='c_'+chat.toLowerCase().replace(/^c_/,'');
      // A new draft can receive its conversation ID just after the first RPC.
      // Wait briefly for that transition, never for another conversation.
      const until=Date.now()+ROUTE_WAIT;
      while(valid(s)&&!s.route&&route()===''&&Date.now()<until){
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      if(!valid(s))return s.cancel();
      if(route()!==expected)return s.cancel('route');
      if(!s.route&&view){
        const wc=s.view=view();
        if(!wc||wc.isDestroyed())return s.cancel('route');
        const ended=()=>s.cancel();
        const listeners={'did-navigate-in-page':navigation,'did-navigate':ended,'render-process-gone':ended,destroyed:ended};
        s.unwatch=()=>{for(const [event,fn] of Object.entries(listeners))wc.removeListener(event,fn);};
        for(const [event,fn] of Object.entries(listeners))wc.on(event,fn);
      }
      s.route=expected;
      launchUsed.add(s.accountKey);
      s.pending=null;
      const r=await decide(req,true);
      if(r?.ok!==true||!valid(s))s.cancel();
    }catch{s.cancel();}
  }
  function navigation(){
    const s=session;
    if(s?.route&&route()!==s.route)s.cancel();
  }
  return {start,stop,pause,restore,status,request};
}
module.exports={create,preferences};
