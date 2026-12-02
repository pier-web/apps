// Media Server — интерфейс. Протокол (SSDP, HTTP, SOAP, DIDL-Lite) — server.js,
// ssdp.js, http.js, xml.js; медиатека — library.js и scan.js; типы файлов —
// mime.js. Все они без DOM и с тестами в test/media-server.test.mjs. Здесь:
// настройки, общие папки и их обход, слежение за изменениями, устройства, журнал,
// значок в строке меню, фоновая работа и состояния «нет Pier» / «старый Pier».

import { Library } from './library.js';
import { scanTree } from './scan.js';
import { MediaServer, describeClient } from './server.js';
import { launchApp, canInstallApp, PIER_DOWNLOAD_URL } from '../pier-launch.js';

const epwa = window.epwa;
const root = document.documentElement;
const params = new URLSearchParams(location.search);
const DEMO = params.has('demo');
const OS = root.dataset.os || 'mac';
const MANIFEST_URL = new URL('manifest.webmanifest', location.href).href;
const VERSION = '1.0';
const PIER_RELEASES = 'https://github.com/pier-web/pier/releases/latest';
const realPlatform = ((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '').toLowerCase();
const realOS = /^win/.test(realPlatform) ? 'windows' : /linux|x11|freebsd/.test(realPlatform) ? 'linux' : 'mac';
const realMac = realOS === 'mac';

// ---------- Язык ----------
const prefs = {
  get(key, fallback) {
    if (DEMO) return fallback;
    try { const raw = localStorage.getItem(`mediaServer.${key}`); return raw == null ? fallback : JSON.parse(raw); } catch { return fallback; }
  },
  set(key, value) {
    if (DEMO) return;
    try { localStorage.setItem(`mediaServer.${key}`, JSON.stringify(value)); } catch { /* приватное окно */ }
  },
};
const wantsRu = (navigator.language || '').toLowerCase().startsWith('ru');
let lang = params.get('lang') || prefs.get('lang', null) || (wantsRu ? 'ru' : 'en');
if (!['en', 'ru'].includes(lang)) lang = 'en';
const T = (en, ru) => (lang === 'ru' ? ru : en);
/** Русское множественное: 1 запись, 2 записи, 5 записей. */
function plural(n, one, few, many) {
  if (lang !== 'ru') return n === 1 ? one : few;
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}
const nf = () => new Intl.NumberFormat(lang === 'ru' ? 'ru-RU' : 'en-US');
const fmtNum = (n) => nf().format(n);
function fmtBytes(bytes) {
  const units = lang === 'ru' ? ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'] : ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = bytes || 0;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i += 1; }
  const digits = v >= 100 || i === 0 ? 0 : 1;
  return `${new Intl.NumberFormat(lang === 'ru' ? 'ru-RU' : 'en-US', { maximumFractionDigits: digits }).format(v)} ${units[i]}`;
}
function fmtAgo(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 45) return T('just now', 'только что');
  const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' });
  if (s < 3600) return rtf.format(-Math.round(s / 60), 'minute');
  if (s < 86400) return rtf.format(-Math.round(s / 3600), 'hour');
  return rtf.format(-Math.round(s / 86400), 'day');
}
const fmtTime = (ms) => new Date(ms).toLocaleTimeString(lang === 'ru' ? 'ru-RU' : 'en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const osName = { mac: 'Mac', windows: 'Windows', linux: 'Linux' }[realOS];

// ---------- Настройки ----------
/** @type {{uuid: string, name: string, port: number, folders: Array<{id: string, path: string, name: string}>, autoStart: boolean, notifyNew: boolean, blocked: string[], deviceNames: Record<string, string>}} */
let cfg = null;
const defaults = () => ({
  uuid: crypto.randomUUID(),
  name: T(`Media Server on ${osName}`, `Медиасервер на ${osName}`),
  port: 8200,
  folders: [],
  autoStart: true,
  notifyNew: true,
  blocked: [],
  deviceNames: {},
});

let appDir = null;
async function loadConfig() {
  let stored = null;
  if (epwa?.fs?.appData && !DEMO) {
    // Личная папка приложения: UUID и общие папки переживают и очистку данных сайта.
    try {
      appDir = await epwa.fs.appData();
      stored = JSON.parse(await epwa.fs.readText(appDir, 'config.json'));
    } catch { /* первый запуск */ }
  }
  stored ||= prefs.get('config', null);
  cfg = { ...defaults(), ...(stored || {}) };
  if (!/^[0-9a-f-]{36}$/i.test(cfg.uuid)) cfg.uuid = crypto.randomUUID();
  if (!stored) saveConfig();
}
let saveTimer = 0;
function saveConfig() {
  if (DEMO) return;
  prefs.set('config', cfg);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (appDir) Promise.resolve(epwa.fs.write(appDir, 'config.json', JSON.stringify(cfg, null, 2))).catch(() => {});
  }, 300);
}

// ---------- Состояние ----------
const library = new Library({ lang });
const rt = {
  running: false,
  busy: false,
  error: '',
  addresses: [],
  port: 0,
  folders: new Map(),   // путь → { status: 'scanning' | 'ready' | 'lost' | 'error', scanned, truncated, error }
  log: [],
  known: new Map(),     // IP → устройство (сохраняется между запусками)
  watches: new Map(),   // id слежения → { key, rel }
};
const ui = { view: params.get('view') || 'server', renaming: false };
const caps = { pier: !!epwa, server: !!(epwa?.net?.sendFile && epwa?.net?.listen), statusItem: !!epwa?.setStatusItem, delivery: !!epwa?.app?.setBackgroundDelivery, notifications: !!epwa?.notifications?.show };
let server = null;
let delivery = null;

// ---------- DOM ----------
const $ = (id) => document.getElementById(id);
const gateEl = $('gate');
const shellEl = $('shell');
const sideEl = $('side');
const barEl = $('main-bar');
const bodyEl = $('main-body');
const toastEl = $('toast');

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'value') node.value = value;
    else if (key === 'checked') node.checked = !!value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key === 'style') node.setAttribute('style', value);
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
  server: ['M12 13.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z', 'M8.5 15.5a5 5 0 0 1 0-7', 'M15.5 8.5a5 5 0 0 1 0 7', 'M5.6 18.4a9 9 0 0 1 0-12.8', 'M18.4 5.6a9 9 0 0 1 0 12.8'],
  library: ['M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z'],
  devices: ['M3.5 5.5h17v11h-17z', 'M9 20h6', 'M12 16.5V20'],
  activity: ['M4 6h16', 'M4 12h10', 'M4 18h13'],
  settings: ['M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4z', 'M19.4 13.5a7.6 7.6 0 0 0 0-3l2-1.6-2-3.4-2.4 1a7.5 7.5 0 0 0-2.6-1.5L14 2.5h-4l-.4 2.5A7.5 7.5 0 0 0 7 6.5l-2.4-1-2 3.4 2 1.6a7.6 7.6 0 0 0 0 3l-2 1.6 2 3.4 2.4-1a7.5 7.5 0 0 0 2.6 1.5l.4 2.5h4l.4-2.5a7.5 7.5 0 0 0 2.6-1.5l2.4 1 2-3.4z'],
  power: ['M12 3.5v8', 'M7.2 6.6a7 7 0 1 0 9.6 0'],
  plus: ['M12 5v14', 'M5 12h14'],
  refresh: ['M19.5 12a7.5 7.5 0 1 1-2.2-5.3', 'M19.5 4.5v4.5H15'],
  trash: ['M4 7h16', 'M9 7V4.5h6V7', 'M6.5 7l1 13h9l1-13'],
  copy: ['M8 8h11v12H8z', 'M5 16V4h11'],
  edit: ['M4 20h4L19 9l-4-4L4 16z', 'M13.5 6.5l4 4'],
  film: ['M4 4.5h16v15H4z', 'M8 4.5v15', 'M16 4.5v15', 'M4 9h4', 'M4 15h4', 'M16 9h4', 'M16 15h4'],
  music: ['M9 18V5.5l11-2V16', 'M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0z', 'M20 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z'],
  photo: ['M3.5 5.5h17v13h-17z', 'M3.5 15.5l5-5 4 4 3-3 5 5', 'M15.5 9.5v.01'],
  tv: ['M3.5 5.5h17v11h-17z', 'M8 20h8'],
  phone: ['M7.5 3h9v18h-9z', 'M11 18h2'],
  game: ['M7 9h10a4 4 0 0 1 0 8 3 3 0 0 1-2.4-1.2l-.6-.8h-4l-.6.8A3 3 0 0 1 7 17a4 4 0 0 1 0-8z', 'M8.5 12v2', 'M7.5 13h2', 'M15.5 12.5v.01'],
  speaker: ['M6.5 3h11v18h-11z', 'M12 15.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z', 'M12 7v.01'],
  computer: ['M4 5h16v10H4z', 'M2.5 19h19'],
  block: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M5.6 5.6l12.8 12.8'],
  play: ['M8 5.5v13l10.5-6.5z'],
  back: ['M15 5l-7 7 7 7'],
  open: ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5'],
};

