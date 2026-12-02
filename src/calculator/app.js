// Calculator — интерфейс. Ввод — выражение целиком (12% of 340, 5 km to mi),
// результат считается на каждое нажатие; Enter кладёт его на ленту. Движок —
// engine.js (без DOM, с тестами в test/calculator.test.mjs); здесь только
// показ, клавиатура, лента, настройки и мелочи Pier.

import {
  calculate, present, errorMessage, highlightTokens, serializeValue, deserializeValue, unclosedParens,
} from './engine.js';
import { CATEGORIES, KEYPAD_UNITS, findUnit } from './units.js';
import { formatBase, wrapWord } from './format.js';

const epwa = window.epwa;
const root = document.documentElement;
const params = new URLSearchParams(location.search);
const DEMO = params.has('demo');
const realMac = /mac|iphone|ipad/i.test((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '');

// ---------- Хранилище: приватное окно и запрет хранилища не ломают приложение ----------
const store = {
  get(key, fallback) {
    if (DEMO) return fallback;
    try { const raw = localStorage.getItem(`calc.${key}`); return raw == null ? fallback : JSON.parse(raw); } catch { return fallback; }
  },
  set(key, value) {
    if (DEMO) return;
    try { localStorage.setItem(`calc.${key}`, JSON.stringify(value)); } catch { /* приватное окно */ }
  },
};

// ---------- Язык ----------
const wantsRu = (navigator.language || '').toLowerCase().startsWith('ru');
let lang = params.get('lang') || store.get('lang', null) || (wantsRu ? 'ru' : 'en');
if (!['en', 'ru'].includes(lang)) lang = 'en';
const T = (en, ru) => (lang === 'ru' ? ru : en);

// ---------- Состояние ----------
const DEFAULTS = { precision: 12, notation: 'auto', group: true, decimal: '.', angle: 'deg', wordSize: 64, signed: true };
const settings = { ...DEFAULTS, ...store.get('settings', {}) };
let mode = params.get('mode') || store.get('mode', 'basic');
if (!['basic', 'scientific', 'programmer', 'units'].includes(mode)) mode = 'basic';
let keypadOpen = params.has('keypad') ? params.get('keypad') !== '0' : store.get('keypad', true);
let unitCat = store.get('unitCat', 'length');
let onTop = store.get('onTop', false);

/** Лента: { expr, value (сериализованное), assign } — номер строки = индекс + 1. */
let tape = (store.get('tape', []) || []).filter((e) => e && typeof e.expr === 'string');
const vars = new Map();
for (const [name, v] of Object.entries(store.get('vars', {}) || {})) {
  const value = deserializeValue(v);
  if (value) vars.set(name, value);
}
let tapeValues = tape.map((e) => deserializeValue(e.value));
let ans = tapeValues.length ? tapeValues[tapeValues.length - 1] : null;
let historyIndex = null;        // ↑/↓ по прошлым выражениям
let historyDraft = '';
let live = null;                // { result, view } последнего удачного вычисления ввода
let committed = null;           // последний результат Enter — показываем, пока ввод пуст
let lastError = null;

// ---------- DOM ----------
const $ = (id) => document.getElementById(id);
const calcEl = $('calc');
const input = $('input');
const hl = $('hl');
const statusMsg = $('status-msg');
const badges = $('badges');
const resultBtn = $('result');
const altsEl = $('alts');
const tapeList = $('tape-list');
const tapeEmpty = $('tape-empty');
const clearTapeBtn = $('clear-tape');
const varsEl = $('vars');
const varsList = $('vars-list');
const keypadEl = $('keypad');
const progEl = $('prog');
const modesEl = $('modes');
const barTools = $('bar-tools');
const toast = $('toast');
const announce = $('announce');
const settingsDialog = $('settings');
const helpDialog = $('help');

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of [].concat(children)) if (child != null && child !== false) node.append(child);
  return node;
}
const SVG_NS = 'http://www.w3.org/2000/svg';
function icon(path, size = 18) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.7');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  for (const d of [].concat(path)) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}
const ICONS = {
  keypad: ['M4 5h4v4H4z', 'M10 5h4v4h-4z', 'M16 5h4v4h-4z', 'M4 11h4v4H4z', 'M10 11h4v4h-4z', 'M16 11h4v4h-4z', 'M7 17h10v2H7z'],
  gear: ['M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4z', 'M19.4 13.5a7.6 7.6 0 0 0 0-3l2-1.6-2-3.4-2.4 1a7.5 7.5 0 0 0-2.6-1.5L14 2.5h-4l-.4 2.5A7.5 7.5 0 0 0 7 6.5l-2.4-1-2 3.4 2 1.6a7.6 7.6 0 0 0 0 3l-2 1.6 2 3.4 2.4-1a7.5 7.5 0 0 0 2.6 1.5l.4 2.5h4l.4-2.5a7.5 7.5 0 0 0 2.6-1.5l2.4 1 2-3.4z'],
  help: ['M3 6.5A2.5 2.5 0 0 1 5.5 4h13A2.5 2.5 0 0 1 21 6.5v9a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 15.5z', 'M7 8h1', 'M11 8h1', 'M15 8h2', 'M7 11h2', 'M12 11h1', 'M16 11h1', 'M8 14h8'],
  trash: ['M4 7h16', 'M9 7V4.5h6V7', 'M6.5 7l1 13h9l1-13', 'M10 11v6', 'M14 11v6'],
  copy: ['M8 8h11v12H8z', 'M5 16V4h11'],
  close: ['M6 6l12 12', 'M18 6L6 18'],
};

// ---------- Клавиши-подсказки: ⌘ на Mac, Ctrl на остальных ----------
const MOD = realMac ? '⌘' : 'Ctrl+';
const SHIFT = realMac ? '⇧' : 'Shift+';
const ALT = realMac ? '⌥' : 'Alt+';

// ---------- Вычисление ----------
function context() {
  return {
    vars, ans, tape: tapeValues, angle: settings.angle,
    wordSize: mode === 'programmer' ? settings.wordSize : 0, signed: settings.signed,
    decimalComma: settings.decimal === ',',
  };
}
function presentOpts() {
  return { ...settings, mode, wordSize: mode === 'programmer' ? settings.wordSize : 0 };
}

function evaluate() {
  const text = input.value;
  const result = calculate(text, context());
  lastError = null;
  if (result.ok) {
    live = { result, view: present(result, presentOpts(), lang) };
  } else if (!result.empty) {
    lastError = result;
  } else {
    live = null;
  }
  if (result.empty) live = null;
  renderHighlight(text, result);
  renderOutput(result);
  autosize();
  scheduleAnnounce();
  store.set('draft', text);
}

// ---------- Подсветка ввода ----------
function renderHighlight(text, result) {
  const tokens = highlightTokens(text, { decimalComma: settings.decimal === ',' });
  const frag = document.createDocumentFragment();
  let at = 0;
  const errorSpan = result && !result.ok && result.error && !result.incomplete && result.error.pos != null
    ? [result.error.pos, Math.max(result.error.end ?? result.error.pos + 1, result.error.pos + 1)] : null;
  for (const t of tokens) {
    if (t.pos > at) frag.append(text.slice(at, t.pos));
    const isErr = errorSpan && t.pos < errorSpan[1] && t.end > errorSpan[0];
    frag.append(el('span', { class: `tk tk--${t.kind}${isErr ? ' tk--bad' : ''}`, text: text.slice(t.pos, t.end) }));
    at = t.end;
  }
  if (at < text.length) frag.append(text.slice(at));
  // Незакрытые скобки — «призраки» в конце: видно, что Enter их допишет.
  const ghosts = unclosedParens(text);
  if (ghosts) frag.append(el('span', { class: 'tk tk--ghost', text: ')'.repeat(ghosts) }));
  frag.append('​');
  hl.replaceChildren(frag);
}

