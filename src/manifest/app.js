// Manifest Editor — правка web app manifest для Pier: форма слева, живой JSON и
// проверки справа. Документ — один объект `state.doc`; форма меняет в нём только
// свои ключи, так что неизвестное (related_applications, свои ключи сайта)
// переживает открытие и сохранение без потерь.
//
// Источники: шаблон, файл (в Pier — epwa.dialog.open + epwa.fs.read, в браузере —
// <input type=file> и перетаскивание), адрес (в Pier — epwa.net.fetch, без CORS и
// мимо CSP страницы: запрос делает хост; в браузере CSP магазина пускает только
// свой origin), вставка текста.
import { lint, identityOf, bundleIdOf, parseHexColor, checkLanguageTag } from './lint.js';
import { parseJSON, highlight } from './json.js';
import {
  PERMISSIONS, CATEGORIES, COMMON_LANGUAGES, DISPLAY_MODES, DISPLAY_OVERRIDES, ORIENTATIONS, ICON_TYPES, PURPOSES,
} from './data.js';
import { launchApp, canInstallApp, takeHandoff } from '../pier-launch.js';

const epwa = window.epwa;
const inPier = !!epwa;
const EDITOR_MANIFEST = new URL('manifest.webmanifest', location.href).href;

// ---------- Язык интерфейса: en/ru, по системе, с переключателем ----------
const store = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* приватное окно */ } },
};
let lang = store.get('manifestEditorLang') || ((navigator.language || '').toLowerCase().startsWith('ru') ? 'ru' : 'en');
const T = (en, ru) => (lang === 'ru' ? ru : en);
const plural = (n, en, ru) => {
  if (lang !== 'ru') return `${n} ${n === 1 ? en[0] : en[1]}`;
  const d = n % 10, h = n % 100;
  return `${n} ${ru[d === 1 && h !== 11 ? 0 : d >= 2 && d <= 4 && (h < 12 || h > 14) ? 1 : 2]}`;
};
function languageName(tag) {
  try {
    const name = new Intl.DisplayNames([lang], { type: 'language', fallback: 'none' }).of(tag);
    return name && name !== tag ? name[0].toLocaleUpperCase(lang) + name.slice(1) : '';
  } catch { return ''; }
}

// ---------- Шаблон нового манифеста ----------
const TEMPLATE = () => ({
  id: '/',
  name: 'My App',
  short_name: 'My App',
  description: 'What the app does, in one line.',
  lang: 'en',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  background_color: '#ffffff',
  theme_color: '#ffffff',
  categories: ['productivity'],
  icons: [
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/icon-1024.png', sizes: '1024x1024', type: 'image/png', purpose: 'any' },
  ],
  translations: { ru: { name: 'Моё приложение', description: 'Что делает приложение — одной строкой.' } },
  epwa: { permissions: [] },
});

// Ключи, у которых есть место в форме; остальное перечисляется в «Прочих ключах».
const FORM_KEYS = new Set(['id', 'name', 'short_name', 'description', 'lang', 'dir', 'start_url', 'scope', 'display',
  'display_override', 'orientation', 'theme_color', 'background_color', 'categories', 'icons', 'screenshots',
  'shortcuts', 'file_handlers', 'protocol_handlers', 'translations', 'epwa', 'version']);

// Ключи epwa, у которых есть место в форме (разрешения, Bonjour, выпуски).
const EPWA_FORM_KEYS = new Set(['permissions', 'bonjour', 'release', 'min_version', 'release_notes', 'update', 'publisher_key']);

// ---------- Состояние ----------
const state = {
  doc: null,            // разобранный манифест (последний верный)
  text: '',             // текст в JSON-поле
  jsonError: null,      // ошибка разбора текста или null
  address: '',          // адрес манифеста: база относительных ссылок и origin для проверок
  source: { kind: 'new', name: '' },
  view: 'form',         // узкое окно: form | json | checks
  findings: [],
  netReady: false,      // в Pier сеть уже разрешена — можно тянуть превью иконок
};

// ---------- DOM-мелочи (как в app.js магазина) ----------
function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'value') node.value = value;
    else if (key === 'checked' || key === 'disabled' || key === 'readOnly') node[key] = !!value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (value !== false && value != null) node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}
const svg = (paths, box = 20) => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  node.setAttribute('viewBox', `0 0 ${box} ${box}`);
  node.setAttribute('aria-hidden', 'true');
  node.innerHTML = paths;
  return node;
};
const stroke = 'fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"';
const ICONS = {
  new: `<path d="M5 2.5h6.5L15.5 6.5V17a.5.5 0 0 1-.5.5H5a.5.5 0 0 1-.5-.5V3a.5.5 0 0 1 .5-.5Z" ${stroke}/><path d="M11 2.5V7h4.5M10 10v5M7.5 12.5h5" ${stroke}/>`,
  open: `<path d="M2.5 5.5V15a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1V7.5a1 1 0 0 0-1-1H9.5L8 4.5H3.5a1 1 0 0 0-1 1Z" ${stroke}/>`,
  url: `<path d="M8.5 11.5a3 3 0 0 0 4.2 0l2.8-2.8a3 3 0 0 0-4.2-4.2l-1 1M11.5 8.5a3 3 0 0 0-4.2 0l-2.8 2.8a3 3 0 0 0 4.2 4.2l1-1" ${stroke}/>`,
  paste: `<rect x="4.5" y="4" width="11" height="13.5" rx="1.5" ${stroke}/><path d="M7.5 4V3a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1M7.5 9h5M7.5 12h5M7.5 15h3" ${stroke}/>`,
  identity: `<circle cx="10" cy="10" r="7.5" ${stroke}/><path d="M10 6.5v.2M10 9v4.5" ${stroke}/>`,
  display: `<rect x="2.5" y="4" width="15" height="11" rx="1.5" ${stroke}/><path d="M2.5 7h15" ${stroke}/>`,
  categories: `<path d="M3.5 3.5h5v5h-5zM11.5 3.5h5v5h-5zM3.5 11.5h5v5h-5zM11.5 11.5h5v5h-5z" ${stroke}/>`,
  icons: `<rect x="3" y="3" width="14" height="14" rx="4" ${stroke}/><circle cx="10" cy="10" r="3" ${stroke}/>`,
  screenshots: `<rect x="2.5" y="4.5" width="15" height="11" rx="1.5" ${stroke}/><circle cx="7" cy="8.5" r="1.3" fill="currentColor"/><path d="m3.5 14 4-3.5 3 2.5 2-1.5 3.5 2.5" ${stroke}/>`,
  shortcuts: `<path d="M11 2.5 4.5 11H10l-1 6.5L15.5 9H10l1-6.5Z" ${stroke}/>`,
  handlers: `<path d="M5 2.5h6.5L15.5 6.5V17a.5.5 0 0 1-.5.5H5a.5.5 0 0 1-.5-.5V3a.5.5 0 0 1 .5-.5Z" ${stroke}/><path d="m8 11 2 2 2-2M10 8v5" ${stroke}/>`,
  translations: `<path d="M3 4.5h7M6.5 3v1.5c0 3-1.5 5.5-3.5 6.5M5 7.5c.8 1.6 2.2 2.8 4 3.5M10 17l3.25-7.5L16.5 17M11.2 14.5h4.1" ${stroke}/>`,
  permissions: `<path d="M10 2.5 4 5v4.5c0 3.6 2.5 6.6 6 8 3.5-1.4 6-4.4 6-8V5l-6-2.5Z" ${stroke}/><path d="m7.5 10 1.8 1.8 3.4-3.6" ${stroke}/>`,
  releases: `<path d="M10 2.5v9M6.5 8 10 11.5 13.5 8" ${stroke}/><path d="M3.5 12.5v3a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1v-3" ${stroke}/>`,
  other: `<circle cx="5" cy="10" r="1.3" fill="currentColor"/><circle cx="10" cy="10" r="1.3" fill="currentColor"/><circle cx="15" cy="10" r="1.3" fill="currentColor"/>`,
  up: `<path d="m6 12 4-4 4 4" ${stroke}/>`,
  down: `<path d="m6 8 4 4 4-4" ${stroke}/>`,
  remove: `<path d="m6 6 8 8M14 6l-8 8" ${stroke}/>`,
  plus: `<path d="M10 5v10M5 10h10" ${stroke}/>`,
};

// ---------- Путь в документе ----------
const getAt = (path, root = state.doc) => path.reduce((node, key) => (node == null ? undefined : node[key]), root);
/** Пустое значение (undefined или '') ключ удаляет: форма не пишет пустых полей. */
function setAt(path, value) {
  let node = state.doc;
  for (let k = 0; k < path.length - 1; k++) {
    const key = path[k];
    if (node[key] === null || typeof node[key] !== 'object') {
      if (value === undefined || value === '') return;
      node[key] = typeof path[k + 1] === 'number' ? [] : {};
    }
    // Новые элементы массива — пустыми объектами: дырка в массиве ушла бы в JSON как null.
    if (Array.isArray(node[key]) && typeof path[k + 1] === 'number') {
      while (node[key].length <= path[k + 1]) node[key].push({});
    }
    node = node[key];
  }
  const last = path[path.length - 1];
  if (value === undefined || value === '') {
    if (Array.isArray(node)) node[last] = {}; else delete node[last];
  } else node[last] = value;
}

