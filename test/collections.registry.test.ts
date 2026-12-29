import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import Database from "better-sqlite3";
import { createSqliteCollectionRegistry, STALE_JOB_ERROR } from "../src/collections/sqliteRegistry.js";
import { createPhysicalCollectionName } from "../src/collections/ids.js";
import { DEFAULT_OCR_LANGUAGES } from "../src/ocr/settings.js";
import type {
  CollectionRegistry,
  CreateCollectionInput,
  IndexJob,
  PhysicalCollectionStatus,
  RequestContext,
} from "../src/collections/types.js";

let tempDir: string;
let dbPath: string;
let registry: CollectionRegistry;
let rawDb: Database.Database;

const context: RequestContext = {
  requestId: "registry-test",
  tenantId: "default",
  userId: "local-dev",
};

const collectionInput: CreateCollectionInput = {
  displayName: "Test Belgeleri",
  description: "Test collection",
  embeddingModel: "bge-m3",
  distanceMetric: "l2",
  chunkSize: 500,
  chunkOverlap: 200,
  retrievalK: 5,
  retrievalDistanceThreshold: 1,
};

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), "ragstation-registry-"));
  dbPath = path.join(tempDir, "registry.sqlite");
  registry = createSqliteCollectionRegistry({
    dbPath,
  });
  rawDb = new Database(dbPath);
  rawDb.pragma("foreign_keys = ON");
});

afterEach(async () => {
  rawDb.close();
  registry.close?.();
  
  // Windows sometimes keeps a lock for a split second
  await new Promise(resolve => setTimeout(resolve, 50));
  
  await rm(tempDir, { recursive: true, force: true });
});

