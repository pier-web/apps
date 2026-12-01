// Данные редактора, взятые из Pier и магазина. Копии, а не загрузка: страница
// живёт под CSP `connect-src 'self'`, а репозитории Pier в браузере нет. Сверять
// при обновлении Pier — источник указан у каждого списка.

/**
 * Разрешения `epwa.permissions` — копия `permissions` из spec/epwa.json Pier
 * (name, consent, summary.en/ru — та же строка, что в диалоге установки).
 * consent: true — Pier ещё и спрашивает человека при первом вызове.
 */
export const PERMISSIONS = [
  { name: 'files', consent: false, en: 'files and folders you choose', ru: 'файлы и папки, которые вы выберете' },
  { name: 'network', consent: true, en: 'direct connections to servers and devices on the network', ru: 'прямые подключения к серверам и устройствам в сети' },
  { name: 'bluetooth', consent: false, en: 'Bluetooth devices you choose', ru: 'Bluetooth-устройства, которые вы выберете' },
  { name: 'usb', consent: false, en: 'USB devices you choose', ru: 'USB-устройства, которые вы выберете' },
  { name: 'hid', consent: false, en: 'HID devices you choose', ru: 'HID-устройства, которые вы выберете' },
  { name: 'serial', consent: false, en: 'serial ports (Arduino and the like) you choose', ru: 'последовательные порты (Arduino и т. п.), которые вы выберете' },
  { name: 'midi', consent: true, en: 'MIDI devices', ru: 'MIDI-устройства' },
  { name: 'notifications', consent: false, en: 'notifications', ru: 'уведомления' },
  { name: 'camera', consent: true, en: 'the camera, with your permission', ru: 'камера — с вашего разрешения' },
  { name: 'microphone', consent: true, en: 'the microphone, with your permission', ru: 'микрофон — с вашего разрешения' },
  { name: 'location', consent: true, en: 'your location, with your permission', ru: 'местоположение — с вашего разрешения' },
  { name: 'clipboard-read', consent: true, en: 'reading the clipboard', ru: 'чтение буфера обмена' },
  { name: 'screen', consent: false, en: 'screen sharing — you pick what to show', ru: 'демонстрация экрана — вы выбираете, что показать' },
  { name: 'printers', consent: true, en: 'printing directly to your printers (labels, receipts)', ru: 'печать напрямую на ваши принтеры (этикетки, чеки)' },
  { name: 'signature', consent: true, en: 'your electronic signature — you confirm each signature with the PIN', ru: 'ваша электронная подпись — каждую подпись вы подтверждаете PIN-кодом' },
];

/**
 * Разрешения, которые принимает сборка магазина — копия KNOWN_PERMISSIONS из
 * build.mjs. Отстаёт от Pier (нет printers и signature): магазин с ними
 * сборку не пройдёт, и редактор честно об этом говорит.
 */
export const STORE_PERMISSIONS = [
  'files', 'network', 'bluetooth', 'usb', 'hid', 'serial', 'midi', 'notifications',
  'camera', 'microphone', 'location', 'clipboard-read', 'screen',
];

/** Категории W3C (https://github.com/w3c/manifest/wiki/Categories) — как CATEGORIES в build.mjs; подписи — из strings.mjs. */
export const CATEGORIES = {
  books: ['Books', 'Книги'], business: ['Business', 'Бизнес'], education: ['Education', 'Обучение'],
  entertainment: ['Entertainment', 'Развлечения'], finance: ['Finance', 'Финансы'], fitness: ['Fitness', 'Фитнес'],
  food: ['Food & Drink', 'Еда и напитки'], games: ['Games', 'Игры'], government: ['Government', 'Госуслуги'],
  health: ['Health', 'Здоровье'], kids: ['Kids', 'Детям'], lifestyle: ['Lifestyle', 'Образ жизни'],
  magazines: ['Magazines', 'Журналы'], medical: ['Medical', 'Медицина'], music: ['Music', 'Музыка'],
  navigation: ['Navigation', 'Навигация'], news: ['News', 'Новости'], personalization: ['Personalization', 'Оформление'],
  photo: ['Photo & Video', 'Фото и видео'], politics: ['Politics', 'Политика'], productivity: ['Productivity', 'Работа'],
  security: ['Security', 'Безопасность'], shopping: ['Shopping', 'Покупки'], social: ['Social', 'Общение'],
  sports: ['Sports', 'Спорт'], travel: ['Travel', 'Путешествия'], utilities: ['Utilities', 'Утилиты'], weather: ['Weather', 'Погода'],
};

/** Распространённые языки для «Добавить язык»; названия даёт Intl.DisplayNames. */
export const COMMON_LANGUAGES = [
  'en', 'en-US', 'en-GB', 'ru', 'uk', 'be', 'kk', 'uz', 'az', 'hy', 'ka',
  'de', 'fr', 'es', 'es-419', 'pt', 'pt-BR', 'it', 'nl', 'pl', 'cs', 'sk', 'sl', 'hr', 'sr', 'bg', 'ro', 'hu',
  'el', 'sv', 'nb', 'da', 'fi', 'et', 'lv', 'lt', 'tr', 'he', 'ar', 'fa', 'hi', 'bn', 'th', 'vi', 'id', 'ms',
  'ja', 'ko', 'zh-Hans', 'zh-Hant',
];

export const DISPLAY_MODES = ['standalone', 'fullscreen', 'minimal-ui', 'browser'];
export const DISPLAY_OVERRIDES = ['window-controls-overlay', 'tabbed', 'standalone', 'minimal-ui', 'fullscreen', 'browser'];
export const ORIENTATIONS = ['any', 'natural', 'landscape', 'landscape-primary', 'landscape-secondary', 'portrait', 'portrait-primary', 'portrait-secondary'];
export const ICON_TYPES = ['image/png', 'image/svg+xml', 'image/webp', 'image/jpeg', 'image/x-icon'];
export const PURPOSES = ['any', 'maskable', 'monochrome'];
