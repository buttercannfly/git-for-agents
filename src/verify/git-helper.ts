import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { GitForAgentsConfig } from "../config.js";
import { startGitForAgentsServer } from "../http/gateway.js";
import { EmbeddedS3Server } from "../storage/embedded-s3-server.js";
import type { S3ObjectStoreConfig } from "../storage/s3-object-store.js";

const execFileAsync = promisify(execFile);

export async function startTestS3Server(
  overrides: Partial<GitForAgentsConfig> = {},
) {
  const s3Srv = new EmbeddedS3Server("verify-bucket");
  const endpoint = await s3Srv.start();
  const s3: S3ObjectStoreConfig = {
    endpoint,
    bucket: "verify-bucket",
    region: "us-east-1",
    accessKeyId: "AKIAVERIFYTEST",
    secretAccessKey: "secretverifytest",
  };
  const srv = await startGitForAgentsServer({
    port: 0,
    ...overrides,
    s3,
  });
  return {
    ...srv,
    s3Server: s3Srv,
    s3Config: s3,
    close: async () => {
      await srv.close();
      await s3Srv.close();
    },
  };
}

export interface GitExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export async function gitExec(
  args: string[],
  opts: {
    cwd?: string;
    protocolVersion?: 1 | 2;
    env?: Record<string, string>;
    allowFail?: boolean;
  } = {},
): Promise<GitExecResult> {
  const fullArgs = [
    "-c",
    "advice.detachedHead=false",
    "-c",
    "credential.helper=",
    "-c",
    "http.proxy=",
    ...(opts.protocolVersion ? ["-c", `protocol.version=${opts.protocolVersion}`] : []),
    ...args,
  ];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
    ...(opts.env ?? {}),
  };
  delete env.HTTP_PROXY;
  delete env.http_proxy;
  delete env.HTTPS_PROXY;
  delete env.https_proxy;
  delete env.ALL_PROXY;
  delete env.all_proxy;

  try {
    const { stdout, stderr } = await execFileAsync("git", fullArgs, {
      cwd: opts.cwd,
      env,
      maxBuffer: 32 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (err: unknown) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    const res: GitExecResult = {
      code: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? e.message ?? "",
    };
    if (!opts.allowFail) {
      throw new Error(`git ${args.join(" ")} failed (exit ${res.code}): ${res.stderr}\n${res.stdout}`);
    }
    return res;
  }
}

export async function configureGitUser(dir: string, name = "Verifier", email = "verify@git-for-agents.local"): Promise<void> {
  await gitExec(["config", "user.name", name], { cwd: dir });
  await gitExec(["config", "user.email", email], { cwd: dir });
}

export async function initWorkRepo(dir: string, defaultBranch = "main"): Promise<void> {
  await fsp.mkdir(dir, { recursive: true });
  await gitExec(["init", "-q", "-b", defaultBranch], { cwd: dir });
  await configureGitUser(dir);
}

export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function listRefsFromRemote(
  remoteUrl: string,
  protocolVersion: 1 | 2,
): Promise<Map<string, string>> {
  const res = await gitExec(["ls-remote", remoteUrl], { protocolVersion });
  const map = new Map<string, string>();
  for (const line of res.stdout.trim().split("\n")) {
    if (!line.trim()) continue;
    const [oid, ref] = line.split("\t");
    if (oid && ref) {
      map.set(ref.trim(), oid.trim());
    }
  }
  return map;
}

export async function listReachableObjectsFromRepo(repoDir: string): Promise<Set<string>> {
  const res = await gitExec(["rev-list", "--objects", "--all"], { cwd: repoDir });
  const set = new Set<string>();
  for (const line of res.stdout.trim().split("\n")) {
    if (!line.trim()) continue;
    const oid = line.split(" ")[0].trim();
    if (oid.length === 40) set.add(oid);
  }
  return set;
}

export async function assertWorkingTreeMatches(dirA: string, dirB: string): Promise<void> {
  const walk = async (root: string): Promise<Map<string, string>> => {
    const out = new Map<string, string>();
    const rec = async (cur: string): Promise<void> => {
      const entries = await fsp.readdir(cur, { withFileTypes: true });
      for (const e of entries) {
        if (e.name === ".git") continue;
        const full = path.join(cur, e.name);
        const rel = path.relative(root, full).replace(/\\/g, "/");
        if (e.isSymbolicLink()) {
          const target = await fsp.readlink(full);
          out.set(rel, `symlink:${target}`);
        } else if (e.isDirectory()) {
          await rec(full);
        } else if (e.isFile()) {
          const st = await fsp.stat(full);
          const buf = await fsp.readFile(full);
          const mode = (st.mode & 0o111) !== 0 ? "x" : "f";
          out.set(rel, `${mode}:${buf.toString("base64")}`);
        }
      }
    };
    await rec(root);
    return out;
  };

  const a = await walk(dirA);
  const b = await walk(dirB);
  if (a.size !== b.size) {
    throw new Error(`Working tree entry count mismatch: ${a.size} vs ${b.size}`);
  }
  for (const [k, v] of a.entries()) {
    if (b.get(k) !== v) {
      throw new Error(`Working tree mismatch at ${k}`);
    }
  }
}
