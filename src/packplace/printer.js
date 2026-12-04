// Этикетки и принтеры (ТЗ 4.2).
//
// - Если принтер понимает ZPL и маркетплейс отдал ZPL, он уходит как есть.
// - Иначе картинка растеризуется под DPI принтера: пороговая бинаризация без
//   дизеринга (дизеринг размывает края штрихов, и сканер читает хуже), каждая
//   точка этикетки — точка принтера.
// - Свои надписи (служебный лист, тестовая этикетка) — тоже картинкой: встроенные
//   шрифты принтеров не знают кириллицы и казахских/узбекских букв (ТЗ 8.5), а
//   штрихкоды — командой принтера, чтобы ширина модуля была целой в точках.
// - Отправка в очередь и выход этикетки — разные события: адаптер отвечает
//   «принято», а физический выход подтверждает скан этикетки (ТЗ 3.4).

import { toBase64 } from './events.js';

export const DEFAULT_PRINTER = {
  protocol: 'tspl',   // tspl | zpl | escpos
  dpi: 203,
  widthMm: 58,
  heightMm: 40,
  gapMm: 2,
  speed: 4,
  density: 8,
  direction: 1,
  offsetXmm: 0,
  offsetYmm: 0,
};

export const mmToDots = (mm, dpi) => Math.round((mm * dpi) / 25.4);

/**
 * RGBA (ImageData-подобный объект) → монохромный битмап, бит 1 = чёрная точка.
 * Порог по яркости; прозрачное — белое.
 */
export function toMono(image, threshold = 128) {
  const { width, height, data } = image;
  const rowBytes = Math.ceil(width / 8);
  const bits = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const a = data[i + 3] / 255;
      const lum = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) * a + 255 * (1 - a);
      if (lum < threshold) bits[y * rowBytes + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return { width, height, rowBytes, bits };
}

