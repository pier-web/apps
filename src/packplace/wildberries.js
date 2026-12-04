// Wildberries FBS (marketplace-api). Адаптер того же интерфейса, что
// demoMarketplace: fetchNewOrders, fetchStickers, orderStatuses, perform,
// reconcile.
//
// ВНИМАНИЕ: методы взяты из публичной документации WB и не проверены на
// живом кабинете. ТЗ (6, 9.3) фиксирует конкретные методы на этапе 1 по
// актуальной документации и токену пилотного продавца — до этого адаптер
// считается черновиком. Сборочное задание WB — один товар, поэтому
// многотоварных заказов у WB нет.

import { HttpError } from './http.js';

const BASE = 'https://marketplace-api.wildberries.ru';

export function wildberries({ token, http, base = BASE, contentBase = 'https://content-api.wildberries.ru', stickerType = 'zplv', width = 58, height = 40 }) {
  const req = (path, opts = {}) => http(`${base}${path}`, { ...opts, headers: { Authorization: token, ...(opts.headers || {}) } });
  const supplyIdOf = (supply) => {
    if (!supply?.externalId) throw new HttpError('supply.notCreated', { definite: true });
    return supply.externalId;
  };
  /**
   * Фото карточек (ТЗ 5.1) — Content API: карточки по nmID, кеш на время работы.
   * Без фото сборка не страдает, поэтому ошибка здесь не ошибка опроса.
   */
  const photoCache = new Map();
  async function cardPhotos(nmIds) {
    const missing = [...new Set(nmIds)].filter((id) => !photoCache.has(id));
    for (const nmID of missing.slice(0, 100)) {
      try {
        const r = await http(`${contentBase}/content/v2/get/cards/list`, {
          method: 'POST', headers: { Authorization: token },
          body: { settings: { cursor: { limit: 1 }, filter: { textSearch: String(nmID), withPhoto: 1 } } },
        });
        const card = (r?.cards || []).find((c) => c.nmID === nmID);
        photoCache.set(nmID, card?.photos?.[0]?.c246x328 || card?.photos?.[0]?.big || null);
      } catch { photoCache.set(nmID, null); }
    }
    return photoCache;
  }
  return {
    id: 'wb',
    name: 'Wildberries',
    async fetchNewOrders() {
      const { orders = [] } = (await req('/api/v3/orders/new')) || {};
      const photos = await cardPhotos(orders.map((o) => o.nmId).filter(Boolean));
      return orders.map((o) => {
        const barcode = (o.skus || [])[0] || '';
        return {
          externalId: String(o.id),
          createdAt: o.createdAt,
          shipBy: null,
          warehouse: o.warehouseId != null ? String(o.warehouseId) : null,
          items: [{ barcode, qty: 1 }],
          products: [{
            barcode,
            gtin: barcode.padStart(14, '0'),
            name: o.article || String(o.nmId || ''),
            sku: o.article || null,
            photo: photos.get(o.nmId) || null,
            // requiredMeta: ['sgtin'] — WB требует КИЗ для этого задания.
            marked: (o.requiredMeta || []).includes('sgtin'),
          }],
        };
      });
    },
    async fetchStickers(orders) {
      const out = [];
      for (let i = 0; i < orders.length; i += 100) {
        const chunk = orders.slice(i, i + 100);
        const { stickers = [] } = (await req(`/api/v3/orders/stickers?type=${stickerType}&width=${width}&height=${height}`, {
          method: 'POST', body: { orders: chunk.map((o) => Number(o.externalId)) },
        })) || {};
        for (const st of stickers) {
          const format = stickerType.startsWith('zpl') ? 'zpl' : stickerType;
          out.push({ externalId: String(st.orderId), format, data: format === 'zpl' ? atob(st.file) : st.file, code: st.barcode, version: 1 });
        }
      }
      return out;
    },
    async orderStatuses(orders) {
      const out = [];
      for (let i = 0; i < orders.length; i += 1000) {
        const chunk = orders.slice(i, i + 1000);
        const { orders: list = [] } = (await req('/api/v3/orders/status', { method: 'POST', body: { orders: chunk.map((o) => Number(o.externalId)) } })) || {};
        for (const s of list) {
          const cancelled = s.supplierStatus === 'cancel' || ['canceled', 'canceled_by_client', 'declined_by_client', 'defect'].includes(s.wbStatus);
          out.push({ externalId: String(s.id), cancelled, status: s.wbStatus });
        }
      }
      return out;
    },
    async perform(type, input, { order, supply }) {
      switch (type) {
        case 'mp.attachKiz':
          return req(`/api/v3/orders/${order.externalId}/meta/sgtin`, { method: 'PUT', body: { sgtins: input.cis }, as: 'text' });
        case 'mp.assembled':
          return {}; // у WB статус «на сборке» меняет добавление в поставку
        case 'mp.createSupply': {
          const r = await req('/api/v3/supplies', { method: 'POST', body: { name: `Packplace ${supply.id}` } });
          return { externalId: r.id };
        }
        case 'mp.addToSupply':
          return req(`/api/v3/supplies/${supplyIdOf(supply)}/orders/${order.externalId}`, { method: 'PATCH', as: 'text' });
        case 'mp.closeSupply':
          return req(`/api/v3/supplies/${supplyIdOf(supply)}/deliver`, { method: 'PATCH', as: 'text' });
        default:
          throw new HttpError('mp.unsupported', { definite: true });
      }
    },
    /** Сверка перед повтором: выполнено ли действие на стороне площадки. */
    async reconcile(type, input, { order, supply }) {
      switch (type) {
        case 'mp.attachKiz': {
          const r = await req(`/api/v3/orders/${order.externalId}/meta`);
          const have = r?.meta?.sgtin?.value || r?.meta?.sgtin || [];
          return input.cis.every((c) => [].concat(have).includes(c)) ? 'completed' : 'failed';
        }
        case 'mp.addToSupply': {
          const r = await req(`/api/v3/supplies/${supplyIdOf(supply)}/orders`);
          return (r?.orders || []).some((o) => String(o.id) === order.externalId) ? 'completed' : 'failed';
        }
        case 'mp.closeSupply': {
          const r = await req(`/api/v3/supplies/${supplyIdOf(supply)}`);
          return r?.done ? 'completed' : 'failed';
        }
        default:
          return 'unknown';
      }
    },
  };
}
