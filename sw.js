/* Zero-dependency offline-first Service Worker for Winter 2027 Workbench PWA (R03).
 * Scope+fingerprint partitioned, read-only atomic single-version shell verified by SHA-256 on install.
 * Never caches API, auth, rest, data, cloud, backups, public config, query URLs, or cross-origin requests.
 * Never forces skipWaiting()/clients.claim(); coordinates safe reload via R04.
 */
const SHELL_VERSION = "v16";
const SHELL_FINGERPRINT = "9d4bedd73767dc78";
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./src/styles.css",
  "./src/plans/route-b-140h.js",
  "./src/data.js",
  "./src/store.js",
  "./src/account.js",
  "./src/cloud-sync.js",
  "./src/gamification.js",
  "./src/app.js",
  "./src/manifest.json",
  "./src/icon-192.png",
  "./src/icon-512.png",
  "./src/favicon.ico",
  "./src/assets/bg/qinglv.webp",
  "./src/assets/bg/moye.webp",
  "./src/assets/bg/xuanzhi.webp"
];
const SHELL_DIGESTS = {
  "./index.html": "5679064f713b2d9535e10b5c8bc04879b829bd97a9ff1c25241caed4b30aee5a",
  "./src/styles.css": "1e2d404108f3b6828a484b65c7238b45c8910d441c05f239238f38174262e724",
  "./src/manifest.json": "a60e997a1228ff3e85fb8d076d4cae93714995314fb2d3bfbceb3b9a6a35e855",
  "./src/favicon.ico": "74fdda4a21563223e307ae8dd15612b887204f7bd5e1fc923f31d72bdfac8503",
  "./src/icon-192.png": "17753ef7dd6bdeb0dc825fbaf98e2c59428bb7b941cdad2f1f90b3206cca85c7",
  "./src/icon-512.png": "9092704be0af38f5a3747b53748fd5ba3c2d2a392c07b241f728200942bfc0c9",
  "./src/assets/bg/qinglv.webp": "b5d0b3f674d4c25942c915ac5494f23ad29911739c83617906154fc36c096fcf",
  "./src/assets/bg/moye.webp": "3b7e023b1a12d9108cd07c9d51f896e3845de889e2ec16aaa478268395287df6",
  "./src/assets/bg/xuanzhi.webp": "004a12a679c425e2684fc81b12664f636e60427a6194e026e8c06c81c25a1b13",
  "./src/plans/route-b-140h.js": "252a8736021a1fc9e59ede1adcffc9fd1d03985a3b45ed2bfe4fb14a00e03125",
  "./src/data.js": "b1a8ca10723ab06dc918f6a49427a84cc5006c659e066f84349819400347a5f2",
  "./src/store.js": "b7557520df6b61173b301137d9573b8bb4df8728179e02d01acc2db3c005c3d1",
  "./src/account.js": "6a69184ca53542e21a6a2ffafb93fc52af7d72053fe503c107cc0c0b82b9f84a",
  "./src/cloud-sync.js": "0d4ba16c6f82ce14a84ca88ac92b597284bd4bd3160f85c58debd247d2ca6593",
  "./src/gamification.js": "4480bff710d8c2313af2dfd6c507923d88e53e640f2a53722825678721324e7b",
  "./src/app.js": "79bc38c34e18bfc79e75f41f94da4b4b8791d35e67bb184674f0aabd50e24a97"
};

const TEXT_ASSET_RE = /\.(html|css|js|json)$/i;
const FETCH_TIMEOUT_MS = 5000;

function bytesToHex(buf) {
  const bytes = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function normalizeLfUint8(rawBuf) {
  const src = new Uint8Array(rawBuf);
  let crlfCount = 0;
  for (let i = 0; i < src.length - 1; i++) {
    if (src[i] === 0x0d && src[i + 1] === 0x0a) crlfCount++;
  }
  if (crlfCount === 0) return src;
  const dst = new Uint8Array(src.length - crlfCount);
  let w = 0;
  for (let i = 0; i < src.length; i++) {
    if (src[i] === 0x0d && i + 1 < src.length && src[i + 1] === 0x0a) continue;
    dst[w++] = src[i];
  }
  return dst;
}

async function computeAssetSha256(relPath, rawBuf) {
  const data = TEXT_ASSET_RE.test(relPath) ? normalizeLfUint8(rawBuf) : new Uint8Array(rawBuf);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return bytesToHex(hash);
}

async function getScopePartition() {
  const scopeStr = (self.registration && self.registration.scope) || new URL("./", self.location.href).href;
  const hashBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(scopeStr));
  const scopeTag = bytesToHex(hashBuf).slice(0, 12);
  const scopePrefix = "wb-shell-" + scopeTag + "-";
  const cacheName = scopePrefix + SHELL_VERSION + "-" + SHELL_FINGERPRINT;
  return { scopeStr, scopeTag, scopePrefix, cacheName };
}

