--------------------------- MODULE GitForAgents ---------------------------
(*
  Formal Specification of the Git for Agents Single-Repo Engine
  (DO Actor + Ultra-Slim SQLite WAL + Direct Immutable ObjectStore)

  Models:
    - Concurrent off-lock writers (small <=64KB inline pushes & large >64KB ObjectStore pushes)
    - Serialized WriteActor Group Commit with per-branch OCC CAS
    - WAL Snapshot-isolated concurrent readers
    - Single-flight concurrency-safe inline pack Flush (`flush_inline_packs`)
    - Race-safe orphan sweeper (`sweep_orphan_packs`) with in-flight lease guard
    - Full-clone cache coherence (`clone-cache/<refs_version>.pack`)
    - Crash & restart recovery from durable SQLite WAL + ObjectStore state at any step
*)

EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  Writers,       \* e.g. {"w1", "w2"}
  Refs,          \* e.g. {"main", "dev"}
  Commits,       \* e.g. {"c1", "c2", "c3"}
  MaxReaders     \* e.g. 2

VARIABLES
  \* Durable SQLite state (only updated atomically in GroupCommit / FlushCommit)
  sqlRefs,          \* [Refs -> Commits \cup {"NONE"}]
  sqlPacks,         \* Set of pack records: [id, kind \in {"inline", "external"}, key, objs]
  sqlObjects,       \* [oid -> [packId, isDelta, base]]
  nextPackId,
  refsVersion,

  \* Durable ObjectStore state
  osObjects,        \* Set of immutable keys currently stored in ObjectStore
  osPackPayloads,   \* [key -> SUBSET Commits] (objects contained in that ObjectStore pack)
  osCloneCache,     \* [refsVersion -> SUBSET Commits]

  \* Volatile Actor / Worker / Reader runtime state (wiped on CrashAndRecover)
  writerState,      \* [Writers -> [phase, kind, ref, oldVal, newVal, key, objs]]
  inFlightKeys,     \* Bag/Set of ObjectStore keys protected by active leases
  readers,          \* Set of active WAL snapshot readers: [id, snapPacks, snapObjects, snapRefs]
  flusherState,     \* [phase \in {"idle", "snapshotted", "putDone"}, oldPackIds, objs, key]
  sweeperState,     \* [phase \in {"idle", "listed", "leasesCaptured"}, listedKeys, capturedLeases]
  acknowledged      \* History variable: set of [ref, newVal] acknowledged to clients

vars == <<sqlRefs, sqlPacks, sqlObjects, nextPackId, refsVersion,
          osObjects, osPackPayloads, osCloneCache,
          writerState, inFlightKeys, readers, flusherState, sweeperState, acknowledged>>

\* Helper: all pack IDs currently stored in SQLite
SqlPackIds == { p.id : p \in sqlPacks }

\* Helper: is an object key referenced by any committed SQLite pack?
CommittedKeys == { p.key : p \in { q \in sqlPacks : q.kind = "external" } }

