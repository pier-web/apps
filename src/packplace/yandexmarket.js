// Яндекс Маркет FBS (Partner API). Тот же интерфейс, что demoMarketplace.
//
// ВНИМАНИЕ: черновик по публичной документации Маркета (OpenAPI
// yandex-market/yandex-market-partner-api), на живом кабинете не проверен
// (ТЗ 6, 9.3: методы фиксируются на этапе 1). Открытые места:
// - заказы — только POST /v1/businesses/{businessId}/orders: прежние
//   GET /campaigns/{id}/orders[/{orderId}] устарели (отключение 2027-04-12);
// - код маркировки уходит как есть (cis из скана, без криптохвоста) — Маркет
//   в примерах показывает код с хвостом 93; что он требует на FBS — проверить;
// - коды маркировки на FBS уходят раскладкой по коробкам (/boxes): метод
//   /identifiers — только для DBS;
// - ярлык — PDF, как у Ozon; какое значение в его штрихкоде — проверить на
//   образце, пока считаем, что номер заказа;
// - отгрузки у Маркета — акты первой мили, а не «поставки» WB: закрытие здесь
//   не делается, только сборка и коды маркировки.

import { HttpError } from './http.js';

const BASE = 'https://api.partner.market.yandex.ru';
// Статусы после «готов к отгрузке» — заказ уже собран.
const PAST_ASSEMBLY = new Set(['SHIPPED', 'DELIVERY', 'PICKUP', 'DELIVERED']);

