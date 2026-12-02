// Тесты движка калькулятора (src/calculator): node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calculate, present, errorMessage, tokenize, highlightTokens, unclosedParens } from '../src/calculator/engine.js';
import { Num } from '../src/calculator/num.js';
import { formatNumber, formatParts, formatBase, formatFraction, repeatingDecimal, wrapWord } from '../src/calculator/format.js';

const NOW = '2026-12-02T12:00:00';

/** Строка результата как в интерфейсе (с разрядами, «−»). */
function show(input, { ctx = {}, settings = {}, lang = 'en' } = {}) {
  const r = calculate(input, { now: NOW, ...ctx });
  if (!r.ok) throw new Error(`${input}: ${r.error ? errorMessage(r.error) : 'empty'}`);
  return present(r, { now: NOW, ...settings }, lang).text;
}
/** Строка для буфера обмена. */
const copy = (input, ctx = {}, settings = {}) => present(calculate(input, { now: NOW, ...ctx }), settings).copy;
function fails(input, code, ctx = {}) {
  const r = calculate(input, { now: NOW, ...ctx });
  assert.equal(r.ok, false, `${input} should fail`);
  assert.equal(r.error.code, code, `${input}: ${r.error.code}`);
  return r.error;
}

test('exact decimals: no binary floating point artifacts', () => {
  assert.equal(show('0.1 + 0.2'), '0.3');
  assert.equal(show('0.1 * 3'), '0.3');
  assert.equal(show('1.1 * 1.1'), '1.21');
  assert.equal(show('1/3 * 3'), '1');
  assert.equal(show('1/3 + 1/6'), '0.5');
  assert.equal(show('0.3 - 0.1'), '0.2');
  assert.equal(show('100 * 1.15'), '115');
  assert.equal(show('2^100'), '1,267,650,600,228,229,401,496,703,205,376');
  assert.equal(show('30!'), '265,252,859,812,191,058,636,308,480,000,000');
  assert.equal(show('9007199254740993 + 0'), '9,007,199,254,740,993');
});

test('operator precedence and associativity', () => {
  assert.equal(show('2 + 3 * 4'), '14');
  assert.equal(show('(2 + 3) * 4'), '20');
  assert.equal(show('(3+4)^2'), '49');
  assert.equal(show('2^3^2'), '512');
  assert.equal(show('-2^2'), '−4');
  assert.equal(show('2^-1'), '0.5');
  assert.equal(show('10 - 4 - 3'), '3');
  assert.equal(show('64 / 4 / 2'), '8');
  assert.equal(show('7 mod 3'), '1');
  assert.equal(show('-7 mod 3'), '2');
  assert.equal(show('7 % 3'), '1');
  assert.equal(show('3!'), '6');
  assert.equal(show('2 × 3 ÷ 4 − 1'), '0.5');
  assert.equal(show('2 ** 10'), '1,024');
});

test('implicit multiplication binds tighter than division', () => {
  assert.equal(show('2(3 + 4)'), '14');
  assert.equal(show('(1 + 1)(2 + 2)'), '8');
  assert.equal(show('x^2 + 2x', { ctx: { vars: new Map([['x', { t: 'num', v: Num.of(3) }]]) } }), '15');
  assert.equal(show('6/2(1+2)'), '1');
  assert.equal(show('2 pi', { settings: { precision: 6 } }), '6.28319');
});

test('percentages', () => {
  assert.equal(show('12% of 340'), '40.8');
  assert.equal(show('12% от 340'), '40.8');
  assert.equal(show('340 + 12%'), '380.8');
  assert.equal(show('340 - 15%'), '289');
  assert.equal(show('20% off 80'), '64');
  assert.equal(show('50%'), '0.5');
  assert.equal(show('0.125 to %'), '12.5%');
});

