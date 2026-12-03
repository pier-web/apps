// Pier Store — интерфейс приложения: боковая панель (поиск, обзор, категории,
// «Добавить приложение») и вид справа. Маршрут — в адресе (#/, #/category/<id>,
// #/app/<slug>, #/developers), так что «назад» в окне и прямые ссылки работают.
// Установка — штатная ссылка epwa://launch (pier-launch.js): Pier сам покажет
// диалог с разрешениями, у магазина никаких особых прав нет.
import { launchApp, canInstallApp } from './pier-launch.js';

const data = JSON.parse(document.getElementById('store-data').textContent);
const { ui, apps, root } = data;
const lang = data.lang;
const inPier = !!window.epwa;
const installable = inPier || canInstallApp();
const bySlug = new Map(apps.map((app) => [app.slug, app]));
const content = document.getElementById('content');
const search = document.getElementById('search');

// ---------- Мелочи ----------
function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (value !== false && value != null) node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children);
  return node;
}
const svg = (paths) => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  node.setAttribute('viewBox', '0 0 20 20');
  node.setAttribute('aria-hidden', 'true');
  node.innerHTML = paths;
  return node;
};
const ICONS = {
  discover: '<path d="M10 2.5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15Z" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="m12.9 7.1-1.7 4.1-4.1 1.7 1.7-4.1 4.1-1.7Z" fill="currentColor"/>',
  developers: '<path d="m7 6-4 4 4 4M13 6l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',
  music: '<path d="M8 15.5V5l8-1.8v10.3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><circle cx="6" cy="15.5" r="2" fill="currentColor"/><circle cx="14" cy="13.5" r="2" fill="currentColor"/>',
  communication: '<path d="M4 5.5h12a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H9l-3.5 3v-3H4a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>',
  productivity: '<rect x="3" y="3" width="14" height="14" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="m6.5 10 2.3 2.3L13.5 7.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
  business: '<rect x="3" y="6" width="14" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M7.5 6V4.5h5V6" fill="none" stroke="currentColor" stroke-width="1.6"/>',
  media: '<rect x="3" y="4.5" width="14" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="7.5" cy="8.5" r="1.4" fill="currentColor"/><path d="m4 14 4-3.5 3 2.5 2-1.5 3 2.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>',
  developer: '<rect x="2.5" y="4" width="15" height="12" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="m6 8.5 2 1.7-2 1.8M10 12.5h4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
  utilities: '<path d="M12.5 3.5a3.5 3.5 0 0 0-3.3 4.7L4 13.4 6.6 16l5.2-5.2a3.5 3.5 0 0 0 4.7-3.3l-2 2-2.3-.4-.4-2.3 2-2Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>',
  education: '<path d="m2.5 7.5 7.5-3.5 7.5 3.5-7.5 3.5-7.5-3.5Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M5.5 9v4c1.3 1.3 2.8 2 4.5 2s3.2-.7 4.5-2V9" fill="none" stroke="currentColor" stroke-width="1.6"/>',
  finance: '<rect x="2.5" y="5" width="15" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M2.5 8.5h15" stroke="currentColor" stroke-width="1.6"/>',
  games: '<path d="M6 7h8a3.5 3.5 0 0 1 3.4 4.4l-.6 2.3a1.8 1.8 0 0 1-3 .8L12 13H8l-1.8 1.5a1.8 1.8 0 0 1-3-.8l-.6-2.3A3.5 3.5 0 0 1 6 7Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>',
  entertainment: '<path d="M3 6.5a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v2a1.5 1.5 0 0 0 0 3v2a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-2a1.5 1.5 0 0 0 0-3v-2Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M12 5.5v9" stroke="currentColor" stroke-width="1.4" stroke-dasharray="1.5 1.5"/>',
  social: '<circle cx="7.5" cy="7" r="2.5" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="13.5" cy="8" r="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M3 16c.6-2.6 2.3-4 4.5-4s3.9 1.4 4.5 4M12.5 12.2c2-.4 3.8.8 4.5 3.3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
  photo: '<path d="M3 7.5a1.5 1.5 0 0 1 1.5-1.5h2l1.2-1.8h4.6L13.5 6h2A1.5 1.5 0 0 1 17 7.5v7a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5v-7Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><circle cx="10" cy="10.8" r="2.6" fill="none" stroke="currentColor" stroke-width="1.6"/>',
  security: '<path d="M10 2.8 16 5v4.5c0 3.7-2.5 6.4-6 7.7-3.5-1.3-6-4-6-7.7V5l6-2.2Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>',
  kids: '<ellipse cx="10" cy="7.5" rx="4.5" ry="5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M10 12.5 9 14h2l-1-1.5Zm0 1.5c0 1.5-1.5 2-1.5 3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
  personalization: '<path d="M4 6h12M4 14h12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/><circle cx="7.5" cy="6" r="1.8" fill="currentColor"/><circle cx="12.5" cy="14" r="1.8" fill="currentColor"/>',
  other: '<rect x="3.5" y="3.5" width="5" height="5" rx="1.4" fill="none" stroke="currentColor" stroke-width="1.6"/><rect x="11.5" y="3.5" width="5" height="5" rx="1.4" fill="none" stroke="currentColor" stroke-width="1.6"/><rect x="3.5" y="11.5" width="5" height="5" rx="1.4" fill="none" stroke="currentColor" stroke-width="1.6"/><rect x="11.5" y="11.5" width="5" height="5" rx="1.4" fill="none" stroke="currentColor" stroke-width="1.6"/>',
};
// У каждой категории своя картинка: рядом в боковой панели две одинаковые читаются как ошибка.
const icon = (app) => root + app.icon;
const describe = (app) => app.description[lang] || app.description.default || '';
const nameOf = (app) => app.names[lang] || app.name;
const host = (app) => new URL(app.origin).host;
const category = (id) => data.categories[id] || id;
// Формы слов: en — [one, other, other]; ru — [один, два-четыре, пять].
function plural(n, words) {
  const d = n % 10, h = n % 100;
  const form = lang === 'ru'
    ? (d === 1 && h !== 11 ? 0 : d >= 2 && d <= 4 && (h < 12 || h > 14) ? 1 : 2)
    : (n === 1 ? 0 : 1);
  return `${n} ${words[form]}`;
}
// Цвет текста на поле приложения: светлый или тёмный по яркости theme_color.
function colors(app) {
  const m = /^#?([0-9a-f]{6})$/i.exec(app.themeColor || '');
  if (!m) return null;
  const n = parseInt(m[1], 16);
  const lin = (c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const l = 0.2126 * lin(n >> 16) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  return { c: '#' + m[1], on: l > 0.45 ? '#1d1d1f' : '#ffffff' };
}

// ---------- «Получить» ----------
/** В Pier — сразу диалог установки; в браузере на Mac — Pier, а нет его —
 *  подсказка скачать; на остальном — просто сайт. */
function getButton(app, { big = false, note = null } = {}) {
  const button = el('button', { class: big ? 'pill pill--big' : 'pill', type: 'button', text: installable ? ui.get : ui.open });
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    event.preventDefault();
    if (!installable) { location.href = app.startURL; return; }
    const say = (text) => { if (note) { note.textContent = text; note.hidden = !text; } };
    button.disabled = true;
    if (inPier) button.textContent = ui.launching;
    const restore = () => { button.disabled = false; button.textContent = ui.get; };
    launchApp({
      manifest: app.manifest,
      onLaunched: () => setTimeout(restore, 1200),
      onMissing: () => { restore(); if (!inPier) say(ui.missing); },
    });
    if (inPier) setTimeout(restore, 2500);
  });
  return button;
}

