#!/usr/bin/env node
/* Zero-dependency Self-Hosted Account & Sync Server for Winter 2027 Workbench
 * - Runtime: Node.js >= 22.13 / 24 / 26 (built-in node:http, node:crypto, node:sqlite)
 * - Compatible with WorkbenchAccount (/auth/v1/*) & WorkbenchCloudSync (/rest/v1/wb_plans_v1)
 * - Direct email + password registration (optional INVITE_CODE), scrypt salted hashes,
 *   HS256 JWT (is_anonymous: false), atomic rotating refresh tokens, strict per-user isolation,
 *   optimistic locking on wb_plans_v1, optional static workbench shell hosting.
 */
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import stream from "node:stream";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";

const HOST = process.env.HOST || "127.0.0.1";
const PORT = parseInt(process.env.PORT || "8890", 10);
const DATA_DIR = path.resolve(process.env.DATA_DIR || "./data");
const STATIC_DIR = process.env.STATIC_DIR ? path.resolve(process.env.STATIC_DIR) : "";
const STATIC_REAL_ROOT = STATIC_DIR && fs.existsSync(STATIC_DIR) ? fs.realpathSync(STATIC_DIR) : "";

function parseStrictHttpsOrigin(raw) {
  const s = String(raw || "").trim();
  if (!s || s.includes("?") || s.includes("#") || /\s/.test(s)) return "";
  let u;
  try { u = new URL(s); } catch { return ""; }
  if (u.protocol !== "https:") return "";
  if (u.username || u.password || u.port) return "";
  if (u.pathname !== "/" && u.pathname !== "") return "";
  if (!u.hostname || !u.hostname.includes(".") || u.hostname.includes("..")) return "";
  return u.origin.toLowerCase();
}

