// Сканеры (ТЗ 4.1). Процесс видит логическое устройство «scanner» и событие
// barcode.scanned; откуда пришли байты — дело адаптера.
//
// | Подключение          | Статус     | КИЗ |
// | USB HID POS          | основной   | да  |
// | USB CDC / вирт. COM  | основной   | да  |
// | эмуляция клавиатуры  | резервный  | нет — GS (0x1D) теряется или зависит от раскладки |
//
// Сигналы самого сканера выключаются: звук даёт приложение по результату
// проверки, а не сканер по факту считывания (ТЗ 5.1).

import { symbologyFromAim, splitAim, looksLikeMarking, asText } from './gs1.js';

function emitter() {
  const handlers = new Set();
  return {
    subscribe(fn) { handlers.add(fn); return () => handlers.delete(fn); },
    emit(e) { for (const fn of handlers) { try { fn(e); } catch { /* не ломаем адаптер */ } } },
  };
}

/** Байты считывания → полезная нагрузка barcode.scanned. */
export function scanPayload(bytes, { transport, symbology = null }) {
  const text = asText(bytes);
  const { aim, body } = splitAim(text);
  return {
    code: body,
    symbology: symbology || symbologyFromAim(aim) || guessSymbology(body),
    aim,
    transport,
    bytes: bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(text),
  };
}

export function guessSymbology(code) {
  if (/^\d{13}$/.test(code)) return 'ean13';
  if (/^\x1d?01\d{14}21/.test(code)) return code.includes('\x1d') ? 'gs1-datamatrix' : 'datamatrix';
  return 'code128';
}

/**
 * HID POS (страница usage 0x8C). Отчёт сканера в режиме HID POS у
 * распространённых моделей: [длина, AIM ×3, данные…, флаги]; бит 0 последнего
 * байта — «продолжение следует». Разметка у моделей отличается, поэтому она
 * параметр: layout подбирается на этапе 1 на трёх моделях сканеров (ТЗ 9.3).
 */
export function hidPosParser(layout = { lengthAt: 0, aimAt: 1, dataAt: 4, moreFlag: 'last' }) {
  let buffer = [];
  let aim = null;
  return function feed(report) {
    const data = report instanceof Uint8Array ? report : new Uint8Array(report);
    const length = data[layout.lengthAt];
    if (layout.aimAt != null && !buffer.length) {
      const a = String.fromCharCode(data[layout.aimAt], data[layout.aimAt + 1], data[layout.aimAt + 2]);
      aim = /^\][A-Za-z]\d$/.test(a) ? a : null;
    }
    const chunk = data.subarray(layout.dataAt, layout.dataAt + Math.max(0, Math.min(length, data.length - layout.dataAt)));
    buffer.push(...chunk);
    const more = layout.moreFlag === 'last' ? (data[data.length - 1] & 1) === 1 : false;
    if (more) return null;
    const bytes = Uint8Array.from(buffer);
    buffer = [];
    return { bytes, aim };
  };
}

/**
 * Поток байтов CDC/COM → считывания. Конец считывания — суффикс (CR/LF по
 * умолчанию) или тишина idleMs. GS внутри кода сохраняется.
 */
export function streamParser({ suffix = [0x0d, 0x0a], idleMs = 80, clock = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) } } = {}, onCode) {
  let buffer = [];
  let timer = null;
  const flush = () => {
    if (timer) { clock.clearTimeout(timer); timer = null; }
    if (!buffer.length) return;
    const bytes = Uint8Array.from(buffer);
    buffer = [];
    onCode(bytes);
  };
  return function feed(data) {
    for (const b of data) {
      if (suffix.includes(b)) { flush(); continue; }
      buffer.push(b);
    }
    if (buffer.length) {
      if (timer) clock.clearTimeout(timer);
      timer = clock.setTimeout(flush, idleMs);
    }
  };
}

/** HID POS через epwa.hid. device — HidDevice (выбран пользователем или сохранён). */
export function hidPosScanner(epwa, device, layout) {
  const ev = emitter();
  const parse = hidPosParser(layout);
  let off = [];
  let connected = false;
  return {
    id: `hid:${device.id}`, type: 'barcode-scanner', transport: 'hid-pos', kizAllowed: true,
    get connected() { return connected; },
    async connect() {
      await epwa.hid.open(device);
      connected = true;
      off.push(epwa.on('hid-inputreport', ({ device: id, data }) => {
        if (id !== device.id) return;
        const out = parse(data);
        if (out) ev.emit({ type: 'barcode.scanned', payload: scanPayload(Uint8Array.from([...(out.aim ? new TextEncoder().encode(out.aim) : []), ...out.bytes]), { transport: 'hid-pos' }) });
      }));
      off.push(epwa.on('hid-disconnect', ({ device: d }) => { if (d.id === device.id) { connected = false; ev.emit({ type: 'device.disconnected' }); } }));
      off.push(epwa.on('hid-connect', async ({ device: d }) => {
        if (d.id !== device.id) return;
        try { await epwa.hid.open(device); connected = true; ev.emit({ type: 'device.connected' }); } catch { /* не открылся — ждём следующего подключения */ }
      }));
      ev.emit({ type: 'device.connected' });
    },
    async disconnect() { off.forEach((f) => f()); off = []; connected = false; try { await epwa.hid.close(device); } catch { /* уже закрыт */ } },
    async getStatus() { return { status: connected ? 'ready' : 'disconnected' }; },
    async execute() { throw Object.assign(new Error('scanner.noCommands'), { definite: true }); },
    subscribe: ev.subscribe,
  };
}

