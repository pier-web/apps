// Разбор и вычисление выражений. Без eval и без зависимостей: токенизатор →
// рекурсивный спуск в дерево → вычисление по дереву. Каждый узел знает своё место
// во вводе (pos/end) — ошибка подсвечивает именно его, а токены идут на подсветку
// синтаксиса в поле ввода.
//
// Приоритеты, от слабых к сильным:
//   x = …   присваивание (только в начале)
//   to / in / as / → / в   перевод (в конце: 5 km to mi, 255 in hex)
//   | or      xor      & and      << >> shl shr
//   + −  (b% справа — процент от левой части: 340 + 12% = 380.8)
//   × / mod of off   (12% of 340, 20% off 80)
//   унарные − + ~ not
//   неявное умножение: 2x, 5 km, 2(3+4) — сильнее деления: 60 km / 2 h = 30 km/h
//   ^ ** (справа налево, −2^2 = −4)
//   постфиксы ! % ² ³ ;  функции: sqrt 2, sin 30°, log(8, 2)

import {
  Num, CalcError, ZERO, ONE, PI, E, PHI, expNum, lnNum, sqrtNum, rootNum, powNum, sinNum, cosNum, tanNum,
  asinNum, acosNum, atanNum, atan2Num, sinhNum, coshNum, tanhNum, asinhNum, acoshNum, atanhNum,
  factorialNum, binomial, permutations, bigGcd,
} from './num.js';
import {
  findUnit, mulDims, powDims, sameDims, isDimensionless, categoryOf, unitsFactor, unitsDims, combineUnits,
  unitsLabel, isGlued, COMMON, parseUnitSpec,
} from './units.js';
import { formatParts, joinParts, formatBase, formatFraction, repeatingDecimal, wrapWord, superscript } from './format.js';

export { CalcError };

// ---------------------------------------------------------------------------
// Токены

const KEYWORDS = new Set(['to', 'in', 'as', 'в', 'of', 'от', 'off', 'mod', 'xor', 'and', 'or', 'not', 'shl', 'shr']);
const CONVERT_WORDS = new Set(['to', 'in', 'as', 'в']);
const TARGET_WORDS = {
  hex: { kind: 'base', base: 16 }, hexadecimal: { kind: 'base', base: 16 },
  bin: { kind: 'base', base: 2 }, binary: { kind: 'base', base: 2 },
  oct: { kind: 'base', base: 8 }, octal: { kind: 'base', base: 8 },
  dec: { kind: 'base', base: 10 }, decimal: { kind: 'base', base: 10 },
  sci: { kind: 'format', format: 'sci' }, scientific: { kind: 'format', format: 'sci' },
  eng: { kind: 'format', format: 'eng' },
  frac: { kind: 'format', format: 'frac' }, fraction: { kind: 'format', format: 'frac' }, fractions: { kind: 'format', format: 'frac' },
  percent: { kind: 'format', format: 'percent' }, '%': { kind: 'format', format: 'percent' },
  дробь: { kind: 'format', format: 'frac' }, проценты: { kind: 'format', format: 'percent' },
};

const OPS = [
  ['**', '^'], ['->', 'to'], ['→', 'to'], ['<<', '<<'], ['>>', '>>'],
  ['+', '+'], ['-', '-'], ['−', '-'], ['–', '-'], ['*', '*'], ['×', '*'], ['·', '*'], ['⋅', '*'], ['∙', '*'], ['/', '/'], ['÷', '/'], ['∕', '/'],
  ['^', '^'], ['!', '!'], ['%', '%'], ['²', '²'], ['³', '³'], ['&', '&'], ['|', '|'], ['~', '~'], ['=', '='],
  ['(', '('], [')', ')'], ['[', '('], [']', ')'], [',', ','], [';', ';'],
];
const IDENT_START = /[\p{L}_µμ]/u;
const IDENT_PART = /[\p{L}\p{Nd}_]/u;
const DIGIT_GROUP = /[   _]/;

/**
 * Ввод → токены { type, value, text, pos, end }. type: num, date, ident, op, ref, eof.
 * decimalComma — запятая между цифрами считается десятичной, аргументы функций — через «;».
 */
export function tokenize(input, { decimalComma = false } = {}) {
  const tokens = [];
  let i = 0;
  let depth = 0;
  const push = (type, value, start, extra = {}) => tokens.push({ type, value, text: input.slice(start, i), pos: start, end: i, ...extra });
  while (i < input.length) {
    const c = input[i];
    if (/\s/.test(c)) { i++; continue; }
    const start = i;
    // Дата ISO: 2026-12-31.
    const date = /^(\d{4})-(\d{2})-(\d{2})(?![\d.])/.exec(input.slice(i));
    if (date) {
      i += date[0].length;
      const y = +date[1], m = +date[2], d = +date[3];
      const t = Date.UTC(y, m - 1, d);
      const back = new Date(t);
      if (back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) throw new CalcError('badDate', { text: date[0] }, start, i);
      push('date', Math.round(t / 86400000), start);
      continue;
    }
    // Числа в других системах: 0xff, 0b101, 0o17.
    const based = /^0([xXbBoO])([0-9a-fA-F_]*)/.exec(input.slice(i));
    if (based) {
      const base = { x: 16, b: 2, o: 8 }[based[1].toLowerCase()];
      const body = based[2].replace(/_/g, '');
      const valid = { 16: /^[0-9a-fA-F]+$/, 2: /^[01]+$/, 8: /^[0-7]+$/ }[base];
      i += based[0].length;
      if (!body || !valid.test(body)) throw new CalcError('badBaseDigits', { text: input.slice(start, i), base }, start, i);
      const value = BigInt((base === 16 ? '0x' : base === 2 ? '0b' : '0o') + body);
      push('num', new Num(value), start, { base });
      continue;
    }
    if (/\d/.test(c) || (c === '.' && /\d/.test(input[i + 1] || ''))) {
      let text = '';
      let seenDot = false;
      while (i < input.length) {
        const ch = input[i];
        if (/\d/.test(ch)) { text += ch; i++; continue; }
        if (DIGIT_GROUP.test(ch) && /\d/.test(input[i + 1] || '') && /\d/.test(input[i - 1] || '')) { i++; continue; }
        if (ch === '.' && !seenDot && !decimalComma) { seenDot = true; text += '.'; i++; continue; }
        if (ch === ',' && decimalComma && !seenDot && /\d/.test(input[i + 1] || '')) { seenDot = true; text += '.'; i++; continue; }
        if (ch === '.' && decimalComma && !seenDot && /\d/.test(input[i + 1] || '')) { seenDot = true; text += '.'; i++; continue; }
        // 1,000,000 — разряды, если за запятой ровно три цифры и мы не внутри скобок функции.
        if (ch === ',' && !decimalComma && !seenDot && depth === 0 && /^,\d{3}(?!\d)/.test(input.slice(i))) { i++; continue; }
        break;
      }
      // Порядок: 1e5, 2.5E-3 (но 2e — это 2·e).
      const exp = /^[eE][+-]?\d+/.exec(input.slice(i));
      if (exp && !IDENT_PART.test(input[i + exp[0].length] || '')) { text += exp[0]; i += exp[0].length; }
      push('num', Num.parse(text), start, { base: 10 });
      continue;
    }
    if (c === '#') {
      const m = /^#(\d+)/.exec(input.slice(i));
      if (!m) { i++; throw new CalcError('badRef', {}, start, i); }
      i += m[0].length;
      push('ref', parseInt(m[1], 10), start);
      continue;
    }
    if (c === '√') { i++; push('ident', 'sqrt', start); continue; }
    if (c === '∛') { i++; push('ident', 'cbrt', start); continue; }
    if (c === '°' || c === '′' || c === '″') {
      i++;
      if (c === '°' && /[CFcf]/.test(input[i] || '') && !IDENT_PART.test(input[i + 1] || '')) { i++; push('ident', `°${input[i - 1].toUpperCase()}`, start); continue; }
      push('ident', c, start);
      continue;
    }
    if (IDENT_START.test(c)) {
      i++;
      while (i < input.length && IDENT_PART.test(input[i])) i++;
      push('ident', input.slice(start, i), start);
      continue;
    }
    const op = OPS.find(([text]) => input.startsWith(text, i));
    if (op) {
      i += op[0].length;
      if (op[1] === '(') depth++;
      if (op[1] === ')') depth = Math.max(0, depth - 1);
      push('op', op[1], start);
      continue;
    }
    i++;
    throw new CalcError('badChar', { char: c }, start, i);
  }
  tokens.push({ type: 'eof', value: null, text: '', pos: input.length, end: input.length });
  return tokens;
}

/**
 * Токены для подсветки ввода — никогда не падает: на нераспознанном месте ставит
 * «error» и продолжает со следующего символа.
 */
export function highlightTokens(input, opts) {
  const out = tokensForHighlight(input, opts);
  // min, sec без скобки — единицы, а не функции.
  out.forEach((t, i) => {
    if (t.kind === 'func' && resolveUnit(t.value)) {
      const next = out[i + 1];
      if (!next || next.value !== '(') t.kind = 'unit';
    }
  });
  return out;
}

