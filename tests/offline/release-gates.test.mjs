#!/usr/bin/env node
/**
 * P0-0 Offline Regression Suite: R01 (manifest), R02 (privacy gates), R05 (historical APK forensics), R07 (harness self-check).
 * Strictly read-only on real user data, real dist/ packages, and Desktop shortcuts.
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import {
  REPO_ROOT,
  assert,
  fileSha256,
  getOutboundBlockedCount,
  resetOutboundBlockedCount,
  runSuite,
  withTempDir
} from "./helpers/sandbox-harness.mjs";
import {
  checkForbiddenPath,
  compilePrivacyRules,
  inspectApkMetadata,
  loadReleaseConfigs,
  scanDirectoryTarget,
  scanFileList,
  scanGitTracked,
  scanSingleHtml,
  scanTeammateZip,
  scanTextContent,
  validateManifest
} from "../../tools/release/check-release.mjs";

const PROTECTED_FILES = [
  "data/state.json",
  "data/state.backup.json",
  "data/feishu-config.json",
  "dist/2027寒假执行台-队友分发版.zip",
  "dist/2027寒假执行台-手机离线版.html",
  "app/app.ico",
  "src/favicon.ico",
  "src/icon-192.png"
];

function snapshotProtectedHashes() {
  const map = {};
  for (const rel of PROTECTED_FILES) {
    const full = path.join(REPO_ROOT, rel);
    if (fs.existsSync(full)) map[rel] = fileSha256(full);
  }
  return map;
}

function copyCommonTree(dstDir) {
  const { manifest } = loadReleaseConfigs(REPO_ROOT);
  const toCopy = [
    "tools/release/assets-manifest.json",
    "tools/release/privacy-rules.json",
    "sw.js",
    "app/app.ico",
    ...manifest.commonFiles
  ];
  for (const rel of toCopy) {
    const src = path.join(REPO_ROOT, rel);
    const dst = path.join(dstDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

const baselineProtected = snapshotProtectedHashes();

await runSuite("P0-0 release-gates", [
  {
    id: "R07-01",
    title: "Zero-outbound guard blocks unexpected network call and records attempt",
    fn: async () => {
      resetOutboundBlockedCount();
      let blocked = false;
      try {
        await fetch("https://example.invalid/should-block");
      } catch (err) {
        blocked = String(err.message).includes("ZERO_OUTBOUND_BLOCKED");
      }
      assert.equal(blocked, true, "Unexpected outbound fetch must be rejected");
      assert.equal(getOutboundBlockedCount(), 1, "Blocked outbound attempt must be counted");
      resetOutboundBlockedCount();
    }
  },
  {
    id: "R01-01",
    title: "Clean repo passes unified manifest check, Git tracked scan, and untracked public candidate scan",
    fn: () => {
      const mRes = validateManifest(REPO_ROOT);
      assert.equal(mRes.ok, true, `Manifest check failed: ${mRes.errors.join("; ")}`);

      const gRes = scanGitTracked(REPO_ROOT);
      assert.equal(gRes.ok, true, `Git privacy scan failed: ${JSON.stringify(gRes.findings)}`);

      // Also verify all untracked public candidate files pass privacy rules cleanly
      const { privacy } = loadReleaseConfigs(REPO_ROOT);
      const compiled = compilePrivacyRules(privacy);
      const publicCandidates = [
        "src/account.js",
        "src/cloud-sync.js",
        "src/gamification.js",
        "cloud/SUPABASE_SETUP.md",
        "cloud/supabase-schema.sql",
        "cloud/profile-schema.sql",
        "cloud/selfhosted-server/serve.mjs",
        "cloud/selfhosted-server/service.env.example",
        "cloud/selfhosted-server/ops/service.sh",
        "cloud/selfhosted-server/ops/gateway.sh",
        "cloud/selfhosted-server/ops/backup.py",
        "cloud/selfhosted-server/ops/reset-password.mjs",
        "tools/release/assets-manifest.json",
        "tools/release/privacy-rules.json",
        "tools/release/check-release.mjs"
      ];
      const cFindings = scanFileList(REPO_ROOT, publicCandidates, compiled, "repo");
      assert.equal(cFindings.length, 0, `Public candidates had privacy hits: ${JSON.stringify(cFindings)}`);
    }
  },
  {
    id: "R01-02",
    title: "Manifest validator MUST FAIL on missing script, wrong order, duplicate tag, missing/4th background, SW self-cache, and SHA drift",
    fn: () => {
      // 1. Missing script
      withTempDir("r01-missing-script", (tmp) => {
        copyCommonTree(tmp);
        fs.unlinkSync(path.join(tmp, "src/gamification.js"));
        const res = validateManifest(tmp);
        assert.equal(res.ok, false, "Missing script must fail");
      });

      // 2. Wrong script order in index.html
      withTempDir("r01-wrong-order", (tmp) => {
        copyCommonTree(tmp);
        const idxPath = path.join(tmp, "index.html");
        const orig = fs.readFileSync(idxPath, "utf8");
        const swapped = orig
          .replace('<script defer src="./src/account.js"></script>\n  <script defer src="./src/cloud-sync.js"></script>',
            '<script defer src="./src/cloud-sync.js"></script>\n  <script defer src="./src/account.js"></script>')
          .replace('<script defer src="./src/account.js"></script>\r\n  <script defer src="./src/cloud-sync.js"></script>',
            '<script defer src="./src/cloud-sync.js"></script>\r\n  <script defer src="./src/account.js"></script>');
        assert.notEqual(swapped, orig);
        fs.writeFileSync(idxPath, swapped, "utf8");
        const res = validateManifest(tmp, { skipHashCheck: true });
        assert.equal(res.ok, false, "Wrong script order must fail");
        assert.ok(res.errors.some((e) => e.includes("order mismatch")));
      });

      // 3. Duplicate script tag in index.html
      withTempDir("r01-dup-script", (tmp) => {
        copyCommonTree(tmp);
        const idxPath = path.join(tmp, "index.html");
        const orig = fs.readFileSync(idxPath, "utf8");
        fs.writeFileSync(idxPath, orig.replace('<script defer src="./src/app.js"></script>', '<script defer src="./src/app.js"></script>\n  <script defer src="./src/app.js"></script>'), "utf8");
        const res = validateManifest(tmp, { skipHashCheck: true });
        assert.equal(res.ok, false, "Duplicate script must fail");
        assert.ok(res.errors.some((e) => e.includes("duplicate")));
      });

      // 4. Fourth unapproved background image
      withTempDir("r01-fourth-bg", (tmp) => {
        copyCommonTree(tmp);
        fs.writeFileSync(path.join(tmp, "src/assets/bg/extra.webp"), Buffer.from("RIFF0000WEBP"));
        const res = validateManifest(tmp);
        assert.equal(res.ok, false, "4th background must fail");
        assert.ok(res.errors.some((e) => e.includes("Unapproved file in src/assets/bg/")));
      });

      // 5. SW caching itself
      withTempDir("r01-sw-self", (tmp) => {
        copyCommonTree(tmp);
        const swPath = path.join(tmp, "sw.js");
        const orig = fs.readFileSync(swPath, "utf8");
        fs.writeFileSync(swPath, orig.replace('"./index.html",', '"./index.html",\n  "./sw.js",'), "utf8");
        const res = validateManifest(tmp);
        assert.equal(res.ok, false, "sw.js caching itself must fail");
      });

      // 6. Single-byte SHA-256 drift
      withTempDir("r01-sha-drift", (tmp) => {
        copyCommonTree(tmp);
        const appPath = path.join(tmp, "src/data.js");
        fs.appendFileSync(appPath, "\n// synthetic drift\n");
        const res = validateManifest(tmp);
        assert.equal(res.ok, false, "SHA-256 drift must fail");
        assert.ok(res.errors.some((e) => e.includes("SHA-256 drift")));
      });
    }
  },
  {
    id: "R02-01",
    title: "Unified privacy rules block ALL synthetic forbidden paths and secret patterns without echoing raw values",
    fn: () => {
      const { privacy } = loadReleaseConfigs(REPO_ROOT);
      const compiled = compilePrivacyRules(privacy);

      const badPaths = [
        "cloud/selfhosted-server/service.env",
        "cloud/selfhosted-server/my-service.env.bak",
        "nested/dir/state.json",
        "nested/a/b/foo.study-backup.json",
        "workbench-cloud.public.json",
        "cloud/selfhosted-server/gateway/identity",
        "cloud/selfhosted-server/data/workbench-sync.sqlite3",
        "HANDOFF.md",
        "STATUS.md",
        "CODEX_FINAL_FIX_SPEC.md",
        "src/plans/custom.js",
        "android/app/release.jks"
      ];
      for (const p of badPaths) {
        const hits = checkForbiddenPath(p, compiled, "repo");
        assert.ok(hits.length > 0, `Forbidden path was NOT blocked: ${p}`);
      }

      // Approved examples MUST pass path check
      for (const okPath of privacy.allowedExamplePaths) {
        const hits = checkForbiddenPath(okPath, compiled, "repo");
        assert.equal(hits.length, 0, `Approved example path falsely blocked: ${okPath}`);
      }

      // Synthetic secrets (all fake, assembled dynamically so static repo scan never false-positives!) MUST fail content scan
      const fakeSecrets = [
        ["srv.us sub", "url=https://ab12cd34ef56." + "srv.us"],
        ["publishable key", "key=" + "sb_publish" + "able_0123456789abcdef0123"],
        ["secret key", "key=" + "sb_sec" + "ret_abcdef0123456789"],
        ["refresh token", "rt_" + "a".repeat(64)],
        ["RS256 JWT", ["eyJhbGciOiJSUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "abcdefghijk123456"].join(".")],
        ["PEM private key", "-----BEGIN " + "EC PRIVATE KEY-----"],
        ["short invite assignment", "INVITE_" + "CODE=ab"],
        ["JWT_SECRET assignment", "JWT_" + "SECRET=supersecretvalue"],
        ["Chinese Windows path", "path = C:" + "\\Users\\" + "张三\\Desktop\\secret.txt"],
        ["JSON escaped Windows path", '{"p":"D:' + '\\\\Users\\\\' + 'tester\\\\doc"}'],
        ["macOS home path", "/Us" + "ers/tester/file.txt"],
        ["Linux home path", "/ho" + "me/operator/workbench-sync/data"],
        ["Feishu wiki URL", "https://demo-team." + "feishu.cn/wiki/AbCdEf123456"],
        ["Feishu webhook", "https://open." + "feishu.cn/open-apis/bot/v2/hook/12345678-abcd-ef01"],
        ["Feishu ID", "chat=o" + "c_1234567890abcdef"],
        ["Concrete Supabase URL", "https://abcdefghijklmnop." + "supabase.co"]
      ];
      for (const [label, sample] of fakeSecrets) {
        const hits = scanTextContent(sample, "synthetic/sample.txt", compiled, "repo");
        assert.ok(hits.length > 0, `Synthetic secret NOT blocked (${label})`);
        // Ensure redacted finding object never includes raw sample text
        const serialized = JSON.stringify(hits);
        assert.equal(serialized.includes(sample), false, `Finding leaked raw secret text (${label})`);
      }

      // Safe patterns (root srv.us, regex literals, empty example assignments) MUST pass
      const safeSamples = [
        "ssh -R 1:127.0.0.1:8890 nomatch@srv.us",
        "var RE = /^sb_publishable_[A-Za-z0-9_-]{16,}$/;",
        "var PRIV = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;",
        "JWT_SECRET=\nINVITE_CODE=\nPUBLIC_URL=https://sync.example.invalid\n"
      ];
      for (const safe of safeSamples) {
        const hits = scanTextContent(safe, "synthetic/safe.js", compiled, "repo");
        assert.equal(hits.length, 0, `Safe text falsely blocked: ${JSON.stringify(hits)}`);
      }
    }
  },
  {
    id: "R01-03",
    title: "Isolated build-app.ps1 packaging (ZIP + Single HTML) passes manifest/privacy gates and keeps real dist/data/icons untouched",
    fn: () => {
      // Check PowerShell AST & UTF-8 BOM on build-app.ps1
      const psRaw = fs.readFileSync(path.join(REPO_ROOT, "build-app.ps1"));
      assert.equal(psRaw[0] === 0xef && psRaw[1] === 0xbb && psRaw[2] === 0xbf, true, "build-app.ps1 must keep UTF-8 BOM");

      withTempDir("r01-pack", (outDir) => {
        // Directory target extra-file rejection test (runs on ALL OSes!)
        const webDir = path.join(outDir, "web-stage");
        const { manifest } = loadReleaseConfigs(REPO_ROOT);
        for (const rel of manifest.targets.web) {
          const dst = path.join(webDir, rel);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(path.join(REPO_ROOT, rel), dst);
        }
        assert.equal(scanDirectoryTarget(webDir, "web", REPO_ROOT).ok, true, "Clean web staging dir must pass");
        fs.writeFileSync(path.join(webDir, "extra-leak.txt"), "extra");
        assert.equal(scanDirectoryTarget(webDir, "web", REPO_ROOT).ok, false, "Extra file in staging dir must fail");

        if (process.platform !== "win32") {
          console.log("    [SKIP on non-Windows] build-app.ps1 PowerShell ZIP/Single-HTML execution");
          return;
        }
        execFileSync(
          "powershell.exe",
          [
            "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
            path.join(REPO_ROOT, "build-app.ps1"),
            "-PackTeammateZip", "-PackMobileHtml",
            "-OutDir", outDir, "-CandidateSuffix", "isolated-test"
          ],
          { cwd: REPO_ROOT, stdio: "pipe" }
        );

        const zipPath = path.join(outDir, "2027寒假执行台-队友分发版-isolated-test.zip");
        const htmlPath = path.join(outDir, "2027寒假执行台-手机离线版-isolated-test.html");
        assert.equal(fs.existsSync(zipPath), true, "Isolated teammate ZIP must be produced");
        assert.equal(fs.existsSync(htmlPath), true, "Isolated mobile HTML must be produced");

        const zipRes = scanTeammateZip(zipPath, REPO_ROOT);
        assert.equal(zipRes.ok, true, `ZIP scan failed: ${JSON.stringify(zipRes)}`);
        assert.equal(zipRes.entryCount, 30, "Teammate ZIP must contain exact 30 files");

        const htmlRes = scanSingleHtml(htmlPath, REPO_ROOT);
        assert.equal(htmlRes.ok, true, `Single HTML scan failed: ${JSON.stringify(htmlRes)}`);

        // Inject unauthorized inline data URI into a copy and prove scanSingleHtml rejects it
        const tamperedHtml = path.join(outDir, "tampered.html");
        const fakePng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
        fs.writeFileSync(tamperedHtml, fs.readFileSync(htmlPath, "utf8").replace("</body>", `<img src="${fakePng}"></body>`), "utf8");
        const badHtmlRes = scanSingleHtml(tamperedHtml, REPO_ROOT);
        assert.equal(badHtmlRes.ok, false, "Unauthorized inline data:image URI must fail scanSingleHtml");
      });

      // Verify zero modifications to real data, dist/, and icons
      const afterProtected = snapshotProtectedHashes();
      assert.deepEqual(afterProtected, baselineProtected, "Protected real data/dist/icon files MUST remain byte-identical");
    }
  },
  {
    id: "R05-01",
    title: "Read-only historical APK forensics confirms distinct Android Debug certificates and max versionCode=10",
    fn: () => {
      const histApks = [
        { file: "Winter2027Workbench-v1.0.2.apk", code: 5 },
        { file: "Winter2027Workbench-v1.0.6.apk", code: 6 },
        { file: "Winter2027Workbench-v1.1.0.apk", code: 8 },
        { file: "Winter2027Workbench-v2.0.0.apk", code: 10 }
      ];
      if (process.platform !== "win32" && !fs.existsSync(path.join(REPO_ROOT, "dist", histApks[0].file))) {
        console.log("    [SKIP in clean CI checkout] Local ignored dist/*.apk historical files not present");
        return;
      }
      const certSet = new Set();
      for (const h of histApks) {
        const p = path.join(REPO_ROOT, "dist", h.file);
        assert.equal(fs.existsSync(p), true, `Missing historical APK for forensics: ${h.file}`);
        const meta = inspectApkMetadata(p);
        assert.equal(meta.applicationId, "io.github.winter2027.workbench");
        assert.equal(meta.versionCode, h.code);
        assert.equal(meta.hasAndroidDebugCn, true);
        assert.ok(meta.certs.length >= 1);
        certSet.add(meta.certs[0].sha256);
      }
      assert.equal(certSet.size, 4, "All 4 historical APKs used distinct ephemeral runner debug certificates");
    }
  },
  {
    id: "R03-01",
    title: "Service Worker v16 atomic SHA-256 install, scope-isolated cache cleanup, corrupt-shell rollback, and strict navigation guards",
    fn: async () => {
      const swSrc = fs.readFileSync(path.join(REPO_ROOT, "sw.js"), "utf8");
      const { manifest } = loadReleaseConfigs(REPO_ROOT);
      const mimeByExt = {
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "application/javascript; charset=utf-8",
        ".json": "application/manifest+json; charset=utf-8",
        ".png": "image/png",
        ".webp": "image/webp",
        ".ico": "image/x-icon"
      };

      function createSwEnv(scopeUrl, fetchHandler) {
        const listeners = {};
        const cacheStore = new Map();
        const makeCache = (name) => {
          if (!cacheStore.has(name)) cacheStore.set(name, new Map());
          const m = cacheStore.get(name);
          return {
            put: async (k, v) => { m.set(typeof k === "string" ? k : k.url, v); },
            match: async (k) => {
              const key = typeof k === "string" ? k : k.url;
              return m.has(key) ? m.get(key).clone() : undefined;
            },
            keys: async () => Array.from(m.keys())
          };
        };
        const caches = {
          _store: cacheStore,
          open: async (name) => makeCache(name),
          keys: async () => Array.from(cacheStore.keys()),
          delete: async (name) => cacheStore.delete(name),
          match: async () => { throw new Error("R03 forbids global caches.match across unpartitioned caches"); }
        };
        const sb = {
          console, setTimeout, clearTimeout, URL, Headers, AbortController,
          TextEncoder, TextDecoder, Uint8Array, ArrayBuffer,
          Response: class FakeResp {
            constructor(body, init = {}) {
              this._buf = body instanceof Uint8Array ? Buffer.from(body) : (body instanceof ArrayBuffer ? Buffer.from(body) : Buffer.from(String(body || ""), "utf8"));
              this.status = init.status ?? 200;
              this.ok = this.status >= 200 && this.status < 300;
              this.type = init.type || "basic";
              this.redirected = !!init.redirected;
              this.url = init.url || "";
              this.headers = new Headers(init.headers || {});
            }
            async arrayBuffer() { return this._buf.buffer.slice(this._buf.byteOffset, this._buf.byteOffset + this._buf.byteLength); }
            async text() { return this._buf.toString("utf8"); }
            clone() { return new FakeResp(this._buf, { status: this.status, type: this.type, redirected: this.redirected, url: this.url, headers: this.headers }); }
          },
          crypto: globalThis.crypto,
          caches,
          fetch: fetchHandler,
          location: new URL(scopeUrl + "sw.js"),
          registration: { scope: scopeUrl },
          addEventListener: (ev, fn) => { listeners[ev] = fn; }
        };
        sb.self = sb;
        vm.createContext(sb);
        vm.runInContext(swSrc, sb, { filename: "sw.js" });
        return { sb, listeners, caches };
      }

      const scopeA = "https://pages.example.invalid/workbench/";
      const serveRealRepoAsset = async (urlStr) => {
        const u = new URL(urlStr);
        const rel = u.pathname.replace(/^\/workbench\//, "");
        const full = path.join(REPO_ROOT, rel);
        const bytes = fs.readFileSync(full);
        const ext = path.extname(rel).toLowerCase();
        return new (createSwEnv(scopeA, () => {}).sb.Response)(bytes, {
          status: 200, type: "basic", url: urlStr, headers: { "Content-Type": mimeByExt[ext] || "application/octet-stream" }
        });
      };

      // 1. Corrupt asset (200 HTML returned for src/app.js) MUST reject install atomically & leave zero partial cache
      const envBad = createSwEnv(scopeA, async (urlStr) => {
        if (urlStr.endsWith("/src/app.js")) {
          return new envBad.sb.Response("<html>oops</html>", { status: 200, type: "basic", url: urlStr, headers: { "Content-Type": "text/html" } });
        }
        return serveRealRepoAsset(urlStr);
      });
      let badInstallPromise;
      envBad.listeners.install({ waitUntil: (p) => { badInstallPromise = p; } });
      let rejected = false;
      try { await badInstallPromise; } catch { rejected = true; }
      assert.equal(rejected, true, "Corrupt/HTML script response must reject SW install");
      assert.equal(envBad.caches._store.size, 0, "Failed SW install must leave zero partial cache");

      // 2. Clean install commits all 16 files + root alias './'
      const envOk = createSwEnv(scopeA, serveRealRepoAsset);
      // Pre-seed caches: same-scope old version, other-scope version, legacy v15 shared name
      const scopeTag = (await (async () => {
        const h = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(scopeA));
        return Buffer.from(h).toString("hex").slice(0, 12);
      })());
      envOk.caches._store.set(`wb-shell-${scopeTag}-v16-oldoldoldoldoldo`, new Map());
      envOk.caches._store.set("wb-shell-ffffffffffff-v16-otherscope000000", new Map());
      envOk.caches._store.set("winter-2027-workbench-v15", new Map());

      let okInstallPromise;
      envOk.listeners.install({ waitUntil: (p) => { okInstallPromise = p; } });
      await okInstallPromise;

      let actPromise;
      envOk.listeners.activate({ waitUntil: (p) => { actPromise = p; } });
      await actPromise;

      const cacheKeys = Array.from(envOk.caches._store.keys());
      assert.equal(cacheKeys.includes(`wb-shell-${scopeTag}-v16-oldoldoldoldoldo`), false, "Old cache of same scope must be pruned");
      assert.equal(cacheKeys.includes("wb-shell-ffffffffffff-v16-otherscope000000"), true, "Other scope cache MUST NOT be deleted");
      assert.equal(cacheKeys.includes("winter-2027-workbench-v15"), true, "Unknown-ownership legacy v15 cache MUST NOT be auto-deleted");

      const activeCacheKey = cacheKeys.find((k) => k.startsWith(`wb-shell-${scopeTag}-v16-`));
      assert.ok(activeCacheKey, "Active scope-partitioned v16 cache must exist");
      const activeEntries = envOk.caches._store.get(activeCacheKey);
      assert.equal(activeEntries.size, manifest.commonFiles.length + 1, "Cache must hold exact 16 common files + root alias");

      // 3. Navigating directly to an image (./src/icon-192.png) returns PNG and MUST NOT overwrite cached index.html
      let navImgPromise = null;
      envOk.listeners.fetch({
        request: { method: "GET", mode: "navigate", url: scopeA + "src/icon-192.png", headers: new Headers() },
        respondWith: (p) => { navImgPromise = p; }
      });
      const imgResp = await navImgPromise;
      assert.equal(imgResp.headers.get("content-type"), "image/png");

      // 4. Parameterized navigation (/?view=today) returns cached clean index.html and NEVER caches query URL
      let navQueryPromise = null;
      envOk.listeners.fetch({
        request: { method: "GET", mode: "navigate", url: scopeA + "?view=today", headers: new Headers() },
        respondWith: (p) => { navQueryPromise = p; }
      });
      const idxResp = await navQueryPromise;
      assert.ok(idxResp.headers.get("content-type").includes("text/html"), "Index must remain HTML after navigating to PNG");
      assert.equal(activeEntries.has(scopeA + "?view=today"), false, "Query navigation URL must never be written to cache");

      // 5. Excluded endpoints (API/auth/rest/public-config/sw.js/Authorization) must NOT be intercepted
      for (const excluded of [
        { url: scopeA + "api/health", headers: new Headers() },
        { url: scopeA + "auth/v1/user", headers: new Headers() },
        { url: scopeA + "workbench-cloud.public.json", headers: new Headers() },
        { url: scopeA + "sw.js", headers: new Headers() },
        { url: scopeA + "index.html", headers: new Headers({ Authorization: "Bearer secret" }) }
      ]) {
        let intercepted = false;
        envOk.listeners.fetch({
          request: { method: "GET", mode: "cors", url: excluded.url, headers: excluded.headers },
          respondWith: () => { intercepted = true; }
        });
        assert.equal(intercepted, false, `Excluded request must bypass SW: ${excluded.url}`);
      }
    }
  },
  {
    id: "R05-02",
    title: "Android build.gradle enforces strict Release signing gate with no debug fallback and minReleaseVersionCode=11",
    fn: () => {
      const gradleSrc = fs.readFileSync(path.join(REPO_ROOT, "android/app/build.gradle"), "utf8");
      assert.equal(gradleSrc.includes("signingConfigs.debug"), false, "Release buildType must NOT fall back to signingConfigs.debug");
      assert.ok(gradleSrc.includes("verifyReleaseSigningConfig"), "Gradle must define verifyReleaseSigningConfig task");
      assert.ok(gradleSrc.includes("minReleaseVersionCode = 11"), "Gradle must enforce versionCode >= 11 above historical v2.0.0 code=10");
      assert.ok(gradleSrc.includes("ANDROID_EXPECTED_CERT_SHA256"), "Gradle must support expected cert SHA-256 verification");
      assert.ok(gradleSrc.includes("assembleRelease|bundleRelease|packageRelease"), "Gradle must gate release packaging tasks");
    }
  }
]);