function autosize() {
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight}px`;
  hl.scrollTop = input.scrollTop;
}

// ---------- Результат ----------
function renderNumber(parts, holder) {
  const sep = settings.decimal === ',' ? ' ' : ',';
  const int = settings.group && parts.exp === null && !(sep === ' ' && parts.int.length <= 4)
    ? parts.int.replace(/\B(?=(\d{3})+(?!\d))/g, sep) : parts.int;
  if (parts.sign) holder.append(el('span', { class: 'r-sign', text: '−' }));
  holder.append(int);
  if (parts.frac) holder.append(el('span', { class: 'r-dec', text: settings.decimal }), parts.frac);
  if (parts.exp !== null) {
    holder.append(el('span', { class: 'r-exp' }, [el('span', { class: 'r-times', text: '×10' }), el('sup', { text: String(parts.exp).replace('-', '−') })]));
  }
}

function renderResultView(view, { dim = false } = {}) {
  const value = el('span', { class: 'r-value' });
  for (const [i, seg] of view.segments.entries()) {
    if (i) value.append(' ');
    if (seg.parts) renderNumber(seg.parts, value);
    else value.append(el('span', { class: seg.mono ? 'r-mono' : 'r-text', text: seg.text }));
    if (seg.unit) value.append(el('span', { class: `r-unit${seg.glued ? ' r-unit--glued' : ''}`, text: seg.unit }));
  }
  const length = view.text.length;
  resultBtn.dataset.size = sizeFor(length);
  resultBtn.classList.toggle('is-dim', dim);
  resultBtn.replaceChildren(el('span', { class: 'r-eq', text: view.approx ? '≈' : '=' }), value);
  resultBtn.title = T('Copy result', 'Скопировать результат') + ` (${MOD}${SHIFT}C)`;
  resultBtn.setAttribute('aria-label', `${view.approx ? T('approximately', 'примерно') : T('equals', 'равно')} ${view.text}. ${T('Copy', 'Копировать')}`);
  fitResult();
}

const sizeFor = (length) => (length > 36 ? 'xs' : length > 26 ? 's' : length > 17 ? 'm' : 'l');

/** Число — в одну строку: не помещается — шаг вниз по размеру шрифта. */
function fitResult() {
  const sizes = ['l', 'm', 's', 'xs'];
  let i = Math.max(0, sizes.indexOf(resultBtn.dataset.size));
  const available = resultBtn.parentElement.clientWidth;
  if (!available) return;
  while (i < sizes.length - 1 && resultBtn.scrollWidth > available + 1) resultBtn.dataset.size = sizes[++i];
}
new ResizeObserver(() => {
  if (!resultBtn.childElementCount) return;
  resultBtn.dataset.size = sizeFor(resultBtn.textContent.length);
  fitResult();
}).observe(document.getElementById('result-line'));

function renderOutput(result) {
  const text = input.value.trim();
  statusMsg.className = 'status__msg';
  if (!text) {
    // Пустой ввод — последний результат Enter, а над ним — его выражение.
    if (committed) {
      renderResultView(committed.view);
      statusMsg.textContent = committed.assign ? `${committed.assign} =` : committed.expr;
      statusMsg.classList.add('is-echo');
      renderAlts(committed.view);
      renderProg(committed.view);
    } else {
      resultBtn.replaceChildren(el('span', { class: 'r-eq', text: '=' }), el('span', { class: 'r-value', text: '0' }));
      resultBtn.dataset.size = 'l';
      resultBtn.classList.add('is-dim');
      statusMsg.textContent = '';
      renderAlts(null);
      renderProg(null);
    }
    renderBadges(null);
    return;
  }
  if (result.ok) {
    renderResultView(live.view);
    statusMsg.textContent = live.view.category || (result.assign ? T(`Assigns ${result.assign}`, `Присвоит ${result.assign}`) : '');
    renderAlts(live.view);
    renderProg(live.view);
    renderBadges(result);
    return;
  }
  // Ошибка: незаконченное выражение — тихо, с прошлым результатом; настоящая — словами.
  const message = errorMessage(result.error, lang);
  statusMsg.textContent = message;
  statusMsg.classList.add(result.incomplete ? 'is-hint' : 'is-error');
  if (live && result.incomplete) {
    renderResultView(live.view, { dim: true });
  } else {
    // Настоящая ошибка: число не показываем совсем — объяснение уже в строке состояния.
    resultBtn.replaceChildren();
    resultBtn.classList.add('is-dim');
    renderAlts(null);
    renderProg(null);
  }
  renderBadges(result);
}

function renderBadges(result) {
  const items = [];
  const meta = result?.meta;
  if (meta?.trig || mode === 'scientific') {
    const label = { deg: 'DEG', rad: 'RAD', grad: 'GRAD' }[settings.angle];
    items.push(el('button', {
      class: 'badge', type: 'button', text: label,
      title: T(`Angles in ${angleName()} — click or press ${MOD}D to switch`, `Углы: ${angleName()} — щелчок или ${MOD}D переключает`),
      onclick: () => runAction('angle'),
    }));
  }
  if (mode === 'programmer') {
    items.push(el('span', { class: 'badge badge--static', text: settings.wordSize ? `${settings.signed ? 'INT' : 'UINT'}${settings.wordSize}` : '∞' }));
  }
  badges.replaceChildren(...items);
}
const angleName = () => ({ deg: T('degrees', 'градусах'), rad: T('radians', 'радианах'), grad: T('gradians', 'градах') }[settings.angle]);

function renderAlts(view) {
  const alts = view?.alternates || [];
  altsEl.replaceChildren(...alts.slice(0, 6).map((a) => el('button', {
    class: 'alt', type: 'button', title: T('Copy', 'Копировать'),
    onclick: () => copyText(a.copy, a.label),
  }, a.rep ? [`${a.rep.sign}${a.rep.int}${settings.decimal}${a.rep.pre}`, el('span', { class: 'alt__period', text: a.rep.period })] : [a.label])));
  altsEl.hidden = !alts.length;
}

// ---------- Панель программиста ----------
function renderProg(view) {
  progEl.hidden = mode !== 'programmer';
  if (mode !== 'programmer') return;
  const value = view?.int ?? null;
  const ws = settings.wordSize;
  const wrapped = value == null ? null : wrapWord(value, ws, settings.signed);
  const overflow = value != null && ws && wrapped !== value;
  const rows = [16, 10, 8, 2].map((base) => {
    const name = { 16: 'HEX', 10: 'DEC', 8: 'OCT', 2: 'BIN' }[base];
    // Ведущие нулевые тетрады не показываем: 0000 0000 … 0001 0100 → 1 0100.
    let text = value == null ? '—' : base === 10 ? formatBase(wrapped, 10, 0, { prefix: false }) : formatBase(value, base, ws, { prefix: false });
    if (base === 2 && value != null) text = text.replace(/^(?:0000 )+/, '').replace(/^0+(?=\d)/, '');
    const copy = value == null ? '' : base === 10 ? wrapped.toString() : formatBase(value, base, ws, { group: false });
    return el('button', { class: 'prog__row', type: 'button', disabled: value == null, title: T('Copy', 'Копировать'), onclick: () => copyText(copy, `${name} ${text}`) },
      [el('span', { class: 'prog__base', text: name }), el('span', { class: 'prog__val', text })]);
  });
  const sizes = el('div', { class: 'seg', role: 'group', 'aria-label': T('Word size', 'Размер слова') }, [8, 16, 32, 64, 0].map((size) => el('button', {
    type: 'button', 'aria-pressed': String(settings.wordSize === size), text: size ? String(size) : '∞',
    title: size ? T(`${size}-bit`, `${size} бит`) : T('Unlimited', 'Без ограничения'),
    onclick: () => { settings.wordSize = size; saveSettings(); evaluate(); },
  })));
  const signed = el('div', { class: 'seg', role: 'group', 'aria-label': T('Signedness', 'Знак') }, [true, false].map((s) => el('button', {
    type: 'button', 'aria-pressed': String(settings.signed === s), text: s ? T('Signed', 'Со знаком') : T('Unsigned', 'Без знака'),
    disabled: !settings.wordSize, onclick: () => { settings.signed = s; saveSettings(); evaluate(); },
  })));
  // Биты: щелчок переключает бит и пишет новое значение в ввод.
  const bitCount = ws || Math.min(64, Math.max(8, Math.ceil(((value != null && value < 0n ? -value : value ?? 0n).toString(2).length + 1) / 8) * 8));
  const bits = el('div', { class: 'bits', role: 'group', 'aria-label': T('Bits — click to flip', 'Биты — щелчок переключает') });
  const raw = value == null ? 0n : BigInt.asUintN(bitCount, value);
  // Байт — неразрывная группа: строки переносятся только между байтами.
  let byte = null;
  for (let i = bitCount - 1; i >= 0; i--) {
    if (i % 8 === 7 || !byte) { byte = el('span', { class: 'byte' }); bits.append(byte); }
    const on = (raw >> BigInt(i)) & 1n;
    const bit = el('button', {
      class: `bit${on ? ' is-on' : ''}${i % 4 === 0 && i % 8 ? ' bit--edge' : ''}`, type: 'button', text: on ? '1' : '0', 'aria-pressed': String(!!on),
      'aria-label': T(`Bit ${i}`, `Бит ${i}`), disabled: value == null && input.value.trim() !== '',
      onclick: () => {
        const next = BigInt.asUintN(bitCount, raw ^ (1n << BigInt(i)));
        setInput(`0x${next.toString(16).toUpperCase()}`);
      },
    });
    if (i % 8 === 0) bit.dataset.index = String(i);
    byte.append(bit);
  }
  progEl.replaceChildren(...[
    el('div', { class: 'prog__rows' }, rows),
    el('div', { class: 'prog__controls' }, [sizes, signed]),
    bits,
    overflow ? el('p', { class: 'prog__note', text: T(`Shown as ${ws}-bit: the value doesn’t fit`, `Показано в ${ws} битах: значение не помещается`) }) : null,
  ].filter(Boolean));
}

// ---------- Лента ----------
function renderTape() {
  tapeList.replaceChildren(...tape.map((entry, i) => {
    const value = tapeValues[i];
    let view = null;
    if (value) {
      try { view = present({ value, view: viewOf(entry) }, presentOpts(), lang); } catch { view = null; }
    }
    const n = i + 1;
    const item = el('li', { class: 'line', dataset: { index: String(i) } }, [
      el('button', {
        class: 'line__main', type: 'button', tabindex: '-1',
        'aria-label': `#${n}: ${entry.expr} ${view?.approx ? '≈' : '='} ${view?.text ?? ''}`,
        title: T('Click to insert the result · Alt-click to insert the expression', 'Щелчок вставит результат · с Alt — выражение'),
        onclick: (event) => reuse(i, event.altKey ? 'expr' : 'value'),
        onkeydown: (event) => tapeKey(event, i),
      }, [
        el('span', { class: 'line__n', text: `#${n}` }),
        el('span', { class: 'line__expr', text: entry.assign ? `${entry.assign} = ${entry.expr.replace(/^\s*[\p{L}_][\p{L}\p{Nd}_]*\s*=\s*/u, '')}` : entry.expr }),
        el('span', { class: 'line__res' }, [view?.approx ? el('span', { class: 'line__approx', text: '≈ ' }) : null, view?.text ?? '—']),
      ]),
      el('span', { class: 'line__tools' }, [
        el('button', { class: 'mini', type: 'button', tabindex: '-1', title: T('Copy result', 'Скопировать результат'), 'aria-label': T('Copy result', 'Скопировать результат'), onclick: () => view && copyText(view.copy, view.text) }, [icon(ICONS.copy, 14)]),
        el('button', { class: 'mini', type: 'button', tabindex: '-1', title: T('Remove from tape', 'Убрать с ленты'), 'aria-label': T('Remove from tape', 'Убрать с ленты'), onclick: () => removeLine(i) }, [icon(ICONS.close, 14)]),
      ]),
    ]);
    return item;
  }));
  // В список с клавиатуры попадаем одной остановкой Tab — на последнюю строку.
  const items = tapeList.querySelectorAll('.line__main');
  if (items.length) items[items.length - 1].tabIndex = 0;
  tapeEmpty.hidden = tape.length > 0;
  // Пустая лента — приглашение: что сюда попадёт и пара примеров, которые можно щёлкнуть.
  const examples = lang === 'ru' ? ['12% от 340', '5 км в милях', 'today + 90 дней', '0xff + 0b101'] : ['12% of 340', '5 km to mi', 'today + 90 days', '0xff + 0b101'];
  tapeEmpty.replaceChildren(
    el('span', { text: T('Press Enter to keep a result here. Click it later to reuse it, or refer to it as #1.', 'Enter оставляет результат здесь. Потом его можно щёлкнуть или сослаться на него как #1.') }),
    el('span', { class: 'tape__try' }, examples.map((expr) => el('button', {
      class: 'try', type: 'button', text: expr, onmousedown: (event) => event.preventDefault(), onclick: () => setInput(expr),
    }))),
  );
  clearTapeBtn.hidden = !tape.length;
  stickTape = true;
  tapeList.scrollTop = tapeList.scrollHeight;
  for (const line of tapeList.children) tapeResize.observe(line);
  renderVars();
}

