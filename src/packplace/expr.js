// Язык выражений определений процесса (ТЗ 3.3): только пути event.*, ctx.*,
// result.* и подстановка {ctx.x} в строках. Вызовов, арифметики и JavaScript
// нет намеренно: определение — данные, а не код, и его можно проверить
// валидатором до исполнения.

const ROOTS = new Set(['event', 'ctx', 'result', 'args']);
const PATH = /^(event|ctx|result|args)(\.[A-Za-z_$][\w$]*)+$|^(ctx|event|result|args)$/;

/** Это путь, а не литерал? */
export function isPath(value) {
  return typeof value === 'string' && PATH.test(value);
}

/** Корень пути: 'ctx' для 'ctx.orderId'. */
export function rootOf(path) {
  return path.split('.')[0];
}

/** Значение пути в области видимости { event, ctx, result }; нет такого — undefined. */
export function resolvePath(path, scope) {
  if (!isPath(path)) throw new Error(`not a path: ${path}`);
  let value = scope;
  for (const part of path.split('.')) {
    if (value == null) return undefined;
    // Собственные поля и только они: путь 'ctx.__proto__' ничего не достаёт.
    value = Object.prototype.hasOwnProperty.call(value, part) ? value[part] : undefined;
  }
  return value;
}

/** Подстановка {ctx.x} в строку; пустое значение — пустая строка. */
export function interpolate(template, scope) {
  return String(template).replace(/\{([\w.$]+)\}/g, (_, path) => {
    if (!isPath(path)) throw new Error(`bad placeholder {${path}}`);
    const value = resolvePath(path, scope);
    return value == null ? '' : String(value);
  });
}

/** Пути-плейсхолдеры строки шаблона (для валидатора). */
export function placeholders(template) {
  return [...String(template).matchAll(/\{([\w.$]+)\}/g)].map((m) => m[1]);
}

/**
 * Объект входа: каждое строковое значение-путь заменяется значением, прочие
 * значения (числа, true/false, строки-не-пути) остаются литералами.
 */
export function resolveInput(input, scope) {
  if (input == null) return {};
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    out[key] = isPath(value) ? resolvePath(value, scope) : value;
  }
  return out;
}

export { ROOTS };