let toastTimer = 0;
function toast(text, kind = '') {
  toastEl.textContent = text;
  toastEl.className = `toast is-shown${kind ? ` toast--${kind}` : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.className = 'toast'; }, kind === 'error' ? 5200 : 2600);
}
const errorText = (error) => error?.message || String(error);

// ---------- Журнал ----------
function log(text, level = 'info', at = Date.now()) {
  rt.log.unshift({ at, text, level });
  if (rt.log.length > 400) rt.log.length = 400;
  scheduleRender();
}

// ---------- Устройства ----------
function loadDevices() {
  for (const d of prefs.get('devices', [])) if (d && d.host) rt.known.set(d.host, { ...d, bytesBase: d.bytes || 0 });
}
let devicesTimer = 0;
function saveDevices() {
  clearTimeout(devicesTimer);
  devicesTimer = setTimeout(() => {
    const list = [...rt.known.values()].sort((a, b) => b.lastSeen - a.lastSeen).slice(0, 60);
    prefs.set('devices', list);
  }, 1000);
}
/** Живые данные сервера поверх сохранённых. */
function devices() {
  const live = server ? server.clients : new Map();
  for (const c of live.values()) {
    if (c.via !== 'http') continue;
    const prev = rt.known.get(c.host) || {};
    rt.known.set(c.host, {
      host: c.host, ua: c.ua || prev.ua || '', name: c.name || prev.name || '',
      firstSeen: Math.min(c.firstSeen, prev.firstSeen || c.firstSeen), lastSeen: c.lastSeen,
      bytes: (prev.bytesBase || 0) + c.bytes, bytesBase: prev.bytesBase || 0, requests: c.requests,
    });
  }
  return [...rt.known.values()].sort((a, b) => b.lastSeen - a.lastSeen);
}
const deviceLabel = (host) => cfg.deviceNames[host] || rt.known.get(host)?.name || server?.clients.get(host)?.name || host;
function deviceIcon(d) {
  const name = `${d.name} ${d.ua}`;
  if (/xbox|playstation/i.test(name)) return 'game';
  if (/sonos|yamaha|denon|marantz/i.test(name)) return 'speaker';
  if (/android|iphone|ipad|apple device|bubbleupnp|nplayer|infuse/i.test(name)) return 'phone';
  if (/windows|vlc|kodi/i.test(name)) return 'computer';
  return 'tv';
}
const activeDevices = () => (server ? server.activeClients() : demoActive.map((host) => ({ host }))).filter((c) => !cfg.blocked.includes(c.host));

// ---------- Медиатека ----------
const MAX_WATCHES = 256;
const handleOf = (f) => ({ id: f.id, path: f.path, name: f.name, kind: 'directory' });
const folderState = (path) => {
  if (!rt.folders.has(path)) rt.folders.set(path, { status: 'ready', scanned: 0, truncated: false, error: '' });
  return rt.folders.get(path);
};

async function scanFolder(folder) {
  const state = folderState(folder.path);
  state.status = 'scanning';
  state.scanned = 0;
  scheduleRender();
  try {
    const handle = handleOf(folder);
    const result = await scanTree(epwa.fs, handle, '', { onProgress: (n) => { state.scanned = n; scheduleRender(); } });
    library.setRoot({ key: folder.path, name: folder.name, handle }, result.files);
    state.status = 'ready';
    state.truncated = result.truncated;
    state.scannedAt = Date.now();
    await watchDirs(folder, result.dirs);
    server?.libraryChanged();
  } catch (error) {
    state.status = error?.code === 'E_DENIED' || error?.code === 'E_UNAVAILABLE' ? 'lost' : 'error';
    state.error = errorText(error);
    library.removeRoot(folder.path);
    log(T(`Couldn’t read “${folder.name}”: ${state.error}`, `Не удалось прочитать «${folder.name}»: ${state.error}`), 'error');
  }
  scheduleRender();
  updateStatusItem();
}

async function scanAll() {
  for (const folder of cfg.folders) await scanFolder(folder);
}

async function watchDirs(folder, dirs) {
  if (!epwa?.fs?.watch) return;
  const watched = new Set([...rt.watches.values()].filter((w) => w.key === folder.path).map((w) => w.rel));
  for (const rel of dirs) {
    if (watched.has(rel) || rt.watches.size >= MAX_WATCHES) continue;
    try {
      const id = await epwa.fs.watch(handleOf(folder), rel);
      rt.watches.set(id, { key: folder.path, rel });
    } catch { /* без слежения — значит, по расписанию */ }
  }
}

async function unwatchFolder(path) {
  for (const [id, w] of rt.watches) {
    if (w.key !== path) continue;
    rt.watches.delete(id);
    Promise.resolve(epwa.fs.unwatch?.(id)).catch(() => {});
  }
}

// Изменения приходят пачками (копирование альбома — сотни событий): ждём тишины.
const pendingRescans = new Map();
let rescanTimer = 0;
function onFsChange({ watch }) {
  const w = rt.watches.get(watch);
  if (!w) return;
  pendingRescans.set(`${w.key}\u0000${w.rel}`, w);
  clearTimeout(rescanTimer);
  rescanTimer = setTimeout(flushRescans, 2500);
}
async function flushRescans() {
  const jobs = [...pendingRescans.values()];
  pendingRescans.clear();
  // Вложенные папки не пересканируем, если пересканируется их родитель.
  const tops = jobs.filter((j) => !jobs.some((o) => o !== j && o.key === j.key && (o.rel === '' ? j.rel !== '' : j.rel.startsWith(`${o.rel}/`))));
  for (const job of tops) {
    const folder = cfg.folders.find((f) => f.path === job.key);
    if (!folder) continue;
    let files = [];
    let dirs = [];
    try {
      ({ files, dirs } = await scanTree(epwa.fs, handleOf(folder), job.rel));
    } catch { /* папку удалили — её записи уходят */ }
    if (library.replaceSubtree(folder.path, job.rel, files)) {
      log(T(`Library updated: ${job.rel || folder.name}`, `Медиатека обновлена: ${job.rel || folder.name}`));
      server?.libraryChanged();
      updateStatusItem();
    }
    await watchDirs(folder, dirs);
  }
  scheduleRender();
}

async function addFolders() {
  if (!epwa?.dialog?.open) return;
  let picked;
  try {
    picked = await epwa.dialog.open({ directories: true, multiple: true, title: T('Share Folders', 'Общие папки'), button: T('Share', 'Открыть доступ') });
  } catch (error) {
    if (error?.code !== 'E_CANCELLED') toast(errorText(error), 'error');
    return;
  }
  if (!picked) return;
  for (const h of picked) {
    if (!h.path || cfg.folders.some((f) => f.path === h.path)) continue;
    const inside = cfg.folders.find((f) => h.path.startsWith(`${f.path}/`) || h.path.startsWith(`${f.path}\\`));
    if (inside) { toast(T(`“${h.name}” is already shared inside “${inside.name}”`, `«${h.name}» уже входит в «${inside.name}»`)); continue; }
    const folder = { id: h.id, path: h.path, name: h.name };
    cfg.folders.push(folder);
    saveConfig();
    log(T(`Shared “${folder.name}”`, `Открыт доступ к «${folder.name}»`));
    scanFolder(folder);
  }
  scheduleRender();
  // Первая папка — понятный момент, чтобы включить сервер (и спросить про локальную сеть).
  if (cfg.folders.length && !rt.running && cfg.autoStart && caps.server && !DEMO) startServer();
}

async function removeFolder(folder) {
  const ok = epwa?.dialog?.confirm
    ? await epwa.dialog.confirm({ title: T(`Stop sharing “${folder.name}”?`, `Закрыть доступ к «${folder.name}»?`), message: T('Its files stay where they are; TVs just won’t see them.', 'Файлы останутся на месте, просто телевизоры перестанут их видеть.'), ok: T('Stop Sharing', 'Закрыть доступ'), destructive: true }).catch(() => false)
    : confirm(T(`Stop sharing “${folder.name}”?`, `Закрыть доступ к «${folder.name}»?`));
  if (!ok) return;
  cfg.folders = cfg.folders.filter((f) => f.path !== folder.path);
  saveConfig();
  await unwatchFolder(folder.path);
  library.removeRoot(folder.path);
  rt.folders.delete(folder.path);
  server?.libraryChanged();
  // Право на папку больше не нужно — отдаём его обратно.
  Promise.resolve(epwa?.fs?.forget?.(handleOf(folder))).catch(() => {});
  log(T(`Stopped sharing “${folder.name}”`, `Доступ к «${folder.name}» закрыт`));
  scheduleRender();
  updateStatusItem();
}

// ---------- Сервер ----------
function makeServer() {
  const icons = [120, 48].map((size) => ({
    size, mime: 'image/png', path: `/icon-${size}.png`,
    load: async () => new Uint8Array(await (await fetch(new URL(`dlna-${size}.png`, location.href))).arrayBuffer()),
  }));
  server = new MediaServer({
    net: epwa.net,
    on: (event, fn) => epwa.on(event, fn),
    library,
    config: () => ({ uuid: cfg.uuid, name: cfg.name, port: cfg.port }),
    emit: onServerEvent,
    isBlocked: (host) => cfg.blocked.includes(host),
    stat: ({ handle, rel }) => epwa.fs.stat(handle, rel),
    icons,
    os: { mac: 'macOS', windows: 'Windows', linux: 'Linux' }[realOS],
    version: VERSION,
  });
}

const lastPlayLog = new Map();
const lastBrowseLog = new Map();
function onServerEvent(e) {
  switch (e.type) {
    case 'started':
      rt.port = e.port;
      log(T(`Server started on port ${e.port}`, `Сервер запущен на порту ${e.port}`));
      break;
    case 'addresses':
      rt.addresses = e.addresses;
      break;
    case 'no-address':
      log(T('No local network address yet: TVs can’t find the server until the computer is on Wi-Fi or Ethernet.', 'Адреса в локальной сети пока нет: телевизоры не найдут сервер, пока компьютер не подключён к Wi-Fi или кабелю.'), 'warn');
      break;
    case 'port-busy':
      log(T(`Port ${e.wanted} is taken by another program; using ${e.port}.`, `Порт ${e.wanted} занят другой программой — сервер на ${e.port}.`), 'warn');
      break;
    case 'search': {
      log(T(`${deviceLabel(e.host)} is looking for media servers`, `${deviceLabel(e.host)} ищет медиасерверы`));
      break;
    }
    case 'browse': {
      const k = `${e.host}\u0000${e.id}`;
      if (Date.now() - (lastBrowseLog.get(k) || 0) > 30_000) {
        lastBrowseLog.set(k, Date.now());
        log(T(`${deviceLabel(e.host)} opened “${e.title === 'root' ? 'Home' : e.title}”`, `${deviceLabel(e.host)} открывает «${e.title === 'root' ? 'Главная' : e.title}»`));
      }
      break;
    }
    case 'stream-start': {
      const k = `${e.stream.host}\u0000${e.stream.key}`;
      // Перемотка — новый запрос с Range; в журнал — только начало просмотра.
      if (Date.now() - (lastPlayLog.get(k) || 0) > 10 * 60_000) {
        log(T(`${deviceLabel(e.stream.host)} is playing “${e.stream.title}”`, `${deviceLabel(e.stream.host)} воспроизводит «${e.stream.title}»`), 'play');
      }
      lastPlayLog.set(k, Date.now());
      break;
    }
    case 'client-new': {
      const name = cfg.deviceNames[e.client.host] || e.client.name || T('Unknown device', 'Неизвестное устройство');
      log(T(`New device: ${name} (${e.client.host})`, `Новое устройство: ${name} (${e.client.host})`), 'device');
      if (cfg.notifyNew && caps.notifications && !rt.known.has(e.client.host)) {
        Promise.resolve(epwa.notifications.show({
          id: `device-${e.client.host}`,
          title: T(`${name} is connected`, `Подключилось устройство: ${name}`),
          body: T(`${e.client.host} is browsing “${cfg.name}”.`, `${e.client.host} просматривает «${cfg.name}».`),
          sound: false,
          actions: [{ id: 'block', title: T('Block', 'Заблокировать'), destructive: true }],
        })).catch(() => {});
      }
      devices();
      saveDevices();
      break;
    }
    case 'clients':
      saveDevices();
      break;
    case 'blocked':
      break;
    case 'error':
      log(T(`Error (${e.where}): ${e.message}`, `Ошибка (${e.where}): ${e.message}`), 'error');
      break;
    case 'stopped':
      log(T('Server stopped', 'Сервер остановлен'));
      break;
    default:
      break;
  }
  scheduleRender();
  scheduleStatusItem();
}

async function startServer() {
  if (rt.running || rt.busy || !caps.server) return;
  rt.busy = true;
  rt.error = '';
  render();
  try {
    if (!server) makeServer();
    await server.start();
    rt.running = true;
    rt.port = server.port;
    rt.addresses = server.addressList();
    // Закрытие окна прячет его, а сервер продолжает работать.
    Promise.resolve(epwa.setBackgroundMode?.(true)).catch(() => {});
  } catch (error) {
    rt.running = false;
    if (error?.code === 'E_DENIED') {
      rt.error = T('Pier wasn’t allowed to accept connections from the local network. To ask again, reset this app’s permissions in Pier Home and switch the server on.',
        'Pier не разрешили принимать подключения из локальной сети. Чтобы спросить снова, сбросьте разрешения этого приложения в Pier Home и включите сервер.');
    } else {
      rt.error = T(`The server couldn’t start: ${errorText(error)}`, `Сервер не запустился: ${errorText(error)}`);
    }
    log(rt.error, 'error');
  }
  rt.busy = false;
  render();
  updateStatusItem();
  updateMenu();
}

async function stopServer() {
  if (!rt.running || rt.busy) return;
  rt.busy = true;
  render();
  try { await server.stop(); } catch (error) { log(errorText(error), 'error'); }
  rt.running = false;
  rt.busy = false;
  render();
  updateStatusItem();
  updateMenu();
}

const toggleServer = () => (rt.running ? stopServer() : startServer());
const serverURL = () => (rt.addresses[0] && rt.port ? `http://${rt.addresses[0]}:${rt.port}` : '');

async function copyText(text) {
  try {
    if (epwa?.clipboard?.write) await epwa.clipboard.write([{ type: 'text/plain', data: text }]);
    else await navigator.clipboard.writeText(text);
    toast(T('Copied', 'Скопировано'));
  } catch { toast(T('Couldn’t copy', 'Не удалось скопировать'), 'error'); }
}

// ---------- Строка меню и меню приложения ----------
function statusLine() {
  if (!rt.running) return T('Media Server is off', 'Медиасервер выключен');
  const n = library.stats().items;
  const m = activeDevices().length;
  return T(`Serving ${fmtNum(n)} ${n === 1 ? 'item' : 'items'} to ${m} ${m === 1 ? 'device' : 'devices'}`,
    `Отдаёт ${fmtNum(n)} ${plural(n, 'запись', 'записи', 'записей')} на ${m} ${plural(m, 'устройство', 'устройства', 'устройств')}`);
}
let statusSig = '';
let statusTimer = 0;
function scheduleStatusItem() {
  if (statusTimer) return;
  statusTimer = setTimeout(() => { statusTimer = 0; updateStatusItem(); }, 1000);
}
function updateStatusItem() {
  if (!caps.statusItem || DEMO) return;
  const streams = server ? [...server.streams.values()] : [];
  const items = [
    { id: 'status', title: statusLine(), enabled: false },
    ...streams.slice(0, 3).map((s, i) => ({ id: `stream-${i}`, title: `▶ ${deviceLabel(s.host)}: ${s.title}`, enabled: false })),
    { separator: true },
    { id: 'toggle', title: rt.running ? T('Stop Server', 'Остановить сервер') : T('Start Server', 'Запустить сервер'), enabled: !rt.busy },
    { id: 'open', title: T('Open Media Server', 'Открыть Медиасервер') },
  ];
  const spec = { symbol: rt.running ? 'play.tv.fill' : 'play.tv', tooltip: `${cfg.name} — ${statusLine()}`, items };
  const sig = JSON.stringify(spec);
  if (sig === statusSig) return;
  statusSig = sig;
  Promise.resolve(epwa.setStatusItem(spec)).catch(() => {});
}

function updateMenu() {
  if (!epwa?.setMenu || DEMO) return;
  Promise.resolve(epwa.setMenu([{
    title: T('Server', 'Сервер'),
    items: [
      { id: 'toggle', title: rt.running ? T('Stop Server', 'Остановить сервер') : T('Start Server', 'Запустить сервер'), key: 'e', enabled: caps.server && !rt.busy },
      { separator: true },
      { id: 'addFolder', title: T('Share Folder…', 'Открыть доступ к папке…'), key: 'o' },
      { id: 'rescan', title: T('Rescan Library', 'Пересканировать медиатеку'), key: 'r', modifiers: ['cmd', 'shift'] },
      { separator: true },
      { id: 'copyAddress', title: T('Copy Server Address', 'Скопировать адрес сервера'), enabled: rt.running },
    ],
  }])).catch(() => {});
}

function runAction(id) {
  switch (id) {
    case 'toggle': toggleServer(); break;
    case 'open': Promise.resolve(epwa?.showWindow?.()).catch(() => {}); break;
    case 'addFolder': addFolders(); break;
    case 'rescan': scanAll(); break;
    case 'copyAddress': if (serverURL()) copyText(serverURL()); break;
    case 'settings': go('settings'); break;
    default: break;
  }
}

function setupPier() {
  if (!epwa) return;
  try {
    epwa.on?.('menu', ({ id }) => runAction(id));
    epwa.on?.('settings', () => runAction('settings'));
    epwa.on?.('fs-change', onFsChange);
    epwa.on?.('network-change', () => server?.networkChanged().then(() => { rt.addresses = server.addressList(); scheduleRender(); }));
    epwa.on?.('notification-action', ({ id, actionId }) => {
      const host = /^device-(.+)$/.exec(id || '')?.[1];
      if (host && actionId === 'block') setBlocked(host, true);
    });
    epwa.on?.('notification-click', () => { go('devices'); Promise.resolve(epwa.showWindow?.()).catch(() => {}); });
    // Окно снова видно — догоняем всё, что не рисовали в фоне.
    epwa.on?.('show', () => render());
    Promise.resolve(epwa.setSettingsHandling?.(true)).catch(() => {});
    Promise.resolve(epwa.net?.watchStatus?.()).catch(() => {});
  } catch { /* старый Pier без части моста */ }
}

// ---------- Отрисовка ----------
let renderTimer = 0;
function scheduleRender() {
  if (renderTimer) return;
  // Не requestAnimationFrame: в спрятанном окне WebKit его не вызывает вовсе.
  renderTimer = setTimeout(() => { renderTimer = 0; render(); }, 120);
}

function go(view) {
  ui.view = view;
  ui.renaming = false;
  render();
  bodyEl.scrollTop = 0;
}

const VIEWS = () => [
  { id: 'server', icon: 'server', title: T('Server', 'Сервер') },
  { id: 'library', icon: 'library', title: T('Library', 'Медиатека') },
  { id: 'devices', icon: 'devices', title: T('Devices', 'Устройства') },
  { id: 'activity', icon: 'activity', title: T('Activity', 'Журнал') },
  { id: 'settings', icon: 'settings', title: T('Settings', 'Настройки') },
];

function render() {
  if (!cfg || shellEl.hidden) return;
  if (document.hidden && !DEMO) return;
  renderSide();
  const view = VIEWS().find((v) => v.id === ui.view) || VIEWS()[0];
  const renderers = { server: renderServer, library: renderLibrary, devices: renderDevices, activity: renderActivity, settings: renderSettings };
  const focusedId = document.activeElement?.id;
  const scroll = bodyEl.scrollTop;
  barEl.replaceChildren(
    el('select', { class: 'viewSelect', 'aria-label': T('Section', 'Раздел'), onchange: (e) => go(e.target.value) },
      VIEWS().map((v) => el('option', { value: v.id, text: v.title, selected: v.id === view.id }))),
    el('h1', { class: 'main__title', text: view.title }),
    el('div', { class: 'main__tools' }, barTools(view.id)),
  );
  bodyEl.replaceChildren(el('div', { class: `view view--${view.id}` }, renderers[view.id]()));
  bodyEl.scrollTop = scroll;
  if (focusedId) document.getElementById(focusedId)?.focus();
}

function renderSide() {
  const stats = library.stats();
  const devs = devices().length;
  const counts = { library: stats.items ? fmtNum(stats.items) : '', devices: devs ? String(devs) : '' };
  sideEl.replaceChildren(
    el('nav', { class: 'side__nav' }, VIEWS().map((v) => el('button', {
      class: 'nav', type: 'button', 'aria-current': ui.view === v.id ? 'true' : 'false', onclick: () => go(v.id),
    }, [
      v.id === 'server' ? el('span', { class: `dot${rt.running ? ' dot--on' : ''}`, 'aria-hidden': 'true' }) : icon(v.icon, 17),
      el('span', { class: 'nav__label', text: v.title }),
      counts[v.id] ? el('span', { class: 'nav__count', text: counts[v.id] }) : null,
    ]))),
    el('div', { class: 'side__foot' }, [
      el('span', { class: 'side__state', text: statusLine() }),
    ]),
  );
}

function barTools(view) {
  if (view === 'library' && caps.pier) {
    return [el('button', { class: 'btn btn--small', type: 'button', onclick: () => scanAll(), disabled: !cfg.folders.length, title: T('Rescan all folders', 'Пересканировать все папки') }, [icon('refresh', 15), T('Rescan', 'Обновить')]),
      el('button', { class: 'btn btn--small btn--primary', type: 'button', onclick: addFolders }, [icon('plus', 15), T('Share Folder…', 'Добавить папку…')])];
  }
  if (view === 'activity' && rt.log.length) {
    return [el('button', { class: 'btn btn--small', type: 'button', onclick: () => { rt.log = []; render(); } }, T('Clear', 'Очистить'))];
  }
  return [];
}

// ----- Сервер -----
function renderServer() {
  const stats = library.stats();
  const url = serverURL();
  const streams = server ? [...server.streams.values()] : demoStreams;
  const parts = [];
  parts.push(el('section', { class: 'hero', dataset: { on: rt.running ? '1' : '0', busy: rt.busy ? '1' : '0' } }, [
    el('div', { class: 'dial' }, [
      el('span', { class: 'wave', 'aria-hidden': 'true' }), el('span', { class: 'wave wave--2', 'aria-hidden': 'true' }), el('span', { class: 'wave wave--3', 'aria-hidden': 'true' }),
      el('button', {
        class: 'power', type: 'button', id: 'power', role: 'switch', 'aria-checked': rt.running ? 'true' : 'false',
        'aria-label': rt.running ? T('Stop the server', 'Остановить сервер') : T('Start the server', 'Запустить сервер'),
        disabled: rt.busy || !caps.server, onclick: toggleServer,
      }, [icon('power', 34)]),
    ]),
    el('div', { class: 'hero__text' }, [
      ui.renaming ? renameField() : el('h2', { class: 'hero__name' }, [
        el('span', { text: cfg.name }),
        el('button', { class: 'iconBtn', type: 'button', 'aria-label': T('Rename server', 'Переименовать сервер'), onclick: () => { ui.renaming = true; render(); document.getElementById('rename')?.select(); } }, [icon('edit', 15)]),
      ]),
      el('p', { class: 'hero__state', text: rt.busy ? (rt.running ? T('Stopping…', 'Останавливается…') : T('Starting…', 'Запускается…'))
        : rt.running ? T('On. TVs and players on your network see it under this name.', 'Включён. Телевизоры и плееры в вашей сети видят его под этим именем.')
          : T('Off. Switch it on to share your media on the local network.', 'Выключен. Включите, чтобы открыть медиатеку для локальной сети.') }),
      rt.running && url ? el('p', { class: 'hero__addr' }, [
        el('code', { text: url }),
        el('button', { class: 'iconBtn', type: 'button', 'aria-label': T('Copy address', 'Скопировать адрес'), onclick: () => copyText(url) }, [icon('copy', 15)]),
      ]) : null,
    ]),
  ]));
  if (rt.error) parts.push(el('p', { class: 'banner banner--error', role: 'alert', text: rt.error }));
  if (!cfg.folders.length) {
    parts.push(el('div', { class: 'blank' }, [
      el('p', { class: 'blank__title', text: T('Nothing is shared yet', 'Пока ничего не открыто') }),
      el('p', { class: 'blank__text', text: T('Choose the folders with your movies, music and photos. Files stay where they are; Media Server only reads them.', 'Выберите папки с фильмами, музыкой и фото. Файлы остаются на месте — Медиасервер только читает их.') }),
      caps.pier ? el('button', { class: 'btn btn--primary', type: 'button', onclick: addFolders }, [icon('plus', 15), T('Share Folder…', 'Добавить папку…')]) : null,
    ]));
  } else {
    parts.push(librarySpread(stats));
  }
  // Сейчас играет
  parts.push(el('h3', { class: 'section', text: T('Playing now', 'Сейчас играет') }));
  if (streams.length) {
    parts.push(el('ul', { class: 'list' }, streams.map((s) => {
      const share = s.size ? Math.min(1, (s.start + s.sent) / s.size) : 0;
      return el('li', { class: 'line line--stream' }, [
        el('span', { class: `kind kind--${s.kind}`, 'aria-hidden': 'true' }, [icon(s.kind === 'audio' ? 'music' : s.kind === 'image' ? 'photo' : 'film', 16)]),
        el('div', { class: 'line__main' }, [
          el('span', { class: 'line__title', text: s.title }),
          el('span', { class: 'line__sub', text: deviceLabel(s.host) }),
        ]),
        el('div', { class: 'meter', role: 'img', 'aria-label': `${Math.round(share * 100)}%` }, [el('i', { style: `width:${(share * 100).toFixed(1)}%` })]),
      ]);
    })));
  } else {
    parts.push(el('p', { class: 'hint', text: rt.running
      ? T(`Nothing is playing. On the TV, open the list of sources or media servers and choose “${cfg.name}”.`, `Ничего не играет. Откройте на телевизоре список источников или медиасерверов и выберите «${cfg.name}».`)
      : T('When a TV plays something from your library, it shows up here.', 'Когда телевизор что-нибудь воспроизводит из медиатеки, это видно здесь.') }));
  }
  // Устройства рядом
  const recent = devices().slice(0, 4);
  if (recent.length) {
    parts.push(el('h3', { class: 'section' }, [T('Devices', 'Устройства'), el('button', { class: 'linkBtn', type: 'button', onclick: () => go('devices'), text: T('Show All', 'Все') })]));
    parts.push(el('div', { class: 'chips' }, recent.map((d) => el('span', { class: `chip${cfg.blocked.includes(d.host) ? ' chip--blocked' : ''}` }, [icon(deviceIcon(d), 15), cfg.deviceNames[d.host] || d.name || d.host]))));
  }
  return parts;
}

function renameField() {
  const input = el('input', { class: 'field__input hero__input', id: 'rename', value: cfg.name, maxlength: '64', 'aria-label': T('Server name', 'Имя сервера') });
  const done = (save) => {
    if (!ui.renaming) return;
    ui.renaming = false;
    const name = input.value.trim();
    if (save && name && name !== cfg.name) {
      cfg.name = name;
      saveConfig();
      server?.renamed();
      updateStatusItem();
      log(T(`Renamed to “${name}”`, `Новое имя — «${name}»`));
    }
    render();
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); });
  input.addEventListener('blur', () => done(true));
  return el('div', { class: 'hero__rename' }, [input]);
}

