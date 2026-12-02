// Офлайн-запуск Медиасервера: интерфейс и сервер работают без интернета, им
// нужна только домашняя сеть. В кэше — только файлы приложения (медиафайлы через
// воркер не ходят: их отдаёт Pier прямо с диска в сокет).
// Страница сама кладёт в кэш всё, что загрузила (app.js, setupOffline), —
// воркеру не нужно знать имена файлов с метками ?v=, которые ставит сборка.
// Страница — сначала из сети (свежая версия после выкладки), без сети — из
// кэша; файлы с ?v= неизменны — сразу из кэша.
const CACHE = 'media-server-v1';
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
        if (response.ok) {
          const cache = await caches.open(CACHE);
          await cache.put(new URL('./', self.registration.scope).href, response.clone());
        }
        return response;
      } catch {
        const cached = await caches.match(new URL('./', self.registration.scope).href);
        return cached || Response.error();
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
