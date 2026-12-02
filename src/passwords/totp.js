// Одноразовые коды TOTP (RFC 6238 поверх HOTP, RFC 4226) на WebCrypto HMAC.
// Секрет — base32 (как его показывают сайты под QR-кодом) или ссылка otpauth://
// (её содержит сам QR-код и экспорт других менеджеров паролей).

const ALGORITHMS = { SHA1: 'SHA-1', SHA256: 'SHA-256', SHA512: 'SHA-512' };
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '');
  if (!clean || /[^A-Z2-7]/.test(clean)) return null;
  const out = [];
  let bits = 0;
  let value = 0;
  for (const c of clean) {
    value = (value << 5) | B32.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

export function base32Encode(bytes) {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/**
 * Разобрать то, что человек вставил в поле «Код 2FA»: otpauth://totp/… или base32.
 * → { secret: Uint8Array, algorithm, digits, period, issuer, account } | null
 */
export function parseTotp(input) {
  const text = String(input || '').trim();
  if (!text) return null;
  const params = { algorithm: 'SHA1', digits: 6, period: 30, issuer: '', account: '' };
  let secretText = text;
  if (/^otpauth:/i.test(text)) {
    let url;
    try { url = new URL(text); } catch { return null; }
    // HOTP (счётчик) хранить можно, но показывать нечего: код зависит от счётчика сайта.
    if (url.host.toLowerCase() !== 'totp') return null;
    const q = url.searchParams;
    secretText = q.get('secret') || '';
    const alg = (q.get('algorithm') || 'SHA1').toUpperCase().replace('-', '');
    if (!ALGORITHMS[alg]) return null;
    params.algorithm = alg;
    if (q.has('digits')) params.digits = Number(q.get('digits'));
    if (q.has('period')) params.period = Number(q.get('period'));
    const label = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    const [issuerPart, account] = label.includes(':') ? label.split(/:(.*)/s) : ['', label];
    params.issuer = q.get('issuer') || issuerPart.trim();
    params.account = (account || '').trim();
  }
  if (![6, 7, 8].includes(params.digits) || !(params.period >= 5 && params.period <= 300)) return null;
  const secret = base32Decode(secretText);
  if (!secret || secret.length < 8) return null;
  return { secret, ...params };
}

const keyCache = new Map();

async function hmacKey(secret, algorithm) {
  const id = `${algorithm}:${base32Encode(secret)}`;
  let key = keyCache.get(id);
  if (!key) {
    key = await globalThis.crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: ALGORITHMS[algorithm] }, false, ['sign']);
    // Кэш живёт, пока хранилище открыто: app.js чистит его при блокировке.
    keyCache.set(id, key);
  }
  return key;
}
export function forgetTotpKeys() { keyCache.clear(); }

/** HOTP (RFC 4226): 8-байтный счётчик big-endian, динамическое усечение. */
export async function hotp(secret, counter, { algorithm = 'SHA1', digits = 6 } = {}) {
  const msg = new Uint8Array(8);
  let c = BigInt(counter);
  for (let i = 7; i >= 0; i--) { msg[i] = Number(c & 0xffn); c >>= 8n; }
  const mac = new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', await hmacKey(secret, algorithm), msg));
  const offset = mac[mac.length - 1] & 0x0f;
  const bin = ((mac[offset] & 0x7f) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

/** Код на момент времени (мс) и сколько секунд он ещё действует. */
export async function totp(params, now = Date.now()) {
  const seconds = Math.floor(now / 1000);
  const counter = Math.floor(seconds / params.period);
  const code = await hotp(params.secret, counter, params);
  return { code, remaining: params.period - (seconds % params.period), period: params.period };
}

/** Показ кода: 123 456, 1234 5678. */
export const groupCode = (code) => (code.length === 8 ? `${code.slice(0, 4)} ${code.slice(4)}` : `${code.slice(0, 3)} ${code.slice(3)}`);
