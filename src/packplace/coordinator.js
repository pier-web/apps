// Координатор (ТЗ 2, 2.4, 6.2): всё, что делят между собой рабочие места, —
// аренды заказов, коды маркировки, поставки, очередь внешних действий,
// последний принятый хеш журнала. Это локальный вариант (одно место, тот же
// ПК): тот же интерфейс, что у облачного, поэтому движку и экрану всё равно,
// где он работает. ТЗ 2.4 называет его запасным путём — «координатор на
// TypeScript внутри веб-приложения», пока Pier не умеет запускать свой процесс.
//
// Главные правила:
// - заказ собирает только держатель действующей аренды; завершение по
//   истёкшей аренде не принимается;
// - истёкшая аренда возвращает заказ в пул, но если стикер уже напечатан —
//   заказ уходит на разбор старшему (физически стикер существует);
// - один КИЗ — один экземпляр товара во всей организации;
// - внешние действия (передача КИЗ, статусы, поставки) идут через очередь с
//   ключом идемпотентности; результат unknown — сначала сверка, потом повтор.
//
// Ошибки — коды с параметрами (ТЗ 8.5), текст собирает интерфейс.

import { ulid } from './events.js';

export const LEASE_TTL_MS = 10 * 60 * 1000;

export class CoordError extends Error {
  constructor(code, params = {}) { super(code); this.code = code; this.params = params; }
}

const clone = (v) => JSON.parse(JSON.stringify(v));

function emptyState() {
  return {
    version: 1,
    org: { id: '', name: '', inn: '', settings: { deferKizCheck: false, languages: ['ru', 'en'] } },
    products: {},     // штрихкод → { barcode, gtin, name, color, size, marked, photo, sku }
    orders: {},       // id → заказ
    leases: {},       // id → { id, orderId, workstation, instanceId, expiresAt, createdAt }
    marking: {},      // kizId → { id, cis, gtin, orderId, status: reserved|attached|quarantine, raw }
    kizCache: {},     // cis → { result, at } — на смену (ТЗ 6.5)
    supplies: {},
    outbox: [],
    heads: {},        // `${workstation}/${shift}` → { hash, count, at }
    workstations: {},
    registrations: {},
    counters: { assembled: 0 },
    returns: {},      // id → возврат (ТЗ 6.7)
    usedCis: {},      // cis → orderId: коды вынесенных заказов (уникальность КИЗ остаётся)
    documents: {},    // id → документ ГИС МТ на подпись и отправку
  };
}


const totalUnitsOf = (order) => order.items.reduce((n, it) => n + it.qty, 0);
function remainingUnits(order) {
  const left = {};
  for (const it of order.items) left[it.barcode] = (left[it.barcode] || 0) + it.qty;
  for (const u of order.units) left[u.barcode] -= 1;
  return left;
}

/** Заказ в виде для рабочего места (OrderView из API.md). Чистая функция: её же строит клиент облачного координатора из снимка. */
/**
 * Срочные заказы: свободные (не взяты в сборку), срок отгрузки ближе порога
 * или уже прошёл. В режиме «от товара» порядок между товарами задаёт то, что
 * лежит перед упаковщиком, — без этого заказ с кружкой мог ждать, пока не
 * кончится коробка футболок. Порог — org.settings.urgentHours (4 ч).
 */
export const URGENT_HOURS = 4;
export function urgentOrders(s, now = Date.now()) {
  const hours = Number(s.org?.settings?.urgentHours) || URGENT_HOURS;
  const limit = now + hours * 3600 * 1000;
  return Object.values(s.orders)
    .filter((ord) => ord.status === 'new' && !ord.lease && ord.shipBy && Date.parse(ord.shipBy) <= limit)
    .sort((a, b) => Date.parse(a.shipBy) - Date.parse(b.shipBy));
}

export function orderViewOf(s, order) {
  const left = remainingUnits(order);
  return {
    id: order.id,
    marketplace: order.marketplace,
    externalId: order.externalId,
    shipBy: order.shipBy,
    status: order.status,
    stickerCode: order.sticker?.code ?? null,
    labelVersion: order.sticker?.version ?? 0,
    stickerPrinted: !!order.stickerPrinted,
    items: order.items.map((it) => ({
      barcode: it.barcode,
      qty: it.qty,
      done: it.qty - Math.max(0, left[it.barcode] ?? 0),
      product: (s.products[it.barcode] || null),
    })),
    units: order.units.map((u) => ({ barcode: u.barcode, kizId: u.kizId || null, kiz: u.kizId ? s.marking[u.kizId]?.cis : null, check: u.kizId ? s.marking[u.kizId]?.check || null : null })),
    multi: totalUnitsOf(order) > 1,
  };
}


/**
 * @param {object} o
 * @param {object} o.store          store.js — документ 'coordinator' и стикеры 'sticker-<id>'
 * @param {object} [o.clock]        { now }
 * @param {object} [o.integrations] { wb: adapter, ozon: adapter }
 * @param {object} [o.kizChecker]   { check(cis, raw) → { status, ownerInn?, gtin? } }
 */
