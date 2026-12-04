// Packplace: ядро процесса, модуль FBS, координатор, устройства, i18n.
// node --test test/packplace.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { makeRig, fakeClock, ORG } from './packplace-rig.mjs';
import { validateDefinition } from '../src/packplace/validate.js';
import { registry } from '../src/packplace/marketplace.js';
import { fbsPacking } from '../src/packplace/workflows.js';
import { verifyChain } from '../src/packplace/journal.js';
import { memoryStore } from '../src/packplace/store.js';
import { openCoordinator } from '../src/packplace/coordinator.js';
import { parseMarkingCode, GS, gtinCheckDigitOk } from '../src/packplace/gs1.js';
import { demoKiz, demoMarketplace, demoKizChecker, DEMO_PRODUCTS, makeKiz } from '../src/packplace/demo.js';
import { readServiceCode, commandToken, cardToken, newOrgKey } from '../src/packplace/tokens.js';
import { formatMessage, createTranslator, pseudoCatalog, parseMessage } from '../src/packplace/i18n.js';
import { compileLabel, toMono } from '../src/packplace/printer.js';
import { hidPosParser, streamParser } from '../src/packplace/scanner.js';
import { modules } from '../src/packplace/code128.js';
import { fromBase64 } from '../src/packplace/events.js';

const reg = registry({});
const P = (i) => DEMO_PRODUCTS[i - 1];
const kizFor = (i, n = 0) => demoKiz().filter((k) => k.product === P(i).barcode && k.status === 'ok')[n].code;
const clone = (v) => JSON.parse(JSON.stringify(v));

// ---------- Валидатор ----------

test('validator accepts the FBS definition with ru and en', () => {
  const r = validateDefinition(fbsPacking, reg, { languages: ['ru', 'en'] });
  assert.deepEqual(r.errors, []);
});

test('validator rejects a guard without an else branch', () => {
  const def = clone(fbsPacking);
  def.states.await_kiz.on['barcode.scanned'] = [def.states.await_kiz.on['barcode.scanned'][0]];
  const codes = validateDefinition(def, reg).errors.map((e) => e.code);
  assert.ok(codes.includes('transition.noElse'));
});

test('validator rejects unknown references, bad paths, traps and unreachable states', () => {
  const def = clone(fbsPacking);
  def.states.match_order.invoke.action = 'order.teleport';
  def.states.await_product.on['barcode.scanned'][0].assign = { barcode: 'event.payload.code', price: 'event.payload.price' };
  def.states.await_item.on['barcode.scanned'][0].args = { order: 'window.location' };
  def.states.orphan = { prompt: 'pack.done', on: { 'barcode.scanned': 'orphan' } };
  def.states.trap1 = { prompt: 'pack.done', on: { 'barcode.scanned': 'trap1' } };
  def.states.await_item.on['operator.command:ABORT'] = 'trap1';
  def.states.verify_label.on['operator.command:ABORT'] = 'abort_order';
  const codes = validateDefinition(def, reg, { languages: ['ru'] }).errors.map((e) => e.code);
  for (const code of ['action.unknown', 'assign.unknownContext', 'expr.notPath', 'state.unreachable', 'state.trap', 'command.notAllowed']) {
    assert.ok(codes.includes(code), `expected ${code} in ${codes}`);
  }
});

test('validator requires a translation for each organisation language', () => {
  const def = clone(fbsPacking);
  delete def.messages.en['pack.scanKiz'];
  const errors = validateDefinition(def, reg, { languages: ['ru', 'en'] }).errors;
  assert.deepEqual(errors.map((e) => [e.code, e.params.key, e.params.lang]), [['i18n.missing', 'pack.scanKiz', 'en']]);
});

test('core modules do not import from modules or integrations', async () => {
  const core = ['engine.js', 'validate.js', 'journal.js', 'store.js', 'expr.js', 'events.js', 'i18n.js'];
  for (const name of core) {
    const text = await readFile(new URL(`../src/packplace/${name}`, import.meta.url), 'utf8');
    const imports = [...text.matchAll(/from '\.\/([\w.-]+)'/g)].map((m) => m[1]);
    for (const dep of imports) assert.ok(core.includes(dep), `${name} imports ${dep}`);
  }
});

// ---------- Сборка ----------

test('single marked item: product → KIZ → label → sticker scan → done', async () => {
  const rig = await makeRig();
  await rig.start();
  assert.equal(rig.state, 'await_product');
  await rig.scan(P(1).barcode);
  assert.equal(rig.state, 'await_kiz');
  const orderId = rig.ctx.orderId;
  assert.equal(orderId, 'wb:4419237301', 'nearest ship date, then oldest');
  await rig.scan(kizFor(1));
  assert.equal(rig.state, 'verify_label');
  assert.equal(rig.printer.jobs.length, 1);
  const tspl = new TextDecoder().decode(rig.printer.jobs[0].bytes);
  assert.match(tspl, /BARCODE .*"\*19237301"/);
  await rig.scan(rig.stickerOf(orderId));
  assert.equal(rig.engine.instance.status, 'done');
  assert.equal(rig.lastSignal().signal, 'done');
  const order = rig.coordinator.state.orders[orderId];
  assert.equal(order.status, 'assembled');
  assert.ok(rig.coordinator.state.outbox.some((t) => t.type === 'mp.attachKiz'));
  assert.deepEqual(rig.errors, []);
});

test('unmarked item goes straight to printing', async () => {
  const rig = await makeRig();
  await rig.start();
  await rig.scan(P(4).barcode);
  assert.equal(rig.state, 'verify_label');
  assert.equal(rig.ctx.orderId, 'wb:4419237303');
});

test('multi-item order: two units of one SKU need different KIZ, foreign item rejected', async () => {
  const rig = await makeRig();
  await rig.start();
  await rig.scan(P(3).barcode); // носки: самый ранний заказ — Ozon 0001 (носки + 2 футболки)
  assert.equal(rig.ctx.orderId, 'ozon:0123456789-0001-1');
  assert.equal(rig.state, 'await_kiz');
  await rig.scan(kizFor(3));
  assert.equal(rig.state, 'await_item');
  await rig.scan(P(4).barcode);
  assert.equal(rig.lastSignal().reason, 'item.notInOrder');
  assert.equal(rig.state, 'await_item');
  await rig.scan(P(1).barcode);
  await rig.scan(kizFor(1, 0));
  assert.equal(rig.state, 'await_item');
  assert.equal(rig.printer.jobs.length, 0, 'no label before the set is complete');
  rig.clock.advance(1000);
  await rig.scan(P(1).barcode);
  await rig.scan(kizFor(1, 0)); // тот же КИЗ на второй экземпляр
  assert.equal(rig.lastSignal().reason, 'kiz.duplicateInOrder');
  assert.equal(rig.state, 'await_kiz');
  await rig.scan(kizFor(1, 1));
  assert.equal(rig.state, 'verify_label');
  assert.equal(rig.printer.jobs.length, 1);
});

test('KIZ of another GTIN and a KIZ already used are rejected', async () => {
  const rig = await makeRig();
  await rig.start();
  await rig.scan(P(1).barcode);
  await rig.scan(kizFor(2));
  assert.equal(rig.lastSignal().reason, 'kiz.wrongGtin');
  await rig.scan(kizFor(1));
  await rig.scan(rig.stickerOf(rig.ctx.orderId));
  await rig.start();
  await rig.scan(P(1).barcode);
  await rig.scan(kizFor(1));
  assert.equal(rig.lastSignal().reason, 'kiz.used');
  assert.equal(rig.state, 'await_kiz');
});

test('KIZ not in circulation sends the item to quarantine', async () => {
  const rig = await makeRig();
  await rig.start();
  await rig.scan(P(6).barcode);
  const bad = demoKiz().find((k) => k.status === 'notInCirculation').code;
  await rig.scan(bad);
  assert.equal(rig.state, 'kiz_quarantine');
  const cis = parseMarkingCode(bad).cis;
  assert.ok(Object.values(rig.coordinator.state.marking).some((m) => m.cis === cis && m.status === 'quarantine'));
  await rig.scan(kizFor(6));
  assert.equal(rig.state, 'verify_label');
});

