// SPDX-License-Identifier: MIT
(() => {
  'use strict';
  const api=window.settingsApi;
  const el=id=>document.getElementById(id);
  let lastSnapshot, requested, waitForTab, currentRestrictFiles=true;
  function select(tab) {
    if(!['userscripts','tasks'].includes(tab))return;
    requested=tab;
    clearInterval(waitForTab);
    let attempts=0;
    const trySelect=()=>{
      const target=el('btn-tab-'+requested);
      if(target){target.click();clearInterval(waitForTab);requested=null;void refresh();}
      else if(++attempts>=80)clearInterval(waitForTab);
    };
    waitForTab=setInterval(trySelect,60);
  }
  function render(s) {
    const pane=el('pane-tasks');
    if(!pane || !s)return;
    let box=el('ge-task-card');
    if(!box){
      box=document.createElement('section');box.id='ge-task-card';box.setAttribute('aria-live','polite');
      for(const tag of ['strong','p','small','button'])box.append(document.createElement(tag));
      const action=box.lastElementChild;
      action.type='button';action.id='ge-connect';
      action.addEventListener('click',async event=>{
        if(!event.isTrusted || action.disabled)return;
        action.disabled=true;
        try{await api.setEnhancedTasks(action.dataset.disconnect!=='true');await refresh();}
        finally{action.disabled=false;}
      });
      const anchor=el('desc-pane-tasks');
      if(anchor)anchor.after(box);else pane.prepend(box);
      const policyBox=document.createElement('section');policyBox.id='ge-policy';
      const pTitle=document.createElement('strong');pTitle.textContent='任务能力开关';
      const pDesc=document.createElement('p');pDesc.textContent='这些开关与 Linux 版一致：Windows 无 OS 级进程沙箱，命令与 Python 的默认工作目录限定在已连接文件夹内。';
      policyBox.append(pTitle,pDesc);
      const rows=[
        {id:'ge-pol-cmd',label:'命令沙箱偏好',type:'check',key:'commandSandbox',opt:null,desc:'仅影响策略状态（Windows 侧无 OS 级沙箱隔离）。'},
        {id:'ge-pol-fs',label:'文件工具访问范围',type:'select',key:'restrictFileTools',opt:[['1','仅已连接文件夹'],['0','全部文件系统（危险）']],desc:''},
        {id:'ge-pol-backups',label:'编辑前自动备份文件',type:'check',key:'fileBackups',opt:null,desc:'在修改现有文件前保留原始副本，超过保留期后自动清理。'},
        {id:'ge-pol-browser',label:'内置浏览器工具（CDP）',type:'check',key:'browserTools',opt:null,desc:'通过本机 Chrome/Edge/Chromium 的 DevTools 端口控制页面。'},
        {id:'ge-pol-bscripts',label:'允许在页面运行脚本',type:'check',key:'browserScriptTools',opt:null,desc:'仅在开启浏览器工具后生效。'},
        {id:'ge-pol-mcp',label:'接入 Antigravity MCP',type:'check',key:'useAntigravityMcp',opt:null,desc:'开启后读取 ~/.gemini/config/mcp_config.json，否则读取本应用配置。'},
      ];
      for(const row of rows){
        const wrap=document.createElement('div');wrap.className='setting-item';
        const label=document.createElement('label');label.textContent=row.label;label.htmlFor=row.id;
        const ctrl=document.createElement(row.type==='select'?'select':'input');
        ctrl.id=row.id;
        if(row.type==='select'){for(const [v,t] of row.opt){const o=document.createElement('option');o.value=v;o.textContent=t;ctrl.append(o);}}
        else{ctrl.type='checkbox';}
        ctrl.disabled=true;
        ctrl.addEventListener('change',()=>{
          if(!policyLoaded)return;
          syncDependentControls();
          const patch={};
          if(row.id==='ge-pol-cmd') patch.commandSandbox=ctrl.checked;
          else if(row.id==='ge-pol-fs') patch.restrictFileTools=ctrl.value==='1';
          else if(row.id==='ge-pol-backups') patch.fileBackups=ctrl.checked;
          else if(row.id==='ge-pol-browser'){
            patch.browserTools=ctrl.checked;
            if(!ctrl.checked) patch.browserScriptTools=false;
          }
          else if(row.id==='ge-pol-bscripts') patch.browserScriptTools=ctrl.checked;
          else if(row.id==='ge-pol-mcp') patch.useAntigravityMcp=ctrl.checked;
          void applyPolicy(patch);
        });
        wrap.append(label,ctrl);
        if(row.desc){const d=document.createElement('p');d.textContent=row.desc;wrap.append(d);}
        policyBox.append(wrap);
      }
      box.after(policyBox);
      const policyIds=['ge-pol-cmd','ge-pol-fs','ge-pol-backups','ge-pol-browser','ge-pol-bscripts','ge-pol-mcp'];
      let policyLoaded=false;
      function setPolicyControlsDisabled(dis){
        for(const id of policyIds){const n=el(id);if(n)n.disabled=dis;}
      }
      function syncDependentControls(){
        if(!policyLoaded){setPolicyControlsDisabled(true);return;}
        setPolicyControlsDisabled(false);
        const browserEl=el('ge-pol-browser');
        const scriptsEl=el('ge-pol-bscripts');
        if(browserEl && scriptsEl){
          scriptsEl.disabled=!browserEl.checked;
        }
      }
      async function applyPolicy(patch){
        if(!policyLoaded||typeof api.setPolicy!=='function'||!patch||!Object.keys(patch).length)return;
        if(typeof patch.restrictFileTools==='boolean') currentRestrictFiles=patch.restrictFileTools;
        setPolicyControlsDisabled(true);
        try{
          await api.setPolicy(patch);
        }finally{
          await loadPolicy();
        }
      }
      async function loadPolicy(){
        if(typeof api.getPolicy!=='function')return;
        try{
          const p=await api.getPolicy();
          if(!p){policyLoaded=false;syncDependentControls();return;}
          policyLoaded=true;
          currentRestrictFiles=p.restrictFileTools!==false;
          el('ge-pol-cmd').checked=!!p.commandSandbox;
          el('ge-pol-fs').value=currentRestrictFiles?'1':'0';
          el('ge-pol-backups').checked=!!p.fileBackups;
          el('ge-pol-browser').checked=!!p.browserTools;
          el('ge-pol-bscripts').checked=!!p.browserScriptTools;
          el('ge-pol-mcp').checked=!!p.useAntigravityMcp;
          syncDependentControls();
        }catch{policyLoaded=false;syncDependentControls();}
      }
      policyBox._reloadPolicy=()=>{if(!policyLoaded)void loadPolicy();};
      void loadPolicy();
    } else if(typeof el('ge-policy')?._reloadPolicy==='function'){
      el('ge-policy')._reloadPolicy();
    }
    let title,detail;
    const live=lastSnapshot?.connectorAvailable===true && s.connected && s.authorized;
    const ready=live && lastSnapshot.taskSandboxAvailable===true;
    if(!s.bundled || !s.active) {
      title='本地组件未加载'; detail='请完整解压预览版，检查安全软件是否隔离了连接器或原生模块。';
    } else if(!s.native) {
      title='当前使用网页登录';detail='网页会话无法授权本机连接器。请正常启动增强版，使用系统浏览器登录。';
    } else if(!s.consent && s.mode===9) {
      title='本机任务引擎已断开';detail='点击下方「启用文件任务」可重新授权并恢复已连接文件夹。';
    } else if(!s.authorized) {
      title=s.mode===8?'原生登录未完成':'先完成桌面登录';
      detail='关闭设置，在 Gemini 登录页通过系统浏览器授权，之后会自动启用文件任务。';
    } else if(s.registration==='registration-failed') {
      title='Google 设备注册失败';detail='连接器会重试。请检查网络和账号权限，这不是文件夹授权问题。';
    } else if(!live) {
      title='等待本地任务引擎回应'; detail='若长时间没有连接，请断开后再启用，并确认完整解压预览版。';
    } else if(lastSnapshot.taskSandboxAvailable===false) {
      title='受限文件工具不可用';detail='请检查当前预览版组件。';
    } else if(!lastSnapshot.connectedFolders?.length) {
      title='尚未连接文件夹';detail='点击下方「添加文件夹」，选择一个要交给任务访问的目录。连接后会自动注册并持久保存。';
    } else if(s.registration!=='registered') {
      title=`已连接 ${lastSnapshot.connectedFolders.length} 个文件夹 · 正在向 Google 注册`;
      detail='本地连接器已就绪，正在等待 Google 设备注册完成，注册完成后即可执行任务。';
    } else {
      title=`已连接 ${lastSnapshot.connectedFolders.length} 个文件夹 · 任务可用`;
      detail='直接在对话里使用任务工具即可。文件夹会在重启后自动恢复，无需重新添加。';
      if(s.latest?.enabled)detail+=' 最近一轮已请求本机工具。';
    }
    box.dataset.live=String(ready && s.registration==='registered' && s.latest?.enabled && s.lastTool?.ok && s.lastTool.at>=s.latest.at);
    const toolNames={
      ListDir:'列出目录',ViewFile:'读取文件',WriteToFile:'新建文本',FindByName:'按名查找',
      GrepSearch:'搜索内容',FindFolders:'查找文件夹',ConnectFolders:'连接文件夹',
      ReplaceFileContent:'编辑文本',MultiReplaceFileContent:'批量编辑',
      RunCommand:'运行命令',CommandStatus:'命令状态',SendCommandInput:'命令输入',RunPython:'运行 Python',
      ListMcpServers:'列出 MCP',ExecuteMcp:'调用 MCP',
      BrowserListPages:'列出标签页',BrowserNewPage:'新建标签页',BrowserSelectPage:'切换标签页',
      BrowserNavigate:'页面导航',BrowserSnapshot:'页面快照',BrowserFind:'页面查找',
      BrowserScroll:'页面滚动',BrowserClick:'页面点击',BrowserFill:'填写输入',
      BrowserFillForm:'填写表单',BrowserWaitFor:'等待页面',BrowserHandleDialog:'处理弹窗',
      BrowserEvaluateScript:'执行页面脚本',
      InstallCloudSkill:'安装云端技能',PackageAndUploadSkill:'上传技能',
      DownloadFromDrive:'从 Drive 下载',ExportFromDrive:'从 Drive 导出',UploadToDrive:'上传至 Drive',
      Unsupported:'不支持的操作',
    };
    const [heading,body,hint,button]=box.children;
    if(s.lastTool){
      const ago=Math.max(0,Math.round((Date.now()-s.lastTool.at)/1000));
      const toolOutcome=s.lastTool.status==='background'
        ? '后台运行中'
        : (typeof s.lastTool.exitCode==='number' && s.lastTool.exitCode!==0)
          ? `退出码 ${s.lastTool.exitCode}`
          : (s.lastTool.ok?'成功':'被拒绝或失败');
      detail+=` 最近一次本机操作：${toolNames[s.lastTool.name]||'操作'} · ${toolOutcome} · ${ago} 秒前。`;
    }else if(s.latest?.enabled)detail+=' 客户端已请求工具，但还没有本机执行记录。';
    button.hidden=!s.consent && !(s.native && s.mode===9 && s.bundled);
    button.dataset.disconnect=String(s.consent);
    button.textContent=s.consent?'断开本次连接':'启用文件任务';
    const cloud=s.registration==='registered'?'Google 已注册':s.registration==='registration-failed'?'注册失败':s.consent?'等待注册':'未连接';
    const fsScope=currentRestrictFiles?'已连接文件夹':'全部文件系统';
    const note=`${cloud}。文件范围：${fsScope} · 命令/Python 工作目录默认限定在已连接文件夹内（无 OS 级进程沙箱）。`;
    const description=el('desc-connected-folders');
    if(description)description.textContent='在你选中的文件夹内列出、查找、读取和编辑文本文件，并能运行命令与 Python。';
    for(const [node,text] of [[heading,title],[body,detail],[hint,note]])if(node.textContent!==text)node.textContent=text;
  }
  async function refresh(){
    try{
      const s=await api.getEnhancedStatus();
      if(s?.tab)select(s.tab);
      render(s);
    }catch(error){window.__geLastError=String(error&&error.stack||error);}
  }
  function init(){
    const style=document.createElement('style');
    style.textContent=`
      .backdrop{padding:0}.modal-card{width:100%;height:100%;max-width:none;max-height:none;border:0;border-radius:0}
      #backup-alert-setting-item,#tasks-sandbox-warning-item{display:none!important}
      #ge-connect:not([hidden]){display:block;background:#a8c7fa;color:#062e6f;border:0;border-radius:24px;padding:9px 18px;margin-top:12px;font:500 14px var(--font-family);cursor:pointer}
      #ge-connect:disabled{opacity:.5}#ge-connect[data-disconnect=true]{color:var(--text-primary);background:transparent;border:1px solid var(--card-border)}
      .tab-content>*{max-width:920px}.sidebar{overflow-y:auto}
      #ge-task-card{border:1px solid var(--card-border);background:color-mix(in srgb,#4285f4 7%,transparent);padding:15px 18px;margin:12px 0 18px;border-radius:16px;line-height:1.55}
      #ge-task-card strong{display:flex;align-items:center;gap:8px;font-size:15px;font-weight:600}
      #ge-task-card strong:before{content:'';height:9px;width:9px;flex:none;border-radius:50%;background:#e09c25}
      #ge-task-card[data-live=true] strong:before{background:#21966b}
      #ge-task-card p{margin:6px 0 4px;font-size:14px}#ge-task-card small{font-size:12px;color:var(--text-secondary)}
      #ge-policy{margin:0 0 18px;padding:14px 18px;border-radius:16px;border:1px solid var(--card-border);font-size:14px;line-height:1.6}
      #ge-policy>p{margin:4px 0 10px;color:var(--text-secondary)}
      #ge-policy .setting-item{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin:6px 0}
      #ge-policy .setting-item>p{flex-basis:100%;margin:0;font-size:12px;color:var(--text-secondary)}
      #ge-policy label{font-weight:500}#ge-policy select,#ge-policy input[type=checkbox]{accent-color:#a8c7fa}
      @media(max-width:700px){.modal-body{min-width:0}.sidebar{max-width:152px}.tab-content{min-width:0;overflow-wrap:anywhere}}
    `;
    document.head.append(style);
    // The portable app does not install a login helper or modify the official startup entry.
    for(const id of ['toggle-open-at-login','label-full-chat-shortcut','label-minichat-shortcut','label-stc-shortcut','label-shortcut','label-disable-shortcut-in-fullscreen']){
      const row=el(id)?.closest('.setting-item');if(row)row.style.setProperty('display','none','important');
    }
    api.onTasksUpdated(data=>{lastSnapshot={connectorAvailable:data.connectorAvailable,taskSandboxAvailable:data.taskSandboxAvailable,connectedFolders:Array.isArray(data.connectedFolders)?data.connectedFolders:[]};void refresh()});
    api.onEnhancedTab(tab=>{select(tab);void refresh()});
    api.onOpened(()=>{void refresh()});
    let pollTimer=null;
    const stopPoll=()=>{if(pollTimer!==null){clearInterval(pollTimer);pollTimer=null;}};
    const startPoll=()=>{if(pollTimer===null && !document.hidden)pollTimer=setInterval(()=>{void refresh();},2100);};
    document.addEventListener('visibilitychange',()=>{if(document.hidden){stopPoll();}else{void refresh();startPoll();}});
    window.addEventListener('beforeunload',stopPoll);
    void refresh();
    startPoll();
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init,{once:true});else init();
})();
