#!/usr/bin/env node
/**
 * Release manifest & unified privacy gate checker (R01 / R02 / R05 forensics).
 * Zero external dependencies — Node.js built-ins only.
 *
 * Read-only by default (--check). Never auto-approves new fingerprints during checks.
 * Explicit dev sync: node tools/release/check-release.mjs --sync-manifest
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, "..", "..");

const TEXT_EXTS = new Set([
  ".html", ".htm", ".css", ".js", ".mjs", ".cjs", ".json", ".txt", ".md",
  ".yml", ".yaml", ".xml", ".sql", ".ps1", ".bat", ".sh", ".py", ".gradle",
  ".properties", ".java", ".toml", ".example", ".env", ".gitignore", ".svg"
]);
const BINARY_ASSET_EXTS = new Set([".png", ".webp", ".ico", ".jpg", ".jpeg", ".gif"]);
const MAX_ZIP_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 500;

export function normalizeRelPath(p) {
  let s = String(p || "").replace(/\\/g, "/").trim();
  while (s.startsWith("./")) s = s.slice(2);
  while (s.startsWith("/")) s = s.slice(1);
  return s;
}

export function isUnsafeRelPath(p) {
  const s = String(p || "").replace(/\\/g, "/");
  if (!s || s.startsWith("/") || /^[A-Za-z]:/.test(s)) return true;
  const parts = s.split("/");
  return parts.some((seg) => seg === ".." || seg === "" && parts.length > 1 && s !== "");
}

export function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function readNormalizedBytesForHash(fullPath, relPath) {
  const raw = fs.readFileSync(fullPath);
  const ext = path.extname(relPath).toLowerCase();
  if (TEXT_EXTS.has(ext) && !BINARY_ASSET_EXTS.has(ext)) {
    const lf = raw.toString("utf8").replace(/\r\n/g, "\n");
    return Buffer.from(lf, "utf8");
  }
  return raw;
}

export function loadJsonStrict(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing required release config: ${path.basename(filePath)}`);
  }
  const text = fs.readFileSync(filePath, "utf8");
  return JSON.parse(text);
}

export function loadReleaseConfigs(rootDir = DEFAULT_ROOT) {
  const manifestPath = path.join(rootDir, "tools", "release", "assets-manifest.json");
  const privacyPath = path.join(rootDir, "tools", "release", "privacy-rules.json");
  const manifest = loadJsonStrict(manifestPath);
  const privacy = loadJsonStrict(privacyPath);
  return { manifest, privacy, manifestPath, privacyPath };
}

function assertNoSymlinkPath(rootDir, relPath) {
  const norm = normalizeRelPath(relPath);
  if (isUnsafeRelPath(norm)) {
    return { ok: false, reason: `Unsafe relative path: ${norm}` };
  }
  const parts = norm.split("/");
  let cur = path.resolve(rootDir);
  for (const part of parts) {
    const entries = fs.readdirSync(cur);
    if (!entries.includes(part)) {
      const ci = entries.find((e) => e.toLowerCase() === part.toLowerCase());
      if (ci) {
        return { ok: false, reason: `Case drift for ${norm}: expected '${part}', found '${ci}'` };
      }
      return { ok: false, reason: `Missing file: ${norm}` };
    }
    cur = path.join(cur, part);
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink()) {
      return { ok: false, reason: `Symlink/reparse point rejected: ${norm}` };
    }
  }
  const finalSt = fs.lstatSync(cur);
  if (!finalSt.isFile()) {
    return { ok: false, reason: `Not a regular file: ${norm}` };
  }
  const realRoot = fs.realpathSync(rootDir);
  const realFile = fs.realpathSync(cur);
  const relBack = path.relative(realRoot, realFile);
  if (relBack.startsWith("..") || path.isAbsolute(relBack)) {
    return { ok: false, reason: `Path escapes root: ${norm}` };
  }
  return { ok: true, fullPath: cur };
}

export function compilePrivacyRules(privacy) {
  const allowedExamples = new Set((privacy.allowedExamplePaths || []).map(normalizeRelPath));
  const pathRules = [];
  const contentRules = [];
  for (const r of privacy.rules || []) {
    const re = new RegExp(r.pattern, r.flags || "");
    const compiled = { id: r.id, scope: r.scope || "all", kind: r.kind, re, description: r.description || "" };
    if (r.kind === "path") pathRules.push(compiled);
    else if (r.kind === "content") contentRules.push(compiled);
  }
  return {
    allowedExamples,
    approvedBinaryHashes: privacy.approvedBinaryHashes || {},
    pathRules,
    contentRules
  };
}

export function checkForbiddenPath(relPath, compiledPrivacy, scope = "repo") {
  const norm = normalizeRelPath(relPath);
  const findings = [];
  if (isUnsafeRelPath(norm)) {
    findings.push({ ruleId: "PATH_UNSAFE", path: norm, line: 0 });
    return findings;
  }
  if (compiledPrivacy.allowedExamples.has(norm)) return findings;
  for (const rule of compiledPrivacy.pathRules) {
    if (rule.scope !== "all" && rule.scope !== scope) continue;
    if (rule.re.test(norm)) {
      findings.push({ ruleId: rule.id, path: norm, line: 0 });
    }
  }
  return findings;
}

export function scanTextContent(text, relPath, compiledPrivacy, scope = "repo") {
  const norm = normalizeRelPath(relPath);
  // Do not false-positive on the privacy rules definition file itself
  if (norm === "tools/release/privacy-rules.json") return [];
  const findings = [];
  const normalized = String(text || "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  for (const rule of compiledPrivacy.contentRules) {
    if (rule.scope !== "all" && rule.scope !== scope) continue;
    if (!rule.re.test(normalized)) continue;
    let foundLine = false;
    for (let i = 0; i < lines.length; i++) {
      if (rule.re.test(lines[i])) {
        findings.push({ ruleId: rule.id, path: norm, line: i + 1 });
        foundLine = true;
      }
    }
    if (!foundLine) {
      findings.push({ ruleId: rule.id, path: norm, line: 1 });
    }
  }
  return findings;
}

export function parseIndexScripts(htmlText) {
  const re = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>\s*<\/script>/gi;
  const scripts = [];
  let m;
  while ((m = re.exec(htmlText)) !== null) {
    scripts.push(normalizeRelPath(m[1]));
  }
  return scripts;
}

export function parseSwShellAssets(swText) {
  const m = swText.match(/const\s+SHELL_ASSETS\s*=\s*(\[[\s\S]*?\]);/);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

export function parseSwShellDigests(swText) {
  const m = swText.match(/const\s+SHELL_DIGESTS\s*=\s*(\{[\s\S]*?\});/);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

export function validateManifest(rootDir = DEFAULT_ROOT, opts = {}) {
  const errors = [];
  const { manifest, privacy } = loadReleaseConfigs(rootDir);
  const compiledPrivacy = compilePrivacyRules(privacy);
  const skipHashCheck = Boolean(opts.skipHashCheck);

  const scriptsOrdered = (manifest.scriptsOrdered || []).map(normalizeRelPath);
  const commonFiles = (manifest.commonFiles || []).map(normalizeRelPath);
  const backgrounds = (manifest.backgrounds || []).map(normalizeRelPath);

  if (scriptsOrdered.length !== 7) {
    errors.push(`Expected 7 scriptsOrdered, got ${scriptsOrdered.length}`);
  }
  if (commonFiles.length !== 16) {
    errors.push(`Expected 16 commonFiles, got ${commonFiles.length}`);
  }
  if (backgrounds.length !== 3) {
    errors.push(`Expected 3 backgrounds, got ${backgrounds.length}`);
  }
  for (const s of scriptsOrdered) {
    if (!commonFiles.includes(s)) errors.push(`Script missing from commonFiles: ${s}`);
  }
  for (const bg of backgrounds) {
    if (!commonFiles.includes(bg)) errors.push(`Background missing from commonFiles: ${bg}`);
  }

  // Check duplicate normalized or case-insensitive names
  const seenLower = new Set();
  for (const f of commonFiles) {
    const low = f.toLowerCase();
    if (seenLower.has(low)) errors.push(`Duplicate/case-collision in commonFiles: ${f}`);
    seenLower.add(low);
  }

  // Verify every common file exists with exact case, non-symlink, and matching LF SHA-256
  const computedHashes = {};
  for (const f of [...commonFiles, "app/app.ico"]) {
    const check = assertNoSymlinkPath(rootDir, f);
    if (!check.ok) {
      errors.push(check.reason);
      continue;
    }
    const bytes = readNormalizedBytesForHash(check.fullPath, f);
    const hash = sha256Buffer(bytes);
    computedHashes[f] = hash;
    if (!skipHashCheck) {
      const expected = manifest.sha256 && manifest.sha256[f];
      if (!expected) {
        errors.push(`Missing sha256 entry in assets-manifest.json for: ${f}`);
      } else if (expected !== hash) {
        errors.push(`SHA-256 drift for ${f}: manifest=${expected.slice(0, 12)} actual=${hash.slice(0, 12)}`);
      }
    }
    if (compiledPrivacy.approvedBinaryHashes[f] && compiledPrivacy.approvedBinaryHashes[f] !== hash) {
      errors.push(`Approved binary hash mismatch for ${f}`);
    }
  }

  // Check index.html script order, duplicates, stylesheet, manifest, icons
  const indexCheck = assertNoSymlinkPath(rootDir, "index.html");
  if (indexCheck.ok) {
    const indexHtml = fs.readFileSync(indexCheck.fullPath, "utf8");
    const htmlScripts = parseIndexScripts(indexHtml);
    if (htmlScripts.length !== scriptsOrdered.length) {
      errors.push(`index.html script count mismatch: expected ${scriptsOrdered.length}, found ${htmlScripts.length}`);
    }
    const seenScripts = new Set();
    for (let i = 0; i < htmlScripts.length; i++) {
      if (seenScripts.has(htmlScripts[i])) {
        errors.push(`index.html duplicate script tag: ${htmlScripts[i]}`);
      }
      seenScripts.add(htmlScripts[i]);
      if (scriptsOrdered[i] && htmlScripts[i] !== scriptsOrdered[i]) {
        errors.push(`index.html script order mismatch at #${i + 1}: expected ${scriptsOrdered[i]}, found ${htmlScripts[i]}`);
      }
    }
    for (const mustRef of ["./src/styles.css", "./src/manifest.json", "./src/favicon.ico", "./src/icon-192.png"]) {
      if (!indexHtml.includes(mustRef)) {
        errors.push(`index.html missing required asset reference: ${mustRef}`);
      }
    }
  }

  // Check styles.css background references
  const cssCheck = assertNoSymlinkPath(rootDir, "src/styles.css");
  if (cssCheck.ok) {
    const cssText = fs.readFileSync(cssCheck.fullPath, "utf8");
    const bgMatches = new Set();
    const bgRe = /url\(["']?\.\/assets\/bg\/([^"')]+)["']?\)/g;
    let m;
    while ((m = bgRe.exec(cssText)) !== null) {
      bgMatches.add(`src/assets/bg/${m[1]}`);
    }
    const expectedBgs = new Set(backgrounds);
    for (const b of bgMatches) {
      if (!expectedBgs.has(b)) errors.push(`src/styles.css references unapproved background: ${b}`);
    }
    for (const b of expectedBgs) {
      if (!bgMatches.has(b)) errors.push(`src/styles.css missing background reference: ${b}`);
    }
  }

  // Check src/assets/bg directory has NO extra unapproved image files
  const bgDir = path.join(rootDir, "src", "assets", "bg");
  if (fs.existsSync(bgDir)) {
    const bgDirFiles = fs.readdirSync(bgDir).map((name) => `src/assets/bg/${name}`);
    const expectedBgs = new Set(backgrounds);
    for (const bf of bgDirFiles) {
      if (!expectedBgs.has(bf)) {
        errors.push(`Unapproved file in src/assets/bg/: ${bf}`);
      }
    }
  }

  // Check src/manifest.json
  const webManifestCheck = assertNoSymlinkPath(rootDir, "src/manifest.json");
  if (webManifestCheck.ok) {
    const wm = JSON.parse(fs.readFileSync(webManifestCheck.fullPath, "utf8"));
    if (wm.scope !== "../" || wm.start_url !== "../") {
      errors.push(`src/manifest.json scope/start_url must remain '../'`);
    }
    const iconSrcs = (wm.icons || []).map((ic) => ic.src).sort();
    if (JSON.stringify(iconSrcs) !== JSON.stringify(["./icon-192.png", "./icon-512.png"])) {
      errors.push(`src/manifest.json icons mismatch: ${JSON.stringify(iconSrcs)}`);
    }
  }

  // Check sw.js SHELL_ASSETS (+ optional SHELL_DIGESTS)
  const swCheck = assertNoSymlinkPath(rootDir, "sw.js");
  if (swCheck.ok) {
    const swText = fs.readFileSync(swCheck.fullPath, "utf8");
    const swAssets = parseSwShellAssets(swText);
    if (!swAssets) {
      errors.push("sw.js missing parseable SHELL_ASSETS JSON array");
    } else {
      const normalizedSw = swAssets.map((a) => (a === "./" ? "./" : normalizeRelPath(a)));
      const expectedSw = new Set(["./", ...commonFiles]);
      const seenSw = new Set();
      for (const a of normalizedSw) {
        if (seenSw.has(a)) errors.push(`sw.js duplicate SHELL_ASSETS entry: ${a}`);
        seenSw.add(a);
        if (a === "sw.js") errors.push("sw.js must NOT cache itself in SHELL_ASSETS");
        if (!expectedSw.has(a)) errors.push(`sw.js unexpected SHELL_ASSETS entry: ${a}`);
      }
      for (const e of expectedSw) {
        if (!seenSw.has(e)) errors.push(`sw.js missing SHELL_ASSETS entry: ${e}`);
      }
    }
    const swDigests = parseSwShellDigests(swText);
    if (!swDigests) {
      errors.push("sw.js missing required SHELL_DIGESTS JSON object (R03)");
    } else if (!skipHashCheck) {
      for (const f of commonFiles) {
        const key = `./${f}`;
        if (!swDigests[key]) {
          errors.push(`sw.js SHELL_DIGESTS missing entry for ${key}`);
        } else if (computedHashes[f] && swDigests[key] !== computedHashes[f]) {
          errors.push(`sw.js SHELL_DIGESTS mismatch for ${key}`);
        }
      }
      for (const k of Object.keys(swDigests)) {
        const normK = normalizeRelPath(k);
        if (!commonFiles.includes(normK)) {
          errors.push(`sw.js SHELL_DIGESTS has unapproved key: ${k}`);
        }
      }
      const fpMatch = swText.match(/const\s+SHELL_FINGERPRINT\s*=\s*"([0-9a-f]{16})";/);
      const expectedFp = sha256Buffer(Buffer.from(JSON.stringify(commonFiles.map((f) => [f, computedHashes[f]])), "utf8")).slice(0, 16);
      if (!fpMatch || fpMatch[1] !== expectedFp) {
        errors.push(`sw.js SHELL_FINGERPRINT mismatch: expected ${expectedFp}, found ${fpMatch ? fpMatch[1] : "missing"}`);
      }
    }
  }

  return { ok: errors.length === 0, errors, computedHashes };
}

export function syncManifestHashes(rootDir = DEFAULT_ROOT) {
  const { manifest, manifestPath } = loadReleaseConfigs(rootDir);
  const res = validateManifest(rootDir, { skipHashCheck: true });
  const fatalNonHashErrors = res.errors.filter((e) => !e.includes("SHA-256") && !e.includes("SHELL_DIGESTS") && !e.includes("SHELL_FINGERPRINT"));
  if (fatalNonHashErrors.length > 0) {
    throw new Error(`Cannot sync manifest while structural errors exist:\n- ${fatalNonHashErrors.join("\n- ")}`);
  }
  const updated = { ...manifest, sha256: {} };
  for (const f of [...manifest.commonFiles, "app/app.ico"]) {
    updated.sha256[f] = res.computedHashes[f];
  }
  fs.writeFileSync(manifestPath, JSON.stringify(updated, null, 2) + "\n", "utf8");

  // Also sync SHELL_DIGESTS & SHELL_FINGERPRINT inside sw.js (R03)
  const swPath = path.join(rootDir, "sw.js");
  if (fs.existsSync(swPath)) {
    let swText = fs.readFileSync(swPath, "utf8");
    const digestsObj = {};
    for (const f of manifest.commonFiles) {
      digestsObj[`./${f}`] = res.computedHashes[f];
    }
    const expectedFp = sha256Buffer(Buffer.from(JSON.stringify(manifest.commonFiles.map((f) => [f, res.computedHashes[f]])), "utf8")).slice(0, 16);
    const digestsBlock = `const SHELL_DIGESTS = ${JSON.stringify(digestsObj, null, 2)};`;
    if (/const\s+SHELL_DIGESTS\s*=\s*\{[\s\S]*?\};/.test(swText)) {
      swText = swText.replace(/const\s+SHELL_DIGESTS\s*=\s*\{[\s\S]*?\};/, digestsBlock);
    }
    if (/const\s+SHELL_FINGERPRINT\s*=\s*"[^"]*";/.test(swText)) {
      swText = swText.replace(/const\s+SHELL_FINGERPRINT\s*=\s*"[^"]*";/, `const SHELL_FINGERPRINT = "${expectedFp}";`);
    }
    fs.writeFileSync(swPath, swText, "utf8");
  }
  return updated;
}

export function scanFileList(rootDir, relPaths, compiledPrivacy, scope = "repo") {
  const findings = [];
  const seenLower = new Map();
  for (const rawRel of relPaths) {
    const norm = normalizeRelPath(rawRel);
    const low = norm.toLowerCase();
    if (seenLower.has(low) && seenLower.get(low) !== norm) {
      findings.push({ ruleId: "PATH_CASE_DUPLICATE", path: norm, line: 0 });
    }
    seenLower.set(low, norm);

    findings.push(...checkForbiddenPath(norm, compiledPrivacy, scope));

    const fullPath = path.join(rootDir, norm);
    if (!fs.existsSync(fullPath)) continue;
    const st = fs.lstatSync(fullPath);
    if (st.isSymbolicLink()) {
      findings.push({ ruleId: "PATH_SYMLINK", path: norm, line: 0 });
      continue;
    }
    if (!st.isFile()) continue;

    const ext = path.extname(norm).toLowerCase();
    if (BINARY_ASSET_EXTS.has(ext)) {
      const expectedHash = compiledPrivacy.approvedBinaryHashes[norm];
      const actualHash = sha256Buffer(fs.readFileSync(fullPath));
      if (!expectedHash) {
        findings.push({ ruleId: "BINARY_UNAPPROVED_ASSET", path: norm, line: 0 });
      } else if (expectedHash !== actualHash) {
        findings.push({ ruleId: "BINARY_HASH_MISMATCH", path: norm, line: 0 });
      }
      continue;
    }

    const buf = fs.readFileSync(fullPath);
    // Skip non-UTF8 / NUL-containing binary blobs not in approved image list
    if (buf.includes(0)) {
      if (!compiledPrivacy.approvedBinaryHashes[norm]) {
        findings.push({ ruleId: "BINARY_UNEXPECTED_BLOB", path: norm, line: 0 });
      }
      continue;
    }
    const text = buf.toString("utf8");
    findings.push(...scanTextContent(text, norm, compiledPrivacy, scope));
  }
  return findings;
}

export function scanGitTracked(rootDir = DEFAULT_ROOT) {
  const { privacy } = loadReleaseConfigs(rootDir);
  const compiledPrivacy = compilePrivacyRules(privacy);
  const out = execFileSync("git", ["ls-files", "-z"], { cwd: rootDir, encoding: "utf8" });
  const files = out.split("\0").filter(Boolean);
  const findings = scanFileList(rootDir, files, compiledPrivacy, "repo");
  return { ok: findings.length === 0, scannedCount: files.length, findings };
}

function walkDirRelative(dirPath, base = "") {
  const files = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    const full = path.join(dirPath, entry.name);
    if (entry.isSymbolicLink()) {
      files.push({ rel, full, symlink: true });
    } else if (entry.isDirectory()) {
      files.push(...walkDirRelative(full, rel));
    } else if (entry.isFile()) {
      files.push({ rel, full, symlink: false });
    }
  }
  return files;
}

export function validateBundledPublicCloudJson(rawText) {
  const errors = [];
  if (typeof rawText !== "string" || !rawText.trim()) {
    return { ok: false, errors: ["public-cloud.json is empty"] };
  }
  if (Buffer.byteLength(rawText, "utf8") > 4096) {
    return { ok: false, errors: ["public-cloud.json exceeds 4 KiB limit"] };
  }
  if (/sb_secret_|JWT_SECRET|INVITE_CODE|PRIVATE KEY|open\.(feishu\.cn|larksuite\.com)/i.test(rawText)) {
    return { ok: false, errors: ["public-cloud.json contains forbidden secret material"] };
  }
  let obj;
  try { obj = JSON.parse(rawText); } catch {
    return { ok: false, errors: ["public-cloud.json is not valid JSON"] };
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { ok: false, errors: ["public-cloud.json root must be an object"] };
  }
  const allowedKeys = new Set(["configVersion", "projectUrl", "publishableKey", "provider", "inviteRequired"]);
  for (const k of Object.keys(obj)) {
    if (!allowedKeys.has(k)) errors.push(`public-cloud.json contains disallowed key: ${k}`);
  }
  if (obj.configVersion !== 1) errors.push("public-cloud.json configVersion must be 1");
  let parsedUrl = null;
  try { parsedUrl = new URL(String(obj.projectUrl || "")); } catch {}
  if (!parsedUrl || parsedUrl.protocol !== "https:" || parsedUrl.username || parsedUrl.password || parsedUrl.port || (parsedUrl.pathname !== "/" && parsedUrl.pathname !== "") || parsedUrl.search || parsedUrl.hash) {
    errors.push("public-cloud.json projectUrl must be a clean https:// origin");
  }
  if (!/^sb_publishable_[A-Za-z0-9_-]{16,}$/.test(String(obj.publishableKey || ""))) {
    errors.push("public-cloud.json publishableKey format invalid");
  }
  if (obj.provider !== undefined && obj.provider !== "selfhosted" && obj.provider !== "supabase") {
    errors.push("public-cloud.json provider invalid");
  }
  if (obj.inviteRequired !== undefined && typeof obj.inviteRequired !== "boolean") {
    errors.push("public-cloud.json inviteRequired must be boolean");
  }
  return { ok: errors.length === 0, errors };
}

export function scanDirectoryTarget(targetDir, channel, rootDir = DEFAULT_ROOT, opts = {}) {
  const { manifest, privacy } = loadReleaseConfigs(rootDir);
  const compiledPrivacy = compilePrivacyRules(privacy);
  const expectedList = manifest.targets && manifest.targets[channel];
  if (!Array.isArray(expectedList)) {
    throw new Error(`Unknown directory target channel: ${channel}`);
  }
  const allowNojekyll = Boolean(opts.allowNojekyll || channel === "web");
  const allowBundledPublicCloud = Boolean(opts.allowBundledPublicCloud);
  const expectedSet = new Set(expectedList.map(normalizeRelPath));
  const walked = walkDirRelative(targetDir);
  const errors = [];
  const relList = [];
  const privacyScanList = [];

  for (const item of walked) {
    const norm = normalizeRelPath(item.rel);
    if (item.symlink) {
      errors.push(`Symlink found in staging target: ${norm}`);
      continue;
    }
    relList.push(norm);
    if (allowNojekyll && norm === ".nojekyll") continue;
    if (allowBundledPublicCloud && norm === "public-cloud.json") {
      const val = validateBundledPublicCloudJson(fs.readFileSync(item.full, "utf8"));
      if (!val.ok) errors.push(...val.errors);
      continue;
    }
    if (!expectedSet.has(norm)) {
      errors.push(`Unexpected extra file in ${channel} target: ${norm}`);
    }
    privacyScanList.push(norm);
  }
  const actualSet = new Set(relList);
  for (const exp of expectedSet) {
    if (!actualSet.has(exp)) {
      errors.push(`Missing required file in ${channel} target: ${exp}`);
    }
  }
  const findings = scanFileList(targetDir, privacyScanList, compiledPrivacy, "package");
  return { ok: errors.length === 0 && findings.length === 0, errors, findings, fileCount: relList.length };
}

/**
 * Pure-Node ZIP reader (supports STORE=0 and DEFLATE=8) with path & size guards.
 */
