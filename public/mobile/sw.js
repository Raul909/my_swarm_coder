// Swarm IDE — Service Worker (App Shell Cache)
// v2: the shell no longer names CDN files (the Content-Security-Policy blocks them, and one
// failed entry fails the install); the new name drops a phone's old cached shell.
const CACHE_NAME = 'swarm-dispatch-v2';
const SHELL = [
  '/mobile/',
  '/mobile/mobile.css',
  '/mobile/mobile.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE_NAME).then(c => c.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(
      keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))
    ))
  );
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // API calls: network-only
  if (url.pathname.startsWith('/api/')) return;
  // App shell: cache-first
  e.respondWith(
    caches.match(e.request).then(cached => cached || fetch(e.request))
  );
});

// Push notifications
self.addEventListener('push', (e) => {
  const data = e.data ? e.data.json() : { title: 'Swarm IDE', body: 'Task completed' };
  e.waitUntil(
    self.registration.showNotification(data.title || 'Swarm IDE', {
      body: data.body || '',
      icon: '/mobile/manifest.json',
      badge: '/mobile/manifest.json',
      tag: 'swarm-task',
    })
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(clients.openWindow('/mobile/'));
});
