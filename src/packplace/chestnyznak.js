// ГИС МТ «Честный знак» (True API): авторизация подписью УКЭП и проверка КИЗ.
//
// Авторизация (ТЗ 6.5): подписант получает случайные данные, подписывает их
// присоединённой подписью CAdES через epwa.sign (ключ и PIN не покидают Pier)
// и меняет подпись на токен с ограниченным сроком. В локальном варианте
// (ТЗ 2.4) подписант и сборщик на одном ПК: токен лежит в хранилище ОС
// (epwa.secrets), а получить его может только вошедший подписант.
//
// Проверка при сборке: статус «в обороте», владелец — организация, GTIN —
// товар заказа (GTIN сверяет координатор). Результат кешируется на смену.
//
// ВНИМАНИЕ: пути взяты из публичной документации True API и не проверены с
// УКЭП пилотного продавца — этап 1 (ТЗ 9.3). Юридический статус подписи через
// jex — открытый вопрос ТЗ 11; для юридически значимых документов по
// умолчанию — КриптоПро.

export const GISMT = {
  production: 'https://markirovka.crpt.ru',
  sandbox: 'https://markirovka.sandbox.crptech.ru',
};

/**
 * Шаги входа True API для gismtSession (signer.js): authKey() → { uuid, data } —
 * случайные данные для подписи; exchange(uuid, signature) → { token, expiresAt }.
 */
export function gismtAuth({ http, base = GISMT.production }) {
  return {
    authKey: () => http(`${base}/api/v3/true-api/auth/key`),
    async exchange(uuid, signature) {
      const r = await http(`${base}/api/v3/true-api/auth/simpleSignIn`, { method: 'POST', body: { uuid, data: signature } });
      // Токен живёт 10 часов; продлевать заранее — до конца смены.
      return { token: r.token, expiresAt: Date.now() + 10 * 3600 * 1000 };
    },
  };
}

/** Проверяльщик КИЗ для координатора: check(cis) → { status }. */
export function kizChecker({ http, base = GISMT.production, token, inn }) {
  return {
    async check(cis) {
      // Нет действующего токена — проверка недоступна (Degraded), а не «код плохой».
      const bearer = token();
      if (!bearer) throw Object.assign(new Error('gismt.noToken'), { code: 'gismt.noToken' });
      const list = await http(`${base}/api/v4/true-api/cises/info`, { method: 'POST', body: [cis], headers: { Authorization: `Bearer ${bearer}` } });
      const info = (Array.isArray(list) ? list[0] : list)?.cisInfo || {};
      if (!info.status) return { status: 'notInCirculation' };
      if (info.status !== 'INTRODUCED') return { status: 'notInCirculation', gisStatus: info.status };
      if (inn && info.ownerInn && info.ownerInn !== inn) return { status: 'foreignOwner' };
      return { status: 'ok', gtin: info.gtin };
    },
  };
}

/**
 * Отправка документов в ГИС МТ (ТЗ 6.5): тело документа и откреплённая подпись
 * подписанта. Ключ идемпотентности — идентификатор документа; повторная
 * отправка — только после запроса статуса предыдущей (coordinator.runDocumentTask).
 * pg — товарная группа (lp — лёгкая промышленность, shoes — обувь…).
 */
export function documentSender({ http, base = GISMT.production, token, pg = 'lp' }) {
  const auth = () => {
    const bearer = token();
    if (!bearer) throw Object.assign(new Error('gismt.noToken'), { code: 'gismt.noToken' });
    return { Authorization: `Bearer ${bearer}` };
  };
  const b64 = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
  return {
    async send({ type, content, signature }) {
      const id = await http(`${base}/api/v3/true-api/lk/documents/create?pg=${encodeURIComponent(pg)}`, {
        method: 'POST', as: 'text', headers: auth(),
        body: { document_format: 'MANUAL', product_document: b64(content), type, signature },
      });
      return { gisId: String(id).trim().replace(/^"|"$/g, '') };
    },
    async status(gisId) {
      try {
        const r = await http(`${base}/api/v4/true-api/doc/${encodeURIComponent(gisId)}/info?pg=${encodeURIComponent(pg)}`, { headers: auth() });
        const st = (Array.isArray(r) ? r[0] : r)?.status;
        if (st === 'CHECKED_OK') return 'accepted';
        if (st === 'CHECKED_NOT_OK' || st === 'PROCESSING_ERROR' || st === 'CANCELLED') return 'rejected';
        return 'processing';
      } catch (error) {
        if (error?.status === 404) return 'notFound';
        throw error;
      }
    },
  };
}