function renderVars() {
  varsEl.hidden = !vars.size;
  $('vars-title').textContent = T('Variables', 'Переменные');
  varsList.replaceChildren(...[...vars].map(([name, value]) => {
    let text = '';
    try { text = present({ value }, presentOpts(), lang).text; } catch { text = '?'; }
    return el('li', { class: 'var' }, [
      el('button', { class: 'var__main', type: 'button', title: T('Insert', 'Вставить'), onclick: () => insert(name) }, [
        el('span', { class: 'var__name', text: name }), el('span', { class: 'var__val', text }),
      ]),
      el('button', { class: 'mini', type: 'button', title: T(`Forget ${name}`, `Забыть ${name}`), 'aria-label': T(`Forget ${name}`, `Забыть ${name}`), onclick: () => { vars.delete(name); saveVars(); renderVars(); evaluate(); } }, [icon(ICONS.close, 14)]),
    ]);
  }));
}

function tapeKey(event, i) {
  const items = [...tapeList.querySelectorAll('.line__main')];
  const move = (j) => {
    const target = items[Math.max(0, Math.min(items.length - 1, j))];
    items.forEach((b) => { b.tabIndex = -1; });
    target.tabIndex = 0;
    target.focus();
    target.scrollIntoView({ block: 'nearest' });
  };
  const mod = realMac ? event.metaKey : event.ctrlKey;
  if (event.key === 'ArrowUp') { event.preventDefault(); move(i - 1); }
  else if (event.key === 'ArrowDown') { event.preventDefault(); if (i === items.length - 1) input.focus(); else move(i + 1); }
  else if (event.key === 'Home') { event.preventDefault(); move(0); }
  else if (event.key === 'End') { event.preventDefault(); move(items.length - 1); }
  else if (event.key === 'Enter') { event.preventDefault(); reuse(i, event.shiftKey || event.altKey ? 'expr' : 'value'); }
  else if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); removeLine(i); const next = tapeList.querySelectorAll('.line__main'); if (next.length) next[Math.min(i, next.length - 1)].focus(); else input.focus(); }
  else if (mod && event.key.toLowerCase() === 'c') {
    event.preventDefault();
    const value = tapeValues[i];
    if (value) { const v = present({ value, view: viewOf(tape[i]) }, presentOpts(), lang); copyText(v.copy, v.text); }
  } else if (event.key === 'Escape') { event.preventDefault(); input.focus(); }
}

