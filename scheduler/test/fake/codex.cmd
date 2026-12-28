@echo off
set "FAKE_NODE=C:\Program Files\nodejs\node.exe"
if not exist "%FAKE_NODE%" set "FAKE_NODE=node"
"%FAKE_NODE%" "%~dp0fake-rpc.mjs" codex %*