/** Масштаб битмапа ближайшим соседом в целое число раз (модуль остаётся целым). */
export function scaleMono(mono, factor) {
  if (factor === 1) return mono;
  const width = mono.width * factor;
  const height = mono.height * factor;
  const rowBytes = Math.ceil(width / 8);
  const bits = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const sy = Math.floor(y / factor);
    for (let x = 0; x < width; x++) {
      const sx = Math.floor(x / factor);
      if (mono.bits[sy * mono.rowBytes + (sx >> 3)] & (0x80 >> (sx & 7))) bits[y * rowBytes + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return { width, height, rowBytes, bits };
}

const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join('');
const quote = (s) => String(s).replace(/["\\]/g, '');

const concat = (parts) => {
  const chunks = parts.map((p) => (typeof p === 'string' ? new TextEncoder().encode(p) : p));
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
};

/**
 * Этикетка → байты для принтера.
 * label: { elements: [ { type: 'image', x, y, mono } | { type: 'barcode', x, y, height, module, text }
 *                      | { type: 'datamatrix', x, y, module, text, gs1 } ] },
 * DataMatrix (КИЗ на продукции) печатает сам принтер: GS1-режим с FNC1 в начале,
 * разделители GS внутри — экранированием языка принтера. Как именно принтер
 * понимает FNC1 и GS, проверяется на этапе 1 на двух моделях (ТЗ 9.3).
 * координаты — в точках принтера.
 */
export function compileLabel(label, config = DEFAULT_PRINTER, copies = 1) {
  const c = { ...DEFAULT_PRINTER, ...config };
  const ox = mmToDots(c.offsetXmm, c.dpi);
  const oy = mmToDots(c.offsetYmm, c.dpi);
  if (c.protocol === 'zpl') {
    const parts = ['^XA', `^PW${mmToDots(c.widthMm, c.dpi)}`, `^LL${mmToDots(c.heightMm, c.dpi)}`, `^LH${ox},${oy}`, `^PR${c.speed}`, `~SD${String(Math.min(30, c.density * 2)).padStart(2, '0')}`, '^CI28'];
    for (const el of label.elements) {
      if (el.type === 'image') {
        const total = el.mono.bits.length;
        // ^GFA: бит 1 — чёрная точка, как в нашем битмапе.
        parts.push(`^FO${el.x},${el.y}^GFA,${total},${total},${el.mono.rowBytes},${hex(el.mono.bits)}^FS`);
      } else if (el.type === 'barcode') {
        parts.push(`^FO${el.x},${el.y}^BY${el.module || 2}^BCN,${el.height},N,N,N^FD${el.text}^FS`);
      } else if (el.type === 'datamatrix') {
        // ^BX качество 200 (ECC200); escape «_»: _1 — FNC1, GS (0x1D) — _1D через ^FH.
        const data = (el.gs1 ? '_1' : '') + [...el.text].map((ch) => (ch === '\x1d' ? '_1D' : ch === '_' ? '_5F' : ch)).join('');
        parts.push(`^FO${el.x},${el.y}^BXN,${el.module || 6},200,,,,_^FH_^FD${data}^FS`);
      }
    }
    parts.push(`^PQ${copies}`, '^XZ', '');
    return new TextEncoder().encode(parts.join('\n'));
  }
  if (c.protocol === 'escpos') {
    // Чековый принтер: только картинки, растровой командой GS v 0.
    const parts = [new Uint8Array([0x1b, 0x40])];
    for (const el of label.elements) {
      if (el.type !== 'image') continue;
      const { rowBytes, height, bits } = el.mono;
      parts.push(new Uint8Array([0x1d, 0x76, 0x30, 0x00, rowBytes & 0xff, rowBytes >> 8, height & 0xff, height >> 8]), bits);
    }
    parts.push(new Uint8Array([0x0a, 0x0a, 0x0a, 0x1d, 0x56, 0x42, 0x00]));
    return concat(parts);
  }
  // TSPL/TSPL2
  const head = [
    `SIZE ${c.widthMm} mm,${c.heightMm} mm`, `GAP ${c.gapMm} mm,0 mm`, `SPEED ${c.speed}`, `DENSITY ${c.density}`,
    `DIRECTION ${c.direction},0`, `REFERENCE ${ox},${oy}`, 'SET TEAR ON', 'CLS', '',
  ].join('\r\n');
  const parts = [head];
  for (const el of label.elements) {
    if (el.type === 'image') {
      // TSPL BITMAP: бит 0 — печатаемая точка, поэтому инверсия.
      const inv = el.mono.bits.map((b) => ~b & 0xff);
      parts.push(`BITMAP ${el.x},${el.y},${el.mono.rowBytes},${el.mono.height},0,`, inv, '\r\n');
    } else if (el.type === 'barcode') {
      const m = el.module || 2;
      parts.push(`BARCODE ${el.x},${el.y},"128",${el.height},0,0,${m},${m},"${quote(el.text)}"\r\n`);
    } else if (el.type === 'datamatrix') {
      // TSPL DMATRIX: ~1 в начале — FNC1 (GS1), GS внутри — ~029 (escape «~» включён префиксом x-параметра c126).
      const m = el.module || 6;
      const side = m * 26;
      const data = (el.gs1 ? '~1' : '') + [...el.text].map((ch) => (ch === '\x1d' ? '~029' : ch === '~' ? '~126' : ch)).join('');
      parts.push(`DMATRIX ${el.x},${el.y},${side},${side},c126,x${m},"${quote(data)}"\r\n`);
    }
  }
  parts.push(`PRINT 1,${copies}\r\n`);
  return concat(parts);
}

/** Тестовая этикетка калибровки (ТЗ 5.3): рамка по краям, штрихкод с кодом проверки. */
export function calibrationLabel(config, code, textImage) {
  const c = { ...DEFAULT_PRINTER, ...config };
  const w = mmToDots(c.widthMm, c.dpi);
  const h = mmToDots(c.heightMm, c.dpi);
  const frame = { width: w, height: h, rowBytes: Math.ceil(w / 8), bits: new Uint8Array(Math.ceil(w / 8) * h) };
  const dot = (x, y) => { frame.bits[y * frame.rowBytes + (x >> 3)] |= 0x80 >> (x & 7); };
  const inset = mmToDots(1, c.dpi);
  for (let x = inset; x < w - inset; x++) for (const y of [inset, inset + 1, h - inset - 1, h - inset - 2]) dot(x, y);
  for (let y = inset; y < h - inset; y++) for (const x of [inset, inset + 1, w - inset - 1, w - inset - 2]) dot(x, y);
  const elements = [{ type: 'image', x: 0, y: 0, mono: frame }];
  if (textImage) elements.push({ type: 'image', x: mmToDots(3, c.dpi), y: mmToDots(3, c.dpi), mono: textImage });
  elements.push({ type: 'barcode', x: mmToDots(4, c.dpi), y: Math.round(h * 0.45), height: Math.round(h * 0.35), module: c.dpi >= 300 ? 3 : 2, text: code });
  return { elements };
}

// ---------- Адаптеры (DeviceAdapter, ТЗ 4) ----------

function emitter() {
  const handlers = new Set();
  return {
    subscribe(fn) { handlers.add(fn); return () => handlers.delete(fn); },
    emit(e) { for (const fn of handlers) { try { fn(e); } catch { /* обработчик не ломает адаптер */ } } },
  };
}

class DefiniteError extends Error {
  constructor(code) { super(code); this.code = code; this.definite = true; }
}

/** Системная очередь печати через Pier (epwa.printer.raw): USB-принтер с драйвером «Generic/Raw». */
export function systemQueuePrinter(epwa, queueId, config) {
  const ev = emitter();
  let status = 'unknown';
  return {
    id: `queue:${queueId}`, type: 'printer', config,
    async connect() {
      const list = await epwa.printer.list();
      const p = list.find((x) => x.id === queueId);
      status = p ? (p.state === 'stopped' ? 'error' : 'ready') : 'disconnected';
      ev.emit({ type: p ? 'device.connected' : 'device.disconnected' });
    },
    async disconnect() { status = 'disconnected'; },
    async getStatus() {
      try {
        const list = await epwa.printer.list();
        const p = list.find((x) => x.id === queueId);
        status = p ? (p.state === 'stopped' ? 'error' : 'ready') : 'disconnected';
      } catch { status = 'unknown'; }
      return { status };
    },
    async execute(cmd) {
      if (cmd.kind !== 'print') throw new DefiniteError('printer.unsupported');
      try {
        const { job } = await epwa.printer.raw(queueId, cmd.bytes, { jobName: cmd.jobName || 'Packplace' });
        return { status: 'completed', result: { job } };
      } catch (error) {
        // Очередь не нашлась или спулер не принял — задание точно не ушло.
        if (error?.code === 'E_UNAVAILABLE' || error?.code === 'E_BAD_PARAMS' || error?.code === 'E_DENIED') throw new DefiniteError(error.code);
        throw error;
      }
    },
    subscribe: ev.subscribe,
  };
}

/** Сетевой принтер: сырой TCP 9100 (JetDirect) через epwa.net. */
export function networkPrinter(epwa, host, port = 9100, config) {
  const ev = emitter();
  return {
    id: `tcp:${host}:${port}`, type: 'printer', config,
    async connect() { ev.emit({ type: 'device.connected' }); },
    async disconnect() {},
    async getStatus() { return { status: 'unknown' }; },
    async execute(cmd) {
      let socket;
      try {
        socket = await epwa.net.connect(host, port, { timeout: 5 });
      } catch {
        throw new DefiniteError('printer.unreachable'); // соединения не было — ничего не ушло
      }
      try {
        await epwa.net.send(socket, cmd.bytes);
        return { status: 'completed', result: {} };
      } finally {
        try { await epwa.net.close(socket); } catch { /* уже закрыт */ }
      }
    },
    subscribe: ev.subscribe,
  };
}

/**
 * Эмулятор принтера (ТЗ 3.6): тот же интерфейс, управляется сценарием.
 * mode: 'ok' | 'offline' (отказ до отправки) | 'hang' (ответа нет — для теста
 * прерывания) | 'lost' (принято, но этикетка не вышла).
 */
export function emulatedPrinter(config = DEFAULT_PRINTER) {
  const ev = emitter();
  const jobs = [];
  let mode = 'ok';
  let connected = true;
  const hung = [];
  return {
    id: 'emulator:printer', type: 'printer', config, emulator: true, jobs,
    get mode() { return mode; },
    setMode(m) { mode = m; },
    plug(on) { connected = on; ev.emit({ type: on ? 'device.connected' : 'device.disconnected' }); },
    get connected() { return connected; },
    async connect() { connected = true; },
    async disconnect() { connected = false; },
    async getStatus() { return { status: connected && mode !== 'offline' ? 'ready' : 'disconnected' }; },
    async execute(cmd) {
      if (!connected || mode === 'offline') throw new DefiniteError('printer.disconnected');
      if (mode === 'hang') return new Promise((resolve) => hung.push(resolve));
      const job = { at: Date.now(), bytes: cmd.bytes, preview: cmd.preview || null, jobName: cmd.jobName, out: mode !== 'lost' };
      jobs.push(job);
      ev.emit({ type: 'printer.job', job });
      return { status: 'completed', result: { job: String(jobs.length) } };
    },
    /** Тесты: дать ответ зависшим заданиям. */
    release() { while (hung.length) hung.shift()({ status: 'completed', result: {} }); },
    subscribe: ev.subscribe,
  };
}

export { DefiniteError, toBase64 };
