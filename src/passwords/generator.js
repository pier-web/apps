// Генератор паролей и оценка стойкости. Случайность — только crypto.getRandomValues
// с отбраковкой (без смещения по модулю). Энтропия генератора считается точно, по
// числу равновероятных исходов; у пароля, придуманного человеком, — грубая оценка
// сверху с понижающими поправками, и интерфейс так её и называет.

import { WORDS } from './wordlist.js';

export const SETS = {
  lower: 'abcdefghijklmnopqrstuvwxyz',
  upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  digits: '0123456789',
  symbols: '!#$%&()*+,-./:;<=>?@[]^_{|}~',
};
// Похожие начертания: l/1/I, O/0, кавычки и обратная косая (ломают CSV и командную строку).
const AMBIGUOUS = /[lI1O0o|]/g;

/** Равномерное целое в [0, n): отбраковка верхнего хвоста 32-битного числа. */
export function randomInt(n) {
  if (!(n >= 1 && n <= 2 ** 32)) throw new RangeError('n');
  const limit = 2 ** 32 - (2 ** 32 % n);
  const buf = new Uint32Array(1);
  for (;;) {
    globalThis.crypto.getRandomValues(buf);
    if (buf[0] < limit) return buf[0] % n;
  }
}
const pick = (list) => list[randomInt(list.length)];

export const log2 = Math.log2;
/** log2 большого целого (BigInt) без потери точности на 2^1000. */
function log2Big(n) {
  if (n <= 0n) return -Infinity;
  const s = n.toString(2);
  const head = Number(BigInt('0b' + s.slice(0, 53)));
  return Math.log2(head) + (s.length - Math.min(53, s.length));
}

export function charsetsFor({ lower = true, upper = true, digits = true, symbols = true, avoidAmbiguous = false } = {}) {
  const sets = [];
  for (const [name, on] of [['lower', lower], ['upper', upper], ['digits', digits], ['symbols', symbols]]) {
    if (!on) continue;
    const chars = avoidAmbiguous ? SETS[name].replace(AMBIGUOUS, '') : SETS[name];
    if (chars) sets.push(chars);
  }
  return sets;
}

/**
 * Точная энтропия «случайный пароль длины L, в котором есть хотя бы по символу
 * из каждого выбранного набора»: log2 от числа таких строк (включения-исключения
 * по подмножествам наборов). Генератор ниже даёт ровно равномерное распределение
 * на этом множестве (отбраковкой), так что число честное.
 */
export function charsEntropy(length, sets) {
  const k = sets.length;
  if (!k || length < 1) return 0;
  const L = BigInt(length);
  let total = 0n;
  for (let mask = 1; mask < 1 << k; mask++) {
    let size = 0;
    let bits = 0;
    for (let i = 0; i < k; i++) if (mask & (1 << i)) { size += sets[i].length; bits++; }
    const term = BigInt(size) ** L;
    total += (k - bits) % 2 === 0 ? term : -term;
  }
  return log2Big(total);
}

export function generateChars({ length = 20, ...opts } = {}) {
  const sets = charsetsFor(opts);
  if (!sets.length) throw new RangeError('no character sets');
  const len = Math.max(Math.min(length, 128), sets.length);
  const all = sets.join('');
  // Отбраковка целиком, а не «подставить недостающий набор»: подстановка сместила
  // бы распределение, и оценка выше перестала бы быть точной.
  for (;;) {
    let out = '';
    for (let i = 0; i < len; i++) out += all[randomInt(all.length)];
    if (sets.every((set) => [...out].some((c) => set.includes(c)))) {
      return { password: out, bits: charsEntropy(len, sets) };
    }
  }
}

export function generatePassphrase({ words = 5, separator = '-', capitalize = false, number = false, list = WORDS } = {}) {
  const n = Math.max(3, Math.min(words, 12));
  const chosen = Array.from({ length: n }, () => pick(list));
  let bits = n * log2(list.length);
  if (capitalize) {
    // Заглавная — у одного случайного слова: +log2(n) бит, честно и без длинных
    // паролей «Все Слова С Большой».
    const i = randomInt(n);
    chosen[i] = chosen[i][0].toUpperCase() + chosen[i].slice(1);
    bits += log2(n);
  }
  if (number) {
    const i = randomInt(n);
    chosen[i] += String(randomInt(10));
    bits += log2(10) + log2(n);
  }
  return { password: chosen.join(separator), bits };
}

