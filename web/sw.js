/* «Ход» service worker (web build only). Generated from web/sw.js by vite.config.ts at build time.
 * Caches:
 * - khod-shell-<version>: index, hashed JS/CSS, fonts, icons — precached on install, one per deploy;
 * - khod-engine-<hash of the engine files>: engine worker, loader and the 7 MB wasm — fetched on install (so the
 *   engine works offline after the *first* visit), kept across deploys while the engine is unchanged, replaced
 *   when a new engine ships (even under the same file names);
 * - khod-runtime-<version>: anything else same-origin fetched while this version is active; dropped on update.
 * Navigations: network first; only the app's own index.html (scope root / index.html, text/html) becomes the
 * offline shell. Everything else same-origin: cache first. A new version waits until every tab of the old one is
 * closed (no mixed versions); on activate every cache of older versions is deleted. */
const VERSION = '__VERSION__';
const ENGINE_VERSION = '__ENGINE_VERSION__';
const SHELL = 'khod-shell-' + VERSION;
const ENGINE = 'khod-engine-' + ENGINE_VERSION;
const RUNTIME = 'khod-runtime-' + VERSION;
const PRECACHE = __PRECACHE__;
const ENGINE_FILES = __ENGINE_FILES__;
const OWN = [SHELL, ENGINE, RUNTIME];

function scopeUrl(path) {
  return new URL(path, self.registration.scope).href;
}

/** fill the engine cache with whatever it lacks (idempotent; revalidates against the server) */
async function warmEngine() {
  const c = await caches.open(ENGINE);
  for (const f of ENGINE_FILES) {
    const url = scopeUrl(f);
    if (await c.match(url)) continue;
    const res = await fetch(new Request(url, { cache: 'no-cache' }));
    if (!res.ok) throw new Error(`engine file ${f}: HTTP ${res.status}`);
    await c.put(url, res);
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const c = await caches.open(SHELL);
      await c.addAll(PRECACHE.map((u) => new Request(u, { cache: 'reload' })));
      // not fatal: if the wasm cannot be fetched now, it is cached on first use (fetch handler) or on activate
      await warmEngine().catch((err) => console.info('engine not cached on install', err));
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // old shells, old engines, runtime entries of older versions (their hashed assets are garbage now)
      for (const k of await caches.keys()) if (k.startsWith('khod-') && !OWN.includes(k)) await caches.delete(k);
      await warmEngine().catch(() => {});
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'skipWaiting') self.skipWaiting();
});

/** the request is the app's start page (what the offline shell must be) */
function isShellUrl(url) {
  const path = url.origin + url.pathname;
  return path === scopeUrl('./') || path === scopeUrl('index.html');
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // never touched: other origins (PeerJS signalling, MQTT brokers of the relay) and anything that is not plain
  // http(s). WebSocket connections (ws:/wss:) never reach a service worker's fetch handler anyway.
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return;
  if (url.origin !== self.location.origin) return;
  if (req.headers.get('upgrade')) return;
  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const res = await fetch(req);
          const html = /^text\/html\b/i.test(res.headers.get('content-type') || '');
          if (res.ok && res.type === 'basic' && html && isShellUrl(url)) {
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
        const engine = ENGINE_FILES.some((f) => scopeUrl(f) === url.origin + url.pathname);
        const c = await caches.open(engine ? ENGINE : RUNTIME);
        await c.put(engine ? url.origin + url.pathname : req, res.clone());
      }
      return res;
    })(),
  );
});

// ---------------------------------------------------------------- invitations from friends (round 7)
// The page shows a notification only while its tab is hidden (src/social.ts). «Принять» or a click on the
// notification focuses (or opens) the app and tells the page to accept; «Отклонить» tells it without focusing.
// The page itself holds the invitation (there is no push server): a closed tab cannot answer.
async function onInviteNotification(notification, action) {
  notification.close();
  const id = notification.data && typeof notification.data.inviteId === 'string' ? notification.data.inviteId : null;
  const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const scope = self.registration.scope;
  const tab = all.find((c) => c.url.startsWith(scope)) || null;
  if (action === 'decline') {
    if (tab && id) tab.postMessage({ type: 'invite-decline', id });
    return;
  }
  if (tab) {
    await tab.focus().catch(() => {});
    if (id) tab.postMessage({ type: 'invite-accept', id });
  } else await self.clients.openWindow(scope).catch(() => {});
}
self.addEventListener('notificationclick', (event) => {
  event.waitUntil(onInviteNotification(event.notification, event.action));
});
// test hook (e2e): simulate a click on the notification with this tag
self.__khodNotificationClick = async (tag, action) => {
  const list = await self.registration.getNotifications({ tag });
  for (const n of list) await onInviteNotification(n, action);
  return list.length;
};
