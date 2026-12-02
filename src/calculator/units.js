// Единицы измерения. Величина хранится в СИ (метры, килограммы, секунды…) плюс
// вектор размерности; единица — множитель к СИ. Отдельные «размерности» у угла
// (rad) и у данных (bit): иначе 30° и 30 были бы одним и тем же, а 1 GB — просто
// 8e9. Температура — линейная в своей шкале (20 °C + 5 °C = 25 °C), сдвиг шкалы
// применяется только при переводе (100 °F → °C).

import { Num } from './num.js';

const n = (s) => Num.parse(String(s));
const frac = (a, b) => n(a).div(n(b));
const piApprox = n('3.14159265358979323846264338327950288419716939937510582097494459');

// Базовые размерности.
export const BASE = ['m', 'kg', 's', 'K', 'A', 'mol', 'cd', 'rad', 'bit'];

/** Категории — для подписей, подсказок конвертации и клавиатуры «Единицы». */
export const CATEGORIES = [
  { id: 'length', dims: { m: 1 }, en: 'Length', ru: 'Длина' },
  { id: 'area', dims: { m: 2 }, en: 'Area', ru: 'Площадь' },
  { id: 'volume', dims: { m: 3 }, en: 'Volume', ru: 'Объём' },
  { id: 'mass', dims: { kg: 1 }, en: 'Mass', ru: 'Масса' },
  { id: 'time', dims: { s: 1 }, en: 'Time', ru: 'Время' },
  { id: 'speed', dims: { m: 1, s: -1 }, en: 'Speed', ru: 'Скорость' },
  { id: 'temperature', dims: { K: 1 }, en: 'Temperature', ru: 'Температура' },
  { id: 'data', dims: { bit: 1 }, en: 'Data', ru: 'Данные' },
  { id: 'rate', dims: { bit: 1, s: -1 }, en: 'Data rate', ru: 'Скорость передачи' },
  { id: 'angle', dims: { rad: 1 }, en: 'Angle', ru: 'Угол' },
  { id: 'energy', dims: { kg: 1, m: 2, s: -2 }, en: 'Energy', ru: 'Энергия' },
  { id: 'power', dims: { kg: 1, m: 2, s: -3 }, en: 'Power', ru: 'Мощность' },
  { id: 'pressure', dims: { kg: 1, m: -1, s: -2 }, en: 'Pressure', ru: 'Давление' },
  { id: 'force', dims: { kg: 1, m: 1, s: -2 }, en: 'Force', ru: 'Сила' },
  { id: 'frequency', dims: { s: -1 }, en: 'Frequency', ru: 'Частота' },
  { id: 'acceleration', dims: { m: 1, s: -2 }, en: 'Acceleration', ru: 'Ускорение' },
  { id: 'current', dims: { A: 1 }, en: 'Current', ru: 'Ток' },
  { id: 'voltage', dims: { kg: 1, m: 2, s: -3, A: -1 }, en: 'Voltage', ru: 'Напряжение' },
];

