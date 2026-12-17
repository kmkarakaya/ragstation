import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createSqliteCollectionRegistry } from "../../src/collections/sqliteRegistry.js";
import { vectorStoreAdapterFor } from "../../src/vectorStores/index.js";
import { config } from "../../src/config.js";
import { collectionFolder } from "../../src/documents/collectionFiles.js";
import { defaultEmbeddingTarget } from "../../src/embeddings/index.js";
import { runIndexing } from "../../src/index.js";
import { keywordIndexPath, SqliteKeywordIndex } from "../../src/keywordIndex/index.js";
import { retrieveSources } from "../../src/rag.js";
import type { CollectionRegistry } from "../../src/collections/types.js";

// End to end on the real pieces: the index CLI builds a collection with the built-in model into the configured vector
// store (RAG_VECTOR_STORE: Chroma by default, pgvector in CI's pgvector job) and writes the keyword index next to the
// registry; a hybrid search then finds a product code through both.
describe("hybrid search end to end (vector store + built-in model + keyword index)", () => {
  let dir: string;
  let dbPath: string;
  let registry: CollectionRegistry;
  let runtimeConfig: typeof config;
  let collectionId: string;
  const physicalCollections: string[] = [];

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "ragstation-hybrid-"));
    dbPath = path.join(dir, "registry.sqlite");
    registry = createSqliteCollectionRegistry({ dbPath, vectorStore: config.vectorStore });
    runtimeConfig = { ...config, registryPath: dbPath, uploadsDir: path.join(dir, "collections") };
  });

  after(async () => {
    const adapter = vectorStoreAdapterFor(runtimeConfig);
    for (const name of physicalCollections) await adapter.deleteCollection({ name });
    await adapter.close?.();
    registry.close?.();
    await rm(dir, { recursive: true, force: true });
  });

  it("indexes the keyword index with the build and fuses it into the search", async () => {
    const context = { tenantId: "default", userId: "local-dev", requestId: "hybrid-e2e" };
    const embedding = defaultEmbeddingTarget();
    const created = await registry.createCollection(context, {
      displayName: "Hybrid e2e",
      embeddingProvider: embedding.provider,
      embeddingModel: embedding.model,
      distanceMetric: "cosine",
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 3,
      retrievalDistanceThreshold: 1.2,
      hybridSearch: true,
    });
    const folder = collectionFolder(runtimeConfig, created.id);
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "gateways.txt"), "The rugged field gateway has the product code QX-5583. It survives dust and rain and runs on 24 volts.");
    await writeFile(path.join(folder, "travel.txt"), "Employees book train tickets through the travel desk. Business class is allowed on trips longer than six hours.");
    await writeFile(path.join(folder, "lunch.txt"), "The canteen serves a warm lunch between twelve and two. Vegetarian dishes are marked with a green leaf.");

    collectionId = created.id;
    await runIndexing(runtimeConfig, { collectionId: created.id, log: () => {} });
    const collection = (await registry.getVisibleCollection(context, created.id))!;
    const physical = collection.activePhysicalCollection!;
    physicalCollections.push(physical);
    assert.equal(collection.hybridSearch, true);
    // The index records the database it was built in, and is in sync with this server's.
    assert.equal(collection.indexState?.activeSnapshot?.vectorStore, config.vectorStore);
    assert.equal(collection.indexState?.status, "synced");

    const keywordIndex = new SqliteKeywordIndex(keywordIndexPath(dbPath));
    try {
      assert.equal(keywordIndex.hasTable(physical), true, "the CLI build wrote the keyword index next to the registry");

      const result = await retrieveSources("What is QX-5583?", {
        collectionName: physical,
        k: 3,
        runtimeConfig,
        embeddingProvider: embedding.provider,
        embeddingModel: embedding.model,
        retrievalDistanceThreshold: 1.2,
        hybrid: { weight: collection.keywordWeight },
        keywordIndex,
      });
      assert.equal(result.keyword?.applied, true);
      assert.ok((result.keyword?.matches ?? 0) >= 1);
      const top = result.sources[0];
      assert.match(top.sourcePath ?? "", /gateways\.txt$/);
      assert.equal(top.keywordRank, 1);
      assert.equal(typeof top.distanceScore, "number");

      // A question without searchable words still searches by meaning.
      const noTerms = await retrieveSources("?", {
        collectionName: physical, k: 3, runtimeConfig, embeddingProvider: embedding.provider, embeddingModel: embedding.model,
        retrievalDistanceThreshold: 1.2, hybrid: { weight: null }, keywordIndex,
      });
      assert.deepEqual(noTerms.keyword, { applied: false, reason: "no_terms", matches: 0, weight: 1 });
    } finally {
      keywordIndex.close();
    }
  });

  it("re-indexes a changed file without reading the unchanged ones, into the configured vector store", async () => {
    // The path every re-index takes after the first one, and the one no other test runs against a second database:
    // the chunks of the files that did not change are copied from the active index with their stored vectors, so
    // the index reader, the metadata reads by chunkIndex and the copy have to work where the index was built.
    const context = { tenantId: "default", userId: "local-dev", requestId: "hybrid-e2e-incremental" };
    const folder = collectionFolder(runtimeConfig, collectionId);
    await writeFile(path.join(folder, "travel.txt"), "Employees book flights through the travel desk. Hotel nights are booked in the same call.");
    await runIndexing(runtimeConfig, { collectionId, mode: "auto", log: () => {} });

    const { jobs } = await registry.listJobs(context, { collectionId, limit: 1 });
    const job = jobs[0]!.job;
    assert.equal(job.status, "succeeded");
    assert.equal(job.mode, "incremental");
    assert.equal(job.fullReason, null);
    assert.equal(job.reusedFileCount, 2, "only travel.txt changed, the other two were copied");
    assert.equal(job.reusedChunkCount, 2);

    const collection = (await registry.getVisibleCollection(context, collectionId))!;
    const physical = collection.activePhysicalCollection!;
    physicalCollections.push(physical);
    assert.equal(collection.indexState?.activeSnapshot?.vectorStore, config.vectorStore);
    assert.equal(collection.indexState?.status, "synced");

    // Both stored texts are in the new index: the copied file with its stored vectors, the changed one with its new text.
    const reader = vectorStoreAdapterFor(runtimeConfig).openIndexReader(physical);
    const listed = await reader.listChunks();
    assert.equal(listed.length, 3);
    const stored = await reader.getChunks(listed.map((chunk) => chunk.id));
    const textByFile = new Map<string, string | null>();
    for (const chunk of listed) {
      const fileName = chunk.metadata.sourcePath ? String(chunk.metadata.sourcePath).split(/[\\/]/).at(-1) ?? "" : "";
      textByFile.set(fileName, stored.get(chunk.id)?.document ?? null);
    }
    assert.equal(textByFile.get("travel.txt"), "Employees book flights through the travel desk. Hotel nights are booked in the same call.");
    assert.match(textByFile.get("gateways.txt") ?? "", /QX-5583/);
    assert.match(textByFile.get("lunch.txt") ?? "", /canteen/);
    for (const chunk of stored.values()) assert.ok(chunk.embedding && chunk.embedding.length > 0, "every copied chunk kept its vector");
  });
});
