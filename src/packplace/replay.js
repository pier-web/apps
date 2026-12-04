// Воспроизведение журнала смены на текущей версии движка (ТЗ 3.6): «журнал
// реальной смены воспроизводится на новой версии движка до выкатки;
// расхождение переходов блокирует релиз».
//
// Внешние системы при этом не вызываются: движок идёт в режиме replay, а
// результаты действий, эффектов и таймеров берутся из того же журнала — это
// внутренние события, записанные вместе с переходами. Сравниваются переходы:
// вид записи, откуда, куда и причина отказа.

import { createEngine } from './engine.js';
import { openJournal } from './journal.js';
import { memoryStore } from './store.js';

export const signature = (r) => `${r.kind}:${r.from ?? '∅'}>${r.to ?? '∅'}${r.reason ? `!${r.reason}` : ''}`;

/**
 * @param {object[]} records  записи журнала смены
 * @param {object} o
 * @param {(workflow) => object} o.definitionFor  определение по { id, version }
 * @param {(env) => object} o.registryFor         реестр модуля для определения
 * @param {object} o.env                          окружение условий (см. replayEnv)
 * @returns {{ ok, compared, mismatch?: { index, expected, got } }}
 */
export async function replayJournal(records, { definitionFor, registryFor, env }) {
  const original = records.filter((r) => r.kind !== 'session' && r.instance);
  let now = 0;
  const clock = { now: () => now, setTimeout: () => 0, clearTimeout: () => {} };
  const journal = await openJournal(memoryStore(), 'replay');
  const engines = new Map();
  for (const r of original) {
    now = Date.parse(r.at);
    if (r.kind === 'start') {
      const def = definitionFor(r.workflow);
      if (!def) return { ok: false, compared: 0, error: 'replay.unknownWorkflow', workflow: r.workflow };
      const engine = createEngine({ definition: def, registry: registryFor(def, env), journal, clock, replay: true });
      engines.set(r.instance, engine);
      await engine.start();
      continue;
    }
    if (r.kind === 'recover') continue; // перевод executing → unknown делает resume, ниже
    const engine = engines.get(r.instance);
    if (!engine || !r.event) continue;
    env.observe?.(r.event);
    engine.dispatch(r.event);
    await engine.settled();
  }
  const got = journal.records().map(signature);
  const expected = original.filter((r) => r.kind !== 'recover').map(signature);
  for (let i = 0; i < Math.max(got.length, expected.length); i++) {
    if (got[i] !== expected[i]) return { ok: false, compared: i, mismatch: { index: i, expected: expected[i] ?? null, got: got[i] ?? null } };
  }
  return { ok: true, compared: expected.length };
}

/**
 * Окружение условий для воспроизведения без координатора: виды заказов
 * восстанавливаются из записанных результатов действий (LeaseResult.order).
 */
export function replayEnv() {
  const orders = new Map();
  return {
    observe(event) {
      const order = event?.payload?.result?.order;
      if (order?.id) orders.set(order.id, order);
    },
    coordinator: { order: (id) => orders.get(id) || null, isStickerCode: () => false },
    production: { product: () => null },
  };
}
