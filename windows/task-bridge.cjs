// SPDX-License-Identifier: MIT
'use strict';
// Only identify native chat routes; do not guess a conversation from share links.
function chatKey(raw) {
  try {
    const u=new URL(raw);
    if(u.origin!=='https://gemini.google.com'||u.username||u.password)return null;
    const route=/^\/(?:u\/\d+\/)?app(?:\/(?:c_)?([a-f\d]{1,16}))?\/?$/i.exec(u.pathname);
    if(!route)return null;
    return route[1]?'c_'+route[1]:'';
  } catch {return null;}
}
async function mounted(host,granted,path){
  if(!granted || typeof path!=='string' || host.account()!==granted || !host.status().authorized)return false;
  const snapshot=await host.folders();
  return host.account()===granted && host.status().authorized && !!snapshot?.mounted?.some(item=>item.path===path);
}
async function attach(host,currentGrant,folder){
  const wc=host.chat();
  const key=chatKey(wc?.getURL());
  if(key===null)return {error:'route'};
  const granted=currentGrant();
  if(!await mounted(host,granted,folder) || currentGrant()!==granted)return {error:'mount'};
  if(host.chat()!==wc || wc.isDestroyed() || chatKey(wc.getURL())!==key)return {error:'route'};
  const res=await host.attach(wc,key,folder);
  return res?.ok?{ok:true,draft:key===''}:{error:'attach'};
}
const KNOWN_TOOLS = new Set([
  'ListDir','ViewFile','WriteToFile','ReplaceFileContent','MultiReplaceFileContent',
  'FindByName','GrepSearch','FindFolders','ConnectFolders',
  'RunCommand','CommandStatus','SendCommandInput','RunPython',
  'ListMcpServers','ExecuteMcp',
  'BrowserListPages','BrowserNewPage','BrowserSelectPage','BrowserNavigate',
  'BrowserSnapshot','BrowserFind','BrowserScroll','BrowserClick','BrowserFill',
  'BrowserFillForm','BrowserWaitFor','BrowserHandleDialog','BrowserEvaluateScript',
  'InstallCloudSkill','PackageAndUploadSkill',
  'DownloadFromDrive','ExportFromDrive','UploadToDrive',
  'Unsupported',
]);
function activity(){
  let latest=null, lastTool=null;
  return {
    clear(){latest=lastTool=null},
    turn(enabled){latest={enabled:enabled===true,at:Date.now()}},
    tool(msg){
      if(typeof msg?.tool==='string' && KNOWN_TOOLS.has(msg.tool)){
        const entry={name:msg.tool,ok:msg.ok===true,at:Date.now()};
        if(typeof msg.status==='string' && msg.status) entry.status=msg.status;
        if(typeof msg.exitCode==='number' && Number.isFinite(msg.exitCode)) entry.exitCode=msg.exitCode;
        lastTool=entry;
      }
    },
    state(){return {latest,lastTool}},
  };
}
module.exports={activity,attach,mounted,chatKey};
