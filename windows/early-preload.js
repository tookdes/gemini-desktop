// Appended to the sandboxed main and Mini Chat preloads. Do not expose IPC
// to the page. Run bootstrap and hooks together before the first page script.
;(() => {
  if (window !== window.top || location.origin !== 'https://gemini.google.com') return;
  try {
    const {ipcRenderer, webFrame, contextBridge} = require('electron');
    if (/^\/(?:u\/\d+\/)?app(?:\/|$)/.test(location.pathname)) {
      contextBridge.exposeInMainWorld('geTaskHandoffEpoch', () => ipcRenderer.sendSync('enhanced:task-handoff-epoch'));
    }
    const code = ipcRenderer.sendSync('enhanced:early-scripts');
    if (code) webFrame.executeJavaScript(code).catch(() => {});
  } catch {
    // Normal dom-ready injection still works if the early hook is unavailable.
  }
})();
