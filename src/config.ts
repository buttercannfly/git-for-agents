import os from "node:os";
import path from "node:path";
import type { S3ObjectStoreConfig } from "./storage/s3-object-store.js";

export interface GitForAgentsConfig {
  /** Base directory for per-repo SQLite databases (`<dataDir>/db/<repoId>.sqlite`). */
  dataDir: string;
  /** Authoritative S3 / R2 ObjectStore configuration (required when no ObjectStore override is injected). */
  s3?: S3ObjectStoreConfig;
  /** Optional ephemeral local cache directory (`null` disables local disk cache; defaults to `<dataDir>/cache`). */
  cacheDir?: string | null;
  /** Bounded LRU size cap in bytes for the disposable local cache (default 256 MB). */
  cacheMaxBytes: number;
  /** Packs <= this threshold (bytes) are stored inline in SQLite packs.data. */
  inlinePackThresholdBytes: number;
  /** Auto-flush inline packs to S3 when cumulative bytes exceed this threshold. */
  flushInlineBytesThreshold: number;
  /** Auto-flush inline packs to S3 when inline pack count exceeds this threshold. */
  flushInlineCountThreshold: number;
  /** Maximum allowed delta chain depth when ingesting or serving objects. */
  maxDeltaDepth: number;
  /** Number of WAL read-only SQLite connections per active repository. */
  readPoolSize: number;
  /** Maximum number of active repositories kept warm in RepoResolver LRU cache. */
  maxActiveRepos: number;
  /** Number of worker_threads in PackWorkerPool for off-lock parsing/verification. */
  workerPoolSize: number;
  /** Maximum number of concurrent pushes coalesced into a single WriteActor Group Commit. */
  groupCommitMaxBatch: number;
  /** Whether WriteActor automatically triggers flushInlinePacks when thresholds are exceeded. */
  autoFlush: boolean;
  /** HTTP listen port. */
  port: number;
  /** HTTP listen host. */
  host: string;
}

export function createConfig(overrides: Partial<GitForAgentsConfig> = {}): GitForAgentsConfig {
  const dataDir = overrides.dataDir ?? path.resolve(process.cwd(), ".data");
  return {
    dataDir,
    s3: overrides.s3,
    cacheDir: overrides.cacheDir === undefined ? path.join(dataDir, "cache") : overrides.cacheDir,
    cacheMaxBytes: overrides.cacheMaxBytes ?? 256 * 1024 * 1024,
    inlinePackThresholdBytes: overrides.inlinePackThresholdBytes ?? 64 * 1024,
    flushInlineBytesThreshold: overrides.flushInlineBytesThreshold ?? 2 * 1024 * 1024,
    flushInlineCountThreshold: overrides.flushInlineCountThreshold ?? 32,
    maxDeltaDepth: overrides.maxDeltaDepth ?? 50,
    readPoolSize: overrides.readPoolSize ?? 4,
    maxActiveRepos: overrides.maxActiveRepos ?? 64,
    workerPoolSize: overrides.workerPoolSize ?? Math.min(4, Math.max(2, os.cpus().length)),
    groupCommitMaxBatch: overrides.groupCommitMaxBatch ?? 64,
    autoFlush: overrides.autoFlush ?? true,
    port: overrides.port ?? 8787,
    host: overrides.host ?? "127.0.0.1",
  };
}

/** @deprecated Use GitForAgentsConfig. */
export type DurableGitConfig = GitForAgentsConfig;