test('functions with and without parentheses', () => {
  assert.equal(show('sqrt 16'), '4');
  assert.equal(show('sqrt 2', { settings: { precision: 10 } }), '1.414213562');
  assert.equal(show('√9 + 1'), '4');
  assert.equal(show('sqrt(16) + 9'), '13');
  assert.equal(show('cbrt 27'), '3');
  assert.equal(show('8^(1/3)'), '2');
  assert.equal(show('(-8)^(1/3)'), '−2');
  assert.equal(show('root(32, 5)'), '2');
  assert.equal(show('log 1000'), '3');
  assert.equal(show('log(8, 2)'), '3');
  assert.equal(show('log2 1024'), '10');
  assert.equal(show('ln e'), '1');
  assert.equal(show('exp 0'), '1');
  assert.equal(show('abs(-4.5)'), '4.5');
  assert.equal(show('round(2.555, 2)'), '2.56');
  assert.equal(show('floor(-2.5)'), '−3');
  assert.equal(show('ceil(2.1)'), '3');
  assert.equal(show('min(3, 1, 2)'), '1');
  assert.equal(show('max(3; 7; 2)'), '7');
  assert.equal(show('avg(1, 2, 3, 4)'), '2.5');
  assert.equal(show('gcd(12, 18)'), '6');
  assert.equal(show('lcm(4, 6)'), '12');
  assert.equal(show('nCr(5, 2)'), '10');
  assert.equal(show('nPr(5, 2)'), '20');
  assert.equal(show('hypot(3, 4)'), '5');
  assert.equal(show('pi', { settings: { precision: 20 } }), '3.1415926535897932385');
  assert.equal(show('e', { settings: { precision: 20 } }), '2.7182818284590452354');
});

test('trigonometry respects the angle mode and degree marks', () => {
  assert.equal(show('sin 30°'), '0.5');
  assert.equal(show('sin 30'), '0.5');
  assert.equal(show('cos 60'), '0.5');
  assert.equal(show('tan 45'), '1');
  assert.equal(show('sin 90°', { ctx: { angle: 'rad' } }), '1');
  assert.equal(show('sin(pi/6)', { ctx: { angle: 'rad' } }), '0.5');
  assert.equal(show('cos(pi)', { ctx: { angle: 'rad' } }), '−1');
  assert.equal(show('sin(pi)', { ctx: { angle: 'rad' } }), '0');
  assert.equal(show('asin(0.5)'), '30°');
  assert.equal(show('acos(-1)'), '180°');
  assert.equal(show('atan(1) to rad', { settings: { precision: 8 } }), '0.78539816 rad');
  assert.equal(show('pi rad to deg'), '180°');
  assert.equal(show('sin(30°)^2 + cos(30°)^2'), '1');
  fails('tan 90', 'tanUndefined');
  fails('asin 2', 'asinRange');
});

test('approximate values are marked, exact ones are not', () => {
  const p = (s) => present(calculate(s));
  assert.equal(p('1/3').approx, true);
  assert.equal(p('1/4').approx, false);
  assert.equal(p('sqrt 2').approx, true);
  assert.equal(p('sqrt 16').approx, false);
  assert.equal(p('sqrt(2)^2').approx, false);
  assert.equal(show('sqrt(2)^2 - 2'), '0');
});

test('alternative forms: fractions and repeating decimals', () => {
  const alts = present(calculate('1/7')).alternates.map((a) => a.label);
  assert.ok(alts.includes('1/7'));
  assert.ok(alts.includes('0.(142857)'));
  const mixed = present(calculate('7/3')).alternates.map((a) => a.label);
  assert.ok(mixed.includes('2 1/3'));
  assert.equal(show('0.75 to fraction'), '3/4');
  assert.equal(show('1/6 + 1/6 to frac'), '1/3');
});

