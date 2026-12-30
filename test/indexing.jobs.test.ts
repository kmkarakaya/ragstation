import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it, before, after } from "node:test";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import { startReindexJob, runIndexJob } from "../src/indexing/jobs.js";
import { addMetadataToChunks, NO_DOCUMENTS_MESSAGE } from "../src/indexing/buildPhysicalCollection.js";
import type { ResolvedConfig } from "../src/config.js";
import type { CollectionRegistry } from "../src/collections/types.js";
import type { KeywordIndex } from "../src/keywordIndex/index.js";
import type { VectorStoreAdapter } from "../src/vectorStores/types.js";
import { makeTestRuntimeConfig } from "./helpers/collections.js";
import type { OperationalLogEvent } from "../src/observability/logger.js";
import { Document } from "@langchain/core/documents";
import { DEFAULT_JSON_MAPPING } from "../src/ingestion/jsonMapping.js";

describe("indexing jobs", () => {
  let registry: CollectionRegistry;
  /**
   * Project root, uploads folder and registry of these tests in a temp folder (makeTestRuntimeConfig): a test that
   * writes a collection's documents never writes into the repository's own data/ folder. Removed after the suite,
   * also when a test fails.
   */
  let runtimeConfig: ResolvedConfig;
  let removeTempFolder: () => Promise<void>;

  async function createCollection(context: { tenantId: string; userId: string; requestId: string }, displayName: string) {
    return registry.createCollection(context, {
      displayName,
      embeddingModel: "test-model",
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 5,
      retrievalDistanceThreshold: 1,
    });
  }

  /** The collection as a completed index job leaves it: an active index a later swap can retire by name. */
  async function giveAnActiveIndex(context: { tenantId: string; userId: string; requestId: string }, collectionId: string) {
    const queued = await registry.beginIndexJob(context, collectionId);
    const running = await registry.markIndexJobRunning(queued.id);
    await registry.createPhysicalCollectionRecord({
      name: running.targetPhysicalCollection,
      tenantId: context.tenantId,
      collectionId,
      version: running.targetVersion,
      storeConfiguration: running.targetStoreConfiguration,
    });
    await registry.completeIndexJob(running.id, {
      activePhysicalCollection: running.targetPhysicalCollection,
      activeVersion: running.targetVersion,
      retentionMs: 1000,
    });
    return running.targetPhysicalCollection;
  }

  before(async () => {
    registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    ({ runtimeConfig, cleanup: removeTempFolder } = await makeTestRuntimeConfig());
  });

  after(async () => {
    registry.close?.();
    await removeTempFolder();
  });

  it("prevents a second queued or running job for the same collection", async () => {
    const context = { tenantId: "test-tenant", userId: "test-user", requestId: "req-1" };

    const collection = await createCollection(context, "Test Collection");

    const job1 = await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });
    assert.equal(job1.status, "queued");

    try {
      await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });
      assert.fail("Should have thrown an error");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      assert.match(message, /queued or running index job/);
      assert.equal((error as any).code, "COLLECTION_INDEX_ALREADY_RUNNING");
    }
  });

  it("target physical name should be Chroma-safe and metadata contains version", async () => {
    const context = { tenantId: "tenant", userId: "u", requestId: "r" };
    const collection = await createCollection(context, "Valid Name");

    const job = await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });
    assert.match(job.targetPhysicalCollection, /^rag_tenant_valid-name-[a-z0-9]+_[0-9]{8}t[0-9]{6}_[0-9]{3}z$/);
  });

  it("allows queued jobs for different collections at the same time", async () => {
    const context = { tenantId: "tenant-parallel", userId: "u", requestId: "r" };
    const collectionA = await createCollection(context, "Parallel A");
    const collectionB = await createCollection(context, "Parallel B");

    const jobA = await startReindexJob({ registry, collectionId: collectionA.id, context, runtimeConfig });
    const jobB = await startReindexJob({ registry, collectionId: collectionB.id, context, runtimeConfig });

    assert.equal(jobA.status, "queued");
    assert.equal(jobB.status, "queued");
    assert.notEqual(jobA.collectionId, jobB.collectionId);
  });

  it("failed build does not change active pointer", async () => {
    const context = { tenantId: "tenant-2", userId: "u", requestId: "r" };
    const collection = await createCollection(context, "Failure Test");

    await registry.updateCollection(context, collection.id, {
      activePhysicalCollection: "rag_tenant-2_failure-test_oldversion",
      activeVersion: "oldversion",
      status: "ready",
    });

    const job = await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });
    
    await registry.failIndexJob(job.id, "Simulated failure");

    const updated = await registry.getVisibleCollection(context, collection.id);
    assert.equal(updated?.status, "ready");
    assert.equal(updated?.activePhysicalCollection, "rag_tenant-2_failure-test_oldversion");
    assert.equal(updated?.activeVersion, "oldversion");
  });

  it("metadata içine collection/version eklenir", () => {
    const chunk = new Document({ pageContent: "test content", metadata: { sourcePath: "a.txt" } });
    const collection = { id: "col-123" } as any;
    
    const result = addMetadataToChunks([chunk], collection, "rag_t_col-123_v1", "v1");
    
    assert.equal(result.length, 1);
    assert.equal(result[0]?.metadata?.chunkIndex, 0);
    assert.equal(result[0]?.metadata?.collectionId, "col-123");
    assert.equal(result[0]?.metadata?.collectionVersion, "v1");
    assert.equal(result[0]?.metadata?.physicalCollection, "rag_t_col-123_v1");
    assert.equal(result[0]?.metadata?.sourcePath, "a.txt");
  });

  it("immutable HNSW/distanceMetric veya embedding model değişince yeni physical collection hedeflenir", async () => {
    const context = { tenantId: "tenant-3", userId: "u", requestId: "r" };
    const collection = await createCollection(context, "Immutable Test");
    await registry.updateCollection(context, collection.id, {
      embeddingModel: "m1",
    });

    const realDate = Date;
    const fixedNow = new realDate("2026-06-04T09:39:48.212Z");

    class FixedDate extends realDate {
      constructor(value?: string | number | Date) {
        super(value ?? fixedNow.toISOString());
      }

      static now(): number {
        return fixedNow.getTime();
      }
    }

    globalThis.Date = FixedDate as unknown as DateConstructor;

    try {
      const queuedJob1 = await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });
      const runningJob1 = await registry.markIndexJobRunning(queuedJob1.id);
      await registry.createPhysicalCollectionRecord({
        name: runningJob1.targetPhysicalCollection,
        tenantId: context.tenantId,
        collectionId: collection.id,
        version: runningJob1.targetVersion,
        storeConfiguration: runningJob1.targetStoreConfiguration,
      });

      const target1 = runningJob1.targetPhysicalCollection;

      await registry.completeIndexJob(runningJob1.id, {
        activePhysicalCollection: target1,
        activeVersion: runningJob1.targetVersion,
        documentCount: 1,
        chunkCount: 1,
        retentionMs: 0,
      });

      await registry.updateCollection(context, collection.id, {
        embeddingModel: "m2",
        distanceMetric: "cosine"
      });

      const job2 = await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });
      const target2 = job2.targetPhysicalCollection;

      assert.notEqual(target1, target2, "New index job should target a new physical collection name due to versioning.");
      assert.ok(target2.startsWith("rag_tenant-3_immutable"), "Should follow Chroma-safe naming");
    } finally {
      globalThis.Date = realDate;
    }
  });

  it("runIndexJob uses the stored targetVersion instead of deriving it from the job id", async () => {
    const createdRecordVersions: string[] = [];
    const failedMessages: string[] = [];
    const job = {
      id: "manual_job_id",
      collectionId: "col-1",
      tenantId: "tenant-x",
      status: "queued",
      targetPhysicalCollection: "ab",
      targetVersion: "explicit-version",
      targetStoreConfiguration: { hnsw: { space: "l2" } },
      lockToken: "lock-1",
      requestedMode: "auto",
      mode: null,
      fullReason: null,
      reusedFileCount: null,
      reusedChunkCount: null,
      requestedBy: null,
      changes: null,
      targetEmbeddingProvider: "builtin",
      targetEmbeddingModel: "embed-test",
      createdAt: "2026-06-04T00:00:00.000Z",
      updatedAt: "2026-06-04T00:00:00.000Z",
    } as const;

    let currentStatus: "queued" | "running" | "failed" = job.status;
    const fakeRegistry: CollectionRegistry = {
      listVisibleCollections: async () => [],
      countAllCollections: async () => 0,
      setIndexJobSourceFingerprint: () => {},
      getLastFinishedJobSourceFingerprint: () => null,
      setIndexJobChanges: () => {},
      getLastSucceededJobSourceFiles: () => null,
      listDocumentOcrNeeds: async () => [],
      recordDocumentOcrNeeds: async () => {},
      removeDocumentOcrNeeds: async () => {},
      listHiddenDocuments: async () => [],
      hideDocument: async () => {},
      listEvalQuestions: async () => [],
      replaceEvalQuestions: async () => {},
      createEvalRun: async () => {},
      updateEvalRunProgress: async () => {},
      finishEvalRun: async () => {},
      getEvalRun: async () => null,
      listEvalRuns: async () => [],
      deleteEvalRun: async () => {},
    cancelEvalRun: async () => false,
      interruptRunningEvalRuns: async () => 0,
      unhideDocument: async () => {},
      listFolderCollections: () => [],
      markDocumentsChanged: async () => {},
      listEmbeddingServices: async () => [],
      getEmbeddingService: async () => null,
      createEmbeddingService: async () => { throw new Error("not used"); },
      updateEmbeddingService: async () => { throw new Error("not used"); },
      deleteEmbeddingService: async () => {},
      listCollectionsUsingEmbeddingService: async () => [],
      listRerankServices: async () => [],
      getRerankService: async () => null,
      createRerankService: async () => { throw new Error("not used"); },
      updateRerankService: async () => { throw new Error("not used"); },
      deleteRerankService: async () => {},
      listCollectionsUsingRerankService: async () => [],
      listChatServices: async () => [],
      getChatService: async () => null,
      createChatService: async () => { throw new Error("not used"); },
      updateChatService: async () => { throw new Error("not used"); },
      deleteChatService: async () => {},
      getChatSettings: async () => null,
      setChatSettings: async () => { throw new Error("not used"); },
      clearChatSettings: async () => {},
      getChatSystemPrompt: async () => null,
      setChatSystemPrompt: async () => { throw new Error("not used"); },
      clearChatSystemPrompt: async () => {},
      listAccessKeys: async () => [],
      getAccessKey: async () => null,
      createAccessKey: async () => { throw new Error("not used"); },
      updateAccessKey: async () => { throw new Error("not used"); },
      deleteAccessKey: async () => {},
      findAccessKeyBySecret: async () => null,
      touchAccessKey: async () => {},
      getVisibleCollection: async () => ({
        id: "col-1",
        tenantId: "tenant-x",
        hybridSearch: false, keywordWeight: null,
        neighbourPassages: false, neighbourWindow: null, mmr: false, mmrLambda: null,
        ocr: false, ocrLanguages: ["eng"], jsonMapping: DEFAULT_JSON_MAPPING,
        displayName: "Test",
        status: "indexing",
        sourceFolder: null,
        documentsChanged: false,
        embeddingProvider: "builtin",
        embeddingModel: "embed",
        distanceMetric: "l2",
        storeConfiguration: { hnsw: { space: "l2" } },
        chunkSize: 10,
        chunkOverlap: 0,
        retrievalK: 1,
        retrievalDistanceThreshold: 1,
        createdBy: "system",
        createdAt: "2026-06-04T00:00:00.000Z",
        updatedAt: "2026-06-04T00:00:00.000Z",
      }),
      listJobs: async () => ({ jobs: [], nextCursor: null }),
      getSystemOperationsSummary: async (nowIso) => ({
        observedAt: nowIso,
        collections: {
          total: 0,
          creating: 0,
          indexing: 0,
          ready: 0,
          failed: 0,
          archived: 0,
        },
        jobs: {
          total: 0,
          active: 0,
          queued: 0,
          running: 0,
          terminal: 0,
          succeeded: 0,
          failed: 0,
          cancelled: 0,
          oldestActiveUpdatedAt: null,
          oldestActiveAgeSec: null,
          newestFailureAt: null,
        },
        physicalCollections: {
          total: 0,
          building: 0,
          active: 0,
          failedBuild: 0,
          deletePending: 0,
          cleanupFailed: 0,
          deleted: 0,
          cleanupBacklog: 0,
          oldestDueDeleteAt: null,
        },
      }),
      getJob: async () => ({ ...job, status: currentStatus }),
      getJobContexts: async () => new Map(),
      listJobEvents: async () => [],
      appendJobEvent: async () => ({
        id: `${job.id}:evt:1`,
        jobId: job.id,
        tenantId: job.tenantId,
        collectionId: job.collectionId,
        sequence: 1,
        status: "running",
        stage: "running",
        code: "JOB_RUNNING",
        level: "info",
        message: "stub",
        createdAt: "2026-06-04T00:00:00.000Z",
      }),
      deleteJob: async () => {},
      deleteJobs: async () => {},
      getActiveJobForCollection: async () => null,
      createCollection: async () => {
        throw new Error("not used");
      },
      updateCollection: async () => {
        throw new Error("not used");
      },
      deleteCollection: async () => [],
      beginIndexJob: async () => {
        throw new Error("not used");
      },
      cancelIndexJob: async () => {
        throw new Error("not used");
      },
      markIndexJobRunning: async () => {
        currentStatus = "running";
        return { ...job, status: "running" };
      },
      completeIndexJob: async () => {
        throw new Error("completeIndexJob should not be reached in this test");
      },
      failIndexJob: async (_jobId, error) => {
        currentStatus = "failed";
        failedMessages.push(error);
        return { ...job, status: "failed", error };
      },
      failStaleJobs: async () => 0,
      recordIndexJobHeartbeat: async () => {},
      getPhysicalCollection: async () => null,
      createPhysicalCollectionRecord: async (input) => {
        createdRecordVersions.push(input.version);
        return {
          name: input.name,
          tenantId: input.tenantId,
          collectionId: input.collectionId,
          version: input.version,
          status: "building",
          storeConfiguration: input.storeConfiguration,
          createdAt: "2026-06-04T00:00:00.000Z",
        };
      },
      markPhysicalCollectionDeleted: async () => {},
      markPhysicalCollectionCleanupFailed: async () => {},
      listDuePhysicalCollectionsForCleanup: async () => [],
      listLivePhysicalCollectionNames: async () => [],
      listPhysicalCollectionsForCollection: async () => [],
      collectionExists: async () => true,
    };

    await runIndexJob({
      registry: fakeRegistry,
      jobId: job.id,
      runtimeConfig,
      log: () => {},
      deps: {
        buildPhysicalCollection: async () => {
          throw new Error("Simulated build failure");
        },
      },
    });

    assert.deepEqual(createdRecordVersions, ["explicit-version"]);
    assert.equal(failedMessages.length, 1);
  });

  it("runIndexJob marks the created physical record active on success", async () => {
    const context = { tenantId: "tenant-success", userId: "u", requestId: "r" };
    const collection = await createCollection(context, "Successful Build");
    const job = await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });
    const logEvents: OperationalLogEvent[] = [];

    await runIndexJob({
      registry,
      jobId: job.id,
      runtimeConfig,
      log: () => {},
      logEvent: (event) => {
        logEvents.push(event);
      },
      deps: {
        // Two files, one of them a two-page PDF: three loaded parts.
        buildPhysicalCollection: async () => ({
          sourceDocumentCount: 3,
          parsedSourceDocumentCount: 3,
          indexedFileCount: 2,
          chunkCount: 5,
        }),
      },
    });

    const finishedJob = await registry.getJob(job.id);
    const updatedCollection = await registry.getVisibleCollection(context, collection.id);
    const physical = await registry.getPhysicalCollection(job.targetPhysicalCollection);

    assert.equal(finishedJob?.status, "succeeded");
    assert.equal(updatedCollection?.status, "ready");
    assert.equal(updatedCollection?.activePhysicalCollection, job.targetPhysicalCollection);
    assert.equal(updatedCollection?.activeVersion, job.targetVersion);
    assert.equal(updatedCollection?.indexedFileCount, 2);
    assert.equal(updatedCollection?.documentCount, 3);
    assert.equal(updatedCollection?.chunkCount, 5);
    assert.equal(finishedJob?.indexedFileCount, 2);
    assert.equal(finishedJob?.documentCount, 3);
    assert.equal(physical?.indexedFileCount, 2);
    assert.equal(physical?.documentCount, 3);
    assert.equal(physical?.status, "active");
    assert.equal(physical?.version, job.targetVersion);
    const startedEvent = logEvents.find((event) => event.operation === "index_job" && event.status === "started");
    assert.ok(startedEvent);
    assert.equal(startedEvent.jobId, job.id);
    assert.equal(startedEvent.collectionId, collection.id);
    assert.equal(startedEvent.physicalCollection, job.targetPhysicalCollection);

    const succeededEvent = logEvents.find((event) => event.operation === "index_job" && event.status === "succeeded");
    assert.ok(succeededEvent);
    assert.equal(succeededEvent.jobId, job.id);
    assert.equal(succeededEvent.details?.chunkCount, 5);
    assert.equal(succeededEvent.details?.indexedFileCount, 2);
    assert.equal(typeof succeededEvent.latencyMs, "number");
  });

  it("runIndexJob persists a stage timeline for queued, running, build, and success events", async () => {
    const context = { tenantId: "tenant-events", userId: "u", requestId: "r" };
    const collection = await createCollection(context, "Event Timeline");
    const job = await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });

    await runIndexJob({
      registry,
      jobId: job.id,
      runtimeConfig,
      log: () => {},
      deps: {
        buildPhysicalCollection: async (input) => {
          await input.onEvent?.({
            status: "running",
            stage: "loading_source",
            code: "SOURCE_ANALYSIS_COMPLETED",
            message: "Indexing source analysis completed.",
            details: {
              fileCount: 2,
              parsedSourceDocumentCount: 3,
            },
            progress: {
              phase: 3,
              phaseCount: 6,
              itemsCompleted: 3,
              unit: "documents",
            },
          });
          await input.onEvent?.({
            status: "running",
            stage: "chunking",
            code: "CHUNKING_COMPLETED",
            message: "Chunking completed.",
            details: {
              chunkCount: 5,
            },
            progress: {
              phase: 4,
              phaseCount: 6,
              itemsCompleted: 5,
              itemsTotal: 5,
              unit: "chunks",
            },
          });

          return {
            sourceDocumentCount: 3,
            parsedSourceDocumentCount: 3,
            indexedFileCount: 2,
            chunkCount: 5,
          };
        },
      },
    });

    const events = await registry.listJobEvents(context, job.id);
    assert.deepEqual(events.map((event) => event.code), [
      "JOB_QUEUED",
      "JOB_RUNNING",
      "TARGET_RECORD_CREATED",
      "SOURCE_ANALYSIS_COMPLETED",
      "CHUNKING_COMPLETED",
      "JOB_SUCCEEDED",
    ]);
    assert.deepEqual(events.map((event) => event.sequence), [1, 2, 3, 4, 5, 6]);
    assert.equal(events[events.length - 1]?.details?.chunkCount, 5);
    assert.equal(events[events.length - 1]?.details?.indexedFileCount, 2);
    assert.equal(events[events.length - 1]?.status, "succeeded");
  });

  it("runIndexJob keeps the previous active pointer and marks the target record failed_build on build failure", async () => {
    const context = { tenantId: "tenant-build-fail", userId: "u", requestId: "r" };
    const collection = await createCollection(context, "Build Fail");
    await registry.updateCollection(context, collection.id, {
      status: "ready",
      activePhysicalCollection: "rag_tenant-build-fail_build-fail-old_v1",
      activeVersion: "v1",
    });

    const job = await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });

    await runIndexJob({
      registry,
      jobId: job.id,
      runtimeConfig,
      log: () => {},
      deps: {
        buildPhysicalCollection: async () => {
          throw new Error("Injected build failure");
        },
      },
    });

    const failedJob = await registry.getJob(job.id);
    const updatedCollection = await registry.getVisibleCollection(context, collection.id);
    const physical = await registry.getPhysicalCollection(job.targetPhysicalCollection);

    assert.equal(failedJob?.status, "failed");
    assert.equal(failedJob?.error, "Injected build failure");
    assert.equal(updatedCollection?.status, "ready");
    assert.equal(updatedCollection?.activePhysicalCollection, "rag_tenant-build-fail_build-fail-old_v1");
    assert.equal(updatedCollection?.activeVersion, "v1");
    assert.equal(physical?.status, "failed_build");
    assert.equal(physical?.cleanupError, "Injected build failure");
  });

  it("runIndexJob fails and does not swap pointer when buildPhysicalCollection throws due to empty source", async () => {
    const context = { tenantId: "tenant-empty-fail", userId: "u", requestId: "r" };
    const collection = await createCollection(context, "Empty Fail Test");
    await registry.updateCollection(context, collection.id, {
      status: "ready",
      activePhysicalCollection: "rag_tenant-empty-fail_v_old",
      activeVersion: "v_old",
    });

    const job = await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });

    await runIndexJob({
      registry,
      jobId: job.id,
      runtimeConfig,
      log: () => {},
      deps: {
        buildPhysicalCollection: async () => {
          throw new Error(NO_DOCUMENTS_MESSAGE);
        },
      },
    });

    const failedJob = await registry.getJob(job.id);
    const updatedCollection = await registry.getVisibleCollection(context, collection.id);
    const physical = await registry.getPhysicalCollection(job.targetPhysicalCollection);

    assert.equal(failedJob?.status, "failed");
    assert.match(failedJob?.error || "", /no indexable documents/i);
    assert.equal(updatedCollection?.status, "ready");
    assert.equal(updatedCollection?.activePhysicalCollection, "rag_tenant-empty-fail_v_old");
    assert.equal(physical?.status, "failed_build");
  });

  it("runIndexJob keeps what the build learned about the OCR of the collection's documents", async () => {
    const context = { tenantId: "tenant-ocr", userId: "u", requestId: "r" };
    const collection = await createCollection(context, "OCR Knowledge");
    const job = await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });
    const folder = path.join(runtimeConfig.uploadsDir, collection.id);
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, "scan.pdf"), "a scanned page");
    // What the last index knew: nothing yet.
    assert.deepEqual(await registry.listDocumentOcrNeeds(context, collection.id), []);

    let knownToTheBuild: Map<string, boolean> | undefined;
    await runIndexJob({
      registry,
      jobId: job.id,
      runtimeConfig,
      log: () => {},
      deps: {
        buildPhysicalCollection: async (input) => {
          knownToTheBuild = input.knownOcrNeeds;
          await input.onOcrNeeds?.([{ filePath: path.join(folder, "scan.pdf"), ocrNeed: { needed: true, reason: "scanned_pages" } }]);
          return { sourceDocumentCount: 1, parsedSourceDocumentCount: 1, indexedFileCount: 1, chunkCount: 1 };
        },
      },
    });

    const stats = await fs.stat(path.join(folder, "scan.pdf"));
    assert.deepEqual(knownToTheBuild, new Map(), "an index with nothing recorded knows nothing");
    assert.deepEqual(await registry.listDocumentOcrNeeds(context, collection.id), [
      { fileName: "scan.pdf", needed: true, reason: "scanned_pages", sizeBytes: stats.size, modifiedAt: stats.mtime.toISOString() },
    ]);

    // The next job of the collection is told what is known, by the path its chunks carry.
    const next = await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });
    await runIndexJob({
      registry,
      jobId: next.id,
      runtimeConfig,
      log: () => {},
      deps: {
        buildPhysicalCollection: async (input) => {
          knownToTheBuild = input.knownOcrNeeds;
          return { sourceDocumentCount: 1, parsedSourceDocumentCount: 1, indexedFileCount: 1, chunkCount: 1 };
        },
      },
    });
    assert.deepEqual(knownToTheBuild, new Map([[path.join(folder, "scan.pdf"), true]]));
  });

  it("runIndexJob tells the build which documents are hidden, in the scan's own name shape", async () => {
    const context = { tenantId: "tenant-hidden", userId: "u", requestId: "r" };
    const collection = await createCollection(context, "Hidden Documents");
    const job = await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });
    await registry.hideDocument({ tenantId: context.tenantId, collectionId: collection.id, fileName: "secret.txt", hiddenBy: "u" });
    await registry.hideDocument({ tenantId: context.tenantId, collectionId: collection.id, fileName: "nested/inner.txt", hiddenBy: "u" });

    let hiddenToTheBuild: ReadonlySet<string> | undefined;
    await runIndexJob({
      registry,
      jobId: job.id,
      runtimeConfig,
      log: () => {},
      deps: {
        buildPhysicalCollection: async (input) => {
          hiddenToTheBuild = input.hiddenSourceFiles;
          return { sourceDocumentCount: 1, parsedSourceDocumentCount: 1, indexedFileCount: 1, chunkCount: 1 };
        },
      },
    });
    assert.deepEqual(hiddenToTheBuild, new Set(["secret.txt", "nested/inner.txt"]));

    // Nothing hidden: the build is not even given the set.
    await registry.unhideDocument({ tenantId: context.tenantId, collectionId: collection.id, fileName: "secret.txt" });
    await registry.unhideDocument({ tenantId: context.tenantId, collectionId: collection.id, fileName: "nested/inner.txt" });
    const next = await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });
    hiddenToTheBuild = new Set(["unset-marker"]);
    await runIndexJob({
      registry,
      jobId: next.id,
      runtimeConfig,
      log: () => {},
      deps: {
        buildPhysicalCollection: async (input) => {
          hiddenToTheBuild = input.hiddenSourceFiles;
          return { sourceDocumentCount: 1, parsedSourceDocumentCount: 1, indexedFileCount: 1, chunkCount: 1 };
        },
      },
    });
    assert.equal(hiddenToTheBuild, undefined);
  });

  it("a job that cannot read the hidden documents fails instead of reading them back in", async () => {
    const context = { tenantId: "tenant-hidden-read", userId: "u", requestId: "r" };
    const collection = await createCollection(context, "Hidden Read Failure");
    await registry.hideDocument({ tenantId: context.tenantId, collectionId: collection.id, fileName: "secret.txt", hiddenBy: "u" });
    const job = await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });

    // The registry cannot answer which documents are out of search. Building anyway would put secret.txt in front
    // of every searcher when the swap happens, so the job must fail with the old index still active.
    const blindRegistry = new Proxy(registry, {
      get(target, property, receiver) {
        if (property === "listHiddenDocuments") return async () => { throw new Error("hidden documents unreadable"); };
        return Reflect.get(target, property, receiver);
      },
    }) as CollectionRegistry;

    let built = false;
    const result = await runIndexJob({
      registry: blindRegistry,
      jobId: job.id,
      runtimeConfig,
      log: () => {},
      deps: {
        buildPhysicalCollection: async () => {
          built = true;
          return { sourceDocumentCount: 1, parsedSourceDocumentCount: 1, indexedFileCount: 1, chunkCount: 1 };
        },
      },
    });
    assert.equal(built, false, "the build never ran");
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /hidden documents unreadable/);
    assert.deepEqual(await registry.listHiddenDocuments(context, collection.id), ["secret.txt"], "the switch survived");
  });

  it("a document taken out of search while the job runs is not in the index the job swaps in", async () => {
    const context = { tenantId: "tenant-hidden-race", userId: "u", requestId: "r" };
    const collection = await createCollection(context, "Hidden Race");
    const job = await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });
    const folder = path.join(runtimeConfig.uploadsDir, collection.id);

    // The interleaving the documents API's 409 check cannot close: the hide's check found no job, the job started,
    // read the hidden list (secret.txt was still visible) and is now building. The hide lands before the swap.
    const deleted: Array<{ collectionName: string; sourcePath: string }> = [];
    const keywordDeleted: string[] = [];
    const result = await runIndexJob({
      registry,
      jobId: job.id,
      runtimeConfig,
      log: () => {},
      vectorStoreAdapter: {
        deleteSourceChunks: async (input: { collectionName: string; sourcePath: string }) => {
          deleted.push(input);
          return { chunkCount: 4, documentCount: 1 };
        },
      } as unknown as VectorStoreAdapter,
      keywordIndex: {
        deleteBySourcePath: (name: string, sourcePath: string) => { keywordDeleted.push(`${name}:${sourcePath}`); return 4; },
      } as unknown as KeywordIndex,
      deps: {
        buildPhysicalCollection: async () => {
          await registry.hideDocument({ tenantId: context.tenantId, collectionId: collection.id, fileName: "secret.txt", hiddenBy: "u" });
          return { sourceDocumentCount: 2, parsedSourceDocumentCount: 2, indexedFileCount: 2, chunkCount: 6 };
        },
      },
    });

    assert.equal(result.status, "succeeded");
    // Out of the new index before the swap, on the same path string a delete uses, and out of the keyword index.
    assert.deepEqual(deleted, [{ collectionName: job.targetPhysicalCollection, sourcePath: path.join(folder, "secret.txt") }]);
    assert.deepEqual(keywordDeleted, [`${job.targetPhysicalCollection}:${path.join(folder, "secret.txt")}`]);
    // The counts of the finished job do not carry the hidden document.
    assert.equal(result.chunkCount, 2);
    assert.equal(result.documentCount, 1);
    assert.equal(result.indexedFileCount, 1);
    assert.deepEqual(await registry.listHiddenDocuments(context, collection.id), ["secret.txt"], "the switch survived");
  });

  it("a second read of the hidden documents that throws fails the job and leaves the old index serving", async () => {
    const context = { tenantId: "tenant-hidden-reread", userId: "u", requestId: "r" };
    const collection = await createCollection(context, "Hidden Re-read Failure");
    await registry.hideDocument({ tenantId: context.tenantId, collectionId: collection.id, fileName: "secret.txt", hiddenBy: "u" });
    // An old index is serving; a failure here must leave it exactly as it is.
    const oldIndex = await giveAnActiveIndex(context, collection.id);
    const job = await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });

    // The list the build skipped with was read before the build; the read just before the swap cannot be answered.
    let reads = 0;
    const flakyRegistry = new Proxy(registry, {
      get(target, property, receiver) {
        if (property === "listHiddenDocuments") return async (...args: Parameters<CollectionRegistry["listHiddenDocuments"]>) => {
          reads += 1;
          if (reads > 1) throw new Error("hidden documents unreadable on the second read");
          return target.listHiddenDocuments(...args);
        };
        return Reflect.get(target, property, receiver);
      },
    }) as CollectionRegistry;

    const result = await runIndexJob({
      registry: flakyRegistry,
      jobId: job.id,
      runtimeConfig,
      log: () => {},
      deps: {
        buildPhysicalCollection: async () => ({ sourceDocumentCount: 1, parsedSourceDocumentCount: 1, indexedFileCount: 1, chunkCount: 1 }),
      },
    });
    // The job fails with the reason; the swap never happened: the old active index serves as it was, the
    // abandoned target is cleaned up with the retired indexes, the hidden row stays, and re-indexing is the retry.
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /hidden documents unreadable on the second read/);
    const after = await registry.getVisibleCollection(context, collection.id);
    assert.equal(after?.activePhysicalCollection, oldIndex, "the old index still serves");
    assert.deepEqual(await registry.listHiddenDocuments(context, collection.id), ["secret.txt"], "the hidden row stayed: a re-index is the retry");

    const retry = await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });
    const retried = await runIndexJob({
      registry,
      jobId: retry.id,
      runtimeConfig,
      log: () => {},
      deps: {
        buildPhysicalCollection: async () => ({ sourceDocumentCount: 1, parsedSourceDocumentCount: 1, indexedFileCount: 1, chunkCount: 1 }),
      },
    });
    assert.equal(retried.status, "succeeded", `the admin's retry works: ${retried.error}`);
    const afterRetry = await registry.getVisibleCollection(context, collection.id);
    assert.equal(afterRetry?.activePhysicalCollection, retry.targetPhysicalCollection);
  });

  it("a removal of a document hidden during the build that throws fails the job before the swap", async () => {
    const context = { tenantId: "tenant-hidden-remove-fail", userId: "u", requestId: "r" };
    const collection = await createCollection(context, "Hidden Removal Failure");
    const oldIndex = await giveAnActiveIndex(context, collection.id);
    const job = await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });

    const result = await runIndexJob({
      registry,
      jobId: job.id,
      runtimeConfig,
      log: () => {},
      // The hide landed while the build ran; the removal of its chunks from the new index cannot be done.
      vectorStoreAdapter: {
        deleteSourceChunks: async () => { throw new Error("chromadb unreachable during the removal"); },
      } as unknown as VectorStoreAdapter,
      deps: {
        buildPhysicalCollection: async () => {
          await registry.hideDocument({ tenantId: context.tenantId, collectionId: collection.id, fileName: "secret.txt", hiddenBy: "u" });
          return { sourceDocumentCount: 2, parsedSourceDocumentCount: 2, indexedFileCount: 2, chunkCount: 6 };
        },
      },
    });
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /chromadb unreachable during the removal/);
    const after = await registry.getVisibleCollection(context, collection.id);
    assert.equal(after?.activePhysicalCollection, oldIndex, "the old index still serves");
    assert.deepEqual(await registry.listHiddenDocuments(context, collection.id), ["secret.txt"], "the hidden row stayed: a re-index is the retry");
  });

  it("a document hidden during the build that never reached the new index does not lower indexedFileCount", async () => {
    const context = { tenantId: "tenant-hidden-count", userId: "u", requestId: "r" };
    const collection = await createCollection(context, "Hidden Count");
    const job = await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });

    const result = await runIndexJob({
      registry,
      jobId: job.id,
      runtimeConfig,
      log: () => {},
      vectorStoreAdapter: {
        // The document has no chunk in the new index: its load failed while the build ran.
        deleteSourceChunks: async () => ({ chunkCount: 0, documentCount: 0 }),
      } as unknown as VectorStoreAdapter,
      deps: {
        buildPhysicalCollection: async () => {
          await registry.hideDocument({ tenantId: context.tenantId, collectionId: collection.id, fileName: "secret.txt", hiddenBy: "u" });
          // The build indexed one file; secret.txt never reached the new index, so it is not among them.
          return {
            sourceDocumentCount: 1, parsedSourceDocumentCount: 1, indexedFileCount: 1, chunkCount: 2,
            indexedFileNames: ["notes.txt"],
          };
        },
      },
    });
    assert.equal(result.status, "succeeded");
    assert.equal(result.indexedFileCount, 1, "the count goes down only for a file the build actually indexed");
  });

  it("runIndexJob returns cancelled status and does not emit failure log when aborted", async () => {
    const context = { tenantId: "tenant-abort", userId: "u", requestId: "r" };
    const collection = await createCollection(context, "Abort Test");
    const job = await startReindexJob({ registry, collectionId: collection.id, context, runtimeConfig });
    const logEvents: OperationalLogEvent[] = [];

    const controller = new AbortController();
    controller.abort();

    const result = await runIndexJob({
      registry,
      jobId: job.id,
      runtimeConfig,
      signal: controller.signal,
      log: () => {},
      logEvent: (event) => {
        logEvents.push(event);
      },
      deps: {
        buildPhysicalCollection: async () => {
          throw new Error("Build aborted");
        },
      },
    });

    assert.equal(result.status, "cancelled");
    const failedEvent = logEvents.find((event) => event.operation === "index_job" && event.status === "failed");
    assert.ok(!failedEvent, "Should not emit failure log for abort");
    
    const jobInRegistry = await registry.getJob(job.id);
    assert.equal(jobInRegistry?.status, "cancelled");
  });
});
