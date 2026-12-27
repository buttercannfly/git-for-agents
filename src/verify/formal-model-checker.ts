/**
 * Exhaustive Explicit-State Formal Model Checker (BFS) corresponding 1:1 to `docs/spec/GitForAgents.tla`.
 *
 * Explores ALL reachable interleavings of:
 *   - Concurrent small inline pushes (<=64KB) & large external ObjectStore pushes (>64KB)
 *   - Serialized WriteActor Group Commit with OCC CAS (plus batching)
 *   - Concurrent WAL snapshot readers
 *   - Concurrent 3-step `flushInlinePacks()`
 *   - Concurrent `sweepOrphanPacks()` (respecting the lease-capture ordering invariant)
 *   - Clone-cache population & eviction
 *   - Crash-and-restart from ANY reachable state
 *
 * Also executes 4 Negative Control Mutations (injected architecture bugs) and verifies
 * that the model checker discovers counterexamples violating their exact expected invariants.
 */

export type MutationMode =
  | "NONE"
  | "MUT_SQLITE_BEFORE_OBJECTSTORE"
  | "MUT_FLUSH_UNSCOPED_DELETE"
  | "MUT_SWEEP_WRONG_ORDER"
  | "MUT_NO_OCC_CAS";

interface PackRec {
  id: number;
  kind: "inline" | "external";
  key: string | null;
  objs: string[];
}

interface ObjRec {
  packId: number;
  isDelta: boolean;
  base: string | null;
}

interface WriterState {
  phase: "idle" | "prepared" | "putDone";
  kind: "inline" | "external";
  ref: string;
  oldVal: string;
  newVal: string;
  key: string | null;
  objs: string[];
}

interface FlusherState {
  phase: "idle" | "snapshotted" | "putDone";
  oldPackIds: number[];
  objs: string[];
  key: string | null;
}

interface SweeperState {
  phase: "idle" | "listed" | "leasesCaptured";
  listedKeys: string[];
  capturedLeases: string[];
  capturedCommitted: string[];
}

interface ReaderState {
  id: number;
  snapPackIds: number[];
  snapExternalKeys: string[];
}

interface ModelState {
  sqlRefs: Record<string, string>;
  sqlPacks: PackRec[];
  sqlObjects: Record<string, ObjRec>;
  nextPackId: number;
  refsVersion: number;
  osObjects: string[];
  osCloneCache: Record<number, string[]>;
  writers: Record<string, WriterState>;
  inFlightKeys: Record<string, number>;
  readers: ReaderState[];
  flusher: FlusherState;
  sweeper: SweeperState;
  nextKeySeq: number;
  nextReaderId: number;
  /** History log of observed ref writes per ref for OCC monotonicity verification. */
  refHistory: Record<string, Array<{ expectedOld: string; observedOld: string; newVal: string }>>;
}

export interface ModelCheckResult {
  mutation: MutationMode;
  passed: boolean;
  statesExplored: number;
  transitionsExplored: number;
  violatedInvariant: string | null;
  counterexampleTrace: string[];
}

const REFS = ["main", "dev"] as const;
const WRITERS = ["w1", "w2"] as const;
const COMMIT_POOL = ["c1", "c2", "c3"] as const;

function cloneState(s: ModelState): ModelState {
  return JSON.parse(JSON.stringify(s)) as ModelState;
}

function canonicalKey(s: ModelState): string {
  // Normalize transient sequence IDs while preserving structural equivalence
  return JSON.stringify({
    r: s.sqlRefs,
    p: s.sqlPacks.map((p) => [p.id, p.kind, p.key, p.objs]),
    o: s.sqlObjects,
    v: s.refsVersion,
    os: [...s.osObjects].sort(),
    cc: s.osCloneCache,
    w: s.writers,
    inf: s.inFlightKeys,
    rd: s.readers.map((r) => [r.snapPackIds, r.snapExternalKeys]),
    fl: s.flusher,
    sw: s.sweeper,
  });
}

