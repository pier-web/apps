// Подписант (ТЗ 4.4, 6.5): сертификаты, подпись, сеанс ГИС МТ.
//
// Подпись делается локально через Pier (`epwa.sign`): ключ и PIN не покидают
// рабочее место подписанта, страница видит только сертификаты и готовую
// подпись. Провайдеры за одним интерфейсом: КриптоПро CSP (сертифицированное
// СКЗИ — по умолчанию для юридически значимого, ТЗ 11), jex (ГОСТ без CSP — по
// выбору клиента) и системные X.509.
//
// Сеанс ГИС МТ: токен выдаётся после подписи случайных данных и живёт
// ограниченное время (~10 ч). Истечение без продления переводит проверку КИЗ в
// Degraded, поэтому старший получает предупреждение заранее (warnBeforeMs).
// Модуль без DOM: часы, хранилище и подпись передаются снаружи (тесты, демо).

export const WARN_BEFORE_MS = 60 * 60 * 1000;

/** Сертификат для экрана: владелец, организация, срок, провайдер, пригодность. */
export function describeCertificate(c, now = Date.now()) {
  const subject = c.subject || {};
  const daysLeft = Math.floor((c.notAfter - now) / 86400000);
  return {
    id: c.id,
    owner: subject.commonName || subject.CN || subject.surname || '—',
    org: subject.organization || subject.O || '',
    inn: subject.inn || subject.INN || subject.innLe || '',
    issuer: c.issuer?.commonName || c.issuer?.CN || '',
    notAfter: c.notAfter,
    daysLeft,
    valid: !!c.valid && c.notAfter > now && !(c.notBefore > now),
    // Почему подписывать нельзя — чтобы серый сертификат объяснял себя сам.
    invalidReason: c.notAfter <= now ? 'expired' : c.notBefore > now ? 'notYet' : !c.valid ? 'invalid' : null,
    notBefore: c.notBefore,
    algorithm: c.algorithm || null,
    serial: c.serial || '',
    source: c.source || null,
    hardware: !!c.hardware,
    reader: c.reader || '',
    containerName: c.containerName || '',
    removable: !!c.removable,
    gost: c.kind === 'gost' || /^gost/.test(c.algorithm || ''),
    qualified: c.qualified !== false,
    provider: c.provider || (c.source === 'cryptopro' ? 'cryptopro' : c.kind === 'gost' ? 'jex' : 'system'),
  };
}

/**
 * Порядок в списке: годные ГОСТ-сертификаты КриптоПро → годные ГОСТ jex →
 * остальные годные → недействительные. Первый в списке — выбор по умолчанию.
 */
export function rankCertificates(list, now = Date.now()) {
  const score = (d) => (d.valid ? 0 : 100) + (d.gost ? 0 : 10) + (d.provider === 'cryptopro' ? 0 : 1);
  return list.map((c) => describeCertificate(c, now)).sort((a, b) => score(a) - score(b) || b.notAfter - a.notAfter);
}

/** Подпись через Pier: присоединённая CAdES-BES (как требует ГИС МТ для входа). */
export function pierSigner(epwa) {
  let cache = [];
  return {
    available: !!epwa?.sign,
    async certificates({ unlock = false } = {}) {
      const r = await epwa.sign.certificates(unlock ? { unlock: true } : undefined);
      cache = r.certificates || [];
      // readers — настоящие считыватели PC/SC: вставлен ли токен, сколько на нём контейнеров.
      return { certificates: cache, needsPin: !!r.needsPin, readers: r.readers || [], pcsc: r.pcsc !== false };
    },
    /** Pier показывает выбор папки контейнера и копирует его к себе (Pier 0.12+). */
    canAdd: typeof epwa?.sign?.addContainer === 'function',
    async addContainer() {
      const r = await epwa.sign.addContainer();
      return r.certificates || [];
    },
    async removeContainer(certId) {
      const cert = cache.find((c) => c.id === certId) || certId;
      return (await epwa.sign.removeContainer(cert)).removed;
    },
    async sign(certId, data, { detached = false, name } = {}) {
      const cert = cache.find((c) => c.id === certId) || certId;
      const r = await epwa.sign.sign(cert, data, { detached, name });
      return r.signature ?? r;
    },
  };
}

