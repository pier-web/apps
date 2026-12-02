// Passwords — интерфейс. Криптография — vault.js, коды — totp.js, генератор —
// generator.js, CSV — csv.js (все без DOM, с тестами в test/passwords.test.mjs);
// где лежит шифротекст — storage.js. Здесь: экраны создания и блокировки, список и
// карточка записи, генератор, настройки, буфер обмена, автоблокировка и Pier.
//
// Правило, на котором держится всё остальное: открытый текст хранилища живёт только
// в памяти этой страницы (session) и только пока хранилище открыто. На диск, в
// localStorage и в кэш сервис-воркера уходит лишь то, что не секрет: язык, тайм-аут
// блокировки, настройки генератора.

import {
  createVault, parseVaultFile, openPasswordSlot, makePasswordSlot, makeDeviceSlot, openDeviceSlot,
  encryptContent, decryptContent, contentKey, backupOf, vaultFile, toB64, fromB64, wipe, VaultError,
} from './vault.js';
import { parseTotp, totp, groupCode, forgetTotpKeys } from './totp.js';
import { generate, estimateStrength, levelOf } from './generator.js';
import { importCSV, exportCSV } from './csv.js';
import { openStore, memoryStore } from './storage.js';
import { launchApp, canInstallApp, PIER_DOWNLOAD_URL } from '../pier-launch.js';

const epwa = window.epwa;
const root = document.documentElement;
const params = new URLSearchParams(location.search);
const DEMO = params.has('demo');
const realMac = /mac|iphone|ipad/i.test((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '');
const OS = root.dataset.os || 'mac';
const MANIFEST_URL = new URL('manifest.webmanifest', location.href).href;

// ---------- Настройки (не секрет) ----------
const prefs = {
  get(key, fallback) {
    if (DEMO) return fallback;
    try { const raw = localStorage.getItem(`passwords.${key}`); return raw == null ? fallback : JSON.parse(raw); } catch { return fallback; }
  },
  set(key, value) {
    if (DEMO) return;
    try { localStorage.setItem(`passwords.${key}`, JSON.stringify(value)); } catch { /* приватное окно */ }
  },
};

const wantsRu = (navigator.language || '').toLowerCase().startsWith('ru');
let lang = params.get('lang') || prefs.get('lang', null) || (wantsRu ? 'ru' : 'en');
if (!['en', 'ru'].includes(lang)) lang = 'en';
const T = (en, ru) => (lang === 'ru' ? ru : en);

const settings = {
  idleMinutes: 5,        // блокировка после бездействия
  hiddenSeconds: 60,     // после скрытия окна: 0 — сразу, -1 — не блокировать
  clipSeconds: 30,       // очистка буфера обмена
  ...prefs.get('settings', {}),
};
let genOpts = {
  kind: 'chars', length: 20, lower: true, upper: true, digits: true, symbols: true, avoidAmbiguous: false,
  words: 5, separator: '-', capitalize: true, number: true, syllables: 5,
  ...prefs.get('generator', {}),
};
const saveSettings = () => prefs.set('settings', settings);

// ---------- Состояние ----------
const store = DEMO ? memoryStore() : openStore(epwa);
let file = null;          // разобранный файл хранилища: слоты + шифротекст
let session = null;       // { vk: Uint8Array, key: CryptoKey, content } — только пока открыто
const ui = { filter: { kind: 'all' }, query: '', selected: null, draft: null, view: 'list', reveal: false, gateError: '' };
const caps = { pier: !!epwa, auth: null, keys: false, clipboardRead: false };

// ---------- DOM ----------
const $ = (id) => document.getElementById(id);
const gateEl = $('gate');
const shellEl = $('shell');
const sideEl = $('side');
const listBar = $('list-bar');
const itemsEl = $('items');
const itemsEmpty = $('items-empty');
const detailEl = $('detail');
const generatorDialog = $('generator');
const settingsDialog = $('settings');
const helpDialog = $('help');
const askDialog = $('ask');
const fileInput = $('file-input');
const toastEl = $('toast');

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'value') node.value = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of [].concat(children)) if (child != null && child !== false) node.append(child);
  return node;
}
const SVG_NS = 'http://www.w3.org/2000/svg';
function icon(name, size = 18) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })) svg.setAttribute(k, v);
  for (const d of ICONS[name]) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}
const ICONS = {
  search: ['M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13z', 'M15.5 15.5L20 20'],
  plus: ['M12 5v14', 'M5 12h14'],
  minus: ['M6 12h12'],
  lock: ['M6 11h12v9H6z', 'M8.5 11V8a3.5 3.5 0 0 1 7 0v3'],
  gear: ['M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4z', 'M19.4 13.5a7.6 7.6 0 0 0 0-3l2-1.6-2-3.4-2.4 1a7.5 7.5 0 0 0-2.6-1.5L14 2.5h-4l-.4 2.5A7.5 7.5 0 0 0 7 6.5l-2.4-1-2 3.4 2 1.6a7.6 7.6 0 0 0 0 3l-2 1.6 2 3.4 2.4-1a7.5 7.5 0 0 0 2.6 1.5l.4 2.5h4l.4-2.5a7.5 7.5 0 0 0 2.6-1.5l2.4 1 2-3.4z'],
  help: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M9.6 9.4a2.5 2.5 0 1 1 3.4 2.4c-.6.3-1 .8-1 1.5v.4', 'M12 16.8v.1'],
  dice: ['M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z', 'M8.5 8.5v.01', 'M15.5 15.5v.01', 'M12 12v.01', 'M15.5 8.5v.01', 'M8.5 15.5v.01'],
  copy: ['M8 8h11v12H8z', 'M5 16V4h11'],
  eye: ['M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z', 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z'],
  eyeOff: ['M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z', 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M4 4l16 16'],
  star: ['M12 3.8l2.5 5.1 5.6.8-4.1 4 1 5.6-5-2.6-5 2.6 1-5.6-4.1-4 5.6-.8z'],
  clock: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 7.5V12l3 2'],
  shield: ['M12 3l7.5 3v6c0 4.4-3.2 8-7.5 9-4.3-1-7.5-4.6-7.5-9V6z', 'M12 8.5v4', 'M12 15.8v.1'],
  repeat: ['M17 3l3 3-3 3', 'M4 12v-2a4 4 0 0 1 4-4h12', 'M7 21l-3-3 3-3', 'M20 12v2a4 4 0 0 1-4 4H4'],
  folder: ['M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z'],
  tag: ['M3.5 12.5V4.5h8l9 9-8 8z', 'M8 9v.01'],
  all: ['M4.5 4.5h6v6h-6z', 'M13.5 4.5h6v6h-6z', 'M4.5 13.5h6v6h-6z', 'M13.5 13.5h6v6h-6z'],
  trash: ['M4 7h16', 'M9 7V4.5h6V7', 'M6.5 7l1 13h9l1-13', 'M10 11v6', 'M14 11v6'],
  close: ['M6 6l12 12', 'M18 6L6 18'],
  edit: ['M4 20h4L19 9l-4-4L4 16z', 'M13.5 6.5l4 4'],
  back: ['M15 5l-7 7 7 7'],
  open: ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5'],
  touch: ['M8.2 19.5c1.2-1.8 1.8-4 1.8-6.5a2 2 0 0 1 4 0c0 1 0 2-.2 3', 'M5.3 16.5c.5-1.2.7-2.3.7-3.5a6 6 0 0 1 9.6-4.8', 'M18 10.5c.3.8.5 1.6.5 2.5 0 2.3-.4 4.4-1.1 6.3', 'M11.6 20.8c.8-1.4 1.3-3 1.6-4.6', 'M3.6 11.6A8.5 8.5 0 0 1 12 4.5c2 0 3.8.7 5.3 1.8'],
  key: ['M8 10h8v9a2 2 0 0 1-2 2h-4a2 2 0 0 1-2-2z', 'M10 10V3h4v7', 'M12 14.5v.01'],
  refresh: ['M19.5 12a7.5 7.5 0 1 1-2.2-5.3', 'M19.5 4.5v4.5H15'],
  filter: ['M4 6h16', 'M7 12h10', 'M10 18h4'],
  download: ['M12 4v11', 'M7 10l5 5 5-5', 'M5 20h14'],
  upload: ['M12 15V4', 'M7 9l5-5 5 5', 'M5 20h14'],
};

// ---------- Клавиши-подсказки ----------
const MOD = realMac ? '⌘' : 'Ctrl+';
const SHIFT = realMac ? '⇧' : 'Shift+';
const ALT = realMac ? '⌥' : 'Alt+';

/** Как называется системная проверка владельца на этой машине. */
function systemFactor() {
  if (OS === 'windows') return 'Windows Hello';
  if (OS === 'mac') return caps.auth?.biometry === 'none' ? T('your Mac password', 'пароль Mac') : 'Touch ID';
  return T('your system password', 'пароль системы');
}

// ---------- Мелочи ----------
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : toB64(crypto.getRandomValues(new Uint8Array(16))).replace(/[+/=]/g, ''));
const nowISO = () => new Date().toISOString();
let toastTimer = null;
function toast(text, kind = '') {
  toastEl.textContent = text;
  toastEl.className = `toast is-shown${kind ? ` toast--${kind}` : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.className = 'toast'; }, 2600);
}
function errorText(error) {
  if (error instanceof VaultError) {
    return {
      'wrong-password': T('That master password doesn’t open this vault.', 'Этот мастер-пароль не открывает хранилище.'),
      corrupt: T('The vault file is damaged or was changed outside the app.', 'Файл хранилища повреждён или изменён не приложением.'),
      format: T('This isn’t a Passwords vault file.', 'Это не файл хранилища «Паролей».'),
      missing: T('The saved key is gone. Use the master password.', 'Сохранённого ключа больше нет. Откройте мастер-паролем.'),
    }[error.code] || error.message;
  }
  const code = error?.code;
  if (code === 'E_CANCELLED') return T('Cancelled.', 'Отменено.');
  if (code === 'E_DENIED') return error.message || T('Not allowed.', 'Не разрешено.');
  if (code === 'E_UNAVAILABLE') return error.message || T('Not available right now.', 'Сейчас недоступно.');
  if (code === 'E_UNSUPPORTED') return T('This version of Pier can’t do that here.', 'Эта версия Pier здесь так не умеет.');
  return error?.message || String(error);
}
function hostOf(url) {
  try { return new URL(/^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`).hostname.replace(/^www\./, ''); } catch { return ''; }
}
function hrefOf(url) {
  const u = String(url || '').trim();
  if (!u) return null;
  const full = /^[a-z][a-z0-9+.-]*:/i.test(u) ? u : `https://${u}`;
  return /^https?:\/\//i.test(full) ? full : null;
}
function hueOf(text) {
  let h = 0;
  for (const c of String(text)) h = (h * 31 + c.codePointAt(0)) >>> 0;
  return h % 360;
}
function monogram(entry, size = 'm') {
  const label = entry.title || hostOf(entry.urls?.[0] || '') || '?';
  const letter = [...label.trim()][0]?.toUpperCase() || '?';
  return el('span', { class: `mono mono--${size}`, style: `--h:${hueOf(hostOf(entry.urls?.[0] || '') || label)}`, 'aria-hidden': 'true', text: letter });
}
/** Пароль посимвольно: цифры и знаки своим цветом — 0/O и l/1 не перепутать. */
function passwordSpans(text) {
  const frag = document.createDocumentFragment();
  for (const c of text) {
    const cls = /[0-9]/.test(c) ? 'ch ch--d' : /[A-Za-zА-Яа-яЁё]/.test(c) ? 'ch' : c === ' ' ? 'ch ch--sp' : 'ch ch--s';
    frag.append(el('span', { class: cls, text: c === ' ' ? '␣' : c }));
  }
  return frag;
}
const strengthLabel = (label) => ({
  empty: '', weak: T('Weak', 'Слабый'), fair: T('Fair', 'Средний'), good: T('Good', 'Хороший'),
  strong: T('Strong', 'Сильный'), excellent: T('Excellent', 'Отличный'),
}[label]);

function meter(result, { generated = false } = {}) {
  const segs = el('span', { class: 'meter__bar', 'aria-hidden': 'true' },
    [0, 1, 2, 3, 4].map((i) => el('i', { class: i <= result.level && result.label !== 'empty' ? 'on' : '' })));
  const bits = Math.round(result.bits);
  const words = result.label === 'empty' ? '' : `${strengthLabel(result.label)} · ${generated ? '' : '≈ '}${bits} ${T('bits', 'бит')}`;
  return el('span', { class: 'meter', dataset: { level: result.label } }, [segs, el('span', { class: 'meter__text', text: words })]);
}

// ---------- Содержимое хранилища ----------
function normalizeEntry(e = {}) {
  const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
  return {
    id: str(e.id) || uid(),
    title: str(e.title),
    username: str(e.username),
    password: str(e.password),
    urls: (Array.isArray(e.urls) ? e.urls : []).map(str).filter(Boolean),
    notes: str(e.notes),
    totp: str(e.totp),
    folder: str(e.folder),
    tags: (Array.isArray(e.tags) ? e.tags : []).map(str).filter(Boolean),
    favorite: !!e.favorite,
    fields: (Array.isArray(e.fields) ? e.fields : []).map((f) => ({ name: str(f?.name), value: str(f?.value), hidden: !!f?.hidden })).filter((f) => f.name || f.value),
    history: (Array.isArray(e.history) ? e.history : []).slice(0, 10).map((h) => ({ password: str(h?.password), changed: str(h?.changed) })),
    created: str(e.created) || nowISO(),
    updated: str(e.updated) || nowISO(),
  };
}
function normalizeContent(c) {
  return { version: 1, entries: (Array.isArray(c?.entries) ? c.entries : []).map(normalizeEntry) };
}
const entries = () => session?.content.entries || [];
const findEntry = (id) => entries().find((e) => e.id === id) || null;

// Сохранение. Шифрование стартует сразу (снимок содержимого — синхронно, тем же
// тиком), запись — по очереди: две правки подряд не перепутают версии файла.
let saving = Promise.resolve();
function persist({ content = true } = {}) {
  if (!session || !file) return saving;
  const boxPromise = content ? encryptContent(session.key, session.content) : Promise.resolve(file.vault);
  saving = saving.then(async () => {
    const box = await boxPromise;
    file = vaultFile({ slots: file.slots, box, created: file.created, updated: nowISO() });
    await store.save(JSON.stringify(file));
  }).catch((error) => toast(T(`Couldn’t save: ${errorText(error)}`, `Не удалось сохранить: ${errorText(error)}`), 'error'));
  return saving;
}