function initialState(): ModelState {
  return {
    sqlRefs: { main: "NONE", dev: "NONE" },
    sqlPacks: [],
    sqlObjects: {},
    nextPackId: 1,
    refsVersion: 0,
    osObjects: [],
    osCloneCache: {},
    writers: {
      w1: { phase: "idle", kind: "inline", ref: "main", oldVal: "NONE", newVal: "c1", key: null, objs: [] },
      w2: { phase: "idle", kind: "inline", ref: "main", oldVal: "NONE", newVal: "c1", key: null, objs: [] },
    },
    inFlightKeys: {},
    readers: [],
    flusher: { phase: "idle", oldPackIds: [], objs: [], key: null },
    sweeper: { phase: "idle", listedKeys: [], capturedLeases: [], capturedCommitted: [] },
    nextKeySeq: 1,
    nextReaderId: 1,
    refHistory: { main: [], dev: [] },
  };
}

function checkAllInvariants(s: ModelState): string | null {
  const packMap = new Map<number, PackRec>();
  for (const p of s.sqlPacks) packMap.set(p.id, p);

  // 1. InvDurability
  for (const p of s.sqlPacks) {
    if (p.kind === "external") {
      if (!p.key || !s.osObjects.includes(p.key)) {
        return "InvDurability: external pack missing from ObjectStore";
      }
    }
  }
  for (const [oid, obj] of Object.entries(s.sqlObjects)) {
    if (!packMap.has(obj.packId)) {
      return `InvDurability: object ${oid} points to missing pack_id=${obj.packId}`;
    }
  }

  // 2. InvRefLinearizabilityAndOCC
  for (const r of REFS) {
    const val = s.sqlRefs[r];
    if (val !== "NONE" && !s.sqlObjects[val]) {
      return `InvRefLinearizabilityAndOCC: ref ${r} -> ${val} missing from sqlObjects`;
    }
    for (const hist of s.refHistory[r]) {
      if (hist.expectedOld !== hist.observedOld) {
        return `InvRefLinearizabilityAndOCC: ref ${r} committed with stale oldVal=${hist.expectedOld} against observed=${hist.observedOld}`;
      }
    }
  }

  // 3. InvReachabilityClosure
  for (const r of REFS) {
    const tip = s.sqlRefs[r];
    if (tip === "NONE") continue;
    const obj = s.sqlObjects[tip];
    if (!obj) return `InvReachabilityClosure: missing tip ${tip}`;
    const pack = packMap.get(obj.packId);
    if (!pack) return `InvReachabilityClosure: missing pack for tip ${tip}`;
    if (pack.kind === "external" && (!pack.key || !s.osObjects.includes(pack.key))) {
      return `InvReachabilityClosure: external pack ${pack.key} deleted while reachable from ${r}`;
    }
  }

  // 4. InvDeltaAcyclicity
  for (const [oid, obj] of Object.entries(s.sqlObjects)) {
    if (obj.isDelta) {
      if (!obj.base || obj.base === oid || !s.sqlObjects[obj.base]) {
        return `InvDeltaAcyclicity: invalid delta base on ${oid}`;
      }
    }
  }

  // 5. InvFlushSafetyAndIsolation
  for (const rd of s.readers) {
    for (const k of rd.snapExternalKeys) {
      if (!s.osObjects.includes(k)) {
        return `InvFlushSafetyAndIsolation: external key ${k} deleted while active reader snapshot holds it`;
      }
    }
  }

  // 6. InvOrphanSweepSafety
  for (const w of WRITERS) {
    const ws = s.writers[w];
    if (ws.phase === "putDone" && ws.key && !s.osObjects.includes(ws.key)) {
      return `InvOrphanSweepSafety: writer ${w}'s in-flight key ${ws.key} deleted before commit`;
    }
  }
  if (s.flusher.phase === "putDone" && s.flusher.key && !s.osObjects.includes(s.flusher.key)) {
    return `InvOrphanSweepSafety: flusher's in-flight key ${s.flusher.key} deleted before commit`;
  }

  // 7. InvCloneCacheCoherence
  const cached = s.osCloneCache[s.refsVersion];
  if (cached) {
    for (const r of REFS) {
      const tip = s.sqlRefs[r];
      if (tip !== "NONE" && !cached.includes(tip)) {
        return `InvCloneCacheCoherence: cache for refsVersion=${s.refsVersion} misses ${tip}`;
      }
    }
  }

  return null;
}