describe("sqlite collection registry", () => {
  async function createRunningJob(options?: {
    targetVersion?: string;
    createPhysicalRecord?: boolean;
  }): Promise<{
    collectionId: string;
    job: IndexJob;
  }> {
    const collection = await registry.createCollection(context, collectionInput);
    const queuedJob = await registry.beginIndexJob(context, collection.id, {
      targetVersion: options?.targetVersion,
    });
    const runningJob = await registry.markIndexJobRunning(queuedJob.id);

    if (options?.createPhysicalRecord !== false) {
      await registry.createPhysicalCollectionRecord({
        name: runningJob.targetPhysicalCollection,
        tenantId: context.tenantId,
        collectionId: collection.id,
        version: runningJob.targetVersion,
        storeConfiguration: runningJob.targetStoreConfiguration,
      });
    }

    return {
      collectionId: collection.id,
      job: runningJob,
    };
  }

  it("creates, lists, and gets tenant-visible collections", async () => {
    const collection = await registry.createCollection(context, collectionInput);

    assert.match(collection.id, /^test-belgeleri-[a-f0-9]{10}$/);
    assert.equal(collection.tenantId, context.tenantId);
    assert.equal(collection.createdBy, context.userId);
    assert.equal(collection.status, "creating");
    // Hybrid search is off unless the create names it.
    assert.equal(collection.hybridSearch, false);
    assert.equal(collection.keywordWeight, null);
    // Neighbouring passages: off unless the create names it; window null = the default.
    assert.equal(collection.neighbourPassages, false);
    assert.equal(collection.neighbourWindow, null);
    // MMR diversity: off unless the create names it; lambda null = the default.
    assert.equal(collection.mmr, false);
    assert.equal(collection.mmrLambda, null);
    assert.equal(collection.distanceMetric, "l2");
    assert.deepEqual(collection.storeConfiguration, {
      hnsw: {
        space: "l2",
      },
    });

    const list = await registry.listVisibleCollections(context);
    assert.equal(list.length, 1);
    assert.equal(list[0]?.id, collection.id);

    const fetched = await registry.getVisibleCollection(context, collection.id);
    assert.equal(fetched?.displayName, "Test Belgeleri");

    const otherTenant = await registry.getVisibleCollection(
      { ...context, tenantId: "other" },
      collection.id,
    );
    assert.equal(otherTenant, null);
  });

  it("persists accepted patch fields and treats an empty patch as a no-op", async () => {
    const collection = await registry.createCollection(context, collectionInput);
    const lastIndexedAt = "2026-06-04T10:00:00.000Z";

    const updated = await registry.updateCollection(context, collection.id, {
      displayName: "Patched Belgeler",
      description: null,
      status: "ready",
      embeddingModel: "embed-v2",
      distanceMetric: "cosine",
      storeConfiguration: {
        hnsw: {
          space: "l2",
          ef_construction: 256,
        },
        custom: {
          label: "patched",
        },
      },
      chunkSize: 256,
      chunkOverlap: 32,
      retrievalK: 9,
      retrievalDistanceThreshold: 0.25,
      activePhysicalCollection: "rag_default_patched-belgeler-123_v_custom",
      activeVersion: "v_custom_with_underscores",
      documentCount: 12,
      chunkCount: 34,
      lastIndexedAt,
    });

    assert.equal(updated.displayName, "Patched Belgeler");
    assert.equal(updated.description, undefined);
    assert.equal(updated.status, "ready");
    assert.equal(updated.embeddingModel, "embed-v2");
    assert.equal(updated.distanceMetric, "cosine");
    assert.deepEqual(updated.storeConfiguration, {
      hnsw: {
        space: "cosine",
        ef_construction: 256,
      },
      custom: {
        label: "patched",
      },
    });
    assert.equal(updated.chunkSize, 256);
    assert.equal(updated.chunkOverlap, 32);
    assert.equal(updated.retrievalK, 9);
    assert.equal(updated.retrievalDistanceThreshold, 0.25);
    assert.equal(updated.activePhysicalCollection, "rag_default_patched-belgeler-123_v_custom");
    assert.equal(updated.activeVersion, "v_custom_with_underscores");
    assert.equal(updated.documentCount, 12);
    assert.equal(updated.chunkCount, 34);
    assert.equal(updated.lastIndexedAt, lastIndexedAt);

    const reranked = await registry.updateCollection(context, collection.id, {
      rerankModel: "some/rerank-model",
      rerankCandidates: 12,
      rerankMinScore: 0.25,
    });
    assert.equal(reranked.rerankModel, "some/rerank-model");
    assert.equal(reranked.rerankCandidates, 12);
    assert.equal(reranked.rerankMinScore, 0.25);
    assert.deepEqual(registry.listRerankModelsInUse?.(), ["some/rerank-model"]);
    const unranked = await registry.updateCollection(context, collection.id, {
      rerankModel: null,
      rerankCandidates: null,
      rerankMinScore: null,
    });
    assert.equal(unranked.rerankModel, undefined);
    assert.equal(unranked.rerankCandidates, undefined);
    assert.equal(unranked.rerankMinScore, undefined);

    assert.equal(unranked.hybridSearch, false);
    assert.equal(unranked.keywordWeight, null);
    const hybrid = await registry.updateCollection(context, collection.id, { hybridSearch: true, keywordWeight: 2.5 });
    assert.equal(hybrid.hybridSearch, true);
    assert.equal(hybrid.keywordWeight, 2.5);
    assert.equal((await registry.getVisibleCollection(context, collection.id))?.hybridSearch, true);
    // The weight is kept while hybrid search is off; null goes back to the default weight.
    const hybridOff = await registry.updateCollection(context, collection.id, { hybridSearch: false });
    assert.equal(hybridOff.hybridSearch, false);
    assert.equal(hybridOff.keywordWeight, 2.5);
    const weightCleared = await registry.updateCollection(context, collection.id, { keywordWeight: null });
    assert.equal(weightCleared.keywordWeight, null);

    assert.equal(unranked.neighbourPassages, false);
    assert.equal(unranked.neighbourWindow, null);
    const neighbours = await registry.updateCollection(context, collection.id, { neighbourPassages: true, neighbourWindow: 3 });
    assert.equal(neighbours.neighbourPassages, true);
    assert.equal(neighbours.neighbourWindow, 3);
    assert.equal((await registry.getVisibleCollection(context, collection.id))?.neighbourPassages, true);
    // The window is kept while neighbouring passages are off; null goes back to the default window.
    const neighboursOff = await registry.updateCollection(context, collection.id, { neighbourPassages: false });
    assert.equal(neighboursOff.neighbourPassages, false);
    assert.equal(neighboursOff.neighbourWindow, 3);
    const windowCleared = await registry.updateCollection(context, collection.id, { neighbourWindow: null });
    assert.equal(windowCleared.neighbourWindow, null);

    const mmrOn = await registry.updateCollection(context, collection.id, { mmr: true, mmrLambda: 0.3 });
    assert.equal(mmrOn.mmr, true);
    assert.equal(mmrOn.mmrLambda, 0.3);
    assert.equal((await registry.getVisibleCollection(context, collection.id))?.mmr, true);
    // The lambda is kept while MMR is off; null goes back to the default lambda.
    const mmrOff = await registry.updateCollection(context, collection.id, { mmr: false });
    assert.equal(mmrOff.mmr, false);
    assert.equal(mmrOff.mmrLambda, 0.3);
    const lambdaCleared = await registry.updateCollection(context, collection.id, { mmrLambda: null });
    assert.equal(lambdaCleared.mmrLambda, null);

    const noOp = await registry.updateCollection(context, collection.id, {});
    assert.equal(noOp.updatedAt, lambdaCleared.updatedAt);
    assert.deepEqual(noOp, lambdaCleared);
  });

  it("stores hybrid search on create", async () => {
    const hybridCreated = await registry.createCollection(context, { ...collectionInput, displayName: "Hybrid", hybridSearch: true, keywordWeight: 3 });
    assert.equal(hybridCreated.hybridSearch, true);
    assert.equal(hybridCreated.keywordWeight, 3);
    assert.equal((await registry.getVisibleCollection(context, hybridCreated.id))?.keywordWeight, 3);
  });

  it("stores neighbouring passages on create", async () => {
    const neighbourCreated = await registry.createCollection(context, { ...collectionInput, displayName: "Neighbours", neighbourPassages: true, neighbourWindow: 2 });
    assert.equal(neighbourCreated.neighbourPassages, true);
    assert.equal(neighbourCreated.neighbourWindow, 2);
    assert.equal((await registry.getVisibleCollection(context, neighbourCreated.id))?.neighbourWindow, 2);
  });

  it("stores and normalizes OCR settings, with null resetting the languages", async () => {
    const created = await registry.createCollection(context, {
      ...collectionInput,
      displayName: "OCR",
      ocr: true,
      ocrLanguages: ["TUR", "eng", "tur"],
    });
    assert.equal(created.ocr, true);
    assert.deepEqual(created.ocrLanguages, ["eng", "tur"]);
    assert.deepEqual((await registry.getVisibleCollection(context, created.id))?.ocrLanguages, ["eng", "tur"]);

    const reset = await registry.updateCollection(context, created.id, { ocrLanguages: null });
    assert.deepEqual(reset.ocrLanguages, [...DEFAULT_OCR_LANGUAGES], "emptying the list resets it to the default");
    const plain = await registry.createCollection(context, { ...collectionInput, displayName: "OCR default" });
    assert.deepEqual(plain.ocrLanguages, [...DEFAULT_OCR_LANGUAGES], "a new collection that names none gets the default");
    const off = await registry.updateCollection(context, created.id, { ocr: false, ocrLanguages: ["tur"] });
    assert.equal(off.ocr, false);
    assert.deepEqual(off.ocrLanguages, ["tur"], "the choice is kept while OCR is off");
  });

  it("stores and normalizes the JSON record mapping, with null resetting it", async () => {
    const created = await registry.createCollection(context, {
      ...collectionInput,
      displayName: "JSON mapping",
      jsonMapping: {
        textField: " payload.body ",
        idField: "payload.key",
        metadataFields: ["rating", "author.name", "rating"],
      },
    });
    assert.deepEqual(created.jsonMapping, {
      textField: "payload.body",
      idField: "payload.key",
      metadataFields: ["author.name", "rating"],
    });
    assert.deepEqual((await registry.getVisibleCollection(context, created.id))?.jsonMapping, created.jsonMapping);

    const replaced = await registry.updateCollection(context, created.id, { jsonMapping: { textField: "body", idField: null, metadataFields: [] } });
    assert.deepEqual(replaced.jsonMapping, { textField: "body", idField: null, metadataFields: [] });
    const untouched = await registry.updateCollection(context, created.id, { displayName: "Renamed JSON mapping" });
    assert.deepEqual(untouched.jsonMapping, replaced.jsonMapping);
    const reset = await registry.updateCollection(context, created.id, { jsonMapping: null });
    assert.deepEqual(reset.jsonMapping, { textField: "text", idField: "id", metadataFields: null });
  });

  it("stores a collection's source folder on create and update, null for uploads", async () => {
    const uploads = await registry.createCollection(context, collectionInput);
    assert.equal(uploads.sourceFolder, null);

    const folder = await registry.createCollection(context, { ...collectionInput, sourceFolder: "team/docs" });
    assert.equal(folder.sourceFolder, "team/docs");
    assert.equal((await registry.getVisibleCollection(context, folder.id))?.sourceFolder, "team/docs");

    const moved = await registry.updateCollection(context, folder.id, { sourceFolder: "other" });
    assert.equal(moved.sourceFolder, "other");
    const untouched = await registry.updateCollection(context, folder.id, { displayName: "Renamed" });
    assert.equal(untouched.sourceFolder, "other");
  });

  it("hides and unhides a document, tenant-scoped, and forgets the switch with the collection", async () => {
    const collection = await registry.createCollection(context, collectionInput);
    assert.deepEqual(await registry.listHiddenDocuments(context, collection.id), []);

    await registry.hideDocument({ tenantId: context.tenantId, collectionId: collection.id, fileName: "secret.txt", hiddenBy: "u" });
    await registry.hideDocument({ tenantId: context.tenantId, collectionId: collection.id, fileName: "nested/inner.txt", hiddenBy: "u" });
    assert.deepEqual(await registry.listHiddenDocuments(context, collection.id), ["nested/inner.txt", "secret.txt"]);

    // Another tenant never sees the rows (the same scoping every registry query has).
    assert.deepEqual(await registry.listHiddenDocuments({ tenantId: "other-tenant" }, collection.id), []);

    await registry.unhideDocument({ tenantId: context.tenantId, collectionId: collection.id, fileName: "secret.txt" });
    assert.deepEqual(await registry.listHiddenDocuments(context, collection.id), ["nested/inner.txt"]);
    // Unhiding what is not hidden is not an error (the delete cleanup relies on it).
    await registry.unhideDocument({ tenantId: context.tenantId, collectionId: collection.id, fileName: "never-hidden.txt" });

    // The collection's deletion takes the switches with it, like the OCR knowledge.
    await registry.deleteCollection(context, collection.id);
    assert.deepEqual(await registry.listHiddenDocuments(context, collection.id), []);
  });

  it("records a job's source fingerprint and returns the last finished one", async () => {
    const collection = await registry.createCollection(context, collectionInput);
    assert.equal(registry.getLastFinishedJobSourceFingerprint(collection.id), null);

    const first = await registry.beginIndexJob(context, collection.id);
    registry.setIndexJobSourceFingerprint(first.id, "fp-1");
    // Still queued: not finished yet.
    assert.equal(registry.getLastFinishedJobSourceFingerprint(collection.id), null);
    await registry.failIndexJob(first.id, "boom");
    assert.equal(registry.getLastFinishedJobSourceFingerprint(collection.id), "fp-1");

    const second = await registry.beginIndexJob(context, collection.id);
    registry.setIndexJobSourceFingerprint(second.id, "fp-2");
    await registry.cancelIndexJob(second.id);
    assert.equal(registry.getLastFinishedJobSourceFingerprint(collection.id), "fp-2");

    // A job cancelled before it ran recorded no fingerprint: the last recorded one still counts, so the folder check
    // does not start a re-index for an unchanged folder after a cancel.
    const third = await registry.beginIndexJob(context, collection.id);
    await registry.cancelIndexJob(third.id);
    assert.equal(registry.getLastFinishedJobSourceFingerprint(collection.id), "fp-2");
    assert.equal(registry.getLastFinishedJobSourceFingerprint("no-such-collection"), null);
  });

  it("records who started a job and keeps it on the stored job", async () => {
    const collection = await registry.createCollection(context, collectionInput);
    const job = await registry.beginIndexJob({ ...context, userId: "system:folder-scan" }, collection.id);
    assert.equal(job.requestedBy, "system:folder-scan");
    assert.equal((await registry.getJob(job.id))?.requestedBy, "system:folder-scan");
    assert.equal((await registry.getJob(job.id))?.changes, null);
    // Old jobs (column empty) read as null.
    rawDb.prepare("UPDATE index_jobs SET requested_by = NULL WHERE id = ?").run(job.id);
    assert.equal((await registry.getJob(job.id))?.requestedBy, null);
  });

  it("round-trips a job's changes, tolerates bad stored JSON and keeps the file list internal", async () => {
    const collection = await registry.createCollection(context, collectionInput);
    const job = await registry.beginIndexJob(context, collection.id);
    const changes = { added: 1, changed: 0, removed: 2, unchanged: 3, addedFiles: ["a.txt"], changedFiles: [], removedFiles: ["b.txt", "c.txt"] };
    registry.setIndexJobSourceFingerprint(job.id, "fp", [{ name: "a.txt", sizeBytes: 1, modifiedAt: "2026-01-01T00:00:00.000Z" }]);
    registry.setIndexJobChanges(job.id, changes);
    const stored = await registry.getJob(job.id);
    assert.deepEqual(stored?.changes, changes);
    assert.equal("sourceFiles" in (stored as object), false);
    assert.equal(JSON.stringify(stored).includes("source_files"), false);

    registry.setIndexJobChanges(job.id, null);
    assert.equal((await registry.getJob(job.id))?.changes, null);
    rawDb.prepare("UPDATE index_jobs SET changes_json = '{not json' WHERE id = ?").run(job.id);
    assert.equal((await registry.getJob(job.id))?.changes, null);
  });

  it("returns the file list of the newest succeeded job that recorded one", async () => {
    const collection = await registry.createCollection(context, collectionInput);
    assert.equal(registry.getLastSucceededJobSourceFiles(collection.id), null);
    const file = (name: string) => [{ name, sizeBytes: 1, modifiedAt: "2026-01-01T00:00:00.000Z" }];

    async function finish(outcome: "succeeded" | "failed" | "cancelled", files?: ReturnType<typeof file>) {
      const queued = await registry.beginIndexJob(context, collection.id);
      const running = await registry.markIndexJobRunning(queued.id);
      if (files) registry.setIndexJobSourceFingerprint(running.id, `fp-${files[0]!.name}`, files);
      if (outcome === "failed") await registry.failIndexJob(running.id, "boom");
      else if (outcome === "cancelled") await registry.cancelIndexJob(running.id);
      else {
        await registry.createPhysicalCollectionRecord({
          name: running.targetPhysicalCollection,
          tenantId: context.tenantId,
          collectionId: collection.id,
          version: running.targetVersion,
          storeConfiguration: running.targetStoreConfiguration,
        });
        await registry.completeIndexJob(running.id, {
          activePhysicalCollection: running.targetPhysicalCollection,
          activeVersion: running.targetVersion,
          documentCount: 1,
          chunkCount: 1,
          retentionMs: 0,
        });
      }
      return running.id;
    }

    await finish("failed", file("failed.txt"));
    assert.equal(registry.getLastSucceededJobSourceFiles(collection.id), null);
    const first = await finish("succeeded", file("first.txt"));
    assert.deepEqual(registry.getLastSucceededJobSourceFiles(collection.id), file("first.txt"));
    await finish("succeeded"); // succeeded without a recorded list: skipped
    assert.deepEqual(registry.getLastSucceededJobSourceFiles(collection.id), file("first.txt"));
    await finish("cancelled", file("cancelled.txt"));
    assert.deepEqual(registry.getLastSucceededJobSourceFiles(collection.id), file("first.txt"));
    const second = await finish("succeeded", file("second.txt"));
    assert.deepEqual(registry.getLastSucceededJobSourceFiles(collection.id), file("second.txt"));
    // The job asking is left out, so it compares with the one before.
    assert.deepEqual(registry.getLastSucceededJobSourceFiles(collection.id, second), file("first.txt"));
    assert.equal(registry.getLastSucceededJobSourceFiles(collection.id, first) !== null, true);
    assert.equal(registry.getLastSucceededJobSourceFiles("no-such-collection"), null);
  });

  it("lists folder collections of all tenants and leaves out uploads and archived ones", async () => {
    const other: RequestContext = { ...context, tenantId: "other" };
    await registry.createCollection(context, collectionInput);
    const a = await registry.createCollection(context, { ...collectionInput, displayName: "Folder A", sourceFolder: "a" });
    const b = await registry.createCollection(other, { ...collectionInput, displayName: "Folder B", sourceFolder: "b/c" });
    const gone = await registry.createCollection(context, { ...collectionInput, displayName: "Folder Gone", sourceFolder: "gone" });
    await registry.deleteCollection(context, gone.id);

    const listed = registry.listFolderCollections();
    assert.deepEqual(listed.map((c) => c.id).sort(), [a.id, b.id].sort());
    assert.equal(listed.find((c) => c.id === b.id)?.tenantId, "other");
  });

  it("writes the collection's source folder into the index snapshot when a job completes", async () => {
    const collection = await registry.createCollection(context, { ...collectionInput, sourceFolder: "team/docs", ocr: true, ocrLanguages: ["tur"] });
    const queued = await registry.beginIndexJob(context, collection.id);
    const running = await registry.markIndexJobRunning(queued.id);
    await registry.createPhysicalCollectionRecord({
      name: running.targetPhysicalCollection,
      tenantId: context.tenantId,
      collectionId: collection.id,
      version: running.targetVersion,
      storeConfiguration: running.targetStoreConfiguration,
    });
    await registry.completeIndexJob(running.id, {
      activePhysicalCollection: running.targetPhysicalCollection,
      documentCount: 1,
      chunkCount: 1,
      retentionMs: 0,
    });

    const ready = await registry.getVisibleCollection(context, collection.id);
    assert.equal(ready?.indexState?.activeSnapshot?.sourceFolder, "team/docs");
    assert.equal(ready?.indexState?.activeSnapshot?.ocr, true);
    assert.deepEqual(ready?.indexState?.activeSnapshot?.ocrLanguages, ["tur"]);
    assert.equal(ready?.indexState?.status, "synced");

    const moved = await registry.updateCollection(context, collection.id, { sourceFolder: "elsewhere" });
    assert.deepEqual(moved.indexState?.reasons, ["settings_changed"]);
    assert.deepEqual(moved.indexState?.changedFields, ["sourceFolder"]);
  });

  it("prevents a second queued or running job for the same collection", async () => {
    const collection = await registry.createCollection(context, collectionInput);
    const firstJob = await registry.beginIndexJob(context, collection.id);

    assert.equal(firstJob.status, "queued");
    assert.match(firstJob.targetPhysicalCollection, /^rag_default_test-belgeleri-[a-f0-9]{10}_/);

    await assert.rejects(
      () => registry.beginIndexJob(context, collection.id),
      /queued or running index job/,
    );

    const runningJob = await registry.markIndexJobRunning(firstJob.id);
    await registry.createPhysicalCollectionRecord({
      name: runningJob.targetPhysicalCollection,
      tenantId: context.tenantId,
      collectionId: collection.id,
      version: runningJob.targetVersion,
      storeConfiguration: runningJob.targetStoreConfiguration,
    });

    await registry.completeIndexJob(firstJob.id, {
      activePhysicalCollection: runningJob.targetPhysicalCollection,
      activeVersion: runningJob.targetVersion,
      documentCount: 2,
      chunkCount: 10,
      retentionMs: 0,
    });

    const secondJob = await registry.beginIndexJob(context, collection.id);
    assert.equal(secondJob.status, "queued");
  });

  it("keeps stored and queued Chroma configuration aligned with distanceMetric updates", async () => {
    const collection = await registry.createCollection(context, {
      ...collectionInput,
      storeConfiguration: {
        hnsw: {
          space: "ip",
          ef_construction: 128,
        },
        custom: {
          label: "kept",
        },
      },
    });

    assert.deepEqual(collection.storeConfiguration, {
      hnsw: {
        space: "l2",
        ef_construction: 128,
      },
      custom: {
        label: "kept",
      },
    });

    const updated = await registry.updateCollection(context, collection.id, {
      distanceMetric: "cosine",
    });

    assert.equal(updated.distanceMetric, "cosine");
    assert.deepEqual(updated.storeConfiguration, {
      hnsw: {
        space: "cosine",
        ef_construction: 128,
      },
      custom: {
        label: "kept",
      },
    });

    const job = await registry.beginIndexJob(context, collection.id);
    assert.deepEqual(job.targetStoreConfiguration, {
      hnsw: {
        space: "cosine",
        ef_construction: 128,
      },
      custom: {
        label: "kept",
      },
    });
  });

  it("rejects completing a queued job", async () => {
    const collection = await registry.createCollection(context, collectionInput);
    const job = await registry.beginIndexJob(context, collection.id);

    await assert.rejects(
      () => registry.completeIndexJob(job.id, {
        documentCount: 1,
        chunkCount: 1,
        retentionMs: 0,
      }),
      /status 'queued'.*cannot be completed/i,
    );

    const unchangedJob = await registry.getJob(job.id);
    const unchangedCollection = await registry.getVisibleCollection(context, collection.id);
    assert.equal(unchangedJob?.status, "queued");
    assert.equal(unchangedCollection?.status, "indexing");
  });

  it("rejects re-completing or failing a succeeded job", async () => {
    const { collectionId, job } = await createRunningJob();

    await registry.completeIndexJob(job.id, {
      activePhysicalCollection: job.targetPhysicalCollection,
      documentCount: 3,
      chunkCount: 4,
      retentionMs: 0,
    });

    await assert.rejects(
      () => registry.completeIndexJob(job.id, {
        activePhysicalCollection: job.targetPhysicalCollection,
        documentCount: 5,
        chunkCount: 6,
        retentionMs: 0,
      }),
      /status 'succeeded'.*cannot be completed/i,
    );

    await assert.rejects(
      () => registry.failIndexJob(job.id, "should not overwrite success"),
      /status 'succeeded'.*cannot be failed/i,
    );

    const unchangedJob = await registry.getJob(job.id);
    const collection = await registry.getVisibleCollection(context, collectionId);
    assert.equal(unchangedJob?.status, "succeeded");
    assert.equal(collection?.status, "ready");
    assert.equal(collection?.activeVersion, job.targetVersion);
  });

  it("rejects re-completing or re-failing a failed job", async () => {
    const { collectionId, job } = await createRunningJob();

    await registry.failIndexJob(job.id, "build failed");

    await assert.rejects(
      () => registry.completeIndexJob(job.id, {
        activePhysicalCollection: job.targetPhysicalCollection,
        documentCount: 1,
        chunkCount: 1,
        retentionMs: 0,
      }),
      /status 'failed'.*cannot be completed/i,
    );

    await assert.rejects(
      () => registry.failIndexJob(job.id, "build failed twice"),
      /status 'failed'.*cannot be failed/i,
    );

    const unchangedJob = await registry.getJob(job.id);
    const collection = await registry.getVisibleCollection(context, collectionId);
    assert.equal(unchangedJob?.status, "failed");
    assert.equal(collection?.status, "failed");
  });

  it("does not make a collection ready when the target physical record is missing", async () => {
    const { collectionId, job } = await createRunningJob({ createPhysicalRecord: false });

    await assert.rejects(
      () => registry.completeIndexJob(job.id, {
        activePhysicalCollection: job.targetPhysicalCollection,
        documentCount: 1,
        chunkCount: 1,
        retentionMs: 0,
      }),
      /Physical collection record not found/i,
    );

    const unchangedJob = await registry.getJob(job.id);
    const collection = await registry.getVisibleCollection(context, collectionId);
    assert.equal(unchangedJob?.status, "running");
    assert.equal(collection?.status, "indexing");
    assert.equal(collection?.activePhysicalCollection, undefined);
    assert.equal(collection?.activeVersion, undefined);
  });

  it("uses the exact targetVersion as activeVersion on completion", async () => {
    const targetVersion = "custom_version_with_underscores";
    const { collectionId, job } = await createRunningJob({ targetVersion });

    await registry.completeIndexJob(job.id, {
      activePhysicalCollection: job.targetPhysicalCollection,
      documentCount: 2,
      chunkCount: 3,
      retentionMs: 0,
    });

    const collection = await registry.getVisibleCollection(context, collectionId);
    assert.equal(collection?.activeVersion, targetVersion);
    assert.equal(collection?.activePhysicalCollection, job.targetPhysicalCollection);
  });

  it("rejects pointer swap when the previous active physical record cannot be moved to delete_pending", async () => {
    const first = await createRunningJob({ targetVersion: "first_version_with_underscores" });

    await registry.completeIndexJob(first.job.id, {
      activePhysicalCollection: first.job.targetPhysicalCollection,
      documentCount: 2,
      chunkCount: 3,
      retentionMs: 0,
    });

    rawDb.prepare(`
      UPDATE physical_collections
      SET status = 'deleted'
      WHERE name = ?
    `).run(first.job.targetPhysicalCollection);

    const secondQueued = await registry.beginIndexJob(context, first.collectionId, {
      targetVersion: "second_version_with_underscores",
    });
    const second = await registry.markIndexJobRunning(secondQueued.id);
    await registry.createPhysicalCollectionRecord({
      name: second.targetPhysicalCollection,
      tenantId: context.tenantId,
      collectionId: first.collectionId,
      version: second.targetVersion,
      storeConfiguration: second.targetStoreConfiguration,
    });

    await assert.rejects(
      () => registry.completeIndexJob(second.id, {
        activePhysicalCollection: second.targetPhysicalCollection,
        documentCount: 4,
        chunkCount: 5,
        retentionMs: 0,
      }),
      /previous active physical collection .* could not be retired for cleanup/i,
    );

    const collection = await registry.getVisibleCollection(context, first.collectionId);
    const secondPhysical = await registry.getPhysicalCollection(second.targetPhysicalCollection);

    assert.equal(collection?.activePhysicalCollection, first.job.targetPhysicalCollection);
    assert.equal(collection?.activeVersion, first.job.targetVersion);
    assert.equal(secondPhysical?.status, "building");
  });

  it("activates the embedding the job built with, even if the collection changed during the job", async () => {
    const collection = await registry.createCollection(context, {
      ...collectionInput,
      embeddingProvider: "builtin",
      embeddingModel: "embed-a",
    });
    assert.equal(collection.embeddingProvider, "builtin");

    const queued = await registry.beginIndexJob(context, collection.id);
    assert.equal(queued.targetEmbeddingProvider, "builtin");
    assert.equal(queued.targetEmbeddingModel, "embed-a");
    const job = await registry.markIndexJobRunning(queued.id);

    // The user switches the collection to an external service while the build is still running.
    await registry.updateCollection(context, collection.id, {
      embeddingProvider: "openai-compatible",
      embeddingModel: "embed-b",
      embeddingServiceId: "server",
    });

    await registry.createPhysicalCollectionRecord({
      name: job.targetPhysicalCollection,
      tenantId: context.tenantId,
      collectionId: collection.id,
      version: job.targetVersion,
      storeConfiguration: job.targetStoreConfiguration,
    });
    await registry.completeIndexJob(job.id, {
      activePhysicalCollection: job.targetPhysicalCollection,
      activeVersion: job.targetVersion,
      documentCount: 1,
      chunkCount: 1,
      retentionMs: 0,
    });

    const after = await registry.getVisibleCollection(context, collection.id);
    // The index was built with builtin/embed-a: that is what reads must use, and what the snapshot records.
    assert.equal(after?.activeEmbeddingProvider, "builtin");
    assert.equal(after?.activeEmbeddingModel, "embed-a");
    assert.equal(after?.indexState?.activeSnapshot?.embeddingProvider, "builtin");
    assert.equal(after?.indexState?.activeSnapshot?.embeddingModel, "embed-a");
    // The saved choice (openai-compatible/embed-b) is pending until the next re-index.
    assert.equal(after?.embeddingProvider, "openai-compatible");
    assert.equal(after?.indexState?.status, "reindex_required");
    assert.ok(after?.indexState?.changedFields.includes("embeddingProvider"));
  });

  it("snapshots and preserves activeEmbeddingModel during reindexing", async () => {
    // 1. Create collection with embed-v1
    const collection = await registry.createCollection(context, {
      ...collectionInput,
      embeddingModel: "embed-v1",
    });
    assert.equal(collection.activeEmbeddingModel, undefined);

    // 2. Reindex completes with embed-v1
    const job1Queued = await registry.beginIndexJob(context, collection.id);
    const job1 = await registry.markIndexJobRunning(job1Queued.id);
    await registry.createPhysicalCollectionRecord({
      name: job1.targetPhysicalCollection,
      tenantId: context.tenantId,
      collectionId: collection.id,
      version: job1.targetVersion,
      storeConfiguration: job1.targetStoreConfiguration,
    });
    await registry.completeIndexJob(job1.id, {
      activePhysicalCollection: job1.targetPhysicalCollection,
      activeVersion: job1.targetVersion,
      documentCount: 1,
      chunkCount: 1,
      retentionMs: 0,
    });

    const readyV1 = await registry.getVisibleCollection(context, collection.id);
    assert.equal(readyV1?.embeddingModel, "embed-v1");
    assert.equal(readyV1?.activeEmbeddingModel, "embed-v1");

    // 3. Patch to embed-v2 (desired changes, active read snapshot stays v1)
    await registry.updateCollection(context, collection.id, {
      embeddingModel: "embed-v2",
    });

    const patched = await registry.getVisibleCollection(context, collection.id);
    assert.equal(patched?.embeddingModel, "embed-v2");
    assert.equal(patched?.activeEmbeddingModel, "embed-v1"); // Snapshot should be preserved

    // 4. Start reindex - it should snapshot embed-v2 from the record
    const job2Queued = await registry.beginIndexJob(context, collection.id);
    assert.equal(job2Queued.targetEmbeddingModel, "embed-v2");

    // 5. If reindex fails, snapshot stays v1
    await registry.markIndexJobRunning(job2Queued.id);
    await registry.failIndexJob(job2Queued.id, "failed build v2");

    const failed = await registry.getVisibleCollection(context, collection.id);
    assert.equal(failed?.embeddingModel, "embed-v2");
    assert.equal(failed?.activeEmbeddingModel, "embed-v1");

    // 6. Successful reindex with v2 updates snapshot
    const job3Queued = await registry.beginIndexJob(context, collection.id);
    const job3 = await registry.markIndexJobRunning(job3Queued.id);
    await registry.createPhysicalCollectionRecord({
      name: job3.targetPhysicalCollection,
      tenantId: context.tenantId,
      collectionId: collection.id,
      version: job3.targetVersion,
      storeConfiguration: job3.targetStoreConfiguration,
    });
    await registry.completeIndexJob(job3.id, {
      activePhysicalCollection: job3.targetPhysicalCollection,
      activeVersion: job3.targetVersion,
      documentCount: 2,
      chunkCount: 2,
      retentionMs: 0,
    });

    const readyV2 = await registry.getVisibleCollection(context, collection.id);
    assert.equal(readyV2?.embeddingModel, "embed-v2");
    assert.equal(readyV2?.activeEmbeddingModel, "embed-v2");
  });

  it("marks a building physical record as failed_build, due for one cleanup pass, when a job fails", async () => {
    const { job } = await createRunningJob();

    await registry.failIndexJob(job.id, "simulated build failure");

    const failedJob = await registry.getJob(job.id);
    const physical = await registry.getPhysicalCollection(job.targetPhysicalCollection);
    const due = await registry.listDuePhysicalCollectionsForCleanup(new Date().toISOString(), 10);

    assert.equal(failedJob?.status, "failed");
    assert.equal(physical?.status, "failed_build");
    assert.equal(physical?.cleanupError, "simulated build failure");
    // The build removes its half-built index only best effort, so the cleanup makes one pass: due from the failure on.
    assert.ok(failedJob?.finishedAt);
    assert.equal(physical?.deleteAfter, failedJob.finishedAt);
    assert.deepEqual(due.map((record) => [record.name, record.status]), [[job.targetPhysicalCollection, "failed_build"]]);
  });

  it("marks the building record of a cancelled job as failed_build, due for one cleanup pass", async () => {
    const { job } = await createRunningJob();

    const cancelledJob = await registry.cancelIndexJob(job.id);

    const physical = await registry.getPhysicalCollection(job.targetPhysicalCollection);
    const due = await registry.listDuePhysicalCollectionsForCleanup(new Date().toISOString(), 10);

    assert.equal(cancelledJob.status, "cancelled");
    assert.equal(physical?.status, "failed_build");
    assert.equal(physical?.cleanupError, "Cancelled by user");
    assert.ok(cancelledJob.finishedAt);
    assert.equal(physical?.deleteAfter, cancelledJob.finishedAt);
    assert.deepEqual(due.map((record) => [record.name, record.status]), [[job.targetPhysicalCollection, "failed_build"]]);
  });

  it("marks stale building records as failed_build, due for one cleanup pass", async () => {
    const { collectionId, job } = await createRunningJob();

    const failedCount = await registry.failStaleJobs(-1);

    const staleJob = await registry.getJob(job.id);
    const collection = await registry.getVisibleCollection(context, collectionId);
    const physical = await registry.getPhysicalCollection(job.targetPhysicalCollection);
    const due = await registry.listDuePhysicalCollectionsForCleanup(new Date().toISOString(), 10);

    assert.equal(failedCount, 1);
    assert.equal(staleJob?.status, "failed");
    assert.equal(staleJob?.error, STALE_JOB_ERROR);
    assert.equal(collection?.status, "failed");
    assert.equal(physical?.status, "failed_build");
    assert.equal(physical?.cleanupError, STALE_JOB_ERROR);
    // Its process died: nothing removed the half-built index, so the cleanup makes one pass.
    assert.ok(staleJob?.finishedAt);
    assert.equal(physical?.deleteAfter, staleJob.finishedAt);
    assert.deepEqual(due.map((record) => [record.name, record.status]), [[job.targetPhysicalCollection, "failed_build"]]);
  });

  it("keeps a failed build failed_build with the job's error through its cleanup pass", async () => {
    const { job } = await createRunningJob();
    const name = job.targetPhysicalCollection;
    await registry.failIndexJob(job.id, "vector store went away");

    // A pass that fails: only the next attempt moves (the error stays the job's, not the cleanup's).
    const retryAt = new Date(Date.now() + 10 * 60_000).toISOString();
    await registry.markPhysicalCollectionCleanupFailed(name, "connect ECONNREFUSED", retryAt);
    let record = await registry.getPhysicalCollection(name);
    assert.equal(record?.status, "failed_build");
    assert.equal(record?.cleanupError, "vector store went away");
    assert.equal(record?.deleteAfter, retryAt);
    assert.deepEqual(await registry.listDuePhysicalCollectionsForCleanup(new Date().toISOString(), 10), []);
    assert.deepEqual((await registry.listDuePhysicalCollectionsForCleanup(retryAt, 10)).map((item) => item.name), [name]);
    // Without a retry time it stays due when it was.
    await registry.markPhysicalCollectionCleanupFailed(name, "connect ECONNREFUSED");
    assert.equal((await registry.getPhysicalCollection(name))?.deleteAfter, retryAt);

    // A pass that succeeds: still failed_build with the job's error, never due again.
    await registry.markPhysicalCollectionDeleted(name);
    record = await registry.getPhysicalCollection(name);
    assert.equal(record?.status, "failed_build");
    assert.equal(record?.cleanupError, "vector store went away");
    assert.equal(record?.deleteAfter, undefined);
    assert.equal(record?.deletedAt, undefined);
    assert.deepEqual(await registry.listDuePhysicalCollectionsForCleanup("2099-01-01T00:00:00.000Z", 10), []);
    // It had its pass: it is not pending any more.
    await assert.rejects(() => registry.markPhysicalCollectionDeleted(name), /not pending cleanup/i);
    await assert.rejects(() => registry.markPhysicalCollectionCleanupFailed(name, "again", retryAt), /not pending cleanup retry/i);
    assert.equal((await registry.getPhysicalCollection(name))?.deleteAfter, undefined);
  });

  it("keeps the cleanup bookkeeping of retired records: cleanup_failed with the cleanup's error, then deleted", async () => {
    const { job } = await createRunningJob();
    const name = job.targetPhysicalCollection;
    rawDb.prepare(`
      UPDATE physical_collections
      SET status = 'delete_pending', retired_at = @at, delete_after = @at
      WHERE name = @name
    `).run({ name, at: "2026-06-04T11:00:00.000Z" });

    await registry.markPhysicalCollectionCleanupFailed(name, "connect ECONNREFUSED", "2026-06-04T13:00:00.000Z");
    let record = await registry.getPhysicalCollection(name);
    assert.equal(record?.status, "cleanup_failed");
    assert.equal(record?.cleanupError, "connect ECONNREFUSED");
    assert.equal(record?.deleteAfter, "2026-06-04T13:00:00.000Z");

    await registry.markPhysicalCollectionDeleted(name);
    record = await registry.getPhysicalCollection(name);
    assert.equal(record?.status, "deleted");
    assert.ok(record?.deletedAt);
    assert.equal(record?.cleanupError, undefined);
    assert.equal(record?.deleteAfter, "2026-06-04T13:00:00.000Z");
    assert.deepEqual(await registry.listDuePhysicalCollectionsForCleanup("2099-01-01T00:00:00.000Z", 10), []);
  });

  it("lists only due delete_pending, cleanup_failed and failed_build physical collections", async () => {
    const collection = await registry.createCollection(context, collectionInput);
    const dueNow = "2026-06-04T12:00:00.000Z";

    async function seedPhysical(options: {
      version: string;
      status: PhysicalCollectionStatus;
      deleteAfter?: string | null;
      cleanupError?: string | null;
    }) {
      const name = createPhysicalCollectionName({
        tenantId: context.tenantId,
        collectionId: collection.id,
        version: options.version,
      });

      await registry.createPhysicalCollectionRecord({
        name,
        tenantId: context.tenantId,
        collectionId: collection.id,
        version: options.version,
        storeConfiguration: { hnsw: { space: "l2" } },
      });

      rawDb.prepare(`
        UPDATE physical_collections
        SET status = @status, delete_after = @deleteAfter, cleanup_error = @cleanupError
        WHERE name = @name
      `).run({
        name,
        status: options.status,
        deleteAfter: options.deleteAfter ?? null,
        cleanupError: options.cleanupError ?? null,
      });

      return name;
    }

    const dueDeletePending = await seedPhysical({
      version: "20260604t110000_000z",
      status: "delete_pending",
      deleteAfter: "2026-06-04T11:30:00.000Z",
    });
    const dueCleanupFailed = await seedPhysical({
      version: "20260604t110500_000z",
      status: "cleanup_failed",
      deleteAfter: "2026-06-04T11:45:00.000Z",
      cleanupError: "first delete failed",
    });

    await seedPhysical({
      version: "20260604t120100_000z",
      status: "delete_pending",
      deleteAfter: "2026-06-04T12:30:00.000Z",
    });
    // A failed build is due once, for what it may have left; after that pass it has no delete_after.
    const dueFailedBuild = await seedPhysical({
      version: "20260604t120200_000z",
      status: "failed_build",
      deleteAfter: "2026-06-04T11:00:00.000Z",
      cleanupError: "build failed",
    });
    await seedPhysical({
      version: "20260604t120210_000z",
      status: "failed_build",
      cleanupError: "build failed, already cleaned up",
    });
    await seedPhysical({
      version: "20260604t120220_000z",
      status: "failed_build",
      deleteAfter: "2026-06-04T12:30:00.000Z",
      cleanupError: "build failed, next attempt later",
    });
    await seedPhysical({
      version: "20260604t120300_000z",
      status: "building",
      deleteAfter: "2026-06-04T11:00:00.000Z",
    });
    await seedPhysical({
      version: "20260604t120400_000z",
      status: "active",
      deleteAfter: "2026-06-04T11:00:00.000Z",
    });
    await seedPhysical({
      version: "20260604t120500_000z",
      status: "retired",
      deleteAfter: "2026-06-04T11:00:00.000Z",
    });
    await seedPhysical({
      version: "20260604t120600_000z",
      status: "deleted",
      deleteAfter: "2026-06-04T11:00:00.000Z",
    });

    const due = await registry.listDuePhysicalCollectionsForCleanup(dueNow, 20);

    assert.deepEqual(
      due.map((record) => ({ name: record.name, status: record.status })),
      [
        { name: dueFailedBuild, status: "failed_build" },
        { name: dueDeletePending, status: "delete_pending" },
        { name: dueCleanupFailed, status: "cleanup_failed" },
      ],
    );
  });

  it("lists physical collections for one collection in newest-first order and tenant scope", async () => {
    const firstCollection = await registry.createCollection(context, {
      ...collectionInput,
      displayName: "First Physical Visibility",
    });
    const secondCollection = await registry.createCollection(context, {
      ...collectionInput,
      displayName: "Second Physical Visibility",
    });

    const firstName = createPhysicalCollectionName({
      tenantId: context.tenantId,
      collectionId: firstCollection.id,
      version: "20260701t100000_000z",
    });
    const secondName = createPhysicalCollectionName({
      tenantId: context.tenantId,
      collectionId: firstCollection.id,
      version: "20260701t101000_000z",
    });
    const otherCollectionName = createPhysicalCollectionName({
      tenantId: context.tenantId,
      collectionId: secondCollection.id,
      version: "20260701t102000_000z",
    });

    await registry.createPhysicalCollectionRecord({
      name: firstName,
      tenantId: context.tenantId,
      collectionId: firstCollection.id,
      version: "20260701t100000_000z",
      storeConfiguration: { hnsw: { space: "l2" } },
    });
    await registry.createPhysicalCollectionRecord({
      name: secondName,
      tenantId: context.tenantId,
      collectionId: firstCollection.id,
      version: "20260701t101000_000z",
      storeConfiguration: { hnsw: { space: "cosine" } },
    });
    await registry.createPhysicalCollectionRecord({
      name: otherCollectionName,
      tenantId: context.tenantId,
      collectionId: secondCollection.id,
      version: "20260701t102000_000z",
      storeConfiguration: { hnsw: { space: "ip" } },
    });

    rawDb.prepare(`
      UPDATE physical_collections
      SET
        status = @status,
        activated_at = @activatedAt,
        retired_at = @retiredAt,
        delete_after = @deleteAfter,
        cleanup_error = @cleanupError
      WHERE name = @name
    `).run({
      name: firstName,
      status: "delete_pending",
      activatedAt: "2026-07-01T10:00:01.000Z",
      retiredAt: "2026-07-01T10:10:00.000Z",
      deleteAfter: "2026-07-01T10:40:00.000Z",
      cleanupError: null,
    });
    rawDb.prepare(`
      UPDATE physical_collections
      SET
        status = @status,
        activated_at = @activatedAt,
        document_count = @documentCount,
        chunk_count = @chunkCount
      WHERE name = @name
    `).run({
      name: secondName,
      status: "active",
      activatedAt: "2026-07-01T10:15:00.000Z",
      documentCount: 12,
      chunkCount: 48,
    });
    rawDb.prepare(`
      UPDATE physical_collections
      SET
        status = @status,
        cleanup_error = @cleanupError
      WHERE name = @name
    `).run({
      name: otherCollectionName,
      status: "failed_build",
      cleanupError: "simulated build failure",
    });

    const result = await registry.listPhysicalCollectionsForCollection(context, firstCollection.id);

    assert.deepEqual(
      result.map((record) => ({
        name: record.name,
        status: record.status,
        version: record.version,
      })),
      [
        { name: secondName, status: "active", version: "20260701t101000_000z" },
        { name: firstName, status: "delete_pending", version: "20260701t100000_000z" },
      ],
    );
    assert.equal(result[0]?.chunkCount, 48);
    assert.equal(result[1]?.deleteAfter, "2026-07-01T10:40:00.000Z");

    const otherTenantResult = await registry.listPhysicalCollectionsForCollection(
      { ...context, tenantId: "other-tenant" },
      firstCollection.id,
    );
    assert.deepEqual(otherTenantResult, []);
  });

  it("builds a tenant-safe aggregate operations summary", async () => {
    const observedAt = "2026-06-30T12:00:00.000Z";
    const creatingCollection = await registry.createCollection(context, {
      ...collectionInput,
      displayName: "Creating Collection",
    });
    const archivedCollection = await registry.createCollection(context, {
      ...collectionInput,
      displayName: "Archived Collection",
    });
    rawDb.prepare(`
      UPDATE collections
      SET status = 'archived'
      WHERE id = ?
    `).run(archivedCollection.id);

    const queuedCollection = await registry.createCollection(context, {
      ...collectionInput,
      displayName: "Queued Collection",
    });
    const queuedJob = await registry.beginIndexJob(context, queuedCollection.id);

    const runningState = await createRunningJob({
      targetVersion: "20260630t115500_000z",
    });
    const succeededState = await createRunningJob({
      targetVersion: "20260630t114500_000z",
    });
    const failedState = await createRunningJob({
      targetVersion: "20260630t113000_000z",
    });
    const cancelledCollection = await registry.createCollection(context, {
      ...collectionInput,
      displayName: "Cancelled Collection",
    });
    const cancelledJob = await registry.beginIndexJob(context, cancelledCollection.id);

    await registry.completeIndexJob(succeededState.job.id, {
      documentCount: 12,
      chunkCount: 48,
      activePhysicalCollection: succeededState.job.targetPhysicalCollection,
      activeVersion: succeededState.job.targetVersion,
      retentionMs: 60_000,
    });
    await registry.failIndexJob(failedState.job.id, "simulated failure");
    await registry.cancelIndexJob(cancelledJob.id);

    rawDb.prepare(`
      UPDATE index_jobs
      SET updated_at = @updatedAt
      WHERE id = @id
    `).run({
      id: queuedJob.id,
      updatedAt: "2026-06-30T11:58:00.000Z",
    });
    rawDb.prepare(`
      UPDATE index_jobs
      SET updated_at = @updatedAt
      WHERE id = @id
    `).run({
      id: runningState.job.id,
      updatedAt: "2026-06-30T11:55:00.000Z",
    });
    rawDb.prepare(`
      UPDATE index_jobs
      SET finished_at = @finishedAt, updated_at = @updatedAt
      WHERE id = @id
    `).run({
      id: failedState.job.id,
      finishedAt: "2026-06-30T11:59:30.000Z",
      updatedAt: "2026-06-30T11:59:30.000Z",
    });

    const deletePendingName = createPhysicalCollectionName({
      tenantId: context.tenantId,
      collectionId: creatingCollection.id,
      version: "20260630t110000_000z",
    });
    await registry.createPhysicalCollectionRecord({
      name: deletePendingName,
      tenantId: context.tenantId,
      collectionId: creatingCollection.id,
      version: "20260630t110000_000z",
      storeConfiguration: { hnsw: { space: "l2" } },
    });
    rawDb.prepare(`
      UPDATE physical_collections
      SET status = 'delete_pending', delete_after = @deleteAfter
      WHERE name = @name
    `).run({
      name: deletePendingName,
      deleteAfter: "2026-06-30T11:00:00.000Z",
    });

    const cleanupFailedName = createPhysicalCollectionName({
      tenantId: context.tenantId,
      collectionId: creatingCollection.id,
      version: "20260630t111500_000z",
    });
    await registry.createPhysicalCollectionRecord({
      name: cleanupFailedName,
      tenantId: context.tenantId,
      collectionId: creatingCollection.id,
      version: "20260630t111500_000z",
      storeConfiguration: { hnsw: { space: "l2" } },
    });
    rawDb.prepare(`
      UPDATE physical_collections
      SET status = 'cleanup_failed', delete_after = @deleteAfter, cleanup_error = @cleanupError
      WHERE name = @name
    `).run({
      name: cleanupFailedName,
      deleteAfter: "2026-06-30T11:30:00.000Z",
      cleanupError: "cleanup retry needed",
    });

    const deletedName = createPhysicalCollectionName({
      tenantId: context.tenantId,
      collectionId: creatingCollection.id,
      version: "20260630t100000_000z",
    });
    await registry.createPhysicalCollectionRecord({
      name: deletedName,
      tenantId: context.tenantId,
      collectionId: creatingCollection.id,
      version: "20260630t100000_000z",
      storeConfiguration: { hnsw: { space: "l2" } },
    });
    rawDb.prepare(`
      UPDATE physical_collections
      SET status = 'delete_pending', delete_after = @deleteAfter
      WHERE name = @name
    `).run({
      name: deletedName,
      deleteAfter: "2026-06-30T10:00:00.000Z",
    });
    await registry.markPhysicalCollectionDeleted(deletedName);

    const summary = await registry.getSystemOperationsSummary(observedAt);

    assert.deepEqual(summary.collections, {
      total: 7,
      // The collection whose first job was cancelled is "not indexed yet" (creating), not failed.
      creating: 2,
      indexing: 2,
      ready: 1,
      failed: 1,
      archived: 1,
    });
    assert.deepEqual(summary.jobs, {
      total: 5,
      active: 2,
      queued: 1,
      running: 1,
      terminal: 3,
      succeeded: 1,
      failed: 1,
      cancelled: 1,
      oldestActiveUpdatedAt: "2026-06-30T11:55:00.000Z",
      oldestActiveAgeSec: 300,
      newestFailureAt: "2026-06-30T11:59:30.000Z",
    });
    assert.deepEqual(summary.physicalCollections, {
      total: 6,
      building: 1,
      active: 1,
      failedBuild: 1,
      deletePending: 1,
      cleanupFailed: 1,
      deleted: 1,
      cleanupBacklog: 2,
      oldestDueDeleteAt: "2026-06-30T11:00:00.000Z",
    });

    const serialized = JSON.stringify(summary);
    assert.equal(serialized.includes(creatingCollection.id), false);
    assert.equal(serialized.includes(runningState.job.id), false);
    assert.equal(serialized.includes(deletePendingName), false);
  });

  it("does not silently mark non-cleanup physical records as deleted or cleanup_failed", async () => {
    const collection = await registry.createCollection(context, collectionInput);

    async function seedPhysical(options: {
      version: string;
      status: PhysicalCollectionStatus;
      cleanupError?: string | null;
    }) {
      const name = createPhysicalCollectionName({
        tenantId: context.tenantId,
        collectionId: collection.id,
        version: options.version,
      });

      await registry.createPhysicalCollectionRecord({
        name,
        tenantId: context.tenantId,
        collectionId: collection.id,
        version: options.version,
        storeConfiguration: { hnsw: { space: "l2" } },
      });

      rawDb.prepare(`
        UPDATE physical_collections
        SET status = @status, cleanup_error = @cleanupError
        WHERE name = @name
      `).run({
        name,
        status: options.status,
        cleanupError: options.cleanupError ?? null,
      });

      return name;
    }

    const activeName = await seedPhysical({
      version: "20260604t121000_000z",
      status: "active",
    });
    // A failed build without delete_after: it already had its cleanup pass.
    const failedBuildName = await seedPhysical({
      version: "20260604t121500_000z",
      status: "failed_build",
      cleanupError: "build failed",
    });

    await assert.rejects(
      () => registry.markPhysicalCollectionDeleted(activeName),
      /not pending cleanup/i,
    );
    await assert.rejects(
      () => registry.markPhysicalCollectionDeleted(failedBuildName),
      /not pending cleanup/i,
    );
    await assert.rejects(
      () => registry.markPhysicalCollectionCleanupFailed(failedBuildName, "delete failed"),
      /not pending cleanup retry/i,
    );

    const active = await registry.getPhysicalCollection(activeName);
    const failedBuild = await registry.getPhysicalCollection(failedBuildName);

    assert.equal(active?.status, "active");
    assert.equal(active?.deletedAt, undefined);
    assert.equal(active?.cleanupError, undefined);
    assert.equal(failedBuild?.status, "failed_build");
    assert.equal(failedBuild?.cleanupError, "build failed");
  });

  it("returns the collection to 'creating' (not indexed yet, not failed) when its first job is cancelled", async () => {
    const collection = await registry.createCollection(context, collectionInput);
    const job = await registry.beginIndexJob(context, collection.id);
    
    assert.equal(collection.status, "creating");
    const indexing = await registry.getVisibleCollection(context, collection.id);
    assert.equal(indexing?.status, "indexing");

    await registry.cancelIndexJob(job.id);
    
    const cancelledJob = await registry.getJob(job.id);
    const restored = await registry.getVisibleCollection(context, collection.id);
    
    assert.equal(cancelledJob?.status, "cancelled");
    // A cancel is not a failure: the panel must not show "Indexing failed" with no error to open.
    assert.equal(restored?.status, "creating");
  });

  it("restores collection to 'ready' when a reindex queued job is cancelled", async () => {
    const { collectionId, job: firstJob } = await createRunningJob();
    await registry.completeIndexJob(firstJob.id, {
      activePhysicalCollection: firstJob.targetPhysicalCollection,
      documentCount: 5,
      chunkCount: 10,
      retentionMs: 0,
    });

    const ready = await registry.getVisibleCollection(context, collectionId);
    assert.equal(ready?.status, "ready");

    const secondJob = await registry.beginIndexJob(context, collectionId);
    const indexing = await registry.getVisibleCollection(context, collectionId);
    assert.equal(indexing?.status, "indexing");

    await registry.cancelIndexJob(secondJob.id);
    
    const cancelledJob = await registry.getJob(secondJob.id);
    const restored = await registry.getVisibleCollection(context, collectionId);
    
    assert.equal(cancelledJob?.status, "cancelled");
    assert.equal(restored?.status, "ready");
    assert.equal(restored?.activePhysicalCollection, firstJob.targetPhysicalCollection);
  });

  it("soft-deletes a collection: marks 'archived' and hides it, while preserving registry invariants", async () => {
    const { collectionId, job: runningJob } = await createRunningJob();
    
    // 1. Delete collection
    const cancelledIds = await registry.deleteCollection(context, collectionId);
    
    // 2. Verify collection is marked as archived and hidden
    assert.deepEqual(cancelledIds, [runningJob.id]);
    const exists = await registry.collectionExists(collectionId);
    assert.equal(exists, false, "collectionExists should return false for archived");
    
    const visible = await registry.getVisibleCollection(context, collectionId);
    assert.equal(visible, null, "getVisibleCollection should return null for archived");
    
    const list = await registry.listVisibleCollections(context);
    assert.ok(!list.find(c => c.id === collectionId), "listVisibleCollections should not include archived");

    // Check raw DB to verify it's still there but 'archived'
    const row = rawDb.prepare("SELECT status FROM collections WHERE id = ?").get(collectionId) as { status: string };
    assert.equal(row.status, "archived");

    // 3. Verify jobs were cancelled
    const cancelledJob = await registry.getJob(runningJob.id);
    assert.equal(cancelledJob?.status, "cancelled");

    // 4. Verify physical collections are marked for deletion but keep collectionId
    const physical = await registry.getPhysicalCollection(runningJob.targetPhysicalCollection);
    assert.equal(physical?.status, "delete_pending");
    assert.equal(physical?.collectionId, collectionId, "physical record must preserve collectionId after archiving");

    // 5. Verify it cannot be reactivated by job completion
    // First, verify we can't begin a new job
    await assert.rejects(
      () => registry.beginIndexJob(context, collectionId),
      /Collection not found/i,
    );

    // Force job and physical collection back to valid states for completion for testing race condition
    rawDb.prepare("UPDATE index_jobs SET status = 'running' WHERE id = ?").run(runningJob.id);
    rawDb.prepare("UPDATE physical_collections SET status = 'building' WHERE name = ?").run(runningJob.targetPhysicalCollection);
    
    await registry.completeIndexJob(runningJob.id, {
      activePhysicalCollection: runningJob.targetPhysicalCollection,
      activeVersion: runningJob.targetVersion,
      documentCount: 100,
      chunkCount: 1000,
      retentionMs: 0,
    });

    const archivedAgain = rawDb.prepare("SELECT status FROM collections WHERE id = ?").get(collectionId) as { status: string };
    assert.equal(archivedAgain.status, "archived", "archived collection should not be reactivated by job completion");
  });

  it("deletes a collection and sets physical collections to delete_pending", async () => {
    const collection = await registry.createCollection(context, collectionInput);
    const physicalName = createPhysicalCollectionName({
      tenantId: context.tenantId,
      collectionId: collection.id,
      version: "v1",
    });

    await registry.createPhysicalCollectionRecord({
      name: physicalName,
      tenantId: context.tenantId,
      collectionId: collection.id,
      version: "v1",
      storeConfiguration: { hnsw: { space: "l2" } },
    });

    await registry.deleteCollection(context, collection.id);

    const exists = await registry.collectionExists(collection.id);
    assert.equal(exists, false);

    const physical = await registry.getPhysicalCollection(physicalName);
    assert.equal(physical?.status, "delete_pending");
    assert.ok(physical?.deleteAfter);
    assert.equal(physical?.collectionId, collection.id);
  });
});
