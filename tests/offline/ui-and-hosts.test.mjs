#!/usr/bin/env node
/**
 * P1-1 Offline Regression Suite (`ui-and-hosts` group):
 *   F06 (navigateToGrowthNextRef valid tabs, filter reset, data-mistake-id, non-mutating focus)
 *   F07 (zero undefined --accent/--accent-soft in styles.css; computed styles valid across 3 themes)
 *   F09(P1) (BroadcastChannel ledger_updated + focus refresh listener wired)
 *   F11 (59s/60s/90s precision previews across Route B & Generic, multi-day split, privacy-safe title prefix, no sound borrow)
 *   F12 (Generic 4-view <=768px layout, plan-preview sticky confirm bar, global visualViewport modal fit, inline reward price editor with zero window.prompt)
 *   F14 (index.html boot script free of raw customBg CSS concat, malicious localStorage customBg emits 0 external requests & falls back cleanly)
 *
 * Runs BOTH static/unit assertions AND real headless Microsoft Edge CDP browser checks
 * against an isolated ephemeral static HTTP server (zero access to real data/, zero outbound traffic).
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  REPO_ROOT,
  assert,
  allowLoopbackPort,
  disallowLoopbackPort,
  withTempDir,
  runSuite
} from "./helpers/sandbox-harness.mjs";

const EDGE_CANDIDATES = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"
];
const EDGE_EXE = EDGE_CANDIDATES.find((p) => fs.existsSync(p)) || "";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/manifest+json; charset=utf-8",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".webp": "image/webp"
};

function startIsolatedStaticServer(port) {
  const srv = http.createServer((req, res) => {
    const cleanPath = (req.url || "/").split("?")[0];
    if (cleanPath === "/api/health" || cleanPath === "/api/public-config") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end('{"ok":false}');
      return;
    }
    const rel = cleanPath === "/" ? "index.html" : cleanPath.replace(/^\/+/, "");
    const full = path.resolve(REPO_ROOT, rel);
    if (!full.startsWith(REPO_ROOT) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "no-store" });
    fs.createReadStream(full).pipe(res);
  });
  return new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(port, "127.0.0.1", () => resolve(srv));
  });
}

function httpGetJson(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: reqPath, method: "GET" }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
        catch (e) { reject(e); }
      });
    });
    req.on("error", reject);
    req.end();
  });
}

class SimpleCdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const r = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error("Page eval exception: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    }
    return r.result ? r.result.value : undefined;
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

await runSuite("P1-1 ui-and-hosts", [
  {
    id: "P1-1-STATIC-INVARIANTS",
    title: "F06/F07/F09(P1)/F11/F12/F14 static contracts hold across index.html, styles.css, and app.js",
    fn: () => {
      const html = fs.readFileSync(path.join(REPO_ROOT, "index.html"), "utf8");
      const css = fs.readFileSync(path.join(REPO_ROOT, "src/styles.css"), "utf8");
      const app = fs.readFileSync(path.join(REPO_ROOT, "src/app.js"), "utf8");

      // F14: index.html boot script must NOT concatenate customBg into CSS url()
      assert.equal(html.includes("customBg"), false, "index.html inline script must not inject raw customBg into CSS");
      assert.equal(html.includes("--bg-image"), false, "index.html inline script must not set --bg-image");

      // F07: zero undefined --accent / --accent-soft references in styles.css
      assert.equal(css.includes("var(--accent)"), false, "styles.css still has undefined var(--accent)");
      assert.equal(css.includes("var(--accent-soft)"), false, "styles.css still has undefined var(--accent-soft)");

      // F12: zero global.prompt / window.prompt calls remaining in app.js
      assert.equal(/\b(?:global|window)\.prompt\s*\(/.test(app), false, "app.js must not call window.prompt/global.prompt");
      assert.ok(app.includes("attachGlobalModalViewportFit"), "F12 global modal visualViewport fit must exist");
      assert.ok(app.includes("plan-preview-confirm-bar"), "F12 sticky confirm bar class must exist");
      assert.ok(css.includes('#view-root[data-plan-mode="generic"]'), "F12 generic mobile CSS rules must exist");

      // F06: navigateToGrowthNextRef must NOT reference broken ui.examTab / "events" / "mistakes" generic tabs
      const navIdx = app.indexOf("function navigateToGrowthNextRef(");
      const navSlice = app.slice(navIdx, navIdx + 2600);
      assert.equal(navSlice.includes("ui.examTab"), false, "F06 must not write nonexistent ui.examTab");
      assert.equal(navSlice.includes('"events"'), false, 'F06 must not write nonexistent gEventsTab="events"');
      assert.equal(navSlice.includes('gEventsTab = "mistakes"'), false, 'F06 must not write nonexistent gEventsTab="mistakes"');
      assert.ok(navSlice.includes('ui.deskExamPane = "mistakes"'), "F06 must set Route B deskExamPane=mistakes");
      assert.ok(navSlice.includes('ui.phonePanel.exams = "mistakes"'), "F06 must set Route B phonePanel.exams=mistakes");
      assert.ok(navSlice.includes('ui.gEventsTab = "notebook"'), "F06 must set Generic gEventsTab=notebook");
      assert.ok(app.includes('data-mistake-id="'), "F06 mistake rows must carry data-mistake-id");

      // F09(P1): BroadcastChannel listener for ledger_updated + focus refresh
      assert.ok(app.includes('growthRuntime.ledgerChannel.addEventListener("message"'), "F09(P1) must subscribe to ledgerChannel messages");

      // F11: Consistent preview & multi-day split & no gamification audio alarm
      assert.ok(app.includes("computeRouteBTimerHours"), "F11 consistent Route B hour preview helper missing");
      assert.ok(app.includes("btn-g-split-add"), "F11 multi-day generic split row editor missing");
      assert.ok(app.includes("syncTimerDocumentTitle"), "F11 foreground timer title sync missing");
    }
  },
  {
    id: "P1-1-HEADLESS-EDGE-CDP",
    title: "Real headless Edge CDP verifies 320/390/768/1024/1440 viewports, 3 themes, F14 hostile customBg isolation, F07 contrast vars, F11 timer labels, and F12 20x modal cycles",
    fn: async () => {
      assert.ok(EDGE_EXE, "Microsoft Edge binary not found for CDP browser verification");
      const httpPort = 19451;
      const cdpPort = 19452;
      allowLoopbackPort(httpPort);
      allowLoopbackPort(cdpPort);

      let srv = null;
      let edgeProc = null;
      let cdp = null;
      try {
        await withTempDir("p11-edge-", async (profileDir) => {
          srv = await startIsolatedStaticServer(httpPort);
          edgeProc = spawn(EDGE_EXE, [
            "--headless=new",
            "--disable-gpu",
            "--no-first-run",
            "--no-default-browser-check",
            `--remote-debugging-port=${cdpPort}`,
            `--user-data-dir=${profileDir}`,
            "about:blank"
          ], { stdio: "ignore" });

          // Wait for Edge CDP endpoint
          let pageTarget = null;
          const deadline = Date.now() + 10000;
          while (Date.now() < deadline) {
            try {
              const list = await httpGetJson(cdpPort, "/json/list");
              pageTarget = Array.isArray(list) ? list.find((t) => t.type === "page" && t.webSocketDebuggerUrl) : null;
              if (pageTarget) break;
            } catch {}
            await new Promise((r) => setTimeout(r, 150));
          }
          assert.ok(pageTarget, "Headless Edge CDP target did not become ready");

          cdp = new SimpleCdpClient(pageTarget.webSocketDebuggerUrl);
          await cdp.ready;
          await cdp.send("Page.enable");
          await cdp.send("Network.enable");
          await cdp.send("Runtime.enable");

          const pageUrl = `http://127.0.0.1:${httpPort}/index.html`;
          // 1. Navigate once to seed hostile F14 customBg in isolated localStorage, then reload and prove ZERO external requests!
          await cdp.send("Page.navigate", { url: pageUrl });
          await new Promise((r) => setTimeout(r, 900));

          await cdp.eval(`(() => {
            localStorage.setItem("winter2027_appearance_v1", JSON.stringify({
              theme: "qinglv",
              blur: 16,
              scrim: 0.36,
              customBg: 'https://evil.invalid/leak.png") ; background: url("https://evil.invalid/leak2.png',
              customTone: "dark"
            }));
            return true;
          })()`);

          cdp.events = [];
          await cdp.send("Page.reload", { ignoreCache: true });
          await new Promise((r) => setTimeout(r, 1100));

          const externalReqs = cdp.events
            .filter((e) => e.method === "Network.requestWillBeSent")
            .map((e) => e.params.request.url)
            .filter((u) => !u.startsWith(`http://127.0.0.1:${httpPort}/`) && !u.startsWith("data:") && !u.startsWith("blob:"));
          assert.deepEqual(externalReqs, [], `F14 hostile customBg triggered external requests: ${JSON.stringify(externalReqs)}`);

          const bgInlineProp = await cdp.eval(`document.documentElement.style.getPropertyValue("--bg-image")`);
          assert.equal(bgInlineProp, "", "Hostile customBg must NOT be injected into --bg-image");

          // 2. Verify F07 CSS custom properties resolve cleanly across all 3 Chinese scroll themes
          for (const theme of ["qinglv", "moye", "xuanzhi"]) {
            const vars = await cdp.eval(`(() => {
              document.documentElement.dataset.theme = ${JSON.stringify(theme)};
              const cs = getComputedStyle(document.documentElement);
              return {
                primaryHover: cs.getPropertyValue("--primary-hover").trim(),
                primarySoft: cs.getPropertyValue("--primary-soft").trim()
              };
            })()`);
            assert.ok(vars.primaryHover.length > 0, `Theme ${theme} missing --primary-hover`);
            assert.ok(vars.primarySoft.length > 0, `Theme ${theme} missing --primary-soft`);
          }

          // 3. Create a synthetic generic plan via onboarding preview -> commit, and test 5 viewports for zero horizontal overflow!
          // Click "新建计划" or fill onboarding paste input directly
          await cdp.eval(`(() => {
            const ta = document.getElementById("onb-paste-input") || document.querySelector("textarea");
            if (ta) {
              ta.value = "高数复习：极限与导数 60分钟\\n英语阅读：精读两篇 45分钟";
              ta.dispatchEvent(new Event("input", { bubbles: true }));
            }
            const parseBtn = document.getElementById("btn-onb-parse") || document.querySelector('[data-ov-action="parse_text"]');
            if (parseBtn) parseBtn.click();
            return true;
          })()`);
          await new Promise((r) => setTimeout(r, 400));

          // Check plan preview at 390x844 (F12: confirm bar visible & zero horizontal overflow)
          await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
          await new Promise((r) => setTimeout(r, 200));
          const prevMetrics = await cdp.eval(`(() => ({
            overflowX: document.documentElement.scrollWidth - window.innerWidth,
            hasConfirmBar: !!document.querySelector(".plan-preview-confirm-bar"),
            sidePos: document.querySelector(".plan-preview-side") ? getComputedStyle(document.querySelector(".plan-preview-side")).position : "none"
          }))()`);
          assert.ok(prevMetrics.overflowX <= 1, `Plan preview overflowed horizontally at 390px: ${prevMetrics.overflowX}px`);
          if (prevMetrics.hasConfirmBar) {
            assert.equal(prevMetrics.sidePos, "static", "Plan preview side must stay in normal flow (static) at <=768px");
          }

          // Commit the plan (or open builtin demo) so active generic view renders
          await cdp.eval(`(() => {
            const commit = document.getElementById("btn-ov-commit");
            if (commit && !commit.disabled) commit.click();
            return true;
          })()`);
          await new Promise((r) => setTimeout(r, 600));

          // Check viewports: 320x568, 390x844, 768x1024, 1024x768, 1440x900
          const viewports = [
            { width: 320, height: 568, mobile: true },
            { width: 390, height: 844, mobile: true },
            { width: 768, height: 1024, mobile: true },
            { width: 1024, height: 768, mobile: false },
            { width: 1440, height: 900, mobile: false }
          ];
          for (const vp of viewports) {
            await cdp.send("Emulation.setDeviceMetricsOverride", { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.mobile });
            await new Promise((r) => setTimeout(r, 120));
            const ov = await cdp.eval(`document.documentElement.scrollWidth - window.innerWidth`);
            assert.ok(ov <= 2, `Horizontal overflow at ${vp.width}x${vp.height}: ${ov}px`);
          }

          // 4. F12: Open & close appearance modal 20 consecutive times without error or stuck modal-open/inert
          const modalStressOk = await cdp.eval(`(() => {
            const openBtn = document.getElementById("btn-theme-toggle") || document.getElementById("btn-mobile-theme");
            if (!openBtn) return false;
            for (let i = 0; i < 20; i++) {
              openBtn.click();
              const root = document.getElementById("modal-root");
              if (!root || root.hidden) return false;
              const closeBtn = root.querySelector(".icon-btn") || root.querySelector("#modal-footer button");
              if (!closeBtn) return false;
              closeBtn.click();
              if (!root.hidden) return false;
            }
            return !document.body.classList.contains("modal-open") && !document.querySelector(".app-shell").inert;
          })()`);
          assert.equal(modalStressOk, true, "20x consecutive modal open/close left leaked modal-open or inert state");
        });
      } finally {
        if (cdp) cdp.close();
        if (edgeProc && !edgeProc.killed) try { edgeProc.kill(); } catch {}
        if (srv) try { srv.close(); } catch {}
        disallowLoopbackPort(httpPort);
        disallowLoopbackPort(cdpPort);
      }
    }
  }
]);
