import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import Database from "better-sqlite3";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import type { CollectionRegistry } from "../src/collections/types.js";
import type { RequestContext } from "../src/http/requestContext.js";

const context: RequestContext = { tenantId: "default", userId: "test", requestId: "req-last-release" };

/** Columns this version added; a registry created by the last release (main) does not have them. */
const ADDED_COLUMNS: Array<[table: string, column: string]> = [
  ["index_jobs", "requested_mode"],
  ["index_jobs", "index_mode"],
  ["index_jobs", "full_reason"],
  ["index_jobs", "reused_file_count"],
  ["index_jobs", "reused_chunk_count"],
  ["embedding_services", "max_parallel_requests"],
  ["chat_services", "max_parallel_requests"],
  ["collections", "system_prompt"],
  ["collections", "rerank_model"],
  ["collections", "rerank_candidates"],
  ["collections", "rerank_min_score"],
  ["collections", "hybrid_search"],
  ["collections", "keyword_weight"],
  ["collections", "neighbour_passages"],
  ["collections", "neighbour_window"],
  ["collections", "ocr"],
  ["collections", "ocr_languages"],
  ["collections", "json_mapping"],
  ["operational_logs", "access_key_id"],
  ["operational_logs", "client_ip"],
  ["physical_collections", "vector_store"],
];

/**
 * Columns the last release had and this version removed. Collections stored the folder they read; its column is
 * NOT NULL without a default, so an insert that leaves it out fails until the column is dropped.
 */
const REMOVED_COLLECTION_COLUMNS = ["source_path", "source_kind"];

/**
 * Gives the collections table back the removed columns as the last release defined them. A NOT NULL column without
 * a default cannot be added with ALTER TABLE to a table with rows, so the table is rebuilt (foreign keys off).
 */
function addRemovedCollectionColumns(db: Database.Database): void {
  const current = (db.prepare("PRAGMA table_info(collections)").all() as Array<{ name: string }>).map((column) => column.name);
  const createSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'collections'").get() as { sql: string }).sql;
  const oldSql = createSql
    .replace(/CREATE TABLE (IF NOT EXISTS )?"?collections"?/, "CREATE TABLE collections_last_release")
    .replace(/(active_version TEXT,)/, "$1 source_path TEXT NOT NULL, source_kind TEXT NOT NULL DEFAULT 'folder',");
  assert.notEqual(oldSql, createSql);
  db.pragma("foreign_keys = OFF");
  db.exec(oldSql);
  db.exec(`INSERT INTO collections_last_release (${current.join(", ")}, source_path) SELECT ${current.join(", ")}, 'data/sample' FROM collections`);
  db.exec("DROP TABLE collections");
  db.exec("ALTER TABLE collections_last_release RENAME TO collections");
}

function tableExists(dbPath: string, table: string): boolean {
  const db = new Database(dbPath, { readonly: true });
  try {
    return (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) !== undefined;
  } finally {
    db.close();
  }
}

function columnsOf(dbPath: string, table: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name);
  } finally {
    db.close();
  }
}

