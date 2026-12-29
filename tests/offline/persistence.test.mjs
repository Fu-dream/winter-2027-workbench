#!/usr/bin/env node
/**
 * P0-1 Offline Regression Suite (`persistence` group):
 *   F08 (OS named Mutex single-writer, same-dir reuse, /api/state strict CAS)
 *   F09 (non-disk authoritative LegacyStore localStorage compare-and-write guard + Route B self-check 21/21)
 *   F03 (legacy-link CAS: idempotent same-P, 409 same-owner-different-P, 409 other-owner, 403 non-owner unlink)
 *   F05 (profile atomic CAS, remoteAckAdvanceOnly preserving newer local edit, strict wb_profiles_v1 receipts)
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { execFileSync, spawn } from "node:child_process";
import {
  REPO_ROOT,
  allowLoopbackPort,
  assert,
  disallowLoopbackPort,
  runSuite,
  withTempDir
} from "./helpers/sandbox-harness.mjs";

function loadBrowserScriptsInSandbox(scriptRelPaths, extraGlobals = {}) {
  const lsMap = new Map();
  const localStorage = {
    get length() { return lsMap.size; },
    key: (i) => Array.from(lsMap.keys())[i] ?? null,
    getItem: (k) => (lsMap.has(String(k)) ? lsMap.get(String(k)) : null),
    setItem: (k, v) => { lsMap.set(String(k), String(v)); },
    removeItem: (k) => { lsMap.delete(String(k)); },
    clear: () => { lsMap.clear(); },
    _map: lsMap
  };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    Response,
    Headers,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    Uint16Array,
    Uint32Array,
    ArrayBuffer,
    DataView,
    Blob,
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    crypto: globalThis.crypto,
    localStorage,
    location: { protocol: "https:", hostname: "study.example.invalid", origin: "https://study.example.invalid", pathname: "/", search: "" },
    navigator: { onLine: true },
    isSecureContext: true,
    addEventListener: () => {},
    removeEventListener: () => {},
    ...extraGlobals
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const rel of scriptRelPaths) {
    const code = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    vm.runInContext(code, sandbox, { filename: rel });
  }
  return sandbox;
}

async function waitForHealth(port, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "";
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) return await r.json();
      lastErr = `HTTP ${r.status}`;
    } catch (e) {
      lastErr = e && e.message ? e.message : String(e);
    }
    await new Promise((res) => setTimeout(res, 150));
  }
  throw new Error(`Timed out waiting for server.ps1 health on port ${port} (lastErr=${lastErr})`);
}

await runSuite("P0-1 persistence", [
  {
    id: "P0-1-SYNTAX",
    title: "All 8 frontend JS files pass node --check; server.ps1 passes PowerShell AST and keeps UTF-8 BOM",
    fn: () => {
      const jsFiles = [
        "src/plans/route-b-140h.js", "src/data.js", "src/store.js",
        "src/account.js", "src/cloud-sync.js", "src/gamification.js",
        "src/app.js", "sw.js"
      ];
      for (const f of jsFiles) {
        execFileSync(process.execPath, ["--check", path.join(REPO_ROOT, f)], { stdio: "pipe" });
      }
      const rawPs = fs.readFileSync(path.join(REPO_ROOT, "server.ps1"));
      assert.equal(rawPs[0] === 0xef && rawPs[1] === 0xbb && rawPs[2] === 0xbf, true, "server.ps1 must keep UTF-8 BOM");
      const psAstCmd = `
        $errs = $null
        [System.Management.Automation.Language.Parser]::ParseFile('${path.join(REPO_ROOT, "server.ps1").replace(/'/g, "''")}', [ref]$null, [ref]$errs) | Out-Null
        if ($errs.Count -gt 0) { Write-Error ($errs | Out-String); exit 1 }
      `;
      execFileSync("powershell.exe", ["-NoProfile", "-Command", psAstCmd], { stdio: "pipe" });
    }
  },
  {
    id: "F08-F03-DISK",
    title: "Isolated server.ps1 enforces OS directory Mutex single-writer, strict /api/state CAS, and legacy-link owner/plan guards",
    fn: async () => {
      const testPort = 19427;
      for (let p = testPort; p <= testPort + 2; p++) allowLoopbackPort(p);
      let proc1 = null;
      try {
        await withTempDir("f08-server", async (tmpDir) => {
          fs.copyFileSync(path.join(REPO_ROOT, "server.ps1"), path.join(tmpDir, "server.ps1"));
          fs.copyFileSync(path.join(REPO_ROOT, "index.html"), path.join(tmpDir, "index.html"));

          proc1 = spawn("powershell.exe", [
            "-NoProfile", "-ExecutionPolicy", "Bypass",
            "-File", path.join(tmpDir, "server.ps1"),
            "-Port", String(testPort), "-NoBrowser"
          ], { cwd: tmpDir, stdio: "pipe" });

          const health = await waitForHealth(testPort, 10000);
          assert.equal(health.ok, true);
          assert.equal(health.port, testPort);
          assert.match(health.growthRootTag, /^[0-9a-f]{32}$/);

          const base = `http://127.0.0.1:${testPort}`;
          const originHdr = { "Origin": base, "Content-Type": "application/json; charset=utf-8" };
          const minimalState = JSON.stringify({ schemaVersion: 2, tasks: {}, exams: {}, timeLogs: [], mistakes: [] });

          // 1. Absent file WITHOUT expected rev -> 409 MISSING_EXPECTED_REV
          const rNoHdr = await fetch(`${base}/api/state`, { method: "POST", headers: originHdr, body: minimalState });
          assert.equal(rNoHdr.status, 409);

          // 2. Absent file WITH stale rev -> 409 FILE_MISSING (refuse recreating moved file)
          const rStale = await fetch(`${base}/api/state`, { method: "POST", headers: { ...originHdr, "X-Expected-State-Rev": "deadbeef12345678" }, body: minimalState });
          assert.equal(rStale.status, 409);
          const dStale = await rStale.json();
          assert.equal(dStale.code, "FILE_MISSING");

          // 3. Absent file WITH __absent__ -> 200 created
          const rCreate = await fetch(`${base}/api/state`, { method: "POST", headers: { ...originHdr, "X-Expected-State-Rev": "__absent__" }, body: minimalState });
          assert.equal(rCreate.status, 200);
          const dCreate = await rCreate.json();
          assert.ok(dCreate.diskRevision && dCreate.diskRevision.length === 16);

          // 4. Existing file WITHOUT rev or WITH __absent__ -> 409 CONFLICT
          const rMissing = await fetch(`${base}/api/state`, { method: "POST", headers: originHdr, body: minimalState });
          assert.equal(rMissing.status, 409);
          const rAbs2 = await fetch(`${base}/api/state`, { method: "POST", headers: { ...originHdr, "X-Expected-State-Rev": "__absent__" }, body: minimalState });
          assert.equal(rAbs2.status, 409);

          // 5. Existing file WITH matching rev -> 200 updated + backup created
          const state2 = JSON.stringify({ schemaVersion: 2, tasks: { w1_t1: { status: "independent" } }, exams: {}, timeLogs: [], mistakes: [] });
          const rUpd = await fetch(`${base}/api/state`, { method: "POST", headers: { ...originHdr, "X-Expected-State-Rev": dCreate.diskRevision }, body: state2 });
          assert.equal(rUpd.status, 200);
          assert.equal(fs.existsSync(path.join(tmpDir, "data", "state.backup.json")), true);

          // 6. Second server.ps1 on SAME directory must reuse & exit 0 (never open a second writer on port+1!)
          execFileSync("powershell.exe", [
            "-NoProfile", "-ExecutionPolicy", "Bypass",
            "-File", path.join(tmpDir, "server.ps1"),
            "-Port", String(testPort), "-NoBrowser"
          ], { cwd: tmpDir, stdio: "pipe", timeout: 8000 });
          let secondPortListening = false;
          try {
            const probe2 = await fetch(`http://127.0.0.1:${testPort + 1}/api/health`);
            if (probe2.ok) secondPortListening = true;
          } catch {}
          assert.equal(secondPortListening, false, "Second process must NOT bind a second port for the same data directory");

          // 7. F03 legacy-link guards
          const ownerA = "a".repeat(64);
          const ownerB = "b".repeat(64);
          const pid1 = "p_" + "1".repeat(32);
          const pid2 = "p_" + "2".repeat(32);

          const lk1 = await fetch(`${base}/api/account-legacy-link`, {
            method: "POST",
            headers: originHdr,
            body: JSON.stringify({ expectedGeneration: 0, owner: ownerA, planId: pid1 })
          });
          assert.equal(lk1.status, 200);
          const lk1Data = await lk1.json();
          assert.equal(lk1Data.link.linkGeneration, 1);

          // Idempotent repeat enable same (ownerA, pid1)
          const lkIdem = await fetch(`${base}/api/account-legacy-link`, {
            method: "POST",
            headers: originHdr,
            body: JSON.stringify({ expectedGeneration: 1, owner: ownerA, planId: pid1 })
          });
          assert.equal(lkIdem.status, 200);
          assert.equal((await lkIdem.json()).idempotent, true);

          // Same owner linking different planId without unlink -> 409 ALREADY_LINKED_DIFFERENT_PLAN
          const lkDiffP = await fetch(`${base}/api/account-legacy-link`, {
            method: "POST",
            headers: originHdr,
            body: JSON.stringify({ expectedGeneration: 1, owner: ownerA, planId: pid2 })
          });
          assert.equal(lkDiffP.status, 409);
          assert.equal((await lkDiffP.json()).code, "ALREADY_LINKED_DIFFERENT_PLAN");

          // Other owner attempting link -> 409 OWNER_CONFLICT
          const lkOther = await fetch(`${base}/api/account-legacy-link`, {
            method: "POST",
            headers: originHdr,
            body: JSON.stringify({ expectedGeneration: 1, owner: ownerB, planId: pid2 })
          });
          assert.equal(lkOther.status, 409);
          assert.equal((await lkOther.json()).code, "OWNER_CONFLICT");

          // Non-owner attempting unlink -> 403 OWNER_MISMATCH
          const lkUnlinkBad = await fetch(`${base}/api/account-legacy-link`, {
            method: "POST",
            headers: originHdr,
            body: JSON.stringify({ expectedGeneration: 1, owner: null, planId: null, actorOwner: ownerB })
          });
          assert.equal(lkUnlinkBad.status, 403);

          // Owner A unlinks cleanly
          const lkUnlinkOk = await fetch(`${base}/api/account-legacy-link`, {
            method: "POST",
            headers: originHdr,
            body: JSON.stringify({ expectedGeneration: 1, owner: null, planId: null, actorOwner: ownerA })
          });
          assert.equal(lkUnlinkOk.status, 200);

          // Graceful shutdown
          const sd = await fetch(`${base}/api/shutdown`, { method: "POST", headers: originHdr });
          assert.equal(sd.status, 200);
          await new Promise((res) => setTimeout(res, 300));
        });
      } finally {
        if (proc1 && !proc1.killed) {
          try { proc1.kill(); } catch {}
        }
        for (let p = testPort; p <= testPort + 2; p++) disallowLoopbackPort(p);
      }
    }
  },
  {
    id: "F09-LEGACY-CAS",
    title: "Non-disk LegacyStore detects concurrent localStorage modification without clobbering, and Route B self-check passes 21/21",
    fn: () => {
      const sb = loadBrowserScriptsInSandbox([
        "src/plans/route-b-140h.js",
        "src/data.js",
        "src/store.js"
      ]);
      const S = sb.WorkbenchStore;
      const sc = S.runSelfCheck();
      assert.equal(sc.ok, true, `Route B self-check failed: ${JSON.stringify(sc)}`);
      assert.ok(sc.checks >= 21);

      const store1 = new S.LegacyStore({ diskAvailable: false });
      store1.mutate((st) => { st.dailyNotes["2027-01-16"] = { win: "tab1-first", blocker: "" }; });
      assert.equal(store1.localSaveOk, true);
      assert.equal(store1._conflictDetected, false);

      // Simulate Tab 2 overwriting localStorage externally
      const tab2Val = JSON.stringify({ ...store1.state, dailyNotes: { "2027-01-16": { win: "tab2-external", blocker: "" } } });
      sb.localStorage.setItem(S.LEGACY_STORAGE_KEY, tab2Val);

      // Tab 1 attempts mutate -> MUST NOT overwrite Tab 2!
      store1.mutate((st) => { st.dailyNotes["2027-01-16"] = { win: "tab1-second", blocker: "" }; });
      assert.equal(store1._conflictDetected, true, "Concurrent tab write must be detected");
      assert.equal(store1.dirty, true);
      assert.equal(sb.localStorage.getItem(S.LEGACY_STORAGE_KEY), tab2Val, "Tab 2 stored data must NOT be clobbered");
      assert.equal(store1.state.dailyNotes["2027-01-16"].win, "tab1-second", "Tab 1 in-memory draft preserved for export");
    }
  },
  {
    id: "F05-PROFILE-CAS-AND-RECEIPTS",
    title: "Profile saveUserProfile atomic CAS preserves newer local edit B on stale echo A, and account.js strictly validates wb_profiles_v1 receipts",
    fn: async () => {
      const sb = loadBrowserScriptsInSandbox([
        "src/plans/route-b-140h.js",
        "src/data.js",
        "src/store.js",
        "src/account.js"
      ]);
      const S = sb.WorkbenchStore;
      const keyTuple = ["android:https://appassets.androidplatform.net", "account", "a".repeat(64)];
      const nowIso = "2027-01-15T10:00:00.000Z";

      // 1. Initial local edit A (localRev=1, dirty=true)
      const r1 = await S.saveUserProfile(keyTuple, {
        profile: { displayName: "编辑A", avatarDataUrl: "", updatedAt: nowIso },
        localRev: 1, baseRev: 0, dirty: true
      }, { expectedLocalRev: 0 });
      assert.equal(r1.ok, true);

      // 2. Concurrent edit B before A's network ack returns (localRev=2, dirty=true)
      const r2 = await S.saveUserProfile(keyTuple, {
        profile: { displayName: "编辑B", avatarDataUrl: "", updatedAt: "2027-01-15T10:00:05.000Z" },
        localRev: 2, baseRev: 0, dirty: true
      }, { expectedLocalRev: 1 });
      assert.equal(r2.ok, true);

      // 3. Stale remote ack for A arrives -> remoteAckAdvanceOnly MUST keep Edit B & dirty=true while advancing baseRev to 1!
      const rAck = await S.saveUserProfile(keyTuple, {
        profile: { displayName: "编辑A", avatarDataUrl: "", updatedAt: nowIso },
        localRev: 1, baseRev: 1, dirty: false
      }, { remoteAckAdvanceOnly: { expectedLocalRev: 1, newBaseRev: 1 } });
      assert.equal(rAck.ok, true);
      assert.equal(rAck.advancedOnly, true);
      assert.equal(rAck.row.profile.displayName, "编辑B", "Newer local Edit B must NOT be overwritten by stale ack A");
      assert.equal(rAck.row.localRev, 2);
      assert.equal(rAck.row.baseRev, 1);
      assert.equal(rAck.row.dirty, true);

      // 4. Stale expectedLocalRev must fail with REV_MISMATCH
      const rConflict = await S.saveUserProfile(keyTuple, {
        profile: { displayName: "旧窗口覆盖", avatarDataUrl: "", updatedAt: nowIso },
        localRev: 2, baseRev: 1, dirty: true
      }, { expectedLocalRev: 1 });
      assert.equal(rConflict.ok, false);
      assert.equal(rConflict.code, "REV_MISMATCH");

      // 5. Strict wb_profiles_v1 receipt validation in WorkbenchAccount
      const sbAcc = loadBrowserScriptsInSandbox([
        "src/plans/route-b-140h.js",
        "src/data.js",
        "src/store.js",
        "src/account.js"
      ], { indexedDB: { open: () => { throw new Error("not used in mock vault"); } } });
      const uid = "11111111-2222-4333-8444-555555555555";
      const fakeOrigin = "https://sync.example.invalid";
      const fakeKey = ["sb_publish", "able_0123456789abcdef012345"].join("");
      let nextMockResp = null;
      const mockFetch = async (url, init) => {
        const u = String(url);
        if (u.includes("/auth/v1/token?grant_type=password")) {
          return new Response(JSON.stringify({
            access_token: "tok_test_1",
            refresh_token: "rt_" + "1".repeat(64),
            expires_in: 3600,
            user: { id: uid, email: "tester@example.invalid", is_anonymous: false, email_confirmed_at: nowIso }
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/auth/v1/user")) {
          return new Response(JSON.stringify({
            id: uid, email: "tester@example.invalid", is_anonymous: false, email_confirmed_at: nowIso
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/rest/v1/wb_profiles_v1")) {
          return nextMockResp();
        }
        throw new Error("Unexpected mock fetch URL: " + u);
      };
      const memVault = {
        _cfg: null,
        getSetting: async (k) => (k === "project" ? memVault._cfg : null),
        putSetting: async (k, v) => { if (k === "project") memVault._cfg = v; },
        deleteSetting: async () => {},
        saveRefreshToken: async () => {},
        loadRefreshToken: async () => null,
        clearRefreshToken: async () => {},
        withLock: async (_n, fn) => fn()
      };
      const acc = sbAcc.WorkbenchAccount.createAccountClient({ vault: memVault, fetchImpl: mockFetch });
      await acc.configurePublicProject({ projectUrl: fakeOrigin, publishableKey: fakeKey, provider: "selfhosted" });
      const signRes = await acc.signIn("tester@example.invalid", "StrongPass123!", false);
      assert.equal(signRes.ok, true);

      const sampleProf = { displayName: "小测", avatarDataUrl: "", updatedAt: nowIso };

      // 5a. Empty 201 [] on createProfileRow MUST NOT fabricate rev=1
      nextMockResp = () => new Response("[]", { status: 201, headers: { "Content-Type": "application/json" } });
      const crEmpty = await acc.createProfileRow(sampleProf);
      assert.equal(crEmpty.ok, false);
      assert.equal(crEmpty.conflict, true);
      assert.equal(crEmpty.code, "PROFILE_CREATE_UNCONFIRMED");

      // 5b. Wrong owner_id on getProfileRow MUST block
      nextMockResp = () => new Response(JSON.stringify([{ owner_id: "99999999-9999-4999-8999-999999999999", profile: sampleProf, rev: 1 }]), { status: 200, headers: { "Content-Type": "application/json" } });
      const grWrongOwner = await acc.getProfileRow();
      assert.equal(grWrongOwner.ok, false);
      assert.equal(grWrongOwner.blocked, true);
      assert.equal(grWrongOwner.code, "PROFILE_OWNER_MISMATCH");

      // 5c. Multi-row on getProfileRow MUST block
      nextMockResp = () => new Response(JSON.stringify([
        { owner_id: uid, profile: sampleProf, rev: 1 },
        { owner_id: uid, profile: sampleProf, rev: 2 }
      ]), { status: 200, headers: { "Content-Type": "application/json" } });
      const grMulti = await acc.getProfileRow();
      assert.equal(grMulti.ok, false);
      assert.equal(grMulti.blocked, true);
      assert.equal(grMulti.code, "PROFILE_MULTI_ROW");

      // 5d. PATCH returning wrong rev MUST block
      nextMockResp = () => new Response(JSON.stringify([{ owner_id: uid, profile: sampleProf, rev: 5 }]), { status: 200, headers: { "Content-Type": "application/json" } });
      const paWrongRev = await acc.patchProfileRow(1, sampleProf);
      assert.equal(paWrongRev.ok, false);
      assert.equal(paWrongRev.blocked, true);
      assert.equal(paWrongRev.code, "PROFILE_REV_MISMATCH");

      // 5e. Valid 201 create and 200 patch succeed
      nextMockResp = () => new Response(JSON.stringify([{ owner_id: uid, profile: sampleProf, rev: 1 }]), { status: 201, headers: { "Content-Type": "application/json" } });
      const crOk = await acc.createProfileRow(sampleProf);
      assert.equal(crOk.ok, true);
      assert.equal(crOk.row.rev, 1);

      nextMockResp = () => new Response(JSON.stringify([{ owner_id: uid, profile: sampleProf, rev: 2 }]), { status: 200, headers: { "Content-Type": "application/json" } });
      const paOk = await acc.patchProfileRow(1, sampleProf);
      assert.equal(paOk.ok, true);
      assert.equal(paOk.row.rev, 2);
    }
  }
]);