function tokensForHighlight(input, opts) {
  const out = [];
  let offset = 0;
  let rest = input;
  for (let guard = 0; guard < 2000; guard++) {
    try {
      for (const t of tokenize(rest, opts)) {
        if (t.type !== 'eof') out.push({ ...t, pos: t.pos + offset, end: t.end + offset, kind: kindOf(t) });
      }
      return out;
    } catch (error) {
      if (!(error instanceof CalcError) || error.pos == null) return out;
      // Всё до ошибки — заново, саму ошибку — отдельным токеном.
      try {
        for (const t of tokenize(rest.slice(0, error.pos), opts)) {
          if (t.type !== 'eof') out.push({ ...t, pos: t.pos + offset, end: t.end + offset, kind: kindOf(t) });
        }
      } catch { /* пусть без подсветки */ }
      const end = Math.max(error.end ?? error.pos + 1, error.pos + 1);
      out.push({ type: 'error', text: rest.slice(error.pos, end), pos: error.pos + offset, end: end + offset, kind: 'error' });
      offset += end;
      rest = rest.slice(end);
      if (!rest) return out;
    }
  }
  return out;
}

function kindOf(t) {
  if (t.type === 'num' || t.type === 'date') return 'num';
  if (t.type === 'ref') return 'ref';
  if (t.type === 'op') return t.value === '(' || t.value === ')' ? 'paren' : 'op';
  if (t.type === 'ident') {
    if (KEYWORDS.has(t.value)) return 'keyword';
    if (FUNCS[t.value]) return 'func';
    if (CONSTANTS[t.value] || t.value === 'ans') return 'const';
    if (TARGET_WORDS[t.value]) return 'keyword';
    if (resolveUnit(t.value)) return 'unit';
    return 'name';
  }
  return 'other';
}

// ---------------------------------------------------------------------------
// Значения

const num = (v, extra) => ({ t: 'num', v, ...extra });
const qty = (v, dims, units) => {
  if (isDimensionless(dims)) return num(v);
  return { t: 'qty', v, dims, units };
};
const dateValue = (days) => ({ t: 'date', days });

function unitValue(unit, power = 1) {
  const list = [{ unit, power }];
  return qty(unitsFactor(list), unitsDims(list), list);
}

