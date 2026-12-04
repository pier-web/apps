// Надёжное хранилище (ТЗ 2.2, 3.5): документы (атомарная замена) и журналы
// (дописывание; одна запись — одна транзакция).
//
// Почему журнал, а не таблица состояний: переход, изменение контекста и запись
// события должны фиксироваться одной транзакцией. Запись журнала несёт полный
// снимок экземпляра после перехода, поэтому одна дописанная строка и есть вся
// транзакция; восстановление — последняя целая строка экземпляра. Оборванная
// при отключении питания последняя строка не разбирается и отбрасывается —
// переход, который не дописался, не считается совершённым.
//
// Варианты:
// - Pier: файлы в личной папке приложения (epwa.fs.appData): журнал —
//   fs.write с append, документ — временный файл и fs.move. Выдерживает ли
//   append отключение питания на Windows, проверяется на этапе 1 (ТЗ 11);
// - браузер: IndexedDB с durability: 'strict';
// - память: тесты и демо; crash() имитирует аварию — остаётся только то, что
//   было зафиксировано.

const enc = (value) => JSON.stringify(value);

/** Строки журнала → записи; битая строка (оборванная запись) — конец журнала. */
export function parseLog(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { break; }
  }
  return out;
}

export function memoryStore(initial = {}) {
  const docs = new Map(Object.entries(initial.docs || {}).map(([k, v]) => [k, enc(v)]));
  const logs = new Map(Object.entries(initial.logs || {}).map(([k, v]) => [k, v.map(enc)]));
  return {
    kind: 'memory',
    async get(key) { return docs.has(key) ? JSON.parse(docs.get(key)) : null; },
    async put(key, value) { if (value == null) docs.delete(key); else docs.set(key, enc(value)); },
    async append(stream, record) {
      if (!logs.has(stream)) logs.set(stream, []);
      logs.get(stream).push(enc(record));
    },
    async read(stream) { return parseLog((logs.get(stream) || []).join('\n')); },
    async streams(prefix = '') { return [...logs.keys()].filter((k) => k.startsWith(prefix)).sort(); },
    async clear() { docs.clear(); logs.clear(); },
    /** Тесты: правка записи «на диске» в обход журнала. */
    tamper(stream, index, patch) {
      const lines = logs.get(stream);
      lines[index] = enc({ ...JSON.parse(lines[index]), ...patch });
    },
    /** Тесты: копия того, что пережило бы аварию — строки как есть, вместе с оборванной. */
    snapshot() {
      const copy = memoryStore();
      for (const [k, v] of docs) copy.raw.docs.set(k, v);
      for (const [k, v] of logs) copy.raw.logs.set(k, v.slice());
      return copy;
    },
    raw: { docs, logs },
  };
}

export function pierStore(epwa, root = 'packplace') {
  let handle = null;
  const dir = async () => (handle ??= await epwa.fs.appData());
  const file = (name) => `${root}/${name.replace(/[^\w.-]/g, '_')}`;
  return {
    kind: 'pier',
    async get(key) {
      const d = await dir();
      const name = file(`${key}.json`);
      if (!(await epwa.fs.exists(d, name))) return null;
      try { return JSON.parse(await epwa.fs.readText(d, name)); } catch { return null; }
    },
    async put(key, value) {
      const d = await dir();
      const name = file(`${key}.json`);
      if (value == null) {
        if (await epwa.fs.exists(d, name)) await epwa.fs.remove(d, name, { trash: false });
        return;
      }
      // fs.write без append атомарен у всех хостов Pier (временный файл и
      // переименование внутри одного вызова). Свои temp+move давали второй проход
      // через мост на каждую запись координатора — шаг упаковщика ждал его до звука.
      await epwa.fs.write(d, name, enc(value));
    },
    async append(stream, record) {
      const d = await dir();
      await epwa.fs.write(d, file(`${stream}.jsonl`), enc(record) + '\n', { append: true });
    },
    async read(stream) {
      const d = await dir();
      const name = file(`${stream}.jsonl`);
      if (!(await epwa.fs.exists(d, name))) return [];
      return parseLog(await epwa.fs.readText(d, name));
    },
    async streams(prefix = '') {
      const d = await dir();
      if (!(await epwa.fs.exists(d, root))) return [];
      const items = await epwa.fs.list(d, root);
      return items.map((i) => i.name).filter((n) => n.endsWith('.jsonl')).map((n) => n.slice(0, -6)).filter((n) => n.startsWith(prefix.replace(/[^\w.-]/g, '_'))).sort();
    },
    /** Убрать всё место: файл за файлом — удаление папки целиком мост не обещает. */
    async clear() {
      const d = await dir();
      if (!(await epwa.fs.exists(d, root))) return;
      for (const item of await epwa.fs.list(d, root)) await epwa.fs.remove(d, `${root}/${item.name}`, { trash: false });
    },
  };
}

export function idbStore(name = 'packplace') {
  let dbPromise = null;
  const open = () => (dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('docs');
      const log = db.createObjectStore('log', { autoIncrement: true });
      log.createIndex('stream', 'stream');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
  const tx = async (stores, mode, fn) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      // durability: 'strict' — запись подтверждается после сброса на диск (ТЗ 2.2).
      const t = db.transaction(stores, mode, { durability: 'strict' });
      let result;
      Promise.resolve(fn(t)).then((r) => { result = r; });
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  };
  const req = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
  return {
    kind: 'browser',
    async get(key) { return (await tx(['docs'], 'readonly', (t) => req(t.objectStore('docs').get(key)))) ?? null; },
    async put(key, value) {
      await tx(['docs'], 'readwrite', (t) => (value == null ? t.objectStore('docs').delete(key) : t.objectStore('docs').put(value, key)));
    },
    async append(stream, record) { await tx(['log'], 'readwrite', (t) => t.objectStore('log').add({ stream, record })); },
    async read(stream) {
      const rows = await tx(['log'], 'readonly', (t) => req(t.objectStore('log').index('stream').getAll(stream)));
      return (rows || []).map((r) => r.record);
    },
    async streams(prefix = '') {
      const all = await tx(['log'], 'readonly', (t) => req(t.objectStore('log').getAll()));
      return [...new Set((all || []).map((r) => r.stream))].filter((s) => s.startsWith(prefix)).sort();
    },
    async clear() { await tx(['docs', 'log'], 'readwrite', (t) => { t.objectStore('docs').clear(); t.objectStore('log').clear(); }); },
  };
}