// ---------- Аудит: слабые и повторяющиеся ----------
const strengthCache = new Map();
function strengthOf(password) {
  if (!password) return null;
  let r = strengthCache.get(password);
  if (!r) { r = estimateStrength(password); strengthCache.set(password, r); }
  return r;
}
function audit() {
  const counts = new Map();
  for (const e of entries()) if (e.password) counts.set(e.password, (counts.get(e.password) || 0) + 1);
  const reused = new Set(entries().filter((e) => e.password && counts.get(e.password) > 1).map((e) => e.id));
  const weak = new Set(entries().filter((e) => e.password && strengthOf(e.password).level === 0).map((e) => e.id));
  return { reused, weak };
}

// ---------- Фильтры и поиск ----------
function filtered() {
  const { reused, weak } = audit();
  const f = ui.filter;
  const tokens = ui.query.toLowerCase().split(/\s+/).filter(Boolean);
  return entries().filter((e) => {
    if (f.kind === 'favorites' && !e.favorite) return false;
    if (f.kind === 'otp' && !parseTotp(e.totp)) return false;
    if (f.kind === 'weak' && !weak.has(e.id)) return false;
    if (f.kind === 'reused' && !reused.has(e.id)) return false;
    if (f.kind === 'folder' && e.folder !== f.value) return false;
    if (f.kind === 'tag' && !e.tags.includes(f.value)) return false;
    if (!tokens.length) return true;
    const hay = [e.title, e.username, e.folder, ...e.urls, ...e.tags, e.notes, ...e.fields.filter((x) => !x.hidden).map((x) => `${x.name} ${x.value}`)].join('\n').toLowerCase();
    return tokens.every((t) => hay.includes(t));
  }).sort((a, b) => (a.title || hostOf(a.urls[0] || '')).localeCompare(b.title || hostOf(b.urls[0] || ''), lang, { sensitivity: 'base' }));
}

function filterDefs() {
  const { reused, weak } = audit();
  const list = entries();
  const folders = [...new Set(list.map((e) => e.folder).filter(Boolean))].sort((a, b) => a.localeCompare(b, lang));
  const tags = [...new Set(list.flatMap((e) => e.tags))].sort((a, b) => a.localeCompare(b, lang));
  const count = (fn) => list.filter(fn).length;
  return {
    main: [
      { kind: 'all', icon: 'all', label: T('All Items', 'Все записи'), count: list.length },
      { kind: 'favorites', icon: 'star', label: T('Favorites', 'Избранное'), count: count((e) => e.favorite) },
      { kind: 'otp', icon: 'clock', label: T('One-Time Codes', 'Одноразовые коды'), count: count((e) => !!parseTotp(e.totp)) },
    ],
    security: [
      { kind: 'weak', icon: 'shield', label: T('Weak', 'Слабые'), count: weak.size, warn: weak.size > 0 },
      { kind: 'reused', icon: 'repeat', label: T('Reused', 'Повторяются'), count: reused.size, warn: reused.size > 0 },
    ],
    folders: folders.map((value) => ({ kind: 'folder', value, icon: 'folder', label: value, count: count((e) => e.folder === value) })),
    tags: tags.map((value) => ({ kind: 'tag', value, icon: 'tag', label: value, count: count((e) => e.tags.includes(value)) })),
  };
}
const sameFilter = (a, b) => a.kind === b.kind && (a.value || '') === (b.value || '');
function filterTitle(f = ui.filter) {
  const defs = filterDefs();
  return [...defs.main, ...defs.security, ...defs.folders, ...defs.tags].find((d) => sameFilter(d, f))?.label || T('All Items', 'Все записи');
}

// =====================================================================
// Экраны создания и блокировки
// =====================================================================
function gateHead(title, sub) {
  return el('header', { class: 'gate__head' }, [
    el('div', { class: 'gate__mark', 'aria-hidden': 'true' }, [keyMark()]),
    el('h1', { class: 'gate__title', text: title }),
    sub ? el('p', { class: 'gate__sub', text: sub }) : null,
  ]);
}
/** Знак приложения — латунный ключ, как на иконке. */
function keyMark() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 64 64');
  svg.setAttribute('width', '56');
  svg.setAttribute('height', '56');
  svg.innerHTML = '<circle cx="32" cy="17" r="11" fill="none" stroke="currentColor" stroke-width="5"/>'
    + '<path d="M29.5 28h5v27.5l-2.5 3-2.5-3z" fill="currentColor"/>'
    + '<path d="M34.5 38h6v4h-6zM34.5 45h4v4h-4z" fill="currentColor"/>';
  return svg;
}

function browserNotice() {
  if (caps.pier || DEMO) return null;
  const installable = canInstallApp();
  return el('aside', { class: 'notice' }, [
    el('p', { class: 'notice__text' }, [
      el('b', { text: T('You’re in a browser tab. ', 'Вы во вкладке браузера. ') }),
      T('The encrypted vault is kept in this browser’s storage for apps.bythe.net, which other pages of this site can also reach (they can’t read it without your master password, but they could delete it). Touch ID, Windows Hello and security keys work only in the installed app.',
        'Зашифрованное хранилище лежит в хранилище браузера для apps.bythe.net, к которому есть доступ и у других страниц этого сайта (прочитать его без мастер-пароля нельзя, но удалить — можно). Touch ID, Windows Hello и аппаратные ключи работают только в установленном приложении.'),
    ]),
    installable
      ? el('button', { class: 'btn btn--small', type: 'button', text: T('Open in Pier', 'Открыть в Pier'),
        onclick: () => launchApp({ manifest: MANIFEST_URL, onMissing: () => toast(T('Pier didn’t answer. Is it installed?', 'Pier не ответил. Он установлен?'), 'error') }) })
      : el('a', { class: 'btn btn--small', href: PIER_DOWNLOAD_URL, text: T('Get Pier', 'Скачать Pier') }),
  ]);
}

function passwordInput({ id, placeholder, autocomplete = 'current-password', oninput, onkeydown }) {
  const input = el('input', {
    class: 'field__input field__input--secret', id, type: 'password', placeholder, autocomplete, spellcheck: 'false', autocapitalize: 'off', oninput, onkeydown,
  });
  const eye = el('button', { class: 'iconBtn eye', type: 'button', 'aria-label': T('Show password', 'Показать пароль'), 'aria-pressed': 'false' }, [icon('eye', 17)]);
  eye.addEventListener('click', () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    eye.setAttribute('aria-pressed', String(show));
    eye.replaceChildren(icon(show ? 'eyeOff' : 'eye', 17));
    input.focus();
  });
  return { input, box: el('div', { class: 'secretBox' }, [input, eye]) };
}

function renderSetup() {
  const pw = passwordInput({ id: 'new-master', placeholder: T('Master password', 'Мастер-пароль'), autocomplete: 'new-password', oninput: () => update() });
  const confirm = passwordInput({ id: 'new-master-2', placeholder: T('Repeat it', 'Ещё раз'), autocomplete: 'new-password', oninput: () => update() });
  const meterSlot = el('div', { class: 'gate__meter' });
  const ack = el('input', { type: 'checkbox', id: 'ack', onchange: () => update() });
  const errorEl = el('p', { class: 'gate__error', role: 'alert' });
  const create = el('button', { class: 'btn btn--primary btn--wide', type: 'submit', text: T('Create Vault', 'Создать хранилище'), disabled: true });
  const suggest = el('button', { class: 'linkBtn', type: 'button', text: T('Suggest a passphrase', 'Предложить фразу'),
    onclick: () => {
      const { password } = generate({ kind: 'passphrase', words: 6, separator: '-', capitalize: true, number: true });
      for (const box of [pw, confirm]) { box.input.value = password; box.input.type = 'text'; }
      update();
      pw.input.select();
    } });

  function check() {
    const a = pw.input.value;
    const r = estimateStrength(a);
    if (!a) return { ok: false, r };
    if (a.length < 10) return { ok: false, r, why: T('Use at least 10 characters.', 'Нужно не меньше 10 символов.') };
    if (r.level < 1) return { ok: false, r, why: T('Too easy to guess. Add words or length.', 'Слишком легко подобрать. Добавьте слов или длины.') };
    if (confirm.input.value && confirm.input.value !== a) return { ok: false, r, why: T('The two entries don’t match.', 'Пароли не совпадают.') };
    if (confirm.input.value !== a) return { ok: false, r };
    if (!ack.checked) return { ok: false, r };
    return { ok: true, r };
  }
  function update() {
    const { ok, r, why } = check();
    meterSlot.replaceChildren(meter(r));
    errorEl.textContent = why || '';
    create.disabled = !ok;
  }

  const form = el('form', { class: 'gate__form', novalidate: true }, [
    el('label', { class: 'gate__label', for: 'new-master', text: T('Master password', 'Мастер-пароль') }),
    pw.box,
    meterSlot,
    el('label', { class: 'gate__label sr', for: 'new-master-2', text: T('Repeat master password', 'Повторите мастер-пароль') }),
    confirm.box,
    el('div', { class: 'gate__row' }, [suggest]),
    el('label', { class: 'ack' }, [ack, el('span', { text: T(
      'I understand that if I forget the master password and lose every other way to unlock, nobody can recover my passwords.',
      'Я понимаю: если я забуду мастер-пароль и потеряю остальные способы открыть хранилище, восстановить пароли не сможет никто.') })]),
    errorEl,
    create,
  ]);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!check().ok) return;
    create.disabled = true;
    create.textContent = T('Creating…', 'Создаю…');
    try {
      const { vk, file: fresh } = await createVault(pw.input.value, { version: 1, entries: [] });
      pw.input.value = ''; confirm.input.value = '';
      file = fresh;
      await store.save(JSON.stringify(file));
      await openSession(vk, { welcome: true });
    } catch (error) {
      create.disabled = false;
      create.textContent = T('Create Vault', 'Создать хранилище');
      errorEl.textContent = errorText(error);
    }
  });

  gateEl.replaceChildren(el('div', { class: 'gate__drag', 'aria-hidden': 'true' }), el('div', { class: 'gate__card' }, [
    gateHead(T('Passwords', 'Пароли'), T(
      'Everything you save is encrypted on this device. Start with a master password: it opens the vault, and it’s your way back in if other unlock methods are lost.',
      'Всё, что вы сохраните, шифруется на этом устройстве. Начните с мастер-пароля: он открывает хранилище и остаётся запасным ключом, если другие способы входа потеряны.')),
    form,
    el('div', { class: 'gate__alt' }, [
      el('button', { class: 'linkBtn', type: 'button', text: T('Restore from a backup…', 'Восстановить из резервной копии…'), onclick: () => pickFile('backup') }),
      el('button', { class: 'linkBtn', type: 'button', text: T('How is my data protected?', 'Как защищены данные?'), onclick: () => openHelp() }),
    ]),
    browserNotice(),
  ]));
  update();
  requestAnimationFrame(() => pw.input.focus());
}

/** Способы быстро открыть хранилище, которые есть и в файле, и у этого Pier. */
function quickMethods() {
  if (!file) return [];
  const out = [];
  const device = file.slots.find((s) => s.type === 'device');
  const secret = file.slots.find((s) => s.type === 'secret');
  if (DEMO && params.get('demo') === 'locked') {
    return [{ kind: 'demo', label: T('Unlock with Touch ID', 'Открыть: Touch ID'), icon: 'touch' }, { kind: 'demo', label: T('Unlock with security key', 'Открыть аппаратным ключом'), icon: 'key' }];
  }
  if (device && caps.keys) out.push({ kind: 'device', slot: device, label: T(`Unlock with ${systemFactor()}`, `Открыть: ${systemFactor()}`), icon: 'touch' });
  if (secret && epwa?.secrets) {
    if (secret.protection === 'securityKey') out.push({ kind: 'secret', slot: secret, label: T('Unlock with security key', 'Открыть аппаратным ключом'), icon: 'key' });
    else if (!device) out.push({ kind: 'secret', slot: secret, label: T(`Unlock with ${systemFactor()}`, `Открыть: ${systemFactor()}`), icon: 'touch' });
  }
  return out;
}

let unlocking = false;
async function unlockWith(method) {
  if (unlocking) return;
  unlocking = true;
  ui.gateError = '';
  renderGateError();
  const reason = T('unlock your passwords', 'открыть хранилище паролей');
  try {
    if (method.kind === 'demo') {
      await openSession(new Uint8Array(demoVK));
    } else if (method.kind === 'device') {
      const { secret } = await epwa.keys.deriveBits(method.slot.key, method.slot.epk, { reason });
      await openSession(await openDeviceSlot(method.slot, secret));
    } else if (method.kind === 'secret') {
      const value = await epwa.secrets.get(method.slot.key, { reason });
      if (!value) throw new VaultError('missing');
      await openSession(fromB64(value));
    }
  } catch (error) {
    if (error?.code !== 'E_CANCELLED') ui.gateError = errorText(error);
    renderGateError();
  } finally {
    unlocking = false;
  }
}

function renderGateError() {
  const node = gateEl.querySelector('.gate__error');
  if (node) node.textContent = ui.gateError;
}

function renderLocked({ autoPrompt = false } = {}) {
  const pw = passwordInput({ id: 'master', placeholder: T('Master password', 'Мастер-пароль') });
  const submit = el('button', { class: 'btn btn--primary', type: 'submit', text: T('Unlock', 'Открыть') });
  const form = el('form', { class: 'gate__form gate__form--inline', novalidate: true }, [
    el('label', { class: 'sr', for: 'master', text: T('Master password', 'Мастер-пароль') }), pw.box, submit,
  ]);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!pw.input.value || unlocking) return;
    unlocking = true;
    submit.disabled = true;
    submit.textContent = T('Opening…', 'Открываю…');
    ui.gateError = '';
    renderGateError();
    try {
      const slot = file.slots.find((s) => s.type === 'password');
      const vk = await openPasswordSlot(slot, pw.input.value);
      pw.input.value = '';
      await openSession(vk);
    } catch (error) {
      ui.gateError = errorText(error);
      renderGateError();
      gateEl.querySelector('.gate__card')?.classList.remove('shake');
      requestAnimationFrame(() => gateEl.querySelector('.gate__card')?.classList.add('shake'));
      pw.input.select();
    } finally {
      unlocking = false;
      submit.disabled = false;
      submit.textContent = T('Unlock', 'Открыть');
    }
  });

  const quick = quickMethods();
  const forgot = el('p', { class: 'gate__forgot', hidden: true, text: T(
    'There’s no reset: the master password is the key itself, and nobody else has a copy. If you set up Touch ID, Windows Hello or a security key, use it, then set a new master password in Settings. If you have a backup, it opens with the master password you had when you made it.',
    'Сброса нет: мастер-пароль — это и есть ключ, и копии ни у кого нет. Если настроены Touch ID, Windows Hello или аппаратный ключ — откройте ими и задайте новый мастер-пароль в настройках. Резервная копия открывается тем мастер-паролем, который был при её создании.') });

  gateEl.replaceChildren(el('div', { class: 'gate__drag', 'aria-hidden': 'true' }), el('div', { class: 'gate__card' }, [
    gateHead(T('Passwords', 'Пароли'), T('Locked', 'Заперто')),
    quick.length ? el('div', { class: 'gate__quick' }, quick.map((m, i) => el('button', {
      class: `btn ${i === 0 ? 'btn--primary' : ''} btn--wide btn--quick`, type: 'button', onclick: () => unlockWith(m),
    }, [icon(m.icon, 20), el('span', { text: m.label })]))) : null,
    quick.length ? el('p', { class: 'gate__or', text: T('or use the master password', 'или мастер-паролем') }) : null,
    form,
    el('p', { class: 'gate__error', role: 'alert', text: ui.gateError }),
    el('div', { class: 'gate__alt' }, [
      el('button', { class: 'linkBtn', type: 'button', text: T('Forgot the master password?', 'Забыли мастер-пароль?'), onclick: () => { forgot.hidden = !forgot.hidden; } }),
      el('button', { class: 'linkBtn', type: 'button', text: T('How is my data protected?', 'Как защищены данные?'), onclick: () => openHelp() }),
    ]),
    forgot,
    browserNotice(),
  ]));
  if (autoPrompt && quick.length && !DEMO && document.hasFocus()) unlockWith(quick[0]);
  else requestAnimationFrame(() => pw.input.focus());
}

