import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.js";
import { createChromaVectorStoreAdapter } from "../src/vectorStores/chroma.js";
import { createMemoryVectorStoreAdapter } from "../src/vectorStores/memory.js";
import { createPgvectorVectorStoreAdapter } from "../src/vectorStores/pgvector.js";
import { createOpenSearchVectorStoreAdapter } from "../src/vectorStores/opensearch.js";
import { createQdrantVectorStoreAdapter } from "../src/vectorStores/qdrant.js";
import { createWeaviateVectorStoreAdapter } from "../src/vectorStores/weaviate.js";
import { jsonMetadataKey } from "../src/ingestion/jsonMapping.js";

// What each adapter's `searchFilter` sends to its own database: one test per database, so a filter that stops
// matching what that database's search takes is caught here and not by a search that silently returns everything.
// None of these needs a running database (an adapter connects on its first call, never when it is built), with two
// exceptions: the Weaviate filter is built by a collection handle and so needs its client — only its refusal of an
// empty list is checked here, its shapes are checked by the conformance suite against a live Weaviate (CI) — and
// the OpenSearch metadata filter first reads the index's mapping version (an index from before metadata filtering
// cannot match it), so only its file filter is checked here; its metadata shapes are checked against a live
// OpenSearch in test/integration/vectorStores.opensearch.test.ts.
describe("vectorStores: the search filter each database gets", () => {
  const files = ["/app/data/collections/c1/contract.pdf", "/app/data/collections/c1/hr/izin raporu 2026.pdf"];
  const input = { collectionName: "rag_default_c1", sourcePaths: files };
  // The stored keys the metadata conditions are already translated to when the adapter sees them.
  const authorKey = jsonMetadataKey("author");
  const yearKey = jsonMetadataKey("year");
  const metadata = {
    [authorKey]: { op: "eq", value: "Smith" } as const,
    [yearKey]: { op: "range", gte: 2020, lt: 2024 } as const,
  };

  it("Chroma: one top-level key with an $in operand", async () => {
    const adapter = createChromaVectorStoreAdapter(loadConfig({}));
    assert.deepEqual(await adapter.searchFilter(input), { sourcePath: { $in: files } });
  });

  it("Chroma: metadata conditions as operator clauses, AND-ed with the files under $and", async () => {
    const adapter = createChromaVectorStoreAdapter(loadConfig({}));
    assert.deepEqual(await adapter.searchFilter({ collectionName: "rag_default_c1", metadata }), {
      $and: [
        { [authorKey]: { $eq: "Smith" } },
        { [yearKey]: { $gte: 2020 } },
        { [yearKey]: { $lt: 2024 } },
      ],
    });
    assert.deepEqual(await adapter.searchFilter({ collectionName: "rag_default_c1", sourcePaths: files, metadata }), {
      $and: [
        { sourcePath: { $in: files } },
        { [authorKey]: { $eq: "Smith" } },
        { [yearKey]: { $gte: 2020 } },
        { [yearKey]: { $lt: 2024 } },
      ],
    });
    // Neither files nor metadata: no filter at all, so the store's search runs unfiltered.
    assert.equal(await adapter.searchFilter({ collectionName: "rag_default_c1" }), undefined);
  });

  it("pgvector: LangChain's MetadataFilter, one value per file", async () => {
    const adapter = createPgvectorVectorStoreAdapter(loadConfig({ RAG_VECTOR_STORE: "pgvector", RAG_PGVECTOR_URL: "postgres://rag@db.internal:5432/rag" }));
    assert.deepEqual(await adapter.searchFilter(input), { sourcePath: { in: files } });
    await adapter.close?.();
  });

  it("pgvector: metadata merged into the one filter object, equality as its text", async () => {
    const adapter = createPgvectorVectorStoreAdapter(loadConfig({ RAG_VECTOR_STORE: "pgvector", RAG_PGVECTOR_URL: "postgres://rag@db.internal:5432/rag" }));
    // `metadata ->> key` textifies what jsonb holds, so the equality operand is its text; the range bounds stay
    // numbers for the database's own ::numeric casts.
    assert.deepEqual(await adapter.searchFilter({ collectionName: "rag_default_c1", sourcePaths: files, metadata }), {
      sourcePath: { in: files },
      [authorKey]: "Smith",
      [yearKey]: { gte: 2020, lt: 2024 },
    });
    // A numeric equality is bound as its text as well: the jsonb extraction on the left is text either way.
    assert.deepEqual(await adapter.searchFilter({ collectionName: "rag_default_c1", metadata: { [yearKey]: { op: "eq", value: 2022 } } }), {
      [yearKey]: "2022",
    });
    await adapter.close?.();
  });

  it("Qdrant: a keyword match on the payload key the collection is indexed on", async () => {
    const adapter = createQdrantVectorStoreAdapter(loadConfig({ RAG_VECTOR_STORE: "qdrant", RAG_QDRANT_URL: "http://qdrant.internal:6333" }));
    assert.deepEqual(await adapter.searchFilter(input), {
      must: [{ key: "metadata.sourcePath", match: { any: files } }],
    });
  });

  it("Qdrant: every metadata condition one `must` entry of its own", async () => {
    const adapter = createQdrantVectorStoreAdapter(loadConfig({ RAG_VECTOR_STORE: "qdrant", RAG_QDRANT_URL: "http://qdrant.internal:6333" }));
    assert.deepEqual(await adapter.searchFilter({ collectionName: "rag_default_c1", sourcePaths: files, metadata }), {
      must: [
        { key: "metadata.sourcePath", match: { any: files } },
        { key: `metadata.${authorKey}`, match: { value: "Smith" } },
        { key: `metadata.${yearKey}`, range: { gte: 2020, lt: 2024 } },
      ],
    });
  });

  it("OpenSearch: a terms filter on the explicit keyword field, applied inside the k-NN query", async () => {
    const adapter = createOpenSearchVectorStoreAdapter(loadConfig({ RAG_VECTOR_STORE: "opensearch", RAG_OPENSEARCH_URL: "http://opensearch.internal:9200" }));
    assert.deepEqual(await adapter.searchFilter(input), { terms: { sourcePath: files } });
    await adapter.close?.();
  });

  it("Weaviate: a filter built by the collection handle, and no empty file list", async () => {
    const adapter = createWeaviateVectorStoreAdapter(loadConfig({ RAG_VECTOR_STORE: "weaviate", RAG_WEAVIATE_URL: "http://weaviate.internal:8080" }));
    // The handle needs the client, so the shape itself is checked against a live Weaviate; what is checked here is
    // the rule every adapter keeps before it builds anything.
    await assert.rejects(() => adapter.searchFilter({ collectionName: "rag_default_c1", sourcePaths: [] }), /at least one file/);
    await adapter.close?.();
  });

  it("memory: the same $in shape, and the search reads it", async () => {
    const adapter = createMemoryVectorStoreAdapter();
    assert.deepEqual(await adapter.searchFilter(input), { sourcePath: { $in: files } });
    await assert.rejects(() => adapter.searchFilter({ collectionName: "c", sourcePaths: [] }), /at least one file/);
  });

  it("every database refuses a list with no file in it", async () => {
    const stores: Array<[string, () => Promise<{ close?(): Promise<void> }>]> = [
      ["chroma", async () => createChromaVectorStoreAdapter(loadConfig({}))],
      ["pgvector", async () => createPgvectorVectorStoreAdapter(loadConfig({ RAG_VECTOR_STORE: "pgvector", RAG_PGVECTOR_URL: "postgres://rag@db.internal:5432/rag" }))],
      ["qdrant", async () => createQdrantVectorStoreAdapter(loadConfig({ RAG_VECTOR_STORE: "qdrant", RAG_QDRANT_URL: "http://qdrant.internal:6333" }))],
      ["weaviate", async () => createWeaviateVectorStoreAdapter(loadConfig({ RAG_VECTOR_STORE: "weaviate", RAG_WEAVIATE_URL: "http://weaviate.internal:8080" }))],
      ["opensearch", async () => createOpenSearchVectorStoreAdapter(loadConfig({ RAG_VECTOR_STORE: "opensearch", RAG_OPENSEARCH_URL: "http://opensearch.internal:9200" }))],
      ["memory", async () => createMemoryVectorStoreAdapter()],
    ];
    for (const [name, make] of stores) {
      const adapter = (await make()) as { searchFilter(input: { collectionName: string; sourcePaths: readonly string[] }): Promise<unknown>; close?(): Promise<void> };
      await assert.rejects(() => adapter.searchFilter({ collectionName: "rag_default_c1", sourcePaths: [] }), /at least one file/, name);
      await adapter.close?.();
    }
  });
});

