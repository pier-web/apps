// Офлайн-запуск Packplace: склад без интернета должен открывать рабочее место
// (ТЗ 8.2). В кэше — только файлы приложения; данные смены живут в личной
// папке Pier или в IndexedDB, через воркер они не ходят.
// Страница сама кладёт в кэш то, что загрузила (app.js, setupOffline), —
// воркеру не нужно знать имена файлов с метками ?v=, которые ставит сборка.
const CACHE = 'packplace-v1';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.ok) (await caches.open(CACHE)).put(new URL('./', self.registration.scope).href, response.clone());
        return response;
      } catch {
        return (await caches.match(new URL('./', self.registration.scope).href)) || Response.error();
      }
    })());
    return;
  }

  event.respondWith((async () => {
    const cached = await caches.match(request);
    if (cached && url.searchParams.has('v')) return cached;
    try {
      const response = await fetch(request);
      if (response.ok && url.searchParams.has('v')) (await caches.open(CACHE)).put(request, response.clone());
      return response;
    } catch {
      return cached || Response.error();
    }
  })());
});
