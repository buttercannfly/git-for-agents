import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { checkRepoInvariants } from "./invariants.js";
import { gitExec, initWorkRepo, listRefsFromRemote, startTestS3Server } from "./git-helper.js";

export interface LinearizabilityReport {
  passed: boolean;
  sameBranchRacingWinnersRound1: number;
  sameBranchRacingWinnersRound2: number;
  multiBranchGroupCommitMaxBatch: number;
  multiBranchTotalPushes: number;
  stormConcurrentReadersOk: number;
  stormCloneCacheHits: number;
  multiRepoIsolationEvictions: number;
  multiRepoCount: number;
}

async function testSameBranchOccLinearizability(): Promise<{ round1: number; round2: number }> {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "git-for-agents-lin-occ-"));
  const server = await startTestS3Server({ port: 0, dataDir: path.join(tmpRoot, "data") });
  try {
    const repoUrl = `${server.baseUrl}/occ-race.git`;
    const baseDir = path.join(tmpRoot, "base");
    await initWorkRepo(baseDir, "main");
    await fsp.writeFile(path.join(baseDir, "base.txt"), "root\n");
    await gitExec(["add", "-A"], { cwd: baseDir });
    await gitExec(["commit", "-qm", "C0"], { cwd: baseDir });
    await gitExec(["push", "-q", repoUrl, "main"], { cwd: baseDir });

    const runRaceRound = async (roundIdx: number, count: number): Promise<{ winners: number; winnerSha: string }> => {
      const clientDirs: string[] = [];
      const localShas = new Map<number, string>();
      for (let i = 0; i < count; i++) {
        const cdir = path.join(tmpRoot, `r${roundIdx}_c${i}`);
        await gitExec(["clone", "-q", repoUrl, cdir]);
        await gitExec(["config", "user.name", `Client${i}`], { cwd: cdir });
        await gitExec(["config", "user.email", `c${i}@test.local`], { cwd: cdir });
        await fsp.writeFile(path.join(cdir, "race.txt"), `round=${roundIdx} client=${i}\n`);
        await gitExec(["add", "-A"], { cwd: cdir });
        await gitExec(["commit", "-qm", `r${roundIdx}-c${i}`], { cwd: cdir });
        const sha = (await gitExec(["rev-parse", "HEAD"], { cwd: cdir })).stdout.trim();
        localShas.set(i, sha);
        clientDirs.push(cdir);
      }

      const results = await Promise.all(
        clientDirs.map((cdir) => gitExec(["push", "-q", repoUrl, "main"], { cwd: cdir, allowFail: true })),
      );
      const winners = results.filter((r) => r.code === 0).length;
      const losers = results.filter((r) => r.code !== 0).length;
      assert.equal(winners, 1, `Expected exactly 1 OCC winner in round ${roundIdx}, got ${winners}`);
      assert.equal(losers, count - 1);

      const winnerIdx = results.findIndex((r) => r.code === 0);
      const expectedSha = localShas.get(winnerIdx)!;
      const remoteRefs = await listRefsFromRemote(repoUrl, 2);
      assert.equal(remoteRefs.get("refs/heads/main"), expectedSha, "Remote tip must match exact winning client SHA");

      const engine = await server.resolver.get("occ-race");
      const audit = await checkRepoInvariants(engine.dbPath, server.objectStore);
      assert.equal(audit.ok, true, `Invariant audit failed after OCC race: ${audit.errors.join("; ")}`);

      return { winners, winnerSha: expectedSha };
    };

    const r1 = await runRaceRound(1, 10);
    const r2 = await runRaceRound(2, 10);
    assert.notEqual(r1.winnerSha, r2.winnerSha);

    const verifyClone = path.join(tmpRoot, "verify-clone");
    await gitExec(["clone", "-q", repoUrl, verifyClone]);
    await gitExec(["fsck", "--full", "--strict"], { cwd: verifyClone });

    return { round1: r1.winners, round2: r2.winners };
  } finally {
    await server.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
}

