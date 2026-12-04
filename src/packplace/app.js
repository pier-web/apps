// Packplace — интерфейс рабочего места. Ядро (engine.js и др.) и модуль FBS
// (marketplace.js, workflows.js) живут без DOM; здесь — сборка рабочего места:
// хранилище, координатор, устройства, вход операторов, экран оператора,
// консоль старшего и администратора, эмуляторы.
//
// Правило экрана оператора (ТЗ 5.1): одна инструкция крупно, состояние ещё и
// цветом фона, звук по результату проверки. Штатная сборка — без мыши и
// клавиатуры: всё, что оператору нужно, делается сканером.

import { createEngine, lastSnapshot } from './engine.js';
import { validateDefinition } from './validate.js';
import { openJournal, verifyChain } from './journal.js';
import { memoryStore, pierStore, idbStore } from './store.js';
import { openCoordinator, urgentOrders, URGENT_HOURS } from './coordinator.js';
import { openRemoteCoordinator, httpTransport } from './remote.js';
import { registry, labelPreparer } from './marketplace.js';
import { WORKFLOWS as FBS_WORKFLOWS } from './workflows.js';
import * as productionModule from './production.js';
import { serialScale, emulatedScale } from './scale.js';
const WORKFLOWS = { ...FBS_WORKFLOWS, [productionModule.productionPacking.id]: productionModule.productionPacking };
import { openDefinitions } from './definitions.js';
import { verifyLicense, licenseState, canOpenShift } from './license.js';
import { makeEvent, toBase64 } from './events.js';
import { intake, openMarking, redactEvent } from './intake.js';
import { COMMANDS, commandToken, cardToken, newOrgKey, randomId, hashPin, checkPin } from './tokens.js';
import { createTranslator, pseudoCatalog } from './i18n.js';
import { STRINGS } from './strings.js';
import { createSound } from './sound.js';
import { hidPosScanner, serialScanner, keyboardScanner, emulatedScanner } from './scanner.js';
import { systemQueuePrinter, networkPrinter, emulatedPrinter, toMono, mmToDots, calibrationLabel, compileLabel, DEFAULT_PRINTER } from './printer.js';
import { svg as code128, modules as code128Modules } from './code128.js';
import { displayMarking } from './gs1.js';
import { demoMarketplace, demoKizChecker, demoKiz, demoDocumentSender, makeKiz, DEMO_PRODUCTS } from './demo.js';
import { pierHttp } from './http.js';
import { MARKETPLACES, marketplace, mpName, mpShort, MARKETPLACE_SECRETS } from './marketplaces.js';
import { gismtAuth, kizChecker, documentSender, GISMT } from './chestnyznak.js';
import { gismtSession, pierSigner, demoSigner, demoGismtAuth, rankCertificates, describeCertificate } from './signer.js';
import { launchApp, canInstallApp, PIER_DOWNLOAD_URL } from '../pier-launch.js';

const epwa = window.epwa;
const root = document.documentElement;
const params = new URLSearchParams(location.search);
const DEMO = params.has('demo');
const MANIFEST_URL = new URL('manifest.webmanifest', location.href).href;
const $ = (id) => document.getElementById(id);

// ---------- Строки ----------
// Языки — те, для которых есть каталог строк: новый язык = новый каталог в
// strings.js, без правок интерфейса (переключатель, профили, настройки места).
const LANGS = Object.keys(STRINGS);
const isLang = (l) => LANGS.includes(l) || l === 'pseudo';
/** Название языка на нём самом: «Русский», «English», «Türkçe». */
function langName(lang) {
  try {
    const name = new Intl.DisplayNames([lang], { type: 'language' }).of(lang);
    return name.charAt(0).toLocaleUpperCase(lang) + name.slice(1);
  } catch { return lang; }
}
const systemLang = [...(navigator.languages || []), navigator.language || ''].map((l) => l.toLowerCase().split('-')[0]).find((l) => LANGS.includes(l)) || 'en';
const deviceLang = isLang(params.get('lang')) ? params.get('lang') : (isLang(localStorage.getItem('packplace.lang')) ? localStorage.getItem('packplace.lang') : systemLang);
const catalogs = { ...STRINGS, pseudo: pseudoCatalog(STRINGS.en) };
let t = createTranslator(catalogs, [deviceLang]);
let promptLang = [deviceLang];
const tpCache = new Map();
/**
 * Подсказки процесса — из пакета той версии процесса, что сейчас идёт (ТЗ 8.5):
 * у каждого процесса свои переводы.
 */
function tp(key) {
  const def = engine?.definition || WORKFLOWS['fbs-packing'];
  const id = `${def.id}@${def.version}`;
  if (!tpCache.has(id)) tpCache.set(id, createTranslator({ ...def.messages, pseudo: pseudoCatalog(def.messages.en) }, promptLang));
  return tpCache.get(id)(key);
}

/** Язык экрана места до входа: явный ?lang, иначе язык места (настройка владельца), иначе системы. */
function screenLang() {
  const forced = params.get('lang');
  if (isLang(forced)) return forced;
  return cfg?.org?.lang || deviceLang;
}

/**
 * Переключатель языка в шапке. До входа меняет язык места (экран входа видят все),
 * после входа — язык вошедшего сотрудника, и он сохраняется в его профиле: в
 * следующий раз интерфейс откроется на нём сам.
 */
function langSwitch() {
  const now = LANGS.includes(t.lang) ? t.lang : 'en';
  const pick = async (lang) => {
    if (lang === now) return;
    if (session) {
      session.user.lang = lang;
      const stored = cfg.users.find((u) => u.id === session.user.id);
      if (stored) stored.lang = lang;
      await saveConfig();
    } else if (cfg) {
      cfg.org.lang = lang;
      // Демо-место названо на языке, на котором его открыли.
      if (cfg.demo) { setLanguage(lang); cfg.org.name = t('demo.org'); cfg.workstation.name = t('demo.ws'); }
      await saveConfig();
    } else {
      localStorage.setItem('packplace.lang', lang);
    }
    if (params.has('lang')) { params.delete('lang'); history.replaceState(null, '', `${location.pathname}${params.size ? `?${params}` : ''}`); }
    setLanguage(lang);
    render();
  };
  // В шапке виден только код языка — она и так тесная; полные названия — в списке.
  return el('label', { class: 'langsw', title: t('lang.label') }, [
    icon('globe', 16),
    el('span', { class: 'langsw__now', 'aria-hidden': 'true', text: now.toUpperCase() }),
    el('select', { 'aria-label': t('lang.label'), onchange: (e) => pick(e.target.value) }, LANGS.map((lang) => el('option', { value: lang, lang, selected: lang === now, text: langName(lang) }))),
  ]);
}

function setLanguage(lang) {
  const org = cfg?.org?.lang || 'en';
  t = createTranslator(catalogs, [lang, org]);
  promptLang = [lang, org];
  tpCache.clear();
  root.lang = lang === 'pseudo' ? 'en' : lang;
  document.title = t('app.title');
}

// ---------- Мелочи DOM ----------
function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'html') node.innerHTML = value; // только для SVG, собранного code128.js
    else if (key === 'value') node.value = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of [].concat(children)) if (child != null && child !== false) node.append(child);
  return node;
}
const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS = {
  product: ['M4 8l8-4 8 4v8l-8 4-8-4z', 'M4 8l8 4 8-4', 'M12 12v8'],
  kiz: ['M4 4h6v6H4z', 'M14 4h6v6h-6z', 'M4 14h6v6H4z', 'M14 14h2v2h-2z', 'M18 14h2v2h-2z', 'M14 18h2v2h-2z', 'M18 18h2v2h-2z'],
  label: ['M4 6h12l4 6-4 6H4z', 'M7 10v4', 'M9.5 10v4', 'M12 10v4'],
  printer: ['M7 9V4h10v5', 'M5 9h14a1 1 0 0 1 1 1v6h-3v4H7v-4H4v-6a1 1 0 0 1 1-1z', 'M9 16h6'],
  search: ['M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13z', 'M15.5 15.5L20 20'],
  supervisor: ['M12 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z', 'M5 20a7 7 0 0 1 14 0', 'M17 4l1.5 1.5L21 3'],
  noOrder: ['M5 5l14 14', 'M4 8l8-4 8 4v8l-8 4-8-4z'],
  quarantine: ['M12 3l8 4v5c0 4.4-3.4 8-8 9-4.6-1-8-4.6-8-9V7z', 'M9 9l6 6', 'M15 9l-6 6'],
  cancelled: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M8 8l8 8'],
  offline: ['M3 9a14 14 0 0 1 18 0', 'M6.5 12.5a9 9 0 0 1 11 0', 'M10 16a4 4 0 0 1 4 0', 'M12 19.5v.01', 'M4 4l16 16'],
  done: ['M5 12.5l4.5 4.5L19 7.5'],
  scanner: ['M6 4h6l2 6H8z', 'M8 10l-2 10h5l2-10', 'M15 6h5', 'M15 9h5', 'M15 12h4'],
  wifi: ['M3 9a14 14 0 0 1 18 0', 'M6.5 12.5a9 9 0 0 1 11 0', 'M10 16a4 4 0 0 1 4 0', 'M12 19.5v.01'],
  lock: ['M6 11h12v9H6z', 'M8.5 11V8a3.5 3.5 0 0 1 7 0v3'],
  gear: ['M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4z', 'M19.4 13.5a7.6 7.6 0 0 0 0-3l2-1.6-2-3.4-2.4 1a7.5 7.5 0 0 0-2.6-1.5L14 2.5h-4l-.4 2.5A7.5 7.5 0 0 0 7 6.5l-2.4-1-2 3.4 2 1.6a7.6 7.6 0 0 0 0 3l-2 1.6 2 3.4 2.4-1a7.5 7.5 0 0 0 2.6 1.5l.4 2.5h4l.4-2.5a7.5 7.5 0 0 0 2.6-1.5l2.4 1 2-3.4z'],
  flask: ['M9 3h6', 'M10 3v6l-5 9a1.5 1.5 0 0 0 1.3 2.2h11.4A1.5 1.5 0 0 0 19 18l-5-9V3', 'M7.5 14h9'],
  close: ['M6 6l12 12', 'M18 6L6 18'],
  globe: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M3 12h18', 'M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z'],
  box: ['M3 7l9-4 9 4-9 4z', 'M3 7v10l9 4 9-4V7', 'M12 11v10'],
  scale: ['M4 20h16', 'M6 20l2-9h8l2 9', 'M12 11V6', 'M8 6h8', 'M10.5 15.5h3'],
};
function icon(name, size = 20) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })) svg.setAttribute(k, v);
  for (const d of ICONS[name] || ICONS.product) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}
const fmtTime = (ms) => new Intl.DateTimeFormat(t.lang === 'pseudo' ? 'en' : t.lang, { hour: '2-digit', minute: '2-digit' }).format(new Date(ms));
const fmtDateTime = (ms) => new Intl.DateTimeFormat(t.lang === 'pseudo' ? 'en' : t.lang, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(ms));
const reasonText = (code, values) => (code && t.has(`reason.${code}`) ? t(`reason.${code}`, values || {}) : code ? t('reason.generic', { code }) : '');

