import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { OBJ_BLOB, OBJ_COMMIT, OBJ_TREE, hashGitObject } from "../git/objects.js";
import { ZERO_OID_HEX, bytesToHex, concatBytes } from "../git/oid.js";
import { encodePackEntryHeader } from "../git/pack-writer.js";
import { DELIM_PKT, FLUSH_PKT, PktLineParser, pktLine } from "../git/pktline.js";

const execFileAsync = promisify(execFile);

export interface ServerTimingSummary {
  colo: string;
  samples: number;
  totalP50Ms: number;
  totalP99Ms: number;
  doP50Ms: number;
  doP99Ms: number;
  parseP50Ms: number;
  r2P50Ms: number;
}

export interface BenchMetricStats {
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
  serverTiming?: ServerTimingSummary;
}

export interface ServerTimingSample {
  colo: string;
  totalMs: number;
  doMs: number;
  parseMs: number;
  r2Ms: number;
}

export interface CfDoTargetReport {
  id: string;
  label: string;
  baseUrl: string;
  isLocalWorkerd: boolean;
  baselinePing: {
    colo: string;
    rttP50Ms: number;
    rttMinMs: number;
    rttMaxMs: number;
  };
  w1_singleRepoSmallPush: {
    results: Record<string, BenchMetricStats>;
    groupCommitMaxBatchSize?: number;
    groupCommitBatches?: number;
  };
  w2_multiRepoFleet: {
    fleet16: BenchMetricStats;
    fleet32: BenchMetricStats;
  };
  w3_largePush256KB: {
    results: Record<string, BenchMetricStats>;
    sqliteDatabaseSizeBytes: number;
    packsExternal: number;
    packsInline: number;
    r2Puts: number;
  };
  w4_hotFullClone: {
    results: Record<string, BenchMetricStats & { coldMissMs: number; coldServerDoMs?: number }>;
    readQueryDeltaOnHotClone: number;
    cloneCacheHitsOnHotClone: number;
  };
  w5_incrementalFetch: Record<string, BenchMetricStats>;
  w6_gitCliMedianMs: {
    pushSmallMs: number;
    cloneFullV2Ms: number;
    cloneShallow1V2Ms: number;
    fetchIncrementalV2Ms: number;
  };
  w7_mediumScaleAndFlush: {
    objectsCount: number;
    packSizeMB: number;
    initialBulkPushMs: number;
    initialBulkServerTotalMs: number;
    initialBulkServerDoMs: number;
    initialBulkServerParseMs: number;
    initialBulkServerR2Ms: number;
    coldCloneMs: number;
    fsckColdOk: boolean;
    sqliteBeforeFlushBytes: number;
    bytesPerObjBeforeFlush: number;
    inlinePushesCount: number;
    autoFlushTriggered: boolean;
    flushOutcome: {
      packsInlineAfterFlush: number;
      packsExternalAfterFlush: number;
      sqliteAfterFlushBytes: number;
      bytesPerObjAfterFlush: number;
    };
    postFlushCloneMs: number;
    fsckPostFlushOk: boolean;
    postFlushIncFetchMs: number;
  };
}

function isLocalUrl(urlStr: string): boolean {
  const u = new URL(urlStr);
  return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
}

function gitEnv(targetUrl: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  };
  if (isLocalUrl(targetUrl)) {
    env.NO_PROXY = "127.0.0.1,localhost";
    env.no_proxy = "127.0.0.1,localhost";
    delete env.HTTP_PROXY;
    delete env.http_proxy;
    delete env.HTTPS_PROXY;
    delete env.https_proxy;
    delete env.ALL_PROXY;
    delete env.all_proxy;
  }
  return env;
}

async function gitCmd(targetUrl: string, args: string[], cwd?: string): Promise<number> {
  const t0 = performance.now();
  const baseArgs = ["-c", "advice.detachedHead=false", "-c", "credential.helper="];
  if (isLocalUrl(targetUrl)) {
    baseArgs.push("-c", "http.proxy=");
  } else {
    baseArgs.push("-c", "http.version=HTTP/1.1");
  }
  await execFileAsync("git", [...baseArgs, ...args], {
    cwd,
    env: gitEnv(targetUrl),
    maxBuffer: 64 * 1024 * 1024,
  });
  return performance.now() - t0;
}

