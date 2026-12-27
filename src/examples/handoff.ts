// pnpm demo [repositories] [edits-per-repository]
// Two sets of disposable workspaces, one persistent SQLite directory and one local S3 test server.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { EmbeddedS3Server, startGitForAgentsServer } from "../index.js";
import { gitExec, initWorkRepo } from "../verify/git-helper.js";

const count = Number(process.argv[2] ?? 100);
const edits = Number(process.argv[3] ?? 5);
if (!Number.isInteger(count) || !Number.isInteger(edits) || count < 1 || count > 200 ||
    edits < 1 || edits > 500 || count * edits > 2000) {
  throw new Error("Use 1–200 repos and 1–500 edits per repo, up to 2,000 edits total.");
}

// Ignore the invoking shell's repository and index, including when called from a hook.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("GIT_")) delete process.env[key];
}

const projects = Array.from({ length: count }, (_, i) => ({
  name: `task-${i + 1}`,
  commits: [] as string[],
}));
type Project = (typeof projects)[number];

async function forEachProject(work: (p: Project) => Promise<void>) {
  for (let i = 0; i < projects.length; i += 8) {
    // Let all clients finish before closing the server, even if one fails.
    const batch = await Promise.allSettled(projects.slice(i, i + 8).map(work));
    const failed = batch.find((item) => item.status === "rejected");
    if (failed) throw failed.reason;
  }
}

async function git(cwd: string, ...args: string[]) {
  return (await gitExec(args, { cwd, protocolVersion: 2 })).stdout.trim();
}

const root = await mkdtemp(path.join(tmpdir(), "git-for-agents-demo-"));
const workspaces = path.join(root, "workspaces");
const s3 = new EmbeddedS3Server("demo");
const page = (p: Project, n: number) => `<h1>${p.name}</h1>\n<p>revision ${n}</p>\n`;

async function push(baseUrl: string, p: Project, revision: number) {
  const dir = path.join(workspaces, p.name);
  await writeFile(path.join(dir, "index.html"), page(p, revision));
  await git(dir, "add", "index.html", "asset.bin");
  await git(dir, "commit", "-qm", `Revision ${revision}`);
  await git(dir, "push", "-q", `${baseUrl}/${p.name}.git`, "HEAD:refs/heads/main");
  p.commits.push(await git(dir, "rev-parse", "HEAD"));
}

try {
  const endpoint = await s3.start();
  const open = () => startGitForAgentsServer({
    host: "127.0.0.1", port: 0, dataDir: path.join(root, "server"),
    cacheDir: null, maxActiveRepos: 12, readPoolSize: 2,
    s3: { endpoint, bucket: "demo", region: "us-east-1", accessKeyId: "local", secretAccessKey: "local" },
  });

  const first = await open();
  try {
    console.log(`Creating ${count} Git remotes on first push (localhost, simulated S3)...`);
    await forEachProject(async (p) => {
      const dir = path.join(workspaces, p.name);
      await initWorkRepo(dir);
      await writeFile(path.join(dir, "asset.bin"), randomBytes(128 * 1024));
      await push(first.baseUrl, p, 0);
    });
    const initialPuts = first.objectStore.metrics.puts;
    assert.equal(initialPuts, count);
    console.log(`Initial imports: ${initialPuts} PUTs`);
    console.log(`Pushing ${edits} small edits per repo...`);
    await forEachProject(async (p) => {
      for (let i = 1; i <= edits; i++) await push(first.baseUrl, p, i);
      // Let any automatic merges finish. Never force an extra flush.
      const engine = await first.resolver.get(p.name);
      const deadline = Date.now() + 30_000;
      while (!engine.isIdle) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${p.name}`);
        await delay(10);
      }
    });
    console.log(`${count * edits} small pushes: ${first.objectStore.metrics.puts - initialPuts} additional PUTs`);
  } finally {
    await first.close();
  }

  await rm(workspaces, { recursive: true });
  console.log("Removed original workspaces. Reopening the Git server with the same SQLite and S3 data.");
  const second = await open();
  try {
    await forEachProject(async (p) => {
      const dir = path.join(root, p.name);
      await git(root, "clone", "-q", `${second.baseUrl}/${p.name}.git`, dir);
      const history = await git(dir, "rev-list", "--reverse", "HEAD");
      assert.deepEqual(history.split("\n"), p.commits);
      assert.equal(await readFile(path.join(dir, "index.html"), "utf8"), page(p, edits));
      assert.equal(await git(dir, "status", "--porcelain"), "");
      await git(dir, "fsck", "--full");
    });
    console.log(`First full clones: ${second.objectStore.metrics.puts} PUTs`);
    console.log(`PASS  ${count}/${count} repos recovered, ${count * (edits + 1)} matching commits, ${count} clean fsck checks`);
  } finally {
    await second.close();
  }
} finally {
  try {
    if (s3.endpoint) await s3.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
