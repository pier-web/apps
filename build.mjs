#!/usr/bin/env node
// Сборка Pier Store: catalog.json + живые манифесты → статический сайт в dist/.
//
//   node build.mjs                 собрать dist/
//   PIER_CHECK=…/web-runtime node build.mjs   то же + линтер Pier на каждый манифест
//
// Почему сборка, а не загрузка манифестов в браузере: страница не зависит от
// CORS и доступности чужих сайтов, иконки лежат у нас (никакого хотлинка и
// трекинга посетителя магазина), а сломанный манифест ломает сборку, а не витрину —
// в магазин не попадает то, что Pier не сможет установить.
//
// Без зависимостей: только Node 18+ (fetch, AbortSignal.timeout).

import { readFile, writeFile, mkdir, rm, cp, readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STRINGS } from './strings.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(ROOT, 'dist');
const SRC = path.join(ROOT, 'src');
const TIMEOUT_MS = 15_000;
const USER_AGENT = 'PierStoreBuilder/1';
// Свой сайт магазина. Его приложения (Manifest Editor на /manifest/) сборка читает
// из src/, а не из сети: иначе новое приложение не попало бы в каталог, пока не
// выложено, а выложить его можно только сборкой — курица и яйцо. Так же и
// правка их манифеста видна в витрине той же выкладкой, а не следующей.
const SELF_ORIGIN = 'https://apps.bythe.net';

// Приложения из зоны .pier (https://<имя>.pier/) обычным fetch не достать: имя
// находится через DNS зоны или Mainline DHT, файлы приходят по p2p (iroh). Их
// забирает помощник Pier `pier-overlay fetch`: он проверяет подпись зоны и хеш
// выпуска и кладёт файлы в кэш, дальше сборка читает их как свои из src/.
//   PIER_OVERLAY=…/pier-overlay — путь к помощнику (по умолчанию — из Pier.app);
//   кэш — .cache/pier (в .gitignore).
const PIER_OVERLAY = process.env.PIER_OVERLAY || '/Applications/Pier.app/Contents/Helpers/pier-overlay';
const PIER_CACHE = path.join(ROOT, '.cache', 'pier');

// Те же имена, что принимает Pier (docs/pier.md, «Разрешения»). Неизвестное —
// ошибка: Pier его отбросит, а магазин показал бы обещание, которого нет.
const KNOWN_PERMISSIONS = new Set([
  'files', 'network', 'bluetooth', 'usb', 'hid', 'hid-input', 'serial', 'midi', 'notifications',
  'camera', 'microphone', 'location', 'clipboard-read', 'screen', 'printers', 'signature', 'keys',
]);
// Категории — из `categories` самого манифеста, по списку известных значений W3C
// (https://github.com/w3c/manifest/wiki/Categories). Незнакомые пропускаем, нет
// ни одной — «other»: категория витрины не повод ломать сборку.
const CATEGORIES = new Set([
  'books', 'business', 'education', 'entertainment', 'finance', 'fitness', 'food', 'games',
  'government', 'health', 'kids', 'lifestyle', 'magazines', 'medical', 'music', 'navigation',
  'news', 'personalization', 'photo', 'politics', 'productivity', 'security', 'shopping',
  'social', 'sports', 'travel', 'utilities', 'weather',
]);
const LANGS = ['en', 'ru'];

class CatalogError extends Error {}

/** Адрес на своём сайте → файл в src/ (папка — её index.html); чужой адрес — null. */
function localSource(url) {
  const u = new URL(url);
  if (u.origin !== SELF_ORIGIN) return null;
  const relative = decodeURIComponent(u.pathname).replace(/^\/+/, '');
  const file = path.join(SRC, relative.endsWith('/') || !relative ? relative + 'index.html' : relative);
  if (!file.startsWith(SRC + path.sep)) throw new CatalogError(`${url}: path escapes src/`);
  return file;
}

const isPierZone = (url) => new URL(url).hostname.endsWith('.pier');
const pierFetches = new Map();

