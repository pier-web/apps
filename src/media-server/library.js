// Медиатека: общие папки → виртуальное дерево ContentDirectory. Без DOM и без
// моста — сканер (scan.js) отдаёт сюда списки файлов, сервер (server.js) спрашивает
// отсюда объекты для Browse/Search и файлы для потоковой отдачи.
//
// Дерево (ID объектов — строки, стабильные между запусками):
//   0                    корень
//   ├─ video             Видео: все ролики подряд
//   ├─ music             Музыка: «Все треки» (music/all) и альбомы по папкам (music/d…)
//   ├─ photos            Фото: «Все фото» (photos/all) и альбомы по папкам (photos/d…)
//   └─ folders           Папки: общие папки как есть (d…), записи в них — i…
// Запись в видах «по типу» — «<контейнер>$<хэш>»: у объекта UPnP один родитель,
// поэтому одна и та же запись в двух местах — два ID. Хэш — от пути общей папки и
// пути файла внутри неё: пересканирование и перезапуск ID не меняют, и
// телевизор, запомнивший «продолжить с 41:20», найдёт тот же фильм.

import { classify, extOf, titleOf, SUBTITLE_EXT, UPNP_CLASS } from './mime.js';

/** cyrb53 — быстрый 53-битный хэш строки; столкновение на домашней медиатеке практически исключено. */
export function hash53(text) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export const fileKey = (rootKey, rel) => hash53(`${rootKey}\u0000${rel}`);
export const dirId = (rootKey, rel) => `d${hash53(`${rootKey}\u0000dir\u0000${rel}`)}`;

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const byTitle = (a, b) => collator.compare(a.title, b.title);
const parentOf = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
const baseName = (rel) => rel.slice(rel.lastIndexOf('/') + 1);

export const VIEW_TITLES = {
  en: { video: 'Video', music: 'Music', photos: 'Photos', folders: 'Folders', allMusic: 'All Tracks', allPhotos: 'All Photos' },
  ru: { video: 'Видео', music: 'Музыка', photos: 'Фото', folders: 'Папки', allMusic: 'Все треки', allPhotos: 'Все фото' },
};

export class Library {
  constructor({ lang = 'en' } = {}) {
    this.titles = VIEW_TITLES[lang] || VIEW_TITLES.en;
    /** key → { key, name, handle, files: Map<rel, {size, modified}> } */
    this.roots = new Map();
    this.updateID = 1;
    this.index();
  }

  /** Папка целиком: files — [{ rel, size, modified }] (rel — «a/b/film.mkv»). */
  setRoot({ key, name, handle }, files) {
    const map = new Map();
    for (const f of files) map.set(f.rel, { size: f.size, modified: f.modified });
    this.roots.set(key, { key, name, handle, files: map });
    this.changed();
  }

  /**
   * Только поддерево relDir (после fs-change в нём): записи под ним заменяются
   * новыми, остальное остаётся. Возвращает, изменилось ли что-нибудь.
   */
  replaceSubtree(key, relDir, files) {
    const root = this.roots.get(key);
    if (!root) return false;
    const prefix = relDir ? `${relDir}/` : '';
    const before = [...root.files].filter(([rel]) => rel.startsWith(prefix));
    const same = before.length === files.length && files.every((f) => {
      const old = root.files.get(f.rel);
      return old && old.size === f.size && old.modified === f.modified;
    });
    if (same) return false;
    for (const [rel] of before) root.files.delete(rel);
    for (const f of files) root.files.set(f.rel, { size: f.size, modified: f.modified });
    this.changed();
    return true;
  }

  removeRoot(key) {
    if (this.roots.delete(key)) this.changed();
  }

  changed() {
    this.updateID = (this.updateID + 1) >>> 0 || 1;
    this.index();
  }

