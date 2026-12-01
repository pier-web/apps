// Pier: кнопка «Открыть в приложении» для любого сайта. ES-модуль без зависимостей —
// скопируйте на свой сайт (канонический — mac-web-runtime/Web/pier-launch.js).
//
// Сайт открывает ссылку epwa://launch: Pier ставит (или открывает) приложение сайта
// и передаёт ему состояние страницы в `start_url?pier-handoff=…`. Нет Pier — ссылка
// никуда не ведёт, и сайт предлагает его скачать.

/**
 * Постоянные ссылки на последний выпуск Pier по ОС. Новая ОС — новая строка здесь,
 * остальной код берёт адрес отсюда.
 */
export const PIER_DOWNLOAD_URLS = {
  macos: 'https://github.com/roman-yerin/pier/releases/latest/download/Pier.dmg',
  // Выпуска Pier для Windows ещё нет (установщик — 42u.12.1): пока null, сайт не
  // должен предлагать Windows-посетителю несуществующий Pier-Setup.exe или .dmg.
  // С первым выпуском — 'https://github.com/roman-yerin/pier/releases/latest/download/Pier-Setup.exe'.
  windows: null,
};

/**
 * ОС посетителя для выбора ссылки и подписи: 'macos', 'windows' или '' (неизвестно).
 * Сначала берём userAgentData/platform, UA — только если платформа пуста (старые браузеры).
 * UA для Mac не смотрим: иначе ответ на пустой platform изменился бы, а macOS должна
 * вести себя как прежде. `^win` — не `win`: «Darwin» тоже содержит «win».
 */
function detectOS() {
  const platform = navigator.userAgentData?.platform || navigator.platform || '';
  if (/mac/i.test(platform)) return 'macos';
  if (/^win/i.test(platform)) return 'windows';
  if (!platform && /windows/i.test(navigator.userAgent || '')) return 'windows';
  return '';
}

/** Постоянная ссылка на последний выпуск Pier для этой ОС; неизвестная ОС — как macOS. */
export const PIER_DOWNLOAD_URL = PIER_DOWNLOAD_URLS[detectOS()] ?? PIER_DOWNLOAD_URLS.macos;

/**
 * Предлагать приложение можно: это Mac или Windows и не сам Pier. iPad выдаёт себя за Mac,
 * но у Mac сенсорного экрана нет — любое касание значит «не Mac». На Windows сенсорный
 * экран бывает у ноутбуков и планшетов, поэтому касание там не проверяем.
 */
export function canInstallApp() {
  if (window.epwa) return false;
  const os = detectOS();
  if (os === 'windows') return !!PIER_DOWNLOAD_URLS.windows;
  return os === 'macos' && !navigator.maxTouchPoints;
}

/**
 * Подпись предложения установить Pier. Язык — по `lang` (по умолчанию navigator.language):
 * «ru…» — по-русски, остальное — по-английски.
 */
export function installLabel(lang = navigator.language || '') {
  const ru = /^ru\b/i.test(lang);
  if (detectOS() === 'windows') return ru ? 'Установить Pier для Windows' : 'Install Pier for Windows';
  return ru ? 'Установить Pier' : 'Install Pier';
}

/** Любое JSON-значение → base64url (компактно и безопасно для ссылки). */
export function encodeHandoff(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeHandoff(text) {
  try {
    const base64 = text.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))));
  } catch {
    return null;
  }
}

/** Состояние, переданное сайтом при переходе в приложение; параметр убирается из адреса. */
export function takeHandoff(param = 'pier-handoff') {
  const url = new URL(location.href);
  const raw = url.searchParams.get(param);
  if (raw === null) return null;
  url.searchParams.delete(param);
  history.replaceState(history.state, '', url.pathname + url.search + url.hash);
  return decodeHandoff(raw);
}

/**
 * Предел длины закодированного `handoff` (как `PierLink.maxHandoffLength`). Длиннее —
 * Pier откроет приложение без состояния: оно едет в query запроса `start_url`, а
 * серверы часто режут строку запроса. Большие списки (очередь, выделение) лучше
 * передавать ссылкой на них — id плейлиста, окно вокруг текущего элемента.
 */
export const MAX_HANDOFF_LENGTH = 16384;

/**
 * Открыть сайт в приложении Pier (Pier сам поставит его, если нужно).
 *
 * - `manifest` — адрес web app manifest сайта (относительный — от страницы);
 * - `handoff` — состояние страницы (любое JSON-значение), придёт приложению;
 *   длиннее `MAX_HANDOFF_LENGTH` в base64url — не отправляется (предупреждение в консоли);
 * - `onLaunched` — страница ушла в фон: Pier открылся;
 * - `onMissing` — за `timeout` мс ничего не произошло: скорее всего, Pier не установлен.
 *   Браузер может сначала спросить «Открыть Pier?» — тогда `onLaunched` придёт позже
 *   (слушаем до минуты), и подсказку об установке стоит спрятать.
 * - `navigate` — как открыть ссылку (для тестов); по умолчанию — переход по ней.
 */
export function launchApp({
  manifest, handoff, timeout = 1500, onLaunched, onMissing,
  navigate = (url) => { location.href = url; },
} = {}) {
  const link = new URL('epwa://launch');
  link.searchParams.set('manifest', new URL(manifest, location.href).href);
  if (handoff !== undefined) {
    const encoded = encodeHandoff(handoff);
    if (encoded.length <= MAX_HANDOFF_LENGTH) link.searchParams.set('handoff', encoded);
    else console.warn(`pier-launch: handoff ${encoded.length} > ${MAX_HANDOFF_LENGTH} chars, app opens without state`);
  }

  let launched = false;
  const onVisibility = () => { if (document.hidden) done(); };
  const cleanup = () => {
    window.removeEventListener('blur', done);
    document.removeEventListener('visibilitychange', onVisibility);
  };
  function done() {
    if (launched) return;
    launched = true;
    cleanup();
    onLaunched?.();
  }
  window.addEventListener('blur', done);
  document.addEventListener('visibilitychange', onVisibility);
  setTimeout(() => { if (!launched) onMissing?.(); }, timeout);
  setTimeout(cleanup, 60_000);
  navigate(link.href);
}
