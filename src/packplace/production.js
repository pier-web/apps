// Модуль 2 «Производственная упаковка и маркировка» (ТЗ 7). Проверка того,
// что ядро не зависит от маркетплейсов: модуль — этот файл (данные, действия,
// условия, эффект печати и определение процесса), без единой правки в ядре
// (engine, validate, journal, store, expr, events) и устройствах (scanner,
// printer, scale, gs1). Тест в test/packplace.test.mjs проверяет импорты.
//
// Процесс: идентификация изделия → показания весов → проверка диапазона →
// назначение серийного номера или КИЗ → печать этикетки → скан нанесённой
// маркировки → регистрация готового изделия. Вне допуска — переработка или
// брак с фиксацией причины.
//
// Коды маркировки для производства заказываются в СУЗ Честного знака; здесь —
// пул уже полученных кодов (импорт файла выгрузки СУЗ, по строке на код).

import { ActionError } from './engine.js';
import { EVENT_TYPES } from './events.js';
import { COMMANDS, registerCommands } from './tokens.js';
import { parseMarkingCode } from './gs1.js';
import { compileLabel } from './printer.js';

// Служебные команды модуля: регистрируются модулем, ядро о них не знает.
registerCommands({ REWORK: { code: 'RWK' }, SCRAP: { code: 'SCR' } });

function emptyState() {
  return { products: {}, pools: {}, serial: 0, items: [], rejects: [], ops: {} };
}

/** Данные производства: изделия с допусками, пул КИЗ, готовые изделия, брак. */
export async function openProduction(store) {
  let state = (await store.get('production')) || emptyState();
  let lock = Promise.resolve();
  const mutate = (fn) => {
    const run = lock.then(async () => {
      const draft = JSON.parse(JSON.stringify(state));
      const r = await fn(draft);
      await store.put('production', draft);
      state = draft;
      return r;
    });
    lock = run.catch(() => {});
    return run;
  };
  const once = (s, op, fn) => {
    if (op && s.ops[op]) return s.ops[op];
    const r = fn();
    if (op) s.ops[op] = r;
    return r;
  };
  return {
    get state() { return state; },
    product: (barcode) => state.products[barcode] || null,
    setProduct: (p) => mutate((s) => { s.products[p.barcode] = { minG: 0, maxG: 0, marked: false, ...s.products[p.barcode], ...p }; }),
    /** Импорт кодов из выгрузки СУЗ: строка — код целиком, с разделителями GS. */
    importCodes: (lines) => mutate((s) => {
      let added = 0;
      for (const line of lines) {
        const raw = line.replace(/\r$/, '');
        const parsed = parseMarkingCode(raw);
        if (!parsed.ok) continue;
        const pool = (s.pools[parsed.gtin] ||= []);
        if (pool.some((c) => c.cis === parsed.cis)) continue;
        pool.push({ raw, cis: parsed.cis, used: false });
        added += 1;
      }
      return { added };
    }),
    available: (gtin) => (state.pools[gtin] || []).filter((c) => !c.used).length,
    /** Назначить код: КИЗ из пула для маркируемого изделия, иначе серийный номер. */
    assign: ({ barcode, op }) => mutate((s) => once(s, op, () => {
      const p = s.products[barcode];
      if (!p) throw new ActionError('prod.unknownProduct', { barcode });
      if (p.marked) {
        const code = (s.pools[p.gtin] || []).find((c) => !c.used);
        if (!code) throw new ActionError('prod.noCodes', { gtin: p.gtin });
        code.used = true;
        return { kind: 'kiz', code: code.cis, raw: code.raw };
      }
      s.serial += 1;
      return { kind: 'serial', code: `${p.serialPrefix || 'SN'}${String(s.serial).padStart(8, '0')}`, raw: null };
    })),
    register: ({ barcode, code, grams, by, op }) => mutate((s) => once(s, op, () => {
      s.items.push({ barcode, code, grams, by, at: Date.now() });
      return { ok: true, count: s.items.length };
    })),
    reject: ({ barcode, grams, reason, decision, by, op }) => mutate((s) => once(s, op, () => {
      s.rejects.push({ barcode, grams, reason, decision, by, at: Date.now() });
      return { ok: true };
    })),
  };
}