function buildPathMaps(scopeStr) {
  const pathToRel = new Map();
  const relToUrl = new Map();
  for (const rel of Object.keys(SHELL_DIGESTS)) {
    const abs = new URL(rel, scopeStr);
    pathToRel.set(abs.pathname, rel);
    relToUrl.set(rel, abs.href);
  }
  const rootUrl = new URL("./", scopeStr);
  const indexUrl = new URL("./index.html", scopeStr);
  const navAllowedPaths = new Set([rootUrl.pathname, indexUrl.pathname]);
  return { pathToRel, relToUrl, rootUrl: rootUrl.href, indexUrl: indexUrl.href, navAllowedPaths };
}

function isExpectedMime(relPath, contentType) {
  const ct = String(contentType || "").toLowerCase();
  if (relPath.endsWith(".html")) return ct.includes("text/html");
  if (relPath.endsWith(".css")) return ct.includes("text/css");
  if (relPath.endsWith(".js")) return ct.includes("javascript");
  if (relPath.endsWith(".json")) return ct.includes("json");
  if (relPath.endsWith(".png")) return ct.includes("image/png");
  if (relPath.endsWith(".webp")) return ct.includes("image/webp");
  if (relPath.endsWith(".ico")) return ct.includes("icon") || ct.includes("image/x-icon") || ct.includes("image/vnd.microsoft.icon") || ct.includes("octet-stream");
  return false;
}

function isExcludedPath(pathname) {
  if (pathname.includes("/api/") || pathname.includes("/auth/") || pathname.includes("/rest/") || pathname.includes("/data/") || pathname.includes("/cloud/")) return true;
  if (/\.(plan|study-backup|cloud-public)\.json$/i.test(pathname) || /(?:workbench-cloud\.public|public-cloud)\.json$/i.test(pathname)) return true;
  if (/\/sw\.js$/i.test(pathname)) return true;
  return false;
}

async function fetchAndVerifyAsset(relPath, absUrl, timeoutMs) {
  const expectedDigest = SHELL_DIGESTS[relPath];
  if (!expectedDigest || !/^[0-9a-f]{64}$/.test(expectedDigest)) {
    throw new Error("Missing expected SHA-256 digest for " + relPath);
  }
  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  let timer = null;
  if (ctrl && timeoutMs > 0) {
    timer = setTimeout(() => ctrl.abort(), timeoutMs);
  }
  try {
    const res = await fetch(absUrl, {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      credentials: "same-origin",
      signal: ctrl ? ctrl.signal : undefined
    });
    if (!res || res.status !== 200 || res.redirected || res.type !== "basic") {
      throw new Error("Invalid status/type for " + relPath);
    }
    const finalUrl = new URL(res.url || absUrl);
    const expUrl = new URL(absUrl);
    if (finalUrl.origin !== self.location.origin || finalUrl.pathname !== expUrl.pathname) {
      throw new Error("URL drift for " + relPath);
    }
    if (!isExpectedMime(relPath, res.headers.get("content-type"))) {
      throw new Error("MIME mismatch for " + relPath);
    }
    const buf = await res.arrayBuffer();
    const actualDigest = await computeAssetSha256(relPath, buf);
    if (actualDigest !== expectedDigest) {
      throw new Error("SHA-256 mismatch for " + relPath);
    }
    const headers = new Headers();
    const ct = res.headers.get("content-type");
    if (ct) headers.set("Content-Type", ct);
    headers.set("X-WB-Shell-Version", SHELL_VERSION + "-" + SHELL_FINGERPRINT);
    return new Response(buf, { status: 200, statusText: "OK", headers });
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const part = await getScopePartition();
    const maps = buildPathMaps(part.scopeStr);
    const verifiedEntries = [];
    // Fetch and verify EVERY single common shell asset atomically before committing cache
    for (const [rel, absUrl] of maps.relToUrl.entries()) {
      const verifiedResp = await fetchAndVerifyAsset(rel, absUrl, 15000);
      verifiedEntries.push([rel, absUrl, verifiedResp]);
    }
    const cache = await caches.open(part.cacheName);
    try {
      for (const [rel, absUrl, resp] of verifiedEntries) {
        await cache.put(absUrl, resp.clone());
        if (rel === "./index.html") {
          await cache.put(maps.rootUrl, resp.clone());
        }
      }
    } catch (err) {
      await caches.delete(part.cacheName).catch(() => {});
      throw err;
    }
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const part = await getScopePartition();
    const keys = await caches.keys();
    // Only delete older shell caches explicitly owned by THIS scopeTag; never touch other scopes or unknown shared caches
    await Promise.all(
      keys
        .filter((k) => k.startsWith(part.scopePrefix) && k !== part.cacheName)
        .map((k) => caches.delete(k))
    );
  })());
});

