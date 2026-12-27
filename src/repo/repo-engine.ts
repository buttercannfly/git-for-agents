import crypto from "node:crypto";
import path from "node:path";
import zlib from "node:zlib";
import type { DatabaseSync } from "node:sqlite";
import { GitForAgentsConfig } from "../config.js";
import { applyDelta } from "../git/delta.js";
import {
  OBJ_BLOB,
  OBJ_COMMIT,
  OBJ_TAG,
  OBJ_TREE,
  isGitlinkMode,
  parseTag,
  parseTree,
  typeNumToName,
} from "../git/objects.js";
import {
  ZERO_OID_HEX,
  bytesToHex,
  hexToBytes,
  isHexOid,
  isValidRefName,
} from "../git/oid.js";
import {
  ExternalBaseObject,
  PackWorkerPool,
  PreparedPush,
  RefUpdateCommand,
  prepareIncomingPush,
} from "../git/pack-parser.js";
import {
  PackMetaRecord,
  PackWriteStats,
  StoredObjectLocation,
  buildPackFromLocations,
  coalesceRanges,
} from "../git/pack-writer.js";
import { ObjectStore } from "../storage/object-store.js";
import { SqlitePool } from "./sqlite-pool.js";
import {
  PushCommitOutcome,
  RefsSnapshot,
  RepoWriteActor,
  readRefsSnapshotFromDb,
} from "./write-actor.js";

export interface UploadPackRequestSpec {
  wants: string[];
  haves: string[];
  clientShallows: string[];
  deepen: number;
  deepenSince?: number;
  deepenNot?: string[];
  includeTag?: boolean;
}

export interface UploadPackComputation {
  packBytes: Uint8Array;
  objectCount: number;
  acks: string[];
  shallows: string[];
  unshallows: string[];
  stats: PackWriteStats;
  refsVersion: string;
}

export interface FlushOutcome {
  flushed: boolean;
  oldPackCount: number;
  objectCount: number;
  newObjectKey: string | null;
}

export interface SweepOutcome {
  deletedPackKeys: string[];
  deletedCacheKeys: string[];
  deletedTempFiles: number;
}

export interface RepoStats {
  repoId: string;
  dbPath: string;
  refsCount: number;
  packsTotal: number;
  packsInline: number;
  packsExternal: number;
  inlineBytes: number;
  objectsCount: number;
  commitsCount: number;
  readQueryCount: number;
  cloneCacheHits: number;
  cloneCacheMisses: number;
  writeActor: RepoWriteActor["metrics"];
}

interface CommitRow {
  oidHex: string;
  treeHex: string;
  generation: number;
  parentHexes: string[];
  committerTs: number;
}

/**
 * Isolated per-repository DO Actor Engine:
 * - Own `.sqlite` WAL database + WAL read-only snapshot pool
 * - Single serialized Write Actor with Group Commit + per-branch OCC CAS
 * - Direct ObjectStore integration under `repos/<repoId>/`
 * - In-flight ObjectStore key lease tracking so `sweepOrphanPacks` is race-free
 */
export class RepoEngine {
  public readonly writeActor: RepoWriteActor;
  private readonly inFlightKeys = new Map<string, number>();
  private refsSnapshotCache: RefsSnapshot;
  private peeledTagsCache: { refsVersion: string; map: Map<string, string> } | null = null;
  private flushPromise: Promise<FlushOutcome> | null = null;
  private activeOps = 0;
  private onIdleCallbacks: Array<() => void> = [];
  private closed = false;
  public cloneCacheHits = 0;
  public cloneCacheMisses = 0;

  private constructor(
    public readonly repoId: string,
    public readonly dbPath: string,
    public readonly config: GitForAgentsConfig,
    public readonly pool: SqlitePool,
    public readonly objectStore: ObjectStore,
    public readonly workerPool: PackWorkerPool,
  ) {
    this.refsSnapshotCache = readRefsSnapshotFromDb(this.pool.writer);
    this.writeActor = new RepoWriteActor(
      this.pool.writer,
      this.config.groupCommitMaxBatch,
      (snapshot, inlineStats) => {
        this.refsSnapshotCache = snapshot;
        if (
          this.config.autoFlush &&
          !this.closed &&
          !this.flushPromise &&
          (inlineStats.inlineBytes > this.config.flushInlineBytesThreshold ||
            inlineStats.inlineCount > this.config.flushInlineCountThreshold)
        ) {
          void this.flushInlinePacks().catch(() => {
            // background auto-flush errors are observable via stats/manual flush
          });
        }
      },
    );
  }

  static async open(
    repoId: string,
    config: GitForAgentsConfig,
    objectStore: ObjectStore,
    workerPool: PackWorkerPool,
  ): Promise<RepoEngine> {
    if (!repoId || repoId.includes("..") || repoId.includes("/") || repoId.includes("\\") || repoId.includes("\0")) {
      throw new Error(`Invalid repository id: ${repoId}`);
    }
    const dbPath = path.join(config.dataDir, "db", `${repoId}.sqlite`);
    const pool = await SqlitePool.open(dbPath, config.readPoolSize);
    return new RepoEngine(repoId, dbPath, config, pool, objectStore, workerPool);
  }

  get isIdle(): boolean {
    return this.activeOps === 0 && !this.flushPromise;
  }