/** Демо-подписант: сертификат выдуманный, подпись — метка, а не криптография. */
export function demoSigner({ now = () => Date.now() } = {}) {
  const year = 365 * 86400000;
  const subject = { commonName: 'Сидорова Ольга Петровна', organization: 'ООО «Демо-продавец»', inn: '7700000000' };
  // Три типичных случая: ключ в КриптоПро, ключ на токене через jex и прошлогодний
  // сертификат, у которого истёк срок, — он виден, но объясняет, почему им нельзя.
  const certs = [
    { id: 'demo-cpro', kind: 'gost', algorithm: 'gost2012-256', provider: 'cryptopro', source: 'cryptopro', valid: true, qualified: true, subject,
      containerName: 'sidorova-2026', reader: 'Реестр', hardware: false,
      issuer: { commonName: 'Демо УЦ' }, notBefore: now() - year / 2, notAfter: now() + year / 2, serial: '01' },
    { id: 'demo-jex', kind: 'gost', algorithm: 'gost2012-256', provider: 'jex', source: 'token', valid: true, qualified: true, subject,
      reader: 'Рутокен ЭЦП 3.0', hardware: true,
      issuer: { commonName: 'Демо УЦ' }, notBefore: now() - year / 4, notAfter: now() + 200 * 86400000, serial: '03' },
    { id: 'demo-old', kind: 'gost', algorithm: 'gost2012-256', provider: 'cryptopro', source: 'cryptopro', valid: true, qualified: true, subject,
      containerName: 'sidorova-2025', reader: 'Реестр', hardware: false,
      issuer: { commonName: 'Демо УЦ' }, notBefore: now() - 2 * year, notAfter: now() - 30 * 86400000, serial: '02' },
  ];
  return {
    available: true,
    demo: true,
    async certificates() { return { certificates: certs, needsPin: false }; },
    async sign(certId, data) {
      const cert = certs.find((c) => c.id === certId);
      if (!cert?.valid || cert.notAfter < now()) throw Object.assign(new Error('sign.certExpired'), { code: 'sign.certExpired' });
      // Пауза вместо окна PIN настоящего провайдера: шаг подписи виден на экране.
      await new Promise((r) => setTimeout(r, 900));
      return btoa(`DEMO-CAdES:${certId}:${String(data).slice(0, 32)}`.padEnd(1200, '.'));
    },
  };
}

/**
 * Сеанс ГИС МТ. Хранит { token, expiresAt, cert, by } в store (в Pier — в
 * хранилище ключей системы), считает состояние и планирует предупреждение.
 *
 *   state: 'none'     — не входили;
 *          'online'   — токен действует;
 *          'expiring' — до истечения меньше warnBeforeMs: пора продлить;
 *          'expired'  — токен истёк: проверка КИЗ в Degraded.
 */
// Часы по умолчанию — обёртки: голый setTimeout, вызванный как метод объекта, браузер отвергает (Illegal invocation).
const realClock = { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) };

export function gismtSession({ secrets, clock = realClock, warnBeforeMs = WARN_BEFORE_MS, onChange = () => {} }) {
  let current = null;
  let timer = null;
  const stateOf = (s) => {
    if (!s?.token) return 'none';
    const left = s.expiresAt - clock.now();
    if (left <= 0) return 'expired';
    if (left <= warnBeforeMs) return 'expiring';
    return 'online';
  };
  function schedule() {
    if (timer) clock.clearTimeout(timer);
    timer = null;
    if (!current?.token) return;
    const left = current.expiresAt - clock.now();
    // Следующая смена состояния: начало предупреждения или истечение.
    const next = left > warnBeforeMs ? left - warnBeforeMs : left > 0 ? left : null;
    if (next != null) timer = clock.setTimeout(() => { onChange(api.status()); schedule(); }, next + 5);
  }
  const api = {
    async load() {
      try { current = JSON.parse((await secrets.get('gismt-session')) || 'null'); } catch { current = null; }
      schedule();
      return api.status();
    },
    status() {
      return { state: stateOf(current), expiresAt: current?.expiresAt ?? null, warnAt: current ? current.expiresAt - warnBeforeMs : null, cert: current?.cert ?? null, by: current?.by ?? null, at: current?.at ?? null, demo: !!current?.demo };
    },
    /** Токен для запросов; истёкший не отдаётся. */
    token() {
      return stateOf(current) === 'online' || stateOf(current) === 'expiring' ? current.token : null;
    },
    /**
     * Вход: получить данные → подписать выбранным сертификатом → обменять на токен.
     * authKey() → { uuid, data }, exchange(uuid, signature) → { token, expiresAt }.
     */
    async signIn({ signer, certId, authKey, exchange, user, demo = false }) {
      const { uuid, data } = await authKey();
      const signature = await signer.sign(certId, data, { detached: false, name: 'ГИС МТ' });
      const { token, expiresAt } = await exchange(uuid, signature);
      // demo — учебный сеанс демо-режима: входа в настоящий Честный знак не было,
      // и интерфейс обязан говорить это прямо, а не «вход выполнен».
      current = { token, expiresAt, cert: certId, by: user ?? null, at: clock.now(), ...(demo ? { demo: true } : {}) };
      await secrets.set('gismt-session', JSON.stringify(current));
      schedule();
      onChange(api.status());
      return api.status();
    },
    async signOut() {
      current = null;
      await secrets.delete('gismt-session');
      schedule();
      onChange(api.status());
    },
    /** Демо и тесты: сдвинуть истечение. */
    async setExpiry(expiresAt) {
      if (!current) return;
      current = { ...current, expiresAt };
      await secrets.set('gismt-session', JSON.stringify(current));
      schedule();
      onChange(api.status());
    },
    stop() { if (timer) clock.clearTimeout(timer); timer = null; },
  };
  return api;
}

/** Демо ГИС МТ для входа: те же шаги, что у True API, без сети. */
export function demoGismtAuth({ now = () => Date.now() } = {}) {
  return {
    async authKey() { return { uuid: `demo-${Math.random().toString(36).slice(2)}`, data: `RANDOM-${now()}` }; },
    async exchange(uuid, signature) {
      if (!signature) throw Object.assign(new Error('gismt.badSignature'), { code: 'gismt.badSignature' });
      return { token: `demo-token-${uuid}`, expiresAt: now() + 10 * 3600 * 1000 };
    },
  };
}
