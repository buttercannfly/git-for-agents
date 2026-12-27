import { GitForAgentsConfig } from "../config.js";
import { PackWorkerPool } from "../git/pack-parser.js";
import { ObjectStore } from "../storage/object-store.js";
import { RepoEngine } from "./repo-engine.js";

/**
 * Per-node LRU RepoResolver:
 * - Activates a repository DO Actor lazily on demand
 * - Evicts and hibernates LRU repositories cleanly (closing WAL & truncating) when exceeding `maxActiveRepos`
 * - Zero cross-repo shared locks or state
 */
export class RepoResolver {
  private readonly active = new Map<string, RepoEngine>();
  private readonly opening = new Map<string, Promise<RepoEngine>>();
  public evictionCount = 0;

  constructor(
    public readonly config: GitForAgentsConfig,
    public readonly objectStore: ObjectStore,
    public readonly workerPool: PackWorkerPool,
  ) {}

  get activeRepoIds(): string[] {
    return Array.from(this.active.keys());
  }

  async get(repoId: string): Promise<RepoEngine> {
    const existing = this.active.get(repoId);
    if (existing) {
      // Promote to MRU position
      this.active.delete(repoId);
      this.active.set(repoId, existing);
      return existing;
    }

    const inflight = this.opening.get(repoId);
    if (inflight) {
      return inflight;
    }

    const p = (async () => {
      const engine = await RepoEngine.open(repoId, this.config, this.objectStore, this.workerPool);
      this.active.set(repoId, engine);
      await this.evictIfNeeded(repoId);
      return engine;
    })();

    this.opening.set(repoId, p);
    try {
      return await p;
    } finally {
      this.opening.delete(repoId);
    }
  }

  async acquire(repoId: string): Promise<{ engine: RepoEngine; release: () => void }> {
    const engine = await this.get(repoId);
    const release = engine.acquireOpLease(() => {
      void this.evictIfNeeded();
    });
    return { engine, release };
  }

  private async evictIfNeeded(keepRepoId?: string): Promise<void> {
    while (this.active.size > this.config.maxActiveRepos) {
      let lruKey: string | null = null;
      for (const [k, eng] of this.active.entries()) {
        if (k !== keepRepoId && eng.isIdle) {
          lruKey = k;
          break;
        }
      }
      if (!lruKey) break;
      const engine = this.active.get(lruKey)!;
      this.active.delete(lruKey);
      this.evictionCount++;
      await engine.close();
    }
  }

  async evict(repoId: string): Promise<boolean> {
    const engine = this.active.get(repoId);
    if (!engine) return false;
    this.active.delete(repoId);
    this.evictionCount++;
    await engine.close();
    return true;
  }

  async closeAll(): Promise<void> {
    const engines = Array.from(this.active.values());
    this.active.clear();
    await Promise.all(engines.map((e) => e.close()));
  }
}
