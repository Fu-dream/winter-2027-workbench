#!/usr/bin/env node
/**
 * P0-3 Offline Regression Suite (`boundaries` group):
 *   S04 (Windows Host/Origin/Content-Type guards + Feishu Webhook strict URI + no-redirect across PS/Java/Worker)
 *   F13 + F04 (Cloud relay URL normalization, memory-only token, URL-change token wipe, non-legacy device share allowlist, stale callback guards)
 *   S01 (XFF ignored by default, global/per-account rate limits, CORS tightening, Retry-After exposed)
 *   S02 (Bounded async scrypt queue, non-blocking /api/health, 503 overflow, post-await session/password re-check)
 *   D01 (Strict JSON duplicate/dangerous keys, column allowlists, v1 generic/builtin envelope, transactional write_id uniqueness, profile own-property check)
 *   S03 (No Host-derived PUBLIC_URL, backup.py DB-only notice, RECOVERY.md, gateway.sh lock/stop-wait)
 *   S06(P0) (Exact manifest static allowlist, GET/HEAD only, symlink/extra-file rejection, redacted errors)
 *   S07 (Admin CLI rejects --list-users, --delete-user, argv password; stdin double-confirm resets & revokes sessions with redacted output)
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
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
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function waitForHealth(port, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await rawHttpRequest({ port, reqPath: "/api/health" });
      if (r.status === 200 && r.json && r.json.ok) return r.json;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Server on port ${port} did not become healthy within ${timeoutMs}ms`);
}

await runSuite("P0-3 boundaries", [
  {
    id: "S04-WIN-SERVER-BOUNDARIES",
    title: "Windows server.ps1 enforces Host, exact Origin, JSON Content-Type, security headers, and manifest-exact static allowlist",
    fn: async () => {
      if (process.platform !== "win32") {
        console.log("    [SKIP on non-Windows] Windows server.ps1 runtime test");
        return;
      }
      const testPort = 19437;
      for (let p = testPort; p <= testPort + 2; p++) allowLoopbackPort(p);
      let proc = null;
      try {
        await withTempDir("p03-win-", async (tmpDir) => {
          fs.copyFileSync(path.join(REPO_ROOT, "server.ps1"), path.join(tmpDir, "server.ps1"));
          fs.copyFileSync(path.join(REPO_ROOT, "index.html"), path.join(tmpDir, "index.html"));
          fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
          fs.copyFileSync(path.join(REPO_ROOT, "src", "data.js"), path.join(tmpDir, "src", "data.js"));
          // Rogue non-manifest file in src/ MUST be blocked by S06(P0) exact allowlist
          fs.writeFileSync(path.join(tmpDir, "src", "rogue.js"), "window.pwn=1;\n", "utf8");

          proc = spawn("powershell.exe", [
            "-NoProfile", "-ExecutionPolicy", "Bypass",
            "-File", path.join(tmpDir, "server.ps1"),
            "-Port", String(testPort), "-NoBrowser"
          ], { cwd: tmpDir, stdio: ["ignore", "pipe", "pipe"] });

          await waitForHealth(testPort, 12000);

          // 1. Bad Host header (DNS rebinding) -> 403
          const rBadHost = await rawHttpRequest({
            port: testPort,
            reqPath: "/api/health",
            headers: { Host: `evil.example:${testPort}` }
          });
          assert.equal(rBadHost.status, 403, "Non-loopback Host must be rejected with 403");

          // 2. Cross-origin GET -> 403
          const rCrossGet = await rawHttpRequest({
            port: testPort,
            reqPath: "/api/health",
            headers: { Host: `127.0.0.1:${testPort}`, Origin: "https://evil.example" }
          });
          assert.equal(rCrossGet.status, 403, "Cross-origin GET must be rejected");

          const minimalState = JSON.stringify({ schemaVersion: 2, tasks: {}, exams: {}, timeLogs: [], mistakes: [] });

          // 3. POST without Origin -> 403
          const rNoOrigin = await rawHttpRequest({
            port: testPort,
            method: "POST",
            reqPath: "/api/state",
            headers: { Host: `127.0.0.1:${testPort}`, "Content-Type": "application/json", "X-Expected-State-Rev": "__absent__" },
            body: minimalState
          });
          assert.equal(rNoOrigin.status, 403, "POST without Origin must be rejected");

          // 4. POST with null or wrong-port Origin -> 403
          const rNullOrigin = await rawHttpRequest({
            port: testPort,
            method: "POST",
            reqPath: "/api/state",
            headers: { Host: `127.0.0.1:${testPort}`, Origin: "null", "Content-Type": "application/json", "X-Expected-State-Rev": "__absent__" },
            body: minimalState
          });
          assert.equal(rNullOrigin.status, 403, "POST with Origin: null must be rejected");

          const rWrongPort = await rawHttpRequest({
            port: testPort,
            method: "POST",
            reqPath: "/api/state",
            headers: { Host: `127.0.0.1:${testPort}`, Origin: `http://127.0.0.1:${testPort + 5}`, "Content-Type": "application/json", "X-Expected-State-Rev": "__absent__" },
            body: minimalState
          });
          assert.equal(rWrongPort.status, 403, "POST with wrong-port Origin must be rejected");

          // 5. POST with non-JSON Content-Type -> 415
          const rBadCt = await rawHttpRequest({
            port: testPort,
            method: "POST",
            reqPath: "/api/state",
            headers: { Host: `127.0.0.1:${testPort}`, Origin: `http://127.0.0.1:${testPort}`, "Content-Type": "text/plain", "X-Expected-State-Rev": "__absent__" },
            body: minimalState
          });
          assert.equal(rBadCt.status, 415, "POST with text/plain Content-Type must be rejected with 415");

          // 6. S06(P0) Static allowlist + security headers + HEAD + method check
          const rAllow = await rawHttpRequest({ port: testPort, reqPath: "/src/data.js" });
          assert.equal(rAllow.status, 200);
          assert.equal(rAllow.headers["x-frame-options"], "DENY");
          assert.equal(rAllow.headers["referrer-policy"], "no-referrer");

          const rHead = await rawHttpRequest({ port: testPort, method: "HEAD", reqPath: "/src/data.js" });
          assert.equal(rHead.status, 200);
          assert.equal(rHead.text.length, 0, "HEAD must not send response body");

          const rRogue = await rawHttpRequest({ port: testPort, reqPath: "/src/rogue.js" });
          assert.equal(rRogue.status, 404, "Non-manifest file in src/ must return 404");

          const rPostStatic = await rawHttpRequest({
            port: testPort,
            method: "POST",
            reqPath: "/src/data.js",
            headers: { Host: `127.0.0.1:${testPort}`, Origin: `http://127.0.0.1:${testPort}`, "Content-Type": "application/json" },
            body: "{}"
          });
          assert.equal(rPostStatic.status, 405, "POST to static asset must return 405");

          // 7. Empty-body POST /api/shutdown with exact Origin -> 200
          const rSd = await rawHttpRequest({
            port: testPort,
            method: "POST",
            reqPath: "/api/shutdown",
            headers: { Host: `127.0.0.1:${testPort}`, Origin: `http://127.0.0.1:${testPort}`, "Content-Length": "0" }
          });
          assert.equal(rSd.status, 200);
          await new Promise((r) => setTimeout(r, 250));
        });
      } finally {
        if (proc && !proc.killed) try { proc.kill(); } catch {}
        for (let p = testPort; p <= testPort + 2; p++) disallowLoopbackPort(p);
      }
    }
  },
  {
    id: "S04-WEBHOOK-AND-REDIRECT-GUARDS",
    title: "Feishu Webhook strict URI validator rejects ports/userinfo/query/fragment/lookalikes; Android & Worker disable redirects",
    fn: () => {
      const psScript = `
        $RootDir = '${REPO_ROOT.replace(/'/g, "''")}'
        $DataDir = Join-Path $env:TEMP ('wb-p03-noop-' + [Guid]::NewGuid().ToString('N'))
        $Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        . (Join-Path $RootDir 'feishu-bridge.ps1')
        $fsHost = 'open.' + 'feishu.cn'
        $lkHost = 'open.' + 'larksuite.com'
        $hkPath = '/open-apis/bot/' + 'v2/hook/'
        $good = @(
          ('https://' + $fsHost + $hkPath + 'abc123-DEF'),
          ('https://' + $lkHost + $hkPath + '999-xyz')
        )
        $bad = @(
          ('http://' + $fsHost + $hkPath + 'abc'),
          ('https://' + $fsHost + ':443' + $hkPath + 'abc'),
          ('https://user:pass@' + $fsHost + $hkPath + 'abc'),
          ('https://' + $fsHost + $hkPath + 'abc?x=1'),
          ('https://' + $fsHost + $hkPath + 'abc#frag'),
          ('https://' + $fsHost + '.evil.example' + $hkPath + 'abc'),
          ('https://evil.example' + $hkPath + 'abc'),
          ('https://' + $fsHost + $hkPath),
          ('https://' + $fsHost + $hkPath + '../other')
        )
        foreach ($u in $good) { if (-not (Test-StrictFeishuWebhookUri $u)) { throw "Expected valid: $u" } }
        foreach ($u in $bad)  { if (Test-StrictFeishuWebhookUri $u) { throw "Expected reject: $u" } }
        Write-Output 'WEBHOOK_VALIDATOR_OK'
      `;
      if (process.platform === "win32") {
        const out = execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript], { encoding: "utf8" });
        assert.ok(out.includes("WEBHOOK_VALIDATOR_OK"), `Unexpected output: ${out}`);
      } else {
        const fsSrc = fs.readFileSync(path.join(REPO_ROOT, "feishu-bridge.ps1"), "utf8");
        assert.ok(fsSrc.includes("function Test-StrictFeishuWebhookUri"), "feishu-bridge.ps1 must define Test-StrictFeishuWebhookUri");
        assert.ok(fsSrc.includes("AllowAutoRedirect = $false"), "feishu-bridge.ps1 must disable HTTP redirects");
      }

      const javaSrc = fs.readFileSync(path.join(REPO_ROOT, "android/app/src/main/java/io/github/winter2027/workbench/MainActivity.java"), "utf8");
      assert.ok(javaSrc.includes("conn.setInstanceFollowRedirects(false);"), "MainActivity must disable HTTP redirects");
      const workerSrc = fs.readFileSync(path.join(REPO_ROOT, "cloud/worker.js"), "utf8");
      assert.ok(workerSrc.includes('redirect: "error"'), "Cloudflare worker must reject outbound webhook redirects");

      // D02: Verify profile-schema.sql security baseline invariants
      const d02Sql = fs.readFileSync(path.join(REPO_ROOT, "cloud/profile-schema.sql"), "utf8").toLowerCase();
      assert.ok(d02Sql.includes("begin;") && d02Sql.includes("commit;"), "D02 SQL must be wrapped in a single transaction");
      assert.equal(d02Sql.includes("create or replace"), false, "D02 SQL must not use CREATE OR REPLACE");
      assert.ok(d02Sql.includes("security invoker"), "D02 trigger function must be SECURITY INVOKER");
      assert.ok(d02Sql.includes("set search_path = ''"), "D02 trigger function must fix empty search_path");
      assert.ok(d02Sql.includes("'is_anonymous'") && d02Sql.includes("'false'"), "D02 RLS must require is_anonymous = 'false'");
      assert.ok(d02Sql.includes("grant insert (owner_id, profile, rev)"), "D02 must restrict INSERT columns");
      assert.ok(d02Sql.includes("grant update (profile, rev)"), "D02 must restrict UPDATE columns");
      assert.ok(d02Sql.includes("notify pgrst, 'reload schema'"), "D02 must notify pgrst reload schema");
      assert.ok(d02Sql.includes("9007199254740991"), "D02 must bound rev by JS MAX_SAFE_INTEGER");
    }
  },
  {
    id: "F13-F04-S07-CLIENT-INVARIANTS",
    title: "Frontend enforces F13 memory-only relay + URL binding, F04 non-legacy device share allowlist, and S07 redacted forgot-password copy",
    fn: () => {
      const appSrc = fs.readFileSync(path.join(REPO_ROOT, "src/app.js"), "utf8");
      // S07: UI must not tell users to run reset-password.mjs with plaintext password arg
      assert.equal(appSrc.includes("reset-password.mjs"), false, "app.js must not instruct plaintext CLI reset-password command");
      assert.ok(appSrc.includes("请联系管理员核验身份后重置，请勿发送密码"), "S07 forgot-password copy missing");
      // F04: handleDeviceShareSettingsClick registered BEFORE mode early return
      const idxDev = appSrc.indexOf("handleDeviceShareSettingsClick(e)");
      const idxEarly = appSrc.indexOf("if (!isRouteBMode()) return;");
      assert.ok(idxDev > 0 && idxDev < idxEarly, "handleDeviceShareSettingsClick must execute before Route B early return");
      // F04: submitFeishuSettings must NOT call store._saveLocal()
      const idxSubmit = appSrc.indexOf("function submitFeishuSettings(");
      const submitSlice = appSrc.slice(idxSubmit, idxSubmit + 3200);
      assert.equal(submitSlice.includes("_saveLocal"), false, "submitFeishuSettings must not call LegacyStore-only _saveLocal()");
      // F13: relayRuntime in memory, no localStorage.setItem(CLOUD_RELAY_KEY)
      assert.equal(appSrc.includes("setItem(CLOUD_RELAY_KEY"), false, "F13 must not write new relay credentials into plaintext localStorage");
      assert.ok(appSrc.includes('redirect: "error"'), "F13/S03 fetches must reject redirects");
    }
  },
  {
    id: "S01-S02-D01-S03-S06-S07-SELFHOSTED-ISOLATED",
    title: "Self-hosted serve.mjs + ops/reset-password.mjs enforce S01, S02, D01, S03, S06(P0), and S07 in isolated sandbox",
    fn: async () => {
      const portUnset = 19441;
      const portMain = 19442;
      allowLoopbackPort(portUnset);
      allowLoopbackPort(portMain);
      const pubKey = ["sb_publish", "able_TestSelfHostedKey123456"].join("");
      const jwtSec = "0123456789abcdef0123456789abcdef0123456789abcdef";
      const pubOrigin = "https://sync.example.invalid";

      let procUnset = null;
      let procMain = null;
      try {
        await withTempDir("p03-selfhosted-", async (tmpDir) => {
          const dataDir = path.join(tmpDir, "data");
          const staticDir = path.join(tmpDir, "public");
          fs.mkdirSync(path.join(staticDir, "src"), { recursive: true });
          fs.writeFileSync(path.join(staticDir, "index.html"), "<!doctype html><title>test</title>\n", "utf8");
          fs.writeFileSync(path.join(staticDir, "src", "data.js"), "// test\n", "utf8");
          fs.writeFileSync(path.join(staticDir, "src", "rogue.js"), "// not in manifest\n", "utf8");

          // --- Phase A: PUBLIC_URL unset -> /api/public-config MUST return 503 even with Host header (S03) ---
          procUnset = spawn(process.execPath, [path.join(REPO_ROOT, "cloud/selfhosted-server/serve.mjs")], {
            cwd: tmpDir,
            env: {
              ...process.env,
              HOST: "127.0.0.1",
              PORT: String(portUnset),
              DATA_DIR: dataDir,
              STATIC_DIR: staticDir,
              PUBLIC_URL: "",
              PUBLISHABLE_KEY: pubKey,
              JWT_SECRET: jwtSec
            },
            stdio: ["ignore", "pipe", "pipe"]
          });
          await waitForHealth(portUnset, 8000);
          const rNoPub = await rawHttpRequest({
            port: portUnset,
            reqPath: "/api/public-config",
            headers: { Host: "spoofed.example.com" }
          });
          assert.equal(rNoPub.status, 503, "Unset PUBLIC_URL must NOT derive from Host header");
          assert.equal(rNoPub.json.error, "PUBLIC_URL_UNSET");
          procUnset.kill();
          await new Promise((r) => setTimeout(r, 200));

          // --- Phase B: Full server with explicit PUBLIC_URL + tight scrypt queue ---
          procMain = spawn(process.execPath, [path.join(REPO_ROOT, "cloud/selfhosted-server/serve.mjs")], {
            cwd: tmpDir,
            env: {
              ...process.env,
              HOST: "127.0.0.1",
              PORT: String(portMain),
              DATA_DIR: dataDir,
              STATIC_DIR: staticDir,
              PUBLIC_URL: pubOrigin,
              PUBLISHABLE_KEY: pubKey,
              JWT_SECRET: jwtSec,
              WB_SCRYPT_CONCURRENT: "1",
              WB_SCRYPT_MAX_QUEUE: "2",
              WB_SCRYPT_WAIT_MS: "5000"
            },
            stdio: ["ignore", "pipe", "pipe"]
          });
          await waitForHealth(portMain, 8000);

          // S03: Explicit PUBLIC_URL returned verbatim (ignoring Host header)
          const rPub = await rawHttpRequest({
            port: portMain,
            reqPath: "/api/public-config",
            headers: { Host: "ignored.example.com" }
          });
          assert.equal(rPub.status, 200);
          assert.equal(rPub.json.projectUrl, pubOrigin);

          // S01 CORS: reject wildcards *.github.io / *.srv.us; allow PUBLIC_URL & Android + expose Retry-After
          const rCorsBad1 = await rawHttpRequest({ port: portMain, reqPath: "/api/health", headers: { Origin: "https://evil.github.io" } });
          assert.equal(rCorsBad1.headers["access-control-allow-origin"], undefined, "Wildcard *.github.io must not be allowed");
          const rCorsBad2 = await rawHttpRequest({ port: portMain, reqPath: "/api/health", headers: { Origin: "https://evil." + "srv.us" } });
          assert.equal(rCorsBad2.headers["access-control-allow-origin"], undefined, "Wildcard *.srv.us must not be allowed");
          const rCorsOk = await rawHttpRequest({ port: portMain, reqPath: "/api/health", headers: { Origin: pubOrigin } });
          assert.equal(rCorsOk.headers["access-control-allow-origin"], pubOrigin);
          assert.equal(rCorsOk.headers["access-control-expose-headers"], "Retry-After");

          // S06(P0): Static exact allowlist + HEAD + 405 on POST
          const rStOk = await rawHttpRequest({ port: portMain, reqPath: "/index.html" });
          assert.equal(rStOk.status, 200);
          const rStHead = await rawHttpRequest({ port: portMain, method: "HEAD", reqPath: "/src/data.js" });
          assert.equal(rStHead.status, 200);
          assert.equal(rStHead.text.length, 0);
          const rStRogue = await rawHttpRequest({ port: portMain, reqPath: "/src/rogue.js" });
          assert.equal(rStRogue.status, 404, "Extra file outside 17-file manifest allowlist must return 404");
          const rStPost = await rawHttpRequest({ port: portMain, method: "POST", reqPath: "/index.html" });
          assert.equal(rStPost.status, 405);

          // D01: Duplicate JSON key & __proto__ rejected BEFORE business logic
          const rDupKey = await rawHttpRequest({
            port: portMain,
            method: "POST",
            reqPath: "/auth/v1/signup",
            headers: { apikey: pubKey, "Content-Type": "application/json" },
            body: '{"email":"dup@example.invalid","email":"other@example.invalid","password":"Password123"}'
          });
          assert.equal(rDupKey.status, 400);
          assert.equal(rDupKey.json.error_code, "unsafe_json");

          const rProtoKey = await rawHttpRequest({
            port: portMain,
            method: "POST",
            reqPath: "/auth/v1/signup",
            headers: { apikey: pubKey, "Content-Type": "application/json" },
            body: '{"__proto__":{"polluted":true},"email":"p@example.invalid","password":"Password123"}'
          });
          assert.equal(rProtoKey.status, 400);
          assert.equal(rProtoKey.json.error_code, "unsafe_json");

          // Sign up synthetic user A
          const emailA = "user-a@example.invalid";
          const passA = "InitialPass123!";
          const rSign = await rawHttpRequest({
            port: portMain,
            method: "POST",
            reqPath: "/auth/v1/signup",
            headers: { apikey: pubKey, "Content-Type": "application/json" },
            body: JSON.stringify({ email: emailA, password: passA })
          });
          assert.equal(rSign.status, 200);
          const uid = rSign.json.user.id;
          const token = rSign.json.access_token;
          const authHdr = { apikey: pubKey, Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

          // D01: Valid generic v1 plan payload & strict column/envelope/write_id checks
          const validPlan = createSyntheticGenericPlan();
          const validWire = {
            wireVersion: 1,
            plan: {
              kind: "study-plan",
              schemaVersion: 1,
              mode: "generic",
              title: validPlan.title,
              start: validPlan.start,
              end: validPlan.end,
              targetMinutes: validPlan.targetMinutes,
              bufferMinutes: validPlan.bufferMinutes,
              tracks: validPlan.tracks,
              periods: [],
              rest: { mode: "none", dates: [], weekdays: [] },
              tasks: validPlan.tasks,
              events: [],
              notebook: { enabled: true, topics: [] },
              timerMinutes: [25, 45]
            },
            progress: { progressVersion: 1, tasks: {}, timeLogs: [], dailyNotes: {}, events: {}, mistakes: [] }
          };
          const pid1 = "p_" + "1".repeat(32);
          const pid2 = "p_" + "2".repeat(32);
          const w1 = crypto.randomUUID();
          const w2 = crypto.randomUUID();

          // Reject unknown column `updated_at` on POST
          const rBadCol = await rawHttpRequest({
            port: portMain, method: "POST", reqPath: "/rest/v1/wb_plans_v1", headers: authHdr,
            body: JSON.stringify({ user_id: uid, plan_id: pid1, revision: 1, write_id: w1, updated_at: "2027-01-01T00:00:00Z", payload: validWire })
          });
          assert.equal(rBadCol.status, 400, "Unknown column updated_at must be rejected");

          // Reject extra key in wire payload
          const badWire = JSON.parse(JSON.stringify(validWire));
          badWire.extraInjected = true;
          const rBadWire = await rawHttpRequest({
            port: portMain, method: "POST", reqPath: "/rest/v1/wb_plans_v1", headers: authHdr,
            body: JSON.stringify({ user_id: uid, plan_id: pid1, revision: 1, write_id: w1, payload: badWire })
          });
          assert.equal(rBadWire.status, 400, "Extra top-level payload key must be rejected");

          // Valid POST revision=1 -> 201
          const rPlan1 = await rawHttpRequest({
            port: portMain, method: "POST", reqPath: "/rest/v1/wb_plans_v1", headers: authHdr,
            body: JSON.stringify({ user_id: uid, plan_id: pid1, revision: 1, write_id: w1, payload: validWire })
          });
          assert.equal(rPlan1.status, 201);
          assert.equal(rPlan1.json[0].revision, 1);

          // Cross-row duplicate write_id on second plan -> 409 23505
          const rDupW = await rawHttpRequest({
            port: portMain, method: "POST", reqPath: "/rest/v1/wb_plans_v1", headers: authHdr,
            body: JSON.stringify({ user_id: uid, plan_id: pid2, revision: 1, write_id: w1, payload: validWire })
          });
          assert.equal(rDupW.status, 409);
          assert.equal(rDupW.json.code, "23505");

          // PATCH reusing unchanged write_id -> 400
          const rSameW = await rawHttpRequest({
            port: portMain, method: "PATCH", reqPath: `/rest/v1/wb_plans_v1?user_id=eq.${uid}&plan_id=eq.${pid1}&revision=eq.1`, headers: authHdr,
            body: JSON.stringify({ revision: 2, write_id: w1, payload: validWire })
          });
          assert.equal(rSameW.status, 400);

          // PATCH with fresh write_id -> 200 rev=2
          const rPatchOk = await rawHttpRequest({
            port: portMain, method: "PATCH", reqPath: `/rest/v1/wb_plans_v1?user_id=eq.${uid}&plan_id=eq.${pid1}&revision=eq.1`, headers: authHdr,
            body: JSON.stringify({ revision: 2, write_id: w2, payload: validWire })
          });
          assert.equal(rPatchOk.status, 200);
          assert.equal(rPatchOk.json[0].revision, 2);

          // Stale PATCH rev=1 -> 200 [] (CAS miss)
          const rStalePatch = await rawHttpRequest({
            port: portMain, method: "PATCH", reqPath: `/rest/v1/wb_plans_v1?user_id=eq.${uid}&plan_id=eq.${pid1}&revision=eq.1`, headers: authHdr,
            body: JSON.stringify({ revision: 2, write_id: crypto.randomUUID(), payload: validWire })
          });
          assert.equal(rStalePatch.status, 200);
          assert.deepEqual(rStalePatch.json, []);

          // D01: Profile own-property check (`toString` must be rejected!) + strict PATCH column list
          const rProfBadKey = await rawHttpRequest({
            port: portMain, method: "POST", reqPath: "/rest/v1/wb_profiles_v1", headers: authHdr,
            body: JSON.stringify({ owner_id: uid, rev: 1, profile: { displayName: "A", avatarDataUrl: "", updatedAt: "2027-03-01T00:00:00Z", toString: "evil" } })
          });
          assert.equal(rProfBadKey.status, 400, "Prototype key toString on profile must be rejected");

          const rProfOk = await rawHttpRequest({
            port: portMain, method: "POST", reqPath: "/rest/v1/wb_profiles_v1", headers: authHdr,
            body: JSON.stringify({ owner_id: uid, rev: 1, profile: { displayName: "合成同学", avatarDataUrl: "", updatedAt: "2027-03-01T00:00:00Z" } })
          });
          assert.equal(rProfOk.status, 201);

          const rProfPatchBadCol = await rawHttpRequest({
            port: portMain, method: "PATCH", reqPath: `/rest/v1/wb_profiles_v1?owner_id=eq.${uid}&rev=eq.1`, headers: authHdr,
            body: JSON.stringify({ owner_id: uid, rev: 2, profile: { displayName: "改名", avatarDataUrl: "", updatedAt: "2027-03-01T00:01:00Z" } })
          });
          assert.equal(rProfPatchBadCol.status, 400, "PATCH wb_profiles_v1 must reject owner_id column");

          // S02: Burst 5 concurrent logins (concurrent=1 + queue=2 = capacity 3) -> excess returns 503 + Retry-After, while /api/health stays fast
          const burstReqs = [];
          for (let i = 0; i < 5; i++) {
            burstReqs.push(rawHttpRequest({
              port: portMain, method: "POST", reqPath: "/auth/v1/token?grant_type=password",
              headers: { apikey: pubKey, "Content-Type": "application/json", "X-Forwarded-For": `198.51.100.${i + 1}` },
              body: JSON.stringify({ email: `burst${i}@example.invalid`, password: "WrongPassword999" })
            }));
          }
          const tHealthStart = Date.now();
          const healthDuringBurst = await rawHttpRequest({ port: portMain, reqPath: "/api/health" });
          const healthElapsed = Date.now() - tHealthStart;
          assert.equal(healthDuringBurst.status, 200);
          assert.ok(healthElapsed < 1500, `/api/health blocked too long (${healthElapsed}ms)`);
          const burstRes = await Promise.all(burstReqs);
          assert.ok(burstRes.some((r) => r.status === 503 && Number(r.headers["retry-after"]) >= 1), "Scrypt queue overflow must return 503 + Retry-After");

          // S01: Spoofing X-Forwarded-For across 13 attempts on SAME email MUST still trip per-email rate limit (12/15min -> 13th = 429)
          const rlEmail = "ratelimit@example.invalid";
          let got429 = false;
          for (let i = 1; i <= 14; i++) {
            const rRl = await rawHttpRequest({
              port: portMain, method: "POST", reqPath: "/auth/v1/token?grant_type=password",
              headers: { apikey: pubKey, "Content-Type": "application/json", "X-Forwarded-For": `203.0.113.${i}`, Origin: pubOrigin },
              body: JSON.stringify({ email: rlEmail, password: "WrongPassword123" })
            });
            if (rRl.status === 429) {
              got429 = true;
              assert.ok(Number(rRl.headers["retry-after"]) >= 1, "429 must include numeric Retry-After");
              assert.equal(rRl.headers["access-control-expose-headers"], "Retry-After");
              break;
            }
          }
          assert.equal(got429, true, "Per-email rate limit must trigger regardless of spoofed X-Forwarded-For");

          // Stop server before S07 admin CLI test on the same isolated SQLite DB
          procMain.kill();
          await new Promise((r) => setTimeout(r, 250));

          // --- S07: Admin reset-password.mjs CLI checks ---
          const resetScript = path.join(REPO_ROOT, "cloud/selfhosted-server/ops/reset-password.mjs");
          const cliEnv = { ...process.env, WB_SYNC_HOME: tmpDir };

          const runCliExpectFail = (args, input = undefined) => {
            let failed = false;
            let stdout = "";
            let stderr = "";
            try {
              execFileSync(process.execPath, [resetScript, ...args], { env: cliEnv, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
            } catch (e) {
              failed = true;
              stdout = String(e.stdout || "");
              stderr = String(e.stderr || "");
            }
            assert.equal(failed, true, `CLI args ${JSON.stringify(args)} MUST fail`);
            assert.equal(stdout.includes(emailA), false, "CLI failure must not echo email");
            assert.equal(stderr.includes(emailA), false, "CLI stderr must not echo email");
          };

          runCliExpectFail(["--list-users"]);
          runCliExpectFail(["--delete-user", emailA]);
          runCliExpectFail([emailA, "ArgvSecretPass123!"]);
          runCliExpectFail(["--stdin", emailA], "NewPass12345!\nDifferent12345!\n");

          // Controlled stdin double-confirm succeeds, revokes all sessions/refresh tokens, and prints zero secrets/email
          const okOut = execFileSync(process.execPath, [resetScript, "--stdin", emailA], {
            env: cliEnv,
            input: "RotatedPass98765!\nRotatedPass98765!\n",
            encoding: "utf8",
            stdio: ["pipe", "pipe", "pipe"]
          });
          assert.ok(okOut.includes("OK code=PASSWORD_RESET_REVOKED"));
          assert.equal(okOut.includes(emailA), false, "Success output must not echo email");
          assert.equal(okOut.includes("RotatedPass98765!"), false, "Success output must not echo password");

          const checkDb = new DatabaseSync(path.join(dataDir, "workbench-sync.sqlite3"));
          try {
            const activeSess = checkDb.prepare("SELECT COUNT(*) AS c FROM sessions WHERE user_id = ? AND revoked_at IS NULL").get(uid);
            const activeRt = checkDb.prepare("SELECT COUNT(*) AS c FROM refresh_tokens WHERE user_id = ? AND revoked_at IS NULL").get(uid);
            assert.equal(activeSess.c, 0, "All sessions must be revoked after admin password reset");
            assert.equal(activeRt.c, 0, "All refresh tokens must be revoked after admin password reset");
          } finally {
            checkDb.close();
          }

          // S03 ops static checks
          const bkSrc = fs.readFileSync(path.join(REPO_ROOT, "cloud/selfhosted-server/ops/backup.py"), "utf8");
          assert.ok(bkSrc.startsWith('"""DB-ONLY backup:'), "backup.py line 1 must state DB-ONLY backup");
          assert.equal(fs.existsSync(path.join(REPO_ROOT, "cloud/selfhosted-server/ops/RECOVERY.md")), true, "RECOVERY.md must exist");
          const gwSrc = fs.readFileSync(path.join(REPO_ROOT, "cloud/selfhosted-server/ops/gateway.sh"), "utf8");
          assert.ok(gwSrc.includes("WB_CONTROL_LOCK_HELD") && gwSrc.includes("PID file preserved"), "gateway.sh must share lock and wait/preserve PID on timeout");
        });
      } finally {
        if (procUnset && !procUnset.killed) try { procUnset.kill(); } catch {}
        if (procMain && !procMain.killed) try { procMain.kill(); } catch {}
        disallowLoopbackPort(portUnset);
        disallowLoopbackPort(portMain);
      }
    }
  }
]);
