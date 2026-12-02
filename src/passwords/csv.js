// Импорт CSV других менеджеров паролей и экспорт открытого CSV. Без DOM.
//
// Форматы узнаются по заголовку, а не по имени файла: у Chrome (и Edge, Brave,
// Opera — тот же экспорт), Firefox, Bitwarden, 1Password, Safari и KeePassXC
// столбцы разные, но называются предсказуемо. Неизвестный заголовок — по синонимам
// (title/name, url/website/login_uri…), а не отказ.

/** RFC 4180: кавычки, "" внутри кавычек, переводы строк в поле, CRLF, BOM. */
export function parseCSV(text) {
  const src = String(text).replace(/^﻿/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let i = 0;
  // Разделитель — по первой строке: Excel в русской локали сохраняет «;».
  const firstLine = src.slice(0, src.search(/\r?\n|$/));
  const sep = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ';' : ',';
  while (i < src.length) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      field += c; i++; continue;
    }
    if (c === '"' && field === '') { quoted = true; i++; continue; }
    if (c === sep) { row.push(field); field = ''; i++; continue; }
    if (c === '\r' || c === '\n') {
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
      i += c === '\r' && src[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    field += c; i++;
  }
  if (field !== '' || row.length) { row.push(field); if (row.length > 1 || row[0] !== '') rows.push(row); }
  return rows;
}

const norm = (h) => String(h).trim().toLowerCase().replace(/[\s_-]+/g, '');

// Синонимы столбцов → поле записи. Первый найденный выигрывает.
const COLUMNS = {
  title: ['name', 'title', 'account', 'service', 'item', 'название', 'имя'],
  url: ['loginuri', 'url', 'website', 'web site', 'uri', 'urls', 'login url', 'адрес', 'сайт'],
  username: ['loginusername', 'username', 'login', 'user', 'email', 'user name', 'логин', 'пользователь'],
  password: ['loginpassword', 'password', 'pass', 'пароль'],
  notes: ['notes', 'note', 'comments', 'extra', 'заметки', 'заметка'],
  totp: ['logintotp', 'otpauth', 'totp', 'otp', 'one-time password', 'onetimepassword', '2fa'],
  folder: ['folder', 'group', 'category', 'папка', 'группа'],
  tags: ['tags', 'labels', 'метки', 'теги'],
  favorite: ['favorite', 'favourite', 'fav', 'starred', 'избранное'],
  fields: ['fields'],
  type: ['type'],
  archived: ['archived'],
};

export function detectFormat(header) {
  const h = header.map(norm);
  const has = (...names) => names.every((n) => h.includes(norm(n)));
  if (has('login_uri', 'login_username', 'login_password')) return 'bitwarden';
  if (has('httpRealm', 'formActionOrigin', 'guid')) return 'firefox';
  if (has('Title', 'Url', 'Username', 'Password', 'OTPAuth') && has('Favorite')) return '1password';
  if (has('Title', 'URL', 'Username', 'Password', 'OTPAuth')) return 'safari';
  if (has('name', 'url', 'username', 'password') && h.length <= 5) return 'chrome';
  if (has('Group', 'Title', 'Username', 'Password')) return 'keepassxc';
  if (has('title', 'username', 'password', 'totp', 'tags')) return 'passwords';
  return 'generic';
}

const truthy = (v) => /^(1|true|yes|y|да|\*)$/i.test(String(v || '').trim());

function hostTitle(url) {
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`);
    return u.hostname.replace(/^www\./, '');
  } catch { return ''; }
}

/** Bitwarden: «name: value» по строкам. */
function parseBitwardenFields(text) {
  return String(text || '').split(/\r?\n/).map((line) => {
    const at = line.indexOf(': ');
    if (at < 0) return line.trim() ? { name: line.trim(), value: '', hidden: false } : null;
    return { name: line.slice(0, at).trim(), value: line.slice(at + 2), hidden: false };
  }).filter(Boolean);
}

/**
 * CSV → { format, entries, skipped }. Записи — без id/дат: их ставит хранилище.
 * Строки без пароля, логина и адреса — пропуск (у Bitwarden так выглядят карты и
 * заметки — заметки берём: в них может быть нужное).
 */
export function importCSV(text) {
  const rows = parseCSV(text);
  if (rows.length < 2) return { format: null, entries: [], skipped: 0 };
  const [header, ...body] = rows;
  const format = detectFormat(header);
  const h = header.map(norm);
  const col = {};
  for (const [field, names] of Object.entries(COLUMNS)) {
    for (const name of names) {
      const i = h.indexOf(norm(name));
      if (i >= 0) { col[field] = i; break; }
    }
  }
  // KeePassXC: «Title» и «Group» — но «Group» там путь «Root/Почта».
  const entries = [];
  let skipped = 0;
  for (const row of body) {
    const get = (field) => (col[field] == null ? '' : String(row[col[field]] ?? '').trim());
    const type = get('type').toLowerCase();
    if (format === 'bitwarden' && type && type !== 'login' && type !== 'note') { skipped++; continue; }
    if (truthy(get('archived'))) { skipped++; continue; }
    const rawUrl = get('url');
    const urls = rawUrl ? rawUrl.split(/\n|,(?=\s*(?:[a-z][a-z0-9+.-]*:\/\/|[\w-]+\.[a-z]))/i).map((u) => u.trim()).filter(Boolean) : [];
    // Firefox: chrome://FirefoxAccounts — служебная запись самого браузера.
    if (format === 'firefox' && urls[0]?.startsWith('chrome://')) { skipped++; continue; }
    const password = col.password == null ? '' : String(row[col.password] ?? '');
    const username = get('username');
    const notes = col.notes == null ? '' : String(row[col.notes] ?? '').replace(/\r\n/g, '\n').trim();
    if (!password && !username && !urls.length && !notes) { skipped++; continue; }
    let folder = get('folder');
    if (format === 'keepassxc') folder = folder.replace(/^Root\/?/, '');
    const tags = get('tags') ? get('tags').split(/[,;]\s*/).map((t) => t.trim()).filter(Boolean) : [];
    entries.push({
      title: get('title') || hostTitle(urls[0] || '') || username || 'Untitled',
      username,
      password,
      urls,
      notes,
      totp: get('totp'),
      folder,
      tags,
      favorite: truthy(get('favorite')),
      fields: format === 'bitwarden' ? parseBitwardenFields(get('fields')) : [],
    });
  }
  return { format, entries, skipped };
}

const quote = (v) => {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Открытый CSV — формат, который снова прочтёт importCSV и почти любой менеджер. */
export function exportCSV(entries) {
  const head = ['title', 'username', 'password', 'url', 'notes', 'totp', 'folder', 'tags', 'favorite'];
  const lines = [head.join(',')];
  for (const e of entries) {
    lines.push([e.title, e.username, e.password, (e.urls || []).join(', '), e.notes, e.totp, e.folder, (e.tags || []).join(', '), e.favorite ? 'true' : '']
      .map(quote).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}
