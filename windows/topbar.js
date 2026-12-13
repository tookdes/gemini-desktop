// Runs only in the isolated preload for the packaged title bar.
window.addEventListener('DOMContentLoaded', () => {
  const area = document.querySelector('.actions-area');
  if (!area) return;
  const style = document.createElement('style');
  style.textContent = `
    .ge-action { -webkit-app-region:no-drag; cursor:pointer; display:flex; gap:6px; align-items:center;
      color:var(--text-secondary); background:none; font:500 12px var(--font-family); border:none;
      border-radius:16px; margin-inline:2px; padding:4px 10px; height:25px; white-space:nowrap }
    .ge-action:hover { background:var(--hover-bg); color:var(--text-primary) }
    .ge-action:first-child { background:#e8f0fe; color:#154c9f }
    .ge-action:first-child:hover { background:#d3e3fd }
    .ge-action:focus-visible { outline:2px solid var(--focus-ring) }
    @media(prefers-color-scheme:dark){.ge-action:first-child{background:#213b61;color:#b9d5ff}.ge-action:first-child:hover{background:#254879}}
    @media(max-width:470px){.ge-action{padding-inline:6px}.ge-action svg{display:none}.app-title-area{display:none}}
  `;
  document.head.append(style);
  const title = document.getElementById('app-title');
  if (title) title.textContent = 'Gemini Enhanced';
  for (const [tab, label, path, title] of [
    ['userscripts','脚本','M8 6 2 12l6 6 M16 6l6 6-6 6 M14 3l-4 18','脚本管理 · Ctrl+Shift+U'],
    ['tasks','Tasks','M3 6l2 2 4-5 M12 6h9 M3 16l2 2 4-5 M12 16h9','本地任务与连接文件夹 · Ctrl+Shift+T'],
  ]) {
    const btn = document.createElement('button');
    btn.className='ge-action'; btn.type='button'; btn.title=title; btn.id='ge-'+tab;
    const ns='http://www.w3.org/2000/svg', svg=document.createElementNS(ns,'svg');
    for(const [k,v] of Object.entries({width:15,height:15,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':2,'stroke-linecap':'round','stroke-linejoin':'round'}))svg.setAttribute(k,v);
    const line=document.createElementNS(ns,'path'); line.setAttribute('d',path); svg.append(line);
    btn.append(svg, label); btn.addEventListener('click',()=>require('electron').ipcRenderer.send('enhanced:open',tab));
    area.prepend(btn);
  }
});