test('unit conversion', () => {
  assert.equal(show('5 km to mi', { settings: { precision: 6 } }), '3.10686 mi');
  assert.equal(show('5 km in m'), '5,000 m');
  assert.equal(show('1 mi to km'), '1.609344 km');
  assert.equal(show('12 in in cm'), '30.48 cm');
  assert.equal(show('5 ft 3 in to cm'), '160.02 cm');
  assert.equal(show('5.25 ft to ft in'), '5 ft 3 in');
  assert.equal(show('100 °F to °C', { settings: { precision: 6 } }), '37.7778 °C');
  assert.equal(show('30 C to F'), '86 °F');
  assert.equal(show('0 °C to K'), '273.15 K');
  assert.equal(show('-40 °C to °F'), '−40 °F');
  assert.equal(show('20 °C + 5 °C'), '25 °C');
  assert.equal(show('10 kg to lb', { settings: { precision: 6 } }), '22.0462 lb');
  assert.equal(show('1 acre to m2'), '4,046.8564224 m²');
  assert.equal(show('2 m * 3 m'), '6 m²');
  assert.equal(show('1 L to cm^3'), '1,000 cm³');
  assert.equal(show('3 cups to mL'), '709.7647095 mL');
  assert.equal(show('60 km / 2 h'), '30 km/h');
  assert.equal(show('100 km/h to m/s', { settings: { precision: 6 } }), '27.7778 m/s');
  assert.equal(show('60 mph to km/h'), '96.56064 km/h');
  assert.equal(show('9.8 m/s^2 * 2 s'), '19.6 m/s');
  assert.equal(show('90 min to h'), '1.5 h');
  assert.equal(show('1 h 30 min to min'), '90 min');
  assert.equal(show('3 days to h'), '72 h');
  assert.equal(show('2 weeks'), '2 weeks');
  assert.equal(show('1 GiB to MiB'), '1,024 MiB');
  assert.equal(show('1 GB to MB'), '1,000 MB');
  assert.equal(show('1 GB / 100 Mbps to s'), '80 s');
  assert.equal(show('32 GB / 4 MB/s to min', { settings: { precision: 6 } }), '133.333 min');
  assert.equal(show('1 byte to bits'), '8 bit');
  assert.equal(show('180° to rad', { settings: { precision: 6 } }), '3.14159 rad');
  assert.equal(show('1 turn to deg'), '360°');
  assert.equal(show('1 kWh to J'), '3,600,000 J');
  assert.equal(show('1 atm to kPa'), '101.325 kPa');
  assert.equal(show('10 km / 2 km'), '5');
  assert.equal(show('sqrt(16 m^2)'), '4 m');
  assert.equal(show('5 км в милях', { settings: { precision: 4 } }), '3.107 mi');
  assert.equal(show('5 км в милях', { settings: { precision: 4 }, lang: 'ru' }), '3.107 mi');
  assert.equal(show('2 км + 300 м', { lang: 'ru' }), '2.3 км');
  assert.equal(show('1 h 30 min to h min'), '1 h 30 min');
});

test('unit errors explain what is wrong', () => {
  fails('5 km + 3 kg', 'dimMismatch');
  fails('5 km + 300', 'numPlusUnit');
  fails('5 km to kg', 'convertMismatch');
  fails('5 to km', 'nothingToConvert');
  fails('5 km to blorp', 'unknownUnit');
  assert.match(errorMessage(calculate('5 km + 3 kg').error), /mass/);
  assert.match(errorMessage(calculate('5 km to kg').error, 'ru'), /Длина/);
});

test('programmer mode: bases, bitwise operations, word size', () => {
  assert.equal(show('0xff + 0b101'), '260');
  assert.equal(show('0o17'), '15');
  assert.equal(show('255 to hex'), '0xFF');
  assert.equal(show('255 in bin'), '0b1111 1111');
  assert.equal(copy('255 in bin'), '0b11111111');
  assert.equal(show('0x1F to dec'), '31');
  assert.equal(show('5 & 3'), '1');
  assert.equal(show('5 | 3'), '7');
  assert.equal(show('5 xor 3'), '6');
  assert.equal(show('0b1010 xor 0b0110 to bin'), '0b1100');
  assert.equal(show('1 << 10'), '1,024');
  assert.equal(show('256 >> 4'), '16');
  assert.equal(show('~5'), '−6');
  assert.equal(show('not 0'), '−1');
  // Слово 8 бит: со знаком ~5 = −6, без знака = 250; −1 в hex — 0xFF.
  assert.equal(show('~5', { ctx: { wordSize: 8, signed: false } }), '250');
  assert.equal(show('~5', { ctx: { wordSize: 8, signed: true } }), '−6');
  assert.equal(show('-1 to hex', { settings: { wordSize: 8 } }), '0xFF');
  assert.equal(show('-1 to hex', { settings: { wordSize: 0 } }), '-0x1');
  assert.equal(show('0x7f + 1 << 0', { ctx: { wordSize: 8, signed: true } }), '−128');
  assert.equal(show('1 << 64', { ctx: { wordSize: 64, signed: false } }), '0');
  assert.equal(show('3 + 2 & 6'), '4');           // & слабее +
  fails('1.5 & 1', 'bitwiseInt');
  fails('0xZZ', 'badBaseDigits');
  fails('1.5 to hex', 'baseNeedsInteger');
  const alts = present(calculate('0xff + 0b101')).alternates.map((a) => a.label);
  assert.deepEqual(alts.slice(0, 3), ['0x104', '0b1 0000 0100', '0o404']);
});