  /** Индексы для Browse: записи по хэшу, папки, виды по типу, альбомы. */
  index() {
    this.items = new Map();       // хэш → запись
    this.dirs = new Map();        // d… → { id, parentID, title, rootKey, rel, dirs: [], items: [] }
    this.byKind = { video: [], audio: [], image: [] };
    this.albums = { audio: new Map(), image: new Map() }; // d… → { id, title, items }
    const rootIds = [];
    for (const root of this.roots.values()) {
      const rootId = dirId(root.key, '');
      rootIds.push(rootId);
      const ensureDir = (rel) => {
        const id = dirId(root.key, rel);
        let dir = this.dirs.get(id);
        if (dir) return dir;
        const parentID = rel ? ensureDir(parentOf(rel)).id : 'folders';
        dir = { id, parentID, title: rel ? baseName(rel) : root.name, rootKey: root.key, rel, dirs: [], items: [] };
        this.dirs.set(id, dir);
        if (rel) this.dirs.get(parentID).dirs.push(dir);
        return dir;
      };
      ensureDir('');
      const subtitles = new Map();
      for (const rel of root.files.keys()) {
        if (SUBTITLE_EXT.has(extOf(rel))) subtitles.set(titleOf(rel).toLowerCase(), rel);
      }
      for (const [rel, meta] of root.files) {
        const info = classify(baseName(rel));
        if (!info) continue;
        const dir = ensureDir(parentOf(rel));
        const key = fileKey(root.key, rel);
        const item = {
          key, rootKey: root.key, handle: root.handle, rel, name: baseName(rel), title: titleOf(baseName(rel)),
          kind: info.kind, mime: info.mime, size: meta.size, modified: meta.modified, dirId: dir.id, album: dir.title,
          subtitle: info.kind === 'video' ? subtitles.get(titleOf(rel).toLowerCase()) || null : null,
        };
        this.items.set(key, item);
        dir.items.push(item);
        this.byKind[info.kind].push(item);
        if (info.kind !== 'video') {
          const albums = this.albums[info.kind];
          if (!albums.has(dir.id)) albums.set(dir.id, { id: dir.id, title: dir.rel ? dir.title : root.name, items: [] });
          albums.get(dir.id).items.push(item);
        }
      }
    }
    // Пустые папки (без медиа где-либо внутри) телевизору не показываем.
    const prune = (dir) => {
      dir.dirs = dir.dirs.filter(prune);
      dir.dirs.sort(byTitle);
      dir.items.sort(byTitle);
      dir.total = dir.items.length + dir.dirs.reduce((n, d) => n + d.total, 0);
      return dir.total > 0;
    };
    this.rootDirs = rootIds.map((id) => this.dirs.get(id));
    for (const dir of this.rootDirs) prune(dir);
    this.rootDirs.sort(byTitle);
    for (const list of Object.values(this.byKind)) list.sort(byTitle);
    for (const albums of Object.values(this.albums)) {
      for (const album of albums.values()) album.items.sort(byTitle);
    }
    this.albumLists = {
      audio: [...this.albums.audio.values()].sort(byTitle),
      image: [...this.albums.image.values()].sort(byTitle),
    };
  }

  stats() {
    let size = 0;
    for (const item of this.items.values()) size += item.size || 0;
    return {
      video: this.byKind.video.length, audio: this.byKind.audio.length, image: this.byKind.image.length,
      items: this.items.size, size, folders: this.roots.size,
    };
  }

  /** Сколько медиа в общей папке — для списка папок в интерфейсе. */
  rootStats(key) {
    const out = { video: 0, audio: 0, image: 0, size: 0 };
    for (const item of this.items.values()) {
      if (item.rootKey !== key) continue;
      out[item.kind] += 1;
      out.size += item.size || 0;
    }
    return out;
  }

  // --- Объекты ContentDirectory --------------------------------------------