function showGate(kind, opts) {
  closeDialogs();
  shellEl.hidden = true;
  gateEl.hidden = false;
  $('loading').hidden = true;
  if (kind === 'setup') renderSetup();
  else renderLocked(opts);
  updateMenu();
}

// =====================================================================
// Открытие и блокировка
// =====================================================================
async function openSession(vk, { welcome = false } = {}) {
  const key = await contentKey(vk);
  const content = await decryptContent(key, file.vault);
  session = { vk: new Uint8Array(vk), key, content: normalizeContent(content) };
  wipe(vk);
  ui.selected = null;
  ui.draft = null;
  ui.query = '';
  ui.filter = { kind: 'all' };
  ui.view = 'list';
  ui.gateError = '';
  lastActive = Date.now();
  gateEl.hidden = true;
  gateEl.replaceChildren();
  shellEl.hidden = false;
  $('loading').hidden = true;
  if (DEMO && session.content.entries.length) ui.selected = demoSelected();
  renderShell();
  updateMenu();
  if (DEMO && params.get('gen')) genOpts.kind = params.get('gen');
  if (DEMO && params.get('view') === 'generator') openGenerator();
  if (DEMO && params.get('view') === 'edit' && ui.selected) editEntry(ui.selected);
  if (DEMO && params.get('view') === 'help') openHelp();
  if (DEMO && params.get('view') === 'settings') openSettings();
  if (welcome && caps.pier) {
    toast(T('Vault created. Turn on quick unlock in Settings.', 'Хранилище создано. Быстрый вход включается в настройках.'));
  }
}

async function lock() {
  if (!session) return;
  // Незаписанное — дописать: шифротекст уже готов, ключ ещё есть.
  await saving;
  if (!session) return;
  if (clip.pending) clearClipboard();
  wipe(session.vk);
  session.content = null;
  session = null;
  forgetTotpKeys();
  strengthCache.clear();
  ui.selected = null;
  ui.draft = null;
  ui.query = '';
  // DOM с записями — убрать целиком, а не спрятать.
  sideEl.replaceChildren(); listBar.replaceChildren(); itemsEl.replaceChildren(); detailEl.replaceChildren();
  closeDialogs(true);
  stopTicker();
  showGate('locked');
}

function closeDialogs(empty = false) {
  for (const d of [generatorDialog, settingsDialog, helpDialog, askDialog]) {
    if (d.open) d.close();
    if (empty && d !== helpDialog) d.replaceChildren();
  }
}

// ---------- Автоблокировка ----------
let lastActive = Date.now();
let hiddenAt = 0;
let hideTimer = null;
const touch = () => { lastActive = Date.now(); };
for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart']) document.addEventListener(type, touch, { passive: true, capture: true });
let moveThrottle = 0;
document.addEventListener('pointermove', () => { const t = Date.now(); if (t - moveThrottle > 5000) { moveThrottle = t; touch(); } }, { passive: true });
setInterval(() => {
  if (session && !DEMO && settings.idleMinutes > 0 && Date.now() - lastActive > settings.idleMinutes * 60_000) lock();
}, 5000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    if (!session || DEMO || settings.hiddenSeconds < 0) return;
    clearTimeout(hideTimer);
    if (settings.hiddenSeconds === 0) lock();
    else hideTimer = setTimeout(() => { if (document.hidden) lock(); }, settings.hiddenSeconds * 1000);
  } else {
    clearTimeout(hideTimer);
    // Таймеры скрытой страницы браузер замедляет — проверка ещё и по возвращении.
    if (session && !DEMO && settings.hiddenSeconds >= 0 && hiddenAt && Date.now() - hiddenAt >= settings.hiddenSeconds * 1000) lock();
    if (clip.pending && clip.due <= Date.now()) clearClipboard();
  }
});

// =====================================================================
// Буфер обмена
// =====================================================================
const clip = { pending: false, due: 0, timer: null, value: null };

async function writeClipboard(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* дальше */ }
  if (epwa?.clipboard?.write) {
    try { await epwa.clipboard.write([{ type: 'text/plain', data: text }]); return true; } catch { /* дальше */ }
  }
  const area = el('textarea', { class: 'sr', 'aria-hidden': 'true' });
  area.value = text;
  document.body.append(area);
  area.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  area.remove();
  return ok;
}

async function copyValue(text, label, { secret = true } = {}) {
  if (!text) return;
  const ok = await writeClipboard(text);
  if (!ok) { toast(T('Couldn’t copy', 'Не удалось скопировать'), 'error'); return; }
  if (secret && settings.clipSeconds > 0) {
    clip.pending = true;
    clip.due = Date.now() + settings.clipSeconds * 1000;
    // Сверять буфер перед очисткой можно, только если Pier разрешил его читать.
    clip.value = caps.clipboardRead ? text : null;
    clearTimeout(clip.timer);
    clip.timer = setTimeout(clearClipboard, settings.clipSeconds * 1000);
    toast(T(`${label} copied · clears in ${settings.clipSeconds} s`, `${label}: скопировано · очистится через ${settings.clipSeconds} с`));
  } else {
    toast(T(`${label} copied`, `${label}: скопировано`));
  }
}

async function clearClipboard() {
  if (!clip.pending) return;
  clearTimeout(clip.timer);
  // С разрешением clipboard-read — не трогать буфер, если в нём уже чужое.
  if (caps.clipboardRead && clip.value != null) {
    try {
      const { items, concealed } = await epwa.clipboard.read(['text/plain']);
      const now = items?.find((i) => i.type === 'text/plain')?.data ?? '';
      if (!concealed && now !== clip.value) { clip.pending = false; clip.value = null; return; }
    } catch { /* не вышло прочитать — просто очищаем */ }
  }
  try {
    if (epwa?.clipboard?.clear) await epwa.clipboard.clear();
    else await navigator.clipboard.writeText('');
    clip.pending = false;
    clip.value = null;
  } catch {
    // Браузер пишет в буфер только из активной вкладки — очистим, когда вернутся.
  }
}
window.addEventListener('focus', () => { if (clip.pending && clip.due <= Date.now()) clearClipboard(); });

// =====================================================================
// Главный экран
// =====================================================================
function renderShell() {
  shellEl.dataset.view = ui.view;
  renderSide();
  renderListBar();
  renderItems();
  renderDetail();
}

function navButton(def) {
  const current = sameFilter(def, ui.filter);
  return el('button', {
    class: `nav${def.warn ? ' nav--warn' : ''}`, type: 'button', 'aria-current': current ? 'true' : null,
    onclick: () => setFilter({ kind: def.kind, value: def.value }),
  }, [icon(def.icon, 17), el('span', { class: 'nav__label', text: def.label }), el('span', { class: 'nav__count', text: def.count ? String(def.count) : '' })]);
}

function renderSide() {
  const defs = filterDefs();
  const group = (title, list) => (list.length ? el('div', { class: 'nav__group' }, [el('h2', { class: 'nav__title', text: title }), ...list.map(navButton)]) : null);
  sideEl.replaceChildren(
    el('nav', { class: 'side__nav' }, [
      el('div', { class: 'nav__group' }, defs.main.map(navButton)),
      group(T('Security', 'Безопасность'), defs.security),
      group(T('Folders', 'Папки'), defs.folders),
      group(T('Tags', 'Метки'), defs.tags),
    ]),
    el('div', { class: 'side__foot' }, [
      el('button', { class: 'iconBtn', type: 'button', title: `${T('Password Generator', 'Генератор паролей')} (${MOD}G)`, 'aria-label': T('Password Generator', 'Генератор паролей'), onclick: () => openGenerator() }, [icon('dice')]),
      el('button', { class: 'iconBtn', type: 'button', title: `${T('Settings', 'Настройки')} (${MOD},)`, 'aria-label': T('Settings', 'Настройки'), onclick: () => openSettings() }, [icon('gear')]),
      el('button', { class: 'iconBtn', type: 'button', title: T('Help', 'Справка'), 'aria-label': T('Help', 'Справка'), onclick: () => openHelp() }, [icon('help')]),
      el('button', { class: 'btn btn--small side__lock', type: 'button', title: `${T('Lock', 'Запереть')} (${MOD}L)`, onclick: () => lock() }, [icon('lock', 15), el('span', { text: T('Lock', 'Запереть') })]),
    ]),
  );
}

let searchInput = null;
function renderListBar() {
  const defs = filterDefs();
  const all = [...defs.main, ...defs.security, ...defs.folders, ...defs.tags];
  const select = el('select', { class: 'filterSelect', 'aria-label': T('Show', 'Показать'),
    onchange: (e) => { const d = all[Number(e.target.value)]; setFilter({ kind: d.kind, value: d.value }); } },
  all.map((d, i) => el('option', { value: String(i), selected: sameFilter(d, ui.filter) ? true : null, text: `${d.kind === 'folder' ? '▸ ' : d.kind === 'tag' ? '# ' : ''}${d.label}${d.count ? ` (${d.count})` : ''}` })));
  searchInput = el('input', {
    class: 'search__input', type: 'search', placeholder: T('Search', 'Поиск'), value: ui.query, 'aria-label': T('Search', 'Поиск'),
    spellcheck: 'false', autocomplete: 'off',
    oninput: (e) => { ui.query = e.target.value; renderItems(); },
    onkeydown: (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); moveSelection(e.key === 'ArrowDown' ? 1 : -1); }
      else if (e.key === 'Enter') { const list = filtered(); if (list.length) { select1(ui.selected && list.some((x) => x.id === ui.selected) ? ui.selected : list[0].id, { focusDetail: true }); } }
      else if (e.key === 'Escape' && ui.query) { e.preventDefault(); ui.query = ''; e.target.value = ''; renderItems(); }
    },
  });
  listBar.replaceChildren(
    el('div', { class: 'list__title' }, [select, el('h2', { class: 'list__heading', text: filterTitle() }),
      // Без боковой панели (узкое окно) её кнопки — здесь.
      el('div', { class: 'list__extra' }, [
        el('button', { class: 'iconBtn', type: 'button', 'aria-label': T('Password Generator', 'Генератор паролей'), title: T('Password Generator', 'Генератор паролей'), onclick: () => openGenerator() }, [icon('dice')]),
        el('button', { class: 'iconBtn', type: 'button', 'aria-label': T('Settings', 'Настройки'), title: T('Settings', 'Настройки'), onclick: () => openSettings() }, [icon('gear')]),
        el('button', { class: 'iconBtn', type: 'button', 'aria-label': T('Lock', 'Запереть'), title: `${T('Lock', 'Запереть')} (${MOD}L)`, onclick: () => lock() }, [icon('lock')]),
      ])]),
    el('div', { class: 'list__tools' }, [
      el('label', { class: 'search' }, [icon('search', 15), searchInput, el('kbd', { class: 'search__kbd', text: `${MOD}F` })]),
      el('button', { class: 'iconBtn iconBtn--accent', type: 'button', title: `${T('New Item', 'Новая запись')} (${MOD}N)`, 'aria-label': T('New Item', 'Новая запись'), onclick: () => newEntry() }, [icon('plus')]),
    ]),
  );
}

function setFilter(f) {
  ui.filter = f;
  renderSide();
  renderListBar();
  renderItems();
}

function renderItems() {
  const list = filtered();
  const otpMode = ui.filter.kind === 'otp';
  itemsEl.replaceChildren(...list.map((e) => {
    const sub = e.username || hostOf(e.urls[0] || '') || (e.notes ? e.notes.split('\n')[0] : '');
    const item = el('li', {
      class: 'item', role: 'option', id: `item-${e.id}`, tabindex: e.id === ui.selected ? '0' : '-1',
      'aria-selected': e.id === ui.selected ? 'true' : 'false', dataset: { id: e.id },
      onclick: () => select1(e.id),
      onkeydown: (ev) => {
        if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') { ev.preventDefault(); moveSelection(ev.key === 'ArrowDown' ? 1 : -1, true); }
        else if (ev.key === 'Enter') { ev.preventDefault(); select1(e.id, { focusDetail: true }); }
      },
    }, [
      monogram(e),
      el('span', { class: 'item__text' }, [
        el('span', { class: 'item__title', text: e.title || hostOf(e.urls[0] || '') || T('Untitled', 'Без названия') }),
        el('span', { class: 'item__sub', text: sub }),
      ]),
      e.favorite ? el('span', { class: 'item__star', 'aria-label': T('Favorite', 'Избранное') }, [icon('star', 13)]) : null,
      otpMode ? el('span', { class: 'item__otp', dataset: { otp: e.id } }) : null,
    ]);
    return item;
  }));
  const empty = !list.length;
  itemsEmpty.hidden = !empty;
  if (empty) {
    const none = !entries().length;
    itemsEmpty.replaceChildren(
      el('p', { class: 'empty__title', text: none ? T('Your vault is empty', 'Хранилище пусто') : T('Nothing found', 'Ничего не найдено') }),
      el('p', { class: 'empty__text', text: none
        ? T('Add your first login, or bring passwords over from your browser or another manager.', 'Добавьте первую запись или перенесите пароли из браузера или другого менеджера.')
        : ui.query ? T('Try a different word, or search all items.', 'Попробуйте другое слово или поиск по всем записям.') : T('No items here yet.', 'Здесь пока ничего нет.') }),
      none ? el('div', { class: 'empty__actions' }, [
        el('button', { class: 'btn btn--primary btn--small', type: 'button', text: T('New Item', 'Новая запись'), onclick: () => newEntry() }),
        el('button', { class: 'btn btn--small', type: 'button', text: T('Import CSV…', 'Импорт CSV…'), onclick: () => pickFile('csv') }),
      ]) : (ui.query && ui.filter.kind !== 'all' ? el('button', { class: 'linkBtn', type: 'button', text: T('Search all items', 'Искать во всех записях'), onclick: () => setFilter({ kind: 'all' }) }) : null),
    );
  }
  restartTicker();
}

