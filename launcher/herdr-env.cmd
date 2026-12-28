@echo off
rem Batch launchers: "call" this file after setlocal. endlocal restores everything.
set "HM_FILE=%TEMP%\herdr-env-%RANDOM%-%RANDOM%-%RANDOM%.txt"
node "%~dp0..\bin\herdr-env.mjs" --format cmd --out "%HM_FILE%"
if errorlevel 1 goto failed
for /f "usebackq delims=" %%A in (`type "%HM_FILE%"`) do set "%%A"
del "%HM_FILE%" >nul 2>&1
set "HM_FILE="
exit /b 0
:failed
rem Never fall back to the live Herdr: use an address nobody listens on, keep the real one for manager scripts.
if defined HERDR_SOCKET_PATH if not "%HERDR_SOCKET_PATH%"=="%HERDWARDEN_GATEWAY%" set "HERDWARDEN_SOCKET=%HERDR_SOCKET_PATH%"
set "HERDWARDEN_GATEWAY=%~dp0gateway-unavailable.sock"
set "HERDR_SOCKET_PATH=%HERDWARDEN_GATEWAY%"
set "HM_FILE="
exit /b 0
