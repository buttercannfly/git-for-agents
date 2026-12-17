import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { PreparedPush } from "../git/pack-parser.js";
import { GeneratedPackEntryLayout } from "../git/pack-writer.js";
import { ZERO_OID_HEX, bytesToHex, hexToBytes } from "../git/oid.js";

export interface RefUpdateResult {
  refName: string;
  ok: boolean;
  reason?: string;
}

export interface PushCommitOutcome {
  results: RefUpdateResult[];
  refsSnapshot: RefsSnapshot;
  inlineStats: { inlineCount: number; inlineBytes: number };
}

export interface RefsSnapshot {
  head: string;
  refs: Array<{ name: string; oidHex: string }>;
  refsVersion: string;
}

export interface FlushCommitPayload {
  objectKey: string;
  byteLen: number;
  objectCount: number;
  packSha1: Uint8Array;
  oldPackIds: number[];
  layouts: GeneratedPackEntryLayout[];
}

export interface WriteActorMetrics {
  groupCommitBatches: number;
  groupCommitTotalPushes: number;
  groupCommitMaxBatchSize: number;
  flushCommits: number;
  occConflicts: number;
}

type ActorMsg =
  | {
      kind: "push";
      push: PreparedPush;
      resolve: (out: PushCommitOutcome) => void;
      reject: (err: Error) => void;
    }
  | {
      kind: "flush";
      payload: FlushCommitPayload;
      resolve: (newPackId: number) => void;
      reject: (err: Error) => void;
    }
  | {
      kind: "barrier";
      resolve: () => void;
    };

export function computeRefsVersion(head: string, refs: ReadonlyArray<{ name: string; oidHex: string }>): string {
  const hash = crypto.createHash("sha1");
  hash.update(`head:${head}\n`);
  const sorted = [...refs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const r of sorted) {
    hash.update(`${r.name}:${r.oidHex}\n`);
  }
  return hash.digest("hex");
}

export function readRefsSnapshotFromDb(db: DatabaseSync): RefsSnapshot {
  const headRow = db.prepare("SELECT value FROM meta WHERE key = 'head'").get() as
    | { value: string }
    | undefined;
  const head = headRow?.value ?? "refs/heads/main";
  const rows = db.prepare("SELECT name, oid FROM refs ORDER BY name ASC").all() as Array<{
    name: string;
    oid: Uint8Array;
  }>;
  const refs = rows.map((r) => ({
    name: r.name,
    oidHex: bytesToHex(r.oid),
  }));
  const refsVersionRow = db.prepare("SELECT value FROM meta WHERE key = 'refs_version'").get() as
    | { value: string }
    | undefined;
  const refsVersion =
    refsVersionRow && refsVersionRow.value
      ? refsVersionRow.value
      : computeRefsVersion(head, refs);
  return { head, refs, refsVersion };
}

/**
 * Single-writer per-repo DO Actor:
 * - Serializes all SQLite mutations in `BEGIN IMMEDIATE`
 * - Coalesces concurrently queued pushes into a single Group Commit transaction (shared fsync)
 * - Performs per-branch OCC CAS inside SAVEPOINTs (with full rollback for `--atomic` pushes)
 * - Executes concurrency-safe Flush commits without touching concurrently arrived inline packs
 */
export class RepoWriteActor {
  private readonly queue: ActorMsg[] = [];
  private running = false;
  private closed = false;
  private pumpScheduled = false;
  public readonly metrics: WriteActorMetrics = {
    groupCommitBatches: 0,
    groupCommitTotalPushes: 0,
    groupCommitMaxBatchSize: 0,
    flushCommits: 0,
    occConflicts: 0,
  };

  constructor(
    private readonly db: DatabaseSync,
    private readonly maxBatchSize: number,
    private readonly onCommittedSnapshot: (snapshot: RefsSnapshot, inlineStats: { inlineCount: number; inlineBytes: number }) => void,
  ) {}

  enqueuePush(push: PreparedPush): Promise<PushCommitOutcome> {
    if (this.closed) {
      return Promise.reject(new Error("RepoWriteActor is closed"));
    }
    return new Promise<PushCommitOutcome>((resolve, reject) => {
      this.queue.push({ kind: "push", push, resolve, reject });
      this.schedulePump();
    });
  }

  enqueueFlushCommit(payload: FlushCommitPayload): Promise<number> {
    if (this.closed) {
      return Promise.reject(new Error("RepoWriteActor is closed"));
    }
    return new Promise<number>((resolve, reject) => {
      this.queue.push({ kind: "flush", payload, resolve, reject });
      this.schedulePump();
    });
  }

