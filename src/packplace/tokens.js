// Служебные штрихкоды (ТЗ 5.2). Команда — не открытый текст, а токен с
// идентификатором организации и HMAC ключом организации: «REPRINT», набранный
// кем угодно в генераторе штрихкодов, ничего не печатает, как и лист другой
// организации. Команды, снимающие блокировку, общего штрихкода не имеют вовсе:
// для них нужна персональная карта старшего смены.
//
// Формат (Code 128, только A–Z, 0–9 и «-», чтобы печатался на любом принтере):
//   PP1-<org>-<CMD>-<mac>          команда
//   PPC-<org>-<user>-<ver>-<mac>   персональная карта (ver — номер выпуска карты:
//                                  потерянную отзывают, увеличивая номер)
// mac — первые 10 байт HMAC-SHA-256 в base32 (16 символов, 80 бит).

const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export const COMMANDS = {
  REPRINT: { code: 'RPR' },
  SUSPEND: { code: 'SUS' },
  RESUME: { code: 'RSM' },
  SUPERVISOR: { code: 'SPV' },
  END_SHIFT: { code: 'END' },
  ABORT: { code: 'ABT', supervisor: true },
  RESOLVE: { code: 'RSV', supervisor: true },
  NEXT_WORKFLOW: { code: 'NWF' },
  LOGOUT: { code: 'OUT' },
  // Возвраты (ТЗ 6.7): состояние товара служебными штрихкодами.
  GOOD: { code: 'GOD' },
  DEFECT: { code: 'DEF' },
  WRONG_ITEM: { code: 'WRG' },
};
const BY_CODE = Object.fromEntries(Object.entries(COMMANDS).map(([name, c]) => [c.code, name]));

/**
 * Команды модулей (производство, возвраты…) регистрирует сам модуль: ядро и
 * этот файл о них не знают. Код — три латинские буквы, уникальный.
 */
export function registerCommands(extra) {
  for (const [name, c] of Object.entries(extra)) {
    if (BY_CODE[c.code] && BY_CODE[c.code] !== name) throw new Error(`command code ${c.code} is taken by ${BY_CODE[c.code]}`);
    COMMANDS[name] = c;
    BY_CODE[c.code] = name;
  }
}

export function base32(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function randomId(length = 6) {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((b) => B32[b & 31]).join('');
}

/** Новый ключ организации: 32 случайных байта в hex. */
export function newOrgKey() {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmac(keyHex, text) {
  const raw = new Uint8Array(keyHex.match(/../g).map((h) => parseInt(h, 16)));
  const key = await globalThis.crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)));
  return base32(sig.subarray(0, 10));
}

const safe = (s) => String(s).toUpperCase().replace(/[^A-Z0-9]/g, '');

export async function commandToken(org, keyHex, command) {
  const c = COMMANDS[command];
  if (!c) throw new Error(`unknown command ${command}`);
  if (c.supervisor) throw new Error(`${command} is only available from a personal supervisor card`);
  const body = `PP1-${safe(org.id)}-${c.code}`;
  return `${body}-${await hmac(keyHex, body)}`;
}

export async function cardToken(org, keyHex, user) {
  const body = `PPC-${safe(org.id)}-${safe(user.id)}-${Number(user.cardVersion || 1)}`;
  return `${body}-${await hmac(keyHex, body)}`;
}

/** Сравнение без раннего выхода: время не выдаёт, сколько символов совпало. */
function equal(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Что за служебный код отсканирован:
 *   null — не служебный (товар, КИЗ, этикетка);
 *   { kind: 'command', command } / { kind: 'card', userId, version };
 *   { kind: 'rejected', reason } — подделка, чужая организация, открытый текст.
 */
export async function readServiceCode(text, org, keyHex) {
  const code = String(text || '').trim().toUpperCase();
  if (COMMANDS[code]) return { kind: 'rejected', reason: 'token.plainText', params: { command: code } };
  let m = /^PP1-([A-Z0-9]+)-([A-Z]{3})-([0-9A-Z]{16})$/.exec(code);
  if (m) {
    const [, orgId, cmd, mac] = m;
    if (orgId !== safe(org.id)) return { kind: 'rejected', reason: 'token.foreignOrg' };
    const command = BY_CODE[cmd];
    if (!command || COMMANDS[command].supervisor) return { kind: 'rejected', reason: 'token.invalid' };
    if (!equal(mac, await hmac(keyHex, `PP1-${orgId}-${cmd}`))) return { kind: 'rejected', reason: 'token.invalid' };
    return { kind: 'command', command };
  }
  m = /^PPC-([A-Z0-9]+)-([A-Z0-9]+)-(\d+)-([0-9A-Z]{16})$/.exec(code);
  if (m) {
    const [, orgId, userId, version, mac] = m;
    if (orgId !== safe(org.id)) return { kind: 'rejected', reason: 'token.foreignOrg' };
    if (!equal(mac, await hmac(keyHex, `PPC-${orgId}-${userId}-${version}`))) return { kind: 'rejected', reason: 'token.invalid' };
    return { kind: 'card', userId, version: Number(version) };
  }
  if (/^PP[1C]-/.test(code)) return { kind: 'rejected', reason: 'token.invalid' };
  return null;
}

/** PIN оператора — PBKDF2, в профиле только соль и хеш. */
export async function hashPin(pin, saltHex) {
  const salt = saltHex ? new Uint8Array(saltHex.match(/../g).map((h) => parseInt(h, 16))) : globalThis.crypto.getRandomValues(new Uint8Array(16));
  const key = await globalThis.crypto.subtle.importKey('raw', new TextEncoder().encode(String(pin)), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await globalThis.crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, key, 256));
  const hex = (u) => [...u].map((b) => b.toString(16).padStart(2, '0')).join('');
  return { salt: hex(salt), hash: hex(bits) };
}

export async function checkPin(pin, record) {
  if (!record?.salt || !record?.hash) return false;
  const { hash } = await hashPin(pin, record.salt);
  return equal(hash, record.hash);
}
