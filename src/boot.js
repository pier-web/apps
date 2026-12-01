// До первой отрисовки: метка «внутри Pier» и язык. Отдельным файлом, а не
// inline: CSP магазина пускает только свои скрипты.
(function () {
  var root = document.documentElement;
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
