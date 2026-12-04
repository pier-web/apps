// Модуль 1 «Маркетплейсы (FBS)»: действия, условия и эффекты, на которые
// ссылается определение процесса (workflows.js). Ядро (engine.js,
// validate.js, journal.js, store.js) отсюда ничего не импортирует — модуль
// подключается к нему через реестр (ТЗ 2.3, 7).
//
// env — окружение рабочего места, его собирает app.js (или тест):
//   { coordinator, workstation: { id, accepts, warehouse }, marking, devices, labels, printerConfig }

import { ActionError } from './engine.js';
import { EVENT_TYPES } from './events.js';
import { COMMANDS } from './tokens.js';
import { compileLabel } from './printer.js';

const QUARANTINE = new Set(['kiz.notInCirculation', 'kiz.foreignOwner', 'kiz.wrongStatus']);
const LEASE_LOST = new Set(['lease.expired', 'order.cancelled', 'workstation.revoked']);

/** Ошибка координатора → ошибка действия с тем же кодом (коды, а не текст). */
async function call(fn) {
  try {
    return await fn();
  } catch (error) {
    throw new ActionError(error?.code || 'action.error', error?.params || {});
  }
}

const op = (instance) => `${instance.id}:${instance.entry}`;


export const guards = {
  /** Скан — товар, а не КИЗ, стикер или служебный код. */
  'scan.isProduct': ({ event }) => {
    const kind = event.payload?.kind;
    if (kind === 'product') return true;
    return { ok: false, reason: kind === 'kiz' ? 'scan.kizNotNow' : kind === 'label' ? 'scan.labelNotNow' : 'scan.notProduct' };
  },
  'order.needsKiz': ({ result }) => !!result?.needsKiz,
  'order.isComplete': ({ result }) => !!result?.complete,
  /** Товар есть в заказе и ещё не набран (ТЗ 6.4: «товара нет в заказе»). */
  'order.hasItem': ({ event, args, env }) => {
    const kind = event.payload?.kind;
    if (kind === 'kiz') return { ok: false, reason: 'scan.kizNotNow' };
    if (kind === 'label') return { ok: false, reason: 'scan.labelNotNow' };
    const order = env.coordinator.order(args.order);
    const item = order?.items.find((it) => it.barcode === event.payload.code);
    if (!item) return { ok: false, reason: 'item.notInOrder' };
    if (item.done >= item.qty) return { ok: false, reason: 'item.alreadyComplete' };
    return true;
  },
  /**
   * КИЗ разобран, криптохвост на месте, получен с прямого подключения.
   * Проверки по существу (повтор, GTIN, ГИС МТ) — у координатора.
   */
  'kiz.wellFormed': ({ event }) => {
    const p = event.payload || {};
    if (p.kind === 'kiz' && p.kizId) return true;
    if (p.kizError) return { ok: false, reason: p.kizError };
    if (p.kind === 'label') return { ok: false, reason: 'scan.labelNotNow' };
    return { ok: false, reason: 'scan.notKiz' };
  },
  'scan.isLabel': ({ event }) => (event.payload?.kind === 'label' ? true : { ok: false, reason: 'scan.notLabel' }),
  'return.needsKiz': ({ result }) => !!result?.needsKiz,
  'failure.quarantine': ({ result }) => QUARANTINE.has(result?.code),
  'failure.leaseLost': ({ result }) => LEASE_LOST.has(result?.code),
  'failure.unavailable': ({ result }) => result?.code === 'kiz.checkUnavailable' || result?.code === 'timeout',
  /** Стикер этого заказа; стикер другого заказа завершения не даёт (ТЗ 6.4). */
  'label.matches': ({ event, args }) => {
    if (args.code && event.payload?.code === args.code) return true;
    return { ok: false, reason: event.payload?.kind === 'label' ? 'label.otherOrder' : 'label.notLabel' };
  },
  'order.labelPrinted': ({ ctx, instance, env }) => {
    if (!ctx.orderId) return false;
    const printed = Object.values(instance.effects).some((e) => e.type === 'printer.print' && e.input?.orderId === ctx.orderId && e.status !== 'failed');
    return printed || !!env.coordinator.order(ctx.orderId)?.stickerPrinted;
  },
  'device.isPrinter': ({ event }) => event.source === 'label-printer',
};

