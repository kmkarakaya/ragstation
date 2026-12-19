import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { createApp } from "../src/app.js";
import { resolveReadableCollectionById } from "../src/collections/resolveReadableCollection.js";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import type { RagCollection, RequestContext } from "../src/collections/types.js";
import type { ResolvedConfig } from "../src/config.js";
import { BuiltinEmbeddings } from "../src/embeddings/builtin.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";
import { buildErrorReply } from "../src/http/errors.js";
import { cleanupRetiredPhysicalCollections } from "../src/indexing/cleanup.js";
import { buildPhysicalCollection } from "../src/indexing/buildPhysicalCollection.js";
import { runIndexJob } from "../src/indexing/jobs.js";
import { runIndexing } from "../src/index.js";
import { inProcessParser } from "../src/ingestion/parsingWorkerHost.js";
import { SqliteKeywordIndex } from "../src/keywordIndex/index.js";
import { RagQueryError, addNeighbouringPassages, retrieveSources } from "../src/rag.js";
import { createMemoryVectorStoreAdapter } from "../src/vectorStores/memory.js";
import { createSwitchingVectorStoreAdapter } from "../src/vectorStores/switching.js";
import { VectorStoreUnreachableError, type VectorStoreAdapter } from "../src/vectorStores/types.js";
import { makeTestRuntimeConfig, writeCollectionFiles } from "./helpers/collections.js";

// Query embedding is stubbed: these tests never download the built-in model.
mock.method(BuiltinEmbeddings.prototype, "embedQuery", async () => [1, 0]);

const context: RequestContext = { tenantId: "default", userId: "boss", requestId: "req-unreachable" };
const EMBEDDING = { embeddingProvider: "builtin" as const, embeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL };

/** An in-memory store that reports itself as another database, so two of them stand for two databases. */
function memoryStore(type: string, unreachable = false): VectorStoreAdapter {
  return { ...createMemoryVectorStoreAdapter({ unreachable }), type };
}

/**
 * The previous database part-way through a request: it still answers a similarity search, but every read of stored
 * chunks refuses. That is what a database that goes down between the search and the follow-up read of the same
 * request does (the keyword index's distances, the neighbouring passages).
 */
function halfDeadStore(type: string): VectorStoreAdapter {
  const refuse = () => {
    throw new VectorStoreUnreachableError("The vector store is not reachable.");
  };
  const store = memoryStore(type);
  return {
    ...store,
    distancesByIds: async () => refuse(),
    chunksByIndexes: async () => refuse(),
  };
}