/** Имя единицы с хвостом степени: km2, m3, ft2. */
function resolveUnit(name) {
  const unit = findUnit(name);
  if (unit) return { unit, power: 1 };
  const m = /^(.+?)([23])$/.exec(name);
  if (m) {
    const base = findUnit(m[1]);
    if (base && !base.temp) return { unit: base, power: Number(m[2]) };
  }
  if (/^sq/.test(name)) {
    const base = findUnit(name.slice(2));
    if (base && sameDims(base.dims, { m: 1 })) return { unit: base, power: 2 };
  }
  if (/^cu/.test(name)) {
    const base = findUnit(name.slice(2));
    if (base && sameDims(base.dims, { m: 1 })) return { unit: base, power: 3 };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Функции и константы

const CONSTANTS = {
  pi: () => num(PI()), π: () => num(PI()), PI: () => num(PI()),
  e: () => num(E()),
  tau: () => num(PI().mul(Num.of(2))), τ: () => num(PI().mul(Num.of(2))),
  phi: () => num(PHI()), φ: () => num(PHI()),
};
const DATE_WORDS = { today: 0, tomorrow: 1, yesterday: -1, сегодня: 0, завтра: 1, вчера: -1 };

const needNum = (v, fn) => {
  if (v.t !== 'num') throw new CalcError(v.t === 'date' ? 'dateNotNumber' : 'needNumber', { fn });
  return v.v;
};
const needInt = (v, fn) => {
  const x = needNum(v, fn);
  if (!x.isInt) throw new CalcError('needInteger', { fn });
  return x;
};

/** Угол на входе тригонометрии: величина в rad — как есть, число — по режиму угла. */
function angleIn(v, ctx, fn) {
  if (v.t === 'qty') {
    if (!sameDims(v.dims, { rad: 1 })) throw new CalcError('needAngle', { fn });
    return v.v;
  }
  const x = needNum(v, fn);
  if (ctx.angle === 'deg') return x.mul(PI()).div(Num.of(180));
  if (ctx.angle === 'grad') return x.mul(PI()).div(Num.of(200));
  return x;
}
/** Угол на выходе: в режиме градусов — величина в °, иначе число в радианах. */
function angleOut(rad, ctx) {
  if (ctx.angle === 'rad') return num(rad);
  const unit = findUnit(ctx.angle === 'grad' ? 'grad' : 'deg');
  const list = [{ unit, power: 1 }];
  // Точные углы — точно: asin 0.5 = 30°, а не 29.999…
  return qty(rad, unitsDims(list), list);
}

/** Применить числовую функцию к величине в её единицах (round(5.567 km) = 6 km). */
function inUnits(v, fn) {
  if (v.t === 'num') return num(fn(v.v));
  if (v.t === 'qty') {
    const f = unitsFactor(v.units);
    return { ...v, v: fn(v.v.div(f)).mul(f) };
  }
  throw new CalcError('dateNotNumber');
}

const f1 = (fn) => ({ min: 1, max: 1, fn: (args, ctx, name) => num(fn(needNum(args[0], name), ctx)) });
const trig = (fn) => ({ min: 1, max: 1, fn: (args, ctx, name) => num(fn(angleIn(args[0], ctx, name))) });
const arc = (fn) => ({ min: 1, max: 1, fn: (args, ctx, name) => angleOut(fn(needNum(args[0], name)), ctx) });

const FUNCS = {
  sqrt: {
    min: 1, max: 1, fn: ([v], ctx, name) => {
      if (v.t === 'qty') {
        if (Object.values(v.dims).some((p) => p % 2) || v.units.some((u) => u.power % 2)) throw new CalcError('sqrtUnits');
        return qty(sqrtNum(v.v), powDims(v.dims, 0.5), v.units.map((u) => ({ ...u, power: u.power / 2 })));
      }
      return num(sqrtNum(needNum(v, name)));
    },
  },
  cbrt: f1((x) => rootNum(x, 3n)),
  root: { min: 2, max: 2, fn: ([x, k], ctx, name) => {
    const kk = needInt(k, name);
    if (kk.sign <= 0) throw new CalcError('rootDegree');
    return num(rootNum(needNum(x, name), kk.n));
  } },
  abs: { min: 1, max: 1, fn: ([v]) => inUnits(v, (x) => x.abs()) },
  sign: f1((x) => Num.of(x.sign)), sgn: f1((x) => Num.of(x.sign)),
  floor: { min: 1, max: 1, fn: ([v]) => inUnits(v, (x) => x.floor()) },
  ceil: { min: 1, max: 1, fn: ([v]) => inUnits(v, (x) => x.ceil()) },
  trunc: { min: 1, max: 1, fn: ([v]) => inUnits(v, (x) => x.trunc()) },
  round: { min: 1, max: 2, fn: ([v, p], ctx, name) => {
    const places = p ? Number(needInt(p, name).n) : 0;
    if (Math.abs(places) > 1000) throw new CalcError('tooLarge');
    return inUnits(v, (x) => (places >= 0 ? x.round(places) : x.div(Num.of(10n ** BigInt(-places))).round(0).mul(Num.of(10n ** BigInt(-places)))));
  } },
  frac: f1((x) => x.sub(x.trunc())),
  exp: f1((x) => expNum(x)),
  ln: f1((x) => lnNum(x)),
  log: { min: 1, max: 2, fn: ([x, b], ctx, name) => {
    const v = needNum(x, name);
    const base = b ? needNum(b, name) : Num.of(10);
    if (base.sign <= 0 || base.eq(ONE)) throw new CalcError('logBase');
    return num(exactLog(v, base) ?? lnNum(v).div(lnNum(base)));
  } },
  lg: f1((x) => exactLog(x, Num.of(10)) ?? lnNum(x).div(lnNum(Num.of(10)))),
  log10: f1((x) => exactLog(x, Num.of(10)) ?? lnNum(x).div(lnNum(Num.of(10)))),
  log2: f1((x) => exactLog(x, Num.of(2)) ?? lnNum(x).div(lnNum(Num.of(2)))),
  sin: trig(sinNum), cos: trig(cosNum), tan: trig(tanNum), tg: trig(tanNum),
  cot: trig((x) => tanNum(x).inv()), ctg: trig((x) => tanNum(x).inv()),
  sec: trig((x) => cosNum(x).inv()), csc: trig((x) => sinNum(x).inv()),
  asin: arc(asinNum), acos: arc(acosNum), atan: arc(atanNum),
  arcsin: arc(asinNum), arccos: arc(acosNum), arctan: arc(atanNum), arctg: arc(atanNum),
  atan2: { min: 2, max: 2, fn: ([y, x], ctx, name) => angleOut(atan2Num(needNum(y, name), needNum(x, name)), ctx) },
  sinh: f1(sinhNum), cosh: f1(coshNum), tanh: f1(tanhNum),
  asinh: f1(asinhNum), acosh: f1(acoshNum), atanh: f1(atanhNum),
  fact: f1(factorialNum), factorial: f1(factorialNum),
  nCr: { min: 2, max: 2, fn: ([n, k], ctx, name) => num(binomial(needNum(n, name), needNum(k, name))) },
  nPr: { min: 2, max: 2, fn: ([n, k], ctx, name) => num(permutations(needNum(n, name), needNum(k, name))) },
  gcd: { min: 2, max: 64, fn: (args, ctx, name) => num(new Num(args.map((a) => needInt(a, name).n).reduce((a, b) => bigGcd(a, b)))) },
  lcm: { min: 2, max: 64, fn: (args, ctx, name) => num(new Num(args.map((a) => needInt(a, name).n).reduce((a, b) => (a === 0n || b === 0n ? 0n : (a < 0n ? -a : a) / bigGcd(a, b) * (b < 0n ? -b : b))))) },
  min: { min: 1, max: 256, fn: (args) => args.reduce((a, b) => (compare(b, a) < 0 ? b : a)) },
  max: { min: 1, max: 256, fn: (args) => args.reduce((a, b) => (compare(b, a) > 0 ? b : a)) },
  sum: { min: 1, max: 256, fn: (args) => args.reduce((a, b) => add(a, b)) },
  avg: { min: 1, max: 256, fn: (args) => divide(args.reduce((a, b) => add(a, b)), num(Num.of(args.length))) },
  mean: { min: 1, max: 256, fn: (args) => divide(args.reduce((a, b) => add(a, b)), num(Num.of(args.length))) },
  hypot: { min: 2, max: 64, fn: (args) => FUNCS.sqrt.fn([args.map((a) => multiply(a, a)).reduce((a, b) => add(a, b))]) },
};
for (const [name, alias] of [['choose', 'nCr'], ['binom', 'nCr'], ['comb', 'nCr'], ['perm', 'nPr']]) FUNCS[name] = FUNCS[alias];

export const FUNCTION_NAMES = Object.keys(FUNCS);

/** log_b(x) точно, когда x — целая (или обратная) степень b: log2 8 = 3. */
function exactLog(x, base) {
  if (!x.exact || !base.exact || x.sign <= 0) return null;
  if (x.eq(ONE)) return ZERO;
  if (!base.isInt || base.n < 2n) return null;
  const invert = x.cmp(ONE) < 0;
  const y = invert ? x.inv() : x;
  if (!y.isInt) return null;
  let k = 0n;
  let p = 1n;
  while (p < y.n) { p *= base.n; k++; }
  if (p !== y.n) return null;
  return new Num(invert ? -k : k);
}

// ---------------------------------------------------------------------------
// Арифметика над значениями

function describeDims(dims, lang = 'en') {
  const c = categoryOf(dims);
  if (c) return c[lang] ?? c.en;
  return null;
}

function add(a, b, sign = 1) {
  if (a.t === 'date' || b.t === 'date') return addDate(a, b, sign);
  const bb = sign < 0 ? negate(b) : b;
  if (a.t === 'num' && bb.t === 'num') return num(a.v.add(bb.v));
  if (a.t === 'qty' && bb.t === 'qty') {
    if (!sameDims(a.dims, bb.dims)) throw new CalcError('dimMismatch', { a: a.dims, b: bb.dims, op: sign < 0 ? '−' : '+' });
    return { ...a, v: a.v.add(bb.v) };
  }
  // Число и величина: 0 можно (5 km + 0), остальное — ошибка с подсказкой.
  if (a.t === 'num' && a.v.isZero) return bb;
  if (bb.t === 'num' && bb.v.isZero) return a;
  const q = a.t === 'qty' ? a : bb;
  throw new CalcError('numPlusUnit', { dims: q.dims, unit: unitsLabel(q.units) });
}
function addDate(a, b, sign) {
  if (a.t === 'date') {
    if (b.t === 'date') {
      if (sign > 0) throw new CalcError('addDates');
      return unitValueTimes(new Num(BigInt(a.days - b.days)), findUnit('day'));
    }
    return dateValue(shiftDate(a.days, b, sign));
  }
  if (sign < 0) throw new CalcError('subFromDate');
  return dateValue(shiftDate(b.days, a, 1));
}
function negate(v) {
  if (v.t === 'date') throw new CalcError('negDate');
  return { ...v, v: v.v.neg() };
}
function unitValueTimes(n, unit) {
  const list = [{ unit, power: 1 }];
  return qty(n.mul(unit.f), unitsDims(list), list);
}

/** Сдвиг даты: дни, недели — по длительности; месяцы и годы — по календарю. */
function shiftDate(days, v, sign) {
  if (v.t === 'num') {
    if (!v.v.isInt) throw new CalcError('dateDays');
    return days + sign * Number(v.v.n);
  }
  if (v.t !== 'qty' || !sameDims(v.dims, { s: 1 })) throw new CalcError('dateShift');
  if (v.units.length === 1 && v.units[0].power === 1 && v.units[0].unit.calendar) {
    const unit = v.units[0].unit;
    const count = v.v.div(unit.f);
    if (count.isInt) {
      const months = Number(count.n) * (unit.calendar === 'year' ? 12 : 1) * sign;
      const d = new Date(days * 86400000);
      const y = d.getUTCFullYear(), m = d.getUTCMonth() + months, day = d.getUTCDate();
      // 31 января + 1 месяц = 28 (29) февраля, а не 3 марта.
      const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
      return Math.round(Date.UTC(y, m, Math.min(day, last)) / 86400000);
    }
  }
  const shift = v.v.div(Num.of(86400)).round(0);
  return days + sign * Number(shift.n);
}

function multiply(a, b) {
  if (a.t === 'date' || b.t === 'date') throw new CalcError('dateArithmetic');
  if (a.t === 'num' && b.t === 'num') return num(a.v.mul(b.v));
  if (a.t === 'num') return { ...b, v: a.v.mul(b.v) };
  if (b.t === 'num') return { ...a, v: a.v.mul(b.v) };
  return product(a, b, 1);
}
function divide(a, b) {
  if (a.t === 'date' || b.t === 'date') throw new CalcError('dateArithmetic');
  if (b.v.isZero) throw new CalcError('divZero');
  if (a.t === 'num' && b.t === 'num') return num(a.v.div(b.v));
  if (b.t === 'num') return { ...a, v: a.v.div(b.v) };
  if (a.t === 'num') return qty(a.v.div(b.v), powDims(b.dims, -1), b.units.map((u) => ({ ...u, power: -u.power })));
  return product(a, b, -1);
}
function product(a, b, sign) {
  const units = combineUnits(a.units, b.units, sign);
  const v = sign > 0 ? a.v.mul(b.v) : a.v.div(b.v);
  const dims = mulDims(a.dims, b.dims, sign);
  if (isDimensionless(dims)) return num(v);
  // Единицы показа не сошлись с размерностью (бывает у температур) — СИ.
  if (!sameDims(unitsDims(units), dims)) return qty(v, dims, siUnits(dims));
  return qty(v, dims, units);
}
function siUnits(dims) {
  const map = { m: 'm', kg: 'kg', s: 's', K: 'K', A: 'A', rad: 'rad', bit: 'bit' };
  return Object.entries(dims).map(([k, p]) => ({ unit: findUnit(map[k] || k), power: p })).filter((u) => u.unit);
}

function power(a, b) {
  if (a.t === 'date' || b.t === 'date') throw new CalcError('dateArithmetic');
  if (b.t !== 'num') throw new CalcError('unitExponent');
  if (a.t === 'num') return num(powNum(a.v, b.v));
  const k = b.v;
  if (!k.isInt) {
    if (k.exact && k.d === 2n) {
      const s = FUNCS.sqrt.fn([a]);
      return power(s, num(new Num(k.n)));
    }
    throw new CalcError('unitFractionalPower');
  }
  const p = Number(k.n);
  if (Math.abs(p) > 64) throw new CalcError('tooLarge');
  return qty(powNum(a.v, k), powDims(a.dims, p), a.units.map((u) => ({ ...u, power: u.power * p })));
}

function modulo(a, b) {
  if (a.t === 'num' && b.t === 'num') return num(a.v.mod(b.v));
  if (a.t === 'qty' && b.t === 'qty' && sameDims(a.dims, b.dims)) return { ...a, v: a.v.mod(b.v) };
  if (a.t === 'qty' && b.t === 'num') {
    const f = unitsFactor(a.units);
    return { ...a, v: a.v.div(f).mod(b.v).mul(f) };
  }
  throw new CalcError('modUnits');
}

function compare(a, b) {
  if (a.t === 'num' && b.t === 'num') return a.v.cmp(b.v);
  if (a.t === 'qty' && b.t === 'qty' && sameDims(a.dims, b.dims)) return a.v.cmp(b.v);
  if (a.t === 'date' && b.t === 'date') return Math.sign(a.days - b.days);
  throw new CalcError('compareMismatch');
}

function bitwise(op, a, b, ctx) {
  const x = needBitInt(a, op);
  const y = b ? needBitInt(b, op) : 0n;
  let r;
  switch (op) {
    case '&': r = x & y; break;
    case '|': r = x | y; break;
    case 'xor': r = x ^ y; break;
    case '~': r = ~x; break;
    case '<<':
    case '>>':
      if (y < 0n) throw new CalcError('negativeShift');
      if (y > 4096n) throw new CalcError('tooLarge');
      r = op === '<<' ? x << y : x >> y;
      break;
    default: throw new Error(op);
  }
  return num(new Num(wrapWord(r, ctx.wordSize, ctx.signed)));
}
function needBitInt(v, op) {
  if (v.t !== 'num' || !v.v.isInt || !v.v.exact) throw new CalcError('bitwiseInt', { op });
  return v.v.n;
}

// ---------------------------------------------------------------------------
// Разбор

const BITWISE = new Set(['|', 'xor', '&', '<<', '>>']);
const TRIG = new Set(['sin', 'cos', 'tan', 'tg', 'cot', 'ctg', 'sec', 'csc', 'asin', 'acos', 'atan', 'arcsin', 'arccos', 'arctan', 'arctg', 'atan2']);

class Parser {
  constructor(tokens, ctx) {
    this.tokens = tokens;
    this.i = 0;
    this.ctx = ctx;
    this.unclosed = 0;
    this.meta = { bases: false, bitwise: false, units: false, percent: false, trig: false };
  }
  peek(k = 0) { return this.tokens[Math.min(this.i + k, this.tokens.length - 1)]; }
  next() { return this.tokens[this.i++]; }
  isOp(t, ...ops) { return t.type === 'op' && ops.includes(t.value); }
  isWord(t, ...words) { return t.type === 'ident' && words.includes(t.value); }
  error(code, t, args = {}) { return new CalcError(code, args, t.pos, Math.max(t.end, t.pos + 1)); }

  parseStatement() {
    const first = this.peek();
    let node;
    if (first.type === 'ident' && this.isOp(this.peek(1), '=')) {
      const name = first.value;
      if (FUNCS[name] || CONSTANTS[name] || KEYWORDS.has(name) || DATE_WORDS[name] !== undefined || name === 'ans' || TARGET_WORDS[name]) {
        throw this.error('reservedName', first, { name });
      }
      this.next(); this.next();
      if (this.peek().type === 'eof') throw this.error('incomplete', this.peek());
      node = { type: 'assign', name, expr: this.parseConversion(), pos: first.pos };
    } else {
      node = this.parseConversion();
    }
    const t = this.peek();
    if (t.type !== 'eof') {
      if (this.isOp(t, ')')) throw this.error('unexpectedParen', t);
      if (this.isOp(t, '=')) throw this.error('unexpectedEquals', t);
      throw this.error('unexpected', t, { text: t.text });
    }
    return node;
  }

  parseConversion() {
    const expr = this.parseExpr();
    const t = this.peek();
    if ((t.type === 'ident' && CONVERT_WORDS.has(t.value)) || this.isOp(t, 'to')) {
      this.next();
      const target = this.parseTarget(t);
      return { type: 'convert', expr, target, pos: expr.pos, end: target.end };
    }
    return expr;
  }

  parseTarget(keyword) {
    const t = this.peek();
    if (t.type === 'eof') throw this.error('incompleteTarget', keyword);
    if (t.type === 'ident' && TARGET_WORDS[t.value]) {
      this.next();
      if (TARGET_WORDS[t.value].kind === 'base') this.meta.bases = true;
      return { ...TARGET_WORDS[t.value], pos: t.pos, end: t.end };
    }
    if (this.isOp(t, '%')) { this.next(); return { ...TARGET_WORDS['%'], pos: t.pos, end: t.end }; }
    // Единицы: km, km/h, m^2, m², kg·m/s², а несколько единиц одной размерности подряд — смешанная запись (ft in, h min).
    let list = [];
    let sign = 1;
    const groups = [];
    const start = t.pos;
    let end = t.end;
    let expectUnit = true;
    while (true) {
      const u = this.peek();
      if (this.isOp(u, '/')) { this.next(); sign = -1; expectUnit = true; continue; }
      if (this.isOp(u, '*')) { this.next(); expectUnit = true; continue; }
      if (u.type !== 'ident') break;
      const resolved = resolveUnit(u.value);
      if (!resolved) throw this.error('unknownUnit', u, { name: u.value, suggestion: suggest(u.value, this.ctx) });
      this.next();
      let p = resolved.power;
      end = u.end;
      if (this.isOp(this.peek(), '^')) {
        this.next();
        let neg = false;
        if (this.isOp(this.peek(), '-')) { this.next(); neg = true; }
        const e = this.next();
        if (e.type !== 'num' || !e.value.isInt) throw this.error('unitPower', e);
        p *= Number(e.value.n) * (neg ? -1 : 1);
        end = e.end;
      }
      while (this.isOp(this.peek(), '²', '³')) { p *= this.next().value === '²' ? 2 : 3; end = this.peek(-1)?.end ?? end; }
      const entry = { unit: resolved.unit, power: p };
      // Смешанная запись: новая единица той же размерности без знака между ними.
      if (!expectUnit && list.length === 1 && sign === 1 && list[0].power === 1 && p === 1 && sameDims(list[0].unit.dims, entry.unit.dims)) {
        groups.push(list);
        list = [entry];
      } else if (!expectUnit && groups.length && p === 1 && sameDims(groups[0][0].unit.dims, entry.unit.dims)) {
        groups.push(list);
        list = [entry];
      } else {
        list = combineUnits(list, [entry], sign);
      }
      sign = 1;
      expectUnit = false;
    }
    if (!list.length && !groups.length) throw this.error('unknownTarget', t, { text: t.text });
    if (groups.length) {
      groups.push(list);
      return { kind: 'mixed', units: groups.map((g) => g[0].unit), pos: start, end };
    }
    this.meta.units = true;
    return { kind: 'units', list, pos: start, end };
  }

  parseExpr() { return this.parseBitOr(); }

  binaryLevel(next, ops, words = {}) {
    let left = next();
    for (;;) {
      const t = this.peek();
      let op = null;
      if (t.type === 'op' && ops.includes(t.value)) op = t.value;
      else if (t.type === 'ident' && words[t.value]) op = words[t.value];
      if (!op) return left;
      if (BITWISE.has(op)) this.meta.bitwise = true;
      this.next();
      if (this.peek().type === 'eof') throw this.error('incomplete', t, { op: t.text });
      const right = next();
      left = { type: 'bin', op, left, right, pos: left.pos, end: right.end, opPos: t.pos };
    }
  }
  parseBitOr() { return this.binaryLevel(() => this.parseBitXor(), ['|'], { or: '|' }); }
  parseBitXor() { return this.binaryLevel(() => this.parseBitAnd(), [], { xor: 'xor' }); }
  parseBitAnd() { return this.binaryLevel(() => this.parseShift(), ['&'], { and: '&' }); }
  parseShift() { return this.binaryLevel(() => this.parseAdditive(), ['<<', '>>'], { shl: '<<', shr: '>>' }); }

  parseAdditive() { return this.binaryLevel(() => this.parseMultiplicative(), ['+', '-']); }

  parseMultiplicative() {
    let left = this.parseUnary();
    for (;;) {
      const t = this.peek();
      let op = null;
      if (this.isOp(t, '*', '/', '%')) op = t.value === '%' ? 'mod' : t.value;
      else if (this.isWord(t, 'mod')) op = 'mod';
      else if (this.isWord(t, 'of', 'от')) op = 'of';
      else if (this.isWord(t, 'off')) op = 'off';
      if (!op) return left;
      this.next();
      if (this.peek().type === 'eof') throw this.error('incomplete', t, { op: t.text });
      const right = this.parseUnary();
      left = { type: 'bin', op, left, right, pos: left.pos, end: right.end, opPos: t.pos };
    }
  }

  parseUnary() {
    const t = this.peek();
    if (this.isOp(t, '-', '+', '~') || this.isWord(t, 'not')) {
      this.next();
      if (this.peek().type === 'eof') throw this.error('incomplete', t, { op: t.text });
      const arg = this.parseUnary();
      const op = t.value === 'not' ? '~' : t.value;
      if (op === '~') this.meta.bitwise = true;
      return { type: 'unary', op, arg, pos: t.pos, end: arg.end };
    }
    return this.parseImplicit();
  }

  startsOperand(t) {
    if (t.type === 'num' || t.type === 'date' || t.type === 'ref') return true;
    if (this.isOp(t, '(')) return true;
    if (t.type === 'ident') return !KEYWORDS.has(t.value) || t.value === 'in';
    return false;
  }

  isUnitNode(node) {
    return node.type === 'name' && !this.ctx.vars?.has(node.name) && !CONSTANTS[node.name] && !!resolveUnit(node.name);
  }

  parseImplicit() {
    const groups = [];
    let factors = [this.parsePower()];
    for (;;) {
      const t = this.peek();
      if (!this.startsOperand(t)) break;
      if (this.isWord(t, 'in')) {
        // «in» — перевод, если за ним единица или hex/bin и слева не голое число (12 in = дюймы).
        const after = this.peek(1);
        const target = after.type === 'ident' && (TARGET_WORDS[after.value] || (resolveUnit(after.value) && after.value !== 'in' && !KEYWORDS.has(after.value)));
        const loneNumber = factors.length === 1 && factors[0].type === 'num';
        if (target && (!loneNumber || TARGET_WORDS[after.value])) break;
      }
      // 5 ft 3 in, 1 h 30 min — новая группа слагаемых.
      if (t.type === 'num' && factors.some((f) => this.isUnitNode(f))) {
        groups.push(factors);
        factors = [];
      }
      factors.push(this.parsePower());
    }
    groups.push(factors);
    const chain = (list) => list.reduce((left, right) => ({ type: 'bin', op: '*', implicit: true, left, right, pos: left.pos, end: right.end }));
    if (groups.length === 1) return chain(groups[0]);
    const parts = groups.map(chain);
    return { type: 'compound', parts, pos: parts[0].pos, end: parts[parts.length - 1].end };
  }

  parsePower() {
    const base = this.parsePostfix();
    const t = this.peek();
    if (this.isOp(t, '^')) {
      this.next();
      if (this.peek().type === 'eof') throw this.error('incomplete', t, { op: t.text });
      const exponent = this.parseExponent();
      return { type: 'bin', op: '^', left: base, right: exponent, pos: base.pos, end: exponent.end, opPos: t.pos };
    }
    return base;
  }
  parseExponent() {
    const t = this.peek();
    if (this.isOp(t, '-', '+')) {
      this.next();
      const arg = this.parseExponent();
      return { type: 'unary', op: t.value, arg, pos: t.pos, end: arg.end };
    }
    return this.parsePower();
  }

  parsePostfix() {
    let node = this.parsePrimary();
    for (;;) {
      const t = this.peek();
      if (this.isOp(t, '!')) { this.next(); node = { type: 'call', name: 'fact', args: [node], pos: node.pos, end: t.end }; continue; }
      if (this.isOp(t, '²', '³')) {
        this.next();
        node = { type: 'bin', op: '^', left: node, right: { type: 'num', value: Num.of(t.value === '²' ? 2 : 3), pos: t.pos, end: t.end }, pos: node.pos, end: t.end };
        continue;
      }
      if (this.isOp(t, '%')) {
        // 7 % 3 — остаток; 12% — процент.
        const after = this.peek(1);
        if (after.type === 'num' || this.isOp(after, '(')) return node;
        this.next();
        this.meta.percent = true;
        node = { type: 'percent', arg: node, pos: node.pos, end: t.end };
        continue;
      }
      return node;
    }
  }

  /**
   * km/h, MB/s, m/s^2 без пробелов — одна единица: 1 GB / 4 MB/s делит на скорость,
   * а не на мегабайты и потом на секунды. С пробелами (60 km / 2 h) — обычное деление.
   */
  unitRatio(node) {
    let result = node;
    for (;;) {
      const slash = this.peek();
      const unit = this.peek(1);
      if (!this.isOp(slash, '/') || slash.pos !== result.end || unit.type !== 'ident' || unit.pos !== slash.end) return result;
      const den = { type: 'name', name: unit.value, pos: unit.pos, end: unit.end };
      if (!this.isUnitNode(den)) return result;
      this.next(); this.next();
      let right = den;
      const t = this.peek();
      if (this.isOp(t, '²', '³')) {
        this.next();
        right = { type: 'bin', op: '^', left: den, right: { type: 'num', value: Num.of(t.value === '²' ? 2 : 3), pos: t.pos, end: t.end }, pos: den.pos, end: t.end };
      } else if (this.isOp(t, '^') && this.peek(1).type === 'num' && t.pos === den.end) {
        this.next();
        const e = this.next();
        right = { type: 'bin', op: '^', left: den, right: { type: 'num', value: e.value, pos: e.pos, end: e.end }, pos: den.pos, end: e.end };
      }
      result = { type: 'bin', op: '/', left: result, right, pos: result.pos, end: right.end, paren: true };
    }
  }

  parsePrimary() {
    const t = this.peek();
    if (t.type === 'num') {
      this.next();
      if (t.base && t.base !== 10) this.meta.bases = true;
      return { type: 'num', value: t.value, base: t.base, pos: t.pos, end: t.end };
    }
    if (t.type === 'date') { this.next(); return { type: 'date', days: t.value, pos: t.pos, end: t.end }; }
    if (t.type === 'ref') { this.next(); return { type: 'ref', index: t.value, pos: t.pos, end: t.end }; }
    if (this.isOp(t, '(')) {
      this.next();
      if (this.isOp(this.peek(), ')')) throw this.error('emptyParens', this.peek());
      if (this.peek().type === 'eof') { this.unclosed++; throw this.error('incomplete', t); }
      const inner = this.parseExpr();
      const close = this.peek();
      if (this.isOp(close, ')')) { this.next(); return { ...inner, paren: true, pos: t.pos, end: close.end }; }
      if (close.type === 'eof') { this.unclosed++; return { ...inner, paren: true, pos: t.pos, end: close.pos }; }
      throw this.error('expectedParen', close, { text: close.text });
    }
    if (t.type === 'ident') {
      if (KEYWORDS.has(t.value) && t.value !== 'in') throw this.error('misplacedWord', t, { word: t.value });
      this.next();
      const fn = FUNCS[t.value];
      // min, sec — и функция, и единица: функция — только со скобкой (5 min — минуты).
      const asFunction = fn && !this.ctx.vars?.has(t.value) && (this.isOp(this.peek(), '(') || !resolveUnit(t.value));
      if (asFunction) {
        if (TRIG.has(t.value)) this.meta.trig = true;
        if (this.isOp(this.peek(), '(')) {
          const open = this.next();
          const args = [];
          if (!this.isOp(this.peek(), ')')) {
            for (;;) {
              if (this.peek().type === 'eof') { this.unclosed++; if (!args.length) throw this.error('incomplete', open); break; }
              args.push(this.parseExpr());
              if (this.isOp(this.peek(), ',', ';')) { this.next(); continue; }
              break;
            }
          }
          const close = this.peek();
          let end = close.pos;
          if (this.isOp(close, ')')) { this.next(); end = close.end; } else if (close.type !== 'eof') throw this.error('expectedParen', close, { text: close.text });
          else if (!this.unclosed) this.unclosed++;
          return { type: 'call', name: t.value, args, pos: t.pos, end, namePos: t.pos, nameEnd: t.end };
        }
        if (!this.startsOperand(this.peek()) && !this.isOp(this.peek(), '-')) throw this.error('needArgument', t, { name: t.value });
        const arg = this.parseUnary();
        return { type: 'call', name: t.value, args: [arg], pos: t.pos, end: arg.end, namePos: t.pos, nameEnd: t.end };
      }
      const nameNode = { type: 'name', name: t.value, pos: t.pos, end: t.end };
      if (!this.isUnitNode(nameNode)) return nameNode;
      this.meta.units = true;
      return this.unitRatio(nameNode);
    }
    if (t.type === 'eof') throw this.error('incomplete', t);
    if (this.isOp(t, ')')) throw this.error('unexpectedParen', t);
    if (this.isOp(t, ',', ';')) throw this.error('misplacedComma', t);
    throw this.error('unexpected', t, { text: t.text });
  }
}

// ---------------------------------------------------------------------------
// Вычисление

function evaluateNode(node, ctx) {
  try {
    return evalInner(node, ctx);
  } catch (error) {
    if (error instanceof CalcError && error.pos == null) {
      error.pos = node.opPos ?? node.namePos ?? node.pos;
      error.end = node.opPos != null ? node.opPos + 1 : node.nameEnd ?? node.end;
      if (error.code === 'divZero' && node.type === 'bin') { error.pos = node.right.pos; error.end = node.right.end; }
    }
    throw error;
  }
}

function evalInner(node, ctx) {
  switch (node.type) {
    case 'num': return num(node.value);
    case 'date': return dateValue(node.days);
    case 'ref': {
      const entry = ctx.tape?.[node.index - 1];
      if (!entry) throw new CalcError('noRef', { n: node.index });
      return entry;
    }
    case 'name': return resolveName(node.name, ctx);
    case 'assign': return evaluateNode(node.expr, ctx);
    case 'convert': return evaluateNode(node.expr, ctx);
    case 'percent': {
      const v = evaluateNode(node.arg, ctx);
      if (v.t !== 'num') throw new CalcError('percentNumber');
      return num(v.v.div(Num.of(100)));
    }
    case 'compound': return node.parts.map((p) => evaluateNode(p, ctx)).reduce((a, b) => {
      if (a.t === 'qty' && b.t === 'qty' && !sameDims(a.dims, b.dims)) throw new CalcError('dimMismatch', { a: a.dims, b: b.dims, op: '+' });
      return add(a, b);
    });
    case 'unary': {
      const v = evaluateNode(node.arg, ctx);
      if (node.op === '-') return negate(v);
      if (node.op === '+') return v;
      return bitwise('~', v, null, ctx);
    }
    case 'call': {
      const fn = FUNCS[node.name];
      const args = node.args.map((a) => evaluateNode(a, ctx));
      if (args.length < fn.min || args.length > fn.max) {
        throw new CalcError('argCount', { name: node.name, min: fn.min, max: fn.max, got: args.length });
      }
      return fn.fn(args, ctx, node.name);
    }
    case 'bin': {
      // a ± b% — процент от a.
      if ((node.op === '+' || node.op === '-') && node.right.type === 'percent') {
        const a = evaluateNode(node.left, ctx);
        const p = evaluateNode(node.right, ctx);
        if (a.t === 'date') throw new CalcError('dateArithmetic');
        return add(a, multiply(a, p), node.op === '-' ? -1 : 1);
      }
      const a = evaluateNode(node.left, ctx);
      const b = evaluateNode(node.right, ctx);
      switch (node.op) {
        case '+': return add(a, b);
        case '-': return add(a, b, -1);
        case '*': return multiply(a, b);
        case '/': return divide(a, b);
        case '^': return power(a, b);
        case 'mod': return modulo(a, b);
        case 'of': return multiply(a, b);
        case 'off': {
          if (a.t !== 'num') throw new CalcError('percentNumber');
          return multiply(b, num(ONE.sub(a.v)));
        }
        default: return bitwise(node.op, a, b, ctx);
      }
    }
    default: throw new Error(`unknown node ${node.type}`);
  }
}

function resolveName(name, ctx) {
  if (name === 'ans') {
    if (!ctx.ans) throw new CalcError('noAns');
    return ctx.ans;
  }
  if (ctx.vars?.has(name)) return ctx.vars.get(name);
  if (CONSTANTS[name]) return CONSTANTS[name]();
  if (DATE_WORDS[name] !== undefined) return dateValue(todayDays(ctx) + DATE_WORDS[name]);
  const unit = resolveUnit(name);
  if (unit) return unitValue(unit.unit, unit.power);
  throw new CalcError('unknownName', { name, suggestion: suggest(name, ctx) });
}

function todayDays(ctx) {
  const now = ctx.now ? new Date(ctx.now) : new Date();
  return Math.round(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86400000);
}

/** Ближайшее известное имя для «Unknown name … — did you mean …?». */
function suggest(name, ctx) {
  const candidates = [...FUNCTION_NAMES, ...Object.keys(CONSTANTS), ...(ctx.vars ? ctx.vars.keys() : []),
    'km', 'mi', 'ft', 'in', 'kg', 'lb', 'min', 'hour', 'day', 'week', 'month', 'year', 'hex', 'bin', 'today', 'mph', 'kph', 'GB', 'MB', 'liter', 'gal'];
  let best = null;
  let bestD = name.length <= 3 ? 1 : 2;
  for (const c of candidates) {
    if (c === name) continue;
    const d = distance(name.toLowerCase(), c.toLowerCase());
    if (d <= bestD && (!best || d < bestD)) { best = c; bestD = d; }
  }
  return best;
}
function distance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length][b.length];
}

