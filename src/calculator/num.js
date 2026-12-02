// Числа калькулятора — точные дроби на BigInt, а не double: 0.1 + 0.2 здесь
// ровно 3/10, 1/3 × 3 — ровно 1, 30! — все 33 цифры. Корни, логарифмы и
// тригонометрия точными быть не могут: их считаем в фиксированной точке на
// BigInt с запасом цифр (WORK) и помечаем результат как приближённый (exact =
// false). Приближённое число хранится той же дробью, но со знаменателем-степенью
// десяти и не больше WORK значащих цифр — иначе знаменатели росли бы с каждой
// операцией.

export const WORK = 64;          // значащих цифр у приближённых значений
const GUARD = 12;                // лишние цифры во внутренних рядах
const EXACT_BITS = 60000;        // точная дробь крупнее — переводим в приближённую
const MAX_EXP10 = 100000;        // |порядок| результата: дальше — «слишком велико»

export class CalcError extends Error {
  /** code — ключ сообщения (messages.js), args — подстановки; pos/end — место во вводе. */
  constructor(code, args = {}, pos = null, end = null) {
    super(code);
    this.code = code;
    this.args = args;
    this.pos = pos;
    this.end = end;
  }
}

const abs = (x) => (x < 0n ? -x : x);
function gcd(a, b) {
  a = abs(a); b = abs(b);
  while (b) [a, b] = [b, a % b];
  return a;
}
export const bigGcd = gcd;
const pow10cache = [];
export function pow10(k) {
  if (k < 300) return pow10cache[k] ??= 10n ** BigInt(k);
  return 10n ** BigInt(k);
}
export const digitsOf = (x) => (x === 0n ? 1 : abs(x).toString().length);
const bitsOf = (x) => (x === 0n ? 0 : abs(x).toString(2).length);

/** Деление с округлением к ближайшему (половина — от нуля). b > 0. */
function divRound(a, b) {
  const q = a / b;
  const r = a % b;
  if (2n * abs(r) >= b) return q + (a < 0n ? -1n : 1n);
  return q;
}

/** floor(log10(n/d)) для n, d > 0. */
function floorLog10(n, d) {
  let k = digitsOf(n) - digitsOf(d);
  if (k >= 0) { if (n < d * pow10(k)) k -= 1; } else if (n * pow10(-k) < d) k -= 1;
  return k;
}

export class Num {
  constructor(n, d = 1n, exact = true) {
    if (d === 0n) throw new CalcError('divZero');
    if (d < 0n) { n = -n; d = -d; }
    const g = gcd(n, d);
    if (g > 1n) { n /= g; d /= g; }
    this.n = n;
    this.d = d;
    this.exact = exact;
  }

  static of(value) {
    if (value instanceof Num) return value;
    if (typeof value === 'bigint') return new Num(value);
    if (Number.isInteger(value)) return new Num(BigInt(value));
    return Num.parse(String(value));
  }