function parseExplicitCorsOrigin(raw) {
  const s = String(raw || "").trim();
  if (!s || s.includes("?") || s.includes("#") || /\s/.test(s)) return "";
  let u;
  try { u = new URL(s); } catch { return ""; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "";
  if (u.username || u.password) return "";
  if (u.pathname !== "/" && u.pathname !== "") return "";
  return u.origin.toLowerCase();
}

const PUBLIC_URL = parseStrictHttpsOrigin(process.env.PUBLIC_URL || "");
const PUBLISHABLE_KEY = String(process.env.PUBLISHABLE_KEY || "").trim();
const JWT_SECRET = String(process.env.JWT_SECRET || "").trim();
const INVITE_CODE = String(process.env.INVITE_CODE || "").trim();
const ALLOWED_ORIGINS = new Set(
  [
    ...(String(process.env.ALLOWED_ORIGINS || "").split(",")),
    ...(String(process.env.EXTRA_CORS_ORIGINS || "").split(","))
  ]
    .map(parseExplicitCorsOrigin)
    .filter(Boolean)
);
// S01: Default ignore X-Forwarded-For; only trust explicit proxy IPs when configured
const TRUSTED_PROXY_IPS = new Set(
  String(process.env.TRUSTED_PROXY_IPS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);
const RL_HMAC_KEY = crypto.randomBytes(32);

const ACCESS_TTL_SEC = 3600;
const REFRESH_TTL_SEC = 30 * 24 * 3600;
const MAX_AUTH_BODY_BYTES = 16 * 1024;
const MAX_PROFILE_JSON_BYTES = 40000;
const MAX_AVATAR_BLOB_BYTES = 29400;
const MAX_PROFILE_BODY_BYTES = 48 * 1024;
const MAX_PLAN_BODY_BYTES = 2 * 1024 * 1024 + 16 * 1024;
const MAX_WIRE_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_PLANS_PER_USER = 100;
const MAX_JSON_DEPTH = 16;
const MAX_DYNAMIC_RATE_BUCKETS = 5000;

// S02: Bounded async scrypt queue (non-blocking event loop)
const SCRYPT_MAX_CONCURRENT = Math.max(1, parseInt(process.env.WB_SCRYPT_CONCURRENT || "2", 10) || 2);
const SCRYPT_MAX_QUEUE = Math.max(1, parseInt(process.env.WB_SCRYPT_MAX_QUEUE || "8", 10) || 8);
const SCRYPT_QUEUE_WAIT_MS = Math.max(200, parseInt(process.env.WB_SCRYPT_WAIT_MS || "5000", 10) || 5000);

// S06(P0): Exact 17-file static Web allowlist (zero wildcards)
const STATIC_ALLOWLIST = new Set([
  "/index.html",
  "/sw.js",
  "/src/manifest.json",
  "/src/styles.css",
  "/src/favicon.ico",
  "/src/icon-192.png",
  "/src/icon-512.png",
  "/src/plans/route-b-140h.js",
  "/src/data.js",
  "/src/store.js",
  "/src/account.js",
  "/src/cloud-sync.js",
  "/src/gamification.js",
  "/src/app.js",
  "/src/assets/bg/qinglv.webp",
  "/src/assets/bg/moye.webp",
  "/src/assets/bg/xuanzhi.webp"
]);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLAN_ID_RE = /^p_[0-9a-f]{32}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PROFILE_FORBIDDEN_CH_RE = /[\x00-\x1f\x7f\r\n\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/;
const AVATAR_DATA_URL_RE = /^data:image\/(webp|jpeg);base64,([A-Za-z0-9+/]+=*)$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const DANGEROUS_KEYS = new Set(["__proto__", "prototype", "constructor"]);

if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) {
  console.error("[FATAL] PORT must be an unprivileged integer 1024..65535");
  process.exit(1);
}
if (!PUBLISHABLE_KEY || !/^sb_publishable_[A-Za-z0-9_-]{16,}$/.test(PUBLISHABLE_KEY)) {
  console.error("[FATAL] PUBLISHABLE_KEY must match ^sb_publishable_[A-Za-z0-9_-]{16,}$");
  process.exit(1);
}
if (!JWT_SECRET || Buffer.byteLength(JWT_SECRET, "utf8") < 32) {
  console.error("[FATAL] JWT_SECRET must be at least 32 bytes");
  process.exit(1);
}

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
const DB_PATH = path.join(DATA_DIR, "workbench-sync.sqlite3");

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    email_norm TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    family_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    revoked_at TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS refresh_tokens (
    token_hash TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    family_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    rotated_at TEXT,
    revoked_at TEXT,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_rt_family ON refresh_tokens(family_id);
  CREATE INDEX IF NOT EXISTS idx_rt_user ON refresh_tokens(user_id);

  CREATE TABLE IF NOT EXISTS wb_plans_v1 (
    user_id TEXT NOT NULL,
    plan_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    write_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, plan_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS wb_profiles_v1 (
    owner_id TEXT PRIMARY KEY,
    profile_json TEXT NOT NULL,
    rev INTEGER NOT NULL DEFAULT 1 CHECK (rev >= 1),
    updated_at TEXT NOT NULL,
    FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
  );
`);

// Prepared statements
const stmtFindUserByNorm = db.prepare("SELECT id, email, email_norm, password_hash, created_at FROM users WHERE email_norm = ?");
const stmtFindUserById = db.prepare("SELECT id, email, email_norm, password_hash, created_at FROM users WHERE id = ?");
const stmtInsertUser = db.prepare("INSERT INTO users (id, email, email_norm, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)");
const stmtUpdateUserPassword = db.prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?");
const stmtInsertSession = db.prepare("INSERT INTO sessions (id, user_id, family_id, created_at, revoked_at) VALUES (?, ?, ?, ?, NULL)");
const stmtFindActiveSession = db.prepare("SELECT id, user_id, family_id, revoked_at FROM sessions WHERE id = ?");
const stmtListActiveSessions = db.prepare(`
  SELECT s.id, s.created_at
  FROM sessions s
  WHERE s.user_id = ?
    AND s.revoked_at IS NULL
    AND (
      s.id = ?
      OR EXISTS (
        SELECT 1 FROM refresh_tokens rt
        WHERE rt.session_id = s.id
          AND rt.user_id = s.user_id
          AND rt.revoked_at IS NULL
          AND rt.rotated_at IS NULL
          AND rt.expires_at > ?
      )
    )
  ORDER BY (CASE WHEN s.id = ? THEN 0 ELSE 1 END) ASC, s.created_at DESC
  LIMIT 51
`);
const stmtRevokeSession = db.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL");
const stmtRevokeSessionOwned = db.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL");
const stmtRevokeOtherSessions = db.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL");
const stmtRevokeUserSessions = db.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL");
const stmtInsertRefresh = db.prepare("INSERT INTO refresh_tokens (token_hash, session_id, user_id, family_id, created_at, expires_at, rotated_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)");
const stmtFindRefresh = db.prepare("SELECT token_hash, session_id, user_id, family_id, expires_at, rotated_at, revoked_at FROM refresh_tokens WHERE token_hash = ?");
const stmtMarkRefreshRotated = db.prepare("UPDATE refresh_tokens SET rotated_at = ? WHERE token_hash = ?");
const stmtRevokeRefreshByFamily = db.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL");
const stmtRevokeRefreshBySession = db.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL");
const stmtRevokeOtherRefreshes = db.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND session_id != ? AND revoked_at IS NULL");
const stmtRevokeRefreshByUser = db.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL");
const stmtPruneOldTokens = db.prepare("DELETE FROM refresh_tokens WHERE expires_at < ?");

const stmtCountPlans = db.prepare("SELECT COUNT(*) AS cnt FROM wb_plans_v1 WHERE user_id = ?");
const stmtInsertPlan = db.prepare("INSERT INTO wb_plans_v1 (user_id, plan_id, revision, write_id, payload_json, updated_at) VALUES (?, ?, 1, ?, ?, ?)");
const stmtPatchPlan = db.prepare("UPDATE wb_plans_v1 SET revision = ?, write_id = ?, payload_json = ?, updated_at = ? WHERE user_id = ? AND plan_id = ? AND revision = ?");
const stmtGetPlanMeta = db.prepare("SELECT user_id, plan_id, revision, write_id, updated_at FROM wb_plans_v1 WHERE user_id = ? AND plan_id = ?");
const stmtGetPlanForPatch = db.prepare("SELECT revision, write_id FROM wb_plans_v1 WHERE user_id = ? AND plan_id = ?");
const stmtFindPlanByWriteId = db.prepare("SELECT plan_id FROM wb_plans_v1 WHERE user_id = ? AND write_id = ? LIMIT 1");

const stmtGetProfile = db.prepare("SELECT owner_id, profile_json, rev FROM wb_profiles_v1 WHERE owner_id = ?");
const stmtInsertProfile = db.prepare("INSERT INTO wb_profiles_v1 (owner_id, profile_json, rev, updated_at) VALUES (?, ?, 1, ?)");
const stmtPatchProfile = db.prepare("UPDATE wb_profiles_v1 SET profile_json = ?, rev = rev + 1, updated_at = ? WHERE owner_id = ? AND rev = ?");

// Pre-computed dummy scrypt hash BEFORE listening (timing equalizer when email does not exist)
const DUMMY_HASH = hashPasswordSyncOnce("dummy-timing-equalizer-secret-value");

function hashPasswordSyncOnce(password) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString("hex")}$${derived.toString("hex")}`;
}

// S02: Bounded async scrypt queue
let scryptActive = 0;
const scryptQueue = [];

function pumpScryptQueue() {
  while (scryptActive < SCRYPT_MAX_CONCURRENT && scryptQueue.length > 0) {
    const job = scryptQueue.shift();
    if (job.settled) continue;
    clearTimeout(job.timer);
    if (job.isAborted && job.isAborted()) {
      job.settled = true;
      job.reject({ status: 499, code: "client_closed", message: "Client disconnected" });
      continue;
    }
    scryptActive++;
    crypto.scrypt(job.password, job.salt, job.keylen, job.opts, (err, derived) => {
      scryptActive--;
      if (!job.settled) {
        job.settled = true;
        if (err) job.reject(err);
        else job.resolve(derived);
      }
      pumpScryptQueue();
    });
  }
}

function scryptQueued(password, salt, keylen, opts, req) {
  return new Promise((resolve, reject) => {
    if (scryptActive >= SCRYPT_MAX_CONCURRENT && scryptQueue.length >= SCRYPT_MAX_QUEUE) {
      return reject({ status: 503, code: "service_busy", message: "Authentication busy, please retry shortly", retryAfterSec: 3 });
    }
    let aborted = false;
    const onClose = () => { aborted = true; };
    if (req && typeof req.once === "function") req.once("close", onClose);

    const job = {
      password,
      salt,
      keylen,
      opts,
      settled: false,
      isAborted: () => aborted,
      timer: null,
      resolve: (val) => {
        if (req && typeof req.off === "function") req.off("close", onClose);
        resolve(val);
      },
      reject: (err) => {
        if (req && typeof req.off === "function") req.off("close", onClose);
        reject(err);
      }
    };
    job.timer = setTimeout(() => {
      if (job.settled) return;
      job.settled = true;
      const idx = scryptQueue.indexOf(job);
      if (idx !== -1) scryptQueue.splice(idx, 1);
      job.reject({ status: 503, code: "service_busy", message: "Authentication queue timeout, please retry", retryAfterSec: 3 });
    }, SCRYPT_QUEUE_WAIT_MS);
    scryptQueue.push(job);
    pumpScryptQueue();
  });
}

function nowIso() {
  return new Date().toISOString();
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function sha256Hex(str) {
  return crypto.createHash("sha256").update(str, "utf8").digest("hex");
}

function safeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length) {
    // Compare against dummy buffer of same length to avoid leaking length trivially
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

async function hashPasswordAsync(password, req) {
  const salt = crypto.randomBytes(16);
  const derived = await scryptQueued(password, salt, 64, { N: 16384, r: 8, p: 1 }, req);
  return `scrypt$16384$8$1$${salt.toString("hex")}$${derived.toString("hex")}`;
}

async function verifyPasswordAsync(password, stored, req) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const N = parseInt(parts[1], 10);
  const r = parseInt(parts[2], 10);
  const p = parseInt(parts[3], 10);
  if (!Number.isInteger(N) || N < 1024 || N > 65536 || !Number.isInteger(r) || r < 1 || r > 32 || !Number.isInteger(p) || p < 1 || p > 8) {
    return false;
  }
  const salt = Buffer.from(parts[4], "hex");
  const expected = Buffer.from(parts[5], "hex");
  if (salt.length !== 16 || expected.length !== 64) return false;
  const derived = await scryptQueued(password, salt, 64, { N, r, p }, req);
  return crypto.timingSafeEqual(derived, expected);
}

function b64urlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function b64urlDecodeJson(seg) {
  if (typeof seg !== "string" || !/^[A-Za-z0-9_-]+$/.test(seg)) return null;
  let b64 = seg.replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4) b64 += "=";
  try {
    const parsed = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function signAccessToken(user, sessionId) {
  const iat = nowSec();
  const exp = iat + ACCESS_TTL_SEC;
  const header = b64urlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64urlEncode(JSON.stringify({
    iss: "wb-selfhosted",
    aud: "authenticated",
    role: "authenticated",
    sub: user.id,
    sid: sessionId,
    email: user.email,
    is_anonymous: false,
    iat,
    exp
  }));
  const signingInput = `${header}.${payload}`;
  const sig = b64urlEncode(crypto.createHmac("sha256", JWT_SECRET).update(signingInput, "utf8").digest());
  return { token: `${signingInput}.${sig}`, expiresAt: exp, expiresIn: ACCESS_TTL_SEC };
}

function verifyAccessToken(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const hdr = b64urlDecodeJson(parts[0]);
  const pl = b64urlDecodeJson(parts[1]);
  if (!hdr || !pl || hdr.alg !== "HS256" || hdr.typ !== "JWT") return null;
  const signingInput = `${parts[0]}.${parts[1]}`;
  const expectedSig = b64urlEncode(crypto.createHmac("sha256", JWT_SECRET).update(signingInput, "utf8").digest());
  if (!safeEqualStr(parts[2], expectedSig)) return null;
  if (pl.is_anonymous !== false || typeof pl.sub !== "string" || !UUID_RE.test(pl.sub)) return null;
  if (typeof pl.sid !== "string" || !UUID_RE.test(pl.sid)) return null;
  if (typeof pl.exp !== "number" || pl.exp <= nowSec()) return null;

  const sess = stmtFindActiveSession.get(pl.sid);
  if (!sess || sess.revoked_at !== null || sess.user_id !== pl.sub) return null;
  const user = stmtFindUserById.get(pl.sub);
  if (!user) return null;
  return { user, sessionId: pl.sid, familyId: sess.family_id };
}

function createSessionAndTokens(user, expectedPasswordHash) {
  const sessionId = crypto.randomUUID();
  const familyId = crypto.randomUUID();
  const rawRefresh = "rt_" + crypto.randomBytes(32).toString("hex");
  const refreshHash = sha256Hex(rawRefresh);
  const ts = nowIso();
  const expRefresh = nowSec() + REFRESH_TTL_SEC;

  db.exec("BEGIN IMMEDIATE");
  try {
    // S02: Re-verify user & password_hash inside short tx after async scrypt
    const freshUser = stmtFindUserById.get(user.id);
    if (!freshUser || (expectedPasswordHash && freshUser.password_hash !== expectedPasswordHash)) {
      db.exec("ROLLBACK");
      return null;
    }
    stmtInsertSession.run(sessionId, freshUser.id, familyId, ts);
    stmtInsertRefresh.run(refreshHash, sessionId, freshUser.id, familyId, ts, expRefresh);
    db.exec("COMMIT");
    user = freshUser;
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch {}
    throw err;
  }

  const acc = signAccessToken(user, sessionId);
  return {
    access_token: acc.token,
    refresh_token: rawRefresh,
    token_type: "bearer",
    expires_in: acc.expiresIn,
    expires_at: acc.expiresAt,
    user: formatUserPublic(user)
  };
}

function formatUserPublic(user) {
  return {
    id: user.id,
    email: user.email,
    is_anonymous: false,
    email_confirmed_at: user.created_at,
    created_at: user.created_at
  };
}

// S01: Per-bucket window sliding rate limiter (separate fixed global buckets + capped dynamic buckets + HMAC-keyed)
const globalRateBuckets = new Map();
const dynamicRateBuckets = new Map();
const rateLimitRejectCounts = Object.create(null);

function hashBucketKey(prefix, rawKey) {
  return prefix + ":" + crypto.createHmac("sha256", RL_HMAC_KEY).update(String(rawKey || ""), "utf8").digest("hex").slice(0, 32);
}

function sweepExpiredDynamicBuckets(now) {
  for (const [k, b] of dynamicRateBuckets) {
    if (!b || now >= b.expiresAt) {
      dynamicRateBuckets.delete(k);
    }
  }
}

function checkRateBucket(map, key, maxHits, windowMs, isDynamic, category) {
  const now = Date.now();
  let b = map.get(key);
  if (!b && isDynamic && map.size >= MAX_DYNAMIC_RATE_BUCKETS) {
    sweepExpiredDynamicBuckets(now);
    if (map.size >= MAX_DYNAMIC_RATE_BUCKETS) {
      rateLimitRejectCounts[category] = (rateLimitRejectCounts[category] || 0) + 1;
      return { allowed: false, retryAfterSec: 60 };
    }
  }
  const activeHits = b ? b.hits.filter((t) => now - t < b.windowMs) : [];
  if (activeHits.length >= maxHits) {
    const oldest = activeHits[0];
    const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000));
    map.set(key, { windowMs, hits: activeHits, expiresAt: activeHits[activeHits.length - 1] + windowMs });
    rateLimitRejectCounts[category] = (rateLimitRejectCounts[category] || 0) + 1;
    return { allowed: false, retryAfterSec };
  }
  activeHits.push(now);
  map.set(key, { windowMs, hits: activeHits, expiresAt: now + windowMs });
  return { allowed: true, retryAfterSec: 0 };
}

function checkGlobalRate(category, maxHits, windowMs) {
  return checkRateBucket(globalRateBuckets, `global:${category}`, maxHits, windowMs, false, category);
}

function checkDynamicRate(category, rawKey, maxHits, windowMs) {
  return checkRateBucket(dynamicRateBuckets, hashBucketKey(category, rawKey), maxHits, windowMs, true, category);
}

function getTrustedClientIp(req) {
  // S01: Ignore X-Forwarded-For by default; only parse right-to-left when direct peer is in TRUSTED_PROXY_IPS
  if (TRUSTED_PROXY_IPS.size === 0) return "";
  const peer = String((req.socket && req.socket.remoteAddress) || "").trim().toLowerCase();
  if (!peer || !TRUSTED_PROXY_IPS.has(peer)) return "";
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff !== "string" || !xff.trim()) return "";
  const hops = xff.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  for (let i = hops.length - 1; i >= 0; i--) {
    if (!TRUSTED_PROXY_IPS.has(hops[i])) {
      return hops[i].slice(0, 64);
    }
  }
  return "";
}

function isAllowedCorsOrigin(origin) {
  if (!origin || typeof origin !== "string") return false;
  const norm = parseExplicitCorsOrigin(origin);
  if (!norm) return false;
  if (PUBLIC_URL && norm === PUBLIC_URL) return true;
  if (ALLOWED_ORIGINS.has(norm)) return true;
  if (norm === "https://appassets.androidplatform.net") return true;
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?$/i.test(norm)) return true;
  return false;
}

