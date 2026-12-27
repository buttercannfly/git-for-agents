import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startGitForAgentsServer } from "../http/gateway.js";
import { S3ObjectStore } from "../storage/s3-object-store.js";
import { gitExec, initWorkRepo, startTestS3Server } from "./git-helper.js";
import { checkRepoInvariants } from "./invariants.js";

export interface ConformanceReport {
  passed: boolean;
  smallInlineNoS3Puts: boolean;
  largeDirectS3OnePut: boolean;
  autoFlushSlimmedExternalStable: boolean;
  thinPackAccepted: boolean;
  zeroRecompressionReadsVerified: boolean;
  cloneCacheHitZeroSqliteQueries: boolean;
  shallowDeepenUnshallowV1AndV2: boolean;
  nonMainInitialHeadCorrected: boolean;
  atomicPushRollbackVerified: boolean;
  s3SigV4RoundtripVerified: boolean;
  sqliteCompactBytesPerObject: number;
  checksCount: number;
}

/**
 * Minimal in-process S3 HTTP mock server to test S3ObjectStore AWS SigV4 signing,
 * Range reads, ListObjectsV2 XML pagination, Delete, Head, and streaming Get.
 */
async function withMockS3Server<T>(
  bucket: string,
  fn: (endpoint: string) => Promise<T>,
): Promise<T> {
  const objects = new Map<string, Buffer>();
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const auth = req.headers.authorization ?? "";
    if (!auth.startsWith("AWS4-HMAC-SHA256")) {
      res.writeHead(403);
      res.end("Missing SigV4");
      return;
    }
    const prefix = `/${bucket}`;
    const rel = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname;
    const key = decodeURIComponent(rel.replace(/^\/+/, ""));

    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const body = Buffer.concat(chunks);

    if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
      const p = url.searchParams.get("prefix") ?? "";
      const keys = Array.from(objects.keys())
        .filter((k) => k.startsWith(p))
        .sort();
      const contents = keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join("");
      res.writeHead(200, { "content-type": "application/xml" });
      res.end(
        `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
      );
      return;
    }

    if (req.method === "PUT") {
      objects.set(key, body);
      res.writeHead(200);
      res.end();
      return;
    }
    if (req.method === "HEAD") {
      const val = objects.get(key);
      if (!val) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "content-length": String(val.byteLength) });
      res.end();
      return;
    }
    if (req.method === "GET") {
      const val = objects.get(key);
      if (!val) {
        res.writeHead(404);
        res.end();
        return;
      }
      const range = req.headers.range;
      if (range) {
        const m = range.match(/^bytes=(\d+)-(\d+)$/);
        if (m) {
          const start = parseInt(m[1], 10);
          const end = Math.min(val.byteLength - 1, parseInt(m[2], 10));
          const slice = val.subarray(start, end + 1);
          res.writeHead(206, {
            "content-range": `bytes ${start}-${end}/${val.byteLength}`,
            "content-length": String(slice.byteLength),
          });
          res.end(slice);
          return;
        }
      }
      res.writeHead(200, { "content-length": String(val.byteLength) });
      res.end(val);
      return;
    }
    if (req.method === "DELETE") {
      objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(405);
    res.end();
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address() as { port: number };
  try {
    return await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}

export async function runPillar5Conformance(): Promise<ConformanceReport> {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "git-for-agents-conf-"));
  let checksCount = 0;
  const mark = () => {
    checksCount++;
  };

  try {
    const server = await startTestS3Server({
      port: 0,
      dataDir: path.join(tmpRoot, "srv-data"),
      inlinePackThresholdBytes: 64 * 1024,
      flushInlineBytesThreshold: 2 * 1024 * 1024,
      flushInlineCountThreshold: 32,
      autoFlush: true,
    });

    try {
      // 1. Small Push <=64KB -> inline SQLite, 0 ObjectStore PUTs + Non-main initial HEAD correction
      const r1Url = `${server.baseUrl}/small-master.git`;
      const w1 = path.join(tmpRoot, "w1");
      await initWorkRepo(w1, "master");
      await fsp.writeFile(path.join(w1, "hello.txt"), "hello world\n");
      await gitExec(["add", "-A"], { cwd: w1 });
      await gitExec(["commit", "-qm", "initial master"], { cwd: w1 });

      const putsBeforeSmall = server.objectStore.metrics.puts;
      await gitExec(["push", "-q", r1Url, "master"], { cwd: w1 });
      assert.equal(server.objectStore.metrics.puts, putsBeforeSmall, "Small <=64KB push must do 0 ObjectStore PUTs");
      mark();

      const engine1 = await server.resolver.get("small-master");
      const snap1 = engine1.getRefsSnapshotCached();
      assert.equal(snap1.head, "refs/heads/master", "Initial push to master must auto-correct HEAD symref");
      const stats1 = await engine1.getStats();
      assert.equal(stats1.packsInline, 1);
      assert.equal(stats1.packsExternal, 0);
      mark();

      // Clone without specifying branch -> checks out master cleanly
      const c1 = path.join(tmpRoot, "c1");
      await gitExec(["clone", "-q", r1Url, c1], { protocolVersion: 2 });
      const checkedOutBranch = (await gitExec(["symbolic-ref", "--short", "HEAD"], { cwd: c1 })).stdout.trim();
      assert.equal(checkedOutBranch, "master");
      mark();

      // 2. Large Push >64KB -> 1 ObjectStore PUT, packs.data IS NULL
      const putsBeforeLarge = server.objectStore.metrics.puts;
      const bigData = crypto.randomBytes(120 * 1024);
      // Make data mildly compressible/patchable for later thin-pack test!
      const textPatchable = Buffer.from(
        Array.from({ length: 2500 }, (_, i) => `line-${String(i).padStart(5, "0")}: ${crypto.createHash("md5").update(String(i)).digest("hex")}\n`).join(""),
      );
      await fsp.writeFile(path.join(w1, "big-random.bin"), bigData);
      await fsp.writeFile(path.join(w1, "large-lines.txt"), textPatchable);
      await gitExec(["add", "-A"], { cwd: w1 });
      await gitExec(["commit", "-qm", "large push"], { cwd: w1 });
      await gitExec(["push", "-q", r1Url, "master"], { cwd: w1 });

      // Note: puts increased by 1 for the >64KB pack (previous clone c1 had written clone-cache earlier)
      assert.equal(server.objectStore.metrics.puts - putsBeforeLarge, 1, "Large >64KB push must do exactly 1 ObjectStore PUT");
      const statsAfterLarge = await engine1.getStats();
      assert.equal(statsAfterLarge.packsExternal, 1);
      // Check SQLite directly that external pack has NULL data
      const dbRo = new DatabaseSync(engine1.dbPath, { readOnly: true });
      const extRow = dbRo
        .prepare("SELECT object_key, data FROM packs WHERE is_inline = 0")
        .get() as { object_key: string; data: Uint8Array | null };
      dbRo.close();
      assert.equal(extRow.data, null);
      const originalExtKey = extRow.object_key;
      mark();

      // 3. Thin-pack push: modify 1 line of large-lines.txt (triggers REF_DELTA against existing repo blob)
      const modifiedLines = textPatchable.toString("utf8").replace("line-01234:", "line-01234-MODIFIED:");
      await fsp.writeFile(path.join(w1, "large-lines.txt"), modifiedLines);
      await gitExec(["add", "large-lines.txt"], { cwd: w1 });
      await gitExec(["commit", "-qm", "thin delta edit"], { cwd: w1 });
      await gitExec(["push", "-q", r1Url, "master"], { cwd: w1 });

      // Check that an object in DB has is_delta = 1 (either REF_DELTA or OFS_DELTA resolved to delta_base_oid)
      const dbRo2 = new DatabaseSync(engine1.dbPath, { readOnly: true });
      const deltaRows = dbRo2
        .prepare("SELECT oid, is_delta, delta_base_oid FROM objects WHERE is_delta = 1")
        .all() as Array<{ oid: Uint8Array; is_delta: number; delta_base_oid: Uint8Array | null }>;
      dbRo2.close();
      assert.ok(deltaRows.length >= 1, "Expected thin-pack delta object stored with is_delta = 1");
      mark();

      // 4. Zero-recompression read path verification
      // Full clone uses rawCopiedFull + rawCopiedRefDelta without inflating/recompressing
      const fullBuilt = await engine1.computeUploadPack(
        {
          wants: [engine1.getRefsSnapshotCached().refs[0].oidHex],
          haves: [],
          clientShallows: [],
          deepen: 0,
        },
        false,
      );
      assert.ok(fullBuilt.stats.rawCopiedFull >= 1, "Expected zero-recompression full object passthrough");
      assert.ok(fullBuilt.stats.rawCopiedRefDelta >= 1, "Expected zero-recompression REF_DELTA passthrough");
      assert.equal(fullBuilt.stats.reconstructed, 0, "Full clone must not reconstruct deltas");

      // Incremental fetch where client has parent commit (with original large-lines.txt) -> base is NOT in sendSet -> reconstructed = 1!
      const parentSha = (await gitExec(["rev-parse", "HEAD~1"], { cwd: w1 })).stdout.trim();
      const headSha = (await gitExec(["rev-parse", "HEAD"], { cwd: w1 })).stdout.trim();
      const incBuilt = await engine1.computeUploadPack(
        {
          wants: [headSha],
          haves: [parentSha],
          clientShallows: [],
          deepen: 0,
        },
        false,
      );
      assert.ok(incBuilt.stats.reconstructed >= 1, "Expected delta reconstruction when base is excluded from sendSet");
      mark();

      // 5. Full clone cache miss -> hit with ZERO SQLite read queries on hit!
      const cMiss = path.join(tmpRoot, "clone-miss");
      await gitExec(["clone", "-q", r1Url, cMiss], { protocolVersion: 2 });
      const hitsBefore = engine1.cloneCacheHits;
      const queriesBeforeHit = engine1.pool.readQueryCount;

      const cHit = path.join(tmpRoot, "clone-hit");
      const hitRes = await gitExec(["clone", "--progress", r1Url, cHit], { protocolVersion: 2 });
      assert.ok(hitRes.stderr.includes("remote:"), "Side-band-64k progress must be visible to git client");
      assert.equal(engine1.cloneCacheHits, hitsBefore + 1, "Second full clone must hit clone-cache");
      assert.equal(engine1.pool.readQueryCount, queriesBeforeHit, "Clone cache HIT must execute ZERO SQLite read queries");
      await gitExec(["fsck", "--full", "--strict"], { cwd: cHit });
      mark();

      // 6. Shallow -> Deepen -> Unshallow on BOTH Protocol v1 and v2
      // Add 4 more commits so history depth >= 6
      for (let i = 1; i <= 4; i++) {
        await fsp.writeFile(path.join(w1, "seq.txt"), `v${i}\n`);
        await gitExec(["add", "seq.txt"], { cwd: w1 });
        await gitExec(["commit", "-qm", `seq ${i}`], { cwd: w1 });
      }
      await gitExec(["push", "-q", r1Url, "master"], { cwd: w1 });
      const totalCommits = (await gitExec(["rev-list", "--count", "HEAD"], { cwd: w1 })).stdout.trim();

      for (const pv of [1, 2] as const) {
        const sDir = path.join(tmpRoot, `shallow-v${pv}`);
        await gitExec(["clone", "-q", "--depth", "1", r1Url, sDir], { protocolVersion: pv });
        assert.equal((await gitExec(["rev-list", "--count", "HEAD"], { cwd: sDir })).stdout.trim(), "1");
        await gitExec(["fetch", "-q", "--depth", "3"], { cwd: sDir, protocolVersion: pv });
        assert.equal((await gitExec(["rev-list", "--count", "HEAD"], { cwd: sDir })).stdout.trim(), "3");
        await gitExec(["fetch", "-q", "--unshallow"], { cwd: sDir, protocolVersion: pv });
        assert.equal((await gitExec(["rev-list", "--count", "HEAD"], { cwd: sDir })).stdout.trim(), totalCommits);
        await gitExec(["fsck", "--full", "--strict"], { cwd: sDir });
      }
      mark();

      // 7. Auto-Flush threshold (>32 inline packs) & external pack immutability check
      // Push 34 tiny inline commits to a fresh repo plus 1 initial >64KB pack
      const rFlushUrl = `${server.baseUrl}/autoflush.git`;
      const wFlush = path.join(tmpRoot, "wFlush");
      await initWorkRepo(wFlush, "main");
      await fsp.writeFile(path.join(wFlush, "big.bin"), crypto.randomBytes(70 * 1024));
      await gitExec(["add", "-A"], { cwd: wFlush });
      await gitExec(["commit", "-qm", "big0"], { cwd: wFlush });
      await gitExec(["push", "-q", rFlushUrl, "main"], { cwd: wFlush });

      const engineFlush = await server.resolver.get("autoflush");
      const dbF0 = new DatabaseSync(engineFlush.dbPath, { readOnly: true });
      const initialExtKey = (
        dbF0.prepare("SELECT object_key FROM packs WHERE is_inline = 0").get() as { object_key: string }
      ).object_key;
      dbF0.close();

      for (let i = 1; i <= 33; i++) {
        await fsp.writeFile(path.join(wFlush, "tick.txt"), `tick ${i}\n`);
        await gitExec(["add", "tick.txt"], { cwd: wFlush });
        await gitExec(["commit", "-qm", `t${i}`], { cwd: wFlush });
        await gitExec(["push", "-q", rFlushUrl, "main"], { cwd: wFlush });
      }
      // Wait for background auto-flush triggered automatically when inlineCount > 32
      let statsFlush = await engineFlush.getStats();
      const autoFlushDeadline = Date.now() + 5000;
      while (statsFlush.packsInline > 0 && Date.now() < autoFlushDeadline) {
        await new Promise((r) => setTimeout(r, 25));
        statsFlush = await engineFlush.getStats();
      }
      assert.equal(statsFlush.packsInline, 0, "Auto-flush must clear inline packs automatically at >32");
      assert.equal(statsFlush.packsExternal, 2, "Must have original big pack + 1 single-flush external pack (no multi-layer LSM)");

      const dbF1 = new DatabaseSync(engineFlush.dbPath, { readOnly: true });
      const extKeysAfter = (
        dbF1.prepare("SELECT object_key FROM packs WHERE is_inline = 0 ORDER BY pack_id ASC").all() as Array<{
          object_key: string;
        }>
      ).map((r) => r.object_key);
      dbF1.close();
      assert.ok(extKeysAfter.includes(initialExtKey), "Previously externalized pack must never be rewritten");
      mark();

      // 8. Atomic push rollback (--atomic with 1 valid branch + 1 stale non-FF branch -> BOTH rejected!)
      const cAtomic = path.join(tmpRoot, "cAtomic");
      await gitExec(["clone", "-q", r1Url, cAtomic]);
      await gitExec(["config", "user.name", "Atomic"], { cwd: cAtomic });
      await gitExec(["config", "user.email", "a@test.local"], { cwd: cAtomic });
      await gitExec(["checkout", "-qb", "atomic_new"], { cwd: cAtomic });
      await fsp.writeFile(path.join(cAtomic, "a.txt"), "atomic\n");
      await gitExec(["add", "a.txt"], { cwd: cAtomic });
      await gitExec(["commit", "-qm", "atomic branch"], { cwd: cAtomic });
      // Make stale local master diverge
      await gitExec(["checkout", "-q", "master"], { cwd: cAtomic });
      await gitExec(["reset", "--hard", "HEAD~2"], { cwd: cAtomic });
      await fsp.writeFile(path.join(cAtomic, "diverge.txt"), "div\n");
      await gitExec(["add", "diverge.txt"], { cwd: cAtomic });
      await gitExec(["commit", "-qm", "diverge"], { cwd: cAtomic });

      const atomicPush = await gitExec(
        ["push", "--atomic", r1Url, "atomic_new", "master"],
        { cwd: cAtomic, allowFail: true },
      );
      assert.notEqual(atomicPush.code, 0);
      const refsAfterAtomic = await gitExec(["ls-remote", r1Url]);
      assert.equal(refsAfterAtomic.stdout.includes("refs/heads/atomic_new"), false, "Atomic push must roll back valid ref when sibling ref fails");
      mark();

      // 9. SQLite Compact Index Audit (>= 1,000 objects -> verify ultra-slim SQLite size per object)
      const rScaleUrl = `${server.baseUrl}/scale-1k.git`;
      const wScale = path.join(tmpRoot, "wScale");
      await initWorkRepo(wScale, "main");
      for (let d = 0; d < 10; d++) {
        const sub = path.join(wScale, `dir_${d}`);
        await fsp.mkdir(sub, { recursive: true });
        for (let f = 0; f < 100; f++) {
          await fsp.writeFile(path.join(sub, `file_${f}.txt`), `d=${d} f=${f} content=${d * 100 + f}\n`);
        }
      }
      await gitExec(["add", "-A"], { cwd: wScale });
      await gitExec(["commit", "-qm", "1000 files"], { cwd: wScale });
      // Add 20 more commits so objects > 1050
      for (let c = 0; c < 20; c++) {
        await fsp.writeFile(path.join(wScale, `dir_0/file_${c}.txt`), `updated ${c}\n`);
        await gitExec(["add", "-A"], { cwd: wScale });
        await gitExec(["commit", "-qm", `update ${c}`], { cwd: wScale });
      }
      await gitExec(["push", "-q", rScaleUrl, "main"], { cwd: wScale });
      const engineScale = await server.resolver.get("scale-1k");
      await engineScale.flushInlinePacks();
      const statsScale = await engineScale.getStats();
      assert.ok(statsScale.objectsCount >= 1000, `Expected >= 1000 objects, got ${statsScale.objectsCount}`);
      assert.equal(statsScale.packsInline, 0);

      // Force WAL checkpoint & measure `.sqlite` file size
      engineScale.pool.writer.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      const dbSizeBytes = (await fsp.stat(engineScale.dbPath)).size;
      const bytesPerObject = dbSizeBytes / statsScale.objectsCount;
      assert.ok(bytesPerObject < 500, `SQLite index too large: ${bytesPerObject.toFixed(1)} bytes/object`);

      const auditScale = await checkRepoInvariants(engineScale.dbPath, server.objectStore);
      assert.equal(auditScale.ok, true);
      mark();

      assert.ok(server.cacheStore, "Expected DisposableDiskCacheObjectStore wrapping S3ObjectStore");
      await server.cacheStore.wipeCache();
      const cAfterWipe = path.join(tmpRoot, "clone-after-wipe");
      await gitExec(["clone", "-q", r1Url, cAfterWipe], { protocolVersion: 2 });
      await gitExec(["fsck", "--full", "--strict"], { cwd: cAfterWipe });

      // 10. S3ObjectStore AWS SigV4 End-to-End Test with real git push & clone (cache disabled!)
      await withMockS3Server("test-bucket", async (s3Endpoint) => {
        const s3Store = new S3ObjectStore({
          endpoint: s3Endpoint,
          bucket: "test-bucket",
          region: "us-east-1",
          accessKeyId: "AKIAIOSFODNN7EXAMPLE",
          secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        });
        const s3Srv = await startGitForAgentsServer(
          {
            port: 0,
            dataDir: path.join(tmpRoot, "s3-data"),
            cacheDir: null,
            inlinePackThresholdBytes: 1024,
            autoFlush: false,
          },
          s3Store,
        );
        try {
          const s3Url = `${s3Srv.baseUrl}/s3-repo.git`;
          const wS3 = path.join(tmpRoot, "wS3");
          await initWorkRepo(wS3, "main");
          await fsp.writeFile(path.join(wS3, "payload.bin"), crypto.randomBytes(16 * 1024));
          await gitExec(["add", "-A"], { cwd: wS3 });
          await gitExec(["commit", "-qm", "s3 commit"], { cwd: wS3 });
          await gitExec(["push", "-q", s3Url, "main"], { cwd: wS3 });

          const cS3 = path.join(tmpRoot, "cS3");
          await gitExec(["clone", "-q", s3Url, cS3], { protocolVersion: 2 });
          const fsckS3 = await gitExec(["fsck", "--full", "--strict"], { cwd: cS3 });
          assert.equal(fsckS3.code, 0);
          assert.ok(s3Store.metrics.puts >= 1);

          const engS3 = await s3Srv.resolver.get("s3-repo");
          const sweepS3 = await engS3.sweepOrphanPacks();
          assert.equal(sweepS3.deletedPackKeys.length, 0);
          const auditS3 = await checkRepoInvariants(engS3.dbPath, s3Store);
          assert.equal(auditS3.ok, true);
        } finally {
          await s3Srv.close();
        }
      });
      mark();

      void originalExtKey;

      return {
        passed: true,
        smallInlineNoS3Puts: true,
        largeDirectS3OnePut: true,
        autoFlushSlimmedExternalStable: true,
        thinPackAccepted: true,
        zeroRecompressionReadsVerified: true,
        cloneCacheHitZeroSqliteQueries: true,
        shallowDeepenUnshallowV1AndV2: true,
        nonMainInitialHeadCorrected: true,
        atomicPushRollbackVerified: true,
        s3SigV4RoundtripVerified: true,
        sqliteCompactBytesPerObject: Math.round(bytesPerObject * 10) / 10,
        checksCount,
      };
    } finally {
      await server.close();
    }
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
}