// ---------- Изменения ----------
function serialize() { return JSON.stringify(state.doc, null, 2) + '\n'; }
let draftTimer = 0;
function saveDraft() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => store.set('manifestEditorDraft', JSON.stringify({
    text: state.text, address: state.address, source: state.source,
  })), 400);
}
/** Форма поменяла документ: JSON — заново из документа. */
function changedFromForm({ rerender = false } = {}) {
  state.text = serialize();
  state.jsonError = null;
  renderJSON();
  if (rerender) renderForm();
  afterChange();
}
function afterChange() {
  renderTitle();
  renderChecks();
  saveDraft();
}

// ---------- Загрузка ----------
/** Текст манифеста в редактор; формат исходника сохраняется до первой правки формой. */
function loadText(text, source, address = state.address) {
  state.source = source;
  state.address = address;
  state.text = text.replace(/^﻿/, '');
  const parsed = parseJSON(state.text);
  if (parsed.ok && parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) {
    state.doc = parsed.value;
    state.jsonError = null;
  } else {
    state.doc = state.doc || {};
    state.jsonError = parsed.ok ? { code: 'notObject', line: 1, col: 1, pos: 0 } : parsed;
  }
  renderAll();
  saveDraft();
}

function loadTemplate() {
  state.doc = TEMPLATE();
  loadText(JSON.stringify(state.doc, null, 2) + '\n', { kind: 'new', name: '' }, '');
  notify(T('New manifest from the template.', 'Новый манифест из шаблона.'));
}

async function readFileObject(file) {
  if (!file) return;
  try {
    loadText(await file.text(), { kind: 'file', name: file.name }, state.source.kind === 'file' ? '' : state.address);
    notify(T(`Opened ${file.name}.`, `Открыт ${file.name}.`));
  } catch (error) {
    notify(T(`Couldn’t read the file: ${error.message}`, `Не удалось прочитать файл: ${error.message}`), 'error');
  }
}

async function openFile() {
  if (!inPier) { fileInput.click(); return; }
  try {
    const items = await epwa.dialog.open({ title: T('Open a manifest', 'Открыть манифест') });
    if (!items || !items.length) return;
    const bytes = await epwa.fs.read(items[0]);
    const text = typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes);
    loadText(text, { kind: 'file', name: items[0].name || 'manifest.webmanifest' }, '');
    notify(T(`Opened ${items[0].name}. Set its web address above to check origins.`, `Открыт ${items[0].name}. Укажите выше его адрес в сети, чтобы проверить origin.`));
  } catch (error) {
    notify(bridgeError(error), 'error');
  }
}

function bridgeError(error) {
  if (error && error.code === 'E_DENIED') return T('Pier didn’t allow this. The manifest of the editor asks for “files” and “network”.', 'Pier не разрешил это. Манифест редактора просит «files» и «network».');
  return (error && error.message) || String(error);
}

/** Загрузка по адресу: в Pier — нативный fetch; в браузере — только свой origin. */
async function loadAddress(raw) {
  let url;
  try { url = new URL(raw.trim(), location.href); } catch {
    notify(T('That is not a web address.', 'Это не адрес.'), 'error'); return;
  }
  if (!/^https?:$/.test(url.protocol)) { notify(T('Only http(s) addresses can be loaded.', 'Загрузить можно только http(s)-адрес.'), 'error'); return; }
  notify(T('Loading…', 'Загрузка…'));
  try {
    let text, finalURL = url.href;
    if (inPier) {
      const response = await epwa.net.fetch(url.href, { headers: { accept: 'application/manifest+json, application/json' }, timeout: 20 });
      state.netReady = true;
      if (!response.ok) throw new Error(T(`The site answered ${response.status}.`, `Сайт ответил ${response.status}.`));
      text = response.text();
      finalURL = response.url || url.href;
    } else if (url.origin === location.origin) {
      const response = await fetch(url.href, { headers: { accept: 'application/manifest+json, application/json' }, cache: 'no-cache' });
      if (!response.ok) throw new Error(T(`The site answered ${response.status}.`, `Сайт ответил ${response.status}.`));
      text = await response.text();
      finalURL = response.url || url.href;
    } else {
      state.address = url.href;
      renderSourceBar();
      showForeignNotice(url.href);
      return;
    }
    loadText(text, { kind: 'url', name: finalURL }, finalURL);
    notify(T(`Loaded ${finalURL}.`, `Загружен ${finalURL}.`));
  } catch (error) {
    notify(T(`Couldn’t load: ${bridgeError(error)}`, `Не удалось загрузить: ${bridgeError(error)}`), 'error');
  }
}

// ---------- Сохранение ----------
const fileName = () => {
  const name = state.source.kind === 'file' ? state.source.name : state.source.kind === 'url' ? new URL(state.source.name).pathname.split('/').pop() : '';
  return name || 'manifest.webmanifest';
};
async function save() {
  if (state.jsonError) { notify(T('Fix the JSON error first.', 'Сначала исправьте ошибку в JSON.'), 'error'); return; }
  if (inPier) {
    try {
      const handle = await epwa.dialog.save({ title: T('Save the manifest', 'Сохранить манифест'), suggestedName: fileName() });
      if (!handle) return;
      await epwa.fs.write(handle, state.text);
      state.source = { kind: 'file', name: handle.name || fileName() };
      renderSourceBar();
      notify(T(`Saved ${handle.name || ''}.`, `Сохранено: ${handle.name || ''}.`));
    } catch (error) { notify(bridgeError(error), 'error'); }
    return;
  }
  const link = el('a', { href: URL.createObjectURL(new Blob([state.text], { type: 'application/manifest+json' })), download: fileName() });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 5000);
  notify(T(`Downloaded ${fileName()}.`, `Скачан ${fileName()}.`));
}
async function copy() {
  try {
    if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(state.text);
    else if (inPier) await epwa.clipboard.write([{ type: 'text/plain', data: state.text }]);
    else throw new Error('clipboard');
    notify(T('JSON copied.', 'JSON скопирован.'));
  } catch {
    jsonArea.select();
    notify(T('Couldn’t copy — the JSON is selected, press ⌘C.', 'Не удалось скопировать — JSON выделен, нажмите ⌘C.'), 'error');
  }
}

// ---------- Каркас ----------
const sidebar = document.getElementById('sidebar');
const content = document.getElementById('content');
const fileInput = el('input', { type: 'file', accept: '.json,.webmanifest,application/manifest+json,application/json', hidden: true,
  onchange: () => { readFileObject(fileInput.files[0]); fileInput.value = ''; } });
document.body.append(fileInput);

const SECTIONS = () => [
  ['identity', T('Identity', 'Основное')],
  ['display', T('Window & colors', 'Окно и цвета')],
  ['categories', T('Categories', 'Категории')],
  ['icons', T('Icons', 'Иконки')],
  ['screenshots', T('Screenshots', 'Скриншоты')],
  ['shortcuts', T('Shortcuts', 'Быстрые действия')],
  ['handlers', T('Files & links', 'Файлы и ссылки')],
  ['translations', T('Translations', 'Переводы')],
  ['permissions', T('Pier permissions', 'Разрешения Pier')],
  ['releases', T('Releases', 'Выпуски')],
  ['other', T('Other keys', 'Прочие ключи')],
];

function renderSidebar() {
  const action = (key, label, onclick) => el('button', { class: 'navItem', type: 'button', onclick }, [svg(ICONS[key]), el('span', { text: label })]);
  const nav = el('nav', { class: 'sidebar__nav' }, [
    el('p', { class: 'navGroup', text: T('Manifest', 'Манифест') }),
    action('new', T('New', 'Новый'), () => loadTemplate()),
    action('open', T('Open file…', 'Открыть файл…'), () => openFile()),
    action('url', T('Load from address', 'Загрузить по адресу'), () => { addressInput.focus(); addressInput.select(); }),
    action('paste', T('Paste JSON…', 'Вставить JSON…'), () => openPaste()),
    el('p', { class: 'navGroup', text: T('Sections', 'Разделы') }),
    ...SECTIONS().map(([id, label]) => el('a', { class: 'navItem navItem--section', href: `#${id}`, onclick: (event) => { event.preventDefault(); goSection(id); } },
      [svg(ICONS[id]), el('span', { text: label })])),
  ]);
  const summary = el('button', { class: 'checkSummary', type: 'button', id: 'checkSummary', onclick: () => { setView('checks'); document.getElementById('checks')?.scrollIntoView({ block: 'start' }); } });
  sidebar.replaceChildren(
    el('div', { class: 'brand' }, [el('img', { src: 'icon-512.png', alt: '', width: 28, height: 28 }), el('b', { text: 'Manifest Editor' })]),
    nav,
    el('div', { class: 'sidebar__foot' }, [summary]),
  );
}

