// Конверт события (ТЗ 3.2): id (ULID), type, source (логическое устройство),
// workstation, occurredAt (время ОС и монотонный счётчик), payload, raw.

const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

let lastTime = -1;
let lastRandom = null;

function randomBytes(n) {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/**
 * ULID с монотонностью внутри одной миллисекунды: события одного места
 * сортируются по id в порядке появления.
 */
export function ulid(now = Date.now()) {
  let random;
  if (now === lastTime && lastRandom) {
    random = lastRandom.slice();
    for (let i = random.length - 1; i >= 0; i--) {
      if (random[i] === 255) { random[i] = 0; continue; }
      random[i]++;
      break;
    }
  } else {
    random = randomBytes(10);
  }
  lastTime = now;
  lastRandom = random;
  let time = '';
  let t = now;
  for (let i = 0; i < 10; i++) { time = B32[t % 32] + time; t = Math.floor(t / 32); }
  let bits = 0n;
  for (const b of random) bits = (bits << 8n) | BigInt(b);
  let rand = '';
  for (let i = 0; i < 16; i++) { rand = B32[Number(bits & 31n)] + rand; bits >>= 5n; }
  return time + rand;
}

let monotonic = 0;

/** Монотонный счётчик событий процесса (не время: часы ОС могут шагнуть назад). */
export function nextMono() {
  return ++monotonic;
}

export function makeEvent(type, { source = 'system', workstation = '', payload = {}, raw = null, id = ulid(), now = Date.now() } = {}) {
  return {
    id,
    type,
    source,
    workstation,
    occurredAt: { wall: new Date(now).toISOString(), mono: nextMono() },
    payload,
    raw,
  };
}

/** Байты → base64 и обратно — без Buffer, чтобы работало и в Node, и в WebView. */
export function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export function fromBase64(text) {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export const EVENT_TYPES = [
  'barcode.scanned', 'scale.stable', 'scale.changed', 'printer.completed', 'printer.failed',
  'device.connected', 'device.disconnected', 'effect.completed', 'effect.failed', 'effect.unknown',
  'operator.command', 'timer.elapsed', 'workflow.resumed',
];
// События модулей (отмена заказа и т. п.) модуль добавляет в реестр сам — ядро о них не знает.
