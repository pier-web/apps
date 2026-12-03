// Проверка манифеста — как `web-runtime check` у Pier, плюс правила сборки
// магазина и предложения W3C о переводах. Чистый модуль без DOM: его можно
// гонять из node (`node --input-type=module -e "import('./src/manifest/lint.js')…"`).
//
// Откуда правило — в комментарии у каждого `[pier: …]`, `[store: …]`, `[w3c]`.
// Правила Pier перенесены из репозитория Pier:
//   Hosts/desktop/crates/pier-core/src/lint.rs      (errors/warnings/info, коды)
//   Hosts/desktop/crates/pier-core/src/manifest.rs  (разбор: что Pier отбрасывает, validated)
//   Hosts/desktop/crates/pier-core/src/pier_link.rs (is_allowed_origin)
//   Hosts/desktop/crates/pier-core/src/origin.rs    (same_origin)
//   Hosts/desktop/crates/pier-core/src/bonjour.rs   (service_type)
//   Sources/WebRuntimeCore/CLI/ManifestLint.swift   (те же коды; русские тексты отсюда)
// Коды находок Pier совпадают с `web-runtime check --json`, их можно сверять.
//
// Чего здесь нет сознательно: untrustedCertificate (сертификат хоста страница не
// видит), infoPlistKeys (внутренности macOS-установки).

import { PERMISSIONS, STORE_PERMISSIONS, CATEGORIES } from './data.js';

const KNOWN_PERMISSIONS = new Set(PERMISSIONS.map((p) => p.name));

/** База для адресов, когда манифест ещё нигде не лежит: как у Pier с локальным файлом (file:), без проверок origin. */
export const LOCAL_BASE = 'file:///manifest.webmanifest';

const str = (v) => (typeof v === 'string' ? v : null);
const objects = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object' && !Array.isArray(x)) : []);
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function resolve(raw, base) {
  try { return new URL(raw, base); } catch { return null; }
}

// [pier: manifest.rs parse_max_size] "32x32 48x48" → 48; "any"/пусто → 0.
export function parseMaxSize(sizes) {
  if (typeof sizes !== 'string') return 0;
  let max = 0;
  for (const token of sizes.split(' ').filter(Boolean)) {
    for (const n of token.split('x')) if (/^\d+$/.test(n)) max = Math.max(max, Number(n));
  }
  return max;
}

// [pier: manifest.rs Icon::is_vector / is_maskable_only]
const isVector = (icon) => (icon.type || '').includes('svg') || /\.svg$/i.test(icon.url.pathname.split('/').pop() || '');
function isMaskableOnly(icon) {
  const tokens = (icon.purpose ?? 'any').split(' ').filter(Boolean);
  return tokens.includes('maskable') && !tokens.includes('any');
}

// [pier: lint.rs parse_hex_color] "#rgb" / "#rrggbb", пробелы и табы по краям.
export function parseHexColor(text) {
  let hex = text.replace(/^[ \t]+|[ \t]+$/g, '');
  if (hex.startsWith('#')) hex = hex.slice(1);
  if ([...hex].length === 3) hex = [...hex].map((c) => c + c).join('');
  return /^[0-9a-fA-F]{6}$/.test(hex) ? '#' + hex.toLowerCase() : null;
}

// [pier: bonjour.rs service_type]
export function bonjourType(raw) {
  let text = raw.trim().toLowerCase();
  if (text.endsWith('.')) text = text.slice(0, -1);
  const labels = text.split('.');
  if (labels.length !== 2 || (labels[1] !== '_tcp' && labels[1] !== '_udp')) return null;
  if (!labels[0].startsWith('_')) return null;
  const body = labels[0].slice(1);
  if (body.length < 1 || body.length > 15) return null;
  const ok = /[a-z]/.test(body) && !body.startsWith('-') && !body.endsWith('-') && !body.includes('--') && /^[a-z0-9-]+$/.test(body);
  return ok ? text : null;
}

const DEFAULT_PORTS = { 'http:': '80', 'https:': '443' };
// [pier: origin.rs OriginPolicy::same_origin]
function sameOrigin(a, b) {
  if (a.protocol !== b.protocol || !a.hostname || !b.hostname) return false;
  const port = (u) => u.port || DEFAULT_PORTS[u.protocol] || '';
  return a.hostname.toLowerCase() === b.hostname.toLowerCase() && port(a) === port(b);
}
// [pier: pier_link.rs is_allowed_origin] https — всегда, http — только этот компьютер.
function isAllowedOrigin(url) {
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname.toLowerCase());
  return false;
}
const originDescription = (url) => (url.host || url.href);

