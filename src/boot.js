// До первой отрисовки: метка «внутри Pier» и язык. Отдельным файлом, а не
// inline: CSP магазина пускает только свои скрипты.
(function () {
  var root = document.documentElement;
  // Система — до первой отрисовки: от неё тема (Mac, Windows 11, GNOME). Так же
  // во всех трёх движках Pier: WKWebView, WebView2, WebKitGTK.
  var platform = ((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '').toLowerCase();
  root.dataset.os = /^win/.test(platform) ? 'windows' : /linux|x11|freebsd/.test(platform) ? 'linux' : 'mac';
  // ?os=windows|linux|mac — посмотреть тему другой системы (проверка вёрстки).
  var forced = /[?&]os=(windows|linux|mac)\b/.exec(location.search);
  if (forced) root.dataset.os = forced[1];
  // В окне Pier мост уже на месте (bootstrap.js ставится на document-start):
  // боковая панель уступает место светофорам, карточка «Скачать Pier» уходит.
  if (window.epwa) root.classList.add('in-pier');
  // Русская система — сразу /ru/, если человек сам не выбрал язык переключателем.
  try {
    var chosen = localStorage.getItem('storeLang');
    var wantsRu = (navigator.language || '').toLowerCase().indexOf('ru') === 0;
    if (!chosen && wantsRu && location.pathname === '/') location.replace('/ru/' + location.hash);
  } catch (e) {}
})();