  /** Десятичная запись «12.5», «.5», «1e-3» → точная дробь. */
  static parse(text) {
    const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text.replace(/[_\s]/g, ''));
    if (!m || (!m[2] && !m[3])) throw new CalcError('badNumber', { text });
    const frac = m[3] || '';
    let n = BigInt((m[2] || '0') + frac);
    let d = pow10(frac.length);
    const e = m[4] ? parseInt(m[4], 10) : 0;
    if (Math.abs(e) > MAX_EXP10) throw new CalcError('tooLarge');
    if (e > 0) n *= pow10(e); else if (e < 0) d *= pow10(-e);
    return new Num(m[1] === '-' ? -n : n, d);
  }

  /** Приближённое значение n/d: не больше WORK значащих цифр. */
  static approx(n, d = 1n) {
    if (d < 0n) { n = -n; d = -d; }
    if (n === 0n) return new Num(0n, 1n, false);
    const sign = n < 0n ? -1n : 1n;
    const an = abs(n);
    const e = floorLog10(an, d);
    if (e > MAX_EXP10) throw new CalcError('tooLarge');
    if (e < -MAX_EXP10) return new Num(0n, 1n, false);
    const shift = WORK - 1 - e;
    const m = shift >= 0 ? divRound(an * pow10(shift), d) : divRound(an, d * pow10(-shift));
    return shift >= 0 ? new Num(sign * m, pow10(shift), false) : new Num(sign * m * pow10(-shift), 1n, false);
  }

  static make(n, d, exact) {
    if (!exact) return Num.approx(n, d);
    const num = new Num(n, d, true);
    // Точная дробь не растёт без меры: 1.1^5000 точно никому не нужно.
    const limit = num.d === 1n ? EXACT_BITS * 2 : EXACT_BITS;
    if (bitsOf(num.n) + bitsOf(num.d) > limit) return Num.approx(num.n, num.d);
    return num;
  }

  get isZero() { return this.n === 0n; }
  get isInt() { return this.d === 1n; }
  get sign() { return this.n < 0n ? -1 : this.n > 0n ? 1 : 0; }
  neg() { return new Num(-this.n, this.d, this.exact); }
  abs() { return this.n < 0n ? this.neg() : this; }
  approx() { return this.exact ? Num.approx(this.n, this.d) : this; }

  add(b) {
    const n = this.n * b.d + b.n * this.d;
    const d = this.d * b.d;
    if (this.exact && b.exact) return Num.make(n, d, true);
    // Вычитание почти равных приближённых чисел оставляет шум последних цифр:
    // sqrt(2)^2 − 2 должно быть 0, а не 1e-63.
    if (n !== 0n) {
      const big = this.cmpAbs(b) >= 0 ? this : b;
      const mag = floorLog10(abs(big.n), big.d);
      const res = floorLog10(abs(n), d);
      if (res < mag - (WORK - GUARD)) return new Num(0n, 1n, false);
    }
    return Num.approx(n, d);
  }
  sub(b) { return this.add(b.neg()); }
  mul(b) { return Num.make(this.n * b.n, this.d * b.d, this.exact && b.exact); }
  div(b) {
    if (b.n === 0n) throw new CalcError('divZero');
    return Num.make(this.n * b.d, this.d * b.n, this.exact && b.exact);
  }
  inv() { return Num.of(1).div(this); }
  cmp(b) {
    const l = this.n * b.d;
    const r = b.n * this.d;
    return l < r ? -1 : l > r ? 1 : 0;
  }
  cmpAbs(b) { return this.abs().cmp(b.abs()); }
  eq(b) { return this.cmp(b) === 0; }

  /** Отбрасывание дробной части к −∞ / к нулю. */
  floor() {
    let q = this.n / this.d;
    if (this.n < 0n && q * this.d !== this.n) q -= 1n;
    return new Num(q, 1n, this.exact);
  }
  trunc() { return new Num(this.n / this.d, 1n, this.exact); }
  ceil() { return this.neg().floor().neg(); }
  /** Округление до places знаков после запятой, половина — от нуля. */
  round(places = 0) {
    const s = pow10(Math.max(0, places));
    return new Num(divRound(this.n * s, this.d), s, this.exact);
  }

  /** Остаток с знаком делителя (как mod в математике): −7 mod 3 = 2. */
  mod(b) {
    if (b.n === 0n) throw new CalcError('divZero');
    return this.sub(b.mul(this.div(b).floor()));
  }

  toBigInt() { return this.n / this.d; }
  toNumber() {
    // Через строку: Number(n)/Number(d) переполнился бы у длинных дробей.
    if (this.isZero) return 0;
    const e = floorLog10(abs(this.n), this.d);
    const shift = 17 - e;
    const m = shift >= 0 ? divRound(this.n * pow10(shift), this.d) : divRound(this.n, this.d * pow10(-shift));
    return Number(`${m}e${-shift}`);
  }
  /** floor(log10|x|) — порядок числа. */
  get exp10() { return this.isZero ? 0 : floorLog10(abs(this.n), this.d); }
}

export const ZERO = Num.of(0);
export const ONE = Num.of(1);
const TWO = Num.of(2);

// ---------------------------------------------------------------------------
// Фиксированная точка: целое F означает F / 10^p. Все ряды считаются на p =
// WORK + GUARD цифрах, а результат округляется до WORK.

const P = WORK + GUARD;