test('dates', () => {
  assert.equal(copy('today + 90 days'), '2027-03-02');
  assert.equal(copy('2026-01-31 + 1 month'), '2026-02-28');
  assert.equal(copy('2024-02-29 + 1 year'), '2025-02-28');
  assert.equal(copy('tomorrow'), '2026-12-03');
  assert.equal(copy('2026-12-25 - 2 weeks'), '2026-12-11');
  assert.equal(show('2027-01-01 - 2026-12-02'), '30 days');
  assert.equal(show('2027-01-01 - 2026-12-31'), '1 day');
  assert.equal(show('2027-01-01 - 2026-12-02', { lang: 'ru' }), '30 дней');
  assert.equal(show('2026-12-31', { lang: 'en' }), 'Thursday, December 31, 2026');
  fails('2026-02-30', 'badDate');
  fails('today + today', 'addDates');
});

test('variables, ans and tape references', () => {
  const vars = new Map([['x', { t: 'num', v: Num.of(4) }], ['rate', { t: 'num', v: Num.parse('0.07') }]]);
  assert.equal(show('x * 2', { ctx: { vars } }), '8');
  assert.equal(show('100 * (1 + rate)', { ctx: { vars } }), '107');
  const r = calculate('y = 3 * 4');
  assert.equal(r.ok, true);
  assert.equal(r.assign, 'y');
  const ans = { t: 'num', v: Num.of(10) };
  assert.equal(show('ans / 4', { ctx: { ans } }), '2.5');
  const tape = [{ t: 'num', v: Num.of(5) }, { t: 'num', v: Num.of(7) }];
  assert.equal(show('#1 + #2', { ctx: { tape } }), '12');
  fails('#3', 'noRef', { tape });
  fails('ans + 1', 'noAns');
  fails('sin = 4', 'reservedName');
  fails('pi = 3', 'reservedName');
});

test('syntax errors carry a position and a readable message', () => {
  const unknown = fails('2 + foo', 'unknownName');
  assert.deepEqual([unknown.pos, unknown.end], [4, 7]);
  assert.match(errorMessage(fails('sqr 4', 'unknownName')), /did you mean sqrt/);
  const div = fails('1 / 0', 'divZero');
  assert.deepEqual([div.pos, div.end], [4, 5]);
  fails('2 +', 'incomplete');
  fails('2 + )', 'unexpectedParen');
  fails('()', 'emptyParens');
  fails('sqrt(-1)', 'sqrtNegative');
  fails('ln 0', 'lnZero');
  fails('(-2)^0.5', 'complexPower');
  fails('5 $ 3', 'badChar');
  fails('sqrt', 'needArgument');
  fails('log(1, 2, 3)', 'argCount');
  fails('2^1000000000', 'tooLarge');
  fails('(-1)!', 'factorialDomain');
  assert.equal(errorMessage(fails('1/0', 'divZero'), 'ru'), 'Деление на ноль');
});

test('unclosed parentheses are closed implicitly', () => {
  const r = calculate('(1 + 2) * (3 + 4');
  assert.equal(r.ok, true);
  assert.equal(r.unclosed, 1);
  assert.equal(present(r).text, '21');
  assert.equal(unclosedParens('sqrt(2 * (3'), 2);
  assert.equal(show('sqrt(16'), '4');
});