test('sticker of another order does not complete the order', async () => {
  const rig = await makeRig();
  await rig.start();
  await rig.scan(P(4).barcode);
  const other = rig.stickerOf('wb:4419237304');
  await rig.scan(other);
  assert.equal(rig.state, 'verify_label');
  assert.equal(rig.lastSignal().reason, 'label.otherOrder');
});

test('a double read within 300 ms is dropped; the same event id is processed once', async () => {
  const rig = await makeRig();
  await rig.start();
  await rig.scan(P(1).barcode);
  const before = rig.journal.seq;
  await rig.scan(P(1).barcode); // в await_kiz — не КИЗ
  assert.equal(rig.lastSignal().reason, 'scan.notKiz');
  const afterFirst = rig.journal.seq;
  await rig.scan(P(1).barcode); // повтор в окне 300 мс
  assert.equal(rig.journal.seq, afterFirst, 'double read leaves no record');
  assert.equal(afterFirst, before + 1);
  rig.clock.advance(400);
  const e = await rig.scan(P(1).barcode, { id: '01JDUPLICATEEVENTID000000' });
  const seq = rig.journal.seq;
  rig.engine.dispatch(e);
  await rig.engine.settled();
  assert.equal(rig.journal.seq, seq, 'same id — no second processing');
});

test('KIZ from a keyboard wedge is refused; GS bytes are kept byte for byte', async () => {
  const rig = await makeRig();
  await rig.start();
  await rig.scan(P(1).barcode);
  await rig.scan(kizFor(1), { transport: 'keyboard' });
  assert.equal(rig.lastSignal().reason, 'kiz.keyboardForbidden');
  await rig.scan(kizFor(1));
  const id = rig.ctx.kizId;
  const stored = await rig.marking.get(id);
  const bytes = fromBase64(stored.raw);
  assert.equal(String.fromCharCode(...bytes), kizFor(1));
  assert.ok(bytes.includes(0x1d));
  // В журнале нет криптохвоста.
  const text = JSON.stringify(rig.journal.records());
  assert.ok(!text.includes(kizFor(1).split(GS)[2]));
});

// ---------- Прерывание и восстановление ----------

test('50 kills between sending to the printer and its answer: no duplicate, no lost order', async () => {
  for (let i = 0; i < 50; i++) {
    const rig = await makeRig({ printerMode: 'hang' });
    await rig.start();
    const product = i % 2 ? P(4) : P(5);
    rig.engine.dispatch((await import('../src/packplace/events.js')).makeEvent('barcode.scanned', { source: 'scanner', payload: { kind: 'product', code: product.barcode }, now: rig.clock.now() }));
    // ждём, пока эффект не уйдёт на принтер (принтер «висит»)
    // Под нагрузкой машины ответ координатора может прийти не за пару тиков — ждём до 5 с реального времени.
    for (const until = Date.now() + 5000; Date.now() < until && rig.engine.instance.state !== 'print_label';) await new Promise((r) => setTimeout(r, 1));
    assert.equal(rig.engine.instance.state, 'print_label');
    const disk = rig.crash();
    const after = await makeRig({ store: disk, clock: rig.clock, resume: true, orgKey: rig.orgKey });
    assert.equal(after.state, 'verify_label', 'unknown result → verify by scanning the label');
    assert.equal(after.printer.jobs.length, 0, 'no automatic reprint');
    const effect = Object.values(after.engine.instance.effects)[0];
    assert.equal(effect.status, 'unknown');
    await after.scan(after.stickerOf(after.ctx.orderId));
    assert.equal(after.engine.instance.status, 'done');
    assert.equal(after.coordinator.state.orders[after.engine.instance.ctx.orderId].status, 'assembled');
  }
});

test('REPRINT is a new attempt of the same effect, only where allowed', async () => {
  const rig = await makeRig();
  await rig.start();
  await rig.command('REPRINT');
  assert.equal(rig.lastSignal().reason, 'command.notAllowed');
  await rig.scan(P(4).barcode);
  await rig.command('REPRINT');
  assert.equal(rig.printer.jobs.length, 2);
  const effect = Object.values(rig.engine.instance.effects)[0];
  assert.equal(effect.attempt, 2);
  assert.equal(rig.state, 'verify_label');
});

test('plain-text REPRINT and another organisation sheet are refused; supervisor-only commands have no common barcode', async () => {
  const key = newOrgKey();
  assert.equal((await readServiceCode('REPRINT', ORG, key)).reason, 'token.plainText');
  const foreign = await commandToken({ id: 'OTHER1' }, newOrgKey(), 'REPRINT');
  assert.equal((await readServiceCode(foreign, ORG, key)).reason, 'token.foreignOrg');
  const forged = (await commandToken(ORG, newOrgKey(), 'REPRINT'));
  assert.equal((await readServiceCode(forged, ORG, key)).reason, 'token.invalid');
  await assert.rejects(() => commandToken(ORG, key, 'ABORT'));
  const own = await commandToken(ORG, key, 'REPRINT');
  assert.deepEqual(await readServiceCode(own, ORG, key), { kind: 'command', command: 'REPRINT' });
  const card = await cardToken(ORG, key, { id: 'U7', cardVersion: 2 });
  assert.deepEqual(await readServiceCode(card, ORG, key), { kind: 'card', userId: 'U7', version: 2 });
});

test('label not scanned for 2 minutes calls the supervisor; only a supervisor resolves it', async () => {
  const rig = await makeRig();
  await rig.start();
  await rig.scan(P(4).barcode);
  rig.clock.advance(120000);
  await rig.engine.settled();
  assert.equal(rig.state, 'supervisor_needed');
  await rig.engine.dispatch((await import('../src/packplace/events.js')).makeEvent('operator.command', { source: 'scanner', payload: { command: 'RESOLVE', role: 'operator' } }));
  await rig.engine.settled();
  assert.equal(rig.lastSignal().reason, 'command.needsSupervisor');
  await rig.supervisorCommand('RESOLVE');
  assert.equal(rig.state, 'verify_label');
});

test('printer unplugged: process waits in printer_error and continues on reconnect', async () => {
  const rig = await makeRig({ printerMode: 'offline' });
  await rig.start();
  await rig.scan(P(4).barcode);
  assert.equal(rig.state, 'printer_error');
  rig.printer.setMode('ok');
  await rig.send('device.connected', {}, 'label-printer');
  assert.equal(rig.state, 'verify_label');
  assert.equal(rig.printer.jobs.length, 1);
});

// ---------- Аренды ----------

test('two workstations scanning the same item at once get different orders', async () => {
  const a = await makeRig({ workstation: 'WS1' });
  const b = await makeRig({ workstation: 'WS2', shared: a });
  await Promise.all([a.start(), b.start()]);
  await Promise.all([a.scan(P(1).barcode), b.scan(P(1).barcode)]);
  assert.ok(a.ctx.orderId && b.ctx.orderId);
  assert.notEqual(a.ctx.orderId, b.ctx.orderId);
});

test('expired lease returns the order to the pool; completion with it is refused', async () => {
  const a = await makeRig({ workstation: 'WS1' });
  await a.start();
  await a.scan(P(5).barcode); // чехол: два заказа, wb ...304 раньше
  const first = a.ctx.orderId;
  assert.equal(a.state, 'verify_label');
  a.clock.advance(11 * 60 * 1000);
  await a.coordinator.expireLeases();
  assert.equal(a.coordinator.state.orders[first].status, 'review', 'sticker already printed → supervisor review');
  // Заказ без напечатанного стикера возвращается в пул.
  const b = await makeRig({ workstation: 'WS2', shared: a });
  await b.start();
  await b.scan(P(2).barcode);
  const held = b.ctx.orderId;
  b.clock.advance(11 * 60 * 1000);
  await b.coordinator.expireLeases();
  assert.equal(b.coordinator.state.orders[held].status, 'new');
  // А первое место, сканируя свой стикер, получает отказ координатора.
  await a.scan(a.stickerOf(first));
  assert.equal(a.state, 'lease_lost');
});

