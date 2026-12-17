import { applyDelta } from "./delta.js";
import { OBJ_OFS_DELTA, OBJ_REF_DELTA, hashGitObject } from "./objects.js";
import { ZERO_OID_HEX, bytesToHex } from "./oid.js";
import {
  CommitMeta,
  PackWorkerResult,
  ParsedPackObject,
  UnresolvedDeltaEntry,
  extractObjectReferences,
} from "./pack-core.js";

export interface ExternalBaseObject {
  oid: Uint8Array;
  objType: number;
  body: Uint8Array;
  deltaDepth: number;
}

export interface ExternalReadView {
  hasObject(oidHex: string): boolean;
  getCommitGeneration(oidHex: string): number | null;
  resolveBaseObject(oidHex: string): Promise<ExternalBaseObject | null>;
}

export interface RefUpdateCommand {
  oldOidHex: string;
  newOidHex: string;
  refName: string;
}

export interface PreparedCommitRow {
  oid: Uint8Array;
  oidHex: string;
  treeOid: Uint8Array;
  generation: number;
  parentsBlob: Uint8Array;
  committerTs: number;
}

export interface PreparedPush {
  commands: RefUpdateCommand[];
  atomic: boolean;
  hasPack: boolean;
  packBytes: Uint8Array | null;
  packSha1: Uint8Array | null;
  packSha1Hex: string | null;
  objectCount: number;
  objects: ParsedPackObject[];
  commits: PreparedCommitRow[];
  isInline: boolean;
  objectKey: string | null;
}

/**
 * Runtime-agnostic push preparation after `parseAndVerifyPackSync` has already run:
 * 1. Resolves thin-pack external REF_DELTA chains using the caller's readView (depth-checked & cycle-safe).
 * 2. Verifies reachability closure / connectivity for all non-delete ref updates.
 * 3. Computes topological commit generations for the commits table.
 */