// Слоги «согласная + гласная (+ согласная)» — пароль, который можно произнести и
// продиктовать. Без q, x, c (неоднозначное чтение) и без y (то гласная, то нет).
const CONSONANTS = 'bdfghjklmnprstvwz';
const VOWELS = 'aeiou';
const CODAS = 'lmnrst';

export function generatePronounceable({ syllables = 5, separator = '', capitalize = true, number = true } = {}) {
  const n = Math.max(2, Math.min(syllables, 16));
  const parts = [];
  // Слог: CV (17·5 = 85) или CVC (85·6 = 510) — 595 равновероятных исходов.
  const perSyllable = CONSONANTS.length * VOWELS.length * (1 + CODAS.length);
  let bits = n * log2(perSyllable);
  for (let i = 0; i < n; i++) {
    const r = randomInt(perSyllable);
    const c = CONSONANTS[r % CONSONANTS.length];
    const v = VOWELS[Math.floor(r / CONSONANTS.length) % VOWELS.length];
    const codaIndex = Math.floor(r / (CONSONANTS.length * VOWELS.length));
    parts.push(c + v + (codaIndex ? CODAS[codaIndex - 1] : ''));
  }
  if (capitalize) {
    const i = randomInt(n);
    parts[i] = parts[i][0].toUpperCase() + parts[i].slice(1);
    bits += log2(n);
  }
  let password = parts.join(separator);
  if (number) {
    password += String(randomInt(100)).padStart(2, '0');
    bits += log2(100);
  }
  return { password, bits };
}

export function generate(options = {}) {
  if (options.kind === 'passphrase') return generatePassphrase(options);
  if (options.kind === 'pronounceable') return generatePronounceable(options);
  return generateChars(options);
}

// ---------- Оценка пароля, который придумал человек ----------
// Это не zxcvbn: словаря утечек здесь нет, и честнее сказать «примерно», чем
// изображать точность. Основа — длина × log2(алфавита); поправки срезают то, что
// перебирают первым: частые пароли, повторы, последовательности, клавиатурные
// дорожки, годы и словарные слова.

const COMMON = new Set(`123456 123456789 12345678 password qwerty 12345 1234567 111111 1234567890 123123
abc123 1234 password1 iloveyou 1q2w3e4r 000000 qwerty123 zaq12wsx dragon sunshine princess letmein 654321
monkey 27653 1qaz2wsx 123321 qwertyuiop superman asdfghjkl football baseball welcome admin login master
hello freedom whatever qazwsx trustno1 starwars passw0rd shadow michael 666666 121212 flower 7777777
qwe123 123qwe password123 secret ytrewq йцукен пароль qwerty1 aa123456 1q2w3e 987654321 112233 lovely`.split(/\s+/));
const WORD_SET = new Set(WORDS);
const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm', '1234567890', 'йцукенгшщзхъ', 'фывапролджэ', 'ячсмитьбю'];

function poolSize(pw) {
  let pool = 0;
  if (/[a-z]/.test(pw)) pool += 26;
  if (/[A-Z]/.test(pw)) pool += 26;
  if (/[0-9]/.test(pw)) pool += 10;
  if (/[^a-zA-Z0-9]/.test(pw)) pool += /[^\x00-\x7f]/.test(pw) ? 66 : 33;
  return pool || 1;
}

function isRun(s) {
  if (s.length < 3) return false;
  const step = s.charCodeAt(1) - s.charCodeAt(0);
  let arithmetic = Math.abs(step) === 1;
  for (let i = 2; arithmetic && i < s.length; i++) arithmetic = s.charCodeAt(i) - s.charCodeAt(i - 1) === step;
  if (arithmetic) return true;
  return ROWS.some((row) => row.includes(s) || [...row].reverse().join('').includes(s));
}

