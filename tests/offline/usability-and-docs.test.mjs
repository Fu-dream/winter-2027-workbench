#!/usr/bin/env node
/**
 * P1-2 Offline Regression Suite (`usability-and-docs` group):
 *   F16 (Zero-jitter persistent backoff 5/15/45/120/300s across restart & no-outbox plans,
 *        429 Retry-After 90s floor blocking BOTH auto & manual retries + list backoff,
 *        offline/online handling + guest visible offline prefix)
 *   S06(P1) (Weak ETag, Cache-Control: no-cache on static & sw.js, Vary: Origin + Accept-Encoding,
 *            304 Not Modified, 1-byte mutation -> 200 new ETag, gzip;q=0 identity fallback,
 *            HEAD compressed Content-Length parity, API no-store without ETag)
 *   S08 (52+ sessions in isolated SQLite -> 50 returned + hasMore=true, earliest current pinned first,
 *        revoked/expired/rotated/other-user sessions excluded, neutral UI wording)
 *   R04 (First install never emits waiting banner, existing controller emits waiting,
 *        register failure emits degraded hint, zero skipWaiting/clients.claim/forced reload)
 *   S05 (10s redacted Feishu status cache + generation invalidation + 15s/90s shared budget guard + UI dedupe)
 *   R06 (3-tier doc ordering, removal of unprovable claims, unified display name "学习工作台")
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import vm from "node:vm";
import crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import {
  REPO_ROOT,
  assert,
  allowLoopbackPort,
  disallowLoopbackPort,
  withTempDir,
  createSyntheticGenericPlan,
  runSuite
} from "./helpers/sandbox-harness.mjs";

function rawHttpRequest({ port, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      method,
      path: reqPath,
      headers
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, buf, text, json });
      });
    });
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function waitForHealth(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await rawHttpRequest({ port, reqPath: "/api/health" });
      if (r.status === 200 && r.json && r.json.ok) return r.json;
    } catch {}
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Server on port ${port} did not become healthy within ${timeoutMs}ms`);
}

function createVirtualTimerClock(initialMs = Date.parse("2027-01-20T08:00:00.000Z")) {
  let now = initialMs;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout: (fn, delayMs) => {
      const id = nextId++;
      timers.set(id, { id, at: now + Math.max(0, Number(delayMs) || 0), fn });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    pendingCount: () => timers.size,
    nextTimerAt: () => {
      let min = Infinity;
      for (const t of timers.values()) if (t.at < min) min = t.at;
      return min === Infinity ? 0 : min;
    },
    advance: (ms) => { now += ms; return now; },
    set: (ms) => { now = ms; return now; },
    flushDue: async () => {
      const due = [];
      for (const [id, t] of timers.entries()) {
        if (t.at <= now) { due.push(t); timers.delete(id); }
      }
      due.sort((a, b) => a.at - b.at || a.id - b.id);
      for (const t of due) t.fn();
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
    }
  };
}

function loadCloudSyncSandbox() {
  const lsMap = new Map();
  const localStorage = {
    get length() { return lsMap.size; },
    key: (i) => Array.from(lsMap.keys())[i] ?? null,
    getItem: (k) => (lsMap.has(String(k)) ? lsMap.get(String(k)) : null),
    setItem: (k, v) => { lsMap.set(String(k), String(v)); },
    removeItem: (k) => { lsMap.delete(String(k)); },
    clear: () => { lsMap.clear(); }
  };
  const sb = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    AbortController, Response, Headers, URL, URLSearchParams,
    TextEncoder, TextDecoder, Uint8Array, Uint16Array, Uint32Array, ArrayBuffer, DataView, Blob,
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    crypto: globalThis.crypto,
    localStorage,
    document: { hidden: false },
    location: { protocol: "https:", hostname: "study.example.invalid", origin: "https://study.example.invalid", pathname: "/", search: "" },
    navigator: { onLine: true },
    isSecureContext: true,
    indexedDB: { open: () => { throw new Error("mock only"); } },
    addEventListener: () => {},
    removeEventListener: () => {}
  };
  sb.window = sb; sb.self = sb; sb.globalThis = sb;
  vm.createContext(sb);
  for (const rel of ["src/plans/route-b-140h.js", "src/data.js", "src/store.js", "src/cloud-sync.js"]) {
    vm.runInContext(fs.readFileSync(path.join(REPO_ROOT, rel), "utf8"), sb, { filename: rel });
  }
  return sb;
}

function createSharedInMemoryLedger() {
  const stores = {
    profiles: new Map(),
    ledger: new Map(),
    outbox: new Map(),
    decisions: new Map(),
    recovery: new Map(),
    aliases: new Map()
  };
  const k2 = (a, b) => `${a}|${b}`;
  const k3 = (a, b, c) => `${a}|${b}|${c}`;
  const k4 = (a, b, c, d) => `${a}|${b}|${c}|${d}`;
  const clone = (x) => JSON.parse(JSON.stringify(x));
  return {
    _stores: stores,
    getProfile: async (o) => (stores.profiles.has(o) ? clone(stores.profiles.get(o)) : null),
    putProfile: async (r) => { stores.profiles.set(r.owner, clone(r)); return clone(r); },
    getLedger: async (o, p) => (stores.ledger.has(k2(o, p)) ? clone(stores.ledger.get(k2(o, p))) : null),
    listLedgers: async (o) => Array.from(stores.ledger.values()).filter((x) => x.owner === o).map(clone),
    putLedger: async (r) => { stores.ledger.set(k2(r.owner, r.planId), clone(r)); return clone(r); },
    getOutbox: async (o, p) => (stores.outbox.has(k2(o, p)) ? clone(stores.outbox.get(k2(o, p))) : null),
    listOutbox: async (o) => Array.from(stores.outbox.values()).filter((x) => x.owner === o).map(clone),
    putOutbox: async (r) => { stores.outbox.set(k2(r.owner, r.planId), clone(r)); return clone(r); },
    deleteOutbox: async (o, p) => { stores.outbox.delete(k2(o, p)); return true; },
    confirmOutboxAndUpdateLedger: async (ledgerRec, owner, planId, expectedWriteId) => {
      const curOb = stores.outbox.get(k2(owner, planId)) || null;
      const curLg = stores.ledger.get(k2(owner, planId)) || null;
      if (expectedWriteId && curOb && curOb.writeId !== expectedWriteId) {
        return { staleOutbox: true, ledger: curLg ? clone(curLg) : clone(ledgerRec) };
      }
      const finalRec = clone(ledgerRec);
      stores.ledger.set(k2(owner, planId), finalRec);
      if (!expectedWriteId || (curOb && curOb.writeId === expectedWriteId)) stores.outbox.delete(k2(owner, planId));
      return { staleOutbox: false, ledger: clone(finalRec) };
    },
    listDecisions: async (o) => Array.from(stores.decisions.values()).filter((x) => x.owner === o).map(clone),
    putDecision: async (r) => { stores.decisions.set(k2(r.owner, r.decisionId), clone(r)); return clone(r); },
    deleteDecision: async (o, d) => { stores.decisions.delete(k2(o, d)); return true; },
    saveAndVerifyRecovery: async (r) => { stores.recovery.set(k3(r.owner, r.planId, r.snapshotId), clone(r)); return clone(r); },
    listRecovery: async (o) => Array.from(stores.recovery.values()).filter((x) => x.owner === o).map(clone),
    deleteRecovery: async (o, p, s) => { stores.recovery.delete(k3(o, p, s)); return true; },
    listAliases: async (o, p) => Array.from(stores.aliases.values()).filter((x) => x.owner === o && x.planId === p).map(clone),
    putAlias: async (r) => { stores.aliases.set(k4(r.owner, r.planId, r.kind, r.localId), clone(r)); return clone(r); }
  };
}

await runSuite("P1-2 usability-and-docs", [
  {
    id: "F16-PERSISTENT-BACKOFF-AND-429-FLOOR",
    title: "F16 enforces zero-jitter 5/15/45/120/300s persistent backoff (incl. no-outbox & restart), 429 90s floor on auto+manual, and offline/online recovery",
    fn: async () => {
      const sb = loadCloudSyncSandbox();
      const CS = sb.WorkbenchCloudSync;
      const clock = createVirtualTimerClock();
      const sharedLedger = createSharedInMemoryLedger();

      const owner = "owner_f16_test";
      const userId = "11111111-1111-4111-8111-111111111111";
      const planId = "p_" + "a".repeat(32);

      // Persistent profile (already reviewed)
      await sharedLedger.putProfile({ owner, firstReviewVersion: 1, paused: false });

      let listMode = "ok"; // "ok" | "429"
      let getMode = "503"; // "503" | "429" | "ok"
      let getCalls = 0;
      let listCalls = 0;
      const P = sb.WorkbenchPlans;
      const S = sb.WorkbenchStore;
      const remotePlanDef = P.validatePlan(createSyntheticGenericPlan({ title: "退避验收计划" })).plan;
      const remoteComp = P.compilePlan(remotePlanDef, { isRouteB: false, isLegacy: false });
      const remotePayload = CS.encodeLearning({ isLegacy: false, plan: remotePlanDef, progress: S.createGenericProgress(remoteComp) }).payload;
      const remoteWriteId = "22222222-2222-4222-8222-222222222222";

      const localMap = new Map();
      const repo = {
        kind: "idb",
        list: async () => Array.from(localMap.values()).map((inst) => ({
          id: inst.id, title: inst.plan.title, mode: inst.plan.mode,
          revision: inst.revision, updatedAt: inst.updatedAt, damaged: false
        })),
        read: async (id) => {
          if (!localMap.has(id)) throw { code: "NOT_FOUND" };
          return JSON.parse(JSON.stringify(localMap.get(id)));
        },
        create: async (inst) => {
          localMap.set(inst.id, JSON.parse(JSON.stringify(inst)));
          return { id: inst.id, revision: inst.revision, byteLen: JSON.stringify(inst).length };
        },
        save: async (inst) => {
          localMap.set(inst.id, JSON.parse(JSON.stringify(inst)));
          return { id: inst.id, revision: inst.revision, byteLen: JSON.stringify(inst).length };
        }
      };

      const makeEngine = () => {
        let boundCb = null;
        const account = {
          inspect: () => ({ signedIn: true, phase: "ready", owner, userId }),
          bindTableClient: (cb) => { boundCb = cb; }
        };
        const engine = CS.createCloudSync({
          account,
          ledger: sharedLedger,
          getScopeRepo: () => repo,
          getActiveStore: () => null,
          onPlanListChanged: () => {},
          clock,
          random: () => 0 // Zero jitter for deterministic step verification
        });
        boundCb({
          getContext: () => ({ owner, userId, sessionEpoch: 1 }),
          withLock: (_k, fn) => Promise.resolve().then(fn),
          listPlansPage: async () => {
            listCalls++;
            if (listMode === "429") return { status: 429, retryAfterMs: 90000, json: { message: "rate limited" } };
            return { status: 200, json: [{ user_id: userId, plan_id: planId, revision: 1, updated_at: "2027-01-20T08:00:00Z", write_id: remoteWriteId }] };
          },
          getPlanRow: async (pid) => {
            getCalls++;
            if (getMode === "503") return { status: 503, json: { message: "unavailable" } };
            if (getMode === "429") return { status: 429, retryAfterMs: 90000, json: { message: "too many requests" } };
            return {
              status: 200,
              json: [{ user_id: userId, plan_id: pid, revision: 1, updated_at: "2027-01-20T08:00:00Z", write_id: remoteWriteId, payload: remotePayload }]
            };
          },
          createPlanRow: async () => ({ status: 503, json: {} }),
          patchPlanRow: async () => ({ status: 503, json: {} })
        });
        engine.bindOwner(owner, 1);
        return engine;
      };

      // Part A: Verify exact 5/15/45/120/300/300s backoff steps WITHOUT outbox (persisted in profile.planRetries across restart!)
      let engine = makeEngine();
      await new Promise((r) => setImmediate(r));
      const expectedSteps = [5000, 15000, 45000, 120000, 300000, 300000];
      for (let i = 0; i < expectedSteps.length; i++) {
        const tBefore = clock.now();
        const prevCalls = getCalls;
        const r = await engine.syncPlan(planId, null, { manual: false });
        assert.equal(r.ok, false);
        assert.equal(r.code, "TRANSIENT");
        assert.equal(getCalls, prevCalls + 1, `Step ${i + 1} must execute 1 request`);
        assert.equal(r.attempt, i + 1, `Attempt counter must be ${i + 1}`);
        assert.equal(r.nextTryAt, tBefore + expectedSteps[i], `Step ${i + 1} delay must equal ${expectedSteps[i]}ms`);

        // Confirm persisted in profile.planRetries even though outbox is empty!
        assert.equal(await sharedLedger.getOutbox(owner, planId), null, "No outbox exists for pull failure");
        const prof = await sharedLedger.getProfile(owner);
        assert.equal(prof.planRetries[planId].attempt, i + 1, "Backoff attempt persisted in profile.planRetries");
        assert.equal(prof.planRetries[planId].nextTryAt, tBefore + expectedSteps[i]);

        // Recreate engine ("restart" / "second tab") after step 2 to prove persistence across tabs/restarts!
        if (i === 1) {
          engine.dispose();
          engine = makeEngine();
          await new Promise((r) => setImmediate(r));
        }

        // 1ms before nextTryAt: auto sync MUST wait without calling network!
        clock.advance(expectedSteps[i] - 1);
        const blocked = await engine.syncPlan(planId, null, { manual: false });
        assert.equal(blocked.code, "BACKOFF_WAITING", `Auto sync 1ms before step ${i + 1} expiry must wait`);
        assert.equal(getCalls, prevCalls + 1, "Auto sync during backoff must fire 0 network requests");

        // Advance final 1ms to reach exact nextTryAt
        clock.advance(1);
      }

      // Part B: 429 Retry-After = 90s floor on plan blocks BOTH auto AND manual retries!
      getMode = "429";
      const t429 = clock.now();
      const callsBefore429 = getCalls;
      const r429 = await engine.syncPlan(planId, null, { manual: false });
      assert.equal(r429.code, "TRANSIENT");
      assert.equal(r429.retryFloor, t429 + 90000, "429 Retry-After 90s floor must be recorded");
      assert.equal(getCalls, callsBefore429 + 1);

      clock.advance(45000); // Still 45s below 90s floor
      const manualBlocked = await engine.syncPlan(planId, null, { manual: true });
      assert.equal(manualBlocked.code, "RATE_LIMITED_FLOOR", "Manual retry MUST respect 429 90s floor");
      const autoBlocked = await engine.syncPlan(planId, null, { manual: false });
      assert.equal(autoBlocked.code, "RATE_LIMITED_FLOOR", "Auto retry MUST respect 429 90s floor");
      assert.equal(getCalls, callsBefore429 + 1, "Zero requests allowed before 429 floor expires");

      // Part C: Account-level list 429 floor blocks manual reconcile too
      listMode = "429";
      const tList429 = clock.now();
      const listBefore = listCalls;
      const rListFail = await engine.reconcile({ manual: true });
      assert.equal(rListFail.ok, false);
      assert.equal(listCalls, listBefore + 1);
      const profAfterList = await sharedLedger.getProfile(owner);
      assert.equal(profAfterList.listRetryFloor, tList429 + 90000);

      clock.advance(30000);
      const rListManualBlocked = await engine.reconcile({ manual: true });
      assert.equal(rListManualBlocked.code, "RATE_LIMITED_FLOOR", "Manual reconcile MUST respect account list 429 floor");
      assert.equal(listCalls, listBefore + 1);

      // Part D: notifyOffline clears timers while keeping persisted backoff; notifyOnline recovers cleanly in 1 pass
      sb.navigator.onLine = false;
      engine.notifyOffline();
      assert.equal(clock.pendingCount(), 0, "notifyOffline must clear active timers");
      const profStill = await sharedLedger.getProfile(owner);
      assert.ok(profStill.listRetryFloor > 0, "notifyOffline must preserve persisted retry records");

      // Advance past both 90s floors and the 300s plan backoff, then come back online
      clock.advance(250000);
      listMode = "ok";
      getMode = "ok";
      sb.navigator.onLine = true;
      const callsBeforeOnline = getCalls;
      engine.notifyOnline();
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(getCalls, callsBeforeOnline + 1, "notifyOnline must recover cleanly in a single pass");
      assert.ok(localMap.has(planId), "Plan must be pulled and saved locally after recovery");
      const profCleared = await sharedLedger.getProfile(owner);
      assert.equal(profCleared.listRetryFloor || 0, 0, "Successful reconcile clears listRetryFloor");
      assert.equal((profCleared.planRetries && profCleared.planRetries[planId]) || null, null, "Successful sync clears planRetries entry");
      engine.dispose();

      // Verify guest-visible offline prefix in src/app.js
      const appSrc = fs.readFileSync(path.join(REPO_ROOT, "src/app.js"), "utf8");
      assert.ok(appSrc.includes('global.addEventListener("offline"'), "app.js must bind offline listener");
      assert.ok(appSrc.includes('var offlinePrefix = isOfflineNow ? "当前离线 · " : "";'), "Guest storage status must show visible offline prefix without lying about save state");
    }
  },
  {
    id: "S06-P1-AND-S08-SELFHOSTED-HTTP-SESSIONS",
    title: "S06(P1) conditional ETag/304/Vary/gzip;q=0/HEAD + S08 52-session pagination, earliest current pin & expired/revoked filtering",
    fn: async () => {
      const port = 19461;
      allowLoopbackPort(port);
      const pubKey = ["sb_publish", "able_P12TestKey9876543210"].join("");
      const jwtSec = "fedcba9876543210fedcba9876543210fedcba9876543210";
      const pubOrigin = "https://sync.example.invalid";
      let proc = null;
      try {
        await withTempDir("p12-serve-", async (tmpDir) => {
          const dataDir = path.join(tmpDir, "data");
          const staticDir = path.join(tmpDir, "public");
          fs.mkdirSync(path.join(staticDir, "src"), { recursive: true });
          const origJs = "// S06(P1) static asset payload " + "x".repeat(2048) + "\n";
          fs.writeFileSync(path.join(staticDir, "index.html"), "<!doctype html><title>p12</title>\n", "utf8");
          fs.writeFileSync(path.join(staticDir, "src", "data.js"), origJs, "utf8");
          fs.writeFileSync(path.join(staticDir, "sw.js"), "// sw v16 test\n", "utf8");

          proc = spawn(process.execPath, [path.join(REPO_ROOT, "cloud/selfhosted-server/serve.mjs")], {
            cwd: tmpDir,
            env: {
              ...process.env,
              HOST: "127.0.0.1",
              PORT: String(port),
              DATA_DIR: dataDir,
              STATIC_DIR: staticDir,
              PUBLIC_URL: pubOrigin,
              PUBLISHABLE_KEY: pubKey,
              JWT_SECRET: jwtSec
            },
            stdio: ["ignore", "pipe", "pipe"]
          });
          await waitForHealth(port, 8000);

          // --- S06(P1) Static HTTP caching, ETag, Vary, q=0, HEAD ---
          const g1 = await rawHttpRequest({
            port,
            reqPath: "/src/data.js",
            headers: { Origin: pubOrigin, "Accept-Encoding": "gzip, deflate" }
          });
          assert.equal(g1.status, 200);
          assert.equal(g1.headers["cache-control"], "no-cache");
          assert.equal(g1.headers["content-encoding"], "gzip");
          const etag1 = g1.headers["etag"];
          assert.match(etag1, /^W\/"[0-9a-f]{24}"$/, `Expected weak ETag, got ${etag1}`);
          const vary1 = String(g1.headers["vary"] || "").toLowerCase();
          assert.ok(vary1.includes("origin") && vary1.includes("accept-encoding"), `Vary must merge Origin & Accept-Encoding: ${vary1}`);
          assert.ok(String(g1.headers["access-control-expose-headers"] || "").toLowerCase().includes("retry-after"), "CORS must expose Retry-After");

          // Identity & gzip;q=0 must NOT send Content-Encoding: gzip and MUST share same weak ETag
          const gQ0 = await rawHttpRequest({
            port,
            reqPath: "/src/data.js",
            headers: { Origin: pubOrigin, "Accept-Encoding": "gzip;q=0, identity;q=1" }
          });
          assert.equal(gQ0.status, 200);
          assert.equal(gQ0.headers["content-encoding"], undefined, "gzip;q=0 must return uncompressed identity");
          assert.equal(gQ0.headers["etag"], etag1, "Identity and gzip must share same weak ETag");

          // Repeat GET with matching If-None-Match -> 304 Not Modified, empty body, preserves Cache-Control/ETag/Vary
          const g304 = await rawHttpRequest({
            port,
            reqPath: "/src/data.js",
            headers: { Origin: pubOrigin, "Accept-Encoding": "gzip", "If-None-Match": etag1 }
          });
          assert.equal(g304.status, 304);
          assert.equal(g304.buf.length, 0);
          assert.equal(g304.headers["etag"], etag1);
          assert.equal(g304.headers["cache-control"], "no-cache");
          assert.ok(String(g304.headers["vary"] || "").toLowerCase().includes("accept-encoding"));

          // HEAD with Accept-Encoding: gzip -> 200, empty body, exact compressed Content-Length matching GET
          const hGzip = await rawHttpRequest({
            port,
            method: "HEAD",
            reqPath: "/src/data.js",
            headers: { Origin: pubOrigin, "Accept-Encoding": "gzip" }
          });
          assert.equal(hGzip.status, 200);
          assert.equal(hGzip.buf.length, 0);
          assert.equal(hGzip.headers["content-encoding"], "gzip");
          assert.equal(Number(hGzip.headers["content-length"]), g1.buf.length, "HEAD Content-Length must equal actual gzip GET length");

          const h304 = await rawHttpRequest({
            port,
            method: "HEAD",
            reqPath: "/src/data.js",
            headers: { Origin: pubOrigin, "If-None-Match": etag1 }
          });
          assert.equal(h304.status, 304);
          assert.equal(h304.buf.length, 0);

          // sw.js uses no-cache + weak ETag
          const gSw = await rawHttpRequest({ port, reqPath: "/sw.js" });
          assert.equal(gSw.status, 200);
          assert.equal(gSw.headers["cache-control"], "no-cache");
          assert.match(String(gSw.headers["etag"] || ""), /^W\/"[0-9a-f]{24}"$/);

          // Change 1 byte of static file -> old If-None-Match yields 200 + new ETag
          fs.writeFileSync(path.join(staticDir, "src", "data.js"), origJs + "!", "utf8");
          const gChanged = await rawHttpRequest({
            port,
            reqPath: "/src/data.js",
            headers: { Origin: pubOrigin, "If-None-Match": etag1 }
          });
          assert.equal(gChanged.status, 200);
          assert.notEqual(gChanged.headers["etag"], etag1, "1-byte change must yield new ETag");

          // API endpoints MUST stay no-store with NO ETag
          const gApi = await rawHttpRequest({ port, reqPath: "/api/health" });
          assert.equal(gApi.status, 200);
          assert.equal(gApi.headers["cache-control"], "no-store");
          assert.equal(gApi.headers["etag"], undefined);

          // --- S08 Sessions: 51+ sessions, earliest current pinned, revoked/expired/rotated/other-user filtered ---
          const signupRes = await rawHttpRequest({
            port,
            method: "POST",
            reqPath: "/auth/v1/signup",
            headers: { Origin: pubOrigin, "Content-Type": "application/json", apikey: pubKey },
            body: JSON.stringify({ email: "s08-owner@example.invalid", password: "TestPassword123!" })
          });
          assert.equal(signupRes.status, 200, `Signup failed: ${signupRes.text}`);
          const accessToken = signupRes.json.access_token;
          const userId = signupRes.json.user.id;
          const jwtPayload = JSON.parse(Buffer.from(accessToken.split(".")[1], "base64url").toString("utf8"));
          const currentSid = jwtPayload.sid;
          assert.ok(currentSid, "JWT must carry sid");

          // Seed isolated temp SQLite directly: make currentSid the EARLIEST session, add 50 newer active sessions + 3 invalid + 1 other user
          const dbPath = path.join(dataDir, "workbench-sync.sqlite3");
          const db = new DatabaseSync(dbPath);
          const nowSec = Math.floor(Date.now() / 1000);
          const futureExp = nowSec + 3600 * 24;
          const pastExp = nowSec - 3600;
          db.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").run("2026-01-01T00:00:00.000Z", currentSid);

          const insSess = db.prepare("INSERT INTO sessions (id, user_id, family_id, created_at, revoked_at) VALUES (?, ?, ?, ?, ?)");
          const insRt = db.prepare("INSERT INTO refresh_tokens (token_hash, session_id, user_id, family_id, created_at, expires_at, rotated_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");

          for (let i = 1; i <= 50; i++) {
            const sid = crypto.randomUUID();
            const fam = crypto.randomUUID();
            const ts = new Date(Date.parse("2026-06-01T00:00:00.000Z") + i * 60000).toISOString();
            insSess.run(sid, userId, fam, ts, null);
            insRt.run(crypto.randomBytes(32).toString("hex"), sid, userId, fam, ts, futureExp, null, null);
          }

          // Invalid sessions for same user (must ALL be excluded!)
          const revokedSid = crypto.randomUUID();
          insSess.run(revokedSid, userId, crypto.randomUUID(), "2027-01-01T00:00:00.000Z", "2027-01-02T00:00:00.000Z");

          const expiredSid = crypto.randomUUID();
          const expiredFam = crypto.randomUUID();
          insSess.run(expiredSid, userId, expiredFam, "2027-01-02T00:00:00.000Z", null);
          insRt.run(crypto.randomBytes(32).toString("hex"), expiredSid, userId, expiredFam, "2027-01-02T00:00:00.000Z", pastExp, null, null);

          const rotatedSid = crypto.randomUUID();
          const rotatedFam = crypto.randomUUID();
          insSess.run(rotatedSid, userId, rotatedFam, "2027-01-03T00:00:00.000Z", null);
          insRt.run(crypto.randomBytes(32).toString("hex"), rotatedSid, userId, rotatedFam, "2027-01-03T00:00:00.000Z", futureExp, "2027-01-03T01:00:00.000Z", null);

          // Another user's active session (must NEVER leak)
          const otherUid = crypto.randomUUID();
          const otherSid = crypto.randomUUID();
          const otherFam = crypto.randomUUID();
          db.prepare("INSERT INTO users (id, email, email_norm, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(
            otherUid, "other@example.invalid", "other@example.invalid", "scrypt:16384:8:1:aa:bb", "2027-01-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z"
          );
          insSess.run(otherSid, otherUid, otherFam, "2027-01-04T00:00:00.000Z", null);
          insRt.run(crypto.randomBytes(32).toString("hex"), otherSid, otherUid, otherFam, "2027-01-04T00:00:00.000Z", futureExp, null, null);
          db.close();

          const sessRes = await rawHttpRequest({
            port,
            reqPath: "/auth/v1/sessions",
            headers: { Origin: pubOrigin, apikey: pubKey, Authorization: `Bearer ${accessToken}` }
          });
          assert.equal(sessRes.status, 200, `Sessions fetch failed: ${sessRes.text}`);
          assert.equal(sessRes.json.hasMore, true, "51 active sessions must report hasMore=true");
          assert.equal(sessRes.json.sessions.length, 50, "Sessions list must cap cleanly at 50");
          assert.equal(sessRes.json.sessions[0].id, currentSid, "Earliest current session MUST be pinned first");
          assert.equal(sessRes.json.sessions[0].current, true);

          const returnedIds = new Set(sessRes.json.sessions.map((s) => s.id));
          assert.equal(returnedIds.size, 50, "Returned session IDs must be deduplicated");
          assert.equal(returnedIds.has(revokedSid), false, "Revoked session must be excluded");
          assert.equal(returnedIds.has(expiredSid), false, "Expired-refresh session must be excluded");
          assert.equal(returnedIds.has(rotatedSid), false, "Rotated-only session must be excluded");
          assert.equal(returnedIds.has(otherSid), false, "Other user's session must never leak");

          // Verify client forwarding + neutral wording
          const accSrc = fs.readFileSync(path.join(REPO_ROOT, "src/account.js"), "utf8");
          assert.ok(accSrc.includes("hasMore: !!resp.json.hasMore"), "account.js must forward hasMore");
          const appSrc = fs.readFileSync(path.join(REPO_ROOT, "src/app.js"), "utf8");
          assert.ok(appSrc.includes("登录会话"), "UI must use neutral '登录会话' wording");
          assert.ok(appSrc.includes("hasMore"), "UI must display truncation scope note when hasMore=true");
        });
      } finally {
        if (proc && !proc.killed) try { proc.kill(); } catch {}
        disallowLoopbackPort(port);
      }
    }
  },
  {
    id: "R04-SAFE-SW-UPDATE-BRIDGE",
    title: "R04 never shows upgrade banner on first install, emits waiting on upgrade, handles register failure, and uses zero forced skipWaiting/reload",
    fn: async () => {
      const html = fs.readFileSync(path.join(REPO_ROOT, "index.html"), "utf8");
      const m = html.match(/<script id="sw-register">([\s\S]*?)<\/script>/);
      assert.ok(m, "index.html must contain #sw-register script");
      const swScript = m[1];

      const runSwRegisterSim = async ({ initialController, regWaiting, triggerInstall, rejectRegister }) => {
        const events = [];
        let loadHandler = null;
        let updatefoundHandler = null;
        let statechangeHandler = null;
        const swObj = {
          state: "installing",
          addEventListener: (ev, fn) => { if (ev === "statechange") statechangeHandler = fn; }
        };
        const regObj = {
          waiting: regWaiting ? {} : null,
          installing: triggerInstall ? swObj : null,
          addEventListener: (ev, fn) => { if (ev === "updatefound") updatefoundHandler = fn; }
        };
        const sb = {
          location: { protocol: "https:", hostname: "study.example.invalid" },
          navigator: {
            serviceWorker: {
              controller: initialController ? {} : null,
              register: () => (rejectRegister ? Promise.reject(new Error("blocked")) : Promise.resolve(regObj)),
              addEventListener: () => {}
            }
          },
          addEventListener: (ev, fn) => { if (ev === "load") loadHandler = fn; }
        };
        sb.window = sb;
        vm.createContext(sb);
        vm.runInContext(swScript, sb);
        sb.window.__wbSwUpdateBridge.onState((st) => events.push(st));
        if (loadHandler) loadHandler();
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setImmediate(r));
        if (triggerInstall && updatefoundHandler) {
          updatefoundHandler();
          swObj.state = "installed";
          if (statechangeHandler) statechangeHandler();
        }
        return { state: sb.window.__wbSwUpdateBridge.state, events };
      };

      // 1. First install (controller=null) transitions to installed -> MUST NOT emit waiting!
      const firstInstall = await runSwRegisterSim({ initialController: false, regWaiting: true, triggerInstall: true });
      assert.equal(firstInstall.events.includes("waiting"), false, "First install must never show upgrade banner");

      // 2. Existing controller + waiting worker -> emits waiting!
      const upgradeWaiting = await runSwRegisterSim({ initialController: true, regWaiting: true, triggerInstall: false });
      assert.equal(upgradeWaiting.state, "waiting", "Upgrade with waiting worker must emit waiting");

      // 3. Existing controller + updatefound -> installed -> emits waiting!
      const upgradeFound = await runSwRegisterSim({ initialController: true, regWaiting: false, triggerInstall: true });
      assert.equal(upgradeFound.state, "waiting", "Upgrade via updatefound->installed must emit waiting");

      // 4. Register failure -> emits register_failed
      const regFailed = await runSwRegisterSim({ initialController: false, rejectRegister: true });
      assert.equal(regFailed.state, "register_failed");

      // 5. sw.js has ZERO skipWaiting() and ZERO clients.claim()
      const swSrc = fs.readFileSync(path.join(REPO_ROOT, "sw.js"), "utf8");
      const swCodeOnly = swSrc.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
      assert.equal(swCodeOnly.includes("skipWaiting("), false, "sw.js must not call skipWaiting()");
      assert.equal(swCodeOnly.includes("clients.claim("), false, "sw.js must not call clients.claim()");

      // 6. app.js banner text, flushAndConfirm guard, and zero forced reload
      const appSrc = fs.readFileSync(path.join(REPO_ROOT, "src/app.js"), "utf8");
      assert.ok(appSrc.includes("新版已就绪，保存后重新打开"), "R04 banner copy missing");
      const idxSw = appSrc.indexOf("function wireSwUpdatePrompt");
      assert.ok(idxSw > 0, "wireSwUpdatePrompt missing in app.js");
      const swSlice = appSrc.slice(idxSw, idxSw + 4200);
      assert.ok(swSlice.includes("flushAndConfirm"), "R04 update prompt must flushAndConfirm before advising reopen");
      assert.ok(swSlice.includes('st === "controller_changed" && userRequestedReopen && !reloadedOnce'), "R04 must only reload once after explicit user save & controller change");
    }
  },
  {
    id: "S05-FEISHU-CACHE-AND-BUDGET",
    title: "S05 caches redacted Feishu status for 10s, invalidates on config change, enforces 15s/90s budget, and dedupes UI calls",
    fn: () => {
      const psScript = `
        $RootDir = '${REPO_ROOT.replace(/'/g, "''")}'
        $DataDir = Join-Path $env:TEMP ('wb-p12-s05-' + [Guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
        $Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        . (Join-Path $RootDir 'feishu-bridge.ps1')
        try {
          # Override CLI path & function in memory so ZERO real processes or Feishu calls occur
          $script:LarkCliExe = (Join-Path $RootDir 'feishu-bridge.ps1')
          $script:CliCalls = 0
          function Invoke-LarkCli {
            param([string[]]$ArgList, [string]$StdinText = $null, [int]$TimeoutMs = 30000)
            $script:CliCalls++
            if ($ArgList[0] -eq '--version') {
              return @{ ok = $true; exitCode = 0; stdout = 'lark-cli version 0.9.9-stub'; stderr = ''; json = $null; error = '' }
            }
            return @{ ok = $true; exitCode = 0; stdout = '{}'; stderr = ''; json = @{ data = @{ configured = $false } }; error = '' }
          }

          $s1 = Get-FeishuStatusPayload
          if (-not $s1.ok) { throw 'First status failed' }
          if ($script:CliCalls -ne 2) { throw "Expected 2 CLI calls on cold read, got $($script:CliCalls)" }

          # Immediate second call MUST hit 10s cache (0 new CLI calls!)
          $s2 = Get-FeishuStatusPayload
          if ($script:CliCalls -ne 2) { throw "Expected cache hit (still 2 calls), got $($script:CliCalls)" }

          # Invalidation MUST force refresh on next read
          Invalidate-FeishuStatusCache
          $s3 = Get-FeishuStatusPayload
          if ($script:CliCalls -ne 4) { throw "Expected 4 CLI calls after invalidation, got $($script:CliCalls)" }

          # Budget math verification
          $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
          if ((Get-RemainingBudgetMs -DeadlineMs ($nowMs - 50) -StepCapMs 20000) -ne 0) { throw 'Expired deadline must return 0' }
          $tight = Get-RemainingBudgetMs -DeadlineMs ($nowMs + 3000) -StepCapMs 20000
          if ($tight -le 0 -or $tight -gt 3000) { throw "Tight budget out of range: $tight" }
          if ((Get-RemainingBudgetMs -DeadlineMs ($nowMs + 90000) -StepCapMs 20000) -ne 20000) { throw 'Ample budget must cap at stepCap' }

          # Expired 90s batch deadline stops Invoke-SafeBatchWrite BEFORE spawning any CLI!
          $callsBeforeBatch = $script:CliCalls
          $bw = Invoke-SafeBatchWrite -BaseToken 'bascnStub' -TableId 'tblStub' -Action '+record-batch-create' -BodyObj @{ create_records = @() } -DeadlineMs ($nowMs - 10)
          if ($bw.ok -ne $false) { throw 'Expired batch write must fail' }
          if ($script:CliCalls -ne $callsBeforeBatch) { throw 'Expired batch write must make 0 CLI calls' }

          Write-Output 'S05_BRIDGE_OK'
        } finally {
          Remove-Item $DataDir -Recurse -Force -ErrorAction SilentlyContinue
        }
      `;
      if (process.platform === "win32") {
        const out = execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript], { encoding: "utf8" });
        assert.ok(out.includes("S05_BRIDGE_OK"), `Unexpected S05 output: ${out}`);
      } else {
        const fsSrc = fs.readFileSync(path.join(REPO_ROOT, "feishu-bridge.ps1"), "utf8");
        assert.ok(fsSrc.includes("function Get-RemainingBudgetMs"), "feishu-bridge.ps1 must define Get-RemainingBudgetMs");
        assert.ok(fsSrc.includes("function Invalidate-FeishuStatusCache"), "feishu-bridge.ps1 must define Invalidate-FeishuStatusCache");
      }

      // Verify UI in-flight dedupe in src/app.js
      const appSrc = fs.readFileSync(path.join(REPO_ROOT, "src/app.js"), "utf8");
      const idxRef = appSrc.indexOf("function refreshFeishuStatus()");
      const refSlice = appSrc.slice(idxRef, idxRef + 900);
      assert.ok(refSlice.includes("feishuStatusInFlight"), "refreshFeishuStatus must deduplicate concurrent requests");
    }
  },
  {
    id: "R06-DOCS-AND-DISPLAY-NAMES",
    title: "R06 unifies 3-tier doc ordering, strips unprovable claims, and unifies generic display names to '学习工作台'",
    fn: () => {
      const readme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
      const cloudReadme = fs.readFileSync(path.join(REPO_ROOT, "cloud/README.md"), "utf8");
      const supaDoc = fs.readFileSync(path.join(REPO_ROOT, "cloud/SUPABASE_SETUP.md"), "utf8");
      const buildPs = fs.readFileSync(path.join(REPO_ROOT, "build-app.ps1"), "utf8");

      // All 4 guides must eliminate banned unprovable claims
      const banned = ["零误报", "永久免费", "只返回布尔", "选择分支根目录"];
      for (const [name, content] of [["README.md", readme], ["cloud/README.md", cloudReadme], ["cloud/SUPABASE_SETUP.md", supaDoc], ["build-app.ps1", buildPs]]) {
        for (const phrase of banned) {
          assert.equal(content.includes(phrase), false, `${name} still contains unprovable/deprecated phrase: ${phrase}`);
        }
      }

      // 3-tier order check in README.md & cloud/README.md
      const r1 = readme.indexOf("直接本机学习");
      const r2 = readme.indexOf("换设备继续学");
      const r3 = readme.indexOf("自愿分享");
      assert.ok(r1 >= 0 && r2 > r1 && r3 > r2, "README.md must present 3-tier order: 直接本机学习 -> 换设备继续学 -> 自愿分享");
      const c1 = cloudReadme.indexOf("先在本机直接学习");
      const c2 = cloudReadme.indexOf("换设备接着学");
      const c3 = cloudReadme.indexOf("自愿分享");
      assert.ok(c1 >= 0 && c2 > c1 && c3 > c2, "cloud/README.md must present 3-tier order: 先在本机直接学习 -> 换设备接着学 -> 自愿分享");
      for (const [name, content] of [["README.md", readme], ["cloud/README.md", cloudReadme]]) {
        assert.ok(content.includes("TechClub"), `${name} must list TechClub self-hosted as primary path`);
        assert.ok(content.includes("Supabase"), `${name} must list Supabase as compatible option`);
        assert.ok(content.includes("100"), `${name} must document 100-plan quota`);
      }

      // Supabase doc must include profile-schema.sql & missing-table degradation
      assert.ok(supaDoc.includes("profile-schema.sql"), "SUPABASE_SETUP.md must cover optional profile-schema.sql");
      assert.ok(supaDoc.includes("降级"), "SUPABASE_SETUP.md must document profile missing-table graceful degradation");

      // build-app.ps1 ZIP quickstart must cover all 3 tiers & NOT rely on omitted cloud docs
      assert.ok(buildPs.includes("直接本机学习") && buildPs.includes("换设备继续学") && buildPs.includes("自愿分享"), "ZIP quickstart must cover 3 tiers");

      // Unified generic display names (without touching packageId or Route B demo title)
      const manifestXml = fs.readFileSync(path.join(REPO_ROOT, "android/app/src/main/AndroidManifest.xml"), "utf8");
      assert.ok(manifestXml.includes('android:label="学习工作台"'), "AndroidManifest label must be 学习工作台");
      const gradleSrc = fs.readFileSync(path.join(REPO_ROOT, "android/app/build.gradle"), "utf8");
      assert.ok(gradleSrc.includes('applicationId "io.github.winter2027.workbench"'), "applicationId must remain untouched");
      const startBat = fs.readFileSync(path.join(REPO_ROOT, "启动工作台.bat"), "utf8");
      const installBat = fs.readFileSync(path.join(REPO_ROOT, "安装桌面应用.bat"), "utf8");
      const installPs = fs.readFileSync(path.join(REPO_ROOT, "install-shortcut.ps1"), "utf8");
      assert.ok(startBat.includes("学习工作台"), "启动工作台.bat must use unified display name");
      assert.ok(installBat.includes("学习工作台"), "安装桌面应用.bat must use unified display name");
      assert.ok(installPs.includes("学习工作台"), "install-shortcut.ps1 must use unified display name");
    }
  }
]);