/** Папка текущего выпуска приложения <имя>.pier — один раз на имя за сборку. */
function pierRelease(host) {
  if (!pierFetches.has(host)) {
    pierFetches.set(host, (async () => {
      try {
        const { stdout } = await run(PIER_OVERLAY, ['fetch', host, '--cache', PIER_CACHE], { timeout: 120_000 });
        return JSON.parse(stdout).dir;
      } catch (error) {
        const reason = error.code === 'ENOENT' ? `no pier-overlay at ${PIER_OVERLAY} (set PIER_OVERLAY)` : error.stderr?.trim() || error.message;
        throw new CatalogError(`${host}: cannot fetch from the .pier zone: ${reason}`);
      }
    })());
  }
  return pierFetches.get(host);
}

/** Адрес в зоне .pier → файл в скачанном выпуске (папка — её index.html). */
async function pierSource(url) {
  const u = new URL(url);
  const dir = await pierRelease(u.hostname);
  const relative = decodeURIComponent(u.pathname).replace(/^\/+/, '');
  const file = path.join(dir, relative.endsWith('/') || !relative ? relative + 'index.html' : relative);
  if (!file.startsWith(dir + path.sep)) throw new CatalogError(`${url}: path escapes the release`);
  return file;
}

async function fetchChecked(url, accept) {
  const local = isPierZone(url) ? await pierSource(url) : localSource(url);
  if (local) {
    try {
      return new Response(await readFile(local));
    } catch {
      throw new CatalogError(`${url}: no such file ${path.relative(ROOT, local)}`);
    }
  }
  const response = await fetch(url, {
    headers: { 'user-agent': USER_AGENT, accept },
    redirect: 'follow',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new CatalogError(`${url}: HTTP ${response.status}`);
  return response;
}

// Правила Pier для установки по сети: https (http — только localhost), а
// start_url и scope — того же origin, что и манифест.
function checkTransport(url) {
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new CatalogError(`${url.href}: manifest must be served over https`);
  }
}

const sizeOf = (icon) => Math.max(0, ...String(icon.sizes || '').split(/\s+/)
  .map((s) => parseInt(s.split('x')[0], 10)).filter(Number.isFinite));

// Иконка для витрины: самая крупная PNG c purpose «any» (maskable обрезана
// под маску и на витрине выглядит чужой). SVG пропускаем — Pier ставит PNG.
function pickIcon(icons) {
  const candidates = (icons || []).filter((icon) => {
    const purposes = String(icon.purpose || 'any').split(/\s+/);
    const png = !icon.type || icon.type === 'image/png' || /\.png($|\?)/i.test(icon.src || '');
    return icon.src && png && purposes.includes('any');
  });
  candidates.sort((a, b) => sizeOf(b) - sizeOf(a));
  return candidates[0] || null;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

// Кириллица — латиницей: адрес карточки (#/app/fonoteka-…) читается и
// пересылается без процент-кодирования.
const TRANSLIT = Object.fromEntries([...'абвгдеёжзийклмнопрстуфхцчшщъыьэюя'].map((c, i) => [c,
  ['a', 'b', 'v', 'g', 'd', 'e', 'e', 'zh', 'z', 'i', 'y', 'k', 'l', 'm', 'n', 'o', 'p', 'r', 's', 't', 'u', 'f',
   'kh', 'ts', 'ch', 'sh', 'shch', '', 'y', '', 'e', 'yu', 'ya'][i]]));

function slugOf(manifestURL, name) {
  const base = [...(name || '').toLowerCase()].map((c) => TRANSLIT[c] ?? c).join('')
    .normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  // Хвост от адреса манифеста: два приложения с одним именем не столкнутся.
  const tail = createHash('sha256').update(manifestURL).digest('hex').slice(0, 6);
  return `${base || 'app'}-${tail}`;
}

// Имя и описание на языках витрины: свои у манифеста — на его `lang`, переводы —
// из `translations` (предложение W3C, Manifest Incubations: {"ru": {"name",
// "description"}}). Чего нет — показываем как в манифесте.
function localized(manifest, field) {
  const base = typeof manifest[field] === 'string' ? manifest[field].trim() : '';
  const own = String(manifest.lang || '').toLowerCase().split('-')[0];
  const out = { default: base };
  for (const lang of LANGS) {
    const tr = manifest.translations?.[lang]?.[field];
    if (typeof tr === 'string' && tr.trim()) out[lang] = tr.trim();
    else if (own === lang && base) out[lang] = base;
  }
  return out;
}

const run = promisify(execFile);

async function pierCheck(manifestURL) {
  const binary = process.env.PIER_CHECK;
  if (!binary) return [];
  // Свой манифест ещё может быть не выложен — линтер читает файл из src/ (без
  // правил origin: у локального файла их нет, это проверяет loadApp выше).
  // Приложение .pier линтер Pier открывает сам, через тот же помощник.
  const target = isPierZone(manifestURL) ? manifestURL : localSource(manifestURL) ?? manifestURL;
  try {
    const { stdout } = await run(binary, ['check', target, '--json'], { timeout: 60_000 });
    return JSON.parse(stdout);
  } catch (error) {
    // Код 1 — в манифесте ошибки: отчёт всё равно в stdout.
    if (error.code === 1 && error.stdout) {
      const findings = JSON.parse(error.stdout);
      const errors = findings.filter((f) => f.level === 'error').map((f) => f.message);
      throw new CatalogError(`${manifestURL}: Pier check failed: ${errors.join('; ')}`);
    }
    throw new CatalogError(`${manifestURL}: Pier check did not run: ${error.message}`);
  }
}

async function loadApp(address, featured) {
  if (typeof address !== 'string') throw new CatalogError('every entry of "apps" is a manifest address');
  const manifestURL = new URL(address);
  checkTransport(manifestURL);
  const manifest = await (await fetchChecked(manifestURL, 'application/manifest+json, application/json')).json();

  const name = String(manifest.name || manifest.short_name || '').trim();
  if (!name) throw new CatalogError(`${manifestURL.href}: manifest has no name`);
  const startURL = new URL(manifest.start_url || '.', manifestURL);
  if (startURL.origin !== manifestURL.origin) {
    throw new CatalogError(`${manifestURL.href}: start_url ${startURL.href} is on another origin`);
  }
  if (manifest.scope && new URL(manifest.scope, manifestURL).origin !== manifestURL.origin) {
    throw new CatalogError(`${manifestURL.href}: scope is on another origin`);
  }

  const permissions = manifest.epwa?.permissions ?? [];
  if (!Array.isArray(permissions)) throw new CatalogError(`${manifestURL.href}: epwa.permissions is not a list`);
  const unknown = permissions.filter((p) => !KNOWN_PERMISSIONS.has(p));
  if (unknown.length) throw new CatalogError(`${manifestURL.href}: unknown permissions ${unknown.join(', ')}`);

  const known = (Array.isArray(manifest.categories) ? manifest.categories : [])
    .map((c) => String(c).trim().toLowerCase()).filter((c) => CATEGORIES.has(c));
  const categories = known.length ? [...new Set(known)] : ['other'];

  const icon = pickIcon(manifest.icons);
  if (!icon) throw new CatalogError(`${manifestURL.href}: no PNG icon with purpose "any"`);
  const iconURL = new URL(icon.src, manifestURL);
  const iconBytes = Buffer.from(await (await fetchChecked(iconURL, 'image/png')).arrayBuffer());
  if (!iconBytes.subarray(0, 4).equals(PNG_MAGIC)) throw new CatalogError(`${iconURL.href}: icon is not a PNG`);

  const screenshots = [];
  for (const shot of (manifest.screenshots || []).slice(0, 6)) {
    if (!shot.src) continue;
    try {
      const shotURL = new URL(shot.src, manifestURL);
      const bytes = Buffer.from(await (await fetchChecked(shotURL, 'image/*')).arrayBuffer());
      screenshots.push({ bytes, ext: path.extname(shotURL.pathname) || '.png', label: shot.label || '' });
    } catch (error) {
      // Скриншот — украшение: без него приложение в магазине остаётся.
      console.warn(`  ! screenshot skipped: ${error.message}`);
    }
  }

  await pierCheck(manifestURL.href);

  const slug = slugOf(manifestURL.href, name);
  return {
    record: {
      slug,
      name,
      names: localized(manifest, 'name'),
      description: localized(manifest, 'description'),
      manifest: manifestURL.href,
      startURL: startURL.href,
      origin: manifestURL.origin,
      categories,
      featured,
      permissions,
      themeColor: manifest.theme_color || manifest.background_color || null,
      icon: `icons/${slug}.png`,
      screenshots: screenshots.map((s, i) => ({ src: `shots/${slug}-${i + 1}${s.ext}`, label: s.label })),
    },
    iconBytes,
    screenshots,
  };
}

// --- Разметка ------------------------------------------------------------------
// Интерфейс магазина рисует app.js из данных, вшитых в страницу (без лишнего
// запроса за apps.json при запуске). Без скрипта — простой список со ссылками,
// его же читают поисковики. Две версии: / (en) и /ru/ (ru), тексты в strings.mjs.

const escapeHTML = (text) => String(text).replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function renderPage(template, apps, lang) {
  const t = STRINGS[lang];
  const root = lang === 'en' ? '' : '../';
  const noscript = `<ul class="noscript">${apps.map((a) => `<li><a href="${escapeHTML(a.startURL)}">${escapeHTML(a.names[lang] || a.name)}</a> — ${escapeHTML(a.description[lang] || a.description.default)}</li>`).join('')}</ul>`;
  const data = {
    lang, root, path: t.path, noscript,
    title: escapeHTML(t.title),
    description: escapeHTML(t.description),
    storeData: JSON.stringify({ lang, root, ui: t.ui, categories: t.categories, perms: t.perms, apps,
      pierDownload: {
        mac: 'https://github.com/pier-web/pier/releases/latest/download/Pier.dmg',
        windows: 'https://github.com/pier-web/pier/releases/latest/download/Pier-Setup-x64.exe',
        windowsArm: 'https://github.com/pier-web/pier/releases/latest/download/Pier-Setup-arm64.exe',
        linux: 'https://github.com/pier-web/pier/releases/latest/download/Pier-linux-x86_64.AppImage',
        linuxDeb: 'https://github.com/pier-web/pier/releases/latest/download/Pier-linux-x86_64.deb',
        linuxRpm: 'https://github.com/pier-web/pier/releases/latest/download/Pier-linux-x86_64.rpm',
      },
      catalogURL: 'https://github.com/pier-web/apps/blob/main/catalog.json' }).replace(/</g, '\\u003c'),
  };
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    if (!(key in data)) throw new Error(`template key {{${key}}} is unknown`);
    return data[key];
  });
}

