export class ObjectNotFoundError extends Error {
  constructor(public readonly key: string) {
    super(`Object not found: ${key}`);
    this.name = "ObjectNotFoundError";
  }
}

export interface ObjectStoreMetrics {
  puts: number;
  putBytes: number;
  gets: number;
  getBytes: number;
  getRanges: number;
  rangeBytes: number;
  deletes: number;
  streamHits: number;
}

export interface ObjectStore {
  put(key: string, data: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array>;
  getRange(key: string, offset: number, len: number): Promise<Uint8Array>;
  delete(key: string): Promise<void>;
  listPrefix(prefix: string): Promise<string[]>;
  exists(key: string): Promise<boolean>;
  getStream(key: string): Promise<AsyncIterable<Uint8Array> | null>;
  readonly metrics: ObjectStoreMetrics;
}

export function normalizeObjectKey(key: string): string {
  const cleaned = key.replace(/\\/g, "/");
  if (!cleaned || cleaned.startsWith("/") || cleaned.endsWith("/")) {
    throw new Error(`Invalid object key: ${key}`);
  }
  const parts = cleaned.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === ".." || part.includes("\0")) {
      throw new Error(`Unsafe object key segment in: ${key}`);
    }
  }
  return parts.join("/");
}

export function normalizePrefix(prefix: string): string {
  const cleaned = prefix.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleaned) return "";
  const parts = cleaned.split("/").filter((p) => p.length > 0);
  for (const part of parts) {
    if (part === "." || part === ".." || part.includes("\0")) {
      throw new Error(`Unsafe prefix segment in: ${prefix}`);
    }
  }
  return parts.join("/") + (cleaned.endsWith("/") ? "/" : "");
}

/**
 * In-memory ObjectStore strictly for isolated unit tests.
 */
export class MemoryObjectStore implements ObjectStore {
  private readonly store = new Map<string, Uint8Array>();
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

  async put(key: string, data: Uint8Array): Promise<void> {
    const norm = normalizeObjectKey(key);
    this.store.set(norm, new Uint8Array(data));
    this.metrics.puts++;
    this.metrics.putBytes += data.byteLength;
  }

  async get(key: string): Promise<Uint8Array> {
    const norm = normalizeObjectKey(key);
    const buf = this.store.get(norm);
    if (!buf) throw new ObjectNotFoundError(key);
    this.metrics.gets++;
    this.metrics.getBytes += buf.byteLength;
    return new Uint8Array(buf);
  }

  async getRange(key: string, offset: number, len: number): Promise<Uint8Array> {
    const norm = normalizeObjectKey(key);
    const buf = this.store.get(norm);
    if (!buf) throw new ObjectNotFoundError(key);
    if (offset < 0 || len < 0 || offset + len > buf.byteLength) {
      throw new Error(`Range out of bounds (${offset}+${len} > ${buf.byteLength}) for ${key}`);
    }
    this.metrics.getRanges++;
    this.metrics.rangeBytes += len;
    return new Uint8Array(buf.subarray(offset, offset + len));
  }

  async delete(key: string): Promise<void> {
    const norm = normalizeObjectKey(key);
    if (this.store.delete(norm)) {
      this.metrics.deletes++;
    }
  }

  async exists(key: string): Promise<boolean> {
    return this.store.has(normalizeObjectKey(key));
  }

  async getStream(key: string): Promise<AsyncIterable<Uint8Array> | null> {
    const norm = normalizeObjectKey(key);
    const buf = this.store.get(norm);
    if (!buf) return null;
    this.metrics.streamHits++;
    const copy = new Uint8Array(buf);
    async function* gen(): AsyncIterable<Uint8Array> {
      const chunkSize = 64 * 1024;
      for (let off = 0; off < copy.byteLength; off += chunkSize) {
        yield copy.subarray(off, Math.min(copy.byteLength, off + chunkSize));
      }
    }
    return gen();
  }

  async listPrefix(prefix: string): Promise<string[]> {
    const norm = normalizePrefix(prefix);
    const out: string[] = [];
    for (const k of this.store.keys()) {
      if (!norm || k.startsWith(norm)) out.push(k);
    }
    out.sort();
    return out;
  }
}
