// JSON для редактора: разбор с внятным местом ошибки и подсветка.
//
// Свой сканер, а не текст исключения JSON.parse: у WKWebView (окно Pier) он
// без позиции («JSON Parse error: Expected '}'»), у Chrome — в другой форме.
// Сканер только находит ошибку; значение всё равно строит JSON.parse.

class JSONSyntax extends Error {
  constructor(code, pos, detail = '') { super(code); this.code = code; this.pos = pos; this.detail = detail; }
}

function scan(text) {
  let i = 0;
  const ws = () => { while (i < text.length && ' \t\n\r'.includes(text[i])) i++; };
  const fail = (code, detail) => { throw new JSONSyntax(text[i] === undefined ? 'unexpectedEnd' : code, i, detail ?? text[i]); };
  function value() {
    ws();
    const c = text[i];
    if (c === '{') return object();
    if (c === '[') return array();
    if (c === '"') return string();
    if (c === '-' || (c >= '0' && c <= '9')) return number();
    for (const word of ['true', 'false', 'null']) {
      if (text.startsWith(word, i)) { i += word.length; return; }
    }
    fail('unexpectedChar');
  }
  function object() {
    i++; ws();
    if (text[i] === '}') { i++; return; }
    for (;;) {
      ws();
      if (text[i] === '}') fail('trailingComma', ',');
      if (text[i] !== '"') fail('expectedKey');
      string(); ws();
      if (text[i] !== ':') fail('expectedColon');
      i++; value(); ws();
      if (text[i] === ',') { i++; continue; }
      if (text[i] === '}') { i++; return; }
      fail('expectedCommaOrBrace');
    }
  }
  function array() {
    i++; ws();
    if (text[i] === ']') { i++; return; }
    for (;;) {
      ws();
      if (text[i] === ']') fail('trailingComma', ',');
      value(); ws();
      if (text[i] === ',') { i++; continue; }
      if (text[i] === ']') { i++; return; }
      fail('expectedCommaOrBracket');
    }
  }
  function string() {
    i++;
    for (;;) {
      const c = text[i];
      if (c === undefined) fail('unexpectedEnd');
      if (c === '"') { i++; return; }
      if (c === '\n' || c < ' ') fail('badString');
      if (c === '\\') {
        const e = text[i + 1];
        if (e === 'u') { if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) { i++; fail('badEscape', '\\u'); } i += 6; continue; }
        if (!'"\\/bfnrt'.includes(e ?? 'x')) { i++; fail('badEscape', '\\' + (e ?? '')); }
        i += 2; continue;
      }
      i++;
    }
  }
  function number() {
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i));
    if (!m || /[\d.]/.test(text[i + m[0].length] ?? '')) fail('badNumber');
    i += m[0].length;
  }
  ws();
  if (i === text.length) throw new JSONSyntax('empty', 0, '');
  value(); ws();
  if (i < text.length) fail('trailingContent');
}

/** → {ok: true, value} или {ok: false, code, pos, line, col, detail}. */
export function parseJSON(text) {
  try {
    scan(text);
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    const pos = error instanceof JSONSyntax ? error.pos : 0;
    const before = text.slice(0, pos).split('\n');
    return {
      ok: false, code: error instanceof JSONSyntax ? error.code : 'unexpectedChar', pos,
      line: before.length, col: before[before.length - 1].length + 1,
      detail: error instanceof JSONSyntax ? error.detail : '',
    };
  }
}

const escape = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

/** Подсветка: работает и на битом тексте (токены регуляркой). errorPos — место ошибки. */
export function highlight(text, errorPos = -1) {
  const re = /("(?:[^"\\\n]|\\.)*"?)(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b|([{}[\],])/g;
  let out = '';
  let last = 0;
  const push = (from, to, cls) => {
    let chunk = text.slice(from, to);
    if (errorPos >= from && errorPos < to) {
      const k = errorPos - from;
      const piece = (s, c) => (c ? `<span class="${c}">${escape(s)}</span>` : escape(s));
      out += piece(chunk.slice(0, k), cls) + `<mark class="j-err">${escape(chunk[k])}</mark>` + piece(chunk.slice(k + 1), cls);
      return;
    }
    out += cls ? `<span class="${cls}">${escape(chunk)}</span>` : escape(chunk);
  };
  for (let m; (m = re.exec(text));) {
    if (m.index > last) push(last, m.index, '');
    if (m[1] !== undefined) {
      push(m.index, m.index + m[1].length, m[2] ? 'j-key' : 'j-str');
      if (m[2]) push(m.index + m[1].length, m.index + m[0].length, 'j-punct');
    } else if (m[3] !== undefined) push(m.index, m.index + m[0].length, 'j-num');
    else if (m[4] !== undefined) push(m.index, m.index + m[0].length, 'j-lit');
    else push(m.index, m.index + m[0].length, 'j-punct');
    last = m.index + m[0].length;
  }
  if (last < text.length) push(last, text.length, '');
  if (errorPos >= text.length) out += '<mark class="j-err j-eof"> </mark>';
  // Завершающий перевод строки textarea показывает пустой строкой — pre тоже должен.
  return out + '\n';
}