/** Вставить строку ленты: точное значение — числом, приближённое — ссылкой #n (без потери цифр). */
function reuse(i, what) {
  const entry = tape[i];
  if (what === 'expr') { insert(entry.assign ? entry.expr.replace(/^.*?=\s*/, '') : entry.expr, { wrap: true }); return; }
  const value = tapeValues[i];
  if (!value) return;
  const view = present({ value, view: viewOf(entry) }, { ...presentOpts(), group: false }, lang);
  insert(view.approx || value.t === 'date' ? `#${i + 1}` : view.copy, { wrap: true });
}

function removeLine(i) {
  tape.splice(i, 1);
  tapeValues.splice(i, 1);
  saveTape();
  renderTape();
  evaluate();
}

function clearTape() {
  if (!tape.length) return;
  tape = [];
  tapeValues = [];
  ans = null;
  committed = null;
  saveTape();
  renderTape();
  evaluate();
  showToast(T('Tape cleared', 'Лента очищена'));
}

const saveTape = () => store.set('tape', tape.slice(-500));
const saveVars = () => store.set('vars', Object.fromEntries([...vars].map(([k, v]) => [k, serializeValue(v)])));
const saveSettings = () => store.set('settings', settings);

// ---------- Enter ----------
function commit() {
  const text = input.value.trim();
  if (!text) {
    // Пустой Enter повторяет последнее выражение — как «=» у обычного калькулятора.
    if (tape.length) setInput(tape[tape.length - 1].expr);
    return;
  }
  const result = calculate(text, context());
  if (!result.ok) {
    renderHighlight(input.value, { ...result, incomplete: false });
    statusMsg.textContent = errorMessage(result.error, lang);
    statusMsg.className = 'status__msg is-error';
    calcEl.classList.remove('shake');
    void calcEl.offsetWidth;
    calcEl.classList.add('shake');
    if (result.error.pos != null) input.setSelectionRange(result.error.pos, Math.max(result.error.end ?? result.error.pos, result.error.pos));
    say(errorMessage(result.error, lang));
    return;
  }
  const closed = result.unclosed ? text + ')'.repeat(unclosedParens(text)) : text;
  const view = present(result, presentOpts(), lang);
  tape.push({ expr: closed, value: serializeValue(result.value), assign: result.assign || undefined, view: result.view && Object.keys(result.view).length ? viewForStore(result.view) : undefined });
  tapeValues.push(result.value);
  ans = result.value;
  if (result.assign) { vars.set(result.assign, result.value); saveVars(); }
  committed = { expr: closed, assign: result.assign, view };
  saveTape();
  historyIndex = null;
  input.value = '';
  renderTape();
  evaluate();
  const last = tapeList.lastElementChild;
  if (last) last.classList.add('is-new');
  say(`${view.approx ? T('approximately', 'примерно') : ''} ${view.text}`);
}
// mixed хранит объекты единиц — сохраняем имена и восстанавливаем по ним.
function viewForStore(view) {
  if (view.mixed) return { mixedSyms: view.mixed.map((u) => u.sym) };
  return view;
}
function viewOf(entry) {
  const view = entry?.view;
  if (!view) return {};
  if (view.mixedSyms) {
    const units = view.mixedSyms.map(findUnit);
    return units.every(Boolean) ? { mixed: units } : {};
  }
  return view;
}

// ---------- Ввод и вставка ----------
function setInput(text, caret = text.length) {
  input.value = text;
  input.focus();
  input.setSelectionRange(caret, caret);
  evaluate();
}

const OPERATOR_START = /^\s*(?:[+*/^×÷·]|\*\*|mod\b|to\b|in\b|of\b|xor\b|&|\||<<|>>)/;

/**
 * Вставить текст в позицию курсора. Оператор в пустом вводе продолжает
 * прошлый результат (ans), функция оборачивает выделение: sin( + выделение + ).
 */
