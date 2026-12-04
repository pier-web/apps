// Workflow Engine (ТЗ 3): расширенный конечный автомат, исполняющий
// определение процесса как данные.
//
// Инварианты, ради которых он так устроен:
// - события экземпляра обрабатываются строго по очереди: следующее берётся
//   только после фиксации перехода; результаты действий, эффектов и таймеров
//   возвращаются в ту же очередь как события;
// - переход, контекст и событие фиксируются одной записью журнала (store.js);
//   пока запись не легла на диск, экземпляр в памяти не меняется;
// - эффект помечается executing в той же записи, что и вход в состояние, — до
//   вызова устройства. После перезапуска executing становится unknown, и
//   повтор без сверки запрещён (ТЗ 3.4): дубль этикетки хуже лишнего скана;
// - повторно полученное событие (тот же id) не выполняет ничего; повтор того
//   же кода сканера в том же состоянии в окне 300 мс — двойное считывание;
// - служебная команда исполняется только там, где перечислена в commands.

import { resolvePath, resolveInput, interpolate } from './expr.js';
import { stateType, branchesOf } from './validate.js';
import { makeEvent, ulid } from './events.js';

export class ActionError extends Error {
  constructor(code, params = {}) {
    super(code);
    this.code = code;
    this.params = params;
  }
}

const SIGNAL_RANK = { none: 0, accepted: 1, wrong: 2, error: 3, supervisor: 4, done: 5 };
const SEEN_LIMIT = 256;
const MAX_CHAIN = 32; // защита от бесконечной цепочки мгновенных переходов

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

export const realClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
};

/** Последний снимок экземпляра в записях журнала (или null). */
export function lastSnapshot(records, instanceId) {
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i].instance === instanceId && records[i].snapshot) return clone(records[i].snapshot);
  }
  return null;
}

/**
 * @param {object} o
 * @param {object} o.definition  проверенное validateDefinition определение
 * @param {object} o.registry    { actions, guards, effects, commands: {NAME: {supervisor?}} , env }
 * @param {object} o.journal     openJournal(store, stream)
 * @param {object} [o.clock]     { now, setTimeout, clearTimeout }
 * @param {object} [o.hooks]     { onCommit(record, instance), onSignal(info), onCommand(cmd, event, instance), onError(err) }
 * @param {object} [o.meta]      { workstation, operator, shift } — в каждую запись журнала
 * @param {number} [o.scanWindowMs]
 * @param {function} [o.redact]  событие → его форма для журнала (без криптохвоста и сырых байтов)
 */