// sym — как показывать; ru — русское обозначение; aliases — что ещё понимать при
// вводе; words — единицы, которые читаются словами (дни, недели): [en1, enN,
// ru1, ru2-4, ru5+]; prefix — принимает приставки СИ (km, mW, GHz).
const DEFS = [
  // Длина
  { id: 'm', dims: { m: 1 }, f: 1, sym: 'm', ru: 'м', aliases: ['meter', 'meters', 'metre', 'metres', 'метр', 'метра', 'метров'], prefix: true },
  { id: 'mi', dims: { m: 1 }, f: '1609.344', sym: 'mi', aliases: ['mile', 'miles', 'миля', 'мили', 'миль'] },
  { id: 'yd', dims: { m: 1 }, f: '0.9144', sym: 'yd', aliases: ['yard', 'yards', 'ярд', 'ярда', 'ярдов'] },
  { id: 'ft', dims: { m: 1 }, f: '0.3048', sym: 'ft', aliases: ['foot', 'feet', 'фут', 'фута', 'футов'] },
  { id: 'in', dims: { m: 1 }, f: '0.0254', sym: 'in', aliases: ['inch', 'inches', 'дюйм', 'дюйма', 'дюймов'] },
  { id: 'nmi', dims: { m: 1 }, f: 1852, sym: 'nmi', aliases: ['nauticalmile'] },
  { id: 'au', dims: { m: 1 }, f: '149597870700', sym: 'au', aliases: ['AU'] },
  { id: 'ly', dims: { m: 1 }, f: '9460730472580800', sym: 'ly', aliases: ['lightyear', 'lightyears'] },
  { id: 'pc', dims: { m: 1 }, f: '30856775814913673', sym: 'pc', aliases: ['parsec', 'parsecs'] },
  { id: 'Å', dims: { m: 1 }, f: '1e-10', sym: 'Å', aliases: ['angstrom'] },
  // Площадь
  { id: 'ha', dims: { m: 2 }, f: 10000, sym: 'ha', ru: 'га', aliases: ['hectare', 'hectares', 'гектар'] },
  { id: 'acre', dims: { m: 2 }, f: '4046.8564224', sym: 'acre', aliases: ['acres', 'ac'] },
  { id: 'are', dims: { m: 2 }, f: 100, sym: 'are', ru: 'сотка', aliases: ['ares', 'сотки', 'соток', 'сот'] },
  { id: 'sqft', dims: { m: 2 }, f: '0.09290304', sym: 'ft²', aliases: [] },
  { id: 'sqmi', dims: { m: 2 }, f: '2589988.110336', sym: 'mi²', aliases: [] },
  // Объём
  { id: 'L', dims: { m: 3 }, f: '0.001', sym: 'L', ru: 'л', aliases: ['l', 'liter', 'liters', 'litre', 'litres', 'литр', 'литра', 'литров'], prefix: true },
  { id: 'gal', dims: { m: 3 }, f: '0.003785411784', sym: 'gal', aliases: ['gallon', 'gallons', 'галлон', 'галлона', 'галлонов'] },
  { id: 'impgal', dims: { m: 3 }, f: '0.00454609', sym: 'imp gal', aliases: ['ukgal'] },
  { id: 'qt', dims: { m: 3 }, f: '0.000946352946', sym: 'qt', aliases: ['quart', 'quarts'] },
  { id: 'pt', dims: { m: 3 }, f: '0.000473176473', sym: 'pt', aliases: ['pint', 'pints'] },
  { id: 'cup', dims: { m: 3 }, f: '0.0002365882365', sym: 'cup', aliases: ['cups'] },
  { id: 'floz', dims: { m: 3 }, f: '0.0000295735295625', sym: 'fl oz', aliases: ['fl_oz'] },
  { id: 'tbsp', dims: { m: 3 }, f: '0.00001478676478125', sym: 'tbsp', aliases: ['tablespoon', 'tablespoons'] },
  { id: 'tsp', dims: { m: 3 }, f: '0.00000492892159375', sym: 'tsp', aliases: ['teaspoon', 'teaspoons'] },
  { id: 'cc', dims: { m: 3 }, f: '0.000001', sym: 'cm³', aliases: [] },
  // Масса
  { id: 'g', dims: { kg: 1 }, f: '0.001', sym: 'g', ru: 'г', aliases: ['gram', 'grams', 'gramme', 'грамм', 'грамма', 'граммов'], prefix: true },
  { id: 't', dims: { kg: 1 }, f: 1000, sym: 't', ru: 'т', aliases: ['tonne', 'tonnes', 'тонна', 'тонны', 'тонн'] },
  { id: 'lb', dims: { kg: 1 }, f: '0.45359237', sym: 'lb', aliases: ['lbs', 'pound', 'pounds', 'фунт', 'фунта', 'фунтов'] },
  { id: 'oz', dims: { kg: 1 }, f: '0.028349523125', sym: 'oz', aliases: ['ounce', 'ounces', 'унция', 'унции', 'унций'] },
  { id: 'st', dims: { kg: 1 }, f: '6.35029318', sym: 'st', aliases: ['stone', 'stones'] },
  { id: 'ct', dims: { kg: 1 }, f: '0.0002', sym: 'ct', aliases: ['carat', 'carats', 'карат'] },
  // Время
  { id: 's', dims: { s: 1 }, f: 1, sym: 's', ru: 'с', aliases: ['sec', 'secs', 'second', 'seconds', 'сек', 'секунда', 'секунды', 'секунд'], prefix: true },
  { id: 'min', dims: { s: 1 }, f: 60, sym: 'min', ru: 'мин', aliases: ['mins', 'minute', 'minutes', 'минута', 'минуты', 'минут'] },
  { id: 'h', dims: { s: 1 }, f: 3600, sym: 'h', ru: 'ч', aliases: ['hr', 'hrs', 'hour', 'hours', 'час', 'часа', 'часов'] },
  { id: 'day', dims: { s: 1 }, f: 86400, sym: 'd', words: ['day', 'days', 'день', 'дня', 'дней'], aliases: ['d', 'days', 'день', 'дня', 'дней', 'сут', 'дн', 'сутки', 'суток'] },
  { id: 'week', dims: { s: 1 }, f: 604800, sym: 'wk', words: ['week', 'weeks', 'неделя', 'недели', 'недель'], aliases: ['wk', 'wks', 'weeks', 'нед', 'неделя', 'недели', 'недель', 'неделю'] },
  { id: 'month', dims: { s: 1 }, f: '2629746', sym: 'mo', words: ['month', 'months', 'месяц', 'месяца', 'месяцев'], aliases: ['mo', 'months', 'мес', 'месяц', 'месяца', 'месяцев'], calendar: 'month' },
  { id: 'year', dims: { s: 1 }, f: '31556952', sym: 'yr', words: ['year', 'years', 'год', 'года', 'лет'], aliases: ['yr', 'yrs', 'years', 'год', 'года', 'лет'], calendar: 'year' },
  // Скорость
  { id: 'kph', dims: { m: 1, s: -1 }, f: frac(1000, 3600), sym: 'km/h', aliases: ['kmh', 'kmph'] },
  { id: 'mph', dims: { m: 1, s: -1 }, f: frac('1609.344', 3600), sym: 'mph', aliases: [] },
  { id: 'kn', dims: { m: 1, s: -1 }, f: frac(1852, 3600), sym: 'kn', aliases: ['knot', 'knots', 'kt', 'узел', 'узла', 'узлов'] },
  { id: 'mach', dims: { m: 1, s: -1 }, f: '340.29', sym: 'Mach', aliases: ['Mach'] },
  // Температура: f — размер градуса в кельвинах, off — сдвиг нуля шкалы.
  { id: 'K', dims: { K: 1 }, f: 1, off: 0, sym: 'K', aliases: ['kelvin', 'kelvins'], temp: true },
  { id: 'degC', dims: { K: 1 }, f: 1, off: '273.15', sym: '°C', aliases: ['°C', 'C', 'celsius', 'Celsius'], temp: true },
  { id: 'degF', dims: { K: 1 }, f: frac(5, 9), off: '459.67', sym: '°F', aliases: ['°F', 'F', 'fahrenheit', 'Fahrenheit'], temp: true },
  // Данные: бит — база, байт — 8 бит; приставки СИ и двоичные (KiB, MiB).
  { id: 'bit', dims: { bit: 1 }, f: 1, sym: 'bit', ru: 'бит', aliases: ['bits', 'b'], prefix: true, binary: true },
  { id: 'B', dims: { bit: 1 }, f: 8, sym: 'B', ru: 'Б', aliases: ['byte', 'bytes', 'байт', 'байта', 'байтов'], prefix: true, binary: true },
  { id: 'bps', dims: { bit: 1, s: -1 }, f: 1, sym: 'bit/s', aliases: [], prefix: true },
  // Угол
  { id: 'rad', dims: { rad: 1 }, f: 1, sym: 'rad', ru: 'рад', aliases: ['radian', 'radians'] },
  { id: 'deg', dims: { rad: 1 }, f: piApprox.div(n(180)), sym: '°', aliases: ['°', 'degree', 'degrees', 'град', 'градус', 'градуса', 'градусов'], glued: true },
  { id: 'grad', dims: { rad: 1 }, f: piApprox.div(n(200)), sym: 'gon', aliases: ['gon', 'gradian', 'gradians'] },
  { id: 'turn', dims: { rad: 1 }, f: piApprox.mul(n(2)), sym: 'turn', aliases: ['turns', 'rev', 'revolution', 'оборот', 'оборота', 'оборотов'] },
  { id: 'arcmin', dims: { rad: 1 }, f: piApprox.div(n(10800)), sym: '′', aliases: ['′', 'arcminute', 'arcminutes'], glued: true },
  { id: 'arcsec', dims: { rad: 1 }, f: piApprox.div(n(648000)), sym: '″', aliases: ['″', 'arcsecond', 'arcseconds'], glued: true },
  // Энергия, мощность, давление, сила, частота, ускорение, ток, напряжение
  { id: 'J', dims: { kg: 1, m: 2, s: -2 }, f: 1, sym: 'J', ru: 'Дж', aliases: ['joule', 'joules'], prefix: true },
  { id: 'cal', dims: { kg: 1, m: 2, s: -2 }, f: '4.184', sym: 'cal', ru: 'кал', aliases: ['calorie', 'calories'], prefix: true },
  { id: 'Wh', dims: { kg: 1, m: 2, s: -2 }, f: 3600, sym: 'Wh', ru: 'Вт·ч', aliases: [], prefix: true },
  { id: 'eV', dims: { kg: 1, m: 2, s: -2 }, f: '1.602176634e-19', sym: 'eV', aliases: [], prefix: true },
  { id: 'BTU', dims: { kg: 1, m: 2, s: -2 }, f: '1055.05585262', sym: 'BTU', aliases: ['btu'] },
  { id: 'W', dims: { kg: 1, m: 2, s: -3 }, f: 1, sym: 'W', ru: 'Вт', aliases: ['watt', 'watts'], prefix: true },
  { id: 'hp', dims: { kg: 1, m: 2, s: -3 }, f: '745.69987158227022', sym: 'hp', ru: 'л.с.', aliases: ['horsepower', 'лс'] },
  { id: 'Pa', dims: { kg: 1, m: -1, s: -2 }, f: 1, sym: 'Pa', ru: 'Па', aliases: ['pascal'], prefix: true },
  { id: 'bar', dims: { kg: 1, m: -1, s: -2 }, f: 100000, sym: 'bar', ru: 'бар', aliases: [], prefix: true },
  { id: 'atm', dims: { kg: 1, m: -1, s: -2 }, f: 101325, sym: 'atm', ru: 'атм', aliases: [] },
  { id: 'psi', dims: { kg: 1, m: -1, s: -2 }, f: '6894.757293168361', sym: 'psi', aliases: [] },
  { id: 'mmHg', dims: { kg: 1, m: -1, s: -2 }, f: '133.322387415', sym: 'mmHg', ru: 'мм рт. ст.', aliases: ['torr'] },
  { id: 'N', dims: { kg: 1, m: 1, s: -2 }, f: 1, sym: 'N', ru: 'Н', aliases: ['newton', 'newtons'], prefix: true },
  { id: 'lbf', dims: { kg: 1, m: 1, s: -2 }, f: '4.4482216152605', sym: 'lbf', aliases: [] },
  { id: 'Hz', dims: { s: -1 }, f: 1, sym: 'Hz', ru: 'Гц', aliases: ['hertz'], prefix: true },
  { id: 'rpm', dims: { s: -1 }, f: frac(1, 60), sym: 'rpm', aliases: [] },
  { id: 'gee', dims: { m: 1, s: -2 }, f: '9.80665', sym: 'g₀', aliases: ['gforce', 'g0'] },
  { id: 'A', dims: { A: 1 }, f: 1, sym: 'A', ru: 'А', aliases: ['amp', 'amps', 'ampere'], prefix: true },
  { id: 'V', dims: { kg: 1, m: 2, s: -3, A: -1 }, f: 1, sym: 'V', ru: 'В', aliases: ['volt', 'volts'], prefix: true },
];