function applyCommonHeaders(req, res, isApi) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  if (isApi) {
    res.setHeader("Cache-Control", "no-store");
  }
  const origin = req.headers.origin;
  if (origin && isAllowedCorsOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "apikey, authorization, content-type, prefer, accept");
    res.setHeader("Access-Control-Expose-Headers", "Retry-After");
    res.setHeader("Access-Control-Max-Age", "600");
  }
}

function sendJson(req, res, statusCode, obj, extraHeaders) {
  applyCommonHeaders(req, res, true);
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, String(v));
  }
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length
  });
  res.end(body);
}

function sendNoContent(req, res, statusCode = 204) {
  applyCommonHeaders(req, res, true);
  res.writeHead(statusCode);
  res.end();
}

// D01: Strict raw JSON scanner rejecting duplicate keys, dangerous keys (__proto__/prototype/constructor), and excessive depth
function scanJsonSafetyStrict(rawText, maxDepth = MAX_JSON_DEPTH) {
  const len = rawText.length;
  let i = 0;
  function skipWs() {
    while (i < len) {
      const c = rawText.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) i++;
      else break;
    }
  }
  function readString() {
    if (rawText.charCodeAt(i) !== 34) return null;
    i++;
    let out = "";
    while (i < len) {
      const c = rawText.charCodeAt(i);
      if (c < 0x20) return null;
      if (c === 34) { i++; return out; }
      if (c === 92) {
        i++;
        if (i >= len) return null;
        const esc = rawText[i++];
        if (esc === '"' || esc === "\\" || esc === "/") out += esc;
        else if (esc === "b") out += "\b";
        else if (esc === "f") out += "\f";
        else if (esc === "n") out += "\n";
        else if (esc === "r") out += "\r";
        else if (esc === "t") out += "\t";
        else if (esc === "u") {
          const hex = rawText.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
        } else return null;
      } else {
        out += rawText[i++];
      }
    }
    return null;
  }
  function parseVal(depth) {
    if (depth > maxDepth) return { ok: false, message: "JSON nesting depth exceeded" };
    skipWs();
    if (i >= len) return { ok: false, message: "Unexpected end of JSON" };
    const ch = rawText[i];
    if (ch === "{") {
      i++;
      skipWs();
      const seen = new Set();
      if (rawText[i] === "}") { i++; return { ok: true }; }
      while (i < len) {
        skipWs();
        const k = readString();
        if (k === null) return { ok: false, message: "Invalid JSON object key" };
        if (DANGEROUS_KEYS.has(k)) return { ok: false, message: "Forbidden JSON property name" };
        if (seen.has(k)) return { ok: false, message: "Duplicate JSON object key" };
        seen.add(k);
        skipWs();
        if (rawText[i] !== ":") return { ok: false, message: "Expected colon in JSON object" };
        i++;
        const vRes = parseVal(depth + 1);
        if (!vRes.ok) return vRes;
        skipWs();
        if (rawText[i] === ",") { i++; continue; }
        if (rawText[i] === "}") { i++; return { ok: true }; }
        return { ok: false, message: "Malformed JSON object" };
      }
      return { ok: false, message: "Unterminated JSON object" };
    }
    if (ch === "[") {
      i++;
      skipWs();
      if (rawText[i] === "]") { i++; return { ok: true }; }
      while (i < len) {
        const vRes = parseVal(depth + 1);
        if (!vRes.ok) return vRes;
        skipWs();
        if (rawText[i] === ",") { i++; continue; }
        if (rawText[i] === "]") { i++; return { ok: true }; }
        return { ok: false, message: "Malformed JSON array" };
      }
      return { ok: false, message: "Unterminated JSON array" };
    }
    if (ch === '"') {
      return readString() === null ? { ok: false, message: "Invalid JSON string" } : { ok: true };
    }
    if (rawText.startsWith("true", i)) { i += 4; return { ok: true }; }
    if (rawText.startsWith("false", i)) { i += 5; return { ok: true }; }
    if (rawText.startsWith("null", i)) { i += 4; return { ok: true }; }
    const numMatch = rawText.slice(i).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
    if (numMatch) { i += numMatch[0].length; return { ok: true }; }
    return { ok: false, message: "Unexpected token in JSON" };
  }
  const top = parseVal(0);
  if (!top.ok) return top;
  skipWs();
  if (i !== len) return { ok: false, message: "Trailing content after JSON" };
  return { ok: true };
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const cl = req.headers["content-length"];
    if (cl && /^\d+$/.test(cl) && parseInt(cl, 10) > maxBytes) {
      return reject({ status: 413, code: "payload_too_large", message: "Request body exceeds size limit" });
    }
    const chunks = [];
    let total = 0;
    let done = false;
    req.on("data", (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        req.destroy();
        reject({ status: 413, code: "payload_too_large", message: "Request body exceeds size limit" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      const safe = scanJsonSafetyStrict(raw, MAX_JSON_DEPTH);
      if (!safe.ok) {
        return reject({ status: 400, code: "unsafe_json", message: safe.message });
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return reject({ status: 400, code: "invalid_json", message: "JSON body must be an object" });
        }
        resolve(parsed);
      } catch {
        reject({ status: 400, code: "invalid_json", message: "Malformed JSON body" });
      }
    });
    req.on("error", () => {
      if (done) return;
      done = true;
      reject({ status: 400, code: "read_error", message: "Failed to read request body" });
    });
  });
}

function verifyApiKey(req) {
  const key = req.headers["apikey"];
  if (typeof key !== "string" || !safeEqualStr(key.trim(), PUBLISHABLE_KEY)) {
    return false;
  }
  return true;
}

function extractBearer(req) {
  const auth = req.headers["authorization"];
  if (typeof auth !== "string") return "";
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : "";
}

