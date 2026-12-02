// HTTP/1.1 для медиасервера: разбор запросов из потока байтов сокета, Range,
// заголовки ответа. Без DOM и без Node — те же функции работают в странице и в тестах.

const CRLF2 = [13, 10, 13, 10];
export const MAX_HEAD = 16 * 1024;     // телевизоры шлют короткие заголовки; больше — мусор или атака
export const MAX_BODY = 256 * 1024;    // SOAP-запросы — сотни байт

const latin1 = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return s;
};

function indexOfSeq(bytes, seq, from = 0) {
  outer: for (let i = from; i <= bytes.length - seq.length; i++) {
    for (let j = 0; j < seq.length; j++) if (bytes[i + j] !== seq[j]) continue outer;
    return i;
  }
  return -1;
}

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/**
 * Разбор заголовка запроса: стартовая строка и поля (имена — в нижнем регистре,
 * повторы склеиваются через запятую, как в RFC 9110 5.3).
 */
export function parseHead(text) {
  const lines = text.split(/\r?\n/);
  const start = /^([A-Z-]+) (\S+) HTTP\/(\d)\.(\d)$/.exec(lines.shift() || '');
  if (!start) throw new HttpError(400, 'Bad request line');
  const headers = {};
  for (const line of lines) {
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) throw new HttpError(400, 'Bad header line');
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers[name] = name in headers ? `${headers[name]}, ${value}` : value;
  }
  const [, method, target, major, minor] = start;
  let path = target;
  let query = '';
  const q = target.indexOf('?');
  if (q >= 0) { path = target.slice(0, q); query = target.slice(q + 1); }
  // Абсолютная форма (GET http://host/x) встречается у прокси и некоторых плееров.
  const absolute = /^https?:\/\/[^/]+(\/.*)?$/i.exec(path);
  if (absolute) path = absolute[1] || '/';
  try { path = decodeURIComponent(path); } catch { throw new HttpError(400, 'Bad path'); }
  return { method, path, query, version: `${major}.${minor}`, headers };
}

/** Соединение остаётся открытым после ответа? HTTP/1.1 — да, если не Connection: close; 1.0 — только keep-alive. */
export function keepAlive(request) {
  const connection = String(request.headers.connection || '').toLowerCase();
  if (request.version === '1.0') return /\bkeep-alive\b/.test(connection);
  return !/\bclose\b/.test(connection);
}

/**
 * Поток запросов одного соединения: push(bytes) → разобранные целиком запросы
 * ({ method, path, query, version, headers, body: Uint8Array }). Неполный остаётся
 * ждать следующих байтов; несколько подряд (pipelining) — все в одном вызове.
 */
export class RequestParser {
  constructor() { this.buffer = new Uint8Array(0); }

  push(chunk) {
    if (chunk && chunk.length) {
      const next = new Uint8Array(this.buffer.length + chunk.length);
      next.set(this.buffer);
      next.set(chunk, this.buffer.length);
      this.buffer = next;
    }
    const out = [];
    for (;;) {
      // Пустые строки между запросами допустимы (RFC 9112 2.2).
      let skip = 0;
      while (skip + 1 < this.buffer.length && this.buffer[skip] === 13 && this.buffer[skip + 1] === 10) skip += 2;
      if (skip) this.buffer = this.buffer.subarray(skip);
      const end = indexOfSeq(this.buffer, CRLF2);
      if (end < 0) {
        if (this.buffer.length > MAX_HEAD) throw new HttpError(431, 'Header too large');
        break;
      }
      if (end > MAX_HEAD) throw new HttpError(431, 'Header too large');
      const request = parseHead(latin1(this.buffer.subarray(0, end)));
      let bodyStart = end + 4;
      let body = new Uint8Array(0);
      if (/\bchunked\b/i.test(request.headers['transfer-encoding'] || '')) {
        const decoded = decodeChunked(this.buffer, bodyStart);
        if (!decoded) break;
        body = decoded.body;
        bodyStart = decoded.end;
      } else {
        const length = request.headers['content-length'] === undefined ? 0 : Number(request.headers['content-length']);
        if (!Number.isInteger(length) || length < 0) throw new HttpError(400, 'Bad Content-Length');
        if (length > MAX_BODY) throw new HttpError(413, 'Body too large');
        if (this.buffer.length < bodyStart + length) break;
        body = this.buffer.slice(bodyStart, bodyStart + length);
        bodyStart += length;
      }
      request.body = body;
      out.push(request);
      this.buffer = this.buffer.slice(bodyStart);
    }
    return out;
  }
}

