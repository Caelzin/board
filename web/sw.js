const SHELL = "board-shell-v45";
const ASSETS = ["/", "/app.js", "/style.css", "/sortable.min.js"];

self.addEventListener("install", event => {
  event.waitUntil(caches.open(SHELL).then(cache => cache.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(
    keys.filter(key => key.startsWith("board-shell-") && key !== SHELL).map(key => caches.delete(key))
  )).then(() => self.clients.claim()));
});

self.addEventListener("fetch", event => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !ASSETS.includes(url.pathname)) return;
  event.respondWith(fetch(event.request).catch(async error => {
    const cached = await (await caches.open(SHELL)).match(url.pathname);
    if (cached) return cached;
    throw error;
  }));
});