function librarySpread(stats) {
  const kinds = [
    { k: 'video', n: stats.video, label: T('Video', 'Видео'), icon: 'film' },
    { k: 'audio', n: stats.audio, label: T('Music', 'Музыка'), icon: 'music' },
    { k: 'image', n: stats.image, label: T('Photos', 'Фото'), icon: 'photo' },
  ];
  const total = Math.max(1, stats.video + stats.audio + stats.image);
  const scanning = [...rt.folders.values()].some((f) => f.status === 'scanning');
  return el('section', { class: 'spread', 'aria-label': T('Library', 'Медиатека') }, [
    el('div', { class: 'spread__bar', 'aria-hidden': 'true' }, kinds.filter((x) => x.n).map((x) => el('i', { class: `seg--${x.k}`, style: `flex-grow:${x.n / total}` }))),
    el('dl', { class: 'spread__legend' }, kinds.map((x) => el('div', { class: `legend legend--${x.k}` }, [
      el('dt', {}, [icon(x.icon, 15), x.label]),
      el('dd', { text: fmtNum(x.n) }),
    ]))),
    el('p', { class: 'spread__note', text: scanning ? T('Scanning folders…', 'Папки сканируются…')
      : T(`${fmtBytes(stats.size)} in ${stats.folders} ${stats.folders === 1 ? 'folder' : 'folders'}`, `${fmtBytes(stats.size)} в ${stats.folders} ${plural(stats.folders, 'папке', 'папках', 'папках')}`) }),
  ]);
}

