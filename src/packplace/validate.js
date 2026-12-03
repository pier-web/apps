// Валидатор определения процесса (ТЗ 3.3). Определение, которое он отклонил,
// движок не исполняет. Ошибки — коды с параметрами, а не текст (ТЗ 8.5):
// текст собирает интерфейс на языке читателя.
//
// Что проверяется:
// - ссылки только на зарегистрированные действия, условия, эффекты, устройства
//   и служебные команды (принцип 7);
// - у события с guard последняя ветка безусловная — иначе неподходящий скан
//   молча теряется; ветки после безусловной недостижимы;
// - выражения — только пути event/ctx/result, assign пишет только в поля
//   контекста, подстановки ключа идемпотентности — только из ctx;
// - все состояния достижимы из начального, из каждого достижимого есть путь
//   к final (нет тупиков и замкнутых ловушек);
// - у effect есть выход из каждого исхода, включая unknown; у invoke — из
//   успеха и неудачи;
// - команда в обработчике operator.command:X перечислена в commands состояния;
// - для каждого языка организации есть перевод каждого ключа подсказки.

import { isPath, rootOf, placeholders } from './expr.js';

export const STATE_TYPES = ['wait', 'invoke', 'effect', 'error', 'final'];
const CONTEXT_TYPES = new Set(['string', 'number', 'boolean', 'object', 'array']);

/** Тип состояния: явный или выведенный из invoke/effect. */
export function stateType(state) {
  if (state.type) return state.type;
  if (state.invoke) return 'invoke';
  if (state.effect) return 'effect';
  return 'wait';
}

/** Ветки перехода в виде массива объектов { target, guard?, … }. */
export function branchesOf(spec) {
  if (spec == null) return [];
  const list = Array.isArray(spec) ? spec : [spec];
  return list.map((b) => (typeof b === 'string' ? { target: b } : b));
}

/** Все переходы состояния: [{ where, branches, roots }] — roots: какие корни путей видны. */
export function transitionsOf(state) {
  const out = [];
  for (const [event, spec] of Object.entries(state.on || {})) out.push({ where: `on.${event}`, event, branches: branchesOf(spec), roots: ['event', 'ctx'] });
  for (const [ms, spec] of Object.entries(state.after || {})) out.push({ where: `after.${ms}`, branches: branchesOf(spec), roots: ['event', 'ctx'] });
  if (state.invoke) {
    out.push({ where: 'invoke.onSuccess', branches: branchesOf(state.invoke.onSuccess), roots: ['ctx', 'result'] });
    out.push({ where: 'invoke.onFailure', branches: branchesOf(state.invoke.onFailure), roots: ['ctx', 'result'] });
  }
  if (state.effect) {
    for (const k of ['onCompleted', 'onUnknown', 'onFailed']) out.push({ where: `effect.${k}`, branches: branchesOf(state.effect[k]), roots: ['ctx', 'result'] });
  }
  return out;
}

/**
 * @param {object} def определение
 * @param {object} registry { actions, guards, effects, devices, commands, events } — наборы имён
 * @param {object} [options] { languages: ['ru','en'] }
 * @returns {{ ok: boolean, errors: {code: string, params: object}[] }}
 */
