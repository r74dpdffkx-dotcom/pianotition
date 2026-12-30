const CACHE_STATIC = 'pianotition-static-v1';
const CACHE_DATA = 'pianotition-data-v1';

const scopeUrl = self.registration.scope;
const resolveScope = (rel) => new URL(rel, scopeUrl).toString();

const PRECACHE_URLS = [
  resolveScope('./'),
  resolveScope('./manifest.webmanifest'),
  resolveScope('./fonts/Bravura.woff2'),
  resolveScope('./icons/icon-192.png'),
  resolveScope('./icons/icon-512.png'),
  resolveScope('./icons/apple-touch-icon-180.png'),
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_STATIC).then((cache) =>
      Promise.all(
        PRECACHE_URLS.map((u) =>
          fetch(u)
            .then((resp) => {
              if (resp.ok && resp.status === 200) return cache.put(u, resp);
              return undefined;
            })
            .catch(() => undefined)
        )
      )
    )
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== CACHE_STATIC && k !== CACHE_DATA)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  const isPack =
    url.pathname.includes('/data/packs/') || url.pathname.includes('/api/scores/');
  if (isPack) {
    event.respondWith(
      caches.open(CACHE_DATA).then(async (cache) => {
        const hit = await cache.match(request);
        if (hit) return hit;
        const resp = await fetch(request);
        if (resp.ok && resp.status === 200) cache.put(request, resp.clone());
        return resp;
      })
    );
    return;
  }

  const isCatalogOrIndex =
    url.pathname.endsWith('/data/catalog.json.gz') ||
    url.pathname.endsWith('/data/scores.idx.json') ||
    url.pathname.endsWith('/api/catalog');
  if (isCatalogOrIndex) {
    event.respondWith(
      caches.open(CACHE_STATIC).then(async (cache) => {
        const hit = await cache.match(request);
        const netPromise = fetch(request)
          .then((resp) => {
            if (resp.ok && resp.status === 200) cache.put(request, resp.clone());
            return resp;
          })
          .catch(() => hit);
        return hit || netPromise;
      })
    );
    return;
  }

  if (url.pathname.includes('/api/')) return;

  if (
    request.mode === 'navigate' ||
    url.pathname.endsWith('/') ||
    url.pathname.endsWith('.html')
  ) {
    const rootKey = resolveScope('./');
    event.respondWith(
      fetch(request)
        .then((resp) => {
          if (resp.ok && resp.status === 200) {
            const copy = resp.clone();
            caches.open(CACHE_STATIC).then((cache) => cache.put(rootKey, copy));
          }
          return resp;
        })
        .catch(async () => (await caches.match(rootKey)) || new Response('Hors ligne', { status: 503 }))
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((hit) => {
      if (hit) return hit;
      return fetch(request)
        .then((resp) => {
          if (
            resp.ok &&
            resp.status === 200 &&
            (url.pathname.includes('/assets/') ||
              url.pathname.includes('/fonts/') ||
              url.pathname.includes('/icons/'))
          ) {
            const copy = resp.clone();
            caches.open(CACHE_STATIC).then((cache) => cache.put(request, copy));
          }
          return resp;
        })
        .catch(() => new Response('Hors ligne', { status: 503 }));
    })
  );
});
