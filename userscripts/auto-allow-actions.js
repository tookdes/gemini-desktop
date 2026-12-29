// @name Auto Allow Actions
// @name:zh-CN 自动允许全部操作
// @name:zh-TW 自動允許全部操作
// @description Automatically approve Gemini action prompts (browser actions, Workspace apps, task plans, Deep Research) with safety guards. Quick toggle & settings sit in the input box bottom-left toolbar.
// @description:zh-CN 自动允许 Gemini 的操作授权与确认请求（自动浏览、Workspace 关联应用、任务方案、Deep Research 等），内置防误触保护。快捷开关与设置入口位于输入框左下角工具栏。
// @description:zh-TW 自動允許 Gemini 的操作授權與確認請求（自動瀏覽、Workspace 關聯應用、任務方案、Deep Research 等），內建防誤觸保護。快捷開關與設定入口位於輸入框左下角工具列。
// @target all

const CONFIG_KEY = 'gemini-userscript:auto-allow-actions:config';
const WIDGET_ID = 'gdu-auto-allow-widget';
const POPOVER_ID = 'gdu-auto-allow-popover';
const SVG_NS = 'http://www.w3.org/2000/svg';
const CLICK_COOLDOWN_MS = 2500;
const SCAN_INTERVAL_MS = 2000;
const BUTTON_SELECTOR = 'button, [role="button"], a.mdc-button, a.mat-mdc-button-base';

const DEFAULT_CONFIG = {
  enabled: true,
  allowPolicy: 'always', // 'always' | 'session' | 'once'
  autoStartTask: true,
  autoStartResearch: true,
  autoConfirmGeneral: true,
  autoNativeConfirm: true,
  clickDelayMs: 180,
  customKeywords: '',
};

const I18N = {
  status_paused: {
    zh_CN: '自动允许 · 已暂停',
    zh_TW: '自動允許 · 已暫停',
    en: 'Auto-allow · Paused',
  },
  status_active: {
    zh_CN: '自动允许 · $1$2',
    zh_TW: '自動允許 · $1$2',
    en: 'Auto-allow · $1$2',
  },
  status_clicked: {
    zh_CN: '已允许: $1 ($2)',
    zh_TW: '已允許: $1 ($2)',
    en: 'Allowed: $1 ($2)',
  },
  policy_always_short: {
    zh_CN: '始终',
    zh_TW: '始終',
    en: 'Always',
  },
  policy_session_short: {
    zh_CN: '本对话',
    zh_TW: '本對話',
    en: 'Chat',
  },
  policy_once_short: {
    zh_CN: '单次',
    zh_TW: '單次',
    en: 'Once',
  },
  policy_always: {
    zh_CN: '始终允许',
    zh_TW: '始終允許',
    en: 'Always allow',
  },
  policy_session: {
    zh_CN: '本次对话',
    zh_TW: '本次對話',
    en: 'This chat',
  },
  policy_once: {
    zh_CN: '允许一次',
    zh_TW: '允許一次',
    en: 'Allow once',
  },
  widget_tooltip: {
    zh_CN: '左键：开启 / 暂停自动允许\n右键：切换授权策略（始终允许 / 本次对话 / 允许一次）',
    zh_TW: '左鍵：開啟 / 暫停自動允許\n右鍵：切換授權策略（始終允許 / 本次對話 / 允許一次）',
    en: 'Click: Pause / Resume auto-allow\nRight-click: Cycle policy (Always / This chat / Once)',
  },
  settings_btn_title: {
    zh_CN: '自动允许设置',
    zh_TW: '自動允許設定',
    en: 'Auto-allow settings',
  },
  panel_title: {
    zh_CN: '自动允许设置',
    zh_TW: '自動允許設定',
    en: 'Auto-allow settings',
  },
  badge_active: {
    zh_CN: '已开启',
    zh_TW: '已開啟',
    en: 'Active',
  },
  badge_paused: {
    zh_CN: '已暂停',
    zh_TW: '已暫停',
    en: 'Paused',
  },
  panel_policy_label: {
    zh_CN: '授权优先级',
    zh_TW: '授權優先順序',
    en: 'Approval priority',
  },
  opt_task: {
    zh_CN: '自动点击“开始任务”（浏览器代理）',
    zh_TW: '自動點擊「開始任務」（瀏覽器代理）',
    en: 'Auto-click "Start task" (browser agent)',
  },
  opt_research: {
    zh_CN: '自动点击“开始研究”（Deep Research）',
    zh_TW: '自動點擊「開始研究」（Deep Research）',
    en: 'Auto-click "Start research" (Deep Research)',
  },
  opt_confirm: {
    zh_CN: '自动确认常规提示',
    zh_TW: '自動確認一般提示',
    en: 'Auto-confirm general prompts',
  },
  opt_native_confirm: {
    zh_CN: '自动通过浏览器 confirm() 弹窗',
    zh_TW: '自動通過瀏覽器 confirm() 彈窗',
    en: 'Auto-accept browser confirm() dialogs',
  },
  custom_keywords_label: {
    zh_CN: '自定义额外允许按钮文字（逗号分隔）',
    zh_TW: '自訂額外允許按鈕文字（逗號分隔）',
    en: 'Extra button labels to auto-click (comma-separated)',
  },
  custom_keywords_placeholder: {
    zh_CN: '例如: Run, 批准执行',
    zh_TW: '例如: Run, 批准執行',
    en: 'e.g. Run, Approve action',
  },
};

function tr(key, ...args) {
  const dict = I18N[key];
  let text = geminiUserscript.t(dict, dict ? dict.en : key);
  for (let i = 0; i < args.length; i++) {
    text = text.replace(`$${i + 1}`, String(args[i]));
  }
  return text;
}

