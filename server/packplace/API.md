# Packplace coordinator API (v1)

Контракт между рабочим местом (`src/packplace/`) и координатором (ТЗ 2, 2.4). Один и
тот же API у двух вариантов одного Go-кода:

| Вариант | Где | Хранилище | Слушает |
| --- | --- | --- | --- |
| облачный | сервер | PostgreSQL, row-level security по `organization_id` | HTTPS за прокси |
| локальный | рядом с приложением, запускает Pier (ТЗ 2.2) | SQLite | `127.0.0.1:<порт>`, токен из Pier |

Эталон поведения — `src/packplace/coordinator.js` (локальный координатор на JS) и
его тесты `test/packplace.test.mjs`: правила аренды, выбора заказа, КИЗ, поставок и
очереди внешних действий должны совпадать **дословно**. Отличия сервера — только
многопользовательские: несколько мест, организации, токены площадок на сервере.

## Общее

- JSON в UTF-8, время — миллисекунды Unix (`number`) или ISO-8601 там, где так пришло
  от площадки (`shipBy`, `createdAt`).
- Аутентификация: `Authorization: Bearer <token>`.
  - токен рабочего места — выдаётся при регистрации (`/v1/register`); он же задаёт
    организацию: **организация никогда не приходит из тела запроса**;
  - токен администратора — у владельца/администратора, выдаётся при создании
    организации (`/v1/orgs`) или другим администратором.
- Ошибки: HTTP 4xx/5xx и тело `{"error": {"code": "lease.expired", "params": {...}}}`.
  Коды — те же, что бросает `coordinator.js` (`order.notFound`, `order.onlyMulti`,
  `order.allLeased`, `product.unknown`, `lease.expired`, `item.notInOrder`,
  `item.alreadyComplete`, `kiz.used`, `kiz.duplicateInOrder`, `kiz.wrongGtin`,
  `kiz.notInCirculation`, `kiz.foreignOwner`, `kiz.checkUnavailable`, `kiz.pending`,
  `kiz.notExpected`, `order.cancelled`, `order.incomplete`, `supply.*`,
  `workstation.revoked`, `registration.invalid`, `journal.shrunk`, `license.*`,
  `auth.required`, `auth.forbidden`). Статусы: 401 — нет/неверный токен, 403 —
  отозвано/нет прав, 404 — нет объекта, 409 — конфликт бизнес-правила, 422 — неверный
  запрос, 503 — внешняя система недоступна (`kiz.checkUnavailable`).
- Идемпотентность: изменяющие запросы шага сборки несут `op` (`<instanceId>:<entry>`) —
  повтор с тем же `op` возвращает тот же результат, ничего не меняя (ТЗ принцип 3).
  `POST /v1/leases/match` идемпотентен по `instanceId`.
- Тексты не возвращаются никогда — только коды и параметры (ТЗ 8.5).

## Регистрация и рабочие места (ТЗ 5.3)

| Метод | Путь | Тело | Ответ |
| --- | --- | --- | --- |
| POST | `/v1/orgs` | `{name, inn, adminName}` | `{orgId, adminToken, signingKey}` — только локальный вариант и первичная настройка облака |
| POST | `/v1/registration-codes` (админ) | `{}` | `{code, qr, expiresAt}` — код 6 цифр, 15 минут, одноразовый |
| POST | `/v1/register` | `{code, name}` | `{workstationId, token, orgId, org: {id, name, inn, lang, languages, settings}, orgKey}` — `orgKey` (hex) — ключ HMAC служебных штрихкодов и пропусков (`src/packplace/tokens.js`): место проверяет их само, в том числе без связи |
| GET | `/v1/users` | — | `[{id, name, role, lang, pin: {salt, hash}, cardVersion}]` — люди организации для входа на месте (PIN — PBKDF2, как `hashPin` в `tokens.js`); место кеширует список, чтобы вход работал без связи |
| PUT | `/v1/users/{id}` (админ) | `{name, role, lang, pin?, cardVersion}` | человек; `pin` — уже хеш `{salt, hash}`, открытый PIN на сервер не уходит |
| GET | `/v1/workstations` (админ) | — | `[{id, name, registeredAt, lastSeen, revoked}]` |
| POST | `/v1/workstations/{id}/revoke` (админ) | `{}` | `{ok}` — аренды места снимаются (как `revokeWorkstation`) |
| PATCH | `/v1/workstations/me` | `{accepts, warehouse, name}` | рабочее место |

## Сборка (ТЗ 6.2–6.4)