let toastTimer = null;
function toast(text) {
  const node = $('toast');
  node.textContent = text;
  node.classList.add('is-on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('is-on'), 3200);
}

// ---------- Состояние рабочего места ----------
// Демо — в своём хранилище, отдельном от места склада: переживает перезагрузку,
// но никогда не подменяет настоящее место (прежде один заход в демо делал это навсегда).
const store = DEMO ? (epwa ? pierStore(epwa, 'packplace-demo') : idbStore('packplace-demo')) : epwa ? pierStore(epwa) : idbStore();
let cfg = null;              // конфигурация организации и места (документ 'config')
let orgKey = null;           // ключ организации для служебных штрихкодов
let coordinator = null;
let marking = null;
let journal = null;
let engine = null;
let shift = null;
let session = null;          // { user, at } — вошедший оператор
let supervisor = null;       // { user, until } — карта старшего на время
let view = 'boot';
let consoleTab = params.get('tab') || 'orders';
let emulatorOpen = params.get('emulator') === '0' ? false : DEMO || params.has('emulator');
const ui = {
  flash: null,               // 'done' | 'wrong' | null
  reason: null,
  reasonParams: null,
  lastScans: [],
  rejected: 0,
  done: 0,
  pinUser: null,
  pin: '',
  calibration: null,         // { code, at } — тестовая этикетка ждёт скана
  supplyScan: null,          // id поставки в режиме погрузки
  journalQuery: '',
  chain: null,
  labels: [],               // этикетки эмулятора принтера, новые первыми
};
const devices = new Map();   // логическое имя → адаптер ('label-printer')
const scanners = [];         // все физические сканеры — одно логическое «scanner»
const deviceState = { scanner: 'none', printer: 'none' };
const sound = createSound();
const timers = [];
let idleTimer = null;

function defaultConfig() {
  return {
    version: 1,
    org: { id: randomId(6), createdAt: Date.now(), name: '', inn: '', lang: LANGS.includes(deviceLang) ? deviceLang : 'en', languages: [...LANGS], settings: { deferKizCheck: false, idleMinutes: 10, scanWindowMs: 300 } },
    users: [],
    workstation: { id: 'WS1', name: '', accepts: 'any', warehouse: null, scanners: [], printer: null, printerConfig: { ...DEFAULT_PRINTER } },
    integrations: { ...Object.fromEntries(MARKETPLACES.map((m) => [m.id, { enabled: false }])), gismt: { enabled: false, env: 'production' } },
    demo: false,
  };
}

async function saveConfig() { await store.put('config', cfg); }

// ---------- Секреты ----------
// Ключ организации и токены площадок — в хранилище ОС через Pier (ТЗ 8.3).
// В браузерной вкладке хранилища ОС нет: ключ лежит в localStorage, и
// интерфейс честно говорит, что это только для пробы.
const secrets = {
  async get(key) {
    // Секреты демо — не в связке ключей системы: там им не место.
    if (DEMO) return localStorage.getItem(`packplace.demo.secret.${key}`);
    if (epwa?.secrets) { try { return await epwa.secrets.get(key); } catch { return null; } }
    return localStorage.getItem(`packplace.secret.${key}`);
  },
  async set(key, value) {
    if (DEMO) return localStorage.setItem(`packplace.demo.secret.${key}`, value);
    if (epwa?.secrets) return epwa.secrets.set(key, value);
    localStorage.setItem(`packplace.secret.${key}`, value);
  },
  async delete(key) {
    if (DEMO) return localStorage.removeItem(`packplace.demo.secret.${key}`);
    if (epwa?.secrets) return epwa.secrets.delete(key);
    localStorage.removeItem(`packplace.secret.${key}`);
  },
};

// ---------- Запуск ----------
async function boot() {
  setLanguage(deviceLang);
  cfg = await store.get('config');
  // Демо-место, сохранённое прежними версиями в Pier: это не место склада — убираем
  // его вместе с демо-ключами, и открывается первый запуск.
  if (!DEMO && cfg?.demo) {
    await store.clear();
    for (const key of ['org-key', 'gismt-session', ...MARKETPLACE_SECRETS]) { try { await secrets.delete(key); } catch { /* нет — и ладно */ } }
    cfg = null;
  }
  if (DEMO && !cfg) cfg = await demoConfig();
  if (!cfg) { view = 'setup'; render(); return; }
  orgKey = await secrets.get('org-key');
  if (!orgKey) { orgKey = newOrgKey(); await secrets.set('org-key', orgKey); }
  setLanguage(screenLang());

  gismt = gismtSession({ secrets, onChange: onGismtChange });
  await gismt.load();
  // Демо начинается с действующего сеанса подписанта: проверка кодов работает
  // сразу, а истечение и повторный вход показывает эмулятор.
  if (cfg.demo && gismt.status().state === 'none') {
    // Готовый сеанс демо-ЧЗ — примерной подписью: проверка кодов работает сразу,
    // а настоящий вход ключом пользователя доступен на вкладке «Подпись».
    await gismt.signIn({ signer: demoSigner(), certId: 'demo-cpro', ...demoGismtAuth(), user: 'U5', demo: true });
  }
  if (isRemote()) {
    // Облачный координатор (ТЗ 2.4): аренды, токены площадок и ГИС МТ — на сервере.
    wsToken = await secrets.get('ws-token');
    coordinator = await openRemoteCoordinator({
      request: httpTransport(serverFetch, cfg.coordinator.url, () => wsToken),
      store,
      accepts: () => cfg.workstation.accepts,
      warehouse: () => cfg.workstation.warehouse,
    });
    coordinator.start();
    refreshUsers();
  } else {
    coordinator = await openCoordinator({ store, integrations: buildIntegrations(), kizChecker: await buildKizChecker() });
    await coordinator.update((s) => {
      s.org = { ...s.org, id: cfg.org.id, name: cfg.org.name, inn: cfg.org.inn, settings: { ...s.org.settings, ...cfg.org.settings } };
    });
    if (!coordinator.state.workstations[cfg.workstation.id]) await coordinator.registerWorkstation({ code: null, name: cfg.workstation.name, id: cfg.workstation.id });
    coordinator.setDocumentSender(buildDocumentSender());
  }
  marking = await openMarking(store);
  production = await productionModule.openProduction(store);
  if (cfg.demo && !Object.keys(production.state.products).length) await seedProduction();
  coordinator.subscribe(onCoordinatorEvent);

  await loadLicense();
  await connectDevices();
  // Первый запуск (заказов ещё нет) и демо: сначала забрать заказы — процесс «от задания» стартует с ними.
  if (!isRemote() && (cfg.demo || !Object.keys(coordinator.state.orders).length)) { try { await coordinator.sync(); } catch { /* Degraded */ } }
  await openShift();
  // ?workflow=<id> в демо — сразу нужный процесс (скриншоты, smoke-проверка).
  await startEngine(DEMO && WORKFLOWS[params.get('workflow')] ? params.get('workflow') : null);
  startTimers();
  setupPier();
  view = 'login';
  await restoreSession();
  render();
  try { await coordinator.sync(); } catch { /* интеграции недоступны — Degraded */ }
  if (DEMO && params.get('as')) {
    const user = cfg.users.find((u) => u.id === params.get('as'));
    if (user) await login(user);
    // ?scan=p3,k3.0,p4 — сценарий сканов для скриншотов: товар N, КИЗ товара N номер i.
    for (const step of (params.get('scan') || '').split(',').filter(Boolean)) {
      const m = /^([pk])(\d)(?:\.(\d))?$/.exec(step);
      const product = m && DEMO_PRODUCTS[Number(m[2]) - 1];
      if (!product) continue;
      const code = m[1] === 'p' ? product.barcode : demoKiz().filter((k) => k.product === product.barcode && k.status === 'ok')[Number(m[3] || 0)].code;
      emulator()?.scan(code);
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  render();
}

const isRemote = () => cfg?.coordinator?.kind === 'remote';
let wsToken = null;
/** Запросы к серверу: в Pier — через хост (CSP страницы не мешает), в браузере — fetch. */
function serverFetch(url, init) {
  if (epwa?.net) return epwa.net.fetch(url, { ...init, as: 'text' });
  return fetch(url, init);
}

/**
 * Вызов сервера с токеном роли (облако): административные действия — токеном
 * администратора, вход в ГИС МТ и подпись документов — токеном подписанта.
 * Токены выдаёт администратор на сервере (POST /v1/tokens); на месте токен
 * вводится один раз и хранится в хранилище ключей системы.
 */
async function serverCall(role, method, path, body) {
  let token = await secrets.get(`token-${role}`);
  if (!token) token = await askRoleToken(role);
  if (!token) throw Object.assign(new Error('auth.required'), { code: 'auth.required' });
  try {
    return await httpTransport(serverFetch, cfg.coordinator.url, () => token)(method, path, body);
  } catch (error) {
    if (error.code === 'auth.required' || error.code === 'auth.forbidden') await secrets.delete(`token-${role}`);
    throw error;
  }
}

function askRoleToken(role) {
  return new Promise((resolve) => {
    const dlg = $('dialog');
    dlg.replaceChildren(el('form', { method: 'dialog', class: 'sheet', onsubmit: async (e) => {
      const value = new FormData(e.target).get('token')?.trim();
      if (e.submitter?.value === 'ok' && value) { await secrets.set(`token-${role}`, value); resolve(value); } else resolve(null);
    } }, [
      el('h2', { text: t('roleToken.title', { role: t(`role.${role}`) }) }),
      el('p', { class: 'hint', text: t('roleToken.how') }),
      field(t('roleToken.label'), el('input', { name: 'token', type: 'password', autocomplete: 'off', required: true })),
      el('div', { class: 'hstack' }, [el('button', { class: 'btn btn--primary', value: 'ok', text: t('common.save') }), el('button', { class: 'link', value: '', formnovalidate: true, text: t('common.cancel') })]),
    ]));
    dlg.onclose = () => resolve(null);
    dlg.showModal();
  });
}

/** Люди организации с сервера; кешируются в конфигурации, чтобы вход работал без связи. */
async function refreshUsers() {
  try {
    const users = await httpTransport(serverFetch, cfg.coordinator.url, () => wsToken)('GET', '/v1/users');
    if (Array.isArray(users) && users.length) { cfg.users = users; await saveConfig(); render(); }
  } catch { /* без связи — прежний список */ }
}

/** Регистрация места по одноразовому коду администратора (ТЗ 5.3). */
async function registerRemote(url, code, name) {
  const r = await httpTransport(serverFetch, url, () => null)('POST', '/v1/register', { code, name });
  const c = defaultConfig();
  c.coordinator = { kind: 'remote', url: url.replace(/\/$/, '') };
  c.org = { ...c.org, ...r.org, settings: { ...c.org.settings, ...(r.org?.settings || {}) } };
  c.workstation.id = r.workstationId;
  c.workstation.name = name;
  await secrets.set('ws-token', r.token);
  await secrets.set('org-key', r.orgKey);
  cfg = c;
  await saveConfig();
}

const mpLabel = (id) => mpShort(id, t.lang);
/** Настройки площадки; у мест, созданных до её появления, записи нет. */
const integ = (id) => (cfg.integrations[id] ??= { enabled: false });
/** Площадки, с которыми место работает: включённые (в демо — все). */
const activeMarketplaces = () => MARKETPLACES.map((m) => m.id).filter((id) => cfg.demo || integ(id).enabled);

function buildIntegrations() {
  const out = {};
  if (cfg.demo) {
    for (const m of MARKETPLACES) out[m.id] = demoMarketplace(m.id);
    return out;
  }
  if (!epwa) return out;
  const http = pierHttp(epwa);
  for (const m of MARKETPLACES) {
    if (!integ(m.id).enabled) continue;
    out[m.id] = lazyAdapter(async () => {
      const values = {};
      for (const f of m.fields) if (f.secret) values[f.secret] = await secrets.get(f.secret);
      return m.create({ cfg, settings: integ(m.id), secret: (key) => values[key], http });
    });
  }
  return out;
}

/** Адаптер, которому нужен секрет: секрет читается при первом вызове, не при запуске. */
function lazyAdapter(make) {
  let real = null;
  const get = async () => (real ??= await make());
  const proxy = {};
  for (const m of ['fetchNewOrders', 'fetchStickers', 'orderStatuses', 'perform', 'reconcile']) proxy[m] = async (...a) => (await get())[m](...a);
  return proxy;
}

async function buildKizChecker() {
  if (cfg.demo) {
    // Демо-проверка тоже требует действующего токена: без него — Degraded, как в жизни.
    return { check: (cis, raw) => { if (!gismt.token()) throw Object.assign(new Error('gismt.noToken'), { code: 'gismt.noToken' }); return demoChecker.check(cis, raw); } };
  }
  if (!epwa || !cfg.integrations.gismt.enabled) return null;
  const base = GISMT[cfg.integrations.gismt.env] || GISMT.production;
  return kizChecker({ http: pierHttp(epwa), base, inn: cfg.org.inn, token: () => gismt.token() });
}
const demoChecker = demoKizChecker();

/** Отправка подписанных документов в ГИС МТ — токеном подписанта (локальный вариант). */
function buildDocumentSender() {
  if (cfg.demo) return demoDocumentSender();
  if (!epwa?.net) return null;
  return documentSender({ http: pierHttp(epwa), base: GISMT[cfg.integrations.gismt.env] || GISMT.production, token: () => gismt.token(), pg: cfg.org.settings.productGroup || 'lp' });
}
let gismt = null;
let signerImpl = null;
/** Подпись: в демо — эмулятор сертификата, в Pier — epwa.sign (КриптоПро CSP, jex, система). */
// В Pier — всегда настоящие ключи (и в демо: ненастоящий здесь только Честный знак).
// Выдуманные сертификаты — лишь во вкладке браузера, где доступа к ключам нет вовсе.
function signer() { return (signerImpl ??= epwa?.sign ? pierSigner(epwa) : demoSigner()); }
function gismtSteps() {
  if (cfg.demo) return demoGismtAuth();
  if (isRemote()) {
    // Токен ГИС МТ остаётся на сервере и на места сборщиков не попадает (ТЗ 6.5).
    return {
      authKey: () => serverCall('signer', 'GET', '/v1/gismt/auth-key'),
      exchange: async (uuid, signature) => ({ token: 'server', ...(await serverCall('signer', 'POST', '/v1/gismt/sign-in', { uuid, signature })) }),
    };
  }
  return gismtAuth({ http: pierHttp(epwa), base: GISMT[cfg.integrations.gismt.env] || GISMT.production });
}

/** Сеанс ГИС МТ сменил состояние: предупредить старшего заранее (ТЗ 6.5), обновить индикатор. */
function onGismtChange(st) {
  if (st.state === 'expiring' || st.state === 'expired') {
    if (session && roleRank[session.user.role] >= 2) toast(t(`signature.toast.${st.state}`));
    if (st.state === 'expired') sound.play('error');
  }
  if (coordinator) coordinator.status.kiz = st.state === 'expired' || st.state === 'none' ? 'degraded' : coordinator.status.kiz;
  scheduleRender();
}

// ---------- Смена и движок ----------
async function openShift() {
  shift = await store.get('shift');
  if (!shift || shift.closed) {
    shift = { id: `${cfg.workstation.id}-${new Date().toISOString().slice(0, 10)}-${randomId(4)}`, openedAt: Date.now(), workstation: cfg.workstation.id };
    await store.put('shift', shift);
  }
  journal = await openJournal(store, `journal/${shift.id}`);
  ui.done = journal.records().filter((r) => r.kind !== 'session' && ['completed', 'done'].includes(r.to) && r.from !== r.to && !['rejected', 'aborted'].includes(r.to)).length;
  ui.rejected = journal.records().filter((r) => r.kind === 'rejected').length;
}

let definitions = null;
let production = null;
let license = null;          // проверенная лицензия или null

async function loadLicense() {
  if (cfg.demo) { license = null; return; }
  if (isRemote()) {
    try {
      const file = await httpTransport(serverFetch, cfg.coordinator.url, () => wsToken)('GET', '/v1/license');
      if (await verifyLicense(file)) { cfg.license = file; cfg.licenseCheck = Date.now(); await saveConfig(); }
    } catch { /* без связи — прежний файл и его офлайн-срок */ }
  } else if ((await verifyLicense(cfg.license))?.checkUrl && epwa?.net && Date.now() - (cfg.licenseCheck || 0) > 86400000) {
    // Периодическая онлайн-проверка (ТЗ 2.4): по адресу лежит актуальный подписанный файл.
    try {
      const r = await epwa.net.fetch((await verifyLicense(cfg.license)).checkUrl, { timeout: 15 });
      const fresh = r.status === 200 ? JSON.parse(await r.text()) : null;
      if (fresh && (await verifyLicense(fresh))?.orgId === cfg.org.id) cfg.license = fresh;
      cfg.licenseCheck = Date.now();
      await saveConfig();
    } catch { /* следующая попытка — при следующем запуске */ }
  }
  license = await verifyLicense(cfg.license);
}

function licenseNow() {
  if (cfg.demo) return { state: 'valid', seats: 99, demo: true };
  return licenseState(license, { orgId: cfg.org.id, lastCheck: cfg.licenseCheck ?? null, createdAt: cfg.org.createdAt ?? cfg.createdAt ?? null });
}

/** Смена уже начата: в ней входил кто-то из упаковщиков — её доработают и без лицензии. */
const shiftStarted = () => journal.records().some((r) => r.kind === 'session' && r.action === 'login' && cfg.users.find((u) => u.id === r.user)?.role === 'operator');

/** Процессы этого места (ТЗ 5.3): по умолчанию «от товара» и «от задания». */
const stationWorkflows = () => (cfg.workstation.workflows?.length ? cfg.workstation.workflows : ['fbs-packing', 'fbs-by-task', 'returns', 'production-packing']).filter((id) => definitions.get(id));

/** Реестр модуля, которому принадлежит процесс: ядро одно, модули — свои. */
function registryFor(def) {
  return def.id === productionModule.productionPacking.id ? productionModule.registry(workEnv()) : registry(workEnv());
}

function validate(def) {
  return validateDefinition(def, registryFor(def), { languages: cfg.org.languages });
}

/**
 * Движок под определение. Восстановление идёт на той версии, на которой
 * экземпляр начат: обновлённое определение действует только для новых.
 */
async function startEngine(wantId = null) {
  definitions ??= await openDefinitions(store, WORKFLOWS);
  if (isRemote()) await pullDefinitions();
  const active = await store.get('active');
  const snap = active?.shift === shift.id && !wantId ? lastSnapshot(journal.records(), active.instance) : null;
  const def = snap?.status === 'active'
    ? definitions.get(snap.workflow.id, snap.workflow.version)
    : definitions.latest(wantId || active?.workflow || stationWorkflows()[0]);
  // Определение, которое не прошло валидатор, не исполняется (ТЗ 3.3).
  const check = validate(def);
  if (!check.ok) { console.error('workflow rejected', check.errors); throw new Error('workflow.invalid'); }
  engine?.stop();
  engine = createEngine({
    definition: def,
    registry: registryFor(def),
    journal,
    redact: redactEvent,
    scanWindowMs: cfg.org.settings.scanWindowMs ?? 300,
    meta: { workstation: cfg.workstation.id, operator: session?.user.id ?? null, shift: shift.id },
    hooks: { onSignal, onCommit, onCommand, onError: (e) => console.error(e) },
  });
  if (snap && snap.status === 'active') await engine.resume(snap);
  else await newInstance();
}

/** Определения с сервера: только с подписью закреплённого ключа (ТЗ 8.3). */
async function pullDefinitions() {
  try {
    const call = httpTransport(serverFetch, cfg.coordinator.url, () => wsToken);
    if (!cfg.coordinator.workflowKey) {
      cfg.coordinator.workflowKey = (await call('GET', '/v1/keys')).workflowKey;
      await saveConfig();
    }
    const { rejected } = await definitions.accept(await call('GET', '/v1/workflows'), cfg.coordinator.workflowKey, validate);
    ui.rejectedWorkflows = rejected;
  } catch { /* без связи — то, что принято раньше */ }
}

async function newInstance() {
  const inst = await engine.start({});
  await store.put('active', { shift: shift.id, instance: inst.id, workflow: engine.definition.id });
}

/** «Другой процесс»: следующий из назначенных месту; только в начале процесса. */
async function nextWorkflow() {
  const list = stationWorkflows();
  const i = list.indexOf(engine.definition.id);
  const next = list[(i + 1) % list.length];
  if (next === engine.definition.id) { toast(t('workflow.only')); return; }
  await journal.append({ kind: 'session', action: 'workflow', workflow: next, user: session?.user.id ?? null, workstation: cfg.workstation.id, shift: shift.id, at: new Date().toISOString() });
  await startEngine(next);
  toast(t('workflow.switched', { name: t(`workflow.${next}`) }));
  render();
}

function workEnv() {
  return {
    // Пересылка к текущему координатору (локальному или облачному) по имени
    // метода: координатор создаётся раньше движка и может смениться, а новые
    // действия модулей не должны требовать правки этого списка.
    coordinator: new Proxy({}, { get: (_, key) => { const v = coordinator?.[key]; return typeof v === 'function' ? v.bind(coordinator) : v; } }),
    get workstation() { return { id: cfg.workstation.id, accepts: cfg.workstation.accepts, warehouse: cfg.workstation.warehouse }; },
    marking: { get: (id) => marking.get(id) },
    devices,
    get production() { return production; },
    operator: () => session?.user.id ?? null,
    labels: { ...labelPreparer(rasterizeSticker), production: productionLabel },
    printerConfig: () => cfg.workstation.printerConfig,
  };
}

function onCommit(record, instance) {
  setTimeout(speakPrompt, 0);
  // «Собрано» — любой финал процесса с сигналом «готово» (заказ, изделие, возврат).
  const fin = engine?.definition.states[record.to];
  if (fin?.type === 'final' && (fin.signal || 'done') === 'done' && record.from !== record.to) ui.done += 1;
  if (record.kind === 'rejected') ui.rejected += 1;
  if (instance.status === 'done') {
    // Следующий заказ — новый экземпляр; «готово» ещё мигает на экране.
    setTimeout(() => { if (engine.instance?.status === 'done') newInstance().then(render); }, 50);
  }
  if (record.seq % 10 === 0) coordinator.acceptHead({ workstation: cfg.workstation.id, shift: shift.id, hash: record.hash, count: record.seq, records: journal.records() }).catch(() => {});
  // Перерисовка — следующим кадром: фиксация шага и сигнал приходят в одной задаче,
  // и синхронная перерисовка здесь шла раньше звука (onCommit вызывается до onSignal),
  // а WebKit отдаёт start() звука аудиопотоку только по окончании задачи.
  scheduleRender();
}


/** Озвучка инструкции шага на языке оператора (ТЗ 8.5, по настройке). */
let lastSpoken = null;
function speakPrompt() {
  if (!cfg?.org.settings.voice || !globalThis.speechSynthesis || view !== 'operator' || !engine?.state?.prompt) return;
  const key = `${engine.instance?.id}:${engine.instance?.entry}`;
  if (key === lastSpoken) return;
  lastSpoken = key;
  const u = new SpeechSynthesisUtterance(tp(engine.state.prompt));
  u.lang = t.lang === 'pseudo' ? 'en' : t.lang;
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
}

/** Время от скана до сигнала (звука): после фиксации шага в журнале. Видно в эмуляторе. */
let scanStartedAt = null;
function onSignal({ signal, reason, params: p }) {
  if (scanStartedAt != null) { ui.latency = Math.round(performance.now() - scanStartedAt); scanStartedAt = null; }
  if (signal === 'accepted') { sound.play('accepted'); ui.flash = null; ui.reason = null; }
  if (signal === 'done') { sound.play('done'); ui.flash = 'done'; ui.reason = null; setTimeout(() => { if (ui.flash === 'done') { ui.flash = null; render(); } }, 900); }
  // Проверка КИЗ недоступна из-за истёкшего входа подписанта — сказать именно это.
  if (reason === 'kiz.checkUnavailable' && p?.cause === 'gismt.noToken') reason = 'kiz.noToken';
  if (signal === 'wrong') { sound.play('wrong'); ui.flash = 'wrong'; ui.reason = reason; ui.reasonParams = p; }
  if (signal === 'error') { sound.play('error'); ui.reason = reason; ui.reasonParams = p; }
  if (signal === 'supervisor') { sound.repeat('supervisor'); ui.reason = reason; ui.reasonParams = p; }
  else if (signal !== 'wrong') sound.stopRepeat();
  scheduleRender();
}

async function onCommand(command) {
  if (command === 'SUSPEND' || command === 'LOGOUT') return logout(command === 'SUSPEND' ? 'suspend' : 'logout');
  if (command === 'END_SHIFT') return endShift();
  if (command === 'NEXT_WORKFLOW') return nextWorkflow();
}

async function onCoordinatorEvent(e) {
  if (e.type === 'order.cancelled' && e.orderId === engine?.instance?.ctx?.orderId) {
    engine.dispatch(makeEvent('order.cancelled', { source: 'coordinator', workstation: cfg.workstation.id, payload: e }));
  }
  if (e.type === 'changed' || e.type === 'synced') scheduleRender();
}

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; render(); });
}

function startTimers() {
  // Аренда продлевается фоном, пока идёт сборка (ТЗ 6.2).
  timers.push(setInterval(() => {
    const ctx = engine?.instance?.ctx;
    if (ctx?.leaseId && engine.instance.status === 'active') coordinator.renew({ leaseId: ctx.leaseId }).catch(() => {});
  }, 2 * 60 * 1000));
  timers.push(setInterval(() => coordinator.expireLeases().catch(() => {}), 30 * 1000));
  // Раз в час — вынести давно завершённое из рабочего состояния (память за долгую смену, ТЗ 8.4).
  timers.push(setInterval(() => coordinator.prune?.().catch(() => {}), 3600 * 1000));
  timers.push(setInterval(() => coordinator.sync().catch(() => {}), cfg.demo ? 20 * 1000 : 60 * 1000));
  timers.push(setInterval(() => { if (supervisor && supervisor.until < Date.now()) { supervisor = null; render(); } }, 5000));
}

/** Демо с чистого листа: его хранилище и секреты стираются, место склада не трогается. */
async function resetDemo() {
  await store.clear();
  for (const key of Object.keys(localStorage)) if (key.startsWith('packplace.demo.secret.')) localStorage.removeItem(key);
  location.reload();
}

/**
 * После перезагрузки (обновление Pier, сбой, F5) — тот же сотрудник на том же
 * экране, если он не выходил и простоя не было дольше idleMinutes. Иначе
 * перезапуск выкидывал бы упаковщика посреди заказа на «Кто работает?».
 * Решение — по журналу смены: последний вход/выход и время последней записи.
 */
const SESSION_NEUTRAL = new Set(['workflow', 'docSigned', 'gismtSignIn', 'supervisor']);
async function restoreSession() {
  const records = journal.records();
  const last = [...records].reverse().find((r) => r.kind === 'session' && !SESSION_NEUTRAL.has(r.action));
  if (!last || !['login', 'switch', 'restore'].includes(last.action)) return;
  const user = cfg.users.find((u) => u.id === last.user && !u.disabled);
  const activity = Date.parse(records[records.length - 1]?.at || last.at);
  if (!user || !(Date.now() - activity < (cfg.org.settings.idleMinutes || 10) * 60 * 1000)) return;
  session = { user, at: Date.now() };
  setLanguage(user.lang || cfg.org.lang);
  engine?.setMeta({ operator: user.id });
  await journal.append({ kind: 'session', action: 'restore', user: user.id, role: user.role, workstation: cfg.workstation.id, shift: shift.id, at: new Date().toISOString() });
  const saved = await store.get('ui-state');
  view = user.role === 'operator' ? 'operator' : saved?.view === 'operator' ? 'operator' : 'console';
  if (saved?.tab && !params.has('tab')) consoleTab = saved.tab;
  touchIdle();
}

/** Экран и вкладка — в хранилище при смене, чтобы перезагрузка вернула туда же. */
let savedUi = '';
function saveUiState() {
  const next = JSON.stringify({ view, tab: consoleTab });
  if (next === savedUi || !session || !store) return;
  savedUi = next;
  store.put('ui-state', { view, tab: consoleTab }).catch(() => {});
}

function touchIdle() {
  clearTimeout(idleTimer);
  if (!session) return;
  const minutes = cfg.org.settings.idleMinutes || 10;
  idleTimer = setTimeout(() => logout('idle'), minutes * 60 * 1000);
}

// ---------- Вход ----------
async function login(user, how = 'card') {
  sound.unlock();
  // Истёкшая подписка не прерывает начатую смену и не закрывает данные (ТЗ 9.1):
  // администратор входит всегда, упаковщик — только в уже начатую смену.
  const lic = licenseNow();
  if (!canOpenShift(lic) && !shiftStarted() && roleRank[user.role] < 3) { rejectLocal(lic.reason || 'license.none'); return; }
  // Облако: место занимает лицензию на смену (сервер считает одновременно активные места).
  if (isRemote() && user.role === 'operator' && !shiftStarted()) {
    try { await httpTransport(serverFetch, cfg.coordinator.url, () => wsToken)('POST', '/v1/license/activate', { shift: shift.id }); }
    catch (e) { if (!e.network && /^license\./.test(e.code || '')) { rejectLocal(e.code); return; } }
  }
  const switching = session && session.user.id !== user.id;
  session = { user, at: Date.now() };
  setLanguage(user.lang || cfg.org.lang);
  engine?.setMeta({ operator: user.id });
  await journal.append({ kind: 'session', action: switching ? 'switch' : 'login', how, user: user.id, role: user.role, workstation: cfg.workstation.id, shift: shift.id, at: new Date().toISOString() });
  view = user.role === 'operator' ? 'operator' : (view === 'operator' ? 'operator' : 'console');
  ui.pin = '';
  ui.pinUser = null;
  clearFeedback();
  touchIdle();
  render();
}

async function logout(reason = 'logout') {
  if (session) await journal.append({ kind: 'session', action: reason, user: session.user.id, workstation: cfg.workstation.id, shift: shift.id, at: new Date().toISOString() });
  session = null;
  supervisor = null;
  clearFeedback();
  sound.stopRepeat();
  setLanguage(screenLang());
  view = 'login';
  render();
}

async function endShift() {
  if (engine.instance?.state !== 'await_product') { toast(t('shift.endOnlyIdle')); return; }
  await journal.append({ kind: 'session', action: 'endShift', user: session?.user.id ?? null, workstation: cfg.workstation.id, shift: shift.id, at: new Date().toISOString() });
  await coordinator.acceptHead({ workstation: cfg.workstation.id, shift: shift.id, hash: journal.head, count: journal.seq }).catch(() => {});
  if (isRemote()) httpTransport(serverFetch, cfg.coordinator.url, () => wsToken)('POST', '/v1/license/deactivate', {}).catch(() => {});
  shift.closed = Date.now();
  await store.put('shift', shift);
  engine.stop();
  await openShift();
  await startEngine();
  await logout('endShift');
  toast(t('shift.ended'));
}

/** Сбросить красный экран и причину отказа: они относятся к прошлому действию, а не к новому сеансу. */
function clearFeedback() {
  ui.flash = null;
  ui.reason = null;
  ui.reasonParams = null;
}

const roleRank = { operator: 1, signer: 1, auditor: 1, supervisor: 2, admin: 3, owner: 4 };
const can = (perm) => {
  const role = session?.user.role;
  if (!role) return false;
  const table = {
    console: ['supervisor', 'admin', 'owner', 'auditor', 'signer'],
    orders: ['supervisor', 'admin', 'owner'],
    journal: ['supervisor', 'admin', 'owner', 'auditor', 'signer'],
    devices: ['admin', 'owner'],
    sheet: ['admin', 'owner'],
    users: ['admin', 'owner'],
    integrations: ['owner', 'admin'],
    signature: ['owner', 'admin', 'signer', 'supervisor'],
    settings: ['admin', 'owner'],
    pack: ['operator', 'supervisor', 'admin', 'owner'],
  };
  return (table[perm] || []).includes(role);
};

