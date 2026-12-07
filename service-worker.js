const VERSION = "1.30.57";
const scope = self.registration.scope;
const cachePrefix = "matrix-static:" + scope + ":";
const cacheName = cachePrefix + VERSION;
const shell = new URL("index.html", scope).href;
const installedPage = shell + "?v=" + VERSION;
const root = new URL(scope).pathname;
const entry = new URL(shell).pathname;
const assets = new Set([
  ...["app.js", "matrix-cloud.js", "styles.css", "manifest.webmanifest"]
    .map(name => new URL(name + "?v=" + VERSION, scope).href),
  ...["icons/icon-192.png","icons/icon-512.png"].map(name => new URL(name, scope).href)
]);

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await cache.addAll([installedPage, ...assets].map(url => new Request(url, {cache:"reload"})));
    await self.skipWaiting();
  })());
});
self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(cachePrefix) && key !== cacheName) await caches.delete(key);
      // Earlier versions used origin-wide names. Only remove a cache owned wholly by this app.
      if (/^master-trade-system-v1-30-\d+-/.test(key)) {
        const requests = await (await caches.open(key)).keys();
        if (requests.length && requests.every(r => r.url.startsWith(scope))) await caches.delete(key);
      }
    }
    await self.clients.claim();
  })());
});
self.addEventListener("message", event => {
  if (event.data === "matrix-private-cache-check") event.ports[0]?.postMessage("static-only-v1");
});
async function loadPage() {
  // The online page links to its own version of every script and stylesheet.
  // Keep the matching installed page and assets together for offline use.
  let online;
  try {
    online = await fetch(shell, {cache:"no-store"});
    if (online.ok || online.status < 500) return online;
  } catch { /* Fall back to the installed offline page. */ }
  return (await (await caches.open(cacheName)).match(installedPage)) || online || Response.error();
}
self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  if (request.mode === "navigate" && (url.pathname === root || url.pathname === entry)) {
    event.respondWith(loadPage());
  } else if (assets.has(url.href)) {
    event.respondWith(caches.open(cacheName).then(async cache =>
      (await cache.match(url.href)) || fetch(request)));
  }
});