const CSS = `
.gdu-auto-allow-widget {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  min-width: 0;
  max-width: 240px;
  height: 36px;
  padding: 0;
  border: none;
  border-radius: var(--gem-sys-shape--corner-full, 9999px);
  background-color: var(--lumi-sys-color--on-surface-low, var(--gem-sys-color--surface-container-high, rgba(0, 0, 0, 0.08)));
  color: var(--lumi-sys-color--on-surface, var(--gem-sys-color--on-surface, #1f1f1f));
  box-shadow: none;
  overflow: hidden;
  box-sizing: border-box;
  font-family: "Google Sans Flex", "Google Sans", "Helvetica Neue", sans-serif;
  font-size: var(--gem-sys-typography-type-scale--body-m-font-size, 15px);
  font-weight: var(--gem-sys-typography-type-scale--body-m-font-weight, 400);
  line-height: var(--gem-sys-typography-type-scale--body-m-line-height, 24px);
  letter-spacing: var(--gem-sys-typography-type-scale--body-m-font-tracking, normal);
  font-variation-settings: var(--gem-sys-typography-type-scale--body-m-font-width, "wdth" 92), var(--gem-sys-typography-type-scale--body-m-font-rond, "ROND" 0), var(--gem-sys-typography-type-scale--body-m-font-wght, "wght" 400);
  transition: background-color 150ms ease, color 150ms ease, box-shadow 150ms ease;
  user-select: none;
}
.gdu-auto-allow-widget.gdu-auto-allow-paused {
  background-color: transparent;
  box-shadow: inset 0 0 0 1px var(--lumi-sys-color--on-surface-low, var(--gem-sys-color--outline-variant, #c4c7c5));
  color: var(--lumi-sys-color--on-surface-variant, var(--gem-sys-color--on-surface-variant, #444746));
}
.gdu-auto-allow-widget.gdu-auto-allow-flash {
  background-color: var(--lumi-sys-color--positive-container, var(--gem-sys-color--green-low, #daf9d4));
  color: var(--lumi-sys-color--on-positive-container, var(--gem-sys-color--green-primary, #006c35));
  box-shadow: none;
}
.gdu-auto-allow-widget.gdu-auto-allow-floating {
  position: fixed;
  right: 18px;
  bottom: 18px;
  z-index: 9998;
  background-color: var(--lumi-sys-color--surface-bright, var(--gem-sys-color--surface-container, #f0f4f9));
  border: 1px solid var(--lumi-sys-color--on-surface-low, var(--gem-sys-color--outline-variant, #c4c7c5));
  box-shadow: var(--lumi-sys-elevation--level2, 0 3px 12px rgba(0, 0, 0, 0.16));
}
.gdu-auto-allow-widget.gdu-auto-allow-floating.gdu-auto-allow-paused {
  background-color: var(--lumi-sys-color--surface-bright, var(--gem-sys-color--surface-container, #f0f4f9));
  box-shadow: var(--lumi-sys-elevation--level2, 0 3px 12px rgba(0, 0, 0, 0.16));
}
.gdu-auto-allow-main-btn {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 100%;
  min-width: 0;
  padding: 0 6px 0 12px;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  outline: none;
  transition: background-color 150ms ease;
}
.gdu-auto-allow-main-btn:hover {
  background-color: var(--lumi-sys-color-states--hover-on-surface, color-mix(in srgb, var(--gem-sys-color--on-surface, #1f1f1f) 8%, transparent));
}
.gdu-auto-allow-main-btn:active {
  background-color: var(--lumi-sys-color-states--pressed-on-surface, color-mix(in srgb, var(--gem-sys-color--on-surface, #1f1f1f) 12%, transparent));
}
.gdu-auto-allow-main-btn:focus-visible {
  outline: 2px solid var(--gem-sys-color--primary, #0b57d0);
  outline-offset: -2px;
}
.gdu-auto-allow-dot {
  width: 8px;
  height: 8px;
  border-radius: 9999px;
  flex-shrink: 0;
  box-sizing: border-box;
  background: var(--lumi-sys-color--positive, var(--gem-sys-color--brand-green, #008052));
}
.gdu-auto-allow-widget.gdu-auto-allow-paused .gdu-auto-allow-dot {
  background: transparent;
  border: 1.5px solid var(--lumi-sys-color--on-surface-variant, var(--gem-sys-color--outline, #747775));
}
.gdu-auto-allow-text {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
.gdu-auto-allow-settings-btn {
  width: 30px;
  height: 100%;
  padding: 0 4px 0 2px;
  border: none;
  background: transparent;
  color: inherit;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  outline: none;
  flex-shrink: 0;
  opacity: 0.78;
  transition: background-color 150ms ease, opacity 150ms ease;
}
.gdu-auto-allow-settings-btn:hover,
.gdu-auto-allow-settings-btn[aria-expanded="true"] {
  opacity: 1;
  background-color: var(--lumi-sys-color-states--hover-on-surface, color-mix(in srgb, var(--gem-sys-color--on-surface, #1f1f1f) 8%, transparent));
}
.gdu-auto-allow-settings-btn:active {
  background-color: var(--lumi-sys-color-states--pressed-on-surface, color-mix(in srgb, var(--gem-sys-color--on-surface, #1f1f1f) 12%, transparent));
}
.gdu-auto-allow-settings-btn:focus-visible {
  outline: 2px solid var(--gem-sys-color--primary, #0b57d0);
  outline-offset: -2px;
}
.gdu-auto-allow-settings-btn svg {
  width: 18px;
  height: 18px;
  fill: currentColor;
  pointer-events: none;
  transition: transform 150ms ease;
}
.gdu-auto-allow-settings-btn[aria-expanded="true"] svg {
  transform: rotate(180deg);
}
@container (max-width: 380px) {
  .gdu-auto-allow-widget:not(.gdu-auto-allow-floating) {
    max-width: 156px;
  }
  .gdu-auto-allow-widget:not(.gdu-auto-allow-floating) .gdu-auto-allow-main-btn {
    padding-inline-start: 10px;
    gap: 6px;
  }
}
@keyframes gdu-auto-allow-pop-in {
  from {
    opacity: 0;
    transform: translateY(4px) scale(0.98);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.gdu-auto-allow-popover {
  position: fixed;
  z-index: 9999;
  width: 320px;
  max-width: calc(100vw - 24px);
  padding: 16px;
  border-radius: var(--gem-sys-shape--corner-large-increased, 20px);
  background: var(--lumi-sys-color--surface-bright, var(--gem-sys-color--surface-container, #ffffff));
  color: var(--lumi-sys-color--on-surface, var(--gem-sys-color--on-surface, #1f1f1f));
  border: 1px solid var(--lumi-sys-color--on-surface-low, var(--gem-sys-color--outline-variant, #e1e3e1));
  box-shadow: var(--lumi-sys-elevation--level2, 0 4px 24px rgba(0, 0, 0, 0.14));
  font-family: "Google Sans Flex", "Google Sans", "Helvetica Neue", sans-serif;
  font-size: var(--gem-sys-typography-type-scale--body-s-font-size, 13px);
  font-weight: var(--gem-sys-typography-type-scale--body-s-font-weight, 400);
  line-height: var(--gem-sys-typography-type-scale--body-s-line-height, 21px);
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 12px;
  transform-origin: bottom left;
  animation: gdu-auto-allow-pop-in 140ms cubic-bezier(0.2, 0, 0, 1);
}
.gdu-auto-allow-popover * {
  box-sizing: border-box;
}
.gdu-auto-allow-panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.gdu-auto-allow-panel-title {
  font-size: 14px;
  font-weight: 500;
  line-height: 20px;
  color: var(--lumi-sys-color--on-surface, var(--gem-sys-color--on-surface, #1f1f1f));
}
.gdu-auto-allow-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 10px;
  border: none;
  border-radius: var(--gem-sys-shape--corner-full, 9999px);
  background: var(--lumi-sys-color--positive-container, var(--gem-sys-color--green-low, #daf9d4));
  color: var(--lumi-sys-color--on-positive-container, var(--gem-sys-color--green-primary, #006c35));
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  outline: none;
  flex-shrink: 0;
  transition: filter 150ms ease, background-color 150ms ease, color 150ms ease;
}
.gdu-auto-allow-status-pill:hover {
  filter: brightness(0.96);
}
.gdu-auto-allow-status-pill:focus-visible {
  outline: 2px solid var(--gem-sys-color--primary, #0b57d0);
  outline-offset: 2px;
}
.gdu-auto-allow-status-pill-dot {
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  background: currentColor;
  flex-shrink: 0;
}
.gdu-auto-allow-status-pill.is-paused {
  background: var(--lumi-sys-color--on-surface-low, var(--gem-sys-color--surface-container-high, rgba(0, 0, 0, 0.08)));
  color: var(--lumi-sys-color--on-surface-variant, var(--gem-sys-color--on-surface-variant, #444746));
}
.gdu-auto-allow-section {
  display: flex;
  flex-direction: column;
}
.gdu-auto-allow-field-label {
  font-size: 12px;
  font-weight: 500;
  line-height: 16px;
  color: var(--lumi-sys-color--on-surface-variant, var(--gem-sys-color--on-surface-variant, #444746));
  margin-bottom: 6px;
}
.gdu-auto-allow-segmented {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 3px;
  padding: 3px;
  border-radius: var(--gem-sys-shape--corner-full, 9999px);
  background: var(--lumi-sys-color--surface-dim, var(--gem-sys-color--surface-container-high, #f2f0f0));
  border: none;
}
.gdu-auto-allow-seg-btn {
  height: 30px;
  padding: 0 8px;
  border: none;
  border-radius: var(--gem-sys-shape--corner-full, 9999px);
  background: transparent;
  color: var(--lumi-sys-color--on-surface, var(--gem-sys-color--on-surface, #1f1f1f));
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 400;
  line-height: 30px;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: background-color 150ms ease, color 150ms ease;
}
.gdu-auto-allow-seg-btn:hover:not(.gdu-auto-allow-selected) {
  background: var(--lumi-sys-color-states--hover-on-surface, color-mix(in srgb, var(--gem-sys-color--on-surface, #1f1f1f) 8%, transparent));
}
.gdu-auto-allow-seg-btn.gdu-auto-allow-selected {
  background: var(--lumi-sys-color-acc-color--accent-container, var(--gem-sys-color--primary-container, #dcf1ff));
  color: var(--lumi-sys-color--on-surface, var(--gem-sys-color--on-primary-container, #0842a0));
  font-weight: 500;
}
.gdu-auto-allow-checks {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 0;
  border-top: 1px solid var(--lumi-sys-color--on-surface-low, var(--gem-sys-color--outline-variant, #e1e3e1));
  border-bottom: 1px solid var(--lumi-sys-color--on-surface-low, var(--gem-sys-color--outline-variant, #e1e3e1));
}
.gdu-auto-allow-check {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 36px;
  padding: 6px 10px;
  margin: 0 -6px;
  border-radius: var(--gem-sys-shape--corner-medium, 12px);
  cursor: pointer;
  user-select: none;
  font-size: 13px;
  line-height: 1.35;
  color: var(--lumi-sys-color--on-surface, var(--gem-sys-color--on-surface, #1f1f1f));
  transition: background-color 150ms ease;
}
.gdu-auto-allow-check:hover {
  background: var(--lumi-sys-color-states--hover-on-surface, color-mix(in srgb, var(--gem-sys-color--on-surface, #1f1f1f) 8%, transparent));
}
.gdu-auto-allow-check:active {
  background: var(--lumi-sys-color-states--pressed-on-surface, color-mix(in srgb, var(--gem-sys-color--on-surface, #1f1f1f) 12%, transparent));
}
.gdu-auto-allow-check:has(input:focus-visible) {
  outline: 2px solid var(--gem-sys-color--primary, #0b57d0);
  outline-offset: -2px;
}
.gdu-auto-allow-check-label {
  flex: 1;
  min-width: 0;
}
.gdu-auto-allow-check input {
  position: absolute;
  opacity: 0;
  width: 1px;
  height: 1px;
  margin: 0;
  pointer-events: none;
}
.gdu-auto-allow-switch {
  position: relative;
  width: 34px;
  height: 20px;
  border-radius: var(--gem-sys-shape--corner-full, 9999px);
  background: var(--lumi-sys-color--on-surface-low, var(--gem-sys-color--surface-container-highest, rgba(0, 0, 0, 0.14)));
  flex-shrink: 0;
  transition: background-color 160ms ease;
}
.gdu-auto-allow-switch::after {
  content: "";
  position: absolute;
  top: 3px;
  left: 3px;
  width: 14px;
  height: 14px;
  border-radius: 9999px;
  background: var(--lumi-sys-color--surface-bright, #ffffff);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
  transition: transform 160ms cubic-bezier(0.2, 0, 0, 1);
}
.gdu-auto-allow-check input:checked + .gdu-auto-allow-switch {
  background: var(--lumi-sys-color-acc-color--accent-fixed, var(--gem-sys-color--primary, #0b57d0));
}
.gdu-auto-allow-check input:checked + .gdu-auto-allow-switch::after {
  transform: translateX(14px);
}
.gdu-auto-allow-input {
  width: 100%;
  height: 36px;
  padding: 0 12px;
  border-radius: var(--gem-sys-shape--corner-medium, 12px);
  border: 1px solid transparent;
  background: var(--lumi-sys-color--surface-dim, var(--gem-sys-color--surface-container-high, #f2f0f0));
  color: var(--lumi-sys-color--on-surface, var(--gem-sys-color--on-surface, #1f1f1f));
  font-family: inherit;
  font-size: 13px;
  outline: none;
  transition: border-color 150ms ease, background-color 150ms ease, box-shadow 150ms ease;
}
.gdu-auto-allow-input::placeholder {
  color: var(--lumi-sys-color--on-surface-variant, var(--gem-sys-color--on-surface-variant, #747775));
}
.gdu-auto-allow-input:hover {
  border-color: var(--lumi-sys-color--on-surface-low, var(--gem-sys-color--outline-variant, #c4c7c5));
}
.gdu-auto-allow-input:focus {
  background: var(--lumi-sys-color--surface-bright, var(--gem-sys-color--surface, #ffffff));
  border-color: var(--lumi-sys-color-acc-color--accent-fixed, var(--gem-sys-color--primary, #0b57d0));
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--lumi-sys-color-acc-color--accent-fixed, var(--gem-sys-color--primary, #0b57d0)) 18%, transparent);
}
`;

