import crypto from "node:crypto";
import { bytesToHex } from "../../src/git/oid.js";

export interface DoRefsSnapshot {
  head: string;
  refs: Array<{ name: string; oidHex: string }>;
  refsVersion: string;
}

/**
 * Convert a possibly sub-sliced Uint8Array into a standalone exact-length ArrayBuffer
 * suitable for Cloudflare Durable Object SqlStorage BLOB binding.
 */
export function toSqlBlob(u8: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(u8.byteLength);
  copy.set(u8);
  return copy.buffer;
}

export function fromSqlBlob(val: unknown): Uint8Array {
  if (val instanceof Uint8Array) return val;
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  if (ArrayBuffer.isView(val)) {
    return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  }
  throw new Error(`Expected SQLite BLOB (ArrayBuffer/Uint8Array), got ${typeof val}`);
}

export function computeRefsVersion(
  head: string,
  refs: ReadonlyArray<{ name: string; oidHex: string }>,
): string {
  const hash = crypto.createHash("sha1");
  hash.update(`head:${head}\n`);
  const sorted = [...refs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const r of sorted) {
    hash.update(`${r.name}:${r.oidHex}\n`);
  }
  return hash.digest("hex");
}

const DO_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS refs (
    name       TEXT PRIMARY KEY,
    oid        BLOB NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS packs (
    pack_id      INTEGER PRIMARY KEY AUTOINCREMENT,
    is_inline    INTEGER NOT NULL,
    object_key   TEXT,
    byte_len     INTEGER NOT NULL,
    object_count INTEGER NOT NULL,
    pack_sha1    BLOB NOT NULL,
    created_at   INTEGER NOT NULL,
    data         BLOB
  )`,
  `CREATE TABLE IF NOT EXISTS objects (
    oid            BLOB PRIMARY KEY,
    obj_type       INTEGER NOT NULL,
    raw_len        INTEGER NOT NULL,
    entry_size     INTEGER NOT NULL,
    pack_id        INTEGER NOT NULL REFERENCES packs(pack_id),
    zlib_offset    INTEGER NOT NULL,
    zlib_len       INTEGER NOT NULL,
    is_delta       INTEGER NOT NULL DEFAULT 0,
    delta_base_oid BLOB
  )`,
  `CREATE INDEX IF NOT EXISTS idx_objects_pack_loc ON objects(pack_id, zlib_offset)`,
  `CREATE TABLE IF NOT EXISTS commits (
    oid          BLOB PRIMARY KEY,
    tree_oid     BLOB NOT NULL,
    generation   INTEGER NOT NULL,
    parents      BLOB NOT NULL,
    committer_ts INTEGER NOT NULL
  )`,
];

export function initDoRepoSchema(sql: SqlStorage): void {
  for (const stmt of DO_SCHEMA_STATEMENTS) {
    sql.exec(stmt);
  }
  sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('head', 'refs/heads/main')");
  sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '1')");
  sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('refs_version', '')");
}

export function readDoRefsSnapshot(sql: SqlStorage): DoRefsSnapshot {
  const headRows = sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'head'").toArray();
  const head = headRows[0]?.value ?? "refs/heads/main";
  const rows = sql.exec<{ name: string; oid: ArrayBuffer }>("SELECT name, oid FROM refs ORDER BY name ASC").toArray();
  const refs = rows.map((r) => ({
    name: r.name,
    oidHex: bytesToHex(fromSqlBlob(r.oid)),
  }));
  const rvRows = sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'refs_version'").toArray();
  const refsVersion = rvRows[0]?.value ? rvRows[0].value : computeRefsVersion(head, refs);
  return { head, refs, refsVersion };
}
