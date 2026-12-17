import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { DatabaseNotWritableError, assertDatabaseWritable } from "../src/db/writableCheck.js";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import { SqliteKeywordIndex } from "../src/keywordIndex/store.js";

// Docker runs as root and root ignores the permission bits, so a read-only file is writable for it: the test
// cannot say anything there. Every other platform (Linux CI as a normal user, Windows) honours the bits.
const IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;

function tempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "ragstation-writable-"));
}

function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** A file with one table and one row: content the check has to leave alone. */
function makeFile(file: string): void {
  const db = new Database(file);
  db.exec("CREATE TABLE collections (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'ready')");
  db.prepare("INSERT INTO collections (id) VALUES (?)").run("c1");
  db.close();
}

/** Windows refuses to delete a read-only file, so every file goes back to writable before the folder is removed. */
function cleanup(dir: string): void {
  for (const name of readdirSync(dir)) {
    const target = path.join(dir, name);
    if (statSync(target).isFile()) chmodSync(target, 0o666);
  }
  rmSync(dir, { recursive: true, force: true });
}

describe("assertDatabaseWritable", () => {
  it("passes on a writable file and leaves it exactly as it was", () => {
    const dir = tempDir();
    try {
      const file = path.join(dir, "registry.sqlite");
      makeFile(file);
      const before = sha256(file);

      const db = new Database(file);
      assertDatabaseWritable(db, file);
      db.close();

      assert.equal(sha256(file), before, "the check changed the file");
      // The probe is rolled back: no table, no journal left next to the database.
      const after = new Database(file);
      assert.deepEqual(after.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all(), [{ name: "collections" }]);
      const row = after.prepare("SELECT status FROM collections WHERE id = 'c1'").get() as { status: string } | undefined;
      assert.equal(row?.status, "ready");
      after.close();
      assert.deepEqual(readdirSync(dir).filter((name) => name !== "registry.sqlite"), []);
    } finally {
      cleanup(dir);
    }
  });

  it("fails with an error naming the file when the file cannot be written", (t) => {
    if (IS_ROOT) {
      t.skip("running as root: the permission bits are ignored");
      return;
    }
    const dir = tempDir();
    try {
      const file = path.join(dir, "registry.sqlite");
      makeFile(file);
      const before = sha256(file);
      chmodSync(file, 0o444);

      const db = new Database(file);
      assert.throws(() => assertDatabaseWritable(db, file), (error: unknown) => {
        assert.ok(error instanceof DatabaseNotWritableError, `expected a DatabaseNotWritableError, got ${String(error)}`);
        assert.equal(error.dbPath, file);
        assert.ok(error.message.includes(file), `the message must name ${file}`);
        assert.match(error.message, /cannot write its SQLite file/);
        assert.match(String(error.cause), /readonly|read-only|unable to open database file/i);
        return true;
      });
      db.close();
      assert.equal(sha256(file), before, "the failed check changed the file");

      // The very same file passes again once it is writable (a late permission, the issue #37 case).
      chmodSync(file, 0o666);
      const reopened = new Database(file);
      assertDatabaseWritable(reopened, file);
      reopened.close();
    } finally {
      cleanup(dir);
    }
  });

  it("does not check an in-memory database", () => {
    const db = new Database(":memory:");
    assert.doesNotThrow(() => assertDatabaseWritable(db, ":memory:"));
    db.close();
  });

  it("is what the registry and the keyword index fail with on a read-only file", (t) => {
    if (IS_ROOT) {
      t.skip("running as root: the permission bits are ignored");
      return;
    }
    const dir = tempDir();
    try {
      const registryPath = path.join(dir, "registry.sqlite");
      createSqliteCollectionRegistry({ dbPath: registryPath }).close?.();
      const keywordPath = path.join(dir, "keyword-index.sqlite");
      new SqliteKeywordIndex(keywordPath).close();
      assert.ok(existsSync(registryPath) && existsSync(keywordPath));

      chmodSync(registryPath, 0o444);
      chmodSync(keywordPath, 0o444);
      assert.throws(() => createSqliteCollectionRegistry({ dbPath: registryPath }), DatabaseNotWritableError);
      assert.throws(() => new SqliteKeywordIndex(keywordPath), DatabaseNotWritableError);
    } finally {
      cleanup(dir);
    }
  });
});