function getEffectivePublicUrl() {
  // S03: NEVER derive public URL from Host header; return explicit validated HTTPS PUBLIC_URL only
  return PUBLIC_URL || "";
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isPosSafeInt(n) {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 1 && n <= Number.MAX_SAFE_INTEGER;
}

function checkExactKeys(obj, allowedSet, requiredList) {
  const keys = Object.keys(obj);
  for (const k of keys) {
    if (!allowedSet.has(k)) return { ok: false, message: `unexpected key: ${k}` };
  }
  if (requiredList) {
    for (const r of requiredList) {
      if (!Object.prototype.hasOwnProperty.call(obj, r)) return { ok: false, message: `missing key: ${r}` };
    }
  }
  return { ok: true };
}

const WIRE_TOP_KEYS = new Set(["wireVersion", "plan", "progress"]);
const GENERIC_PLAN_KEYS = new Set([
  "kind", "schemaVersion", "mode", "title", "start", "end",
  "targetMinutes", "bufferMinutes", "tracks", "periods", "rest",
  "tasks", "events", "notebook", "timerMinutes"
]);
const GENERIC_PROG_KEYS = new Set(["progressVersion", "tasks", "timeLogs", "dailyNotes", "events", "mistakes"]);
const BUILTIN_PLAN_KEYS = new Set(["kind", "schemaVersion", "mode", "templateId", "revision"]);
const BUILTIN_PROG_KEYS = new Set([
  "schemaVersion", "d1Gates", "tasks", "auxTaskStates", "timeLogs",
  "dailyNotes", "exams", "quickSubmitGuard", "rubricMastery",
  "mistakes", "v2Tasks", "fuseOverride", "fuseOverrideReason",
  "marchWeek1", "summerDecision", "gpaLevel"
]);
const PLAN_POST_BODY_KEYS = new Set(["user_id", "plan_id", "revision", "write_id", "payload"]);
const PLAN_PATCH_BODY_KEYS = new Set(["revision", "write_id", "payload"]);
const PROFILE_POST_BODY_KEYS = new Set(["owner_id", "profile", "rev"]);
const PROFILE_PATCH_BODY_KEYS = new Set(["profile", "rev"]);
const PROFILE_FIELD_KEYS = new Set(["displayName", "avatarDataUrl", "updatedAt"]);

function validateWirePayloadV1Strict(payload) {
  if (!isPlainObject(payload)) return { ok: false, message: "payload must be an object" };
  const topChk = checkExactKeys(payload, WIRE_TOP_KEYS, ["wireVersion", "plan", "progress"]);
  if (!topChk.ok) return topChk;
  if (payload.wireVersion !== 1) return { ok: false, message: "unsupported wireVersion" };

  const plan = payload.plan;
  const prog = payload.progress;
  if (!isPlainObject(plan) || !isPlainObject(prog)) {
    return { ok: false, message: "plan and progress must be objects" };
  }
  if (plan.kind !== "study-plan" || plan.schemaVersion !== 1) {
    return { ok: false, message: "invalid plan kind or schemaVersion" };
  }
  if (!isPlainObject(prog.tasks) || !Array.isArray(prog.timeLogs) || !isPlainObject(prog.dailyNotes) || !Array.isArray(prog.mistakes)) {
    return { ok: false, message: "invalid core progress container types" };
  }

  if (plan.mode === "generic") {
    const pk = checkExactKeys(plan, GENERIC_PLAN_KEYS, ["kind", "schemaVersion", "mode", "title", "start", "end", "tracks", "tasks"]);
    if (!pk.ok) return { ok: false, message: `plan: ${pk.message}` };
    const prk = checkExactKeys(prog, GENERIC_PROG_KEYS, ["progressVersion", "tasks", "timeLogs", "dailyNotes", "events", "mistakes"]);
    if (!prk.ok) return { ok: false, message: `progress: ${prk.message}` };
    if (prog.progressVersion !== 1) return { ok: false, message: "invalid generic progressVersion" };
    if (typeof plan.title !== "string" || !plan.title.trim() || plan.title.length > 160) return { ok: false, message: "invalid plan title" };
    if (typeof plan.start !== "string" || !ISO_DATE_RE.test(plan.start) || typeof plan.end !== "string" || !ISO_DATE_RE.test(plan.end) || plan.start > plan.end) {
      return { ok: false, message: "invalid plan start/end date" };
    }
    if (!Array.isArray(plan.tracks) || plan.tracks.length === 0 || !Array.isArray(plan.tasks)) {
      return { ok: false, message: "invalid generic tracks or tasks" };
    }
    if (!isPlainObject(prog.events)) return { ok: false, message: "generic progress.events must be an object" };
  } else if (plan.mode === "builtin") {
    const pk = checkExactKeys(plan, BUILTIN_PLAN_KEYS, ["kind", "schemaVersion", "mode", "templateId", "revision"]);
    if (!pk.ok) return { ok: false, message: `plan: ${pk.message}` };
    if (plan.templateId !== "route-b-140h" || plan.revision !== "2026-12-26") {
      return { ok: false, message: "unsupported builtin templateId or revision" };
    }
    const prk = checkExactKeys(prog, BUILTIN_PROG_KEYS, ["schemaVersion", "d1Gates", "tasks", "auxTaskStates", "timeLogs", "dailyNotes", "exams", "quickSubmitGuard", "rubricMastery", "mistakes", "v2Tasks", "fuseOverride", "fuseOverrideReason", "marchWeek1", "summerDecision", "gpaLevel"]);
    if (!prk.ok) return { ok: false, message: `progress: ${prk.message}` };
    if (prog.schemaVersion !== 2) return { ok: false, message: "invalid builtin progress schemaVersion" };
    if (!isPlainObject(prog.exams) || !isPlainObject(prog.d1Gates) || !isPlainObject(prog.auxTaskStates) ||
        !isPlainObject(prog.quickSubmitGuard) || !isPlainObject(prog.rubricMastery) || !isPlainObject(prog.v2Tasks) ||
        !isPlainObject(prog.marchWeek1) || !isPlainObject(prog.summerDecision)) {
      return { ok: false, message: "invalid builtin progress map container" };
    }
    if (prog.fuseOverride !== "auto" && prog.fuseOverride !== "force_trip") {
      return { ok: false, message: "invalid fuseOverride value" };
    }
    if (typeof prog.fuseOverrideReason !== "string" || typeof prog.gpaLevel !== "string") {
      return { ok: false, message: "invalid builtin scalar fields" };
    }
  } else {
    return { ok: false, message: "unsupported plan mode" };
  }

  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, "utf8") > MAX_WIRE_PAYLOAD_BYTES) {
    return { ok: false, message: "payload exceeds 2 MiB limit" };
  }
  return { ok: true, json: serialized };
}

function parseJpegDims(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return null;
  let off = 2;
  while (off + 4 <= buf.length) {
    while (off < buf.length && buf[off] === 0xff) off++;
    if (off >= buf.length) break;
    const marker = buf[off++];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) break;
    if (off + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(off);
    if (segLen < 2 || off + segLen > buf.length) break;
    const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segLen >= 7) {
      const h = buf.readUInt16BE(off + 3);
      const w = buf.readUInt16BE(off + 5);
      return { width: w, height: h };
    }
    off += segLen;
  }
  return null;
}

function parseWebpDims(buf) {
  if (buf.length < 30) return null;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WEBP") return null;
  const chunk = buf.toString("ascii", 12, 16);
  if (chunk === "VP8X") {
    const flags = buf[20];
    if (flags & 0x02) return null; // animated WebP forbidden
    const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    return { width: w, height: h };
  }
  if (chunk === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
    const w = buf.readUInt16LE(26) & 0x3fff;
    const h = buf.readUInt16LE(28) & 0x3fff;
    return { width: w, height: h };
  }
  if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
    const b0 = buf[21], b1 = buf[22], b2 = buf[23], b3 = buf[24];
    const w = 1 + (((b1 & 0x3f) << 8) | b0);
    const h = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
    return { width: w, height: h };
  }
  return null;
}

function validateProfilePayloadStrict(profile) {
  if (!isPlainObject(profile)) return { ok: false, message: "profile must be an object" };
  const keyChk = checkExactKeys(profile, PROFILE_FIELD_KEYS, ["displayName", "avatarDataUrl", "updatedAt"]);
  if (!keyChk.ok) return keyChk;
  if (typeof profile.displayName !== "string" || typeof profile.avatarDataUrl !== "string" || typeof profile.updatedAt !== "string") {
    return { ok: false, message: "profile fields must be strings" };
  }
  const dn = profile.displayName.normalize("NFC").trim();
  if (dn !== profile.displayName || PROFILE_FORBIDDEN_CH_RE.test(dn)) {
    return { ok: false, message: "displayName contains invalid whitespace or control characters" };
  }
  const cpLen = Array.from(dn).length;
  if (cpLen > 20) {
    return { ok: false, message: "displayName exceeds 20 Unicode code points" };
  }
  if (!ISO_UTC_RE.test(profile.updatedAt) || !Number.isFinite(Date.parse(profile.updatedAt))) {
    return { ok: false, message: "updatedAt must be a valid UTC ISO string" };
  }
  const av = profile.avatarDataUrl;
  if (av !== "") {
    if (av.length > 39300) return { ok: false, message: "avatarDataUrl too long" };
    const m = av.match(AVATAR_DATA_URL_RE);
    if (!m) return { ok: false, message: "avatarDataUrl must be webp or jpeg base64 data URL" };
    const fmt = m[1];
    const rawBuf = Buffer.from(m[2], "base64");
    if (rawBuf.length === 0 || rawBuf.length > MAX_AVATAR_BLOB_BYTES) {
      return { ok: false, message: "avatar binary exceeds 29,400 bytes" };
    }
    const dims = fmt === "webp" ? parseWebpDims(rawBuf) : parseJpegDims(rawBuf);
    if (!dims || (dims.width !== 192 && dims.width !== 160) || dims.width !== dims.height) {
      return { ok: false, message: "avatar must be a valid 192x192 or 160x160 square webp/jpeg" };
    }
  }
  const clean = { displayName: dn, avatarDataUrl: av, updatedAt: profile.updatedAt };
  const json = JSON.stringify(clean);
  if (Buffer.byteLength(json, "utf8") > MAX_PROFILE_JSON_BYTES) {
    return { ok: false, message: "profile JSON exceeds 40,000 UTF-8 bytes" };
  }
  return { ok: true, profile: clean, json };
}

