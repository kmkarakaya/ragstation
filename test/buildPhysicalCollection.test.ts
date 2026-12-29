import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Document } from "@langchain/core/documents";
import { DEFAULT_JSON_MAPPING } from "../src/ingestion/jsonMapping.js";
import fs from "node:fs/promises";
import path from "node:path";
import { inProcessParser } from "../src/ingestion/parsingWorkerHost.js";
import { NO_FOLDER_DOCUMENTS_MESSAGE } from "../src/indexing/buildPhysicalCollection.js";
import { makeTestRuntimeConfig } from "./helpers/collections.js";
import { ALL_DOCUMENTS_HIDDEN_MESSAGE, allDocumentsHiddenWithUnsupportedMessage, buildPhysicalCollection, NO_DOCUMENTS_MESSAGE } from "../src/indexing/buildPhysicalCollection.js";
import { summarizeJobProgress } from "../src/indexing/jobProgress.js";
import { config } from "../src/config.js";
import { collectionFolder } from "../src/documents/collectionFiles.js";
import { documentEmbeddingBatchSize } from "../src/embeddings/index.js";
import type { IndexJobEvent } from "../src/collections/types.js";
import type { OperationalLogEvent } from "../src/observability/logger.js";
import { OperationTimeoutError } from "../src/observability/timeout.js";
import { RagQueryError } from "../src/rag.js";

/** Embeddings that need no model: one one-dimensional vector per text. */
const fakeEmbeddings = { embedDocuments: async (texts: string[]) => texts.map(() => [0]) } as any;