// ---------- Сканы ----------
async function onScan(payload, adapter) {
  touchIdle();
  scanStartedAt = performance.now();
  const taken = await intake(payload, { org: cfg.org, orgKey, marking, isStickerCode: (c) => coordinator.isStickerCode(c) });
  remember(taken, payload);
  // Калибровка: скан тестовой этикетки подтверждает сканер, принтер и смещение одним движением (ТЗ 5.3).
  if (ui.calibration && taken.payload?.code === ui.calibration.code) {
    ui.calibration = { ...ui.calibration, ok: true };
    sound.play('done');
    toast(t('devices.calibrationOk'));
    render();
    return;
  }
  if (taken.type === 'operator.card') return onCard(taken.payload);
  if (taken.type === 'scan.rejected') return rejectLocal(taken.payload.reason);
  if (!session) return rejectLocal('session.loginFirst');
  if (view === 'console' && ui.supplyScan) return supplyScan(taken.payload?.code);
  if (view !== 'operator') return;
  if (taken.type === 'operator.command') {
    if (taken.payload.command === 'LOGOUT' && !engine.state?.commands?.includes('LOGOUT')) return logout('logout');
    taken.payload.role = supervisor && supervisor.until > Date.now() ? 'supervisor' : 'operator';
    taken.payload.actor = supervisor?.user.id || session.user.id;
  }
  if (!adapter?.kizAllowed && taken.payload?.kind === 'kiz' && !taken.payload.kizError) taken.payload.kizError = 'kiz.keyboardForbidden';
  engine.dispatch(makeEvent(taken.type, { source: 'scanner', workstation: cfg.workstation.id, payload: taken.payload }));
}

function remember(taken, payload) {
  const code = taken.payload?.code || payload.code || '';
  const kind = taken.type === 'operator.command' ? 'command' : taken.type === 'operator.card' ? 'card' : taken.payload?.kind || 'other';
  const shown = kind === 'kiz' ? displayMarking(code) : kind === 'command' ? taken.payload.command : kind === 'card' ? t('scan.card') : code;
  ui.lastScans.unshift({ at: Date.now(), kind, text: shown });
  ui.lastScans.length = Math.min(ui.lastScans.length, 6);
}

function rejectLocal(reason) {
  sound.play('wrong');
  ui.flash = 'wrong';
  ui.reason = reason;
  ui.reasonParams = null;
  render();
}

async function onCard({ userId, version }) {
  const user = cfg.users.find((u) => u.id === userId);
  if (!user) return rejectLocal('card.unknown');
  if (Number(user.cardVersion || 1) !== version) return rejectLocal('card.revoked');
  // Карта старшего во время сборки — полномочия старшего на минуту, оператор остаётся.
  if (session && view === 'operator' && roleRank[user.role] >= 2 && session.user.id !== user.id) {
    supervisor = { user, until: Date.now() + 60 * 1000 };
    await journal.append({ kind: 'session', action: 'supervisor', user: user.id, workstation: cfg.workstation.id, shift: shift.id, at: new Date().toISOString() });
    sound.stopRepeat();
    sound.play('accepted');
    render();
    return;
  }
  if (session?.user.id === user.id) return;
  return login(user, 'card');
}

async function supervisorCommand(command) {
  if (!supervisor) return;
  engine.dispatch(makeEvent('operator.command', { source: 'screen', workstation: cfg.workstation.id, payload: { command, role: 'supervisor', actor: supervisor.user.id } }));
  supervisor.until = Date.now() + 60 * 1000;
}

async function supplyScan(code) {
  try {
    const r = await coordinator.scanForSupply(ui.supplyScan, code);
    sound.play('accepted');
    toast(t('supply.scanned', { n: r.scanned, total: r.total }));
  } catch (error) {
    rejectLocal(error.code);
    toast(reasonText(error.code, error.params));
  }
  render();
}

// ---------- Устройства ----------
async function connectDevices() {
  for (const s of scanners.splice(0)) await s.disconnect().catch(() => {});
  const want = cfg.workstation.scanners.length ? cfg.workstation.scanners : (cfg.demo || !epwa ? [{ kind: 'emulator' }, { kind: 'keyboard' }] : [{ kind: 'keyboard' }]);
  for (const spec of want) {
    const adapter = await scannerFrom(spec);
    if (!adapter) continue;
    adapter.subscribe((e) => {
      if (e.type === 'barcode.scanned') onScan(e.payload, adapter);
      else if (e.type === 'scan.rejected') rejectLocal(e.payload.reason);
      else if (e.type === 'device.connected' || e.type === 'device.disconnected') updateDeviceState();
    });
    try { await adapter.connect(); } catch (error) { console.warn('scanner', spec, error); }
    scanners.push(adapter);
  }
  // Весы (ТЗ 4.3): события идут в процесс как scale.stable / scale.changed.
  await devices.get('scale')?.disconnect().catch(() => {});
  devices.delete('scale');
  const scaleSpec = cfg.workstation.scale || (cfg.demo || !epwa ? { kind: 'emulator' } : null);
  const scale = scaleSpec?.kind === 'emulator' ? emulatedScale() : scaleSpec?.kind === 'serial' && epwa ? await (async () => {
    const ports = await epwa.serial.getPorts().catch(() => []);
    const port = ports.find((p) => p.path === scaleSpec.path);
    return port ? serialScale(epwa, port, { baudRate: scaleSpec.baudRate || 9600, poll: !!scaleSpec.poll }) : null;
  })() : null;
  if (scale) {
    devices.set('scale', scale);
    scale.subscribe((e) => {
      if (e.type === 'scale.stable' || e.type === 'scale.changed') {
        ui.weight = e.payload;
        if (e.type === 'scale.stable') engine?.dispatch(makeEvent('scale.stable', { source: 'scale', workstation: cfg.workstation.id, payload: e.payload }));
        scheduleRender();
      }
    });
    try { await scale.connect(); } catch { /* статус покажет «не подключены» */ }
  }
  const printer = await printerFrom(cfg.workstation.printer || (cfg.demo || !epwa ? { kind: 'emulator' } : null));
  devices.delete('label-printer');
  if (printer) {
    devices.set('label-printer', printer);
    printer.subscribe((e) => {
      if (e.type === 'printer.job') {
        ui.labels.unshift({ ...(e.job.preview || {}), out: e.job.out, at: e.job.at });
        ui.labels.length = Math.min(ui.labels.length, 8);
        render();
      }
      if (e.type === 'device.connected' || e.type === 'device.disconnected') {
        updateDeviceState();
        engine?.dispatch(makeEvent(e.type, { source: 'label-printer', workstation: cfg.workstation.id, payload: {} }));
      }
    });
    try { await printer.connect(); } catch { /* статус покажет «не подключён» */ }
  }
  await updateDeviceState();
}

async function scannerFrom(spec) {
  if (spec.kind === 'emulator') return emulatedScanner();
  if (spec.kind === 'keyboard') return keyboardScanner(window);
  if (!epwa) return null;
  if (spec.kind === 'hid') {
    const list = await epwa.hid.getDevices().catch(() => []);
    const dev = list.find((d) => d.id === spec.id) || list.find((d) => d.vendorId === spec.vendorId && d.productId === spec.productId);
    return dev ? hidPosScanner(epwa, dev, spec.layout) : null;
  }
  if (spec.kind === 'serial') {
    const ports = await epwa.serial.getPorts().catch(() => []);
    const port = ports.find((p) => p.path === spec.path) || ports.find((p) => p.vendorId === spec.vendorId && p.productId === spec.productId);
    return port ? serialScanner(epwa, port, { baudRate: spec.baudRate || 9600 }) : null;
  }
  return null;
}

async function printerFrom(spec) {
  if (!spec) return null;
  const config = cfg.workstation.printerConfig;
  if (spec.kind === 'emulator') return emulatedPrinter(config);
  if (!epwa) return null;
  if (spec.kind === 'queue') return systemQueuePrinter(epwa, spec.id, config);
  if (spec.kind === 'tcp') return networkPrinter(epwa, spec.host, spec.port || 9100, config);
  return null;
}

async function updateDeviceState() {
  const before = { ...deviceState };
  await computeDeviceState();
  // Отключение устройства — свой предупреждающий звук (ТЗ 5.1), не путать с «неверно».
  if ((before.scanner === 'ready' && deviceState.scanner === 'disconnected') || (before.printer !== 'disconnected' && before.printer !== 'none' && deviceState.printer === 'disconnected')) sound.play('device');
  scheduleRender();
}

async function computeDeviceState() {
  const real = scanners.filter((s) => s.transport !== 'keyboard');
  const anyScanner = real.length ? real : scanners;
  deviceState.scanner = !anyScanner.length ? 'none' : anyScanner.some((s) => s.connected) ? 'ready' : 'disconnected';
  const p = devices.get('label-printer');
  deviceState.printer = p ? (await p.getStatus().catch(() => ({ status: 'unknown' }))).status : 'none';
  if (p?.emulator) deviceState.printer = p.connected && p.mode !== 'offline' ? 'ready' : 'disconnected';
  scheduleRender();
}

function emulator() { return scanners.find((s) => s.emulator); }
function emulatorPrinter() { const p = devices.get('label-printer'); return p?.emulator ? p : null; }

// ---------- Этикетки: растеризация под DPI принтера ----------
function canvasOf(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
  g.fillStyle = '#000';
  return { c, g };
}

/** Текст в битмап — встроенные шрифты принтера кириллицы не знают (ТЗ 8.5). */
function textMono(lines, { width, size, weight = 600 }) {
  const lineH = Math.round(size * 1.25);
  const { c, g } = canvasOf(width, lineH * lines.length + 2);
  g.textBaseline = 'top';
  lines.forEach((line, i) => {
    g.font = `${i === 0 ? 700 : weight} ${i === 0 ? Math.round(size * 1.2) : size}px "Helvetica Neue", Arial, "Noto Sans", sans-serif`;
    g.fillText(line, 0, i * lineH, width);
  });
  return { mono: toMono(g.getImageData(0, 0, c.width, c.height)), canvas: c };
}

/**
 * Этикетка так, как её напечатает принтер: те же точки, что уходят в TSPL/ZPL
 * (битмапы и штрихкоды с целым модулем), со смещением калибровки. Это и есть
 * «бумажка» эмулятора — не макет, а растр задания.
 */
function labelImage(label, config) {
  const c = { ...DEFAULT_PRINTER, ...config };
  const w = mmToDots(c.widthMm, c.dpi);
  const h = mmToDots(c.heightMm, c.dpi);
  const { c: canvas, g } = canvasOf(w, h);
  const ox = mmToDots(c.offsetXmm, c.dpi);
  const oy = mmToDots(c.offsetYmm, c.dpi);
  for (const el of label.elements) {
    if (el.type === 'image') {
      const { width, height, rowBytes, bits } = el.mono;
      const img = g.createImageData(width, height);
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const on = bits[y * rowBytes + (x >> 3)] & (0x80 >> (x & 7));
        const i = (y * width + x) * 4;
        const v = on ? 0 : 255;
        img.data[i] = v; img.data[i + 1] = v; img.data[i + 2] = v; img.data[i + 3] = 255;
      }
      g.putImageData(img, el.x + ox, el.y + oy);
    } else if (el.type === 'datamatrix') {
      // Растра DataMatrix у страницы нет (кодирует принтер): предпросмотр — рамка
      // нужного размера с точками-«модулями», а сам код — подписью под ней.
      const side = (el.module || 6) * 26;
      g.fillRect(el.x + ox, el.y + oy, 2, side);
      g.fillRect(el.x + ox, el.y + oy + side - 2, side, 2);
      for (let i = 0; i < side; i += (el.module || 6) * 2) { g.fillRect(el.x + ox + i, el.y + oy, el.module || 6, el.module || 6); g.fillRect(el.x + ox + side - (el.module || 6), el.y + oy + i, el.module || 6, el.module || 6); }
    } else if (el.type === 'barcode') {
      let x = el.x + ox;
      code128Modules(el.text).forEach((m, i) => {
        if (i % 2 === 0) g.fillRect(x, el.y + oy, m * (el.module || 2), el.height);
        x += m * (el.module || 2);
      });
    }
  }
  return canvas.toDataURL('image/png');
}

function labelPaper(l) {
  return el('div', { class: `paper${l.out === false ? ' is-lost' : ''}` }, l.image ? el('img', { src: l.image, alt: l.code || '' }) : el('span', { text: l.code || '' }));
}

async function imageFromData(src) {
  const img = new Image();
  img.decoding = 'sync';
  img.src = src;
  await img.decode();
  return img;
}

/**
 * Стикер площадки → этикетка для принтера: картинка во всю этикетку в точках
 * принтера, порог без дизеринга. Для 'model' (демо) — свой макет: надпись
 * растром, штрихкод — командой принтера.
 */
async function rasterizeSticker(sticker, config) {
  const c = { ...DEFAULT_PRINTER, ...config };
  const w = mmToDots(c.widthMm, c.dpi);
  const h = mmToDots(c.heightMm, c.dpi);
  if (sticker.format === 'model') {
    const m = sticker.model;
    const text = textMono([m.title, ...m.lines], { width: w - mmToDots(6, c.dpi), size: Math.round(h / 11) });
    const label = {
      elements: [
        { type: 'image', x: mmToDots(3, c.dpi), y: mmToDots(2, c.dpi), mono: text.mono },
        { type: 'barcode', x: mmToDots(4, c.dpi), y: Math.round(h * 0.52), height: Math.round(h * 0.36), module: c.dpi >= 300 ? 3 : 2, text: m.code },
      ],
    };
    label.preview = { image: labelImage(label, c), code: m.code };
    return label;
  }
  const mime = { png: 'image/png', svg: 'image/svg+xml', pdf: 'application/pdf' }[sticker.format];
  if (!mime) throw Object.assign(new Error('label.format'), { code: 'label.format', definite: true });
  let img;
  try {
    img = await imageFromData(`data:${mime};base64,${sticker.data}`);
  } catch {
    // PDF в <img> умеет только WebKit; в WebView2 этикетку Ozon так не растеризовать (ozon.js).
    throw Object.assign(new Error('label.unsupported'), { code: sticker.format === 'pdf' ? 'label.pdfUnsupported' : 'label.decode', definite: true });
  }
  const { c: canvas, g } = canvasOf(w, h);
  g.imageSmoothingEnabled = sticker.format !== 'png';
  g.drawImage(img, 0, 0, w, h);
  const label = { elements: [{ type: 'image', x: 0, y: 0, mono: toMono(g.getImageData(0, 0, w, h)) }] };
  label.preview = { image: labelImage(label, c), code: sticker.code };
  return label;
}

/** Этикетка изделия (модуль 2): название и масса растром, код — DataMatrix (КИЗ) или Code 128 (серийный). */
async function productionLabel({ product, code, raw, grams, kind }, config) {
  const c = { ...DEFAULT_PRINTER, ...config };
  const w = mmToDots(c.widthMm, c.dpi);
  const h = mmToDots(c.heightMm, c.dpi);
  const text = textMono([productName(product || {}), `${formatWeight(grams)}`, kind === 'kiz' ? displayMarking(code) : code], { width: Math.round(w * 0.55), size: Math.round(h / 10) });
  const m = c.dpi >= 300 ? 8 : 6;
  const label = { elements: [
    { type: 'image', x: mmToDots(3, c.dpi), y: mmToDots(3, c.dpi), mono: text.mono },
    kind === 'kiz'
      ? { type: 'datamatrix', x: w - m * 26 - mmToDots(3, c.dpi), y: mmToDots(3, c.dpi), module: m, text: raw, gs1: true }
      : { type: 'barcode', x: mmToDots(3, c.dpi), y: Math.round(h * 0.55), height: Math.round(h * 0.32), module: c.dpi >= 300 ? 3 : 2, text: code },
  ] };
  label.preview = { image: labelImage(label, c), code, orderId: null };
  return label;
}

/** Масса — внутри граммы, показ по настройке организации (ТЗ 8.5). */
function formatWeight(grams) {
  if (grams == null) return '—';
  const unit = cfg.org.settings.weightUnit || 'g';
  const nf = (v, d) => new Intl.NumberFormat(t.lang === 'pseudo' ? 'en' : t.lang, { maximumFractionDigits: d }).format(v);
  if (unit === 'kg') return `${nf(grams / 1000, 3)} ${t('unit.kg')}`;
  if (unit === 'lb') return `${nf(grams / 453.59237, 2)} ${t('unit.lb')}`;
  if (unit === 'oz') return `${nf(grams / 28.349523125, 1)} ${t('unit.oz')}`;
  return `${nf(grams, 1)} ${t('unit.g')}`;
}

async function seedProduction() {
  const mug = DEMO_PRODUCTS[3];
  const shoes = DEMO_PRODUCTS[5];
  await production.setProduct({ barcode: mug.barcode, gtin: mug.gtin, name: mug.name, nameEn: mug.nameEn, minG: 345, maxG: 365, marked: false, serialPrefix: 'MUG' });
  await production.setProduct({ barcode: shoes.barcode, gtin: shoes.gtin, name: shoes.name, nameEn: shoes.nameEn, minG: 780, maxG: 820, marked: true });
  await production.importCodes(Array.from({ length: 10 }, (_, i) => makeKiz(shoes.gtin, `PRD${String(i + 1).padStart(10, '0')}`)));
}

async function printCalibration() {
  const printer = devices.get('label-printer');
  if (!printer) { toast(t('devices.noPrinter')); return; }
  const code = `TEST${randomId(6)}`;
  const c = { ...DEFAULT_PRINTER, ...cfg.workstation.printerConfig };
  const text = textMono([t('devices.testLabelTitle'), `${c.widthMm}×${c.heightMm} мм · ${c.dpi} dpi`], { width: mmToDots(c.widthMm - 6, c.dpi), size: Math.round(mmToDots(c.heightMm, c.dpi) / 12) });
  const testLabel = calibrationLabel(c, code, text.mono);
  const bytes = compileLabel(testLabel, c);
  ui.calibration = { code, at: Date.now(), ok: false };
  try {
    await printer.execute({ kind: 'print', bytes, preview: { image: labelImage(testLabel, c), code }, jobName: 'Packplace test' });
    toast(t('devices.testPrinted'));
  } catch (error) {
    toast(reasonText(error.code || 'printer.disconnected'));
  }
  render();
}

// ---------- Отрисовка ----------
/** Прокручиваемые области экранов; ключ — их класс (он у каждой области свой). */
const UNKNOWN_BARCODE = '4607000009994';
const SCROLLERS = ['.panel', '.tabs', '.op__main', '.login__main', '.setup', '.center'];

function render() {
  const app = $('app');
  root.dataset.view = view;
  if (view === 'boot') return;
  // Разметка пересобирается целиком; прокрутку областей запоминаем и возвращаем,
  // иначе любое обновление (список сертификатов, событие координатора) кидало наверх.
  const scrolled = SCROLLERS.map((sel) => [sel, document.querySelector(`#app ${sel}`)?.scrollTop || 0]);
  const drawerScroll = $('emulator')?.scrollTop || 0;
  app.replaceChildren(
    view === 'setup' ? renderSetup()
      : view === 'login' ? renderLogin()
        : view === 'operator' ? renderOperator()
          : renderConsole(),
  );
  const drawer = $('emulator');
  drawer.hidden = !(emulatorOpen && view !== 'setup' && coordinator);
  root.classList.toggle('emu-open', !drawer.hidden);
  if (!drawer.hidden) drawer.replaceChildren(renderEmulator());
  for (const [sel, top] of scrolled) { const node = document.querySelector(`#app ${sel}`); if (node && top) node.scrollTop = top; }
  if (!drawer.hidden && drawerScroll) drawer.scrollTop = drawerScroll;
  fitBar();
  saveUiState();
}

/**
 * Шапка в одну строку при любой ширине и любом языке. Пороги по ширине не годятся:
 * длина подписей зависит от языка, роли и набора кнопок экрана. Поэтому шапка
 * уступает по шагам, пока название места не перестанет обрезаться: подписи
 * устройств → роль → «Packplace» → имя (остаётся аватар). Уступки — классы fit-N.
 */
const FIT_STEPS = 4;
function fitBar() {
  const bar = document.querySelector('.bar');
  if (!bar) return;
  const ws = bar.querySelector('.bar__ws');
  const tight = () => bar.scrollWidth > bar.clientWidth + 1 || (ws && ws.scrollWidth > ws.clientWidth + 1);
  for (let i = 1; i <= FIT_STEPS; i++) bar.classList.remove(`fit-${i}`);
  for (let i = 1; i <= FIT_STEPS && tight(); i++) bar.classList.add(`fit-${i}`);
}
new ResizeObserver(() => fitBar()).observe(document.documentElement);

/** Честный знак: none — проверка не настроена; unknown — ещё не спрашивали; ready/degraded. */
function kizState() {
  if (!cfg.demo && !cfg.integrations.gismt.enabled) return 'none';
  if (isRemote()) {
    const k = coordinator?.status.gismt?.state || coordinator?.status.kiz;
    return k === 'online' ? 'ready' : k === 'expiring' ? 'expiring' : k === 'degraded' || k === 'expired' || k === 'none' ? 'degraded' : 'idle';
  }
  // Сначала — сеанс подписанта: без токена проверять нечем, сколько бы сеть ни работала.
  const g = gismt?.status().state;
  if (g === 'none' || g === 'expired') return 'degraded';
  if (g === 'expiring') return 'expiring';
  const st = coordinator?.status.kiz;
  return st === 'online' ? 'ready' : st === 'degraded' ? 'degraded' : 'idle';
}

function topBar(extra = []) {
  const configured = cfg.demo || isRemote() || activeMarketplaces().length > 0;
  const integ = Object.values(coordinator?.status.integrations || {});
  let netState = !navigator.onLine && !cfg.demo ? 'offline' : !configured ? 'none' : integ.includes('degraded') ? 'degraded' : integ.length ? 'ready' : 'unknown';
  // Облачный координатор: связь с сервером важнее площадок — без неё только пакет аренд (ТЗ 8.2).
  if (isRemote()) netState = coordinator?.status.mode === 'offline' ? 'offline' : integ.includes('degraded') ? 'degraded' : 'ready';
  const dot = (name, state, label) => el('span', { class: `dev dev--${state}`, title: label }, [icon(name, 18), el('span', { class: 'dev__label', text: label })]);
  return el('header', { class: 'bar' }, [
    el('div', { class: 'bar__brand' }, [el('span', { class: 'bar__logo', 'aria-hidden': 'true' }, icon('box', 18)), el('b', { text: t('app.title') }), el('span', { class: 'bar__ws', text: cfg.workstation.name || cfg.workstation.id })]),
    el('div', { class: 'bar__devices' }, [
      dot('scanner', deviceState.scanner, t(`device.scanner.${deviceState.scanner}`)),
      dot('printer', deviceState.printer === 'unknown' ? 'ready' : deviceState.printer, t(`device.printer.${deviceState.printer}`)),
      dot('wifi', netState, isRemote() ? t(`device.server.${netState}`, { n: coordinator?.status.pending || 0 }) : t(`device.net.${netState}`)),
      dot('kiz', kizState(), t(`device.kiz.${kizState()}`)),
    ]),
    el('div', { class: 'bar__extra' }, [langSwitch(), ...extra]),
  ]);
}