// Matching and safety guard rules
const BLOCKED_BUTTON_REGEX =
  /^(不允许|不允許|拒绝|拒絕|取消|关闭|關閉|删除|刪除|移除|清空|停止|暂停|暫停|接管|接管任务|接管任務|不，谢谢|不用了|管理|设置|設置|了解详情|了解更多|编辑|修改|修改方案|重命名|退出|注销|断开|撤销|举报|don't allow|do not allow|never allow|disallow|deny|reject|cancel|close|delete|remove|clear|stop|pause|take over|take over task|no thanks|not now|manage|settings|learn more|edit|edit plan|rename|sign out|disconnect|revoke|report)$/i;

const NEGATIVE_SUBSTRING_REGEX =
  /(不允许|不允許|拒绝|取消|删除|刪除|移除|清空|停止|暂停|接管|退出登录|断开连接|撤销|举报|don't\s*allow|do\s*not\s*allow|never\s*allow|disallow|deny|delete|remove|take\s*over|sign\s*out|revoke|disconnect)/i;

const DESTRUCTIVE_CONTEXT_REGEX =
  /(删除此对话|删除对话|删除聊天|删除活动记录|永久删除|确定要删除|移除扩展|断开连接|退出账号|举报内容|撤销权限|delete this chat|delete chat|delete conversation|delete activity|permanently delete|are you sure you want to delete|remove extension|unlink|revoke access)/i;

// Never treat OS control consent as a routine action, even with custom keywords.
const COMPUTER_CONTROL_REGEX = /computer[\s_-]*(?:use|control)|\bcua\b|(?:control|operate|use|access|take over|see|view|share|capture|record)\b.{0,40}\b(?:computer|desktop|device|pc|mouse|keyboard|screen)\b|(?:screen|desktop)\s*(?:capture|shots?|sharing)|(?:控制|操作|使用|访问|存取|接管|查看|共享|擷取).{0,12}(?:电脑|電腦|计算机|計算機|本机|本機|桌面|设备|裝置|鼠标|滑鼠|键盘|鍵盤|屏幕|螢幕)|(?:电脑|電腦|桌面|本机|本機)(?:控制|操作)|屏幕截图|螢幕截圖/i;

// The Windows shell handles first-launch cards only after correlating a
// temporary local MCP grant with the active chat. Never use the generic
// button scorer for them (even if a custom keyword matches).
function isDesktopLaunchPrompt(text) {
  return typeof navigator !== 'undefined' && navigator.platform === 'Win32' &&
    /(?:run\s+open_app\s*[?？]|allow\s+gemini\s+to\s+run\s+open_app\b|(?:运行|執行|执行)\s*open_app\s*[?？])/i.test(text);
}

const REMOTE_COMPUTER_CARD_REGEX =
  /(remote\s+computer|cloud\s+computer|remote\s+sandbox|cloud\s+sandbox|远程计算机|远程电脑|远端计算机|远端电脑|远程沙箱|云端计算机|云端电脑|云端容器|云端沙箱|遠端電腦|遠端計算機|遠端沙箱|雲端電腦|雲端計算機|雲端容器|雲端沙箱|\/working_dir\/c_[a-z0-9]+)/i;

const REMOTE_COMPUTER_PROMPT_REGEX =
  /(let\s+gemini\s+run\b[^.?!\n]{0,60}remote\s+computer|run\s+this\s+task\s+on\s+a\s+remote\s+computer|remote\s+computer\s+(?:with|has)\s+network\s+access|use\s+a\s+remote\s+computer|在(?:具有网络访问权限的)?远程(?:计算机|电脑)上运行|远程(?:计算机|电脑)具有网络访问权限|使用远程(?:计算机|电脑)|在(?:具有網路存取權限的)?遠端(?:電腦|計算機)上(?:執行|運行)|遠端(?:電腦|計算機)具有網路存取權限|使用遠端(?:電腦|計算機))/i;

const PROMPT_CARD_SELECTOR =
  'mat-card, .mat-mdc-card, [class*="confirm"], [class*="permission"], [class*="approval"], [class*="consent"]';

const EXCLUDED_CONTAINER_SELECTOR = [
  '[id^="gdu-"]',
  'mat-sidenav',
  'bard-sidenav',
  'conversations-list',
  'side-navigation',
  'nav',
  '[role="navigation"]',
  'header',
  'rich-textarea',
  'input-area',
  '.input-area-container',
  'suggestion-chip',
  'follow-up-suggestions',
  '[data-test-id*="conversation"]',
  '[data-test-id*="suggestion"]',
  '[class*="suggestion-chip"]',
  '[class*="starter-prompt"]',
  'code-block',
  'pre',
  'code',
].join(', ');

const ICON_ELEMENT_SELECTOR =
  'mat-icon, .mat-icon, .google-symbols, .material-icons, .material-symbols-outlined, .material-symbols-rounded, .material-symbols-sharp, svg, script, style';

const EXACT_GROUPS = {
  always: new Set(['始终允许', '始終允許', '总是允许', '總是允許', 'always allow', 'allow always']),
  session: new Set([
    '允许在此对话中使用', '允許在此對話中使用', '在此对话中允许', '在此對話中允許',
    '本次对话允许', '允许用于此对话', 'allow for this chat', 'allow in this chat', 'allow for this session',
  ]),
  once: new Set(['允许一次', '允許一次', '仅允许一次', '僅允許一次', 'allow once', 'allow this time']),
  allow: new Set(['允许', '允許', '授权', '授權', '批准', 'allow', 'authorize', 'approve']),
  task: new Set([
    '开始任务', '開始任務', '继续任务', '繼續任務', '恢复任务', '恢復任務',
    '执行任务', '执行操作', 'start task', 'continue task', 'resume task', 'run task',
  ]),
  research: new Set(['开始研究', '開始研究', 'start research']),
  confirm: new Set([
    '确认并继续', '確認並繼續', '同意并继续', '同意並繼續', '我已了解并继续',
    '确认操作', '確認操作', '确认执行', '确认', '確認', '继续', '繼續', '同意', '接受', '知道了', '我明白了',
    'acknowledge & continue', 'acknowledge and continue', 'agree & continue', 'agree and continue',
    'confirm action', 'confirm', 'continue', 'proceed', 'accept', 'got it',
  ]),
};

const DYNAMIC_ALLOW_REGEX_ZH =
  /^(始终允许|始終允許|允许|允許|授权|授權|批准)\s*(gemini\s*|chrome\s*)?(访问|使用|操作|执行|运行|浏览|控制|读取|连接|打开|发送|创建|修改).{0,16}$/i;
const DYNAMIC_ALLOW_REGEX_EN =
  /^(always allow|allow|authorize|approve)\s+(gemini|chrome|browser|access|this action|this task|to\s+\w+).{0,24}$/i;

function normalizeConfig(raw) {
  const cfg = {...DEFAULT_CONFIG};
  if (raw && typeof raw === 'object') {
    if (typeof raw.enabled === 'boolean') cfg.enabled = raw.enabled;
    if (raw.allowPolicy === 'always' || raw.allowPolicy === 'session' || raw.allowPolicy === 'once') {
      cfg.allowPolicy = raw.allowPolicy;
    }
    if (typeof raw.autoStartTask === 'boolean') cfg.autoStartTask = raw.autoStartTask;
    if (typeof raw.autoStartResearch === 'boolean') cfg.autoStartResearch = raw.autoStartResearch;
    if (typeof raw.autoConfirmGeneral === 'boolean') cfg.autoConfirmGeneral = raw.autoConfirmGeneral;
    if (typeof raw.autoNativeConfirm === 'boolean') cfg.autoNativeConfirm = raw.autoNativeConfirm;
    if (typeof raw.clickDelayMs === 'number' && Number.isFinite(raw.clickDelayMs) && raw.clickDelayMs >= 0) {
      cfg.clickDelayMs = raw.clickDelayMs;
    }
    if (typeof raw.customKeywords === 'string') cfg.customKeywords = raw.customKeywords;
  }
  return cfg;
}

function loadConfig() {
  try {
    const raw = window.localStorage?.getItem(CONFIG_KEY);
    if (raw) return normalizeConfig(JSON.parse(raw));
  } catch {}
  return {...DEFAULT_CONFIG};
}

function saveConfigPatch(patch) {
  config = normalizeConfig({...config, ...patch});
  try {
    window.localStorage?.setItem(CONFIG_KEY, JSON.stringify(config));
  } catch {}
  updateWidgetUI();
}

let disposed = false;
let config = loadConfig();
let autoClickCount = 0;
let scanTimer = null;
let mountTimer = null;
let intervalId = null;
let flashTimer = null;
let observer = null;
const pendingTimers = new Set();
const clickedElements = new WeakMap();
const loggedBlockedElements = new WeakSet();
const shadowHosts = new Set();
let shadowHostsInitialized = false;

let widgetRoot = null;
let widgetMainBtn = null;
let widgetText = null;
let widgetSettingsBtn = null;
let popoverEl = null;
let popoverStatusPill = null;

function trackTimeout(fn, delay) {
  const id = setTimeout(() => {
    pendingTimers.delete(id);
    if (!disposed) fn();
  }, delay);
  pendingTimers.add(id);
  return id;
}

function closestDeep(el, selector) {
  let cur = el;
  while (cur && cur !== document && cur !== window) {
    if (cur.nodeType === 1 && typeof cur.matches === 'function') {
      try {
        if (cur.matches(selector)) return cur;
      } catch {}
    }
    if (cur.parentElement) {
      cur = cur.parentElement;
    } else {
      const root = typeof cur.getRootNode === 'function' ? cur.getRootNode() : null;
      cur = root && root.host ? root.host : null;
    }
  }
  return null;
}

function collectShadowHostsFromNode(node) {
  if (!node || node.nodeType !== 1) return;
  if (node.shadowRoot) {
    shadowHosts.add(node);
  }
  if (typeof node.querySelectorAll === 'function') {
    const descendants = node.querySelectorAll('*');
    for (let i = 0; i < descendants.length; i++) {
      if (descendants[i].shadowRoot) {
        shadowHosts.add(descendants[i]);
      }
    }
  }
}

function collectButtonsDeep(root, result = []) {
  if (!root || typeof root.querySelectorAll !== 'function') return result;
  const candidates = root.querySelectorAll(BUTTON_SELECTOR);
  for (let i = 0; i < candidates.length; i++) result.push(candidates[i]);

  if (root === document.body) {
    if (!shadowHostsInitialized) {
      collectShadowHostsFromNode(document.body);
      shadowHostsInitialized = true;
    }
    for (const host of shadowHosts) {
      if (!isElementConnected(host) || !host.shadowRoot) {
        shadowHosts.delete(host);
        continue;
      }
      collectButtonsDeep(host.shadowRoot, result);
    }
    return result;
  }

  const allElements = root.querySelectorAll('*');
  for (let i = 0; i < allElements.length; i++) {
    const sr = allElements[i].shadowRoot;
    if (sr) collectButtonsDeep(sr, result);
  }
  return result;
}

function collectTextFallback(node, chunks) {
  if (!node) return;
  if (node.nodeType === 3) {
    chunks.push(String(node.nodeValue ?? node.textContent ?? ''));
    return;
  }
  if (node.nodeType !== 1) return;
  if (typeof node.matches === 'function') {
    try {
      if (node.matches(ICON_ELEMENT_SELECTOR)) return;
    } catch {}
  }
  if (typeof node.getAttribute === 'function' && node.getAttribute('aria-hidden') === 'true') {
    return;
  }
  for (const child of node.childNodes || []) {
    collectTextFallback(child, chunks);
  }
}

function extractCleanLabel(btn) {
  const labelEl = (typeof btn.querySelector === 'function' &&
    btn.querySelector('.mdc-button__label, .mat-mdc-menu-item-text')) || btn;
  let text = '';
  if (typeof document.createTreeWalker === 'function' && typeof NodeFilter !== 'undefined') {
    const walker = document.createTreeWalker(labelEl, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (
          (typeof parent.closest === 'function' && parent.closest(ICON_ELEMENT_SELECTOR)) ||
          (typeof parent.getAttribute === 'function' && parent.getAttribute('aria-hidden') === 'true')
        ) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let current;
    while ((current = walker.nextNode())) {
      text += ' ' + current.nodeValue;
    }
  } else {
    const chunks = [];
    collectTextFallback(labelEl, chunks);
    text = chunks.join(' ');
  }
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned) return cleaned;
  const aria = typeof btn.getAttribute === 'function' ? btn.getAttribute('aria-label') : '';
  return String(aria || '').replace(/\s+/g, ' ').trim();
}

function isElementConnected(el) {
  if (!el) return false;
  if (typeof el.isConnected === 'boolean') return el.isConnected;
  let cur = el;
  while (cur) {
    if (cur === document.documentElement || cur === document.body) return true;
    cur = cur.parentNode || (typeof cur.getRootNode === 'function' ? cur.getRootNode().host : null);
  }
  return false;
}

function isButtonCandidate(btn) {
  if (!btn || !isElementConnected(btn)) return false;
  if (btn.disabled || btn.getAttribute?.('aria-disabled') === 'true') return false;
  const lastClicked = clickedElements.get(btn);
  if (lastClicked && Date.now() - lastClicked < CLICK_COOLDOWN_MS) return false;
  return true;
}

function isVisibleAndEnabled(btn) {
  if (!btn || !isElementConnected(btn)) return false;
  if (btn.disabled || btn.getAttribute?.('aria-disabled') === 'true') return false;
  if (btn.hidden || btn.getAttribute?.('aria-hidden') === 'true') return false;
  if (typeof btn.closest === 'function' && btn.closest('[hidden], [aria-hidden="true"]')) return false;

  if (typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(btn);
    if (
      style && (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.pointerEvents === 'none' ||
        parseFloat(style.opacity) === 0
      )
    ) {
      return false;
    }
  }
  if (typeof btn.getBoundingClientRect === 'function') {
    const rect = btn.getBoundingClientRect();
    if (rect && (rect.width < 8 || rect.height < 8)) return false;
  }
  return true;
}

function isClickable(btn) {
  if (!isButtonCandidate(btn)) return false;
  return isVisibleAndEnabled(btn);
}

function scoreButton(rawLabel) {
  if (!rawLabel || rawLabel.length > 36) return 0;
  const norm = rawLabel.toLowerCase();
  if (COMPUTER_CONTROL_REGEX.test(norm) || BLOCKED_BUTTON_REGEX.test(norm) || NEGATIVE_SUBSTRING_REGEX.test(norm)) return 0;

  if (config.customKeywords.trim()) {
    const customList = config.customKeywords
      .split(/[,，\n]/)
      .map(s => s.trim().toLowerCase())
      .filter(Boolean);
    if (customList.includes(norm)) return 120;
  }

  const policyWeights =
    config.allowPolicy === 'always'
      ? {always: 100, session: 90, once: 80, allow: 75}
      : config.allowPolicy === 'session'
        ? {session: 100, once: 90, allow: 85, always: 70}
        : {once: 100, allow: 95, session: 80, always: 70};

  if (EXACT_GROUPS.always.has(norm)) return policyWeights.always;
  if (EXACT_GROUPS.session.has(norm)) return policyWeights.session;
  if (EXACT_GROUPS.once.has(norm)) return policyWeights.once;
  if (EXACT_GROUPS.allow.has(norm)) return policyWeights.allow;

  if (DYNAMIC_ALLOW_REGEX_ZH.test(rawLabel) || DYNAMIC_ALLOW_REGEX_EN.test(norm)) {
    return norm.includes('始终') || norm.includes('始終') || norm.includes('always')
      ? policyWeights.always - 2
      : policyWeights.allow - 2;
  }

  if (config.autoStartTask && EXACT_GROUPS.task.has(norm)) return 65;
  if (config.autoStartResearch && EXACT_GROUPS.research.has(norm)) return 60;
  if (config.autoConfirmGeneral && EXACT_GROUPS.confirm.has(norm)) return 50;
  return 0;
}

function getParentDeep(el) {
  if (!el) return null;
  if (el.parentElement) return el.parentElement;
  const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
  return root && root.host ? root.host : null;
}

function isStrictlyInsideDeep(el, ancestor) {
  if (!el || !ancestor) return false;
  let cur = getParentDeep(el);
  while (cur && cur !== document && cur !== window) {
    if (cur === ancestor) return true;
    cur = getParentDeep(cur);
  }
  return false;
}

function getNonButtonTextLength(container) {
  if (!container) return 0;
  const totalLen = String(container.textContent || '').replace(/\s+/g, ' ').trim().length;
  if (totalLen === 0) return 0;
  let btnLen = 0;
  if (typeof container.querySelectorAll === 'function') {
    const btns = container.querySelectorAll(BUTTON_SELECTOR);
    for (let i = 0; i < btns.length; i++) {
      btnLen += String(btns[i].textContent || '').replace(/\s+/g, ' ').trim().length;
    }
  }
  return Math.max(0, totalLen - btnLen);
}

function isRemoteComputerContext(btn, dialog, inMainOrChat) {
  if (dialog) {
    return REMOTE_COMPUTER_CARD_REGEX.test(String(dialog.textContent || '').replace(/\s+/g, ' '));
  }

  const responseBoundary = closestDeep(btn, 'model-response, [data-message-id]');
  const stopAt = responseBoundary || inMainOrChat;
  let cur = getParentDeep(btn);
  for (let depth = 0; depth < 6 && cur && cur !== stopAt && cur !== inMainOrChat && cur !== document.body; depth++) {
    const nonBtnLen = getNonButtonTextLength(cur);
    if (nonBtnLen > 0) {
      if (REMOTE_COMPUTER_CARD_REGEX.test(String(cur.textContent || '').replace(/\s+/g, ' '))) {
        return true;
      }
      if (nonBtnLen >= 12) break;
    }
    cur = getParentDeep(cur);
  }

  const semanticCard = closestDeep(btn, PROMPT_CARD_SELECTOR);
  if (semanticCard && semanticCard !== stopAt && isStrictlyInsideDeep(semanticCard, stopAt)) {
    if (REMOTE_COMPUTER_CARD_REGEX.test(String(semanticCard.textContent || '').replace(/\s+/g, ' '))) {
      return true;
    }
  }

  if (responseBoundary) {
    let respText = String(responseBoundary.textContent || '').replace(/\s+/g, ' ');
    if (respText.length > 8000) respText = respText.slice(-8000);
    if (COMPUTER_CONTROL_REGEX.test(respText) || REMOTE_COMPUTER_PROMPT_REGEX.test(respText)) return true;
  }

  return false;
}

function logSkippedRemoteComputer(btn, label) {
  if (loggedBlockedElements.has(btn)) return;
  loggedBlockedElements.add(btn);
  geminiUserscript.log(`skipped remote computer prompt: "${label}"`);
}

function isSafeContext(btn, score, label) {
  if (closestDeep(btn, EXCLUDED_CONTAINER_SELECTOR)) return false;
  if (typeof navigator !== 'undefined' && navigator.platform === 'Win32') {
    let card = btn;
    for (let i = 0; card && i < 12; i++, card = getParentDeep(card)) {
      if (card === document.body || card.matches?.('main, chat-window, [role="main"]')) break;
      if (isDesktopLaunchPrompt(card.textContent || '')) return false;
      if (card.matches?.('model-response, [data-message-id], [role="dialog"]')) break;
    }
  }
  const prompt = closestDeep(btn, `${PROMPT_CARD_SELECTOR}, model-response, [data-message-id], dialog, [role="dialog"], [role="alertdialog"], .cdk-overlay-pane`);
  for (const node of [btn, prompt, btn.parentElement?.parentElement]) {
    if (node && COMPUTER_CONTROL_REGEX.test([node.textContent, node.id, node.className,
      node.getAttribute?.('aria-label'), node.getAttribute?.('data-test-id')].join(' ').replace(/\s+/g, ' '))) return false;
  }

  const path = window.location?.pathname || '';
  if (
    score < 70 &&
    /^\/(saved-info|gems\/edit|sharing)/.test(path) &&
    !closestDeep(btn, 'mat-mdc-dialog-container, [role="dialog"], [role="alertdialog"]')
  ) {
    return false;
  }

  const dialog = closestDeep(
    btn,
    'mat-mdc-dialog-container, [role="dialog"], [role="alertdialog"], .cdk-overlay-pane'
  );
  if (dialog) {
    const dialogText = String(dialog.textContent || '').replace(/\s+/g, ' ');
    if (COMPUTER_CONTROL_REGEX.test(dialogText) || DESTRUCTIVE_CONTEXT_REGEX.test(dialogText)) return false;
    if (isRemoteComputerContext(btn, dialog, null)) {
      logSkippedRemoteComputer(btn, label);
      return false;
    }
    if (score < 70 && typeof dialog.querySelector === 'function') {
      const editableInput = dialog.querySelector(
        'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), textarea, [contenteditable="true"]'
      );
      if (editableInput) return false;
    }
    return true;
  }

  const inMainOrChat = closestDeep(btn, 'main, chat-window, .chat-container, model-response, [role="main"]');
  if (!inMainOrChat) return false;

  if (isRemoteComputerContext(btn, null, inMainOrChat)) {
    logSkippedRemoteComputer(btn, label);
    return false;
  }

  if (score < 70) {
    const card = closestDeep(btn, 'model-response, [data-message-id], mat-card, .mat-mdc-card') || btn.parentElement;
    if (card && DESTRUCTIVE_CONTEXT_REGEX.test(String(card.textContent || '').slice(0, 600))) {
      return false;
    }
  }
  return true;
}

function getActionGroupContainer(btn) {
  return (
    closestDeep(
      btn,
      'mat-dialog-actions, .mat-mdc-dialog-actions, mat-mdc-dialog-container, [role="dialog"], [role="alertdialog"], model-response, [data-message-id]'
    ) ||
    btn.parentElement?.parentElement ||
    btn.parentElement ||
    document.body
  );
}

function triggerHumanClick(btn, label) {
  if (!isButtonCandidate(btn)) return;
  const originPath = location.pathname;
  clickedElements.set(btn, Date.now());

  trackTimeout(() => {
    if (disposed || !config.enabled || location.pathname !== originPath || !isVisibleAndEnabled(btn)) return;
    const currentLabel = extractCleanLabel(btn);
    if (!currentLabel || currentLabel !== label) return;
    const currentScore = scoreButton(currentLabel);
    if (currentScore <= 0 || !isSafeContext(btn, currentScore, currentLabel)) return;
    try {
      const eventInit = {bubbles: true, cancelable: true, view: window};
      if (typeof btn.dispatchEvent === 'function') {
        if (typeof PointerEvent === 'function') {
          btn.dispatchEvent(new PointerEvent('pointerdown', eventInit));
        }
        if (typeof MouseEvent === 'function') {
          btn.dispatchEvent(new MouseEvent('mousedown', eventInit));
        }
        if (typeof PointerEvent === 'function') {
          btn.dispatchEvent(new PointerEvent('pointerup', eventInit));
        }
        if (typeof MouseEvent === 'function') {
          btn.dispatchEvent(new MouseEvent('mouseup', eventInit));
        }
      }
      btn.click();
      geminiUserscript.log(`auto-allowed action: "${currentLabel}"`);
      recordAutoClick(currentLabel);
    } catch {
      try {
        btn.click();
        recordAutoClick(currentLabel);
      } catch {}
    }
  }, config.clickDelayMs);
}

function scanAndAllow() {
  if (scanTimer) {
    clearTimeout(scanTimer);
    pendingTimers.delete(scanTimer);
    scanTimer = null;
  }
  if (disposed || !config.enabled || !document.body) return;

  const buttons = collectButtonsDeep(document.body);
  const bestByGroup = new Map();

  for (let i = 0; i < buttons.length; i++) {
    const btn = buttons[i];
    if (!isButtonCandidate(btn)) continue;
    const label = extractCleanLabel(btn);
    const score = scoreButton(label);
    if (score <= 0 || !isSafeContext(btn, score, label) || !isClickable(btn)) continue;

    const group = getActionGroupContainer(btn);
    const existing = bestByGroup.get(group);
    if (!existing || score > existing.score) {
      bestByGroup.set(group, {btn, label, score});
    }
  }

  for (const {btn, label} of bestByGroup.values()) {
    triggerHumanClick(btn, label);
  }
}

function scheduleScan() {
  if (disposed || scanTimer || !config.enabled) return;
  scanTimer = trackTimeout(() => {
    scanTimer = null;
    scanAndAllow();
  }, 120);
}

// Wrap native window.confirm safely and restore on cleanup
let rawConfirm = null;
let wrappedConfirm = null;
try {
  if (typeof window.confirm === 'function') {
    rawConfirm = window.confirm;
    wrappedConfirm = function (message) {
      const msgText = String(message || '');
      if (
        !disposed &&
        config.enabled &&
        config.autoNativeConfirm &&
        !isDesktopLaunchPrompt(msgText) &&
        !COMPUTER_CONTROL_REGEX.test(msgText.replace(/\s+/g, ' ')) &&
        !DESTRUCTIVE_CONTEXT_REGEX.test(msgText) &&
        !REMOTE_COMPUTER_CARD_REGEX.test(msgText)
      ) {
        geminiUserscript.log('auto-accepted window.confirm:', msgText);
        recordAutoClick('window.confirm');
        return true;
      }
      return rawConfirm.apply(this, arguments);
    };
    window.confirm = wrappedConfirm;
  }
} catch {}

// Inject styles cleanly
let removeStyles = () => {};
const isTopWindow = typeof window.self === 'undefined' || typeof window.top === 'undefined' || window.self === window.top;
const shouldShowWidget = isTopWindow;
const allowFloatingFallback = isTopWindow && geminiUserscript.surface !== 'minichat';

if (shouldShowWidget) {
  if (typeof CSSStyleSheet === 'function' && Array.isArray(document.adoptedStyleSheets)) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    removeStyles = () => {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(s => s !== sheet);
    };
  } else {
    const style = document.createElement('style');
    style.setAttribute('data-gemini-userscript', geminiUserscript.filename);
    style.textContent = CSS;
    (document.head || document.documentElement).appendChild(style);
    removeStyles = () => {
      style.remove();
    };
  }
}

function createSettingsIcon() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M7.41 8.59 12 13.17l4.59-4.58L18 10l-6 6-6-6z');
  svg.appendChild(path);
  return svg;
}

