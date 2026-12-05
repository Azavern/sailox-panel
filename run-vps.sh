#!/usr/bin/env bash
# Jalankan Sailox Panel di VPS baru (vps-baru), mode dashboard di atas pm2.
# Panel TIDAK mengelola bot (pm2 yang jadi bos); panel hanya mengadopsi
# proses bot pm2 untuk status/health/stop.
# Lingkungan BERSIH: tanpa BOT_PROXY (VPS punya internet sendiri).
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -f .panel-token ]; then
  umask 077
  openssl rand -hex 24 > .panel-token
fi
chmod 600 .panel-token

# Pastikan tidak ada proxy yang bocor dari environment pemanggil.
unset BOT_PROXY HTTPS_PROXY https_proxy HTTP_PROXY http_proxy

# Node 24 via nvm (node sistem VPS masih 18, panel butuh sintaks ESM).
export NVM_DIR="/home/dailox/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"

export BOT_DIR="/home/dailox/apps/bots/WA/sailox-bot"
export PANEL_HOST="${PANEL_HOST:-127.0.0.1}"
export PANEL_PORT="${PANEL_PORT:-8787}"
export PANEL_TOKEN="$(cat .panel-token)"

exec node panel.js