// ----- Медиатека -----
function renderLibrary() {
  const parts = [];
  if (!cfg.folders.length) {
    parts.push(el('div', { class: 'blank' }, [
      el('p', { class: 'blank__title', text: T('Share a folder to get started', 'Добавьте папку, чтобы начать') }),
      el('p', { class: 'blank__text', text: T('Movies, TV shows, music and photos inside it (and its subfolders) appear on your TVs. Videos, music and photos are sorted into their own sections automatically.', 'Фильмы, сериалы, музыка и фото из неё (и из вложенных папок) появятся на телевизорах. Видео, музыка и фото сами разложатся по разделам.') }),
      caps.pier ? el('button', { class: 'btn btn--primary', type: 'button', onclick: addFolders }, [icon('plus', 15), T('Share Folder…', 'Добавить папку…')]) : null,
    ]));
    return parts;
  }
  parts.push(el('ul', { class: 'list' }, cfg.folders.map((f) => {
    const st = folderState(f.path);
    const s = library.rootStats(f.path);
    const counts = [
      s.video && `${fmtNum(s.video)} ${T(s.video === 1 ? 'video' : 'videos', plural(s.video, 'видео', 'видео', 'видео'))}`,
      s.audio && `${fmtNum(s.audio)} ${T(s.audio === 1 ? 'track' : 'tracks', plural(s.audio, 'трек', 'трека', 'треков'))}`,
      s.image && `${fmtNum(s.image)} ${T(s.image === 1 ? 'photo' : 'photos', plural(s.image, 'фото', 'фото', 'фото'))}`,
    ].filter(Boolean);
    const sub = st.status === 'scanning' ? T(`Scanning… ${fmtNum(st.scanned)} found`, `Сканируется… найдено ${fmtNum(st.scanned)}`)
      : st.status === 'lost' ? T('No access. Remove the folder and share it again.', 'Нет доступа. Уберите папку и добавьте её снова.')
        : st.status === 'error' ? st.error
          : counts.length ? `${counts.join(', ')} · ${fmtBytes(s.size)}` : T('No media found', 'Медиафайлов нет');
    return el('li', { class: `line line--folder${st.status === 'lost' || st.status === 'error' ? ' line--bad' : ''}` }, [
      el('span', { class: 'kind kind--folder', 'aria-hidden': 'true' }, [icon('library', 17)]),
      el('div', { class: 'line__main' }, [
        el('span', { class: 'line__title', text: f.name }),
        el('span', { class: 'line__path', text: f.path, title: f.path }),
        el('span', { class: 'line__sub', text: sub }),
        st.truncated ? el('span', { class: 'line__sub line__sub--warn', text: T('Only the first 200,000 files are shared.', 'Открыты только первые 200 000 файлов.') }) : null,
      ]),
      el('div', { class: 'line__actions' }, [
        el('button', { class: 'iconBtn', type: 'button', 'aria-label': T('Show in Finder', 'Показать в Finder'), title: realMac ? T('Show in Finder', 'Показать в Finder') : T('Show folder', 'Показать папку'), onclick: () => Promise.resolve(epwa?.fs?.reveal?.(handleOf(f), '')).catch(() => {}) }, [icon('open', 16)]),
        el('button', { class: 'iconBtn', type: 'button', 'aria-label': T('Rescan', 'Пересканировать'), title: T('Rescan', 'Пересканировать'), disabled: st.status === 'scanning', onclick: () => scanFolder(f) }, [icon('refresh', 16)]),
        el('button', { class: 'iconBtn iconBtn--danger', type: 'button', 'aria-label': T('Stop sharing', 'Закрыть доступ'), title: T('Stop sharing', 'Закрыть доступ'), onclick: () => removeFolder(f) }, [icon('trash', 16)]),
      ]),
    ]);
  })));
  // Как это выглядит на телевизоре
  const stats = library.stats();
  parts.push(el('h3', { class: 'section', text: T('On the TV', 'На телевизоре') }));
  parts.push(el('div', { class: 'tvtree' }, [
    el('div', { class: 'tvtree__head' }, [icon('tv', 16), cfg.name]),
    el('ul', {}, [
      [T('Video', 'Видео'), T(`${fmtNum(stats.video)} ${stats.video === 1 ? 'video' : 'videos'}`, `${fmtNum(stats.video)} видео`)],
      [T('Music', 'Музыка'), T(`All Tracks and ${library.albumLists.audio.length} albums by folder`, `«Все треки» и альбомы по папкам: ${library.albumLists.audio.length}`)],
      [T('Photos', 'Фото'), T(`All Photos and ${library.albumLists.image.length} albums by folder`, `«Все фото» и альбомы по папкам: ${library.albumLists.image.length}`)],
      [T('Folders', 'Папки'), T('Your shared folders as they are', 'Общие папки как есть')],
    ].map(([a, b]) => el('li', {}, [el('b', { text: a }), el('span', { text: b })]))),
  ]));
  parts.push(el('p', { class: 'hint', text: T('Changes in shared folders are picked up automatically. Subtitles next to a video with the same name (film.srt) are offered to Samsung and LG TVs.',
    'Изменения в общих папках подхватываются сами. Субтитры рядом с видео с тем же именем (film.srt) предлагаются телевизорам Samsung и LG.') }));
  return parts;
}