/** USB CDC / виртуальный COM / RS-232 через epwa.serial. */
export function serialScanner(epwa, port, options = {}) {
  const ev = emitter();
  let off = [];
  let connected = false;
  const feed = streamParser(options, (bytes) => ev.emit({ type: 'barcode.scanned', payload: scanPayload(bytes, { transport: 'serial' }) }));
  const path = port.path || port;
  const open = () => epwa.serial.open(port, { baudRate: options.baudRate || 9600 });
  return {
    id: `serial:${path}`, type: 'barcode-scanner', transport: 'serial', kizAllowed: true,
    get connected() { return connected; },
    async connect() {
      await open();
      connected = true;
      off.push(epwa.on('serial-data', ({ port: p, data }) => { if (p === path) feed(data); }));
      off.push(epwa.on('serial-close', ({ port: p }) => {
        if (p !== path) return;
        connected = false;
        ev.emit({ type: 'device.disconnected' });
        // Вынутый адаптер: пытаемся открыть снова, пока не вставят обратно.
        const retry = async () => {
          if (connected) return;
          try { await open(); connected = true; ev.emit({ type: 'device.connected' }); } catch { setTimeout(retry, 2000); }
        };
        setTimeout(retry, 2000);
      }));
      ev.emit({ type: 'device.connected' });
    },
    async disconnect() { off.forEach((f) => f()); off = []; connected = false; try { await epwa.serial.close(path); } catch { /* уже закрыт */ } },
    async getStatus() { return { status: connected ? 'ready' : 'disconnected' }; },
    async execute() { throw Object.assign(new Error('scanner.noCommands'), { definite: true }); },
    subscribe: ev.subscribe,
  };
}

/**
 * Эмуляция клавиатуры — резерв для EAN-13 и Code 128 без FNC1. Ввод
 * отличается от человеческого скоростью: символы чаще, чем раз в 40 мс, и
 * Enter в конце. Код, похожий на КИЗ, отклоняется прямо здесь.
 */
export function keyboardScanner(target = globalThis.window, { maxGapMs = 40, minLength = 6 } = {}) {
  const ev = emitter();
  let buffer = '';
  let last = 0;
  let listening = false;
  const onKey = (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.timeStamp || performance.now();
    if (t - last > maxGapMs * 3) buffer = '';
    last = t;
    if (e.key === 'Enter') {
      if (buffer.length >= minLength) {
        e.preventDefault();
        const code = buffer;
        buffer = '';
        if (looksLikeMarking(code)) {
          ev.emit({ type: 'scan.rejected', payload: { code, reason: 'kiz.keyboardForbidden' } });
        } else {
          ev.emit({ type: 'barcode.scanned', payload: scanPayload(code, { transport: 'keyboard' }) });
        }
      }
      buffer = '';
      return;
    }
    if (e.key.length === 1) buffer += e.key;
  };
  return {
    id: 'keyboard', type: 'barcode-scanner', transport: 'keyboard', kizAllowed: false,
    get connected() { return listening; },
    async connect() { if (!listening) { target.addEventListener('keydown', onKey, true); listening = true; } ev.emit({ type: 'device.connected' }); },
    async disconnect() { target.removeEventListener('keydown', onKey, true); listening = false; },
    async getStatus() { return { status: listening ? 'ready' : 'disconnected' }; },
    async execute() { throw Object.assign(new Error('scanner.noCommands'), { definite: true }); },
    subscribe: ev.subscribe,
  };
}

/** Эмулятор сканера (ТЗ 3.6): «считывание» строки или байтов по команде сценария. */
export function emulatedScanner({ transport = 'emulator' } = {}) {
  const ev = emitter();
  let connected = true;
  return {
    id: 'emulator:scanner', type: 'barcode-scanner', transport, kizAllowed: true, emulator: true,
    get connected() { return connected; },
    async connect() { connected = true; ev.emit({ type: 'device.connected' }); },
    async disconnect() { connected = false; },
    async getStatus() { return { status: connected ? 'ready' : 'disconnected' }; },
    async execute() { throw Object.assign(new Error('scanner.noCommands'), { definite: true }); },
    plug(on) { connected = on; ev.emit({ type: on ? 'device.connected' : 'device.disconnected' }); },
    scan(code) {
      if (!connected) return false;
      ev.emit({ type: 'barcode.scanned', payload: scanPayload(typeof code === 'string' ? new Uint8Array([...code].map((c) => c.charCodeAt(0) & 0xff)) : code, { transport }) });
      return true;
    },
    subscribe: ev.subscribe,
  };
}