const SI_PREFIXES = [
  ['Q', '1e30'], ['R', '1e27'], ['Y', '1e24'], ['Z', '1e21'], ['E', '1e18'], ['P', '1e15'], ['T', '1e12'], ['G', '1e9'], ['M', '1e6'], ['k', '1e3'],
  ['h', '1e2'], ['d', '1e-1'], ['c', '1e-2'], ['m', '1e-3'], ['µ', '1e-6'], ['μ', '1e-6'], ['u', '1e-6'], ['n', '1e-9'], ['p', '1e-12'], ['f', '1e-15'],
];
const RU_PREFIXES = [['к', '1e3', 'k'], ['М', '1e6', 'M'], ['Г', '1e9', 'G'], ['Т', '1e12', 'T'], ['с', '1e-2', 'c'], ['м', '1e-3', 'm'], ['мк', '1e-6', 'µ'], ['н', '1e-9', 'n'], ['д', '1e-1', 'd']];
const BIN_PREFIXES = [['Ki', 1024], ['Mi', 1024 ** 2], ['Gi', 1024 ** 3], ['Ti', 1024 ** 4], ['Pi', 1024 ** 5]];

/** Все единицы по имени. Регистр важен: mB ≠ MB, но «Kb», «KB» по привычке — кило. */
export const UNITS = new Map();
const unitById = new Map();