function goSection(id) {
  setView('form');
  const node = document.getElementById(id);
  if (node) node.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

let addressInput, jsonArea, jsonPre, jsonStatus, formNode, checksNode, titleNode, noticeNode, openInPierButton, sourceLabel, foreignNode;

function renderAll() {
  document.documentElement.lang = lang;
  document.title = T('Manifest Editor — web app manifests for Pier', 'Manifest Editor — манифесты приложений для Pier');
  renderSidebar();

  titleNode = el('span', { class: 'topbar__title is-shown' });
  const langSwitch = el('div', { class: 'seg', role: 'group', 'aria-label': T('Interface language', 'Язык интерфейса') },
    ['en', 'ru'].map((code) => el('button', { type: 'button', 'aria-pressed': String(lang === code), text: code.toUpperCase(),
      onclick: () => { if (lang !== code) { lang = code; store.set('manifestEditorLang', code); renderAll(); } } })));
  openInPierButton = el('button', { class: 'pill', type: 'button', text: T('Open in Pier', 'Открыть в Pier'), title: T('Install or open the app from this address in Pier', 'Поставить или открыть приложение с этого адреса в Pier'),
    onclick: () => launchApp({ manifest: state.address, onMissing: () => { if (!inPier) notify(T('Pier didn’t answer. Is it installed?', 'Pier не ответил. Он установлен?'), 'error'); } }) });
  const topbar = el('div', { class: 'topbar' }, [
    titleNode,
    langSwitch,
    el('div', { class: 'topbar__actions' }, [
      openInPierButton,
      el('button', { class: 'pill', type: 'button', text: T('Copy', 'Копировать'), onclick: copy }),
      el('button', { class: 'pill pill--big', type: 'button', text: inPier ? T('Save…', 'Сохранить…') : T('Download', 'Скачать'), onclick: save }),
    ]),
  ]);

  addressInput = el('input', { type: 'url', id: 'address', 'data-field': 'address', value: state.address, spellcheck: 'false', autocomplete: 'off',
    placeholder: 'https://example.com/manifest.webmanifest',
    oninput: () => { state.address = addressInput.value.trim(); renderOpenInPier(); renderIconPreviews(); renderChecks(); saveDraft(); },
    onkeydown: (event) => { if (event.key === 'Enter') { event.preventDefault(); loadAddress(addressInput.value); } } });
  sourceLabel = el('span', { class: 'source__label' });
  noticeNode = el('p', { class: 'notice', role: 'status', hidden: true });
  foreignNode = el('div', { class: 'foreign', hidden: true });
  const sourceBar = el('div', { class: 'source' }, [
    el('label', { class: 'source__field', for: 'address' }, [
      el('span', { class: 'source__caption', text: T('Manifest address', 'Адрес манифеста') }),
      el('span', { class: 'source__row' }, [
        addressInput,
        el('button', { class: 'pill', type: 'button', text: T('Load', 'Загрузить'), onclick: () => loadAddress(addressInput.value) }),
      ]),
      el('span', { class: 'source__hint', text: T('Where the manifest lives (or will): relative URLs resolve against it, and Pier’s origin rules use it.', 'Где манифест лежит (или будет лежать): от него считаются относительные адреса и правила origin у Pier.') }),
    ]),
    sourceLabel,
    noticeNode,
    foreignNode,
  ]);

  const tabs = el('div', { class: 'tabs seg', role: 'tablist' }, [
    ['form', T('Form', 'Форма')], ['json', 'JSON'], ['checks', T('Checks', 'Проверки')],
  ].map(([id, label]) => el('button', { type: 'button', role: 'tab', 'data-view': id, text: label, onclick: () => setView(id) })));

  formNode = el('form', { class: 'form', id: 'form', novalidate: true, onsubmit: (event) => event.preventDefault() });
  jsonArea = el('textarea', { class: 'jsonbox__input', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', wrap: 'off',
    'aria-label': T('Manifest JSON', 'JSON манифеста'), oninput: onJSONInput, onscroll: syncScroll, onkeydown: onJSONKey });
  jsonPre = el('pre', { class: 'jsonbox__view', 'aria-hidden': 'true' });
  jsonStatus = el('p', { class: 'jsonbox__status' });
  checksNode = el('section', { class: 'checks', id: 'checks' });
  const side = el('aside', { class: 'side' }, [
    checksNode,
    el('section', { class: 'json', id: 'json' }, [
      el('div', { class: 'panelHead' }, [el('h2', { text: 'JSON' }), jsonStatus]),
      el('div', { class: 'jsonbox' }, [jsonPre, jsonArea]),
    ]),
  ]);
  const editor = el('div', { class: 'editor', id: 'editor' }, [formNode, side]);
  content.replaceChildren(topbar, sourceBar, tabs, editor);
  content.onscroll = () => topbar.classList.toggle('scrolled', content.scrollTop > 4);

  renderSourceBar();
  renderForm();
  renderJSON();
  renderTitle();
  renderChecks();
  setView(state.view);
}

function setView(view) {
  state.view = view;
  document.getElementById('editor')?.setAttribute('data-view', view);
  for (const tab of document.querySelectorAll('.tabs [data-view]')) tab.setAttribute('aria-selected', String(tab.dataset.view === view));
}

function renderTitle() {
  const name = state.doc && (state.doc.name || state.doc.short_name);
  titleNode.textContent = typeof name === 'string' && name.trim() ? name : T('Untitled manifest', 'Манифест без имени');
}

function renderSourceBar() {
  if (addressInput && addressInput.value !== state.address) addressInput.value = state.address;
  const { kind, name } = state.source;
  sourceLabel.textContent = {
    new: T('Source: template', 'Источник: шаблон'),
    file: T(`Source: file ${name}`, `Источник: файл ${name}`),
    url: T(`Source: ${name}`, `Источник: ${name}`),
    paste: T('Source: pasted JSON', 'Источник: вставленный JSON'),
  }[kind] || '';
  renderOpenInPier();
}
function renderOpenInPier() {
  // Pier ставит приложение по живому манифесту с адреса — кнопка имеет смысл, когда манифест оттуда и загружен.
  openInPierButton.hidden = !(state.source.kind === 'url' && state.address === state.source.name && /^https?:\/\//.test(state.address) && (inPier || canInstallApp()));
}

let noticeTimer = 0;
function notify(text, kind = 'ok') {
  if (!noticeNode) return;
  noticeNode.textContent = text;
  noticeNode.dataset.kind = kind;
  noticeNode.hidden = false;
  if (kind === 'ok') foreignNode.hidden = true;
  clearTimeout(noticeTimer);
  if (kind === 'ok') noticeTimer = setTimeout(() => { noticeNode.hidden = true; }, 5000);
}

/** Чужой адрес из браузера: CSP страницы (connect-src 'self') и CORS чужого сайта не пустят. */
function showForeignNotice(url) {
  noticeNode.hidden = true;
  foreignNode.hidden = false;
  foreignNode.replaceChildren(
    el('b', { text: T('A browser can’t read another site’s manifest from here', 'Браузер не прочитает отсюда манифест чужого сайта') }),
    el('p', { text: T(
      `${new URL(url).host} is another origin: this page’s security policy and the site’s CORS rules block the request. In Pier the editor reads any address. Or open the manifest in a tab, copy it and paste it here.`,
      `${new URL(url).host} — другой origin: политика безопасности этой страницы и CORS сайта не пропустят запрос. В Pier редактор читает любой адрес. Или откройте манифест во вкладке, скопируйте и вставьте сюда.`) }),
    el('div', { class: 'foreign__row' }, [
      canInstallApp() ? el('button', { class: 'pill pill--big', type: 'button', text: T('Open in Pier', 'Открыть в Pier'),
        onclick: () => launchApp({ manifest: EDITOR_MANIFEST, handoff: { address: url },
          onMissing: () => notify(T('Pier didn’t answer. Install Pier, then try again.', 'Pier не ответил. Установите Pier и попробуйте снова.'), 'error') }) }) : null,
      el('a', { class: 'pill', href: url, target: '_blank', rel: 'noopener', text: T('Open the manifest', 'Открыть манифест') }),
      el('button', { class: 'pill', type: 'button', text: T('Paste JSON…', 'Вставить JSON…'), onclick: () => openPaste() }),
    ]),
  );
}

// ---------- JSON ----------
let jsonTimer = 0;
function renderJSON() {
  if (jsonArea.value !== state.text) jsonArea.value = state.text;
  paintJSON();
}
function paintJSON() {
  const error = state.jsonError;
  jsonPre.innerHTML = highlight(jsonArea.value, error ? error.pos : -1);
  syncScroll();
  jsonStatus.dataset.kind = error ? 'error' : 'ok';
  jsonStatus.textContent = error ? `${T('Line', 'Строка')} ${error.line}:${error.col} — ${jsonErrorText(error)}` : T('Valid JSON', 'JSON в порядке');
  formNode.inert = !!error;
  formNode.classList.toggle('is-stale', !!error);
  document.getElementById('formStale')?.remove();
  if (error) {
    formNode.prepend(el('p', { class: 'stale', id: 'formStale', text: T(
      'The JSON has an error, so the form shows the last valid version and waits. Fix the JSON — the form comes back.',
      'В JSON ошибка, поэтому форма показывает последнюю верную версию и ждёт. Исправьте JSON — форма вернётся.') }));
  }
}
function jsonErrorText(error) {
  const d = error.detail ? T(` “${error.detail}”`, ` «${error.detail}»`) : '';
  return {
    empty: T('the text is empty', 'текст пустой'),
    unexpectedEnd: T('the text ends too early — a bracket or quote isn’t closed', 'текст обрывается — не закрыта скобка или кавычка'),
    unexpectedChar: T(`unexpected${d}; a value goes here: "text", number, true/false/null, {…} or […]`, `неожиданный символ${d}; здесь нужно значение: "строка", число, true/false/null, {…} или […]`),
    expectedKey: T(`expected a key in double quotes, found${d}`, `нужен ключ в двойных кавычках, а здесь${d}`),
    expectedColon: T(`expected “:” after the key, found${d}`, `после ключа нужно «:», а здесь${d}`),
    expectedCommaOrBrace: T(`expected “,” or “}”, found${d} — a comma may be missing`, `нужно «,» или «}», а здесь${d} — возможно, пропущена запятая`),
    expectedCommaOrBracket: T(`expected “,” or “]”, found${d} — a comma may be missing`, `нужно «,» или «]», а здесь${d} — возможно, пропущена запятая`),
    trailingComma: T('a comma before a closing bracket — JSON doesn’t allow it', 'запятая перед закрывающей скобкой — в JSON так нельзя'),
    badString: T('a line break inside a string — use \\n', 'перевод строки внутри строки — пишите \\n'),
    badEscape: T(`unknown escape${d}`, `неизвестная escape-последовательность${d}`),
    badNumber: T('not a number JSON accepts', 'число не в формате JSON'),
    trailingContent: T(`extra text after the end${d}`, `лишний текст после конца${d}`),
    notObject: T('a manifest is a JSON object: {…}', 'манифест — это JSON-объект: {…}'),
  }[error.code] || error.code;
}
function onJSONInput() {
  state.text = jsonArea.value;
  paintJSON();
  clearTimeout(jsonTimer);
  jsonTimer = setTimeout(() => {
    const parsed = parseJSON(state.text);
    if (parsed.ok && parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) {
      state.doc = parsed.value;
      state.jsonError = null;
      renderForm();
    } else {
      state.jsonError = parsed.ok ? { code: 'notObject', line: 1, col: 1, pos: 0 } : parsed;
    }
    paintJSON();
    afterChange();
  }, 250);
}
function syncScroll() {
  jsonPre.scrollTop = jsonArea.scrollTop;
  jsonPre.scrollLeft = jsonArea.scrollLeft;
}
/** Tab в JSON-поле — два пробела, а не уход фокуса. */
function onJSONKey(event) {
  if (event.key !== 'Tab' || event.shiftKey || event.metaKey || event.ctrlKey) return;
  event.preventDefault();
  const { selectionStart: s, selectionEnd: e, value } = jsonArea;
  jsonArea.value = value.slice(0, s) + '  ' + value.slice(e);
  jsonArea.selectionStart = jsonArea.selectionEnd = s + 2;
  onJSONInput();
}

// ---------- Форма: поля ----------
const fieldId = (path) => 'f-' + path.join('-').replace(/[^\w-]/g, '_');
function textField(path, label, opts = {}) {
  const value = getAt(path);
  const notText = value !== undefined && typeof value !== 'string';
  const props = {
    id: fieldId(path), 'data-field': path.join('.'), spellcheck: opts.spellcheck ? 'true' : 'false',
    value: notText ? JSON.stringify(value) : (value ?? ''), placeholder: opts.placeholder || '', readOnly: notText,
    list: opts.list || null, type: opts.type || 'text', autocomplete: 'off',
    oninput: (event) => { setAt(path, event.target.value); opts.onchange?.(event.target.value); changedFromForm(); },
  };
  const input = opts.multiline ? el('textarea', { ...props, rows: opts.rows || 2 }) : el('input', props);
  return el('div', { class: `field${opts.wide ? ' field--wide' : ''}` }, [
    el('label', { for: props.id, text: label }),
    input,
    notText ? el('small', { class: 'field__warn', text: T('Not a string — edit it in JSON.', 'Не строка — правьте в JSON.') }) : null,
    opts.hint ? el('small', { text: opts.hint }) : null,
  ]);
}
function selectField(path, label, options, opts = {}) {
  const value = getAt(path);
  const list = [...options];
  if (typeof value === 'string' && !list.includes(value)) list.push(value);
  const select = el('select', { id: fieldId(path), 'data-field': path.join('.'),
    onchange: (event) => { setAt(path, event.target.value || undefined); changedFromForm(); } }, [
    el('option', { value: '', text: opts.none || T('— not set —', '— не задано —') }),
    ...list.map((option) => el('option', { value: option, text: opts.labels?.[option] ?? option })),
  ]);
  select.value = typeof value === 'string' ? value : '';
  return el('div', { class: 'field' }, [el('label', { for: select.id, text: label }), select, opts.hint ? el('small', { text: opts.hint }) : null]);
}
/** Цвет: палитра (#rrggbb) рядом с текстом — в тексте можно и #rgb, и что угодно (линтер скажет). */
function colorField(path, label) {
  const value = typeof getAt(path) === 'string' ? getAt(path) : '';
  const picker = el('input', { type: 'color', 'aria-label': label, value: parseHexColor(value) || '#ffffff',
    oninput: () => { text.value = picker.value; setAt(path, picker.value); changedFromForm(); } });
  const text = el('input', { id: fieldId(path), 'data-field': path.join('.'), value, placeholder: '#ffffff', spellcheck: 'false',
    oninput: () => { const hex = parseHexColor(text.value); if (hex) picker.value = hex; setAt(path, text.value.trim()); changedFromForm(); } });
  return el('div', { class: 'field' }, [el('label', { for: text.id, text: label }), el('div', { class: 'color' }, [picker, text])]);
}
/** Список строк через запятую (display_override, epwa.bonjour). */
function listField(path, label, opts = {}) {
  const value = getAt(path);
  const notList = value !== undefined && !Array.isArray(value);
  const input = el('input', { id: fieldId(path), 'data-field': path.join('.'), spellcheck: 'false', readOnly: notList, list: opts.list || null,
    value: Array.isArray(value) ? value.join(', ') : value !== undefined ? JSON.stringify(value) : '', placeholder: opts.placeholder || '',
    oninput: () => {
      const items = input.value.split(',').map((s) => s.trim()).filter(Boolean);
      setAt(path, items.length ? items : undefined);
      if (path[0] === 'epwa' && state.doc.epwa && !Object.keys(state.doc.epwa).length) delete state.doc.epwa;
      changedFromForm();
    } });
  return el('div', { class: `field${opts.wide ? ' field--wide' : ''}` }, [el('label', { for: input.id, text: label }), input,
    notList ? el('small', { class: 'field__warn', text: T('Not a list — edit it in JSON.', 'Не список — правьте в JSON.') }) : null,
    opts.hint ? el('small', { text: opts.hint }) : null]);
}
function datalist(id, values) { return el('datalist', { id }, values.map((v) => el('option', { value: v }))); }

function section(id, title, lead, children) {
  return el('section', { class: 'card', id, 'data-field': id === 'permissions' ? 'epwa' : null }, [
    el('header', { class: 'card__head' }, [svg(ICONS[id]), el('h2', { text: title })]),
    lead ? el('p', { class: 'card__lead', text: lead }) : null,
    ...children,
  ]);
}

/** Список объектов (иконки, скриншоты, …): правим известные ключи элемента, остальные его ключи не трогаем. */
function listEditor(key, { item, blank, addLabel, max, note }) {
  const raw = getAt([key]);
  if (raw !== undefined && !Array.isArray(raw)) {
    return [el('p', { class: 'field__warn', 'data-field': key, text: T(`“${key}” is not a list — edit it in JSON.`, `«${key}» — не список, правьте в JSON.`) })];
  }
  const list = raw || [];
  const move = (from, to) => { const [x] = list.splice(from, 1); list.splice(to, 0, x); changedFromForm({ rerender: true }); };
  const rows = list.map((entry, i) => {
    const isObj = entry && typeof entry === 'object' && !Array.isArray(entry);
    return el('div', { class: 'item', 'data-field': `${key}.${i}` }, [
      el('div', { class: 'item__head' }, [
        el('span', { class: 'item__n', text: `#${i + 1}` }),
        max && i >= max ? el('span', { class: 'tag tag--warn', text: T('not shown in the store', 'не видно в магазине') }) : null,
        el('span', { class: 'item__tools' }, [
          el('button', { class: 'icon-btn', type: 'button', title: T('Move up', 'Выше'), disabled: i === 0, onclick: () => move(i, i - 1) }, [svg(ICONS.up)]),
          el('button', { class: 'icon-btn', type: 'button', title: T('Move down', 'Ниже'), disabled: i === list.length - 1, onclick: () => move(i, i + 1) }, [svg(ICONS.down)]),
          el('button', { class: 'icon-btn', type: 'button', title: T('Remove', 'Удалить'), onclick: () => {
            list.splice(i, 1);
            if (!list.length) delete state.doc[key];
            changedFromForm({ rerender: true });
          } }, [svg(ICONS.remove)]),
        ]),
      ]),
      isObj ? el('div', { class: 'item__body' }, item(i, entry)) : el('p', { class: 'field__warn', text: T('Not an object — edit it in JSON.', 'Не объект — правьте в JSON.') }),
    ]);
  });
  return [
    ...(note ? [el('p', { class: 'card__lead', text: note })] : []),
    ...rows,
    el('button', { class: 'add', type: 'button', onclick: () => {
      if (!Array.isArray(state.doc[key])) state.doc[key] = [];
      state.doc[key].push(blank());
      changedFromForm({ rerender: true });
      const last = formNode.querySelector(`[data-field="${key}.${state.doc[key].length - 1}"] input`);
      last?.focus();
    } }, [svg(ICONS.plus), el('span', { text: addLabel })]),
  ];
}

// ---------- Превью картинок ----------
// Под CSP магазина (img-src 'self' data:) браузер покажет только картинки своего
// origin. В Pier чужую картинку можно взять через epwa.net.fetch и показать как
// data:-адрес — после того как сеть уже разрешена (первый запрос спрашивает человека).
const previewCache = new Map();
function previewURL(src) {
  if (typeof src !== 'string' || !src) return null;
  let base = state.address;
  if (!/^https?:/.test(base)) base = null;
  try { return base ? new URL(src, base) : (/^https?:\/\//.test(src) ? new URL(src) : null); } catch { return null; }
}
function preview(src, { wide = false } = {}) {
  const box = el('div', { class: `thumb${wide ? ' thumb--wide' : ''}`, 'data-src': typeof src === 'string' ? src : '' });
  fillPreview(box);
  return box;
}
function fillPreview(box) {
  const url = previewURL(box.dataset.src);
  const placeholder = (text, action) => box.replaceChildren(el('span', { class: 'thumb__note', text }), action || '');
  if (!url) { placeholder(box.dataset.src ? T('set the address', 'нужен адрес') : '—'); return; }
  const show = (src) => {
    const img = el('img', { src, alt: '', loading: 'lazy' });
    img.addEventListener('error', () => placeholder(T('not loaded', 'не загрузилась')));
    box.replaceChildren(img);
  };
  if (url.origin === location.origin) { show(url.href); return; }
  if (!inPier) { placeholder(T('other site', 'чужой сайт'), null); box.title = T('This page’s security policy shows only its own images. In Pier previews load.', 'Политика безопасности страницы показывает только свои картинки. В Pier превью загрузятся.'); return; }
  if (!state.netReady) {
    placeholder('', el('button', { class: 'thumb__load', type: 'button', text: T('Preview', 'Показать'), onclick: () => { state.netReady = true; renderIconPreviews(); } }));
    return;
  }
  let pending = previewCache.get(url.href);
  if (!pending) {
    pending = epwa.net.fetch(url.href, { as: 'bytes', timeout: 20 }).then((r) => {
      if (!r.ok) return null;
      const bytes = r.body instanceof Uint8Array ? r.body : new TextEncoder().encode(String(r.body));
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      const type = (r.headers['content-type'] || 'image/png').split(';')[0];
      return `data:${type};base64,${btoa(binary)}`;
    }).catch(() => null);
    previewCache.set(url.href, pending);
  }
  placeholder('…');
  pending.then((data) => { if (data) show(data); else placeholder(T('not loaded', 'не загрузилась')); });
}
function renderIconPreviews() { for (const box of formNode.querySelectorAll('.thumb')) fillPreview(box); }

// ---------- Форма: разделы ----------
function renderForm() {
  const doc = state.doc || {};
  const scrollTop = content.scrollTop;
  const children = [
    datalist('dl-types', ICON_TYPES),
    datalist('dl-override', DISPLAY_OVERRIDES),
    datalist('dl-langs', COMMON_LANGUAGES),

    section('identity', T('Identity', 'Основное'), null, [el('div', { class: 'grid' }, [
      textField(['name'], 'name', { spellcheck: true, hint: T('Full name: the app in the Dock, the store and the install dialog.', 'Полное имя: в Dock, в магазине и в диалоге установки.') }),
      textField(['short_name'], 'short_name', { spellcheck: true, hint: T('Where space is tight.', 'Где мало места.') }),
      textField(['description'], 'description', { multiline: true, wide: true, spellcheck: true, hint: T('One or two lines; the store shows it on the card.', 'Строка-две; магазин показывает его на карточке.') }),
      textField(['start_url'], 'start_url', { placeholder: '/', hint: T('Where the app opens. Same origin as the manifest.', 'Где открывается приложение. Тот же origin, что у манифеста.') }),
      textField(['scope'], 'scope', { placeholder: '/', hint: T('Pages outside it open in the browser.', 'Страницы вне его откроются в браузере.') }),
      textField(['id'], 'id', { placeholder: '/', hint: T('The app’s identity: keep it the same forever.', 'Идентичность приложения: не меняйте её никогда.') }),
      textField(['lang'], 'lang', { placeholder: 'en', list: 'dl-langs', hint: T('Language of name and description (BCP 47).', 'Язык name и description (BCP 47).') }),
      selectField(['dir'], 'dir', ['auto', 'ltr', 'rtl']),
    ])]),

    section('display', T('Window & colors', 'Окно и цвета'), null, [el('div', { class: 'grid' }, [
      selectField(['display'], 'display', DISPLAY_MODES, { hint: T('Pier always uses its own window; standalone is the honest value.', 'Pier всегда показывает своё окно; честное значение — standalone.') }),
      selectField(['orientation'], 'orientation', ORIENTATIONS),
      listField(['display_override'], 'display_override', { list: 'dl-override', placeholder: 'window-controls-overlay, standalone', wide: true, hint: T('In order of preference, comma-separated.', 'В порядке предпочтения, через запятую.') }),
      colorField(['theme_color'], 'theme_color'),
      colorField(['background_color'], 'background_color'),
    ])]),

    section('categories', T('Categories', 'Категории'), T('Known W3C values; the store groups apps by them.', 'Известные значения W3C; по ним магазин раскладывает приложения.'), [categoriesEditor(doc)]),

    section('icons', T('Icons', 'Иконки'), T('Pier and the store take a PNG with purpose “any”, 512 px or larger.', 'Pier и магазин берут PNG с purpose «any», от 512 px.'), listEditor('icons', {
      addLabel: T('Add icon', 'Добавить иконку'),
      blank: () => ({ src: '', sizes: '512x512', type: 'image/png', purpose: 'any' }),
      item: (i, icon) => [
        preview(icon.src),
        el('div', { class: 'grid grid--item' }, [
          textField(['icons', i, 'src'], 'src', { wide: true, placeholder: '/icon-512.png', onchange: (v) => { const box = formNode.querySelector(`[data-field="icons.${i}"] .thumb`); if (box) { box.dataset.src = v; fillPreview(box); } } }),
          textField(['icons', i, 'sizes'], 'sizes', { placeholder: '512x512' }),
          textField(['icons', i, 'type'], 'type', { list: 'dl-types', placeholder: 'image/png' }),
          purposeField(i, icon),
        ]),
      ],
    })),

    section('screenshots', T('Screenshots', 'Скриншоты'), T('The store shows up to six.', 'Магазин показывает до шести.'), listEditor('screenshots', {
      addLabel: T('Add screenshot', 'Добавить скриншот'), max: 6,
      blank: () => ({ src: '', sizes: '1280x800', type: 'image/png', form_factor: 'wide' }),
      item: (i, shot) => [
        preview(shot.src, { wide: true }),
        el('div', { class: 'grid grid--item' }, [
          textField(['screenshots', i, 'src'], 'src', { wide: true, placeholder: '/screenshots/main.png', onchange: (v) => { const box = formNode.querySelector(`[data-field="screenshots.${i}"] .thumb`); if (box) { box.dataset.src = v; fillPreview(box); } } }),
          textField(['screenshots', i, 'sizes'], 'sizes', { placeholder: '1280x800' }),
          textField(['screenshots', i, 'type'], 'type', { list: 'dl-types', placeholder: 'image/png' }),
          selectField(['screenshots', i, 'form_factor'], 'form_factor', ['wide', 'narrow']),
          textField(['screenshots', i, 'label'], 'label', { spellcheck: true }),
        ]),
      ],
    })),

    section('shortcuts', T('Shortcuts', 'Быстрые действия'), T('Pier puts them in the Dock menu; ones on another origin are dropped.', 'Pier кладёт их в меню значка в Dock; ведущие на другой origin отбрасываются.'), listEditor('shortcuts', {
      addLabel: T('Add shortcut', 'Добавить действие'),
      blank: () => ({ name: '', url: '' }),
      item: (i) => [el('div', { class: 'grid grid--item' }, [
        textField(['shortcuts', i, 'name'], 'name', { spellcheck: true }),
        textField(['shortcuts', i, 'short_name'], 'short_name', { spellcheck: true }),
        textField(['shortcuts', i, 'url'], 'url', { placeholder: '/new' }),
        textField(['shortcuts', i, 'description'], 'description', { spellcheck: true }),
      ])],
    })),

    section('handlers', T('Files & links', 'Файлы и ссылки'), null, [
      el('h3', { class: 'card__sub', text: 'file_handlers' }),
      el('p', { class: 'card__lead', text: T('Files the app opens. One MIME type per line, then its extensions: image/png: .png .apng', 'Файлы, которые открывает приложение. По строке на MIME-тип и его расширения: image/png: .png .apng') }),
      ...listEditor('file_handlers', {
        addLabel: T('Add file handler', 'Добавить обработчик файлов'),
        blank: () => ({ action: '/open', accept: {} }),
        item: (i, handler) => [el('div', { class: 'grid grid--item' }, [
          textField(['file_handlers', i, 'action'], 'action', { placeholder: '/open', wide: true }),
          acceptField(i, handler),
        ])],
      }),
      el('h3', { class: 'card__sub', text: 'protocol_handlers' }),
      ...listEditor('protocol_handlers', {
        addLabel: T('Add protocol handler', 'Добавить обработчик ссылок'),
        blank: () => ({ protocol: 'web+', url: '/?link=%s' }),
        item: (i) => [el('div', { class: 'grid grid--item' }, [
          textField(['protocol_handlers', i, 'protocol'], 'protocol', { placeholder: 'web+myapp' }),
          textField(['protocol_handlers', i, 'url'], 'url', { placeholder: '/?link=%s' }),
        ])],
      }),
    ]),

    section('translations', T('Translations', 'Переводы'), T(
      'translations from W3C Manifest Incubations: per language, the fields that differ. An empty field is not written — the original applies.',
      'translations из W3C Manifest Incubations: для каждого языка — поля, которые отличаются. Пустое поле не пишется — действует исходное.'), translationsEditor(doc)),

    section('permissions', T('Pier permissions', 'Разрешения Pier'), T(
      'epwa.permissions: what the app may use beyond the web. Pier lists them in the install dialog; anything not listed answers E_DENIED.',
      'epwa.permissions: что приложению можно сверх веба. Pier перечисляет их в диалоге установки; незаявленное отвечает E_DENIED.'), permissionsEditor(doc)),

    section('releases', T('Releases', 'Выпуски'), T(
      'Version and the release list: Pier keeps a local copy of the app, offers updates and can roll back. Signed releases (publisher_key) can update silently.',
      'Версия и список выпуска: Pier держит локальную копию приложения, предлагает обновления и умеет откатывать. Подписанные выпуски (publisher_key) могут обновляться тихо.'),
    [el('div', { class: 'grid' }, [
      textField(['version'], 'version', { placeholder: '1.0.0', hint: T('SemVer: MAJOR.MINOR.PATCH.', 'SemVer: MAJOR.MINOR.PATCH.') }),
      textField(['epwa', 'min_version'], 'epwa.min_version', { placeholder: '1.0.0', hint: T('Older copies update at launch.', 'Более старые копии обновятся при запуске.') }),
      textField(['epwa', 'release'], 'epwa.release', { placeholder: '/pier-release', hint: T('Release list from “web-runtime sign”; the signature is next to it (.sig).', 'Список выпуска из «web-runtime sign»; подпись — рядом (.sig).') }),
      selectField(['epwa', 'update'], 'epwa.update', ['prompt', 'auto'], { hint: T('auto works only for signed releases.', 'auto действует только у подписанных выпусков.') }),
      textField(['epwa', 'release_notes'], 'epwa.release_notes', { wide: true, placeholder: '/changelog', hint: T('Text or a link: “What’s new” in the update banner.', 'Текст или ссылка: «Что нового» на плашке обновления.') }),
      textField(['epwa', 'publisher_key'], 'epwa.publisher_key', { wide: true, placeholder: 'base64 (web-runtime keygen)', hint: T('Ed25519 public key; pinned at install — keep the private key safe.', 'Открытый ключ Ed25519; закрепляется при установке — берегите закрытый ключ.') }),
    ])]),
    section('other', T('Other keys', 'Прочие ключи'), null, [otherKeys(doc)]),
  ];
  formNode.replaceChildren(...children);
  content.scrollTop = scrollTop;
}

function purposeField(i, icon) {
  const tokens = typeof icon.purpose === 'string' ? icon.purpose.split(/\s+/).filter(Boolean) : [];
  const shown = tokens.length ? tokens : ['any'];
  return el('div', { class: 'field field--wide', 'data-field': `icons.${i}.purpose` }, [
    el('span', { class: 'field__label', text: 'purpose' }),
    el('div', { class: 'chips' }, [...new Set([...PURPOSES, ...tokens])].map((p) => chip(p, shown.includes(p), (on) => {
      const next = new Set(shown);
      if (on) next.add(p); else next.delete(p);
      setAt(['icons', i, 'purpose'], [...next].join(' ') || undefined);
      changedFromForm({ rerender: true });
    }, !PURPOSES.includes(p)))),
    !tokens.length ? el('small', { text: T('Not set — means “any”.', 'Не задано — значит «any».') }) : null,
  ]);
}
function chip(label, checked, onchange, unknown = false, title = '') {
  const box = el('input', { type: 'checkbox', checked, onchange: () => onchange(box.checked) });
  return el('label', { class: `chip${unknown ? ' chip--unknown' : ''}`, title: title || null }, [box, el('span', { text: label })]);
}

/** accept: {"image/png": [".png"]} ⇄ строки «image/png: .png .apng». Строка без «:» — пока набирается, не пишем. */
function acceptField(i, handler) {
  const accept = handler.accept && typeof handler.accept === 'object' && !Array.isArray(handler.accept) ? handler.accept : null;
  const text = accept ? Object.entries(accept).map(([mime, exts]) => `${mime}: ${Array.isArray(exts) ? exts.join(' ') : exts}`).join('\n') : '';
  const area = el('textarea', { id: fieldId(['file_handlers', i, 'accept']), 'data-field': `file_handlers.${i}.accept`, rows: 2, spellcheck: 'false', value: text, readOnly: !accept && handler.accept !== undefined,
    placeholder: 'image/png: .png\ntext/plain: .txt .md',
    oninput: () => {
      const next = {};
      for (const line of area.value.split('\n')) {
        const m = /^\s*([^:\s]+)\s*:\s*(.*)$/.exec(line);
        if (m) next[m[1]] = m[2].split(/[\s,]+/).filter(Boolean);
      }
      handler.accept = next;
      changedFromForm();
    } });
  return el('div', { class: 'field field--wide' }, [el('label', { for: area.id, text: 'accept' }), area]);
}

function categoriesEditor(doc) {
  const raw = Array.isArray(doc.categories) ? doc.categories : [];
  const lower = raw.map((c) => String(c).toLowerCase());
  const toggle = (id, on) => {
    const list = Array.isArray(state.doc.categories) ? state.doc.categories : [];
    const next = on ? [...list, id] : list.filter((c) => String(c).toLowerCase() !== id);
    setAt(['categories'], next.length ? next : undefined);
    changedFromForm({ rerender: true });
  };
  const unknown = raw.filter((c) => !(String(c).toLowerCase() in CATEGORIES));
  return el('div', { class: 'chips', 'data-field': 'categories' }, [
    ...Object.entries(CATEGORIES).map(([id, names]) => chip(lang === 'ru' ? names[1] : names[0], lower.includes(id), (on) => toggle(id, on), false, id)),
    ...unknown.map((c) => chip(String(c), true, (on) => toggle(String(c).toLowerCase(), on), true, T('Not a W3C category', 'Не категория W3C'))),
  ]);
}

function permissionsEditor(doc) {
  const raw = Array.isArray(doc.epwa?.permissions) ? doc.epwa.permissions : [];
  const set = (next) => {
    if (!state.doc.epwa || typeof state.doc.epwa !== 'object') state.doc.epwa = {};
    state.doc.epwa.permissions = next;
    changedFromForm({ rerender: true });
  };
  const rows = PERMISSIONS.map((p) => {
    const box = el('input', { type: 'checkbox', checked: raw.includes(p.name),
      onchange: () => set(box.checked ? [...raw, p.name] : raw.filter((x) => x !== p.name)) });
    return el('label', { class: 'perm' }, [box, el('span', {}, [
      el('code', { text: p.name }),
      p.consent ? el('span', { class: 'tag', text: T('asks the person', 'спросит человека') }) : null,
      el('small', { text: lang === 'ru' ? p.ru : p.en }),
    ])]);
  });
  const unknown = raw.filter((p) => !PERMISSIONS.some((k) => k.name === p));
  return [
    doc.epwa?.permissions !== undefined && !Array.isArray(doc.epwa.permissions) ? el('p', { class: 'field__warn', text: T('epwa.permissions is not a list — edit it in JSON.', 'epwa.permissions — не список, правьте в JSON.') }) : null,
    el('div', { class: 'perms', 'data-field': 'epwa.permissions' }, rows),
    unknown.length ? el('div', { class: 'chips' }, unknown.map((p) => chip(String(p), true, () => set(raw.filter((x) => x !== p)), true, T('Pier doesn’t know this permission', 'Pier не знает такого разрешения')))) : null,
    el('div', { class: 'grid' }, [listField(['epwa', 'bonjour'], 'epwa.bonjour', { wide: true, placeholder: '_http._tcp, _ipp._tcp',
      hint: T('Bonjour service types the app browses or publishes; needs “network”.', 'Типы Bonjour-сервисов, которые приложение ищет или публикует; нужен «network».') })]),
  ].filter(Boolean);
}

function otherKeys(doc) {
  const extra = Object.keys(doc).filter((k) => !FORM_KEYS.has(k));
  const epwaExtra = doc.epwa && typeof doc.epwa === 'object' ? Object.keys(doc.epwa).filter((k) => !EPWA_FORM_KEYS.has(k)).map((k) => `epwa.${k}`) : [];
  const all = [...extra, ...epwaExtra];
  return el('div', {}, [
    el('p', { class: 'card__lead', text: all.length
      ? T('The form doesn’t edit these; they are kept exactly as they are. Edit them in JSON.', 'Форма их не правит; они сохраняются как есть. Править — в JSON.')
      : T('None. Keys the form doesn’t know are kept as they are and listed here.', 'Нет. Незнакомые форме ключи сохраняются как есть и перечисляются здесь.') }),
    all.length ? el('div', { class: 'chips' }, all.map((k) => el('code', { class: 'keychip', text: k }))) : null,
  ]);
}

// ---------- Переводы ----------
/** Запись в translations[tag].screenshots[i].label и т. п.: пустое не пишется, хвост из пустых объектов срезается. */
function setTranslated(tag, path, value) {
  const entry = state.doc.translations[tag];
  let node = entry;
  for (let k = 0; k < path.length - 1; k++) {
    const key = path[k];
    if (node[key] == null || typeof node[key] !== 'object') {
      if (!value) return;
      node[key] = typeof path[k + 1] === 'number' ? [] : {};
    }
    if (Array.isArray(node[key])) while (node[key].length <= path[k + 1]) node[key].push({});
    node = node[key];
  }
  const last = path[path.length - 1];
  if (value) node[last] = value; else delete node[last];
  if (path.length > 1 && Array.isArray(entry[path[0]])) {
    const list = entry[path[0]];
    const empty = (x) => x && typeof x === 'object' && !Array.isArray(x) && !Object.keys(x).length;
    while (list.length && empty(list[list.length - 1])) list.pop();
    if (!list.length) delete entry[path[0]];
  }
}

function translationsEditor(doc) {
  const translations = doc.translations;
  if (translations !== undefined && (!translations || typeof translations !== 'object' || Array.isArray(translations))) {
    return [el('p', { class: 'field__warn', 'data-field': 'translations', text: T('“translations” is not an object — edit it in JSON.', '«translations» — не объект, правьте в JSON.') })];
  }
  const tags = Object.keys(translations || {});
  const blocks = tags.map((tag) => translationBlock(tag, translations[tag], doc));
  return [...blocks, addLanguage(tags, doc)];
}

function translationBlock(tag, entry, doc) {
  const name = languageName(tag);
  const isObj = entry && typeof entry === 'object' && !Array.isArray(entry);
  const field = (path, label, original, multiline = false) => {
    const value = path.reduce((n, k) => (n == null ? undefined : n[k]), entry);
    const id = fieldId(['tr', tag, ...path]);
    const props = { id, 'data-field': `translations.${tag}.${path.join('.')}`, spellcheck: 'true', lang: tag,
      value: typeof value === 'string' ? value : '', placeholder: typeof original === 'string' ? original : '',
      oninput: (event) => { setTranslated(tag, path, event.target.value); changedFromForm(); } };
    return el('div', { class: `field${multiline ? ' field--wide' : ''}` }, [
      el('label', { for: id, text: label }),
      multiline ? el('textarea', { ...props, rows: 2 }) : el('input', props),
      typeof original === 'string' && original ? el('small', { class: 'orig', text: `${T('Original', 'Исходно')}: ${original}` }) : null,
    ]);
  };
  const shots = Array.isArray(doc.screenshots) ? doc.screenshots : [];
  const shortcuts = Array.isArray(doc.shortcuts) ? doc.shortcuts : [];
  const body = isObj ? [
    el('div', { class: 'grid grid--item' }, [
      field(['name'], 'name', doc.name),
      field(['short_name'], 'short_name', doc.short_name),
      field(['description'], 'description', doc.description, true),
    ]),
    ...(shots.some((s) => s && s.label) ? [el('h4', { class: 'tr__sub', text: T('Screenshot labels', 'Подписи скриншотов') }),
      el('div', { class: 'grid grid--item' }, shots.map((s, i) => (s && s.label ? field(['screenshots', i, 'label'], `#${i + 1} label`, s.label) : null)).filter(Boolean))] : []),
    ...(shortcuts.some((s) => s && (s.name || s.short_name || s.description)) ? [el('h4', { class: 'tr__sub', text: T('Shortcuts', 'Быстрые действия') }),
      ...shortcuts.map((s, i) => (s && typeof s === 'object' ? el('div', { class: 'grid grid--item tr__shortcut' }, [
        field(['shortcuts', i, 'name'], `#${i + 1} name`, s.name),
        s.short_name ? field(['shortcuts', i, 'short_name'], `#${i + 1} short_name`, s.short_name) : null,
        s.description ? field(['shortcuts', i, 'description'], `#${i + 1} description`, s.description) : null,
      ].filter(Boolean)) : null)).filter(Boolean)] : []),
  ] : [el('p', { class: 'field__warn', text: T('Not an object — edit it in JSON.', 'Не объект — правьте в JSON.') })];
  const problem = checkLanguageTag(tag);
  return el('div', { class: 'item tr', 'data-field': `translations.${tag}` }, [
    el('div', { class: 'item__head' }, [
      el('code', { class: 'item__n', text: tag }),
      el('span', { class: 'tr__name', text: name }),
      problem ? el('span', { class: 'tag tag--error', text: problem === 'badTag' ? T('not a BCP 47 tag', 'не тег BCP 47') : T('unknown language', 'неизвестный язык') }) : null,
      el('span', { class: 'item__tools' }, [el('button', { class: 'icon-btn', type: 'button', title: T('Remove language', 'Удалить язык'), onclick: () => {
        delete state.doc.translations[tag];
        if (!Object.keys(state.doc.translations).length) delete state.doc.translations;
        changedFromForm({ rerender: true });
      } }, [svg(ICONS.remove)])]),
    ]),
    el('div', { class: 'item__body item__body--plain' }, body),
  ]);
}

function addLanguage(tags, doc) {
  const own = String(doc.lang || '').toLowerCase();
  const options = COMMON_LANGUAGES.filter((t) => !tags.some((x) => x.toLowerCase() === t.toLowerCase()))
    .map((t) => ({ t, name: languageName(t) || t }))
    .sort((a, b) => a.name.localeCompare(b.name, lang));
  const select = el('select', { 'aria-label': T('Language', 'Язык') }, [
    el('option', { value: '', text: T('Choose a language…', 'Выберите язык…') }),
    ...options.map(({ t, name }) => el('option', { value: t, text: `${name} — ${t}${t.toLowerCase() === own ? T(' (manifest’s own)', ' (язык манифеста)') : ''}` })),
    el('option', { value: '*', text: T('Other tag…', 'Другой тег…') }),
  ]);
  const custom = el('input', { placeholder: 'pt-BR', spellcheck: 'false', hidden: true, 'aria-label': T('Language tag', 'Тег языка'), list: 'dl-langs' });
  const error = el('small', { class: 'field__warn', hidden: true });
  select.addEventListener('change', () => { custom.hidden = select.value !== '*'; if (!custom.hidden) custom.focus(); error.hidden = true; });
  const add = () => {
    const tag = (select.value === '*' ? custom.value : select.value).trim();
    if (!tag) return;
    const problem = checkLanguageTag(tag);
    const say = (text) => { error.textContent = text; error.hidden = false; };
    if (problem === 'badTag') return say(T(`“${tag}” is not a BCP 47 tag: a language (“fr”), optionally a script and region (“zh-Hant”, “pt-BR”).`, `«${tag}» — не тег BCP 47: язык («fr»), при нужде письменность и регион («zh-Hant», «pt-BR»).`));
    if (problem === 'unknownTag') return say(T(`No language “${tag.split('-')[0]}” is known.`, `Языка «${tag.split('-')[0]}» нет.`));
    if (tags.some((x) => x.toLowerCase() === tag.toLowerCase())) return say(T('This language is already there.', 'Этот язык уже есть.'));
    if (!state.doc.translations || typeof state.doc.translations !== 'object') state.doc.translations = {};
    state.doc.translations[tag] = {};
    changedFromForm({ rerender: true });
    document.getElementById(fieldId(['tr', tag, 'name']))?.focus();
  };
  custom.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); add(); } });
  return el('div', { class: 'addLang' }, [
    el('div', { class: 'addLang__row' }, [select, custom, el('button', { class: 'add add--inline', type: 'button', onclick: add }, [svg(ICONS.plus), el('span', { text: T('Add language', 'Добавить язык') })])]),
    error,
  ]);
}