// ----- Первый запуск -----
function renderSetup() {
  const create = el('form', { class: 'setup__form', 'data-mode': 'solo', onsubmit: async (e) => {
    e.preventDefault();
    const data = new FormData(e.target);
    if (String(data.get('pin')).length < PIN_MIN) { toast(t('setup.pinShort')); return; }
    cfg = defaultConfig();
    cfg.org.name = String(data.get('org')).trim();
    cfg.org.inn = String(data.get('inn')).trim();
    cfg.workstation.name = String(data.get('ws')).trim() || t('setup.wsPlaceholder');
    const pin = await hashPin(String(data.get('pin')));
    cfg.users.push({ id: 'U1', name: String(data.get('name')).trim(), role: 'owner', lang: cfg.org.lang, pin, cardVersion: 1 });
    await saveConfig();
    await boot();
  } }, [
    el('div', { class: 'setup__pair' }, [
      field(t('setup.org'), el('input', { name: 'org', required: true, autocomplete: 'organization' })),
      field(t('setup.inn'), el('input', { name: 'inn', inputmode: 'numeric', pattern: '\\d{10}|\\d{12}', placeholder: t('setup.innPlaceholder') })),
    ]),
    field(t('setup.ws'), el('input', { name: 'ws', placeholder: t('setup.wsPlaceholder') })),
    el('div', { class: 'setup__pair' }, [
      field(t('setup.name'), el('input', { name: 'name', required: true, autocomplete: 'name' })),
      field(t('setup.pin'), el('input', { name: 'pin', required: true, inputmode: 'numeric', type: 'password', minlength: PIN_MIN, maxlength: PIN_MAX, pattern: '\\d{4,8}', autocomplete: 'new-password' })),
    ]),
    el('p', { class: 'setup__note', text: t('setup.ownerNote') }),
    el('button', { class: 'btn btn--primary btn--big', type: 'submit', text: t('setup.create') }),
  ]);
  const join = el('form', { class: 'setup__form', 'data-mode': 'join', hidden: true, onsubmit: async (e) => {
    e.preventDefault();
    const data = new FormData(e.target);
    try {
      await registerRemote(String(data.get('url')).trim(), String(data.get('code')).trim(), String(data.get('ws')).trim() || 'WS');
      await boot();
    } catch (error) { toast(reasonText(error.code || 'net.unreachable')); }
  } }, [
    field(t('setup.serverUrl'), el('input', { name: 'url', type: 'url', required: true, placeholder: 'https://packplace.example.ru' })),
    el('div', { class: 'setup__pair' }, [
      field(t('setup.regCode'), el('input', { name: 'code', required: true, inputmode: 'numeric', pattern: '\\d{6}', autocomplete: 'one-time-code' }), t('setup.regCodeHint')),
      field(t('setup.ws'), el('input', { name: 'ws', placeholder: t('setup.wsPlaceholder') })),
    ]),
    el('button', { class: 'btn btn--primary btn--big', type: 'submit', text: t('setup.join') }),
  ]);
  // Формы переключаются без перерисовки — введённое не теряется.
  const choose = (mode) => {
    for (const f of [create, join]) f.hidden = f.dataset.mode !== mode;
    (mode === 'solo' ? create : join).querySelector('input')?.focus();
  };
  const option = (mode, title, text) => el('label', { class: 'mode' }, [
    el('input', { type: 'radio', name: 'setup-mode', value: mode, checked: mode === 'solo', onchange: () => choose(mode) }),
    el('span', { class: 'mode__title', text: title }),
    el('span', { class: 'mode__text', text }),
  ]);
  const steps = ['setup.line.1', 'setup.line.2', 'setup.line.3', 'setup.line.4'];
  return el('main', { class: 'setup' }, [
    el('section', { class: 'setup__intro' }, [
      el('div', { class: 'setup__brand' }, [el('span', { class: 'bar__logo', 'aria-hidden': 'true' }, icon('box', 18)), el('b', { text: t('app.title') }), langSwitch()]),
      el('h1', { class: 'setup__title', text: t('setup.title') }),
      el('p', { class: 'setup__lead', text: t('setup.lead') }),
      el('ol', { class: 'setup__line', 'aria-label': t('setup.lineLabel') }, steps.map((k) => el('li', { text: t(k) }))),
      el('div', { class: 'setup__demo' }, [
        el('a', { class: 'btn', href: '?demo', text: t('setup.tryDemo') }),
        el('span', { text: t('setup.demoNote') }),
      ]),
      !epwa && el('p', { class: 'setup__browser' }, [t('setup.browserNote'), ' ', el('button', { class: 'link', type: 'button', onclick: openInPier, text: t('setup.openInPier') })]),
    ]),
    el('section', { class: 'setup__panel' }, [
      el('h2', { text: t('setup.modeTitle') }),
      el('div', { class: 'modes', role: 'radiogroup' }, [
        option('solo', t('setup.solo'), t('setup.soloText')),
        option('join', t('setup.multi'), t('setup.multiText')),
      ]),
      create,
      join,
    ]),
  ]);
}

function field(label, input, hint) {
  return el('label', { class: 'field' }, [el('span', { class: 'field__label', text: label }), input, hint && el('span', { class: 'field__hint', text: hint })]);
}

async function openInPier() {
  if (await canInstallApp()) launchApp(MANIFEST_URL); else window.open(PIER_DOWNLOAD_URL, '_blank', 'noopener');
}

// ----- Вход -----
function renderLogin() {
  const users = cfg.users.filter((u) => !u.disabled);
  const pad = ui.pinUser ? el('div', { class: 'pin' }, [
    el('div', { class: 'pin__who' }, [el('span', { class: 'avatar avatar--lg', text: initials(ui.pinUser.name) }), el('b', { text: ui.pinUser.name })]),
    el('div', { class: 'pin__dots', 'aria-label': t('login.pin') }, Array.from({ length: Math.max(PIN_MIN, ui.pin.length) }, (_, i) => el('span', { class: i < ui.pin.length ? 'is-on' : '' }))),
    el('div', { class: 'pin__keys' }, ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'back', '0', 'ok'].map((k) => el('button', {
      class: `key${k === 'ok' ? ' key--ok' : ''}`, type: 'button',
      'aria-label': k === 'back' ? t('login.back') : k === 'ok' ? t('login.enter') : k,
      text: k === 'back' ? '⌫' : k === 'ok' ? '→' : k,
      onclick: () => pinKey(k),
    }))),
    el('button', { class: 'link', type: 'button', text: t('login.otherUser'), onclick: () => { ui.pinUser = null; ui.pin = ''; render(); } }),
  ]) : el('div', { class: 'users' }, users.map((u) => el('button', { class: 'user', type: 'button', onclick: () => { ui.pinUser = u; ui.pin = ''; render(); } }, [
    el('span', { class: 'avatar avatar--lg', text: initials(u.name) }),
    el('span', { class: 'user__name', text: u.name }),
    el('span', { class: 'user__role', text: (u.lang || cfg.org.lang) === t.lang ? t(`role.${u.role}`) : `${t(`role.${u.role}`)} · ${langName(u.lang || cfg.org.lang)}` }),
  ])));
  return el('div', { class: 'login' }, [
    topBar(),
    el('main', { class: `login__main${ui.flash === 'wrong' ? ' is-wrong' : ''}` }, [
      el('section', { class: 'login__intro' }, [
        el('p', { class: 'login__org', text: cfg.org.name }),
        el('h1', { class: 'login__ws', text: cfg.workstation.name || cfg.workstation.id }),
        el('p', { class: 'login__what', text: t('login.what') }),
        el('div', { class: 'login__scan' }, [icon('scanner', 28), el('span', { text: t('login.scanCard') })]),
        ui.reason && el('p', { class: 'reason', text: reasonText(ui.reason) }),
        cfg.demo && el('ol', { class: 'guide', 'aria-label': t('guide.title') }, [
          el('li', {}, [el('b', { text: t('guide.1.title') }), el('span', { text: t('guide.1.text') })]),
          el('li', {}, [el('b', { text: t('guide.2.title') }), el('span', { text: t('guide.2.text') })]),
          el('li', {}, [el('b', { text: t('guide.3.title') }), el('span', { text: t('guide.3.text') })]),
        ]),
        cfg.demo && el('div', { class: 'hstack' }, [
          el('a', { class: 'btn', href: location.pathname, text: t('guide.leave') }),
          el('button', { class: 'btn btn--ghost', type: 'button', onclick: resetDemo, text: t('guide.reset') }),
        ]),
      ]),
      el('section', { class: 'login__who' }, [
        el('h2', { text: ui.pinUser ? t('login.pinFor', { name: ui.pinUser.name }) : t('login.who') }),
        pad,
      ]),
    ]),
  ]);
}

const initials = (name) => String(name || '?').split(/\s+/).map((p) => p[0]).join('').slice(0, 2).toUpperCase();

async function pinKey(k) {
  // Новая попытка — старая ошибка («неверный PIN») больше не актуальна.
  clearFeedback();
  if (k === 'back') ui.pin = ui.pin.slice(0, -1);
  else if (k === 'ok') {
    if (await checkPin(ui.pin, ui.pinUser.pin)) { await login(ui.pinUser, 'pin'); return; }
    ui.pin = '';
    rejectLocal('login.badPin');
    return;
  } else if (ui.pin.length < PIN_MAX) {
    ui.pin += k;
    // Длину PIN место не знает (хранится только хэш), поэтому пробуем с четвёртой
    // цифры: префикс длинного PIN с ним самим не совпадёт, так что ложного входа
    // нет, а четырёхзначный PIN не требует нажимать «Войти». Ошибку показывает
    // только «Войти» — иначе каждая цифра выглядела бы неверной попыткой.
    if (ui.pin.length >= PIN_MIN) {
      const user = ui.pinUser;
      const typed = ui.pin;
      render();
      if (await checkPin(typed, user.pin) && ui.pinUser === user && ui.pin === typed) await login(user, 'pin');
      return;
    }
  }
  render();
}
const PIN_MIN = 4;
const PIN_MAX = 8;

window.addEventListener('keydown', (e) => {
  if (view !== 'login' || !ui.pinUser) return;
  if (/^\d$/.test(e.key)) pinKey(e.key);
  else if (e.key === 'Backspace') pinKey('back');
  else if (e.key === 'Enter') pinKey('ok');
});

// ----- Экран оператора -----
function renderOperator() {
  const inst = engine.instance;
  const state = engine.state || {};
  const type = state.type || (state.invoke ? 'invoke' : state.effect ? 'effect' : 'wait');
  const order = inst?.ctx?.orderId ? coordinator.order(inst.ctx.orderId) : null;
  const tone = ui.flash === 'done' ? 'done' : ui.flash === 'wrong' ? 'wrong' : type === 'error' || deviceState.printer === 'disconnected' || deviceState.scanner === 'disconnected' ? 'warn' : type === 'final' ? 'done' : 'idle';
  const deviceProblem = deviceState.scanner === 'disconnected' ? 'scanner' : deviceState.printer === 'disconnected' ? 'printer' : null;
  const prompt = deviceProblem && type !== 'error' ? t(`device.problem.${deviceProblem}`) : tp(state.prompt || 'pack.scanProduct');
  const remaining = Object.values(coordinator.state.orders).filter((o) => o.status === 'new').length;

  const checking = inst?.state === 'check_kiz';
  const items = order ? el('ul', { class: 'items' }, order.items.map((it) => {
    const p = it.product || {};
    const units = order.units.filter((u) => u.barcode === it.barcode);
    // Позиция готова, когда набрана и у каждого маркируемого экземпляра есть код.
    const full = it.done >= it.qty && (!p.marked || units.every((u) => u.kiz));
    // Коды маркировки экземпляров — то, что видно от Честного знака на месте сборки.
    const kizLines = p.marked ? units.map((u) => el('li', { class: `kiz kiz--${u.kiz ? (u.check === 'deferred' ? 'deferred' : 'ok') : checking ? 'checking' : 'wait'}` }, [
      icon(u.kiz ? 'done' : 'kiz', 16),
      el('code', { text: u.kiz ? displayMarking(u.kiz) : t(checking ? 'pack.kizChecking' : 'pack.kizWaiting') }),
      u.kiz && el('span', { class: 'kiz__state', text: t(u.check === 'deferred' ? 'pack.kizDeferred' : 'pack.kizOk') }),
    ])) : [];
    return el('li', { class: `item${full ? ' is-done' : ''}` }, [
      el('div', { class: 'item__row' }, [
        el('span', { class: 'item__check' }, full ? icon('done', 22) : el('span', { class: 'item__count', text: `${it.done}/${it.qty}` })),
        el('span', { class: 'item__text' }, [
          el('span', { class: 'item__name', text: productName(p) }),
          el('span', { class: 'item__meta', text: productMeta(p) }),
        ]),
        p.marked && el('span', { class: 'tag', text: t('pack.marked') }),
      ]),
      kizLines.length ? el('ul', { class: 'kizlist' }, kizLines) : null,
    ]);
  })) : null;

  const current = order ? (order.items.find((it) => it.barcode === inst.ctx.barcode) || order.items[0]) : null;
  const card = current ? el('section', { class: 'order' }, [
    el('div', { class: 'photo', style: `--hue:${current.product?.hue ?? 210}` }, photoOf(current.product) ? el('img', { src: photoOf(current.product), alt: '' }) : el('span', { text: initials(productName(current.product || {})) })),
    el('div', { class: 'order__text' }, [
      el('div', { class: 'order__name', text: productName(current.product || {}) }),
      el('div', { class: 'order__meta', text: productMeta(current.product || {}) }),
      el('div', { class: 'order__id' }, [el('span', { class: `mp mp--${order.marketplace}`, text: mpLabel(order.marketplace) }), el('span', { text: order.externalId })]),
    ]),
  ]) : null;
  // Производство: вместо заказа — изделие, допуск и живое показание весов.
  const isProd = engine.definition.id === productionModule.productionPacking.id;
  const prodProduct = isProd && inst?.ctx?.barcode ? production.product(inst.ctx.barcode) : null;
  const w = ui.weight;
  const inRange = prodProduct && w?.grams != null && w.grams >= prodProduct.minG && w.grams <= prodProduct.maxG;
  const weighPanel = isProd ? el('section', { class: `weigh${w?.stable ? ' is-stable' : ''}${prodProduct && w?.grams > 5 ? (inRange ? ' is-ok' : ' is-bad') : ''}` }, [
    el('div', { class: 'weigh__value', text: w ? formatWeight(w.grams) : '—' }),
    el('div', { class: 'weigh__meta', text: [prodProduct ? t('prod.tolerance', { min: formatWeight(prodProduct.minG), max: formatWeight(prodProduct.maxG) }) : null, w ? t(w.stable ? 'prod.stable' : 'prod.unstable') : t('prod.noScale')].filter(Boolean).join(' · ') }),
    prodProduct && el('div', { class: 'weigh__name', text: productName(prodProduct) }),
    inst?.ctx?.code && el('code', { class: 'weigh__code', text: inst.ctx.kind === 'kiz' ? displayMarking(inst.ctx.code) : inst.ctx.code }),
  ]) : null;
  // Эмулятор принтера: этикетка этого заказа — рядом, как будто вышла из принтера.
  const printed = emulatorPrinter() && order ? ui.labels.find((l) => l.orderId === order.id) : null;
  const paper = printed ? el('figure', { class: 'out' }, [labelPaper(printed), el('figcaption', { text: printed.out ? t('emu.labelOut') : t('emu.labelLost') })]) : null;

  const supervisorPanel = supervisor && supervisor.until > Date.now() ? el('aside', { class: 'super' }, [
    el('div', { class: 'super__who' }, [icon('supervisor', 22), el('b', { text: t('super.title', { name: supervisor.user.name }) })]),
    el('div', { class: 'super__actions' }, (state.commands || []).map((cmd) => el('button', { class: `btn${COMMANDS[cmd]?.supervisor ? ' btn--primary' : ''}`, type: 'button', onclick: () => supervisorCommand(cmd), text: t(`command.${cmd}`) }))),
    el('button', { class: 'link', type: 'button', text: t('super.done'), onclick: () => { supervisor = null; render(); } }),
  ]) : null;

  // Рельс линии: шаги процесса, пройденные, текущий и ненужный (товар без маркировки).
  const stages = engine.definition.stages || [];
  const finished = type === 'final' || ui.flash === 'done';
  const cur = finished ? stages.length : stages.findIndex((st) => st.states.includes(inst?.state));
  const skipKiz = (st) => st.optional === 'marked' && order && !order.items.some((it) => it.product?.marked);
  const rail = stages.length ? el('ol', { class: 'line', 'aria-label': t('line.label') }, stages.map((st, i) => {
    const status = skipKiz(st) ? 'skip' : i < cur ? 'done' : i === cur ? 'now' : 'next';
    return el('li', { class: `line__step is-${status}`, 'aria-current': status === 'now' ? 'step' : null }, [
      el('span', { class: 'line__mark' }, status === 'done' ? icon('done', 18) : el('span', { text: String(i + 1) })),
      el('span', { class: 'line__title', text: tp(st.title) }),
    ]);
  })) : null;
  const needsSupervisor = state.requires === 'supervisor';
  const toneClass = needsSupervisor && !ui.flash ? 'super' : tone;

  return el('div', { class: `op op--${toneClass}` }, [
    topBar([
      el('span', { class: 'chip-wf', text: t(`workflow.${engine.definition.id}`) }),
      el('span', { class: 'who' }, [el('span', { class: 'avatar', text: initials(session.user.name) }), el('span', { class: 'who__name', text: session.user.name })]),
      can('console') && el('button', { class: 'btn btn--ghost', type: 'button', onclick: () => { view = 'console'; render(); }, text: t('nav.console') }),
    ]),
    rail,
    urgentStrip(inst),
    el('main', { class: 'op__main' }, [
      el('section', { class: 'task' }, [
        el('span', { class: 'task__icon' }, icon(deviceProblem && type !== 'error' ? deviceProblem : ui.flash === 'done' ? 'done' : needsSupervisor ? 'supervisor' : state.icon || 'product', 56)),
        el('h1', { class: 'prompt', 'aria-live': 'assertive', text: ui.flash === 'done' ? tp(engine.definition.states[inst?.state]?.prompt || 'pack.done') : prompt }),
        ui.reason && ui.flash !== 'done' && el('p', { class: 'reason', text: reasonText(ui.reason, ui.reasonParams) }),
        needsSupervisor && ui.flash !== 'done' && el('p', { class: 'hint', text: supervisor && supervisor.until > Date.now() ? t('supervisor.how.active') : t('supervisor.how') }),
      ]),
      (card || items || weighPanel) && el('aside', { class: 'work' }, [card, items, weighPanel, paper || (weighPanel && emulatorPrinter() && ui.labels[0] && inst?.ctx?.code && ui.labels[0].code === inst.ctx.code ? el('figure', { class: 'out' }, [labelPaper(ui.labels[0]), el('figcaption', { text: t('emu.labelOut') })]) : null)]),
    ]),
    supervisorPanel,
    el('footer', { class: 'foot' }, [
      el('div', { class: 'foot__counts' }, [
        el('span', {}, [el('b', { text: String(ui.done) }), ' ', t('pack.counterDone')]),
        el('span', {}, [el('b', { text: String(remaining) }), ' ', t('pack.counterLeft')]),
        el('span', { class: ui.rejected ? 'is-bad' : '' }, [el('b', { text: String(ui.rejected) }), ' ', t('pack.counterBlocked')]),
      ]),
      el('div', { class: 'foot__scans', 'aria-label': t('line.lastScans') }, ui.lastScans.slice(0, 4).map((x) => el('span', { class: `tick tick--${x.kind}` }, [el('time', { text: fmtTime(x.at) }), el('code', { text: x.text })]))),
    ]),
  ]);
}

// Фото из карточки площадки (ТЗ 5.1). CSP страницы не пускает чужие картинки,
// поэтому их скачивает хост (epwa.net.fetch) и страница показывает data:-адрес;
// кеш — в хранилище места, чтобы фото было и без связи.
const photos = new Map();
function photoOf(p) {
  if (!p?.photo || !epwa?.net) return null;
  const hit = photos.get(p.photo);
  if (hit !== undefined) return hit;
  photos.set(p.photo, null);
  (async () => {
    const key = `photo-${p.barcode}`;
    let data = await store.get(key);
    if (!data) {
      const r = await epwa.net.fetch(p.photo, { as: 'bytes', timeout: 15 });
      if (r.status !== 200) return;
      const bytes = r.body ?? r.data;
      const type = r.headers?.['content-type'] || 'image/jpeg';
      if (!/^image\/(jpeg|png|webp)/.test(type)) return;
      data = `data:${type.split(';')[0]};base64,${toBase64(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))}`;
      await store.put(key, data);
    }
    photos.set(p.photo, data);
    scheduleRender();
  })().catch(() => {});
  return null;
}

