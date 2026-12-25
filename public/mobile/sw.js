// Swarm IDE 1.4 and earlier kept a copy of the phone page in the browser and showed that copy first,
// also after the computer had a newer one. The page is of no use without the computer it comes from,
// so there is nothing to keep: this removes the copies, and itself, and loads the page again.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  await Promise.all((await caches.keys()).map((key) => caches.delete(key)));
  await self.registration.unregister();
  for (const page of await self.clients.matchAll({ type: 'window' })) page.navigate(page.url);
})()));