// ---------------------------------------------------------------------------
// Auth route handlers (/auth/v1/*)
// ---------------------------------------------------------------------------
async function handleAuth(req, res, urlObj) {
  if (!verifyApiKey(req)) {
    return sendJson(req, res, 401, { error: "invalid_api_key", message: "Invalid API key" });
  }
  const p = urlObj.pathname;
  const trustedIp = getTrustedClientIp(req);

  // POST /auth/v1/signup
  if (req.method === "POST" && p === "/auth/v1/signup") {
    const rlGlobal = checkGlobalRate("signup", 30, 15 * 60 * 1000);
    if (!rlGlobal.allowed) {
      return sendJson(req, res, 429, { error_code: "over_request_rate_limit", message: "Too many signup attempts" }, { "Retry-After": rlGlobal.retryAfterSec });
    }
    if (trustedIp) {
      const rlIp = checkDynamicRate("signup_ip", trustedIp, 10, 15 * 60 * 1000);
      if (!rlIp.allowed) {
        return sendJson(req, res, 429, { error_code: "over_request_rate_limit", message: "Too many signup attempts" }, { "Retry-After": rlIp.retryAfterSec });
      }
    }
    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    if (INVITE_CODE) {
      const provided = typeof body.invite_code === "string" ? body.invite_code.trim() : "";
      if (!provided || !safeEqualStr(provided, INVITE_CODE)) {
        return sendJson(req, res, 403, { error_code: "invalid_invite_code", message: "Invalid invite code" });
      }
    }
    const email = typeof body.email === "string" ? body.email.trim() : "";
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
      return sendJson(req, res, 400, { error_code: "invalid_email", message: "Invalid email address" });
    }
    const emailNorm = email.toLowerCase();
    const rlEmail = checkDynamicRate("signup_email", emailNorm, 5, 15 * 60 * 1000);
    if (!rlEmail.allowed) {
      return sendJson(req, res, 429, { error_code: "over_request_rate_limit", message: "Too many signup attempts for this email" }, { "Retry-After": rlEmail.retryAfterSec });
    }
    const password = typeof body.password === "string" ? body.password : "";
    if (password.length < 8 || password.length > 128) {
      return sendJson(req, res, 422, { error_code: "weak_password", message: "Password should be at least 8 characters" });
    }
    if (stmtFindUserByNorm.get(emailNorm)) {
      return sendJson(req, res, 422, { error_code: "user_already_exists", msg: "User already registered" });
    }
    const id = crypto.randomUUID();
    const ts = nowIso();
    const pwHash = await hashPasswordAsync(password, req);
    try {
      stmtInsertUser.run(id, email, emailNorm, pwHash, ts, ts);
    } catch (e) {
      if (String(e && e.message || "").includes("UNIQUE")) {
        return sendJson(req, res, 422, { error_code: "user_already_exists", msg: "User already registered" });
      }
      throw e;
    }
    const user = { id, email, email_norm: emailNorm, password_hash: pwHash, created_at: ts };
    const sessionPayload = createSessionAndTokens(user, pwHash);
    if (!sessionPayload) {
      return sendJson(req, res, 409, { error_code: "signup_conflict", message: "Account state changed during signup" });
    }
    return sendJson(req, res, 200, sessionPayload);
  }

  // POST /auth/v1/token?grant_type=password|refresh_token
  if (req.method === "POST" && p === "/auth/v1/token") {
    const grant = urlObj.searchParams.get("grant_type") || "";
    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);

    if (grant === "password") {
      const rlGlobal = checkGlobalRate("login", 120, 15 * 60 * 1000);
      if (!rlGlobal.allowed) {
        return sendJson(req, res, 429, { error_code: "over_request_rate_limit", message: "Too many login attempts" }, { "Retry-After": rlGlobal.retryAfterSec });
      }
      if (trustedIp) {
        const rlIp = checkDynamicRate("login_ip", trustedIp, 25, 15 * 60 * 1000);
        if (!rlIp.allowed) {
          return sendJson(req, res, 429, { error_code: "over_request_rate_limit", message: "Too many login attempts" }, { "Retry-After": rlIp.retryAfterSec });
        }
      }
      const email = typeof body.email === "string" ? body.email.trim().slice(0, 254) : "";
      const emailNorm = email.toLowerCase();
      const password = typeof body.password === "string" ? body.password : "";
      const rlEmail = checkDynamicRate("login_email", emailNorm || "empty", 12, 15 * 60 * 1000);
      if (!rlEmail.allowed) {
        return sendJson(req, res, 429, { error_code: "over_request_rate_limit", message: "Too many login attempts for this account" }, { "Retry-After": rlEmail.retryAfterSec });
      }
      const user = emailNorm ? stmtFindUserByNorm.get(emailNorm) : null;
      const capHash = user ? user.password_hash : DUMMY_HASH;
      const okPw = user
        ? await verifyPasswordAsync(password, capHash, req)
        : ((await verifyPasswordAsync(password || "x", DUMMY_HASH, req)) && false);
      if (!user || !okPw) {
        return sendJson(req, res, 400, { error: "invalid_grant", error_code: "invalid_credentials", error_description: "Invalid login credentials" });
      }
      const sessionPayload = createSessionAndTokens(user, capHash);
      if (!sessionPayload) {
        return sendJson(req, res, 400, { error: "invalid_grant", error_code: "invalid_credentials", error_description: "Invalid login credentials" });
      }
      return sendJson(req, res, 200, sessionPayload);
    }

    if (grant === "refresh_token") {
      const rlGlobal = checkGlobalRate("refresh", 300, 5 * 60 * 1000);
      if (!rlGlobal.allowed) {
        return sendJson(req, res, 429, { error_code: "over_request_rate_limit", message: "Too many refresh requests" }, { "Retry-After": rlGlobal.retryAfterSec });
      }
      if (trustedIp) {
        const rlIp = checkDynamicRate("refresh_ip", trustedIp, 60, 5 * 60 * 1000);
        if (!rlIp.allowed) {
          return sendJson(req, res, 429, { error_code: "over_request_rate_limit", message: "Too many refresh requests" }, { "Retry-After": rlIp.retryAfterSec });
        }
      }
      const rt = typeof body.refresh_token === "string" ? body.refresh_token.trim() : "";
      if (!rt || rt.length > 256) {
        return sendJson(req, res, 400, { error_code: "refresh_token_not_found", message: "Invalid refresh token" });
      }
      const rtHash = sha256Hex(rt);
      const ts = nowIso();
      const nowS = nowSec();
      let newRt = "";
      let user = null;
      let sessionId = "";

      db.exec("BEGIN IMMEDIATE");
      try {
        const rec = stmtFindRefresh.get(rtHash);
        if (!rec) {
          db.exec("ROLLBACK");
          return sendJson(req, res, 400, { error_code: "refresh_token_not_found", message: "Refresh token not found" });
        }
        if (rec.rotated_at !== null || rec.revoked_at !== null) {
          // Reuse detection: revoke entire token family + session immediately
          stmtRevokeRefreshByFamily.run(ts, rec.family_id);
          stmtRevokeSession.run(ts, rec.session_id);
          db.exec("COMMIT");
          return sendJson(req, res, 400, { error_code: "refresh_token_already_used", message: "Refresh token already used" });
        }
        const sess = stmtFindActiveSession.get(rec.session_id);
        if (!sess || sess.revoked_at !== null) {
          stmtRevokeRefreshByFamily.run(ts, rec.family_id);
          db.exec("COMMIT");
          return sendJson(req, res, 400, { error_code: "session_not_found", message: "Session revoked" });
        }
        if (rec.expires_at <= nowS) {
          stmtRevokeRefreshBySession.run(ts, rec.session_id);
          stmtRevokeSession.run(ts, rec.session_id);
          db.exec("COMMIT");
          return sendJson(req, res, 400, { error_code: "session_expired", message: "Session expired" });
        }
        user = stmtFindUserById.get(rec.user_id);
        if (!user) {
          db.exec("ROLLBACK");
          return sendJson(req, res, 400, { error_code: "session_not_found", message: "User not found" });
        }
        newRt = "rt_" + crypto.randomBytes(32).toString("hex");
        const newHash = sha256Hex(newRt);
        stmtMarkRefreshRotated.run(ts, rtHash);
        stmtInsertRefresh.run(newHash, rec.session_id, rec.user_id, rec.family_id, ts, nowS + REFRESH_TTL_SEC);
        sessionId = rec.session_id;
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        throw err;
      }

      const acc = signAccessToken(user, sessionId);
      return sendJson(req, res, 200, {
        access_token: acc.token,
        refresh_token: newRt,
        token_type: "bearer",
        expires_in: acc.expiresIn,
        expires_at: acc.expiresAt,
        user: formatUserPublic(user)
      });
    }

    return sendJson(req, res, 400, { error_code: "unsupported_grant_type", message: "Unsupported grant_type" });
  }

  // GET /auth/v1/user
  if (req.method === "GET" && p === "/auth/v1/user") {
    const auth = verifyAccessToken(extractBearer(req));
    if (!auth) {
      return sendJson(req, res, 401, { error_code: "bad_jwt", message: "Invalid or expired token" });
    }
    return sendJson(req, res, 200, formatUserPublic(auth.user));
  }

  // PUT /auth/v1/user (change password with current_password check + S01/S02 rate limit & post-await re-verification)
  if (req.method === "PUT" && p === "/auth/v1/user") {
    const rlGlobal = checkGlobalRate("password", 30, 15 * 60 * 1000);
    if (!rlGlobal.allowed) {
      return sendJson(req, res, 429, { error_code: "over_request_rate_limit", message: "Too many password change attempts" }, { "Retry-After": rlGlobal.retryAfterSec });
    }
    const auth = verifyAccessToken(extractBearer(req));
    if (!auth) {
      return sendJson(req, res, 401, { error_code: "bad_jwt", message: "Invalid or expired token" });
    }
    const rlUid = checkDynamicRate("password_uid", auth.user.id, 5, 15 * 60 * 1000);
    if (!rlUid.allowed) {
      return sendJson(req, res, 429, { error_code: "over_request_rate_limit", message: "Too many password change attempts for this account" }, { "Retry-After": rlUid.retryAfterSec });
    }
    const capPwHash = auth.user.password_hash;
    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    const curPw = typeof body.current_password === "string" ? body.current_password : "";
    const newPw = typeof body.password === "string" ? body.password : "";
    if (!curPw || !(await verifyPasswordAsync(curPw, capPwHash, req))) {
      return sendJson(req, res, 403, { error_code: "current_password_invalid", message: "Current password is incorrect" });
    }
    if (newPw.length < 8 || newPw.length > 128) {
      return sendJson(req, res, 422, { error_code: "weak_password", message: "Password should be at least 8 characters" });
    }
    if (safeEqualStr(curPw, newPw)) {
      return sendJson(req, res, 422, { error_code: "same_password", message: "New password should be different from the old password" });
    }
    const nextHash = await hashPasswordAsync(newPw, req);
    const ts = nowIso();
    db.exec("BEGIN IMMEDIATE");
    try {
      // S02: Re-verify active session AND unchanged password_hash inside short write tx
      const curSess = stmtFindActiveSession.get(auth.sessionId);
      if (!curSess || curSess.revoked_at !== null || curSess.user_id !== auth.user.id) {
        db.exec("ROLLBACK");
        return sendJson(req, res, 401, { error_code: "session_revoked", message: "Session was revoked during password update" });
      }
      const freshUser = stmtFindUserById.get(auth.user.id);
      if (!freshUser || freshUser.password_hash !== capPwHash) {
        db.exec("ROLLBACK");
        return sendJson(req, res, 409, { error_code: "password_changed_concurrently", message: "Password was already modified, please sign in again" });
      }
      stmtUpdateUserPassword.run(nextHash, ts, auth.user.id);
      stmtRevokeUserSessions.run(ts, auth.user.id);
      stmtRevokeRefreshByUser.run(ts, auth.user.id);
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
    return sendJson(req, res, 200, formatUserPublic(auth.user));
  }

  // POST /auth/v1/logout?scope=local|others
  if (req.method === "POST" && p === "/auth/v1/logout") {
    const scope = urlObj.searchParams.get("scope") || "local";
    const auth = verifyAccessToken(extractBearer(req));
    if (auth) {
      const ts = nowIso();
      db.exec("BEGIN IMMEDIATE");
      try {
        if (scope === "others") {
          stmtRevokeOtherSessions.run(ts, auth.user.id, auth.sessionId);
          stmtRevokeOtherRefreshes.run(ts, auth.user.id, auth.sessionId);
        } else {
          stmtRevokeSession.run(ts, auth.sessionId);
          stmtRevokeRefreshBySession.run(ts, auth.sessionId);
        }
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        throw err;
      }
    }
    return sendNoContent(req, res, 204);
  }

  // GET /auth/v1/sessions (S08: current session OR sessions with valid unrevoked/unrotated/unexpired refresh token, 50+1 hasMore)
  if (req.method === "GET" && p === "/auth/v1/sessions") {
    const auth = verifyAccessToken(extractBearer(req));
    if (!auth) {
      return sendJson(req, res, 401, { error_code: "bad_jwt", message: "Invalid or expired token" });
    }
    const rawRows = stmtListActiveSessions.all(auth.user.id, auth.sessionId, nowSec(), auth.sessionId);
    const hasMore = rawRows.length > 50;
    const seen = new Set();
    const rows = [];
    for (const r of rawRows.slice(0, 50)) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      rows.push({
        id: r.id,
        created_at: r.created_at,
        current: r.id === auth.sessionId
      });
    }
    return sendJson(req, res, 200, { sessions: rows, hasMore });
  }

  // DELETE /auth/v1/sessions/<sessionId> (revoke one session owned by current user)
  if (req.method === "DELETE" && p.startsWith("/auth/v1/sessions/")) {
    const auth = verifyAccessToken(extractBearer(req));
    if (!auth) {
      return sendJson(req, res, 401, { error_code: "bad_jwt", message: "Invalid or expired token" });
    }
    const sid = p.slice("/auth/v1/sessions/".length).trim();
    if (!UUID_RE.test(sid)) {
      return sendJson(req, res, 400, { error_code: "invalid_session_id", message: "Invalid session id" });
    }
    const ts = nowIso();
    let changed = 0;
    db.exec("BEGIN IMMEDIATE");
    try {
      const info = stmtRevokeSessionOwned.run(ts, sid, auth.user.id);
      changed = info ? info.changes : 0;
      if (changed > 0) stmtRevokeRefreshBySession.run(ts, sid);
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
    if (changed === 0) {
      return sendJson(req, res, 404, { error_code: "session_not_found", message: "Session not found" });
    }
    return sendNoContent(req, res, 204);
  }

  // POST /auth/v1/recover (self-hosted has no SMTP mailer; inform client cleanly)
  if (req.method === "POST" && p === "/auth/v1/recover") {
    return sendJson(req, res, 501, { error_code: "recovery_manual_only", message: "Self-hosted mode resets passwords via server admin CLI" });
  }

  return sendJson(req, res, 404, { error_code: "not_found", message: "Unknown auth endpoint" });
}

