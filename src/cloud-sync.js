/* Zero-Dependency Learning Codec, Three-Way Merger & Supabase Cloud Sync Engine (Phase 3 P0-04 & P0-07)
 * - Strict allowlist forward/reverse projection (Section 1.5); never uploads full state, device fields, or Feishu config.
 * - Deterministic canonical JSON + SHA-256 digest (unordered timeLogs/mistakes sorted by id only for hashing).
 * - Optimistic revision PostgREST protocol (Section 2.3): zero blind upserts, strict row/write_id verification.
 * - First-login review decisions, verified pre-overwrite recovery snapshots, three-way merge with ABSENT sentinel,
 *   durable frozen outbox, unknownCommit recovery, backoff, and cross-plan isolation.
 */
(function (global) {
  "use strict";

  var P = global.WorkbenchPlans;
  var S = global.WorkbenchStore;

  var MAX_PLAN_BYTES = 512 * 1024;
  var MAX_WIRE_BYTES = 2 * 1024 * 1024;
  var MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
  var DEBOUNCE_MS = 1500;
  var MAX_WAIT_MS = 8000;
  var POLL_ACTIVE_MS = 60000;
  var POLL_JITTER_MS = 10000;
  var POLL_IDLE_THRESHOLD_MS = 5 * 60 * 1000;
  var POLL_IDLE_MS = 5 * 60 * 1000;
  var TRIGGER_COALESCE_MS = 5000;
  var MAX_CONCURRENT_BODIES = 2;
  var BACKOFF_STEPS_MS = [5000, 15000, 45000, 120000, 300000];

  var PLAN_ID_RE = /^p_[0-9a-f]{32}$/;
  var WIRE_LOG_ID_RE = /^l_[0-9a-f]{32}$/;
  var WIRE_MK_ID_RE = /^m_[0-9a-f]{32}$/;
  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var CANONICAL_SG_KEYS = ["sg1", "sg2", "sg3", "sg4", "sg5", "sg6"];
  var VALID_CAP_STATES = { todo: true, tool_only: true, prompted: true, independent: true };
  var VALID_RUBRIC_STATES = { unread: true, reviewed: true, mastered: true };
  var VALID_SUMMER_STAGES = { undecided: true, preliminary: true, locked: true };
  var VALID_SUMMER_CHOICES = { "": true, smartcar: true, nuedc: true };
  var VALID_V2_AFTER = { pending: true, approve: true, defer_summer: true };

  var ABSENT = Object.freeze({ __wbAbsent: true });

  var GENERIC_PLAN_KEYS = {
    kind: true, schemaVersion: true, mode: true, title: true, start: true, end: true,
    targetMinutes: true, bufferMinutes: true, tracks: true, periods: true, rest: true,
    tasks: true, events: true, notebook: true, timerMinutes: true
  };
  var BUILTIN_PLAN_KEYS = { kind: true, schemaVersion: true, mode: true, templateId: true, revision: true };
  var GENERIC_PROG_KEYS = { progressVersion: true, tasks: true, timeLogs: true, dailyNotes: true, events: true, mistakes: true };
  var ROUTEB_PROG_KEYS = {
    schemaVersion: true, d1Gates: true, tasks: true, auxTaskStates: true, timeLogs: true,
    dailyNotes: true, exams: true, quickSubmitGuard: true, rubricMastery: true,
    mistakes: true, v2Tasks: true, fuseOverride: true, fuseOverrideReason: true,
    marchWeek1: true, summerDecision: true, gpaLevel: true
  };
  var ROUTEB_EXAM_KEYS = {
    completed: true, date: true, bodyMinutes: true, checkMinutes: true, objectiveScore: true,
    submitChecklist: true, hasMajorRuleError: true, hasMajorFootprintError: true,
    hasSubmitFailure: true, nextDayFixed: true, notes: true
  };

  var EXTRA_PRIVACY_RULES = [
    { re: /https?:\/\/[^\s"'<>]+/i, label: "网页或接口链接" },
    { re: /\b(?:feishu\.cn|larksuite\.com)\b/i, label: "飞书域名" },
    { re: /\b(?:tbl|bascn|reczz|appcn)[A-Za-z0-9]{8,}\b/, label: "飞书内部资源 ID" },
    { re: /\b(?:oc_|ou_|cli_)[A-Za-z0-9]{8,}\b/, label: "飞书内部标识" },
    { re: /\bfeishu_(?:log|mk)_/i, label: "飞书派生编号" },
    { re: /\bsb_(?:secret|publishable)_[A-Za-z0-9_-]{8,}/i, label: "云服务密钥" },
    { re: /\bBearer\s+[A-Za-z0-9._-]{16,}/i, label: "认证令牌" },
    { re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/, label: "JWT 令牌" },
    { re: /\b(?:sk-|ghp_|gho_|xox[baprs]-)[A-Za-z0-9_-]{12,}/i, label: "疑似 API 密钥" },
    { re: /(?:postgres|postgresql|mysql|mongodb|redis|smtp|smtps):\/\/[^\s]+/i, label: "数据库连接串" },
    { re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/, label: "私钥片段" },
    { re: /[A-Za-z]:\\(?:Users|Windows|Program Files)\\/i, label: "本机路径" },
    { re: /(?:^|[\s"'(\[])\/(?:Users|home)\/[^\s/]+/i, label: "本机路径" }
  ];

  function isPlainObject(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
  }

  function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function isSafeInt(v) {
    return typeof v === "number" && Number.isInteger(v) && Number.isSafeInteger(v);
  }

  function cloneDeep(v) {
    return JSON.parse(JSON.stringify(v));
  }

  function generateUuidV4() {
    if (global.crypto && typeof global.crypto.randomUUID === "function") {
      return global.crypto.randomUUID().toLowerCase();
    }
    var bytes = new Uint8Array(16);
    global.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    var hex = "";
    for (var i = 0; i < 16; i++) {
      var h = bytes[i].toString(16);
      hex += h.length === 1 ? "0" + h : h;
    }
    return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" + hex.slice(16, 20) + "-" + hex.slice(20);
  }

  function generateHex16() {
    var bytes = new Uint8Array(16);
    global.crypto.getRandomValues(bytes);
    var hex = "";
    for (var i = 0; i < 16; i++) {
      var h = bytes[i].toString(16);
      hex += h.length === 1 ? "0" + h : h;
    }
    return hex;
  }

  function codeUnitCompare(a, b) {
    var sa = String(a), sb = String(b);
    return sa < sb ? -1 : (sa > sb ? 1 : 0);
  }

  function checkAllowedKeys(obj, allowMap, basePath) {
    var keys = Object.keys(obj);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (k === "__proto__" || k === "constructor" || k === "prototype") {
        return { ok: false, path: basePath + "/" + k, error: "包含禁止的原型键：" + k };
      }
      if (!allowMap[k]) {
        return { ok: false, path: basePath + "/" + k, error: "包含未知字段：" + basePath + "/" + k };
      }
    }
    return { ok: true };
  }

  /* =========================================================================
   * PART 1: CANONICAL JSON, DIGEST, PRIVACY SCAN & STRICT ALLOWLIST CODEC
   * ========================================================================= */

  function stableStringifyValue(val, pathHint) {
    if (val === null) return "null";
    var t = typeof val;
    if (t === "boolean" || t === "string") return JSON.stringify(val);
    if (t === "number") {
      if (!Number.isFinite(val)) throw new Error("NON_FINITE_NUMBER");
      return JSON.stringify(Object.is(val, -0) ? 0 : val);
    }
    if (Array.isArray(val)) {
      var arr = val;
      if (pathHint === "/progress/timeLogs" || pathHint === "/progress/mistakes") {
        arr = val.slice().sort(function (a, b) {
          return codeUnitCompare(a && a.id, b && b.id);
        });
      }
      var parts = [];
      for (var i = 0; i < arr.length; i++) {
        parts.push(stableStringifyValue(arr[i], pathHint + "[]"));
      }
      return "[" + parts.join(",") + "]";
    }
    if (isPlainObject(val)) {
      var keys = Object.keys(val).sort(codeUnitCompare);
      var kParts = [];
      for (var j = 0; j < keys.length; j++) {
        var k = keys[j];
        if (val[k] === undefined) continue;
        kParts.push(JSON.stringify(k) + ":" + stableStringifyValue(val[k], pathHint + "/" + k));
      }
      return "{" + kParts.join(",") + "}";
    }
    throw new Error("UNSUPPORTED_JSON_TYPE");
  }

  function stableStringify(payload) {
    return stableStringifyValue(payload, "");
  }

  function computePayloadDigest(payload) {
    var canonical = stableStringify(payload);
    return S.sha256HexUtf8(canonical);
  }

  function matchSensitiveString(str) {
    if (typeof str !== "string" || !str) return null;
    if (P && typeof P.testSensitiveText === "function") {
      var baseHit = P.testSensitiveText(str);
      if (baseHit) return baseHit;
    }
    for (var i = 0; i < EXTRA_PRIVACY_RULES.length; i++) {
      if (EXTRA_PRIVACY_RULES[i].re.test(str)) return EXTRA_PRIVACY_RULES[i].label;
    }
    return null;
  }

  function scanLearningPrivacy(payload, fallbackTitle) {
    var planTitle = (payload && payload.plan && payload.plan.mode === "generic" && payload.plan.title)
      ? payload.plan.title
      : (fallbackTitle || "学习计划");

    if (payload && payload.plan && payload.plan.mode === "generic" && P && typeof P.scanTemplatePrivacy === "function") {
      var tplScan = P.scanTemplatePrivacy(payload.plan);
      if (!tplScan.ok && tplScan.findings && tplScan.findings.length > 0) {
        return {
          ok: false,
          code: "PRIVACY_BLOCKED",
          fieldPath: "/plan" + tplScan.findings[0].path,
          fieldLabel: tplScan.findings[0].label,
          message: "《" + planTitle + "》有一条内容像是连接凭据或本机路径，请改好再同步"
        };
      }
    }

    var hit = null;
    function walk(node, path) {
      if (hit || node === null || node === undefined) return;
      if (typeof node === "string") {
        var reason = matchSensitiveString(node);
        if (reason) {
          hit = {
            ok: false,
            code: "PRIVACY_BLOCKED",
            fieldPath: path,
            reason: reason,
            message: "《" + planTitle + "》有一条备注像是连接凭据，请改好再同步"
          };
        }
        return;
      }
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i++) {
          walk(node[i], path + "/" + i);
          if (hit) return;
        }
        return;
      }
      if (isPlainObject(node)) {
        var keys = Object.keys(node);
        for (var j = 0; j < keys.length; j++) {
          var k = keys[j];
          // Check suspicious key names as well as values
          if (matchSensitiveString(k)) {
            hit = {
              ok: false,
              code: "PRIVACY_BLOCKED",
              fieldPath: path + "/" + k,
              reason: "敏感键名",
              message: "《" + planTitle + "》有一条备注像是连接凭据，请改好再同步"
            };
            return;
          }
          walk(node[k], path + "/" + k);
          if (hit) return;
        }
      }
    }

    walk(payload.plan, "/plan");
    if (!hit) walk(payload.progress, "/progress");
    return hit || { ok: true };
  }

  function needsAlias(kind, id) {
    if (typeof id !== "string" || !id) return true;
    if (kind === "log") {
      if (WIRE_LOG_ID_RE.test(id)) return false;
      return true;
    }
    if (kind === "mistake") {
      if (WIRE_MK_ID_RE.test(id)) return false;
      return true;
    }
    return false;
  }

  function isValidIsoTimestampOrNull(v) {
    if (v === null) return true;
    return typeof v === "string" && v.length >= 10 && v.length <= 40 && !Number.isNaN(Date.parse(v));
  }

  function isValidIsoTimestampStr(v) {
    return typeof v === "string" && v.length >= 10 && v.length <= 40 && !Number.isNaN(Date.parse(v));
  }

  function projectGenericPlan(rawPlan) {
    if (!isPlainObject(rawPlan)) return { ok: false, path: "/plan", error: "计划定义必须是对象" };
    var kc = checkAllowedKeys(rawPlan, GENERIC_PLAN_KEYS, "/plan");
    if (!kc.ok) return kc;
    var val = P.validatePlan(rawPlan);
    if (!val.ok || !val.plan) {
      var firstErr = (val.issues && val.issues.find(function (x) { return x.severity === "error"; })) || null;
      return { ok: false, path: (firstErr && firstErr.path) || "/plan", error: (firstErr && firstErr.message) || "计划定义校验未通过" };
    }
    var exported = P.exportTemplate(val.plan);
    // Spec 1.5: Preserve ONLY optional fields explicitly present in source so runtime-filled defaults
    // (such as track.color or timerMinutes) never cause cross-version wire drift!
    var rawTracksById = Object.create(null);
    if (Array.isArray(rawPlan.tracks)) {
      rawPlan.tracks.forEach(function (rt) { if (rt && typeof rt.id === "string") rawTracksById[rt.id] = rt; });
    }
    if (Array.isArray(exported.tracks)) {
      exported.tracks = exported.tracks.map(function (t) {
        var srcT = rawTracksById[t.id];
        if (srcT && !hasOwn(srcT, "color")) delete t.color;
        if (srcT && !hasOwn(srcT, "targetMinutes")) delete t.targetMinutes;
        return t;
      });
    }
    if (!hasOwn(rawPlan, "timerMinutes")) delete exported.timerMinutes;
    if (!hasOwn(rawPlan, "targetMinutes")) delete exported.targetMinutes;
    if (!hasOwn(rawPlan, "bufferMinutes")) delete exported.bufferMinutes;

    var planBytes = P.utf8ByteLength(JSON.stringify(exported));
    if (planBytes > MAX_PLAN_BYTES) {
      return { ok: false, path: "/plan", code: "TOO_LARGE", error: "计划定义超过 512 KiB 上限" };
    }
    return { ok: true, plan: exported, compiled: P.compilePlan(val.plan, { isLegacy: false }) };
  }

  function projectBuiltinPlan(rawPlan) {
    if (!isPlainObject(rawPlan)) return { ok: false, path: "/plan", error: "内置计划定义无效" };
    var kc = checkAllowedKeys(rawPlan, BUILTIN_PLAN_KEYS, "/plan");
    if (!kc.ok) return kc;
    var expectedRev = P.getBuiltinRevision("route-b-140h") || "2026-12-26";
    if (rawPlan.kind !== "study-plan" || rawPlan.schemaVersion !== 1 || rawPlan.mode !== "builtin" || rawPlan.templateId !== "route-b-140h") {
      return { ok: false, path: "/plan", code: "UNSUPPORTED_TEMPLATE", error: "不支持的内置计划模板或来源" };
    }
    if (rawPlan.revision !== expectedRev) {
      return { ok: false, path: "/plan/revision", code: "VERSION_MISMATCH", error: "这份示范计划修订版本与当前工作台不一致（需 " + expectedRev + "）" };
    }
    var out = {
      kind: "study-plan",
      schemaVersion: 1,
      mode: "builtin",
      templateId: "route-b-140h",
      revision: expectedRev
    };
    return { ok: true, plan: out, compiled: P.compilePlan(out, { isLegacy: false }) };
  }

  function projectGenericProgressStrict(rawProg, compiled, opts) {
    var strictKeys = !!(opts && opts.strictWire);
    var mapId = opts && opts.mapLocalToWire ? opts.mapLocalToWire : null;
    if (!isPlainObject(rawProg)) return { ok: false, path: "/progress", error: "学习进度必须是对象" };
    if (rawProg.progressVersion !== 1) return { ok: false, path: "/progress/progressVersion", code: "NEWER_VERSION", error: "进度版本不受支持，请更新工作台" };
    if (strictKeys) {
      var kc = checkAllowedKeys(rawProg, GENERIC_PROG_KEYS, "/progress");
      if (!kc.ok) return kc;
    }

    var out = {
      progressVersion: 1,
      tasks: {},
      timeLogs: [],
      dailyNotes: {},
      events: {},
      mistakes: []
    };

    // tasks
    if (!isPlainObject(rawProg.tasks)) return { ok: false, path: "/progress/tasks", error: "任务状态必须是对象" };
    var tKeys = Object.keys(rawProg.tasks);
    for (var ti = 0; ti < tKeys.length; ti++) {
      var tid = tKeys[ti];
      if (!compiled.tasksById[tid]) {
        return { ok: false, path: "/progress/tasks/" + tid, code: "ORPHAN_REF", error: "存在孤立的任务记录：" + tid };
      }
      var trec = rawProg.tasks[tid];
      if (!isPlainObject(trec)) return { ok: false, path: "/progress/tasks/" + tid, error: "任务记录格式无效" };
      if (strictKeys) {
        var tkc = checkAllowedKeys(trec, { status: true, updatedAt: true }, "/progress/tasks/" + tid);
        if (!tkc.ok) return tkc;
      }
      if (trec.status !== "todo" && trec.status !== "done") {
        return { ok: false, path: "/progress/tasks/" + tid + "/status", error: "任务状态无效" };
      }
      var tu = trec.updatedAt === undefined ? null : trec.updatedAt;
      if (!isValidIsoTimestampOrNull(tu)) {
        return { ok: false, path: "/progress/tasks/" + tid + "/updatedAt", error: "任务更新时间无效" };
      }
      out.tasks[tid] = { status: trec.status, updatedAt: tu };
    }

    // timeLogs
    if (!Array.isArray(rawProg.timeLogs)) return { ok: false, path: "/progress/timeLogs", error: "打卡记录必须是数组" };
    var seenLogIds = Object.create(null);
    var dayTotals = Object.create(null);
    for (var li = 0; li < rawProg.timeLogs.length; li++) {
      var l = rawProg.timeLogs[li];
      var lPath = "/progress/timeLogs/" + li;
      if (!isPlainObject(l)) return { ok: false, path: lPath, error: "打卡记录必须是对象" };
      if (strictKeys) {
        var lkc = checkAllowedKeys(l, { id: true, date: true, kind: true, trackId: true, taskId: true, minutes: true, note: true, createdAt: true, updatedAt: true }, lPath);
        if (!lkc.ok) return lkc;
      }
      if (typeof l.id !== "string" || !l.id) return { ok: false, path: lPath + "/id", error: "打卡缺少编号" };
      var wireLogId = mapId ? mapId("log", l.id) : l.id;
      if (strictKeys && !WIRE_LOG_ID_RE.test(wireLogId)) {
        return { ok: false, path: lPath + "/id", error: "打卡编号格式无效：" + wireLogId };
      }
      if (seenLogIds[wireLogId]) return { ok: false, path: lPath + "/id", code: "DUPLICATE_ID", error: "存在重复的打卡编号" };
      seenLogIds[wireLogId] = true;

      if (typeof l.date !== "string" || !P.isValidIsoDate(l.date)) {
        return { ok: false, path: lPath + "/date", error: "打卡日期无效" };
      }
      if (l.kind !== "study" && l.kind !== "buffer") {
        return { ok: false, path: lPath + "/kind", error: "打卡类别无效" };
      }
      var trackId = null;
      var taskId = null;
      if (l.kind === "study") {
        if (typeof l.trackId !== "string" || !compiled.tracksById[l.trackId]) {
          return { ok: false, path: lPath + "/trackId", code: "ORPHAN_REF", error: "打卡指向的方向不存在" };
        }
        trackId = l.trackId;
        if (l.taskId !== null && l.taskId !== undefined && l.taskId !== "") {
          if (typeof l.taskId !== "string" || !compiled.tasksById[l.taskId] || compiled.tasksById[l.taskId].trackId !== trackId) {
            return { ok: false, path: lPath + "/taskId", code: "ORPHAN_REF", error: "打卡关联的任务不存在或方向不匹配" };
          }
          taskId = l.taskId;
        }
      } else {
        if (l.trackId !== null && l.trackId !== undefined) return { ok: false, path: lPath + "/trackId", error: "备用时间不能关联方向" };
        if (l.taskId !== null && l.taskId !== undefined) return { ok: false, path: lPath + "/taskId", error: "备用时间不能关联任务" };
      }
      if (!isSafeInt(l.minutes) || l.minutes < 1 || l.minutes > 1440) {
        return { ok: false, path: lPath + "/minutes", error: "单笔打卡分钟数须为 1–1440 的整数" };
      }
      var note = l.note === undefined ? "" : l.note;
      if (typeof note !== "string" || note.length > 500) {
        return { ok: false, path: lPath + "/note", error: "打卡备注须为不超过 500 字的文本" };
      }
      if (!isValidIsoTimestampStr(l.createdAt) || !isValidIsoTimestampStr(l.updatedAt)) {
        return { ok: false, path: lPath + "/createdAt", error: "打卡时间戳格式无效" };
      }
      var normLog = {
        id: wireLogId,
        date: l.date,
        kind: l.kind,
        trackId: trackId,
        taskId: taskId,
        minutes: l.minutes,
        note: note,
        createdAt: l.createdAt,
        updatedAt: l.updatedAt
      };
      var cls = S.classifyGenericLog(normLog, compiled);
      if (cls.category !== "review") {
        dayTotals[normLog.date] = (dayTotals[normLog.date] || 0) + normLog.minutes;
        if (dayTotals[normLog.date] > 1440) {
          return { ok: false, path: lPath + "/minutes", code: "DAILY_LIMIT_EXCEEDED", error: normLog.date + " 当日总时长超过 1440 分钟" };
        }
      }
      out.timeLogs.push(normLog);
    }

    // dailyNotes
    if (!isPlainObject(rawProg.dailyNotes)) return { ok: false, path: "/progress/dailyNotes", error: "每日复盘必须是对象" };
    var dKeys = Object.keys(rawProg.dailyNotes);
    for (var di = 0; di < dKeys.length; di++) {
      var dk = dKeys[di];
      if (!P.isValidIsoDate(dk)) return { ok: false, path: "/progress/dailyNotes/" + dk, error: "复盘日期无效：" + dk };
      var dn = rawProg.dailyNotes[dk];
      if (!isPlainObject(dn)) return { ok: false, path: "/progress/dailyNotes/" + dk, error: "每日复盘条目无效" };
      if (strictKeys) {
        var dkc = checkAllowedKeys(dn, { win: true, blocker: true }, "/progress/dailyNotes/" + dk);
        if (!dkc.ok) return dkc;
      }
      var win = dn.win === undefined ? "" : dn.win;
      var blocker = dn.blocker === undefined ? "" : dn.blocker;
      if (typeof win !== "string" || win.length > 1000) return { ok: false, path: "/progress/dailyNotes/" + dk + "/win", error: "今日收获超出 1000 字上限" };
      if (typeof blocker !== "string" || blocker.length > 1000) return { ok: false, path: "/progress/dailyNotes/" + dk + "/blocker", error: "今日卡点超出 1000 字上限" };
      out.dailyNotes[dk] = { win: win, blocker: blocker };
    }

    // events
    if (!isPlainObject(rawProg.events)) return { ok: false, path: "/progress/events", error: "考试/节点进度必须是对象" };
    var eKeys = Object.keys(rawProg.events);
    for (var ei = 0; ei < eKeys.length; ei++) {
      var eid = eKeys[ei];
      var evDef = compiled.eventsById[eid];
      if (!evDef) return { ok: false, path: "/progress/events/" + eid, code: "ORPHAN_REF", error: "存在孤立的考试/节点记录：" + eid };
      var er = rawProg.events[eid];
      if (!isPlainObject(er)) return { ok: false, path: "/progress/events/" + eid, error: "节点记录必须是对象" };
      if (strictKeys) {
        var ekc = checkAllowedKeys(er, { completed: true, actualDate: true, elapsedMinutes: true, score: true, note: true }, "/progress/events/" + eid);
        if (!ekc.ok) return ekc;
      }
      if (typeof er.completed !== "boolean") return { ok: false, path: "/progress/events/" + eid + "/completed", error: "完成标志必须是布尔值" };
      var actDate = er.actualDate === undefined ? null : er.actualDate;
      if (actDate !== null && (typeof actDate !== "string" || !P.isValidIsoDate(actDate))) {
        return { ok: false, path: "/progress/events/" + eid + "/actualDate", error: "实际日期无效" };
      }
      var elMin = er.elapsedMinutes === undefined ? null : er.elapsedMinutes;
      if (elMin !== null && (!isSafeInt(elMin) || elMin < 1 || elMin > 1440)) {
        return { ok: false, path: "/progress/events/" + eid + "/elapsedMinutes", error: "考试用时无效" };
      }
      var sc = er.score === undefined ? null : er.score;
      if (sc !== null) {
        if (typeof sc !== "number" || !Number.isFinite(sc) || sc < 0) {
          return { ok: false, path: "/progress/events/" + eid + "/score", error: "分数必须是非负有限数字" };
        }
        if (typeof evDef.maxScore === "number" && sc > evDef.maxScore) {
          return { ok: false, path: "/progress/events/" + eid + "/score", error: "分数超过定义的满分上限" };
        }
      }
      var enote = er.note === undefined ? "" : er.note;
      if (typeof enote !== "string" || enote.length > 2000) {
        return { ok: false, path: "/progress/events/" + eid + "/note", error: "节点备注超过 2000 字上限" };
      }
      out.events[eid] = { completed: er.completed, actualDate: actDate, elapsedMinutes: elMin, score: sc, note: enote };
    }

    // mistakes
    if (!Array.isArray(rawProg.mistakes)) return { ok: false, path: "/progress/mistakes", error: "错题列表必须是数组" };
    var seenMkIds = Object.create(null);
    for (var mi = 0; mi < rawProg.mistakes.length; mi++) {
      var mk = rawProg.mistakes[mi];
      var mPath = "/progress/mistakes/" + mi;
      if (!isPlainObject(mk)) return { ok: false, path: mPath, error: "错题必须是对象" };
      if (strictKeys) {
        var mkc = checkAllowedKeys(mk, { id: true, topicId: true, eventId: true, title: true, reason: true, mastered: true, createdAt: true, updatedAt: true }, mPath);
        if (!mkc.ok) return mkc;
      }
      if (typeof mk.id !== "string" || !mk.id) return { ok: false, path: mPath + "/id", error: "错题缺少编号" };
      var wireMkId = mapId ? mapId("mistake", mk.id) : mk.id;
      if (strictKeys && !WIRE_MK_ID_RE.test(wireMkId)) {
        return { ok: false, path: mPath + "/id", error: "错题编号格式无效：" + wireMkId };
      }
      if (seenMkIds[wireMkId]) return { ok: false, path: mPath + "/id", code: "DUPLICATE_ID", error: "存在重复的错题编号" };
      seenMkIds[wireMkId] = true;

      var topId = (mk.topicId === undefined || mk.topicId === "") ? null : mk.topicId;
      if (topId !== null && (typeof topId !== "string" || !compiled.notebook.topicsById[topId])) {
        return { ok: false, path: mPath + "/topicId", code: "ORPHAN_REF", error: "错题分类不存在" };
      }
      var evId = (mk.eventId === undefined || mk.eventId === "") ? null : mk.eventId;
      if (evId !== null && (typeof evId !== "string" || !compiled.eventsById[evId] || compiled.eventsById[evId].type !== "exam")) {
        return { ok: false, path: mPath + "/eventId", code: "ORPHAN_REF", error: "错题关联的考试不存在" };
      }
      if (typeof mk.title !== "string" || mk.title.length > 160) return { ok: false, path: mPath + "/title", error: "错题标题超出 160 字上限" };
      if (typeof mk.reason !== "string" || mk.reason.length > 2000) return { ok: false, path: mPath + "/reason", error: "错题原因超出 2000 字上限" };
      if (typeof mk.mastered !== "boolean") return { ok: false, path: mPath + "/mastered", error: "掌握状态必须是布尔值" };
      if (!isValidIsoTimestampStr(mk.createdAt) || !isValidIsoTimestampStr(mk.updatedAt)) {
        return { ok: false, path: mPath + "/createdAt", error: "错题时间戳格式无效" };
      }
      out.mistakes.push({
        id: wireMkId,
        topicId: topId,
        eventId: evId,
        title: mk.title,
        reason: mk.reason,
        mastered: mk.mastered,
        createdAt: mk.createdAt,
        updatedAt: mk.updatedAt
      });
    }

    // Confirm S.readGenericProgress also accepts with zero orphans
    var checkRead = S.readGenericProgress(out, compiled);
    if (!checkRead.ok || (checkRead.orphans && checkRead.orphans.length > 0)) {
      return { ok: false, path: "/progress", code: "ORPHAN_REF", error: "通用进度复核未通过" };
    }
    return { ok: true, progress: out };
  }

  function projectRouteBProgressStrict(rawProg, definition, opts) {
    var strictKeys = !!(opts && opts.strictWire);
    var mapId = opts && opts.mapLocalToWire ? opts.mapLocalToWire : null;
    var def = definition || P.getBuiltinRouteB();
    if (!isPlainObject(rawProg)) return { ok: false, path: "/progress", error: "路线 B 进度必须是对象" };
    if (rawProg.schemaVersion !== 2) return { ok: false, path: "/progress/schemaVersion", code: "NEWER_VERSION", error: "不支持的路线 B 进度版本" };
    if (strictKeys) {
      var kc = checkAllowedKeys(rawProg, ROUTEB_PROG_KEYS, "/progress");
      if (!kc.ok) return kc;
    }

    var knownTasks = Object.create(null);
    def.weeks.forEach(function (w) { w.tasks.forEach(function (t) { knownTasks[t.id] = true; }); });
    var knownD1 = Object.create(null);
    def.d1Gates.forEach(function (g) { knownD1[g.id] = true; });
    var knownV2 = Object.create(null);
    def.v2Tasks.forEach(function (v) { knownV2[v.id] = true; });
    var knownMarch = Object.create(null);
    def.marchWeek1Checklist.forEach(function (m) { knownMarch[m.id] = true; });
    var knownAux = Object.create(null);
    Object.keys(knownD1).forEach(function (k) { knownAux[k] = true; });
    Object.keys(knownV2).forEach(function (k) { knownAux[k] = true; });
    Object.keys(knownMarch).forEach(function (k) { knownAux[k] = true; });
    var knownExams = Object.create(null);
    def.exams.forEach(function (ex) { knownExams[ex.id] = true; });
    var knownRubric = Object.create(null);
    def.rubricTopics.forEach(function (r) { knownRubric[r.id] = true; });
    var knownTracks = Object.create(null);
    def.tracks.forEach(function (tr) { knownTracks[tr.id] = true; });
    var knownGpa = Object.create(null);
    def.gpaLevels.forEach(function (g) { knownGpa[g.id] = true; });

    var out = {
      schemaVersion: 2,
      d1Gates: {},
      tasks: {},
      auxTaskStates: {},
      timeLogs: [],
      dailyNotes: {},
      exams: {},
      quickSubmitGuard: {},
      rubricMastery: {},
      mistakes: [],
      v2Tasks: {},
      fuseOverride: "auto",
      fuseOverrideReason: "",
      marchWeek1: {},
      summerDecision: { stage: "undecided", choice: "", v2AfterApril: "pending", note: "" },
      gpaLevel: "normal"
    };

    // d1Gates
    if (!isPlainObject(rawProg.d1Gates)) return { ok: false, path: "/progress/d1Gates", error: "d1Gates 无效" };
    var kD1 = Object.keys(rawProg.d1Gates);
    for (var i1 = 0; i1 < kD1.length; i1++) {
      if (!knownD1[kD1[i1]]) return { ok: false, path: "/progress/d1Gates/" + kD1[i1], error: "未知的 d1Gates 键" };
      if (typeof rawProg.d1Gates[kD1[i1]] !== "boolean") return { ok: false, path: "/progress/d1Gates/" + kD1[i1], error: "d1Gates 必须为布尔" };
    }
    Object.keys(knownD1).forEach(function (k) { out.d1Gates[k] = !!rawProg.d1Gates[k]; });

    // tasks
    if (!isPlainObject(rawProg.tasks)) return { ok: false, path: "/progress/tasks", error: "tasks 无效" };
    var kT = Object.keys(rawProg.tasks);
    for (var it = 0; it < kT.length; it++) {
      var tk = kT[it];
      if (!knownTasks[tk]) return { ok: false, path: "/progress/tasks/" + tk, error: "未知的任务 ID：" + tk };
      var tr = rawProg.tasks[tk];
      if (!isPlainObject(tr)) return { ok: false, path: "/progress/tasks/" + tk, error: "任务记录无效" };
      if (strictKeys) {
        var tkc = checkAllowedKeys(tr, { status: true, ironLawChecked: true, updatedAt: true }, "/progress/tasks/" + tk);
        if (!tkc.ok) return tkc;
      }
      if (!VALID_CAP_STATES[tr.status]) return { ok: false, path: "/progress/tasks/" + tk + "/status", error: "任务状态无效" };
      if (typeof tr.ironLawChecked !== "boolean") return { ok: false, path: "/progress/tasks/" + tk + "/ironLawChecked", error: "ironLawChecked 必须为布尔" };
      var ua = tr.updatedAt === undefined ? null : tr.updatedAt;
      if (!isValidIsoTimestampOrNull(ua)) return { ok: false, path: "/progress/tasks/" + tk + "/updatedAt", error: "updatedAt 格式无效" };
      out.tasks[tk] = { status: tr.status, ironLawChecked: tr.ironLawChecked, updatedAt: ua };
    }
    Object.keys(knownTasks).forEach(function (k) {
      if (!out.tasks[k]) out.tasks[k] = { status: "todo", ironLawChecked: false, updatedAt: null };
    });

    // v2Tasks
    if (!isPlainObject(rawProg.v2Tasks)) return { ok: false, path: "/progress/v2Tasks", error: "v2Tasks 无效" };
    var kV2 = Object.keys(rawProg.v2Tasks);
    for (var iv = 0; iv < kV2.length; iv++) {
      var vk = kV2[iv];
      if (!knownV2[vk]) return { ok: false, path: "/progress/v2Tasks/" + vk, error: "未知的 v2Task ID" };
      var vr = rawProg.v2Tasks[vk];
      if (!isPlainObject(vr)) return { ok: false, path: "/progress/v2Tasks/" + vk, error: "v2Task 记录无效" };
      if (strictKeys) {
        var vkc = checkAllowedKeys(vr, { done: true, loggedHours: true, note: true }, "/progress/v2Tasks/" + vk);
        if (!vkc.ok) return vkc;
      }
      if (typeof vr.done !== "boolean") return { ok: false, path: "/progress/v2Tasks/" + vk + "/done", error: "v2Task.done 必须为布尔" };
      if (typeof vr.loggedHours !== "number" || !Number.isFinite(vr.loggedHours) || vr.loggedHours < 0 || vr.loggedHours > 100) {
        return { ok: false, path: "/progress/v2Tasks/" + vk + "/loggedHours", error: "v2Task.loggedHours 超出范围" };
      }
      var vn = vr.note === undefined ? "" : vr.note;
      if (typeof vn !== "string" || vn.length > 2000) return { ok: false, path: "/progress/v2Tasks/" + vk + "/note", error: "v2Task.note 无效" };
      out.v2Tasks[vk] = { done: vr.done, loggedHours: vr.loggedHours, note: vn };
    }
    Object.keys(knownV2).forEach(function (k) {
      if (!out.v2Tasks[k]) out.v2Tasks[k] = { done: false, loggedHours: 0, note: "" };
    });

    // marchWeek1
    if (!isPlainObject(rawProg.marchWeek1)) return { ok: false, path: "/progress/marchWeek1", error: "marchWeek1 无效" };
    var kM = Object.keys(rawProg.marchWeek1);
    for (var im = 0; im < kM.length; im++) {
      if (!knownMarch[kM[im]]) return { ok: false, path: "/progress/marchWeek1/" + kM[im], error: "未知的 marchWeek1 ID" };
      if (typeof rawProg.marchWeek1[kM[im]] !== "boolean") return { ok: false, path: "/progress/marchWeek1/" + kM[im], error: "marchWeek1 必须为布尔" };
    }
    Object.keys(knownMarch).forEach(function (k) { out.marchWeek1[k] = !!rawProg.marchWeek1[k]; });

    // auxTaskStates + consistency check
    if (!isPlainObject(rawProg.auxTaskStates)) return { ok: false, path: "/progress/auxTaskStates", error: "auxTaskStates 无效" };
    var kA = Object.keys(rawProg.auxTaskStates);
    for (var ia = 0; ia < kA.length; ia++) {
      var ak = kA[ia];
      if (!knownAux[ak]) return { ok: false, path: "/progress/auxTaskStates/" + ak, error: "未知的 auxTaskStates ID" };
      if (!VALID_CAP_STATES[rawProg.auxTaskStates[ak]]) return { ok: false, path: "/progress/auxTaskStates/" + ak, error: "辅助状态枚举无效" };
    }
    Object.keys(knownAux).forEach(function (k) {
      var v = VALID_CAP_STATES[rawProg.auxTaskStates[k]] ? rawProg.auxTaskStates[k] : "todo";
      out.auxTaskStates[k] = v;
    });
    // Consistency check between done flags and auxTaskStates
    var auxConsistencyErr = null;
    Object.keys(knownD1).forEach(function (k) {
      if (out.d1Gates[k] && out.auxTaskStates[k] !== "independent") {
        if (strictKeys) auxConsistencyErr = "/progress/auxTaskStates/" + k;
        else out.auxTaskStates[k] = "independent";
      } else if (!out.d1Gates[k] && out.auxTaskStates[k] === "independent") {
        if (strictKeys) auxConsistencyErr = "/progress/auxTaskStates/" + k;
        else out.auxTaskStates[k] = "todo";
      }
    });
    Object.keys(knownV2).forEach(function (k) {
      if (out.v2Tasks[k].done && out.auxTaskStates[k] !== "independent") {
        if (strictKeys) auxConsistencyErr = "/progress/auxTaskStates/" + k;
        else out.auxTaskStates[k] = "independent";
      } else if (!out.v2Tasks[k].done && out.auxTaskStates[k] === "independent") {
        if (strictKeys) auxConsistencyErr = "/progress/auxTaskStates/" + k;
        else out.auxTaskStates[k] = "todo";
      }
    });
    Object.keys(knownMarch).forEach(function (k) {
      if (out.marchWeek1[k] && out.auxTaskStates[k] !== "independent") {
        if (strictKeys) auxConsistencyErr = "/progress/auxTaskStates/" + k;
        else out.auxTaskStates[k] = "independent";
      } else if (!out.marchWeek1[k] && out.auxTaskStates[k] === "independent") {
        if (strictKeys) auxConsistencyErr = "/progress/auxTaskStates/" + k;
        else out.auxTaskStates[k] = "todo";
      }
    });
    if (auxConsistencyErr) {
      return { ok: false, path: auxConsistencyErr, error: "辅助能力状态与完成标记不一致" };
    }

    // timeLogs (Route B hours preserved natively — never converted to minutes!)
    if (!Array.isArray(rawProg.timeLogs)) return { ok: false, path: "/progress/timeLogs", error: "timeLogs 必须是数组" };
    var seenRLogs = Object.create(null);
    for (var rl = 0; rl < rawProg.timeLogs.length; rl++) {
      var l = rawProg.timeLogs[rl];
      var lPath = "/progress/timeLogs/" + rl;
      if (!isPlainObject(l)) return { ok: false, path: lPath, error: "学时流水无效" };
      if (strictKeys) {
        var rlkc = checkAllowedKeys(l, { id: true, date: true, track: true, hours: true, note: true, createdAt: true, updatedAt: true }, lPath);
        if (!rlkc.ok) return rlkc;
      }
      if (typeof l.id !== "string" || !l.id) return { ok: false, path: lPath + "/id", error: "流水缺少编号" };
      var wireId = mapId ? mapId("log", l.id) : l.id;
      if (strictKeys && !WIRE_LOG_ID_RE.test(wireId)) {
        return { ok: false, path: lPath + "/id", error: "路线 B 流水云编号格式无效" };
      }
      if (seenRLogs[wireId]) return { ok: false, path: lPath + "/id", code: "DUPLICATE_ID", error: "重复的学时流水编号" };
      seenRLogs[wireId] = true;
      if (typeof l.date !== "string" || !P.isValidIsoDate(l.date)) return { ok: false, path: lPath + "/date", error: "流水日期无效" };
      if (typeof l.track !== "string" || !knownTracks[l.track]) return { ok: false, path: lPath + "/track", error: "流水方向无效" };
      if (typeof l.hours !== "number" || !Number.isFinite(l.hours) || l.hours <= 0 || l.hours > 24) {
        return { ok: false, path: lPath + "/hours", error: "流水小时数超出 (0, 24]" };
      }
      var lnote = l.note === undefined ? "" : l.note;
      if (typeof lnote !== "string" || lnote.length > 1000) return { ok: false, path: lPath + "/note", error: "流水备注过长" };
      var lca = isValidIsoTimestampStr(l.createdAt) ? l.createdAt : null;
      var lua = isValidIsoTimestampStr(l.updatedAt) ? l.updatedAt : lca;
      if (!lca || !lua) return { ok: false, path: lPath + "/createdAt", error: "流水时间戳无效" };
      out.timeLogs.push({
        id: wireId,
        date: l.date,
        track: l.track,
        hours: l.hours,
        note: lnote,
        createdAt: lca,
        updatedAt: lua
      });
    }

    // dailyNotes
    if (!isPlainObject(rawProg.dailyNotes)) return { ok: false, path: "/progress/dailyNotes", error: "dailyNotes 无效" };
    var dkR = Object.keys(rawProg.dailyNotes);
    for (var dr = 0; dr < dkR.length; dr++) {
      var dStr = dkR[dr];
      if (!P.isValidIsoDate(dStr)) return { ok: false, path: "/progress/dailyNotes/" + dStr, error: "复盘日期无效" };
      var dv = rawProg.dailyNotes[dStr];
      if (!isPlainObject(dv)) return { ok: false, path: "/progress/dailyNotes/" + dStr, error: "复盘记录无效" };
      if (strictKeys) {
        var rdkc = checkAllowedKeys(dv, { win: true, blocker: true }, "/progress/dailyNotes/" + dStr);
        if (!rdkc.ok) return rdkc;
      }
      var rwin = dv.win === undefined ? "" : dv.win;
      var rblk = dv.blocker === undefined ? "" : dv.blocker;
      if (typeof rwin !== "string" || rwin.length > 2000 || typeof rblk !== "string" || rblk.length > 2000) {
        return { ok: false, path: "/progress/dailyNotes/" + dStr, error: "复盘文本超长" };
      }
      out.dailyNotes[dStr] = { win: rwin, blocker: rblk };
    }

    // exams (explicitly strips cloudReopenOk / cloudNoHardError / cloudBodyUnder270)
    if (!isPlainObject(rawProg.exams)) return { ok: false, path: "/progress/exams", error: "exams 无效" };
    var ekR = Object.keys(rawProg.exams);
    for (var er = 0; er < ekR.length; er++) {
      var eid = ekR[er];
      if (!knownExams[eid]) return { ok: false, path: "/progress/exams/" + eid, error: "未知的考试 ID" };
      var ex = rawProg.exams[eid];
      if (!isPlainObject(ex)) return { ok: false, path: "/progress/exams/" + eid, error: "考试记录无效" };
      if (strictKeys) {
        var xkc = checkAllowedKeys(ex, ROUTEB_EXAM_KEYS, "/progress/exams/" + eid);
        if (!xkc.ok) return xkc;
      }
      if (typeof ex.completed !== "boolean") return { ok: false, path: "/progress/exams/" + eid + "/completed", error: "exam.completed 必须为布尔" };
      var exDate = ex.date === undefined ? "" : ex.date;
      if (typeof exDate !== "string" || (exDate !== "" && !P.isValidIsoDate(exDate))) {
        return { ok: false, path: "/progress/exams/" + eid + "/date", error: "考试日期无效" };
      }
      var bMin = ex.bodyMinutes === undefined ? null : ex.bodyMinutes;
      var cMin = ex.checkMinutes === undefined ? null : ex.checkMinutes;
      var oSc = ex.objectiveScore === undefined ? null : ex.objectiveScore;
      if (bMin !== null && (typeof bMin !== "number" || !Number.isFinite(bMin) || bMin < 0 || bMin > 1440)) {
        return { ok: false, path: "/progress/exams/" + eid + "/bodyMinutes", error: "设计用时无效" };
      }
      if (cMin !== null && (typeof cMin !== "number" || !Number.isFinite(cMin) || cMin < 0 || cMin > 1440)) {
        return { ok: false, path: "/progress/exams/" + eid + "/checkMinutes", error: "检查用时无效" };
      }
      if (oSc !== null && (typeof oSc !== "number" || !Number.isFinite(oSc) || oSc < 0 || oSc > 100)) {
        return { ok: false, path: "/progress/exams/" + eid + "/objectiveScore", error: "客观题分数无效" };
      }
      var sgIn = isPlainObject(ex.submitChecklist) ? ex.submitChecklist : {};
      if (strictKeys) {
        var sgkc = checkAllowedKeys(sgIn, { sg1: true, sg2: true, sg3: true, sg4: true, sg5: true, sg6: true }, "/progress/exams/" + eid + "/submitChecklist");
        if (!sgkc.ok) return sgkc;
      }
      var sgOut = {};
      for (var si = 0; si < CANONICAL_SG_KEYS.length; si++) {
        var sk = CANONICAL_SG_KEYS[si];
        if (strictKeys && typeof sgIn[sk] !== "boolean") {
          return { ok: false, path: "/progress/exams/" + eid + "/submitChecklist/" + sk, error: "交卷检查项必须为布尔" };
        }
        sgOut[sk] = !!sgIn[sk];
      }
      var exNote = ex.notes === undefined ? "" : ex.notes;
      if (typeof exNote !== "string" || exNote.length > 4000) return { ok: false, path: "/progress/exams/" + eid + "/notes", error: "考试笔记过长" };
      out.exams[eid] = {
        completed: ex.completed,
        date: exDate,
        bodyMinutes: bMin,
        checkMinutes: cMin,
        objectiveScore: oSc,
        submitChecklist: sgOut,
        hasMajorRuleError: !!ex.hasMajorRuleError,
        hasMajorFootprintError: !!ex.hasMajorFootprintError,
        hasSubmitFailure: !!ex.hasSubmitFailure,
        nextDayFixed: !!ex.nextDayFixed,
        notes: exNote
      };
    }
    Object.keys(knownExams).forEach(function (eid) {
      if (!out.exams[eid]) {
        out.exams[eid] = {
          completed: false, date: "", bodyMinutes: null, checkMinutes: null, objectiveScore: null,
          submitChecklist: { sg1: false, sg2: false, sg3: false, sg4: false, sg5: false, sg6: false },
          hasMajorRuleError: false, hasMajorFootprintError: false, hasSubmitFailure: false, nextDayFixed: false, notes: ""
        };
      }
    });

    // quickSubmitGuard
    var qsgIn = isPlainObject(rawProg.quickSubmitGuard) ? rawProg.quickSubmitGuard : {};
    if (strictKeys) {
      var qkc = checkAllowedKeys(qsgIn, { sg1: true, sg2: true, sg3: true, sg4: true, sg5: true, sg6: true }, "/progress/quickSubmitGuard");
      if (!qkc.ok) return qkc;
    }
    CANONICAL_SG_KEYS.forEach(function (sk) { out.quickSubmitGuard[sk] = !!qsgIn[sk]; });

    // rubricMastery
    if (!isPlainObject(rawProg.rubricMastery)) return { ok: false, path: "/progress/rubricMastery", error: "rubricMastery 无效" };
    var rkList = Object.keys(rawProg.rubricMastery);
    for (var ri = 0; ri < rkList.length; ri++) {
      var rk = rkList[ri];
      if (!knownRubric[rk]) return { ok: false, path: "/progress/rubricMastery/" + rk, error: "未知的评分点 ID" };
      if (!VALID_RUBRIC_STATES[rawProg.rubricMastery[rk]]) return { ok: false, path: "/progress/rubricMastery/" + rk, error: "评分点状态无效" };
    }
    Object.keys(knownRubric).forEach(function (rk) {
      out.rubricMastery[rk] = VALID_RUBRIC_STATES[rawProg.rubricMastery[rk]] ? rawProg.rubricMastery[rk] : "unread";
    });

    // mistakes
    if (!Array.isArray(rawProg.mistakes)) return { ok: false, path: "/progress/mistakes", error: "mistakes 必须是数组" };
    var seenRMk = Object.create(null);
    for (var rm = 0; rm < rawProg.mistakes.length; rm++) {
      var mk = rawProg.mistakes[rm];
      var mPath = "/progress/mistakes/" + rm;
      if (!isPlainObject(mk)) return { ok: false, path: mPath, error: "错题无效" };
      if (strictKeys) {
        var rmkc = checkAllowedKeys(mk, { id: true, topicId: true, title: true, reason: true, mastered: true, archiveDate: true, createdAt: true }, mPath);
        if (!rmkc.ok) return rmkc;
      }
      if (typeof mk.id !== "string" || !mk.id) return { ok: false, path: mPath + "/id", error: "错题缺少编号" };
      var wMkId = mapId ? mapId("mistake", mk.id) : mk.id;
      if (strictKeys && !WIRE_MK_ID_RE.test(wMkId)) return { ok: false, path: mPath + "/id", error: "错题云编号格式无效" };
      if (seenRMk[wMkId]) return { ok: false, path: mPath + "/id", code: "DUPLICATE_ID", error: "重复的错题编号" };
      seenRMk[wMkId] = true;
      var mTop = typeof mk.topicId === "string" && mk.topicId ? mk.topicId : "unknown";
      var mTitle = mk.title === undefined ? "" : mk.title;
      var mReason = mk.reason === undefined ? "" : mk.reason;
      var mArch = mk.archiveDate === undefined ? "" : mk.archiveDate;
      if (typeof mTitle !== "string" || mTitle.length > 300 || typeof mReason !== "string" || mReason.length > 4000) {
        return { ok: false, path: mPath, error: "错题内容超长" };
      }
      if (typeof mArch !== "string" || (mArch !== "" && !P.isValidIsoDate(mArch))) {
        return { ok: false, path: mPath + "/archiveDate", error: "归档日期无效" };
      }
      if (!isValidIsoTimestampStr(mk.createdAt)) return { ok: false, path: mPath + "/createdAt", error: "错题创建时间无效" };
      out.mistakes.push({
        id: wMkId,
        topicId: mTop,
        title: mTitle,
        reason: mReason,
        mastered: !!mk.mastered,
        archiveDate: mArch,
        createdAt: mk.createdAt
      });
    }

    // fuseOverride & reason (NEVER allow force_open!)
    if (rawProg.fuseOverride !== "auto" && rawProg.fuseOverride !== "force_trip") {
      if (strictKeys) return { ok: false, path: "/progress/fuseOverride", error: "fuseOverride 仅允许 auto 或 force_trip" };
      out.fuseOverride = "auto";
    } else {
      out.fuseOverride = rawProg.fuseOverride;
    }
    var fReason = rawProg.fuseOverrideReason === undefined ? "" : rawProg.fuseOverrideReason;
    if (typeof fReason !== "string" || fReason.length > 1000) return { ok: false, path: "/progress/fuseOverrideReason", error: "fuseOverrideReason 超长" };
    out.fuseOverrideReason = fReason;

    // summerDecision (explicit 4 keys only!)
    var sd = isPlainObject(rawProg.summerDecision) ? rawProg.summerDecision : {};
    if (strictKeys) {
      var sdkc = checkAllowedKeys(sd, { stage: true, choice: true, v2AfterApril: true, note: true }, "/progress/summerDecision");
      if (!sdkc.ok) return sdkc;
    }
    var stage = VALID_SUMMER_STAGES[sd.stage] ? sd.stage : "undecided";
    var choice = VALID_SUMMER_CHOICES[sd.choice] ? sd.choice : "";
    var v2a = VALID_V2_AFTER[sd.v2AfterApril] ? sd.v2AfterApril : "pending";
    var sdNote = typeof sd.note === "string" ? sd.note : "";
    if (strictKeys && (!VALID_SUMMER_STAGES[sd.stage] || !VALID_SUMMER_CHOICES[sd.choice] || !VALID_V2_AFTER[sd.v2AfterApril] || typeof sd.note !== "string")) {
      return { ok: false, path: "/progress/summerDecision", error: "summerDecision 字段无效" };
    }
    if (sdNote.length > 2000) return { ok: false, path: "/progress/summerDecision/note", error: "summerDecision.note 超长" };
    out.summerDecision = { stage: stage, choice: choice, v2AfterApril: v2a, note: sdNote };

    // gpaLevel
    if (typeof rawProg.gpaLevel !== "string" || !knownGpa[rawProg.gpaLevel]) {
      return { ok: false, path: "/progress/gpaLevel", error: "gpaLevel 无效" };
    }
    out.gpaLevel = rawProg.gpaLevel;

    return { ok: true, progress: out };
  }

  function encodeLearning(source, opts) {
    var options = opts || {};
    var isLegacySource = !!source.isLegacy;
    var rawPlan = isLegacySource
      ? { kind: "study-plan", schemaVersion: 1, mode: "builtin", templateId: "route-b-140h", revision: P.getBuiltinRevision("route-b-140h") || "2026-12-26" }
      : source.plan;
    var rawProgress = isLegacySource ? source.state : source.progress;

    var planRes = rawPlan && rawPlan.mode === "builtin" ? projectBuiltinPlan(rawPlan) : projectGenericPlan(rawPlan);
    if (!planRes.ok) return planRes;

    var progRes = planRes.plan.mode === "builtin"
      ? projectRouteBProgressStrict(rawProgress, planRes.compiled.definition, { strictWire: false, mapLocalToWire: options.mapLocalToWire })
      : projectGenericProgressStrict(rawProgress, planRes.compiled, { strictWire: false, mapLocalToWire: options.mapLocalToWire });
    if (!progRes.ok) return progRes;

    var payload = {
      wireVersion: 1,
      plan: planRes.plan,
      progress: progRes.progress
    };
    var privacy = scanLearningPrivacy(payload, planRes.compiled.title);
    if (!privacy.ok) return privacy;

    var compactBytes = P.utf8ByteLength(JSON.stringify(payload));
    if (compactBytes > MAX_WIRE_BYTES) {
      return { ok: false, code: "TOO_LARGE", path: "/", error: "这份计划学习数据超过 2 MiB 云端上限，原数据已保留在本机，请导出备份。" };
    }

    return {
      ok: true,
      payload: payload,
      compiled: planRes.compiled,
      byteLen: compactBytes
    };
  }

  function validateWire(rawInput) {
    var obj = rawInput;
    if (typeof rawInput === "string") {
      if (P.utf8ByteLength(rawInput) > MAX_RESPONSE_BYTES) {
        return { ok: false, code: "TOO_LARGE", path: "/", error: "云端数据超出安全字节上限" };
      }
      var safe = P.scanJsonSafety(rawInput, 16);
      if (!safe.ok) return { ok: false, code: "UNSAFE_JSON", path: "/", error: "云端数据安全检查未通过：" + safe.error };
      try { obj = JSON.parse(rawInput); } catch (e) {
        return { ok: false, code: "INVALID_JSON", path: "/", error: "云端数据不是合法 JSON" };
      }
    }
    if (!isPlainObject(obj)) return { ok: false, code: "INVALID_WIRE", path: "/", error: "云端载荷必须是对象" };
    var topCheck = checkAllowedKeys(obj, { wireVersion: true, plan: true, progress: true }, "");
    if (!topCheck.ok) return Object.assign({ code: "UNKNOWN_FIELD" }, topCheck);
    if (obj.wireVersion !== 1) {
      return { ok: false, code: "NEWER_VERSION", path: "/wireVersion", error: "这份计划来自更新版本，请更新工作台后再打开。" };
    }

    var planRes = obj.plan && obj.plan.mode === "builtin" ? projectBuiltinPlan(obj.plan) : projectGenericPlan(obj.plan);
    if (!planRes.ok) return Object.assign({ code: planRes.code || "INVALID_PLAN" }, planRes);

    var progRes = planRes.plan.mode === "builtin"
      ? projectRouteBProgressStrict(obj.progress, planRes.compiled.definition, { strictWire: true })
      : projectGenericProgressStrict(obj.progress, planRes.compiled, { strictWire: true });
    if (!progRes.ok) return Object.assign({ code: progRes.code || "INVALID_PROGRESS" }, progRes);

    var cleanPayload = { wireVersion: 1, plan: planRes.plan, progress: progRes.progress };
    // Ensure zero silent content drift/truncation between incoming wire and cleaned projection
    if (stableStringify(obj) !== stableStringify(cleanPayload)) {
      return { ok: false, code: "WIRE_DRIFT", path: "/", error: "云端数据包含非规范字段或清洗后内容发生变化，已暂停同步并保留原件。" };
    }
    var compactBytes = P.utf8ByteLength(JSON.stringify(cleanPayload));
    if (compactBytes > MAX_WIRE_BYTES) {
      return { ok: false, code: "TOO_LARGE", path: "/", error: "云端计划体积超过 2 MiB 上限" };
    }
    return {
      ok: true,
      payload: cleanPayload,
      compiled: planRes.compiled,
      byteLen: compactBytes
    };
  }

  function combineLocalOnly(wirePayload, existingLocal, opts) {
    var options = opts || {};
    var mapWireToLocal = options.mapWireToLocal || null;
    var isLegacyTarget = !!options.isLegacyTarget;
    var val = validateWire(wirePayload);
    if (!val.ok) return val;

    var compiled = val.compiled;
    if (val.payload.plan.mode === "generic") {
      var base = S.createGenericProgress(compiled);
      var prev = existingLocal && existingLocal.progress ? existingLocal.progress : null;
      var timerHasUncommitted = !!(prev && prev.timer && (prev.timer.running || (Number(prev.timer.accumulatedSec) || 0) > 0));
      var timerTrackRemoved = !!(timerHasUncommitted && prev.timer.trackId && !compiled.tracksById[prev.timer.trackId]);
      var timerTaskRemoved = !!(timerHasUncommitted && prev.timer.taskId && !compiled.tasksById[prev.timer.taskId]);
      var timerTaskTrackChanged = !!(timerHasUncommitted && prev.timer.taskId && compiled.tasksById[prev.timer.taskId] && prev.timer.trackId && compiled.tasksById[prev.timer.taskId].trackId !== prev.timer.trackId);

      // Preserve device-only fields (view, date, timer, teamProfile)
      if (prev) {
        if (typeof prev.activeView === "string" && compiled.visibleViews.indexOf(prev.activeView) !== -1) {
          base.activeView = prev.activeView;
        }
        if (typeof prev.selectedDate === "string") base.selectedDate = prev.selectedDate;
        if (isPlainObject(prev.timer)) {
          base.timer = cloneDeep(prev.timer);
          if (!timerHasUncommitted) {
            if (!compiled.tracksById[base.timer.trackId]) {
              base.timer.trackId = compiled.tracks[0] ? compiled.tracks[0].id : "c1";
            }
            if (base.timer.taskId && !compiled.tasksById[base.timer.taskId]) {
              base.timer.taskId = null;
            }
          }
        }
        if (isPlainObject(prev.teamProfile)) base.teamProfile = cloneDeep(prev.teamProfile);
      }

      base.tasks = cloneDeep(val.payload.progress.tasks);
      base.timeLogs = val.payload.progress.timeLogs.map(function (l) {
        var copy = cloneDeep(l);
        if (mapWireToLocal) copy.id = mapWireToLocal("log", l.id);
        return copy;
      });
      base.dailyNotes = cloneDeep(val.payload.progress.dailyNotes);
      base.events = cloneDeep(val.payload.progress.events);
      base.mistakes = val.payload.progress.mistakes.map(function (m) {
        var copy = cloneDeep(m);
        if (mapWireToLocal) copy.id = mapWireToLocal("mistake", m.id);
        return copy;
      });

      return {
        ok: true,
        plan: cloneDeep(val.payload.plan),
        compiled: compiled,
        progress: base,
        timerTaskRemoved: timerTaskRemoved,
        timerBindingConflict: timerTaskRemoved || timerTrackRemoved || timerTaskTrackChanged
      };
    }

    // Route B (legacy target OR builtin demo copy)
    var def = compiled.definition;
    var fresh = S.createDefaultRouteBState(def);
    var prevState = existingLocal ? (isLegacyTarget ? existingLocal : existingLocal.progress) : null;
    if (prevState) {
      if (typeof prevState.activeView === "string") fresh.activeView = prevState.activeView;
      if (typeof prevState.selectedDate === "string") fresh.selectedDate = prevState.selectedDate;
      if (isPlainObject(prevState.timer)) fresh.timer = cloneDeep(prevState.timer);
      if (isPlainObject(prevState.teamProfile)) fresh.teamProfile = cloneDeep(prevState.teamProfile);
      if (isLegacyTarget && isPlainObject(prevState.unlockedMocks)) fresh.unlockedMocks = cloneDeep(prevState.unlockedMocks);
      if (isLegacyTarget && isPlainObject(prevState.feishuSync)) fresh.feishuSync = cloneDeep(prevState.feishuSync);
    }

    var wp = val.payload.progress;
    fresh.d1Gates = cloneDeep(wp.d1Gates);
    fresh.tasks = cloneDeep(wp.tasks);
    fresh.auxTaskStates = cloneDeep(wp.auxTaskStates);
    fresh.dailyNotes = cloneDeep(wp.dailyNotes);
    fresh.quickSubmitGuard = cloneDeep(wp.quickSubmitGuard);
    fresh.rubricMastery = cloneDeep(wp.rubricMastery);
    fresh.v2Tasks = cloneDeep(wp.v2Tasks);
    fresh.fuseOverride = wp.fuseOverride;
    fresh.fuseOverrideReason = wp.fuseOverrideReason;
    fresh.marchWeek1 = cloneDeep(wp.marchWeek1);
    fresh.summerDecision = cloneDeep(wp.summerDecision);
    fresh.gpaLevel = wp.gpaLevel;

    // Preserve per-exam local-only Feishu booleans on legacy machine
    Object.keys(fresh.exams).forEach(function (eid) {
      var srcEx = wp.exams[eid];
      var prevEx = prevState && prevState.exams ? prevState.exams[eid] : null;
      if (srcEx) {
        fresh.exams[eid] = Object.assign({}, cloneDeep(srcEx), {
          cloudReopenOk: isLegacyTarget && prevEx ? !!prevEx.cloudReopenOk : false,
          cloudNoHardError: isLegacyTarget && prevEx ? !!prevEx.cloudNoHardError : false,
          cloudBodyUnder270: isLegacyTarget && prevEx ? !!prevEx.cloudBodyUnder270 : false
        });
      }
    });

    // Preserve local-only feishuRecordId/rawDate/rawTrack on matched local IDs
    var prevLogsById = Object.create(null);
    if (prevState && Array.isArray(prevState.timeLogs)) {
      prevState.timeLogs.forEach(function (pl) { if (pl && pl.id) prevLogsById[pl.id] = pl; });
    }
    fresh.timeLogs = wp.timeLogs.map(function (wl) {
      var localId = mapWireToLocal ? mapWireToLocal("log", wl.id) : wl.id;
      var old = prevLogsById[localId];
      return {
        id: localId,
        feishuRecordId: isLegacyTarget && old ? String(old.feishuRecordId || "") : "",
        date: wl.date,
        rawDate: isLegacyTarget && old ? String(old.rawDate || wl.date) : wl.date,
        track: wl.track,
        rawTrack: isLegacyTarget && old ? String(old.rawTrack || "") : "",
        hours: wl.hours,
        note: wl.note,
        createdAt: wl.createdAt,
        updatedAt: wl.updatedAt
      };
    });

    var prevMksById = Object.create(null);
    if (prevState && Array.isArray(prevState.mistakes)) {
      prevState.mistakes.forEach(function (pm) { if (pm && pm.id) prevMksById[pm.id] = pm; });
    }
    fresh.mistakes = wp.mistakes.map(function (wm) {
      var localId = mapWireToLocal ? mapWireToLocal("mistake", wm.id) : wm.id;
      var old = prevMksById[localId];
      return {
        id: localId,
        feishuRecordId: isLegacyTarget && old ? String(old.feishuRecordId || "") : "",
        topicId: wm.topicId,
        rawTopic: isLegacyTarget && old ? String(old.rawTopic || "") : "",
        title: wm.title,
        reason: wm.reason,
        mastered: wm.mastered,
        archiveDate: wm.archiveDate,
        createdAt: wm.createdAt
      };
    });

    return {
      ok: true,
      plan: cloneDeep(val.payload.plan),
      compiled: isLegacyTarget ? P.compileRouteB(def, { isLegacy: true, diskAvailable: true }) : compiled,
      progress: fresh,
      timerTaskRemoved: false
    };
  }

  /* =========================================================================
   * PART 2: THREE-WAY MERGE ENGINE (Section 3.4)
   * ========================================================================= */

  function isAbsent(v) {
    return v === ABSENT;
  }

  function unitCanonical(v, ignoreTimestamps) {
    if (isAbsent(v)) return "__ABSENT__";
    if (!ignoreTimestamps || !isPlainObject(v)) return stableStringify(v);
    var copy = {};
    Object.keys(v).forEach(function (k) {
      if (k === "updatedAt") return;
      copy[k] = v[k];
    });
    return stableStringify(copy);
  }

  function pickLaterTimestamp(a, b) {
    var ta = typeof a === "string" ? Date.parse(a) : NaN;
    var tb = typeof b === "string" ? Date.parse(b) : NaN;
    if (Number.isFinite(ta) && Number.isFinite(tb)) return tb > ta ? b : a;
    return b || a || null;
  }

  function resolveUnit(baseVal, localVal, remoteVal, opts) {
    var ignoreTs = !!(opts && opts.ignoreTimestamps);
    var cB = unitCanonical(baseVal, ignoreTs);
    var cL = unitCanonical(localVal, ignoreTs);
    var cR = unitCanonical(remoteVal, ignoreTs);

    if (cL === cR) {
      if (isAbsent(localVal)) return { status: "same", value: ABSENT };
      var merged = cloneDeep(localVal);
      if (ignoreTs && isPlainObject(merged) && isPlainObject(remoteVal) && hasOwn(merged, "updatedAt")) {
        merged.updatedAt = pickLaterTimestamp(localVal.updatedAt, remoteVal.updatedAt);
      }
      return { status: "same", value: merged };
    }
    if (cL === cB) {
      return { status: "take_remote", value: isAbsent(remoteVal) ? ABSENT : cloneDeep(remoteVal) };
    }
    if (cR === cB) {
      return { status: "take_local", value: isAbsent(localVal) ? ABSENT : cloneDeep(localVal) };
    }
    return { status: "conflict" };
  }

  function summarizeLogItem(l, isRouteB) {
    if (isAbsent(l) || !l) return "（已删除）";
    var dur = isRouteB ? (l.hours + " 小时") : (l.minutes + " 分钟");
    return l.date + " · " + dur + (l.note ? (" · " + l.note.slice(0, 30)) : "");
  }

  function summarizeMistakeItem(m) {
    if (isAbsent(m) || !m) return "（已删除）";
    return (m.mastered ? "[已掌握] " : "[未掌握] ") + (m.title || m.id);
  }

  function summarizeExamItem(ex, isRouteB) {
    if (isAbsent(ex) || !ex) return "（未记录）";
    if (isRouteB) {
      return (ex.completed ? "已完成" : "未完成") +
        (ex.objectiveScore !== null ? (" · 客观 " + ex.objectiveScore + " 分") : "") +
        (ex.bodyMinutes !== null ? (" · 设计 " + ex.bodyMinutes + " 分钟") : "");
    }
    return (ex.completed ? "已完成" : "未完成") +
      (ex.score !== null ? (" · " + ex.score + " 分") : "") +
      (ex.elapsedMinutes !== null ? (" · " + ex.elapsedMinutes + " 分钟") : "");
  }

  function mergeThreeWay(basePayload, localPayload, remotePayload, opts) {
    var options = opts || {};
    var feishuLinkedLogIds = options.feishuLinkedLogIds || Object.create(null);
    var feishuLinkedMkIds = options.feishuLinkedMkIds || Object.create(null);
    var conflicts = [];
    var removals = [];
    var possibleDuplicates = [];

    if (!basePayload || !localPayload || !remotePayload) {
      return { ok: false, conflicts: [{ kind: "baseline", path: "/", label: "缺少共同基线", localSummary: "本机版本", remoteSummary: "云端版本" }] };
    }
    if (localPayload.plan.mode !== remotePayload.plan.mode || basePayload.plan.mode !== localPayload.plan.mode) {
      return { ok: false, conflicts: [{ kind: "plan", path: "/plan", label: "计划类型不同", localSummary: localPayload.plan.mode, remoteSummary: remotePayload.plan.mode }] };
    }

    // 1. Plan definition
    var planRes = resolveUnit(basePayload.plan, localPayload.plan, remotePayload.plan, {});
    var mergedPlan;
    if (planRes.status === "conflict") {
      conflicts.push({
        kind: "plan",
        path: "/plan",
        label: "计划安排（标题/日期/方向/任务定义）",
        localSummary: localPayload.plan.title || "本机定义",
        remoteSummary: remotePayload.plan.title || "云端定义",
        localValue: localPayload.plan,
        remoteValue: remotePayload.plan
      });
      mergedPlan = cloneDeep(localPayload.plan);
    } else {
      mergedPlan = cloneDeep(planRes.value);
    }

    var isRouteB = mergedPlan.mode === "builtin";
    var bp = basePayload.progress;
    var lp = localPayload.progress;
    var rp = remotePayload.progress;
    var mergedProg = isRouteB
      ? {
          schemaVersion: 2,
          d1Gates: {}, tasks: {}, auxTaskStates: {}, timeLogs: [], dailyNotes: {},
          exams: {}, quickSubmitGuard: {}, rubricMastery: {}, mistakes: [],
          v2Tasks: {}, fuseOverride: "auto", fuseOverrideReason: "",
          marchWeek1: {}, summerDecision: {}, gpaLevel: "normal"
        }
      : {
          progressVersion: 1,
          tasks: {}, timeLogs: [], dailyNotes: {}, events: {}, mistakes: []
        };

    // Helper: merge keyed objects
    function mergeRecordMap(bMap, lMap, rMap, outMap, unitKind, pathPrefix, labelFn, summaryFn, ignoreTs) {
      var keySet = Object.create(null);
      Object.keys(bMap || {}).forEach(function (k) { keySet[k] = true; });
      Object.keys(lMap || {}).forEach(function (k) { keySet[k] = true; });
      Object.keys(rMap || {}).forEach(function (k) { keySet[k] = true; });
      Object.keys(keySet).sort(codeUnitCompare).forEach(function (k) {
        var bv = hasOwn(bMap || {}, k) ? bMap[k] : ABSENT;
        var lv = hasOwn(lMap || {}, k) ? lMap[k] : ABSENT;
        var rv = hasOwn(rMap || {}, k) ? rMap[k] : ABSENT;
        var res = resolveUnit(bv, lv, rv, { ignoreTimestamps: ignoreTs });
        if (res.status === "conflict") {
          conflicts.push({
            kind: unitKind,
            id: k,
            path: pathPrefix + "/" + k,
            label: labelFn(k),
            localSummary: summaryFn(lv),
            remoteSummary: summaryFn(rv),
            localValue: isAbsent(lv) ? null : cloneDeep(lv),
            remoteValue: isAbsent(rv) ? null : cloneDeep(rv)
          });
          if (!isAbsent(lv)) outMap[k] = cloneDeep(lv);
        } else if (!isAbsent(res.value)) {
          outMap[k] = res.value;
        }
      });
    }

    // Helper: merge arrays keyed by .id (timeLogs, mistakes)
    function mergeIdArray(bArr, lArr, rArr, kind, pathPrefix, feishuLinkedSet, summaryFn) {
      var bById = Object.create(null), lById = Object.create(null), rById = Object.create(null);
      var order = [];
      var seenOrder = Object.create(null);
      (lArr || []).forEach(function (x) { lById[x.id] = x; if (!seenOrder[x.id]) { seenOrder[x.id] = true; order.push(x.id); } });
      (rArr || []).slice().sort(function (a, b) {
        var tc = codeUnitCompare(a.createdAt || "", b.createdAt || "");
        return tc !== 0 ? tc : codeUnitCompare(a.id, b.id);
      }).forEach(function (x) { rById[x.id] = x; if (!seenOrder[x.id]) { seenOrder[x.id] = true; order.push(x.id); } });
      (bArr || []).forEach(function (x) { bById[x.id] = x; if (!seenOrder[x.id]) { seenOrder[x.id] = true; order.push(x.id); } });

      var out = [];
      var localAdded = [];
      var remoteAdded = [];
      for (var i = 0; i < order.length; i++) {
        var id = order[i];
        var bv = hasOwn(bById, id) ? bById[id] : ABSENT;
        var lv = hasOwn(lById, id) ? lById[id] : ABSENT;
        var rv = hasOwn(rById, id) ? rById[id] : ABSENT;
        var res = resolveUnit(bv, lv, rv, { ignoreTimestamps: true });
        if (res.status === "conflict") {
          var isDelEdit = (!isAbsent(bv) && (isAbsent(lv) || isAbsent(rv)));
          conflicts.push({
            kind: kind,
            id: id,
            path: pathPrefix + "/" + id,
            label: (kind === "timeLog" ? "同一条学习记录" : "同一条错题") + (isDelEdit ? "（一边删除、另一边修改）" : ""),
            localSummary: summaryFn(lv),
            remoteSummary: summaryFn(rv),
            localValue: isAbsent(lv) ? null : cloneDeep(lv),
            remoteValue: isAbsent(rv) ? null : cloneDeep(rv)
          });
          if (!isAbsent(lv)) out.push(cloneDeep(lv));
        } else if (isAbsent(res.value)) {
          // Deletion on one or both sides
          if (!isAbsent(bv) && !(isAbsent(lv) && isAbsent(rv))) {
            var deletedBy = isAbsent(lv) ? "local" : "remote";
            if (deletedBy === "remote" && feishuLinkedSet[id]) {
              // Spec 3.3 #5: Remote deletion of a Feishu-linked item MUST require manual review!
              conflicts.push({
                kind: kind,
                id: id,
                path: pathPrefix + "/" + id,
                label: (kind === "timeLog" ? "已关联飞书的打卡记录" : "已关联飞书的错题") + "（云端已删除）",
                localSummary: summaryFn(lv),
                remoteSummary: "（云端已删除）",
                localValue: cloneDeep(lv),
                remoteValue: null
              });
              out.push(cloneDeep(lv));
            } else {
              removals.push({ kind: kind, id: id, deletedBy: deletedBy, summary: summaryFn(bv) });
            }
          }
        } else {
          out.push(res.value);
          if (isAbsent(bv) && !isAbsent(lv) && isAbsent(rv)) localAdded.push(res.value);
          if (isAbsent(bv) && isAbsent(lv) && !isAbsent(rv)) remoteAdded.push(res.value);
        }
      }

      // Flag possible duplicates across distinct newly added log IDs (NEVER auto-dedup!)
      if (kind === "timeLog" && localAdded.length > 0 && remoteAdded.length > 0) {
        localAdded.forEach(function (la) {
          remoteAdded.forEach(function (ra) {
            var sameDur = isRouteB ? (la.hours === ra.hours && la.track === ra.track) : (la.minutes === ra.minutes && la.trackId === ra.trackId);
            if (la.date === ra.date && sameDur) {
              possibleDuplicates.push({ date: la.date, localId: la.id, remoteId: ra.id, summary: summaryFn(la) });
            }
          });
        });
      }
      return out;
    }

    // 2. Daily notes (win & blocker merged separately per date!)
    var noteDates = Object.create(null);
    Object.keys(bp.dailyNotes || {}).forEach(function (d) { noteDates[d] = true; });
    Object.keys(lp.dailyNotes || {}).forEach(function (d) { noteDates[d] = true; });
    Object.keys(rp.dailyNotes || {}).forEach(function (d) { noteDates[d] = true; });
    Object.keys(noteDates).sort(codeUnitCompare).forEach(function (d) {
      var bn = hasOwn(bp.dailyNotes || {}, d) ? bp.dailyNotes[d] : null;
      var ln = hasOwn(lp.dailyNotes || {}, d) ? lp.dailyNotes[d] : null;
      var rn = hasOwn(rp.dailyNotes || {}, d) ? rp.dailyNotes[d] : null;
      var bWin = bn ? bn.win : ABSENT, lWin = ln ? ln.win : ABSENT, rWin = rn ? rn.win : ABSENT;
      var bBlk = bn ? bn.blocker : ABSENT, lBlk = ln ? ln.blocker : ABSENT, rBlk = rn ? rn.blocker : ABSENT;
      var wRes = resolveUnit(bWin, lWin, rWin, {});
      var kRes = resolveUnit(bBlk, lBlk, rBlk, {});
      if (wRes.status === "conflict") {
        conflicts.push({
          kind: "dailyNote",
          pickable: true,
          id: d + ":win",
          path: "/progress/dailyNotes/" + d + "/win",
          label: d + " 今日收获",
          localSummary: isAbsent(lWin) ? "（未填写）" : (lWin === "" ? "（空）" : lWin),
          remoteSummary: isAbsent(rWin) ? "（未填写）" : (rWin === "" ? "（空）" : rWin),
          localPresent: !isAbsent(lWin),
          remotePresent: !isAbsent(rWin),
          localValue: isAbsent(lWin) ? "" : lWin,
          remoteValue: isAbsent(rWin) ? "" : rWin
        });
      }
      if (kRes.status === "conflict") {
        conflicts.push({
          kind: "dailyNote",
          pickable: true,
          id: d + ":blocker",
          path: "/progress/dailyNotes/" + d + "/blocker",
          label: d + " 今日卡点",
          localSummary: isAbsent(lBlk) ? "（未填写）" : (lBlk === "" ? "（空）" : lBlk),
          remoteSummary: isAbsent(rBlk) ? "（未填写）" : (rBlk === "" ? "（空）" : rBlk),
          localPresent: !isAbsent(lBlk),
          remotePresent: !isAbsent(rBlk),
          localValue: isAbsent(lBlk) ? "" : lBlk,
          remoteValue: isAbsent(rBlk) ? "" : rBlk
        });
      }
      var finalWinAbsent = wRes.status === "conflict" ? isAbsent(lWin) : isAbsent(wRes.value);
      var finalBlkAbsent = kRes.status === "conflict" ? isAbsent(lBlk) : isAbsent(kRes.value);
      var finalWin = wRes.status === "conflict" ? (isAbsent(lWin) ? "" : lWin) : (isAbsent(wRes.value) ? "" : wRes.value);
      var finalBlk = kRes.status === "conflict" ? (isAbsent(lBlk) ? "" : lBlk) : (isAbsent(kRes.value) ? "" : kRes.value);
      if (!(finalWinAbsent && finalBlkAbsent)) {
        mergedProg.dailyNotes[d] = { win: finalWin, blocker: finalBlk };
      }
    });

    // 3. Time logs & mistakes
    mergedProg.timeLogs = mergeIdArray(bp.timeLogs, lp.timeLogs, rp.timeLogs, "timeLog", "/progress/timeLogs", feishuLinkedLogIds, function (l) {
      return summarizeLogItem(l, isRouteB);
    });
    mergedProg.mistakes = mergeIdArray(bp.mistakes, lp.mistakes, rp.mistakes, "mistake", "/progress/mistakes", feishuLinkedMkIds, summarizeMistakeItem);

    // 4. Mode-specific units
    if (!isRouteB) {
      var taskTitles = Object.create(null);
      (mergedPlan.tasks || []).forEach(function (t) { taskTitles[t.id] = t.title; });
      var eventTitles = Object.create(null);
      (mergedPlan.events || []).forEach(function (e) { eventTitles[e.id] = e.title; });

      mergeRecordMap(bp.tasks, lp.tasks, rp.tasks, mergedProg.tasks, "task", "/progress/tasks",
        function (id) { return "任务「" + (taskTitles[id] || id) + "」"; },
        function (v) { return isAbsent(v) ? "未完成" : (v.status === "done" ? "已完成" : "未完成"); },
        true
      );
      mergeRecordMap(bp.events, lp.events, rp.events, mergedProg.events, "event", "/progress/events",
        function (id) { return "考试/节点「" + (eventTitles[id] || id) + "」"; },
        function (v) { return summarizeExamItem(v, false); },
        false
      );
    } else {
      var def = P.getBuiltinRouteB();
      var rbTaskTitles = Object.create(null);
      def.weeks.forEach(function (w) { w.tasks.forEach(function (t) { rbTaskTitles[t.id] = t.title; }); });
      var rbExamTitles = Object.create(null);
      def.exams.forEach(function (ex) { rbExamTitles[ex.id] = ex.name; });

      mergeRecordMap(bp.tasks, lp.tasks, rp.tasks, mergedProg.tasks, "task", "/progress/tasks",
        function (id) { return "任务「" + (rbTaskTitles[id] || id) + "」"; },
        function (v) { return isAbsent(v) ? "todo" : (v.status + (v.ironLawChecked ? "（已确认独立完成）" : "")); },
        true
      );
      mergeRecordMap(bp.exams, lp.exams, rp.exams, mergedProg.exams, "exam", "/progress/exams",
        function (id) { return "模考「" + (rbExamTitles[id] || id) + "」"; },
        function (v) { return summarizeExamItem(v, true); },
        false
      );

      // Bundled aux units: d1Gates/aux, v2Tasks/aux, marchWeek1/aux
      def.d1Gates.forEach(function (g) {
        var bBundle = { done: bp.d1Gates[g.id], aux: bp.auxTaskStates[g.id] };
        var lBundle = { done: lp.d1Gates[g.id], aux: lp.auxTaskStates[g.id] };
        var rBundle = { done: rp.d1Gates[g.id], aux: rp.auxTaskStates[g.id] };
        var res = resolveUnit(bBundle, lBundle, rBundle, {});
        if (res.status === "conflict") {
          conflicts.push({ kind: "d1Gate", id: g.id, path: "/progress/d1Gates/" + g.id, label: "D1 门禁「" + g.title + "」", localSummary: lBundle.aux, remoteSummary: rBundle.aux, localValue: lBundle, remoteValue: rBundle });
          mergedProg.d1Gates[g.id] = lBundle.done;
          mergedProg.auxTaskStates[g.id] = lBundle.aux;
        } else {
          mergedProg.d1Gates[g.id] = res.value.done;
          mergedProg.auxTaskStates[g.id] = res.value.aux;
        }
      });

      def.v2Tasks.forEach(function (v) {
        var bBundle = { v2: bp.v2Tasks[v.id], aux: bp.auxTaskStates[v.id] };
        var lBundle = { v2: lp.v2Tasks[v.id], aux: lp.auxTaskStates[v.id] };
        var rBundle = { v2: rp.v2Tasks[v.id], aux: rp.auxTaskStates[v.id] };
        var res = resolveUnit(bBundle, lBundle, rBundle, {});
        if (res.status === "conflict") {
          conflicts.push({ kind: "v2Task", id: v.id, path: "/progress/v2Tasks/" + v.id, label: "V2.0 预研项「" + v.title + "」", localSummary: lBundle.v2.done ? "已完成" : "未完成", remoteSummary: rBundle.v2.done ? "已完成" : "未完成", localValue: lBundle, remoteValue: rBundle });
          mergedProg.v2Tasks[v.id] = cloneDeep(lBundle.v2);
          mergedProg.auxTaskStates[v.id] = lBundle.aux;
        } else {
          mergedProg.v2Tasks[v.id] = cloneDeep(res.value.v2);
          mergedProg.auxTaskStates[v.id] = res.value.aux;
        }
      });

      def.marchWeek1Checklist.forEach(function (m) {
        var bBundle = { done: bp.marchWeek1[m.id], aux: bp.auxTaskStates[m.id] };
        var lBundle = { done: lp.marchWeek1[m.id], aux: lp.auxTaskStates[m.id] };
        var rBundle = { done: rp.marchWeek1[m.id], aux: rp.auxTaskStates[m.id] };
        var res = resolveUnit(bBundle, lBundle, rBundle, {});
        if (res.status === "conflict") {
          conflicts.push({ kind: "marchWeek1", pickable: true, id: m.id, path: "/progress/marchWeek1/" + m.id, label: "三月首周「" + (m.text || m.id) + "」", localSummary: lBundle.aux, remoteSummary: rBundle.aux, localValue: lBundle, remoteValue: rBundle });
          mergedProg.marchWeek1[m.id] = lBundle.done;
          mergedProg.auxTaskStates[m.id] = lBundle.aux;
        } else {
          mergedProg.marchWeek1[m.id] = res.value.done;
          mergedProg.auxTaskStates[m.id] = res.value.aux;
        }
      });

      mergeRecordMap(bp.rubricMastery, lp.rubricMastery, rp.rubricMastery, mergedProg.rubricMastery, "rubric", "/progress/rubricMastery",
        function (id) { return "评分点 " + id; },
        function (v) { return String(v); },
        false
      );
      mergeRecordMap(bp.quickSubmitGuard, lp.quickSubmitGuard, rp.quickSubmitGuard, mergedProg.quickSubmitGuard, "quickSubmitGuard", "/progress/quickSubmitGuard",
        function (id) { return "交卷核对 " + id; },
        function (v) { return v ? "已勾" : "未勾"; },
        false
      );

      // fuseOverride + fuseOverrideReason bundled; also conflict if ex_m1 changed on one side while fuseOverride changed on the other!
      var bFuse = { override: bp.fuseOverride, reason: bp.fuseOverrideReason };
      var lFuse = { override: lp.fuseOverride, reason: lp.fuseOverrideReason };
      var rFuse = { override: rp.fuseOverride, reason: rp.fuseOverrideReason };
      var fuseRes = resolveUnit(bFuse, lFuse, rFuse, {});
      var m1LocalChanged = unitCanonical(bp.exams.ex_m1) !== unitCanonical(lp.exams.ex_m1);
      var m1RemoteChanged = unitCanonical(bp.exams.ex_m1) !== unitCanonical(rp.exams.ex_m1);
      var fuseLocalChanged = unitCanonical(bFuse) !== unitCanonical(lFuse);
      var fuseRemoteChanged = unitCanonical(bFuse) !== unitCanonical(rFuse);
      if (fuseRes.status === "conflict" || (m1LocalChanged && fuseRemoteChanged) || (m1RemoteChanged && fuseLocalChanged)) {
        var lfEval = S.evaluateMock1Fuse(S.normalizeRouteB(lp, def));
        var rfEval = S.evaluateMock1Fuse(S.normalizeRouteB(rp, def));
        conflicts.push({
          kind: "fuse",
          pickable: true,
          path: "/progress/fuseOverride",
          label: "模考 1 熔断与预研取消状态（含重算结论）",
          localSummary: (lFuse.override === "force_trip" ? ("已取消：" + (lFuse.reason || "手动")) : "自动判定") + " → 重算：" + lfEval.status,
          remoteSummary: (rFuse.override === "force_trip" ? ("已取消：" + (rFuse.reason || "手动")) : "自动判定") + " → 重算：" + rfEval.status,
          localValue: lFuse,
          remoteValue: rFuse,
          coupledExamLocal: cloneDeep(lp.exams.ex_m1),
          coupledExamRemote: cloneDeep(rp.exams.ex_m1)
        });
        mergedProg.fuseOverride = lFuse.override;
        mergedProg.fuseOverrideReason = lFuse.reason;
      } else {
        mergedProg.fuseOverride = fuseRes.value.override;
        mergedProg.fuseOverrideReason = fuseRes.value.reason;
      }

      var sdRes = resolveUnit(bp.summerDecision, lp.summerDecision, rp.summerDecision, {});
      if (sdRes.status === "conflict") {
        conflicts.push({ kind: "summerDecision", path: "/progress/summerDecision", label: "暑期竞赛与投板决策", localSummary: lp.summerDecision.stage + "/" + lp.summerDecision.choice, remoteSummary: rp.summerDecision.stage + "/" + rp.summerDecision.choice, localValue: lp.summerDecision, remoteValue: rp.summerDecision });
        mergedProg.summerDecision = cloneDeep(lp.summerDecision);
      } else {
        mergedProg.summerDecision = cloneDeep(sdRes.value);
      }

      var gpaRes = resolveUnit(bp.gpaLevel, lp.gpaLevel, rp.gpaLevel, {});
      if (gpaRes.status === "conflict") {
        conflicts.push({ kind: "gpaLevel", path: "/progress/gpaLevel", label: "学业 GPA 档位", localSummary: lp.gpaLevel, remoteSummary: rp.gpaLevel, localValue: lp.gpaLevel, remoteValue: rp.gpaLevel });
        mergedProg.gpaLevel = lp.gpaLevel;
      } else {
        mergedProg.gpaLevel = gpaRes.value;
      }
    }

    // 5. Spec 3.4 deletion / bulk-clear guard: >=2 removed records or non-empty -> empty MUST require confirmation!
    var baseCount = (bp.timeLogs ? bp.timeLogs.length : 0) + (bp.mistakes ? bp.mistakes.length : 0);
    var mergedCount = (mergedProg.timeLogs ? mergedProg.timeLogs.length : 0) + (mergedProg.mistakes ? mergedProg.mistakes.length : 0);
    if (removals.length >= 2 || (baseCount > 0 && mergedCount === 0)) {
      conflicts.push({
        kind: "bulk_removal",
        pickable: false,
        path: "/progress",
        label: "批量减少学习记录（共 " + removals.length + " 条）",
        localSummary: "本机 " + lp.timeLogs.length + " 条打卡、" + lp.mistakes.length + " 条错题",
        remoteSummary: "云端 " + rp.timeLogs.length + " 条打卡、" + rp.mistakes.length + " 条错题"
      });
    }

    // 6. Full post-merge validation (catches orphans after plan edit + daily > 1440 min limit!)
    var candidate = { wireVersion: 1, plan: mergedPlan, progress: mergedProg };
    if (conflicts.length === 0) {
      var valMerged = validateWire(candidate);
      if (!valMerged.ok) {
        conflicts.push({
          kind: "validation",
          pickable: false,
          path: valMerged.path || "/",
          label: "合并后校验未通过：" + (valMerged.error || "存在引用或上限冲突"),
          localSummary: "本机记录",
          remoteSummary: "云端记录"
        });
      }
    }

    return {
      ok: conflicts.length === 0,
      mergedPayload: candidate,
      conflicts: conflicts,
      removals: removals,
      hasRemovals: removals.length > 0,
      possibleDuplicates: possibleDuplicates
    };
  }

  /* =========================================================================
   * PART 3: DURABLE CLOUD LEDGER STORE (IDB or in-memory test adapter)
   * ========================================================================= */

  function createCloudLedger(cloudDb) {
    function runTx(storeNames, mode, fn) {
      return new Promise(function (resolve, reject) {
        try {
          var tx = cloudDb.transaction(storeNames, mode);
          var out;
          var p = fn(tx, function (val) { out = val; });
          tx.oncomplete = function () { resolve(out); };
          tx.onerror = function () { reject(tx.error || new Error("CLOUD_LEDGER_TX_ERR")); };
          tx.onabort = function () { reject(tx.error || new Error("CLOUD_LEDGER_TX_ABORT")); };
          if (p && typeof p.catch === "function") p.catch(function () {});
        } catch (e) { reject(e); }
      });
    }

    function getAllByPrefix(storeName, prefixVal) {
      return new Promise(function (resolve, reject) {
        try {
          var tx = cloudDb.transaction([storeName], "readonly");
          var st = tx.objectStore(storeName);
          var req = st.getAll();
          req.onsuccess = function () {
            var rows = (req.result || []).filter(function (r) { return r && r.owner === prefixVal; });
            resolve(rows);
          };
          req.onerror = function () { reject(req.error || new Error("LEDGER_GETALL_FAILED")); };
        } catch (e) { reject(e); }
      });
    }

    return {
      getProfile: function (owner) {
        return runTx(["profiles"], "readonly", function (tx, set) {
          tx.objectStore("profiles").get(owner).onsuccess = function (e) { set(e.target.result || null); };
        });
      },
      putProfile: function (profile) {
        return runTx(["profiles"], "readwrite", function (tx, set) {
          tx.objectStore("profiles").put(profile);
          set(profile);
        });
      },
      getLedger: function (owner, planId) {
        return runTx(["ledger"], "readonly", function (tx, set) {
          tx.objectStore("ledger").get([owner, planId]).onsuccess = function (e) { set(e.target.result || null); };
        });
      },
      listLedgers: function (owner) { return getAllByPrefix("ledger", owner); },
      putLedger: function (rec) {
        return runTx(["ledger"], "readwrite", function (tx, set) {
          tx.objectStore("ledger").put(rec);
          set(rec);
        });
      },
      getOutbox: function (owner, planId) {
        return runTx(["outbox"], "readonly", function (tx, set) {
          tx.objectStore("outbox").get([owner, planId]).onsuccess = function (e) { set(e.target.result || null); };
        });
      },
      listOutbox: function (owner) { return getAllByPrefix("outbox", owner); },
      putOutbox: function (rec) {
        return runTx(["outbox"], "readwrite", function (tx, set) {
          tx.objectStore("outbox").put(rec);
          set(rec);
        });
      },
      deleteOutbox: function (owner, planId) {
        return runTx(["outbox"], "readwrite", function (tx, set) {
          tx.objectStore("outbox").delete([owner, planId]);
          set(true);
        });
      },
      // F15: Atomic ledger confirm + outbox removal with writeId check & fresh observedLocalRev preservation!
      confirmOutboxAndUpdateLedger: function (ledgerRec, owner, planId, expectedWriteId) {
        return runTx(["ledger", "outbox"], "readwrite", function (tx, set) {
          var lStore = tx.objectStore("ledger");
          var oStore = tx.objectStore("outbox");
          var getOb = oStore.get([owner, planId]);
          var getLg = lStore.get([owner, planId]);
          var obDone = false, lgDone = false;
          var curOb = null, curLg = null;
          function finish() {
            if (!obDone || !lgDone) return;
            if (expectedWriteId && curOb && curOb.writeId !== expectedWriteId) {
              // Stale receipt: newer outbox exists! Do NOT delete newer outbox!
              set({ staleOutbox: true, ledger: curLg || ledgerRec });
              return;
            }
            var finalRec = cloneDeep(ledgerRec);
            if (curLg) {
              var curObs = curLg.observedLocalRev;
              if (curObs !== undefined && curObs !== null && curObs !== "" && curObs !== finalRec.ackLocalRev) {
                finalRec.observedLocalRev = curObs;
                finalRec.needsScan = true;
              } else if (curLg.needsScan && curLg.observedLocalRev !== finalRec.ackLocalRev) {
                finalRec.needsScan = true;
              }
            }
            lStore.put(finalRec);
            if (!expectedWriteId || (curOb && curOb.writeId === expectedWriteId)) {
              oStore.delete([owner, planId]);
            }
            set({ staleOutbox: false, ledger: finalRec });
          }
          getOb.onsuccess = function () { curOb = getOb.result || null; obDone = true; finish(); };
          getLg.onsuccess = function () { curLg = getLg.result || null; lgDone = true; finish(); };
        });
      },
      listDecisions: function (owner) { return getAllByPrefix("decisions", owner); },
      putDecision: function (rec) {
        return runTx(["decisions"], "readwrite", function (tx, set) {
          tx.objectStore("decisions").put(rec);
          set(rec);
        });
      },
      deleteDecision: function (owner, decisionId) {
        return runTx(["decisions"], "readwrite", function (tx, set) {
          tx.objectStore("decisions").delete([owner, decisionId]);
          set(true);
        });
      },
      // Write recovery snapshot AND read back to verify durability before any overwrite!
      saveAndVerifyRecovery: function (rec) {
        return runTx(["recovery"], "readwrite", function (tx, set) {
          tx.objectStore("recovery").put(rec);
          set(rec);
        }).then(function () {
          return runTx(["recovery"], "readonly", function (tx, set) {
            tx.objectStore("recovery").get([rec.owner, rec.planId, rec.snapshotId]).onsuccess = function (e) {
              set(e.target.result || null);
            };
          });
        }).then(function (readBack) {
          if (!readBack || readBack.digest !== rec.digest) {
            throw { code: "RECOVERY_VERIFY_FAILED", message: "恢复快照写入回读校验失败，已中止覆盖以保护原数据。" };
          }
          return readBack;
        });
      },
      listRecovery: function (owner) { return getAllByPrefix("recovery", owner); },
      deleteRecovery: function (owner, planId, snapshotId) {
        return runTx(["recovery"], "readwrite", function (tx, set) {
          tx.objectStore("recovery").delete([owner, planId, snapshotId]);
          set(true);
        });
      },
      listAliases: function (owner, planId) {
        return getAllByPrefix("aliases", owner).then(function (rows) {
          return planId ? rows.filter(function (r) { return r.planId === planId; }) : rows;
        });
      },
      putAlias: function (rec) {
        return runTx(["aliases"], "readwrite", function (tx, set) {
          tx.objectStore("aliases").put(rec);
          set(rec);
        });
      }
    };
  }

  /* =========================================================================
   * PART 4: SUMMARY HELPER FOR REVIEW & CONFLICT DIFFS
   * ========================================================================= */

  function summarizeLearningPayload(payload) {
    if (!payload || !payload.plan || !payload.progress) {
      return { title: "未命名计划", start: "", end: "", logsCount: 0, timeText: "0 分钟", doneTasks: 0, totalTasks: 0, examsDone: 0, mistakesCount: 0, mode: "unknown" };
    }
    if (payload.plan.mode === "builtin") {
      var def = P.getBuiltinRouteB();
      var st = S.normalizeRouteB(payload.progress, def);
      var m = S.computeMetrics(st, def);
      return {
        title: "2027 寒假学习计划（路线 B）",
        start: "2027-01-10",
        end: "2027-02-28",
        logsCount: st.timeLogs.length,
        timeText: m.committedLogged + " 小时",
        doneTasks: m.doneTasks,
        totalTasks: m.totalTasks,
        examsDone: m.examsDone,
        mistakesCount: st.mistakes.length,
        mode: "builtin"
      };
    }
    var val = P.validatePlan(payload.plan);
    var comp = P.compilePlan(val.plan || payload.plan, { isLegacy: false });
    var gm = S.computeGenericMetrics(comp, payload.progress);
    return {
      title: comp.title,
      start: comp.start,
      end: comp.end,
      logsCount: (payload.progress.timeLogs || []).length,
      timeText: P.formatMinutesZh(gm.totals.creditedMinutes),
      doneTasks: gm.tasks.done,
      totalTasks: gm.tasks.total,
      examsDone: gm.events.done,
      mistakesCount: (payload.progress.mistakes || []).length,
      mode: "generic"
    };
  }

  /* =========================================================================
   * PART 5: CLOUD SYNC ENGINE (Section 2.3, 3.2, 3.3, 3.4, 3.5)
   * ========================================================================= */

  function createCloudSync(options) {
    var account = options.account;
    var ledger = options.ledger;
    var getScopeRepo = options.getScopeRepo; // (owner) => scoped repo
    var getActiveStore = options.getActiveStore || function () { return null; };
    var readLegacyState = options.readLegacyState || null; // () => Promise<{ok,rawObj,diskRevision}>
    var applyLegacyState = options.applyLegacyState || null; // (state, expectedDiskRev, opts) => Promise<{ok,localRev}>
    var isEditingBlocked = options.isEditingBlocked || function () { return false; };
    var onPlanListChanged = options.onPlanListChanged || function () {};
    var clock = options.clock || {
      now: function () { return Date.now(); },
      setTimeout: global.setTimeout.bind(global),
      clearTimeout: global.clearTimeout.bind(global)
    };
    var randomFn = options.random || Math.random;

    var tableClient = null;
    account.bindTableClient(function (client) { tableClient = client; });

    var disposed = false;
    var paused = false;
    var activeOwner = null;
    var activeSessionEpoch = 0;
    var workspaceGeneration = 0;
    var linkedLegacyPlanId = null;

    var planStatuses = Object.create(null); // planId -> { state, message, blockCode, lastSuccessAt, conflictModel, remoteRev, updatedAt, attempt, nextTryAt }
    var pendingFirstReview = null;
    var debounceTimers = Object.create(null); // planId -> { timerId, firstAt }
    var inFlightPlans = Object.create(null); // planId -> Promise
    var concurrentBodies = 0;
    var pollTimerId = null;
    var retryTimerId = null;
    var lastActivityAt = clock.now();
    var lastReconcileTriggerAt = 0;
    var lastGlobalSuccessAt = "";
    var summaryListeners = [];

    function isSameSession(capOwner, capEpoch) {
      var ctx = tableClient ? tableClient.getContext() : null;
      return !disposed && !!ctx && ctx.owner === capOwner && ctx.sessionEpoch === capEpoch && activeOwner === capOwner;
    }

    function setPlanStatus(planId, patch) {
      var cur = planStatuses[planId] || { state: "localOnly", message: "", blockCode: "", lastSuccessAt: "", conflictModel: null, attempt: 0, nextTryAt: 0 };
      planStatuses[planId] = Object.assign({}, cur, patch);
      emitSummary();
    }

    function computeOverallState() {
      var accSnap = account.inspect();
      var ids = Object.keys(planStatuses);
      var counts = { clean: 0, queued: 0, syncing: 0, conflict: 0, blocked: 0, offline: 0, total: ids.length };
      ids.forEach(function (id) {
        var st = planStatuses[id].state;
        if (st === "clean") counts.clean++;
        else if (st === "checking" || st === "pulling" || st === "uploading") counts.syncing++;
        else if (st === "conflict") counts.conflict++;
        else if (st === "blocked") counts.blocked++;
        else if (st === "waitNetwork") counts.offline++;
        else if (st === "queued" || st === "unknownCommit") counts.queued++;
      });

      var topState = "guest";
      if (!accSnap.signedIn && accSnap.phase !== "reauthRequired") {
        topState = "guest";
      } else if (accSnap.phase === "reauthRequired") {
        topState = "reauth";
      } else if (pendingFirstReview && !pendingFirstReview.completed) {
        topState = "review";
      } else if (counts.conflict > 0) {
        topState = "conflict";
      } else if (counts.blocked > 0) {
        topState = "blocked";
      } else if (paused) {
        topState = "paused";
      } else if (accSnap.phase === "offline" || (typeof global.navigator !== "undefined" && global.navigator.onLine === false) || counts.offline > 0) {
        topState = (counts.queued + counts.offline > 0) ? "offline" : "offline-clean";
      } else if (counts.syncing > 0 || accSnap.phase === "verifying") {
        topState = "syncing";
      } else if (counts.queued > 0) {
        topState = "queued";
      } else {
        topState = "clean";
      }

      return {
        state: topState,
        owner: activeOwner,
        paused: paused,
        counts: counts,
        pendingCount: counts.queued + counts.offline + counts.syncing,
        conflictCount: counts.conflict,
        blockedCount: counts.blocked,
        hasFirstReview: !!(pendingFirstReview && !pendingFirstReview.completed),
        lastSuccessAt: lastGlobalSuccessAt,
        plans: cloneDeep(planStatuses)
      };
    }

    function emitSummary() {
      var summary = computeOverallState();
      summaryListeners.slice().forEach(function (fn) {
        try { fn(summary); } catch (e) {}
      });
    }

    function classifyPostgrestError(resp) {
      var st = resp.status;
      var body = resp.json || {};
      var pgCode = String(body.code || "");
      var msg = String(body.message || body.hint || "");

      if (st === 429) {
        return { kind: "transient", code: "RATE_LIMITED", retryAfterMs: resp.retryAfterMs || 0, message: "同步过于频繁，稍后自动重试。" };
      }
      if (st === 401) {
        return { kind: "reauth", code: "UNAUTHORIZED", message: "记录还在这台设备，重新登录后继续同步。" };
      }
      if (st === 403 || pgCode === "42501" || st === 404 || pgCode === "PGRST205" || pgCode === "42P01") {
        return { kind: "blocked", code: "SERVER_MISCONFIGURED", message: "同步服务还没配置好，请联系管理者。" };
      }
      if (st === 409 || pgCode === "23505") {
        return { kind: "conflict_or_verify", code: "UNIQUE_OR_CONFLICT", message: "云端已有新变化，正在核实。" };
      }
      if (st === 400 || st === 413 || st === 422 || pgCode === "23514") {
        if (msg.indexOf("WB_NEXT_REVISION") !== -1 || msg.indexOf("WB_FIRST_REVISION") !== -1) {
          return { kind: "conflict_or_verify", code: "VERSION_REJECTED", message: "云端版本已前进，正在重新核对。" };
        }
        return { kind: "blocked", code: "SCHEMA_REJECTED", message: "这份计划暂时无法同步，原数据已保留。" };
      }
      if (st >= 500) {
        return { kind: "transient", code: "SERVICE_UNAVAILABLE", message: "暂时连不上，已保存在本机。" };
      }
      return { kind: "blocked", code: "HTTP_" + st, message: "这份计划暂时无法同步，原数据已保留。" };
    }

    function listAllRemoteMeta(capOwner, capEpoch) {
      var ctx = tableClient.getContext();
      if (!ctx || ctx.owner !== capOwner) return Promise.reject({ code: "NO_SESSION", reauthRequired: true });
      var expectedUid = ctx.userId;
      var all = [];
      var cursor = null;
      var pageCount = 0;

      function nextPage() {
        if (!isSameSession(capOwner, capEpoch)) return Promise.reject({ code: "STALE_SESSION" });
        pageCount++;
        if (pageCount > 200) return Promise.reject({ code: "PAGINATION_LIMIT", message: "云端计划分页超过上限" });
        return tableClient.listPlansPage(cursor).then(function (resp) {
          if (!isSameSession(capOwner, capEpoch)) throw { code: "STALE_SESSION" };
          if (resp.status !== 200 && resp.status !== 206) {
            throw classifyPostgrestError(resp);
          }
          if (!Array.isArray(resp.json)) {
            throw { kind: "blocked", code: "INVALID_LIST_SHAPE", message: "云端清单格式异常，已保护原数据。" };
          }
          var rows = resp.json;
          if (rows.length === 0) return all;
          for (var i = 0; i < rows.length; i++) {
            var r = rows[i];
            if (!isPlainObject(r)) throw { kind: "blocked", code: "INVALID_ROW", message: "云端清单行格式异常" };
            if (String(r.user_id || "").toLowerCase() !== expectedUid) {
              throw { kind: "blocked", code: "OWNER_MISMATCH", message: "云端返回了不属于当前账号的行，已立即中止。" };
            }
            if (!PLAN_ID_RE.test(String(r.plan_id || ""))) {
              throw { kind: "blocked", code: "INVALID_PLAN_ID", message: "云端计划编号无效" };
            }
            if (!isSafeInt(r.revision) || r.revision < 1) {
              throw { kind: "blocked", code: "INVALID_REVISION", message: "云端版本号无效" };
            }
            if (!UUID_RE.test(String(r.write_id || ""))) {
              throw { kind: "blocked", code: "INVALID_WRITE_ID", message: "云端操作号无效" };
            }
            if (cursor !== null && codeUnitCompare(r.plan_id, cursor) <= 0) {
              throw { kind: "blocked", code: "CURSOR_NOT_ASCENDING", message: "云端分页顺序异常，拒绝判空。" };
            }
            cursor = r.plan_id;
            all.push({
              user_id: expectedUid,
              plan_id: r.plan_id,
              revision: r.revision,
              updated_at: String(r.updated_at || ""),
              write_id: String(r.write_id).toLowerCase()
            });
          }
          if (rows.length < 100) return all;
          return nextPage();
        });
      }

      return nextPage();
    }

    function fetchRemotePlanRow(capOwner, capEpoch, planId) {
      var ctx = tableClient.getContext();
      if (!ctx || ctx.owner !== capOwner) return Promise.reject({ code: "NO_SESSION", reauthRequired: true });
      var expectedUid = ctx.userId;
      return tableClient.getPlanRow(planId).then(function (resp) {
        if (!isSameSession(capOwner, capEpoch)) throw { code: "STALE_SESSION" };
        if (resp.status !== 200) throw classifyPostgrestError(resp);
        if (!Array.isArray(resp.json)) throw { kind: "blocked", code: "INVALID_ROW_SHAPE", message: "云端计划响应格式无效" };
        if (resp.json.length === 0) return { found: false, row: null };
        if (resp.json.length > 1) throw { kind: "blocked", code: "MULTIPLE_ROWS", message: "同一计划返回了多行，已停止同步" };
        var r = resp.json[0];
        if (!isPlainObject(r) || String(r.user_id || "").toLowerCase() !== expectedUid || r.plan_id !== planId || !isSafeInt(r.revision) || r.revision < 1 || !UUID_RE.test(String(r.write_id || ""))) {
          throw { kind: "blocked", code: "INVALID_ROW_META", message: "云端计划元数据校验失败" };
        }
        var val = validateWire(r.payload);
        if (!val.ok) {
          throw { kind: "blocked", code: val.code || "INVALID_WIRE", path: val.path, message: val.error || "云端计划内容校验失败" };
        }
        return computePayloadDigest(val.payload).then(function (digest) {
          return {
            found: true,
            row: {
              user_id: expectedUid,
              plan_id: r.plan_id,
              revision: r.revision,
              updated_at: String(r.updated_at || ""),
              write_id: String(r.write_id).toLowerCase(),
              payload: val.payload,
              compiled: val.compiled,
              digest: digest
            }
          };
        });
      });
    }

    // Load alias bidirectional map for (owner, planId)
    function loadAliasHelper(owner, planId) {
      return ledger.listAliases(owner, planId).then(function (rows) {
        var localToWire = { log: Object.create(null), mistake: Object.create(null), source: Object.create(null) };
        var wireToLocal = { log: Object.create(null), mistake: Object.create(null), source: Object.create(null) };
        var pendingWrites = [];
        rows.forEach(function (r) {
          if (!localToWire[r.kind]) return;
          localToWire[r.kind][r.localId] = r.wireId;
          wireToLocal[r.kind][r.wireId] = r.localId;
        });

        return {
          mapLocalToWire: function (kind, localId) {
            if (!needsAlias(kind, localId)) return localId;
            if (localToWire[kind][localId]) return localToWire[kind][localId];
            var prefix = kind === "log" ? "l_" : "m_";
            var wireId = prefix + generateHex16();
            localToWire[kind][localId] = wireId;
            wireToLocal[kind][wireId] = localId;
            pendingWrites.push({ owner: owner, planId: planId, kind: kind, localId: localId, wireId: wireId });
            return wireId;
          },
          mapWireToLocal: function (kind, wireId) {
            if (wireToLocal[kind][wireId]) return wireToLocal[kind][wireId];
            return wireId;
          },
          getSourceMappedPlanId: function (guestPlanId) {
            return localToWire.source[guestPlanId] || null;
          },
          setSourceMap: function (guestPlanId, accountPlanId) {
            localToWire.source[guestPlanId] = accountPlanId;
            wireToLocal.source[accountPlanId] = guestPlanId;
            pendingWrites.push({ owner: owner, planId: accountPlanId, kind: "source", localId: guestPlanId, wireId: accountPlanId });
          },
          flushAliases: function () {
            if (pendingWrites.length === 0) return Promise.resolve();
            var list = pendingWrites.slice();
            pendingWrites = [];
            return list.reduce(function (p, rec) {
              return p.then(function () { return ledger.putAlias(rec); });
            }, Promise.resolve());
          },
          hasAnyAliases: rows.length > 0
        };
      });
    }

    function readLocalTarget(owner, planId) {
      if (linkedLegacyPlanId && linkedLegacyPlanId === planId && readLegacyState) {
        return readLegacyState().then(function (r) {
          if (!r || !r.ok) throw { code: "LOCAL_READ_FAILED", message: (r && r.error) || "读取本机原版存档失败" };
          if (!r.exists) throw { code: "NOT_FOUND", message: "未找到原版存档" };
          return {
            isLegacy: true,
            localRev: r.diskRevision || r.rawObj.updatedAt || "",
            state: S.normalizeRouteB(r.rawObj, P.getBuiltinRouteB()),
            rawObj: r.rawObj
          };
        });
      }
      var repo = getScopeRepo(owner);
      return repo.read(planId).then(function (inst) {
        return {
          isLegacy: false,
          localRev: inst.revision,
          instance: inst,
          plan: inst.plan,
          progress: inst.progress
        };
      });
    }

    function applyToLocalTarget(owner, planId, wirePayload, expectedLocalRev, aliasHelper, opts) {
      var activeSt = getActiveStore();
      if (linkedLegacyPlanId && linkedLegacyPlanId === planId) {
        return readLocalTarget(owner, planId).then(function (cur) {
          var combined = combineLocalOnly(wirePayload, cur.state, {
            isLegacyTarget: true,
            mapWireToLocal: aliasHelper.mapWireToLocal
          });
          if (!combined.ok) throw combined;
          if (activeSt && activeSt.isLegacy) {
            return activeSt.applyFromCloud(combined.progress, expectedLocalRev, opts);
          }
          if (applyLegacyState) {
            return applyLegacyState(combined.progress, expectedLocalRev, opts);
          }
          throw { code: "NO_LEGACY_APPLIER", message: "无法写回原版存档" };
        });
      }

      var repo = getScopeRepo(owner);
      if (expectedLocalRev === 0) {
        var combinedNew = combineLocalOnly(wirePayload, null, {
          isLegacyTarget: false,
          mapWireToLocal: aliasHelper.mapWireToLocal
        });
        if (!combinedNew.ok) return Promise.reject(combinedNew);
        var now = new Date(clock.now()).toISOString();
        var newInst = {
          instanceVersion: 1,
          id: planId,
          revision: 1,
          createdAt: now,
          updatedAt: now,
          plan: combinedNew.plan,
          progress: combinedNew.progress
        };
        return repo.create(newInst, { origin: "cloudApply", suppressCommitEvent: true }).then(function (res) {
          onPlanListChanged();
          return { ok: true, localRev: res.revision };
        });
      }

      return repo.read(planId).then(function (existingInst) {
        var combined = combineLocalOnly(wirePayload, existingInst, {
          isLegacyTarget: false,
          mapWireToLocal: aliasHelper.mapWireToLocal
        });
        if (!combined.ok) throw combined;
        if (combined.timerBindingConflict || combined.timerTaskRemoved) {
          throw { code: "TIMER_BINDING_CONFLICT", message: "云端计划改动移除了未保存计时所绑定的任务或方向，请先打开该计划结算计时或保留本机分支。" };
        }
        // If activeStore is currently open on this exact planId, apply through InstanceStore CAS queue!
        if (activeSt && !activeSt.isLegacy && activeSt.id === planId && activeSt.ownerOrGuest === owner) {
          return activeSt.applyFromCloud(combined.plan, combined.compiled, combined.progress, expectedLocalRev, opts);
        }
        var now = new Date(clock.now()).toISOString();
        var updatedInst = {
          instanceVersion: 1,
          id: planId,
          revision: expectedLocalRev + 1,
          createdAt: existingInst.createdAt || now,
          updatedAt: now,
          plan: combined.plan,
          progress: combined.progress
        };
        return repo.save(updatedInst, expectedLocalRev, { origin: "cloudApply", suppressCommitEvent: true }).then(function (res) {
          onPlanListChanged();
          return { ok: true, localRev: res.revision };
        });
      });
    }

    function saveRecoverySnapshot(owner, planId, sourceLabel, payload, digest, extra) {
      var snapId = "rec_" + clock.now() + "_" + generateHex16().slice(0, 8);
      var summary = summarizeLearningPayload(payload);
      return ledger.saveAndVerifyRecovery(Object.assign({
        owner: owner,
        planId: planId,
        snapshotId: snapId,
        source: sourceLabel, // "local_before_cloud" | "remote_before_replace" | "before_reset" | "conflict_backup"
        createdAt: new Date(clock.now()).toISOString(),
        title: summary.title,
        summary: summary,
        digest: digest,
        resolved: false,
        payload: cloneDeep(payload)
      }, extra || {}));
    }

    // Recover frozen outbox entry when previous write outcome was unknown (Section 3.5 & F15)
    function recoverFrozenOutbox(capOwner, capEpoch, planId, ob, lr, depth) {
      var curDepth = depth || 0;
      if (curDepth >= 2) {
        setPlanStatus(planId, { state: "blocked", blockCode: "EMPTY_RECEIPT_LOOP", message: "连续多次未能确认云端写入回执，已暂停自动重试并保留本机数据。" });
        return Promise.resolve({ ok: false, code: "EMPTY_RECEIPT_LOOP" });
      }
      setPlanStatus(planId, { state: "checking", message: "正在核实上次提交结果…" });
      return fetchRemotePlanRow(capOwner, capEpoch, planId).then(function (res) {
        if (!res.found) {
          if (ob.operation === "create") {
            return executeFrozenOutboxWrite(capOwner, capEpoch, planId, ob, lr, curDepth + 1);
          }
          setPlanStatus(planId, { state: "blocked", blockCode: "REMOTE_MISSING", message: "云端找不到这份计划，已保留本机和基线，不会自动重建或删除。" });
          return { ok: false, code: "REMOTE_MISSING" };
        }
        var remote = res.row;
        var targetRev = ob.operation === "create" ? 1 : (ob.expectedRemoteRev + 1);
        if (remote.write_id === ob.writeId) {
          // F15 #1: Verify BOTH targetRev AND digest on same write_id!
          if (remote.revision !== targetRev || remote.digest !== ob.digest) {
            setPlanStatus(planId, { state: "blocked", blockCode: "PROTOCOL_ANOMALY", message: "云端同一操作号版本或内容不符，已暂停同步并保留两端原件。" });
            return { ok: false, code: "PROTOCOL_ANOMALY" };
          }
          var nextLedger = {
            owner: capOwner,
            planId: planId,
            baseRev: remote.revision,
            basePayload: cloneDeep(ob.frozenPayload),
            baseHash: ob.digest,
            baseWriteId: ob.writeId,
            ackLocalRev: ob.sourceLocalRev,
            observedLocalRev: lr ? lr.observedLocalRev : ob.sourceLocalRev,
            needsScan: !!(lr && lr.observedLocalRev !== ob.sourceLocalRev),
            mode: ob.frozenPayload.plan.mode,
            lastSuccessAt: new Date(clock.now()).toISOString(),
            blockCode: ""
          };
          return ledger.confirmOutboxAndUpdateLedger(nextLedger, capOwner, planId, ob.writeId).then(function (txRes) {
            var effLedger = (txRes && txRes.ledger) ? txRes.ledger : nextLedger;
            lastGlobalSuccessAt = effLedger.lastSuccessAt;
            setPlanStatus(planId, {
              state: effLedger.needsScan ? "queued" : "clean",
              lastSuccessAt: effLedger.lastSuccessAt,
              remoteRev: remote.revision,
              attempt: 0,
              nextTryAt: 0,
              message: ""
            });
            return { ok: true, confirmed: true, needsRescan: !!effLedger.needsScan };
          });
        }

        // Different write_id on server
        if (remote.digest === ob.digest && remote.revision >= (ob.expectedRemoteRev || 1)) {
          var nextL2 = {
            owner: capOwner,
            planId: planId,
            baseRev: remote.revision,
            basePayload: cloneDeep(remote.payload),
            baseHash: remote.digest,
            baseWriteId: remote.write_id,
            ackLocalRev: ob.sourceLocalRev,
            observedLocalRev: lr ? lr.observedLocalRev : ob.sourceLocalRev,
            needsScan: !!(lr && lr.observedLocalRev !== ob.sourceLocalRev),
            mode: remote.payload.plan.mode,
            lastSuccessAt: new Date(clock.now()).toISOString(),
            blockCode: ""
          };
          return ledger.confirmOutboxAndUpdateLedger(nextL2, capOwner, planId, ob.writeId).then(function (txRes) {
            var effL2 = (txRes && txRes.ledger) ? txRes.ledger : nextL2;
            lastGlobalSuccessAt = effL2.lastSuccessAt;
            setPlanStatus(planId, { state: effL2.needsScan ? "queued" : "clean", lastSuccessAt: effL2.lastSuccessAt, remoteRev: remote.revision, attempt: 0, nextTryAt: 0, message: "" });
            return { ok: true, confirmed: true, needsRescan: !!effL2.needsScan };
          });
        }

        // F15 #1: Only retry with SAME writeId if BOTH remote.revision AND baseline hash are unchanged!
        if (ob.operation === "patch" && remote.revision === ob.expectedRemoteRev && (!lr || remote.digest === lr.baseHash)) {
          return executeFrozenOutboxWrite(capOwner, capEpoch, planId, ob, lr, curDepth + 1);
        }

        // Remote advanced while write outcome was unknown: persist durable recovery snapshot + decision BEFORE releasing outbox!
        var wasNetUnknown = !!ob.networkUnknown;
        var prepSnapP = wasNetUnknown
          ? saveRecoverySnapshot(capOwner, planId, "unknown_write_frozen", ob.frozenPayload, ob.digest, {
              writeId: ob.writeId,
              expectedRemoteRev: ob.expectedRemoteRev,
              remoteRev: remote.revision,
              remoteDigest: remote.digest
            }).then(function () {
              return ledger.putDecision({
                owner: capOwner,
                decisionId: "unk_" + planId + "_" + ob.writeId,
                kind: "unknown_write_race",
                planId: planId,
                writeId: ob.writeId,
                baseRev: lr ? lr.baseRev : 0,
                baseHash: lr ? lr.baseHash : "",
                frozenDigest: ob.digest,
                remoteRev: remote.revision,
                remoteDigest: remote.digest,
                phase: "conflict_ready",
                updatedAt: new Date(clock.now()).toISOString()
              });
            })
          : Promise.resolve();
        return prepSnapP.then(function () {
          return ledger.deleteOutbox(capOwner, planId);
        }).then(function () {
          return { ok: false, code: "REMOTE_ADVANCED_CONFLICT", remote: remote, frozenPayload: ob.frozenPayload, networkUnknown: wasNetUnknown };
        });
      });
    }

    function executeFrozenOutboxWrite(capOwner, capEpoch, planId, ob, lr, depth) {
      var curDepth = depth || 0;
      setPlanStatus(planId, { state: "uploading", message: "正在上传学习记录…" });
      // F15 #1: Persist pending_verify marker BEFORE firing network write so crash mid-flight always recovers via GET first
      var markedOb = Object.assign({}, ob, { phase: "unknownCommit", networkUnknown: true });
      return ledger.putOutbox(markedOb).then(function () {
        var reqP = ob.operation === "create"
          ? tableClient.createPlanRow(planId, ob.writeId, ob.frozenPayload)
          : tableClient.patchPlanRow(planId, ob.expectedRemoteRev, ob.writeId, ob.frozenPayload);
        return reqP;
      }).then(function (resp) {
        if (!isSameSession(capOwner, capEpoch)) throw { code: "STALE_SESSION" };
        var targetRev = ob.operation === "create" ? 1 : (ob.expectedRemoteRev + 1);
        var expectedStatus = ob.operation === "create" ? 201 : 200;
        var ctx = tableClient.getContext();

        if (resp.status === expectedStatus && Array.isArray(resp.json) && resp.json.length === 1) {
          var row = resp.json[0];
          if (row && String(row.user_id || "").toLowerCase() === ctx.userId && row.plan_id === planId && row.write_id === ob.writeId && row.revision === targetRev) {
            var nowIso = new Date(clock.now()).toISOString();
            var nextLedger = {
              owner: capOwner,
              planId: planId,
              baseRev: targetRev,
              basePayload: cloneDeep(ob.frozenPayload),
              baseHash: ob.digest,
              baseWriteId: ob.writeId,
              ackLocalRev: ob.sourceLocalRev,
              observedLocalRev: lr ? lr.observedLocalRev : ob.sourceLocalRev,
              needsScan: !!(lr && lr.observedLocalRev !== ob.sourceLocalRev),
              mode: ob.frozenPayload.plan.mode,
              lastSuccessAt: nowIso,
              blockCode: ""
            };
            return ledger.confirmOutboxAndUpdateLedger(nextLedger, capOwner, planId, ob.writeId).then(function (txRes) {
              var effLedger = (txRes && txRes.ledger) ? txRes.ledger : nextLedger;
              lastGlobalSuccessAt = nowIso;
              setPlanStatus(planId, {
                state: effLedger.needsScan ? "queued" : "clean",
                lastSuccessAt: nowIso,
                remoteRev: targetRev,
                attempt: 0,
                nextTryAt: 0,
                conflictModel: null,
                message: ""
              });
              return { ok: true, confirmed: true, needsRescan: !!effLedger.needsScan };
            });
          }
        }

        // 200 [], 204, 409, or unexpected row -> NEVER clear outbox! Verify via GET with bounded depth!
        var cls = (resp.status === 200 || resp.status === 204)
          ? { kind: "conflict_or_verify", code: "ZERO_ROWS_AFFECTED" }
          : classifyPostgrestError(resp);

        if (cls.kind === "blocked") {
          return ledger.deleteOutbox(capOwner, planId).then(function () {
            setPlanStatus(planId, { state: "blocked", blockCode: cls.code, message: cls.message });
            return { ok: false, code: cls.code };
          });
        }
        if (cls.kind === "reauth") {
          setPlanStatus(planId, { state: "queued", message: cls.message });
          return { ok: false, code: "REAUTH" };
        }
        if (cls.kind === "transient") {
          return scheduleBackoff(capOwner, planId, markedOb, cls);
        }
        // Deterministic 200 [] / 409 CAS miss -> verify via GET & proceed to 3-way merge!
        var detOb = Object.assign({}, ob, { phase: "unknownCommit", networkUnknown: false });
        return ledger.putOutbox(detOb).then(function () {
          return recoverFrozenOutbox(capOwner, capEpoch, planId, detOb, lr, curDepth);
        });
      }, function (err) {
        if (err && (err.code === "STALE_SESSION" || err.aborted)) throw err;
        if (err && err.code === "AUTH_REFRESHED_VERIFY_WRITE") {
          return recoverFrozenOutbox(capOwner, capEpoch, planId, markedOb, lr, curDepth);
        }
        if (err && (err.code === "TIMEOUT" || err.code === "NETWORK_ERROR" || err.transient)) {
          return scheduleBackoff(capOwner, planId, markedOb, err);
        }
        throw err;
      });
    }

    function computeBackoffTiming(prevAttempt, err) {
      var now = clock.now();
      var attempt = (prevAttempt || 0) + 1;
      var baseDelay = BACKOFF_STEPS_MS[Math.min(attempt - 1, BACKOFF_STEPS_MS.length - 1)];
      var jitter = Math.floor(baseDelay * 0.2 * randomFn());
      var retryAfterMs = (err && typeof err.retryAfterMs === "number" && err.retryAfterMs > 0) ? err.retryAfterMs : 0;
      var retryFloor = retryAfterMs > 0 ? (now + retryAfterMs) : 0;
      var nextTryAt = Math.max(now + baseDelay + jitter, retryFloor);
      return { attempt: attempt, nextTryAt: nextTryAt, retryFloor: retryFloor };
    }

    function clearPlanRetryMeta(capOwner, planId) {
      var st = planStatuses[planId];
      if (st) { st.attempt = 0; st.nextTryAt = 0; st.retryFloor = 0; }
      return Promise.all([
        ledger.getLedger(capOwner, planId).then(function (lr) {
          if (lr && (lr.retryAttempt || lr.nextTryAt || lr.retryFloor)) {
            lr.retryAttempt = 0; lr.nextTryAt = 0; lr.retryFloor = 0;
            return ledger.putLedger(lr);
          }
        }).catch(function () {}),
        ledger.getProfile(capOwner).then(function (prof) {
          if (prof && prof.planRetries && prof.planRetries[planId]) {
            var copy = Object.assign({}, prof, { planRetries: Object.assign({}, prof.planRetries) });
            delete copy.planRetries[planId];
            return ledger.putProfile(copy);
          }
        }).catch(function () {})
      ]);
    }

    function readPlanRetryMeta(capOwner, planId) {
      return Promise.all([
        ledger.getOutbox(capOwner, planId).catch(function () { return null; }),
        ledger.getLedger(capOwner, planId).catch(function () { return null; }),
        ledger.getProfile(capOwner).catch(function () { return null; })
      ]).then(function (triple) {
        var ob = triple[0], lr = triple[1], prof = triple[2];
        var pr = (prof && prof.planRetries && prof.planRetries[planId]) || null;
        var st = planStatuses[planId] || null;
        var attempt = Math.max((ob && ob.attempt) || 0, (lr && lr.retryAttempt) || 0, (pr && pr.attempt) || 0, (st && st.attempt) || 0);
        var nextTryAt = Math.max((ob && ob.nextTryAt) || 0, (lr && lr.nextTryAt) || 0, (pr && pr.nextTryAt) || 0, (st && st.nextTryAt) || 0);
        var retryFloor = Math.max((ob && ob.retryFloor) || 0, (lr && lr.retryFloor) || 0, (pr && pr.retryFloor) || 0, (st && st.retryFloor) || 0);
        return { attempt: attempt, nextTryAt: nextTryAt, retryFloor: retryFloor };
      });
    }

    function scheduleEarliestRetry() {
      if (retryTimerId !== null) { clock.clearTimeout(retryTimerId); retryTimerId = null; }
      if (disposed || paused || !activeOwner) return;
      if (typeof global.document !== "undefined" && global.document.hidden) return;
      if (typeof global.navigator !== "undefined" && global.navigator.onLine === false) return;
      var capOwner = activeOwner;
      var capGen = workspaceGeneration;
      Promise.all([
        ledger.listOutbox(capOwner).catch(function () { return []; }),
        ledger.listLedgers(capOwner).catch(function () { return []; }),
        ledger.getProfile(capOwner).catch(function () { return null; })
      ]).then(function (triple) {
        if (disposed || paused || activeOwner !== capOwner || workspaceGeneration !== capGen) return;
        if (typeof global.document !== "undefined" && global.document.hidden) return;
        if (typeof global.navigator !== "undefined" && global.navigator.onLine === false) return;
        var earliest = 0;
        var consider = function (ts) {
          if (typeof ts === "number" && ts > 0 && (earliest === 0 || ts < earliest)) earliest = ts;
        };
        (triple[0] || []).forEach(function (ob) { consider(Math.max(ob.nextTryAt || 0, ob.retryFloor || 0)); });
        (triple[1] || []).forEach(function (lr) { consider(Math.max(lr.nextTryAt || 0, lr.retryFloor || 0)); });
        var prof = triple[2];
        if (prof) {
          consider(Math.max(prof.listNextTryAt || 0, prof.listRetryFloor || 0));
          if (prof.planRetries) {
            Object.keys(prof.planRetries).forEach(function (pid) {
              var pr = prof.planRetries[pid];
              if (pr) { consider(Math.max(pr.nextTryAt || 0, pr.retryFloor || 0)); }
            });
          }
        }
        Object.keys(planStatuses).forEach(function (pid) {
          var ps = planStatuses[pid];
          if (ps && ps.state === "waitNetwork") { consider(Math.max(ps.nextTryAt || 0, ps.retryFloor || 0)); }
        });
        if (earliest <= 0) return;
        var delay = Math.max(0, earliest - clock.now());
        if (retryTimerId !== null) clock.clearTimeout(retryTimerId);
        retryTimerId = clock.setTimeout(function () {
          retryTimerId = null;
          if (disposed || paused || activeOwner !== capOwner || workspaceGeneration !== capGen) return;
          if (typeof global.document !== "undefined" && global.document.hidden) return;
          if (typeof global.navigator !== "undefined" && global.navigator.onLine === false) return;
          if (tableClient) {
            tableClient.withLock("wb:retry:" + capOwner, function () {
              return reconcile({ manual: false, bypassCoalesce: true });
            }).catch(function () {});
          }
        }, delay);
      }).catch(function () {});
    }

    function scheduleBackoff(capOwner, planId, ob, err) {
      return readPlanRetryMeta(capOwner, planId).then(function (prev) {
        var timing = computeBackoffTiming(prev.attempt, err);
        var saveOb = ob
          ? ledger.putOutbox(Object.assign({}, ob, { attempt: timing.attempt, nextTryAt: timing.nextTryAt, retryFloor: timing.retryFloor }))
          : Promise.resolve();
        var saveMeta = ledger.getLedger(capOwner, planId).then(function (lr) {
          if (lr) {
            lr.retryAttempt = timing.attempt;
            lr.nextTryAt = timing.nextTryAt;
            lr.retryFloor = timing.retryFloor;
            return ledger.putLedger(lr);
          }
          return ledger.getProfile(capOwner).then(function (prof) {
            var nextProf = Object.assign({ owner: capOwner, firstReviewVersion: 1 }, prof || {});
            nextProf.planRetries = Object.assign({}, nextProf.planRetries || {});
            nextProf.planRetries[planId] = { attempt: timing.attempt, nextTryAt: timing.nextTryAt, retryFloor: timing.retryFloor };
            return ledger.putProfile(nextProf);
          });
        }).catch(function () {});
        return Promise.all([saveOb, saveMeta]).then(function () {
          setPlanStatus(planId, {
            state: "waitNetwork",
            attempt: timing.attempt,
            nextTryAt: timing.nextTryAt,
            retryFloor: timing.retryFloor,
            message: (err && err.message) || "暂时连不上，已保存在本机。"
          });
          scheduleEarliestRetry();
          return { ok: false, code: "TRANSIENT", attempt: timing.attempt, nextTryAt: timing.nextTryAt, retryFloor: timing.retryFloor };
        });
      });
    }

    function scheduleListBackoff(capOwner, err) {
      return ledger.getProfile(capOwner).catch(function () { return null; }).then(function (prof) {
        var prevAttempt = (prof && prof.listRetryAttempt) || 0;
        var timing = computeBackoffTiming(prevAttempt, err);
        var nextProf = Object.assign({ owner: capOwner, firstReviewVersion: 1 }, prof || {}, {
          listRetryAttempt: timing.attempt,
          listNextTryAt: timing.nextTryAt,
          listRetryFloor: timing.retryFloor
        });
        return ledger.putProfile(nextProf).catch(function () {}).then(function () {
          scheduleEarliestRetry();
          return timing;
        });
      });
    }

    function clearListBackoff(capOwner) {
      return ledger.getProfile(capOwner).catch(function () { return null; }).then(function (prof) {
        if (prof && (prof.listRetryAttempt || prof.listNextTryAt || prof.listRetryFloor)) {
          var nextProf = Object.assign({}, prof, { listRetryAttempt: 0, listNextTryAt: 0, listRetryFloor: 0 });
          return ledger.putProfile(nextProf).catch(function () {});
        }
      });
    }

    function syncSinglePlanUnlocked(capOwner, capEpoch, planId, remoteMetaHint, syncOpts) {
      if (!isSameSession(capOwner, capEpoch) || paused) return Promise.resolve({ ok: false, code: "PAUSED" });
      var sOpts = syncOpts || {};

      return Promise.all([
        ledger.getLedger(capOwner, planId),
        ledger.getOutbox(capOwner, planId),
        loadAliasHelper(capOwner, planId),
        readPlanRetryMeta(capOwner, planId)
      ]).then(function (quad) {
        var lr = quad[0];
        var ob = quad[1];
        var aliasHelper = quad[2];
        var rMeta = quad[3];
        var now = clock.now();
        // F16: Respect 429 retryFloor across ALL entries (including manual), and ordinary nextTryAt on auto entries!
        if (rMeta.retryFloor && now < rMeta.retryFloor) {
          setPlanStatus(planId, { state: "waitNetwork", attempt: rMeta.attempt, nextTryAt: rMeta.nextTryAt, retryFloor: rMeta.retryFloor, message: "服务限流退避中，已保存在本机，稍后自动续传。" });
          scheduleEarliestRetry();
          return { ok: false, code: "RATE_LIMITED_FLOOR", nextTryAt: rMeta.retryFloor };
        }
        if (!sOpts.manual && rMeta.nextTryAt && now < rMeta.nextTryAt) {
          scheduleEarliestRetry();
          return { ok: false, code: "BACKOFF_WAITING", nextTryAt: rMeta.nextTryAt };
        }

        // Step 1: Always recover any frozen outbox BEFORE reading fresh diffs!
        if (ob) {
          var obP = ob.phase === "unknownCommit"
            ? recoverFrozenOutbox(capOwner, capEpoch, planId, ob, lr)
            : executeFrozenOutboxWrite(capOwner, capEpoch, planId, ob, lr);
          return obP.then(function (obRes) {
            if (obRes && obRes.ok) {
              return clearPlanRetryMeta(capOwner, planId).then(function () { return obRes; });
            }
            if (obRes && obRes.needsRescan) {
              return syncSinglePlanUnlocked(capOwner, capEpoch, planId, null, sOpts);
            }
            if (obRes && obRes.code === "REMOTE_ADVANCED_CONFLICT") {
              return reconcilePlanWithRemote(capOwner, capEpoch, planId, lr, aliasHelper, obRes.remote, !!obRes.networkUnknown);
            }
            return obRes;
          });
        }

        // Step 2: Fast skip if ledger is clean, no needsScan, and remoteMetaHint matches baseRev
        if (lr && !lr.needsScan && remoteMetaHint && remoteMetaHint.revision === lr.baseRev && remoteMetaHint.write_id === lr.baseWriteId) {
          return clearPlanRetryMeta(capOwner, planId).then(function () {
            setPlanStatus(planId, { state: "clean", lastSuccessAt: lr.lastSuccessAt || lastGlobalSuccessAt, remoteRev: lr.baseRev, message: "" });
            return { ok: true, skipped: true };
          });
        }

        return reconcilePlanWithRemote(capOwner, capEpoch, planId, lr, aliasHelper, null, false).then(function (r) {
          if (r && r.ok) return clearPlanRetryMeta(capOwner, planId).then(function () { return r; });
          return r;
        }, function (err) {
          if (err && (err.kind === "transient" || err.code === "TIMEOUT" || err.code === "NETWORK_ERROR" || err.transient)) {
            return scheduleBackoff(capOwner, planId, null, err);
          }
          throw err;
        });
      });
    }

    function reconcilePlanWithRemote(capOwner, capEpoch, planId, lr, aliasHelper, prefetchedRemote, cameFromUnknownWrite) {
      setPlanStatus(planId, { state: "checking", message: "正在核对版本…" });

      var readLocalP = readLocalTarget(capOwner, planId).then(function (loc) {
        return { found: true, data: loc };
      }, function (err) {
        if (err && err.code === "NOT_FOUND") return { found: false, data: null };
        throw err;
      });

      var readRemoteP = prefetchedRemote
        ? Promise.resolve({ found: true, row: prefetchedRemote })
        : fetchRemotePlanRow(capOwner, capEpoch, planId);

      return Promise.all([readLocalP, readRemoteP]).then(function (pair) {
        if (!isSameSession(capOwner, capEpoch)) return { ok: false, code: "STALE_SESSION" };
        var locRes = pair[0];
        var remRes = pair[1];

        // Case A: Remote exists, local absent -> download new cloud plan!
        if (!locRes.found && remRes.found) {
          var rem = remRes.row;
          setPlanStatus(planId, { state: "pulling", message: "正在下载云端计划…" });
          return applyToLocalTarget(capOwner, planId, rem.payload, 0, aliasHelper, {}).then(function (appRes) {
            return aliasHelper.flushAliases().then(function () {
              var nowIso = new Date(clock.now()).toISOString();
              var nextL = {
                owner: capOwner, planId: planId,
                baseRev: rem.revision, basePayload: cloneDeep(rem.payload), baseHash: rem.digest, baseWriteId: rem.write_id,
                ackLocalRev: appRes.localRev, observedLocalRev: appRes.localRev, needsScan: false,
                mode: rem.payload.plan.mode, lastSuccessAt: nowIso, blockCode: ""
              };
              return ledger.putLedger(nextL).then(function () {
                lastGlobalSuccessAt = nowIso;
                setPlanStatus(planId, { state: "clean", lastSuccessAt: nowIso, remoteRev: rem.revision, message: "" });
                return { ok: true, action: "pulled_new" };
              });
            });
          });
        }

        if (!locRes.found && !remRes.found) {
          return { ok: true, action: "both_absent" };
        }

        // Encode local learning projection
        var enc = encodeLearning(locRes.data, { mapLocalToWire: aliasHelper.mapLocalToWire });
        if (!enc.ok) {
          setPlanStatus(planId, { state: "blocked", blockCode: enc.code || "ENCODE_FAILED", message: enc.message || enc.error || "内容校验未通过，已暂停此计划同步。" });
          return { ok: false, code: enc.code || "ENCODE_FAILED" };
        }

        return aliasHelper.flushAliases().then(function () {
          return computePayloadDigest(enc.payload).then(function (localDigest) {
            // Case B: Local exists, remote absent
            if (!remRes.found) {
              if (lr && lr.baseRev > 0) {
                // Spec 3.2: Old baseline exists but remote disappeared -> NEVER auto-recreate or delete!
                setPlanStatus(planId, { state: "blocked", blockCode: "REMOTE_MISSING", message: "云端找不到这份计划，已保留本机和基线。" });
                return { ok: false, code: "REMOTE_MISSING" };
              }
              // Brand-new account plan -> persist frozen outbox & POST revision=1
              var writeIdNew = generateUuidV4();
              var obNew = {
                owner: capOwner, planId: planId,
                operation: "create", expectedRemoteRev: 0, writeId: writeIdNew,
                frozenPayload: enc.payload, digest: localDigest,
                sourceLocalRev: locRes.data.localRev, scopeGeneration: workspaceGeneration,
                phase: "pending", attempt: 0, nextTryAt: 0
              };
              return ledger.putOutbox(obNew).then(function () {
                return executeFrozenOutboxWrite(capOwner, capEpoch, planId, obNew, lr);
              });
            }

            // Both local and remote exist!
            var rem = remRes.row;

            // F02 #1: Check legacy unresolved Feishu 6-table conflicts first!
            if (locRes.data.isLegacy && locRes.data.state && locRes.data.state.feishuSync && Array.isArray(locRes.data.state.feishuSync.conflicts) && locRes.data.state.feishuSync.conflicts.length > 0) {
              setPlanStatus(planId, { state: "blocked", blockCode: "FEISHU_CONFLICTS_PENDING", message: "原版存在未解决的飞书冲突，请先处理飞书冲突后再同步。" });
              return { ok: false, code: "FEISHU_CONFLICTS_PENDING" };
            }

            // F02 #1: Version regression or same revision with different digest MUST be checked BEFORE L===R fast confirm!
            if (lr && lr.baseRev >= 1 && (rem.revision < lr.baseRev || (rem.revision === lr.baseRev && rem.digest !== lr.baseHash))) {
              return enterConflictState(capOwner, planId, locRes.data, enc.payload, localDigest, rem, [{
                kind: "version_mismatch", pickable: false, path: "/", label: "版本对不上，需核对",
                localSummary: "基线版本 " + lr.baseRev,
                remoteSummary: "云端版本 " + rem.revision
              }], null);
            }

            // Case C: L === R -> converge baseline without writing either side!
            if (localDigest === rem.digest) {
              var nowIso = new Date(clock.now()).toISOString();
              var nextSame = {
                owner: capOwner, planId: planId,
                baseRev: rem.revision, basePayload: cloneDeep(rem.payload), baseHash: rem.digest, baseWriteId: rem.write_id,
                ackLocalRev: locRes.data.localRev, observedLocalRev: locRes.data.localRev, needsScan: false,
                mode: rem.payload.plan.mode, lastSuccessAt: nowIso, blockCode: ""
              };
              return ledger.putLedger(nextSame).then(function () {
                lastGlobalSuccessAt = nowIso;
                setPlanStatus(planId, { state: "clean", lastSuccessAt: nowIso, remoteRev: rem.revision, conflictModel: null, message: "" });
                return { ok: true, action: "already_equal" };
              });
            }

            // No common baseline (e.g. port/library re-verify with same planId) -> manual conflict!
            if (!lr || !lr.basePayload || lr.baseRev < 1) {
              return enterConflictState(capOwner, planId, locRes.data, enc.payload, localDigest, rem, [{
                kind: "no_baseline", pickable: false, path: "/", label: "本机与云端都有这份计划，且缺少共同基线",
                localSummary: summarizeLearningPayload(enc.payload).timeText,
                remoteSummary: summarizeLearningPayload(rem.payload).timeText
              }], null);
            }

            var localChanged = localDigest !== lr.baseHash;
            var remoteChanged = rem.digest !== lr.baseHash;

            // Assemble Feishu-linked wire IDs for BOTH fast-pull and 3-way merge paths (F02 #1)
            var feishuLogSet = Object.create(null);
            var feishuMkSet = Object.create(null);
            if (locRes.data.isLegacy && locRes.data.state) {
              (locRes.data.state.timeLogs || []).forEach(function (l) {
                if (l.feishuRecordId) feishuLogSet[aliasHelper.mapLocalToWire("log", l.id)] = true;
              });
              (locRes.data.state.mistakes || []).forEach(function (m) {
                if (m.feishuRecordId) feishuMkSet[aliasHelper.mapLocalToWire("mistake", m.id)] = true;
              });
            }

            function inspectDeletionImpact(fromPayload, toPayload) {
              var fromLogIds = Object.create(null);
              var toLogIds = Object.create(null);
              var fromMkIds = Object.create(null);
              var toMkIds = Object.create(null);
              (fromPayload.progress.timeLogs || []).forEach(function (x) { fromLogIds[x.id] = true; });
              (toPayload.progress.timeLogs || []).forEach(function (x) { toLogIds[x.id] = true; });
              (fromPayload.progress.mistakes || []).forEach(function (x) { fromMkIds[x.id] = true; });
              (toPayload.progress.mistakes || []).forEach(function (x) { toMkIds[x.id] = true; });
              var removedLogIds = Object.keys(fromLogIds).filter(function (id) { return !toLogIds[id]; });
              var removedMkIds = Object.keys(fromMkIds).filter(function (id) { return !toMkIds[id]; });
              var removedFeishu = removedLogIds.filter(function (id) { return !!feishuLogSet[id]; })
                .concat(removedMkIds.filter(function (id) { return !!feishuMkSet[id]; }));
              var totalRemoved = removedLogIds.length + removedMkIds.length;
              var fromTotal = Object.keys(fromLogIds).length + Object.keys(fromMkIds).length;
              var toTotal = Object.keys(toLogIds).length + Object.keys(toMkIds).length;
              var clearedAll = fromTotal > 0 && toTotal === 0;
              return {
                removedLogIds: removedLogIds,
                removedMkIds: removedMkIds,
                removedFeishu: removedFeishu,
                totalRemoved: totalRemoved,
                clearedAll: clearedAll
              };
            }

            // Case D: L === B, R !== B -> pull remote with ID-set deletion & Feishu-link guards!
            if (!localChanged && remoteChanged) {
              if (isEditingBlocked(planId)) {
                setPlanStatus(planId, { state: "queued", message: "另一台设备有更新，保存后再查看。" });
                return { ok: false, code: "EDITING_DEFERRED" };
              }
              var pullImpact = inspectDeletionImpact(enc.payload, rem.payload);
              if (pullImpact.removedFeishu.length > 0 || pullImpact.totalRemoved >= 2 || pullImpact.clearedAll) {
                var reasonLabel = pullImpact.removedFeishu.length > 0
                  ? ("云端删除了 " + pullImpact.removedFeishu.length + " 条关联飞书的学习记录，需人工确认")
                  : (pullImpact.clearedAll ? "云端将清空已有学习记录，需人工确认" : ("云端减少了 " + pullImpact.totalRemoved + " 条学习记录，需人工确认"));
                return enterConflictState(capOwner, planId, locRes.data, enc.payload, localDigest, rem, [{
                  kind: pullImpact.removedFeishu.length > 0 ? "feishu_linked_delete" : "remote_delete_confirm",
                  pickable: false,
                  path: "/progress",
                  label: reasonLabel,
                  localSummary: summarizeLearningPayload(enc.payload).timeText + "（" + (enc.payload.progress.timeLogs || []).length + " 条打卡）",
                  remoteSummary: summarizeLearningPayload(rem.payload).timeText + "（" + (rem.payload.progress.timeLogs || []).length + " 条打卡）"
                }], null);
              }
              var snapP = pullImpact.totalRemoved > 0
                ? saveRecoverySnapshot(capOwner, planId, "local_before_cloud", enc.payload, localDigest)
                : Promise.resolve();

              return snapP.then(function () {
                setPlanStatus(planId, { state: "pulling", message: "正在应用另一台设备的更新…" });
                return applyToLocalTarget(capOwner, planId, rem.payload, locRes.data.localRev, aliasHelper, { requireClean: true }).then(function (appRes) {
                  return aliasHelper.flushAliases().then(function () {
                    var nowIso = new Date(clock.now()).toISOString();
                    var nextPulled = {
                      owner: capOwner, planId: planId,
                      baseRev: rem.revision, basePayload: cloneDeep(rem.payload), baseHash: rem.digest, baseWriteId: rem.write_id,
                      ackLocalRev: appRes.localRev, observedLocalRev: appRes.localRev, needsScan: false,
                      mode: rem.payload.plan.mode, lastSuccessAt: nowIso, blockCode: ""
                    };
                    return ledger.putLedger(nextPulled).then(function () {
                      lastGlobalSuccessAt = nowIso;
                      setPlanStatus(planId, { state: "clean", lastSuccessAt: nowIso, remoteRev: rem.revision, conflictModel: null, message: "" });
                      return { ok: true, action: "pulled" };
                    });
                  });
                });
              });
            }

            // Case E: L !== B, R === B -> guard bulk local clear/reset BEFORE uploading PATCH (F02 #1)!
            if (localChanged && !remoteChanged) {
              var pushImpact = inspectDeletionImpact(lr.basePayload, enc.payload);
              if (pushImpact.totalRemoved >= 2 || pushImpact.clearedAll) {
                return enterConflictState(capOwner, planId, locRes.data, enc.payload, localDigest, rem, [{
                  kind: "local_bulk_clear",
                  pickable: false,
                  path: "/progress",
                  label: pushImpact.clearedAll ? "本机清空了已有学习记录，上传云端前需人工确认" : ("本机批量减少了 " + pushImpact.totalRemoved + " 条学习记录，上传云端前需人工确认"),
                  localSummary: summarizeLearningPayload(enc.payload).timeText + "（" + (enc.payload.progress.timeLogs || []).length + " 条打卡）",
                  remoteSummary: summarizeLearningPayload(rem.payload).timeText + "（" + (rem.payload.progress.timeLogs || []).length + " 条打卡）"
                }], null);
              }
              var writeIdPatch = generateUuidV4();
              var obPatch = {
                owner: capOwner, planId: planId,
                operation: "patch", expectedRemoteRev: rem.revision, writeId: writeIdPatch,
                frozenPayload: enc.payload, digest: localDigest,
                sourceLocalRev: locRes.data.localRev, scopeGeneration: workspaceGeneration,
                phase: "pending", attempt: 0, nextTryAt: 0
              };
              return ledger.putOutbox(obPatch).then(function () {
                return executeFrozenOutboxWrite(capOwner, capEpoch, planId, obPatch, lr);
              }).then(function (wRes) {
                if (wRes && wRes.code === "REMOTE_ADVANCED_CONFLICT" && wRes.remote) {
                  return reconcilePlanWithRemote(capOwner, capEpoch, planId, lr, aliasHelper, wRes.remote, !!wRes.networkUnknown);
                }
                return wRes;
              });
            }

            // Case F: L !== B && R !== B && L !== R -> Three-Way Merge!
            var mergeRes = mergeThreeWay(lr.basePayload, enc.payload, rem.payload, {
              feishuLinkedLogIds: feishuLogSet,
              feishuLinkedMkIds: feishuMkSet
            });

            if (!mergeRes.ok || cameFromUnknownWrite) {
              return enterConflictState(capOwner, planId, locRes.data, enc.payload, localDigest, rem, mergeRes.conflicts.length > 0 ? mergeRes.conflicts : [{
                kind: "unknown_write_race", pickable: false, path: "/", label: "上次提交回执丢失期间另一台设备也有修改",
                localSummary: summarizeLearningPayload(enc.payload).timeText,
                remoteSummary: summarizeLearningPayload(rem.payload).timeText
              }], cameFromUnknownWrite ? null : mergeRes.mergedPayload);
            }

            // Clean automatic 3-way merge! Follow Section 3.4 commit order:
            // 1. Save recovery snapshot if removals; 2. Apply merged locally via CAS; 3. Update base to R and PATCH M!
            return computePayloadDigest(mergeRes.mergedPayload).then(function (mergedDigest) {
              var snapPre = mergeRes.hasRemovals
                ? saveRecoverySnapshot(capOwner, planId, "local_before_merge", enc.payload, localDigest)
                : Promise.resolve();
              return snapPre.then(function () {
                return applyToLocalTarget(capOwner, planId, mergeRes.mergedPayload, locRes.data.localRev, aliasHelper, { requireClean: true });
              }).then(function (appRes) {
                return aliasHelper.flushAliases().then(function () {
                  var nowIso = new Date(clock.now()).toISOString();
                  var needsUpload = mergedDigest !== rem.digest;
                  var midLedger = {
                    owner: capOwner, planId: planId,
                    baseRev: rem.revision, basePayload: cloneDeep(rem.payload), baseHash: rem.digest, baseWriteId: rem.write_id,
                    ackLocalRev: needsUpload ? locRes.data.localRev : appRes.localRev,
                    observedLocalRev: appRes.localRev, needsScan: needsUpload,
                    mode: rem.payload.plan.mode, lastSuccessAt: needsUpload ? (lr.lastSuccessAt || "") : nowIso, blockCode: ""
                  };
                  return ledger.putLedger(midLedger).then(function () {
                    if (!needsUpload) {
                      lastGlobalSuccessAt = nowIso;
                      setPlanStatus(planId, { state: "clean", lastSuccessAt: nowIso, remoteRev: rem.revision, conflictModel: null, message: "" });
                      return { ok: true, action: "merged_equal_remote" };
                    }
                    var wIdM = generateUuidV4();
                    var obM = {
                      owner: capOwner, planId: planId,
                      operation: "patch", expectedRemoteRev: rem.revision, writeId: wIdM,
                      frozenPayload: mergeRes.mergedPayload, digest: mergedDigest,
                      sourceLocalRev: appRes.localRev, scopeGeneration: workspaceGeneration,
                      phase: "pending", attempt: 0, nextTryAt: 0
                    };
                    return ledger.putOutbox(obM).then(function () {
                      return executeFrozenOutboxWrite(capOwner, capEpoch, planId, obM, midLedger);
                    }).then(function (wRes) {
                      if (wRes && wRes.code === "REMOTE_ADVANCED_CONFLICT" && wRes.remote) {
                        return reconcilePlanWithRemote(capOwner, capEpoch, planId, midLedger, aliasHelper, wRes.remote, !!wRes.networkUnknown);
                      }
                      return wRes;
                    });
                  });
                });
              });
            });
          });
        });
      }).catch(function (err) {
        if (err && (err.code === "STALE_SESSION" || err.aborted)) return { ok: false, code: "STALE_SESSION" };
        if (err && err.code === "LOCAL_CHANGED") {
          setPlanStatus(planId, { state: "queued", message: "本机有新修改，稍后重新合并。" });
          return { ok: false, code: "LOCAL_CHANGED" };
        }
        if (err && (err.kind === "transient" || err.transient || err.code === "TIMEOUT" || err.code === "NETWORK_ERROR")) {
          return scheduleBackoff(capOwner, planId, null, err);
        }
        if (err && (err.kind === "reauth" || err.reauthRequired)) {
          setPlanStatus(planId, { state: "queued", message: "需重新登录后继续同步。" });
          return { ok: false, code: "REAUTH" };
        }
        setPlanStatus(planId, { state: "blocked", blockCode: (err && err.code) || "SYNC_FAILED", message: (err && err.message) || "这份计划暂时无法同步，原数据已保留。" });
        return { ok: false, code: (err && err.code) || "SYNC_FAILED" };
      });
    }

    function enterConflictState(capOwner, planId, locData, localPayload, localDigest, remoteRow, conflicts, candidateMerged) {
      var model = {
        planId: planId,
        title: summarizeLearningPayload(localPayload).title,
        localRev: locData.localRev,
        remoteRev: remoteRow.revision,
        localDigest: localDigest,
        remoteDigest: remoteRow.digest,
        remoteUpdatedAt: remoteRow.updated_at,
        localSummary: summarizeLearningPayload(localPayload),
        remoteSummary: summarizeLearningPayload(remoteRow.payload),
        localPayload: cloneDeep(localPayload),
        remotePayload: cloneDeep(remoteRow.payload),
        candidateMerged: candidateMerged ? cloneDeep(candidateMerged) : null,
        conflicts: conflicts
      };
      setPlanStatus(planId, {
        state: "conflict",
        remoteRev: remoteRow.revision,
        conflictModel: model,
        message: "两台设备都改了这份计划，已帮你保留双方记录。"
      });
      return { ok: false, code: "CONFLICT", conflictModel: model };
    }

    function runPlanSyncLocked(planId, remoteMetaHint, syncOpts) {
      if (!activeOwner || paused || disposed) return Promise.resolve({ ok: false, code: "INACTIVE" });
      if (inFlightPlans[planId]) return inFlightPlans[planId];
      var capOwner = activeOwner;
      var capEpoch = activeSessionEpoch;

      function waitConcurrency() {
        if (concurrentBodies < MAX_CONCURRENT_BODIES) {
          concurrentBodies++;
          return Promise.resolve();
        }
        return new Promise(function (r) { clock.setTimeout(r, 120); }).then(waitConcurrency);
      }

      var p = waitConcurrency().then(function () {
        return tableClient.withLock("wb:sync:" + capOwner + ":" + planId, function () {
          return syncSinglePlanUnlocked(capOwner, capEpoch, planId, remoteMetaHint, syncOpts);
        }).then(function (r) {
          concurrentBodies = Math.max(0, concurrentBodies - 1);
          return r;
        }, function (e) {
          concurrentBodies = Math.max(0, concurrentBodies - 1);
          throw e;
        });
      }).then(function (res) {
        delete inFlightPlans[planId];
        return res;
      }, function (err) {
        delete inFlightPlans[planId];
        throw err;
      });

      inFlightPlans[planId] = p;
      return p;
    }

    /* ---------- First-Login Preparation & Decision Execution (Section 3.2) ---------- */

    function prepareLogin(guestSources) {
      var ctx = tableClient ? tableClient.getContext() : null;
      if (!ctx) return Promise.resolve({ ok: false, code: "NO_SESSION", message: "请先登录账号。" });
      var capOwner = ctx.owner;
      var capEpoch = ctx.sessionEpoch;
      activeOwner = capOwner;
      activeSessionEpoch = capEpoch;

      return Promise.all([
        ledger.getProfile(capOwner),
        ledger.listLedgers(capOwner),
        ledger.listOutbox(capOwner),
        ledger.listDecisions(capOwner),
        getScopeRepo(capOwner).list().catch(function () { return null; }),
        listAllRemoteMeta(capOwner, capEpoch).then(function (rows) { return { ok: true, rows: rows }; }, function (err) { return { ok: false, error: err }; })
      ]).then(function (res) {
        if (!isSameSession(capOwner, capEpoch)) return { ok: false, code: "STALE_SESSION" };
        var profile = res[0];
        var ledgers = res[1] || [];
        var outboxes = res[2] || [];
        var decisions = res[3] || [];
        var localAccItems = res[4];
        var remoteMetaRes = res[5];

        if (!remoteMetaRes.ok || localAccItems === null) {
          return {
            ok: false,
            code: "CANNOT_COMPARE",
            message: "暂时没法核对两边的计划，先在本机学习。",
            detail: remoteMetaRes.error ? remoteMetaRes.error.message : "无法读取本机账号计划目录"
          };
        }

        var remoteRows = remoteMetaRes.rows;
        // Fetch summaries for remote plans (max 2 concurrent)
        var remoteCards = [];
        var idx = 0;
        function fetchNextRemote() {
          if (idx >= remoteRows.length) return Promise.resolve();
          var meta = remoteRows[idx++];
          return fetchRemotePlanRow(capOwner, capEpoch, meta.plan_id).then(function (r) {
            if (r.found) {
              remoteCards.push({
                planId: r.row.plan_id,
                revision: r.row.revision,
                updatedAt: r.row.updated_at,
                digest: r.row.digest,
                payload: r.row.payload,
                summary: summarizeLearningPayload(r.row.payload)
              });
            }
          }).then(fetchNextRemote);
        }
        var workers = [fetchNextRemote()];
        if (remoteRows.length > 1) workers.push(fetchNextRemote());

        return Promise.all(workers).then(function () {
          // Encode summaries of guest plans
          var guestCards = [];
          (guestSources || []).forEach(function (gs) {
            var enc = encodeLearning(gs, {});
            if (enc.ok) {
              guestCards.push({
                guestId: gs.id,
                isLegacy: !!gs.isLegacy,
                updatedAt: gs.updatedAt || "",
                payload: enc.payload,
                summary: summarizeLearningPayload(enc.payload)
              });
            }
          });

          var hasL = localAccItems.length > 0 || ledgers.length > 0 || outboxes.length > 0;
          var hasR = remoteCards.length > 0;
          var hasG = guestCards.length > 0;
          var alreadyReviewed = !!(profile && profile.firstReviewVersion >= 1);

          var scenario = "empty_both";
          if (decisions.length > 0) scenario = "resume_decisions";
          else if (alreadyReviewed || hasL) scenario = "existing_account";
          else if (!hasG && !hasR) scenario = "empty_both";
          else if (!hasG && hasR) scenario = "remote_only";
          else if (hasG && !hasR) scenario = "guest_only";
          else scenario = "both";

          var reviewModel = {
            ok: true,
            owner: capOwner,
            scenario: scenario,
            alreadyReviewed: alreadyReviewed,
            completed: scenario === "existing_account" || scenario === "empty_both",
            localAccountItems: localAccItems,
            remotePlans: remoteCards,
            guestPlans: guestCards,
            pendingDecisions: decisions
          };
          pendingFirstReview = reviewModel.completed ? null : reviewModel;
          emitSummary();
          return reviewModel;
        });
      });
    }

    // Execute user-confirmed first-sync choice (Section 3.2 durable intent log!)
    function decideFirstSync(decisionSpec) {
      var ctx = tableClient ? tableClient.getContext() : null;
      if (!ctx) return Promise.resolve({ ok: false, code: "NO_SESSION", message: "请先登录账号。" });
      var capOwner = ctx.owner;
      var capEpoch = ctx.sessionEpoch;
      var spec = decisionSpec || {};
      var action = spec.action || "defer"; // "keep_both" | "use_cloud" | "replace_cloud" | "defer" | "copy_selected"

      if (action === "defer") {
        pendingFirstReview = null;
        emitSummary();
        return Promise.resolve({ ok: true, action: "defer", openedPlanId: null });
      }

      var decisionId = spec.decisionId || ("dec_" + clock.now() + "_" + generateHex16().slice(0, 8));
      var selectedGuests = Array.isArray(spec.selectedGuests) ? spec.selectedGuests : [];
      var replacePairs = Array.isArray(spec.replacePairs) ? spec.replacePairs : []; // [{ guest, targetRemotePlanId, expectedRemoteRev }]
      var remoteIdsToPull = Array.isArray(spec.remoteIdsToPull) ? spec.remoteIdsToPull : [];
      var createdPlanIds = [];
      var openedPlanId = null;

      var intentRec = {
        owner: capOwner,
        decisionId: decisionId,
        action: action,
        phase: "prepared",
        createdAt: new Date(clock.now()).toISOString(),
        selectedGuestIds: selectedGuests.map(function (g) { return g.guestId; }),
        replacePairs: replacePairs.map(function (rp) { return { guestId: rp.guest.guestId, targetRemotePlanId: rp.targetRemotePlanId, expectedRemoteRev: rp.expectedRemoteRev }; })
      };

      return ledger.putDecision(intentRec).then(function () {
        // 1. Copy selected guest plans into account repo with fresh IDs (keep_both / copy_selected)
        return selectedGuests.reduce(function (p, gCard) {
          return p.then(function () {
            return loadAliasHelper(capOwner, "source_index").then(function (srcAlias) {
              var existingMapped = srcAlias.getSourceMappedPlanId(gCard.guestId);
              var targetPlanId = existingMapped || ("p_" + generateHex16());
              if (!existingMapped) srcAlias.setSourceMap(gCard.guestId, targetPlanId);
              return srcAlias.flushAliases().then(function () {
                return loadAliasHelper(capOwner, targetPlanId).then(function (pAlias) {
                  return applyToLocalTarget(capOwner, targetPlanId, gCard.payload, 0, pAlias, {}).catch(function (err) {
                    if (err && err.code === "CONFLICT") return { ok: true, localRev: 1 }; // Already created before retry!
                    throw err;
                  }).then(function () {
                    createdPlanIds.push(targetPlanId);
                    if (!openedPlanId) openedPlanId = targetPlanId;
                    return runPlanSyncLocked(targetPlanId, null);
                  });
                });
              });
            });
          });
        }, Promise.resolve());
      }).then(function () {
        // 2. Replace specific cloud plan with local guest plan (verified recovery snapshot + conditional PATCH!)
        return replacePairs.reduce(function (p, pair) {
          return p.then(function () {
            var targetPid = pair.targetRemotePlanId;
            return fetchRemotePlanRow(capOwner, capEpoch, targetPid).then(function (freshRem) {
              if (!freshRem.found || freshRem.row.revision !== pair.expectedRemoteRev) {
                throw { code: "REMOTE_CHANGED_DURING_CONFIRM", message: "云端计划在确认期间已有新改动，请重新核对差异。" };
              }
              // Verify recovery snapshot is readable BEFORE replacing cloud!
              return saveRecoverySnapshot(capOwner, targetPid, "remote_before_replace", freshRem.row.payload, freshRem.row.digest).then(function () {
                intentRec.phase = "snapshotVerified";
                return ledger.putDecision(intentRec);
              }).then(function () {
                return computePayloadDigest(pair.guest.payload).then(function (newDigest) {
                  return loadAliasHelper(capOwner, targetPid).then(function (pAlias) {
                    return applyToLocalTarget(capOwner, targetPid, pair.guest.payload, 0, pAlias, {}).catch(function (err) {
                      if (err && err.code === "CONFLICT") {
                        return readLocalTarget(capOwner, targetPid).then(function (loc) {
                          return applyToLocalTarget(capOwner, targetPid, pair.guest.payload, loc.localRev, pAlias, {});
                        });
                      }
                      throw err;
                    }).then(function (appRes) {
                      var obRep = {
                        owner: capOwner, planId: targetPid,
                        operation: "patch", expectedRemoteRev: freshRem.row.revision,
                        writeId: generateUuidV4(),
                        frozenPayload: pair.guest.payload, digest: newDigest,
                        sourceLocalRev: appRes.localRev, scopeGeneration: workspaceGeneration,
                        phase: "pending", attempt: 0, nextTryAt: 0
                      };
                      return ledger.putOutbox(obRep).then(function () {
                        return executeFrozenOutboxWrite(capOwner, capEpoch, targetPid, obRep, null);
                      }).then(function (wRes) {
                        if (!wRes || !wRes.ok) throw { code: "REPLACE_FAILED", message: "替换云端计划未确认成功，旧记录已在恢复中心保留。" };
                        if (!openedPlanId) openedPlanId = targetPid;
                      });
                    });
                  });
                });
              });
            });
          });
        }, Promise.resolve());
      }).then(function () {
        // 3. Pull remaining cloud plans
        return remoteIdsToPull.reduce(function (p, rpid) {
          return p.then(function () {
            if (!openedPlanId) openedPlanId = rpid;
            return runPlanSyncLocked(rpid, null);
          });
        }, Promise.resolve());
      }).then(function () {
        // Mark first review complete for this owner on this device
        return ledger.getProfile(capOwner).then(function (prof) {
          var nextProf = Object.assign({
            owner: capOwner,
            backend: getScopeRepo(capOwner).kind,
            activePlanId: openedPlanId || "",
            linkedLegacyPlanId: linkedLegacyPlanId,
            workspaceGeneration: workspaceGeneration,
            paused: paused,
            lastFullScanAt: new Date(clock.now()).toISOString()
          }, prof || {}, { firstReviewVersion: 1 });
          if (openedPlanId) nextProf.activePlanId = openedPlanId;
          return ledger.putProfile(nextProf);
        }).then(function () {
          return ledger.deleteDecision(capOwner, decisionId);
        }).then(function () {
          pendingFirstReview = null;
          onPlanListChanged();
          emitSummary();
          return { ok: true, action: action, openedPlanId: openedPlanId, createdPlanIds: createdPlanIds };
        });
      });
    }

    /* ---------- Manual Conflict Resolution (Section 3.4 #4) ---------- */

    function resolveConflict(planId, resolution) {
      var ctx = tableClient ? tableClient.getContext() : null;
      if (!ctx || ctx.owner !== activeOwner) return Promise.resolve({ ok: false, code: "NO_SESSION" });
      var capOwner = ctx.owner;
      var capEpoch = ctx.sessionEpoch;
      var st = planStatuses[planId];
      var model = st && st.conflictModel;
      if (!model) return Promise.resolve({ ok: false, code: "NO_CONFLICT", message: "该计划当前没有待处理的冲突。" });

      var choice = resolution.choice; // "keep_both" | "keep_local" | "use_remote" | "custom_merged"
      return Promise.all([
        readLocalTarget(capOwner, planId),
        fetchRemotePlanRow(capOwner, capEpoch, planId),
        loadAliasHelper(capOwner, planId)
      ]).then(function (triple) {
        var curLoc = triple[0];
        var freshRem = triple[1];
        var aliasHelper = triple[2];

        if (!freshRem.found) throw { code: "REMOTE_MISSING", message: "云端计划已不存在，请重新核对。" };
        var curEnc = encodeLearning(curLoc, { mapLocalToWire: aliasHelper.mapLocalToWire });
        if (!curEnc.ok) return { ok: false, code: "LOCAL_ENCODE_FAILED", message: curEnc.message || "本机记录校验失败，请重新核对。" };
        return computePayloadDigest(curEnc.payload).then(function (curLocalDig) {
          if (curLoc.localRev !== model.localRev || curLocalDig !== model.localDigest || freshRem.row.revision !== model.remoteRev || freshRem.row.digest !== model.remoteDigest) {
            return runPlanSyncLocked(planId, null).then(function () {
              return { ok: false, code: "STALE_PREVIEW", message: "预览后本机或云端又有新改动，已刷新差异，请重新确认。" };
            });
          }
          if (choice === "keep_both") {
            var forkId = resolution.forkPlanId || ("p_" + generateHex16());
            var forkPayload = cloneDeep(model.localPayload);
            if (forkPayload.plan.mode === "generic") {
              forkPayload.plan.title = (forkPayload.plan.title + "（本机保留）").slice(0, 60);
            }
            return loadAliasHelper(capOwner, forkId).then(function (forkAlias) {
              return applyToLocalTarget(capOwner, forkId, forkPayload, 0, forkAlias, {}).then(function () {
                return saveRecoverySnapshot(capOwner, planId, "conflict_backup", model.localPayload, model.localDigest);
              }).then(function () {
                return applyToLocalTarget(capOwner, planId, freshRem.row.payload, curLoc.localRev, aliasHelper, { requireClean: true });
              }).then(function (appRes) {
                var nowIso = new Date(clock.now()).toISOString();
                return ledger.putLedger({
                  owner: capOwner, planId: planId,
                  baseRev: freshRem.row.revision, basePayload: cloneDeep(freshRem.row.payload),
                  baseHash: freshRem.row.digest, baseWriteId: freshRem.row.write_id,
                  ackLocalRev: appRes.localRev, observedLocalRev: appRes.localRev, needsScan: false,
                  mode: freshRem.row.payload.plan.mode, lastSuccessAt: nowIso, blockCode: ""
                }).then(function () {
                  setPlanStatus(planId, { state: "clean", conflictModel: null, lastSuccessAt: nowIso, remoteRev: freshRem.row.revision, message: "" });
                  onPlanListChanged();
                  return runPlanSyncLocked(forkId, null).then(function () {
                    return { ok: true, choice: "keep_both", forkPlanId: forkId };
                  });
                });
              });
            });
          }

          if (choice === "use_remote") {
            return saveRecoverySnapshot(capOwner, planId, "local_before_cloud", model.localPayload, model.localDigest).then(function () {
              return applyToLocalTarget(capOwner, planId, freshRem.row.payload, curLoc.localRev, aliasHelper, { requireClean: true });
            }).then(function (appRes) {
              var nowIso = new Date(clock.now()).toISOString();
              return ledger.putLedger({
                owner: capOwner, planId: planId,
                baseRev: freshRem.row.revision, basePayload: cloneDeep(freshRem.row.payload),
                baseHash: freshRem.row.digest, baseWriteId: freshRem.row.write_id,
                ackLocalRev: appRes.localRev, observedLocalRev: appRes.localRev, needsScan: false,
                mode: freshRem.row.payload.plan.mode, lastSuccessAt: nowIso, blockCode: ""
              }).then(function () {
                lastGlobalSuccessAt = nowIso;
                setPlanStatus(planId, { state: "clean", conflictModel: null, lastSuccessAt: nowIso, remoteRev: freshRem.row.revision, message: "" });
                return { ok: true, choice: "use_remote" };
              });
            });
          }

          if (choice === "keep_local" || choice === "custom_merged") {
            var chosenPayload = choice === "custom_merged" ? resolution.payload : model.localPayload;
            var valChosen = validateWire(chosenPayload);
            if (!valChosen.ok) return { ok: false, code: "INVALID_MERGED", message: valChosen.error || "核对结果校验未通过。" };
            var priv = scanLearningPrivacy(valChosen.payload);
            if (!priv.ok) return { ok: false, code: priv.code, message: priv.message };

            // F02 #2: For custom_merged, persist & verify BOTH local AND remote recovery snapshots!
            var backupBothP = saveRecoverySnapshot(capOwner, planId, "remote_before_replace", freshRem.row.payload, freshRem.row.digest)
              .then(function () {
                return choice === "custom_merged"
                  ? saveRecoverySnapshot(capOwner, planId, "local_before_custom", model.localPayload, model.localDigest)
                  : Promise.resolve();
              });

            return backupBothP.then(function () {
              return computePayloadDigest(valChosen.payload);
            }).then(function (chosenDigest) {
              var decId = "conf_" + planId + "_" + freshRem.row.revision + "_" + String(curLoc.localRev);
              return ledger.putDecision({
                owner: capOwner,
                decisionId: decId,
                kind: choice,
                planId: planId,
                sessionEpoch: capEpoch,
                localRev: curLoc.localRev,
                localDigest: model.localDigest,
                remoteRev: freshRem.row.revision,
                remoteDigest: freshRem.row.digest,
                candidateDigest: chosenDigest,
                phase: "snapshotVerified",
                updatedAt: new Date(clock.now()).toISOString()
              }).then(function () {
                var applyCustomP = choice === "custom_merged"
                  ? applyToLocalTarget(capOwner, planId, valChosen.payload, curLoc.localRev, aliasHelper, { requireClean: true })
                  : Promise.resolve({ ok: true, localRev: curLoc.localRev });

                return applyCustomP.then(function (appRes) {
                  var ob = {
                    owner: capOwner, planId: planId,
                    operation: "patch", expectedRemoteRev: freshRem.row.revision,
                    writeId: generateUuidV4(),
                    frozenPayload: valChosen.payload, digest: chosenDigest,
                    sourceLocalRev: appRes.localRev, scopeGeneration: workspaceGeneration,
                    phase: "pending", attempt: 0, nextTryAt: 0
                  };
                  return ledger.putOutbox(ob).then(function () {
                    return executeFrozenOutboxWrite(capOwner, capEpoch, planId, ob, null);
                  }).then(function (wRes) {
                    if (wRes && wRes.ok) {
                      setPlanStatus(planId, { conflictModel: null });
                      return ledger.deleteDecision(capOwner, decId).catch(function () {}).then(function () {
                        return { ok: true, choice: choice };
                      });
                    }
                    return { ok: false, code: "PATCH_FAILED", message: "提交未确认成功，已保留恢复副本，请重试。" };
                  });
                });
              });
            });
          }

          return { ok: false, code: "UNKNOWN_CHOICE", message: "未知的冲突处理选项。" };
        });
      });
    }

    /* ---------- Reconcile All, Enqueue Commit, Polling & Recovery Center ---------- */

    function reconcile(opts) {
      var o = opts || {};
      var ctx = tableClient ? tableClient.getContext() : null;
      if (!ctx || disposed) return Promise.resolve({ ok: false, code: "NO_SESSION" });
      if (paused && !o.force) return Promise.resolve({ ok: false, code: "PAUSED" });
      if (pendingFirstReview && !pendingFirstReview.completed) {
        return Promise.resolve({ ok: false, code: "REVIEW_PENDING" });
      }
      var now = clock.now();
      if (!o.manual && !o.bypassCoalesce && (now - lastReconcileTriggerAt) < TRIGGER_COALESCE_MS) {
        return Promise.resolve({ ok: true, coalesced: true });
      }
      var capOwner = ctx.owner;
      var capEpoch = ctx.sessionEpoch;
      activeOwner = capOwner;
      activeSessionEpoch = capEpoch;

      var capGen = workspaceGeneration;
      // F16: Respect account-level list 429 retryFloor across ALL entries, and listNextTryAt on auto entries!
      return ledger.getProfile(capOwner).catch(function () { return null; }).then(function (prof) {
        if (!isSameSession(capOwner, capEpoch) || workspaceGeneration !== capGen) return { ok: false, code: "STALE_SESSION" };
        var tNow = clock.now();
        if (prof && prof.listRetryFloor && tNow < prof.listRetryFloor) {
          scheduleEarliestRetry();
          return { ok: false, code: "RATE_LIMITED_FLOOR", nextTryAt: prof.listRetryFloor };
        }
        if (!o.manual && prof && prof.listNextTryAt && tNow < prof.listNextTryAt) {
          scheduleEarliestRetry();
          return { ok: false, code: "BACKOFF_WAITING", nextTryAt: prof.listNextTryAt };
        }
        lastReconcileTriggerAt = tNow;

        return Promise.all([
          getScopeRepo(capOwner).list().catch(function () { return null; }),
          ledger.listLedgers(capOwner),
          ledger.listOutbox(capOwner),
          listAllRemoteMeta(capOwner, capEpoch).then(function (rows) { return { ok: true, rows: rows }; }, function (err) { return { ok: false, error: err }; })
        ]).then(function (res) {
          if (!isSameSession(capOwner, capEpoch) || workspaceGeneration !== capGen) return { ok: false, code: "STALE_SESSION" };
          var localItems = res[0];
          var ledgers = res[1] || [];
          var outboxes = res[2] || [];
          var remMetaRes = res[3];

          // F15 #3: Never silently treat local repo list failure as empty!
          if (localItems === null) {
            emitSummary();
            return { ok: false, code: "CANNOT_COMPARE", message: "无法读取本机账号计划列表，已暂停对账以防误判为空。" };
          }

          if (!remMetaRes.ok) {
            var err = remMetaRes.error;
            if (err && (err.kind === "transient" || err.transient || err.code === "NETWORK_ERROR" || err.code === "TIMEOUT")) {
              return scheduleListBackoff(capOwner, err).then(function (timing) {
                localItems.forEach(function (it) {
                  var cur = planStatuses[it.id];
                  if (!cur || cur.state === "queued" || cur.state === "checking" || cur.state === "waitNetwork") {
                    setPlanStatus(it.id, { state: "waitNetwork", attempt: timing.attempt, nextTryAt: timing.nextTryAt, retryFloor: timing.retryFloor, message: err.message || "暂时连不上，已保存在本机。" });
                  }
                });
                emitSummary();
                return { ok: false, code: (err && err.code) || "LIST_FAILED", nextTryAt: timing.nextTryAt, message: err && err.message };
              });
            } else if (err && err.kind === "blocked") {
              localItems.forEach(function (it) {
                setPlanStatus(it.id, { state: "blocked", blockCode: err.code, message: err.message });
              });
            }
            emitSummary();
            return { ok: false, code: (err && err.code) || "LIST_FAILED", message: err && err.message };
          }

          return clearListBackoff(capOwner).then(function () {
            var remById = Object.create(null);
            var planIdSet = Object.create(null);
            remMetaRes.rows.forEach(function (r) { remById[r.plan_id] = r; planIdSet[r.plan_id] = true; });
            localItems.forEach(function (it) { if (!it.damaged) planIdSet[it.id] = true; });
            outboxes.forEach(function (ob) { planIdSet[ob.planId] = true; });
            if (linkedLegacyPlanId) planIdSet[linkedLegacyPlanId] = true;

            var ledgerById = Object.create(null);
            ledgers.forEach(function (lr) { ledgerById[lr.planId] = lr; });

            var markScanPs = localItems.filter(function (it) { return !it.damaged; }).map(function (it) {
              var lr = ledgerById[it.id];
              if (lr && lr.ackLocalRev !== it.revision && !lr.needsScan) {
                lr.observedLocalRev = it.revision;
                lr.needsScan = true;
                return ledger.putLedger(lr);
              }
              return Promise.resolve();
            });

            return Promise.all(markScanPs).then(function () {
              var activeSt = getActiveStore();
              var activePid = activeSt ? (activeSt.isLegacy ? linkedLegacyPlanId : activeSt.id) : null;
              var orderedIds = Object.keys(planIdSet);
              orderedIds.sort(function (a, b) {
                if (a === activePid) return -1;
                if (b === activePid) return 1;
                return codeUnitCompare(a, b);
              });

              var synced = 0, pending = 0, conflicted = 0;
              return orderedIds.reduce(function (p, pid) {
                return p.then(function () {
                  if (!isSameSession(capOwner, capEpoch)) return;
                  var curSt = planStatuses[pid];
                  if (curSt && (curSt.state === "conflict" || curSt.state === "blocked") && !o.retryBlocked) {
                    if (curSt.state === "conflict") conflicted++;
                    else pending++;
                    return;
                  }
                  return runPlanSyncLocked(pid, remById[pid] || null, { manual: !!o.manual }).then(function (r) {
                    if (r && r.ok) synced++;
                    else if (r && r.code === "CONFLICT") conflicted++;
                    else pending++;
                  });
                });
              }, Promise.resolve()).then(function () {
                scheduleEarliestRetry();
                emitSummary();
                return { ok: true, synced: synced, pending: pending, conflicted: conflicted };
              });
            });
          });
        });
      });
    }

    function enqueueCommit(evt) {
      if (!evt || !activeOwner || disposed) return;
      if (evt.ownerOrGuest !== activeOwner) return;
      if (evt.origin === "cloudApply") return; // Never echo cloudApply back to cloud!
      var planId = evt.id;
      if (!PLAN_ID_RE.test(planId)) return;

      lastActivityAt = clock.now();
      setPlanStatus(planId, { state: "queued", message: "本机已保存，等待云端确认。" });

      // Mark needsScan in ledger
      ledger.getLedger(activeOwner, planId).then(function (lr) {
        if (lr) {
          lr.observedLocalRev = evt.localRev;
          lr.needsScan = true;
          return ledger.putLedger(lr);
        }
      }).catch(function () {});

      if (paused || (pendingFirstReview && !pendingFirstReview.completed)) return;

      var now = clock.now();
      var slot = debounceTimers[planId];
      if (!slot) {
        slot = { timerId: null, firstAt: now };
        debounceTimers[planId] = slot;
      }
      if (slot.timerId !== null) clock.clearTimeout(slot.timerId);
      var elapsed = now - slot.firstAt;
      var waitMs = elapsed >= MAX_WAIT_MS ? 0 : Math.min(DEBOUNCE_MS, MAX_WAIT_MS - elapsed);
      slot.timerId = clock.setTimeout(function () {
        delete debounceTimers[planId];
        runPlanSyncLocked(planId, null).catch(function () {});
      }, waitMs);
    }

    function scheduleNextPoll() {
      if (pollTimerId !== null) { clock.clearTimeout(pollTimerId); pollTimerId = null; }
      if (disposed || paused || !activeOwner) return;
      if (typeof global.document !== "undefined" && global.document.hidden) return;
      var idle = (clock.now() - lastActivityAt) >= POLL_IDLE_THRESHOLD_MS;
      var delay = idle ? POLL_IDLE_MS : (POLL_ACTIVE_MS + Math.floor(POLL_JITTER_MS * randomFn()));
      pollTimerId = clock.setTimeout(function () {
        pollTimerId = null;
        if (disposed || paused || !activeOwner) return;
        if (typeof global.document !== "undefined" && global.document.hidden) return;
        if (typeof global.navigator !== "undefined" && global.navigator.onLine === false) {
          scheduleNextPoll();
          return;
        }
        tableClient.withLock("wb:poll:" + activeOwner, function () {
          return reconcile({ manual: false });
        }).catch(function () {}).then(scheduleNextPoll);
      }, delay);
    }

    function bindOwner(owner, sessionEpoch, opts) {
      var o = opts || {};
      clearAllTimers();
      activeOwner = owner || null;
      activeSessionEpoch = sessionEpoch || 0;
      workspaceGeneration++;
      linkedLegacyPlanId = o.linkedLegacyPlanId || null;
      planStatuses = Object.create(null);
      pendingFirstReview = null;
      if (activeOwner) {
        ledger.getProfile(activeOwner).then(function (prof) {
          if (prof && typeof prof.paused === "boolean") paused = prof.paused;
          emitSummary();
          scheduleNextPoll();
        }).catch(function () { scheduleNextPoll(); });
      }
      emitSummary();
    }

    function clearAllTimers() {
      if (pollTimerId !== null) { clock.clearTimeout(pollTimerId); pollTimerId = null; }
      if (retryTimerId !== null) { clock.clearTimeout(retryTimerId); retryTimerId = null; }
      Object.keys(debounceTimers).forEach(function (k) {
        if (debounceTimers[k] && debounceTimers[k].timerId !== null) clock.clearTimeout(debounceTimers[k].timerId);
      });
      debounceTimers = Object.create(null);
    }

    function setPaused(nextPaused) {
      paused = !!nextPaused;
      if (paused) clearAllTimers();
      else scheduleNextPoll();
      if (activeOwner) {
        ledger.getProfile(activeOwner).then(function (prof) {
          var next = Object.assign({ owner: activeOwner, firstReviewVersion: 1 }, prof || {}, { paused: paused });
          return ledger.putProfile(next);
        }).catch(function () {});
      }
      emitSummary();
      if (!paused && activeOwner) reconcile({ manual: true }).catch(function () {});
    }

    function listRecoverySnapshots() {
      if (!activeOwner) return Promise.resolve([]);
      return ledger.listRecovery(activeOwner).then(function (rows) {
        return rows.sort(function (a, b) { return codeUnitCompare(b.createdAt, a.createdAt); });
      });
    }

    // Recovery ALWAYS creates a brand-new independent planId (never rolls back a row edited by another device!)
    function restoreRecoverySnapshot(planId, snapshotId) {
      if (!activeOwner) return Promise.reject({ code: "NO_SESSION" });
      var capOwner = activeOwner;
      return ledger.listRecovery(capOwner).then(function (rows) {
        var found = rows.find(function (r) { return r.planId === planId && r.snapshotId === snapshotId; });
        if (!found || !found.payload) throw { code: "NOT_FOUND", message: "未找到该恢复记录。" };
        var newId = "p_" + generateHex16();
        var payloadCopy = cloneDeep(found.payload);
        if (payloadCopy.plan.mode === "generic") {
          payloadCopy.plan.title = (payloadCopy.plan.title + "（恢复副本）").slice(0, 60);
        }
        return loadAliasHelper(capOwner, newId).then(function (pAlias) {
          return applyToLocalTarget(capOwner, newId, payloadCopy, 0, pAlias, {}).then(function () {
            onPlanListChanged();
            return runPlanSyncLocked(newId, null).catch(function () {}).then(function () {
              return { ok: true, newPlanId: newId };
            });
          });
        });
      });
    }

    function deleteRecoverySnapshot(planId, snapshotId) {
      if (!activeOwner) return Promise.resolve(false);
      return ledger.deleteRecovery(activeOwner, planId, snapshotId);
    }

    function resetAccountPlanEverywhere(planId, expectedLocalRev, expectedRemoteRev) {
      var ctx = tableClient ? tableClient.getContext() : null;
      if (!ctx || ctx.owner !== activeOwner) return Promise.resolve({ ok: false, code: "NO_SESSION" });
      var capOwner = ctx.owner;
      var capEpoch = ctx.sessionEpoch;
      return Promise.all([
        readLocalTarget(capOwner, planId),
        fetchRemotePlanRow(capOwner, capEpoch, planId),
        loadAliasHelper(capOwner, planId)
      ]).then(function (triple) {
        var curLoc = triple[0];
        var freshRem = triple[1];
        var pAlias = triple[2];
        if (!freshRem.found || freshRem.row.revision !== expectedRemoteRev || curLoc.localRev !== expectedLocalRev) {
          return { ok: false, code: "VERSION_CHANGED", message: "计划版本刚刚发生变化，确认已失效，请重新核对。" };
        }
        // Save verified recovery snapshot first!
        return saveRecoverySnapshot(capOwner, planId, "before_reset", freshRem.row.payload, freshRem.row.digest).then(function () {
          var freshProg = freshRem.row.payload.plan.mode === "builtin"
            ? encodeLearning({ isLegacy: false, plan: freshRem.row.payload.plan, progress: S.createDefaultRouteBState(P.getBuiltinRouteB()) }).payload.progress
            : encodeLearning({ isLegacy: false, plan: freshRem.row.payload.plan, progress: S.createGenericProgress(freshRem.row.compiled) }).payload.progress;
          var blankPayload = { wireVersion: 1, plan: cloneDeep(freshRem.row.payload.plan), progress: freshProg };
          return computePayloadDigest(blankPayload).then(function (blankDigest) {
            return applyToLocalTarget(capOwner, planId, blankPayload, curLoc.localRev, pAlias, {}).then(function (appRes) {
              var ob = {
                owner: capOwner, planId: planId,
                operation: "patch", expectedRemoteRev: freshRem.row.revision,
                writeId: generateUuidV4(),
                frozenPayload: blankPayload, digest: blankDigest,
                sourceLocalRev: appRes.localRev, scopeGeneration: workspaceGeneration,
                phase: "pending", attempt: 0, nextTryAt: 0
              };
              return ledger.putOutbox(ob).then(function () {
                return executeFrozenOutboxWrite(capOwner, capEpoch, planId, ob, null);
              });
            });
          });
        });
      });
    }

    function dispose() {
      disposed = true;
      clearAllTimers();
      activeOwner = null;
      planStatuses = Object.create(null);
      pendingFirstReview = null;
      summaryListeners = [];
    }

    function encodeLegacyWithAliases(owner, planId, legacyState) {
      return loadAliasHelper(owner, planId).then(function (pAlias) {
        var enc = encodeLearning({ isLegacy: true, state: legacyState }, pAlias);
        if (!enc.ok) return enc;
        return pAlias.flush().then(function () {
          return computePayloadDigest(enc.payload).then(function (digest) {
            return { ok: true, payload: enc.payload, digest: digest };
          });
        });
      });
    }

    function hasPendingOutbox(owner, planId) {
      if (!owner || !planId) return Promise.resolve(false);
      return ledger.getOutbox(owner, planId).then(function (ob) { return !!ob; });
    }

    return {
      bindOwner: bindOwner,
      setLinkedLegacyPlanId: function (pid) { linkedLegacyPlanId = pid || null; },
      encodeLegacyWithAliases: encodeLegacyWithAliases,
      hasPendingOutbox: hasPendingOutbox,
      prepareLogin: prepareLogin,
      decideFirstSync: decideFirstSync,
      enqueueCommit: enqueueCommit,
      reconcile: reconcile,
      syncPlan: runPlanSyncLocked,
      resolveConflict: resolveConflict,
      resetAccountPlanEverywhere: resetAccountPlanEverywhere,
      listRecoverySnapshots: listRecoverySnapshots,
      restoreRecoverySnapshot: restoreRecoverySnapshot,
      deleteRecoverySnapshot: deleteRecoverySnapshot,
      pause: function () { setPaused(true); },
      resumeSync: function () { setPaused(false); },
      notifyActivity: function () { lastActivityAt = clock.now(); },
      notifyVisibility: function (hidden) {
        if (hidden) clearAllTimers();
        else {
          lastActivityAt = clock.now();
          if (activeOwner && !paused) {
            reconcile({ manual: false }).catch(function () {});
            scheduleEarliestRetry();
            scheduleNextPoll();
          }
        }
      },
      notifyOffline: function () {
        clearAllTimers();
        emitSummary();
      },
      notifyOnline: function () {
        lastActivityAt = clock.now();
        if (activeOwner && !paused) {
          reconcile({ manual: false, bypassCoalesce: true }).catch(function () {});
          scheduleEarliestRetry();
          scheduleNextPoll();
        }
      },
      getSummary: computeOverallState,
      getPendingReview: function () { return pendingFirstReview; },
      subscribeSummary: function (listener) {
        if (typeof listener !== "function") return function () {};
        summaryListeners.push(listener);
        return function () { summaryListeners = summaryListeners.filter(function (fn) { return fn !== listener; }); };
      },
      dispose: dispose
    };
  }

  var PER_ITEM_ALLOWED_KINDS = {
    plan: true, dailyNote: true, timeLog: true, mistake: true, task: true,
    event: true, exam: true, d1Gate: true, v2Task: true, marchWeek1: true,
    rubric: true, quickSubmitGuard: true, fuse: true, summerDecision: true, gpaLevel: true
  };

  function isConflictModelPerItemEligible(model) {
    if (!model || !model.candidateMerged || !Array.isArray(model.conflicts) || model.conflicts.length === 0) return false;
    return model.conflicts.every(function (c) {
      if (!c || !PER_ITEM_ALLOWED_KINDS[c.kind] || c.pickable === false) return false;
      if (!Object.prototype.hasOwnProperty.call(c, "localValue") || !Object.prototype.hasOwnProperty.call(c, "remoteValue")) return false;
      return true;
    });
  }

  function finalizeDailyNotePresence(targetPayload, notePresence) {
    if (!targetPayload || !targetPayload.progress || !targetPayload.progress.dailyNotes || !notePresence) return;
    Object.keys(notePresence).forEach(function (d) {
      var st = notePresence[d];
      var cur = targetPayload.progress.dailyNotes[d];
      if (!cur) return;
      var winAbsent = st.win === false || (st.win === undefined && cur.win === "");
      var blkAbsent = st.blocker === false || (st.blocker === undefined && cur.blocker === "");
      if (st.win === false && st.blocker === false) {
        delete targetPayload.progress.dailyNotes[d];
      } else if (winAbsent && blkAbsent && (st.win === false || st.blocker === false)) {
        delete targetPayload.progress.dailyNotes[d];
      }
    });
  }

  function applySingleConflictPick(targetPayload, conflict, pick, manualText, notePresence) {
    if (!conflict || !PER_ITEM_ALLOWED_KINDS[conflict.kind] || conflict.pickable === false) {
      return { ok: false, error: "该冲突类型不支持逐条选择，请使用整份保留或替换。" };
    }
    if (!Object.prototype.hasOwnProperty.call(conflict, "localValue") || !Object.prototype.hasOwnProperty.call(conflict, "remoteValue")) {
      return { ok: false, error: "该冲突缺少完整双侧值，禁止逐条提交。" };
    }
    var chosen = pick === "remote" ? conflict.remoteValue : conflict.localValue;
    var p = targetPayload.progress;
    if (conflict.kind === "plan") {
      if (!chosen || typeof chosen !== "object") return { ok: false, error: "计划定义候选值无效。" };
      targetPayload.plan = JSON.parse(JSON.stringify(chosen));
      return { ok: true };
    }
    if (conflict.kind === "dailyNote" && conflict.id) {
      var parts = conflict.id.split(":");
      var d = parts[0], f = parts[1];
      if (pick === "manual") {
        var rawManual = String(manualText || "");
        if (rawManual.length > 1000) {
          return { ok: false, error: "「" + (conflict.label || d) + "」手动整理超出 1000 字上限（当前 " + rawManual.length + " 字），请精简后再保存。" };
        }
        if (!p.dailyNotes[d]) p.dailyNotes[d] = { win: "", blocker: "" };
        p.dailyNotes[d][f] = rawManual;
        if (notePresence) {
          if (!notePresence[d]) notePresence[d] = {};
          notePresence[d][f] = true;
        }
        return { ok: true };
      }
      var chosenPresent = pick === "remote" ? (conflict.remotePresent !== false) : (conflict.localPresent !== false);
      if (notePresence) {
        if (!notePresence[d]) notePresence[d] = {};
        notePresence[d][f] = chosenPresent;
      }
      if (!p.dailyNotes[d]) p.dailyNotes[d] = { win: "", blocker: "" };
      p.dailyNotes[d][f] = chosenPresent ? String(chosen || "") : "";
      return { ok: true };
    }
    if (conflict.kind === "timeLog" && conflict.id) {
      p.timeLogs = (p.timeLogs || []).filter(function (x) { return x.id !== conflict.id; });
      if (chosen) p.timeLogs.push(JSON.parse(JSON.stringify(chosen)));
      return { ok: true };
    }
    if (conflict.kind === "mistake" && conflict.id) {
      p.mistakes = (p.mistakes || []).filter(function (x) { return x.id !== conflict.id; });
      if (chosen) p.mistakes.push(JSON.parse(JSON.stringify(chosen)));
      return { ok: true };
    }
    if (conflict.kind === "task" && conflict.id) {
      if (chosen) p.tasks[conflict.id] = JSON.parse(JSON.stringify(chosen));
      else delete p.tasks[conflict.id];
      return { ok: true };
    }
    if (conflict.kind === "event" && conflict.id) {
      if (chosen) p.events[conflict.id] = JSON.parse(JSON.stringify(chosen));
      else delete p.events[conflict.id];
      return { ok: true };
    }
    if (conflict.kind === "exam" && conflict.id) {
      if (chosen) p.exams[conflict.id] = JSON.parse(JSON.stringify(chosen));
      return { ok: true };
    }
    if (conflict.kind === "d1Gate" && conflict.id) {
      if (!chosen || typeof chosen.done !== "boolean" || typeof chosen.aux !== "string") return { ok: false, error: "D1 门禁候选值无效。" };
      p.d1Gates[conflict.id] = chosen.done;
      p.auxTaskStates[conflict.id] = chosen.aux;
      return { ok: true };
    }
    if (conflict.kind === "v2Task" && conflict.id) {
      if (!chosen || !chosen.v2 || typeof chosen.v2 !== "object" || typeof chosen.aux !== "string") return { ok: false, error: "V2.0 预研项候选值无效。" };
      p.v2Tasks[conflict.id] = JSON.parse(JSON.stringify(chosen.v2));
      p.auxTaskStates[conflict.id] = chosen.aux;
      return { ok: true };
    }
    if (conflict.kind === "marchWeek1" && conflict.id) {
      if (!chosen || typeof chosen.done !== "boolean" || typeof chosen.aux !== "string") return { ok: false, error: "三月首周候选值无效。" };
      p.marchWeek1[conflict.id] = chosen.done;
      p.auxTaskStates[conflict.id] = chosen.aux;
      return { ok: true };
    }
    if (conflict.kind === "rubric" && conflict.id) {
      if (chosen !== "unread" && chosen !== "reviewed" && chosen !== "mastered") return { ok: false, error: "评分点枚举值无效。" };
      p.rubricMastery[conflict.id] = chosen;
      return { ok: true };
    }
    if (conflict.kind === "quickSubmitGuard" && conflict.id) {
      if (typeof chosen !== "boolean") return { ok: false, error: "交卷核对必须为布尔值。" };
      p.quickSubmitGuard[conflict.id] = chosen;
      return { ok: true };
    }
    if (conflict.kind === "fuse" && chosen) {
      p.fuseOverride = chosen.override;
      p.fuseOverrideReason = chosen.reason;
      if (pick === "remote" && conflict.coupledExamRemote) {
        p.exams.ex_m1 = JSON.parse(JSON.stringify(conflict.coupledExamRemote));
      } else if (pick === "local" && conflict.coupledExamLocal) {
        p.exams.ex_m1 = JSON.parse(JSON.stringify(conflict.coupledExamLocal));
      }
      return { ok: true };
    }
    if (conflict.kind === "summerDecision" && chosen) {
      p.summerDecision = JSON.parse(JSON.stringify(chosen));
      return { ok: true };
    }
    if (conflict.kind === "gpaLevel" && chosen) {
      p.gpaLevel = chosen;
      return { ok: true };
    }
    return { ok: false, error: "未知冲突类型：" + String(conflict.kind) };
  }

  // Expose ONLY stateless factories and pure codec/merge helpers on window!
  global.WorkbenchCloudSync = {
    ABSENT: ABSENT,
    MAX_WIRE_BYTES: MAX_WIRE_BYTES,
    MAX_PLAN_BYTES: MAX_PLAN_BYTES,
    DEBOUNCE_MS: DEBOUNCE_MS,
    MAX_WAIT_MS: MAX_WAIT_MS,
    PER_ITEM_ALLOWED_KINDS: PER_ITEM_ALLOWED_KINDS,
    stableStringify: stableStringify,
    computePayloadDigest: computePayloadDigest,
    scanLearningPrivacy: scanLearningPrivacy,
    encodeLearning: encodeLearning,
    validateWire: validateWire,
    combineLocalOnly: combineLocalOnly,
    summarizeLearningPayload: summarizeLearningPayload,
    mergeThreeWay: mergeThreeWay,
    isConflictModelPerItemEligible: isConflictModelPerItemEligible,
    finalizeDailyNotePresence: finalizeDailyNotePresence,
    applySingleConflictPick: applySingleConflictPick,
    createCloudLedger: createCloudLedger,
    createCloudSync: createCloudSync
  };
})(window);
