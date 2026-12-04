// Демо-площадка: выдуманные товары, задания Wildberries и Ozon, стикеры и
// коды маркировки — тот же интерфейс, что у настоящих адаптеров
// (wildberries.js, ozon.js). На нём работают эмуляторы, демо-режим и тесты:
// процесс проходит без токенов площадок и без оборудования (ТЗ 3.6, этап 2).

import { GS } from './gs1.js';
import { marketplace, mpName } from './marketplaces.js';

function checkDigit(body) {
  let sum = 0;
  body.split('').reverse().forEach((d, i) => { sum += Number(d) * (i % 2 === 0 ? 3 : 1); });
  return String((10 - (sum % 10)) % 10);
}
export const ean13 = (body12) => body12 + checkDigit(body12);

/** КИЗ Честного знака: 01 GTIN 21 серийный GS 91 ключ GS 92 подпись. */
export function makeKiz(gtin14, serial) {
  const tail = btoa(`${gtin14}${serial}`).replace(/[^A-Za-z0-9+/=]/g, '').padEnd(44, 'A').slice(0, 44);
  return `01${gtin14}21${serial}${GS}91EE10${GS}92${tail}`;
}

export const DEMO_PRODUCTS = [
  { barcode: ean13('460700000001'), name: 'Футболка базовая', nameEn: 'Basic T-shirt', color: 'чёрный', colorEn: 'black', size: 'M', marked: true, hue: 220 },
  { barcode: ean13('460700000002'), name: 'Футболка базовая', nameEn: 'Basic T-shirt', color: 'белый', colorEn: 'white', size: 'L', marked: true, hue: 40 },
  { barcode: ean13('460700000003'), name: 'Носки хлопок, 3 пары', nameEn: 'Cotton socks, 3 pairs', color: 'серый', colorEn: 'grey', size: '39–42', marked: true, hue: 200 },
  { barcode: ean13('460700000004'), name: 'Кружка керамическая 350 мл', nameEn: 'Ceramic mug 350 ml', color: 'синий', colorEn: 'blue', size: '—', marked: false, hue: 210 },
  { barcode: ean13('460700000005'), name: 'Чехол для телефона', nameEn: 'Phone case', color: 'прозрачный', colorEn: 'clear', size: '6.1″', marked: false, hue: 160 },
  { barcode: ean13('460700000006'), name: 'Кроссовки беговые', nameEn: 'Running shoes', color: 'синий', colorEn: 'navy', size: '42', marked: true, hue: 250 },
].map((p) => ({ ...p, gtin: p.barcode.padStart(14, '0'), sku: `SKU-${p.barcode.slice(-4)}` }));

const P = Object.fromEntries(DEMO_PRODUCTS.map((p, i) => [i + 1, p]));

/** Коды маркировки для демо: по несколько на каждый маркируемый товар. */
export function demoKiz() {
  const out = [];
  for (const p of DEMO_PRODUCTS.filter((x) => x.marked)) {
    for (let i = 1; i <= 6; i++) out.push({ product: p.barcode, code: makeKiz(p.gtin, `${p.barcode.slice(-3)}X${String(i).padStart(9, '0')}`), status: 'ok' });
  }
  // Один код не в обороте и один чужой — для проверки карантина (ТЗ 6.4).
  const shoes = P[6];
  out.push({ product: shoes.barcode, code: makeKiz(shoes.gtin, 'BAD0000000001'), status: 'notInCirculation' });
  out.push({ product: shoes.barcode, code: makeKiz(shoes.gtin, 'ALIEN00000001'), status: 'foreignOwner' });
  return out;
}

function orderSeed(now) {
  const h = (n) => new Date(now + n * 3600 * 1000).toISOString();
  const ago = (n) => new Date(now - n * 60 * 1000).toISOString();
  return [
    { mp: 'wb', externalId: '4419237301', createdAt: ago(240), shipBy: h(3), items: [{ barcode: P[1].barcode, qty: 1 }] },
    { mp: 'wb', externalId: '4419237302', createdAt: ago(200), shipBy: h(3), items: [{ barcode: P[1].barcode, qty: 1 }] },
    // Кружка, у которой горит срок: пока упаковщик разбирает футболки, её никто не берёт.
    { mp: 'wb', externalId: '4419237303', createdAt: ago(1500), shipBy: h(1.3), items: [{ barcode: P[4].barcode, qty: 1 }] },
    { mp: 'wb', externalId: '4419237304', createdAt: ago(180), shipBy: h(5), items: [{ barcode: P[5].barcode, qty: 1 }] },
    { mp: 'wb', externalId: '4419237305', createdAt: ago(170), shipBy: h(6), items: [{ barcode: P[6].barcode, qty: 1 }] },
    { mp: 'wb', externalId: '4419237306', createdAt: ago(160), shipBy: h(6), items: [{ barcode: P[2].barcode, qty: 1 }] },
    { mp: 'wb', externalId: '4419237307', createdAt: ago(150), shipBy: h(8), items: [{ barcode: P[4].barcode, qty: 1 }] },
    { mp: 'ozon', externalId: '0123456789-0001-1', createdAt: ago(230), shipBy: h(4), items: [{ barcode: P[1].barcode, qty: 2 }, { barcode: P[3].barcode, qty: 1 }] },
    { mp: 'ozon', externalId: '0123456789-0002-1', createdAt: ago(210), shipBy: h(6), items: [{ barcode: P[4].barcode, qty: 1 }, { barcode: P[5].barcode, qty: 1 }] },
    { mp: 'ozon', externalId: '0123456789-0003-1', createdAt: ago(140), shipBy: h(7), items: [{ barcode: P[3].barcode, qty: 1 }] },
    { mp: 'ozon', externalId: '0123456789-0004-1', createdAt: ago(130), shipBy: h(7), items: [{ barcode: P[5].barcode, qty: 1 }] },
    { mp: 'ozon', externalId: '0123456789-0005-1', createdAt: ago(120), shipBy: h(9), items: [{ barcode: P[2].barcode, qty: 1 }, { barcode: P[6].barcode, qty: 1 }] },
    { mp: 'ym', externalId: '51834120', createdAt: ago(110), shipBy: h(9), items: [{ barcode: P[4].barcode, qty: 1 }] },
    { mp: 'ym', externalId: '51834121', createdAt: ago(100), shipBy: h(10), items: [{ barcode: P[1].barcode, qty: 1 }, { barcode: P[2].barcode, qty: 1 }] },
  ];
}

