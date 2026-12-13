@echo off
setlocal
set "ELECTRON_RUN_AS_NODE="
set "NODE_OPTIONS="
set "GEMINI_ENABLE_LOCAL_FILE_SYSTEM=true"
start "" /D "%~dp0" "%~dp0Gemini Enhanced.exe"
