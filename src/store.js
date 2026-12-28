/* Persistent local state engine for Winter 2027 Workbench (v2 hardened).
 * Single-caliber accounting aligned with Route B Revised (140h + 24h buffer)
 * and Feishu 6-table live formula semantics.
 */
(function (global) {
  "use strict";

  var STORAGE_KEY = "winter2027_workbench_state_v1";
  var SCHEMA_VERSION = 2;
  var CANONICAL_SG_KEYS = ["sg1", "sg2", "sg3", "sg4", "sg5", "sg6"];
  var VALID_CAP_STATES = { todo: true, tool_only: true, prompted: true, independent: true };

  function isValidTrackId(trackId) {
    if (!trackId) return false;
    var tracks = (global.WORKBENCH_DATA && global.WORKBENCH_DATA.tracks) || [];
    for (var i = 0; i < tracks.length; i++) {
      if (tracks[i].id === trackId) return true;
    }
    return false;
  }

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

  function round2(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
  }

  function todayIso() {
    var d = new Date();
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
  }

  function isValidIsoDate(str) {
    if (typeof str !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
    var p = str.split("-");
    var y = Number(p[0]), m = Number(p[1]), d = Number(p[2]);
    var dt = new Date(y, m - 1, d);
    return dt.getFullYear() === y && (dt.getMonth() + 1) === m && dt.getDate() === d;
  }

  function createDefaultState() {
    var data = global.WORKBENCH_DATA;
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
      auxTaskStates: auxTaskStates, // preserves 4-state capability for D1 / V2 / March tasks
      timeLogs: [], // { id, feishuRecordId?, date, rawDate?, track, rawTrack?, hours, note, createdAt, updatedAt? }
      dailyNotes: {},
      exams: exams,
      unlockedMocks: {},
      quickSubmitGuard: { sg1: false, sg2: false, sg3: false, sg4: false, sg5: false, sg6: false },
      rubricMastery: rubricMastery,
      mistakes: [], // { id, feishuRecordId?, topicId, rawTopic?, title, reason, mastered, createdAt, archiveDate? }
      v2Tasks: v2Tasks,
      fuseOverride: "auto", // strictly "auto" | "force_trip" (force_open removed)
      fuseOverrideReason: "",
      marchWeek1: marchWeek1,
      summerDecision: {
        stage: "undecided",
        choice: "",
        v2AfterApril: "pending",
        note: ""
      },
      gpaLevel: "normal",
      timer: {
        mode: "stopwatch",
        presetLabel: "自由专注",
        targetSeconds: 0,
        track: "lanqiao",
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
      teamProfile: {
        memberName: "",
        lastPushAt: ""
      }
    };
  }

  function normalizeState(raw) {
    var def = createDefaultState();
    if (!raw || typeof raw !== "object") return def;

    var out = Object.assign({}, def);
    out.schemaVersion = SCHEMA_VERSION;
    out.updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : def.updatedAt;
    out.activeView = typeof raw.activeView === "string" ? raw.activeView : "today";
    out.selectedDate = (typeof raw.selectedDate === "string" && (raw.selectedDate === "" || isValidIsoDate(raw.selectedDate))) ? raw.selectedDate : "";

    // Merge known keyed maps cleanly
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

    // Reconcile auxTaskStates with d1Gates / v2Tasks / marchWeek1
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

    // Security / domain invariant: force_open is abolished; legacy saves downgrade to auto!
    out.fuseOverride = raw.fuseOverride === "force_trip" ? "force_trip" : "auto";
    out.fuseOverrideReason = typeof raw.fuseOverrideReason === "string" ? raw.fuseOverrideReason : "";

    if (raw.summerDecision && typeof raw.summerDecision === "object") {
      out.summerDecision = Object.assign({}, def.summerDecision, raw.summerDecision);
    }

    if (typeof raw.gpaLevel === "string" && global.WORKBENCH_DATA.gpaLevels.some(function (g) { return g.id === raw.gpaLevel; })) {
      out.gpaLevel = raw.gpaLevel;
    }

    if (raw.timer && typeof raw.timer === "object") {
      out.timer = Object.assign({}, def.timer, raw.timer);
      if (!isValidTrackId(out.timer.track)) out.timer.track = (global.WORKBENCH_DATA.tracks[0] && global.WORKBENCH_DATA.tracks[0].id) || "lanqiao";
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

  function hasMeaningfulLocalProgress(st) {
    if (!st) return false;
    if (st.unlockedMocks && Object.keys(st.unlockedMocks).length) return true;
    if (st.timeLogs && st.timeLogs.length > 0) return true;
    if (st.mistakes && st.mistakes.length > 0) return true;
    if (st.dailyNotes && Object.keys(st.dailyNotes).some(function (d) { return (st.dailyNotes[d].win || st.dailyNotes[d].blocker); })) return true;
    if (st.d1Gates && Object.keys(st.d1Gates).some(function (k) { return !!st.d1Gates[k]; })) return true;
    if (st.marchWeek1 && Object.keys(st.marchWeek1).some(function (k) { return !!st.marchWeek1[k]; })) return true;
    if (st.tasks && Object.keys(st.tasks).some(function (k) { return st.tasks[k] && st.tasks[k].status !== "todo"; })) return true;
    if (st.v2Tasks && Object.keys(st.v2Tasks).some(function (k) { return st.v2Tasks[k] && (st.v2Tasks[k].done || st.v2Tasks[k].note); })) return true;
    if (st.exams && Object.keys(st.exams).some(function (k) {
      var e = st.exams[k];
      return e && (e.completed || e.bodyMinutes !== null || e.checkMinutes !== null || e.objectiveScore !== null || e.notes);
    })) return true;
    if (st.rubricMastery && Object.keys(st.rubricMastery).some(function (k) { return st.rubricMastery[k] !== "unread"; })) return true;
    if (st.fuseOverride === "force_trip") return true;
    return false;
  }

  function Store() {
    this.state = createDefaultState();
    this.listeners = [];
    this.statusListeners = [];
    this.syncMode = "localStorage"; // "disk" | "localStorage" | "error"
    this.dirty = false;
    this.saveError = "";
    this.localSaveOk = true;
    this.lastPreOpBackupOk = true;
    this.lastSavedDiskAt = null;
    this._syncTimer = null;
    this._saveSeq = 0;
    this._loadLocal();
  }

  Store.prototype._loadLocal = function () {
    try {
      var raw = global.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        this.state = normalizeState(JSON.parse(raw));
      }
    } catch (e) {
      console.warn("[Store] localStorage load failed, using defaults:", e);
    }
  };

  Store.prototype._saveLocal = function () {
    try {
      global.localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
      this.localSaveOk = true;
      return true;
    } catch (e) {
      console.warn("[Store] localStorage save failed:", e);
      this.localSaveOk = false;
      this.saveError = "浏览器没能保存，请先导出备份";
      this._emitStatus();
      return false;
    }
  };

  Store.prototype._emitStatus = function () {
    var self = this;
    this.statusListeners.forEach(function (fn) { fn(self); });
  };

  Store.prototype.subscribeStatus = function (fn) {
    this.statusListeners.push(fn);
  };

  Store.prototype.initDiskSync = function () {
    var self = this;
    if (global.location.protocol !== "http:" && global.location.protocol !== "https:") {
      self.syncMode = "localStorage";
      self._emitStatus();
      return Promise.resolve("localStorage");
    }
    return fetch("./api/health", { cache: "no-store" })
      .then(function (res) {
        if (!res.ok) throw new Error("no api");
        return fetch("./api/state", { cache: "no-store" });
      })
      .then(function (res) {
        if (!res.ok) throw new Error("state read failed");
        return res.json();
      })
      .then(function (payload) {
        self.syncMode = "disk";
        self.saveError = "";
        if (payload && payload.exists && payload.state && typeof payload.state === "object") {
          var diskState = normalizeState(payload.state);
          var diskTime = Date.parse(diskState.updatedAt || 0) || 0;
          var localTime = Date.parse(self.state.updatedAt || 0) || 0;
          var localHasData = hasMeaningfulLocalProgress(self.state);
          var diskHasData = hasMeaningfulLocalProgress(diskState);

          if ((diskHasData && diskTime >= localTime) || !localHasData) {
            self.state = diskState;
            self._saveLocal();
            self.dirty = false;
            self.lastSavedDiskAt = diskState.updatedAt || new Date().toISOString();
            self.emit();
          } else {
            self._pushDiskNow();
          }
        } else {
          self._pushDiskNow();
        }
        self._emitStatus();
        return "disk";
      })
      .catch(function () {
        self.syncMode = "localStorage";
        self._emitStatus();
        return "localStorage";
      });
  };

  Store.prototype._scheduleDiskSync = function () {
    if (this.syncMode !== "disk" && this.syncMode !== "error") return;
    var self = this;
    if (this._syncTimer) clearTimeout(this._syncTimer);
    this._syncTimer = setTimeout(function () {
      self._pushDiskNow();
    }, 280);
  };

  Store.prototype._pushDiskNow = function () {
    var self = this;
    if (global.location.protocol !== "http:" && global.location.protocol !== "https:") {
      return Promise.resolve(false);
    }
    if (this.syncMode !== "disk" && this.syncMode !== "error") return Promise.resolve(false);
    var seq = ++this._saveSeq;
    var payloadStr = JSON.stringify(this.state);
    return fetch("./api/state", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: payloadStr
    })
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        if (seq === self._saveSeq) {
          self.syncMode = "disk";
          self.dirty = false;
          self.saveError = "";
          self.lastSavedDiskAt = new Date().toISOString();
          self._emitStatus();
        }
        return true;
      })
      .catch(function (err) {
        if (seq === self._saveSeq) {
          self.syncMode = "error";
          self.dirty = true;
          self.saveError = self.localSaveOk
            ? "电脑保存失败，请重试"
            : "电脑和浏览器都没能保存，请先导出备份";
          self._emitStatus();
        }
        return false;
      });
  };

  Store.prototype.retryDiskSync = function () {
    if (global.location.protocol === "http:" || global.location.protocol === "https:") {
      this.syncMode = "disk";
      return this._pushDiskNow();
    }
    return Promise.resolve(false);
  };

  Store.prototype.flushOnUnload = function () {
    if (!this.dirty || (this.syncMode !== "disk" && this.syncMode !== "error")) return;
    if (this._syncTimer) { clearTimeout(this._syncTimer); this._syncTimer = null; }
    try {
      var body = JSON.stringify(this.state);
      if (typeof navigator !== "undefined" && navigator.sendBeacon) {
        var blob = new Blob([body], { type: "application/json; charset=utf-8" });
        navigator.sendBeacon("./api/state", blob);
      } else {
        fetch("./api/state", {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: body,
          keepalive: true
        }).catch(function () {});
      }
    } catch (e) {}
  };

  Store.prototype.subscribe = function (fn) {
    this.listeners.push(fn);
  };

  Store.prototype.emit = function () {
    var st = this.state;
    this.listeners.forEach(function (fn) { fn(st); });
  };

  /* Learning-data mutation: bumps updatedAt & marks dirty for disk sync */
  Store.prototype.mutate = function (mutator) {
    mutator(this.state);
    this.state.updatedAt = new Date().toISOString();
    this.dirty = true;
    this._saveLocal();
    this._scheduleDiskSync();
    this.emit();
    this._emitStatus();
  };

  /* Pure UI navigation/selection mutation: does NOT bump learning updatedAt */
  Store.prototype.uiMutate = function (mutator) {
    mutator(this.state);
    this._saveLocal();
    this.emit();
  };

  Store.prototype.exportJson = function () {
    return JSON.stringify({
      exportedAt: new Date().toISOString(),
      app: "winter-2027-workbench",
      schemaVersion: SCHEMA_VERSION,
      planVersion: global.WORKBENCH_DATA.meta.version,
      state: this.state
    }, null, 2);
  };

  Store.prototype.parseImportPreview = function (rawText) {
    var parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (e) {
      throw new Error("文件格式不对，请选本工具导出的备份");
    }
    if (!parsed || typeof parsed !== "object") throw new Error("文件格式不对，请选本工具导出的备份");
    if (parsed.app && parsed.app !== "winter-2027-workbench") {
      throw new Error("这不是本工具的备份");
    }
    var incoming = parsed.state && typeof parsed.state === "object" ? parsed.state : parsed;
    if (!incoming || typeof incoming !== "object" || typeof incoming.tasks !== "object" || typeof incoming.exams !== "object") {
      throw new Error("备份缺少任务或模考记录");
    }
    var normalized = normalizeState(incoming);
    var m = computeMetrics(normalized);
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

  Store.prototype.applyImportedState = function (normalizedState) {
    // Keep in-memory safety backup before overwriting
    var prevBackup = this.exportJson();
    this.lastPreOpBackupOk = false;
    try { global.localStorage.setItem(STORAGE_KEY + "_pre_import_bak", prevBackup); this.lastPreOpBackupOk = true; } catch (e) {}
    this.state = normalizeState(normalizedState);
    this.state.updatedAt = new Date().toISOString();
    this.dirty = true;
    this._saveLocal();
    this.emit();
    return this._pushDiskNow();
  };

  Store.prototype.importJson = function (rawText) {
    var preview = this.parseImportPreview(rawText);
    return this.applyImportedState(preview.normalizedState);
  };

  Store.prototype.resetAll = function () {
    var prevBackup = this.exportJson();
    this.lastPreOpBackupOk = false;
    try { global.localStorage.setItem(STORAGE_KEY + "_pre_reset_bak", prevBackup); this.lastPreOpBackupOk = true; } catch (e) {}
    this.state = createDefaultState();
    this.dirty = true;
    this._saveLocal();
    this.emit();
    return this._pushDiskNow();
  };

  /* ---------- Pure domain analytics & strict single-caliber calculations ---------- */

  function parseIsoDate(iso) {
    var p = iso.split("-");
    return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
  }

  function diffDays(isoA, isoB) {
    if (!isValidIsoDate(isoA) || !isValidIsoDate(isoB)) return 0;
    var ms = parseIsoDate(isoB).getTime() - parseIsoDate(isoA).getTime();
    return Math.round(ms / 86400000);
  }

  function getEffectiveDate(state) {
    if (state.selectedDate && isValidIsoDate(state.selectedDate)) return state.selectedDate;
    return todayIso();
  }

  /* STRICT accounting week lookup: returns null outside 2027-01-10..2027-02-28 or on invalid date */
  function getAccountingWeekForDate(isoDate) {
    if (!isValidIsoDate(isoDate)) return null;
    var weeks = global.WORKBENCH_DATA.weeks;
    for (var i = 0; i < weeks.length; i++) {
      if (isoDate >= weeks[i].startDate && isoDate <= weeks[i].endDate) {
        return weeks[i];
      }
    }
    return null;
  }

  /* Display week for UI browsing: never confuses pre-break/post-break with active accounting */
  function getWeekForDate(isoDate) {
    var acc = getAccountingWeekForDate(isoDate);
    if (acc) return acc;
    var weeks = global.WORKBENCH_DATA.weeks;
    if (!isValidIsoDate(isoDate) || isoDate < weeks[0].startDate) return weeks[0];
    return weeks[weeks.length - 1];
  }

  function getDisplayPhaseInfo(isoDate) {
    var acc = getAccountingWeekForDate(isoDate);
    var weeks = global.WORKBENCH_DATA.weeks;
    if (acc) {
      return { inPlan: true, label: acc.code, week: acc, status: "active" };
    }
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
      if (bodyMin !== null && bodyMin > 270) {
        reasons.push("设计超过 270 分钟（实际 " + bodyMin + " 分钟）");
      }
      if (bodyMin !== null && checkMin !== null && totalMin > 300) {
        reasons.push("总用时超过 300 分钟（实际 " + totalMin + " 分钟）");
      }
      if (checkMin !== null && checkMin > 30) {
        warnings.push("检查偏慢（" + checkMin + " 分钟），建议练到 30 分钟内");
      }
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

    // Only strict override (force_trip) is allowed; force_open bypass does not exist
    var finalStatus = (state.fuseOverride === "force_trip") ? "tripped" : autoStatus;
    if (state.fuseOverride === "force_trip" && reasons.length === 0) {
      reasons.push(state.fuseOverrideReason ? ("已手动取消预研：" + state.fuseOverrideReason) : "已手动取消预研");
    }

    return {
      status: finalStatus, // "pending" | "incomplete" | "passed" | "tripped"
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

  function classifyTimeLog(log, fuse) {
    var hrs = Number(log.hours);
    if (!isFinite(hrs) || hrs <= 0 || hrs > 24) {
      return { kind: "review", reason: "时长无效（须大于 0 且不超过 24 小时）", weekId: null };
    }
    if (!isValidTrackId(log.track)) {
      return { kind: "review", reason: "未识别学习方向（" + (log.rawTrack || log.track || "空") + "）", weekId: null };
    }
    var accWeek = getAccountingWeekForDate(log.date);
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
    return { kind: "committed", reason: log.date === global.WORKBENCH_DATA.meta.w7RestDay ? "2 月 24 日休息日 · 计入学习目标" : "计入学习目标", weekId: accWeek.id };
  }

  function computeMetrics(state) {
    var data = global.WORKBENCH_DATA;
    var fuse = evaluateMock1Fuse(state);

    var targetByTrack = {};
    data.tracks.forEach(function (tr) {
      var h = tr.baseHours;
      if (fuse.v2Cancelled && tr.fuseBonusHours) {
        h += tr.fuseBonusHours;
      }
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
      var cls = classifyTimeLog(log, fuse);
      var hrs = Number(log.hours) || 0;

      if (cls.kind === "review") {
        reviewLogs.push({ log: log, reason: cls.reason });
        return;
      }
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
      // Standard committed (lanqiao / stm32 / chengtu) in active week
      loggedByTrack[log.track] += hrs;
      if (cls.weekId && loggedByWeek[cls.weekId]) {
        loggedByWeek[cls.weekId][log.track] += hrs;
        loggedByWeek[cls.weekId].total += hrs;
      }
    });

    // Enforce global 6h V2 ceiling across early + W6 logs (exact mirror of Feishu 实时已记h!)
    var v2RawLogged = round2(loggedByTrack.v2);
    var v2CountableLogged = fuse.v2Unlocked
      ? round2(Math.min(v2W6Raw, Math.max(0, 6 - v2NonW6Raw)))
      : 0;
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

    // Unified task denominator: excludes CNY (0 forced); excludes W6 V2 gate when tripped!
    var totalTasks = 0;
    var doneTasks = 0;
    var gateTotal = 0;
    var gateDone = 0;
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
        if (t.isGate) {
          gateTotal++;
          if (st === "independent") gateDone++;
        }
      });
      weekTaskCounts[w.id] = { total: wtTotal, done: wtDone };
    });

    var d1Done = data.d1Gates.filter(function (g) { return !!state.d1Gates[g.id]; }).length;
    var examsDone = data.exams.filter(function (ex) { return !!(state.exams[ex.id] && state.exams[ex.id].completed); }).length;

    var effDate = getEffectiveDate(state);
    var daysToLanqiao = diffDays(effDate, data.meta.lanqiaoExamDate);
    var dayNumber = diffDays(data.meta.winterStart, effDate) + 1;
    var phaseInfo = getDisplayPhaseInfo(effDate);
    var accountingWeek = getAccountingWeekForDate(effDate);

    // Split today's hours cleanly into committed / buffer / review
    var todayCommitted = 0, todayBuffer = 0, todayOther = 0;
    state.timeLogs.forEach(function (log) {
      if (log.date !== effDate) return;
      var cls = classifyTimeLog(log, fuse);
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
      todayBreakdown: {
        committed: round2(todayCommitted),
        buffer: round2(todayBuffer),
        other: round2(todayOther)
      },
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

  /* Built-in rigorous assert-based self-check (14 assertions covering all P0 boundaries) */
  function runSelfCheck() {
    var d = global.WORKBENCH_DATA;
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

    // Out-of-plan dates (1/9, 3/1) and zero-forced periods (2/10 CNY, 2/27 return) must NOT inflate 140h!
    assert(getAccountingWeekForDate("2027-01-09") === null, "1/9 must be outside accounting window");
    assert(getAccountingWeekForDate("2027-03-01") === null, "3/1 must be outside accounting window");
    var stDates = createDefaultState();
    stDates.timeLogs = [
      { id: "t1", date: "2027-01-09", track: "lanqiao", hours: 2 },
      { id: "t2", date: "2027-02-10", track: "lanqiao", hours: 1 },
      { id: "t3", date: "2027-02-27", track: "stm32", hours: 1 },
      { id: "t4", date: "2027-02-21", weekId: "w1", track: "lanqiao", hours: 3 }, // stale weekId must recompute to w7!
      { id: "t5", date: "2027-01-12", track: "buffer", hours: 1.5 }
    ];
    var mDates = computeMetrics(stDates);
    assert(mDates.committedLogged === 3 && mDates.loggedByWeek.w7.total === 3 && mDates.loggedByWeek.w1.total === 0, "Date/week accounting mismatch");
    assert(mDates.reviewLogs.length === 1 && mDates.bufferRemaining === 22.5, "Review/buffer split mismatch");

    // Fuse: incomplete time evidence must NOT unlock V2; extra checklist keys cannot spoof 6/6; force_open abolished
    var stFuse = createDefaultState();
    stFuse.exams.ex_m1.completed = true;
    stFuse.exams.ex_m1.submitChecklist = { sg1: true, sg2: true, sg3: true, sg4: true, sg5: true, sg6: true, fake: true };
    var mInc = computeMetrics(stFuse);
    assert(mInc.fuse.status === "incomplete" && !mInc.fuse.v2Unlocked, "Missing durations must yield incomplete");

    var stSpoof = createDefaultState();
    stSpoof.exams.ex_m1.completed = true;
    stSpoof.exams.ex_m1.bodyMinutes = 250;
    stSpoof.exams.ex_m1.checkMinutes = 25;
    stSpoof.exams.ex_m1.submitChecklist = { sg1: true, sg2: true, sg3: true, sg4: true, sg5: true, sg6: false, extra: true };
    assert(computeMetrics(stSpoof).fuse.status === "tripped", "Spoofed submitChecklist key must still trip");

    var stLegacy = normalizeState({ fuseOverride: "force_open", exams: { ex_m1: { completed: true, hasSubmitFailure: true } } });
    assert(stLegacy.fuseOverride === "auto" && computeMetrics(stLegacy).fuse.status === "tripped", "force_open must be stripped on load");

    // Global 6h V2 cap: 2h early (W1) + 5h in W6 => 7h raw, 4h countable, 0 remaining, 1h overcap
    var stV2 = createDefaultState();
    stV2.exams.ex_m1.completed = true;
    stV2.exams.ex_m1.bodyMinutes = 250;
    stV2.exams.ex_m1.checkMinutes = 25;
    stV2.exams.ex_m1.submitChecklist = { sg1: true, sg2: true, sg3: true, sg4: true, sg5: true, sg6: true };
    stV2.timeLogs = [
      { id: "v1", date: "2027-01-12", track: "v2", hours: 2 },
      { id: "v2", date: "2027-02-15", track: "v2", hours: 5 }
    ];
    var mV2 = computeMetrics(stV2);
    assert(mV2.fuse.status === "passed" && mV2.v2RawLogged === 7 && mV2.v2CountableLogged === 4 && mV2.v2Remaining === 0 && mV2.v2OverCap === 1, "V2 global 6h cap failed");

    // CNY excluded from denominator (24 total default, 23 when fuse tripped; W6 4 -> 3)
    var mDefault = computeMetrics(createDefaultState());
    var stTrip = createDefaultState();
    stTrip.exams.ex_m1.completed = true;
    stTrip.exams.ex_m1.hasMajorRuleError = true;
    var mTrip = computeMetrics(stTrip);
    assert(mDefault.totalTasks === 24 && mDefault.weekTaskCounts.cny.total === 0 && mTrip.totalTasks === 23 && mTrip.weekTaskCounts.w6.total === 3, "Task denominator mismatch");

    return { ok: errors.length === 0, errors: errors, checks: checks };
  }

  global.WorkbenchStore = {
    Store: Store,
    todayIso: todayIso,
    isValidIsoDate: isValidIsoDate,
    round2: round2,
    diffDays: diffDays,
    getAccountingWeekForDate: getAccountingWeekForDate,
    getWeekForDate: getWeekForDate,
    getDisplayPhaseInfo: getDisplayPhaseInfo,
    classifyTimeLog: classifyTimeLog,
    evaluateMock1Fuse: evaluateMock1Fuse,
    computeMetrics: computeMetrics,
    runSelfCheck: runSelfCheck
  };
})(window);
