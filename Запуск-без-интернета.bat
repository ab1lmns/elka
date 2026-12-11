@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Живая ёлка — без интернета

rem === Настройки Wi-Fi зала (необязательно) ===
rem Если заполнить, на экране появится второй QR: «подключись к Wi-Fi».
set WIFI_SSID=
set WIFI_PASS=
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

start "" http://localhost:3000/
node server\server.js --mode=offline
pause
