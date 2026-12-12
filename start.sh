#!/bin/sh
# Запуск на macOS / Linux:
#   ./start.sh           — гости заходят через интернет (нужен cloudflared: brew install cloudflared)
#   ./start.sh offline   — без интернета (локальная сеть)
#   WIFI_SSID="Зал" WIFI_PASS="пароль" ./start.sh offline   — с QR для Wi-Fi
cd "$(dirname "$0")"
command -v node >/dev/null 2>&1 || { echo "Не найден Node.js: установите LTS с https://nodejs.org"; exit 1; }
exec node server/server.js --mode="${1:-online}"
