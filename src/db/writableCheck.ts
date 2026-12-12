import type Database from "better-sqlite3";

/**
 * SQLite errors that mean "this connection cannot write": the file or its folder is read-only (the Docker Desktop
 * bind-mount case of issue #37), the disk is full, or the journal cannot be created. Anything else (a locked
 * database, a malformed image) is not a writability problem and is passed through unchanged.
 */
const NOT_WRITABLE = /readonly|read-only|unable to open database file|disk is full|disk I\/O error/i;

/** The table the probe creates; it is rolled back, so it never exists afterwards. */
const PROBE_TABLE = "ragstation_write_probe";

/** How long the probe waits for a write lock held by another process (the registry sets no busy timeout). */
const PROBE_BUSY_TIMEOUT_MS = 5_000;

/**
 * Raised when a SQLite file opens but cannot be written: RAGStation stops instead of serving with a database it
 * cannot save to (issue #37). The message names the file and what to check.
 */
export class DatabaseNotWritableError extends Error {
  readonly dbPath: string;

  constructor(dbPath: string, cause: unknown) {
    super(formatNotWritable(dbPath, cause), cause instanceof Error ? { cause } : undefined);
    this.name = "DatabaseNotWritableError";
    this.dbPath = dbPath;
  }
}

function formatNotWritable(dbPath: string, cause: unknown): string {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return [
    "RAGStation cannot write its SQLite file:",
    "",
    `    ${dbPath}`,
    "",
    `SQLite said: ${reason}`,
    "",
    "The file opened read-only, so nothing could be saved (collections, index jobs, users, settings), and the",
    "process stopped instead of running on a database it cannot write.",
    "",
    "What to check:",
    "  - Docker Desktop: the drive the project folder is on is shared (Settings -> Resources -> File sharing)",
    "    and its permission prompt was accepted. On the first `docker compose up -d` it is often not in place",
    "    yet when the server starts, which is why a restart fixes it.",
    "  - the folder holding the file is a local mount that allows writing, not a read-only or network one;",
    "    SQLite writes its journal next to the database, so the folder has to be writable as well.",
    "  - outside Docker, the user running the server owns the file and its folder.",
    "",
    "Restart to retry: when the permission arrives late, the next start writes normally.",
  ].join("\n");
}

/**
 * Proves, right after opening, that a connection can really write: one real write inside a transaction that is
 * rolled back, so the file is left exactly as it was. A read (or a statement SQLite treats as a no-op, such as
 * `CREATE TABLE IF NOT EXISTS` for a table that exists) passes on a file the process cannot write, and the
 * failure would only show up later, in the middle of an index job; `BEGIN IMMEDIATE` alone only takes the lock.
 * Nothing to check for `:memory:`.
 */
export function assertDatabaseWritable(db: Database.Database, dbPath: string): void {
  if (dbPath === ":memory:") return;

  // Another process may hold the write lock at start-up (a CLI index job); wait for it rather than fail.
  const busyTimeout = db.pragma("busy_timeout", { simple: true }) as number;
  db.pragma(`busy_timeout = ${PROBE_BUSY_TIMEOUT_MS}`);
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`CREATE TABLE ${PROBE_TABLE} (value INTEGER NOT NULL)`);
      db.exec("ROLLBACK");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // The transaction is already gone (the write failed before it started).
      }
      if (!(error instanceof Error) || !NOT_WRITABLE.test(error.message)) throw error;
      throw new DatabaseNotWritableError(dbPath, error);
    }
  } finally {
    db.pragma(`busy_timeout = ${busyTimeout}`);
  }
}