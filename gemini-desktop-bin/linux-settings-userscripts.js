// SPDX-License-Identifier: MIT
(() => {
  'use strict';

  const FALLBACK_MESSAGES = {
    tab_label: 'Scripts',
    tab_title: 'Scripts',
    tab_desc: 'Manage built-in and custom userscripts, plus developer debugging options.',
    section_title: 'Custom scripts',
    master_label: 'Enable custom userscripts',
    master_desc: 'Inject enabled scripts from your custom folder into Gemini pages (does not affect built-in scripts). Only enable custom scripts you trust.',
    master_env_forced: 'Forced on by GEMINI_ENABLE_USERSCRIPTS environment variable.',
    auto_reload_label: 'Auto-reload on file changes',
    auto_reload_desc: 'Watch the scripts folder and reload matching pages automatically when .js files change.',
    builtin_title: 'Built-in scripts',
    builtin_desc: 'Bundled scripts included with Gemini Desktop. Disabled by default; enable as needed.',
    builtin_badge: 'Built-in',
    builtin_empty: 'No built-in scripts found.',
    list_title: 'Custom userscripts',
    btn_open_folder: 'Open folder',
    btn_reload: 'Reload',
    btn_view: 'View',
    btn_hide: 'Hide',
    btn_close: 'Close',
    btn_open_file: 'Open',
    btn_delete: 'Delete',
    btn_confirm_delete: 'Confirm delete?',
    btn_copy: 'Copy',
    btn_copy_code: 'Copy code',
    btn_copied: 'Copied',
    btn_wrap_on: 'Wrap: On',
    btn_wrap_off: 'Wrap: Off',
    btn_disable_all: 'Disable all scripts',
    btn_resume_scripts: 'Resume scripts',
    btn_done: 'Done',
    viewer_lines: '$1 lines',
    safe_mode_banner_cli: 'Safe mode ($1) is active. All built-in and custom scripts are paused for this session.',
    safe_mode_banner_env: 'Safe mode (GEMINI_DISABLE_USERSCRIPTS) is active. All built-in and custom scripts are paused for this session.',
    crash_guard_banner: 'A Gemini page crashed ($1) while scripts were active. All scripts have been paused for this session to prevent crash loops.',
    disable_all_done: 'All scripts have been disabled.',
    empty_list: 'No custom .js scripts found. Drop .js files into the folder and click Reload.',
    target_main: 'main',
    target_minichat: 'minichat',
    status_active: 'Active',
    status_paused: 'Paused',
    status_error: 'Error',
    status_idle: 'Idle',
    status_disabled: 'Disabled',
    devtools_section_title: 'Developer tools',
    devtools_menu_label: 'Show developer tools menu',
    devtools_menu_desc: 'Show "Inspect Element" and "Open DevTools" in the tray and right-click menus (including MiniChat).',
    devtools_env_forced: 'Forced on by GEMINI_SHOW_DEVTOOLS environment variable.',
    cdp_label: 'Enable local CDP debugging (random port)',
    cdp_desc: 'Bind Chrome DevTools Protocol to a random 127.0.0.1 port so AI tools can inspect pages and develop scripts. Takes effect after restarting Gemini.',
    cdp_env_forced: 'Forced on by GEMINI_ENABLE_CDP environment variable.',
    cdp_restart_required: 'Restart Gemini to apply the CDP setting change.',
    cdp_restart_to_enable: 'Restart Gemini to start the local CDP debugging server.',
    cdp_restart_to_disable: 'CDP remains active in this session. Restart Gemini to stop it.',
    cdp_cli_override: 'CDP was started via CLI (--remote-debugging-port). This setting does not stop or change the current port.',
    cdp_active_endpoint: 'Listening on $1',
    cdp_active_pending: 'CDP enabled; waiting for active port...',
    cdp_inactive: 'CDP is currently inactive.',
    error_prefix: 'Error: ',
    reload_done: 'Reloaded ($1 view(s)).',
    open_folder_failed: 'Failed to open folder: $1',
    open_file_failed: 'Failed to open file: $1',
    read_failed: 'Failed to read script: $1',
    delete_failed: 'Failed to delete script: $1',
  };

  const VIEWER_WRAP_KEY = 'gemini-settings:userscripts-viewer-wrap';

  function loadViewerWordWrap() {
    try {
      return window.localStorage?.getItem(VIEWER_WRAP_KEY) === '1';
    } catch {
      return false;
    }
  }

  function saveViewerWordWrap(enabled) {
    try {
      window.localStorage?.setItem(VIEWER_WRAP_KEY, enabled ? '1' : '0');
    } catch {}
  }

  let refreshSeq = 0;
  let lastState = null;
  let statusNotice = null; // {text: string, isError: boolean} | null
  let copyTimer = null;
  let viewerCopyTimer = null;
  let activeViewer = null; // {script, content, size} | null
  let viewerWordWrap = loadViewerWordWrap();
  const pendingDeletes = new Map(); // scriptId -> timeoutId

  function msg(state, key) {
    return (state && state.messages && state.messages[key]) || FALLBACK_MESSAGES[key] || key;
  }

  function formatDisplayDir(fullDir) {
    if (typeof fullDir !== 'string' || !fullDir) return '';
    return fullDir.replace(/^\/home\/[^/]+(?=\/|$)/, '~');
  }

  function formatSize(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function copyTextToClipboard(text) {
    if (!text) return Promise.resolve(false);
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text).then(() => true).catch(() => fallbackCopy(text));
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function fallbackCopy(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  function ensureStyles() {
    if (document.getElementById('linux-userscripts-styles')) return;
    const style = document.createElement('style');
    style.id = 'linux-userscripts-styles';
    style.textContent = `
.userscripts-pane-header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:4px}
.userscripts-pane-header .tab-title{margin-bottom:0}
.userscripts-guard-banner{background:color-mix(in srgb,var(--warning-color) 10%,var(--setting-card-bg));border:1px solid var(--warning-color);border-radius:var(--shape-corner-lg);padding:12px 16px;display:none;flex-direction:column;gap:10px}
.userscripts-guard-text{font-size:clamp(11.5px,0.92vw,12.5px);line-height:1.45;color:var(--text-primary);font-weight:500}
.userscripts-guard-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.userscript-entry{display:flex;flex-direction:column;gap:8px;width:100%}
.userscript-header-actions{display:flex;align-items:center;gap:8px;flex-shrink:0;flex-wrap:wrap}
.userscript-title-line{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.userscript-badge{display:inline-flex;align-items:center;padding:2px 8px;border-radius:var(--shape-corner-full);font-size:11px;font-weight:500;line-height:1.4;white-space:nowrap}
.userscript-badge-active{background:color-mix(in srgb,#1ea446 16%,transparent);color:#146c2e}
.userscript-badge-paused{background:color-mix(in srgb,var(--warning-color) 18%,transparent);color:var(--warning-color)}
.userscript-badge-error{background:var(--md-sys-color-error-container,#f9dedc);color:var(--md-sys-color-on-error-container,#410e0b)}
.userscript-badge-idle{background:var(--md-sys-color-surface-container-highest,#dde3ea);color:var(--text-secondary)}
.userscript-badge-disabled{background:var(--md-sys-color-surface-container-high,#e9eef6);color:var(--text-tertiary)}
.userscript-badge-target{background:var(--md-sys-color-primary-container,#d3e3fd);color:var(--md-sys-color-on-primary-container,#0842a0)}
.userscript-badge-builtin{background:color-mix(in srgb,var(--primary-blue) 12%,transparent);color:var(--primary-blue)}
.userscripts-scroll-list{max-height:min(460px,52vh);overflow-y:auto;padding-inline-end:4px}
.connected-folder-row.userscript-row{align-items:flex-start}
.userscript-row-actions{display:flex;align-items:center;gap:6px;flex-shrink:0;flex-wrap:wrap;padding-top:2px}
.userscript-row-actions .btn-action{padding:4px 10px;font-size:11px}
.userscript-file-meta{font-size:11px;color:var(--text-tertiary);word-break:break-all;line-height:1.4}
.userscript-desc{font-size:11.5px;color:var(--text-secondary);line-height:1.45;white-space:normal;overflow:visible;text-overflow:clip;word-break:break-word;overflow-wrap:anywhere;margin-top:2px}
.btn-action.userscripts-wrap-active{background:var(--btn-primary-hover-bg,color-mix(in srgb,var(--primary-blue) 12%,transparent));font-weight:600}
.userscripts-viewer-backdrop{position:fixed;inset:0;z-index:1000;background:var(--bg-backdrop,rgba(0,0,0,0.55));backdrop-filter:blur(6px);display:none;align-items:center;justify-content:center;padding:20px}
.userscripts-viewer-dialog{width:min(1160px,100%);height:100%;max-width:calc(100vw - 24px);max-height:calc(100vh - 24px);background:var(--card-bg);border:1px solid var(--card-border);border-radius:var(--shape-corner-lg);box-shadow:var(--shadow-elevation-3);display:flex;flex-direction:column;overflow:hidden}
.userscripts-viewer-header{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;padding:14px 18px;border-bottom:1px solid var(--divider-color);flex-shrink:0}
.userscripts-viewer-heading{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1}
.userscripts-viewer-title-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.userscripts-viewer-title{font-size:14px;font-weight:600;color:var(--text-primary);word-break:break-word}
.userscripts-viewer-meta{font-size:11.5px;color:var(--text-tertiary);word-break:break-all}
.userscripts-viewer-actions{display:flex;align-items:center;gap:8px;flex-shrink:0;flex-wrap:wrap}
.userscripts-viewer-body{flex:1;overflow:auto;background:var(--preview-bg);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.55;padding:10px 0;--viewer-gutter-w:48px}
.userscripts-viewer-table{display:table;table-layout:auto;width:max-content;min-width:100%;border-collapse:collapse}
.userscripts-viewer-body.is-wrapped .userscripts-viewer-table{table-layout:fixed;width:100%}
.userscripts-viewer-line{display:table-row}
.userscripts-viewer-ln{display:table-cell;width:var(--viewer-gutter-w);min-width:var(--viewer-gutter-w);padding:0 10px 0 12px;text-align:right;vertical-align:top;color:var(--text-tertiary);border-inline-end:1px solid var(--divider-color);user-select:none;-webkit-user-select:none;white-space:pre;position:sticky;left:0;background:var(--preview-bg)}
.userscripts-viewer-text{display:table-cell;padding:0 16px;vertical-align:top;color:var(--text-primary);white-space:pre;user-select:text;-webkit-user-select:text}
.userscripts-viewer-text:empty::before{content:"\\00a0"}
.userscripts-viewer-body.is-wrapped .userscripts-viewer-ln{position:static;width:var(--viewer-gutter-w)}
.userscripts-viewer-body.is-wrapped .userscripts-viewer-text{white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}
.userscripts-cdp-endpoint-row{margin-top:6px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.userscripts-cdp-endpoint{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;padding:3px 8px;border-radius:var(--shape-corner-sm);background:var(--preview-bg);border:1px solid var(--card-border);color:var(--text-primary);user-select:text;-webkit-user-select:text}
.userscripts-cdp-endpoint-row .btn-action{padding:3px 10px;font-size:11px}
@media (prefers-color-scheme:dark){
  .userscript-badge-active{background:color-mix(in srgb,#81c995 18%,transparent);color:#9be69a}
}
@media (max-width:640px){
  .connected-folder-row.userscript-row{flex-direction:column;align-items:stretch}
  .userscript-row-actions{justify-content:flex-end}
  .userscripts-viewer-header{flex-direction:column;align-items:stretch}
  .userscripts-viewer-actions{justify-content:flex-end}
}
`;
    (document.head || document.documentElement).appendChild(style);
  }

  function createSvgIcon() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const pathEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    pathEl.setAttribute('d', 'M9.4 16.6L4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0l4.6-4.6-4.6-4.6L16 6l6 6-6 6-1.4-1.4z');
    svg.appendChild(pathEl);
    return svg;
  }

  function createSwitch(id, checked, disabled, onChange) {
    const label = document.createElement('label');
    label.className = 'switch';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.setAttribute('role', 'switch');
    if (id) input.id = id;
    input.checked = Boolean(checked);
    input.disabled = Boolean(disabled);
    input.addEventListener('change', onChange);
    const slider = document.createElement('span');
    slider.className = 'slider';
    label.appendChild(input);
    label.appendChild(slider);
    return {label, input};
  }

  function createToggleSettingItem({itemId, labelId, descId, warnId, warnSpanId, switchId, onToggle}) {
    const item = document.createElement('div');
    item.className = 'setting-item';
    item.id = itemId;

    const textBox = document.createElement('div');
    textBox.className = 'setting-text';

    const lbl = document.createElement('div');
    lbl.className = 'setting-label';
    lbl.id = labelId;

    const sub = document.createElement('div');
    sub.className = 'setting-sublabel';
    sub.id = descId;

    textBox.appendChild(lbl);
    textBox.appendChild(sub);

    if (warnId && warnSpanId) {
      const warn = document.createElement('div');
      warn.className = 'inline-warning';
      warn.id = warnId;
      warn.style.display = 'none';
      const warnSpan = document.createElement('span');
      warnSpan.id = warnSpanId;
      warn.appendChild(warnSpan);
      textBox.appendChild(warn);
    }

    const sw = createSwitch(switchId, false, false, onToggle);
    item.appendChild(textBox);
    item.appendChild(sw.label);
    return {item, textBox, input: sw.input};
  }

  async function applyConfigUpdate(patch, checkbox) {
    const api = window.settingsApi;
    if (!api || typeof api.setUserscriptsConfig !== 'function') return;
    if (checkbox) checkbox.disabled = true;
    statusNotice = null;
    try {
      const next = await api.setUserscriptsConfig(patch);
      if (next && typeof next === 'object') {
        if (next.ok === false && next.error) {
          statusNotice = {text: String(next.error), isError: true};
        }
        render(next);
      }
    } catch (err) {
      statusNotice = {text: err && err.message ? String(err.message) : String(err), isError: true};
      render(lastState);
    }
  }

  function activateTab() {
    document.querySelectorAll('.tab-content').forEach(el => el.classList.remove('active'));
    document.querySelectorAll('.nav-item').forEach(el => {
      el.classList.remove('active');
      el.setAttribute('aria-selected', 'false');
      el.setAttribute('tabindex', '-1');
    });
    const paneEl = document.getElementById('pane-userscripts');
    const btnEl = document.getElementById('btn-tab-userscripts');
    paneEl?.classList.add('active');
    if (btnEl) {
      btnEl.classList.add('active');
      btnEl.setAttribute('aria-selected', 'true');
      btnEl.setAttribute('tabindex', '0');
    }
    paneEl?.focus?.();
    refresh();
  }

  function clearPendingDelete(scriptId) {
    const timer = pendingDeletes.get(scriptId);
    if (timer) {
      clearTimeout(timer);
      pendingDeletes.delete(scriptId);
    }
  }

  function ensureDomStructure() {
    ensureStyles();
    const sidebar = document.querySelector('.sidebar');
    const modalBody = document.querySelector('.modal-body');
    if (!sidebar || !modalBody) return null;

    let navBtn = document.getElementById('btn-tab-userscripts');
    if (!navBtn) {
      navBtn = document.createElement('button');
      navBtn.type = 'button';
      navBtn.className = 'nav-item';
      navBtn.id = 'btn-tab-userscripts';
      navBtn.setAttribute('role', 'tab');
      navBtn.setAttribute('aria-selected', 'false');
      navBtn.setAttribute('aria-controls', 'pane-userscripts');
      navBtn.setAttribute('tabindex', '-1');
      navBtn.appendChild(createSvgIcon());
      const navLabel = document.createElement('span');
      navLabel.id = 'label-tab-userscripts';
      navLabel.textContent = msg(lastState, 'tab_label');
      navBtn.appendChild(navLabel);
      navBtn.addEventListener('click', activateTab);

      const aboutBtn = document.getElementById('btn-tab-about');
      if (aboutBtn && aboutBtn.parentNode === sidebar) {
        sidebar.insertBefore(navBtn, aboutBtn);
      } else {
        sidebar.appendChild(navBtn);
      }
    }

    let pane = document.getElementById('pane-userscripts');
    if (!pane) {
      pane = document.createElement('div');
      pane.className = 'tab-content';
      pane.id = 'pane-userscripts';
      pane.setAttribute('role', 'tabpanel');
      pane.setAttribute('aria-labelledby', 'title-pane-userscripts');
      pane.setAttribute('tabindex', '-1');

      const paneHeader = document.createElement('div');
      paneHeader.className = 'userscripts-pane-header';

      const title = document.createElement('div');
      title.className = 'tab-title';
      title.id = 'title-pane-userscripts';

      const disableAllBtn = document.createElement('button');
      disableAllBtn.type = 'button';
      disableAllBtn.className = 'btn-action btn-danger';
      disableAllBtn.id = 'btn-disable-all-scripts';
      disableAllBtn.style.display = 'none';
      disableAllBtn.addEventListener('click', () => {
        handleDisableAll(disableAllBtn);
      });

      paneHeader.appendChild(title);
      paneHeader.appendChild(disableAllBtn);

      const desc = document.createElement('div');
      desc.className = 'tab-desc';
      desc.id = 'desc-pane-userscripts';

      const listEl = document.createElement('div');
      listEl.className = 'settings-list';
      listEl.id = 'userscripts-settings-list';

      // 0. Guard / Safe Mode / Crash protection banner
      const guardBanner = document.createElement('div');
      guardBanner.className = 'userscripts-guard-banner';
      guardBanner.id = 'userscripts-guard-banner';
      const guardText = document.createElement('div');
      guardText.className = 'userscripts-guard-text';
      guardText.id = 'text-userscripts-guard';
      const guardActions = document.createElement('div');
      guardActions.className = 'userscripts-guard-actions';

      const btnGuardDisableAll = document.createElement('button');
      btnGuardDisableAll.type = 'button';
      btnGuardDisableAll.className = 'btn-action btn-danger';
      btnGuardDisableAll.id = 'btn-guard-disable-all';
      btnGuardDisableAll.addEventListener('click', () => {
        handleDisableAll(btnGuardDisableAll);
      });

      const btnGuardResume = document.createElement('button');
      btnGuardResume.type = 'button';
      btnGuardResume.className = 'btn-action btn-primary';
      btnGuardResume.id = 'btn-guard-resume';
      btnGuardResume.addEventListener('click', () => {
        applyConfigUpdate({resumeCrashGuard: true}, btnGuardResume);
      });

      guardActions.appendChild(btnGuardDisableAll);
      guardActions.appendChild(btnGuardResume);
      guardBanner.appendChild(guardText);
      guardBanner.appendChild(guardActions);
      listEl.appendChild(guardBanner);

      // 1. Built-in scripts card (top)
      const builtinCard = document.createElement('div');
      builtinCard.className = 'setting-item connected-folders-card';
      builtinCard.id = 'userscripts-builtin-card';

      const builtinHeader = document.createElement('div');
      builtinHeader.className = 'connected-folders-header';
      const builtinText = document.createElement('div');
      builtinText.className = 'setting-text';
      const builtinLbl = document.createElement('div');
      builtinLbl.className = 'setting-label';
      builtinLbl.id = 'label-userscripts-builtin';
      const builtinSub = document.createElement('div');
      builtinSub.className = 'setting-sublabel';
      builtinSub.id = 'desc-userscripts-builtin';
      builtinText.appendChild(builtinLbl);
      builtinText.appendChild(builtinSub);
      builtinHeader.appendChild(builtinText);

      const builtinList = document.createElement('div');
      builtinList.className = 'connected-folders-list userscripts-scroll-list';
      builtinList.id = 'userscripts-builtin-list';

      builtinCard.appendChild(builtinHeader);
      builtinCard.appendChild(builtinList);
      listEl.appendChild(builtinCard);

      // 2. Custom scripts section
      const customHeader = document.createElement('div');
      customHeader.className = 'settings-section-header';
      customHeader.id = 'userscripts-custom-header';
      listEl.appendChild(customHeader);

      // 3. Custom scripts master toggle
      const masterToggle = createToggleSettingItem({
        itemId: 'userscripts-enabled-item',
        labelId: 'label-userscripts-enabled',
        descId: 'desc-userscripts-enabled',
        warnId: 'userscripts-env-forced-warning',
        warnSpanId: 'text-userscripts-env-forced',
        switchId: 'toggle-userscripts-enabled',
        onToggle() {
          applyConfigUpdate({enabled: this.checked}, this);
        },
      });
      listEl.appendChild(masterToggle.item);

      // 4. Auto-reload toggle
      const autoToggle = createToggleSettingItem({
        itemId: 'userscripts-autoreload-item',
        labelId: 'label-userscripts-autoreload',
        descId: 'desc-userscripts-autoreload',
        switchId: 'toggle-userscripts-autoreload',
        onToggle() {
          applyConfigUpdate({autoReload: this.checked}, this);
        },
      });
      listEl.appendChild(autoToggle.item);

      // 5. Custom scripts folder & list card
      const card = document.createElement('div');
      card.className = 'setting-item connected-folders-card';
      card.id = 'userscripts-list-card';

      const cardHeader = document.createElement('div');
      cardHeader.className = 'connected-folders-header';

      const headerText = document.createElement('div');
      headerText.className = 'setting-text';
      const folderLbl = document.createElement('div');
      folderLbl.className = 'setting-label';
      folderLbl.id = 'label-userscripts-folder';
      const folderSub = document.createElement('div');
      folderSub.className = 'setting-sublabel';
      folderSub.id = 'desc-userscripts-folder';
      folderSub.style.wordBreak = 'break-all';
      headerText.appendChild(folderLbl);
      headerText.appendChild(folderSub);

      const btnGroup = document.createElement('div');
      btnGroup.className = 'userscript-header-actions';

      const btnOpen = document.createElement('button');
      btnOpen.type = 'button';
      btnOpen.className = 'btn-action btn-primary';
      btnOpen.id = 'btn-open-userscripts-folder';
      btnOpen.addEventListener('click', async () => {
        const api = window.settingsApi;
        if (!api || typeof api.openUserscriptsFolder !== 'function') return;
        btnOpen.disabled = true;
        try {
          const res = await api.openUserscriptsFolder();
          if (res && res.ok === false && res.error) {
            statusNotice = {text: msg(lastState, 'open_folder_failed').replace('$1', String(res.error)), isError: true};
            renderStatusNotice();
          } else {
            statusNotice = null;
            renderStatusNotice();
          }
        } catch (err) {
          statusNotice = {
            text: msg(lastState, 'open_folder_failed').replace('$1', err && err.message ? String(err.message) : String(err)),
            isError: true,
          };
          renderStatusNotice();
        } finally {
          btnOpen.disabled = false;
        }
      });

      const btnReload = document.createElement('button');
      btnReload.type = 'button';
      btnReload.className = 'btn-action btn-primary';
      btnReload.id = 'btn-reload-userscripts';
      btnReload.addEventListener('click', async () => {
        const api = window.settingsApi;
        if (!api || typeof api.reloadUserscripts !== 'function') return;
        btnReload.disabled = true;
        try {
          const res = await api.reloadUserscripts();
          if (res && typeof res === 'object') {
            if (res.ok === false && res.error) {
              statusNotice = {text: String(res.error), isError: true};
            } else {
              const count = Number.isFinite(Number(res.injectedViews)) ? String(res.injectedViews) : '0';
              statusNotice = {text: msg(res, 'reload_done').replace('$1', count), isError: false};
            }
            render(res);
          }
        } catch (err) {
          statusNotice = {text: err && err.message ? String(err.message) : String(err), isError: true};
          renderStatusNotice();
        } finally {
          btnReload.disabled = false;
        }
      });

      btnGroup.appendChild(btnOpen);
      btnGroup.appendChild(btnReload);
      cardHeader.appendChild(headerText);
      cardHeader.appendChild(btnGroup);

      const statusBox = document.createElement('div');
      statusBox.id = 'userscripts-status-notice';
      statusBox.style.display = 'none';

      const scriptsList = document.createElement('div');
      scriptsList.className = 'connected-folders-list userscripts-scroll-list';
      scriptsList.id = 'userscripts-list';

      card.appendChild(cardHeader);
      card.appendChild(statusBox);
      card.appendChild(scriptsList);
      listEl.appendChild(card);

      // 5. Developer tools section
      const devHeader = document.createElement('div');
      devHeader.className = 'settings-section-header';
      devHeader.id = 'userscripts-devtools-header';
      listEl.appendChild(devHeader);

      const devMenuToggle = createToggleSettingItem({
        itemId: 'userscripts-devtools-menu-item',
        labelId: 'label-devtools-menu',
        descId: 'desc-devtools-menu',
        warnId: 'devtools-env-forced-warning',
        warnSpanId: 'text-devtools-env-forced',
        switchId: 'toggle-devtools-menu',
        onToggle() {
          applyConfigUpdate({showDevToolsMenu: this.checked}, this);
        },
      });
      listEl.appendChild(devMenuToggle.item);

      const cdpToggle = createToggleSettingItem({
        itemId: 'userscripts-cdp-item',
        labelId: 'label-cdp-enabled',
        descId: 'desc-cdp-enabled',
        warnId: 'cdp-restart-warning',
        warnSpanId: 'text-cdp-restart-warning',
        switchId: 'toggle-cdp-enabled',
        onToggle() {
          applyConfigUpdate({cdpEnabled: this.checked}, this);
        },
      });

      const cdpCliWarn = document.createElement('div');
      cdpCliWarn.className = 'inline-warning';
      cdpCliWarn.id = 'cdp-cli-override-warning';
      cdpCliWarn.style.display = 'none';
      const cdpCliSpan = document.createElement('span');
      cdpCliSpan.id = 'text-cdp-cli-override';
      cdpCliWarn.appendChild(cdpCliSpan);
      cdpToggle.textBox.appendChild(cdpCliWarn);

      const cdpEnvWarn = document.createElement('div');
      cdpEnvWarn.className = 'inline-warning';
      cdpEnvWarn.id = 'cdp-env-forced-warning';
      cdpEnvWarn.style.display = 'none';
      const cdpEnvSpan = document.createElement('span');
      cdpEnvSpan.id = 'text-cdp-env-forced';
      cdpEnvWarn.appendChild(cdpEnvSpan);
      cdpToggle.textBox.appendChild(cdpEnvWarn);

      const cdpStatusLine = document.createElement('div');
      cdpStatusLine.className = 'setting-sublabel';
      cdpStatusLine.id = 'cdp-status-line';
      cdpToggle.textBox.appendChild(cdpStatusLine);

      const cdpEndpointRow = document.createElement('div');
      cdpEndpointRow.className = 'userscripts-cdp-endpoint-row';
      cdpEndpointRow.id = 'cdp-endpoint-row';
      cdpEndpointRow.style.display = 'none';

      const cdpEndpointEl = document.createElement('code');
      cdpEndpointEl.className = 'userscripts-cdp-endpoint';
      cdpEndpointEl.id = 'cdp-endpoint-value';

      const cdpCopyBtn = document.createElement('button');
      cdpCopyBtn.type = 'button';
      cdpCopyBtn.className = 'btn-action btn-primary';
      cdpCopyBtn.id = 'btn-copy-cdp-endpoint';
      cdpCopyBtn.addEventListener('click', async () => {
        const url = lastState && lastState.cdp && lastState.cdp.url;
        if (!url) return;
        const ok = await copyTextToClipboard(url);
        if (!ok) return;
        if (copyTimer) clearTimeout(copyTimer);
        cdpCopyBtn.textContent = msg(lastState, 'btn_copied');
        copyTimer = setTimeout(() => {
          copyTimer = null;
          if (cdpCopyBtn.isConnected) {
            cdpCopyBtn.textContent = msg(lastState, 'btn_copy');
          }
        }, 1800);
      });

      cdpEndpointRow.appendChild(cdpEndpointEl);
      cdpEndpointRow.appendChild(cdpCopyBtn);
      cdpToggle.textBox.appendChild(cdpEndpointRow);

      listEl.appendChild(cdpToggle.item);

      // Footer
      const footer = document.createElement('div');
      footer.className = 'modal-footer';
      footer.style.justifyContent = 'flex-end';
      const doneBtn = document.createElement('button');
      doneBtn.type = 'button';
      doneBtn.className = 'btn-done';
      doneBtn.id = 'btn-userscripts-done';
      doneBtn.addEventListener('click', () => {
        window.settingsApi?.closeWindow?.();
      });
      footer.appendChild(doneBtn);

      pane.appendChild(paneHeader);
      pane.appendChild(desc);
      pane.appendChild(listEl);
      pane.appendChild(footer);

      const aboutPane = document.getElementById('pane-about');
      if (aboutPane && aboutPane.parentNode === modalBody) {
        modalBody.insertBefore(pane, aboutPane);
      } else {
        modalBody.appendChild(pane);
      }
    }

    ensureViewerModal();
    return {navBtn, pane};
  }

  function ensureViewerModal() {
    let modal = document.getElementById('userscripts-viewer-modal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.className = 'userscripts-viewer-backdrop';
    modal.id = 'userscripts-viewer-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.addEventListener('click', ev => {
      if (ev.target === modal) closeCodeViewer();
    });

    const dialog = document.createElement('div');
    dialog.className = 'userscripts-viewer-dialog';

    const header = document.createElement('div');
    header.className = 'userscripts-viewer-header';

    const heading = document.createElement('div');
    heading.className = 'userscripts-viewer-heading';

    const titleRow = document.createElement('div');
    titleRow.className = 'userscripts-viewer-title-row';

    const titleEl = document.createElement('span');
    titleEl.className = 'userscripts-viewer-title';
    titleEl.id = 'userscripts-viewer-title';

    const builtinBadge = document.createElement('span');
    builtinBadge.className = 'userscript-badge userscript-badge-builtin';
    builtinBadge.id = 'userscripts-viewer-builtin-badge';
    builtinBadge.style.display = 'none';

    titleRow.appendChild(titleEl);
    titleRow.appendChild(builtinBadge);

    const metaEl = document.createElement('div');
    metaEl.className = 'userscripts-viewer-meta';
    metaEl.id = 'userscripts-viewer-meta';

    heading.appendChild(titleRow);
    heading.appendChild(metaEl);

    const actions = document.createElement('div');
    actions.className = 'userscripts-viewer-actions';

    const wrapBtn = document.createElement('button');
    wrapBtn.type = 'button';
    wrapBtn.className = 'btn-action btn-primary';
    wrapBtn.id = 'btn-viewer-wrap';
    wrapBtn.addEventListener('click', () => {
      viewerWordWrap = !viewerWordWrap;
      saveViewerWordWrap(viewerWordWrap);
      applyViewerWrapState();
    });

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn-action btn-primary';
    copyBtn.id = 'btn-viewer-copy';
    copyBtn.addEventListener('click', async () => {
      if (!activeViewer) return;
      const ok = await copyTextToClipboard(activeViewer.content);
      if (!ok) return;
      if (viewerCopyTimer) clearTimeout(viewerCopyTimer);
      copyBtn.textContent = msg(lastState, 'btn_copied');
      viewerCopyTimer = setTimeout(() => {
        viewerCopyTimer = null;
        if (copyBtn.isConnected) {
          copyBtn.textContent = msg(lastState, 'btn_copy_code');
        }
      }, 1800);
    });

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'btn-action btn-primary';
    openBtn.id = 'btn-viewer-open';
    openBtn.addEventListener('click', async () => {
      if (!activeViewer || !activeViewer.script || activeViewer.script.builtin) return;
      const api = window.settingsApi;
      if (!api || typeof api.openUserscriptFile !== 'function') return;
      const scriptId = activeViewer.script.id || activeViewer.script.filename;
      openBtn.disabled = true;
      try {
        const res = await api.openUserscriptFile(scriptId);
        if (res && res.ok === false && res.error) {
          statusNotice = {text: msg(lastState, 'open_file_failed').replace('$1', String(res.error)), isError: true};
          renderStatusNotice();
        }
      } catch (err) {
        statusNotice = {
          text: msg(lastState, 'open_file_failed').replace('$1', err && err.message ? String(err.message) : String(err)),
          isError: true,
        };
        renderStatusNotice();
      } finally {
        openBtn.disabled = false;
      }
    });

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn-action btn-primary';
    closeBtn.id = 'btn-viewer-close';
    closeBtn.addEventListener('click', closeCodeViewer);

    actions.appendChild(wrapBtn);
    actions.appendChild(copyBtn);
    actions.appendChild(openBtn);
    actions.appendChild(closeBtn);

    header.appendChild(heading);
    header.appendChild(actions);

    const body = document.createElement('div');
    body.className = 'userscripts-viewer-body';
    body.id = 'userscripts-viewer-body';

    const table = document.createElement('div');
    table.className = 'userscripts-viewer-table';
    table.id = 'userscripts-viewer-table';

    body.appendChild(table);

    dialog.appendChild(header);
    dialog.appendChild(body);
    modal.appendChild(dialog);
    document.body.appendChild(modal);

    document.addEventListener('keydown', ev => {
      if (ev.key === 'Escape' && activeViewer) {
        ev.preventDefault();
        ev.stopPropagation();
        closeCodeViewer();
      }
    }, true);

    return modal;
  }

  function applyViewerWrapState() {
    const body = document.getElementById('userscripts-viewer-body');
    const wrapBtn = document.getElementById('btn-viewer-wrap');
    if (body) {
      body.classList.toggle('is-wrapped', viewerWordWrap);
    }
    if (wrapBtn) {
      wrapBtn.textContent = msg(lastState, viewerWordWrap ? 'btn_wrap_on' : 'btn_wrap_off');
      wrapBtn.setAttribute('aria-pressed', viewerWordWrap ? 'true' : 'false');
      wrapBtn.classList.toggle('userscripts-wrap-active', viewerWordWrap);
    }
  }

  function syncCodeViewerHeader() {
    if (!activeViewer) return;
    const {script, content, size} = activeViewer;
    const titleEl = document.getElementById('userscripts-viewer-title');
    const badgeEl = document.getElementById('userscripts-viewer-builtin-badge');
    const metaEl = document.getElementById('userscripts-viewer-meta');
    const copyBtn = document.getElementById('btn-viewer-copy');
    const openBtn = document.getElementById('btn-viewer-open');
    const closeBtn = document.getElementById('btn-viewer-close');

    if (titleEl) titleEl.textContent = script.name || script.filename;
    if (badgeEl) {
      if (script.builtin) {
        badgeEl.textContent = msg(lastState, 'builtin_badge');
        badgeEl.style.display = 'inline-flex';
      } else {
        badgeEl.style.display = 'none';
      }
    }

    const lineCount = content === '' ? 0 : content.split(/\r?\n/).length;
    const linesLabel = msg(lastState, 'viewer_lines').replace('$1', String(lineCount));
    const sizeLabel = formatSize(size);
    const metaParts = [script.filename, linesLabel];
    if (sizeLabel) metaParts.push(sizeLabel);
    if (metaEl) metaEl.textContent = metaParts.join(' · ');

    if (copyBtn && !viewerCopyTimer) copyBtn.textContent = msg(lastState, 'btn_copy_code');
    if (openBtn) {
      openBtn.textContent = msg(lastState, 'btn_open_file');
      openBtn.style.display = script.builtin ? 'none' : '';
    }
    if (closeBtn) closeBtn.textContent = msg(lastState, 'btn_close');
    applyViewerWrapState();
  }

  function renderCodeViewerContent() {
    const modal = ensureViewerModal();
    if (!activeViewer) {
      modal.style.display = 'none';
      return;
    }
    syncCodeViewerHeader();
    const {content} = activeViewer;
    const table = document.getElementById('userscripts-viewer-table');
    const body = document.getElementById('userscripts-viewer-body');
    const lines = content === '' ? [''] : content.split(/\r?\n/);

    if (body) {
      const gutterWidth = Math.max(48, String(lines.length).length * 9 + 24);
      body.style.setProperty('--viewer-gutter-w', `${gutterWidth}px`);
    }

    if (table) {
      while (table.firstChild) table.removeChild(table.firstChild);
      const frag = document.createDocumentFragment();
      for (let i = 0; i < lines.length; i++) {
        const lineRow = document.createElement('div');
        lineRow.className = 'userscripts-viewer-line';
        const ln = document.createElement('div');
        ln.className = 'userscripts-viewer-ln';
        ln.setAttribute('aria-hidden', 'true');
        ln.textContent = String(i + 1);
        const text = document.createElement('div');
        text.className = 'userscripts-viewer-text';
        text.textContent = lines[i];
        lineRow.appendChild(ln);
        lineRow.appendChild(text);
        frag.appendChild(lineRow);
      }
      table.appendChild(frag);
    }

    modal.style.display = 'flex';
    if (body) {
      body.scrollTop = 0;
      body.scrollLeft = 0;
    }
  }

  function openCodeViewer(script, res) {
    if (viewerCopyTimer) {
      clearTimeout(viewerCopyTimer);
      viewerCopyTimer = null;
    }
    activeViewer = {
      script,
      content: String((res && res.content) || ''),
      size: res && res.size !== undefined ? res.size : script.size,
    };
    renderCodeViewerContent();
  }

  function closeCodeViewer() {
    if (viewerCopyTimer) {
      clearTimeout(viewerCopyTimer);
      viewerCopyTimer = null;
    }
    activeViewer = null;
    const modal = document.getElementById('userscripts-viewer-modal');
    if (modal) modal.style.display = 'none';
  }

  async function handleDisableAll(button) {
    const api = window.settingsApi;
    if (!api || typeof api.setUserscriptsConfig !== 'function') return;
    if (button) button.disabled = true;
    try {
      const next = await api.setUserscriptsConfig({disableAll: true, reloadPages: false});
      if (next && typeof next === 'object') {
        if (next.ok === false && next.error) {
          statusNotice = {text: String(next.error), isError: true};
        } else {
          statusNotice = {text: msg(next, 'disable_all_done'), isError: false};
        }
        render(next);
      }
    } catch (err) {
      statusNotice = {text: err && err.message ? String(err.message) : String(err), isError: true};
      render(lastState);
    } finally {
      if (button && button.isConnected) button.disabled = false;
    }
  }

  function renderStatusNotice() {
    const box = document.getElementById('userscripts-status-notice');
    if (!box) return;
    while (box.firstChild) box.removeChild(box.firstChild);
    if (!statusNotice || !statusNotice.text) {
      box.className = '';
      box.style.display = 'none';
      return;
    }
    if (statusNotice.isError) {
      box.className = 'inline-warning';
      box.style.display = 'flex';
      const span = document.createElement('span');
      span.textContent = statusNotice.text;
      box.appendChild(span);
    } else {
      box.className = 'setting-sublabel';
      box.style.display = 'block';
      box.textContent = statusNotice.text;
    }
  }

  function statusBadgeMeta(state, runtimeStatus) {
    switch (runtimeStatus) {
      case 'active':
        return {cls: 'userscript-badge userscript-badge-active', label: msg(state, 'status_active')};
      case 'paused':
        return {cls: 'userscript-badge userscript-badge-paused', label: msg(state, 'status_paused')};
      case 'error':
        return {cls: 'userscript-badge userscript-badge-error', label: msg(state, 'status_error')};
      case 'disabled':
        return {cls: 'userscript-badge userscript-badge-disabled', label: msg(state, 'status_disabled')};
      default:
        return {cls: 'userscript-badge userscript-badge-idle', label: msg(state, 'status_idle')};
    }
  }

  function renderScriptList(container, scripts, state, emptyKey, isBuiltinList) {
    if (!container) return;
    while (container.firstChild) container.removeChild(container.firstChild);

    if (scripts.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'connected-folders-empty';
      empty.textContent = msg(state, emptyKey);
      container.appendChild(empty);
      return;
    }

    const masterEnabled = state.enabled === true;

    for (const script of scripts) {
      const scriptId = script.id || script.filename;
      const entry = document.createElement('div');
      entry.className = 'userscript-entry';

      const row = document.createElement('div');
      row.className = 'connected-folder-row userscript-row';
      row.style.opacity = isBuiltinList || masterEnabled ? '1' : '0.55';

      const info = document.createElement('div');
      info.className = 'connected-folder-info';

      const titleLine = document.createElement('div');
      titleLine.className = 'userscript-title-line';

      const nameEl = document.createElement('span');
      nameEl.className = 'connected-folder-name';
      nameEl.textContent = script.name || script.filename;
      titleLine.appendChild(nameEl);

      if (script.builtin) {
        const builtinBadge = document.createElement('span');
        builtinBadge.className = 'userscript-badge userscript-badge-builtin';
        builtinBadge.textContent = msg(state, 'builtin_badge');
        titleLine.appendChild(builtinBadge);
      }

      const badgeMeta = statusBadgeMeta(state, script.runtimeStatus);
      const statusBadge = document.createElement('span');
      statusBadge.className = badgeMeta.cls;
      statusBadge.textContent = badgeMeta.label;
      titleLine.appendChild(statusBadge);

      if (script.target === 'main' || script.target === 'minichat') {
        const targetBadge = document.createElement('span');
        targetBadge.className = 'userscript-badge userscript-badge-target';
        targetBadge.textContent = script.target === 'main' ? msg(state, 'target_main') : msg(state, 'target_minichat');
        titleLine.appendChild(targetBadge);
      }

      info.appendChild(titleLine);

      const sizeText = formatSize(script.size);
      const fileInfo = sizeText ? `${script.filename} (${sizeText})` : script.filename;
      const fileEl = document.createElement('div');
      fileEl.className = 'userscript-file-meta';
      fileEl.textContent = fileInfo;
      info.appendChild(fileEl);

      if (script.description) {
        const descEl = document.createElement('div');
        descEl.className = 'userscript-desc';
        descEl.textContent = script.description;
        info.appendChild(descEl);
      }

      if (script.lastError) {
        const errBox = document.createElement('div');
        errBox.className = 'inline-warning';
        const errSpan = document.createElement('span');
        errSpan.textContent = `${msg(state, 'error_prefix')}${script.lastError}`;
        errBox.appendChild(errSpan);
        info.appendChild(errBox);
      }

      const actions = document.createElement('div');
      actions.className = 'userscript-row-actions';

      const btnView = document.createElement('button');
      btnView.type = 'button';
      btnView.className = 'btn-action btn-primary';
      btnView.textContent = msg(state, 'btn_view');
      btnView.addEventListener('click', async () => {
        const api = window.settingsApi;
        if (!api || typeof api.readUserscript !== 'function') return;
        btnView.disabled = true;
        try {
          const res = await api.readUserscript(scriptId);
          if (res && res.ok) {
            statusNotice = null;
            renderStatusNotice();
            openCodeViewer(script, res);
          } else {
            const errMsg = (res && res.error) || 'unknown';
            statusNotice = {text: msg(lastState, 'read_failed').replace('$1', String(errMsg)), isError: true};
            renderStatusNotice();
          }
        } catch (err) {
          statusNotice = {
            text: msg(lastState, 'read_failed').replace('$1', err && err.message ? String(err.message) : String(err)),
            isError: true,
          };
          renderStatusNotice();
        } finally {
          btnView.disabled = false;
        }
      });
      actions.appendChild(btnView);

      if (!script.builtin) {
        const btnOpenFile = document.createElement('button');
        btnOpenFile.type = 'button';
        btnOpenFile.className = 'btn-action btn-primary';
        btnOpenFile.textContent = msg(state, 'btn_open_file');
        btnOpenFile.addEventListener('click', async () => {
          const api = window.settingsApi;
          if (!api || typeof api.openUserscriptFile !== 'function') return;
          btnOpenFile.disabled = true;
          try {
            const res = await api.openUserscriptFile(scriptId);
            if (res && res.ok === false && res.error) {
              statusNotice = {text: msg(lastState, 'open_file_failed').replace('$1', String(res.error)), isError: true};
              renderStatusNotice();
            }
          } catch (err) {
            statusNotice = {
              text: msg(lastState, 'open_file_failed').replace('$1', err && err.message ? String(err.message) : String(err)),
              isError: true,
            };
            renderStatusNotice();
          } finally {
            btnOpenFile.disabled = false;
          }
        });

        const btnDelete = document.createElement('button');
        btnDelete.type = 'button';
        btnDelete.className = 'btn-action btn-danger';
        btnDelete.textContent = pendingDeletes.has(scriptId) ? msg(state, 'btn_confirm_delete') : msg(state, 'btn_delete');
        btnDelete.addEventListener('click', async () => {
          if (!pendingDeletes.has(scriptId)) {
            const timer = setTimeout(() => {
              pendingDeletes.delete(scriptId);
              if (btnDelete.isConnected) {
                btnDelete.textContent = msg(lastState, 'btn_delete');
              }
            }, 3000);
            pendingDeletes.set(scriptId, timer);
            btnDelete.textContent = msg(lastState, 'btn_confirm_delete');
            return;
          }
          clearPendingDelete(scriptId);
          const api = window.settingsApi;
          if (!api || typeof api.deleteUserscript !== 'function') return;
          btnDelete.disabled = true;
          try {
            const next = await api.deleteUserscript(scriptId);
            if (next && typeof next === 'object') {
              if (activeViewer && activeViewer.script && (activeViewer.script.id || activeViewer.script.filename) === scriptId) {
                closeCodeViewer();
              }
              if (next.ok === false && next.error) {
                statusNotice = {text: msg(lastState, 'delete_failed').replace('$1', String(next.error)), isError: true};
              } else {
                statusNotice = null;
              }
              render(next);
            }
          } catch (err) {
            statusNotice = {
              text: msg(lastState, 'delete_failed').replace('$1', err && err.message ? String(err.message) : String(err)),
              isError: true,
            };
            renderStatusNotice();
          } finally {
            btnDelete.disabled = false;
          }
        });

        actions.appendChild(btnOpenFile);
        actions.appendChild(btnDelete);
      }

      const sw = createSwitch(null, script.enabled === true, isBuiltinList ? false : !masterEnabled, function () {
        applyConfigUpdate({
          toggleScript: {
            id: scriptId,
            filename: script.filename,
            enabled: this.checked,
          },
        }, this);
      });
      actions.appendChild(sw.label);

      row.appendChild(info);
      row.appendChild(actions);
      entry.appendChild(row);

      container.appendChild(entry);
    }
  }

  function render(state) {
    if (!state || typeof state !== 'object') return;
    lastState = state;
    if (!ensureDomStructure()) return;

    const tabLabel = document.getElementById('label-tab-userscripts');
    if (tabLabel) tabLabel.textContent = msg(state, 'tab_label');

    const titlePane = document.getElementById('title-pane-userscripts');
    if (titlePane) titlePane.textContent = msg(state, 'tab_title');

    const disableAllBtn = document.getElementById('btn-disable-all-scripts');
    if (disableAllBtn) {
      disableAllBtn.textContent = msg(state, 'btn_disable_all');
      disableAllBtn.style.display = state.hasAnyEnabledScripts ? '' : 'none';
    }

    const descPane = document.getElementById('desc-pane-userscripts');
    if (descPane) descPane.textContent = msg(state, 'tab_desc');

    const guardBanner = document.getElementById('userscripts-guard-banner');
    const guardText = document.getElementById('text-userscripts-guard');
    const guardDisableAll = document.getElementById('btn-guard-disable-all');
    const guardResume = document.getElementById('btn-guard-resume');
    const safeMode = state.safeMode || {};
    const crashGuard = state.crashGuard || {};
    if (guardBanner && guardText) {
      if (safeMode.active) {
        if (safeMode.source === 'session') {
          const banners = {
            zh_CN: '安全模式仅在本次会话生效，所有脚本已暂停。可在聊天页右键菜单中退出安全模式。',
            zh_TW: '安全模式僅在本次工作階段生效，所有腳本已暫停。可在聊天頁右鍵選單中退出安全模式。',
            en: 'Safe mode has paused all scripts for this session only. Right-click the chat page to exit safe mode.',
          };
          guardText.textContent = banners[state.locale] || banners.en;
        } else if (safeMode.source === 'env') {
          guardText.textContent = msg(state, 'safe_mode_banner_env');
        } else {
          guardText.textContent = msg(state, 'safe_mode_banner_cli').replace('$1', safeMode.flag || '--safe-mode');
        }
        if (guardDisableAll) {
          guardDisableAll.textContent = msg(state, 'btn_disable_all');
          guardDisableAll.style.display = state.hasAnyEnabledScripts ? '' : 'none';
        }
        if (guardResume) guardResume.style.display = 'none';
        guardBanner.style.display = 'flex';
      } else if (crashGuard.paused) {
        guardText.textContent = msg(state, 'crash_guard_banner').replace('$1', crashGuard.reason || 'crashed');
        if (guardDisableAll) {
          guardDisableAll.textContent = msg(state, 'btn_disable_all');
          guardDisableAll.style.display = state.hasAnyEnabledScripts ? '' : 'none';
        }
        if (guardResume) {
          guardResume.textContent = msg(state, 'btn_resume_scripts');
          guardResume.style.display = '';
        }
        guardBanner.style.display = 'flex';
      } else {
        guardBanner.style.display = 'none';
      }
    }

    const customHeader = document.getElementById('userscripts-custom-header');
    if (customHeader) customHeader.textContent = msg(state, 'section_title');

    const masterLabel = document.getElementById('label-userscripts-enabled');
    if (masterLabel) masterLabel.textContent = msg(state, 'master_label');

    const masterDesc = document.getElementById('desc-userscripts-enabled');
    if (masterDesc) masterDesc.textContent = msg(state, 'master_desc');

    const envWarn = document.getElementById('userscripts-env-forced-warning');
    const envWarnText = document.getElementById('text-userscripts-env-forced');
    if (envWarn && envWarnText) {
      if (state.envForced) {
        envWarnText.textContent = msg(state, 'master_env_forced');
        envWarn.style.display = 'flex';
      } else {
        envWarn.style.display = 'none';
      }
    }

    const masterEnabled = state.enabled === true;
    const masterChk = document.getElementById('toggle-userscripts-enabled');
    if (masterChk) {
      masterChk.checked = masterEnabled;
      masterChk.disabled = state.envForced === true;
    }

    const autoItem = document.getElementById('userscripts-autoreload-item');
    if (autoItem) autoItem.style.opacity = masterEnabled ? '1' : '0.55';
    const autoLabel = document.getElementById('label-userscripts-autoreload');
    if (autoLabel) autoLabel.textContent = msg(state, 'auto_reload_label');
    const autoDesc = document.getElementById('desc-userscripts-autoreload');
    if (autoDesc) autoDesc.textContent = msg(state, 'auto_reload_desc');
    const autoChk = document.getElementById('toggle-userscripts-autoreload');
    if (autoChk) {
      autoChk.checked = state.autoReload !== false;
      autoChk.disabled = !masterEnabled;
    }

    const builtinLbl = document.getElementById('label-userscripts-builtin');
    if (builtinLbl) builtinLbl.textContent = msg(state, 'builtin_title');
    const builtinDesc = document.getElementById('desc-userscripts-builtin');
    if (builtinDesc) builtinDesc.textContent = msg(state, 'builtin_desc');

    const folderLabel = document.getElementById('label-userscripts-folder');
    if (folderLabel) folderLabel.textContent = msg(state, 'list_title');

    const folderDesc = document.getElementById('desc-userscripts-folder');
    if (folderDesc) {
      const fullDir = typeof state.dir === 'string' ? state.dir : '';
      folderDesc.textContent = formatDisplayDir(fullDir);
      folderDesc.title = fullDir;
    }

    const btnOpen = document.getElementById('btn-open-userscripts-folder');
    if (btnOpen) btnOpen.textContent = msg(state, 'btn_open_folder');

    const btnReload = document.getElementById('btn-reload-userscripts');
    if (btnReload) btnReload.textContent = msg(state, 'btn_reload');

    renderStatusNotice();

    const allScripts = Array.isArray(state.scripts) ? state.scripts : [];
    const presentIds = new Set(allScripts.map(s => s.id || s.filename));
    if (activeViewer && activeViewer.script && !presentIds.has(activeViewer.script.id || activeViewer.script.filename)) {
      closeCodeViewer();
    } else if (activeViewer) {
      syncCodeViewerHeader();
    }

    const builtinScripts = allScripts.filter(s => s.builtin === true);
    const customScripts = allScripts.filter(s => s.builtin !== true);
    renderScriptList(document.getElementById('userscripts-builtin-list'), builtinScripts, state, 'builtin_empty', true);
    renderScriptList(document.getElementById('userscripts-list'), customScripts, state, 'empty_list', false);

    // Developer tools section
    const devHeader = document.getElementById('userscripts-devtools-header');
    if (devHeader) devHeader.textContent = msg(state, 'devtools_section_title');

    const devMenuLbl = document.getElementById('label-devtools-menu');
    if (devMenuLbl) devMenuLbl.textContent = msg(state, 'devtools_menu_label');
    const devMenuDesc = document.getElementById('desc-devtools-menu');
    if (devMenuDesc) devMenuDesc.textContent = msg(state, 'devtools_menu_desc');
    const devMenuWarn = document.getElementById('devtools-env-forced-warning');
    const devMenuWarnText = document.getElementById('text-devtools-env-forced');
    if (devMenuWarn && devMenuWarnText) {
      if (state.devToolsEnvForced) {
        devMenuWarnText.textContent = msg(state, 'devtools_env_forced');
        devMenuWarn.style.display = 'flex';
      } else {
        devMenuWarn.style.display = 'none';
      }
    }
    const devMenuChk = document.getElementById('toggle-devtools-menu');
    if (devMenuChk) {
      devMenuChk.checked = state.showDevToolsMenu === true;
      devMenuChk.disabled = state.devToolsEnvForced === true;
    }

    const cdp = state.cdp || {};
    const cdpLbl = document.getElementById('label-cdp-enabled');
    if (cdpLbl) cdpLbl.textContent = msg(state, 'cdp_label');
    const cdpDesc = document.getElementById('desc-cdp-enabled');
    if (cdpDesc) cdpDesc.textContent = msg(state, 'cdp_desc');

    const cdpRestartWarn = document.getElementById('cdp-restart-warning');
    const cdpRestartText = document.getElementById('text-cdp-restart-warning');
    if (cdpRestartWarn && cdpRestartText) {
      if (cdp.restartRequired) {
        const key = cdp.enabled ? 'cdp_restart_to_enable' : 'cdp_restart_to_disable';
        cdpRestartText.textContent = msg(state, key) || msg(state, 'cdp_restart_required');
        cdpRestartWarn.style.display = 'flex';
      } else {
        cdpRestartWarn.style.display = 'none';
      }
    }

    const cdpCliWarn = document.getElementById('cdp-cli-override-warning');
    const cdpCliText = document.getElementById('text-cdp-cli-override');
    if (cdpCliWarn && cdpCliText) {
      if (cdp.source === 'cli') {
        cdpCliText.textContent = msg(state, 'cdp_cli_override');
        cdpCliWarn.style.display = 'flex';
      } else {
        cdpCliWarn.style.display = 'none';
      }
    }

    const cdpEnvWarn = document.getElementById('cdp-env-forced-warning');
    const cdpEnvText = document.getElementById('text-cdp-env-forced');
    if (cdpEnvWarn && cdpEnvText) {
      if (cdp.envForced) {
        cdpEnvText.textContent = msg(state, 'cdp_env_forced');
        cdpEnvWarn.style.display = 'flex';
      } else {
        cdpEnvWarn.style.display = 'none';
      }
    }

    const cdpChk = document.getElementById('toggle-cdp-enabled');
    if (cdpChk) {
      cdpChk.checked = cdp.enabled === true;
      cdpChk.disabled = cdp.envForced === true;
    }

    const cdpStatusLine = document.getElementById('cdp-status-line');
    const cdpEndpointRow = document.getElementById('cdp-endpoint-row');
    const cdpEndpointVal = document.getElementById('cdp-endpoint-value');
    const cdpCopyBtn = document.getElementById('btn-copy-cdp-endpoint');

    if (cdp.active && cdp.url) {
      if (cdpStatusLine) {
        cdpStatusLine.style.display = 'block';
        cdpStatusLine.textContent = msg(state, 'cdp_active_endpoint').replace('$1', cdp.url);
      }
      if (cdpEndpointRow && cdpEndpointVal) {
        cdpEndpointRow.style.display = 'flex';
        cdpEndpointVal.textContent = cdp.url;
        cdpEndpointVal.title = cdp.wsUrl || cdp.url;
      }
      if (cdpCopyBtn && !copyTimer) {
        cdpCopyBtn.textContent = msg(state, 'btn_copy');
      }
    } else if (cdp.active) {
      if (cdpStatusLine) {
        cdpStatusLine.style.display = 'block';
        cdpStatusLine.textContent = msg(state, 'cdp_active_pending');
      }
      if (cdpEndpointRow) cdpEndpointRow.style.display = 'none';
    } else {
      if (cdpStatusLine) {
        cdpStatusLine.style.display = 'block';
        cdpStatusLine.textContent = msg(state, 'cdp_inactive');
      }
      if (cdpEndpointRow) cdpEndpointRow.style.display = 'none';
    }

    const btnDone = document.getElementById('btn-userscripts-done');
    if (btnDone) {
      const existingDone = document.querySelector('#pane-general .btn-done');
      btnDone.textContent = (existingDone && existingDone.textContent) || msg(state, 'btn_done');
    }
  }

  async function refresh() {
    const api = window.settingsApi;
    if (!api || typeof api.getUserscripts !== 'function') return;
    const seq = ++refreshSeq;
    try {
      const state = await api.getUserscripts();
      if (seq !== refreshSeq) return;
      if (state && typeof state === 'object') {
        render(state);
      }
    } catch {}
  }

  function init() {
    ensureDomStructure();
    if (window.settingsApi && typeof window.settingsApi.onOpened === 'function') {
      window.settingsApi.onOpened(() => {
        statusNotice = null;
        closeCodeViewer();
        refresh();
      });
    }
    refresh();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
