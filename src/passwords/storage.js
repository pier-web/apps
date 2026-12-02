// Где лежит зашифрованный файл хранилища. Открытого текста здесь не бывает:
// сюда приходит и отсюда уходит только JSON с шифротекстом (vault.js).
//
// В Pier — файл vault.json в личной папке приложения (epwa.fs.appData: без
// разрешения files и без вопросов; другие приложения и сайты её не видят).
// Запись — во временный файл и переименование: оборванная запись не оставит
// полфайла. Предыдущая версия остаётся рядом (vault.prev.json) — на случай, если
// новая окажется битой.
//
// В браузере — IndexedDB. Она общая у всех страниц apps.bythe.net: шифротекст
// без пароля бесполезен, но удалить или подменить его может любая страница
// этого сайта — интерфейс об этом предупреждает.

const FILE = 'vault.json';
const PREV = 'vault.prev.json';
const TEMP = 'vault.json.tmp';

function pierStore(epwa) {
  let handle = null;
  const dir = async () => (handle ??= await epwa.fs.appData());
  return {
    kind: 'pier',
    async load() {
      const d = await dir();
      if (!(await epwa.fs.exists(d, FILE))) return null;
      return epwa.fs.readText(d, FILE);
    },
    async save(text) {
      const d = await dir();
      await epwa.fs.write(d, TEMP, text);
      if (await epwa.fs.exists(d, FILE)) {
        try { await epwa.fs.copy(d, FILE, PREV, { overwrite: true }); } catch { /* копия — подстраховка */ }
      }
      await epwa.fs.move(d, TEMP, FILE, { overwrite: true });
    },
    async loadPrevious() {
      const d = await dir();
      return (await epwa.fs.exists(d, PREV)) ? epwa.fs.readText(d, PREV) : null;
    },
    async erase() {
      const d = await dir();
      for (const name of [FILE, PREV, TEMP]) {
        if (await epwa.fs.exists(d, name)) await epwa.fs.remove(d, name, { trash: false });
      }
    },
  };
}

function idbStore() {
  const open = () => new Promise((resolve, reject) => {
    const req = indexedDB.open('passwords', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('files');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const tx = async (mode, fn) => {
    const db = await open();
    try {
      return await new Promise((resolve, reject) => {
        const t = db.transaction('files', mode);
        const result = fn(t.objectStore('files'));
        t.oncomplete = () => resolve(result?.result);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      });
    } finally {
      db.close();
    }
  };
  return {
    kind: 'browser',
    async load() { return (await tx('readonly', (s) => s.get(FILE))) ?? null; },
    async save(text) {
      // Одна транзакция: старая версия уходит в PREV, новая встаёт на место — атомарно.
      const prev = await this.load();
      await tx('readwrite', (s) => { if (prev) s.put(prev, PREV); s.put(text, FILE); });
    },
    async loadPrevious() { return (await tx('readonly', (s) => s.get(PREV))) ?? null; },
    async erase() { await tx('readwrite', (s) => { s.delete(FILE); s.delete(PREV); }); },
  };
}

/** В памяти — для ?demo: скриншоты и показ без настоящих данных и без записи на диск. */
export function memoryStore(initial = null) {
  let text = initial;
  return {
    kind: 'memory',
    async load() { return text; },
    async save(t) { text = t; },
    async loadPrevious() { return null; },
    async erase() { text = null; },
  };
}

export function openStore(epwa) {
  if (epwa?.fs?.appData) return pierStore(epwa);
  return idbStore();
}