// ---------- Боковая панель ----------
const usedCategories = [...new Set(apps.flatMap((a) => a.categories))];
function renderNav(current) {
  const item = (href, label, key, count) => el('a', { class: 'navItem', href, 'aria-current': current === key ? 'page' : false }, [
    svg(ICONS[key.replace(/^cat:/, '')] || ICONS.other), el('span', { text: label }), count != null ? el('span', { class: 'count', text: String(count) }) : '',
  ]);
  const nav = document.getElementById('nav');
  nav.replaceChildren(
    item('#/', ui.discover, 'discover'),
    // Одна «Другое» на всех — не навигация: группа появится, когда у манифестов будут categories.
    ...(usedCategories.some((id) => id !== 'other') ? [el('p', { class: 'navGroup', text: ui.categories })] : []),
    ...usedCategories.filter((id) => id !== 'other' || usedCategories.length > 1).map((id) => item(`#/category/${id}`, category(id), `cat:${id}`, apps.filter((a) => a.categories.includes(id)).length)),
    el('p', { class: 'navGroup', text: 'Pier' }),
    item('#/developers', ui.developers, 'developers'),
  );
}
search.placeholder = ui.search;
// Карточка «Скачать Pier» — под ОС посетителя.
const hostOS = document.documentElement.dataset.os;
const pierCard = {
  mac: { title: ui.pierTitle, href: data.pierDownload.mac },
  // x64-установщик работает и на ARM под эмуляцией; родной ARM64 — отдельной ссылкой.
  windows: { title: ui.pierTitleWindows, href: data.pierDownload.windows, alt: [[data.pierDownload.windowsArm, ui.pierArm]] },
  // AppImage — один файл для любого дистрибутива, обновляется сам; пакеты — для своих систем.
  linux: { title: ui.pierTitleLinux, href: data.pierDownload.linux, note: ui.pierLinuxNote,
    alt: [[data.pierDownload.linuxDeb, ui.pierDeb], [data.pierDownload.linuxRpm, ui.pierRpm]] },
}[hostOS];
// Android тоже сообщает «Linux», но Pier для телефона нет.
if (!inPier && pierCard && !/Android/i.test(navigator.userAgent)) {
  document.getElementById('sidebarFoot').append(el('div', { class: 'pierCard' }, [
    el('img', { src: root + 'icon-512.png', alt: '' }),
    el('b', { text: pierCard.title }),
    el('p', { text: ui.pierLine }),
    el('a', { class: 'pill pill--big', href: pierCard.href, text: ui.pierButton }),
    pierCard.note ? el('p', { class: 'pierCard__alt', text: pierCard.note }) : '',
    ...(pierCard.alt || []).map(([href, text]) => el('a', { class: 'pierCard__alt', href, text })),
  ]));
}

