// Шифрование хранилища — без DOM и без Pier, только WebCrypto (тесты гоняют его в
// Node: test/passwords.test.mjs).
//
// Схема. Всё хранилище — один JSON-документ, зашифрованный AES-256-GCM случайным
// 256-битным ключом хранилища (VK). Сам VK нигде не лежит открыто: он «завёрнут»
// несколькими способами (слоты), и любой слот его отпирает:
//
//   password — мастер-пароль → PBKDF2-SHA-256 (≥ 600 000 итераций, своя соль) → KEK,
//              VK зашифрован KEK (AES-GCM). Есть всегда: это и восстановление.
//   device   — ключ устройства Pier (epwa.keys, ECDH P-256 в Secure Enclave / TPM,
//              каждое использование — Touch ID / Windows Hello). Завёртка — ECIES:
//              одноразовая пара ECDH здесь, общий секрет с открытым ключом
//              устройства → HKDF-SHA-256 → KEK. Закрытая половина одноразовой пары
//              выбрасывается сразу, поэтому повторить секрет может только устройство
//              (keys.deriveBits с открытой половиной из слота).
//   secret   — VK в epwa.secrets (protected: 'securityKey' — зашифрован под
//              аппаратный ключ FIDO2, или protected: true — выдаётся после
//              Touch ID / Windows Hello). Здесь от слота только пометка, где искать.
//
// Ошибка расшифровки AES-GCM неотличима для неверного пароля и подделки файла —
// и это правильно: тег проверки не даёт подменить ни шифротекст, ни IV. В AAD —
// назначение блока (`passwords/slot/password/v1`…), так что завёрнутый VK нельзя
// выдать за содержимое хранилища и наоборот.

const subtle = globalThis.crypto.subtle;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const FORMAT = 'passwords-vault';
export const VERSION = 1;
/** OWASP (2023) для PBKDF2-HMAC-SHA-256 — 600 000. Число хранится в слоте: поднять потом можно. */
export const PBKDF2_ITERATIONS = 600_000;
const VAULT_AAD = 'passwords/vault/v1';
const slotAAD = (type) => `passwords/slot/${type}/v1`;

export class VaultError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;   // 'wrong-password' | 'locked-out' | 'corrupt' | 'format'
  }
}

// ---------- base64 ----------
export function toB64(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
}
export function fromB64(text) {
  const s = atob(String(text).replace(/\s+/g, ''));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export const randomBytes = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));

/** Затереть байты на месте. Строки в JS так не сотрёшь — поэтому VK держим байтами. */
export function wipe(bytes) {
  if (bytes instanceof Uint8Array) bytes.fill(0);
}

// ---------- AES-GCM ----------
const importAes = (raw) => subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);

async function seal(key, plain, aad) {
  const iv = randomBytes(12);
  const data = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(aad) }, key, plain);
  return { iv: toB64(iv), data: toB64(data) };
}

async function unseal(key, box, aad, code = 'corrupt') {
  try {
    const plain = await subtle.decrypt({ name: 'AES-GCM', iv: fromB64(box.iv), additionalData: encoder.encode(aad) }, key, fromB64(box.data));
    return new Uint8Array(plain);
  } catch {
    throw new VaultError(code);
  }
}

// ---------- Ключ хранилища ----------
export function newVaultKey() {
  return randomBytes(32);
}

/** Ключ шифрования содержимого: неизвлекаемый CryptoKey из байтов VK. */
export const contentKey = (vk) => importAes(vk);

export async function encryptContent(vk, content) {
  const key = vk instanceof Uint8Array ? await importAes(vk) : vk;
  return seal(key, encoder.encode(JSON.stringify(content)), VAULT_AAD);
}

export async function decryptContent(vk, box) {
  const key = vk instanceof Uint8Array ? await importAes(vk) : vk;
  const plain = await unseal(key, box, VAULT_AAD);
  try {
    return JSON.parse(decoder.decode(plain));
  } catch {
    throw new VaultError('corrupt');
  } finally {
    wipe(plain);
  }
}

