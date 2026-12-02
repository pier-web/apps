// Показ чисел: округление до заданного числа значащих цифр, разряды, десятичная
// точка или запятая, экспоненциальная запись. Точные целые показываем целиком
// (30! — все 33 цифры), а «≈» — только когда показанное не равно значению.

import { Num, pow10, digitsOf, bigGcd } from './num.js';

export const DEFAULT_FORMAT = {
  precision: 12,        // значащих цифр
  notation: 'auto',     // auto | sci | eng
  group: true,          // разряды
  decimal: '.',         // . или ,
  maxExactDigits: 120,  // точное целое длиннее — экспоненциально
};

const NNBSP = ' ';
export const groupSeparator = (opts) => (opts.decimal === ',' ? NNBSP : ',');

function groupInt(text, sep) {
  if (text.length <= 4 && sep === NNBSP) return text; // 1000 по-русски без пробела, как принято
  return text.replace(/\B(?=(\d{3})+(?!\d))/g, sep);
}

/**
 * Число → части для показа: { sign, int, frac, exp, approx }. exp — порядок
 * (null — обычная запись); approx — показанное не равно точному значению.
 */
export function formatParts(num, options = {}) {
  const opts = { ...DEFAULT_FORMAT, ...options };
  const sign = num.sign < 0 ? '-' : '';
  if (num.isZero) return { sign: '', int: '0', frac: '', exp: null, approx: false };
  const a = num.abs();
  const precision = Math.max(1, Math.min(60, opts.precision));

  if (a.isInt && num.exact && opts.notation === 'auto' && digitsOf(a.n) <= opts.maxExactDigits) {
    return { sign, int: a.n.toString(), frac: '', exp: null, approx: false };
  }

  // Округление до precision значащих цифр: m — целое из precision цифр, e — порядок первой.
  let e = a.exp10;
  const shift = precision - 1 - e;
  let m = shift >= 0 ? roundDiv(a.n * pow10(shift), a.d) : roundDiv(a.n, a.d * pow10(-shift));
  if (digitsOf(m) > precision) { m /= 10n; e += 1; }
  // Совпало ли показанное с точным значением?
  const shown = shift >= 0 ? new Num(m, pow10(shift)) : new Num(m * pow10(-shift));
  const approx = !num.exact ? !exactlyRepresentable(a, precision) : !shown.eq(a);
  const digits = m.toString().padStart(precision, '0');

  let notation = opts.notation;
  if (notation === 'auto') notation = e >= -7 && e < Math.max(precision, 21) && (e < precision || a.isInt) ? 'plain' : 'sci';
  if (notation === 'plain' && e >= precision) {
    // Большое целое приближённое: дописываем нули, но не больше 21 цифры.
    return { sign, int: digits + '0'.repeat(e - precision + 1), frac: '', exp: null, approx };
  }
  if (notation === 'plain') {
    if (e >= 0) {
      const int = digits.slice(0, e + 1);
      const frac = digits.slice(e + 1).replace(/0+$/, '');
      return { sign, int, frac, exp: null, approx };
    }
    const frac = ('0'.repeat(-e - 1) + digits).replace(/0+$/, '');
    return { sign, int: '0', frac, exp: null, approx };
  }
  let lead = 1;
  if (notation === 'eng') {
    const r = ((e % 3) + 3) % 3;
    lead = 1 + r;
    e -= r;
  }
  const padded = digits.padEnd(lead, '0');
  return { sign, int: padded.slice(0, lead), frac: padded.slice(lead).replace(/0+$/, ''), exp: e, approx };
}

// У приближённого значения «равно» не проверить: считаем точным то, что
// уместилось в половину рабочей точности (sqrt 16 = 4, sin 30° = 0.5).
function exactlyRepresentable(a, precision) {
  const s = a.exp10;
  const shift = Math.min(precision, 30) - 1 - s;
  const scaled = a.n * pow10(Math.max(0, shift));
  const den = a.d * pow10(Math.max(0, -shift));
  const r = scaled % den;
  const tol = den / pow10(30);
  return r <= tol || den - r <= tol;
}

function roundDiv(a, b) {
  const q = a / b;
  const r = a % b;
  return 2n * r >= b ? q + 1n : q;
}

