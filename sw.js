/* Zero-dependency offline-first Service Worker for Winter 2027 Workbench PWA.
 * Network-first for static shell assets; never caches or intercepts /api/* or cross-origin requests.
 */
const CACHE_PREFIX = "winter-2027-workbench-";
const CACHE_NAME = CACHE_PREFIX + "v11";
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./src/styles.css",
  "./src/plans/route-b-140h.js",
  "./src/data.js",
  "./src/store.js",
  "./src/app.js",
  "./src/manifest.json",
  "./src/icon-192.png",
  "./src/icon-512.png",
  "./src/favicon.ico",
  "./src/assets/bg/qinglv.webp",
  "./src/assets/bg/moye.webp",
  "./src/assets/bg/xuanzhi.webp"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes("/api/") || url.pathname.includes("/data/")) return;
  if (/\.(plan|study-backup)\.json$/i.test(url.pathname)) return;

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && res.type === "basic") {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req).then((hit) => hit || (req.mode === "navigate" ? caches.match("./index.html") : undefined)))
  );
});