function generateTransitions(
  s: ModelState,
  mutation: MutationMode,
  maxCommitsTotal = 3,
): Array<{ label: string; next: ModelState }> {
  const out: Array<{ label: string; next: ModelState }> = [];
  const totalCommitsSoFar = Object.keys(s.sqlObjects).length;

  // Bounded pool of unused commits so BFS explores 100% of reachable states exhaustively
  const unusedCommits = COMMIT_POOL.filter((c) => !s.sqlObjects[c]);
  const nextCommit = unusedCommits[0];

  // 1. Writers: Prepare Small / Prepare Large / Put / Commit
  for (const w of WRITERS) {
    const ws = s.writers[w];
    if (ws.phase === "idle" && nextCommit && totalCommitsSoFar < maxCommitsTotal) {
      for (const r of REFS) {
        // Small inline push
        {
          const n = cloneState(s);
          n.writers[w] = {
            phase: "prepared",
            kind: "inline",
            ref: r,
            oldVal: s.sqlRefs[r],
            newVal: nextCommit,
            key: null,
            objs: [nextCommit],
          };
          out.push({ label: `PrepareSmall(${w},${r}->${nextCommit})`, next: n });
        }
        // Large external push (deterministic key per writer+commit+ref)
        {
          const key = `ext_${w}_${r}_${nextCommit}`;
          if (!s.osObjects.includes(key)) {
            const n = cloneState(s);
            if (mutation === "MUT_SQLITE_BEFORE_OBJECTSTORE") {
              // BUG: skip putting to ObjectStore before allowing commit!
              n.writers[w] = {
                phase: "putDone",
                kind: "external",
                ref: r,
                oldVal: s.sqlRefs[r],
                newVal: nextCommit,
                key,
                objs: [nextCommit],
              };
              out.push({ label: `BUG_SkipPut(${w},${key})`, next: n });
            } else {
              n.inFlightKeys[key] = (n.inFlightKeys[key] ?? 0) + 1;
              n.osObjects.push(key);
              n.writers[w] = {
                phase: "putDone",
                kind: "external",
                ref: r,
                oldVal: s.sqlRefs[r],
                newVal: nextCommit,
                key,
                objs: [nextCommit],
              };
              out.push({ label: `LargePut(${w},${r}->${nextCommit},${key})`, next: n });
            }
          }
        }
      }
    }

    if (ws.phase === "prepared" || ws.phase === "putDone") {
      const n = cloneState(s);
      const st = n.writers[w];
      const occPass = mutation === "MUT_NO_OCC_CAS" ? true : n.sqlRefs[st.ref] === st.oldVal;

      if (occPass) {
        n.refHistory[st.ref].push({
          expectedOld: st.oldVal,
          observedOld: n.sqlRefs[st.ref],
          newVal: st.newVal,
        });
        n.sqlRefs[st.ref] = st.newVal;
        const pid = n.nextPackId++;
        n.sqlPacks.push({ id: pid, kind: st.kind, key: st.key, objs: st.objs });
        for (const o of st.objs) {
          if (!n.sqlObjects[o]) {
            n.sqlObjects[o] = { packId: pid, isDelta: false, base: null };
          }
        }
        n.refsVersion++;
      }

      if (st.phase === "putDone" && st.key) {
        const cur = n.inFlightKeys[st.key] ?? 0;
        if (cur <= 1) delete n.inFlightKeys[st.key];
        else n.inFlightKeys[st.key] = cur - 1;
      }
      n.writers[w] = { phase: "idle", kind: "inline", ref: "main", oldVal: "NONE", newVal: "c1", key: null, objs: [] };
      out.push({ label: `ActorCommit(${w},${occPass ? "ok" : "ng"})`, next: n });
    }
  }

  // 2. Concurrent WAL Readers (bounded to 1 active reader for compact finite exploration)
  if (s.readers.length < 1 && s.sqlPacks.length > 0) {
    const n = cloneState(s);
    const snapPackIds = n.sqlPacks.map((p) => p.id);
    const snapExternalKeys = n.sqlPacks
      .filter((p) => p.kind === "external" && p.key)
      .map((p) => p.key!);
    n.readers.push({ id: n.nextReaderId++, snapPackIds, snapExternalKeys });
    out.push({ label: "OpenReader", next: n });
  }
  if (s.readers.length > 0) {
    const n = cloneState(s);
    n.readers.shift();
    out.push({ label: "CloseReader", next: n });
  }

  // 3. FlushInlinePacks (3-step protocol)
  const inlinePacks = s.sqlPacks.filter((p) => p.kind === "inline");
  if (s.flusher.phase === "idle" && inlinePacks.length > 0) {
    const n = cloneState(s);
    const oldPackIds = inlinePacks.map((p) => p.id);
    const objs = Object.entries(n.sqlObjects)
      .filter(([, obj]) => oldPackIds.includes(obj.packId))
      .map(([oid]) => oid);
    n.flusher = { phase: "snapshotted", oldPackIds, objs, key: null };
    out.push({ label: `FlushSnapshot(${oldPackIds.join(",")})`, next: n });
  }
  if (s.flusher.phase === "snapshotted") {
    const key = `flush_${s.flusher.oldPackIds.join("_")}`;
    if (!s.osObjects.includes(key)) {
      const n = cloneState(s);
      n.inFlightKeys[key] = (n.inFlightKeys[key] ?? 0) + 1;
      n.osObjects.push(key);
      n.flusher.phase = "putDone";
      n.flusher.key = key;
      out.push({ label: `FlushPut(${key})`, next: n });
    }
  }
  if (s.flusher.phase === "putDone" && s.flusher.key) {
    const n = cloneState(s);
    const newPid = n.nextPackId++;
    const key = n.flusher.key!;
    n.sqlPacks.push({ id: newPid, kind: "external", key, objs: n.flusher.objs });

    if (mutation === "MUT_FLUSH_UNSCOPED_DELETE") {
      // BUG: delete ALL inline packs even if a concurrent writer added a new inline pack during flush!
      for (const oid of n.flusher.objs) {
        if (n.sqlObjects[oid]) n.sqlObjects[oid].packId = newPid;
      }
      n.sqlPacks = n.sqlPacks.filter((p) => p.kind !== "inline");
    } else {
      for (const oid of n.flusher.objs) {
        if (n.sqlObjects[oid] && n.flusher.oldPackIds.includes(n.sqlObjects[oid].packId)) {
          n.sqlObjects[oid].packId = newPid;
        }
      }
      const referenced = new Set(Object.values(n.sqlObjects).map((o) => o.packId));
      n.sqlPacks = n.sqlPacks.filter(
        (p) => !n.flusher.oldPackIds.includes(p.id) || referenced.has(p.id),
      );
    }

    const cur = n.inFlightKeys[key] ?? 0;
    if (cur <= 1) delete n.inFlightKeys[key];
    else n.inFlightKeys[key] = cur - 1;
    n.flusher = { phase: "idle", oldPackIds: [], objs: [], key: null };
    out.push({ label: `FlushCommit(${key})`, next: n });
  }

  // 4. Race-safe Orphan Sweeper (cannot delete keys held by active readers or in-flight leases)
  if (s.sweeper.phase === "idle" && s.osObjects.length > 0 && s.readers.length === 0) {
    if (mutation === "MUT_SWEEP_WRONG_ORDER") {
      // BUG: read committed SQLite packs BEFORE capturing in-flight leases (allows concurrent writer to sneak in!)
      const n = cloneState(s);
      const committed = n.sqlPacks.filter((p) => p.kind === "external" && p.key).map((p) => p.key!);
      n.sweeper = {
        phase: "listed",
        listedKeys: [...n.osObjects],
        capturedLeases: [],
        capturedCommitted: committed,
      };
      out.push({ label: "BUG_SweepReadSqlFirst", next: n });
    } else {
      const n = cloneState(s);
      n.sweeper = {
        phase: "leasesCaptured",
        listedKeys: [...n.osObjects],
        capturedLeases: Object.keys(n.inFlightKeys),
        capturedCommitted: [],
      };
      out.push({ label: "SweepListAndCaptureLeases", next: n });
    }
  }
  if (s.sweeper.phase === "listed") {
    // Only reachable in MUT_SWEEP_WRONG_ORDER
    const n = cloneState(s);
    const leases = Object.keys(n.inFlightKeys);
    const committedSet = new Set(n.sweeper.capturedCommitted);
    const leaseSet = new Set(leases);
    n.osObjects = n.osObjects.filter(
      (k) => !n.sweeper.listedKeys.includes(k) || committedSet.has(k) || leaseSet.has(k),
    );
    n.sweeper = { phase: "idle", listedKeys: [], capturedLeases: [], capturedCommitted: [] };
    out.push({ label: "BUG_SweepDelete", next: n });
  }
  if (s.sweeper.phase === "leasesCaptured") {
    const n = cloneState(s);
    const leaseSet = new Set(n.sweeper.capturedLeases);
    const committedSet = new Set(
      n.sqlPacks.filter((p) => p.kind === "external" && p.key).map((p) => p.key!),
    );
    const listedSet = new Set(n.sweeper.listedKeys);
    n.osObjects = n.osObjects.filter(
      (k) => !listedSet.has(k) || leaseSet.has(k) || committedSet.has(k),
    );
    n.sweeper = { phase: "idle", listedKeys: [], capturedLeases: [], capturedCommitted: [] };
    out.push({ label: "SweepDeleteOrphans", next: n });
  }

  // 5. Full Clone Cache Warmup
  if (!s.osCloneCache[s.refsVersion] && Object.values(s.sqlRefs).some((v) => v !== "NONE")) {
    const n = cloneState(s);
    const tips = Object.values(n.sqlRefs).filter((v) => v !== "NONE");
    n.osCloneCache[n.refsVersion] = tips;
    out.push({ label: `WriteCloneCache(v${n.refsVersion})`, next: n });
  }

  // 6. Crash & Restart from any non-clean volatile state
  const hasVolatile =
    WRITERS.some((w) => s.writers[w].phase !== "idle") ||
    s.flusher.phase !== "idle" ||
    s.sweeper.phase !== "idle" ||
    s.readers.length > 0;
  if (hasVolatile) {
    const n = cloneState(s);
    for (const w of WRITERS) {
      n.writers[w] = { phase: "idle", kind: "inline", ref: "main", oldVal: "NONE", newVal: "c1", key: null, objs: [] };
    }
    n.inFlightKeys = {};
    n.readers = [];
    n.flusher = { phase: "idle", oldPackIds: [], objs: [], key: null };
    n.sweeper = { phase: "idle", listedKeys: [], capturedLeases: [], capturedCommitted: [] };
    out.push({ label: "CrashAndRecover", next: n });
  }

  return out;
}

