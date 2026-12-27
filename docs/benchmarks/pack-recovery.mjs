// Run from a checkout after pnpm build, with Node 24 and Git on a POSIX host.
// Only this script's temporary child process, SQLite directories and in-memory
// S3 test servers are used. No cloud credentials, external endpoints or live data.
import assert from "node:assert/strict";
import { execFile, execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { startGitForAgentsServer } from "../../dist/http/gateway.js";
import { EmbeddedS3Server } from "../../dist/storage/embedded-s3-server.js";

const name = "checkpoint";
const prefix = `repos/${name}/packs/`;
const bucket = "recovery-test";
const gitEnv = {
  PATH: process.env.PATH, HOME: tmpdir(), GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", NO_PROXY: "127.0.0.1",
};
const run = promisify(execFile);
const git = async (cwd, ...args) =>
  (await run("git", args, { cwd, env: gitEnv, timeout: 30000 })).stdout.trim();
const open = (dataDir, endpoint) => startGitForAgentsServer({
  host: "127.0.0.1", port: 0, cacheDir: null, dataDir,
  s3: { bucket, endpoint, region: "us-east-1", accessKeyId: "test", secretAccessKey: "test" },
});

// The child is the only process to be killed. The parent owns the object store.
async function serve() {
  process.once("disconnect", () => process.exit(1));
  const [config] = await once(process, "message");
  const srv = await open(config.dir, config.endpoint);
  const put = srv.objectStore.put.bind(srv.objectStore);
  srv.objectStore.put = async (key, data) => {
    if (!key.startsWith(prefix)) return put(key, data);
    const pause = async (stage) => {
      const release = once(process, "message");
      process.send({ stage, key });
      assert.equal((await release)[0], "continue");
    };
    if (config.before) await pause("before-put");
    await put(key, data);
    await pause("after-put");
  };
  process.send({ stage: "listening", url: srv.baseUrl });
}

// Build the history once. Every trial pushes the very same commit IDs.
async function history(root) {
  const dir = join(root, "client");
  await git(root, "init", "-q", "-b", "main", dir);
  let stream = "";
  for (let i = 1; i <= 34; i++) {
    const body = `revision ${i}\n`;
    stream += `commit refs/heads/main\ncommitter Local <local@example.invalid> ${1700000000 + i} +0000\ndata 4\nsave\nM 100644 inline state.txt\ndata ${body.length}\n${body}\n\n`;
  }
  execFileSync("git", ["fast-import", "--quiet"], { cwd: dir, env: gitEnv, input: stream });
  const ids = (await git(dir, "rev-list", "--reverse", "main")).split("\n");
  assert.equal(ids.length, 34);
  return { ids, dir };
}

async function interrupt(dir, endpoint, client, point) {
  const child = fork(new URL(import.meta.url), ["serve"], {
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  const stopped = once(child, "exit");
  const message = async () => (await once(child, "message", { signal: AbortSignal.timeout(30000) }))[0];
  const before = point === "before-put";
  try {
    const ready = message();
    child.send({ dir, endpoint, before });
    const { url, stage } = await ready;
    assert.equal(stage, "listening");
    const push = (oid) => git(client.dir, "push", "-q", `${url}/${name}.git`, oid + ":refs/heads/main");
    for (const id of client.ids.slice(0, 32)) await push(id);
    const [gate] = await Promise.all([message(), push(client.ids[32])]);
    assert.equal(gate.stage, before ? "before-put" : "after-put");
    // The flush has already selected its 33 packs. Keep it suspended through push 34.
    await push(client.ids[33]);
    const readStats = async () => {
      const r = await fetch(`${url}/_admin/repos/${name}/stats`, { signal: AbortSignal.timeout(5000) });
      assert(r.ok);
      const s = await r.json();
      return [s.commitsCount, s.packsInline, s.packsExternal, s.writeActor.flushCommits];
    };
    assert.deepEqual(await readStats(), [34, 34, 0, 0]);
    if (point === "after-remap") {
      child.send("continue");
      const end = Date.now() + 10000;
      while ((await readStats())[3] === 0) {
        assert(Date.now() < end, "No flush commit");
        await sleep(5);
      }
      assert.deepEqual(await readStats(), [34, 1, 1, 1]);
    }
    return gate.key;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    const [code, signal] = await stopped;
    assert.equal(code, null);
    assert.equal(signal, "SIGKILL");
  }
}

async function trial(root, client, point, iteration) {
  const test = join(root, point + "-" + iteration);
  const s3 = new EmbeddedS3Server(bucket);
  const endpoint = await s3.start();
  try {
    const dir = test + "-data";
    const key = await interrupt(dir, endpoint, client, point);
    const uploaded = point !== "before-put";
    const mapped = point === "after-remap";
    // Control: give a clean SQLite directory the same bucket. Do not run cleanup on it.
    const empty = await open(test + "-empty", endpoint);
    try {
      await assert.rejects(
        git(root, "ls-remote", "--exit-code", `${empty.baseUrl}/${name}.git`, "refs/heads/main"),
        (err) => err.code === 2 && err.stdout.trim() === "",
      );
    } finally {
      await empty.close();
    }
    const srv = await open(dir, endpoint);
    try {
      const store = srv.objectStore;
      const keys = await store.listPrefix(prefix);
      assert.deepEqual(keys, uploaded ? [key] : []);
      const repo = await srv.resolver.get(name);
      const { packsInline, packsExternal, commitsCount } = await repo.getStats();
      assert.deepEqual([packsInline, packsExternal, commitsCount], mapped ? [1, 1, 34] : [34, 0, 34]);
      let commitsInPack = 0;
      if (uploaded) {
        // Validate the actual bytes independently in a fresh object database.
        const cwd = test + "-inspect";
        await git(root, "init", "-q", "--bare", cwd);
        execFileSync("git", ["index-pack", "--strict", "--stdin"], {
          cwd, input: await store.get(key), env: gitEnv, timeout: 30000,
        });
        const log = await git(cwd, "cat-file", "--batch-all-objects", "--batch-check=%(objecttype) %(objectname)");
        const found = log.split("\n").filter((s) => s.startsWith("commit ")).map((s) => s.slice(7));
        assert.deepEqual(found.sort(), client.ids.slice(0, 33).sort());
        commitsInPack = found.length;
      }
      // Deliberately sweep the isolated bucket using the ORIGINAL recovered database.
      const sweep = await repo.sweepOrphanPacks();
      assert.deepEqual(sweep.deletedPackKeys, uploaded && !mapped ? [key] : []);
      const remaining = await store.listPrefix(prefix);
      assert.deepEqual(remaining, mapped ? [key] : []);
      const clone = test + "-clone";
      await git(root, "clone", "--bare", "-q", `${srv.baseUrl}/${name}.git`, clone);
      const ids = (await git(clone, "rev-list", "--reverse", "main")).split("\n");
      assert.deepEqual(ids, client.ids);
      await git(clone, "fsck", "--full");
      return {
        iteration, point, signal: "SIGKILL", acknowledged: 34, freshDbAdvertisedMain: false,
        packsInline, packsExternal, keys, commitsInPack, deleted: sweep.deletedPackKeys.length,
        remaining: remaining.length, matchingCommits: ids.length, fsckPassed: true,
      };
    } finally {
      await srv.close();
    }
  } finally {
    await s3.close();
  }
}

if (process.argv[2] === "serve" && process.send) {
  await serve();
} else {
  assert.notEqual(process.platform, "win32", "Run on a POSIX host");
  const root = await mkdtemp(join(tmpdir(), "gfa-recovery-"));
  try {
    const client = await history(root);
    const trials = [];
    const report = {
      started: new Date().toISOString(), node: process.version, platform: process.platform,
      arch: process.arch, git: await git(root, "--version"),
      serverRevision: await git(process.cwd(), "rev-parse", "HEAD"),
      commits: client.ids, trials,
    };
    for (let i = 1; i <= 3; i++) {
      for (const point of ["before-put", "after-put", "after-remap"]) {
        const t = await trial(root, client, point, i);
        trials.push(t);
        console.error(point, i, "inline", t.packsInline, "external", t.packsExternal,
          "swept", t.deleted, "verified", t.matchingCommits);
      }
    }
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