const call = async (fn) => {
  try { return await fn(); } catch (error) { throw new ActionError(error?.code || 'action.error', error?.params || {}); }
};
const op = (instance) => `${instance.id}:${instance.entry}`;

export const guards = {
  'prod.isProduct': ({ event, env }) => {
    if (event.payload?.kind === 'kiz') return { ok: false, reason: 'scan.kizNotNow' };
    return env.production.product(event.payload?.code) ? true : { ok: false, reason: 'prod.unknownProduct' };
  },
  /** Масса в допуске изделия; причина отказа — недовес или перевес. */
  'weight.inRange': ({ event, ctx }) => {
    const g = event.payload?.grams;
    if (g == null) return { ok: false, reason: 'weight.none' };
    if (g < ctx.minG) return { ok: false, reason: 'weight.under', params: { grams: g, min: ctx.minG, max: ctx.maxG } };
    if (g > ctx.maxG) return { ok: false, reason: 'weight.over', params: { grams: g, min: ctx.minG, max: ctx.maxG } };
    return true;
  },
  'weight.present': ({ event }) => (event.payload?.grams ?? 0) > 5,
  /** Нанесённая маркировка — та, что назначена этому изделию. */
  'mark.matches': ({ event, ctx }) => (event.payload?.code === ctx.code ? true : { ok: false, reason: 'prod.otherMark' }),
};

export const actions = {
  'prod.identify': ({ barcode }, { env }) => {
    const p = env.production.product(barcode);
    if (!p) throw new ActionError('prod.unknownProduct', { barcode });
    return { barcode, minG: p.minG, maxG: p.maxG, marked: !!p.marked };
  },
  'prod.assign': ({ barcode }, { instance, env }) => call(() => env.production.assign({ barcode, op: op(instance) })),
  'prod.register': ({ barcode, code, grams }, { instance, env }) => call(() => env.production.register({ barcode, code, grams, by: env.operator?.(), op: op(instance) })),
  'prod.rework': ({ barcode, grams }, { instance, env }) => call(() => env.production.reject({ barcode, grams, reason: grams == null ? 'manual' : 'outOfRange', decision: 'rework', by: env.operator?.(), op: op(instance) })),
  'prod.scrap': ({ barcode, grams }, { instance, env }) => call(() => env.production.reject({ barcode, grams, reason: grams == null ? 'manual' : 'outOfRange', decision: 'scrap', by: env.operator?.(), op: op(instance) })),
};

/** Этикетка изделия: название и масса — растром (кириллица), код — командой принтера. */
export const effects = {
  'prod.printLabel': {
    async execute({ barcode, code, raw, grams, kind }, { device, env, attempt }) {
      const printer = env.devices.get(device);
      if (!printer) throw Object.assign(new Error('printer.notConfigured'), { code: 'printer.notConfigured', definite: true });
      const p = env.production.product(barcode);
      const label = await env.labels.production({ product: p, code, raw, grams, kind }, env.printerConfig?.(device) || printer.config);
      const r = await printer.execute({ kind: 'print', bytes: compileLabel(label, env.printerConfig?.(device) || printer.config), preview: label.preview, jobName: `${code} #${attempt}` });
      return { status: r?.status || 'completed', result: {} };
    },
  },
};

