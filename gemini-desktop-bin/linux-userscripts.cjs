// SPDX-License-Identifier: MIT
'use strict';

const defaultFs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_SCRIPT_BYTES = 2 * 1024 * 1024;
const METADATA_SCAN_LINES = 40;
const VALID_TARGETS = new Set(['all', 'main', 'minichat']);

const MESSAGES = {
  en: {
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
  },
  zh_CN: {
    tab_label: '脚本',
    tab_title: '脚本',
    tab_desc: '管理注入到 Gemini 页面的内置与自定义脚本，以及开发者调试选项。',
    section_title: '自定义脚本',
    master_label: '启用自定义用户脚本',
    master_desc: '将自定义目录中已启用的脚本注入 Gemini 页面（不影响内置脚本）。自定义脚本请仅启用您信任的代码。',
    master_env_forced: '已通过环境变量 GEMINI_ENABLE_USERSCRIPTS 强制启用。',
    auto_reload_label: '监听文件改动自动热重载',
    auto_reload_desc: '当自定义脚本目录中的 .js 文件发生变化时，自动重新加载匹配页面中的脚本。',
    builtin_title: '内置脚本',
    builtin_desc: '随应用附带的内置脚本，默认关闭，可按需手动开启。',
    builtin_badge: '内置',
    builtin_empty: '暂无内置脚本。',
    list_title: '自定义脚本目录',
    btn_open_folder: '打开目录',
    btn_reload: '重载脚本',
    btn_view: '查看',
    btn_hide: '收起',
    btn_close: '关闭',
    btn_open_file: '打开',
    btn_delete: '删除',
    btn_confirm_delete: '确认删除？',
    btn_copy: '复制',
    btn_copy_code: '复制代码',
    btn_copied: '已复制',
    btn_wrap_on: '自动折行：开',
    btn_wrap_off: '自动折行：关',
    btn_disable_all: '禁用全部脚本',
    btn_resume_scripts: '恢复运行',
    btn_done: '完成',
    viewer_lines: '$1 行',
    safe_mode_banner_cli: '当前处于安全模式（$1），本次会话已暂停加载所有内置与自定义脚本。',
    safe_mode_banner_env: '当前处于安全模式（环境变量 GEMINI_DISABLE_USERSCRIPTS），本次会话已暂停加载所有内置与自定义脚本。',
    crash_guard_banner: '检测到 Gemini 页面在脚本运行期间发生崩溃（$1），为防止循环崩溃已自动暂停本次会话中的所有脚本。',
    disable_all_done: '已禁用全部脚本。',
    empty_list: '未找到自定义 .js 脚本。将 .js 文件放入该目录后点击“重载脚本”。',
    target_main: '主窗口',
    target_minichat: '迷你聊天',
    status_active: '已生效',
    status_paused: '已暂停',
    status_error: '报错',
    status_idle: '待命中',
    status_disabled: '已禁用',
    devtools_section_title: '开发者工具',
    devtools_menu_label: '显示开发者工具菜单',
    devtools_menu_desc: '在系统托盘和所有页面右键菜单（含迷你窗口）中显示“检查元素”与“打开开发者工具”。',
    devtools_env_forced: '已通过环境变量 GEMINI_SHOW_DEVTOOLS 强制启用。',
    cdp_label: '启用本地 CDP 调试（随机端口）',
    cdp_desc: '仅在 127.0.0.1 上随机绑定 Chrome DevTools Protocol 端口，供 AI 连接调试页面与开发脚本。开启或关闭均需重启 Gemini 后生效。',
    cdp_env_forced: '已通过环境变量 GEMINI_ENABLE_CDP 强制启用。',
    cdp_restart_required: '重启 Gemini 后生效。',
    cdp_restart_to_enable: '已保存，重启 Gemini 后将启动本地 CDP 调试服务。',
    cdp_restart_to_disable: '当前会话中的 CDP 仍在运行，重启 Gemini 后将关闭。',
    cdp_cli_override: '当前 CDP 由启动命令行参数（--remote-debugging-port）开启，此开关不会关闭或更改当前调试端口。',
    cdp_active_endpoint: '当前监听地址：$1',
    cdp_active_pending: 'CDP 已启用，正在等待端口分配…',
    cdp_inactive: 'CDP 当前未开启。',
    error_prefix: '错误：',
    reload_done: '已重载（$1 个视图）。',
    open_folder_failed: '打开目录失败：$1',
    open_file_failed: '打开文件失败：$1',
    read_failed: '读取脚本失败：$1',
    delete_failed: '删除脚本失败：$1',
  },
  zh_TW: {
    tab_label: '腳本',
    tab_title: '腳本',
    tab_desc: '管理注入至 Gemini 頁面的內建與自訂腳本，以及開發人員除錯選項。',
    section_title: '自訂腳本',
    master_label: '啟用自訂使用者腳本',
    master_desc: '將自訂目錄中已啟用的腳本注入 Gemini 頁面（不影響內建腳本）。自訂腳本請僅啟用您信任的程式碼。',
    master_env_forced: '已透過環境變數 GEMINI_ENABLE_USERSCRIPTS 強制啟用。',
    auto_reload_label: '監聽檔案變更自動熱重載',
    auto_reload_desc: '當自訂腳本目錄中的 .js 檔案發生變化時，自動重新載入對應頁面中的腳本。',
    builtin_title: '內建腳本',
    builtin_desc: '隨應用程式附帶的內建腳本，預設關閉，可依需求手動開啟。',
    builtin_badge: '內建',
    builtin_empty: '尚無內建腳本。',
    list_title: '自訂腳本目錄',
    btn_open_folder: '開啟目錄',
    btn_reload: '重新載入',
    btn_view: '檢視',
    btn_hide: '收起',
    btn_close: '關閉',
    btn_open_file: '開啟',
    btn_delete: '刪除',
    btn_confirm_delete: '確定刪除？',
    btn_copy: '複製',
    btn_copy_code: '複製程式碼',
    btn_copied: '已複製',
    btn_wrap_on: '自動換行：開',
    btn_wrap_off: '自動換行：關',
    btn_disable_all: '停用全部腳本',
    btn_resume_scripts: '恢復執行',
    btn_done: '完成',
    viewer_lines: '$1 行',
    safe_mode_banner_cli: '目前處於安全模式（$1），本次工作階段已暫停載入所有內建與自訂腳本。',
    safe_mode_banner_env: '目前處於安全模式（環境變數 GEMINI_DISABLE_USERSCRIPTS），本次工作階段已暫停載入所有內建與自訂腳本。',
    crash_guard_banner: '偵測到 Gemini 頁面在腳本執行期間發生當機（$1），為防止循環當機已自動暫停本次工作階段中的所有腳本。',
    disable_all_done: '已停用全部腳本。',
    empty_list: '找不到自訂 .js 腳本。將 .js 檔案放入該目錄後點擊「重新載入」。',
    target_main: '主視窗',
    target_minichat: '迷你聊天',
    status_active: '已生效',
    status_paused: '已暫停',
    status_error: '錯誤',
    status_idle: '待命中',
    status_disabled: '已停用',
    devtools_section_title: '開發人員工具',
    devtools_menu_label: '顯示開發人員工具選單',
    devtools_menu_desc: '在系統匣與所有頁面右鍵選單（含迷你視窗）中顯示「檢查元素」與「開啟開發人員工具」。',
    devtools_env_forced: '已透過環境變數 GEMINI_SHOW_DEVTOOLS 強制啟用。',
    cdp_label: '啟用本機 CDP 除錯（隨機連接埠）',
    cdp_desc: '僅在 127.0.0.1 上隨機綁定 Chrome DevTools Protocol 連接埠，供 AI 連線除錯頁面與開發腳本。開啟或關閉均需重新啟動 Gemini 後生效。',
    cdp_env_forced: '已透過環境變數 GEMINI_ENABLE_CDP 強制啟用。',
    cdp_restart_required: '重新啟動 Gemini 後生效。',
    cdp_restart_to_enable: '已儲存，重新啟動 Gemini 後將啟動本機 CDP 除錯服務。',
    cdp_restart_to_disable: '目前工作階段中的 CDP 仍在執行，重新啟動 Gemini 後將關閉。',
    cdp_cli_override: '目前 CDP 由啟動命令列參數（--remote-debugging-port）開啟，此開關不會關閉或變更目前除錯連接埠。',
    cdp_active_endpoint: '目前監聽位址：$1',
    cdp_active_pending: 'CDP 已啟用，正在等待分配連接埠…',
    cdp_inactive: 'CDP 目前未開啟。',
    error_prefix: '錯誤：',
    reload_done: '已重新載入（$1 個檢視）。',
    open_folder_failed: '開啟目錄失敗：$1',
    open_file_failed: '開啟檔案失敗：$1',
    read_failed: '讀取腳本失敗：$1',
    delete_failed: '刪除腳本失敗：$1',
  },
};

