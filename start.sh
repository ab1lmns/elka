#!/bin/sh
# Запуск на macOS / Linux:
#   ./start.sh offline                       — без интернета (локальная сеть)
#   ./start.sh online                        — с интернетом (нужен cloudflared: brew install cloudflared)
#   WIFI_SSID="Зал" WIFI_PASS="пароль" ./start.sh offline   — с QR для Wi-Fi
cd "$(dirname "$0")"
MODE="${1:-offline}"
command -v node >/dev/null 2>&1 || { echo "Не найден Node.js: установите LTS с https://nodejs.org"; exit 1; }
if [ "$MODE" = "online" ] && ! command -v cloudflared >/dev/null 2>&1 && [ -z "$PUBLIC_URL" ]; then
  echo "Не найден cloudflared. macOS: brew install cloudflared · Linux: github.com/cloudflare/cloudflared/releases"
  exit 1
fi
( sleep 1.5; (open http://localhost:3000/ || xdg-open http://localhost:3000/) >/dev/null 2>&1 ) &
exec node server/server.js --mode="$MODE"