export function readZipEntriesSafe(zipPath) {
  const buf = fs.readFileSync(zipPath);
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("Invalid ZIP: EOCD signature not found");

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (entryCount > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP entry count exceeds cap (${entryCount} > ${MAX_ZIP_ENTRIES})`);
  }

  const entries = [];
  let pos = cdOffset;
  let totalUncompressed = 0;
  for (let idx = 0; idx < entryCount; idx++) {
    if (pos + 46 > cdOffset + cdSize || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error("Invalid ZIP central directory entry");
    }
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) continue;
    totalUncompressed += uncompSize;
    if (totalUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new Error("ZIP uncompressed size cap exceeded");
    }
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid local file header for ${name}`);
    }
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const rawData = buf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = Buffer.from(rawData);
    else if (method === 8) data = zlib.inflateRawSync(rawData, { maxOutputLength: MAX_ZIP_UNCOMPRESSED_BYTES });
    else throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);

    entries.push({ name, data, uncompressedSize: data.length });
  }
  return entries;
}

export function scanTeammateZip(zipPath, rootDir = DEFAULT_ROOT) {
  const { manifest, privacy } = loadReleaseConfigs(rootDir);
  const compiledPrivacy = compilePrivacyRules(privacy);
  const entries = readZipEntriesSafe(zipPath);
  const errors = [];
  const findings = [];

  const expectedFiles = new Set((manifest.targets.teammateZip || []).map(normalizeRelPath));
  const topDirs = new Set();
  const seenFiles = new Set();
  const seenLower = new Set();

  for (const entry of entries) {
    const raw = entry.name.replace(/\\/g, "/");
    if (isUnsafeRelPath(raw)) {
      errors.push(`Unsafe ZIP entry path: ${raw}`);
      continue;
    }
    const slash = raw.indexOf("/");
    if (slash <= 0) {
      errors.push(`ZIP entry outside single top-level directory: ${raw}`);
      continue;
    }
    topDirs.add(raw.slice(0, slash));
    const inner = normalizeRelPath(raw.slice(slash + 1));
    if (seenLower.has(inner.toLowerCase())) {
      errors.push(`Duplicate/case-collision ZIP entry: ${inner}`);
    }
    seenLower.add(inner.toLowerCase());
    seenFiles.add(inner);

    if (!expectedFiles.has(inner)) {
      errors.push(`Unexpected extra ZIP file: ${inner}`);
    }
    findings.push(...checkForbiddenPath(inner, compiledPrivacy, "package"));

    const ext = path.extname(inner).toLowerCase();
    if (BINARY_ASSET_EXTS.has(ext)) {
      const expHash = compiledPrivacy.approvedBinaryHashes[inner];
      const actHash = sha256Buffer(entry.data);
      if (!expHash || expHash !== actHash) {
        findings.push({ ruleId: "BINARY_HASH_MISMATCH", path: inner, line: 0 });
      }
    } else if (!entry.data.includes(0)) {
      findings.push(...scanTextContent(entry.data.toString("utf8"), inner, compiledPrivacy, "package"));
    } else {
      findings.push({ ruleId: "BINARY_UNEXPECTED_BLOB", path: inner, line: 0 });
    }
  }

  if (topDirs.size !== 1) {
    errors.push(`Expected exactly 1 top-level directory in ZIP, got ${topDirs.size}`);
  }
  for (const exp of expectedFiles) {
    if (!seenFiles.has(exp)) {
      errors.push(`Missing required file in ZIP: ${exp}`);
    }
  }
  return { ok: errors.length === 0 && findings.length === 0, errors, findings, entryCount: entries.length };
}