// ----- Устройства -----
function setBlocked(host, blocked) {
  cfg.blocked = cfg.blocked.filter((h) => h !== host);
  if (blocked) cfg.blocked.push(host);
  saveConfig();
  if (blocked && server) {
    for (const conn of [...server.connections.values()]) if (conn.host === host) server.closeConn(conn);
  }
  log(blocked ? T(`Blocked ${deviceLabel(host)}`, `${deviceLabel(host)}: доступ закрыт`) : T(`Unblocked ${deviceLabel(host)}`, `${deviceLabel(host)}: доступ открыт`));
  render();
}

async function renameDevice(d) {
  const current = cfg.deviceNames[d.host] || d.name || '';
  const name = epwa?.dialog?.prompt
    ? await epwa.dialog.prompt({ title: T('Device name', 'Имя устройства'), message: d.host, defaultValue: current }).catch(() => null)
    : prompt(T('Device name', 'Имя устройства'), current);
  if (name == null) return;
  if (name.trim()) cfg.deviceNames[d.host] = name.trim();
  else delete cfg.deviceNames[d.host];
  saveConfig();
  render();
}

function forgetDevice(d) {
  rt.known.delete(d.host);
  server?.clients.delete(d.host);
  delete cfg.deviceNames[d.host];
  saveConfig();
  saveDevices();
  render();
}

