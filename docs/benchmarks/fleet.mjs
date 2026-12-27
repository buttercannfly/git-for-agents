// Run from the root after pnpm build. Both HTTP servers listen on loopback only.
import { execFile, execFileSync, fork, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir, cpus } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { promisify } from "node:util";
import assert from "node:assert/strict";
const cli = promisify(execFile);
const gitEnv = {
  PATH: process.env.PATH,
  HOME: tmpdir(),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  NO_PROXY: "127.0.0.1",
  LC_ALL: "C",
};
const git = async (cwd, ...args) =>
  (await cli("git", args, { cwd, env: gitEnv, timeout: 60000 })).stdout.trim();
const names = Array.from({ length: 16 }, (_, i) => "t" + i + ".git");
const rounds = 4,
  steps = 10;
const artifacts = process.argv.includes("--artifacts");
const both = ["agents", artifacts ? "artifactsLocal" : "gitCGI"];
const backend = join(execFileSync("git", ["--exec-path"]).toString().trim(), "git-http-backend");
const root = process.argv[2] === "serve" ? process.argv[3] : await mkdtemp(join(tmpdir(), "gfa-push-"));
const remotes = join(root, "remotes");
const batch = async (fn) => {
  const out = await Promise.allSettled(names.map(fn));
  for (const r of out) if (r.status === "rejected") throw r.reason;
  return out.map((r) => r.value);
};