// ---------- Слот «мастер-пароль» ----------
export async function passwordKek(password, salt, iterations) {
  // NFC: «й» из разных раскладок/систем — одна и та же последовательность байтов.
  const base = await subtle.importKey('raw', encoder.encode(String(password).normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

export async function makePasswordSlot(vk, password, { iterations = PBKDF2_ITERATIONS } = {}) {
  const salt = randomBytes(16);
  const kek = await passwordKek(password, salt, iterations);
  return { type: 'password', kdf: 'pbkdf2-sha256', iterations, salt: toB64(salt), ...(await seal(kek, vk, slotAAD('password'))) };
}

export async function openPasswordSlot(slot, password) {
  if (slot?.type !== 'password' || slot.kdf !== 'pbkdf2-sha256') throw new VaultError('format');
  // Не меньше разумного: подменённый файл с 1 итерацией ускорил бы перебор пароля,
  // который человек введёт сюда, — но и прочитать он ничего бы не дал; отказываем.
  if (!(slot.iterations >= 100_000 && slot.iterations <= 10_000_000)) throw new VaultError('format');
  const kek = await passwordKek(password, fromB64(slot.salt), slot.iterations);
  return unseal(kek, slot, slotAAD('password'), 'wrong-password');
}

// ---------- Слот «ключ устройства» (ECIES к epwa.keys) ----------
const HKDF_INFO = encoder.encode('passwords device unlock v1');

async function hkdfKek(secret, salt) {
  const base = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: HKDF_INFO }, base,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/**
 * Завернуть VK под открытый ключ устройства (SPKI, base64). Касаться ключа
 * устройства не нужно: общий секрет здесь считает одноразовая пара.
 */
export async function makeDeviceSlot(vk, devicePublicKey, { key, hardware } = {}) {
  const peer = await subtle.importKey('spki', fromB64(devicePublicKey), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const eph = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const secret = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: peer }, eph.privateKey, 256));
  const salt = randomBytes(16);
  const kek = await hkdfKek(secret, salt);
  wipe(secret);
  const epk = toB64(await subtle.exportKey('spki', eph.publicKey));
  return { type: 'device', key, hardware: !!hardware, epk, salt: toB64(salt), ...(await seal(kek, vk, slotAAD('device'))) };
}

/** secret — то, что вернул keys.deriveBits(key, slot.epk): 32 байта ECDH, base64. */
export async function openDeviceSlot(slot, secretB64) {
  if (slot?.type !== 'device') throw new VaultError('format');
  const secret = fromB64(secretB64);
  const kek = await hkdfKek(secret, fromB64(slot.salt));
  wipe(secret);
  return unseal(kek, slot, slotAAD('device'));
}

// ---------- Файл хранилища ----------
export function vaultFile({ slots, box, created, updated }) {
  return { format: FORMAT, version: VERSION, created, updated, slots, vault: box };
}

export function parseVaultFile(text) {
  let file;
  try { file = typeof text === 'string' ? JSON.parse(text) : text; } catch { throw new VaultError('format'); }
  if (!file || file.format !== FORMAT || file.version !== VERSION || !Array.isArray(file.slots) || !file.vault?.iv || !file.vault?.data) {
    throw new VaultError('format');
  }
  if (!file.slots.some((s) => s.type === 'password')) throw new VaultError('format');
  return file;
}

/** Новое хранилище: VK, слот пароля и пустое содержимое. */
export async function createVault(password, content, opts) {
  const vk = newVaultKey();
  const now = new Date().toISOString();
  const slot = await makePasswordSlot(vk, password, opts);
  const box = await encryptContent(vk, content);
  return { vk, file: vaultFile({ slots: [slot], box, created: now, updated: now }) };
}

/** Резервная копия: тот же формат, но только слот пароля — остальные привязаны к этому компьютеру. */
export function backupOf(file) {
  return { ...file, slots: file.slots.filter((s) => s.type === 'password'), backup: true };
}