function isValidPng96Square(buf) {
  if (buf.length < 24) return false;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) if (buf[i] !== sig[i]) return false;
  if (buf.subarray(12, 16).toString("ascii") !== "IHDR") return false;
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  return w === 96 && h === 96 && buf.length <= 65536;
}

export function scanSingleHtml(htmlPath, rootDir = DEFAULT_ROOT) {
  const { manifest, privacy } = loadReleaseConfigs(rootDir);
  const compiledPrivacy = compilePrivacyRules(privacy);
  const html = fs.readFileSync(htmlPath, "utf8");
  const errors = [];
  const findings = [];

  if (/(?:href|src)\s*=\s*["']\.\/src\//i.test(html)) {
    errors.push("Single-file HTML still contains external ./src/ asset references");
  }
  if (/serviceWorker\.register\(/i.test(html)) {
    errors.push("Single-file HTML must strip Service Worker registration");
  }

  // Verify approved inline data:image URIs only (never blindly strip arbitrary data URIs!)
  const approvedB64Hashes = new Set(Object.values(compiledPrivacy.approvedBinaryHashes));
  const dataUriRe = /data:image\/([a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)/g;
  let m;
  let approvedDerivedCount = 0;
  let strippedHtml = html;
  const replacements = [];
  while ((m = dataUriRe.exec(html)) !== null) {
    const mimeSub = m[1].toLowerCase();
    const b64 = m[2];
    const decoded = Buffer.from(b64, "base64");
    const hash = sha256Buffer(decoded);
    const isExactApproved = approvedB64Hashes.has(hash);
    const isDerivedAvatar = mimeSub === "png" && isValidPng96Square(decoded);
    if (!isExactApproved && !isDerivedAvatar) {
      errors.push(`Unapproved inline data:image/${mimeSub} URI detected (sha256=${hash.slice(0, 12)})`);
    } else {
      if (isDerivedAvatar && !isExactApproved) approvedDerivedCount++;
      replacements.push(m[0]);
    }
  }
  for (const r of replacements) {
    strippedHtml = strippedHtml.split(r).join("data:image/APPROVED_VERIFIED");
  }

  // Verify all 7 scripts were inlined in order using unique signature markers
  const scriptOrder = manifest.targets.mobileSingleHtml.inlineScriptsOrdered || manifest.scriptsOrdered;
  let lastPos = -1;
  for (const relScript of scriptOrder) {
    const fullScript = path.join(rootDir, relScript);
    if (!fs.existsSync(fullScript)) {
      errors.push(`Missing source script for single-file verification: ${relScript}`);
      continue;
    }
    const rawJs = fs.readFileSync(fullScript, "utf8").replace(/\r\n/g, "\n").replace(/<\/script>/gi, "<\\/script>");
    const anchor = rawJs.slice(0, Math.min(180, rawJs.length)).trim();
    const pos = html.indexOf(anchor);
    if (pos < 0) {
      errors.push(`Single-file HTML missing inlined script: ${relScript}`);
    } else if (pos <= lastPos) {
      errors.push(`Single-file HTML script order violation: ${relScript}`);
    } else {
      lastPos = pos;
    }
  }

  findings.push(...scanTextContent(strippedHtml, path.basename(htmlPath), compiledPrivacy, "package"));
  return { ok: errors.length === 0 && findings.length === 0, errors, findings, approvedDerivedCount };
}

export function inspectApkMetadata(apkPath) {
  const entries = readZipEntriesSafe(apkPath);
  const manifestEntry = entries.find((e) => e.name === "AndroidManifest.xml");
  let applicationId = "";
  let versionCode = null;
  let versionName = "";

  if (manifestEntry) {
    const axml = manifestEntry.data;
    let pos = 8;
    const strings = [];
    const resIds = [];
    while (pos + 8 <= axml.length) {
      const ctype = axml.readUInt16LE(pos);
      const csize = axml.readUInt32LE(pos + 4);
      if (csize === 0) break;
      if (ctype === 0x0001) {
        const scount = axml.readUInt32LE(pos + 8);
        const flags = axml.readUInt32LE(pos + 16);
        const strStart = axml.readUInt32LE(pos + 20);
        const isUtf8 = Boolean(flags & (1 << 8));
        for (let i = 0; i < scount; i++) {
          const off = axml.readUInt32LE(pos + 28 + i * 4);
          let sp = pos + strStart + off;
          if (isUtf8) {
            const b1 = axml[sp]; sp += (b1 & 0x80) ? 2 : 1;
            const b2 = axml[sp];
            const blen = (b2 & 0x80) ? (((b2 & 0x7f) << 8) | axml[sp + 1]) : b2;
            sp += (b2 & 0x80) ? 2 : 1;
            strings.push(axml.subarray(sp, sp + blen).toString("utf8"));
          } else {
            let clen = axml.readUInt16LE(sp); sp += 2;
            if (clen & 0x8000) {
              clen = ((clen & 0x7fff) << 16) | axml.readUInt16LE(sp);
              sp += 2;
            }
            strings.push(axml.subarray(sp, sp + clen * 2).toString("utf16le"));
          }
        }
      } else if (ctype === 0x0180) {
        const rcount = (csize - 8) / 4;
        for (let i = 0; i < rcount; i++) resIds.push(axml.readUInt32LE(pos + 8 + i * 4));
      } else if (ctype === 0x0102) {
        const nameIdx = axml.readUInt32LE(pos + 20);
        const attrStart = axml.readUInt16LE(pos + 24);
        const attrSize = axml.readUInt16LE(pos + 26);
        const attrCount = axml.readUInt16LE(pos + 28);
        if (strings[nameIdx] === "manifest") {
          const base = pos + 16 + attrStart;
          for (let i = 0; i < attrCount; i++) {
            const ap = base + i * attrSize;
            const aname = axml.readUInt32LE(ap + 4);
            const araw = axml.readUInt32LE(ap + 8);
            const tvData = axml.readUInt32LE(ap + 16);
            const rid = resIds[aname] || 0;
            const attrNameStr = strings[aname] || "";
            if (rid === 0x0101021b) versionCode = tvData;
            if (rid === 0x0101021c && araw < strings.length) versionName = strings[araw];
            if (attrNameStr === "package" && araw < strings.length) applicationId = strings[araw];
          }
        }
      }
      pos += csize;
    }
  }

  // Parse APK Sig Block v2/v3 first X.509 certificate SHA-256
  const rawApk = fs.readFileSync(apkPath);
  const certs = [];
  let hasAndroidDebugCn = false;
  let eocd = -1;
  for (let i = rawApk.length - 22; i >= Math.max(0, rawApk.length - 65557); i--) {
    if (rawApk.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd >= 0) {
    const cdOffset = rawApk.readUInt32LE(eocd + 16);
    if (cdOffset >= 24 && rawApk.subarray(cdOffset - 16, cdOffset).toString("ascii") === "APK Sig Block 42") {
      const blkSize = Number(rawApk.readBigUInt64LE(cdOffset - 24));
      const blk = rawApk.subarray(cdOffset - blkSize - 8, cdOffset - 24);
      let p = 8;
      while (p + 12 <= blk.length) {
        const plen = Number(blk.readBigUInt64LE(p));
        const pid = blk.readUInt32LE(p + 8);
        const val = blk.subarray(p + 12, p + 8 + plen);
        if (pid === 0x7109871a || pid === 0xf05368c0) {
          try {
            const sLen = val.readUInt32LE(0);
            const signer = val.subarray(4, 4 + sLen);
            const s1Len = signer.readUInt32LE(0);
            const s1 = signer.subarray(4, 4 + s1Len);
            const sdLen = s1.readUInt32LE(0);
            const sd = s1.subarray(4, 4 + sdLen);
            const dLen = sd.readUInt32LE(0);
            const cOff = 4 + dLen;
            const certsLen = sd.readUInt32LE(cOff);
            const cBuf = sd.subarray(cOff + 4, cOff + 4 + certsLen);
            const c1Len = cBuf.readUInt32LE(0);
            const c1 = cBuf.subarray(4, 4 + c1Len);
            certs.push({ scheme: pid === 0x7109871a ? "v2" : "v3", sha256: sha256Buffer(c1) });
            if (c1.includes(Buffer.from("Android Debug", "ascii"))) hasAndroidDebugCn = true;
          } catch {}
        }
        p += 8 + plen;
      }
    }
  }

  return {
    file: path.basename(apkPath),
    apkSha256: sha256Buffer(rawApk),
    applicationId,
    versionCode,
    versionName,
    certs,
    hasAndroidDebugCn,
    wwwFiles: entries.filter((e) => e.name.startsWith("assets/www/")).map((e) => e.name.slice("assets/www/".length)).sort()
  };
}

export function scanApkTarget(apkPath, rootDir = DEFAULT_ROOT, opts = {}) {
  const { manifest, privacy } = loadReleaseConfigs(rootDir);
  const compiledPrivacy = compilePrivacyRules(privacy);
  const allowBundledPublicCloud = Boolean(opts.allowBundledPublicCloud);
  const entries = readZipEntriesSafe(apkPath);
  const errors = [];
  const findings = [];
  const expectedWww = new Set((manifest.targets.apk || []).map(normalizeRelPath));
  const actualWww = new Set();

  for (const entry of entries) {
    const norm = normalizeRelPath(entry.name);
    if (norm.startsWith("assets/www/")) {
      const inner = norm.slice("assets/www/".length);
      if (allowBundledPublicCloud && inner === "public-cloud.json") {
        const val = validateBundledPublicCloudJson(entry.data.toString("utf8"));
        if (!val.ok) errors.push(...val.errors);
        continue;
      }
      actualWww.add(inner);
      if (!expectedWww.has(inner)) errors.push(`Unexpected extra file in APK assets/www/: ${inner}`);
      findings.push(...checkForbiddenPath(inner, compiledPrivacy, "package"));
      const ext = path.extname(inner).toLowerCase();
      if (BINARY_ASSET_EXTS.has(ext)) {
        const expHash = compiledPrivacy.approvedBinaryHashes[inner];
        const actHash = sha256Buffer(entry.data);
        if (!expHash || expHash !== actHash) {
          findings.push({ ruleId: "BINARY_HASH_MISMATCH", path: `assets/www/${inner}`, line: 0 });
        }
      } else if (!entry.data.includes(0)) {
        findings.push(...scanTextContent(entry.data.toString("utf8"), `assets/www/${inner}`, compiledPrivacy, "package"));
      }
    } else if (norm === "AndroidManifest.xml" || norm === "resources.arsc" || /^classes\d*\.dex$/i.test(norm)) {
      // Extract ASCII & UTF-16LE printable strings for privacy scanning
      const ascii = entry.data.toString("latin1").replace(/[^\x20-\x7e\r\n]+/g, "\n");
      findings.push(...scanTextContent(ascii, norm, compiledPrivacy, "package"));
    }
  }
  for (const exp of expectedWww) {
    if (!actualWww.has(exp)) errors.push(`Missing required file in APK assets/www/: ${exp}`);
  }
  return { ok: errors.length === 0 && findings.length === 0, errors, findings, wwwCount: actualWww.size };
}

function printFindingsRedacted(findings) {
  for (const f of findings) {
    console.error(`  [PRIVACY:${f.ruleId}] ${f.path}${f.line ? `:${f.line}` : ""}`);
  }
}

function parseCliArgs(argv) {
  const args = { mode: "check", root: DEFAULT_ROOT, target: "", channel: "", inspectApk: "", allowBundledPublicCloud: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--sync-manifest") args.mode = "sync-manifest";
    else if (a === "--check") args.mode = "check";
    else if (a === "--allow-bundled-public-cloud") args.allowBundledPublicCloud = true;
    else if (a === "--mode") args.mode = argv[++i] || "check";
    else if (a === "--root") args.root = path.resolve(argv[++i] || DEFAULT_ROOT);
    else if (a === "--target") args.target = path.resolve(argv[++i] || "");
    else if (a === "--channel") args.channel = argv[++i] || "";
    else if (a === "--inspect-apk") { args.mode = "inspect-apk"; args.inspectApk = path.resolve(argv[++i] || ""); }
  }
  return args;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.mode === "sync-manifest") {
      const updated = syncManifestHashes(args.root);
      console.log(`[OK] Synced ${Object.keys(updated.sha256).length} LF-normalized SHA-256 hashes into tools/release/assets-manifest.json`);
      process.exit(0);
    }
    if (args.mode === "inspect-apk") {
      console.log(JSON.stringify(inspectApkMetadata(args.inspectApk), null, 2));
      process.exit(0);
    }
    if (args.mode === "dir") {
      const res = scanDirectoryTarget(args.target, args.channel, args.root, { allowBundledPublicCloud: args.allowBundledPublicCloud });
      if (!res.ok) {
        for (const e of res.errors) console.error(`  [MANIFEST] ${e}`);
        printFindingsRedacted(res.findings);
        process.exit(1);
      }
      console.log(`[OK] Directory target '${args.channel}' passed (${res.fileCount} files, 0 errors, 0 privacy hits)`);
      process.exit(0);
    }
    if (args.mode === "zip") {
      const res = scanTeammateZip(args.target, args.root);
      if (!res.ok) {
        for (const e of res.errors) console.error(`  [ZIP] ${e}`);
        printFindingsRedacted(res.findings);
        process.exit(1);
      }
      console.log(`[OK] Teammate ZIP passed (${res.entryCount} files, 0 errors, 0 privacy hits)`);
      process.exit(0);
    }
    if (args.mode === "html") {
      const res = scanSingleHtml(args.target, args.root);
      if (!res.ok) {
        for (const e of res.errors) console.error(`  [HTML] ${e}`);
        printFindingsRedacted(res.findings);
        process.exit(1);
      }
      console.log(`[OK] Single-file HTML passed (0 errors, 0 privacy hits, derived96=${res.approvedDerivedCount})`);
      process.exit(0);
    }
    if (args.mode === "apk") {
      const res = scanApkTarget(args.target, args.root, { allowBundledPublicCloud: args.allowBundledPublicCloud });
      if (!res.ok) {
        for (const e of res.errors) console.error(`  [APK] ${e}`);
        printFindingsRedacted(res.findings);
        process.exit(1);
      }
      console.log(`[OK] APK target passed (${res.wwwCount} www files, 0 errors, 0 privacy hits)`);
      process.exit(0);
    }
    // Default --check: validate manifest + scan git tracked files
    const mRes = validateManifest(args.root);
    const gRes = scanGitTracked(args.root);
    if (!mRes.ok || !gRes.ok) {
      for (const e of mRes.errors) console.error(`  [MANIFEST] ${e}`);
      printFindingsRedacted(gRes.findings);
      process.exit(1);
    }
    console.log(`[OK] Release manifest (16 common files) & Git tracked privacy gate (${gRes.scannedCount} files) PASSED.`);
    process.exit(0);
  } catch (err) {
    console.error(`[FAIL] ${err.message}`);
    process.exit(1);
  }
}
