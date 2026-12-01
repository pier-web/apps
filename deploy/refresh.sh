#!/usr/bin/env bash
# Пересборка Pier Store на сервере по расписанию (cron): манифесты читаются только
# при сборке, поэтому без неё правка манифеста сайта до витрины не доходит.
#
#   */15 * * * * /opt/apps.bythe.net/repo/deploy/refresh.sh >> /var/log/apps-bythe-net.log 2>&1
#
# Каталог — из GitHub (git pull), сборка — в контейнере Node: на сервере Node нет.
# Выкладка только при удачной сборке: битый манифест оставляет прошлую витрину.
set -euo pipefail
ROOT="${STORE_ROOT:-/opt/apps.bythe.net}"
REPO="$ROOT/repo"
exec 9>"$ROOT/.refresh.lock"
flock -n 9 || { echo "$(date -Is) уже идёт"; exit 0; }

cd "$REPO"
git pull -q --ff-only
if docker run --rm -v "$REPO:/app" -w /app node:22-alpine node build.mjs > "$ROOT/.last-build.log" 2>&1; then
  rsync -a --delete-after dist/ "$ROOT/site/"
  echo "$(date -Is) собрано: $(tail -1 "$ROOT/.last-build.log")"
else
  echo "$(date -Is) сборка не прошла, витрина прежняя:"
  tail -20 "$ROOT/.last-build.log"
fi