test('number input: grouping, exponents, decimal comma', () => {
  assert.equal(show('1,000,000 * 2'), '2,000,000');
  assert.equal(show('1_000 + 1'), '1,001');
  assert.equal(show('1e3 + 1'), '1,001');
  assert.equal(show('2.5E-3', { settings: { notation: 'auto' } }), '0.0025');
  assert.equal(show('.5 + .25'), '0.75');
  assert.equal(show('1,5 + 1,25', { ctx: { decimalComma: true }, settings: { decimal: ',' } }), '2,75');
  assert.equal(show('max(1,5; 2)', { ctx: { decimalComma: true }, settings: { decimal: ',' } }), '2');
});

test('number formatting', () => {
  const f = (s, opts) => formatNumber(Num.parse(s), opts);
  assert.equal(f('1234567.891'), '1,234,567.891');
  assert.equal(f('1234567.891', { group: false }), '1234567.891');
  assert.equal(f('1234567.891', { decimal: ',' }), '1 234 567,891');
  assert.equal(f('1234', { decimal: ',' }), '1234');
  assert.equal(f('-0.000123'), '−0.000123');
  assert.equal(f('0.00000001'), '1 × 10⁻⁸');
  assert.equal(f('123456789', { notation: 'sci', precision: 4 }), '1.235 × 10⁸');
  assert.equal(f('123456789', { notation: 'eng', precision: 4 }), '123.5 × 10⁶');
  assert.equal(formatNumber(Num.parse('0.00000001'), {}, true), '1e-8');
  assert.equal(formatNumber(Num.of(1).div(Num.of(3)), { precision: 5 }), '0.33333');
  assert.equal(formatNumber(Num.of(2).div(Num.of(3)), { precision: 5 }), '0.66667');
  assert.equal(formatNumber(Num.parse('9.99999'), { precision: 3 }), '10');
  assert.equal(formatParts(Num.parse('0.1')).approx, false);
  assert.equal(formatParts(Num.of(1).div(Num.of(3))).approx, true);
  assert.equal(formatBase(255n, 16), '0xFF');
  assert.equal(formatBase(-1n, 16, 16), '0xFFFF');
  assert.equal(formatBase(5n, 2, 8), '0b0000 0101');
  assert.equal(formatBase(1234567n, 10, 0, { prefix: false }), '1,234,567');
  assert.equal(wrapWord(200n, 8, true), -56n);
  assert.equal(wrapWord(-1n, 8, false), 255n);
  assert.equal(formatFraction(Num.parse('0.75')), '3/4');
  assert.equal(formatFraction(Num.of(-7).div(Num.of(3)), { mixed: true }), '−2 1/3');
  assert.deepEqual(repeatingDecimal(Num.of(1).div(Num.of(6))), { sign: '', int: '0', pre: '1', period: '6' });
  assert.equal(repeatingDecimal(Num.parse('0.25')), null);
});

test('large and tiny magnitudes stay usable', () => {
  assert.equal(show('1.5e300 * 1e300'), '1.5 × 10⁶⁰⁰');
  assert.equal(show('2^10000', { settings: { precision: 6 } }), '1.99506 × 10³⁰¹⁰');
  assert.equal(show('exp(1000)', { settings: { precision: 6 } }), '1.97007 × 10⁴³⁴');
  assert.equal(show('1e-10'), '1 × 10⁻¹⁰');
  assert.match(show('100!'), /^9\.33262154439 × 10¹⁵⁷$/);
  assert.equal(show('50!').replace(/,/g, '').length, 65);
});

test('tokens for syntax highlighting never throw', () => {
  const kinds = highlightTokens('sin(30°) + 5 km to mi $ #2').map((t) => t.kind);
  assert.ok(kinds.includes('func'));
  assert.ok(kinds.includes('unit'));
  assert.ok(kinds.includes('keyword'));
  assert.ok(kinds.includes('error'));
  assert.ok(kinds.includes('ref'));
  assert.equal(tokenize('2x').length, 3);
});
