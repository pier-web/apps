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

import { readFile, writeFile, mkdir, rm, cp } from 'node:fs/promises';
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

// Те же имена, что принимает Pier (docs/pier.md, «Разрешения»). Неизвестное —
// ошибка: Pier его отбросит, а магазин показал бы обещание, которого нет.
const KNOWN_PERMISSIONS = new Set([
  'files', 'network', 'bluetooth', 'usb', 'hid', 'serial', 'midi', 'notifications',
  'camera', 'microphone', 'location', 'clipboard-read', 'screen',
]);
const CATEGORIES = new Set([
  'productivity', 'communication', 'music', 'media', 'developer', 'utilities',
  'education', 'finance', 'games', 'other',
]);

class CatalogError extends Error {}

async function fetchChecked(url, accept) {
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

function localized(value) {
  if (value == null) return null;
  if (typeof value === 'string') return { en: value, ru: value };
  if (typeof value.en !== 'string' && typeof value.ru !== 'string') {
    throw new CatalogError('description must be a string or {en, ru}');
  }
  return { en: value.en ?? value.ru, ru: value.ru ?? value.en };
}

const run = promisify(execFile);

async function pierCheck(manifestURL) {
  const binary = process.env.PIER_CHECK;
  if (!binary) return [];
  try {
    const { stdout } = await run(binary, ['check', manifestURL, '--json'], { timeout: 60_000 });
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

async function loadApp(entry) {
  if (!entry || typeof entry.manifest !== 'string') throw new CatalogError('entry without "manifest"');
  const manifestURL = new URL(entry.manifest);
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

  const categories = entry.categories ?? ['other'];
  const badCategory = categories.filter((c) => !CATEGORIES.has(c));
  if (badCategory.length) throw new CatalogError(`${manifestURL.href}: unknown categories ${badCategory.join(', ')}`);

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
  const description = localized(entry.description) ?? localized(manifest.description) ?? { en: '', ru: '' };
  return {
    record: {
      slug,
      name,
      manifest: manifestURL.href,
      startURL: startURL.href,
      origin: manifestURL.origin,
      description,
      categories,
      featured: !!entry.featured,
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
  const noscript = `<ul class="noscript">${apps.map((a) => `<li><a href="${escapeHTML(a.startURL)}">${escapeHTML(a.name)}</a> — ${escapeHTML(a.description[lang] || a.description.en)}</li>`).join('')}</ul>`;
  const data = {
    lang, root, path: t.path, noscript,
    title: escapeHTML(t.title),
    description: escapeHTML(t.description),
    storeData: JSON.stringify({ lang, root, ui: t.ui, categories: t.categories, perms: t.perms, apps,
      pierDownload: 'https://github.com/roman-yerin/pier/releases/latest/download/Pier.dmg',
      catalogURL: 'https://github.com/pier-web/apps/blob/main/catalog.json' }).replace(/</g, '\\u003c'),
  };
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    if (!(key in data)) throw new Error(`template key {{${key}}} is unknown`);
    return data[key];
  });
}

async function main() {
  const catalog = JSON.parse(await readFile(path.join(ROOT, 'catalog.json'), 'utf8'));
  const seen = new Set();
  const loaded = [];
  const failures = [];
  for (const entry of catalog.apps || []) {
    if (seen.has(entry.manifest)) { failures.push(`${entry.manifest}: listed twice`); continue; }
    seen.add(entry.manifest);
    process.stdout.write(`• ${entry.manifest}\n`);
    try {
      loaded.push(await loadApp(entry));
    } catch (error) {
      failures.push(error instanceof CatalogError ? error.message : `${entry.manifest}: ${error.message}`);
    }
  }
  if (failures.length) {
    console.error('\nCatalog is not buildable:\n' + failures.map((f) => `  ✗ ${f}`).join('\n'));
    process.exit(1);
  }

  await rm(OUT, { recursive: true, force: true });
  await mkdir(path.join(OUT, 'icons'), { recursive: true });
  await mkdir(path.join(OUT, 'shots'), { recursive: true });
  await cp(SRC, OUT, { recursive: true, filter: (p) => !p.endsWith('index.html') });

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