const BOOTSTRAP_CODE = `(() => {
  const existing = window.__geminiUserscripts;
  if (existing && existing.version === 1) return true;
  const loaded = Object.create(null);
  function cleanupScript(id) {
    const entry = loaded[id];
    if (!entry) return false;
    delete loaded[id];
    const cleanups = Array.isArray(entry.cleanups) ? entry.cleanups.splice(0) : [];
    for (let i = cleanups.length - 1; i >= 0; i--) {
      const fn = cleanups[i];
      if (typeof fn === 'function') {
        try {
          fn();
        } catch (err) {
          console.error('[gemini-userscript:' + id + '] cleanup error:', err);
        }
      }
    }
    return true;
  }
  function cleanupAll() {
    for (const id of Object.keys(loaded)) {
      cleanupScript(id);
    }
  }
  function status() {
    const out = Object.create(null);
    for (const id of Object.keys(loaded)) {
      const entry = loaded[id];
      out[id] = {
        id: entry.id || id,
        filename: entry.filename,
        name: entry.name,
        surface: entry.surface,
        status: entry.status,
        error: entry.error || null,
        cleanupCount: Array.isArray(entry.cleanups) ? entry.cleanups.length : 0,
      };
    }
    return out;
  }
  Object.defineProperty(window, '__geminiUserscripts', {
    value: Object.freeze({
      version: 1,
      loaded,
      cleanupScript,
      cleanupAll,
      status,
    }),
    configurable: false,
    writable: false,
    enumerable: false,
  });
  return true;
})();`;

function normalizeLocale(raw) {
  const norm = String(raw || '').split('.')[0].trim().replace(/-/g, '_').toLowerCase();
  if (!norm) return null;
  if (norm === 'zh' || norm === 'zh_cn' || norm === 'zh_sg' || norm.startsWith('zh_hans')) return 'zh_CN';
  if (norm === 'zh_tw' || norm === 'zh_hk' || norm === 'zh_mo' || norm.startsWith('zh_hant')) return 'zh_TW';
  if (norm === 'ja' || norm.startsWith('ja_')) return 'ja';
  if (norm === 'ko' || norm.startsWith('ko_')) return 'ko';
  if (norm === 'en' || norm.startsWith('en_')) return 'en';
  return norm;
}

function isTruthyEnvValue(raw) {
  const v = String(raw || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function isAllowedTargetUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && parsed.hostname === 'gemini.google.com';
  } catch {
    return false;
  }
}

function detectSurface(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return 'main';
  try {
    const parsed = new URL(rawUrl);
    return /^(\/u\/\d+)?\/mini(\/|$)/.test(parsed.pathname) ? 'minichat' : 'main';
  } catch {
    return 'main';
  }
}

function lookupLocalizedValue(map, defaultValue, locale, fallbackValue) {
  const norm = normalizeLocale(locale) || 'en';
  const base = norm.split('_')[0];
  if (map.has(norm)) return map.get(norm);
  if (map.has(base)) return map.get(base);
  if (defaultValue !== null) return defaultValue;
  return fallbackValue;
}

function parseScriptMetadata(source, filename, locale = 'en') {
  const names = new Map();
  const descriptions = new Map();
  let defaultName = null;
  let defaultDescription = null;
  let target = 'all';
  let documentStart = false;

  if (typeof source === 'string' && source) {
    const lines = source.split(/\r?\n/, METADATA_SCAN_LINES);
    for (const line of lines) {
      const match = /^\s*\/\/\s*@(name|description|target|run-at)(?::([A-Za-z0-9_-]+))?\s+(.+?)\s*$/.exec(line);
      if (!match) continue;
      const key = match[1];
      const langRaw = match[2] || '';
      const value = match[3].trim();
      if (!value) continue;

      if (key === 'run-at' && !langRaw) {
        documentStart = value === 'document-start';
        continue;
      }
      if (key === 'target' && !langRaw) {
        const normalized = value.toLowerCase();
        target = VALID_TARGETS.has(normalized) ? normalized : 'all';
        continue;
      }

      if (key === 'name') {
        if (langRaw) {
          const langNorm = normalizeLocale(langRaw);
          if (langNorm) names.set(langNorm, value);
        } else {
          defaultName = value;
        }
      } else if (key === 'description') {
        if (langRaw) {
          const langNorm = normalizeLocale(langRaw);
          if (langNorm) descriptions.set(langNorm, value);
        } else {
          defaultDescription = value;
        }
      }
    }
  }

  return {
    name: lookupLocalizedValue(names, defaultName, locale, filename),
    description: lookupLocalizedValue(descriptions, defaultDescription, locale, ''),
    target,
    ...(documentStart ? {runAt: 'document-start'} : {}),
  };
}

