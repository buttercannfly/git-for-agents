import crypto from "node:crypto";
import zlib from "node:zlib";
import { ObjectStore } from "../storage/object-store.js";
import { applyDelta } from "./delta.js";
import { OBJ_REF_DELTA } from "./objects.js";
import { bytesToHex, concatBytes } from "./oid.js";

export interface StoredObjectLocation {
  oid: Uint8Array;
  oidHex: string;
  objType: number;
  rawLen: number;
  entrySize: number;
  packId: number;
  zlibOffset: number;
  zlibLen: number;
  isDelta: boolean;
  deltaBaseOid: Uint8Array | null;
  deltaBaseHex: string | null;
}

export interface PackMetaRecord {
  packId: number;
  isInline: boolean;
  objectKey: string | null;
  byteLen: number;
  data: Uint8Array | null;
}

export interface PackWriteStats {
  totalObjects: number;
  rawCopiedFull: number;
  rawCopiedRefDelta: number;
  reconstructed: number;
  rangeRequests: number;
  rangeBytesRead: number;
}

export interface GeneratedPackEntryLayout {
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
}

export interface GeneratedPackResult {
  packBytes: Uint8Array;
  packSha1: Uint8Array;
  packSha1Hex: string;
  stats: PackWriteStats;
  layouts: GeneratedPackEntryLayout[];
}

export function encodePackEntryHeader(typeNum: number, size: number): Uint8Array {
  const bytes: number[] = [];
  let remaining = size;
  let first = ((typeNum & 0x07) << 4) | (remaining & 0x0f);
  remaining = Math.floor(remaining / 16);
  if (remaining > 0) first |= 0x80;
  bytes.push(first);
  while (remaining > 0) {
    let b = remaining & 0x7f;
    remaining = Math.floor(remaining / 128);
    if (remaining > 0) b |= 0x80;
    bytes.push(b);
  }
  return new Uint8Array(bytes);
}

export interface RangeGroup {
  start: number;
  end: number;
  items: Array<{ objIdx: number; zlibOffset: number; zlibLen: number }>;
}

const COALESCE_MAX_GAP = 64 * 1024;
const COALESCE_MAX_SPAN = 4 * 1024 * 1024;

export function coalesceRanges(items: Array<{ objIdx: number; zlibOffset: number; zlibLen: number }>): RangeGroup[] {
  const sorted = [...items].sort((a, b) => a.zlibOffset - b.zlibOffset);
  const groups: RangeGroup[] = [];
  for (const item of sorted) {
    const itemEnd = item.zlibOffset + item.zlibLen;
    const last = groups[groups.length - 1];
    if (
      last &&
      item.zlibOffset - last.end <= COALESCE_MAX_GAP &&
      itemEnd - last.start <= COALESCE_MAX_SPAN
    ) {
      last.end = Math.max(last.end, itemEnd);
      last.items.push(item);
    } else {
      groups.push({
        start: item.zlibOffset,
        end: itemEnd,
        items: [item],
      });
    }
  }
  return groups;
}

/**
 * Zero-recompression Packfile generator:
 * - Objects MUST be passed sorted by `(packId, zlibOffset)` for sequential range/page reads.
 * - Full objects (`isDelta === 0`) are copied verbatim from `(zlibOffset, zlibLen)` with zero inflation/deflation.
 * - Delta objects (`isDelta === 1`) whose `deltaBaseOid` is also in `objects` are emitted verbatim as `REF_DELTA`
 *   using `entrySize` + `deltaBaseOid` + compressed `(zlibOffset, zlibLen)` bytes — zero delta decompression!
 * - Only deltas whose base is NOT in `objects` are reconstructed iteratively and deflated once as standalone objects.
 */