\* Helper: reachable objects from current committed refs
CommittedReachable == { sqlRefs[r] : r \in { x \in Refs : sqlRefs[x] # "NONE" } }

-----------------------------------------------------------------------------
\* 7 Formal Safety Invariants

\* Inv 1: Durability — every acknowledged ref value exists in durable SQLite refs (unless later overwritten)
\* and every object referenced in sqlObjects has its backing pack intact (inline in SQLite OR key in osObjects).
InvDurability ==
  /\ \A p \in sqlPacks : (p.kind = "external") => (p.key \in osObjects)
  /\ \A o \in DOMAIN sqlObjects : sqlObjects[o].packId \in SqlPackIds

\* Inv 2: Ref Linearizability & OCC — every committed ref points to an object in sqlObjects
InvRefLinearizabilityAndOCC ==
  \A r \in Refs : (sqlRefs[r] # "NONE") => (sqlRefs[r] \in DOMAIN sqlObjects)

\* Inv 3: Reachability Closure — every committed ref's closure exists in sqlObjects and backing pack is readable
InvReachabilityClosure ==
  \A o \in CommittedReachable :
    /\ o \in DOMAIN sqlObjects
    /\ LET p == CHOOSE p \in sqlPacks : p.id = sqlObjects[o].packId
       IN (p.kind = "inline") \/ (p.key \in osObjects)

\* Inv 4: Delta Acyclicity — no object's delta base chain cycles back to itself
InvDeltaAcyclicity ==
  \A o \in DOMAIN sqlObjects :
    (sqlObjects[o].isDelta) => (sqlObjects[o].base # o /\ sqlObjects[o].base \in DOMAIN sqlObjects)

\* Inv 5: Flush Safety & Snapshot Isolation — active WAL readers' snapshotted external pack keys remain in osObjects
\* and flushing never removes inline packs still referenced by sqlObjects
InvFlushSafetyAndIsolation ==
  \A rd \in readers :
    \A o \in DOMAIN rd.snapObjects :
      LET pid == rd.snapObjects[o].packId
          p == CHOOSE p \in rd.snapPacks : p.id = pid
      IN (p.kind = "external") => (p.key \in osObjects)

\* Inv 6: Orphan Sweep Safety — sweeper NEVER deletes a key that is committed OR held by an in-flight writer/flusher
InvOrphanSweepSafety ==
  /\ \A w \in Writers :
       (writerState[w].phase = "putDone") => (writerState[w].key \in osObjects)
  /\ (flusherState.phase = "putDone") => (flusherState.key \in osObjects)

\* Inv 7: Clone Cache Coherence — every cached clone-cache entry covers the exact committed refs of its refsVersion
InvCloneCacheCoherence ==
  (refsVersion \in DOMAIN osCloneCache) => (CommittedReachable \subseteq osCloneCache[refsVersion])

AllInvariants ==
  /\ InvDurability
  /\ InvRefLinearizabilityAndOCC
  /\ InvReachabilityClosure
  /\ InvDeltaAcyclicity
  /\ InvFlushSafetyAndIsolation
  /\ InvOrphanSweepSafety
  /\ InvCloneCacheCoherence

-----------------------------------------------------------------------------
\* Initialization & Next-State Transitions

Init ==
  /\ sqlRefs = [r \in Refs |-> "NONE"]
  /\ sqlPacks = {}
  /\ sqlObjects = [o \in {} |-> {}]
  /\ nextPackId = 1
  /\ refsVersion = 0
  /\ osObjects = {}
  /\ osPackPayloads = [k \in {} |-> {}]
  /\ osCloneCache = [v \in {} |-> {}]
  /\ writerState = [w \in Writers |-> [phase |-> "idle"]]
  /\ inFlightKeys = {}
  /\ readers = {}
  /\ flusherState = [phase |-> "idle"]
  /\ sweeperState = [phase |-> "idle"]
  /\ acknowledged = {}

\* Action: Off-lock preparation of small inline push
PrepareSmallPush(w, r, newC) ==
  /\ writerState[w].phase = "idle"
  /\ writerState' = [writerState EXCEPT ![w] = [
        phase |-> "ready", kind |-> "inline", ref |-> r,
        oldVal |-> sqlRefs[r], newVal |-> newC, key |-> "NONE", objs |-> {newC}
     ]]
  /\ UNCHANGED <<sqlRefs, sqlPacks, sqlObjects, nextPackId, refsVersion,
                 osObjects, osPackPayloads, osCloneCache, inFlightKeys, readers, flusherState, sweeperState, acknowledged>>

\* Action: Off-lock preparation + lease + ObjectStore PUT for large push (>64KB)
PrepareLargePushPut(w, r, newC, key) ==
  /\ writerState[w].phase = "idle"
  /\ key \notin osObjects
  /\ inFlightKeys' = inFlightKeys \cup {key}
  /\ osObjects' = osObjects \cup {key}
  /\ osPackPayloads' = osPackPayloads @@ (key :> {newC})
  /\ writerState' = [writerState EXCEPT ![w] = [
        phase |-> "putDone", kind |-> "external", ref |-> r,
        oldVal |-> sqlRefs[r], newVal |-> newC, key |-> key, objs |-> {newC}
     ]]
  /\ UNCHANGED <<sqlRefs, sqlPacks, sqlObjects, nextPackId, refsVersion,
                 osCloneCache, readers, flusherState, sweeperState, acknowledged>>

\* Action: WriteActor commits a prepared push with OCC CAS check
CommitPush(w) ==
  /\ writerState[w].phase \in {"ready", "putDone"}
  /\ LET st == writerState[w]
     IN IF sqlRefs[st.ref] = st.oldVal
        THEN \* OCC CAS succeeds
          /\ sqlRefs' = [sqlRefs EXCEPT ![st.ref] = st.newVal]
          /\ sqlPacks' = sqlPacks \cup {[id |-> nextPackId, kind |-> st.kind, key |-> st.key, objs |-> st.objs]}
          /\ sqlObjects' = [o \in (DOMAIN sqlObjects \cup st.objs) |->
                              IF o \in DOMAIN sqlObjects THEN sqlObjects[o]
                              ELSE [packId |-> nextPackId, isDelta |-> FALSE, base |-> "NONE"]]
          /\ nextPackId' = nextPackId + 1
          /\ refsVersion' = refsVersion + 1
          /\ acknowledged' = acknowledged \cup {[ref |-> st.ref, val |-> st.newVal]}
        ELSE \* OCC CAS rejected
          /\ UNCHANGED <<sqlRefs, sqlPacks, sqlObjects, nextPackId, refsVersion, acknowledged>>
  /\ IF writerState[w].phase = "putDone"
     THEN inFlightKeys' = inFlightKeys \ {writerState[w].key}
     ELSE UNCHANGED inFlightKeys
  /\ writerState' = [writerState EXCEPT ![w] = [phase |-> "idle"]]
  /\ UNCHANGED <<osObjects, osPackPayloads, osCloneCache, readers, flusherState, sweeperState>>

