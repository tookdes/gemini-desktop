// Use the installed controller in a private, offline Gemini origin. All
// buttons are local counters, all shell replies are synthetic.
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {WebContentsView,session}=require('electron');
module.exports=async function(until){
  const ses=session.fromPartition('desktop-card-fixture');
  const url='https://gemini.google.com/u/1/app/abc';
  ses.protocol.handle('https',()=>new Response('<!doctype html><meta charset="utf-8"><main><chat-window><model-response data-test-id="conversation-turn"><section>电脑控制测试成功</section></model-response></chat-window></main><div class="leading-actions-wrapper"></div>',{headers:{'Content-Type':'text/html; charset=utf-8'}}));
  ses.webRequest.onBeforeRequest((req,done)=>done({cancel:req.url!==url}));
  const view=new WebContentsView({webPreferences:{session:ses,backgroundThrottling:false,sandbox:true,contextIsolation:true,nodeIntegration:false}});
  view.setBounds({x:0,y:0,width:900,height:620});
  const wc=view.webContents;
  const js=code=>wc.executeJavaScript(code);
  const {create,preferences}=require('./resources/app/src/computer-use.cjs');
  const directory=path.join(__dirname,'test-control-choices');
  const freshStore=()=>preferences(directory,require('electron').safeStorage);
  let active=false, listed=false;
  const commands=[];
  const owner=()=>({accountKey:'fake',grantRevision:1});
  const ctl=create({owner,foreground:()=>wc.getURL(),autoOpenView:()=>wc,
    electron:{globalShortcut:{isRegistered:()=>active,register:()=>active=true,unregister:()=>{active=false}},dialog:{showMessageBox:async()=>({response:2,checkboxChecked:true})}},
    store:freshStore(),
    send(m){commands.push(m.cmd);return {ok:true,cua_enabled:true,cua_active:false,cua_mcp:true,cua_listed:listed,cua_open_chat:listed?'c_abc':undefined,expires_at:0}}});
  try{
    await wc.loadURL(url);
    const source=fs.readFileSync(path.join(__dirname,'resources/app/userscripts/auto-allow-actions.js'),'utf8');
    await js(`window.counter={allow:0,cancel:0,old:0};
      window.card=which=>{
        const el=document.createElement('div');el.className='confirmation-card';
        el.innerHTML='<h3>Run open_app?</h3><p>Allow Gemini to run open_app on your machine?</p><pre>{"app_name":"Notepad3"}</pre><div><button>取消</button><button><span>允许</span></button></div>';
        el.querySelector('button').onclick=()=>counter.cancel++;
        el.querySelector('button:last-child').onclick=()=>counter[which]++;
        document.querySelector('model-response').append(el);return el;
      };
      window.old=card('old');
      window.stopScript=(function(geminiUserscript){${source}\n})({surface:'main',log(){},t:dict=>dict.zh_CN});true`);
    assert.equal(await js(`document.getElementById('gdu-auto-allow-widget').getAttribute('data-ge-policy')`),'always');
    const {BrowserWindow}=require('electron');
    const before=BrowserWindow.getAllWindows().length;
    assert.deepEqual(await ctl.start(owner()),{ok:true});
    assert.equal(BrowserWindow.getAllWindows().length,before);
    assert.equal(freshStore().get('fake'),'mcp');
    assert.equal(freshStore().get('other'),null);
    assert.equal(await js(`window.live=card('allow');typeof window.__geLaunch`),'undefined');
    await new Promise(resolve=>setTimeout(resolve,430));
    assert.deepEqual(await js('counter'),{allow:0,cancel:0,old:0});
    listed=true;
    await until(()=>js('counter.allow===1'));
    await js(`live.remove();window.live=card('allow');true`);
    await new Promise(resolve=>setTimeout(resolve,460));
    const counts=await js('counter');
    assert.deepEqual(counts,{allow:1,cancel:0,old:0});
    assert.equal(ctl.status().bound,false);
    assert.ok(!commands.includes('CUA_DECIDE'));
    await js('stopScript();true');
    ctl.pause();
    const restart=create({owner,store:freshStore(),foreground:()=>url,
      electron:{globalShortcut:{isRegistered:()=>active,register:()=>active=true,unregister:()=>{active=false}}},
      send(m){commands.push(m.cmd);return {ok:true,cua_enabled:true,cua_active:false,cua_mcp:true,expires_at:0}}});
    try{
      await restart.restore();
      assert.equal(commands.at(-1),'CUA_START_MCP');
      assert.equal(restart.status().ready,true);
      assert.equal(BrowserWindow.getAllWindows().length,before);
    }finally{restart.stop();}
    assert.equal(freshStore().get('fake'),null);
    return {...counts,restored:true,stopped:true,noOverlay:true};
  }finally{ctl.stop();if(!wc.isDestroyed())wc.close();ses.protocol.unhandle('https');}
};