export function validateDefinition(def, registry, options = {}) {
  const errors = [];
  const err = (code, params = {}) => errors.push({ code, params });
  const has = (set, name) => (set instanceof Set ? set.has(name) : Array.isArray(set) ? set.includes(name) : !!set?.[name]);

  if (!def || typeof def !== 'object') { err('def.notObject'); return { ok: false, errors }; }
  if (typeof def.id !== 'string' || !def.id) err('def.id');
  if (!Number.isInteger(def.version) || def.version < 1) err('def.version');
  const states = def.states || {};
  const names = Object.keys(states);
  if (!names.length) err('def.noStates');
  if (!states[def.initial]) err('def.initial', { initial: def.initial });

  const context = def.context || {};
  for (const [field, type] of Object.entries(context)) {
    if (!CONTEXT_TYPES.has(String(type).replace(/\?$/, ''))) err('context.type', { field, type });
  }

  const checkPath = (value, roots, where, stateName) => {
    if (!isPath(value)) { err('expr.notPath', { state: stateName, where, value }); return; }
    if (!roots.includes(rootOf(value))) err('expr.root', { state: stateName, where, value, roots });
    if (rootOf(value) === 'ctx') {
      const field = value.split('.')[1];
      if (field && !(field in context)) err('expr.unknownContext', { state: stateName, where, field });
    }
  };

  const checkBranches = (stateName, t) => {
    const { where, branches, roots } = t;
    if (!branches.length) { err('transition.missing', { state: stateName, where }); return; }
    let unconditionalAt = -1;
    branches.forEach((b, i) => {
      if (unconditionalAt >= 0) err('transition.unreachableBranch', { state: stateName, where, index: i });
      if (!b || typeof b.target !== 'string') { err('transition.target', { state: stateName, where, index: i }); return; }
      if (!states[b.target]) err('transition.unknownTarget', { state: stateName, where, target: b.target });
      if (b.guard != null) {
        if (!has(registry.guards, b.guard)) err('guard.unknown', { state: stateName, where, guard: b.guard });
        for (const [arg, v] of Object.entries(b.args || {})) {
          if (typeof v === 'string' && v.includes('.')) checkPath(v, roots, `${where}.args.${arg}`, stateName);
        }
      } else if (unconditionalAt < 0) {
        unconditionalAt = i;
      }
      for (const [field, v] of Object.entries(b.assign || {})) {
        if (!(field in context)) err('assign.unknownContext', { state: stateName, where, field });
        checkPath(v, roots, `${where}.assign.${field}`, stateName);
      }
      if (b.signal != null && !['accepted', 'wrong', 'done', 'supervisor', 'none'].includes(b.signal)) err('transition.signal', { state: stateName, where, signal: b.signal });
    });
    if (unconditionalAt < 0) err('transition.noElse', { state: stateName, where });
  };

  // Переходы, общие для всех состояний (отмена заказа и т. п.).
  const global = Object.entries(def.on || {}).map(([event, spec]) => ({ where: `on.${event}`, event, branches: branchesOf(spec), roots: ['event', 'ctx'] }));
  for (const t of global) {
    if (registry.events && !has(registry.events, t.event)) err('event.unknown', { state: '*', event: t.event });
    checkBranches('*', t);
  }

  for (const name of names) {
    const s = states[name];
    const type = stateType(s);
    if (!STATE_TYPES.includes(type)) { err('state.type', { state: name, type }); continue; }
    if (type === 'invoke' && !s.invoke) err('state.invokeMissing', { state: name });
    if (type === 'effect' && !s.effect) err('state.effectMissing', { state: name });
    if (s.invoke && s.effect) err('state.invokeAndEffect', { state: name });
    if (s.requires != null && s.requires !== 'supervisor') err('state.requires', { state: name, requires: s.requires });
    if (s.mode != null && !['online-required', 'offline-safe'].includes(s.mode)) err('state.mode', { state: name, mode: s.mode });

    for (const cmd of s.commands || []) if (!has(registry.commands, cmd)) err('command.unknown', { state: name, command: cmd });

    if (s.invoke) {
      if (!has(registry.actions, s.invoke.action)) err('action.unknown', { state: name, action: s.invoke.action });
      for (const [k, v] of Object.entries(s.invoke.input || {})) if (typeof v === 'string' && v.includes('.')) checkPath(v, ['ctx', 'event'], `invoke.input.${k}`, name);
      if (s.invoke.timeoutMs != null && !(s.invoke.timeoutMs > 0)) err('invoke.timeout', { state: name });
    }
    if (s.effect) {
      const e = s.effect;
      if (!has(registry.effects, e.type)) err('effect.unknown', { state: name, effect: e.type });
      if (e.device != null && !has(registry.devices, e.device)) err('device.unknown', { state: name, device: e.device });
      if (typeof e.idempotencyKey !== 'string' || !e.idempotencyKey) err('effect.noKey', { state: name });
      else for (const p of placeholders(e.idempotencyKey)) checkPath(p, ['ctx'], 'effect.idempotencyKey', name);
      for (const [k, v] of Object.entries(e.input || {})) if (typeof v === 'string' && v.includes('.')) checkPath(v, ['ctx'], `effect.input.${k}`, name);
      if (e.retry && !(Number.isInteger(e.retry.max) && e.retry.max >= 0)) err('effect.retry', { state: name });
    }
    for (const ms of Object.keys(s.after || {})) if (!/^[1-9]\d*$/.test(ms)) err('after.ms', { state: name, ms });

    const local = transitionsOf(s);
    if (type === 'final') {
      if (local.length) err('final.hasTransitions', { state: name });
      continue;
    }
    for (const t of local) {
      if (t.event) {
        const [eventType, command] = t.event.split(':');
        if (registry.events && !has(registry.events, eventType)) err('event.unknown', { state: name, event: eventType });
        if (command && !(s.commands || []).includes(command)) err('command.notAllowed', { state: name, command });
        if (eventType === 'operator.command' && !command && !(s.commands || []).length) err('command.noneAllowed', { state: name });
      }
      checkBranches(name, t);
    }
    if (!local.length) err('state.deadEnd', { state: name });
  }

  // Достижимость из начального: локальные переходы плюс глобальные из любого состояния.
  const edges = new Map(names.map((n) => [n, new Set()]));
  const globalTargets = global.flatMap((t) => t.branches.map((b) => b.target)).filter((n) => states[n]);
  for (const n of names) {
    for (const t of transitionsOf(states[n])) for (const b of t.branches) if (states[b?.target]) edges.get(n).add(b.target);
  }
  if (states[def.initial]) {
    const reached = new Set([def.initial]);
    const queue = [def.initial];
    while (queue.length) {
      const n = queue.shift();
      const next = [...edges.get(n)];
      if (stateType(states[n]) !== 'final') next.push(...globalTargets);
      for (const m of next) if (!reached.has(m)) { reached.add(m); queue.push(m); }
    }
    for (const n of names) if (!reached.has(n)) err('state.unreachable', { state: n });

    // Обратная достижимость final по локальным переходам: глобальный выход
    // (отмена заказа) — не способ закончить работу, а состояние без пути к
    // final — ловушка для оператора.
    const finals = names.filter((n) => stateType(states[n]) === 'final');
    if (!finals.length) err('def.noFinal');
    const canFinish = new Set(finals);
    let changed = true;
    while (changed) {
      changed = false;
      for (const n of names) {
        if (canFinish.has(n)) continue;
        if ([...edges.get(n)].some((m) => canFinish.has(m))) { canFinish.add(n); changed = true; }
      }
    }
    for (const n of names) if (reached.has(n) && !canFinish.has(n) && stateType(states[n]) !== 'final') err('state.trap', { state: n });
  }

  // Переводы ключей подсказок — в пакете версии процесса (def.messages).
  for (const lang of options.languages || []) {
    const catalog = def.messages?.[lang] || {};
    for (const n of names) {
      const key = states[n].prompt;
      if (key && catalog[key] == null) err('i18n.missing', { state: n, key, lang });
    }
  }

  return { ok: errors.length === 0, errors };
}
