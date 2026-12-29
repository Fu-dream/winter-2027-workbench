#!/usr/bin/env node
/* Admin password-reset CLI for workbench-sync (S07 hardened: local host only)
 * Usage (interactive hidden TTY prompt — NEVER pass passwords on command line):
 *   node ops/reset-password.mjs <email>
 * Controlled non-interactive stdin (two matching lines: password\nconfirmPassword\n):
 *   node ops/reset-password.mjs --stdin <email>
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseArgs(argv) {
  let stdinMode = false;
  const positional = [];
  for (const a of argv) {
    if (a === "--stdin") {
      stdinMode = true;
      continue;
    }
    if (a.startsWith("-")) {
      return { ok: false, code: "UNSUPPORTED_FLAG" };
    }
    positional.push(a);
  }
  // Reject CLI argv password (positional.length !== 1) and removed --list-users / --delete-user flags
  if (positional.length !== 1) {
    return { ok: false, code: "INVALID_ARGUMENTS" };
  }
  const emailNorm = String(positional[0] || "").trim().toLowerCase();
  if (!emailNorm || emailNorm.length > 254 || !EMAIL_RE.test(emailNorm)) {
    return { ok: false, code: "INVALID_EMAIL" };
  }
  return { ok: true, stdinMode, emailNorm };
}

function readHiddenLineTty(promptText) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      return reject({ code: "TTY_REQUIRED" });
    }
    process.stderr.write(promptText);
    const wasRaw = !!process.stdin.isRaw;
    let buf = "";
    let finished = false;

    const cleanup = () => {
      process.stdin.removeListener("data", onData);
      process.stdin.removeListener("end", onEnd);
      process.stdin.removeListener("error", onErr);
      try { process.stdin.setRawMode(wasRaw); } catch {}
      try { process.stdin.pause(); } catch {}
      process.stderr.write("\n");
    };
    const onEnd = () => {
      if (finished) return;
      finished = true;
      cleanup();
      reject({ code: "INPUT_EOF" });
    };
    const onErr = () => {
      if (finished) return;
      finished = true;
      cleanup();
      reject({ code: "INPUT_ERROR" });
    };
    const onData = (chunk) => {
      if (finished) return;
      const str = chunk.toString("utf8");
      for (const ch of str) {
        const code = ch.charCodeAt(0);
        if (code === 3 || code === 4) { // Ctrl+C or Ctrl+D
          finished = true;
          cleanup();
          reject({ code: "CANCELLED" });
          return;
        }
        if (ch === "\r" || ch === "\n") {
          finished = true;
          cleanup();
          resolve(buf);
          return;
        }
        if (code === 127 || code === 8) {
          buf = buf.slice(0, -1);
          continue;
        }
        if (code >= 0x20) {
          buf += ch;
        }
      }
    };

    try {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.on("data", onData);
      process.stdin.on("end", onEnd);
      process.stdin.on("error", onErr);
    } catch {
      cleanup();
      reject({ code: "TTY_SETUP_FAILED" });
    }
  });
}

function readTwoLinesFromStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    process.stdin.on("data", (c) => {
      total += c.length;
      if (total > 1024) {
        reject({ code: "STDIN_TOO_LARGE" });
        return;
      }
      chunks.push(c);
    });
    process.stdin.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").replace(/\r\n/g, "\n");
      const lines = text.split("\n");
      if (lines.length < 2) return reject({ code: "STDIN_NEEDS_CONFIRM_LINE" });
      resolve([lines[0], lines[1]]);
    });
    process.stdin.on("error", () => reject({ code: "INPUT_ERROR" }));
    process.stdin.resume();
  });
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.ok) {
    process.stderr.write(`ERR code=${parsed.code} usage="node ops/reset-password.mjs [--stdin] <email>"\n`);
    process.exit(2);
  }

  const base = process.env.WB_SYNC_HOME || path.join(process.env.HOME || ".", "workbench-sync");
  const dbPath = path.join(base, "data", "workbench-sync.sqlite3");
  if (!fs.existsSync(dbPath)) {
    process.stderr.write("ERR code=DB_NOT_FOUND\n");
    process.exit(1);
  }

  let pw1 = "";
  let pw2 = "";
  try {
    if (parsed.stdinMode) {
      [pw1, pw2] = await readTwoLinesFromStdin();
    } else {
      pw1 = await readHiddenLineTty("New password (8..128 chars): ");
      pw2 = await readHiddenLineTty("Confirm new password: ");
    }
  } catch (e) {
    process.stderr.write(`ERR code=${(e && e.code) || "INPUT_ABORTED"}\n`);
    process.exit(2);
  }

  if (pw1 !== pw2) {
    process.stderr.write("ERR code=PASSWORD_MISMATCH\n");
    process.exit(2);
  }
  if (pw1.length < 8 || pw1.length > 128) {
    process.stderr.write("ERR code=PASSWORD_LENGTH_INVALID\n");
    process.exit(2);
  }

  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    const user = db.prepare("SELECT id FROM users WHERE email_norm = ?").get(parsed.emailNorm);
    if (!user) {
      process.stderr.write("ERR code=USER_NOT_FOUND\n");
      process.exit(1);
    }
    const salt = crypto.randomBytes(16);
    const derived = crypto.scryptSync(pw1, salt, 64, { N: 16384, r: 8, p: 1 });
    const pwHash = `scrypt$16384$8$1$${salt.toString("hex")}$${derived.toString("hex")}`;
    const ts = new Date().toISOString();

    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?").run(pwHash, ts, user.id);
      db.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(ts, user.id);
      db.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(ts, user.id);
      db.exec("COMMIT");
    } catch {
      try { db.exec("ROLLBACK"); } catch {}
      process.stderr.write("ERR code=DB_WRITE_FAILED\n");
      process.exit(1);
    }
    // Redacted output: status code ONLY (no email, password, or SQL details)
    process.stdout.write("OK code=PASSWORD_RESET_REVOKED\n");
  } finally {
    try { db.close(); } catch {}
  }
}

main();
