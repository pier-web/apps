// Строки интерфейса — только через ключи в формате ICU MessageFormat (ТЗ 8.5):
// подстановки {name}, {n, number}, {n, plural, one {…} few {…} other {…}} с #,
// {x, select, a {…} other {…}}; вложение допускается. Библиотеки нет: нужное
// подмножество — сотня строк, а приложение собирается без сборщика.
//
// Язык — свойство оператора, поэтому переводчик создаётся на язык и
// переключается при входе без перезапуска (createTranslator).

const cache = new Map();

/** Разбор сообщения в дерево: строки и узлы { arg, type, options }. */
export function parseMessage(text) {
  let i = 0;
  function parseNodes(inPlural) {
    const nodes = [];
    let buf = '';
    while (i < text.length) {
      const ch = text[i];
      if (ch === '{') {
        if (buf) { nodes.push(buf); buf = ''; }
        i++;
        nodes.push(parseArg());
      } else if (ch === '}') {
        break;
      } else if (ch === '#' && inPlural) {
        if (buf) { nodes.push(buf); buf = ''; }
        nodes.push({ hash: true });
        i++;
      } else if (ch === "'" && text[i + 1] === "'") {
        buf += "'"; i += 2;
      } else if (ch === "'" && /[{}#]/.test(text[i + 1] || '')) {
        // 'текст' — экранирование до следующего апострофа
        const end = text.indexOf("'", i + 1);
        buf += text.slice(i + 1, end < 0 ? text.length : end);
        i = end < 0 ? text.length : end + 1;
      } else {
        buf += ch; i++;
      }
    }
    if (buf) nodes.push(buf);
    return nodes;
  }
  function skipWs() { while (/\s/.test(text[i] || '')) i++; }
  function word() {
    skipWs();
    const start = i;
    while (i < text.length && !/[\s,{}]/.test(text[i])) i++;
    return text.slice(start, i);
  }
  function parseArg() {
    const arg = word();
    skipWs();
    if (text[i] === '}') { i++; return { arg }; }
    if (text[i] !== ',') throw new SyntaxError(`ICU: expected , after ${arg} at ${i}`);
    i++;
    const type = word();
    skipWs();
    if (text[i] === '}') { i++; return { arg, type }; }
    if (text[i] !== ',') throw new SyntaxError(`ICU: expected , after type at ${i}`);
    i++;
    const options = {};
    let offset = 0;
    for (;;) {
      skipWs();
      if (text[i] === '}') { i++; break; }
      const key = word();
      if (!key) throw new SyntaxError(`ICU: bad option at ${i}`);
      if (key.startsWith('offset:')) { offset = Number(key.slice(7)); continue; }
      skipWs();
      if (text[i] !== '{') throw new SyntaxError(`ICU: expected { after ${key} at ${i}`);
      i++;
      options[key] = parseNodes(type === 'plural' || type === 'selectordinal');
      if (text[i] !== '}') throw new SyntaxError(`ICU: unclosed option ${key}`);
      i++;
    }
    if (!('other' in options)) throw new SyntaxError(`ICU: ${arg} needs an "other" option`);
    return { arg, type, options, offset };
  }
  const nodes = parseNodes(false);
  if (i < text.length) throw new SyntaxError(`ICU: unexpected } at ${i}`);
  return nodes;
}

function render(nodes, values, locale, hashValue) {
  let out = '';
  for (const node of nodes) {
    if (typeof node === 'string') { out += node; continue; }
    if (node.hash) { out += new Intl.NumberFormat(locale).format(hashValue); continue; }
    const value = values?.[node.arg];
    if (!node.type) { out += value == null ? '' : String(value); continue; }
    if (node.type === 'number') { out += new Intl.NumberFormat(locale).format(Number(value)); continue; }
    if (node.type === 'plural' || node.type === 'selectordinal') {
      const n = Number(value) - node.offset;
      const exact = node.options[`=${Number(value)}`];
      const rule = new Intl.PluralRules(locale, { type: node.type === 'plural' ? 'cardinal' : 'ordinal' }).select(n);
      out += render(exact || node.options[rule] || node.options.other, values, locale, n);
      continue;
    }
    if (node.type === 'select') {
      out += render(node.options[String(value)] || node.options.other, values, locale, hashValue);
      continue;
    }
    out += value == null ? '' : String(value);
  }
  return out;
}

/** Отформатировать сообщение ICU. */
export function formatMessage(text, values, locale) {
  let parsed = cache.get(text);
  if (!parsed) { parsed = parseMessage(text); cache.set(text, parsed); }
  return render(parsed, values, locale);
}

/**
 * Переводчик на язык: запасной порядок — язык оператора → язык организации →
 * английский (ТЗ 8.5). Нет ключа нигде — сам ключ в квадратных скобках: такая
 * строка на экране сразу видна и ловится тестом.
 */
export function createTranslator(catalogs, chain) {
  const langs = [...new Set(chain.filter(Boolean).concat('en'))];
  const t = (key, values) => {
    for (const lang of langs) {
      const text = catalogs[lang]?.[key];
      if (text != null) return formatMessage(text, values, lang === 'pseudo' ? 'en' : lang);
    }
    return `[${key}]`;
  };
  t.lang = langs[0];
  t.has = (key) => langs.some((lang) => catalogs[lang]?.[key] != null);
  return t;
}

/**
 * Псевдолокаль: каждая строка длиннее на ~40% и с диакритикой, но ICU-разметка
 * цела. На ней видно и обрезанные строки, и текст, вшитый мимо каталога.
 */
export function pseudoCatalog(base) {
  const map = { a: 'á', e: 'é', i: 'í', o: 'ó', u: 'ú', A: 'Á', E: 'É', O: 'Ó', c: 'ç', n: 'ñ', s: 'š', y: 'ý' };
  const stretch = (s) => {
    const accented = s.replace(/[aeiouAEOcnsy]/g, (ch) => map[ch]);
    const pad = '·'.repeat(Math.ceil(s.length * 0.4));
    return accented + pad;
  };
  const transform = (nodes) => nodes.map((node) => {
    if (typeof node === 'string') return stretch(node);
    if (node.options) {
      const options = {};
      for (const [k, v] of Object.entries(node.options)) options[k] = transform(v);
      return { ...node, options };
    }
    return node;
  });
  const serialize = (nodes) => nodes.map((node) => {
    if (typeof node === 'string') return node.replace(/[{}#']/g, (ch) => `'${ch}'`);
    if (node.hash) return '#';
    if (!node.type) return `{${node.arg}}`;
    if (!node.options) return `{${node.arg}, ${node.type}}`;
    const opts = Object.entries(node.options).map(([k, v]) => `${k} {${serialize(v)}}`).join(' ');
    return `{${node.arg}, ${node.type},${node.offset ? ` offset:${node.offset}` : ''} ${opts}}`;
  }).join('');
  const out = {};
  for (const [key, text] of Object.entries(base)) out[key] = `[${serialize(transform(parseMessage(text)))}]`;
  return out;
}