// ---------- Проверки ----------
let lintSeq = 0;
function renderChecks() {
  if (!checksNode) return;
  const findings = state.jsonError ? [] : lint(state.doc, { address: state.address, t: T });
  state.findings = findings;
  const seq = ++lintSeq;
  draw(findings);
  // Bundle id — SHA-256 (crypto.subtle асинхронный): дописываем следом, как Pier в «Сведениях».
  if (!state.jsonError) {
    const identity = identityOf(state.doc, /^https?:/.test(state.address) ? state.address : '');
    if (identity && /^https?:/.test(state.address)) {
      bundleIdOf(identity).then((id) => {
        if (!id || seq !== lintSeq) return;
        findings.splice(findings.findIndex((f) => f.code === 'appName') + 1, 0, { level: 'info', source: 'pier', code: 'bundleId', field: 'id', message: `Bundle id: ${id}.` });
        draw(findings);
      });
    }
  }
}
function draw(findings) {
  const count = (level) => findings.filter((f) => f.level === level).length;
  const errors = count('error'), warnings = count('warning');
  const head = el('div', { class: 'panelHead' }, [
    el('h2', { text: T('Checks', 'Проверки') }),
    el('span', { class: 'cnts' }, state.jsonError
      ? [el('span', { class: 'cnt cnt--error', text: T('JSON error', 'Ошибка JSON') })]
      : [el('span', { class: `cnt${errors ? ' cnt--error' : ''}`, text: plural(errors, ['error', 'errors'], ['ошибка', 'ошибки', 'ошибок']) }),
        el('span', { class: `cnt${warnings ? ' cnt--warn' : ''}`, text: plural(warnings, ['warning', 'warnings'], ['предупреждение', 'предупреждения', 'предупреждений']) })]),
  ]);
  const sourceName = { pier: 'Pier', store: T('Store', 'Магазин'), w3c: 'W3C', editor: T('Editor', 'Редактор') };
  const order = { error: 0, warning: 1, info: 2 };
  const rows = [...findings].sort((a, b) => order[a.level] - order[b.level]).map((f) => el('li', {}, [
    el('button', { class: `finding finding--${f.level}`, type: 'button', disabled: !f.field, onclick: () => focusField(f.field),
      title: f.code }, [
      el('i', { class: 'dot', 'aria-label': f.level }),
      el('span', { class: 'finding__text', text: f.message }),
      el('span', { class: 'finding__meta' }, [el('span', { class: 'tag', text: sourceName[f.source] || f.source }), f.field ? el('code', { text: f.field }) : null]),
    ]),
  ]));
  checksNode.replaceChildren(head, state.jsonError
    ? el('p', { class: 'checks__empty', text: T('Fix the JSON to run the checks.', 'Исправьте JSON, чтобы запустить проверки.') })
    : el('ul', { class: 'findings' }, rows));

  const summary = document.getElementById('checkSummary');
  if (summary) {
    summary.dataset.kind = state.jsonError || errors ? 'error' : warnings ? 'warn' : 'ok';
    summary.replaceChildren(el('i', { class: 'dot' }), el('span', { text: state.jsonError ? T('JSON error', 'Ошибка в JSON')
      : errors || warnings ? `${plural(errors, ['error', 'errors'], ['ошибка', 'ошибки', 'ошибок'])}, ${plural(warnings, ['warning', 'warnings'], ['предупреждение', 'предупреждения', 'предупреждений'])}`
        : T('Ready for Pier', 'Готов для Pier') }));
  }
  const tab = document.querySelector('.tabs [data-view="checks"]');
  if (tab) tab.textContent = `${T('Checks', 'Проверки')}${errors + warnings ? ` · ${errors + warnings}` : ''}`;
}