describe("buildPhysicalCollection", () => {
  it("uses the collection embedding model and distance metric when building a physical collection", async () => {
    const createCalls: Array<Record<string, unknown>> = [];
    const vectorStoreCalls: Array<Record<string, unknown>> = [];
    const embeddingTargets: Array<Record<string, unknown>> = [];
    const logEvents: OperationalLogEvent[] = [];

    const result = await buildPhysicalCollection({
      collection: {
        id: "collection-1",
        tenantId: "default",
        hybridSearch: false, keywordWeight: null,
        neighbourPassages: false, neighbourWindow: null, mmr: false, mmrLambda: null,
        ocr: false, ocrLanguages: ["eng"], jsonMapping: DEFAULT_JSON_MAPPING,
        displayName: "Test",
        status: "indexing",
        documentsChanged: false, sourceFolder: null,
        embeddingProvider: "builtin" as const,
        embeddingModel: "embed-build-specific",
        distanceMetric: "cosine",
        storeConfiguration: {
          hnsw: {
            space: "l2",
            ef_construction: 128,
          },
        },
        chunkSize: 100,
        chunkOverlap: 0,
        retrievalK: 5,
        retrievalDistanceThreshold: 0.5,
        createdBy: "system",
        createdAt: "2026-06-04T00:00:00.000Z",
        updatedAt: "2026-06-04T00:00:00.000Z",
      },
      targetPhysicalCollection: "rag_default_collection-1_20260604t120000_001z",
      targetVersion: "20260604t120000_001z",
      runtimeConfig: config,
      jobId: "job-build-1",
      log: () => {},
      logEvent: (event) => {
        logEvents.push(event);
      },
      deps: {
        analyzeIndexingSource: async () => ({
          sourcePath: "data",
          sourceFiles: [],
          fileCount: 1,
          skippedFileCount: 0,
          loadedDocumentCount: 1,
          unsupportedFiles: [],
          fileWarnings: [],
          documents: [
            new Document({
              pageContent: "content",
              metadata: { documentId: "doc-1", sourcePath: "data/file.txt", sourceType: "text" },
            }),
          ],
        }),
        splitDocuments: async (documents) => documents,
        createCollection: async (input) => {
          createCalls.push(input as unknown as Record<string, unknown>);
        },
        createVectorStore: (input) => {
          vectorStoreCalls.push(input as unknown as Record<string, unknown>);
          return {
            addVectors: async () => [],
          } as any;
        },
        getEmbeddings: (_runtimeConfig, target) => {
          embeddingTargets.push(target as unknown as Record<string, unknown>);
          return fakeEmbeddings;
        },
        assertReadable: async () => ({ count: 1 }),
        deleteCollection: async () => {},
      },
    });

    assert.equal(result.chunkCount, 1);
    assert.equal(createCalls.length, 1);
    // The job's own store configuration (fixed when the job was created) wins over a later edit of the metric.
    assert.equal(createCalls[0]?.distanceMetric, "l2");
    assert.equal(result.indexSettings.distanceMetric, "l2");
    assert.deepEqual(createCalls[0]?.storeConfiguration, {
      hnsw: {
        space: "l2",
        ef_construction: 128,
      },
    });
    assert.equal(vectorStoreCalls.length, 1);
    assert.equal(vectorStoreCalls[0]?.embeddingModel, "embed-build-specific");
    // The build embeds with the same target the vector store is created for.
    assert.deepEqual(embeddingTargets, [{ provider: "builtin", model: "embed-build-specific" }]);
    assert.ok(logEvents.some((event) => (
      event.operation === "index_build"
      && event.status === "started"
      && event.collectionId === "collection-1"
      && event.physicalCollection === "rag_default_collection-1_20260604t120000_001z"
      && event.jobId === "job-build-1"
    )));
    const succeededEvent = logEvents.find((event) => event.operation === "index_build" && event.status === "succeeded");
    assert.ok(succeededEvent);
    assert.equal(succeededEvent.collectionId, "collection-1");
    assert.equal(succeededEvent.details?.chunkCount, 1);
    assert.equal(typeof succeededEvent.latencyMs, "number");
  });

  it("counts indexed files apart from loaded document parts (a PDF gives one per page)", async () => {
    const events: Array<{ code: string; details?: Record<string, unknown> }> = [];
    const page = (sourcePath: string, n: number) => new Document({
      pageContent: `page ${n}`,
      metadata: { documentId: `${sourcePath}#${n}`, sourcePath, sourceType: "pdf" },
    });

    const result = await buildPhysicalCollection({
      collection: {
        id: "collection-files",
        tenantId: "default",
        hybridSearch: false, keywordWeight: null,
        neighbourPassages: false, neighbourWindow: null, mmr: false, mmrLambda: null,
        ocr: false, ocrLanguages: ["eng"], jsonMapping: DEFAULT_JSON_MAPPING,
        displayName: "Files",
        status: "indexing",
        documentsChanged: false, sourceFolder: null,
        embeddingProvider: "builtin" as const,
        embeddingModel: "m",
        distanceMetric: "l2",
        storeConfiguration: {},
        chunkSize: 100,
        chunkOverlap: 0,
        retrievalK: 5,
        retrievalDistanceThreshold: 0.5,
        createdBy: "system",
        createdAt: "2026-06-04T00:00:00.000Z",
        updatedAt: "2026-06-04T00:00:00.000Z",
      },
      targetPhysicalCollection: "rag_default_collection-files_v1",
      targetVersion: "v1",
      runtimeConfig: config,
      log: () => {},
      onEvent: (event) => {
        events.push({ code: event.code, details: event.details });
      },
      deps: {
        // cv.pdf has two pages, bio.docx one part; notes.xyz is not supported and not counted.
        analyzeIndexingSource: async () => ({
          sourcePath: "data",
          sourceFiles: [
            { path: "data/cv.pdf", extension: ".pdf", sourceType: "pdf", loadedDocumentCount: 2 },
            { path: "data/bio.docx", extension: ".docx", sourceType: "docx", loadedDocumentCount: 1 },
          ],
          fileCount: 3,
          skippedFileCount: 0,
          loadedDocumentCount: 3,
          unsupportedFiles: [{ path: "data/notes.xyz", extension: ".xyz", reason: "Unsupported file extension." }],
          fileWarnings: [{ path: "data/scan.pdf", code: "FILE_HAS_NO_TEXT", message: "No text could be read from this file." }],
          documents: [page("data/cv.pdf", 1), page("data/cv.pdf", 2), page("data/bio.docx", 1)],
        }),
        splitDocuments: async (documents) => documents,
        createCollection: async () => {},
        createVectorStore: () => ({ addVectors: async () => [] }) as any,
        getEmbeddings: () => fakeEmbeddings,
        assertReadable: async () => ({ count: 3 }),
        deleteCollection: async () => {},
      },
    });

    assert.equal(result.indexedFileCount, 2);
    assert.equal(result.parsedSourceDocumentCount, 3);
    assert.equal(result.chunkCount, 3);
    for (const code of ["SOURCE_ANALYSIS_COMPLETED", "CHUNKING_STARTED", "CHUNKING_COMPLETED"]) {
      assert.equal(events.find((event) => event.code === code)?.details?.indexedFileCount, 2, code);
    }
    // Each file that needs attention is its own event, before the analysis summary, with no server path.
    const codes = events.map((event) => event.code);
    assert.ok(codes.indexOf("FILE_SKIPPED") < codes.indexOf("SOURCE_ANALYSIS_COMPLETED"));
    assert.deepEqual(events.find((event) => event.code === "FILE_SKIPPED")?.details, { file: "notes.xyz", reason: "Unsupported file extension." });
    assert.deepEqual(events.find((event) => event.code === "FILE_WARNING")?.details, {
      file: "scan.pdf", code: "FILE_HAS_NO_TEXT", message: "No text could be read from this file.",
    });
    assert.equal(events.find((event) => event.code === "SOURCE_ANALYSIS_COMPLETED")?.details?.fileWarningCount, 1);
  });

  it("reports at most 50 file events, skipped files first, with names in the collection and no server path", async () => {
    const events: Array<{ code: string; level?: string; message: string; details?: Record<string, unknown> }> = [];
    const folder = collectionFolder(config, "collection-cap");
    const skipped = Array.from({ length: 45 }, (_, n) => {
      const filePath = path.join(folder, "sub", `bad-${n}.docx`);
      return { path: filePath, extension: ".docx", reason: `Failed to load: cannot open ${filePath}` };
    });
    const warned = Array.from({ length: 10 }, (_, n) => ({
      path: path.join(folder, `scan-${n}.pdf`), code: "FILE_HAS_NO_TEXT" as const, message: "No text could be read from this file.",
    }));
    await buildPhysicalCollection({
      collection: {
        id: "collection-cap", tenantId: "default", displayName: "Cap", status: "indexing", documentsChanged: false, sourceFolder: null,
        hybridSearch: false, keywordWeight: null,
        neighbourPassages: false, neighbourWindow: null, mmr: false, mmrLambda: null,
        ocr: false, ocrLanguages: ["eng"], jsonMapping: DEFAULT_JSON_MAPPING,
        embeddingProvider: "builtin" as const, embeddingModel: "m", distanceMetric: "l2", storeConfiguration: {},
        chunkSize: 100, chunkOverlap: 0, retrievalK: 5, retrievalDistanceThreshold: 0.5, createdBy: "system",
        createdAt: "2026-06-04T00:00:00.000Z", updatedAt: "2026-06-04T00:00:00.000Z",
      },
      targetPhysicalCollection: "rag_default_collection-cap_v1",
      targetVersion: "v1",
      runtimeConfig: config,
      log: () => {},
      onEvent: (event) => {
        events.push({ code: event.code, level: event.level, message: event.message, details: event.details });
      },
      deps: {
        analyzeIndexingSource: async () => ({
          sourcePath: folder,
          sourceFiles: [{ path: path.join(folder, "ok.txt"), extension: ".txt", sourceType: "text", loadedDocumentCount: 1 }],
          fileCount: 56,
          skippedFileCount: 0,
          loadedDocumentCount: 1,
          unsupportedFiles: skipped,
          fileWarnings: warned,
          documents: [new Document({ pageContent: "ok", metadata: { documentId: "d", sourcePath: path.join(folder, "ok.txt") } })],
        }),
        splitDocuments: async (documents) => documents,
        createCollection: async () => {},
        createVectorStore: () => ({ addVectors: async () => [] }) as any,
        getEmbeddings: () => fakeEmbeddings,
        assertReadable: async () => ({ count: 1 }),
        deleteCollection: async () => {},
      },
    });

    const fileEvents = events.filter((event) => event.code === "FILE_SKIPPED" || event.code === "FILE_WARNING");
    assert.equal(fileEvents.length, 50);
    assert.deepEqual([...new Set(fileEvents.slice(0, 45).map((event) => `${event.code}/${event.level}`))], ["FILE_SKIPPED/error"]);
    assert.deepEqual([...new Set(fileEvents.slice(45).map((event) => `${event.code}/${event.level}`))], ["FILE_WARNING/warning"]);
    assert.deepEqual(fileEvents[0].details, { file: "sub/bad-0.docx", reason: "Failed to load: cannot open sub/bad-0.docx" });
    for (const event of fileEvents) {
      const texts = [event.message, ...Object.values(event.details ?? {}).map(String)];
      assert.equal(texts.some((text) => text.includes(folder)), false, "no server path");
    }
    const summary = events.find((event) => event.code === "SOURCE_ANALYSIS_COMPLETED")?.details;
    assert.equal(summary?.unsupportedFileCount, 45);
    assert.equal(summary?.fileWarningCount, 10);
  });

  it("propagates abort signal and timeout to assertChromaCollectionReadable", async () => {
    let assertReadableCall: any = null;
    const controller = new AbortController();

    await buildPhysicalCollection({
      collection: {
        id: "col-1",
        tenantId: "t1",
        hybridSearch: false, keywordWeight: null,
        neighbourPassages: false, neighbourWindow: null, mmr: false, mmrLambda: null,
        ocr: false, ocrLanguages: ["eng"], jsonMapping: DEFAULT_JSON_MAPPING,
        displayName: "Test",
        status: "indexing",
        documentsChanged: false, sourceFolder: null,
        embeddingProvider: "builtin" as const,
        embeddingModel: "m1",
        distanceMetric: "l2",
        storeConfiguration: {},
        chunkSize: 100,
        chunkOverlap: 0,
        retrievalK: 5,
        retrievalDistanceThreshold: 0.5,
        createdBy: "u1",
        createdAt: "2026-06-04T00:00:00.000Z",
        updatedAt: "2026-06-04T00:00:00.000Z",
      },
      targetPhysicalCollection: "rag_t1_col-1_v1",
      targetVersion: "v1",
      runtimeConfig: { ...config, readyTimeoutMs: 12345 },
      signal: controller.signal,
      log: () => {},
      deps: {
        analyzeIndexingSource: async () => ({
          sourcePath: "data",
          sourceFiles: [],
          fileCount: 1,
          skippedFileCount: 0,
          loadedDocumentCount: 1,
          unsupportedFiles: [],
          fileWarnings: [],
          documents: [
            new Document({
              pageContent: "content",
              metadata: { documentId: "doc-1" },
            }),
          ],
        }),
        splitDocuments: async (documents) => documents,
        createCollection: async () => {},
        createVectorStore: () => ({
          addVectors: async () => [],
        } as any),
        getEmbeddings: () => fakeEmbeddings,
        assertReadable: async (input) => {
          assertReadableCall = input;
          return { count: 0 };
        },
      },
    });

    assert.ok(assertReadableCall);
    assert.equal(assertReadableCall.timeoutMs, 12345);
    assert.equal(assertReadableCall.abortSignal, controller.signal);
  });

  it("fails the job with the readability check's own error when the check times out", async () => {
    await assert.rejects(
      () => buildPhysicalCollection({
        collection: {
          id: "col-1",
          tenantId: "t1",
          hybridSearch: false, keywordWeight: null,
          neighbourPassages: false, neighbourWindow: null, mmr: false, mmrLambda: null,
        ocr: false, ocrLanguages: ["eng"], jsonMapping: DEFAULT_JSON_MAPPING,
          displayName: "Test",
          status: "indexing",
          documentsChanged: false, sourceFolder: null,
          embeddingProvider: "builtin" as const,
          embeddingModel: "m1",
          distanceMetric: "l2",
          storeConfiguration: {},
          chunkSize: 100,
          chunkOverlap: 0,
          retrievalK: 5,
          retrievalDistanceThreshold: 0.5,
          createdBy: "u1",
          createdAt: "2026-06-04T00:00:00.000Z",
          updatedAt: "2026-06-04T00:00:00.000Z",
        },
        targetPhysicalCollection: "rag_t1_col-1_v1",
        targetVersion: "v1",
        runtimeConfig: config,
        log: () => {},
        deps: {
          analyzeIndexingSource: async () => ({
            sourcePath: "data",
            sourceFiles: [],
            fileCount: 1,
            skippedFileCount: 0,
            loadedDocumentCount: 1,
            unsupportedFiles: [],
            fileWarnings: [],
            documents: [new Document({ pageContent: "content", metadata: { documentId: "doc-1" } })],
          }),
          splitDocuments: async (documents) => documents,
          createCollection: async () => {},
          createVectorStore: () => ({ addVectors: async () => [] } as any),
          getEmbeddings: () => fakeEmbeddings,
          assertReadable: async () => {
            throw new OperationTimeoutError("Chroma getCollection rag_t1_col-1_v1 timed out after 5000ms.");
          },
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof RagQueryError, `expected a RagQueryError, got ${String(error)}`);
        assert.equal(error.code, "COLLECTION_STORAGE_INCONSISTENT");
        assert.equal(error.statusCode, 503);
        assert.deepEqual(error.details, { physicalCollection: "rag_t1_col-1_v1" });
        return true;
      },
    );
  });

  it("does not mask the original build failure when best-effort target cleanup also fails", async () => {
    const messages: string[] = [];

    await assert.rejects(
      () => buildPhysicalCollection({
        collection: {
          id: "collection-1",
          tenantId: "default",
          hybridSearch: false, keywordWeight: null,
          neighbourPassages: false, neighbourWindow: null, mmr: false, mmrLambda: null,
        ocr: false, ocrLanguages: ["eng"], jsonMapping: DEFAULT_JSON_MAPPING,
          displayName: "Test",
          status: "indexing",
          documentsChanged: false, sourceFolder: null,
          embeddingProvider: "builtin" as const,
          embeddingModel: "embed-build-specific",
          distanceMetric: "l2",
          storeConfiguration: {
            hnsw: {
              space: "l2",
            },
          },
          chunkSize: 100,
          chunkOverlap: 0,
          retrievalK: 5,
          retrievalDistanceThreshold: 0.5,
          createdBy: "system",
          createdAt: "2026-06-04T00:00:00.000Z",
          updatedAt: "2026-06-04T00:00:00.000Z",
        },
        targetPhysicalCollection: "rag_default_collection-1_20260604t120000_002z",
        targetVersion: "20260604t120000_002z",
        runtimeConfig: config,
        log: (message) => {
          messages.push(message);
        },
        deps: {
          createCollection: async () => {},
          analyzeIndexingSource: async () => {
            throw new Error("source load failed");
          },
          deleteCollection: async () => {
            throw new Error("delete cleanup failed");
          },
        },
      }),
      /source load failed/,
    );

    assert.ok(messages.some((message) => message.includes("Best-effort target physical cleanup failed")));
  });

  it("drops the new index only after a creation still in flight has settled (a cancel during the creation)", async () => {
    // The drop must not overtake the creation: a drop first, then the creation, would leave the index behind.
    for (const creationFails of [false, true]) {
      const order: string[] = [];
      const controller = new AbortController();
      let finishCreation!: () => void;
      const creation = new Promise<void>((resolve, reject) => {
        finishCreation = () => (creationFails ? reject(new Error("store went away")) : resolve());
      });

      const build = buildPhysicalCollection({
        collection: {
          id: "collection-1",
          tenantId: "default",
          hybridSearch: false, keywordWeight: null,
          neighbourPassages: false, neighbourWindow: null, mmr: false, mmrLambda: null,
          ocr: false, ocrLanguages: ["eng"], jsonMapping: DEFAULT_JSON_MAPPING,
          displayName: "Test",
          status: "indexing",
          documentsChanged: false, sourceFolder: null,
          embeddingProvider: "builtin" as const,
          embeddingModel: "embed-build-specific",
          distanceMetric: "l2",
          storeConfiguration: { hnsw: { space: "l2" } },
          chunkSize: 100,
          chunkOverlap: 0,
          retrievalK: 5,
          retrievalDistanceThreshold: 0.5,
          createdBy: "system",
          createdAt: "2026-06-04T00:00:00.000Z",
          updatedAt: "2026-06-04T00:00:00.000Z",
        },
        targetPhysicalCollection: "rag_default_collection-1_20260604t120000_003z",
        targetVersion: "20260604t120000_003z",
        runtimeConfig: config,
        signal: controller.signal,
        log: () => {},
        deps: {
          createCollection: async () => {
            order.push("create:start");
            try {
              await creation;
            } finally {
              order.push("create:settled");
            }
          },
          analyzeIndexingSource: async () => {
            order.push("source");
            throw new Error("source must not be read after a cancel");
          },
          deleteCollection: async ({ name }) => {
            order.push(`delete:${name}`);
          },
        },
      });

      // Cancel while the creation is still running, then let it finish (or fail).
      await new Promise((resolve) => setImmediate(resolve));
      controller.abort();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(order, ["create:start"], "nothing is dropped while the creation is in flight");
      finishCreation();

      await assert.rejects(build, creationFails ? /store went away/ : /Build aborted/);
      assert.deepEqual(order, [
        "create:start",
        "create:settled",
        "delete:rag_default_collection-1_20260604t120000_003z",
      ]);
    }
  });

  it("fails if no documents are found and cleans up the collection", async () => {
    let deleteCalledWith: string | null = null;
    const collection = {
      id: "col-empty-docs",
      tenantId: "t1",
      hybridSearch: false, keywordWeight: null,
      neighbourPassages: false, neighbourWindow: null, mmr: false, mmrLambda: null,
        ocr: false, ocrLanguages: ["eng"], jsonMapping: DEFAULT_JSON_MAPPING,
      displayName: "Empty Docs",
      status: "indexing" as const,
      documentsChanged: false, sourceFolder: null,
      embeddingProvider: "builtin" as const,
      embeddingModel: "m1",
      distanceMetric: "l2" as const,
      storeConfiguration: {},
      chunkSize: 100,
      chunkOverlap: 0,
      retrievalK: 5,
      retrievalDistanceThreshold: 0.5,
      createdBy: "u1",
      createdAt: "2026-06-04T00:00:00.000Z",
      updatedAt: "2026-06-04T00:00:00.000Z",
    };

    await assert.rejects(
      () => buildPhysicalCollection({
        collection,
        targetPhysicalCollection: "rag_t1_col-empty-docs_v1",
        targetVersion: "v1",
        runtimeConfig: config,
        deps: {
          createCollection: async () => {},
          analyzeIndexingSource: async () => ({
            documents: [],
            loadedDocumentCount: 0,
          } as any),
          deleteCollection: async ({ name }) => {
            deleteCalledWith = name;
          },
        },
      }),
      /no indexable documents/i
    );

    assert.equal(deleteCalledWith, "rag_t1_col-empty-docs_v1");

    // Nothing uploaded yet (or a collection that used to read a server folder): its folder does not exist.
    // The job ends with the same upload advice, not a file system error.
    let scanned: string | undefined;
    await assert.rejects(
      () => buildPhysicalCollection({
        collection: { ...collection, id: "col-no-folder" },
        targetPhysicalCollection: "rag_t1_col-no-folder_v1",
        targetVersion: "v1",
        runtimeConfig: config,
        deps: {
          createCollection: async () => {},
          analyzeIndexingSource: async ({ sourcePath }) => {
            scanned = sourcePath;
            throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${sourcePath}'`), { code: "ENOENT", path: sourcePath });
          },
          deleteCollection: async () => {},
        },
      }),
      (error: Error) => error.message === NO_DOCUMENTS_MESSAGE,
    );
    assert.equal(scanned, path.join(config.uploadsDir, "col-no-folder"));

    // Every document taken out of search: the job stops with the reason, not with "upload documents" — the files
    // are in the folder, they are all hidden. (An auto and a full re-index reach this the same way: the skip is in
    // the scan, before any mode decision.)
    await assert.rejects(
      () => buildPhysicalCollection({
        collection: { ...collection, id: "col-all-hidden" },
        targetPhysicalCollection: "rag_t1_col-all-hidden_v1",
        targetVersion: "v1",
        runtimeConfig: config,
        hiddenSourceFiles: new Set(["a.md", "nested/b.md"]),
        deps: {
          createCollection: async () => {},
          deleteCollection: async () => {},
          analyzeIndexingSource: async () => ({
            documents: [],
            loadedDocumentCount: 0,
            sourceFiles: [],
            fileCount: 2,
            skippedFileCount: 2,
            unsupportedFiles: [],
            fileWarnings: [],
          } as any),
        },
      }),
      (error: Error) => error.message === ALL_DOCUMENTS_HIDDEN_MESSAGE,
    );

    // Every document the indexer can read is hidden, and the folder holds files it does not read: the message
    // says both — "every document is taken out of search" alone would not be true.
    await assert.rejects(
      () => buildPhysicalCollection({
        collection: { ...collection, id: "col-all-hidden" },
        targetPhysicalCollection: "rag_t1_col-all-hidden_v2",
        targetVersion: "v2",
        runtimeConfig: config,
        hiddenSourceFiles: new Set(["a.md"]),
        deps: {
          createCollection: async () => {},
          deleteCollection: async () => {},
          analyzeIndexingSource: async () => ({
            documents: [],
            loadedDocumentCount: 0,
            sourceFiles: [],
            fileCount: 2,
            skippedFileCount: 1,
            unsupportedFiles: [{ path: "b.exe", extension: ".exe", reason: "Unsupported file extension." }],
            fileWarnings: [],
          } as any),
        },
      }),
      (error: Error) => error.message === allDocumentsHiddenWithUnsupportedMessage(1),
    );
    await assert.rejects(
      () => buildPhysicalCollection({
        collection: { ...collection, id: "col-all-hidden" },
        targetPhysicalCollection: "rag_t1_col-all-hidden_v3",
        targetVersion: "v3",
        runtimeConfig: config,
        hiddenSourceFiles: new Set(["a.md", "nested/b.md"]),
        deps: {
          createCollection: async () => {},
          deleteCollection: async () => {},
          analyzeIndexingSource: async () => ({
            documents: [],
            loadedDocumentCount: 0,
            sourceFiles: [],
            fileCount: 4,
            skippedFileCount: 2,
            unsupportedFiles: [
              { path: "c.exe", extension: ".exe", reason: "Unsupported file extension." },
              { path: "d.bin", extension: ".bin", reason: "Unsupported file extension." },
            ],
            fileWarnings: [],
          } as any),
        },
      }),
      (error: Error) => error.message === allDocumentsHiddenWithUnsupportedMessage(2),
    );

    // Another missing path (a file removed during the scan, a missing loader file) stays the real error.
    const elsewhere = path.join(config.uploadsDir, "col-no-folder", "gone.pdf");
    await assert.rejects(
      () => buildPhysicalCollection({
        collection: { ...collection, id: "col-no-folder" },
        targetPhysicalCollection: "rag_t1_col-no-folder_v2",
        targetVersion: "v2",
        runtimeConfig: config,
        deps: {
          createCollection: async () => {},
          analyzeIndexingSource: async () => {
            throw Object.assign(new Error(`ENOENT: no such file or directory, open '${elsewhere}'`), { code: "ENOENT", path: elsewhere });
          },
          deleteCollection: async () => {},
        },
      }),
      /gone.pdf/,
    );
  });

  it("fails if no chunks are produced and cleans up the collection", async () => {
    let deleteCalledWith: string | null = null;
    const collection = {
      id: "col-empty-chunks",
      tenantId: "t1",
      hybridSearch: false, keywordWeight: null,
      neighbourPassages: false, neighbourWindow: null, mmr: false, mmrLambda: null,
        ocr: false, ocrLanguages: ["eng"], jsonMapping: DEFAULT_JSON_MAPPING,
      displayName: "Empty Chunks",
      status: "indexing" as const,
      documentsChanged: false, sourceFolder: null,
      embeddingProvider: "builtin" as const,
      embeddingModel: "m1",
      distanceMetric: "l2" as const,
      storeConfiguration: {},
      chunkSize: 100,
      chunkOverlap: 0,
      retrievalK: 5,
      retrievalDistanceThreshold: 0.5,
      createdBy: "u1",
      createdAt: "2026-06-04T00:00:00.000Z",
      updatedAt: "2026-06-04T00:00:00.000Z",
    };

    await assert.rejects(
      () => buildPhysicalCollection({
        collection,
        targetPhysicalCollection: "rag_t1_col-empty-chunks_v1",
        targetVersion: "v1",
        runtimeConfig: config,
        deps: {
          createCollection: async () => {},
          analyzeIndexingSource: async () => ({
            documents: [new Document({ pageContent: "content", metadata: { documentId: "doc-1" } })],
            loadedDocumentCount: 1,
          } as any),
          splitDocuments: async () => [], // Simulating zero chunks
          deleteCollection: async ({ name }) => {
            deleteCalledWith = name;
          },
        },
      }),
      /No indexable chunks produced/
    );

    assert.equal(deleteCalledWith, "rag_t1_col-empty-chunks_v1");
  });

  describe("step 5 embeds and writes chunks in slices", () => {
    type RecordedEvent = {
      code: string;
      message: string;
      details?: Record<string, unknown>;
      progress?: { itemsCompleted?: number; itemsTotal?: number; unit?: string };
    };
    type RecordedWrite = { ids: string[]; vectors: number[][]; contents: string[] };

    /**
     * Fake embeddings (the vector of "chunk n" is [n]) and a fake vector store, both recorded, and a fake clock
     * that only moves when the test says so (per embedding group / per write).
     */
    function sliceInput(options: {
      chunkCount: number;
      provider?: "builtin" | "openai-compatible";
      events: RecordedEvent[];
      embedGroups?: string[][];
      writes?: RecordedWrite[];
      signal?: AbortSignal;
      /** Called when a group is embedded, with its 1-based number. */
      onEmbed?: (groupNumber: number) => void;
      /** Called after each write, with its 1-based number. */
      onWrite?: (writeNumber: number) => void;
      msPerEmbed?: number;
      msPerWrite?: number;
    }) {
      const clock = { t: 0 };
      const embedGroups = options.embedGroups ?? [];
      const writes = options.writes ?? [];
      const documents = Array.from({ length: options.chunkCount }, (_, n) => new Document({
        pageContent: `chunk ${n}`,
        metadata: { documentId: `doc-${n}`, sourcePath: `data/file-${n % 3}.txt`, sourceType: "txt" },
      }));
      return {
        collection: {
          id: "collection-slices",
          tenantId: "default",
          displayName: "Slices",
          status: "indexing" as const,
          documentsChanged: false, sourceFolder: null,
          embeddingProvider: options.provider ?? "builtin",
          embeddingModel: "m",
          distanceMetric: "l2" as const,
          storeConfiguration: {},
          chunkSize: 100,
          chunkOverlap: 0,
          retrievalK: 5,
          retrievalDistanceThreshold: 0.5,
          createdBy: "system",
          createdAt: "2026-06-04T00:00:00.000Z",
          updatedAt: "2026-06-04T00:00:00.000Z",
        },
        targetPhysicalCollection: "rag_default_collection-slices_v1",
        targetVersion: "v1",
        runtimeConfig: config,
        signal: options.signal,
        log: () => {},
        onEvent: (event: RecordedEvent) => {
          options.events.push({ code: event.code, message: event.message, details: event.details, progress: event.progress });
        },
        deps: {
          analyzeIndexingSource: async () => ({
            sourcePath: "data",
            sourceFiles: [0, 1, 2].map((n) => ({ path: `data/file-${n}.txt`, extension: ".txt", sourceType: "txt", loadedDocumentCount: 1 })),
            fileCount: 3,
            skippedFileCount: 0,
            loadedDocumentCount: documents.length,
            unsupportedFiles: [],
            documents,
          }),
          splitDocuments: async (docs: Document[]) => docs,
          createCollection: async () => {},
          now: () => clock.t,
          getEmbeddings: () => ({
            embedDocuments: async (texts: string[]) => {
              embedGroups.push(texts);
              clock.t += options.msPerEmbed ?? 0;
              options.onEmbed?.(embedGroups.length);
              // Each text is embedded with its title (the file name) on its first line.
              return texts.map((text) => [Number(text.split("chunk ").at(-1))]);
            },
          }) as any,
          createVectorStore: () => ({
            addVectors: async (vectors: number[][], chunks: Document[], addOptions: { ids: string[] }) => {
              assert.equal(chunks.length, addOptions.ids.length);
              assert.equal(chunks.length, vectors.length);
              writes.push({ ids: addOptions.ids, vectors, contents: chunks.map((chunk) => chunk.pageContent) });
              clock.t += options.msPerWrite ?? 0;
              options.onWrite?.(writes.length);
              return addOptions.ids;
            },
          }) as any,
          assertReadable: async () => ({ count: documents.length }),
          deleteCollection: async () => {},
        },
      };
    }

    const countsOf = (events: RecordedEvent[], code: string) =>
      events.filter((event) => event.code === code).map((event) => event.progress?.itemsCompleted);

    it("embeds in groups of the provider batch size and reports CHUNKS_EMBEDDED in order", async () => {
      const events: RecordedEvent[] = [];
      const embedGroups: string[][] = [];
      const result = await buildPhysicalCollection(sliceInput({ chunkCount: 20, events, embedGroups }) as any);

      assert.equal(result.chunkCount, 20);
      assert.deepEqual(embedGroups.map((group) => group.length), [4, 4, 4, 4, 4]);
      // The same texts addDocuments would embed: the chunk contents, in order.
      // Embedded with the chunk's title (here the words of its file name) as the first line; the stored text has no title.
      assert.deepEqual(embedGroups.flat(), Array.from({ length: 20 }, (_, n) => `file ${n % 3}\n\nchunk ${n}`));

      // 5% of 20 is 1, so every group reports; none for the final chunk.
      const embedded = events.filter((event) => event.code === "CHUNKS_EMBEDDED");
      assert.deepEqual(embedded.map((event) => event.progress?.itemsCompleted), [4, 8, 12, 16]);
      assert.deepEqual(embedded.map((event) => event.message), [4, 8, 12, 16].map((count) => `Embedding chunks (${count} of 20).`));
      assert.deepEqual(embedded[0]?.details, { chunkCount: 20, chunksEmbedded: 4 });
      assert.deepEqual(embedded[0]?.progress, { phase: 5, phaseCount: 6, itemsCompleted: 4, itemsTotal: 20, unit: "chunks" });
      assert.deepEqual(events.map((event) => event.code).filter((code) => code.startsWith("CHUNK") || code.startsWith("VECTOR")), [
        "CHUNKING_STARTED",
        "CHUNKING_COMPLETED",
        "VECTOR_INDEXING_STARTED",
        "CHUNKS_EMBEDDED",
        "CHUNKS_EMBEDDED",
        "CHUNKS_EMBEDDED",
        "CHUNKS_EMBEDDED",
        "VECTOR_INDEXING_COMPLETED",
      ]);
    });

    it("uses the batch size of the provider (single source: documentEmbeddingBatchSize)", async () => {
      assert.equal(documentEmbeddingBatchSize("builtin"), 4);
      assert.equal(documentEmbeddingBatchSize("openai-compatible"), 64);

      const embedGroups: string[][] = [];
      await buildPhysicalCollection(sliceInput({ chunkCount: 70, provider: "openai-compatible", events: [], embedGroups }) as any);
      // Slices of 64 and 6; each is one group for a provider that takes 64 texts per call.
      assert.deepEqual(embedGroups.map((group) => group.length), [64, 6]);
    });

    it("passes the job's resolved embedding target to getEmbeddings when it has one", async () => {
      const targets: unknown[] = [];
      const input = sliceInput({ chunkCount: 2, events: [] });
      const embeddingTarget = { provider: "openai-compatible" as const, model: "bge-m3", serviceId: "svc-1", connection: null };
      await buildPhysicalCollection({
        ...input,
        embeddingTarget,
        deps: { ...input.deps, getEmbeddings: ((_config: unknown, target: unknown) => { targets.push(target); return fakeEmbeddings; }) as any },
      } as any);
      assert.deepEqual(targets, [embeddingTarget]);
    });

    it("writes the same chunks, ids, order and vectors as one addDocuments call would", async () => {
      const writes: RecordedWrite[] = [];
      await buildPhysicalCollection(sliceInput({ chunkCount: 150, events: [], writes }) as any);

      assert.deepEqual(writes.map((write) => write.ids.length), [64, 64, 22]);
      assert.deepEqual(writes.flatMap((write) => write.ids), Array.from({ length: 150 }, (_, n) => `doc-${n}:${n}`));
      assert.deepEqual(writes.flatMap((write) => write.contents), Array.from({ length: 150 }, (_, n) => `chunk ${n}`));
      assert.deepEqual(writes.flatMap((write) => write.vectors), Array.from({ length: 150 }, (_, n) => [n]));
    });

    it("reports between the start and end events of the step, and never for the final chunk", async () => {
      const events: RecordedEvent[] = [];
      await buildPhysicalCollection(sliceInput({ chunkCount: 150, events }) as any);
      const codes = events.map((event) => event.code);
      assert.ok(codes.indexOf("VECTOR_INDEXING_STARTED") < codes.indexOf("CHUNKS_EMBEDDED"));
      assert.ok(codes.lastIndexOf("CHUNKS_EMBEDDED") < codes.indexOf("VECTOR_INDEXING_COMPLETED"));
      const progressCounts = events
        .filter((event) => event.code === "CHUNKS_EMBEDDED" || event.code === "CHUNKS_WRITTEN")
        .map((event) => event.progress?.itemsCompleted ?? 0);
      assert.ok(progressCounts.every((count) => count < 150));
      // The completed event covers the final chunk.
      assert.equal(events.find((event) => event.code === "VECTOR_INDEXING_COMPLETED")?.progress?.itemsCompleted, 150);
    });

    describe("throttle (fake clock)", () => {
      it("writes no event while less than 2 s have passed and progress grew less than 5%", async () => {
        const events: RecordedEvent[] = [];
        // 400 chunks: 5% is 20; groups of 4 grow 1% each.
        await buildPhysicalCollection(sliceInput({ chunkCount: 400, events, msPerEmbed: 0 }) as any);
        const embedded = countsOf(events, "CHUNKS_EMBEDDED");
        assert.ok(!embedded.includes(4) && !embedded.includes(16), "no event at 1% or 4%");
        assert.deepEqual(embedded.slice(0, 3), [20, 40, 60]);
        // Every event grew by at least 5% (20 chunks) since the previous one.
        const all = events
          .filter((event) => event.code === "CHUNKS_EMBEDDED" || event.code === "CHUNKS_WRITTEN")
          .map((event) => event.progress?.itemsCompleted ?? 0);
        all.forEach((count, i) => assert.ok(count - (all[i - 1] ?? 0) >= 20, `event ${i} (${count}) grew less than 5%`));
      });

      it("writes an event once 2 s have passed, even when progress grew less than 5%", async () => {
        const events: RecordedEvent[] = [];
        // 1000 chunks: 5% is 50. Each embedding group takes 1 s: an event on every second group (2 s since the last).
        await buildPhysicalCollection(sliceInput({ chunkCount: 1000, events, msPerEmbed: 1000 }) as any);
        const embedded = countsOf(events, "CHUNKS_EMBEDDED");
        assert.deepEqual(embedded.slice(0, 4), [8, 16, 24, 32]);
        assert.ok(!embedded.includes(4) && !embedded.includes(12));
      });

      it("writes an event once progress grew by 5%, however fast it went", async () => {
        const events: RecordedEvent[] = [];
        // 800 chunks: 5% is 40; the clock never moves.
        await buildPhysicalCollection(sliceInput({ chunkCount: 800, events, msPerEmbed: 0 }) as any);
        assert.deepEqual(countsOf(events, "CHUNKS_EMBEDDED").slice(0, 3), [40, 80, 120]);
      });

      it("throttles CHUNKS_WRITTEN with the same rule", async () => {
        const events: RecordedEvent[] = [];
        // 2000 chunks: 5% is 100, more than a slice adds. Only the 2 s a write takes trigger events.
        await buildPhysicalCollection(sliceInput({ chunkCount: 2000, events, msPerWrite: 2000 }) as any);
        assert.deepEqual(countsOf(events, "CHUNKS_EMBEDDED"), []);
        const written = events.filter((event) => event.code === "CHUNKS_WRITTEN");
        assert.deepEqual(written.slice(0, 3).map((event) => event.progress?.itemsCompleted), [64, 128, 192]);
        assert.equal(written[0]?.message, "Writing chunks into the vector store (64 of 2000).");
        assert.deepEqual(written[0]?.details, { chunkCount: 2000, chunksWritten: 64 });
      });
    });

    describe("cancel", () => {
      it("stops between embedding groups: no further group and no write", async () => {
        const controller = new AbortController();
        const embedGroups: string[][] = [];
        const writes: RecordedWrite[] = [];
        const events: RecordedEvent[] = [];
        await assert.rejects(
          buildPhysicalCollection(sliceInput({
            chunkCount: 200,
            events,
            embedGroups,
            writes,
            signal: controller.signal,
            onEmbed: (groupNumber) => { if (groupNumber === 2) controller.abort(); },
          }) as any),
          /Build aborted/,
        );
        assert.equal(embedGroups.length, 2);
        assert.equal(writes.length, 0);
        assert.equal(events.some((event) => event.code === "VECTOR_INDEXING_COMPLETED"), false);
      });

      it("does not write a slice whose last group was the one that was cancelled", async () => {
        const controller = new AbortController();
        const writes: RecordedWrite[] = [];
        const embedGroups: string[][] = [];
        await assert.rejects(
          buildPhysicalCollection(sliceInput({
            chunkCount: 200,
            events: [],
            embedGroups,
            writes,
            signal: controller.signal,
            // A slice of 64 is 16 groups of 4.
            onEmbed: (groupNumber) => { if (groupNumber === 16) controller.abort(); },
          }) as any),
          /Build aborted/,
        );
        assert.equal(embedGroups.length, 16);
        assert.equal(writes.length, 0);
      });

      it("stops after the write that is running, before the next slice", async () => {
        const controller = new AbortController();
        const embedGroups: string[][] = [];
        const writes: RecordedWrite[] = [];
        await assert.rejects(
          buildPhysicalCollection(sliceInput({
            chunkCount: 200,
            events: [],
            embedGroups,
            writes,
            signal: controller.signal,
            onWrite: (writeNumber) => { if (writeNumber === 1) controller.abort(); },
          }) as any),
          /Build aborted/,
        );
        assert.equal(writes.length, 1);
        assert.equal(embedGroups.length, 16);
      });
    });

    it("keeps percent from going backwards over all the events of a build", async () => {
      const events: RecordedEvent[] = [];
      // A mix of time- and growth-triggered events, of both kinds.
      await buildPhysicalCollection(sliceInput({ chunkCount: 700, events, msPerEmbed: 700, msPerWrite: 1500 }) as any);
      assert.ok(events.some((event) => event.code === "CHUNKS_EMBEDDED"));
      assert.ok(events.some((event) => event.code === "CHUNKS_WRITTEN"));

      const stored = events.map((event, n) => ({
        id: `job:evt:${n + 1}`,
        jobId: "job",
        tenantId: "default",
        collectionId: "collection-slices",
        sequence: n + 1,
        status: "running",
        stage: "indexing",
        level: "info",
        createdAt: `2026-11-21T00:00:${String(n % 60).padStart(2, "0")}.000Z`,
        ...event,
      })) as unknown as IndexJobEvent[];
      let previous = -1;
      for (let upTo = 1; upTo <= stored.length; upTo += 1) {
        const percent = summarizeJobProgress(stored.slice(0, upTo)).percent;
        assert.ok(percent !== null);
        assert.ok(percent >= previous, `percent went from ${previous} to ${percent} at event ${upTo} (${stored[upTo - 1]?.code})`);
        previous = percent;
      }
    });
  });
});

describe("buildPhysicalCollection: server folder collections", () => {
  const folderCollection = {
    id: "col-folder",
    tenantId: "default",
    hybridSearch: false, keywordWeight: null,
    neighbourPassages: false, neighbourWindow: null, mmr: false, mmrLambda: null,
        ocr: false, ocrLanguages: ["eng"], jsonMapping: DEFAULT_JSON_MAPPING,
    displayName: "Folder",
    status: "indexing" as const,
    documentsChanged: false,
    sourceFolder: "hr/policies" as string | null,
    embeddingProvider: "builtin" as const,
    embeddingModel: "m",
    distanceMetric: "l2" as const,
    storeConfiguration: {},
    chunkSize: 100,
    chunkOverlap: 0,
    retrievalK: 5,
    retrievalDistanceThreshold: 0.5,
    createdBy: "system",
    createdAt: "2026-06-04T00:00:00.000Z",
    updatedAt: "2026-06-04T00:00:00.000Z",
  };

  async function withRoot(files: Record<string, string>, run: (runtimeConfig: typeof config, root: string) => Promise<void>) {
    const made = await makeTestRuntimeConfig();
    try {
      const root = await fs.realpath(await fs.mkdtemp(path.join(made.projectRoot, "folders-")));
      await fs.mkdir(path.join(root, "hr", "policies"), { recursive: true });
      for (const [name, content] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
        await fs.writeFile(path.join(root, name), content);
      }
      await run({ ...made.runtimeConfig, sourceFoldersDir: root }, root);
    } finally {
      await made.cleanup();
    }
  }

  const fakeChroma = (indexed: string[]) => ({
    createCollection: async () => {},
    createVectorStore: () => ({
      addVectors: async (_vectors: number[][], chunks: Document[]) => {
        for (const chunk of chunks) indexed.push(String(chunk.metadata.sourcePath));
        return [];
      },
    }) as any,
    getEmbeddings: () => fakeEmbeddings,
    assertReadable: async () => ({ count: 3 }),
    deleteCollection: async () => {},
    parser: inProcessParser,
  });

  it("indexes files from nested subfolders, reports the fingerprint once before reading and the folder in the event", async () => {
    await withRoot({
      "hr/policies/leave.txt": "Annual leave is twenty days.",
      "hr/policies/remote/home.md": "# Remote work\n\nTwo days a week.",
      "hr/other/ignored.txt": "outside the collection folder",
    }, async (runtimeConfig, root) => {
      const indexed: string[] = [];
      const order: string[] = [];
      const fingerprints: string[] = [];
      const snapshotFiles: string[] = [];
      const events: Array<{ code: string; details?: Record<string, unknown> }> = [];
      const chroma = fakeChroma(indexed);
      const result = await buildPhysicalCollection({
        collection: folderCollection,
        targetPhysicalCollection: "rag_default_col-folder_v1",
        targetVersion: "v1",
        runtimeConfig,
        log: () => {},
        onSourceSnapshot: ({ fingerprint, files }) => {
          fingerprints.push(fingerprint);
          snapshotFiles.push(...files.map((file) => file.name));
          order.push("fingerprint");
        },
        onEvent: (event) => {
          events.push({ code: event.code, details: event.details });
          order.push(event.code);
        },
        deps: { ...chroma, parser: { ...inProcessParser, loadFile: async (file) => { order.push("read"); return inProcessParser.loadFile(file); } } },
      });

      assert.equal(result.indexedFileCount, 2);
      assert.deepEqual([...new Set(indexed.map((file) => path.relative(root, file).split(path.sep).join("/")))].sort(), [
        "hr/policies/leave.txt",
        "hr/policies/remote/home.md",
      ]);

      assert.equal(fingerprints.length, 1);
      assert.match(fingerprints[0]!, /^[0-9a-f]{64}$/);
      assert.deepEqual(snapshotFiles, ["leave.txt", "remote/home.md"]);
      assert.ok(order.indexOf("fingerprint") < order.indexOf("read"), "fingerprint is taken before any file is read");
      assert.ok(order.indexOf("fingerprint") < order.indexOf("SOURCE_ANALYSIS_STARTED"));

      assert.deepEqual(events.find((event) => event.code === "SOURCE_ANALYSIS_STARTED")?.details, { sourceFolder: "hr/policies" });
    });
  });

  it("reports the snapshot for an uploads collection too", async () => {
    await withRoot({}, async (runtimeConfig) => {
      const uploads = path.join(runtimeConfig.uploadsDir, "col-uploads");
      await fs.mkdir(uploads, { recursive: true });
      await fs.writeFile(path.join(uploads, "a.txt"), "uploaded text");
      const fingerprints: string[] = [];
      const events: Array<{ code: string; details?: Record<string, unknown> }> = [];
      await buildPhysicalCollection({
        collection: { ...folderCollection, id: "col-uploads", sourceFolder: null },
        targetPhysicalCollection: "rag_default_col-uploads_v1",
        targetVersion: "v1",
        runtimeConfig,
        log: () => {},
        onSourceSnapshot: ({ fingerprint, files }) => void fingerprints.push(`${fingerprint.length}:${files.map((file) => file.name).join(",")}`),
        onEvent: (event) => void events.push({ code: event.code, details: event.details }),
        deps: fakeChroma([]),
      });
      assert.deepEqual(fingerprints, ["64:a.txt"]);
      assert.deepEqual(events.find((event) => event.code === "SOURCE_ANALYSIS_STARTED")?.details, { sourcePath: uploads });
    });
  });

  it("fails with the server folder message when the folder has no indexable documents, and cleans up", async () => {
    await withRoot({ "hr/policies/readme.unknownext": "not supported" }, async (runtimeConfig) => {
      const deleted: string[] = [];
      await assert.rejects(
        () => buildPhysicalCollection({
          collection: folderCollection,
          targetPhysicalCollection: "rag_default_col-folder_v2",
          targetVersion: "v2",
          runtimeConfig,
          log: () => {},
          deps: { ...fakeChroma([]), deleteCollection: async ({ name }) => void deleted.push(name) },
        }),
        (error: Error) => {
          assert.equal(error.message, NO_FOLDER_DOCUMENTS_MESSAGE);
          assert.match(error.message, /server folder of this collection has no indexable documents/);
          return true;
        },
      );
      assert.deepEqual(deleted, ["rag_default_col-folder_v2"]);
    });
  });
});
