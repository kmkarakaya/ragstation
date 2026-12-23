import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import Database from "better-sqlite3";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/app.js";
import { resolveReadableCollectionById } from "../src/collections/resolveReadableCollection.js";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import type { RagCollection, RequestContext } from "../src/collections/types.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";
import { HttpError } from "../src/http/errors.js";
import { cleanupRetiredPhysicalCollections } from "../src/indexing/cleanup.js";
import { runIndexJob } from "../src/indexing/jobs.js";
import { buildPhysicalCollection } from "../src/indexing/buildPhysicalCollection.js";
import { inProcessParser } from "../src/ingestion/parsingWorkerHost.js";
import {
  createPreviousVectorStoreAdapter,
  previousVectorStoreAdapterFor,
  vectorStoreAdapterFor,
  vectorStoreDisplayUrl,
} from "../src/vectorStores/index.js";
import { createMemoryVectorStoreAdapter } from "../src/vectorStores/memory.js";
import { createSwitchingVectorStoreAdapter, previousAdapterOf, withPreviousVectorStore } from "../src/vectorStores/switching.js";
import type { VectorStoreAdapter } from "../src/vectorStores/types.js";
import { makeTestRuntimeConfig, writeCollectionFiles } from "./helpers/collections.js";

/** GET on a running app; the body is JSON. */
async function getJson(app: ReturnType<typeof createApp>, url: string): Promise<{ body: any }> {
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}${url}`);
    return { body: await response.json() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const context: RequestContext = { tenantId: "default", userId: "boss", requestId: "req-switch" };

/** An in-memory store that reports itself as another database, so two of them stand for two databases. */
function memoryStore(type: string): VectorStoreAdapter {
  return { ...createMemoryVectorStoreAdapter(), type };
}

/** One chunk with a known vector, written the way a build writes (`addVectors` on the store of the collection). */
async function writeChunk(adapter: VectorStoreAdapter, name: string, text: string, vector: number[]): Promise<void> {
  await adapter.createCollection({ name, distanceMetric: "l2" });
  const store = adapter.vectorStore(name, { embedQuery: async () => vector, embedDocuments: async () => [vector] });
  await store.addVectors([vector], [{ pageContent: text, metadata: { sourcePath: "a.txt", chunkIndex: 0 } }], { ids: [`${name}-0`] });
}

describe("RAG_VECTOR_STORE_PREVIOUS: the machine setting", () => {
  it("names another database than RAG_VECTOR_STORE, in any case, and is off when empty", () => {
    assert.equal(loadConfig({}).previousVectorStore, null);
    assert.equal(loadConfig({ RAG_VECTOR_STORE_PREVIOUS: " " }).previousVectorStore, null);
    const switching = loadConfig({ RAG_VECTOR_STORE: "qdrant", RAG_QDRANT_URL: "http://qdrant:6333", RAG_VECTOR_STORE_PREVIOUS: "Chroma" });
    assert.equal(switching.vectorStore, "qdrant");
    assert.equal(switching.previousVectorStore, "chroma");
    assert.throws(() => loadConfig({ RAG_VECTOR_STORE_PREVIOUS: "milvus" }), /Invalid RAG_VECTOR_STORE_PREVIOUS: expected one of chroma, pgvector, qdrant, weaviate, opensearch/);
    assert.throws(() => loadConfig({ RAG_VECTOR_STORE_PREVIOUS: "chroma" }), /RAG_VECTOR_STORE_PREVIOUS=chroma names the database the server already uses/);
  });

  it("needs the previous database's address like the current one, and never echoes a connection string", () => {
    assert.throws(
      () => loadConfig({ RAG_VECTOR_STORE_PREVIOUS: "pgvector" }),
      /RAG_VECTOR_STORE_PREVIOUS=pgvector needs RAG_PGVECTOR_URL/,
    );
    assert.throws(() => loadConfig({ RAG_VECTOR_STORE_PREVIOUS: "qdrant" }), /RAG_VECTOR_STORE_PREVIOUS=qdrant needs RAG_QDRANT_URL/);
    assert.throws(() => loadConfig({ RAG_VECTOR_STORE_PREVIOUS: "weaviate" }), /RAG_VECTOR_STORE_PREVIOUS=weaviate needs RAG_WEAVIATE_URL/);
    assert.throws(() => loadConfig({ RAG_VECTOR_STORE_PREVIOUS: "opensearch" }), /RAG_VECTOR_STORE_PREVIOUS=opensearch needs RAG_OPENSEARCH_URL/);
    assert.throws(
      () => loadConfig({ RAG_VECTOR_STORE_PREVIOUS: "pgvector", RAG_PGVECTOR_URL: "mysql://u:secret@db/rag" }),
      (error: Error) => /Invalid RAG_PGVECTOR_URL/.test(error.message) && !error.message.includes("secret"),
    );

    const config = loadConfig({
      RAG_VECTOR_STORE: "qdrant",
      RAG_QDRANT_URL: "http://qdrant:6333",
      RAG_VECTOR_STORE_PREVIOUS: "pgvector",
      RAG_PGVECTOR_URL: "postgres://rag:secret@db.internal:5433/rag?sslmode=require",
    });
    assert.equal(config.qdrantUrl, "http://qdrant:6333");
    assert.equal(vectorStoreDisplayUrl(config), "http://qdrant:6333");
    assert.equal(vectorStoreDisplayUrl(config, "pgvector"), "postgres://db.internal:5433/rag");
  });

  it("builds the previous database's adapter next to the current one, and none without a switch", async () => {
    assert.equal(previousVectorStoreAdapterFor(loadConfig({})), null);
    assert.equal(createPreviousVectorStoreAdapter(loadConfig({})), null);
    const config = loadConfig({ RAG_VECTOR_STORE: "qdrant", RAG_QDRANT_URL: "http://qdrant:6333", RAG_VECTOR_STORE_PREVIOUS: "chroma" });
    assert.equal(vectorStoreAdapterFor(config).type, "qdrant");
    const previous = previousVectorStoreAdapterFor(config);
    assert.equal(previous?.type, "chroma");
    assert.equal(previousVectorStoreAdapterFor(config), previous);
    const own = createPreviousVectorStoreAdapter(config);
    assert.equal(own?.type, "chroma");
    assert.notEqual(own, previous);
  });
});

describe("the switching adapter", () => {
  it("creates in the current database and reads each index where it lives", async () => {
    const current = memoryStore("pgvector");
    const previous = memoryStore("chroma");
    await writeChunk(previous, "rag_old", "in chroma", [1, 0]);
    const adapter = createSwitchingVectorStoreAdapter({ current, previous, previousNames: ["rag_old"] });
    assert.equal(adapter.type, "pgvector");
    assert.equal(adapter.holdsPrevious("rag_old"), true);
    assert.equal(previousAdapterOf(adapter), previous);
    assert.equal(previousAdapterOf(current), null);

    assert.deepEqual(await adapter.assertReadable({ name: "rag_old" }), { count: 1 });
    const [found] = await adapter.vectorStore("rag_old", { embedQuery: async () => [1, 0], embedDocuments: async () => [] })
      .similaritySearchVectorWithScore([1, 0], 1);
    assert.equal(found?.[0].pageContent, "in chroma");
    assert.equal((await adapter.chunksByIndexes({ collectionName: "rag_old", chunkIndexes: [0] })).length, 1);
    assert.equal((await adapter.distancesByIds({ collectionName: "rag_old", queryVector: [1, 0], ids: ["rag_old-0"] })).length, 1);
    assert.equal((await adapter.openIndexReader("rag_old").listChunks()).length, 1);

    // A new index goes to the current database, whatever its name.
    await adapter.createCollection({ name: "rag_new", distanceMetric: "l2" });
    assert.deepEqual(await current.assertReadable({ name: "rag_new" }), { count: 0 });
    await assert.rejects(previous.assertReadable({ name: "rag_new" }));

    // A file's chunks and a retired index are removed where they are.
    assert.equal((await adapter.deleteSourceChunks({ collectionName: "rag_old", sourcePath: "a.txt" })).chunkCount, 1);
    await adapter.deleteCollection({ name: "rag_old" });
    await assert.rejects(previous.assertReadable({ name: "rag_old" }));
  });

  it("drops an index version of unknown database in both databases, and reads it in the current one", async () => {
    const current = memoryStore("pgvector");
    const previous = memoryStore("chroma");
    for (const store of [current, previous]) await store.createCollection({ name: "rag_orphan", distanceMetric: "l2" });
    const adapter = createSwitchingVectorStoreAdapter({ current, previous, previousNames: [], unknownNames: ["rag_orphan"] });
    assert.equal(adapter.holdsPrevious("rag_orphan"), false);
    await adapter.deleteCollection({ name: "rag_orphan" });
    await assert.rejects(current.assertReadable({ name: "rag_orphan" }));
    await assert.rejects(previous.assertReadable({ name: "rag_orphan" }));
    // Missing in either one is not an error.
    await adapter.deleteCollection({ name: "rag_orphan" });
  });

  it("still drops an index version of unknown database in one database when the other fails, and reports the failure", async () => {
    for (const failing of ["current", "previous"] as const) {
      const down = new Error(`${failing} database is down`);
      const current = memoryStore("pgvector");
      const previous = memoryStore("chroma");
      for (const store of [current, previous]) await store.createCollection({ name: "rag_orphan", distanceMetric: "l2" });
      const broken = failing === "current" ? current : previous;
      const working = failing === "current" ? previous : current;
      broken.deleteCollection = async () => { throw down; };
      const adapter = createSwitchingVectorStoreAdapter({ current, previous, previousNames: [], unknownNames: ["rag_orphan"] });

      await assert.rejects(adapter.deleteCollection({ name: "rag_orphan" }), (error) => error === down);
      // The drop in the other database was still made, and the failing one keeps its copy for the next sweep.
      await assert.rejects(working.assertReadable({ name: "rag_orphan" }));
      assert.deepEqual(await broken.assertReadable({ name: "rag_orphan" }), { count: 0 });
    }
  });

  it("passes the registry's index versions of unknown database to the switching adapter", async () => {
    const previous = memoryStore("chroma");
    await previous.createCollection({ name: "rag_orphan", distanceMetric: "l2" });
    const adapter = await withPreviousVectorStore({
      current: memoryStore("pgvector"),
      previous,
      registry: {
        listPhysicalCollectionNamesInStore: async () => [],
        listPhysicalCollectionNamesOfUnknownStore: async () => ["rag_orphan"],
      },
    });
    await adapter.deleteCollection({ name: "rag_orphan" });
    await assert.rejects(previous.assertReadable({ name: "rag_orphan" }));
  });

  it("is the current adapter itself without a previous database", async () => {
    const current = memoryStore("chroma");
    assert.equal(await withPreviousVectorStore({ current, previous: null, registry: {} }), current);
    const switching = await withPreviousVectorStore({
      current,
      previous: memoryStore("pgvector"),
      registry: { listPhysicalCollectionNamesInStore: async (store) => (store === "pgvector" ? ["rag_x"] : []) },
    });
    assert.equal(previousAdapterOf(switching)?.type, "pgvector");
  });
});

describe("a server switching vector databases", () => {
  let runtimeConfig: ResolvedConfig;
  let cleanupDir: () => Promise<void>;
  let chroma: VectorStoreAdapter;
  let pgvector: VectorStoreAdapter;
  const vector = [0.6, 0.8];

  beforeEach(async () => {
    // The full /ready report without a session (the access key setting closes it otherwise).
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

  /** A job whose build writes one chunk into the database of the adapter it is given, as the real build does. */
  async function index(registry: SqliteRegistry, collection: RagCollection, adapter: VectorStoreAdapter, text: string) {
    const queued = await registry.beginIndexJob(context, collection.id, { mode: "auto" });
    const job = await runIndexJob({
      registry,
      jobId: queued.id,
      runtimeConfig,
      log: () => {},
      vectorStoreAdapter: adapter,
      deps: {
        buildPhysicalCollection: async (input) => {
          await writeChunk(input.vectorStoreAdapter!, input.targetPhysicalCollection, text, vector);
          return { sourceDocumentCount: 1, parsedSourceDocumentCount: 1, indexedFileCount: 1, chunkCount: 1 };
        },
      },
    });
    assert.equal(job.status, "succeeded", job.error);
    return job;
  }

  it("keeps searching the previous database until a collection is rebuilt, then drops the old index there", async () => {
    // Before the switch: a server on Chroma with one indexed collection.
    const before = openRegistry("chroma");
    const created = await before.createCollection(context, {
      displayName: "Docs",
      embeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL,
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 5,
      retrievalDistanceThreshold: 1,
    });
    await index(before, created, chroma, "first version");
    const oldName = (await before.getVisibleCollection(context, created.id))!.activePhysicalCollection!;
    assert.equal((await before.getPhysicalCollection(oldName))?.vectorStore, "chroma");
    before.close?.();

    // The switch: RAG_VECTOR_STORE=pgvector, RAG_VECTOR_STORE_PREVIOUS=chroma.
    const switchConfig = { ...runtimeConfig, vectorStore: "pgvector" as const, previousVectorStore: "chroma" as const };
    const registry = openRegistry("pgvector", "chroma");
    try {
      assert.deepEqual(await registry.listPhysicalCollectionNamesInStore!("chroma"), [oldName]);
      assert.equal(await registry.countCollectionsInStore!("chroma"), 1);
      const adapter = await withPreviousVectorStore({ current: pgvector, previous: chroma, registry });

      const waiting = (await registry.getVisibleCollection(context, created.id))!;
      assert.equal(waiting.indexState?.status, "reindex_required");
      assert.deepEqual(waiting.indexState?.changedFields, ["vectorStore"]);
      assert.equal(waiting.indexState?.readsPreviousVectorStore, true);
      assert.match(waiting.indexState?.note ?? "", /switching to another vector database \(pgvector\).*previous one \(chroma\)/);

      // Searchable through the switching adapter; the current database alone has no such index.
      await resolveReadableCollectionById(created.id, context, { registry }, switchConfig, { vectorStoreAdapter: adapter });
      await assert.rejects(
        resolveReadableCollectionById(created.id, context, { registry }, switchConfig, { vectorStoreAdapter: pgvector }),
        (error: unknown) => error instanceof HttpError && error.code === "COLLECTION_STORAGE_INCONSISTENT",
      );

      const app = createApp({ registry, runtimeConfig: switchConfig, vectorStoreAdapter: adapter });
      const during = await getJson(app, "/ready?details=true");
      assert.equal(during.body.dependencies.previousVectorStore.type, "chroma");
      assert.equal(during.body.dependencies.previousVectorStore.ok, true);
      assert.equal(during.body.dependencies.previousVectorStore.collectionsRemaining, 1);
      assert.ok(during.body.checks.some((check: { code: string; status: string }) => check.code === "PREVIOUS_VECTOR_STORE_REACHABLE" && check.status === "pass"));
      const summary = await getJson(app, "/ready");
      assert.deepEqual(summary.body.dependencies.previousVectorStore, { type: "chroma", ok: true, collectionsRemaining: 1 });

      // The re-index builds in the new database and swaps; the old index waits for its retention in the old one.
      await index(registry, waiting, adapter, "rebuilt");
      const moved = (await registry.getVisibleCollection(context, created.id))!;
      assert.notEqual(moved.activePhysicalCollection, oldName);
      assert.equal(moved.indexState?.status, "synced");
      assert.equal(moved.indexState?.readsPreviousVectorStore, false);
      assert.equal(moved.indexState?.activeSnapshot?.vectorStore, "pgvector");
      assert.equal((await registry.getPhysicalCollection(moved.activePhysicalCollection!))?.vectorStore, "pgvector");
      assert.deepEqual(await pgvector.assertReadable({ name: moved.activePhysicalCollection! }), { count: 1 });
      assert.equal(await registry.countCollectionsInStore!("chroma"), 0);

      const after = await getJson(app, "/ready?details=true");
      assert.equal(after.body.dependencies.previousVectorStore.collectionsRemaining, 0);
      assert.ok(after.body.warningCodes.includes("PREVIOUS_VECTOR_STORE_UNUSED"));
      const unused = after.body.warnings.find((warning: { code: string }) => warning.code === "PREVIOUS_VECTOR_STORE_UNUSED");
      assert.match(unused?.recommendedAction ?? "", /remove RAG_VECTOR_STORE_PREVIOUS/);

      // Past its retention the old index is dropped in the previous database, not in the current one.
      await cleanupRetiredPhysicalCollections({
        registry,
        runtimeConfig: switchConfig,
        now: new Date(Date.now() + 365 * 24 * 3600 * 1000),
        log: () => {},
        vectorStoreAdapter: adapter,
      });
      await assert.rejects(chroma.assertReadable({ name: oldName }));
      assert.equal((await registry.getPhysicalCollection(oldName))?.status, "deleted");
    } finally {
      registry.close?.();
    }
  });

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
    assert.equal(job.status, "succeeded", job.error);
    return { job, embedded };
  }

  it("copies the unchanged files' chunks and vectors from the previous database instead of embedding them again", async () => {
    const before = openRegistry("chroma");
    const created = await before.createCollection(context, {
      displayName: "Copied",
      embeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL,
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 5,
      retrievalDistanceThreshold: 1,
    });
    await writeCollectionFiles(runtimeConfig, created.id, { "cats.txt": "Cats sleep most of the day.", "dogs.txt": "Dogs like long walks." });
    const first = await indexFiles(before, created, chroma);
    assert.equal(first.job.mode, "full");
    assert.equal(first.embedded.length, 2);
    before.close?.();

    const registry = openRegistry("pgvector", "chroma");
    try {
      await writeCollectionFiles(runtimeConfig, created.id, { "dogs.txt": "Dogs like long walks in the rain." });
      const adapter = await withPreviousVectorStore({ current: pgvector, previous: chroma, registry });
      const waiting = (await registry.getVisibleCollection(context, created.id))!;
      const second = await indexFiles(registry, waiting, adapter);
      // Incremental across the two databases: cats.txt copied from Chroma, only the changed dogs.txt embedded.
      assert.equal(second.job.mode, "incremental");
      assert.equal(second.job.fullReason ?? null, null);
      assert.equal(second.job.reusedFileCount, 1);
      assert.equal(second.embedded.length, 1);
      assert.match(second.embedded[0]!, /rain/);
      const moved = (await registry.getVisibleCollection(context, created.id))!;
      assert.equal(moved.indexState?.activeSnapshot?.vectorStore, "pgvector");
      const texts = (await pgvector.openIndexReader(moved.activePhysicalCollection!).listChunks()).length;
      assert.equal(texts, 2);
      const copied = await pgvector.chunksByIndexes({ collectionName: moved.activePhysicalCollection!, chunkIndexes: [0, 1] });
      assert.deepEqual(copied.map((doc) => doc.pageContent.includes("Cats")).filter(Boolean).length, 1);
    } finally {
      registry.close?.();
    }

    // Without the previous database there is nothing to copy from: a full rebuild, as before.
    const unswitched = openRegistry("qdrant");
    try {
      await writeCollectionFiles(runtimeConfig, created.id, { "cats.txt": "Cats sleep most of the day, again." });
      const third = await indexFiles(unswitched, (await unswitched.getVisibleCollection(context, created.id))!, memoryStore("qdrant"));
      assert.equal(third.job.mode, "full");
      assert.equal(third.job.fullReason, "vector_store_changed");
      assert.equal(third.embedded.length, 2);
    } finally {
      unswitched.close?.();
    }
  });

  it("reports the previous database as not reachable without blocking the server", async () => {
    const registry = openRegistry("pgvector", "chroma");
    try {
      const adapter = createSwitchingVectorStoreAdapter({
        current: pgvector,
        previous: { ...createMemoryVectorStoreAdapter({ unreachable: true }), type: "chroma" },
        previousNames: [],
      });
      const app = createApp({ registry, runtimeConfig: { ...runtimeConfig, vectorStore: "pgvector", previousVectorStore: "chroma" }, vectorStoreAdapter: adapter });
      const response = await getJson(app, "/ready?details=true");
      assert.equal(response.body.dependencies.previousVectorStore.ok, false);
      assert.ok(response.body.warningCodes.includes("PREVIOUS_VECTOR_STORE_UNREACHABLE"));
      assert.equal(response.body.blockerCodes.includes("PREVIOUS_VECTOR_STORE_UNREACHABLE"), false);
      const unreachable = response.body.warnings.find((warning: { code: string }) => warning.code === "PREVIOUS_VECTOR_STORE_UNREACHABLE");
      assert.match(unreachable?.recommendedAction ?? "", /RAG_CHROMA_URL/);
      assert.equal(response.body.retrieveReady, true);
    } finally {
      registry.close?.();
    }
  });

  it("shows nothing of a switch when none is under way", async () => {
    const registry = openRegistry("chroma");
    try {
      const app = createApp({ registry, runtimeConfig, vectorStoreAdapter: chroma });
      const response = await getJson(app, "/ready?details=true");
      assert.equal(response.body.dependencies.previousVectorStore, null);
      const collection = await registry.createCollection(context, {
        displayName: "Plain",
        embeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL,
        distanceMetric: "l2",
        chunkSize: 500,
        chunkOverlap: 50,
        retrievalK: 5,
        retrievalDistanceThreshold: 1,
      });
      assert.equal("readsPreviousVectorStore" in (collection.indexState ?? {}), false);
    } finally {
      registry.close?.();
    }
  });

  it("gives an older registry's active index versions their collection's database, and leaves the others unknown", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "rag-switch-migrate-"));
    try {
      const dbPath = path.join(tempDir, "registry.sqlite");
      const fresh = createSqliteCollectionRegistry({ dbPath, vectorStore: "qdrant" });
      const collection = await fresh.createCollection(context, {
        displayName: "Old",
        embeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL,
        distanceMetric: "l2",
        chunkSize: 500,
        chunkOverlap: 50,
        retrievalK: 5,
        retrievalDistanceThreshold: 1,
      });
      const job = await fresh.beginIndexJob(context, collection.id, { mode: "auto" });
      const running = await fresh.markIndexJobRunning(job.id);
      await fresh.createPhysicalCollectionRecord({
        name: running.targetPhysicalCollection,
        tenantId: running.tenantId,
        collectionId: collection.id,
        version: running.targetVersion,
        storeConfiguration: running.targetStoreConfiguration,
      });
      await fresh.completeIndexJob(job.id, {
        indexedFileCount: 1,
        documentCount: 1,
        chunkCount: 1,
        activePhysicalCollection: running.targetPhysicalCollection,
        activeVersion: running.targetVersion,
        retentionMs: 60_000,
        indexSettings: { vectorStore: "qdrant" } as never,
      });
      fresh.close?.();
      const old = new Database(dbPath);
      old.exec("ALTER TABLE physical_collections DROP COLUMN vector_store");
      // A retired version recorded before the column: it may come from before an RAG_VECTOR_STORE change.
      old.prepare(`INSERT INTO physical_collections (name, tenant_id, collection_id, version, status, chroma_configuration_json, created_at)
        VALUES ('rag_legacy', 'default', ?, 'v0', 'delete_pending', '{}', '2026-01-01T00:00:00.000Z')`).run(collection.id);
      old.prepare("UPDATE collections SET indexed_snapshot_json = json_remove(indexed_snapshot_json, '$.vectorStore') WHERE id = ?").run(collection.id);
      old.close();

      const reopened = createSqliteCollectionRegistry({ dbPath, vectorStore: "qdrant" });
      try {
        // The active index of a collection without a snapshot that names a database: Chroma, the only one there was.
        assert.equal((await reopened.getPhysicalCollection(running.targetPhysicalCollection))?.vectorStore, "chroma");
        // The retired one is not guessed from the collection's snapshot.
        assert.equal((await reopened.getPhysicalCollection("rag_legacy"))?.vectorStore, undefined);
        assert.deepEqual(await reopened.listPhysicalCollectionNamesInStore!("chroma"), [running.targetPhysicalCollection]);
        assert.deepEqual(await reopened.listPhysicalCollectionNamesOfUnknownStore!(), ["rag_legacy"]);
      } finally {
        reopened.close?.();
      }

      // With the snapshot naming its database, the versions get that one.
      const again = new Database(dbPath);
      again.exec("ALTER TABLE physical_collections DROP COLUMN vector_store");
      again.prepare("UPDATE collections SET indexed_snapshot_json = json_set(indexed_snapshot_json, '$.vectorStore', 'qdrant') WHERE id = ?").run(collection.id);
      again.close();
      const migrated = createSqliteCollectionRegistry({ dbPath, vectorStore: "qdrant" });
      try {
        assert.deepEqual(await migrated.listPhysicalCollectionNamesInStore!("qdrant"), [running.targetPhysicalCollection]);
        assert.deepEqual(await migrated.listPhysicalCollectionNamesOfUnknownStore!(), ["rag_legacy"]);
        // A version built from now on records the server's database.
        await migrated.createPhysicalCollectionRecord({
          name: "rag_new",
          tenantId: "default",
          collectionId: collection.id,
          version: "v9",
          storeConfiguration: {},
        });
        assert.equal((await migrated.getPhysicalCollection("rag_new"))?.vectorStore, "qdrant");
      } finally {
        migrated.close?.();
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
