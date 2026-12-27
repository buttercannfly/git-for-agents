import { ChildProcess, execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { OBJ_BLOB, OBJ_COMMIT, OBJ_TREE, hashGitObject } from "../git/objects.js";
import { ZERO_OID_HEX, bytesToHex, concatBytes } from "../git/oid.js";
import { encodePackEntryHeader } from "../git/pack-writer.js";
import { DELIM_PKT, FLUSH_PKT, PktLineParser, pktLine } from "../git/pktline.js";
import { S3ObjectStore } from "../storage/s3-object-store.js";

const execFileAsync = promisify(execFile);

export interface LatencyStats {
  count: number;
  errors: number;
  errorRatePct: number;
  durationSec: number;
  opsPerSec: number;
  mbPerSec?: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  minMs: number;
  maxMs: number;
  cacheHits?: number;
}

export interface TargetBenchReport {
  id: string;
  target: string;
  version: string;
  storageMode: string;
  w1_singleRepoSmallPush: Record<string, LatencyStats>;
  w2_multiRepoFleet16SmallPush: LatencyStats;
  w3_largePush256KB: Record<string, LatencyStats>;
  w4_hotFullClone: Record<string, LatencyStats & { coldMissMs: number; cacheWipedS3ColdMs?: number }>;
  w5_incrementalFetch: Record<string, LatencyStats>;
  w6_gitCliMedianMs: {
    pushSmallMs: number;
    cloneFullV2Ms: number;
    cloneShallow1V2Ms: number;
    fetchIncrementalV2Ms: number;
  };
  w7_footprint: {
    rssMB: number;
    diskMB: number;
    breakdown?: Record<string, number>;
  };
}

interface BenchTargetConfig {
  id: string;
  name: string;
  version: string;
  storageMode: string;
  baseUrl: string;
  authHeader?: string;
  gitAuthUrlPrefix?: string;
  repoPath: (repoId: string) => string;
  ensureRepo: (repoId: string) => Promise<void>;
  measureFootprint: () => Promise<{ rssMB: number; diskMB: number; breakdown?: Record<string, number> }>;
  onAfterW4Warm?: () => Promise<{ cacheWipedS3ColdMs: number } | null>;
  cleanup?: () => Promise<void>;
}

function summarize(
  latenciesMs: number[],
  errors: number,
  durationMs: number,
  totalBytes = 0,
  cacheHits?: number,
): LatencyStats {
  const sorted = [...latenciesMs].sort((a, b) => a - b);
  const pct = (p: number): number => {
    if (sorted.length === 0) return 0;
    const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
    return Math.round(sorted[idx] * 100) / 100;
  };
  const sec = Math.max(durationMs / 1000, 0.001);
  const totalAttempts = sorted.length + errors;
  return {
    count: sorted.length,
    errors,
    errorRatePct: totalAttempts > 0 ? Math.round((errors / totalAttempts) * 10000) / 100 : 0,
    durationSec: Math.round(sec * 100) / 100,
    opsPerSec: Math.round((sorted.length / sec) * 10) / 10,
    ...(totalBytes > 0 ? { mbPerSec: Math.round((totalBytes / (1024 * 1024) / sec) * 100) / 100 } : {}),
    p50Ms: pct(0.5),
    p95Ms: pct(0.95),
    p99Ms: pct(0.99),
    minMs: sorted.length ? Math.round(sorted[0] * 100) / 100 : 0,
    maxMs: sorted.length ? Math.round(sorted[sorted.length - 1] * 100) / 100 : 0,
    ...(cacheHits !== undefined ? { cacheHits } : {}),
  };
}

function buildPack(entries: Array<{ type: number; body: Uint8Array }>): Uint8Array {
  const hdr = new Uint8Array(12);
  hdr.set(Buffer.from("PACK"));
  const dv = new DataView(hdr.buffer);
  dv.setUint32(4, 2, false);
  dv.setUint32(8, entries.length, false);
  const parts: Uint8Array[] = [hdr];
  for (const e of entries) {
    parts.push(encodePackEntryHeader(e.type, e.body.byteLength));
    parts.push(new Uint8Array(zlib.deflateSync(e.body, { level: 1 })));
  }
  const body = concatBytes(parts);
  const sha = new Uint8Array(crypto.createHash("sha1").update(body).digest());
  return concatBytes([body, sha]);
}

function buildSingleFileCommitPack(args: {
  filename: string;
  content: Uint8Array;
  parentHex: string | null;
  message: string;
  timestamp: number;
}): { commitHex: string; packBytes: Uint8Array } {
  const blobOid = hashGitObject(OBJ_BLOB, args.content);
  const tree = concatBytes([Buffer.from(`100644 ${args.filename}\0`), blobOid]);
  const treeOid = hashGitObject(OBJ_TREE, tree);
  const parentLine = args.parentHex ? `parent ${args.parentHex}\n` : "";
  const commitBody = Buffer.from(
    `tree ${bytesToHex(treeOid)}\n${parentLine}author Bench <bench@local> ${args.timestamp} +0000\ncommitter Bench <bench@local> ${args.timestamp} +0000\n\n${args.message}\n`,
  );
  const commitOid = hashGitObject(OBJ_COMMIT, commitBody);
  const packBytes = buildPack([
    { type: OBJ_COMMIT, body: commitBody },
    { type: OBJ_TREE, body: tree },
    { type: OBJ_BLOB, body: args.content },
  ]);
  return { commitHex: bytesToHex(commitOid), packBytes };
}

function httpPost(
  agent: http.Agent,
  urlStr: string,
  body: Uint8Array,
  headers: Record<string, string>,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Uint8Array }> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request(
      {
        agent,
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: "POST",
        headers: {
          ...headers,
          "content-length": String(body.byteLength),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
          });
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function parseReceivePackReportOk(respBody: Uint8Array, expectedRef: string): { ok: boolean; err?: string } {
  const parser = new PktLineParser(respBody);
  const innerChunks: Uint8Array[] = [];
  let sawSideband = false;
  const plainLines: string[] = [];

  for (let tok = parser.read(); tok !== null; tok = parser.read()) {
    if (tok.kind !== "data") continue;
    if (tok.raw.byteLength > 0 && (tok.raw[0] === 1 || tok.raw[0] === 2 || tok.raw[0] === 3)) {
      sawSideband = true;
      if (tok.raw[0] === 1) {
        innerChunks.push(tok.raw.subarray(1));
      }
    } else {
      plainLines.push(tok.text);
    }
  }

  let lines = plainLines;
  if (sawSideband) {
    lines = [];
    const inner = concatBytes(innerChunks);
    const p2 = new PktLineParser(inner);
    for (let tok = p2.read(); tok !== null; tok = p2.read()) {
      if (tok.kind === "data") lines.push(tok.text);
    }
  }

  const unpackOk = lines.some((l) => l === "unpack ok");
  const refOk = lines.some((l) => l === `ok ${expectedRef}`);
  if (!unpackOk || !refOk) {
    return { ok: false, err: `Unexpected receive-pack response: ${lines.join(" | ")}` };
  }
  return { ok: true };
}

function verifyUploadPackV2Response(respBody: Uint8Array): { ok: boolean; packBytes: number; err?: string } {
  let pos = 0;
  let sawPackHeader = false;
  let packBytes = 0;

  while (pos + 4 <= respBody.byteLength) {
    const lenStr = String.fromCharCode(
      respBody[pos],
      respBody[pos + 1],
      respBody[pos + 2],
      respBody[pos + 3],
    );
    const len = parseInt(lenStr, 16);
    if (Number.isNaN(len)) {
      return { ok: false, packBytes, err: `Invalid pkt-line hex at ${pos}` };
    }
    pos += 4;
    if (len <= 2) continue;
    const payloadLen = len - 4;
    if (pos + payloadLen > respBody.byteLength) {
      return { ok: false, packBytes, err: "Truncated pkt-line payload" };
    }
    const band = respBody[pos];
    if (band === 1 && payloadLen > 1) {
      if (!sawPackHeader) {
        if (
          payloadLen >= 5 &&
          respBody[pos + 1] === 0x50 &&
          respBody[pos + 2] === 0x41 &&
          respBody[pos + 3] === 0x43 &&
          respBody[pos + 4] === 0x4b
        ) {
          sawPackHeader = true;
        }
      }
      packBytes += payloadLen - 1;
    } else if (band === 3) {
      const msg = new TextDecoder().decode(respBody.subarray(pos + 1, pos + payloadLen));
      return { ok: false, packBytes: 0, err: `Server error: ${msg}` };
    }
    pos += payloadLen;
  }

  if (!sawPackHeader || packBytes < 32) {
    return { ok: false, packBytes, err: `Missing PACK header in upload-pack response (bytes=${packBytes})` };
  }
  return { ok: true, packBytes };
}

async function gitCmd(args: string[], cwd?: string): Promise<number> {
  const t0 = performance.now();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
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

  await execFileAsync(
    "git",
    ["-c", "advice.detachedHead=false", "-c", "credential.helper=", "-c", "http.proxy=", ...args],
    { cwd, env, maxBuffer: 64 * 1024 * 1024 },
  );
  return performance.now() - t0;
}

async function pushSmartHttp(
  agent: http.Agent,
  target: BenchTargetConfig,
  repoId: string,
  refName: string,
  oldOidHex: string,
  newOidHex: string,
  packBytes: Uint8Array,
): Promise<number> {
  const cmdLine = `${oldOidHex} ${newOidHex} ${refName}\0report-status side-band-64k ofs-delta agent=bench/1.0\n`;
  const reqBody = concatBytes([pktLine(cmdLine), FLUSH_PKT, packBytes]);
  const headers: Record<string, string> = {
    "content-type": "application/x-git-receive-pack-request",
    ...(target.authHeader ? { authorization: target.authHeader } : {}),
  };
  const t0 = performance.now();
  const res = await httpPost(agent, `${target.baseUrl}${target.repoPath(repoId)}/git-receive-pack`, reqBody, headers);
  const dt = performance.now() - t0;
  if (res.status !== 200) {
    throw new Error(`HTTP ${res.status} on push to ${repoId}`);
  }
  const parsed = parseReceivePackReportOk(res.body, refName);
  if (!parsed.ok) {
    throw new Error(parsed.err);
  }
  return dt;
}

async function fetchSmartHttpV2(
  agent: http.Agent,
  target: BenchTargetConfig,
  repoId: string,
  wants: string[],
  haves: string[],
): Promise<{ dtMs: number; packBytes: number; cacheHit: boolean }> {
  const lines: Uint8Array[] = [
    pktLine("command=fetch\n"),
    pktLine("agent=bench/1.0\n"),
    DELIM_PKT,
    pktLine("thin-pack\n"),
    pktLine("ofs-delta\n"),
    pktLine("no-progress\n"),
  ];
  for (const w of wants) lines.push(pktLine(`want ${w}\n`));
  for (const h of haves) lines.push(pktLine(`have ${h}\n`));
  lines.push(pktLine("done\n"), FLUSH_PKT);

  const reqBody = concatBytes(lines);
  const headers: Record<string, string> = {
    "content-type": "application/x-git-upload-pack-request",
    "git-protocol": "version=2",
    ...(target.authHeader ? { authorization: target.authHeader } : {}),
  };
  const t0 = performance.now();
  const res = await httpPost(agent, `${target.baseUrl}${target.repoPath(repoId)}/git-upload-pack`, reqBody, headers);
  const dtMs = performance.now() - t0;
  if (res.status !== 200) {
    throw new Error(`HTTP ${res.status} on upload-pack v2`);
  }
  const check = verifyUploadPackV2Response(res.body);
  if (!check.ok) {
    throw new Error(check.err);
  }
  const cacheHit = res.headers["x-pack-cache"] === "hit";
  return { dtMs, packBytes: check.packBytes, cacheHit };
}

async function waitForHttpReady(url: string, headers: Record<string, string> = {}): Promise<void> {
  for (let i = 0; i < 150; i++) {
    try {
      await new Promise<void>((resolve, reject) => {
        const u = new URL(url);
        const req = http.request(
          { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: "GET", headers },
          (res) => {
            res.resume();
            res.on("end", () => (res.statusCode && res.statusCode < 500 ? resolve() : reject(new Error(String(res.statusCode)))));
          },
        );
        req.on("error", reject);
        req.end();
      });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  throw new Error(`Server failed to become ready at ${url}`);
}

async function measureRssMB(pid: number): Promise<number> {
  const { stdout } = await execFileAsync("ps", ["-o", "rss=", "-p", String(pid)]);
  const kb = parseInt(stdout.trim(), 10) || 0;
  return Math.round((kb / 1024) * 10) / 10;
}

async function measureDirMB(dirPath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync("du", ["-sk", dirPath]);
    const kb = parseInt(stdout.trim().split(/\s+/)[0], 10) || 0;
    return Math.round((kb / 1024) * 100) / 100;
  } catch {
    return 0;
  }
}

async function stopChild(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null) return;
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

async function runBenchmarkForTarget(target: BenchTargetConfig): Promise<TargetBenchReport> {
  console.log(`\n=== Benchmarking ${target.name} (${target.version}) [${target.storageMode}] at ${target.baseUrl} ===`);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 256, maxFreeSockets: 128 });
  const tmpWork = await fsp.mkdtemp(path.join(os.tmpdir(), `bench-work-${target.id}-`));
  const gitBaseUrl = target.gitAuthUrlPrefix ?? target.baseUrl;

  try {
    // ------------------------------------------------------------------
    // W1: Single-Repo Small Push Throughput (ForgeMark-style)
    // ------------------------------------------------------------------
    const w1Repo = "w1-single";
    await target.ensureRepo(w1Repo);
    const baseInit = buildSingleFileCommitPack({
      filename: "README.md",
      content: Buffer.from("root\n"),
      parentHex: null,
      message: "root",
      timestamp: 1700000000,
    });
    await pushSmartHttp(agent, target, w1Repo, "refs/heads/main", ZERO_OID_HEX, baseInit.commitHex, baseInit.packBytes);

    let warmTip = baseInit.commitHex;
    for (let i = 0; i < 10; i++) {
      const p = buildSingleFileCommitPack({
        filename: "warm.txt",
        content: Buffer.from(`warm ${i}\n`),
        parentHex: warmTip,
        message: `warm ${i}`,
        timestamp: 1700000100 + i,
      });
      await pushSmartHttp(agent, target, w1Repo, "refs/heads/main", warmTip, p.commitHex, p.packBytes);
      warmTip = p.commitHex;
    }

    const w1Results: Record<string, LatencyStats> = {};
    const workerTipById = new Map<number, string>();
    const concurrencies = [1, 8, 32];
    const windowMs = 4500;

    for (const conc of concurrencies) {
      const latencies: number[] = [];
      let errors = 0;
      const tStart = performance.now();
      const deadline = tStart + windowMs;

      await Promise.all(
        Array.from({ length: conc }, async (_, wid) => {
          const refName = `refs/forgemark/w${wid}`;
          let prevOid = workerTipById.get(wid) ?? ZERO_OID_HEX;
          let seq = 0;
          while (performance.now() < deadline) {
            const p = buildSingleFileCommitPack({
              filename: `w${wid}.txt`,
              content: Buffer.from(`worker=${wid} conc=${conc} seq=${seq++} r=${Math.random()}\n`),
              parentHex: prevOid === ZERO_OID_HEX ? warmTip : prevOid,
              message: `w${wid} c${seq}`,
              timestamp: 1700001000 + seq,
            });
            try {
              const dt = await pushSmartHttp(agent, target, w1Repo, refName, prevOid, p.commitHex, p.packBytes);
              latencies.push(dt);
              prevOid = p.commitHex;
            } catch {
              errors++;
            }
          }
          workerTipById.set(wid, prevOid);
        }),
      );

      const elapsed = performance.now() - tStart;
      const stats = summarize(latencies, errors, elapsed);
      w1Results[`C=${conc}`] = stats;
      console.log(
        `  W1 Single-Repo Small Push C=${conc}: ${stats.opsPerSec} pushes/s, p50=${stats.p50Ms}ms, p99=${stats.p99Ms}ms, errors=${stats.errors} (${stats.errorRatePct}%)`,
      );
    }

    // ------------------------------------------------------------------
    // W2: Multi-Repo AI Agent Fleet (16 independent repos, C=16)
    // ------------------------------------------------------------------
    const fleetCount = 16;
    const fleetTips = new Array<string>(fleetCount).fill(ZERO_OID_HEX);
    for (let idx = 0; idx < fleetCount; idx++) {
      await target.ensureRepo(`fleet-${idx}`);
    }
    await Promise.all(
      Array.from({ length: fleetCount }, async (_, idx) => {
        const p = buildSingleFileCommitPack({
          filename: "seed.txt",
          content: Buffer.from(`fleet-${idx}\n`),
          parentHex: null,
          message: "seed",
          timestamp: 1700000000,
        });
        await pushSmartHttp(agent, target, `fleet-${idx}`, "refs/heads/main", ZERO_OID_HEX, p.commitHex, p.packBytes);
        fleetTips[idx] = p.commitHex;
      }),
    );

    const w2Latencies: number[] = [];
    let w2Errors = 0;
    const w2Start = performance.now();
    const w2Deadline = w2Start + 4500;
    await Promise.all(
      Array.from({ length: fleetCount }, async (_, idx) => {
        const repoId = `fleet-${idx}`;
        let prev = fleetTips[idx];
        let seq = 1;
        while (performance.now() < w2Deadline) {
          const p = buildSingleFileCommitPack({
            filename: "agent.txt",
            content: Buffer.from(`fleet=${idx} step=${seq++}\n`),
            parentHex: prev,
            message: `step ${seq}`,
            timestamp: 1700002000 + seq,
          });
          try {
            const dt = await pushSmartHttp(agent, target, repoId, "refs/heads/main", prev, p.commitHex, p.packBytes);
            w2Latencies.push(dt);
            prev = p.commitHex;
          } catch {
            w2Errors++;
          }
        }
      }),
    );
    const w2Stats = summarize(w2Latencies, w2Errors, performance.now() - w2Start);
    console.log(
      `  W2 Multi-Repo Fleet (16 repos, C=16): ${w2Stats.opsPerSec} pushes/s, p50=${w2Stats.p50Ms}ms, p99=${w2Stats.p99Ms}ms, errors=${w2Stats.errors} (${w2Stats.errorRatePct}%)`,
    );

    // ------------------------------------------------------------------
    // W3: Large Push (256 KB uncompressible payload per push, C=1 & C=8)
    // ------------------------------------------------------------------
    const w3Repo = "w3-large";
    await target.ensureRepo(w3Repo);
    const largeSeed = buildSingleFileCommitPack({
      filename: "init.txt",
      content: Buffer.from("large-init\n"),
      parentHex: null,
      message: "init",
      timestamp: 1700000000,
    });
    await pushSmartHttp(agent, target, w3Repo, "refs/heads/main", ZERO_OID_HEX, largeSeed.commitHex, largeSeed.packBytes);

    const w3Results: Record<string, LatencyStats> = {};
    for (const conc of [1, 8]) {
      const pushesPerWorker = conc === 1 ? 40 : 15; // 40 for C=1, 120 for C=8
      const workerChains: Array<Array<{ prev: string; commitHex: string; packBytes: Uint8Array }>> = [];
      for (let wid = 0; wid < conc; wid++) {
        const chain: Array<{ prev: string; commitHex: string; packBytes: Uint8Array }> = [];
        let prev = ZERO_OID_HEX;
        for (let seq = 0; seq < pushesPerWorker; seq++) {
          const p = buildSingleFileCommitPack({
            filename: `blob_${conc}_${wid}_${seq}.bin`,
            content: crypto.randomBytes(256 * 1024),
            parentHex: prev === ZERO_OID_HEX ? largeSeed.commitHex : prev,
            message: `large ${conc} ${wid} ${seq}`,
            timestamp: 1700004000 + seq,
          });
          chain.push({ prev, commitHex: p.commitHex, packBytes: p.packBytes });
          prev = p.commitHex;
        }
        workerChains.push(chain);
      }

      const warmPack = buildSingleFileCommitPack({
        filename: `warm_${conc}.bin`,
        content: crypto.randomBytes(256 * 1024),
        parentHex: largeSeed.commitHex,
        message: `warm ${conc}`,
        timestamp: 1700003999,
      });
      await pushSmartHttp(agent, target, w3Repo, `refs/large/warm_${conc}`, ZERO_OID_HEX, warmPack.commitHex, warmPack.packBytes);

      const latencies: number[] = [];
      let totalBytes = 0;
      let errors = 0;
      const t0 = performance.now();
      await Promise.all(
        workerChains.map(async (chain, wid) => {
          const refName = `refs/large/c${conc}_w${wid}`;
          for (const item of chain) {
            try {
              const dt = await pushSmartHttp(agent, target, w3Repo, refName, item.prev, item.commitHex, item.packBytes);
              latencies.push(dt);
              totalBytes += item.packBytes.byteLength;
            } catch {
              errors++;
            }
          }
        }),
      );
      const st = summarize(latencies, errors, performance.now() - t0, totalBytes);
      w3Results[`C=${conc}`] = st;
      console.log(
        `  W3 Large 256KB Push C=${conc}: ${st.opsPerSec} pushes/s (${st.mbPerSec ?? 0} MB/s), p50=${st.p50Ms}ms, p99=${st.p99Ms}ms, errors=${st.errors}`,
      );
    }

    // ------------------------------------------------------------------
    // W4 & W5: Realistic ~1.5MB Repo Setup for Full Clone & Incremental Fetch
    // ------------------------------------------------------------------
    const readRepoId = "w4-read-repo";
    await target.ensureRepo(readRepoId);
    const seedWorkDir = path.join(tmpWork, "seed-read");
    await fsp.mkdir(seedWorkDir, { recursive: true });
    await gitCmd(["init", "-q", "-b", "main"], seedWorkDir);
    await gitCmd(["config", "user.name", "Bench"], seedWorkDir);
    await gitCmd(["config", "user.email", "bench@local"], seedWorkDir);

    for (let f = 0; f < 60; f++) {
      await fsp.writeFile(path.join(seedWorkDir, `src_${f}.ts`), `export const val_${f} = "${"x".repeat(400)}";\n`);
    }
    await fsp.writeFile(path.join(seedWorkDir, "bundle.bin"), crypto.randomBytes(1500 * 1024));
    await gitCmd(["add", "-A"], seedWorkDir);
    await gitCmd(["commit", "-qm", "base dataset"], seedWorkDir);

    for (let c = 1; c <= 40; c++) {
      await fsp.writeFile(path.join(seedWorkDir, `src_${c % 60}.ts`), `export const val = ${c};\n`);
      await gitCmd(["add", "-A"], seedWorkDir);
      await gitCmd(["commit", "-qm", `commit ${c}`], seedWorkDir);
    }
    const tipCommit = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: seedWorkDir })).stdout.trim();
    const prevCommit = (await execFileAsync("git", ["rev-parse", "HEAD~1"], { cwd: seedWorkDir })).stdout.trim();
    await gitCmd(["push", "-q", `${gitBaseUrl}${target.repoPath(readRepoId)}`, "main"], seedWorkDir);

    const coldClone = await fetchSmartHttpV2(agent, target, readRepoId, [tipCommit], []);
    await fetchSmartHttpV2(agent, target, readRepoId, [tipCommit], []);

    const w4Results: Record<string, LatencyStats & { coldMissMs: number; cacheWipedS3ColdMs?: number }> = {};
    for (const conc of [1, 16]) {
      const latencies: number[] = [];
      let totalBytes = 0;
      let cacheHits = 0;
      let errors = 0;
      const t0 = performance.now();
      const deadline = t0 + 4500;
      await Promise.all(
        Array.from({ length: conc }, async () => {
          while (performance.now() < deadline) {
            try {
              const r = await fetchSmartHttpV2(agent, target, readRepoId, [tipCommit], []);
              latencies.push(r.dtMs);
              totalBytes += r.packBytes;
              if (r.cacheHit) cacheHits++;
            } catch {
              errors++;
            }
          }
        }),
      );
      const st = summarize(latencies, errors, performance.now() - t0, totalBytes, cacheHits);
      w4Results[`C=${conc}`] = { ...st, coldMissMs: Math.round(coldClone.dtMs * 100) / 100 };
      console.log(
        `  W4 Full Clone (~1.5MB) C=${conc}: ${st.opsPerSec} clones/s (${st.mbPerSec ?? 0} MB/s), p50=${st.p50Ms}ms, p99=${st.p99Ms}ms, cold=${w4Results[`C=${conc}`].coldMissMs}ms, cacheHits=${cacheHits}, errors=${st.errors}`,
      );
    }

    if (target.onAfterW4Warm) {
      const wiped = await target.onAfterW4Warm();
      if (wiped) {
        const postWipe = await fetchSmartHttpV2(agent, target, readRepoId, [tipCommit], []);
        w4Results["C=1"].cacheWipedS3ColdMs = Math.round(postWipe.dtMs * 100) / 100;
        console.log(`  W4 Disposable Cache Wiped -> S3 Direct Re-Read: ${w4Results["C=1"].cacheWipedS3ColdMs}ms`);
      }
    }

    // W5: Incremental Fetch (want tip, have tip~1)
    const w5Results: Record<string, LatencyStats> = {};
    for (const conc of [1, 16]) {
      const latencies: number[] = [];
      let errors = 0;
      await fetchSmartHttpV2(agent, target, readRepoId, [tipCommit], [prevCommit]);
      const t0 = performance.now();
      const deadline = t0 + 4000;
      await Promise.all(
        Array.from({ length: conc }, async () => {
          while (performance.now() < deadline) {
            try {
              const r = await fetchSmartHttpV2(agent, target, readRepoId, [tipCommit], [prevCommit]);
              latencies.push(r.dtMs);
            } catch {
              errors++;
            }
          }
        }),
      );
      const st = summarize(latencies, errors, performance.now() - t0);
      w5Results[`C=${conc}`] = st;
      console.log(
        `  W5 Incremental Fetch C=${conc}: ${st.opsPerSec} fetches/s, p50=${st.p50Ms}ms, p99=${st.p99Ms}ms, errors=${st.errors}`,
      );
    }

    // ------------------------------------------------------------------
    // W6: Real `git` CLI End-to-End Median Latency (5 runs each)
    // ------------------------------------------------------------------
    const median = (arr: number[]): number => {
      const s = [...arr].sort((a, b) => a - b);
      return Math.round(s[Math.floor(s.length / 2)] * 10) / 10;
    };

    const pushTimes: number[] = [];
    const cloneTimes: number[] = [];
    const shallowTimes: number[] = [];
    const fetchTimes: number[] = [];

    const cliWork = path.join(tmpWork, "cli-work");
    const remoteGitUrl = `${gitBaseUrl}${target.repoPath(readRepoId)}`;
    await gitCmd(["clone", "-q", "-c", "protocol.version=2", remoteGitUrl, cliWork]);
    await gitCmd(["config", "user.name", "CliBench"], cliWork);
    await gitCmd(["config", "user.email", "cli@local"], cliWork);

    const cliFetchClone = path.join(tmpWork, "cli-fetch");
    await gitCmd(["clone", "-q", "-c", "protocol.version=2", remoteGitUrl, cliFetchClone]);

    for (let i = 0; i < 5; i++) {
      await fsp.writeFile(path.join(cliWork, "cli.txt"), `cli-iter=${i}\n`);
      await gitCmd(["add", "cli.txt"], cliWork);
      await gitCmd(["commit", "-qm", `cli ${i}`], cliWork);
      pushTimes.push(await gitCmd(["push", "-q", "origin", "main"], cliWork));

      fetchTimes.push(await gitCmd(["-c", "protocol.version=2", "fetch", "-q", "origin"], cliFetchClone));

      const fullDir = path.join(tmpWork, `cli-full-${i}`);
      cloneTimes.push(await gitCmd(["-c", "protocol.version=2", "clone", "-q", remoteGitUrl, fullDir]));
      await fsp.rm(fullDir, { recursive: true, force: true });

      const shDir = path.join(tmpWork, `cli-sh-${i}`);
      shallowTimes.push(
        await gitCmd(["-c", "protocol.version=2", "clone", "-q", "--depth", "1", remoteGitUrl, shDir]),
      );
      await fsp.rm(shDir, { recursive: true, force: true });
    }

    const w6 = {
      pushSmallMs: median(pushTimes),
      cloneFullV2Ms: median(cloneTimes),
      cloneShallow1V2Ms: median(shallowTimes),
      fetchIncrementalV2Ms: median(fetchTimes),
    };
    console.log(
      `  W6 Real git CLI medians: push=${w6.pushSmallMs}ms, clone=${w6.cloneFullV2Ms}ms, shallow=${w6.cloneShallow1V2Ms}ms, fetch=${w6.fetchIncrementalV2Ms}ms`,
    );

    const footprint = await target.measureFootprint();
    console.log(
      `  W7 Footprint: RSS=${footprint.rssMB} MB, Disk=${footprint.diskMB} MB${footprint.breakdown ? ` (${JSON.stringify(footprint.breakdown)})` : ""}`,
    );

    return {
      id: target.id,
      target: target.name,
      version: target.version,
      storageMode: target.storageMode,
      w1_singleRepoSmallPush: w1Results,
      w2_multiRepoFleet16SmallPush: w2Stats,
      w3_largePush256KB: w3Results,
      w4_hotFullClone: w4Results,
      w5_incrementalFetch: w5Results,
      w6_gitCliMedianMs: w6,
      w7_footprint: footprint,
    };
  } finally {
    agent.destroy();
    if (target.cleanup) {
      await target.cleanup();
    }
    await fsp.rm(tmpWork, { recursive: true, force: true });
  }
}