/** Части → строка. plain: для копирования (без разрядов, «e» вместо ×10). */
export function joinParts(parts, options = {}, plain = false) {
  const opts = { ...DEFAULT_FORMAT, ...options };
  const sep = groupSeparator(opts);
  const int = !plain && opts.group && parts.exp === null ? groupInt(parts.int, sep) : parts.int;
  const minus = plain ? '-' : '−';
  let text = (parts.sign ? minus : '') + int + (parts.frac ? opts.decimal + parts.frac : '');
  if (parts.exp !== null) text += plain ? `e${parts.exp}` : ` × 10${superscript(parts.exp)}`;
  return text;
}

export function formatNumber(num, options = {}, plain = false) {
  return joinParts(formatParts(num, options), options, plain);
}

const SUP = { '-': '⁻', 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹' };
export const superscript = (k) => String(k).split('').map((c) => SUP[c] ?? c).join('');

// ---------------------------------------------------------------------------
// Системы счисления.

const PREFIX = { 16: '0x', 2: '0b', 8: '0o', 10: '' };

/**
 * Целое → запись в системе base. wordSize (8/16/32/64) — показываем в дополнительном
 * коде этой ширины (−1 → 0xFF у 8 бит); 0 — без ограничения, со знаком минус.
 */
export function formatBase(value, base, wordSize = 0, { group = true, prefix = true } = {}) {
  let v = value;
  let sign = '';
  if (wordSize) v = BigInt.asUintN(wordSize, v);
  else if (v < 0n) { sign = '-'; v = -v; }
  let text = v.toString(base).toUpperCase();
  if (base === 2 && wordSize) text = text.padStart(wordSize, '0');
  if (group) {
    const size = base === 10 ? 3 : 4;
    const sep = base === 10 ? ',' : ' ';
    text = text.replace(new RegExp(`\\B(?=([0-9A-F]{${size}})+(?![0-9A-F]))`, 'g'), sep);
  }
  return sign + (prefix ? PREFIX[base] : '') + text;
}

/** Значение в рамках слова: со знаком — дополнительный код, без — по модулю 2^n. */
export function wrapWord(value, wordSize, signed) {
  if (!wordSize) return value;
  return signed ? BigInt.asIntN(wordSize, value) : BigInt.asUintN(wordSize, value);
}

// ---------------------------------------------------------------------------
// Дроби и периодические дроби.

/** «7/3», при mixed — «2 1/3». null — если знаменатель слишком велик. */
export function formatFraction(num, { maxDen = 1000000n, mixed = false } = {}) {
  if (!num.exact || num.isInt || num.d > maxDen) return null;
  const sign = num.sign < 0 ? '−' : '';
  const n = num.n < 0n ? -num.n : num.n;
  if (mixed && n > num.d) return `${sign}${n / num.d} ${n % num.d}/${num.d}`;
  return `${sign}${n}/${num.d}`;
}

/**
 * Периодическая запись точной дроби: { int, pre, period } — 1/6 → 0.1(6).
 * null — дробь конечна, период длиннее maxPeriod или число неточное.
 */
export function repeatingDecimal(num, maxPeriod = 60) {
  if (!num.exact || num.isInt) return null;
  let d = num.d;
  let pre = 0;
  let twos = 0, fives = 0;
  while (d % 2n === 0n) { d /= 2n; twos += 1; }
  while (d % 5n === 0n) { d /= 5n; fives += 1; }
  if (d === 1n) return null; // конечная дробь
  pre = Math.max(twos, fives);
  // Длина периода — порядок 10 по модулю d.
  let k = 1;
  let r = 10n % d;
  while (r !== 1n) {
    r = (r * 10n) % d;
    k += 1;
    if (k > maxPeriod) return null;
  }
  const a = num.abs();
  const intPart = a.n / a.d;
  let rem = a.n % a.d;
  let digits = '';
  for (let i = 0; i < pre + k; i++) {
    rem *= 10n;
    digits += (rem / a.d).toString();
    rem %= a.d;
  }
  return { sign: num.sign < 0 ? '−' : '', int: intPart.toString(), pre: digits.slice(0, pre), period: digits.slice(pre) };
}

export { bigGcd };