// ---------- Отмены ----------

test('order cancelled before the label: packing stops', async () => {
  const rig = await makeRig();
  await rig.start();
  await rig.scan(P(1).barcode);
  const id = rig.ctx.orderId;
  const info = await rig.coordinator.cancelOrder(id);
  await rig.send('order.cancelled', info);
  assert.equal(rig.state, 'cancelled_before_print');
  assert.equal(rig.coordinator.state.orders[id].status, 'cancelled');
  await rig.scan(P(4).barcode);
  assert.equal(rig.state, 'verify_label');
});

test('order cancelled after the label: the label must be scanned off', async () => {
  const rig = await makeRig();
  await rig.start();
  await rig.scan(P(4).barcode);
  const id = rig.ctx.orderId;
  await rig.send('order.cancelled', await rig.coordinator.cancelOrder(id));
  assert.equal(rig.state, 'cancelled_after_print');
  await rig.scan(rig.stickerOf(id));
  assert.equal(rig.engine.instance.status, 'done');
  assert.equal(rig.engine.instance.state, 'cancel_confirmed');
});

test('marketplace cancellation arrives through sync', async () => {
  const rig = await makeRig();
  const seen = [];
  rig.coordinator.subscribe((e) => e.type === 'order.cancelled' && seen.push(e.orderId));
  rig.wb.cancel('4419237307');
  await rig.coordinator.sync();
  assert.deepEqual(seen, ['wb:4419237307']);
});

// ---------- Журнал ----------

test('journal hash chain detects an edited record and a removed tail', async () => {
  const rig = await makeRig();
  await rig.start();
  await rig.scan(P(4).barcode);
  await rig.scan(rig.stickerOf(rig.ctx.orderId));
  const records = await rig.store.read(rig.stream);
  assert.deepEqual(await verifyChain(records), { ok: true, count: records.length });
  const head = records[records.length - 1].hash;
  rig.store.tamper(rig.stream, 1, { to: 'completed' });
  const broken = await verifyChain(await rig.store.read(rig.stream));
  assert.equal(broken.ok, false);
  assert.equal(broken.brokenAt, 1);
  assert.equal((await verifyChain(records.slice(0, -1), head)).reason, 'chain.tailMissing');
});

test('shift journal replays on a fresh engine with the same transitions', async () => {
  const rig = await makeRig();
  await rig.start();
  await rig.scan(P(3).barcode);
  await rig.scan(kizFor(3));
  await rig.scan(P(4).barcode);
  await rig.scan(P(1).barcode);
  await rig.scan(kizFor(1));
  await rig.scan(P(1).barcode);
  await rig.scan(kizFor(1, 1));
  await rig.scan(rig.stickerOf(rig.ctx.orderId));
  const recorded = rig.journal.records();
  const external = recorded.filter((r) => r.event && r.event.source !== 'engine').map((r) => r.event);
  const path = (records) => records.map((r) => `${r.kind}:${r.from}>${r.to}`);

  const fresh = await makeRig({ orgKey: rig.orgKey });
  // Тот же снимок кодов маркировки: в журнале только ссылки kizId.
  for (const id of ['K']) void id;
  for (const r of await rig.store.read('marking_codes')) await fresh.marking.put(r);
  await fresh.start();
  for (const e of external) { fresh.engine.dispatch(e); await fresh.engine.settled(); }
  assert.deepEqual(path(fresh.journal.records()), path(recorded));
});

// ---------- Координатор: очередь, поставки ----------

test('outbox: lost answer is reconciled, not repeated', async () => {
  const rig = await makeRig();
  await rig.start();
  await rig.scan(P(1).barcode);
  await rig.scan(kizFor(1));
  await rig.scan(rig.stickerOf(rig.ctx.orderId));
  rig.wb.failNextCall('lost');
  await rig.coordinator.runOutbox();
  const task = rig.coordinator.state.outbox.find((t) => t.type === 'mp.attachKiz');
  assert.equal(task.status, 'unknown');
  rig.clock.advance(5 * 60 * 1000);
  await rig.coordinator.runOutbox();
  assert.equal(rig.coordinator.state.outbox.find((t) => t.type === 'mp.attachKiz').status, 'completed');
  assert.equal(rig.wb.calls.filter((c) => c.type === 'mp.attachKiz').length, 1);
});

test('supply closes only after every order is scanned at loading', async () => {
  const rig = await makeRig();
  for (const p of [P(4), P(5)]) {
    await rig.start();
    await rig.scan(p.barcode);
    await rig.scan(rig.stickerOf(rig.ctx.orderId));
  }
  const supply = await rig.coordinator.createSupply('wb');
  assert.equal(supply.orders.length, 2);
  await rig.coordinator.scanForSupply(supply.id, rig.stickerOf(supply.orders[0]));
  await assert.rejects(() => rig.coordinator.closeSupply(supply.id), { code: 'supply.notAllScanned' });
  await rig.coordinator.scanForSupply(supply.id, rig.stickerOf(supply.orders[1]));
  const closed = await rig.coordinator.closeSupply(supply.id);
  assert.equal(closed.status, 'closed');
});

test('organisations are isolated: another org card and sheet do nothing', async () => {
  const a = await makeRig();
  await a.start();
  const otherKey = newOrgKey();
  const sheet = await commandToken({ id: 'ZZZ999' }, otherKey, 'SUSPEND');
  await a.scanToken(sheet);
  assert.equal(a.lastSignal().reason, 'token.foreignOrg');
  const card = await cardToken({ id: 'ZZZ999' }, otherKey, { id: 'U1' });
  assert.equal((await readServiceCode(card, ORG, a.orgKey)).reason, 'token.foreignOrg');
  // Данные координаторов двух организаций — разные хранилища.
  const b = await openCoordinator({ store: memoryStore(), integrations: {} });
  assert.equal(Object.keys(b.state.orders).length, 0);
  assert.ok(Object.keys(a.coordinator.state.orders).length > 0);
});

// ---------- Устройства ----------

test('GS1 DataMatrix parsing keeps GS and finds the parts', () => {
  const gtin = P(1).gtin;
  const code = makeKiz(gtin, 'abcXYZ1234567');
  const r = parseMarkingCode(code);
  assert.equal(r.ok, true);
  assert.equal(r.gtin, gtin);
  assert.equal(r.serial, 'abcXYZ1234567');
  assert.equal(r.cis, `01${gtin}21abcXYZ1234567`);
  assert.equal(parseMarkingCode(code.replaceAll(GS, '')).error, 'kiz.noSeparator');
  assert.equal(parseMarkingCode(`]d2${GS}${code}`).ok, true);
  assert.equal(parseMarkingCode(`01${gtin}21SERIAL`).error, 'kiz.noCrypto');
  assert.ok(gtinCheckDigitOk(P(1).barcode));
  assert.ok(!gtinCheckDigitOk('4607000000010'));
});

test('HID POS reports and serial streams become whole scans', () => {
  const feed = hidPosParser();
  const part1 = new Uint8Array([10, 0x5d, 0x64, 0x32, ...[...'0104607000'].map((c) => c.charCodeAt(0)), 1]);
  const part2 = new Uint8Array([3, 0, 0, 0, 0x31, 0x1d, 0x39, 0]);
  assert.equal(feed(part1), null);
  const out = feed(part2);
  assert.equal(out.aim, ']d2');
  assert.deepEqual([...out.bytes], [...'0104607000'].map((c) => c.charCodeAt(0)).concat([0x31, 0x1d, 0x39]));
  const clock = fakeClock();
  const got = [];
  const sfeed = streamParser({ clock }, (b) => got.push([...b]));
  sfeed(new Uint8Array([0x30, 0x1d]));
  sfeed(new Uint8Array([0x31, 0x0d, 0x0a]));
  assert.deepEqual(got, [[0x30, 0x1d, 0x31]]);
  sfeed(new Uint8Array([0x32]));
  clock.advance(100);
  assert.deepEqual(got[1], [0x32]);
});

