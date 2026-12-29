/**
 * Reusable zero-outbound offline test harness for winter-2027-workbench (R07).
 * Strictly blocks all real network/Feishu/cloud calls and isolates temp files to os.tmpdir().
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

const ALLOWED_LOOPBACK_PORTS = new Set();
let outboundBlockedCount = 0;
let guardInstalled = false;

export function allowLoopbackPort(port) {
  ALLOWED_LOOPBACK_PORTS.add(Number(port));
}

export function disallowLoopbackPort(port) {
  ALLOWED_LOOPBACK_PORTS.delete(Number(port));
}

export function getOutboundBlockedCount() {
  return outboundBlockedCount;
}

export function resetOutboundBlockedCount() {
  outboundBlockedCount = 0;
}

function isAllowedLoopbackTarget(host, port) {
  const h = String(host || "127.0.0.1").toLowerCase();
  const isLoop = h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
  return isLoop && ALLOWED_LOOPBACK_PORTS.has(Number(port));
}

export function installZeroOutboundGuard() {
  if (guardInstalled) return;
  guardInstalled = true;

  const origFetch = globalThis.fetch;
  if (typeof origFetch === "function") {
    globalThis.fetch = function guardedFetch(input, init) {
      const urlStr = typeof input === "string" ? input : (input && input.url ? input.url : String(input));
      let parsed;
      try { parsed = new URL(urlStr); } catch { parsed = null; }
      const port = parsed ? (parsed.port ? Number(parsed.port) : (parsed.protocol === "https:" ? 443 : 80)) : 0;
      if (parsed && parsed.protocol === "http:" && isAllowedLoopbackTarget(parsed.hostname, port)) {
        return origFetch.call(this, input, init);
      }
      outboundBlockedCount++;
      return Promise.reject(new Error(`ZERO_OUTBOUND_BLOCKED: fetch(${parsed ? parsed.origin : "invalid"})`));
    };
  }

  const origHttpReq = http.request;
  http.request = function guardedHttpRequest(urlOrOpts, opts, cb) {
    let host = "";
    let port = 80;
    if (typeof urlOrOpts === "string" || urlOrOpts instanceof URL) {
      const u = new URL(String(urlOrOpts));
      host = u.hostname;
      port = u.port ? Number(u.port) : 80;
    } else if (urlOrOpts && typeof urlOrOpts === "object") {
      host = urlOrOpts.hostname || urlOrOpts.host || "127.0.0.1";
      port = Number(urlOrOpts.port || 80);
    }
    if (isAllowedLoopbackTarget(host, port)) {
      return origHttpReq.apply(this, arguments);
    }
    outboundBlockedCount++;
    throw new Error(`ZERO_OUTBOUND_BLOCKED: http.request(${host}:${port})`);
  };
  http.get = function guardedHttpGet(...args) {
    const req = http.request(...args);
    req.end();
    return req;
  };

  https.request = function guardedHttpsRequest() {
    outboundBlockedCount++;
    throw new Error("ZERO_OUTBOUND_BLOCKED: https.request is forbidden in offline tests");
  };
  https.get = https.request;

  const origConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedNetConnect(...args) {
    let host = "";
    let port = 0;
    const first = args[0];
    if (Array.isArray(first)) {
      const opt = first[0];
      if (opt && typeof opt === "object") {
        host = opt.host || opt.hostname || "127.0.0.1";
        port = Number(opt.port || 0);
      } else if (typeof opt === "number") {
        port = opt;
        host = typeof first[1] === "string" ? first[1] : "127.0.0.1";
      }
    } else if (first && typeof first === "object") {
      host = first.host || first.hostname || "127.0.0.1";
      port = Number(first.port || 0);
    } else if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) {
      port = Number(first);
      host = typeof args[1] === "string" ? args[1] : "127.0.0.1";
    }
    if (isAllowedLoopbackTarget(host, port)) {
      return origConnect.apply(this, args);
    }
    outboundBlockedCount++;
    throw new Error(`ZERO_OUTBOUND_BLOCKED: net.connect(${host}:${port})`);
  };
}

export function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wb-test-${prefix}-`));
  const cleanup = () => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  };
  try {
    const res = fn(dir);
    if (res && typeof res.then === "function") {
      return res.finally(cleanup);
    }
    cleanup();
    return res;
  } catch (err) {
    cleanup();
    throw err;
  }
}

export function createFakeClock(initialMs = Date.parse("2027-01-15T08:00:00.000Z")) {
  let now = initialMs;
  return {
    now: () => now,
    iso: () => new Date(now).toISOString(),
    advance: (ms) => { now += ms; return now; },
    set: (ms) => { now = ms; return now; }
  };
}

export function fileSha256(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

export function createSyntheticGenericPlan(overrides = {}) {
  return {
    kind: "study-plan",
    schemaVersion: 1,
    mode: "generic",
    title: "合成复习计划",
    start: "2027-03-01",
    end: "2027-03-14",
    targetMinutes: 600,
    tracks: [
      { id: "t_math", name: "高数", targetMinutes: 360, color: "#68b0b8" },
      { id: "t_eng", name: "英语", targetMinutes: 240, color: "#7ba372" }
    ],
    tasks: [
      { id: "task_1", title: "完成合成例题一", trackId: "t_math", required: true },
      { id: "task_2", title: "完成合成阅读二", trackId: "t_eng", required: false }
    ],
    events: [
      { id: "ev_1", type: "exam", title: "阶段小测", date: "2027-03-10", trackId: "t_math", maxScore: 100 }
    ],
    notebook: {
      enabled: true,
      topics: [{ id: "top_1", name: "微分错题" }]
    },
    ...overrides
  };
}

export async function runSuite(suiteName, cases) {
  installZeroOutboundGuard();
  const results = [];
  let failed = 0;
  for (const tc of cases) {
    const start = Date.now();
    try {
      await tc.fn();
      results.push({ id: tc.id, status: "PASS", ms: Date.now() - start });
      console.log(`  [PASS] ${tc.id} (${tc.title})`);
    } catch (err) {
      failed++;
      results.push({ id: tc.id, status: "FAIL", ms: Date.now() - start, failKind: err.name || "Error", message: err.message });
      console.error(`  [FAIL] ${tc.id} (${tc.title}): ${err.message}`);
    }
  }
  console.log(`\n[${suiteName}] ${results.length - failed}/${results.length} passed, ${failed} failed.`);
  if (failed > 0) process.exitCode = 1;
  return { passed: results.length - failed, failed, results };
}

export { assert };
