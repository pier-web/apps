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

Нужен только Node 18+, зависимостей нет. Сборка тянет живые манифесты и кладёт иконки
и скриншоты в `dist/`, так что страница не зависит от чужих сайтов и не ходит к ним из
браузера посетителя. Если какой-то манифест не годится для установки в Pier, сборка
падает, и в магазин он не попадает.

Интерфейс — приложение, а не сайт: боковая панель (поиск, обзор, категории,
«Добавить приложение») и вид справа. Его рисует `src/app.js` из данных, которые
сборка вшивает в страницу; оформление — `src/app.css`, тексты на английском и
русском — `strings.mjs`. Тема — по системе: macOS, Windows 11 (Fluent) или GNOME
(libadwaita); посмотреть чужую — `?os=windows|linux|mac` (страницы `/` и `/ru/`; русская система открывает `/ru/`
сама). В окне Pier боковая панель и верх вида служат тайтлбаром.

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