/**
 * Разбор как у Pier (manifest.rs Manifest::parse): то, что Pier отбрасывает
 * молча (иконка без src, shortcut без name/url, file_handler без accept), сюда
 * не попадает. Ошибка — {error: code}.
 */
export function pierParse(doc, base) {
  if (!isObject(doc)) return { error: 'badJSON' };
  const rawStart = str(doc.start_url);
  if (rawStart === null) return { error: 'missingStartURL' };
  const startURL = resolve(rawStart, base);
  if (!startURL) return { error: 'badStartURL', raw: rawStart };
  const icons = objects(doc.icons).flatMap((icon, index) => {
    const url = str(icon.src) !== null ? resolve(icon.src, base) : null;
    return url ? [{ index, url, size: parseMaxSize(icon.sizes), type: str(icon.type), purpose: str(icon.purpose) }] : [];
  });
  const shortcuts = objects(doc.shortcuts).flatMap((s, index) => {
    const name = str(s.name);
    const url = str(s.url) !== null ? resolve(s.url, base) : null;
    return name && url ? [{ index, url, title: str(s.short_name) ?? name }] : [];
  });
  const fileHandlers = objects(doc.file_handlers).flatMap((h, index) => {
    const raw = str(h.action);
    const action = raw ? resolve(raw, base) : null;
    const accept = isObject(h.accept) ? Object.values(h.accept).filter(Array.isArray) : [];
    return action && accept.length ? [{ index, action }] : [];
  });
  const rawScope = str(doc.scope);
  const rawPermissions = Array.isArray(doc.epwa?.permissions) ? doc.epwa.permissions : [];
  const permissions = [...new Set(rawPermissions.filter((p) => typeof p === 'string' && KNOWN_PERMISSIONS.has(p)))];
  return {
    name: str(doc.name), shortName: str(doc.short_name), id: str(doc.id),
    startURL, scope: rawScope !== null ? resolve(rawScope, base) : null,
    display: str(doc.display), themeColor: str(doc.theme_color), backgroundColor: str(doc.background_color),
    icons, shortcuts, fileHandlers, permissions,
  };
}

/** Идентичность приложения (manifest.rs Manifest::identity): id от origin start_url, иначе start_url без #. */
export function identityOf(doc, address) {
  const parsed = pierParse(doc, address || LOCAL_BASE);
  if (parsed.error) return null;
  const start = new URL(parsed.startURL.href); start.hash = '';
  if (parsed.id === null) return start.href;
  if (start.origin === 'null') return start.href;
  return resolve(parsed.id, start.origin + '/')?.href ?? start.href;
}