function addUnit(name, unit, force = false) {
  if (!force && UNITS.has(name)) return;
  UNITS.set(name, unit);
}

for (const def of DEFS) {
  const unit = {
    id: def.id, dims: def.dims, f: def.f instanceof Num ? def.f : n(def.f), sym: def.sym, ru: def.ru || null,
    words: def.words || null, off: def.off !== undefined ? n(def.off) : null, temp: !!def.temp, glued: !!def.glued,
    calendar: def.calendar || null,
  };
  unitById.set(def.id, unit);
  addUnit(def.id, unit, true);
  addUnit(def.sym, unit, true);
  if (def.ru) addUnit(def.ru, { ...unit, lang: 'ru' }, true);
  for (const alias of def.aliases) addUnit(alias, unit, true);
}
// Приставки — после всех имён: собственные имена важнее (min — минута, а не милли-дюйм;
// mi — миля; pt — пинта; Pa — паскаль; nm — нанометр, морская миля — nmi).
for (const def of DEFS.filter((d) => d.prefix)) {
  const base = unitById.get(def.id);
  for (const [p, factor] of SI_PREFIXES) {
    if (p === 'h' && def.id !== 'Pa') continue;          // гекто — только гПа
    if (p === 'd' && !['L', 'm'].includes(def.id)) continue;
    if (['B', 'bit', 'bps'].includes(def.id) && /[mµμunpfcd]/.test(p)) continue; // милли-байт не нужен
    // Русское обозначение — со своей приставкой: км, мг, МБ (байты — с заглавной К: КБ).
    const ruP = def.ru ? RU_PREFIXES.find((r) => r[2] === (p === 'u' || p === 'μ' ? 'µ' : p)) : null;
    const ruName = ruP ? (def.id === 'B' && p === 'k' ? 'К' : ruP[0]) + def.ru : null;
    const unit = { ...base, id: p + def.id, f: base.f.mul(n(factor)), sym: (p === 'u' || p === 'μ' ? 'µ' : p) + def.sym, ru: ruName, words: null };
    addUnit(p + def.sym, unit);
    if (def.id !== def.sym) addUnit(p + def.id, unit);
    if (ruName) addUnit(ruName, { ...unit, lang: 'ru' });
  }
  if (def.binary) {
    for (const [p, factor] of BIN_PREFIXES) {
      addUnit(p + def.sym, { ...base, id: p + def.id, f: base.f.mul(n(factor)), sym: p + def.sym, ru: null, words: null });
    }
  }
}
// Привычные написания: KB/Kb — килобайт/килобит, kbps/Mbps, «sq m», «m2».
const alias = (name, target) => { const u = UNITS.get(target); if (u) addUnit(name, u, true); };
alias('KB', 'kB'); alias('Kb', 'kbit'); alias('kb', 'kbit'); alias('Mb', 'Mbit'); alias('Gb', 'Gbit'); alias('Tb', 'Tbit');
for (const p of ['k', 'M', 'G', 'T']) alias(`${p}bps`, `${p}bit/s`);
alias('КБ', 'kB'); alias('МБ', 'MB'); alias('ГБ', 'GB'); alias('ТБ', 'TB'); alias('Кб', 'kbit'); alias('Мб', 'Mbit'); alias('Гб', 'Gbit');
// bit/s — единица с косой чертой: в выражении её не ввести, так что Mbps и т. п.
for (const [p, factor] of SI_PREFIXES.filter(([q]) => 'kMGT'.includes(q))) {
  addUnit(`${p}bps`, { ...unitById.get('bps'), id: `${p}bps`, f: n(factor), sym: `${p}bit/s`, ru: `${p === 'k' ? 'к' : RU_PREFIXES.find((r) => r[2] === p)[0]}бит/с` }, true);
}
addUnit('bps', unitById.get('bps'), true);