/** Находка → поле формы: точное совпадение пути или ближайший предок (icons.2.src → icons.2 → icons). */
function focusField(field) {
  if (!field) return;
  if (field === 'address') { addressInput.focus(); addressInput.scrollIntoView({ block: 'center' }); flash(addressInput.closest('.source__field')); return; }
  setView('form');
  const parts = field.split('.');
  let node = null;
  for (let n = parts.length; n > 0 && !node; n--) {
    const key = parts.slice(0, n).join('.');
    node = formNode.querySelector(`[data-field="${CSS.escape(key)}"]`) || (n === 1 ? document.getElementById({ epwa: 'permissions' }[key] || key) : null);
  }
  if (!node) node = document.getElementById(parts[0] === 'epwa' ? 'permissions' : parts[0]);
  if (!node) return;
  node.scrollIntoView({ behavior: 'smooth', block: 'center' });
  const input = node.matches('input, textarea, select') ? node : node.querySelector('input:not([type=checkbox]):not([type=color]), textarea, select, input');
  input?.focus({ preventScroll: true });
  flash(node.closest('.field, .item, .card') || node);
}
function flash(node) {
  if (!node) return;
  node.classList.remove('flash');
  void node.offsetWidth;
  node.classList.add('flash');
}

// ---------- Вставка JSON ----------
function openPaste() {
  const area = el('textarea', { class: 'paste__area', spellcheck: 'false', placeholder: '{\n  "name": "…",\n  "start_url": "/"\n}' });
  const address = el('input', { type: 'url', placeholder: 'https://example.com/manifest.webmanifest', value: state.address, spellcheck: 'false' });
  const dialog = el('dialog', { class: 'paste' }, [
    el('form', { method: 'dialog' }, [
      el('h2', { text: T('Paste a manifest', 'Вставить манифест') }),
      area,
      el('label', { class: 'paste__addr' }, [el('span', { text: T('Its address (optional)', 'Его адрес (необязательно)') }), address]),
      el('div', { class: 'paste__row' }, [
        el('button', { class: 'pill', value: 'cancel', text: T('Cancel', 'Отмена') }),
        el('button', { class: 'pill pill--big', value: 'ok', text: T('Open', 'Открыть') }),
      ]),
    ]),
  ]);
  dialog.addEventListener('close', () => {
    if (dialog.returnValue === 'ok' && area.value.trim()) {
      loadText(area.value, { kind: 'paste', name: '' }, address.value.trim());
      notify(state.jsonError ? T('Pasted — the JSON has an error, see below.', 'Вставлено — в JSON ошибка, см. ниже.') : T('Pasted.', 'Вставлено.'), state.jsonError ? 'error' : 'ok');
    }
    dialog.remove();
  });
  document.body.append(dialog);
  dialog.showModal();
  area.focus();
}