async function apiJsonRequest(
  method: string,
  urlStr: string,
  headers: Record<string, string>,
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

async function runGitForAgentsTarget(args: {
  id: string;
  name: string;
  storageMode: string;
  useCache: boolean;
  vgwBin: string;
  benchRoot: string;
}): Promise<TargetBenchReport> {
  const { id, name, storageMode, useCache, vgwBin, benchRoot } = args;
  const runDir = path.join(benchRoot, id);
  const s3Dir = path.join(runDir, "s3");
  const sqliteDir = path.join(runDir, "sqlite");
  const cacheDir = path.join(runDir, "cache");
  const bucket = "git-for-agents-bench";
  await fsp.mkdir(path.join(s3Dir, bucket), { recursive: true });
  await fsp.mkdir(sqliteDir, { recursive: true });
  if (useCache) await fsp.mkdir(cacheDir, { recursive: true });

  const vgwPort = 19010;
  const srvPort = 19787;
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
    // Wait for VersityGW ready
    for (let i = 0; i < 60; i++) {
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
      },
      stdio: "ignore",
    });

    const baseUrl = `http://127.0.0.1:${srvPort}`;
    await waitForHttpReady(`${baseUrl}/healthz`);

    return await runBenchmarkForTarget({
      id,
      name,
      version: "ts-node22-v1.0.0",
      storageMode,
      baseUrl,
      repoPath: (r) => `/${r}.git`,
      ensureRepo: async () => {},
      onAfterW4Warm: useCache
        ? async () => {
            await fsp.rm(cacheDir, { recursive: true, force: true });
            return { cacheWipedS3ColdMs: 0 };
          }
        : undefined,
      measureFootprint: async () => {
        const srvRss = srvProc?.pid ? await measureRssMB(srvProc.pid) : 0;
        const vgwRss = vgwProc.pid ? await measureRssMB(vgwProc.pid) : 0;
        const dbMB = await measureDirMB(path.join(sqliteDir, "db"));
        const s3MB = await measureDirMB(s3Dir);
        const cacheMB = useCache ? await measureDirMB(cacheDir) : 0;
        return {
          rssMB: Math.round(srvRss * 10) / 10,
          diskMB: Math.round((dbMB + s3MB + cacheMB) * 100) / 100,
          breakdown: {
            sqliteMB: dbMB,
            s3BucketMB: s3MB,
            disposableCacheMB: cacheMB,
            versitygwRssMB: vgwRss,
          },
        };
      },
      cleanup: async () => {
        if (srvProc) await stopChild(srvProc);
        await stopChild(vgwProc);
      },
    });
  } finally {
    if (srvProc) await stopChild(srvProc);
    await stopChild(vgwProc);
  }
}