  container(id) {
    const t = this.titles;
    const c = (cid, parentID, title, childCount, upnpClass) => ({ container: true, id: cid, parentID, title, childCount, upnpClass });
    switch (id) {
      case '0': return c('0', '-1', 'root', 4);
      case 'video': return c('video', '0', t.video, this.byKind.video.length);
      case 'music': return c('music', '0', t.music, 1 + this.albumLists.audio.length);
      case 'photos': return c('photos', '0', t.photos, 1 + this.albumLists.image.length);
      case 'folders': return c('folders', '0', t.folders, this.rootDirs.filter((d) => d.total).length);
      case 'music/all': return c(id, 'music', t.allMusic, this.byKind.audio.length);
      case 'photos/all': return c(id, 'photos', t.allPhotos, this.byKind.image.length);
      default: break;
    }
    const album = /^(music|photos)\/(d\w+)$/.exec(id);
    if (album) {
      const kind = album[1] === 'music' ? 'audio' : 'image';
      const a = this.albums[kind].get(album[2]);
      return a ? c(id, album[1], a.title, a.items.length, kind === 'audio' ? 'object.container.album.musicAlbum' : 'object.container.album.photoAlbum') : null;
    }
    const dir = this.dirs.get(id);
    if (dir && dir.total) return c(dir.id, dir.parentID, dir.title, dir.dirs.length + dir.items.length);
    return null;
  }

  /** Дети контейнера в порядке показа (контейнеры и записи как объекты) или null. */
  children(id) {
    const items = (parent, list) => list.map((item) => this.itemObject(item, parent));
    switch (id) {
      case '0': return ['video', 'music', 'photos', 'folders'].map((cid) => this.container(cid));
      case 'video': return items('video', this.byKind.video);
      case 'music': return [this.container('music/all'), ...this.albumLists.audio.map((a) => this.container(`music/${a.id}`))];
      case 'photos': return [this.container('photos/all'), ...this.albumLists.image.map((a) => this.container(`photos/${a.id}`))];
      case 'folders': return this.rootDirs.filter((d) => d.total).map((d) => this.container(d.id));
      case 'music/all': return items(id, this.byKind.audio);
      case 'photos/all': return items(id, this.byKind.image);
      default: break;
    }
    const album = /^(music|photos)\/(d\w+)$/.exec(id);
    if (album) {
      const a = this.albums[album[1] === 'music' ? 'audio' : 'image'].get(album[2]);
      return a ? items(id, a.items) : null;
    }
    const dir = this.dirs.get(id);
    if (!dir || !dir.total) return null;
    return [...dir.dirs.map((d) => this.container(d.id)), ...dir.items.map((item) => this.itemObject(item, null))];
  }

  /** Запись как объект: в «Папках» — i<хэш>, в видах по типу — <контейнер>$<хэш>. */
  itemObject(item, parent) {
    return {
      id: parent ? `${parent}$${item.key}` : `i${item.key}`,
      parentID: parent || item.dirId,
      title: item.title,
      upnpClass: UPNP_CLASS[item.kind],
      item,
    };
  }

  /** Любой объект по ID (BrowseMetadata) или null. */
  object(id) {
    const typed = /^(.+)\$(\w+)$/.exec(id);
    if (typed) {
      const item = this.items.get(typed[2]);
      if (!item || !this.container(typed[1])) return null;
      return this.itemObject(item, typed[1]);
    }
    if (/^i\w+$/.test(id)) {
      const item = this.items.get(id.slice(1));
      return item ? this.itemObject(item, null) : null;
    }
    return this.container(id);
  }

  /** Browse (CDS 2.7.4): { objects, total } или null, если объекта нет. */
  browse(id, flag, start = 0, count = 0, sort = '') {
    if (flag === 'BrowseMetadata') {
      const o = this.object(id);
      return o ? { objects: [o], total: 1 } : null;
    }
    let list = this.children(id);
    if (!list) return null;
    list = sortObjects(list, sort);
    const from = Math.max(0, start | 0);
    const page = count > 0 ? list.slice(from, from + count) : list.slice(from);
    return { objects: page, total: list.length };
  }