function moveSelection(step, focusItem = false) {
  const list = filtered();
  if (!list.length) return;
  let i = list.findIndex((e) => e.id === ui.selected);
  i = i < 0 ? (step > 0 ? 0 : list.length - 1) : Math.max(0, Math.min(list.length - 1, i + step));
  select1(list[i].id, { keepView: true });
  const node = $(`item-${list[i].id}`);
  node?.scrollIntoView({ block: 'nearest' });
  if (focusItem) node?.focus();
}

async function select1(id, { focusDetail = false, keepView = false } = {}) {
  if (ui.draft && !(await leaveDraft())) return;
  ui.selected = id;
  ui.reveal = false;
  if (!keepView) ui.view = 'detail';
  shellEl.dataset.view = ui.view;
  for (const node of itemsEl.children) {
    const on = node.dataset.id === id;
    node.setAttribute('aria-selected', on ? 'true' : 'false');
    node.tabIndex = on ? 0 : -1;
  }
  renderDetail();
  if (focusDetail) detailEl.querySelector('.detail__body button, .detail__body a')?.focus();
}

// ---------- Карточка записи ----------
function detailBar(children) {
  return el('header', { class: 'detail__bar' }, [
    el('button', { class: 'iconBtn detail__back', type: 'button', 'aria-label': T('Back', 'Назад'), onclick: async () => {
      if (ui.draft && !(await leaveDraft())) return;
      ui.view = 'list'; shellEl.dataset.view = 'list'; renderDetail();
    } }, [icon('back')]),
    el('div', { class: 'detail__tools' }, children),
  ]);
}