  acquireOpLease(onBecameIdle?: () => void): () => void {
    this.activeOps++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeOps = Math.max(0, this.activeOps - 1);
      if (this.activeOps === 0) {
        if (onBecameIdle) onBecameIdle();
        const cbs = this.onIdleCallbacks.splice(0);
        for (const cb of cbs) cb();
      }
    };
  }

  private waitForIdle(): Promise<void> {
    if (this.activeOps === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.onIdleCallbacks.push(resolve);
    });
  }

  getRefsSnapshotCached(): RefsSnapshot {
    return this.refsSnapshotCache;
  }

  async refreshRefsSnapshot(): Promise<RefsSnapshot> {
    const snap = await this.pool.withReadSnapshot((db) => readRefsSnapshotFromDb(db));
    this.refsSnapshotCache = snap;
    return snap;
  }

  private acquireKeyLease(key: string): () => void {
    this.inFlightKeys.set(key, (this.inFlightKeys.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = this.inFlightKeys.get(key) ?? 0;
      if (cur <= 1) {
        this.inFlightKeys.delete(key);
      } else {
        this.inFlightKeys.set(key, cur - 1);
      }
    };
  }

  /**
   * Read-only object loader for a given SQLite WAL snapshot DB handle.
   */
  private createSnapshotAccess(db: DatabaseSync) {
    const stmtGetObj = db.prepare(
      "SELECT oid, obj_type, raw_len, entry_size, pack_id, zlib_offset, zlib_len, is_delta, delta_base_oid FROM objects WHERE oid = ?",
    );
    const stmtGetPack = db.prepare(
      "SELECT pack_id, is_inline, object_key, byte_len, data FROM packs WHERE pack_id = ?",
    );
    const stmtHasObj = db.prepare("SELECT 1 AS ok FROM objects WHERE oid = ?");
    const stmtGetCommit = db.prepare(
      "SELECT oid, tree_oid, generation, parents, committer_ts FROM commits WHERE oid = ?",
    );

    const packCache = new Map<number, PackMetaRecord>();
    const packBytesCache = new Map<number, Uint8Array>();
    const prefetchedZlib = new Map<string, Uint8Array>();
    const decodedTreeCache = new Map<string, { body: Uint8Array; deltaDepth: number }>();
    const DECODED_TREE_CACHE_LIMIT = 25_000;

    const getPackMeta = (packId: number): PackMetaRecord => {
      const hit = packCache.get(packId);
      if (hit) return hit;
      const row = stmtGetPack.get(packId) as
        | {
            pack_id: number;
            is_inline: number;
            object_key: string | null;
            byte_len: number;
            data: Uint8Array | null;
          }
        | undefined;
      if (!row) {
        throw new Error(`Missing pack_id=${packId} in packs table`);
      }
      const rec: PackMetaRecord = {
        packId: Number(row.pack_id),
        isInline: row.is_inline === 1,
        objectKey: row.object_key,
        byteLen: Number(row.byte_len),
        data: row.data,
      };
      packCache.set(packId, rec);
      return rec;
    };

    const getObjectLocation = (oidHex: string): StoredObjectLocation | null => {
      const row = stmtGetObj.get(hexToBytes(oidHex)) as
        | {
            oid: Uint8Array;
            obj_type: number;
            raw_len: number;
            entry_size: number;
            pack_id: number;
            zlib_offset: number;
            zlib_len: number;
            is_delta: number;
            delta_base_oid: Uint8Array | null;
          }
        | undefined;
      if (!row) return null;
      return {
        oid: new Uint8Array(row.oid),
        oidHex,
        objType: Number(row.obj_type),
        rawLen: Number(row.raw_len),
        entrySize: Number(row.entry_size),
        packId: Number(row.pack_id),
        zlibOffset: Number(row.zlib_offset),
        zlibLen: Number(row.zlib_len),
        isDelta: row.is_delta === 1,
        deltaBaseOid: row.delta_base_oid ? new Uint8Array(row.delta_base_oid) : null,
        deltaBaseHex: row.delta_base_oid ? bytesToHex(row.delta_base_oid) : null,
      };
    };

    const readCompressedSlice = async (loc: StoredObjectLocation): Promise<Uint8Array> => {
      const pre = prefetchedZlib.get(loc.oidHex);
      if (pre) return pre;
      const meta = getPackMeta(loc.packId);
      if (meta.isInline) {
        if (!meta.data) throw new Error(`Inline pack ${loc.packId} has null data`);
        return meta.data.subarray(loc.zlibOffset, loc.zlibOffset + loc.zlibLen);
      }
      if (!meta.objectKey) throw new Error(`External pack ${loc.packId} missing objectKey`);
      const cached = packBytesCache.get(loc.packId);
      if (cached) {
        return cached.subarray(loc.zlibOffset, loc.zlibOffset + loc.zlibLen);
      }
      if (meta.byteLen <= 512 * 1024) {
        const full = await this.objectStore.get(meta.objectKey);
        packBytesCache.set(loc.packId, full);
        return full.subarray(loc.zlibOffset, loc.zlibOffset + loc.zlibLen);
      }
      return this.objectStore.getRange(meta.objectKey, loc.zlibOffset, loc.zlibLen);
    };

    const prefetchObjects = async (oidHexes: string[]): Promise<void> => {
      const queuedHexes = new Set<string>();
      const externalItems: Array<{ packId: number; oidHex: string; zlibOffset: number; zlibLen: number }> = [];

      for (const rootHex of oidHexes) {
        let cursor: string | null = rootHex;
        while (cursor !== null) {
          if (decodedTreeCache.has(cursor) || queuedHexes.has(cursor)) break;
          queuedHexes.add(cursor);
          const loc = getObjectLocation(cursor);
          if (!loc) break;
          if (!prefetchedZlib.has(cursor)) {
            const meta = getPackMeta(loc.packId);
            if (meta.isInline) {
              if (meta.data) {
                prefetchedZlib.set(cursor, meta.data.subarray(loc.zlibOffset, loc.zlibOffset + loc.zlibLen));
              }
            } else if (meta.byteLen <= 512 * 1024) {
              let cachedPack = packBytesCache.get(loc.packId);
              if (!cachedPack && meta.objectKey) {
                cachedPack = await this.objectStore.get(meta.objectKey);
                packBytesCache.set(loc.packId, cachedPack);
              }
              if (cachedPack) {
                prefetchedZlib.set(cursor, cachedPack.subarray(loc.zlibOffset, loc.zlibOffset + loc.zlibLen));
              }
            } else {
              externalItems.push({
                packId: loc.packId,
                oidHex: cursor,
                zlibOffset: loc.zlibOffset,
                zlibLen: loc.zlibLen,
              });
            }
          }
          cursor = loc.isDelta ? loc.deltaBaseHex : null;
        }
      }

      if (externalItems.length === 0) return;

      const byPack = new Map<number, Array<{ oidHex: string; objIdx: number; zlibOffset: number; zlibLen: number }>>();
      for (const item of externalItems) {
        let arr = byPack.get(item.packId);
        if (!arr) {
          arr = [];
          byPack.set(item.packId, arr);
        }
        arr.push({
          oidHex: item.oidHex,
          objIdx: arr.length,
          zlibOffset: item.zlibOffset,
          zlibLen: item.zlibLen,
        });
      }

      for (const [packId, items] of byPack.entries()) {
        const meta = getPackMeta(packId);
        if (!meta.objectKey) {
          throw new Error(`External pack ${packId} missing objectKey`);
        }
        const groups = coalesceRanges(items);
        for (const g of groups) {
          const spanLen = g.end - g.start;
          const buf = await this.objectStore.getRange(meta.objectKey, g.start, spanLen);
          for (const it of g.items) {
            const oidHex = items[it.objIdx].oidHex;
            const relStart = it.zlibOffset - g.start;
            prefetchedZlib.set(oidHex, buf.subarray(relStart, relStart + it.zlibLen));
          }
        }
      }
    };

    const readObjectFull = async (
      oidHex: string,
    ): Promise<{ oid: Uint8Array; objType: number; body: Uint8Array; deltaDepth: number } | null> => {
      const cachedTree = decodedTreeCache.get(oidHex);
      if (cachedTree) {
        const firstLoc = getObjectLocation(oidHex);
        if (!firstLoc) return null;
        return {
          oid: firstLoc.oid,
          objType: OBJ_TREE,
          body: cachedTree.body,
          deltaDepth: cachedTree.deltaDepth,
        };
      }

      const chain: StoredObjectLocation[] = [];
      const seen = new Set<string>();
      let cursor: string | null = oidHex;
      let baseBody: Uint8Array | null = null;
      let baseDepth = 0;
      let objType = 0;

      while (cursor !== null) {
        if (seen.has(cursor)) {
          throw new Error(`Delta cycle in DB at ${cursor}`);
        }
        seen.add(cursor);
        const treeHit = decodedTreeCache.get(cursor);
        if (treeHit) {
          baseBody = treeHit.body;
          baseDepth = treeHit.deltaDepth;
          objType = OBJ_TREE;
          break;
        }
        const loc = getObjectLocation(cursor);
        if (!loc) return null;
        if (!loc.isDelta) {
          const z = await readCompressedSlice(loc);
          baseBody = new Uint8Array(zlib.inflateSync(z));
          objType = loc.objType;
          if (objType === OBJ_TREE && decodedTreeCache.size < DECODED_TREE_CACHE_LIMIT) {
            decodedTreeCache.set(cursor, { body: baseBody, deltaDepth: 0 });
          }
          break;
        }
        chain.push(loc);
        cursor = loc.deltaBaseHex;
      }

      if (!baseBody) {
        throw new Error(`Orphan delta chain in DB at ${oidHex}`);
      }

      let current = baseBody;
      let curDepth = baseDepth;
      for (let i = chain.length - 1; i >= 0; i--) {
        const loc = chain[i];
        const z = await readCompressedSlice(loc);
        const deltaBytes = new Uint8Array(zlib.inflateSync(z));
        current = applyDelta(current, deltaBytes);
        curDepth++;
        if (objType === OBJ_TREE && decodedTreeCache.size < DECODED_TREE_CACHE_LIMIT) {
          decodedTreeCache.set(loc.oidHex, { body: current, deltaDepth: curDepth });
        }
      }

      const firstLoc = getObjectLocation(oidHex)!;
      return {
        oid: firstLoc.oid,
        objType,
        body: current,
        deltaDepth: curDepth,
      };
    };

    const getCommit = (oidHex: string): CommitRow | null => {
      const row = stmtGetCommit.get(hexToBytes(oidHex)) as
        | {
            oid: Uint8Array;
            tree_oid: Uint8Array;
            generation: number;
            parents: Uint8Array;
            committer_ts: number;
          }
        | undefined;
      if (!row) return null;
      const parentHexes: string[] = [];
      for (let off = 0; off + 20 <= row.parents.byteLength; off += 20) {
        parentHexes.push(bytesToHex(row.parents.subarray(off, off + 20)));
      }
      return {
        oidHex,
        treeHex: bytesToHex(row.tree_oid),
        generation: Number(row.generation),
        parentHexes,
        committerTs: Number(row.committer_ts),
      };
    };

    return {
      hasObject: (oidHex: string): boolean => Boolean(stmtHasObj.get(hexToBytes(oidHex))),
      getCommitGeneration: (oidHex: string): number | null => {
        const row = stmtGetCommit.get(hexToBytes(oidHex)) as { generation: number } | undefined;
        return row ? Number(row.generation) : null;
      },
      getPackMeta,
      getObjectLocation,
      prefetchObjects,
      readObjectFull,
      getCommit,
    };
  }

  /**
   * Write path (`git-receive-pack`):
   * 1. Off-lock multi-core pack verification + thin-pack completion + connectivity + commit-graph gen
   * 2. Two-tier placement: <=64KB inline SQLite, >64KB direct atomic ObjectStore PUT
   * 3. WriteActor Group Commit + per-branch OCC CAS
   */
  async receivePack(
    commands: RefUpdateCommand[],
    atomic: boolean,
    packBytes: Uint8Array | null,
  ): Promise<PushCommitOutcome> {
    if (this.closed) {
      throw new Error(`RepoEngine ${this.repoId} is closed`);
    }
    for (const cmd of commands) {
      if (!isValidRefName(cmd.refName)) {
        throw new Error(`Invalid ref name: ${cmd.refName}`);
      }
      if (!isHexOid(cmd.oldOidHex) || !isHexOid(cmd.newOidHex)) {
        throw new Error(`Invalid OID in command for ${cmd.refName}`);
      }
    }

    const core = await this.pool.withReadSnapshot(async (db) => {
      const snap = this.createSnapshotAccess(db);
      return prepareIncomingPush({
        workerPool: this.workerPool,
        packBytes,
        commands,
        atomic,
        maxDeltaDepth: this.config.maxDeltaDepth,
        readView: {
          hasObject: snap.hasObject,
          getCommitGeneration: snap.getCommitGeneration,
          resolveBaseObject: (oidHex): Promise<ExternalBaseObject | null> =>
            snap.readObjectFull(oidHex),
        },
      });
    });

    const isInline = !core.hasPack || !core.packBytes || core.packBytes.byteLength <= this.config.inlinePackThresholdBytes;
    let objectKey: string | null = null;
    let releaseLease: (() => void) | null = null;

    if (!isInline && core.packBytes && core.packSha1Hex) {
      objectKey = `repos/${this.repoId}/packs/${core.packSha1Hex}.pack`;
      releaseLease = this.acquireKeyLease(objectKey);
      try {
        await this.objectStore.put(objectKey, core.packBytes);
      } catch (err) {
        releaseLease();
        throw err;
      }
    }

    const prepared: PreparedPush = {
      ...core,
      isInline,
      objectKey,
    };

    try {
      return await this.writeActor.enqueuePush(prepared);
    } finally {
      if (releaseLease) {
        releaseLease();
      }
    }
  }

  /**
   * Read-only advertised OIDs check (HEAD, refs/*, and peeled annotated tags).
   */
  async getAdvertisedOids(): Promise<Set<string>> {
    return this.pool.withReadSnapshot(async (db) => {
      const snap = this.createSnapshotAccess(db);
      const refSnap = readRefsSnapshotFromDb(db);
      const oids = new Set<string>();
      for (const r of refSnap.refs) {
        oids.add(r.oidHex);
        const loc = snap.getObjectLocation(r.oidHex);
        if (loc && loc.objType === OBJ_TAG) {
          const peeled = await this.peelTagToTarget(r.oidHex, snap);
          if (peeled) oids.add(peeled);
        }
      }
      return oids;
    });
  }

  /**
   * Validate wanted OIDs:
   * Every want must either be an advertised ref tip (or peeled tag target), OR be a commit
   * reachable as an ancestor of a current ref tip (eliminating GET /info/refs -> POST TOCTOU races
   * on concurrent fast-forward pushes while still rejecting force-pushed orphaned commits).
   */
  async validateWants(wants: readonly string[]): Promise<string | null> {
    if (wants.length === 0) return null;
    return this.pool.withReadSnapshot(async (db) => {
      const snap = this.createSnapshotAccess(db);
      const refSnap = readRefsSnapshotFromDb(db);
      const advertised = new Set<string>();
      const tipCommits: string[] = [];

      for (const r of refSnap.refs) {
        advertised.add(r.oidHex);
        const loc = snap.getObjectLocation(r.oidHex);
        if (loc && loc.objType === OBJ_TAG) {
          const peeled = await this.peelTagToTarget(r.oidHex, snap);
          if (peeled) {
            advertised.add(peeled);
            if (snap.getCommit(peeled)) tipCommits.push(peeled);
          }
        } else if (loc && loc.objType === OBJ_COMMIT) {
          tipCommits.push(r.oidHex);
        }
      }

      for (const w of wants) {
        if (advertised.has(w)) continue;
        const targetCommit = snap.getCommit(w);
        if (!targetCommit) return w;

        // Check reachability from current ref tips bounded by generation >= targetCommit.generation
        const visited = new Set<string>();
        const stack = [...tipCommits];
        let found = false;
        while (stack.length > 0) {
          const cur = stack.pop()!;
          if (cur === w) {
            found = true;
            break;
          }
          if (visited.has(cur)) continue;
          visited.add(cur);
          const c = snap.getCommit(cur);
          if (!c || c.generation <= targetCommit.generation) continue;
          for (const pHex of c.parentHexes) {
            if (pHex === w) {
              found = true;
              break;
            }
            if (!visited.has(pHex)) stack.push(pHex);
          }
          if (found) break;
        }
        if (!found) return w;
      }
      return null;
    });
  }

  /**
   * Return map of annotated tag ref OID -> peeled target OID, cached by refsVersion
   * so warm Full Clone metadata advertisements never touch SQLite.
   */
  async getPeeledTagTargets(
    refs: ReadonlyArray<{ name: string; oidHex: string }>,
    refsVersion?: string,
  ): Promise<Map<string, string>> {
    const tagRefs = refs.filter((r) => r.name.startsWith("refs/tags/"));
    if (tagRefs.length === 0) return new Map();
    if (refsVersion && this.peeledTagsCache && this.peeledTagsCache.refsVersion === refsVersion) {
      return this.peeledTagsCache.map;
    }
    const map = await this.pool.withReadSnapshot(async (db) => {
      const snap = this.createSnapshotAccess(db);
      const out = new Map<string, string>();
      for (const r of tagRefs) {
        const loc = snap.getObjectLocation(r.oidHex);
        if (loc && loc.objType === OBJ_TAG) {
          const peeled = await this.peelTagToTarget(r.oidHex, snap);
          if (peeled) out.set(r.oidHex, peeled);
        }
      }
      return out;
    });
    if (refsVersion) {
      this.peeledTagsCache = { refsVersion, map };
    }
    return map;
  }

  private async peelTagToTarget(
    startHex: string,
    snap: ReturnType<RepoEngine["createSnapshotAccess"]>,
  ): Promise<string | null> {
    let cur = startHex;
    for (let i = 0; i < 10; i++) {
      const loc = snap.getObjectLocation(cur);
      if (!loc) return null;
      if (loc.objType !== OBJ_TAG) return cur;
      const obj = await snap.readObjectFull(cur);
      if (!obj) return null;
      cur = parseTag(obj.body).objectHex;
    }
    return null;
  }

  /**
   * Check which `haves` exist in the repository (used for v1 `multi_ack_detailed` and v2 `acknowledgments`).
   */
  async findCommonHaves(haves: string[]): Promise<string[]> {
    if (haves.length === 0) return [];
    return this.pool.withReadSnapshot((db) => {
      const snap = this.createSnapshotAccess(db);
      const common: string[] = [];
      for (const h of haves) {
        if (snap.hasObject(h)) common.push(h);
      }
      return common;
    });
  }

  /**
   * Lightweight shallow/unshallow boundary computation (touches only `commits` table, no pack reads).
   * Used by Protocol v1 round-1 negotiation when `deepen` is sent before `done`.
   */
  async computeShallowUpdates(req: UploadPackRequestSpec): Promise<{
    shallows: string[];
    unshallows: string[];
  }> {
    return this.pool.withReadSnapshot(async (db) => {
      const snap = this.createSnapshotAccess(db);
      const clientShallowsSet = new Set(req.clientShallows);
      const deepenNotSet = new Set(req.deepenNot ?? []);
      const wantCommits: string[] = [];
      const wantSet = new Set<string>();

      for (const w of req.wants) {
        let cur = w;
        for (let i = 0; i < 10; i++) {
          const loc = snap.getObjectLocation(cur);
          if (!loc) break;
          if (loc.objType === OBJ_COMMIT) {
            if (!wantSet.has(cur)) {
              wantSet.add(cur);
              wantCommits.push(cur);
            }
            break;
          }
          if (loc.objType === OBJ_TAG) {
            const obj = await snap.readObjectFull(cur);
            if (!obj) break;
            cur = parseTag(obj.body).objectHex;
            continue;
          }
          break;
        }
      }

      const minDepth = new Map<string, number>();
      const boundarySet = new Set<string>();
      const depthLimit = req.deepen > 0 ? req.deepen : 0x7fffffff;
      const queue: Array<{ oidHex: string; depth: number }> = [];

      for (const wc of wantCommits) {
        minDepth.set(wc, 1);
        queue.push({ oidHex: wc, depth: 1 });
      }

      let headIdx = 0;
      while (headIdx < queue.length) {
        const { oidHex, depth } = queue[headIdx++];
        const best = minDepth.get(oidHex);
        if (best !== undefined && depth > best) continue;

        const c = snap.getCommit(oidHex);
        if (!c) continue;
        if (req.deepenSince !== undefined && req.deepenSince > 0 && c.committerTs < req.deepenSince) continue;
        if (deepenNotSet.has(oidHex)) continue;

        const hasMoreParents = c.parentHexes.some((p) => snap.getCommit(p) !== null);
        if (depth >= depthLimit) {
          if (hasMoreParents) boundarySet.add(oidHex);
          continue;
        }
        boundarySet.delete(oidHex);

        for (const pHex of c.parentHexes) {
          if (deepenNotSet.has(pHex)) {
            boundarySet.add(oidHex);
            continue;
          }
          const pCommit = snap.getCommit(pHex);
          if (!pCommit) continue;
          if (req.deepenSince !== undefined && req.deepenSince > 0 && pCommit.committerTs < req.deepenSince) {
            boundarySet.add(oidHex);
            continue;
          }
          const nextDepth = depth + 1;
          const prevBest = minDepth.get(pHex);
          if (prevBest === undefined || nextDepth < prevBest) {
            minDepth.set(pHex, nextDepth);
            queue.push({ oidHex: pHex, depth: nextDepth });
          }
        }
      }

      const shallowVisited = new Set(minDepth.keys());
      const shallows = Array.from(boundarySet);
      const unshallows: string[] = [];
      for (const cs of clientShallowsSet) {
        if (shallowVisited.has(cs) && !boundarySet.has(cs)) {
          const c = snap.getCommit(cs);
          if (c && c.parentHexes.some((p) => shallowVisited.has(p))) {
            unshallows.push(cs);
          }
        }
      }
      return { shallows, unshallows };
    });
  }

  /**
   * Compute and assemble an upload-pack response inside a WAL read-only snapshot.
   * Uses the `commits` table (`generation`, `parents`, `tree_oid`) without decompressing commit objects.
   */
  async computeUploadPack(
    req: UploadPackRequestSpec,
    isFullClone: boolean,
  ): Promise<UploadPackComputation> {
    const result = await this.pool.withReadSnapshot(async (db) => {
      const snap = this.createSnapshotAccess(db);
      const refSnap = readRefsSnapshotFromDb(db);
      const clientShallowsSet = new Set(req.clientShallows);
      const deepenNotSet = new Set(req.deepenNot ?? []);

      // 1. Peel wants through annotated tags down to commit OIDs while collecting tag OIDs
      const wantTagOids: string[] = [];
      const wantNonCommitOids: string[] = [];
      const wantCommits: string[] = [];
      const wantCommitSet = new Set<string>();

      for (const w of req.wants) {
        let cur = w;
        let resolvedCommit: string | null = null;
        for (let i = 0; i < 10; i++) {
          const loc = snap.getObjectLocation(cur);
          if (!loc) throw new Error(`Unknown want OID ${w}`);
          if (loc.objType === OBJ_COMMIT) {
            resolvedCommit = cur;
            break;
          }
          if (loc.objType === OBJ_TAG) {
            wantTagOids.push(cur);
            const obj = await snap.readObjectFull(cur);
            if (!obj) throw new Error(`Missing tag ${cur}`);
            cur = parseTag(obj.body).objectHex;
            continue;
          }
          wantNonCommitOids.push(cur);
          break;
        }
        if (resolvedCommit && !wantCommitSet.has(resolvedCommit)) {
          wantCommitSet.add(resolvedCommit);
          wantCommits.push(resolvedCommit);
        }
      }

      const commonHaves: string[] = [];
      const haveCommitSeeds: string[] = [];
      for (const h of req.haves) {
        if (snap.hasObject(h)) {
          commonHaves.push(h);
          if (snap.getCommit(h)) {
            haveCommitSeeds.push(h);
          }
        }
      }

      // 2. Shallow / deepen boundary computation using `commits` table only
      const newShallows: string[] = [];
      const unshallows: string[] = [];
      let effectiveShallows: Set<string>;
      let shallowVisitedCommits: Set<string> | null = null;

      const hasDeepenModifier =
        req.deepen > 0 ||
        (req.deepenSince !== undefined && req.deepenSince > 0) ||
        deepenNotSet.size > 0;

      if (hasDeepenModifier) {
        const minDepth = new Map<string, number>();
        const boundarySet = new Set<string>();
        const depthLimit = req.deepen > 0 ? req.deepen : 0x7fffffff;
        const queue: Array<{ oidHex: string; depth: number }> = [];

        for (const wc of wantCommits) {
          minDepth.set(wc, 1);
          queue.push({ oidHex: wc, depth: 1 });
        }

        let headIdx = 0;
        while (headIdx < queue.length) {
          const { oidHex, depth } = queue[headIdx++];
          const best = minDepth.get(oidHex);
          if (best !== undefined && depth > best) continue;

          const c = snap.getCommit(oidHex);
          if (!c) continue;

          if (req.deepenSince !== undefined && req.deepenSince > 0 && c.committerTs < req.deepenSince) {
            continue;
          }
          if (deepenNotSet.has(oidHex)) {
            continue;
          }

          const hasMoreParents = c.parentHexes.some((p) => snap.getCommit(p) !== null);
          if (depth >= depthLimit) {
            if (hasMoreParents) {
              boundarySet.add(oidHex);
            }
            continue;
          }
          boundarySet.delete(oidHex);

          for (const pHex of c.parentHexes) {
            if (deepenNotSet.has(pHex)) {
              boundarySet.add(oidHex);
              continue;
            }
            const pCommit = snap.getCommit(pHex);
            if (!pCommit) continue;
            if (req.deepenSince !== undefined && req.deepenSince > 0 && pCommit.committerTs < req.deepenSince) {
              boundarySet.add(oidHex);
              continue;
            }
            const nextDepth = depth + 1;
            const prevBest = minDepth.get(pHex);
            if (prevBest === undefined || nextDepth < prevBest) {
              minDepth.set(pHex, nextDepth);
              queue.push({ oidHex: pHex, depth: nextDepth });
            }
          }
        }

        shallowVisitedCommits = new Set(minDepth.keys());
        for (const s of boundarySet) {
          newShallows.push(s);
        }
        for (const cs of clientShallowsSet) {
          if (shallowVisitedCommits.has(cs) && !boundarySet.has(cs)) {
            const c = snap.getCommit(cs);
            if (c && c.parentHexes.some((p) => shallowVisitedCommits!.has(p))) {
              unshallows.push(cs);
            }
          }
        }

        effectiveShallows = new Set(boundarySet);
        for (const cs of clientShallowsSet) {
          if (!unshallows.includes(cs) && !shallowVisitedCommits.has(cs)) {
            effectiveShallows.add(cs);
          }
        }
      } else {
        effectiveShallows = new Set(clientShallowsSet);
      }

      // 3. Determine commits client already holds (respecting clientShallows boundaries!) and commits to send
      const clientHasCommits = new Set<string>();
      const sendCommitSet = new Set<string>();

      if (clientShallowsSet.size === 0 && !hasDeepenModifier) {
        // Fast generation-guided priority-queue `paint_down_to_common`
        const FLAG_WANT = 1;
        const FLAG_HAVE = 2;
        const flags = new Map<string, number>();
        const heap: CommitRow[] = [];
        const inHeap = new Set<string>();
        let wantOnlyCount = 0;

        const pushCommit = (oidHex: string, addFlag: number): void => {
          const prev = flags.get(oidHex) ?? 0;
          const next = prev | addFlag;
          if (next === prev) return;
          flags.set(oidHex, next);
          if (inHeap.has(oidHex)) {
            if ((prev & FLAG_WANT) !== 0 && (prev & FLAG_HAVE) === 0 && (next & FLAG_HAVE) !== 0) {
              wantOnlyCount--;
            }
            return;
          }
          const c = snap.getCommit(oidHex);
          if (!c) return;
          inHeap.add(oidHex);
          heap.push(c);
          // Sift up (max-heap by generation)
          let idx = heap.length - 1;
          while (idx > 0) {
            const parent = (idx - 1) >> 1;
            if (heap[parent].generation >= heap[idx].generation) break;
            const tmp = heap[parent];
            heap[parent] = heap[idx];
            heap[idx] = tmp;
            idx = parent;
          }
          if ((next & FLAG_WANT) !== 0 && (next & FLAG_HAVE) === 0) {
            wantOnlyCount++;
          }
        };

        const popMax = (): CommitRow => {
          const top = heap[0];
          const last = heap.pop()!;
          if (heap.length > 0) {
            heap[0] = last;
            let idx = 0;
            while (true) {
              const l = idx * 2 + 1;
              const r = l + 1;
              let largest = idx;
              if (l < heap.length && heap[l].generation > heap[largest].generation) largest = l;
              if (r < heap.length && heap[r].generation > heap[largest].generation) largest = r;
              if (largest === idx) break;
              const tmp = heap[idx];
              heap[idx] = heap[largest];
              heap[largest] = tmp;
              idx = largest;
            }
          }
          inHeap.delete(top.oidHex);
          return top;
        };

        for (const wc of wantCommits) pushCommit(wc, FLAG_WANT);
        for (const hc of haveCommitSeeds) pushCommit(hc, FLAG_HAVE);

        while (heap.length > 0 && wantOnlyCount > 0) {
          const c = popMax();
          const f = flags.get(c.oidHex) ?? 0;
          if ((f & FLAG_WANT) !== 0 && (f & FLAG_HAVE) === 0) {
            wantOnlyCount--;
            sendCommitSet.add(c.oidHex);
          } else if ((f & FLAG_HAVE) !== 0) {
            clientHasCommits.add(c.oidHex);
          }
          for (const pHex of c.parentHexes) {
            pushCommit(pHex, f);
          }
        }
        // Any remaining items in heap that were marked HAVE are also client-held boundary commits
        for (const c of heap) {
          if (((flags.get(c.oidHex) ?? 0) & FLAG_HAVE) !== 0) {
            clientHasCommits.add(c.oidHex);
          }
        }
      } else {
        // Shallow / deepen / unshallow path:
        // Client holds ancestors of `haveCommitSeeds` EXCEPT it stops at `clientShallowsSet` (never walks past old graft!)
        const haveStack = [...haveCommitSeeds];
        while (haveStack.length > 0) {
          const cid = haveStack.pop()!;
          if (clientHasCommits.has(cid)) continue;
          clientHasCommits.add(cid);
          if (clientShallowsSet.has(cid)) continue; // Client truncated history here!
          const c = snap.getCommit(cid);
          if (!c) continue;
          for (const pHex of c.parentHexes) {
            if (!clientHasCommits.has(pHex)) haveStack.push(pHex);
          }
        }

        const wantVisited = new Set<string>();
        const wantStack = [...wantCommits];
        while (wantStack.length > 0) {
          const cid = wantStack.pop()!;
          if (wantVisited.has(cid)) continue;
          if (shallowVisitedCommits && !shallowVisitedCommits.has(cid)) continue;
          wantVisited.add(cid);

          if (!clientHasCommits.has(cid)) {
            sendCommitSet.add(cid);
          }
          if (effectiveShallows.has(cid)) continue;

          // If client holds `cid` AND no unshallows happened (and not shallow-deepening past `cid`),
          // we don't need to explore parents of `cid`.
          if (clientHasCommits.has(cid) && unshallows.length === 0 && !clientShallowsSet.has(cid)) {
            continue;
          }

          const c = snap.getCommit(cid);
          if (!c) continue;
          for (const pHex of c.parentHexes) {
            wantStack.push(pHex);
          }
        }
      }

      // 4. Collect known trees/blobs from client-held frontier commits & walk want trees via
      // paired BFS level batching + coalesced S3 range prefetching (skipping unchanged subtrees)
      const knownObjectSet = new Set<string>(commonHaves);
      const frontierHaveTrees = new Set<string>();
      for (const hc of haveCommitSeeds) {
        const c = snap.getCommit(hc);
        if (c) frontierHaveTrees.add(c.treeHex);
      }
      for (const ch of clientHasCommits) {
        const c = snap.getCommit(ch);
        if (c) frontierHaveTrees.add(c.treeHex);
      }

      const sendOidSet = new Set<string>();
      for (const cid of sendCommitSet) {
        sendOidSet.add(cid);
      }
      for (const tid of wantTagOids) {
        if (!knownObjectSet.has(tid)) sendOidSet.add(tid);
      }
      for (const oid of wantNonCommitOids) {
        if (!knownObjectSet.has(oid)) sendOidSet.add(oid);
      }

      // Optional `include-tag`: include annotated tags targeting any commit in sendCommitSet
      if (req.includeTag) {
        for (const r of refSnap.refs) {
          if (!r.name.startsWith("refs/tags/")) continue;
          if (knownObjectSet.has(r.oidHex) || sendOidSet.has(r.oidHex)) continue;
          const loc = snap.getObjectLocation(r.oidHex);
          if (loc && loc.objType === OBJ_TAG) {
            const target = await this.peelTagToTarget(r.oidHex, snap);
            if (target && sendCommitSet.has(target)) {
              sendOidSet.add(r.oidHex);
            }
          }
        }
      }

      const wantRootTrees = new Set<string>();
      for (const cid of sendCommitSet) {
        const c = snap.getCommit(cid);
        if (c) {
          wantRootTrees.add(c.treeHex);
        }
      }

      let levelWantByPath = new Map<string, Set<string>>();
      let levelHaveByPath = new Map<string, Set<string>>();
      if (wantRootTrees.size > 0) {
        levelWantByPath.set("", wantRootTrees);
        if (frontierHaveTrees.size > 0) {
          for (const hHex of frontierHaveTrees) {
            knownObjectSet.add(hHex);
          }
          levelHaveByPath.set("", frontierHaveTrees);
        }
      }

      while (levelWantByPath.size > 0) {
        const differingByPath = new Map<string, { wants: string[]; haves: Set<string> | undefined }>();
        const prefetchQueue: string[] = [];
        const queuedSet = new Set<string>();

        for (const [dirPath, wantSet] of levelWantByPath.entries()) {
          const haveSet = levelHaveByPath.get(dirPath);
          const differingWants: string[] = [];

          for (const wHex of wantSet) {
            if (sendOidSet.has(wHex)) continue;
            if (knownObjectSet.has(wHex)) continue;
            if (haveSet && haveSet.has(wHex)) {
              knownObjectSet.add(wHex);
              continue;
            }
            differingWants.push(wHex);
            if (!queuedSet.has(wHex)) {
              queuedSet.add(wHex);
              prefetchQueue.push(wHex);
            }
          }

          if (differingWants.length > 0) {
            differingByPath.set(dirPath, { wants: differingWants, haves: haveSet });
            if (haveSet) {
              for (const hHex of haveSet) {
                if (!queuedSet.has(hHex)) {
                  queuedSet.add(hHex);
                  prefetchQueue.push(hHex);
                }
              }
            }
          }
        }

        if (differingByPath.size === 0) break;

        await snap.prefetchObjects(prefetchQueue);

        const nextWantByPath = new Map<string, Set<string>>();
        const nextHaveByPath = new Map<string, Set<string>>();

        for (const [dirPath, { wants, haves }] of differingByPath.entries()) {
          const haveTreesByName = new Map<string, string[]>();

          if (haves) {
            for (const hHex of haves) {
              const hObj = await snap.readObjectFull(hHex);
              if (!hObj || hObj.objType !== OBJ_TREE) continue;
              const hEntries = parseTree(hObj.body);
              for (const e of hEntries) {
                if (isGitlinkMode(e.mode)) continue;
                knownObjectSet.add(e.oidHex);
                const loc = snap.getObjectLocation(e.oidHex);
                if (loc && loc.objType === OBJ_TREE) {
                  let arr = haveTreesByName.get(e.name);
                  if (!arr) {
                    arr = [];
                    haveTreesByName.set(e.name, arr);
                  }
                  arr.push(e.oidHex);
                }
              }
            }
          }

          for (const wHex of wants) {
            if (knownObjectSet.has(wHex) || sendOidSet.has(wHex)) continue;
            const loc = snap.getObjectLocation(wHex);
            if (!loc) throw new Error(`Missing tree ${wHex}`);
            sendOidSet.add(wHex);
            const obj = await snap.readObjectFull(wHex);
            if (!obj || obj.objType !== OBJ_TREE) {
              throw new Error(`Expected tree object for ${wHex}`);
            }
            const entries = parseTree(obj.body);
            for (const e of entries) {
              if (isGitlinkMode(e.mode)) continue;
              if (knownObjectSet.has(e.oidHex) || sendOidSet.has(e.oidHex)) continue;
              const childLoc = snap.getObjectLocation(e.oidHex);
              if (!childLoc) throw new Error(`Missing object ${e.oidHex} referenced in tree ${wHex}`);
              if (childLoc.objType === OBJ_TREE) {
                const childPath = dirPath ? `${dirPath}/${e.name}` : e.name;
                let wArr = nextWantByPath.get(childPath);
                if (!wArr) {
                  wArr = new Set<string>();
                  nextWantByPath.set(childPath, wArr);
                }
                wArr.add(e.oidHex);

                const pairedHaveTrees = haveTreesByName.get(e.name);
                if (pairedHaveTrees && pairedHaveTrees.length > 0) {
                  let hSet = nextHaveByPath.get(childPath);
                  if (!hSet) {
                    hSet = new Set<string>();
                    nextHaveByPath.set(childPath, hSet);
                  }
                  for (const ph of pairedHaveTrees) {
                    hSet.add(ph);
                  }
                }
              } else {
                sendOidSet.add(e.oidHex);
              }
            }
          }
        }

        levelWantByPath = nextWantByPath;
        levelHaveByPath = nextHaveByPath;
      }

      // 6. Fetch locations in physical (pack_id, zlib_offset) order & emit pack
      const locations: StoredObjectLocation[] = [];
      for (const oidHex of sendOidSet) {
        const loc = snap.getObjectLocation(oidHex);
        if (!loc) {
          throw new Error(`Missing object location for ${oidHex}`);
        }
        locations.push(loc);
      }

      const built = await buildPackFromLocations({
        objects: locations,
        getPackMeta: snap.getPackMeta,
        getObjectLocation: snap.getObjectLocation,
        objectStore: this.objectStore,
      });

      return {
        packBytes: built.packBytes,
        objectCount: locations.length,
        acks: commonHaves,
        shallows: newShallows,
        unshallows,
        stats: built.stats,
        refsVersion: refSnap.refsVersion,
      };
    });

    // On Full Clone miss, warm clone-cache/<refsVersion>.pack in ObjectStore
    if (isFullClone && result.refsVersion && !this.closed) {
      const cacheKey = `repos/${this.repoId}/clone-cache/${result.refsVersion}.pack`;
      const releaseLease = this.acquireKeyLease(cacheKey);
      try {
        await this.objectStore.put(cacheKey, result.packBytes);
      } finally {
        releaseLease();
      }
    }

    return result;
  }

  /**
   * Concurrency-safe SQLite slimming (`flush_inline_packs`, Section 5.3):
   * 1. Snapshot inline packs & referenced objects
   * 2. Build 1 self-contained packfile & atomically `put` to ObjectStore
   * 3. WriteActor updates only `pack_id IN (oldPackIds)` and deletes only unreferenced `oldPackIds`
   */
  async flushInlinePacks(): Promise<FlushOutcome> {
    if (this.flushPromise) {
      return this.flushPromise;
    }
    this.flushPromise = this.runFlushInlinePacks().finally(() => {
      this.flushPromise = null;
    });
    return this.flushPromise;
  }

  private async runFlushInlinePacks(): Promise<FlushOutcome> {
    const snapData = await this.pool.withReadSnapshot(async (db) => {
      const snap = this.createSnapshotAccess(db);
      const inlineRows = db
        .prepare("SELECT pack_id FROM packs WHERE is_inline = 1 ORDER BY pack_id ASC")
        .all() as Array<{ pack_id: number }>;
      if (inlineRows.length === 0) {
        return null;
      }
      const oldPackIds = inlineRows.map((r) => Number(r.pack_id));
      const placeholders = oldPackIds.map(() => "?").join(",");
      const objRows = db
        .prepare(
          `SELECT oid, obj_type, raw_len, entry_size, pack_id, zlib_offset, zlib_len, is_delta, delta_base_oid
           FROM objects WHERE pack_id IN (${placeholders})
           ORDER BY pack_id ASC, zlib_offset ASC`,
        )
        .all(...oldPackIds) as Array<{
        oid: Uint8Array;
        obj_type: number;
        raw_len: number;
        entry_size: number;
        pack_id: number;
        zlib_offset: number;
        zlib_len: number;
        is_delta: number;
        delta_base_oid: Uint8Array | null;
      }>;

      const locations: StoredObjectLocation[] = objRows.map((row) => ({
        oid: new Uint8Array(row.oid),
        oidHex: bytesToHex(row.oid),
        objType: Number(row.obj_type),
        rawLen: Number(row.raw_len),
        entrySize: Number(row.entry_size),
        packId: Number(row.pack_id),
        zlibOffset: Number(row.zlib_offset),
        zlibLen: Number(row.zlib_len),
        isDelta: row.is_delta === 1,
        deltaBaseOid: row.delta_base_oid ? new Uint8Array(row.delta_base_oid) : null,
        deltaBaseHex: row.delta_base_oid ? bytesToHex(row.delta_base_oid) : null,
      }));

      if (locations.length === 0) {
        return {
          oldPackIds,
          built: null,
        };
      }

      const built = await buildPackFromLocations({
        objects: locations,
        getPackMeta: snap.getPackMeta,
        getObjectLocation: snap.getObjectLocation,
        objectStore: this.objectStore,
      });

      return {
        oldPackIds,
        built,
      };
    });

    if (!snapData) {
      return { flushed: false, oldPackCount: 0, objectCount: 0, newObjectKey: null };
    }

    if (!snapData.built) {
      // Inline pack rows had 0 object references (e.g., all objects duplicated earlier packs)
      await this.writeActor.enqueueFlushCommit({
        objectKey: `repos/${this.repoId}/packs/empty-${crypto.randomBytes(4).toString("hex")}.pack`,
        byteLen: 0,
        objectCount: 0,
        packSha1: new Uint8Array(20),
        oldPackIds: snapData.oldPackIds,
        layouts: [],
      });
      return {
        flushed: true,
        oldPackCount: snapData.oldPackIds.length,
        objectCount: 0,
        newObjectKey: null,
      };
    }

    const { oldPackIds, built } = snapData;
    const objectKey = `repos/${this.repoId}/packs/${built.packSha1Hex}.pack`;
    const releaseLease = this.acquireKeyLease(objectKey);
    try {
      await this.objectStore.put(objectKey, built.packBytes);
      await this.writeActor.enqueueFlushCommit({
        objectKey,
        byteLen: built.packBytes.byteLength,
        objectCount: built.layouts.length,
        packSha1: built.packSha1,
        oldPackIds,
        layouts: built.layouts,
      });
      return {
        flushed: true,
        oldPackCount: oldPackIds.length,
        objectCount: built.layouts.length,
        newObjectKey: objectKey,
      };
    } finally {
      releaseLease();
    }
  }

  /**
   * Race-free orphan pack & stale clone-cache sweeper:
   * Ordering invariant:
   *   1. List ObjectStore prefixes
   *   2. Snapshot `inFlightKeys` FIRST
   *   3. Read committed SQLite `packs.object_key` & `refs_version` SECOND
   *   4. Delete only keys in neither set
   */
  async sweepOrphanPacks(): Promise<SweepOutcome> {
    const packPrefix = `repos/${this.repoId}/packs/`;
    const cachePrefix = `repos/${this.repoId}/clone-cache/`;

    const [packKeys, cacheKeys] = await Promise.all([
      this.objectStore.listPrefix(packPrefix),
      this.objectStore.listPrefix(cachePrefix),
    ]);

    // Step 2: Snapshot in-flight leases BEFORE querying SQLite!
    const activeSet = new Set(this.inFlightKeys.keys());

    // Step 3: Query committed external packs and current refs_version from SQLite
    const committed = await this.pool.withReadSnapshot((db) => {
      const rows = db
        .prepare("SELECT object_key FROM packs WHERE is_inline = 0 AND object_key IS NOT NULL")
        .all() as Array<{ object_key: string }>;
      const refSnap = readRefsSnapshotFromDb(db);
      return {
        packKeys: new Set(rows.map((r) => r.object_key)),
        currentCacheKey: refSnap.refsVersion
          ? `repos/${this.repoId}/clone-cache/${refSnap.refsVersion}.pack`
          : null,
      };
    });

    const deletedPackKeys: string[] = [];
    for (const k of packKeys) {
      if (!activeSet.has(k) && !committed.packKeys.has(k)) {
        await this.objectStore.delete(k);
        deletedPackKeys.push(k);
      }
    }

    const deletedCacheKeys: string[] = [];
    for (const k of cacheKeys) {
      if (!activeSet.has(k) && k !== committed.currentCacheKey) {
        await this.objectStore.delete(k);
        deletedCacheKeys.push(k);
      }
    }

    return {
      deletedPackKeys,
      deletedCacheKeys,
      deletedTempFiles: 0,
    };
  }

  /**
   * Read an individual Git object's type and body (for diagnostic / verification use).
   */
  async readObject(oidHex: string): Promise<{ objType: number; typeName: string; body: Uint8Array } | null> {
    return this.pool.withReadSnapshot(async (db) => {
      const snap = this.createSnapshotAccess(db);
      const full = await snap.readObjectFull(oidHex);
      if (!full) return null;
      return {
        objType: full.objType,
        typeName: typeNumToName(full.objType),
        body: full.body,
      };
    });
  }

  async getStats(): Promise<RepoStats> {
    return this.pool.withReadSnapshot((db) => {
      const refsCount = (db.prepare("SELECT COUNT(*) AS c FROM refs").get() as { c: number }).c;
      const packsRow = db
        .prepare(
          `SELECT COUNT(*) AS total,
                  SUM(CASE WHEN is_inline = 1 THEN 1 ELSE 0 END) AS inlineCnt,
                  SUM(CASE WHEN is_inline = 0 THEN 1 ELSE 0 END) AS extCnt,
                  COALESCE(SUM(CASE WHEN is_inline = 1 THEN byte_len ELSE 0 END), 0) AS inlineBytes
           FROM packs`,
        )
        .get() as { total: number; inlineCnt: number | null; extCnt: number | null; inlineBytes: number };
      const objectsCount = (db.prepare("SELECT COUNT(*) AS c FROM objects").get() as { c: number }).c;
      const commitsCount = (db.prepare("SELECT COUNT(*) AS c FROM commits").get() as { c: number }).c;

      return {
        repoId: this.repoId,
        dbPath: this.dbPath,
        refsCount: Number(refsCount),
        packsTotal: Number(packsRow.total),
        packsInline: Number(packsRow.inlineCnt ?? 0),
        packsExternal: Number(packsRow.extCnt ?? 0),
        inlineBytes: Number(packsRow.inlineBytes),
        objectsCount: Number(objectsCount),
        commitsCount: Number(commitsCount),
        readQueryCount: this.pool.readQueryCount,
        cloneCacheHits: this.cloneCacheHits,
        cloneCacheMisses: this.cloneCacheMisses,
        writeActor: { ...this.writeActor.metrics },
      };
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.waitForIdle();
    this.closed = true;
    if (this.flushPromise) {
      await this.flushPromise.catch(() => {});
    }
    await this.writeActor.close();
    await this.pool.close();
  }
}
