#!/usr/bin/env bash
# Сборка и выкладка Pier Store: node build.mjs → rsync dist/ на сервер → compose up.
#   deploy/deploy.sh                 по умолчанию root@135.181.155.244:/opt/apps.bythe.net
#   DEPLOY_HOST=… DEPLOY_PATH=… deploy/deploy.sh
set -euo pipefail
cd "$(dirname "$0")/.."
HOST="${DEPLOY_HOST:-root@135.181.155.244}"
DEST="${DEPLOY_PATH:-/opt/apps.bythe.net}"

node build.mjs
ssh "$HOST" "mkdir -p '$DEST/site'"
rsync -a deploy/compose.yml deploy/sws.toml "$HOST:$DEST/"
# --delete: удалённое из каталога приложение уходит и с сервера.
rsync -a --delete dist/ "$HOST:$DEST/site/"
ssh "$HOST" "cd '$DEST' && docker compose up -d && docker compose restart web"
echo "Выложено: https://apps.bythe.net"
