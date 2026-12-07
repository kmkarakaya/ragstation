import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import Database from "better-sqlite3";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import type { RequestContext } from "../src/collections/types.js";

const context: RequestContext = { tenantId: "default", userId: "test", requestId: "req-store-migration" };

const collectionInput = {
  displayName: "Indexed before stores were selectable",
  embeddingModel: "onnx-community/embeddinggemma-2-ONNX",
  distanceMetric: "l2" as const,
  chunkSize: 500,
  chunkOverlap: 50,
  retrievalK: 5,
  retrievalDistanceThreshold: 1,
};

describe("a registry from before selectable vector stores", () => {
  let tempDir: string | undefined;

  after(async () => {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  it("gains the store columns with chroma everywhere, and its index states stay as they were", async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "rag-store-migration-"));
    const dbPath = path.join(tempDir, "registry.sqlite");

    // Today's schema with one indexed and one never-indexed collection...
    const fresh = createSqliteCollectionRegistry({ dbPath });
    const indexed = await fresh.createCollection(context, collectionInput);
    const empty = await fresh.createCollection(context, { ...collectionInput, displayName: "Never indexed" });
    const job = await fresh.beginIndexJob(context, indexed.id);
    const running = await fresh.markIndexJobRunning(job.id);
    await fresh.createPhysicalCollectionRecord({
      name: running.targetPhysicalCollection,
      tenantId: running.tenantId,
      collectionId: indexed.id,
      version: running.targetVersion,
      chromaConfiguration: running.targetChromaConfiguration,
    });
    await fresh.completeIndexJob(job.id, {
      indexedFileCount: 1,
      documentCount: 1,
      chunkCount: 3,
      activePhysicalCollection: running.targetPhysicalCollection,
      activeVersion: running.targetVersion,
      retentionMs: 60_000,
    });
    const stateBefore = (await fresh.getVisibleCollection(context, indexed.id))?.indexState;
    assert.equal(stateBefore?.status, "synced");
    fresh.close?.();

    // ...turned into what the previous version left: no store columns, snapshots without a store.
    const old = new Database(dbPath);
    const row = old.prepare("SELECT indexed_snapshot_json FROM collections WHERE id = ?").get(indexed.id) as { indexed_snapshot_json: string };
    const { vectorStoreId: _store, embeddingDimensions: _dimensions, ...oldSnapshot } = JSON.parse(row.indexed_snapshot_json);
    old.prepare("UPDATE collections SET indexed_snapshot_json = ? WHERE id = ?").run(JSON.stringify(oldSnapshot), indexed.id);
    for (const [table, column] of [
      ["collections", "vector_store_id"],
      ["collections", "active_vector_store_id"],
      ["index_jobs", "target_vector_store_id"],
      ["physical_collections", "vector_store_id"],
      ["physical_collections", "dimensions"],
    ]) {
      old.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    }
    old.close();

    const registry = createSqliteCollectionRegistry({ dbPath });
    try {
      const migrated = await registry.getVisibleCollection(context, indexed.id);
      assert.equal(migrated?.vectorStoreId, "chroma");
      assert.equal(migrated?.activeVectorStoreId, "chroma");
      assert.equal(migrated?.indexState?.status, "synced", "moving to columns changes no index state");
      assert.deepEqual(migrated?.indexState?.changedFields, []);
      assert.equal(migrated?.indexState?.activeSnapshot?.vectorStoreId, "chroma");
      assert.equal(migrated?.indexState?.activeSnapshot?.embeddingDimensions, undefined);

      const notIndexed = await registry.getVisibleCollection(context, empty.id);
      assert.equal(notIndexed?.vectorStoreId, "chroma");
      assert.equal(notIndexed?.activeVectorStoreId, undefined, "no active index, no active store");
      assert.equal(notIndexed?.indexState?.status, "no_active_index");

      const raw = new Database(dbPath, { readonly: true });
      try {
        const rows = raw.prepare("SELECT id, vector_store_id, active_vector_store_id FROM collections ORDER BY id").all() as Array<Record<string, unknown>>;
        assert.deepEqual(
          rows.map((item) => [item.id, item.vector_store_id, item.active_vector_store_id]).sort(),
          [[indexed.id, "chroma", "chroma"], [empty.id, "chroma", null]].sort(),
        );
      } finally {
        raw.close();
      }
      assert.equal((await registry.getJob(job.id))?.targetVectorStoreId, "chroma");
      const physical = await registry.getPhysicalCollection(running.targetPhysicalCollection);
      assert.equal(physical?.vectorStoreId, "chroma");
      assert.equal(physical?.dimensions, undefined);

      // A new job of the migrated collection builds in its store and records the vector length.
      const next = await registry.beginIndexJob(context, indexed.id);
      assert.equal(next.targetVectorStoreId, "chroma");
    } finally {
      registry.close?.();
    }
  });

  it("records the job's store and the vector length when a job completes", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    try {
      const collection = await registry.createCollection(context, { ...collectionInput, vectorStoreId: "qdrant" });
      assert.equal(collection.vectorStoreId, "qdrant");
      const job = await registry.beginIndexJob(context, collection.id);
      assert.equal(job.targetVectorStoreId, "qdrant");
      // The collection moves on while the job runs: the job keeps building where it started.
      await registry.updateCollection(context, collection.id, { vectorStoreId: "lancedb" });
      const running = await registry.markIndexJobRunning(job.id);
      await registry.createPhysicalCollectionRecord({
        name: running.targetPhysicalCollection,
        tenantId: running.tenantId,
        collectionId: collection.id,
        version: running.targetVersion,
        chromaConfiguration: running.targetChromaConfiguration,
        vectorStoreId: running.targetVectorStoreId,
      });
      await registry.completeIndexJob(job.id, {
        chunkCount: 2,
        activePhysicalCollection: running.targetPhysicalCollection,
        activeVersion: running.targetVersion,
        retentionMs: 60_000,
        dimensions: 768,
      });
      const after = await registry.getVisibleCollection(context, collection.id);
      assert.equal(after?.activeVectorStoreId, "qdrant");
      assert.equal(after?.vectorStoreId, "lancedb");
      assert.equal(after?.indexState?.status, "reindex_required");
      assert.deepEqual(after?.indexState?.changedFields, ["vectorStoreId"]);
      assert.equal(after?.indexState?.activeSnapshot?.embeddingDimensions, 768);
      const physical = await registry.getPhysicalCollection(running.targetPhysicalCollection);
      assert.equal(physical?.vectorStoreId, "qdrant");
      assert.equal(physical?.dimensions, 768);
    } finally {
      registry.close?.();
    }
  });
});
