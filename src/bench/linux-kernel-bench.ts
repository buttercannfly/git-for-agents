import { ChildProcess, execFile, spawn } from "node:child_process";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { S3ObjectStore } from "../storage/s3-object-store.js";

interface ExecResult {
  wallMs: number;
  stdout: string;
  stderr: string;
}

export interface LinuxTargetReport {
  id: string;
  name: string;
  version: string;
  storageMode: string;
  l1_initialBulkPush?: {
    wallMs: number;
    mbPerSec: number;
    rssMB: number;
    diskMB: number;
    s3Puts?: number;
    objectsCount?: number;
    commitsCount?: number;
    sqliteBytesPerObj?: number;
    breakdown?: Record<string, number>;
    error?: string;
  };
  l2_coldFullClone?: {
    wallMs: number;
    mbPerSec: number;
    treeVerified: boolean;
    cloneCacheMisses?: number;
    s3GetRanges?: number;
    s3RangeKB?: number;
    error?: string;
  };
  l3_hotFullClone?: {
    c1?: {
      wallMs: number;
      mbPerSec: number;
      treeVerified: boolean;
      cloneCacheHitsDelta?: number;
      gitReadQueriesDelta?: number;
      error?: string;
    };
    c4?: {
      wallMs: number;
      medianCloneMs: number;
      maxCloneMs: number;
      aggregateMbPerSec: number;
      allTreesVerified: boolean;
      cloneCacheHitsDelta?: number;
      error?: string;
    };
  };
  l4_shallowAndDeepen?: {
    shallow1Ms: number;
    shallowCount: number;
    deepen20Ms: number;
    deepenCount: number;
    error?: string;
  };
  l5_dailySmallPush?: {
    sequential5?: {
      medianMs: number;
      maxMs: number;
      opsPerSec: number;
      s3PutsDelta?: number;
      error?: string;
    };
    concurrent8Branches?: {
      wallMs: number;
      opsPerSec: number;
      verifiedBranches: number;
      s3PutsDelta?: number;
      error?: string;
    };
  };
  l6_incrementalFetch?: {
    wallMs: number;
    headVerified: boolean;
    s3GetRangesDelta?: number;
    s3RangeKBDelta?: number;
    error?: string;
  };
  l7_cacheWipeRecovery?: {
    postWipeCloneMs: number;
    postWipeTreeVerified: boolean;
    postWipeIncFetchMs: number;
    postWipeFetchVerified: boolean;
    error?: string;
  };
  finalFootprint?: {
    rssMB: number;
    diskMB: number;
    breakdown?: Record<string, number>;
  };
}

interface HealthzPayload {
  ok: boolean;
  activeRepos: string[];
  objectStoreMetrics?: {
    puts: number;
    putBytes: number;
    gets: number;
    getBytes: number;
    getRanges: number;
    rangeBytes: number;
    deletes: number;
    streamHits: number;
  };
  cacheStats?: {
    hits: number;
    misses: number;
    evictions: number;
    entries: number;
    bytes: number;
    maxBytes: number;
  } | null;
}

interface RepoStatsPayload {
  repoId: string;
  packsTotal: number;
  packsInline: number;
  packsExternal: number;
  inlineBytes: number;
  objectsCount: number;
  commitsCount: number;
  readQueryCount: number;
  cloneCacheHits: number;
  cloneCacheMisses: number;
}

interface LinuxBenchTarget {
  id: string;
  name: string;
  version: string;
  storageMode: string;
  repoUrl: string;
  supportsAdminStats: boolean;
  baseUrl: string;
  getFootprint: () => Promise<{ rssMB: number; diskMB: number; breakdown?: Record<string, number> }>;
  wipeCache?: () => Promise<void>;
  cleanup: () => Promise<void>;
}

function cleanLoopbackEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...extra,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
  };
  delete env.HTTP_PROXY;
  delete env.http_proxy;
  delete env.HTTPS_PROXY;
  delete env.https_proxy;
  delete env.ALL_PROXY;
  delete env.all_proxy;
  return env;
}

function execGit(
  args: string[],
  opts: {
    cwd?: string;
    stdin?: string | Buffer;
    timeoutMs?: number;
    extraEnv?: NodeJS.ProcessEnv;
  } = {},
): Promise<ExecResult> {
  const t0 = performance.now();
  const env = cleanLoopbackEnv(opts.extraEnv);
  const fullArgs = [
    "-c",
    "advice.detachedHead=false",
    "-c",
    "credential.helper=",
    "-c",
    "http.proxy=",
    "-c",
    "http.postBuffer=1048576000",
    "-c",
    "http.version=HTTP/1.1",
    "-c",
    "protocol.version=2",
    ...args,
  ];

  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      fullArgs,
      {
        cwd: opts.cwd,
        env,
        timeout: opts.timeoutMs ?? 600_000,
        maxBuffer: 64 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const wallMs = performance.now() - t0;
        if (err) {
          reject(
            new Error(
              `git ${args.slice(0, 4).join(" ")} failed after ${Math.round(wallMs)}ms: ${err.message}\nstderr: ${stderr}`,
            ),
          );
          return;
        }
        resolve({ wallMs, stdout: String(stdout), stderr: String(stderr) });
      },
    );
    if (opts.stdin !== undefined && child.stdin) {
      child.stdin.end(opts.stdin);
    }
  });
}

function execBin(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { env, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`${cmd} ${args.join(" ")} failed: ${err.message}\n${stderr}`));
        return;
      }
      resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