function renderDevices() {
  const list = devices();
  if (!list.length) {
    return [el('div', { class: 'blank' }, [
      el('p', { class: 'blank__title', text: T('No devices yet', 'Устройств пока нет') }),
      el('p', { class: 'blank__text', text: rt.running
        ? T('TVs, consoles and players appear here once they open the server. Most TVs list it under Sources, Media or Home network.', 'Телевизоры, приставки и плееры появятся здесь, когда откроют сервер. Обычно он в разделе «Источники», «Медиа» или «Домашняя сеть».')
        : T('Switch the server on, then open it from a TV or a player like VLC.', 'Включите сервер и откройте его с телевизора или в плеере вроде VLC.') }),
    ])];
  }
  const streaming = new Set((server ? [...server.streams.values()] : demoStreams).map((s) => s.host));
  const active = new Set(activeDevices().map((c) => c.host));
  return [el('ul', { class: 'list' }, list.map((d) => {
    const blocked = cfg.blocked.includes(d.host);
    const state = blocked ? T('Blocked', 'Заблокировано') : streaming.has(d.host) ? T('Playing', 'Воспроизводит') : active.has(d.host) ? T('Connected', 'На связи') : fmtAgo(d.lastSeen);
    return el('li', { class: `line line--device${blocked ? ' line--blocked' : ''}` }, [
      el('span', { class: `kind kind--device${streaming.has(d.host) ? ' is-live' : ''}`, 'aria-hidden': 'true' }, [icon(deviceIcon(d), 18)]),
      el('div', { class: 'line__main' }, [
        el('span', { class: 'line__title', text: cfg.deviceNames[d.host] || d.name || T('Unknown device', 'Неизвестное устройство') }),
        el('span', { class: 'line__sub' }, [el('code', { text: d.host }), d.bytes ? ` · ${T('sent', 'отдано')} ${fmtBytes(d.bytes)}` : '']),
        d.ua ? el('span', { class: 'line__path', text: d.ua, title: d.ua }) : null,
      ]),
      el('span', { class: `state${blocked ? ' state--blocked' : streaming.has(d.host) ? ' state--live' : ''}`, text: state }),
      el('div', { class: 'line__actions' }, [
        el('button', { class: 'iconBtn', type: 'button', 'aria-label': T('Rename', 'Переименовать'), title: T('Rename', 'Переименовать'), onclick: () => renameDevice(d) }, [icon('edit', 16)]),
        el('button', { class: `iconBtn${blocked ? ' iconBtn--on' : ''}`, type: 'button', 'aria-pressed': blocked ? 'true' : 'false', 'aria-label': blocked ? T('Unblock', 'Разблокировать') : T('Block', 'Заблокировать'), title: blocked ? T('Unblock', 'Разблокировать') : T('Block', 'Заблокировать'), onclick: () => setBlocked(d.host, !blocked) }, [icon('block', 16)]),
        el('button', { class: 'iconBtn iconBtn--danger', type: 'button', 'aria-label': T('Forget', 'Забыть'), title: T('Forget', 'Забыть'), onclick: () => forgetDevice(d) }, [icon('trash', 16)]),
      ]),
    ]);
  })), el('p', { class: 'hint', text: T('A blocked device gets no answer to its searches and its connections are closed. Devices are told apart by IP address.', 'Заблокированное устройство не получает ответа на поиск, а его подключения закрываются. Устройства различаются по IP-адресу.') })];
}

// ----- Журнал -----
function renderActivity() {
  if (!rt.log.length) {
    return [el('div', { class: 'blank' }, [
      el('p', { class: 'blank__title', text: T('Nothing has happened yet', 'Пока ничего не произошло') }),
      el('p', { class: 'blank__text', text: T('Searches, browsing and playback from your devices are listed here while the app is running.', 'Здесь видно, как устройства ищут сервер, листают медиатеку и воспроизводят файлы, пока приложение работает.') }),
    ])];
  }
  return [el('ol', { class: 'log' }, rt.log.map((entry) => el('li', { class: `log__row log__row--${entry.level}` }, [
    el('time', { text: fmtTime(entry.at), datetime: new Date(entry.at).toISOString() }),
    el('span', { text: entry.text }),
  ])))];
}

// ----- Настройки -----
function setting({ title, sub, control, stack = false }) {
  return el('div', { class: `set${stack ? ' set--stack' : ''}` }, [
    el('div', { class: 'set__text' }, [el('span', { class: 'set__title', text: title }), sub ? el('span', { class: 'set__sub', text: sub }) : null]),
    control,
  ]);
}
function toggle(id, checked, onchange, disabled = false) {
  return el('input', { type: 'checkbox', role: 'switch', class: 'switch', id, checked, disabled, onchange: (e) => onchange(e.target.checked) });
}