function insert(text, { wrap = false } = {}) {
  input.focus();
  let { selectionStart: start, selectionEnd: end, value } = input;
  let insertText = text;
  if (!value.trim() && ans && OPERATOR_START.test(text)) {
    value = 'ans';
    start = end = 3;
  }
  const selected = value.slice(start, end);
  if (selected && /\($/.test(text)) insertText = `${text}${selected})`;
  else if (wrap && value.trim() && /[\s+\-*/^]/.test(text.trim()) && !/^[#\w.]+$/.test(text)) insertText = `(${text})`;
  // Слово после числа или буквы — через пробел: «5» + «km» → «5 km».
  const before = value.slice(0, start);
  if (/^[\p{L}°√]/u.test(insertText) && /[\p{L}\p{Nd})]$/u.test(before) && !/^°/.test(insertText)) insertText = ` ${insertText}`;
  const next = value.slice(0, start) + insertText + value.slice(end);
  const caret = start + insertText.length;
  input.value = next;
  input.setSelectionRange(caret, caret);
  evaluate();
}

function backspace() {
  input.focus();
  const { selectionStart: s, selectionEnd: e, value } = input;
  if (s !== e) { input.value = value.slice(0, s) + value.slice(e); input.setSelectionRange(s, s); }
  else if (s > 0) {
    // Целиком стираем имя функции со скобкой: «sin(» — одно нажатие.
    const m = /([\p{L}_]+\(|\s+)$/u.exec(value.slice(0, s));
    const cut = m && m[0].length > 1 && /\($/.test(m[0]) ? m[0].length : 1;
    input.value = value.slice(0, s - cut) + value.slice(s);
    input.setSelectionRange(s - cut, s - cut);
  }
  evaluate();
}

function clearInput() {
  if (input.value) { historyIndex = null; setInput(''); } else { committed = null; evaluate(); }
}

function negate() {
  const value = input.value.trim();
  if (!value) { if (ans) setInput('-ans'); return; }
  const m = /^-\((.*)\)$/.exec(value);
  if (m && unclosedParens(m[1]) === 0) setInput(m[1]);
  else if (/^[\d.,]+$/.test(value)) setInput(`-${value}`);
  else if (/^-[\d.,]+$/.test(value)) setInput(value.slice(1));
  else setInput(`-(${value})`);
}

function historyStep(dir) {
  if (!tape.length) return false;
  if (historyIndex === null) { if (dir > 0) return false; historyDraft = input.value; historyIndex = tape.length; }
  const next = historyIndex + dir;
  if (next < 0) return true;
  if (next >= tape.length) { historyIndex = null; setInput(historyDraft); return true; }
  historyIndex = next;
  setInput(tape[next].expr);
  return true;
}

// ---------- Клавиатура-кнопки ----------
const op = (label, insertText, extra = {}) => ({ label, insert: insertText, cls: 'key--op', ...extra });
const fn = (label, insertText, title) => ({ label, insert: insertText, cls: 'key--fn', title });

function basicKeys() {
  const dec = settings.decimal;
  return [
    { label: 'C', action: 'clear', cls: 'key--clear', title: T('Clear input (Esc)', 'Очистить ввод (Esc)') },
    op('(', '('), op(')', ')'), op('%', '%', { title: T('Percent: 12% of 340, 340 + 12%', 'Процент: 12% of 340, 340 + 12%') }), op('÷', '/'),
    { label: '7', insert: '7' }, { label: '8', insert: '8' }, { label: '9', insert: '9' }, op('xʸ', '^', { title: T('Power', 'Степень') }), op('×', '*'),
    { label: '4', insert: '4' }, { label: '5', insert: '5' }, { label: '6', insert: '6' }, op('√', 'sqrt(', { title: T('Square root', 'Квадратный корень') }), op('−', '-'),
    { label: '1', insert: '1' }, { label: '2', insert: '2' }, { label: '3', insert: '3' }, op('ans', 'ans', { title: T('Last result', 'Прошлый результат') }), op('+', '+'),
    { label: '±', action: 'negate', title: T('Change sign', 'Сменить знак') }, { label: '0', insert: '0' }, { label: dec, insert: dec, title: T('Decimal separator', 'Десятичный разделитель') },
    { label: '⌫', action: 'backspace', title: T('Delete (Backspace)', 'Стереть (Backspace)'), sr: T('Delete', 'Стереть') },
    { label: '=', action: 'commit', cls: 'key--eq', title: T('Calculate (Enter)', 'Посчитать (Enter)') },
  ];
}

function sciKeys() {
  return [
    fn('sin', 'sin('), fn('cos', 'cos('), fn('tan', 'tan('), fn('ln', 'ln('), fn('log', 'log(', T('Base-10 logarithm; log(x, b) — base b', 'Десятичный логарифм; log(x, b) — по основанию b')),
    fn('sin⁻¹', 'asin('), fn('cos⁻¹', 'acos('), fn('tan⁻¹', 'atan('), fn('eˣ', 'exp('), fn('10ˣ', '10^'),
    fn('x²', '²'), fn('x³', '³'), fn('ʸ√x', 'root(', T('root(x, n) — n-th root', 'root(x, n) — корень n-й степени')), fn('∛', 'cbrt('), fn('1/x', '1/'),
    fn('π', 'π'), fn('e', 'e'), fn('n!', '!', T('Factorial', 'Факториал')), fn('|x|', 'abs('), fn('mod', ' mod ', T('Remainder', 'Остаток')),
  ];
}

function progKeys() {
  return [
    ...['A', 'B', 'C', 'D', 'E', 'F'].map((d) => ({ label: d, insert: d, cls: 'key--hex' })),
    fn('0x', '0x', T('Hexadecimal number', 'Шестнадцатеричное число')), fn('0b', '0b', T('Binary number', 'Двоичное число')), fn('0o', '0o', T('Octal number', 'Восьмеричное число')),
    fn('mod', ' mod '),
    fn('AND', ' & '), fn('OR', ' | '), fn('XOR', ' xor '), fn('NOT', '~'), fn('<<', ' << '),
    fn('>>', ' >> '), fn('→hex', ' to hex'), fn('→dec', ' to dec'), fn('→bin', ' to bin'), fn('→oct', ' to oct'),
  ];
}

// Подпись на кнопке → что вставить.
const UNIT_INSERT = { 'fl oz': 'floz', 'm³': 'm³', 'km²': 'km²', 'cm²': 'cm²', 'm²': 'm²', 'ft²': 'sqft', 'mi²': 'sqmi', Mach: 'Mach' };
const UNIT_RU = { days: 'дней', weeks: 'недель', months: 'месяцев', years: 'лет', s: 'с', min: 'мин', h: 'ч', ms: 'мс', m: 'м', km: 'км', cm: 'см', mm: 'мм', kg: 'кг', g: 'г', mg: 'мг', t: 'т', L: 'л', mL: 'мл' };

function unitKeys() {
  const units = KEYPAD_UNITS[unitCat] || KEYPAD_UNITS.length;
  return units.map((u) => ({
    label: u, cls: 'key--unit', title: T(`Insert ${u} — after a value with units it converts`, `Вставить ${u} — после величины с единицами переводит`),
    action: () => insertUnit(UNIT_INSERT[u] || u),
  }));
}

/** Единица после числа — к числу; после величины с единицами — «to …». */
function insertUnit(unit) {
  const value = input.value;
  const trimmed = value.trimEnd();
  const glued = /^[°′″]/.test(unit);
  const hasUnitValue = live && live.result.value.t === 'qty' && !lastError;
  const conv = /\s(?:to|in|as|в)\s+[^\s]+$/.exec(trimmed);
  const to = T('to', 'в');
  if (conv && hasUnitValue) { setInput(`${trimmed.slice(0, conv.index)} ${to} ${unit}`); return; }
  if (hasUnitValue && !/[\d)]$/.test(trimmed)) { setInput(`${trimmed} ${to} ${unit}`); return; }
  if (/[\d)]$/.test(trimmed)) { setInput(`${trimmed}${glued ? '' : ' '}${unit}`); return; }
  insert(unit);
}

function renderKeypad() {
  calcEl.dataset.mode = mode;
  calcEl.classList.toggle('keypad-hidden', !keypadOpen);
  keypadEl.hidden = !keypadOpen;
  if (!keypadOpen) { keypadEl.replaceChildren(); return; }
  const block = (keys, cls, label) => el('div', { class: `pad ${cls}`, role: 'group', 'aria-label': label }, keys.map(makeKey));
  const blocks = [];
  if (mode === 'scientific') blocks.push(block(sciKeys(), 'pad--sci', T('Functions', 'Функции')));
  if (mode === 'programmer') blocks.push(block(progKeys(), 'pad--prog', T('Programmer', 'Программист')));
  if (mode === 'units') {
    const cats = el('div', { class: 'cats', role: 'tablist', 'aria-label': T('Unit categories', 'Виды единиц') }, Object.keys(KEYPAD_UNITS).map((id) => {
      const c = CATEGORIES.find((x) => x.id === id) || { en: 'Energy & power', ru: 'Энергия и мощность' };
      const name = id === 'energy' ? T('Energy', 'Энергия') : lang === 'ru' ? c.ru : c.en;
      return el('button', {
        class: 'cat', type: 'button', role: 'tab', 'aria-selected': String(unitCat === id), text: name,
        onclick: () => { unitCat = id; store.set('unitCat', id); renderKeypad(); },
      });
    }));
    blocks.push(el('div', { class: 'pad pad--units' }, [cats, el('div', { class: 'unitgrid', role: 'group', 'aria-label': T('Units', 'Единицы') }, [
      ...unitKeys().map(makeKey),
      makeKey({ label: T('to', 'в'), insert: ' to ', cls: 'key--op', title: T('Convert: 5 km to mi', 'Перевод: 5 km to mi') }),
    ])]));
  }
  blocks.push(block(basicKeys(), 'pad--basic', T('Keypad', 'Клавиатура')));
  keypadEl.replaceChildren(...blocks);
}

function makeKey(spec) {
  const label = lang === 'ru' && spec.cls === 'key--unit' && UNIT_RU[spec.label] ? UNIT_RU[spec.label] : spec.label;
  const insertText = spec.cls === 'key--unit' && lang === 'ru' && UNIT_RU[spec.label] ? UNIT_RU[spec.label] : null;
  return el('button', {
    class: `key ${spec.cls || 'key--num'}`, type: 'button', title: spec.title || null, 'aria-label': spec.sr || null,
    // Кнопка не уводит фокус из поля ввода: курсор остаётся на месте.
    onmousedown: (event) => event.preventDefault(),
    onclick: () => {
      if (insertText) { insertUnit(insertText); return; }
      if (typeof spec.action === 'function') spec.action();
      else if (spec.action) runAction(spec.action);
      else insert(spec.insert);
    },
  }, [label]);
}

// ---------- Верхняя полоса ----------
const MODES = () => [
  ['basic', T('Basic', 'Обычный'), T('Basic', 'Обычн.')],
  ['scientific', T('Scientific', 'Инженерный'), T('Sci', 'Инж.')],
  ['programmer', T('Programmer', 'Программист'), T('Prog', 'Прогр.')],
  ['units', T('Units', 'Единицы'), T('Units', 'Ед.')],
];

function renderBar() {
  modesEl.setAttribute('aria-label', T('Mode', 'Режим'));
  // В узком окне — короткие подписи (CSS выбирает одну из двух).
  modesEl.replaceChildren(...MODES().map(([id, name, short], i) => el('button', {
    class: 'mode', type: 'button', role: 'tab', 'aria-selected': String(mode === id), 'aria-label': name,
    title: `${name} (${realMac ? `⌘${i + 1}` : `Alt+${i + 1}`})`,
    onmousedown: (event) => event.preventDefault(),
    onclick: () => setMode(id),
  }, [el('span', { class: 'mode__full', text: name }), el('span', { class: 'mode__short', text: short, 'aria-hidden': 'true' })])));
  const tool = (key, label, action, pressed) => el('button', {
    class: 'iconBtn', type: 'button', title: label, 'aria-label': label, 'aria-pressed': pressed == null ? null : String(pressed),
    onmousedown: (event) => event.preventDefault(), onclick: () => runAction(action),
  }, [icon(ICONS[key])]);
  barTools.replaceChildren(
    tool('keypad', `${T('Keypad', 'Клавиатура')} (${MOD}K)`, 'keypad', keypadOpen),
    tool('help', `${T('Keyboard shortcuts', 'Сочетания клавиш')} (${MOD}/)`, 'help'),
    tool('gear', `${T('Settings', 'Настройки')} (${MOD},)`, 'settings'),
  );
  $('tape-title').textContent = T('Tape', 'Лента');
  clearTapeBtn.replaceChildren(icon(ICONS.trash, 16));
  clearTapeBtn.title = `${T('Clear tape', 'Очистить ленту')} (${MOD}${SHIFT}⌫)`;
  clearTapeBtn.setAttribute('aria-label', T('Clear tape', 'Очистить ленту'));
  input.placeholder = T('Try 12% of 340 or 5 km to mi', 'Например, 5 км в милях');
  input.setAttribute('aria-label', T('Expression', 'Выражение'));
}

function setMode(next) {
  if (!MODES().some(([id]) => id === next)) return;
  mode = next;
  store.set('mode', mode);
  renderBar();
  renderKeypad();
  renderTape();
  evaluate();
  updateMenu();
}

// ---------- Действия: кнопки, клавиатура, меню Pier — одни и те же ----------
const ACTIONS = {
  commit, clear: clearInput, backspace, negate,
  copy: () => copyResult(),
  clearTape,
  keypad: () => { keypadOpen = !keypadOpen; store.set('keypad', keypadOpen); renderKeypad(); renderBar(); updateMenu(); input.focus(); },
  angle: () => { settings.angle = settings.angle === 'deg' ? 'rad' : 'deg'; saveSettings(); evaluate(); updateMenu(); showToast(T(`Angles in ${angleName()}`, `Углы в ${angleName()}`)); },
  notation: () => {
    settings.notation = { auto: 'sci', sci: 'eng', eng: 'auto' }[settings.notation];
    saveSettings(); evaluate(); renderTape();
    showToast({ auto: T('Notation: auto', 'Запись: авто'), sci: T('Notation: scientific', 'Запись: научная'), eng: T('Notation: engineering', 'Запись: инженерная') }[settings.notation]);
  },
  settings: () => openSettings(),
  help: () => openHelp(),
  ontop: () => setOnTop(!onTop),
  'mode-basic': () => setMode('basic'), 'mode-scientific': () => setMode('scientific'),
  'mode-programmer': () => setMode('programmer'), 'mode-units': () => setMode('units'),
  'angle-deg': () => { settings.angle = 'deg'; saveSettings(); evaluate(); updateMenu(); },
  'angle-rad': () => { settings.angle = 'rad'; saveSettings(); evaluate(); updateMenu(); },
};
let lastAction = { id: '', at: 0 };
function runAction(id) {
  // Пункт меню Pier и keydown страницы могут прийти на одно нажатие — второй гасим.
  const now = performance.now();
  if (lastAction.id === id && now - lastAction.at < 120) return;
  lastAction = { id, at: now };
  ACTIONS[id]?.();
}

// ---------- Буфер обмена ----------
async function copyText(text, label = text) {
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; } catch { /* ниже — запасные пути */ }
  if (!ok && epwa?.clipboard?.write) {
    try { await epwa.clipboard.write([{ type: 'text/plain', data: text }]); ok = true; } catch { /* дальше */ }
  }
  if (!ok) {
    const area = el('textarea', { class: 'sr' });
    area.value = text;
    document.body.append(area);
    area.select();
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    area.remove();
    input.focus();
  }
  showToast(ok ? T(`Copied ${label}`, `Скопировано: ${label}`) : T('Couldn’t copy', 'Не удалось скопировать'));
}
function copyResult() {
  const view = input.value.trim() ? (lastError ? null : live?.view) : committed?.view;
  if (view) copyText(view.copy, view.text);
}

let toastTimer = 0;
function showToast(text) {
  toast.textContent = text;
  toast.classList.add('is-shown');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('is-shown'), 1600);
}

