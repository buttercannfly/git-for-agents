import crypto from "node:crypto";
import zlib from "node:zlib";
import { applyDelta } from "./delta.js";
import {
  OBJ_BLOB,
  OBJ_COMMIT,
  OBJ_OFS_DELTA,
  OBJ_REF_DELTA,
  OBJ_TAG,
  OBJ_TREE,
  hashGitObject,
  isGitlinkMode,
  parseCommit,
  parseTag,
  parseTree,
} from "./objects.js";
import { bytesToHex, concatBytes } from "./oid.js";

export interface CommitMeta {
  treeOid: Uint8Array;
  treeHex: string;
  parentsBlob: Uint8Array;
  parentHexes: string[];
  committerTs: number;
}

export interface ParsedPackObject {
  oid: Uint8Array;
  oidHex: string;
  objType: number;
  rawLen: number;
  entrySize: number;
  zlibOffset: number;
  zlibLen: number;
  isDelta: boolean;
  deltaBaseOid: Uint8Array | null;
  deltaBaseHex: string | null;
  internalDepth: number;
  commitMeta: CommitMeta | null;
  referencedHexes: string[];
}

export interface UnresolvedDeltaEntry {
  idx: number;
  rawType: number;
  entrySize: number;
  zlibOffset: number;
  zlibLen: number;
  baseIdx: number | null;
  baseOid: Uint8Array | null;
  baseOidHex: string | null;
  deltaBytes: Uint8Array;
}

export interface PackWorkerRequest {
  id: number;
  packBytes: Uint8Array;
  maxDeltaDepth: number;
}

export interface PackWorkerResult {
  id: number;
  ok: true;
  packSha1: Uint8Array;
  objectCount: number;
  resolved: ParsedPackObject[];
  unresolved: UnresolvedDeltaEntry[];
}

export interface PackWorkerError {
  id: number;
  ok: false;
  error: string;
}

export type PackWorkerResponse = PackWorkerResult | PackWorkerError;

interface CompactRawEntry {
  idx: number;
  entryStart: number;
  rawType: number;
  entrySize: number;
  zlibOffset: number;
  zlibLen: number;
  baseIdx: number | null;
  baseOid: Uint8Array | null;
  baseOidHex: string | null;
}

interface ActiveDeltaParent {
  idx: number;
  oid: Uint8Array;
  oidHex: string;
  objType: number;
  depth: number;
  body: Uint8Array;
}

export function extractObjectReferences(
  objType: number,
  body: Uint8Array,
): { commitMeta: CommitMeta | null; referencedHexes: string[] } {
  if (objType === OBJ_COMMIT) {
    const parsed = parseCommit(body);
    const parentsBlob = concatBytes(parsed.parents);
    const referencedHexes = [parsed.treeHex, ...parsed.parentHexes];
    return {
      commitMeta: {
        treeOid: parsed.treeOid,
        treeHex: parsed.treeHex,
        parentsBlob,
        parentHexes: parsed.parentHexes,
        committerTs: parsed.committerTs,
      },
      referencedHexes,
    };
  }
  if (objType === OBJ_TREE) {
    const entries = parseTree(body);
    const referencedHexes: string[] = [];
    for (const e of entries) {
      if (!isGitlinkMode(e.mode)) {
        referencedHexes.push(e.oidHex);
      }
    }
    return { commitMeta: null, referencedHexes };
  }
  if (objType === OBJ_TAG) {
    const parsed = parseTag(body);
    return { commitMeta: null, referencedHexes: [parsed.objectHex] };
  }
  if (objType === OBJ_BLOB) {
    return { commitMeta: null, referencedHexes: [] };
  }
  throw new Error(`Unsupported base object type ${objType}`);
}