// ---------- Виды ----------
function topbar(title, back) {
  const bar = el('div', { class: 'topbar' }, [
    back ? el('button', { class: 'back', type: 'button', onclick: () => (history.length > 1 ? history.back() : (location.hash = '#/')) }, [
      svg('<path d="M12.5 4.5 7 10l5.5 5.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>'), el('span', { text: back }),
    ]) : '',
    el('span', { class: 'topbar__title', text: title }),
  ]);
  return bar;
}

function row(app) {
  return el('a', { class: 'row', href: `#/app/${app.slug}` }, [
    el('img', { src: icon(app), alt: '', width: 64, height: 64, loading: 'lazy' }),
    el('div', {}, [
      el('div', { class: 'row__name', text: nameOf(app) }),
      el('div', { class: 'row__line', text: describe(app) }),
      el('div', { class: 'row__cat', text: app.categories.map(category).join(', ') }),
    ]),
    getButton(app),
  ]);
}

function feature(app) {
  const c = colors(app);
  const card = el('div', { class: 'feature', role: 'link', tabindex: 0, 'aria-label': nameOf(app),
    onclick: () => { location.hash = `#/app/${app.slug}`; },
    onkeydown: (e) => { if (e.key === 'Enter') location.hash = `#/app/${app.slug}`; } }, [
    el('img', { class: 'feature__glow', src: icon(app), alt: '' }),
    el('div', {}, [
      el('div', { class: 'feature__label', text: ui.editorsChoice }),
      el('p', { class: 'feature__name', text: nameOf(app) }),
      el('p', { class: 'feature__line', text: describe(app) }),
      el('div', { class: 'feature__row' }, [getButton(app), el('span', { class: 'feature__host', text: host(app) })]),
    ]),
    el('img', { class: 'feature__icon', src: icon(app), alt: '', width: 184, height: 184 }),
  ]);
  if (c) { card.style.setProperty('--c', c.c); card.style.setProperty('--on', c.on); }
  return card;
}