async function runEnrouteTarget(enrouteBin: string, benchRoot: string): Promise<TargetBenchReport> {
  const dataDir = path.join(benchRoot, "enroute-data");
  await fsp.mkdir(dataDir, { recursive: true });
  const { stdout: verOut } = await execFileAsync(enrouteBin, ["--version"]);
  const proc = spawn(enrouteBin, ["dev", "--port-base", "19880", "--host", "127.0.0.1", "--dir", dataDir], {
    stdio: "ignore",
  });
  const baseUrl = "http://127.0.0.1:19880";
  try {
    await waitForHttpReady(`${baseUrl}/warmup-probe.git/info/refs?service=git-receive-pack`);
    return await runBenchmarkForTarget({
      id: "enroute",
      name: "enroute",
      version: verOut.trim(),
      storageMode: "enroute dev (Rust local ledger + layer store)",
      baseUrl,
      repoPath: (r) => `/${r}.git`,
      ensureRepo: async () => {},
      measureFootprint: async () => ({
        rssMB: proc.pid ? await measureRssMB(proc.pid) : 0,
        diskMB: await measureDirMB(dataDir),
      }),
      cleanup: async () => stopChild(proc),
    });
  } finally {
    await stopChild(proc);
  }
}

async function runGiteaTarget(giteaBin: string, benchRoot: string): Promise<TargetBenchReport> {
  const workDir = path.join(benchRoot, "gitea-work");
  await fsp.mkdir(path.join(workDir, "data"), { recursive: true });
  await fsp.mkdir(path.join(workDir, "repos"), { recursive: true });
  await fsp.mkdir(path.join(workDir, "custom", "conf"), { recursive: true });

  const confPath = path.join(workDir, "custom", "conf", "app.ini");
  const port = 19300;
  const user = "bench";
  const pass = "BenchPassword123!";
  const appIni = `APP_NAME = GiteaBench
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
  await execFileAsync(giteaBin, ["migrate", "-c", confPath], { env });
  await execFileAsync(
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
    { env },
  );

  const { stdout: verOut } = await execFileAsync(giteaBin, ["--version"]);
  const proc = spawn(giteaBin, ["web", "-c", confPath], { env, stdio: "ignore" });
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeader = `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;

  try {
    await waitForHttpReady(`${baseUrl}/api/v1/version`);
    const created = new Set<string>();
    return await runBenchmarkForTarget({
      id: "gitea",
      name: "gitea",
      version: verOut.trim().split("\n")[0],
      storageMode: "Go + SQLite + bare git repositories",
      baseUrl,
      authHeader,
      gitAuthUrlPrefix: `http://${user}:${encodeURIComponent(pass)}@127.0.0.1:${port}`,
      repoPath: (r) => `/${user}/${r}.git`,
      ensureRepo: async (repoId) => {
        if (created.has(repoId)) return;
        const res = await apiJsonRequest("POST", `${baseUrl}/api/v1/user/repos`, { authorization: authHeader }, {
          name: repoId,
          auto_init: false,
          private: false,
        });
        if (res.status >= 400 && res.status !== 409) {
          throw new Error(`Gitea create repo ${repoId} failed (${res.status}): ${res.body}`);
        }
        created.add(repoId);
      },
      measureFootprint: async () => ({
        rssMB: proc.pid ? await measureRssMB(proc.pid) : 0,
        diskMB: await measureDirMB(workDir),
      }),
      cleanup: async () => stopChild(proc),
    });
  } finally {
    await stopChild(proc);
  }
}