function renderDetail() {
  stopTicker();
  if (ui.draft) { renderEditor(); return; }
  const e = findEntry(ui.selected);
  if (!e) {
    detailEl.replaceChildren(detailBar([]), el('div', { class: 'detail__none' }, [
      el('div', { class: 'detail__mark', 'aria-hidden': 'true' }, [keyMark()]),
      el('p', { class: 'detail__lead', text: entries().length ? T('Select an item to see it here.', 'Выберите запись, чтобы открыть её здесь.') : T('Your vault is ready.', 'Хранилище готово.') }),
      el('p', { class: 'detail__hint' }, [
        el('span', {}, [el('kbd', { text: `${MOD}N` }), ' ', T('new item', 'новая запись')]),
        el('span', {}, [el('kbd', { text: `${MOD}F` }), ' ', T('search', 'поиск')]),
        el('span', {}, [el('kbd', { text: `${MOD}G` }), ' ', T('generator', 'генератор')]),
      ]),
    ]));
    restartTicker();
    return;
  }
  const rows = [];
  const row = (label, value, actions = [], extra = {}) => el('div', { class: `row${extra.class ? ` ${extra.class}` : ''}` }, [
    el('div', { class: 'row__label', text: label }),
    el('div', { class: 'row__value' }, value),
    actions.length ? el('div', { class: 'row__actions' }, actions) : null,
  ]);
  const copyBtn = (text, label, opts) => el('button', { class: 'iconBtn', type: 'button', title: T('Copy', 'Скопировать'), 'aria-label': `${T('Copy', 'Скопировать')} ${label}`, onclick: () => copyValue(text, label, opts) }, [icon('copy', 16)]);

  if (e.username) {
    rows.push(row(T('Username', 'Логин'), [el('button', { class: 'valueBtn', type: 'button', title: `${T('Copy', 'Скопировать')} (${MOD}${SHIFT}C)`, onclick: () => copyValue(e.username, T('Username', 'Логин'), { secret: false }), text: e.username })],
      [copyBtn(e.username, T('Username', 'Логин'), { secret: false })]));
  }
  if (e.password) {
    const s = strengthOf(e.password);
    const { reused } = audit();
    const value = el('button', { class: `valueBtn pw${ui.reveal ? ' is-shown' : ''}`, type: 'button', title: `${T('Copy', 'Скопировать')} (${MOD}C)`, onclick: () => copyValue(e.password, T('Password', 'Пароль')) },
      ui.reveal ? [passwordSpans(e.password)] : [el('span', { class: 'pw__dots', text: '•'.repeat(Math.min(Math.max(e.password.length, 8), 24)) })]);
    rows.push(row(T('Password', 'Пароль'), [value, el('div', { class: 'pw__meta' }, [
      meter(s),
      reused.has(e.id) ? el('span', { class: 'chip chip--warn', text: T('Reused', 'Повторяется') }) : null,
    ])], [
      el('button', { class: 'iconBtn', type: 'button', 'aria-pressed': String(ui.reveal), title: ui.reveal ? T('Hide', 'Скрыть') : T('Reveal', 'Показать'), 'aria-label': ui.reveal ? T('Hide password', 'Скрыть пароль') : T('Reveal password', 'Показать пароль'),
        onclick: () => { ui.reveal = !ui.reveal; renderDetail(); } }, [icon(ui.reveal ? 'eyeOff' : 'eye', 16)]),
      copyBtn(e.password, T('Password', 'Пароль')),
    ], { class: 'row--pw' }));
  }
  const otp = parseTotp(e.totp);
  if (e.totp) {
    if (otp) {
      const code = el('button', { class: 'valueBtn otp', type: 'button', dataset: { otp: e.id }, title: `${T('Copy', 'Скопировать')} (${MOD}${ALT}C)` });
      code.addEventListener('click', () => copyOtp(e));
      rows.push(row(T('One-time code', 'Одноразовый код'), [code], [copyBtnFor(() => copyOtp(e))], { class: 'row--otp' }));
    } else {
      rows.push(row(T('One-time code', 'Одноразовый код'), [el('span', { class: 'muted', text: T('The saved 2FA secret isn’t valid.', 'Сохранённый секрет 2FA не читается.') })]));
    }
  }
  for (const url of e.urls) {
    const href = hrefOf(url);
    rows.push(row(T('Website', 'Сайт'), [href
      ? el('a', { class: 'link', href, target: '_blank', rel: 'noopener noreferrer', text: url.replace(/^https?:\/\//, '').replace(/\/$/, '') })
      : el('span', { text: url })], [
      href ? el('a', { class: 'iconBtn', href, target: '_blank', rel: 'noopener noreferrer', title: T('Open', 'Открыть'), 'aria-label': T('Open website', 'Открыть сайт') }, [icon('open', 16)]) : null,
      copyBtn(url, T('Website', 'Сайт'), { secret: false }),
    ].filter(Boolean)));
  }
  for (const f of e.fields) {
    rows.push(row(f.name || T('Field', 'Поле'), [f.hidden
      ? el('button', { class: 'valueBtn', type: 'button', onclick: (ev) => { ev.currentTarget.textContent = f.value; }, text: '•'.repeat(8) })
      : el('span', { class: 'row__text', text: f.value })], [copyBtn(f.value, f.name || T('Field', 'Поле'), { secret: f.hidden })]));
  }
  if (e.notes) rows.push(row(T('Notes', 'Заметки'), [el('div', { class: 'notes', text: e.notes })]));
  if (e.folder || e.tags.length) {
    rows.push(row(T('Filed under', 'Где лежит'), [el('div', { class: 'chips' }, [
      e.folder ? el('button', { class: 'chip', type: 'button', onclick: () => setFilter({ kind: 'folder', value: e.folder }) }, [icon('folder', 13), e.folder]) : null,
      ...e.tags.map((t) => el('button', { class: 'chip', type: 'button', onclick: () => setFilter({ kind: 'tag', value: t }) }, [icon('tag', 13), t])),
    ])]));
  }

  const fmt = (iso) => { try { return new Date(iso).toLocaleString(lang === 'ru' ? 'ru-RU' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' }); } catch { return iso; } };
  const history = e.history.length ? el('details', { class: 'history' }, [
    el('summary', { text: T(`Previous passwords (${e.history.length})`, `Прежние пароли (${e.history.length})`) }),
    el('ul', {}, e.history.map((h) => el('li', {}, [
      el('button', { class: 'valueBtn valueBtn--mono', type: 'button', onclick: () => copyValue(h.password, T('Old password', 'Прежний пароль')), text: h.password }),
      el('span', { class: 'muted', text: fmt(h.changed) }),
    ]))),
  ]) : null;

  detailEl.replaceChildren(
    detailBar([
      el('button', { class: 'iconBtn favBtn', type: 'button', 'aria-pressed': String(e.favorite), title: e.favorite ? T('Remove from Favorites', 'Убрать из избранного') : T('Add to Favorites', 'В избранное'), 'aria-label': T('Favorite', 'Избранное'),
        onclick: () => { e.favorite = !e.favorite; e.updated = nowISO(); persist(); renderShellKeepFocus(); } }, [icon('star', 17)]),
      el('button', { class: 'iconBtn', type: 'button', title: T('Delete', 'Удалить'), 'aria-label': T('Delete', 'Удалить'), onclick: () => deleteEntry(e.id) }, [icon('trash', 17)]),
      el('button', { class: 'btn btn--small', type: 'button', title: `${T('Edit', 'Изменить')} (${MOD}E)`, onclick: () => editEntry(e.id), text: T('Edit', 'Изменить') }),
    ]),
    el('div', { class: 'detail__body' }, [
      el('header', { class: 'card__head' }, [monogram(e, 'l'), el('div', {}, [
        el('h1', { class: 'card__title', text: e.title || hostOf(e.urls[0] || '') || T('Untitled', 'Без названия') }),
        el('p', { class: 'card__sub', text: hostOf(e.urls[0] || '') || '' }),
      ])]),
      el('div', { class: 'card' }, rows.length ? rows : [el('p', { class: 'muted row', text: T('This item is empty.', 'Запись пуста.') })]),
      history,
      el('p', { class: 'card__dates', text: T(`Created ${fmt(e.created)} · Modified ${fmt(e.updated)}`, `Создано ${fmt(e.created)} · Изменено ${fmt(e.updated)}`) }),
    ]),
  );
  restartTicker();
}
function copyBtnFor(fn) {
  return el('button', { class: 'iconBtn', type: 'button', title: T('Copy', 'Скопировать'), 'aria-label': T('Copy code', 'Скопировать код'), onclick: fn }, [icon('copy', 16)]);
}
async function copyOtp(e) {
  const p = parseTotp(e?.totp);
  if (!p) return;
  const { code } = await totp(p);
  copyValue(code, T('Code', 'Код'));
}
function renderShellKeepFocus() {
  const active = document.activeElement?.closest?.('.detail__bar') ? null : document.activeElement;
  renderSide(); renderListBar(); renderItems(); renderDetail();
  if (active && document.contains(active)) active.focus();
}

// ---------- TOTP: живые коды ----------
let ticker = null;
function stopTicker() { clearInterval(ticker); ticker = null; }
function restartTicker() {
  stopTicker();
  if (!session) return;
  const nodes = [...document.querySelectorAll('[data-otp]')];
  if (!nodes.length) return;
  const tick = async () => {
    for (const node of nodes) {
      if (!document.contains(node)) continue;
      const p = parseTotp(findEntry(node.dataset.otp)?.totp);
      if (!p) continue;
      const { code, remaining, period } = await totp(p);
      const ring = node.querySelector('.ring') || ringNode();
      ring.style.setProperty('--p', String(remaining / period));
      ring.classList.toggle('is-low', remaining <= 5);
      ring.querySelector('.ring__n').textContent = String(remaining);
      let text = node.querySelector('.otp__code');
      if (!text) { text = el('span', { class: 'otp__code' }); node.replaceChildren(text, ring); }
      text.textContent = groupCode(code);
    }
  };
  tick();
  ticker = setInterval(tick, 1000);
}
function ringNode() {
  return el('span', { class: 'ring', 'aria-hidden': 'true' }, [el('span', { class: 'ring__n' })]);
}

// ---------- Редактор ----------
function newEntry() {
  if (!session) return;
  ui.draft = normalizeEntry({ id: uid(), folder: ui.filter.kind === 'folder' ? ui.filter.value : '', tags: ui.filter.kind === 'tag' ? [ui.filter.value] : [], favorite: ui.filter.kind === 'favorites' });
  ui.draft.isNew = true;
  ui.view = 'detail';
  shellEl.dataset.view = 'detail';
  renderEditor();
}
function editEntry(id) {
  const e = findEntry(id);
  if (!e) return;
  ui.draft = structuredClone(e);
  ui.draft.isNew = false;
  ui.view = 'detail';
  shellEl.dataset.view = 'detail';
  renderEditor();
}
function draftDirty() {
  if (!ui.draft) return false;
  const { isNew, ...draft } = ui.draft;
  if (isNew) return !!(draft.title || draft.username || draft.password || draft.urls.length || draft.notes || draft.totp);
  return JSON.stringify(draft) !== JSON.stringify(findEntry(draft.id));
}
async function leaveDraft() {
  if (!draftDirty()) { ui.draft = null; return true; }
  const answer = await ask({
    title: T('Discard changes?', 'Отбросить изменения?'),
    message: T('Your edits to this item haven’t been saved.', 'Изменения в этой записи не сохранены.'),
    ok: T('Discard', 'Отбросить'), danger: true,
  });
  if (answer) ui.draft = null;
  return !!answer;
}

function renderEditor() {
  const d = ui.draft;
  const input = (key, props = {}) => el('input', { class: 'field__input', value: d[key], spellcheck: 'false', autocomplete: 'off', oninput: (ev) => { d[key] = ev.target.value; }, ...props });
  const label = (text, forId) => el('label', { class: 'form__label', for: forId, text });

  const pwInput = el('input', { class: 'field__input field__input--mono', id: 'f-password', value: d.password, type: 'text', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off' });
  const pwMeter = el('div', { class: 'form__meter' });
  const updatePw = () => { pwMeter.replaceChildren(meter(estimateStrength(d.password))); };
  pwInput.addEventListener('input', () => { d.password = pwInput.value; updatePw(); });

  const totpPreview = el('div', { class: 'form__hint' });
  const updateTotp = async () => {
    if (!d.totp.trim()) { totpPreview.textContent = T('Paste the setup key or otpauth:// link a site shows when you turn on two-factor authentication.', 'Вставьте ключ настройки или ссылку otpauth://, которую сайт показывает при включении двухфакторной проверки.'); totpPreview.className = 'form__hint'; return; }
    const p = parseTotp(d.totp);
    if (!p) { totpPreview.textContent = T('Not a valid setup key.', 'Это не ключ настройки.'); totpPreview.className = 'form__hint is-error'; return; }
    const { code } = await totp(p);
    totpPreview.textContent = T(`Current code: ${groupCode(code)}`, `Текущий код: ${groupCode(code)}`) + (p.issuer ? ` · ${p.issuer}` : '');
    totpPreview.className = 'form__hint is-ok';
  };

  const urlsBox = el('div', { class: 'multi' });
  const renderUrls = () => {
    const list = d.urls.length ? d.urls : [''];
    urlsBox.replaceChildren(...list.map((u, i) => el('div', { class: 'multi__row' }, [
      el('input', { class: 'field__input', type: 'url', value: u, placeholder: 'https://', spellcheck: 'false', autocomplete: 'off', id: i === 0 ? 'f-url' : null,
        oninput: (ev) => { const arr = d.urls.length ? d.urls : ['']; arr[i] = ev.target.value; d.urls = arr; } }),
      list.length > 1 ? el('button', { class: 'iconBtn', type: 'button', 'aria-label': T('Remove website', 'Убрать сайт'), onclick: () => { d.urls.splice(i, 1); renderUrls(); } }, [icon('minus', 16)]) : null,
    ])), el('button', { class: 'linkBtn', type: 'button', text: T('Add website', 'Добавить сайт'), onclick: () => { d.urls = [...(d.urls.length ? d.urls : ['']), '']; renderUrls(); urlsBox.querySelectorAll('input')[d.urls.length - 1]?.focus(); } }));
  };
  renderUrls();

  const fieldsBox = el('div', { class: 'multi' });
  const renderFields = () => {
    fieldsBox.replaceChildren(...d.fields.map((f, i) => el('div', { class: 'multi__row multi__row--field' }, [
      el('input', { class: 'field__input field__input--name', value: f.name, placeholder: T('Name', 'Название'), 'aria-label': T('Field name', 'Название поля'), oninput: (ev) => { f.name = ev.target.value; } }),
      el('input', { class: 'field__input', value: f.value, type: f.hidden ? 'password' : 'text', placeholder: T('Value', 'Значение'), 'aria-label': T('Field value', 'Значение поля'), autocomplete: 'off', oninput: (ev) => { f.value = ev.target.value; } }),
      el('button', { class: 'iconBtn', type: 'button', 'aria-pressed': String(f.hidden), title: T('Hidden field', 'Скрытое поле'), 'aria-label': T('Hidden field', 'Скрытое поле'), onclick: () => { f.hidden = !f.hidden; renderFields(); } }, [icon(f.hidden ? 'eyeOff' : 'eye', 16)]),
      el('button', { class: 'iconBtn', type: 'button', 'aria-label': T('Remove field', 'Убрать поле'), onclick: () => { d.fields.splice(i, 1); renderFields(); } }, [icon('minus', 16)]),
    ])), el('button', { class: 'linkBtn', type: 'button', text: T('Add field', 'Добавить поле'), onclick: () => { d.fields.push({ name: '', value: '', hidden: false }); renderFields(); fieldsBox.querySelectorAll('.field__input--name')[d.fields.length - 1]?.focus(); } }));
  };
  renderFields();

  const folders = [...new Set(entries().map((e) => e.folder).filter(Boolean))];
  const datalist = el('datalist', { id: 'folders-list' }, folders.map((f) => el('option', { value: f })));

  const totpInput = el('input', { class: 'field__input field__input--mono', id: 'f-totp', value: d.totp, spellcheck: 'false', autocomplete: 'off', placeholder: 'JBSW Y3DP EHPK 3PXP',
    oninput: (ev) => { d.totp = ev.target.value.trim(); updateTotp(); } });

  const form = el('form', { class: 'form', novalidate: true }, [
    label(T('Title', 'Название'), 'f-title'), input('title', { id: 'f-title', placeholder: T('e.g. GitHub', 'например, Госуслуги') }),
    label(T('Username', 'Логин'), 'f-username'), input('username', { id: 'f-username', autocapitalize: 'off', placeholder: T('name or email', 'имя или почта') }),
    label(T('Password', 'Пароль'), 'f-password'),
    el('div', { class: 'form__pw' }, [pwInput, el('button', { class: 'btn btn--small', type: 'button', onclick: () => openGenerator((value) => { d.password = value; pwInput.value = value; updatePw(); }) }, [icon('dice', 15), el('span', { text: T('Generate', 'Создать') })])]),
    pwMeter,
    label(T('Website', 'Сайт'), 'f-url'), urlsBox,
    label(T('One-time code (2FA)', 'Одноразовый код (2FA)'), 'f-totp'), totpInput, totpPreview,
    label(T('Folder', 'Папка'), 'f-folder'), input('folder', { id: 'f-folder', list: 'folders-list' }), datalist,
    label(T('Tags', 'Метки'), 'f-tags'),
    el('input', { class: 'field__input', id: 'f-tags', value: d.tags.join(', '), placeholder: T('comma-separated', 'через запятую'), oninput: (ev) => { d.tags = ev.target.value.split(',').map((t) => t.trim()).filter(Boolean); } }),
    label(T('Notes', 'Заметки'), 'f-notes'),
    el('textarea', { class: 'field__input field__area', id: 'f-notes', rows: '4', oninput: (ev) => { d.notes = ev.target.value; } }),
    el('div', { class: 'form__label', text: T('Custom fields', 'Свои поля') }), fieldsBox,
    el('label', { class: 'check' }, [el('input', { type: 'checkbox', checked: d.favorite ? true : null, onchange: (ev) => { d.favorite = ev.target.checked; } }), el('span', { text: T('Show in Favorites', 'Показывать в избранном') })]),
  ]);
  form.querySelector('#f-notes').value = d.notes;
  form.addEventListener('submit', (ev) => { ev.preventDefault(); saveDraft(); });

  detailEl.replaceChildren(
    detailBar([
      el('button', { class: 'btn btn--small', type: 'button', text: T('Cancel', 'Отмена'), onclick: () => cancelDraft() }),
      el('button', { class: 'btn btn--small btn--primary', type: 'button', title: `${MOD}S`, text: d.isNew ? T('Add', 'Добавить') : T('Save', 'Сохранить'), onclick: () => saveDraft() }),
    ]),
    el('div', { class: 'detail__body detail__body--edit' }, [
      el('h1', { class: 'card__title card__title--edit', text: d.isNew ? T('New Item', 'Новая запись') : T('Edit Item', 'Изменить запись') }),
      form,
    ]),
  );
  updatePw();
  updateTotp();
  requestAnimationFrame(() => form.querySelector('#f-title')?.focus());
}

function cancelDraft() {
  ui.draft = null;
  if (!findEntry(ui.selected)) ui.view = 'list';
  shellEl.dataset.view = ui.view;
  renderDetail();
}

function saveDraft() {
  const d = ui.draft;
  if (!d) return;
  const { isNew, ...rest } = d;
  const clean = normalizeEntry({ ...rest, urls: rest.urls.map((u) => u.trim()).filter(Boolean), title: rest.title.trim() || hostOf(rest.urls[0] || '') || rest.username.trim() });
  if (!clean.title && !clean.username && !clean.password && !clean.notes) {
    toast(T('Add a title, a username or a password first.', 'Сначала добавьте название, логин или пароль.'), 'error');
    return;
  }
  clean.updated = nowISO();
  const list = session.content.entries;
  if (isNew) {
    list.push(clean);
  } else {
    const i = list.findIndex((e) => e.id === clean.id);
    const old = list[i];
    // Прежний пароль — в историю: сайт мог ещё не принять новый.
    if (old && old.password && old.password !== clean.password) clean.history = [{ password: old.password, changed: clean.updated }, ...old.history].slice(0, 10);
    list[i] = clean;
  }
  ui.draft = null;
  ui.selected = clean.id;
  persist();
  renderShell();
  toast(isNew ? T('Item added', 'Запись добавлена') : T('Changes saved', 'Изменения сохранены'));
}

async function deleteEntry(id) {
  const e = findEntry(id);
  if (!e) return;
  const ok = await ask({
    title: T(`Delete “${e.title || T('Untitled', 'Без названия')}”?`, `Удалить «${e.title || 'Без названия'}»?`),
    message: T('The item will be removed from the vault. Backups you made earlier still have it.', 'Запись исчезнет из хранилища. В сделанных раньше резервных копиях она останется.'),
    ok: T('Delete', 'Удалить'), danger: true,
  });
  if (!ok) return;
  const list = filtered();
  const at = list.findIndex((x) => x.id === id);
  session.content.entries = session.content.entries.filter((x) => x.id !== id);
  persist();
  const rest = filtered();
  ui.selected = rest[Math.min(at, rest.length - 1)]?.id || null;
  if (!ui.selected) ui.view = 'list';
  renderShell();
  toast(T('Item deleted', 'Запись удалена'));
}

// =====================================================================
// Генератор
// =====================================================================
function openGenerator(onUse = null) {
  let current = generate(genOpts);
  const out = el('output', { class: 'gen__out', 'aria-live': 'polite' });
  const meterSlot = el('div', { class: 'gen__meter' });
  const optsBox = el('div', { class: 'gen__opts' });
  const regen = () => { current = generate(genOpts); show(); };
  const show = () => {
    out.replaceChildren(passwordSpans(current.password));
    meterSlot.replaceChildren(meter({ bits: current.bits, ...levelOf(current.bits) }, { generated: true }));
  };
  const saveOpts = () => prefs.set('generator', genOpts);

  const seg = (value, choices, onPick) => el('div', { class: 'seg', role: 'group' }, choices.map(([v, text]) => el('button', {
    type: 'button', 'aria-pressed': String(v === value), text, onclick: () => onPick(v),
  })));
  const toggle = (key, text) => el('label', { class: 'check' }, [el('input', { type: 'checkbox', checked: genOpts[key] ? true : null,
    onchange: (ev) => {
      genOpts[key] = ev.target.checked;
      if (genOpts.kind === 'chars' && !['lower', 'upper', 'digits', 'symbols'].some((k) => genOpts[k])) { genOpts[key] = true; ev.target.checked = true; return; }
      saveOpts(); regen();
    } }), el('span', { text })]);
  const slider = (key, min, max, text) => {
    const value = el('span', { class: 'gen__num', text: String(genOpts[key]) });
    return el('label', { class: 'gen__slider' }, [el('span', { text }), el('input', { type: 'range', min: String(min), max: String(max), value: String(genOpts[key]),
      oninput: (ev) => { genOpts[key] = Number(ev.target.value); value.textContent = ev.target.value; saveOpts(); regen(); } }), value]);
  };
  const renderOpts = () => {
    const k = genOpts.kind;
    optsBox.replaceChildren(
      seg(k, [['chars', T('Random', 'Случайный')], ['passphrase', T('Words', 'Слова')], ['pronounceable', T('Pronounceable', 'Читаемый')]], (v) => { genOpts.kind = v; saveOpts(); renderOpts(); regen(); }),
      ...(k === 'chars' ? [
        slider('length', 8, 64, T('Length', 'Длина')),
        el('div', { class: 'gen__checks' }, [toggle('upper', 'A–Z'), toggle('lower', 'a–z'), toggle('digits', '0–9'), toggle('symbols', '!#$%'), toggle('avoidAmbiguous', T('No look-alikes (l, 1, O, 0)', 'Без похожих (l, 1, O, 0)'))]),
      ] : k === 'passphrase' ? [
        slider('words', 3, 10, T('Words', 'Слов')),
        el('label', { class: 'gen__sep' }, [el('span', { text: T('Separator', 'Разделитель') }), el('select', { onchange: (ev) => { genOpts.separator = ev.target.value; saveOpts(); regen(); } },
          [['-', T('hyphen', 'дефис')], [' ', T('space', 'пробел')], ['.', T('period', 'точка')], ['_', '_'], ['', T('none', 'без')]].map(([v, t]) => el('option', { value: v, selected: genOpts.separator === v ? true : null, text: t })))]),
        el('div', { class: 'gen__checks' }, [toggle('capitalize', T('One capital letter', 'Одна заглавная')), toggle('number', T('One digit', 'Одна цифра'))]),
      ] : [
        slider('syllables', 3, 10, T('Syllables', 'Слогов')),
        el('div', { class: 'gen__checks' }, [toggle('capitalize', T('One capital letter', 'Одна заглавная')), toggle('number', T('Two digits at the end', 'Две цифры в конце'))]),
      ]),
    );
  };
  renderOpts();
  show();

  generatorDialog.replaceChildren(el('div', { class: 'sheet__body' }, [
    el('header', { class: 'sheet__head' }, [el('h2', { text: T('Password Generator', 'Генератор паролей') }),
      el('button', { class: 'iconBtn', type: 'button', 'aria-label': T('Close', 'Закрыть'), onclick: () => generatorDialog.close() }, [icon('close')])]),
    el('div', { class: 'gen__display' }, [out, el('button', { class: 'iconBtn', type: 'button', title: T('New password', 'Другой пароль'), 'aria-label': T('New password', 'Другой пароль'), onclick: regen }, [icon('refresh')])]),
    meterSlot,
    optsBox,
    el('p', { class: 'gen__note', text: T(
      'Bits count every equally likely outcome of these settings, so the number holds even if someone knows exactly how it was made.',
      'Биты считают все равновероятные исходы этих настроек, так что число верно, даже если известно, как именно пароль создан.') }),
    el('div', { class: 'sheet__actions' }, [
      el('button', { class: 'btn', type: 'button', onclick: () => copyValue(current.password, T('Password', 'Пароль')) }, [icon('copy', 15), el('span', { text: T('Copy', 'Скопировать') })]),
      onUse ? el('button', { class: 'btn btn--primary', type: 'button', text: T('Use Password', 'Использовать'), onclick: () => { onUse(current.password); generatorDialog.close(); } }) : null,
    ]),
  ]));
  if (!generatorDialog.open) generatorDialog.showModal();
}

// =====================================================================
// Диалог-вопрос
// =====================================================================
/** ask({ title, message, fields: [{ name, label, type, value }], ok, danger }) → значения | true | null */
function ask({ title, message, fields = [], ok = 'OK', cancel = T('Cancel', 'Отмена'), danger = false, validate }) {
  return new Promise((resolve) => {
    const inputs = fields.map((f) => {
      if (f.type === 'password') {
        const box = passwordInput({ id: `ask-${f.name}`, placeholder: f.placeholder || '', autocomplete: f.autocomplete || 'current-password' });
        return { f, input: box.input, node: el('div', { class: 'ask__field' }, [el('label', { class: 'form__label', for: `ask-${f.name}`, text: f.label }), box.box]) };
      }
      const input = el('input', { class: 'field__input', id: `ask-${f.name}`, value: f.value || '', placeholder: f.placeholder || '', autocomplete: 'off' });
      return { f, input, node: el('div', { class: 'ask__field' }, [el('label', { class: 'form__label', for: `ask-${f.name}`, text: f.label }), input]) };
    });
    const error = el('p', { class: 'ask__error', role: 'alert' });
    let done = false;
    const finish = (value) => { if (done) return; done = true; askDialog.close(); askDialog.replaceChildren(); resolve(value); };
    const okBtn = el('button', { class: `btn ${danger ? 'btn--danger' : 'btn--primary'}`, type: 'submit', text: ok });
    const form = el('form', { class: 'sheet__body', method: 'dialog' }, [
      el('header', { class: 'sheet__head' }, [el('h2', { text: title })]),
      message ? (typeof message === 'string' ? el('p', { class: 'ask__text', text: message }) : message) : null,
      ...inputs.map((i) => i.node),
      error,
      el('div', { class: 'sheet__actions' }, [el('button', { class: 'btn', type: 'button', text: cancel, onclick: () => finish(null) }), okBtn]),
    ]);
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const values = Object.fromEntries(inputs.map(({ f, input }) => [f.name, input.value]));
      if (validate) {
        okBtn.disabled = true;
        const problem = await validate(values);
        okBtn.disabled = false;
        if (problem) { error.textContent = problem; return; }
      }
      for (const { input } of inputs) input.value = '';
      finish(fields.length ? values : true);
    });
    askDialog.replaceChildren(form);
    askDialog.onclose = () => finish(null);
    askDialog.showModal();
    (inputs[0]?.input || okBtn).focus();
  });
}

// =====================================================================
// Настройки
// =====================================================================
function settingsSection(title, children, note) {
  return el('section', { class: 'set' }, [el('h3', { class: 'set__title', text: title }), ...children, note ? el('p', { class: 'set__note', text: note }) : null]);
}
function settingRow(label, control, sub) {
  return el('div', { class: 'set__row' }, [el('div', { class: 'set__label' }, [el('span', { text: label }), sub ? el('small', { text: sub }) : null]), el('div', { class: 'set__control' }, [control])]);
}
function selectOf(value, options, onchange) {
  return el('select', { onchange: (ev) => onchange(ev.target.value) }, options.map(([v, text]) => el('option', { value: String(v), selected: String(v) === String(value) ? true : null, text })));
}

async function openSettings() {
  if (!session) return;
  settingsDialog.replaceChildren(el('div', { class: 'sheet__body' }, [el('p', { class: 'muted', text: '…' })]));
  if (!settingsDialog.open) settingsDialog.showModal();
  await renderSettings();
}

async function renderSettings() {
  if (!session) return;
  const device = file.slots.find((s) => s.type === 'device');
  const secret = file.slots.find((s) => s.type === 'secret');
  let keysList = [];
  if (caps.pier && caps.auth?.securityKey?.supported) {
    try { keysList = await epwa.auth.securityKeys(); } catch { keysList = []; }
  }
  const unlock = [];
  unlock.push(settingRow(T('Master password', 'Мастер-пароль'), el('button', { class: 'btn btn--small', type: 'button', text: T('Change…', 'Сменить…'), onclick: () => changeMaster() }),
    T('Always opens the vault. It’s also how backups open.', 'Открывает хранилище всегда. Им же открываются резервные копии.')));
  if (caps.pier) {
    const systemOn = !!device || (secret?.protection === 'system');
    const canSystem = OS !== 'linux' && (caps.keys || !!epwa.secrets);
    if (canSystem) {
      unlock.push(settingRow(systemFactor().replace(/^./, (c) => c.toUpperCase()), el('button', {
        class: `btn btn--small${systemOn ? '' : ' btn--primary'}`, type: 'button', text: systemOn ? T('Turn Off', 'Выключить') : T('Turn On', 'Включить'),
        onclick: () => (systemOn ? disableSystem() : enableSystem()),
      }), device
        ? (device.hardware
          ? T('The vault key is wrapped by a key that never leaves this computer’s secure hardware.', 'Ключ хранилища завёрнут ключом, который не покидает защищённое железо этого компьютера.')
          : T('The vault key is wrapped by a key kept by this computer’s system keychain.', 'Ключ хранилища завёрнут ключом, который хранит системная связка ключей.'))
        : secret?.protection === 'system'
          ? T('The vault key is in the system keychain, released after a check.', 'Ключ хранилища лежит в системной связке ключей и выдаётся после проверки.')
          : T('Open the vault without typing the master password, on this computer only.', 'Открывать без ввода мастер-пароля — только на этом компьютере.')));
    }
    if (caps.auth?.securityKey?.supported) {
      const keyRows = keysList.map((k) => el('li', { class: 'keyRow' }, [icon('key', 16), el('span', { class: 'keyRow__name', text: k.name }),
        k.protectsSecrets ? null : el('span', { class: 'chip', text: T('confirm only', 'только проверка') }),
        el('button', { class: 'linkBtn linkBtn--danger', type: 'button', text: T('Remove…', 'Удалить…'), onclick: () => removeKey(k) })]));
      unlock.push(el('div', { class: 'set__row set__row--stack' }, [
        el('div', { class: 'set__label' }, [el('span', { text: T('Security keys (FIDO2)', 'Аппаратные ключи (FIDO2)') }), el('small', { text: secret?.protection === 'securityKey'
          ? T('The vault key is encrypted with your security key; touching any registered key opens the vault.', 'Ключ хранилища зашифрован аппаратным ключом; открывает касание любого из зарегистрированных.')
          : T('YubiKey, SoloKey, Nitrokey, Titan and other FIDO2 keys. Register a backup key and keep it somewhere safe.', 'YubiKey, SoloKey, Nitrokey, Titan и другие ключи FIDO2. Зарегистрируйте запасной ключ и храните его отдельно.') })]),
        keyRows.length ? el('ul', { class: 'keyList' }, keyRows) : null,
        el('div', { class: 'set__buttons' }, [el('button', { class: 'btn btn--small', type: 'button', text: keysList.length ? T('Add Backup Key…', 'Добавить запасной ключ…') : T('Add Security Key…', 'Добавить ключ…'), onclick: () => addKey(keysList.length) })]),
      ]));
    }
  }
  const backupWarn = T(
    'If you lose the master password and every other way in, the data can’t be recovered. Keep an encrypted backup somewhere else.',
    'Если потерять мастер-пароль и все остальные способы входа, данные не восстановить. Держите зашифрованную резервную копию в другом месте.');

  settingsDialog.replaceChildren(el('div', { class: 'sheet__body' }, [
    el('header', { class: 'sheet__head' }, [el('h2', { text: T('Settings', 'Настройки') }),
      el('button', { class: 'iconBtn', type: 'button', 'aria-label': T('Close', 'Закрыть'), onclick: () => settingsDialog.close() }, [icon('close')])]),
    el('div', { class: 'sets' }, [
      settingsSection(T('Unlock', 'Вход'), [
        ...unlock,
        caps.pier ? null : el('div', { class: 'set__row set__row--stack' }, [browserNotice()]),
      ], backupWarn),
      settingsSection(T('Auto-lock', 'Автоблокировка'), [
        settingRow(T('After inactivity', 'После бездействия'), selectOf(settings.idleMinutes, [[1, T('1 minute', '1 минута')], [5, T('5 minutes', '5 минут')], [15, T('15 minutes', '15 минут')], [30, T('30 minutes', '30 минут')], [60, T('1 hour', '1 час')]],
          (v) => { settings.idleMinutes = Number(v); saveSettings(); })),
        settingRow(T('When the window is hidden', 'Когда окно скрыто'), selectOf(settings.hiddenSeconds, [[0, T('Immediately', 'Сразу')], [60, T('After 1 minute', 'Через минуту')], [300, T('After 5 minutes', 'Через 5 минут')], [-1, T('Never', 'Никогда')]],
          (v) => { settings.hiddenSeconds = Number(v); saveSettings(); })),
      ], caps.pier ? T('The vault also locks when the screen locks or the computer sleeps.', 'Хранилище запирается и при блокировке экрана или сне компьютера.') : null),
      settingsSection(T('Clipboard', 'Буфер обмена'), [
        settingRow(T('Clear copied passwords', 'Очищать скопированные пароли'), selectOf(settings.clipSeconds, [[15, T('After 15 s', 'Через 15 с')], [30, T('After 30 s', 'Через 30 с')], [60, T('After 1 min', 'Через минуту')], [90, T('After 90 s', 'Через 90 с')]],
          (v) => { settings.clipSeconds = Number(v); saveSettings(); })),
      ], T('Copied usernames and links stay. Clearing replaces whatever is on the clipboard at that moment.', 'Логины и ссылки не стираются. Очистка заменяет то, что в этот момент лежит в буфере.')),
      settingsSection(T('Your data', 'Данные'), [
        settingRow(T('Import passwords', 'Импорт паролей'), el('button', { class: 'btn btn--small', type: 'button', text: T('Import CSV…', 'Импорт CSV…'), onclick: () => pickFile('csv') }),
          T('Chrome, Edge, Firefox, Safari, Bitwarden, 1Password, KeePassXC', 'Chrome, Edge, Firefox, Safari, Bitwarden, 1Password, KeePassXC')),
        settingRow(T('Encrypted backup', 'Зашифрованная копия'), el('div', { class: 'set__buttons' }, [
          el('button', { class: 'btn btn--small', type: 'button', text: T('Export…', 'Сохранить…'), onclick: () => exportBackup() }),
          el('button', { class: 'btn btn--small', type: 'button', text: T('Restore…', 'Добавить из копии…'), onclick: () => pickFile('backup') }),
        ]), T('Opens with the master password. Restoring adds missing items and keeps the newer version of each.', 'Открывается мастер-паролем. Восстановление добавляет недостающее и оставляет более новую версию каждой записи.')),
        settingRow(T('Unencrypted export', 'Открытый экспорт'), el('button', { class: 'btn btn--small', type: 'button', text: T('Export CSV…', 'CSV…'), onclick: () => exportPlainCSV() }),
          T('Readable by anyone who gets the file.', 'Его прочтёт любой, у кого окажется файл.')),
      ], caps.pier
        ? T('Stored encrypted in the app’s private folder (vault.json).', 'Хранится зашифрованным в личной папке приложения (vault.json).')
        : T('Stored encrypted in this browser’s storage for apps.bythe.net.', 'Хранится зашифрованным в хранилище браузера для apps.bythe.net.')),
      settingsSection(T('Language', 'Язык'), [
        settingRow(T('Interface language', 'Язык интерфейса'), selectOf(lang, [['en', 'English'], ['ru', 'Русский']], (v) => { lang = v; prefs.set('lang', v); root.lang = lang; document.title = T('Passwords', 'Пароли'); renderShell(); renderSettings(); updateMenu(); })),
      ]),
      settingsSection(T('Erase', 'Удаление'), [
        settingRow(T('Erase this vault', 'Стереть хранилище'), el('button', { class: 'btn btn--small btn--danger', type: 'button', text: T('Erase…', 'Стереть…'), onclick: () => eraseVault() }),
          T('Deletes the vault and its unlock keys from this computer.', 'Удаляет хранилище и его ключи входа с этого компьютера.')),
      ]),
    ]),
  ]));
}

async function confirmMaster(title, message, okLabel, danger = false) {
  const slot = file.slots.find((s) => s.type === 'password');
  return ask({
    title, message, ok: okLabel, danger,
    fields: [{ name: 'pw', label: T('Master password', 'Мастер-пароль'), type: 'password' }],
    validate: async ({ pw }) => {
      try { wipe(await openPasswordSlot(slot, pw)); return null; } catch (e) { return errorText(e); }
    },
  });
}

async function changeMaster() {
  const answer = await ask({
    title: T('Change Master Password', 'Смена мастер-пароля'),
    message: T('Other unlock methods keep working. Backups you made before still open with the old password.', 'Остальные способы входа продолжат работать. Сделанные раньше копии по-прежнему открываются старым паролем.'),
    ok: T('Change', 'Сменить'),
    fields: [
      { name: 'old', label: T('Current master password', 'Текущий мастер-пароль'), type: 'password' },
      { name: 'pw', label: T('New master password', 'Новый мастер-пароль'), type: 'password', autocomplete: 'new-password' },
      { name: 'pw2', label: T('Repeat new password', 'Новый ещё раз'), type: 'password', autocomplete: 'new-password' },
    ],
    validate: async ({ old, pw, pw2 }) => {
      try { wipe(await openPasswordSlot(file.slots.find((s) => s.type === 'password'), old)); } catch (e) { return errorText(e); }
      if (pw.length < 10) return T('Use at least 10 characters.', 'Нужно не меньше 10 символов.');
      if (estimateStrength(pw).level < 1) return T('Too easy to guess. Add words or length.', 'Слишком легко подобрать. Добавьте слов или длины.');
      if (pw !== pw2) return T('The two entries don’t match.', 'Пароли не совпадают.');
      return null;
    },
  });
  if (!answer) return;
  const slot = await makePasswordSlot(session.vk, answer.pw);
  file.slots = [slot, ...file.slots.filter((s) => s.type !== 'password')];
  await persist({ content: false });
  toast(T('Master password changed', 'Мастер-пароль сменён'));
}

const DEVICE_KEY = 'vault-unlock';
const SECRET_KEY = 'vault-key';

async function enableSystem() {
  const reason = T('turn on quick unlock for Passwords', 'включить быстрый вход в «Пароли»');
  try {
    if (caps.keys) {
      // Ключ устройства: ECDH P-256 в Secure Enclave / TPM, каждое использование — проверка владельца.
      let info;
      try {
        info = await epwa.keys.create({ name: DEVICE_KEY, algorithm: 'ecdh-p256', hardware: 'preferred', userPresence: true });
      } catch (error) {
        if (error?.code !== 'E_BAD_PARAMS') throw error;
        // Остался от стёртого хранилища: он больше ничего не открывает.
        await epwa.keys.delete(DEVICE_KEY);
        info = await epwa.keys.create({ name: DEVICE_KEY, algorithm: 'ecdh-p256', hardware: 'preferred', userPresence: true });
      }
      const slot = await makeDeviceSlot(session.vk, info.publicKey, { key: DEVICE_KEY, hardware: info.hardware });
      // Проверить сразу: включённый, но не работающий вход хуже выключенного.
      const { secret } = await epwa.keys.deriveBits(DEVICE_KEY, slot.epk, { reason });
      const check = await openDeviceSlot(slot, secret);
      const same = check.every((b, i) => b === session.vk[i]);
      wipe(check);
      if (!same) throw new Error(T('The device key gave a different result.', 'Ключ устройства дал другой результат.'));
      file.slots = [...file.slots.filter((s) => s.type !== 'device'), slot];
    } else {
      // Без epwa.keys — VK в связке ключей, выдаётся после проверки (protected: true).
      if (file.slots.some((s) => s.type === 'secret' && s.protection === 'securityKey')) {
        throw new Error(T('This Pier can keep only one protected copy, and your security key already uses it.', 'Этот Pier хранит только одну защищённую копию, и её уже занимает аппаратный ключ.'));
      }
      await epwa.secrets.set(SECRET_KEY, toB64(session.vk), { protected: true });
      file.slots = [...file.slots.filter((s) => s.type !== 'secret'), { type: 'secret', key: SECRET_KEY, protection: 'system' }];
    }
    await persist({ content: false });
    toast(T(`${systemFactor()} is on`, `${systemFactor()}: включено`));
  } catch (error) {
    if (error?.code !== 'E_CANCELLED') toast(errorText(error), 'error');
  }
  renderSettings();
}

async function disableSystem() {
  const device = file.slots.find((s) => s.type === 'device');
  try {
    if (device) {
      file.slots = file.slots.filter((s) => s.type !== 'device');
      await persist({ content: false });
      try { await epwa.keys.delete(device.key); } catch { /* слот уже убран — ключ бесполезен */ }
    } else {
      file.slots = file.slots.filter((s) => !(s.type === 'secret' && s.protection === 'system'));
      await persist({ content: false });
      try { await epwa.secrets.delete(SECRET_KEY); } catch { /* слота уже нет */ }
    }
    toast(T(`${systemFactor()} is off`, `${systemFactor()}: выключено`));
  } catch (error) {
    toast(errorText(error), 'error');
  }
  renderSettings();
}

async function addKey(existing) {
  const answer = await ask({
    title: existing ? T('Add Backup Key', 'Запасной ключ') : T('Add Security Key', 'Аппаратный ключ'),
    message: existing
      ? T('Pier will ask you to touch a key you already registered, then the new one.', 'Pier попросит коснуться уже зарегистрированного ключа, затем нового.')
      : T('Insert the key. Pier will ask you to touch it twice, and for its PIN if it has one.', 'Вставьте ключ. Pier попросит коснуться его дважды и ввести PIN, если он задан.'),
    ok: T('Continue', 'Продолжить'),
    fields: [{ name: 'name', label: T('Name', 'Название'), value: existing ? T('Backup key', 'Запасной ключ') : T('Security key', 'Аппаратный ключ') }],
  });
  if (!answer) return;
  try {
    const key = await epwa.auth.enrollSecurityKey({ name: answer.name.trim() || T('Security key', 'Аппаратный ключ') });
    caps.auth = await epwa.auth.available().catch(() => caps.auth);
    if (key.protectsSecrets) {
      // VK под ключ FIDO2 (hmac-secret): set без касания, get — касание любого из ключей.
      const prior = file.slots.find((s) => s.type === 'secret');
      if (prior?.protection !== 'securityKey') {
        await epwa.secrets.set(SECRET_KEY, toB64(session.vk), { protected: 'securityKey' });
        file.slots = [...file.slots.filter((s) => s.type !== 'secret'), { type: 'secret', key: SECRET_KEY, protection: 'securityKey' }];
        await persist({ content: false });
      }
      toast(T(`“${key.name}” can now unlock the vault`, `«${key.name}» теперь открывает хранилище`));
    } else {
      toast(T('This key can’t encrypt, so it can’t unlock the vault (no hmac-secret).', 'Этот ключ не умеет шифровать (нет hmac-secret) и открыть хранилище не сможет.'), 'error');
    }
  } catch (error) {
    if (error?.code !== 'E_CANCELLED') toast(errorText(error), 'error');
  }
  renderSettings();
}

async function removeKey(key) {
  try {
    const removed = await epwa.auth.removeSecurityKey(key.id);
    if (!removed) return;
    // Последний ключ хранилища уносит с собой и секреты 'securityKey' — снять слот.
    let names = [];
    try { const r = await epwa.secrets.keys(); names = Array.isArray(r) ? r : (r?.keys || []); } catch { /* ниже — по списку ключей */ }
    const left = await epwa.auth.securityKeys().catch(() => []);
    if (!names.includes(SECRET_KEY) || !left.some((k) => k.protectsSecrets)) {
      file.slots = file.slots.filter((s) => !(s.type === 'secret' && s.protection === 'securityKey'));
      await persist({ content: false });
    }
    caps.auth = await epwa.auth.available().catch(() => caps.auth);
    toast(T(`“${key.name}” removed`, `«${key.name}» удалён`));
  } catch (error) {
    if (error?.code !== 'E_CANCELLED') toast(errorText(error), 'error');
  }
  renderSettings();
}

async function eraseVault() {
  const ok = await confirmMaster(T('Erase This Vault?', 'Стереть хранилище?'),
    T('Every item will be deleted from this computer, along with Touch ID / Windows Hello and security-key unlock for it. Encrypted backups you saved elsewhere aren’t touched.',
      'С этого компьютера исчезнут все записи и быстрый вход для них. Зашифрованные копии, сохранённые в другом месте, не пострадают.'),
    T('Erase', 'Стереть'), true);
  if (!ok) return;
  const device = file.slots.find((s) => s.type === 'device');
  const secret = file.slots.find((s) => s.type === 'secret');
  await saving;
  await store.erase();
  if (device) try { await epwa.keys.delete(device.key); } catch { /* нет ключа — нечего удалять */ }
  if (secret) try { await epwa.secrets.delete(secret.key); } catch { /* так же */ }
  wipe(session.vk);
  session = null;
  file = null;
  closeDialogs(true);
  sideEl.replaceChildren(); listBar.replaceChildren(); itemsEl.replaceChildren(); detailEl.replaceChildren();
  showGate('setup');
}

// ---------- Импорт и экспорт ----------
let pickPurpose = null;
function pickFile(purpose) {
  pickPurpose = purpose;
  fileInput.value = '';
  fileInput.accept = purpose === 'csv' ? '.csv,text/csv' : '.json,.pwvault,application/json';
  fileInput.click();
}
fileInput.addEventListener('change', async () => {
  const picked = fileInput.files?.[0];
  fileInput.value = '';
  if (!picked) return;
  if (picked.size > 32 * 1024 * 1024) { toast(T('That file is too large.', 'Файл слишком большой.'), 'error'); return; }
  const text = await picked.text();
  if (pickPurpose === 'csv') importFromCSV(text, picked.name);
  else restoreBackup(text);
});

async function importFromCSV(text, name) {
  if (!session) return;
  const { format, entries: found, skipped } = importCSV(text);
  if (!found.length) { toast(T('No passwords found in that file.', 'В этом файле нет паролей.'), 'error'); return; }
  const names = { chrome: 'Chrome / Edge', firefox: 'Firefox', bitwarden: 'Bitwarden', '1password': '1Password', safari: 'Safari', keepassxc: 'KeePassXC', passwords: T('Passwords', 'Пароли'), generic: 'CSV' };
  const key = (e) => `${e.title}\n${e.username}\n${e.password}\n${(e.urls || [])[0] || ''}`;
  const have = new Set(entries().map(key));
  const fresh = found.filter((e) => !have.has(key(e)));
  const message = el('div', { class: 'ask__text' }, [
    el('p', { text: T(`${found.length} items from ${names[format] || 'CSV'} in “${name}”.`, `${found.length} записей из ${names[format] || 'CSV'} в «${name}».`) }),
    found.length - fresh.length ? el('p', { text: T(`${found.length - fresh.length} are already in the vault and will be skipped.`, `${found.length - fresh.length} уже есть в хранилище — их пропустим.`) }) : null,
    skipped ? el('p', { text: T(`${skipped} rows aren’t logins (cards, identities) and were left out.`, `${skipped} строк — не логины (карты, документы), их пропустили.`) }) : null,
    el('p', { class: 'ask__warn', text: T('The CSV file holds your passwords unencrypted. Delete it once the import is done.', 'В CSV-файле пароли не зашифрованы. Удалите его после импорта.') }),
  ]);
  if (!fresh.length) { toast(T('Everything in that file is already here.', 'Всё из этого файла уже есть.')); return; }
  const ok = await ask({ title: T('Import Passwords', 'Импорт паролей'), message, ok: T(`Import ${fresh.length}`, `Импортировать: ${fresh.length}`) });
  if (!ok) return;
  const now = nowISO();
  for (const e of fresh) session.content.entries.push(normalizeEntry({ ...e, id: uid(), created: now, updated: now }));
  persist();
  renderShell();
  toast(T(`Imported ${fresh.length} items`, `Импортировано: ${fresh.length}`));
}

async function restoreBackup(text) {
  let backup;
  try { backup = parseVaultFile(text); } catch (error) { toast(errorText(error), 'error'); return; }
  const slot = backup.slots.find((s) => s.type === 'password');
  let vk = null;
  const answer = await ask({
    title: T('Open Backup', 'Открыть копию'),
    message: T(`Backup from ${new Date(backup.updated || backup.created).toLocaleDateString(lang === 'ru' ? 'ru-RU' : 'en-US')}. Enter the master password it was made with.`,
      `Копия от ${new Date(backup.updated || backup.created).toLocaleDateString('ru-RU')}. Введите мастер-пароль, с которым она сделана.`),
    ok: T('Open', 'Открыть'),
    fields: [{ name: 'pw', label: T('Backup’s master password', 'Мастер-пароль копии'), type: 'password' }],
    validate: async ({ pw }) => { try { vk = await openPasswordSlot(slot, pw); return null; } catch (e) { return errorText(e); } },
  });
  if (!answer || !vk) return;
  let content;
  try { content = normalizeContent(await decryptContent(vk, backup.vault)); } catch (error) { wipe(vk); toast(errorText(error), 'error'); return; }

  if (!session) {
    // На экране создания: копия становится хранилищем этого компьютера.
    file = vaultFile({ slots: [slot], box: backup.vault, created: backup.created, updated: backup.updated });
    await store.save(JSON.stringify(file));
    await openSession(vk);
    toast(T(`Restored ${content.entries.length} items`, `Восстановлено записей: ${content.entries.length}`));
    return;
  }
  wipe(vk);
  // В открытое хранилище: недостающее добавить, у совпавших по id — оставить новее.
  let added = 0;
  let updated = 0;
  const byId = new Map(session.content.entries.map((e, i) => [e.id, i]));
  for (const e of content.entries) {
    const i = byId.get(e.id);
    if (i == null) { session.content.entries.push(e); added++; } else if (e.updated > session.content.entries[i].updated) { session.content.entries[i] = e; updated++; }
  }
  persist();
  renderShell();
  toast(T(`Added ${added}, updated ${updated} from the backup`, `Из копии: добавлено ${added}, обновлено ${updated}`));
}

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = el('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
const today = () => new Date().toISOString().slice(0, 10);

async function exportBackup() {
  await persist();
  download(`Passwords backup ${today()}.json`, JSON.stringify(backupOf(file), null, 1), 'application/json');
  toast(T('Backup saved to Downloads', 'Копия сохранена в «Загрузки»'));
}

async function exportPlainCSV() {
  const ok = await confirmMaster(T('Export Unencrypted CSV?', 'Сохранить пароли открытым текстом?'),
    el('div', { class: 'ask__text' }, [
      el('p', { text: T('The file will contain every password in plain text. Anyone who gets it can read them.', 'В файле будут все пароли открытым текстом. Прочитать их сможет любой, у кого он окажется.') }),
      el('p', { class: 'ask__warn', text: T('Move it where it’s needed and delete it right after. For a copy to keep, use the encrypted backup.', 'Перенесите его, куда нужно, и сразу удалите. Для хранения — зашифрованная копия.') }),
    ]), T('Export CSV', 'Сохранить CSV'), true);
  if (!ok || !session) return;
  download(`Passwords ${today()}.csv`, exportCSV(entries()), 'text/csv');
}

// =====================================================================
// Справка: как защищены данные
// =====================================================================
function openHelp() {
  const p = (text) => el('p', { text });
  const security = [
    el('h3', { text: T('How your data is protected', 'Как защищены данные') }),
    p(T('Your vault is one document encrypted with AES-256-GCM using a random 256-bit vault key. Only ciphertext is ever written — to the app’s private folder in Pier, or to this browser’s storage elsewhere. No server, no account, no network requests: nothing leaves this device unless you export it.',
      'Хранилище — один документ, зашифрованный AES-256-GCM случайным 256-битным ключом. Записывается только шифротекст — в личную папку приложения в Pier или в хранилище браузера. Ни сервера, ни учётной записи, ни сетевых запросов: без вашего экспорта ничего не покидает устройство.')),
    p(T('The vault key itself is never stored in the open. It’s wrapped several ways, and any one of them opens the vault:',
      'Сам ключ хранилища открыто не хранится. Он «завёрнут» несколькими способами, и любой из них открывает хранилище:')),
    el('ul', {}, [
      el('li', { text: T('Master password — stretched with PBKDF2-SHA-256 (600,000 iterations, random salt). Always available, and it opens backups.', 'Мастер-пароль — через PBKDF2-SHA-256 (600 000 итераций, случайная соль). Работает всегда, им же открываются копии.') }),
      el('li', { text: T('Touch ID / Windows Hello (in Pier) — a key that never leaves this computer’s secure hardware unwraps the vault key, and every use asks you first.', 'Touch ID / Windows Hello (в Pier) — ключ хранилища разворачивает ключ, который не покидает защищённое железо компьютера; каждое использование подтверждаете вы.') }),
      el('li', { text: T('Security key (in Pier) — the vault key is encrypted so that only a touch of your registered FIDO2 key can decrypt it.', 'Аппаратный ключ (в Pier) — ключ хранилища зашифрован так, что расшифровать его может только касание вашего ключа FIDO2.') }),
    ]),
    p(T('While unlocked, the decrypted vault lives only in this window’s memory. Locking drops it and wipes the key bytes; the vault locks on its own after inactivity and, in Pier, when the screen locks.',
      'Пока хранилище открыто, расшифрованные данные есть только в памяти этого окна. Блокировка их выбрасывает и затирает байты ключа; хранилище запирается само после бездействия, а в Pier — и при блокировке экрана.')),
    el('p', { class: 'help__warn', text: T(
      'There is no recovery. If you forget the master password and lose every other way in, nobody — including the author of this app — can open the vault. Keep an encrypted backup.',
      'Восстановления нет. Если забыть мастер-пароль и потерять остальные способы входа, открыть хранилище не сможет никто, включая автора приложения. Держите зашифрованную копию.') }),
    p(T('Limits worth knowing: JavaScript can’t guarantee that copies of text are erased from memory; anything that controls this computer while the vault is open can read it; in a browser tab, other pages of apps.bythe.net share the storage (they can delete the ciphertext, not read it).',
      'Чего это не обещает: JavaScript не гарантирует, что копии строк сотрутся из памяти; то, что управляет компьютером, пока хранилище открыто, может его прочитать; во вкладке браузера хранилище общее с другими страницами apps.bythe.net (удалить шифротекст они могут, прочитать — нет).')),
  ];
  const keys = [
    [`${MOD}F`, T('Search', 'Поиск')],
    [`${MOD}N`, T('New item', 'Новая запись')],
    [`${MOD}C`, T('Copy password', 'Скопировать пароль')],
    [`${MOD}${SHIFT}C`, T('Copy username', 'Скопировать логин')],
    [`${MOD}${ALT}C`, T('Copy one-time code', 'Скопировать одноразовый код')],
    [`${MOD}E`, T('Edit item', 'Изменить запись')],
    [`${MOD}S`, T('Save while editing', 'Сохранить при правке')],
    [`${MOD}G`, T('Password generator', 'Генератор паролей')],
    [`${MOD}L`, T('Lock', 'Запереть')],
    [`${MOD},`, T('Settings', 'Настройки')],
    ['↑ ↓', T('Move through the list', 'По списку')],
    ['Esc', T('Cancel, clear search', 'Отмена, сброс поиска')],
  ];
  helpDialog.replaceChildren(el('div', { class: 'sheet__body' }, [
    el('header', { class: 'sheet__head' }, [el('h2', { text: T('Passwords Help', 'Справка') }),
      el('button', { class: 'iconBtn', type: 'button', 'aria-label': T('Close', 'Закрыть'), onclick: () => helpDialog.close() }, [icon('close')])]),
    el('div', { class: 'help' }, [
      el('div', { class: 'help__text' }, security),
      el('div', {}, [el('h3', { text: T('Keyboard', 'Клавиатура') }), el('dl', { class: 'keys' }, keys.flatMap(([k, d]) => [el('dt', {}, [el('kbd', { text: k })]), el('dd', { text: d })]))]),
    ]),
  ]));
  if (!helpDialog.open) helpDialog.showModal();
}

// =====================================================================
// Клавиатура
// =====================================================================
function selectedEntry() { return ui.draft ? null : findEntry(ui.selected); }
function hasTextSelection() {
  const a = document.activeElement;
  if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA') && a.selectionStart !== a.selectionEnd) return true;
  const s = window.getSelection();
  return !!s && !s.isCollapsed && String(s).length > 0;
}
const ACTIONS = {
  find: () => { if (!session) return; if (ui.draft) return; ui.view = 'list'; shellEl.dataset.view = 'list'; searchInput?.focus(); searchInput?.select(); },
  new: () => { if (session && !ui.draft) newEntry(); },
  copyPassword: () => { const e = selectedEntry(); if (e?.password) copyValue(e.password, T('Password', 'Пароль')); },
  copyUsername: () => { const e = selectedEntry(); if (e?.username) copyValue(e.username, T('Username', 'Логин'), { secret: false }); },
  copyCode: () => copyOtp(selectedEntry()),
  edit: () => { const e = selectedEntry(); if (e) editEntry(e.id); },
  save: () => { if (ui.draft) saveDraft(); },
  generator: () => { if (session) openGenerator(); },
  lock: () => lock(),
  settings: () => { if (session) openSettings(); },
  help: () => openHelp(),
  delete: () => { const e = selectedEntry(); if (e) deleteEntry(e.id); },
  importCSV: () => { if (session) pickFile('csv'); },
  exportBackup: () => { if (session) exportBackup(); },
};
let lastAction = { id: '', at: 0 };
function runAction(id) {
  // Пункт меню Pier и keydown страницы могут прийти на одно нажатие — второй гасим.
  const now = performance.now();
  if (lastAction.id === id && now - lastAction.at < 150) return;
  lastAction = { id, at: now };
  ACTIONS[id]?.();
}

document.addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  const mod = realMac ? event.metaKey : event.ctrlKey;
  const anyDialog = document.querySelector('dialog[open]');
  const code = event.code;
  let action = null;
  if (mod && !event.altKey && !event.shiftKey) {
    if (code === 'KeyF') action = 'find';
    else if (code === 'KeyN') action = 'new';
    else if (code === 'KeyL') action = 'lock';
    else if (code === 'KeyG') action = 'generator';
    else if (code === 'KeyE') action = 'edit';
    else if (code === 'KeyS') action = 'save';
    else if (event.key === ',') action = 'settings';
    else if (event.key === '/') action = 'help';
    else if (code === 'KeyC' && !hasTextSelection() && selectedEntry()) action = 'copyPassword';
    else if ((event.key === 'Backspace' || event.key === 'Delete') && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '')) action = 'delete';
  } else if (mod && event.shiftKey && !event.altKey && code === 'KeyC') action = 'copyUsername';
  else if (mod && event.altKey && !event.shiftKey && code === 'KeyC') action = 'copyCode';
  else if (event.key === 'F1') action = 'help';
  else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && ui.draft) action = 'save';

  if (action === 'lock') { event.preventDefault(); runAction('lock'); return; }
  if (!session && action !== 'help') return;
  if (anyDialog && action) {
    if (action === 'help' || action === 'settings' || action === 'generator') {
      event.preventDefault();
      const target = { help: helpDialog, settings: settingsDialog, generator: generatorDialog }[action];
      const same = target.open;
      anyDialog.close();
      if (!same) runAction(action);
    }
    return;
  }
  if (action) {
    if (action === 'edit' && ui.draft) return;
    event.preventDefault();
    runAction(action);
    return;
  }
  if (event.key === 'Escape' && !anyDialog && session) {
    if (ui.draft) { event.preventDefault(); leaveDraft().then((ok) => { if (ok) cancelDraft(); }); }
    else if (ui.view === 'detail' && shellEl.dataset.view === 'detail' && matchMedia('(max-width: 640px)').matches) { ui.view = 'list'; shellEl.dataset.view = 'list'; }
  }
});

// ---------- Pier: меню, «Настройки…», сон и блокировка экрана ----------
function updateMenu() {
  if (!epwa?.setMenu) return;
  try {
    const open = !!session;
    const item = (id, title, key, extra = {}) => ({ id, title, ...(key ? { key } : {}), ...(open || id === 'help' ? {} : { enabled: false }), ...extra });
    Promise.resolve(epwa.setMenu([{
      title: T('Vault', 'Хранилище'),
      items: [
        item('new', T('New Item', 'Новая запись'), 'n'),
        item('find', T('Find', 'Найти'), 'f'),
        item('edit', T('Edit Item', 'Изменить запись'), 'e'),
        { separator: true },
        item('copyUsername', T('Copy Username', 'Скопировать логин'), 'c', { modifiers: ['cmd', 'shift'] }),
        item('copyCode', T('Copy One-Time Code', 'Скопировать одноразовый код'), 'c', { modifiers: ['cmd', 'alt'] }),
        { separator: true },
        item('generator', T('Password Generator', 'Генератор паролей'), 'g'),
        item('importCSV', T('Import CSV…', 'Импорт CSV…')),
        item('exportBackup', T('Export Encrypted Backup', 'Сохранить зашифрованную копию')),
        { separator: true },
        item('lock', T('Lock', 'Запереть'), 'l'),
        { separator: true },
        item('help', T('How Your Data Is Protected', 'Как защищены данные'), '/'),
      ],
    }])).catch(() => {});
  } catch { /* меню — удобство */ }
}

async function setupPier() {
  if (!epwa) return;
  try {
    epwa.on?.('menu', ({ id }) => runAction(id));
    epwa.on?.('settings', () => runAction('settings'));
    Promise.resolve(epwa.setSettingsHandling?.(true)).catch(() => {});
    for (const event of ['screen-lock', 'system-sleep', 'screens-sleep']) epwa.on?.(event, () => lock());
    Promise.resolve(epwa.power?.watchSystem?.()).catch(() => {});
  } catch { /* старый Pier без части моста */ }
}

async function detectCaps() {
  if (!epwa) return;
  const quiet = (p) => Promise.resolve(p).catch(() => null);
  const [auth, info, keys] = await Promise.all([
    quiet(epwa.auth?.available?.()),
    quiet(epwa.getInfo?.()),
    epwa.keys?.list ? epwa.keys.list().then(() => true, () => false) : false,
  ]);
  caps.auth = auth;
  caps.keys = !!keys;
  caps.clipboardRead = !!(info?.permissions || []).includes?.('clipboard-read');
}

// ---------- Офлайн: сервис-воркер и кэш своих файлов ----------
async function setupOffline() {
  if (DEMO || !('serviceWorker' in navigator) || !window.caches) return;
  if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
  try {
    await navigator.serviceWorker.register('sw.js', { scope: './' });
    // Кэшируются только файлы приложения — хранилище в кэш не попадает никогда.
    const cache = await caches.open('passwords-v1');
    const urls = new Set([new URL('./', location.href).href]);
    for (const entry of performance.getEntriesByType('resource')) {
      const url = new URL(entry.name);
      if (url.origin === location.origin && /\.(js|css|png|webmanifest)$/.test(url.pathname)) urls.add(url.href);
    }
    for (const name of ['manifest.webmanifest', 'icon-192.png']) urls.add(new URL(name, location.href).href);
    await Promise.all([...urls].map((url) => cache.add(new Request(url, { cache: 'reload' })).catch(() => {})));
    for (const request of await cache.keys()) {
      if (/[?&]v=/.test(request.url) && !urls.has(request.url)) await cache.delete(request);
    }
  } catch { /* офлайн-режим — приятное дополнение */ }
}

// ---------- Демо (скриншоты: ?demo, ?demo=locked, ?view=generator) ----------
// Только выдуманные записи и только в памяти: ни одного настоящего секрета.
let demoVK = null;
function demoEntries() {
  const r = (en, ru) => T(en, ru);
  const days = (n) => new Date(Date.now() - n * 86400_000).toISOString();
  return [
    { title: 'GitHub', username: 'alex.morgan', password: 'v7#Qm2-Rtx9!pLw4zKe8', urls: ['https://github.com/login'], totp: 'otpauth://totp/GitHub:alex.morgan?secret=JBSWY3DPEHPK3PXP&issuer=GitHub', tags: [r('work', 'работа'), 'dev'], folder: r('Work', 'Работа'), favorite: true, notes: r('Recovery codes are in the safe.', 'Коды восстановления — в сейфе.'), created: days(120), updated: days(3), fields: [{ name: r('SSH key name', 'Имя SSH-ключа'), value: 'laptop-2026', hidden: false }] },
    { title: r('Bank', 'Банк'), username: 'alex.morgan@example.com', password: 'harbor-Velvet-quartz-orbit7-maple', urls: ['https://bank.example.com'], totp: 'otpauth://totp/Bank?secret=KRUGKIDROVUWG2ZAMJZG653OEBTG66BAN5WGI3TPN5ZGK3TF&issuer=Bank', folder: r('Finance', 'Финансы'), favorite: true, created: days(400), updated: days(30) },
    { title: 'Figma', username: 'alex@studio.example', password: 'Rocamu-Lintes-Dovar42', urls: ['https://figma.com'], folder: r('Work', 'Работа'), tags: [r('design', 'дизайн')], created: days(60), updated: days(60) },
    { title: r('Home Wi-Fi', 'Домашний Wi-Fi'), username: '', password: 'Kestrel-ribbon-Lantern-4', notes: r('Network: Morgan-5G\nRouter admin: 192.168.1.1', 'Сеть: Morgan-5G\nРоутер: 192.168.1.1'), folder: r('Home', 'Дом'), created: days(700), updated: days(200) },
    { title: 'Mail', username: 'alex.morgan@example.com', password: 'Summer2024!', urls: ['https://mail.example.com'], created: days(900), updated: days(500), tags: [r('personal', 'личное')] },
    { title: r('Forum', 'Форум'), username: 'amorgan', password: 'Summer2024!', urls: ['https://forum.example.org'], created: days(800), updated: days(800) },
    { title: 'Notion', username: 'alex@studio.example', password: 'p9$FkL2#wQ7xNz', urls: ['https://notion.so'], folder: r('Work', 'Работа'), created: days(90), updated: days(12) },
    { title: r('Streaming', 'Кино онлайн'), username: 'alex.morgan', password: 'qwerty123', urls: ['https://tv.example.net'], tags: [r('personal', 'личное')], created: days(300), updated: days(300) },
    { title: 'AWS', username: 'alex-admin', password: 'T4&jW!9mZr#2vYq8Lc$e', urls: ['https://console.aws.example'], totp: 'otpauth://totp/AWS?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=AWS', folder: r('Work', 'Работа'), created: days(200), updated: days(7) },
    { title: r('Gym', 'Фитнес-клуб'), username: '0042-7781', password: 'Bodo-Tisam-Rulek17', urls: ['https://club.example'], created: days(50), updated: days(50) },
  ].map(normalizeEntry);
}
function demoSelected() {
  const want = params.get('select') || 'GitHub';
  return (entries().find((e) => e.title === want) || entries()[0])?.id || null;
}
async function startDemo() {
  const { vk, file: fresh } = await createVault('demo-only-not-a-secret', normalizeContent({ entries: demoEntries() }), { iterations: 100_000 });
  file = fresh;
  // Демо «как в Pier»: на экране блокировки — кнопка быстрого входа.
  file.slots.push({ type: 'device', key: 'demo', epk: '', salt: '', iv: '', data: '' });
  await store.save(JSON.stringify(file));
  if (params.get('demo') === 'locked') { demoVK = vk; showGate('locked'); return; }
  await openSession(vk);
}

// ---------- Запуск ----------
async function start() {
  root.lang = lang;
  document.title = T('Passwords', 'Пароли');
  await detectCaps();
  setupPier();
  if (DEMO) { await startDemo(); return; }
  let text = null;
  try { text = await store.load(); } catch (error) {
    toast(T(`Couldn’t read the vault: ${errorText(error)}`, `Не удалось прочитать хранилище: ${errorText(error)}`), 'error');
  }
  if (!text) { showGate('setup'); return; }
  try {
    file = parseVaultFile(text);
  } catch {
    // Повреждённый файл не стираем: последняя рабочая версия лежит рядом.
    const prev = await store.loadPrevious().catch(() => null);
    try { file = parseVaultFile(prev); toast(T('The vault file was damaged; opened the previous version.', 'Файл хранилища повреждён — открыта предыдущая версия.'), 'error'); } catch {
      gateEl.hidden = false; $('loading').hidden = true;
      gateEl.replaceChildren(el('div', { class: 'gate__card' }, [gateHead(T('Passwords', 'Пароли'), T('The vault file can’t be read.', 'Файл хранилища не читается.')),
        el('p', { class: 'gate__sub', text: T('It was left untouched. Restore from a backup, or erase it and start over.', 'Он оставлен как есть. Восстановите копию или сотрите его и начните заново.') }),
        el('div', { class: 'gate__alt' }, [el('button', { class: 'linkBtn', type: 'button', text: T('Restore from a backup…', 'Восстановить из копии…'), onclick: () => pickFile('backup') })])]));
      return;
    }
  }
  showGate('locked', { autoPrompt: true });
}

start();
setupOffline();