async function testMultiBranchGroupCommit(): Promise<{ maxBatch: number; totalPushes: number }> {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "git-for-agents-lin-gc-"));
  const server = await startTestS3Server({
    port: 0,
    dataDir: path.join(tmpRoot, "data"),
    groupCommitMaxBatch: 64,
    inlinePackThresholdBytes: 64 * 1024,
  });
  try {
    const repoUrl = `${server.baseUrl}/group-commit.git`;
    const baseDir = path.join(tmpRoot, "base");
    await initWorkRepo(baseDir, "main");
    await fsp.writeFile(path.join(baseDir, "init.txt"), "init\n");
    await gitExec(["add", "-A"], { cwd: baseDir });
    await gitExec(["commit", "-qm", "init"], { cwd: baseDir });
    await gitExec(["push", "-q", repoUrl, "main"], { cwd: baseDir });

    const branchCount = 12;
    const dirs: Array<{ dir: string; branch: string; sha: string }> = [];
    for (let i = 0; i < branchCount; i++) {
      const d = path.join(tmpRoot, `b_${i}`);
      const branch = `branch_${i}`;
      await gitExec(["clone", "-q", repoUrl, d]);
      await gitExec(["config", "user.name", `GC${i}`], { cwd: d });
      await gitExec(["config", "user.email", `gc${i}@test.local`], { cwd: d });
      await gitExec(["checkout", "-qb", branch], { cwd: d });

      if (i % 3 === 0) {
        // Large push >64KB (direct ObjectStore PUT before WriteActor)
        await fsp.writeFile(path.join(d, `large_${i}.bin`), crypto.randomBytes(72 * 1024));
      } else {
        // Small push <=64KB (inline SQLite)
        await fsp.writeFile(path.join(d, `small_${i}.txt`), `branch ${i} payload\n`);
      }
      await gitExec(["add", "-A"], { cwd: d });
      await gitExec(["commit", "-qm", `commit on ${branch}`], { cwd: d });
      const sha = (await gitExec(["rev-parse", "HEAD"], { cwd: d })).stdout.trim();
      dirs.push({ dir: d, branch, sha });
    }

    const results = await Promise.all(
      dirs.map((item) => gitExec(["push", "-q", repoUrl, item.branch], { cwd: item.dir })),
    );
    assert.equal(results.every((r) => r.code === 0), true);

    const engine = await server.resolver.get("group-commit");

    // Also fire 8 simultaneous in-process actor pushes to deterministically exercise Group Commit coalescing
    const { hashGitObject } = await import("../git/objects.js");
    const { encodePackEntryHeader } = await import("../git/pack-writer.js");
    const { bytesToHex, concatBytes, ZERO_OID_HEX } = await import("../git/oid.js");
    const zlib = await import("node:zlib");
    const baseTreeOid = (await gitExec(["rev-parse", "HEAD^{tree}"], { cwd: baseDir })).stdout.trim();
    const baseSha = (await gitExec(["rev-parse", "HEAD"], { cwd: baseDir })).stdout.trim();

    await Promise.all(
      Array.from({ length: 8 }, async (_, k) => {
        const commitBody = Buffer.from(
          `tree ${baseTreeOid}\nparent ${baseSha}\nauthor GC <gc@test> ${1700001000 + k} +0000\ncommitter GC <gc@test> ${1700001000 + k} +0000\n\ngc burst ${k}\n`,
        );
        const commitOid = hashGitObject(1, commitBody);
        const commitHex = bytesToHex(commitOid);
        const hdr = Buffer.alloc(12);
        hdr.write("PACK", 0);
        hdr.writeUInt32BE(2, 4);
        hdr.writeUInt32BE(1, 8);
        const packBody = concatBytes([
          hdr,
          encodePackEntryHeader(1, commitBody.byteLength),
          new Uint8Array(zlib.default.deflateSync(commitBody)),
        ]);
        const sha = new Uint8Array(crypto.createHash("sha1").update(packBody).digest());
        const pack = concatBytes([packBody, sha]);
        const branchName = `burst_${k}`;
        dirs.push({ dir: baseDir, branch: branchName, sha: commitHex });
        const out = await engine.receivePack(
          [{ oldOidHex: ZERO_OID_HEX, newOidHex: commitHex, refName: `refs/heads/${branchName}` }],
          false,
          pack,
        );
        assert.equal(out.results[0].ok, true);
      }),
    );

    const remoteRefs = await listRefsFromRemote(repoUrl, 2);
    for (const item of dirs) {
      assert.equal(remoteRefs.get(`refs/heads/${item.branch}`), item.sha);
    }

    const stats = await engine.getStats();
    assert.ok(
      stats.writeActor.groupCommitMaxBatchSize >= 2,
      `Expected Group Commit batching >= 2, got ${stats.writeActor.groupCommitMaxBatchSize}`,
    );

    const audit = await checkRepoInvariants(engine.dbPath, server.objectStore);
    assert.equal(audit.ok, true, `Invariant audit failed: ${audit.errors.join("; ")}`);

    return {
      maxBatch: stats.writeActor.groupCommitMaxBatchSize,
      totalPushes: stats.writeActor.groupCommitTotalPushes,
    };
  } finally {
    await server.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
}