/** → { bits, level: 0…4, label: 'weak'|'fair'|'good'|'strong'|'excellent', notes: [] } */
export function estimateStrength(password) {
  const pw = String(password || '');
  const notes = [];
  if (!pw) return { bits: 0, level: 0, label: 'empty', notes };
  const lower = pw.toLowerCase();
  if (COMMON.has(lower) || COMMON.has(lower.replace(/[0-9!.]+$/, ''))) {
    notes.push('common');
    return { bits: 10, level: 0, label: 'weak', notes };
  }
  // По кускам: буквы, цифры, прочее. Кусок-слово, кусок-год, кусок-повтор и
  // кусок-последовательность стоят как их перебор, а не как случайные символы.
  const chunks = pw.match(/[a-zA-Zа-яА-ЯёЁ]+|[0-9]+|[^a-zA-Zа-яА-ЯёЁ0-9]+/g) || [pw];
  const pool = poolSize(pw);
  let bits = 0;
  const seenSeparators = new Set();
  for (const chunk of chunks) {
    const c = chunk.toLowerCase();
    if (/^(.)\1+$/.test(c)) { bits += log2(pool) + log2(c.length); notes.push('repeat'); continue; }
    if (isRun(c)) { bits += log2(pool) + 2; notes.push('sequence'); continue; }
    if (/^(19|20)\d\d$/.test(c)) { bits += 7; notes.push('year'); continue; }
    if (WORD_SET.has(c) || COMMON.has(c)) { bits += 11 + (chunk !== c ? 1 : 0); notes.push('word'); continue; }
    // Тот же разделитель второй раз почти ничего не добавляет (correct-horse-…).
    if (/^[^a-zа-яё0-9]+$/.test(c) && seenSeparators.has(c)) { bits += 1; continue; }
    if (/^[^a-zа-яё0-9]+$/.test(c)) seenSeparators.add(c);
    // Похожее на слово (есть гласные, 4+ букв) — словарь атакующего больше нашего:
    // считаем как текст (≈ 1.8 бита на букву), а не как случайные буквы.
    if (/^[a-zа-яё]{4,}$/.test(c) && /[aeiouyаеёиоуыэюя]/.test(c)) {
      bits += Math.min(c.length * log2(pool), 5 + 1.8 * c.length + (chunk !== c ? 1 : 0));
      continue;
    }
    // Повтор слога (abcabc): вторая копия бесплатна.
    const half = c.length % 2 === 0 && c.slice(0, c.length / 2) === c.slice(c.length / 2);
    const len = half ? c.length / 2 + 1 : c.length;
    if (half) notes.push('repeat');
    bits += len * log2(pool);
  }
  // Буква-цифра на месте (p@ssw0rd) — перебор знает и это.
  if (/^[a-z@$!0-9]+$/i.test(pw) && COMMON.has(lower.replace(/@/g, 'a').replace(/0/g, 'o').replace(/\$/g, 's').replace(/1/g, 'i').replace(/3/g, 'e'))) {
    notes.push('common');
    bits = Math.min(bits, 14);
  }
  // Замены внутри слова (Tr0ub4dor) — первое, что пробует перебор: оцениваем
  // слово без замен плюс бит на каждую.
  const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's' };
  let swaps = 0;
  const plain = pw.replace(/(?<=[a-zA-Z])[013457@$](?=[a-zA-Z])/g, (c) => { swaps++; return LEET[c]; });
  if (swaps) {
    const alt = estimateStrength(plain).bits + swaps;
    if (alt < bits) { bits = alt; notes.push('substitution'); }
  }
  if (pw.length < 8) notes.push('short');
  bits = Math.min(bits, pw.length * log2(pool));
  return { bits, ...levelOf(bits), notes: [...new Set(notes)] };
}

/** Пороги — для офлайн-перебора хеша: 80+ бит не по силам никому, ниже 40 — минуты. */
export function levelOf(bits) {
  if (bits < 40) return { level: 0, label: 'weak' };
  if (bits < 60) return { level: 1, label: 'fair' };
  if (bits < 80) return { level: 2, label: 'good' };
  if (bits < 100) return { level: 3, label: 'strong' };
  return { level: 4, label: 'excellent' };
}
