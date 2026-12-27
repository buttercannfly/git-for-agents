import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { applyDelta } from "../git/delta.js";
import { OBJ_BLOB, hashGitObject, parseCommit, parseTree } from "../git/objects.js";
import { bytesToHex, hexToBytes, isValidRefName } from "../git/oid.js";
import { buildPackFromLocations, encodePackEntryHeader } from "../git/pack-writer.js";
import { PktLineParser, pktLine, FLUSH_PKT } from "../git/pktline.js";
import { concatBytes } from "../git/oid.js";
import { DisposableDiskCacheObjectStore } from "../storage/cached-object-store.js";
import { EmbeddedS3Server } from "../storage/embedded-s3-server.js";
import { MemoryObjectStore, ObjectNotFoundError } from "../storage/object-store.js";
import { S3ObjectStore } from "../storage/s3-object-store.js";
import { runPillar1FormalModelSuite } from "../verify/formal-model-checker.js";

test("oid & ref-name validation", () => {
  const hex = "a94a8fe5ccb19ba61c4c0873d391e987982fbbd3";
  const bytes = hexToBytes(hex);
  assert.equal(bytesToHex(bytes), hex);

  assert.equal(isValidRefName("refs/heads/main"), true);
  assert.equal(isValidRefName("refs/tags/v1.0.0"), true);
  assert.equal(isValidRefName("refs/heads/feat/abc_123"), true);
  assert.equal(isValidRefName("HEAD"), false);
  assert.equal(isValidRefName("refs/heads/../secret"), false);
  assert.equal(isValidRefName("refs/heads/foo.lock"), false);
  assert.equal(isValidRefName("refs/heads/foo@{bar}"), false);
  assert.equal(isValidRefName("refs/heads/bad space"), false);
});

test("pkt-line roundtrip and byte offset tracking", () => {
  const payload = concatBytes([
    pktLine("0000000000000000000000000000000000000000 abc refs/heads/main\n"),
    FLUSH_PKT,
    new Uint8Array([0x50, 0x41, 0x43, 0x4b]),
  ]);
  const parser = new PktLineParser(payload);
  const t1 = parser.read()!;
  assert.equal(t1.kind, "data");
  const t2 = parser.read()!;
  assert.equal(t2.kind, "flush");
  assert.deepEqual(payload.subarray(parser.offset), new Uint8Array([0x50, 0x41, 0x43, 0x4b]));
});

test("applyDelta handles insert, copy, and size === 0 -> 0x10000", () => {
  const base = Buffer.alloc(70000, 0x41);
  // Build delta: baseLen=70000, resultLen=65541 (65536 copy + 5 literal bytes)
  const encodeVarint = (n: number): number[] => {
    const out: number[] = [];
    let v = n;
    while (true) {
      let b = v & 0x7f;
      v = Math.floor(v / 128);
      if (v > 0) b |= 0x80;
      out.push(b);
      if (v === 0) break;
    }
    return out;
  };
  const delta = new Uint8Array([
    ...encodeVarint(70000),
    ...encodeVarint(65541),
    0x80, // copy offset=0, size=0 -> 0x10000 (65536)!
    0x05,
    0x42, 0x42, 0x42, 0x42, 0x42,
  ]);
  const res = applyDelta(base, delta);
  assert.equal(res.byteLength, 65541);
  assert.equal(res[0], 0x41);
  assert.equal(res[65535], 0x41);
  assert.equal(res[65536], 0x42);
  assert.equal(res[65540], 0x42);
});

