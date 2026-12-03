// Разбор кодов GS1 (GS1 DataMatrix, GS1-128) и кодов маркировки Честного знака.
//
// КИЗ хранится байт в байт, включая разделители GS (0x1D) и криптохвост
// (ТЗ 4.1). Здесь — только чтение структуры: GTIN (01), серийный номер (21),
// ключ проверки (91), код проверки (92) или короткий криптохвост (93).
// Оператору код показывается без криптохвоста.
//
// Переменные AI заканчиваются GS или концом кода. Если GS потерян (эмуляция
// клавиатуры), границу серийного номера не восстановить без догадок, поэтому
// такой код отклоняется, а не «чинится».

export const GS = '\x1d';

// Длина данных AI фиксированной длины (без самого AI). Остальные — переменные.
const FIXED = {
  '00': 18, '01': 14, '02': 14, '03': 14, '04': 16,
  '11': 6, '12': 6, '13': 6, '14': 6, '15': 6, '16': 6, '17': 6, '18': 6, '19': 6,
  '20': 2,
};
// AI из 4 цифр с фиксированной длиной данных: 31nn–36nn — 6, 41n — 13.
function aiAt(text, i) {
  const two = text.slice(i, i + 2);
  if (FIXED[two] != null) return { ai: two, length: FIXED[two] };
  if (/^3[1-6]$/.test(two)) return { ai: text.slice(i, i + 4), length: 6 };
  if (two === '41') return { ai: text.slice(i, i + 3), length: 13 };
  // Переменные AI: 2 цифры (10, 21, 22, 30, 37, 90–99), 3 (240, 241, 250, 251, 400…),
  // 4 (7003, 8005…).
  if (/^(10|21|22|30|37|9\d)$/.test(two)) return { ai: two, length: null };
  if (/^(24|25|40|42)$/.test(two)) return { ai: text.slice(i, i + 3), length: null };
  if (/^(70|80|71|72)$/.test(two)) return { ai: text.slice(i, i + 4), length: null };
  return null;
}

/** Байты (Uint8Array) или строка → строка в Latin-1 без потерь байтов. */
export function asText(input) {
  if (typeof input === 'string') return input;
  let s = '';
  for (const b of input) s += String.fromCharCode(b);
  return s;
}

/** Обратно: строка в Latin-1 → байты. */
export function asBytes(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

/**
 * Префикс AIM (]d2 — GS1 DataMatrix, ]C1 — GS1-128, ]Q3 — GS1 QR, ]E0 — EAN-13…),
 * если сканер настроен его передавать.
 */
export function splitAim(text) {
  const m = /^\]([A-Za-z])(\d)/.exec(text);
  if (!m) return { aim: null, body: text };
  return { aim: `]${m[1]}${m[2]}`, body: text.slice(3) };
}

export function symbologyFromAim(aim) {
  if (!aim) return null;
  const map = { ']d2': 'gs1-datamatrix', ']d1': 'datamatrix', ']C1': 'gs1-128', ']C0': 'code128', ']E0': 'ean13', ']Q3': 'gs1-qr', ']Q1': 'qr' };
  return map[aim] || null;
}

/** Разбор строки GS1: { ok, ais, error? }. */
export function parseGs1(input) {
  let { aim, body } = splitAim(asText(input));
  if (body.startsWith(GS)) body = body.slice(1); // FNC1 в начале как GS
  const ais = {};
  let i = 0;
  while (i < body.length) {
    if (body[i] === GS) { i++; continue; }
    const head = aiAt(body, i);
    if (!head) return { ok: false, aim, ais, error: 'gs1.unknownAi', at: i };
    i += head.ai.length;
    let value;
    if (head.length != null) {
      value = body.slice(i, i + head.length);
      if (value.length !== head.length) return { ok: false, aim, ais, error: 'gs1.truncated', at: i };
      i += head.length;
    } else {
      const end = body.indexOf(GS, i);
      value = body.slice(i, end < 0 ? body.length : end);
      i = end < 0 ? body.length : end + 1;
    }
    if (ais[head.ai] != null) return { ok: false, aim, ais, error: 'gs1.duplicateAi', at: i };
    ais[head.ai] = value;
  }
  return { ok: true, aim, ais };
}

/** Контрольная цифра GTIN/EAN (последняя цифра). */
export function gtinCheckDigitOk(code) {
  if (!/^\d{8}$|^\d{12,14}$/.test(code)) return false;
  const digits = code.split('').map(Number);
  const check = digits.pop();
  let sum = 0;
  digits.reverse().forEach((d, idx) => { sum += d * (idx % 2 === 0 ? 3 : 1); });
  return (10 - (sum % 10)) % 10 === check;
}

/** EAN-13/UPC-A → GTIN-14 (дополнение нулями слева). */
export function toGtin14(code) {
  const digits = String(code).replace(/\D/g, '');
  return digits.padStart(14, '0');
}

/**
 * Код маркировки Честного знака: { ok, gtin, serial, cis, display, hasCrypto, error? }.
 * cis — код идентификации (01 + 21) без криптохвоста; display — то же для экрана.
 */
export function parseMarkingCode(input) {
  const text = asText(input);
  const { body } = splitAim(text);
  const looksLike = /^\x1d?01\d{14}21/.test(body);
  if (!looksLike) return { ok: false, error: 'kiz.notMarking' };
  const parsed = parseGs1(text);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const { ais } = parsed;
  if (!ais['01'] || !ais['21']) return { ok: false, error: 'kiz.notMarking' };
  if (!gtinCheckDigitOk(ais['01'])) return { ok: false, error: 'kiz.badGtin' };
  const hasCrypto = ais['93'] != null || (ais['91'] != null && ais['92'] != null);
  // Без GS после серийного номера 21 «съедает» криптохвост: серийный номер
  // в коде Честного знака не длиннее 20 символов.
  if (ais['21'].length > 20) return { ok: false, error: 'kiz.noSeparator' };
  if (!hasCrypto) return { ok: false, error: 'kiz.noCrypto' };
  const cis = `01${ais['01']}21${ais['21']}`;
  return { ok: true, gtin: ais['01'], serial: ais['21'], cis, display: cis, hasCrypto, ais };
}

/** Короткий вид для экрана: GTIN и серийный номер, разделённые пробелом. */
export function displayMarking(cis) {
  const m = /^01(\d{14})21(.+)$/.exec(cis || '');
  return m ? `${m[1]} ${m[2]}` : cis || '';
}

/** Похоже ли на КИЗ — для отказа при эмуляции клавиатуры (GS там теряется). */
export function looksLikeMarking(text) {
  const { body } = splitAim(asText(text));
  return /^\x1d?01\d{14}21\S{6,}/.test(body);
}
