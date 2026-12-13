@echo off
setlocal
set "ELECTRON_RUN_AS_NODE="
set "NODE_OPTIONS="
set "GEMINI_DISABLE_USERSCRIPTS=1"
start "" /D "%~dp0" "%~dp0Gemini Enhanced.exe" --safe-mode