export function createEngine(o) {
  const def = o.definition;
  const registry = o.registry;
  const clock = o.clock || realClock;
  const hooks = o.hooks || {};
  const meta = { ...(o.meta || {}) };
  const scanWindowMs = o.scanWindowMs ?? 300;
  const redact = o.redact || ((e) => e);
  // Воспроизведение журнала (ТЗ 3.6): действия, эффекты и таймеры не исполняются —
  // их результаты приходят из журнала теми же событиями, что были записаны.
  const replay = !!o.replay;

  let instance = null;
  let stopped = false;
  const queue = [];
  let pumping = null;
  let pending = 0;               // действия/эффекты в полёте
  const waiters = [];
  const timerIds = new Set();
  const seenNow = new Set();     // id, ещё не попавшие в снимок

  const stateOf = (name) => def.states[name];

  // ---------- Очередь ----------

  function dispatch(event) {
    if (stopped) return;
    if (!event || !event.id || !event.type) throw new Error('event needs id and type');
    if (seenNow.has(event.id)) return;
    seenNow.add(event.id);
    // Окно недавних id ограничено: за смену их десятки тысяч, а повтор события
    // приходит рядом с оригиналом (дальнее — ловит instance.seen в снимке).
    if (seenNow.size > 1024) seenNow.delete(seenNow.values().next().value);
    // При воспроизведении внутренние события приходят снаружи — из журнала.
    if (replay && event.source === 'engine') event = { ...event, source: 'engine', replayed: true };
    queue.push(event);
    if (!pumping) pumping = pump();
  }

  async function pump() {
    try {
      while (queue.length && !stopped) {
        const event = queue.shift();
        try {
          await handle(event);
        } catch (error) {
          hooks.onError?.(error, event);
        }
      }
    } finally {
      pumping = null;
      notifyIdle();
    }
  }

  function notifyIdle() {
    if (pumping || pending || queue.length) return;
    while (waiters.length) waiters.shift()();
  }

  /** Ждать, пока очередь и все действия в полёте не закончатся (тесты). */
  function settled() {
    if (!pumping && !pending && !queue.length) return Promise.resolve();
    return new Promise((resolve) => waiters.push(resolve));
  }

  const internal = (type, payload) => makeEvent(type, { source: 'engine', workstation: meta.workstation, payload, now: clock.now() });

  // ---------- Фиксация ----------

  async function commit(next, kind, event, extra = {}) {
    const record = {
      kind,
      instance: next.id,
      workflow: next.workflow,
      workstation: meta.workstation ?? null,
      operator: meta.operator ?? null,
      shift: meta.shift ?? null,
      at: new Date(clock.now()).toISOString(),
      event: event ? redact(event) : null,
      ...extra,
      snapshot: next,
    };
    const written = await o.journal.append(clone(record));
    instance = next;
    hooks.onCommit?.(written, clone(instance));
    return written;
  }

  // ---------- Переходы ----------

  function guardResult(branch, scope, next) {
    const fn = registry.guards?.[branch.guard];
    if (!fn) return { ok: false, reason: 'guard.unknown' };
    const args = resolveInput(branch.args, scope);
    const out = fn({ ...scope, args, instance: next, env: registry.env });
    if (out === true) return { ok: true };
    if (out === false || out == null) return { ok: false, reason: `${branch.guard}.false` };
    return { ok: !!out.ok, reason: out.reason, params: out.params };
  }

  /** Первая подходящая ветка; причина последнего отказа guard — для сигнала «неверно». */
  function pickBranch(spec, scope, next) {
    let reason = null;
    let params = null;
    for (const branch of branchesOf(spec)) {
      if (branch.guard) {
        const r = guardResult(branch, scope, next);
        if (!r.ok) { reason = r.reason; params = r.params; continue; }
      }
      return { branch, reason, params };
    }
    return { branch: null, reason, params };
  }

  /**
   * Применить ветку к рабочей копии next. Возвращает { activities, signals }.
   * Мгновенные переходы (эффект уже завершён) раскрываются здесь же, в той же
   * записи журнала.
   */
  function applyBranch(next, branch, scope, out, depth = 0) {
    if (depth > MAX_CHAIN) throw new Error('transition chain too long');
    for (const [field, path] of Object.entries(branch.assign || {})) next.ctx[field] = resolvePath(path, scope) ?? null;
    if (branch.signal) out.signals.push(branch.signal);
    const stay = branch.target === next.state && !branch.reenter && !branch.reattempt;
    if (stay) return;
    enterState(next, branch.target, { reattempt: !!branch.reattempt }, out, depth + 1);
  }

  function enterState(next, name, opts, out, depth) {
    const s = stateOf(name);
    const type = stateType(s);
    next.state = name;
    next.entry += 1;
    next.enteredAt = clock.now();
    next.timers = Object.keys(s.after || {}).map((ms) => ({ ms: Number(ms), at: next.enteredAt + Number(ms) }));
    out.activities.push({ kind: 'timers' });
    if (type === 'error') out.signals.push(s.requires === 'supervisor' ? 'supervisor' : 'error');
    if (type === 'final') {
      next.status = 'done';
      out.signals.push(s.signal || 'done');
      return;
    }
    if (type === 'invoke') {
      out.activities.push({ kind: 'invoke', entry: next.entry });
      return;
    }
    if (type === 'effect') enterEffect(next, s, opts, out, depth);
  }

  function enterEffect(next, s, opts, out, depth) {
    const e = s.effect;
    const key = interpolate(e.idempotencyKey, { ctx: next.ctx });
    const rec = next.effects[key];
    const fresh = (attempt) => {
      next.effects[key] = {
        key, type: e.type, device: e.device ?? null, state: next.state, attempt,
        status: 'executing', input: resolveInput(e.input, { ctx: next.ctx }), startedAt: clock.now(),
      };
      out.activities.push({ kind: 'execute', key, attempt });
    };
    if (!rec) return fresh(1);
    if (opts.reattempt) return fresh(rec.attempt + 1);
    if (rec.status === 'failed') return fresh(rec.attempt + 1); // точно не выполнен — повтор безопасен
    rec.state = next.state;
    if (rec.status === 'completed') {
      // Принцип 3: эффект с этим ключом уже выполнен — второй раз не выполняется.
      const { branch } = pickBranch(e.onCompleted, { ctx: next.ctx, result: rec.result || {} }, next);
      if (branch) applyBranch(next, branch, { ctx: next.ctx, result: rec.result || {} }, out, depth);
      return;
    }
    // unknown (а executing/reconciling здесь — только после аварии): сначала сверка.
    rec.status = 'unknown';
    beginUnknown(next, s, rec, out, depth);
  }

  function beginUnknown(next, s, rec, out, depth) {
    if (registry.effects?.[rec.type]?.reconcile && !rec.reconciled) {
      rec.status = 'reconciling';
      out.activities.push({ kind: 'reconcile', key: rec.key, attempt: rec.attempt });
      return;
    }
    rec.status = 'unknown';
    const scope = { ctx: next.ctx, result: rec.result || {} };
    const { branch } = pickBranch(s.effect.onUnknown, scope, next);
    if (branch) applyBranch(next, branch, scope, out, depth);
  }

  function finish(next, out, event, kind, extra = {}) {
    if (next.seen.length > SEEN_LIMIT) next.seen.splice(0, next.seen.length - SEEN_LIMIT);
    return { next, out, event, kind, extra };
  }

  // ---------- Обработка события ----------

  async function handle(event) {
    if (!instance || instance.status !== 'active') return;
    const next = clone(instance);
    if (next.seen.includes(event.id)) return;
    next.seen.push(event.id);
    const out = { activities: [], signals: [] };
    const s = stateOf(next.state);
    const type = event.type;
    const from = next.state;
    let reason = null;
    let params = null;
    let kind = 'transition';

    if (type === 'barcode.scanned') {
      const code = event.payload?.code;
      const last = next.lastScan;
      if (last && last.code === code && last.state === next.state && clock.now() - last.at < scanWindowMs) {
        seenNow.delete(event.id);
        return; // двойное считывание: ни перехода, ни сигнала, ни записи
      }
      next.lastScan = { code, state: next.state, at: clock.now() };
    }

    // Внутренние события движка приходят только от него самого: снаружи
    // нельзя «завершить» эффект или подсунуть результат действия.
    const own = event.source === 'engine';
    if (!own && ['invoke.result', 'effect.retry', 'effect.reconciled'].includes(type)) return;
    if (!own && type.startsWith('effect.')) return;

    if (type === 'invoke.result') {
      if (event.payload.entry !== next.entry || stateType(s) !== 'invoke') return;
      const scope = { ctx: next.ctx, result: event.payload.ok ? (event.payload.result || {}) : { code: event.payload.code, ...(event.payload.params || {}) } };
      const spec = event.payload.ok ? s.invoke.onSuccess : s.invoke.onFailure;
      const picked = pickBranch(spec, scope, next);
      if (!event.payload.ok) { reason = event.payload.code; params = event.payload.params || null; }
      if (picked.branch) applyBranch(next, picked.branch, scope, out);
      if (!event.payload.ok && !picked.branch?.signal) out.signals.push('wrong');
      return persist(finish(next, out, event, 'invoke', { reason, params, from, to: next.state }));
    }

    if (type === 'effect.completed' || type === 'effect.failed' || type === 'effect.unknown' || type === 'effect.reconciled') {
      return persist(handleEffectResult(next, event, out, from));
    }

    if (type === 'effect.retry') {
      const rec = next.effects[event.payload.key];
      if (!rec || rec.attempt !== event.payload.attempt || rec.status !== 'failed' || rec.state !== next.state) return;
      rec.attempt += 1;
      rec.status = 'executing';
      rec.startedAt = clock.now();
      delete rec.retryAt;
      out.activities.push({ kind: 'execute', key: rec.key, attempt: rec.attempt });
      return persist(finish(next, out, event, 'effect', { from, to: next.state }));
    }

    if (type === 'timer.elapsed' && own) {
      if (event.payload.entry !== next.entry) return;
      const spec = s.after?.[String(event.payload.ms)];
      if (!spec) return;
      const picked = pickBranch(spec, { event, ctx: next.ctx }, next);
      if (picked.branch) applyBranch(next, picked.branch, { event, ctx: next.ctx }, out);
      return persist(finish(next, out, event, 'timer', { from, to: next.state }));
    }

    if (type === 'workflow.resumed') {
      return persist(handleResumed(next, event, out, from));
    }

    // Служебная команда: только в состоянии, где разрешена.
    let spec;
    if (type === 'operator.command') {
      const command = event.payload?.command;
      const allowed = (s.commands || []).includes(command);
      const needsSupervisor = registry.commands?.[command]?.supervisor || (stateType(s) === 'error' && s.requires === 'supervisor');
      if (!allowed) {
        out.signals.push('wrong');
        return persist(finish(next, out, event, 'rejected', { reason: 'command.notAllowed', params: { command }, from, to: from }));
      }
      if (needsSupervisor && event.payload?.role !== 'supervisor') {
        out.signals.push('wrong');
        return persist(finish(next, out, event, 'rejected', { reason: 'command.needsSupervisor', params: { command }, from, to: from }));
      }
      spec = s.on?.[`operator.command:${command}`] ?? s.on?.['operator.command'];
      if (spec == null) {
        // Команда без перехода — команда рабочего места (SUSPEND, END_SHIFT…).
        out.activities.push({ kind: 'command', command });
        return persist(finish(next, out, event, 'command', { from, to: from }));
      }
    } else {
      spec = s.on?.[type];
      if (spec == null && stateType(s) !== 'final') spec = def.on?.[type];
    }

    if (spec == null) {
      if (type === 'barcode.scanned') {
        out.signals.push('wrong');
        return persist(finish(next, out, event, 'rejected', { reason: 'scan.unexpected', from, to: from }));
      }
      return; // события устройств без обработчика — забота рабочего места, не процесса
    }

    const scope = { event, ctx: next.ctx };
    const picked = pickBranch(spec, scope, next);
    reason = picked.reason;
    params = picked.params;
    if (!picked.branch) {
      // Валидатор не пропустит определение без ветки «иначе»; это страховка.
      out.signals.push('wrong');
      return persist(finish(next, out, event, 'rejected', { reason: reason || 'transition.none', params, from, to: from }));
    }
    applyBranch(next, picked.branch, scope, out);
    if (picked.branch.signal === 'wrong') kind = 'rejected';
    else if ((type === 'barcode.scanned' || type === 'operator.command') && !out.signals.length) out.signals.push('accepted');
    return persist(finish(next, out, event, kind, { reason: kind === 'rejected' ? reason : null, params: kind === 'rejected' ? params : null, from, to: next.state }));
  }

  function handleEffectResult(next, event, out, from) {
    const { key, attempt } = event.payload;
    const rec = next.effects[key];
    if (!rec || rec.attempt !== attempt || !['executing', 'reconciling'].includes(rec.status)) return null;
    const s = stateOf(next.state);
    const here = stateType(s) === 'effect' && rec.state === next.state && interpolate(s.effect.idempotencyKey, { ctx: next.ctx }) === key;
    rec.updatedAt = clock.now();
    const result = event.payload.result || {};
    if (event.payload.code) rec.code = event.payload.code;
    let status = event.type === 'effect.reconciled' ? event.payload.status : event.type.slice('effect.'.length);
    if (event.type === 'effect.reconciled') rec.reconciled = true;
    if (status === 'completed') {
      rec.status = 'completed';
      rec.result = result;
      if (here) {
        const scope = { ctx: next.ctx, result };
        const { branch } = pickBranch(s.effect.onCompleted, scope, next);
        if (branch) applyBranch(next, branch, scope, out);
      }
    } else if (status === 'failed') {
      const retry = here ? s.effect.retry : null;
      if (retry && rec.attempt <= retry.max) {
        rec.status = 'failed';
        const base = retry.baseMs ?? 1000;
        rec.retryAt = clock.now() + Math.min(base * 2 ** (rec.attempt - 1), retry.maxMs ?? 60000);
        out.activities.push({ kind: 'retry', key, attempt: rec.attempt, at: rec.retryAt });
      } else {
        rec.status = 'failed';
        if (here) {
          const scope = { ctx: next.ctx, result: { code: rec.code || 'effect.failed', ...result } };
          const { branch } = pickBranch(s.effect.onFailed, scope, next);
          if (branch) applyBranch(next, branch, scope, out);
        }
      }
    } else {
      rec.status = 'unknown';
      if (here) {
        if (rec.reconciled || event.type === 'effect.reconciled') {
          const scope = { ctx: next.ctx, result };
          const { branch } = pickBranch(s.effect.onUnknown, scope, next);
          if (branch) applyBranch(next, branch, scope, out);
        } else {
          beginUnknown(next, s, rec, out, 0);
        }
      }
    }
    return finish(next, out, event, 'effect', { from, to: next.state, effect: { key, status: rec.status, attempt: rec.attempt, code: rec.code ?? null } });
  }

  function handleResumed(next, event, out, from) {
    const s = stateOf(next.state);
    const type = stateType(s);
    const custom = s.on?.['workflow.resumed'];
    if (custom) {
      const { branch } = pickBranch(custom, { event, ctx: next.ctx }, next);
      if (branch) applyBranch(next, branch, { event, ctx: next.ctx }, out);
    } else if (type === 'invoke') {
      // Действия локальные и идемпотентные: незавершённое просто вызывается снова.
      out.activities.push({ kind: 'invoke', entry: next.entry });
    } else if (type === 'effect') {
      const key = interpolate(s.effect.idempotencyKey, { ctx: next.ctx });
      const rec = next.effects[key];
      if (rec?.status === 'unknown') beginUnknown(next, s, rec, out, 0);
      else if (rec?.status === 'failed' && rec.retryAt) out.activities.push({ kind: 'retry', key, attempt: rec.attempt, at: rec.retryAt });
      else if (rec?.status === 'completed') enterEffect(next, s, {}, out, 0);
    }
    out.activities.push({ kind: 'timers' });
    return finish(next, out, event, 'resume', { from, to: next.state });
  }

  async function persist(step) {
    if (!step) return;
    const { next, out, event, kind, extra } = step;
    const record = await commit(next, kind, event, extra);
    const signal = out.signals.sort((a, b) => SIGNAL_RANK[b] - SIGNAL_RANK[a])[0] || null;
    if (signal || kind === 'rejected') {
      hooks.onSignal?.({ signal: signal || 'wrong', reason: extra.reason ?? null, params: extra.params ?? null, state: next.state, event, record });
    }
    for (const act of out.activities) runActivity(act, event);
    return record;
  }

  // ---------- Действия, эффекты, таймеры ----------

  function track(promise) {
    pending++;
    promise.finally(() => { pending--; notifyIdle(); });
    return promise;
  }

  function runActivity(act, cause) {
    if (stopped || replay) return;
    if (act.kind === 'timers') return armTimers();
    if (act.kind === 'invoke') return track(runInvoke(act.entry));
    if (act.kind === 'execute') return track(runEffect(act.key, act.attempt));
    if (act.kind === 'reconcile') return track(runReconcile(act.key, act.attempt));
    if (act.kind === 'retry') {
      const id = clock.setTimeout(() => { timerIds.delete(id); dispatch(internal('effect.retry', { key: act.key, attempt: act.attempt })); }, Math.max(0, act.at - clock.now()));
      timerIds.add(id);
      return;
    }
    if (act.kind === 'command') return hooks.onCommand?.(act.command, cause, clone(instance));
  }

  function armTimers() {
    for (const id of timerIds) clock.clearTimeout(id);
    timerIds.clear();
    if (!instance || instance.status !== 'active') return;
    const entry = instance.entry;
    for (const t of instance.timers || []) {
      const id = clock.setTimeout(() => {
        timerIds.delete(id);
        dispatch(internal('timer.elapsed', { entry, ms: t.ms }));
      }, Math.max(0, t.at - clock.now()));
      timerIds.add(id);
    }
  }

  async function runInvoke(entry) {
    const s = stateOf(instance.state);
    const inv = s.invoke;
    const fn = registry.actions?.[inv.action];
    const input = resolveInput(inv.input, { ctx: instance.ctx });
    let payload;
    try {
      const call = Promise.resolve().then(() => fn(input, { instance: clone(instance), env: registry.env }));
      const result = inv.timeoutMs ? await withTimeout(call, inv.timeoutMs) : await call;
      payload = { entry, ok: true, result: result ?? {} };
    } catch (error) {
      payload = { entry, ok: false, code: error?.code || 'action.error', params: error?.params || { message: String(error?.message || error) } };
    }
    if (!stopped) dispatch(internal('invoke.result', payload));
  }

  function withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
      const id = clock.setTimeout(() => reject(new ActionError('timeout', { ms })), ms);
      promise.then((v) => { clock.clearTimeout(id); resolve(v); }, (e) => { clock.clearTimeout(id); reject(e); });
    });
  }

  async function runEffect(key, attempt) {
    const rec = instance.effects[key];
    const impl = registry.effects?.[rec.type];
    let type = 'effect.unknown';
    let payload = { key, attempt };
    try {
      const r = await impl.execute(clone(rec.input), { key, attempt, device: rec.device, instance: clone(instance), env: registry.env });
      type = `effect.${r?.status || 'completed'}`;
      payload = { key, attempt, result: r?.result || {}, code: r?.code || null };
    } catch (error) {
      // Исключение посреди вызова не говорит, выполнено ли действие: unknown,
      // если адаптер явно не сказал, что до устройства дело не дошло.
      type = error?.definite ? 'effect.failed' : 'effect.unknown';
      payload = { key, attempt, code: error?.code || 'effect.error' };
    }
    if (!stopped) dispatch(internal(type, payload));
  }

  async function runReconcile(key, attempt) {
    const rec = instance.effects[key];
    const impl = registry.effects?.[rec.type];
    let status = 'unknown';
    let result = {};
    try {
      const r = await impl.reconcile(clone(rec.input), { key, attempt, device: rec.device, instance: clone(instance), env: registry.env });
      status = r?.status || 'unknown';
      result = r?.result || {};
    } catch { status = 'unknown'; }
    if (!stopped) dispatch(internal('effect.reconciled', { key, attempt, status, result }));
  }

  // ---------- Жизненный цикл экземпляра ----------

  async function start(initialCtx = {}) {
    if (instance && instance.status === 'active') throw new Error('instance already active');
    const ctx = {};
    for (const field of Object.keys(def.context || {})) ctx[field] = initialCtx[field] ?? null;
    const next = {
      id: ulid(clock.now()),
      workflow: { id: def.id, version: def.version },
      state: null, entry: 0, enteredAt: 0, timers: [], ctx, effects: {}, seen: [], lastScan: null,
      status: 'active', startedAt: clock.now(), operator: meta.operator ?? null,
    };
    const out = { activities: [], signals: [] };
    enterState(next, def.initial, {}, out, 0);
    const event = internal('workflow.started', {});
    await persist({ next, out, event, kind: 'start', extra: { from: null, to: next.state } });
    return clone(instance);
  }

  /**
   * Восстановление (ТЗ 3.5): последний снимок, незавершённые эффекты — в
   * unknown, событие workflow.resumed в очередь.
   */
  async function resume(snapshot) {
    const next = clone(snapshot);
    if (next.status !== 'active') { instance = next; return clone(instance); }
    let changed = false;
    for (const rec of Object.values(next.effects)) {
      if (rec.status === 'executing' || rec.status === 'reconciling') { rec.status = 'unknown'; delete rec.reconciled; changed = true; }
    }
    instance = next;
    if (changed) await commit(next, 'recover', internal('workflow.recovered', {}), { from: next.state, to: next.state });
    dispatch(internal('workflow.resumed', {}));
    return clone(instance);
  }

  function stop() {
    stopped = true;
    for (const id of timerIds) clock.clearTimeout(id);
    timerIds.clear();
    queue.length = 0;
  }

  return {
    start,
    resume,
    dispatch,
    settled,
    stop,
    setMeta(patch) { Object.assign(meta, patch); },
    get instance() { return clone(instance); },
    get state() { return instance ? stateOf(instance.state) : null; },
    get definition() { return def; },
  };
}
