// SPDX-License-Identifier: MIT
// DISABLED. A previous version of this helper clicked the model/mode picker and
// could trigger a send. It now does nothing and must stay click-free.
(() => {
  'use strict';
  if (window.top !== window || window.__geTaskMode) return;
  window.__geTaskMode = {state: () => ({forced: false, attempts: 0, mode: 'disabled'}), force: () => {}};
})();
