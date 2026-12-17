import { DurableObject } from "cloudflare:workers";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { applyDelta } from "../../src/git/delta.js";
import {
  OBJ_COMMIT,
  OBJ_TAG,
  OBJ_TREE,
  parseTag,
  parseTree,
  isGitlinkMode,
} from "../../src/git/objects.js";
import {
  ZERO_OID_HEX,
  bytesToHex,
  concatBytes,
  hexToBytes,
  isHexOid,
  isValidRefName,
} from "../../src/git/oid.js";
import { PackWorkerResult } from "../../src/git/pack-core.js";
import {
  PackMetaRecord,
  PackWriteStats,
  StoredObjectLocation,
  buildPackFromLocations,
  coalesceRanges,
} from "../../src/git/pack-writer.js";
import {
  ExternalBaseObject,
  PreparedPush,
  RefUpdateCommand,
  preparePushFromParsed,
} from "../../src/git/push-prepare.js";
import { DELIM_PKT, FLUSH_PKT, pktLine, sidebandFrames, sidebandText } from "../../src/git/pktline.js";
import {
  DoRefsSnapshot,
  computeRefsVersion,
  fromSqlBlob,
  initDoRepoSchema,
  readDoRefsSnapshot,
  toSqlBlob,
} from "./do-sql.js";
import {
  ParsedUploadV1Request,
  ParsedV2Request,
  formatInfoRefsV1,
  resolveHeadOid,
  wantsAreAllTips,
} from "./protocol.js";

export type UploadV1RpcRequest = Omit<ParsedUploadV1Request, "caps"> & { caps: string[] };
import { R2ObjectStore } from "./r2-object-store.js";

export const DO_INLINE_PACK_THRESHOLD = 64 * 1024;
export const DO_FLUSH_INLINE_BYTES = 2 * 1024 * 1024;
export const DO_FLUSH_INLINE_COUNT = 32;
export const DO_MAX_DELTA_DEPTH = 50;
const DO_FLUSH_BATCH_PACKS = 64;
const DECODED_TREE_CACHE_LIMIT = 10_000;
const ORPHAN_GRACE_MS = 60_000;

export interface CommitPreparedPushInput {
  commands: RefUpdateCommand[];
  atomic: boolean;
  hasPack: boolean;
  parsed: Omit<PackWorkerResult, "id" | "ok"> | null;
  isInline: boolean;
  objectKey: string | null;
  byteLen: number;
  inlinePackBytes: Uint8Array | null;
}

export interface RefUpdateOutcome {
  refName: string;
  ok: boolean;
  reason?: string;
}

export interface CommitPreparedPushResult {
  results: RefUpdateOutcome[];
  refsSnapshot: DoRefsSnapshot;
  inlineStats: { inlineCount: number; inlineBytes: number };
  doMs: number;
}

export interface UploadPackRpcResult {
  responseBytes: Uint8Array;
  cacheMissComputed: boolean;
  objectCount: number;
  refsVersion: string;
  doMs: number;
  r2RangeRequests: number;
  r2RangeBytesRead: number;
}

export interface FlushOutcome {
  flushed: boolean;
  oldPackCount: number;
  objectCount: number;
  newObjectKey: string | null;
  batches: number;
}

export interface SweepOutcome {
  deletedPackKeys: string[];
  deletedCacheKeys: string[];
}

export interface DoRepoStats {
  repoId: string;
  refsCount: number;
  packsTotal: number;
  packsInline: number;
  packsExternal: number;
  inlineBytes: number;
  objectsCount: number;
  commitsCount: number;
  sqliteDatabaseSizeBytes: number;
  sqliteBytesPerObj: number;
  readQueryCount: number;
  cloneCacheHits: number;
  cloneCacheMisses: number;
  writeActor: {
    groupCommitBatches: number;
    groupCommitTotalPushes: number;
    groupCommitMaxBatchSize: number;
    flushCommits: number;
    occConflicts: number;
  };
  r2Metrics: R2ObjectStore["metrics"];
}

interface CommitRow {
  oidHex: string;
  treeHex: string;
  generation: number;
  parentHexes: string[];
  committerTs: number;
}

interface QueuedPreparedPush {
  push: PreparedPush & { byteLen: number };
  resolve: (out: CommitPreparedPushResult) => void;
  reject: (err: Error) => void;
}

interface UploadPackRequestSpec {
  wants: string[];
  haves: string[];
  clientShallows: string[];
  deepen: number;
  deepenSince?: number;
  deepenNot?: string[];
  includeTag?: boolean;
}