async function gitOut(targetUrl: string, args: string[], cwd?: string): Promise<string> {
  const baseArgs = ["-c", "advice.detachedHead=false", "-c", "credential.helper="];
  if (isLocalUrl(targetUrl)) {
    baseArgs.push("-c", "http.proxy=");
  } else {
    baseArgs.push("-c", "http.version=HTTP/1.1");
  }
  const { stdout } = await execFileAsync("git", [...baseArgs, ...args], {
    cwd,
    env: gitEnv(targetUrl),
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout.trim();
}

function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return Math.round(sorted[idx] * 100) / 100;
}

function summarize(
  latenciesMs: number[],
  errors: number,
  durationMs: number,
  totalBytes = 0,
  cacheHits?: number,
  timings?: ServerTimingSample[],
): BenchMetricStats {
  const sorted = [...latenciesMs].sort((a, b) => a - b);
  const sec = Math.max(durationMs / 1000, 0.001);
  const attempts = sorted.length + errors;
  let serverTiming: ServerTimingSummary | undefined;
  if (timings && timings.length > 0) {
    const totals = timings.map((t) => t.totalMs).sort((a, b) => a - b);
    const dos = timings.map((t) => t.doMs).sort((a, b) => a - b);
    const parses = timings.map((t) => t.parseMs).sort((a, b) => a - b);
    const r2s = timings.map((t) => t.r2Ms).sort((a, b) => a - b);
    serverTiming = {
      colo: timings[0].colo,
      samples: timings.length,
      totalP50Ms: pct(totals, 0.5),
      totalP99Ms: pct(totals, 0.99),
      doP50Ms: pct(dos, 0.5),
      doP99Ms: pct(dos, 0.99),
      parseP50Ms: pct(parses, 0.5),
      r2P50Ms: pct(r2s, 0.5),
    };
  }
  return {
    count: sorted.length,
    errors,
    errorRatePct: attempts > 0 ? Math.round((errors / attempts) * 10000) / 100 : 0,
    durationSec: Math.round(sec * 100) / 100,
    opsPerSec: Math.round((sorted.length / sec) * 10) / 10,
    ...(totalBytes > 0 ? { mbPerSec: Math.round((totalBytes / (1024 * 1024) / sec) * 100) / 100 } : {}),
    p50Ms: pct(sorted, 0.5),
    p95Ms: pct(sorted, 0.95),
    p99Ms: pct(sorted, 0.99),
    minMs: sorted.length ? Math.round(sorted[0] * 100) / 100 : 0,
    maxMs: sorted.length ? Math.round(sorted[sorted.length - 1] * 100) / 100 : 0,
    ...(cacheHits !== undefined ? { cacheHits } : {}),
    ...(serverTiming ? { serverTiming } : {}),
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

function parseReceivePackReportOk(respBody: Uint8Array, expectedRef: string): { ok: boolean; err?: string } {
  const parser = new PktLineParser(respBody);
  const innerChunks: Uint8Array[] = [];
  let sawSideband = false;
  const plainLines: string[] = [];

  for (let tok = parser.read(); tok !== null; tok = parser.read()) {
    if (tok.kind !== "data") continue;
    if (tok.raw.byteLength > 0 && (tok.raw[0] === 1 || tok.raw[0] === 2 || tok.raw[0] === 3)) {
      sawSideband = true;
      if (tok.raw[0] === 1) innerChunks.push(tok.raw.subarray(1));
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
    if (Number.isNaN(len)) return { ok: false, packBytes, err: `Invalid pkt-line hex at ${pos}` };
    pos += 4;
    if (len <= 2) continue;
    const payloadLen = len - 4;
    if (pos + payloadLen > respBody.byteLength) return { ok: false, packBytes, err: "Truncated pkt-line payload" };
    const band = respBody[pos];
    if (band === 1 && payloadLen > 1) {
      if (
        !sawPackHeader &&
        payloadLen >= 5 &&
        respBody[pos + 1] === 0x50 &&
        respBody[pos + 2] === 0x41 &&
        respBody[pos + 3] === 0x43 &&
        respBody[pos + 4] === 0x4b
      ) {
        sawPackHeader = true;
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

function extractServerTiming(headers: Headers): ServerTimingSample {
  return {
    colo: headers.get("x-colo") ?? "UNKNOWN",
    totalMs: parseFloat(headers.get("x-total-ms") ?? "0") || 0,
    doMs: parseFloat(headers.get("x-do-ms") ?? "0") || 0,
    parseMs: parseFloat(headers.get("x-parse-ms") ?? "0") || 0,
    r2Ms: parseFloat(headers.get("x-r2-ms") ?? "0") || 0,
  };
}

async function httpPost(
  urlStr: string,
  body: Uint8Array,
  headers: Record<string, string>,
): Promise<{ status: number; headers: Headers; body: Uint8Array; dtMs: number }> {
  const t0 = performance.now();
  const payload =
    body.buffer instanceof ArrayBuffer
      ? body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
      : new Uint8Array(body);
  const res = await fetch(urlStr, {
    method: "POST",
    headers,
    body: payload,
  });
  const ab = await res.arrayBuffer();
  return {
    status: res.status,
    headers: res.headers,
    body: new Uint8Array(ab),
    dtMs: performance.now() - t0,
  };
}

async function pushSmartHttp(
  baseUrl: string,
  repoId: string,
  refName: string,
  oldOidHex: string,
  newOidHex: string,
  packBytes: Uint8Array,
): Promise<{ dtMs: number; timing: ServerTimingSample }> {
  const cmdLine = `${oldOidHex} ${newOidHex} ${refName}\0report-status side-band-64k ofs-delta agent=bench/1.0\n`;
  const reqBody = concatBytes([pktLine(cmdLine), FLUSH_PKT, packBytes]);
  const res = await httpPost(`${baseUrl}/${repoId}.git/git-receive-pack`, reqBody, {
    "content-type": "application/x-git-receive-pack-request",
  });
  if (res.status !== 200) throw new Error(`HTTP ${res.status} on push to ${repoId}`);
  const parsed = parseReceivePackReportOk(res.body, refName);
  if (!parsed.ok) throw new Error(parsed.err);
  return { dtMs: res.dtMs, timing: extractServerTiming(res.headers) };
}

async function fetchSmartHttpV2(
  baseUrl: string,
  repoId: string,
  wants: string[],
  haves: string[],
): Promise<{ dtMs: number; packBytes: number; cacheHit: boolean; timing: ServerTimingSample }> {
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

  const res = await httpPost(`${baseUrl}/${repoId}.git/git-upload-pack`, concatBytes(lines), {
    "content-type": "application/x-git-upload-pack-request",
    "git-protocol": "version=2",
  });
  if (res.status !== 200) throw new Error(`HTTP ${res.status} on upload-pack v2`);
  const check = verifyUploadPackV2Response(res.body);
  if (!check.ok) throw new Error(check.err);
  return {
    dtMs: res.dtMs,
    packBytes: check.packBytes,
    cacheHit: res.headers.get("x-pack-cache") === "hit",
    timing: extractServerTiming(res.headers),
  };
}

async function getAdminStats(baseUrl: string, repoId: string) {
  const r = await fetch(`${baseUrl}/_admin/repos/${encodeURIComponent(repoId)}/stats`);
  if (!r.ok) throw new Error(`stats HTTP ${r.status}`);
  return r.json() as Promise<{
    refsCount: number;
    packsTotal: number;
    packsInline: number;
    packsExternal: number;
    inlineBytes: number;
    objectsCount: number;
    commitsCount: number;
    sqliteDatabaseSizeBytes: number;
    sqliteBytesPerObj: number;
    readQueryCount: number;
    cloneCacheHits: number;
    cloneCacheMisses: number;
    writeActor: {
      groupCommitBatches: number;
      groupCommitTotalPushes: number;
      groupCommitMaxBatchSize: number;
      flushCommits: number;
      occConflicts: number;
    };
    r2Metrics: {
      puts: number;
      putBytes: number;
    };
  }>;
}

async function destroyRepo(baseUrl: string, repoId: string): Promise<void> {
  await fetch(`${baseUrl}/_admin/repos/${encodeURIComponent(repoId)}/destroy`, { method: "POST" }).catch(() => {});
}

async function benchmarkTarget(opts: {
  id: string;
  label: string;
  baseUrl: string;
  seedDemo?: boolean;
}): Promise<CfDoTargetReport> {
  const baseUrl = opts.baseUrl.replace(/\/+$/, "");
  const isLocal = isLocalUrl(baseUrl);
  const tag = crypto.randomBytes(3).toString("hex");
  const createdRepos: string[] = [];
  const mkRepo = (name: string) => {
    const id = `cfbench-${tag}-${name}`;
    createdRepos.push(id);
    return id;
  };
  const tmpWork = await fsp.mkdtemp(path.join(os.tmpdir(), `cfdo-bench-${opts.id}-`));

  console.log(`\n=== Benchmarking ${opts.label} (${baseUrl}) ===`);

  try {
    // 0. Baseline RTT ping
    const pingLatencies: number[] = [];
    let pingColo = "UNKNOWN";
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const r = await fetch(`${baseUrl}/healthz`);
      const dt = performance.now() - t0;
      const body = (await r.json()) as { colo?: string };
      if (i > 0) pingLatencies.push(dt); // skip 1st cold TCP/TLS handshake
      if (body.colo) pingColo = body.colo;
    }
    const pingSorted = [...pingLatencies].sort((a, b) => a - b);
    const baselinePing = {
      colo: pingColo,
      rttP50Ms: pct(pingSorted, 0.5),
      rttMinMs: Math.round((pingSorted[0] ?? 0) * 100) / 100,
      rttMaxMs: Math.round((pingSorted[pingSorted.length - 1] ?? 0) * 100) / 100,
    };
    console.log(`  Baseline /healthz (colo=${pingColo}): p50=${baselinePing.rttP50Ms}ms, min=${baselinePing.rttMinMs}ms, max=${baselinePing.rttMaxMs}ms`);

    const windowMs = isLocal ? 4500 : 6000;

    // ------------------------------------------------------------------
    // W1: Single-Repo Small Push Throughput (1 DO Actor, C=1/8/32)
    // ------------------------------------------------------------------
    const w1Repo = mkRepo("w1");
    const root1 = buildSingleFileCommitPack({
      filename: "README.md",
      content: Buffer.from("root\n"),
      parentHex: null,
      message: "root",
      timestamp: 1700000000,
    });
    await pushSmartHttp(baseUrl, w1Repo, "refs/heads/main", ZERO_OID_HEX, root1.commitHex, root1.packBytes);
    let warmTip = root1.commitHex;
    for (let i = 0; i < 5; i++) {
      const p = buildSingleFileCommitPack({
        filename: "warm.txt",
        content: Buffer.from(`warm ${i}\n`),
        parentHex: warmTip,
        message: `warm ${i}`,
        timestamp: 1700000010 + i,
      });
      await pushSmartHttp(baseUrl, w1Repo, "refs/heads/main", warmTip, p.commitHex, p.packBytes);
      warmTip = p.commitHex;
    }

    const w1Results: Record<string, BenchMetricStats> = {};
    const workerTips = new Map<number, string>();
    for (const conc of [1, 8, 32]) {
      const lats: number[] = [];
      const timings: ServerTimingSample[] = [];
      let errors = 0;
      const tStart = performance.now();
      const deadline = tStart + windowMs;

      await Promise.all(
        Array.from({ length: conc }, async (_, wid) => {
          const refName = `refs/forgemark/w${wid}`;
          let prev = workerTips.get(wid) ?? ZERO_OID_HEX;
          let seq = 0;
          while (performance.now() < deadline) {
            const p = buildSingleFileCommitPack({
              filename: `w${wid}.txt`,
              content: Buffer.from(`w=${wid} c=${conc} seq=${seq++}\n`),
              parentHex: prev === ZERO_OID_HEX ? warmTip : prev,
              message: `w${wid} ${seq}`,
              timestamp: 1700001000 + seq,
            });
            try {
              const r = await pushSmartHttp(baseUrl, w1Repo, refName, prev, p.commitHex, p.packBytes);
              lats.push(r.dtMs);
              timings.push(r.timing);
              prev = p.commitHex;
            } catch {
              errors++;
            }
          }
          workerTips.set(wid, prev);
        }),
      );

      const st = summarize(lats, errors, performance.now() - tStart, 0, undefined, timings);
      w1Results[`C=${conc}`] = st;
      console.log(
        `  W1 Single DO Push C=${conc}: ${st.opsPerSec}/s, client p50=${st.p50Ms}ms (p99=${st.p99Ms}ms), server p50=${st.serverTiming?.totalP50Ms}ms (do=${st.serverTiming?.doP50Ms}ms), err=${st.errors}`,
      );
    }
    const w1Stats = await getAdminStats(baseUrl, w1Repo);

    // ------------------------------------------------------------------
    // W2: Multi-Repo Agent Fleet (16 & 32 Independent DO Actors)
    // ------------------------------------------------------------------
    const runFleet = async (fleetCount: number, prefix: string): Promise<BenchMetricStats> => {
      const tips = new Array<string>(fleetCount).fill(ZERO_OID_HEX);
      await Promise.all(
        Array.from({ length: fleetCount }, async (_, idx) => {
          const rid = mkRepo(`${prefix}-${idx}`);
          const p = buildSingleFileCommitPack({
            filename: "seed.txt",
            content: Buffer.from(`${prefix}-${idx}\n`),
            parentHex: null,
            message: "seed",
            timestamp: 1700000000,
          });
          await pushSmartHttp(baseUrl, rid, "refs/heads/main", ZERO_OID_HEX, p.commitHex, p.packBytes);
          tips[idx] = p.commitHex;
        }),
      );

      const lats: number[] = [];
      const timings: ServerTimingSample[] = [];
      let errors = 0;
      const t0 = performance.now();
      const deadline = t0 + windowMs;
      await Promise.all(
        Array.from({ length: fleetCount }, async (_, idx) => {
          const rid = `cfbench-${tag}-${prefix}-${idx}`;
          let prev = tips[idx];
          let seq = 1;
          while (performance.now() < deadline) {
            const p = buildSingleFileCommitPack({
              filename: "agent.txt",
              content: Buffer.from(`f=${idx} s=${seq++}\n`),
              parentHex: prev,
              message: `s ${seq}`,
              timestamp: 1700002000 + seq,
            });
            try {
              const r = await pushSmartHttp(baseUrl, rid, "refs/heads/main", prev, p.commitHex, p.packBytes);
              lats.push(r.dtMs);
              timings.push(r.timing);
              prev = p.commitHex;
            } catch {
              errors++;
            }
          }
        }),
      );
      const st = summarize(lats, errors, performance.now() - t0, 0, undefined, timings);
      console.log(
        `  W2 Fleet (${fleetCount} DOs, C=${fleetCount}): ${st.opsPerSec}/s, client p50=${st.p50Ms}ms, server p50=${st.serverTiming?.totalP50Ms}ms (do=${st.serverTiming?.doP50Ms}ms), err=${st.errors}`,
      );
      return st;
    };

    const fleet16 = await runFleet(16, "f16");
    const fleet32 = await runFleet(32, "f32");

    // ------------------------------------------------------------------
    // W3: Large Push (256 KB random payload -> Off-DO direct R2 bypass)
    // ------------------------------------------------------------------
    const w3Repo = mkRepo("w3");
    const w3Init = buildSingleFileCommitPack({
      filename: "init.txt",
      content: Buffer.from("init\n"),
      parentHex: null,
      message: "init",
      timestamp: 1700000000,
    });
    await pushSmartHttp(baseUrl, w3Repo, "refs/heads/main", ZERO_OID_HEX, w3Init.commitHex, w3Init.packBytes);

    const w3Results: Record<string, BenchMetricStats> = {};
    for (const conc of [1, 8]) {
      const perWorker = isLocal ? (conc === 1 ? 30 : 10) : conc === 1 ? 15 : 5;
      const chains: Array<Array<{ prev: string; commitHex: string; packBytes: Uint8Array }>> = [];
      for (let wid = 0; wid < conc; wid++) {
        const chain: Array<{ prev: string; commitHex: string; packBytes: Uint8Array }> = [];
        let prev = ZERO_OID_HEX;
        for (let seq = 0; seq < perWorker; seq++) {
          const p = buildSingleFileCommitPack({
            filename: `b_${conc}_${wid}_${seq}.bin`,
            content: crypto.randomBytes(256 * 1024),
            parentHex: prev === ZERO_OID_HEX ? w3Init.commitHex : prev,
            message: `large ${conc} ${wid} ${seq}`,
            timestamp: 1700003000 + seq,
          });
          chain.push({ prev, commitHex: p.commitHex, packBytes: p.packBytes });
          prev = p.commitHex;
        }
        chains.push(chain);
      }

      const lats: number[] = [];
      const timings: ServerTimingSample[] = [];
      let totalBytes = 0;
      let errors = 0;
      const t0 = performance.now();
      await Promise.all(
        chains.map(async (chain, wid) => {
          const refName = `refs/large/c${conc}_w${wid}`;
          for (const item of chain) {
            try {
              const r = await pushSmartHttp(baseUrl, w3Repo, refName, item.prev, item.commitHex, item.packBytes);
              lats.push(r.dtMs);
              timings.push(r.timing);
              totalBytes += item.packBytes.byteLength;
            } catch {
              errors++;
            }
          }
        }),
      );
      const st = summarize(lats, errors, performance.now() - t0, totalBytes, undefined, timings);
      w3Results[`C=${conc}`] = st;
      console.log(
        `  W3 Large 256KB R2 Bypass C=${conc}: ${st.opsPerSec}/s (${st.mbPerSec} MB/s), client p50=${st.p50Ms}ms, server p50=${st.serverTiming?.totalP50Ms}ms (r2=${st.serverTiming?.r2P50Ms}ms, do=${st.serverTiming?.doP50Ms}ms)`,
      );
    }
    const w3Stats = await getAdminStats(baseUrl, w3Repo);

    // ------------------------------------------------------------------
    // W4 & W5 & W6: ~1.5 MB Repo (Cold Miss -> Hot R2 Stream, Inc Fetch, CLI)
    // ------------------------------------------------------------------
    const readRepo = mkRepo("w4");
    const seedReadDir = path.join(tmpWork, "seed-w4");
    await fsp.mkdir(seedReadDir, { recursive: true });
    await gitCmd(baseUrl, ["init", "-q", "-b", "main"], seedReadDir);
    await gitCmd(baseUrl, ["config", "user.name", "Bench"], seedReadDir);
    await gitCmd(baseUrl, ["config", "user.email", "b@local"], seedReadDir);
    for (let f = 0; f < 60; f++) {
      await fsp.writeFile(path.join(seedReadDir, `src_${f}.ts`), `export const val_${f} = "${"x".repeat(400)}";\n`);
    }
    await fsp.writeFile(path.join(seedReadDir, "bundle.bin"), crypto.randomBytes(1500 * 1024));
    await gitCmd(baseUrl, ["add", "-A"], seedReadDir);
    await gitCmd(baseUrl, ["commit", "-qm", "base dataset"], seedReadDir);
    for (let c = 1; c <= 40; c++) {
      await fsp.writeFile(path.join(seedReadDir, `src_${c % 60}.ts`), `export const val = ${c};\n`);
      await gitCmd(baseUrl, ["add", "-A"], seedReadDir);
      await gitCmd(baseUrl, ["commit", "-qm", `c ${c}`], seedReadDir);
    }
    const tipCommit = await gitOut(baseUrl, ["rev-parse", "HEAD"], seedReadDir);
    const prevCommit = await gitOut(baseUrl, ["rev-parse", "HEAD~1"], seedReadDir);
    await gitCmd(baseUrl, ["push", "-q", `${baseUrl}/${readRepo}.git`, "main"], seedReadDir);

    const coldMiss = await fetchSmartHttpV2(baseUrl, readRepo, [tipCommit], []);
    const statsBeforeHot = await getAdminStats(baseUrl, readRepo);

    const w4Results: Record<string, BenchMetricStats & { coldMissMs: number; coldServerDoMs?: number }> = {};
    for (const conc of [1, 16]) {
      const lats: number[] = [];
      const timings: ServerTimingSample[] = [];
      let totalBytes = 0;
      let cacheHits = 0;
      let errors = 0;
      const t0 = performance.now();
      const deadline = t0 + windowMs;
      await Promise.all(
        Array.from({ length: conc }, async () => {
          while (performance.now() < deadline) {
            try {
              const r = await fetchSmartHttpV2(baseUrl, readRepo, [tipCommit], []);
              lats.push(r.dtMs);
              timings.push(r.timing);
              totalBytes += r.packBytes;
              if (r.cacheHit) cacheHits++;
            } catch {
              errors++;
            }
          }
        }),
      );
      const st = summarize(lats, errors, performance.now() - t0, totalBytes, cacheHits, timings);
      w4Results[`C=${conc}`] = {
        ...st,
        coldMissMs: Math.round(coldMiss.dtMs * 100) / 100,
        coldServerDoMs: Math.round(coldMiss.timing.doMs * 100) / 100,
      };
      console.log(
        `  W4 Full Clone (~1.5MB) C=${conc}: ${st.opsPerSec}/s (${st.mbPerSec} MB/s), client p50=${st.p50Ms}ms, server p50=${st.serverTiming?.totalP50Ms}ms (r2=${st.serverTiming?.r2P50Ms}ms, do=${st.serverTiming?.doP50Ms}ms), cold=${coldMiss.dtMs.toFixed(1)}ms, hits=${cacheHits}`,
      );
    }
    const statsAfterHot = await getAdminStats(baseUrl, readRepo);
    const readQueryDeltaOnHotClone = statsAfterHot.readQueryCount - statsBeforeHot.readQueryCount;
    const cloneCacheHitsOnHotClone = statsAfterHot.cloneCacheHits - statsBeforeHot.cloneCacheHits;

    // W5 Incremental Fetch
    const w5Results: Record<string, BenchMetricStats> = {};
    await fetchSmartHttpV2(baseUrl, readRepo, [tipCommit], [prevCommit]);
    for (const conc of [1, 16]) {
      const lats: number[] = [];
      const timings: ServerTimingSample[] = [];
      let errors = 0;
      const t0 = performance.now();
      const deadline = t0 + (isLocal ? 4000 : 5000);
      await Promise.all(
        Array.from({ length: conc }, async () => {
          while (performance.now() < deadline) {
            try {
              const r = await fetchSmartHttpV2(baseUrl, readRepo, [tipCommit], [prevCommit]);
              lats.push(r.dtMs);
              timings.push(r.timing);
            } catch {
              errors++;
            }
          }
        }),
      );
      const st = summarize(lats, errors, performance.now() - t0, 0, undefined, timings);
      w5Results[`C=${conc}`] = st;
      console.log(
        `  W5 Incremental Fetch C=${conc}: ${st.opsPerSec}/s, client p50=${st.p50Ms}ms, server p50=${st.serverTiming?.totalP50Ms}ms (do=${st.serverTiming?.doP50Ms}ms)`,
      );
    }

    // W6 Real git CLI E2E
    const remoteGitUrl = `${baseUrl}/${readRepo}.git`;
    const cliWork = path.join(tmpWork, "cli-work");
    const cliFetchClone = path.join(tmpWork, "cli-fetch");
    await gitCmd(baseUrl, ["-c", "protocol.version=2", "clone", "-q", remoteGitUrl, cliWork]);
    await gitCmd(baseUrl, ["config", "user.name", "CliBench"], cliWork);
    await gitCmd(baseUrl, ["config", "user.email", "cli@local"], cliWork);
    await gitCmd(baseUrl, ["-c", "protocol.version=2", "clone", "-q", remoteGitUrl, cliFetchClone]);

    const pushTimes: number[] = [];
    const cloneTimes: number[] = [];
    const shallowTimes: number[] = [];
    const fetchTimes: number[] = [];
    for (let i = 0; i < 5; i++) {
      await fsp.writeFile(path.join(cliWork, "cli.txt"), `cli-iter=${i}\n`);
      await gitCmd(baseUrl, ["add", "cli.txt"], cliWork);
      await gitCmd(baseUrl, ["commit", "-qm", `cli ${i}`], cliWork);
      pushTimes.push(await gitCmd(baseUrl, ["push", "-q", "origin", "main"], cliWork));
      fetchTimes.push(await gitCmd(baseUrl, ["-c", "protocol.version=2", "fetch", "-q", "origin"], cliFetchClone));

      const fullDir = path.join(tmpWork, `cli-full-${i}`);
      cloneTimes.push(await gitCmd(baseUrl, ["-c", "protocol.version=2", "clone", "-q", remoteGitUrl, fullDir]));
      await fsp.rm(fullDir, { recursive: true, force: true });

      const shDir = path.join(tmpWork, `cli-sh-${i}`);
      shallowTimes.push(await gitCmd(baseUrl, ["-c", "protocol.version=2", "clone", "-q", "--depth", "1", remoteGitUrl, shDir]));
      await fsp.rm(shDir, { recursive: true, force: true });
    }
    const median1 = (arr: number[]) => {
      const s = [...arr].sort((a, b) => a - b);
      return Math.round(s[Math.floor(s.length / 2)] * 10) / 10;
    };
    const w6 = {
      pushSmallMs: median1(pushTimes),
      cloneFullV2Ms: median1(cloneTimes),
      cloneShallow1V2Ms: median1(shallowTimes),
      fetchIncrementalV2Ms: median1(fetchTimes),
    };
    console.log(
      `  W6 Real git CLI medians: push=${w6.pushSmallMs}ms, clone=${w6.cloneFullV2Ms}ms, shallow1=${w6.cloneShallow1V2Ms}ms, fetch=${w6.fetchIncrementalV2Ms}ms`,
    );

    // ------------------------------------------------------------------
    // W7: Medium Repo (~4.8 MB / ~480 objects) + 40 Inline Pushes & Auto-Flush Slimming
    // ------------------------------------------------------------------
    const w7Repo = mkRepo("w7");
    const w7Work = path.join(tmpWork, "w7-work");
    await fsp.mkdir(w7Work, { recursive: true });
    await gitCmd(baseUrl, ["init", "-q", "-b", "main"], w7Work);
    await gitCmd(baseUrl, ["config", "user.name", "W7"], w7Work);
    await gitCmd(baseUrl, ["config", "user.email", "w7@local"], w7Work);

    for (let d = 0; d < 12; d++) {
      await fsp.mkdir(path.join(w7Work, `pkg_${d}`), { recursive: true });
      for (let f = 0; f < 36; f++) {
        await fsp.writeFile(
          path.join(w7Work, `pkg_${d}`, `mod_${f}.ts`),
          `export const m_${d}_${f} = ${d * 100 + f};\n// ${crypto.createHash("sha256").update(`${d}-${f}`).digest("hex")}\n`,
        );
      }
    }
    await fsp.writeFile(path.join(w7Work, "weights.bin"), crypto.randomBytes(4 * 1024 * 1024));
    await gitCmd(baseUrl, ["add", "-A"], w7Work);
    await gitCmd(baseUrl, ["commit", "-qm", "w7 initial 4.8MB"], w7Work);
    for (let c = 1; c <= 4; c++) {
      await fsp.writeFile(path.join(w7Work, `pkg_0`, `mod_${c}.ts`), `export const m_0_${c} = ${c * 999};\n`);
      await gitCmd(baseUrl, ["add", "-A"], w7Work);
      await gitCmd(baseUrl, ["commit", "-qm", `w7 inc ${c}`], w7Work);
    }

    // Export packfile directly so we capture both client time and exact Server-Timing headers!
    const w7Tip = await gitOut(baseUrl, ["rev-parse", "HEAD"], w7Work);
    const revObjs = await gitOut(baseUrl, ["rev-list", "--objects", "--all"], w7Work);
    const objIds = revObjs.split("\n").map((l) => l.split(" ")[0]);
    const w7PackPath = path.join(tmpWork, "w7.pack");
    const listFile = path.join(tmpWork, "w7-objs.txt");
    await fsp.writeFile(listFile, objIds.join("\n") + "\n");
    await execFileAsync("sh", ["-c", `git pack-objects --stdout < '${listFile}' > '${w7PackPath}'`], {
      cwd: w7Work,
      env: gitEnv(baseUrl),
      maxBuffer: 64 * 1024 * 1024,
    });
    const w7Pack = new Uint8Array(await fsp.readFile(w7PackPath));
    const packSizeMB = Math.round((w7Pack.byteLength / (1024 * 1024)) * 100) / 100;
    const bulkPush = await pushSmartHttp(baseUrl, w7Repo, "refs/heads/main", ZERO_OID_HEX, w7Tip, w7Pack);
    const w7BeforeFlushStats = await getAdminStats(baseUrl, w7Repo);

    const w7ColdDir = path.join(tmpWork, "w7-cold");
    const coldCloneMs = await gitCmd(baseUrl, ["-c", "protocol.version=2", "clone", "-q", `${baseUrl}/${w7Repo}.git`, w7ColdDir]);
    await gitCmd(baseUrl, ["fsck", "--full"], w7ColdDir);

    // Push 40 sequential small commits to trigger auto-flush (>32 inline packs)
    let curW7Tip = w7Tip;
    for (let i = 0; i < 40; i++) {
      const c = buildSingleFileCommitPack({
        filename: "heartbeat.txt",
        content: Buffer.from(`hb=${i}\n`),
        parentHex: curW7Tip,
        message: `hb ${i}`,
        timestamp: 1700010000 + i,
      });
      await pushSmartHttp(baseUrl, w7Repo, "refs/heads/main", curW7Tip, c.commitHex, c.packBytes);
      curW7Tip = c.commitHex;
    }

    let w7AfterStats = await getAdminStats(baseUrl, w7Repo);
    for (let wait = 0; wait < 25 && w7AfterStats.writeActor.flushCommits === 0; wait++) {
      await new Promise((r) => setTimeout(r, 200));
      w7AfterStats = await getAdminStats(baseUrl, w7Repo);
    }
    const autoFlushTriggered = w7AfterStats.writeActor.flushCommits > 0;
    if (w7AfterStats.packsInline > 0) {
      await fetch(`${baseUrl}/_admin/repos/${encodeURIComponent(w7Repo)}/flush`, { method: "POST" });
      w7AfterStats = await getAdminStats(baseUrl, w7Repo);
    }

    const w7PostFlushClone = path.join(tmpWork, "w7-post-flush");
    const postFlushCloneMs = await gitCmd(baseUrl, ["-c", "protocol.version=2", "clone", "-q", `${baseUrl}/${w7Repo}.git`, w7PostFlushClone]);
    await gitCmd(baseUrl, ["fsck", "--full"], w7PostFlushClone);
    const postFlushIncFetchMs = await gitCmd(baseUrl, ["-c", "protocol.version=2", "fetch", "-q", `${baseUrl}/${w7Repo}.git`, "main"], w7ColdDir);

    console.log(
      `  W7 Medium Repo (${w7BeforeFlushStats.objectsCount} objs, ${packSizeMB} MB): bulk=${bulkPush.dtMs.toFixed(1)}ms (srv=${bulkPush.timing.totalMs}ms: parse=${bulkPush.timing.parseMs}, r2=${bulkPush.timing.r2Ms}, do=${bulkPush.timing.doMs}), sqlite=${w7AfterStats.sqliteDatabaseSizeBytes}B (${w7AfterStats.sqliteBytesPerObj} B/obj), flush=${w7AfterStats.writeActor.flushCommits}, postFlushClone=${postFlushCloneMs.toFixed(1)}ms`,
    );

    if (opts.seedDemo) {
      const demoPush = buildSingleFileCommitPack({
        filename: "README.md",
        content: Buffer.from("# Git for Agents on Cloudflare DO + SQLite + R2\n"),
        parentHex: null,
        message: "seed demo repo",
        timestamp: 1700000000,
      });
      await pushSmartHttp(baseUrl, "demo", "refs/heads/main", ZERO_OID_HEX, demoPush.commitHex, demoPush.packBytes).catch(() => {});
    }

    return {
      id: opts.id,
      label: opts.label,
      baseUrl,
      isLocalWorkerd: isLocal,
      baselinePing,
      w1_singleRepoSmallPush: {
        results: w1Results,
        groupCommitMaxBatchSize: w1Stats.writeActor.groupCommitMaxBatchSize,
        groupCommitBatches: w1Stats.writeActor.groupCommitBatches,
      },
      w2_multiRepoFleet: { fleet16, fleet32 },
      w3_largePush256KB: {
        results: w3Results,
        sqliteDatabaseSizeBytes: w3Stats.sqliteDatabaseSizeBytes,
        packsExternal: w3Stats.packsExternal,
        packsInline: w3Stats.packsInline,
        r2Puts: w3Stats.r2Metrics.puts,
      },
      w4_hotFullClone: {
        results: w4Results,
        readQueryDeltaOnHotClone,
        cloneCacheHitsOnHotClone,
      },
      w5_incrementalFetch: w5Results,
      w6_gitCliMedianMs: w6,
      w7_mediumScaleAndFlush: {
        objectsCount: w7AfterStats.objectsCount,
        packSizeMB,
        initialBulkPushMs: Math.round(bulkPush.dtMs * 10) / 10,
        initialBulkServerTotalMs: bulkPush.timing.totalMs,
        initialBulkServerDoMs: bulkPush.timing.doMs,
        initialBulkServerParseMs: bulkPush.timing.parseMs,
        initialBulkServerR2Ms: bulkPush.timing.r2Ms,
        coldCloneMs: Math.round(coldCloneMs * 10) / 10,
        fsckColdOk: true,
        sqliteBeforeFlushBytes: w7BeforeFlushStats.sqliteDatabaseSizeBytes,
        bytesPerObjBeforeFlush: w7BeforeFlushStats.sqliteBytesPerObj,
        inlinePushesCount: 40,
        autoFlushTriggered,
        flushOutcome: {
          packsInlineAfterFlush: w7AfterStats.packsInline,
          packsExternalAfterFlush: w7AfterStats.packsExternal,
          sqliteAfterFlushBytes: w7AfterStats.sqliteDatabaseSizeBytes,
          bytesPerObjAfterFlush: w7AfterStats.sqliteBytesPerObj,
        },
        postFlushCloneMs: Math.round(postFlushCloneMs * 10) / 10,
        fsckPostFlushOk: true,
        postFlushIncFetchMs: Math.round(postFlushIncFetchMs * 10) / 10,
      },
    };
  } finally {
    await Promise.all(createdRepos.map((id) => destroyRepo(baseUrl, id)));
    await fsp.rm(tmpWork, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const localUrl = process.env.LOCAL_WORKERD_URL;
  const edgeUrl = process.env.EDGE_WORKERS_URL;
  if (!localUrl && !edgeUrl) {
    throw new Error("Set LOCAL_WORKERD_URL and/or EDGE_WORKERS_URL");
  }

  const outPath = path.resolve(process.cwd(), "cf-do-report.json");
  let existing: { timestamp?: string; targets?: Record<string, CfDoTargetReport> } = {};
  try {
    existing = JSON.parse(await fsp.readFile(outPath, "utf8")) as typeof existing;
  } catch {
    existing = {};
  }

  const targets: Record<string, CfDoTargetReport> = { ...(existing.targets ?? {}) };

  if (localUrl) {
    targets.localWorkerd = await benchmarkTarget({
      id: "cf-do-local-workerd",
      label: "Cloudflare DO+SQLite+R2 (Local workerd)",
      baseUrl: localUrl,
    });
  }

  if (edgeUrl) {
    targets.liveEdge = await benchmarkTarget({
      id: "cf-do-live-edge",
      label: "Cloudflare DO+SQLite+R2 (Global Edge)",
      baseUrl: edgeUrl,
      seedDemo: true,
    });
  }

  const report = {
    timestamp: new Date().toISOString(),
    machine: {
      platform: os.platform(),
      arch: os.arch(),
      cpus: os.cpus().length,
      cpuModel: os.cpus()[0]?.model ?? "unknown",
      totalMemGB: Math.round((os.totalmem() / (1024 * 1024 * 1024)) * 10) / 10,
      nodeVersion: process.version,
    },
    targets,
  };

  await fsp.writeFile(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(`\nSaved Cloudflare DO benchmark report to ${outPath}`);
}

main().catch((err) => {
  console.error("CF-DO benchmark failed:", err);
  process.exit(1);
});