function renderSettings() {
  const name = el('input', { class: 'field__input', id: 'set-name', value: cfg.name, maxlength: '64', onchange: (e) => {
    const v = e.target.value.trim();
    if (!v) { e.target.value = cfg.name; return; }
    cfg.name = v; saveConfig(); server?.renamed(); updateStatusItem();
  } });
  const port = el('input', { class: 'field__input field__input--num', id: 'set-port', type: 'number', min: '0', max: '65535', value: String(cfg.port), onchange: (e) => {
    const v = Number(e.target.value);
    if (!Number.isInteger(v) || v < 0 || v > 65535 || (v > 0 && v < 1024)) { e.target.value = String(cfg.port); toast(T('Use 0 or a port from 1024 to 65535', 'Укажите 0 или порт от 1024 до 65535'), 'error'); return; }
    cfg.port = v; saveConfig();
    if (rt.running) toast(T('The new port is used after the server restarts', 'Новый порт заработает после перезапуска сервера'));
  } });
  const groups = [];
  groups.push(el('section', { class: 'card' }, [
    setting({ title: T('Server name', 'Имя сервера'), sub: T('What TVs show in their list of sources.', 'Так сервер называется в списке источников телевизора.'), control: name, stack: true }),
    setting({ title: T('Port', 'Порт'), sub: T('8200 by default; 0 picks any free port. A fixed port helps TVs that remember servers.', 'По умолчанию 8200; 0 — любой свободный. Постоянный порт удобнее телевизорам, которые запоминают серверы.'), control: port }),
    setting({ title: T('Start serving when the app opens', 'Включать сервер при запуске'), control: toggle('set-auto', cfg.autoStart, (v) => { cfg.autoStart = v; saveConfig(); }) }),
    setting({ title: T('Notify about new devices', 'Сообщать о новых устройствах'), sub: T('The first time a device opens the server, with a button to block it.', 'Когда устройство впервые открывает сервер, — с кнопкой «Заблокировать».'), control: toggle('set-notify', cfg.notifyNew, (v) => { cfg.notifyNew = v; saveConfig(); }, !caps.notifications && !DEMO) }),
  ]));
  const bgSub = T('Closing the window keeps the server running; the menu bar icon brings it back or stops it.', 'Закрытие окна не останавливает сервер; значок в строке меню возвращает окно или выключает сервер.');
  groups.push(el('h3', { class: 'section', text: T('In the background', 'В фоне') }));
  groups.push(el('section', { class: 'card' }, [
    setting({ title: T('Keep serving with the window closed', 'Работать с закрытым окном'), sub: bgSub, control: el('span', { class: 'set__value', text: T('Always', 'Всегда') }) }),
    (caps.delivery || DEMO) && realMac ? setting({
      title: T('Keep serving after Quit and start at login', 'Работать после выхода и запускаться при входе'),
      sub: T('⌘Q hides the app instead of quitting, and it starts hidden when you log in. Costs some battery and memory.', '⌘Q прячет приложение вместо выхода, а при входе в систему оно запускается скрытым. Это немного батареи и памяти.'),
      control: toggle('set-delivery', !!delivery?.enabled, setDelivery),
    }) : null,
  ]));
  groups.push(el('h3', { class: 'section', text: T('Language', 'Язык') }));
  groups.push(el('section', { class: 'card' }, [
    setting({ title: T('Interface language', 'Язык интерфейса'), sub: T('Section names on the TV follow it after a restart.', 'Названия разделов на телевизоре следуют ему после перезапуска.'), control: el('select', { id: 'set-lang', onchange: (e) => { prefs.set('lang', e.target.value); location.reload(); } }, [
      el('option', { value: 'en', text: 'English', selected: lang === 'en' }), el('option', { value: 'ru', text: 'Русский', selected: lang === 'ru' }),
    ]) }),
  ]));
  groups.push(el('p', { class: 'hint' }, [T('Server ID: ', 'Идентификатор сервера: '), el('code', { text: `uuid:${cfg.uuid}` })]));
  return groups;
}

async function setDelivery(on) {
  try {
    delivery = await epwa.app.setBackgroundDelivery(on);
  } catch (error) {
    toast(error?.code === 'E_DENIED' ? T('Not allowed. You can reset this in Pier Home.', 'Не разрешено. Это можно сбросить в Pier Home.') : errorText(error), 'error');
    delivery = await epwa.app.getBackgroundDelivery().catch(() => delivery);
  }
  render();
}

// ---------- Без Pier ----------
function showGate(kind) {
  $('loading').hidden = true;
  shellEl.hidden = true;
  gateEl.hidden = false;
  const installable = canInstallApp();
  const card = kind === 'update'
    ? [
      el('h1', { class: 'gate__title', text: T('Update Pier to use Media Server', 'Обновите Pier для Медиасервера') }),
      el('p', { class: 'gate__text', text: T('Media Server needs Pier 0.9.3 or newer: it relies on network features added there (joining the SSDP group that TVs search, and streaming files straight from disk). Update Pier, then open this app again.',
        'Медиасерверу нужен Pier 0.9.3 или новее: в нём появились нужные сетевые возможности — вступление в группу SSDP, где телевизоры ищут серверы, и отдача файлов прямо с диска. Обновите Pier и откройте приложение снова.') }),
      el('a', { class: 'btn btn--primary btn--wide', href: PIER_RELEASES, target: '_blank', rel: 'noopener', text: T('Get the Latest Pier', 'Скачать новый Pier') }),
    ]
    : [
      el('h1', { class: 'gate__title', text: T('Media Server runs in Pier', 'Медиасервер работает в Pier') }),
      el('p', { class: 'gate__text', text: T('A web page can’t accept connections from your TV. Pier, a small desktop app for web apps, can: it lets Media Server share the folders you choose with TVs, consoles and players on your home network over DLNA/UPnP.',
        'Веб-страница не может принимать подключения от телевизора. Pier — небольшое настольное приложение для веб-приложений — может: с ним Медиасервер открывает выбранные вами папки телевизорам, приставкам и плеерам в домашней сети по DLNA/UPnP.') }),
      el('ul', { class: 'gate__list' }, [
        el('li', { text: T('Movies, music and photos on any DLNA TV: Samsung, LG, Sony, Philips and others', 'Фильмы, музыка и фото на любом телевизоре с DLNA: Samsung, LG, Sony, Philips и других') }),
        el('li', { text: T('Seeking, subtitles, folders and sections for video, music and photos', 'Перемотка, субтитры, папки и разделы для видео, музыки и фото') }),
        el('li', { text: T('Files stay on your computer and never leave your network', 'Файлы остаются на компьютере и не выходят за пределы вашей сети') }),
      ]),
      installable
        ? el('button', { class: 'btn btn--primary btn--wide', type: 'button', text: T('Open in Pier', 'Открыть в Pier'),
          onclick: () => launchApp({ manifest: MANIFEST_URL, onMissing: () => toast(T('Pier didn’t answer. Is it installed?', 'Pier не ответил. Он установлен?'), 'error') }) })
        : null,
      el('a', { class: `btn ${installable ? '' : 'btn--primary '}btn--wide`, href: PIER_DOWNLOAD_URL, text: T('Get Pier', 'Скачать Pier') }),
      el('p', { class: 'gate__small' }, [el('a', { href: '../', text: T('More apps for Pier', 'Другие приложения для Pier') })]),
    ];
  gateEl.replaceChildren(
    el('div', { class: 'gate__drag', 'aria-hidden': 'true' }),
    el('div', { class: 'gate__card' }, [el('img', { class: 'gate__icon', src: 'icon-192.png', alt: '', width: '84', height: '84' }), ...card]),
  );
}

// ---------- Офлайн: сервис-воркер и кэш своих файлов ----------
async function setupOffline() {
  if (DEMO || !('serviceWorker' in navigator) || !window.caches) return;
  if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
  try {
    await navigator.serviceWorker.register('sw.js', { scope: './' });
    const cache = await caches.open('media-server-v1');
    const urls = new Set([new URL('./', location.href).href]);
    for (const entry of performance.getEntriesByType('resource')) {
      const url = new URL(entry.name);
      if (url.origin === location.origin && /\.(js|css|png|webmanifest)$/.test(url.pathname)) urls.add(url.href);
    }
    // Иконки для телевизоров запрашивает сервер, а не страница, — кладём их явно.
    for (const name of ['manifest.webmanifest', 'icon-192.png', 'dlna-120.png', 'dlna-48.png']) urls.add(new URL(name, location.href).href);
    await Promise.all([...urls].map((url) => cache.add(new Request(url, { cache: 'reload' })).catch(() => {})));
    for (const request of await cache.keys()) {
      if (/[?&]v=/.test(request.url) && !urls.has(request.url)) await cache.delete(request);
    }
  } catch { /* офлайн-режим — приятное дополнение */ }
}

