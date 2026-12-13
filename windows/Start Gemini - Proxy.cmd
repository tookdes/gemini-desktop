@echo off
setlocal EnableExtensions DisableDelayedExpansion
rem Use the current user's enabled loopback HTTP proxy only, not a remote address, PAC, or credential string.
set "GE_HOME=%~dp0"
if not exist "%GE_HOME%Gemini Enhanced.exe" set "GE_HOME=%~dp0..\dist\GeminiEnhanced\"
if not exist "%GE_HOME%Gemini Enhanced.exe" (
  echo Place this launcher next to Gemini Enhanced.exe and try again.
  goto failed
)
set "GE_PROXY_PORT="
for /f "delims=" %%P in ('%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -NonInteractive -Command "$s=Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'; if ($s.ProxyEnable -eq 1 -and $s.ProxyServer) { $parts = $s.ProxyServer -split ';'; $cand = @($parts | Where-Object { $_ -match '^(?i)(https?|http)=' }); if (-not $cand) { $cand = $parts }; foreach ($p in $cand) { $v = ($p -replace '^(?i)(https?)=','').Trim(); if ($v -match '^(?:https?://)?(?:127\.0\.0\.1|localhost):([0-9]{1,5})/?$' -and [int]$Matches[1] -ge 1 -and [int]$Matches[1] -le 65535) { [int]$Matches[1]; break } } }"') do set "GE_PROXY_PORT=%%P"
if not defined GE_PROXY_PORT (
  echo No supported local HTTP proxy is enabled in Windows. No settings changed.
  goto failed
)
set "HTTP_PROXY=http://127.0.0.1:%GE_PROXY_PORT%"
set "HTTPS_PROXY=%HTTP_PROXY%"
set "ALL_PROXY=%HTTP_PROXY%"
set "NO_PROXY=localhost,127.0.0.1,::1,[::1]"
set "ELECTRON_RUN_AS_NODE="
set "NODE_OPTIONS="
set "GEMINI_ENABLE_LOCAL_FILE_SYSTEM=true"
echo Gemini Enhanced - using %HTTPS_PROXY% for this launch only.
if /i "%~1"=="--check" goto check
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "if (Get-Process -Name 'Gemini Enhanced' -ErrorAction SilentlyContinue) {exit 1}; exit 0"
if errorlevel 1 (
  echo Gemini Enhanced is already running. Quit from the tray, then run this launcher again.
  goto failed
)
start "" /D "%GE_HOME%." "%GE_HOME%Gemini Enhanced.exe"
exit /b %errorlevel%
:check
echo Target: %GE_HOME%Gemini Enhanced.exe
echo Sending an empty POST without credentials. HTTP 400 is the expected response.
"%SystemRoot%\System32\curl.exe" -q --silent --show-error --connect-timeout 6 --max-time 9 --request POST -H "Content-Length: 0" -o NUL -w "HTTP %%{http_code} via %%{remote_ip}:%%{remote_port} total=%%{time_total}s\n" "https://www.googleapis.com/oauth2/v4/token"
exit /b %errorlevel%
:failed
if /i not "%~1"=="--check" pause
exit /b 1