// ---------------------------------------------------------------------------
// Перевод (to …)

function applyTarget(value, target, ctx) {
  if (target.kind === 'base') {
    if (value.t !== 'num' || !value.v.isInt) throw new CalcError('baseNeedsInteger', {}, target.pos, target.end);
    return { value, view: { base: target.base } };
  }
  if (target.kind === 'format') {
    if (target.format === 'frac' && (value.t !== 'num' || !value.v.exact)) throw new CalcError('fractionNeedsExact', {}, target.pos, target.end);
    if (target.format === 'percent' && value.t !== 'num') throw new CalcError('percentNumber', {}, target.pos, target.end);
    return { value, view: { format: target.format } };
  }
  const list = target.kind === 'mixed' ? [{ unit: target.units[0], power: 1 }] : target.list;
  const dims = unitsDims(list);
  let v = value;
  if (v.t === 'num' && sameDims(dims, { rad: 1 })) v = qty(v.v, dims, [{ unit: findUnit('rad'), power: 1 }]);
  if (v.t === 'num') throw new CalcError('nothingToConvert', {}, target.pos, target.end);
  if (v.t === 'date') throw new CalcError('dateConvert', {}, target.pos, target.end);
  if (!sameDims(v.dims, dims)) throw new CalcError('convertMismatch', { a: v.dims, b: dims, unit: unitsLabel(list) }, target.pos, target.end);
  // Температура — со сдвигом шкалы: 100 °F → 37.78 °C.
  const from = v.units;
  if (from.length === 1 && list.length === 1 && from[0].unit.temp && list[0].unit.temp && from[0].power === 1 && list[0].power === 1) {
    const x = v.v.div(from[0].unit.f);                     // число в исходной шкале
    const kelvin = x.add(from[0].unit.off).mul(from[0].unit.f);
    const y = kelvin.div(list[0].unit.f).sub(list[0].unit.off);
    return { value: { ...v, v: y.mul(list[0].unit.f), units: list }, view: {} };
  }
  if (target.kind === 'mixed') return { value: { ...v, units: list }, view: { mixed: target.units } };
  return { value: { ...v, units: list }, view: {} };
}

