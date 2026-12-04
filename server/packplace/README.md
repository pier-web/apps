# Packplace — координатор (Go)

Серверная часть рабочего места сборки FBS-заказов (ТЗ «автоматизированные рабочие места
на базе Pier», разделы 2, 2.4, 5.3, 5.5, 6, 8, 9.1). Контракт — [API.md](API.md); эталон
бизнес-правил — `src/packplace/coordinator.js` и его тесты `test/packplace.test.mjs`.
Правила аренды, выбора заказа, КИЗ, поставок и очереди внешних действий перенесены
дословно, коды ошибок те же.

Один код, два варианта хранилища за интерфейсом `coord.Store`:

| Вариант | Хранилище | Слушает | Кто запускает |
| --- | --- | --- | --- |
| облачный | PostgreSQL, row-level security по `organization_id` | `:8080` за TLS-прокси | вы (docker compose) |
| локальный | SQLite, один файл | только `127.0.0.1:<порт>` | Pier (ТЗ 2.2), токен выдаёт Pier |

## Устройство

```
cmd/packplace         запуск, подкоманды serve | keygen | license-issue
internal/coord        бизнес-логика, интерфейсы Store/Tx, адаптеры площадок (интерфейсы)
internal/store        SQL-хранилище: PostgreSQL и SQLite, миграции в коде, RLS
internal/market       Wildberries, Ozon, Яндекс Маркет, ГИС МТ, демо-площадка, лимиты запросов
internal/api          HTTP: маршруты API.md, токены и роли, SSE, фоновый планировщик
internal/sign         Ed25519: определения процессов (internal/sign/workflows), лицензия
internal/canon        канонический JSON, один в один с canonical() из journal.js
internal/secret       AES-256-GCM для токенов площадок и ГИС МТ
internal/pgtest       PostgreSQL для тестов (docker или локальный initdb)
internal/testkit      оба хранилища для тестов
```

Как устроена изоляция организаций в PostgreSQL:

- таблицами схемы владеет отдельная роль (`PACKPLACE_MIGRATE_URL`), сервер работает ролью
  `packplace_app` — не владелец, не суперпользователь, без `BYPASSRLS`; при старте сервер
  проверяет это и отказывается работать под привилегированной ролью;
- на каждую транзакцию выставляется `SELECT set_config('app.org_id', <организация>, true)`;
- на всех бизнес-таблицах политика `organization_id = current_setting('app.org_id', true)` с
  `USING` и `WITH CHECK`: запрос без фильтра видит только свою организацию, без контекста — ничего,
  вставка в чужую организацию отвергается;
- поиск без организации (токен → организация, код регистрации, обход организаций фоновыми
  задачами) идёт через три узкие `SECURITY DEFINER`-функции (`pp_resolve_token`,
  `pp_registration_org`, `pp_list_orgs`), а не через ослабление политик.

В SQLite RLS нет: граница — `organization_id` в каждом запросе (`internal/store/tx.go`). Локальный
вариант рассчитан на одну организацию.

## Запуск: облачный вариант

```bash
cp .env.example .env     # DB_PASSWORD, APP_PASSWORD, SECRET_KEY, BOOTSTRAP_TOKEN
docker compose up -d --build
```

Затем (ключ `BOOTSTRAP_TOKEN` — из `.env`):

```bash
# организация и её владелец
curl -s -XPOST localhost:8080/v1/orgs -H "Authorization: Bearer $BOOTSTRAP_TOKEN" \
  -d '{"name":"Acme","inn":"7700000000","adminName":"Роман"}'          # → orgId, adminToken
# код регистрации рабочего места (15 минут, одноразовый)
curl -s -XPOST localhost:8080/v1/registration-codes -H "Authorization: Bearer $ADMIN_TOKEN"
# на месте: POST /v1/register {code, name} → токен места
# токены площадок
curl -s -XPUT localhost:8080/v1/integrations/wb   -H "Authorization: Bearer $ADMIN_TOKEN" -d '{"enabled":true,"token":"…"}'
curl -s -XPUT localhost:8080/v1/integrations/ozon -H "Authorization: Bearer $ADMIN_TOKEN" -d '{"enabled":true,"clientId":"…","apiKey":"…"}'
curl -s -XPUT localhost:8080/v1/integrations/ym   -H "Authorization: Bearer $ADMIN_TOKEN" -d '{"enabled":true,"campaignId":"…","apiKey":"…"}'
```