export class RepoDurableObject extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private readonly r2Store: R2ObjectStore;
  private readonly inFlightKeys = new Map<string, number>();
  private refsSnapshotCache!: DoRefsSnapshot;
  private peeledTagsCache: { refsVersion: string; map: Map<string, string> } | null = null;
  private repoIdCache: string | null = null;
  private flushPromise: Promise<FlushOutcome> | null = null;

  private readonly pendingPushBatch: QueuedPreparedPush[] = [];
  private batchScheduled = false;

  public readQueryCount = 0;
  public cloneCacheHits = 0;
  public cloneCacheMisses = 0;
  public readonly writeActorMetrics = {
    groupCommitBatches: 0,
    groupCommitTotalPushes: 0,
    groupCommitMaxBatchSize: 0,
    flushCommits: 0,
    occConflicts: 0,
  };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = this.ctx.storage.sql;
    this.r2Store = new R2ObjectStore(this.env.R2);

    this.ctx.blockConcurrencyWhile(async () => {
      initDoRepoSchema(this.sql);
      this.refsSnapshotCache = readDoRefsSnapshot(this.sql);
      const idRows = this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'repo_id'").toArray();
      if (idRows[0]?.value) {
        this.repoIdCache = idRows[0].value;
      }
    });
  }

  private ensureRepoId(repoId: string): string {
    if (!this.repoIdCache) {
      this.repoIdCache = repoId;
      this.sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('repo_id', ?)", repoId);
    }
    return this.repoIdCache;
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
   * Read-only accessors over this DO's SQLite DB + R2 range/full reads.
   */
  private createSqlReadAccess() {
    const packCache = new Map<number, PackMetaRecord>();
    const packBytesCache = new Map<number, Uint8Array>();
    const prefetchedZlib = new Map<string, Uint8Array>();
    const decodedTreeCache = new Map<string, { body: Uint8Array; deltaDepth: number }>();

    const getPackMeta = (packId: number): PackMetaRecord => {
      const hit = packCache.get(packId);
      if (hit) return hit;
      this.readQueryCount++;
      const row = this.sql
        .exec<{
          pack_id: number;
          is_inline: number;
          object_key: string | null;
          byte_len: number;
          data: ArrayBuffer | null;
        }>("SELECT pack_id, is_inline, object_key, byte_len, data FROM packs WHERE pack_id = ?", packId)
        .toArray()[0];
      if (!row) {
        throw new Error(`Missing pack_id=${packId} in packs table`);
      }
      const rec: PackMetaRecord = {
        packId: Number(row.pack_id),
        isInline: row.is_inline === 1,
        objectKey: row.object_key,
        byteLen: Number(row.byte_len),
        data: row.data ? fromSqlBlob(row.data) : null,
      };
      packCache.set(packId, rec);
      return rec;
    };

    const getObjectLocation = (oidHex: string): StoredObjectLocation | null => {
      this.readQueryCount++;
      const row = this.sql
        .exec<{
          oid: ArrayBuffer;
          obj_type: number;
          raw_len: number;
          entry_size: number;
          pack_id: number;
          zlib_offset: number;
          zlib_len: number;
          is_delta: number;
          delta_base_oid: ArrayBuffer | null;
        }>(
          "SELECT oid, obj_type, raw_len, entry_size, pack_id, zlib_offset, zlib_len, is_delta, delta_base_oid FROM objects WHERE oid = ?",
          toSqlBlob(hexToBytes(oidHex)),
        )
        .toArray()[0];
      if (!row) return null;
      const deltaBaseOid = row.delta_base_oid ? fromSqlBlob(row.delta_base_oid) : null;
      return {
        oid: fromSqlBlob(row.oid),
        oidHex,
        objType: Number(row.obj_type),
        rawLen: Number(row.raw_len),
        entrySize: Number(row.entry_size),
        packId: Number(row.pack_id),
        zlibOffset: Number(row.zlib_offset),
        zlibLen: Number(row.zlib_len),
        isDelta: row.is_delta === 1,
        deltaBaseOid,
        deltaBaseHex: deltaBaseOid ? bytesToHex(deltaBaseOid) : null,
      };
    };

    const hasObject = (oidHex: string): boolean => {
      this.readQueryCount++;
      const rows = this.sql
        .exec<{ ok: number }>("SELECT 1 AS ok FROM objects WHERE oid = ?", toSqlBlob(hexToBytes(oidHex)))
        .toArray();
      return rows.length > 0;
    };

    const getCommit = (oidHex: string): CommitRow | null => {
      this.readQueryCount++;
      const row = this.sql
        .exec<{
          oid: ArrayBuffer;
          tree_oid: ArrayBuffer;
          generation: number;
          parents: ArrayBuffer;
          committer_ts: number;
        }>("SELECT oid, tree_oid, generation, parents, committer_ts FROM commits WHERE oid = ?", toSqlBlob(hexToBytes(oidHex)))
        .toArray()[0];
      if (!row) return null;
      const parentsU8 = fromSqlBlob(row.parents);
      const parentHexes: string[] = [];
      for (let off = 0; off + 20 <= parentsU8.byteLength; off += 20) {
        parentHexes.push(bytesToHex(parentsU8.subarray(off, off + 20)));
      }
      return {
        oidHex,
        treeHex: bytesToHex(fromSqlBlob(row.tree_oid)),
        generation: Number(row.generation),
        parentHexes,
        committerTs: Number(row.committer_ts),
      };
    };

    const getCommitGeneration = (oidHex: string): number | null => {
      this.readQueryCount++;
      const row = this.sql
        .exec<{ generation: number }>("SELECT generation FROM commits WHERE oid = ?", toSqlBlob(hexToBytes(oidHex)))
        .toArray()[0];
      return row ? Number(row.generation) : null;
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
        const full = await this.r2Store.get(meta.objectKey);
        packBytesCache.set(loc.packId, full);
        return full.subarray(loc.zlibOffset, loc.zlibOffset + loc.zlibLen);
      }
      return this.r2Store.getRange(meta.objectKey, loc.zlibOffset, loc.zlibLen);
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
                cachedPack = await this.r2Store.get(meta.objectKey);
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
          const buf = await this.r2Store.getRange(meta.objectKey, g.start, spanLen);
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

      const firstLoc = getObjectLocation(oidHex);
      if (!firstLoc) return null;
      return {
        oid: firstLoc.oid,
        objType,
        body: current,
        deltaDepth: curDepth,
      };
    };

    return {
      hasObject,
      getCommitGeneration,
      getPackMeta,
      getObjectLocation,
      prefetchObjects,
      readObjectFull,
      getCommit,
    };
  }

  // ------------------------------------------------------------------
  // Public Worker RPC API
  // ------------------------------------------------------------------

  async getRefsSnapshot(repoId: string): Promise<DoRefsSnapshot> {
    this.ensureRepoId(repoId);
    // In-memory cached snapshot: ZERO SQLite queries on Full Clone Fast Path!
    return this.refsSnapshotCache;
  }

  async recordCloneCacheHit(repoId: string): Promise<void> {
    this.ensureRepoId(repoId);
    this.cloneCacheHits++;
  }

  async getInfoRefsV1(
    repoId: string,
    service: "git-upload-pack" | "git-receive-pack",
  ): Promise<Uint8Array> {
    this.ensureRepoId(repoId);
    const snap = this.refsSnapshotCache;
    if (service === "git-receive-pack") {
      return formatInfoRefsV1(snap, new Map(), service);
    }
    const snapAccess = this.createSqlReadAccess();
    const peeledMap = await this.getPeeledTagTargets(snap.refs, snap.refsVersion, snapAccess);
    return formatInfoRefsV1(snap, peeledMap, service);
  }

  async handleLsRefsV2(repoId: string, req: ParsedV2Request): Promise<Uint8Array> {
    this.ensureRepoId(repoId);
    const snap = this.refsSnapshotCache;
    const lines: Uint8Array[] = [];

    const matchesPrefix = (refName: string): boolean => {
      if (req.refPrefixes.length === 0) return true;
      return req.refPrefixes.some((p) => refName.startsWith(p));
    };

    if (matchesPrefix("HEAD")) {
      const headOid = resolveHeadOid(snap);
      if (headOid) {
        const sym = req.symrefs ? ` symref-target:${snap.head}` : "";
        lines.push(pktLine(`${headOid} HEAD${sym}\n`));
      } else if (req.unborn) {
        const sym = req.symrefs ? ` symref-target:${snap.head}` : "";
        lines.push(pktLine(`unborn HEAD${sym}\n`));
      }
    }

    const peeledMap = req.peel
      ? await this.getPeeledTagTargets(snap.refs, snap.refsVersion, this.createSqlReadAccess())
      : new Map<string, string>();

    for (const r of snap.refs) {
      if (!matchesPrefix(r.name)) continue;
      const target = peeledMap.get(r.oidHex);
      const peeled = target ? ` peeled:${target}` : "";
      lines.push(pktLine(`${r.oidHex} ${r.name}${peeled}\n`));
    }

    lines.push(FLUSH_PKT);
    return concatBytes(lines);
  }

  /**
   * Commit a pack that was already parsed & verified off-DO (and put to R2 if >64KB) in Edge Worker.
   * Resolves thin-pack external delta chains, checks connectivity, computes commit generations,
   * and coalesces concurrent callers via `queueMicrotask` into a single `transactionSync`.
   */
  async commitPreparedPush(
    repoId: string,
    input: CommitPreparedPushInput,
  ): Promise<CommitPreparedPushResult> {
    const t0 = performance.now();
    this.ensureRepoId(repoId);

    for (const cmd of input.commands) {
      if (!isValidRefName(cmd.refName)) {
        throw new Error(`Invalid ref name: ${cmd.refName}`);
      }
      if (!isHexOid(cmd.oldOidHex) || !isHexOid(cmd.newOidHex)) {
        throw new Error(`Invalid OID in command for ${cmd.refName}`);
      }
    }

    const readView = this.createSqlReadAccess();
    const core = await preparePushFromParsed({
      parsed: input.hasPack ? input.parsed : null,
      packBytes: input.isInline ? input.inlinePackBytes : null,
      commands: input.commands,
      atomic: input.atomic,
      maxDeltaDepth: DO_MAX_DELTA_DEPTH,
      readView: {
        hasObject: readView.hasObject,
        getCommitGeneration: readView.getCommitGeneration,
        resolveBaseObject: (oidHex): Promise<ExternalBaseObject | null> =>
          readView.readObjectFull(oidHex),
      },
    });

    const prepared: PreparedPush & { byteLen: number } = {
      ...core,
      isInline: input.isInline,
      objectKey: input.objectKey,
      byteLen: input.byteLen,
    };

    const outcome = await this.enqueuePushBatch(prepared);
    if (
      !this.flushPromise &&
      (outcome.inlineStats.inlineBytes > DO_FLUSH_INLINE_BYTES ||
        outcome.inlineStats.inlineCount > DO_FLUSH_INLINE_COUNT)
    ) {
      this.ctx.waitUntil(
        this.flushInlinePacks(repoId).catch(() => {
          // auto-flush failure remains non-fatal and observable via /stats
        }),
      );
    }

    return {
      ...outcome,
      doMs: Math.round((performance.now() - t0) * 100) / 100,
    };
  }

  private enqueuePushBatch(push: PreparedPush & { byteLen: number }): Promise<CommitPreparedPushResult> {
    return new Promise<CommitPreparedPushResult>((resolve, reject) => {
      this.pendingPushBatch.push({ push, resolve, reject });
      if (!this.batchScheduled) {
        this.batchScheduled = true;
        queueMicrotask(() => {
          this.batchScheduled = false;
          this.drainPushBatch();
        });
      }
    });
  }

  private drainPushBatch(): void {
    if (this.pendingPushBatch.length === 0) return;
    const batch = this.pendingPushBatch.splice(0, 64);
    const t0 = performance.now();

    const outcomes: RefUpdateOutcome[][] = [];
    let finalSnapshot!: DoRefsSnapshot;
    let inlineStats!: { inlineCount: number; inlineBytes: number };

    try {
      this.ctx.storage.transactionSync(() => {
        const nowSec = Math.floor(Date.now() / 1000);

        for (const item of batch) {
          const { push } = item;

          // Evaluate all OCC checks BEFORE any SQL mutations for this push (zero SAVEPOINT needed!)
          const countRow = this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM refs").toArray()[0];
          const wasRepoEmpty = Number(countRow?.c ?? 0) === 0;

          const cmdResults: RefUpdateOutcome[] = [];
          const passingCmds: RefUpdateCommand[] = [];
          let firstFailureReason: string | null = null;

          for (const cmd of push.commands) {
            const curRow = this.sql
              .exec<{ oid: ArrayBuffer }>("SELECT oid FROM refs WHERE name = ?", cmd.refName)
              .toArray()[0];
            const curHex = curRow ? bytesToHex(fromSqlBlob(curRow.oid)) : ZERO_OID_HEX;
            const isDelete = cmd.newOidHex === ZERO_OID_HEX;
            const isCreate = cmd.oldOidHex === ZERO_OID_HEX && !isDelete;

            let ok = false;
            let reason: string | undefined;

            if (isCreate) {
              if (curRow) {
                ok = false;
                reason = "already exists";
              } else {
                ok = true;
              }
            } else if (isDelete) {
              if (!curRow) {
                ok = false;
                reason = "ref does not exist";
              } else if (cmd.oldOidHex !== ZERO_OID_HEX && curHex !== cmd.oldOidHex) {
                ok = false;
                reason = `stale old-oid (expected ${cmd.oldOidHex}, current ${curHex})`;
              } else {
                ok = true;
              }
            } else {
              if (!curRow) {
                ok = false;
                reason = `ref does not exist (expected ${cmd.oldOidHex})`;
              } else if (curHex !== cmd.oldOidHex) {
                ok = false;
                reason = `non-fast-forward / OCC mismatch (expected ${cmd.oldOidHex}, current ${curHex})`;
              } else {
                ok = true;
              }
            }

            if (!ok) {
              this.writeActorMetrics.occConflicts++;
              if (!firstFailureReason) {
                firstFailureReason = `${cmd.refName}: ${reason}`;
              }
              cmdResults.push({ refName: cmd.refName, ok: false, reason });
            } else {
              cmdResults.push({ refName: cmd.refName, ok: true });
              passingCmds.push(cmd);
            }
          }

          if (push.atomic && firstFailureReason !== null) {
            outcomes.push(
              push.commands.map((c) => ({
                refName: c.refName,
                ok: false,
                reason: `atomic push failed (${firstFailureReason})`,
              })),
            );
            continue;
          }

          if (passingCmds.length === 0) {
            outcomes.push(cmdResults);
            continue;
          }

          const hasNonDeletePass = passingCmds.some((c) => c.newOidHex !== ZERO_OID_HEX);
          if (hasNonDeletePass && push.hasPack && push.packSha1 && push.byteLen > 0) {
            const packBlob = push.isInline && push.packBytes ? toSqlBlob(push.packBytes) : null;
            const packRow = this.sql
              .exec<{ pack_id: number }>(
                "INSERT INTO packs (is_inline, object_key, byte_len, object_count, pack_sha1, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING pack_id",
                push.isInline ? 1 : 0,
                push.objectKey,
                push.byteLen,
                push.objectCount,
                toSqlBlob(push.packSha1),
                nowSec,
                packBlob,
              )
              .one();
            const packId = Number(packRow.pack_id);

            for (const obj of push.objects) {
              this.sql.exec(
                "INSERT OR IGNORE INTO objects (oid, obj_type, raw_len, entry_size, pack_id, zlib_offset, zlib_len, is_delta, delta_base_oid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                toSqlBlob(obj.oid),
                obj.objType,
                obj.rawLen,
                obj.entrySize,
                packId,
                obj.zlibOffset,
                obj.zlibLen,
                obj.isDelta ? 1 : 0,
                obj.deltaBaseOid ? toSqlBlob(obj.deltaBaseOid) : null,
              );
            }

            for (const commit of push.commits) {
              this.sql.exec(
                "INSERT OR IGNORE INTO commits (oid, tree_oid, generation, parents, committer_ts) VALUES (?, ?, ?, ?, ?)",
                toSqlBlob(commit.oid),
                toSqlBlob(commit.treeOid),
                commit.generation,
                toSqlBlob(commit.parentsBlob),
                commit.committerTs,
              );
            }
          }

          const createdBranches: string[] = [];
          for (const cmd of passingCmds) {
            if (cmd.newOidHex === ZERO_OID_HEX) {
              this.sql.exec("DELETE FROM refs WHERE name = ?", cmd.refName);
            } else {
              this.sql.exec(
                "INSERT INTO refs (name, oid, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET oid = excluded.oid, updated_at = excluded.updated_at",
                cmd.refName,
                toSqlBlob(hexToBytes(cmd.newOidHex)),
                nowSec,
              );
              if (cmd.oldOidHex === ZERO_OID_HEX && cmd.refName.startsWith("refs/heads/")) {
                createdBranches.push(cmd.refName);
              }
            }
          }

          if (wasRepoEmpty && createdBranches.length > 0 && !createdBranches.includes("refs/heads/main")) {
            this.sql.exec(
              "INSERT INTO meta (key, value) VALUES ('head', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
              createdBranches[0],
            );
          }

          outcomes.push(cmdResults);
        }

        const headRows = this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'head'").toArray();
        const head = headRows[0]?.value ?? "refs/heads/main";
        const refRows = this.sql
          .exec<{ name: string; oid: ArrayBuffer }>("SELECT name, oid FROM refs ORDER BY name ASC")
          .toArray();
        const refs = refRows.map((r) => ({ name: r.name, oidHex: bytesToHex(fromSqlBlob(r.oid)) }));
        const refsVersion = computeRefsVersion(head, refs);
        this.sql.exec(
          "INSERT INTO meta (key, value) VALUES ('refs_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
          refsVersion,
        );

        const inlineRow = this.sql
          .exec<{ cnt: number; bytes: number }>(
            "SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_len), 0) AS bytes FROM packs WHERE is_inline = 1",
          )
          .one();
        inlineStats = {
          inlineCount: Number(inlineRow.cnt),
          inlineBytes: Number(inlineRow.bytes),
        };
        finalSnapshot = { head, refs, refsVersion };
      });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      for (const item of batch) {
        item.reject(error);
      }
      if (this.pendingPushBatch.length > 0) {
        this.drainPushBatch();
      }
      return;
    }

    const doMs = Math.round((performance.now() - t0) * 100) / 100;
    this.refsSnapshotCache = finalSnapshot;
    this.writeActorMetrics.groupCommitBatches++;
    this.writeActorMetrics.groupCommitTotalPushes += batch.length;
    if (batch.length > this.writeActorMetrics.groupCommitMaxBatchSize) {
      this.writeActorMetrics.groupCommitMaxBatchSize = batch.length;
    }

    for (let i = 0; i < batch.length; i++) {
      batch[i].resolve({
        results: outcomes[i],
        refsSnapshot: finalSnapshot,
        inlineStats,
        doMs,
      });
    }

    if (this.pendingPushBatch.length > 0) {
      this.drainPushBatch();
    }
  }

  async handleUploadPackV1(repoId: string, req: UploadV1RpcRequest | ParsedUploadV1Request): Promise<UploadPackRpcResult> {
    const t0 = performance.now();
    this.ensureRepoId(repoId);
    const caps = new Set(req.caps);
    const noProgress = caps.has("no-progress");
    const useSideband = caps.has("side-band-64k") || caps.has("side-band");
    const multiAckDetailed = caps.has("multi_ack_detailed");
    const multiAck = caps.has("multi_ack");
    const hasDepth = req.deepen > 0 || (req.deepenSince ?? 0) > 0 || req.deepenNot.length > 0;

    if (req.wants.length === 0) {
      return {
        responseBytes: FLUSH_PKT,
        cacheMissComputed: false,
        objectCount: 0,
        refsVersion: this.refsSnapshotCache.refsVersion,
        doMs: Math.round((performance.now() - t0) * 100) / 100,
        r2RangeRequests: 0,
        r2RangeBytesRead: 0,
      };
    }

    const snapAccess = this.createSqlReadAccess();
    const rejectedWant = await this.validateWantsInternal(req.wants, snapAccess);
    if (rejectedWant) {
      const msg = `ERR upload-pack: not our ref ${rejectedWant}\n`;
      return {
        responseBytes: concatBytes([useSideband ? sidebandText(3, msg) : pktLine(msg), FLUSH_PKT]),
        cacheMissComputed: false,
        objectCount: 0,
        refsVersion: this.refsSnapshotCache.refsVersion,
        doMs: Math.round((performance.now() - t0) * 100) / 100,
        r2RangeRequests: 0,
        r2RangeBytesRead: 0,
      };
    }

    if (!req.done) {
      const out: Uint8Array[] = [];
      if (hasDepth) {
        const sh = await this.computeShallowUpdatesInternal(
          {
            wants: req.wants,
            haves: req.haves,
            clientShallows: req.clientShallows,
            deepen: req.deepen,
            deepenSince: req.deepenSince,
            deepenNot: req.deepenNot,
          },
          snapAccess,
        );
        for (const s of sh.shallows) out.push(pktLine(`shallow ${s}\n`));
        for (const u of sh.unshallows) out.push(pktLine(`unshallow ${u}\n`));
        out.push(FLUSH_PKT);
      } else {
        const common = req.haves.filter((h) => snapAccess.hasObject(h));
        if (common.length === 0) {
          out.push(pktLine("NAK\n"));
        } else if (multiAckDetailed) {
          for (const c of common) out.push(pktLine(`ACK ${c} common\n`));
          out.push(pktLine("NAK\n"));
        } else if (multiAck) {
          for (const c of common) out.push(pktLine(`ACK ${c} continue\n`));
          out.push(pktLine("NAK\n"));
        } else {
          out.push(pktLine(`ACK ${common[0]}\n`));
        }
      }
      return {
        responseBytes: concatBytes(out),
        cacheMissComputed: false,
        objectCount: 0,
        refsVersion: this.refsSnapshotCache.refsVersion,
        doMs: Math.round((performance.now() - t0) * 100) / 100,
        r2RangeRequests: 0,
        r2RangeBytesRead: 0,
      };
    }

    const snap = this.refsSnapshotCache;
    const isFullClone =
      req.haves.length === 0 &&
      req.clientShallows.length === 0 &&
      !hasDepth &&
      wantsAreAllTips(snap, req.wants);

    if (isFullClone) {
      this.cloneCacheMisses++;
    }

    const computed = await this.computeUploadPackInternal(
      repoId,
      {
        wants: req.wants,
        haves: req.haves,
        clientShallows: req.clientShallows,
        deepen: req.deepen,
        deepenSince: req.deepenSince,
        deepenNot: req.deepenNot,
        includeTag: caps.has("include-tag"),
      },
      isFullClone,
      snapAccess,
    );

    const chunks: Uint8Array[] = [];
    if (hasDepth || computed.shallows.length > 0 || computed.unshallows.length > 0) {
      for (const s of computed.shallows) chunks.push(pktLine(`shallow ${s}`));
      for (const u of computed.unshallows) chunks.push(pktLine(`unshallow ${u}`));
      chunks.push(FLUSH_PKT);
    }

    if (computed.acks.length === 0) {
      chunks.push(pktLine("NAK\n"));
    } else if (multiAckDetailed) {
      for (const a of computed.acks) chunks.push(pktLine(`ACK ${a} common\n`));
      chunks.push(pktLine(`ACK ${computed.acks[computed.acks.length - 1]}\n`));
    } else if (multiAck) {
      for (const a of computed.acks) chunks.push(pktLine(`ACK ${a} continue\n`));
      chunks.push(pktLine(`ACK ${computed.acks[computed.acks.length - 1]}\n`));
    } else {
      chunks.push(pktLine(`ACK ${computed.acks[0]}\n`));
    }

    if (useSideband) {
      if (!noProgress) {
        chunks.push(sidebandText(2, `Enumerating objects: ${computed.objectCount}, done.\n`));
        chunks.push(
          sidebandText(
            2,
            `Total ${computed.objectCount} (delta ${computed.stats.rawCopiedRefDelta}), reused ${computed.stats.rawCopiedFull + computed.stats.rawCopiedRefDelta}\n`,
          ),
        );
      }
      for (const f of sidebandFrames(1, computed.packBytes)) {
        chunks.push(f);
      }
      chunks.push(FLUSH_PKT);
    } else {
      chunks.push(computed.packBytes);
    }

    return {
      responseBytes: concatBytes(chunks),
      cacheMissComputed: isFullClone,
      objectCount: computed.objectCount,
      refsVersion: computed.refsVersion,
      doMs: Math.round((performance.now() - t0) * 100) / 100,
      r2RangeRequests: computed.stats.rangeRequests,
      r2RangeBytesRead: computed.stats.rangeBytesRead,
    };
  }

  async handleUploadPackV2(repoId: string, req: ParsedV2Request): Promise<UploadPackRpcResult> {
    const t0 = performance.now();
    this.ensureRepoId(repoId);
    const snap = this.refsSnapshotCache;
    const snapAccess = this.createSqlReadAccess();

    const wants = [...req.wants];
    const wantedRefsLines: Uint8Array[] = [];

    if (req.wantRefs.length > 0) {
      const refMap = new Map(snap.refs.map((r) => [r.name, r.oidHex]));
      for (const wr of req.wantRefs) {
        const oid = wr === "HEAD" ? resolveHeadOid(snap) : refMap.get(wr);
        if (!oid) {
          return {
            responseBytes: concatBytes([sidebandText(3, `ERR unknown ref ${wr}\n`), FLUSH_PKT]),
            cacheMissComputed: false,
            objectCount: 0,
            refsVersion: snap.refsVersion,
            doMs: Math.round((performance.now() - t0) * 100) / 100,
            r2RangeRequests: 0,
            r2RangeBytesRead: 0,
          };
        }
        wants.push(oid);
        wantedRefsLines.push(pktLine(`${oid} ${wr}\n`));
      }
    }

    if (wants.length === 0) {
      return {
        responseBytes: concatBytes([pktLine("acknowledgments\n"), pktLine("NAK\n"), FLUSH_PKT]),
        cacheMissComputed: false,
        objectCount: 0,
        refsVersion: snap.refsVersion,
        doMs: Math.round((performance.now() - t0) * 100) / 100,
        r2RangeRequests: 0,
        r2RangeBytesRead: 0,
      };
    }

    const rejectedWant = await this.validateWantsInternal(wants, snapAccess);
    if (rejectedWant) {
      return {
        responseBytes: concatBytes([
          sidebandText(3, `ERR upload-pack: not our ref ${rejectedWant}\n`),
          FLUSH_PKT,
        ]),
        cacheMissComputed: false,
        objectCount: 0,
        refsVersion: snap.refsVersion,
        doMs: Math.round((performance.now() - t0) * 100) / 100,
        r2RangeRequests: 0,
        r2RangeBytesRead: 0,
      };
    }

    if (!req.done) {
      const common = req.haves.filter((h) => snapAccess.hasObject(h));
      if (common.length === 0) {
        return {
          responseBytes: concatBytes([pktLine("acknowledgments\n"), pktLine("NAK\n"), FLUSH_PKT]),
          cacheMissComputed: false,
          objectCount: 0,
          refsVersion: snap.refsVersion,
          doMs: Math.round((performance.now() - t0) * 100) / 100,
          r2RangeRequests: 0,
          r2RangeBytesRead: 0,
        };
      }
      const acks: Uint8Array[] = [pktLine("acknowledgments\n")];
      for (const c of common) acks.push(pktLine(`ACK ${c}\n`));
      acks.push(FLUSH_PKT);
      return {
        responseBytes: concatBytes(acks),
        cacheMissComputed: false,
        objectCount: 0,
        refsVersion: snap.refsVersion,
        doMs: Math.round((performance.now() - t0) * 100) / 100,
        r2RangeRequests: 0,
        r2RangeBytesRead: 0,
      };
    }

    const hasDepth = req.deepen > 0 || (req.deepenSince ?? 0) > 0 || req.deepenNot.length > 0;
    const isFullClone =
      req.haves.length === 0 &&
      req.clientShallows.length === 0 &&
      !hasDepth &&
      wantsAreAllTips(snap, wants);

    if (isFullClone) {
      this.cloneCacheMisses++;
    }

    const computed = await this.computeUploadPackInternal(
      repoId,
      {
        wants,
        haves: req.haves,
        clientShallows: req.clientShallows,
        deepen: req.deepen,
        deepenSince: req.deepenSince,
        deepenNot: req.deepenNot,
        includeTag: req.includeTag,
      },
      isFullClone,
      snapAccess,
    );

    const chunks: Uint8Array[] = [];
    if (hasDepth || computed.shallows.length > 0 || computed.unshallows.length > 0) {
      chunks.push(pktLine("shallow-info\n"));
      for (const s of computed.shallows) chunks.push(pktLine(`shallow ${s}`));
      for (const u of computed.unshallows) chunks.push(pktLine(`unshallow ${u}`));
      chunks.push(DELIM_PKT);
    }

    if (wantedRefsLines.length > 0) {
      chunks.push(pktLine("wanted-refs\n"));
      chunks.push(...wantedRefsLines);
      chunks.push(DELIM_PKT);
    }

    chunks.push(pktLine("packfile\n"));
    if (!req.noProgress) {
      chunks.push(sidebandText(2, `Enumerating objects: ${computed.objectCount}, done.\n`));
      chunks.push(
        sidebandText(
          2,
          `Total ${computed.objectCount} (delta ${computed.stats.rawCopiedRefDelta}), reused ${computed.stats.rawCopiedFull + computed.stats.rawCopiedRefDelta}\n`,
        ),
      );
    }
    for (const f of sidebandFrames(1, computed.packBytes)) {
      chunks.push(f);
    }
    chunks.push(FLUSH_PKT);

    return {
      responseBytes: concatBytes(chunks),
      cacheMissComputed: isFullClone,
      objectCount: computed.objectCount,
      refsVersion: computed.refsVersion,
      doMs: Math.round((performance.now() - t0) * 100) / 100,
      r2RangeRequests: computed.stats.rangeRequests,
      r2RangeBytesRead: computed.stats.rangeBytesRead,
    };
  }

  async flushInlinePacks(repoId: string): Promise<FlushOutcome> {
    this.ensureRepoId(repoId);
    if (this.flushPromise) {
      return this.flushPromise;
    }
    this.flushPromise = this.runFlushInlinePacks(repoId).finally(() => {
      this.flushPromise = null;
    });
    return this.flushPromise;
  }

  private async runFlushInlinePacks(repoId: string): Promise<FlushOutcome> {
    let totalOldPacks = 0;
    let totalObjects = 0;
    let lastKey: string | null = null;
    let batches = 0;

    while (true) {
      const inlineRows = this.sql
        .exec<{ pack_id: number }>(
          "SELECT pack_id FROM packs WHERE is_inline = 1 ORDER BY pack_id ASC LIMIT ?",
          DO_FLUSH_BATCH_PACKS,
        )
        .toArray();
      if (inlineRows.length === 0) break;

      const oldPackIds = inlineRows.map((r) => Number(r.pack_id));
      const placeholders = oldPackIds.map(() => "?").join(",");
      const objRows = this.sql
        .exec<{
          oid: ArrayBuffer;
          obj_type: number;
          raw_len: number;
          entry_size: number;
          pack_id: number;
          zlib_offset: number;
          zlib_len: number;
          is_delta: number;
          delta_base_oid: ArrayBuffer | null;
        }>(
          `SELECT oid, obj_type, raw_len, entry_size, pack_id, zlib_offset, zlib_len, is_delta, delta_base_oid
           FROM objects WHERE pack_id IN (${placeholders})
           ORDER BY pack_id ASC, zlib_offset ASC`,
          ...oldPackIds,
        )
        .toArray();

      const locations: StoredObjectLocation[] = objRows.map((row) => {
        const deltaBaseOid = row.delta_base_oid ? fromSqlBlob(row.delta_base_oid) : null;
        return {
          oid: fromSqlBlob(row.oid),
          oidHex: bytesToHex(fromSqlBlob(row.oid)),
          objType: Number(row.obj_type),
          rawLen: Number(row.raw_len),
          entrySize: Number(row.entry_size),
          packId: Number(row.pack_id),
          zlibOffset: Number(row.zlib_offset),
          zlibLen: Number(row.zlib_len),
          isDelta: row.is_delta === 1,
          deltaBaseOid,
          deltaBaseHex: deltaBaseOid ? bytesToHex(deltaBaseOid) : null,
        };
      });

      batches++;
      totalOldPacks += oldPackIds.length;

      if (locations.length === 0) {
        const emptyKey = `repos/${repoId}/packs/empty-${crypto.randomBytes(4).toString("hex")}.pack`;
        this.commitFlushBatchSync({
          objectKey: emptyKey,
          byteLen: 0,
          objectCount: 0,
          packSha1: new Uint8Array(20),
          oldPackIds,
          layouts: [],
        });
        continue;
      }

      const snapAccess = this.createSqlReadAccess();
      const built = await buildPackFromLocations({
        objects: locations,
        getPackMeta: snapAccess.getPackMeta,
        getObjectLocation: snapAccess.getObjectLocation,
        objectStore: this.r2Store,
      });

      const objectKey = `repos/${repoId}/packs/${built.packSha1Hex}.pack`;
      const releaseLease = this.acquireKeyLease(objectKey);
      try {
        await this.r2Store.put(objectKey, built.packBytes);
        this.commitFlushBatchSync({
          objectKey,
          byteLen: built.packBytes.byteLength,
          objectCount: built.layouts.length,
          packSha1: built.packSha1,
          oldPackIds,
          layouts: built.layouts,
        });
        totalObjects += built.layouts.length;
        lastKey = objectKey;
      } finally {
        releaseLease();
      }
    }

    return {
      flushed: batches > 0,
      oldPackCount: totalOldPacks,
      objectCount: totalObjects,
      newObjectKey: lastKey,
      batches,
    };
  }

  private commitFlushBatchSync(args: {
    objectKey: string;
    byteLen: number;
    objectCount: number;
    packSha1: Uint8Array;
    oldPackIds: number[];
    layouts: Array<{
      oid: Uint8Array;
      zlibOffset: number;
      zlibLen: number;
      entrySize: number;
      isDelta: boolean;
      deltaBaseOid: Uint8Array | null;
    }>;
  }): void {
    const placeholders = args.oldPackIds.map(() => "?").join(",");
    this.ctx.storage.transactionSync(() => {
      const nowSec = Math.floor(Date.now() / 1000);
      const inserted = this.sql
        .exec<{ pack_id: number }>(
          "INSERT INTO packs (is_inline, object_key, byte_len, object_count, pack_sha1, created_at, data) VALUES (0, ?, ?, ?, ?, ?, NULL) RETURNING pack_id",
          args.objectKey,
          args.byteLen,
          args.objectCount,
          toSqlBlob(args.packSha1),
          nowSec,
        )
        .one();
      const newPackId = Number(inserted.pack_id);

      for (const layout of args.layouts) {
        this.sql.exec(
          `UPDATE objects SET pack_id = ?, zlib_offset = ?, zlib_len = ?, entry_size = ?, is_delta = ?, delta_base_oid = ? WHERE oid = ? AND pack_id IN (${placeholders})`,
          newPackId,
          layout.zlibOffset,
          layout.zlibLen,
          layout.entrySize,
          layout.isDelta ? 1 : 0,
          layout.deltaBaseOid ? toSqlBlob(layout.deltaBaseOid) : null,
          toSqlBlob(layout.oid),
          ...args.oldPackIds,
        );
      }

      this.sql.exec(
        `DELETE FROM packs WHERE pack_id IN (${placeholders}) AND NOT EXISTS (SELECT 1 FROM objects o WHERE o.pack_id = packs.pack_id)`,
        ...args.oldPackIds,
      );

      this.refsSnapshotCache = readDoRefsSnapshot(this.sql);
    });
    this.writeActorMetrics.flushCommits++;
  }

  /**
   * Race-free orphan R2 object sweeper respecting both `inFlightKeys` and an optional grace window
   * so in-flight off-DO Edge Worker PUTs are never deleted prematurely.
   */
  async sweepOrphanPacks(repoId: string, forceGraceBypass = false): Promise<SweepOutcome> {
    this.ensureRepoId(repoId);
    const packPrefix = `repos/${repoId}/packs/`;
    const cachePrefix = `repos/${repoId}/clone-cache/`;

    const [packEntries, cacheEntries] = await Promise.all([
      this.r2Store.listWithUploaded(packPrefix),
      this.r2Store.listWithUploaded(cachePrefix),
    ]);

    const activeSet = new Set(this.inFlightKeys.keys());
    const committedRows = this.sql
      .exec<{ object_key: string }>("SELECT object_key FROM packs WHERE is_inline = 0 AND object_key IS NOT NULL")
      .toArray();
    const committedPackKeys = new Set(committedRows.map((r) => r.object_key));
    const currentCacheKey = this.refsSnapshotCache.refsVersion
      ? `repos/${repoId}/clone-cache/${this.refsSnapshotCache.refsVersion}.pack`
      : null;

    const cutoffMs = forceGraceBypass ? Number.POSITIVE_INFINITY : Date.now() - ORPHAN_GRACE_MS;

    const deletedPackKeys: string[] = [];
    for (const item of packEntries) {
      if (!activeSet.has(item.key) && !committedPackKeys.has(item.key) && item.uploadedMs <= cutoffMs) {
        await this.r2Store.delete(item.key);
        deletedPackKeys.push(item.key);
      }
    }

    const deletedCacheKeys: string[] = [];
    for (const item of cacheEntries) {
      if (!activeSet.has(item.key) && item.key !== currentCacheKey && item.uploadedMs <= cutoffMs) {
        await this.r2Store.delete(item.key);
        deletedCacheKeys.push(item.key);
      }
    }

    return { deletedPackKeys, deletedCacheKeys };
  }

  async getStats(repoId: string): Promise<DoRepoStats> {
    const rid = this.ensureRepoId(repoId);
    const refsCount = Number(this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM refs").one().c);
    const packsRow = this.sql
      .exec<{ total: number; inlineCnt: number | null; extCnt: number | null; inlineBytes: number }>(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN is_inline = 1 THEN 1 ELSE 0 END) AS inlineCnt,
                SUM(CASE WHEN is_inline = 0 THEN 1 ELSE 0 END) AS extCnt,
                COALESCE(SUM(CASE WHEN is_inline = 1 THEN byte_len ELSE 0 END), 0) AS inlineBytes
         FROM packs`,
      )
      .one();
    const objectsCount = Number(this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM objects").one().c);
    const commitsCount = Number(this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM commits").one().c);
    const sqliteDatabaseSizeBytes = Number(this.sql.databaseSize ?? 0);
    const sqliteBytesPerObj =
      objectsCount > 0 ? Math.round((sqliteDatabaseSizeBytes / objectsCount) * 10) / 10 : 0;

    return {
      repoId: rid,
      refsCount,
      packsTotal: Number(packsRow.total),
      packsInline: Number(packsRow.inlineCnt ?? 0),
      packsExternal: Number(packsRow.extCnt ?? 0),
      inlineBytes: Number(packsRow.inlineBytes),
      objectsCount,
      commitsCount,
      sqliteDatabaseSizeBytes,
      sqliteBytesPerObj,
      readQueryCount: this.readQueryCount,
      cloneCacheHits: this.cloneCacheHits,
      cloneCacheMisses: this.cloneCacheMisses,
      writeActor: { ...this.writeActorMetrics },
      r2Metrics: { ...this.r2Store.metrics },
    };
  }

  async destroyRepo(repoId: string): Promise<{ deletedR2Keys: number }> {
    const prefix = `repos/${repoId}/`;
    const keys = await this.r2Store.listPrefix(prefix);
    if (keys.length > 0) {
      await Promise.all(keys.map((k) => this.r2Store.delete(k)));
    }
    await this.ctx.storage.deleteAll();
    initDoRepoSchema(this.sql);
    this.refsSnapshotCache = readDoRefsSnapshot(this.sql);
    this.peeledTagsCache = null;
    this.repoIdCache = null;
    this.readQueryCount = 0;
    this.cloneCacheHits = 0;
    this.cloneCacheMisses = 0;
    this.writeActorMetrics.groupCommitBatches = 0;
    this.writeActorMetrics.groupCommitTotalPushes = 0;
    this.writeActorMetrics.groupCommitMaxBatchSize = 0;
    this.writeActorMetrics.flushCommits = 0;
    this.writeActorMetrics.occConflicts = 0;
    return { deletedR2Keys: keys.length };
  }

  // ------------------------------------------------------------------
  // Internal graph & upload-pack helpers
  // ------------------------------------------------------------------

  private async getPeeledTagTargets(
    refs: ReadonlyArray<{ name: string; oidHex: string }>,
    refsVersion: string,
    snapAccess: ReturnType<RepoDurableObject["createSqlReadAccess"]>,
  ): Promise<Map<string, string>> {
    const tagRefs = refs.filter((r) => r.name.startsWith("refs/tags/"));
    if (tagRefs.length === 0) return new Map();
    if (refsVersion && this.peeledTagsCache && this.peeledTagsCache.refsVersion === refsVersion) {
      return this.peeledTagsCache.map;
    }
    const out = new Map<string, string>();
    for (const r of tagRefs) {
      const loc = snapAccess.getObjectLocation(r.oidHex);
      if (loc && loc.objType === OBJ_TAG) {
        const peeled = await this.peelTagToTarget(r.oidHex, snapAccess);
        if (peeled) out.set(r.oidHex, peeled);
      }
    }
    if (refsVersion) {
      this.peeledTagsCache = { refsVersion, map: out };
    }
    return out;
  }

  private async peelTagToTarget(
    startHex: string,
    snap: ReturnType<RepoDurableObject["createSqlReadAccess"]>,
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

  private async validateWantsInternal(
    wants: readonly string[],
    snap: ReturnType<RepoDurableObject["createSqlReadAccess"]>,
  ): Promise<string | null> {
    if (wants.length === 0) return null;
    const refSnap = this.refsSnapshotCache;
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
  }

  private async computeShallowUpdatesInternal(
    req: UploadPackRequestSpec,
    snap: ReturnType<RepoDurableObject["createSqlReadAccess"]>,
  ): Promise<{ shallows: string[]; unshallows: string[] }> {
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
  }

  private async computeUploadPackInternal(
    repoId: string,
    req: UploadPackRequestSpec,
    isFullClone: boolean,
    snap: ReturnType<RepoDurableObject["createSqlReadAccess"]>,
  ): Promise<{
    packBytes: Uint8Array;
    objectCount: number;
    acks: string[];
    shallows: string[];
    unshallows: string[];
    stats: PackWriteStats;
    refsVersion: string;
  }> {
    const refSnap = this.refsSnapshotCache;
    const clientShallowsSet = new Set(req.clientShallows);
    const deepenNotSet = new Set(req.deepenNot ?? []);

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

      shallowVisitedCommits = new Set(minDepth.keys());
      for (const s of boundarySet) newShallows.push(s);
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

    const clientHasCommits = new Set<string>();
    const sendCommitSet = new Set<string>();

    if (clientShallowsSet.size === 0 && !hasDeepenModifier) {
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
      for (const c of heap) {
        if (((flags.get(c.oidHex) ?? 0) & FLAG_HAVE) !== 0) {
          clientHasCommits.add(c.oidHex);
        }
      }
    } else {
      const haveStack = [...haveCommitSeeds];
      while (haveStack.length > 0) {
        const cid = haveStack.pop()!;
        if (clientHasCommits.has(cid)) continue;
        clientHasCommits.add(cid);
        if (clientShallowsSet.has(cid)) continue;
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
    for (const cid of sendCommitSet) sendOidSet.add(cid);
    for (const tid of wantTagOids) {
      if (!knownObjectSet.has(tid)) sendOidSet.add(tid);
    }
    for (const oid of wantNonCommitOids) {
      if (!knownObjectSet.has(oid)) sendOidSet.add(oid);
    }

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
      if (c) wantRootTrees.add(c.treeHex);
    }

    let levelWantByPath = new Map<string, Set<string>>();
    let levelHaveByPath = new Map<string, Set<string>>();
    if (wantRootTrees.size > 0) {
      levelWantByPath.set("", wantRootTrees);
      if (frontierHaveTrees.size > 0) {
        for (const hHex of frontierHaveTrees) knownObjectSet.add(hHex);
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
          if (sendOidSet.has(wHex) || knownObjectSet.has(wHex)) continue;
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
            for (const e of parseTree(hObj.body)) {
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
          for (const e of parseTree(obj.body)) {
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
                for (const ph of pairedHaveTrees) hSet.add(ph);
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
      objectStore: this.r2Store,
    });

    if (isFullClone && refSnap.refsVersion) {
      const cacheKey = `repos/${repoId}/clone-cache/${refSnap.refsVersion}.pack`;
      const releaseLease = this.acquireKeyLease(cacheKey);
      try {
        await this.r2Store.put(cacheKey, built.packBytes);
      } finally {
        releaseLease();
      }
    }

    return {
      packBytes: built.packBytes,
      objectCount: locations.length,
      acks: commonHaves,
      shallows: newShallows,
      unshallows,
      stats: built.stats,
      refsVersion: refSnap.refsVersion,
    };
  }
}
