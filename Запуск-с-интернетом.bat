@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Живая ёлка — с интернетом

rem PIN для админки (http://localhost:3000/admin)
set ADMIN_PIN=2026

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  Не найден Node.js. Скачайте и установите LTS-версию: https://nodejs.org
  echo  Потом запустите этот файл снова.
  echo.
  pause
  exit /b
)

where cloudflared >nul 2>nul
if errorlevel 1 if not exist "%~dp0cloudflared.exe" (
  echo.
  echo  Не найдена программа cloudflared — она даёт ёлке интернет-адрес.
  echo  Установите одной командой в PowerShell:   winget install --id Cloudflare.cloudflared
  echo  или скачайте cloudflared-windows-amd64.exe с github.com/cloudflare/cloudflared/releases,
  echo  переименуйте в cloudflared.exe и положите в эту папку.
  echo.
  pause
  exit /b
)
if exist "%~dp0cloudflared.exe" set CLOUDFLARED=%~dp0cloudflared.exe

start "" http://localhost:3000/
node server\server.js --mode=online
pause