const versionOf = async (file) => createHash('sha256').update(await readFile(file)).digest('hex').slice(0, 8);

/**
 * Приложения в подпапках src/ (src/manifest/ — Manifest Editor, src/calculator/ —
 * Calculator, src/passwords/ — Passwords, src/media-server/ — Media Server, src/packplace/ —
 * Packplace): метка версии, как у витрины, — у ссылок
 * на .css/.js в index.html и
 * у import в модулях,
 * иначе часовой кэш отдал бы новый app.js со старым lint.js.
 */
async function versionApps() {
  for (const dir of ['manifest', 'calculator', 'passwords', 'media-server', 'packplace']) {
    const srcDir = path.join(SRC, dir);
    const outDir = path.join(OUT, dir);
    // Своим файлам — одна метка на всю папку: import тянет import, и метка по
    // одному файлу не заметила бы правку в его зависимости.
    const hash = createHash('sha256');
    for (const name of (await readdir(srcDir)).sort()) hash.update(name).update(await readFile(path.join(srcDir, name)));
    const own = hash.digest('hex').slice(0, 8);
    const stamp = async (text, pattern) => {
      let result = text;
      for (const match of [...text.matchAll(pattern)]) {
        const ref = match[2];
        const file = path.resolve(srcDir, ref);
        if (!file.startsWith(SRC + path.sep)) continue;
        const version = ref.startsWith('../') ? await versionOf(file) : own;
        result = result.replace(match[0], `${match[1]}${ref}?v=${version}${match[3]}`);
      }
      return result;
    };
    const html = path.join(outDir, 'index.html');
    await writeFile(html, await stamp(await readFile(html, 'utf8'), /((?:src|href)=")((?:\.\.\/)?[\w.-]+\.(?:css|js))(")/g));
    for (const name of (await readdir(srcDir)).filter((n) => n.endsWith('.js'))) {
      const file = path.join(outDir, name);
      await writeFile(file, await stamp(await readFile(file, 'utf8'), /(from ')((?:\.\.?\/)[\w.-]+\.js)(')/g));
    }
  }
}

