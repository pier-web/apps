#!/usr/bin/env node --expose-gc
// Нагрузочный прогон Packplace на эмуляторах (ТЗ 8.4): «≥ 12 ч без
// перезапуска, рост памяти ≤ 50 МБ», «от скана до реакции ≤ 100 мс p95»,
// «от комплектации до передачи на принтер ≤ 300 мс p95».
//
//   node --expose-gc tools/packplace-soak.mjs --hours 12            # реальный прогон смены
//   node --expose-gc tools/packplace-soak.mjs --orders 20000        # быстрый: столько заказов подряд
//
// Площадки — демо с бесконечным потоком заказов; поставки закрываются, старое
// выносится (prune), как в рабочем месте. Хранилище — файлы во временной
// папке (как у Pier), чтобы журнал рос на диске, а не в памяти.
import { mkdtempSync, mkdirSync, appendFileSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { makeRig, fakeClock } from '../test/packplace-rig.mjs';
import { DEMO_PRODUCTS, demoKiz, makeKiz, demoMarketplace } from '../src/packplace/demo.js';
import { parseLog } from '../src/packplace/store.js';

const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? Number(process.argv[i + 1]) : def; };
const hours = arg('hours', 0);
const maxOrders = arg('orders', hours ? Infinity : 3000);
const dir = mkdtempSync(join(tmpdir(), 'pp-soak-'));

// Файловое хранилище с тем же интерфейсом, что pierStore: журнал дописывается строками.
function fileStore(root) {
  const f = (k) => join(root, k.replace(/[^\w.-]/g, '_'));
  return {
    async get(k) { return existsSync(f(`${k}.json`)) ? JSON.parse(readFileSync(f(`${k}.json`), 'utf8')) : null; },
    async put(k, v) { if (v == null) { rmSync(f(`${k}.json`), { force: true }); return; } writeFileSync(f(`${k}.json`), JSON.stringify(v)); },
    async append(s, r) { appendFileSync(f(`${s}.jsonl`), `${JSON.stringify(r)}\n`); },
    async read(s) { return existsSync(f(`${s}.jsonl`)) ? parseLog(readFileSync(f(`${s}.jsonl`), 'utf8')) : []; },
    async streams() { return []; },
  };
}

// Бесконечные заказы: однотоварные, товары по кругу; КИЗ генерируются уникальными.
const singles = [DEMO_PRODUCTS[3], DEMO_PRODUCTS[4], DEMO_PRODUCTS[0], DEMO_PRODUCTS[5]];
let orderNo = 0;
function batch(now, n) {
  return Array.from({ length: n }, () => {
    const p = singles[orderNo % singles.length];
    orderNo += 1;
    return { mp: 'wb', externalId: String(5500000000 + orderNo), createdAt: new Date(now).toISOString(), shipBy: new Date(now + 3600e3).toISOString(), items: [{ barcode: p.barcode, qty: 1 }] };
  });
}

const clock = fakeClock();
const store = fileStore(dir);
const rig = await makeRig({ store, clock });
// Начальные демо-заказы стенда (среди них многотоварные) прогону не нужны.
for (const id of Object.keys(rig.coordinator.state.orders)) await rig.coordinator.cancelOrder(id);
const lat = { scan: [], print: [] };
const gc = () => globalThis.gc?.();
gc();
const heap0 = process.memoryUsage().heapUsed;
const started = performance.now();
let packed = 0;
let kizN = 0;
let lastReport = started;

async function timed(code) {
  const t0 = performance.now();
  await rig.scan(code);
  return performance.now() - t0;
}

while (packed < maxOrders && (!hours || performance.now() - started < hours * 3600e3)) {
  // Подвезти заказы, когда кончаются.
  if (!Object.values(rig.coordinator.state.orders).some((o) => o.status === 'new')) {
    const mp = demoMarketplace('wb', { now: clock.now(), seed: batch(clock.now(), 200) });
    rig.coordinator.setIntegration('wb', mp);
    rig.coordinator.setIntegration('ozon', null);
    await rig.coordinator.sync();
  }
  await rig.start();
  const p = singles[packed % singles.length];
  lat.scan.push(await timed(p.barcode));
  if (p.marked) {
    kizN += 1;
    const t0 = performance.now();
    await rig.scan(makeKiz(p.gtin, `SOAK${String(kizN).padStart(9, '0')}`));
    lat.print.push(performance.now() - t0);
  }
  if (rig.state !== 'verify_label') { console.error('unexpected state', rig.state, rig.signals.at(-1)); process.exit(1); }
  lat.scan.push(await timed(rig.stickerOf(rig.ctx.orderId)));
  packed += 1;
  // Сигналы стенд копит для тестов; в приложении их никто не хранит.
  rig.signals.length = 0;
  clock.advance(20000);
  // Раз в 100 заказов: поставка, погрузка, закрытие и вынос старого — как в смене.
  if (packed % 100 === 0) {
    const supply = await rig.coordinator.createSupply('wb');
    for (const id of supply.orders) await rig.coordinator.scanForSupply(supply.id, rig.coordinator.state.orders[id].sticker.code);
    await rig.coordinator.closeSupply(supply.id);
    await rig.coordinator.runOutbox();
    clock.advance(25 * 3600e3);
    await rig.coordinator.prune();
  }
  if (performance.now() - lastReport > 60000) {
    lastReport = performance.now();
    gc();
    console.log(`${(lastReport - started) / 60000 | 0} мин: ${packed} заказов, память +${((process.memoryUsage().heapUsed - heap0) / 1048576).toFixed(1)} МБ`);
  }
}
gc();
const p95 = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length * 0.95)] ?? 0; };
const growth = (process.memoryUsage().heapUsed - heap0) / 1048576;
const result = {
  orders: packed, minutes: +((performance.now() - started) / 60000).toFixed(1),
  scanP95ms: +p95(lat.scan).toFixed(1), kizToPrinterP95ms: +p95(lat.print).toFixed(1),
  heapGrowthMB: +growth.toFixed(1), journalRecords: (await store.read(rig.stream)).length,
  ok: p95(lat.scan) <= 100 && p95(lat.print) <= 300 && growth <= 50,
};
console.log(JSON.stringify(result, null, 2));
rmSync(dir, { recursive: true, force: true });
process.exit(result.ok ? 0 : 1);
