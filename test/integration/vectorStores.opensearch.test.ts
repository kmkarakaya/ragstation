import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, describe, it } from "node:test";
import { Document } from "@langchain/core/documents";
import type { EmbeddingsInterface } from "@langchain/core/embeddings";
import { config, type ResolvedConfig } from "../../src/config.js";
import {
  createOpenSearchClient,
  createOpenSearchVectorStoreAdapter,
  openSearchDocumentId,
  openSearchIndexName,
} from "../../src/vectorStores/opensearch.js";
import { canonicalDistance, CollectionNotFoundError, MetadataFilterNotSupportedError, type VectorStoreAdapter } from "../../src/vectorStores/types.js";
import { runVectorStoreConformance } from "../helpers/vectorStoreConformance.js";
import { deadPort } from "../helpers/unreachableStore.js";

// The conformance suite (test/helpers/vectorStoreConformance.ts) against a real OpenSearch. It needs one, named by
// RAG_TEST_OPENSEARCH_URL (CI starts the `opensearch` service of docker-compose.yml and sets it); without it the file
// is skipped, so `npm run test:integration` on a machine with only Chroma still passes.
const url = process.env.RAG_TEST_OPENSEARCH_URL?.trim();

describe("vectorStores.opensearch", { skip: url ? false : "RAG_TEST_OPENSEARCH_URL is not set" }, () => {
  const runtimeConfig: ResolvedConfig = { ...config, vectorStore: "opensearch", opensearchUrl: url ?? null };
  const opened: VectorStoreAdapter[] = [];
  const open = (overrides: Partial<ResolvedConfig> = {}) => {
    const adapter = createOpenSearchVectorStoreAdapter({ ...runtimeConfig, ...overrides });
    opened.push(adapter);
    return adapter;
  };
  // One adapter (one client) for every case, as the server has; each opened one is closed at the end.
  const shared = url ? open() : null;
  after(async () => {
    for (const adapter of opened) await adapter.close?.();
  });

  const dummyEmbeddings = {
    embedDocuments: async (texts: string[]) => texts.map(() => [0]),
    embedQuery: async () => [0],
  } as unknown as EmbeddingsInterface;

  runVectorStoreConformance(
    "opensearch",
    () => shared!,
    // The same adapter pointed at a port nothing listens on: the connection is refused at once.
    async () => open({ opensearchUrl: `http://127.0.0.1:${await deadPort()}` }),
  );

  it("maps physical collection and chunk ids to bounded, stable OpenSearch names", () => {
    assert.match(openSearchIndexName("rag_default_abc-1"), /^rs-rag_default_abc-1-[0-9a-f]{16}$/);
    assert.notEqual(openSearchIndexName("rag_a-b"), openSearchIndexName("rag_a_b"));
    assert.equal(openSearchIndexName("rag_a-b"), openSearchIndexName("rag_a-b"));
    const long = openSearchIndexName(`rag_default_${"x".repeat(400)}`);
    assert.ok(long.length <= 255);
    assert.match(long, /^rs-rag_default_x+.*[0-9a-f]{16}$/);
    assert.match(openSearchDocumentId("file:abc:0:12"), /^[0-9a-f]{64}$/);
    assert.equal(openSearchDocumentId("file:abc:0:12"), openSearchDocumentId("file:abc:0:12"));
    assert.notEqual(openSearchDocumentId("file:abc:0:12"), openSearchDocumentId("file:abc:0:13"));
  });

  it("gives an empty index the dimension of its first write, once, under concurrent writers", async () => {
    const adapter = shared!;
    const name = `rag_default_dims-${randomBytes(4).toString("hex")}`;
    await adapter.createCollection({ name, distanceMetric: "ip" });
    try {
      // Before the first write: an empty collection answers a search with nothing, whatever the dimension.
      assert.deepEqual(await adapter.vectorStore(name, dummyEmbeddings).similaritySearchVectorWithScore([1, 2, 3, 4], 3), []);
      // Index jobs write slices at once: the first writes of an index race to fix its dimension.
      await Promise.all(Array.from({ length: 4 }, (_unused, slice) => adapter.vectorStore(name, dummyEmbeddings).addVectors(
        [[slice + 1, 1, 0], [slice + 1, 0, 1]],
        [0, 1].map((offset) => new Document({ pageContent: `s${slice}-${offset}`, metadata: { chunkIndex: slice * 2 + offset } })),
        { ids: [`s${slice}-0`, `s${slice}-1`] },
      )));
      assert.deepEqual(await adapter.assertReadable({ name }), { count: 8 });
      const client = createOpenSearchClient(url!);
      try {
        const response = await client.indices.get({ index: openSearchIndexName(name) });
        const entry = (response.body as Record<string, any>)[openSearchIndexName(name)];
        const embedding = entry.mappings.properties.embedding;
        assert.equal(embedding.dimension, 3);
        assert.equal(embedding.method.engine, "faiss");
        assert.equal(embedding.method.space_type, "innerproduct");
      } finally {
        await client.close();
      }
      // A new adapter (a restarted server) reads the dimension from the index.
      const restarted = open();
      await assert.rejects(
        () => restarted.vectorStore(name, dummyEmbeddings).similaritySearchVectorWithScore([1, 2], 1),
        /3 dimensions, but got a 2-dimensional/,
      );
    } finally {
      await adapter.deleteCollection({ name });
    }
  });

  it("a search over-fetches more passages than OpenSearch's default ef_search returns", async () => {
    // OpenSearch's default ef_search is 100; a search asks for up to 150 (overFetchCount), so the adapter sets 200.
    const adapter = shared!;
    const name = `rag_default_ef-${randomBytes(4).toString("hex")}`;
    await adapter.createCollection({ name, distanceMetric: "l2" });
    try {
      const count = 160;
      await adapter.vectorStore(name, dummyEmbeddings).addVectors(
        Array.from({ length: count }, (_unused, index) => [Math.cos(index), Math.sin(index), index / count]),
        Array.from({ length: count }, (_unused, index) => new Document({ pageContent: `p${index}`, metadata: { chunkIndex: index } })),
        { ids: Array.from({ length: count }, (_unused, index) => `p${index}`) },
      );
      const results = await adapter.vectorStore(name, dummyEmbeddings).similaritySearchVectorWithScore([1, 0, 0], 150);
      assert.equal(results.length, 150);
    } finally {
      await adapter.deleteCollection({ name });
    }
  });

  it("lists an index larger than one page, page by page", async () => {
    const adapter = shared!;
    const name = `rag_default_reader-${randomBytes(4).toString("hex")}`;
    await adapter.createCollection({ name, distanceMetric: "l2" });
    try {
      const CHUNK_COUNT = 1_005; // one more than the reader's page size
      await adapter.vectorStore(name, dummyEmbeddings).addVectors(
        Array.from({ length: CHUNK_COUNT }, () => [0.5, 0.25]),
        Array.from({ length: CHUNK_COUNT }, (_unused, index) => new Document({
          pageContent: `text of c${index}`,
          metadata: { documentId: "doc-r", sourcePath: "/data/r.txt", chunkIndex: index },
        })),
        { ids: Array.from({ length: CHUNK_COUNT }, (_unused, index) => `c${index}`) },
      );
      const reader = adapter.openIndexReader(name);
      const listed = await reader.listChunks();
      assert.equal(listed.length, CHUNK_COUNT);
      assert.equal(new Set(listed.map((chunk) => chunk.id)).size, CHUNK_COUNT);
      assert.deepEqual(listed.find((chunk) => chunk.id === "c999")?.metadata, {
        documentId: "doc-r",
        sourcePath: "/data/r.txt",
        chunkIndex: 999,
      });
      assert.equal(await reader.count?.(), CHUNK_COUNT);
      assert.deepEqual((await reader.getChunks(["c2"])).get("c2"), { document: "text of c2", embedding: [0.5, 0.25] });
      const [neighbour] = await adapter.chunksByIndexes({ collectionName: name, chunkIndexes: [7] });
      assert.equal(neighbour?.id, "c7");
      assert.deepEqual(
        await adapter.deleteSourceChunks({ collectionName: name, sourcePath: "/data/r.txt" }),
        { chunkCount: CHUNK_COUNT, documentCount: 1 },
      );
      assert.deepEqual(await adapter.assertReadable({ name }), { count: 0 });
    } finally {
      await adapter.deleteCollection({ name });
    }
  });

  it("returns canonical inner-product distances for positive, zero and negative dot products", async () => {
    const adapter = shared!;
    const name = `rag_default_ip-signs-${randomBytes(4).toString("hex")}`;
    await adapter.createCollection({ name, distanceMetric: "ip" });
    try {
      const vectors = { positive: [2, 0], zero: [0, 0], negative: [-2, 0] };
      const query = [1, 0];
      await adapter.vectorStore(name, dummyEmbeddings).addVectors(
        Object.values(vectors),
        Object.keys(vectors).map((key) => new Document({ pageContent: key })),
        { ids: Object.keys(vectors) },
      );
      const results = await adapter.vectorStore(name, dummyEmbeddings).similaritySearchVectorWithScore(query, 3);
      assert.deepEqual(results.map(([document]) => document.id), ["positive", "zero", "negative"]);
      for (const [document, distance] of results) {
        const expected = canonicalDistance("ip", query, vectors[document.id as keyof typeof vectors]);
        assert.ok(Math.abs(distance - expected) <= 1e-5, `${document.id}: ${distance}, expected ${expected}`);
      }
    } finally {
      await adapter.deleteCollection({ name });
    }
  });

  it("deletes through the LangChain store by ids and by filter", async () => {
    const adapter = shared!;
    const name = `rag_default_store-delete-${randomBytes(4).toString("hex")}`;
    await adapter.createCollection({ name, distanceMetric: "l2" });
    try {
      const store = adapter.vectorStore(name, dummyEmbeddings);
      await store.addVectors(
        [[1], [2]],
        [
          new Document({ pageContent: "a", metadata: { sourcePath: "/data/a.txt" } }),
          new Document({ pageContent: "b", metadata: { sourcePath: "/data/b.txt" } }),
        ],
        { ids: ["a", "b"] },
      );
      await store.delete({ ids: ["a"] });
      assert.deepEqual(await adapter.assertReadable({ name }), { count: 1 });
      await store.delete({ filter: { term: { sourcePath: "/data/b.txt" } } });
      assert.deepEqual(await adapter.assertReadable({ name }), { count: 0 });
    } finally {
      await adapter.deleteCollection({ name });
    }
  });

  it("an index of the same name that is not a RAGStation collection is never read as one", async () => {
    const adapter = shared!;
    const name = `rag_default_foreign-${randomBytes(4).toString("hex")}`;
    const client = createOpenSearchClient(url!);
    try {
      await client.indices.create({ index: openSearchIndexName(name) });
      await assert.rejects(
        () => adapter.vectorStore(name, dummyEmbeddings).similaritySearchVectorWithScore([1], 1),
        (error: unknown) => !(error instanceof CollectionNotFoundError) && /is not the RAGStation collection/.test(String(error)),
      );
    } finally {
      await client.indices.delete({ index: openSearchIndexName(name) }).catch(() => {});
      await client.close();
    }
  });

  it("a version-1 index (before metadata filtering) answers the typed re-index error, and the shapes a version-2 index gets", async () => {
    const adapter = shared!;
    const client = createOpenSearchClient(url!);
    // An index as createCollection wrote it before metadata filtering existed: `_meta.ragstation` 1, metadata in
    // _source but not indexed. The file filter keeps working on it (sourcePath was always a keyword field); the
    // metadata filter is the typed error, never silence.
    const legacy = `rag_default_legacy-${randomBytes(4).toString("hex")}`;
    const legacyIndex = openSearchIndexName(legacy);
    try {
      await client.indices.create({
        index: legacyIndex,
        body: {
          settings: { index: { knn: true, number_of_shards: 1, number_of_replicas: 0 } },
          mappings: {
            _meta: { ragstation: 1, name: legacy, metric: "cosine" },
            properties: {
              content: { type: "text", index: false },
              embedding: { type: "knn_vector", dimension: 2, method: { name: "hnsw", space_type: "cosinesimil", engine: "faiss" } },
              chunkId: { type: "keyword" },
              sourcePath: { type: "keyword" },
              documentId: { type: "keyword" },
              chunkIndex: { type: "integer" },
              metadata: { type: "object", enabled: false },
            },
          },
        } as never,
      });
      // Files alone: built without reading the version (the terms clause is unchanged since version 1).
      assert.deepEqual(await adapter.searchFilter({ collectionName: legacy, sourcePaths: ["/data/a.txt"] }), {
        terms: { sourcePath: ["/data/a.txt"] },
      });
      await assert.rejects(
        () => adapter.searchFilter({ collectionName: legacy, metadata: { json_author_x: { op: "eq", value: "Smith" } } }),
        (error: unknown) => error instanceof MetadataFilterNotSupportedError,
      );
    } finally {
      await client.indices.delete({ index: legacyIndex }).catch(() => {});
    }

    // A version-2 index (what createCollection writes now): the clause shapes the knn query gets, one per operator,
    // several AND-ed under a bool's filter context.
    const name = `rag_default_shapes-${randomBytes(4).toString("hex")}`;
    await adapter.createCollection({ name, distanceMetric: "cosine" });
    try {
      const author = "json_author_0123456789";
      const year = "json_year_0123456789";
      assert.deepEqual(await adapter.searchFilter({ collectionName: name, metadata: { [author]: { op: "eq", value: "Smith" } } }), {
        term: { [`metadata.${author}`]: "Smith" },
      });
      assert.deepEqual(await adapter.searchFilter({ collectionName: name, metadata: { [author]: { op: "in", values: ["Smith", "Jones"] } } }), {
        terms: { [`metadata.${author}`]: ["Smith", "Jones"] },
      });
      assert.deepEqual(await adapter.searchFilter({ collectionName: name, metadata: { [year]: { op: "range", gte: 2020, lt: 2024 } } }), {
        range: { [`metadata.${year}`]: { gte: 2020, lt: 2024 } },
      });
      assert.deepEqual(
        await adapter.searchFilter({
          collectionName: name,
          sourcePaths: ["/data/a.txt"],
          metadata: { [author]: { op: "eq", value: "Smith" }, [year]: { op: "range", gte: 2020 } },
        }),
        {
          bool: {
            filter: [
              { terms: { sourcePath: ["/data/a.txt"] } },
              { term: { [`metadata.${author}`]: "Smith" } },
              { range: { [`metadata.${year}`]: { gte: 2020 } } },
            ],
          },
        },
      );
    } finally {
      await adapter.deleteCollection({ name }).catch(() => {});
      await client.close();
    }
  });

  it("close() closes the client; closing twice is no error", async () => {
    const adapter = open();
    await adapter.heartbeat();
    await adapter.close?.();
    await adapter.close?.();
  });
});