// Помощник установки Pier (pier-launch.js) — с CDN Pier, а не копией в репозитории:
// исправления (как Linux) доходят до магазина ближайшей пересборкой. Импорт прямо с
// CDN здесь не годится: приложения магазина (Packplace, Passwords…) работают и без
// сети, а модуль, недоступный при загрузке, ломает всю страницу. Поэтому сборка кладёт
// свежий файл в src/ (в .gitignore) и дальше он едет как свой. CDN недоступен —
// остаётся прошлый скачанный; его нет вовсе — сборка падает.
const PIER_LAUNCH_URL = 'https://pier.bythe.net/launch/v1.js';

async function refreshPierLaunch() {
  const file = path.join(SRC, 'pier-launch.js');
  try {
    const response = await fetch(PIER_LAUNCH_URL, {
      headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const text = await response.text();
    if (!/export function launchApp/.test(text)) throw new Error('not the Pier launch helper');
    await writeFile(file, text);
  } catch (error) {
    try {
      await readFile(file);
      console.warn(`  ! ${PIER_LAUNCH_URL}: ${error.message}; keeping the last downloaded copy`);
    } catch {
      throw new CatalogError(`${PIER_LAUNCH_URL}: ${error.message}, and there is no earlier copy in src/`);
    }
  }
}

async function main() {
  await refreshPierLaunch();
  const catalog = JSON.parse(await readFile(path.join(ROOT, 'catalog.json'), 'utf8'));
  const seen = new Set();
  const loaded = [];
  const failures = [];
  // Каталог — только адреса манифестов; всё о приложении берётся из манифеста.
  // Своё у витрины одно — какие приложения в избранном.
  const featured = new Set(catalog.featured || []);
  for (const address of featured) {
    if (!(catalog.apps || []).includes(address)) failures.push(`${address}: featured but not in "apps"`);
  }
  for (const address of catalog.apps || []) {
    if (seen.has(address)) { failures.push(`${address}: listed twice`); continue; }
    seen.add(address);
    process.stdout.write(`• ${address}\n`);
    try {
      loaded.push(await loadApp(address, featured.has(address)));
    } catch (error) {
      failures.push(error instanceof CatalogError ? error.message : `${address}: ${error.message}`);
    }
  }
  if (failures.length) {
    console.error('\nCatalog is not buildable:\n' + failures.map((f) => `  ✗ ${f}`).join('\n'));
    process.exit(1);
  }

  await rm(OUT, { recursive: true, force: true });
  await mkdir(path.join(OUT, 'icons'), { recursive: true });
  await mkdir(path.join(OUT, 'shots'), { recursive: true });
  // index.html витрины — шаблон, его рендерит renderPage ниже; остальное (и
  // приложения магазина в своих папках) — как есть, с метками версий ниже.
  await cp(SRC, OUT, { recursive: true, filter: (p) => p !== path.join(SRC, 'index.html') });
  await versionApps();

  const apps = loaded.map((a) => a.record)
    .sort((a, b) => (b.featured - a.featured) || a.name.localeCompare(b.name));
  for (const app of loaded) {
    await writeFile(path.join(OUT, app.record.icon), app.iconBytes);
    for (const [i, shot] of app.screenshots.entries()) {
      await writeFile(path.join(OUT, app.record.screenshots[i].src), shot.bytes);
    }
  }
  await writeFile(path.join(OUT, 'apps.json'),
    JSON.stringify({ generated: new Date().toISOString(), apps }, null, 2) + '\n');

  // Метка версии у своих файлов: сервер отдаёт их с часовым кэшем, и без неё
  // окно Pier после выкладки показывало бы старый store.css.
  let template = await readFile(path.join(SRC, 'index.html'), 'utf8');
  for (const name of ['app.css', 'app.js', 'boot.js']) {
    const version = createHash('sha256').update(await readFile(path.join(SRC, name))).digest('hex').slice(0, 8);
    template = template.replaceAll(`{{root}}${name}"`, `{{root}}${name}?v=${version}"`);
  }
  await writeFile(path.join(OUT, 'index.html'), renderPage(template, apps, 'en'));
  await mkdir(path.join(OUT, 'ru'), { recursive: true });
  await writeFile(path.join(OUT, 'ru', 'index.html'), renderPage(template, apps, 'ru'));
  console.log(`\nBuilt ${apps.length} app(s) → ${path.relative(process.cwd(), OUT) || OUT}`);
}

main().catch((error) => { console.error(error); process.exit(1); });
