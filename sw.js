/* West Cowboy service worker (hand-written).
 * - App shell: cache-first (its file names carry a hash; the cache is versioned per build).
 * - Images (/img/): stale-while-revalidate. They keep their names when replaced (a corrected
 *   banner), so the cached copy is shown at once and checked against the network in background.
 * - /data/*.json: stale-while-revalidate; each cached copy is stamped with the time it was
 *   fetched (header x-wc-fetched-at) so the app can show "dado de DD/MM" when offline.
 * - Other origins (YouTube, Open-Meteo): untouched (network only).
 */
const VERSION = '64e33c2717';
const SHELL_CACHE = 'wc-shell-' + VERSION;
const DATA_CACHE = 'wc-data-v1';
// v1 was cache-first and never renewed: on activate its images are copied here, then it is deleted.
const IMG_CACHE = 'wc-img-v2';
const PRECACHE = ["./","assets/index-BwB4PCig.js","assets/index-AlBi9EeG.css","fonts/rye-400.woff2","fonts/source-sans-3-400.woff2","fonts/source-sans-3-700.woff2","icons/apple-touch-icon.png","icons/icon-192.png","icons/icon-512.png","icons/icon.svg","icons/maskable-512.png","icons/maskable.svg","manifest.webmanifest","robots.txt"];
const DATA_FILES = ["data/auction-media.json","data/auctions.json","data/equines.json","data/lots.json","data/news.json","data/own-auctions.json","data/products.json","data/properties.json","data/quotes.json"];
const MATCH = { ignoreSearch: true, ignoreVary: true };
const SCOPE = self.registration.scope;

function stamp(response, body) {
  const headers = new Headers(response.headers);
  headers.set('x-wc-fetched-at', new Date().toISOString());
  return new Response(body, { status: 200, statusText: 'OK', headers });
}

/** Stores every data file at install, so the app works offline right after the first visit. */
async function warmData() {
  const cache = await caches.open(DATA_CACHE);
  await Promise.all(
    DATA_FILES.map(async (f) => {
      const url = new URL(f, SCOPE).toString();
      try {
        const res = await fetch(url, { cache: 'no-cache' });
        if (res.ok) await cache.put(url, stamp(res, await res.arrayBuffer()));
      } catch {
        /* offline during install: the data will be cached on first use */
      }
    }),
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(PRECACHE.map((p) => new URL(p, SCOPE).toString())))
      .then(() => warmData())
      .then(() => self.skipWaiting()),
  );
});

/**
 * Moves the images of older image caches into the current one, then deletes them. Copies only what
 * the current cache does not have yet: the copied images keep working offline right after an
 * update and are revalidated against the network on their next view (stale-while-revalidate).
 */
async function migrateImages(keys) {
  const old = keys.filter((k) => k.startsWith('wc-img-') && k !== IMG_CACHE);
  if (!old.length) return;
  const target = await caches.open(IMG_CACHE);
  for (const name of old) {
    try {
      const source = await caches.open(name);
      for (const request of await source.keys()) {
        if (await target.match(request, MATCH)) continue;
        const response = await source.match(request, MATCH);
        if (response) await target.put(request, response);
      }
    } catch {
      /* a failed copy only means that image is fetched again */
    }
    await caches.delete(name);
  }
}

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then(async (keys) => {
        await migrateImages(keys);
        await Promise.all(
          keys.filter((k) => k.startsWith('wc-shell-') && k !== SHELL_CACHE).map((k) => caches.delete(k)),
        );
      })
      .then(() => self.clients.claim()),
  );
});

function sameBytes(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

async function notifyClients(message) {
  const all = await self.clients.matchAll({ type: 'window' });
  for (const c of all) c.postMessage(message);
}

async function staleWhileRevalidate(event) {
  const request = event.request;
  const cache = await caches.open(DATA_CACHE);
  const key = request.url.split('?')[0];
  const cached = await cache.match(key, MATCH);
  // Read the cached bytes now: the cached response is handed to the page below and its body is consumed there.
  const cachedBuf = cached ? await cached.clone().arrayBuffer() : null;

  const network = fetch(key, { cache: 'no-cache' })
    .then(async (response) => {
      if (!response.ok) return null;
      const body = await response.clone().arrayBuffer();
      const stamped = stamp(response, body);
      notifyClients({ type: 'net', ok: true });
      let changed = true;
      if (cachedBuf) changed = !sameBytes(cachedBuf, body);
      await cache.put(key, stamped.clone());
      if (cachedBuf && changed) await notifyClients({ type: 'data-updated', url: key });
      return stamped;
    })
    .catch(() => {
      notifyClients({ type: 'net', ok: false });
      return null;
    });

  if (cached) {
    event.waitUntil(network);
    return cached;
  }
  const fresh = await network;
  return (
    fresh ||
    new Response(JSON.stringify({ offline: true }), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    })
  );
}

/** Cached image right away; the network copy replaces it in the cache for the next view. */
async function imageStaleWhileRevalidate(event) {
  const request = event.request;
  const cache = await caches.open(IMG_CACHE);
  const hit = await cache.match(request, MATCH);
  const network = fetch(request, { cache: 'no-cache' })
    .then(async (response) => {
      if (response.ok && response.type === 'basic') await cache.put(request, response.clone());
      return response;
    })
    .catch(() => null);
  if (hit) {
    event.waitUntil(network);
    return hit;
  }
  const fresh = await network;
  return fresh || Response.error();
}

async function cacheFirst(request, cacheName, fallbackUrl) {
  const cache = await caches.open(cacheName);
  const hit = await caches.match(request, MATCH);
  if (hit) return hit;
  try {
    const response = await fetch(request);
    if (response.ok && response.type === 'basic') await cache.put(request, response.clone());
    return response;
  } catch (err) {
    if (fallbackUrl) {
      const fallback = await caches.match(fallbackUrl, MATCH);
      if (fallback) return fallback;
    }
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (!request.url.startsWith(SCOPE)) return;
  const path = request.url.slice(SCOPE.length).split('?')[0];

  if (path.startsWith('data/') && path.endsWith('.json')) {
    event.respondWith(staleWhileRevalidate(event));
    return;
  }
  if (request.mode === 'navigate') {
    event.respondWith(cacheFirst(new URL('./', SCOPE).toString(), SHELL_CACHE, null));
    return;
  }
  if (path.startsWith('img/')) {
    event.respondWith(imageStaleWhileRevalidate(event));
    return;
  }
  event.respondWith(cacheFirst(request, SHELL_CACHE, null));
});