  /**
   * Search (CDS 2.7.5) в объёме, который просят телевизоры и Xbox: класс
   * (upnp:class = / derivedfrom "object.item.videoItem") и dc:title contains "…".
   * Остальные условия не сужают выдачу.
   */
  search(containerID, criteria, start = 0, count = 0, sort = '') {
    const text = String(criteria || '*').trim();
    let kinds = ['video', 'audio', 'image'];
    const cls = /upnp:class\s+(?:derivedfrom|=)\s+"([^"]+)"/gi;
    const wanted = [...text.matchAll(cls)].map((m) => m[1]);
    if (wanted.length) {
      kinds = kinds.filter((k) => wanted.some((w) => UPNP_CLASS[k].startsWith(w) || w.startsWith(UPNP_CLASS[k]) || (w === 'object.item.audioItem' && k === 'audio') || (w === 'object.item.imageItem' && k === 'image')));
      if (wanted.every((w) => w.startsWith('object.container'))) kinds = [];
    }
    const contains = [...text.matchAll(/dc:title\s+contains\s+"((?:[^"\\]|\\.)*)"/gi)].map((m) => m[1].replace(/\\(.)/g, '$1').toLowerCase());
    const scope = this.scopeItems(containerID);
    if (!scope) return null;
    const parentFor = { video: 'video', audio: 'music/all', image: 'photos/all' };
    let list = scope.filter((item) => kinds.includes(item.kind) && contains.every((c) => item.title.toLowerCase().includes(c)))
      .map((item) => this.itemObject(item, parentFor[item.kind]));
    list = sortObjects(list, sort);
    const from = Math.max(0, start | 0);
    return { objects: count > 0 ? list.slice(from, from + count) : list.slice(from), total: list.length };
  }

  /** Все записи под контейнером (для Search). */
  scopeItems(id) {
    if (id === '0' || id === 'folders') return [...this.byKind.video, ...this.byKind.audio, ...this.byKind.image];
    if (id === 'video') return this.byKind.video;
    if (id === 'music' || id === 'music/all') return this.byKind.audio;
    if (id === 'photos' || id === 'photos/all') return this.byKind.image;
    const album = /^(music|photos)\/(d\w+)$/.exec(id);
    if (album) return this.albums[album[1] === 'music' ? 'audio' : 'image'].get(album[2])?.items || null;
    const dir = this.dirs.get(id);
    if (!dir) return null;
    const out = [];
    const walk = (d) => { out.push(...d.items); d.dirs.forEach(walk); };
    walk(dir);
    return out;
  }

  /** Запись по хэшу из адреса /media/<хэш>.<ext>. */
  item(key) {
    return this.items.get(key) || null;
  }

  /** Файл субтитров записи — { handle, rel } или null. */
  subtitleOf(item) {
    if (!item?.subtitle) return null;
    const meta = this.roots.get(item.rootKey)?.files.get(item.subtitle);
    return meta ? { handle: item.handle, rel: item.subtitle, size: meta.size } : null;
  }
}

/** SortCriteria: «+dc:title», «-dc:date» и списки через запятую; контейнеры — всегда впереди. */
export function sortObjects(list, criteria) {
  const keys = String(criteria || '').split(',').map((s) => s.trim()).filter(Boolean)
    .map((s) => ({ desc: s.startsWith('-'), field: s.replace(/^[+-]/, '') }))
    .filter((k) => k.field === 'dc:title' || k.field === 'dc:date');
  if (!keys.length) return list;
  const value = (o, field) => (field === 'dc:title' ? o.title : (o.item?.modified || 0));
  return [...list].sort((a, b) => {
    if (!!a.container !== !!b.container) return a.container ? -1 : 1;
    for (const { desc, field } of keys) {
      const va = value(a, field);
      const vb = value(b, field);
      const cmp = typeof va === 'string' ? collator.compare(va, vb) : va - vb;
      if (cmp) return desc ? -cmp : cmp;
    }
    return 0;
  });
}
