import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { checkRepoInvariants } from "./invariants.js";
import {
  assertWorkingTreeMatches,
  configureGitUser,
  createSeededRng,
  gitExec,
  initWorkRepo,
  listReachableObjectsFromRepo,
  listRefsFromRemote,
  startTestS3Server,
} from "./git-helper.js";

export interface DifferentialSeedReport {
  seed: number;
  protocolVersion: 1 | 2;
  operationsExecuted: number;
  flushesExecuted: number;
  evictionsExecuted: number;
  finalRefsCount: number;
  finalObjectsCount: number;
  passed: boolean;
}

export interface DifferentialOracleReport {
  passed: boolean;
  seeds: DifferentialSeedReport[];
}

async function runSingleSeed(args: {
  seed: number;
  protocolVersion: 1 | 2;
  opsCount: number;
  lowThresholds: boolean;
}): Promise<DifferentialSeedReport> {
  const { seed, protocolVersion, opsCount, lowThresholds } = args;
  const rng = createSeededRng(seed);
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), `git-for-agents-diff-s${seed}-`));

  const server = await startTestS3Server({
    port: 0,
    dataDir: path.join(tmpRoot, "server-data"),
    ...(lowThresholds
      ? {
          inlinePackThresholdBytes: 4096,
          flushInlineBytesThreshold: 12000,
          flushInlineCountThreshold: 4,
          autoFlush: false, // explicitly exercised on schedule
        }
      : { autoFlush: true }),
  });

  try {
    const repoId = `diff-s${seed}`;
    const serverUrl = `${server.baseUrl}/${repoId}.git`;
    const oracleDir = path.join(tmpRoot, "oracle.git");
    await gitExec(["init", "-q", "--bare", "-b", "main", oracleDir]);

    const workA = path.join(tmpRoot, "workA");
    await initWorkRepo(workA, "main");
    await gitExec(["remote", "add", "origin", serverUrl], { cwd: workA });
    await gitExec(["remote", "add", "oracle", oracleDir], { cwd: workA });

    const workB = path.join(tmpRoot, "workB");
    let workBInitialized = false;

    const branches = ["main"];
    let currentBranch = "main";
    let tagSeq = 1;
    let branchSeq = 1;
    let flushesExecuted = 0;
    let evictionsExecuted = 0;

    // Initial commit so HEAD exists
    await fsp.writeFile(path.join(workA, "README.md"), `# seed ${seed}\n`);
    await fsp.writeFile(path.join(workA, "empty.txt"), "");
    await gitExec(["add", "-A"], { cwd: workA });
    await gitExec(["commit", "-qm", "initial commit"], { cwd: workA });
    await gitExec(["push", "-q", "origin", "main"], { cwd: workA, protocolVersion });
    await gitExec(["push", "-q", "oracle", "main"], { cwd: workA });

    const pushBoth = async (argsList: string[]): Promise<void> => {
      await gitExec(["push", "-q", "origin", ...argsList], { cwd: workA, protocolVersion });
      await gitExec(["push", "-q", "oracle", ...argsList], { cwd: workA });
    };

    const pushCurrentRefBoth = async (force = false): Promise<void> => {
      const f = force ? ["--force"] : [];
      await gitExec(["push", "-q", ...f, "origin", currentBranch], { cwd: workA, protocolVersion });
      await gitExec(["push", "-q", ...f, "oracle", currentBranch], { cwd: workA });
    };

    for (let step = 0; step < opsCount; step++) {
      const roll = rng();

      if (roll < 0.28) {
        // Text commit (small inline push candidate)
        const fname = `dir_${Math.floor(rng() * 3)}/file_${Math.floor(rng() * 6)}.txt`;
        const full = path.join(workA, fname);
        await fsp.mkdir(path.dirname(full), { recursive: true });
        await fsp.writeFile(full, `seed=${seed} step=${step} val=${rng().toFixed(8)}\n`);
        await gitExec(["add", "-A"], { cwd: workA });
        await gitExec(["commit", "-qm", `text step ${step}`], { cwd: workA });
        await pushCurrentRefBoth(false);
      } else if (roll < 0.40) {
        // Large binary commit (>64KB or >4KB threshold -> exercises ObjectStore direct PUT + range read)
        const size = lowThresholds ? 8192 : 75 * 1024;
        const binPath = path.join(workA, `assets/blob_${step % 3}.bin`);
        await fsp.mkdir(path.dirname(binPath), { recursive: true });
        const buf = Buffer.alloc(size);
        // deterministic pseudo-random bytes using sha256 counter
        for (let off = 0; off < size; off += 32) {
          const chunk = crypto.createHash("sha256").update(`${seed}:${step}:${off}`).digest();
          chunk.copy(buf, off, 0, Math.min(32, size - off));
        }
        await fsp.writeFile(binPath, buf);
        await gitExec(["add", "-A"], { cwd: workA });
        await gitExec(["commit", "-qm", `binary step ${step}`], { cwd: workA });
        await pushCurrentRefBoth(false);
      } else if (roll < 0.48) {
        // Symlink + executable file + gitlink (160000) submodule entry
        const linkPath = path.join(workA, "latest-readme");
        await fsp.unlink(linkPath).catch(() => {});
        await fsp.symlink("README.md", linkPath);

        const scriptPath = path.join(workA, "run.sh");
        await fsp.writeFile(scriptPath, `#!/bin/sh\necho step ${step}\n`);
        await fsp.chmod(scriptPath, 0o755);

        const fakeSubOid = crypto.createHash("sha1").update(`submod-${seed}-${step}`).digest("hex");
        await gitExec(["update-index", "--add", "--cacheinfo", `160000,${fakeSubOid},vendor/sub`], {
          cwd: workA,
        });
        await gitExec(["add", "latest-readme", "run.sh"], { cwd: workA });
        await gitExec(["commit", "-qm", `special modes step ${step}`], { cwd: workA });
        await pushCurrentRefBoth(false);
      } else if (roll < 0.56) {
        // Create & push new branch
        const bname = `feat_${branchSeq++}`;
        await gitExec(["checkout", "-qb", bname], { cwd: workA });
        currentBranch = bname;
        branches.push(bname);
        await fsp.writeFile(path.join(workA, `${bname}.txt`), `branch ${bname} step ${step}\n`);
        await gitExec(["add", "-A"], { cwd: workA });
        await gitExec(["commit", "-qm", `branch ${bname}`], { cwd: workA });
        await pushCurrentRefBoth(false);
      } else if (roll < 0.64 && branches.length > 1) {
        // Switch branch or merge branch into main
        const other = branches[Math.floor(rng() * branches.length)];
        if (other !== currentBranch) {
          await gitExec(["checkout", "-q", other], { cwd: workA });
          if (other === "main") {
            const mergeSrc = branches.find((b) => b !== "main");
            if (mergeSrc) {
              await gitExec(["merge", "-q", "--no-ff", "-m", `merge ${mergeSrc}`, mergeSrc], {
                cwd: workA,
              });
              currentBranch = "main";
              await pushCurrentRefBoth(false);
              continue;
            }
          }
          currentBranch = other;
        }
      } else if (roll < 0.72) {
        // Annotated tag + lightweight tag
        const t1 = `v${tagSeq}.0`;
        const t2 = `lw-${tagSeq}`;
        tagSeq++;
        await gitExec(["tag", "-a", t1, "-m", `release ${t1}`], { cwd: workA });
        await gitExec(["tag", t2], { cwd: workA });
        await pushBoth([t1, t2]);
      } else if (roll < 0.78 && branches.length > 2) {
        // Delete a feature branch (and keep main)
        const idx = branches.findIndex((b) => b !== "main" && b !== currentBranch);
        if (idx >= 0) {
          const target = branches[idx];
          branches.splice(idx, 1);
          await gitExec(["branch", "-D", target], { cwd: workA });
          await pushBoth([`:${target}`]);
        }
      } else if (roll < 0.84) {
        // Force push amended commit on a feature branch (or main if only main)
        await fsp.writeFile(path.join(workA, "README.md"), `# amended ${seed} ${step}\n`);
        await gitExec(["add", "README.md"], { cwd: workA });
        await gitExec(["commit", "-q", "--amend", "-m", `amended step ${step}`], { cwd: workA });
        await pushCurrentRefBoth(true);
      } else if (roll < 0.90) {
        // Client B incremental fetch OR shallow -> deepen -> unshallow check
        if (!workBInitialized) {
          await gitExec(["clone", "-q", serverUrl, workB], { protocolVersion });
          await configureGitUser(workB);
          workBInitialized = true;
        } else {
          await gitExec(["fetch", "-q", "--prune", "origin"], { cwd: workB, protocolVersion });
        }
        const shallowDir = path.join(tmpRoot, `shallow_${step}`);
        await gitExec(["clone", "-q", "--depth", "1", serverUrl, shallowDir], { protocolVersion });
        const depthRes = await gitExec(["rev-list", "--count", "HEAD"], { cwd: shallowDir });
        assert.equal(depthRes.stdout.trim(), "1", "shallow depth 1 must have 1 commit");
        await gitExec(["fetch", "-q", "--unshallow"], { cwd: shallowDir, protocolVersion });
        const fsckShallow = await gitExec(["fsck", "--full", "--strict"], { cwd: shallowDir });
        assert.equal(fsckShallow.code, 0);
        await fsp.rm(shallowDir, { recursive: true, force: true });
      } else if (roll < 0.95) {
        // Trigger flushInlinePacks + sweepOrphanPacks mid-stream
        const engine = await server.resolver.get(repoId);
        await engine.flushInlinePacks();
        await engine.sweepOrphanPacks();
        flushesExecuted++;
      } else {
        // Cold eviction / hibernation + wake-up
        await server.resolver.evict(repoId);
        evictionsExecuted++;
      }

      // Periodically assert lockstep parity between git-for-agents and Oracle bare git
      if (step % 8 === 7 || step === opsCount - 1) {
        const serverRefs = await listRefsFromRemote(serverUrl, protocolVersion);
        const oracleRefs = await listRefsFromRemote(oracleDir, protocolVersion);
        assert.deepEqual(
          Object.fromEntries(serverRefs),
          Object.fromEntries(oracleRefs),
          `Ref advertisement mismatch at step ${step}`,
        );
      }
    }

    // Final exhaustive comparison: fresh clone vs Oracle bare clone
    const cloneServer = path.join(tmpRoot, "final-server");
    const cloneOracle = path.join(tmpRoot, "final-oracle");
    await gitExec(["clone", "-q", serverUrl, cloneServer], { protocolVersion });
    await gitExec(["clone", "-q", oracleDir, cloneOracle]);

    const fsckRes = await gitExec(["fsck", "--full", "--strict"], { cwd: cloneServer });
    assert.equal(fsckRes.code, 0, `git fsck failed on final server clone: ${fsckRes.stderr}`);

    // Verify all branches & tags & reachable object sets match 100%
    const serverObjs = await listReachableObjectsFromRepo(cloneServer);
    const oracleObjs = await listReachableObjectsFromRepo(cloneOracle);
    assert.deepEqual(
      Array.from(serverObjs).sort(),
      Array.from(oracleObjs).sort(),
      "Reachable object set mismatch between git-for-agents and git oracle",
    );

    // Check working tree equivalence on every branch
    for (const b of branches) {
      await gitExec(["checkout", "-q", b], { cwd: cloneServer });
      await gitExec(["checkout", "-q", b], { cwd: cloneOracle });
      await assertWorkingTreeMatches(cloneServer, cloneOracle);
    }

    // White-box SQLite + ObjectStore invariant audit
    const engine = await server.resolver.get(repoId);
    const audit = await checkRepoInvariants(engine.dbPath, server.objectStore);
    assert.equal(audit.ok, true, `Invariant audit failed: ${audit.errors.join("; ")}`);

    return {
      seed,
      protocolVersion,
      operationsExecuted: opsCount,
      flushesExecuted,
      evictionsExecuted,
      finalRefsCount: audit.stats.refsCount,
      finalObjectsCount: audit.stats.objectsCount,
      passed: true,
    };
  } finally {
    await server.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
}

export async function runPillar2DifferentialOracle(): Promise<DifferentialOracleReport> {
  const configs: Array<{ seed: number; protocolVersion: 1 | 2; opsCount: number; lowThresholds: boolean }> = [
    { seed: 101, protocolVersion: 1, opsCount: 40, lowThresholds: true },
    { seed: 202, protocolVersion: 2, opsCount: 40, lowThresholds: true },
    { seed: 303, protocolVersion: 2, opsCount: 40, lowThresholds: false },
  ];
  const seeds: DifferentialSeedReport[] = [];
  for (const cfg of configs) {
    seeds.push(await runSingleSeed(cfg));
  }
  return {
    passed: seeds.every((s) => s.passed),
    seeds,
  };
}
