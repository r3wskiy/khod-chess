/* «Ход» service worker (web build only). Generated from web/sw.js by vite.config.ts at build time.
 * - app shell (index, hashed JS/CSS, icons, engine worker + loader) is precached on install;
 * - the 7 MB engine .wasm is cached on first use;
 * - navigations: network first, cached shell when offline; everything else same-origin: cache first.
 * A new version waits until every tab of the old one is closed (no mixed versions). */
const VERSION = '__VERSION__';
const SHELL = 'khod-shell-' + VERSION;
const RUNTIME = 'khod-runtime-v1';
const PRECACHE = __PRECACHE__;

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL).then((c) => c.addAll(PRECACHE.map((u) => new Request(u, { cache: 'reload' })))));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const k of await caches.keys()) if (k.startsWith('khod-shell-') && k !== SHELL) await caches.delete(k);
      // drop runtime entries the new shell already has (e.g. old engine files)
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'skipWaiting') self.skipWaiting();
});

function scopeUrl(path) {
  return new URL(path, self.registration.scope).href;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // signalling etc. go straight to the network
  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const res = await fetch(req);
          if (res.ok) {
            const c = await caches.open(SHELL);
            await c.put(scopeUrl('./'), res.clone());
          }
          return res;
        } catch {
          const cached = (await caches.match(scopeUrl('./'))) || (await caches.match(scopeUrl('index.html')));
          return cached || new Response('Нет сети', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
        }
      })(),
    );
    return;
  }
  event.respondWith(
    (async () => {
      const cached = await caches.match(req, { ignoreSearch: true });
      if (cached) return cached;
      const res = await fetch(req);
      if (res.ok && res.type === 'basic') {
        const c = await caches.open(RUNTIME);
        await c.put(req, res.clone());
      }
      return res;
    })(),
  );
});
