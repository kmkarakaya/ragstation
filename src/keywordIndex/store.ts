import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { assertDatabaseWritable } from "../db/writableCheck.js";
import { normalizeForKeywords } from "./normalize.js";

export type KeywordChunk = { id: string; sourcePath: string; title: string; text: string };
/** `rank` 1 = best match. */
export type KeywordHit = { id: string; rank: number };

export interface KeywordIndex {
  /** Idempotent. */
  createTable(physicalCollection: string): void;
  hasTable(physicalCollection: string): boolean;
  /** Creates the table when missing; all chunks in one transaction. */
  addChunks(physicalCollection: string, chunks: KeywordChunk[]): void;
  /** Number of rows deleted; 0 when there is no table. */
  deleteBySourcePath(physicalCollection: string, sourcePath: string): number;
  /** No-op when the table is missing. */
  dropTable(physicalCollection: string): void;
  /** Physical collection names that have a table. */
  listTables(): string[];
  /**
   * `ftsQuery` is the output of `buildKeywordQuery`. Empty when there is no table.
   *
   * `sourcePaths` limits the search to those files (the chunk rows' `source_path`, the same stored value the vector
   * store filters on): the condition is part of the SQL `WHERE`, before the ranking and the `LIMIT`, so the hits are
   * the ranked ones of the named files alone and the limit still fills up. An empty list has no hits at all (never
   * every file); undefined searches the whole collection.
   */
  search(physicalCollection: string, ftsQuery: string, limit: number, sourcePaths?: readonly string[]): KeywordHit[];
  close(): void;
}

type SqliteDatabase = InstanceType<typeof Database>;

/** The rows of a keyword search as ranked hits: the best match is rank 1, a chunk that came back twice counts once. */
function hitsOf(rows: { chunk_id: string }[]): KeywordHit[] {
  const seen = new Set<string>();
  const hits: KeywordHit[] = [];
  for (const row of rows) {
    if (seen.has(row.chunk_id)) continue;
    seen.add(row.chunk_id);
    hits.push({ id: row.chunk_id, rank: hits.length + 1 });
  }
  return hits;
}

/** Where the keyword index lives: next to the registry. */
export function keywordIndexPath(registryPath: string): string {
  return path.join(path.dirname(registryPath), "keyword-index.sqlite");
}

/** The FTS table name for a physical collection: only this generated hex name is ever put into SQL. */
function tableNameFor(physicalCollection: string): string {
  return `kw_${createHash("sha1").update(physicalCollection).digest("hex").slice(0, 24)}`;
}

export class SqliteKeywordIndex implements KeywordIndex {
  private readonly db: SqliteDatabase;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    // The default rollback journal, like the registry: WAL needs a shared-memory file, which fails on some
    // bind mounts (Docker Desktop on Windows and macOS).
    this.db = new Database(dbPath);
    try {
      // A file SQLite can open but not write (issue #37) would only fail later, in the middle of an index job.
      assertDatabaseWritable(this.db, dbPath);
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS keyword_tables (
        physical_collection TEXT PRIMARY KEY,
        table_name TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      )
    `);
  }

  createTable(physicalCollection: string): void {
    this.ensureTable(physicalCollection);
  }

  hasTable(physicalCollection: string): boolean {
    return this.findTable(physicalCollection) !== undefined;
  }

  addChunks(physicalCollection: string, chunks: KeywordChunk[]): void {
    const write = this.db.transaction(() => {
      const table = this.ensureTable(physicalCollection);
      const insert = this.db.prepare(`INSERT INTO ${table} (chunk_id, source_path, body) VALUES (?, ?, ?)`);
      for (const chunk of chunks) {
        insert.run(chunk.id, chunk.sourcePath, normalizeForKeywords(`${chunk.title}\n${chunk.text}`));
      }
    });
    write();
  }

  deleteBySourcePath(physicalCollection: string, sourcePath: string): number {
    const table = this.findTable(physicalCollection);
    if (!table) return 0;
    return this.db.prepare(`DELETE FROM ${table} WHERE source_path = ?`).run(sourcePath).changes;
  }

  dropTable(physicalCollection: string): void {
    const drop = this.db.transaction(() => {
      const table = this.findTable(physicalCollection);
      if (!table) return;
      this.db.exec(`DROP TABLE IF EXISTS ${table}`);
      this.db.prepare("DELETE FROM keyword_tables WHERE physical_collection = ?").run(physicalCollection);
    });
    drop();
  }

  listTables(): string[] {
    const rows = this.db
      .prepare("SELECT physical_collection FROM keyword_tables ORDER BY physical_collection")
      .all() as { physical_collection: string }[];
    return rows.map((row) => row.physical_collection);
  }

  search(physicalCollection: string, ftsQuery: string, limit: number, sourcePaths?: readonly string[]): KeywordHit[] {
    const table = this.findTable(physicalCollection);
    if (!table) return [];
    // A file-limited search: the files are a condition on the unindexed `source_path` column, applied to the rows
    // the FTS index matched, before the ranking and the LIMIT (one bound parameter per file, as everywhere here).
    if (sourcePaths !== undefined) {
      if (sourcePaths.length === 0) return [];
      const placeholders = sourcePaths.map(() => "?").join(", ");
      const rows = this.db
        .prepare(`SELECT chunk_id FROM ${table} WHERE ${table} MATCH ? AND source_path IN (${placeholders}) ORDER BY bm25(${table}) LIMIT ?`)
        .all(ftsQuery, ...sourcePaths, limit) as { chunk_id: string }[];
      return hitsOf(rows);
    }
    const rows = this.db
      .prepare(`SELECT chunk_id FROM ${table} WHERE ${table} MATCH ? ORDER BY bm25(${table}) LIMIT ?`)
      .all(ftsQuery, limit) as { chunk_id: string }[];
    return hitsOf(rows);
  }

  close(): void {
    this.db.close();
  }

  private findTable(physicalCollection: string): string | undefined {
    const row = this.db
      .prepare("SELECT table_name FROM keyword_tables WHERE physical_collection = ?")
      .get(physicalCollection) as { table_name: string } | undefined;
    return row?.table_name;
  }

  private ensureTable(physicalCollection: string): string {
    const existing = this.findTable(physicalCollection);
    if (existing) return existing;
    const table = tableNameFor(physicalCollection);
    const create = this.db.transaction(() => {
      this.db.exec(
        `CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING fts5(chunk_id UNINDEXED, source_path UNINDEXED, body, tokenize = 'unicode61 remove_diacritics 2')`,
      );
      this.db
        .prepare("INSERT OR IGNORE INTO keyword_tables (physical_collection, table_name, created_at) VALUES (?, ?, ?)")
        .run(physicalCollection, table, new Date().toISOString());
    });
    create();
    return table;
  }
}
