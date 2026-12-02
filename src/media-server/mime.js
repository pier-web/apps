// Типы файлов медиатеки: расширение → вид (видео, музыка, фото), MIME, класс UPnP
// и профиль DLNA. Без DOM — проверяется в test/media-server.test.mjs.
//
// Профиль DLNA.ORG_PN указан только там, где он однозначен по расширению (MP3,
// JPEG, PNG, LPCM). У MP4/MKV профиль зависит от кодеков внутри файла, а без
// разбора контейнера мы их не знаем: неверный PN хуже отсутствующего — часть
// телевизоров по нему отказывается играть файл, который на деле умеет. Так же
// поступают MiniDLNA и Serviio, пока не прочитали файл.

/** @typedef {'video' | 'audio' | 'image'} MediaKind */

const TYPES = {
  // Видео
  mp4: ['video', 'video/mp4'],
  m4v: ['video', 'video/mp4'],
  mov: ['video', 'video/quicktime'],
  mkv: ['video', 'video/x-matroska'],
  webm: ['video', 'video/webm'],
  avi: ['video', 'video/x-msvideo'],
  divx: ['video', 'video/x-msvideo'],
  wmv: ['video', 'video/x-ms-wmv'],
  asf: ['video', 'video/x-ms-asf'],
  mpg: ['video', 'video/mpeg'],
  mpeg: ['video', 'video/mpeg'],
  vob: ['video', 'video/mpeg'],
  ts: ['video', 'video/mp2t'],
  m2ts: ['video', 'video/mp2t'],
  mts: ['video', 'video/mp2t'],
  flv: ['video', 'video/x-flv'],
  '3gp': ['video', 'video/3gpp'],
  ogv: ['video', 'video/ogg'],
  // Музыка
  mp3: ['audio', 'audio/mpeg', 'MP3'],
  m4a: ['audio', 'audio/mp4'],
  aac: ['audio', 'audio/aac'],
  flac: ['audio', 'audio/flac'],
  wav: ['audio', 'audio/wav'],
  aif: ['audio', 'audio/aiff'],
  aiff: ['audio', 'audio/aiff'],
  ogg: ['audio', 'audio/ogg'],
  oga: ['audio', 'audio/ogg'],
  opus: ['audio', 'audio/ogg'],
  wma: ['audio', 'audio/x-ms-wma', 'WMABASE'],
  mka: ['audio', 'audio/x-matroska'],
  ape: ['audio', 'audio/x-ape'],
  dsf: ['audio', 'audio/x-dsf'],
  // Фото
  jpg: ['image', 'image/jpeg', 'JPEG_LRG'],
  jpeg: ['image', 'image/jpeg', 'JPEG_LRG'],
  png: ['image', 'image/png', 'PNG_LRG'],
  gif: ['image', 'image/gif', 'GIF_LRG'],
  bmp: ['image', 'image/bmp'],
  webp: ['image', 'image/webp'],
  heic: ['image', 'image/heic'],
  heif: ['image', 'image/heif'],
  tif: ['image', 'image/tiff'],
  tiff: ['image', 'image/tiff'],
};

/** Субтитры рядом с видео (film.mkv + film.srt) — для Samsung и LG. */
export const SUBTITLE_EXT = new Set(['srt']);

export const UPNP_CLASS = {
  video: 'object.item.videoItem',
  audio: 'object.item.audioItem.musicTrack',
  image: 'object.item.imageItem.photo',
};

/** Расширение в нижнем регистре без точки; у «.hidden» и «README» — ''. */
export function extOf(name) {
  const dot = String(name).lastIndexOf('.');
  return dot > 0 ? String(name).slice(dot + 1).toLowerCase() : '';
}

/** Имя без расширения — название записи на экране телевизора. */
export function titleOf(name) {
  const dot = String(name).lastIndexOf('.');
  return dot > 0 ? String(name).slice(0, dot) : String(name);
}

/** Вид файла по имени: { kind, mime, pn } или null, если это не медиа. */
export function classify(name) {
  const type = TYPES[extOf(name)];
  if (!type) return null;
  const [kind, mime, pn = null] = type;
  return { kind, mime, pn };
}

/**
 * MIME для конкретного клиента. Телевизоры Samsung не узнают официальные типы
 * Matroska и AVI и ждут свои (video/x-mkv, video/x-avi) — иначе файла «нет».
 */
export function mimeFor(name, userAgent = '') {
  const info = classify(name);
  if (!info) return 'application/octet-stream';
  if (/samsung|tizen|sec_hhp/i.test(userAgent)) {
    if (info.mime === 'video/x-matroska') return 'video/x-mkv';
    if (info.mime === 'video/x-msvideo') return 'video/x-avi';
  }
  return info.mime;
}

// Флаги DLNA (DLNA Guidelines, 7.4.1.3.24): у потоков — потоковый режим передачи,
// фоновый, «пауза держит соединение» и DLNA 1.5; у фото — интерактивный режим.
export const FLAGS_STREAM = '01700000000000000000000000000000';
export const FLAGS_IMAGE = '00D00000000000000000000000000000';

/**
 * Четвёртое поле protocolInfo и значение заголовка contentFeatures.dlna.org.
 * OP=01 — перемотка по байтам (Range), времени (TimeSeekRange) у нас нет;
 * CI=0 — файл отдаётся как есть, без перекодирования.
 */
export function dlnaFeatures({ kind, pn }) {
  const parts = [];
  if (pn) parts.push(`DLNA.ORG_PN=${pn}`);
  parts.push('DLNA.ORG_OP=01', 'DLNA.ORG_CI=0', `DLNA.ORG_FLAGS=${kind === 'image' ? FLAGS_IMAGE : FLAGS_STREAM}`);
  return parts.join(';');
}

/** res@protocolInfo: http-get:*:<mime>:<features>. */
export function protocolInfo(name, userAgent = '') {
  const info = classify(name);
  if (!info) return `http-get:*:application/octet-stream:*`;
  return `http-get:*:${mimeFor(name, userAgent)}:${dlnaFeatures(info)}`;
}

/** Всё, что сервер умеет отдавать, — для ConnectionManager.GetProtocolInfo (Source). */
export function sourceProtocols() {
  const seen = new Set();
  const out = [];
  for (const [ext, [kind, mime, pn]] of Object.entries(TYPES)) {
    const value = `http-get:*:${mime}:${dlnaFeatures({ kind, pn })}`;
    if (!seen.has(value)) { seen.add(value); out.push(value); }
    if (ext === 'mkv') out.push(`http-get:*:video/x-mkv:${dlnaFeatures({ kind })}`);
    if (ext === 'avi') out.push(`http-get:*:video/x-avi:${dlnaFeatures({ kind })}`);
  }
  out.push('http-get:*:text/srt:*');
  return out;
}