// Живая область: результат зачитывается, когда человек сделал паузу, а не на каждую цифру.
let announceTimer = 0;
let lastSaid = '';
function scheduleAnnounce() {
  clearTimeout(announceTimer);
  announceTimer = setTimeout(() => {
    if (!input.value.trim() || lastError || !live) return;
    const text = `${live.view.approx ? T('approximately', 'примерно') : T('equals', 'равно')} ${live.view.text}`;
    if (text !== lastSaid) say(text);
  }, 900);
}
function say(text) {
  lastSaid = text;
  announce.textContent = '';
  requestAnimationFrame(() => { announce.textContent = text; });
}

// ---------- Настройки ----------
function segControl(label, options, current, onPick) {
  return el('div', { class: 'field' }, [
    el('span', { class: 'field__label', text: label }),
    el('div', { class: 'seg', role: 'group', 'aria-label': label }, options.map(([value, text]) => el('button', {
      type: 'button', 'aria-pressed': String(current === value), text, onclick: () => onPick(value),
    }))),
  ]);
}

function openSettings() {
  const render = () => {
    const precision = el('select', { id: 'set-precision', onchange: (e) => { settings.precision = Number(e.target.value); apply(); } },
      [6, 8, 10, 12, 16, 20, 24, 32, 40].map((p) => el('option', { value: String(p), selected: settings.precision === p, text: String(p) })));
    settingsDialog.replaceChildren(el('form', { method: 'dialog', class: 'sheet__body' }, [
      el('header', { class: 'sheet__head' }, [
        el('h2', { text: T('Settings', 'Настройки') }),
        el('button', { class: 'iconBtn', value: 'close', 'aria-label': T('Close', 'Закрыть'), title: T('Close (Esc)', 'Закрыть (Esc)') }, [icon(ICONS.close)]),
      ]),
      el('div', { class: 'field' }, [el('label', { class: 'field__label', for: 'set-precision', text: T('Significant digits', 'Значащих цифр') }), precision]),
      segControl(T('Number notation', 'Запись чисел'), [['auto', T('Auto', 'Авто')], ['sci', T('Scientific', 'Научная')], ['eng', T('Engineering', 'Инженерная')]], settings.notation, (v) => { settings.notation = v; apply(); }),
      segControl(T('Digit grouping', 'Разряды'), [[true, '1,000'], [false, '1000']].map(([v, t]) => [v, settings.decimal === ',' && v ? '1 000' : t]), settings.group, (v) => { settings.group = v; apply(); }),
      segControl(T('Decimal separator', 'Десятичный разделитель'), [['.', T('Point 1.5', 'Точка 1.5')], [',', T('Comma 1,5', 'Запятая 1,5')]], settings.decimal, (v) => { settings.decimal = v; apply(); }),
      segControl(T('Angles', 'Углы'), [['deg', T('Degrees', 'Градусы')], ['rad', T('Radians', 'Радианы')], ['grad', T('Gradians', 'Грады')]], settings.angle, (v) => { settings.angle = v; apply(); }),
      segControl(T('Language', 'Язык'), [['en', 'English'], ['ru', 'Русский']], lang, (v) => { lang = v; store.set('lang', v); apply(); }),
      settings.decimal === ',' ? el('p', { class: 'field__note', text: T('With a decimal comma, separate function arguments with “;”: max(1,5; 2).', 'С десятичной запятой аргументы функций разделяются «;»: max(1,5; 2).') }) : null,
      epwa?.setAlwaysOnTop ? segControl(T('Window', 'Окно'), [[false, T('Normal', 'Обычное')], [true, T('Keep on top', 'Поверх всех')]], onTop, (v) => { setOnTop(v); render(); }) : null,
    ]));
  };
  const apply = () => { saveSettings(); renderAll(); render(); };
  render();
  if (!settingsDialog.open) settingsDialog.showModal();
}

