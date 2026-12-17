import fsp from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { initRepoSchema } from "./sqlite-schema.js";

/**
 * Per-repository SQLite WAL connection manager:
 * - 1 writer connection (used exclusively by the repo Write Actor)
 * - N read-only WAL connections (lock-free concurrent snapshot reads)
 */
export class SqlitePool {
  public readonly writer: DatabaseSync;
  private readonly allReaders: DatabaseSync[] = [];
  private readonly idleReaders: DatabaseSync[] = [];
  private readonly waiters: Array<(db: DatabaseSync) => void> = [];
  private activeReaders = 0;
  private closed = false;
  public readQueryCount = 0;

  private constructor(
    public readonly dbPath: string,
    writer: DatabaseSync,
    readers: DatabaseSync[],
  ) {
    this.writer = writer;
    this.allReaders = readers;
    this.idleReaders = [...readers];
  }

  static async open(dbPath: string, readPoolSize: number): Promise<SqlitePool> {
    await fsp.mkdir(path.dirname(dbPath), { recursive: true });
    const writer = new DatabaseSync(dbPath, { timeout: 10000 });
    initRepoSchema(writer);

    const readers: DatabaseSync[] = [];
    const count = Math.max(1, readPoolSize);
    for (let i = 0; i < count; i++) {
      const r = new DatabaseSync(dbPath, { readOnly: true, timeout: 10000 });
      r.exec("PRAGMA busy_timeout = 10000;");
      readers.push(r);
    }

    return new SqlitePool(dbPath, writer, readers);
  }

  private async acquireReader(): Promise<DatabaseSync> {
    if (this.closed) {
      throw new Error(`SqlitePool for ${this.dbPath} is closed`);
    }
    const idle = this.idleReaders.pop();
    if (idle) {
      this.activeReaders++;
      return idle;
    }
    return new Promise<DatabaseSync>((resolve, reject) => {
      if (this.closed) {
        reject(new Error(`SqlitePool for ${this.dbPath} is closed`));
        return;
      }
      this.waiters.push((db) => {
        this.activeReaders++;
        resolve(db);
      });
    });
  }

  private releaseReader(db: DatabaseSync): void {
    this.activeReaders--;
    const next = this.waiters.shift();
    if (next) {
      next(db);
    } else {
      this.idleReaders.push(db);
    }
  }

  /**
   * Run a read operation inside a WAL snapshot transaction (`BEGIN DEFERRED` + initial read)
   * so concurrent WriteActor commits or `flushInlinePacks()` deletions cannot mutate rows mid-read.
   */
  async withReadSnapshot<T>(fn: (db: DatabaseSync) => Promise<T> | T): Promise<T> {
    const db = await this.acquireReader();
    let inTx = false;
    try {
      db.exec("BEGIN DEFERRED;");
      inTx = true;
      // Establish the WAL read snapshot immediately via a fast meta lookup
      db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
      this.readQueryCount++;
      const result = await fn(db);
      db.exec("COMMIT;");
      inTx = false;
      return result;
    } catch (err) {
      if (inTx) {
        try {
          db.exec("ROLLBACK;");
        } catch {
          // ignore rollback error
        }
      }
      throw err;
    } finally {
      this.releaseReader(db);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    // Wait briefly for active readers to finish naturally
    const deadline = Date.now() + 5000;
    while (this.activeReaders > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }

    for (const r of this.allReaders) {
      try {
        r.close();
      } catch {
        // ignore close errors
      }
    }
    this.allReaders.length = 0;
    this.idleReaders.length = 0;

    try {
      this.writer.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // ignore if checkpoint skipped
    }
    try {
      this.writer.close();
    } catch {
      // ignore close errors
    }
  }
}