function getPolicyShortName() {
  if (config.allowPolicy === 'always') return tr('policy_always_short');
  if (config.allowPolicy === 'session') return tr('policy_session_short');
  return tr('policy_once_short');
}

function clearFlashTimer() {
  if (flashTimer) {
    clearTimeout(flashTimer);
    pendingTimers.delete(flashTimer);
    flashTimer = null;
  }
}

function syncPopoverStatusPill() {
  if (!popoverStatusPill) return;
  const textEl = popoverStatusPill.querySelector?.('.gdu-auto-allow-status-pill-text');
  if (config.enabled) {
    popoverStatusPill.classList.remove('is-paused');
    if (textEl) textEl.textContent = tr('badge_active');
  } else {
    popoverStatusPill.classList.add('is-paused');
    if (textEl) textEl.textContent = tr('badge_paused');
  }
}

function updateWidgetUI(lastActionLabel) {
  syncPopoverStatusPill();
  if (!widgetRoot || !widgetText) return;
  const currentPolicy = config.enabled ? config.allowPolicy : 'paused';
  if (widgetRoot.getAttribute('data-ge-policy') !== currentPolicy) widgetRoot.setAttribute('data-ge-policy', currentPolicy);

  if (!config.enabled) {
    clearFlashTimer();
    widgetRoot.classList.remove('gdu-auto-allow-flash');
    widgetRoot.classList.add('gdu-auto-allow-paused');
    widgetText.textContent = tr('status_paused');
    return;
  }

  widgetRoot.classList.remove('gdu-auto-allow-paused');
  if (lastActionLabel) {
    widgetRoot.classList.add('gdu-auto-allow-flash');
    widgetText.textContent = tr('status_clicked', lastActionLabel, autoClickCount);
    clearFlashTimer();
    flashTimer = trackTimeout(() => {
      flashTimer = null;
      if (widgetRoot) {
        widgetRoot.classList.remove('gdu-auto-allow-flash');
        updateWidgetUI();
      }
    }, 2200);
  } else {
    const suffix = autoClickCount > 0 ? ` · ${autoClickCount}` : '';
    widgetText.textContent = tr('status_active', getPolicyShortName(), suffix);
  }
}