function httpJsonRequest(
  method: string,
  urlStr: string,
  headers: Record<string, string> = {},
  bodyObj?: unknown,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const body = bodyObj !== undefined ? Buffer.from(JSON.stringify(bodyObj)) : undefined;
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers: {
          ...headers,
          ...(body ? { "content-type": "application/json", "content-length": String(body.byteLength) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    if (body) req.end(body);
    else req.end();
  });
}

async function waitForHttpReady(url: string, headers: Record<string, string> = {}): Promise<void> {
  for (let i = 0; i < 200; i++) {
    try {
      const res = await httpJsonRequest("GET", url, headers);
      if (res.status > 0 && res.status < 500) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timeout waiting for ${url}`);
}

async function measureRssMB(pid: number): Promise<number> {
  try {
    const { stdout } = await execBin("ps", ["-o", "rss=", "-p", String(pid)]);
    const kb = parseInt(stdout.trim(), 10) || 0;
    return Math.round((kb / 1024) * 10) / 10;
  } catch {
    return 0;
  }
}

async function measureDirMB(dirPath: string): Promise<number> {
  try {
    const { stdout } = await execBin("du", ["-sk", dirPath]);
    const kb = parseInt(stdout.trim().split(/\s+/)[0], 10) || 0;
    return Math.round((kb / 1024) * 100) / 100;
  } catch {
    return 0;
  }
}

async function stopChild(proc: ChildProcess | undefined): Promise<void> {
  if (!proc || proc.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      resolve();
    }, 5000);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    proc.kill("SIGTERM");
  });
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return Math.round(s[Math.floor(s.length / 2)] * 10) / 10;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

async function getHealthz(baseUrl: string): Promise<HealthzPayload | null> {
  try {
    const res = await httpJsonRequest("GET", `${baseUrl}/healthz`);
    if (res.status !== 200) return null;
    return JSON.parse(res.body) as HealthzPayload;
  } catch {
    return null;
  }
}

async function getRepoStats(baseUrl: string, repoId: string): Promise<RepoStatsPayload | null> {
  try {
    const res = await httpJsonRequest("GET", `${baseUrl}/_admin/repos/${repoId}/stats`);
    if (res.status !== 200) return null;
    return JSON.parse(res.body) as RepoStatsPayload;
  } catch {
    return null;
  }
}

/**
 * Create a lightweight synthetic commit on top of `parentOid` using Git plumbing inside a bare repo,
 * avoiding a 90,000-file working-tree checkout so we benchmark pure Git protocol & storage speed.
 */
async function createPlumbingSmallCommit(args: {
  bareRepo: string;
  parentOid: string;
  noteName: string;
  noteContent: string;
  message: string;
  timestamp: number;
}): Promise<{ commitOid: string; treeOid: string }> {
  const { bareRepo, parentOid, noteName, noteContent, message, timestamp } = args;
  const blobRes = await execGit(["hash-object", "-w", "--stdin"], {
    cwd: bareRepo,
    stdin: noteContent,
    timeoutMs: 30_000,
  });
  const blobOid = blobRes.stdout.trim();

  const lsRes = await execGit(["ls-tree", `${parentOid}^{tree}`], {
    cwd: bareRepo,
    timeoutMs: 30_000,
  });
  const filteredLines = lsRes.stdout
    .split("\n")
    .filter((l) => l.length > 0 && !l.endsWith(`\t${noteName}`));
  filteredLines.push(`100644 blob ${blobOid}\t${noteName}`);

  const mkRes = await execGit(["mktree"], {
    cwd: bareRepo,
    stdin: filteredLines.join("\n") + "\n",
    timeoutMs: 30_000,
  });
  const treeOid = mkRes.stdout.trim();

  const dateStr = `${timestamp} +0000`;
  const commitRes = await execGit(["commit-tree", treeOid, "-p", parentOid, "-m", message], {
    cwd: bareRepo,
    timeoutMs: 30_000,
    extraEnv: {
      GIT_AUTHOR_NAME: "Linux Bench",
      GIT_AUTHOR_EMAIL: "bench@git-for-agents.local",
      GIT_AUTHOR_DATE: dateStr,
      GIT_COMMITTER_NAME: "Linux Bench",
      GIT_COMMITTER_EMAIL: "bench@git-for-agents.local",
      GIT_COMMITTER_DATE: dateStr,
    },
  });
  const commitOid = commitRes.stdout.trim();
  return { commitOid, treeOid };
}

async function runLinuxBenchmarkOnTarget(args: {
  target: LinuxBenchTarget;
  linuxSrcGit: string;
  packSizeMB: number;
  upstreamHeadOid: string;
  upstreamTreeOid: string;
  tmpWorkRoot: string;
}): Promise<LinuxTargetReport> {
  const { target, linuxSrcGit, packSizeMB, upstreamHeadOid, upstreamTreeOid, tmpWorkRoot } = args;
  const workDir = path.join(tmpWorkRoot, target.id);
  await fsp.mkdir(workDir, { recursive: true });

  console.log(`\n=== Linux Kernel Bench: ${target.name} (${target.version}) [${target.storageMode}] ===`);
  const report: LinuxTargetReport = {
    id: target.id,
    name: target.name,
    version: target.version,
    storageMode: target.storageMode,
  };

  try {
    // ------------------------------------------------------------------
    // L1: Initial Bulk Push (depth=200 Linux kernel -> single repo)
    // ------------------------------------------------------------------
    try {
      const pushRes = await execGit(
        ["push", "--force", target.repoUrl, "refs/heads/master:refs/heads/master"],
        { cwd: linuxSrcGit, timeoutMs: 600_000 },
      );
      const fp = await target.getFootprint();
      const hz = target.supportsAdminStats ? await getHealthz(target.baseUrl) : null;
      const stats = target.supportsAdminStats ? await getRepoStats(target.baseUrl, "linux") : null;
      const sqliteMB = fp.breakdown?.sqliteMB;
      const sqliteBytesPerObj =
        sqliteMB !== undefined && stats?.objectsCount
          ? round1((sqliteMB * 1024 * 1024) / stats.objectsCount)
          : undefined;
      report.l1_initialBulkPush = {
        wallMs: round1(pushRes.wallMs),
        mbPerSec: round2(packSizeMB / Math.max(pushRes.wallMs / 1000, 0.001)),
        rssMB: fp.rssMB,
        diskMB: fp.diskMB,
        ...(hz?.objectStoreMetrics ? { s3Puts: hz.objectStoreMetrics.puts } : {}),
        ...(stats ? { objectsCount: stats.objectsCount, commitsCount: stats.commitsCount } : {}),
        ...(sqliteBytesPerObj !== undefined ? { sqliteBytesPerObj } : {}),
        ...(fp.breakdown ? { breakdown: fp.breakdown } : {}),
      };
      console.log(
        `  L1 Bulk Push: ${report.l1_initialBulkPush.wallMs}ms (${report.l1_initialBulkPush.mbPerSec} MB/s), RSS=${fp.rssMB}MB, Disk=${fp.diskMB}MB` +
          (stats ? `, objs=${stats.objectsCount}, sqlite=${sqliteMB}MB (${sqliteBytesPerObj} B/obj), s3Puts=${hz?.objectStoreMetrics?.puts}` : ""),
      );
    } catch (err) {
      report.l1_initialBulkPush = {
        wallMs: 0,
        mbPerSec: 0,
        rssMB: 0,
        diskMB: 0,
        error: err instanceof Error ? err.message : String(err),
      };
      console.error(`  L1 Bulk Push FAILED:`, report.l1_initialBulkPush.error);
      return report;
    }

    // ------------------------------------------------------------------
    // L2: Cold Full Clone (git clone --bare v2)
    // ------------------------------------------------------------------
    const incClientDir = path.join(workDir, "inc-client.git");
    try {
      const hzBefore = target.supportsAdminStats ? await getHealthz(target.baseUrl) : null;
      const res = await execGit(
        ["clone", "--bare", "-c", "protocol.version=2", target.repoUrl, incClientDir],
        { timeoutMs: 600_000 },
      );
      const treeOut = (await execGit(["rev-parse", "HEAD^{tree}"], { cwd: incClientDir })).stdout.trim();
      const headOut = (await execGit(["rev-parse", "HEAD"], { cwd: incClientDir })).stdout.trim();
      const treeVerified = treeOut === upstreamTreeOid && headOut === upstreamHeadOid;
      const hzAfter = target.supportsAdminStats ? await getHealthz(target.baseUrl) : null;
      const stats = target.supportsAdminStats ? await getRepoStats(target.baseUrl, "linux") : null;
      const s3Ranges =
        hzBefore?.objectStoreMetrics && hzAfter?.objectStoreMetrics
          ? hzAfter.objectStoreMetrics.getRanges - hzBefore.objectStoreMetrics.getRanges
          : undefined;
      const s3RangeKB =
        hzBefore?.objectStoreMetrics && hzAfter?.objectStoreMetrics
          ? round1((hzAfter.objectStoreMetrics.rangeBytes - hzBefore.objectStoreMetrics.rangeBytes) / 1024)
          : undefined;

      report.l2_coldFullClone = {
        wallMs: round1(res.wallMs),
        mbPerSec: round2(packSizeMB / Math.max(res.wallMs / 1000, 0.001)),
        treeVerified,
        ...(stats ? { cloneCacheMisses: stats.cloneCacheMisses } : {}),
        ...(s3Ranges !== undefined ? { s3GetRanges: s3Ranges, s3RangeKB } : {}),
      };
      console.log(
        `  L2 Cold Full Clone: ${report.l2_coldFullClone.wallMs}ms (${report.l2_coldFullClone.mbPerSec} MB/s), verified=${treeVerified}` +
          (s3Ranges !== undefined ? `, s3Ranges=${s3Ranges} (${round1((s3RangeKB ?? 0) / 1024)} MB)` : ""),
      );
    } catch (err) {
      report.l2_coldFullClone = {
        wallMs: 0,
        mbPerSec: 0,
        treeVerified: false,
        error: err instanceof Error ? err.message : String(err),
      };
      console.error(`  L2 Cold Full Clone FAILED:`, report.l2_coldFullClone.error);
    }

    // ------------------------------------------------------------------
    // L3: Hot Full Clone (C=1 & C=4 concurrent)
    // ------------------------------------------------------------------
    report.l3_hotFullClone = {};
    try {
      const statsBefore = target.supportsAdminStats ? await getRepoStats(target.baseUrl, "linux") : null;
      const hot1Dir = path.join(workDir, "hot1.git");
      const res1 = await execGit(
        ["clone", "--bare", "-c", "protocol.version=2", target.repoUrl, hot1Dir],
        { timeoutMs: 600_000 },
      );
      const tree1 = (await execGit(["rev-parse", "HEAD^{tree}"], { cwd: hot1Dir })).stdout.trim();
      await fsp.rm(hot1Dir, { recursive: true, force: true });
      const statsAfter = target.supportsAdminStats ? await getRepoStats(target.baseUrl, "linux") : null;

      // Note: each getRepoStats() call executes 1 SQLite snapshot query
      const gitReadQueriesDelta =
        statsBefore && statsAfter ? Math.max(0, statsAfter.readQueryCount - statsBefore.readQueryCount - 1) : undefined;
      const cloneCacheHitsDelta =
        statsBefore && statsAfter ? statsAfter.cloneCacheHits - statsBefore.cloneCacheHits : undefined;

      report.l3_hotFullClone.c1 = {
        wallMs: round1(res1.wallMs),
        mbPerSec: round2(packSizeMB / Math.max(res1.wallMs / 1000, 0.001)),
        treeVerified: tree1 === upstreamTreeOid,
        ...(cloneCacheHitsDelta !== undefined ? { cloneCacheHitsDelta, gitReadQueriesDelta } : {}),
      };
      console.log(
        `  L3 Hot Clone C=1: ${report.l3_hotFullClone.c1.wallMs}ms (${report.l3_hotFullClone.c1.mbPerSec} MB/s), verified=${tree1 === upstreamTreeOid}` +
          (cloneCacheHitsDelta !== undefined ? `, cacheHits+=${cloneCacheHitsDelta}, sqliteGitReads=${gitReadQueriesDelta}` : ""),
      );

      const statsBefore4 = target.supportsAdminStats ? await getRepoStats(target.baseUrl, "linux") : null;
      const hot4Dirs = [0, 1, 2, 3].map((i) => path.join(workDir, `hot4-${i}.git`));
      const t4Start = performance.now();
      const hot4Results = await Promise.all(
        hot4Dirs.map((dir) =>
          execGit(["clone", "--bare", "-c", "protocol.version=2", target.repoUrl, dir], { timeoutMs: 600_000 }),
        ),
      );
      const t4WallMs = performance.now() - t4Start;
      const trees4 = await Promise.all(
        hot4Dirs.map(async (dir) => (await execGit(["rev-parse", "HEAD^{tree}"], { cwd: dir })).stdout.trim()),
      );
      await Promise.all(hot4Dirs.map((dir) => fsp.rm(dir, { recursive: true, force: true })));
      const statsAfter4 = target.supportsAdminStats ? await getRepoStats(target.baseUrl, "linux") : null;
      const hits4 = statsBefore4 && statsAfter4 ? statsAfter4.cloneCacheHits - statsBefore4.cloneCacheHits : undefined;

      const individualMs = hot4Results.map((r) => r.wallMs);
      report.l3_hotFullClone.c4 = {
        wallMs: round1(t4WallMs),
        medianCloneMs: median(individualMs),
        maxCloneMs: round1(Math.max(...individualMs)),
        aggregateMbPerSec: round2((packSizeMB * 4) / Math.max(t4WallMs / 1000, 0.001)),
        allTreesVerified: trees4.every((t) => t === upstreamTreeOid),
        ...(hits4 !== undefined ? { cloneCacheHitsDelta: hits4 } : {}),
      };
      console.log(
        `  L3 Hot Clone C=4: wall=${report.l3_hotFullClone.c4.wallMs}ms (agg ${report.l3_hotFullClone.c4.aggregateMbPerSec} MB/s, median=${report.l3_hotFullClone.c4.medianCloneMs}ms), allVerified=${report.l3_hotFullClone.c4.allTreesVerified}`,
      );
    } catch (err) {
      report.l3_hotFullClone.c1 = report.l3_hotFullClone.c1 ?? {
        wallMs: 0,
        mbPerSec: 0,
        treeVerified: false,
        error: err instanceof Error ? err.message : String(err),
      };
      console.error(`  L3 Hot Clone FAILED:`, err instanceof Error ? err.message : String(err));
    }

    // ------------------------------------------------------------------
    // L4: Shallow Clone (--depth=1) & Deepen (--depth=20)
    // ------------------------------------------------------------------
    try {
      const shallowDir = path.join(workDir, "shallow.git");
      const shRes = await execGit(["clone", "--bare", "--depth=1", target.repoUrl, shallowDir], {
        timeoutMs: 600_000,
      });
      const shCount = parseInt((await execGit(["rev-list", "--count", "HEAD"], { cwd: shallowDir })).stdout.trim(), 10);

      const dpRes = await execGit(["fetch", "--depth=20", "origin", "master"], {
        cwd: shallowDir,
        timeoutMs: 600_000,
      });
      const dpCount = parseInt((await execGit(["rev-list", "--count", "HEAD"], { cwd: shallowDir })).stdout.trim(), 10);
      await fsp.rm(shallowDir, { recursive: true, force: true });

      report.l4_shallowAndDeepen = {
        shallow1Ms: round1(shRes.wallMs),
        shallowCount: shCount,
        deepen20Ms: round1(dpRes.wallMs),
        deepenCount: dpCount,
      };
      console.log(
        `  L4 Shallow & Deepen: depth=1 in ${report.l4_shallowAndDeepen.shallow1Ms}ms (commits=${shCount}), deepen=20 in ${report.l4_shallowAndDeepen.deepen20Ms}ms (commits=${dpCount})`,
      );
    } catch (err) {
      report.l4_shallowAndDeepen = {
        shallow1Ms: 0,
        shallowCount: 0,
        deepen20Ms: 0,
        deepenCount: 0,
        error: err instanceof Error ? err.message : String(err),
      };
      console.error(`  L4 Shallow FAILED:`, report.l4_shallowAndDeepen.error);
    }

    // ------------------------------------------------------------------
    // L5: Daily Small Push on Linux Kernel (5 seq on master + C=8 branches)
    // ------------------------------------------------------------------
    const stagingDir = path.join(workDir, "staging.git");
    let latestMasterOid = upstreamHeadOid;
    let latestMasterTreeOid = upstreamTreeOid;
    report.l5_dailySmallPush = {};

    try {
      await execGit(["clone", "--bare", `file://${linuxSrcGit}`, stagingDir], { timeoutMs: 120_000 });
      const seqPlan: Array<{ commitOid: string; treeOid: string }> = [];
      let curParent = upstreamHeadOid;
      const baseTs = 1_765_880_000;
      for (let i = 0; i < 5; i++) {
        const built = await createPlumbingSmallCommit({
          bareRepo: stagingDir,
          parentOid: curParent,
          noteName: "durable-bench-note.txt",
          noteContent: `linux daily small edit seq-${i} target=${target.id}\n`,
          message: `bench: seq small commit ${i}`,
          timestamp: baseTs + i,
        });
        seqPlan.push(built);
        curParent = built.commitOid;
      }

      const seqTimes: number[] = [];
      const hzBeforeSeq = target.supportsAdminStats ? await getHealthz(target.baseUrl) : null;
      const seqStart = performance.now();
      for (let i = 0; i < seqPlan.length; i++) {
        const built = seqPlan[i];
        const pRes = await execGit(["push", target.repoUrl, `${built.commitOid}:refs/heads/master`], {
          cwd: stagingDir,
          timeoutMs: 120_000,
        });
        seqTimes.push(pRes.wallMs);
        latestMasterTreeOid = built.treeOid;
      }
      const seqTotalMs = performance.now() - seqStart;
      latestMasterOid = seqPlan[seqPlan.length - 1].commitOid;
      await execGit(["update-ref", "refs/heads/master", latestMasterOid], { cwd: stagingDir });
      const hzAfterSeq = target.supportsAdminStats ? await getHealthz(target.baseUrl) : null;
      const seqS3PutsDelta =
        hzBeforeSeq?.objectStoreMetrics && hzAfterSeq?.objectStoreMetrics
          ? hzAfterSeq.objectStoreMetrics.puts - hzBeforeSeq.objectStoreMetrics.puts
          : undefined;

      report.l5_dailySmallPush.sequential5 = {
        medianMs: median(seqTimes),
        maxMs: round1(Math.max(...seqTimes)),
        opsPerSec: round2(5 / Math.max(seqTotalMs / 1000, 0.001)),
        ...(seqS3PutsDelta !== undefined ? { s3PutsDelta: seqS3PutsDelta } : {}),
      };
      console.log(
        `  L5a Seq 5 Small Push: median=${report.l5_dailySmallPush.sequential5.medianMs}ms (${report.l5_dailySmallPush.sequential5.opsPerSec} push/s)` +
          (seqS3PutsDelta !== undefined ? `, s3PutsDelta=${seqS3PutsDelta}` : ""),
      );

      // Prepare 8 concurrent branch commits locally first
      const branchCommits: string[] = [];
      for (let i = 0; i < 8; i++) {
        const built = await createPlumbingSmallCommit({
          bareRepo: stagingDir,
          parentOid: latestMasterOid,
          noteName: `durable-bench-branch-${i}.txt`,
          noteContent: `feature branch ${i} commit on linux kernel\n`,
          message: `bench: branch-${i} small commit`,
          timestamp: baseTs + 100 + i,
        });
        branchCommits.push(built.commitOid);
      }

      const hzBeforeBr = target.supportsAdminStats ? await getHealthz(target.baseUrl) : null;
      const brStart = performance.now();
      await Promise.all(
        branchCommits.map((cid, i) =>
          execGit(["push", target.repoUrl, `${cid}:refs/heads/feat-${i}`], {
            cwd: stagingDir,
            timeoutMs: 120_000,
          }),
        ),
      );
      const brWallMs = performance.now() - brStart;
      const hzAfterBr = target.supportsAdminStats ? await getHealthz(target.baseUrl) : null;
      const brS3PutsDelta =
        hzBeforeBr?.objectStoreMetrics && hzAfterBr?.objectStoreMetrics
          ? hzAfterBr.objectStoreMetrics.puts - hzBeforeBr.objectStoreMetrics.puts
          : undefined;

      const lsOut = (await execGit(["ls-remote", "--heads", target.repoUrl])).stdout;
      const verifiedBranches = branchCommits.filter((_, i) => lsOut.includes(`refs/heads/feat-${i}`)).length;

      report.l5_dailySmallPush.concurrent8Branches = {
        wallMs: round1(brWallMs),
        opsPerSec: round2(8 / Math.max(brWallMs / 1000, 0.001)),
        verifiedBranches,
        ...(brS3PutsDelta !== undefined ? { s3PutsDelta: brS3PutsDelta } : {}),
      };
      console.log(
        `  L5b C=8 Branch Push: wall=${report.l5_dailySmallPush.concurrent8Branches.wallMs}ms (${report.l5_dailySmallPush.concurrent8Branches.opsPerSec} push/s), verified=${verifiedBranches}/8` +
          (brS3PutsDelta !== undefined ? `, s3PutsDelta=${brS3PutsDelta}` : ""),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!report.l5_dailySmallPush.sequential5) {
        report.l5_dailySmallPush.sequential5 = { medianMs: 0, maxMs: 0, opsPerSec: 0, error: msg };
      } else {
        report.l5_dailySmallPush.concurrent8Branches = {
          wallMs: 0,
          opsPerSec: 0,
          verifiedBranches: 0,
          error: msg,
        };
      }
      console.error(`  L5 Small Push FAILED:`, msg);
    }

    // ------------------------------------------------------------------
    // L6: Incremental Fetch over ~100K-object Linux Kernel
    // ------------------------------------------------------------------
    try {
      const clientExists = await fsp
        .stat(incClientDir)
        .then(() => true)
        .catch(() => false);
      if (clientExists) {
        const hzBefore = target.supportsAdminStats ? await getHealthz(target.baseUrl) : null;
        const fRes = await execGit(["fetch", "-u", target.repoUrl, "refs/heads/master:refs/heads/master"], {
          cwd: incClientDir,
          timeoutMs: 120_000,
        });
        const hzAfter = target.supportsAdminStats ? await getHealthz(target.baseUrl) : null;
        const gotHead = (await execGit(["rev-parse", "refs/heads/master"], { cwd: incClientDir })).stdout.trim();
        const s3GetRangesDelta =
          hzBefore?.objectStoreMetrics && hzAfter?.objectStoreMetrics
            ? hzAfter.objectStoreMetrics.getRanges - hzBefore.objectStoreMetrics.getRanges
            : undefined;
        const s3RangeKBDelta =
          hzBefore?.objectStoreMetrics && hzAfter?.objectStoreMetrics
            ? round1((hzAfter.objectStoreMetrics.rangeBytes - hzBefore.objectStoreMetrics.rangeBytes) / 1024)
            : undefined;
        report.l6_incrementalFetch = {
          wallMs: round1(fRes.wallMs),
          headVerified: gotHead === latestMasterOid,
          ...(s3GetRangesDelta !== undefined ? { s3GetRangesDelta, s3RangeKBDelta } : {}),
        };
        console.log(
          `  L6 Incremental Fetch: ${report.l6_incrementalFetch.wallMs}ms, headVerified=${report.l6_incrementalFetch.headVerified}` +
            (s3GetRangesDelta !== undefined ? `, s3Ranges+=${s3GetRangesDelta} (${s3RangeKBDelta} KB)` : ""),
        );
      }
    } catch (err) {
      report.l6_incrementalFetch = {
        wallMs: 0,
        headVerified: false,
        error: err instanceof Error ? err.message : String(err),
      };
      console.error(`  L6 Incremental Fetch FAILED:`, report.l6_incrementalFetch.error);
    }

    // ------------------------------------------------------------------
    // L7: Disposable Cache Wipe Recovery (`gitForAgentsS3Cached` only)
    // ------------------------------------------------------------------
    if (target.wipeCache) {
      try {
        await target.wipeCache();
        const wipeCloneDir = path.join(workDir, "wipe-clone.git");
        const wcRes = await execGit(
          ["clone", "--bare", "-c", "protocol.version=2", target.repoUrl, wipeCloneDir],
          { timeoutMs: 600_000 },
        );
        const wcTree = (await execGit(["rev-parse", "HEAD^{tree}"], { cwd: wipeCloneDir })).stdout.trim();
        await fsp.rm(wipeCloneDir, { recursive: true, force: true });

        const wipeIncDir = path.join(workDir, "wipe-inc.git");
        await execGit(["clone", "--bare", `file://${linuxSrcGit}`, wipeIncDir], { timeoutMs: 120_000 });
        const wiRes = await execGit(["fetch", "-u", target.repoUrl, "refs/heads/master:refs/heads/master"], {
          cwd: wipeIncDir,
          timeoutMs: 120_000,
        });
        const wiHead = (await execGit(["rev-parse", "refs/heads/master"], { cwd: wipeIncDir })).stdout.trim();
        await fsp.rm(wipeIncDir, { recursive: true, force: true });

        report.l7_cacheWipeRecovery = {
          postWipeCloneMs: round1(wcRes.wallMs),
          postWipeTreeVerified: wcTree === latestMasterTreeOid,
          postWipeIncFetchMs: round1(wiRes.wallMs),
          postWipeFetchVerified: wiHead === latestMasterOid,
        };
        console.log(
          `  L7 Cache Wipe Recovery (rm -rf cacheDir): clone=${report.l7_cacheWipeRecovery.postWipeCloneMs}ms (ok=${report.l7_cacheWipeRecovery.postWipeTreeVerified}), incFetch=${report.l7_cacheWipeRecovery.postWipeIncFetchMs}ms (ok=${report.l7_cacheWipeRecovery.postWipeFetchVerified})`,
        );
      } catch (err) {
        report.l7_cacheWipeRecovery = {
          postWipeCloneMs: 0,
          postWipeTreeVerified: false,
          postWipeIncFetchMs: 0,
          postWipeFetchVerified: false,
          error: err instanceof Error ? err.message : String(err),
        };
        console.error(`  L7 Cache Wipe FAILED:`, report.l7_cacheWipeRecovery.error);
      }
    }

    report.finalFootprint = await target.getFootprint();
    return report;
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runGitForAgentsLinux(args: {
  id: string;
  name: string;
  storageMode: string;
  useCache: boolean;
  vgwBin: string;
  benchRoot: string;
  linuxSrcGit: string;
  packSizeMB: number;
  upstreamHeadOid: string;
  upstreamTreeOid: string;
  tmpWorkRoot: string;
}): Promise<LinuxTargetReport> {
  const { id, name, storageMode, useCache, vgwBin, benchRoot } = args;
  const runDir = path.join(benchRoot, id);
  const s3Dir = path.join(runDir, "s3");
  const sqliteDir = path.join(runDir, "sqlite");
  const cacheDir = path.join(runDir, "cache");
  const bucket = "git-for-agents-linux";
  await fsp.mkdir(path.join(s3Dir, bucket), { recursive: true });
  await fsp.mkdir(sqliteDir, { recursive: true });
  if (useCache) await fsp.mkdir(cacheDir, { recursive: true });

  const vgwPort = 19011;
  const srvPort = 19788;
  const vgwProc = spawn(vgwBin, ["--port", `127.0.0.1:${vgwPort}`, "posix", "--nometa", "--fsync", s3Dir], {
    env: {
      ...process.env,
      ROOT_ACCESS_KEY: "benchadmin",
      ROOT_SECRET_KEY: "benchsecret123",
    },
    stdio: "ignore",
  });

  let srvProc: ChildProcess | undefined;
  try {
    const s3Endpoint = `http://127.0.0.1:${vgwPort}`;
    for (let i = 0; i < 80; i++) {
      try {
        const s3 = new S3ObjectStore({
          endpoint: s3Endpoint,
          bucket,
          region: "us-east-1",
          accessKeyId: "benchadmin",
          secretAccessKey: "benchsecret123",
        });
        await s3.ensureBucket();
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    const serverEntry = path.resolve(process.cwd(), "dist/server.js");
    srvProc = spawn(process.execPath, ["--no-warnings", serverEntry], {
      env: {
        ...process.env,
        PORT: String(srvPort),
        HOST: "127.0.0.1",
        DATA_DIR: sqliteDir,
        S3_ENDPOINT: s3Endpoint,
        S3_BUCKET: bucket,
        S3_REGION: "us-east-1",
        S3_ACCESS_KEY_ID: "benchadmin",
        S3_SECRET_ACCESS_KEY: "benchsecret123",
        CACHE_DIR: useCache ? cacheDir : "none",
        CACHE_MAX_BYTES: String(1024 * 1024 * 1024),
      },
      stdio: "ignore",
    });

    const baseUrl = `http://127.0.0.1:${srvPort}`;
    await waitForHttpReady(`${baseUrl}/healthz`);

    return await runLinuxBenchmarkOnTarget({
      target: {
        id,
        name,
        version: "ts-node22-v1.0.0",
        storageMode,
        repoUrl: `${baseUrl}/linux.git`,
        supportsAdminStats: true,
        baseUrl,
        wipeCache: useCache
          ? async () => {
              await fsp.rm(cacheDir, { recursive: true, force: true });
            }
          : undefined,
        getFootprint: async () => {
          const rssMB = srvProc?.pid ? await measureRssMB(srvProc.pid) : 0;
          const versitygwRssMB = vgwProc.pid ? await measureRssMB(vgwProc.pid) : 0;
          const sqliteMB = await measureDirMB(path.join(sqliteDir, "db"));
          const s3BucketMB = await measureDirMB(s3Dir);
          const disposableCacheMB = useCache ? await measureDirMB(cacheDir) : 0;
          return {
            rssMB,
            diskMB: round2(sqliteMB + s3BucketMB + disposableCacheMB),
            breakdown: {
              sqliteMB,
              s3BucketMB,
              disposableCacheMB,
              versitygwRssMB,
            },
          };
        },
        cleanup: async () => {
          await stopChild(srvProc);
          await stopChild(vgwProc);
        },
      },
      linuxSrcGit: args.linuxSrcGit,
      packSizeMB: args.packSizeMB,
      upstreamHeadOid: args.upstreamHeadOid,
      upstreamTreeOid: args.upstreamTreeOid,
      tmpWorkRoot: args.tmpWorkRoot,
    });
  } finally {
    await stopChild(srvProc);
    await stopChild(vgwProc);
  }
}

async function runEnrouteLinux(args: {
  enrouteBin: string;
  benchRoot: string;
  linuxSrcGit: string;
  packSizeMB: number;
  upstreamHeadOid: string;
  upstreamTreeOid: string;
  tmpWorkRoot: string;
}): Promise<LinuxTargetReport> {
  const { enrouteBin, benchRoot } = args;
  const dataDir = path.join(benchRoot, "enroute-linux-data");
  await fsp.mkdir(dataDir, { recursive: true });
  const { stdout: verOut } = await execBin(enrouteBin, ["--version"]);
  const port = 19881;
  const proc = spawn(enrouteBin, ["dev", "--port-base", String(port), "--host", "127.0.0.1", "--dir", dataDir], {
    stdio: "ignore",
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForHttpReady(`${baseUrl}/warmup.git/info/refs?service=git-receive-pack`);
    return await runLinuxBenchmarkOnTarget({
      target: {
        id: "enroute",
        name: "enroute",
        version: verOut.trim(),
        storageMode: "enroute dev (Rust local ledger + layer store)",
        repoUrl: `${baseUrl}/linux.git`,
        supportsAdminStats: false,
        baseUrl,
        getFootprint: async () => ({
          rssMB: proc.pid ? await measureRssMB(proc.pid) : 0,
          diskMB: await measureDirMB(dataDir),
        }),
        cleanup: async () => stopChild(proc),
      },
      linuxSrcGit: args.linuxSrcGit,
      packSizeMB: args.packSizeMB,
      upstreamHeadOid: args.upstreamHeadOid,
      upstreamTreeOid: args.upstreamTreeOid,
      tmpWorkRoot: args.tmpWorkRoot,
    });
  } finally {
    await stopChild(proc);
  }
}

async function runGiteaLinux(args: {
  giteaBin: string;
  benchRoot: string;
  linuxSrcGit: string;
  packSizeMB: number;
  upstreamHeadOid: string;
  upstreamTreeOid: string;
  tmpWorkRoot: string;
}): Promise<LinuxTargetReport> {
  const { giteaBin, benchRoot } = args;
  const workDir = path.join(benchRoot, "gitea-linux-work");
  await fsp.mkdir(path.join(workDir, "data"), { recursive: true });
  await fsp.mkdir(path.join(workDir, "repos"), { recursive: true });
  await fsp.mkdir(path.join(workDir, "custom", "conf"), { recursive: true });

  const confPath = path.join(workDir, "custom", "conf", "app.ini");
  const port = 19301;
  const user = "bench";
  const pass = "BenchPassword123!";
  const appIni = `APP_NAME = GiteaLinuxBench
RUN_USER = ${os.userInfo().username}
RUN_MODE = prod
WORK_PATH = ${workDir}

[server]
PROTOCOL = http
HTTP_ADDR = 127.0.0.1
HTTP_PORT = ${port}
ROOT_URL = http://127.0.0.1:${port}/
DISABLE_SSH = true
LFS_START_SERVER = false

[database]
DB_TYPE = sqlite3
PATH = ${path.join(workDir, "data", "gitea.db")}

[repository]
ROOT = ${path.join(workDir, "repos")}

[repository.upload]
FILE_MAX_SIZE = 1024

[git.timeout]
DEFAULT = 600
MIGRATE = 600
MIRROR = 600
CLONE = 600
PULL = 600
GC = 600

[security]
INSTALL_LOCK = true
SECRET_KEY = benchsecretkey0123456789abcdef
INTERNAL_TOKEN = eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJuYmYiOjE3MDAwMDAwMDB9.test

[service]
DISABLE_REGISTRATION = true

[actions]
ENABLED = false

[indexer]
ISSUE_INDEXER_ENABLED = false
REPO_INDEXER_ENABLED = false

[log]
MODE = console
LEVEL = Warn
`;
  await fsp.writeFile(confPath, appIni, "utf8");
  const env = { ...process.env, GITEA_WORK_DIR: workDir };
  await execBin(giteaBin, ["migrate", "-c", confPath], env);
  await execBin(
    giteaBin,
    [
      "admin",
      "user",
      "create",
      "--admin",
      "--username",
      user,
      "--password",
      pass,
      "--email",
      "bench@local",
      "--must-change-password=false",
      "-c",
      confPath,
    ],
    env,
  );

  const { stdout: verOut } = await execBin(giteaBin, ["--version"]);
  const proc = spawn(giteaBin, ["web", "-c", confPath], { env, stdio: "ignore" });
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeader = `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;

  try {
    await waitForHttpReady(`${baseUrl}/api/v1/version`);
    const createRes = await httpJsonRequest(
      "POST",
      `${baseUrl}/api/v1/user/repos`,
      { authorization: authHeader },
      { name: "linux", auto_init: false, private: false },
    );
    if (createRes.status >= 400 && createRes.status !== 409) {
      throw new Error(`Gitea create repo linux failed (${createRes.status}): ${createRes.body}`);
    }
    return await runLinuxBenchmarkOnTarget({
      target: {
        id: "gitea",
        name: "gitea",
        version: verOut.trim().split("\n")[0],
        storageMode: "Go + SQLite + bare git repositories",
        repoUrl: `http://${user}:${encodeURIComponent(pass)}@127.0.0.1:${port}/${user}/linux.git`,
        supportsAdminStats: false,
        baseUrl,
        getFootprint: async () => ({
          rssMB: proc.pid ? await measureRssMB(proc.pid) : 0,
          diskMB: await measureDirMB(workDir),
        }),
        cleanup: async () => stopChild(proc),
      },
      linuxSrcGit: args.linuxSrcGit,
      packSizeMB: args.packSizeMB,
      upstreamHeadOid: args.upstreamHeadOid,
      upstreamTreeOid: args.upstreamTreeOid,
      tmpWorkRoot: args.tmpWorkRoot,
    });
  } finally {
    await stopChild(proc);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const targetsArg = args.find((a) => a.startsWith("--targets="))?.slice("--targets=".length);
  const merge = args.includes("--merge");
  const selected = new Set(
    targetsArg
      ? targetsArg.split(",").map((s) => s.trim()).filter(Boolean)
      : ["durable-pure-s3", "durable-s3-cache", "enroute", "gitea"],
  );

  const linuxSrcGit =
    process.env.LINUX_SRC_REPO ??
    "/Users/weikangzhang/.gemini/antigravity/brain/b957ad21-7628-47d6-924b-4d0992be32dd/scratch/linux-src.git";

  const countOut = (await execGit(["count-objects", "-v"], { cwd: linuxSrcGit })).stdout;
  const inPackCount = parseInt(countOut.match(/in-pack:\s*(\d+)/)?.[1] ?? "0", 10);
  const looseCount = parseInt(countOut.match(/^count:\s*(\d+)/m)?.[1] ?? "0", 10);
  const sizePackKB = parseInt(countOut.match(/size-pack:\s*(\d+)/)?.[1] ?? "0", 10);
  const packSizeMB = round2(sizePackKB / 1024);
  const commitCount = parseInt((await execGit(["rev-list", "--count", "HEAD"], { cwd: linuxSrcGit })).stdout.trim(), 10);
  const treeFileCount = parseInt(
    (await execGit(["ls-tree", "-rt", "HEAD"], { cwd: linuxSrcGit })).stdout.split("\n").filter(Boolean).length.toString(),
    10,
  );
  const upstreamHeadOid = (await execGit(["rev-parse", "HEAD"], { cwd: linuxSrcGit })).stdout.trim();
  const upstreamTreeOid = (await execGit(["rev-parse", "HEAD^{tree}"], { cwd: linuxSrcGit })).stdout.trim();

  console.log("=== Upstream Linux Kernel Mirror Metrics ===");
  console.log({
    linuxSrcGit,
    inPackCount,
    looseCount,
    packSizeMB,
    commitCount,
    treeAndBlobEntriesInHead: treeFileCount,
    upstreamHeadOid,
    upstreamTreeOid,
  });

  const scratchTools =
    "/Users/weikangzhang/.gemini/antigravity/brain/b957ad21-7628-47d6-924b-4d0992be32dd/scratch/bench-tools";
  const vgwBin =
    process.env.VGW_BIN ??
    path.join(scratchTools, "versitygw/versitygw_v1.12.0_Darwin_arm64/versitygw");
  const giteaBin = process.env.GITEA_BIN ?? path.join(scratchTools, "gitea/gitea");
  const enrouteBin =
    process.env.ENROUTE_BIN ??
    "/Users/weikangzhang/.gemini/antigravity/brain/b957ad21-7628-47d6-924b-4d0992be32dd/scratch/enroute-bin/enroute-0.4.2-aarch64-apple-darwin/enroute";

  const outPath = path.resolve(process.cwd(), "linux-kernel-report.json");
  let existingTargets: Record<string, LinuxTargetReport> = {};
  if (merge) {
    try {
      const prev = JSON.parse(await fsp.readFile(outPath, "utf8")) as {
        targets?: Record<string, LinuxTargetReport>;
      };
      if (prev.targets) existingTargets = prev.targets;
    } catch {
      // ignore missing file
    }
  }

  const benchRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "git-for-agents-linux-bench-"));
  const tmpWorkRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "git-for-agents-linux-work-"));
  try {
    const targets: Record<string, LinuxTargetReport> = { ...existingTargets };

    if (selected.has("durable-pure-s3")) {
      targets.gitForAgentsPureS3 = await runGitForAgentsLinux({
        id: "durable-pure-s3",
        name: "git-for-agents (Pure SQLite+S3)",
        storageMode: "SQLite WAL + VersityGW S3 (CACHE_DIR=none)",
        useCache: false,
        vgwBin,
        benchRoot,
        linuxSrcGit,
        packSizeMB,
        upstreamHeadOid,
        upstreamTreeOid,
        tmpWorkRoot,
      });
    }
    if (selected.has("durable-s3-cache")) {
      targets.gitForAgentsS3Cached = await runGitForAgentsLinux({
        id: "durable-s3-cache",
        name: "git-for-agents (SQLite+S3+Cache)",
        storageMode: "SQLite WAL + VersityGW S3 + Disposable LRU Cache",
        useCache: true,
        vgwBin,
        benchRoot,
        linuxSrcGit,
        packSizeMB,
        upstreamHeadOid,
        upstreamTreeOid,
        tmpWorkRoot,
      });
    }
    if (selected.has("enroute")) {
      targets.enroute = await runEnrouteLinux({
        enrouteBin,
        benchRoot,
        linuxSrcGit,
        packSizeMB,
        upstreamHeadOid,
        upstreamTreeOid,
        tmpWorkRoot,
      });
    }
    if (selected.has("gitea")) {
      targets.giteaCe = await runGiteaLinux({
        giteaBin,
        benchRoot,
        linuxSrcGit,
        packSizeMB,
        upstreamHeadOid,
        upstreamTreeOid,
        tmpWorkRoot,
      });
    }

    const report = {
      timestamp: new Date().toISOString(),
      machine: {
        platform: process.platform,
        arch: process.arch,
        cpus: os.cpus().length,
        cpuModel: os.cpus()[0]?.model ?? "unknown",
        totalMemGB: round1(os.totalmem() / (1024 * 1024 * 1024)),
        nodeVersion: process.version,
      },
      upstreamRepo: {
        source: "https://cdn.kernel.org/pub/linux/kernel/v6.x/linux-6.12.tar.xz",
        release: "Linux 6.12 + 25 incremental kernel commits",
        branch: "master",
        inPackObjects: inPackCount,
        looseObjects: looseCount,
        packSizeMB,
        commitCount,
        treeAndBlobEntriesInHead: treeFileCount,
        headOid: upstreamHeadOid,
        rootTreeOid: upstreamTreeOid,
      },
      targets,
    };

    await fsp.writeFile(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(`\nSaved Linux kernel benchmark report to: ${outPath}`);
  } finally {
    await fsp.rm(benchRoot, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(tmpWorkRoot, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error("Linux benchmark failed:", err);
  process.exit(1);
});