export function yandexMarket({ campaignId, apiKey, http, base = BASE }) {
  const req = (path, opts = {}) => http(`${base}${path}`, { ...opts, headers: { 'Api-Key': apiKey, ...(opts.headers || {}) } });
  const campaign = `/v2/campaigns/${encodeURIComponent(campaignId)}`;
  let businessId = null;
  const business = async () => (businessId ??= (await req(campaign))?.campaign?.business?.id);
  /** Заказы кабинета этого магазина по фильтру; страницы по pageToken, по 50. */
  async function businessOrders(filter, max = 1000) {
    const bid = await business();
    const list = [];
    let pageToken = null;
    do {
      const q = new URLSearchParams({ limit: '50' });
      if (pageToken) q.set('pageToken', pageToken);
      const r = await req(`/v1/businesses/${bid}/orders?${q}`, { method: 'POST', body: { campaignIds: [Number(campaignId)], fake: false, ...filter } });
      list.push(...(r?.orders || []));
      pageToken = r?.paging?.nextPageToken || null;
    } while (pageToken && list.length < max);
    return list;
  }
  /** Штрихкоды и фото — из карточек кабинета: в позиции заказа их нет. */
  const offers = new Map(); // offerId → { barcode, photo }
  async function offerInfo(offerIds) {
    const missing = [...new Set(offerIds)].filter((id) => !offers.has(id));
    if (!missing.length) return offers;
    try {
      const bid = await business();
      for (let i = 0; i < missing.length; i += 200) {
        const r = await req(`/v2/businesses/${bid}/offer-mappings`, { method: 'POST', body: { offerIds: missing.slice(i, i + 200) } });
        for (const m of r?.result?.offerMappings || []) {
          const o = m.offer || {};
          offers.set(o.offerId, { barcode: (o.barcodes || [])[0] || null, photo: (o.pictures || [])[0] || null });
        }
      }
    } catch { /* без карточек сборка идёт по offerId — не ошибка опроса */ }
    for (const id of missing) if (!offers.has(id)) offers.set(id, { barcode: null, photo: null });
    return offers;
  }
  const getOrder = async (id) => (await businessOrders({ orderIds: [Number(id)] }, 1))[0];
  const needsCis = (item) => (item.requiredInstanceTypes || []).includes('CIS');
  /** Одна коробка со всеми позициями; маркированным — по count кодов из отсканированных. */
  function boxLayout(order, cis = []) {
    const codes = [...cis];
    return {
      boxes: [{
        items: order.items.map((it) => {
          const line = { id: it.product?.itemId, fullCount: it.qty };
          if (it.product?.marked) line.instances = codes.splice(0, it.qty).map((c) => ({ cis: c }));
          return line;
        }),
      }],
    };
  }
  return {
    id: 'ym',
    name: 'Яндекс Маркет',
    async fetchNewOrders() {
      const list = await businessOrders({ statuses: ['PROCESSING'], substatuses: ['STARTED'] });
      const info = await offerInfo(list.flatMap((o) => (o.items || []).map((it) => it.offerId)));
      return list.map((o) => {
        const products = (o.items || []).map((it) => {
          const { barcode, photo } = info.get(it.offerId) || {};
          const code = barcode || String(it.offerId);
          return { barcode: code, gtin: code.padStart(14, '0'), name: it.offerName, sku: it.offerId, marked: needsCis(it), itemId: it.id, photo };
        });
        return {
          externalId: String(o.orderId),
          createdAt: o.creationDate,
          shipBy: o.delivery?.shipment?.shipmentDate || null,
          warehouse: o.delivery?.warehouseId ?? null,
          items: (o.items || []).map((it, i) => ({ barcode: products[i].barcode, qty: it.count })),
          products,
        };
      });
    },
    async fetchStickers(orders) {
      const out = [];
      for (const o of orders) {
        const pdf = await http(`${base}${campaign}/orders/${o.externalId}/delivery/labels`, { as: 'bytes', headers: { 'Api-Key': apiKey, Accept: 'application/pdf' } });
        let s = '';
        for (const b of pdf) s += String.fromCharCode(b);
        out.push({ externalId: o.externalId, format: 'pdf', data: btoa(s), code: o.externalId, version: 1 });
      }
      return out;
    },
    async orderStatuses(orders) {
      const out = [];
      for (let i = 0; i < orders.length; i += 50) {
        const chunk = orders.slice(i, i + 50);
        const found = new Map((await businessOrders({ orderIds: chunk.map((o) => Number(o.externalId)) })).map((r) => [String(r.orderId), r]));
        for (const o of chunk) {
          const r = found.get(o.externalId);
          if (r) out.push({ externalId: o.externalId, cancelled: r.status === 'CANCELLED', status: r.substatus || r.status });
        }
      }
      return out;
    },
    async perform(type, input, { order }) {
      if (type === 'mp.attachKiz') {
        if (order.items.some((it) => it.product?.itemId == null)) throw new HttpError('ym.itemIdUnknown', { definite: true });
        return req(`${campaign}/orders/${order.externalId}/boxes`, { method: 'PUT', body: boxLayout(order, input.cis) });
      }
      if (type === 'mp.assembled') {
        // Коды маркировки уже легли раскладкой; без маркировки раскладку задаём здесь.
        if (!order.items.some((it) => it.product?.marked)) {
          await req(`${campaign}/orders/${order.externalId}/boxes`, { method: 'PUT', body: boxLayout(order) });
        }
        return req(`${campaign}/orders/${order.externalId}/status`, { method: 'PUT', body: { order: { status: 'PROCESSING', substatus: 'READY_TO_SHIP' } } });
      }
      if (type === 'mp.createSupply' || type === 'mp.addToSupply' || type === 'mp.closeSupply') return { note: 'ym.supplyByAct' };
      throw new HttpError('mp.unsupported', { definite: true });
    },
    async reconcile(type, input, { order }) {
      const r = await getOrder(order.externalId);
      if (type === 'mp.attachKiz') {
        const have = new Set((r?.items || []).flatMap((it) => (it.instances || []).map((x) => x.cis)));
        return input.cis.every((c) => have.has(c)) ? 'completed' : 'failed';
      }
      if (type === 'mp.assembled') {
        return r?.substatus === 'READY_TO_SHIP' || PAST_ASSEMBLY.has(r?.status) ? 'completed' : 'failed';
      }
      return 'completed';
    },
  };
}
