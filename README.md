# Pier Store — apps.bythe.net

Каталог приложений для [Pier](https://github.com/roman-yerin/pier). Pier ставит магазин
сам при первом запуске; в браузере это обычный сайт.

Приложения в магазине — обычные сайты с web app manifest. Кнопка «Получить» открывает
ссылку `epwa://launch?manifest=…` (`src/pier-launch.js`), дальше Pier показывает свой
диалог установки с разрешениями. Особых прав у магазина нет.

## Добавить приложение

Добавьте запись в `catalog.json` и отправьте PR:

```json
{
  "manifest": "https://example.com/manifest.webmanifest",
  "categories": ["productivity"],
  "featured": false,
  "description": { "en": "One line in English.", "ru": "Одна строка по-русски." }
}
```

- `manifest` — обязательно. Имя, иконку, адрес и разрешения (`epwa.permissions`)
  сборка берёт из самого манифеста.
- `categories` — из `productivity`, `communication`, `music`, `media`, `developer`,
  `utilities`, `education`, `finance`, `games`, `other`.
- `description` — необязательно; без неё берётся `description` манифеста (на одном языке).
- В манифесте нужны PNG-иконка с `purpose: "any"`, `start_url` и `scope` на том же
  origin, что и манифест, и https. Скриншоты (`screenshots`) — по желанию, до шести.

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
русском — `strings.mjs` (страницы `/` и `/ru/`; русская система открывает `/ru/`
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

Скрипт собирает `dist/`, копирует его через `rsync` в `/opt/apps.bythe.net/site` на
`135.181.155.244` и поднимает `deploy/compose.yml`. Статику раздаёт `static-web-server`
(настройки и заголовки — `deploy/sws.toml`) за Traefik сервера: сеть `public`,
сертификат Let's Encrypt (`certresolver=le`). Хост и путь меняются переменными
`DEPLOY_HOST` и `DEPLOY_PATH`.
