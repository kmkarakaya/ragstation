import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.js";
import { createChromaVectorStoreAdapter } from "../src/vectorStores/chroma.js";
import { createMemoryVectorStoreAdapter } from "../src/vectorStores/memory.js";
import { RagstationPgVectorStore, createPgvectorVectorStoreAdapter, pgvectorSearchFilterClauses } from "../src/vectorStores/pgvector.js";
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

  it("Chroma: the negations as $ne/$nin clauses", async () => {
    const adapter = createChromaVectorStoreAdapter(loadConfig({}));
    assert.deepEqual(await adapter.searchFilter({
      collectionName: "rag_default_c1",
      metadata: { [authorKey]: { op: "ne", value: "draft" }, status: { op: "nin", values: ["a", "b"] } },
    }), {
      $and: [
        { [authorKey]: { $ne: "draft" } },
        { status: { $nin: ["a", "b"] } },
      ],
    });
  });

  it("pgvector: the file list and the metadata conditions, as two parts of one filter", async () => {
    const adapter = createPgvectorVectorStoreAdapter(loadConfig({ RAG_VECTOR_STORE: "pgvector", RAG_PGVECTOR_URL: "postgres://rag@db.internal:5432/rag" }));
    assert.deepEqual(await adapter.searchFilter(input), { sourcePath: { in: files } });
    assert.deepEqual(await adapter.searchFilter({ collectionName: "rag_default_c1", sourcePaths: files, metadata }), {
      sourcePath: { in: files },
      metadata,
    });
    // Neither present: no filter at all, so the store's search runs unfiltered.
    assert.equal(await adapter.searchFilter({ collectionName: "rag_default_c1" }), undefined);
    await adapter.close?.();
  });

  it("pgvector: the SQL of those clauses — values compare as their type, a range never casts a text", () => {
    // The number 2022 must not equal the text "2022", and a chunk whose field is text must not fail the search:
    // both are what LangChain's own builder gets wrong (see pgvectorSearchFilterClauses).
    const clauses = pgvectorSearchFilterClauses("metadata", {
      sourcePath: { in: ["/data/a.txt"] },
      metadata: {
        [authorKey]: { op: "eq", value: "Smith" },
        [yearKey]: { op: "range", gte: 2020, lt: 2024 },
      },
    });
    assert.deepEqual(clauses.whereClauses, [
      'metadata ->> $1 IN ($2)',
      'metadata -> $3 = $4::jsonb',
      "(CASE WHEN jsonb_typeof(metadata -> $5) = 'number' THEN (metadata ->> $5)::numeric END) >= $6",
      "(CASE WHEN jsonb_typeof(metadata -> $5) = 'number' THEN (metadata ->> $5)::numeric END) < $7",
    ]);
    assert.deepEqual(clauses.parameters, ["sourcePath", "/data/a.txt", authorKey, '"Smith"', yearKey, 2020, 2024]);
    assert.equal(clauses.paramCount, 7);
    // `in` compares JSON values too, and the placeholders keep counting from the offset the caller passes.
    const list = pgvectorSearchFilterClauses("metadata", { metadata: { [authorKey]: { op: "in", values: ["Smith", 2022, true] } } }, 2);
    assert.deepEqual(list.whereClauses, ['metadata -> $3 = ANY(ARRAY[$4::jsonb, $5::jsonb, $6::jsonb]::jsonb[])']);
    assert.deepEqual(list.parameters, [authorKey, '"Smith"', "2022", "true"]);
    // The negations are absent-or-different in SQL too: `IS DISTINCT FROM` reads a missing key as different, and
    // `nin` writes the absent half out because `NOT (NULL = ANY …)` would stay NULL and exclude the chunk.
    const negations = pgvectorSearchFilterClauses("metadata", {
      metadata: { [authorKey]: { op: "ne", value: "draft" }, [yearKey]: { op: "nin", values: [2020, 2021] } },
    });
    assert.deepEqual(negations.whereClauses, [
      "metadata -> $1 IS DISTINCT FROM $2::jsonb",
      "((metadata -> $3 IS NULL) OR NOT (metadata -> $3 = ANY(ARRAY[$4::jsonb, $5::jsonb]::jsonb[])))",
    ]);
    assert.deepEqual(negations.parameters, [authorKey, '"draft"', yearKey, "2020", "2021"]);
    // A filter that is none of these is an error, not empty clauses (which a delete would read as "every row").
    assert.throws(() => pgvectorSearchFilterClauses("metadata", { notIn: ["x"] } as never), /holds "sourcePath" and "metadata" only/);
  });

  it("pgvector: the store searches with those clauses, not with LangChain's builder", () => {
    // The store installs the builder over the one LangChain's search calls; this pins that wiring, with no database
    // (the constructor only keeps the pool, and `skipInitializationCheck` means nothing is opened).
    const store = new RagstationPgVectorStore({ embedQuery: async () => [], embedDocuments: async () => [] } as never, {
      collectionName: "rag_default_c1",
      state: { pool: {} as never, describe: async () => { throw new Error("not called"); }, fixDimensions: async () => { throw new Error("not called"); }, forget: () => {} },
    });
    const clauses = (store as unknown as { buildFilterClauses(filter: unknown, paramOffset?: number): { whereClauses: string[]; parameters: unknown[] } })
      .buildFilterClauses({ sourcePath: { in: ["/data/a.txt"] }, metadata: { [yearKey]: { op: "range", gte: 2020 } } });
    assert.deepEqual(clauses.whereClauses, [
      "metadata ->> $1 IN ($2)",
      "(CASE WHEN jsonb_typeof(metadata -> $3) = 'number' THEN (metadata ->> $3)::numeric END) >= $4",
    ]);
    assert.deepEqual(clauses.parameters, ["sourcePath", "/data/a.txt", yearKey, 2020]);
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

  it("Qdrant: the negations are the same shapes under `must_not`", async () => {
    const adapter = createQdrantVectorStoreAdapter(loadConfig({ RAG_VECTOR_STORE: "qdrant", RAG_QDRANT_URL: "http://qdrant.internal:6333" }));
    // A float still becomes a closed range, negated as a whole; the absent-or-different rule is Qdrant's own.
    assert.deepEqual(await adapter.searchFilter({
      collectionName: "rag_default_c1",
      metadata: { [authorKey]: { op: "ne", value: "draft" }, [yearKey]: { op: "nin", values: [2020, 1.5] } },
    }), {
      must_not: [
        { key: `metadata.${authorKey}`, match: { value: "draft" } },
        { should: [
          { key: `metadata.${yearKey}`, match: { value: 2020 } },
          { key: `metadata.${yearKey}`, range: { gte: 1.5, lte: 1.5 } },
        ] },
      ],
    });
    // Positive and negative keys beside each other: one filter, both halves.
    assert.deepEqual(await adapter.searchFilter({
      collectionName: "rag_default_c1",
      sourcePaths: files,
      metadata: { [authorKey]: { op: "ne", value: "draft" } },
    }), {
      must: [{ key: "metadata.sourcePath", match: { any: files } }],
      must_not: [{ key: `metadata.${authorKey}`, match: { value: "draft" } }],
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