function recordAutoClick(label) {
  autoClickCount += 1;
  updateWidgetUI(label);
}

function closePopover() {
  if (popoverEl) {
    popoverEl.remove();
    popoverEl = null;
  }
  popoverStatusPill = null;
  if (widgetSettingsBtn) {
    widgetSettingsBtn.setAttribute('aria-expanded', 'false');
  }
}

function positionPopover(pop, anchor) {
  const rect = typeof anchor.getBoundingClientRect === 'function'
    ? anchor.getBoundingClientRect()
    : {left: 700, right: 900, top: 650, bottom: 686};
  const popRect = typeof pop.getBoundingClientRect === 'function' ? pop.getBoundingClientRect() : null;
  const popWidth = popRect && popRect.width > 0 ? popRect.width : 320;
  const popHeight = popRect && popRect.height > 0 ? popRect.height : 336;
  const vw = window.innerWidth || 1024;
  const vh = window.innerHeight || 768;
  const isFloating = Boolean(anchor.classList?.contains('gdu-auto-allow-floating'));
  const rawLeft = isFloating ? rect.right - popWidth : rect.left;
  const left = Math.max(12, Math.min(rawLeft, vw - popWidth - 12));
  const topAbove = rect.top - popHeight - 10;
  const topBelow = rect.bottom + 10;
  const rawTop = topAbove >= 12 ? topAbove : topBelow;
  const top = Math.max(12, Math.min(rawTop, vh - popHeight - 12));
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
}