async function testConcurrentReadWriteFlushStorm(): Promise<{ readersOk: number; cloneCacheHits: number }> {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "git-for-agents-storm-"));
  const server = await startTestS3Server({
    port: 0,
    dataDir: path.join(tmpRoot, "data"),
    inlinePackThresholdBytes: 4096,
    flushInlineBytesThreshold: 8192,
    flushInlineCountThreshold: 3,
    autoFlush: true,
    readPoolSize: 4,
  });

  try {
    const repoId = "storm-repo";
    const repoUrl = `${server.baseUrl}/${repoId}.git`;
    const writerDir = path.join(tmpRoot, "writer");
    await initWorkRepo(writerDir, "main");
    await fsp.writeFile(path.join(writerDir, "seed.txt"), "seed\n");
    await gitExec(["add", "-A"], { cwd: writerDir });
    await gitExec(["commit", "-qm", "seed"], { cwd: writerDir });
    await gitExec(["push", "-q", repoUrl, "main"], { cwd: writerDir });

    let writingDone = false;
    let writeErrors: string[] = [];
    let readErrors: string[] = [];
    let readersOk = 0;

    // Writer loop: 12 sequential small + large pushes with concurrent flush & sweep calls
    const writerTask = (async () => {
      try {
        for (let i = 1; i <= 12; i++) {
          if (i % 4 === 0) {
            await fsp.writeFile(path.join(writerDir, `big_${i}.bin`), crypto.randomBytes(10 * 1024));
          } else {
            await fsp.writeFile(path.join(writerDir, `f_${i % 4}.txt`), `storm iteration ${i}\n`);
          }
          await gitExec(["add", "-A"], { cwd: writerDir });
          await gitExec(["commit", "-qm", `storm commit ${i}`], { cwd: writerDir });
          await gitExec(["push", "-q", repoUrl, "main"], { cwd: writerDir, protocolVersion: (i % 2 === 0 ? 2 : 1) });
          if (i % 3 === 0) {
            const engine = await server.resolver.get(repoId);
            await engine.flushInlinePacks();
            await engine.sweepOrphanPacks();
          }
        }
      } catch (err) {
        writeErrors.push(err instanceof Error ? err.message : String(err));
      } finally {
        writingDone = true;
      }
    })();

    // Reader storm: 8 concurrent reader workers continuously running full & shallow clones until writer finishes
    const readerTasks = Array.from({ length: 6 }, (_, workerId) =>
      (async () => {
        let iter = 0;
        while (!writingDone || iter < 2) {
          const cloneDir = path.join(tmpRoot, `r_${workerId}_${iter}`);
          iter++;
          try {
            const pv: 1 | 2 = iter % 2 === 0 ? 2 : 1;
            if (iter % 3 === 0) {
              await gitExec(["clone", "-q", "--depth", "1", repoUrl, cloneDir], { protocolVersion: pv });
            } else {
              await gitExec(["clone", "-q", repoUrl, cloneDir], { protocolVersion: pv });
            }
            const fsck = await gitExec(["fsck", "--full", "--strict"], { cwd: cloneDir });
            assert.equal(fsck.code, 0);
            readersOk++;
          } catch (err) {
            readErrors.push(`worker=${workerId} iter=${iter}: ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            await fsp.rm(cloneDir, { recursive: true, force: true }).catch(() => {});
          }
          if (iter >= 6 && writingDone) break;
        }
      })(),
    );

    await Promise.all([writerTask, ...readerTasks]);
    assert.deepEqual(writeErrors, [], `Write storm errors: ${writeErrors.join("; ")}`);
    assert.deepEqual(readErrors, [], `Read storm errors: ${readErrors.join("; ")}`);

    // Two final full clones to guarantee cache miss -> hit after storm settles
    const cMiss = path.join(tmpRoot, "post-miss");
    const cHit = path.join(tmpRoot, "post-hit");
    await gitExec(["clone", "-q", repoUrl, cMiss], { protocolVersion: 2 });
    await gitExec(["clone", "-q", repoUrl, cHit], { protocolVersion: 2 });
    await gitExec(["fsck", "--full", "--strict"], { cwd: cHit });

    const engine = await server.resolver.get(repoId);
    const stats = await engine.getStats();
    assert.ok(stats.cloneCacheHits >= 1, `Expected cloneCacheHits >= 1, got ${stats.cloneCacheHits}`);

    const audit = await checkRepoInvariants(engine.dbPath, server.objectStore);
    assert.equal(audit.ok, true, `Invariant audit failed after storm: ${audit.errors.join("; ")}`);

    return { readersOk, cloneCacheHits: stats.cloneCacheHits };
  } finally {
    await server.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
}

async function testMultiRepoIsolationAndLruEviction(): Promise<{ evictions: number; repos: number }> {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "git-for-agents-lru-"));
  const server = await startTestS3Server({
    port: 0,
    dataDir: path.join(tmpRoot, "data"),
    maxActiveRepos: 4,
  });

  try {
    const repoCount = 10;
    const expectedTips = new Map<string, string>();

    await Promise.all(
      Array.from({ length: repoCount }, async (_, idx) => {
        const repoId = `iso-${idx}`;
        const repoUrl = `${server.baseUrl}/${repoId}.git`;
        const workDir = path.join(tmpRoot, `w-${idx}`);
        await initWorkRepo(workDir, "main");
        await fsp.writeFile(path.join(workDir, "identity.txt"), `repo=${repoId}\n`);
        await gitExec(["add", "-A"], { cwd: workDir });
        await gitExec(["commit", "-qm", `commit for ${repoId}`], { cwd: workDir });
        const sha = (await gitExec(["rev-parse", "HEAD"], { cwd: workDir })).stdout.trim();
        expectedTips.set(repoId, sha);
        await gitExec(["push", "-q", repoUrl, "main"], { cwd: workDir });
      }),
    );

    assert.ok(server.resolver.evictionCount >= repoCount - 4, `Expected LRU evictions >= 6, got ${server.resolver.evictionCount}`);
    assert.ok(server.resolver.activeRepoIds.length <= 4, "Active repos must stay capped at maxActiveRepos=4");

    // Verify all 10 repos reload cleanly from cold disk with zero cross-repo leaks
    for (let idx = 0; idx < repoCount; idx++) {
      const repoId = `iso-${idx}`;
      const cloneDir = path.join(tmpRoot, `c-${idx}`);
      await gitExec(["clone", "-q", `${server.baseUrl}/${repoId}.git`, cloneDir], { protocolVersion: 2 });
      const headSha = (await gitExec(["rev-parse", "HEAD"], { cwd: cloneDir })).stdout.trim();
      assert.equal(headSha, expectedTips.get(repoId));
      const content = await fsp.readFile(path.join(cloneDir, "identity.txt"), "utf8");
      assert.equal(content, `repo=${repoId}\n`);
      await gitExec(["fsck", "--full", "--strict"], { cwd: cloneDir });
      const engine = await server.resolver.get(repoId);
      const audit = await checkRepoInvariants(engine.dbPath, server.objectStore);
      assert.equal(audit.ok, true);
    }

    return { evictions: server.resolver.evictionCount, repos: repoCount };
  } finally {
    await server.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
}

export async function runPillar3Linearizability(): Promise<LinearizabilityReport> {
  const occ = await testSameBranchOccLinearizability();
  const gc = await testMultiBranchGroupCommit();
  const storm = await testConcurrentReadWriteFlushStorm();
  const lru = await testMultiRepoIsolationAndLruEviction();

  return {
    passed: true,
    sameBranchRacingWinnersRound1: occ.round1,
    sameBranchRacingWinnersRound2: occ.round2,
    multiBranchGroupCommitMaxBatch: gc.maxBatch,
    multiBranchTotalPushes: gc.totalPushes,
    stormConcurrentReadersOk: storm.readersOk,
    stormCloneCacheHits: storm.cloneCacheHits,
    multiRepoIsolationEvictions: lru.evictions,
    multiRepoCount: lru.repos,
  };
}
