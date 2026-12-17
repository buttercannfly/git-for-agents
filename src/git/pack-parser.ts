import { Worker } from "node:worker_threads";
import { PackWorkerResponse, PackWorkerResult, parseAndVerifyPackSync } from "./pack-core.js";
import {
  ExternalReadView,
  PreparedPush,
  RefUpdateCommand,
  preparePushFromParsed,
} from "./push-prepare.js";

export {
  preparePushFromParsed,
  resolveThinEntries,
  type ExternalBaseObject,
  type ExternalReadView,
  type PreparedCommitRow,
  type PreparedPush,
  type RefUpdateCommand,
} from "./push-prepare.js";

interface PendingTask {
  resolve: (res: PackWorkerResult) => void;
  reject: (err: Error) => void;
}

/**
 * Off-lock multi-core Packfile parser pool using Node worker_threads.
 */
export class PackWorkerPool {
  private readonly workers: Worker[] = [];
  private readonly busyWorkers = new Set<Worker>();
  private readonly workerTaskId = new Map<Worker, number>();
  private readonly queue: Array<{
    req: { id: number; packBytes: Uint8Array; maxDeltaDepth: number };
    pending: PendingTask;
  }> = [];
  private readonly inflight = new Map<number, PendingTask>();
  private nextId = 1;
  private closed = false;
  private workerUrl: URL;

  constructor(private readonly size: number) {
    this.workerUrl = new URL("./pack-worker.js", import.meta.url);
    for (let i = 0; i < Math.max(1, size); i++) {
      this.spawnWorker();
    }
  }

  private sanitizeExecArgv(): string[] {
    const out: string[] = [];
    for (let i = 0; i < process.execArgv.length; i++) {
      const arg = process.execArgv[i];
      if (arg === "--input-type" || arg.startsWith("--input-type=")) {
        if (arg === "--input-type") i++;
        continue;
      }
      out.push(arg);
    }
    return out;
  }

  private rejectAssignedTask(w: Worker, reason: Error): void {
    const taskId = this.workerTaskId.get(w);
    this.workerTaskId.delete(w);
    if (taskId !== undefined) {
      const pending = this.inflight.get(taskId);
      this.inflight.delete(taskId);
      if (pending) {
        pending.reject(reason);
      }
    }
  }

  private spawnWorker(): Worker {
    const w = new Worker(this.workerUrl, { execArgv: this.sanitizeExecArgv() });
    w.unref();
    w.on("message", (msg: PackWorkerResponse) => {
      this.busyWorkers.delete(w);
      this.workerTaskId.delete(w);
      w.unref();
      const pending = this.inflight.get(msg.id);
      this.inflight.delete(msg.id);
      if (pending) {
        if (msg.ok) {
          pending.resolve(msg);
        } else {
          pending.reject(new Error(msg.error));
        }
      }
      this.pump();
    });
    w.on("error", (err) => {
      this.busyWorkers.delete(w);
      this.rejectAssignedTask(w, err instanceof Error ? err : new Error(String(err)));
      const idx = this.workers.indexOf(w);
      if (idx >= 0) this.workers.splice(idx, 1);
      if (!this.closed) {
        this.spawnWorker();
      }
      this.pump();
    });
    w.on("exit", (code) => {
      if (this.closed) return;
      this.busyWorkers.delete(w);
      this.rejectAssignedTask(w, new Error(`Pack worker exited unexpectedly with code ${code}`));
      const idx = this.workers.indexOf(w);
      if (idx >= 0) this.workers.splice(idx, 1);
      this.spawnWorker();
      this.pump();
    });
    this.workers.push(w);
    return w;
  }

  private pump(): void {
    if (this.closed) return;
    while (this.queue.length > 0) {
      const idle = this.workers.find((w) => !this.busyWorkers.has(w));
      if (!idle) return;
      const item = this.queue.shift()!;
      this.busyWorkers.add(idle);
      this.workerTaskId.set(idle, item.req.id);
      this.inflight.set(item.req.id, item.pending);
      idle.ref();
      idle.postMessage(item.req);
    }
  }

  async parsePack(packBytes: Uint8Array, maxDeltaDepth: number): Promise<Omit<PackWorkerResult, "id" | "ok">> {
    if (this.closed) {
      return parseAndVerifyPackSync(packBytes, maxDeltaDepth);
    }
    const id = this.nextId++;
    return new Promise<PackWorkerResult>((resolve, reject) => {
      this.queue.push({
        req: { id, packBytes, maxDeltaDepth },
        pending: { resolve, reject },
      });
      this.pump();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    while (this.queue.length > 0) {
      const item = this.queue.shift()!;
      item.pending.reject(new Error("PackWorkerPool closed"));
    }
    for (const [id, pending] of this.inflight.entries()) {
      pending.reject(new Error("PackWorkerPool closed"));
      this.inflight.delete(id);
    }
    await Promise.all(this.workers.map((w) => w.terminate().catch(() => {})));
    this.workers.length = 0;
  }
}

/**
 * Full off-lock push preparation:
 * 1. Multi-core worker parses pack, verifies SHA-1, inflates entries, resolves internal deltas.
 * 2. Resolves thin-pack external REF_DELTA chains using WAL read-only view (depth-checked & cycle-safe).
 * 3. Verifies reachability closure / connectivity for all non-delete ref updates.
 * 4. Computes topological commit generations for the commits table.
 */
export async function prepareIncomingPush(args: {
  workerPool: PackWorkerPool;
  packBytes: Uint8Array | null;
  commands: RefUpdateCommand[];
  atomic: boolean;
  maxDeltaDepth: number;
  readView: ExternalReadView;
}): Promise<Omit<PreparedPush, "isInline" | "objectKey">> {
  const { workerPool, packBytes, commands, atomic, maxDeltaDepth, readView } = args;

  if (!packBytes || packBytes.byteLength === 0) {
    return preparePushFromParsed({
      parsed: null,
      packBytes: null,
      commands,
      atomic,
      maxDeltaDepth,
      readView,
    });
  }

  const parsed = await workerPool.parsePack(packBytes, maxDeltaDepth);
  return preparePushFromParsed({
    parsed,
    packBytes,
    commands,
    atomic,
    maxDeltaDepth,
    readView,
  });
}
