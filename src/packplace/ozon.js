// Ozon FBS (Seller API). Тот же интерфейс, что demoMarketplace.
//
// ВНИМАНИЕ: черновик по публичной документации Ozon, на живом кабинете не
// проверен (ТЗ 6, 9.3: методы фиксируются на этапе 1). Открытые места:
// - этикетка Ozon — только PDF; растеризация PDF есть не во всех движках
//   (в WKWebView — через <img>, в WebView2 — нет), см. app.js rasterizeSticker;
// - какое значение закодировано в штрихкоде этикетки — проверить на образце:
//   пока считаем, что номер отправления без дефисов;
// - поставки у Ozon — акты и отгрузки, а не «поставки» WB; закрытие здесь
//   не делается, только сборка (ship) и коды маркировки.

import { HttpError } from './http.js';

const BASE = 'https://api-seller.ozon.ru';

export function ozon({ clientId, apiKey, http, base = BASE }) {
  const req = (path, body, opts = {}) => http(`${base}${path}`, { method: 'POST', body, ...opts, headers: { 'Client-Id': clientId, 'Api-Key': apiKey, ...(opts.headers || {}) } });
  const productIds = new Map(); // sku → product_id
  return {
    id: 'ozon',
    name: 'Ozon',
    async fetchNewOrders() {
      const now = Date.now();
      const r = await req('/v3/posting/fbs/unfulfilled/list', {
        dir: 'ASC',
        filter: { cutoff_from: new Date(now - 14 * 86400e3).toISOString(), cutoff_to: new Date(now + 14 * 86400e3).toISOString(), status: 'awaiting_packaging' },
        limit: 100, offset: 0, with: { barcodes: true },
      });
      const postings = r?.result?.postings || [];
      const skus = [...new Set(postings.flatMap((p) => p.products.map((x) => x.sku)))];
      const info = skus.length ? await req('/v3/product/info/list', { sku: skus }) : { items: [] };
      const bySku = new Map((info?.items || []).map((it) => [it.sku ?? it.fbs_sku, it]));
      return postings.map((p) => {
        const products = p.products.map((x) => {
          const it = bySku.get(x.sku) || {};
          if (it.id) productIds.set(x.sku, it.id);
          const barcode = (it.barcodes || [])[0] || String(x.sku);
          const photo = [].concat(it.primary_image || it.images || [])[0] || null;
          return { barcode, gtin: barcode.padStart(14, '0'), name: x.name, sku: x.offer_id, marked: !!x.is_marking || !!it.is_marking, ozonSku: x.sku, productId: it.id, photo };
        });
        return {
          externalId: p.posting_number,
          createdAt: p.in_process_at,
          shipBy: p.shipment_date,
          warehouse: p.delivery_method?.warehouse_id != null ? String(p.delivery_method.warehouse_id) : null,
          items: p.products.map((x, i) => ({ barcode: products[i].barcode, qty: x.quantity })),
          products,
        };
      });
    },
    async fetchStickers(orders) {
      const out = [];
      for (const o of orders) {
        const pdf = await http(`${base}/v2/posting/fbs/package-label`, {
          method: 'POST', as: 'bytes', body: { posting_number: [o.externalId] }, headers: { 'Client-Id': clientId, 'Api-Key': apiKey, Accept: 'application/pdf' },
        });
        let s = '';
        for (const b of pdf) s += String.fromCharCode(b);
        out.push({ externalId: o.externalId, format: 'pdf', data: btoa(s), code: o.externalId.replace(/-/g, ''), version: 1 });
      }
      return out;
    },
    async orderStatuses(orders) {
      const out = [];
      for (const o of orders) {
        const r = await req('/v3/posting/fbs/get', { posting_number: o.externalId });
        out.push({ externalId: o.externalId, cancelled: r?.result?.status === 'cancelled', status: r?.result?.status });
      }
      return out;
    },
    async perform(type, input, { order }) {
      if (type === 'mp.attachKiz') {
        // Экземпляры отправления → у каждого свой код маркировки.
        const got = await req('/v6/fbs/posting/product/exemplar/create-or-get', { posting_number: order.externalId });
        const marks = [...input.cis];
        const products = (got?.products || []).map((p) => ({
          product_id: p.product_id,
          exemplars: (p.exemplars || []).map((e) => ({ exemplar_id: e.exemplar_id, marks: marks.length ? [{ mark: marks.shift(), mark_type: 'mandatory_mark' }] : [] })),
        }));
        return req('/v6/fbs/posting/product/exemplar/set', { posting_number: order.externalId, products });
      }
      if (type === 'mp.assembled') {
        const products = order.items.map((it) => ({ product_id: it.product?.productId, quantity: it.qty }));
        if (products.some((p) => !p.product_id)) throw new HttpError('ozon.productIdUnknown', { definite: true });
        return req('/v4/posting/fbs/ship', { posting_number: order.externalId, packages: [{ products }] });
      }
      if (type === 'mp.createSupply' || type === 'mp.addToSupply' || type === 'mp.closeSupply') return { note: 'ozon.supplyByAct' };
      throw new HttpError('mp.unsupported', { definite: true });
    },
    async reconcile(type, input, { order }) {
      if (type === 'mp.attachKiz') {
        const r = await req('/v5/fbs/posting/product/exemplar/status', { posting_number: order.externalId });
        return r?.status === 'ship_available' ? 'completed' : 'failed';
      }
      if (type === 'mp.assembled') {
        const r = await req('/v3/posting/fbs/get', { posting_number: order.externalId });
        return r?.result?.status && r.result.status !== 'awaiting_packaging' ? 'completed' : 'failed';
      }
      return 'completed';
    },
  };
}