function isqrt(n) {
  if (n < 0n) throw new Error('isqrt of negative');
  if (n < 2n) return n;
  let x = 1n << BigInt(Math.ceil(bitsOf(n) / 2));
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/** Целый корень k-й степени (floor). */
function iroot(n, k) {
  if (n < 2n || k === 1n) return n;
  const kn = Number(k);
  let x = 1n << BigInt(Math.ceil(bitsOf(n) / kn) + 1);
  for (;;) {
    const y = ((k - 1n) * x + n / x ** (k - 1n)) / k;
    if (y >= x) break;
    x = y;
  }
  while (x ** k > n) x -= 1n;
  while ((x + 1n) ** k <= n) x += 1n;
  return x;
}

const toFixed = (x, p = P) => divRound(x.n * pow10(p), x.d);
const fromFixed = (f, p = P) => Num.approx(f, pow10(p));

/** atan(1/x) для целого x ≥ 2 — для формулы Мэчина. */
function atanInv(x, p) {
  const one = pow10(p);
  const xx = x * x;
  let term = one / x;
  let sum = term;
  for (let k = 1n; term !== 0n; k += 1n) {
    term /= xx;
    const t = term / (2n * k + 1n);
    sum += k % 2n ? -t : t;
  }
  return sum;
}

/** atanh(1/x) для целого x ≥ 2. */
function atanhInv(x, p) {
  const one = pow10(p);
  const xx = x * x;
  let term = one / x;
  let sum = term;
  for (let k = 1n; term !== 0n; k += 1n) {
    term /= xx;
    sum += term / (2n * k + 1n);
  }
  return sum;
}

const piCache = new Map();
function piFixed(p) {
  if (!piCache.has(p)) {
    const q = p + 5;
    piCache.set(p, (16n * atanInv(5n, q) - 4n * atanInv(239n, q)) / 100000n);
  }
  return piCache.get(p);
}
const ln2Cache = new Map();
function ln2Fixed(p) {
  if (!ln2Cache.has(p)) ln2Cache.set(p, 2n * atanhInv(3n, p));
  return ln2Cache.get(p);
}

export const PI = () => fromFixed(piFixed(P));
export const E = () => expNum(ONE);
export const PHI = () => ONE.add(sqrtNum(Num.of(5))).div(TWO);

/** e^x в фиксированной точке, |x| ≲ 1 (после сведения через ln 2). */
function expSmall(x, p) {
  const one = pow10(p);
  // Делим аргумент на 2^8 и возводим результат в квадрат 8 раз: ряд сходится быстрее.
  const halvings = 8;
  let r = x >> BigInt(halvings);
  let term = one;
  let sum = one;
  for (let k = 1n; term !== 0n; k += 1n) {
    term = (term * r) / one / k;
    sum += term;
  }
  for (let i = 0; i < halvings; i++) sum = (sum * sum) / one;
  return sum;
}

export function expNum(x) {
  if (x.isZero) return x.exact ? ONE : ONE.approx();
  const approxLog10 = x.toNumber() / Math.LN10;
  if (approxLog10 > MAX_EXP10) throw new CalcError('tooLarge');
  if (approxLog10 < -MAX_EXP10) return new Num(0n, 1n, false);
  const p = P + 4;
  const one = pow10(p);
  const xf = toFixed(x, p);
  const ln2 = ln2Fixed(p);
  const k = divRound(xf, ln2);
  const r = xf - k * ln2;
  const er = expSmall(r, p);
  return k >= 0n ? Num.approx(er * (1n << k), one) : Num.approx(er, one << -k);
}

export function lnNum(x) {
  if (x.sign <= 0) throw new CalcError(x.isZero ? 'lnZero' : 'lnNegative');
  if (x.exact && x.n === 1n && x.d === 1n) return ZERO;
  const p = P + 4;
  const one = pow10(p);
  // x = y · 2^k, y ∈ [0.5, 2): ln x = ln y + k ln 2, а ln y = 2 atanh((y−1)/(y+1)).
  const k = bitsOf(x.n) - bitsOf(x.d);
  const yn = k >= 0 ? x.n : x.n << BigInt(-k);
  const yd = k >= 0 ? x.d << BigInt(k) : x.d;
  const z = divRound((yn - yd) * one, yn + yd);
  const zz = (z * z) / one;
  let term = z;
  let sum = z;
  for (let i = 1n; term !== 0n; i += 1n) {
    term = (term * zz) / one;
    sum += term / (2n * i + 1n);
  }
  return Num.approx(2n * sum + BigInt(k) * ln2Fixed(p), one);
}

/** Корень: точный, если число — квадрат точной дроби. */
export function sqrtNum(x) {
  if (x.sign < 0) throw new CalcError('sqrtNegative');
  if (x.isZero) return x;
  if (x.exact) {
    const rn = isqrt(x.n);
    const rd = isqrt(x.d);
    if (rn * rn === x.n && rd * rd === x.d) return new Num(rn, rd);
  }
  // sqrt(n/d) = sqrt(n·d)/d, считаем с 2·P цифрами под корнем.
  const p = P;
  const scaled = (x.n * pow10(2 * p)) / x.d;
  return Num.approx(isqrt(scaled), pow10(p));
}

/** Корень степени k (целое ≥ 2); у отрицательного — только нечётной степени. */
export function rootNum(x, k) {
  if (k === 2n) return sqrtNum(x);
  if (x.sign < 0) {
    if (k % 2n === 0n) throw new CalcError('evenRootNegative');
    return rootNum(x.neg(), k).neg();
  }
  if (x.isZero) return x;
  if (x.exact) {
    const rn = iroot(x.n, k);
    const rd = iroot(x.d, k);
    if (rn ** k === x.n && rd ** k === x.d) return new Num(rn, rd);
  }
  return expNum(lnNum(x).div(new Num(k)));
}

export function powNum(a, b) {
  if (b.isZero) return a.exact && b.exact ? ONE : ONE.approx();
  if (a.isZero) {
    if (b.sign < 0) throw new CalcError('divZero');
    return a;
  }
  // Порядок результата заранее: 2^10^9 не должно вешать вкладку.
  const estimate = b.toNumber() * Math.log10(Math.abs(a.toNumber()) || Number.MIN_VALUE);
  if (Number.isFinite(estimate) && estimate > MAX_EXP10) throw new CalcError('tooLarge');
  if (b.isInt && b.exact) {
    const k = b.n;
    if (estimate < -MAX_EXP10) return new Num(0n, 1n, false);
    const ak = abs(k);
    // Точная степень, пока она разумного размера; иначе — приближённо.
    const size = Number(ak) * (bitsOf(a.n) + bitsOf(a.d));
    if (size <= EXACT_BITS * 2 || !a.exact) {
      let base = a;
      if (!a.exact && size > EXACT_BITS) base = a.approx();
      let result = new Num(base.n ** ak, base.d ** ak, base.exact);
      if (!base.exact) result = Num.approx(result.n, result.d);
      return k < 0n ? result.inv() : result;
    }
  }
  if (b.exact && !b.isInt && b.d <= 1000n) {
    // a^(p/q) = (a^(1/q))^p — точно, когда корень извлекается: 8^(1/3) = 2.
    if (a.sign < 0 && b.d % 2n === 0n) throw new CalcError('complexPower');
    const root = rootNum(a, b.d);
    return powNum(root, new Num(b.n));
  }
  if (a.sign < 0) {
    if (b.isInt) {
      const r = expNum(lnNum(a.neg()).mul(b));
      return b.n % 2n ? r.neg() : r;
    }
    throw new CalcError('complexPower');
  }
  return expNum(lnNum(a).mul(b));
}

/** Сведение угла (рад) к (−π, π] с запасом цифр под величину аргумента. */
function reduceAngle(x) {
  const extra = Math.max(0, x.exp10) + 4;
  const p = P + extra;
  const twoPi = 2n * piFixed(p);
  let f = toFixed(x, p);
  f %= twoPi;
  if (f > twoPi / 2n) f -= twoPi;
  if (f < -twoPi / 2n) f += twoPi;
  // Обратно к точности P.
  return { f: divRound(f, pow10(extra)), p: P };
}

function sinCosFixed(f, p) {
  const one = pow10(p);
  const ff = (f * f) / one;
  let term = f;
  let sin = f;
  for (let k = 1n; term !== 0n; k += 1n) {
    term = -(term * ff) / one / ((2n * k) * (2n * k + 1n));
    sin += term;
  }
  term = one;
  let cos = one;
  for (let k = 1n; term !== 0n; k += 1n) {
    term = -(term * ff) / one / ((2n * k - 1n) * (2n * k));
    cos += term;
  }
  return { sin, cos };
}

// Шум последних цифр у sin π, cos π/2: такое значение — ноль.
const NOISE = (p) => pow10(p - WORK + GUARD / 2);
function snap(f, p) { return abs(f) < NOISE(p) ? 0n : f; }

export function sinNum(x) {
  if (x.isZero) return x;
  const { f, p } = reduceAngle(x);
  return fromFixed(snap(sinCosFixed(f, p).sin, p), p);
}
export function cosNum(x) {
  if (x.isZero) return ONE;
  const { f, p } = reduceAngle(x);
  return fromFixed(snap(sinCosFixed(f, p).cos, p), p);
}
export function tanNum(x) {
  if (x.isZero) return x;
  const { f, p } = reduceAngle(x);
  const { sin, cos } = sinCosFixed(f, p);
  if (snap(cos, p) === 0n) throw new CalcError('tanUndefined');
  return Num.approx(snap(sin, p), cos);
}

function atanFixed(f, p) {
  const one = pow10(p);
  let sign = 1n;
  if (f < 0n) { sign = -1n; f = -f; }
  let offset = 0n;
  if (f > one) { offset = piFixed(p) / 2n; f = (one * one) / f; }
  // atan x = 2 atan(x / (1 + sqrt(1 + x²))) — дважды, чтобы ряд сходился быстро.
  let doublings = 0n;
  while (f > one / 8n) {
    f = (f * one) / (one + isqrt(one * one + f * f));
    doublings += 1n;
  }
  const ff = (f * f) / one;
  let term = f;
  let sum = f;
  for (let k = 1n; term !== 0n; k += 1n) {
    term = -(term * ff) / one;
    sum += term / (2n * k + 1n);
  }
  sum <<= doublings;
  return sign * (offset ? offset - sum : sum);
}

export function atanNum(x) {
  if (x.isZero) return x;
  return fromFixed(atanFixed(toFixed(x), P));
}
export function atan2Num(y, x) {
  if (x.isZero && y.isZero) return ZERO;
  const pi = piFixed(P);
  if (x.isZero) return fromFixed(y.sign > 0 ? pi / 2n : -pi / 2n);
  const a = atanFixed(toFixed(y.div(x)), P);
  if (x.sign > 0) return fromFixed(a);
  return fromFixed(y.sign >= 0 ? a + pi : a - pi);
}
export function asinNum(x) {
  if (x.cmpAbs(ONE) > 0) throw new CalcError('asinRange');
  if (x.isZero) return x;
  if (x.abs().eq(ONE)) return fromFixed((piFixed(P) / 2n) * BigInt(x.sign));
  return atanNum(x.div(sqrtNum(ONE.sub(x.mul(x)))));
}
export function acosNum(x) {
  if (x.cmpAbs(ONE) > 0) throw new CalcError('asinRange');
  if (x.exact && x.eq(ONE)) return ZERO;
  return fromFixed(piFixed(P) / 2n).sub(asinNum(x));
}

export function sinhNum(x) { const e = expNum(x); return e.sub(e.inv()).div(TWO); }
export function coshNum(x) { const e = expNum(x); return e.add(e.inv()).div(TWO); }
export function tanhNum(x) {
  if (x.exp10 > 3) return x.sign > 0 ? ONE.approx() : ONE.neg().approx();
  const e2 = expNum(x.mul(TWO));
  return e2.sub(ONE).div(e2.add(ONE));
}
export function asinhNum(x) { return lnNum(x.add(sqrtNum(x.mul(x).add(ONE)))); }
export function acoshNum(x) {
  if (x.cmp(ONE) < 0) throw new CalcError('acoshRange');
  return lnNum(x.add(sqrtNum(x.mul(x).sub(ONE))));
}
export function atanhNum(x) {
  if (x.cmpAbs(ONE) >= 0) throw new CalcError('atanhRange');
  return lnNum(ONE.add(x).div(ONE.sub(x))).div(TWO);
}

export function factorialNum(x) {
  if (!x.isInt || x.sign < 0) throw new CalcError('factorialDomain');
  if (x.n > 5000n) throw new CalcError('tooLarge');
  let r = 1n;
  for (let i = 2n; i <= x.n; i++) r *= i;
  return new Num(r, 1n, x.exact);
}

export function binomial(n, k) {
  if (!n.isInt || !k.isInt || n.sign < 0 || k.sign < 0) throw new CalcError('intArgs');
  if (k.n > n.n) return ZERO;
  if (n.n > 100000n) throw new CalcError('tooLarge');
  let kk = k.n < n.n - k.n ? k.n : n.n - k.n;
  let r = 1n;
  for (let i = 1n; i <= kk; i++) r = (r * (n.n - kk + i)) / i;
  return new Num(r);
}
export function permutations(n, k) {
  if (!n.isInt || !k.isInt || n.sign < 0 || k.sign < 0) throw new CalcError('intArgs');
  if (k.n > n.n) return ZERO;
  if (n.n > 100000n) throw new CalcError('tooLarge');
  let r = 1n;
  for (let i = n.n - k.n + 1n; i <= n.n; i++) r *= i;
  return new Num(r);
}
