// @name Export Conversation
// @name:zh-CN 导出对话
// @name:zh-TW 匯出對話
// @description Export or copy the current Gemini conversation as Markdown, JSON, or plain text. Trigger from the conversation top-right menu (⋮) → Export conversation.
// @description:zh-CN 将当前 Gemini 对话导出或复制为 Markdown、JSON 或纯文本（支持代码块、表格、公式与思考过程）。入口位于对话右上角更多菜单（⋮）中。
// @description:zh-TW 將目前 Gemini 對話匯出或複製為 Markdown、JSON 或純文字（支援程式碼區塊、表格、公式與思考過程）。入口位於對話右上角更多選單（⋮）中。
// @target main

const PREFS_KEY = 'gemini-userscript:export-chat:prefs';
const MENU_ITEM_ID = 'gdu-export-menu-item';
const MODAL_ID = 'gdu-export-modal';
const TOAST_ID = 'gdu-export-toast';
const SVG_NS = 'http://www.w3.org/2000/svg';

const I18N = {
  btn_title: {
    zh_CN: '导出对话',
    zh_TW: '匯出對話',
    en: 'Export conversation',
  },
  menu_title: {
    zh_CN: '导出对话',
    zh_TW: '匯出對話',
    en: 'Export conversation',
  },
  btn_close: {
    zh_CN: '关闭',
    zh_TW: '關閉',
    en: 'Close',
  },
  btn_cancel: {
    zh_CN: '取消',
    zh_TW: '取消',
    en: 'Cancel',
  },
  btn_export: {
    zh_CN: '导出文件',
    zh_TW: '匯出檔案',
    en: 'Export file',
  },
  untitled: {
    zh_CN: '未命名对话',
    zh_TW: '未命名對話',
    en: 'Untitled conversation',
  },
  badge_turns: {
    zh_CN: '$1 轮对话',
    zh_TW: '$1 輪對話',
    en: '$1 turns',
  },
  badge_messages: {
    zh_CN: '$1 条消息',
    zh_TW: '$1 則訊息',
    en: '$1 messages',
  },
  badge_thoughts: {
    zh_CN: '$1 条思考',
    zh_TW: '$1 則思考',
    en: '$1 thoughts',
  },
  empty_notice: {
    zh_CN: '当前页面暂无可导出的对话',
    zh_TW: '目前頁面尚無可匯出的對話',
    en: 'No conversation found on this page',
  },
  scroll_hint: {
    zh_CN: '长对话如有更早历史未加载，请先滚动到顶部后再导出',
    zh_TW: '長對話若有較早歷史未載入，請先捲動至頂部後再匯出',
    en: 'For long chats, scroll to the top first if older messages are not loaded',
  },
  loading_history: {
    zh_CN: '正在加载完整对话历史（已加载 $1 轮）…',
    zh_TW: '正在載入完整對話歷史（已載入 $1 輪）…',
    en: 'Loading full conversation history ($1 turns loaded)...',
  },
  history_loaded: {
    zh_CN: '已自动加载全部 $1 轮对话',
    zh_TW: '已自動載入全部 $1 輪對話',
    en: 'Loaded all $1 turns',
  },
  section_format: {
    zh_CN: '导出格式',
    zh_TW: '匯出格式',
    en: 'Export format',
  },
  section_options: {
    zh_CN: '导出选项',
    zh_TW: '匯出選項',
    en: 'Options',
  },
  fmt_md_title: {
    zh_CN: 'Markdown',
    zh_TW: 'Markdown',
    en: 'Markdown',
  },
  fmt_md_desc: {
    zh_CN: '保留代码、表格与公式 (.md)',
    zh_TW: '保留程式碼、表格與公式 (.md)',
    en: 'Code, tables & math (.md)',
  },
  fmt_json_title: {
    zh_CN: 'JSON',
    zh_TW: 'JSON',
    en: 'JSON',
  },
  fmt_json_desc: {
    zh_CN: '结构化数据便于二次处理 (.json)',
    zh_TW: '結構化資料便於程式處理 (.json)',
    en: 'Structured data (.json)',
  },
  fmt_txt_title: {
    zh_CN: '纯文本',
    zh_TW: '純文字',
    en: 'Plain text',
  },
  fmt_txt_desc: {
    zh_CN: '简洁易读的文本排版 (.txt)',
    zh_TW: '簡潔易讀的文字排版 (.txt)',
    en: 'Clean readable text (.txt)',
  },
  opt_thoughts: {
    zh_CN: '包含思考过程',
    zh_TW: '包含思考過程',
    en: 'Include thinking process',
  },
  opt_thoughts_desc: {
    zh_CN: '导出模型的推理摘要与执行步骤',
    zh_TW: '匯出模型的推理摘要與執行步驟',
    en: 'Include model reasoning summaries and steps',
  },
  opt_meta: {
    zh_CN: '包含元数据头',
    zh_TW: '包含中繼資料標頭',
    en: 'Include metadata header',
  },
  opt_meta_desc: {
    zh_CN: '在文件顶部附加标题、导出时间、链接与轮次',
    zh_TW: '在檔案頂部附加標題、匯出時間、連結與輪次',
    en: 'Include title, timestamp, URL, and turn count',
  },
  filename_label: {
    zh_CN: '导出文件名',
    zh_TW: '匯出檔案名稱',
    en: 'Filename',
  },
  act_copy_md: {
    zh_CN: '复制 Markdown',
    zh_TW: '複製 Markdown',
    en: 'Copy Markdown',
  },
  act_copy_json: {
    zh_CN: '复制 JSON',
    zh_TW: '複製 JSON',
    en: 'Copy JSON',
  },
  act_copy_txt: {
    zh_CN: '复制纯文本',
    zh_TW: '複製純文字',
    en: 'Copy text',
  },
  label_user: {
    zh_CN: '用户',
    zh_TW: '使用者',
    en: 'User',
  },
  label_model: {
    zh_CN: 'Gemini',
    zh_TW: 'Gemini',
    en: 'Gemini',
  },
  label_thoughts: {
    zh_CN: '思考过程',
    zh_TW: '思考過程',
    en: 'Thinking process',
  },
  label_attachments: {
    zh_CN: '附件',
    zh_TW: '附件',
    en: 'Attachments',
  },
  meta_exported_at: {
    zh_CN: '导出时间',
    zh_TW: '匯出時間',
    en: 'Exported at',
  },
  meta_source: {
    zh_CN: '来源',
    zh_TW: '來源',
    en: 'Source',
  },
  meta_turns: {
    zh_CN: '轮次',
    zh_TW: '輪次',
    en: 'Turns',
  },
  toast_exported: {
    zh_CN: '已导出 $1',
    zh_TW: '已匯出 $1',
    en: 'Exported $1',
  },
  toast_copied: {
    zh_CN: '已复制到剪贴板',
    zh_TW: '已複製至剪貼簿',
    en: 'Copied to clipboard',
  },
  toast_copy_failed: {
    zh_CN: '复制失败，请重试',
    zh_TW: '複製失敗，請重試',
    en: 'Failed to copy to clipboard',
  },
  toast_export_failed: {
    zh_CN: '导出失败：$1',
    zh_TW: '匯出失敗：$1',
    en: 'Export failed: $1',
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
:root {
  --gdu-export-font: "Google Sans Flex", "Google Sans", "Helvetica Neue", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
.gdu-export-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 38px;
  padding: 8px;
  border: none;
  border-radius: 12px;
  background: transparent;
  color: var(--gem-sys-color--on-surface, #1f1f1f);
  font-family: var(--gdu-export-font);
  font-size: 13px;
  font-weight: 400;
  line-height: 21px;
  text-align: start;
  cursor: pointer;
  box-sizing: border-box;
  outline: none;
  transition: background-color 120ms cubic-bezier(0.2, 0, 0, 1);
}
.gdu-export-menu-item:hover,
.gdu-export-menu-item:focus-visible {
  background: color-mix(in srgb, var(--gem-sys-color--on-surface, #1f1f1f) 8%, transparent);
}
.gdu-export-menu-item:active {
  background: color-mix(in srgb, var(--gem-sys-color--on-surface, #1f1f1f) 12%, transparent);
}
.gdu-export-menu-item svg {
  width: 20px;
  height: 20px;
  fill: currentColor;
  flex-shrink: 0;
  pointer-events: none;
}
.gdu-export-menu-item span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
@keyframes gduExportFadeIn {
  from { opacity: 0; }
  to { opacity: 1; }
}
@keyframes gduExportScaleUp {
  from { opacity: 0; transform: scale(0.96) translateY(6px); }
  to { opacity: 1; transform: scale(1) translateY(0); }
}
.gdu-export-backdrop {
  position: fixed;
  inset: 0;
  z-index: 10000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(0, 0, 0, 0.42);
  backdrop-filter: blur(8px);
  font-family: var(--gdu-export-font);
  box-sizing: border-box;
  animation: gduExportFadeIn 150ms cubic-bezier(0.05, 0.7, 0.1, 1);
}
body.dark-theme .gdu-export-backdrop {
  background: rgba(0, 0, 0, 0.65);
}
.gdu-export-dialog {
  width: min(520px, calc(100vw - 32px));
  max-height: calc(100vh - 40px);
  border-radius: 28px;
  background: var(--gem-sys-color--surface, #ffffff);
  color: var(--gem-sys-color--on-surface, #1f1f1f);
  border: 1px solid color-mix(in srgb, var(--gem-sys-color--outline-variant, #c4c7c5) 75%, transparent);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.16), 0 4px 8px rgba(0, 0, 0, 0.08);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  box-sizing: border-box;
  font-family: var(--gdu-export-font);
  animation: gduExportScaleUp 220ms cubic-bezier(0.05, 0.7, 0.1, 1);
}
body.dark-theme .gdu-export-dialog {
  background: var(--gem-sys-color--surface-container, #1e1f20);
  border-color: color-mix(in srgb, var(--gem-sys-color--outline-variant, #444746) 80%, transparent);
  box-shadow: 0 16px 36px rgba(0, 0, 0, 0.48), 0 4px 10px rgba(0, 0, 0, 0.28);
}
.gdu-export-dialog * {
  box-sizing: border-box;
}
.gdu-export-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 18px 24px 16px;
  border-bottom: 1px solid color-mix(in srgb, var(--gem-sys-color--outline-variant, #c4c7c5) 45%, transparent);
  flex-shrink: 0;
}
.gdu-export-title-wrap {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}
.gdu-export-title-wrap svg {
  width: 22px;
  height: 22px;
  fill: var(--gem-sys-color--primary, #0b57d0);
  flex-shrink: 0;
}
.gdu-export-title {
  margin: 0;
  font-size: 18px;
  font-weight: 500;
  line-height: 1.3;
  color: var(--gem-sys-color--on-surface, #1f1f1f);
}
.gdu-export-close-btn {
  width: 36px;
  height: 36px;
  padding: 0;
  border: none;
  border-radius: 9999px;
  background: transparent;
  color: var(--gem-sys-color--on-surface-variant, #444746);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  transition: background-color 150ms ease, color 150ms ease;
}
.gdu-export-close-btn:hover {
  background: color-mix(in srgb, var(--gem-sys-color--on-surface, #1f1f1f) 8%, transparent);
  color: var(--gem-sys-color--on-surface, #1f1f1f);
}
.gdu-export-close-btn svg {
  width: 20px;
  height: 20px;
  fill: currentColor;
  pointer-events: none;
}
.gdu-export-body {
  padding: 20px 24px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.gdu-export-summary {
  padding: 14px 16px;
  border-radius: 16px;
  background: var(--gem-sys-color--surface-container-low, #f8fafd);
  border: 1px solid color-mix(in srgb, var(--gem-sys-color--outline-variant, #c4c7c5) 60%, transparent);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
body.dark-theme .gdu-export-summary {
  background: var(--gem-sys-color--surface-container-high, #282a2c);
}
.gdu-export-chat-title {
  font-size: 14px;
  font-weight: 500;
  line-height: 1.4;
  color: var(--gem-sys-color--on-surface, #1f1f1f);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.gdu-export-badges {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.gdu-export-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 10px;
  border-radius: 9999px;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1.5;
  background: var(--gem-sys-color--surface-container-high, #e9eef6);
  color: var(--gem-sys-color--on-surface-variant, #444746);
}
body.dark-theme .gdu-export-badge {
  background: var(--gem-sys-color--surface-container-highest, #333537);
}
.gdu-export-hint {
  margin-top: 2px;
  font-size: 12px;
  line-height: 1.45;
  padding: 8px 10px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--gem-sys-color--secondary-container, #c2e7ff) 50%, transparent);
  color: var(--gem-sys-color--on-secondary-container, #004a77);
}
.gdu-export-section-label {
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.4px;
  color: var(--gem-sys-color--primary, #0b57d0);
  margin-bottom: -8px;
  padding-inline-start: 2px;
}
.gdu-export-format-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 10px;
}
.gdu-export-format-card {
  padding: 12px 13px;
  border-radius: 16px;
  border: 1px solid color-mix(in srgb, var(--gem-sys-color--outline-variant, #c4c7c5) 75%, transparent);
  background: var(--gem-sys-color--surface-container-low, #f8fafd);
  color: var(--gem-sys-color--on-surface, #1f1f1f);
  text-align: start;
  font-family: inherit;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
  transition: border-color 150ms ease, background-color 150ms ease, transform 120ms ease;
}
body.dark-theme .gdu-export-format-card {
  background: var(--gem-sys-color--surface-container-high, #282a2c);
}
.gdu-export-format-card:hover:not(:disabled) {
  border-color: var(--gem-sys-color--primary, #0b57d0);
}
.gdu-export-format-card.gdu-export-selected {
  border-color: var(--gem-sys-color--primary, #0b57d0);
  background: color-mix(in srgb, var(--gem-sys-color--primary-container, #d3e3fd) 42%, var(--gem-sys-color--surface-container-low, #f8fafd));
}
body.dark-theme .gdu-export-format-card.gdu-export-selected {
  background: color-mix(in srgb, var(--gem-sys-color--primary-container, #0842a0) 38%, var(--gem-sys-color--surface-container-high, #282a2c));
}
.gdu-export-format-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--gem-sys-color--on-surface, #1f1f1f);
}
.gdu-export-format-card.gdu-export-selected .gdu-export-format-name {
  color: var(--gem-sys-color--primary, #0b57d0);
}
.gdu-export-format-desc {
  font-size: 11.5px;
  line-height: 1.35;
  color: var(--gem-sys-color--on-surface-variant, #444746);
}
.gdu-export-options {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.gdu-export-setting-item {
  background: var(--gem-sys-color--surface-container-low, #f8fafd);
  border: 1px solid color-mix(in srgb, var(--gem-sys-color--outline-variant, #c4c7c5) 65%, transparent);
  border-radius: 16px;
  padding: 12px 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  cursor: pointer;
  user-select: none;
}
body.dark-theme .gdu-export-setting-item {
  background: var(--gem-sys-color--surface-container-high, #282a2c);
}
.gdu-export-setting-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}
.gdu-export-setting-label {
  font-size: 13.5px;
  font-weight: 500;
  color: var(--gem-sys-color--on-surface, #1f1f1f);
}
.gdu-export-setting-sublabel {
  font-size: 11.5px;
  line-height: 1.35;
  color: var(--gem-sys-color--on-surface-variant, #444746);
}
.gdu-export-switch {
  position: relative;
  display: inline-block;
  width: 44px;
  height: 24px;
  flex-shrink: 0;
}
.gdu-export-switch input {
  opacity: 0;
  width: 0;
  height: 0;
  margin: 0;
  position: absolute;
}
.gdu-export-slider {
  position: absolute;
  inset: 0;
  cursor: pointer;
  border-radius: 9999px;
  background: var(--gem-sys-color--surface-container-highest, #dde3ea);
  border: 1px solid var(--gem-sys-color--outline-variant, #c4c7c5);
  transition: background-color 150ms cubic-bezier(0.2, 0, 0, 1), border-color 150ms cubic-bezier(0.2, 0, 0, 1);
}
.gdu-export-slider::before {
  content: "";
  position: absolute;
  width: 16px;
  height: 16px;
  left: 3px;
  bottom: 3px;
  border-radius: 9999px;
  background: var(--gem-sys-color--outline, #747775);
  transition: transform 150ms cubic-bezier(0.2, 0, 0, 1), background-color 150ms cubic-bezier(0.2, 0, 0, 1);
}
.gdu-export-switch input:checked + .gdu-export-slider {
  background: var(--gem-sys-color--primary, #0b57d0);
  border-color: transparent;
}
.gdu-export-switch input:checked + .gdu-export-slider::before {
  transform: translateX(20px);
  background: var(--gem-sys-color--on-primary, #ffffff);
}
.gdu-export-filename-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 2px 2px 0;
  font-size: 12px;
  color: var(--gem-sys-color--on-surface-variant, #444746);
}
.gdu-export-filename-val {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  padding: 3px 9px;
  border-radius: 8px;
  background: var(--gem-sys-color--surface-container, #f0f4f9);
  color: var(--gem-sys-color--on-surface, #1f1f1f);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 70%;
}
body.dark-theme .gdu-export-filename-val {
  background: var(--gem-sys-color--surface-container-highest, #333537);
}
.gdu-export-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 24px 18px;
  border-top: 1px solid color-mix(in srgb, var(--gem-sys-color--outline-variant, #c4c7c5) 45%, transparent);
  flex-shrink: 0;
  flex-wrap: wrap;
}
.gdu-export-footer-right {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-inline-start: auto;
}
.gdu-export-btn-secondary {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 16px;
  border-radius: 9999px;
  border: 1px solid var(--gem-sys-color--outline-variant, #c4c7c5);
  background: transparent;
  color: var(--gem-sys-color--primary, #0b57d0);
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 150ms ease;
}
.gdu-export-btn-secondary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--gem-sys-color--primary, #0b57d0) 8%, transparent);
}
.gdu-export-btn-secondary svg {
  width: 16px;
  height: 16px;
  fill: currentColor;
  pointer-events: none;
}
.gdu-export-btn-text {
  padding: 8px 16px;
  border-radius: 9999px;
  border: none;
  background: transparent;
  color: var(--gem-sys-color--on-surface-variant, #444746);
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 150ms ease, color 150ms ease;
}
.gdu-export-btn-text:hover {
  background: color-mix(in srgb, var(--gem-sys-color--on-surface, #1f1f1f) 8%, transparent);
  color: var(--gem-sys-color--on-surface, #1f1f1f);
}
.gdu-export-btn-primary {
  padding: 9px 22px;
  border-radius: 9999px;
  border: none;
  background: var(--gem-sys-color--primary, #0b57d0);
  color: var(--gem-sys-color--on-primary, #ffffff);
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: filter 150ms ease, opacity 150ms ease;
}
.gdu-export-btn-primary:hover:not(:disabled) {
  filter: brightness(0.92);
}
.gdu-export-btn-secondary:disabled,
.gdu-export-btn-primary:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}
.gdu-export-toast {
  position: fixed;
  left: 50%;
  bottom: 24px;
  transform: translateX(-50%);
  z-index: 10001;
  padding: 10px 18px;
  border-radius: 9999px;
  background: var(--gem-sys-color--on-surface, #1f1f1f);
  color: var(--gem-sys-color--surface, #ffffff);
  font-family: var(--gdu-export-font);
  font-size: 13px;
  font-weight: 500;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.24);
  pointer-events: none;
  max-width: calc(100vw - 32px);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
@media (max-width: 500px) {
  .gdu-export-format-grid {
    grid-template-columns: 1fr;
  }
  .gdu-export-dialog {
    border-radius: 22px;
  }
  .gdu-export-body {
    padding: 16px 18px;
  }
  .gdu-export-header,
  .gdu-export-footer {
    padding-inline: 18px;
  }
}
`;

const THOUGHT_SELECTOR = [
  'spark-thinking-steps',
  '.spark-thinking-container',
  'model-thoughts',
  '.thoughts-container',
  '.thoughts-wrapper',
  '.thoughts-content',
  '[data-test-id="thoughts-content"]',
].join(', ');

const NOISE_SELECTOR = [
  'script',
  'style',
  'noscript',
  'button',
  'mat-icon',
  'gem-icon',
  '.cdk-visually-hidden',
  '.sr-only',
  'tts-control',
  'message-actions',
  '.response-container-header',
  '.response-container-footer',
  '.code-block-decoration',
  '.buttons',
  'copy-button',
  THOUGHT_SELECTOR,
  'model-response-disclaimers',
].join(', ');

const THOUGHT_NOISE_SELECTOR = [
  'script',
  'style',
  'noscript',
  'button',
  'mat-icon',
  'gem-icon',
  '.step-marker',
  '.chevron-icon',
  '.cdk-visually-hidden',
  '.sr-only',
  'tts-control',
  'message-actions',
  '.code-block-decoration',
  '.buttons',
  'copy-button',
].join(', ');

function loadPrefs() {
  const defaults = {format: 'md', includeThoughts: true, includeMeta: true};
  try {
    const raw = window.localStorage?.getItem(PREFS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const fmt = parsed.format === 'json' || parsed.format === 'txt' ? parsed.format : 'md';
      return {
        format: fmt,
        includeThoughts: typeof parsed.includeThoughts === 'boolean' ? parsed.includeThoughts : true,
        includeMeta: typeof parsed.includeMeta === 'boolean' ? parsed.includeMeta : true,
      };
    }
  } catch {}
  return defaults;
}

function savePrefs(prefs) {
  try {
    window.localStorage?.setItem(PREFS_KEY, JSON.stringify({
      format: prefs.format === 'json' || prefs.format === 'txt' ? prefs.format : 'md',
      includeThoughts: Boolean(prefs.includeThoughts),
      includeMeta: Boolean(prefs.includeMeta),
    }));
  } catch {}
}

function matchesSelector(el, selector) {
  return Boolean(el && el.nodeType === 1 && typeof el.matches === 'function' && el.matches(selector));
}

function closestSelector(el, selector) {
  if (!el || el.nodeType !== 1 || typeof el.closest !== 'function') return null;
  return el.closest(selector);
}

function queryFirst(root, selectors) {
  if (!root || typeof root.querySelector !== 'function') return null;
  for (const sel of selectors) {
    try {
      const hit = root.querySelector(sel);
      if (hit) return hit;
    } catch {}
  }
  return null;
}

function getCleanText(node) {
  if (!node) return '';
  return String(node.textContent || '').replace(/\u00a0/g, ' ');
}

function computeFence(text, minLen = 3) {
  let maxRun = 0;
  const matches = String(text || '').match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxRun) maxRun = m.length;
    }
  }
  return '`'.repeat(Math.max(minLen, maxRun + 1));
}

function extractMathTex(el) {
  if (!el) return '';
  const dataMath = typeof el.getAttribute === 'function' ? el.getAttribute('data-math') : '';
  if (dataMath && dataMath.trim()) return dataMath.trim();
  const ann = typeof el.querySelector === 'function'
    ? el.querySelector('annotation[encoding="application/x-tex"], annotation')
    : null;
  if (ann && ann.textContent && ann.textContent.trim()) {
    return ann.textContent.trim();
  }
  return getCleanText(el).trim();
}

function extractCodeBlock(el) {
  let lang = '';
  const deco = typeof el.querySelector === 'function'
    ? el.querySelector('.code-block-decoration span, .code-block-decoration')
    : null;
  if (deco) {
    const rawLang = getCleanText(deco).trim().split(/\s+/)[0] || '';
    if (rawLang && !/^(copy|复制|複製)$/i.test(rawLang)) {
      lang = rawLang.toLowerCase();
    }
  }
  const codeEl = typeof el.querySelector === 'function' ? el.querySelector('pre code, code') : null;
  if (!lang && codeEl && typeof codeEl.className === 'string') {
    const m = /language-([A-Za-z0-9_+-]+)/.exec(codeEl.className);
    if (m) lang = m[1].toLowerCase();
  }
  const sourceEl = codeEl || (typeof el.querySelector === 'function' ? el.querySelector('pre') : null) || el;
  let code = getCleanText(sourceEl).replace(/\r\n/g, '\n');
  if (code.endsWith('\n')) code = code.slice(0, -1);
  return {lang, code};
}

function escapeTableCell(text) {
  return String(text || '')
    .trim()
    .replace(/\r?\n+/g, '<br>')
    .replace(/\|/g, '\\|');
}

function tableToMarkdown(el, ctx) {
  const tableEl = (el.tagName && el.tagName.toLowerCase() === 'table')
    ? el
    : (typeof el.querySelector === 'function' ? el.querySelector('table') : null);
  if (!tableEl || typeof tableEl.querySelectorAll !== 'function') return '';
  const rows = [...tableEl.querySelectorAll('tr')];
  if (rows.length === 0) return '';

  const matrix = [];
  for (const row of rows) {
    const cells = [...(row.querySelectorAll ? row.querySelectorAll('th, td') : [])];
    if (cells.length === 0) continue;
    matrix.push(cells.map(cell => {
      const inner = childrenToMarkdown(cell, {...ctx, inTable: true});
      return escapeTableCell(inner);
    }));
  }
  if (matrix.length === 0) return '';

  const colCount = matrix.reduce((max, r) => Math.max(max, r.length), 0);
  if (colCount === 0) return '';

  const padRow = row => {
    const out = row.slice();
    while (out.length < colCount) out.push('');
    return `| ${out.join(' | ')} |`;
  };

  const lines = [padRow(matrix[0]), `| ${Array(colCount).fill('---').join(' | ')} |`];
  for (let i = 1; i < matrix.length; i++) {
    lines.push(padRow(matrix[i]));
  }
  return `\n\n${lines.join('\n')}\n\n`;
}

function listToMarkdown(el, ordered, ctx) {
  const items = [];
  const listDepth = ctx.listDepth || 0;
  const indent = '  '.repeat(listDepth);
  const startAttr = ordered && typeof el.getAttribute === 'function' ? Number(el.getAttribute('start')) : 1;
  let index = Number.isInteger(startAttr) && startAttr > 0 ? startAttr : 1;

  for (const child of el.childNodes || []) {
    if (child.nodeType !== 1 || !child.tagName || child.tagName.toLowerCase() !== 'li') continue;
    const prefix = ordered ? `${index}. ` : '- ';
    index++;
    const raw = childrenToMarkdown(child, {...ctx, listDepth: listDepth + 1}).trim();
    if (!raw) continue;
    const lines = raw.split('\n');
    const first = `${indent}${prefix}${lines[0]}`;
    const rest = lines.slice(1).map(l => (l ? `${indent}  ${l}` : '')).join('\n');
    items.push(rest ? `${first}\n${rest}` : first);
  }
  if (items.length === 0) return '';
  return listDepth === 0 ? `\n\n${items.join('\n')}\n\n` : `\n${items.join('\n')}`;
}

function isSafeHref(href) {
  if (!href || typeof href !== 'string') return false;
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith('#') || /^javascript:/i.test(trimmed)) return false;
  return /^(https?:|mailto:|\/)/i.test(trimmed);
}

function isMeaningfulImage(el) {
  const src = typeof el.getAttribute === 'function' ? (el.getAttribute('src') || '').trim() : '';
  if (!src || /^data:image\/svg\+xml/i.test(src)) return false;
  const w = Number(el.getAttribute?.('width') || el.width || 0);
  const h = Number(el.getAttribute?.('height') || el.height || 0);
  if ((w > 0 && w <= 24) || (h > 0 && h <= 24)) return false;
  return true;
}

function childrenToMarkdown(el, ctx) {
  let out = '';
  for (const child of el.childNodes || []) {
    out += nodeToMarkdown(child, ctx);
  }
  return out;
}

function nodeToMarkdown(node, ctx = {}) {
  if (!node) return '';
  if (node.nodeType === 3) {
    return String(node.nodeValue ?? node.textContent ?? '').replace(/\u00a0/g, ' ');
  }
  if (node.nodeType !== 1) return '';

  const noiseSel = ctx.allowThoughts ? THOUGHT_NOISE_SELECTOR : NOISE_SELECTOR;
  if (matchesSelector(node, noiseSel)) return '';

  const tag = String(node.tagName || '').toLowerCase();

  if (matchesSelector(node, '.math-block, .math-inline, .katex-display, .katex, [data-math]')) {
    const tex = extractMathTex(node);
    if (!tex) return '';
    const isBlock = matchesSelector(node, '.math-block, .katex-display') ||
      Boolean(typeof node.querySelector === 'function' && node.querySelector('.katex-display'));
    return isBlock ? `\n\n$$\n${tex}\n$$\n\n` : `$${tex}$`;
  }

  if (tag === 'code-block' || (tag === 'pre' && !closestSelector(node, 'code-block'))) {
    const {lang, code} = extractCodeBlock(node);
    const fence = computeFence(code, 3);
    return `\n\n${fence}${lang}\n${code}\n${fence}\n\n`;
  }

  if (tag === 'table-block' || (tag === 'table' && !closestSelector(node, 'table-block'))) {
    return tableToMarkdown(node, ctx);
  }

  if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag.slice(1));
    const inner = childrenToMarkdown(node, ctx).trim().replace(/\n+/g, ' ');
    return inner ? `\n\n${'#'.repeat(level)} ${inner}\n\n` : '';
  }

  if (tag === 'p') {
    const inner = childrenToMarkdown(node, ctx).trim();
    return inner ? `\n\n${inner}\n\n` : '';
  }

  if (tag === 'br') {
    return ctx.inTable ? '<br>' : '\n';
  }

  if (tag === 'hr') {
    return '\n\n---\n\n';
  }

  if (tag === 'blockquote') {
    const inner = normalizeMarkdown(childrenToMarkdown(node, ctx));
    if (!inner) return '';
    const quoted = inner.split('\n').map(line => (line ? `> ${line}` : '>')).join('\n');
    return `\n\n${quoted}\n\n`;
  }

  if (tag === 'ul') return listToMarkdown(node, false, ctx);
  if (tag === 'ol') return listToMarkdown(node, true, ctx);

  if (tag === 'strong' || tag === 'b') {
    const inner = childrenToMarkdown(node, ctx).trim();
    return inner ? `**${inner}**` : '';
  }

  if (tag === 'em' || tag === 'i') {
    const inner = childrenToMarkdown(node, ctx).trim();
    return inner ? `*${inner}*` : '';
  }

  if (tag === 'del' || tag === 's') {
    const inner = childrenToMarkdown(node, ctx).trim();
    return inner ? `~~${inner}~~` : '';
  }

  if (tag === 'code') {
    const text = getCleanText(node);
    if (!text) return '';
    const fence = computeFence(text, 1);
    const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
    return `${fence}${pad}${text}${pad}${fence}`;
  }

  if (tag === 'a') {
    const href = typeof node.getAttribute === 'function' ? node.getAttribute('href') : '';
    const text = childrenToMarkdown(node, ctx).trim().replace(/\s+/g, ' ');
    if (isSafeHref(href)) {
      return `[${text || href}](${href})`;
    }
    return text;
  }

  if (tag === 'img') {
    if (!isMeaningfulImage(node)) return '';
    const src = node.getAttribute('src') || '';
    const alt = (node.getAttribute('alt') || 'image').replace(/[\[\]]/g, '');
    return `![${alt}](${src})`;
  }

  return childrenToMarkdown(node, ctx);
}

function normalizeMarkdown(raw) {
  const normalized = String(raw || '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const out = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let blankRun = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // A list item can begin with a code block: its first fence shares the marker's line.
    const fenceMatch = line.match(/^[ \t]*(?:(?:[-+*]|\d+[.)])[ \t]+)?(`{3,}|~{3,})/);
    if (!inFence && fenceMatch) {
      inFence = true;
      fenceChar = fenceMatch[1][0];
      fenceLen = fenceMatch[1].length;
      blankRun = 0;
      out.push(line.replace(/[ \t]+$/, ''));
      continue;
    }
    if (inFence) {
      out.push(line);
      const closeMatch = line.match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    const trimmed = line.replace(/[ \t]+$/, '');
    if (trimmed === '') {
      blankRun++;
      if (blankRun <= 1) out.push('');
    } else {
      blankRun = 0;
      out.push(trimmed);
    }
  }
  return out.join('\n').trim();
}

function stripLeadingUserPrefix(text) {
  return String(text || '').replace(/^(You said|你说|你說)\s*[:：]?\s*\n/i, '').trim();
}

function extractUserMessage(el) {
  const lines = typeof el.querySelectorAll === 'function' ? [...el.querySelectorAll('.query-text-line')] : [];
  let text = '';
  let fromFallbackRoot = false;
  if (lines.length > 0) {
    text = lines.map(l => getCleanText(l).trimEnd()).join('\n').trim();
  } else {
    const qt = typeof el.querySelector === 'function' ? el.querySelector('.query-text') : null;
    if (qt) {
      text = normalizeMarkdown(nodeToMarkdown(qt));
    } else {
      text = normalizeMarkdown(nodeToMarkdown(el));
      fromFallbackRoot = true;
    }
  }
  if (fromFallbackRoot) {
    text = stripLeadingUserPrefix(text);
  }

  const attachments = [];
  const seenAtt = new Set();
  if (typeof el.querySelectorAll === 'function') {
    const fileEls = el.querySelectorAll('[data-test-id="file-name"], .file-name, .uploader-file-preview-container .file-title');
    for (const f of fileEls) {
      const name = getCleanText(f).trim();
      if (name && !seenAtt.has(name)) {
        seenAtt.add(name);
        attachments.push(name);
      }
    }
    const imgs = el.querySelectorAll('img');
    for (const img of imgs) {
      if (!isMeaningfulImage(img)) continue;
      const label = (img.getAttribute?.('alt') || '').trim() || 'image';
      if (!seenAtt.has(label)) {
        seenAtt.add(label);
        attachments.push(label);
      }
    }
  }

  return {
    role: 'user',
    markdown: text,
    text,
    thoughts: '',
    attachments,
  };
}

function collectNonNested(root, selector, excludeSelector) {
  if (!root || typeof root.querySelectorAll !== 'function') return [];
  const all = [...root.querySelectorAll(selector)];
  return all.filter(el => {
    if (excludeSelector && closestSelector(el, excludeSelector)) return false;
    let p = el.parentElement;
    while (p && p !== root) {
      if (matchesSelector(p, selector)) return false;
      p = p.parentElement;
    }
    return true;
  });
}

function extractSparkThinking(el) {
  const parts = [];
  const headerEl = typeof el.querySelector === 'function' ? el.querySelector('.thinking-header') : null;
  if (headerEl) {
    const headerText = normalizeMarkdown(nodeToMarkdown(headerEl, {allowThoughts: true})).replace(/\s+/g, ' ').trim();
    if (headerText) parts.push(`**${headerText}**`);
  }

  const rows = typeof el.querySelectorAll === 'function' ? [...el.querySelectorAll('.step-row')] : [];
  if (rows.length > 0) {
    const lines = [];
    for (const row of rows) {
      const textParts = [];
      const stepTextEl = typeof row.querySelector === 'function' ? row.querySelector('.step-text') : null;
      const subagentEl = typeof row.querySelector === 'function' ? row.querySelector('.subagent-description') : null;
      if (stepTextEl) {
        const s = normalizeMarkdown(nodeToMarkdown(stepTextEl, {allowThoughts: true})).replace(/\s+/g, ' ').trim();
        if (s) textParts.push(s);
      }
      if (subagentEl) {
        const sub = normalizeMarkdown(nodeToMarkdown(subagentEl, {allowThoughts: true})).replace(/\s+/g, ' ').trim();
        if (sub) textParts.push(sub);
      }
      if (textParts.length === 0) {
        const fallback = normalizeMarkdown(nodeToMarkdown(row, {allowThoughts: true})).replace(/\s+/g, ' ').trim();
        if (fallback) textParts.push(fallback);
      }
      const line = textParts.join(' — ').trim();
      if (line) lines.push(`- ${line}`);
    }
    if (lines.length > 0) parts.push(lines.join('\n'));
  } else if (typeof el.querySelector === 'function') {
    const inner = el.querySelector('.markdown, message-content');
    if (inner) {
      const md = normalizeMarkdown(nodeToMarkdown(inner, {allowThoughts: true}));
      if (md) parts.push(md);
    }
  }

  return parts.join('\n\n').trim();
}

function extractModelMessage(el) {
  const thoughtParts = [];
  const thoughtEls = collectNonNested(el, THOUGHT_SELECTOR);
  for (const tEl of thoughtEls) {
    if (matchesSelector(tEl, 'spark-thinking-steps, .spark-thinking-container')) {
      const sparkMd = extractSparkThinking(tEl);
      if (sparkMd) thoughtParts.push(sparkMd);
      continue;
    }
    const innerTarget = (typeof tEl.querySelector === 'function' &&
      tEl.querySelector('.thoughts-content, .markdown, message-content')) || tEl;
    const md = normalizeMarkdown(nodeToMarkdown(innerTarget, {allowThoughts: true}));
    if (md) thoughtParts.push(md);
  }
  const thoughts = thoughtParts.join('\n\n').trim();

  let bodyEls = collectNonNested(el, 'message-content .markdown', THOUGHT_SELECTOR);
  if (bodyEls.length === 0) {
    bodyEls = collectNonNested(el, 'message-content', THOUGHT_SELECTOR);
  }
  if (bodyEls.length === 0) {
    bodyEls = collectNonNested(el, '.response-container-content .markdown', THOUGHT_SELECTOR);
  }

  const mdParts = [];
  for (const bEl of bodyEls) {
    const md = normalizeMarkdown(nodeToMarkdown(bEl));
    if (md) mdParts.push(md);
  }
  const markdown = mdParts.join('\n\n').trim();

  return {
    role: 'model',
    markdown,
    text: markdown,
    thoughts,
    attachments: [],
  };
}

function extractMessages(doc) {
  const messages = [];
  const containers = typeof doc.querySelectorAll === 'function'
    ? [...doc.querySelectorAll('.conversation-container')]
    : [];

  const pushNode = node => {
    const tag = String(node.tagName || '').toLowerCase();
    const msg = tag === 'user-query' ? extractUserMessage(node) : extractModelMessage(node);
    if (msg.markdown || msg.thoughts || (msg.attachments && msg.attachments.length > 0)) {
      messages.push(msg);
    }
  };

  if (containers.length > 0) {
    for (const container of containers) {
      if (matchesSelector(container, 'pending-request') || closestSelector(container, 'pending-request')) {
        continue;
      }
      const nodes = typeof container.querySelectorAll === 'function'
        ? [...container.querySelectorAll('user-query, model-response')]
        : [];
      for (const n of nodes) pushNode(n);
    }
  }

  if (messages.length === 0 && typeof doc.querySelectorAll === 'function') {
    const fallbackNodes = [...doc.querySelectorAll('user-query, model-response')];
    for (const n of fallbackNodes) pushNode(n);
  }

  return messages;
}

function extractTitle(doc, messages = []) {
  const titleEl = queryFirst(doc, [
    '.conversation-title-container .conversation-title',
    '[data-test-id="conversation-title"]',
    'conversations-list .selected .conversation-title',
    '.conversation.selected .conversation-title',
  ]);
  if (titleEl) {
    const t = getCleanText(titleEl).trim();
    if (t) return t;
  }

  const rawDocTitle = String(doc.title || '').trim();
  if (rawDocTitle && !/^(Google\s+)?Gemini$/i.test(rawDocTitle)) {
    return rawDocTitle.replace(/\s*[-–|]\s*(Google\s+)?Gemini$/i, '').trim() || rawDocTitle;
  }

  const firstUser = messages.find(m => m.role === 'user' && m.markdown);
  if (firstUser) {
    const line = firstUser.markdown.split('\n')[0].trim();
    if (line) return line.slice(0, 40);
  }

  return tr('untitled');
}

function countTurns(messages) {
  let turns = 0;
  let openTurn = false;
  for (const m of messages) {
    if (m.role === 'user') {
      turns++;
      openTurn = true;
    } else if (!openTurn) {
      turns++;
      openTurn = false;
    } else {
      openTurn = false;
    }
  }
  return turns;
}

function collectConversation(doc = document) {
  const messages = extractMessages(doc);
  const title = extractTitle(doc, messages);
  const turnCount = countTurns(messages);
  return {
    title,
    url: String(window.location?.href || ''),
    exportedAt: new Date().toISOString(),
    turnCount,
    messageCount: messages.length,
    messages,
  };
}

function formatMarkdown(data, opts = {}) {
  const includeThoughts = opts.includeThoughts !== false;
  const includeMeta = opts.includeMeta !== false;
  const blocks = [];

  if (includeMeta) {
    const metaLines = [
      `# ${data.title}`,
      '',
      `- ${tr('meta_exported_at')}: ${data.exportedAt}`,
    ];
    if (data.url) metaLines.push(`- ${tr('meta_source')}: ${data.url}`);
    metaLines.push(`- ${tr('meta_turns')}: ${data.turnCount}`);
    metaLines.push('', '---');
    blocks.push(metaLines.join('\n'));
  }

  for (const msg of data.messages) {
    const heading = msg.role === 'user' ? `## ${tr('label_user')}` : `## ${tr('label_model')}`;
    const parts = [heading];

    if (msg.attachments && msg.attachments.length > 0) {
      parts.push(`> ${tr('label_attachments')}: ${msg.attachments.join(', ')}`);
    }
    if (includeThoughts && msg.thoughts) {
      parts.push(`<details>\n<summary>${tr('label_thoughts')}</summary>\n\n${msg.thoughts}\n\n</details>`);
    }
    if (msg.markdown) {
      parts.push(msg.markdown);
    }
    blocks.push(parts.join('\n\n'));
  }

  return `${blocks.join('\n\n')}\n`;
}

function formatJson(data, opts = {}) {
  const includeThoughts = opts.includeThoughts !== false;
  const includeMeta = opts.includeMeta !== false;
  const messages = data.messages.map(m => {
    const entry = {
      role: m.role,
      content: m.markdown,
    };
    if (includeThoughts && m.thoughts) {
      entry.thoughts = m.thoughts;
    }
    if (m.attachments && m.attachments.length > 0) {
      entry.attachments = m.attachments;
    }
    return entry;
  });
  const payload = includeMeta
    ? {
        title: data.title,
        url: data.url,
        exportedAt: data.exportedAt,
        turnCount: data.turnCount,
        messageCount: data.messageCount,
        messages,
      }
    : {messages};
  return `${JSON.stringify(payload, null, 2)}\n`;
}

function formatPlainText(data, opts = {}) {
  const includeThoughts = opts.includeThoughts !== false;
  const includeMeta = opts.includeMeta !== false;
  const lines = [];

  if (includeMeta) {
    lines.push(data.title);
    lines.push(`${tr('meta_exported_at')}: ${data.exportedAt}`);
    if (data.url) lines.push(`${tr('meta_source')}: ${data.url}`);
    lines.push('========================================');
    lines.push('');
  }

  for (let i = 0; i < data.messages.length; i++) {
    const msg = data.messages[i];
    const label = msg.role === 'user' ? tr('label_user') : tr('label_model');
    lines.push(`[${label}]`);
    if (msg.attachments && msg.attachments.length > 0) {
      lines.push(`${tr('label_attachments')}: ${msg.attachments.join(', ')}`);
    }
    if (includeThoughts && msg.thoughts) {
      lines.push(`[${tr('label_thoughts')}]`);
      lines.push(msg.thoughts);
      lines.push(`[/${tr('label_thoughts')}]`);
    }
    if (msg.text) {
      lines.push(msg.text);
    }
    if (i < data.messages.length - 1) {
      lines.push('');
      lines.push('----------------------------------------');
      lines.push('');
    }
  }

  return `${lines.join('\n')}\n`;
}

function buildFilename(title, ext) {
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  const cleaned = String(title || 'gemini-conversation')
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'gemini-conversation';
  return `${cleaned}-${stamp}.${ext}`;
}

async function copyToClipboard(text) {
  if (!text) return false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    (document.body || document.documentElement).appendChild(ta);
    ta.select();
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
    ta.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}

function createSvgPath(d) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  svg.appendChild(path);
  return svg;
}

function createDownloadIcon() {
  return createSvgPath('M5 20h14v-2H5v2zm7-18v11.17l3.59-3.58L17 11l-5 5-5-5 1.41-1.41L11 13.17V2h1z');
}

function createCloseIcon() {
  return createSvgPath('M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z');
}

function createCopyIcon() {
  return createSvgPath('M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z');
}

// Inject stylesheet
let removeStyles = () => {};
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

// Runtime state & resources to clean up on disable/reload
let prefs = loadPrefs();
let modalEl = null;
let toastEl = null;
let toastTimer = null;
let cancelHistoryLoad = null;
const pendingTimers = new Map();
const revokeTimers = new Set();
const objectUrls = new Set();

function trackTimeout(fn, delayMs) {
  const id = setTimeout(() => {
    pendingTimers.delete(id);
    fn();
  }, delayMs);
  pendingTimers.set(id, fn);
  return id;
}

function sleepCancelable(ms, isCancelled) {
  return new Promise(resolve => {
    if (isCancelled?.()) return resolve(true);
    const id = trackTimeout(() => resolve(Boolean(isCancelled?.())), ms);
    void id;
  });
}

const HISTORY_LOADER_SELECTOR =
  'mat-progress-bar, mat-progress-spinner, [role="progressbar"], .loading-history-spinner, bard-loading-indicator';
const HISTORY_LOADER_IGNORE_ANCESTOR =
  'user-query, model-response, bard-sidenav, side-navigation-content';

function findChatHistoryScroller(doc = document) {
  const direct = queryFirst(doc, [
    'infinite-scroller[data-test-id="chat-history-container"]',
    '#chat-history infinite-scroller',
    'chat-window infinite-scroller',
  ]);
  if (direct) return direct;

  if (typeof doc.querySelector === 'function') {
    try {
      const turn = doc.querySelector('user-query, model-response');
      const ancestor = turn ? closestSelector(turn, 'infinite-scroller') : null;
      if (ancestor) return ancestor;
    } catch {}
  }

  if (typeof doc.querySelectorAll === 'function') {
    try {
      for (const el of doc.querySelectorAll('infinite-scroller')) {
        if (el.querySelector?.('user-query, model-response')) return el;
      }
    } catch {}
  }

  return null;
}

function snapshotTurns(scroller) {
  const root = scroller && typeof scroller.querySelectorAll === 'function' ? scroller : document;
  const all = typeof root.querySelectorAll === 'function'
    ? [...root.querySelectorAll('user-query, model-response')]
    : [];
  const nodes = all.filter(n => !matchesSelector(n, 'pending-request') && !closestSelector(n, 'pending-request'));
  const roles = nodes.map(n => ({
    role: String(n.tagName || '').toLowerCase() === 'user-query' ? 'user' : 'model',
  }));
  return {count: nodes.length, firstNode: nodes[0] || null, turns: countTurns(roles)};
}

function hasHistoryLoader(scroller) {
  if (!scroller) return false;
  try {
    const parentScope = scroller.parentElement &&
      scroller.parentElement !== document.body &&
      scroller.parentElement !== document.documentElement
      ? scroller.parentElement
      : null;
    const scope = closestSelector(scroller, 'chat-window-content, chat-window') || parentScope || scroller;
    if (typeof scope.querySelectorAll === 'function') {
      for (const el of scope.querySelectorAll(HISTORY_LOADER_SELECTOR)) {
        if (!closestSelector(el, HISTORY_LOADER_IGNORE_ANCESTOR)) return true;
      }
      return false;
    }
    const hit = scope.querySelector?.(HISTORY_LOADER_SELECTOR);
    return Boolean(hit && !closestSelector(hit, HISTORY_LOADER_IGNORE_ANCESTOR));
  } catch {
    return false;
  }
}

async function waitForLoaderToClear(scroller, isCancelled, maxWaitMs = 2000) {
  const startedAt = Date.now();
  while (hasHistoryLoader(scroller)) {
    if (isCancelled?.()) return true;
    if (Date.now() - startedAt >= maxWaitMs) return false;
    if (await sleepCancelable(60, isCancelled)) return true;
  }
  return Boolean(isCancelled?.());
}

function dispatchScroll(scroller) {
  try {
    const ev = typeof Event === 'function' ? new Event('scroll') : {type: 'scroll'};
    scroller.dispatchEvent?.(ev);
  } catch {}
}

function waitForScrollerGrowth(scroller, before, isCancelled, timeoutMs, maxLoaderWaitMs) {
  return new Promise(resolve => {
    let settled = false;
    let mo = null;
    let pollTimer = null;
    let lastLoaderSeenAt = 0;
    const startedAt = Date.now();
    const finish = result => {
      if (settled) return;
      settled = true;
      if (mo) {
        try { mo.disconnect(); } catch {}
        mo = null;
      }
      if (pollTimer) {
        clearTimeout(pollTimer);
        pendingTimers.delete(pollTimer);
        pollTimer = null;
      }
      resolve(result);
    };
    const check = () => {
      if (settled) return;
      if (isCancelled?.()) return finish({grew: false, cancelled: true, timedOutWithLoader: false});
      const cur = snapshotTurns(scroller);
      if (cur.count > before.count || (cur.firstNode && cur.firstNode !== before.firstNode)) {
        return finish({grew: true, cancelled: false, timedOutWithLoader: false});
      }
      const now = Date.now();
      const loaderActive = hasHistoryLoader(scroller);
      if (loaderActive) lastLoaderSeenAt = now;
      const loaderGrace = loaderActive || (lastLoaderSeenAt > 0 && now - lastLoaderSeenAt < 450);
      const limit = loaderGrace ? maxLoaderWaitMs : timeoutMs;
      if (now - startedAt >= limit) {
        return finish({grew: false, cancelled: false, timedOutWithLoader: loaderActive});
      }
      if (pollTimer !== null) return;
      pollTimer = trackTimeout(() => {
        pollTimer = null;
        check();
      }, 60);
    };
    if (typeof MutationObserver === 'function') {
      try {
        mo = new MutationObserver(check);
        mo.observe(scroller, {childList: true, subtree: true});
      } catch {}
    }
    check();
  });
}

async function loadFullConversationHistory(scroller, opts = {}) {
  if (!scroller || !(Number(scroller.scrollHeight) > 0)) {
    return {pagesLoaded: 0, cancelled: false, timedOut: false};
  }
  const isCancelled = opts.isCancelled;
  const onProgress = opts.onProgress;
  const debounceWaitMs = opts.debounceWaitMs ?? 160;
  const pageTimeoutMs = opts.pageTimeoutMs ?? 1500;
  const retryTimeoutMs = opts.retryTimeoutMs ?? 900;
  const maxLoaderWaitMs = opts.maxLoaderWaitMs ?? 12000;
  const settleMs = opts.settleMs ?? 200;
  const maxPages = opts.maxPages ?? 100;

  const originalPath = location.pathname;
  const origScrollTop = Number(scroller.scrollTop) || 0;
  const origScrollHeight = Number(scroller.scrollHeight) || 0;
  let pagesLoaded = 0;
  let idleAttempts = 0;
  let timedOut = false;

  try {
    for (let page = 0; page < maxPages; page++) {
      if (isCancelled?.()) return {pagesLoaded, cancelled: true, timedOut: false};
      if (await waitForLoaderToClear(scroller, isCancelled, 2000)) {
        return {pagesLoaded, cancelled: true, timedOut: false};
      }
      const before = snapshotTurns(scroller);
      scroller.scrollTop = 0;
      dispatchScroll(scroller);

      if (debounceWaitMs > 0 && (await sleepCancelable(debounceWaitMs, isCancelled))) {
        return {pagesLoaded, cancelled: true, timedOut: false};
      }

      if (Number(scroller.scrollTop) > 0 && !hasHistoryLoader(scroller)) {
        scroller.scrollTop = 0;
        dispatchScroll(scroller);
        if (debounceWaitMs > 0 && (await sleepCancelable(debounceWaitMs, isCancelled))) {
          return {pagesLoaded, cancelled: true, timedOut: false};
        }
      }

      const immediate = snapshotTurns(scroller);
      let grew = immediate.count > before.count || (immediate.firstNode && immediate.firstNode !== before.firstNode);
      let timedOutWithLoader = false;
      if (!grew) {
        const timeoutMs = idleAttempts === 0 ? pageTimeoutMs : retryTimeoutMs;
        const waited = await waitForScrollerGrowth(scroller, before, isCancelled, timeoutMs, maxLoaderWaitMs);
        if (waited.cancelled) return {pagesLoaded, cancelled: true, timedOut: false};
        grew = waited.grew;
        timedOutWithLoader = Boolean(waited.timedOutWithLoader);
      }

      if (grew) {
        if (settleMs > 0 && (await sleepCancelable(settleMs, isCancelled))) {
          return {pagesLoaded, cancelled: true, timedOut: false};
        }
        if (await waitForLoaderToClear(scroller, isCancelled, 2000)) {
          return {pagesLoaded, cancelled: true, timedOut: false};
        }
        pagesLoaded++;
        idleAttempts = 0;
        timedOut = false;
        const after = snapshotTurns(scroller);
        onProgress?.({turns: after.turns, count: after.count, pagesLoaded});
        continue;
      }

      if (timedOutWithLoader) {
        timedOut = true;
        break;
      }

      if (idleAttempts === 0) {
        idleAttempts = 1;
        scroller.scrollTop = Math.min(80, Math.floor((Number(scroller.scrollHeight) || 0) * 0.1));
        dispatchScroll(scroller);
        if (await sleepCancelable(120, isCancelled)) {
          return {pagesLoaded, cancelled: true, timedOut: false};
        }
        continue;
      }

      break;
    }
    return {pagesLoaded, cancelled: false, timedOut};
  } finally {
    try {
      const delta = (Number(scroller.scrollHeight) || 0) - origScrollHeight;
      if (location.pathname === originalPath) {
        scroller.scrollTop = Math.max(0, origScrollTop + Math.max(0, delta));
      }
    } catch {}
  }
}

function clearToast() {
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  if (toastEl) {
    toastEl.remove();
    toastEl = null;
  }
}

function showToast(message) {
  clearToast();
  const root = document.body || document.documentElement;
  if (!root) return;
  const el = document.createElement('div');
  el.id = TOAST_ID;
  el.className = 'gdu-export-toast';
  el.setAttribute('role', 'status');
  el.textContent = message;
  root.appendChild(el);
  toastEl = el;
  toastTimer = setTimeout(() => {
    toastTimer = null;
    if (toastEl === el) {
      el.remove();
      toastEl = null;
    }
  }, 2500);
}

function downloadFile(content, filename, mime) {
  const blob = new Blob([content], {type: `${mime};charset=utf-8`});
  const url = URL.createObjectURL(blob);
  objectUrls.add(url);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  (document.body || document.documentElement).appendChild(a);
  a.click();
  a.remove();
  const t = setTimeout(() => {
    revokeTimers.delete(t);
    objectUrls.delete(url);
    try { URL.revokeObjectURL(url); } catch {}
  }, 10000);
  revokeTimers.add(t);
}

function closeModal() {
  if (cancelHistoryLoad) {
    cancelHistoryLoad();
    cancelHistoryLoad = null;
  }
  if (modalEl) {
    modalEl.remove();
    modalEl = null;
  }
}

function createSwitchRow(titleText, descText, checked, onChange) {
  const label = document.createElement('label');
  label.className = 'gdu-export-setting-item';

  const textBox = document.createElement('div');
  textBox.className = 'gdu-export-setting-text';
  const lbl = document.createElement('div');
  lbl.className = 'gdu-export-setting-label';
  lbl.textContent = titleText;
  const sub = document.createElement('div');
  sub.className = 'gdu-export-setting-sublabel';
  sub.textContent = descText;
  textBox.appendChild(lbl);
  textBox.appendChild(sub);

  const sw = document.createElement('span');
  sw.className = 'gdu-export-switch';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = Boolean(checked);
  input.addEventListener('change', () => onChange(input.checked));
  const slider = document.createElement('span');
  slider.className = 'gdu-export-slider';
  sw.appendChild(input);
  sw.appendChild(slider);

  label.appendChild(textBox);
  label.appendChild(sw);
  return {row: label, input};
}

function buildPayload(data, activePrefs) {
  if (activePrefs.format === 'json') {
    return {
      content: formatJson(data, activePrefs),
      mime: 'application/json',
      ext: 'json',
    };
  }
  if (activePrefs.format === 'txt') {
    return {
      content: formatPlainText(data, activePrefs),
      mime: 'text/plain',
      ext: 'txt',
    };
  }
  return {
    content: formatMarkdown(data, activePrefs),
    mime: 'text/markdown',
    ext: 'md',
  };
}

function openModal() {
  closeModal();
  const root = document.body || document.documentElement;
  if (!root) return;

  let data = collectConversation(document);
  let hasMessages = data.messageCount > 0;
  let thoughtCount = data.messages.filter(m => Boolean(m.thoughts)).length;

  const backdrop = document.createElement('div');
  backdrop.id = MODAL_ID;
  backdrop.className = 'gdu-export-backdrop';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute('aria-label', tr('menu_title'));
  backdrop.addEventListener('click', ev => {
    if (ev.target === backdrop) closeModal();
  });

  const dialog = document.createElement('div');
  dialog.className = 'gdu-export-dialog';

  // Header
  const header = document.createElement('div');
  header.className = 'gdu-export-header';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'gdu-export-title-wrap';
  titleWrap.appendChild(createDownloadIcon());
  const titleEl = document.createElement('h2');
  titleEl.className = 'gdu-export-title';
  titleEl.textContent = tr('menu_title');
  titleWrap.appendChild(titleEl);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'gdu-export-close-btn';
  closeBtn.setAttribute('aria-label', tr('btn_close'));
  closeBtn.title = tr('btn_close');
  closeBtn.appendChild(createCloseIcon());
  closeBtn.addEventListener('click', closeModal);

  header.appendChild(titleWrap);
  header.appendChild(closeBtn);

  // Body
  const body = document.createElement('div');
  body.className = 'gdu-export-body';

  // Conversation summary card
  const summary = document.createElement('div');
  summary.className = 'gdu-export-summary';

  const chatTitle = document.createElement('div');
  chatTitle.className = 'gdu-export-chat-title';
  chatTitle.textContent = data.title;
  chatTitle.title = data.title;
  summary.appendChild(chatTitle);

  const badges = document.createElement('div');
  badges.className = 'gdu-export-badges';
  const renderBadges = () => {
    while (badges.firstChild) badges.removeChild(badges.firstChild);
    if (hasMessages) {
      const addBadge = text => {
        const b = document.createElement('span');
        b.className = 'gdu-export-badge';
        b.textContent = text;
        badges.appendChild(b);
      };
      addBadge(tr('badge_turns', data.turnCount));
      addBadge(tr('badge_messages', data.messageCount));
      if (thoughtCount > 0) {
        addBadge(tr('badge_thoughts', thoughtCount));
      }
    } else {
      const emptyBadge = document.createElement('span');
      emptyBadge.className = 'gdu-export-badge';
      emptyBadge.textContent = tr('empty_notice');
      badges.appendChild(emptyBadge);
    }
  };
  renderBadges();
  summary.appendChild(badges);

  const historyStatusEl = document.createElement('div');
  historyStatusEl.className = 'gdu-export-hint';
  historyStatusEl.style.display = 'none';
  summary.appendChild(historyStatusEl);
  body.appendChild(summary);

  // Format selector cards
  const fmtLabel = document.createElement('div');
  fmtLabel.className = 'gdu-export-section-label';
  fmtLabel.textContent = tr('section_format');
  body.appendChild(fmtLabel);

  const fmtGrid = document.createElement('div');
  fmtGrid.className = 'gdu-export-format-grid';

  const formatDefs = [
    {id: 'md', titleKey: 'fmt_md_title', descKey: 'fmt_md_desc', copyKey: 'act_copy_md'},
    {id: 'json', titleKey: 'fmt_json_title', descKey: 'fmt_json_desc', copyKey: 'act_copy_json'},
    {id: 'txt', titleKey: 'fmt_txt_title', descKey: 'fmt_txt_desc', copyKey: 'act_copy_txt'},
  ];

  const filenameVal = document.createElement('span');
  filenameVal.className = 'gdu-export-filename-val';

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'gdu-export-btn-secondary';
  copyBtn.disabled = !hasMessages;
  copyBtn.appendChild(createCopyIcon());
  const copyLabelSpan = document.createElement('span');
  copyBtn.appendChild(copyLabelSpan);

  const fmtButtons = [];
  const syncFormatUi = () => {
    for (const item of fmtButtons) {
      if (item.id === prefs.format) {
        item.btn.classList.add('gdu-export-selected');
        item.btn.setAttribute('aria-pressed', 'true');
      } else {
        item.btn.classList.remove('gdu-export-selected');
        item.btn.setAttribute('aria-pressed', 'false');
      }
    }
    const def = formatDefs.find(f => f.id === prefs.format) || formatDefs[0];
    copyLabelSpan.textContent = tr(def.copyKey);
    const fname = buildFilename(data.title, def.id);
    filenameVal.textContent = fname;
    filenameVal.title = fname;
  };

  for (const def of formatDefs) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'gdu-export-format-card';
    card.setAttribute('data-format', def.id);
    const nameEl = document.createElement('span');
    nameEl.className = 'gdu-export-format-name';
    nameEl.textContent = tr(def.titleKey);
    const descEl = document.createElement('span');
    descEl.className = 'gdu-export-format-desc';
    descEl.textContent = tr(def.descKey);
    card.appendChild(nameEl);
    card.appendChild(descEl);
    card.addEventListener('click', () => {
      prefs = {...prefs, format: def.id};
      savePrefs(prefs);
      syncFormatUi();
    });
    fmtButtons.push({id: def.id, btn: card});
    fmtGrid.appendChild(card);
  }
  body.appendChild(fmtGrid);

  // Options switches
  const optLabel = document.createElement('div');
  optLabel.className = 'gdu-export-section-label';
  optLabel.textContent = tr('section_options');
  body.appendChild(optLabel);

  const optsBox = document.createElement('div');
  optsBox.className = 'gdu-export-options';
  const thoughtsRow = createSwitchRow(tr('opt_thoughts'), tr('opt_thoughts_desc'), prefs.includeThoughts, val => {
    prefs = {...prefs, includeThoughts: val};
    savePrefs(prefs);
  });
  const metaRow = createSwitchRow(tr('opt_meta'), tr('opt_meta_desc'), prefs.includeMeta, val => {
    prefs = {...prefs, includeMeta: val};
    savePrefs(prefs);
  });
  optsBox.appendChild(thoughtsRow.row);
  optsBox.appendChild(metaRow.row);
  body.appendChild(optsBox);

  const getActivePrefs = () => {
    const next = {
      format: prefs.format,
      includeThoughts: Boolean(thoughtsRow.input.checked),
      includeMeta: Boolean(metaRow.input.checked),
    };
    prefs = next;
    savePrefs(next);
    return next;
  };

  // Filename preview
  const filenameRow = document.createElement('div');
  filenameRow.className = 'gdu-export-filename-row';
  const filenameLbl = document.createElement('span');
  filenameLbl.textContent = tr('filename_label');
  filenameRow.appendChild(filenameLbl);
  filenameRow.appendChild(filenameVal);
  body.appendChild(filenameRow);

  // Footer
  const footer = document.createElement('div');
  footer.className = 'gdu-export-footer';

  const openedPathname = location.pathname;
  function getLatestData() {
    if (location.pathname === openedPathname && typeof collectConversation === 'function') {
      try {
        const fresh = collectConversation();
        if (fresh && Array.isArray(fresh.messages) && fresh.messages.length > 0) {
          return fresh;
        }
      } catch {}
    }
    return data;
  }

  copyBtn.addEventListener('click', async () => {
    const latest = getLatestData();
    const payload = buildPayload(latest, getActivePrefs());
    const ok = await copyToClipboard(payload.content);
    closeModal();
    showToast(ok ? tr('toast_copied') : tr('toast_copy_failed'));
  });

  const footerRight = document.createElement('div');
  footerRight.className = 'gdu-export-footer-right';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'gdu-export-btn-text';
  cancelBtn.textContent = tr('btn_cancel');
  cancelBtn.addEventListener('click', closeModal);

  const exportBtn = document.createElement('button');
  exportBtn.type = 'button';
  exportBtn.className = 'gdu-export-btn-primary';
  exportBtn.textContent = tr('btn_export');
  exportBtn.disabled = !hasMessages;
  exportBtn.addEventListener('click', () => {
    try {
      const latest = getLatestData();
      const payload = buildPayload(latest, getActivePrefs());
      const filename = buildFilename(latest.title, payload.ext);
      downloadFile(payload.content, filename, payload.mime);
      closeModal();
      showToast(tr('toast_exported', filename));
    } catch (err) {
      showToast(tr('toast_export_failed', err && err.message ? err.message : String(err)));
    }
  });

  footerRight.appendChild(cancelBtn);
  footerRight.appendChild(exportBtn);
  footer.appendChild(copyBtn);
  footer.appendChild(footerRight);

  dialog.appendChild(header);
  dialog.appendChild(body);
  dialog.appendChild(footer);
  backdrop.appendChild(dialog);
  syncFormatUi();

  const refreshSummaryAndButtons = (nextData, isLoading) => {
    data = nextData;
    hasMessages = data.messageCount > 0;
    thoughtCount = data.messages.filter(m => Boolean(m.thoughts)).length;
    chatTitle.textContent = data.title;
    chatTitle.title = data.title;
    renderBadges();
    const def = formatDefs.find(f => f.id === prefs.format) || formatDefs[0];
    const fname = buildFilename(data.title, def.id);
    filenameVal.textContent = fname;
    filenameVal.title = fname;
    copyBtn.disabled = !hasMessages || Boolean(isLoading);
    exportBtn.disabled = !hasMessages || Boolean(isLoading);
  };

  root.appendChild(backdrop);
  modalEl = backdrop;

  const scroller = findChatHistoryScroller(document);
  if (hasMessages && scroller && Number(scroller.scrollHeight) > 0) {
    let cancelled = false;
    cancelHistoryLoad = () => { cancelled = true; };
    historyStatusEl.textContent = tr('loading_history', data.turnCount);
    historyStatusEl.style.display = 'block';
    copyBtn.disabled = true;
    exportBtn.disabled = true;

    const isCancelled = () => {
      if (disposed || cancelled || modalEl !== backdrop) return true;
      if (location.pathname === openedPathname) return false;
      closeModal();
      return true;
    };
    loadFullConversationHistory(scroller, {
      isCancelled,
      onProgress: p => {
        if (!cancelled && modalEl === backdrop) {
          historyStatusEl.textContent = tr('loading_history', p.turns);
        }
      },
    }).then(res => {
      if (isCancelled()) return;
      cancelHistoryLoad = null;
      const fullData = collectConversation(document);
      refreshSummaryAndButtons(fullData, false);
      if (res.timedOut) {
        historyStatusEl.textContent = tr('scroll_hint');
        historyStatusEl.style.display = 'block';
      } else if (res.pagesLoaded > 0) {
        historyStatusEl.textContent = tr('history_loaded', fullData.turnCount);
        historyStatusEl.style.display = 'block';
      } else {
        historyStatusEl.style.display = 'none';
      }
    }).catch(() => {
      if (isCancelled()) return;
      cancelHistoryLoad = null;
      refreshSummaryAndButtons(collectConversation(document), false);
      historyStatusEl.style.display = 'none';
    });
  }
}

function closeNativeConversationMenu(menu) {
  try {
    const popover = typeof menu.closest === 'function' ? menu.closest('.cdk-overlay-popover') : null;
    const backdrop = (popover && typeof popover.querySelector === 'function' && popover.querySelector('.cdk-overlay-backdrop')) ||
      (typeof document.querySelector === 'function' && document.querySelector('.cdk-overlay-backdrop'));
    if (backdrop && typeof backdrop.click === 'function') {
      backdrop.click();
      return;
    }
  } catch {}

  try {
    const iconHost = typeof menu.closest === 'function' ? menu.closest('conversation-actions-icon') : null;
    const triggerBtn = iconHost && typeof iconHost.querySelector === 'function'
      ? iconHost.querySelector('button:not([role="menuitem"])')
      : null;
    if (triggerBtn && triggerBtn !== menu && !menu.contains?.(triggerBtn) && typeof triggerBtn.click === 'function') {
      triggerBtn.click();
    }
  } catch {}
}

function injectMenuItems() {
  if (typeof document.querySelectorAll !== 'function') return;
  const menus = document.querySelectorAll(
    'conversation-actions-icon gem-menu.conversation-actions-gem-menu, top-bar-actions gem-menu[role="menu"]'
  );
  for (const menu of menus) {
    if (typeof menu.querySelector === 'function' && menu.querySelector(`.${MENU_ITEM_ID}, #${MENU_ITEM_ID}`)) {
      continue;
    }
    const item = document.createElement('button');
    item.type = 'button';
    item.id = MENU_ITEM_ID;
    item.className = MENU_ITEM_ID;
    item.setAttribute('role', 'menuitem');
    item.appendChild(createDownloadIcon());
    const span = document.createElement('span');
    span.textContent = tr('btn_title');
    item.appendChild(span);
    item.addEventListener('click', ev => {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      closeNativeConversationMenu(menu);
      openModal();
    });

    const deleteItem = typeof menu.querySelector === 'function'
      ? menu.querySelector('gem-menu-item[data-test-id="delete-button"]')
      : null;
    if (deleteItem && typeof menu.insertBefore === 'function') {
      menu.insertBefore(item, deleteItem);
    } else {
      menu.appendChild(item);
    }
  }
}

function removeInjectedMenuItems() {
  if (typeof document.querySelectorAll !== 'function') return;
  const items = document.querySelectorAll(`.${MENU_ITEM_ID}, #${MENU_ITEM_ID}`);
  for (const item of items) {
    item.remove();
  }
}

const onDocKeydown = ev => {
  if (ev && ev.key === 'Escape' && modalEl) {
    ev.preventDefault();
    ev.stopPropagation();
    closeModal();
  }
};

document.addEventListener?.('keydown', onDocKeydown, true);

injectMenuItems();

const IGNORED_MUTATION_CONTAINERS =
  '#gdu-export-modal, #gdu-export-toast, model-response, message-content, spark-thinking-steps, thinking-dots-animation, user-query';
let observer = null;
let menuInjectTimer = null;
let disposed = false;

function scheduleInjectMenuItems() {
  if (disposed || menuInjectTimer) return;
  menuInjectTimer = setTimeout(() => {
    menuInjectTimer = null;
    if (!disposed) injectMenuItems();
  }, 80);
}

function hasRelevantMenuMutation(mutations) {
  if (!Array.isArray(mutations)) return true;
  for (let i = 0; i < mutations.length; i++) {
    const m = mutations[i];
    if (!m || !m.addedNodes || m.addedNodes.length === 0) continue;
    const target = m.target && m.target.nodeType === 1 ? m.target : m.target?.parentElement;
    if (target && typeof target.closest === 'function') {
      try {
        if (target.closest(IGNORED_MUTATION_CONTAINERS)) continue;
      } catch {}
    }
    for (let j = 0; j < m.addedNodes.length; j++) {
      if (m.addedNodes[j]?.nodeType === 1) return true;
    }
  }
  return false;
}

const observeTarget = document.body || document.documentElement;
if (typeof MutationObserver === 'function' && observeTarget) {
  observer = new MutationObserver(mutations => {
    if (hasRelevantMenuMutation(mutations)) {
      scheduleInjectMenuItems();
    }
  });
  observer.observe(observeTarget, {childList: true, subtree: true});
}

geminiUserscript.log('mounted conversation export menu integration');

return () => {
  disposed = true;
  if (cancelHistoryLoad) {
    cancelHistoryLoad();
    cancelHistoryLoad = null;
  }
  // Wake cancelled history waits so their observers disconnect and scroll is restored.
  for (const [t, wake] of pendingTimers) {
    clearTimeout(t);
    wake();
  }
  pendingTimers.clear();
  if (menuInjectTimer) {
    clearTimeout(menuInjectTimer);
    menuInjectTimer = null;
  }
  if (observer) {
    observer.disconnect();
    observer = null;
  }
  for (const t of revokeTimers) {
    clearTimeout(t);
  }
  revokeTimers.clear();
  for (const url of objectUrls) {
    try { URL.revokeObjectURL(url); } catch {}
  }
  objectUrls.clear();
  document.removeEventListener?.('keydown', onDocKeydown, true);
  removeInjectedMenuItems();
  closeModal();
  clearToast();
  removeStyles();
};