// ---------------------------------------------------------------------------
// Точка входа

/**
 * Вычислить строку. ctx: { vars: Map, ans, tape: [value], angle: 'deg'|'rad'|'grad',
 * wordSize: 0|8|16|32|64, signed, decimalComma, now }.
 * → { ok: true, value, view, assign, unclosed, meta } | { ok: false, error, unclosed, incomplete }.
 */
export function calculate(input, ctx = {}) {
  const context = { vars: new Map(), angle: 'deg', wordSize: 0, signed: true, ...ctx };
  const text = input.trim();
  if (!text) return { ok: false, empty: true, unclosed: 0 };
  let parser = null;
  try {
    const tokens = tokenize(input, { decimalComma: context.decimalComma });
    parser = new Parser(tokens, context);
    const ast = parser.parseStatement();
    let value;
    let view = {};
    const inner = ast.type === 'assign' ? ast.expr : ast;
    if (inner.type === 'convert') {
      const base = evaluateNode(inner.expr, context);
      ({ value, view } = applyTarget(base, inner.target, context));
    } else {
      value = evaluateNode(inner, context);
    }
    return { ok: true, value, view, assign: ast.type === 'assign' ? ast.name : null, unclosed: parser.unclosed, meta: parser.meta };
  } catch (error) {
    if (!(error instanceof CalcError)) {
      if (error instanceof RangeError) return { ok: false, error: new CalcError('tooLarge', {}, 0, input.length), unclosed: parser?.unclosed ?? 0 };
      throw error;
    }
    return { ok: false, error, unclosed: parser?.unclosed ?? 0, incomplete: error.code === 'incomplete' || error.code === 'incompleteTarget' };
  }
}

