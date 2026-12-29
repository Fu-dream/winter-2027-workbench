/* Study Workbench — Gamification Engine ("学习进阶", rule version: growth-v1)
 * Pure derived numerical engine, local-only preferences, isolated IndexedDB reward ledger,
 * and zero-asset Web Audio soft chime synthesizer.
 * Zero network calls, zero external dependencies, zero mutation of learning state or cloud wire.
 */
(function (global) {
  "use strict";

  var RULE_VERSION = "growth-v1";
  var PREFS_KEY = "winter2027_growth_prefs_v1";
  var GROWTH_IDB_NAME = "winter2027_growth_v1";
  var GROWTH_IDB_VERSION = 1;
  var CANONICAL_SG_KEYS = ["sg1", "sg2", "sg3", "sg4", "sg5", "sg6"];
  var ROUTE_B_TEMPLATE_ID = "route-b-140h";
  var ROUTE_B_REVISION = "2026-12-26";

  var CONSTANTS = Object.freeze({
    RULE_VERSION: RULE_VERSION,
    TIME_MIN_MINUTES: 5,
    TIME_SEG1_END: 25,
    TIME_SEG2_END: 75,
    TIME_SEG3_END: 150,
    TIME_SEG2_DIV: 5,
    TIME_SEG3_DIV: 15,
    TIME_DAY_CAP_XP: 40,
    DAY_PHYSICAL_LIMIT_MINUTES: 1440,
    DAY_PHYSICAL_LIMIT_HOURS: 24,
    TASK_BUILTIN_TODO: 0,
    TASK_BUILTIN_TOOL_ONLY: 0,
    TASK_BUILTIN_PROMPTED: 8,
    TASK_BUILTIN_INDEPENDENT: 20,
    TASK_GENERIC_DONE: 12,
    EVENT_GENERIC_MILESTONE: 6,
    EVENT_GENERIC_EXAM_BASE: 8,
    EVENT_GENERIC_EXAM_RECORDED_BONUS: 8,
    EVENT_BUILTIN_BASE: 8,
    EVENT_BUILTIN_TIMED_BONUS: 8,
    EVENT_BUILTIN_CHECKED_BONUS: 8,
    EVENT_BUILTIN_REVIEWED_BONUS: 4,
    MISTAKE_MASTERED_XP: 6,
    TASK_CAP_BASE: 120,
    MISTAKE_CAP_BASE: 24,
    COMPRESS_DIV: 4,
    RHYTHM_DAY_MINUTES: 15,
    RHYTHM_GRACE_SPAN: 7,
    REWARD_XP_PER_POINT: 25,
    REWARD_MIN_COST: 1,
    REWARD_MAX_COST: 999,
    REWARD_MAX_ACTIVE_ITEMS: 12,
    REWARD_MAX_NAME_POINTS: 32,
    TRIAL_WEIGHT_TASKS: 50,
    TRIAL_WEIGHT_EVENTS: 30,
    TRIAL_WEIGHT_TIME: 20,
    FEEDBACK_MERGE_MS: 250,
    FEEDBACK_THROTTLE_MS: 2000,
    FEEDBACK_STALE_GESTURE_MS: 5000,
    SOUND_FREQ_NORMAL: 880,
    SOUND_FREQ_MILESTONE: 1120,
    SOUND_PEAK_GAIN: 0.022,
    SOUND_ATTACK_SEC: 0.004,
    SOUND_DECAY_SEC: 0.070,
    SOUND_RELEASE_SEC: 0.085,
    SOUND_STOP_SEC: 0.090,
    SHARE_MAX_SUMMARY_LEN: 360
  });

  var ROUTE_B_PAIR_GROUPS = Object.freeze([
    Object.freeze({ id: "B1", taskId: "w1_t3", examIds: Object.freeze(["ex_lq1"]) }),
    Object.freeze({ id: "B2", taskId: "w2_t1", examIds: Object.freeze(["ex_lq2"]) }),
    Object.freeze({ id: "B3", taskId: "w3_t1", examIds: Object.freeze(["ex_lq3", "ex_lq4"]) }),
    Object.freeze({ id: "B4", taskId: "w4_t1", examIds: Object.freeze(["ex_m1"]) }),
    Object.freeze({ id: "B5", taskId: "w7_t1", examIds: Object.freeze(["ex_ct1"]) }),
    Object.freeze({ id: "B6", taskId: "w7_t3", examIds: Object.freeze(["ex_m2"]) })
  ]);

  var LEVEL_TIERS = Object.freeze([
    Object.freeze({ min: 1, max: 3, title: "起步" }),
    Object.freeze({ min: 4, max: 7, title: "积累" }),
    Object.freeze({ min: 8, max: 12, title: "进阶" }),
    Object.freeze({ min: 13, max: 19, title: "深耕" }),
    Object.freeze({ min: 20, max: 29, title: "笃行" }),
    Object.freeze({ min: 30, max: Infinity, title: "日新" })
  ]);

  var STAMP_ORDER = Object.freeze([
    "session25",
    "task3",
    "spaced3",
    "mistake3",
    "exam1",
    "period1"
  ]);

  var STAMP_META = Object.freeze({
    session25: Object.freeze({ id: "session25", title: "落笔", requirement: "任一有效日累计练满 25 分钟" }),
    task3:     Object.freeze({ id: "task3",     title: "有成", requirement: "完成 3 项合格主任务" }),
    spaced3:   Object.freeze({ id: "spaced3",   title: "常练", requirement: "至少 3 个不同应学日各练满 15 分钟" }),
    mistake3:  Object.freeze({ id: "mistake3",  title: "订正", requirement: "已有 3 道合格错题标为掌握" }),
    exam1:     Object.freeze({ id: "exam1",     title: "复核", requirement: "至少一场有效考试完成验收记录" }),
    period1:   Object.freeze({ id: "period1",   title: "收卷", requirement: "至少一个已开始的非空阶段试炼达到 100%" })
  });

  var COPY = Object.freeze({
    panelTitle: "学习进阶",
    previewText: "计划开始后显示进阶",
    reviewText: "进阶数据待核对",
    unsupportedTemplate: "当前模板暂不支持进阶",
    pendingSave: "等保存完成",
    recalculatedNote: "已按当前记录重算",
    needIronLawText: "独立验收待确认",
    pendingFuseText: "待模考判定",
    cancelledTrackText: "本期不安排",
    unassignedTrackName: "未分方向",
    notStartedTrackText: "还没开始",
    restPeriodText: "本阶段休息",
    doneNextText: "这段先到这里",
    pureButtonLabel: "纯粹",
    restoreButtonLabel: "显示进阶",
    audioUnsupported: "当前环境不支持提示音",
    ledgerUnavailable: "这里不能可靠保存兑换记录",
    rewardPromptTitle: "想给自己留个奖励吗",
    rewardPromptDesc: "从启用以后开始计分。只在这个浏览器或应用里记账，请固定一台设备兑换",
    rewardEnableBtn: "启用本机奖励",
    rewardSampleLabel: "放心打 1 小时游戏",
    rewardSampleCost: 4
  });

  /* =========================================================================
   * Pure Math & Decimal Helpers (zero floating-point drift)
   * ========================================================================= */

  function isPlainObject(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
  }

  function isSafeNonNegInt(v) {
    return typeof v === "number" && Number.isInteger(v) && Number.isSafeInteger(v) && v >= 0;
  }

  function isSafeInt(v) {
    return typeof v === "number" && Number.isInteger(v) && Number.isSafeInteger(v);
  }

  function clamp(x, lo, hi) {
    return Math.min(hi, Math.max(lo, x));
  }

  function gcdBigInt(a, b) {
    var x = a < 0n ? -a : a;
    var y = b < 0n ? -b : b;
    while (y !== 0n) {
      var t = x % y;
      x = y;
      y = t;
    }
    return x === 0n ? 1n : x;
  }

  // Exact decimal parser for finite positive JS numbers (e.g. hours like 0.01, 0.42, 1.3333, 1e-3)
  // Returns { num: BigInt, scale: number } representing num / 10^scale
  function parsePositiveDecimal(val) {
    if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) return null;
    var s = String(val).trim();
    if (!s || s === "NaN" || s === "Infinity") return null;
    var exp = 0;
    var eIdx = s.search(/[eE]/);
    if (eIdx !== -1) {
      exp = parseInt(s.slice(eIdx + 1), 10);
      s = s.slice(0, eIdx);
    }
    if (s[0] === "+") s = s.slice(1);
    if (s[0] === "-") return null;
    var dot = s.indexOf(".");
    var digits = dot === -1 ? s : (s.slice(0, dot) + s.slice(dot + 1));
    var fracLen = dot === -1 ? 0 : (s.length - dot - 1);
    if (!/^\d+$/.test(digits)) return null;
    var scale = fracLen - exp;
    var num = BigInt(digits);
    if (scale < 0) {
      num = num * (10n ** BigInt(-scale));
      scale = 0;
    }
    // Trim trailing zeros to keep canonical comparison stable (e.g. 1.50 == 1.5)
    while (scale > 0 && num % 10n === 0n) {
      num = num / 10n;
      scale--;
    }
    if (num <= 0n) return null;
    return { num: num, scale: scale };
  }

  function decimalCanonicalKey(dec) {
    if (!dec) return "";
    return dec.num.toString() + "e-" + dec.scale;
  }

  // Sum an array of { num: BigInt, scale: number } cleanly into one { num: BigInt, scale: number }
  function sumDecimals(decs) {
    if (!decs || decs.length === 0) return { num: 0n, scale: 0 };
    var maxScale = 0;
    for (var i = 0; i < decs.length; i++) {
      if (decs[i].scale > maxScale) maxScale = decs[i].scale;
    }
    var total = 0n;
    for (var j = 0; j < decs.length; j++) {
      var diff = maxScale - decs[j].scale;
      total += diff > 0 ? (decs[j].num * (10n ** BigInt(diff))) : decs[j].num;
    }
    return { num: total, scale: maxScale };
  }

  // Convert exact decimal hours to integer centi-hours (1/100 hour) ONCE with half-up rounding
  function decimalHoursToCenti(dec) {
    if (!dec || dec.num <= 0n) return 0;
    if (dec.scale <= 2) {
      return Number(dec.num * (10n ** BigInt(2 - dec.scale)));
    }
    var factor = 10n ** BigInt(dec.scale - 2);
    var half = factor / 2n;
    return Number((dec.num + half) / factor);
  }

  function isDecimalGreaterThanInt(dec, intVal) {
    if (!dec) return false;
    var rhs = BigInt(intVal) * (10n ** BigInt(dec.scale));
    return dec.num > rhs;
  }

  function dailyTimeXp(minutes) {
    if (!isSafeInt(minutes) || minutes < CONSTANTS.TIME_MIN_MINUTES) return 0;
    return Math.min(minutes, CONSTANTS.TIME_SEG1_END)
      + Math.floor(clamp(minutes - CONSTANTS.TIME_SEG1_END, 0, 50) / CONSTANTS.TIME_SEG2_DIV)
      + Math.floor(clamp(minutes - CONSTANTS.TIME_SEG2_END, 0, 75) / CONSTANTS.TIME_SEG3_DIV);
  }

  function compressXp(q, b) {
    if (!isSafeNonNegInt(q) || !isSafeNonNegInt(b)) return 0;
    return Math.min(q, b) + Math.min(b, Math.floor(Math.max(0, q - b) / CONSTANTS.COMPRESS_DIV));
  }

  function floorXpForLevel(L) {
    return 4 * (L * L - 1);
  }

  function tierTitleForLevel(L) {
    for (var i = 0; i < LEVEL_TIERS.length; i++) {
      if (L >= LEVEL_TIERS[i].min && L <= LEVEL_TIERS[i].max) return LEVEL_TIERS[i].title;
    }
    return "日新";
  }

  function levelOf(X) {
    if (typeof X !== "number" || !Number.isFinite(X) || !Number.isSafeInteger(X) || X < 0) {
      return null;
    }
    var L = Math.floor(Math.sqrt(Math.floor(X / 4) + 1));
    if (L < 1) L = 1;
    while (L > 1 && floorXpForLevel(L) > X) L--;
    while (floorXpForLevel(L + 1) <= X) L++;
    var curFloor = floorXpForLevel(L);
    var nextFloor = floorXpForLevel(L + 1);
    var into = X - curFloor;
    var span = nextFloor - curFloor;
    var left = span - into;
    var bar = Math.floor((100 * into) / span);
    return {
      level: L,
      title: tierTitleForLevel(L),
      into: into,
      span: span,
      left: left,
      bar: bar,
      currentFloor: curFloor,
      nextFloor: nextFloor
    };
  }

  function countCodePoints(str) {
    if (typeof str !== "string") return 0;
    return Array.from(str).length;
  }

  function validateRewardName(raw) {
    if (typeof raw !== "string") return { ok: false, value: "", error: "请输入奖励名称" };
    var trimmed = raw.trim();
    if (!trimmed) return { ok: false, value: "", error: "奖励名称不能为空" };
    // Reject control chars, newlines, line/para separators, and bidi control/override chars
    if (/[\u0000-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/.test(trimmed)) {
      return { ok: false, value: "", error: "奖励名称不能包含换行或不可见控制字符" };
    }
    var cp = countCodePoints(trimmed);
    if (cp < 1 || cp > CONSTANTS.REWARD_MAX_NAME_POINTS) {
      return { ok: false, value: "", error: "奖励名称长度需在 1–32 个字符之间" };
    }
    return { ok: true, value: trimmed, error: "" };
  }

  function validateRewardCost(raw) {
    var num = typeof raw === "number" ? raw : (typeof raw === "string" && /^\s*\d+\s*$/.test(raw) ? Number(raw.trim()) : NaN);
    if (!Number.isInteger(num) || !Number.isSafeInteger(num) || num < CONSTANTS.REWARD_MIN_COST || num > CONSTANTS.REWARD_MAX_COST) {
      return { ok: false, value: 0, error: "所需积分须为 1–999 的整数" };
    }
    return { ok: true, value: num, error: "" };
  }

  /* =========================================================================
   * Rest & Expected-Study-Day Indexing (O(log R) without expanding empty years)
   * ========================================================================= */

  function buildBuiltinRestIntervals(def, P) {
    var raw = [];
    (def.weeks || []).forEach(function (w) {
      if (w.isHoliday || w.isReturn) {
        var s = P.dateToOrdinal(w.startDate);
        var e = P.dateToOrdinal(w.endDate);
        if (isSafeInt(s) && isSafeInt(e) && e >= s) {
          raw.push({ startOrd: s, endOrd: e, countStudy: false });
        }
      }
    });
    if (def.meta && def.meta.w7RestDay && P.isValidIsoDate(def.meta.w7RestDay)) {
      var rOrd = P.dateToOrdinal(def.meta.w7RestDay);
      raw.push({ startOrd: rOrd, endOrd: rOrd, countStudy: true });
    }
    raw.sort(function (a, b) { return a.startOrd - b.startOrd; });
    // Merge overlapping intervals for rest-day counting
    var merged = [];
    for (var i = 0; i < raw.length; i++) {
      var cur = raw[i];
      if (merged.length > 0 && cur.startOrd <= merged[merged.length - 1].endOrd + 1) {
        if (cur.endOrd > merged[merged.length - 1].endOrd) {
          merged[merged.length - 1].endOrd = cur.endOrd;
        }
      } else {
        merged.push({ startOrd: cur.startOrd, endOrd: cur.endOrd });
      }
    }
    return {
      isRestOrd: function (ord) {
        var lo = 0, hi = merged.length - 1;
        while (lo <= hi) {
          var mid = (lo + hi) >> 1;
          var iv = merged[mid];
          if (ord < iv.startOrd) hi = mid - 1;
          else if (ord > iv.endOrd) lo = mid + 1;
          else return true;
        }
        return false;
      },
      countRestDays: function (a, b) {
        if (a > b || merged.length === 0) return 0;
        var sum = 0;
        for (var k = 0; k < merged.length; k++) {
          var iv = merged[k];
          if (iv.endOrd < a) continue;
          if (iv.startOrd > b) break;
          var s = Math.max(a, iv.startOrd);
          var e = Math.min(b, iv.endOrd);
          if (e >= s) sum += (e - s + 1);
        }
        return sum;
      }
    };
  }

  function makeUnavailableFacts(asOf, code, message) {
    return {
      ruleVersion: RULE_VERSION,
      quality: "unavailable",
      reasonCodes: [code],
      unavailableMessage: message || COPY.unsupportedTemplate,
      asOf: typeof asOf === "string" ? asOf : ""
    };
  }

  function pushUnique(arr, val) {
    if (arr.indexOf(val) === -1) arr.push(val);
  }

  /* =========================================================================
   * 1. project(c, savedState, asOf, S, P) -> Facts | unavailable
   * ========================================================================= */

  function project(c, savedState, asOf, S, P) {
    if (!c || !savedState || !isPlainObject(savedState) || !S || !P) {
      return makeUnavailableFacts(asOf, "MISSING_CONTEXT", COPY.unsupportedTemplate);
    }
    if (typeof asOf !== "string" || !P.isValidIsoDate(asOf)) {
      return makeUnavailableFacts(asOf, "INVALID_AS_OF", "当前日期无效，暂无法计算进阶");
    }
    if (c.originUnsupported || (c.mode !== "generic" && c.mode !== "builtin")) {
      return makeUnavailableFacts(asOf, "UNSUPPORTED_TEMPLATE", COPY.unsupportedTemplate);
    }
    if (!P.isValidIsoDate(c.start) || !P.isValidIsoDate(c.end)) {
      return makeUnavailableFacts(asOf, "INVALID_PLAN_RANGE", COPY.unsupportedTemplate);
    }

    var startOrd = isSafeInt(c.startOrd) ? c.startOrd : P.dateToOrdinal(c.start);
    var endOrd = isSafeInt(c.endOrd) ? c.endOrd : P.dateToOrdinal(c.end);
    var asOfOrd = P.dateToOrdinal(asOf);
    if (!isSafeInt(startOrd) || !isSafeInt(endOrd) || endOrd < startOrd) {
      return makeUnavailableFacts(asOf, "INVALID_PLAN_RANGE", COPY.unsupportedTemplate);
    }

    var isBuiltin = c.mode === "builtin";
    if (isBuiltin) {
      if (savedState.schemaVersion !== 2) {
        return makeUnavailableFacts(asOf, "UNSUPPORTED_VERSION", "不支持的存档版本，暂无法显示进阶");
      }
      if (!c.definition || c.templateId !== ROUTE_B_TEMPLATE_ID || c.revision !== ROUTE_B_REVISION) {
        return makeUnavailableFacts(asOf, "UNSUPPORTED_TEMPLATE", COPY.unsupportedTemplate);
      }
      // Verify all 6 pairing IDs exist in definition; never guess pairings or double-count
      for (var pg = 0; pg < ROUTE_B_PAIR_GROUPS.length; pg++) {
        var grp = ROUTE_B_PAIR_GROUPS[pg];
        if (!c.tasksById || !c.tasksById[grp.taskId]) {
          return makeUnavailableFacts(asOf, "MISSING_PAIR_ID", COPY.unsupportedTemplate);
        }
        for (var eg = 0; eg < grp.examIds.length; eg++) {
          if (!c.examsById || !c.examsById[grp.examIds[eg]]) {
            return makeUnavailableFacts(asOf, "MISSING_PAIR_ID", COPY.unsupportedTemplate);
          }
        }
      }
    } else {
      if (savedState.progressVersion !== 1) {
        return makeUnavailableFacts(asOf, "UNSUPPORTED_VERSION", "不支持的存档版本，暂无法显示进阶");
      }
    }

    var reasonCodes = [];
    var preview = asOfOrd < startOrd;

    return isBuiltin
      ? projectBuiltin(c, savedState, asOf, asOfOrd, startOrd, endOrd, preview, reasonCodes, S, P)
      : projectGeneric(c, savedState, asOf, asOfOrd, startOrd, endOrd, preview, reasonCodes, S, P);
  }

  /* ---------- Generic PlanV1 Adapter ---------- */

  function projectGeneric(c, s, asOf, asOfOrd, startOrd, endOrd, preview, reasonCodes, S, P) {
    var tracks = (c.tracks || []).map(function (t, idx) {
      return {
        id: t.id,
        name: t.name,
        color: t.color || "",
        targetMinutes: isSafeInt(t.targetMinutes) && t.targetMinutes > 0 ? t.targetMinutes : null,
        order: isSafeInt(t.order) ? t.order : idx
      };
    });
    var tracksById = Object.create(null);
    tracks.forEach(function (t) { tracksById[t.id] = t; });

    // 1. TimeLogs deduplication, structural checks & daily aggregation
    var rawLogs = Array.isArray(s.timeLogs) ? s.timeLogs : [];
    if (!Array.isArray(s.timeLogs) && s.timeLogs !== undefined) {
      pushUnique(reasonCodes, "INVALID_TIMELOGS");
    }

    var logGroups = new Map();
    for (var i = 0; i < rawLogs.length; i++) {
      var l = rawLogs[i];
      if (!isPlainObject(l)) {
        pushUnique(reasonCodes, "INVALID_LOG_ENTRY");
        continue;
      }
      var id = typeof l.id === "string" ? l.id.trim() : "";
      if (!id) {
        pushUnique(reasonCodes, "MISSING_LOG_ID");
        continue;
      }
      var entryList = logGroups.get(id);
      if (!entryList) {
        entryList = [];
        logGroups.set(id, entryList);
      }
      entryList.push(l);
    }

    var validInPlanLogs = [];
    logGroups.forEach(function (entries, id) {
      var firstKey = null;
      var firstLog = null;
      var groupInvalid = false;
      for (var k = 0; k < entries.length; k++) {
        var log = entries[k];
        var date = typeof log.date === "string" ? log.date.trim() : "";
        var kind = log.kind;
        var mins = log.minutes;
        var trackId = (typeof log.trackId === "string" && log.trackId) ? log.trackId : null;
        var taskId = (typeof log.taskId === "string" && log.taskId) ? log.taskId : null;

        if (!P.isValidIsoDate(date)) {
          pushUnique(reasonCodes, "INVALID_LOG_DATE");
          groupInvalid = true;
          break;
        }
        if (kind !== "study" && kind !== "buffer") {
          pushUnique(reasonCodes, "INVALID_LOG_KIND");
          groupInvalid = true;
          break;
        }
        if (!isSafeInt(mins) || mins < 1 || mins > CONSTANTS.DAY_PHYSICAL_LIMIT_MINUTES) {
          pushUnique(reasonCodes, "INVALID_LOG_MINUTES");
          groupInvalid = true;
          break;
        }
        if (kind === "study") {
          if (!trackId || !tracksById[trackId]) {
            pushUnique(reasonCodes, "ORPHAN_LOG_TRACK");
            groupInvalid = true;
            break;
          }
          if (taskId) {
            var taskDef = c.tasksById && c.tasksById[taskId];
            if (!taskDef || taskDef.trackId !== trackId) {
              pushUnique(reasonCodes, "ORPHAN_LOG_TASK");
              groupInvalid = true;
              break;
            }
          }
        } else {
          // kind === "buffer"
          if (trackId !== null || taskId !== null) {
            pushUnique(reasonCodes, "INVALID_BUFFER_LOG");
            groupInvalid = true;
            break;
          }
          if (!c.bufferMinutes || c.bufferMinutes <= 0) {
            pushUnique(reasonCodes, "BUFFER_DISABLED_LOG");
            groupInvalid = true;
            break;
          }
        }

        var factKey = date + "|" + kind + "|" + (trackId || "") + "|" + (taskId || "") + "|" + mins;
        if (firstKey === null) {
          firstKey = factKey;
          firstLog = {
            id: id,
            date: date,
            ord: P.dateToOrdinal(date),
            kind: kind,
            trackId: trackId,
            taskId: taskId,
            minutes: mins
          };
        } else if (factKey !== firstKey) {
          pushUnique(reasonCodes, "DUPLICATE_LOG_CONFLICT");
          groupInvalid = true;
          break;
        }
      }
      if (groupInvalid || !firstLog) return;

      // Normal exclusions (NOT structural review!)
      if (firstLog.ord < startOrd || firstLog.ord > endOrd) return;
      if (firstLog.ord > asOfOrd) return;

      var cls = S.classifyGenericLog(firstLog, c);
      if (!cls || cls.category === "review") {
        pushUnique(reasonCodes, "LOG_REVIEW");
        return;
      }
      firstLog.category = cls.category;
      firstLog.periodId = cls.periodId;
      validInPlanLogs.push(firstLog);
    });

    // Aggregate per date & enforce 1440-minute physical cap across study + voluntary + buffer
    var dayPhysicalTotals = new Map();
    for (var vi = 0; vi < validInPlanLogs.length; vi++) {
      var vl = validInPlanLogs[vi];
      dayPhysicalTotals.set(vl.date, (dayPhysicalTotals.get(vl.date) || 0) + vl.minutes);
    }

    var overLimitDays = new Set();
    dayPhysicalTotals.forEach(function (tot, dateStr) {
      if (tot > CONSTANTS.DAY_PHYSICAL_LIMIT_MINUTES) {
        overLimitDays.add(dateStr);
        pushUnique(reasonCodes, "DAY_OVER_LIMIT");
      }
    });

    var dayMap = new Map();
    for (var vj = 0; vj < validInPlanLogs.length; vj++) {
      var lg = validInPlanLogs[vj];
      if (overLimitDays.has(lg.date)) continue;
      if (lg.category !== "study") continue;
      var bucket = dayMap.get(lg.date);
      if (!bucket) {
        bucket = {
          date: lg.date,
          ord: lg.ord,
          periodId: lg.periodId,
          minutes: 0,
          byTrack: Object.create(null)
        };
        dayMap.set(lg.date, bucket);
      }
      bucket.minutes += lg.minutes;
      bucket.byTrack[lg.trackId] = (bucket.byTrack[lg.trackId] || 0) + lg.minutes;
    }

    var days = [];
    dayMap.forEach(function (b) { days.push(b); });
    days.sort(function (a, b) { return a.ord - b.ord; });

    // 2. Tasks
    var rawTasks = isPlainObject(s.tasks) ? s.tasks : {};
    if (!isPlainObject(s.tasks) && s.tasks !== undefined) {
      pushUnique(reasonCodes, "INVALID_TASKS_MAP");
    }
    Object.keys(rawTasks).forEach(function (tid) {
      if (!c.tasksById || !c.tasksById[tid]) {
        pushUnique(reasonCodes, "ORPHAN_TASK");
      }
    });

    var taskFacts = (c.tasks || []).map(function (t, idx) {
      var rec = rawTasks[t.id];
      var status = "todo";
      if (rec !== undefined) {
        if (!isPlainObject(rec)) {
          pushUnique(reasonCodes, "INVALID_TASK_STATE");
        } else if (rec.status === "done" || rec.status === "todo") {
          status = rec.status;
        } else if (rec.status !== undefined && rec.status !== null) {
          pushUnique(reasonCodes, "INVALID_TASK_STATE");
        }
      }
      var done = status === "done";
      return {
        id: t.id,
        trackId: t.trackId,
        periodId: t.effectivePeriodId || null,
        dueOrd: isSafeInt(t.dueOrd) ? t.dueOrd : null,
        order: isSafeInt(t.order) ? t.order : idx,
        required: !!t.required,
        status: status,
        Q: done ? CONSTANTS.TASK_GENERIC_DONE : 0,
        qualified: done,
        prompted: false,
        toolOnly: false,
        needsIronLawConfirm: false,
        excluded: false,
        fusePending: false
      };
    });

    // 3. Events (Exams & Milestones)
    var rawEvents = isPlainObject(s.events) ? s.events : {};
    if (!isPlainObject(s.events) && s.events !== undefined) {
      pushUnique(reasonCodes, "INVALID_EVENTS_MAP");
    }
    Object.keys(rawEvents).forEach(function (eid) {
      if (!c.eventsById || !c.eventsById[eid]) {
        pushUnique(reasonCodes, "ORPHAN_EVENT");
      }
    });

    var eventFacts = (c.events || []).map(function (ev, idx) {
      var rec = rawEvents[ev.id];
      var pObj = c.periodAt(ev.date);
      var periodId = pObj ? pObj.id : null;
      var completed = !!(isPlainObject(rec) && rec.completed === true);
      var dateEligible = true;
      var actualDate = isPlainObject(rec) ? rec.actualDate : null;
      if (completed && actualDate !== null && actualDate !== undefined && actualDate !== "") {
        if (typeof actualDate !== "string" || !P.isValidIsoDate(actualDate)) {
          pushUnique(reasonCodes, "INVALID_EVENT_DATE");
          dateEligible = false;
        } else if (P.dateToOrdinal(actualDate) > asOfOrd) {
          dateEligible = false;
        }
      }

      var E = 0;
      var recorded = false;
      if (completed && dateEligible) {
        if (ev.type === "milestone") {
          E = CONSTANTS.EVENT_GENERIC_MILESTONE;
          recorded = true;
        } else {
          var hasValidScore = typeof rec.score === "number" && Number.isFinite(rec.score) && rec.score >= 0
            && (ev.maxScore === null || ev.maxScore === undefined || rec.score <= ev.maxScore);
          var hasValidElapsed = isSafeInt(rec.elapsedMinutes) && rec.elapsedMinutes >= 1 && rec.elapsedMinutes <= CONSTANTS.DAY_PHYSICAL_LIMIT_MINUTES;
          recorded = hasValidScore || hasValidElapsed;
          E = CONSTANTS.EVENT_GENERIC_EXAM_BASE + (recorded ? CONSTANTS.EVENT_GENERIC_EXAM_RECORDED_BONUS : 0);
        }
      }

      return {
        id: ev.id,
        type: ev.type,
        trackId: ev.trackId || null,
        periodId: periodId,
        dateOrd: isSafeInt(ev.dateOrd) ? ev.dateOrd : P.dateToOrdinal(ev.date),
        order: isSafeInt(ev.order) ? ev.order : idx,
        completed: completed && dateEligible,
        E: E,
        recorded: recorded,
        checked: ev.type === "exam" ? recorded : false,
        reviewed: false,
        hasUnreviewedHardError: false
      };
    });

    // 4. Mistakes
    var notebookEnabled = !!(c.notebook && c.notebook.enabled);
    var topicOrderMap = Object.create(null);
    if (c.notebook && Array.isArray(c.notebook.topics)) {
      c.notebook.topics.forEach(function (tp, idx) { topicOrderMap[tp.id] = idx; });
    }
    var mistakeFacts = [];
    if (notebookEnabled) {
      var rawMistakes = Array.isArray(s.mistakes) ? s.mistakes : [];
      if (!Array.isArray(s.mistakes) && s.mistakes !== undefined) {
        pushUnique(reasonCodes, "INVALID_MISTAKES");
      }
      var mkGroups = new Map();
      for (var mi = 0; mi < rawMistakes.length; mi++) {
        var mk = rawMistakes[mi];
        if (!isPlainObject(mk)) {
          pushUnique(reasonCodes, "INVALID_MISTAKE_ENTRY");
          continue;
        }
        var mid = typeof mk.id === "string" ? mk.id.trim() : "";
        if (!mid) {
          pushUnique(reasonCodes, "MISSING_MISTAKE_ID");
          continue;
        }
        var list = mkGroups.get(mid);
        if (!list) { list = []; mkGroups.set(mid, list); }
        list.push(mk);
      }
      mkGroups.forEach(function (entries, mid) {
        var firstKey = null;
        var firstFact = null;
        var groupInvalid = false;
        for (var k = 0; k < entries.length; k++) {
          var m = entries[k];
          var topicId = (typeof m.topicId === "string" && m.topicId) ? m.topicId : null;
          var eventId = (typeof m.eventId === "string" && m.eventId) ? m.eventId : null;
          var hasTitle = typeof m.title === "string" && m.title.trim().length > 0;
          var mastered = m.mastered === true;

          if (topicId && (!c.notebook.topicsById || !c.notebook.topicsById[topicId])) {
            pushUnique(reasonCodes, "ORPHAN_MISTAKE_TOPIC");
            groupInvalid = true;
            break;
          }
          if (eventId && (!c.eventsById || !c.eventsById[eventId] || c.eventsById[eventId].type !== "exam")) {
            pushUnique(reasonCodes, "ORPHAN_MISTAKE_EVENT");
            groupInvalid = true;
            break;
          }
          var fKey = (topicId || "") + "|" + (eventId || "") + "|" + (hasTitle ? "1" : "0") + "|" + (mastered ? "1" : "0");
          if (firstKey === null) {
            firstKey = fKey;
            var evRef = eventId ? c.eventsById[eventId] : null;
            firstFact = {
              id: mid,
              topicId: topicId,
              topicOrder: topicId && (topicId in topicOrderMap) ? topicOrderMap[topicId] : 999999,
              eventId: eventId,
              trackId: (evRef && evRef.trackId) ? evRef.trackId : null,
              hasTitle: hasTitle,
              mastered: mastered
            };
          } else if (fKey !== firstKey) {
            pushUnique(reasonCodes, "DUPLICATE_MISTAKE_CONFLICT");
            groupInvalid = true;
            break;
          }
        }
        if (groupInvalid || !firstFact || !firstFact.hasTitle) return;
        mistakeFacts.push(firstFact);
      });
    }

    // Check if any custom period defines an explicit positive targetMinutes
    var anyPeriodHasTarget = !c.isAutoPeriods && (c.periods || []).some(function (p) {
      return isSafeInt(p.targetMinutes) && p.targetMinutes > 0;
    });

    // Helper for generic period lookup & target proration
    var planTotalCountableDays = (endOrd - startOrd + 1) - c.restIndex.countNonCountableDays(startOrd, endOrd);

    function getProratedTargetMinutes(p) {
      if (isSafeInt(p.targetMinutes) && p.targetMinutes > 0) {
        return { minutes: p.targetMinutes, prorated: false };
      }
      if (!anyPeriodHasTarget && isSafeInt(c.effectiveTargetMinutes) && c.effectiveTargetMinutes > 0 && planTotalCountableDays > 0) {
        var fEnd = (p.endOrd - startOrd + 1) - c.restIndex.countNonCountableDays(startOrd, p.endOrd);
        var fPrev = p.startOrd <= startOrd ? 0 : ((p.startOrd - startOrd) - c.restIndex.countNonCountableDays(startOrd, p.startOrd - 1));
        var G = BigInt(c.effectiveTargetMinutes);
        var denom = BigInt(planTotalCountableDays);
        var val = Number((G * BigInt(fEnd)) / denom - (G * BigInt(fPrev)) / denom);
        return val > 0 ? { minutes: val, prorated: true } : { minutes: null, prorated: false };
      }
      return { minutes: null, prorated: false };
    }

    var restHelper = {
      isRestOrd: function (ord) { return !!c.restIndex.findAtOrd(ord); },
      countRestDays: function (a, b) { return c.restIndex.countRestDays(a, b); }
    };

    var curPeriod = preview ? null : (asOfOrd <= endOrd ? c.periodAt(asOf) : c.getPeriodByIndex(c.periodCount));

    return {
      ruleVersion: RULE_VERSION,
      mode: "generic",
      quality: reasonCodes.length > 0 ? "review" : "ok",
      reasonCodes: reasonCodes,
      preview: preview,
      asOf: asOf,
      asOfOrd: asOfOrd,
      start: c.start,
      end: c.end,
      startOrd: startOrd,
      endOrd: endOrd,
      isAutoPeriods: !!c.isAutoPeriods,
      periodCount: c.periodCount,
      tracks: tracks,
      tracksById: tracksById,
      days: days,
      taskFacts: taskFacts,
      eventFacts: eventFacts,
      mistakeFacts: mistakeFacts,
      pairGroups: [],
      notebookEnabled: notebookEnabled,
      hasExamsModule: (c.exams && c.exams.length > 0),
      fuse: null,
      restHelper: restHelper,
      currentPeriodId: curPeriod ? curPeriod.id : null,
      getPeriodMeta: function (pid) {
        var p = c.getPeriodById(pid);
        if (!p) return null;
        var tgt = getProratedTargetMinutes(p);
        var allRest = c.restIndex.countRestDays(p.startOrd, p.endOrd) === (p.endOrd - p.startOrd + 1);
        return {
          id: p.id,
          index: p.index,
          name: p.name,
          start: p.start,
          end: p.end,
          startOrd: p.startOrd,
          endOrd: p.endOrd,
          isRestPeriod: allRest,
          targetMinutes: tgt.minutes,
          targetCentiHours: null,
          isTargetProrated: tgt.prorated,
          kindLabel: c.isAutoPeriods ? "本周试炼" : "阶段试炼"
        };
      },
      getPeriodIdByIndex: function (oneBasedIdx) {
        var p = c.getPeriodByIndex(oneBasedIdx);
        return p ? p.id : null;
      },
      compiled: c
    };
  }

  /* ---------- Built-in Route B Adapter ---------- */

  function projectBuiltin(c, s, asOf, asOfOrd, startOrd, endOrd, preview, reasonCodes, S, P) {
    var def = c.definition;
    var fuse = S.evaluateMock1Fuse(s);
    var restHelper = buildBuiltinRestIntervals(def, P);

    // Track definitions (exclude buffer for track progress rows; keep index order)
    var trackOrderMap = Object.create(null);
    var allTracksById = Object.create(null);
    var tracks = [];
    (def.tracks || []).forEach(function (tr, idx) {
      allTracksById[tr.id] = tr;
      trackOrderMap[tr.id] = idx;
      if (!tr.isBuffer) {
        tracks.push({
          id: tr.id,
          name: tr.name,
          color: tr.color || "",
          order: idx,
          isV2: tr.id === "v2"
        });
      }
    });

    // 1. TimeLogs dedup & structural validation
    var rawLogs = Array.isArray(s.timeLogs) ? s.timeLogs : [];
    if (!Array.isArray(s.timeLogs) && s.timeLogs !== undefined) {
      pushUnique(reasonCodes, "INVALID_TIMELOGS");
    }

    var logGroups = new Map();
    for (var i = 0; i < rawLogs.length; i++) {
      var l = rawLogs[i];
      if (!isPlainObject(l)) {
        pushUnique(reasonCodes, "INVALID_LOG_ENTRY");
        continue;
      }
      var id = typeof l.id === "string" ? l.id.trim() : "";
      if (!id) {
        pushUnique(reasonCodes, "MISSING_LOG_ID");
        continue;
      }
      var list = logGroups.get(id);
      if (!list) { list = []; logGroups.set(id, list); }
      list.push(l);
    }

    var survivingLogs = [];
    logGroups.forEach(function (entries, id) {
      var firstKey = null;
      var firstObj = null;
      var groupInvalid = false;
      for (var k = 0; k < entries.length; k++) {
        var log = entries[k];
        var date = typeof log.date === "string" ? log.date.trim() : "";
        var track = typeof log.track === "string" ? log.track.trim() : "";
        var dec = (typeof log.hours === "number" && Number.isFinite(log.hours)) ? parsePositiveDecimal(log.hours) : null;

        if (!P.isValidIsoDate(date)) {
          pushUnique(reasonCodes, "INVALID_LOG_DATE");
          groupInvalid = true;
          break;
        }
        if (!track || !allTracksById[track]) {
          pushUnique(reasonCodes, "ORPHAN_LOG_TRACK");
          groupInvalid = true;
          break;
        }
        if (!dec || isDecimalGreaterThanInt(dec, CONSTANTS.DAY_PHYSICAL_LIMIT_HOURS)) {
          pushUnique(reasonCodes, "INVALID_LOG_HOURS");
          groupInvalid = true;
          break;
        }
        var fKey = date + "|" + track + "|" + decimalCanonicalKey(dec);
        if (firstKey === null) {
          firstKey = fKey;
          firstObj = {
            id: id,
            date: date,
            ord: P.dateToOrdinal(date),
            track: track,
            hours: Number(log.hours),
            dec: dec,
            trackOrder: trackOrderMap[track]
          };
        } else if (fKey !== firstKey) {
          pushUnique(reasonCodes, "DUPLICATE_LOG_CONFLICT");
          groupInvalid = true;
          break;
        }
      }
      if (groupInvalid || !firstObj) return;
      if (firstObj.ord < startOrd || firstObj.ord > endOrd) return;
      if (firstObj.ord > asOfOrd) return;
      survivingLogs.push(firstObj);
    });

    // Check daily 24h physical limit across ALL in-plan non-review logs
    var dayDecMap = new Map();
    var classifiedSurviving = [];
    for (var si = 0; si < survivingLogs.length; si++) {
      var sl = survivingLogs[si];
      var cls = S.classifyTimeLog(sl, fuse, def);
      if (!cls || cls.kind === "review") {
        pushUnique(reasonCodes, "LOG_REVIEW");
        continue;
      }
      sl.cls = cls;
      classifiedSurviving.push(sl);
      var arr = dayDecMap.get(sl.date);
      if (!arr) { arr = []; dayDecMap.set(sl.date, arr); }
      arr.push(sl.dec);
    }

    var overLimitDays = new Set();
    dayDecMap.forEach(function (decs, dateStr) {
      var sum = sumDecimals(decs);
      if (isDecimalGreaterThanInt(sum, CONSTANTS.DAY_PHYSICAL_LIMIT_HOURS)) {
        overLimitDays.add(dateStr);
        pushUnique(reasonCodes, "DAY_OVER_LIMIT");
      }
    });

    // Filter out over-limit days, then stably sort before calling host S.computeMetrics (§2.3 #4)
    var validLogs = classifiedSurviving.filter(function (sl) { return !overLimitDays.has(sl.date); });
    validLogs.sort(function (a, b) {
      if (a.ord !== b.ord) return a.ord - b.ord;
      if (a.trackOrder !== b.trackOrder) return a.trackOrder - b.trackOrder;
      return a.hours - b.hours;
    });

    var metricsView = S.computeMetrics(
      Object.assign({}, s, {
        timeLogs: validLogs.map(function (vl) {
          return { id: vl.id, date: vl.date, track: vl.track, hours: vl.hours };
        }),
        selectedDate: asOf
      }),
      def
    );

    // Group committed logs by (date, track) and v2_w6_eligible logs by date
    var committedDecByDateTrack = new Map(); // date -> Map(track -> dec[])
    var v2W6DecByDate = new Map(); // date -> dec[]
    var dateToWeekId = Object.create(null);

    for (var vi = 0; vi < validLogs.length; vi++) {
      var lg = validLogs[vi];
      dateToWeekId[lg.date] = lg.cls.weekId;
      if (lg.cls.kind === "committed") {
        var tMap = committedDecByDateTrack.get(lg.date);
        if (!tMap) { tMap = new Map(); committedDecByDateTrack.set(lg.date, tMap); }
        var dArr = tMap.get(lg.track);
        if (!dArr) { dArr = []; tMap.set(lg.track, dArr); }
        dArr.push(lg.dec);
      } else if (lg.cls.kind === "v2_w6_eligible") {
        var vArr = v2W6DecByDate.get(lg.date);
        if (!vArr) { vArr = []; v2W6DecByDate.set(lg.date, vArr); }
        vArr.push(lg.dec);
      }
    }

    // Allocate v2CountableLogged chronologically across W6 eligible dates (§2.3 #4)
    var v2CapCenti = Math.max(0, Math.round((Number(metricsView.v2CountableLogged) || 0) * 100));
    var v2DatesSorted = Array.from(v2W6DecByDate.keys()).sort();
    var allocatedV2CentiByDate = new Map();
    var remainingV2 = v2CapCenti;
    for (var vdi = 0; vdi < v2DatesSorted.length; vdi++) {
      if (remainingV2 <= 0) break;
      var vDate = v2DatesSorted[vdi];
      var dayRawCenti = decimalHoursToCenti(sumDecimals(v2W6DecByDate.get(vDate)));
      var alloc = Math.min(dayRawCenti, remainingV2);
      if (alloc > 0) {
        allocatedV2CentiByDate.set(vDate, alloc);
        remainingV2 -= alloc;
      }
    }

    // Collect all dates that have any countable hours
    var activeDateSet = new Set();
    committedDecByDateTrack.forEach(function (_, d) { activeDateSet.add(d); });
    allocatedV2CentiByDate.forEach(function (_, d) { activeDateSet.add(d); });

    var days = [];
    Array.from(activeDateSet).sort().forEach(function (dateStr) {
      var centiByTrack = Object.create(null);
      var tMap = committedDecByDateTrack.get(dateStr);
      if (tMap) {
        tMap.forEach(function (decs, tid) {
          var cVal = decimalHoursToCenti(sumDecimals(decs));
          if (cVal > 0) centiByTrack[tid] = (centiByTrack[tid] || 0) + cVal;
        });
      }
      var v2Alloc = allocatedV2CentiByDate.get(dateStr) || 0;
      if (v2Alloc > 0) {
        centiByTrack.v2 = (centiByTrack.v2 || 0) + v2Alloc;
      }

      var trackIds = Object.keys(centiByTrack);
      var totalCenti = 0;
      for (var ti = 0; ti < trackIds.length; ti++) totalCenti += centiByTrack[trackIds[ti]];
      if (totalCenti <= 0) return;

      // Exact daily minutes rounding + remainder distribution (§2.3 #5)
      var dayMinutes = Math.floor((3 * totalCenti + 2) / 5);
      var byTrackMin = Object.create(null);
      var baseSum = 0;
      var remEntries = [];
      for (var tj = 0; tj < trackIds.length; tj++) {
        var tid = trackIds[tj];
        var cv = centiByTrack[tid];
        var base = Math.floor((3 * cv) / 5);
        byTrackMin[tid] = base;
        baseSum += base;
        remEntries.push({ tid: tid, rem: (3 * cv) % 5, order: trackOrderMap[tid] });
      }
      var extra = dayMinutes - baseSum;
      if (extra > 0) {
        remEntries.sort(function (a, b) {
          if (b.rem !== a.rem) return b.rem - a.rem;
          return a.order - b.order;
        });
        for (var ei = 0; ei < extra && ei < remEntries.length; ei++) {
          byTrackMin[remEntries[ei].tid] += 1;
        }
      }

      days.push({
        date: dateStr,
        ord: P.dateToOrdinal(dateStr),
        periodId: dateToWeekId[dateStr] || null,
        minutes: dayMinutes,
        centiHours: totalCenti,
        byTrack: byTrackMin,
        byTrackCenti: centiByTrack
      });
    });

    // Attach targetHours from host computeMetrics to tracks
    var tracksById = Object.create(null);
    tracks.forEach(function (t) {
      var th = Number(metricsView.targetByTrack[t.id]) || 0;
      t.targetHours = th;
      t.targetCentiHours = Math.round(th * 100);
      t.targetMinutes = Math.round(th * 60);
      if (t.isV2) {
        t.fuseStatus = fuse.status;
      }
      tracksById[t.id] = t;
    });

    // 2. Tasks
    var rawTasks = isPlainObject(s.tasks) ? s.tasks : {};
    if (!isPlainObject(s.tasks) && s.tasks !== undefined) {
      pushUnique(reasonCodes, "INVALID_TASKS_MAP");
    }
    Object.keys(rawTasks).forEach(function (tid) {
      if (!c.tasksById || !c.tasksById[tid]) {
        pushUnique(reasonCodes, "ORPHAN_TASK");
      }
    });

    var VALID_B_STATES = { todo: true, tool_only: true, prompted: true, independent: true };
    var taskFacts = (c.tasks || []).map(function (t, idx) {
      var w = c.weeksById[t.weekId];
      var isHolidayOrReturn = !!(t.isHolidayTask || t.isReturnTask || (w && (w.isHoliday || w.isReturn)) || t.track === "buffer");
      var fuseCancelled = !!(t.fuseControlled && fuse.v2Cancelled);
      var fusePending = !!(t.fuseControlled && !fuse.v2Unlocked && !fuse.v2Cancelled);
      var excluded = isHolidayOrReturn || fuseCancelled;

      var rec = rawTasks[t.id];
      var status = "todo";
      if (rec !== undefined) {
        if (!isPlainObject(rec)) {
          pushUnique(reasonCodes, "INVALID_TASK_STATE");
        } else if (VALID_B_STATES[rec.status]) {
          status = rec.status;
        } else if (rec.status !== undefined && rec.status !== null) {
          pushUnique(reasonCodes, "INVALID_TASK_STATE");
        }
      }

      var Q = 0;
      var qualified = false;
      var prompted = false;
      var toolOnly = false;
      var needsIronLawConfirm = false;

      if (!excluded && !fusePending) {
        if (status === "prompted") {
          Q = CONSTANTS.TASK_BUILTIN_PROMPTED;
          prompted = true;
        } else if (status === "tool_only") {
          Q = CONSTANTS.TASK_BUILTIN_TOOL_ONLY;
          toolOnly = true;
        } else if (status === "independent") {
          if (t.requiresIronLaw && !(rec && rec.ironLawChecked === true)) {
            Q = 0;
            needsIronLawConfirm = true;
          } else {
            Q = CONSTANTS.TASK_BUILTIN_INDEPENDENT;
            qualified = true;
          }
        }
      }

      return {
        id: t.id,
        trackId: t.track,
        periodId: t.weekId,
        dueOrd: null,
        order: idx,
        required: !!t.isGate,
        status: status,
        Q: Q,
        qualified: qualified,
        prompted: prompted,
        toolOnly: toolOnly,
        needsIronLawConfirm: needsIronLawConfirm,
        excluded: excluded,
        fusePending: fusePending,
        fuseControlled: !!t.fuseControlled
      };
    });

    // 3. Exams
    var rawExams = isPlainObject(s.exams) ? s.exams : {};
    if (!isPlainObject(s.exams) && s.exams !== undefined) {
      pushUnique(reasonCodes, "INVALID_EXAMS_MAP");
    }
    Object.keys(rawExams).forEach(function (eid) {
      if (!c.examsById || !c.examsById[eid]) {
        pushUnique(reasonCodes, "ORPHAN_EXAM");
      }
    });

    var eventFacts = (def.exams || []).map(function (ex, idx) {
      var rec = rawExams[ex.id];
      var wObj = S.getAccountingWeekForDate(ex.targetDate, def);
      var periodId = wObj ? wObj.id : null;
      var completed = !!(isPlainObject(rec) && rec.completed === true);
      var dateEligible = true;
      var actualDate = isPlainObject(rec) ? rec.date : "";
      if (completed && actualDate !== null && actualDate !== undefined && actualDate !== "") {
        if (typeof actualDate !== "string" || !P.isValidIsoDate(actualDate)) {
          pushUnique(reasonCodes, "INVALID_EVENT_DATE");
          dateEligible = false;
        } else if (P.dateToOrdinal(actualDate) > asOfOrd) {
          dateEligible = false;
        }
      }

      var E = 0;
      var timed = false;
      var checked = false;
      var reviewed = false;
      var hasHardError = false;
      if (completed && dateEligible) {
        var bMin = (rec.bodyMinutes === null || rec.bodyMinutes === "" || rec.bodyMinutes === undefined) ? null : Number(rec.bodyMinutes);
        var cMin = (rec.checkMinutes === null || rec.checkMinutes === "" || rec.checkMinutes === undefined) ? null : Number(rec.checkMinutes);
        timed = bMin !== null && Number.isFinite(bMin) && bMin > 0
          && cMin !== null && Number.isFinite(cMin) && cMin > 0
          && (bMin + cMin) <= CONSTANTS.DAY_PHYSICAL_LIMIT_MINUTES;
        var sg = isPlainObject(rec.submitChecklist) ? rec.submitChecklist : {};
        var sgAll6 = CANONICAL_SG_KEYS.every(function (k) { return sg[k] === true; });
        hasHardError = !!(rec.hasSubmitFailure || rec.hasMajorRuleError || rec.hasMajorFootprintError);
        if (ex.id === "ex_m1") {
          checked = timed && fuse.status === "passed";
        } else {
          checked = timed && sgAll6 && !hasHardError && ((bMin + cMin) <= ex.timeLimitMin);
        }
        reviewed = timed && rec.nextDayFixed === true;
        E = CONSTANTS.EVENT_BUILTIN_BASE
          + (timed ? CONSTANTS.EVENT_BUILTIN_TIMED_BONUS : 0)
          + (checked ? CONSTANTS.EVENT_BUILTIN_CHECKED_BONUS : 0)
          + (reviewed ? CONSTANTS.EVENT_BUILTIN_REVIEWED_BONUS : 0);
      }

      return {
        id: ex.id,
        type: "exam",
        trackId: ex.type,
        periodId: periodId,
        dateOrd: P.isValidIsoDate(ex.targetDate) ? P.dateToOrdinal(ex.targetDate) : null,
        order: idx,
        completed: completed && dateEligible,
        timed: timed,
        checked: checked,
        recorded: checked,
        reviewed: reviewed,
        E: E,
        hasUnreviewedHardError: completed && dateEligible && hasHardError && !(isPlainObject(rec) && rec.nextDayFixed === true)
      };
    });

    // 4. Mistakes (builtin rubricTopics + "unknown"; trackId always null -> "未分方向")
    var rubricOrderMap = Object.create(null);
    (def.rubricTopics || []).forEach(function (r, idx) { rubricOrderMap[r.id] = idx; });
    var rawMistakes = Array.isArray(s.mistakes) ? s.mistakes : [];
    if (!Array.isArray(s.mistakes) && s.mistakes !== undefined) {
      pushUnique(reasonCodes, "INVALID_MISTAKES");
    }
    var mkGroups = new Map();
    for (var mi = 0; mi < rawMistakes.length; mi++) {
      var mk = rawMistakes[mi];
      if (!isPlainObject(mk)) {
        pushUnique(reasonCodes, "INVALID_MISTAKE_ENTRY");
        continue;
      }
      var mid = typeof mk.id === "string" ? mk.id.trim() : "";
      if (!mid) {
        pushUnique(reasonCodes, "MISSING_MISTAKE_ID");
        continue;
      }
      var mList = mkGroups.get(mid);
      if (!mList) { mList = []; mkGroups.set(mid, mList); }
      mList.push(mk);
    }
    var mistakeFacts = [];
    mkGroups.forEach(function (entries, mid) {
      var firstKey = null;
      var firstFact = null;
      var groupInvalid = false;
      for (var k = 0; k < entries.length; k++) {
        var m = entries[k];
        var topicId = (typeof m.topicId === "string" && m.topicId.trim()) ? m.topicId.trim() : "unknown";
        var hasTitle = typeof m.title === "string" && m.title.trim().length > 0;
        var mastered = m.mastered === true;
        if (topicId !== "unknown" && !(topicId in rubricOrderMap)) {
          pushUnique(reasonCodes, "ORPHAN_MISTAKE_TOPIC");
          groupInvalid = true;
          break;
        }
        var fKey = topicId + "||" + (hasTitle ? "1" : "0") + "|" + (mastered ? "1" : "0");
        if (firstKey === null) {
          firstKey = fKey;
          firstFact = {
            id: mid,
            topicId: topicId,
            topicOrder: (topicId in rubricOrderMap) ? rubricOrderMap[topicId] : 999999,
            eventId: null,
            trackId: null,
            hasTitle: hasTitle,
            mastered: mastered
          };
        } else if (fKey !== firstKey) {
          pushUnique(reasonCodes, "DUPLICATE_MISTAKE_CONFLICT");
          groupInvalid = true;
          break;
        }
      }
      if (groupInvalid || !firstFact || !firstFact.hasTitle) return;
      mistakeFacts.push(firstFact);
    });

    // Period mapping for builtin weeks
    var weeks = def.weeks || [];
    var weekIndexById = Object.create(null);
    weeks.forEach(function (w, idx) { weekIndexById[w.id] = idx + 1; });
    var activeWeek = preview ? null : (asOfOrd <= endOrd ? S.getAccountingWeekForDate(asOf, def) : null);
    if (!preview && asOfOrd > endOrd) {
      // After plan end: keep most recent usable non-holiday/non-return period (W7)
      for (var wi = weeks.length - 1; wi >= 0; wi--) {
        if (!weeks[wi].isHoliday && !weeks[wi].isReturn) { activeWeek = weeks[wi]; break; }
      }
    }

    return {
      ruleVersion: RULE_VERSION,
      mode: "builtin",
      quality: reasonCodes.length > 0 ? "review" : "ok",
      reasonCodes: reasonCodes,
      preview: preview,
      asOf: asOf,
      asOfOrd: asOfOrd,
      start: c.start,
      end: c.end,
      startOrd: startOrd,
      endOrd: endOrd,
      isAutoPeriods: false,
      periodCount: weeks.length,
      tracks: tracks,
      tracksById: tracksById,
      days: days,
      taskFacts: taskFacts,
      eventFacts: eventFacts,
      mistakeFacts: mistakeFacts,
      pairGroups: ROUTE_B_PAIR_GROUPS,
      notebookEnabled: true,
      hasExamsModule: (def.exams && def.exams.length > 0),
      fuse: fuse,
      restHelper: restHelper,
      currentPeriodId: activeWeek ? activeWeek.id : null,
      getPeriodMeta: function (pid) {
        var w = c.weeksById[pid];
        if (!w) return null;
        var sOrd = P.dateToOrdinal(w.startDate);
        var eOrd = P.dateToOrdinal(w.endDate);
        var plannedCenti = Math.round((Number(w.plannedHours) || 0) * 100);
        return {
          id: w.id,
          index: weekIndexById[w.id],
          name: w.code,
          start: w.startDate,
          end: w.endDate,
          startOrd: sOrd,
          endOrd: eOrd,
          isRestPeriod: !!(w.isHoliday || w.isReturn),
          targetMinutes: plannedCenti > 0 ? Math.round((Number(w.plannedHours) || 0) * 60) : null,
          targetCentiHours: plannedCenti > 0 ? plannedCenti : null,
          isTargetProrated: false,
          kindLabel: "本周试炼"
        };
      },
      getPeriodIdByIndex: function (oneBasedIdx) {
        if (!isSafeInt(oneBasedIdx) || oneBasedIdx < 1 || oneBasedIdx > weeks.length) return null;
        return weeks[oneBasedIdx - 1].id;
      },
      compiled: c
    };
  }

  /* =========================================================================
   * 2. periodView(facts, periodId) & Rhythm Calculator
   * ========================================================================= */

  var periodIndexCache = typeof WeakMap === "function" ? new WeakMap() : null;

  function buildPeriodIndex(facts) {
    if (periodIndexCache && periodIndexCache.has(facts)) return periodIndexCache.get(facts);
    var tasksByPeriod = Object.create(null);
    var eventsByPeriod = Object.create(null);
    var daysByPeriod = Object.create(null);

    facts.taskFacts.forEach(function (tf) {
      if (!tf.periodId || tf.excluded) return;
      if (!tasksByPeriod[tf.periodId]) tasksByPeriod[tf.periodId] = [];
      tasksByPeriod[tf.periodId].push(tf);
    });
    facts.eventFacts.forEach(function (ef) {
      if (!ef.periodId) return;
      if (!eventsByPeriod[ef.periodId]) eventsByPeriod[ef.periodId] = [];
      eventsByPeriod[ef.periodId].push(ef);
    });
    facts.days.forEach(function (d) {
      if (!d.periodId) return;
      if (!daysByPeriod[d.periodId]) daysByPeriod[d.periodId] = [];
      daysByPeriod[d.periodId].push(d);
    });
    var idx = { tasksByPeriod: tasksByPeriod, eventsByPeriod: eventsByPeriod, daysByPeriod: daysByPeriod };
    if (periodIndexCache) periodIndexCache.set(facts, idx);
    return idx;
  }

  function periodView(facts, periodId) {
    if (!facts || facts.quality === "unavailable") {
      return { id: periodId || null, state: "unavailable", progress: 0, remaining: 100, ratios: null, gaps: [] };
    }
    if (facts.preview) {
      return {
        id: periodId || null,
        name: "",
        kindLabel: "本周试炼",
        state: "preview",
        progress: 0,
        remaining: 100,
        ratios: null,
        gaps: [COPY.previewText],
        stampEarned: false
      };
    }
    if (!periodId) {
      return { id: null, name: "", kindLabel: "本周试炼", state: "empty", progress: 0, remaining: 100, ratios: null, gaps: [], stampEarned: false };
    }
    var meta = facts.getPeriodMeta(periodId);
    if (!meta) {
      return { id: periodId, name: "", kindLabel: "本周试炼", state: "empty", progress: 0, remaining: 100, ratios: null, gaps: [], stampEarned: false };
    }

    var pIdx = buildPeriodIndex(facts);
    var pDays = pIdx.daysByPeriod[periodId] || [];
    var pMinutes = 0;
    var pCenti = 0;
    for (var di = 0; di < pDays.length; di++) {
      pMinutes += pDays[di].minutes;
      pCenti += (pDays[di].centiHours || 0);
    }

    if (meta.isRestPeriod) {
      return {
        id: meta.id,
        index: meta.index,
        name: meta.name,
        start: meta.start,
        end: meta.end,
        kindLabel: meta.kindLabel,
        state: "rest",
        progress: 0,
        remaining: 100,
        ratios: null,
        gaps: [COPY.restPeriodText],
        activeDays: pDays.length,
        totalMinutes: pMinutes,
        stampEarned: false
      };
    }

    var pTasks = pIdx.tasksByPeriod[periodId] || [];
    var keyTasks = pTasks.filter(function (t) { return t.required; });
    var trialTasks = keyTasks.length > 0 ? keyTasks : pTasks;
    var taskScopeLabel = keyTasks.length > 0 ? "关键任务" : "本段清单";
    var pEvents = pIdx.eventsByPeriod[periodId] || [];

    var hasQ = trialTasks.length > 0;
    var hasV = pEvents.length > 0;
    var hasH = facts.mode === "builtin"
      ? (isSafeInt(meta.targetCentiHours) && meta.targetCentiHours > 0)
      : (isSafeInt(meta.targetMinutes) && meta.targetMinutes > 0);

    var W = (hasQ ? CONSTANTS.TRIAL_WEIGHT_TASKS : 0)
      + (hasV ? CONSTANTS.TRIAL_WEIGHT_EVENTS : 0)
      + (hasH ? CONSTANTS.TRIAL_WEIGHT_TIME : 0);

    if (W === 0) {
      var emptyFact = pMinutes > 0
        ? ("这段已练 " + pDays.length + " 天 · 共 " + pMinutes + " 分钟")
        : "这段暂无任务或时间目标";
      return {
        id: meta.id,
        index: meta.index,
        name: meta.name,
        start: meta.start,
        end: meta.end,
        kindLabel: meta.kindLabel,
        state: "empty",
        progress: 0,
        remaining: 100,
        ratios: null,
        gaps: [emptyFact],
        activeDays: pDays.length,
        totalMinutes: pMinutes,
        stampEarned: false
      };
    }

    var components = [];
    var gaps = [];
    var ratios = { q: null, v: null, h: null };
    var allFull = true;

    // Component q: tasks (exact units in fifths: 1 = 5/5, prompted = 2/5)
    if (hasQ) {
      var qNumInt = 0;
      var qDenInt = 5 * trialTasks.length;
      var qFullCount = 0;
      var qPromptedCount = 0;
      var qFusePending = 0;
      var qNeedIronLaw = 0;
      for (var ti = 0; ti < trialTasks.length; ti++) {
        var tf = trialTasks[ti];
        if (tf.qualified) {
          qNumInt += 5;
          qFullCount++;
        } else if (tf.prompted) {
          qNumInt += 2;
          qPromptedCount++;
        } else if (tf.fusePending) {
          qFusePending++;
        } else if (tf.needsIronLawConfirm) {
          qNeedIronLaw++;
        }
      }
      if (qNumInt > qDenInt) qNumInt = qDenInt;
      var qFull = qNumInt >= qDenInt;
      if (!qFull) allFull = false;
      components.push({ w: BigInt(CONSTANTS.TRIAL_WEIGHT_TASKS), num: BigInt(qNumInt), den: BigInt(qDenInt) });
      ratios.q = {
        label: taskScopeLabel,
        done: qFullCount,
        prompted: qPromptedCount,
        total: trialTasks.length,
        num: qNumInt,
        den: qDenInt,
        full: qFull
      };
      if (!qFull) {
        var nonPendingRem = trialTasks.length - qFullCount - qFusePending;
        if (nonPendingRem > 0) {
          if (facts.mode === "builtin") {
            gaps.push("还差 " + nonPendingRem + " 项" + (qNeedIronLaw > 0 ? "独立确认" : "独立完成"));
          } else {
            gaps.push("还差 " + nonPendingRem + " 项" + taskScopeLabel);
          }
        }
        if (qFusePending > 0) {
          gaps.push("先看模考判定");
        }
      }
    }

    // Component v: events/exams (exact units in halves: full = 2/2, half = 1/2)
    if (hasV) {
      var vNumInt = 0;
      var vDenInt = 2 * pEvents.length;
      var vFullCount = 0;
      var vReviewedCount = 0;
      var vPartialCount = 0;
      for (var ei = 0; ei < pEvents.length; ei++) {
        var ef = pEvents[ei];
        if (!ef.completed) continue;
        if (facts.mode === "generic") {
          if (ef.type === "milestone" || ef.recorded) {
            vNumInt += 2;
            vFullCount++;
          } else {
            vNumInt += 1;
            vPartialCount++;
          }
        } else {
          if (ef.checked || ef.reviewed) {
            vNumInt += 2;
            vFullCount++;
            if (!ef.checked && ef.reviewed) vReviewedCount++;
          } else {
            vNumInt += 1;
            vPartialCount++;
          }
        }
      }
      if (vNumInt > vDenInt) vNumInt = vDenInt;
      var vFull = vNumInt >= vDenInt;
      if (!vFull) allFull = false;
      components.push({ w: BigInt(CONSTANTS.TRIAL_WEIGHT_EVENTS), num: BigInt(vNumInt), den: BigInt(vDenInt) });
      ratios.v = {
        done: vFullCount,
        reviewedOnly: vReviewedCount,
        partial: vPartialCount,
        total: pEvents.length,
        num: vNumInt,
        den: vDenInt,
        full: vFull,
        summaryText: vFull
          ? (facts.mode === "generic" ? "已留下考试记录" : (vReviewedCount > 0 ? "已复盘" : "限时与检查齐全"))
          : ("验收 " + vFullCount + "/" + pEvents.length)
      };
      if (!vFull) {
        var remEv = pEvents.length - vFullCount;
        gaps.push(facts.mode === "generic"
          ? ("还差 " + remEv + " 项验收记录")
          : ("还差 " + remEv + " 场限时检查或复盘"));
      }
    }

    // Component h: time investment
    if (hasH) {
      var hNumInt = facts.mode === "builtin" ? Math.min(pCenti, meta.targetCentiHours) : Math.min(pMinutes, meta.targetMinutes);
      var hDenInt = facts.mode === "builtin" ? meta.targetCentiHours : meta.targetMinutes;
      var hFull = hNumInt >= hDenInt;
      if (!hFull) allFull = false;
      components.push({ w: BigInt(CONSTANTS.TRIAL_WEIGHT_TIME), num: BigInt(hNumInt), den: BigInt(hDenInt) });
      ratios.h = {
        loggedMinutes: pMinutes,
        targetMinutes: meta.targetMinutes,
        loggedCentiHours: pCenti,
        targetCentiHours: meta.targetCentiHours,
        prorated: !!meta.isTargetProrated,
        num: hNumInt,
        den: hDenInt,
        full: hFull
      };
      if (!hFull) {
        if (facts.mode === "builtin") {
          var remCenti = meta.targetCentiHours - hNumInt;
          var remHStr = (remCenti % 100 === 0) ? String(remCenti / 100) : (remCenti / 100).toFixed(2).replace(/0$/, "");
          gaps.push("还差 " + remHStr + " 小时");
        } else {
          gaps.push("还差 " + (meta.targetMinutes - hNumInt) + " 分钟" + (meta.isTargetProrated ? "（按总目标折算）" : ""));
        }
      }
    }

    // Exact rational weighted sum: sum(w_i * num_i / den_i) / W
    var accNum = 0n;
    var accDen = 1n;
    for (var ci = 0; ci < components.length; ci++) {
      var comp = components[ci];
      var termNum = comp.w * comp.num;
      var termDen = comp.den;
      var newNum = accNum * termDen + termNum * accDen;
      var newDen = accDen * termDen;
      var g = gcdBigInt(newNum, newDen);
      accNum = newNum / g;
      accDen = newDen / g;
    }
    var progress = Number((100n * accNum) / (accDen * BigInt(W)));
    if (progress > 100) progress = 100;
    if (progress < 0) progress = 0;
    // Never reach 100 unless all present components are full
    if (!allFull && progress >= 100) progress = 99;
    var remaining = 100 - progress;

    var started = meta.startOrd <= facts.asOfOrd;
    var stampEarned = allFull && started && facts.quality === "ok";
    var state = facts.quality === "review"
      ? "review"
      : (stampEarned ? "complete" : "active");

    return {
      id: meta.id,
      index: meta.index,
      name: meta.name,
      start: meta.start,
      end: meta.end,
      startOrd: meta.startOrd,
      endOrd: meta.endOrd,
      kindLabel: meta.kindLabel,
      state: state,
      progress: progress,
      remaining: remaining,
      ratios: ratios,
      gaps: gaps,
      activeDays: pDays.length,
      totalMinutes: pMinutes,
      isTargetProrated: !!meta.isTargetProrated,
      stampEarned: stampEarned
    };
  }

  function computeRhythm(facts) {
    if (facts.preview || facts.asOfOrd < facts.startOrd) {
      return { run: 0, best: 0, practicedExpectedDates: [] };
    }
    var scanEndOrd = Math.min(facts.asOfOrd, facts.endOrd);
    var totalExpected = (scanEndOrd - facts.startOrd + 1) - facts.restHelper.countRestDays(facts.startOrd, scanEndOrd);
    if (totalExpected <= 0) {
      return { run: 0, best: 0, practicedExpectedDates: [] };
    }

    var todayIsInProgress = (facts.asOfOrd <= facts.endOrd) && !facts.restHelper.isRestOrd(facts.asOfOrd);
    var lastPassedIdx = todayIsInProgress ? (totalExpected - 1) : totalExpected;

    var practiced = [];
    for (var i = 0; i < facts.days.length; i++) {
      var d = facts.days[i];
      if (d.ord < facts.startOrd || d.ord > scanEndOrd) continue;
      if (d.minutes < CONSTANTS.RHYTHM_DAY_MINUTES) continue;
      if (facts.restHelper.isRestOrd(d.ord)) continue;
      var idx = (d.ord - facts.startOrd + 1) - facts.restHelper.countRestDays(facts.startOrd, d.ord);
      practiced.push({ idx: idx, date: d.date });
    }

    var run = 0;
    var best = 0;
    var lastGap = null;

    function processBlanks(fromIdx, toIdx) {
      if (fromIdx > toIdx || run === 0) return;
      var count = toIdx - fromIdx + 1;
      // First blank
      var b1 = fromIdx;
      if (lastGap !== null && (b1 - lastGap) >= CONSTANTS.RHYTHM_GRACE_SPAN) {
        lastGap = null;
      }
      if (lastGap === null) {
        lastGap = b1;
      } else {
        run = 0;
        lastGap = null;
        return;
      }
      // Second consecutive blank immediately breaks streak (b2 - b1 === 1 < 7)
      if (count >= 2) {
        run = 0;
        lastGap = null;
      }
    }

    var cursor = 1;
    for (var pi = 0; pi < practiced.length; pi++) {
      var pIdx = practiced[pi].idx;
      var gapEnd = Math.min(pIdx - 1, lastPassedIdx);
      if (cursor <= gapEnd) {
        processBlanks(cursor, gapEnd);
      }
      if (lastGap !== null && (pIdx - lastGap) >= CONSTANTS.RHYTHM_GRACE_SPAN) {
        lastGap = null;
      }
      run += 1;
      if (run > best) best = run;
      cursor = pIdx + 1;
    }

    if (cursor <= lastPassedIdx) {
      processBlanks(cursor, lastPassedIdx);
    }

    return {
      run: run,
      best: best,
      practicedExpectedDates: practiced.map(function (p) { return p.date; })
    };
  }

  /* =========================================================================
   * 3. derive(facts, ruleVersion) -> View
   * ========================================================================= */

  function derive(facts, ruleVersion) {
    var ver = ruleVersion || RULE_VERSION;
    if (ver !== RULE_VERSION || !facts || facts.quality === "unavailable") {
      return {
        version: ver,
        asOf: (facts && facts.asOf) || "",
        quality: "unavailable",
        reasonCodes: (facts && facts.reasonCodes) ? facts.reasonCodes.slice() : ["UNSUPPORTED_RULE"],
        unavailableMessage: (facts && facts.unavailableMessage) || COPY.unsupportedTemplate,
        preview: false,
        score: { T: 0, U0: 0, U: 0, M0: 0, M: 0, X: 0, taskCapBase: CONSTANTS.TASK_CAP_BASE, mistakeCapBase: CONSTANTS.MISTAKE_CAP_BASE },
        level: null,
        trackRows: [],
        unassignedRow: null,
        currentPeriod: null,
        historyPeriods: [],
        rhythm: { run: 0, best: 0 },
        stampIds: [],
        stamps: [],
        nextRef: null,
        breakdown: { days: [], pairedGroups: [], unpairedTasks: [], unpairedEvents: [], masteredMistakesCount: 0 }
      };
    }

    // Before plan start: preview mode (X = 0, no level, no stamps, no redemption)
    if (facts.preview) {
      return {
        version: ver,
        asOf: facts.asOf,
        quality: facts.quality,
        reasonCodes: facts.reasonCodes.slice(),
        preview: true,
        score: { T: 0, U0: 0, U: 0, M0: 0, M: 0, X: 0, taskCapBase: CONSTANTS.TASK_CAP_BASE, mistakeCapBase: CONSTANTS.MISTAKE_CAP_BASE },
        level: null,
        trackRows: [],
        unassignedRow: null,
        currentPeriod: periodView(facts, facts.currentPeriodId),
        historyPeriods: [],
        rhythm: { run: 0, best: 0 },
        stampIds: [],
        stamps: [],
        nextRef: null,
        breakdown: { days: [], pairedGroups: [], unpairedTasks: [], unpairedEvents: [], masteredMistakesCount: 0 }
      };
    }

    // 1. Time score T & daily breakdown
    var T = 0;
    var dayBreakdown = [];
    var earliestSession25 = null;
    for (var di = 0; di < facts.days.length; di++) {
      var d = facts.days[di];
      var dxp = dailyTimeXp(d.minutes);
      T += dxp;
      if (d.minutes >= 25 && earliestSession25 === null) earliestSession25 = d.date;
      dayBreakdown.push({ date: d.date, minutes: d.minutes, xp: dxp });
    }

    // 2. Task & Event score U0 (with Route B pairing groups B1-B6)
    var taskById = Object.create(null);
    facts.taskFacts.forEach(function (tf) { taskById[tf.id] = tf; });
    var eventById = Object.create(null);
    facts.eventFacts.forEach(function (ef) { eventById[ef.id] = ef; });

    var pairedTaskIds = Object.create(null);
    var pairedEventIds = Object.create(null);
    var pairedBreakdown = [];
    var U0 = 0;

    for (var gi = 0; gi < facts.pairGroups.length; gi++) {
      var grp = facts.pairGroups[gi];
      pairedTaskIds[grp.taskId] = true;
      var tFact = taskById[grp.taskId];
      var tVal = tFact ? tFact.Q : 0;
      var eSum = 0;
      for (var gei = 0; gei < grp.examIds.length; gei++) {
        var eid = grp.examIds[gei];
        pairedEventIds[eid] = true;
        var eFact = eventById[eid];
        if (eFact) eSum += eFact.E;
      }
      var grpVal = Math.max(tVal, eSum);
      U0 += grpVal;
      if (grpVal > 0 || tVal > 0 || eSum > 0) {
        pairedBreakdown.push({ id: grp.id, taskId: grp.taskId, examIds: grp.examIds.slice(), taskXp: tVal, examXp: eSum, xp: grpVal });
      }
    }

    var unpairedTasksBreakdown = [];
    for (var ti = 0; ti < facts.taskFacts.length; ti++) {
      var tf = facts.taskFacts[ti];
      if (pairedTaskIds[tf.id] || tf.excluded) continue;
      U0 += tf.Q;
      if (tf.Q > 0) unpairedTasksBreakdown.push({ id: tf.id, xp: tf.Q, status: tf.status });
    }

    var unpairedEventsBreakdown = [];
    for (var ei = 0; ei < facts.eventFacts.length; ei++) {
      var ef = facts.eventFacts[ei];
      if (pairedEventIds[ef.id]) continue;
      U0 += ef.E;
      if (ef.E > 0) unpairedEventsBreakdown.push({ id: ef.id, type: ef.type, xp: ef.E });
    }

    // 3. Mistakes M0
    var masteredMistakesCount = 0;
    for (var mi = 0; mi < facts.mistakeFacts.length; mi++) {
      if (facts.mistakeFacts[mi].mastered) masteredMistakesCount++;
    }
    var M0 = CONSTANTS.MISTAKE_MASTERED_XP * masteredMistakesCount;

    // 4. Compression & total X
    var taskCapBase = CONSTANTS.TASK_CAP_BASE + T;
    var mistakeCapBase = CONSTANTS.MISTAKE_CAP_BASE + Math.floor(T / 4);
    var U = compressXp(U0, taskCapBase);
    var M = compressXp(M0, mistakeCapBase);
    var X = T + U + M;

    var lvl = levelOf(X);
    var quality = facts.quality;
    var reasonCodes = facts.reasonCodes.slice();
    if (!lvl) {
      quality = "review";
      pushUnique(reasonCodes, "INVALID_TOTAL_XP");
    }

    // 5. Track Progress Rows (§2.6)
    var trackAgg = Object.create(null);
    facts.tracks.forEach(function (tr) {
      trackAgg[tr.id] = {
        id: tr.id,
        name: tr.name,
        color: tr.color,
        isV2: !!tr.isV2,
        fuseStatus: tr.fuseStatus || null,
        loggedMinutes: 0,
        loggedCentiHours: 0,
        targetMinutes: isSafeInt(tr.targetMinutes) ? tr.targetMinutes : null,
        targetCentiHours: isSafeInt(tr.targetCentiHours) ? tr.targetCentiHours : null,
        targetHours: (typeof tr.targetHours === "number" && Number.isFinite(tr.targetHours)) ? tr.targetHours : null,
        tasksTotal: 0,
        tasksQualified: 0,
        tasksPrompted: 0,
        tasksToolOnly: 0,
        tasksNeedsConfirm: 0,
        examsTotal: 0,
        examsRecorded: 0,
        milestonesTotal: 0,
        milestonesDone: 0,
        mistakesTotal: 0,
        mistakesMastered: 0
      };
    });

    var unassigned = {
      id: "__unassigned__",
      name: COPY.unassignedTrackName,
      examsTotal: 0,
      examsRecorded: 0,
      milestonesTotal: 0,
      milestonesDone: 0,
      mistakesTotal: 0,
      mistakesMastered: 0
    };

    facts.days.forEach(function (d) {
      Object.keys(d.byTrack).forEach(function (tid) {
        if (trackAgg[tid]) {
          trackAgg[tid].loggedMinutes += d.byTrack[tid];
          if (d.byTrackCenti && d.byTrackCenti[tid]) {
            trackAgg[tid].loggedCentiHours += d.byTrackCenti[tid];
          }
        }
      });
    });

    var totalEligibleTasks = 0;
    var totalQualifiedTasks = 0;
    facts.taskFacts.forEach(function (tf) {
      if (tf.excluded) return;
      totalEligibleTasks++;
      if (tf.qualified) totalQualifiedTasks++;
      var row = trackAgg[tf.trackId];
      if (!row) return;
      if (tf.fusePending) return; // pending fuse V2 track shows "待模考判定"
      row.tasksTotal++;
      if (tf.qualified) row.tasksQualified++;
      else if (tf.prompted) row.tasksPrompted++;
      else if (tf.toolOnly) row.tasksToolOnly++;
      else if (tf.needsIronLawConfirm) row.tasksNeedsConfirm++;
    });

    var verifiedExamCount = 0;
    facts.eventFacts.forEach(function (ef) {
      var bucket = (ef.trackId && trackAgg[ef.trackId]) ? trackAgg[ef.trackId] : unassigned;
      if (ef.type === "exam") {
        bucket.examsTotal++;
        if (ef.checked) {
          bucket.examsRecorded++;
          verifiedExamCount++;
        }
      } else {
        bucket.milestonesTotal++;
        if (ef.completed) bucket.milestonesDone++;
      }
    });

    facts.mistakeFacts.forEach(function (mf) {
      var bucket = (mf.trackId && trackAgg[mf.trackId]) ? trackAgg[mf.trackId] : unassigned;
      bucket.mistakesTotal++;
      if (mf.mastered) bucket.mistakesMastered++;
    });

    var trackRows = facts.tracks.map(function (tr) {
      var a = trackAgg[tr.id];
      var statusNote = "";
      var scaleLabel = "";
      var pct = null;
      var hasBar = false;
      var nextMarkMinutes = null;

      if (a.isV2 && (a.fuseStatus === "pending" || a.fuseStatus === "incomplete")) {
        statusNote = COPY.pendingFuseText;
      } else if (a.isV2 && a.fuseStatus === "tripped") {
        statusNote = COPY.cancelledTrackText;
      } else if (a.tasksTotal > 0) {
        pct = Math.floor((100 * a.tasksQualified) / a.tasksTotal);
        scaleLabel = facts.mode === "builtin" ? "独立完成" : "任务完成";
        hasBar = true;
      } else if (a.examsTotal > 0) {
        pct = Math.floor((100 * a.examsRecorded) / a.examsTotal);
        scaleLabel = "验收有记录";
        hasBar = true;
      } else if (a.milestonesTotal > 0) {
        pct = Math.floor((100 * a.milestonesDone) / a.milestonesTotal);
        scaleLabel = "节点完成";
        hasBar = true;
      } else if (facts.mode === "builtin" && a.targetCentiHours > 0) {
        pct = Math.min(100, Math.floor((100 * a.loggedCentiHours) / a.targetCentiHours));
        scaleLabel = "时间投入";
        hasBar = true;
      } else if (facts.mode === "generic" && a.targetMinutes > 0) {
        pct = Math.min(100, Math.floor((100 * a.loggedMinutes) / a.targetMinutes));
        scaleLabel = "时间投入";
        hasBar = true;
      } else if (a.mistakesTotal > 0) {
        statusNote = "已标掌握 " + a.mistakesMastered + "/" + a.mistakesTotal;
      } else if (a.loggedMinutes === 0) {
        statusNote = COPY.notStartedTrackText;
      } else {
        nextMarkMinutes = 25 * (1 + Math.floor(a.loggedMinutes / 25));
        statusNote = "已练 " + a.loggedMinutes + " 分钟 · 下一刻度 " + nextMarkMinutes + " 分钟";
      }

      return Object.assign({}, a, {
        pct: pct,
        hasBar: hasBar,
        scaleLabel: scaleLabel,
        statusNote: statusNote,
        nextMarkMinutes: nextMarkMinutes
      });
    });

    var hasUnassigned = unassigned.examsTotal > 0 || unassigned.milestonesTotal > 0 || unassigned.mistakesTotal > 0;
    var unassignedRow = hasUnassigned ? unassigned : null;

    // 6. Current & Historical Periods (use occupied periods + current/recent without expanding multi-year empty spans)
    var currentPeriod = facts.currentPeriodId ? periodView(facts, facts.currentPeriodId) : null;
    var pIdx = buildPeriodIndex(facts);
    var candidatePeriodIds = [];
    var seenP = Object.create(null);
    function addPeriodCandidate(pid) {
      if (!pid || seenP[pid]) return;
      seenP[pid] = true;
      candidatePeriodIds.push(pid);
    }

    // Collect periods with activity + recent periods around currentPeriod
    Object.keys(pIdx.tasksByPeriod).forEach(addPeriodCandidate);
    Object.keys(pIdx.eventsByPeriod).forEach(addPeriodCandidate);
    Object.keys(pIdx.daysByPeriod).forEach(addPeriodCandidate);
    if (facts.currentPeriodId) addPeriodCandidate(facts.currentPeriodId);
    if (facts.mode === "builtin") {
      for (var bi = 1; bi <= facts.periodCount; bi++) addPeriodCandidate(facts.getPeriodIdByIndex(bi));
    } else {
      // Include up to 12 most recent started periods so history list is populated cleanly
      var curIdx = currentPeriod && currentPeriod.index ? currentPeriod.index : facts.periodCount;
      var fromIdx = Math.max(1, curIdx - 11);
      for (var gi2 = fromIdx; gi2 <= curIdx; gi2++) addPeriodCandidate(facts.getPeriodIdByIndex(gi2));
    }

    var historyPeriods = [];
    var firstCompletedPeriod = null;
    var hasAnyTrialPeriod = false;
    var periodMetas = candidatePeriodIds.map(function (pid) { return periodView(facts, pid); }).filter(function (pv) {
      return pv && pv.id && pv.startOrd !== undefined;
    });
    periodMetas.sort(function (a, b) { return a.startOrd - b.startOrd; });

    for (var pi2 = 0; pi2 < periodMetas.length; pi2++) {
      var pv = periodMetas[pi2];
      if (pv.state !== "rest" && pv.state !== "empty" && pv.state !== "preview") {
        hasAnyTrialPeriod = true;
      }
      if (pv.startOrd <= facts.asOfOrd && pv.state !== "rest" && pv.state !== "empty") {
        historyPeriods.push(pv);
        if (pv.stampEarned && !firstCompletedPeriod) {
          firstCompletedPeriod = pv;
        }
      }
    }

    // 7. Rhythm
    var rhythm = computeRhythm(facts);

    // 8. Six Stamps (§2.8)
    var stamps = [];
    var stampIds = [];
    function pushStamp(id, visible, earned, detail) {
      if (!visible) return;
      var meta = STAMP_META[id];
      stamps.push({
        id: id,
        title: meta.title,
        requirement: meta.requirement,
        earned: !!earned,
        detail: detail || meta.requirement
      });
      if (earned) stampIds.push(id);
    }

    pushStamp(
      "session25",
      true,
      earliestSession25 !== null,
      earliestSession25 ? ("有一天累计练了 25 分钟（最早：" + earliestSession25 + "）") : STAMP_META.session25.requirement
    );
    pushStamp(
      "task3",
      totalEligibleTasks > 0,
      totalQualifiedTasks >= 3,
      facts.mode === "builtin"
        ? (totalQualifiedTasks >= 3 ? ("已有 " + totalQualifiedTasks + " 项能独立完成") : ("当前 " + totalQualifiedTasks + "/3 项独立完成"))
        : (totalQualifiedTasks >= 3 ? ("已完成 " + totalQualifiedTasks + " 项") : ("当前 " + totalQualifiedTasks + "/3 项完成"))
    );
    pushStamp(
      "spaced3",
      true,
      rhythm.practicedExpectedDates.length >= 3,
      rhythm.practicedExpectedDates.length >= 3
        ? ("已在 3 个不同应学日练满 15 分钟（" + rhythm.practicedExpectedDates.slice(0, 3).join("、") + "）")
        : ("当前 " + rhythm.practicedExpectedDates.length + "/3 个应学日达到 15 分钟")
    );
    pushStamp(
      "mistake3",
      facts.notebookEnabled,
      masteredMistakesCount >= 3,
      masteredMistakesCount >= 3
        ? ("已有 " + masteredMistakesCount + " 道错题标为掌握")
        : ("当前 " + masteredMistakesCount + "/3 道错题标为掌握")
    );
    pushStamp(
      "exam1",
      facts.hasExamsModule,
      verifiedExamCount >= 1,
      verifiedExamCount >= 1
        ? (facts.mode === "builtin" ? "限时与检查齐全" : "已有成绩或用时")
        : STAMP_META.exam1.requirement
    );
    pushStamp(
      "period1",
      hasAnyTrialPeriod,
      firstCompletedPeriod !== null,
      firstCompletedPeriod
        ? ("首个完成阶段：" + firstCompletedPeriod.name + "（100%）")
        : STAMP_META.period1.requirement
    );

    // 9. Single Actionable Next Suggestion (§2.8)
    var nextRef = computeNextSuggestion(facts, currentPeriod, pIdx);

    return {
      version: ver,
      asOf: facts.asOf,
      quality: quality,
      reasonCodes: reasonCodes,
      preview: false,
      score: {
        T: T,
        U0: U0,
        U: U,
        M0: M0,
        M: M,
        X: X,
        taskCapBase: taskCapBase,
        mistakeCapBase: mistakeCapBase
      },
      level: lvl,
      trackRows: trackRows,
      unassignedRow: unassignedRow,
      currentPeriod: currentPeriod,
      historyPeriods: historyPeriods,
      rhythm: { run: rhythm.run, best: rhythm.best },
      stampIds: stampIds,
      stamps: stamps,
      nextRef: nextRef,
      breakdown: {
        days: dayBreakdown,
        pairedGroups: pairedBreakdown,
        unpairedTasks: unpairedTasksBreakdown,
        unpairedEvents: unpairedEventsBreakdown,
        masteredMistakesCount: masteredMistakesCount
      }
    };
  }

  function sortTaskCandidates(arr) {
    return arr.slice().sort(function (a, b) {
      var aHasDue = a.dueOrd !== null;
      var bHasDue = b.dueOrd !== null;
      if (aHasDue !== bHasDue) return aHasDue ? -1 : 1;
      if (aHasDue && a.dueOrd !== b.dueOrd) return a.dueOrd - b.dueOrd;
      if (a.order !== b.order) return a.order - b.order;
      return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
    });
  }

  function computeNextSuggestion(facts, currentPeriod, pIdx) {
    if (facts.preview || facts.quality !== "ok") return null;
    if (facts.asOfOrd <= facts.endOrd && facts.restHelper.isRestOrd(facts.asOfOrd)) return null;
    if (!currentPeriod || currentPeriod.state === "rest" || currentPeriod.state === "preview") return null;

    // 1. Builtin incomplete fuse exam or unreviewed hard error
    if (facts.mode === "builtin") {
      if (facts.fuse && facts.fuse.status === "incomplete") {
        return { kind: "exam", id: "ex_m1", label: "先看这场考试的检查记录" };
      }
      var hardErrExams = facts.eventFacts.filter(function (ef) { return ef.hasUnreviewedHardError; });
      if (hardErrExams.length > 0) {
        hardErrExams.sort(function (a, b) {
          if (a.order !== b.order) return a.order - b.order;
          return a.id < b.id ? -1 : 1;
        });
        return { kind: "exam", id: hardErrExams[0].id, label: "先看这场考试的检查记录" };
      }
    }

    var pTasks = (pIdx.tasksByPeriod[currentPeriod.id] || []).filter(function (t) {
      return !t.excluded && !t.fusePending;
    });
    var keyTasks = pTasks.filter(function (t) { return t.required; });

    // 2. Key tasks: prompted/tool_only/unconfirmed first -> incomplete key tasks
    if (keyTasks.length > 0) {
      var retryKey = sortTaskCandidates(keyTasks.filter(function (t) {
        return t.prompted || t.toolOnly || t.needsIronLawConfirm;
      }));
      if (retryKey.length > 0) {
        return { kind: "task", id: retryKey[0].id, label: "先不看答案，再独立做一次" };
      }
      var todoKey = sortTaskCandidates(keyTasks.filter(function (t) { return !t.qualified; }));
      if (todoKey.length > 0) {
        return { kind: "task", id: todoKey[0].id, label: "继续这一项" };
      }
    }

    // 3. Unmastered mistakes (sorted by topic order, then local ID)
    var unmastered = facts.mistakeFacts.filter(function (m) { return !m.mastered; });
    if (unmastered.length > 0) {
      unmastered.sort(function (a, b) {
        if (a.topicOrder !== b.topicOrder) return a.topicOrder - b.topicOrder;
        return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
      });
      return { kind: "mistake", id: unmastered[0].id, label: "遮住答案再做一题" };
    }

    // 4. First incomplete task in current period
    var todoOther = sortTaskCandidates(pTasks.filter(function (t) { return !t.qualified; }));
    if (todoOther.length > 0) {
      return {
        kind: "task",
        id: todoOther[0].id,
        label: (todoOther[0].prompted || todoOther[0].toolOnly || todoOther[0].needsIronLawConfirm)
          ? "先不看答案，再独立做一次"
          : "继续这一项"
      };
    }

    return { kind: "done", id: null, label: COPY.doneNextText };
  }

  /* =========================================================================
   * 4. quote(view, ledger) — Custom Reality Rewards Quote (§2.9)
   * ========================================================================= */

  function quote(view, ledger) {
    if (!view || view.quality !== "ok" || view.preview || !view.score) {
      return { enabled: false, eligible: false, baseX: 0, earned: 0, spent: 0, available: 0, gap: 0, untilNext: 0 };
    }
    if (!ledger || !isSafeNonNegInt(ledger.baseX)) {
      return { enabled: false, eligible: true, baseX: 0, earned: 0, spent: 0, available: 0, gap: 0, untilNext: 0 };
    }
    var X = view.score.X;
    var baseX = ledger.baseX;
    var earned = Math.max(0, Math.floor((X - baseX) / CONSTANTS.REWARD_XP_PER_POINT));
    var spent = 0;
    if (Array.isArray(ledger.receipts)) {
      for (var i = 0; i < ledger.receipts.length; i++) {
        var r = ledger.receipts[i];
        if (!r || !isSafeInt(r.costAtSpend) || r.costAtSpend < 1) {
          return { enabled: true, eligible: false, corrupt: true, baseX: baseX, earned: earned, spent: 0, available: 0, gap: 0, untilNext: 0 };
        }
        spent += r.costAtSpend;
        if (!Number.isSafeInteger(spent)) {
          return { enabled: true, eligible: false, corrupt: true, baseX: baseX, earned: earned, spent: 0, available: 0, gap: 0, untilNext: 0 };
        }
      }
    } else if (isSafeNonNegInt(ledger.spent)) {
      spent = ledger.spent;
    }
    var available = Math.max(0, earned - spent);
    var gap = Math.max(0, spent - earned);
    var untilNext = (baseX + CONSTANTS.REWARD_XP_PER_POINT * (Math.max(earned, spent) + 1)) - X;
    if (untilNext < 0) untilNext = 0;
    return {
      enabled: true,
      eligible: true,
      corrupt: false,
      baseX: baseX,
      earned: earned,
      spent: spent,
      available: available,
      gap: gap,
      untilNext: untilNext
    };
  }

  /* =========================================================================
   * 5. planFeedback(previous, current, localIntent, runtime) (§3.3 & §4.2)
   * ========================================================================= */

  function planFeedback(previous, current, localIntent, runtime) {
    var rt = runtime || {};
    var empty = {
      action: "silent",
      deltaX: 0,
      leveledUp: false,
      leveledDown: false,
      prevLevel: (previous && previous.level) ? previous.level.level : 0,
      newLevel: (current && current.level) ? current.level.level : 0,
      newStampIds: [],
      topStampId: null,
      label: "",
      announceText: "",
      soundKind: null,
      nextPeakX: isSafeNonNegInt(rt.sessionPeakX) ? rt.sessionPeakX : 0
    };

    if (!current || current.quality !== "ok" || current.preview || !current.level) {
      return empty;
    }
    var curX = current.score.X;
    var curPeak = isSafeNonNegInt(rt.sessionPeakX) ? rt.sessionPeakX : 0;

    if (!previous || previous.quality !== "ok" || previous.preview || !previous.level) {
      empty.nextPeakX = Math.max(curPeak, curX);
      return empty;
    }

    var deltaX = curX - previous.score.X;
    var prevLvl = previous.level.level;
    var newLvl = current.level.level;
    var leveledUp = newLvl > prevLvl;
    var leveledDown = newLvl < prevLvl;

    var prevStampSet = Object.create(null);
    (previous.stampIds || []).forEach(function (id) { prevStampSet[id] = true; });
    var newStampIds = (current.stampIds || []).filter(function (id) { return !prevStampSet[id]; });
    var topStampId = null;
    for (var si = STAMP_ORDER.length - 1; si >= 0; si--) {
      if (newStampIds.indexOf(STAMP_ORDER[si]) !== -1) {
        topStampId = STAMP_ORDER[si];
        break;
      }
    }

    var out = {
      action: "silent",
      deltaX: deltaX,
      leveledUp: leveledUp,
      leveledDown: leveledDown,
      prevLevel: prevLvl,
      newLevel: newLvl,
      newStampIds: newStampIds,
      topStampId: topStampId,
      label: "",
      announceText: "",
      soundKind: null,
      nextPeakX: curPeak
    };

    if (rt.pure) return out;
    if (rt.externalResetPeak) {
      out.nextPeakX = curX;
      return out;
    }
    if (!localIntent || !localIntent.eligible) {
      out.nextPeakX = Math.max(curPeak, curX);
      return out;
    }

    if (deltaX <= 0) {
      if (leveledDown) {
        out.action = "text";
        out.label = COPY.recalculatedNote;
      }
      return out;
    }

    // Positive deltaX > 0: check stale gesture (>5s), session peak dedup, and 2s throttle
    var now = typeof rt.now === "number" ? rt.now : Date.now();
    var elapsedMs = typeof localIntent.elapsedMs === "number"
      ? localIntent.elapsedMs
      : (typeof localIntent.at === "number" ? (now - localIntent.at) : 0);

    if (curX <= curPeak) {
      out.action = "text";
      return out;
    }

    out.nextPeakX = curX;

    if (elapsedMs > CONSTANTS.FEEDBACK_STALE_GESTURE_MS) {
      out.action = "text";
      return out;
    }
    if (typeof rt.lastCelebrateAt === "number" && (now - rt.lastCelebrateAt) < CONSTANTS.FEEDBACK_THROTTLE_MS) {
      out.action = "text";
      return out;
    }

    out.action = "celebrate";
    if (leveledUp) {
      out.label = "+" + deltaX + " XP · 升至第 " + newLvl + " 级";
      out.soundKind = "milestone";
    } else if (topStampId) {
      out.label = "+" + deltaX + " XP · " + STAMP_META[topStampId].title;
      out.soundKind = "milestone";
    } else {
      out.label = "+" + deltaX + " XP";
      out.soundKind = "normal";
    }
    out.announceText = "本次增加 " + deltaX + " 点经验，当前第 " + newLvl + " 级"
      + (topStampId && !leveledUp ? ("，获得印记" + STAMP_META[topStampId].title) : "");
    return out;
  }

  /* =========================================================================
   * 6. Optional Feishu Share Sentence Composer (§4.5)
   * ========================================================================= */

  function formatShareGrowthSentence(levelNum) {
    if (!isSafeInt(levelNum) || levelNum < 1) return "";
    return "学习进阶 · 第 " + levelNum + " 级";
  }

  function composeShareSummaryWithGrowth(rawSummary, levelNum) {
    var base = typeof rawSummary === "string" ? rawSummary.trim() : "";
    var sentence = formatShareGrowthSentence(levelNum);
    if (!sentence) return { ok: true, text: base, appended: false, overLimit: false };
    var lines = base ? base.split(/\r?\n/).map(function (ln) { return ln.trim(); }) : [];
    if (lines.indexOf(sentence) !== -1) {
      return { ok: base.length <= CONSTANTS.SHARE_MAX_SUMMARY_LEN, text: base, appended: false, overLimit: base.length > CONSTANTS.SHARE_MAX_SUMMARY_LEN };
    }
    var next = base ? (base + "\n" + sentence) : sentence;
    if (next.length > CONSTANTS.SHARE_MAX_SUMMARY_LEN) {
      return { ok: false, text: base, appended: false, overLimit: true, length: next.length, max: CONSTANTS.SHARE_MAX_SUMMARY_LEN };
    }
    return { ok: true, text: next, appended: true, overLimit: false, length: next.length, max: CONSTANTS.SHARE_MAX_SUMMARY_LEN };
  }

  /* =========================================================================
   * 7. Storage Contract A: Local Preferences (lazy write only, §4.3)
   * ========================================================================= */

  function createPrefsAdapter(storageObj) {
    var st = storageObj !== undefined ? storageObj : (function () {
      try { return global.localStorage; } catch (e) { return null; }
    })();
    var sessionFallback = null;
    var unknownVersionLocked = false;

    function read() {
      if (unknownVersionLocked) {
        return { v: 1, pure: true, sound: false, degraded: true, reason: "UNKNOWN_PREFS_VERSION" };
      }
      if (!st) {
        return sessionFallback || { v: 1, pure: false, sound: false, degraded: true, reason: "STORAGE_UNAVAILABLE" };
      }
      var raw = null;
      try {
        raw = st.getItem(PREFS_KEY);
      } catch (e) {
        return sessionFallback || { v: 1, pure: false, sound: false, degraded: true, reason: "STORAGE_READ_ERROR" };
      }
      if (raw === null || raw === "") {
        return sessionFallback || { v: 1, pure: false, sound: false, degraded: false };
      }
      try {
        var obj = JSON.parse(raw);
        if (!isPlainObject(obj) || obj.v !== 1 || typeof obj.pure !== "boolean" || typeof obj.sound !== "boolean") {
          unknownVersionLocked = true;
          return { v: 1, pure: true, sound: false, degraded: true, reason: "UNKNOWN_PREFS_VERSION" };
        }
        return { v: 1, pure: obj.pure, sound: obj.sound, degraded: false };
      } catch (e) {
        unknownVersionLocked = true;
        return { v: 1, pure: true, sound: false, degraded: true, reason: "CORRUPT_PREFS" };
      }
    }

    function write(nextPrefs) {
      var clean = {
        v: 1,
        pure: !!(nextPrefs && nextPrefs.pure),
        sound: !!(nextPrefs && nextPrefs.sound)
      };
      sessionFallback = Object.assign({}, clean, { degraded: false });
      if (unknownVersionLocked) {
        // Never overwrite unknown future prefs format; apply in memory for this session
        return { ok: false, sessionOnly: true, prefs: sessionFallback, message: "本次打开有效" };
      }
      if (!st) {
        return { ok: false, sessionOnly: true, prefs: sessionFallback, message: "本次打开有效" };
      }
      try {
        st.setItem(PREFS_KEY, JSON.stringify(clean));
        return { ok: true, sessionOnly: false, prefs: sessionFallback, message: "" };
      } catch (e) {
        return { ok: false, sessionOnly: true, prefs: sessionFallback, message: "本次打开有效" };
      }
    }

    return {
      KEY: PREFS_KEY,
      read: read,
      write: write
    };
  }

  /* =========================================================================
   * 8. Storage Contract B: Isolated Reward Ledger IDB (lazy open, §4.3)
   * ========================================================================= */

  function generateSecureHex16() {
    if (!global.crypto || typeof global.crypto.getRandomValues !== "function") {
      return null;
    }
    var bytes = new Uint8Array(16);
    global.crypto.getRandomValues(bytes);
    var out = "";
    for (var i = 0; i < bytes.length; i++) {
      var h = bytes[i].toString(16);
      out += h.length === 1 ? ("0" + h) : h;
    }
    return out;
  }

  function isValidScopeTuple(K) {
    return Array.isArray(K) && K.length === 4 && K.every(function (part) {
      return typeof part === "string" && part.length > 0 && part.length <= 160;
    });
  }

  function isValidBookRecord(book) {
    if (!isPlainObject(book)) return false;
    if (book.v !== 1 || book.rule !== RULE_VERSION) return false;
    if (!isSafeInt(book.rev) || book.rev < 1) return false;
    if (!isSafeNonNegInt(book.baseX)) return false;
    if (!Array.isArray(book.items)) return false;
    var activeCount = 0;
    for (var i = 0; i < book.items.length; i++) {
      var it = book.items[i];
      if (!isPlainObject(it) || typeof it.id !== "string" || !it.id) return false;
      if (!validateRewardName(it.label).ok) return false;
      if (!validateRewardCost(it.cost).ok) return false;
      if (typeof it.active !== "boolean") return false;
      if (it.active) activeCount++;
    }
    if (activeCount > CONSTANTS.REWARD_MAX_ACTIVE_ITEMS) return false;
    return true;
  }

  function isValidReceiptRecord(r) {
    if (!isPlainObject(r)) return false;
    if (r.v !== 1) return false;
    if (typeof r.operationId !== "string" || !r.operationId) return false;
    if (typeof r.itemId !== "string" || !r.itemId) return false;
    if (typeof r.labelAtSpend !== "string" || !r.labelAtSpend) return false;
    if (!isSafeInt(r.costAtSpend) || r.costAtSpend < CONSTANTS.REWARD_MIN_COST || r.costAtSpend > CONSTANTS.REWARD_MAX_COST) return false;
    if (!isSafeInt(r.revAfter) || r.revAfter < 1) return false;
    if (typeof r.createdAt !== "string") return false;
    return true;
  }

  function createRewardsLedgerClient(opts) {
    var options = opts || {};
    var idbFactory = options.indexedDB || (typeof global.indexedDB !== "undefined" ? global.indexedDB : null);
    var idbKeyRange = options.IDBKeyRange || (typeof global.IDBKeyRange !== "undefined" ? global.IDBKeyRange : null);
    var dbName = options.dbName || GROWTH_IDB_NAME;
    var dbPromise = null;
    var cachedDb = null;

    function isAvailable() {
      return !!(idbFactory && idbKeyRange && global.crypto && typeof global.crypto.getRandomValues === "function");
    }

    function openDb() {
      if (!isAvailable()) {
        return Promise.reject({ code: "LEDGER_UNAVAILABLE", message: COPY.ledgerUnavailable });
      }
      if (cachedDb) return Promise.resolve(cachedDb);
      if (dbPromise) return dbPromise;
      dbPromise = new Promise(function (resolve, reject) {
        var req;
        try {
          req = idbFactory.open(dbName, GROWTH_IDB_VERSION);
        } catch (e) {
          dbPromise = null;
          reject({ code: "LEDGER_UNAVAILABLE", message: COPY.ledgerUnavailable });
          return;
        }
        req.onupgradeneeded = function (ev) {
          var db = ev.target.result;
          if (!db.objectStoreNames.contains("books")) {
            db.createObjectStore("books");
          }
          if (!db.objectStoreNames.contains("receipts")) {
            db.createObjectStore("receipts");
          }
        };
        req.onblocked = function () {
          dbPromise = null;
          reject({ code: "LEDGER_BLOCKED", message: COPY.ledgerUnavailable });
        };
        req.onerror = function () {
          dbPromise = null;
          reject({ code: "LEDGER_UNAVAILABLE", message: COPY.ledgerUnavailable });
        };
        req.onsuccess = function () {
          var db = req.result;
          cachedDb = db;
          db.onversionchange = function () {
            try { db.close(); } catch (e) {}
            cachedDb = null;
            dbPromise = null;
          };
          resolve(db);
        };
      });
      return dbPromise;
    }

    function close() {
      if (cachedDb) {
        try { cachedDb.close(); } catch (e) {}
      }
      cachedDb = null;
      dbPromise = null;
    }

    function readScopeReceipts(receiptStore, K, cb) {
      var low = K.concat([""]);
      var high = K.concat(["\uffff"]);
      var range = idbKeyRange.bound(low, high);
      var req = receiptStore.getAll(range);
      req.onsuccess = function () {
        var rows = Array.isArray(req.result) ? req.result : [];
        rows.sort(function (a, b) { return (b.revAfter || 0) - (a.revAfter || 0); });
        cb(null, rows);
      };
      req.onerror = function () { cb(req.error || new Error("receipts read failed")); };
    }

    function getBook(K) {
      if (!isValidScopeTuple(K)) {
        return Promise.reject({ code: "INVALID_SCOPE", message: COPY.ledgerUnavailable });
      }
      return openDb().then(function (db) {
        return new Promise(function (resolve, reject) {
          var tx = db.transaction(["books", "receipts"], "readonly");
          var bStore = tx.objectStore("books");
          var rStore = tx.objectStore("receipts");
          var book = null;
          var receipts = [];
          var bReq = bStore.get(K);
          bReq.onsuccess = function () {
            book = bReq.result || null;
            if (!book) return;
            readScopeReceipts(rStore, K, function (err, rows) {
              if (err) { try { tx.abort(); } catch (e) {} return; }
              receipts = rows;
            });
          };
          tx.oncomplete = function () {
            if (!book) {
              resolve({ ok: true, exists: false, book: null, receipts: [] });
              return;
            }
            if (!isValidBookRecord(book) || receipts.some(function (r) { return !isValidReceiptRecord(r); })) {
              resolve({ ok: false, corrupt: true, exists: true, book: null, receipts: [], code: "CORRUPT_LEDGER", message: "本机兑换账本版本不兼容或已损坏，已暂停兑换并保留原记录" });
              return;
            }
            resolve({ ok: true, exists: true, book: book, receipts: receipts });
          };
          tx.onabort = tx.onerror = function () {
            reject({ code: "LEDGER_READ_FAILED", message: COPY.ledgerUnavailable });
          };
        });
      });
    }

    function enableBook(K, baseX, initialItems) {
      if (!isValidScopeTuple(K) || !isSafeNonNegInt(baseX)) {
        return Promise.reject({ code: "INVALID_ARGS", message: "启用参数无效" });
      }
      var items = [];
      if (Array.isArray(initialItems)) {
        for (var i = 0; i < initialItems.length; i++) {
          var nv = validateRewardName(initialItems[i].label);
          var cv = validateRewardCost(initialItems[i].cost);
          var id = generateSecureHex16();
          if (!nv.ok || !cv.ok || !id) return Promise.reject({ code: "INVALID_ITEM", message: nv.error || cv.error || COPY.ledgerUnavailable });
          items.push({ id: "rw_" + id, label: nv.value, cost: cv.value, active: true });
        }
      }
      var newBook = { v: 1, rule: RULE_VERSION, rev: 1, baseX: baseX, items: items };
      return openDb().then(function (db) {
        return new Promise(function (resolve, reject) {
          var tx = db.transaction(["books"], "readwrite");
          var bStore = tx.objectStore("books");
          var alreadyExists = false;
          var existingBook = null;
          var gReq = bStore.get(K);
          gReq.onsuccess = function () {
            if (gReq.result) {
              alreadyExists = true;
              existingBook = gReq.result;
              return;
            }
            var addReq = bStore.add(newBook, K);
            addReq.onerror = function (ev) {
              if (addReq.error && addReq.error.name === "ConstraintError") {
                ev.preventDefault();
                ev.stopPropagation();
                alreadyExists = true;
                var gReq2 = bStore.get(K);
                gReq2.onsuccess = function () { existingBook = gReq2.result || null; };
              }
            };
          };
          tx.oncomplete = function () {
            if (alreadyExists) {
              resolve({ ok: true, created: false, book: existingBook });
            } else {
              resolve({ ok: true, created: true, book: newBook });
            }
          };
          tx.onabort = tx.onerror = function () {
            reject({ code: "LEDGER_WRITE_FAILED", message: COPY.ledgerUnavailable });
          };
        });
      });
    }

    function updateItems(K, expectedRev, mutator) {
      if (!isValidScopeTuple(K) || !isSafeInt(expectedRev) || expectedRev < 1 || typeof mutator !== "function") {
        return Promise.reject({ code: "INVALID_ARGS", message: "更新参数无效" });
      }
      return openDb().then(function (db) {
        return new Promise(function (resolve, reject) {
          var tx = db.transaction(["books"], "readwrite");
          var bStore = tx.objectStore("books");
          var outcome = null;
          var gReq = bStore.get(K);
          gReq.onsuccess = function () {
            var cur = gReq.result;
            if (!cur || !isValidBookRecord(cur)) {
              outcome = { ok: false, code: "CORRUPT_OR_MISSING", message: "本机账本不可用，请刷新后再试" };
              try { tx.abort(); } catch (e) {}
              return;
            }
            if (cur.rev !== expectedRev) {
              outcome = { ok: false, code: "REV_MISMATCH", message: "奖励配置已在其他窗口更新，请重新查看" };
              try { tx.abort(); } catch (e) {}
              return;
            }
            var clonedItems = cur.items.map(function (it) { return Object.assign({}, it); });
            var res = mutator(clonedItems, generateSecureHex16);
            if (!res || !res.ok) {
              outcome = { ok: false, code: "VALIDATION_ERROR", message: (res && res.error) || "输入不合法" };
              try { tx.abort(); } catch (e) {}
              return;
            }
            var nextBook = {
              v: 1,
              rule: cur.rule,
              rev: cur.rev + 1,
              baseX: cur.baseX,
              items: res.items
            };
            if (!isValidBookRecord(nextBook)) {
              outcome = { ok: false, code: "VALIDATION_ERROR", message: "奖励项数量或内容超出限制（最多 12 个在用项）" };
              try { tx.abort(); } catch (e) {}
              return;
            }
            bStore.put(nextBook, K);
            outcome = { ok: true, book: nextBook };
          };
          tx.oncomplete = function () {
            resolve(outcome || { ok: false, code: "LEDGER_WRITE_FAILED", message: COPY.ledgerUnavailable });
          };
          tx.onabort = tx.onerror = function () {
            if (outcome && !outcome.ok) resolve(outcome);
            else reject({ code: "LEDGER_WRITE_FAILED", message: COPY.ledgerUnavailable });
          };
        });
      });
    }

    // Atomic single-transaction one-time spend protocol (§4.3)
    function spend(params) {
      var p = params || {};
      var K = p.K;
      if (!isValidScopeTuple(K) || !isSafeNonNegInt(p.confirmedX) || !isSafeInt(p.expectedRev) || p.expectedRev < 1 || typeof p.itemId !== "string" || !p.itemId || typeof p.operationId !== "string" || !p.operationId || !isSafeInt(p.expectedCost)) {
        return Promise.reject({ code: "INVALID_ARGS", message: "兑换参数无效" });
      }
      var receiptKey = K.concat([p.operationId]);
      return openDb().then(function (db) {
        return new Promise(function (resolve, reject) {
          var tx = db.transaction(["books", "receipts"], "readwrite");
          var bStore = tx.objectStore("books");
          var rStore = tx.objectStore("receipts");
          var outcome = null;

          // Step 1: Idempotency check by operationId
          var opReq = rStore.get(receiptKey);
          opReq.onsuccess = function () {
            if (opReq.result) {
              var existingRec = opReq.result;
              var bReq0 = bStore.get(K);
              bReq0.onsuccess = function () {
                outcome = { ok: true, replayed: true, receipt: existingRec, book: bReq0.result || null };
              };
              return;
            }
            // Step 2: Read latest book + all receipts for K inside same tx
            var bReq = bStore.get(K);
            bReq.onsuccess = function () {
              var book = bReq.result;
              if (!book || !isValidBookRecord(book)) {
                outcome = { ok: false, code: "CORRUPT_LEDGER", message: "本机兑换账本不可用，请刷新核对" };
                try { tx.abort(); } catch (e) {}
                return;
              }
              if (book.rev !== p.expectedRev) {
                outcome = { ok: false, code: "REV_MISMATCH", message: "奖励或余额已在其他窗口变更，请重新确认" };
                try { tx.abort(); } catch (e) {}
                return;
              }
              var item = null;
              for (var i = 0; i < book.items.length; i++) {
                if (book.items[i].id === p.itemId) { item = book.items[i]; break; }
              }
              if (!item || !item.active || item.cost !== p.expectedCost) {
                outcome = { ok: false, code: "ITEM_CHANGED", message: "该奖励价格或状态已变化，请重新确认" };
                try { tx.abort(); } catch (e) {}
                return;
              }
              readScopeReceipts(rStore, K, function (err, rows) {
                if (err) {
                  outcome = { ok: false, code: "LEDGER_READ_FAILED", message: COPY.ledgerUnavailable };
                  try { tx.abort(); } catch (e) {}
                  return;
                }
                var spent = 0;
                for (var ri = 0; ri < rows.length; ri++) {
                  if (!isValidReceiptRecord(rows[ri])) {
                    outcome = { ok: false, code: "CORRUPT_LEDGER", message: "历史回执损坏，已停止本次兑换" };
                    try { tx.abort(); } catch (e) {}
                    return;
                  }
                  spent += rows[ri].costAtSpend;
                }
                var earned = Math.max(0, Math.floor((p.confirmedX - book.baseX) / CONSTANTS.REWARD_XP_PER_POINT));
                var avail = Math.max(0, earned - spent);
                if (avail < item.cost) {
                  outcome = { ok: false, code: "INSUFFICIENT_BALANCE", message: "当前可用积分不足，请刷新确认" };
                  try { tx.abort(); } catch (e) {}
                  return;
                }
                var nextRev = book.rev + 1;
                var receipt = {
                  v: 1,
                  operationId: p.operationId,
                  itemId: item.id,
                  labelAtSpend: item.label,
                  costAtSpend: item.cost,
                  revAfter: nextRev,
                  createdAt: new Date().toISOString()
                };
                var nextBook = {
                  v: book.v,
                  rule: book.rule,
                  rev: nextRev,
                  baseX: book.baseX,
                  items: book.items
                };
                rStore.add(receipt, receiptKey);
                bStore.put(nextBook, K);
                outcome = { ok: true, replayed: false, receipt: receipt, book: nextBook };
              });
            };
          };

          tx.oncomplete = function () {
            resolve(outcome || { ok: false, code: "LEDGER_WRITE_FAILED", message: COPY.ledgerUnavailable });
          };
          tx.onabort = tx.onerror = function () {
            if (outcome && !outcome.ok) resolve(outcome);
            else reject({ code: "LEDGER_WRITE_FAILED", message: COPY.ledgerUnavailable });
          };
        });
      });
    }

    return {
      isAvailable: isAvailable,
      generateId: generateSecureHex16,
      getBook: getBook,
      enableBook: enableBook,
      updateItems: updateItems,
      spend: spend,
      close: close
    };
  }

  /* =========================================================================
   * 9. Zero-Asset Web Audio Soft Chime Synthesizer (§3.4)
   * ========================================================================= */

  function createSoundEngine(opts) {
    var options = opts || {};
    var Ctor = options.AudioContext || global.AudioContext || global.webkitAudioContext || null;
    var ctx = null;
    var activeOsc = null;
    var activeGain = null;

    function stopNow() {
      if (activeGain && ctx) {
        try {
          activeGain.gain.cancelScheduledValues(ctx.currentTime);
          activeGain.gain.setValueAtTime(0, ctx.currentTime);
        } catch (e) {}
      }
      if (activeOsc) {
        try { activeOsc.stop(); } catch (e) {}
        try { activeOsc.disconnect(); } catch (e) {}
        activeOsc = null;
      }
      if (activeGain) {
        try { activeGain.disconnect(); } catch (e) {}
        activeGain = null;
      }
    }

    function unlockFromGesture() {
      if (!Ctor) return Promise.resolve({ ok: false, message: COPY.audioUnsupported });
      try {
        if (!ctx) ctx = new Ctor();
        if (ctx.state === "suspended" && typeof ctx.resume === "function") {
          return Promise.resolve(ctx.resume()).then(function () {
            return { ok: ctx && ctx.state === "running", message: (ctx && ctx.state === "running") ? "" : COPY.audioUnsupported };
          }).catch(function () {
            return { ok: false, message: COPY.audioUnsupported };
          });
        }
        return Promise.resolve({ ok: ctx.state === "running", message: ctx.state === "running" ? "" : COPY.audioUnsupported });
      } catch (e) {
        return Promise.resolve({ ok: false, message: COPY.audioUnsupported });
      }
    }

    function play(kind) {
      if (!ctx || ctx.state !== "running") return false;
      stopNow();
      try {
        var now = ctx.currentTime;
        var osc = ctx.createOscillator();
        var gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(
          kind === "milestone" ? CONSTANTS.SOUND_FREQ_MILESTONE : CONSTANTS.SOUND_FREQ_NORMAL,
          now
        );
        gain.gain.setValueAtTime(0, now);
        gain.gain.linearRampToValueAtTime(CONSTANTS.SOUND_PEAK_GAIN, now + CONSTANTS.SOUND_ATTACK_SEC);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + CONSTANTS.SOUND_DECAY_SEC);
        gain.gain.linearRampToValueAtTime(0, now + CONSTANTS.SOUND_RELEASE_SEC);
        osc.connect(gain);
        gain.connect(ctx.destination);
        activeOsc = osc;
        activeGain = gain;
        osc.onended = function () {
          try { osc.disconnect(); } catch (e) {}
          try { gain.disconnect(); } catch (e) {}
          if (activeOsc === osc) activeOsc = null;
          if (activeGain === gain) activeGain = null;
        };
        osc.start(now);
        osc.stop(now + CONSTANTS.SOUND_STOP_SEC);
        return true;
      } catch (e) {
        stopNow();
        return false;
      }
    }

    function dispose() {
      stopNow();
      if (ctx && typeof ctx.close === "function") {
        try { ctx.close().catch(function () {}); } catch (e) {}
      }
      ctx = null;
    }

    return {
      isSupported: function () { return !!Ctor; },
      getState: function () { return ctx ? ctx.state : "uninitialized"; },
      unlockFromGesture: unlockFromGesture,
      play: play,
      stopNow: stopNow,
      dispose: dispose
    };
  }

  global.WorkbenchGrowth = Object.freeze({
    RULE_VERSION: RULE_VERSION,
    CONSTANTS: CONSTANTS,
    COPY: COPY,
    STAMP_ORDER: STAMP_ORDER,
    STAMP_META: STAMP_META,
    ROUTE_B_PAIR_GROUPS: ROUTE_B_PAIR_GROUPS,
    dailyTimeXp: dailyTimeXp,
    compressXp: compressXp,
    floorXpForLevel: floorXpForLevel,
    levelOf: levelOf,
    project: project,
    derive: derive,
    periodView: periodView,
    quote: quote,
    planFeedback: planFeedback,
    countCodePoints: countCodePoints,
    validateRewardName: validateRewardName,
    validateRewardCost: validateRewardCost,
    formatShareGrowthSentence: formatShareGrowthSentence,
    composeShareSummaryWithGrowth: composeShareSummaryWithGrowth,
    createPrefsAdapter: createPrefsAdapter,
    createRewardsLedgerClient: createRewardsLedgerClient,
    createSoundEngine: createSoundEngine
  });
})(typeof window !== "undefined" ? window : globalThis);
