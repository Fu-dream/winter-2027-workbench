/* Persistent Multi-Plan State Engine & Zero-Migration Legacy Store
 * - Preserves Route B Revised (140h + 24h buffer, schemaVersion=2) untouched under logical id "legacy".
 * - Adds Generic PlanV1 progress (progressVersion=1) with integer-minute accounting and orphan protection.
 * - Provides read-only startup probe, isolated instance storage (Windows Disk API / IndexedDB / file:// fallback),
 *   optimistic revision concurrency, and backup/template classification.
 */
(function (global) {
  "use strict";

  var P = global.WorkbenchPlans;
  var LEGACY_STORAGE_KEY = "winter2027_workbench_state_v1";
  var ACTIVE_PLAN_KEY = "winter2027_active_plan_v1";
  var PLAN_BACKEND_KEY = "winter2027_plan_backend_v1";
  var LEGACY_ORIGIN_KEY = "winter2027_legacy_origin_v1";
  var LS_PLAN_PREFIX = "winter2027_plan_v1:";
  var LS_PRERESET_PREFIX = "winter2027_plan_pre_reset_v1:";
  var IDB_NAME = "winter2027_plans_v1";
  var IDB_VERSION = 1;
  var SCHEMA_VERSION = 2;
  var MAX_INSTANCE_BYTES = 2 * 1024 * 1024; // 2 MiB
  var WARN_INSTANCE_BYTES = Math.floor(MAX_INSTANCE_BYTES * 0.8);
  var PLAN_ID_RE = /^p_[0-9a-f]{32}$/;
  var CANONICAL_SG_KEYS = ["sg1", "sg2", "sg3", "sg4", "sg5", "sg6"];
  var VALID_CAP_STATES = { todo: true, tool_only: true, prompted: true, independent: true };

  function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function isPlainObject(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
  }

  function isSafeInt(v) {
    return typeof v === "number" && Number.isInteger(v) && Number.isSafeInteger(v);
  }

  function round2(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
  }

  function todayIso() {
    return P.todayIso();
  }

  function isValidIsoDate(str) {
    return P.isValidIsoDate(str);
  }

  function diffDays(isoA, isoB) {
    var d = P.diffIsoDays(isoA, isoB);
    return isSafeInt(d) ? d : 0;
  }

  function generateRandomHex16() {
    var bytes = new Uint8Array(16);
    if (global.crypto && typeof global.crypto.getRandomValues === "function") {
      global.crypto.getRandomValues(bytes);
    } else {
      for (var i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    var hex = "";
    for (var j = 0; j < bytes.length; j++) {
      var h = bytes[j].toString(16);
      hex += h.length === 1 ? "0" + h : h;
    }
    return hex;
  }

  function generateId(prefix, existingSet) {
    var pfx = prefix || "p_";
    for (var tries = 0; tries < 16; tries++) {
      var id = pfx + generateRandomHex16();
      if (!existingSet || !existingSet[id]) return id;
    }
    return pfx + generateRandomHex16();
  }

  function getRouteBDef(def) {
    return def || P.getBuiltinRouteB() || global.WORKBENCH_DATA;
  }

  /* =========================================================================
   * PART 1: ROUTE B LEGACY ENGINE (Zero-change semantics for schemaVersion=2)
   * ========================================================================= */

  function isValidRouteBTrack(trackId, def) {
    if (!trackId) return false;
    var tracks = (getRouteBDef(def).tracks) || [];
    for (var i = 0; i < tracks.length; i++) {
      if (tracks[i].id === trackId) return true;
    }
    return false;
  }

  function createDefaultRouteBState(definition) {
    var data = getRouteBDef(definition);
    var tasks = {};
    data.weeks.forEach(function (w) {
      w.tasks.forEach(function (t) {
        tasks[t.id] = { status: "todo", ironLawChecked: false, updatedAt: null };
      });
    });

    var d1Gates = {};
    var auxTaskStates = {};
    data.d1Gates.forEach(function (g) {
      d1Gates[g.id] = false;
      auxTaskStates[g.id] = "todo";
    });

    var exams = {};
    data.exams.forEach(function (ex) {
      exams[ex.id] = {
        completed: false,
        date: "",
        bodyMinutes: null,
        checkMinutes: null,
        objectiveScore: null,
        submitChecklist: { sg1: false, sg2: false, sg3: false, sg4: false, sg5: false, sg6: false },
        hasMajorRuleError: false,
        hasMajorFootprintError: false,
        hasSubmitFailure: false,
        nextDayFixed: false,
        cloudReopenOk: false,
        cloudNoHardError: false,
        cloudBodyUnder270: false,
        notes: ""
      };
    });

    var rubricMastery = {};
    data.rubricTopics.forEach(function (r) { rubricMastery[r.id] = "unread"; });

    var v2Tasks = {};
    data.v2Tasks.forEach(function (t) {
      v2Tasks[t.id] = { done: false, loggedHours: 0, note: "" };
      auxTaskStates[t.id] = "todo";
    });

    var marchWeek1 = {};
    data.marchWeek1Checklist.forEach(function (m) {
      marchWeek1[m.id] = false;
      auxTaskStates[m.id] = "todo";
    });

    return {
      schemaVersion: SCHEMA_VERSION,
      updatedAt: new Date().toISOString(),
      activeView: "today",
      selectedDate: "",
      d1Gates: d1Gates,
      tasks: tasks,
      auxTaskStates: auxTaskStates,
      timeLogs: [],
      dailyNotes: {},
      exams: exams,
      unlockedMocks: {},
      quickSubmitGuard: { sg1: false, sg2: false, sg3: false, sg4: false, sg5: false, sg6: false },
      rubricMastery: rubricMastery,
      mistakes: [],
      v2Tasks: v2Tasks,
      fuseOverride: "auto",
      fuseOverrideReason: "",
      marchWeek1: marchWeek1,
      summerDecision: { stage: "undecided", choice: "", v2AfterApril: "pending", note: "" },
      gpaLevel: "normal",
      timer: {
        mode: "stopwatch",
        presetLabel: "自由专注",
        targetSeconds: 0,
        track: (data.tracks[0] && data.tracks[0].id) || "lanqiao",
        running: false,
        startedAt: null,
        accumulatedSec: 0
      },
      feishuSync: {
        lastPullAt: "",
        lastPushAt: "",
        lastReconcileAt: "",
        snapshots: { logs: {}, mistakes: {}, tasks: {}, exams: {} },
        conflicts: [],
        cloudWeeks: null,
        deletedLocalIds: { logs: [], mistakes: [] }
      },
      teamProfile: { memberName: "", lastPushAt: "" }
    };
  }

  function normalizeRouteB(raw, definition) {
    var data = getRouteBDef(definition);
    var def = createDefaultRouteBState(data);
    if (!raw || typeof raw !== "object") return def;

    var out = Object.assign({}, def);
    out.schemaVersion = SCHEMA_VERSION;
    out.updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : def.updatedAt;
    out.activeView = typeof raw.activeView === "string" ? raw.activeView : "today";
    out.selectedDate = (typeof raw.selectedDate === "string" && (raw.selectedDate === "" || isValidIsoDate(raw.selectedDate))) ? raw.selectedDate : "";

    if (raw.d1Gates && typeof raw.d1Gates === "object") {
      Object.keys(def.d1Gates).forEach(function (k) {
        if (k in raw.d1Gates) out.d1Gates[k] = !!raw.d1Gates[k];
      });
    }

    if (raw.tasks && typeof raw.tasks === "object") {
      Object.keys(def.tasks).forEach(function (k) {
        if (raw.tasks[k] && typeof raw.tasks[k] === "object") {
          var st = raw.tasks[k].status;
          out.tasks[k] = {
            status: VALID_CAP_STATES[st] ? st : "todo",
            ironLawChecked: !!raw.tasks[k].ironLawChecked,
            updatedAt: raw.tasks[k].updatedAt || null
          };
        }
      });
    }

    if (raw.v2Tasks && typeof raw.v2Tasks === "object") {
      Object.keys(def.v2Tasks).forEach(function (k) {
        if (raw.v2Tasks[k] && typeof raw.v2Tasks[k] === "object") {
          out.v2Tasks[k] = {
            done: !!raw.v2Tasks[k].done,
            loggedHours: Number(raw.v2Tasks[k].loggedHours) || 0,
            note: typeof raw.v2Tasks[k].note === "string" ? raw.v2Tasks[k].note : ""
          };
        }
      });
    }

    if (raw.marchWeek1 && typeof raw.marchWeek1 === "object") {
      Object.keys(def.marchWeek1).forEach(function (k) {
        if (k in raw.marchWeek1) out.marchWeek1[k] = !!raw.marchWeek1[k];
      });
    }

    if (raw.auxTaskStates && typeof raw.auxTaskStates === "object") {
      Object.keys(def.auxTaskStates).forEach(function (k) {
        var v = raw.auxTaskStates[k];
        if (VALID_CAP_STATES[v]) out.auxTaskStates[k] = v;
      });
    }
    Object.keys(out.d1Gates).forEach(function (k) {
      if (out.d1Gates[k]) out.auxTaskStates[k] = "independent";
      else if (out.auxTaskStates[k] === "independent") out.auxTaskStates[k] = "todo";
    });
    Object.keys(out.v2Tasks).forEach(function (k) {
      if (out.v2Tasks[k].done) out.auxTaskStates[k] = "independent";
      else if (out.auxTaskStates[k] === "independent") out.auxTaskStates[k] = "todo";
    });
    Object.keys(out.marchWeek1).forEach(function (k) {
      if (out.marchWeek1[k]) out.auxTaskStates[k] = "independent";
      else if (out.auxTaskStates[k] === "independent") out.auxTaskStates[k] = "todo";
    });

    if (raw.exams && typeof raw.exams === "object") {
      Object.keys(def.exams).forEach(function (k) {
        var r = raw.exams[k];
        if (r && typeof r === "object") {
          var sg = { sg1: false, sg2: false, sg3: false, sg4: false, sg5: false, sg6: false };
          if (r.submitChecklist && typeof r.submitChecklist === "object") {
            CANONICAL_SG_KEYS.forEach(function (sk) { sg[sk] = !!r.submitChecklist[sk]; });
          }
          out.exams[k] = {
            completed: !!r.completed,
            date: typeof r.date === "string" ? r.date : "",
            bodyMinutes: (r.bodyMinutes === null || r.bodyMinutes === "" || r.bodyMinutes === undefined) ? null : Number(r.bodyMinutes),
            checkMinutes: (r.checkMinutes === null || r.checkMinutes === "" || r.checkMinutes === undefined) ? null : Number(r.checkMinutes),
            objectiveScore: (r.objectiveScore === null || r.objectiveScore === "" || r.objectiveScore === undefined) ? null : Number(r.objectiveScore),
            submitChecklist: sg,
            hasMajorRuleError: !!r.hasMajorRuleError,
            hasMajorFootprintError: !!r.hasMajorFootprintError,
            hasSubmitFailure: !!r.hasSubmitFailure,
            nextDayFixed: !!r.nextDayFixed,
            cloudReopenOk: !!r.cloudReopenOk,
            cloudNoHardError: !!r.cloudNoHardError,
            cloudBodyUnder270: !!r.cloudBodyUnder270,
            notes: typeof r.notes === "string" ? r.notes : ""
          };
        }
      });
    }

    if (raw.unlockedMocks && typeof raw.unlockedMocks === "object") {
      ["ex_m1", "ex_m2"].forEach(function (id) {
        if (typeof raw.unlockedMocks[id] === "boolean") out.unlockedMocks[id] = raw.unlockedMocks[id];
      });
    }

    if (raw.quickSubmitGuard && typeof raw.quickSubmitGuard === "object") {
      CANONICAL_SG_KEYS.forEach(function (sk) {
        out.quickSubmitGuard[sk] = !!raw.quickSubmitGuard[sk];
      });
    }

    if (raw.rubricMastery && typeof raw.rubricMastery === "object") {
      Object.keys(def.rubricMastery).forEach(function (k) {
        var v = raw.rubricMastery[k];
        if (v === "unread" || v === "reviewed" || v === "mastered") out.rubricMastery[k] = v;
      });
    }

    if (Array.isArray(raw.timeLogs)) {
      out.timeLogs = raw.timeLogs.filter(function (l) { return l && typeof l === "object"; }).map(function (l) {
        return {
          id: String(l.id || ("log_" + Math.random().toString(36).slice(2, 9))),
          feishuRecordId: l.feishuRecordId ? String(l.feishuRecordId) : "",
          date: typeof l.date === "string" ? l.date.trim() : "",
          rawDate: typeof l.rawDate === "string" ? l.rawDate : (typeof l.date === "string" ? l.date.trim() : ""),
          track: typeof l.track === "string" ? l.track : "",
          rawTrack: typeof l.rawTrack === "string" ? l.rawTrack : "",
          hours: Number(l.hours),
          note: typeof l.note === "string" ? l.note : "",
          createdAt: typeof l.createdAt === "string" ? l.createdAt : new Date().toISOString(),
          updatedAt: typeof l.updatedAt === "string" ? l.updatedAt : (typeof l.createdAt === "string" ? l.createdAt : new Date().toISOString())
        };
      });
    }

    if (Array.isArray(raw.mistakes)) {
      out.mistakes = raw.mistakes.filter(function (m) { return m && typeof m === "object"; }).map(function (m) {
        return {
          id: String(m.id || ("mk_" + Math.random().toString(36).slice(2, 9))),
          feishuRecordId: m.feishuRecordId ? String(m.feishuRecordId) : "",
          topicId: typeof m.topicId === "string" ? m.topicId : "unknown",
          rawTopic: typeof m.rawTopic === "string" ? m.rawTopic : "",
          title: typeof m.title === "string" ? m.title : "",
          reason: typeof m.reason === "string" ? m.reason : "",
          mastered: !!m.mastered,
          archiveDate: typeof m.archiveDate === "string" ? m.archiveDate : "",
          createdAt: typeof m.createdAt === "string" ? m.createdAt : new Date().toISOString()
        };
      });
    }

    if (raw.dailyNotes && typeof raw.dailyNotes === "object") {
      out.dailyNotes = {};
      Object.keys(raw.dailyNotes).forEach(function (k) {
        var v = raw.dailyNotes[k];
        if (v && typeof v === "object") {
          out.dailyNotes[k] = {
            win: typeof v.win === "string" ? v.win : "",
            blocker: typeof v.blocker === "string" ? v.blocker : ""
          };
        }
      });
    }

    // Security / domain invariant: force_open is abolished; legacy saves downgrade to auto
    out.fuseOverride = raw.fuseOverride === "force_trip" ? "force_trip" : "auto";
    out.fuseOverrideReason = typeof raw.fuseOverrideReason === "string" ? raw.fuseOverrideReason : "";

    if (raw.summerDecision && typeof raw.summerDecision === "object") {
      out.summerDecision = Object.assign({}, def.summerDecision, raw.summerDecision);
    }

    if (typeof raw.gpaLevel === "string" && data.gpaLevels.some(function (g) { return g.id === raw.gpaLevel; })) {
      out.gpaLevel = raw.gpaLevel;
    }

    if (raw.timer && typeof raw.timer === "object") {
      out.timer = Object.assign({}, def.timer, raw.timer);
      if (!isValidRouteBTrack(out.timer.track, data)) out.timer.track = (data.tracks[0] && data.tracks[0].id) || "lanqiao";
    }

    if (raw.teamProfile && typeof raw.teamProfile === "object") {
      out.teamProfile = {
        memberName: typeof raw.teamProfile.memberName === "string" ? raw.teamProfile.memberName.trim() : "",
        lastPushAt: typeof raw.teamProfile.lastPushAt === "string" ? raw.teamProfile.lastPushAt : ""
      };
    }

    if (raw.feishuSync && typeof raw.feishuSync === "object") {
      var fs = raw.feishuSync;
      out.feishuSync = {
        lastPullAt: typeof fs.lastPullAt === "string" ? fs.lastPullAt : "",
        lastPushAt: typeof fs.lastPushAt === "string" ? fs.lastPushAt : "",
        lastReconcileAt: typeof fs.lastReconcileAt === "string" ? fs.lastReconcileAt : "",
        snapshots: {
          logs: (fs.snapshots && fs.snapshots.logs && typeof fs.snapshots.logs === "object") ? Object.assign({}, fs.snapshots.logs) : {},
          mistakes: (fs.snapshots && fs.snapshots.mistakes && typeof fs.snapshots.mistakes === "object") ? Object.assign({}, fs.snapshots.mistakes) : {},
          tasks: (fs.snapshots && fs.snapshots.tasks && typeof fs.snapshots.tasks === "object") ? Object.assign({}, fs.snapshots.tasks) : {},
          exams: (fs.snapshots && fs.snapshots.exams && typeof fs.snapshots.exams === "object") ? Object.assign({}, fs.snapshots.exams) : {}
        },
        conflicts: Array.isArray(fs.conflicts) ? fs.conflicts.slice() : [],
        cloudWeeks: Array.isArray(fs.cloudWeeks) ? fs.cloudWeeks.slice() : null,
        deletedLocalIds: {
          logs: (fs.deletedLocalIds && Array.isArray(fs.deletedLocalIds.logs)) ? fs.deletedLocalIds.logs.slice() : [],
          mistakes: (fs.deletedLocalIds && Array.isArray(fs.deletedLocalIds.mistakes)) ? fs.deletedLocalIds.mistakes.slice() : []
        }
      };
    }

    return out;
  }

  // Spec 3.4 #2: Any real trace counts as existing legacy data (including nickname-only, paused timer, partial checklist, etc.)
  function hasAnyLegacyData(st) {
    if (!isPlainObject(st)) return false;
    if (st.teamProfile && (st.teamProfile.memberName || st.teamProfile.lastPushAt)) return true;
    if (st.timer && (st.timer.running || (Number(st.timer.accumulatedSec) || 0) > 0 || st.timer.taskId || st.timer.taskTitle)) return true;
    if (st.unlockedMocks && Object.keys(st.unlockedMocks).some(function (k) { return typeof st.unlockedMocks[k] === "boolean"; })) return true;
    if (st.quickSubmitGuard && Object.keys(st.quickSubmitGuard).some(function (k) { return !!st.quickSubmitGuard[k]; })) return true;
    if (st.gpaLevel && st.gpaLevel !== "normal") return true;
    if (st.summerDecision && (st.summerDecision.stage !== "undecided" || st.summerDecision.choice || st.summerDecision.note || (st.summerDecision.v2AfterApril && st.summerDecision.v2AfterApril !== "pending"))) return true;
    if (st.feishuSync) {
      var fs = st.feishuSync;
      if (fs.lastPullAt || fs.lastPushAt || fs.lastReconcileAt) return true;
      if (Array.isArray(fs.conflicts) && fs.conflicts.length > 0) return true;
      if (Array.isArray(fs.cloudWeeks) && fs.cloudWeeks.length > 0) return true;
      if (fs.snapshots && ["logs", "mistakes", "tasks", "exams"].some(function (k) { return fs.snapshots[k] && Object.keys(fs.snapshots[k]).length > 0; })) return true;
      if (fs.deletedLocalIds && ((fs.deletedLocalIds.logs && fs.deletedLocalIds.logs.length > 0) || (fs.deletedLocalIds.mistakes && fs.deletedLocalIds.mistakes.length > 0))) return true;
    }
    if (Array.isArray(st.timeLogs) && st.timeLogs.length > 0) return true;
    if (Array.isArray(st.mistakes) && st.mistakes.length > 0) return true;
    if (st.dailyNotes && Object.keys(st.dailyNotes).some(function (d) { return st.dailyNotes[d] && (st.dailyNotes[d].win || st.dailyNotes[d].blocker); })) return true;
    if (st.d1Gates && Object.keys(st.d1Gates).some(function (k) { return !!st.d1Gates[k]; })) return true;
    if (st.marchWeek1 && Object.keys(st.marchWeek1).some(function (k) { return !!st.marchWeek1[k]; })) return true;
    if (st.tasks && Object.keys(st.tasks).some(function (k) { return st.tasks[k] && st.tasks[k].status !== "todo"; })) return true;
    if (st.auxTaskStates && Object.keys(st.auxTaskStates).some(function (k) { return st.auxTaskStates[k] && st.auxTaskStates[k] !== "todo"; })) return true;
    if (st.v2Tasks && Object.keys(st.v2Tasks).some(function (k) { return st.v2Tasks[k] && (st.v2Tasks[k].done || st.v2Tasks[k].note || Number(st.v2Tasks[k].loggedHours) > 0); })) return true;
    if (st.exams && Object.keys(st.exams).some(function (k) {
      var e = st.exams[k];
      if (!e) return false;
      if (e.completed || e.date || e.bodyMinutes !== null && e.bodyMinutes !== undefined || e.checkMinutes !== null && e.checkMinutes !== undefined || e.objectiveScore !== null && e.objectiveScore !== undefined || e.notes) return true;
      if (e.hasSubmitFailure || e.hasMajorRuleError || e.hasMajorFootprintError || e.nextDayFixed) return true;
      if (e.submitChecklist && Object.keys(e.submitChecklist).some(function (sk) { return !!e.submitChecklist[sk]; })) return true;
      return false;
    })) return true;
    if (st.rubricMastery && Object.keys(st.rubricMastery).some(function (k) { return st.rubricMastery[k] && st.rubricMastery[k] !== "unread"; })) return true;
    if (st.fuseOverride === "force_trip" || st.fuseOverrideReason) return true;
    return false;
  }

  // Canonicalize JSON ignoring object key order and UI-only top-level keys (activeView, selectedDate, updatedAt)
  function canonicalizeLearningValue(val, isRoot) {
    if (Array.isArray(val)) {
      return "[" + val.map(function (v) { return canonicalizeLearningValue(v, false); }).join(",") + "]";
    }
    if (isPlainObject(val)) {
      var keys = Object.keys(val).filter(function (k) {
        return !(isRoot && (k === "activeView" || k === "selectedDate" || k === "updatedAt"));
      }).sort();
      return "{" + keys.map(function (k) {
        return JSON.stringify(k) + ":" + canonicalizeLearningValue(val[k], false);
      }).join(",") + "}";
    }
    return JSON.stringify(val);
  }

  function areLegacyStatesLearningEqual(rawA, rawB) {
    return canonicalizeLearningValue(rawA, true) === canonicalizeLearningValue(rawB, true);
  }

  // Spec 3.4 #4: Identify whether a legacy state belongs to built-in Route B, legacy custom.js, or is ambiguous/unknown
  function inspectLegacyOrigin(rawState, registeredPlans) {
    var plans = registeredPlans || P.getRegisteredPlans();
    var builtin = plans["route-b-140h"];
    var custom = plans["custom"] || null;

    function knownIdsOf(def) {
      var tIds = Object.create(null);
      var eIds = Object.create(null);
      if (def && Array.isArray(def.weeks)) {
        def.weeks.forEach(function (w) {
          (w.tasks || []).forEach(function (t) { tIds[t.id] = true; });
        });
      }
      if (def && Array.isArray(def.exams)) {
        def.exams.forEach(function (ex) { eIds[ex.id] = true; });
      }
      return { tasks: tIds, exams: eIds };
    }

    var stateTaskKeys = isPlainObject(rawState && rawState.tasks) ? Object.keys(rawState.tasks) : [];
    var stateExamKeys = isPlainObject(rawState && rawState.exams) ? Object.keys(rawState.exams) : [];

    function scoreAgainst(def) {
      if (!def) return { matched: 0, unknown: stateTaskKeys.length + stateExamKeys.length, unknownKeys: stateTaskKeys.concat(stateExamKeys) };
      var known = knownIdsOf(def);
      var matched = 0;
      var unknownKeys = [];
      stateTaskKeys.forEach(function (k) {
        if (known.tasks[k]) matched++;
        else unknownKeys.push("task:" + k);
      });
      stateExamKeys.forEach(function (k) {
        if (known.exams[k]) matched++;
        else unknownKeys.push("exam:" + k);
      });
      return { matched: matched, unknown: unknownKeys.length, unknownKeys: unknownKeys };
    }

    var bScore = scoreAgainst(builtin);
    var cScore = custom ? scoreAgainst(custom) : null;
    var savedChoice = "";
    try { savedChoice = global.localStorage.getItem(LEGACY_ORIGIN_KEY) || ""; } catch (e) {}

    if (!custom) {
      if (bScore.unknown === 0) {
        return { status: "builtin", templateKey: "route-b-140h", builtinScore: bScore, customScore: null };
      }
      return { status: "unknown_keys", templateKey: null, builtinScore: bScore, customScore: null };
    }

    // custom.js is present!
    var bExact = bScore.unknown === 0;
    var cExact = cScore && cScore.unknown === 0;
    if (cExact && !bExact) {
      return { status: "custom", templateKey: "custom", builtinScore: bScore, customScore: cScore };
    }
    if (bExact && !cExact) {
      return { status: "builtin", templateKey: "route-b-140h", builtinScore: bScore, customScore: cScore };
    }
    if (bExact && cExact) {
      if (savedChoice === "route-b-140h" || savedChoice === "custom") {
        return { status: savedChoice === "custom" ? "custom" : "builtin", templateKey: savedChoice, builtinScore: bScore, customScore: cScore, remembered: true };
      }
      return { status: "ambiguous", templateKey: null, builtinScore: bScore, customScore: cScore };
    }
    return { status: "unknown_keys", templateKey: null, builtinScore: bScore, customScore: cScore };
  }

  /* ---------- Route B Pure Domain Analytics ---------- */

  function getEffectiveDate(state) {
    if (state && state.selectedDate && isValidIsoDate(state.selectedDate)) return state.selectedDate;
    return todayIso();
  }

  function getAccountingWeekForDate(isoDate, definition) {
    if (!isValidIsoDate(isoDate)) return null;
    var weeks = getRouteBDef(definition).weeks;
    for (var i = 0; i < weeks.length; i++) {
      if (isoDate >= weeks[i].startDate && isoDate <= weeks[i].endDate) return weeks[i];
    }
    return null;
  }

  function getWeekForDate(isoDate, definition) {
    var acc = getAccountingWeekForDate(isoDate, definition);
    if (acc) return acc;
    var weeks = getRouteBDef(definition).weeks;
    if (!isValidIsoDate(isoDate) || isoDate < weeks[0].startDate) return weeks[0];
    return weeks[weeks.length - 1];
  }

  function getDisplayPhaseInfo(isoDate, definition) {
    var acc = getAccountingWeekForDate(isoDate, definition);
    var weeks = getRouteBDef(definition).weeks;
    if (acc) return { inPlan: true, label: acc.code, week: acc, status: "active" };
    if (!isValidIsoDate(isoDate) || isoDate < weeks[0].startDate) {
      return { inPlan: false, label: "计划未开始（预览第 1 周）", week: weeks[0], status: "before" };
    }
    return { inPlan: false, label: "寒假计划已结束", week: weeks[weeks.length - 1], status: "after" };
  }

  function countCanonicalSubmitChecks(sg) {
    if (!sg || typeof sg !== "object") return 0;
    var cnt = 0;
    CANONICAL_SG_KEYS.forEach(function (k) { if (sg[k] === true) cnt++; });
    return cnt;
  }

  function evaluateMock1Fuse(state) {
    var m1 = state.exams.ex_m1;
    var submitCount = countCanonicalSubmitChecks(m1.submitChecklist);
    var reasons = [];
    var warnings = [];

    var bodyMin = (m1.bodyMinutes === null || m1.bodyMinutes === "" || isNaN(Number(m1.bodyMinutes))) ? null : Number(m1.bodyMinutes);
    var checkMin = (m1.checkMinutes === null || m1.checkMinutes === "" || isNaN(Number(m1.checkMinutes))) ? null : Number(m1.checkMinutes);
    var missingTimes = [];
    if (bodyMin === null || bodyMin <= 0) missingTimes.push("设计用时");
    if (checkMin === null || checkMin <= 0) missingTimes.push("检查用时");
    var hasValidTimes = missingTimes.length === 0;
    var totalMin = (bodyMin !== null ? bodyMin : 0) + (checkMin !== null ? checkMin : 0);

    if (m1.completed) {
      if (m1.hasSubmitFailure) reasons.push("交卷失败");
      if (m1.hasMajorRuleError) reasons.push("设计规则有重大错误");
      if (m1.hasMajorFootprintError) reasons.push("封装或机械尺寸有重大错误");
      if (submitCount < 6) reasons.push("还差 " + (6 - submitCount) + " 项交卷检查（已完成 " + submitCount + "/6）");
      if (bodyMin !== null && bodyMin > 270) reasons.push("设计超过 270 分钟（实际 " + bodyMin + " 分钟）");
      if (bodyMin !== null && checkMin !== null && totalMin > 300) reasons.push("总用时超过 300 分钟（实际 " + totalMin + " 分钟）");
      if (checkMin !== null && checkMin > 30) warnings.push("检查偏慢（" + checkMin + " 分钟），建议练到 30 分钟内");
    }

    var objTargetMet = (m1.objectiveScore === null || m1.objectiveScore === "") ? null : Number(m1.objectiveScore) >= 12;
    var autoReasons = reasons.slice();
    var autoStatus = "pending";
    if (m1.completed) {
      if (reasons.length > 0) {
        autoStatus = "tripped";
      } else if (!hasValidTimes) {
        autoStatus = "incomplete";
        var missingMsg = "请补填" + missingTimes.join("和") + "（均须大于 0）";
        reasons.push(missingMsg);
        autoReasons.push(missingMsg);
      } else {
        autoStatus = "passed";
      }
    }

    var finalStatus = (state.fuseOverride === "force_trip") ? "tripped" : autoStatus;
    if (state.fuseOverride === "force_trip" && reasons.length === 0) {
      reasons.push(state.fuseOverrideReason ? ("已手动取消预研：" + state.fuseOverrideReason) : "已手动取消预研");
    }

    return {
      status: finalStatus,
      autoStatus: autoStatus,
      override: state.fuseOverride === "force_trip" ? "force_trip" : "auto",
      reasons: reasons,
      autoReasons: autoReasons,
      missingTimes: missingTimes,
      warnings: warnings,
      submitCount: submitCount,
      objTargetMet: objTargetMet,
      bodyMinutes: bodyMin,
      checkMinutes: checkMin,
      totalMinutes: totalMin,
      v2Unlocked: finalStatus === "passed",
      v2Cancelled: finalStatus === "tripped"
    };
  }

  function classifyTimeLog(log, fuse, definition) {
    var data = getRouteBDef(definition);
    var hrs = Number(log.hours);
    if (!isFinite(hrs) || hrs <= 0 || hrs > 24) {
      return { kind: "review", reason: "时长无效（须大于 0 且不超过 24 小时）", weekId: null };
    }
    if (!isValidRouteBTrack(log.track, data)) {
      return { kind: "review", reason: "未识别学习方向（" + (log.rawTrack || log.track || "空") + "）", weekId: null };
    }
    var accWeek = getAccountingWeekForDate(log.date, data);
    if (!accWeek) {
      return { kind: "review", reason: log.date ? ("日期在寒假 50 天计划外（" + log.date + "）") : "缺日期", weekId: null };
    }
    if (log.track === "buffer") {
      return { kind: "buffer", reason: "只计入备用时间", weekId: accWeek.id };
    }
    if (accWeek.isHoliday || accWeek.isReturn) {
      return { kind: "non_committed", reason: accWeek.isHoliday ? "春节假期 · 不计入目标" : "返校准备 · 不计入目标", weekId: accWeek.id };
    }
    if (log.track === "v2") {
      if (accWeek.id !== "w6") {
        return { kind: "v2_ineligible", reason: "不在第 6 周 · 不计入目标（仍计入预研用时）", weekId: accWeek.id };
      }
      if (!fuse.v2Unlocked) {
        return { kind: "v2_ineligible", reason: fuse.v2Cancelled ? "预研已取消 · 不计入目标" : "模考 1 未通过 · 不计入目标", weekId: accWeek.id };
      }
      return { kind: "v2_w6_eligible", reason: "计入学习目标（预研上限 6 小时）", weekId: "w6" };
    }
    return { kind: "committed", reason: log.date === data.meta.w7RestDay ? "2 月 24 日休息日 · 计入学习目标" : "计入学习目标", weekId: accWeek.id };
  }

  function computeMetrics(state, definition) {
    var data = getRouteBDef(definition);
    var fuse = evaluateMock1Fuse(state);

    var targetByTrack = {};
    data.tracks.forEach(function (tr) {
      var h = tr.baseHours;
      if (fuse.v2Cancelled && tr.fuseBonusHours) h += tr.fuseBonusHours;
      targetByTrack[tr.id] = h;
    });

    var loggedByTrack = { lanqiao: 0, stm32: 0, chengtu: 0, v2: 0, buffer: 0 };
    var loggedByWeek = {};
    data.weeks.forEach(function (w) {
      loggedByWeek[w.id] = { total: 0, lanqiao: 0, stm32: 0, chengtu: 0, v2: 0, v2Raw: 0, buffer: 0 };
    });

    var reviewLogs = [];
    var nonCommittedLogs = [];
    var v2NonW6Raw = 0;
    var v2W6Raw = 0;

    state.timeLogs.forEach(function (log) {
      var cls = classifyTimeLog(log, fuse, data);
      var hrs = Number(log.hours) || 0;
      if (cls.kind === "review") { reviewLogs.push({ log: log, reason: cls.reason }); return; }
      if (cls.kind === "buffer") {
        loggedByTrack.buffer += hrs;
        if (cls.weekId && loggedByWeek[cls.weekId]) loggedByWeek[cls.weekId].buffer += hrs;
        return;
      }
      if (cls.kind === "non_committed") {
        nonCommittedLogs.push({ log: log, reason: cls.reason });
        if (log.track === "v2") {
          v2NonW6Raw += hrs;
          loggedByTrack.v2 += hrs;
          if (cls.weekId && loggedByWeek[cls.weekId]) loggedByWeek[cls.weekId].v2Raw += hrs;
        }
        return;
      }
      if (cls.kind === "v2_ineligible") {
        nonCommittedLogs.push({ log: log, reason: cls.reason });
        loggedByTrack.v2 += hrs;
        if (cls.weekId === "w6") v2W6Raw += hrs;
        else v2NonW6Raw += hrs;
        if (cls.weekId && loggedByWeek[cls.weekId]) loggedByWeek[cls.weekId].v2Raw += hrs;
        return;
      }
      if (cls.kind === "v2_w6_eligible") {
        loggedByTrack.v2 += hrs;
        v2W6Raw += hrs;
        loggedByWeek.w6.v2Raw += hrs;
        return;
      }
      loggedByTrack[log.track] += hrs;
      if (cls.weekId && loggedByWeek[cls.weekId]) {
        loggedByWeek[cls.weekId][log.track] += hrs;
        loggedByWeek[cls.weekId].total += hrs;
      }
    });

    var v2RawLogged = round2(loggedByTrack.v2);
    var v2CountableLogged = fuse.v2Unlocked ? round2(Math.min(v2W6Raw, Math.max(0, 6 - v2NonW6Raw))) : 0;
    var v2Remaining = fuse.v2Unlocked ? round2(Math.max(0, 6 - v2RawLogged)) : 0;
    var v2OverCap = round2(Math.max(0, v2RawLogged - 6));

    loggedByWeek.w6.v2 = v2CountableLogged;
    loggedByWeek.w6.total = round2(loggedByWeek.w6.total + v2CountableLogged);

    Object.keys(loggedByTrack).forEach(function (k) { loggedByTrack[k] = round2(loggedByTrack[k]); });
    Object.keys(loggedByWeek).forEach(function (wid) {
      var lw = loggedByWeek[wid];
      lw.total = round2(lw.total);
      lw.lanqiao = round2(lw.lanqiao);
      lw.stm32 = round2(lw.stm32);
      lw.chengtu = round2(lw.chengtu);
      lw.v2 = round2(lw.v2);
      lw.v2Raw = round2(lw.v2Raw);
      lw.buffer = round2(lw.buffer);
    });

    var committedLogged = round2(loggedByTrack.lanqiao + loggedByTrack.stm32 + loggedByTrack.chengtu + v2CountableLogged);
    var committedTarget = data.meta.totalCommittedHours;
    var committedRemaining = round2(Math.max(0, committedTarget - committedLogged));
    var bufferRemaining = round2(Math.max(0, data.meta.bufferHours - loggedByTrack.buffer));
    var bufferOver = round2(Math.max(0, loggedByTrack.buffer - data.meta.bufferHours));

    var totalTasks = 0, doneTasks = 0, gateTotal = 0, gateDone = 0;
    var weekTaskCounts = {};
    data.weeks.forEach(function (w) {
      var wtTotal = 0, wtDone = 0;
      w.tasks.forEach(function (t) {
        if (w.isHoliday || t.isHolidayTask) return;
        if (t.fuseControlled && fuse.v2Cancelled) return;
        wtTotal++;
        totalTasks++;
        var st = (state.tasks[t.id] && state.tasks[t.id].status) || "todo";
        if (st === "independent") { wtDone++; doneTasks++; }
        if (t.isGate) { gateTotal++; if (st === "independent") gateDone++; }
      });
      weekTaskCounts[w.id] = { total: wtTotal, done: wtDone };
    });

    var d1Done = data.d1Gates.filter(function (g) { return !!state.d1Gates[g.id]; }).length;
    var examsDone = data.exams.filter(function (ex) { return !!(state.exams[ex.id] && state.exams[ex.id].completed); }).length;

    var effDate = getEffectiveDate(state);
    var daysToLanqiao = diffDays(effDate, data.meta.lanqiaoExamDate);
    var dayNumber = diffDays(data.meta.winterStart, effDate) + 1;
    var phaseInfo = getDisplayPhaseInfo(effDate, data);
    var accountingWeek = getAccountingWeekForDate(effDate, data);

    var todayCommitted = 0, todayBuffer = 0, todayOther = 0;
    state.timeLogs.forEach(function (log) {
      if (log.date !== effDate) return;
      var cls = classifyTimeLog(log, fuse, data);
      var hrs = Number(log.hours) || 0;
      if (cls.kind === "committed" || cls.kind === "v2_w6_eligible") todayCommitted += hrs;
      else if (cls.kind === "buffer") todayBuffer += hrs;
      else todayOther += hrs;
    });

    return {
      fuse: fuse,
      targetByTrack: targetByTrack,
      loggedByTrack: loggedByTrack,
      loggedByWeek: loggedByWeek,
      weekTaskCounts: weekTaskCounts,
      v2RawLogged: v2RawLogged,
      v2CountableLogged: v2CountableLogged,
      v2Remaining: v2Remaining,
      v2OverCap: v2OverCap,
      committedLogged: committedLogged,
      committedTarget: committedTarget,
      committedRemaining: committedRemaining,
      committedPct: Math.round((committedLogged / committedTarget) * 1000) / 10,
      committedBarPct: Math.min(100, Math.round((committedLogged / committedTarget) * 1000) / 10),
      bufferRemaining: bufferRemaining,
      bufferOver: bufferOver,
      reviewLogs: reviewLogs,
      nonCommittedLogs: nonCommittedLogs,
      todayBreakdown: { committed: round2(todayCommitted), buffer: round2(todayBuffer), other: round2(todayOther) },
      totalTasks: totalTasks,
      doneTasks: doneTasks,
      gateTotal: gateTotal,
      gateDone: gateDone,
      d1Done: d1Done,
      d1Total: data.d1Gates.length,
      examsDone: examsDone,
      examsTotal: data.exams.length,
      effDate: effDate,
      dayNumber: dayNumber,
      daysToLanqiao: daysToLanqiao,
      currentWeek: phaseInfo.week,
      phaseInfo: phaseInfo,
      accountingWeek: accountingWeek
    };
  }

  function runSelfCheck(definition) {
    var d = getRouteBDef(definition);
    var errors = [];
    var checks = 0;
    function assert(cond, msg) { checks++; if (!cond) errors.push(msg); }

    var targetCommitted = d.meta.totalCommittedHours;
    var trackSum = d.tracks.filter(function (t) { return !t.isBuffer; }).reduce(function (a, b) { return a + b.baseHours; }, 0);
    assert(trackSum === targetCommitted, "Track baseHours sum != totalCommittedHours: " + trackSum);

    var weekSum = d.weeks.reduce(function (a, w) { return a + w.plannedHours; }, 0);
    assert(weekSum === targetCommitted, "Weeks plannedHours sum != totalCommittedHours: " + weekSum);

    var colSums = { lanqiao: 0, chengtu: 0, stm32: 0, v2: 0 };
    d.weeks.forEach(function (w) {
      var rowSum = Object.keys(w.trackPlan || {}).reduce(function (acc, k) { return acc + (Number(w.trackPlan[k]) || 0); }, 0);
      assert(rowSum === w.plannedHours, "Week " + w.id + " trackPlan sum != plannedHours");
      colSums.lanqiao += (w.trackPlan.lanqiao || 0);
      colSums.chengtu += (w.trackPlan.chengtu || 0);
      colSums.stm32 += (w.trackPlan.stm32 || 0);
      colSums.v2 += (w.trackPlan.v2 || 0);
    });
    if (d.meta.templateId === "route-b-140h") {
      assert(colSums.lanqiao === 70 && colSums.chengtu === 14 && colSums.stm32 === 50 && colSums.v2 === 6, "Track column sums mismatch");
    }

    var v2SubSum = d.v2Tasks.reduce(function (a, t) { return a + t.hours; }, 0);
    assert(Math.abs(v2SubSum - 6.0) < 1e-6, "V2 sub-tasks sum != 6.0");

    assert(getAccountingWeekForDate("2027-01-09", d) === null, "1/9 must be outside accounting window");
    assert(getAccountingWeekForDate("2027-03-01", d) === null, "3/1 must be outside accounting window");
    var stDates = createDefaultRouteBState(d);
    stDates.timeLogs = [
      { id: "t1", date: "2027-01-09", track: "lanqiao", hours: 2 },
      { id: "t2", date: "2027-02-10", track: "lanqiao", hours: 1 },
      { id: "t3", date: "2027-02-27", track: "stm32", hours: 1 },
      { id: "t4", date: "2027-02-21", weekId: "w1", track: "lanqiao", hours: 3 },
      { id: "t5", date: "2027-01-12", track: "buffer", hours: 1.5 }
    ];
    var mDates = computeMetrics(stDates, d);
    assert(mDates.committedLogged === 3 && mDates.loggedByWeek.w7.total === 3 && mDates.loggedByWeek.w1.total === 0, "Date/week accounting mismatch");
    assert(mDates.reviewLogs.length === 1 && mDates.bufferRemaining === 22.5, "Review/buffer split mismatch");

    var stFuse = createDefaultRouteBState(d);
    stFuse.exams.ex_m1.completed = true;
    stFuse.exams.ex_m1.submitChecklist = { sg1: true, sg2: true, sg3: true, sg4: true, sg5: true, sg6: true, fake: true };
    var mInc = computeMetrics(stFuse, d);
    assert(mInc.fuse.status === "incomplete" && !mInc.fuse.v2Unlocked, "Missing durations must yield incomplete");

    var stSpoof = createDefaultRouteBState(d);
    stSpoof.exams.ex_m1.completed = true;
    stSpoof.exams.ex_m1.bodyMinutes = 250;
    stSpoof.exams.ex_m1.checkMinutes = 25;
    stSpoof.exams.ex_m1.submitChecklist = { sg1: true, sg2: true, sg3: true, sg4: true, sg5: true, sg6: false, extra: true };
    assert(computeMetrics(stSpoof, d).fuse.status === "tripped", "Spoofed submitChecklist key must still trip");

    var stLegacy = normalizeRouteB({ fuseOverride: "force_open", exams: { ex_m1: { completed: true, hasSubmitFailure: true } } }, d);
    assert(stLegacy.fuseOverride === "auto" && computeMetrics(stLegacy, d).fuse.status === "tripped", "force_open must be stripped on load");

    var stV2 = createDefaultRouteBState(d);
    stV2.exams.ex_m1.completed = true;
    stV2.exams.ex_m1.bodyMinutes = 250;
    stV2.exams.ex_m1.checkMinutes = 25;
    stV2.exams.ex_m1.submitChecklist = { sg1: true, sg2: true, sg3: true, sg4: true, sg5: true, sg6: true };
    stV2.timeLogs = [
      { id: "v1", date: "2027-01-12", track: "v2", hours: 2 },
      { id: "v2", date: "2027-02-15", track: "v2", hours: 5 }
    ];
    var mV2 = computeMetrics(stV2, d);
    assert(mV2.fuse.status === "passed" && mV2.v2RawLogged === 7 && mV2.v2CountableLogged === 4 && mV2.v2Remaining === 0 && mV2.v2OverCap === 1, "V2 global 6h cap failed");

    var mDefault = computeMetrics(createDefaultRouteBState(d), d);
    var stTrip = createDefaultRouteBState(d);
    stTrip.exams.ex_m1.completed = true;
    stTrip.exams.ex_m1.hasMajorRuleError = true;
    var mTrip = computeMetrics(stTrip, d);
    assert(mDefault.totalTasks === 24 && mDefault.weekTaskCounts.cny.total === 0 && mTrip.totalTasks === 23 && mTrip.weekTaskCounts.w6.total === 3, "Task denominator mismatch");

    return { ok: errors.length === 0, errors: errors, checks: checks };
  }

  /* =========================================================================
   * PART 2: GENERIC PLANV1 PROGRESS & INTEGER-MINUTE ACCOUNTING (Spec 2.3 & 3.3)
   * ========================================================================= */

  function roundElapsedSecondsToMinutes(elapsedSec) {
    var sec = Math.max(0, Math.floor(Number(elapsedSec) || 0));
    if (sec < 60) return 0;
    return Math.floor((sec + 30) / 60);
  }

  function createGenericProgress(compiled) {
    var firstTrackId = (compiled.tracks && compiled.tracks[0] && compiled.tracks[0].id) || "c1";
    return {
      progressVersion: 1,
      activeView: "today",
      selectedDate: "",
      tasks: {},
      timeLogs: [],
      dailyNotes: {},
      events: {},
      mistakes: [],
      timer: {
        mode: "stopwatch",
        targetSeconds: 0,
        trackId: firstTrackId,
        taskId: null,
        date: null,
        running: false,
        startedAt: null,
        accumulatedSec: 0
      },
      teamProfile: { memberName: "", lastPushAt: "" }
    };
  }

  // Strict reader: preserves unknown/orphaned references in orphans[] instead of silently dropping or moving them!
  function readGenericProgress(raw, compiled) {
    var def = createGenericProgress(compiled);
    var orphans = [];
    if (!isPlainObject(raw)) {
      return { ok: false, progress: def, orphans: [], error: "进度结构无效" };
    }
    if (raw.progressVersion !== 1) {
      return { ok: false, progress: def, orphans: [], error: "不支持的通用进度版本" };
    }

    var out = createGenericProgress(compiled);
    out.activeView = (typeof raw.activeView === "string" && compiled.visibleViews.indexOf(raw.activeView) !== -1) ? raw.activeView : "today";
    out.selectedDate = (typeof raw.selectedDate === "string" && (raw.selectedDate === "" || isValidIsoDate(raw.selectedDate))) ? raw.selectedDate : "";

    if (isPlainObject(raw.tasks)) {
      Object.keys(raw.tasks).forEach(function (tid) {
        var rec = raw.tasks[tid];
        if (!isPlainObject(rec)) return;
        var status = rec.status === "done" ? "done" : "todo";
        out.tasks[tid] = { status: status, updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : null };
        if (!compiled.tasksById[tid]) {
          orphans.push({ kind: "task", id: tid, reason: "任务定义已不存在" });
        }
      });
    }

    if (Array.isArray(raw.timeLogs)) {
      out.timeLogs = raw.timeLogs.filter(function (l) { return isPlainObject(l); }).map(function (l) {
        var kind = l.kind === "buffer" ? "buffer" : "study";
        var item = {
          id: typeof l.id === "string" && l.id ? l.id : generateId("l_"),
          date: typeof l.date === "string" ? l.date.trim() : "",
          kind: kind,
          trackId: kind === "buffer" ? null : (typeof l.trackId === "string" ? l.trackId : null),
          taskId: kind === "buffer" ? null : (typeof l.taskId === "string" && l.taskId ? l.taskId : null),
          minutes: isSafeInt(l.minutes) ? l.minutes : Number(l.minutes),
          note: typeof l.note === "string" ? l.note.slice(0, 500) : "",
          createdAt: typeof l.createdAt === "string" ? l.createdAt : new Date().toISOString(),
          updatedAt: typeof l.updatedAt === "string" ? l.updatedAt : (typeof l.createdAt === "string" ? l.createdAt : new Date().toISOString())
        };
        if (kind === "study") {
          if (!item.trackId || !compiled.tracksById[item.trackId]) {
            orphans.push({ kind: "timeLog", id: item.id, reason: "学习记录指向的方向不存在（" + (item.trackId || "空") + "）" });
          } else if (item.taskId && !compiled.tasksById[item.taskId]) {
            orphans.push({ kind: "timeLog", id: item.id, reason: "学习记录关联的任务已不存在（" + item.taskId + "）" });
          }
        }
        return item;
      });
    }

    if (isPlainObject(raw.dailyNotes)) {
      Object.keys(raw.dailyNotes).forEach(function (d) {
        var n = raw.dailyNotes[d];
        if (isPlainObject(n)) {
          out.dailyNotes[d] = {
            win: typeof n.win === "string" ? n.win.slice(0, 1000) : "",
            blocker: typeof n.blocker === "string" ? n.blocker.slice(0, 1000) : ""
          };
        }
      });
    }

    if (isPlainObject(raw.events)) {
      Object.keys(raw.events).forEach(function (eid) {
        var r = raw.events[eid];
        if (!isPlainObject(r)) return;
        out.events[eid] = {
          completed: !!r.completed,
          actualDate: (typeof r.actualDate === "string" && isValidIsoDate(r.actualDate)) ? r.actualDate : null,
          elapsedMinutes: (isSafeInt(r.elapsedMinutes) && r.elapsedMinutes >= 1 && r.elapsedMinutes <= 1440) ? r.elapsedMinutes : null,
          score: (typeof r.score === "number" && Number.isFinite(r.score) && r.score >= 0) ? r.score : null,
          note: typeof r.note === "string" ? r.note.slice(0, 2000) : ""
        };
        if (!compiled.eventsById[eid]) {
          orphans.push({ kind: "event", id: eid, reason: "考试/节点定义已不存在" });
        }
      });
    }

    if (Array.isArray(raw.mistakes)) {
      out.mistakes = raw.mistakes.filter(function (m) { return isPlainObject(m); }).map(function (m) {
        var item = {
          id: typeof m.id === "string" && m.id ? m.id : generateId("m_"),
          topicId: (typeof m.topicId === "string" && m.topicId) ? m.topicId : null,
          eventId: (typeof m.eventId === "string" && m.eventId) ? m.eventId : null,
          title: typeof m.title === "string" ? m.title.slice(0, 160) : "",
          reason: typeof m.reason === "string" ? m.reason.slice(0, 2000) : "",
          mastered: !!m.mastered,
          createdAt: typeof m.createdAt === "string" ? m.createdAt : new Date().toISOString(),
          updatedAt: typeof m.updatedAt === "string" ? m.updatedAt : (typeof m.createdAt === "string" ? m.createdAt : new Date().toISOString())
        };
        if (item.topicId && !compiled.notebook.topicsById[item.topicId]) {
          orphans.push({ kind: "mistake", id: item.id, reason: "错题分类已不存在（" + item.topicId + "）" });
        }
        if (item.eventId && (!compiled.eventsById[item.eventId] || compiled.eventsById[item.eventId].type !== "exam")) {
          orphans.push({ kind: "mistake", id: item.id, reason: "错题关联的考试已不存在" });
        }
        return item;
      });
    }

    if (isPlainObject(raw.timer)) {
      var rt = raw.timer;
      var tTrack = (typeof rt.trackId === "string" && compiled.tracksById[rt.trackId])
        ? rt.trackId
        : (compiled.tracks[0] ? compiled.tracks[0].id : "c1");
      if (typeof rt.trackId === "string" && rt.trackId && !compiled.tracksById[rt.trackId]) {
        orphans.push({ kind: "timer", id: "timer", reason: "计时器指向的方向已不存在" });
      }
      var tTask = (typeof rt.taskId === "string" && rt.taskId) ? rt.taskId : null;
      if (tTask && !compiled.tasksById[tTask]) {
        orphans.push({ kind: "timer", id: "timer", reason: "计时器关联的任务已不存在" });
      }
      out.timer = {
        mode: rt.mode === "countdown" ? "countdown" : "stopwatch",
        targetSeconds: isSafeInt(rt.targetSeconds) && rt.targetSeconds >= 0 ? rt.targetSeconds : 0,
        trackId: tTrack,
        taskId: tTask,
        date: (typeof rt.date === "string" && isValidIsoDate(rt.date)) ? rt.date : null,
        running: !!rt.running,
        startedAt: (typeof rt.startedAt === "number" && Number.isFinite(rt.startedAt)) ? rt.startedAt : null,
        accumulatedSec: (isSafeInt(rt.accumulatedSec) && rt.accumulatedSec >= 0) ? rt.accumulatedSec : 0
      };
    }

    if (isPlainObject(raw.teamProfile)) {
      out.teamProfile = {
        memberName: typeof raw.teamProfile.memberName === "string" ? raw.teamProfile.memberName.trim().slice(0, 32) : "",
        lastPushAt: typeof raw.teamProfile.lastPushAt === "string" ? raw.teamProfile.lastPushAt : ""
      };
    }

    return { ok: true, progress: out, orphans: orphans, error: null };
  }

  // Spec 2.3 Generic Log Classification Order:
  // 1) invalid date / missing track / invalid minutes / outside plan -> review
  // 2) kind === "buffer" -> buffer (if buffer enabled; else review)
  // 3) rest day with countStudy === false -> voluntary
  // 4) otherwise -> study
  function classifyGenericLog(log, compiled) {
    if (!log || typeof log !== "object") {
      return { category: "review", reason: "记录格式无效", periodId: null };
    }
    var mins = log.minutes;
    if (!isSafeInt(mins) || mins < 1 || mins > 1440) {
      return { category: "review", reason: "时长无效（须为 1–1440 的整数分钟）", periodId: null };
    }
    if (!isValidIsoDate(log.date)) {
      return { category: "review", reason: log.date ? ("日期无效（" + log.date + "）") : "缺少日期", periodId: null };
    }
    var period = compiled.periodAt(log.date);
    if (!period) {
      return { category: "review", reason: "日期在计划范围外（" + log.date + "）", periodId: null };
    }
    if (log.kind === "buffer") {
      if (compiled.bufferMinutes <= 0) {
        return { category: "review", reason: "本计划未启用备用时间", periodId: period.id };
      }
      return { category: "buffer", reason: "备用时间（另算）", periodId: period.id };
    }
    if (!log.trackId || !compiled.tracksById[log.trackId]) {
      return { category: "review", reason: "未识别学习方向", periodId: period.id };
    }
    var restIv = compiled.restIndex.findAtDate(log.date);
    if (restIv && !restIv.countStudy) {
      return { category: "voluntary", reason: restIv.label + " · 自愿学习（另算）", periodId: period.id };
    }
    return {
      category: "study",
      reason: restIv ? (restIv.label + " · 计入学习时长") : "计入学习时长",
      periodId: period.id
    };
  }

  function validateNewGenericLog(compiled, progress, entry, todayStr) {
    var today = isValidIsoDate(todayStr) ? todayStr : todayIso();
    var kind = entry.kind === "buffer" ? "buffer" : "study";
    var date = typeof entry.date === "string" ? entry.date.trim() : "";
    if (!isValidIsoDate(date)) return { ok: false, error: "请选择有效的日期" };
    if (date > today) return { ok: false, error: "不能为未来日期记录学习时长" };
    if (!compiled.periodAt(date)) return { ok: false, error: "该日期不在计划范围内（" + compiled.start + " 至 " + compiled.end + "）" };

    var mins = entry.minutes;
    if (!isSafeInt(mins) || mins < 1 || mins > 1440) {
      return { ok: false, error: "单笔时长须为 1–1440 的整数分钟" };
    }

    if (kind === "buffer") {
      if (compiled.bufferMinutes <= 0) return { ok: false, error: "当前计划未启用备用时间" };
    } else {
      if (!entry.trackId || !compiled.tracksById[entry.trackId]) {
        return { ok: false, error: "请选择有效的学习方向" };
      }
      if (entry.taskId) {
        var tk = compiled.tasksById[entry.taskId];
        if (!tk || tk.trackId !== entry.trackId) {
          return { ok: false, error: "所选任务与学习方向不匹配" };
        }
      }
    }

    // Daily total (study + voluntary + buffer) <= 1440 minutes
    var daySum = 0;
    (progress.timeLogs || []).forEach(function (l) {
      if (l.date !== date) return;
      var c = classifyGenericLog(l, compiled);
      if (c.category !== "review") daySum += l.minutes;
    });
    if (daySum + mins > 1440) {
      var left = Math.max(0, 1440 - daySum);
      return { ok: false, error: date + " 当日已记 " + daySum + " 分钟，合计不能超过 1440 分钟（最多还可记 " + left + " 分钟，请拆分到其他日期）" };
    }
    return { ok: true };
  }

  function computeGenericMetrics(compiled, progress, explicitDate) {
    var effDate = (explicitDate && isValidIsoDate(explicitDate))
      ? explicitDate
      : ((progress.selectedDate && isValidIsoDate(progress.selectedDate)) ? progress.selectedDate : todayIso());

    var byTrack = Object.create(null);
    compiled.tracks.forEach(function (tr) {
      byTrack[tr.id] = {
        id: tr.id,
        name: tr.name,
        color: tr.color,
        targetMinutes: tr.targetMinutes,
        creditedMinutes: 0,
        voluntaryMinutes: 0
      };
    });

    var byPeriod = Object.create(null);
    var byDate = Object.create(null);
    var reviewLogs = [];
    var creditedTotal = 0;
    var voluntaryTotal = 0;
    var bufferTotal = 0;

    function ensureDateBucket(iso) {
      if (!byDate[iso]) {
        byDate[iso] = {
          date: iso,
          studyMinutes: 0,
          voluntaryMinutes: 0,
          bufferMinutes: 0,
          totalMinutes: 0,
          tracks: Object.create(null)
        };
      }
      return byDate[iso];
    }

    function ensurePeriodBucket(pid) {
      if (!byPeriod[pid]) {
        byPeriod[pid] = { creditedMinutes: 0, voluntaryMinutes: 0, bufferMinutes: 0 };
      }
      return byPeriod[pid];
    }

    (progress.timeLogs || []).forEach(function (log) {
      var cls = classifyGenericLog(log, compiled);
      if (cls.category === "review") {
        reviewLogs.push({ log: log, reason: cls.reason });
        return;
      }
      var mins = log.minutes;
      var db = ensureDateBucket(log.date);
      var pb = ensurePeriodBucket(cls.periodId);

      if (cls.category === "buffer") {
        bufferTotal += mins;
        db.bufferMinutes += mins;
        db.totalMinutes += mins;
        pb.bufferMinutes += mins;
      } else if (cls.category === "voluntary") {
        voluntaryTotal += mins;
        db.voluntaryMinutes += mins;
        db.totalMinutes += mins;
        if (log.trackId) db.tracks[log.trackId] = (db.tracks[log.trackId] || 0) + mins;
        pb.voluntaryMinutes += mins;
        if (byTrack[log.trackId]) byTrack[log.trackId].voluntaryMinutes += mins;
      } else {
        creditedTotal += mins;
        db.studyMinutes += mins;
        db.totalMinutes += mins;
        if (log.trackId) db.tracks[log.trackId] = (db.tracks[log.trackId] || 0) + mins;
        pb.creditedMinutes += mins;
        if (byTrack[log.trackId]) byTrack[log.trackId].creditedMinutes += mins;
      }
    });

    // Streak across study + voluntary dates (pure buffer does NOT count; rest days skipped without breaking)
    var studyDateOrds = [];
    Object.keys(byDate).forEach(function (iso) {
      var b = byDate[iso];
      if (b.studyMinutes > 0 || b.voluntaryMinutes > 0) {
        var o = P.dateToOrdinal(iso);
        if (isSafeInt(o)) studyDateOrds.push(o);
      }
    });
    studyDateOrds.sort(function (a, b) { return a - b; });

    function gapHasNonRestDay(ordA, ordB) {
      if (ordB <= ordA + 1) return false;
      var gapStart = ordA + 1;
      var gapEnd = ordB - 1;
      var gapLen = gapEnd - gapStart + 1;
      var restInGap = compiled.restIndex.countRestDays(gapStart, gapEnd);
      return restInGap < gapLen;
    }

    var bestStreak = 0;
    var curRun = 0;
    for (var si = 0; si < studyDateOrds.length; si++) {
      if (si === 0) {
        curRun = 1;
      } else if (!gapHasNonRestDay(studyDateOrds[si - 1], studyDateOrds[si])) {
        curRun++;
      } else {
        curRun = 1;
      }
      if (curRun > bestStreak) bestStreak = curRun;
    }

    var effOrd = P.dateToOrdinal(effDate);
    var anchorOrd = Math.min(effOrd, compiled.endOrd);
    var currentStreak = 0;
    if (isSafeInt(effOrd) && effOrd >= compiled.startOrd && studyDateOrds.length > 0) {
      // Find last studyDateOrd <= anchorOrd
      var lastIdx = -1;
      for (var k = studyDateOrds.length - 1; k >= 0; k--) {
        if (studyDateOrds[k] <= anchorOrd) { lastIdx = k; break; }
      }
      if (lastIdx >= 0) {
        var lastOrd = studyDateOrds[lastIdx];
        // Allow today (anchorOrd) to have 0 logs by peeking at yesterday (if anchorOrd itself isn't logged)
        var effectiveEndGap = anchorOrd;
        if (lastOrd < anchorOrd && !compiled.restIndex.findAtOrd(anchorOrd)) {
          effectiveEndGap = anchorOrd - 1;
        }
        var broken = (lastOrd < effectiveEndGap) && (compiled.restIndex.countRestDays(lastOrd + 1, effectiveEndGap) < (effectiveEndGap - lastOrd));
        if (!broken) {
          currentStreak = 1;
          for (var p = lastIdx - 1; p >= 0; p--) {
            if (!gapHasNonRestDay(studyDateOrds[p], studyDateOrds[p + 1])) currentStreak++;
            else break;
          }
        }
      }
    }

    // Tasks counts: total = sum(periodTasks) + anytimeTasks (no double counting)
    var totalTasks = compiled.tasks.length;
    var doneTasks = 0;
    var requiredTotal = 0;
    var requiredDone = 0;
    var tasksByPeriodCount = Object.create(null);
    var anytimeTotal = compiled.anytimeTasks.length;
    var anytimeDone = 0;

    compiled.tasks.forEach(function (t) {
      var isDone = !!(progress.tasks[t.id] && progress.tasks[t.id].status === "done");
      if (isDone) doneTasks++;
      if (t.required) { requiredTotal++; if (isDone) requiredDone++; }
      if (t.effectivePeriodId) {
        if (!tasksByPeriodCount[t.effectivePeriodId]) tasksByPeriodCount[t.effectivePeriodId] = { total: 0, done: 0 };
        tasksByPeriodCount[t.effectivePeriodId].total++;
        if (isDone) tasksByPeriodCount[t.effectivePeriodId].done++;
      } else if (isDone) {
        anytimeDone++;
      }
    });

    // Events counts & nextEvent (first uncompleted event with date >= effDate)
    var examsTotal = compiled.exams.length, examsDone = 0;
    var milestonesTotal = compiled.milestones.length, milestonesDone = 0;
    var nextEvent = null;
    compiled.events.forEach(function (ev) {
      var done = !!(progress.events[ev.id] && progress.events[ev.id].completed);
      if (ev.type === "exam") { if (done) examsDone++; }
      else { if (done) milestonesDone++; }
      if (!done && !nextEvent && ev.date >= effDate) nextEvent = ev;
    });

    var targetMinutes = compiled.effectiveTargetMinutes;
    var remainingMinutes = targetMinutes !== null ? Math.max(0, targetMinutes - creditedTotal) : null;
    var pct = targetMinutes !== null ? Math.round((1000 * creditedTotal) / targetMinutes) / 10 : null;
    var barPct = pct !== null ? Math.min(100, pct) : null;

    var bufferTarget = compiled.bufferMinutes;
    var bufferRemaining = bufferTarget > 0 ? Math.max(0, bufferTarget - bufferTotal) : 0;
    var bufferOver = bufferTarget > 0 ? Math.max(0, bufferTotal - bufferTarget) : 0;

    var dispPhase = compiled.displayPeriod(effDate);
    var todayBucket = byDate[effDate] || { studyMinutes: 0, voluntaryMinutes: 0, bufferMinutes: 0, totalMinutes: 0, tracks: Object.create(null) };
    var dayNumber = isSafeInt(effOrd) ? (effOrd - compiled.startOrd + 1) : 0;

    return {
      date: effDate,
      dayNumber: dayNumber,
      inPlan: dispPhase.inPlan,
      phaseStatus: dispPhase.status,
      period: dispPhase.inPlan ? dispPhase.period : null,
      displayPeriod: dispPhase.period,
      rest: dispPhase.inPlan ? compiled.restIndex.findAtOrd(effOrd) : null,
      totals: {
        creditedMinutes: creditedTotal,
        voluntaryMinutes: voluntaryTotal,
        targetMinutes: targetMinutes,
        remainingMinutes: remainingMinutes,
        pct: pct,
        barPct: barPct,
        bufferMinutes: bufferTotal,
        bufferTarget: bufferTarget,
        bufferRemaining: bufferRemaining,
        bufferOver: bufferOver,
        reviewCount: reviewLogs.length
      },
      today: {
        creditedMinutes: todayBucket.studyMinutes,
        voluntaryMinutes: todayBucket.voluntaryMinutes,
        bufferMinutes: todayBucket.bufferMinutes,
        totalMinutes: todayBucket.totalMinutes,
        tracks: todayBucket.tracks
      },
      byTrack: byTrack,
      byPeriod: byPeriod,
      byDate: byDate,
      reviewLogs: reviewLogs,
      streak: {
        current: currentStreak,
        best: bestStreak,
        activeDays: studyDateOrds.length
      },
      tasks: {
        total: totalTasks,
        done: doneTasks,
        requiredTotal: requiredTotal,
        requiredDone: requiredDone,
        byPeriod: tasksByPeriodCount,
        anytimeTotal: anytimeTotal,
        anytimeDone: anytimeDone
      },
      events: {
        total: compiled.events.length,
        done: examsDone + milestonesDone,
        examsTotal: examsTotal,
        examsDone: examsDone,
        milestonesTotal: milestonesTotal,
        milestonesDone: milestonesDone,
        nextEvent: nextEvent
      },
      nextEvent: nextEvent
    };
  }

  // Sort today's tasks per Spec 2.3 #3: uncompleted in current period or anytime; overdue -> due today -> other; required first -> due asc -> original order
  function getTodayTasks(compiled, progress, effDate) {
    var period = compiled.periodAt(effDate);
    var curPeriodId = period ? period.id : null;
    var effOrd = P.dateToOrdinal(effDate);

    var candidates = compiled.tasks.filter(function (t) {
      var st = progress.tasks[t.id];
      if (st && st.status === "done") return false;
      if (t.effectivePeriodId === null) return true;
      return curPeriodId !== null && t.effectivePeriodId === curPeriodId;
    });

    function bucketOf(t) {
      if (t.dueOrd !== null && isSafeInt(effOrd)) {
        if (t.dueOrd < effOrd) return 0; // overdue
        if (t.dueOrd === effOrd) return 1; // due today
      }
      return 2;
    }

    return candidates.sort(function (a, b) {
      var ba = bucketOf(a), bb = bucketOf(b);
      if (ba !== bb) return ba - bb;
      if (a.required !== b.required) return a.required ? -1 : 1;
      if (a.dueOrd !== null && b.dueOrd !== null && a.dueOrd !== b.dueOrd) return a.dueOrd - b.dueOrd;
      if (a.dueOrd !== null && b.dueOrd === null) return -1;
      if (a.dueOrd === null && b.dueOrd !== null) return 1;
      return a.order - b.order;
    });
  }

  function getCarryoverTasks(compiled, progress, effDate) {
    var curPeriod = compiled.periodAt(effDate);
    if (!curPeriod) return [];
    return compiled.tasks.filter(function (t) {
      var st = progress.tasks[t.id];
      if (st && st.status === "done") return false;
      if (!t.effectivePeriodId || t.effectivePeriodId === curPeriod.id) return false;
      var tp = compiled.getPeriodById(t.effectivePeriodId);
      return tp && tp.endOrd < curPeriod.startOrd;
    });
  }

  // Spec 3.5: Detect whether an in-place plan edit breaks historical progress (requires blank copy instead of silent mutation)
  function assessPlanEditImpact(oldCompiled, newPlan, progress) {
    if (!oldCompiled || oldCompiled.mode !== "generic" || !newPlan || newPlan.mode !== "generic") {
      return { safeInPlace: false, impacts: ["内置示范定义只读，无法原位修改。"] };
    }
    var impacts = [];
    var newTrackIds = Object.create(null);
    (newPlan.tracks || []).forEach(function (t) { newTrackIds[t.id] = true; });
    var newTaskIds = Object.create(null);
    (newPlan.tasks || []).forEach(function (t) { newTaskIds[t.id] = true; });
    var newEventIds = Object.create(null);
    (newPlan.events || []).forEach(function (e) { newEventIds[e.id] = true; });
    var newTopicIds = Object.create(null);
    if (newPlan.notebook && Array.isArray(newPlan.notebook.topics)) {
      newPlan.notebook.topics.forEach(function (tp) { newTopicIds[tp.id] = true; });
    }

    var logs = progress.timeLogs || [];
    var removedTrackLogs = logs.filter(function (l) { return l.kind === "study" && l.trackId && !newTrackIds[l.trackId]; }).length;
    if (removedTrackLogs > 0) impacts.push("删除了包含 " + removedTrackLogs + " 条学习记录的方向。");

    if ((newPlan.bufferMinutes || 0) === 0 && logs.some(function (l) { return l.kind === "buffer"; })) {
      impacts.push("关闭了已有记录的备用时间。");
    }

    var removedDoneTasks = 0, removedLogTasks = 0;
    Object.keys(progress.tasks || {}).forEach(function (tid) {
      if (progress.tasks[tid] && progress.tasks[tid].status === "done" && !newTaskIds[tid]) removedDoneTasks++;
    });
    logs.forEach(function (l) {
      if (l.taskId && !newTaskIds[l.taskId]) removedLogTasks++;
    });
    if (removedDoneTasks > 0) impacts.push("移除了 " + removedDoneTasks + " 项已完成任务。");
    if (removedLogTasks > 0) impacts.push("移除了被 " + removedLogTasks + " 条学习记录引用的任务。");
    if (progress.timer && progress.timer.taskId && !newTaskIds[progress.timer.taskId]) {
      impacts.push("当前计时器正在关联将被移除的任务。");
    }

    var removedEventRecs = 0;
    Object.keys(progress.events || {}).forEach(function (eid) {
      var r = progress.events[eid];
      if (!newEventIds[eid] && r && (r.completed || r.score !== null || r.elapsedMinutes !== null || r.note)) {
        removedEventRecs++;
      }
    });
    if (removedEventRecs > 0) impacts.push("移除了 " + removedEventRecs + " 项已有记录的考试或节点。");

    var removedTopicsMistakes = (progress.mistakes || []).filter(function (m) {
      return m.topicId && !newTopicIds[m.topicId];
    }).length;
    if (removedTopicsMistakes > 0) impacts.push("移除了含 " + removedTopicsMistakes + " 条错题的分类。");

    // Check if date range or rest rules alter classification of existing logs
    var valNew = P.validatePlan(newPlan);
    if (valNew.ok && valNew.plan && logs.length > 0) {
      var newComp = P.compilePlan(valNew.plan);
      var changedLogs = 0;
      logs.forEach(function (l) {
        var oldC = classifyGenericLog(l, oldCompiled);
        var newC = classifyGenericLog(l, newComp);
        if (oldC.category !== newC.category || oldC.periodId !== newC.periodId) changedLogs++;
      });
      if (changedLogs > 0) {
        impacts.push("日期范围、阶段划分或休息规则改动会影响 " + changedLogs + " 条已有学习记录的归属或统计。");
      }
    }

    return { safeInPlace: impacts.length === 0, impacts: impacts };
  }

  /* =========================================================================
   * PART 3: ISOLATED MULTI-PLAN REPOSITORIES (Disk / IndexedDB / file:// LS)
   * ========================================================================= */

  function isLoopbackHost() {
    if (!global.location) return false;
    var p = global.location.protocol;
    if (p !== "http:" && p !== "https:") return false;
    var h = global.location.hostname;
    return h === "127.0.0.1" || h === "localhost" || h === "[::1]";
  }

  function hasAndroidNative() {
    return !!(global.WinterNative && typeof global.WinterNative.getStatusJson === "function");
  }

  function computeInstancePayloadSize(expectedRevision, instance) {
    return P.utf8ByteLength(JSON.stringify({ expectedRevision: expectedRevision, instance: instance }));
  }

  function openPlansIdb() {
    return new Promise(function (resolve, reject) {
      if (!global.indexedDB) {
        reject(new Error("IDB_UNAVAILABLE"));
        return;
      }
      try {
        var req = global.indexedDB.open(IDB_NAME, IDB_VERSION);
        req.onupgradeneeded = function (e) {
          var db = e.target.result;
          if (!db.objectStoreNames.contains("instances")) {
            db.createObjectStore("instances", { keyPath: "id" });
          }
          if (!db.objectStoreNames.contains("snapshots")) {
            db.createObjectStore("snapshots", { keyPath: "id" });
          }
        };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error || new Error("IDB_OPEN_FAILED")); };
        req.onblocked = function () { reject(new Error("IDB_BLOCKED")); };
      } catch (err) {
        reject(err);
      }
    });
  }

  function summarizeInstanceMeta(inst) {
    var p = inst.plan || {};
    var isBuiltin = p.mode === "builtin";
    return {
      id: inst.id,
      title: isBuiltin ? "2027 寒假学习计划（示范副本）" : String(p.title || "未命名计划"),
      start: isBuiltin ? "2027-01-10" : String(p.start || ""),
      end: isBuiltin ? "2027-02-28" : String(p.end || ""),
      mode: String(p.mode || "generic"),
      revision: inst.revision || 1,
      createdAt: inst.createdAt || "",
      updatedAt: inst.updatedAt || "",
      damaged: false
    };
  }

  function createDiskRepo() {
    return {
      kind: "disk",
      label: "已存到电脑",
      supportsConcurrency: true,
      list: function () {
        return fetch("./api/plans", { cache: "no-store" })
          .then(function (res) {
            if (!res.ok) throw new Error("HTTP_" + res.status);
            return res.json();
          })
          .then(function (d) {
            if (!d || !d.ok) throw new Error((d && d.error) || "LIST_FAILED");
            return Array.isArray(d.items) ? d.items : [];
          });
      },
      read: function (id) {
        if (!PLAN_ID_RE.test(id)) return Promise.reject({ code: "INVALID_ID", message: "计划编号无效" });
        return fetch("./api/plans/" + id, { cache: "no-store" })
          .then(function (res) {
            return res.json().catch(function () { return null; }).then(function (d) {
              if (res.status === 404) throw { code: "NOT_FOUND", message: "未找到该计划" };
              if (res.status === 422) throw { code: "DAMAGED", message: (d && d.error) || "计划文件已损坏" };
              if (!res.ok || !d || !d.ok) throw { code: "READ_FAILED", message: (d && d.error) || "读取计划失败" };
              return d.instance;
            });
          });
      },
      create: function (instance) {
        return this.save(instance, 0, {});
      },
      save: function (instance, expectedRevision, opts) {
        var options = opts || {};
        var payloadObj = { expectedRevision: expectedRevision, instance: instance };
        if (options.savePreResetBackup) payloadObj.savePreResetBackup = true;
        var bodyStr = JSON.stringify(payloadObj);
        var byteLen = P.utf8ByteLength(bodyStr);
        if (byteLen > MAX_INSTANCE_BYTES) {
          return Promise.reject({ code: "TOO_LARGE", message: "计划记录体积超过 2 MiB 上限，请先导出备份再新建记录。" });
        }
        return fetch("./api/plans/" + instance.id, {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: bodyStr
        })
          .then(function (res) {
            return res.json().catch(function () { return null; }).then(function (d) {
              if (res.status === 409) {
                throw { code: "CONFLICT", message: (d && d.error) || "另一个窗口已保存更新", currentRevision: d ? d.currentRevision : null };
              }
              if (res.status === 413) throw { code: "TOO_LARGE", message: "保存体积超出 2 MiB 上限" };
              if (!res.ok || !d || !d.ok) {
                throw { code: "PERSIST_FAILED", message: (d && d.error) || ("保存失败（HTTP " + res.status + "）") };
              }
              return { id: d.id, revision: d.revision, byteLen: byteLen };
            });
          }, function () {
            throw { code: "NETWORK_ERROR", message: "无法连接电脑本地服务，原计划未变" };
          });
      },
      readPreReset: function (id) {
        if (!PLAN_ID_RE.test(id)) return Promise.reject({ code: "INVALID_ID", message: "计划编号无效" });
        return fetch("./api/plans/" + id + "/pre-reset", { cache: "no-store" })
          .then(function (res) {
            return res.json().catch(function () { return null; }).then(function (d) {
              if (!res.ok || !d || !d.ok) throw { code: "NOT_FOUND", message: "未找到重置前副本" };
              return d.instance;
            });
          });
      },
      dispose: function () {}
    };
  }

  function createIdbRepo(db) {
    var closed = false;
    function getDb() {
      if (!closed && db) return Promise.resolve(db);
      return openPlansIdb().then(function (d) { db = d; closed = false; return d; });
    }
    return {
      kind: "idb",
      label: hasAndroidNative() ? "仅此应用" : "仅此浏览器",
      supportsConcurrency: true,
      list: function () {
        return getDb().then(function (conn) {
          return new Promise(function (resolve, reject) {
            var tx = conn.transaction(["instances", "snapshots"], "readonly");
            var instStore = tx.objectStore("instances");
            var snapStore = tx.objectStore("snapshots");
            var reqAll = instStore.getAll();
            var reqSnaps = snapStore.getAllKeys();
            var items = [];
            var snapSet = Object.create(null);
            reqSnaps.onsuccess = function () {
              (reqSnaps.result || []).forEach(function (k) { snapSet[k] = true; });
            };
            reqAll.onsuccess = function () {
              (reqAll.result || []).forEach(function (inst) {
                if (inst && PLAN_ID_RE.test(inst.id) && inst.instanceVersion === 1 && inst.plan) {
                  var meta = summarizeInstanceMeta(inst);
                  meta.hasPreReset = !!snapSet[inst.id];
                  items.push(meta);
                } else if (inst && inst.id) {
                  items.push({ id: String(inst.id), title: "损坏的计划", start: "", end: "", mode: "unknown", revision: 0, createdAt: "", updatedAt: "", damaged: true });
                }
              });
            };
            tx.oncomplete = function () { resolve(items); };
            tx.onerror = function () { reject({ code: "READ_FAILED", message: "读取浏览器数据库失败" }); };
          });
        });
      },
      read: function (id) {
        if (!PLAN_ID_RE.test(id)) return Promise.reject({ code: "INVALID_ID", message: "计划编号无效" });
        return getDb().then(function (conn) {
          return new Promise(function (resolve, reject) {
            var tx = conn.transaction(["instances"], "readonly");
            var req = tx.objectStore("instances").get(id);
            req.onsuccess = function () {
              if (!req.result) reject({ code: "NOT_FOUND", message: "未找到该计划" });
              else resolve(req.result);
            };
            req.onerror = function () { reject({ code: "READ_FAILED", message: "读取计划失败" }); };
          });
        });
      },
      create: function (instance) {
        return this.save(instance, 0, {});
      },
      save: function (instance, expectedRevision, opts) {
        var options = opts || {};
        var byteLen = computeInstancePayloadSize(expectedRevision, instance);
        if (byteLen > MAX_INSTANCE_BYTES) {
          return Promise.reject({ code: "TOO_LARGE", message: "计划记录体积超过 2 MiB 上限，请先导出备份再新建记录。" });
        }
        return getDb().then(function (conn) {
          return new Promise(function (resolve, reject) {
            var stores = options.savePreResetBackup ? ["instances", "snapshots"] : ["instances"];
            var tx = conn.transaction(stores, "readwrite");
            var storeObj = tx.objectStore("instances");
            var getReq = storeObj.get(instance.id);
            var txErr = null;
            getReq.onsuccess = function () {
              var cur = getReq.result;
              if (expectedRevision === 0) {
                if (cur) { txErr = { code: "CONFLICT", message: "计划实例已存在" }; tx.abort(); return; }
              } else {
                if (!cur) { txErr = { code: "CONFLICT", message: "计划已被移除，无法保存" }; tx.abort(); return; }
                if (cur.revision !== expectedRevision) {
                  txErr = { code: "CONFLICT", message: "另一个窗口已保存更新", currentRevision: cur.revision };
                  tx.abort();
                  return;
                }
                if (options.savePreResetBackup) {
                  tx.objectStore("snapshots").put({ id: instance.id, savedAt: new Date().toISOString(), instance: cur });
                }
              }
              storeObj.put(instance);
            };
            tx.oncomplete = function () {
              resolve({ id: instance.id, revision: instance.revision, byteLen: byteLen });
            };
            tx.onabort = function () {
              reject(txErr || { code: "PERSIST_FAILED", message: "浏览器保存被中止（可能空间不足）" });
            };
            tx.onerror = function () {
              var name = tx.error && tx.error.name;
              reject(txErr || {
                code: name === "QuotaExceededError" ? "QUOTA_EXCEEDED" : "PERSIST_FAILED",
                message: name === "QuotaExceededError" ? "浏览器存储空间已满，请先导出备份" : "浏览器保存失败"
              });
            };
          });
        });
      },
      readPreReset: function (id) {
        return getDb().then(function (conn) {
          return new Promise(function (resolve, reject) {
            var tx = conn.transaction(["snapshots"], "readonly");
            var req = tx.objectStore("snapshots").get(id);
            req.onsuccess = function () {
              if (!req.result || !req.result.instance) reject({ code: "NOT_FOUND", message: "未找到重置前副本" });
              else resolve(req.result.instance);
            };
            req.onerror = function () { reject({ code: "READ_FAILED", message: "读取重置前副本失败" }); };
          });
        });
      },
      dispose: function () {
        if (db && !closed) { try { db.close(); } catch (e) {} closed = true; }
      }
    };
  }

  function createLocalStoragePlanRepo() {
    var hasWebLocks = !!(global.navigator && global.navigator.locks && typeof global.navigator.locks.request === "function");

    function withInstanceLock(id, fn) {
      if (hasWebLocks) {
        return global.navigator.locks.request("winter2027_plan_lock_" + id, fn);
      }
      return Promise.resolve().then(fn);
    }

    return {
      kind: "localStorage",
      label: "仅此浏览器（本地文件）",
      supportsConcurrency: hasWebLocks,
      isFileFallback: true,
      list: function () {
        var items = [];
        try {
          for (var i = 0; i < global.localStorage.length; i++) {
            var k = global.localStorage.key(i);
            if (!k || k.indexOf(LS_PLAN_PREFIX) !== 0) continue;
            var id = k.slice(LS_PLAN_PREFIX.length);
            if (!PLAN_ID_RE.test(id)) continue;
            try {
              var inst = JSON.parse(global.localStorage.getItem(k));
              if (inst && inst.instanceVersion === 1 && inst.id === id && inst.plan) {
                var meta = summarizeInstanceMeta(inst);
                meta.hasPreReset = !!global.localStorage.getItem(LS_PRERESET_PREFIX + id);
                items.push(meta);
              } else {
                items.push({ id: id, title: "损坏的计划", start: "", end: "", mode: "unknown", revision: 0, createdAt: "", updatedAt: "", damaged: true });
              }
            } catch (e) {
              items.push({ id: id, title: "损坏的计划", start: "", end: "", mode: "unknown", revision: 0, createdAt: "", updatedAt: "", damaged: true });
            }
          }
          return Promise.resolve(items);
        } catch (err) {
          return Promise.reject({ code: "READ_FAILED", message: "无法读取浏览器存储" });
        }
      },
      read: function (id) {
        if (!PLAN_ID_RE.test(id)) return Promise.reject({ code: "INVALID_ID", message: "计划编号无效" });
        try {
          var raw = global.localStorage.getItem(LS_PLAN_PREFIX + id);
          if (!raw) return Promise.reject({ code: "NOT_FOUND", message: "未找到该计划" });
          var inst = JSON.parse(raw);
          if (!inst || inst.instanceVersion !== 1 || inst.id !== id || !inst.plan) {
            return Promise.reject({ code: "DAMAGED", message: "计划数据已损坏" });
          }
          return Promise.resolve(inst);
        } catch (e) {
          return Promise.reject({ code: "DAMAGED", message: "计划数据无法解析" });
        }
      },
      create: function (instance) {
        return this.save(instance, 0, {});
      },
      save: function (instance, expectedRevision, opts) {
        var options = opts || {};
        var byteLen = computeInstancePayloadSize(expectedRevision, instance);
        if (byteLen > MAX_INSTANCE_BYTES) {
          return Promise.reject({ code: "TOO_LARGE", message: "计划记录体积超过 2 MiB 上限" });
        }
        return withInstanceLock(instance.id, function () {
          var key = LS_PLAN_PREFIX + instance.id;
          var rawCur = global.localStorage.getItem(key);
          if (expectedRevision === 0) {
            if (rawCur !== null) throw { code: "CONFLICT", message: "计划实例已存在" };
          } else {
            if (rawCur === null) throw { code: "CONFLICT", message: "计划不存在" };
            var cur = JSON.parse(rawCur);
            if (!cur || cur.revision !== expectedRevision) {
              throw { code: "CONFLICT", message: "另一个窗口已保存更新", currentRevision: cur ? cur.revision : null };
            }
            if (options.savePreResetBackup) {
              try {
                global.localStorage.setItem(LS_PRERESET_PREFIX + instance.id, rawCur);
              } catch (e) {
                throw { code: "BACKUP_FAILED", message: "无法写入重置前备份（空间不足），已中止清空" };
              }
            }
          }
          try {
            global.localStorage.setItem(key, JSON.stringify(instance));
          } catch (e) {
            throw { code: "QUOTA_EXCEEDED", message: "浏览器存储空间不足，请先导出备份" };
          }
          return { id: instance.id, revision: instance.revision, byteLen: byteLen };
        });
      },
      readPreReset: function (id) {
        try {
          var raw = global.localStorage.getItem(LS_PRERESET_PREFIX + id);
          if (!raw) return Promise.reject({ code: "NOT_FOUND", message: "未找到重置前副本" });
          return Promise.resolve(JSON.parse(raw));
        } catch (e) {
          return Promise.reject({ code: "DAMAGED", message: "重置前副本损坏" });
        }
      },
      dispose: function () {}
    };
  }

  function createMemoryOnlyRepo() {
    return {
      kind: "memory",
      label: "没有保存",
      supportsConcurrency: false,
      readOnlyUnavailable: true,
      list: function () { return Promise.resolve([]); },
      read: function () { return Promise.reject({ code: "UNAVAILABLE", message: "当前环境无法持久化保存" }); },
      create: function () { return Promise.reject({ code: "UNAVAILABLE", message: "此环境无法保存进度，请导出纯模板" }); },
      save: function () { return Promise.reject({ code: "UNAVAILABLE", message: "此环境无法保存进度" }); },
      readPreReset: function () { return Promise.reject({ code: "UNAVAILABLE", message: "无重置前备份" }); },
      dispose: function () {}
    };
  }

  /* =========================================================================
   * PART 4: READ-ONLY STARTUP PROBE & RESOLUTION (Spec 3.4)
   * ========================================================================= */

  function readLocalStorageSafe(key) {
    try {
      return { ok: true, value: global.localStorage.getItem(key) };
    } catch (e) {
      return { ok: false, value: null, error: e };
    }
  }

  function probeStorage() {
    var result = {
      host: {
        kind: "idb",
        isLoopback: isLoopbackHost(),
        isFile: !!(global.location && global.location.protocol === "file:"),
        isAndroid: hasAndroidNative(),
        diskAvailable: false,
        plansApiVersion: 0,
        legacyBackendOutdated: false,
        storageUnavailable: false,
        repo: null
      },
      legacy: {
        status: "absent", // "absent" | "present" | "conflict" | "invalid" | "unavailable"
        localStatus: "absent",
        diskStatus: "absent",
        localRawText: null,
        diskRawText: null,
        diskRevision: "",
        localRawObj: null,
        diskRawObj: null,
        effectiveRawObj: null,
        effectiveSource: null, // "disk" | "local"
        originInfo: null,
        error: ""
      },
      plans: {
        status: "ok", // "ok" | "unavailable" | "error"
        items: [],
        error: ""
      },
      activePointer: ""
    };

    // 1. Read active pointer & legacy localStorage (strictly read-only!)
    var ptrRead = readLocalStorageSafe(ACTIVE_PLAN_KEY);
    if (ptrRead.ok && typeof ptrRead.value === "string") result.activePointer = ptrRead.value.trim();

    var lsRead = readLocalStorageSafe(LEGACY_STORAGE_KEY);
    if (!lsRead.ok) {
      result.legacy.localStatus = "unavailable";
    } else if (lsRead.value !== null && lsRead.value !== "") {
      result.legacy.localRawText = lsRead.value;
      try {
        var parsedLs = JSON.parse(lsRead.value);
        if (isPlainObject(parsedLs) && isPlainObject(parsedLs.tasks) && isPlainObject(parsedLs.exams)) {
          result.legacy.localRawObj = parsedLs;
          result.legacy.localStatus = "present";
        } else {
          result.legacy.localStatus = "invalid";
          result.legacy.error = "浏览器中的旧存档结构损坏";
        }
      } catch (e) {
        result.legacy.localStatus = "invalid";
        result.legacy.error = "浏览器中的旧存档 JSON 无法解析";
      }
    }

    // 2. Host capability detection (single decision at boot)
    var detectHostPromise;
    if (result.host.isLoopback && !result.host.isAndroid) {
      detectHostPromise = fetch("./api/health", { cache: "no-store" })
        .then(function (res) { return res.ok ? res.json() : null; })
        .then(function (h) {
          if (h && h.ok === true && h.app === "winter-2027-workbench") {
            result.host.diskAvailable = true;
            result.host.plansApiVersion = Number(h.plansApi) || 0;
            result.host.kind = "disk";
            if (result.host.plansApiVersion >= 1) {
              result.host.repo = createDiskRepo();
            } else {
              result.host.legacyBackendOutdated = true;
              result.host.repo = createMemoryOnlyRepo();
            }
            return fetch("./api/state", { cache: "no-store" })
              .then(function (sr) { return sr.ok ? sr.text() : Promise.reject(new Error("state read err")); })
              .then(function (txt) {
                var env = JSON.parse(txt);
                result.legacy.diskRevision = (env && typeof env.diskRevision === "string") ? env.diskRevision : "";
                if (env && env.exists && isPlainObject(env.state)) {
                  if (isPlainObject(env.state.tasks) && isPlainObject(env.state.exams)) {
                    result.legacy.diskRawObj = env.state;
                    result.legacy.diskRawText = JSON.stringify(env.state);
                    result.legacy.diskStatus = "present";
                  } else {
                    result.legacy.diskStatus = "invalid";
                    result.legacy.diskRawText = JSON.stringify(env.state);
                    result.legacy.error = "电脑磁盘上的旧存档结构损坏";
                  }
                } else {
                  result.legacy.diskStatus = "absent";
                }
              })
              .catch(function () {
                result.legacy.diskStatus = "invalid";
                result.legacy.error = "无法读取或解析电脑磁盘上的 data/state.json";
              });
          }
          return null;
        })
        .catch(function () { return null; });
    } else {
      detectHostPromise = Promise.resolve(null);
    }

    return detectHostPromise.then(function () {
      // Non-disk host: pick IndexedDB or (for file:// first-time unavailable) localStorage
      if (!result.host.diskAvailable) {
        var rememberedBackend = readLocalStorageSafe(PLAN_BACKEND_KEY).value || "";
        if (result.host.isFile && rememberedBackend === "localStorage") {
          result.host.kind = "localStorage";
          result.host.repo = createLocalStoragePlanRepo();
          return;
        }
        return openPlansIdb()
          .then(function (db) {
            result.host.kind = "idb";
            result.host.repo = createIdbRepo(db);
            if (result.host.isFile && !rememberedBackend) {
              try { global.localStorage.setItem(PLAN_BACKEND_KEY, "idb"); } catch (e) {}
            }
          })
          .catch(function () {
            if (result.host.isFile && !rememberedBackend && lsRead.ok) {
              try { global.localStorage.setItem(PLAN_BACKEND_KEY, "localStorage"); } catch (e) {}
              result.host.kind = "localStorage";
              result.host.repo = createLocalStoragePlanRepo();
            } else if (rememberedBackend === "idb") {
              // Spec 3.3: Never silently create a fresh empty store if IDB was previously used!
              result.host.kind = "idb";
              result.host.storageUnavailable = true;
              result.host.repo = createMemoryOnlyRepo();
              result.plans.status = "unavailable";
              result.plans.error = "浏览器本地计划库打开失败，已进入保护状态，未创建空库。";
            } else {
              result.host.kind = "memory";
              result.host.storageUnavailable = true;
              result.host.repo = createMemoryOnlyRepo();
              result.plans.status = "unavailable";
              result.plans.error = "此环境无法保存进度，仅可预览或导出纯模板。";
            }
          });
      }
    }).then(function () {
      // 3. Reconcile legacy local vs disk strictly READ-ONLY (Spec 3.4 #2-#4)
      var lsSt = result.legacy.localStatus;
      var dkSt = result.legacy.diskStatus;

      if (dkSt === "invalid" || lsSt === "invalid") {
        result.legacy.status = "invalid";
      } else if (dkSt === "present" && lsSt === "present") {
        var dkHas = hasAnyLegacyData(result.legacy.diskRawObj);
        var lsHas = hasAnyLegacyData(result.legacy.localRawObj);
        if (areLegacyStatesLearningEqual(result.legacy.diskRawObj, result.legacy.localRawObj)) {
          result.legacy.status = "present";
          result.legacy.effectiveRawObj = result.legacy.diskRawObj;
          result.legacy.effectiveSource = "disk";
        } else if (dkHas && !lsHas) {
          result.legacy.status = "present";
          result.legacy.effectiveRawObj = result.legacy.diskRawObj;
          result.legacy.effectiveSource = "disk";
        } else if (!dkHas && lsHas) {
          result.legacy.status = "present";
          result.legacy.effectiveRawObj = result.legacy.localRawObj;
          result.legacy.effectiveSource = "local";
        } else {
          // Both have meaningful learning data and differ -> explicit user conflict choice!
          result.legacy.status = "conflict";
        }
      } else if (dkSt === "present") {
        result.legacy.status = "present";
        result.legacy.effectiveRawObj = result.legacy.diskRawObj;
        result.legacy.effectiveSource = "disk";
      } else if (lsSt === "present") {
        result.legacy.status = "present";
        result.legacy.effectiveRawObj = result.legacy.localRawObj;
        result.legacy.effectiveSource = "local";
      } else if (lsSt === "unavailable" && !result.host.diskAvailable) {
        result.legacy.status = "unavailable";
      } else {
        result.legacy.status = "absent";
      }

      if (result.legacy.effectiveRawObj) {
        result.legacy.originInfo = inspectLegacyOrigin(result.legacy.effectiveRawObj);
      }

      // 4. List new plan instances (read-only)
      if (result.plans.status === "ok" && result.host.repo && !result.host.repo.readOnlyUnavailable) {
        return result.host.repo.list()
          .then(function (items) {
            result.plans.items = items || [];
          })
          .catch(function (err) {
            result.plans.status = "error";
            result.plans.error = (err && err.message) || "读取计划列表失败";
          });
      }
    }).then(function () {
      return result;
    });
  }

  // Spec 3.4 #5: Pure resolution order without auto-creating any save
  function resolveActive(probe, urlIntent) {
    var intent = urlIntent || {};
    var validPlans = (probe.plans.items || []).filter(function (x) { return !x.damaged; });
    var hasLegacy = probe.legacy.status === "present";
    var legacyBlocked = probe.legacy.status === "conflict" || probe.legacy.status === "invalid";

    if (legacyBlocked) {
      return { action: "legacy_recovery", reason: probe.legacy.status };
    }
    if (hasLegacy && probe.legacy.originInfo && (probe.legacy.originInfo.status === "ambiguous" || probe.legacy.originInfo.status === "unknown_keys")) {
      return { action: "legacy_origin", originInfo: probe.legacy.originInfo };
    }

    // URL intent ?plan=route-b-140h -> open legacy if present, else read-only demo preview
    if (intent.plan === "route-b-140h") {
      if (hasLegacy) return { action: "open", id: "legacy" };
      return { action: "preview_builtin", templateId: "route-b-140h" };
    }

    // 1. Valid last active pointer
    var ptr = probe.activePointer;
    if (ptr === "legacy" && hasLegacy) {
      return { action: "open", id: "legacy" };
    }
    if (ptr && PLAN_ID_RE.test(ptr)) {
      var found = validPlans.find(function (p) { return p.id === ptr; });
      if (found) return { action: "open", id: found.id };
    }

    // 2. Existing legacy archive
    if (hasLegacy) {
      return { action: "open", id: "legacy" };
    }

    // 3. Single valid new plan -> open it; multiple -> show picker
    if (validPlans.length === 1) {
      return { action: "open", id: validPlans[0].id };
    }
    if (validPlans.length > 1) {
      return { action: "picker" };
    }

    // 4. Damaged items exist even if 0 valid -> show picker with recovery info
    if ((probe.plans.items || []).length > 0) {
      return { action: "picker" };
    }

    // 5. Completely fresh -> zero-threshold onboarding input screen
    return { action: "onboarding" };
  }

  /* =========================================================================
   * PART 5: ISOLATED STORE CLASSES (LegacyStore + InstanceStore)
   * ========================================================================= */

  function LegacyStore(options) {
    var opts = options || {};
    this.id = "legacy";
    this.isLegacy = true;
    this.definition = getRouteBDef(opts.definition);
    this.state = opts.initialState
      ? normalizeRouteB(opts.initialState, this.definition)
      : createDefaultRouteBState(this.definition);
    this.listeners = [];
    this.statusListeners = [];
    this.syncMode = opts.diskAvailable ? "disk" : "localStorage";
    this.diskRevision = opts.diskRevision || "";
    this.dirty = false;
    this.saveError = "";
    this.localSaveOk = true;
    this.lastPreOpBackupOk = true;
    this.lastSavedDiskAt = opts.diskAvailable ? (this.state.updatedAt || null) : null;
    this._syncTimer = null;
    this._saveQueue = Promise.resolve(true);
    this._disposed = false;
    this._conflictDetected = false;

    // Preserve local UI selection when loading from disk without triggering disk write
    if (opts.localUiState) {
      if (typeof opts.localUiState.activeView === "string") this.state.activeView = opts.localUiState.activeView;
      if (typeof opts.localUiState.selectedDate === "string" && (opts.localUiState.selectedDate === "" || isValidIsoDate(opts.localUiState.selectedDate))) {
        this.state.selectedDate = opts.localUiState.selectedDate;
      }
    }
  }

  LegacyStore.prototype._saveLocal = function () {
    if (this._disposed) return false;
    try {
      global.localStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify(this.state));
      this.localSaveOk = true;
      return true;
    } catch (e) {
      this.localSaveOk = false;
      this.saveError = "浏览器没能保存，请先导出备份";
      this._emitStatus();
      return false;
    }
  };

  LegacyStore.prototype._emitStatus = function () {
    if (this._disposed) return;
    var self = this;
    this.statusListeners.slice().forEach(function (fn) { fn(self); });
  };

  LegacyStore.prototype.subscribeStatus = function (fn) {
    this.statusListeners.push(fn);
    var self = this;
    return function () {
      self.statusListeners = self.statusListeners.filter(function (f) { return f !== fn; });
    };
  };

  LegacyStore.prototype.subscribe = function (fn) {
    this.listeners.push(fn);
    var self = this;
    return function () {
      self.listeners = self.listeners.filter(function (f) { return f !== fn; });
    };
  };

  LegacyStore.prototype.emit = function () {
    if (this._disposed) return;
    var st = this.state;
    this.listeners.slice().forEach(function (fn) { fn(st); });
  };

  LegacyStore.prototype._scheduleDiskSync = function () {
    if (this._disposed || (this.syncMode !== "disk" && this.syncMode !== "error")) return;
    var self = this;
    if (this._syncTimer) clearTimeout(this._syncTimer);
    this._syncTimer = setTimeout(function () {
      self._syncTimer = null;
      self._pushDiskNow();
    }, 280);
  };

  LegacyStore.prototype._pushDiskNow = function () {
    var self = this;
    if (this._syncTimer) { clearTimeout(this._syncTimer); this._syncTimer = null; }
    if (!isLoopbackHost() || hasAndroidNative()) return Promise.resolve(false);
    if (this.syncMode !== "disk" && this.syncMode !== "error") return Promise.resolve(false);

    var snapshotStr = JSON.stringify(this.state);
    this._saveQueue = this._saveQueue.then(function () {
      var headers = { "Content-Type": "application/json; charset=utf-8" };
      if (self.diskRevision) headers["X-Expected-State-Rev"] = self.diskRevision;
      return fetch("./api/state", {
        method: "POST",
        headers: headers,
        body: snapshotStr
      })
        .then(function (res) {
          return res.json().catch(function () { return null; }).then(function (d) {
            if (res.status === 409) {
              self._conflictDetected = true;
              self.syncMode = "error";
              self.dirty = true;
              self.saveError = "另一个窗口已更新原版存档，请先导出备份或重新加载";
              self._emitStatus();
              return false;
            }
            if (!res.ok) throw new Error("HTTP " + res.status);
            if (d && typeof d.diskRevision === "string") self.diskRevision = d.diskRevision;
            self._conflictDetected = false;
            self.syncMode = "disk";
            self.dirty = false;
            self.saveError = "";
            self.lastSavedDiskAt = new Date().toISOString();
            self._emitStatus();
            return true;
          });
        })
        .catch(function () {
          self.syncMode = "error";
          self.dirty = true;
          self.saveError = self.localSaveOk ? "电脑保存失败，请重试" : "电脑和浏览器都没能保存，请先导出备份";
          self._emitStatus();
          return false;
        });
    });
    return this._saveQueue;
  };

  LegacyStore.prototype.flushNow = function () {
    if (!this.dirty) return this._saveQueue;
    if (this.syncMode === "disk" || this.syncMode === "error") return this._pushDiskNow();
    return Promise.resolve(this.localSaveOk);
  };

  LegacyStore.prototype.retryDiskSync = function () {
    if (isLoopbackHost() && !hasAndroidNative()) {
      this.syncMode = "disk";
      return this._pushDiskNow();
    }
    return Promise.resolve(false);
  };

  LegacyStore.prototype.flushOnUnload = function () {
    if (this._disposed || !this.dirty || (this.syncMode !== "disk" && this.syncMode !== "error")) return;
    if (this._syncTimer) { clearTimeout(this._syncTimer); this._syncTimer = null; }
    try {
      var body = JSON.stringify(this.state);
      if (typeof navigator !== "undefined" && navigator.sendBeacon) {
        navigator.sendBeacon("./api/state", new Blob([body], { type: "application/json; charset=utf-8" }));
      } else {
        fetch("./api/state", { method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" }, body: body, keepalive: true }).catch(function () {});
      }
    } catch (e) {}
  };

  LegacyStore.prototype.mutate = function (mutator) {
    if (this._disposed) return;
    mutator(this.state);
    this.state.updatedAt = new Date().toISOString();
    this.dirty = true;
    this._saveLocal();
    this._scheduleDiskSync();
    this.emit();
    this._emitStatus();
  };

  LegacyStore.prototype.uiMutate = function (mutator) {
    if (this._disposed) return;
    mutator(this.state);
    // Spec 3.4 #7: Only write localStorage UI state if legacy archive already exists on this browser, never overwrite disk
    if (this.syncMode !== "disk" || readLocalStorageSafe(LEGACY_STORAGE_KEY).value !== null) {
      this._saveLocal();
    }
    this.emit();
  };

  LegacyStore.prototype.exportJson = function () {
    return JSON.stringify({
      exportedAt: new Date().toISOString(),
      app: "winter-2027-workbench",
      schemaVersion: SCHEMA_VERSION,
      planVersion: this.definition.meta.version,
      state: this.state
    }, null, 2);
  };

  LegacyStore.prototype.parseImportPreview = function (rawText) {
    var parsed;
    try { parsed = JSON.parse(rawText); } catch (e) { throw new Error("文件格式不对，请选本工具导出的备份"); }
    if (!isPlainObject(parsed)) throw new Error("文件格式不对，请选本工具导出的备份");
    if (parsed.kind === "study-plan") throw new Error("这是计划模板，请用「新建计划」打开");
    if (parsed.kind === "study-backup") throw new Error("这是通用计划的个人备份，请在计划管理中恢复");
    if (parsed.app && parsed.app !== "winter-2027-workbench") throw new Error("这不是本工具的备份");
    var incoming = parsed.state && isPlainObject(parsed.state) ? parsed.state : parsed;
    if (!isPlainObject(incoming) || !isPlainObject(incoming.tasks) || !isPlainObject(incoming.exams)) {
      throw new Error("备份缺少任务或模考记录");
    }
    var normalized = normalizeRouteB(incoming, this.definition);
    var m = computeMetrics(normalized, this.definition);
    return {
      planVersion: parsed.planVersion || "未识别版本，请核对预览",
      exportedAt: parsed.exportedAt || normalized.updatedAt || "",
      hadForceOpen: incoming.fuseOverride === "force_open",
      logsCount: normalized.timeLogs.length,
      mistakesCount: normalized.mistakes.length,
      committedLogged: m.committedLogged,
      doneTasks: m.doneTasks,
      normalizedState: normalized
    };
  };

  LegacyStore.prototype.applyImportedState = function (normalizedState) {
    var prevBackup = this.exportJson();
    this.lastPreOpBackupOk = false;
    try { global.localStorage.setItem(LEGACY_STORAGE_KEY + "_pre_import_bak", prevBackup); this.lastPreOpBackupOk = true; } catch (e) {}
    this.state = normalizeRouteB(normalizedState, this.definition);
    this.state.updatedAt = new Date().toISOString();
    this.dirty = true;
    this._saveLocal();
    this.emit();
    return this.syncMode === "disk" || this.syncMode === "error" ? this._pushDiskNow() : Promise.resolve(this.localSaveOk);
  };

  LegacyStore.prototype.resetAll = function () {
    var prevBackup = this.exportJson();
    this.lastPreOpBackupOk = false;
    try { global.localStorage.setItem(LEGACY_STORAGE_KEY + "_pre_reset_bak", prevBackup); this.lastPreOpBackupOk = true; } catch (e) {}
    // Preserve feishuSync metadata snapshot per Spec 3.5 so user is reminded cloud pull may restore records
    var prevSync = this.state.feishuSync;
    this.state = createDefaultRouteBState(this.definition);
    if (prevSync && (prevSync.lastPullAt || prevSync.lastPushAt)) {
      this.state.feishuSync.lastPullAt = prevSync.lastPullAt || "";
      this.state.feishuSync.lastPushAt = prevSync.lastPushAt || "";
    }
    this.dirty = true;
    this._saveLocal();
    this.emit();
    return this.syncMode === "disk" || this.syncMode === "error" ? this._pushDiskNow() : Promise.resolve(this.localSaveOk);
  };

  LegacyStore.prototype.dispose = function () {
    if (this._syncTimer) { clearTimeout(this._syncTimer); this._syncTimer = null; }
    this._disposed = true;
    this.listeners = [];
    this.statusListeners = [];
  };

  /* ---------- Isolated Multi-Plan InstanceStore (Generic & Built-in Demo Copies) ---------- */

  function InstanceStore(options) {
    var opts = options || {};
    this.id = opts.instance.id;
    this.isLegacy = false;
    this.repo = opts.repo;
    this.compiled = opts.compiled;
    this.instance = opts.instance;
    this.state = opts.instance.progress; // Generic progress v1 OR Route B state v2 for demo copies
    this.orphans = opts.orphans || [];
    this.listeners = [];
    this.statusListeners = [];
    this.syncMode = opts.repo.kind; // "disk" | "idb" | "localStorage" | "memory"
    this.dirty = false;
    this.saveError = "";
    this.lastConflict = null;
    this.sizeWarning = false;
    this.lastSavedAt = opts.instance.updatedAt || null;
    this._syncTimer = null;
    this._saveQueue = Promise.resolve(true);
    this._disposed = false;
  }

  InstanceStore.prototype._emitStatus = function () {
    if (this._disposed) return;
    var self = this;
    this.statusListeners.slice().forEach(function (fn) { fn(self); });
  };

  InstanceStore.prototype.subscribeStatus = function (fn) {
    this.statusListeners.push(fn);
    var self = this;
    return function () {
      self.statusListeners = self.statusListeners.filter(function (f) { return f !== fn; });
    };
  };

  InstanceStore.prototype.subscribe = function (fn) {
    this.listeners.push(fn);
    var self = this;
    return function () {
      self.listeners = self.listeners.filter(function (f) { return f !== fn; });
    };
  };

  InstanceStore.prototype.emit = function () {
    if (this._disposed) return;
    var st = this.state;
    this.listeners.slice().forEach(function (fn) { fn(st); });
  };

  InstanceStore.prototype._scheduleSave = function () {
    if (this._disposed || this.repo.readOnlyUnavailable) return;
    var self = this;
    if (this._syncTimer) clearTimeout(this._syncTimer);
    this._syncTimer = setTimeout(function () {
      self._syncTimer = null;
      self._persistNow();
    }, 280);
  };

  InstanceStore.prototype._persistNow = function (opts) {
    var self = this;
    var options = opts || {};
    if (this._syncTimer) { clearTimeout(this._syncTimer); this._syncTimer = null; }
    if (this.repo.readOnlyUnavailable) {
      this.saveError = "此环境无法保存进度";
      this._emitStatus();
      return Promise.resolve({ ok: false, code: "UNAVAILABLE", message: this.saveError });
    }

    this._saveQueue = this._saveQueue.then(function () {
      var expectedRev = self.instance.revision;
      var nextInstance = {
        instanceVersion: 1,
        id: self.instance.id,
        revision: expectedRev + 1,
        createdAt: self.instance.createdAt,
        updatedAt: self.instance.updatedAt,
        plan: self.instance.plan,
        progress: JSON.parse(JSON.stringify(self.state))
      };

      return self.repo.save(nextInstance, expectedRev, options)
        .then(function (res) {
          self.instance.revision = res.revision;
          self.instance.updatedAt = nextInstance.updatedAt;
          self.dirty = false;
          self.saveError = "";
          self.lastConflict = null;
          self.sizeWarning = (res.byteLen || 0) >= WARN_INSTANCE_BYTES;
          self.lastSavedAt = new Date().toISOString();
          self._emitStatus();
          broadcastPlanChanged(self.id, res.revision);
          return { ok: true, id: res.id, revision: res.revision };
        })
        .catch(function (err) {
          var code = (err && err.code) || "PERSIST_FAILED";
          self.dirty = true;
          self.saveError = (err && err.message) || "保存失败，请重试或导出备份";
          if (code === "CONFLICT") self.lastConflict = err;
          self._emitStatus();
          return { ok: false, code: code, message: self.saveError, currentRevision: err && err.currentRevision };
        });
    });

    return this._saveQueue;
  };

  InstanceStore.prototype.flushNow = function () {
    if (!this.dirty) return this._saveQueue;
    return this._persistNow();
  };

  InstanceStore.prototype.retrySave = function () {
    return this._persistNow();
  };

  InstanceStore.prototype.flushOnUnload = function () {
    // Spec 3.4: Never sendBeacon generic progress to /api/state!
    if (this._disposed || !this.dirty) return;
    if (this._syncTimer) { clearTimeout(this._syncTimer); this._syncTimer = null; }
    if (this.repo.kind === "disk") {
      try {
        var nextInstance = {
          instanceVersion: 1,
          id: this.instance.id,
          revision: this.instance.revision + 1,
          createdAt: this.instance.createdAt,
          updatedAt: this.instance.updatedAt,
          plan: this.instance.plan,
          progress: this.state
        };
        fetch("./api/plans/" + this.instance.id, {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({ expectedRevision: this.instance.revision, instance: nextInstance }),
          keepalive: true
        }).catch(function () {});
      } catch (e) {}
    } else if (this.repo.kind === "localStorage") {
      this._persistNow();
    }
  };

  InstanceStore.prototype.mutate = function (mutator) {
    if (this._disposed) return;
    mutator(this.state);
    this.instance.updatedAt = new Date().toISOString();
    if (this.compiled.mode === "builtin") this.state.updatedAt = this.instance.updatedAt;
    this.dirty = true;
    this._scheduleSave();
    this.emit();
    this._emitStatus();
  };

  InstanceStore.prototype.uiMutate = function (mutator) {
    if (this._disposed) return;
    mutator(this.state);
    this.emit();
  };

  InstanceStore.prototype.updatePlanDefinition = function (newValidatedPlan, newCompiled) {
    this.instance.plan = newValidatedPlan;
    this.compiled = newCompiled;
    this.instance.updatedAt = new Date().toISOString();
    this.dirty = true;
    this.emit();
    return this._persistNow();
  };

  InstanceStore.prototype.exportBackupJson = function () {
    // Export running timer as paused snapshot without altering live timer!
    var progressCopy = JSON.parse(JSON.stringify(this.state));
    if (progressCopy.timer && progressCopy.timer.running && progressCopy.timer.startedAt) {
      var delta = Math.max(0, Math.floor((Date.now() - progressCopy.timer.startedAt) / 1000));
      progressCopy.timer.accumulatedSec = (Number(progressCopy.timer.accumulatedSec) || 0) + delta;
      progressCopy.timer.running = false;
      progressCopy.timer.startedAt = null;
    }
    return JSON.stringify({
      kind: "study-backup",
      backupVersion: 1,
      exportedAt: new Date().toISOString(),
      plan: this.instance.plan,
      progress: progressCopy
    }, null, 2);
  };

  InstanceStore.prototype.resetProgress = function () {
    var fresh = this.compiled.mode === "builtin"
      ? createDefaultRouteBState(this.compiled.definition)
      : createGenericProgress(this.compiled);
    this.state = fresh;
    this.instance.progress = fresh;
    this.instance.updatedAt = new Date().toISOString();
    this.orphans = [];
    this.dirty = true;
    this.emit();
    return this._persistNow({ savePreResetBackup: true });
  };

  InstanceStore.prototype.dispose = function () {
    if (this._syncTimer) { clearTimeout(this._syncTimer); this._syncTimer = null; }
    this._disposed = true;
    this.listeners = [];
    this.statusListeners = [];
  };

  /* ---------- Cross-Tab BroadcastChannel Hint (Spec 3.4 #6) ---------- */

  var planChannel = null;
  try {
    if (typeof global.BroadcastChannel === "function") {
      planChannel = new global.BroadcastChannel("winter2027_plans_sync_v1");
    }
  } catch (e) {}

  function broadcastPlanChanged(id, revision) {
    if (!planChannel) return;
    try { planChannel.postMessage({ type: "plan_saved", id: id, revision: revision, ts: Date.now() }); } catch (e) {}
  }

  function onExternalPlanChanged(cb) {
    if (!planChannel) return function () {};
    var handler = function (ev) {
      if (ev && ev.data && ev.data.type === "plan_saved") cb(ev.data);
    };
    planChannel.addEventListener("message", handler);
    return function () { planChannel.removeEventListener("message", handler); };
  }

  /* ---------- File Classifier & New Instance Builder (Spec 3.5) ---------- */

  function classifyBackupFile(rawText) {
    var parsed;
    try { parsed = JSON.parse(rawText); } catch (e) {
      return { ok: false, kind: "invalid", error: "文件格式不对，不是合法的 JSON 文件。" };
    }
    if (!isPlainObject(parsed)) {
      return { ok: false, kind: "invalid", error: "文件顶层必须是 JSON 对象。" };
    }
    if (parsed.kind === "study-plan") {
      return { ok: false, kind: "template", error: "这是计划模板，请用「新建计划」打开。" };
    }
    if (parsed.kind === "study-backup") {
      if (parsed.backupVersion !== 1) {
        return { ok: false, kind: "newer_backup", error: "这份备份来自更新版本，请更新工作台后再恢复。" };
      }
      var val = P.validatePlan(parsed.plan);
      if (!val.ok || !val.plan) {
        return { ok: false, kind: "invalid", error: "备份中的计划定义无效或已损坏。" };
      }
      var compiled = P.compilePlan(val.plan);
      if (compiled.mode === "builtin") {
        var normB = normalizeRouteB(parsed.progress, compiled.definition);
        var mb = computeMetrics(normB, compiled.definition);
        return {
          ok: true,
          kind: "study-backup",
          mode: "builtin",
          exportedAt: parsed.exportedAt || "",
          plan: val.plan,
          compiled: compiled,
          progress: normB,
          summary: { title: compiled.title, logsCount: normB.timeLogs.length, doneTasks: mb.doneTasks, totalTasks: mb.totalTasks }
        };
      }
      var progRes = readGenericProgress(parsed.progress, compiled);
      if (!progRes.ok) {
        return { ok: false, kind: "invalid", error: "备份中的学习进度损坏：" + progRes.error };
      }
      var mg = computeGenericMetrics(compiled, progRes.progress);
      return {
        ok: true,
        kind: "study-backup",
        mode: "generic",
        exportedAt: parsed.exportedAt || "",
        plan: val.plan,
        compiled: compiled,
        progress: progRes.progress,
        orphans: progRes.orphans,
        summary: {
          title: compiled.title,
          logsCount: progRes.progress.timeLogs.length,
          creditedMinutes: mg.totals.creditedMinutes,
          doneTasks: mg.tasks.done,
          totalTasks: mg.tasks.total
        }
      };
    }

    // Legacy v2 envelope or raw v2 state
    var isLegacyEnv = parsed.app === "winter-2027-workbench" && isPlainObject(parsed.state);
    var isRawLegacy = !hasOwn(parsed, "kind") && isPlainObject(parsed.tasks) && isPlainObject(parsed.exams);
    if (isLegacyEnv || isRawLegacy) {
      var incoming = isLegacyEnv ? parsed.state : parsed;
      var defB = getRouteBDef();
      var norm = normalizeRouteB(incoming, defB);
      var m = computeMetrics(norm, defB);
      return {
        ok: true,
        kind: "legacy-backup",
        exportedAt: parsed.exportedAt || norm.updatedAt || "",
        planVersion: parsed.planVersion || "原版路线 B 备份",
        hadForceOpen: incoming.fuseOverride === "force_open",
        rawState: incoming,
        normalizedState: norm,
        originInfo: inspectLegacyOrigin(incoming),
        summary: {
          title: "2027 寒假学习计划（原版）",
          logsCount: norm.timeLogs.length,
          mistakesCount: norm.mistakes.length,
          committedLogged: m.committedLogged,
          doneTasks: m.doneTasks
        }
      };
    }

    return { ok: false, kind: "unknown", error: "无法识别的文件类型，请选择本工作台导出的备份文件。" };
  }

  function buildNewInstance(validatedPlan, existingIdsSet, initialProgress) {
    var compiled = P.compilePlan(validatedPlan);
    var now = new Date().toISOString();
    var id = generateId("p_", existingIdsSet);
    var progress = initialProgress || (compiled.mode === "builtin"
      ? createDefaultRouteBState(compiled.definition)
      : createGenericProgress(compiled));
    return {
      instance: {
        instanceVersion: 1,
        id: id,
        revision: 1,
        createdAt: now,
        updatedAt: now,
        plan: validatedPlan,
        progress: progress
      },
      compiled: compiled
    };
  }

  function setActivePointer(id) {
    try {
      global.localStorage.setItem(ACTIVE_PLAN_KEY, id);
      return true;
    } catch (e) {
      return false;
    }
  }

  function saveLegacyOriginChoice(templateKey) {
    try {
      global.localStorage.setItem(LEGACY_ORIGIN_KEY, templateKey);
      return true;
    } catch (e) {
      return false;
    }
  }

  function createLegacyConflictBackup(sourceLabel, rawText) {
    var key = LEGACY_STORAGE_KEY + "_conflict_" + sourceLabel + "_" + Date.now();
    try {
      global.localStorage.setItem(key, rawText);
      var verify = global.localStorage.getItem(key);
      return { ok: verify === rawText, key: key };
    } catch (e) {
      return { ok: false, key: key };
    }
  }

  // Backward-compatible wrapper alias `Store`
  function CompatStore(opts) {
    return new LegacyStore(opts || {});
  }

  global.WorkbenchStore = {
    LEGACY_STORAGE_KEY: LEGACY_STORAGE_KEY,
    ACTIVE_PLAN_KEY: ACTIVE_PLAN_KEY,
    MAX_INSTANCE_BYTES: MAX_INSTANCE_BYTES,
    WARN_INSTANCE_BYTES: WARN_INSTANCE_BYTES,
    PLAN_ID_RE: PLAN_ID_RE,
    Store: CompatStore,
    LegacyStore: LegacyStore,
    InstanceStore: InstanceStore,
    todayIso: todayIso,
    isValidIsoDate: isValidIsoDate,
    round2: round2,
    diffDays: diffDays,
    generateId: generateId,
    roundElapsedSecondsToMinutes: roundElapsedSecondsToMinutes,
    // Route B legacy functions
    createDefaultRouteBState: createDefaultRouteBState,
    normalizeRouteB: normalizeRouteB,
    hasAnyLegacyData: hasAnyLegacyData,
    areLegacyStatesLearningEqual: areLegacyStatesLearningEqual,
    inspectLegacyOrigin: inspectLegacyOrigin,
    getAccountingWeekForDate: getAccountingWeekForDate,
    getWeekForDate: getWeekForDate,
    getDisplayPhaseInfo: getDisplayPhaseInfo,
    classifyTimeLog: classifyTimeLog,
    evaluateMock1Fuse: evaluateMock1Fuse,
    computeMetrics: computeMetrics,
    runSelfCheck: runSelfCheck,
    // Generic PlanV1 progress & metrics
    createGenericProgress: createGenericProgress,
    readGenericProgress: readGenericProgress,
    classifyGenericLog: classifyGenericLog,
    validateNewGenericLog: validateNewGenericLog,
    computeGenericMetrics: computeGenericMetrics,
    getTodayTasks: getTodayTasks,
    getCarryoverTasks: getCarryoverTasks,
    assessPlanEditImpact: assessPlanEditImpact,
    // Multi-plan repo, startup probe & backup classifier
    probeStorage: probeStorage,
    resolveActive: resolveActive,
    buildNewInstance: buildNewInstance,
    classifyBackupFile: classifyBackupFile,
    setActivePointer: setActivePointer,
    saveLegacyOriginChoice: saveLegacyOriginChoice,
    createLegacyConflictBackup: createLegacyConflictBackup,
    onExternalPlanChanged: onExternalPlanChanged
  };
})(window);