export async function buildPackFromLocations(args: {
  objects: StoredObjectLocation[];
  getPackMeta: (packId: number) => PackMetaRecord;
  getObjectLocation: (oidHex: string) => StoredObjectLocation | null;
  objectStore: ObjectStore;
  forceSelfContained?: boolean;
}): Promise<GeneratedPackResult> {
  const { objects, getPackMeta, getObjectLocation, objectStore, forceSelfContained = false } = args;

  const sorted = [...objects].sort((a, b) =>
    a.packId !== b.packId ? a.packId - b.packId : a.zlibOffset - b.zlibOffset,
  );
  const sendSet = new Set<string>(sorted.map((o) => o.oidHex));

  // Prefetch raw zlib chunks grouped sequentially by packId & coalesced byte ranges
  const rawZlibByObjIdx = new Array<Uint8Array | null>(sorted.length).fill(null);
  const byPack = new Map<number, Array<{ objIdx: number; zlibOffset: number; zlibLen: number }>>();

  for (let i = 0; i < sorted.length; i++) {
    const obj = sorted[i];
    const canPassthroughDelta =
      obj.isDelta &&
      !forceSelfContained &&
      obj.deltaBaseHex !== null &&
      sendSet.has(obj.deltaBaseHex);

    if (!obj.isDelta || canPassthroughDelta) {
      let arr = byPack.get(obj.packId);
      if (!arr) {
        arr = [];
        byPack.set(obj.packId, arr);
      }
      arr.push({ objIdx: i, zlibOffset: obj.zlibOffset, zlibLen: obj.zlibLen });
    }
  }

  let rangeRequests = 0;
  let rangeBytesRead = 0;

  // Read all inline SQLite packs synchronously before awaiting any external ObjectStore I/O
  const externalPacks: Array<[number, Array<{ objIdx: number; zlibOffset: number; zlibLen: number }>]> = [];
  for (const [packId, items] of byPack.entries()) {
    const meta = getPackMeta(packId);
    if (meta.isInline) {
      if (!meta.data) {
        throw new Error(`Inline pack ${packId} has null data`);
      }
      for (const it of items) {
        rawZlibByObjIdx[it.objIdx] = meta.data.subarray(it.zlibOffset, it.zlibOffset + it.zlibLen);
      }
    } else {
      externalPacks.push([packId, items]);
    }
  }

  for (const [packId, items] of externalPacks) {
    const meta = getPackMeta(packId);
    if (!meta.objectKey) {
      throw new Error(`External pack ${packId} missing object_key`);
    }
    const groups = coalesceRanges(items);
    for (const g of groups) {
      const spanLen = g.end - g.start;
      const buf = await objectStore.getRange(meta.objectKey, g.start, spanLen);
      rangeRequests++;
      rangeBytesRead += spanLen;
      for (const it of g.items) {
        const relStart = it.zlibOffset - g.start;
        rawZlibByObjIdx[it.objIdx] = buf.subarray(relStart, relStart + it.zlibLen);
      }
    }
  }

  // Helper to reconstruct a full object iteratively when its delta base is outside `sendSet`
  const fullBodyCache = new Map<string, { objType: number; body: Uint8Array }>();
  const packDataCache = new Map<number, Uint8Array>();

  const readSingleZlib = async (loc: StoredObjectLocation): Promise<Uint8Array> => {
    const meta = getPackMeta(loc.packId);
    if (meta.isInline) {
      if (!meta.data) throw new Error(`Inline pack ${loc.packId} missing data`);
      return meta.data.subarray(loc.zlibOffset, loc.zlibOffset + loc.zlibLen);
    }
    if (!meta.objectKey) throw new Error(`External pack ${loc.packId} missing objectKey`);
    let cachedPack = packDataCache.get(loc.packId);
    if (!cachedPack && meta.byteLen <= 512 * 1024) {
      cachedPack = await objectStore.get(meta.objectKey);
      packDataCache.set(loc.packId, cachedPack);
    }
    if (cachedPack) {
      return cachedPack.subarray(loc.zlibOffset, loc.zlibOffset + loc.zlibLen);
    }
    rangeRequests++;
    rangeBytesRead += loc.zlibLen;
    return objectStore.getRange(meta.objectKey, loc.zlibOffset, loc.zlibLen);
  };

  const reconstructFullObject = async (startOidHex: string): Promise<{ objType: number; body: Uint8Array }> => {
    const cached = fullBodyCache.get(startOidHex);
    if (cached) return cached;

    const chain: StoredObjectLocation[] = [];
    const seen = new Set<string>();
    let cursorHex: string | null = startOidHex;
    let baseResolved: { objType: number; body: Uint8Array } | null = null;

    while (cursorHex !== null) {
      const hit = fullBodyCache.get(cursorHex);
      if (hit) {
        baseResolved = hit;
        break;
      }
      if (seen.has(cursorHex)) {
        throw new Error(`Delta cycle detected during reconstruction at ${cursorHex}`);
      }
      seen.add(cursorHex);
      const loc = getObjectLocation(cursorHex);
      if (!loc) {
        throw new Error(`Missing object ${cursorHex} during delta reconstruction`);
      }
      chain.push(loc);
      if (!loc.isDelta) {
        const z = await readSingleZlib(loc);
        const body = new Uint8Array(zlib.inflateSync(z));
        baseResolved = { objType: loc.objType, body };
        fullBodyCache.set(loc.oidHex, baseResolved);
        chain.pop();
        break;
      }
      cursorHex = loc.deltaBaseHex;
    }

    if (!baseResolved) {
      throw new Error(`Delta chain terminated without non-delta base for ${startOidHex}`);
    }

    let currentBody = baseResolved.body;
    const objType = baseResolved.objType;
    for (let i = chain.length - 1; i >= 0; i--) {
      const loc = chain[i];
      const z = await readSingleZlib(loc);
      const deltaBytes = new Uint8Array(zlib.inflateSync(z));
      currentBody = applyDelta(currentBody, deltaBytes);
      fullBodyCache.set(loc.oidHex, { objType, body: currentBody });
    }

    return { objType, body: currentBody };
  };

  // Assemble output packfile + track exact layouts
  const header = new Uint8Array(12);
  header[0] = 0x50; // P
  header[1] = 0x41; // A
  header[2] = 0x43; // C
  header[3] = 0x4b; // K
  const hdrView = new DataView(header.buffer);
  hdrView.setUint32(4, 2, false);
  hdrView.setUint32(8, sorted.length, false);

  const chunks: Uint8Array[] = [header];
  let offset = 12;
  const stats: PackWriteStats = {
    totalObjects: sorted.length,
    rawCopiedFull: 0,
    rawCopiedRefDelta: 0,
    reconstructed: 0,
    rangeRequests,
    rangeBytesRead,
  };
  const layouts: GeneratedPackEntryLayout[] = [];

  for (let i = 0; i < sorted.length; i++) {
    const obj = sorted[i];
    const preloadedZlib = rawZlibByObjIdx[i];
    if (!obj.isDelta && preloadedZlib) {
      // Case 1: Full object -> copy compressed stream verbatim
      const entryHdr = encodePackEntryHeader(obj.objType, obj.rawLen);
      chunks.push(entryHdr, preloadedZlib);
      const zlibOffset = offset + entryHdr.byteLength;
      offset = zlibOffset + preloadedZlib.byteLength;
      stats.rawCopiedFull++;
      layouts.push({
        oid: obj.oid,
        oidHex: obj.oidHex,
        objType: obj.objType,
        rawLen: obj.rawLen,
        entrySize: obj.entrySize,
        zlibOffset,
        zlibLen: preloadedZlib.byteLength,
        isDelta: false,
        deltaBaseOid: null,
        deltaBaseHex: null,
      });
    } else if (
      obj.isDelta &&
      !forceSelfContained &&
      obj.deltaBaseHex !== null &&
      obj.deltaBaseOid !== null &&
      sendSet.has(obj.deltaBaseHex) &&
      preloadedZlib
    ) {
      // Case 2: Delta whose base is in sendSet -> emit REF_DELTA + verbatim compressed delta stream
      const entryHdr = encodePackEntryHeader(OBJ_REF_DELTA, obj.entrySize);
      chunks.push(entryHdr, obj.deltaBaseOid, preloadedZlib);
      const zlibOffset = offset + entryHdr.byteLength + 20;
      offset = zlibOffset + preloadedZlib.byteLength;
      stats.rawCopiedRefDelta++;
      layouts.push({
        oid: obj.oid,
        oidHex: obj.oidHex,
        objType: obj.objType,
        rawLen: obj.rawLen,
        entrySize: obj.entrySize,
        zlibOffset,
        zlibLen: preloadedZlib.byteLength,
        isDelta: true,
        deltaBaseOid: obj.deltaBaseOid,
        deltaBaseHex: obj.deltaBaseHex,
      });
    } else {
      // Case 3: Delta whose base is outside sendSet (or forceSelfContained) -> reconstruct & compress once
      const full = await reconstructFullObject(obj.oidHex);
      const deflated = new Uint8Array(zlib.deflateSync(full.body));
      const entryHdr = encodePackEntryHeader(full.objType, full.body.byteLength);
      chunks.push(entryHdr, deflated);
      const zlibOffset = offset + entryHdr.byteLength;
      offset = zlibOffset + deflated.byteLength;
      stats.reconstructed++;
      layouts.push({
        oid: obj.oid,
        oidHex: obj.oidHex,
        objType: full.objType,
        rawLen: full.body.byteLength,
        entrySize: full.body.byteLength,
        zlibOffset,
        zlibLen: deflated.byteLength,
        isDelta: false,
        deltaBaseOid: null,
        deltaBaseHex: null,
      });
    }
  }

  const packBytes = new Uint8Array(offset + 20);
  let cursor = 0;
  for (const c of chunks) {
    packBytes.set(c, cursor);
    cursor += c.byteLength;
  }
  const sha1 = new Uint8Array(crypto.createHash("sha1").update(packBytes.subarray(0, offset)).digest());
  packBytes.set(sha1, offset);

  stats.rangeRequests = rangeRequests;
  stats.rangeBytesRead = rangeBytesRead;

  return {
    packBytes,
    packSha1: sha1,
    packSha1Hex: bytesToHex(sha1),
    stats,
    layouts,
  };
}