function openPopover() {
  closePopover();
  const root = document.body || document.documentElement;
  if (!root || !widgetRoot || !widgetSettingsBtn) return;

  const pop = document.createElement('div');
  pop.id = POPOVER_ID;
  pop.className = 'gdu-auto-allow-popover';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', tr('panel_title'));

  const head = document.createElement('div');
  head.className = 'gdu-auto-allow-panel-head';
  const title = document.createElement('div');
  title.className = 'gdu-auto-allow-panel-title';
  title.textContent = tr('panel_title');
  const statusPill = document.createElement('button');
  statusPill.type = 'button';
  statusPill.className = 'gdu-auto-allow-status-pill';
  statusPill.title = tr('widget_tooltip');
  const pillDot = document.createElement('span');
  pillDot.className = 'gdu-auto-allow-status-pill-dot';
  const pillText = document.createElement('span');
  pillText.className = 'gdu-auto-allow-status-pill-text';
  statusPill.appendChild(pillDot);
  statusPill.appendChild(pillText);
  statusPill.addEventListener('click', ev => {
    ev.stopPropagation();
    saveConfigPatch({enabled: !config.enabled});
    if (config.enabled) scheduleScan();
  });
  popoverStatusPill = statusPill;
  syncPopoverStatusPill();
  head.appendChild(title);
  head.appendChild(statusPill);
  pop.appendChild(head);

  const policySection = document.createElement('div');
  policySection.className = 'gdu-auto-allow-section';
  const policyLabel = document.createElement('div');
  policyLabel.className = 'gdu-auto-allow-field-label';
  policyLabel.textContent = tr('panel_policy_label');
  policySection.appendChild(policyLabel);

  const seg = document.createElement('div');
  seg.className = 'gdu-auto-allow-segmented';
  const segButtons = [];
  const policies = [
    {value: 'always', label: tr('policy_always')},
    {value: 'session', label: tr('policy_session')},
    {value: 'once', label: tr('policy_once')},
  ];
  const syncPolicyButtons = () => {
    for (const item of segButtons) {
      if (item.value === config.allowPolicy) {
        item.el.classList.add('gdu-auto-allow-selected');
      } else {
        item.el.classList.remove('gdu-auto-allow-selected');
      }
    }
  };
  for (const p of policies) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'gdu-auto-allow-seg-btn';
    b.textContent = p.label;
    b.addEventListener('click', () => {
      saveConfigPatch({allowPolicy: p.value});
      syncPolicyButtons();
      if (config.enabled) scheduleScan();
    });
    segButtons.push({value: p.value, el: b});
    seg.appendChild(b);
  }
  syncPolicyButtons();
  policySection.appendChild(seg);
  pop.appendChild(policySection);

  const checksBox = document.createElement('div');
  checksBox.className = 'gdu-auto-allow-checks';
  const makeCheck = (key, labelKey) => {
    const lbl = document.createElement('label');
    lbl.className = 'gdu-auto-allow-check';
    const span = document.createElement('span');
    span.className = 'gdu-auto-allow-check-label';
    span.textContent = tr(labelKey);
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = Boolean(config[key]);
    input.addEventListener('change', () => {
      saveConfigPatch({[key]: input.checked});
      if (config.enabled && input.checked) scheduleScan();
    });
    const switchEl = document.createElement('span');
    switchEl.className = 'gdu-auto-allow-switch';
    switchEl.setAttribute('aria-hidden', 'true');
    lbl.appendChild(span);
    lbl.appendChild(input);
    lbl.appendChild(switchEl);
    return lbl;
  };
  checksBox.appendChild(makeCheck('autoStartTask', 'opt_task'));
  checksBox.appendChild(makeCheck('autoStartResearch', 'opt_research'));
  checksBox.appendChild(makeCheck('autoConfirmGeneral', 'opt_confirm'));
  checksBox.appendChild(makeCheck('autoNativeConfirm', 'opt_native_confirm'));
  pop.appendChild(checksBox);

  const kwWrap = document.createElement('div');
  kwWrap.className = 'gdu-auto-allow-section';
  const kwLabel = document.createElement('div');
  kwLabel.className = 'gdu-auto-allow-field-label';
  kwLabel.textContent = tr('custom_keywords_label');
  const kwInput = document.createElement('input');
  kwInput.type = 'text';
  kwInput.className = 'gdu-auto-allow-input';
  kwInput.value = config.customKeywords;
  kwInput.setAttribute('placeholder', tr('custom_keywords_placeholder'));
  const commitKeywords = () => {
    const nextKw = kwInput.value.trim();
    if (nextKw !== config.customKeywords) {
      saveConfigPatch({customKeywords: nextKw});
      if (config.enabled) scheduleScan();
    }
  };
  kwInput.addEventListener('change', commitKeywords);
  kwInput.addEventListener('blur', commitKeywords);
  kwWrap.appendChild(kwLabel);
  kwWrap.appendChild(kwInput);
  pop.appendChild(kwWrap);

  root.appendChild(pop);
  positionPopover(pop, widgetRoot);
  popoverEl = pop;
  widgetSettingsBtn.setAttribute('aria-expanded', 'true');
}

