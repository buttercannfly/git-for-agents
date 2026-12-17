import { ObjectStore, ObjectStoreMetrics } from "./object-store.js";

export type FaultPhase = "beforePut" | "afterPut" | "beforeGet" | "beforeGetRange" | "beforeDelete";

export interface FaultTraceEntry {
  phase: FaultPhase;
  key: string;
  ts: number;
}

export interface FaultHooks {
  beforePut?: (key: string, data: Uint8Array) => Promise<void> | void;
  afterPut?: (key: string, data: Uint8Array) => Promise<void> | void;
  beforeGet?: (key: string) => Promise<void> | void;
  beforeGetRange?: (key: string, offset: number, len: number) => Promise<void> | void;
  beforeDelete?: (key: string) => Promise<void> | void;
}

/**
 * Programmable fault-injecting ObjectStore wrapper for crash-consistency simulations.
 */
export class FaultyObjectStore implements ObjectStore {
  public hooks: FaultHooks = {};
  public readonly trace: FaultTraceEntry[] = [];

  constructor(public readonly inner: ObjectStore) {}

  get metrics(): ObjectStoreMetrics {
    return this.inner.metrics;
  }

  clearHooks(): void {
    this.hooks = {};
  }

  async put(key: string, data: Uint8Array): Promise<void> {
    this.trace.push({ phase: "beforePut", key, ts: Date.now() });
    if (this.hooks.beforePut) {
      await this.hooks.beforePut(key, data);
    }
    await this.inner.put(key, data);
    this.trace.push({ phase: "afterPut", key, ts: Date.now() });
    if (this.hooks.afterPut) {
      await this.hooks.afterPut(key, data);
    }
  }

  async get(key: string): Promise<Uint8Array> {
    this.trace.push({ phase: "beforeGet", key, ts: Date.now() });
    if (this.hooks.beforeGet) {
      await this.hooks.beforeGet(key);
    }
    return this.inner.get(key);
  }

  async getRange(key: string, offset: number, len: number): Promise<Uint8Array> {
    this.trace.push({ phase: "beforeGetRange", key, ts: Date.now() });
    if (this.hooks.beforeGetRange) {
      await this.hooks.beforeGetRange(key, offset, len);
    }
    return this.inner.getRange(key, offset, len);
  }

  async delete(key: string): Promise<void> {
    this.trace.push({ phase: "beforeDelete", key, ts: Date.now() });
    if (this.hooks.beforeDelete) {
      await this.hooks.beforeDelete(key);
    }
    return this.inner.delete(key);
  }

  listPrefix(prefix: string): Promise<string[]> {
    return this.inner.listPrefix(prefix);
  }

  exists(key: string): Promise<boolean> {
    return this.inner.exists(key);
  }

  getStream(key: string): Promise<AsyncIterable<Uint8Array> | null> {
    return this.inner.getStream(key);
  }
}
