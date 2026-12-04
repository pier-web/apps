// Весы (ТЗ 4.3): текущая масса, признак стабильности, тарирование, состояние.
// Процесс видит логическое устройство «scale» и события scale.changed /
// scale.stable; масса внутри — всегда в граммах (ТЗ 8.5), показ — по настройке.
//
// Протоколы весов разные; здесь — распространённый непрерывный ASCII-поток
// (CAS, «Штрих», многие китайские весы): строки вида
//   ST,GS,+  0.500kg   — стабильно, брутто
//   US,NT,-  0.012kg   — нестабильно, нетто
// и простой запрос/ответ (протокол «W»: страница шлёт W, весы — строку массы).
// Конкретные модели и их протоколы подбираются на этапе 1 (ТЗ 9.3) — разбор
// вынесен в чистую функцию с тестами, адаптер только читает порт.

import { streamParser } from './scanner.js';

const UNIT = { kg: 1000, g: 1, lb: 453.59237, oz: 28.349523125 };

/** Строка весов → { grams, stable, net } или null. */
export function parseScaleLine(line) {
  const text = String(line).trim();
  let m = /^(ST|US|OL)\s*,\s*(GS|NT|TR)?\s*,?\s*([+-])?\s*([\d.]+)\s*(kg|g|lb|oz)$/i.exec(text);
  if (m) {
    if (m[1].toUpperCase() === 'OL') return { grams: null, stable: false, overload: true };
    const value = Number(m[4]) * UNIT[m[5].toLowerCase()] * (m[3] === '-' ? -1 : 1);
    return { grams: Math.round(value * 10) / 10, stable: m[1].toUpperCase() === 'ST', net: (m[2] || '').toUpperCase() === 'NT' };
  }
  m = /^([+-])?\s*([\d.]+)\s*(kg|g|lb|oz)\s*(\?|S|U)?$/i.exec(text);
  if (m) {
    const value = Number(m[2]) * UNIT[m[3].toLowerCase()] * (m[1] === '-' ? -1 : 1);
    return { grams: Math.round(value * 10) / 10, stable: !(m[4] === '?' || m[4]?.toUpperCase() === 'U'), net: false };
  }
  return null;
}

function emitter() {
  const handlers = new Set();
  return {
    subscribe(fn) { handlers.add(fn); return () => handlers.delete(fn); },
    emit(e) { for (const fn of handlers) { try { fn(e); } catch { /* не ломаем адаптер */ } } },
  };
}

/**
 * Общая логика: из потока показаний — события. scale.stable — один раз на
 * каждое новое устойчивое показание (не на каждую строку потока), иначе
 * процесс получал бы «положили» десятки раз в секунду.
 */
function readingTracker(ev, { epsilonG = 2 } = {}) {
  let last = null;
  let lastStable = null;
  return {
    get current() { return last; },
    feed(r) {
      if (!r) return;
      last = { ...r, at: Date.now() };
      ev.emit({ type: 'scale.changed', payload: { grams: r.grams, stable: r.stable, overload: !!r.overload } });
      if (r.stable && r.grams != null && (lastStable == null || Math.abs(lastStable - r.grams) > epsilonG)) {
        lastStable = r.grams;
        ev.emit({ type: 'scale.stable', payload: { grams: r.grams } });
      }
      // Сняли товар (около нуля) — следующее устойчивое показание снова событие.
      if (r.grams != null && Math.abs(r.grams) <= epsilonG) lastStable = r.stable ? 0 : lastStable;
    },
  };
}

/** Весы на COM / USB CDC через epwa.serial. */
export function serialScale(epwa, port, { baudRate = 9600, poll = false, pollMs = 300 } = {}) {
  const ev = emitter();
  const tracker = readingTracker(ev);
  const path = port.path || port;
  let off = [];
  let timer = null;
  let connected = false;
  const decoder = new TextDecoder('latin1');
  const feed = streamParser({}, (bytes) => tracker.feed(parseScaleLine(decoder.decode(bytes))));
  return {
    id: `scale:${path}`, type: 'scale',
    get connected() { return connected; },
    get reading() { return tracker.current; },
    async connect() {
      await epwa.serial.open(port, { baudRate });
      connected = true;
      off.push(epwa.on('serial-data', ({ port: p, data }) => { if (p === path) feed(data); }));
      off.push(epwa.on('serial-close', ({ port: p }) => { if (p === path) { connected = false; ev.emit({ type: 'device.disconnected' }); } }));
      if (poll) timer = setInterval(() => epwa.serial.write(path, 'W\r\n').catch(() => {}), pollMs);
      ev.emit({ type: 'device.connected' });
    },
    async disconnect() { off.forEach((f) => f()); off = []; clearInterval(timer); connected = false; try { await epwa.serial.close(path); } catch { /* уже закрыт */ } },
    async getStatus() { return { status: connected ? 'ready' : 'disconnected', reading: tracker.current }; },
    async execute(cmd) {
      if (cmd.kind === 'tare') { await epwa.serial.write(path, 'T\r\n'); return { status: 'completed' }; }
      if (cmd.kind === 'zero') { await epwa.serial.write(path, 'Z\r\n'); return { status: 'completed' }; }
      throw Object.assign(new Error('scale.unsupported'), { definite: true });
    },
    subscribe: ev.subscribe,
  };
}

/** Эмулятор весов (ТЗ 3.6): положить массу, сделать её устойчивой, снять. */
export function emulatedScale() {
  const ev = emitter();
  const tracker = readingTracker(ev);
  let connected = true;
  let tare = 0;
  return {
    id: 'emulator:scale', type: 'scale', emulator: true,
    get connected() { return connected; },
    get reading() { return tracker.current; },
    async connect() { connected = true; ev.emit({ type: 'device.connected' }); },
    async disconnect() { connected = false; },
    async getStatus() { return { status: connected ? 'ready' : 'disconnected', reading: tracker.current }; },
    async execute(cmd) {
      if (cmd.kind === 'tare') { tare = (tracker.current?.grams ?? 0) + tare; tracker.feed({ grams: 0, stable: true, net: true }); return { status: 'completed' }; }
      throw Object.assign(new Error('scale.unsupported'), { definite: true });
    },
    /** Показание: grams, stable. */
    put(grams, stable = true) { if (connected) tracker.feed({ grams: grams - tare, stable, net: tare !== 0 }); },
    plug(on) { connected = on; ev.emit({ type: on ? 'device.connected' : 'device.disconnected' }); },
    subscribe: ev.subscribe,
  };
}