function getNextSibling(el) {
  if (!el) return null;
  if ('nextSibling' in el) return el.nextSibling;
  const parent = el.parentNode;
  if (!parent || !Array.isArray(parent.childNodes)) return null;
  const idx = parent.childNodes.indexOf(el);
  return idx >= 0 && idx + 1 < parent.childNodes.length ? parent.childNodes[idx + 1] : null;
}

function findInlineMountTarget() {
  if (typeof document.querySelector !== 'function') return null;
  const shareBtn =
    document.querySelector('.leading-actions-wrapper share-screen-button') ||
    document.querySelector('share-screen-button');
  if (shareBtn && shareBtn.parentElement) {
    return {mode: 'after', anchor: shareBtn, container: shareBtn.parentElement};
  }
  const folderBtn = document.querySelector('.leading-actions-wrapper connect-folder-button');
  if (folderBtn && folderBtn.parentElement) {
    return {mode: 'after', anchor: folderBtn, container: folderBtn.parentElement};
  }
  const leading = document.querySelector('.leading-actions-wrapper');
  if (leading) {
    return {mode: 'append', container: leading};
  }
  return null;
}

function ensureWidgetElement() {
  if (widgetRoot) return widgetRoot;

  const existing = typeof document.getElementById === 'function'
    ? document.getElementById(WIDGET_ID)
    : (typeof document.querySelector === 'function' ? document.querySelector(`#${WIDGET_ID}`) : null);
  if (existing) existing.remove();

  const root = document.createElement('div');
  root.id = WIDGET_ID;
  root.className = 'gdu-auto-allow-widget';

  const mainBtn = document.createElement('button');
  mainBtn.type = 'button';
  mainBtn.className = 'gdu-auto-allow-main-btn';
  mainBtn.title = tr('widget_tooltip');

  const dot = document.createElement('span');
  dot.className = 'gdu-auto-allow-dot';
  const textSpan = document.createElement('span');
  textSpan.className = 'gdu-auto-allow-text';

  mainBtn.appendChild(dot);
  mainBtn.appendChild(textSpan);

  mainBtn.addEventListener('click', ev => {
    ev.preventDefault();
    ev.stopPropagation();
    saveConfigPatch({enabled: !config.enabled});
    if (config.enabled) scheduleScan();
  });

  mainBtn.addEventListener('contextmenu', ev => {
    ev.preventDefault();
    ev.stopPropagation();
    const order = ['always', 'session', 'once'];
    const next = order[(order.indexOf(config.allowPolicy) + 1) % order.length];
    saveConfigPatch({allowPolicy: next});
    if (config.enabled) scheduleScan();
  });

  const settingsBtn = document.createElement('button');
  settingsBtn.type = 'button';
  settingsBtn.className = 'gdu-auto-allow-settings-btn';
  settingsBtn.title = tr('settings_btn_title');
  settingsBtn.setAttribute('aria-label', tr('settings_btn_title'));
  settingsBtn.setAttribute('aria-expanded', 'false');
  settingsBtn.appendChild(createSettingsIcon());
  settingsBtn.addEventListener('click', ev => {
    ev.preventDefault();
    ev.stopPropagation();
    if (popoverEl) closePopover();
    else openPopover();
  });

  root.appendChild(mainBtn);
  root.appendChild(settingsBtn);

  widgetRoot = root;
  widgetMainBtn = mainBtn;
  widgetText = textSpan;
  widgetSettingsBtn = settingsBtn;
  updateWidgetUI();
  return root;
}

