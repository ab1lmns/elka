#!/bin/bash
cd "$(dirname "$0")"
clear
echo "=== ЖИВАЯ ЁЛКА ==="
if ! command -v node >/dev/null 2>&1; then
  echo "Нужно один раз установить Node.js (бесплатно), версию LTS. Сейчас откроется сайт."
  open "https://nodejs.org/"
  read -p "Нажмите Enter, чтобы закрыть…"
  exit 1
fi
node server/server.js
read -p "Ёлка остановлена. Нажмите Enter, чтобы закрыть…"