// Русские падежи, которые пишут в «5 км в милях», «3 фута в метрах».
const RU_FORMS = {
  km: ['километр', 'километра', 'километров', 'километрах', 'километры'], m: ['метрах', 'метры'], cm: ['сантиметр', 'сантиметра', 'сантиметров', 'сантиметрах'],
  mm: ['миллиметр', 'миллиметра', 'миллиметров', 'миллиметрах'], mi: ['милях', 'мили'], ft: ['футах'], in: ['дюймах'], yd: ['ярдах'],
  kg: ['килограмм', 'килограмма', 'килограммов', 'килограммах'], g: ['граммах'], lb: ['фунтах'], oz: ['унциях'], t: ['тоннах'],
  L: ['литрах', 'литры'], mL: ['миллилитр', 'миллилитра', 'миллилитров', 'миллилитрах'], gal: ['галлонах'],
  h: ['часах', 'часы'], min: ['минутах', 'минуты'], s: ['секундах'], day: ['днях', 'сутках', 'дни'], week: ['неделях'], month: ['месяцах'], year: ['годах', 'годы'],
  deg: ['градусах'], rad: ['радианах', 'радиан'], kph: ['км/ч'],
  degC: ['цельсия', 'цельсиях', 'Цельсия'], degF: ['фаренгейта', 'фаренгейтах', 'Фаренгейта'], K: ['кельвинах', 'кельвин', 'кельвина'],
};
for (const [target, forms] of Object.entries(RU_FORMS)) {
  const unit = UNITS.get(target);
  if (unit) for (const form of forms) addUnit(form, { ...unit, ru: unit.ru || unit.sym, lang: 'ru' });
}

