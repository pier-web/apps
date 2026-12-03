// Code 128 для экрана: лист служебных штрихкодов (печать на A4 через
// window.print), предпросмотр этикетки эмулятора принтера. На термопринтер
// штрихкод уходит командой самого принтера (TSPL BARCODE / ZPL ^BC) — там
// ширина модуля целая в точках принтера без нашей растеризации.
//
// Набор B (печатные ASCII) и C (пары цифр) с переключением на длинных
// цифровых участках: штрихкоды заказов маркетплейсов — длинные числа.

const PATTERNS = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112',
];
const START_B = 104;
const START_C = 105;
const CODE_B = 100;
const CODE_C = 99;
const STOP = 106;

/** Символы Code 128 (значения 0–106) для строки. */
export function encodeValues(text) {
  const s = String(text);
  for (const ch of s) if (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) > 126) throw new Error('code128: printable ASCII only');
  const values = [];
  const digitRun = (i) => { let j = i; while (j < s.length && s[j] >= '0' && s[j] <= '9') j++; return j - i; };
  let set = digitRun(0) >= 4 && digitRun(0) % 2 === 0 ? 'C' : 'B';
  values.push(set === 'C' ? START_C : START_B);
  let i = 0;
  while (i < s.length) {
    const run = digitRun(i);
    if (set === 'B' && run >= 6) {
      // Чётная часть участка — в наборе C, нечётная цифра остаётся в B.
      if (run % 2) { values.push(s.charCodeAt(i) - 32); i++; }
      values.push(CODE_C); set = 'C';
      continue;
    }
    if (set === 'C') {
      if (run >= 2) { values.push(Number(s.slice(i, i + 2))); i += 2; continue; }
      values.push(CODE_B); set = 'B';
      continue;
    }
    values.push(s.charCodeAt(i) - 32);
    i++;
  }
  let sum = values[0];
  for (let k = 1; k < values.length; k++) sum += values[k] * k;
  values.push(sum % 103, STOP);
  return values;
}

/** Ширины модулей: чередование штрих/пробел, начиная со штриха. */
export function modules(text) {
  return encodeValues(text).flatMap((v) => PATTERNS[v].split('').map(Number));
}

/** SVG-разметка штрихкода (с полями тишины по 10 модулей). */
export function svg(text, { height = 60, module = 2, label = true } = {}) {
  const widths = modules(text);
  const quiet = 10;
  const total = widths.reduce((a, b) => a + b, 0) + quiet * 2;
  let x = quiet;
  let bars = '';
  widths.forEach((w, idx) => {
    if (idx % 2 === 0) bars += `<rect x="${x}" y="0" width="${w}" height="${height}"/>`;
    x += w;
  });
  const textH = label ? 14 : 0;
  const esc = String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${height + textH}" width="${total * module}" height="${(height + textH) * module}" shape-rendering="crispEdges" role="img" aria-label="${esc}"><rect width="100%" height="100%" fill="#fff"/><g fill="#000">${bars}</g>${label ? `<text x="${total / 2}" y="${height + 11}" font-family="ui-monospace, monospace" font-size="10" text-anchor="middle" fill="#000">${esc}</text>` : ''}</svg>`;
}