| Метод | Путь | Тело | Ответ |
| --- | --- | --- | --- |
| POST | `/v1/leases/match` | `{barcode, instanceId, accepts, warehouse}` | `LeaseResult` |
| POST | `/v1/leases/next` | `{instanceId, accepts, warehouse}` | `LeaseResult` — режим «от задания» (ТЗ 6.3): координатор сам выбирает заказ по тем же правилам приоритета, но без товара на входе |
| POST | `/v1/leases/batch` | `{count, accepts, warehouse, ttlMs}` | `{leases: LeaseResult[], stickers: (Sticker & {orderId})[]}` — пакет аренд для работы без связи (ТЗ 6.2): заказы по тем же правилам приоритета без товара на входе, `units` пуст, TTL — `ttlMs` (по умолчанию 2 ч, от 10 мин до 4 ч), иначе 30 минут без связи не пережить |
| POST | `/v1/leases/{leaseId}/renew` | `{}` | `{expiresAt}` |
| POST | `/v1/leases/{leaseId}/release` | `{orderId, reason}` | `{ok}` |
| POST | `/v1/orders/{orderId}/items` | `{leaseId, barcode, op}` | `LeaseResult` |
| POST | `/v1/orders/{orderId}/kiz` | `{leaseId, kizId, cis, gtin, raw, op}` | `LeaseResult` (проверка в ГИС МТ — на сервере, токеном подписанта) |
| POST | `/v1/orders/{orderId}/sticker-printed` | `{}` | `{ok}` |
| POST | `/v1/orders/{orderId}/complete` | `{leaseId}` | `{orderId, status}` — только по действующей аренде |
| GET | `/v1/orders/{orderId}` | — | `OrderView` |
| GET | `/v1/orders/{orderId}/sticker` | — | `Sticker` |
| GET | `/v1/labels/{code}` | — | `{orderId}` или 404 — стикер ли это (приём скана) |
| POST | `/v1/sync` | `{events: JournalRecord[]}` | `{accepted, conflicts: [{orderId, code}]}` — события, накопленные офлайн (ТЗ 8.2), с дедупликацией по `event.id` |

После восстановления связи клиент (`src/packplace/remote.js`) повторяет накопленные шаги теми же вызовами `/items`, `/kiz`, `/sticker-printed`, `/complete`, `/release` с теми же `op` — поэтому идемпотентность по `op` обязательна для всех них (повтор `/complete` по уже завершённой этой арендой сборке — тот же ответ, не ошибка). Бизнес-отказ повтора (заказ отменён, пока место было без связи) клиент показывает старшему как конфликт. Первый экземпляр заказа из пакета передаётся тем же `/items` с `op = <instanceId>:adopt`.

```ts
LeaseResult = { orderId, leaseId, expiresAt, stickerCode, labelVersion, needsKiz, complete, multi, order: OrderView }
OrderView   = { id, marketplace, externalId, shipBy, status, stickerCode, labelVersion, stickerPrinted,
                items: [{barcode, qty, done, product: Product}], units: [{barcode, kizId, kiz, check}], multi }
Product     = { barcode, gtin, name, nameEn?, color?, size?, marked, sku?, photo? }   // photo — URL с сервера координатора (кеш картинки карточки)
Sticker     = { externalId, format: 'zpl'|'png'|'svg'|'pdf'|'model', data?, model?, code, version }
```

## Старший смены и консоль

| Метод | Путь | Ответ |
| --- | --- | --- |
| GET | `/v1/state` | `{org, orders, leases, marking, supplies, outbox, products, counters, heads, workstations, status}` — та же форма, что `coordinator.state`, плюс `status` (как `coordinator.status`: `integrations`, `kiz`) и `heads` по сменам этого места: `{[shift]: {hash, count}}` |
| POST | `/v1/orders/{orderId}/review` `{action: 'return'\|'ack'}` | `{ok}` |
| POST | `/v1/marking/{kizId}/decision` `{decision: 'writeOff'\|'release'}` | `{ok}` |
| POST | `/v1/supplies` `{marketplace}` | `Supply` |
| POST | `/v1/supplies/{id}/scan` `{code}` | `{orderId, scanned, total}` |
| POST | `/v1/supplies/{id}/close` | `Supply` |
| POST | `/v1/sync-now` | `{ok}` — опросить площадки сейчас |

## Возвраты (ТЗ 6.7)

Эталон — `openReturn`, `returnItem`, `returnKiz`, `returnCondition`, `closeReturn`, `resolveReturn` в `coordinator.js`.

| Метод | Путь | Тело | Ответ |
| --- | --- | --- | --- |
| POST | `/v1/returns` | `{code, instanceId}` — стикер отправления | `ReturnView` (идемпотентно по `instanceId`) |
| POST | `/v1/returns/{id}/items` | `{barcode, op}` | `ReturnView` — товар не из заказа принимается с пометкой `inOrder: false` |
| POST | `/v1/returns/{id}/kiz` | `{kizId, cis, gtin, raw, op}` | `ReturnView` — `kizMatches`: этот ли код уходил в заказе |
| POST | `/v1/returns/{id}/condition` | `{condition: 'good'\|'defect'\|'wrongItem', op}` | `ReturnView`; все позиции оценены → `quarantine` |
| POST | `/v1/returns/{id}/close` | `{}` | `{ok}` |
| POST | `/v1/returns/{id}/resolve` (старший) | `{index, decision: 'restock'\|'writeOff'}` | `{ok}` — `restock` только для `good` и с проверкой КИЗ в ГИС МТ; для маркированного создаёт документ `LP_RETURN` |

