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

# Приложения из зоны .pier сборка забирает помощником Pier (build.mjs, PIER_OVERLAY):
# Linux-сборка pier-overlay из выпуска Pier лежит в $ROOT/pier-overlay. Он собран под
# glibc и libssl3, поэтому образ — свой, на Debian (deploy/builder.Dockerfile).
HELPER="$ROOT/pier-overlay"

cd "$REPO"
git pull -q --ff-only
docker build -q -t pier-store-builder -f deploy/builder.Dockerfile deploy > /dev/null
if docker run --rm -v "$REPO:/app" -v "$HELPER:/usr/local/bin/pier-overlay:ro" \
    -e PIER_OVERLAY=/usr/local/bin/pier-overlay -w /app pier-store-builder node build.mjs > "$ROOT/.last-build.log" 2>&1; then
  rsync -a --delete-after dist/ "$ROOT/site/"
  echo "$(date -Is) собрано: $(tail -1 "$ROOT/.last-build.log")"
else
  echo "$(date -Is) сборка не прошла, витрина прежняя:"
  tail -20 "$ROOT/.last-build.log"
fi
