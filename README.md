# Pier Store — apps.bythe.net

Каталог приложений для [Pier](https://github.com/roman-yerin/pier). Pier ставит магазин
сам при первом запуске; в браузере это обычный сайт.

Приложения в магазине — обычные сайты с web app manifest. Кнопка «Получить» открывает
ссылку `epwa://launch?manifest=…` (`src/pier-launch.js`), дальше Pier показывает свой
диалог установки с разрешениями. Особых прав у магазина нет.

## Добавить приложение

Добавьте адрес манифеста в `apps` файла `catalog.json` и отправьте PR:

```json
{
  "featured": ["https://phono.bythe.net/manifest.webmanifest"],
  "apps": [
    "https://phono.bythe.net/manifest.webmanifest",
    "https://example.com/manifest.webmanifest"
  ]
}
```

Всё о приложении магазин берёт из самого манифеста:

- `name`, `description`. Перевод на русский — в `translations.ru` (предложение W3C,
  Manifest Incubations): `"translations": {"ru": {"name": "…", "description": "…"}}`;
- `categories` — известные значения W3C (`music`, `productivity`, `social`, `utilities`…,
  https://github.com/w3c/manifest/wiki/Categories); без них — «Другое»;
- иконка — PNG с `purpose: "any"`; `start_url` и `scope` — того же origin, что манифест, https;
- разрешения — `epwa.permissions`; скриншоты — `screenshots`, до шести.

Своё у каталога одно — `featured`, избранное витрины.

## Сборка

```bash
node build.mjs                               # dist/ — статический сайт
PIER_CHECK=/path/to/web-runtime node build.mjs   # то же + линтер Pier на каждый манифест
```

Нужен только Node 18+, зависимостей нет. Сборка тянет живые манифесты (кроме
своих — см. «Свои приложения магазина») и кладёт иконки
и скриншоты в `dist/`, так что страница не зависит от чужих сайтов и не ходит к ним из
браузера посетителя. Если какой-то манифест не годится для установки в Pier, сборка
падает, и в магазин он не попадает.

Интерфейс — приложение, а не сайт: боковая панель (поиск, обзор, категории,
«Добавить приложение») и вид справа. Его рисует `src/app.js` из данных, которые
сборка вшивает в страницу; оформление — `src/app.css`, тексты на английском и
русском — `strings.mjs`. Тема — по системе: macOS, Windows 11 (Fluent) или GNOME
(libadwaita); посмотреть чужую — `?os=windows|linux|mac` (страницы `/` и `/ru/`; русская система открывает `/ru/`
сама). В окне Pier боковая панель и верх вида служат тайтлбаром.

## Свои приложения магазина: Manifest Editor

`src/manifest/` — Manifest Editor (https://apps.bythe.net/manifest/): форма и живой
JSON манифеста, проверки как у `web-runtime check` и правила этой сборки. Без
сборщиков: `index.html`, `app.js` (интерфейс), `lint.js` (проверки — у каждого правила
указан исходный файл Pier: `lint.rs`, `manifest.rs` и т. д., коды находок те же, что у
`web-runtime check --json`), `json.js` (разбор с местом ошибки и подсветка),
`data.js` (разрешения из `spec/epwa.json` Pier, категории, языки). Каркас и темы —
общие с витриной: страница подключает `../app.css` и `../boot.js`. Разрешения и
категории в `data.js` — копии; при изменениях в Pier сверять со `spec/epwa.json`.

В Pier редактор читает файлы через `epwa.dialog.open`/`epwa.fs.read`, пишет через
`epwa.dialog.save`/`epwa.fs.write`, а чужие адреса — через `epwa.net.fetch` (запрос
делает хост, CSP страницы его не касается; отсюда `files` и `network` в манифесте). В
браузере CSP магазина (`connect-src 'self'`) пускает только манифесты своего сайта;
для чужого адреса редактор предлагает открыть себя в Pier (адрес уходит через
`handoff`) или вставить JSON.

**Курица и яйцо.** Сборка читает манифесты из сети, а манифест нового приложения
магазина появится в сети только после выкладки этой же сборкой. Поэтому адреса
`https://apps.bythe.net/…` из `catalog.json` сборка берёт из `src/` (файл по тому же
пути; иконку и скриншоты — тоже), а `PIER_CHECK` получает локальный файл, а не адрес
(правила origin линтер к файлу не применяет — их проверяет сама сборка). Своим
`.css`/`.js` в `src/manifest/` сборка ставит метку версии `?v=` — и в `index.html`,
и в `import` модулей — одну на всю папку.

`src/pier-launch.js` — копия канонического `Web/pier-launch.js` из репозитория Pier.
Обновлять копированием.

## Проверка локально

```bash
node build.mjs && cd dist && python3 -m http.server 8766
```

## Выкладка

```bash
deploy/deploy.sh
```

Сервер сам пересобирает магазин каждые 15 минут (`deploy/refresh.sh` по cron):
подтягивает каталог из GitHub, читает живые манифесты и выкладывает результат.
Поэтому правка манифеста сайта (имя, описание, `categories`, `translations`, иконка)
появляется в магазине сама, без PR. Если сборка не прошла, витрина остаётся прежней, а
причина — в `/opt/apps.bythe.net/.last-build.log`.

Ручная выкладка — `deploy/deploy.sh`. Скрипт собирает `dist/`, копирует его через `rsync` в `/opt/apps.bythe.net/site` на
`135.181.155.244` и поднимает `deploy/compose.yml`. Статику раздаёт `static-web-server`
(настройки и заголовки — `deploy/sws.toml`) за Traefik сервера: сеть `public`,
сертификат Let's Encrypt (`certresolver=le`). Хост и путь меняются переменными
`DEPLOY_HOST` и `DEPLOY_PATH`.
