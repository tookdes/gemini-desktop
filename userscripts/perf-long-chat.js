// @name Long Chat Performance Boost
// @name:zh-CN 长对话渲染加速
// @name:zh-TW 長對話渲染加速
// @description Skip off-screen layout and painting for older turns in long Gemini conversations using CSS content-visibility, keeping the latest turns untouched.
// @description:zh-CN 使用 CSS content-visibility 跳过长对话中视口外历史消息的布局与重绘，保留最近两轮即时渲染，缓解长对话滚动和打字卡顿。
// @description:zh-TW 使用 CSS content-visibility 跳過長對話中視口外歷史訊息的版面與重繪，保留最近兩輪即時渲染，緩解長對話捲動與打字卡頓。
// @target main

(() => {
  'use strict';
  if (window.top !== window) return;

  const STYLE_ID = 'ge-perf-long-chat-style';
  const CSS_TEXT = `
    .conversation-container:has(~ .conversation-container ~ .conversation-container) {
      content-visibility: auto;
      contain-intrinsic-size: auto 420px;
    }
    .conversation-container:has(~ .conversation-container ~ .conversation-container) pre,
    .conversation-container:has(~ .conversation-container ~ .conversation-container) table {
      contain: content;
    }
  `;

  if (typeof CSSStyleSheet === 'function' && Array.isArray(document.adoptedStyleSheets)) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS_TEXT);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    return () => {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(s => s !== sheet);
    };
  }

  let style = document.getElementById(STYLE_ID);
  if (!style) {
    style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS_TEXT;
    (document.head || document.documentElement).appendChild(style);
  }
  return () => {
    document.getElementById(STYLE_ID)?.remove();
  };
})();