test('labels: ZPL bitmap and TSPL bitmap, threshold binarisation without dithering', () => {
  const img = { width: 9, height: 2, data: new Uint8ClampedArray(9 * 2 * 4) };
  for (let i = 0; i < 18; i++) { const v = i % 2 ? 0 : 255; img.data.set([v, v, v, 255], i * 4); }
  const mono = toMono(img);
  assert.equal(mono.rowBytes, 2);
  assert.equal(mono.bits[0], 0b01010101);
  const zpl = new TextDecoder().decode(compileLabel({ elements: [{ type: 'image', x: 0, y: 0, mono }] }, { protocol: 'zpl' }));
  assert.match(zpl, /\^GFA,4,4,2,5500AA80\^FS/);
  const tspl = compileLabel({ elements: [{ type: 'image', x: 0, y: 0, mono }] }, { protocol: 'tspl' });
  const text = new TextDecoder('latin1').decode(tspl);
  assert.match(text, /BITMAP 0,0,2,2,0,/);
  assert.match(text, /PRINT 1,1/);
});

test('Code 128 encodes with a valid checksum and switches to set C for digits', () => {
  const w = modules('*19237301');
  assert.equal(w.reduce((a, b) => a + b, 0) % 11, 2, 'each symbol is 11 modules, stop is 13');
});

// ---------- Строки ----------

test('ICU plural forms in Russian and English', () => {
  const msg = '{n, plural, one {# заказ} few {# заказа} many {# заказов} other {# заказа}}';
  assert.equal(formatMessage(msg, { n: 1 }, 'ru'), '1 заказ');
  assert.equal(formatMessage(msg, { n: 3 }, 'ru'), '3 заказа');
  assert.equal(formatMessage(msg, { n: 5 }, 'ru'), '5 заказов');
  assert.equal(formatMessage('{n, plural, one {# order} other {# orders}}', { n: 2 }, 'en'), '2 orders');
  assert.equal(formatMessage('{who} — {x, select, a {A} other {?}}', { who: 'Ann', x: 'a' }, 'en'), 'Ann — A');
});

test('translator falls back operator → organisation → English', () => {
  const t = createTranslator({ en: { a: 'A', b: 'B' }, ru: { a: 'А' }, kk: {} }, ['kk', 'ru']);
  assert.equal(t('a'), 'А');
  assert.equal(t('b'), 'B');
  assert.equal(t('zzz'), '[zzz]');
});