  drain(): Promise<void> {
    if (!this.running && this.queue.length === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.queue.push({ kind: "barrier", resolve });
      this.schedulePump();
    });
  }

  async close(): Promise<void> {
    await this.drain();
    this.closed = true;
  }

  private schedulePump(): void {
    if (this.running || this.pumpScheduled) return;
    this.pumpScheduled = true;
    // Use setImmediate so all I/O & worker completions arriving in the same libuv poll turn
    // coalesce into a single Group Commit transaction before the actor runs BEGIN IMMEDIATE.
    setImmediate(() => {
      this.pumpScheduled = false;
      this.runLoop();
    });
  }

  private runLoop(): void {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length > 0) {
        const head = this.queue[0];
        if (head.kind === "barrier") {
          this.queue.shift();
          head.resolve();
          continue;
        }
        if (head.kind === "flush") {
          this.queue.shift();
          this.executeFlushCommit(head);
          continue;
        }

        // Drain contiguous Push messages into a single Group Commit batch
        const batch: Array<Extract<ActorMsg, { kind: "push" }>> = [];
        while (
          this.queue.length > 0 &&
          this.queue[0].kind === "push" &&
          batch.length < this.maxBatchSize
        ) {
          batch.push(this.queue.shift() as Extract<ActorMsg, { kind: "push" }>);
        }
        this.executeGroupCommit(batch);
      }
    } finally {
      this.running = false;
      if (this.queue.length > 0) {
        this.schedulePump();
      }
    }
  }

  private executeGroupCommit(batch: Array<Extract<ActorMsg, { kind: "push" }>>): void {
    const outcomes: RefUpdateResult[][] = [];
    let finalSnapshot: RefsSnapshot;
    let inlineStats: { inlineCount: number; inlineBytes: number };

    try {
      const nowSec = Math.floor(Date.now() / 1000);
      this.db.exec("BEGIN IMMEDIATE;");

      const stmtSelectRef = this.db.prepare("SELECT oid FROM refs WHERE name = ?");
      const stmtCountRefs = this.db.prepare("SELECT COUNT(*) AS c FROM refs");
      const stmtUpsertRef = this.db.prepare(
        "INSERT INTO refs (name, oid, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET oid = excluded.oid, updated_at = excluded.updated_at",
      );
      const stmtDeleteRef = this.db.prepare("DELETE FROM refs WHERE name = ?");
      const stmtUpdateHead = this.db.prepare(
        "INSERT INTO meta (key, value) VALUES ('head', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      );
      const stmtInsertPack = this.db.prepare(
        "INSERT INTO packs (is_inline, object_key, byte_len, object_count, pack_sha1, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      const stmtInsertObj = this.db.prepare(
        "INSERT OR IGNORE INTO objects (oid, obj_type, raw_len, entry_size, pack_id, zlib_offset, zlib_len, is_delta, delta_base_oid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      const stmtInsertCommit = this.db.prepare(
        "INSERT OR IGNORE INTO commits (oid, tree_oid, generation, parents, committer_ts) VALUES (?, ?, ?, COALESCE(?, X''), ?)",
      );

      for (let i = 0; i < batch.length; i++) {
        const msg = batch[i];
        const { push } = msg;
        const sp = `push_${i}`;
        this.db.exec(`SAVEPOINT ${sp};`);

        const wasRepoEmpty = (stmtCountRefs.get() as { c: number }).c === 0;
        const cmdResults: RefUpdateResult[] = [];
        const passingCmds: Array<{ refName: string; oldOidHex: string; newOidHex: string }> = [];
        let firstFailureReason: string | null = null;

        for (const cmd of push.commands) {
          const curRow = stmtSelectRef.get(cmd.refName) as { oid: Uint8Array } | undefined;
          const curHex = curRow ? bytesToHex(curRow.oid) : ZERO_OID_HEX;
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
            // Update existing ref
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
            this.metrics.occConflicts++;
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
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
          this.db.exec(`RELEASE SAVEPOINT ${sp};`);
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
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
          this.db.exec(`RELEASE SAVEPOINT ${sp};`);
          outcomes.push(cmdResults);
          continue;
        }

        const hasNonDeletePass = passingCmds.some((c) => c.newOidHex !== ZERO_OID_HEX);
        if (hasNonDeletePass && push.hasPack && push.packBytes && push.packSha1) {
          const packRes = stmtInsertPack.run(
            push.isInline ? 1 : 0,
            push.objectKey,
            push.packBytes.byteLength,
            push.objectCount,
            push.packSha1,
            nowSec,
            push.isInline ? push.packBytes : null,
          );
          const packId = Number(packRes.lastInsertRowid);

          for (const obj of push.objects) {
            stmtInsertObj.run(
              obj.oid,
              obj.objType,
              obj.rawLen,
              obj.entrySize,
              packId,
              obj.zlibOffset,
              obj.zlibLen,
              obj.isDelta ? 1 : 0,
              obj.deltaBaseOid,
            );
          }

          for (const commit of push.commits) {
            const parentsParam =
              commit.parentsBlob.byteLength === 0 ? new Uint8Array(0) : commit.parentsBlob;
            stmtInsertCommit.run(
              commit.oid,
              commit.treeOid,
              commit.generation,
              parentsParam,
              commit.committerTs,
            );
          }
        }

        const createdBranches: string[] = [];
        for (const cmd of passingCmds) {
          if (cmd.newOidHex === ZERO_OID_HEX) {
            stmtDeleteRef.run(cmd.refName);
          } else {
            stmtUpsertRef.run(cmd.refName, hexToBytes(cmd.newOidHex), nowSec);
            if (cmd.oldOidHex === ZERO_OID_HEX && cmd.refName.startsWith("refs/heads/")) {
              createdBranches.push(cmd.refName);
            }
          }
        }

        // Initial push HEAD correction: if repository previously had 0 refs, and main was not created,
        // point HEAD to the first created branch (e.g., master).
        if (
          wasRepoEmpty &&
          createdBranches.length > 0 &&
          !createdBranches.includes("refs/heads/main")
        ) {
          stmtUpdateHead.run(createdBranches[0]);
        }

        this.db.exec(`RELEASE SAVEPOINT ${sp};`);
        outcomes.push(cmdResults);
      }

      // Compute and persist updated refs_version inside the same transaction
      const headRow = this.db.prepare("SELECT value FROM meta WHERE key = 'head'").get() as {
        value: string;
      };
      const refRows = this.db.prepare("SELECT name, oid FROM refs ORDER BY name ASC").all() as Array<{
        name: string;
        oid: Uint8Array;
      }>;
      const refs = refRows.map((r) => ({ name: r.name, oidHex: bytesToHex(r.oid) }));
      const refsVersion = computeRefsVersion(headRow.value, refs);
      this.db
        .prepare(
          "INSERT INTO meta (key, value) VALUES ('refs_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .run(refsVersion);

      const inlineRow = this.db
        .prepare(
          "SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_len), 0) AS bytes FROM packs WHERE is_inline = 1",
        )
        .get() as { cnt: number; bytes: number };
      inlineStats = {
        inlineCount: Number(inlineRow.cnt),
        inlineBytes: Number(inlineRow.bytes),
      };

      this.db.exec("COMMIT;");
      finalSnapshot = { head: headRow.value, refs, refsVersion };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      const error = err instanceof Error ? err : new Error(String(err));
      for (const msg of batch) {
        msg.reject(error);
      }
      return;
    }

    this.metrics.groupCommitBatches++;
    this.metrics.groupCommitTotalPushes += batch.length;
    if (batch.length > this.metrics.groupCommitMaxBatchSize) {
      this.metrics.groupCommitMaxBatchSize = batch.length;
    }

    this.onCommittedSnapshot(finalSnapshot, inlineStats);
    for (let i = 0; i < batch.length; i++) {
      batch[i].resolve({
        results: outcomes[i],
        refsSnapshot: finalSnapshot,
        inlineStats,
      });
    }
  }

  private executeFlushCommit(msg: Extract<ActorMsg, { kind: "flush" }>): void {
    const { payload } = msg;
    if (payload.oldPackIds.length === 0) {
      msg.resolve(0);
      return;
    }

    let newPackId = 0;
    let snapshot: RefsSnapshot;
    let inlineStats: { inlineCount: number; inlineBytes: number };

    try {
      const nowSec = Math.floor(Date.now() / 1000);
      this.db.exec("BEGIN IMMEDIATE;");

      const packRes = this.db
        .prepare(
          "INSERT INTO packs (is_inline, object_key, byte_len, object_count, pack_sha1, created_at, data) VALUES (0, ?, ?, ?, ?, ?, NULL)",
        )
        .run(
          payload.objectKey,
          payload.byteLen,
          payload.objectCount,
          payload.packSha1,
          nowSec,
        );
      newPackId = Number(packRes.lastInsertRowid);

      const placeholders = payload.oldPackIds.map(() => "?").join(",");
      const stmtUpdateObj = this.db.prepare(
        `UPDATE objects SET pack_id = ?, zlib_offset = ?, zlib_len = ?, entry_size = ?, is_delta = ?, delta_base_oid = ? WHERE oid = ? AND pack_id IN (${placeholders})`,
      );

      for (const layout of payload.layouts) {
        stmtUpdateObj.run(
          newPackId,
          layout.zlibOffset,
          layout.zlibLen,
          layout.entrySize,
          layout.isDelta ? 1 : 0,
          layout.deltaBaseOid,
          layout.oid,
          ...payload.oldPackIds,
        );
      }

      // Only delete old inline packs from the snapshot that have zero remaining object references
      this.db
        .prepare(
          `DELETE FROM packs WHERE pack_id IN (${placeholders}) AND NOT EXISTS (SELECT 1 FROM objects o WHERE o.pack_id = packs.pack_id)`,
        )
        .run(...payload.oldPackIds);

      const inlineRow = this.db
        .prepare(
          "SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_len), 0) AS bytes FROM packs WHERE is_inline = 1",
        )
        .get() as { cnt: number; bytes: number };
      inlineStats = {
        inlineCount: Number(inlineRow.cnt),
        inlineBytes: Number(inlineRow.bytes),
      };

      snapshot = readRefsSnapshotFromDb(this.db);
      this.db.exec("COMMIT;");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      msg.reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    this.metrics.flushCommits++;
    this.onCommittedSnapshot(snapshot, inlineStats);
    msg.resolve(newPackId);
  }
}
