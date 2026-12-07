import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createSqliteCollectionRegistry } from "../../src/collections/sqliteRegistry.js";
import { deletePhysicalChromaCollection } from "../../src/collections/chromaCollections.js";
import { config } from "../../src/config.js";
import { collectionFolder } from "../../src/documents/collectionFiles.js";
import { defaultEmbeddingTarget } from "../../src/embeddings/index.js";
import { runIndexing } from "../../src/index.js";
import { keywordIndexPath, SqliteKeywordIndex } from "../../src/keywordIndex/index.js";
import { retrieveSources } from "../../src/rag.js";
import type { CollectionRegistry } from "../../src/collections/types.js";

// End to end on the real pieces: the index CLI builds a collection with the built-in model into Chroma and writes
// the keyword index next to the registry; a hybrid search then finds a product code through both.
describe("hybrid search end to end (Chroma + built-in model + keyword index)", () => {
  let dir: string;
  let dbPath: string;
  let registry: CollectionRegistry;
  let runtimeConfig: typeof config;
  const physicalCollections: string[] = [];

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "ragstation-hybrid-"));
    dbPath = path.join(dir, "registry.sqlite");
    registry = createSqliteCollectionRegistry({ dbPath });
    runtimeConfig = { ...config, registryPath: dbPath, uploadsDir: path.join(dir, "collections") };
  });

  after(async () => {
    for (const name of physicalCollections) await deletePhysicalChromaCollection({ name, runtimeConfig });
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

    await runIndexing(runtimeConfig, { collectionId: created.id, log: () => {} });
    const collection = (await registry.getVisibleCollection(context, created.id))!;
    const physical = collection.activePhysicalCollection!;
    physicalCollections.push(physical);
    assert.equal(collection.hybridSearch, true);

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
        hybrid: { weight: collection.keywordWeight, distanceMetric: collection.distanceMetric },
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
        retrievalDistanceThreshold: 1.2, hybrid: { weight: null, distanceMetric: collection.distanceMetric }, keywordIndex,
      });
      assert.deepEqual(noTerms.keyword, { applied: false, reason: "no_terms", matches: 0, weight: 1 });
    } finally {
      keywordIndex.close();
    }
  });
});
