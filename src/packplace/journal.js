// Журнал смены с хеш-цепочкой (ТЗ 5.5). Одна запись = одна транзакция store.
//
// Каждая запись несёт prev — хеш предыдущей записи потока — и hash — SHA-256
// канонического JSON самой записи без поля hash. Удаление или правка любой
// записи рвёт цепочку: verifyChain показывает место. Координатор хранит
// последний принятый хеш (acceptHead), поэтому удаление хвоста тоже видно при
// синхронизации. В локальном варианте (ТЗ 2.4) это защита от случайной правки,
// а не от владельца ПК.
//
// В журнал не попадают токены, PIN-коды и ключи; криптохвост КИЗ лежит в
// marking_codes, журнал ссылается на код по идентификатору.

const GENESIS = '0'.repeat(64);

/** Канонический JSON: ключи по алфавиту, чтобы хеш не зависел от порядка полей. */
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

export async function sha256Hex(text) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function hashRecord(record) {
  const { hash: _ignored, ...body } = record;
  return sha256Hex(canonical(body));
}

/**
 * Писатель потока: последовательные append (следующая запись ждёт фиксации
 * предыдущей), seq и цепочка хешей.
 */
export const MEMORY_TAIL = 2000;

/**
 * В памяти держится только хвост журнала (MEMORY_TAIL записей): смена в 12 часов
 * — это десятки тысяч записей, а рост памяти за смену ограничен (ТЗ 8.4).
 * Восстановление берёт последний снимок экземпляра — он всегда в хвосте;
 * поиск и проверка цепочки читают журнал с диска (all()).
 */
export async function openJournal(store, stream, { tail: keep = MEMORY_TAIL } = {}) {
  const existing = await store.read(stream);
  let head = existing.length ? existing[existing.length - 1].hash : GENESIS;
  let seq = existing.length ? existing[existing.length - 1].seq : 0;
  let tail = Promise.resolve();
  const records = existing.slice(-keep);

  return {
    stream,
    get head() { return head; },
    get seq() { return seq; },
    /** Хвост журнала в памяти. */
    records() { return records; },
    /** Весь журнал — с диска. */
    all() { return store.read(stream); },
    append(body) {
      const run = tail.then(async () => {
        const record = { ...body, seq: seq + 1, prev: head };
        record.hash = await hashRecord(record);
        await store.append(stream, record);
        // Счётчики двигаются только после фиксации: упавшая запись не
        // оставит дыру в цепочке.
        seq = record.seq;
        head = record.hash;
        records.push(record);
        if (records.length > keep * 1.5) records.splice(0, records.length - keep);
        return record;
      });
      tail = run.catch(() => {});
      return run;
    },
  };
}

/**
 * Проверка цепочки потока: { ok, count, brokenAt?, reason? }. acceptedHead —
 * последний хеш, который принял координатор: его отсутствие в потоке значит,
 * что хвост удалён.
 */
export async function verifyChain(records, acceptedHead = null) {
  let prev = GENESIS;
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (r.prev !== prev) return { ok: false, count: records.length, brokenAt: i, reason: 'chain.prevMismatch' };
    if ((await hashRecord(r)) !== r.hash) return { ok: false, count: records.length, brokenAt: i, reason: 'chain.hashMismatch' };
    prev = r.hash;
  }
  if (acceptedHead && acceptedHead !== GENESIS && !records.some((r) => r.hash === acceptedHead)) {
    return { ok: false, count: records.length, brokenAt: records.length, reason: 'chain.tailMissing' };
  }
  return { ok: true, count: records.length };
}

export { GENESIS };