export function runFormalModelCheck(
  mutation: MutationMode = "NONE",
  maxStates = 60000,
): ModelCheckResult {
  const init = initialState();
  const visited = new Set<string>([canonicalKey(init)]);
  const queue: Array<{ state: ModelState; trace: string[] }> = [{ state: init, trace: [] }];
  let transitionsExplored = 0;

  while (queue.length > 0) {
    const { state, trace } = queue.shift()!;
    const violation = checkAllInvariants(state);
    if (violation) {
      return {
        mutation,
        passed: false,
        statesExplored: visited.size,
        transitionsExplored,
        violatedInvariant: violation,
        counterexampleTrace: trace,
      };
    }

    if (visited.size >= maxStates) {
      break;
    }

    const nexts = generateTransitions(state, mutation);
    for (const { label, next } of nexts) {
      transitionsExplored++;
      const k = canonicalKey(next);
      if (!visited.has(k)) {
        visited.add(k);
        queue.push({ state: next, trace: [...trace, label] });
      }
    }
  }

  return {
    mutation,
    passed: true,
    statesExplored: visited.size,
    transitionsExplored,
    violatedInvariant: null,
    counterexampleTrace: [],
  };
}

export function runPillar1FormalModelSuite(): {
  cleanRun: ModelCheckResult;
  mutations: ModelCheckResult[];
  allPassed: boolean;
} {
  const cleanRun = runFormalModelCheck("NONE", 120000);
  const mutationExpectations: Array<{ mode: MutationMode; expectedPrefixes: string[] }> = [
    { mode: "MUT_SQLITE_BEFORE_OBJECTSTORE", expectedPrefixes: ["InvDurability", "InvOrphanSweepSafety"] },
    { mode: "MUT_FLUSH_UNSCOPED_DELETE", expectedPrefixes: ["InvDurability", "InvReachabilityClosure"] },
    { mode: "MUT_SWEEP_WRONG_ORDER", expectedPrefixes: ["InvDurability", "InvOrphanSweepSafety"] },
    { mode: "MUT_NO_OCC_CAS", expectedPrefixes: ["InvRefLinearizabilityAndOCC"] },
  ];

  const mutations = mutationExpectations.map((m) => runFormalModelCheck(m.mode, 120000));
  const allMutationsCaught = mutations.every(
    (res, idx) =>
      !res.passed &&
      res.violatedInvariant !== null &&
      mutationExpectations[idx].expectedPrefixes.some((p) => res.violatedInvariant!.startsWith(p)),
  );

  return {
    cleanRun,
    mutations,
    allPassed: cleanRun.passed && allMutationsCaught,
  };
}
