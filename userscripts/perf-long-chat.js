// @name Long Chat Performance Boost
// @name:zh-CN 长对话渲染加速
// @name:zh-TW 長對話渲染加速
// @description Skip off-screen layout and painting for older turns in long Gemini conversations using CSS content-visibility, keeping the latest turns untouched and respecting the optional Auto Scroll script.
// @description:zh-CN 使用 CSS content-visibility 跳过长对话中视口外历史消息的布局与重绘，保留最近两轮即时渲染；滚动位置由独立的“切换对话自动滚到底部”脚本控制。
// @description:zh-TW 使用 CSS content-visibility 跳過長對話中視口外歷史訊息的版面與重繪，保留最近兩輪即時渲染；捲動位置由獨立的「切換對話自動捲到底部」腳本控制。
// @target main

return (() => {
  'use strict';
  if (window.top !== window) return;

  const STYLE_ID = 'ge-perf-long-chat-style';
  // The independent auto-scroll script owns navigation, settling and scroll position.
  // This script can be enabled on its own without ever moving the reading position.
  const CSS_TEXT = `
    html:not(.ge-auto-scroll-settling) .conversation-container:has(~ .conversation-container ~ .conversation-container) {
      content-visibility: auto;
      contain-intrinsic-size: auto 420px;
    }
    html:not(.ge-auto-scroll-settling) .conversation-container:has(~ .conversation-container ~ .conversation-container) pre,
    html:not(.ge-auto-scroll-settling) .conversation-container:has(~ .conversation-container ~ .conversation-container) table {
      contain: content;
    }
  `;

  let adoptedSheet = null;
  if (typeof CSSStyleSheet === 'function' && Array.isArray(document.adoptedStyleSheets)) {
    adoptedSheet = new CSSStyleSheet();
    adoptedSheet.replaceSync(CSS_TEXT);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, adoptedSheet];
  } else {
    let style = document.getElementById(STYLE_ID);
    if (!style) {
      style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = CSS_TEXT;
      (document.head || document.documentElement).appendChild(style);
    }
  }

  return () => {
    if (adoptedSheet) {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(s => s !== adoptedSheet);
    } else {
      document.getElementById(STYLE_ID)?.remove();
    }
  };
})();
