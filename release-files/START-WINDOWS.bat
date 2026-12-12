@echo off
chcp 65001 >nul
title Zhivaya Elka
cd /d "%~dp0"
if exist "node\node.exe" goto bundled
where node >nul 2>nul
if not errorlevel 1 goto system
echo Extract the whole ZIP archive first, then run this file again.
pause
exit /b 1
:bundled
"node\node.exe" server\server.js
pause
exit /b
:system
node server\server.js
pause