describe("a registry created by the last release", () => {
  let tempDir: string | undefined;

  after(async () => {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  it("opens, gains the new columns, loses the removed ones and runs a re-index job and services without SQL errors", async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "rag-last-release-"));
    const dbPath = path.join(tempDir, "registry.sqlite");

    // Build today's schema, then remove what this version added: the registry the last release left behind.
    const fresh = createSqliteCollectionRegistry({ dbPath });
    const serverCollection = await fresh.createCollection(context, {
      displayName: "On an embedding service",
      embeddingProvider: "openai-compatible",
      embeddingServiceId: "ollama-1",
      embeddingModel: "bge-m3",
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 5,
      retrievalDistanceThreshold: 1,
    });
    fresh.close?.();
    const old = new Database(dbPath);
    // The last release stored no id for a collection on the (now removed) "server" embedding service.
    old.prepare("UPDATE collections SET embedding_service_id = NULL, active_embedding_provider = 'openai-compatible', active_embedding_service_id = NULL WHERE id = ?").run(serverCollection.id);
    // The last release had no index on the audit log's key column (an indexed column cannot be dropped).
    old.exec("DROP INDEX IF EXISTS idx_operational_logs_access_key_desc");
    for (const [table, column] of ADDED_COLUMNS) old.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    // Nor did it know per document whether it needs OCR, or which documents are taken out of search.
    old.exec("DROP TABLE IF EXISTS collection_documents");
    old.exec("DROP TABLE IF EXISTS collection_hidden_documents");
    // Nor evaluation questions and runs (the run table's unique index goes with it).
    old.exec("DROP TABLE IF EXISTS collection_eval_questions");
    old.exec("DROP TABLE IF EXISTS collection_eval_runs");
    addRemovedCollectionColumns(old);
    old.close();
    assert.equal(tableExists(dbPath, "collection_documents"), false);
    assert.equal(tableExists(dbPath, "collection_hidden_documents"), false);
    for (const [table, column] of ADDED_COLUMNS) assert.equal(columnsOf(dbPath, table).includes(column), false);
    for (const column of REMOVED_COLLECTION_COLUMNS) assert.ok(columnsOf(dbPath, "collections").includes(column), column);

    const registry: CollectionRegistry = createSqliteCollectionRegistry({ dbPath });
    try {
      for (const [table, column] of ADDED_COLUMNS) assert.ok(columnsOf(dbPath, table).includes(column), `${table}.${column}`);
      // The folder columns are gone, so new collections (which never name a folder) can be inserted.
      for (const column of REMOVED_COLLECTION_COLUMNS) assert.equal(columnsOf(dbPath, "collections").includes(column), false, column);
      // The table this version added is there for the old registry too, and usable at once.
      assert.ok(tableExists(dbPath, "collection_documents"));
      assert.deepEqual(await registry.listDocumentOcrNeeds(context, serverCollection.id), []);
      await registry.recordDocumentOcrNeeds({
        tenantId: context.tenantId,
        collectionId: serverCollection.id,
        files: [{ fileName: "scan.pdf", needed: true, reason: "scanned_pages", sizeBytes: 10, modifiedAt: "2026-12-18T00:00:00.000Z" }],
      });
      assert.deepEqual(await registry.listDocumentOcrNeeds(context, serverCollection.id), [
        { fileName: "scan.pdf", needed: true, reason: "scanned_pages", sizeBytes: 10, modifiedAt: "2026-12-18T00:00:00.000Z" },
      ]);
      await registry.removeDocumentOcrNeeds({ tenantId: context.tenantId, collectionId: serverCollection.id, fileNames: ["scan.pdf"] });
      assert.deepEqual(await registry.listDocumentOcrNeeds(context, serverCollection.id), []);
      // The switch this version added works on the old registry too: no document is hidden until one is hidden.
      assert.ok(tableExists(dbPath, "collection_hidden_documents"));
      assert.deepEqual(await registry.listHiddenDocuments(context, serverCollection.id), []);
      await registry.hideDocument({ tenantId: context.tenantId, collectionId: serverCollection.id, fileName: "old-policy.pdf", hiddenBy: "test" });
      assert.deepEqual(await registry.listHiddenDocuments(context, serverCollection.id), ["old-policy.pdf"]);
      await registry.unhideDocument({ tenantId: context.tenantId, collectionId: serverCollection.id, fileName: "old-policy.pdf" });
      assert.deepEqual(await registry.listHiddenDocuments(context, serverCollection.id), []);

      // Evaluation questions and runs, new in this version, work on the old registry at once.
      await registry.replaceEvalQuestions({ tenantId: context.tenantId, collectionId: serverCollection.id, questions: [{ id: "q1", question: "Q?", expectFile: null, expectContains: null }] });
      assert.equal((await registry.listEvalQuestions(context, serverCollection.id)).length, 1);
      await registry.createEvalRun({
        id: "r1", collectionId: serverCollection.id, tenantId: context.tenantId, status: "running", overrides: null,
        questions: [], progressDone: 0, progressTotal: 0, summary: null, results: null, error: null,
        startedAt: new Date().toISOString(), finishedAt: null,
      });
      assert.equal(await registry.interruptRunningEvalRuns(), 1);

      const migrated = await registry.getVisibleCollection(context, serverCollection.id);
      // No service is made up for it: it reports that its embedding service is missing until one is chosen.
      assert.equal(migrated?.embeddingServiceId ?? null, null);
      assert.equal(migrated?.ocr, false);
      assert.deepEqual(migrated?.ocrLanguages, ["eng"]);
      // It read a server folder (the last release's default kind): its own folder is empty, so it asks for a re-index.
      assert.equal(migrated?.documentsChanged, true);
      assert.equal(migrated?.indexState?.documentsChanged, true);
      assert.equal(migrated?.activeEmbeddingServiceId ?? null, null);

      const collection = await registry.createCollection(context, {
        displayName: "Old registry",
        embeddingModel: "onnx-community/embeddinggemma-2-ONNX",
        distanceMetric: "l2",
        chunkSize: 500,
        chunkOverlap: 50,
        retrievalK: 5,
        retrievalDistanceThreshold: 1,
      });
      const job = await registry.beginIndexJob(context, collection.id, { mode: "auto" });
      assert.equal(job.requestedMode, "auto");
      const running = await registry.markIndexJobRunning(job.id);
      await registry.recordIndexJobPlan!(job.id, { mode: "incremental", fullReason: null, reusedFileCount: 2, reusedChunkCount: 7 });
      await registry.createPhysicalCollectionRecord({
        name: running.targetPhysicalCollection,
        tenantId: running.tenantId,
        collectionId: collection.id,
        version: running.targetVersion,
        storeConfiguration: running.targetStoreConfiguration,
      });
      const completed = await registry.completeIndexJob(job.id, {
        indexedFileCount: 2,
        documentCount: 2,
        chunkCount: 7,
        activePhysicalCollection: running.targetPhysicalCollection,
        activeVersion: running.targetVersion,
        retentionMs: 60_000,
      });
      assert.equal(completed.status, "succeeded");
      assert.equal(completed.mode, "incremental");
      assert.equal(completed.reusedChunkCount, 7);

      const embeddingService = await registry.createEmbeddingService(context, { displayName: "E", baseUrl: "http://e.test/v1" });
      assert.equal(embeddingService.maxParallelRequests, 1);
      const chatService = await registry.createChatService(context, { displayName: "C", baseUrl: "http://c.test/v1" });
      assert.equal(chatService.maxParallelRequests, 1);
    } finally {
      registry.close?.();
    }
  });
});