/** Тело chunked (RFC 9112 7.1); null — пришло ещё не всё. */
function decodeChunked(bytes, from) {
  const parts = [];
  let total = 0;
  let pos = from;
  for (;;) {
    const lineEnd = indexOfSeq(bytes, [13, 10], pos);
    if (lineEnd < 0) return null;
    const size = parseInt(latin1(bytes.subarray(pos, lineEnd)).split(';')[0].trim(), 16);
    if (!Number.isFinite(size) || size < 0) throw new HttpError(400, 'Bad chunk');
    pos = lineEnd + 2;
    if (size === 0) {
      // Хвостовые поля нам не нужны: дочитать до пустой строки.
      const tail = indexOfSeq(bytes, [13, 10], pos);
      if (tail < 0) return null;
      if (tail === pos) pos += 2;
      else {
        const end = indexOfSeq(bytes, CRLF2, pos);
        if (end < 0) return null;
        pos = end + 4;
      }
      break;
    }
    if (bytes.length < pos + size + 2) return null;
    total += size;
    if (total > MAX_BODY) throw new HttpError(413, 'Body too large');
    parts.push(bytes.subarray(pos, pos + size));
    pos += size + 2;
  }
  const body = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { body.set(p, at); at += p.length; }
  return { body, end: pos };
}

/**
 * Range (RFC 9110 14.1.2) для файла size байт:
 *   null — заголовка нет или он не bytes= (отдать файл целиком, 200);
 *   { start, end } — один диапазон, end включительно (206);
 *   { unsatisfiable: true } — за пределами файла (416).
 * Несколько диапазонов (multipart/byteranges) телевизоры не просят; берём первый.
 */
export function parseRange(header, size) {
  if (header == null || header === '') return null;
  const m = /^\s*bytes\s*=\s*(.+)$/i.exec(String(header));
  if (!m) return null;
  const first = m[1].split(',')[0].trim();
  const r = /^(\d*)\s*-\s*(\d*)$/.exec(first);
  if (!r || (r[1] === '' && r[2] === '')) return null;
  if (r[1] === '') {
    // Суффикс: последние N байт.
    const n = Number(r[2]);
    if (n === 0 || size === 0) return { unsatisfiable: true };
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(r[1]);
  let end = r[2] === '' ? size - 1 : Number(r[2]);
  if (start >= size) return { unsatisfiable: true };
  if (end < start) return null;
  if (end >= size) end = size - 1;
  return { start, end };
}

/** Дата для заголовка Date (IMF-fixdate). */
export const httpDate = (ms = Date.now()) => new Date(ms).toUTCString();

const REASONS = {
  200: 'OK', 206: 'Partial Content', 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found',
  405: 'Method Not Allowed', 412: 'Precondition Failed', 413: 'Content Too Large', 416: 'Range Not Satisfiable',
  431: 'Request Header Fields Too Large', 500: 'Internal Server Error', 501: 'Not Implemented', 503: 'Service Unavailable',
};

/** Заголовок ответа целиком, с пустой строкой в конце. headers — пары [имя, значение] или объект. */
export function responseHead(status, headers) {
  const lines = [`HTTP/1.1 ${status} ${REASONS[status] || 'Status'}`];
  for (const [name, value] of Array.isArray(headers) ? headers : Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    lines.push(`${name}: ${String(value).replace(/[\r\n]+/g, ' ')}`);
  }
  return `${lines.join('\r\n')}\r\n\r\n`;
}

/** Заголовок и тело в одном куске байтов: Content-Length — по байтам UTF-8, не по символам. */
export function encodeResponse(status, headers, body = '') {
  const bodyBytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  const head = new TextEncoder().encode(responseHead(status, [...(Array.isArray(headers) ? headers : Object.entries(headers)), ['Content-Length', bodyBytes.length]]));
  const out = new Uint8Array(head.length + bodyBytes.length);
  out.set(head);
  out.set(bodyBytes, head.length);
  return out;
}