```ts
ReturnView = { returnId, orderId, externalId, marketplace, status, items: [{barcode, inOrder, cis, kizId, kizMatches, condition, decision?, product}],
               expected: [{barcode, qty, product}], needsKiz, needsCondition }
```

## Документы ГИС МТ (ТЗ 6.5)

| Метод | Путь | Тело / ответ |
| --- | --- | --- |
| GET | `/v1/documents` | `[{id, type, status, createdAt, cises, title}]` — статусы: `draft`, `signed`, `sending`, `sent`, `unknown`, `accepted`, `rejected`, `failed` |
| GET | `/v1/documents/{id}/content` | `{content}` — ровно те байты (UTF-8), которые подписывает подписант и которые уйдут в ГИС МТ |
| POST | `/v1/documents/{id}/sign` (подписант) | `{signature, content}` → `{ok}`; подпись откреплённая CAdES-BES на месте подписанта; сервер отправляет документ токеном ГИС МТ, ключ идемпотентности — `id`, повтор — только после запроса статуса |

## Честный знак (ТЗ 6.5)

| Метод | Путь | Тело / ответ |
| --- | --- | --- |
| GET | `/v1/gismt/auth-key` (подписант) | `{uuid, data}` — сервер сам ходит в True API за данными для подписи |
| POST | `/v1/gismt/sign-in` (подписант) | `{uuid, signature}` → `{expiresAt}`; токен ГИС МТ остаётся на сервере, на места сборщиков не попадает |
| GET | `/v1/gismt/status` | `{state: 'online'\|'degraded'\|'none', expiresAt, warnAt}` |

За `warnAt` (по умолчанию за 60 минут до истечения) в SSE уходит `gismt.expiring`; истёкший
токен переводит проверку КИЗ в Degraded (`kiz.checkUnavailable`, либо отложенная
проверка, если организация её включила).

## Интеграции

| Метод | Путь | Тело |
| --- | --- | --- |
| PUT | `/v1/integrations/wb` (админ) | `{enabled, token}` — токен шифруется ключом сервера |
| PUT | `/v1/integrations/ozon` (админ) | `{enabled, clientId, apiKey}` |
| GET | `/v1/integrations` | `{wb: {enabled, state}, ozon: {...}, gismt: {...}}` — без секретов |

## Определения процессов (ТЗ 8.3)

| Метод | Путь | Ответ |
| --- | --- | --- |
| GET | `/v1/keys` | `{workflowKey: <Ed25519 public key, base64>}` |
| GET | `/v1/workflows` | `[{id, version, definition, signature}]` |

`signature` — Ed25519 над каноническим JSON определения (ключи по алфавиту, как
`canonical()` в `journal.js`). Клиент не исполняет определение с неверной подписью.

## Журнал и аудит (ТЗ 5.5)

| Метод | Путь | Тело / ответ |
| --- | --- | --- |
| POST | `/v1/journal/{shift}` | `{records: JournalRecord[]}` → `{head, count}`; сервер проверяет цепочку (`prev`/`hash`) от последнего принятого хеша и отказывает (`journal.chainBroken`, `journal.shrunk`) при разрыве |
| GET | `/v1/journal/search?q=` (старший, аудитор) | записи всех мест по заказу, товару, КИЗ, стикеру |

## Лицензия (ТЗ 9.1)

| Метод | Путь | Ответ |
| --- | --- | --- |
| GET | `/v1/license` | `{license, signature}` — `license = {orgId, seats, validUntil, graceDays, issuedAt}`, Ed25519 ключом издателя |
| POST | `/v1/license/activate` | `{ok, active, seats}` — место занимает лицензию на смену; превышение — `license.seatsExceeded`; истёкшая — новые смены не открываются (`license.expired`), начатая сборка не прерывается |

## События

`GET /v1/events` (`text/event-stream`, повторное подключение с `Last-Event-ID`) и тот же поток опросом: `GET /v1/events?after=<id>` → `[{id, type, data}]` (в Pier запросы идут через `epwa.net.fetch`, где потокового SSE нет; клиент опрашивает раз в несколько секунд). `id` — возрастающее число в пределах организации:

| event | data |
| --- | --- |
| `order.cancelled` | `{orderId, workstation, stickerPrinted, wasStatus}` |
| `lease.expired` | `{orderId, workstation}` |
| `changed` | `{}` — что-то поменялось, консоли перечитать `/v1/state` |
| `gismt.expiring` | `{expiresAt}` |
| `workstation.revoked` | `{workstationId}` |