/** Сколько скобок не закрыто — для «призрачных» ) в поле ввода. */
export function unclosedParens(input) {
  let depth = 0;
  for (const c of input) {
    if (c === '(' || c === '[') depth++;
    else if ((c === ')' || c === ']') && depth > 0) depth--;
  }
  return depth;
}

// ---------------------------------------------------------------------------
// Показ результата

/**
 * Значение → что показать: segments [{ parts, unit, glued }], text (с разрядами),
 * copy (для буфера), approx, alternates [{ label, copy, kind }], int (BigInt для
 * панели программиста, если значение целое).
 */
export function present(result, settings = {}, lang = 'en') {
  const fmt = { precision: settings.precision ?? 12, notation: settings.notation ?? 'auto', group: settings.group ?? true, decimal: settings.decimal ?? '.' };
  const { value, view = {} } = result;
  const meta = result.meta || {};
  const out = { segments: [], text: '', copy: '', approx: false, alternates: [], int: null, kind: value.t };
  const fmtNum = (n, extra = {}) => {
    const parts = formatParts(n, { ...fmt, ...extra });
    return { parts, text: joinParts(parts, { ...fmt, ...extra }), copy: joinParts(parts, { ...fmt, ...extra, decimal: fmt.decimal }, true) };
  };

  if (value.t === 'date') {
    const date = new Date(value.days * 86400000);
    const iso = date.toISOString().slice(0, 10);
    const long = new Intl.DateTimeFormat(lang === 'ru' ? 'ru-RU' : 'en-US', { dateStyle: 'full', timeZone: 'UTC' }).format(date);
    out.segments = [{ text: long }];
    out.text = long;
    out.copy = iso;
    const diff = value.days - todayDays(settings);
    out.alternates.push({ label: iso, copy: iso, kind: 'date' });
    if (diff !== 0) {
      const n = Math.abs(diff);
      const days = unitsLabel([{ unit: findUnit('day'), power: 1 }], Num.of(n), lang);
      const rel = lang === 'ru' ? (diff > 0 ? `через ${n} ${days}` : `${n} ${days} назад`) : (diff > 0 ? `in ${n} ${days}` : `${n} ${days} ago`);
      out.alternates.push({ label: rel, copy: String(diff), kind: 'relative' });
    } else {
      out.alternates.push({ label: lang === 'ru' ? 'сегодня' : 'today', copy: iso, kind: 'relative' });
    }
    return out;
  }

  if (value.t === 'num' && view.base) {
    const text = formatBase(value.v.n, view.base, settings.wordSize || 0, { group: true });
    const copy = formatBase(value.v.n, view.base, settings.wordSize || 0, { group: false });
    out.segments = [{ text, mono: true }];
    out.text = text;
    out.copy = copy;
    out.int = value.v.n;
    out.alternates.push({ label: formatNumber10(value.v, fmt), copy: value.v.n.toString(), kind: 'dec' });
    return out;
  }

  if (value.t === 'num' && view.format === 'frac') {
    const f = formatFraction(value.v, { maxDen: 10n ** 30n }) ?? fmtNum(value.v).text;
    out.segments = [{ text: f }];
    out.text = f;
    out.copy = f.replace('−', '-');
    out.alternates.push(...numberAlternates(value.v, fmt, lang, { skipFraction: true }));
    return out;
  }
  if (value.t === 'num' && view.format === 'percent') {
    const p = fmtNum(value.v.mul(Num.of(100)));
    out.segments = [{ parts: p.parts, unit: '%', glued: true }];
    out.text = `${p.text}%`;
    out.copy = `${p.copy}%`;
    out.approx = p.parts.approx;
    return out;
  }
  const notation = view.format === 'sci' || view.format === 'eng' ? { notation: view.format } : {};

  if (value.t === 'num') {
    const p = fmtNum(value.v, notation);
    out.segments = [{ parts: p.parts }];
    out.text = p.text;
    out.copy = p.copy;
    out.approx = p.parts.approx;
    if (value.v.isInt && value.v.exact) out.int = value.v.n;
    out.alternates.push(...numberAlternates(value.v, fmt, lang, { bases: meta.bases && settings.mode !== 'programmer', percent: meta.percent, wordSize: settings.wordSize }));
    return out;
  }

  // Величина
  if (view.mixed) {
    const segs = mixedSegments(value, view.mixed, fmt, lang);
    out.segments = segs.map((s) => ({ parts: s.parts, unit: s.unit, glued: s.glued }));
    out.text = segs.map((s) => joinParts(s.parts, fmt) + (s.glued ? '' : ' ') + s.unit).join(' ');
    out.copy = segs.map((s) => joinParts(s.parts, fmt, true) + (s.glued ? '' : ' ') + s.unit).join(' ');
    out.approx = segs.some((s) => s.parts.approx);
    return out;
  }
  const shown = value.v.div(unitsFactor(value.units));
  const p = fmtNum(shown, notation);
  const unit = unitsLabel(value.units, shown, lang);
  const glued = isGlued(value.units);
  out.segments = [{ parts: p.parts, unit, glued }];
  out.text = p.text + (glued ? '' : ' ') + unit;
  out.copy = p.copy + (glued ? '' : ' ') + unit;
  out.approx = p.parts.approx;
  out.alternates.push(...quantityAlternates(value, fmt, lang));
  const c = categoryOf(value.dims);
  out.category = c ? (lang === 'ru' ? c.ru : c.en) : null;
  return out;
}