export const productionPacking = {
  id: 'production-packing',
  version: 1,
  context: { barcode: 'string?', minG: 'number?', maxG: 'number?', grams: 'number?', code: 'string?', raw: 'string?', kind: 'string?' },
  initial: 'identify',
  stages: [
    { id: 'product', title: 'stage.product', states: ['identify', 'load_spec'] },
    { id: 'weight', title: 'stage.weight', states: ['await_weight', 'out_of_range', 'rework', 'scrap'] },
    { id: 'mark', title: 'stage.mark', states: ['assign_code', 'no_codes', 'print_label', 'printer_error'] },
    { id: 'verify', title: 'stage.verify', states: ['verify_mark', 'mark_waiting', 'register'] },
  ],
  states: {
    identify: {
      prompt: 'prod.scanProduct', icon: 'product',
      commands: ['NEXT_WORKFLOW', 'SUSPEND', 'END_SHIFT', 'LOGOUT'],
      on: { 'barcode.scanned': [
        { guard: 'prod.isProduct', target: 'load_spec', assign: { barcode: 'event.payload.code' } },
        { target: 'identify', signal: 'wrong' },
      ] },
    },
    load_spec: {
      prompt: 'prod.checking', icon: 'search',
      invoke: { action: 'prod.identify', input: { barcode: 'ctx.barcode' }, timeoutMs: 3000,
        onSuccess: { target: 'await_weight', assign: { minG: 'result.minG', maxG: 'result.maxG' } },
        onFailure: { target: 'identify', signal: 'wrong' } },
    },
    await_weight: {
      prompt: 'prod.weigh', icon: 'scale', commands: ['SCRAP', 'REWORK'],
      on: {
        'scale.stable': [
          { guard: 'weight.inRange', target: 'assign_code', assign: { grams: 'event.payload.grams' } },
          { guard: 'weight.present', target: 'out_of_range', assign: { grams: 'event.payload.grams' }, signal: 'wrong' },
          { target: 'await_weight' },
        ],
        'operator.command:SCRAP': 'scrap',
        'operator.command:REWORK': 'rework',
        'barcode.scanned': { target: 'await_weight', signal: 'wrong' },
      },
    },
    out_of_range: {
      type: 'error', prompt: 'prod.outOfRange', icon: 'scale', commands: ['REWORK', 'SCRAP'],
      on: {
        'scale.stable': [
          { guard: 'weight.inRange', target: 'assign_code', assign: { grams: 'event.payload.grams' } },
          { target: 'out_of_range' },
        ],
        'operator.command:REWORK': 'rework',
        'operator.command:SCRAP': 'scrap',
        'barcode.scanned': { target: 'out_of_range', signal: 'wrong' },
      },
    },
    rework: { prompt: 'prod.checking', icon: 'search', invoke: { action: 'prod.rework', input: { barcode: 'ctx.barcode', grams: 'ctx.grams' }, onSuccess: 'rejected', onFailure: 'rejected' } },
    scrap: { prompt: 'prod.checking', icon: 'search', invoke: { action: 'prod.scrap', input: { barcode: 'ctx.barcode', grams: 'ctx.grams' }, onSuccess: 'rejected', onFailure: 'rejected' } },
    rejected: { type: 'final', signal: 'supervisor', prompt: 'prod.rejected' },
    assign_code: {
      prompt: 'prod.assigning', icon: 'kiz',
      invoke: { action: 'prod.assign', input: { barcode: 'ctx.barcode' }, timeoutMs: 3000,
        onSuccess: { target: 'print_label', assign: { code: 'result.code', raw: 'result.raw', kind: 'result.kind' } },
        onFailure: 'no_codes' },
    },
    no_codes: {
      type: 'error', requires: 'supervisor', prompt: 'prod.noCodes', icon: 'supervisor', commands: ['RESOLVE', 'SCRAP'],
      on: { 'operator.command:RESOLVE': 'assign_code', 'operator.command:SCRAP': 'scrap' },
    },
    print_label: {
      prompt: 'pack.printing', icon: 'printer',
      effect: {
        type: 'prod.printLabel', device: 'label-printer',
        input: { barcode: 'ctx.barcode', code: 'ctx.code', raw: 'ctx.raw', grams: 'ctx.grams', kind: 'ctx.kind' },
        idempotencyKey: 'plabel:{ctx.code}',
        onCompleted: 'verify_mark', onUnknown: 'verify_mark', onFailed: 'printer_error',
      },
    },
    verify_mark: {
      // Через 2 минуты — напоминание самому упаковщику, а не блокировка до старшего.
      prompt: 'prod.verify', icon: 'label', commands: ['REPRINT'], after: { 120000: 'mark_waiting' },
      on: {
        'barcode.scanned': [
          { guard: 'mark.matches', target: 'register' },
          { target: 'verify_mark', signal: 'wrong' },
        ],
        'operator.command:REPRINT': { target: 'print_label', reattempt: true },
      },
    },
    mark_waiting: {
      type: 'error', prompt: 'prod.markWaiting', icon: 'label', commands: ['REPRINT', 'SCRAP'],
      on: {
        'barcode.scanned': [
          { guard: 'mark.matches', target: 'register' },
          { target: 'mark_waiting', signal: 'wrong' },
        ],
        'operator.command:REPRINT': { target: 'print_label', reattempt: true },
        'operator.command:SCRAP': 'scrap',
      },
    },
    printer_error: {
      type: 'error', prompt: 'pack.printerError', icon: 'printer', commands: ['REPRINT', 'SCRAP'],
      on: {
        'device.connected': [{ guard: 'device.isPrinter', target: 'print_label' }, { target: 'printer_error' }],
        'operator.command:REPRINT': 'print_label',
        'operator.command:SCRAP': 'scrap',
      },
    },
    register: {
      prompt: 'pack.finishing', icon: 'search',
      invoke: { action: 'prod.register', input: { barcode: 'ctx.barcode', code: 'ctx.code', grams: 'ctx.grams' }, onSuccess: 'done', onFailure: 'done' },
    },
    done: { type: 'final', signal: 'done', prompt: 'prod.done' },
  },
  messages: {
    en: {
      'prod.scanProduct': 'Scan the product', 'prod.checking': 'Checking…', 'prod.weigh': 'Put the product on the scale',
      'prod.outOfRange': 'Out of tolerance. Adjust and weigh again, or scan REWORK or SCRAP', 'prod.rejected': 'Recorded. Take the product away',
      'prod.assigning': 'Assigning the code…', 'prod.noCodes': 'No marking codes left for this product. Call the supervisor',
      'prod.verify': 'Apply the label and scan the marking', 'prod.done': 'Product registered',
      'stage.product': 'Product', 'stage.weight': 'Weight', 'stage.mark': 'Marking', 'stage.verify': 'Mark check',
      'pack.printing': 'Printing the label…', 'prod.markWaiting': 'The applied mark is still not scanned. Scan it, or reprint it if it did not print', 'pack.printerError': 'Printer is not responding. Check it and scan REPRINT', 'pack.finishing': 'Finishing…',
    },
    ru: {
      'prod.scanProduct': 'Отсканируйте изделие', 'prod.checking': 'Проверяю…', 'prod.weigh': 'Положите изделие на весы',
      'prod.outOfRange': 'Вне допуска. Исправьте и взвесьте снова или отсканируйте «Переработка» или «Брак»', 'prod.rejected': 'Записано. Уберите изделие',
      'prod.assigning': 'Назначаю код…', 'prod.noCodes': 'Коды маркировки для этого изделия закончились. Позовите старшего',
      'prod.verify': 'Нанесите этикетку и отсканируйте маркировку', 'prod.done': 'Изделие зарегистрировано',
      'stage.product': 'Изделие', 'stage.weight': 'Вес', 'stage.mark': 'Маркировка', 'stage.verify': 'Проверка маркировки',
      'pack.printing': 'Печатаю этикетку…', 'prod.markWaiting': 'Нанесённая маркировка ещё не отсканирована. Отсканируйте её или повторите печать, если она не напечаталась', 'pack.printerError': 'Принтер не отвечает. Проверьте его и отсканируйте «Повтор печати»', 'pack.finishing': 'Завершаю…',
    },
  },
};

export function registry(env) {
  return {
    actions, guards: { ...guards, 'device.isPrinter': ({ event }) => event.source === 'label-printer' }, effects, env,
    devices: ['scanner', 'label-printer', 'scale'],
    events: [...EVENT_TYPES],
    commands: COMMANDS,
  };
}