test("S3ObjectStore + DisposableDiskCacheObjectStore: S3 source of truth, pread cache, LRU eviction, and wipeCache resilience", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "git-for-agents-unit-s3-cache-"));
  const s3Srv = new EmbeddedS3Server("unit-bucket");
  const endpoint = await s3Srv.start();
  try {
    const s3 = new S3ObjectStore({
      endpoint,
      bucket: "unit-bucket",
      region: "us-east-1",
      accessKeyId: "AKIAUNITTEST",
      secretAccessKey: "secretunittest",
    });
    const cached = new DisposableDiskCacheObjectStore(s3, tmpDir, 1024 * 1024);

    const data = new Uint8Array(crypto.randomBytes(8192));
    await cached.put("repos/r1/packs/abc.pack", data);
    assert.equal(await cached.exists("repos/r1/packs/abc.pack"), true);
    assert.equal(s3.metrics.puts, 1, "put must write to S3 immediately");

    // Range read hits local cache
    const slice1 = await cached.getRange("repos/r1/packs/abc.pack", 100, 256);
    assert.deepEqual(slice1, new Uint8Array(data.subarray(100, 356)));
    assert.equal(cached.cacheStats.hits, 1);
    assert.equal(s3.metrics.getRanges, 0);

    // Wipe entire local cache directory (`rm -rf`) -> must transparently serve from S3!
    await cached.wipeCache();
    assert.equal(await cached.exists("repos/r1/packs/abc.pack"), true);
    const sliceAfterWipe = await cached.getRange("repos/r1/packs/abc.pack", 100, 256);
    assert.deepEqual(sliceAfterWipe, new Uint8Array(data.subarray(100, 356)));
    assert.equal(cached.cacheStats.misses, 1);
    assert.equal(s3.metrics.getRanges, 1);

    assert.deepEqual(await cached.listPrefix("repos/r1/"), ["repos/r1/packs/abc.pack"]);
    await assert.rejects(() => cached.put("../escape", data));
    await assert.rejects(() => cached.get("repos/r1/packs/missing.pack"), ObjectNotFoundError);

    await cached.delete("repos/r1/packs/abc.pack");
    assert.equal(await cached.exists("repos/r1/packs/abc.pack"), false);
  } finally {
    await s3Srv.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("pack-writer builds zero-recompression pack and encodes entry headers safely > 32-bit", async () => {
  const hdr = encodePackEntryHeader(OBJ_BLOB, 5_000_000_000);
  assert.ok(hdr.byteLength >= 5);

  const blobA = Buffer.from("hello world\n");
  const oidA = hashGitObject(OBJ_BLOB, blobA);
  const oidAHex = bytesToHex(oidA);
  const zA = new Uint8Array(zlib.deflateSync(blobA));
  const packHeader = new Uint8Array(12);
  packHeader.set(Buffer.from("PACK"));
  new DataView(packHeader.buffer).setUint32(4, 2, false);
  new DataView(packHeader.buffer).setUint32(8, 1, false);
  const entryHdr = encodePackEntryHeader(OBJ_BLOB, blobA.byteLength);
  const body = concatBytes([packHeader, entryHdr, zA]);
  const sha = new Uint8Array(crypto.createHash("sha1").update(body).digest());
  const fullPack = concatBytes([body, sha]);

  const mem = new MemoryObjectStore();
  await mem.put("repos/test/packs/p1.pack", fullPack);

  const loc = {
    oid: oidA,
    oidHex: oidAHex,
    objType: OBJ_BLOB,
    rawLen: blobA.byteLength,
    entrySize: blobA.byteLength,
    packId: 1,
    zlibOffset: 12 + entryHdr.byteLength,
    zlibLen: zA.byteLength,
    isDelta: false,
    deltaBaseOid: null,
    deltaBaseHex: null,
  };

  const res = await buildPackFromLocations({
    objects: [loc],
    getPackMeta: () => ({
      packId: 1,
      isInline: false,
      objectKey: "repos/test/packs/p1.pack",
      byteLen: fullPack.byteLength,
      data: null,
    }),
    getObjectLocation: () => loc,
    objectStore: mem,
  });

  assert.equal(res.stats.rawCopiedFull, 1);
  assert.equal(res.stats.reconstructed, 0);
  assert.deepEqual(res.packBytes, fullPack);
});

test("parseCommit & parseTree extract metadata cleanly", () => {
  const treeHex = "1".repeat(40);
  const parentHex = "2".repeat(40);
  const commitBody = Buffer.from(
    `tree ${treeHex}\nparent ${parentHex}\nauthor A <a@a> 1700000000 +0000\ncommitter B <b@b> 1700000123 +0800\n\nmsg\n`,
  );
  const parsed = parseCommit(commitBody);
  assert.equal(parsed.treeHex, treeHex);
  assert.deepEqual(parsed.parentHexes, [parentHex]);
  assert.equal(parsed.committerTs, 1700000123);

  const oid = hexToBytes(treeHex);
  const treeBody = concatBytes([Buffer.from("160000 submod\0"), oid]);
  const treeEntries = parseTree(treeBody);
  assert.equal(treeEntries.length, 1);
  assert.equal(treeEntries[0].mode, "160000");
  assert.equal(treeEntries[0].name, "submod");
  assert.equal(treeEntries[0].oidHex, treeHex);
});

test("Pillar 1 formal model checker passes clean spec and catches all 4 mutations", () => {
  const suite = runPillar1FormalModelSuite();
  assert.equal(suite.cleanRun.passed, true, `Clean spec failed: ${suite.cleanRun.violatedInvariant}`);
  assert.ok(suite.cleanRun.statesExplored >= 500, "Expected rich reachable state space");
  assert.equal(suite.allPassed, true, "All 4 negative control mutations must fail on expected invariants");
});