function formatNumber10(n, fmt) { return joinParts(formatParts(n, fmt), fmt); }

function numberAlternates(n, fmt, lang, { skipFraction = false, bases = false, percent = false, wordSize = 0 } = {}) {
  const alts = [];
  const rep = skipFraction ? null : repeatingDecimal(n);
  if (rep) {
    // Дробь — только когда десятичная запись бесконечна: у 40.8 она лишняя.
    const fr = formatFraction(n);
    if (fr) {
      alts.push({ label: fr, copy: fr.replace('−', '-'), kind: 'fraction' });
      const mixed = formatFraction(n, { mixed: true });
      if (mixed && mixed !== fr) alts.push({ label: mixed, copy: mixed.replace('−', '-'), kind: 'mixed' });
    }
    if (rep.period.length <= 24) {
      alts.push({ label: `${rep.sign}${rep.int}${fmt.decimal}${rep.pre}(${rep.period})`, copy: `${rep.sign}${rep.int}.${rep.pre}(${rep.period})`, kind: 'repeating', rep });
    }
  }
  if (!n.isZero && !n.isInt && n.abs().cmp(ONE) < 0 && n.abs().exp10 >= -4) {
    const p = formatParts(n.mul(Num.of(100)), fmt);
    alts.push({ label: `${joinParts(p, fmt)}%`, copy: `${joinParts(p, fmt, true)}%`, kind: 'percent' });
  }
  if (n.isInt && n.exact && bases) {
    for (const base of [16, 2, 8]) {
      const label = formatBase(n.n, base, wordSize, { group: true });
      if (base === 2 && label.length > 90) continue;
      alts.push({ label, copy: formatBase(n.n, base, wordSize, { group: false }), kind: `base${base}` });
    }
  }
  // Крупное и мелкое — в другой записи.
  const parts = formatParts(n, fmt);
  if (parts.exp !== null) {
    const plainDigits = Math.abs(parts.exp);
    if (plainDigits <= 40) {
      const plain = formatParts(n, { ...fmt, notation: 'auto', precision: fmt.precision, maxExactDigits: 120 });
      if (plain.exp === null) alts.push({ label: joinParts(plain, fmt), copy: joinParts(plain, fmt, true), kind: 'plain' });
    }
  } else if (!n.isZero && (n.abs().exp10 >= 6 || n.abs().exp10 <= -4)) {
    const sci = formatParts(n, { ...fmt, notation: 'sci' });
    alts.push({ label: joinParts(sci, fmt), copy: joinParts(sci, fmt, true), kind: 'sci' });
  }
  return alts;
}

function quantityAlternates(value, fmt, lang) {
  const c = categoryOf(value.dims);
  if (!c || !COMMON[c.id]) return [];
  const current = unitsLabel(value.units, null, 'en');
  const out = [];
  for (const spec of COMMON[c.id]) {
    const list = parseUnitSpec(spec);
    if (!list || unitsLabel(list, null, 'en') === current) continue;
    let shown;
    if (c.id === 'temperature') {
      const converted = applyTarget(value, { kind: 'units', list }, {});
      shown = converted.value.v.div(list[0].unit.f);
    } else {
      shown = value.v.div(unitsFactor(list));
    }
    const mag = shown.abs();
    if (c.id !== 'temperature' && !mag.isZero && (mag.cmp(Num.parse('0.05')) < 0 || mag.cmp(Num.parse('1e6')) >= 0)) continue;
    const p = formatParts(shown, { ...fmt, precision: Math.min(fmt.precision, 8) });
    const unit = unitsLabel(list, shown, lang);
    const glued = isGlued(list);
    out.push({ label: joinParts(p, fmt) + (glued ? '' : ' ') + unit, copy: joinParts(p, fmt, true) + (glued ? '' : ' ') + unit, kind: 'unit', spec });
    if (out.length >= 4) break;
  }
  // Время — ещё и «1 h 30 min».
  if (c.id === 'time' && value.v.abs().cmp(Num.of(60)) > 0) {
    const units = ['year', 'day', 'h', 'min', 's'].map(findUnit);
    const segs = mixedSegments(value, units, fmt, lang, true);
    if (segs.length > 1) {
      out.unshift({ label: segs.map((s) => joinParts(s.parts, fmt) + ' ' + s.unit).join(' '), copy: segs.map((s) => joinParts(s.parts, fmt, true) + ' ' + s.unit).join(' '), kind: 'mixed' });
    }
  }
  return out;
}

/** 5.25 ft → [5 ft, 3 in]; dropZeros — пропускать нулевые части (для подсказок). */
function mixedSegments(value, units, fmt, lang, dropZeros = false) {
  let rest = value.v.abs();
  const negative = value.v.sign < 0;
  const segs = [];
  units.forEach((unit, i) => {
    const last = i === units.length - 1;
    let count = rest.div(unit.f);
    if (!last) count = count.floor();
    rest = rest.sub(count.mul(unit.f));
    if (dropZeros && count.isZero && !(last && !segs.length)) return;
    const shown = count;
    const parts = formatParts(negative && !segs.length ? shown.neg() : shown, { ...fmt, precision: last ? fmt.precision : 40 });
    const list = [{ unit, power: 1 }];
    segs.push({ parts, unit: unitsLabel(list, shown, lang), glued: isGlued(list) });
  });
  // Последняя часть после округления могла стать «60 min» — не страшно для подсказки.
  return segs;
}

// ---------------------------------------------------------------------------
// Сообщения об ошибках

const dimName = (dims, lang) => describeDims(dims, lang) || (lang === 'ru' ? 'величина' : 'quantity');

