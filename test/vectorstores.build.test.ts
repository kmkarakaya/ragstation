import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Document } from "@langchain/core/documents";
import { buildPhysicalCollection } from "../src/indexing/buildPhysicalCollection.js";
import { cleanupRetiredPhysicalCollections } from "../src/indexing/cleanup.js";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import { config } from "../src/config.js";
import { INDEX_FORMAT_VERSION, indexFormatFingerprint } from "../src/ingestion/chunking.js";
import type { IndexJobPlan, RagCollection } from "../src/collections/types.js";
import { VectorStoreError } from "../src/vectorstores/errors.js";
import { createMemoryVectorStore } from "../src/vectorstores/memory.js";
import { createStaticVectorStoreResolver } from "../src/vectorstores/resolver.js";
import type { VectorStore } from "../src/vectorstores/types.js";

/**
 * The build with several stores: the target store comes from the job and is checked first, the index is created at
 * the first write with the vectors' length, and vectors of two lengths never end up in one index.
 */

const collection: RagCollection = {
  id: "col-stores",
  tenantId: "default",
  displayName: "Stores",
  status: "indexing",
  documentsChanged: false,
  sourceFolder: null,
  embeddingProvider: "builtin",
  embeddingModel: "embed-test",
  vectorStoreId: "a",
  hybridSearch: false,
  keywordWeight: null,
  neighbourPassages: false,
  neighbourWindow: null,
  distanceMetric: "l2",
  chromaCollectionConfiguration: { hnsw: { space: "l2" } },
  chunkSize: 100,
  chunkOverlap: 0,
  retrievalK: 5,
  retrievalDistanceThreshold: 1,
  createdBy: "test",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

function documents(count: number): Document[] {
  return Array.from({ length: count }, (_, index) => new Document({
    pageContent: `chunk ${index}`,
    metadata: { documentId: `doc-${index}`, sourcePath: `/docs/file-${index}.txt`, sourceType: "text" },
  }));
}

function build(options: {
  stores: VectorStore[];
  targetVectorStoreId?: string;
  collection?: RagCollection;
  vectorOf?: (text: string, index: number) => number[];
  documentCount?: number;
  onAnalyze?: () => void;
  onPlan?: (plan: IndexJobPlan) => void;
  deleted?: string[];
  signal?: AbortSignal;
}) {
  let embedded = 0;
  return buildPhysicalCollection({
    collection: options.collection ?? collection,
    targetPhysicalCollection: "rag_default_col-stores_v2",
    targetVersion: "v2",
    targetVectorStoreId: options.targetVectorStoreId,
    runtimeConfig: config,
    log: () => {},
    signal: options.signal,
    onPlan: options.onPlan,
    deps: {
      vectorStores: createStaticVectorStoreResolver(options.stores),
      analyzeIndexingSource: async () => {
        options.onAnalyze?.();
        const loaded = documents(options.documentCount ?? 3);
        return { sourcePath: "/docs", sourceFiles: [], fileCount: loaded.length, loadedDocumentCount: loaded.length, unsupportedFiles: [], fileWarnings: [], documents: loaded } as any;
      },
      splitDocuments: async (docs) => docs,
      getEmbeddings: () => ({
        embedDocuments: async (texts: string[]) => texts.map((text) => (options.vectorOf ?? (() => [1, 0, 0]))(text, embedded++)),
      }) as any,
      ...(options.deleted
        ? { deletePhysicalChromaCollection: async ({ name }: { name: string }) => { options.deleted!.push(name); } }
        : {}),
    },
  });
}

describe("building in a selected vector store", () => {
  it("builds in the job's store, creating the index at the first write with the vectors' length", async () => {
    const a = createMemoryVectorStore({ id: "a" });
    const b = createMemoryVectorStore({ id: "b" });
    const result = await build({ stores: [a, b], targetVectorStoreId: "b" });
    assert.equal(result.dimensions, 3);
    assert.equal(a.indexes.size, 0);
    assert.equal(b.indexes.get("rag_default_col-stores_v2")?.dimensions, 3);
    assert.equal(await b.count("rag_default_col-stores_v2"), 3);
  });

  it("calls the store's finalize once, after its last write and before the index is checked", async () => {
    const memory = createMemoryVectorStore({ id: "a" });
    const calls: string[] = [];
    const store: VectorStore = {
      ...memory,
      upsert: async (name, chunks, options) => { calls.push(`upsert ${chunks.length}`); await memory.upsert(name, chunks, options); },
      count: async (name, options) => { calls.push("count"); return memory.count(name, options); },
      query: async (name, vector, topK, options) => { calls.push("query"); return memory.query(name, vector, topK, options); },
      finalize: async (name) => { calls.push(`finalize ${name}`); },
    };
    await build({ stores: [store], targetVectorStoreId: "a", documentCount: 300 });
    const writes = calls.filter((call) => call.startsWith("upsert"));
    assert.ok(writes.length >= 2, `several writes (${writes.length})`);
    const finalized = calls.indexOf("finalize rag_default_col-stores_v2");
    assert.equal(calls.filter((call) => call.startsWith("finalize")).length, 1, "exactly once");
    assert.equal(finalized, calls.lastIndexOf(writes.at(-1)!) + 1, "right after the last write");
    assert.ok(calls.slice(0, finalized).every((call) => call.startsWith("upsert")), "no read of the index before it");
    assert.ok(calls.length > finalized + 1, "the index is checked after it");
  });

  it("builds in a store without finalize, and does not call it when nothing was written", async () => {
    const memory = createMemoryVectorStore({ id: "a" });
    assert.equal(memory.finalize, undefined);
    let finalized = 0;
    const store: VectorStore = { ...memory, finalize: async () => { finalized += 1; } };
    await build({ stores: [store], targetVectorStoreId: "a", documentCount: 0 }).catch(() => undefined);
    assert.equal(finalized, 0);
  });

  it("fails with a clear message when the job's store is not installed, before reading any file", async () => {
    let analyzed = false;
    const deleted: string[] = [];
    await assert.rejects(
      build({ stores: [createMemoryVectorStore({ id: "a" })], targetVectorStoreId: "b", onAnalyze: () => { analyzed = true; }, deleted }),
      /Vector store "b" is not installed on this server/,
    );
    assert.equal(analyzed, false);
    assert.deepEqual(deleted, [], "nothing to clean up in a store that is not there");
  });

  it("fails fast when the job's store cannot be reached", async () => {
    const down: VectorStore = {
      ...createMemoryVectorStore({ id: "a" }),
      ping: async () => { throw new VectorStoreError("unreachable", "Could not connect to the store."); },
    };
    let analyzed = false;
    await assert.rejects(
      build({ stores: [down], targetVectorStoreId: "a", onAnalyze: () => { analyzed = true; } }),
      /Vector store "a" cannot be reached: Could not connect/,
    );
    assert.equal(analyzed, false);
  });

  it("fails the build when vectors of two lengths appear, and drops what it wrote", async () => {
    const a = createMemoryVectorStore({ id: "a" });
    // 70 chunks: two write slices; the second slice gets vectors of another length.
    await assert.rejects(
      build({ stores: [a], documentCount: 70, vectorOf: (_text, index) => (index < 64 ? [1, 0, 0] : [1, 0]) }),
      /different lengths \(3 and 2\)/,
    );
    assert.equal(a.indexes.has("rag_default_col-stores_v2"), false);
    // Within one slice too.
    await assert.rejects(
      build({ stores: [a], documentCount: 3, vectorOf: (_text, index) => (index === 1 ? [1, 0] : [1, 0, 0]) }),
      /different lengths/,
    );
  });

  it("a build whose index is dropped under it (the cleanup pass after a cancel) fails and never creates the index again", async () => {
    const name = "rag_default_col-stores_v2";
    const memory = createMemoryVectorStore({ id: "a" });
    const controller = new AbortController();
    let created = 0;
    let writes = 0;
    let secondWriteStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => { secondWriteStarted = resolve; });
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const store: VectorStore = {
      ...memory,
      createIndex: async (spec, options) => { created += 1; await memory.createIndex(spec, options); },
      upsert: async (index, chunks, options) => {
        writes += 1;
        if (writes === 2) {
          // The second slice's write is on its way when the job is cancelled.
          secondWriteStarted();
          await held;
        }
        await memory.upsert(index, chunks, options);
      },
    };
    const building = build({ stores: [store], targetVectorStoreId: "a", documentCount: 200, signal: controller.signal });
    const outcome = building.then(() => "built", (error: unknown) => (error instanceof Error ? error.message : String(error)));
    await started;
    assert.equal(await memory.count(name), 64, "the first slice is written");

    // A cancel marks the record at once; the cleanup's pass may then drop the index before the build has ended.
    controller.abort();
    await memory.dropIndex(name);
    release();

    assert.notEqual(await outcome, "built");
    assert.equal(memory.indexes.has(name), false, "the write in flight did not bring the index back");
    assert.equal(created, 1, "the index is created once");
    assert.equal(writes, 2, "no slice starts after the cancel");
  });

  it("rebuilds everything when the active index's store is not installed any more", async () => {
    const plans: IndexJobPlan[] = [];
    const a = createMemoryVectorStore({ id: "a" });
    const moved: RagCollection = {
      ...collection,
      activePhysicalCollection: "rag_default_col-stores_v1",
      activeVectorStoreId: "gone",
      indexState: {
        status: "reindex_required",
        reindexRequired: true,
        activeSnapshot: {
          distanceMetric: "l2",
          chunkSize: 100,
          chunkOverlap: 0,
          embeddingProvider: "builtin",
          embeddingModel: "embed-test",
          embeddingServiceId: null,
          vectorStoreId: "gone",
          formatVersion: INDEX_FORMAT_VERSION,
          formatFingerprint: indexFormatFingerprint(),
        },
        desiredSnapshot: {
          distanceMetric: "l2",
          chunkSize: 100,
          chunkOverlap: 0,
          embeddingProvider: "builtin",
          embeddingModel: "embed-test",
          embeddingServiceId: null,
          vectorStoreId: "a",
        },
        changedFields: ["vectorStoreId"],
        documentsChanged: false,
        reasons: ["settings_changed"],
        note: "",
      },
    };
    const result = await build({ stores: [a], collection: moved, onPlan: (plan) => plans.push(plan) });
    assert.equal(result.mode, "full");
    assert.equal(result.fullReason, "active_index_unreadable");
    assert.equal(plans[0]?.fullReason, "active_index_unreadable");
    assert.equal(await a.count("rag_default_col-stores_v2"), 3);
  });
});

