// Стенд для тестов Packplace: координатор с демо-площадками, эмуляторы
// сканера и принтера, движок на подменённых часах. Тот же стенд — для теста
// прерывания: crash() отдаёт копию хранилища, будто процесс убили.

import { createEngine, lastSnapshot } from '../src/packplace/engine.js';
import { openJournal } from '../src/packplace/journal.js';
import { memoryStore } from '../src/packplace/store.js';
import { openCoordinator } from '../src/packplace/coordinator.js';
import { registry, labelPreparer } from '../src/packplace/marketplace.js';
import { fbsPacking } from '../src/packplace/workflows.js';
import { emulatedPrinter } from '../src/packplace/printer.js';
import { intake, openMarking, redactEvent } from '../src/packplace/intake.js';
import { makeEvent } from '../src/packplace/events.js';
import { demoMarketplace, demoKizChecker } from '../src/packplace/demo.js';
import { newOrgKey, commandToken, cardToken } from '../src/packplace/tokens.js';

export function fakeClock(start = Date.parse('2026-12-03T09:00:00Z')) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) { const id = nextId++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout(id) { timers.delete(id); },
    /** Сдвинуть время и выполнить созревшие таймеры по порядку. */
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = Math.max(now, due[1].at);
        due[1].fn();
      }
      now = target;
    },
    pending: () => timers.size,
  };
}

export const ORG = { id: 'ACME01', name: 'Acme' };

/**
 * Стенд. shared — общие координатор/площадки/часы (два места на одном
 * координаторе) или восстановление после аварии (store из crash()).
 */
export async function makeRig({ store = memoryStore(), clock: givenClock = null, workstation = 'WS1', shared = null, printerMode = 'ok', resume = false, orgKey = null, accepts = 'any', client = null, definition = fbsPacking } = {}) {
  const clock = givenClock || shared?.clock || fakeClock();
  const key = orgKey || shared?.orgKey || newOrgKey();
  const wb = shared?.wb || demoMarketplace('wb', { now: clock.now() });
  const ozon = shared?.ozon || demoMarketplace('ozon', { now: clock.now() });
  const checker = shared?.checker || demoKizChecker();
  const coordinator = shared?.coordinator || await openCoordinator({ store, clock, integrations: { wb, ozon }, kizChecker: checker });
  if (!shared?.coordinator) {
    await coordinator.update((s) => { s.org = { ...s.org, ...ORG }; });
    if (!resume) await coordinator.sync();
  }
  if (!coordinator.state.workstations[workstation]) await coordinator.registerWorkstation({ code: null, name: workstation, id: workstation });
  const marking = await openMarking(store);
  const printer = emulatedPrinter({ protocol: 'tspl', dpi: 203, widthMm: 58, heightMm: 40 });
  printer.setMode(printerMode);
  const devices = new Map([['label-printer', printer]]);
  const labels = labelPreparer(async (sticker) => ({ elements: [{ type: 'barcode', x: 10, y: 10, height: 80, module: 2, text: sticker.code }] }));
  // client — координатор глазами места (облачный клиент remote.js); без него — сам координатор.
  const env = { coordinator: client || coordinator, workstation: { id: workstation, accepts }, marking, devices, labels };
  const stream = `journal/${workstation}-S1`;
  const journal = await openJournal(store, stream);
  const signals = [];
  const commands = [];
  const errors = [];
  const engine = createEngine({
    definition,
    registry: registry(env),
    journal,
    clock,
    redact: redactEvent,
    meta: { workstation, operator: 'U1', shift: 'S1' },
    hooks: {
      onSignal: (s) => signals.push(s),
      onCommand: (c) => commands.push(c),
      onError: (e) => errors.push(e),
    },
  });

  const rig = {
    store, clock, coordinator, marking, printer, engine, journal, signals, commands, errors, env, wb, ozon, checker, orgKey: key, stream,
    get state() { return engine.instance?.state; },
    get ctx() { return engine.instance?.ctx; },
    lastSignal() { return signals[signals.length - 1]; },
    /** Скан строки (или байтов) через приём, как от сканера HID POS. */
    async scan(code, { transport = 'hid-pos', id } = {}) {
      const bytes = new Uint8Array([...code].map((c) => c.charCodeAt(0) & 0xff));
      const taken = await intake({ code, bytes, transport }, { org: ORG, orgKey: key, marking, isStickerCode: (c) => env.coordinator.isStickerCode(c) });
      if (taken.type === 'scan.rejected') { signals.push({ signal: 'wrong', reason: taken.payload.reason }); return taken; }
      const event = makeEvent(taken.type, { source: 'scanner', workstation, payload: taken.payload, now: clock.now(), ...(id ? { id } : {}) });
      engine.dispatch(event);
      await engine.settled();
      return event;
    },
    async command(name, role = 'operator') {
      const token = await commandToken(ORG, key, name);
      return rig.scanToken(token, role);
    },
    async scanToken(token, role = 'operator') {
      const taken = await intake({ code: token, transport: 'hid-pos' }, { org: ORG, orgKey: key, marking, isStickerCode: () => false });
      if (taken.type === 'scan.rejected') { signals.push({ signal: 'wrong', reason: taken.payload.reason }); return taken; }
      engine.dispatch(makeEvent(taken.type, { source: 'scanner', workstation, payload: { ...taken.payload, role }, now: clock.now() }));
      await engine.settled();
      return taken;
    },
    async supervisorCommand(name) {
      engine.dispatch(makeEvent('operator.command', { source: 'scanner', workstation, payload: { command: name, role: 'supervisor' }, now: clock.now() }));
      await engine.settled();
    },
    async send(type, payload, source = 'coordinator') {
      engine.dispatch(makeEvent(type, { source, workstation, payload, now: clock.now() }));
      await engine.settled();
    },
    /** Убить процесс: движок встал, наружу — копия того, что легло на «диск». */
    crash() {
      engine.stop();
      return store.snapshot();
    },
    async start() { await engine.start(); await engine.settled(); },
    stickerOf(orderId) { return coordinator.state.orders[orderId]?.sticker?.code; },
    cardToken: (user) => cardToken(ORG, key, user),
  };

  if (resume) {
    const records = await store.read(stream);
    const last = records[records.length - 1];
    const snap = last ? lastSnapshot(records, last.instance) : null;
    if (snap) { await engine.resume(snap); await engine.settled(); }
  }
  return rig;
}
