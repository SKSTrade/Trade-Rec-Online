const CACHE_NAME = "master-trade-system-v1-30-55-cloud";
const ASSETS = ["./", "./index.html", "./styles.css", "./app.js", "./matrix-cloud.js",
  "./manifest.webmanifest", "./icons/icon-192.png", "./icons/icon-512.png"];
const urls = new Set(ASSETS.map(path => new URL(path, self.registration.scope).href));

self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith("master-trade-system-") && key !== CACHE_NAME)
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});
self.addEventListener("message", event => {
  if (event.data === "matrix-private-cache-check") event.ports[0]?.postMessage("static-only-v1");
});
self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (event.request.mode === "navigate") url.search = "";
  if (!urls.has(url.href)) return;
  event.respondWith(caches.open(CACHE_NAME).then(async cache =>
    (await cache.match(url.href)) || fetch(event.request)));
});