describe("cleanup with several stores", () => {
  it("deletes each retired index in its own store, and marks one whose store is not installed cleanup_failed", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    const context = { tenantId: "default", userId: "test", requestId: "cleanup-stores" };
    try {
      const a = createMemoryVectorStore({ id: "a" });
      await a.createIndex({ name: "rag_default_x_v1", metric: "l2", dimensions: 2 });
      const created = await registry.createCollection(context, {
        displayName: "Retired",
        embeddingModel: "embed-test",
        distanceMetric: "l2",
        chunkSize: 100,
        chunkOverlap: 0,
        retrievalK: 5,
        retrievalDistanceThreshold: 1,
      });
      for (const [name, version, vectorStoreId] of [["rag_default_x_v1", "v1", "a"], ["rag_default_x_v2", "v2", "gone"]] as const) {
        await registry.createPhysicalCollectionRecord({
          name, tenantId: "default", collectionId: created.id, version, chromaConfiguration: {}, vectorStoreId,
        });
      }
      // Deleting the collection retires both indexes at once.
      await registry.deleteCollection(context, created.id);
      const messages: string[] = [];
      const cleaned = await cleanupRetiredPhysicalCollections({
        registry,
        runtimeConfig: config,
        vectorStores: createStaticVectorStoreResolver([a]),
        now: new Date(Date.now() + 60_000),
        log: (message) => messages.push(message),
      });
      assert.equal(cleaned, 1);
      assert.equal(a.indexes.has("rag_default_x_v1"), false);
      assert.equal((await registry.getPhysicalCollection("rag_default_x_v1"))?.status, "deleted");
      const stuck = await registry.getPhysicalCollection("rag_default_x_v2");
      assert.equal(stuck?.status, "cleanup_failed");
      assert.match(stuck?.cleanupError ?? "", /vector store "gone" is not installed on this server/);
      assert.ok(messages.some((message) => message.includes("Failed to clean up rag_default_x_v2")));
    } finally {
      registry.close?.();
    }
  });
});