describe("a switch with the previous vector database unreachable", () => {
  let runtimeConfig: ResolvedConfig;
  let cleanupDir: () => Promise<void>;
  let chroma: VectorStoreAdapter;
  let pgvector: VectorStoreAdapter;

  beforeEach(async () => {
    const made = await makeTestRuntimeConfig({ requireAccessKey: false });
    runtimeConfig = made.runtimeConfig;
    cleanupDir = made.cleanup;
    chroma = memoryStore("chroma");
    pgvector = memoryStore("pgvector");
  });

  afterEach(async () => {
    await cleanupDir();
  });

  function openRegistry(vectorStore: string, previousVectorStore: string | null = null): SqliteRegistry {
    return createSqliteCollectionRegistry({ dbPath: runtimeConfig.registryPath, vectorStore, previousVectorStore });
  }

  const switchConfig = (): ResolvedConfig => ({ ...runtimeConfig, vectorStore: "pgvector", previousVectorStore: "chroma" });

  async function createCollection(registry: SqliteRegistry, displayName: string): Promise<string> {
    const collection = await registry.createCollection(context, {
      displayName,
      embeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL,
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 5,
      retrievalDistanceThreshold: 1,
    });
    return collection.id;
  }

  /** A job with the real build (in-process parser, made-up vectors); returns the job and the texts it embedded. */
  async function indexFiles(registry: SqliteRegistry, collection: RagCollection, adapter: VectorStoreAdapter) {
    const embedded: string[] = [];
    const queued = await registry.beginIndexJob(context, collection.id, { mode: "auto" });
    const job = await runIndexJob({
      registry,
      jobId: queued.id,
      runtimeConfig,
      log: () => {},
      vectorStoreAdapter: adapter,
      deps: {
        buildPhysicalCollection: (input) => buildPhysicalCollection({
          ...input,
          deps: {
            ...input.deps,
            parser: inProcessParser,
            getEmbeddings: () => ({
              embedDocuments: async (texts: string[]) => {
                embedded.push(...texts);
                return texts.map((text) => [text.length % 7 + 1, 1]);
              },
            }) as never,
          },
        }),
      },
    });
    return { job, embedded };
  }

  /** A collection indexed in Chroma before the switch, with the two documents the copy would read. */
  async function indexedBeforeTheSwitch(): Promise<{ id: string; oldName: string }> {
    const before = openRegistry("chroma");
    try {
      const id = await createCollection(before, "Switching");
      await writeCollectionFiles(runtimeConfig, id, { "cats.txt": "Cats sleep most of the day.", "dogs.txt": "Dogs like long walks." });
      const { job } = await indexFiles(before, (await before.getVisibleCollection(context, id))!, chroma);
      assert.equal(job.status, "succeeded", job.error);
      return { id, oldName: (await before.getVisibleCollection(context, id))!.activePhysicalCollection! };
    } finally {
      before.close?.();
    }
  }

  it("answers a search of a collection that is still in the previous database 503 MODEL_BACKPRESSURE", async () => {
    const { id, oldName } = await indexedBeforeTheSwitch();
    const registry = openRegistry("pgvector", "chroma");
    try {
      const adapter = createSwitchingVectorStoreAdapter({
        current: pgvector,
        previous: memoryStore("chroma", true),
        previousNames: await registry.listPhysicalCollectionNamesInStore!("chroma"),
      });
      const liveConfig = switchConfig();

      // The route's own check before the request, and the search itself with and without that check. The last one
      // raises the typed error (the search maps only what it knows); the central handler answers both the same.
      await assert.rejects(
        resolveReadableCollectionById(id, context, { registry }, liveConfig, { vectorStoreAdapter: adapter }),
        (error: unknown) => error instanceof RagQueryError && error.code === "MODEL_BACKPRESSURE" && error.statusCode === 503,
      );
      for (const collectionVerified of [true, false]) {
        const thrown = await retrieveSources("cats?", { collectionName: oldName, k: 3, ...EMBEDDING, runtimeConfig: liveConfig, collectionVerified, context, vectorStoreAdapter: adapter })
          .then(() => undefined, (error: unknown) => error);
        assert.equal(buildErrorReply(thrown).statusCode, 503);
        assert.equal((buildErrorReply(thrown).body as any).code, "MODEL_BACKPRESSURE");
      }
      // The server itself stays up and keeps serving the collections that are not in the previous database.
      const app = createApp({ registry, runtimeConfig: liveConfig, vectorStoreAdapter: adapter });
      const server = app.listen(0);
      await new Promise<void>((resolve) => server.once("listening", () => resolve()));
      try {
        const { port } = server.address() as { port: number };
        const ready = await (await fetch(`http://127.0.0.1:${port}/ready?details=true`)).json() as any;
        assert.equal(ready.dependencies.previousVectorStore.ok, false);
        assert.deepEqual(ready.blockerCodes, [], "an unreachable previous database is not a blocker");
        assert.ok(ready.warningCodes.includes("PREVIOUS_VECTOR_STORE_UNREACHABLE"));
        assert.equal(ready.retrieveReady, true);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      registry.close?.();
    }
  });

  it("keeps answering a hybrid search and neighbouring passages when the previous database refuses their chunk reads", async () => {
    const { oldName } = await indexedBeforeTheSwitch();
    const registry = openRegistry("pgvector", "chroma");
    try {
      const previous = halfDeadStore("chroma");
      await previous.createCollection({ name: oldName, distanceMetric: "l2" });
      const adapter = createSwitchingVectorStoreAdapter({
        current: pgvector,
        previous,
        previousNames: [oldName],
      });
      // One chunk in the previous database, so the search has something to return and the keyword index has a row
      // the vector search did not bring back.
      const store = previous.vectorStore(oldName, { embedQuery: async () => [1, 0], embedDocuments: async () => [[1, 0]] });
      await store.addVectors([[1, 0]], [{ pageContent: "Cats sleep most of the day.", metadata: { documentId: "d0", chunkIndex: 0, sourcePath: "cats.txt" } }], { ids: [`${oldName}:0`] });
      const keywordIndex = new SqliteKeywordIndex(":memory:");
      keywordIndex.createTable(oldName);
      keywordIndex.addChunks(oldName, [{ id: `${oldName}:0`, sourcePath: "cats.txt", title: "", text: "Cats sleep most of the day." }]);

      const audit: Record<string, unknown> = {};
      const result = await retrieveSources("cats?", {
        collectionName: oldName,
        k: 3,
        ...EMBEDDING,
        runtimeConfig: switchConfig(),
        collectionVerified: true,
        context,
        hybrid: { weight: 0.5 },
        keywordIndex,
        neighbours: { window: 3 },
        audit,
        vectorStoreAdapter: adapter,
      });
      // The search itself answers; the two reads that follow it degrade on their own, each saying so.
      assert.equal(result.sources.length, 1);
      assert.equal(result.keyword?.applied, false);
      assert.equal(result.keyword?.reason, "failed");
      assert.equal(result.neighbours?.applied, false);
      assert.equal(result.neighbours?.reason, "fetch_failed");
      assert.equal((audit.keyword as any)?.applied, false);
      assert.equal(typeof (audit.keyword as any)?.error, "string");
    } finally {
      registry.close?.();
    }
  });

  it("adds no neighbouring passages and fails no request when the previous database refuses the chunk read", async () => {
    const { oldName } = await indexedBeforeTheSwitch();
    const registry = openRegistry("pgvector", "chroma");
    try {
      const adapter = createSwitchingVectorStoreAdapter({
        current: pgvector,
        previous: halfDeadStore("chroma"),
        previousNames: [oldName],
      });
      const made = await addNeighbouringPassages({
        sources: [{ documentId: "d0", chunkIndex: 0, content: "Cats sleep most of the day.", sourcePath: "cats.txt" }],
        window: 3,
        collectionName: oldName,
        runtimeConfig: switchConfig(),
        remainingChars: null,
        vectorStoreAdapter: adapter,
      });
      assert.equal(made.info.applied, false);
      assert.equal(made.info.reason, "fetch_failed");
      assert.equal(made.context, undefined);
      assert.equal(made.responseSources.length, 1);
    } finally {
      registry.close?.();
    }
  });

  it("leaves a retired index of the previous database for a later sweep instead of losing it", async () => {
    const { id, oldName } = await indexedBeforeTheSwitch();
    const registry = openRegistry("pgvector", "chroma");
    try {
      const waiting = (await registry.getVisibleCollection(context, id))!;
      const adapter = createSwitchingVectorStoreAdapter({
        current: pgvector,
        previous: memoryStore("chroma", true),
        previousNames: await registry.listPhysicalCollectionNamesInStore!("chroma"),
      });
      // Retire the old index by moving the collection to a new one in the current database.
      const queued = await registry.beginIndexJob(context, waiting.id, { mode: "auto" });
      const running = await registry.markIndexJobRunning(queued.id);
      await registry.createPhysicalCollectionRecord({
        name: running.targetPhysicalCollection,
        tenantId: context.tenantId,
        collectionId: waiting.id,
        version: running.targetVersion,
        storeConfiguration: running.targetStoreConfiguration,
        vectorStore: "pgvector",
      });
      await registry.completeIndexJob(running.id, {
        activePhysicalCollection: running.targetPhysicalCollection,
        activeVersion: running.targetVersion,
        indexedFileCount: 1,
        documentCount: 1,
        chunkCount: 1,
        retentionMs: 0,
        indexSettings: { vectorStore: "pgvector" } as never,
      });
      assert.equal((await registry.getPhysicalCollection(oldName))?.status, "delete_pending");

      const logs: string[] = [];
      const cleaned = await cleanupRetiredPhysicalCollections({
        registry,
        runtimeConfig: switchConfig(),
        now: new Date(Date.now() + 365 * 24 * 3600 * 1000),
        log: (message) => logs.push(message),
        vectorStoreAdapter: adapter,
      });
      // Nothing is cleaned, the record says why and when to try again, and the index itself is untouched.
      assert.equal(cleaned, 0);
      const record = await registry.getPhysicalCollection(oldName);
      assert.equal(record?.status, "cleanup_failed");
      assert.match(record?.cleanupError ?? "", /not reachable/);
      assert.ok(Date.parse(record!.deleteAfter!) > Date.now(), "the retry is scheduled in the future");
      assert.ok(logs.some((message) => message.includes(oldName) && /Failed to clean up/.test(message)));
      // The keyword table of an index that is still there is kept, so a later sweep can drop both together.
      assert.ok(logs.some((message) => /Dropping the keyword index/.test(message)) === false);
    } finally {
      registry.close?.();
    }
  });

  it("re-indexes everything when the copy cannot read the previous database, and the collection stays searchable", async () => {
    const { id, oldName } = await indexedBeforeTheSwitch();
    const registry = openRegistry("pgvector", "chroma");
    try {
      const adapter = createSwitchingVectorStoreAdapter({
        current: pgvector,
        previous: memoryStore("chroma", true),
        previousNames: [oldName],
      });
      const liveConfig = switchConfig();
      const waiting = (await registry.getVisibleCollection(context, id))!;
      assert.equal(waiting.indexState?.readsPreviousVectorStore, true);
      const { job, embedded } = await indexFiles(registry, waiting, adapter);
      // The job does not fail: it says why it cannot copy and embeds everything again.
      assert.equal(job.status, "succeeded", job.error);
      assert.equal(job.mode, "full");
      assert.equal(job.fullReason, "active_index_unreadable");
      assert.equal(job.reusedFileCount, 0);
      assert.equal(embedded.length, 2);
      const moved = (await registry.getVisibleCollection(context, id))!;
      assert.notEqual(moved.activePhysicalCollection, oldName);
      assert.equal(moved.indexState?.status, "synced");
      assert.equal(moved.indexState?.readsPreviousVectorStore, false);
      // The moved collection is in the current database and answers searches while the previous one is down.
      const result = await retrieveSources("cats?", {
        collectionName: moved.activePhysicalCollection!,
        k: 3,
        // The build's made-up vectors are far from the stubbed query's; the search itself is what is checked here.
        retrievalDistanceThreshold: 1_000,
        ...EMBEDDING,
        runtimeConfig: liveConfig,
        collectionVerified: true,
        context,
        vectorStoreAdapter: adapter,
      });
      assert.equal(result.sources.length, 2);
      assert.deepEqual(await pgvector.assertReadable({ name: moved.activePhysicalCollection! }), { count: 2 });
    } finally {
      registry.close?.();
    }
  });

  it("npm run index re-indexes a collection whose previous database is down", async () => {
    const { id, oldName } = await indexedBeforeTheSwitch();
    const registry = openRegistry("pgvector", "chroma");
    const keywordIndex = new SqliteKeywordIndex(":memory:");
    try {
      const adapter = createSwitchingVectorStoreAdapter({
        current: pgvector,
        previous: memoryStore("chroma", true),
        previousNames: [oldName],
      });
      const embedded: string[] = [];
      await runIndexing(switchConfig(), {
        collectionId: id,
        log: () => {},
        keywordIndex,
        vectorStoreAdapter: adapter,
        deps: {
          buildPhysicalCollection: (input: any) => buildPhysicalCollection({
            ...input,
            deps: {
              ...input.deps,
              parser: inProcessParser,
              getEmbeddings: () => ({
                embedDocuments: async (texts: string[]) => {
                  embedded.push(...texts);
                  return texts.map((text) => [text.length % 7 + 1, 1]);
                },
              }) as never,
            },
          }),
        },
      });
      const moved = (await registry.getVisibleCollection(context, id))!;
      assert.notEqual(moved.activePhysicalCollection, oldName);
      assert.equal(moved.indexState?.status, "synced");
      assert.equal(embedded.length, 2, "everything is embedded again, because nothing could be copied");
      // The registry still holds the old index in the previous database, for the sweep to drop later.
      assert.equal((await registry.getPhysicalCollection(oldName))?.status, "delete_pending");
    } finally {
      keywordIndex.close();
      registry.close?.();
    }
  });
});

