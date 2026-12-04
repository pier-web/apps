// Клиент облачного координатора (ТЗ 2.4, 6.2, 8.2). Интерфейс тот же, что у
// локального coordinator.js: движку и экрану всё равно, где координатор.
//
// Режимы (ТЗ 8.2):
//   online   — сервер отвечает (и внешние API — тогда это Online, нет — Degraded:
//              это видно по status.integrations / status.kiz, которые отдаёт сервер);
//   offline  — сервер недоступен: собираются только заказы из уже выданных
//              аренд (пакет leaseBatch) с неистёкшим TTL; новые заказы не берутся.
//
// Без связи изменения шага сборки применяются к локальной копии заказа и
// копятся в очереди (pending). После восстановления связи они повторяются теми
// же REST-вызовами с теми же `op` — сервер идемпотентен по op, поэтому повтор
// не создаёт дублей. Отказ сервера по существу (заказ отменили, пока место было
// без связи) — конфликт для старшего, а не тихая потеря.
//
// Проверка КИЗ в ГИС МТ — online-required: без связи код принимается только
// если организация явно разрешила отложенную проверку; тогда заказ не попадёт в
// поставку, пока сервер код не проверит.

import { CoordError, orderViewOf } from './coordinator.js';

const clone = (v) => JSON.parse(JSON.stringify(v));