const counter = (label, value) => el('div', { class: 'counter' }, [el('b', { text: new Intl.NumberFormat(t.lang === 'pseudo' ? 'en' : t.lang).format(value) }), el('span', { text: label })]);
const productName = (p) => (t.lang === 'ru' ? p.name : p.nameEn || p.name) || p.barcode || '';
const productColor = (p) => (t.lang === 'ru' ? p.color : p.colorEn || p.color);
// Пустые значения («—» у товара без размера) не показываются.
const productMeta = (p) => [productColor(p), p.size].filter((x) => x && x !== '—').join(' · ');

// ----- Консоль -----
const TABS = ['orders', 'production', 'returns', 'marking', 'signature', 'supplies', 'journal', 'devices', 'sheet', 'users', 'integrations', 'settings'];
// Группы консоли: работа смены, подпись, история и настройка места — разные задачи разных людей.
const TAB_GROUPS = [
  ['shift', ['orders', 'supplies', 'returns', 'production']],
  ['gismt', ['marking', 'signature']],
  ['history', ['journal']],
  ['setup', ['devices', 'users', 'sheet', 'integrations', 'settings']],
];
function renderConsole() {
  const tabs = TABS.filter((tab) => can(tab === 'supplies' || tab === 'returns' || tab === 'production' ? 'orders' : tab === 'marking' ? 'journal' : tab));
  const gs = gismt.status();
  if (!tabs.includes(consoleTab)) consoleTab = tabs[0] || 'journal';
  const body = {
    orders: renderOrders, production: renderProduction, returns: renderReturns, marking: renderMarking, signature: renderSignature, supplies: renderSupplies, journal: renderJournal, devices: renderDevices,
    sheet: renderSheet, users: renderUsers, integrations: renderIntegrations, settings: renderSettings,
  }[consoleTab];
  return el('div', { class: 'console' }, [
    topBar([
      el('span', { class: 'who' }, [el('span', { class: 'avatar', text: initials(session.user.name) }), el('span', { class: 'who__name', text: session.user.name }), el('span', { class: 'who__role', text: t(`role.${session.user.role}`) })]),
      can('pack') && el('button', { class: 'btn btn--primary', type: 'button', onclick: () => { view = 'operator'; render(); }, text: t('nav.pack') }),
      el('button', { class: 'btn btn--ghost', type: 'button', onclick: () => logout('logout'), text: t('nav.logout') }),
    ]),
    ['grace', 'expired', 'none', 'invalid', 'unchecked', 'seats'].includes(licenseNow().state) && roleRank[session.user.role] >= 3 && el('button', { class: 'alert', type: 'button', onclick: () => { consoleTab = 'settings'; render(); } }, [icon('lock', 18), el('span', { text: t(`license.banner.${licenseNow().state}`, { date: licenseNow().graceUntil ? fmtDateTime(licenseNow().graceUntil) : '' }) })]),
    (gs.state === 'expiring' || gs.state === 'expired') && roleRank[session.user.role] >= 2 && el('button', { class: 'alert', type: 'button', onclick: () => { consoleTab = 'signature'; render(); } }, [icon('kiz', 18), el('span', { text: t(`signature.toast.${gs.state}`) })]),
    el('div', { class: 'console__body' }, [
      el('nav', { class: 'tabs', 'aria-label': t('nav.console') }, TAB_GROUPS.map(([group, list]) => {
        const visible = list.filter((tab) => tabs.includes(tab));
        if (!visible.length) return null;
        return el('div', { class: 'tabs__group' }, [
          el('p', { class: 'tabs__title', text: t(`tabgroup.${group}`) }),
          ...visible.map((tab) => el('button', { class: `tab${tab === consoleTab ? ' is-on' : ''}`, type: 'button', 'aria-current': tab === consoleTab ? 'page' : null, onclick: () => { consoleTab = tab; ui.supplyScan = null; render(); } }, [
            el('span', { text: t(`tab.${tab}`) }),
            badgeFor(tab),
          ])),
        ]);
      })),
      el('section', { class: 'panel' }, withLead(body(), el('p', { class: 'panel__lead', text: t(`tablead.${consoleTab}`) }))),
    ]),
  ]);
}

/** Описание страницы — сразу под заголовком, а не над ним. */
function withLead(content, lead) {
  const list = [].concat(content).filter(Boolean);
  const at = list.findIndex((n) => n?.classList?.contains('panel__head'));
  if (at < 0) return [lead, ...list];
  return [...list.slice(0, at + 1), lead, ...list.slice(at + 1)];
}

/** Сколько ждёт внимания на вкладке — чтобы старший видел, куда идти, не открывая всё подряд. */
/** «через 1 ч 20 мин» / «просрочено на 25 мин» до срока отгрузки. */
function shipLeft(shipBy) {
  const ms = Date.parse(shipBy) - Date.now();
  const abs = Math.abs(ms);
  const h = Math.floor(abs / 3600000);
  const m = Math.floor((abs % 3600000) / 60000);
  return t(ms >= 0 ? 'urgent.in' : 'urgent.overdue', { h, m });
}

/**
 * Срочные заказы на экране упаковщика (режим «от товара»): что взять первым, пока
 * перед ним коробка другого товара. В режиме «от задания» не нужна — там система
 * и так выдаёт заказы по сроку.
 */
function urgentStrip(inst) {
  if (engine?.definition?.id !== 'fbs-packing') return null;
  const urgent = urgentOrders(coordinator.state).filter((o) => o.id !== inst?.ctx?.orderId);
  if (!urgent.length) return null;
  const first = urgent[0];
  const names = [...new Set(first.items.map((it) => productName(coordinator.state.products[it.barcode] || { barcode: it.barcode })))].join(', ');
  const overdue = Date.parse(first.shipBy) < Date.now();
  return el('div', { class: `urgent${overdue ? ' urgent--late' : ''}`, role: 'status' }, [
    el('b', { text: t('urgent.title') }),
    el('span', { text: `${names} — ${shipLeft(first.shipBy)}` }),
    urgent.length > 1 && el('span', { class: 'urgent__more', text: t('urgent.more', { n: urgent.length - 1 }) }),
  ]);
}

function badgeFor(tab) {
  const s = coordinator.state;
  const n = tab === 'orders' ? Object.values(s.orders).filter((o) => o.status === 'review').length + (s.conflicts?.length || 0) + urgentOrders(s).length
    : tab === 'returns' ? Object.values(s.returns || {}).filter((r) => r.status === 'quarantine').length
      : tab === 'marking' ? Object.values(s.marking || {}).filter((m) => m.status === 'quarantine' && !m.decision).length
        : tab === 'signature' ? Object.values(s.documents || {}).filter((d) => d.status === 'draft').length
          : tab === 'supplies' ? Object.values(s.orders).filter((o) => o.status === 'assembled' && !o.supplyId).length
            : 0;
  return n ? el('span', { class: 'tab__badge', text: String(n) }) : null;
}

function table(headers, rows, empty) {
  if (!rows.length) return el('p', { class: 'empty-state', text: empty });
  return el('div', { class: 'table-wrap' }, el('table', { class: 'table' }, [
    el('thead', {}, el('tr', {}, headers.map((h) => el('th', { text: h })))),
    el('tbody', {}, rows.map((r) => el('tr', {}, r.map((c) => el('td', {}, c ?? ''))))),
  ]));
}

function statusTag(status) { return el('span', { class: `status status--${status}`, text: t(`status.${status}`) }); }

/** Срочные для старшего: срок близко или прошёл, а заказ никто не взял. */
function renderUrgent(s) {
  const urgent = urgentOrders(s);
  if (!urgent.length) return [];
  const hours = Number(s.org?.settings?.urgentHours) || URGENT_HOURS;
  return [
    el('h3', { text: t('urgent.consoleTitle', { n: urgent.length }) }),
    el('p', { class: 'hint', text: t(s.org?.settings?.urgentPolicy === 'block' ? 'urgent.consoleBlock' : 'urgent.consoleWarn', { hours }) }),
    table([t('orders.col.order'), t('orders.col.items'), t('orders.col.shipBy')], urgent.map((o) => [
      el('span', {}, [el('span', { class: `mp mp--${o.marketplace}`, text: mpLabel(o.marketplace) }), ' ', o.externalId]),
      o.items.map((it) => `${productName(s.products[it.barcode] || { barcode: it.barcode })} ×${it.qty}`).join(', '),
      el('span', { class: Date.parse(o.shipBy) < Date.now() ? 'late' : 'soon', text: `${fmtDateTime(Date.parse(o.shipBy))} · ${shipLeft(o.shipBy)}` }),
    ]), ''),
  ];
}

function renderOrders() {
  const s = coordinator.state;
  const orders = Object.values(s.orders).sort((a, b) => Date.parse(a.shipBy || 0) - Date.parse(b.shipBy || 0));
  const review = orders.filter((o) => o.status === 'review' || o.review);
  const counts = {};
  for (const o of orders) counts[o.status] = (counts[o.status] || 0) + 1;
  return [
    el('div', { class: 'panel__head' }, [el('h2', { text: t('tab.orders') }), el('button', { class: 'btn', type: 'button', onclick: async () => { await coordinator.sync(); toast(t('orders.synced')); render(); }, text: t('orders.sync') })]),
    el('div', { class: 'stats' }, ['new', 'leased', 'assembled', 'in_supply', 'review', 'cancelled'].map((st) => counter(t(`status.${st}`), counts[st] || 0))),
    review.length ? el('h3', { text: t('orders.review') }) : null,
    review.length ? table([t('orders.col.order'), t('orders.col.reason'), ''], review.map((o) => [
      `${o.marketplace.toUpperCase()} ${o.externalId}`, reasonText(o.review?.reason || 'lease.expired'),
      el('button', { class: 'btn btn--small', type: 'button', onclick: async () => { await coordinator.resolveReview({ orderId: o.id, action: o.status === 'review' ? 'return' : 'ack' }).catch((e) => toast(reasonText(e.code))); render(); }, text: o.status === 'review' ? t('orders.returnToPool') : t('orders.ack') }),
    ]), '') : null,
    ...(coordinator.state.conflicts?.length ? [
      el('h3', { text: t('orders.conflicts') }),
      el('p', { class: 'hint', text: t('orders.conflictsNote') }),
      table([t('orders.col.order'), t('orders.col.reason'), ''], coordinator.state.conflicts.map((c, i) => [
        c.orderId, reasonText(c.code),
        el('button', { class: 'btn btn--small', type: 'button', onclick: async () => { await coordinator.resolveConflict(i); render(); }, text: t('orders.ack') }),
      ]), ''),
    ] : []),
    ...renderUrgent(s),
    el('h3', { text: t('orders.all') }),
    table([t('orders.col.order'), t('orders.col.items'), t('orders.col.shipBy'), t('orders.col.status'), t('orders.col.lease')], orders.map((o) => [
      el('span', {}, [el('span', { class: `mp mp--${o.marketplace}`, text: mpLabel(o.marketplace) }), ' ', o.externalId]),
      o.items.map((it) => `${productName(s.products[it.barcode] || { barcode: it.barcode })} ×${it.qty}`).join(', '),
      o.shipBy ? fmtDateTime(Date.parse(o.shipBy)) : '—',
      statusTag(o.status),
      o.lease && s.leases[o.lease] ? `${s.leases[o.lease].workstation} · ${t('orders.until', { time: fmtTime(s.leases[o.lease].expiresAt) })}` : '',
    ]), t('orders.empty')),
  ];
}

function renderProduction() {
  const st = production.state;
  const products = Object.values(st.products);
  const num = (p, key) => el('input', { class: 'num', type: 'number', value: p[key], onchange: async (e) => { await production.setProduct({ barcode: p.barcode, [key]: Number(e.target.value) }); render(); } });
  return [
    el('div', { class: 'panel__head' }, [el('h2', { text: t('tab.production') })]),
    el('p', { class: 'hint', text: t('prodTab.how') }),
    el('div', { class: 'stats' }, [counter(t('prodTab.made'), st.items.length), counter(t('prodTab.reworkCount'), st.rejects.filter((r) => r.decision === 'rework').length), counter(t('prodTab.scrapCount'), st.rejects.filter((r) => r.decision === 'scrap').length)]),
    el('h3', { text: t('prodTab.products') }),
    table([t('orders.col.items'), t('prodTab.min'), t('prodTab.max'), t('prodTab.marking'), t('prodTab.codesLeft')], products.map((p) => [
      productName(p), num(p, 'minG'), num(p, 'maxG'),
      p.marked ? t('prodTab.kiz') : t('prodTab.serial'),
      p.marked ? el('span', { class: `status status--${production.available(p.gtin) ? 'completed' : 'wrong'}`, text: String(production.available(p.gtin)) }) : '—',
    ]), t('prodTab.noProducts')),
    el('div', { class: 'hstack' }, [
      el('label', { class: 'btn' }, [t('prodTab.import'), el('input', { type: 'file', accept: '.txt,.csv', hidden: true, onchange: async (e) => {
        const text = await e.target.files[0]?.text();
        if (!text) return;
        const { added } = await production.importCodes(text.split('\n').map((l) => l.split(/[\t;]/)[0]).filter(Boolean));
        toast(t('prodTab.imported', { n: added }));
        render();
      } })]),
    ]),
    el('p', { class: 'hint', text: t('prodTab.importNote') }),
    el('h3', { text: t('prodTab.log') }),
    table([t('journal.col.time'), t('orders.col.items'), t('prodTab.weight'), t('prodTab.code'), t('orders.col.status')],
      [...st.items.map((x) => ({ ...x, ok: true })), ...st.rejects].sort((a, b) => b.at - a.at).slice(0, 100).map((x) => [
        fmtTime(x.at), productName(st.products[x.barcode] || { barcode: x.barcode }), formatWeight(x.grams),
        x.code ? el('code', { text: x.code.startsWith('01') ? displayMarking(x.code) : x.code }) : '—',
        el('span', { class: `status status--${x.ok ? 'completed' : 'wrong'}`, text: t(x.ok ? 'prodTab.ok' : `prodTab.${x.decision}`) }),
      ]), t('prodTab.empty')),
  ];
}

function renderReturns() {
  const s = coordinator.state;
  const list = Object.values(s.returns || {}).sort((a, b) => b.at - a.at);
  const waiting = list.filter((r) => r.status === 'quarantine');
  const orderName = (id) => { const o = s.orders[id]; return o ? `${mpLabel(o.marketplace)} ${o.externalId}` : id; };
  const rows = waiting.flatMap((r) => r.items.map((it, index) => ({ r, it, index }))).filter(({ it }) => !it.decision);
  return [
    el('div', { class: 'panel__head' }, [el('h2', { text: t('tab.returns') })]),
    el('p', { class: 'hint', text: t('returns.how') }),
    el('h3', { text: t('returns.quarantine') }),
    table([t('orders.col.order'), t('orders.col.items'), t('orders.col.kiz'), t('returns.col.condition'), ''], rows.map(({ r, it, index }) => [
      orderName(r.orderId),
      el('span', {}, [productName(s.products[it.barcode] || { barcode: it.barcode }), !it.inOrder && el('span', { class: 'status status--wrong', text: t('returns.notInOrder') })]),
      it.cis ? el('span', {}, [el('code', { text: displayMarking(it.cis) }), ' ', el('span', { class: `status status--${it.kizMatches ? 'completed' : 'wrong'}`, text: t(it.kizMatches ? 'returns.kizMatches' : 'returns.kizOther') })]) : '—',
      el('span', { class: `status status--${it.condition === 'good' ? 'completed' : 'wrong'}`, text: t(`returns.condition.${it.condition}`) }),
      el('div', { class: 'hstack' }, [
        el('button', { class: 'btn btn--small btn--primary', type: 'button', disabled: it.condition !== 'good', onclick: async () => {
          try { await coordinator.resolveReturn({ returnId: r.id, index, decision: 'restock' }); toast(t(it.cis ? 'returns.restockedDoc' : 'returns.restocked')); } catch (e) { toast(reasonText(e.code, e.params)); }
          render();
        }, text: t('returns.restock') }),
        el('button', { class: 'btn btn--small', type: 'button', onclick: async () => { await coordinator.resolveReturn({ returnId: r.id, index, decision: 'writeOff' }); render(); }, text: t('orders.writeOff') }),
      ]),
    ]), t('returns.empty')),
    el('h3', { text: t('returns.all') }),
    table([t('journal.col.time'), t('orders.col.order'), t('orders.col.items'), t('orders.col.status')], list.map((r) => [
      fmtDateTime(r.at), orderName(r.orderId), String(r.items.length), t(`returns.status.${r.status}`),
    ]), t('returns.none')),
  ];
}

function renderMarking() {
  const s = coordinator.state;
  const codes = Object.values(s.marking).sort((a, b) => b.at - a.at);
  const quarantine = codes.filter((m) => m.status === 'quarantine' && !m.decision);
  const st = kizState();
  const env = cfg.demo ? 'demo' : cfg.integrations.gismt.env;
  const orderName = (id) => { const o = s.orders[id]; return o ? `${mpLabel(o.marketplace)} ${o.externalId}` : '—'; };
  const productOfGtin = (gtin) => Object.values(s.products).find((p) => p.gtin === gtin);
  const deferred = codes.filter((m) => m.check === 'deferred').length;
  return [
    el('div', { class: 'panel__head' }, [el('h2', { text: t('tab.marking') })]),
    el('section', { class: `box box--wide gis gis--${st}` }, [
      el('div', { class: 'gis__head' }, [
        el('span', { class: `dev dev--${st}` }, [icon('kiz', 22)]),
        el('div', {}, [
          el('b', { text: t('integrations.gismt') }),
          el('div', { class: 'muted', text: `${t(`integrations.kiz.${coordinator.status.kiz}`)} · ${t(`marking.env.${env}`)}` }),
        ]),
      ]),
      el('p', { class: 'hint', text: t('marking.how') }),
      deferred ? el('p', { class: 'banner banner--bad', text: t('marking.deferred', { n: deferred }) }) : null,
    ]),
    el('div', { class: 'stats' }, [
      counter(t('marking.status.reserved'), codes.filter((m) => m.status === 'reserved').length),
      counter(t('marking.status.attached'), codes.filter((m) => m.status === 'attached').length),
      counter(t('marking.status.quarantine'), quarantine.length),
    ]),
    quarantine.length ? el('h3', { text: t('orders.quarantine') }) : null,
    quarantine.length ? table([t('orders.col.kiz'), t('orders.col.items'), t('orders.col.reason'), ''], quarantine.map((m) => [
      el('code', { text: displayMarking(m.cis) }), productName(productOfGtin(m.gtin) || { barcode: m.gtin }), reasonText(`kiz.${m.reason}`),
      el('div', { class: 'hstack' }, [
        el('button', { class: 'btn btn--small', type: 'button', onclick: async () => { await coordinator.quarantineResolve({ kizId: m.id, decision: 'writeOff' }); render(); }, text: t('orders.writeOff') }),
        el('button', { class: 'btn btn--small', type: 'button', onclick: async () => { await coordinator.quarantineResolve({ kizId: m.id, decision: 'release' }); render(); }, text: t('orders.release') }),
      ]),
    ]), '') : null,
    el('h3', { text: t('marking.all') }),
    table([t('orders.col.kiz'), t('orders.col.items'), t('orders.col.order'), t('orders.col.status'), t('marking.col.check'), t('journal.col.time')], codes.map((m) => [
      el('code', { text: displayMarking(m.cis) }),
      productName(productOfGtin(m.gtin) || { barcode: m.gtin }),
      orderName(m.orderId),
      el('span', { class: `status status--${m.status === 'quarantine' ? 'wrong' : m.status === 'attached' ? 'completed' : 'leased'}`, text: t(`marking.status.${m.status}`) }),
      m.status === 'quarantine' ? reasonText(`kiz.${m.reason}`) : t(m.check === 'deferred' ? 'pack.kizDeferred' : 'pack.kizOk'),
      fmtTime(m.at),
    ]), t('marking.empty')),
  ];
}

function renderSupplies() {
  const s = coordinator.state;
  const supplies = Object.values(s.supplies).sort((a, b) => b.createdAt - a.createdAt);
  const ready = (mp) => Object.values(s.orders).filter((o) => o.marketplace === mp && o.status === 'assembled' && !o.supplyId).length;
  const failed = s.outbox.filter((x) => x.status !== 'completed');
  return [
    el('div', { class: 'panel__head' }, [el('h2', { text: t('tab.supplies') })]),
    el('div', { class: 'stats' }, activeMarketplaces().map((mp) => el('div', { class: 'counter' }, [
      el('b', { text: String(ready(mp)) }), el('span', { text: t('supply.ready', { mp: mpName(mp, t.lang) }) }),
      ready(mp) ? el('button', { class: 'btn btn--small', type: 'button', onclick: async () => { await coordinator.createSupply(mp); render(); }, text: t('supply.create') }) : null,
    ]))),
    ui.supplyScan && el('div', { class: 'banner' }, [icon('scanner', 22), el('b', { text: t('supply.scanMode') }), el('button', { class: 'btn btn--small', type: 'button', onclick: () => { ui.supplyScan = null; render(); }, text: t('supply.stopScan') })]),
    table([t('supply.col.supply'), t('supply.col.orders'), t('supply.col.scanned'), t('orders.col.status'), ''], supplies.map((x) => [
      `${mpLabel(x.marketplace)} ${x.externalId || x.id.slice(-6)}`,
      String(x.orders.length),
      `${x.scanned.length} / ${x.orders.length}`,
      statusTag(x.status),
      x.status === 'open' ? el('div', { class: 'hstack' }, [
        el('button', { class: 'btn btn--small', type: 'button', onclick: () => { ui.supplyScan = x.id; render(); }, text: t('supply.load') }),
        el('button', { class: 'btn btn--small btn--primary', type: 'button', onclick: async () => { try { await coordinator.closeSupply(x.id); toast(t('supply.closed')); } catch (e) { toast(reasonText(e.code, e.params)); } render(); }, text: t('supply.close') }),
      ]) : '',
    ]), t('supply.empty')),
    el('h3', { text: t('supply.outbox') }),
    table([t('supply.col.task'), t('orders.col.status'), t('supply.col.attempts'), t('orders.col.reason')], failed.map((x) => [
      t(`task.${x.type}`), statusTag(x.status), String(x.attempts), x.code ? reasonText(x.code) : '',
    ]), t('supply.outboxEmpty')),
  ];
}

