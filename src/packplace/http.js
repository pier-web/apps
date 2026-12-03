// HTTP для интеграций: через epwa.net.fetch (запрос делает хост Pier, CSP
// страницы его не касается, токен не виден другим сайтам). Классификация
// ошибок — для очереди внешних действий (ТЗ 3.4):
//   4xx, кроме 408/429, — definite: площадка отказала, действие не выполнено;
//   5xx, 408, 429, обрыв сети — unknown: могло выполниться, сначала сверка.

export class HttpError extends Error {
  constructor(code, { status = 0, definite = false, body = null } = {}) {
    super(code);
    this.code = code;
    this.status = status;
    this.definite = definite;
    this.body = body;
  }
}

export function pierHttp(epwa) {
  return async function request(url, { method = 'GET', headers = {}, body = null, as = 'json', timeout = 30 } = {}) {
    let res;
    try {
      res = await epwa.net.fetch(url, {
        method,
        headers: { Accept: as === 'json' ? 'application/json' : '*/*', ...(body != null && typeof body !== 'string' && !(body instanceof Uint8Array) ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body == null ? undefined : (typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body)),
        timeout,
        as: as === 'bytes' ? 'bytes' : 'text',
      });
    } catch (error) {
      throw new HttpError('net.unreachable', { definite: false, body: String(error?.message || error) });
    }
    if (res.status >= 200 && res.status < 300) {
      if (as === 'bytes') return res.body ?? res.data;
      const text = typeof res.text === 'function' ? await res.text() : res.data;
      if (as === 'text') return text;
      return text ? JSON.parse(text) : null;
    }
    const definite = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
    let detail = null;
    try { detail = typeof res.text === 'function' ? await res.text() : res.data; } catch { /* тело ошибки не обязательно */ }
    throw new HttpError(`http.${res.status}`, { status: res.status, definite, body: detail });
  };
}