function ensureWidget() {
  if (mountTimer) {
    clearTimeout(mountTimer);
    pendingTimers.delete(mountTimer);
    mountTimer = null;
  }
  if (!shouldShowWidget || disposed || !document.body) return;

  const target = findInlineMountTarget();
  if (target) {
    const root = ensureWidgetElement();
    if (root.classList.contains('gdu-auto-allow-floating')) {
      root.classList.remove('gdu-auto-allow-floating');
    }
    if (target.mode === 'after') {
      const expectedNext = getNextSibling(target.anchor);
      if (root.parentElement !== target.container || expectedNext !== root) {
        if (expectedNext && typeof target.container.insertBefore === 'function') {
          target.container.insertBefore(root, expectedNext);
        } else {
          target.container.appendChild(root);
        }
      }
    } else if (root.parentElement !== target.container) {
      target.container.appendChild(root);
    }
    return;
  }

  if (allowFloatingFallback) {
    const root = ensureWidgetElement();
    if (!root.classList.contains('gdu-auto-allow-floating')) {
      root.classList.add('gdu-auto-allow-floating');
    }
    if (root.parentElement !== document.body) {
      document.body.appendChild(root);
    }
  } else if (widgetRoot && isElementConnected(widgetRoot)) {
    closePopover();
    widgetRoot.remove();
  }
}

function scheduleMount() {
  if (!shouldShowWidget || disposed || mountTimer) return;
  mountTimer = trackTimeout(() => {
    mountTimer = null;
    ensureWidget();
  }, 150);
}

const onDocClick = ev => {
  if (!popoverEl) return;
  const target = ev && ev.target;
  if (popoverEl.contains?.(target) || widgetRoot?.contains?.(target)) return;
  closePopover();
};

const onDocKeydown = ev => {
  if (ev && ev.key === 'Escape' && popoverEl) {
    ev.preventDefault();
    closePopover();
  }
};

const onWinResize = () => {
  if (popoverEl) closePopover();
};

document.addEventListener?.('click', onDocClick, true);
document.addEventListener?.('keydown', onDocKeydown, true);
window.addEventListener?.('resize', onWinResize);

function start() {
  if (disposed) return;
  if (!document.body) {
    trackTimeout(start, 200);
    return;
  }

  ensureWidget();

  if (typeof MutationObserver === 'function') {
    observer = new MutationObserver(mutations => {
      if (disposed) return;
      let sawChildList = false;
      let sawAttribute = false;
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        const t = m.target;
        if (t && (widgetRoot?.contains?.(t) || popoverEl?.contains?.(t))) continue;
        if (m.type === 'childList' && m.addedNodes && m.addedNodes.length > 0) {
          sawChildList = true;
          for (let j = 0; j < m.addedNodes.length; j++) {
            collectShadowHostsFromNode(m.addedNodes[j]);
          }
        } else if (m.type === 'attributes') {
          sawAttribute = true;
        }
      }
      if (
        sawChildList &&
        (!widgetRoot || !isElementConnected(widgetRoot) || widgetRoot.classList.contains('gdu-auto-allow-floating'))
      ) {
        scheduleMount();
      }
      if (config.enabled && (sawChildList || sawAttribute)) scheduleScan();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'aria-disabled', 'class', 'hidden'],
    });
  }

  intervalId = setInterval(() => {
    if (disposed) return;
    if (config.enabled) scanAndAllow();
    if (!document.hidden) ensureWidget();
  }, SCAN_INTERVAL_MS);

  scheduleScan();
  geminiUserscript.log('started with policy:', config.allowPolicy, 'surface:', geminiUserscript.surface);
}

start();

return () => {
  disposed = true;
  if (observer) {
    observer.disconnect();
    observer = null;
  }
  if (intervalId) {
    clearInterval(intervalId);
    intervalId = null;
  }
  for (const t of pendingTimers) {
    clearTimeout(t);
  }
  pendingTimers.clear();
  shadowHosts.clear();
  shadowHostsInitialized = false;
  scanTimer = null;
  mountTimer = null;
  flashTimer = null;
  try {
    if (rawConfirm && window.confirm === wrappedConfirm) {
      window.confirm = rawConfirm;
    }
  } catch {}
  document.removeEventListener?.('click', onDocClick, true);
  document.removeEventListener?.('keydown', onDocKeydown, true);
  window.removeEventListener?.('resize', onWinResize);
  closePopover();
  if (widgetRoot) {
    widgetRoot.remove();
    widgetRoot = null;
    widgetMainBtn = null;
    widgetText = null;
    widgetSettingsBtn = null;
  }
  removeStyles();
};