/** Bundle id как у Pier (bundle_identity.rs): io.pier.app.<первые 6 байт SHA-256 идентичности>. */
export async function bundleIdOf(identity) {
  if (!identity || !globalThis.crypto?.subtle) return null;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity)));
  return 'io.pier.app.' + [...digest.slice(0, 6)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Проверка тега BCP 47: форма — регуляркой (язык[-письменность][-регион][-вариант]),
// а «такого языка нет» — Intl.DisplayNames без запасного варианта.
const TAG_RE = /^[a-z]{2,3}(-[a-z]{4})?(-([a-z]{2}|\d{3}))?(-([a-z\d]{5,8}|\d[a-z\d]{3}))*$/i;
export function checkLanguageTag(tag) {
  if (typeof tag !== 'string' || !TAG_RE.test(tag)) return 'badTag';
  try { Intl.getCanonicalLocales(tag); } catch { return 'badTag'; }
  try {
    const names = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
    const primary = tag.split('-')[0];
    if (!names.of(primary) || names.of(primary) === primary) return 'unknownTag';
  } catch { /* без DisplayNames — довольствуемся формой */ }
  return null;
}

/** Теги «один язык» для правила «перевод на язык самого манифеста». */
function sameLanguage(a, b) {
  const x = a.toLowerCase(), y = b.toLowerCase();
  return x === y || x.split('-')[0] === y || y.split('-')[0] === x;
}

/** SemVer 2.0, строго: MAJOR.MINOR.PATCH[-pre][+build] — как AppVersion в Pier. */
export function isSemVer(text) {
  return typeof text === 'string'
    && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-((0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(\.(0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(\+[0-9a-zA-Z-]+(\.[0-9a-zA-Z-]+)*)?$/.test(text);
}

/** Порядок версий SemVer (−1, 0, 1); null — не SemVer. */
export function compareSemVer(a, b) {
  if (!isSemVer(a) || !isSemVer(b)) return null;
  const split = (v) => { const [core, pre] = v.split('+')[0].split(/-(.*)/s); return [core.split('.').map(Number), pre ? pre.split('.') : []]; };
  const [ca, pa] = split(a); const [cb, pb] = split(b);
  for (let i = 0; i < 3; i++) if (ca[i] !== cb[i]) return ca[i] < cb[i] ? -1 : 1;
  if (!pa.length || !pb.length) return pa.length === pb.length ? 0 : (pa.length ? -1 : 1);
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    if (pa[i] === pb[i]) continue;
    const na = /^\d+$/.test(pa[i]); const nb = /^\d+$/.test(pb[i]);
    if (na && nb) return Number(pa[i]) < Number(pb[i]) ? -1 : 1;
    if (na !== nb) return na ? -1 : 1;
    return pa[i] < pb[i] ? -1 : 1;
  }
  return pa.length === pb.length ? 0 : (pa.length < pb.length ? -1 : 1);
}

/** Открытый ключ Ed25519 в base64 — ровно 32 байта (`web-runtime keygen`). */
export function isPublisherKey(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(text.trim())) return false;
  try { return atob(text.trim()).length === 32; } catch { return false; }
}

/**
 * Все находки сразу. `address` — адрес манифеста (http(s)) или пусто: тогда
 * база file:, как у `web-runtime check` с локальным файлом, и правила origin
 * не применяются. `t(en, ru)` выбирает язык сообщения.
 * Находка: {level: error|warning|info, source: pier|store|w3c, code, field, message}.
 */
export function lint(doc, { address = '', t = (en) => en } = {}) {
  const out = [];
  const add = (level, source, code, field, message) => out.push({ level, source, code, field, message });
  let manifestURL = null;
  if (address) { try { manifestURL = new URL(address); } catch { /* ниже */ } }
  const isNetwork = !!manifestURL && (manifestURL.protocol === 'http:' || manifestURL.protocol === 'https:');
  if (address && !isNetwork) {
    add('warning', 'editor', 'badAddress', 'address', t('The manifest address is not an http(s) URL — origin rules are skipped.', 'Адрес манифеста — не http(s)-ссылка: правила origin не проверяются.'));
  }
  const base = isNetwork ? manifestURL.href : LOCAL_BASE;

  if (!isObject(doc)) {
    add('error', 'pier', 'badJSON', null, t('The manifest must be a JSON object.', 'Манифест должен быть JSON-объектом.'));
    return out;
  }

  // ---------- Pier: ошибки (установка откажет) ----------
  const m = pierParse(doc, base);
  if (m.error === 'missingStartURL') {
    // [pier: manifest.rs ManifestError::MissingStartUrl] — Pier не загрузит манифест вовсе (check: код 2).
    add('error', 'pier', 'missingStartURL', 'start_url', t('No “start_url”: Pier can’t load this manifest at all.', 'Нет «start_url»: Pier не сможет загрузить такой манифест.'));
  } else if (m.error === 'badStartURL') {
    add('error', 'pier', 'badStartURL', 'start_url', t(`start_url is not a valid URL: ${m.raw}`, `start_url — не адрес: ${m.raw}`));
  }

  if (!m.error) {
    // [pier: manifest.rs Manifest::validated] — только для манифеста из сети; как и Pier, первая ошибка.
    if (isNetwork) {
      const origin = originDescription(manifestURL);
      const foreign = (field, url) => t(
        `The manifest of ${origin} points “${field}” at another site (${url}). Pier installs an app only for the site that published the manifest.`,
        `Манифест сайта ${origin} указывает «${field}» на другой сайт (${url}). Pier ставит приложение только для того сайта, который опубликовал манифест.`);
      if (!isAllowedOrigin(manifestURL)) {
        add('error', 'pier', 'insecureSite', 'address', t(`Apps install only from HTTPS sites, not ${manifestURL.href}.`, `Приложения ставятся только с сайтов по HTTPS, а не ${manifestURL.href}.`));
      } else if (!sameOrigin(m.startURL, manifestURL) || !isAllowedOrigin(m.startURL)) {
        add('error', 'pier', 'foreignStartURL', 'start_url', foreign('start_url', m.startURL.href));
      } else if (m.scope && !sameOrigin(m.scope, manifestURL)) {
        add('error', 'pier', 'foreignScope', 'scope', foreign('scope', m.scope.href));
      }
    }

    // ---------- Pier: предупреждения [pier: lint.rs warnings] ----------
    if (m.id === null) {
      add('warning', 'pier', 'noId', 'id', t(
        'No “id” in the manifest: the app’s identity (and its storage) is tied to start_url — changing start_url later makes a second app, not an update.',
        'В манифесте нет «id»: идентичность приложения (и его хранилище) привязана к start_url — смена start_url в будущем создаст второе приложение, а не обновит первое.'));
    }
    if (!m.icons.length) {
      add('warning', 'pier', 'noIcons', 'icons', t('No icons in the manifest: the app will install with a generic icon.', 'В манифесте нет иконок: приложение установится с иконкой по умолчанию.'));
    } else {
      if (!m.icons.some((i) => !isVector(i) && i.size >= 512)) {
        add('warning', 'pier', 'noLargeIcon', 'icons', t('No icon ≥ 512×512 px: the Dock and file manager scale up a smaller (or vector) one.', 'Нет иконки размером ≥ 512×512 px: Dock и Finder будут растягивать более мелкую (или векторную).'));
      }
      if (m.icons.every(isVector)) {
        add('warning', 'pier', 'svgOnlyIcons', 'icons', t('All icons are SVG: Pier rasterizes the first one that loads — a matching PNG avoids surprises.', 'Все иконки — SVG: Pier растеризует первую, которая загрузится, — PNG того же дизайна подстрахует от сюрпризов.'));
      }
      if (m.icons.every(isMaskableOnly)) {
        add('warning', 'pier', 'maskableOnlyIcons', 'icons', t(
          'All icons are purpose: maskable only: they have safe-zone padding meant for a mask — add an “any” icon too, or Pier’s app icon will look padded.',
          'Все иконки помечены только purpose: maskable: у них поля под обрезку под маску — добавьте ещё иконку без purpose (или с «any»), иначе значок в Dock будет с рамкой.'));
      }
    }
  }
  if (str(doc.name) === null && str(doc.short_name) === null) {
    add('warning', 'pier', 'noName', 'name', t('Neither “name” nor “short_name” is set: the app installs as “web-runtime”.', 'Не заданы ни «name», ни «short_name»: приложение установится под именем «web-runtime».'));
  }
  const rawPermissions = Array.isArray(doc.epwa?.permissions) ? doc.epwa.permissions.filter((p) => typeof p === 'string') : [];
  const unknown = [...new Set(rawPermissions.filter((p) => !KNOWN_PERMISSIONS.has(p)))];
  if (unknown.length) {
    add('warning', 'pier', 'unknownPermissions', 'epwa.permissions', t(
      `Unknown names in epwa.permissions: ${unknown.join(', ')}. Pier silently drops what it doesn’t recognize — the app simply won’t have that capability.`,
      `Неизвестные имена в epwa.permissions: ${unknown.join(', ')}. Pier молча отбрасывает непонятное — приложение просто не получит эту возможность.`));
  }
  const rawBonjour = Array.isArray(doc.epwa?.bonjour) ? doc.epwa.bonjour.filter((s) => typeof s === 'string') : [];
  const badTypes = rawBonjour.filter((s) => !bonjourType(s));
  if (badTypes.length) {
    add('warning', 'pier', 'badBonjourTypes', 'epwa.bonjour', t(
      `Not Bonjour service types in epwa.bonjour: ${badTypes.join(', ')}. A type is two labels, like “_http._tcp”; Pier drops the rest, and net.browse for them answers E_DENIED.`,
      `Не типы Bonjour-сервисов в epwa.bonjour: ${badTypes.join(', ')}. Тип — пара меток, например «_http._tcp»; остальное Pier отбрасывает, и net.browse по ним ответит E_DENIED.`));
  }
  if (rawBonjour.length && !rawPermissions.includes('network')) {
    add('warning', 'pier', 'bonjourWithoutNetwork', 'epwa.permissions', t(
      'epwa.bonjour is set, but “network” is not in epwa.permissions — net.browse and net.listen will answer E_DENIED.',
      'Задан epwa.bonjour, но «network» нет в epwa.permissions — net.browse и net.listen ответят E_DENIED.'));
  }
  if (!m.error && isNetwork) {
    const foreignShortcuts = m.shortcuts.filter((s) => !sameOrigin(s.url, manifestURL));
    if (foreignShortcuts.length) {
      add('warning', 'pier', 'foreignShortcuts', `shortcuts.${foreignShortcuts[0].index}.url`, t(
        `shortcuts pointing at another origin will be dropped at install: ${foreignShortcuts.map((s) => s.title).join(', ')}.`,
        `shortcuts, указывающие на другой origin, будут отброшены при установке: ${foreignShortcuts.map((s) => s.title).join(', ')}.`));
    }
    const foreignHandlers = m.fileHandlers.filter((h) => !sameOrigin(h.action, manifestURL));
    if (foreignHandlers.length) {
      add('warning', 'pier', 'foreignFileHandlers', `file_handlers.${foreignHandlers[0].index}.action`, t(
        `file_handlers pointing at another origin will be dropped at install: ${foreignHandlers.map((h) => h.action.href).join(', ')}.`,
        `file_handlers, указывающие на другой origin, будут отброшены при установке: ${foreignHandlers.map((h) => h.action.href).join(', ')}.`));
    }
  }
  // ---------- Pier: выпуски [pier: lint.rs release_findings] ----------
  const epwa = isObject(doc.epwa) ? doc.epwa : {};
  if (doc.version !== undefined && !isSemVer(doc.version)) {
    add('warning', 'pier', 'badVersion', 'version', t(
      '“version” is not SemVer (MAJOR.MINOR.PATCH, e.g. 1.4.0): Pier ignores it, and the app gets no snapshot or update prompts by version.',
      '«version» не в формате SemVer (MAJOR.MINOR.PATCH, например 1.4.0): Pier его не учитывает, и у приложения не будет снимка и предложений обновиться по версии.'));
  }
  if (epwa.min_version !== undefined && !isSemVer(epwa.min_version)) {
    add('warning', 'pier', 'badMinVersion', 'epwa.min_version', t('epwa.min_version is not SemVer — it is ignored.', 'epwa.min_version не в формате SemVer — он не учитывается.'));
  }
  if (compareSemVer(doc.version, epwa.min_version) === -1) {
    add('warning', 'pier', 'minVersionAboveVersion', 'epwa.min_version', t(
      `epwa.min_version (${epwa.min_version}) is above “version” (${doc.version}): no release satisfies it.`,
      `epwa.min_version (${epwa.min_version}) выше «version» (${doc.version}): ни один выпуск ему не удовлетворит.`));
  }
  if (epwa.release_notes !== undefined && typeof epwa.release_notes !== 'string') {
    add('warning', 'pier', 'badReleaseNotes', 'epwa.release_notes', t('epwa.release_notes must be a string: text or a link to the release notes.', 'epwa.release_notes должен быть строкой: текстом или ссылкой на заметки к выпуску.'));
  }
  if (epwa.update !== undefined && epwa.update !== 'prompt' && epwa.update !== 'auto') {
    add('warning', 'pier', 'badUpdateMode', 'epwa.update', t('epwa.update is “prompt” or “auto”; anything else means “prompt”.', 'epwa.update — «prompt» или «auto»; любое другое значение считается «prompt».'));
  }
  const hasKey = isPublisherKey(epwa.publisher_key);
  if (epwa.publisher_key !== undefined && !hasKey) {
    add('error', 'pier', 'badPublisherKey', 'epwa.publisher_key', t(
      'epwa.publisher_key is not an Ed25519 public key (32 bytes, base64) — create one with “web-runtime keygen”.',
      'epwa.publisher_key — не открытый ключ Ed25519 (32 байта в base64); создать ключ: «web-runtime keygen».'));
  }
  if (epwa.update === 'auto' && !hasKey) {
    add('warning', 'pier', 'autoUpdateUnsigned', 'epwa.update', t(
      'epwa.update: “auto” works only for signed releases (epwa.publisher_key); without a key every update waits for the user.',
      'epwa.update: «auto» действует только у подписанных выпусков (epwa.publisher_key); без ключа каждое обновление ждёт согласия пользователя.'));
  }
  if (typeof epwa.release === 'string' && isNetwork) {
    const list = resolve(epwa.release, manifestURL.href);
    if (list && !sameOrigin(list, manifestURL)) {
      add('warning', 'pier', 'foreignRelease', 'epwa.release', t(
        'epwa.release points at another origin and is ignored: the release list must live on the app’s own site.',
        'epwa.release указывает на другой origin и не учитывается: список выпуска должен лежать на сайте приложения.'));
    }
  }
  if (hasKey && epwa.release === undefined) {
    add('warning', 'pier', 'publisherKeyWithoutRelease', 'epwa.publisher_key', t(
      'epwa.publisher_key is set but there is no epwa.release: there is nothing to sign — publish a release list with “web-runtime sign”.',
      'Задан epwa.publisher_key, но нет epwa.release: подписывать нечего — опубликуйте список выпуска через «web-runtime sign».'));
  }
  if (isSemVer(doc.version) && epwa.release === undefined) {
    add('info', 'pier', 'versionWithoutRelease', 'version', t(
      '“version” without epwa.release: Pier shows “site updated” when the version changes, but keeps no snapshot of the app (it loads from the site each time).',
      '«version» без epwa.release: Pier покажет «сайт обновился» при смене версии, но снимка приложения не держит (оно каждый раз грузится с сайта).'));
  }

  const display = str(doc.display);
  if (display !== null && display !== 'standalone') {
    add('warning', 'pier', 'displayNotStandalone', 'display', t(
      `display: “${display}” — Pier always runs the app in its own window either way; the value only matters if the page reads it itself.`,
      `display: «${display}» — Pier всё равно всегда показывает приложение в своём окне; значение важно, только если страница сама его читает.`));
  }
  for (const [key, code] of [['theme_color', 'badThemeColor'], ['background_color', 'badBackgroundColor']]) {
    const value = str(doc[key]);
    if (value !== null && !parseHexColor(value)) {
      add('warning', 'pier', code, key, t(`${key} “${value}” doesn’t parse as #rgb/#rrggbb — Pier ignores it.`, `${key} «${value}» не разбирается как #rgb/#rrggbb — Pier его проигнорирует.`));
    }
  }

  // ---------- Pier: сведения [pier: lint.rs info] ----------
  const displayName = str(doc.name) ?? str(doc.short_name) ?? 'web-runtime';
  add('info', 'pier', 'appName', 'name', t(`App name: “${displayName}”.`, `Имя приложения: «${displayName}».`));
  const granted = PERMISSIONS.filter((p) => rawPermissions.includes(p.name));
  // Порядок — как в манифесте (permissions.rs parse_manifest_permissions).
  const ordered = [...new Set(rawPermissions)].map((n) => granted.find((p) => p.name === n)).filter(Boolean);
  add('info', 'pier', 'permissions', 'epwa.permissions', ordered.length
    ? t(`Install dialog will list: ${ordered.map((p) => p.en).join('; ')}.`, `Диалог установки покажет: ${ordered.map((p) => p.ru).join('; ')}.`)
    : t('Install dialog: no native capabilities requested.', 'Диалог установки: нативные возможности не запрошены.'));

  // ---------- Магазин [store: build.mjs loadApp, README «Добавить приложение»] ----------
  const storeName = String(doc.name || doc.short_name || '').trim();
  if (!storeName) add('error', 'store', 'storeNoName', 'name', t('Pier Store needs a name (or short_name).', 'Pier Store нужно имя (name или short_name).'));
  if (!isNetwork) {
    add('info', 'store', 'storeNoAddress', 'address', t(
      'Set the manifest address to check origins: the store and Pier require start_url and scope on the manifest’s own https origin.',
      'Укажите адрес манифеста, чтобы проверить origin: магазин и Pier требуют start_url и scope на том же https-origin, что и манифест.'));
  }
  if (doc.epwa?.permissions !== undefined && !Array.isArray(doc.epwa.permissions)) {
    add('error', 'store', 'storePermissionsNotList', 'epwa.permissions', t('epwa.permissions must be a list.', 'epwa.permissions должен быть списком.'));
  }
  const storeUnknown = [...new Set(rawPermissions.filter((p) => !STORE_PERMISSIONS.includes(p)))];
  if (storeUnknown.length) {
    add('error', 'store', 'storeUnknownPermissions', 'epwa.permissions', t(
      `Pier Store’s build doesn’t accept: ${storeUnknown.join(', ')}.`,
      `Сборка Pier Store не принимает: ${storeUnknown.join(', ')}.`));
  }
  // build.mjs pickIcon: PNG (по type или по .png в src) с purpose «any».
  const storeIcon = objects(doc.icons).some((icon) => {
    const purposes = String(icon.purpose || 'any').split(/\s+/);
    const png = !icon.type || icon.type === 'image/png' || /\.png($|\?)/i.test(icon.src || '');
    return icon.src && png && purposes.includes('any');
  });
  if (!storeIcon) add('error', 'store', 'storeNoIcon', 'icons', t('Pier Store needs a PNG icon with purpose “any”.', 'Pier Store нужна PNG-иконка с purpose «any».'));
  const categories = Array.isArray(doc.categories) ? doc.categories.map((c) => String(c).trim().toLowerCase()) : [];
  const unknownCategories = categories.filter((c) => !(c in CATEGORIES));
  if (unknownCategories.length) {
    add('warning', 'store', 'storeUnknownCategories', 'categories', t(
      `Not W3C categories, the store ignores them: ${unknownCategories.join(', ')}.`,
      `Не категории W3C, магазин их пропустит: ${unknownCategories.join(', ')}.`));
  }
  if (!categories.some((c) => c in CATEGORIES)) {
    add('info', 'store', 'storeNoCategories', 'categories', t('No known categories: the store lists the app under “Other”.', 'Нет известных категорий: в магазине приложение окажется в «Другом».'));
  }
  if (!String(doc.description || '').trim()) {
    add('warning', 'store', 'storeNoDescription', 'description', t('No description: the store card will be empty.', 'Нет description: карточка в магазине будет пустой.'));
  }
  const ownLang = String(doc.lang || '').toLowerCase().split('-')[0];
  if (ownLang !== 'ru' && !String(doc.translations?.ru?.name || '').trim()) {
    add('info', 'store', 'storeNoRu', 'translations', t('No translations.ru: the store shows the original name and description on its Russian page.', 'Нет translations.ru: русская витрина магазина покажет исходные имя и описание.'));
  }
  if (Array.isArray(doc.screenshots) && doc.screenshots.length > 6) {
    add('info', 'store', 'storeScreenshots', 'screenshots', t('The store shows only the first six screenshots.', 'Магазин показывает только первые шесть скриншотов.'));
  }

  // ---------- Переводы [w3c: Manifest Incubations, translations] ----------
  if (doc.translations !== undefined) {
    if (!isObject(doc.translations)) {
      add('error', 'w3c', 'translationsNotObject', 'translations', t('“translations” must be an object: {"fr": {"name": …}}.', '«translations» должен быть объектом: {"fr": {"name": …}}.'));
    } else {
      for (const [tag, entry] of Object.entries(doc.translations)) {
        const problem = checkLanguageTag(tag);
        if (problem === 'badTag') add('error', 'w3c', 'badLanguageTag', `translations.${tag}`, t(`“${tag}” is not a BCP 47 language tag (like “fr” or “pt-BR”).`, `«${tag}» — не языковой тег BCP 47 (вроде «fr» или «pt-BR»).`));
        else if (problem === 'unknownTag') add('error', 'w3c', 'unknownLanguage', `translations.${tag}`, t(`Unknown language “${tag}”.`, `Неизвестный язык «${tag}».`));
        if (!isObject(entry)) add('error', 'w3c', 'translationNotObject', `translations.${tag}`, t(`translations.${tag} must be an object.`, `translations.${tag} должен быть объектом.`));
        if (doc.lang && sameLanguage(tag, String(doc.lang))) {
          add('warning', 'w3c', 'translationSameAsLang', `translations.${tag}`, t(
            `Translation to “${tag}”, the manifest’s own language (lang: “${doc.lang}”) — the base fields already cover it.`,
            `Перевод на «${tag}» — язык самого манифеста (lang: «${doc.lang}»): его уже покрывают основные поля.`));
        }
      }
    }
  }
  if (doc.lang !== undefined && (typeof doc.lang !== 'string' || checkLanguageTag(doc.lang))) {
    add('warning', 'w3c', 'badLang', 'lang', t(`lang “${doc.lang}” is not a known BCP 47 tag.`, `lang «${doc.lang}» — не известный тег BCP 47.`));
  }
  return out;
}
