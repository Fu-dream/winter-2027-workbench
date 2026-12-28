/* Generic Study Plan Engine (PlanV1) + Built-in Template Registry
 * Pure offline functions: calendar math, strict JSON safety scanner, checklist parser,
 * PlanV1 validator, generic & Route-B compilers, template exporter & privacy guard.
 */
(function (global) {
  "use strict";

  var MAX_TEMPLATE_BYTES = 512 * 1024;
  var MAX_CHECKLIST_BYTES = 128 * 1024;
  var MAX_CHECKLIST_LINES = 3000;
  var MAX_JSON_DEPTH = 8;

  var VALID_ID_RE = /^[a-z][a-z0-9_-]{0,39}$/;
  var COLOR_HEX_RE = /^#[0-9a-fA-F]{6}$/;
  var ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
  var FORBIDDEN_KEYS = Object.create(null);
  FORBIDDEN_KEYS["__proto__"] = true;
  FORBIDDEN_KEYS["constructor"] = true;
  FORBIDDEN_KEYS["prototype"] = true;

  var DEFAULT_TRACK_COLORS = ["#68b0b8", "#7ba372", "#9c94b0", "#d4ad63", "#859691"];

  var PRIVACY_RULES = [
    { re: /[A-Za-z]:\\[^\s]{2,}|\/(Users|home)\/[^\s]{2,}/i, label: "本地文件路径" },
    { re: /open\.(feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\//i, label: "飞书 Webhook 地址" },
    { re: /https?:\/\/[A-Za-z0-9.-]+\.(feishu\.cn|larksuite\.com)\/(base|app)\//i, label: "飞书多维表格链接" },
    { re: /\b(rec|tbl|bascn)[A-Za-z0-9]{10,}\b|\b(oc_|ou_|cli_)[A-Za-z0-9]{8,}\b/, label: "飞书内部资源 ID" }
  ];

  var CONTROL_OR_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\u200E\u200F]/;

  function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function isPlainObject(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
  }

  function isSafeInt(v) {
    return typeof v === "number" && Number.isInteger(v) && Number.isSafeInteger(v);
  }

  /* ---------- Exact Integer Proleptic Gregorian Calendar Math (0001..9999, DST-free) ---------- */

  function isLeapYear(y) {
    return (y % 4 === 0) && (y % 100 !== 0 || y % 400 === 0);
  }

  function daysInMonth(y, m) {
    if (m === 2) return isLeapYear(y) ? 29 : 28;
    if (m === 4 || m === 6 || m === 9 || m === 11) return 30;
    return 31;
  }

  function parseIsoDateParts(str) {
    if (typeof str !== "string") return null;
    var m = ISO_DATE_RE.exec(str);
    if (!m) return null;
    var y = parseInt(m[1], 10);
    var mo = parseInt(m[2], 10);
    var d = parseInt(m[3], 10);
    if (y < 1 || y > 9999 || mo < 1 || mo > 12) return null;
    if (d < 1 || d > daysInMonth(y, mo)) return null;
    return { y: y, m: mo, d: d };
  }

  function isValidIsoDate(str) {
    return parseIsoDateParts(str) !== null;
  }

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

  function pad4(n) {
    if (n < 10) return "000" + n;
    if (n < 100) return "00" + n;
    if (n < 1000) return "0" + n;
    return String(n);
  }

  // Howard Hinnant's civil-from-days / days-from-civil (1970-01-01 = 0)
  function dateToOrdinal(iso) {
    var p = parseIsoDateParts(iso);
    if (!p) return NaN;
    var y = p.y - (p.m <= 2 ? 1 : 0);
    var era = Math.floor(y / 400);
    var yoe = y - era * 400;
    var doy = Math.floor((153 * (p.m + (p.m > 2 ? -3 : 9)) + 2) / 5) + p.d - 1;
    var doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
    return era * 146097 + doe - 719468;
  }

  function ordinalToDate(z) {
    if (!isSafeInt(z)) return "";
    var zz = z + 719468;
    var era = Math.floor(zz / 146097);
    var doe = zz - era * 146097;
    var yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
    var y = yoe + era * 400;
    var doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
    var mp = Math.floor((5 * doy + 2) / 153);
    var d = doy - Math.floor((153 * mp + 2) / 5) + 1;
    var m = mp + (mp < 10 ? 3 : -9);
    y += (m <= 2 ? 1 : 0);
    if (y < 1 || y > 9999) return "";
    return pad4(y) + "-" + pad2(m) + "-" + pad2(d);
  }

  function addIsoDays(iso, delta) {
    var o = dateToOrdinal(iso);
    if (!isSafeInt(o) || !isSafeInt(delta)) return "";
    return ordinalToDate(o + delta);
  }

  function diffIsoDays(isoA, isoB) {
    var a = dateToOrdinal(isoA);
    var b = dateToOrdinal(isoB);
    if (!isSafeInt(a) || !isSafeInt(b)) return NaN;
    return b - a;
  }

  function daysInclusive(start, end) {
    var d = diffIsoDays(start, end);
    return isSafeInt(d) ? d + 1 : NaN;
  }

  function todayIso() {
    var d = new Date();
    return pad4(d.getFullYear()) + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
  }

  /* ---------- Text, UTF-8, Duration & Formatting Utilities ---------- */

  function utf8ByteLength(str) {
    if (typeof str !== "string") return 0;
    if (typeof TextEncoder !== "undefined") {
      return new TextEncoder().encode(str).length;
    }
    var bytes = 0;
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) bytes += 1;
      else if (c < 0x800) bytes += 2;
      else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < str.length) {
        var c2 = str.charCodeAt(i + 1);
        if (c2 >= 0xDC00 && c2 <= 0xDFFF) { bytes += 4; i++; }
        else bytes += 3;
      } else bytes += 3;
    }
    return bytes;
  }

  function hasLoneSurrogate(str) {
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c >= 0xD800 && c <= 0xDBFF) {
        if (i + 1 >= str.length) return true;
        var next = str.charCodeAt(i + 1);
        if (next < 0xDC00 || next > 0xDFFF) return true;
        i++;
      } else if (c >= 0xDC00 && c <= 0xDFFF) {
        return true;
      }
    }
    return false;
  }

  function codePointLength(str) {
    if (typeof str !== "string") return 0;
    var count = 0;
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c >= 0xD800 && c <= 0xDBFF && i + 1 < str.length) {
        var n = str.charCodeAt(i + 1);
        if (n >= 0xDC00 && n <= 0xDFFF) i++;
      }
      count++;
    }
    return count;
  }

  function cleanSingleLineText(raw, minLen, maxLen) {
    if (typeof raw !== "string") return { ok: false, error: "必须是文本" };
    if (hasLoneSurrogate(raw)) return { ok: false, error: "包含无效字符编码" };
    if (CONTROL_OR_BIDI_RE.test(raw)) return { ok: false, error: "不能包含换行、控制字符或隐藏方向控制符" };
    var cleaned = raw.trim();
    if (typeof cleaned.normalize === "function") cleaned = cleaned.normalize("NFC");
    var len = codePointLength(cleaned);
    if (len < minLen) return { ok: false, error: minLen === 1 ? "内容不能为空" : ("至少需要 " + minLen + " 个字符") };
    if (len > maxLen) return { ok: false, error: "最多允许 " + maxLen + " 个字符（当前 " + len + " 个）" };
    return { ok: true, value: cleaned };
  }

  function isValidId(id) {
    return typeof id === "string" && VALID_ID_RE.test(id) && !FORBIDDEN_KEYS[id];
  }

  // Exact decimal duration parser: supports "90", "90m", "90分钟", "1.5h", "1.5小时". Must produce exact integer minutes (no rounding).
  function parseDurationInputToMinutes(raw) {
    if (raw === null || raw === undefined) return { ok: true, value: null };
    if (typeof raw === "number") {
      if (!isSafeInt(raw) || raw <= 0) return { ok: false, error: "时长须为正整数分钟" };
      return { ok: true, value: raw };
    }
    if (typeof raw !== "string") return { ok: false, error: "时长格式不对" };
    var s = raw.trim();
    if (!s) return { ok: true, value: null };
    var m = /^(\d+)(?:\.(\d+))?\s*(分钟|分|m|min|mins|小时|时|h|hr|hrs)?$/i.exec(s);
    if (!m) return { ok: false, error: "请填分钟或小时，例如 90、90分钟 或 1.5小时" };
    var intPart = m[1];
    var fracPart = m[2] || "";
    var unit = (m[3] || "m").toLowerCase();
    var isHours = (unit === "h" || unit === "hr" || unit === "hrs" || unit === "小时" || unit === "时");

    if (!isHours) {
      if (fracPart && /[1-9]/.test(fracPart)) {
        return { ok: false, error: "分钟必须是整数，不要带小数" };
      }
      var mins = parseInt(intPart, 10);
      if (!isSafeInt(mins) || mins <= 0) return { ok: false, error: "时长须大于 0 分钟" };
      return { ok: true, value: mins };
    }

    // Exact decimal multiplication by 60: (intPart * 10^k + fracPart) * 60 / 10^k must be exact integer
    if (fracPart.length > 6) return { ok: false, error: "小时换算后不是整分钟，请直接填分钟数" };
    var scale = Math.pow(10, fracPart.length);
    var num = parseInt(intPart, 10) * scale + (fracPart ? parseInt(fracPart, 10) : 0);
    if (!Number.isSafeInteger(num) || num <= 0) return { ok: false, error: "时长须大于 0" };
    var prod = num * 60;
    if (!Number.isSafeInteger(prod) || (prod % scale) !== 0) {
      return { ok: false, error: "换算后不是整分钟（不四舍五入），请改填整分钟数" };
    }
    var exactMin = prod / scale;
    if (!isSafeInt(exactMin) || exactMin <= 0) return { ok: false, error: "时长须大于 0 分钟" };
    return { ok: true, value: exactMin };
  }

  function formatMinutesZh(minutes) {
    if (minutes === null || minutes === undefined || !isFinite(minutes)) return "";
    var m = Math.max(0, Math.round(Number(minutes)));
    var h = Math.floor(m / 60);
    var rem = m % 60;
    if (h > 0 && rem > 0) return h + " 小时 " + rem + " 分钟";
    if (h > 0) return h + " 小时";
    return rem + " 分钟";
  }

  function formatMinutesCompact(minutes) {
    if (minutes === null || minutes === undefined || !isFinite(minutes)) return "";
    var m = Math.max(0, Math.round(Number(minutes)));
    var h = Math.floor(m / 60);
    var rem = m % 60;
    if (h > 0 && rem > 0) return h + "h " + rem + "m";
    if (h > 0) return h + "h";
    return rem + "m";
  }

  /* ---------- Strict JSON Scanner (duplicate keys after unescape, depth <= 8, forbidden keys) ---------- */

  function scanJsonSafety(rawText, maxDepth) {
    var limitDepth = maxDepth || MAX_JSON_DEPTH;
    var len = rawText.length;
    var i = 0;

    function skipWs() {
      while (i < len) {
        var ch = rawText.charCodeAt(i);
        if (ch === 0x20 || ch === 0x09 || ch === 0x0A || ch === 0x0D) i++;
        else break;
      }
    }

    function readJsonString() {
      if (rawText[i] !== '"') return { ok: false, error: "期望字符串" };
      var start = i;
      i++;
      while (i < len) {
        var ch = rawText.charCodeAt(i);
        if (ch < 0x20) return { ok: false, error: "JSON 字符串包含非法控制字符" };
        if (ch === 0x5C) { // backslash
          i++;
          if (i >= len) return { ok: false, error: "JSON 字符串转义不完整" };
          var escCh = rawText[i];
          if (escCh === "u") {
            if (i + 4 >= len) return { ok: false, error: "JSON Unicode 转义不完整" };
            i += 4;
          }
        } else if (ch === 0x22) { // closing quote
          var token = rawText.slice(start, i + 1);
          i++;
          try {
            return { ok: true, value: JSON.parse(token) };
          } catch (e) {
            return { ok: false, error: "JSON 字符串格式无效" };
          }
        }
        i++;
      }
      return { ok: false, error: "JSON 字符串未闭合" };
    }

    function scanValue(depth, path) {
      skipWs();
      if (i >= len) return { ok: false, error: "JSON 内容不完整", path: path };
      var ch = rawText[i];
      if (ch === "{") {
        if (depth >= limitDepth) {
          return { ok: false, code: "TOO_DEEP", error: "JSON 嵌套层级过深（最多 " + limitDepth + " 层）", path: path };
        }
        i++;
        skipWs();
        var keys = Object.create(null);
        if (i < len && rawText[i] === "}") { i++; return { ok: true }; }
        while (i < len) {
          skipWs();
          if (rawText[i] !== '"') return { ok: false, error: "JSON 对象键名格式无效（不允许注释或尾逗号）", path: path };
          var ks = readJsonString();
          if (!ks.ok) return { ok: false, error: ks.error, path: path };
          var key = ks.value;
          if (FORBIDDEN_KEYS[key]) {
            return { ok: false, code: "FORBIDDEN_KEY", error: "禁止包含保留键名「" + key + "」", path: path + "/" + key };
          }
          if (keys[key]) {
            return { ok: false, code: "DUPLICATE_KEY", error: "JSON 同一对象中存在重复键「" + key + "」", path: path + "/" + key };
          }
          keys[key] = true;
          skipWs();
          if (rawText[i] !== ":") return { ok: false, error: "JSON 缺少冒号", path: path + "/" + key };
          i++;
          var vr = scanValue(depth + 1, path + "/" + key);
          if (!vr.ok) return vr;
          skipWs();
          if (rawText[i] === ",") { i++; continue; }
          if (rawText[i] === "}") { i++; return { ok: true }; }
          return { ok: false, error: "JSON 对象语法错误", path: path };
        }
        return { ok: false, error: "JSON 对象未闭合", path: path };
      }
      if (ch === "[") {
        if (depth >= limitDepth) {
          return { ok: false, code: "TOO_DEEP", error: "JSON 嵌套层级过深（最多 " + limitDepth + " 层）", path: path };
        }
        i++;
        skipWs();
        if (i < len && rawText[i] === "]") { i++; return { ok: true }; }
        var idx = 0;
        while (i < len) {
          var er = scanValue(depth + 1, path + "/" + idx);
          if (!er.ok) return er;
          idx++;
          skipWs();
          if (rawText[i] === ",") { i++; continue; }
          if (rawText[i] === "]") { i++; return { ok: true }; }
          return { ok: false, error: "JSON 数组语法错误", path: path };
        }
        return { ok: false, error: "JSON 数组未闭合", path: path };
      }
      if (ch === '"') {
        var s = readJsonString();
        return s.ok ? { ok: true } : { ok: false, error: s.error, path: path };
      }
      if (ch === "t") {
        if (rawText.slice(i, i + 4) === "true") { i += 4; return { ok: true }; }
        return { ok: false, error: "JSON 字面量无效", path: path };
      }
      if (ch === "f") {
        if (rawText.slice(i, i + 5) === "false") { i += 5; return { ok: true }; }
        return { ok: false, error: "JSON 字面量无效", path: path };
      }
      if (ch === "n") {
        if (rawText.slice(i, i + 4) === "null") { i += 4; return { ok: true }; }
        return { ok: false, error: "JSON 字面量无效", path: path };
      }
      // Number
      var numRe = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/;
      var nm = numRe.exec(rawText.slice(i));
      if (!nm) return { ok: false, error: "JSON 数值或语法无效", path: path };
      var numVal = Number(nm[0]);
      if (!Number.isFinite(numVal)) return { ok: false, error: "不允许非有限数值", path: path };
      i += nm[0].length;
      return { ok: true };
    }

    skipWs();
    if (i < len && rawText.charCodeAt(i) === 0xFEFF) { i++; skipWs(); }
    var res = scanValue(0, "");
    if (!res.ok) return res;
    skipWs();
    if (i !== len) return { ok: false, error: "JSON 结尾有多余字符", path: "" };
    return { ok: true };
  }

  function makeIssue(severity, code, path, line, message, action) {
    return {
      severity: severity === "warning" ? "warning" : "error",
      code: String(code || "INVALID"),
      path: typeof path === "string" ? path : "",
      line: isSafeInt(line) ? line : null,
      message: String(message || ""),
      action: action || null
    };
  }

  function sortIssues(issues) {
    return issues.slice().sort(function (a, b) {
      var la = a.line === null ? 9999999 : a.line;
      var lb = b.line === null ? 9999999 : b.line;
      if (la !== lb) return la - lb;
      if (a.severity !== b.severity) return a.severity === "error" ? -1 : 1;
      return String(a.path || "").localeCompare(String(b.path || ""));
    });
  }

  /* ---------- Decode Plan JSON File (with backup / version guard) ---------- */

  function decodePlanFile(rawInput, opts) {
    var options = opts || {};
    var text = "";
    if (typeof rawInput === "string") {
      text = rawInput;
    } else if (rawInput && (rawInput instanceof ArrayBuffer || ArrayBuffer.isView(rawInput))) {
      var bytes = rawInput instanceof ArrayBuffer ? new Uint8Array(rawInput) : new Uint8Array(rawInput.buffer, rawInput.byteOffset, rawInput.byteLength);
      if (bytes.byteLength > MAX_TEMPLATE_BYTES) {
        return {
          ok: false,
          value: null,
          issues: [makeIssue("error", "TOO_LARGE", "", null, "模板文件太大（上限 512 KiB，当前 " + Math.ceil(bytes.byteLength / 1024) + " KiB）。", "trim")]
        };
      }
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch (e) {
        return {
          ok: false,
          value: null,
          issues: [makeIssue("error", "INVALID_ENCODING", "", null, "文件不是有效的 UTF-8 文本，请重新导出模板。", null)]
        };
      }
    } else {
      return { ok: false, value: null, issues: [makeIssue("error", "INVALID_INPUT", "", null, "无法读取计划内容。", null)] };
    }

    var byteLen = utf8ByteLength(text);
    if (byteLen > MAX_TEMPLATE_BYTES) {
      return {
        ok: false,
        value: null,
        issues: [makeIssue("error", "TOO_LARGE", "", null, "模板内容超过 512 KiB 上限（当前 " + Math.ceil(byteLen / 1024) + " KiB）。", "trim")]
      };
    }

    if (text.length > 0 && text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    var trimmed = text.trim();
    if (!trimmed) {
      return { ok: false, value: null, issues: [makeIssue("error", "EMPTY", "", null, "文件内容为空。", null)] };
    }

    var scan = scanJsonSafety(trimmed, MAX_JSON_DEPTH);
    if (!scan.ok) {
      return {
        ok: false,
        value: null,
        issues: [makeIssue("error", scan.code || "INVALID_JSON", scan.path || "", null, scan.error || "JSON 格式无效", null)]
      };
    }

    var parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (e) {
      return { ok: false, value: null, issues: [makeIssue("error", "INVALID_JSON", "", null, "JSON 格式无效，无法解析。", null)] };
    }

    if (!isPlainObject(parsed)) {
      return { ok: false, value: null, issues: [makeIssue("error", "INVALID_ROOT", "", null, "计划模板顶层必须是 JSON 对象（不能是数组）。", null)] };
    }

    // Intercept personal backups BEFORE PlanV1 validation so user is guided to "从备份恢复"
    var isNewBackup = parsed.kind === "study-backup" || hasOwn(parsed, "backupVersion") || (hasOwn(parsed, "instanceVersion") && hasOwn(parsed, "progress"));
    var isLegacyBackup = (parsed.app === "winter-2027-workbench" && isPlainObject(parsed.state)) ||
      (!hasOwn(parsed, "kind") && isPlainObject(parsed.tasks) && isPlainObject(parsed.exams));
    if (isNewBackup || isLegacyBackup) {
      return {
        ok: false,
        value: null,
        isBackupFile: true,
        issues: [makeIssue("error", "WRONG_FILE", "", null, "这是个人备份，可能含学习记录。请去「从备份恢复」重新选择。", "goto_restore")]
      };
    }

    if (parsed.kind === "study-plan" && isSafeInt(parsed.schemaVersion) && parsed.schemaVersion > 1) {
      return {
        ok: false,
        value: null,
        issues: [makeIssue("error", "NEWER_VERSION", "/schemaVersion", null, "这份模板来自更新版本（v" + parsed.schemaVersion + "），请更新工作台后再打开。", "cancel")]
      };
    }

    return { ok: true, value: parsed, issues: [] };
  }

  /* ---------- Built-in Registry Helpers ---------- */

  function getRegisteredPlans() {
    var src = global.WORKBENCH_PLANS;
    var out = Object.create(null);
    if (src && typeof src === "object") {
      Object.keys(src).forEach(function (k) {
        if (hasOwn(src, k) && !FORBIDDEN_KEYS[k] && src[k] && typeof src[k] === "object") {
          out[k] = src[k];
        }
      });
    }
    return out;
  }

  function getBuiltinRouteB() {
    var reg = getRegisteredPlans();
    return reg["route-b-140h"] || null;
  }

  function getBuiltinRevision(templateId) {
    var reg = getRegisteredPlans();
    var tpl = reg[templateId];
    if (!tpl || !tpl.meta) return "";
    return String(tpl.meta.revisedDate || "");
  }

  function parseStartupUrlIntent() {
    var reg = getRegisteredPlans();
    var out = { plan: "", view: "" };
    try {
      var search = (global.location && global.location.search) || "";
      if (!search) return out;
      var pm = /[?&]plan=([A-Za-z0-9_-]+)/.exec(search);
      if (pm && pm[1] && hasOwn(reg, pm[1])) out.plan = pm[1];
      var vm = /[?&]view=(today|schedule|exams|v2|roadmap|feishu)/.exec(search);
      if (vm && vm[1]) out.view = vm[1];
    } catch (e) {}
    return out;
  }

  /* ---------- Rest-Interval Fast Index (binary search, O(log R)) ---------- */

  function buildRestIndex(restList) {
    var intervals = (restList || []).map(function (r) {
      return {
        start: r.start,
        end: r.end,
        startOrd: dateToOrdinal(r.start),
        endOrd: dateToOrdinal(r.end),
        label: r.label || "休息",
        countStudy: r.countStudy !== false
      };
    });

    function findAtOrd(ord) {
      var lo = 0, hi = intervals.length - 1;
      while (lo <= hi) {
        var mid = (lo + hi) >> 1;
        var iv = intervals[mid];
        if (ord < iv.startOrd) hi = mid - 1;
        else if (ord > iv.endOrd) lo = mid + 1;
        else return iv;
      }
      return null;
    }

    function countRangeOverlap(startOrd, endOrd, predicate) {
      if (startOrd > endOrd || intervals.length === 0) return 0;
      var total = 0;
      // Binary search first interval with endOrd >= startOrd
      var lo = 0, hi = intervals.length;
      while (lo < hi) {
        var mid = (lo + hi) >> 1;
        if (intervals[mid].endOrd < startOrd) lo = mid + 1;
        else hi = mid;
      }
      for (var i = lo; i < intervals.length; i++) {
        var iv = intervals[i];
        if (iv.startOrd > endOrd) break;
        if (predicate && !predicate(iv)) continue;
        var a = Math.max(startOrd, iv.startOrd);
        var b = Math.min(endOrd, iv.endOrd);
        if (b >= a) total += (b - a + 1);
      }
      return total;
    }

    return {
      intervals: intervals,
      findAtOrd: findAtOrd,
      findAtDate: function (iso) {
        var o = dateToOrdinal(iso);
        return isSafeInt(o) ? findAtOrd(o) : null;
      },
      countRestDays: function (startOrd, endOrd) {
        return countRangeOverlap(startOrd, endOrd, null);
      },
      countNonCountableDays: function (startOrd, endOrd) {
        return countRangeOverlap(startOrd, endOrd, function (iv) { return !iv.countStudy; });
      }
    };
  }

  /* ---------- PlanV1 Strict Validator ---------- */

  function validatePlan(rawValue, options) {
    var opts = options || {};
    var lineMap = opts.lineMap || null; // optional map JSON Pointer -> 1-based line
    var issues = [];

    function lineOf(path) {
      return (lineMap && hasOwn(lineMap, path)) ? lineMap[path] : null;
    }

    function addErr(code, path, message, action) {
      issues.push(makeIssue("error", code, path, lineOf(path), message, action || null));
    }

    function addWarn(code, path, message, action) {
      issues.push(makeIssue("warning", code, path, lineOf(path), message, action || null));
    }

    function checkWhitelist(obj, allowedKeys, basePath) {
      var allow = Object.create(null);
      allowedKeys.forEach(function (k) { allow[k] = true; });
      Object.keys(obj).forEach(function (k) {
        if (FORBIDDEN_KEYS[k]) {
          addErr("FORBIDDEN_KEY", basePath + "/" + k, "禁止包含保留键名「" + k + "」。");
        } else if (!allow[k]) {
          addErr("UNKNOWN_FIELD", basePath + "/" + k, "模板包含不受支持的字段「" + k + "」。");
        }
      });
    }

    if (!isPlainObject(rawValue)) {
      addErr("INVALID_ROOT", "", "计划定义必须是 JSON 对象。");
      return { ok: false, plan: null, issues: sortIssues(issues) };
    }

    if (rawValue.kind !== "study-plan") {
      addErr("INVALID_KIND", "/kind", "缺少或无效的模板标识（kind 必须为 \"study-plan\"）。");
    }
    if (!isSafeInt(rawValue.schemaVersion)) {
      addErr("INVALID_VERSION", "/schemaVersion", "缺少有效的整数模板版本号 schemaVersion。");
    } else if (rawValue.schemaVersion > 1) {
      addErr("NEWER_VERSION", "/schemaVersion", "这份模板来自更新版本，请更新工作台后再打开。", "cancel");
      return { ok: false, plan: null, issues: sortIssues(issues) };
    } else if (rawValue.schemaVersion !== 1) {
      addErr("INVALID_VERSION", "/schemaVersion", "不支持的模板版本（仅支持 schemaVersion=1）。");
    }

    if (rawValue.mode !== "generic" && rawValue.mode !== "builtin") {
      addErr("INVALID_MODE", "/mode", "mode 必须为 \"generic\" 或 \"builtin\"。");
      return { ok: false, plan: null, issues: sortIssues(issues) };
    }

    // Closed shape #2: builtin reference
    if (rawValue.mode === "builtin") {
      checkWhitelist(rawValue, ["kind", "schemaVersion", "mode", "templateId", "revision"], "");
      if (rawValue.templateId !== "route-b-140h") {
        addErr("UNKNOWN_BUILTIN", "/templateId", "本机不包含该内置示范模板。");
      }
      var expectedRev = getBuiltinRevision("route-b-140h");
      if (typeof rawValue.revision !== "string" || !rawValue.revision.trim()) {
        addErr("INVALID_REVISION", "/revision", "内置示范模板缺少 revision 版本号。");
      } else if (!expectedRev || rawValue.revision !== expectedRev) {
        addErr("REVISION_MISMATCH", "/revision", "该示范模板版本（" + rawValue.revision + "）与本机内置版本（" + (expectedRev || "未知") + "）不一致，已拒绝套用。");
      }
      var sortedB = sortIssues(issues);
      var hasErrB = sortedB.some(function (x) { return x.severity === "error"; });
      if (hasErrB) return { ok: false, plan: null, issues: sortedB };
      return {
        ok: true,
        plan: {
          kind: "study-plan",
          schemaVersion: 1,
          mode: "builtin",
          templateId: "route-b-140h",
          revision: expectedRev
        },
        issues: sortedB
      };
    }

    // Generic PlanV1
    var ROOT_KEYS = [
      "kind", "schemaVersion", "mode", "title", "start", "end",
      "targetMinutes", "bufferMinutes", "tracks", "periods", "rest",
      "tasks", "events", "notebook", "timerMinutes"
    ];
    checkWhitelist(rawValue, ROOT_KEYS, "");

    // title
    var titleRes = cleanSingleLineText(rawValue.title, 1, 60);
    if (!titleRes.ok) addErr("INVALID_TITLE", "/title", "计划名称无效：" + titleRes.error);

    // start / end
    var startValid = isValidIsoDate(rawValue.start);
    var endValid = isValidIsoDate(rawValue.end);
    if (!startValid) addErr("BAD_DATE", "/start", "开始日期无效，应为真实公历日 YYYY-MM-DD。", "fix_date");
    if (!endValid) addErr("BAD_DATE", "/end", "结束日期无效，应为真实公历日 YYYY-MM-DD。", "fix_date");

    var startOrd = startValid ? dateToOrdinal(rawValue.start) : NaN;
    var endOrd = endValid ? dateToOrdinal(rawValue.end) : NaN;
    var days = (startValid && endValid) ? (endOrd - startOrd + 1) : 0;
    if (startValid && endValid && startOrd > endOrd) {
      addErr("BAD_DATE_RANGE", "/end", "结束日期不能早于开始日期。", "fix_date");
    }
    var maxCapMinutes = days > 0 ? days * 1440 : 0;

    // targetMinutes (nullable positive int)
    var targetMinutes = null;
    if (hasOwn(rawValue, "targetMinutes") && rawValue.targetMinutes !== null && rawValue.targetMinutes !== undefined) {
      if (!isSafeInt(rawValue.targetMinutes)) {
        addErr("INVALID_TARGET", "/targetMinutes", "总目标时长必须是整数分钟，或留空。");
      } else if (rawValue.targetMinutes === 0) {
        addErr("ZERO_TARGET", "/targetMinutes", "不设目标请留空（不能填 0）。");
      } else if (rawValue.targetMinutes < 0) {
        addErr("INVALID_TARGET", "/targetMinutes", "总目标时长必须大于 0。");
      } else if (days > 0 && rawValue.targetMinutes > maxCapMinutes) {
        addErr("TARGET_OVER_CAPACITY", "/targetMinutes", "总目标时长超出计划总时间容量（最多 " + maxCapMinutes + " 分钟）。");
      } else {
        targetMinutes = rawValue.targetMinutes;
      }
    }

    // bufferMinutes (default 0)
    var bufferMinutes = 0;
    if (hasOwn(rawValue, "bufferMinutes") && rawValue.bufferMinutes !== undefined) {
      if (!isSafeInt(rawValue.bufferMinutes) || rawValue.bufferMinutes < 0) {
        addErr("INVALID_BUFFER", "/bufferMinutes", "备用时间必须是大于等于 0 的整数分钟。");
      } else if (days > 0 && rawValue.bufferMinutes > maxCapMinutes) {
        addErr("BUFFER_OVER_CAPACITY", "/bufferMinutes", "备用时间超出计划总容量。");
      } else {
        bufferMinutes = rawValue.bufferMinutes;
      }
    }
    if (targetMinutes !== null && days > 0 && (targetMinutes + bufferMinutes) > maxCapMinutes) {
      addErr("TARGET_OVER_CAPACITY", "/bufferMinutes", "总目标时长与备用时间之和超出计划总时间容量。");
    }

    // tracks
    var tracks = [];
    var tracksById = Object.create(null);
    var trackNamesSeen = Object.create(null);
    if (!hasOwn(rawValue, "tracks") || rawValue.tracks === undefined) {
      var defTrack = { id: "c1", name: "学习", targetMinutes: null, color: DEFAULT_TRACK_COLORS[0] };
      tracks.push(defTrack);
      tracksById["c1"] = defTrack;
    } else if (!Array.isArray(rawValue.tracks)) {
      addErr("INVALID_TRACKS", "/tracks", "tracks 必须是数组。");
    } else if (rawValue.tracks.length < 1 || rawValue.tracks.length > 32) {
      addErr("INVALID_TRACKS", "/tracks", "学习方向数量必须在 1 到 32 个之间（当前 " + rawValue.tracks.length + " 个）。");
    } else {
      for (var ti = 0; ti < rawValue.tracks.length; ti++) {
        var trRaw = rawValue.tracks[ti];
        var tPath = "/tracks/" + ti;
        if (!isPlainObject(trRaw)) {
          addErr("INVALID_TRACK", tPath, "第 " + (ti + 1) + " 个方向格式无效。");
          continue;
        }
        checkWhitelist(trRaw, ["id", "name", "targetMinutes", "color"], tPath);
        if (!isValidId(trRaw.id)) {
          addErr("INVALID_ID", tPath + "/id", "方向编号格式无效。");
        } else if (tracksById[trRaw.id]) {
          addErr("DUPLICATE_ID", tPath + "/id", "存在重复的方向编号「" + trRaw.id + "」。", "dedup_id");
        }
        var tn = cleanSingleLineText(trRaw.name, 1, 24);
        if (!tn.ok) {
          addErr("INVALID_NAME", tPath + "/name", "方向名称无效：" + tn.error);
        } else if (trackNamesSeen[tn.value]) {
          addErr("DUPLICATE_NAME", tPath + "/name", "方向名称「" + tn.value + "」重复。");
        } else {
          trackNamesSeen[tn.value] = true;
        }
        var trTarget = null;
        if (hasOwn(trRaw, "targetMinutes") && trRaw.targetMinutes !== null && trRaw.targetMinutes !== undefined) {
          if (!isSafeInt(trRaw.targetMinutes) || trRaw.targetMinutes <= 0) {
            addErr("INVALID_TARGET", tPath + "/targetMinutes", "方向目标时长必须是正整数分钟，或留空。");
          } else if (days > 0 && trRaw.targetMinutes > maxCapMinutes) {
            addErr("TARGET_OVER_CAPACITY", tPath + "/targetMinutes", "方向目标时长超出计划总容量。");
          } else {
            trTarget = trRaw.targetMinutes;
          }
        }
        var trColor = DEFAULT_TRACK_COLORS[ti % DEFAULT_TRACK_COLORS.length];
        if (hasOwn(trRaw, "color") && trRaw.color !== undefined && trRaw.color !== null) {
          if (typeof trRaw.color !== "string" || !COLOR_HEX_RE.test(trRaw.color)) {
            addErr("INVALID_COLOR", tPath + "/color", "方向颜色必须是六位十六进制值（如 #68b0b8）。");
          } else {
            trColor = trRaw.color.toLowerCase();
          }
        }
        if (isValidId(trRaw.id) && !tracksById[trRaw.id] && tn.ok) {
          var trClean = { id: trRaw.id, name: tn.value, targetMinutes: trTarget, color: trColor };
          tracks.push(trClean);
          tracksById[trClean.id] = trClean;
        }
      }
    }

    // rest
    var rest = [];
    if (hasOwn(rawValue, "rest") && rawValue.rest !== undefined) {
      if (!Array.isArray(rawValue.rest)) {
        addErr("INVALID_REST", "/rest", "rest 必须是数组。");
      } else if (rawValue.rest.length > 1000) {
        addErr("TOO_LARGE", "/rest", "休息区间最多允许 1000 条（当前 " + rawValue.rest.length + " 条）。");
      } else {
        var prevRestEndOrd = -Infinity;
        for (var ri = 0; ri < rawValue.rest.length; ri++) {
          var rRaw = rawValue.rest[ri];
          var rPath = "/rest/" + ri;
          if (!isPlainObject(rRaw)) {
            addErr("INVALID_REST", rPath, "第 " + (ri + 1) + " 条休息日格式无效。");
            continue;
          }
          checkWhitelist(rRaw, ["start", "end", "label", "countStudy"], rPath);
          var rsOk = isValidIsoDate(rRaw.start);
          var reOk = isValidIsoDate(rRaw.end);
          if (!rsOk) addErr("BAD_DATE", rPath + "/start", "休息开始日期无效。", "fix_date");
          if (!reOk) addErr("BAD_DATE", rPath + "/end", "休息结束日期无效。", "fix_date");
          var rLabel = "休息";
          if (hasOwn(rRaw, "label") && rRaw.label !== undefined) {
            var lr = cleanSingleLineText(rRaw.label, 1, 24);
            if (!lr.ok) addErr("INVALID_NAME", rPath + "/label", "休息名称无效：" + lr.error);
            else rLabel = lr.value;
          }
          var rCount = true;
          if (hasOwn(rRaw, "countStudy") && rRaw.countStudy !== undefined) {
            if (typeof rRaw.countStudy !== "boolean") {
              addErr("INVALID_TYPE", rPath + "/countStudy", "countStudy 必须是布尔值。");
            } else {
              rCount = rRaw.countStudy;
            }
          }
          if (rsOk && reOk) {
            var rso = dateToOrdinal(rRaw.start);
            var reo = dateToOrdinal(rRaw.end);
            if (rso > reo) {
              addErr("BAD_DATE_RANGE", rPath + "/end", "休息结束日不能早于开始日。");
            } else {
              if (days > 0 && (rso < startOrd || reo > endOrd)) {
                addErr("OUTSIDE", rPath, "休息区间（" + rRaw.start + " 至 " + rRaw.end + "）超出了计划起止日期。", "fix_date");
              }
              if (rso <= prevRestEndOrd) {
                addErr("REST_OVERLAP", rPath, "休息区间必须按开始日升序排列且不能重叠。");
              } else {
                prevRestEndOrd = reo;
              }
              rest.push({ start: rRaw.start, end: rRaw.end, label: rLabel, countStudy: rCount });
            }
          }
        }
      }
    }

    var restIndex = buildRestIndex(rest);

    // periods (empty or omitted => auto weekly)
    var periods = [];
    var periodsById = Object.create(null);
    var isAutoPeriods = true;
    var autoPeriodCount = days > 0 ? Math.ceil(days / 7) : 0;

    if (hasOwn(rawValue, "periods") && rawValue.periods !== undefined) {
      if (!Array.isArray(rawValue.periods)) {
        addErr("INVALID_PERIODS", "/periods", "periods 必须是数组。");
      } else if (rawValue.periods.length > 2000) {
        addErr("TOO_LARGE", "/periods", "自定义阶段最多允许 2000 段（当前 " + rawValue.periods.length + " 段）。");
      } else if (rawValue.periods.length > 0) {
        isAutoPeriods = false;
        var prevEndOrd = null;
        for (var pi = 0; pi < rawValue.periods.length; pi++) {
          var pRaw = rawValue.periods[pi];
          var pPath = "/periods/" + pi;
          if (!isPlainObject(pRaw)) {
            addErr("INVALID_PERIOD", pPath, "第 " + (pi + 1) + " 个阶段格式无效。");
            continue;
          }
          checkWhitelist(pRaw, ["id", "name", "start", "end", "targetMinutes"], pPath);
          if (!isValidId(pRaw.id)) {
            addErr("INVALID_ID", pPath + "/id", "阶段编号格式无效。");
          } else if (pRaw.id.indexOf("auto_") === 0) {
            addErr("RESERVED_ID", pPath + "/id", "自定义阶段编号不能以 auto_ 开头。");
          } else if (periodsById[pRaw.id]) {
            addErr("DUPLICATE_ID", pPath + "/id", "阶段编号「" + pRaw.id + "」重复。", "dedup_id");
          }
          var pn = cleanSingleLineText(pRaw.name, 1, 40);
          if (!pn.ok) addErr("INVALID_NAME", pPath + "/name", "阶段名称无效：" + pn.error);

          var psOk = isValidIsoDate(pRaw.start);
          var peOk = isValidIsoDate(pRaw.end);
          if (!psOk) addErr("BAD_DATE", pPath + "/start", "阶段开始日期无效。", "fix_date");
          if (!peOk) addErr("BAD_DATE", pPath + "/end", "阶段结束日期无效。", "fix_date");

          var pDays = 0;
          var pso = NaN, peo = NaN;
          if (psOk && peOk) {
            pso = dateToOrdinal(pRaw.start);
            peo = dateToOrdinal(pRaw.end);
            if (pso > peo) {
              addErr("BAD_DATE_RANGE", pPath + "/end", "阶段结束日期不能早于开始日期。");
            } else {
              pDays = peo - pso + 1;
              if (days > 0) {
                if (pi === 0 && pso !== startOrd) {
                  addErr("PERIOD_GAP", pPath + "/start", "首段开始日必须等于计划首日（" + rawValue.start + "）。", "fix_period");
                }
                if (prevEndOrd !== null) {
                  if (pso > prevEndOrd + 1) {
                    var gapDate = ordinalToDate(prevEndOrd + 1);
                    addErr("PERIOD_GAP", pPath + "/start", gapDate + " 没有归属阶段。", "fix_period");
                  } else if (pso <= prevEndOrd) {
                    addErr("PERIOD_OVERLAP", pPath + "/start", "阶段「" + (pn.ok ? pn.value : ("第 " + (pi + 1) + " 段")) + "」与上一阶段日期重叠或倒序。", "fix_period");
                  }
                }
                prevEndOrd = peo;
              }
            }
          }

          var pTarget = null;
          if (hasOwn(pRaw, "targetMinutes") && pRaw.targetMinutes !== null && pRaw.targetMinutes !== undefined) {
            if (!isSafeInt(pRaw.targetMinutes) || pRaw.targetMinutes <= 0) {
              addErr("INVALID_TARGET", pPath + "/targetMinutes", "阶段目标时长必须是正整数分钟，或留空。");
            } else if (pDays > 0) {
              var pNonCountable = restIndex.countNonCountableDays(pso, peo);
              var pCountableDays = pDays - pNonCountable;
              if (pCountableDays <= 0) {
                addErr("TARGET_OVER_CAPACITY", pPath + "/targetMinutes", "纯休息且不计时的阶段目标时长必须留空。");
              } else if (pRaw.targetMinutes > pCountableDays * 1440) {
                addErr("TARGET_OVER_CAPACITY", pPath + "/targetMinutes", "阶段目标时长超出该阶段可计入天数容量（最多 " + (pCountableDays * 1440) + " 分钟）。");
              } else {
                pTarget = pRaw.targetMinutes;
              }
            }
          }

          if (isValidId(pRaw.id) && pRaw.id.indexOf("auto_") !== 0 && !periodsById[pRaw.id] && pn.ok && psOk && peOk && pso <= peo) {
            var pClean = { id: pRaw.id, name: pn.value, start: pRaw.start, end: pRaw.end, targetMinutes: pTarget };
            periods.push(pClean);
            periodsById[pClean.id] = pClean;
          }
        }
        if (days > 0 && prevEndOrd !== null && prevEndOrd !== endOrd) {
          if (prevEndOrd < endOrd) {
            var tailGap = ordinalToDate(prevEndOrd + 1);
            addErr("PERIOD_GAP", "/periods/" + (rawValue.periods.length - 1) + "/end", tailGap + " 没有归属阶段（末段结束日须等于计划末日 " + rawValue.end + "）。", "fix_period");
          } else {
            addErr("OUTSIDE", "/periods/" + (rawValue.periods.length - 1) + "/end", "末段结束日期超出了计划末日。", "fix_period");
          }
        }
      }
    }

    function resolvePeriodIdForDate(iso) {
      if (days <= 0) return null;
      var o = dateToOrdinal(iso);
      if (!isSafeInt(o) || o < startOrd || o > endOrd) return null;
      if (isAutoPeriods) {
        return "auto_" + (Math.floor((o - startOrd) / 7) + 1);
      }
      for (var i = 0; i < periods.length; i++) {
        if (iso >= periods[i].start && iso <= periods[i].end) return periods[i].id;
      }
      return null;
    }

    function getPeriodBounds(pid) {
      if (isAutoPeriods) {
        var am = /^auto_([1-9]\d*)$/.exec(pid);
        if (!am) return null;
        var idx = parseInt(am[1], 10);
        if (idx < 1 || idx > autoPeriodCount) return null;
        var sOrd = startOrd + (idx - 1) * 7;
        var eOrd = Math.min(sOrd + 6, endOrd);
        return { id: pid, startOrd: sOrd, endOrd: eOrd };
      }
      var p = periodsById[pid];
      if (!p) return null;
      return { id: pid, startOrd: dateToOrdinal(p.start), endOrd: dateToOrdinal(p.end) };
    }

    // tasks (required array, 0..2000)
    var tasks = [];
    var tasksById = Object.create(null);
    var allDaysRest = days > 0 && restIndex.countRestDays(startOrd, endOrd) === days;
    if (!hasOwn(rawValue, "tasks") || !Array.isArray(rawValue.tasks)) {
      addErr("INVALID_TASKS", "/tasks", "tasks 必须是数组。");
    } else if (rawValue.tasks.length > 2000) {
      addErr("TOO_LARGE", "/tasks", "清单太长，请分批整理。单次最多 2000 项（当前 " + rawValue.tasks.length + " 项）。", "trim");
    } else {
      for (var ki = 0; ki < rawValue.tasks.length; ki++) {
        var tkRaw = rawValue.tasks[ki];
        var kPath = "/tasks/" + ki;
        if (!isPlainObject(tkRaw)) {
          addErr("INVALID_TASK", kPath, "第 " + (ki + 1) + " 项任务格式无效。");
          continue;
        }
        checkWhitelist(tkRaw, ["id", "title", "trackId", "required", "periodId", "due", "estimateMinutes"], kPath);
        if (!isValidId(tkRaw.id)) {
          addErr("INVALID_ID", kPath + "/id", "第 " + (ki + 1) + " 项任务编号格式无效。");
        } else if (tasksById[tkRaw.id]) {
          addErr("DUPLICATE_ID", kPath + "/id", "第 " + (ki + 1) + " 项任务编号「" + tkRaw.id + "」重复。", "dedup_id");
        }
        var tkTitle = cleanSingleLineText(tkRaw.title, 1, 160);
        if (!tkTitle.ok) addErr("INVALID_TITLE", kPath + "/title", "第 " + (ki + 1) + " 项任务名称无效：" + tkTitle.error);

        var tkTrackId = "";
        if (!hasOwn(tkRaw, "trackId") || tkRaw.trackId === undefined || tkRaw.trackId === null || tkRaw.trackId === "") {
          if (tracks.length === 1) {
            tkTrackId = tracks[0].id;
          } else {
            addErr("BAD_REF", kPath + "/trackId", "第 " + (ki + 1) + " 项还没有选择学习方向。", "pick_track");
          }
        } else if (typeof tkRaw.trackId !== "string" || !tracksById[tkRaw.trackId]) {
          addErr("BAD_REF", kPath + "/trackId", "第 " + (ki + 1) + " 项的分类找不到了。", "pick_track");
        } else {
          tkTrackId = tkRaw.trackId;
        }

        var tkReq = false;
        if (hasOwn(tkRaw, "required") && tkRaw.required !== undefined) {
          if (typeof tkRaw.required !== "boolean") {
            addErr("INVALID_TYPE", kPath + "/required", "第 " + (ki + 1) + " 项的 required 必须是布尔值。");
          } else {
            tkReq = tkRaw.required;
          }
        }

        var tkPeriodId = null;
        if (hasOwn(tkRaw, "periodId") && tkRaw.periodId !== undefined && tkRaw.periodId !== null) {
          if (typeof tkRaw.periodId !== "string" || !getPeriodBounds(tkRaw.periodId)) {
            addErr("BAD_REF", kPath + "/periodId", "第 " + (ki + 1) + " 项指向的阶段不存在。", "pick_period");
          } else {
            tkPeriodId = tkRaw.periodId;
          }
        }

        var tkDue = null;
        if (hasOwn(tkRaw, "due") && tkRaw.due !== undefined && tkRaw.due !== null) {
          if (!isValidIsoDate(tkRaw.due)) {
            addErr("BAD_DATE", kPath + "/due", "第 " + (ki + 1) + " 项的截止日期「" + tkRaw.due + "」不存在。", "fix_date");
          } else if (days > 0) {
            var dueOrd = dateToOrdinal(tkRaw.due);
            if (dueOrd < startOrd) {
              addErr("OUTSIDE", kPath + "/due", "第 " + (ki + 1) + " 项的截止日早于计划开始日。", "extend_start");
            } else if (dueOrd > endOrd) {
              addErr("OUTSIDE", kPath + "/due", "第 " + (ki + 1) + " 项的截止日在计划结束后。", "extend_end");
            } else {
              tkDue = tkRaw.due;
              var duePeriod = resolvePeriodIdForDate(tkDue);
              if (tkPeriodId && duePeriod && tkPeriodId !== duePeriod) {
                addErr("PERIOD_MISMATCH", kPath + "/due", "第 " + (ki + 1) + " 项的截止日与所选阶段不一致。", "fix_period");
              }
            }
          }
        }

        // Spec 2.3: required task on rest day / all-rest period / all-rest plan blocks creation
        if (tkReq && days > 0) {
          if (tkDue && restIndex.findAtDate(tkDue)) {
            addErr("REQUIRED_ON_REST", kPath + "/due", "第 " + (ki + 1) + " 项必做任务的截止日落在休息日，请改期或取消必做。", "fix_required_rest");
          } else if (tkPeriodId) {
            var pb = getPeriodBounds(tkPeriodId);
            if (pb && restIndex.countRestDays(pb.startOrd, pb.endOrd) === (pb.endOrd - pb.startOrd + 1)) {
              addErr("REQUIRED_ON_REST", kPath + "/periodId", "第 " + (ki + 1) + " 项必做任务所属阶段全是休息日，请改阶段或取消必做。", "fix_required_rest");
            }
          } else if (!tkDue && !tkPeriodId && allDaysRest) {
            addErr("REQUIRED_ON_REST", kPath + "/required", "整个计划全部是休息日，不能保留必做任务，请调整休息日或取消必做。", "fix_required_rest");
          }
        }

        var tkEst = null;
        if (hasOwn(tkRaw, "estimateMinutes") && tkRaw.estimateMinutes !== undefined && tkRaw.estimateMinutes !== null) {
          if (!isSafeInt(tkRaw.estimateMinutes) || tkRaw.estimateMinutes <= 0) {
            addErr("INVALID_ESTIMATE", kPath + "/estimateMinutes", "第 " + (ki + 1) + " 项预计时长必须是正整数分钟，或留空。");
          } else if (days > 0 && tkRaw.estimateMinutes > maxCapMinutes) {
            addErr("TARGET_OVER_CAPACITY", kPath + "/estimateMinutes", "第 " + (ki + 1) + " 项预计时长超出计划总容量。");
          } else {
            tkEst = tkRaw.estimateMinutes;
          }
        }

        if (isValidId(tkRaw.id) && !tasksById[tkRaw.id] && tkTitle.ok && tkTrackId) {
          var tkClean = {
            id: tkRaw.id,
            title: tkTitle.value,
            trackId: tkTrackId,
            required: tkReq,
            periodId: tkPeriodId,
            due: tkDue,
            estimateMinutes: tkEst
          };
          tasks.push(tkClean);
          tasksById[tkClean.id] = tkClean;
        }
      }
    }

    // events
    var events = [];
    var eventsById = Object.create(null);
    if (hasOwn(rawValue, "events") && rawValue.events !== undefined) {
      if (!Array.isArray(rawValue.events)) {
        addErr("INVALID_EVENTS", "/events", "events 必须是数组。");
      } else if (rawValue.events.length > 500) {
        addErr("TOO_LARGE", "/events", "考试与节点最多允许 500 项（当前 " + rawValue.events.length + " 项）。");
      } else {
        for (var ei = 0; ei < rawValue.events.length; ei++) {
          var evRaw = rawValue.events[ei];
          var ePath = "/events/" + ei;
          if (!isPlainObject(evRaw)) {
            addErr("INVALID_EVENT", ePath, "第 " + (ei + 1) + " 个考试/节点格式无效。");
            continue;
          }
          checkWhitelist(evRaw, ["id", "type", "title", "date", "trackId", "limitMinutes", "maxScore"], ePath);
          if (!isValidId(evRaw.id)) {
            addErr("INVALID_ID", ePath + "/id", "考试/节点编号格式无效。");
          } else if (eventsById[evRaw.id]) {
            addErr("DUPLICATE_ID", ePath + "/id", "存在重复的考试/节点编号「" + evRaw.id + "」。", "dedup_id");
          }
          var evType = evRaw.type;
          if (evType !== "exam" && evType !== "milestone") {
            addErr("INVALID_TYPE", ePath + "/type", "事件类型必须为 exam 或 milestone。");
          }
          var evTitle = cleanSingleLineText(evRaw.title, 1, 80);
          if (!evTitle.ok) addErr("INVALID_TITLE", ePath + "/title", "考试/节点名称无效：" + evTitle.error);

          var evDateOk = isValidIsoDate(evRaw.date);
          if (!evDateOk) {
            addErr("BAD_DATE", ePath + "/date", "考试/节点日期无效。", "fix_date");
          } else if (days > 0) {
            var evOrd = dateToOrdinal(evRaw.date);
            if (evOrd < startOrd || evOrd > endOrd) {
              addErr("OUTSIDE", ePath + "/date", "「" + (evTitle.ok ? evTitle.value : ("第 " + (ei + 1) + " 项")) + "」的日期超出计划范围。", "fix_date");
            } else if (restIndex.findAtOrd(evOrd)) {
              addWarn("EVENT_ON_REST", ePath + "/date", "「" + (evTitle.ok ? evTitle.value : "") + "」与休息日重合，已保留该日期。");
            }
          }

          var evTrackId = null;
          if (hasOwn(evRaw, "trackId") && evRaw.trackId !== undefined && evRaw.trackId !== null) {
            if (typeof evRaw.trackId !== "string" || !tracksById[evRaw.trackId]) {
              addErr("BAD_REF", ePath + "/trackId", "考试/节点指向的方向不存在。", "pick_track");
            } else {
              evTrackId = evRaw.trackId;
            }
          }

          var evLimit = null;
          var evMaxScore = null;
          if (evType === "milestone") {
            if (hasOwn(evRaw, "limitMinutes") && evRaw.limitMinutes !== null && evRaw.limitMinutes !== undefined) {
              addErr("INVALID_FIELD", ePath + "/limitMinutes", "里程碑节点不支持设置限时。");
            }
            if (hasOwn(evRaw, "maxScore") && evRaw.maxScore !== null && evRaw.maxScore !== undefined) {
              addErr("INVALID_FIELD", ePath + "/maxScore", "里程碑节点不支持设置满分。");
            }
          } else if (evType === "exam") {
            if (hasOwn(evRaw, "limitMinutes") && evRaw.limitMinutes !== null && evRaw.limitMinutes !== undefined) {
              if (!isSafeInt(evRaw.limitMinutes) || evRaw.limitMinutes < 1 || evRaw.limitMinutes > 1440) {
                addErr("INVALID_LIMIT", ePath + "/limitMinutes", "考试限时须为 1–1440 的整数分钟。");
              } else {
                evLimit = evRaw.limitMinutes;
              }
            }
            if (hasOwn(evRaw, "maxScore") && evRaw.maxScore !== null && evRaw.maxScore !== undefined) {
              if (typeof evRaw.maxScore !== "number" || !Number.isFinite(evRaw.maxScore) || evRaw.maxScore <= 0 || evRaw.maxScore > 10000) {
                addErr("INVALID_SCORE", ePath + "/maxScore", "满分须大于 0 且不超过 10000。");
              } else {
                var scaled = Math.round(evRaw.maxScore * 100);
                if (Math.abs(evRaw.maxScore * 100 - scaled) > 1e-6) {
                  addErr("INVALID_SCORE", ePath + "/maxScore", "满分最多保留两位小数。");
                } else {
                  evMaxScore = scaled / 100;
                }
              }
            }
          }

          if (isValidId(evRaw.id) && !eventsById[evRaw.id] && (evType === "exam" || evType === "milestone") && evTitle.ok && evDateOk) {
            var evClean = {
              id: evRaw.id,
              type: evType,
              title: evTitle.value,
              date: evRaw.date,
              trackId: evTrackId
            };
            if (evType === "exam") {
              evClean.limitMinutes = evLimit;
              evClean.maxScore = evMaxScore;
            }
            events.push(evClean);
            eventsById[evClean.id] = evClean;
          }
        }
      }
    }

    // notebook
    var notebook = { enabled: false, topics: [] };
    if (hasOwn(rawValue, "notebook") && rawValue.notebook !== undefined) {
      if (!isPlainObject(rawValue.notebook)) {
        addErr("INVALID_NOTEBOOK", "/notebook", "notebook 必须是对象。");
      } else {
        checkWhitelist(rawValue.notebook, ["enabled", "topics"], "/notebook");
        var nbEnabled = false;
        if (hasOwn(rawValue.notebook, "enabled") && rawValue.notebook.enabled !== undefined) {
          if (typeof rawValue.notebook.enabled !== "boolean") {
            addErr("INVALID_TYPE", "/notebook/enabled", "notebook.enabled 必须是布尔值。");
          } else {
            nbEnabled = rawValue.notebook.enabled;
          }
        }
        var nbTopics = [];
        var nbTopicsById = Object.create(null);
        var nbTopicNames = Object.create(null);
        if (hasOwn(rawValue.notebook, "topics") && rawValue.notebook.topics !== undefined) {
          if (!Array.isArray(rawValue.notebook.topics)) {
            addErr("INVALID_TOPICS", "/notebook/topics", "notebook.topics 必须是数组。");
          } else if (rawValue.notebook.topics.length > 100) {
            addErr("TOO_LARGE", "/notebook/topics", "错题分类最多允许 100 项。");
          } else {
            for (var nbi = 0; nbi < rawValue.notebook.topics.length; nbi++) {
              var nbt = rawValue.notebook.topics[nbi];
              var nbPath = "/notebook/topics/" + nbi;
              if (!isPlainObject(nbt)) {
                addErr("INVALID_TOPIC", nbPath, "第 " + (nbi + 1) + " 个错题分类格式无效。");
                continue;
              }
              checkWhitelist(nbt, ["id", "name"], nbPath);
              if (!isValidId(nbt.id)) addErr("INVALID_ID", nbPath + "/id", "错题分类编号格式无效。");
              else if (nbTopicsById[nbt.id]) addErr("DUPLICATE_ID", nbPath + "/id", "错题分类编号重复。");
              var nbn = cleanSingleLineText(nbt.name, 1, 32);
              if (!nbn.ok) addErr("INVALID_NAME", nbPath + "/name", "错题分类名称无效：" + nbn.error);
              else if (nbTopicNames[nbn.value]) addErr("DUPLICATE_NAME", nbPath + "/name", "错题分类「" + nbn.value + "」重复。");
              else nbTopicNames[nbn.value] = true;
              if (isValidId(nbt.id) && !nbTopicsById[nbt.id] && nbn.ok) {
                var tc = { id: nbt.id, name: nbn.value };
                nbTopics.push(tc);
                nbTopicsById[tc.id] = tc;
              }
            }
          }
        }
        if (!nbEnabled && nbTopics.length > 0) {
          addErr("NOTEBOOK_DISABLED_WITH_TOPICS", "/notebook/enabled", "已配置错题分类但错题本处于关闭状态，请开启错题本或移除分类。", "enable_notebook");
        }
        notebook = { enabled: nbEnabled, topics: nbTopics };
      }
    }

    // timerMinutes
    var timerMinutes = [25, 50];
    if (hasOwn(rawValue, "timerMinutes") && rawValue.timerMinutes !== undefined) {
      if (!Array.isArray(rawValue.timerMinutes)) {
        addErr("INVALID_TIMER", "/timerMinutes", "timerMinutes 必须是数组。");
      } else if (rawValue.timerMinutes.length > 8) {
        addErr("TOO_LARGE", "/timerMinutes", "计时预设最多允许 8 项。");
      } else {
        var tmOut = [];
        var tmSeen = Object.create(null);
        for (var tmi = 0; tmi < rawValue.timerMinutes.length; tmi++) {
          var mv = rawValue.timerMinutes[tmi];
          if (!isSafeInt(mv) || mv < 1 || mv > 1440) {
            addErr("INVALID_TIMER", "/timerMinutes/" + tmi, "计时预设必须是 1–1440 的整数分钟。");
          } else if (tmSeen[mv]) {
            addErr("DUPLICATE_TIMER", "/timerMinutes/" + tmi, "计时预设 " + mv + " 分钟重复。");
          } else {
            tmSeen[mv] = true;
            tmOut.push(mv);
          }
        }
        timerMinutes = tmOut;
      }
    }

    // Target derivation & cross-dimension consistency (Spec 2.3)
    var tracksWithTarget = tracks.filter(function (t) { return t.targetMinutes !== null; });
    var allTracksHaveTarget = tracks.length > 0 && tracksWithTarget.length === tracks.length;
    var tracksTargetSum = tracksWithTarget.reduce(function (acc, t) { return acc + t.targetMinutes; }, 0);

    var periodsWithTarget = periods.filter(function (p) { return p.targetMinutes !== null; });
    var allPeriodsHaveTarget = !isAutoPeriods && periods.length > 0 && periodsWithTarget.length === periods.length;
    var periodsTargetSum = periodsWithTarget.reduce(function (acc, p) { return acc + p.targetMinutes; }, 0);

    var effectiveTarget = targetMinutes;
    if (effectiveTarget === null) {
      if (allTracksHaveTarget) effectiveTarget = tracksTargetSum;
      else if (allPeriodsHaveTarget) effectiveTarget = periodsTargetSum;
    }

    if (effectiveTarget !== null) {
      if (allTracksHaveTarget && tracksTargetSum !== effectiveTarget) {
        var diffT = tracksTargetSum - effectiveTarget;
        addErr("TARGET_SUM", "/targetMinutes",
          "分类合计 " + formatMinutesZh(tracksTargetSum) + "，比总目标" + (diffT > 0 ? "多 " : "少 ") + formatMinutesZh(Math.abs(diffT)) + "。",
          "sync_target_from_tracks");
      } else if (!allTracksHaveTarget && tracksWithTarget.length > 0 && tracksTargetSum > effectiveTarget) {
        addErr("TARGET_SUM", "/tracks",
          "已填分类目标合计 " + formatMinutesZh(tracksTargetSum) + "，超出了总目标 " + formatMinutesZh(effectiveTarget) + "。",
          "sync_target_from_tracks");
      }

      if (allPeriodsHaveTarget && periodsTargetSum !== effectiveTarget) {
        var diffP = periodsTargetSum - effectiveTarget;
        addErr("TARGET_SUM", "/periods",
          "阶段目标合计 " + formatMinutesZh(periodsTargetSum) + "，比总目标" + (diffP > 0 ? "多 " : "少 ") + formatMinutesZh(Math.abs(diffP)) + "。",
          "sync_target_from_periods");
      } else if (!allPeriodsHaveTarget && periodsWithTarget.length > 0 && periodsTargetSum > effectiveTarget) {
        addErr("TARGET_SUM", "/periods",
          "已填阶段目标合计 " + formatMinutesZh(periodsTargetSum) + "，超出了总目标 " + formatMinutesZh(effectiveTarget) + "。",
          "sync_target_from_periods");
      }

      if (days > 0) {
        var countableDays = days - restIndex.countNonCountableDays(startOrd, endOrd);
        if (countableDays <= 0) {
          addErr("TARGET_OVER_CAPACITY", "/targetMinutes", "所有日期均设置为不计入学习时长，不能设置正的学习目标。");
        } else if (effectiveTarget > countableDays * 1440) {
          addErr("TARGET_OVER_CAPACITY", "/targetMinutes", "总目标时长超出了可计入学习天数的上限（最多 " + (countableDays * 1440) + " 分钟）。");
        }
      }
    }

    var sorted = sortIssues(issues);
    var hasErrors = sorted.some(function (x) { return x.severity === "error"; });
    if (hasErrors) {
      return { ok: false, plan: null, issues: sorted };
    }

    // Build clean canonical PlanV1 object
    var cleanPlan = {
      kind: "study-plan",
      schemaVersion: 1,
      mode: "generic",
      title: titleRes.value,
      start: rawValue.start,
      end: rawValue.end,
      targetMinutes: targetMinutes,
      bufferMinutes: bufferMinutes,
      tracks: tracks.map(function (t) {
        var o = { id: t.id, name: t.name, color: t.color };
        if (t.targetMinutes !== null) o.targetMinutes = t.targetMinutes;
        return o;
      }),
      periods: periods.map(function (p) {
        var o = { id: p.id, name: p.name, start: p.start, end: p.end };
        if (p.targetMinutes !== null) o.targetMinutes = p.targetMinutes;
        return o;
      }),
      rest: rest.map(function (r) {
        return { start: r.start, end: r.end, label: r.label, countStudy: r.countStudy };
      }),
      tasks: tasks.map(function (t) {
        var o = { id: t.id, title: t.title, trackId: t.trackId, required: t.required };
        if (t.periodId !== null) o.periodId = t.periodId;
        if (t.due !== null) o.due = t.due;
        if (t.estimateMinutes !== null) o.estimateMinutes = t.estimateMinutes;
        return o;
      }),
      events: events.map(function (e) {
        var o = { id: e.id, type: e.type, title: e.title, date: e.date };
        if (e.trackId !== null) o.trackId = e.trackId;
        if (e.type === "exam") {
          if (e.limitMinutes !== null) o.limitMinutes = e.limitMinutes;
          if (e.maxScore !== null) o.maxScore = e.maxScore;
        }
        return o;
      }),
      notebook: {
        enabled: notebook.enabled,
        topics: notebook.topics.map(function (tp) { return { id: tp.id, name: tp.name }; })
      },
      timerMinutes: timerMinutes.slice()
    };

    var compactBytes = utf8ByteLength(JSON.stringify(cleanPlan));
    if (compactBytes > MAX_TEMPLATE_BYTES) {
      return {
        ok: false,
        plan: null,
        issues: sortIssues(sorted.concat([makeIssue("error", "TOO_LARGE", "", null, "规范化后的计划大小超过 512 KiB 上限。", "trim")]))
      };
    }

    return { ok: true, plan: cleanPlan, issues: sorted };
  }

  /* ---------- Compile Generic Plan & Route B Plan ---------- */

  function compilePlan(validatedPlan, hostPermissions) {
    if (!validatedPlan || validatedPlan.kind !== "study-plan" || validatedPlan.schemaVersion !== 1) {
      throw new Error("compilePlan 需要通过校验的 PlanV1 对象");
    }
    if (validatedPlan.mode === "builtin") {
      var rawB = getBuiltinRouteB();
      if (!rawB) throw new Error("本机未加载内置示范模板 route-b-140h");
      return compileRouteB(rawB, hostPermissions);
    }

    var perms = hostPermissions || {};
    var def = validatedPlan;
    var startOrd = dateToOrdinal(def.start);
    var endOrd = dateToOrdinal(def.end);
    var days = endOrd - startOrd + 1;

    var tracks = (def.tracks || []).map(function (t, idx) {
      return {
        id: t.id,
        name: t.name,
        short: t.name,
        targetMinutes: isSafeInt(t.targetMinutes) ? t.targetMinutes : null,
        color: t.color || DEFAULT_TRACK_COLORS[idx % DEFAULT_TRACK_COLORS.length],
        order: idx
      };
    });
    var tracksById = Object.create(null);
    tracks.forEach(function (t) { tracksById[t.id] = t; });

    var isAutoPeriods = !def.periods || def.periods.length === 0;
    var customPeriods = isAutoPeriods ? [] : def.periods.map(function (p, idx) {
      var sOrd = dateToOrdinal(p.start);
      var eOrd = dateToOrdinal(p.end);
      return {
        id: p.id,
        index: idx + 1,
        name: p.name,
        start: p.start,
        end: p.end,
        startOrd: sOrd,
        endOrd: eOrd,
        days: eOrd - sOrd + 1,
        targetMinutes: isSafeInt(p.targetMinutes) ? p.targetMinutes : null
      };
    });
    var periodCount = isAutoPeriods ? Math.ceil(days / 7) : customPeriods.length;
    var periodsById = Object.create(null);
    customPeriods.forEach(function (p) { periodsById[p.id] = p; });

    function getPeriodByIndex(oneBasedIdx) {
      if (!isSafeInt(oneBasedIdx) || oneBasedIdx < 1 || oneBasedIdx > periodCount) return null;
      if (!isAutoPeriods) return customPeriods[oneBasedIdx - 1];
      var sOrd = startOrd + (oneBasedIdx - 1) * 7;
      var eOrd = Math.min(sOrd + 6, endOrd);
      return {
        id: "auto_" + oneBasedIdx,
        index: oneBasedIdx,
        name: "第 " + oneBasedIdx + " 周",
        start: ordinalToDate(sOrd),
        end: ordinalToDate(eOrd),
        startOrd: sOrd,
        endOrd: eOrd,
        days: eOrd - sOrd + 1,
        targetMinutes: null
      };
    }

    function getPeriodById(pid) {
      if (typeof pid !== "string") return null;
      if (!isAutoPeriods) return periodsById[pid] || null;
      var m = /^auto_([1-9]\d*)$/.exec(pid);
      if (!m) return null;
      return getPeriodByIndex(parseInt(m[1], 10));
    }

    function periodAt(iso) {
      var o = dateToOrdinal(iso);
      if (!isSafeInt(o) || o < startOrd || o > endOrd) return null;
      if (isAutoPeriods) {
        return getPeriodByIndex(Math.floor((o - startOrd) / 7) + 1);
      }
      // Binary search custom periods
      var lo = 0, hi = customPeriods.length - 1;
      while (lo <= hi) {
        var mid = (lo + hi) >> 1;
        var p = customPeriods[mid];
        if (o < p.startOrd) hi = mid - 1;
        else if (o > p.endOrd) lo = mid + 1;
        else return p;
      }
      return null;
    }

    function displayPeriod(iso) {
      var p = periodAt(iso);
      if (p) return { inPlan: true, status: "active", period: p };
      var o = dateToOrdinal(iso);
      if (!isSafeInt(o) || o < startOrd) {
        return { inPlan: false, status: "before", period: getPeriodByIndex(1) };
      }
      return { inPlan: false, status: "after", period: getPeriodByIndex(periodCount) };
    }

    var restIndex = buildRestIndex(def.rest || []);

    // Target derivation
    var targetSource = "none";
    var effectiveTargetMinutes = null;
    if (isSafeInt(def.targetMinutes)) {
      effectiveTargetMinutes = def.targetMinutes;
      targetSource = "explicit";
    } else if (tracks.length > 0 && tracks.every(function (t) { return t.targetMinutes !== null; })) {
      effectiveTargetMinutes = tracks.reduce(function (a, t) { return a + t.targetMinutes; }, 0);
      targetSource = "tracks";
    } else if (!isAutoPeriods && customPeriods.length > 0 && customPeriods.every(function (p) { return p.targetMinutes !== null; })) {
      effectiveTargetMinutes = customPeriods.reduce(function (a, p) { return a + p.targetMinutes; }, 0);
      targetSource = "periods";
    }

    var bufferMinutes = isSafeInt(def.bufferMinutes) ? def.bufferMinutes : 0;

    // Tasks indexing
    var tasks = [];
    var tasksById = Object.create(null);
    var tasksByPeriod = Object.create(null);
    var anytimeTasks = [];

    (def.tasks || []).forEach(function (t, idx) {
      var effPeriodId = t.periodId || (t.due ? (periodAt(t.due) ? periodAt(t.due).id : null) : null);
      var item = {
        id: t.id,
        title: t.title,
        trackId: t.trackId,
        required: !!t.required,
        periodId: t.periodId || null,
        effectivePeriodId: effPeriodId,
        due: t.due || null,
        dueOrd: t.due ? dateToOrdinal(t.due) : null,
        estimateMinutes: isSafeInt(t.estimateMinutes) ? t.estimateMinutes : null,
        order: idx
      };
      tasks.push(item);
      tasksById[item.id] = item;
      if (effPeriodId) {
        if (!tasksByPeriod[effPeriodId]) tasksByPeriod[effPeriodId] = [];
        tasksByPeriod[effPeriodId].push(item);
      } else {
        anytimeTasks.push(item);
      }
    });

    // Events indexing (sorted by date, then original order)
    var events = (def.events || []).map(function (e, idx) {
      return {
        id: e.id,
        type: e.type,
        title: e.title,
        date: e.date,
        dateOrd: dateToOrdinal(e.date),
        trackId: e.trackId || null,
        limitMinutes: e.type === "exam" && isSafeInt(e.limitMinutes) ? e.limitMinutes : null,
        maxScore: e.type === "exam" && typeof e.maxScore === "number" ? e.maxScore : null,
        order: idx
      };
    }).sort(function (a, b) {
      if (a.dateOrd !== b.dateOrd) return a.dateOrd - b.dateOrd;
      return a.order - b.order;
    });

    var eventsById = Object.create(null);
    var eventsByDate = Object.create(null);
    var exams = [];
    var milestones = [];
    events.forEach(function (ev) {
      eventsById[ev.id] = ev;
      if (!eventsByDate[ev.date]) eventsByDate[ev.date] = [];
      eventsByDate[ev.date].push(ev);
      if (ev.type === "exam") exams.push(ev);
      else milestones.push(ev);
    });

    var notebookTopics = (def.notebook && Array.isArray(def.notebook.topics))
      ? def.notebook.topics.map(function (tp, idx) { return { id: tp.id, name: tp.name, order: idx }; })
      : [];
    var topicsById = Object.create(null);
    notebookTopics.forEach(function (tp) { topicsById[tp.id] = tp; });
    var notebook = {
      enabled: !!(def.notebook && def.notebook.enabled),
      topics: notebookTopics,
      topicsById: topicsById
    };

    var hasExams = exams.length > 0;
    var hasMilestones = milestones.length > 0;
    var hasNotebook = notebook.enabled;
    var hasEventsView = hasExams || hasMilestones || hasNotebook;

    var eventsTabLabel = "复习";
    var eventsMobileLabel = "复习";
    if (hasExams && hasMilestones) {
      eventsTabLabel = "考试与节点";
      eventsMobileLabel = "节点";
    } else if (hasExams) {
      eventsTabLabel = hasNotebook ? "考试与错题" : "考试";
      eventsMobileLabel = "考试";
    } else if (hasMilestones) {
      eventsTabLabel = hasNotebook ? "节点与错题" : "节点";
      eventsMobileLabel = "节点";
    } else if (hasNotebook) {
      eventsTabLabel = "错题本";
      eventsMobileLabel = "错题";
    }

    var visibleViews = ["today", "schedule"];
    if (hasEventsView) visibleViews.push("exams");
    visibleViews.push("feishu");

    var capabilities = {
      isRouteB: false,
      isLegacy: false,
      hasTarget: effectiveTargetMinutes !== null,
      hasBuffer: bufferMinutes > 0,
      hasExams: hasExams,
      hasMilestones: hasMilestones,
      hasNotebook: hasNotebook,
      hasEventsView: hasEventsView,
      hasV2View: false,
      hasRoadmapView: false,
      hasD1Gates: false,
      hasIronLaw: false,
      hasFourStateTasks: false,
      hasTopicsArchive: false,
      hasPrivateFeishuSync: false,
      hasPersonalReport: false,
      hasTeamTableWrite: false,
      canTeamShare: true,
      quick25Min: true,
      canEditPlan: !perms.readOnlyPreview
    };

    return {
      mode: "generic",
      profile: "generic",
      title: def.title,
      definition: def,
      start: def.start,
      end: def.end,
      startOrd: startOrd,
      endOrd: endOrd,
      days: days,
      effectiveTargetMinutes: effectiveTargetMinutes,
      targetSource: targetSource,
      bufferMinutes: bufferMinutes,
      tracks: tracks,
      tracksById: tracksById,
      isAutoPeriods: isAutoPeriods,
      periodCount: periodCount,
      periods: customPeriods,
      getPeriodByIndex: getPeriodByIndex,
      getPeriodById: getPeriodById,
      periodAt: periodAt,
      displayPeriod: displayPeriod,
      restIndex: restIndex,
      tasks: tasks,
      tasksById: tasksById,
      tasksByPeriod: tasksByPeriod,
      anytimeTasks: anytimeTasks,
      events: events,
      eventsById: eventsById,
      eventsByDate: eventsByDate,
      exams: exams,
      milestones: milestones,
      notebook: notebook,
      timerMinutes: Array.isArray(def.timerMinutes) ? def.timerMinutes.slice() : [25, 50],
      eventsTabLabel: eventsTabLabel,
      eventsMobileLabel: eventsMobileLabel,
      capabilities: capabilities,
      visibleViews: visibleViews
    };
  }

  function compileRouteB(rawDef, hostPermissions) {
    var def = rawDef || getBuiltinRouteB();
    if (!def) throw new Error("未找到内置示范模板 route-b-140h");
    var perms = hostPermissions || {};
    var isLegacy = !!perms.isLegacy;
    var start = (def.meta && (def.meta.winterStart || def.meta.startDate)) || "2027-01-10";
    var end = (def.meta && (def.meta.winterEnd || def.meta.endDate)) || "2027-02-28";
    var startOrd = dateToOrdinal(start);
    var endOrd = dateToOrdinal(end);
    var days = endOrd - startOrd + 1;

    var tracksById = Object.create(null);
    (def.tracks || []).forEach(function (t) { tracksById[t.id] = t; });

    var weeksById = Object.create(null);
    var tasks = [];
    var tasksById = Object.create(null);
    (def.weeks || []).forEach(function (w) {
      weeksById[w.id] = w;
      (w.tasks || []).forEach(function (t) {
        var flat = Object.assign({}, t, { weekId: w.id });
        tasks.push(flat);
        tasksById[t.id] = flat;
      });
    });

    var examsById = Object.create(null);
    var eventsByDate = Object.create(null);
    (def.exams || []).forEach(function (ex) {
      examsById[ex.id] = ex;
      if (ex.targetDate) {
        if (!eventsByDate[ex.targetDate]) eventsByDate[ex.targetDate] = [];
        eventsByDate[ex.targetDate].push(ex);
      }
    });

    function periodAt(iso) {
      if (!isValidIsoDate(iso)) return null;
      for (var i = 0; i < def.weeks.length; i++) {
        var w = def.weeks[i];
        if (iso >= w.startDate && iso <= w.endDate) return w;
      }
      return null;
    }

    function displayPeriod(iso) {
      var w = periodAt(iso);
      if (w) return { inPlan: true, status: "active", period: w };
      if (!isValidIsoDate(iso) || iso < def.weeks[0].startDate) {
        return { inPlan: false, status: "before", period: def.weeks[0] };
      }
      return { inPlan: false, status: "after", period: def.weeks[def.weeks.length - 1] };
    }

    var capabilities = {
      isRouteB: true,
      isLegacy: isLegacy,
      hasTarget: true,
      hasBuffer: true,
      hasExams: true,
      hasMilestones: true,
      hasNotebook: true,
      hasEventsView: true,
      hasV2View: true,
      hasRoadmapView: true,
      hasD1Gates: true,
      hasIronLaw: true,
      hasFourStateTasks: true,
      hasTopicsArchive: isLegacy && !!perms.diskAvailable,
      hasPrivateFeishuSync: isLegacy && !!perms.diskAvailable,
      hasPersonalReport: isLegacy && !!perms.diskAvailable,
      hasTeamTableWrite: isLegacy && !!perms.diskAvailable,
      canTeamShare: true,
      quick25Min: false,
      canEditPlan: false
    };

    return {
      mode: "builtin",
      profile: "route-b-140h",
      templateId: (def.meta && def.meta.templateId) || "route-b-140h",
      revision: (def.meta && def.meta.revisedDate) || "2026-12-26",
      title: isLegacy ? "2027 寒假学习计划" : "2027 寒假学习计划（示范副本）",
      definition: def,
      start: start,
      end: end,
      startOrd: startOrd,
      endOrd: endOrd,
      days: days,
      tracksById: tracksById,
      weeksById: weeksById,
      tasks: tasks,
      tasksById: tasksById,
      examsById: examsById,
      eventsByDate: eventsByDate,
      periodAt: periodAt,
      displayPeriod: displayPeriod,
      eventsTabLabel: "真题与错题",
      eventsMobileLabel: "考场",
      capabilities: capabilities,
      visibleViews: ["today", "schedule", "exams", "v2", "roadmap", "feishu"]
    };
  }

  /* ---------- Checklist Text Parser (Spec 1.3) ---------- */

  function parseChecklist(rawText, defaults) {
    var opts = defaults || {};
    var today = isValidIsoDate(opts.today) ? opts.today : todayIso();
    var defaultStart = isValidIsoDate(opts.start) ? opts.start : today;
    var defaultEnd = isValidIsoDate(opts.end) ? opts.end : addIsoDays(defaultStart, 6);
    var allowEmptyTasks = !!opts.allowEmptyTasks;
    var tabAsSingleRow = !!opts.tabAsSingleRow;
    var h3Modes = opts.h3Modes || Object.create(null); // line -> "task" | "track"
    var skipDuplicateLines = opts.skipDuplicateLines || Object.create(null); // line -> true
    var dateLiteralLines = opts.dateLiteralLines || Object.create(null); // line -> true
    var lineDateOverrides = opts.lineDateOverrides || Object.create(null); // line -> "YYYY-MM-DD"

    var issues = [];
    var rows = [];
    var text = typeof rawText === "string" ? rawText : "";

    var totalBytes = utf8ByteLength(text);
    if (totalBytes > MAX_TEMPLATE_BYTES) {
      return {
        kind: "error",
        draft: null,
        rows: [],
        issues: [makeIssue("error", "TOO_LARGE", "", null, "粘贴内容超过 512 KiB 上限（当前 " + Math.ceil(totalBytes / 1024) + " KiB）。", "trim")]
      };
    }

    // Strip single leading BOM, normalize CRLF/CR to LF
    if (text.length > 0 && text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    text = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

    var rawLines = text.split("\n");

    // Check full-content Markdown code fence BEFORE JSON / checklist branching
    var firstNonEmpty = -1, lastNonEmpty = -1;
    for (var i = 0; i < rawLines.length; i++) {
      if (rawLines[i].trim() !== "") {
        if (firstNonEmpty === -1) firstNonEmpty = i;
        lastNonEmpty = i;
      }
    }

    var fenceLang = "";
    var activeStartIdx = 0;
    var activeEndIdx = rawLines.length - 1;
    var hadJsonFence = false;

    if (firstNonEmpty !== -1 && firstNonEmpty < lastNonEmpty) {
      var openFence = /^```([A-Za-z0-9_-]*)\s*$/.exec(rawLines[firstNonEmpty].trim());
      var closeFence = /^```\s*$/.exec(rawLines[lastNonEmpty].trim());
      if (openFence && closeFence) {
        fenceLang = (openFence[1] || "").toLowerCase();
        if (fenceLang === "" || fenceLang === "text" || fenceLang === "md" || fenceLang === "markdown" || fenceLang === "json") {
          activeStartIdx = firstNonEmpty + 1;
          activeEndIdx = lastNonEmpty - 1;
          hadJsonFence = (fenceLang === "json");
        } else {
          issues.push(makeIssue("error", "UNSUPPORTED_FENCE", "", firstNonEmpty + 1, "请只粘贴任务文字（不支持 ```" + fenceLang + " 代码块）。", "strip_fence"));
          return { kind: "error", draft: null, rows: [], issues: issues };
        }
      }
    }

    var slicedText = rawLines.slice(activeStartIdx, activeEndIdx + 1).join("\n");
    var slicedTrim = slicedText.trim();

    // Branch: JSON object or json-fenced block -> decodePlanFile (never degrades to 1 task!)
    if (hadJsonFence || slicedTrim.charAt(0) === "{") {
      var decoded = decodePlanFile(slicedTrim);
      if (!decoded.ok) {
        return { kind: "json_error", isBackupFile: !!decoded.isBackupFile, draft: null, rows: [], issues: decoded.issues };
      }
      var valRes = validatePlan(decoded.value);
      return {
        kind: "json",
        rawJson: decoded.value,
        draft: valRes.ok ? valRes.plan : null,
        rows: [],
        issues: valRes.issues
      };
    }

    // Reject pasted JSON array (unless it starts with checkbox [ ] / [x] / [X])
    if (slicedTrim.charAt(0) === "[" && !/^\[[ xX]\]/.test(slicedTrim)) {
      return {
        kind: "error",
        draft: null,
        rows: [],
        issues: [makeIssue("error", "UNSUPPORTED_FORMAT", "", activeStartIdx + 1, "不支持直接导入 JSON 数组，请粘贴逐行任务清单或标准计划模板对象。", null)]
      };
    }

    // Checklist limits: 128 KiB & 3000 physical lines
    if (utf8ByteLength(slicedText) > MAX_CHECKLIST_BYTES) {
      return {
        kind: "error",
        draft: null,
        rows: [],
        issues: [makeIssue("error", "TOO_LARGE", "", null, "清单文本太长，请分批整理（上限 128 KiB，当前 " + Math.ceil(utf8ByteLength(slicedText) / 1024) + " KiB）。", "trim")]
      };
    }
    if (rawLines.length > MAX_CHECKLIST_LINES) {
      return {
        kind: "error",
        draft: null,
        rows: [],
        issues: [makeIssue("error", "TOO_LARGE", "", null, "清单行数过多，最多 3000 行（当前 " + rawLines.length + " 行）。", "trim")]
      };
    }

    var title = "";
    var titleSet = false;
    var firstContentSeen = false;
    var currentTrackName = null;
    var tracks = [];
    var trackIdByName = Object.create(null);
    var trackCounter = 0;
    var taskCounter = 0;
    var tasks = [];
    var dupSeen = Object.create(null); // key: trackId + \0 + due + \0 + title -> firstLine

    function ensureTrack(name) {
      var cleanedName = (name || "学习").trim();
      if (typeof cleanedName.normalize === "function") cleanedName = cleanedName.normalize("NFC");
      if (!cleanedName) cleanedName = "学习";
      if (trackIdByName[cleanedName]) return trackIdByName[cleanedName];
      trackCounter++;
      var id = "c" + trackCounter;
      trackIdByName[cleanedName] = id;
      tracks.push({
        id: id,
        name: cleanedName,
        color: DEFAULT_TRACK_COLORS[(tracks.length) % DEFAULT_TRACK_COLORS.length]
      });
      return id;
    }

    for (var li = activeStartIdx; li <= activeEndIdx; li++) {
      var sourceLine = li + 1;
      var rawLine = rawLines[li];
      var trimmed = rawLine.trim();
      if (!trimmed) continue;

      var isFirst = !firstContentSeen;
      firstContentSeen = true;

      // Reject stray code fence markers inside list
      if (/^```/.test(trimmed)) {
        issues.push(makeIssue("error", "UNSUPPORTED_FENCE", "", sourceLine, "第 " + sourceLine + " 行包含代码块围栏，请只粘贴任务文字。", null));
        continue;
      }

      // Check tabs (multi-column paste from Excel/Sheets)
      if (trimmed.indexOf("\t") !== -1) {
        if (!tabAsSingleRow) {
          issues.push(makeIssue("error", "MULTI_COLUMN", "", sourceLine, "第 " + sourceLine + " 行看起来有多列，请只复制任务那一列，或把整行当任务。", "tab_as_row"));
          rows.push({ sourceLine: sourceLine, rawText: rawLine, ignored: true, warning: "多列待确认" });
          continue;
        }
        trimmed = trimmed.replace(/\t+/g, " ").replace(/ {2,}/g, " ").trim();
      }

      // Escaped leading backslash: literal task skipping all marker parsing
      if (trimmed.charAt(0) === "\\" && trimmed.length > 1 && !/\s/.test(trimmed.charAt(1))) {
        var litTitle = trimmed.slice(1);
        var litCheck = cleanSingleLineText(litTitle, 1, 160);
        if (!litCheck.ok) {
          issues.push(makeIssue("error", "INVALID_TITLE", "", sourceLine, "第 " + sourceLine + " 行任务名无效：" + litCheck.error, null));
          continue;
        }
        taskCounter++;
        var litTrackId = ensureTrack(currentTrackName || "学习");
        var litTask = { id: "t" + taskCounter, title: litCheck.value, trackId: litTrackId, required: false };
        tasks.push(litTask);
        rows.push({ sourceLine: sourceLine, rawText: rawLine, taskId: litTask.id, ignored: false, warning: null });
        continue;
      }

      // Heading detection
      var headingMatch = /^(#{1,6})(?:\s+(.*)|\s*)$/.exec(trimmed);
      if (headingMatch) {
        var hashes = headingMatch[1].length;
        var hBody = (headingMatch[2] || "").trim();
        if (hashes === 1) {
          if (!hBody) {
            issues.push(makeIssue("error", "EMPTY_HEADING", "", sourceLine, "第 " + sourceLine + " 行标题为空，请补充计划名称或删掉 #。", "as_task"));
            continue;
          }
          if (!isFirst || titleSet) {
            issues.push(makeIssue("error", "DUPLICATE_TITLE", "", sourceLine, "第 " + sourceLine + " 行出现重复的一级标题（# 仅支持首行设置一次），请改为普通任务或二级分类。", "as_task"));
            continue;
          }
          var titleCheck = cleanSingleLineText(hBody, 1, 60);
          if (!titleCheck.ok) {
            issues.push(makeIssue("error", "INVALID_TITLE", "/title", sourceLine, "第 " + sourceLine + " 行标题无效：" + titleCheck.error, null));
            continue;
          }
          title = titleCheck.value;
          titleSet = true;
          rows.push({ sourceLine: sourceLine, rawText: rawLine, kind: "title", ignored: false, warning: null });
          continue;
        }
        if (hashes === 2) {
          if (!hBody) {
            issues.push(makeIssue("error", "EMPTY_TRACK", "", sourceLine, "第 " + sourceLine + " 行分类名称为空，请补充分类名或删掉 ##。", null));
            continue;
          }
          var trCheck = cleanSingleLineText(hBody, 1, 24);
          if (!trCheck.ok) {
            issues.push(makeIssue("error", "INVALID_NAME", "", sourceLine, "第 " + sourceLine + " 行分类名无效：" + trCheck.error, null));
            continue;
          }
          currentTrackName = trCheck.value;
          rows.push({ sourceLine: sourceLine, rawText: rawLine, kind: "track", trackName: currentTrackName, ignored: false, warning: null });
          continue;
        }
        // hashes >= 3: default keep as normal task with warning, allow switching to track
        if (h3Modes[sourceLine] === "track") {
          var h3Tr = cleanSingleLineText(hBody, 1, 24);
          if (!h3Tr.ok) {
            issues.push(makeIssue("error", "INVALID_NAME", "", sourceLine, "第 " + sourceLine + " 行分类名无效：" + h3Tr.error, null));
            continue;
          }
          currentTrackName = h3Tr.value;
          rows.push({ sourceLine: sourceLine, rawText: rawLine, kind: "track", trackName: currentTrackName, ignored: false, warning: null });
          continue;
        }
        if (!hBody) {
          issues.push(makeIssue("error", "EMPTY_TASK", "", sourceLine, "第 " + sourceLine + " 行还没有任务名。", null));
          continue;
        }
        issues.push(makeIssue("warning", "H3_AS_TASK", "", sourceLine, "第 " + sourceLine + " 行是三级标题，已默认保留为普通任务。", "h3_toggle"));
        // Fall through to task parsing using trimmed (or hBody if user didn't want hashes? Spec: "三级及以上标题默认保留为普通任务并标黄，提供「作为任务」「作为分类」")
        trimmed = hBody;
      }

      // Strip at most one list prefix: - , * , + , • , N. , N) , N、
      var body = trimmed;
      var strippedPrefix = false;
      var listMatch = /^(?:[-*+•](?:\s+|$)|\d+[.)](?:\s+|$)|\d+、\s*)/.exec(body);
      if (listMatch) {
        body = body.slice(listMatch[0].length).trim();
        strippedPrefix = true;
      }

      // Strip at most one checkbox: [ ], [x], [X], ☐, ☑
      var wasChecked = false;
      var cbMatch = /^(?:\[([ xX])\]|[☐☑])(?:\s+|$)/.exec(body);
      if (cbMatch) {
        if (cbMatch[1] === "x" || cbMatch[1] === "X" || body.charAt(0) === "☑") {
          wasChecked = true;
        }
        body = body.slice(cbMatch[0].length).trim();
        strippedPrefix = true;
      }

      if (!body) {
        issues.push(makeIssue("error", "EMPTY_TASK", "", sourceLine, "第 " + sourceLine + " 行还没有任务名。", null));
        rows.push({ sourceLine: sourceLine, rawText: rawLine, ignored: true, warning: "空任务" });
        continue;
      }

      // Leading required flag: "! " or "！ "
      var required = false;
      var reqMatch = /^[!！]\s+/.exec(body);
      if (reqMatch) {
        required = true;
        body = body.slice(reqMatch[0].length).trim();
      }
      if (!body) {
        issues.push(makeIssue("error", "EMPTY_TASK", "", sourceLine, "第 " + sourceLine + " 行还没有任务名。", null));
        continue;
      }

      // Trailing whitespace-separated @date token
      var due = null;
      var rowWarn = null;
      if (hasOwn(lineDateOverrides, sourceLine) && isValidIsoDate(lineDateOverrides[sourceLine])) {
        // Strip existing trailing @date-like token if present
        body = body.replace(/(?:\s+@\d{1,4}[-/.]\d{1,2}[-/.]\d{1,2})+\s*$/, "").trim();
        due = lineDateOverrides[sourceLine];
      } else if (!dateLiteralLines[sourceLine]) {
        // Detect double trailing @date tokens e.g. "任务 @2028-02-26 @2028-02-27"
        var doubleDateRe = /\s+@(\d{1,4}[-/.]\d{1,2}[-/.]\d{1,2})\s+@(\d{1,4}[-/.]\d{1,2}[-/.]\d{1,2})$/;
        var singleDateRe = /\s+@(\d{1,4}[-/.]\d{1,2}[-/.]\d{1,2})$/;
        if (doubleDateRe.test(body)) {
          issues.push(makeIssue("error", "BAD_DATE", "", sourceLine, "第 " + sourceLine + " 行末尾有连续两个日期，请改留一个日期或保留为文字。", "fix_line_date"));
          rows.push({ sourceLine: sourceLine, rawText: rawLine, ignored: true, warning: "日期冲突" });
          continue;
        }
        var dm = singleDateRe.exec(body);
        if (dm) {
          var cand = dm[1];
          if (isValidIsoDate(cand)) {
            due = cand;
            body = body.slice(0, dm.index).trim();
          } else {
            issues.push(makeIssue("error", "BAD_DATE", "", sourceLine, "第 " + sourceLine + " 行的 " + cand + " 不是有效日期（应为存在的 YYYY-MM-DD）。", "fix_line_date"));
            rows.push({ sourceLine: sourceLine, rawText: rawLine, ignored: true, warning: "无效日期" });
            continue;
          }
        }
      }

      var bodyCheck = cleanSingleLineText(body, 1, 160);
      if (!bodyCheck.ok) {
        issues.push(makeIssue("error", "INVALID_TITLE", "", sourceLine, "第 " + sourceLine + " 行任务名无效：" + bodyCheck.error, null));
        continue;
      }

      if (skipDuplicateLines[sourceLine]) {
        rows.push({ sourceLine: sourceLine, rawText: rawLine, ignored: true, warning: "已跳过重复行" });
        continue;
      }

      var tidTrack = ensureTrack(currentTrackName || "学习");
      var dupKey = tidTrack + "\0" + (due || "") + "\0" + bodyCheck.value;
      if (dupSeen[dupKey]) {
        rowWarn = "与第 " + dupSeen[dupKey] + " 行相同";
        issues.push(makeIssue("warning", "DUPLICATE", "/tasks/" + tasks.length, sourceLine,
          "第 " + dupSeen[dupKey] + " 行与第 " + sourceLine + " 行相同，已保留两项。", "skip_duplicate"));
      } else {
        dupSeen[dupKey] = sourceLine;
      }

      if (wasChecked) {
        rowWarn = rowWarn ? (rowWarn + "；原清单已勾选") : "原清单已勾选，新计划从未完成开始";
        issues.push(makeIssue("warning", "ALREADY_CHECKED", "/tasks/" + tasks.length, sourceLine,
          "第 " + sourceLine + " 行原清单已勾选，新计划从未完成开始。", null));
      }

      taskCounter++;
      var tkObj = {
        id: "t" + taskCounter,
        title: bodyCheck.value,
        trackId: tidTrack,
        required: required
      };
      if (due) tkObj.due = due;

      // Check due against current default start/end range (warning/error via validator too, keep line mapped!)
      tasks.push(tkObj);
      rows.push({
        sourceLine: sourceLine,
        rawText: rawLine,
        taskId: tkObj.id,
        ignored: false,
        warning: rowWarn
      });
    }

    if (tasks.length === 0 && !allowEmptyTasks) {
      if (!issues.some(function (x) { return x.severity === "error"; })) {
        issues.push(makeIssue("error", "NO_TASKS", "/tasks", null, "先写一件要做的事，比如读完第一章（或勾选「只记时长，先不加任务」）。", "allow_empty"));
      }
    }

    if (tracks.length === 0) {
      tracks.push({ id: "c1", name: "学习", color: DEFAULT_TRACK_COLORS[0] });
    }

    var draft = {
      kind: "study-plan",
      schemaVersion: 1,
      mode: "generic",
      title: title || "我的学习计划",
      start: defaultStart,
      end: defaultEnd,
      targetMinutes: null,
      bufferMinutes: 0,
      tracks: tracks,
      periods: [],
      rest: [],
      tasks: tasks,
      events: [],
      notebook: { enabled: false, topics: [] },
      timerMinutes: [25, 50]
    };

    // Map task indices back to source lines so validator issues (like OUTSIDE) carry exact line numbers!
    var lineMap = Object.create(null);
    var taskIndexById = Object.create(null);
    tasks.forEach(function (t, idx) { taskIndexById[t.id] = idx; });
    rows.forEach(function (r) {
      if (r.taskId && hasOwn(taskIndexById, r.taskId)) {
        var idx = taskIndexById[r.taskId];
        lineMap["/tasks/" + idx] = r.sourceLine;
        lineMap["/tasks/" + idx + "/due"] = r.sourceLine;
        lineMap["/tasks/" + idx + "/title"] = r.sourceLine;
        lineMap["/tasks/" + idx + "/trackId"] = r.sourceLine;
      }
    });

    var val = validatePlan(draft, { lineMap: lineMap });
    var mergedIssues = sortIssues(issues.concat(val.issues));

    return {
      kind: "checklist",
      draft: draft,
      validatedPlan: mergedIssues.some(function (x) { return x.severity === "error"; }) ? null : val.plan,
      rows: rows,
      lineMap: lineMap,
      issues: mergedIssues
    };
  }

  /* ---------- Date Shift Helper (Spec 1.4) ---------- */

  function shiftPlanDates(plan, deltaDays) {
    if (!plan || plan.mode !== "generic" || !isSafeInt(deltaDays) || deltaDays === 0) return plan;
    var next = JSON.parse(JSON.stringify(plan));
    if (isValidIsoDate(next.start)) next.start = addIsoDays(next.start, deltaDays);
    if (isValidIsoDate(next.end)) next.end = addIsoDays(next.end, deltaDays);
    if (Array.isArray(next.periods)) {
      next.periods.forEach(function (p) {
        if (isValidIsoDate(p.start)) p.start = addIsoDays(p.start, deltaDays);
        if (isValidIsoDate(p.end)) p.end = addIsoDays(p.end, deltaDays);
      });
    }
    if (Array.isArray(next.rest)) {
      next.rest.forEach(function (r) {
        if (isValidIsoDate(r.start)) r.start = addIsoDays(r.start, deltaDays);
        if (isValidIsoDate(r.end)) r.end = addIsoDays(r.end, deltaDays);
      });
    }
    if (Array.isArray(next.tasks)) {
      next.tasks.forEach(function (t) {
        if (t.due && isValidIsoDate(t.due)) t.due = addIsoDays(t.due, deltaDays);
      });
    }
    if (Array.isArray(next.events)) {
      next.events.forEach(function (e) {
        if (e.date && isValidIsoDate(e.date)) e.date = addIsoDays(e.date, deltaDays);
      });
    }
    return next;
  }

  /* ---------- Pure Template Exporter & Privacy Guard (Spec 3.5) ---------- */

  function exportTemplate(planOrCompiled) {
    var src = (planOrCompiled && planOrCompiled.definition) ? planOrCompiled.definition : planOrCompiled;
    if (!src) throw new Error("无法导出空计划");

    // Built-in Route B -> closed 5-field reference
    if (src.mode === "builtin" || (src.meta && src.meta.templateId === "route-b-140h") || (planOrCompiled && planOrCompiled.profile === "route-b-140h")) {
      return {
        kind: "study-plan",
        schemaVersion: 1,
        mode: "builtin",
        templateId: "route-b-140h",
        revision: getBuiltinRevision("route-b-140h") || "2026-12-26"
      };
    }

    // Strict allowlist deep-pick from scratch (never strip fields from state!)
    var out = {
      kind: "study-plan",
      schemaVersion: 1,
      mode: "generic",
      title: String(src.title || ""),
      start: String(src.start || ""),
      end: String(src.end || "")
    };
    if (isSafeInt(src.targetMinutes)) out.targetMinutes = src.targetMinutes;
    if (isSafeInt(src.bufferMinutes) && src.bufferMinutes > 0) out.bufferMinutes = src.bufferMinutes;

    out.tracks = (src.tracks || []).map(function (t) {
      var o = { id: String(t.id), name: String(t.name) };
      if (isSafeInt(t.targetMinutes)) o.targetMinutes = t.targetMinutes;
      if (typeof t.color === "string" && COLOR_HEX_RE.test(t.color)) o.color = t.color.toLowerCase();
      return o;
    });

    if (Array.isArray(src.periods) && src.periods.length > 0) {
      out.periods = src.periods.map(function (p) {
        var o = { id: String(p.id), name: String(p.name), start: String(p.start), end: String(p.end) };
        if (isSafeInt(p.targetMinutes)) o.targetMinutes = p.targetMinutes;
        return o;
      });
    }

    if (Array.isArray(src.rest) && src.rest.length > 0) {
      out.rest = src.rest.map(function (r) {
        return {
          start: String(r.start),
          end: String(r.end),
          label: String(r.label || "休息"),
          countStudy: r.countStudy !== false
        };
      });
    }

    out.tasks = (src.tasks || []).map(function (t) {
      var o = { id: String(t.id), title: String(t.title), trackId: String(t.trackId) };
      if (t.required === true) o.required = true;
      if (t.periodId) o.periodId = String(t.periodId);
      if (t.due) o.due = String(t.due);
      if (isSafeInt(t.estimateMinutes)) o.estimateMinutes = t.estimateMinutes;
      return o;
    });

    if (Array.isArray(src.events) && src.events.length > 0) {
      out.events = src.events.map(function (e) {
        var o = { id: String(e.id), type: String(e.type), title: String(e.title), date: String(e.date) };
        if (e.trackId) o.trackId = String(e.trackId);
        if (e.type === "exam") {
          if (isSafeInt(e.limitMinutes)) o.limitMinutes = e.limitMinutes;
          if (typeof e.maxScore === "number") o.maxScore = e.maxScore;
        }
        return o;
      });
    }

    if (src.notebook && src.notebook.enabled) {
      out.notebook = {
        enabled: true,
        topics: (src.notebook.topics || []).map(function (tp) {
          return { id: String(tp.id), name: String(tp.name) };
        })
      };
    }

    if (Array.isArray(src.timerMinutes)) {
      out.timerMinutes = src.timerMinutes.slice();
    }

    return out;
  }

  function testSensitiveText(text) {
    if (typeof text !== "string" || !text) return null;
    for (var i = 0; i < PRIVACY_RULES.length; i++) {
      if (PRIVACY_RULES[i].re.test(text)) return PRIVACY_RULES[i].label;
    }
    return null;
  }

  function scanTemplatePrivacy(tpl) {
    var findings = [];
    var previewTexts = [];
    if (!tpl || tpl.mode !== "generic") return { ok: true, findings: [], previewTexts: [] };

    function checkField(path, label, val) {
      if (typeof val !== "string" || !val) return;
      previewTexts.push({ path: path, label: label, value: val });
      var hit = testSensitiveText(val);
      if (hit) findings.push({ path: path, label: label, reason: hit, value: val });
    }

    checkField("/title", "计划名称", tpl.title);
    (tpl.tracks || []).forEach(function (t, i) { checkField("/tracks/" + i + "/name", "方向 " + (i + 1), t.name); });
    (tpl.periods || []).forEach(function (p, i) { checkField("/periods/" + i + "/name", "阶段 " + (i + 1), p.name); });
    (tpl.rest || []).forEach(function (r, i) { checkField("/rest/" + i + "/label", "休息日 " + (i + 1), r.label); });
    (tpl.tasks || []).forEach(function (t, i) { checkField("/tasks/" + i + "/title", "任务 " + (i + 1), t.title); });
    (tpl.events || []).forEach(function (e, i) { checkField("/events/" + i + "/title", (e.type === "exam" ? "考试 " : "节点 ") + (i + 1), e.title); });
    if (tpl.notebook && Array.isArray(tpl.notebook.topics)) {
      tpl.notebook.topics.forEach(function (tp, i) { checkField("/notebook/topics/" + i + "/name", "错题分类 " + (i + 1), tp.name); });
    }

    return { ok: findings.length === 0, findings: findings, previewTexts: previewTexts };
  }

  function canonicalPlanSignature(plan) {
    if (!plan) return "";
    if (plan.mode === "builtin") {
      return JSON.stringify({ mode: "builtin", templateId: plan.templateId, revision: plan.revision });
    }
    var val = validatePlan(plan);
    if (!val.ok || !val.plan) return JSON.stringify(plan);
    return JSON.stringify(val.plan);
  }

  /* ---------- Legacy Default Binding (read-only compatibility for Route B scripts) ---------- */

  var plans = getRegisteredPlans();
  if (!plans["route-b-140h"]) {
    throw new Error("未加载内置规划模板，请确认已引入 ./src/plans/route-b-140h.js");
  }
  // Keep initial window.WORKBENCH_DATA pointed to built-in Route B until app.js activates the resolved context
  global.WORKBENCH_DATA = plans["route-b-140h"];

  global.WorkbenchPlans = {
    MAX_TEMPLATE_BYTES: MAX_TEMPLATE_BYTES,
    MAX_CHECKLIST_BYTES: MAX_CHECKLIST_BYTES,
    MAX_CHECKLIST_LINES: MAX_CHECKLIST_LINES,
    DEFAULT_TRACK_COLORS: DEFAULT_TRACK_COLORS,
    isValidIsoDate: isValidIsoDate,
    parseIsoDateParts: parseIsoDateParts,
    dateToOrdinal: dateToOrdinal,
    ordinalToDate: ordinalToDate,
    addIsoDays: addIsoDays,
    diffIsoDays: diffIsoDays,
    daysInclusive: daysInclusive,
    todayIso: todayIso,
    utf8ByteLength: utf8ByteLength,
    codePointLength: codePointLength,
    cleanSingleLineText: cleanSingleLineText,
    isValidId: isValidId,
    parseDurationInputToMinutes: parseDurationInputToMinutes,
    formatMinutesZh: formatMinutesZh,
    formatMinutesCompact: formatMinutesCompact,
    scanJsonSafety: scanJsonSafety,
    decodePlanFile: decodePlanFile,
    parseChecklist: parseChecklist,
    validatePlan: validatePlan,
    compilePlan: compilePlan,
    compileRouteB: compileRouteB,
    shiftPlanDates: shiftPlanDates,
    exportTemplate: exportTemplate,
    testSensitiveText: testSensitiveText,
    scanTemplatePrivacy: scanTemplatePrivacy,
    canonicalPlanSignature: canonicalPlanSignature,
    getRegisteredPlans: getRegisteredPlans,
    getBuiltinRouteB: getBuiltinRouteB,
    getBuiltinRevision: getBuiltinRevision,
    parseStartupUrlIntent: parseStartupUrlIntent
  };
})(window);