/** Единица по имени из ввода или null. */
export function findUnit(name) {
  return UNITS.get(name) || null;
}

// ---------------------------------------------------------------------------
// Размерности.

export function dimsKey(dims) {
  return BASE.filter((b) => dims[b]).map((b) => `${b}${dims[b]}`).join(' ');
}
export const sameDims = (a, b) => dimsKey(a) === dimsKey(b);
export const isDimensionless = (dims) => dimsKey(dims) === '';
export function mulDims(a, b, sign = 1) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) {
    out[k] = (out[k] || 0) + sign * v;
    if (!out[k]) delete out[k];
  }
  return out;
}
export function powDims(a, k) {
  const out = {};
  for (const [key, v] of Object.entries(a)) if (v * k) out[key] = v * k;
  return out;
}
export function categoryOf(dims) {
  const key = dimsKey(dims);
  return CATEGORIES.find((c) => dimsKey(c.dims) === key) || null;
}

/**
 * Единицы для показа: список { unit, power }. Множитель к СИ — произведение
 * f^power; размерность — сумма.
 */
export function unitsFactor(list) {
  let f = Num.of(1);
  for (const { unit, power } of list) {
    for (let i = 0; i < Math.abs(power); i++) f = power > 0 ? f.mul(unit.f) : f.div(unit.f);
  }
  return f;
}
export function unitsDims(list) {
  let d = {};
  for (const { unit, power } of list) d = mulDims(d, powDims(unit.dims, power));
  return d;
}

/**
 * Объединение единиц при умножении/делении: одинаковые складываются по степеням,
 * а единица той же размерности, что уже есть слева, приводится к ней (km·m → km²).
 */
export function combineUnits(left, right, sign = 1) {
  const out = left.map((u) => ({ ...u }));
  for (const r of right) {
    const power = r.power * sign;
    const same = out.find((u) => u.unit.id === r.unit.id)
      || out.find((u) => sameDims(u.unit.dims, r.unit.dims) && !u.unit.temp && !r.unit.temp);
    if (same) same.power += power;
    else out.push({ unit: r.unit, power });
  }
  return out.filter((u) => u.power !== 0);
}