function renderJournal() {
  const q = ui.journalQuery.trim().toLowerCase();
  const records = journal.records();
  const match = (r) => !q || JSON.stringify([r.event?.payload, r.snapshot?.ctx, r.user, r.reason]).toLowerCase().includes(q);
  const rows = records.filter(match).slice(-300).reverse();
  return [
    el('div', { class: 'panel__head' }, [
      el('h2', { text: t('tab.journal') }),
      el('input', { class: 'jsearch', type: 'search', placeholder: t('journal.search'), value: ui.journalQuery, oninput: (e) => { ui.journalQuery = e.target.value; render(); $('journal-search')?.focus(); }, id: 'journal-search' }),
      el('button', { class: 'btn', type: 'button', onclick: async () => {
        const head = coordinator.head(cfg.workstation.id, shift.id);
        ui.chain = await verifyChain(await store.read(journal.stream), head?.hash);
        render();
      }, text: t('journal.verify') }),
      el('button', { class: 'btn', type: 'button', onclick: exportJournal, text: t('journal.export') }),
    ]),
    ui.chain && el('p', { class: `banner banner--${ui.chain.ok ? 'ok' : 'bad'}`, text: ui.chain.ok ? t('journal.chainOk', { n: ui.chain.count }) : t('journal.chainBroken', { at: ui.chain.brokenAt + 1, reason: reasonText(ui.chain.reason) }) }),
    el('p', { class: 'muted', text: t('journal.shift', { id: shift.id, n: records.length }) }),
    table([t('journal.col.time'), t('journal.col.who'), t('journal.col.event'), t('journal.col.transition'), t('journal.col.result')], rows.map((r) => [
      fmtTime(Date.parse(r.at)),
      userName(r.operator || r.user),
      r.kind === 'session' ? t(`session.${r.action}`) : describeEvent(r.event),
      r.kind === 'session' ? '' : r.from === r.to ? r.to || '' : `${r.from || '∅'} → ${r.to}`,
      r.reason ? el('span', { class: 'status status--wrong', text: reasonText(r.reason, r.params) }) : r.effect ? `${r.effect.key}: ${r.effect.status}` : '',
    ]), t('journal.empty')),
  ];
}

const userName = (id) => cfg.users.find((u) => u.id === id)?.name || id || '';

function describeEvent(e) {
  if (!e) return '';
  const p = e.payload || {};
  if (e.type === 'barcode.scanned') return `${t(`scan.kind.${p.kind || 'product'}`)} ${p.kind === 'kiz' ? displayMarking(p.code) : p.code || ''}`;
  if (e.type === 'operator.command') return `${t('scan.kind.command')} ${p.command}${p.role === 'supervisor' ? ` (${t('role.supervisor')})` : ''}`;
  return t.has(`event.${e.type}`) ? t(`event.${e.type}`) : e.type;
}

function exportJournal() {
  const blob = new Blob([journal.records().map((r) => JSON.stringify(r)).join('\n')], { type: 'application/x-ndjson' });
  const a = el('a', { href: URL.createObjectURL(blob), download: `packplace-${shift.id}.jsonl` });
  document.body.append(a);
  a.click();
  a.remove();
}

function renderDevices() {
  const pc = cfg.workstation.printerConfig;
  const scannerRows = scanners.map((s, i) => [
    t(`device.kind.${s.transport}`), s.id, el('span', { class: `status status--${s.connected ? 'ready' : 'disconnected'}`, text: s.connected ? t('device.ok') : t('device.off') }),
    s.kizAllowed ? t('devices.kizYes') : el('span', { class: 'status status--wrong', text: t('devices.kizNo') }),
    cfg.workstation.scanners[i] ? el('button', { class: 'btn btn--small', type: 'button', onclick: async () => { cfg.workstation.scanners.splice(i, 1); await saveConfig(); await connectDevices(); render(); }, text: t('devices.remove') }) : '',
  ]);
  const num = (key, label, step = 1) => field(label, el('input', { type: 'number', step, value: pc[key], onchange: async (e) => { pc[key] = Number(e.target.value); await saveConfig(); } }));
  const printer = cfg.workstation.printer;
  return [
    el('div', { class: 'panel__head' }, [el('h2', { text: t('tab.devices') })]),
    el('h3', { text: t('devices.scanners') }),
    table([t('devices.col.kind'), t('devices.col.id'), t('orders.col.status'), t('devices.col.kiz'), ''], scannerRows, t('devices.noScanners')),
    el('div', { class: 'hstack' }, [
      el('button', { class: 'btn', type: 'button', disabled: !epwa?.hid, onclick: addHidScanner, text: t('devices.addHid') }),
      el('button', { class: 'btn', type: 'button', disabled: !epwa?.serial, onclick: addSerialScanner, text: t('devices.addSerial') }),
      el('button', { class: 'btn', type: 'button', onclick: async () => { cfg.workstation.scanners.push({ kind: 'keyboard' }); await saveConfig(); await connectDevices(); render(); }, text: t('devices.addKeyboard') }),
      el('button', { class: 'btn', type: 'button', onclick: async () => { cfg.workstation.scanners.push({ kind: 'emulator' }); await saveConfig(); await connectDevices(); render(); }, text: t('devices.addEmulator') }),
    ]),
    el('p', { class: 'hint', text: t('devices.scannerNote') }),
    el('h3', { text: t('devices.scale') }),
    el('p', {}, [t('devices.printerNow'), ' ', el('b', { text: cfg.workstation.scale?.kind === 'serial' ? cfg.workstation.scale.path : devices.get('scale')?.emulator ? t('devices.emulator') : t('devices.noScale') })]),
    el('div', { class: 'hstack' }, [
      el('button', { class: 'btn', type: 'button', disabled: !epwa?.serial, onclick: async () => {
        try { const port = await epwa.serial.requestPort(); cfg.workstation.scale = { kind: 'serial', path: port.path, baudRate: 9600 }; await saveConfig(); await connectDevices(); render(); } catch (e) { if (e?.code !== 'E_CANCELLED') toast(reasonText(e?.code || 'device.error')); }
      }, text: t('devices.addScale') }),
      el('button', { class: 'btn', type: 'button', onclick: async () => { cfg.workstation.scale = { kind: 'emulator' }; await saveConfig(); await connectDevices(); render(); }, text: t('devices.chooseEmulator') }),
      devices.get('scale') && el('button', { class: 'btn', type: 'button', onclick: () => devices.get('scale').execute({ kind: 'tare' }).catch(() => {}), text: t('devices.tare') }),
    ]),
    field(t('devices.weightUnit'), el('select', { onchange: async (e) => { cfg.org.settings.weightUnit = e.target.value; await saveConfig(); render(); } }, ['g', 'kg', 'lb', 'oz'].map((u) => el('option', { value: u, selected: (cfg.org.settings.weightUnit || 'g') === u, text: t(`unit.${u}`) })))),
    el('h3', { text: t('devices.printer') }),
    el('p', {}, [t('devices.printerNow'), ' ', el('b', { text: printer ? printerLabel(printer) : t('devices.noPrinter') })]),
    el('div', { class: 'hstack' }, [
      el('button', { class: 'btn', type: 'button', disabled: !epwa?.printer, onclick: choosePrinterQueue, text: t('devices.chooseQueue') }),
      el('button', { class: 'btn', type: 'button', disabled: !epwa?.net, onclick: chooseNetworkPrinter, text: t('devices.chooseTcp') }),
      el('button', { class: 'btn', type: 'button', onclick: async () => { cfg.workstation.printer = { kind: 'emulator' }; await saveConfig(); await connectDevices(); render(); }, text: t('devices.chooseEmulator') }),
    ]),
    el('div', { class: 'grid' }, [
      field(t('devices.protocol'), el('select', { onchange: async (e) => { pc.protocol = e.target.value; await saveConfig(); } }, ['tspl', 'zpl', 'escpos'].map((p) => el('option', { value: p, selected: pc.protocol === p, text: p.toUpperCase() })))),
      field(t('devices.dpi'), el('select', { onchange: async (e) => { pc.dpi = Number(e.target.value); await saveConfig(); } }, [203, 300, 600].map((d) => el('option', { value: d, selected: pc.dpi === d, text: `${d} dpi` })))),
      num('widthMm', t('devices.width')), num('heightMm', t('devices.height')), num('gapMm', t('devices.gap'), 0.5),
      num('speed', t('devices.speed')), num('density', t('devices.density')),
      num('offsetXmm', t('devices.offsetX'), 0.5), num('offsetYmm', t('devices.offsetY'), 0.5),
      field(t('devices.direction'), el('select', { onchange: async (e) => { pc.direction = Number(e.target.value); await saveConfig(); } }, [0, 1].map((d) => el('option', { value: d, selected: pc.direction === d, text: d ? '180°' : '0°' })))),
    ]),
    el('div', { class: 'hstack' }, [
      el('button', { class: 'btn btn--primary', type: 'button', onclick: printCalibration, text: t('devices.testLabel') }),
      ui.calibration && el('span', { class: `status status--${ui.calibration.ok ? 'ready' : 'leased'}`, text: ui.calibration.ok ? t('devices.calibrationOk') : t('devices.calibrationWait', { code: ui.calibration.code }) }),
    ]),
    el('p', { class: 'hint', text: t('devices.printerNote') }),
  ];
}

const printerLabel = (p) => (p.kind === 'queue' ? p.name || p.id : p.kind === 'tcp' ? `${p.host}:${p.port || 9100}` : t('devices.emulator'));

async function addHidScanner() {
  try {
    // Страница usage 0x8C — HID POS: сканер в этом режиме не клавиатура и не видит фокус окна.
    const dev = await epwa.hid.requestDevice({ filters: [{ usagePage: 0x8c }] });
    cfg.workstation.scanners.push({ kind: 'hid', id: dev.id, vendorId: dev.vendorId, productId: dev.productId, name: dev.productName || '' });
    await saveConfig(); await connectDevices(); render();
  } catch (e) { if (e?.code !== 'E_CANCELLED') toast(reasonText(e?.code || 'device.error')); }
}

async function addSerialScanner() {
  try {
    const port = await epwa.serial.requestPort();
    cfg.workstation.scanners.push({ kind: 'serial', path: port.path, vendorId: port.vendorId, productId: port.productId, baudRate: 9600 });
    await saveConfig(); await connectDevices(); render();
  } catch (e) { if (e?.code !== 'E_CANCELLED') toast(reasonText(e?.code || 'device.error')); }
}

async function choosePrinterQueue() {
  const list = await epwa.printer.list().catch(() => []);
  if (!list.length) { toast(t('devices.noQueues')); return; }
  const dlg = $('dialog');
  dlg.replaceChildren(el('form', { method: 'dialog', class: 'sheet' }, [
    el('h2', { text: t('devices.chooseQueue') }),
    el('div', { class: 'list' }, list.map((p) => el('button', { class: 'btn btn--row', value: p.id, text: `${p.name}${p.default ? ` · ${t('devices.default')}` : ''}${p.network ? ` · ${t('devices.network')}` : ''}` }))),
    el('button', { class: 'link', value: '', text: t('common.cancel') }),
  ]));
  dlg.onclose = async () => {
    const id = dlg.returnValue;
    if (!id) return;
    const p = list.find((x) => x.id === id);
    cfg.workstation.printer = { kind: 'queue', id, name: p?.name };
    await saveConfig(); await connectDevices(); render();
  };
  dlg.showModal();
}

async function chooseNetworkPrinter() {
  const dlg = $('dialog');
  dlg.replaceChildren(el('form', { method: 'dialog', class: 'sheet', onsubmit: async (e) => {
    const data = new FormData(e.target);
    if (e.submitter?.value !== 'ok') return;
    cfg.workstation.printer = { kind: 'tcp', host: String(data.get('host')).trim(), port: Number(data.get('port')) || 9100 };
    await saveConfig(); await connectDevices(); render();
  } }, [
    el('h2', { text: t('devices.chooseTcp') }),
    field(t('devices.host'), el('input', { name: 'host', required: true, placeholder: '192.168.1.50' })),
    field(t('devices.port'), el('input', { name: 'port', type: 'number', value: 9100 })),
    el('div', { class: 'hstack' }, [el('button', { class: 'btn btn--primary', value: 'ok', text: t('common.save') }), el('button', { class: 'link', value: '', formnovalidate: true, text: t('common.cancel') })]),
  ]));
  dlg.showModal();
}

// ----- Лист служебных штрихкодов -----
function renderSheet() {
  const holder = el('div', { class: 'sheetgrid', id: 'sheet' });
  const langs = cfg.org.languages;
  (async () => {
    for (const name of Object.keys(COMMANDS).filter((c) => !COMMANDS[c].supervisor)) {
      const token = await commandToken(cfg.org, orgKey, name);
      holder.append(el('figure', { class: 'svc' }, [
        el('div', { class: 'barcode', html: code128(token, { height: 50, module: 1.6, label: false }) }),
        el('figcaption', {}, langs.map((l) => el('span', { class: 'svc__cap', text: createTranslator(catalogs, [l])(`command.${name}`) }))),
      ]));
    }
  })();
  return [
    el('div', { class: 'panel__head' }, [
      el('h2', { text: t('tab.sheet') }),
      el('button', { class: 'btn', type: 'button', onclick: () => window.print(), text: t('sheet.printA4') }),
      el('button', { class: 'btn', type: 'button', onclick: printSheetLabels, text: t('sheet.printLabels') }),
    ]),
    el('p', { class: 'hint', text: t('sheet.note') }),
    holder,
  ];
}

async function printSheetLabels() {
  const printer = devices.get('label-printer');
  if (!printer) { toast(t('devices.noPrinter')); return; }
  const c = { ...DEFAULT_PRINTER, ...cfg.workstation.printerConfig };
  for (const name of Object.keys(COMMANDS).filter((x) => !COMMANDS[x].supervisor)) {
    const token = await commandToken(cfg.org, orgKey, name);
    const caps = cfg.org.languages.map((l) => createTranslator(catalogs, [l])(`command.${name}`));
    const text = textMono(caps, { width: mmToDots(c.widthMm - 6, c.dpi), size: Math.round(mmToDots(c.heightMm, c.dpi) / 10) });
    const label = { elements: [
      { type: 'image', x: mmToDots(3, c.dpi), y: mmToDots(2, c.dpi), mono: text.mono },
      { type: 'barcode', x: mmToDots(3, c.dpi), y: Math.round(mmToDots(c.heightMm, c.dpi) * 0.5), height: Math.round(mmToDots(c.heightMm, c.dpi) * 0.38), module: 1, text: token },
    ] };
    await printer.execute({ kind: 'print', bytes: compileLabel(label, c), preview: { image: labelImage(label, c), code: token }, jobName: `Packplace ${name}` }).catch(() => {});
  }
  toast(t('sheet.printed'));
}

// ----- Пользователи -----
function renderUsers() {
  return [
    el('div', { class: 'panel__head' }, [el('h2', { text: t('tab.users') }), el('button', { class: 'btn btn--primary', type: 'button', onclick: () => editUser(null), text: t('users.add') })]),
    table([t('users.col.name'), t('users.col.role'), t('users.col.lang'), t('users.col.card'), ''], cfg.users.map((u) => [
      el('span', { class: 'who' }, [el('span', { class: 'avatar', text: initials(u.name) }), u.name]),
      t(`role.${u.role}`), langName(u.lang || cfg.org.lang),
      t('users.cardVersion', { n: u.cardVersion || 1 }),
      el('div', { class: 'hstack' }, [
        el('button', { class: 'btn btn--small', type: 'button', onclick: () => showCard(u), text: t('users.card') }),
        el('button', { class: 'btn btn--small', type: 'button', onclick: async () => { u.cardVersion = (u.cardVersion || 1) + 1; await saveConfig(); toast(t('users.cardRevoked')); render(); }, text: t('users.revokeCard') }),
        el('button', { class: 'btn btn--small', type: 'button', onclick: () => editUser(u), text: t('common.edit') }),
      ]),
    ]), ''),
  ];
}

function editUser(user) {
  const dlg = $('dialog');
  const roles = ['operator', 'supervisor', 'admin', 'signer', 'auditor', 'owner'];
  dlg.replaceChildren(el('form', { method: 'dialog', class: 'sheet', onsubmit: async (e) => {
    if (e.submitter?.value !== 'ok') return;
    const data = new FormData(e.target);
    const pinText = String(data.get('pin') || '');
    if (!user && pinText.length < 4) { e.preventDefault(); toast(t('setup.pinShort')); return; }
    const u = user || { id: `U${randomId(4)}`, cardVersion: 1 };
    u.name = String(data.get('name')).trim();
    u.role = String(data.get('role'));
    u.lang = String(data.get('lang'));
    if (pinText) u.pin = await hashPin(pinText);
    if (!user) cfg.users.push(u);
    await saveConfig();
    render();
  } }, [
    el('h2', { text: user ? t('users.edit') : t('users.add') }),
    field(t('users.col.name'), el('input', { name: 'name', required: true, value: user?.name || '' })),
    field(t('users.col.role'), el('select', { name: 'role' }, roles.map((r) => el('option', { value: r, selected: (user?.role || 'operator') === r, text: t(`role.${r}`) })))),
    field(t('users.col.lang'), el('select', { name: 'lang' }, LANGS.map((v) => el('option', { value: v, lang: v, selected: (user?.lang || cfg.org.lang) === v, text: langName(v) })))),
    field(t('users.pin'), el('input', { name: 'pin', type: 'password', inputmode: 'numeric', minlength: user ? 0 : 4, autocomplete: 'new-password' }), user ? t('users.pinKeep') : null),
    el('div', { class: 'hstack' }, [el('button', { class: 'btn btn--primary', value: 'ok', text: t('common.save') }), el('button', { class: 'link', value: '', formnovalidate: true, text: t('common.cancel') })]),
  ]));
  dlg.showModal();
}

async function showCard(user) {
  const token = await cardToken(cfg.org, orgKey, user);
  const dlg = $('dialog');
  dlg.replaceChildren(el('form', { method: 'dialog', class: 'sheet sheet--card' }, [
    el('div', { class: 'badge' }, [
      el('div', { class: 'badge__org', text: cfg.org.name }),
      el('div', { class: 'badge__name', text: user.name }),
      el('div', { class: 'badge__role', text: t(`role.${user.role}`) }),
      el('div', { class: 'barcode', html: code128(token, { height: 46, module: 1.4, label: false }) }),
    ]),
    el('p', { class: 'hint', text: t('users.cardNote') }),
    el('div', { class: 'hstack' }, [el('button', { class: 'btn', type: 'button', onclick: () => window.print(), text: t('sheet.printA4') }), el('button', { class: 'btn btn--primary', value: '', text: t('common.close') })]),
  ]));
  dlg.showModal();
}

// ----- Интеграции -----
function renderIntegrations() {
  const st = coordinator.status;
  const secretField = (label, key, placeholder) => field(label, el('input', { type: 'password', placeholder, autocomplete: 'off', onchange: async (e) => { if (e.target.value) { await secrets.set(key, e.target.value.trim()); e.target.value = ''; toast(t('integrations.saved')); } } }));
  const toggle = (path, label) => el('label', { class: 'check' }, [el('input', { type: 'checkbox', checked: !!path.obj[path.key], onchange: async (e) => { path.obj[path.key] = e.target.checked; await saveConfig(); coordinatorReload(); } }), el('span', { text: label })]);
  if (cfg.demo) {
    return [
      el('div', { class: 'panel__head' }, [el('h2', { text: t('tab.integrations') })]),
      el('p', { class: 'banner', text: t('integrations.demo') }),
      el('section', { class: 'box' }, [
        el('h3', { text: t('integrations.gismt') }),
        el('p', { class: 'muted', text: t(`integrations.kiz.${st.kiz}`) }),
        el('p', { class: 'hint', text: t('integrations.demoGismt') }),
      ]),
    ];
  }
  return [
    el('div', { class: 'panel__head' }, [el('h2', { text: t('tab.integrations') })]),
    !epwa && el('p', { class: 'banner banner--bad', text: t('integrations.needPier') }),
    ...MARKETPLACES.map((m) => el('section', { class: 'box' }, [
      el('h3', { text: mpName(m.id, t.lang) }), toggle({ obj: integ(m.id), key: 'enabled' }, t('integrations.enabled')),
      ...m.fields.map((f) => {
        const label = f.label.includes('.') ? t(f.label) : f.label;
        if (f.secret) return can('integrations') && session.user.role !== 'signer' && secretField(label, f.secret, '••••••••');
        return field(label, el('input', { value: integ(m.id)[f.key] || '', inputmode: f.inputmode, onchange: async (e) => { integ(m.id)[f.key] = e.target.value.trim(); await saveConfig(); } }));
      }),
      el('p', { class: 'muted', text: t(`integrations.state.${st.integrations[m.id] || 'unknown'}`) }),
    ])),
    el('section', { class: 'box' }, [
      el('h3', { text: t('integrations.gismt') }), toggle({ obj: cfg.integrations.gismt, key: 'enabled' }, t('integrations.enabled')),
      field(t('integrations.env'), el('select', { onchange: async (e) => { cfg.integrations.gismt.env = e.target.value; await saveConfig(); } }, ['production', 'sandbox'].map((v) => el('option', { value: v, selected: cfg.integrations.gismt.env === v, text: t(`integrations.env.${v}`) })))),
      el('p', { class: 'muted', text: t(`integrations.kiz.${st.kiz}`) }),
      el('p', { class: 'hint', text: t('integrations.signWhere') }),
    ]),
    el('label', { class: 'check' }, [el('input', { type: 'checkbox', checked: cfg.org.settings.deferKizCheck, onchange: async (e) => { cfg.org.settings.deferKizCheck = e.target.checked; await saveConfig(); await coordinator.update((s) => { s.org.settings.deferKizCheck = e.target.checked; }); } }), el('span', { text: t('integrations.defer') })]),
  ];
}