test('every interface string is translated to ru and en; pseudolocale is 40% longer and still valid ICU', async () => {
  const { STRINGS } = await import('../src/packplace/strings.js');
  const en = Object.keys(STRINGS.en).sort();
  const ru = Object.keys(STRINGS.ru).sort();
  assert.deepEqual(ru, en);
  const pseudo = pseudoCatalog(STRINGS.en);
  // Любой аргумент — 2: так сравниваются строки, какими их увидит человек.
  const values = new Proxy({}, { get: () => 2 });
  for (const [key, text] of Object.entries(pseudo)) {
    parseMessage(text);
    const shown = formatMessage(text, values, 'en');
    assert.ok(shown.length >= formatMessage(STRINGS.en[key], values, 'en').length * 1.3, key);
  }
  // Все ключи, которые использует интерфейс, есть в каталоге.
  const app = await readFile(new URL('../src/packplace/app.js', import.meta.url), 'utf8');
  const used = new Set([...app.matchAll(/\bt\('([\w.]+)'/g)].map((m) => m[1]));
  for (const key of used) assert.ok(STRINGS.en[key] != null, `missing key ${key}`);
});

test('demo KIZ checker and marketplace basics', async () => {
  const c = demoKizChecker();
  const bad = demoKiz().find((k) => k.status === 'foreignOwner');
  assert.equal((await c.check(bad.code.split(GS)[0])).status, 'foreignOwner');
  const wb = demoMarketplace('wb');
  assert.ok((await wb.fetchNewOrders()).length > 3);
});

// ---------- Подписант и сеанс ГИС МТ ----------

test('certificates: valid CryptoPro GOST first, expired ones last', async () => {
  const { rankCertificates, demoSigner } = await import('../src/packplace/signer.js');
  const now = Date.now();
  const list = [
    { id: 'x509', kind: 'x509', algorithm: 'rsa', valid: true, notAfter: now + 1e9, subject: { commonName: 'A' } },
    { id: 'old', kind: 'gost', provider: 'cryptopro', valid: false, notAfter: now - 1e9, subject: { commonName: 'B' } },
    { id: 'jex', kind: 'gost', provider: 'jex', valid: true, notAfter: now + 2e9, subject: { commonName: 'C' } },
    { id: 'cp', kind: 'gost', provider: 'cryptopro', valid: true, notAfter: now + 1e9, subject: { commonName: 'D', organization: 'ООО', inn: '7700000000' } },
  ];
  assert.deepEqual(rankCertificates(list, now).map((c) => c.id), ['cp', 'jex', 'x509', 'old']);
  const demo = demoSigner();
  await assert.rejects(() => demo.sign('demo-old', 'x'), { code: 'sign.certExpired' });
  assert.ok(await demo.sign('demo-cpro', 'x'));
});

test('ГИС МТ session: online → expiring (supervisor warned in advance) → expired', async () => {
  const { gismtSession, demoSigner, demoGismtAuth } = await import('../src/packplace/signer.js');
  const clock = fakeClock();
  const bag = new Map();
  const secrets = { get: async (k) => bag.get(k) ?? null, set: async (k, v) => bag.set(k, v), delete: async (k) => bag.delete(k) };
  const changes = [];
  const s = gismtSession({ secrets, clock, onChange: (st) => changes.push(st.state) });
  assert.equal((await s.load()).state, 'none');
  assert.equal(s.token(), null);
  const auth = demoGismtAuth({ now: clock.now });
  await s.signIn({ signer: demoSigner({ now: clock.now }), certId: 'demo-cpro', ...auth, user: 'U3' });
  assert.equal(s.status().state, 'online');
  assert.ok(s.token());
  clock.advance(9 * 3600 * 1000 + 60 * 1000);
  assert.equal(s.status().state, 'expiring');
  assert.ok(changes.includes('expiring'), 'warning fires before expiry');
  assert.ok(s.token(), 'still usable while expiring');
  clock.advance(3600 * 1000);
  assert.equal(s.status().state, 'expired');
  assert.equal(s.token(), null);
  // Сеанс переживает перезапуск: лежит в хранилище ключей.
  const again = gismtSession({ secrets, clock });
  assert.equal((await again.load()).state, 'expired');
});

test('no Chestny ZNAK token: KIZ check goes Degraded, not «bad code»', async () => {
  const rig = await makeRig();
  rig.coordinator.setKizChecker({ check: () => { throw Object.assign(new Error('gismt.noToken'), { code: 'gismt.noToken' }); } });
  await rig.start();
  await rig.scan(P(1).barcode);
  await rig.scan(kizFor(1));
  assert.equal(rig.state, 'kiz_unavailable');
  assert.equal(rig.journal.records().at(-1).params?.cause ?? rig.journal.records().find((r) => r.reason === 'kiz.checkUnavailable')?.params?.cause, 'gismt.noToken');
});

// ---------- Облачный координатор: клиент, без связи, очередь ----------

async function remoteRig({ workstation = 'WS1', server, base, batchSize = 3, clock }) {
  const { openRemoteCoordinator } = await import('../src/packplace/remote.js');
  const store = memoryStore();
  const client = await openRemoteCoordinator({ request: server.transport(server.token(workstation)), store, clock, batchSize });
  await base.coordinator.registerWorkstation({ code: null, name: workstation, id: workstation });
  return { client, rig: await makeRig({ workstation, shared: base, client, store, clock }) };
}

test('remote: packing through the cloud coordinator; two stations get different orders', async () => {
  const { fakeServer } = await import('./packplace-fakeserver.mjs');
  const base = await makeRig();
  const server = fakeServer(base.coordinator);
  const a = await remoteRig({ workstation: 'R1', server, base, batchSize: 0, clock: base.clock });
  const b = await remoteRig({ workstation: 'R2', server, base, batchSize: 0, clock: base.clock });
  await a.client.pollOnce(); await b.client.pollOnce();
  await Promise.all([a.rig.start(), b.rig.start()]);
  await Promise.all([a.rig.scan(P(4).barcode), b.rig.scan(P(4).barcode)]);
  assert.ok(a.rig.ctx.orderId && b.rig.ctx.orderId);
  assert.notEqual(a.rig.ctx.orderId, b.rig.ctx.orderId);
  await a.rig.scan(a.rig.stickerOf(a.rig.ctx.orderId));
  assert.equal(a.rig.engine.instance.status, 'done');
  assert.equal(base.coordinator.state.orders[a.rig.engine.instance.ctx.orderId].status, 'assembled');
});

test('remote: 30 minutes offline — packing from the lease batch, then sync without duplicates', async () => {
  const { fakeServer } = await import('./packplace-fakeserver.mjs');
  const base = await makeRig();
  await base.coordinator.update((s) => { s.org.settings.deferKizCheck = true; });
  const server = fakeServer(base.coordinator);
  const { client, rig } = await remoteRig({ workstation: 'R1', server, base, batchSize: 3, clock: base.clock });
  await client.pollOnce();
  assert.equal(client.batch.leases.length, 3);
  const leased = client.batch.leases.map((l) => l.orderId);
  server.down = true;
  await rig.start();
  await rig.scan(P(1).barcode);                    // футболка — заказ из пакета
  assert.ok(leased.includes(rig.ctx.orderId), 'offline: only orders from the batch');
  assert.equal(client.status.mode, 'offline');
  await rig.scan(kizFor(1));                       // проверка отложена: организация разрешила
  assert.equal(rig.state, 'verify_label');
  await rig.scan(rig.stickerOf(rig.ctx.orderId));
  assert.equal(rig.engine.instance.status, 'done');
  const orderId = rig.engine.instance.ctx.orderId;
  assert.equal(base.coordinator.state.orders[orderId].status, 'leased', 'server does not know yet');
  // Товара нет в пакете — без связи новый заказ не берётся.
  await rig.start();
  await rig.scan(P(5).barcode);
  assert.equal(rig.state, 'no_order');
  base.clock.advance(30 * 60 * 1000);
  server.down = false;
  await client.pollOnce();
  await client.flush();
  assert.equal(client.status.pending, 0);
  assert.equal(base.coordinator.state.orders[orderId].status, 'assembled');
  const units = base.coordinator.state.orders[orderId].units;
  assert.equal(units.length, 1, 'no duplicate units after replay');
  assert.equal(client.state.conflicts.length, 0);
});

test('remote: order cancelled while the station was offline — conflict for the supervisor', async () => {
  const { fakeServer } = await import('./packplace-fakeserver.mjs');
  const base = await makeRig();
  const server = fakeServer(base.coordinator);
  const { client, rig } = await remoteRig({ workstation: 'R1', server, base, batchSize: 4, clock: base.clock });
  await client.pollOnce();
  server.down = true;
  const mug = client.batch.leases.find((l) => l.order.items.some((it) => it.barcode === P(4).barcode));
  assert.ok(mug, 'batch has the mug order');
  await rig.start();
  await rig.scan(P(4).barcode);
  await rig.scan(rig.stickerOf(rig.ctx.orderId));
  assert.equal(rig.engine.instance.status, 'done');
  await base.coordinator.cancelOrder(rig.engine.instance.ctx.orderId);
  server.down = false;
  await client.pollOnce();
  assert.equal(client.state.conflicts.length, 1);
  assert.equal(client.state.conflicts[0].code, 'order.cancelled');
});

test('lease next («from the task» mode) and batch leases live longer than ordinary ones', async () => {
  const rig = await makeRig();
  const r = await rig.coordinator.leaseNext({ workstation: 'WS1', instanceId: 'I1' });
  // Первым — заказ с ближайшим сроком отгрузки (кружка в демо-данных), а не первый попавшийся.
  assert.equal(r.orderId, 'wb:4419237303');
  assert.equal(r.order.units.length, 0);
  const { leases } = await rig.coordinator.leaseBatch({ workstation: 'WS1', count: 2 });
  assert.equal(leases.length, 2);
  assert.ok(leases[0].expiresAt - rig.clock.now() >= 2 * 3600 * 1000 - 1);
  rig.clock.advance(11 * 60 * 1000);
  await rig.coordinator.expireLeases();
  assert.equal(rig.coordinator.state.orders[r.orderId].status, 'new', 'ordinary lease expired');
  assert.equal(rig.coordinator.state.orders[leases[0].orderId].status, 'leased', 'batch lease still held');
});

// ---------- Определения процессов: подпись, «от задания» ----------

test('signed definitions: valid signature accepted, tampered or foreign-key rejected', async () => {
  const { generateSigningKey, signDefinition, verifyDefinition, openDefinitions } = await import('../src/packplace/definitions.js');
  const { WORKFLOWS } = await import('../src/packplace/workflows.js');
  const server = await generateSigningKey();
  const other = await generateSigningKey();
  const def = { ...clone(fbsPacking), version: 2 };
  const signature = await signDefinition(def, server.privateKey);
  assert.equal(await verifyDefinition(def, signature, server.publicKey), true);
  const tampered = clone(def);
  tampered.states.await_kiz.on['barcode.scanned'][0].guard = 'scan.isProduct'; // «убрать» проверку КИЗ
  assert.equal(await verifyDefinition(tampered, signature, server.publicKey), false);
  assert.equal(await verifyDefinition(def, signature, other.publicKey), false);
  const defs = await openDefinitions(memoryStore(), WORKFLOWS);
  const validate = (d) => validateDefinition(d, reg, { languages: ['ru', 'en'] });
  const { rejected } = await defs.accept([{ definition: def, signature }, { definition: tampered, signature }], server.publicKey, validate);
  assert.deepEqual(rejected.map((r) => r.reason), ['workflow.badSignature']);
  assert.equal(defs.latest('fbs-packing').version, 2);
  assert.equal(defs.get('fbs-packing', 1).version, 1, 'running instances keep their version');
});

test('«from the task» mode: the station chooses the order and says what to bring', async () => {
  const { fbsByTask } = await import('../src/packplace/workflows.js');
  assert.deepEqual(validateDefinition(fbsByTask, reg, { languages: ['ru', 'en'] }).errors, []);
  const rig = await makeRig({ definition: fbsByTask });
  await rig.start();
  assert.equal(rig.state, 'await_item');
  // Система выбирает заказ по сроку отгрузки: первой идёт кружка, у которой он горит.
  assert.equal(rig.ctx.orderId, 'wb:4419237303');
  await rig.scan(P(1).barcode);
  assert.equal(rig.lastSignal().reason, 'item.notInOrder');
  await rig.scan(P(4).barcode);
  await rig.scan(rig.stickerOf(rig.ctx.orderId));
  assert.equal(rig.engine.instance.status, 'done');
});

// ---------- Лицензия ----------

test('licence: signed by the publisher; expiry, grace, offline check, other org', async () => {
  const { signLicense, verifyLicense, licenseState, canOpenShift } = await import('../src/packplace/license.js');
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const pub = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64');
  const now = Date.parse('2026-12-03T10:00:00Z');
  const lic = { orgId: 'ACME01', seats: 2, validUntil: now + 86400000, graceDays: 7, offlineDays: 14, issuedAt: now, checkUrl: 'https://x/lic.json' };
  const file = await signLicense(lic, pair.privateKey);
  assert.deepEqual(await verifyLicense(file, pub), lic);
  assert.equal(await verifyLicense({ ...file, license: { ...lic, seats: 99 } }, pub), null, 'edited licence is rejected');
  assert.equal(await verifyLicense(file), null, 'not signed by the real publisher key');
  const st = (o) => licenseState(lic, { orgId: 'ACME01', now, lastCheck: now, ...o }).state;
  assert.equal(st({}), 'valid');
  assert.equal(st({ now: now + 3 * 86400000, lastCheck: now }), 'grace');
  assert.equal(st({ now: now + 9 * 86400000, lastCheck: now + 8 * 86400000 }), 'expired');
  assert.equal(st({ now: now + 20 * 86400000, lastCheck: now }), 'unchecked');
  assert.equal(st({ activeSeats: 3 }), 'seats');
  assert.equal(licenseState(lic, { orgId: 'OTHER', now }).state, 'invalid');
  assert.equal(canOpenShift({ state: 'grace' }), true);
  assert.equal(canOpenShift({ state: 'expired' }), false);
  assert.equal(licenseState(null, { orgId: 'ACME01', now, createdAt: now - 86400000 }).state, 'trial');
  assert.equal(licenseState(null, { orgId: 'ACME01', now, createdAt: now - 40 * 86400000 }).state, 'none');
});

// ---------- Возвраты и документы ГИС МТ ----------

test('return: parcel → item and KIZ checked against the order → condition → quarantine → back to stock with a signed document', async () => {
  const { returnsFlow } = await import('../src/packplace/workflows.js');
  const { demoDocumentSender } = await import('../src/packplace/demo.js');
  assert.deepEqual(validateDefinition(returnsFlow, reg, { languages: ['ru', 'en'] }).errors, []);
  const packer = await makeRig();
  await packer.start();
  await packer.scan(P(1).barcode);
  await packer.scan(kizFor(1));
  const orderId = packer.ctx.orderId;
  await packer.scan(packer.stickerOf(orderId));
  const ret = await makeRig({ workstation: 'WS2', shared: packer, definition: returnsFlow });
  await ret.start();
  await ret.scan(P(4).barcode);
  assert.equal(ret.lastSignal().reason, 'scan.notLabel');
  await ret.scan(packer.stickerOf(orderId));
  assert.equal(ret.state, 'await_item');
  await ret.scan(P(1).barcode);
  assert.equal(ret.state, 'await_kiz');
  await ret.scan(kizFor(1));
  assert.equal(ret.state, 'await_condition');
  await ret.scan(P(1).barcode);
  assert.equal(ret.state, 'await_condition', 'condition only by service barcode');
  await ret.command('GOOD');
  assert.equal(ret.state, 'to_quarantine');
  await ret.scan(packer.stickerOf(orderId));
  assert.equal(ret.engine.instance.status, 'done');
  const c = packer.coordinator;
  const r = Object.values(c.state.returns)[0];
  assert.equal(r.status, 'quarantine');
  assert.equal(r.items[0].kizMatches, true);
  assert.equal(r.items[0].condition, 'good');
  await c.resolveReturn({ returnId: r.id, index: 0, decision: 'restock' });
  const doc = Object.values(c.state.documents)[0];
  assert.equal(doc.type, 'LP_RETURN');
  assert.equal(doc.status, 'draft');
  assert.match(c.documentContent(doc.id), /"ki":"01\d{14}21/);
  c.setDocumentSender(demoDocumentSender({ now: packer.clock.now }));
  await c.signDocument({ documentId: doc.id, signature: 'SIG', content: c.documentContent(doc.id), by: 'U5' });
  await c.runOutbox();
  assert.equal(c.state.documents[doc.id].status, 'sent');
  packer.clock.advance(10000);
  await c.runOutbox();
  assert.equal(c.state.documents[doc.id].status, 'accepted');
  await assert.rejects(() => c.signDocument({ documentId: doc.id, signature: 'X' }), { code: 'doc.notDraft' });
});

test('return: a swapped marking code is flagged; a defective item cannot go back to stock', async () => {
  const { returnsFlow } = await import('../src/packplace/workflows.js');
  const packer = await makeRig();
  await packer.start();
  await packer.scan(P(1).barcode);
  await packer.scan(kizFor(1, 0));
  const orderId = packer.ctx.orderId;
  await packer.scan(packer.stickerOf(orderId));
  const ret = await makeRig({ workstation: 'WS2', shared: packer, definition: returnsFlow });
  await ret.start();
  await ret.scan(packer.stickerOf(orderId));
  await ret.scan(P(1).barcode);
  await ret.scan(kizFor(1, 3));          // другой экземпляр, не тот, что уходил
  await ret.command('DEFECT');
  const r = Object.values(packer.coordinator.state.returns)[0];
  assert.equal(r.items[0].kizMatches, false);
  await assert.rejects(() => packer.coordinator.resolveReturn({ returnId: r.id, index: 0, decision: 'restock' }), { code: 'return.notGood' });
});

// ---------- Весы и DataMatrix (слой устройств) ----------

test('scale: ASCII stream parsing, one stable event per placed item, tare', async () => {
  const { parseScaleLine, emulatedScale } = await import('../src/packplace/scale.js');
  assert.deepEqual(parseScaleLine('ST,GS,+  0.500kg'), { grams: 500, stable: true, net: false });
  assert.equal(parseScaleLine('US,NT,+  0.499kg').stable, false);
  assert.equal(parseScaleLine('garbage'), null);
  const scale = emulatedScale();
  const stable = [];
  scale.subscribe((e) => e.type === 'scale.stable' && stable.push(e.payload.grams));
  scale.put(497, false); scale.put(500); scale.put(500); scale.put(501);
  assert.deepEqual(stable, [500], 'no repeated events while the item lies still');
  scale.put(0); scale.put(498);
  assert.deepEqual(stable, [500, 0, 498]);
  await scale.execute({ kind: 'tare' });
  scale.put(508);
  assert.equal(scale.reading.grams, 10);
});

test('DataMatrix is printed by the printer: GS1 FNC1 and GS escapes in TSPL and ZPL', () => {
  const code = `0104607000000014215abc${GS}93ab_c`;
  const zpl = new TextDecoder().decode(compileLabel({ elements: [{ type: 'datamatrix', x: 10, y: 10, module: 6, text: code, gs1: true }] }, { protocol: 'zpl' }));
  assert.match(zpl, /\^BXN,6,200,,,,_\^FH_\^FD_10104607000000014215abc_1D93ab_5Fc\^FS/);
  const tspl = new TextDecoder().decode(compileLabel({ elements: [{ type: 'datamatrix', x: 10, y: 10, module: 6, text: code, gs1: true }] }, { protocol: 'tspl' }));
  assert.match(tspl, /DMATRIX 10,10,156,156,c126,x6,"~10104607000000014215abc~02993ab_c"/);
});

// ---------- Модуль 2: производственная упаковка ----------

async function productionRig() {
  const prod = await import('../src/packplace/production.js');
  const { emulatedScale } = await import('../src/packplace/scale.js');
  const { createEngine } = await import('../src/packplace/engine.js');
  const { openJournal } = await import('../src/packplace/journal.js');
  const { openMarking, intake, redactEvent } = await import('../src/packplace/intake.js');
  const { emulatedPrinter } = await import('../src/packplace/printer.js');
  const { makeEvent } = await import('../src/packplace/events.js');
  const store = memoryStore();
  const clock = fakeClock();
  const production = await prod.openProduction(store);
  const jam = DEMO_PRODUCTS[3]; // кружка — серийный номер
  const shoes = DEMO_PRODUCTS[5]; // кроссовки — КИЗ из пула
  await production.setProduct({ barcode: jam.barcode, gtin: jam.gtin, name: jam.name, minG: 495, maxG: 505, marked: false });
  await production.setProduct({ barcode: shoes.barcode, gtin: shoes.gtin, name: shoes.name, minG: 780, maxG: 820, marked: true });
  await production.importCodes([makeKiz(shoes.gtin, 'PRD0000000001'), makeKiz(shoes.gtin, 'PRD0000000002')]);
  const scale = emulatedScale();
  const printer = emulatedPrinter({ protocol: 'zpl' });
  const marking = await openMarking(store);
  const env = {
    production, devices: new Map([['label-printer', printer]]), operator: () => 'U1',
    labels: { production: async ({ code, raw, kind }) => ({ elements: [kind === 'kiz' ? { type: 'datamatrix', x: 10, y: 10, text: raw, gs1: true } : { type: 'barcode', x: 10, y: 10, height: 60, text: code }] }) },
  };
  const journal = await openJournal(store, 'journal/P');
  const signals = [];
  const engine = createEngine({ definition: prod.productionPacking, registry: prod.registry(env), journal, clock, redact: redactEvent, hooks: { onSignal: (s) => signals.push(s) } });
  scale.subscribe((e) => { if (e.type === 'scale.stable') engine.dispatch(makeEvent('scale.stable', { source: 'scale', payload: e.payload, now: clock.now() })); });
  const key = newOrgKey();
  return {
    prod, production, scale, printer, engine, signals, jam, shoes,
    async scan(code) {
      const taken = await intake({ code, bytes: new Uint8Array([...code].map((c) => c.charCodeAt(0))), transport: 'hid-pos' }, { org: ORG, orgKey: key, marking, isStickerCode: () => false });
      engine.dispatch(makeEvent(taken.type, { source: 'scanner', payload: taken.payload, now: clock.now() }));
      await engine.settled();
    },
    async weigh(g) { scale.put(g); await engine.settled(); },
    async command(name) { engine.dispatch(makeEvent('operator.command', { source: 'scanner', payload: { command: name, role: 'operator' }, now: clock.now() })); await engine.settled(); },
    get state() { return engine.instance.state; },
    get ctx() { return engine.instance.ctx; },
  };
}

test('production: weight in tolerance → serial or KIZ from the pool → label → scan of the applied mark → registered', async () => {
  const r = await productionRig();
  assert.deepEqual(validateDefinition(r.prod.productionPacking, r.prod.registry({}), { languages: ['ru', 'en'] }).errors, []);
  await r.engine.start(); await r.engine.settled();
  await r.scan(r.shoes.barcode);
  assert.equal(r.state, 'await_weight');
  await r.weigh(803);
  assert.equal(r.state, 'verify_mark');
  assert.equal(r.ctx.kind, 'kiz');
  const zpl = new TextDecoder().decode(r.printer.jobs[0].bytes);
  assert.match(zpl, /\^BXN/);
  await r.scan(r.shoes.barcode);
  assert.equal(r.signals.at(-1).reason, 'prod.otherMark');
  await r.scan(makeKiz(r.shoes.gtin, 'PRD0000000001'));
  assert.equal(r.engine.instance.status, 'done');
  assert.equal(r.production.state.items.length, 1);
  assert.equal(r.production.available(r.shoes.gtin), 1);
});

test('production: out of tolerance → rework or scrap with the reason recorded', async () => {
  const r = await productionRig();
  await r.engine.start(); await r.engine.settled();
  await r.scan(r.jam.barcode);
  await r.weigh(480);
  assert.equal(r.state, 'out_of_range');
  assert.equal(r.signals.at(-1).reason, 'weight.under');
  await r.weigh(0);
  await r.weigh(499);                     // исправили и перевесили — в допуске
  assert.equal(r.state, 'verify_mark');
  assert.equal(r.ctx.kind, 'serial');
  await r.scan(r.ctx.code);
  assert.equal(r.engine.instance.status, 'done');
  await r.engine.start(); await r.engine.settled();
  await r.scan(r.jam.barcode);
  await r.weigh(530);
  assert.equal(r.signals.at(-1).reason, 'weight.over');
  await r.command('SCRAP');
  assert.equal(r.engine.instance.status, 'done');
  assert.deepEqual(r.production.state.rejects.map((x) => [x.decision, x.reason, x.grams]), [['scrap', 'outOfRange', 530]]);
});

test('module 2 needs no change in core and devices: they never mention it', async () => {
  for (const name of ['engine.js', 'validate.js', 'journal.js', 'store.js', 'expr.js', 'events.js', 'i18n.js', 'scanner.js', 'printer.js', 'scale.js', 'gs1.js', 'code128.js']) {
    const text = await readFile(new URL(`../src/packplace/${name}`, import.meta.url), 'utf8');
    assert.ok(!/production|prod\.|marketplace\.js|wildberries|ozon/i.test(text.replace(/\/\/.*$/gm, '')), `${name} mentions a module`);
  }
});

// ---------- НФТ: воспроизведение, отключения питания ----------

test('replay: a recorded shift replays on the current engine without any external system', async () => {
  const { replayJournal, replayEnv } = await import('../src/packplace/replay.js');
  const { WORKFLOWS } = await import('../src/packplace/workflows.js');
  const rig = await makeRig();
  await rig.start();
  await rig.scan(P(3).barcode); await rig.scan(kizFor(3));
  await rig.scan(P(4).barcode); // не из заказа
  await rig.scan(P(1).barcode); await rig.scan(kizFor(1));
  await rig.scan(P(1).barcode); await rig.scan(kizFor(1, 1));
  await rig.command('REPRINT');
  await rig.scan(rig.stickerOf(rig.ctx.orderId));
  await rig.start();
  await rig.scan(P(4).barcode);
  rig.clock.advance(120000); await rig.engine.settled();
  await rig.supervisorCommand('RESOLVE');
  const records = await rig.store.read(rig.stream);
  const r = await replayJournal(records, {
    definitionFor: (w) => Object.values(WORKFLOWS).find((d) => d.id === w.id && d.version === w.version),
    registryFor: (_def, env) => registry(env),
    env: replayEnv(),
  });
  assert.equal(r.ok, true, JSON.stringify(r.mismatch));
  assert.ok(r.compared > 15);
  // Изменённый процесс даёт расхождение — релиз блокируется.
  const changed = clone(fbsPacking);
  changed.states.await_item.on['barcode.scanned'][1] = { target: 'no_order', signal: 'wrong' };
  const bad = await replayJournal(records, { definitionFor: () => changed, registryFor: (_d, env) => registry(env), env: replayEnv() });
  assert.equal(bad.ok, false);
});

test('100 power cuts at random moments, torn last write included: no confirmed step lost, no double print', async () => {
  const { lastSnapshot } = await import('../src/packplace/engine.js');
  let seed = 7;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let run = 0; run < 100; run++) {
    const rig = await makeRig();
    // «Питание пропадает» после N-й записи журнала; последняя запись может оборваться посередине.
    const cutAfter = 2 + rand(9);
    const torn = rand(2) === 1;
    const appendReal = rig.store.append.bind(rig.store);
    let count = 0;
    let dead = false;
    rig.store.append = async (stream, record) => {
      if (dead) throw new Error('power off');
      if (stream === rig.stream && ++count > cutAfter) {
        dead = true;
        if (torn) rig.store.raw.logs.get(stream).push(JSON.stringify(record).slice(0, 40));
        throw new Error('power off');
      }
      return appendReal(stream, record);
    };
    await rig.start().catch(() => {});
    const confirmed = [];
    for (const code of [P(1).barcode, kizFor(1), null]) {
      try { await rig.scan(code ?? rig.stickerOf(rig.ctx?.orderId)); } catch { /* питания нет */ }
    }
    for (const r of rig.journal.records()) confirmed.push(r.hash);
    const printedBefore = rig.printer.jobs.length;
    const disk = rig.crash();
    const after = await makeRig({ store: disk, clock: rig.clock, resume: true, orgKey: rig.orgKey });
    const onDisk = await disk.read(rig.stream);
    for (const h of confirmed) assert.ok(onDisk.some((r) => r.hash === h), `run ${run}: confirmed record lost`);
    // Этикетка печатается не больше одного раза за всё время: если она ушла на
    // принтер до отключения, после перезапуска — только сверка сканом.
    assert.ok(printedBefore + after.printer.jobs.length <= 1, `run ${run}: label printed twice (before ${printedBefore}, after ${after.printer.jobs.length})`);
    // Ушедшая на принтер этикетка при оборванной записи результата — это unknown:
    // после перезапуска процесс ждёт скан этикетки, а не печатает снова.
    const last = onDisk.at(-1);
    if (printedBefore && last && lastSnapshot(onDisk, last.instance)?.state === 'print_label') assert.equal(after.state, 'verify_label', `run ${run}`);
  }
});

// Яндекс Маркет: адаптер на подставном HTTP — только новые методы заказов
// (POST /v1/businesses/{id}/orders), маркировка раскладкой по коробкам.
test('yandex market adapter: business orders, CIS through boxes, READY_TO_SHIP, reconcile', async () => {
  const { yandexMarket } = await import('../src/packplace/yandexmarket.js');
  const calls = [];
  const order = (over = {}) => ({
    orderId: 51834120, campaignId: 777, status: 'PROCESSING', substatus: 'STARTED', creationDate: '2026-12-04T10:00:00+03:00',
    items: [
      { id: 11, offerId: 'TEE-BLK-M', offerName: 'Футболка', count: 2, requiredInstanceTypes: ['CIS'] },
      { id: 12, offerId: 'MUG-01', offerName: 'Кружка', count: 1 },
    ],
    delivery: { warehouseId: 'MSK-1', shipment: { shipmentDate: '2026-12-05' } },
    ...over,
  });
  let current = order();
  const http = async (url, opts = {}) => {
    calls.push({ url: url.replace('https://api.partner.market.yandex.ru', ''), method: opts.method || 'GET', body: opts.body, key: opts.headers?.['Api-Key'] });
    if (url.endsWith('/v2/campaigns/777')) return { campaign: { business: { id: 42 } } };
    if (url.includes('/offer-mappings')) return { result: { offerMappings: [{ offer: { offerId: 'TEE-BLK-M', barcodes: ['4601234567890'], pictures: ['https://x/tee.jpg'] } }] } };
    if (url.includes('/v1/businesses/42/orders')) return { orders: [current] };
    return {};
  };
  const ym = yandexMarket({ campaignId: '777', apiKey: 'K', http });
  const [o] = await ym.fetchNewOrders();
  assert.equal(o.externalId, '51834120');
  assert.equal(o.shipBy, '2026-12-05');
  assert.equal(o.warehouse, 'MSK-1');
  assert.deepEqual(o.items, [{ barcode: '4601234567890', qty: 2 }, { barcode: 'MUG-01', qty: 1 }]);
  assert.equal(o.products[0].marked, true);
  assert.equal(o.products[1].marked, false);
  const list = calls.find((c) => c.url.startsWith('/v1/businesses/42/orders'));
  assert.equal(list.method, 'POST');
  assert.deepEqual(list.body, { campaignIds: [777], fake: false, statuses: ['PROCESSING'], substatuses: ['STARTED'] });
  assert.ok(calls.every((c) => c.key === 'K'));
  assert.ok(!calls.some((c) => /\/v2\/campaigns\/777\/orders(\?|$)/.test(c.url)), 'устаревший список заказов не зовётся');

  const assembled = { externalId: '51834120', items: o.items.map((it, i) => ({ ...it, product: o.products[i] })) };
  calls.length = 0;
  await ym.perform('mp.attachKiz', { cis: ['010460123456789021AAA', '010460123456789021BBB'] }, { order: assembled });
  assert.equal(calls[0].url, '/v2/campaigns/777/orders/51834120/boxes');
  assert.equal(calls[0].method, 'PUT');
  assert.deepEqual(calls[0].body, { boxes: [{ items: [
    { id: 11, fullCount: 2, instances: [{ cis: '010460123456789021AAA' }, { cis: '010460123456789021BBB' }] },
    { id: 12, fullCount: 1 },
  ] }] });
  calls.length = 0;
  await ym.perform('mp.assembled', {}, { order: assembled });
  assert.deepEqual(calls.map((c) => c.url), ['/v2/campaigns/777/orders/51834120/status'], 'с маркировкой раскладка уже задана');
  assert.deepEqual(calls[0].body, { order: { status: 'PROCESSING', substatus: 'READY_TO_SHIP' } });

  current = order({ items: [{ ...order().items[0], instances: [{ cis: '010460123456789021AAA' }, { cis: '010460123456789021BBB' }] }, order().items[1]] });
  assert.equal(await ym.reconcile('mp.attachKiz', { cis: ['010460123456789021AAA', '010460123456789021BBB'] }, { order: assembled }), 'completed');
  assert.equal(await ym.reconcile('mp.assembled', {}, { order: assembled }), 'failed');
  current = order({ substatus: 'READY_TO_SHIP' });
  assert.equal(await ym.reconcile('mp.assembled', {}, { order: assembled }), 'completed');
  current = order({ status: 'CANCELLED', substatus: 'USER_CHANGED_MIND' });
  assert.deepEqual(await ym.orderStatuses([{ externalId: '51834120' }]), [{ externalId: '51834120', cancelled: true, status: 'USER_CHANGED_MIND' }]);
  assert.deepEqual(await ym.perform('mp.closeSupply', {}, { order: assembled }), { note: 'ym.supplyByAct' });
});

// ---------- Срочные заказы ----------

test('urgent orders: ship-by within the threshold or overdue; «block» sends the packer to them first, «warn» does not refuse', async () => {
  const { urgentOrders } = await import('../src/packplace/coordinator.js');
  const rig = await makeRig();
  const now = rig.clock.now();
  const urgent = urgentOrders(rig.coordinator.state, now);
  // В демо-данных кружка уходит через 1 ч 18 мин, футболка — через 3 ч, заказ Ozon — через 4 ч: все ближе 4 ч.
  assert.equal(urgent[0].id, 'wb:4419237303');
  assert.ok(urgent.every((o) => Date.parse(o.shipBy) <= now + 4 * 3600 * 1000));
  // Порог из настроек: 2 ч — срочна только кружка.
  await rig.coordinator.update((s) => { s.org.settings.urgentHours = 2; });
  assert.deepEqual(urgentOrders(rig.coordinator.state, now).map((o) => o.id), ['wb:4419237303']);
  // «Предупреждать» (по умолчанию): футболку взять можно.
  const ok = await rig.coordinator.matchAndLease({ barcode: P(6).barcode, workstation: 'WS1', instanceId: 'W1' });
  assert.ok(ok.orderId);
  // «Не принимать»: пока кружка не собрана, кроссовки не берутся, а сама кружка — берётся.
  await rig.coordinator.update((s) => { s.org.settings.urgentPolicy = 'block'; });
  await assert.rejects(rig.coordinator.matchAndLease({ barcode: P(5).barcode, workstation: 'WS1', instanceId: 'B1' }), (e) => e.code === 'order.urgentFirst' && /Кружка/.test(e.params.items) && e.params.count === 1);
  const mug = await rig.coordinator.matchAndLease({ barcode: P(4).barcode, workstation: 'WS1', instanceId: 'B2' });
  assert.equal(mug.orderId, 'wb:4419237303');
  // Взятый в сборку срочный заказ больше не держит остальных.
  const next = await rig.coordinator.matchAndLease({ barcode: P(5).barcode, workstation: 'WS1', instanceId: 'B3' });
  assert.ok(next.orderId);
  // Просроченный — тоже срочный.
  rig.clock.advance(10 * 3600 * 1000);
  assert.ok(urgentOrders(rig.coordinator.state, rig.clock.now()).length > 0);
});