function buildScriptCode(script, surface, locale = 'en', pageLoad = false) {
  const scriptId = script.id || script.filename;
  const idLit = JSON.stringify(scriptId);
  const filenameLit = JSON.stringify(script.filename);
  const nameLit = JSON.stringify(script.name || script.filename);
  const surfaceLit = JSON.stringify(surface || 'main');
  const localeLit = JSON.stringify(normalizeLocale(locale) || 'en');
  const sourceUrl = encodeURIComponent(scriptId);

  return `(async () => {
  const __reg = window.__geminiUserscripts;
  const __id = ${idLit};
  const __filename = ${filenameLit};
  const __name = ${nameLit};
  const __surface = ${surfaceLit};
  const __locale = ${localeLit};
  // The page may have cached the initial fetch function. Keep it through DOM
  // readiness and unrelated settings changes, but retry a failed early load.
  ${script.builtin && script.runAt === 'document-start' ? `if (['running', 'active'].includes(__reg?.loaded?.[__id]?.status)) return {ok: true, error: null};` : ''}
  if (__reg && typeof __reg.cleanupScript === 'function') {
    __reg.cleanupScript(__id);
  }
  const __cleanups = [];
  const __entry = {
    id: __id,
    filename: __filename,
    name: __name,
    surface: __surface,
    status: 'running',
    error: null,
    cleanups: __cleanups,
  };
  if (__reg && __reg.loaded) {
    __reg.loaded[__id] = __entry;
  }
  function __t(dict, fallback) {
    if (!dict || typeof dict !== 'object') return fallback !== undefined ? String(fallback) : '';
    const dash = __locale.replace(/_/g, '-');
    const base = __locale.split('_')[0];
    const hit = dict[__locale] ?? dict[dash] ?? dict[base] ?? dict.en;
    if (hit !== undefined && hit !== null) return String(hit);
    return fallback !== undefined && fallback !== null ? String(fallback) : '';
  }
  const __ctx = Object.freeze({
    id: __id,
    filename: __filename,
    name: __name,
    surface: __surface,
    locale: __locale,
    pageLoad: ${pageLoad === true},
    t: __t,
    onCleanup(fn) {
      if (typeof fn === 'function') {
        __cleanups.push(fn);
      }
    },
    log(...args) {
      console.log('[gemini-userscript:' + __id + ']', ...args);
    },
    warn(...args) {
      console.warn('[gemini-userscript:' + __id + ']', ...args);
    },
    error(...args) {
      console.error('[gemini-userscript:' + __id + ']', ...args);
    },
  });
  try {
    const __ret = await (async function(geminiUserscript) {
${script.source}
    }).call(window, __ctx);
    if (typeof __ret === 'function') {
      __cleanups.push(__ret);
    }
    if (__reg && __reg.loaded && __reg.loaded[__id] !== __entry) {
      while (__cleanups.length > 0) {
        const fn = __cleanups.pop();
        if (typeof fn === 'function') {
          try { fn(); } catch {}
        }
      }
      return {ok: true, error: null};
    }
    __entry.status = 'active';
    __entry.error = null;
    return {ok: true, error: null};
  } catch (err) {
    const __msg = err && err.message ? String(err.message) : String(err);
    __entry.status = 'error';
    __entry.error = __msg;
    while (__cleanups.length > 0) {
      const fn = __cleanups.pop();
      if (typeof fn === 'function') {
        try { fn(); } catch {}
      }
    }
    console.error('[gemini-userscript:' + __id + '] execution error:', err);
    return {ok: false, error: __msg};
  }
})();
//# sourceURL=gemini-userscript://${sourceUrl}`;
}