export async function preparePushFromParsed(args: {
  parsed: Omit<PackWorkerResult, "id" | "ok"> | null;
  packBytes: Uint8Array | null;
  commands: RefUpdateCommand[];
  atomic: boolean;
  maxDeltaDepth: number;
  readView: ExternalReadView;
}): Promise<Omit<PreparedPush, "isInline" | "objectKey">> {
  const { parsed, packBytes, commands, atomic, maxDeltaDepth, readView } = args;

  const nonDeleteTargets = commands
    .filter((c) => c.newOidHex !== ZERO_OID_HEX)
    .map((c) => c.newOidHex);

  if (!parsed) {
    // Empty push (only deletions or re-pointing existing OIDs)
    for (const target of nonDeleteTargets) {
      if (!readView.hasObject(target)) {
        throw new Error(`Missing target object ${target} in empty-pack push`);
      }
    }
    return {
      commands,
      atomic,
      hasPack: false,
      packBytes: null,
      packSha1: null,
      packSha1Hex: null,
      objectCount: 0,
      objects: [],
      commits: [],
    };
  }

  const allObjects = [...parsed.resolved];
  const incomingByHex = new Map<string, ParsedPackObject>();
  for (const obj of allObjects) {
    if (!incomingByHex.has(obj.oidHex)) {
      incomingByHex.set(obj.oidHex, obj);
    }
  }

  // Resolve thin-pack entries (REF_DELTA referencing existing repo objects, plus any dependent OFS/REF chains)
  if (parsed.unresolved.length > 0) {
    const thinObjects = await resolveThinEntries(
      parsed.unresolved,
      allObjects,
      maxDeltaDepth,
      readView,
    );
    for (const obj of thinObjects) {
      allObjects.push(obj);
      if (!incomingByHex.has(obj.oidHex)) {
        incomingByHex.set(obj.oidHex, obj);
      }
    }
  }

  // Verify connectivity: every ref target and every object transitively referenced by newly pushed objects must exist
  const visited = new Set<string>();
  const stack: string[] = [...nonDeleteTargets];
  while (stack.length > 0) {
    const oidHex = stack.pop()!;
    if (visited.has(oidHex)) continue;
    visited.add(oidHex);

    const incoming = incomingByHex.get(oidHex);
    if (!incoming) {
      if (!readView.hasObject(oidHex)) {
        throw new Error(`Connectivity check failed: missing object ${oidHex}`);
      }
      // Existing committed object is already closed in DB
      continue;
    }

    for (const refHex of incoming.referencedHexes) {
      if (!visited.has(refHex)) {
        stack.push(refHex);
      }
    }
  }

  // Compute topological generation numbers for all incoming commits
  const incomingCommits = new Map<string, { oid: Uint8Array; meta: CommitMeta }>();
  for (const obj of incomingByHex.values()) {
    if (obj.commitMeta) {
      incomingCommits.set(obj.oidHex, { oid: obj.oid, meta: obj.commitMeta });
    }
  }

  const generationMemo = new Map<string, number>();
  const activeStack = new Set<string>();

  const getGeneration = (startHex: string): number => {
    const cachedStart = generationMemo.get(startHex);
    if (cachedStart !== undefined) return cachedStart;

    const genStack: Array<{ oidHex: string; expanded: boolean }> = [{ oidHex: startHex, expanded: false }];
    while (genStack.length > 0) {
      const frame = genStack[genStack.length - 1];
      const commitHex = frame.oidHex;

      if (!frame.expanded) {
        if (generationMemo.has(commitHex)) {
          genStack.pop();
          continue;
        }
        if (activeStack.has(commitHex)) {
          throw new Error(`Commit cycle detected at ${commitHex}`);
        }
        const existingGen = readView.getCommitGeneration(commitHex);
        if (existingGen !== null) {
          generationMemo.set(commitHex, existingGen);
          genStack.pop();
          continue;
        }
        const inc = incomingCommits.get(commitHex);
        if (!inc) {
          throw new Error(`Connectivity check failed: missing parent commit ${commitHex}`);
        }
        activeStack.add(commitHex);
        frame.expanded = true;
        for (const pHex of inc.meta.parentHexes) {
          if (generationMemo.has(pHex)) continue;
          if (activeStack.has(pHex)) {
            throw new Error(`Commit cycle detected at ${pHex}`);
          }
          genStack.push({ oidHex: pHex, expanded: false });
        }
      } else {
        const inc = incomingCommits.get(commitHex)!;
        let maxParentGen = 0;
        for (const pHex of inc.meta.parentHexes) {
          const pGen = generationMemo.get(pHex);
          if (pGen === undefined) {
            throw new Error(`Missing computed generation for parent commit ${pHex}`);
          }
          if (pGen > maxParentGen) maxParentGen = pGen;
        }
        activeStack.delete(commitHex);
        generationMemo.set(commitHex, maxParentGen + 1);
        genStack.pop();
      }
    }
    return generationMemo.get(startHex)!;
  };

  const preparedCommits: PreparedCommitRow[] = [];
  for (const [oidHex, inc] of incomingCommits.entries()) {
    const generation = getGeneration(oidHex);
    preparedCommits.push({
      oid: inc.oid,
      oidHex,
      treeOid: inc.meta.treeOid,
      generation,
      parentsBlob: inc.meta.parentsBlob,
      committerTs: inc.meta.committerTs,
    });
  }

  // Deduplicate objects by oidHex while preserving pack order
  const dedupedObjects: ParsedPackObject[] = [];
  const seenHex = new Set<string>();
  for (const obj of allObjects) {
    if (!seenHex.has(obj.oidHex)) {
      seenHex.add(obj.oidHex);
      dedupedObjects.push(obj);
    }
  }

  return {
    commands,
    atomic,
    hasPack: true,
    packBytes,
    packSha1: parsed.packSha1,
    packSha1Hex: bytesToHex(parsed.packSha1),
    objectCount: parsed.objectCount,
    objects: dedupedObjects,
    commits: preparedCommits,
  };
}

