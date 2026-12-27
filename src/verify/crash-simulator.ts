import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createConfig } from "../config.js";
import { OBJ_BLOB, OBJ_COMMIT, hashGitObject } from "../git/objects.js";
import { ZERO_OID_HEX, bytesToHex, concatBytes } from "../git/oid.js";
import { PackWorkerPool } from "../git/pack-parser.js";
import { encodePackEntryHeader } from "../git/pack-writer.js";
import { startGitForAgentsServer } from "../http/gateway.js";
import { RepoEngine } from "../repo/repo-engine.js";
import { DisposableDiskCacheObjectStore } from "../storage/cached-object-store.js";
import { EmbeddedS3Server } from "../storage/embedded-s3-server.js";
import { FaultyObjectStore } from "../storage/faulty-object-store.js";
import { S3ObjectStore } from "../storage/s3-object-store.js";
import { gitExec, initWorkRepo, listRefsFromRemote } from "./git-helper.js";
import { checkRepoInvariants } from "./invariants.js";

export interface CrashSimulatorReport {
  passed: boolean;
  scenarios: Array<{ name: string; passed: boolean; details: string }>;
  adversarialRejections: string[];
}

function buildRawPack(entries: Array<{ type: number; payload: Uint8Array; baseOid?: Uint8Array }>): Uint8Array {
  const hdr = new Uint8Array(12);
  hdr.set(Buffer.from("PACK"));
  const dv = new DataView(hdr.buffer);
  dv.setUint32(4, 2, false);
  dv.setUint32(8, entries.length, false);

  const chunks: Uint8Array[] = [hdr];
  for (const e of entries) {
    chunks.push(encodePackEntryHeader(e.type, e.payload.byteLength));
    if (e.baseOid) {
      chunks.push(e.baseOid);
    }
    chunks.push(new Uint8Array(zlib.deflateSync(e.payload)));
  }
  const body = concatBytes(chunks);
  const sha = new Uint8Array(crypto.createHash("sha1").update(body).digest());
  return concatBytes([body, sha]);
}

async function createLargePushPack(workDir: string, filename: string, byteSize: number): Promise<{
  sha: string;
  packBytes: Uint8Array;
}> {
  await fsp.writeFile(path.join(workDir, filename), crypto.randomBytes(byteSize));
  await gitExec(["add", "-A"], { cwd: workDir });
  await gitExec(["commit", "-qm", `commit ${filename}`], { cwd: workDir });
  const sha = (await gitExec(["rev-parse", "HEAD"], { cwd: workDir })).stdout.trim();
  const packOut = await gitExec(["pack-objects", "--stdout", "--revs"], { cwd: workDir });
  void packOut;
  // Use `git rev-list --objects HEAD | git pack-objects --stdout` via shell-free helper or `RepoEngine` over HTTP!
  return { sha, packBytes: new Uint8Array(0) };
}