function createUserscriptsManager(deps = {}) {
  const fs = deps.fs || defaultFs;
  const env = deps.env || process.env;
  const argv = Array.isArray(deps.argv) ? deps.argv : process.argv;
  const homedir = deps.homedir || os.homedir;
  const logger = deps.console || console;

  let cachedElectron = deps.electron || null;
  function getElectron() {
    if (!cachedElectron) {
      cachedElectron = require('electron');
    }
    return cachedElectron;
  }

  function configDir() {
    if (deps.configDir) return deps.configDir;
    const xdg = String(env.XDG_CONFIG_HOME || '').trim();
    const base = xdg || path.join(homedir(), '.config');
    return path.join(base, 'gemini-desktop');
  }

  function userscriptsDir() {
    return path.join(configDir(), 'userscripts');
  }

  function builtinUserscriptsDir() {
    if (deps.builtinDir) return deps.builtinDir;
    return path.join(__dirname, '..', 'userscripts');
  }

  function userscriptsConfigFile() {
    return path.join(configDir(), 'userscripts.json');
  }

  function sanitizeFilenameList(rawList) {
    const out = [];
    if (!Array.isArray(rawList)) return out;
    const seen = new Set();
    for (const item of rawList) {
      if (typeof item === 'string' && item && path.basename(item) === item && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return out;
  }

  function normalizeConfig(parsed) {
    const cfg = {
      enabled: false,
      autoReload: true,
      showDevToolsMenu: false,
      cdpEnabled: false,
      disabledScripts: [],
      enabledBuiltins: [],
    };
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (typeof parsed.enabled === 'boolean') cfg.enabled = parsed.enabled;
      if (typeof parsed.autoReload === 'boolean') cfg.autoReload = parsed.autoReload;
      if (typeof parsed.showDevToolsMenu === 'boolean') cfg.showDevToolsMenu = parsed.showDevToolsMenu;
      if (typeof parsed.cdpEnabled === 'boolean') cfg.cdpEnabled = parsed.cdpEnabled;
      cfg.disabledScripts = sanitizeFilenameList(parsed.disabledScripts);
      cfg.enabledBuiltins = sanitizeFilenameList(parsed.enabledBuiltins);
    }
    return cfg;
  }

  function loadRawConfig() {
    try {
      const raw = fs.readFileSync(userscriptsConfigFile(), 'utf8');
      return normalizeConfig(JSON.parse(raw));
    } catch {
      return normalizeConfig(null);
    }
  }

  function getConfig() {
    const raw = loadRawConfig();
    const envForced = isTruthyEnvValue(env.GEMINI_ENABLE_USERSCRIPTS);
    const devToolsEnvForced = isTruthyEnvValue(env.GEMINI_SHOW_DEVTOOLS);
    const cdpEnvForced = isTruthyEnvValue(env.GEMINI_ENABLE_CDP);
    return {
      enabled: sessionSafeModeActive ? false : (envForced ? true : raw.enabled),
      savedEnabled: raw.enabled,
      autoReload: raw.autoReload,
      showDevToolsMenu: devToolsEnvForced ? true : raw.showDevToolsMenu,
      savedShowDevToolsMenu: raw.showDevToolsMenu,
      cdpEnabled: cdpEnvForced ? true : raw.cdpEnabled,
      savedCdpEnabled: raw.cdpEnabled,
      envForced,
      devToolsEnvForced,
      cdpEnvForced,
      disabledScripts: raw.disabledScripts,
      enabledBuiltins: sessionSafeModeActive ? [] : raw.enabledBuiltins,
    };
  }

  function saveConfig(nextCfg) {
    const normalized = normalizeConfig(nextCfg);
    const filename = userscriptsConfigFile();
    fs.mkdirSync(path.dirname(filename), {recursive: true, mode: 0o700});
    const tmp = `${filename}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, {mode: 0o600});
    fs.renameSync(tmp, filename);
    return normalized;
  }

  const trackedContents = new Set();
  const injectSeq = new WeakMap();
  const wcInjectedScripts = new WeakMap();
  const lastErrors = new Map();
  const devToolsMenuListeners = new Set();
  const stateListeners = new Set();
  let initialized = false;
  let ipcRegistered = false;
  let dirWatcher = null;
  let watchTimer = null;
  const WATCH_DEBOUNCE_MS = 300;
  let crashGuard = {
    paused: false,
    reason: '',
    at: 0,
    scripts: [],
  };

  let cdpConfigured = false;
  let cdpRuntime = {
    active: false,
    source: null, // 'cli' | 'setting' | null
    port: 0,
    wsPath: '',
    url: '',
    wsUrl: '',
  };

  function resolveLocale() {
    let raw = '';
    try {
      const electron = getElectron();
      raw = electron.app?.getLocale?.() || '';
    } catch {}
    if (!raw) {
      raw = env.LC_ALL || env.LC_MESSAGES || env.LANG || '';
    }
    return normalizeLocale(raw) || 'en';
  }

  function getMessages(locale = resolveLocale()) {
    const uiLocale = locale === 'zh_CN' || locale === 'zh_TW' ? locale : 'en';
    return {...(MESSAGES[uiLocale] || MESSAGES.en)};
  }

  function isDevToolsMenuEnabled() {
    return getConfig().showDevToolsMenu === true;
  }

  function onDevToolsMenuChanged(cb) {
    if (typeof cb !== 'function') return () => {};
    devToolsMenuListeners.add(cb);
    return () => devToolsMenuListeners.delete(cb);
  }

  function notifyDevToolsMenuChanged(enabled) {
    for (const cb of [...devToolsMenuListeners]) {
      try {
        cb(enabled);
      } catch (err) {
        logger.warn('[userscripts] DevTools menu listener failed:', err?.message || err);
      }
    }
  }

  function onStateChanged(cb) {
    if (typeof cb !== 'function') return () => {};
    stateListeners.add(cb);
    return () => stateListeners.delete(cb);
  }

  function notifyStateChanged() {
    for (const cb of [...stateListeners]) {
      try {
        cb();
      } catch (err) {
        logger.warn('[userscripts] State listener failed:', err?.message || err);
      }
    }
  }

  function getSafeModeInfo() {
    if (isTruthyEnvValue(env.GEMINI_DISABLE_USERSCRIPTS)) {
      return {active: true, source: 'env', flag: 'GEMINI_DISABLE_USERSCRIPTS'};
    }
    let hasSafeSwitch = false;
    let hasDisableSwitch = false;
    try {
      const electron = cachedElectron || require('electron');
      const cmdLine = electron?.app?.commandLine;
      if (cmdLine && typeof cmdLine.hasSwitch === 'function') {
        hasSafeSwitch = cmdLine.hasSwitch('safe-mode');
        hasDisableSwitch = cmdLine.hasSwitch('disable-userscripts');
      }
    } catch {}
    if (hasSafeSwitch || argv.includes('--safe-mode')) {
      return {active: true, source: 'cli', flag: '--safe-mode'};
    }
    if (hasDisableSwitch || argv.includes('--disable-userscripts')) {
      return {active: true, source: 'cli', flag: '--disable-userscripts'};
    }
    return {active: false, source: null, flag: ''};
  }

  let sessionSafeModeActive = false;

  function isSafeMode() {
    return getSafeModeInfo().active || sessionSafeModeActive;
  }

  function isSessionSafeMode() {
    return sessionSafeModeActive;
  }

  function setSessionSafeMode(active) {
    sessionSafeModeActive = active === true;
    notifyStateChanged();
    return sessionSafeModeActive;
  }

  function hasAnyEnabledScripts(cfg = getConfig()) {
    return Boolean(cfg.enabled || cfg.savedEnabled || (Array.isArray(cfg.enabledBuiltins) && cfg.enabledBuiltins.length > 0));
  }

  function isScriptEligible(script, cfg) {
    if (!script || !script.enabled) return false;
    if (isSafeMode() || crashGuard.paused) return false;
    if (script.builtin) return true;
    return cfg.enabled === true;
  }

  function getUserDataPath() {
    if (deps.userDataDir) return deps.userDataDir;
    try {
      const electron = getElectron();
      return electron?.app?.getPath?.('userData') || '';
    } catch {
      return '';
    }
  }

  function readDevToolsActivePort() {
    const userData = getUserDataPath();
    if (!userData) return null;
    try {
      const raw = fs.readFileSync(path.join(userData, 'DevToolsActivePort'), 'utf8');
      const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      const port = Number(lines[0]);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
      const wsPath = lines[1] || '';
      return {port, wsPath};
    } catch {
      return null;
    }
  }

  function refreshCdpPortFromFile() {
    if (!cdpRuntime.active || cdpRuntime.port > 0) return;
    const parsed = readDevToolsActivePort();
    if (!parsed) return;
    cdpRuntime.port = parsed.port;
    cdpRuntime.wsPath = parsed.wsPath;
    cdpRuntime.url = `http://127.0.0.1:${parsed.port}`;
    cdpRuntime.wsUrl = parsed.wsPath ? `ws://127.0.0.1:${parsed.port}${parsed.wsPath}` : '';
  }

  function scheduleDevToolsActivePortPoll() {
    const deadline = Date.now() + 5000;
    const tick = () => {
      refreshCdpPortFromFile();
      if (cdpRuntime.port > 0 || Date.now() >= deadline) return;
      const t = setTimeout(tick, 100);
      t.unref?.();
    };
    tick();
  }

  function configureCdp(electronMod) {
    if (electronMod) cachedElectron = electronMod;
    if (cdpConfigured) return getCdpInfo();
    cdpConfigured = true;

    const electron = getElectron();
    const app = electron?.app;
    if (!app || !app.commandLine) return getCdpInfo();

    const hasCliPort = typeof app.commandLine.hasSwitch === 'function' && app.commandLine.hasSwitch('remote-debugging-port');
    if (hasCliPort) {
      const rawPort = String(app.commandLine.getSwitchValue?.('remote-debugging-port') || '').trim();
      const port = /^\d+$/.test(rawPort) ? Number(rawPort) : 0;
      cdpRuntime = {
        active: true,
        source: 'cli',
        port,
        wsPath: '',
        url: port > 0 ? `http://127.0.0.1:${port}` : '',
        wsUrl: '',
      };
      if (port === 0 && typeof app.whenReady === 'function') {
        Promise.resolve(app.whenReady()).then(() => scheduleDevToolsActivePortPoll()).catch(() => {});
      }
      return getCdpInfo();
    }

    const cfg = getConfig();
    if (!cfg.cdpEnabled) {
      return getCdpInfo(cfg);
    }

    const userData = getUserDataPath();
    if (userData) {
      try { fs.rmSync(path.join(userData, 'DevToolsActivePort'), {force: true}); } catch {}
    }

    app.commandLine.appendSwitch('remote-debugging-port', '0');
    app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
    cdpRuntime = {
      active: true,
      source: 'setting',
      port: 0,
      wsPath: '',
      url: '',
      wsUrl: '',
    };
    if (typeof app.whenReady === 'function') {
      Promise.resolve(app.whenReady()).then(() => scheduleDevToolsActivePortPoll()).catch(() => {});
    }
    return getCdpInfo(cfg);
  }

  function getCdpInfo(cfg = getConfig()) {
    refreshCdpPortFromFile();
    const restartRequired = cdpRuntime.source !== 'cli' && (cfg.cdpEnabled !== cdpRuntime.active);
    return {
      enabled: cfg.cdpEnabled,
      envForced: cfg.cdpEnvForced,
      active: cdpRuntime.active,
      source: cdpRuntime.source,
      port: cdpRuntime.port,
      url: cdpRuntime.url,
      wsUrl: cdpRuntime.wsUrl,
      restartRequired,
    };
  }

  function scanScriptsDir(dir, {builtin, enabledSet, disabledSet, includeSource, locale, enabledOnly = false}) {
    let entries;
    try {
      entries = fs.readdirSync(dir, {withFileTypes: true});
    } catch {
      return [];
    }
    const scripts = [];
    for (const entry of entries) {
      const filename = entry && entry.name;
      if (typeof filename !== 'string' || !filename) continue;
      if (filename.startsWith('.')) continue;
      if (!filename.endsWith('.js')) continue;
      if (path.basename(filename) !== filename) continue;
      if (enabledOnly && !enabledSet.has(filename)) continue;

      const fullPath = path.join(dir, filename);
      let stat;
      try {
        if (entry.isDirectory?.()) continue;
        stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;
      } catch {
        continue;
      }
      if (stat.size > MAX_SCRIPT_BYTES) continue;

      const id = builtin ? `builtin:${filename}` : filename;
      let source;
      try {
        source = fs.readFileSync(fullPath, 'utf8');
      } catch (err) {
        lastErrors.set(id, err && err.message ? err.message : String(err));
        continue;
      }
      const meta = parseScriptMetadata(source, filename, locale);
      const enabled = builtin ? enabledSet.has(filename) : !disabledSet.has(filename);
      const item = {
        id,
        filename,
        builtin,
        name: meta.name,
        description: meta.description,
        target: meta.target,
        // Never run files from the user-writable custom directory during preload.
        runAt: builtin && meta.runAt === 'document-start' ? 'document-start' : 'dom-ready',
        enabled,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        lastError: lastErrors.get(id) || null,
      };
      if (includeSource) {
        item.source = source;
      }
      scripts.push(item);
    }
    scripts.sort((a, b) => a.filename.localeCompare(b.filename, 'en'));
    return scripts;
  }

  function readScriptsInternal(cfg = getConfig(), includeSource = false, locale = resolveLocale()) {
    const enabledSet = new Set(cfg.enabledBuiltins || []);
    const disabledSet = new Set(cfg.disabledScripts || []);
    const builtins = scanScriptsDir(builtinUserscriptsDir(), {
      builtin: true,
      enabledSet,
      disabledSet,
      includeSource,
      locale,
    });
    const custom = scanScriptsDir(userscriptsDir(), {
      builtin: false,
      enabledSet,
      disabledSet,
      includeSource,
      locale,
    });
    return [...builtins, ...custom];
  }

  function getEarlyScriptsCode(wc, url) {
    if (!wc || !isAllowedTargetUrl(url) || new URL(url).origin !== 'https://gemini.google.com' ||
        isSafeMode() || crashGuard.paused) return '';
    const cfg = getConfig();
    if (!cfg.enabledBuiltins.length) return '';
    const locale = resolveLocale();
    const surface = detectSurface(url);
    const scripts = scanScriptsDir(builtinUserscriptsDir(), {
      builtin: true, enabledOnly: true, enabledSet: new Set(cfg.enabledBuiltins), includeSource: true, locale,
    }).filter(s => s.runAt === 'document-start' && isScriptEligible(s, cfg) && (s.target === 'all' || s.target === surface));
    if (!scripts.length) return '';
    wcInjectedScripts.set(wc, {ids: scripts.map(s => s.id), at: Date.now()});
    return [BOOTSTRAP_CODE, ...scripts.map(s => buildScriptCode(s, surface, locale, true))].join('\n;\n');
  }

  function listScripts(cfg = getConfig(), locale = resolveLocale()) {
    return readScriptsInternal(cfg, false, locale);
  }

  function getState() {
    const locale = resolveLocale();
    const cfg = getConfig();
    const scripts = listScripts(cfg, locale);
    const envSafeMode = getSafeModeInfo();
    const safeMode = (!envSafeMode.active && sessionSafeModeActive)
      ? {active: true, source: 'session', flag: ''}
      : envSafeMode;
    return {
      ok: true,
      locale,
      enabled: cfg.enabled,
      savedEnabled: cfg.savedEnabled,
      autoReload: cfg.autoReload,
      showDevToolsMenu: cfg.showDevToolsMenu,
      devToolsEnvForced: cfg.devToolsEnvForced,
      envForced: cfg.envForced,
      disabledScripts: cfg.disabledScripts,
      enabledBuiltins: cfg.enabledBuiltins,
      dir: userscriptsDir(),
      builtinDir: builtinUserscriptsDir(),
      safeMode,
      crashGuard: {...crashGuard, scripts: [...crashGuard.scripts]},
      hasAnyEnabledScripts: hasAnyEnabledScripts(cfg),
      cdp: getCdpInfo(cfg),
      messages: getMessages(locale),
      scripts,
    };
  }

  async function getLiveState() {
    const state = getState();
    const pausedByGuard = Boolean(state.safeMode?.active || state.crashGuard?.paused);
    const byScript = new Map();
    const targets = [...trackedContents].filter(isLiveAllowedWebContents);

    await Promise.all(targets.map(async wc => {
      if (typeof wc.executeJavaScript !== 'function') return;
      const surface = detectSurface(wc.getURL());
      try {
        const statusMap = await wc.executeJavaScript(
          '(() => { try { return window.__geminiUserscripts?.status?.() || null; } catch { return null; } })()'
        );
        if (!statusMap || typeof statusMap !== 'object') return;
        for (const [id, entry] of Object.entries(statusMap)) {
          if (!entry || typeof entry !== 'object') continue;
          let list = byScript.get(id);
          if (!list) {
            list = [];
            byScript.set(id, list);
          }
          list.push({
            surface: entry.surface || surface,
            status: entry.status || 'idle',
            error: entry.error || null,
            cleanupCount: Number(entry.cleanupCount) || 0,
          });
        }
      } catch {}
    }));

    state.scripts = state.scripts.map(script => {
      const key = script.id || script.filename;
      const runtimeViews = byScript.get(key) || [];
      let runtimeStatus = 'idle';
      let lastError = script.lastError || null;
      const errView = runtimeViews.find(v => v.status === 'error');
      if (!lastError && errView && errView.error) {
        lastError = errView.error;
      }
      const individuallyOn = script.builtin ? script.enabled === true : (state.enabled === true && script.enabled === true);
      if (!individuallyOn) {
        runtimeStatus = 'disabled';
      } else if (pausedByGuard) {
        runtimeStatus = 'paused';
      } else if (lastError || errView) {
        runtimeStatus = 'error';
      } else if (runtimeViews.some(v => v.status === 'active')) {
        runtimeStatus = 'active';
      }
      return {
        ...script,
        lastError,
        runtimeStatus,
        runtimeViews,
      };
    });

    return state;
  }

  function resolveScriptTarget(idOrFilename) {
    if (typeof idOrFilename !== 'string' || !idOrFilename) return null;
    const isBuiltin = idOrFilename.startsWith('builtin:');
    const filename = isBuiltin ? idOrFilename.slice('builtin:'.length) : idOrFilename;
    if (!filename || filename.startsWith('.') || !filename.endsWith('.js') || path.basename(filename) !== filename) {
      return null;
    }
    const baseDir = path.resolve(isBuiltin ? builtinUserscriptsDir() : userscriptsDir());
    const fullPath = path.resolve(baseDir, filename);
    if (path.dirname(fullPath) !== baseDir) return null;
    return {
      id: isBuiltin ? `builtin:${filename}` : filename,
      filename,
      builtin: isBuiltin,
      fullPath,
    };
  }

  function isLiveAllowedWebContents(wc) {
    if (!wc) return false;
    try {
      if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return false;
      const url = typeof wc.getURL === 'function' ? wc.getURL() : '';
      return isAllowedTargetUrl(url);
    } catch {
      return false;
    }
  }

  async function injectIntoWebContents(wc, options = {}) {
    const forceReload = options.forceReload === true;
    const cleanupWhenDisabled = options.cleanupWhenDisabled === true;
    if (!isLiveAllowedWebContents(wc)) {
      return {ok: true, skipped: true, injected: 0};
    }

    const seq = (injectSeq.get(wc) || 0) + 1;
    injectSeq.set(wc, seq);
    const isStale = () => injectSeq.get(wc) !== seq || !isLiveAllowedWebContents(wc);

    const cfg = getConfig();
    if (isSafeMode() || crashGuard.paused) {
      wcInjectedScripts.delete(wc);
      if ((cleanupWhenDisabled || forceReload) && typeof wc.executeJavaScript === 'function') {
        try {
          await wc.executeJavaScript('(() => { try { window.__geminiUserscripts?.cleanupAll?.(); } catch {} return true; })()');
        } catch {}
      }
      return {ok: true, skipped: false, injected: 0};
    }

    const locale = resolveLocale();
    const url = wc.getURL();
    const surface = detectSurface(url);
    const allScripts = readScriptsInternal(cfg, true, locale);
    const activeScripts = allScripts.filter(s => isScriptEligible(s, cfg) && (s.target === 'all' || s.target === surface));

    for (const s of allScripts) {
      if (!isScriptEligible(s, cfg)) {
        lastErrors.delete(s.id || s.filename);
      }
    }

    if (activeScripts.length === 0) {
      wcInjectedScripts.delete(wc);
      if ((cleanupWhenDisabled || forceReload) && typeof wc.executeJavaScript === 'function') {
        try {
          await wc.executeJavaScript('(() => { try { window.__geminiUserscripts?.cleanupAll?.(); } catch {} return true; })()');
        } catch {}
      }
      return {ok: true, skipped: false, injected: 0};
    }

    if (typeof wc.executeJavaScript !== 'function') {
      return {ok: false, skipped: true, injected: 0};
    }

    try {
      await wc.executeJavaScript(BOOTSTRAP_CODE);
    } catch (err) {
      logger.warn('[userscripts] Failed to bootstrap page runtime:', err?.message || err);
      return {ok: false, skipped: false, injected: 0};
    }
    if (isStale()) return {ok: true, skipped: true, injected: 0};

    const keepIds = activeScripts.filter(s => !forceReload || s.runAt === 'document-start').map(s => s.id || s.filename);
    const cleanupCode = keepIds.length === 0
      ? '(() => { try { window.__geminiUserscripts?.cleanupAll?.(); } catch {} return true; })()'
      : `(() => {
  try {
    const reg = window.__geminiUserscripts;
    if (!reg || !reg.loaded) return true;
    const keep = new Set(${JSON.stringify(keepIds)});
    for (const id of Object.keys(reg.loaded)) {
      if (!keep.has(id)) reg.cleanupScript(id);
    }
  } catch {}
  return true;
})()`;

    try {
      await wc.executeJavaScript(cleanupCode);
    } catch {}
    if (isStale()) return {ok: true, skipped: true, injected: 0};

    if (activeScripts.length > 0) {
      wcInjectedScripts.set(wc, {ids: activeScripts.map(s => s.id || s.filename), at: Date.now()});
    }
    let injected = 0;
    for (const script of activeScripts) {
      if (isStale()) break;
      const errKey = script.id || script.filename;
      const code = buildScriptCode(script, surface, locale, options.pageLoad);
      try {
        const res = await wc.executeJavaScript(code);
        if (res && res.ok === false) {
          lastErrors.set(errKey, String(res.error || 'Unknown script error'));
        } else {
          lastErrors.delete(errKey);
        }
        injected++;
      } catch (err) {
        const msg = err && err.message ? String(err.message) : String(err);
        lastErrors.set(errKey, msg);
        logger.warn(`[userscripts] Failed to execute ${errKey}:`, msg);
      }
    }
    if (!isStale()) {
      if (injected > 0) {
        wcInjectedScripts.set(wc, {ids: activeScripts.map(s => s.id || s.filename), at: Date.now()});
      } else {
        wcInjectedScripts.delete(wc);
      }
    }
    return {ok: true, skipped: false, injected};
  }

  async function reloadAll(options = {}) {
    const opts = {
      forceReload: options.forceReload !== false,
      cleanupWhenDisabled: options.cleanupWhenDisabled !== false,
    };
    const targets = [...trackedContents].filter(isLiveAllowedWebContents);
    let injectedViews = 0;
    await Promise.all(targets.map(async wc => {
      const res = await injectIntoWebContents(wc, opts);
      if (res && !res.skipped && res.ok !== false) {
        injectedViews++;
      }
    }));
    return {ok: true, injectedViews};
  }

  function attachWebContents(wc) {
    if (!wc || trackedContents.has(wc)) return;
    trackedContents.add(wc);
    if (typeof wc.once === 'function') {
      wc.once('destroyed', () => {
        trackedContents.delete(wc);
        wcInjectedScripts.delete(wc);
      });
    }
    if (typeof wc.on === 'function') {
      wc.on('dom-ready', () => {
        injectIntoWebContents(wc, {forceReload: false, cleanupWhenDisabled: false, pageLoad: true}).catch(err => {
          logger.warn('[userscripts] dom-ready injection error:', err?.message || err);
        });
      });
      wc.on('render-process-gone', (_ev, details) => {
        if (!details || details.reason === 'clean-exit') return;
        const info = wcInjectedScripts.get(wc);
        wcInjectedScripts.delete(wc);
        if (!isSafeMode() && info && Array.isArray(info.ids) && info.ids.length > 0) {
          crashGuard = {
            paused: true,
            reason: String(details.reason || 'crashed'),
            at: Date.now(),
            scripts: [...info.ids],
          };
          syncWatcher();
          notifyStateChanged();
          void reloadAll({forceReload: true, cleanupWhenDisabled: true}).catch(() => {});
          logger.warn(
            `[userscripts] Renderer exited (${crashGuard.reason}) while scripts were active; paused all userscripts for this session.`
          );
        }
      });
    }
  }

  function stopWatcher() {
    if (watchTimer) {
      clearTimeout(watchTimer);
      watchTimer = null;
    }
    if (dirWatcher) {
      try {
        dirWatcher.close();
      } catch {}
      dirWatcher = null;
    }
  }

  function scheduleWatchReload() {
    if (watchTimer) clearTimeout(watchTimer);
    watchTimer = setTimeout(() => {
      watchTimer = null;
      const cfg = getConfig();
      if (!cfg.enabled || !cfg.autoReload || isSafeMode() || crashGuard.paused) return;
      reloadAll({forceReload: true, cleanupWhenDisabled: true}).catch(err => {
        logger.warn('[userscripts] Auto-reload error:', err?.message || err);
      });
    }, WATCH_DEBOUNCE_MS);
    watchTimer.unref?.();
  }

  function syncWatcher() {
    const cfg = getConfig();
    if (!initialized || !cfg.enabled || !cfg.autoReload || isSafeMode() || crashGuard.paused) {
      stopWatcher();
      return false;
    }
    if (dirWatcher) return true;
    const dir = userscriptsDir();
    try {
      fs.mkdirSync(dir, {recursive: true, mode: 0o700});
      dirWatcher = fs.watch(dir, {persistent: false}, (_eventType, rawFilename) => {
        if (typeof rawFilename === 'string' && rawFilename) {
          if (rawFilename.startsWith('.') || !rawFilename.endsWith('.js')) return;
        }
        scheduleWatchReload();
      });
      dirWatcher.on?.('error', err => {
        logger.warn('[userscripts] Directory watcher error:', err?.message || err);
        stopWatcher();
      });
      return true;
    } catch (err) {
      logger.warn('[userscripts] Failed to watch userscripts directory:', err?.message || err);
      stopWatcher();
      return false;
    }
  }

  function init(electronMod) {
    if (electronMod) cachedElectron = electronMod;
    if (initialized) return;
    const electron = getElectron();
    const app = electron?.app;
    if (!app || typeof app.on !== 'function') return;
    initialized = true;
    app.on('web-contents-created', (_ev, wc) => {
      attachWebContents(wc);
    });
    app.once?.('before-quit', stopWatcher);
    syncWatcher();
  }

  function applyConfigPatch(patch) {
    const prevEffectiveDevTools = isDevToolsMenuEnabled();
    const next = loadRawConfig();
    if (patch && typeof patch === 'object') {
      if (patch.disableAll === true) {
        next.enabled = false;
        next.enabledBuiltins = [];
        crashGuard = {paused: false, reason: '', at: 0, scripts: []};
      }
      if (patch.resumeCrashGuard === true) {
        crashGuard = {paused: false, reason: '', at: 0, scripts: []};
      }
      if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
      if (typeof patch.autoReload === 'boolean') next.autoReload = patch.autoReload;
      if (typeof patch.showDevToolsMenu === 'boolean') next.showDevToolsMenu = patch.showDevToolsMenu;
      if (typeof patch.cdpEnabled === 'boolean') next.cdpEnabled = patch.cdpEnabled;
      if (patch.toggleScript && typeof patch.toggleScript === 'object') {
        const rawId = patch.toggleScript.id || patch.toggleScript.filename;
        const enableScript = patch.toggleScript.enabled === true;
        if (typeof rawId === 'string' && rawId) {
          if (rawId.startsWith('builtin:')) {
            const fname = rawId.slice('builtin:'.length);
            if (fname && path.basename(fname) === fname) {
              const set = new Set(next.enabledBuiltins);
              if (enableScript) set.add(fname);
              else set.delete(fname);
              next.enabledBuiltins = [...set];
            }
          } else if (path.basename(rawId) === rawId) {
            const set = new Set(next.disabledScripts);
            if (enableScript) set.delete(rawId);
            else set.add(rawId);
            next.disabledScripts = [...set];
          }
        }
      }
    }
    saveConfig(next);
    const updated = getConfig();
    if (updated.showDevToolsMenu !== prevEffectiveDevTools) {
      notifyDevToolsMenuChanged(updated.showDevToolsMenu);
    }
    notifyStateChanged();
    return updated;
  }

  async function disableAllScripts(options = {}) {
    applyConfigPatch({disableAll: true});
    lastErrors.clear();
    syncWatcher();
    await reloadAll({forceReload: true, cleanupWhenDisabled: true});
    if (options.reloadPages === true) {
      for (const wc of [...trackedContents].filter(isLiveAllowedWebContents)) {
        try {
          wc.reload?.();
        } catch {}
      }
    }
    notifyStateChanged();
    return getLiveState();
  }

  function registerSettingsIpc(ipcHelper, isAuthorized) {
    if (ipcRegistered) return;
    if (!ipcHelper || typeof ipcHelper.handleIpc !== 'function') return;
    ipcRegistered = true;

    const guard = ev => (typeof isAuthorized === 'function' ? isAuthorized(ev) : true);

    ipcHelper.handleIpc('settings:get-userscripts', async ev => {
      if (!guard(ev)) return {ok: false, error: 'Unauthorized.'};
      return getLiveState();
    });

    ipcHelper.handleIpc('settings:set-userscripts-config', async (ev, patch) => {
      if (!guard(ev)) return {ok: false, error: 'Unauthorized.'};
      try {
        if (patch && typeof patch === 'object' && patch.disableAll === true) {
          return await disableAllScripts({reloadPages: patch.reloadPages === true});
        }
        applyConfigPatch(patch);
        syncWatcher();
        await reloadAll({forceReload: true, cleanupWhenDisabled: true});
        return getLiveState();
      } catch (err) {
        return {ok: false, error: err && err.message ? err.message : String(err), ...(await getLiveState())};
      }
    });

    ipcHelper.handleIpc('settings:reload-userscripts', async ev => {
      if (!guard(ev)) return {ok: false, error: 'Unauthorized.'};
      syncWatcher();
      const res = await reloadAll({forceReload: true, cleanupWhenDisabled: true});
      return {...(await getLiveState()), injectedViews: res.injectedViews};
    });

    ipcHelper.handleIpc('settings:open-userscripts-folder', async ev => {
      if (!guard(ev)) return {ok: false, error: 'Unauthorized.'};
      const dir = userscriptsDir();
      try {
        fs.mkdirSync(dir, {recursive: true, mode: 0o700});
        const electron = getElectron();
        const errText = await electron.shell.openPath(dir);
        if (errText) {
          return {ok: false, dir, error: errText};
        }
        return {ok: true, dir};
      } catch (err) {
        return {ok: false, dir, error: err && err.message ? err.message : String(err)};
      }
    });

    ipcHelper.handleIpc('settings:read-userscript', async (ev, idOrFilename) => {
      if (!guard(ev)) return {ok: false, error: 'Unauthorized.'};
      const target = resolveScriptTarget(idOrFilename);
      if (!target) return {ok: false, error: 'Invalid script identifier.'};
      try {
        const stat = fs.statSync(target.fullPath);
        if (!stat.isFile()) return {ok: false, error: 'Not a regular file.'};
        if (stat.size > MAX_SCRIPT_BYTES) return {ok: false, error: 'Script file exceeds size limit.'};
        const content = fs.readFileSync(target.fullPath, 'utf8');
        return {ok: true, id: target.id, filename: target.filename, builtin: target.builtin, content, size: stat.size, mtimeMs: stat.mtimeMs};
      } catch (err) {
        return {ok: false, error: err && err.message ? err.message : String(err)};
      }
    });

    ipcHelper.handleIpc('settings:open-userscript-file', async (ev, idOrFilename) => {
      if (!guard(ev)) return {ok: false, error: 'Unauthorized.'};
      const target = resolveScriptTarget(idOrFilename);
      if (!target) return {ok: false, error: 'Invalid script identifier.'};
      if (target.builtin) return {ok: false, error: 'Built-in scripts cannot be modified or deleted.'};
      try {
        const stat = fs.statSync(target.fullPath);
        if (!stat.isFile()) return {ok: false, error: 'Not a regular file.'};
        const electron = getElectron();
        const errText = await electron.shell.openPath(target.fullPath);
        if (errText) {
          return {ok: false, path: target.fullPath, error: errText};
        }
        return {ok: true, path: target.fullPath};
      } catch (err) {
        return {ok: false, path: target.fullPath, error: err && err.message ? err.message : String(err)};
      }
    });

    ipcHelper.handleIpc('settings:delete-userscript', async (ev, idOrFilename) => {
      if (!guard(ev)) return {ok: false, error: 'Unauthorized.'};
      const target = resolveScriptTarget(idOrFilename);
      if (!target) return {ok: false, error: 'Invalid script identifier.'};
      if (target.builtin) return {ok: false, error: 'Built-in scripts cannot be modified or deleted.'};
      try {
        fs.rmSync(target.fullPath, {force: true});
        lastErrors.delete(target.id);
        const cfg = loadRawConfig();
        if (cfg.disabledScripts.includes(target.filename)) {
          cfg.disabledScripts = cfg.disabledScripts.filter(f => f !== target.filename);
          saveConfig(cfg);
        }
        await reloadAll({forceReload: true, cleanupWhenDisabled: true});
        return getLiveState();
      } catch (err) {
        return {ok: false, error: err && err.message ? err.message : String(err), ...(await getLiveState())};
      }
    });
  }

  return {
    BOOTSTRAP_CODE,
    MAX_SCRIPT_BYTES,
    configDir,
    userscriptsDir,
    builtinUserscriptsDir,
    userscriptsConfigFile,
    isAllowedTargetUrl,
    detectSurface,
    parseScriptMetadata,
    buildScriptCode,
    loadRawConfig,
    getConfig,
    saveConfig,
    applyConfigPatch,
    disableAllScripts,
    getSafeModeInfo,
    isSafeMode,
    isSessionSafeMode,
    setSessionSafeMode,
    hasAnyEnabledScripts,
    isDevToolsMenuEnabled,
    onDevToolsMenuChanged,
    onStateChanged,
    configureCdp,
    getCdpInfo,
    getEarlyScriptsCode,
    listScripts,
    getState,
    getLiveState,
    init,
    syncWatcher,
    stopWatcher,
    attachWebContents,
    injectIntoWebContents,
    reloadAll,
    registerSettingsIpc,
    _trackedContents: trackedContents,
    _lastErrors: lastErrors,
  };
}

const defaultManager = createUserscriptsManager();

module.exports = {
  ...defaultManager,
  createUserscriptsManager,
  _createManagerForTests: createUserscriptsManager,
};
