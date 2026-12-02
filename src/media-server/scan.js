// Обход общей папки через epwa.fs.list (по страницам) — без DOM: в тестах вместо
// epwa.fs подставляется поддельная файловая система.

import { classify, extOf, SUBTITLE_EXT } from './mime.js';

export const PAGE = 2000;
export const MAX_DEPTH = 24;
export const MAX_FILES = 200_000;

// Служебные папки систем и программ: в них медиа нет, а обход их долгий.
const SKIP_DIRS = new Set(['$recycle.bin', 'system volume information', '@eadir', 'lost+found', 'node_modules', '.trash', '.trashes']);
const SKIP_SUFFIX = /\.(app|photoslibrary|musiclibrary|tvlibrary|imovielibrary|fcpbundle|bundle|framework)$/i;

/** Нужен ли файл медиатеке: медиа или субтитры к видео. */
export const wanted = (name) => !!classify(name) || SUBTITLE_EXT.has(extOf(name));

/**
 * Все медиафайлы под relDir: { files: [{ rel, size, modified }], dirs: [rel], truncated }.
 * fs — объект с list(handle, path, { offset, limit }) как у epwa.fs; страница —
 * массив с полем next (у последней его нет). shouldStop() — прервать обход.
 */
export async function scanTree(fs, handle, relDir = '', { onProgress, shouldStop } = {}) {
  const files = [];
  const dirs = [];
  let truncated = false;
  const walk = async (rel, depth) => {
    if (shouldStop?.()) return;
    dirs.push(rel);
    let offset = 0;
    const subdirs = [];
    for (;;) {
      const page = await fs.list(handle, rel, { offset, limit: PAGE });
      for (const entry of page) {
        if (entry.name.startsWith('.')) continue;
        const path = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.kind === 'directory') {
          if (!SKIP_DIRS.has(entry.name.toLowerCase()) && !SKIP_SUFFIX.test(entry.name)) subdirs.push(path);
        } else if (wanted(entry.name)) {
          if (files.length >= MAX_FILES) { truncated = true; return; }
          files.push({ rel: path, size: entry.size || 0, modified: entry.modified || 0 });
        }
      }
      if (page.next === undefined || page.next === null || !page.length) break;
      offset = page.next;
    }
    onProgress?.(files.length);
    if (depth >= MAX_DEPTH) return;
    for (const sub of subdirs) {
      if (truncated || shouldStop?.()) return;
      try {
        await walk(sub, depth + 1);
      } catch {
        // Папка без доступа или исчезла посреди обхода — остальное сканируется дальше.
      }
    }
  };
  await walk(relDir, 0);
  return { files, dirs, truncated };
}