export async function resolveThinEntries(
  unresolved: UnresolvedDeltaEntry[],
  alreadyResolved: ParsedPackObject[],
  maxDeltaDepth: number,
  readView: ExternalReadView,
): Promise<ParsedPackObject[]> {
  const byIdx = new Map<number, { oid: Uint8Array; oidHex: string; objType: number; depth: number; body?: Uint8Array }>();
  const byOid = new Map<string, { oid: Uint8Array; oidHex: string; objType: number; depth: number; body?: Uint8Array }>();

  for (const r of alreadyResolved) {
    const rec = {
      oid: r.oid,
      oidHex: r.oidHex,
      objType: r.objType,
      depth: r.internalDepth,
    };
    byOid.set(r.oidHex, rec);
  }

  const pending = new Map<number, UnresolvedDeltaEntry>();
  for (const u of unresolved) {
    pending.set(u.idx, u);
  }

  const out: ParsedPackObject[] = [];
  const bodyCache = new Map<string, { objType: number; body: Uint8Array; depth: number }>();

  const ensureBody = async (oidHex: string): Promise<{ oid: Uint8Array; oidHex: string; objType: number; body: Uint8Array; depth: number }> => {
    const cached = bodyCache.get(oidHex);
    if (cached) {
      const rec = byOid.get(oidHex)!;
      return { oid: rec.oid, oidHex, ...cached };
    }
    const ext = await readView.resolveBaseObject(oidHex);
    if (!ext) {
      throw new Error(`Missing thin-pack delta base object ${oidHex}`);
    }
    bodyCache.set(oidHex, { objType: ext.objType, body: ext.body, depth: ext.deltaDepth });
    byOid.set(oidHex, {
      oid: ext.oid,
      oidHex,
      objType: ext.objType,
      depth: ext.deltaDepth,
      body: ext.body,
    });
    return { oid: ext.oid, oidHex, objType: ext.objType, body: ext.body, depth: ext.deltaDepth };
  };

  // Preload external bases referenced directly by unresolved REF_DELTA entries
  for (const u of unresolved) {
    if (u.rawType === OBJ_REF_DELTA && u.baseOidHex && !byOid.has(u.baseOidHex)) {
      await ensureBody(u.baseOidHex);
    }
  }

  while (pending.size > 0) {
    let progressed = false;
    for (const [idx, u] of pending.entries()) {
      let baseRec: { oid: Uint8Array; oidHex: string; objType: number; depth: number; body?: Uint8Array } | undefined;
      if (u.rawType === OBJ_OFS_DELTA && u.baseIdx !== null) {
        baseRec = byIdx.get(u.baseIdx);
      } else if (u.rawType === OBJ_REF_DELTA && u.baseOidHex) {
        baseRec = byOid.get(u.baseOidHex);
      }
      if (!baseRec) continue;

      const baseFull = baseRec.body
        ? { oid: baseRec.oid, oidHex: baseRec.oidHex, objType: baseRec.objType, body: baseRec.body, depth: baseRec.depth }
        : await ensureBody(baseRec.oidHex);

      const newDepth = baseFull.depth + 1;
      if (newDepth > maxDeltaDepth) {
        throw new Error(`Thin-pack delta depth ${newDepth} exceeds maxDeltaDepth=${maxDeltaDepth}`);
      }

      const fullBody = applyDelta(baseFull.body, u.deltaBytes);
      const oid = hashGitObject(baseFull.objType, fullBody);
      const oidHex = bytesToHex(oid);
      const { commitMeta, referencedHexes } = extractObjectReferences(baseFull.objType, fullBody);

      const resolvedObj: ParsedPackObject = {
        oid,
        oidHex,
        objType: baseFull.objType,
        rawLen: fullBody.byteLength,
        entrySize: u.entrySize,
        zlibOffset: u.zlibOffset,
        zlibLen: u.zlibLen,
        isDelta: true,
        deltaBaseOid: baseFull.oid,
        deltaBaseHex: baseFull.oidHex,
        internalDepth: newDepth,
        commitMeta,
        referencedHexes,
      };
      out.push(resolvedObj);

      const cacheEntry = {
        oid,
        oidHex,
        objType: baseFull.objType,
        depth: newDepth,
        body: fullBody,
      };
      byIdx.set(idx, cacheEntry);
      byOid.set(oidHex, cacheEntry);
      bodyCache.set(oidHex, { objType: baseFull.objType, body: fullBody, depth: newDepth });

      pending.delete(idx);
      progressed = true;
    }
    if (!progressed) {
      const first = pending.values().next().value!;
      throw new Error(
        `Unresolvable thin-pack delta chain or cycle at entry ${first.idx} (base=${first.baseOidHex ?? first.baseIdx})`,
      );
    }
  }

  return out;
}