const SUPERSCRIPT = { '-': '⁻', 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹' };
const sup = (k) => String(k).split('').map((c) => SUPERSCRIPT[c]).join('');

function plural(words, value, lang) {
  if (lang === 'ru') {
    const v = value.abs();
    if (!v.isInt) return words[3];
    const i = Number(v.n % 100n);
    const d = i % 10;
    return words[d === 1 && i !== 11 ? 2 : d >= 2 && d <= 4 && (i < 12 || i > 14) ? 3 : 4];
  }
  return value.abs().eq(Num.of(1)) ? words[0] : words[1];
}

/** Подпись единиц: «km/h», «m²», «kg·m/s²»; дни и годы — словами, по-русски — по-русски. */
export function unitsLabel(list, value, lang = 'en') {
  if (list.length === 1 && list[0].power === 1 && list[0].unit.words) {
    return plural(list[0].unit.words, value || Num.of(2), lang);
  }
  const name = (u) => (lang === 'ru' && u.unit.ru ? u.unit.ru : u.unit.sym);
  const num = list.filter((u) => u.power > 0).map((u) => name(u) + (u.power > 1 ? sup(u.power) : ''));
  const den = list.filter((u) => u.power < 0).map((u) => name(u) + (u.power < -1 ? sup(-u.power) : ''));
  if (!num.length) return list.map((u) => name(u) + sup(u.power)).join('·');
  return num.join('·') + (den.length ? '/' + den.join('·') : '');
}
export const isGlued = (list) => list.length === 1 && list[0].power === 1 && list[0].unit.glued;

/** Для подсказок «то же в других единицах»: самые ходовые единицы категории. */
export const COMMON = {
  length: ['mm', 'cm', 'm', 'km', 'in', 'ft', 'yd', 'mi'],
  area: ['cm2', 'm2', 'ha', 'km2', 'sqft', 'acre', 'sqmi'],
  volume: ['mL', 'L', 'm3', 'floz', 'cup', 'gal'],
  mass: ['mg', 'g', 'kg', 't', 'oz', 'lb', 'st'],
  time: ['ms', 's', 'min', 'h', 'day', 'week', 'month', 'year'],
  speed: ['m/s', 'kph', 'mph', 'kn'],
  temperature: ['degC', 'degF', 'K'],
  data: ['bit', 'B', 'kB', 'MB', 'GB', 'TB', 'KiB', 'MiB', 'GiB', 'TiB'],
  rate: ['kbps', 'Mbps', 'Gbps', 'MB/s'],
  angle: ['deg', 'rad', 'grad', 'turn'],
  energy: ['J', 'kJ', 'cal', 'kcal', 'Wh', 'kWh', 'eV'],
  power: ['W', 'kW', 'MW', 'hp'],
  pressure: ['Pa', 'kPa', 'bar', 'atm', 'psi', 'mmHg'],
  force: ['N', 'kN', 'lbf'],
  frequency: ['Hz', 'kHz', 'MHz', 'GHz', 'rpm'],
  acceleration: ['m/s2', 'gee'],
  current: ['mA', 'A'],
  voltage: ['mV', 'V', 'kV'],
};

/** «km/h», «m2», «m/s2» → список единиц для показа; null — не разобрать. */
export function parseUnitSpec(spec) {
  const direct = findUnit(spec);
  if (direct) return [{ unit: direct, power: 1 }];
  let list = [];
  let sign = 1;
  for (const part of spec.split(/([/·*])/)) {
    if (part === '/') { sign = -1; continue; }
    if (part === '·' || part === '*' || !part) continue;
    const m = /^(.+?)([23])?$/.exec(part);
    const unit = findUnit(m[1]);
    if (!unit) return null;
    list = combineUnits(list, [{ unit, power: m[2] ? Number(m[2]) : 1 }], sign);
  }
  return list;
}

/** Клавиатура «Единицы»: что показывать по категориям (в порядке кнопок). */
export const KEYPAD_UNITS = {
  length: ['mm', 'cm', 'm', 'km', 'in', 'ft', 'yd', 'mi', 'nmi'],
  mass: ['mg', 'g', 'kg', 't', 'oz', 'lb', 'st', 'ct'],
  volume: ['mL', 'L', 'm³', 'fl oz', 'cup', 'pt', 'qt', 'gal'],
  temperature: ['°C', '°F', 'K'],
  area: ['cm²', 'm²', 'km²', 'ha', 'ft²', 'acre', 'mi²'],
  speed: ['m/s', 'km/h', 'mph', 'kn', 'Mach'],
  time: ['ms', 's', 'min', 'h', 'days', 'weeks', 'months', 'years'],
  data: ['bit', 'B', 'kB', 'MB', 'GB', 'TB', 'KiB', 'MiB', 'GiB', 'Mbps'],
  angle: ['°', 'rad', 'gon', 'turn', '′', '″'],
  energy: ['J', 'kJ', 'cal', 'kcal', 'kWh', 'eV', 'W', 'kW', 'hp'],
  pressure: ['Pa', 'kPa', 'bar', 'atm', 'psi', 'mmHg'],
};