export async function openCoordinator(o) {
  const clock = o.clock || { now: () => Date.now() };
  const integrations = o.integrations || {};
  let kizChecker = o.kizChecker || null;
  let documentSender = o.documentSender || null;
  let state = (await o.store.get('coordinator')) || emptyState();
  for (const [k, v] of Object.entries(emptyState())) if (state[k] == null) state[k] = v;
  const listeners = new Set();
  let lock = Promise.resolve();
  const status = { integrations: {}, kiz: 'unknown', lastSync: null };

  const emit = (event) => { for (const fn of listeners) { try { fn(event); } catch { /* слушатель не ломает координатор */ } } };

  /** Мутация под замком: изменения сохраняются целиком или не применяются. */
  function mutate(fn) {
    const run = lock.then(async () => {
      const draft = clone(state);
      const result = await fn(draft);
      await o.store.put('coordinator', draft);
      state = draft;
      emit({ type: 'changed' });
      return result;
    });
    lock = run.catch(() => {});
    return run;
  }

  const now = () => clock.now();
  const productOf = (s, barcode) => s.products[barcode] || null;
  const totalUnits = (order) => order.items.reduce((n, it) => n + it.qty, 0);
  const remainingOf = (order) => {
    const left = {};
    for (const it of order.items) left[it.barcode] = (left[it.barcode] || 0) + it.qty;
    for (const u of order.units) left[u.barcode] -= 1;
    return left;
  };
  const leaseValid = (s, leaseId, orderId) => {
    const lease = s.leases[leaseId];
    return lease && lease.orderId === orderId && lease.expiresAt > now() && !s.workstations[lease.workstation]?.revoked;
  };
  const isComplete = (s, order) => order.units.length === totalUnits(order) && order.units.every((u) => !productOf(s, u.barcode)?.marked || u.kizId);
  const needsKizNow = (s, order) => order.units.some((u) => productOf(s, u.barcode)?.marked && !u.kizId);

  const orderView = (s, order) => orderViewOf(s, order);

  function leaseResult(s, order, lease) {
    return {
      orderId: order.id,
      leaseId: lease.id,
      expiresAt: lease.expiresAt,
      stickerCode: order.sticker?.code ?? null,
      labelVersion: order.sticker?.version ?? 0,
      needsKiz: needsKizNow(s, order),
      complete: isComplete(s, order),
      multi: totalUnits(order) > 1,
      order: orderView(s, order),
    };
  }

  function releaseLeaseIn(s, lease, reason) {
    const order = s.orders[lease.orderId];
    delete s.leases[lease.id];
    if (!order || order.lease !== lease.id) return;
    order.lease = null;
    // Коды, зарезервированные под незавершённую сборку, освобождаются.
    for (const u of order.units) if (u.kizId && s.marking[u.kizId]?.status === 'reserved') delete s.marking[u.kizId];
    order.units = [];
    order.ops = [];
    if (order.status !== 'leased') return;
    // Стикер уже существует физически — заказ разбирает старший (ТЗ 6.2).
    order.status = order.stickerPrinted ? 'review' : 'new';
    if (order.stickerPrinted) order.review = { reason, at: now() };
  }

  function expireIn(s) {
    const expired = [];
    for (const lease of Object.values(s.leases)) {
      if (lease.expiresAt <= now()) { expired.push(lease.orderId); releaseLeaseIn(s, lease, 'lease.expired'); }
    }
    return expired;
  }

  // ---------- Аренды и сборка ----------

  /**
   * Выбор заказа «от товара» (ТЗ 6.3): ближайший срок отгрузки → заказ, который
   * этот скан завершает целиком → склад рабочего места → старший по времени
   * создания. Оператор заказ из списка не выбирает.
   */
  function pickOrder(s, { barcode = null, accepts = 'any', warehouse = null }) {
    // Без штрихкода — режим «от задания»: кандидаты — все заказы.
    const candidates = Object.values(s.orders).filter((ord) => barcode == null || ord.items.some((it) => it.barcode === barcode));
    if (!candidates.length) return { error: barcode == null || productOf(s, barcode) ? 'order.notFound' : 'product.unknown' };
    const free = candidates.filter((ord) => ord.status === 'new' && !ord.lease);
    const allowed = free.filter((ord) => accepts !== 'single' || totalUnits(ord) === 1);
    if (!allowed.length) {
      if (free.length) return { error: 'order.onlyMulti', params: { count: free.length } };
      if (candidates.some((ord) => ord.status === 'leased')) return { error: 'order.allLeased' };
      return { error: 'order.notFound' };
    }
    allowed.sort((a, b) =>
      (Date.parse(a.shipBy || '9999') - Date.parse(b.shipBy || '9999'))
      || ((totalUnits(a) === 1 ? 0 : 1) - (totalUnits(b) === 1 ? 0 : 1))
      || ((a.warehouse === warehouse ? 0 : 1) - (b.warehouse === warehouse ? 0 : 1))
      || (Date.parse(a.createdAt) - Date.parse(b.createdAt)));
    // Строгий порядок по срокам (urgentPolicy: 'block'): пока есть срочные заказы
    // по другим товарам, несрочный товар не берётся — упаковщику говорят, что нести.
    if (barcode != null && s.org?.settings?.urgentPolicy === 'block') {
      const urgent = urgentOrders(s, now()).filter((ord) => accepts !== 'single' || totalUnits(ord) === 1);
      const mine = new Set(urgent.map((ord) => ord.id));
      if (urgent.length && !mine.has(allowed[0].id)) {
        const names = [...new Set(urgent.flatMap((ord) => ord.items.map((it) => it.barcode)))].slice(0, 3).map((b) => productOf(s, b)?.name || b);
        return { error: 'order.urgentFirst', params: { count: urgent.length, items: names.join(', ') } };
      }
    }
    return { order: allowed[0] };
  }

  async function matchAndLease({ barcode, workstation, instanceId, accepts = 'any', warehouse = null }) {
    return mutate((s) => {
      expireIn(s);
      if (s.workstations[workstation]?.revoked) throw new CoordError('workstation.revoked');
      // Повторный вызов того же экземпляра (восстановление после аварии) — та же аренда.
      const existing = Object.values(s.leases).find((l) => l.instanceId === instanceId && l.workstation === workstation);
      if (existing && s.orders[existing.orderId]) return leaseResult(s, s.orders[existing.orderId], existing);
      const { order, error, params } = pickOrder(s, { barcode, accepts, warehouse });
      if (error) throw new CoordError(error, { barcode, ...params });
      const lease = { id: ulid(now()), orderId: order.id, workstation, instanceId, createdAt: now(), expiresAt: now() + LEASE_TTL_MS };
      s.leases[lease.id] = lease;
      order.lease = lease.id;
      order.status = 'leased';
      order.units = [{ barcode, kizId: null }];
      order.ops = [];
      return leaseResult(s, order, lease);
    });
  }

  /**
   * Режим «от задания» (ТЗ 6.3): система сама выбирает заказ по тем же правилам
   * и говорит, что нести; первый экземпляр ещё не набран (units пуст).
   */
  async function leaseNext({ workstation, instanceId, accepts = 'any', warehouse = null }) {
    return mutate((s) => {
      expireIn(s);
      if (s.workstations[workstation]?.revoked) throw new CoordError('workstation.revoked');
      const existing = Object.values(s.leases).find((l) => l.instanceId === instanceId && l.workstation === workstation);
      if (existing && s.orders[existing.orderId]) return leaseResult(s, s.orders[existing.orderId], existing);
      const { order, error, params } = pickOrder(s, { accepts, warehouse });
      if (error) throw new CoordError(error, params);
      const lease = { id: ulid(now()), orderId: order.id, workstation, instanceId, createdAt: now(), expiresAt: now() + LEASE_TTL_MS };
      s.leases[lease.id] = lease;
      order.lease = lease.id;
      order.status = 'leased';
      order.units = [];
      order.ops = [];
      return leaseResult(s, order, lease);
    });
  }

  /**
   * Пакет аренд для работы без связи (ТЗ 6.2): N заказов с ближайшим сроком
   * отгрузки вместе со стикерами. Живут дольше обычных (ttlMs, по умолчанию
   * 2 ч): без связи их не продлить, а сборка должна пережить 30 минут офлайна.
   */
  async function leaseBatch({ workstation, count = 30, accepts = 'any', warehouse = null, ttlMs = 2 * 3600 * 1000 }) {
    const ttl = Math.min(Math.max(ttlMs, LEASE_TTL_MS), 4 * 3600 * 1000);
    const leases = await mutate((s) => {
      expireIn(s);
      if (s.workstations[workstation]?.revoked) throw new CoordError('workstation.revoked');
      const out = [];
      for (let n = 0; n < count; n++) {
        const { order } = pickOrder(s, { accepts, warehouse });
        if (!order) break;
        const lease = { id: ulid(now()), orderId: order.id, workstation, instanceId: `batch:${workstation}:${n}:${now()}`, createdAt: now(), expiresAt: now() + ttl, batch: true };
        s.leases[lease.id] = lease;
        order.lease = lease.id;
        order.status = 'leased';
        order.units = [];
        order.ops = [];
        out.push(leaseResult(s, order, lease));
      }
      return out;
    });
    const stickers = [];
    for (const l of leases) { const st = await sticker(l.orderId); if (st) stickers.push({ ...st, orderId: l.orderId }); }
    return { leases, stickers };
  }

  /** Аренда из пакета переходит к экземпляру процесса, который начал сборку. */
  async function adoptLease({ leaseId, instanceId, barcode }) {
    return mutate((s) => {
      const lease = s.leases[leaseId];
      if (!lease || lease.expiresAt <= now()) throw new CoordError('lease.expired');
      const order = s.orders[lease.orderId];
      if (order.status === 'cancelled') throw new CoordError('order.cancelled');
      lease.instanceId = instanceId;
      if (barcode && !order.units.length) order.units = [{ barcode, kizId: null }];
      return leaseResult(s, order, lease);
    });
  }

  function requireLease(s, orderId, leaseId) {
    expireIn(s);
    const order = s.orders[orderId];
    if (!order) throw new CoordError('order.notFound');
    if (order.status === 'cancelled') throw new CoordError('order.cancelled');
    if (!leaseValid(s, leaseId, orderId)) throw new CoordError('lease.expired');
    return order;
  }

  async function addItem({ orderId, leaseId, barcode, op }) {
    return mutate((s) => {
      const order = requireLease(s, orderId, leaseId);
      if (op && order.ops.includes(op)) return leaseResult(s, order, s.leases[leaseId]);
      const left = remainingOf(order);
      if (!(left[barcode] > 0)) throw new CoordError(left[barcode] === 0 ? 'item.alreadyComplete' : 'item.notInOrder', { barcode });
      if (needsKizNow(s, order)) throw new CoordError('kiz.pending');
      order.units.push({ barcode, kizId: null });
      if (op) order.ops.push(op);
      return leaseResult(s, order, s.leases[leaseId]);
    });
  }

  /** Проверка КИЗ в ГИС МТ (ТЗ 6.5) с кешем на смену. */
  async function checkKiz(cis, raw) {
    const cached = state.kizCache[cis];
    if (cached && now() - cached.at < 12 * 3600 * 1000) return cached.result;
    if (!kizChecker) throw new CoordError('kiz.checkUnavailable');
    let result;
    try {
      result = await kizChecker.check(cis, raw);
      status.kiz = 'online';
    } catch (error) {
      status.kiz = 'degraded';
      throw new CoordError('kiz.checkUnavailable', { cause: error?.code || String(error?.message || error) });
    }
    return result;
  }

  /**
   * Привязать КИЗ к ожидающему экземпляру товара. Проверки по порядку:
   * код уже использован → GTIN не того товара → ГИС МТ (статус, владелец).
   */
  async function attachKiz({ orderId, leaseId, kizId, cis, gtin, raw, op }) {
    // Сеть — вне замка: проверка в ГИС МТ не держит остальные места.
    const pre = state.orders[orderId];
    // Повтор того же шага после аварии: КИЗ уже привязан этим шагом.
    if (op && pre?.ops?.includes(op)) return mutate((s) => leaseResult(s, requireLease(s, orderId, leaseId), s.leases[leaseId]));
    const dupGlobal = Object.values(state.marking).find((m) => m.cis === cis && m.orderId !== orderId && m.status !== 'quarantine');
    if (dupGlobal || state.usedCis?.[cis]) throw new CoordError('kiz.used', { cis });
    if (pre?.units.some((u) => u.kizId && state.marking[u.kizId]?.cis === cis)) throw new CoordError('kiz.duplicateInOrder', { cis });
    let check = null;
    let deferred = false;
    try {
      check = await checkKiz(cis, raw);
    } catch (error) {
      if (error.code === 'kiz.checkUnavailable' && state.org.settings.deferKizCheck) deferred = true;
      else throw error;
    }
    const out = await mutate((s) => {
      const order = requireLease(s, orderId, leaseId);
      if (op && order.ops.includes(op)) return leaseResult(s, order, s.leases[leaseId]);
      if (s.usedCis?.[cis] || Object.values(s.marking).some((m) => m.cis === cis && m.status !== 'quarantine')) throw new CoordError('kiz.used', { cis });
      const unit = order.units.find((u) => !u.kizId && productOf(s, u.barcode)?.marked);
      if (!unit) throw new CoordError('kiz.notExpected');
      const product = productOf(s, unit.barcode);
      if (product.gtin !== gtin) throw new CoordError('kiz.wrongGtin', { expected: product.gtin, got: gtin });
      if (check) {
        s.kizCache[cis] = { result: check, at: now() };
        if (check.status !== 'ok') {
          // Не в обороте или чужой — товар в карантин (ТЗ 6.4).
          // Запись карантина сохраняется, поэтому ошибка возвращается, а не
          // бросается: брошенная внутри mutate откатила бы и её.
          s.marking[kizId] = { id: kizId, cis, gtin, orderId, status: 'quarantine', reason: check.status, raw, at: now() };
          return { error: new CoordError(`kiz.${check.status}`, { cis }) };
        }
      }
      s.marking[kizId] = { id: kizId, cis, gtin, orderId, status: 'reserved', raw, check: deferred ? 'deferred' : 'ok', at: now() };
      unit.kizId = kizId;
      if (op) order.ops.push(op);
      return leaseResult(s, order, s.leases[leaseId]);
    });
    if (out.error) throw out.error;
    return out;
  }

  async function markStickerPrinted({ orderId }) {
    return mutate((s) => {
      const order = s.orders[orderId];
      if (order) { order.stickerPrinted = true; order.stickerPrintedAt = now(); }
      return { ok: true };
    });
  }

  async function renew({ leaseId }) {
    return mutate((s) => {
      expireIn(s);
      const lease = s.leases[leaseId];
      if (!lease) throw new CoordError('lease.expired');
      lease.expiresAt = now() + LEASE_TTL_MS;
      return { expiresAt: lease.expiresAt };
    });
  }

  /** Завершение сборки — только по действующей аренде (ТЗ 6.2). */
  async function complete({ orderId, leaseId }) {
    return mutate((s) => {
      const order = s.orders[orderId];
      if (order?.status === 'assembled' && order.completedLease === leaseId) return { orderId, status: 'assembled' };
      requireLease(s, orderId, leaseId);
      if (!isComplete(s, order)) throw new CoordError('order.incomplete');
      order.status = 'assembled';
      order.completedAt = now();
      order.completedLease = leaseId;
      order.completedBy = s.leases[leaseId].workstation;
      delete s.leases[leaseId];
      order.lease = null;
      for (const u of order.units) if (u.kizId) s.marking[u.kizId].status = 'attached';
      s.counters.assembled += 1;
      // Внешние действия — в очередь с ключом идемпотентности (ТЗ 3.4).
      const kiz = order.units.filter((u) => u.kizId).map((u) => s.marking[u.kizId].cis);
      if (kiz.length) enqueue(s, { key: `kiz:${order.id}:${kiz.join(',')}`, type: 'mp.attachKiz', input: { orderId: order.id, cis: kiz } });
      enqueue(s, { key: `status:${order.id}:assembled`, type: 'mp.assembled', input: { orderId: order.id } });
      return { orderId, status: 'assembled' };
    });
  }

  /** Отказ от сборки (старший или отмена заказа): аренда снимается. */
  async function release({ orderId, leaseId, reason = 'released' }) {
    return mutate((s) => {
      const lease = s.leases[leaseId];
      if (lease && lease.orderId === orderId) releaseLeaseIn(s, lease, reason);
      return { ok: true };
    });
  }

  /** Старший: разобранный заказ (стикер аннулирован или переклеен) — обратно в пул. */
  async function resolveReview({ orderId, action }) {
    return mutate((s) => {
      const order = s.orders[orderId];
      if (!order || order.status !== 'review') throw new CoordError('order.notInReview');
      if (action === 'return') { order.status = 'new'; order.stickerPrinted = false; order.sticker && (order.sticker.version += 1); }
      delete order.review;
      return { ok: true };
    });
  }

  async function quarantineResolve({ kizId, decision }) {
    return mutate((s) => {
      const m = s.marking[kizId];
      if (!m) throw new CoordError('kiz.unknown');
      if (decision === 'release') delete s.marking[kizId];
      else m.decision = decision;
      return { ok: true };
    });
  }

  async function expireLeases() {
    const expired = Object.values(state.leases).filter((l) => l.expiresAt <= now());
    if (!expired.length) return [];
    return mutate((s) => expireIn(s));
  }

  // ---------- Возвраты (ТЗ 6.7) ----------

  /** Скан стикера возвращённого отправления → открытый возврат по исходному заказу. */
  async function openReturn({ code, workstation, instanceId }) {
    return mutate((s) => {
      const existing = Object.values(s.returns).find((r) => r.instanceId === instanceId && r.status === 'open');
      if (existing) return returnView(s, existing);
      const order = Object.values(s.orders).find((x) => x.sticker?.code === code);
      if (!order) throw new CoordError('return.unknownParcel', { code });
      if (!['assembled', 'in_supply', 'shipped', 'cancelled'].includes(order.status)) throw new CoordError('return.notShipped');
      const ret = { id: ulid(now()), orderId: order.id, workstation, instanceId, status: 'open', items: [], at: now(), ops: [] };
      s.returns[ret.id] = ret;
      return returnView(s, ret);
    });
  }

  function returnView(s, ret) {
    const order = s.orders[ret.orderId];
    const pendingKiz = ret.items.some((it) => s.products[it.barcode]?.marked && !it.cis && !it.condition);
    const pendingCondition = ret.items.some((it) => !it.condition);
    return {
      returnId: ret.id, orderId: ret.orderId, externalId: order?.externalId, marketplace: order?.marketplace, status: ret.status,
      items: ret.items.map((it) => ({ ...it, product: s.products[it.barcode] || null })),
      expected: order?.items.map((it) => ({ barcode: it.barcode, qty: it.qty, product: s.products[it.barcode] || null })) || [],
      needsKiz: pendingKiz, needsCondition: pendingCondition,
    };
  }

  async function returnItem({ returnId, barcode, op }) {
    return mutate((s) => {
      const ret = s.returns[returnId];
      if (!ret || ret.status !== 'open') throw new CoordError('return.notOpen');
      if (op && ret.ops.includes(op)) return returnView(s, ret);
      // Сверка с исходным заказом: чужой товар принимается, но помечается (ТЗ 6.7).
      const inOrder = s.orders[ret.orderId].items.some((it) => it.barcode === barcode);
      ret.items.push({ barcode, inOrder, cis: null, kizId: null, kizMatches: null, condition: null });
      if (op) ret.ops.push(op);
      return returnView(s, ret);
    });
  }

  async function returnKiz({ returnId, kizId, cis, gtin, raw, op }) {
    return mutate((s) => {
      const ret = s.returns[returnId];
      if (!ret || ret.status !== 'open') throw new CoordError('return.notOpen');
      if (op && ret.ops.includes(op)) return returnView(s, ret);
      const item = ret.items.find((it) => !it.cis && !it.condition);
      if (!item) throw new CoordError('kiz.notExpected');
      if (s.products[item.barcode]?.gtin !== gtin) throw new CoordError('kiz.wrongGtin', { expected: s.products[item.barcode]?.gtin, got: gtin });
      // Тот ли код уходил в этом заказе: подменённый экземпляр — отдельная пометка.
      const shipped = s.orders[ret.orderId].units.some((u) => u.kizId && s.marking[u.kizId]?.cis === cis);
      Object.assign(item, { cis, kizId, kizMatches: shipped, raw });
      if (op) ret.ops.push(op);
      return returnView(s, ret);
    });
  }

  /** Состояние товара — служебными штрихкодами; дальше товар в карантине до решения старшего. */
  async function returnCondition({ returnId, condition, op }) {
    return mutate((s) => {
      const ret = s.returns[returnId];
      if (!ret || ret.status !== 'open') throw new CoordError('return.notOpen');
      if (op && ret.ops.includes(op)) return returnView(s, ret);
      const item = ret.items.find((it) => !it.condition);
      if (!item) throw new CoordError('return.nothingToAssess');
      item.condition = condition;
      if (op) ret.ops.push(op);
      if (ret.items.every((it) => it.condition)) ret.status = 'quarantine';
      return returnView(s, ret);
    });
  }

  async function closeReturn({ returnId }) {
    return mutate((s) => {
      const ret = s.returns[returnId];
      if (ret && ret.status === 'open') ret.status = ret.items.length ? 'quarantine' : 'empty';
      return { ok: true };
    });
  }

  /**
   * Решение старшего по позиции возврата. Возврат в оборот — только годный
   * товар с проверенным КИЗ (статус в ГИС МТ, владелец); для маркированного —
   * документ «Возврат в оборот» в очередь подписанта.
   */
  async function resolveReturn({ returnId, index, decision }) {
    const ret = state.returns[returnId];
    const item = ret?.items[index];
    if (!item) throw new CoordError('return.unknown');
    let check = null;
    if (decision === 'restock') {
      if (item.condition !== 'good') throw new CoordError('return.notGood');
      if (item.cis) {
        check = await checkKiz(item.cis, item.raw);
        // Проданный код в обороте может быть «выбывшим» — для возврата годится и он, а чужой — нет.
        if (check.status === 'foreignOwner') throw new CoordError('kiz.foreignOwner');
      }
    }
    return mutate((s) => {
      const r = s.returns[returnId];
      const it = r.items[index];
      it.decision = decision;
      it.decidedAt = now();
      if (decision === 'restock' && it.cis) {
        const doc = { id: ulid(now()), type: 'LP_RETURN', status: 'draft', createdAt: now(), returnId, cises: [it.cis], title: { code: 'doc.LP_RETURN', params: { order: s.orders[r.orderId]?.externalId } } };
        s.documents[doc.id] = doc;
        it.documentId = doc.id;
      }
      if (r.items.every((x) => x.decision)) r.status = 'resolved';
      return { ok: true };
    });
  }

  // ---------- Документы ГИС МТ (ТЗ 6.5) ----------

  /** Подписант приложил подпись — документ уходит в очередь отправки. */
  async function signDocument({ documentId, signature, content, by }) {
    return mutate((s) => {
      const doc = s.documents[documentId];
      if (!doc || doc.status !== 'draft') throw new CoordError('doc.notDraft');
      Object.assign(doc, { status: 'signed', signature, content, signedBy: by, signedAt: now() });
      // Ключ идемпотентности — идентификатор документа (ТЗ 3.4).
      enqueue(s, { key: `doc:${doc.id}`, type: 'gismt.sendDocument', input: { documentId: doc.id } });
      return { ok: true };
    });
  }

  /** Содержимое документа для подписи: то, что видит подписант и что уйдёт в ГИС МТ. */
  function documentContent(documentId) {
    const doc = state.documents[documentId];
    if (!doc) throw new CoordError('doc.unknown');
    if (doc.type === 'LP_RETURN') {
      return JSON.stringify({ trade_participant_inn: state.org.inn, return_type: 'RETAIL_RETURN', products: doc.cises.map((cis) => ({ ki: cis, paid: false })) });
    }
    return JSON.stringify(doc.body || {});
  }

  /**
   * Вынести завершённое из рабочего состояния (ТЗ 8.4: память и скорость за
   * долгую смену): отгруженные и отменённые заказы старше olderThanMs, их
   * стикеры, разобранные возвраты, выполненные задачи очереди. Коды маркировки
   * вынесенных заказов остаются в usedCis — повтор КИЗ по-прежнему ловится.
   * История — в журналах смен, а не здесь.
   */
  async function prune({ olderThanMs = 24 * 3600 * 1000 } = {}) {
    const removed = [];
    await mutate((s) => {
      const limit = now() - olderThanMs;
      for (const [id, order] of Object.entries(s.orders)) {
        const at = order.cancelledAt || order.completedAt || 0;
        if (!['shipped', 'cancelled'].includes(order.status) || at > limit || order.review) continue;
        for (const [kid, m] of Object.entries(s.marking)) {
          if (m.orderId !== id || m.status === 'quarantine') continue;
          s.usedCis[m.cis] = id;
          delete s.marking[kid];
        }
        delete s.orders[id];
        removed.push(id);
      }
      for (const [k, c] of Object.entries(s.kizCache)) if (c.at < limit) delete s.kizCache[k];
      s.outbox = s.outbox.filter((t) => t.status !== 'completed' || t.createdAt > limit);
      for (const [id, sup] of Object.entries(s.supplies)) if (sup.status === 'closed' && sup.closedAt < limit) delete s.supplies[id];
      for (const [id, r] of Object.entries(s.returns)) if (r.status === 'resolved' && r.at < limit) delete s.returns[id];
    });
    for (const id of removed) await o.store.put(`sticker-${id}`, null);
    return removed.length;
  }

  // ---------- Отмены ----------

  async function cancelOrder(orderId, source = 'marketplace') {
    const result = await mutate((s) => {
      const order = s.orders[orderId];
      if (!order || order.status === 'cancelled') return null;
      const lease = order.lease ? s.leases[order.lease] : null;
      const info = { orderId, workstation: lease?.workstation ?? null, stickerPrinted: !!order.stickerPrinted, wasStatus: order.status, source };
      if (lease) releaseLeaseIn(s, lease, 'order.cancelled');
      order.status = 'cancelled';
      order.cancelledAt = now();
      for (const [id, m] of Object.entries(s.marking)) if (m.orderId === orderId && m.status !== 'quarantine') delete s.marking[id];
      // Отменённый после сборки заказ — на разбор: стикер нужно снять.
      if (info.wasStatus === 'assembled' || info.wasStatus === 'in_supply') order.review = { reason: 'order.cancelledAfterAssembly', at: now() };
      return info;
    });
    if (result) emit({ type: 'order.cancelled', ...result });
    return result;
  }

  // ---------- Поставки (ТЗ 6.6) ----------

  async function createSupply(marketplace) {
    return mutate((s) => {
      const open = Object.values(s.supplies).find((x) => x.marketplace === marketplace && x.status === 'open');
      if (open) return open;
      const supply = { id: ulid(now()), marketplace, status: 'open', createdAt: now(), orders: [], scanned: [] };
      for (const order of Object.values(s.orders)) {
        if (order.marketplace === marketplace && order.status === 'assembled' && !order.supplyId) { order.supplyId = supply.id; order.status = 'in_supply'; supply.orders.push(order.id); }
      }
      s.supplies[supply.id] = supply;
      enqueue(s, { key: `supply:${supply.id}:create`, type: 'mp.createSupply', input: { supplyId: supply.id } });
      for (const id of supply.orders) enqueue(s, { key: `supply:${supply.id}:add:${id}`, type: 'mp.addToSupply', input: { supplyId: supply.id, orderId: id } });
      return clone(supply);
    });
  }

  /** Погрузка: скан стикера каждого заказа поставки. */
  async function scanForSupply(supplyId, code) {
    return mutate((s) => {
      const supply = s.supplies[supplyId];
      if (!supply || supply.status !== 'open') throw new CoordError('supply.notOpen');
      const order = supply.orders.map((id) => s.orders[id]).find((ord) => ord.sticker?.code === code);
      if (!order) throw new CoordError('supply.notInSupply', { code });
      if (order.status === 'cancelled') throw new CoordError('order.cancelled');
      if (supply.scanned.includes(order.id)) throw new CoordError('supply.alreadyScanned', { order: order.externalId });
      supply.scanned.push(order.id);
      return { orderId: order.id, scanned: supply.scanned.length, total: supply.orders.length };
    });
  }

  /** Закрытие — только когда отсканирован каждый заказ и все КИЗ проверены. */
  async function closeSupply(supplyId) {
    return mutate((s) => {
      const supply = s.supplies[supplyId];
      if (!supply || supply.status !== 'open') throw new CoordError('supply.notOpen');
      const live = supply.orders.filter((id) => s.orders[id].status !== 'cancelled');
      const missing = live.filter((id) => !supply.scanned.includes(id));
      if (missing.length) throw new CoordError('supply.notAllScanned', { missing: missing.length });
      const deferred = live.filter((id) => s.orders[id].units.some((u) => u.kizId && s.marking[u.kizId]?.check === 'deferred'));
      if (deferred.length) throw new CoordError('supply.kizNotChecked', { count: deferred.length });
      supply.status = 'closed';
      supply.closedAt = now();
      for (const id of live) s.orders[id].status = 'shipped';
      enqueue(s, { key: `supply:${supply.id}:deliver`, type: 'mp.closeSupply', input: { supplyId: supply.id } });
      return clone(supply);
    });
  }

  // ---------- Очередь внешних действий ----------

  function enqueue(s, task) {
    if (s.outbox.some((t) => t.key === task.key)) return; // ключ идемпотентности
    s.outbox.push({ ...task, status: 'pending', attempts: 0, nextAt: now(), createdAt: now() });
  }

  /**
   * Один проход очереди. executing фиксируется до вызова; после аварии
   * executing → unknown, и такая задача сначала сверяется (reconcile).
   */
  async function runOutbox() {
    await mutate((s) => { for (const t of s.outbox) if (t.status === 'executing') t.status = 'unknown'; });
    const due = state.outbox.filter((t) => ['pending', 'failed', 'unknown'].includes(t.status) && t.nextAt <= now());
    for (const task of due) {
      const order = task.input.orderId ? state.orders[task.input.orderId] : null;
      const supply = task.input.supplyId ? state.supplies[task.input.supplyId] : null;
      if (task.type === 'gismt.sendDocument') { await runDocumentTask(task); continue; }
      const mp = integrations[order?.marketplace || supply?.marketplace];
      if (!mp) {
        await mutate((s) => { const t = s.outbox.find((x) => x.key === task.key); t.status = 'completed'; t.note = 'no-integration'; });
        continue;
      }
      let outcome;
      if (task.status === 'unknown' && mp.reconcile) {
        try { outcome = await mp.reconcile(task.type, task.input, { order, supply }); } catch { outcome = 'unknown'; }
        if (outcome === 'completed') { await finishTask(task.key, 'completed'); continue; }
        if (outcome === 'unknown') { await finishTask(task.key, 'unknown', 'reconcile.unknown'); continue; }
      }
      await mutate((s) => { const t = s.outbox.find((x) => x.key === task.key); t.status = 'executing'; t.attempts += 1; });
      try {
        const result = await mp.perform(task.type, task.input, { order, supply });
        await mutate((s) => {
          const t = s.outbox.find((x) => x.key === task.key);
          t.status = 'completed';
          t.result = result || null;
          if (task.type === 'mp.createSupply' && result?.externalId) s.supplies[task.input.supplyId].externalId = result.externalId;
        });
        status.integrations[mp.id] = 'online';
      } catch (error) {
        status.integrations[mp.id] = 'degraded';
        await finishTask(task.key, error?.definite ? 'failed' : 'unknown', error?.code || String(error?.message || error));
      }
    }
    return state.outbox.filter((t) => t.status !== 'completed').length;
  }

  /**
   * Отправка документа в ГИС МТ: повторная отправка — только после запроса
   * статуса предыдущей (ТЗ 6.5, 3.4), поэтому unknown сначала сверяется.
   */
  async function runDocumentTask(task) {
    const doc = state.documents[task.input.documentId];
    if (!documentSender || !doc) { await finishTask(task.key, 'failed', 'gismt.noSender'); return; }
    if (task.status === 'unknown' && doc.gisId) {
      let st;
      try { st = await documentSender.status(doc.gisId); } catch { await finishTask(task.key, 'unknown', 'reconcile.unknown'); return; }
      if (st === 'accepted' || st === 'rejected') {
        await mutate((s) => { s.documents[doc.id].status = st; const t = s.outbox.find((x) => x.key === task.key); t.status = 'completed'; });
        return;
      }
      if (st !== 'notFound') { await finishTask(task.key, 'unknown', 'doc.processing'); return; }
    }
    await mutate((s) => { const t = s.outbox.find((x) => x.key === task.key); t.status = 'executing'; t.attempts += 1; s.documents[doc.id].status = 'sending'; });
    try {
      const r = await documentSender.send({ id: doc.id, type: doc.type, content: doc.content, signature: doc.signature });
      await mutate((s) => { Object.assign(s.documents[doc.id], { status: 'sent', gisId: r.gisId }); const t = s.outbox.find((x) => x.key === task.key); t.status = 'unknown'; t.nextAt = now() + 5000; });
    } catch (error) {
      await mutate((s) => { s.documents[doc.id].status = error?.definite ? 'failed' : 'unknown'; });
      await finishTask(task.key, error?.definite ? 'failed' : 'unknown', error?.code || 'gismt.error');
    }
  }

  function finishTask(key, st, code = null) {
    return mutate((s) => {
      const t = s.outbox.find((x) => x.key === key);
      t.status = st;
      t.code = code;
      // Экспоненциальная задержка с потолком; после 8 попыток — к старшему.
      const delay = Math.min(1000 * 2 ** t.attempts, 15 * 60 * 1000);
      t.nextAt = now() + delay;
      if (t.attempts >= 8 && st !== 'completed') t.needsSupervisor = true;
    });
  }

  // ---------- Синхронизация с площадками ----------

  /** Новые задания, стикеры заранее (печать за 300 мс без скачивания), отмены. */
  async function sync() {
    for (const [id, mp] of Object.entries(integrations)) {
      try {
        const fresh = await mp.fetchNewOrders();
        await mutate((s) => {
          for (const ord of fresh) {
            const key = `${id}:${ord.externalId}`;
            for (const p of ord.products || []) s.products[p.barcode] = { ...(s.products[p.barcode] || {}), ...p };
            if (s.orders[key]) continue;
            s.orders[key] = {
              id: key, marketplace: id, externalId: ord.externalId, createdAt: ord.createdAt, shipBy: ord.shipBy || null,
              warehouse: ord.warehouse || null, items: ord.items, status: 'new', units: [], ops: [], lease: null, sticker: null,
            };
          }
        });
        const needSticker = Object.values(state.orders).filter((x) => x.marketplace === id && !x.sticker && ['new', 'leased'].includes(x.status));
        if (needSticker.length && mp.fetchStickers) {
          const stickers = await mp.fetchStickers(needSticker);
          for (const st of stickers) await o.store.put(`sticker-${id}:${st.externalId}`, st);
          await mutate((s) => {
            for (const st of stickers) {
              const ord = s.orders[`${id}:${st.externalId}`];
              if (ord) ord.sticker = { code: st.code, format: st.format, version: st.version || 1 };
            }
          });
        }
        const active = Object.values(state.orders).filter((x) => x.marketplace === id && !['cancelled', 'shipped'].includes(x.status));
        if (active.length && mp.orderStatuses) {
          const statuses = await mp.orderStatuses(active);
          for (const st of statuses) if (st.cancelled) await cancelOrder(`${id}:${st.externalId}`);
        }
        status.integrations[id] = 'online';
      } catch (error) {
        status.integrations[id] = 'degraded';
        status.lastError = { integration: id, code: error?.code || String(error?.message || error) };
      }
    }
    status.lastSync = now();
    await runOutbox();
    emit({ type: 'synced' });
  }

  async function sticker(orderId) {
    const order = state.orders[orderId];
    if (!order?.sticker) return null;
    return o.store.get(`sticker-${orderId}`);
  }

  // ---------- Рабочие места (ТЗ 5.3) и журнал ----------

  async function registrationCode() {
    return mutate((s) => {
      const code = String(Math.floor(100000 + Math.random() * 900000));
      s.registrations[code] = { expiresAt: now() + 15 * 60 * 1000 };
      return { code, expiresAt: s.registrations[code].expiresAt };
    });
  }

  async function registerWorkstation({ code, name, id = null }) {
    return mutate((s) => {
      if (code !== null) {
        const reg = s.registrations[code];
        delete s.registrations[code];
        if (!reg || reg.expiresAt < now()) throw new CoordError('registration.invalid');
      }
      const wsId = id || `WS${Object.keys(s.workstations).length + 1}`;
      s.workstations[wsId] = { id: wsId, name, registeredAt: now(), revoked: false, workflows: ['fbs-packing'], accepts: 'any', warehouse: null, ...(s.workstations[wsId] || {}), name };
      return clone(s.workstations[wsId]);
    });
  }

  /** Отзыв потерянного места: его аренды снимаются. */
  async function revokeWorkstation(id) {
    return mutate((s) => {
      if (!s.workstations[id]) throw new CoordError('workstation.unknown');
      s.workstations[id].revoked = true;
      for (const lease of Object.values(s.leases)) if (lease.workstation === id) releaseLeaseIn(s, lease, 'workstation.revoked');
      return { ok: true };
    });
  }

  /** Принять голову журнала места: хеш и число записей (ТЗ 5.5). */
  async function acceptHead({ workstation, shift, hash, count }) {
    return mutate((s) => {
      const key = `${workstation}/${shift}`;
      const prev = s.heads[key];
      if (prev && count < prev.count) throw new CoordError('journal.shrunk', { had: prev.count, now: count });
      s.heads[key] = { hash, count, at: now() };
      return { ok: true };
    });
  }

  return {
    // сборка
    matchAndLease, leaseNext, leaseBatch, adoptLease, addItem, attachKiz, markStickerPrinted, renew, complete, release, expireLeases,
    resolveReview, quarantineResolve, cancelOrder, sticker,
    // поставки
    createSupply, scanForSupply, closeSupply,
    // возвраты и документы
    openReturn, returnItem, returnKiz, returnCondition, closeReturn, resolveReturn, signDocument, documentContent,
    returnOf: (id) => (state.returns[id] ? returnView(state, state.returns[id]) : null),
    setDocumentSender(sender) { documentSender = sender; },
    // интеграции
    sync, runOutbox, prune,
    // рабочие места
    registrationCode, registerWorkstation, revokeWorkstation, acceptHead,
    // данные
    get state() { return state; },
    get status() { return status; },
    head(workstation, shift) { return state.heads[`${workstation}/${shift}`] || null; },
    order(id) { return state.orders[id] ? orderView(state, state.orders[id]) : null; },
    product(barcode) { return state.products[barcode] || null; },
    /** Это код стикера какого-то заказа? (приём скана отличает стикер от товара) */
    isStickerCode(code) { return Object.values(state.orders).some((x) => x.sticker?.code === code); },
    setKizChecker(checker) { kizChecker = checker; },
    setIntegration(id, adapter) { if (adapter) integrations[id] = adapter; else delete integrations[id]; },
    update(fn) { return mutate(fn); },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}