/** Код на стикере: у WB — свой код задания, у Ozon и Маркета — номер отправления (заказа). */
const stickerCode = (o) => (o.mp === 'wb' ? `*${o.externalId.slice(-8)}` : o.externalId.replace(/-/g, ''));

/**
 * Демо-адаптер площадки. calls — журнал вызовов perform (тесты проверяют, что
 * внешнее действие с одним ключом не выполняется дважды); failNext — сбой
 * следующего вызова.
 */
export function demoMarketplace(id, { now = Date.now(), seed = orderSeed(now) } = {}) {
  const orders = seed.filter((o) => o.mp === id);
  const cancelled = new Set();
  const done = new Map(); // key → результат: «сторона площадки»
  const calls = [];
  let failNext = null;
  const products = (o) => o.items.map((it) => {
    const p = DEMO_PRODUCTS.find((x) => x.barcode === it.barcode);
    return { barcode: p.barcode, gtin: p.gtin, name: p.name, nameEn: p.nameEn, color: p.color, colorEn: p.colorEn, size: p.size, marked: p.marked, sku: p.sku, hue: p.hue };
  });
  return {
    id,
    name: mpName(id, 'ru'),
    demo: true,
    calls,
    cancel(externalId) { cancelled.add(externalId); },
    failNextCall(mode) { failNext = mode; },
    async fetchNewOrders() {
      return orders.map((o) => ({ externalId: o.externalId, createdAt: o.createdAt, shipBy: o.shipBy, warehouse: 'MSK-1', items: o.items, products: products(o) }));
    },
    async fetchStickers(list) {
      return list.map((ord) => {
        const o = orders.find((x) => x.externalId === ord.externalId);
        const code = stickerCode(o);
        return {
          externalId: o.externalId, format: 'model', version: 1, code,
          model: { marketplace: id, title: marketplace(id)?.sticker || id.toUpperCase(), lines: [o.externalId, `${o.items.reduce((n, it) => n + it.qty, 0)} шт.`], code },
        };
      });
    },
    async orderStatuses(list) {
      return list.map((ord) => ({ externalId: ord.externalId, cancelled: cancelled.has(ord.externalId) }));
    },
    async perform(type, input, { order, supply }) {
      const key = `${type}:${order?.externalId || supply?.id}:${JSON.stringify(input.cis || '')}`;
      calls.push({ type, key });
      if (failNext) {
        const mode = failNext;
        failNext = null;
        if (mode === 'lost') { done.set(key, true); throw new Error('net.timeout'); } // дошло, ответ потерян
        throw Object.assign(new Error('mp.rejected'), { code: 'mp.rejected', definite: mode === 'definite' });
      }
      done.set(key, true);
      if (type === 'mp.createSupply') return { externalId: `${id.toUpperCase()}-${supply.id.slice(-6)}` };
      return {};
    },
    async reconcile(type, input, { order, supply }) {
      const key = `${type}:${order?.externalId || supply?.id}:${JSON.stringify(input.cis || '')}`;
      return done.has(key) ? 'completed' : 'failed';
    },
  };
}

/** Демо-проверка ГИС МТ: статус по списку demoKiz. */
export function demoKizChecker(list = demoKiz()) {
  const byCis = new Map(list.map((k) => [k.code.split(GS)[0], k.status]));
  let online = true;
  return {
    setOnline(v) { online = v; },
    async check(cis) {
      if (!online) throw new Error('gismt.unavailable');
      return { status: byCis.get(cis) || 'ok' };
    },
  };
}

export function demoStickerCode(externalId, mp) {
  return stickerCode({ externalId, mp });
}

/** Демо-отправка документов в ГИС МТ: принимает подписанное, через пару секунд — «принят». */
export function demoDocumentSender({ now = () => Date.now() } = {}) {
  const docs = new Map();
  return {
    async send({ id, signature }) {
      if (!signature) throw Object.assign(new Error('gismt.badSignature'), { code: 'gismt.badSignature', definite: true });
      const gisId = `demo-${id}`;
      if (!docs.has(gisId)) docs.set(gisId, now());
      return { gisId };
    },
    async status(gisId) {
      if (!docs.has(gisId)) return 'notFound';
      return now() - docs.get(gisId) > 2000 ? 'accepted' : 'processing';
    },
  };
}