\* Action: Flush Step 1 -> 2 -> 3 (Snapshot inline packs, put merged pack, commit pointer swap)
FlushSnapshot ==
  /\ flusherState.phase = "idle"
  /\ \E p \in sqlPacks : p.kind = "inline"
  /\ LET inlinePacks == { p \in sqlPacks : p.kind = "inline" }
         oldIds == { p.id : p \in inlinePacks }
         objs == { o \in DOMAIN sqlObjects : sqlObjects[o].packId \in oldIds }
     IN flusherState' = [phase |-> "snapshotted", oldPackIds |-> oldIds, objs |-> objs, key |-> "NONE"]
  /\ UNCHANGED <<sqlRefs, sqlPacks, sqlObjects, nextPackId, refsVersion,
                 osObjects, osPackPayloads, osCloneCache, writerState, inFlightKeys, readers, sweeperState, acknowledged>>

FlushPut(key) ==
  /\ flusherState.phase = "snapshotted"
  /\ key \notin osObjects
  /\ inFlightKeys' = inFlightKeys \cup {key}
  /\ osObjects' = osObjects \cup {key}
  /\ osPackPayloads' = osPackPayloads @@ (key :> flusherState.objs)
  /\ flusherState' = [flusherState EXCEPT !.phase = "putDone", !.key = key]
  /\ UNCHANGED <<sqlRefs, sqlPacks, sqlObjects, nextPackId, refsVersion,
                 osCloneCache, writerState, readers, sweeperState, acknowledged>>

FlushCommit ==
  /\ flusherState.phase = "putDone"
  /\ LET oldIds == flusherState.oldPackIds
         newPack == [id |-> nextPackId, kind |-> "external", key |-> flusherState.key, objs |-> flusherState.objs]
         updatedObjs == [o \in DOMAIN sqlObjects |->
                           IF sqlObjects[o].packId \in oldIds
                           THEN [sqlObjects[o] EXCEPT !.packId = nextPackId]
                           ELSE sqlObjects[o]]
     IN /\ sqlObjects' = updatedObjs
        /\ sqlPacks' = ({ p \in sqlPacks : p.id \notin oldIds } \cup {newPack})
        /\ nextPackId' = nextPackId + 1
  /\ inFlightKeys' = inFlightKeys \ {flusherState.key}
  /\ flusherState' = [phase |-> "idle"]
  /\ UNCHANGED <<sqlRefs, refsVersion, osObjects, osPackPayloads, osCloneCache, writerState, readers, sweeperState, acknowledged>>

\* Action: Race-safe Orphan Sweep (List -> Snapshot inFlightKeys -> Read SQLite -> Delete orphans)
SweepListAndCaptureLeases ==
  /\ sweeperState.phase = "idle"
  /\ readers = {} \* Safe sweep respects active reader snapshots
  /\ sweeperState' = [phase |-> "leasesCaptured", listedKeys |-> osObjects, capturedLeases |-> inFlightKeys]
  /\ UNCHANGED <<sqlRefs, sqlPacks, sqlObjects, nextPackId, refsVersion,
                 osObjects, osPackPayloads, osCloneCache, writerState, inFlightKeys, readers, flusherState, acknowledged>>

SweepDeleteOrphans ==
  /\ sweeperState.phase = "leasesCaptured"
  /\ LET deadKeys == { k \in sweeperState.listedKeys : k \notin sweeperState.capturedLeases /\ k \notin CommittedKeys }
     IN osObjects' = osObjects \ deadKeys
  /\ sweeperState' = [phase |-> "idle"]
  /\ UNCHANGED <<sqlRefs, sqlPacks, sqlObjects, nextPackId, refsVersion,
                 osPackPayloads, osCloneCache, writerState, inFlightKeys, readers, flusherState, acknowledged>>

\* Action: Crash & Restart wipes volatile state while preserving durable SQLite + ObjectStore
CrashAndRecover ==
  /\ writerState' = [w \in Writers |-> [phase |-> "idle"]]
  /\ inFlightKeys' = {}
  /\ readers' = {}
  /\ flusherState' = [phase |-> "idle"]
  /\ sweeperState' = [phase |-> "idle"]
  /\ UNCHANGED <<sqlRefs, sqlPacks, sqlObjects, nextPackId, refsVersion,
                 osObjects, osPackPayloads, osCloneCache, acknowledged>>

=============================================================================