// ---------------------------------------------------------------------------
// PostgREST-compatible wb_plans_v1 handler (/rest/v1/wb_plans_v1)
// ---------------------------------------------------------------------------
function parseEqParam(val) {
  if (typeof val !== "string" || !val.startsWith("eq.")) return null;
  return val.slice(3);
}

function parseGtParam(val) {
  if (typeof val !== "string" || !val.startsWith("gt.")) return null;
  return val.slice(3);
}

async function handlePlansRest(req, res, urlObj) {
  const rlGlobal = checkGlobalRate("rest", 600, 60 * 1000);
  if (!rlGlobal.allowed) {
    return sendJson(req, res, 429, { error_code: "over_request_rate_limit", message: "Too many REST requests" }, { "Retry-After": rlGlobal.retryAfterSec });
  }
  if (!verifyApiKey(req)) {
    return sendJson(req, res, 401, { error: "invalid_api_key", message: "Invalid API key" });
  }
  const auth = verifyAccessToken(extractBearer(req));
  if (!auth) {
    return sendJson(req, res, 401, { error_code: "bad_jwt", message: "Invalid or expired token" });
  }

  const uid = auth.user.id;
  const isRead = req.method === "GET" || req.method === "HEAD";
  const rlUid = isRead
    ? checkDynamicRate("rest_read_uid", uid, 120, 60 * 1000)
    : checkDynamicRate("rest_write_uid", uid, 60, 60 * 1000);
  if (!rlUid.allowed) {
    return sendJson(req, res, 429, { error_code: "over_request_rate_limit", message: "Too many requests for this account" }, { "Retry-After": rlUid.retryAfterSec });
  }
  const qs = urlObj.searchParams;

  // Enforce RLS-equivalent user_id filter if client sent user_id=eq.<x>
  const qUserParam = qs.get("user_id");
  const qUser = qUserParam !== null ? parseEqParam(qUserParam) : uid;

  // GET /rest/v1/wb_plans_v1
  if (req.method === "GET") {
    if (qUser === null || qUser.toLowerCase() !== uid.toLowerCase()) {
      return sendJson(req, res, 200, []);
    }
    const sel = String(qs.get("select") || "user_id,plan_id,revision,updated_at,write_id");
    const wantPayload = sel.split(",").map((s) => s.trim()).includes("payload");
    const limitRaw = parseInt(qs.get("limit") || "100", 10);
    const limit = Number.isInteger(limitRaw) ? Math.max(1, Math.min(100, limitRaw)) : 100;

    const planParam = qs.get("plan_id");
    let rows;
    if (planParam && planParam.startsWith("eq.")) {
      const pid = parseEqParam(planParam);
      if (!pid || !PLAN_ID_RE.test(pid)) return sendJson(req, res, 200, []);
      const sql = wantPayload
        ? "SELECT user_id, plan_id, revision, write_id, updated_at, payload_json FROM wb_plans_v1 WHERE user_id = ? AND plan_id = ? ORDER BY plan_id ASC LIMIT ?"
        : "SELECT user_id, plan_id, revision, write_id, updated_at FROM wb_plans_v1 WHERE user_id = ? AND plan_id = ? ORDER BY plan_id ASC LIMIT ?";
      rows = db.prepare(sql).all(uid, pid, limit);
    } else if (planParam && planParam.startsWith("gt.")) {
      const cursor = parseGtParam(planParam);
      if (!cursor || !PLAN_ID_RE.test(cursor)) return sendJson(req, res, 400, { code: "invalid_cursor", message: "Invalid plan_id cursor" });
      const sql = wantPayload
        ? "SELECT user_id, plan_id, revision, write_id, updated_at, payload_json FROM wb_plans_v1 WHERE user_id = ? AND plan_id > ? ORDER BY plan_id ASC LIMIT ?"
        : "SELECT user_id, plan_id, revision, write_id, updated_at FROM wb_plans_v1 WHERE user_id = ? AND plan_id > ? ORDER BY plan_id ASC LIMIT ?";
      rows = db.prepare(sql).all(uid, cursor, limit);
    } else {
      const sql = wantPayload
        ? "SELECT user_id, plan_id, revision, write_id, updated_at, payload_json FROM wb_plans_v1 WHERE user_id = ? ORDER BY plan_id ASC LIMIT ?"
        : "SELECT user_id, plan_id, revision, write_id, updated_at FROM wb_plans_v1 WHERE user_id = ? ORDER BY plan_id ASC LIMIT ?";
      rows = db.prepare(sql).all(uid, limit);
    }

    const out = rows.map((r) => {
      const item = {
        user_id: r.user_id,
        plan_id: r.plan_id,
        revision: r.revision,
        write_id: r.write_id,
        updated_at: r.updated_at
      };
      if (wantPayload) {
        item.payload = JSON.parse(r.payload_json);
      }
      return item;
    });
    return sendJson(req, res, 200, out);
  }

  // POST /rest/v1/wb_plans_v1 (create revision=1, D01 strict columns, v1 envelope & transactional write_id uniqueness)
  if (req.method === "POST") {
    const body = await readJsonBody(req, MAX_PLAN_BODY_BYTES);
    const colChk = checkExactKeys(body, PLAN_POST_BODY_KEYS, ["user_id", "plan_id", "revision", "write_id", "payload"]);
    if (!colChk.ok) {
      return sendJson(req, res, 400, { code: "22P02", message: colChk.message });
    }
    const bodyUid = typeof body.user_id === "string" ? body.user_id.trim().toLowerCase() : "";
    if (bodyUid !== uid.toLowerCase()) {
      return sendJson(req, res, 403, { code: "42501", message: "new row violates row-level security policy" });
    }
    const planId = typeof body.plan_id === "string" ? body.plan_id.trim() : "";
    const writeId = typeof body.write_id === "string" ? body.write_id.trim().toLowerCase() : "";
    if (!PLAN_ID_RE.test(planId) || !UUID_RE.test(writeId) || body.revision !== 1) {
      return sendJson(req, res, 400, { code: "22P02", message: "Invalid plan_id, write_id or initial revision" });
    }
    const pChk = validateWirePayloadV1Strict(body.payload);
    if (!pChk.ok) {
      return sendJson(req, res, 400, { code: "invalid_payload", message: pChk.message });
    }
    const ts = nowIso();
    let createdRow = null;
    db.exec("BEGIN IMMEDIATE");
    try {
      const cntRow = stmtCountPlans.get(uid);
      if (cntRow && cntRow.cnt >= MAX_PLANS_PER_USER) {
        db.exec("ROLLBACK");
        return sendJson(req, res, 400, { code: "plan_limit_exceeded", message: "Plan count limit exceeded" });
      }
      if (stmtGetPlanForPatch.get(uid, planId)) {
        db.exec("ROLLBACK");
        return sendJson(req, res, 409, { code: "23505", message: "duplicate key value violates unique constraint" });
      }
      if (stmtFindPlanByWriteId.get(uid, writeId)) {
        db.exec("ROLLBACK");
        return sendJson(req, res, 409, { code: "23505", message: "duplicate write_id violates unique constraint" });
      }
      stmtInsertPlan.run(uid, planId, writeId, pChk.json, ts);
      createdRow = stmtGetPlanMeta.get(uid, planId);
      db.exec("COMMIT");
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch {}
      if (String(e && e.message || "").includes("UNIQUE") || String(e && e.message || "").includes("PRIMARY KEY")) {
        return sendJson(req, res, 409, { code: "23505", message: "duplicate key value violates unique constraint" });
      }
      throw e;
    }
    return sendJson(req, res, 201, [createdRow]);
  }

  // PATCH /rest/v1/wb_plans_v1 (optimistic lock update + D01 strict columns, v1 envelope & transactional write_id check)
  if (req.method === "PATCH") {
    if (qUser === null || qUser.toLowerCase() !== uid.toLowerCase()) {
      return sendJson(req, res, 200, []);
    }
    const planId = parseEqParam(qs.get("plan_id"));
    const expRevStr = parseEqParam(qs.get("revision"));
    const expRev = expRevStr && /^[1-9]\d{0,15}$/.test(expRevStr) ? Number(expRevStr) : 0;
    if (!planId || !PLAN_ID_RE.test(planId) || !isPosSafeInt(expRev) || expRev >= Number.MAX_SAFE_INTEGER) {
      return sendJson(req, res, 400, { code: "22P02", message: "Missing or invalid plan_id/revision filter" });
    }
    const body = await readJsonBody(req, MAX_PLAN_BODY_BYTES);
    const colChk = checkExactKeys(body, PLAN_PATCH_BODY_KEYS, ["revision", "write_id", "payload"]);
    if (!colChk.ok) {
      return sendJson(req, res, 400, { code: "22P02", message: colChk.message });
    }
    const writeId = typeof body.write_id === "string" ? body.write_id.trim().toLowerCase() : "";
    if (!UUID_RE.test(writeId) || !isPosSafeInt(body.revision) || body.revision !== expRev + 1) {
      return sendJson(req, res, 400, { code: "22P02", message: "Invalid next revision or write_id" });
    }
    const pChk = validateWirePayloadV1Strict(body.payload);
    if (!pChk.ok) {
      return sendJson(req, res, 400, { code: "invalid_payload", message: pChk.message });
    }
    const ts = nowIso();
    let updatedRow = null;
    db.exec("BEGIN IMMEDIATE");
    try {
      const cur = stmtGetPlanForPatch.get(uid, planId);
      if (!cur || cur.revision !== expRev) {
        db.exec("ROLLBACK");
        return sendJson(req, res, 200, []);
      }
      if (String(cur.write_id || "").toLowerCase() === writeId) {
        db.exec("ROLLBACK");
        return sendJson(req, res, 400, { code: "22P02", message: "write_id must change on update" });
      }
      const dupW = stmtFindPlanByWriteId.get(uid, writeId);
      if (dupW && dupW.plan_id !== planId) {
        db.exec("ROLLBACK");
        return sendJson(req, res, 409, { code: "23505", message: "duplicate write_id violates unique constraint" });
      }
      const info = stmtPatchPlan.run(expRev + 1, writeId, pChk.json, ts, uid, planId, expRev);
      if (!info || info.changes === 0) {
        db.exec("ROLLBACK");
        return sendJson(req, res, 200, []);
      }
      updatedRow = stmtGetPlanMeta.get(uid, planId);
      db.exec("COMMIT");
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch {}
      if (String(e && e.message || "").includes("UNIQUE")) {
        return sendJson(req, res, 409, { code: "23505", message: "duplicate write_id violates unique constraint" });
      }
      throw e;
    }
    return sendJson(req, res, 200, [updatedRow]);
  }

  return sendJson(req, res, 405, { code: "method_not_allowed", message: "Method not allowed" });
}