async function runGitLabTarget(): Promise<TargetBenchReport> {
  const baseUrl = process.env.GITLAB_URL ?? "http://127.0.0.1:19400";
  const user = "root";
  const pat = process.env.GITLAB_PAT ?? "glpat-benchtoken123456";
  const authHeader = `Basic ${Buffer.from(`${user}:${pat}`).toString("base64")}`;

  await waitForHttpReady(`${baseUrl}/api/v4/version`, { "PRIVATE-TOKEN": pat });
  const verRes = await apiJsonRequest("GET", `${baseUrl}/api/v4/version`, { "PRIVATE-TOKEN": pat });
  let verLabel = "GitLab CE";
  try {
    const parsed = JSON.parse(verRes.body) as { version?: string };
    if (parsed.version) verLabel = `gitlab-ce ${parsed.version}`;
  } catch {
    // ignore
  }

  const created = new Set<string>();
  return runBenchmarkForTarget({
    id: "gitlab",
    name: "gitlab-ce",
    version: verLabel,
    storageMode: "Omnibus (Gitaly + Rails/Puma + PostgreSQL + Redis, Colima arm64)",
    baseUrl,
    authHeader,
    gitAuthUrlPrefix: `http://${user}:${pat}@127.0.0.1:19400`,
    repoPath: (r) => `/root/${r}.git`,
    ensureRepo: async (repoId) => {
      if (created.has(repoId)) return;
      const res = await apiJsonRequest(
        "POST",
        `${baseUrl}/api/v4/projects`,
        { "PRIVATE-TOKEN": pat },
        { name: repoId, path: repoId, visibility: "public", initialize_with_readme: false },
      );
      if (res.status >= 400 && !res.body.includes("has already been taken")) {
        throw new Error(`GitLab create project ${repoId} failed (${res.status}): ${res.body}`);
      }
      created.add(repoId);
    },
    measureFootprint: async () => {
      let rssMB = 0;
      let diskMB = 0;
      const dockerEnv = {
        ...process.env,
        DOCKER_HOST: process.env.DOCKER_HOST ?? `unix://${path.join(os.homedir(), ".colima/default/docker.sock")}`,
      };
      try {
        const { stdout: memOut } = await execFileAsync(
          "docker",
          ["stats", "--no-stream", "--format", "{{.MemUsage}}", "gitlab-bench"],
          { env: dockerEnv },
        );
        const m = memOut.trim().match(/^([\d.]+)\s*(GiB|MiB|GB|MB)/i);
        if (m) {
          const val = parseFloat(m[1]);
          const unit = m[2].toLowerCase();
          rssMB = Math.round((unit.startsWith("g") ? val * 1024 : val) * 10) / 10;
        }
        const { stdout: duOut } = await execFileAsync(
          "docker",
          ["exec", "gitlab-bench", "du", "-sk", "/var/opt/gitlab/git-data"],
          { env: dockerEnv },
        );
        const kb = parseInt(duOut.trim().split(/\s+/)[0], 10) || 0;
        diskMB = Math.round((kb / 1024) * 100) / 100;
      } catch {
        // ignore if docker stats unavailable
      }
      return { rssMB, diskMB };
    },
  });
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

  const scratchTools =
    "/Users/weikangzhang/.gemini/antigravity/brain/b957ad21-7628-47d6-924b-4d0992be32dd/scratch/bench-tools";
  const vgwBin =
    process.env.VGW_BIN ??
    path.join(scratchTools, "versitygw/versitygw_v1.12.0_Darwin_arm64/versitygw");
  const giteaBin = process.env.GITEA_BIN ?? path.join(scratchTools, "gitea/gitea");
  const enrouteBin =
    process.env.ENROUTE_BIN ??
    "/Users/weikangzhang/.gemini/antigravity/brain/b957ad21-7628-47d6-924b-4d0992be32dd/scratch/enroute-bin/enroute-0.4.2-aarch64-apple-darwin/enroute";

  const outPath = path.resolve(process.cwd(), "benchmark-report.json");
  let existingTargets: Record<string, TargetBenchReport> = {};
  if (merge) {
    try {
      const prev = JSON.parse(await fsp.readFile(outPath, "utf8")) as {
        targets?: Record<string, TargetBenchReport>;
      };
      if (prev.targets) existingTargets = prev.targets;
    } catch {
      // ignore missing file
    }
  }

  const benchRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "git-for-agents-4way-bench-"));
  try {
    const results: Record<string, TargetBenchReport> = { ...existingTargets };

    if (selected.has("gitlab")) {
      results.gitlabCe = await runGitLabTarget();
    }
    if (selected.has("durable-pure-s3")) {
      results.gitForAgentsPureS3 = await runGitForAgentsTarget({
        id: "durable-pure-s3",
        name: "git-for-agents (Pure SQLite+S3)",
        storageMode: "SQLite WAL + VersityGW S3 (CACHE_DIR=none, zero local cache)",
        useCache: false,
        vgwBin,
        benchRoot,
      });
    }
    if (selected.has("durable-s3-cache")) {
      results.gitForAgentsS3Cached = await runGitForAgentsTarget({
        id: "durable-s3-cache",
        name: "git-for-agents (SQLite+S3+Cache)",
        storageMode: "SQLite WAL + VersityGW S3 + Disposable LRU Disk Cache",
        useCache: true,
        vgwBin,
        benchRoot,
      });
    }
    if (selected.has("enroute")) {
      results.enroute = await runEnrouteTarget(enrouteBin, benchRoot);
    }
    if (selected.has("gitea")) {
      results.giteaCe = await runGiteaTarget(giteaBin, benchRoot);
    }

    const summary = {
      timestamp: new Date().toISOString(),
      machine: {
        platform: process.platform,
        arch: process.arch,
        cpus: os.cpus().length,
        cpuModel: os.cpus()[0]?.model ?? "unknown",
        totalMemGB: Math.round((os.totalmem() / (1024 * 1024 * 1024)) * 10) / 10,
        nodeVersion: process.version,
      },
      targets: results,
    };

    await fsp.writeFile(outPath, JSON.stringify(summary, null, 2) + "\n", "utf8");
    console.log(`\nSaved benchmark report to: ${outPath}`);
  } finally {
    await fsp.rm(benchRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("Benchmark failed:", err);
  process.exit(1);
});
