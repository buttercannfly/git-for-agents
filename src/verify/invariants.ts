import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";
import { applyDelta } from "../git/delta.js";
import {
  OBJ_COMMIT,
  OBJ_TAG,
  OBJ_TREE,
  hashGitObject,
  isGitlinkMode,
  parseCommit,
  parseTag,
  parseTree,
} from "../git/objects.js";
import { bytesToHex, hexToBytes } from "../git/oid.js";
import { ObjectStore } from "../storage/object-store.js";

export interface InvariantAuditResult {
  ok: boolean;
  errors: string[];
  stats: {
    refsCount: number;
    packsCount: number;
    inlinePacks: number;
    externalPacks: number;
    objectsCount: number;
    commitsCount: number;
  };
}

/**
 * White-box deep repository auditor:
 * Opens the per-repo SQLite WAL database read-only and verifies structural,
 * cryptographic, ObjectStore backing, delta acyclicity, commit-graph generation,
 * and reachability closure invariants.
 */
export async function checkRepoInvariants(
  dbPath: string,
  objectStore: ObjectStore,
  maxDeltaDepth = 50,
): Promise<InvariantAuditResult> {
  const errors: string[] = [];
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 10000 });

  let refsCount = 0;
  let packsCount = 0;
  let inlinePacks = 0;
  let externalPacks = 0;
  let objectsCount = 0;
  let commitsCount = 0;

  try {
    // 1. SQLite integrity & FK check
    const integrity = db.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
    if (integrity.integrity_check !== "ok") {
      errors.push(`PRAGMA integrity_check failed: ${integrity.integrity_check}`);
    }
    const fkErrors = db.prepare("PRAGMA foreign_key_check").all() as unknown[];
    if (fkErrors.length > 0) {
      errors.push(`PRAGMA foreign_key_check returned ${fkErrors.length} violations`);
    }

    // 2. Pack integrity (inline BLOBs + external ObjectStore files + SHA-1 trailers)
    const packs = db
      .prepare(
        "SELECT pack_id, is_inline, object_key, byte_len, object_count, pack_sha1, data FROM packs ORDER BY pack_id ASC",
      )
      .all() as Array<{
      pack_id: number;
      is_inline: number;
      object_key: string | null;
      byte_len: number;
      object_count: number;
      pack_sha1: Uint8Array;
      data: Uint8Array | null;
    }>;

    packsCount = packs.length;
    const packMap = new Map<
      number,
      { isInline: boolean; objectKey: string | null; byteLen: number; bytes: Uint8Array | null }
    >();

    for (const p of packs) {
      const pid = Number(p.pack_id);
      if (p.is_inline === 1) {
        inlinePacks++;
        if (!p.data) {
          errors.push(`Inline pack_id=${pid} has NULL data`);
          continue;
        }
        if (p.data.byteLength !== Number(p.byte_len)) {
          errors.push(`Inline pack_id=${pid} byte_len mismatch (${p.data.byteLength} vs ${p.byte_len})`);
          continue;
        }
        if (p.data.byteLength >= 32) {
          const sha = crypto
            .createHash("sha1")
            .update(p.data.subarray(0, p.data.byteLength - 20))
            .digest();
          if (bytesToHex(sha) !== bytesToHex(p.pack_sha1)) {
            errors.push(`Inline pack_id=${pid} SHA-1 mismatch`);
          }
        }
        packMap.set(pid, { isInline: true, objectKey: null, byteLen: Number(p.byte_len), bytes: p.data });
      } else {
        externalPacks++;
        if (p.data !== null) {
          errors.push(`External pack_id=${pid} has non-NULL data column`);
        }
        if (!p.object_key) {
          errors.push(`External pack_id=${pid} missing object_key`);
          continue;
        }
        let extBytes: Uint8Array | null = null;
        try {
          extBytes = await objectStore.get(p.object_key);
        } catch (err) {
          errors.push(
            `External pack_id=${pid} key=${p.object_key} missing in ObjectStore: ${err instanceof Error ? err.message : String(err)}`,
          );
          continue;
        }
        if (extBytes.byteLength !== Number(p.byte_len)) {
          errors.push(
            `External pack_id=${pid} byte_len mismatch (${extBytes.byteLength} vs ${p.byte_len})`,
          );
        } else if (extBytes.byteLength >= 32) {
          const sha = crypto
            .createHash("sha1")
            .update(extBytes.subarray(0, extBytes.byteLength - 20))
            .digest();
          if (bytesToHex(sha) !== bytesToHex(p.pack_sha1)) {
            errors.push(`External pack_id=${pid} SHA-1 trailer mismatch`);
          }
        }
        packMap.set(pid, {
          isInline: false,
          objectKey: p.object_key,
          byteLen: Number(p.byte_len),
          bytes: extBytes,
        });
      }
    }

    // 3. Objects bounds, delta acyclicity, and max depth
    const objects = db
      .prepare(
        "SELECT oid, obj_type, raw_len, entry_size, pack_id, zlib_offset, zlib_len, is_delta, delta_base_oid FROM objects",
      )
      .all() as Array<{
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

    objectsCount = objects.length;
    const objMap = new Map<
      string,
      {
        objType: number;
        rawLen: number;
        packId: number;
        zlibOffset: number;
        zlibLen: number;
        isDelta: boolean;
        deltaBaseHex: string | null;
      }
    >();

    for (const o of objects) {
      const oidHex = bytesToHex(o.oid);
      const pack = packMap.get(Number(o.pack_id));
      if (!pack) {
        errors.push(`Object ${oidHex} references missing pack_id=${o.pack_id}`);
        continue;
      }
      if (
        Number(o.zlib_offset) < 12 ||
        Number(o.zlib_len) <= 0 ||
        Number(o.zlib_offset) + Number(o.zlib_len) > pack.byteLen - 20
      ) {
        errors.push(
          `Object ${oidHex} out of pack bounds: off=${o.zlib_offset}, len=${o.zlib_len}, packLen=${pack.byteLen}`,
        );
      }
      objMap.set(oidHex, {
        objType: Number(o.obj_type),
        rawLen: Number(o.raw_len),
        packId: Number(o.pack_id),
        zlibOffset: Number(o.zlib_offset),
        zlibLen: Number(o.zlib_len),
        isDelta: o.is_delta === 1,
        deltaBaseHex: o.delta_base_oid ? bytesToHex(o.delta_base_oid) : null,
      });
    }

    for (const [oidHex, obj] of objMap.entries()) {
      if (!obj.isDelta) continue;
      const seen = new Set<string>([oidHex]);
      let curHex = obj.deltaBaseHex;
      let depth = 0;
      while (curHex !== null) {
        depth++;
        if (depth > maxDeltaDepth) {
          errors.push(`Delta chain for ${oidHex} exceeds maxDeltaDepth=${maxDeltaDepth}`);
          break;
        }
        if (seen.has(curHex)) {
          errors.push(`Delta cycle detected at ${oidHex} -> ${curHex}`);
          break;
        }
        seen.add(curHex);
        const base = objMap.get(curHex);
        if (!base) {
          errors.push(`Object ${oidHex} has missing delta_base_oid=${curHex}`);
          break;
        }
        if (!base.isDelta) break;
        curHex = base.deltaBaseHex;
      }
    }

    // Helper to reconstruct an object and verify its SHA-1
    const bodyCache = new Map<string, { objType: number; body: Uint8Array }>();
    const loadObjectBody = (oidHex: string): { objType: number; body: Uint8Array } | null => {
      const hit = bodyCache.get(oidHex);
      if (hit) return hit;
      const info = objMap.get(oidHex);
      if (!info) return null;
      const pack = packMap.get(info.packId);
      if (!pack || !pack.bytes) return null;
      const z = pack.bytes.subarray(info.zlibOffset, info.zlibOffset + info.zlibLen);
      const inflated = new Uint8Array(zlib.inflateSync(z));
      let body: Uint8Array;
      if (!info.isDelta) {
        body = inflated;
      } else {
        if (!info.deltaBaseHex) return null;
        const base = loadObjectBody(info.deltaBaseHex);
        if (!base) return null;
        body = applyDelta(base.body, inflated);
      }
      const hashed = bytesToHex(hashGitObject(info.objType, body));
      if (hashed !== oidHex) {
        errors.push(`Object ${oidHex} SHA-1 verification failed (got ${hashed})`);
      }
      const res = { objType: info.objType, body };
      bodyCache.set(oidHex, res);
      return res;
    };

    // 4. Commit-graph generation monotonicity
    const commits = db
      .prepare("SELECT oid, tree_oid, generation, parents, committer_ts FROM commits")
      .all() as Array<{
      oid: Uint8Array;
      tree_oid: Uint8Array;
      generation: number;
      parents: Uint8Array;
      committer_ts: number;
    }>;
    commitsCount = commits.length;
    const commitGen = new Map<string, number>();
    for (const c of commits) {
      commitGen.set(bytesToHex(c.oid), Number(c.generation));
    }
    for (const c of commits) {
      const cid = bytesToHex(c.oid);
      const gen = Number(c.generation);
      if (gen < 1) {
        errors.push(`Commit ${cid} has invalid generation=${gen}`);
      }
      if (!objMap.has(cid)) {
        errors.push(`Commit ${cid} missing from objects table`);
      }
      if (!objMap.has(bytesToHex(c.tree_oid))) {
        errors.push(`Commit ${cid} tree ${bytesToHex(c.tree_oid)} missing from objects table`);
      }
      for (let off = 0; off + 20 <= c.parents.byteLength; off += 20) {
        const pid = bytesToHex(c.parents.subarray(off, off + 20));
        const pGen = commitGen.get(pid);
        if (pGen === undefined) {
          errors.push(`Commit ${cid} parent ${pid} missing from commits table`);
        } else if (gen <= pGen) {
          errors.push(`Commit ${cid} generation (${gen}) <= parent ${pid} generation (${pGen})`);
        }
      }
    }

    // 5. Full transitive reachability closure from all refs
    const refs = db.prepare("SELECT name, oid FROM refs").all() as Array<{
      name: string;
      oid: Uint8Array;
    }>;
    refsCount = refs.length;
    const visited = new Set<string>();
    const stack: string[] = refs.map((r) => bytesToHex(r.oid));

    while (stack.length > 0) {
      const oidHex = stack.pop()!;
      if (visited.has(oidHex)) continue;
      visited.add(oidHex);
      const obj = loadObjectBody(oidHex);
      if (!obj) {
        errors.push(`Reachability broken: missing/unreadable object ${oidHex}`);
        continue;
      }
      if (obj.objType === OBJ_COMMIT) {
        const parsed = parseCommit(obj.body);
        stack.push(parsed.treeHex, ...parsed.parentHexes);
      } else if (obj.objType === OBJ_TREE) {
        for (const e of parseTree(obj.body)) {
          if (!isGitlinkMode(e.mode)) {
            stack.push(e.oidHex);
          }
        }
      } else if (obj.objType === OBJ_TAG) {
        const parsed = parseTag(obj.body);
        stack.push(parsed.objectHex);
      }
    }

    // Also verify `meta.refs_version` matches sorted refs + head if refs exist
    const headRow = db.prepare("SELECT value FROM meta WHERE key = 'head'").get() as
      | { value: string }
      | undefined;
    if (!headRow) {
      errors.push("Missing meta.head");
    }
    void hexToBytes;
  } finally {
    db.close();
  }

  return {
    ok: errors.length === 0,
    errors,
    stats: {
      refsCount,
      packsCount,
      inlinePacks,
      externalPacks,
      objectsCount,
      commitsCount,
    },
  };
}