// ---------- Справка ----------
function openHelp() {
  const keys = [
    ['Enter', T('Calculate and add to the tape', 'Посчитать и положить на ленту')],
    ['Esc', T('Clear the input', 'Очистить ввод')],
    ['↑ ↓', T('Previous expressions', 'Прошлые выражения')],
    [`${ALT}↑`, T('Go to the tape (then ↑↓, Enter to reuse, Delete)', 'Перейти на ленту (там ↑↓, Enter — вставить, Delete)')],
    [`${MOD}${SHIFT}C`, T('Copy the result (or ⌘C with nothing selected)', 'Скопировать результат (или ⌘C без выделения)').replace('⌘', MOD)],
    [realMac ? '⌘1 – ⌘4' : 'Alt+1 – Alt+4', T('Basic, Scientific, Programmer, Units', 'Обычный, инженерный, программист, единицы')],
    [`${MOD}K`, T('Show or hide the keypad', 'Показать или скрыть клавиатуру')],
    [`${MOD}D`, T('Degrees ↔ radians', 'Градусы ↔ радианы')],
    [`${MOD}E`, T('Notation: auto → scientific → engineering', 'Запись: авто → научная → инженерная')],
    [`${MOD}${SHIFT}⌫`, T('Clear the tape', 'Очистить ленту')],
    [`${MOD},`, T('Settings', 'Настройки')],
    [`${MOD}/`, T('This help', 'Эта справка')],
  ];
  const examples = [
    ['12% of 340', T('percent of', 'процент от')], ['340 + 12%', T('add a percent', 'прибавить процент')], ['20% off 80', T('discount', 'скидка')],
    ['(3+4)^2', T('powers', 'степени')], ['sqrt 2', T('functions without parentheses', 'функции без скобок')], ['sin 30°', T('degrees mark', 'знак градуса')],
    ['5 km to mi', T('convert units', 'перевод единиц')], ['5 ft 3 in to cm', T('mixed units', 'смешанные единицы')], ['100 °F to °C', T('temperature', 'температура')],
    ['1 GB / 100 Mbps to s', T('download time', 'время загрузки')], ['0xff + 0b101', T('hex and binary', 'шестнадцатеричные и двоичные')], ['255 to bin', T('show in another base', 'в другой системе')],
    ['today + 90 days', T('date arithmetic', 'даты')], ['2027-01-01 - today', T('days until', 'сколько дней до')], ['x = 4', T('variables', 'переменные')],
    ['ans * 2', T('previous result', 'прошлый результат')], ['#1 + #2', T('tape lines', 'строки ленты')], ['1/3 + 1/6', T('exact fractions', 'точные дроби')],
  ];
  helpDialog.replaceChildren(el('form', { method: 'dialog', class: 'sheet__body' }, [
    el('header', { class: 'sheet__head' }, [
      el('h2', { text: T('Keyboard and syntax', 'Клавиатура и синтаксис') }),
      el('button', { class: 'iconBtn', value: 'close', 'aria-label': T('Close', 'Закрыть'), title: T('Close (Esc)', 'Закрыть (Esc)') }, [icon(ICONS.close)]),
    ]),
    el('div', { class: 'help' }, [
      el('section', {}, [
        el('h3', { text: T('Keys', 'Клавиши') }),
        el('dl', { class: 'keys' }, keys.flatMap(([k, d]) => [el('dt', {}, [el('kbd', { text: k })]), el('dd', { text: d })])),
      ]),
      el('section', {}, [
        el('h3', { text: T('Try typing', 'Попробуйте') }),
        el('ul', { class: 'examples' }, examples.map(([expr, note]) => el('li', {}, [
          el('button', { type: 'button', class: 'example', onclick: () => { helpDialog.close(); setInput(expr); } }, [el('code', { text: expr }), el('span', { text: note })]),
        ]))),
        el('p', { class: 'help__more', text: T(
          'Functions: sin cos tan asin acos atan sinh … ln log log2 exp sqrt cbrt root abs round floor ceil min max avg gcd lcm nCr nPr hypot. Constants: pi e tau phi. Bitwise: & | xor ~ << >>. Units: length, mass, volume, area, speed, time, temperature, data, angles, energy, power, pressure.',
          'Функции: sin cos tan (tg ctg) asin acos atan sinh … ln log log2 exp sqrt cbrt root abs round floor ceil min max avg gcd lcm nCr nPr hypot. Константы: pi e tau phi. Битовые: & | xor ~ << >>. Единицы — длина, масса, объём, площадь, скорость, время, температура, данные, углы, энергия, мощность, давление; можно по-русски: 5 км в милях.') }),
      ]),
    ]),
  ]));
  if (!helpDialog.open) helpDialog.showModal();
}

// Диалоги закрываются щелчком по подложке.
for (const dialog of [settingsDialog, helpDialog]) {
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => input.focus());
}

// ---------- Клавиатура ----------
input.addEventListener('input', () => { historyIndex = null; evaluate(); });
input.addEventListener('scroll', () => { hl.scrollTop = input.scrollTop; });
input.addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  if (event.key === 'Enter' && !event.altKey) { event.preventDefault(); commit(); return; }
  if (event.key === 'Escape') { event.preventDefault(); clearInput(); return; }
  if (event.altKey && event.key === 'ArrowUp') {
    event.preventDefault();
    const items = tapeList.querySelectorAll('.line__main');
    if (items.length) { const last = items[items.length - 1]; items.forEach((b) => { b.tabIndex = -1; }); last.tabIndex = 0; last.focus(); }
    return;
  }
  const mod = realMac ? event.metaKey : event.ctrlKey;
  if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && !mod && !event.shiftKey) {
    // Многострочный ввод: стрелки двигают курсор, пока он не у края.
    const atTop = !input.value.slice(0, input.selectionStart).includes('\n');
    const atBottom = !input.value.slice(input.selectionEnd).includes('\n');
    if ((event.key === 'ArrowUp' && atTop) || (event.key === 'ArrowDown' && atBottom)) {
      if (historyStep(event.key === 'ArrowUp' ? -1 : 1)) event.preventDefault();
    }
    return;
  }
  // Оператор первым в пустом вводе — продолжение прошлого результата.
  if (!input.value.trim() && ans && !mod && !event.altKey && /^[+*/^×÷]$/.test(event.key)) {
    event.preventDefault();
    insert(event.key);
  }
  if (mod && !event.shiftKey && event.key.toLowerCase() === 'c' && input.selectionStart === input.selectionEnd) {
    event.preventDefault();
    copyResult();
  }
});