TLS — на прокси перед контейнером (порт привязан к `127.0.0.1`). Без docker:

```bash
export PACKPLACE_DATABASE_URL=postgres://packplace_app:…@host/packplace
export PACKPLACE_MIGRATE_URL=postgres://owner:…@host/packplace     # при первом запуске и обновлениях схемы
export PACKPLACE_APP_PASSWORD=…  PACKPLACE_SECRET_KEY=$(openssl rand -base64 32) PACKPLACE_BOOTSTRAP_TOKEN=…
go run ./cmd/packplace serve
```

## Запуск: локальный вариант (под Pier)

```bash
PACKPLACE_LOCAL_TOKEN=<токен от Pier, ≥16 символов> \
  go run ./cmd/packplace serve --local --listen 127.0.0.1:7788 --db ~/…/packplace.db
```

Адрес не из loopback отвергается. Токен Pier создаёт организацию (один раз — `POST /v1/orgs`) и
работает токеном владельца этой организации; токен лучше передавать переменной окружения, а не
аргументом (аргументы видны в `ps`). Рядом с базой лежат `secret.key` (ключ шифрования токенов
площадок, создаётся при первом запуске, `0600`) и `workflow-key.pem` (ключ подписи определений) —
включите их в резервную копию вместе с базой. Резервная копия — копия файла базы при остановленном
процессе или `sqlite3 .backup`.

## Переменные окружения

| Переменная | Когда | Описание |
| --- | --- | --- |
| `PACKPLACE_DATABASE_URL` | облако, обязательна | DSN PostgreSQL роли `packplace_app` |
| `PACKPLACE_MIGRATE_URL` | облако | DSN владельца схемы; если задан, при старте применяются миграции и политики RLS |
| `PACKPLACE_APP_PASSWORD` | облако | пароль роли `packplace_app` (выставляется при миграции) |
| `PACKPLACE_SECRET_KEY` | облако, обязательна | ключ AES-256-GCM, base64 32 байта (`openssl rand -base64 32`); шифрует токены WB, Ozon, Яндекс Маркета, ГИС МТ |
| `PACKPLACE_BOOTSTRAP_TOKEN` | облако | токен первичной настройки (`POST /v1/orgs`) |
| `PACKPLACE_LOCAL` / `--local` | локально | включает локальный вариант (SQLite) |
| `PACKPLACE_LOCAL_TOKEN` / `--token` | локально, обязателен | токен, который выдаёт Pier |
| `PACKPLACE_SQLITE_PATH` / `--db` | локально | файл SQLite (по умолчанию `packplace.db`) |
| `PACKPLACE_LISTEN` / `--listen` | | адрес; облако `:8080`, локально `127.0.0.1:7788` |
| `PACKPLACE_KEY_DIR` | облако | каталог ключа подписи определений (по умолчанию `.`; в образе `/data`) |
| `PACKPLACE_SIGNING_KEY_FILE` | | PEM-ключ Ed25519 подписи определений; создаётся, если файла нет |
| `PACKPLACE_PUBLIC_URL` | | адрес сервера для QR регистрации |
| `PACKPLACE_LICENSE_PUBKEY` | | открытый ключ издателя лицензий (base64) |
| `PACKPLACE_LICENSE` | | `off` — не проверять лицензию (пилот без биллинга) |
| `PACKPLACE_POLL_INTERVAL` | | интервал опроса площадок (по умолчанию `30s`; при сбоях растёт до 5 минут) |
| `PACKPLACE_GISMT_BASE` | | адрес True API вместо боевого/песочницы |
| `PACKPLACE_GISMT_PG` | | товарная группа документов (`lp` по умолчанию) |
| `PACKPLACE_GISMT_WARN_MINUTES` | | за сколько до истечения токена ГИС МТ слать `gismt.expiring` (60) |
| `PACKPLACE_DEMO` | | `1` — демо-площадки WB/Ozon/ЯМ, демо-ГИС МТ и документы вместо ненастроенных; лицензия выключена. Для тестов и разработки |

