import assert from "node:assert/strict";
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
import { FLUSH_PKT, PktLineParser, pktLine } from "../git/pktline.js";

const execFileAsync = promisify(execFile);

interface StatsPayload {
  repoId: string;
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
    gets: number;
    getBytes: number;
    getRanges: number;
    rangeBytes: number;
    deletes: number;
    streamHits: number;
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

async function gitExec(
  targetUrl: string,
  args: string[],
  opts: { cwd?: string; protocolVersion?: 1 | 2 } = {},
): Promise<{ stdout: string; stderr: string }> {
  const finalArgs = ["-c", "advice.detachedHead=false", "-c", "credential.helper="];
  if (isLocalUrl(targetUrl)) {
    finalArgs.push("-c", "http.proxy=");
  }
  if (opts.protocolVersion) {
    finalArgs.push("-c", `protocol.version=${opts.protocolVersion}`);
  }
  finalArgs.push(...args);
  return execFileAsync("git", finalArgs, {
    cwd: opts.cwd,
    env: gitEnv(targetUrl),
    maxBuffer: 64 * 1024 * 1024,
  });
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

function buildSingleCommitPack(args: {
  filename: string;
  content: Uint8Array;
  parentHex: string | null;
  message: string;
  ts: number;
}): { commitHex: string; packBytes: Uint8Array } {
  const blobOid = hashGitObject(OBJ_BLOB, args.content);
  const tree = concatBytes([Buffer.from(`100644 ${args.filename}\0`), blobOid]);
  const treeOid = hashGitObject(OBJ_TREE, tree);
  const parentLine = args.parentHex ? `parent ${args.parentHex}\n` : "";
  const commitBody = Buffer.from(
    `tree ${bytesToHex(treeOid)}\n${parentLine}author Verify <v@local> ${args.ts} +0000\ncommitter Verify <v@local> ${args.ts} +0000\n\n${args.message}\n`,
  );
  const commitOid = hashGitObject(OBJ_COMMIT, commitBody);
  const packBytes = buildPack([
    { type: OBJ_COMMIT, body: commitBody },
    { type: OBJ_TREE, body: tree },
    { type: OBJ_BLOB, body: args.content },
  ]);
  return { commitHex: bytesToHex(commitOid), packBytes };
}

function parseReceivePackReport(respBody: Uint8Array): { unpack: string; refs: Array<{ refName: string; ok: boolean; reason?: string }> } {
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

  const unpack = lines.find((l) => l.startsWith("unpack ")) ?? "";
  const refs: Array<{ refName: string; ok: boolean; reason?: string }> = [];
  for (const l of lines) {
    if (l.startsWith("ok ")) {
      refs.push({ refName: l.slice(3), ok: true });
    } else if (l.startsWith("ng ")) {
      const rest = l.slice(3);
      const sp = rest.indexOf(" ");
      refs.push({
        refName: sp >= 0 ? rest.slice(0, sp) : rest,
        ok: false,
        reason: sp >= 0 ? rest.slice(sp + 1) : undefined,
      });
    }
  }
  return { unpack, refs };
}

async function httpReq(
  urlStr: string,
  init: { method?: string; headers?: Record<string, string>; body?: Uint8Array } = {},
): Promise<{ status: number; headers: Headers; body: Uint8Array }> {
  const res = await fetch(urlStr, {
    method: init.method ?? "GET",
    headers: init.headers,
    body: init.body
      ? init.body.buffer instanceof ArrayBuffer
        ? init.body.buffer.slice(init.body.byteOffset, init.body.byteOffset + init.body.byteLength)
        : new Uint8Array(init.body)
      : undefined,
  });
  const ab = await res.arrayBuffer();
  return { status: res.status, headers: res.headers, body: new Uint8Array(ab) };
}

async function getStats(baseUrl: string, repoId: string): Promise<StatsPayload> {
  const res = await httpReq(`${baseUrl}/_admin/repos/${encodeURIComponent(repoId)}/stats`);
  assert.equal(res.status, 200);
  return JSON.parse(new TextDecoder().decode(res.body)) as StatsPayload;
}

async function destroyRepo(baseUrl: string, repoId: string): Promise<void> {
  await httpReq(`${baseUrl}/_admin/repos/${encodeURIComponent(repoId)}/destroy`, { method: "POST" }).catch(() => {});
}

async function main(): Promise<void> {
  const targetUrl = (process.env.TARGET_URL ?? "http://127.0.0.1:18787").replace(/\/+$/, "");
  const runTag = crypto.randomBytes(3).toString("hex");
  const createdRepos: string[] = [];
  const mkRepo = (name: string) => {
    const id = `verify-${runTag}-${name}`;
    createdRepos.push(id);
    return id;
  };

  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), `cfdo-verify-${runTag}-`));
  const passedChecks: string[] = [];
  const pass = (name: string, detail: string) => {
    passedChecks.push(name);
    console.log(`  [PASS] ${name}: ${detail}`);
  };

  try {
    console.log(`=== Cloudflare DO Git for Agents Verification against ${targetUrl} ===`);
    const health = await httpReq(`${targetUrl}/healthz`);
    assert.equal(health.status, 200);
    const healthJson = JSON.parse(new TextDecoder().decode(health.body)) as { ok: boolean; colo: string };
    assert.equal(healthJson.ok, true);
    console.log(`  Healthz OK (colo=${healthJson.colo})`);

    // T1 & T8: Small push <=64KB inline SQLite + non-main HEAD correction (`master`) + v1/v2 clone + fsck
    const repoMaster = mkRepo("master");
    const repoMasterUrl = `${targetUrl}/${repoMaster}.git`;
    const w1 = path.join(tmpRoot, "w1");
    await fsp.mkdir(w1, { recursive: true });
    await gitExec(targetUrl, ["init", "-q", "-b", "master"], { cwd: w1 });
    await gitExec(targetUrl, ["config", "user.name", "Verify"], { cwd: w1 });
    await gitExec(targetUrl, ["config", "user.email", "v@local"], { cwd: w1 });
    await fsp.writeFile(path.join(w1, "hello.txt"), "hello cf-do\n");
    await gitExec(targetUrl, ["add", "-A"], { cwd: w1 });
    await gitExec(targetUrl, ["commit", "-qm", "init master"], { cwd: w1 });
    await gitExec(targetUrl, ["push", "-q", repoMasterUrl, "master"], { cwd: w1 });

    const s1 = await getStats(targetUrl, repoMaster);
    assert.equal(s1.packsInline, 1);
    assert.equal(s1.packsExternal, 0);
    assert.equal(s1.r2Metrics.puts, 0, "Small push <=64KB must do 0 R2 PUTs");
    pass("T1_small_inline_zero_r2", `packsInline=${s1.packsInline}, r2Puts=${s1.r2Metrics.puts}`);

    const cV1 = path.join(tmpRoot, "clone-v1");
    await gitExec(targetUrl, ["clone", "-q", repoMasterUrl, cV1], { protocolVersion: 1 });
    await gitExec(targetUrl, ["fsck", "--full"], { cwd: cV1 });
    const branchV1 = (await gitExec(targetUrl, ["symbolic-ref", "--short", "HEAD"], { cwd: cV1 })).stdout.trim();
    assert.equal(branchV1, "master");

    const cV2 = path.join(tmpRoot, "clone-v2");
    await gitExec(targetUrl, ["clone", "-q", repoMasterUrl, cV2], { protocolVersion: 2 });
    await gitExec(targetUrl, ["fsck", "--full"], { cwd: cV2 });
    const branchV2 = (await gitExec(targetUrl, ["symbolic-ref", "--short", "HEAD"], { cwd: cV2 })).stdout.trim();
    assert.equal(branchV2, "master");
    pass("T8_head_and_v1_v2_clone", `HEAD auto-corrected to ${branchV2}, v1 & v2 fsck clean`);

    // T8b: Annotated tag peel + include-tag
    await gitExec(targetUrl, ["tag", "-a", "v1.0.0", "-m", "release v1.0.0"], { cwd: w1 });
    await gitExec(targetUrl, ["push", "-q", repoMasterUrl, "v1.0.0"], { cwd: w1 });
    const cTag = path.join(tmpRoot, "clone-tag");
    await gitExec(targetUrl, ["clone", "-q", repoMasterUrl, cTag], { protocolVersion: 2 });
    const tagTarget = (await gitExec(targetUrl, ["rev-parse", "v1.0.0^{commit}"], { cwd: cTag })).stdout.trim();
    const tagOid = (await gitExec(targetUrl, ["rev-parse", "refs/tags/v1.0.0"], { cwd: w1 })).stdout.trim();
    const headHash = (await gitExec(targetUrl, ["rev-parse", "HEAD"], { cwd: w1 })).stdout.trim();
    assert.equal(tagTarget, headHash);
    pass("T8b_annotated_tag_peel", `tag v1.0.0 peeled to ${tagTarget.slice(0, 8)}`);

    // T2: Large push >64KB bypasses SQLite straight to R2 + keeps sqlite slim
    const textPatchable = Array.from({ length: 2200 }, (_, i) =>
      `row_${String(i).padStart(4, "0")}_${crypto.createHash("md5").update(String(i)).digest("hex")}\n`,
    ).join("");
    await fsp.writeFile(path.join(w1, "big.bin"), crypto.randomBytes(256 * 1024));
    await fsp.writeFile(path.join(w1, "patchable.txt"), textPatchable);
    await gitExec(targetUrl, ["add", "-A"], { cwd: w1 });
    await gitExec(targetUrl, ["commit", "-qm", "large blob commit"], { cwd: w1 });
    await gitExec(targetUrl, ["push", "-q", repoMasterUrl, "master"], { cwd: w1 });

    const s2 = await getStats(targetUrl, repoMaster);
    assert.equal(s2.packsExternal, 1, "Large >64KB pack must land in R2 (packsExternal=1)");
    assert.ok(s2.inlineBytes < 10_000, `SQLite inline bytes stayed tiny (${s2.inlineBytes} B)`);
    pass("T2_large_r2_bypass", `packsExternal=${s2.packsExternal}, sqliteSize=${s2.sqliteDatabaseSizeBytes}B`);

    // T3: Thin-pack delta push (edit 1 line in patchable.txt)
    await fsp.writeFile(
      path.join(w1, "patchable.txt"),
      textPatchable.replace("row_1200_", "row_1200_EDITED_"),
    );
    await gitExec(targetUrl, ["add", "patchable.txt"], { cwd: w1 });
    await gitExec(targetUrl, ["commit", "-qm", "thin edit"], { cwd: w1 });
    await gitExec(targetUrl, ["push", "-q", repoMasterUrl, "master"], { cwd: w1 });

    const cThin = path.join(tmpRoot, "clone-thin");
    await gitExec(targetUrl, ["clone", "-q", repoMasterUrl, cThin], { protocolVersion: 2 });
    await gitExec(targetUrl, ["fsck", "--full"], { cwd: cThin });
    const thinContent = await fsp.readFile(path.join(cThin, "patchable.txt"), "utf8");
    assert.ok(thinContent.includes("row_1200_EDITED_"));
    pass("T3_thin_pack_delta", `thin-pack delta accepted, cloned, and fsck --full clean`);

    // T9: Full Clone Fast Path -> push fresh commit -> miss -> R2 streaming cache hit with ZERO SQLite queries!
    await fsp.writeFile(path.join(w1, "hello.txt"), "hello cf-do v2\n");
    await gitExec(targetUrl, ["add", "hello.txt"], { cwd: w1 });
    await gitExec(targetUrl, ["commit", "-qm", "warm cache test"], { cwd: w1 });
    await gitExec(targetUrl, ["push", "-q", repoMasterUrl, "master"], { cwd: w1 });
    const snapBeforeHit = await getStats(targetUrl, repoMaster);
    const tipMaster = (await gitExec(targetUrl, ["rev-parse", "HEAD"], { cwd: w1 })).stdout.trim();
    const fetchBody = concatBytes([
      pktLine("command=fetch\n"),
      pktLine("agent=verify/1.0\n"),
      Buffer.from("0001"),
      pktLine("thin-pack\n"),
      pktLine("ofs-delta\n"),
      pktLine("no-progress\n"),
      pktLine(`want ${tipMaster}\n`),
      pktLine(`want ${tagOid}\n`),
      pktLine("done\n"),
      FLUSH_PKT,
    ]);
    // First full clone after new commit MUST miss and populate clone-cache in R2
    const firstFetch = await httpReq(`${repoMasterUrl}/git-upload-pack`, {
      method: "POST",
      headers: { "content-type": "application/x-git-upload-pack-request", "git-protocol": "version=2" },
      body: fetchBody,
    });
    assert.equal(firstFetch.status, 200);
    assert.equal(firstFetch.headers.get("x-pack-cache"), "miss");
    // Second call MUST hit R2 fast path without adding ANY SQLite readQueryCount
    const beforeHit2 = await getStats(targetUrl, repoMaster);
    const secondFetch = await httpReq(`${repoMasterUrl}/git-upload-pack`, {
      method: "POST",
      headers: { "content-type": "application/x-git-upload-pack-request", "git-protocol": "version=2" },
      body: fetchBody,
    });
    assert.equal(secondFetch.status, 200);
    assert.equal(secondFetch.headers.get("x-pack-cache"), "hit");
    const afterHit2 = await getStats(targetUrl, repoMaster);
    assert.equal(
      afterHit2.readQueryCount - beforeHit2.readQueryCount,
      0,
      "Warm Full Clone R2 fast-path hit must perform 0 SQLite queries",
    );
    assert.ok(afterHit2.cloneCacheHits > snapBeforeHit.cloneCacheHits);
    pass("T9_r2_clone_cache_zero_sql", `x-pack-cache=hit, readQueryDelta=0, hits=${afterHit2.cloneCacheHits}`);

    // T7: Shallow --depth=1 -> deepen --depth=3 -> --unshallow (v1 & v2)
    for (const proto of [1, 2] as const) {
      const shDir = path.join(tmpRoot, `shallow-v${proto}`);
      await gitExec(targetUrl, ["clone", "-q", "--depth", "1", repoMasterUrl, shDir], { protocolVersion: proto });
      const c1Count = parseInt(
        (await gitExec(targetUrl, ["rev-list", "--count", "HEAD"], { cwd: shDir })).stdout.trim(),
        10,
      );
      assert.equal(c1Count, 1);
      await gitExec(targetUrl, ["fetch", "-q", "--depth", "3"], { cwd: shDir, protocolVersion: proto });
      const c3Count = parseInt(
        (await gitExec(targetUrl, ["rev-list", "--count", "HEAD"], { cwd: shDir })).stdout.trim(),
        10,
      );
      assert.equal(c3Count, 3);
      await gitExec(targetUrl, ["fetch", "-q", "--unshallow"], { cwd: shDir, protocolVersion: proto });
      const cAllCount = parseInt(
        (await gitExec(targetUrl, ["rev-list", "--count", "HEAD"], { cwd: shDir })).stdout.trim(),
        10,
      );
      assert.equal(cAllCount, 4); // repoMaster currently has 4 commits
      await gitExec(targetUrl, ["fsck", "--full"], { cwd: shDir });
    }
    pass("T7_shallow_deepen_unshallow", "Protocol v1 & v2 depth=1 -> depth=3 -> unshallow + fsck clean");

    // T4, T5, T6: Concurrency OCC race (8x same-branch), Multi-branch Group Commit (8 branches), and --atomic rollback
    const repoConc = mkRepo("conc");
    const repoConcUrl = `${targetUrl}/${repoConc}.git`;
    const rootCommit = buildSingleCommitPack({
      filename: "root.txt",
      content: Buffer.from("root\n"),
      parentHex: null,
      message: "root",
      ts: 1700000000,
    });
    const pushPack = async (commands: Array<{ oldOid: string; newOid: string; ref: string }>, atomic: boolean, packBytes: Uint8Array | null) => {
      const lines = commands.map((c, idx) =>
        pktLine(
          idx === 0
            ? `${c.oldOid} ${c.newOid} ${c.ref}\0report-status side-band-64k ofs-delta${atomic ? " atomic" : ""}\n`
            : `${c.oldOid} ${c.newOid} ${c.ref}\n`,
        ),
      );
      const body = concatBytes([...lines, FLUSH_PKT, ...(packBytes ? [packBytes] : [])]);
      const r = await httpReq(`${repoConcUrl}/git-receive-pack`, {
        method: "POST",
        headers: { "content-type": "application/x-git-receive-pack-request" },
        body,
      });
      assert.equal(r.status, 200);
      return parseReceivePackReport(r.body);
    };

    const initPush = await pushPack([{ oldOid: ZERO_OID_HEX, newOid: rootCommit.commitHex, ref: "refs/heads/main" }], false, rootCommit.packBytes);
    assert.equal(initPush.unpack, "unpack ok");
    assert.equal(initPush.refs[0]?.ok, true);

    // T4: 8 concurrent pushes racing on refs/heads/main with same expected oldOid
    const raceResults = await Promise.all(
      Array.from({ length: 8 }, (_, i) => {
        const c = buildSingleCommitPack({
          filename: `r${i}.txt`,
          content: Buffer.from(`race-${i}\n`),
          parentHex: rootCommit.commitHex,
          message: `race ${i}`,
          ts: 1700000100 + i,
        });
        return pushPack([{ oldOid: rootCommit.commitHex, newOid: c.commitHex, ref: "refs/heads/main" }], false, c.packBytes);
      }),
    );
    const raceWinners = raceResults.filter((r) => r.refs.some((x) => x.ok)).length;
    assert.equal(raceWinners, 1, `Expected strictly 1 OCC winner on same-branch race, got ${raceWinners}`);
    pass("T4_occ_same_branch_race", "8 concurrent pushes to refs/heads/main -> strictly 1 winner, 7 OCC rejections");

    // T5: 8 concurrent pushes on distinct feature branches
    const branchResults = await Promise.all(
      Array.from({ length: 8 }, (_, i) => {
        const c = buildSingleCommitPack({
          filename: `b${i}.txt`,
          content: Buffer.from(`branch-${i}\n`),
          parentHex: rootCommit.commitHex,
          message: `branch ${i}`,
          ts: 1700000200 + i,
        });
        return pushPack([{ oldOid: ZERO_OID_HEX, newOid: c.commitHex, ref: `refs/heads/f_${i}` }], false, c.packBytes);
      }),
    );
    const branchWinners = branchResults.filter((r) => r.refs.every((x) => x.ok)).length;
    assert.equal(branchWinners, 8);
    const concStats = await getStats(targetUrl, repoConc);
    pass("T5_concurrent_8_branches", `8/8 branches committed (occConflicts=${concStats.writeActor.occConflicts}, maxBatch=${concStats.writeActor.groupCommitMaxBatchSize})`);

    // T6: --atomic push rollback (one valid new ref + one stale ref -> both must fail!)
    const atomicCommit = buildSingleCommitPack({
      filename: "atomic.txt",
      content: Buffer.from("atomic\n"),
      parentHex: rootCommit.commitHex,
      message: "atomic",
      ts: 1700000300,
    });
    const atomicRes = await pushPack(
      [
        { oldOid: ZERO_OID_HEX, newOid: atomicCommit.commitHex, ref: "refs/heads/atomic_should_not_exist" },
        { oldOid: "a".repeat(40), newOid: atomicCommit.commitHex, ref: "refs/heads/main" },
      ],
      true,
      atomicCommit.packBytes,
    );
    assert.ok(atomicRes.refs.every((r) => !r.ok), "Atomic push with 1 stale ref must roll back all refs");
    const refsCheck = await httpReq(`${repoConcUrl}/info/refs?service=git-upload-pack`);
    const refsText = new TextDecoder().decode(refsCheck.body);
    assert.ok(!refsText.includes("atomic_should_not_exist"));
    pass("T6_atomic_push_rollback", "1 stale ref rolled back entire atomic batch cleanly");

    // T10: Auto-flush after >32 inline packs -> SQLite slimmed (packsInline=0) & fsck clean
    const repoFlush = mkRepo("flush");
    const repoFlushUrl = `${targetUrl}/${repoFlush}.git`;
    let prevFlush = ZERO_OID_HEX;
    for (let i = 0; i < 34; i++) {
      const c = buildSingleCommitPack({
        filename: "seq.txt",
        content: Buffer.from(`flush step ${i}\n`),
        parentHex: prevFlush === ZERO_OID_HEX ? null : prevFlush,
        message: `step ${i}`,
        ts: 1700001000 + i,
      });
      const body = concatBytes([
        pktLine(`${prevFlush} ${c.commitHex} refs/heads/main\0report-status\n`),
        FLUSH_PKT,
        c.packBytes,
      ]);
      const r = await httpReq(`${repoFlushUrl}/git-receive-pack`, {
        method: "POST",
        headers: { "content-type": "application/x-git-receive-pack-request" },
        body,
      });
      assert.equal(r.status, 200);
      prevFlush = c.commitHex;
    }
    let flushStats = await getStats(targetUrl, repoFlush);
    for (let attempt = 0; attempt < 30 && flushStats.writeActor.flushCommits === 0; attempt++) {
      await new Promise((r) => setTimeout(r, 150));
      flushStats = await getStats(targetUrl, repoFlush);
    }
    assert.ok(flushStats.writeActor.flushCommits >= 1, "Auto-flush must trigger after >32 inline packs");
    assert.ok(flushStats.packsExternal >= 1);
    assert.ok(flushStats.packsInline < 34, "Auto-flush must reduce inline pack count");

    const manualFlush = await httpReq(`${targetUrl}/_admin/repos/${encodeURIComponent(repoFlush)}/flush`, {
      method: "POST",
    });
    assert.equal(manualFlush.status, 200);
    flushStats = await getStats(targetUrl, repoFlush);
    assert.equal(flushStats.packsInline, 0, "Manual flush after 34th push must leave 0 inline packs");
    const cFlush = path.join(tmpRoot, "clone-flush");
    await gitExec(targetUrl, ["clone", "-q", repoFlushUrl, cFlush], { protocolVersion: 2 });
    await gitExec(targetUrl, ["fsck", "--full"], { cwd: cFlush });
    pass("T10_auto_and_manual_flush_to_r2", `34 pushes -> autoFlush=${flushStats.writeActor.flushCommits}, packsInline=${flushStats.packsInline}, packsExternal=${flushStats.packsExternal}, sqlite=${flushStats.sqliteDatabaseSizeBytes}B`);

    // T11: Adversarial rejections (corrupt SHA-1, missing parent, invalid ref name)
    const badShaPack = Buffer.from(rootCommit.packBytes);
    badShaPack[badShaPack.length - 1] ^= 0xff;
    const bad1 = await pushPack([{ oldOid: ZERO_OID_HEX, newOid: rootCommit.commitHex, ref: "refs/heads/bad1" }], false, badShaPack);
    assert.ok(bad1.unpack.startsWith("unpack ") && bad1.unpack !== "unpack ok");

    const orphan = buildSingleCommitPack({
      filename: "x.txt",
      content: Buffer.from("x\n"),
      parentHex: "b".repeat(40),
      message: "orphan",
      ts: 1700002000,
    });
    const bad2 = await pushPack([{ oldOid: ZERO_OID_HEX, newOid: orphan.commitHex, ref: "refs/heads/bad2" }], false, orphan.packBytes);
    assert.ok(bad2.unpack.startsWith("unpack ") && bad2.unpack !== "unpack ok");

    const goodObj = buildSingleCommitPack({
      filename: "ok.txt",
      content: Buffer.from("ok\n"),
      parentHex: null,
      message: "ok",
      ts: 1700002001,
    });
    const bad3 = await pushPack([{ oldOid: ZERO_OID_HEX, newOid: goodObj.commitHex, ref: "refs/heads/bad..ref" }], false, goodObj.packBytes);
    assert.ok(bad3.unpack.startsWith("unpack ") && bad3.unpack !== "unpack ok");
    pass("T11_adversarial_rejections", "Rejected corrupted pack SHA-1, broken connectivity, and invalid ref name");

    // T12: Multi-repo DO isolation (4 independent DO instances in parallel)
    const isoRepos = Array.from({ length: 4 }, (_, i) => mkRepo(`iso-${i}`));
    const isoCommits = await Promise.all(
      isoRepos.map(async (rid, i) => {
        const c = buildSingleCommitPack({
          filename: `iso_${i}.txt`,
          content: Buffer.from(`isolated repo ${i}\n`),
          parentHex: null,
          message: `iso ${i}`,
          ts: 1700003000 + i,
        });
        const body = concatBytes([
          pktLine(`${ZERO_OID_HEX} ${c.commitHex} refs/heads/main\0report-status\n`),
          FLUSH_PKT,
          c.packBytes,
        ]);
        const r = await httpReq(`${targetUrl}/${rid}.git/git-receive-pack`, {
          method: "POST",
          headers: { "content-type": "application/x-git-receive-pack-request" },
          body,
        });
        assert.equal(r.status, 200);
        return c.commitHex;
      }),
    );
    await Promise.all(
      isoRepos.map(async (rid, i) => {
        const dir = path.join(tmpRoot, `iso-c-${i}`);
        await gitExec(targetUrl, ["clone", "-q", `${targetUrl}/${rid}.git`, dir], { protocolVersion: 2 });
        const txt = await fsp.readFile(path.join(dir, `iso_${i}.txt`), "utf8");
        assert.equal(txt, `isolated repo ${i}\n`);
        const oid = (await gitExec(targetUrl, ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
        assert.equal(oid, isoCommits[i]);
      }),
    );
    pass("T12_multi_repo_do_isolation", "4 parallel independent DO Actors pushed, cloned, and verified");

    console.log(`\nALL ${passedChecks.length} CF-DO VERIFICATION CHECKS PASSED!`);
  } finally {
    await Promise.all(createdRepos.map((id) => destroyRepo(targetUrl, id)));
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("CF-DO verification failed:", err);
  process.exit(1);
});