// ---------- Перетаскивание файла и клавиши ----------
document.addEventListener('dragover', (event) => {
  if ([...(event.dataTransfer?.types || [])].includes('Files')) { event.preventDefault(); document.body.classList.add('dropping'); }
});
document.addEventListener('dragleave', (event) => { if (!event.relatedTarget) document.body.classList.remove('dropping'); });
document.addEventListener('drop', (event) => {
  document.body.classList.remove('dropping');
  const file = event.dataTransfer?.files?.[0];
  if (!file) return;
  event.preventDefault();
  readFileObject(file);
});
document.addEventListener('keydown', (event) => {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
  const key = event.key.toLowerCase();
  if (key === 's') { event.preventDefault(); save(); }
  else if (key === 'o') { event.preventDefault(); openFile(); }
});

// ---------- Запуск ----------
// Передача из браузера («Открыть в Pier» на чужом адресе) → загрузить этот адрес.
const handoff = inPier ? takeHandoff() : null;
let restored = null;
try { restored = JSON.parse(store.get('manifestEditorDraft') || 'null'); } catch { restored = null; }
if (restored && typeof restored.text === 'string') {
  loadText(restored.text, restored.source || { kind: 'new', name: '' }, restored.address || '');
} else {
  state.doc = TEMPLATE();
  loadText(serialize(), { kind: 'new', name: '' }, '');
}
if (handoff && typeof handoff.address === 'string') loadAddress(handoff.address);
