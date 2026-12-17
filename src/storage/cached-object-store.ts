import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { ObjectStore, ObjectStoreMetrics, normalizeObjectKey } from "./object-store.js";

export interface DisposableCacheStats {
  hits: number;
  misses: number;
  evictions: number;
  entries: number;
  bytes: number;
  maxBytes: number;
  cacheWriteErrorsIgnored: number;
}

/**
 * Ephemeral, bounded-LRU local disk cache wrapping a durable ObjectStore (S3/R2).
 * - S3 is the ONLY source of truth (`put`, `delete`, `exists`, `listPrefix` always hit S3).
 * - Local `cacheDir` can be wiped (`rm -rf`) at any moment without data loss or request errors.
 */
export class DisposableDiskCacheObjectStore implements ObjectStore {
  public readonly cacheDir: string;
  public readonly maxCacheBytes: number;
  private readonly lru = new Map<string, number>(); // key -> byteLen (insertion order = LRU -> MRU)
  private totalBytes = 0;
  private readonly backfilling = new Set<string>();
  public readonly cacheStats: DisposableCacheStats;

  constructor(
    public readonly durable: ObjectStore,
    cacheDir: string,
    maxCacheBytes = 256 * 1024 * 1024,
  ) {
    this.cacheDir = path.resolve(cacheDir);
    this.maxCacheBytes = Math.max(1024 * 1024, maxCacheBytes);
    this.cacheStats = {
      hits: 0,
      misses: 0,
      evictions: 0,
      entries: 0,
      bytes: 0,
      maxBytes: this.maxCacheBytes,
      cacheWriteErrorsIgnored: 0,
    };
  }

  get metrics(): ObjectStoreMetrics {
    return this.durable.metrics;
  }

  private cacheFilePath(normKey: string): string {
    // Shard by SHA-256 of normalized key so directory tree stays flat & collision-free
    const digest = crypto.createHash("sha256").update(normKey).digest("hex");
    return path.join(this.cacheDir, digest.slice(0, 2), `${digest}.cache`);
  }

  private touchLru(normKey: string, size: number): void {
    const prev = this.lru.get(normKey);
    if (prev !== undefined) {
      this.totalBytes -= prev;
      this.lru.delete(normKey);
    }
    this.lru.set(normKey, size);
    this.totalBytes += size;
    this.syncCounters();
  }

  private removeLruEntry(normKey: string): void {
    const prev = this.lru.get(normKey);
    if (prev !== undefined) {
      this.totalBytes -= prev;
      this.lru.delete(normKey);
      this.syncCounters();
    }
  }

  private syncCounters(): void {
    this.cacheStats.entries = this.lru.size;
    this.cacheStats.bytes = Math.max(0, this.totalBytes);
  }

  private async evictIfNeeded(): Promise<void> {
    while (this.totalBytes > this.maxCacheBytes && this.lru.size > 0) {
      const oldestKey = this.lru.keys().next().value as string | undefined;
      if (!oldestKey) break;
      this.removeLruEntry(oldestKey);
      this.cacheStats.evictions++;
      await fsp.unlink(this.cacheFilePath(oldestKey)).catch(() => {});
    }
  }

  private async writeCacheBestEffort(normKey: string, data: Uint8Array): Promise<void> {
    if (data.byteLength > this.maxCacheBytes) return;
    const dst = this.cacheFilePath(normKey);
    const dir = path.dirname(dst);
    const tmp = path.join(dir, `.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`);
    try {
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(tmp, data);
      await fsp.rename(tmp, dst);
      this.touchLru(normKey, data.byteLength);
      await this.evictIfNeeded();
    } catch {
      this.cacheStats.cacheWriteErrorsIgnored++;
      await fsp.unlink(tmp).catch(() => {});
    }
  }

  private triggerBackfill(normKey: string): void {
    if (this.backfilling.has(normKey)) return;
    this.backfilling.add(normKey);
    void (async () => {
      try {
        const full = await this.durable.get(normKey);
        await this.writeCacheBestEffort(normKey, full);
      } catch {
        // Ignore background backfill failure; S3 remains authoritative
      } finally {
        this.backfilling.delete(normKey);
      }
    })();
  }

  /**
   * Delete the entire local cache directory (`rm -rf`) to simulate stateless node drift or disk purge.
   */
  async wipeCache(): Promise<void> {
    this.lru.clear();
    this.totalBytes = 0;
    this.syncCounters();
    await fsp.rm(this.cacheDir, { recursive: true, force: true });
  }