async function coordinatorReload() {
  for (const [id, a] of Object.entries(buildIntegrations())) coordinator.setIntegration(id, a);
  for (const m of MARKETPLACES) if (!integ(m.id).enabled) coordinator.setIntegration(m.id, null);
  coordinator.setKizChecker(await buildKizChecker());
  render();
}

async function loadWorkstations() {
  try { ui.workstations = await serverCall('admin', 'GET', '/v1/workstations'); }
  catch (e) { toast(reasonText(e.code || 'net.unreachable')); }
  render();
}

// ----- Подпись (подписант, ТЗ 4.4, 6.5) -----
function renderSignature() {
  const st = gismt.status();
  const canSign = ['signer', 'owner'].includes(session.user.role);
  const certs = ui.certs;
  if (!certs && !ui.certsLoading) loadCertificates();
  const left = st.expiresAt ? st.expiresAt - Date.now() : 0;
  const leftText = st.expiresAt ? t('signature.left', { h: Math.max(0, Math.floor(left / 3600000)), m: Math.max(0, Math.floor((left % 3600000) / 60000)) }) : '';
  const chosen = certs?.find((c) => c.id === ui.certId) || certs?.find((c) => c.valid);
  // «Продлить» — только действующий настоящий вход. Истёкший сеанс продлевать
  // нечего, а учебный сеанс демо входом не был вовсе.
  const signedIn = !st.demo && (st.state === 'online' || st.state === 'expiring');
  const stateKey = st.demo && st.state !== 'none' ? 'demo' : st.state;
  return [
    el('div', { class: 'panel__head' }, [el('h2', { text: t('tab.signature') })]),
    el('section', { class: `box box--wide gis gis--${st.state}` }, [
      el('div', { class: 'gis__head' }, [
        el('span', { class: `dev dev--${st.state === 'online' ? 'ready' : st.state === 'none' ? 'idle' : 'degraded'}` }, [icon('kiz', 22)]),
        el('div', {}, [
          el('b', { text: t(`signature.state.${stateKey}`) }),
          el('div', { class: 'muted', text: st.demo ? t('signature.demoNote') : st.expiresAt ? `${t('signature.until', { time: fmtDateTime(st.expiresAt) })} · ${leftText}` : t('signature.noSession') }),
          st.by && !st.demo && el('div', { class: 'muted', text: t('signature.by', { name: userName(st.by) }) }),
        ]),
      ]),
      !st.demo && st.state === 'expiring' && el('p', { class: 'banner banner--bad', text: t('signature.expiringNote') }),
      st.state === 'expired' && el('p', { class: 'banner banner--bad', text: t('signature.expiredNote') }),
      el('p', { class: 'hint', text: t('signature.how') }),
    ]),
    el('h3', { text: t('signature.certs') }),
    signer().demo && el('p', { class: 'banner', text: t('keys.browser') }),
    !certs ? el('p', { class: 'empty-state', text: t('signature.loading') })
      : !certs.length ? el('p', { class: 'empty-state', text: t('signature.noCerts') })
        : el('div', { class: 'certs', role: 'radiogroup' }, certs.map((c) => el('label', { class: `cert${c.valid ? '' : ' is-invalid'}${chosen?.id === c.id ? ' is-on' : ''}` }, [
          el('input', { type: 'radio', name: 'cert', value: c.id, checked: chosen?.id === c.id, disabled: !c.valid, onchange: () => { ui.certId = c.id; render(); } }),
          el('span', { class: 'cert__body' }, [
            el('b', { text: c.owner }),
            el('span', { class: 'muted', text: [c.org, c.inn && `${t('setup.inn')} ${c.inn}`].filter(Boolean).join(' · ') }),
            el('span', { class: 'cert__meta' }, [
              el('span', { class: `status status--${c.valid ? 'completed' : 'wrong'}`, text: c.valid ? t('signature.validUntil', { date: fmtDateTime(c.notAfter) }) : t(`signature.cert.${c.invalidReason || 'invalid'}`) }),
              signer().demo && el('span', { class: 'tag tag--muted', text: t('keys.example') }),
              el('span', { class: `tag${c.provider === 'cryptopro' ? '' : ' tag--muted'}`, text: t(`signature.provider.${c.provider}`) }),
              el('span', { class: 'muted', text: certWhere(c) }),
            ]),
            c.removable && canSign && el('button', { class: 'link', type: 'button', onclick: async (e) => {
              e.preventDefault();
              try { if (await signer().removeContainer(c.id)) { toast(t('keys.removed')); loadCertificates(); } } catch (err) { if (err?.code !== 'E_CANCELLED') toast(reasonText(err?.code || 'sign.error')); }
              render();
            }, text: t('keys.remove') }),
            !c.valid && el('span', { class: 'cert__why', text: t(`signature.reason.${c.invalidReason || 'invalid'}`, { date: fmtDateTime(c.invalidReason === 'notYet' ? c.notBefore : c.notAfter) }) }),
          ]),
        ]))),
    el('div', { class: 'hstack' }, [
      el('button', { class: 'btn btn--primary', type: 'button', disabled: !(canSign && chosen?.valid) || ui.signing, onclick: () => gismtSignIn(chosen.id), text: ui.signing ? t('signature.signing') : signedIn ? t('signature.renew') : t('signature.signIn') }),
      // Список не очищается на время обновления: страница не схлопывается и не прыгает.
      el('button', { class: 'btn', type: 'button', disabled: !!ui.certsLoading, onclick: () => loadCertificates(), text: ui.certsLoading ? t('signature.loading') : t('signature.refresh') }),
      st.state !== 'none' && canSign && el('button', { class: 'btn btn--ghost', type: 'button', onclick: async () => { await gismt.signOut(); render(); }, text: t('signature.signOut') }),
    ]),
    !canSign && el('p', { class: 'hint', text: t('signature.onlySigner') }),
    ...renderSignLog(),
    ...renderKeySources(canSign),
    ...renderDocuments(canSign, chosen),
    chosen && chosen.provider !== 'cryptopro' && el('p', { class: 'hint', text: t('signature.jexNote') }),
  ];
}

/**
 * Откуда берутся ключи и как добавить свой: считыватели (что Pier видит прямо
 * сейчас), контейнер с диска (Pier копирует его к себе), КриптоПро CSP.
 */
function renderKeySources(canSign) {
  const s = signer();
  const readers = ui.readers || [];
  const add = async () => {
    try {
      const added = await s.addContainer();
      loadCertificates();
      toast(added.length ? t('keys.added', { name: describeCertificate(added[0]).owner }) : t('keys.addedNoCert'));
    } catch (e) { if (e?.code !== 'E_CANCELLED') toast(reasonText(e?.code || 'sign.error')); }
    render();
  };
  return [
    el('h3', { text: t('keys.title') }),
    !s.demo && el('div', { class: 'readers' }, [
      el('b', { text: t('keys.readers') }),
      !ui.pcsc ? el('p', { class: 'muted', text: t('keys.noPcsc') })
        : !readers.length ? el('p', { class: 'muted', text: t('keys.noReaders') })
          : el('ul', { class: 'readers__list' }, readers.map((r) => el('li', {}, [
            el('span', { class: `dot dot--${r.error ? 'bad' : r.cardPresent ? 'ok' : 'idle'}` }),
            el('span', { text: r.name }),
            el('span', { class: 'muted', text: r.error ? r.error : r.cardPresent ? t('keys.containers', { n: r.containers || 0 }) : t('keys.noCard') }),
          ]))),
    ]),
    el('div', { class: 'keyways' }, [
      el('section', { class: 'keyway' }, [el('b', { text: t('keys.token.title') }), el('p', { text: t('keys.token.text') })]),
      el('section', { class: 'keyway' }, [
        el('b', { text: t('keys.disk.title') }), el('p', { text: t('keys.disk.text') }),
        s.canAdd ? el('button', { class: 'btn', type: 'button', disabled: !canSign, onclick: add, text: t('keys.disk.add') })
          : !s.demo && el('p', { class: 'hint', text: t('keys.disk.needPier') }),
      ]),
      el('section', { class: 'keyway' }, [el('b', { text: t('keys.csp.title') }), el('p', { text: t('keys.csp.text') })]),
    ]),
  ];
}

/** Где ключ: провайдер, контейнер КриптоПро или токен, УЦ. */
function certWhere(c) {
  return [
    c.containerName && t('signature.where.container', { name: c.containerName }),
    c.reader && c.reader !== 'Реестр' ? c.reader : c.reader === 'Реестр' ? t('signature.where.registry') : null,
    c.hardware && t('signature.where.hardware'),
    c.issuer,
  ].filter(Boolean).join(' · ');
}

const ALGORITHMS = { 'gost2012-256': 'ГОСТ Р 34.10-2012 (256)', 'gost2012-512': 'ГОСТ Р 34.10-2012 (512)', rsa: 'RSA', 'ecdsa-p256': 'ECDSA P-256' };