## Подкоманды

```bash
packplace keygen issuer.pem          # ключ издателя лицензий (печатает открытый ключ для PACKPLACE_LICENSE_PUBKEY)
packplace license-issue --key issuer.pem --org <orgId> --seats 3 --valid-until 2027-01-01 --grace-days 7
# → {license, signature}: отдать организации, она загрузит PUT /v1/license
```

## Определения процессов

Определение FBS — `internal/sign/workflows/fbs-packing.json`, копия `fbsPacking` из
`src/packplace/workflows.js`. Тест `TestFBSMatchesJS` сравнивает их (нужен `node`; вне репозитория
`apps.bythe.net` пропускается). Обновить копию:

```bash
node --input-type=module -e 'import {WORKFLOWS} from "../../src/packplace/workflows.js";
  import fs from "fs"; for (const [id,d] of Object.entries(WORKFLOWS)) fs.writeFileSync(`internal/sign/workflows/${id}.json`, JSON.stringify(d,null,2)+"\n")'
```

При старте определения подписываются ключом сервера и раскладываются по организациям
(`workflows`, `workflow_versions`); открытый ключ — `GET /v1/keys`.

## Тесты

```bash
go test ./...
```

Тесты координатора и API гоняются на SQLite и на PostgreSQL. PostgreSQL берётся так: переменная
`PACKPLACE_TEST_PG_URL` (суперпользовательский DSN готового сервера) → docker (`postgres:16`) →
локальные `initdb`/`pg_ctl` (PATH или Homebrew). Если нет ничего — тесты PostgreSQL пропускаются
с сообщением о причине. Среди них `TestPostgresRowLevelSecurity`: запросы без фильтра под ролью
приложения, вставка в чужую организацию, UPDATE/DELETE без WHERE, проверка, что на каждой таблице
с `organization_id` включён RLS.

## Что не проверено и чего нет

- Адаптеры Wildberries, Ozon, Яндекс Маркета и ГИС МТ написаны по публичной документации и **не проверены на живом
  кабинете** (как и JS-прототипы; ТЗ 9.3, этап 1). Тесты идут против локальных заглушек.
- Фото товаров (`Product.photo`, кеш картинки карточки) не кешируется: поле передаётся, если оно
  пришло от площадки, но сервер картинок не скачивает и не раздаёт.
- Ozon: этикетка — только PDF, поставки — акты (закрытие поставки у Ozon не делается).
- Яндекс Маркет (`ym`): заказы — только `POST /v1/businesses/{businessId}/orders` (прежние `GET /v2/campaigns/{id}/orders` устарели); коды маркировки — раскладкой по коробкам (`PUT .../boxes`); ярлык — PDF, штрихкод ярлыка принят за номер заказа (проверить); поставки — акты, закрытие не делается.
- Заказы из очереди для маркетплейса без включённой интеграции закрываются как `no-integration`
  (как в JS): включайте интеграцию до сборки, а не после.
- Образ docker и `compose.yml` собраны, но на машине разработки docker не запускался — проверьте
  `docker compose up` на сервере.
- Таблицы `workflow_instances`, `workflow_events`, `workflow_effects`, `subscriptions`, `devices`
  из ТЗ 8.1 не заведены (`devices` создана без API): журнал целиком хранится в `audit_log`.