  async put(key: string, data: Uint8Array): Promise<void> {
    const norm = normalizeObjectKey(key);
    // Durable S3 write MUST succeed first!
    await this.durable.put(norm, data);
    // Ephemeral local cache populate (best-effort)
    await this.writeCacheBestEffort(norm, data);
  }

  async get(key: string): Promise<Uint8Array> {
    const norm = normalizeObjectKey(key);
    const dst = this.cacheFilePath(norm);
    try {
      const buf = await fsp.readFile(dst);
      this.touchLru(norm, buf.byteLength);
      this.cacheStats.hits++;
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } catch {
      this.removeLruEntry(norm);
    }

    this.cacheStats.misses++;
    const data = await this.durable.get(norm);
    await this.writeCacheBestEffort(norm, data);
    return data;
  }

  async getRange(key: string, offset: number, len: number): Promise<Uint8Array> {
    if (len === 0) return new Uint8Array(0);
    const norm = normalizeObjectKey(key);
    const dst = this.cacheFilePath(norm);
    let fh: fsp.FileHandle | undefined;
    try {
      fh = await fsp.open(dst, "r");
      const out = Buffer.allocUnsafe(len);
      let pos = 0;
      while (pos < len) {
        const r = await fh.read(out, pos, len - pos, offset + pos);
        if (r.bytesRead === 0) {
          throw new Error("Short cache read");
        }
        pos += r.bytesRead;
      }
      const st = await fh.stat();
      this.touchLru(norm, st.size);
      this.cacheStats.hits++;
      return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
    } catch {
      this.removeLruEntry(norm);
    } finally {
      if (fh) await fh.close().catch(() => {});
    }

    this.cacheStats.misses++;
    const slice = await this.durable.getRange(norm, offset, len);
    // Best-effort warm local cache in background so subsequent sequential ranges hit disk
    this.triggerBackfill(norm);
    return slice;
  }

  async delete(key: string): Promise<void> {
    const norm = normalizeObjectKey(key);
    await this.durable.delete(norm);
    this.removeLruEntry(norm);
    await fsp.unlink(this.cacheFilePath(norm)).catch(() => {});
  }

  exists(key: string): Promise<boolean> {
    return this.durable.exists(key);
  }

  listPrefix(prefix: string): Promise<string[]> {
    return this.durable.listPrefix(prefix);
  }

  async getStream(key: string): Promise<AsyncIterable<Uint8Array> | null> {
    const norm = normalizeObjectKey(key);
    const dst = this.cacheFilePath(norm);
    try {
      const fh = await fsp.open(dst, "r");
      const st = await fh.stat();
      if (!st.isFile()) {
        await fh.close().catch(() => {});
      } else {
        this.touchLru(norm, st.size);
        this.cacheStats.hits++;
        return fh.createReadStream({ highWaterMark: 64 * 1024, autoClose: true });
      }
    } catch {
      this.removeLruEntry(norm);
    }

    this.cacheStats.misses++;
    const s3Stream = await this.durable.getStream(norm);
    if (!s3Stream) return null;
    const streamSource: AsyncIterable<Uint8Array> = s3Stream;

    const dir = path.dirname(dst);
    const tmp = path.join(dir, `.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`);
    let tmpFh: fsp.FileHandle | undefined;
    let totalLen = 0;
    let cacheOk = true;
    const self = this;

    async function* teeStream(): AsyncIterable<Uint8Array> {
      try {
        try {
          await fsp.mkdir(dir, { recursive: true });
          tmpFh = await fsp.open(tmp, "wx", 0o644);
        } catch {
          cacheOk = false;
        }

        for await (const chunk of streamSource) {
          if (cacheOk && tmpFh) {
            try {
              await tmpFh.write(chunk);
              totalLen += chunk.byteLength;
            } catch {
              cacheOk = false;
              await tmpFh.close().catch(() => {});
              tmpFh = undefined;
              await fsp.unlink(tmp).catch(() => {});
            }
          }
          yield chunk;
        }

        if (cacheOk && tmpFh) {
          try {
            await tmpFh.close();
            tmpFh = undefined;
            if (totalLen <= self.maxCacheBytes) {
              await fsp.rename(tmp, dst);
              self.touchLru(norm, totalLen);
              await self.evictIfNeeded();
            } else {
              await fsp.unlink(tmp).catch(() => {});
            }
          } catch {
            self.cacheStats.cacheWriteErrorsIgnored++;
            await fsp.unlink(tmp).catch(() => {});
          }
        }
      } finally {
        if (tmpFh) {
          await tmpFh.close().catch(() => {});
          await fsp.unlink(tmp).catch(() => {});
        }
      }
    }

    return teeStream();
  }
}