// ---------- Демо (скриншоты: ?demo, ?demo=off, ?view=library|devices|activity|settings) ----------
let demoStreams = [];
let demoActive = [];
function startDemo() {
  const now = Date.now();
  const mk = (rel, size) => ({ rel, size, modified: now - Math.floor(Math.random() * 3e10) });
  // Всё выдуманное: названия, альбомы, поездки.
  const movies = ['A Quiet Harbour (2019).mkv', 'Glass Orchard (2023).mkv', 'Night Ferry to Tallinn (2021).mp4', 'Paper Lanterns (2018).mp4', 'The Cartographer (2024).mkv', 'Under the Pines (2016).mp4', 'Winter Light Hotel (2022).mkv', 'Saltwater Kids (2020).mkv'];
  const files = [];
  movies.forEach((m, i) => files.push(mk(`Movies/${m}`, 4.2e9 + i * 6.1e8)));
  for (let s = 1; s <= 2; s++) for (let e = 1; e <= 9; e++) files.push(mk(`TV Shows/Signal Hill/Season ${s}/Signal Hill S0${s}E0${e}.mkv`, 1.9e9));
  for (let e = 1; e <= 8; e++) files.push(mk(`TV Shows/The Lodge/Season 1/The Lodge S01E0${e}.mp4`, 2.3e9));
  const albums = {
    'Lowland Choir/Harbour Lights': ['Harbour Lights', 'Fog Signal', 'Tide Tables', 'Lantern Room', 'Undertow', 'Breakwater', 'Last Ferry', 'Salt'],
    'Mira Sand/Slow Weather': ['Slow Weather', 'Thermals', 'Paper Sky', 'Low Front', 'Cirrus', 'Hail Song', 'Clearing'],
    'The Orchard Tapes/Second Bloom': ['Second Bloom', 'Grafting', 'Cider House', 'Pollen', 'Windfall', 'Late Frost', 'Pruning Song', 'Root Cellar', 'Orchard Lights'],
    'Kesha Vale/Night Bus': ['Night Bus', 'Terminal', 'Neon Rain', 'Ticket', 'Overpass', 'Last Stop'],
    'Juniper & Rail/Northbound': ['Northbound', 'Junction', 'Signal Box', 'Coal Smoke', 'Viaduct', 'Siding', 'Halt', 'Platform 9'],
  };
  for (const [album, tracks] of Object.entries(albums)) tracks.forEach((t, i) => files.push(mk(`Music/${album}/${String(i + 1).padStart(2, '0')} ${t}.flac`, 3.2e7)));
  for (const [trip, n] of Object.entries({ '2024 Lisbon': 84, '2025 Iceland': 126, '2025 Summer house': 58, 'Family': 112 })) for (let p = 1; p <= n; p++) files.push(mk(`Photos/${trip}/IMG_${4000 + p}.jpg`, 4.1e6));
  cfg.folders = [{ id: 'demo1', path: '/Users/alex/Movies', name: 'Movies' }, { id: 'demo2', path: '/Users/alex/Music', name: 'Music' }, { id: 'demo3', path: '/Users/alex/Pictures', name: 'Pictures' }];
  library.setRoot({ key: '/Users/alex/Movies', name: 'Movies', handle: {} }, files.filter((f) => /^(Movies|TV Shows)\//.test(f.rel)));
  library.setRoot({ key: '/Users/alex/Music', name: 'Music', handle: {} }, files.filter((f) => f.rel.startsWith('Music/')));
  library.setRoot({ key: '/Users/alex/Pictures', name: 'Pictures', handle: {} }, files.filter((f) => f.rel.startsWith('Photos/')));
  if (params.get('scan') === '1') { folderState('/Users/alex/Pictures').status = 'scanning'; folderState('/Users/alex/Pictures').scanned = 312; }
  const on = params.get('demo') !== 'off';
  rt.running = on;
  rt.port = 8200;
  rt.addresses = ['192.168.1.20'];
  cfg.name = T('Living Room Mac', 'Мак в гостиной');
  cfg.deviceNames = { '192.168.1.41': T('Living Room TV', 'Телевизор в гостиной') };
  cfg.blocked = ['192.168.1.77'];
  const ago = (m) => now - m * 60_000;
  const known = [
    { host: '192.168.1.41', name: 'Samsung TV', ua: 'SEC_HHP_[TV] Samsung Q80 Series (55)/1.0 UPnP/1.0', lastSeen: ago(0), bytes: 18.4e9 },
    { host: '192.168.1.57', name: 'PlayStation', ua: 'PS5/1.0 UPnP/1.0', lastSeen: ago(3), bytes: 2.1e9 },
    { host: '192.168.1.63', name: 'VLC', ua: 'VLC/3.0.21 LibVLC/3.0.21', lastSeen: ago(1), bytes: 6.2e8 },
    { host: '192.168.1.35', name: 'LG TV', ua: 'Linux/4.4 UPnP/1.0 LGE WebOS TV', lastSeen: ago(60 * 26), bytes: 9.7e9 },
    { host: '192.168.1.77', name: '', ua: 'Platinum/1.0.5', lastSeen: ago(60 * 50), bytes: 0 },
  ];
  for (const d of known) rt.known.set(d.host, { firstSeen: ago(60 * 24 * 30), requests: 10, ...d });
  if (on) {
    demoActive = ['192.168.1.41', '192.168.1.57', '192.168.1.63'];
    demoStreams = [
      { host: '192.168.1.41', title: 'The Cartographer (2024)', kind: 'video', start: 0, sent: 2.3e9, size: 4.2e9 },
      { host: '192.168.1.63', title: '03 Tide Tables', kind: 'audio', start: 0, sent: 2.1e7, size: 3.2e7 },
    ];
  }
  const lines = [
    [42, T('Server started on port 8200', 'Сервер запущен на порту 8200')],
    [41, T('Living Room TV is looking for media servers', 'Телевизор в гостиной ищет медиасерверы')],
    [40, T('Living Room TV opened “Home”', 'Телевизор в гостиной открывает «Главная»')],
    [39, T('Living Room TV opened “Video”', 'Телевизор в гостиной открывает «Видео»'), 'info'],
    [38, T('Living Room TV is playing “The Cartographer (2024)”', 'Телевизор в гостиной воспроизводит «The Cartographer (2024)»'), 'play'],
    [26, T('New device: VLC (192.168.1.63)', 'Новое устройство: VLC (192.168.1.63)'), 'device'],
    [25, T('VLC opened “Music”', 'VLC открывает «Музыка»')],
    [24, T('VLC is playing “03 Tide Tables”', 'VLC воспроизводит «03 Tide Tables»'), 'play'],
    [12, T('Library updated: Photos/2025 Iceland', 'Медиатека обновлена: Photos/2025 Iceland')],
    [4, T('PlayStation opened “Photos”', 'PlayStation открывает «Фото»')],
    [3, T('PlayStation opened “2025 Iceland”', 'PlayStation открывает «2025 Iceland»')],
  ];
  for (const [m, text, level] of lines) rt.log.unshift({ at: now - m * 60_000, text, level: level || 'info' });
  delivery = { enabled: true };
  if (!on) demoStreams = [];
  caps.pier = true;
  caps.server = true;
}

// ---------- Запуск ----------
async function start() {
  root.lang = lang;
  document.title = T('Media Server', 'Медиасервер');
  const forced = params.get('state');
  if (!DEMO && (!epwa || forced === 'browser')) { showGate('browser'); return; }
  if (!DEMO && (!caps.server || forced === 'update')) { showGate('update'); return; }
  if (DEMO && forced) { showGate(forced === 'update' ? 'update' : 'browser'); return; }
  await loadConfig();
  if (DEMO) startDemo();
  else loadDevices();
  $('loading').hidden = true;
  shellEl.hidden = false;
  render();
  if (DEMO) return;
  setupPier();
  updateMenu();
  updateStatusItem();
  if (caps.delivery) delivery = await epwa.app.getBackgroundDelivery().catch(() => null);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) render(); });
  makeServer();
  // Сначала сервер, потом обход: телевизоры видят сервер сразу, медиатека дополняется.
  // Первый запуск без папок — не спрашиваем про локальную сеть, пока нечего раздавать.
  if (cfg.autoStart && cfg.folders.length) await startServer();
  await scanAll();
  // Раз в час — полный обход: слежение не видит вложенные папки глубже лимита.
  setInterval(() => { if (rt.running) scanAll(); }, 60 * 60_000);
  setInterval(() => { scheduleStatusItem(); if (ui.view === 'devices') scheduleRender(); }, 30_000);
}

start();
setupOffline();