/** Последние операции подписи: что подписывали, чем, кто спрашивал PIN, что вернулось. */
function renderSignLog() {
  const log = ui.signLog || [];
  if (!log.length) return [];
  return [
    el('h3', { text: t('signature.log') }),
    el('ol', { class: 'signlog' }, log.map((e) => el('li', { class: `signlog__item signlog__item--${e.status}` }, [
      el('div', { class: 'signlog__head' }, [
        el('b', { text: e.what }),
        el('span', { class: 'muted', text: `${fmtTime(e.at)} · ${t(`signature.provider.${e.cert?.provider || 'system'}`)}${e.cert ? ` · ${certWhere(e.cert)}` : ''}` }),
      ]),
      e.status === 'pending' && el('p', { class: 'signlog__step', text: t(`signature.step.${e.cert?.provider || 'system'}`) }),
      e.status === 'pending' && e.demo && el('p', { class: 'hint', text: t('signature.step.demo') }),
      e.status === 'done' && el('p', { class: 'signlog__step', text: t('signature.done', { alg: ALGORITHMS[e.cert?.algorithm] || e.cert?.algorithm || 'CAdES', size: new Intl.NumberFormat(t.lang === 'pseudo' ? 'en' : t.lang).format(e.size), sec: new Intl.NumberFormat(t.lang === 'pseudo' ? 'en' : t.lang, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(e.ms / 1000) }) }),
      e.status === 'failed' && el('p', { class: 'signlog__step', text: t('signature.failed', { reason: reasonText(e.error) }) }),
      e.status === 'cancelled' && el('p', { class: 'signlog__step', text: t('signature.cancelled') }),
      e.signature && el('details', { class: 'signlog__sig' }, [el('summary', { text: t('signature.showSig') }), el('pre', { text: String(e.signature).replace(/(.{76})/g, '$1\n') })]),
    ]))),
  ];
}

/** Очередь документов подписанта (ТЗ 6.5): что подписать, что отправлено, ответ ГИС МТ. */
function renderDocuments(canSign, chosen) {
  const docs = Object.values(coordinator.state.documents || {}).sort((a, b) => b.createdAt - a.createdAt);
  const view = ui.docView && coordinator.state.documents?.[ui.docView];
  return [
    el('h3', { text: t('docs.title') }),
    el('p', { class: 'hint', text: t('docs.how') }),
    table([t('journal.col.time'), t('docs.col.doc'), t('docs.col.codes'), t('orders.col.status'), ''], docs.map((d) => [
      fmtDateTime(d.createdAt),
      t(d.title?.code || `doc.${d.type}`, d.title?.params || {}),
      String(d.cises?.length || 0),
      el('span', { class: `status status--${d.status === 'accepted' ? 'completed' : d.status === 'rejected' || d.status === 'failed' ? 'wrong' : d.status === 'draft' ? 'new' : 'leased'}`, text: t(`docs.status.${d.status}`) }),
      el('div', { class: 'hstack' }, [
        el('button', { class: 'btn btn--small', type: 'button', onclick: () => { ui.docView = ui.docView === d.id ? null : d.id; render(); }, text: t('docs.view') }),
        d.status === 'draft' && el('button', { class: 'btn btn--small btn--primary', type: 'button', disabled: !(canSign && chosen?.valid) || ui.signing, onclick: () => signDocumentNow(d.id, chosen.id), text: t('docs.sign') }),
      ]),
    ]), t('docs.empty')),
    canSign && docs.filter((d) => d.status === 'draft').length > 1 && el('div', { class: 'hstack' }, [
      el('button', { class: 'btn btn--primary', type: 'button', disabled: !chosen?.valid || ui.signing, onclick: async () => {
        // Пакетная подпись (ТЗ 4.4): каждый документ — своя подпись, PIN спрашивается системой.
        for (const d of docs.filter((x) => x.status === 'draft')) await signDocumentNow(d.id, chosen.id);
      }, text: t('docs.signAll', { n: docs.filter((d) => d.status === 'draft').length }) }),
    ]),
    view && el('pre', { class: 'docbody', text: JSON.stringify(JSON.parse(coordinator.documentContent(view.id)), null, 2) }),
  ];
}

/** Откреплённая подпись CAdES содержимого документа; дальше — очередь отправки координатора. */
async function signDocumentNow(documentId, certId) {
  ui.signing = true;
  render();
  try {
    const content = coordinator.documentContent(documentId);
    const doc = coordinator.state.documents?.[documentId];
    const signature = await signerFor(doc ? t(doc.title?.code || `doc.${doc.type}`, doc.title?.params || {}) : t('docs.signName')).sign(certId, content, { detached: true, name: t('docs.signName') });
    if (isRemote()) await serverCall('signer', 'POST', `/v1/documents/${encodeURIComponent(documentId)}/sign`, { signature, content });
    else await coordinator.signDocument({ documentId, signature, content, by: session.user.id });
    await journal.append({ kind: 'session', action: 'docSigned', document: documentId, user: session.user.id, cert: certId, workstation: cfg.workstation.id, shift: shift.id, at: new Date().toISOString() });
    coordinator.runOutbox().catch(() => {});
    toast(t('docs.signed'));
  } catch (e) {
    if (e?.code !== 'E_CANCELLED') toast(reasonText(e?.code || 'sign.error'));
  } finally {
    ui.signing = false;
    render();
  }
}

async function loadCertificates() {
  if (ui.certsLoading) return;
  ui.certsLoading = true;
  render();
  try {
    let { certificates, needsPin, readers = [], pcsc = true } = await signer().certificates();
    // Токен прячет сертификаты за PIN: хост сам спросит его, страница PIN не видит.
    if (needsPin && !certificates.length) ({ certificates, readers = readers } = await signer().certificates({ unlock: true }));
    ui.certs = rankCertificates(certificates);
    ui.readers = readers;
    ui.pcsc = pcsc;
  } catch (e) {
    ui.certs = [];
    if (e?.code !== 'E_CANCELLED') toast(reasonText(e?.code || 'sign.error'));
  } finally {
    ui.certsLoading = false;
    render();
  }
}

/**
 * Подписант с журналом на экране: какой провайдер подписывал, где ключ, кто
 * спрашивает PIN, что вернулось и сколько заняло. Подпись идёт в КриптоПро CSP
 * или jex внутри Pier — без журнала страница выглядела бы так, будто ничего
 * не происходит.
 */
function signerFor(what) {
  const base = signer();
  return {
    ...base,
    async sign(certId, data, opts) {
      const cert = ui.certs?.find((c) => c.id === certId);
      const entry = { id: randomId(6), at: Date.now(), what, cert, status: 'pending', demo: !!base.demo };
      ui.signLog = [entry, ...(ui.signLog || [])].slice(0, 8);
      render();
      try {
        const signature = await base.sign(certId, data, opts);
        Object.assign(entry, { status: 'done', size: Math.floor((String(signature).length * 3) / 4), signature });
        return signature;
      } catch (e) {
        Object.assign(entry, { status: e?.code === 'E_CANCELLED' ? 'cancelled' : 'failed', error: e?.code || 'sign.error' });
        throw e;
      } finally {
        entry.ms = Date.now() - entry.at;
        render();
      }
    },
  };
}

async function gismtSignIn(certId) {
  ui.signing = true;
  render();
  try {
    await gismt.signIn({ signer: signerFor(t('signature.log.gismt')), certId, ...gismtSteps(), user: session.user.id });
    await journal.append({ kind: 'session', action: 'gismtSignIn', user: session.user.id, cert: certId, workstation: cfg.workstation.id, shift: shift.id, at: new Date().toISOString() });
    coordinator.status.kiz = 'unknown';
    toast(t('integrations.signedIn'));
  } catch (e) {
    if (e?.code !== 'E_CANCELLED') toast(reasonText(e?.code || 'gismt.error'));
  } finally {
    ui.signing = false;
    render();
  }
}

// ----- Настройки -----
function renderSettings() {
  const ws = cfg.workstation;
  const org = cfg.org;
  return [
    el('div', { class: 'panel__head' }, [el('h2', { text: t('tab.settings') })]),
    el('section', { class: 'box' }, [
      el('h3', { text: t('settings.workstation') }),
      field(t('settings.wsName'), el('input', { value: ws.name, onchange: async (e) => { ws.name = e.target.value.trim(); await saveConfig(); render(); } })),
      field(t('settings.accepts'), el('select', { onchange: async (e) => { ws.accepts = e.target.value; await saveConfig(); } }, ['any', 'single'].map((v) => el('option', { value: v, selected: ws.accepts === v, text: t(`settings.accepts.${v}`) })))),
      el('div', { class: 'field' }, [
        el('span', { class: 'field__label', text: t('settings.workflows') }),
        ...definitions.ids().map((id) => el('label', { class: 'check' }, [
          el('input', { type: 'checkbox', checked: stationWorkflows().includes(id), onchange: async (e) => {
            const set = new Set(stationWorkflows());
            if (e.target.checked) set.add(id); else set.delete(id);
            if (!set.size) { e.target.checked = true; return; }
            ws.workflows = definitions.ids().filter((x) => set.has(x));
            await saveConfig();
          } }),
          el('span', { text: t(`workflow.${id}`) }),
        ])),
      ]),
      field(t('settings.warehouse'), el('input', { value: ws.warehouse || '', onchange: async (e) => { ws.warehouse = e.target.value.trim() || null; await saveConfig(); } })),
      el('p', { class: 'muted', text: isRemote() ? t('settings.coordinatorRemote', { url: cfg.coordinator.url }) : t('settings.coordinatorLocal') }),
    ]),
    el('section', { class: 'box' }, [
      el('h3', { text: t('settings.org') }),
      field(t('setup.org'), el('input', { value: org.name, onchange: async (e) => { org.name = e.target.value.trim(); await saveConfig(); } })),
      field(t('setup.inn'), el('input', { value: org.inn, onchange: async (e) => { org.inn = e.target.value.trim(); await saveConfig(); } })),
      field(t('settings.orgLang'), el('select', { onchange: async (e) => { org.lang = e.target.value; await saveConfig(); } }, LANGS.map((v) => el('option', { value: v, lang: v, selected: org.lang === v, text: langName(v) })))),
      field(t('settings.idle'), el('input', { type: 'number', min: 1, max: 120, value: org.settings.idleMinutes, onchange: async (e) => { org.settings.idleMinutes = Number(e.target.value) || 10; await saveConfig(); } })),
      el('label', { class: 'check' }, [el('input', { type: 'checkbox', checked: !!org.settings.voice, onchange: async (e) => { org.settings.voice = e.target.checked; await saveConfig(); } }), el('span', { text: t('settings.voice') })]),
      field(t('settings.urgentHours'), el('input', { type: 'number', min: 1, max: 72, value: org.settings.urgentHours || URGENT_HOURS, onchange: async (e) => { org.settings.urgentHours = Number(e.target.value) || URGENT_HOURS; await saveConfig(); await coordinator.update((s) => { s.org.settings.urgentHours = org.settings.urgentHours; }); render(); } }), t('settings.urgentHoursHint')),
      field(t('settings.urgentPolicy'), el('select', { onchange: async (e) => { org.settings.urgentPolicy = e.target.value; await saveConfig(); await coordinator.update((s) => { s.org.settings.urgentPolicy = e.target.value; }); } }, ['warn', 'block'].map((v) => el('option', { value: v, selected: (org.settings.urgentPolicy || 'warn') === v, text: t(`settings.urgentPolicy.${v}`) })))),
      field(t('settings.scanWindow'), el('input', { type: 'number', min: 50, max: 2000, step: 50, value: org.settings.scanWindowMs, onchange: async (e) => { org.settings.scanWindowMs = Number(e.target.value) || 300; await saveConfig(); } })),
      el('p', { class: 'muted', text: t('settings.orgId', { id: org.id }) }),
    ]),
    el('section', { class: 'box' }, (() => {
      const lic = licenseNow();
      return [
        el('h3', { text: t('license.title') }),
        el('p', {}, [el('span', { class: `status status--${lic.state === 'valid' ? 'completed' : lic.state === 'grace' ? 'leased' : 'wrong'}`, text: t(`license.state.${lic.state}`) })]),
        lic.validUntil && el('p', { class: 'muted', text: t('license.details', { seats: lic.seats, until: fmtDateTime(lic.validUntil), grace: fmtDateTime(lic.graceUntil) }) }),
        el('p', { class: 'hint', text: t('license.how') }),
        !cfg.demo && !isRemote() && el('div', { class: 'hstack' }, [
          el('label', { class: 'btn' }, [t('license.upload'), el('input', { type: 'file', accept: '.json,application/json', hidden: true, onchange: async (e) => {
            const text = await e.target.files[0]?.text();
            const parsed = text ? JSON.parse(text) : null;
            const ok = parsed && (await verifyLicense(parsed));
            if (!ok) { toast(t('license.bad')); return; }
            if (ok.orgId !== cfg.org.id) { toast(t('license.otherOrg', { id: ok.orgId })); return; }
            cfg.license = parsed; cfg.licenseCheck = Date.now(); await saveConfig(); await loadLicense(); toast(t('license.installed')); render();
          } })]),
        ]),
      ];
    })()),
    isRemote() && el('section', { class: 'box' }, [
      el('h3', { text: t('settings.workstations') }),
      ui.regCode && el('div', { class: 'regcode' }, [
        el('span', { class: 'regcode__code', text: ui.regCode.code.replace(/(\d{3})(\d{3})/, '$1 $2') }),
        el('span', { class: 'muted', text: t('settings.regCodeUntil', { time: fmtTime(ui.regCode.expiresAt), url: cfg.coordinator.url }) }),
      ]),
      el('div', { class: 'hstack' }, [
        el('button', { class: 'btn btn--primary', type: 'button', onclick: async () => {
          try { ui.regCode = await serverCall('admin', 'POST', '/v1/registration-codes', {}); } catch (e) { toast(reasonText(e.code)); }
          render();
        }, text: t('settings.regCode') }),
        el('button', { class: 'btn', type: 'button', onclick: loadWorkstations, text: t('settings.wsList') }),
      ]),
      el('p', { class: 'hint', text: t('settings.regCodeNote') }),
      ui.workstations && table([t('settings.wsName'), t('settings.wsLastSeen'), ''], ui.workstations.map((w) => [
        w.name || w.id, w.lastSeen ? fmtDateTime(w.lastSeen) : '—',
        w.revoked ? el('span', { class: 'status status--wrong', text: t('settings.revoked') })
          : el('button', { class: 'btn btn--small', type: 'button', disabled: w.id === cfg.workstation.id, onclick: async () => { try { await serverCall('admin', 'POST', `/v1/workstations/${encodeURIComponent(w.id)}/revoke`, {}); } catch (e) { toast(reasonText(e.code)); } await loadWorkstations(); }, text: t('settings.revoke') }),
      ]), ''),
    ]),
    el('section', { class: 'box' }, [
      el('h3', { text: t('settings.danger') }),
      el('button', { class: 'btn', type: 'button', onclick: async () => {
        orgKey = newOrgKey();
        await secrets.set('org-key', orgKey);
        for (const u of cfg.users) u.cardVersion = (u.cardVersion || 1) + 1;
        await saveConfig();
        toast(t('settings.keyRotated'));
        render();
      }, text: t('settings.rotateKey') }),
      el('p', { class: 'hint', text: t('settings.rotateNote') }),
    ]),
  ];
}

// ----- Эмулятор (ТЗ 3.6) -----
function renderEmulator() {
  const em = emulator();
  const pr = emulatorPrinter();
  const inst = engine?.instance;
  const ctx = inst?.ctx || {};
  const stateName = inst?.state || '';
  const order = ctx.orderId ? coordinator.order(ctx.orderId) : null;
  const s = coordinator.state;
  const scan = (code) => { if (!em) { toast(t('emu.noScanner')); return; } em.scan(code); };
  const btn = (label, code, cls = '') => el('button', { class: `chip ${cls}`, type: 'button', title: code.replace(/\x1d/g, '␝'), onclick: () => scan(code), text: label });
  const kiz = demoKiz();
  const cisOf = (code) => code.split('\x1d')[0];
  const usedCis = new Set(Object.values(s.marking).filter((m) => m.status !== 'quarantine').map((m) => m.cis));
  const freeKiz = (p) => kiz.filter((k) => k.product === p.barcode && k.status === 'ok' && !usedCis.has(cisOf(k.code)));
  const productLabel = (p) => `${productName(p)}, ${productColor(p)}`;
  // Первым — товар заказа с ближайшим сроком отгрузки: эмулятор показывает правильный порядок.
  const soonest = (p) => Math.min(...Object.values(s.orders).filter((o) => o.status === 'new' && o.items.some((it) => it.barcode === p.barcode)).map((o) => Date.parse(o.shipBy || '9999')));
  const openProducts = DEMO_PRODUCTS.filter((p) => Object.values(s.orders).some((o) => o.status === 'new' && o.items.some((it) => it.barcode === p.barcode))).sort((a, b) => soonest(a) - soonest(b));
  const tokenChip = (label, make, cls) => {
    const b = el('button', { class: `chip ${cls}`, type: 'button', text: label });
    make().then((code) => { b.title = code; b.onclick = () => scan(code); });
    return b;
  };
  const card = (u) => tokenChip(`🪪 ${u.name} · ${t(`role.${u.role}`)}`, () => cardToken(cfg.org, orgKey, u), 'chip--card');
  const cmd = (name, cls = 'chip--cmd') => tokenChip(t(`command.${name}`), () => commandToken(cfg.org, orgKey, name), cls);

  // Что сканировать сейчас — по текущему шагу процесса.
// UNKNOWN_BARCODE — верный EAN-13 товара, которого нет ни в одном заказе.
  let title = null;
  let now = [];
  let wrong = [];
  if (view !== 'operator') {
    title = t('emu.now.login');
    now = cfg.users.map(card);
  } else if (['await_product', 'no_order', 'cancelled_before_print'].includes(stateName)) {
    title = t('emu.now.product');
    now = openProducts.map((p) => btn(productLabel(p), p.barcode, 'chip--go'));
    const firstKiz = kiz.find((k) => k.status === 'ok');
    if (firstKiz) wrong.push(btn(t('emu.wrong.kizFirst'), firstKiz.code, 'chip--bad'));
    // Товар, на который заказов уже нет (все его заказы собраны), и товар не из каталога.
    const idle = Object.values(coordinator.state.products || {}).find((p) => !openProducts.some((o) => o.barcode === p.barcode));
    if (idle) wrong.push(btn(t('emu.wrong.noOpenOrder', { name: productLabel(idle) }), idle.barcode, 'chip--bad'));
    wrong.push(btn(t('emu.wrong.unknownProduct'), UNKNOWN_BARCODE, 'chip--bad'));
  } else if (['await_item'].includes(stateName) && order) {
    title = t('emu.now.item');
    now = order.items.filter((it) => it.done < it.qty).map((it) => btn(productLabel(it.product), it.barcode, 'chip--go'));
    const foreign = DEMO_PRODUCTS.find((p) => !order.items.some((it) => it.barcode === p.barcode));
    if (foreign) wrong.push(btn(t('emu.wrong.notInOrder', { name: productName(foreign) }), foreign.barcode, 'chip--bad'));
  } else if (['await_kiz', 'kiz_quarantine', 'kiz_unavailable'].includes(stateName) && order) {
    const unit = order.units.find((u) => !u.kizId && s.products[u.barcode]?.marked);
    const p = unit && DEMO_PRODUCTS.find((x) => x.barcode === unit.barcode);
    title = p ? t('emu.now.kiz', { name: productLabel(p) }) : t('emu.now.kizAny');
    if (p) {
      // Одна кнопка: у упаковщика в руках один экземпляр и на нём один код.
      // Ошибочные коды (чужой товар, повторный, выбывший) — в «Ошибиться нарочно».
      const next = freeKiz(p)[0];
      now = next ? [btn(t('emu.kizOnItem'), next.code, 'chip--go')] : [];
      const other = DEMO_PRODUCTS.find((x) => x.marked && x.gtin !== p.gtin);
      if (other && freeKiz(other)[0]) wrong.push(btn(t('emu.wrong.otherGtin', { name: productLabel(other) }), freeKiz(other)[0].code, 'chip--bad'));
      const used = kiz.find((k) => k.product === p.barcode && usedCis.has(cisOf(k.code)));
      if (used) wrong.push(btn(t('emu.wrong.usedKiz'), used.code, 'chip--bad'));
      for (const k of kiz.filter((x) => x.product === p.barcode && x.status !== 'ok')) wrong.push(btn(t(`emu.wrong.${k.status}`), k.code, 'chip--bad'));
      wrong.push(btn(t('emu.wrong.productInstead'), p.barcode, 'chip--bad'));
    }
  } else if (['verify_label', 'label_waiting', 'cancelled_after_print'].includes(stateName) && order?.stickerCode) {
    title = t('emu.now.label');
    now = [btn(t('emu.thisLabel', { id: order.externalId }), order.stickerCode, 'chip--go')];
    if (stateName === 'verify_label' || stateName === 'label_waiting') now.push(cmd('REPRINT'));
    const other = Object.values(s.orders).find((o) => o.id !== order.id && o.sticker);
    if (other) wrong.push(btn(t('emu.wrong.otherLabel', { id: other.externalId }), other.sticker.code, 'chip--bad'));
    wrong.push(tokenChip(t('emu.wrong.plainReprint'), async () => 'REPRINT', 'chip--bad'));
  } else if (stateName === 'printer_error') {
    title = t('emu.now.printer');
    if (pr) now = [el('button', { class: 'chip chip--go', type: 'button', onclick: () => { pr.setMode('ok'); pr.plug(true); updateDeviceState(); }, text: t('emu.fixPrinter') })];
  }
  const ret = ctx.returnId ? coordinator.returnOf?.(ctx.returnId) : null;
  if (['await_parcel', 'no_parcel'].includes(stateName)) {
    title = t('emu.now.parcel');
    now = Object.values(s.orders).filter((o) => o.sticker && ['assembled', 'in_supply', 'shipped'].includes(o.status)).slice(0, 4).map((o) => btn(t('emu.thisLabel', { id: o.externalId }), o.sticker.code, 'chip--go'));
    if (!now.length) title = t('emu.now.parcelNone');
  } else if (['await_item', 'to_quarantine'].includes(stateName) && ret) {
    title = t(stateName === 'await_item' ? 'emu.now.retItem' : 'emu.now.retNext');
    now = ret.expected.map((it) => btn(productLabel(it.product || { barcode: it.barcode }), it.barcode, 'chip--go'));
    if (stateName === 'to_quarantine') now.push(btn(t('emu.thisLabel', { id: ret.externalId }), s.orders[ret.orderId].sticker.code, 'chip--go'));
    const foreign = DEMO_PRODUCTS.find((p) => !ret.expected.some((it) => it.barcode === p.barcode));
    if (foreign && stateName === 'await_item') wrong.push(btn(t('emu.wrong.notInOrder', { name: productName(foreign) }), foreign.barcode, 'chip--bad'));
  } else if (stateName === 'await_kiz' && ret) {
    const item = ret.items.find((it) => !it.cis && !it.condition);
    const shipped = s.orders[ret.orderId].units.filter((u) => u.kizId && u.barcode === item?.barcode).map((u) => s.marking[u.kizId]?.cis);
    const codes = kiz.filter((k) => shipped.includes(cisOf(k.code)));
    title = t('emu.now.retKiz');
    // Тоже одна кнопка: код на том экземпляре, что вернулся (ещё не отсканированный).
    const taken = new Set(ret.items.map((it) => it.cis).filter(Boolean));
    const back = codes.find((k) => !taken.has(cisOf(k.code)));
    now = back ? [btn(t('emu.kizOnItem'), back.code, 'chip--go')] : [];
    const p = DEMO_PRODUCTS.find((x) => x.barcode === item?.barcode);
    const other = p && freeKiz(p)[0];
    if (other) wrong.push(btn(t('emu.wrong.swapped'), other.code, 'chip--bad'));
  } else if (stateName === 'await_condition') {
    title = t('emu.now.condition');
    now = [cmd('GOOD', 'chip--go'), cmd('DEFECT', 'chip--go'), cmd('WRONG_ITEM', 'chip--go')];
  }
  if (engine?.definition.id === productionModule.productionPacking.id) {
    const scaleEm = devices.get('scale')?.emulator ? devices.get('scale') : null;
    const prodP = ctx.barcode ? production.product(ctx.barcode) : null;
    const put = (g, label, cls) => el('button', { class: `chip ${cls}`, type: 'button', onclick: async () => { scaleEm.put(0); await new Promise((r) => setTimeout(r, 30)); scaleEm.put(g, false); await new Promise((r) => setTimeout(r, 250)); scaleEm.put(g); }, text: label });
    wrong = [];
    if (stateName === 'identify') {
      title = t('emu.now.prodScan');
      now = Object.values(production.state.products).map((p) => btn(productName(p), p.barcode, 'chip--go'));
    } else if (['await_weight', 'out_of_range'].includes(stateName) && prodP && scaleEm) {
      const mid = Math.round((prodP.minG + prodP.maxG) / 2);
      title = t('emu.now.weigh', { min: formatWeight(prodP.minG), max: formatWeight(prodP.maxG) });
      now = [put(mid, t('emu.weighOk', { w: formatWeight(mid) }), 'chip--go')];
      wrong = [put(prodP.minG - 20, t('emu.weighUnder', { w: formatWeight(prodP.minG - 20) }), 'chip--bad'), put(prodP.maxG + 25, t('emu.weighOver', { w: formatWeight(prodP.maxG + 25) }), 'chip--bad')];
      if (stateName === 'out_of_range') now.push(cmd('REWORK'), cmd('SCRAP'));
    } else if (stateName === 'verify_mark' && ctx.code) {
      title = t('emu.now.mark');
      now = [btn(t('emu.thisMark'), ctx.kind === 'kiz' ? ctx.raw : ctx.code, 'chip--go'), cmd('REPRINT')];
      if (prodP) wrong = [btn(t('emu.wrong.productInstead'), prodP.barcode, 'chip--bad')];
    }
  }
  if (inst && engine.state?.requires === 'supervisor') {
    title = t('emu.now.supervisor');
    now = cfg.users.filter((u) => roleRank[u.role] >= 2).map(card);
  }

  const last = ui.labels[0];
  const stickers = Object.values(s.orders).filter((o) => o.sticker && ['leased', 'assembled', 'in_supply', 'cancelled', 'review'].includes(o.status)).slice(0, 8);
  const pc = cfg.workstation.printerConfig;
  // Главный скан — первая кнопка «сейчас», крупно; остальные варианты — рядом, мельче.
  const [primary, ...alts] = now;
  if (primary) primary.classList.add('scanbtn');
  return el('div', { class: 'emu' }, [
    el('header', { class: 'emu__head' }, [
      el('span', { class: 'emu__beam', 'aria-hidden': 'true' }),
      el('div', {}, [el('b', { text: t('emu.title') }), el('p', { class: 'emu__note', text: t('emu.note') })]),
      el('button', { class: 'icon-btn', type: 'button', 'aria-label': t('common.close'), onclick: () => { emulatorOpen = false; render(); } }, icon('close', 16)),
    ]),
    title && el('section', { class: 'emu__now' }, [
      el('p', { class: 'emu__task', text: title }),
      primary || el('span', { class: 'muted', text: '—' }),
      alts.length ? el('div', { class: 'chips' }, alts) : null,
      ui.latency != null && el('p', { class: 'emu__hint', text: t('emu.latency', { ms: ui.latency }) }),
    ]),
    wrong.length ? el('section', { class: 'emu__sec emu__sec--wrong' }, [el('h4', { text: t('emu.mistakes') }), el('p', { class: 'emu__hint', text: t('emu.mistakesHint') }), el('div', { class: 'chips' }, wrong)]) : null,
    pr && el('section', { class: 'emu__sec emu__tray' }, [
      el('h4', { text: t('emu.printer') }),
      last ? labelPaper(last) : el('div', { class: 'paper paper--empty', text: t('emu.noLabels') }),
      el('p', { class: 'emu__meta', text: last
        ? `${last.out ? t('emu.labelOut') : t('emu.labelLost')}, ${fmtTime(last.at)}. ${t('emu.jobs', { n: pr.jobs.length })}`
        : t('emu.printerSize', { w: pc.widthMm, h: pc.heightMm, dpi: pc.dpi }) }),
      ui.labels.length > 1 ? el('div', { class: 'thumbs' }, ui.labels.slice(1, 5).map((l) => labelPaper(l))) : null,
    ]),
    el('details', { class: 'emu__more', open: !!ui.emuMore, ontoggle: (e) => { ui.emuMore = e.target.open; } }, [
      el('summary', { text: t('emu.more') }),
      el('h4', { text: t('emu.products') }),
      el('div', { class: 'chips' }, DEMO_PRODUCTS.map((p) => btn(`${productLabel(p)}${p.marked ? ' · Ⓜ' : ''}`, p.barcode))),
      el('h4', { text: t('emu.stickers') }),
      el('div', { class: 'chips' }, stickers.length ? stickers.map((o) => btn(`${mpLabel(o.marketplace)} ${o.externalId}`, o.sticker.code)) : el('span', { class: 'muted', text: t('emu.noStickers') })),
      el('h4', { text: t('emu.service') }),
      el('div', { class: 'chips' }, [...['REPRINT', 'SUSPEND', 'END_SHIFT', 'LOGOUT', 'NEXT_WORKFLOW'].map((n) => cmd(n)), ...cfg.users.map(card)]),
      el('h4', { text: t('emu.hardware') }),
      el('div', { class: 'chips' }, [
        em && el('button', { class: 'chip', type: 'button', onclick: () => { em.plug(!em.connected); }, text: em.connected ? t('emu.unplugScanner') : t('emu.plugScanner') }),
        pr && el('button', { class: 'chip', type: 'button', onclick: () => { pr.plug(!pr.connected); }, text: pr.connected ? t('emu.unplugPrinter') : t('emu.plugPrinter') }),
        pr && el('select', { class: 'chip', 'aria-label': t('emu.printer'), onchange: (e) => { pr.setMode(e.target.value); updateDeviceState(); } }, ['ok', 'offline', 'hang', 'lost'].map((m) => el('option', { value: m, selected: pr.mode === m, text: t(`emu.printer.${m}`) }))),
        el('button', { class: `chip${demoCheckerOnline ? '' : ' chip--bad'}`, type: 'button', onclick: () => { demoCheckerOnline = !demoCheckerOnline; demoChecker.setOnline(demoCheckerOnline); render(); }, text: demoCheckerOnline ? t('emu.gismtOff') : t('emu.gismtOn') }),
        gismt.status().state !== 'none' && el('button', { class: 'chip', type: 'button', onclick: () => gismt.setExpiry(Date.now() + 30 * 60 * 1000), text: t('emu.tokenExpiring') }),
        gismt.status().state !== 'none' && el('button', { class: 'chip chip--bad', type: 'button', onclick: () => gismt.setExpiry(Date.now() - 1000), text: t('emu.tokenExpired') }),
        order && el('button', { class: 'chip chip--bad', type: 'button', onclick: async () => { await coordinator.cancelOrder(order.id); }, text: t('emu.cancelOrder') }),
      ]),
    ]),
  ]);
}
let demoCheckerOnline = true;

// ---------- Демо ----------
async function demoConfig() {
  const c = defaultConfig();
  c.demo = true;
  c.org = { ...c.org, id: 'DEMO01', name: t('demo.org'), inn: '7700000000' };
  c.workstation.name = t('demo.ws');
  c.workstation.printer = { kind: 'emulator' };
  c.workstation.scanners = [{ kind: 'emulator' }, { kind: 'keyboard' }];
  const users = [
    ['U1', 'Анна Петрова', 'operator', 'ru', '1111'],
    ['U2', 'John Smith', 'operator', 'en', '2222'],
    ['U3', 'Мария Иванова', 'supervisor', 'ru', '3333'],
    ['U4', 'Admin', 'owner', LANGS.includes(deviceLang) ? deviceLang : 'en', '0000'],
    ['U5', 'Ольга Сидорова', 'signer', 'ru', '5555'],
  ];
  for (const [id, name, role, lang, pin] of users) c.users.push({ id, name, role, lang, pin: await hashPin(pin), cardVersion: 1 });
  return c;
}

// ---------- Pier ----------
function setupPier() {
  if (!epwa) return;
  // Таймеры аренды и обработка событий не должны засыпать вместе с дисплеем (ТЗ 2.2).
  epwa.power?.preventSleep?.({ display: true, reason: 'Packplace: packing station' }).catch?.(() => {});
  epwa.setMenu?.([{ title: t('app.title'), items: [
    { id: 'emulator', title: t('emu.title') },
    { id: 'fullscreen', title: t('menu.fullscreen'), key: 'f', modifiers: ['cmd', 'ctrl'] },
    { id: 'lock', title: t('menu.lock'), key: 'l', modifiers: ['cmd'] },
  ] }]).catch?.(() => {});
  epwa.on?.('menu', ({ id }) => {
    if (id === 'emulator') { emulatorOpen = !emulatorOpen; render(); }
    if (id === 'fullscreen') epwa.setFullScreen?.(!document.fullscreenElement);
    if (id === 'lock') logout('logout');
  });
}

// ---------- Офлайн ----------
async function setupOffline() {
  if (DEMO || !('serviceWorker' in navigator) || !window.caches) return;
  if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
  try {
    await navigator.serviceWorker.register('sw.js', { scope: './' });
    const cache = await caches.open('packplace-v1');
    const urls = new Set([new URL('./', location.href).href]);
    for (const entry of performance.getEntriesByType('resource')) {
      const url = new URL(entry.name);
      if (url.origin === location.origin && /\.(js|css|png|svg|woff2|webmanifest)$/.test(url.pathname)) urls.add(url.href);
    }
    await Promise.all([...urls].map((url) => cache.add(new Request(url, { cache: 'reload' })).catch(() => {})));
    for (const request of await cache.keys()) if (/[?&]v=/.test(request.url) && !urls.has(request.url)) await cache.delete(request);
  } catch { /* офлайн — приятное дополнение */ }
}

document.addEventListener('keydown', (e) => {
  // F2 — эмулятор (только для старших ролей и демо: оператору он не нужен).
  if (e.key === 'F2' && (cfg?.demo || roleRank[session?.user.role] >= 2)) { emulatorOpen = !emulatorOpen; render(); }
});
document.addEventListener('pointerdown', () => { sound.unlock(); touchIdle(); }, { capture: true });

boot().catch((error) => {
  console.error(error);
  $('app').replaceChildren(el('main', { class: 'center' }, el('div', { class: 'card' }, [el('h1', { text: t('boot.failed') }), el('pre', { text: String(error?.stack || error) })])));
});
setupOffline();