async function serve() {
  const { startTestS3Server } = await import("../../dist/verify/git-helper.js");
  const gfa = await startTestS3Server({
    host: "127.0.0.1",
    dataDir: join(root, "data"),
    cacheDir: artifacts ? undefined : null,
  });
  if (artifacts) {
    const { startArtifacts } = await import("../../cf-worker/bench/artifacts-local.mjs");
    const local = await startArtifacts(root, names);
    process.once("disconnect", async () => {
      await Promise.all([local.close(), gfa.close()]);
      // Wrangler can leave dev-server handles open after dispose().
      process.exit(0);
    });
    process.send({ agents: gfa.baseUrl, artifactsLocal: local.repos });
    return;
  }
  // Run the stock Git CGI binary once per HTTP request. Only these tiny test requests are supported.
  const http = createServer(async (req, res) => {
    try {
      const [path, query = ""] = req.url.split("?");
      if (
        !names.includes(path.split("/")[1]) ||
        !/^\/t\d+\.git\/(info\/refs|git-(receive|upload)-pack)$/.test(path)
      ) {
        res.writeHead(404).end();
        return;
      }
      const body = [];
      for await (const x of req) body.push(x);
      const data = Buffer.concat(body);
      const child = spawn(backend, [], {
        cwd: root,
        env: {
          ...gitEnv,
          GIT_PROJECT_ROOT: remotes,
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: path,
          QUERY_STRING: query,
          REQUEST_METHOD: req.method,
          REMOTE_ADDR: "127.0.0.1",
          CONTENT_TYPE: req.headers["content-type"] || "",
          CONTENT_LENGTH: String(data.length),
          HTTP_GIT_PROTOCOL: req.headers["git-protocol"] || "",
        },
        stdio: [data.length ? "pipe" : "ignore", "pipe", "inherit"],
      });
      const buf = [];
      const closed = once(child, "close");
      child.stdout.on("data", (x) => buf.push(x));
      if (data.length) child.stdin.end(data);
      assert.equal((await closed)[0], 0);
      const output = Buffer.concat(buf),
        at = output.indexOf("\r\n\r\n");
      assert(at >= 0);
      for (const line of output.toString("ascii", 0, at).split("\r\n")) {
        const i = line.indexOf(":");
        const key = line.slice(0, i),
          value = line.slice(i + 1).trim();
        if (key.toLowerCase() === "status") res.statusCode = parseInt(value);
        else res.setHeader(key, value);
      }
      res.end(output.subarray(at + 4));
    } catch (e) {
      console.error(e);
      res.writeHead(500).end();
    }
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  process.send({ agents: gfa.baseUrl, gitCGI: "http://127.0.0.1:" + http.address().port });
  process.once("disconnect", async () => {
    http.close();
    console.error("S3 test PUTs:", gfa.objectStore.metrics.puts);
    await gfa.close();
  });
}
if (process.argv[2] === "serve") {
  try {
    await serve();
  } catch (error) {
    console.error("Local benchmark server failed to start", error.message);
    process.exit(1);
  }
} else {
  let server;
  try {
    const report = {
      started: new Date().toISOString(),
      git: await git(root, "--version"),
      node: process.version,
      hardware: cpus()[0].model,
      commit: await git(process.cwd(), "rev-parse", "HEAD").catch(() => "unknown"),
      clients: names.length,
      steps,
      rounds,
      warmupPushesPerRepo: 2,
      environment: artifacts
        ? "Local development only. Git for Agents Node + SQLite, default disk cache, embedded S3, no auth. Cloudflare Artifacts local simulator via Wrangler, repository bearer tokens. Loopback HTTP."
        : "Loopback HTTP, no auth. Node SQLite without disk cache + embedded S3 vs bare Git repos with git-http-backend CGI through Node. Same host for client and server.",
      samples: [],
      verified: {},
    };
    if (artifacts) {
      const { readFile } = await import("node:fs/promises");
      report.wrangler = JSON.parse(
        await readFile(
          new URL("../../cf-worker/node_modules/wrangler/package.json", import.meta.url),
          "utf8",
        ),
      ).version;
    }
    // Pre-generate deterministic one-line edits. Exclude git commit and initial pushes from timing.
    const oids = await batch(async (name, i) => {
      const dir = join(root, name);
      await git(root, "init", "-q", "-b", "main", dir);
      if (!artifacts) {
        await git(root, "init", "-q", "--bare", "-b", "main", join(remotes, name));
        await git(join(remotes, name), "config", "http.receivepack", "true");
      }
      let stream = "";
      for (let n = 0; n < rounds * steps + 2; n++) {
        const line = "<h1>Agent " + i + "</h1>\n<p>revision " + n + "</p>\n";
        stream +=
          "commit refs/heads/main\ncommitter Test <bench@localhost> " +
          (1700000000 + n) +
          " +0000\ndata 4\nedit\nM 100644 inline index.html\ndata " +
          line.length +
          "\n" +
          line +
          "\n\n";
      }
      execFileSync("git", ["fast-import", "--quiet"], { cwd: dir, env: gitEnv, input: stream });
      const ids = (await git(dir, "rev-list", "--reverse", "main")).split("\n");
      assert.equal(ids.length, 2 + rounds * steps);
      return ids;
    });
    server = fork(new URL(import.meta.url), ["serve", root, ...(artifacts ? ["--artifacts"] : [])], {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_LOG: "error" },
    });
    const [url] = await Promise.race([
      once(server, "message"),
      once(server, "exit").then(() => {
        throw Error("Server exited");
      }),
    ]);
    // Keep local Artifacts tokens out of argv, Git config files and reports.
    const remoteGit = async (target, i, args) => {
      const repo = target === "artifactsLocal" ? url[target][i] : { remote: url[target] + "/" + names[i] };
      const env = repo.token
        ? {
            ...gitEnv,
            GIT_CONFIG_COUNT: "2",
            GIT_CONFIG_KEY_0: "http.extraHeader",
            GIT_CONFIG_VALUE_0: "Authorization: Bearer " + repo.token,
            GIT_CONFIG_KEY_1: "http.followRedirects",
            GIT_CONFIG_VALUE_1: "false",
          }
        : gitEnv;
      await cli("git", args(repo.remote), { cwd: join(root, names[i]), env, timeout: 60000 });
    };
    // Each worker advances its own main branch without waiting on other repos.
    const push = (target, i, n) =>
      remoteGit(target, i, (remote) => ["push", "-q", remote, oids[i][n] + ":refs/heads/main"]);
    for (const target of both)
      await batch(async (_, i) => {
        await push(target, i, 0);
        await push(target, i, 1);
      });
    // Switch the order each round to share any warm-up effects.
    for (let r = 0; r < rounds; r++)
      for (const target of r % 2 ? [...both].reverse() : both) {
        const start = performance.now();
        const ms = await batch(async (_, i) => {
          const times = [];
          for (let j = 0; j < steps; j++) {
            const t = performance.now();
            await push(target, i, 2 + r * steps + j);
            times.push(+(performance.now() - t).toFixed(2));
          }
          return times;
        });
        const elapsed = performance.now() - start;
        const sample = ms.flat().sort((a, b) => a - b);
        const q = (p) => sample[Math.ceil(p * sample.length) - 1];
        const rec = {
          round: r + 1,
          target,
          count: sample.length,
          wallMs: +elapsed.toFixed(2),
          pushesPerSec: +((sample.length * 1000) / elapsed).toFixed(2),
          p50Ms: q(0.5),
          p95Ms: q(0.95),
        };
        console.error(JSON.stringify(rec));
        report.samples.push({ ...rec, clientDurationsMs: ms });
      }
    for (const target of both) {
      const verified = await batch(async (name, i) => {
        const dir = join(root, target + "-" + name);
        await remoteGit(target, i, (remote) => ["clone", "--bare", "-q", remote, dir]);
        const ids = (await git(dir, "rev-list", "--reverse", "main")).split("\n");
        assert.deepEqual(ids, oids[i]);
        await git(dir, "fsck", "--full");
        return ids.length;
      });
      report.verified[target] = {
        repos: verified.length,
        matchingCommits: verified.reduce((a, b) => a + b),
        fsckPassed: verified.length,
      };
    }
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (server && server.exitCode === null && !server.signalCode) {
      const ended = once(server, "exit");
      if (server.connected) server.disconnect();
      await ended;
    }
    await rm(root, { recursive: true, force: true });
  }
}