// Несколько приложений в featured — карусель: по карточке на всю ширину, листание
// свайпом/колесом (scroll-snap), стрелками, точками и клавишами ←/→; сама листается
// раз в 7 с, но стоит, пока на неё навели мышь или фокус, и при reduced motion.
function carousel(list) {
  const track = el('div', { class: 'carousel__track' }, list.map(feature));
  const dots = list.map((app, i) => el('button', {
    class: 'carousel__dot', type: 'button', 'aria-label': nameOf(app),
    onclick: () => go(i),
  }));
  let index = 0;
  const go = (i) => {
    index = (i + list.length) % list.length;
    track.scrollTo({ left: index * track.clientWidth, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  };
  const sync = () => {
    index = Math.round(track.scrollLeft / Math.max(1, track.clientWidth));
    dots.forEach((d, i) => d.setAttribute('aria-current', i === index ? 'true' : 'false'));
  };
  track.addEventListener('scroll', () => requestAnimationFrame(sync), { passive: true });
  const arrow = (dir, label, path) => el('button', {
    class: `carousel__arrow carousel__arrow--${dir < 0 ? 'prev' : 'next'}`, type: 'button', 'aria-label': label,
    onclick: () => go(index + dir),
  }, [svg(path)]);
  const root = el('section', { class: 'carousel', 'aria-roledescription': 'carousel', 'aria-label': ui.editorsChoice,
    onkeydown: (e) => {
      if (e.key === 'ArrowLeft') { e.preventDefault(); go(index - 1); }
      if (e.key === 'ArrowRight') { e.preventDefault(); go(index + 1); }
    } }, [
    track,
    arrow(-1, '←', '<path d="M12.5 4.5 7 10l5.5 5.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'),
    arrow(1, '→', '<path d="M7.5 4.5 13 10l-5.5 5.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'),
    el('div', { class: 'carousel__dots' }, dots),
  ]);
  let paused = false;
  for (const [ev, v] of [['mouseenter', true], ['mouseleave', false], ['focusin', true], ['focusout', false]]) {
    root.addEventListener(ev, () => { paused = v; });
  }
  const timer = setInterval(() => {
    if (!root.isConnected) { clearInterval(timer); return; }
    if (!paused && !document.hidden && !matchMedia('(prefers-reduced-motion: reduce)').matches) go(index + 1);
  }, 7000);
  requestAnimationFrame(sync);
  return root;
}

function shelf(title, list) {
  return [
    el('div', { class: 'shelfHead' }, [el('h2', { text: title }), el('span', { text: plural(list.length, ui.appWords) })]),
    el('div', { class: 'shelf' }, list.map(row)),
  ];
}

function viewDiscover() {
  const featured = apps.filter((a) => a.featured);
  return [topbar(ui.discover), el('div', { class: 'page' }, [
    el('h1', { class: 'pageTitle', text: ui.discover }),
    featured.length > 1 ? carousel(featured) : featured.length ? el('div', { class: 'features' }, featured.map(feature)) : '',
    ...shelf(ui.allApps, apps),
  ])];
}

function viewCategory(id) {
  const list = apps.filter((a) => a.categories.includes(id));
  return [topbar(category(id)), el('div', { class: 'page' }, [
    el('h1', { class: 'pageTitle', text: category(id) }),
    ...(list.length ? shelf(ui.allApps, list) : [el('p', { class: 'empty', text: ui.nothingFound.replace('{q}', category(id)) })]),
  ])];
}

function viewSearch(query) {
  const q = query.toLocaleLowerCase(lang);
  const list = apps.filter((a) => [nameOf(a), describe(a), host(a), ...a.categories.map(category)].some((s) => s.toLocaleLowerCase(lang).includes(q)));
  return [topbar(ui.search), el('div', { class: 'page' }, [
    el('h1', { class: 'pageTitle', text: `“${query}”` }),
    list.length ? el('div', { class: 'shelf' }, list.map(row)) : el('p', { class: 'empty', text: ui.nothingFound.replace('{q}', query) }),
  ])];
}

function viewApp(app) {
  const note = el('p', { class: 'note', hidden: true });
  if (!installable) { note.textContent = ui.webOnly; note.hidden = false; }
  const fact = (label, value, sub) => el('div', { class: 'fact' }, [
    el('div', { class: 'fact__label', text: label }), el('div', { class: 'fact__value', text: value }), sub ? el('div', { class: 'fact__sub', text: sub }) : '',
  ]);
  const perms = app.permissions;
  return [topbar(nameOf(app), ui.discover), el('div', { class: 'page' }, [
    el('div', { class: 'appHead' }, [
      el('img', { class: 'appHead__icon', src: icon(app), alt: '', width: 140, height: 140 }),
      el('div', {}, [
        el('h1', { text: nameOf(app) }),
        el('p', { class: 'appHead__line', text: describe(app) }),
        el('div', { class: 'appHead__row' }, [getButton(app, { big: true, note }), el('a', { href: app.startURL, text: host(app) })]),
        note,
      ]),
    ]),
    el('div', { class: 'facts' }, [
      fact(ui.category, category(app.categories[0]), app.categories.length > 1 ? app.categories.slice(1).map(category).join(', ') : ''),
      fact(ui.access, perms.length ? plural(perms.length, ui.permissionWords) : ui.accessNone),
      fact(ui.website, host(app)),
      fact(ui.runsOn, ui.runsOnValue, 'macOS 14+, Windows 10+, Linux (WebKitGTK 4.1)'),
    ]),
    // Скриншоты сборка уже скачала в shots/; подпись манифеста — в alt, не под картинкой.
    app.screenshots?.length ? el('div', { class: 'shots' }, app.screenshots.map((shot) =>
      el('img', { src: root + shot.src, alt: shot.label || '', loading: 'lazy' }))) : '',
    el('div', { class: 'appBody' }, [
      el('section', {}, [
        el('h2', { text: ui.about }),
        el('p', { text: describe(app) }),
        el('h2', { text: ui.permissions, style: 'margin-top: 28px' }),
        el('p', { text: perms.length ? ui.withPermissions : ui.noPermissions }),
        perms.length ? el('ul', { class: 'permList' }, perms.map((p) => el('li', { text: data.perms[p] || p }))) : '',
      ]),
      el('section', {}, [
        el('h2', { text: ui.information }),
        el('dl', { class: 'infoList' }, [
          el('div', {}, [el('dt', { text: ui.website }), el('dd', {}, [el('a', { href: app.startURL, text: host(app) })])]),
          el('div', {}, [el('dt', { text: ui.category }), el('dd', { text: app.categories.map(category).join(', ') })]),
          el('div', {}, [el('dt', { text: ui.access }), el('dd', { text: perms.length ? perms.map((p) => data.perms[p] || p).join(', ') : ui.accessNone })]),
          el('div', {}, [el('dt', { text: ui.manifest }), el('dd', {}, [el('a', { href: app.manifest, text: new URL(app.manifest).pathname })])]),
        ]),
      ]),
    ]),
  ])];
}

function viewDevelopers() {
  const q = (text) => `<span class="s">"${text}"</span>`;
  const catalog = el('pre', { class: 'code' });
  catalog.innerHTML = `{\n  ${q('apps')}: [\n${apps.map((a) => `    ${q(a.manifest)},`).join('\n')}\n    ${q('https://your.site/manifest.webmanifest')}\n  ]\n}`;
  const manifest = el('pre', { class: 'code' });
  manifest.innerHTML = `{\n  ${q('name')}: ${q('Notes')},\n  ${q('description')}: ${q('Notes that sync between your devices.')},\n  ${q('categories')}: [${q('productivity')}],\n  ${q('translations')}: {\n    ${q('ru')}: { ${q('name')}: ${q('Заметки')}, ${q('description')}: ${q('Заметки, которые синхронизируются между устройствами.')} }\n  }\n}`;
  return [topbar(ui.developers), el('div', { class: 'page' }, [
    el('h1', { class: 'pageTitle', text: ui.devTitle }),
    el('p', { class: 'devLead', text: ui.devLead }),
    el('div', { class: 'devSteps' }, ui.devSteps.map(([title, line], i) => el('div', { class: 'devStep' }, [
      el('b', {}, [el('i', { text: String(i + 1) }), title]), el('p', { text: line }),
    ]))),
    el('h2', { class: 'devCodeTitle', text: 'catalog.json' }), catalog,
    el('h2', { class: 'devCodeTitle', text: 'manifest.webmanifest' }), manifest,
    el('a', { class: 'pill pill--big', href: data.catalogURL, text: ui.devLink, style: 'padding: 0 18px' }),
  ])];
}

// ---------- Маршрут ----------
let query = '';
function route() {
  const hash = location.hash || '#/';
  let view, current = '';
  let m;
  if (query) { view = viewSearch(query); }
  else if ((m = /^#\/app\/([\w-]+)$/.exec(hash)) && bySlug.has(m[1])) { view = viewApp(bySlug.get(m[1])); }
  else if ((m = /^#\/category\/([\w-]+)$/.exec(hash))) { view = viewCategory(m[1]); current = `cat:${m[1]}`; }
  else if (hash === '#/developers') { view = viewDevelopers(); current = 'developers'; }
  else { view = viewDiscover(); current = 'discover'; }
  renderNav(current);
  content.replaceChildren(...view);
  content.scrollTop = 0;
  const bar = content.querySelector('.topbar');
  const onScroll = () => bar && bar.classList.toggle('scrolled', content.scrollTop > 24);
  content.onscroll = onScroll;
  onScroll();
}
window.addEventListener('hashchange', () => { if (query) { query = ''; search.value = ''; } route(); });
search.addEventListener('input', () => { query = search.value.trim(); route(); });
search.addEventListener('keydown', (event) => { if (event.key === 'Escape') { search.value = ''; query = ''; route(); search.blur(); } });
// ⌘F / Ctrl+F — в поиск. В Pier ⌘F сначала забирает системный поиск по странице:
// отдаём его странице (setFindHandling).
if (window.epwa && window.epwa.setFindHandling) Promise.resolve(window.epwa.setFindHandling(true)).catch(() => {});
document.addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') { event.preventDefault(); search.focus(); search.select(); }
});
route();