// ---------------------------------------------------------------------------
// PostgREST-compatible wb_profiles_v1 handler (/rest/v1/wb_profiles_v1)
// ---------------------------------------------------------------------------
async function handleProfilesRest(req, res, urlObj) {
  const rlGlobal = checkGlobalRate("rest", 600, 60 * 1000);
  if (!rlGlobal.allowed) {
    return sendJson(req, res, 429, { error_code: "over_request_rate_limit", message: "Too many REST requests" }, { "Retry-After": rlGlobal.retryAfterSec });
  }
  if (!verifyApiKey(req)) {
    return sendJson(req, res, 401, { error: "invalid_api_key", message: "Invalid API key" });
  }
  const auth = verifyAccessToken(extractBearer(req));
  if (!auth) {
    return sendJson(req, res, 401, { error_code: "bad_jwt", message: "Invalid or expired token" });
  }
  const uid = auth.user.id;
  const isRead = req.method === "GET" || req.method === "HEAD";
  const rlUid = isRead
    ? checkDynamicRate("rest_read_uid", uid, 120, 60 * 1000)
    : checkDynamicRate("rest_write_uid", uid, 60, 60 * 1000);
  if (!rlUid.allowed) {
    return sendJson(req, res, 429, { error_code: "over_request_rate_limit", message: "Too many requests for this account" }, { "Retry-After": rlUid.retryAfterSec });
  }
  const qs = urlObj.searchParams;
  const qOwnerParam = qs.get("owner_id");
  const qOwner = qOwnerParam !== null ? parseEqParam(qOwnerParam) : uid;

  if (req.method === "GET") {
    if (qOwner === null || qOwner.toLowerCase() !== uid.toLowerCase()) {
      return sendJson(req, res, 200, []);
    }
    const row = stmtGetProfile.get(uid);
    if (!row) return sendJson(req, res, 200, []);
    return sendJson(req, res, 200, [{
      owner_id: row.owner_id,
      profile: JSON.parse(row.profile_json),
      rev: row.rev
    }]);
  }

  if (req.method === "POST") {
    const body = await readJsonBody(req, MAX_PROFILE_BODY_BYTES);
    const colChk = checkExactKeys(body, PROFILE_POST_BODY_KEYS, ["owner_id", "profile"]);
    if (!colChk.ok) {
      return sendJson(req, res, 400, { code: "22P02", message: colChk.message });
    }
    const bodyOwner = typeof body.owner_id === "string" ? body.owner_id.trim().toLowerCase() : "";
    if (bodyOwner !== uid.toLowerCase()) {
      return sendJson(req, res, 403, { code: "42501", message: "new row violates row-level security policy" });
    }
    if (body.rev !== undefined && body.rev !== 1) {
      return sendJson(req, res, 400, { code: "22P02", message: "initial rev must be 1" });
    }
    const pChk = validateProfilePayloadStrict(body.profile);
    if (!pChk.ok) {
      return sendJson(req, res, 400, { code: "invalid_profile", message: pChk.message });
    }
    const ts = nowIso();
    try {
      stmtInsertProfile.run(uid, pChk.json, ts);
    } catch (e) {
      if (String(e && e.message || "").includes("UNIQUE") || String(e && e.message || "").includes("PRIMARY KEY")) {
        return sendJson(req, res, 409, { code: "23505", message: "duplicate key value violates unique constraint" });
      }
      throw e;
    }
    return sendJson(req, res, 201, [{ owner_id: uid, profile: pChk.profile, rev: 1 }]);
  }

  if (req.method === "PATCH") {
    if (qOwner === null || qOwner.toLowerCase() !== uid.toLowerCase()) {
      return sendJson(req, res, 200, []);
    }
    const expRevStr = parseEqParam(qs.get("rev"));
    const expRev = expRevStr && /^[1-9]\d{0,15}$/.test(expRevStr) ? Number(expRevStr) : 0;
    if (!isPosSafeInt(expRev) || expRev >= Number.MAX_SAFE_INTEGER) {
      return sendJson(req, res, 400, { code: "22P02", message: "Missing or invalid rev filter" });
    }
    const body = await readJsonBody(req, MAX_PROFILE_BODY_BYTES);
    const colChk = checkExactKeys(body, PROFILE_PATCH_BODY_KEYS, ["profile"]);
    if (!colChk.ok) {
      return sendJson(req, res, 400, { code: "22P02", message: colChk.message });
    }
    if (body.rev !== undefined && (!isPosSafeInt(body.rev) || body.rev !== expRev + 1)) {
      return sendJson(req, res, 400, { code: "22P02", message: "rev must increment by 1" });
    }
    const pChk = validateProfilePayloadStrict(body.profile);
    if (!pChk.ok) {
      return sendJson(req, res, 400, { code: "invalid_profile", message: pChk.message });
    }
    const ts = nowIso();
    const info = stmtPatchProfile.run(pChk.json, ts, uid, expRev);
    if (!info || info.changes === 0) {
      return sendJson(req, res, 200, []);
    }
    const row = stmtGetProfile.get(uid);
    return sendJson(req, res, 200, [{
      owner_id: row.owner_id,
      profile: JSON.parse(row.profile_json),
      rev: row.rev
    }]);
  }

  return sendJson(req, res, 405, { code: "method_not_allowed", message: "Method not allowed" });
}

