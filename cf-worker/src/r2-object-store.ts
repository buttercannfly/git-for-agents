import {
  ObjectNotFoundError,
  ObjectStore,
  ObjectStoreMetrics,
  normalizeObjectKey,
  normalizePrefix,
} from "../../src/storage/object-store.js";

export interface ListedR2Object {
  key: string;
  uploadedMs: number;
  size: number;
}

/**
 * Direct Cloudflare R2 implementation of `ObjectStore`.
 * Zero local durable storage; `getRange` maps directly to R2 native Range reads.
 */
export class R2ObjectStore implements ObjectStore {
  public readonly metrics: ObjectStoreMetrics = {
    puts: 0,
    putBytes: 0,
    gets: 0,
    getBytes: 0,
    getRanges: 0,
    rangeBytes: 0,
    deletes: 0,
    streamHits: 0,
  };

  constructor(private readonly bucket: R2Bucket) {}

  async put(key: string, data: Uint8Array): Promise<void> {
    const norm = normalizeObjectKey(key);
    await this.bucket.put(norm, data);
    this.metrics.puts++;
    this.metrics.putBytes += data.byteLength;
  }

  async get(key: string): Promise<Uint8Array> {
    const norm = normalizeObjectKey(key);
    const obj = await this.bucket.get(norm);
    if (!obj) {
      throw new ObjectNotFoundError(key);
    }
    const buf = new Uint8Array(await obj.arrayBuffer());
    this.metrics.gets++;
    this.metrics.getBytes += buf.byteLength;
    return buf;
  }

  async getRange(key: string, offset: number, len: number): Promise<Uint8Array> {
    const norm = normalizeObjectKey(key);
    if (offset < 0 || len < 0) {
      throw new Error(`Invalid negative range (${offset}, ${len}) for ${key}`);
    }
    if (len === 0) {
      this.metrics.getRanges++;
      return new Uint8Array(0);
    }
    const obj = await this.bucket.get(norm, { range: { offset, length: len } });
    if (!obj) {
      throw new ObjectNotFoundError(key);
    }
    const buf = new Uint8Array(await obj.arrayBuffer());
    this.metrics.getRanges++;
    this.metrics.rangeBytes += buf.byteLength;
    return buf;
  }

  async delete(key: string): Promise<void> {
    const norm = normalizeObjectKey(key);
    await this.bucket.delete(norm);
    this.metrics.deletes++;
  }

  async exists(key: string): Promise<boolean> {
    const norm = normalizeObjectKey(key);
    const head = await this.bucket.head(norm);
    return head !== null;
  }

  async listPrefix(prefix: string): Promise<string[]> {
    const listed = await this.listWithUploaded(prefix);
    return listed.map((item) => item.key);
  }

  async listWithUploaded(prefix: string): Promise<ListedR2Object[]> {
    const norm = normalizePrefix(prefix);
    const out: ListedR2Object[] = [];
    let cursor: string | undefined;

    while (true) {
      const res = await this.bucket.list({
        prefix: norm || undefined,
        cursor,
        limit: 1000,
      });
      for (const obj of res.objects) {
        out.push({
          key: obj.key,
          uploadedMs: obj.uploaded.getTime(),
          size: obj.size,
        });
      }
      if (!res.truncated) break;
      cursor = res.cursor;
    }

    out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return out;
  }

  async getStream(key: string): Promise<AsyncIterable<Uint8Array> | null> {
    const norm = normalizeObjectKey(key);
    const obj = await this.bucket.get(norm);
    if (!obj || !obj.body) {
      return null;
    }
    this.metrics.streamHits++;
    const reader = obj.body.getReader();
    async function* gen(): AsyncIterable<Uint8Array> {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            yield value;
          }
        }
      } finally {
        reader.releaseLock();
      }
    }
    return gen();
  }
}