/** Транспорт через fetch-подобную функцию: (url, init) → { status, json() }. */
export function httpTransport(fetchImpl, base, getToken) {
  return async function request(method, path, body) {
    let res;
    try {
      res = await fetchImpl(`${base.replace(/\/$/, '')}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}) },
        body: body == null ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      throw Object.assign(new Error('net.unreachable'), { network: true, cause: error });
    }
    const text = typeof res.text === 'function' ? await res.text() : res.data;
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (res.status >= 200 && res.status < 300) return data;
    if (data?.error?.code) throw new CoordError(data.error.code, data.error.params || {});
    // 5xx без кода, 502/504 от прокси — сервер по сути недоступен.
    if (res.status >= 500) throw Object.assign(new Error(`http.${res.status}`), { network: true });
    throw new CoordError(`http.${res.status}`);
  };
}

/**
 * @param {object} o
 * @param {function} o.request  (method, path, body) → JSON; сетевой сбой — ошибка с network: true
 * @param {object} o.store      store.js — пакет аренд, очередь, снимок (переживают перезапуск)
 * @param {object} [o.clock]
 * @param {number} [o.batchSize]
 * @param {number} [o.pollMs]
 */
export async function openRemoteCoordinator(o) {
  const clock = o.clock || { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (id) => clearTimeout(id) };
  const req = o.request;
  const batchSize = o.batchSize ?? 30;
  const listeners = new Set();
  const emit = (e) => { for (const fn of listeners) { try { fn(e); } catch { /* слушатель не ломает клиент */ } } };

  // Переживает перезапуск: без связи после перезагрузки ПК сборка продолжается.
  let snapshot = (await o.store.get('remote-snapshot')) || { orders: {}, leases: {}, marking: {}, supplies: {}, outbox: [], products: {}, counters: {}, workstations: {}, heads: {}, org: { settings: {} } };
  let batch = (await o.store.get('remote-batch')) || { leases: [], stickers: {} };   // LeaseResult[] и стикеры по orderId
  let pending = (await o.store.get('remote-pending')) || [];                         // [{ id, method, path, body, orderId }]
  let local = (await o.store.get('remote-local')) || { orders: {}, kiz: {} };        // правки заказов без связи
  let conflicts = (await o.store.get('remote-conflicts')) || [];
  const stickers = {};
  const status = { mode: 'online', integrations: {}, kiz: 'unknown', lastSync: null, pending: pending.length, conflicts: conflicts.length };
  let lastEvent = (await o.store.get('remote-last-event')) || 0;
  let timer = null;
  let flushing = null;

  const saveAll = () => Promise.all([
    o.store.put('remote-batch', batch), o.store.put('remote-pending', pending),
    o.store.put('remote-local', local), o.store.put('remote-conflicts', conflicts),
  ]);
  const now = () => clock.now();

  function setMode(mode) {
    if (status.mode === mode) return;
    status.mode = mode;
    emit({ type: 'mode', mode });
    emit({ type: 'changed' });
  }

  /** Вызов сервера; сетевой сбой переводит в offline и пробрасывается. */
  async function call(method, path, body) {
    try {
      const r = await req(method, path, body);
      setMode('online');
      return r;
    } catch (error) {
      if (error.network) setMode('offline');
      throw error;
    }
  }

  // ---------- Локальная копия заказа (для работы без связи) ----------

  const viewOf = (orderId) => local.orders[orderId] || batch.leases.find((l) => l.orderId === orderId)?.order || (snapshot.orders[orderId] ? orderViewOf(snapshot, snapshot.orders[orderId]) : null);
  const leaseOf = (leaseId) => batch.leases.find((l) => l.leaseId === leaseId) || null;
  const completeOf = (v) => v.items.every((it) => it.done >= it.qty) && v.units.every((u) => !(v.items.find((it) => it.barcode === u.barcode)?.product?.marked) || u.kizId);
  const needsKizOf = (v) => v.units.some((u) => v.items.find((it) => it.barcode === u.barcode)?.product?.marked && !u.kizId);
  function resultOf(lease, view) {
    return { orderId: view.id, leaseId: lease.leaseId, expiresAt: lease.expiresAt, stickerCode: view.stickerCode, labelVersion: view.labelVersion, needsKiz: needsKizOf(view), complete: completeOf(view), multi: view.multi, order: view };
  }
  function addUnit(view, barcode) {
    const v = clone(view);
    v.units.push({ barcode, kizId: null, kiz: null, check: null });
    const it = v.items.find((x) => x.barcode === barcode);
    it.done += 1;
    return v;
  }
  function requireLocalLease(orderId, leaseId) {
    const lease = leaseOf(leaseId);
    if (!lease || lease.orderId !== orderId || lease.expiresAt <= now()) throw new CoordError('lease.expired');
    const v = viewOf(orderId);
    if (!v || v.status === 'cancelled') throw new CoordError('order.cancelled');
    return { lease, view: v };
  }
  async function queue(entry) {
    pending.push({ id: `${now()}-${pending.length}`, ...entry });
    status.pending = pending.length;
    await saveAll();
  }
  async function remember(result) {
    if (result?.order) {
      local.orders[result.orderId] = result.order;
      await o.store.put('remote-local', local);
    }
    return result;
  }

  // ---------- Сборка ----------

  /**
   * Сначала — аренды из пакета: они уже наши и стикер уже скачан, это быстрее и
   * работает без связи. Потом — сервер.
   */
  async function matchAndLease({ barcode, instanceId, accepts = 'any', warehouse = null }) {
    const mine = batch.leases.find((l) => l.adoptedBy === instanceId);
    if (mine) return resultOf(mine, viewOf(mine.orderId));
    const free = batch.leases.find((l) => !l.adoptedBy && l.expiresAt > now() && viewOf(l.orderId)?.status !== 'cancelled'
      && viewOf(l.orderId)?.items.some((it) => it.barcode === barcode && it.done < it.qty));
    if (free) {
      // Первый экземпляр — обычный шаг /items: сервер (сейчас или после связи)
      // узнаёт о нём тем же идемпотентным вызовом.
      free.adoptedBy = instanceId;
      await saveAll();
      return addItem({ orderId: free.orderId, leaseId: free.leaseId, barcode, op: `${instanceId}:adopt` });
    }
    try {
      const r = await call('POST', '/v1/leases/match', { barcode, instanceId, accepts, warehouse });
      await fetchSticker(r.orderId);
      return remember(r);
    } catch (error) {
      // Без связи новые заказы не берутся (ТЗ 8.2) — только из пакета.
      if (error.network) throw new CoordError('order.offlineNoLease', { barcode });
      throw error;
    }
  }

  async function leaseNext({ instanceId, accepts = 'any', warehouse = null }) {
    const free = batch.leases.find((l) => (!l.adoptedBy || l.adoptedBy === instanceId) && l.expiresAt > now() && viewOf(l.orderId)?.status !== 'cancelled' && !completeOf(viewOf(l.orderId)));
    if (free) { free.adoptedBy = instanceId; await saveAll(); return resultOf(free, viewOf(free.orderId)); }
    try {
      const r = await call('POST', '/v1/leases/next', { instanceId, accepts, warehouse });
      await fetchSticker(r.orderId);
      return remember(r);
    } catch (error) {
      if (error.network) throw new CoordError('order.offlineNoLease');
      throw error;
    }
  }

  /** Шаг сборки: онлайн — на сервер; без связи — в локальную копию и очередь. */
  async function step(kind, orderId, leaseId, body, applyLocal) {
    const batchLease = leaseOf(leaseId);
    if (status.mode === 'online' || !batchLease) {
      try {
        const r = await call('POST', `/v1/orders/${encodeURIComponent(orderId)}/${kind}`, { leaseId, ...body });
        if (r?.order && batchLease) { local.orders[orderId] = r.order; await o.store.put('remote-local', local); }
        return kind === 'complete' || kind === 'sticker-printed' ? r : remember(r);
      } catch (error) {
        if (!error.network || !batchLease) throw error;
      }
    }
    const { lease, view } = requireLocalLease(orderId, leaseId);
    const out = applyLocal(view, lease);
    await queue({ method: 'POST', path: `/v1/orders/${encodeURIComponent(orderId)}/${kind}`, body: { leaseId, ...body }, orderId });
    return out;
  }

  const addItem = ({ orderId, leaseId, barcode, op }) => step('items', orderId, leaseId, { barcode, op }, (view, lease) => {
    const it = view.items.find((x) => x.barcode === barcode);
    if (!it) throw new CoordError('item.notInOrder', { barcode });
    if (it.done >= it.qty) throw new CoordError('item.alreadyComplete', { barcode });
    if (needsKizOf(view)) throw new CoordError('kiz.pending');
    const v = addUnit(view, barcode);
    local.orders[orderId] = v;
    return resultOf(lease, v);
  });

  const attachKiz = ({ orderId, leaseId, kizId, cis, gtin, raw, op }) => step('kiz', orderId, leaseId, { kizId, cis, gtin, raw, op }, (view, lease) => {
    // Без связи ГИС МТ недоступен: только если организация разрешила отложенную проверку.
    if (!snapshot.org?.settings?.deferKizCheck) throw new CoordError('kiz.checkUnavailable', { cause: 'offline' });
    const usedHere = Object.values(local.orders).some((v) => v.units.some((u) => u.kiz === cis));
    if (usedHere || Object.values(snapshot.marking || {}).some((m) => m.cis === cis && m.status !== 'quarantine')) throw new CoordError('kiz.used', { cis });
    const v = clone(view);
    const unit = v.units.find((u) => !u.kizId && v.items.find((it) => it.barcode === u.barcode)?.product?.marked);
    if (!unit) throw new CoordError('kiz.notExpected');
    const product = v.items.find((it) => it.barcode === unit.barcode).product;
    if (product.gtin !== gtin) throw new CoordError('kiz.wrongGtin', { expected: product.gtin, got: gtin });
    Object.assign(unit, { kizId, kiz: cis, check: 'deferred' });
    local.orders[orderId] = v;
    return resultOf(lease, v);
  });

  async function markStickerPrinted({ orderId }) {
    const v = viewOf(orderId);
    if (v) { local.orders[orderId] = { ...v, stickerPrinted: true }; await o.store.put('remote-local', local); }
    try { return await call('POST', `/v1/orders/${encodeURIComponent(orderId)}/sticker-printed`, {}); }
    catch (error) { if (!error.network) throw error; await queue({ method: 'POST', path: `/v1/orders/${encodeURIComponent(orderId)}/sticker-printed`, body: {}, orderId }); return { ok: true }; }
  }

  const complete = ({ orderId, leaseId }) => step('complete', orderId, leaseId, {}, (view) => {
    if (!completeOf(view)) throw new CoordError('order.incomplete');
    local.orders[orderId] = { ...view, status: 'assembled' };
    return { orderId, status: 'assembled', queued: true };
  });

  async function release({ orderId, leaseId, reason = 'released' }) {
    const b = leaseOf(leaseId);
    if (b) { b.adoptedBy = null; delete local.orders[orderId]; }
    try { return await call('POST', `/v1/leases/${encodeURIComponent(leaseId)}/release`, { orderId, reason }); }
    catch (error) { if (!error.network) throw error; await queue({ method: 'POST', path: `/v1/leases/${encodeURIComponent(leaseId)}/release`, body: { orderId, reason }, orderId }); return { ok: true }; }
  }

  async function renew({ leaseId }) {
    try { return await call('POST', `/v1/leases/${encodeURIComponent(leaseId)}/renew`, {}); }
    catch (error) { if (error.network && leaseOf(leaseId)) return { expiresAt: leaseOf(leaseId).expiresAt }; throw error; }
  }

  async function fetchSticker(orderId) {
    if (stickers[orderId] || batch.stickers[orderId]) return;
    try { stickers[orderId] = await call('GET', `/v1/orders/${encodeURIComponent(orderId)}/sticker`); } catch { /* стикер дозагрузит эффект печати */ }
  }

  async function sticker(orderId) {
    if (batch.stickers[orderId]) return batch.stickers[orderId];
    if (!stickers[orderId]) stickers[orderId] = await call('GET', `/v1/orders/${encodeURIComponent(orderId)}/sticker`);
    return stickers[orderId];
  }

  // ---------- Связь: опрос, очередь, пакет ----------

  /** Повтор очереди по порядку; бизнес-отказ — конфликт старшему, сетевой — стоп до следующего раза. */
  function flush() {
    if (flushing) return flushing;
    flushing = (async () => {
      while (pending.length) {
        const entry = pending[0];
        try {
          await req(entry.method, entry.path, entry.body);
        } catch (error) {
          if (error.network) { setMode('offline'); break; }
          conflicts.push({ orderId: entry.orderId, code: error.code, path: entry.path, at: now() });
          emit({ type: 'conflict', orderId: entry.orderId, code: error.code });
          // Остальные шаги этого заказа после отказа бессмысленны: один заказ — один конфликт.
          pending = [entry, ...pending.slice(1).filter((p) => p.orderId !== entry.orderId)];
          const v = viewOf(entry.orderId);
          if (v) local.orders[entry.orderId] = { ...v, status: 'cancelled' };
        }
        pending.shift();
        status.pending = pending.length;
        status.conflicts = conflicts.length;
        await saveAll();
      }
      // Собранные без связи заказы ушли на сервер — их аренды из пакета больше не наши.
      if (!pending.length) {
        const done = new Set(Object.values(local.orders).filter((v) => v.status === 'assembled' || v.status === 'cancelled').map((v) => v.id));
        batch.leases = batch.leases.filter((l) => !done.has(l.orderId));
        for (const id of done) { delete local.orders[id]; delete batch.stickers[id]; }
        await saveAll();
      }
    })().finally(() => { flushing = null; });
    return flushing;
  }

  async function refreshBatch() {
    batch.leases = batch.leases.filter((l) => l.expiresAt > now());
    const free = batch.leases.filter((l) => !l.adoptedBy).length;
    if (free >= batchSize / 2) return;
    const r = await call('POST', '/v1/leases/batch', { count: batchSize - free, accepts: o.accepts?.() || 'any', warehouse: o.warehouse?.() || null });
    for (const l of r.leases || []) if (!batch.leases.some((x) => x.leaseId === l.leaseId)) batch.leases.push(l);
    for (const st of r.stickers || []) batch.stickers[st.orderId] = st;
    await saveAll();
  }

  async function pollOnce() {
    try {
      const st = await call('GET', '/v1/state');
      snapshot = st;
      Object.assign(status, st.status || {}, { mode: 'online', pending: pending.length, conflicts: conflicts.length });
      status.lastSync = now();
      await o.store.put('remote-snapshot', snapshot);
      const events = await call('GET', `/v1/events?after=${lastEvent}`);
      for (const e of events || []) {
        lastEvent = Math.max(lastEvent, e.id || 0);
        if (e.type === 'order.cancelled') {
          const v = viewOf(e.data.orderId);
          if (v) { local.orders[e.data.orderId] = { ...v, status: 'cancelled' }; }
        }
        emit({ type: e.type, ...(e.data || {}) });
      }
      await o.store.put('remote-last-event', lastEvent);
      await flush();
      await refreshBatch().catch(() => {});
      emit({ type: 'synced' });
    } catch (error) {
      if (!error.network) throw error;
    }
  }

  function start(pollMs = o.pollMs ?? 5000) {
    const tick = async () => {
      try { await pollOnce(); } catch { /* разбор ошибок — в pollOnce */ }
      timer = clock.setTimeout(tick, pollMs);
    };
    tick();
  }

  // ---------- Консоль и прочее — прямо на сервер ----------

  const post = (path, body = {}) => call('POST', path, body);
  const returns = new Map();
  const docContent = new Map();
  const rememberReturn = (view) => { returns.set(view.returnId, view); return view; };
  return {
    kind: 'remote',
    matchAndLease, leaseNext, addItem, attachKiz, markStickerPrinted, renew, complete, release,
    expireLeases: async () => [],
    resolveReview: ({ orderId, action }) => post(`/v1/orders/${encodeURIComponent(orderId)}/review`, { action }),
    quarantineResolve: ({ kizId, decision }) => post(`/v1/marking/${encodeURIComponent(kizId)}/decision`, { decision }),
    cancelOrder: async () => null, // отмены приходят от площадки через сервер
    sticker,
    createSupply: (marketplace) => post('/v1/supplies', { marketplace }),
    openReturn: ({ code, instanceId }) => post('/v1/returns', { code, instanceId }).then(rememberReturn),
    returnItem: ({ returnId, barcode, op }) => post(`/v1/returns/${encodeURIComponent(returnId)}/items`, { barcode, op }).then(rememberReturn),
    returnKiz: ({ returnId, ...body }) => post(`/v1/returns/${encodeURIComponent(returnId)}/kiz`, body).then(rememberReturn),
    returnCondition: ({ returnId, condition, op }) => post(`/v1/returns/${encodeURIComponent(returnId)}/condition`, { condition, op }).then(rememberReturn),
    closeReturn: ({ returnId }) => post(`/v1/returns/${encodeURIComponent(returnId)}/close`),
    resolveReturn: ({ returnId, index, decision }) => post(`/v1/returns/${encodeURIComponent(returnId)}/resolve`, { index, decision }),
    returnOf: (id) => returns.get(id) || null,
    /** Содержимое документа берётся заранее: подпись должна покрыть ровно эти байты. */
    documentContent: (id) => docContent.get(id) ?? (call('GET', `/v1/documents/${encodeURIComponent(id)}/content`).then((r) => { docContent.set(id, r.content); emit({ type: 'changed' }); }), '{}'),
    signDocument: ({ documentId, signature, content }) => post(`/v1/documents/${encodeURIComponent(documentId)}/sign`, { signature, content }),
    setDocumentSender() {},
    scanForSupply: (supplyId, code) => post(`/v1/supplies/${encodeURIComponent(supplyId)}/scan`, { code }),
    closeSupply: (supplyId) => post(`/v1/supplies/${encodeURIComponent(supplyId)}/close`),
    sync: () => pollOnce().then(() => post('/v1/sync-now').catch(() => {})),
    runOutbox: async () => 0,
    registrationCode: () => post('/v1/registration-codes'),
    revokeWorkstation: (id) => post(`/v1/workstations/${encodeURIComponent(id)}/revoke`),
    registerWorkstation: async () => ({}),
    /** Журнал смены — на сервер целиком с последнего принятого места (ТЗ 5.5). */
    async acceptHead({ shift, records }) {
      if (!records?.length) return { ok: true };
      const head = snapshot.heads?.[shift]?.count || 0;
      return post(`/v1/journal/${encodeURIComponent(shift)}`, { records: records.filter((r) => r.seq > head) });
    },
    flush, pollOnce, start, refreshBatch,
    stop() { if (timer) clock.clearTimeout(timer); timer = null; },
    get state() { return { ...snapshot, conflicts }; },
    get status() { return status; },
    head: (workstation, shift) => snapshot.heads?.[shift] || null,
    order: (id) => viewOf(id),
    product: (barcode) => snapshot.products?.[barcode] || null,
    isStickerCode: (code) => Object.values(snapshot.orders || {}).some((x) => x.sticker?.code === code)
      || batch.leases.some((l) => l.order?.stickerCode === code) || Object.values(local.orders).some((v) => v.stickerCode === code),
    setKizChecker() {}, setIntegration() {},
    async update(fn) { fn(snapshot); },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    resolveConflict: async (index) => { conflicts.splice(index, 1); status.conflicts = conflicts.length; await saveAll(); },
    get batch() { return batch; },
  };
}