// ---------------------------------------------------------------------------
// Static workbench web shell hosting (strict allowlist)
// ---------------------------------------------------------------------------
const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/manifest+json; charset=utf-8",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml"
};

function openContainedRegularFile(relUrlPath) {
  if (!STATIC_REAL_ROOT) return null;
  const segments = relUrlPath.slice(1).split("/");
  let cur = STATIC_REAL_ROOT;
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return null;
    cur = path.join(cur, seg);
    let ls;
    try { ls = fs.lstatSync(cur); } catch { return null; }
    if (ls.isSymbolicLink()) return null;
  }
  let realTarget;
  try { realTarget = fs.realpathSync(cur); } catch { return null; }
  if (!realTarget.startsWith(STATIC_REAL_ROOT + path.sep)) return null;
  let fd = -1;
  try {
    fd = fs.openSync(realTarget, fs.constants.O_RDONLY);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      fs.closeSync(fd);
      return null;
    }
    return { fd, stat: st, realPath: realTarget };
  } catch {
    if (fd >= 0) { try { fs.closeSync(fd); } catch {} }
    return null;
  }
}

function acceptsGzipEncoding(headerVal) {
  if (!headerVal || typeof headerVal !== "string") return false;
  const parts = headerVal.split(",");
  let gzipQ = -1;
  let starQ = -1;
  for (const rawPart of parts) {
    const segs = rawPart.trim().toLowerCase().split(";").map((s) => s.trim());
    const enc = segs[0];
    if (!enc) continue;
    let q = 1;
    for (let i = 1; i < segs.length; i++) {
      if (segs[i].startsWith("q=")) {
        const parsedQ = parseFloat(segs[i].slice(2));
        q = Number.isFinite(parsedQ) ? parsedQ : 0;
      }
    }
    if (enc === "gzip") gzipQ = q;
    else if (enc === "*") starQ = q;
  }
  if (gzipQ >= 0) return gzipQ > 0;
  return starQ > 0;
}

function ifNoneMatchMatchesWeak(headerVal, weakEtag) {
  if (!headerVal || typeof headerVal !== "string") return false;
  const targetOpaque = weakEtag.replace(/^W\//, "");
  for (const token of headerVal.split(",")) {
    const t = token.trim();
    if (!t) continue;
    if (t === "*") return true;
    const norm = t.replace(/^W\//, "");
    if (norm === targetOpaque) return true;
  }
  return false;
}

function mergeVaryHeader(res, token) {
  const prev = res.getHeader("Vary");
  if (!prev) {
    res.setHeader("Vary", token);
    return;
  }
  const existing = String(prev).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!existing.includes(token.toLowerCase())) {
    res.setHeader("Vary", `${String(prev)}, ${token}`);
  }
}

function handleStatic(req, res, pathname) {
  if (!STATIC_REAL_ROOT) {
    return sendJson(req, res, 404, { error: "not_found" });
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    return sendJson(req, res, 405, { error: "method_not_allowed" });
  }
  let rel = pathname === "/" ? "/index.html" : pathname;
  try { rel = decodeURIComponent(rel); } catch { return sendJson(req, res, 400, { error: "bad_path" }); }
  if (rel.includes("\0") || rel.includes("\\") || rel.includes("..")) {
    return sendJson(req, res, 403, { error: "forbidden" });
  }
  // S06(P0): Strict manifest-aligned allowlist (no wildcard /src/*)
  if (!STATIC_ALLOWLIST.has(rel)) {
    return sendJson(req, res, 404, { error: "not_found" });
  }
  const opened = openContainedRegularFile(rel);
  if (!opened) {
    return sendJson(req, res, 404, { error: "not_found" });
  }

  const ext = path.extname(opened.realPath).toLowerCase();
  const mime = MIME_TYPES[ext];
  if (!mime) {
    try { fs.closeSync(opened.fd); } catch {}
    return sendJson(req, res, 403, { error: "forbidden_type" });
  }

  // S06(P1): Read verified single-fd bytes to derive consistent weak ETag, 304 validation, and exact HEAD/GET representation
  let rawBytes;
  try {
    rawBytes = fs.readFileSync(opened.fd);
  } catch {
    return sendJson(req, res, 500, { error: "static_read_error" });
  } finally {
    try { fs.closeSync(opened.fd); } catch {}
  }

  const etag = `W/"${crypto.createHash("sha256").update(rawBytes).digest("hex").slice(0, 24)}"`;
  const compressible = ext === ".html" || ext === ".js" || ext === ".css" || ext === ".json" || ext === ".svg";
  const wantGzip = compressible && acceptsGzipEncoding(String(req.headers["accept-encoding"] || ""));

  applyCommonHeaders(req, res, false);
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("ETag", etag);
  if (compressible) {
    mergeVaryHeader(res, "Accept-Encoding");
  }

  if (ifNoneMatchMatchesWeak(req.headers["if-none-match"], etag)) {
    res.writeHead(304);
    return res.end();
  }

  const bodyBytes = wantGzip ? zlib.gzipSync(rawBytes, { level: 6 }) : rawBytes;
  if (wantGzip) {
    res.setHeader("Content-Encoding", "gzip");
  }
  res.writeHead(200, { "Content-Type": mime, "Content-Length": bodyBytes.length });
  if (req.method === "HEAD") {
    return res.end();
  }
  const srcStream = stream.Readable.from([bodyBytes]);
  stream.pipeline(srcStream, res, (err) => {
    if (err && err.code !== "ERR_STREAM_PREMATURE_CLOSE" && !res.destroyed) {
      try { res.destroy(); } catch {}
    }
  });
}

// ---------------------------------------------------------------------------
// Main HTTP server
// ---------------------------------------------------------------------------
const startedAtMs = Date.now();
const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") {
      return sendNoContent(req, res, 204);
    }
    const urlObj = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const p = urlObj.pathname;

    if (req.method === "GET" && p === "/api/health") {
      return sendJson(req, res, 200, {
        ok: true,
        app: "winter-2027-workbench-sync",
        version: "1.0.0",
        uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
        time: nowIso()
      });
    }

    if (req.method === "GET" && p === "/api/public-config") {
      const pubUrl = getEffectivePublicUrl();
      if (!pubUrl) {
        return sendJson(req, res, 503, { ok: false, error: "PUBLIC_URL_UNSET" });
      }
      return sendJson(req, res, 200, {
        configVersion: 1,
        projectUrl: pubUrl,
        publishableKey: PUBLISHABLE_KEY,
        provider: "selfhosted",
        inviteRequired: Boolean(INVITE_CODE)
      });
    }

    if (p.startsWith("/auth/v1/")) {
      return await handleAuth(req, res, urlObj);
    }

    if (p === "/rest/v1/wb_plans_v1") {
      return await handlePlansRest(req, res, urlObj);
    }

    if (p === "/rest/v1/wb_profiles_v1") {
      return await handleProfilesRest(req, res, urlObj);
    }

    return handleStatic(req, res, p);
  } catch (err) {
    if (err && typeof err.status === "number") {
      if (err.status === 499) {
        try { if (!res.writableEnded) res.destroy(); } catch {}
        return;
      }
      const extraHdr = err.retryAfterSec ? { "Retry-After": err.retryAfterSec } : undefined;
      return sendJson(req, res, err.status, { error_code: err.code || "request_error", message: err.message || "Bad request" }, extraHdr);
    }
    // S06(P0): Redact internal errors — never print DB path, stack, or request details
    console.error("[ERR]", nowIso(), (err && err.code) ? String(err.code) : "internal_error");
    if (!res.headersSent) {
      sendJson(req, res, 500, { error_code: "internal_error", message: "Internal server error" });
    }
  }
});

// Periodic cleanup of expired refresh tokens (every 6 hours) + expired rate buckets (every 5 minutes)
const pruneTimer = setInterval(() => {
  try { stmtPruneOldTokens.run(nowSec() - 86400); } catch {}
}, 6 * 3600 * 1000);
pruneTimer.unref();

const rlSweepTimer = setInterval(() => {
  try { sweepExpiredDynamicBuckets(Date.now()); } catch {}
}, 5 * 60 * 1000);
rlSweepTimer.unref();

function shutdown(sig) {
  console.log(`[STOP] received ${sig}, shutting down cleanly...`);
  server.close(() => {
    try { db.close(); } catch {}
    process.exit(0);
  });
  setTimeout(() => {
    try { db.close(); } catch {}
    process.exit(0);
  }, 5000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

server.listen(PORT, HOST, () => {
  console.log(`[OK] workbench-sync listening on http://${HOST}:${PORT} (static=${STATIC_REAL_ROOT ? "enabled" : "off"}, publicConfig=${PUBLIC_URL ? "configured" : "unset"}, invite=${INVITE_CODE ? "required" : "open"})`);
});
