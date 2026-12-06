// Sailox Panel — service worker.
// App shell (HTML/CSS/JS/ikon) diambil network-first supaya deploy panel
// tidak basi, dengan fallback ke cache bila offline. API (/api/*) tidak
// pernah di-cache — selalu network, supaya status/log selalu segar.
// Naikkan CACHE bila mengubah strategi ini.
const CACHE = 'sailox-panel-v2';

self.addEventListener('install', (e) => {
  e.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // API + non-GET: biarkan network saja, jangan sentuh cache.
  if (url.pathname.startsWith('/api/') || e.request.method !== 'GET') return;
  // Hanya tangani request ke origin panel sendiri.
  if (url.origin !== self.location.origin) return;
  e.respondWith(
    fetch(e.request).then((res) => {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy));
      return res;
    }).catch(() => caches.match(e.request))
  );
});
