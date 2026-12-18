/*
 * Dictionary service worker.
 * Keeps the app itself (page, styles, script, icons) on the device so it
 * opens instantly and works offline. Lookups (under api/) always go to the
 * network and are never stored.
 *
 * Change VERSION whenever you want every device to drop its stored copy.
 */
const VERSION = 'dictionary-v7';

const SHELL = [
  './',
  'styles.css',
  'app.js',
  'manifest.webmanifest',
  'icons/favicon-48.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
  'fonts/source-serif-4-latin-standard-normal.woff2',
  'fonts/source-serif-4-latin-standard-italic.woff2',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(
        names.filter((name) => name.startsWith('dictionary-') && name !== VERSION).map((name) => caches.delete(name)),
      ))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  const scope = new URL(self.registration.scope);
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;

  const path = url.pathname.slice(scope.pathname.length);
  if (path.startsWith('api/')) return;

  // Every page address (with or without ?q=word) is the same single page.
  const target = request.mode === 'navigate' ? new Request(scope.href) : request;
  event.respondWith(cachedThenFresh(target, event));
});

/** Answers from the stored copy straight away and refreshes it in the background. */
async function cachedThenFresh(request, event) {
  const cache = await caches.open(VERSION);
  const cached = await cache.match(request, { ignoreSearch: true });

  const fresh = fetch(request).then((response) => {
    if (response && response.ok && response.type === 'basic') {
      cache.put(request, response.clone());
    }
    return response;
  });

  if (cached) {
    event.waitUntil(fresh.catch(() => {}));
    return cached;
  }
  try {
    return await fresh;
  } catch {
    return (await cache.match(self.registration.scope)) || Response.error();
  }
}
