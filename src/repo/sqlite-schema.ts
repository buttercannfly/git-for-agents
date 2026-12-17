import type { DatabaseSync } from "node:sqlite";

export const REPO_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS refs (
  name       TEXT PRIMARY KEY,
  oid        BLOB NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS packs (
  pack_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  is_inline    INTEGER NOT NULL,
  object_key   TEXT,
  byte_len     INTEGER NOT NULL,
  object_count INTEGER NOT NULL,
  pack_sha1    BLOB NOT NULL,
  created_at   INTEGER NOT NULL,
  data         BLOB
);

CREATE TABLE IF NOT EXISTS objects (
  oid            BLOB PRIMARY KEY,
  obj_type       INTEGER NOT NULL,
  raw_len        INTEGER NOT NULL,
  entry_size     INTEGER NOT NULL,
  pack_id        INTEGER NOT NULL REFERENCES packs(pack_id),
  zlib_offset    INTEGER NOT NULL,
  zlib_len       INTEGER NOT NULL,
  is_delta       INTEGER NOT NULL DEFAULT 0,
  delta_base_oid BLOB
);

CREATE INDEX IF NOT EXISTS idx_objects_pack_loc ON objects(pack_id, zlib_offset);

CREATE TABLE IF NOT EXISTS commits (
  oid          BLOB PRIMARY KEY,
  tree_oid     BLOB NOT NULL,
  generation   INTEGER NOT NULL,
  parents      BLOB NOT NULL,
  committer_ts INTEGER NOT NULL
);
`;

export function initRepoSchema(db: DatabaseSync): void {
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = FULL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 10000;");
  db.exec(REPO_SCHEMA_SQL);

  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('head', 'refs/heads/main')").run();
  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '1')").run();
  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('refs_version', '')").run();
}
