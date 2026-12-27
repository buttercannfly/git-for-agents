// Run from the project root after pnpm build. Uses loopback and temporary data only.
// The 16 clients and commit stream match fleet.mjs. Both variants run Git for Agents.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { startTestS3Server } from "../../dist/verify/git-helper.js";

const cli = promisify(execFile);
const env = {
  PATH: process.env.PATH, HOME: tmpdir(), NO_PROXY: "127.0.0.1",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C",
};
const git = async (cwd, ...args) =>
  (await cli("git", args, { cwd, env, timeout: 60000 })).stdout.trim();
const clients = 16, warmups = 2, rounds = 4, steps = 10;
const root = await mkdtemp(join(tmpdir(), "gfa-inline-"));

async function makeClient(i) {
  const name = "t" + i, dir = join(root, name + ".git");
  await git(root, "init", "-q", "-b", "main", dir);
  let stream = "";
  for (let n = 0; n < warmups + rounds * steps; n++) {
    const page = `<h1>Agent ${i}</h1>\n<p>revision ${n}</p>\n`;
    stream += `commit refs/heads/main\ncommitter Test <bench@localhost> ${1700000000 + n} +0000\ndata 4\nedit\nM 100644 inline index.html\ndata ${page.length}\n${page}\n\n`;
  }
  execFileSync("git", ["fast-import", "--quiet"], { cwd: dir, env, input: stream });
  const ids = (await git(dir, "rev-list", "--reverse", "main")).split("\n");
  assert.equal(ids.length, warmups + rounds * steps);
  return { name, dir, ids };
}

async function trial(workspaces, index, inlinePackThresholdBytes, addedPutMs) {
  const dataDir = join(root, "trial-" + index);
  const srv = await startTestS3Server({ host: "127.0.0.1", dataDir, inlinePackThresholdBytes });
  try {
    const remote = (w) => srv.baseUrl + "/" + w.name + ".git";
    const push = (w, n) => git(w.dir, "push", "-q", remote(w), w.ids[n] + ":refs/heads/main");
    const store = srv.objectStore;
    const put = store.put.bind(store);
    store.put = async (key, bytes) => {
      if (addedPutMs) await sleep(addedPutMs);
      return put(key, bytes);
    };
    await Promise.all(workspaces.map(async (w) => {
      for (let n = 0; n < warmups; n++) await push(w, n);
    }));
    const warmupPuts = store.metrics.puts;
    const samples = [];
    for (let r = 0; r < rounds; r++) {
      const start = performance.now();
      const clientMs = await Promise.all(workspaces.map(async (w) => {
        const times = [];
        for (let j = 0; j < steps; j++) {
          const t = performance.now();
          await push(w, warmups + r * steps + j);
          times.push(+(performance.now() - t).toFixed(2));
        }
        return times;
      }));
      samples.push({ wallMs: +(performance.now() - start).toFixed(3), clientMs });
    }
    // Count all completed automatic uploads, including any still running at the
    // last acknowledgment. No forced flush. Exclude cache fills from verification.
    const deadline = Date.now() + 30000;
    const stats = await Promise.all(workspaces.map(async (w) => {
      const repo = await srv.resolver.get(w.name);
      while (!repo.isIdle) {
        if (Date.now() > deadline) throw new Error("Waiting for flush in " + w.name);
        await sleep(10);
      }
      const { packsInline, packsExternal, commitsCount, writeActor } = await repo.getStats();
      assert.equal(commitsCount, w.ids.length);
      return { packsInline, packsExternal, maxBatch: writeActor.groupCommitMaxBatchSize };
    }));
    const editPuts = store.metrics.puts - warmupPuts;
    store.put = put;
    const checked = await Promise.all(workspaces.map(async (w) => {
      const dir = join(root, "clone-" + index + "-" + w.name);
      await git(root, "clone", "--bare", "-q", remote(w), dir);
      const ids = (await git(dir, "rev-list", "--reverse", "main")).split("\n");
      assert.deepEqual(ids, w.ids);
      await git(dir, "fsck", "--full");
      return ids.length;
    }));
    const wallMs = samples.reduce((s, r) => s + r.wallMs, 0);
    const pushes = clients * rounds * steps;
    const pushesPerSecond = +(1000 * pushes / wallMs).toFixed(3);
    const verified = { clonesAndFsck: checked.length, commitIds: checked.reduce((a, b) => a + b, 0) };
    console.error({ index, inlinePackThresholdBytes, addedPutMs, pushesPerSecond, editPuts, verified });
    return { inlinePackThresholdBytes, addedPutMs, pushes, pushesPerSecond, warmupPuts, editPuts,
      verified, stats, samples };
  } finally {
    await srv.close();
  }
}

try {
  const report = {
    started: new Date().toISOString(), cpu: cpus()[0].model, node: process.version,
    git: await git(root, "--version"), revision: await git(process.cwd(), "rev-parse", "HEAD"),
    clients, warmups, rounds, steps, trials: [],
  };
  const workspaces = await Promise.all(Array.from({ length: clients }, (_, i) => makeClient(i)));
  const on = 64 * 1024;
  const order = [[on, 0], [0, 0], [0, 100], [on, 100]];
  for (const [size, delay] of [...order, ...order.reverse()]) {
    report.trials.push(await trial(workspaces, report.trials.length + 1, size, delay));
  }
  console.log(JSON.stringify(report));
} finally {
  await rm(root, { recursive: true, force: true });
}
