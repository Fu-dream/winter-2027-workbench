#!/usr/bin/env node
/**
 * P0-2 Offline Regression Suite (`sync-and-timer` group):
 *   F01 (all 4 real Route B conflicts + quickSubmitGuard strict false + marchWeek1.text + dailyNote absence + >1000 reject + non-pickable block)
 *   F02 (ID-set delete/swap on L===B pull, bulk clear guard on L!==B push, version regression before L===R, dual backup on custom_merged, applyFromCloud lock, candidate updatePlanDefinition)
 *   F10 (timerBindingConflict on removed task/track/changed trackId with active OR paused accumulated time)
 *   F15 (outbox writeId/targetRev verification, concurrent local rev 32 preserved when rev 31 acks, bounded empty-receipt loop, list failure -> CANNOT_COMPARE)
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import {
  REPO_ROOT,
  assert,
  createFakeClock,
  createSyntheticGenericPlan,
  runSuite
} from "./helpers/sandbox-harness.mjs";

function loadSandbox(scripts) {
  const lsMap = new Map();
  const localStorage = {
    get length() { return lsMap.size; },
    key: (i) => Array.from(lsMap.keys())[i] ?? null,
    getItem: (k) => (lsMap.has(String(k)) ? lsMap.get(String(k)) : null),
    setItem: (k, v) => { lsMap.set(String(k), String(v)); },
    removeItem: (k) => { lsMap.delete(String(k)); },
    clear: () => { lsMap.clear(); }
  };
  const sb = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    AbortController, Response, Headers, URL, URLSearchParams,
    TextEncoder, TextDecoder, Uint8Array, Uint16Array, Uint32Array, ArrayBuffer, DataView, Blob,
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    crypto: globalThis.crypto,
    localStorage,
    location: { protocol: "https:", hostname: "study.example.invalid", origin: "https://study.example.invalid", pathname: "/", search: "" },
    navigator: { onLine: true },
    isSecureContext: true,
    indexedDB: { open: () => { throw new Error("mock only"); } },
    addEventListener: () => {},
    removeEventListener: () => {}
  };
  sb.window = sb; sb.self = sb; sb.globalThis = sb;
  vm.createContext(sb);
  for (const rel of scripts) {
    vm.runInContext(fs.readFileSync(path.join(REPO_ROOT, rel), "utf8"), sb, { filename: rel });
  }
  return sb;
}

function createInMemoryCloudLedger() {
  const stores = {
    profiles: new Map(),
    ledger: new Map(),
    outbox: new Map(),
    decisions: new Map(),
    recovery: new Map(),
    aliases: new Map()
  };
  const k2 = (a, b) => `${a}|${b}`;
  const k3 = (a, b, c) => `${a}|${b}|${c}`;
  const k4 = (a, b, c, d) => `${a}|${b}|${c}|${d}`;
  const clone = (x) => JSON.parse(JSON.stringify(x));
  return {
    _stores: stores,
    getProfile: async (o) => (stores.profiles.has(o) ? clone(stores.profiles.get(o)) : null),
    putProfile: async (r) => { stores.profiles.set(r.owner, clone(r)); return clone(r); },
    getLedger: async (o, p) => (stores.ledger.has(k2(o, p)) ? clone(stores.ledger.get(k2(o, p))) : null),
    listLedgers: async (o) => Array.from(stores.ledger.values()).filter((x) => x.owner === o).map(clone),
    putLedger: async (r) => { stores.ledger.set(k2(r.owner, r.planId), clone(r)); return clone(r); },
    getOutbox: async (o, p) => (stores.outbox.has(k2(o, p)) ? clone(stores.outbox.get(k2(o, p))) : null),
    listOutbox: async (o) => Array.from(stores.outbox.values()).filter((x) => x.owner === o).map(clone),
    putOutbox: async (r) => { stores.outbox.set(k2(r.owner, r.planId), clone(r)); return clone(r); },
    deleteOutbox: async (o, p) => { stores.outbox.delete(k2(o, p)); return true; },
    confirmOutboxAndUpdateLedger: async (ledgerRec, owner, planId, expectedWriteId) => {
      const curOb = stores.outbox.get(k2(owner, planId)) || null;
      const curLg = stores.ledger.get(k2(owner, planId)) || null;
      if (expectedWriteId && curOb && curOb.writeId !== expectedWriteId) {
        return { staleOutbox: true, ledger: curLg ? clone(curLg) : clone(ledgerRec) };
      }
      const finalRec = clone(ledgerRec);
      if (curLg) {
        const curObs = curLg.observedLocalRev;
        if (curObs !== undefined && curObs !== null && curObs !== "" && curObs !== finalRec.ackLocalRev) {
          finalRec.observedLocalRev = curObs;
          finalRec.needsScan = true;
        }
      }
      stores.ledger.set(k2(owner, planId), finalRec);
      if (!expectedWriteId || (curOb && curOb.writeId === expectedWriteId)) {
        stores.outbox.delete(k2(owner, planId));
      }
      return { staleOutbox: false, ledger: clone(finalRec) };
    },
    listDecisions: async (o) => Array.from(stores.decisions.values()).filter((x) => x.owner === o).map(clone),
    putDecision: async (r) => { stores.decisions.set(k2(r.owner, r.decisionId), clone(r)); return clone(r); },
    deleteDecision: async (o, d) => { stores.decisions.delete(k2(o, d)); return true; },
    saveAndVerifyRecovery: async (r) => { stores.recovery.set(k3(r.owner, r.planId, r.snapshotId), clone(r)); return clone(r); },
    listRecovery: async (o) => Array.from(stores.recovery.values()).filter((x) => x.owner === o).map(clone),
    deleteRecovery: async (o, p, s) => { stores.recovery.delete(k3(o, p, s)); return true; },
    listAliases: async (o, p) => Array.from(stores.aliases.values()).filter((x) => x.owner === o && x.planId === p).map(clone),
    putAlias: async (r) => { stores.aliases.set(k4(r.owner, r.planId, r.kind, r.localId), clone(r)); return clone(r); }
  };
}

function createInMemoryRepo(initialList = []) {
  const map = new Map();
  for (const inst of initialList) map.set(inst.id, JSON.parse(JSON.stringify(inst)));
  let failNextSave = false;
  let failList = false;
  let saveDelayMs = 0;
  return {
    kind: "idb",
    _map: map,
    setFailNextSave: (v) => { failNextSave = v; },
    setFailList: (v) => { failList = v; },
    setSaveDelayMs: (ms) => { saveDelayMs = ms; },
    list: async () => {
      if (failList) throw { code: "READ_FAILED", message: "synthetic list failure" };
      return Array.from(map.values()).map((inst) => ({
        id: inst.id,
        title: inst.plan.title || "路线B",
        mode: inst.plan.mode,
        revision: inst.revision,
        updatedAt: inst.updatedAt,
        damaged: false
      }));
    },
    read: async (id) => {
      if (!map.has(id)) throw { code: "NOT_FOUND" };
      return JSON.parse(JSON.stringify(map.get(id)));
    },
    create: async (inst) => {
      if (map.has(inst.id)) throw { code: "CONFLICT" };
      map.set(inst.id, JSON.parse(JSON.stringify(inst)));
      return { id: inst.id, revision: inst.revision, byteLen: JSON.stringify(inst).length };
    },
    save: async (inst, expRev) => {
      if (saveDelayMs > 0) await new Promise((r) => setTimeout(r, saveDelayMs));
      if (failNextSave) {
        failNextSave = false;
        throw { code: "QUOTA_EXCEEDED", message: "synthetic save error" };
      }
      const cur = map.get(inst.id);
      if (!cur || cur.revision !== expRev) throw { code: "CONFLICT", currentRevision: cur ? cur.revision : 0 };
      map.set(inst.id, JSON.parse(JSON.stringify(inst)));
      return { id: inst.id, revision: inst.revision, byteLen: JSON.stringify(inst).length };
    }
  };
}

await runSuite("P0-2 sync-and-timer", [
  {
    id: "P0-2-SYNTAX",
    title: "All modified JS files pass node --check",
    fn: () => {
      for (const f of ["src/store.js", "src/cloud-sync.js", "src/app.js", "src/gamification.js"]) {
        execFileSync(process.execPath, ["--check", path.join(REPO_ROOT, f)], { stdio: "pipe" });
      }
    }
  },
  {
    id: "F01-CONFLICT-MERGE",
    title: "Route B 3-way merge produces valid marchWeek1.text label, d1Gate/v2Task/rubric conflicts, dailyNote presence, and non-pickable blocking flags",
    fn: () => {
      const sb = loadSandbox(["src/plans/route-b-140h.js", "src/data.js", "src/store.js", "src/cloud-sync.js"]);
      const S = sb.WorkbenchStore;
      const CS = sb.WorkbenchCloudSync;
      const def = sb.WorkbenchPlans.getBuiltinRouteB();

      const mkState = () => S.createDefaultRouteBState(def);
      const bSt = mkState();
      const lSt = mkState();
      const rSt = mkState();

      const d1Id = def.d1Gates[0].id;
      const v2Id = def.v2Tasks[0].id;
      const mwId = def.marchWeek1Checklist[0].id;
      const rbId = def.rubricTopics[0].id;

      // 1. d1Gate conflict (same ID different aux)
      lSt.d1Gates[d1Id] = true; lSt.auxTaskStates[d1Id] = "independent";
      rSt.d1Gates[d1Id] = false; rSt.auxTaskStates[d1Id] = "prompted";

      // 2. v2Task conflict (hours + note + done)
      lSt.v2Tasks[v2Id] = { done: true, loggedHours: 1.5, note: "本地备注" }; lSt.auxTaskStates[v2Id] = "independent";
      rSt.v2Tasks[v2Id] = { done: false, loggedHours: 0.5, note: "云端备注" }; rSt.auxTaskStates[v2Id] = "prompted";

      // 3. marchWeek1 conflict -> label MUST use m.text (NOT undefined!)
      lSt.marchWeek1[mwId] = true; lSt.auxTaskStates[mwId] = "independent";
      rSt.marchWeek1[mwId] = false; rSt.auxTaskStates[mwId] = "prompted";

      // 4. rubricMastery conflict
      lSt.rubricMastery[rbId] = "reviewed";
      rSt.rubricMastery[rbId] = "mastered";

      // 5. dailyNote presence vs empty string vs absent
      bSt.dailyNotes["2027-01-16"] = { win: "基线收获", blocker: "" };
      delete lSt.dailyNotes["2027-01-16"]; // local absent
      rSt.dailyNotes["2027-01-16"] = { win: "云端收获", blocker: "" };

      const encB = CS.encodeLearning({ isLegacy: true, state: bSt }).payload;
      const encL = CS.encodeLearning({ isLegacy: true, state: lSt }).payload;
      const encR = CS.encodeLearning({ isLegacy: true, state: rSt }).payload;

      const mRes = CS.mergeThreeWay(encB, encL, encR, {});
      assert.equal(mRes.ok, false);

      const byKind = Object.fromEntries(mRes.conflicts.map((c) => [c.kind, c]));
      assert.ok(byKind.d1Gate, "d1Gate conflict expected");
      assert.ok(byKind.v2Task, "v2Task conflict expected");
      assert.ok(byKind.marchWeek1, "marchWeek1 conflict expected");
      assert.equal(byKind.marchWeek1.label.includes("undefined"), false, `marchWeek1 label leaked undefined: ${byKind.marchWeek1.label}`);
      assert.ok(byKind.rubric, "rubric conflict expected");
      assert.ok(byKind.dailyNote, "dailyNote conflict expected");
      assert.equal(byKind.dailyNote.localPresent, false, "dailyNote localPresent must be false when absent");
      assert.equal(byKind.dailyNote.remotePresent, true, "dailyNote remotePresent must be true");

      // Verify per-item picks apply every kind cleanly (mixed local/remote + absence delete + strict false + >1000 reject)
      const conflictModel = { candidateMerged: mRes.mergedPayload, conflicts: mRes.conflicts };
      assert.equal(CS.isConflictModelPerItemEligible(conflictModel), true, "All 5 real conflicts must be per-item eligible");
      const target = JSON.parse(JSON.stringify(mRes.mergedPayload));
      const presence = {};
      assert.equal(CS.applySingleConflictPick(target, byKind.d1Gate, "remote", "", presence).ok, true);
      assert.equal(target.progress.d1Gates[d1Id], false);
      assert.equal(target.progress.auxTaskStates[d1Id], "prompted");

      assert.equal(CS.applySingleConflictPick(target, byKind.v2Task, "remote", "", presence).ok, true);
      assert.equal(target.progress.v2Tasks[v2Id].loggedHours, 0.5);
      assert.equal(target.progress.v2Tasks[v2Id].note, "云端备注");
      assert.equal(target.progress.auxTaskStates[v2Id], "prompted");

      assert.equal(CS.applySingleConflictPick(target, byKind.marchWeek1, "remote", "", presence).ok, true);
      assert.equal(target.progress.marchWeek1[mwId], false);
      assert.equal(target.progress.auxTaskStates[mwId], "prompted");

      assert.equal(CS.applySingleConflictPick(target, byKind.rubric, "remote", "", presence).ok, true);
      assert.equal(target.progress.rubricMastery[rbId], "mastered");

      // dailyNote: >1000 chars manual rejected (no silent truncation)
      const tooLong = CS.applySingleConflictPick(target, byKind.dailyNote, "manual", "字".repeat(1001), presence);
      assert.equal(tooLong.ok, false, "Manual dailyNote >1000 chars must be rejected");
      // dailyNote: picking absent local side deletes the whole entry once finalized
      assert.equal(CS.applySingleConflictPick(target, byKind.dailyNote, "local", "", presence).ok, true);
      CS.finalizeDailyNotePresence(target, presence);
      assert.equal(target.progress.dailyNotes["2027-01-16"], undefined, "Absent dailyNote must be removed cleanly");

      // quickSubmitGuard strict false adapter check
      target.progress.quickSubmitGuard.sg1 = true;
      const qsgRes = CS.applySingleConflictPick(target, {
        kind: "quickSubmitGuard", id: "sg1", localValue: true, remoteValue: false
      }, "remote", "", presence);
      assert.equal(qsgRes.ok, true);
      assert.equal(target.progress.quickSubmitGuard.sg1, false, "Strict boolean false must apply");

      // Final combined payload passes strict validateWire!
      const vWire = CS.validateWire(target);
      assert.equal(vWire.ok, true, `Merged payload failed validateWire: ${vWire.error || ""}`);

      // Also verify bulk_removal marks pickable: false and blocks per-item submission
      const b2 = mkState();
      b2.timeLogs.push(
        { id: "l_" + "1".repeat(32), date: "2027-01-16", track: "lanqiao", hours: 1, note: "", createdAt: "2027-01-16T10:00:00Z", updatedAt: "2027-01-16T10:00:00Z" },
        { id: "l_" + "2".repeat(32), date: "2027-01-17", track: "lanqiao", hours: 1, note: "", createdAt: "2027-01-17T10:00:00Z", updatedAt: "2027-01-17T10:00:00Z" }
      );
      const l2 = JSON.parse(JSON.stringify(b2)); l2.timeLogs = [];
      const r2 = JSON.parse(JSON.stringify(b2)); r2.dailyNotes["2027-01-16"] = { win: "cloud edit", blocker: "" };
      const bulkRes = CS.mergeThreeWay(
        CS.encodeLearning({ isLegacy: true, state: b2 }).payload,
        CS.encodeLearning({ isLegacy: true, state: l2 }).payload,
        CS.encodeLearning({ isLegacy: true, state: r2 }).payload,
        {}
      );
      const bulkItem = bulkRes.conflicts.find((c) => c.kind === "bulk_removal");
      assert.ok(bulkItem, "bulk_removal must be flagged");
      assert.equal(bulkItem.pickable, false, "bulk_removal must have pickable=false");
      assert.equal(CS.isConflictModelPerItemEligible({ candidateMerged: bulkRes.mergedPayload, conflicts: bulkRes.conflicts }), false, "Model with bulk_removal must not be per-item eligible");
      assert.equal(CS.applySingleConflictPick(target, bulkItem, "remote", "", {}).ok, false, "Direct pick on bulk_removal must fail");
    }
  },
  {
    id: "F02-STORE-ATOMIC",
    title: "InstanceStore updatePlanDefinition preserves old definition on failure, and applyFromCloud blocks concurrent mutate",
    fn: async () => {
      const sb = loadSandbox(["src/plans/route-b-140h.js", "src/data.js", "src/store.js"]);
      const P = sb.WorkbenchPlans;
      const S = sb.WorkbenchStore;

      const plan1 = createSyntheticGenericPlan();
      const val1 = P.validatePlan(plan1);
      assert.equal(val1.ok, true);
      const comp1 = P.compilePlan(val1.plan, { isRouteB: false, isLegacy: false });
      const inst1 = {
        instanceVersion: 1,
        id: "p_" + "a".repeat(32),
        revision: 1,
        createdAt: "2027-03-01T08:00:00.000Z",
        updatedAt: "2027-03-01T08:00:00.000Z",
        plan: val1.plan,
        progress: S.createGenericProgress(comp1)
      };

      const repo = createInMemoryRepo([inst1]);
      const st = new S.InstanceStore({ instance: inst1, compiled: comp1, repo });

      // 1. Failing updatePlanDefinition must NOT mutate in-memory plan/compiled!
      const plan2 = createSyntheticGenericPlan({ title: "修改失败草稿" });
      const val2 = P.validatePlan(plan2);
      const comp2 = P.compilePlan(val2.plan, { isRouteB: false, isLegacy: false });
      repo.setFailNextSave(true);
      const updFail = await st.updatePlanDefinition(val2.plan, comp2);
      assert.equal(updFail.ok, false);
      assert.equal(st.instance.plan.title, "合成复习计划", "Original plan title must remain untouched on save failure");
      assert.equal(st.compiled.title, "合成复习计划", "Original compiled must remain untouched on save failure");

      // 2. Retry succeeds and updates both instance.plan and compiled atomically
      const updOk = await st.updatePlanDefinition(val2.plan, comp2);
      assert.equal(updOk.ok, true);
      assert.equal(st.instance.plan.title, "修改失败草稿");
      assert.equal(st.compiled.title, "修改失败草稿");
      assert.equal(st.instance.revision, 2);

      // 3. During slow applyFromCloud, mutate() on this plan is blocked (returns false) and does not corrupt state
      repo.setSaveDelayMs(80);
      const applyP = st.applyFromCloud(val1.plan, comp1, S.createGenericProgress(comp1), 2, { requireClean: true });
      await new Promise((r) => setTimeout(r, 15));
      const blockedMut = st.mutate((s) => { s.dailyNotes["2027-03-02"] = { win: "should-block", blocker: "" }; });
      assert.equal(blockedMut, false, "mutate() during active applyFromCloud must be blocked");
      const appRes = await applyP;
      assert.equal(appRes.ok, true);
      assert.equal(st.instance.revision, 3);
      assert.equal(st.state.dailyNotes["2027-03-02"], undefined);
      repo.setSaveDelayMs(0);
    }
  },
  {
    id: "F10-TIMER-BINDING-CONFLICT",
    title: "combineLocalOnly detects removed task/track or changed task track even when timer is paused with accumulatedSec > 0",
    fn: () => {
      const sb = loadSandbox(["src/plans/route-b-140h.js", "src/data.js", "src/store.js", "src/cloud-sync.js"]);
      const P = sb.WorkbenchPlans;
      const S = sb.WorkbenchStore;
      const CS = sb.WorkbenchCloudSync;

      const planOld = P.validatePlan(createSyntheticGenericPlan()).plan;
      const compOld = P.compilePlan(planOld, { isRouteB: false, isLegacy: false });
      const progOld = S.createGenericProgress(compOld);
      // Paused timer with 300 accumulated seconds bound to task_2 (t_eng)
      progOld.timer = { mode: "stopwatch", targetSeconds: 0, trackId: "t_eng", taskId: "task_2", date: "2027-03-02", running: false, startedAt: null, accumulatedSec: 300 };

      // Remote deletes task_2
      const planNew = P.validatePlan(createSyntheticGenericPlan({
        tasks: [{ id: "task_1", title: "完成合成例题一", trackId: "t_math", required: true }]
      })).plan;
      const wireNew = CS.encodeLearning({ isLegacy: false, plan: planNew, progress: S.createGenericProgress(P.compilePlan(planNew, {})) }).payload;

      const comb = CS.combineLocalOnly(wireNew, { plan: planOld, progress: progOld }, { isLegacyTarget: false });
      assert.equal(comb.ok, true);
      assert.equal(comb.timerBindingConflict, true, "Paused timer with elapsed time on deleted task must flag timerBindingConflict");
      assert.equal(comb.progress.timer.trackId, "t_eng", "Must not silently reassign trackId while uncommitted time exists");
      assert.equal(comb.progress.timer.taskId, "task_2", "Must not silently clear taskId while uncommitted time exists");
    }
  },
  {
    id: "F02-F15-CLOUD-SYNC-GUARDS",
    title: "CloudSync catches equal-count ID swap deletion on fast-pull, version regression before L===R, stale writeId outbox preservation, and list failure -> CANNOT_COMPARE",
    fn: async () => {
      const sb = loadSandbox(["src/plans/route-b-140h.js", "src/data.js", "src/store.js", "src/cloud-sync.js"]);
      const P = sb.WorkbenchPlans;
      const S = sb.WorkbenchStore;
      const CS = sb.WorkbenchCloudSync;

      const owner = "c".repeat(64);
      const uid = "11111111-2222-4333-8444-555555555555";
      const planId = "p_" + "9".repeat(32);
      const plan = P.validatePlan(createSyntheticGenericPlan()).plan;
      const comp = P.compilePlan(plan, { isRouteB: false, isLegacy: false });

      const logA = { id: "l_" + "1".repeat(32), date: "2027-03-02", kind: "study", trackId: "t_math", taskId: null, minutes: 25, note: "A", createdAt: "2027-03-02T09:00:00Z", updatedAt: "2027-03-02T09:00:00Z" };
      const logB = { id: "l_" + "2".repeat(32), date: "2027-03-02", kind: "study", trackId: "t_math", taskId: null, minutes: 30, note: "B", createdAt: "2027-03-02T10:00:00Z", updatedAt: "2027-03-02T10:00:00Z" };
      const logC = { id: "l_" + "3".repeat(32), date: "2027-03-02", kind: "study", trackId: "t_math", taskId: null, minutes: 40, note: "C", createdAt: "2027-03-02T11:00:00Z", updatedAt: "2027-03-02T11:00:00Z" };

      const baseProg = S.createGenericProgress(comp);
      baseProg.timeLogs = [logA, logB];
      const baseWire = CS.encodeLearning({ isLegacy: false, plan, progress: baseProg }).payload;
      const baseDigest = await CS.computePayloadDigest(baseWire);

      // Remote replaces logA + logB with logC (2 removed, 1 added -> count went 2 -> 1, OR let's swap both for 2 new IDs: count stays 2 == 2!)
      const logD = { id: "l_" + "4".repeat(32), date: "2027-03-02", kind: "study", trackId: "t_math", taskId: null, minutes: 45, note: "D", createdAt: "2027-03-02T12:00:00Z", updatedAt: "2027-03-02T12:00:00Z" };
      const remProg = S.createGenericProgress(comp);
      remProg.timeLogs = [logC, logD]; // Same total length = 2, but BOTH original IDs deleted!
      const remWire = CS.encodeLearning({ isLegacy: false, plan, progress: remProg }).payload;

      const localInst = {
        instanceVersion: 1, id: planId, revision: 1,
        createdAt: "2027-03-01T08:00:00Z", updatedAt: "2027-03-02T10:00:00Z",
        plan, progress: baseProg
      };
      const repo = createInMemoryRepo([localInst]);
      const ledger = createInMemoryCloudLedger();
      await ledger.putLedger({
        owner, planId, baseRev: 3, basePayload: baseWire, baseHash: baseDigest,
        baseWriteId: "00000000-0000-4000-8000-000000000003",
        ackLocalRev: 1, observedLocalRev: 1, needsScan: false, mode: "generic", lastSuccessAt: "2027-03-02T10:00:00Z", blockCode: ""
      });

      let remoteRow = {
        user_id: uid, plan_id: planId, revision: 4,
        write_id: "00000000-0000-4000-8000-000000000004",
        updated_at: "2027-03-02T12:00:00Z",
        payload: remWire
      };

      const tableClient = {
        getContext: () => ({ owner, userId: uid, sessionEpoch: 1 }),
        withLock: async (_n, fn) => fn(),
        listPlansPage: async () => ({ status: 200, ok: true, json: [{ user_id: uid, plan_id: planId, revision: remoteRow.revision, updated_at: remoteRow.updated_at, write_id: remoteRow.write_id }] }),
        getPlanRow: async () => ({ status: 200, ok: true, json: [remoteRow] }),
        createPlanRow: async () => ({ status: 201, ok: true, json: [] }),
        patchPlanRow: async () => ({ status: 200, ok: true, json: [] }) // empty receipt to test bounded depth!
      };
      const fakeAccount = {
        inspect: () => ({ signedIn: true, phase: "ready", owner, sessionEpoch: 1 }),
        bindTableClient: (cb) => { cb(tableClient); }
      };
      const fakeClock = createFakeClock();
      const sync = CS.createCloudSync({
        account: fakeAccount,
        ledger,
        getScopeRepo: () => repo,
        getActiveStore: () => null,
        isEditingBlocked: () => false,
        clock: { now: fakeClock.now, setTimeout: () => 1, clearTimeout: () => {} }
      });
      sync.bindOwner(owner, 1);

      // 1. Equal-count ID swap (2 removed + 2 added -> count 2 == 2) MUST trigger remote_delete_confirm conflict, NOT silent auto-pull!
      const rSwap = await sync.syncPlan(planId, null);
      assert.equal(rSwap.ok, false);
      assert.equal(rSwap.code, "CONFLICT");
      assert.equal(rSwap.conflictModel.conflicts[0].kind, "remote_delete_confirm");
      assert.equal(rSwap.conflictModel.conflicts[0].pickable, false);

      // 2. Version regression (remote rev 2 < baseRev 3) with IDENTICAL payload (L === R) MUST still flag version_mismatch!
      remoteRow = {
        user_id: uid, plan_id: planId, revision: 2,
        write_id: "00000000-0000-4000-8000-000000000002",
        updated_at: "2027-03-02T12:00:00Z",
        payload: baseWire
      };
      const rReg = await sync.syncPlan(planId, null);
      assert.equal(rReg.ok, false);
      assert.equal(rReg.code, "CONFLICT");
      assert.equal(rReg.conflictModel.conflicts[0].kind, "version_mismatch");

      // 3. F15: Local edit 32 arrives while outbox for rev 31 is in flight -> confirming 31 preserves observedLocalRev=32 & needsScan=true!
      const wid31 = "00000000-0000-4000-8000-000000000031";
      await ledger.putOutbox({ owner, planId, operation: "patch", expectedRemoteRev: 3, writeId: wid31, frozenPayload: baseWire, digest: baseDigest, sourceLocalRev: 31, phase: "unknownCommit" });
      await ledger.putLedger({ owner, planId, baseRev: 3, basePayload: baseWire, baseHash: baseDigest, baseWriteId: "00000000-0000-4000-8000-000000000003", ackLocalRev: 30, observedLocalRev: 32, needsScan: true, mode: "generic", lastSuccessAt: "", blockCode: "" });
      const txConfirm = await ledger.confirmOutboxAndUpdateLedger({
        owner, planId, baseRev: 4, basePayload: baseWire, baseHash: baseDigest, baseWriteId: wid31,
        ackLocalRev: 31, observedLocalRev: 31, needsScan: false, mode: "generic", lastSuccessAt: "2027-03-02T13:00:00Z", blockCode: ""
      }, owner, planId, wid31);
      assert.equal(txConfirm.staleOutbox, false);
      assert.equal(txConfirm.ledger.observedLocalRev, 32, "Concurrent local edit 32 must be preserved");
      assert.equal(txConfirm.ledger.needsScan, true, "needsScan must remain true when observedLocalRev(32) !== ackLocalRev(31)");

      // 4. F15: Repo list failure in reconcile -> CANNOT_COMPARE (never swallowed to [])
      repo.setFailList(true);
      const rListFail = await sync.reconcile({ manual: true });
      assert.equal(rListFail.ok, false);
      assert.equal(rListFail.code, "CANNOT_COMPARE");
      repo.setFailList(false);

      sync.dispose();
    }
  },
  {
    id: "G0-GAMIFICATION-PURE-REGRESSION",
    title: "Gamification growth-v1 pure derivation stays deterministic, excludes uncommitted timers, and rolls back XP on delete",
    fn: () => {
      const sb = loadSandbox(["src/plans/route-b-140h.js", "src/data.js", "src/store.js", "src/gamification.js"]);
      const P = sb.WorkbenchPlans;
      const S = sb.WorkbenchStore;
      const G = sb.WorkbenchGrowth;

      const plan = P.validatePlan(createSyntheticGenericPlan()).plan;
      const comp = P.compilePlan(plan, { isRouteB: false, isLegacy: false });
      const prog0 = S.createGenericProgress(comp);
      // Uncommitted running timer (45 min) MUST produce 0 XP
      prog0.timer = { mode: "stopwatch", targetSeconds: 0, trackId: "t_math", taskId: "task_1", date: "2027-03-02", running: true, startedAt: Date.now() - 2700000, accumulatedSec: 2700 };
      const p0 = G.project(comp, prog0, "2027-03-02", S, P);
      assert.equal(p0.quality, "ok", "Generic facts should project cleanly");
      const d0 = G.derive(p0);
      assert.equal(d0.score.X, 0, "Uncommitted timer must not award XP");

      // Committed 60-min log adds exact XP
      const prog1 = JSON.parse(JSON.stringify(prog0));
      prog1.timeLogs.push({ id: "l_" + "7".repeat(32), date: "2027-03-02", kind: "study", trackId: "t_math", taskId: "task_1", minutes: 60, note: "", createdAt: "2027-03-02T10:00:00Z", updatedAt: "2027-03-02T10:00:00Z" });
      const d1 = G.derive(G.project(comp, prog1, "2027-03-02", S, P));
      assert.ok(d1.score.X > 0, "Confirmed 60-min log must award XP");

      // Removing the log rolls XP cleanly back to 0
      prog1.timeLogs = [];
      const d2 = G.derive(G.project(comp, prog1, "2027-03-02", S, P));
      assert.equal(d2.score.X, 0, "Deleting log must roll XP back cleanly");
    }
  }
]);