export const actions = {
  'order.matchAndLease': ({ barcode }, { instance, env }) => call(() => env.coordinator.matchAndLease({
    barcode, workstation: env.workstation.id, instanceId: instance.id, accepts: env.workstation.accepts || 'any', warehouse: env.workstation.warehouse || null,
  })),
  'order.leaseNext': (_input, { instance, env }) => call(() => env.coordinator.leaseNext({
    workstation: env.workstation.id, instanceId: instance.id, accepts: env.workstation.accepts || 'any', warehouse: env.workstation.warehouse || null,
  })),
  // Возвраты (ТЗ 6.7).
  'returns.open': ({ code }, { instance, env }) => call(() => env.coordinator.openReturn({ code, workstation: env.workstation.id, instanceId: instance.id })),
  'returns.item': ({ returnId, barcode }, { instance, env }) => call(() => env.coordinator.returnItem({ returnId, barcode, op: op(instance) })),
  'returns.kiz': async ({ returnId, kizId }, { instance, env }) => {
    const code = await env.marking.get(kizId);
    if (!code) throw new ActionError('kiz.unknown');
    return call(() => env.coordinator.returnKiz({ returnId, kizId, cis: code.cis, gtin: code.gtin, raw: code.raw, op: op(instance) }));
  },
  'returns.good': ({ returnId }, { instance, env }) => call(() => env.coordinator.returnCondition({ returnId, condition: 'good', op: op(instance) })),
  'returns.defect': ({ returnId }, { instance, env }) => call(() => env.coordinator.returnCondition({ returnId, condition: 'defect', op: op(instance) })),
  'returns.wrong': ({ returnId }, { instance, env }) => call(() => env.coordinator.returnCondition({ returnId, condition: 'wrongItem', op: op(instance) })),
  'returns.close': ({ returnId }, { env }) => call(() => env.coordinator.closeReturn({ returnId })),
  'order.addItem': ({ orderId, leaseId, barcode }, { instance, env }) => call(() => env.coordinator.addItem({ orderId, leaseId, barcode, op: op(instance) })),
  'kiz.attach': async ({ orderId, leaseId, kizId }, { instance, env }) => {
    const code = await env.marking.get(kizId);
    if (!code) throw new ActionError('kiz.unknown');
    return call(() => env.coordinator.attachKiz({ orderId, leaseId, kizId, cis: code.cis, gtin: code.gtin, raw: code.raw, op: op(instance) }));
  },
  'order.complete': ({ orderId, leaseId }, { env }) => call(() => env.coordinator.complete({ orderId, leaseId })),
  'order.release': ({ orderId, leaseId }, { env }) => call(() => env.coordinator.release({ orderId, leaseId, reason: 'aborted' })),
};

/**
 * Печать стикера заказа. Стикер уже лежит у рабочего места — его скачали
 * вместе с арендой (ТЗ 2.1), поэтому печать укладывается в 300 мс.
 * markStickerPrinted — ДО отправки: если ответ потеряется, координатор всё
 * равно считает, что стикер мог выйти, и истёкшую аренду отдаст старшему.
 */
export const effects = {
  'printer.print': {
    async execute({ orderId, labelVersion }, { device, env, attempt }) {
      const printer = env.devices.get(device);
      if (!printer) throw Object.assign(new Error('printer.notConfigured'), { code: 'printer.notConfigured', definite: true });
      const sticker = await env.coordinator.sticker(orderId);
      if (!sticker) throw Object.assign(new Error('label.missing'), { code: 'label.missing', definite: true });
      const config = env.printerConfig?.(device) || printer.config;
      const job = await env.labels.prepare(sticker, config);
      await env.coordinator.markStickerPrinted({ orderId });
      const r = await printer.execute({ kind: 'print', bytes: job.bytes, preview: job.preview && { ...job.preview, orderId }, jobName: `${orderId} v${labelVersion} #${attempt}` });
      return { status: r?.status || 'completed', result: { job: r?.result?.job ?? null } };
    },
    // Сверки нет: подтверждение печати — скан этикетки оператором (ТЗ 3.4).
  },
};

/** Этикетка из стикера площадки: ZPL как есть, картинка — растром под DPI. */
export function labelPreparer(rasterize) {
  return {
    async prepare(sticker, config) {
      if (sticker.format === 'zpl' && config.protocol === 'zpl') {
        return { bytes: new TextEncoder().encode(sticker.data), preview: sticker.preview || null };
      }
      if (sticker.format === 'tspl' && config.protocol === 'tspl') {
        return { bytes: new TextEncoder().encode(sticker.data), preview: sticker.preview || null };
      }
      const label = await rasterize(sticker, config);
      return { bytes: compileLabel(label, config), preview: label.preview || null };
    },
  };
}

export function registry(env) {
  return {
    actions,
    guards,
    effects,
    env,
    devices: ['scanner', 'label-printer'],
    events: [...EVENT_TYPES, 'order.cancelled'],
    commands: COMMANDS,
  };
}