export function parseAndVerifyPackSync(
  packBytes: Uint8Array,
  maxDeltaDepth: number,
): Omit<PackWorkerResult, "id" | "ok"> {
  if (packBytes.byteLength < 32) {
    throw new Error(`Pack too short: ${packBytes.byteLength} bytes`);
  }
  if (
    packBytes[0] !== 0x50 || // P
    packBytes[1] !== 0x41 || // A
    packBytes[2] !== 0x43 || // C
    packBytes[3] !== 0x4b    // K
  ) {
    throw new Error("Invalid pack signature (expected PACK)");
  }
  const view = new DataView(packBytes.buffer, packBytes.byteOffset, packBytes.byteLength);
  const version = view.getUint32(4, false);
  if (version !== 2 && version !== 3) {
    throw new Error(`Unsupported pack version: ${version}`);
  }
  const objectCount = view.getUint32(8, false);

  const payloadLen = packBytes.byteLength - 20;
  const computedSha1 = crypto.createHash("sha1").update(packBytes.subarray(0, payloadLen)).digest();
  const trailingSha1 = packBytes.subarray(payloadLen);
  for (let i = 0; i < 20; i++) {
    if (computedSha1[i] !== trailingSha1[i]) {
      throw new Error("Packfile SHA-1 checksum mismatch");
    }
  }

  let pos = 12;
  const entries: CompactRawEntry[] = [];
  const offsetToIdx = new Map<number, number>();
  const resolvedByIdx = new Array<ParsedPackObject | null>(objectCount).fill(null);
  const oidToIdx = new Map<string, number>();
  const deltaIndices: number[] = [];

  // Pass 1: Scan all pack entries, verify inflated lengths, hash non-delta bases immediately,
  // and drop non-delta buffers from memory without holding the whole pack inflated at once.
  for (let idx = 0; idx < objectCount; idx++) {
    if (pos >= payloadLen) {
      throw new Error(`Unexpected end of pack before entry ${idx}/${objectCount}`);
    }
    const entryStart = pos;
    offsetToIdx.set(entryStart, idx);

    let c = packBytes[pos++];
    const rawType = (c >> 4) & 0x07;
    let entrySize = c & 0x0f;
    let mult = 16;
    while ((c & 0x80) !== 0) {
      if (pos >= payloadLen) throw new Error("Truncated pack entry size varint");
      c = packBytes[pos++];
      entrySize += (c & 0x7f) * mult;
      mult *= 128;
    }

    let baseIdx: number | null = null;
    let baseOid: Uint8Array | null = null;
    let baseOidHex: string | null = null;

    if (rawType === OBJ_OFS_DELTA) {
      if (pos >= payloadLen) throw new Error("Truncated OFS_DELTA offset");
      let b = packBytes[pos++];
      let negOffset = b & 0x7f;
      while ((b & 0x80) !== 0) {
        if (pos >= payloadLen) throw new Error("Truncated OFS_DELTA offset varint");
        b = packBytes[pos++];
        negOffset = (negOffset + 1) * 128 + (b & 0x7f);
      }
      const baseEntryOffset = entryStart - negOffset;
      const foundBase = offsetToIdx.get(baseEntryOffset);
      if (foundBase === undefined) {
        throw new Error(
          `Invalid OFS_DELTA base offset ${baseEntryOffset} at entry ${idx} (entryStart=${entryStart}, negOffset=${negOffset})`,
        );
      }
      baseIdx = foundBase;
    } else if (rawType === OBJ_REF_DELTA) {
      if (pos + 20 > payloadLen) {
        throw new Error("Truncated REF_DELTA base OID");
      }
      baseOid = new Uint8Array(packBytes.subarray(pos, pos + 20));
      baseOidHex = bytesToHex(baseOid);
      pos += 20;
    } else if (
      rawType !== OBJ_COMMIT &&
      rawType !== OBJ_TREE &&
      rawType !== OBJ_BLOB &&
      rawType !== OBJ_TAG
    ) {
      throw new Error(`Invalid pack entry type ${rawType} at entry ${idx}`);
    }

    const zlibOffset = pos;
    const inflatedInfo = zlib.inflateSync(packBytes.subarray(pos, payloadLen), {
      info: true,
      maxOutputLength: Math.max(1, entrySize),
    }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };

    if (inflatedInfo.buffer.byteLength !== entrySize) {
      throw new Error(
        `Pack entry ${idx} inflated size mismatch: expected ${entrySize}, got ${inflatedInfo.buffer.byteLength}`,
      );
    }
    const zlibLen = inflatedInfo.engine.bytesWritten;
    pos += zlibLen;

    entries.push({
      idx,
      entryStart,
      rawType,
      entrySize,
      zlibOffset,
      zlibLen,
      baseIdx,
      baseOid,
      baseOidHex,
    });

    if (rawType === OBJ_OFS_DELTA || rawType === OBJ_REF_DELTA) {
      deltaIndices.push(idx);
    } else {
      const inflated = new Uint8Array(
        inflatedInfo.buffer.buffer,
        inflatedInfo.buffer.byteOffset,
        inflatedInfo.buffer.byteLength,
      );
      const oid = hashGitObject(rawType, inflated);
      const oidHex = bytesToHex(oid);
      const { commitMeta, referencedHexes } = extractObjectReferences(rawType, inflated);
      resolvedByIdx[idx] = {
        oid,
        oidHex,
        objType: rawType,
        rawLen: inflated.byteLength,
        entrySize,
        zlibOffset,
        zlibLen,
        isDelta: false,
        deltaBaseOid: null,
        deltaBaseHex: null,
        internalDepth: 0,
        commitMeta,
        referencedHexes,
      };
      if (!oidToIdx.has(oidHex)) {
        oidToIdx.set(oidHex, idx);
      }
    }
  }

  if (pos !== payloadLen) {
    throw new Error(`Pack trailing bytes mismatch: parsed to ${pos}, expected ${payloadLen}`);
  }

  const inflateEntry = (idx: number): Uint8Array => {
    const e = entries[idx];
    const buf = zlib.inflateSync(packBytes.subarray(e.zlibOffset, e.zlibOffset + e.zlibLen), {
      maxOutputLength: Math.max(1, e.entrySize),
    });
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  };

  // Pass 2: Resolve internal delta trees with O(maxDeltaDepth) live buffer memory
  if (deltaIndices.length > 0) {
    const childrenByIdx = new Map<number, number[]>();
    const pendingRefByBaseOid = new Map<string, number[]>();

    for (const idx of deltaIndices) {
      const e = entries[idx];
      if (e.rawType === OBJ_OFS_DELTA && e.baseIdx !== null) {
        let arr = childrenByIdx.get(e.baseIdx);
        if (!arr) {
          arr = [];
          childrenByIdx.set(e.baseIdx, arr);
        }
        arr.push(idx);
      } else if (e.rawType === OBJ_REF_DELTA && e.baseOidHex !== null) {
        let arr = pendingRefByBaseOid.get(e.baseOidHex);
        if (!arr) {
          arr = [];
          pendingRefByBaseOid.set(e.baseOidHex, arr);
        }
        arr.push(idx);
      }
    }

    const takeChildren = (parentIdx: number, parentOidHex: string): number[] => {
      const ofsKids = childrenByIdx.get(parentIdx);
      if (ofsKids) childrenByIdx.delete(parentIdx);
      const refKids = pendingRefByBaseOid.get(parentOidHex);
      if (refKids) pendingRefByBaseOid.delete(parentOidHex);
      if (!ofsKids && !refKids) return [];
      if (ofsKids && !refKids) return ofsKids;
      if (!ofsKids && refKids) return refKids;
      return [...ofsKids!, ...refKids!];
    };

    for (let rIdx = 0; rIdx < objectCount; rIdx++) {
      const rootParsed = resolvedByIdx[rIdx];
      if (!rootParsed || rootParsed.isDelta) continue;
      if (!childrenByIdx.has(rIdx) && !pendingRefByBaseOid.has(rootParsed.oidHex)) continue;

      const rootBody = inflateEntry(rIdx);
      const stack: ActiveDeltaParent[] = [
        {
          idx: rIdx,
          oid: rootParsed.oid,
          oidHex: rootParsed.oidHex,
          objType: rootParsed.objType,
          depth: 0,
          body: rootBody,
        },
      ];

      while (stack.length > 0) {
        const node = stack.pop()!;
        const kids = takeChildren(node.idx, node.oidHex);
        for (const cIdx of kids) {
          if (resolvedByIdx[cIdx] !== null) continue;
          const ce = entries[cIdx];
          const depth = node.depth + 1;
          if (depth > maxDeltaDepth) {
            throw new Error(`Delta chain depth ${depth} exceeds maxDeltaDepth=${maxDeltaDepth}`);
          }
          const deltaBytes = inflateEntry(cIdx);
          const fullBody = applyDelta(node.body, deltaBytes);
          const oid = hashGitObject(node.objType, fullBody);
          const oidHex = bytesToHex(oid);
          const { commitMeta, referencedHexes } = extractObjectReferences(node.objType, fullBody);

          resolvedByIdx[cIdx] = {
            oid,
            oidHex,
            objType: node.objType,
            rawLen: fullBody.byteLength,
            entrySize: ce.entrySize,
            zlibOffset: ce.zlibOffset,
            zlibLen: ce.zlibLen,
            isDelta: true,
            deltaBaseOid: node.oid,
            deltaBaseHex: node.oidHex,
            internalDepth: depth,
            commitMeta,
            referencedHexes,
          };
          if (!oidToIdx.has(oidHex)) {
            oidToIdx.set(oidHex, cIdx);
          }

          if (childrenByIdx.has(cIdx) || pendingRefByBaseOid.has(oidHex)) {
            stack.push({
              idx: cIdx,
              oid,
              oidHex,
              objType: node.objType,
              depth,
              body: fullBody,
            });
          }
        }
      }
    }
  }

  const resolved: ParsedPackObject[] = [];
  const unresolved: UnresolvedDeltaEntry[] = [];

  for (let idx = 0; idx < objectCount; idx++) {
    const item = resolvedByIdx[idx];
    if (item) {
      resolved.push(item);
    } else {
      const e = entries[idx];
      unresolved.push({
        idx: e.idx,
        rawType: e.rawType,
        entrySize: e.entrySize,
        zlibOffset: e.zlibOffset,
        zlibLen: e.zlibLen,
        baseIdx: e.baseIdx,
        baseOid: e.baseOid,
        baseOidHex: e.baseOidHex,
        deltaBytes: inflateEntry(idx),
      });
    }
  }

  return {
    packSha1: new Uint8Array(trailingSha1),
    objectCount,
    resolved,
    unresolved,
  };
}