function buildRecoveryHtmlResponse() {
  const html =
    "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>学习工作台 · 版本修复提示</title></head>" +
    "<body style=\"font-family:system-ui,sans-serif;padding:24px;max-width:520px;margin:40px auto;line-height:1.6;\">" +
    "<h2>当前离线版本静态资源缺失或校验未通过</h2>" +
    "<p>为保护本地学习记录并防止混入旧版脚本，工作台已停止加载不完整的资源包。</p>" +
    "<p>请确认网络连通后关闭本页签并重新打开，原有本地记录不会丢失。</p>" +
    "</body></html>";
  return new Response(html, {
    status: 503,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }
  });
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  if (req.headers && req.headers.has("authorization")) return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (isExcludedPath(url.pathname)) return;

  // Navigation requests: ONLY explicitly allowed app entry paths return clean parameter-free index.html
  if (req.mode === "navigate") {
    event.respondWith((async () => {
      const part = await getScopePartition();
      const maps = buildPathMaps(part.scopeStr);

      // Opening a non-HTML shell asset directly (e.g. ./src/icon-192.png or ./src/app.js) MUST NOT write/return index.html
      if (!maps.navAllowedPaths.has(url.pathname)) {
        const assetRel = url.search === "" ? maps.pathToRel.get(url.pathname) : null;
        if (assetRel) {
          const cache = await caches.open(part.cacheName);
          const cachedAsset = await cache.match(maps.relToUrl.get(assetRel));
          if (cachedAsset) return cachedAsset;
          try {
            const verified = await fetchAndVerifyAsset(assetRel, maps.relToUrl.get(assetRel), FETCH_TIMEOUT_MS);
            await cache.put(maps.relToUrl.get(assetRel), verified.clone()).catch(() => {});
            return verified;
          } catch (_) {
            return new Response("Offline shell asset unavailable", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
          }
        }
        return fetch(req);
      }

      // Allowed navigation entry (scope root or index.html, with or without query string):
      // Serve verified parameter-free index.html from THIS exact versioned cache (never cache query URLs!)
      const cache = await caches.open(part.cacheName);
      const cachedIndex = await cache.match(maps.indexUrl);
      if (cachedIndex) return cachedIndex;

      try {
        const verifiedIndex = await fetchAndVerifyAsset("./index.html", maps.indexUrl, FETCH_TIMEOUT_MS);
        await cache.put(maps.indexUrl, verifiedIndex.clone()).catch(() => {});
        await cache.put(maps.rootUrl, verifiedIndex.clone()).catch(() => {});
        return verifiedIndex;
      } catch (_) {
        return buildRecoveryHtmlResponse();
      }
    })());
    return;
  }

  // Non-navigation requests: intercept ONLY exact allowlisted shell paths without query string
  if (url.search !== "") return;

  event.respondWith((async () => {
    const part = await getScopePartition();
    const maps = buildPathMaps(part.scopeStr);
    const rel = maps.pathToRel.get(url.pathname);
    if (!rel) return fetch(req);

    const canonicalUrl = maps.relToUrl.get(rel);
    const cache = await caches.open(part.cacheName);
    const cached = await cache.match(canonicalUrl);
    if (cached) return cached;

    try {
      const verified = await fetchAndVerifyAsset(rel, canonicalUrl, FETCH_TIMEOUT_MS);
      await cache.put(canonicalUrl, verified.clone()).catch(() => {});
      return verified;
    } catch (_) {
      return new Response("Shell resource digest check failed or timed out", {
        status: 503,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }
      });
    }
  })());
});