export async function runPillar4CrashSimulator(): Promise<CrashSimulatorReport> {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "git-for-agents-crash-"));
  const scenarios: Array<{ name: string; passed: boolean; details: string }> = [];
  const adversarialRejections: string[] = [];
  const s3Server = new EmbeddedS3Server("crash-bucket");
  const s3Endpoint = await s3Server.start();

  try {
    // Part A: Crash & Fault-Injection Scenarios using S3ObjectStore + DisposableDiskCache + FaultyObjectStore + Restart
    const dataDir = path.join(tmpRoot, "crash-data");
    const cacheDir = path.join(dataDir, "cache");
    const s3Cfg = {
      endpoint: s3Endpoint,
      bucket: "crash-bucket",
      region: "us-east-1",
      accessKeyId: "AKIACRASH",
      secretAccessKey: "secretcrash",
    };
    const s3Store = new S3ObjectStore(s3Cfg);
    const cachedStore = new DisposableDiskCacheObjectStore(s3Store, cacheDir, 64 * 1024 * 1024);
    const faultyStore = new FaultyObjectStore(cachedStore);

    let srv = await startGitForAgentsServer(
      {
        port: 0,
        dataDir,
        s3: s3Cfg,
        inlinePackThresholdBytes: 4096,
        flushInlineBytesThreshold: 1024 * 1024,
        flushInlineCountThreshold: 100,
        autoFlush: false,
      },
      faultyStore,
    );

    const repoId = "crash-repo";
    const repoUrl = () => `${srv.baseUrl}/${repoId}.git`;
    const work = path.join(tmpRoot, "work");
    await initWorkRepo(work, "main");
    await fsp.writeFile(path.join(work, "base.txt"), "initial\n");
    await gitExec(["add", "-A"], { cwd: work });
    await gitExec(["commit", "-qm", "c0"], { cwd: work });
    const c0Sha = (await gitExec(["rev-parse", "HEAD"], { cwd: work })).stdout.trim();
    await gitExec(["push", "-q", repoUrl(), "main"], { cwd: work });

    // Scenario 1: Crash mid-ObjectStore.put (beforePut throws, simulated I/O interruption)
    {
      await fsp.writeFile(path.join(work, "big1.bin"), crypto.randomBytes(12 * 1024));
      await gitExec(["add", "-A"], { cwd: work });
      await gitExec(["commit", "-qm", "c1-mid-put"], { cwd: work });

      faultyStore.hooks.beforePut = async () => {
        throw new Error("SIMULATED_CRASH_BEFORE_RENAME");
      };
      const pushRes = await gitExec(["push", "-q", repoUrl(), "main"], { cwd: work, allowFail: true });
      assert.notEqual(pushRes.code, 0, "Push must fail on ObjectStore PUT failure");
      faultyStore.clearHooks();

      // Simulate hard restart by closing and reopening server on same dataDir
      await srv.close();
      srv = await startGitForAgentsServer(
        {
          port: 0,
          dataDir,
          inlinePackThresholdBytes: 4096,
          autoFlush: false,
        },
        faultyStore,
      );

      const refs = await listRefsFromRemote(repoUrl(), 2);
      assert.equal(refs.get("refs/heads/main"), c0Sha, "Ref must remain at c0 after failed ObjectStore put");
      const engine = await srv.resolver.get(repoId);
      const audit = await checkRepoInvariants(engine.dbPath, faultyStore);
      assert.equal(audit.ok, true);
      scenarios.push({ name: "crash_before_objectstore_rename", passed: true, details: "c0 intact after restart" });
    }

    // Scenario 2: Crash AFTER ObjectStore.put succeeds, BEFORE SQLite commit (orphan pack left behind)
    {
      faultyStore.hooks.afterPut = async () => {
        throw new Error("SIMULATED_CRASH_AFTER_PUT_BEFORE_SQLITE_COMMIT");
      };
      const pushRes = await gitExec(["push", "-q", repoUrl(), "main"], { cwd: work, allowFail: true });
      assert.notEqual(pushRes.code, 0);
      faultyStore.clearHooks();

      // Restart server cleanly
      await srv.close();
      srv = await startGitForAgentsServer(
        {
          port: 0,
          dataDir,
          inlinePackThresholdBytes: 4096,
          autoFlush: false,
        },
        faultyStore,
      );

      const refs = await listRefsFromRemote(repoUrl(), 2);
      assert.equal(refs.get("refs/heads/main"), c0Sha, "SQLite uncommitted push must not appear");

      const preSweepPacks = await faultyStore.listPrefix(`repos/${repoId}/packs/`);
      assert.ok(preSweepPacks.length >= 1, "Orphan pack must exist in ObjectStore before sweep");

      const engine = await srv.resolver.get(repoId);
      const sweep = await engine.sweepOrphanPacks();
      assert.ok(sweep.deletedPackKeys.length >= 1, "sweepOrphanPacks must reclaim uncommitted orphan pack");

      const postSweepPacks = await faultyStore.listPrefix(`repos/${repoId}/packs/`);
      assert.equal(postSweepPacks.length, 0, "Zero orphan packs should remain");

      const audit = await checkRepoInvariants(engine.dbPath, faultyStore);
      assert.equal(audit.ok, true);
      scenarios.push({
        name: "crash_after_put_before_sqlite_commit",
        passed: true,
        details: `swept ${sweep.deletedPackKeys.length} orphan pack(s)`,
      });
    }

    // Scenario 3: Crash AFTER SQLite commit (retry large push succeeds -> restart -> durable!)
    {
      const c1Sha = (await gitExec(["rev-parse", "HEAD"], { cwd: work })).stdout.trim();
      await gitExec(["push", "-q", repoUrl(), "main"], { cwd: work });

      // Also push 3 small inline commits so inline packs exist for Scenario 4
      for (let i = 1; i <= 3; i++) {
        await fsp.writeFile(path.join(work, `small_${i}.txt`), `inline ${i}\n`);
        await gitExec(["add", "-A"], { cwd: work });
        await gitExec(["commit", "-qm", `inline ${i}`], { cwd: work });
        await gitExec(["push", "-q", repoUrl(), "main"], { cwd: work });
      }
      const cLatestSha = (await gitExec(["rev-parse", "HEAD"], { cwd: work })).stdout.trim();

      // Restart cold
      await srv.close();
      srv = await startGitForAgentsServer(
        {
          port: 0,
          dataDir,
          inlinePackThresholdBytes: 4096,
          autoFlush: false,
        },
        faultyStore,
      );

      const refs = await listRefsFromRemote(repoUrl(), 2);
      assert.equal(refs.get("refs/heads/main"), cLatestSha);

      const cloneCheck = path.join(tmpRoot, "clone-s3");
      await gitExec(["clone", "-q", repoUrl(), cloneCheck]);
      const fsck = await gitExec(["fsck", "--full", "--strict"], { cwd: cloneCheck });
      assert.equal(fsck.code, 0);
      void c1Sha;
      scenarios.push({ name: "crash_after_sqlite_commit_restart_durable", passed: true, details: "large+inline durable" });
    }

    // Scenario 4: Crash MID-FLUSH (after flushed pack put, before FlushCommit in SQLite)
    {
      const engine = await srv.resolver.get(repoId);
      const statsBefore = await engine.getStats();
      assert.ok(statsBefore.packsInline >= 3);

      faultyStore.hooks.afterPut = async (key) => {
        if (key.includes("/packs/")) {
          throw new Error("SIMULATED_CRASH_MID_FLUSH");
        }
      };
      await assert.rejects(() => engine.flushInlinePacks(), /SIMULATED_CRASH_MID_FLUSH/);
      faultyStore.clearHooks();

      // Restart cold
      await srv.close();
      srv = await startGitForAgentsServer(
        {
          port: 0,
          dataDir,
          inlinePackThresholdBytes: 4096,
          autoFlush: false,
        },
        faultyStore,
      );

      const engine2 = await srv.resolver.get(repoId);
      const statsAfter = await engine2.getStats();
      assert.equal(statsAfter.packsInline, statsBefore.packsInline, "Old inline packs must remain untouched after aborted flush");

      const sweep = await engine2.sweepOrphanPacks();
      assert.ok(sweep.deletedPackKeys.length >= 1, "Orphan flushed pack must be cleaned by sweep");

      const audit = await checkRepoInvariants(engine2.dbPath, faultyStore);
      assert.equal(audit.ok, true);
      scenarios.push({ name: "crash_mid_flush_recovery", passed: true, details: "inline packs preserved & orphan swept" });
    }

    // Scenario 5: Crash AFTER Flush commit -> restart -> served from external flushed pack
    {
      const engine = await srv.resolver.get(repoId);
      const flushRes = await engine.flushInlinePacks();
      assert.equal(flushRes.flushed, true);

      await srv.close();
      srv = await startGitForAgentsServer(
        {
          port: 0,
          dataDir,
          inlinePackThresholdBytes: 4096,
          autoFlush: false,
        },
        faultyStore,
      );

      const engine2 = await srv.resolver.get(repoId);
      const stats = await engine2.getStats();
      assert.equal(stats.packsInline, 0, "Inline packs must be 0 after flush + restart");
      assert.ok(stats.packsExternal >= 2);

      const clonePostFlush = path.join(tmpRoot, "clone-post-flush");
      await gitExec(["clone", "-q", repoUrl(), clonePostFlush]);
      const fsck = await gitExec(["fsck", "--full", "--strict"], { cwd: clonePostFlush });
      assert.equal(fsck.code, 0);

      const audit = await checkRepoInvariants(engine2.dbPath, faultyStore);
      assert.equal(audit.ok, true);
      scenarios.push({ name: "crash_after_flush_commit", passed: true, details: "0 inline packs, external served cleanly" });
    }

    // Scenario 6: Disposable Cache Wipe Resilience (`rm -rf cacheDir` mid-live + cold restart -> 100% S3 recovery)
    {
      // Warm clone-cache and pack cache, then wipe cacheDir completely
      const preWipeClone = path.join(tmpRoot, "clone-pre-wipe");
      await gitExec(["clone", "-q", repoUrl(), preWipeClone]);
      await cachedStore.wipeCache();
      await fsp.rm(cacheDir, { recursive: true, force: true });

      const livePostWipeClone = path.join(tmpRoot, "clone-live-post-wipe");
      await gitExec(["clone", "-q", repoUrl(), livePostWipeClone]);
      const fsckLive = await gitExec(["fsck", "--full", "--strict"], { cwd: livePostWipeClone });
      assert.equal(fsckLive.code, 0);

      // Wipe cache AGAIN + cold restart server -> must still recover 100% purely from SQLite + S3
      await cachedStore.wipeCache();
      await srv.close();
      srv = await startGitForAgentsServer(
        {
          port: 0,
          dataDir,
          s3: s3Cfg,
          inlinePackThresholdBytes: 4096,
          autoFlush: false,
        },
        faultyStore,
      );

      const coldPostWipeClone = path.join(tmpRoot, "clone-cold-post-wipe");
      await gitExec(["clone", "-q", repoUrl(), coldPostWipeClone]);
      const fsckCold = await gitExec(["fsck", "--full", "--strict"], { cwd: coldPostWipeClone });
      assert.equal(fsckCold.code, 0);

      const engine3 = await srv.resolver.get(repoId);
      const audit = await checkRepoInvariants(engine3.dbPath, s3Store);
      assert.equal(audit.ok, true);
      scenarios.push({
        name: "disposable_cache_wipe_s3_recovery",
        passed: true,
        details: "live & cold rm -rf cacheDir recovered 100% from SQLite+S3",
      });
    }

    await srv.close();

    // Part B: Adversarial Malformed Pack & Protocol Rejection Suite
    const advDir = path.join(tmpRoot, "adv-data");
    const advCfg = createConfig({ dataDir: advDir, s3: s3Cfg, maxDeltaDepth: 4, autoFlush: false });
    const advStore = new S3ObjectStore({ ...s3Cfg, keyPrefix: "adv/" });
    const advWorkers = new PackWorkerPool(2);
    const advEngine = await RepoEngine.open("adv-repo", advCfg, advStore, advWorkers);

    try {
      const dummyBlob = Buffer.from("adv-blob");
      const dummyOid = bytesToHex(hashGitObject(OBJ_BLOB, dummyBlob));
      const validPack = buildRawPack([{ type: OBJ_BLOB, payload: dummyBlob }]);

      // 1. Corrupted pack SHA-1 trailer
      const badShaPack = new Uint8Array(validPack);
      badShaPack[badShaPack.byteLength - 1] ^= 0xff;
      await assert.rejects(
        () =>
          advEngine.receivePack(
            [{ oldOidHex: ZERO_OID_HEX, newOidHex: dummyOid, refName: "refs/heads/main" }],
            false,
            badShaPack,
          ),
        /SHA-1 checksum mismatch/i,
      );
      adversarialRejections.push("corrupted_pack_sha1");

      // 2. Truncated zlib stream
      const truncPack = validPack.subarray(0, validPack.byteLength - 22);
      await assert.rejects(
        () =>
          advEngine.receivePack(
            [{ oldOidHex: ZERO_OID_HEX, newOidHex: dummyOid, refName: "refs/heads/main" }],
            false,
            truncPack,
          ),
      );
      adversarialRejections.push("truncated_zlib_pack");

      // 3. Missing thin-pack base OID
      const fakeBase = Buffer.alloc(20, 0xab);
      const fakeDelta = Buffer.from([0x04, 0x04, 0x04, 0x61, 0x62, 0x63, 0x64]);
      const missingThinPack = buildRawPack([{ type: 7, payload: fakeDelta, baseOid: fakeBase }]);
      await assert.rejects(
        () =>
          advEngine.receivePack(
            [{ oldOidHex: ZERO_OID_HEX, newOidHex: dummyOid, refName: "refs/heads/main" }],
            false,
            missingThinPack,
          ),
        /Missing thin-pack delta base/i,
      );
      adversarialRejections.push("missing_thin_pack_base");

      // 4. Excessive delta depth (> maxDeltaDepth = 4)
      let curBytes: Uint8Array = Buffer.from("0123456789abcdef");
      const chainEntries: Array<{ type: number; payload: Uint8Array; baseOid?: Uint8Array }> = [
        { type: OBJ_BLOB, payload: curBytes },
      ];
      let prevOid = hashGitObject(OBJ_BLOB, curBytes);
      for (let d = 1; d <= 5; d++) {
        // Delta that transforms 16-byte base -> 16-byte result with 1 literal byte changed
        const nextBytes = Buffer.from(curBytes);
        nextBytes[0] = 0x30 + d;
        const delta = new Uint8Array([16, 16, 16, ...nextBytes]);
        chainEntries.push({ type: 7, payload: delta, baseOid: prevOid });
        prevOid = hashGitObject(OBJ_BLOB, nextBytes);
        curBytes = nextBytes;
      }
      const deepPack = buildRawPack(chainEntries);
      await assert.rejects(
        () =>
          advEngine.receivePack(
            [{ oldOidHex: ZERO_OID_HEX, newOidHex: bytesToHex(prevOid), refName: "refs/heads/main" }],
            false,
            deepPack,
          ),
        /exceeds maxDeltaDepth/i,
      );
      adversarialRejections.push("excessive_delta_depth");

      // 5. Broken connectivity (commit pointing to nonexistent tree OID)
      const missingTreeHex = "f".repeat(40);
      const brokenCommitBody = Buffer.from(
        `tree ${missingTreeHex}\nauthor A <a@a> 1700000000 +0000\ncommitter A <a@a> 1700000000 +0000\n\nbroken\n`,
      );
      const brokenCommitOid = bytesToHex(hashGitObject(OBJ_COMMIT, brokenCommitBody));
      const brokenCommitPack = buildRawPack([{ type: OBJ_COMMIT, payload: brokenCommitBody }]);
      await assert.rejects(
        () =>
          advEngine.receivePack(
            [{ oldOidHex: ZERO_OID_HEX, newOidHex: brokenCommitOid, refName: "refs/heads/main" }],
            false,
            brokenCommitPack,
          ),
        /Connectivity check failed/i,
      );
      adversarialRejections.push("broken_connectivity");

      // 6. Invalid ref name rejection
      await assert.rejects(
        () =>
          advEngine.receivePack(
            [{ oldOidHex: ZERO_OID_HEX, newOidHex: dummyOid, refName: "refs/heads/../evil" }],
            false,
            validPack,
          ),
        /Invalid ref name/i,
      );
      adversarialRejections.push("invalid_ref_name");

      // Verify adversarial engine DB stayed completely clean (0 refs, 0 objects, 0 packs)
      const advAudit = await checkRepoInvariants(advEngine.dbPath, advStore);
      assert.equal(advAudit.ok, true);
      assert.equal(advAudit.stats.refsCount, 0);
      assert.equal(advAudit.stats.objectsCount, 0);
      assert.equal(advAudit.stats.packsCount, 0);
    } finally {
      await advEngine.close();
      await advWorkers.close();
    }

    return {
      passed: true,
      scenarios,
      adversarialRejections,
    };
  } finally {
    await s3Server.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
}