document.addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  const mod = realMac ? event.metaKey : event.ctrlKey;
  const key = event.key.toLowerCase();
  const inDialog = settingsDialog.open || helpDialog.open;
  let action = null;
  if ((mod || event.altKey) && !(mod && event.altKey) && !event.shiftKey && /^Digit[1-4]$/.test(event.code)) {
    action = ['mode-basic', 'mode-scientific', 'mode-programmer', 'mode-units'][Number(event.code.slice(5)) - 1];
  } else if (mod && !event.altKey) {
    if (key === 'k' && !event.shiftKey) action = 'keypad';
    else if (key === 'd' && !event.shiftKey) action = 'angle';
    else if (key === 'e' && !event.shiftKey) action = 'notation';
    else if (event.key === ',') action = 'settings';
    else if (event.key === '/' || event.key === '?') action = 'help';
    else if (key === 'c' && event.shiftKey) action = 'copy';
    else if ((event.key === 'Backspace' || event.key === 'Delete') && event.shiftKey) action = 'clearTape';
  } else if (event.key === 'F1') action = 'help';
  if (action) {
    if (inDialog) {
      if (action !== 'help' && action !== 'settings') return;
      event.preventDefault();
      // То же сочетание закрывает свой диалог, другое — переключает на другой.
      const same = (action === 'help' && helpDialog.open) || (action === 'settings' && settingsDialog.open);
      settingsDialog.close(); helpDialog.close();
      if (!same) runAction(action);
      return;
    }
    event.preventDefault();
    runAction(action);
    return;
  }
  // Печать вне поля ввода (после щелчка по ленте) — сразу в поле.
  if (!inDialog && document.activeElement !== input && !mod && !event.altKey && event.key.length === 1 && !/^(BUTTON|SELECT|INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || '')) {
    input.focus();
  }
});

resultBtn.addEventListener('click', () => copyResult());
clearTapeBtn.addEventListener('click', () => clearTape());

// Лента прилипает к низу (к свежим строкам), пока человек сам не прокрутил вверх;
// высота списка меняется вместе с дисплеем и клавиатурой.
// Следим и за самим списком, и за строками: шрифт и перенос меняют их высоту позже.
let stickTape = true;
const tapeResize = new ResizeObserver(() => { if (stickTape) tapeList.scrollTop = tapeList.scrollHeight; });
tapeResize.observe(tapeList);
tapeList.addEventListener('wheel', () => { requestAnimationFrame(() => { stickTape = tapeList.scrollTop + tapeList.clientHeight >= tapeList.scrollHeight - 6; }); }, { passive: true });
tapeList.addEventListener('keydown', () => { requestAnimationFrame(() => { stickTape = tapeList.scrollTop + tapeList.clientHeight >= tapeList.scrollHeight - 6; }); });

// ---------- Pier ----------
function updateMenu() {
  if (!epwa?.setMenu) return;
  try { setMenu(); } catch { /* меню — удобство, не обязанность */ }
}
function setMenu() {
  const item = (id, title, key, extra = {}) => ({ id, title, key, ...extra });
  const menu = epwa.setMenu([{
    title: T('Calculator', 'Калькулятор'),
    items: [
      item('copy', T('Copy Result', 'Скопировать результат'), 'c', { modifiers: ['cmd', 'shift'] }),
      item('clearTape', T('Clear Tape', 'Очистить ленту'), 'delete', { modifiers: ['cmd', 'shift'] }),
      { separator: true },
      ...MODES().map(([id, name], i) => item(`mode-${id}`, name, String(i + 1), { checked: mode === id })),
      { separator: true },
      item('angle-deg', T('Degrees', 'Градусы'), 'd', { checked: settings.angle === 'deg' }),
      item('angle-rad', T('Radians', 'Радианы'), undefined, { checked: settings.angle === 'rad' }),
      item('notation', T('Cycle Notation', 'Сменить запись чисел'), 'e'),
      { separator: true },
      item('keypad', T('Show Keypad', 'Показывать клавиатуру'), 'k', { checked: keypadOpen }),
      ...(epwa.setAlwaysOnTop ? [item('ontop', T('Keep on Top', 'Поверх всех окон'), 't', { modifiers: ['cmd', 'alt'], checked: onTop })] : []),
      { separator: true },
      item('help', T('Keyboard Shortcuts', 'Сочетания клавиш'), '/'),
    ].map((i) => (i.key === undefined ? (({ key, ...rest }) => rest)(i) : i)),
  }]);
  Promise.resolve(menu).catch(() => {});
}

function setOnTop(value) {
  onTop = value;
  store.set('onTop', value);
  try { Promise.resolve(epwa?.setAlwaysOnTop?.(value)).catch(() => {}); } catch { /* нет метода */ }
  updateMenu();
}

function setupPier() {
  if (!epwa) return;
  try {
    epwa.on?.('menu', ({ id }) => {
      if (id === 'angle-deg' && settings.angle === 'deg') return runAction('angle');
      runAction(id);
    });
    epwa.on?.('settings', () => runAction('settings'));
    Promise.resolve(epwa.setSettingsHandling?.(true)).catch(() => {});
    if (onTop) Promise.resolve(epwa.setAlwaysOnTop?.(true)).catch(() => {});
  } catch { /* старый Pier без части моста */ }
  updateMenu();
}

// ---------- Офлайн: сервис-воркер и кэш своих файлов ----------
async function setupOffline() {
  if (DEMO || !('serviceWorker' in navigator) || !window.caches) return;
  if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
  try {
    await navigator.serviceWorker.register('sw.js', { scope: './' });
    // Файлы с меткой ?v= неизменны — кладём в кэш то, что страница уже загрузила.
    const cache = await caches.open('calculator-v1');
    const urls = new Set([new URL('./', location.href).href]);
    for (const entry of performance.getEntriesByType('resource')) {
      const url = new URL(entry.name);
      if (url.origin === location.origin && /\.(js|css|png|webmanifest)$/.test(url.pathname)) urls.add(url.href);
    }
    for (const name of ['manifest.webmanifest', 'icon-192.png']) urls.add(new URL(name, location.href).href);
    await Promise.all([...urls].map((url) => cache.add(new Request(url, { cache: 'reload' })).catch(() => {})));
    // Старые версии тех же файлов (другая ?v=) — убрать.
    for (const request of await cache.keys()) {
      if (/[?&]v=/.test(request.url) && !urls.has(request.url)) await cache.delete(request);
    }
  } catch { /* офлайн-режим — приятное дополнение */ }
}

// ---------- Демо (скриншоты: ?demo) ----------
function seedDemo() {
  const lines = lang === 'ru'
    ? ['12% от 340', '5 км в милях', 'rate = 7.5%', '2400 * (1 + rate)^3', '0xff + 0b101', 'today + 90 дней', '1/3 + 1/6', 'sqrt 2']
    : ['12% of 340', '5 km to mi', 'rate = 7.5%', '2400 * (1 + rate)^3', '0xff + 0b101', 'today + 90 days', '1/3 + 1/6', 'sqrt 2'];
  for (const line of lines) {
    const result = calculate(line, context());
    if (!result.ok) continue;
    tape.push({ expr: line, value: serializeValue(result.value), assign: result.assign || undefined });
    tapeValues.push(result.value);
    ans = result.value;
    if (result.assign) vars.set(result.assign, result.value);
  }
  input.value = params.get('demo') && params.get('demo') !== '1' ? params.get('demo') : (lang === 'ru' ? '1 ГБ / 100 Мбит/с в мин' : '1 GB / 100 Mbps to min');
}

// ---------- Запуск ----------
function renderAll() {
  root.lang = lang;
  document.title = T('Calculator', 'Калькулятор');
  renderBar();
  renderKeypad();
  renderTape();
  evaluate();
  updateMenu();
}

if (DEMO) seedDemo();
else input.value = store.get('draft', '') || '';
if (tape.length && !input.value) {
  const i = tape.length - 1;
  const value = tapeValues[i];
  if (value) committed = { expr: tape[i].expr, assign: tape[i].assign, view: present({ value, view: viewOf(tape[i]) }, presentOpts(), lang) };
}
renderAll();
input.focus();
input.setSelectionRange(input.value.length, input.value.length);
setupPier();
setupOffline();