const MESSAGES = {
  divZero: () => ['Division by zero', 'Деление на ноль'],
  tooLarge: () => ['The result is too large to compute', 'Результат слишком велик'],
  badNumber: ({ text }) => [`“${text}” is not a number`, `«${text}» — не число`],
  badBaseDigits: ({ text, base }) => [`“${text}” is not a valid base-${base} number`, `«${text}» — неверное число в системе по основанию ${base}`],
  badDate: ({ text }) => [`${text} is not a real date`, `Даты ${text} не бывает`],
  badChar: ({ char }) => [`“${char}” can’t be used here`, `Символ «${char}» здесь не понять`],
  badRef: () => ['Write a tape line number after #, like #3', 'После # нужен номер строки ленты, например #3'],
  noRef: ({ n }) => [`There is no line #${n} on the tape`, `На ленте нет строки #${n}`],
  noAns: () => ['Nothing to use as ans yet — calculate something first', 'ans пока нет — сначала что-нибудь посчитайте'],
  incomplete: () => ['Keep typing…', 'Допишите выражение…'],
  incompleteTarget: () => ['Convert to what? Add a unit, like “to mi” or “to hex”', 'Во что перевести? Добавьте единицу, например «to mi» или «to hex»'],
  unexpectedParen: () => ['This “)” has no matching “(”', 'У этой «)» нет пары «(»'],
  expectedParen: ({ text }) => [`Expected “)” before “${text}”`, `Перед «${text}» не хватает «)»`],
  emptyParens: () => ['Empty parentheses — put a value inside', 'Пустые скобки — впишите значение'],
  unexpected: ({ text }) => [`Didn’t expect “${text}” here`, `«${text}» здесь не к месту`],
  unexpectedEquals: () => ['“=” only assigns a variable at the start, like x = 4. Press Enter to calculate.', '«=» только для переменной в начале: x = 4. Чтобы посчитать, нажмите Enter.'],
  misplacedWord: ({ word }) => [`“${word}” needs a value before it`, `Перед «${word}» нужно значение`],
  misplacedComma: () => ['Commas separate function arguments, like max(1, 2)', 'Запятые разделяют аргументы функции: max(1, 2)'],
  needArgument: ({ name }) => [`${name} needs a value, like ${name} 2 or ${name}(2)`, `${name} нужен аргумент: ${name} 2 или ${name}(2)`],
  argCount: ({ name, min, max, got }) => {
    const want = min === max ? `${min}` : max > 10 ? `${min} or more` : `${min}–${max}`;
    const wantRu = min === max ? `${min}` : max > 10 ? `от ${min}` : `${min}–${max}`;
    return [`${name} takes ${want} argument${min === 1 && max === 1 ? '' : 's'}, got ${got}`, `${name} принимает аргументов: ${wantRu}, а дано ${got}`];
  },
  unknownName: ({ name, suggestion }) => [
    `Unknown name “${name}”${suggestion ? ` — did you mean ${suggestion}?` : ''}`,
    `Неизвестное имя «${name}»${suggestion ? ` — может быть, ${suggestion}?` : ''}`],
  unknownUnit: ({ name, suggestion }) => [
    `Unknown unit “${name}”${suggestion ? ` — did you mean ${suggestion}?` : ''}`,
    `Неизвестная единица «${name}»${suggestion ? ` — может быть, ${suggestion}?` : ''}`],
  unknownTarget: ({ text }) => [`Can’t convert to “${text}”`, `Не перевести в «${text}»`],
  unitPower: () => ['A unit power must be a whole number, like m^2', 'Степень единицы — целое число, например m^2'],
  reservedName: ({ name }) => [`“${name}” is built in and can’t be a variable`, `«${name}» — встроенное имя, переменной быть не может`],
  sqrtNegative: () => ['Square root of a negative number isn’t real', 'Квадратного корня из отрицательного числа нет среди вещественных'],
  evenRootNegative: () => ['Even root of a negative number isn’t real', 'Корня чётной степени из отрицательного числа нет среди вещественных'],
  complexPower: () => ['A negative number to a fractional power isn’t real', 'Отрицательное число в дробной степени — не вещественное'],
  lnZero: () => ['The logarithm of zero is undefined', 'Логарифм нуля не определён'],
  lnNegative: () => ['The logarithm of a negative number isn’t real', 'Логарифма отрицательного числа нет среди вещественных'],
  logBase: () => ['A logarithm base must be positive and not 1', 'Основание логарифма — положительное и не 1'],
  tanUndefined: () => ['Tangent is undefined here (cos = 0)', 'Тангенс здесь не определён (cos = 0)'],
  asinRange: () => ['asin and acos take values from −1 to 1', 'asin и acos — только для значений от −1 до 1'],
  acoshRange: () => ['acosh takes values of 1 and more', 'acosh — только для значений от 1'],
  atanhRange: () => ['atanh takes values between −1 and 1', 'atanh — только для значений между −1 и 1'],
  factorialDomain: () => ['Factorial needs a whole number ≥ 0', 'Факториал — только у целых чисел ≥ 0'],
  intArgs: () => ['This needs whole numbers ≥ 0', 'Здесь нужны целые числа ≥ 0'],
  rootDegree: () => ['The root degree must be a positive whole number', 'Степень корня — целое положительное число'],
  needNumber: ({ fn }) => [`${fn || 'This'} needs a plain number, not a quantity with units`, `${fn || 'Здесь'} нужно число без единиц`],
  needInteger: ({ fn }) => [`${fn || 'This'} needs a whole number`, `${fn || 'Здесь'} нужно целое число`],
  needAngle: ({ fn }) => [`${fn} needs an angle or a number`, `${fn} нужен угол или число`],
  dimMismatch: ({ a, b, op }) => [`Can’t ${op === '+' ? 'add' : 'subtract'} ${dimName(b, 'en').toLowerCase()} ${op === '+' ? 'to' : 'from'} ${dimName(a, 'en').toLowerCase()}`, `${op === '+' ? 'Сложить' : 'Вычесть'} ${dimName(a, 'ru').toLowerCase()} и ${dimName(b, 'ru').toLowerCase()} нельзя`],
  numPlusUnit: (args) => [`A plain number can’t be added to a ${dimName(args.dims, 'en').toLowerCase()} — give it a unit too (${args.unit})`, `К величине (${dimName(args.dims, 'ru').toLowerCase()}) нельзя прибавить просто число — укажите единицу (${args.unit})`],
  convertMismatch: ({ a, b }) => [`Can’t convert ${dimName(a, 'en').toLowerCase()} to ${dimName(b, 'en').toLowerCase()}`, `${dimName(a, 'ru')} не переводится в ${dimName(b, 'ru').toLowerCase()}`],
  nothingToConvert: () => ['Nothing to convert: add a unit, like 5 km to mi', 'Нечего переводить: укажите единицу, например 5 km to mi'],
  baseNeedsInteger: () => ['Only whole numbers convert to hex, bin or oct', 'В hex, bin и oct переводятся только целые числа'],
  fractionNeedsExact: () => ['This value has no exact fraction', 'У этого значения нет точной дроби'],
  percentNumber: () => ['A percentage needs a plain number', 'Процент — только от числа'],
  bitwiseInt: ({ op }) => [`Bitwise ${op === '~' ? 'not' : op} needs whole numbers`, `Битовая операция ${op === '~' ? 'not' : op} — только для целых чисел`],
  negativeShift: () => ['A shift amount can’t be negative', 'Сдвиг не может быть отрицательным'],
  modUnits: () => ['mod needs numbers or matching units', 'mod — для чисел или одинаковых величин'],
  compareMismatch: () => ['Can’t compare values of different kinds', 'Нельзя сравнить значения разных видов'],
  unitExponent: () => ['An exponent must be a plain number', 'Показатель степени — число без единиц'],
  unitFractionalPower: () => ['Units can only be raised to whole powers', 'Единицы возводятся только в целую степень'],
  sqrtUnits: () => ['The square root of these units isn’t a unit', 'Корень из этих единиц — не единица'],
  addDates: () => ['Two dates can’t be added — subtract them to get the days between', 'Даты не складываются — вычтите их, чтобы узнать число дней'],
  subFromDate: () => ['A date can’t be subtracted from a duration', 'Дату нельзя вычесть из промежутка'],
  dateShift: () => ['Add a duration to a date, like today + 90 days', 'К дате прибавляется срок: today + 90 days'],
  dateDays: () => ['Add whole days to a date', 'К дате прибавляются целые дни'],
  dateArithmetic: () => ['Dates can only be shifted by a duration or subtracted', 'Даты можно только сдвигать на срок и вычитать'],
  dateNotNumber: () => ['This needs a number, not a date', 'Здесь нужно число, а не дата'],
  dateConvert: () => ['A date doesn’t convert to units — subtract dates to get a duration', 'Дата не переводится в единицы — вычтите даты, чтобы получить срок'],
  negDate: () => ['A date can’t be negative', 'Дата не бывает отрицательной'],
};

export function errorMessage(error, lang = 'en') {
  const make = MESSAGES[error.code];
  if (!make) return lang === 'ru' ? 'Не удалось посчитать' : 'Can’t calculate this';
  const [en, ru] = make(error.args || {}, lang);
  return lang === 'ru' ? ru : en;
}

/** Подпись категории для показа рядом с результатом («Length», «Скорость»). */
export function categoryLabel(value, lang = 'en') {
  if (value?.t !== 'qty') return null;
  return describeDims(value.dims, lang);
}

export { superscript };

// ---------------------------------------------------------------------------
// Сохранение ленты и переменных (localStorage): значение ↔ JSON.

export function serializeValue(v) {
  if (!v) return null;
  if (v.t === 'date') return { t: 'date', days: v.days };
  const out = { t: v.t, n: v.v.n.toString(), d: v.v.d.toString(), x: v.v.exact };
  if (v.t === 'qty') {
    out.dims = v.dims;
    out.units = v.units.map((u) => ({ s: u.unit.sym, p: u.power, ru: u.unit.lang === 'ru' ? u.unit.ru : undefined }));
  }
  return out;
}

export function deserializeValue(o) {
  if (!o || typeof o !== 'object') return null;
  if (o.t === 'date' && Number.isFinite(o.days)) return dateValue(o.days);
  if (o.t !== 'num' && o.t !== 'qty') return null;
  const v = new Num(BigInt(o.n), BigInt(o.d), !!o.x);
  if (o.t === 'num') return num(v);
  const units = [];
  for (const u of o.units || []) {
    const unit = (u.ru && findUnit(u.ru)) || findUnit(u.s);
    if (!unit) return null;
    units.push({ unit, power: u.p });
  }
  return qty(v, o.dims || unitsDims(units), units);
}
