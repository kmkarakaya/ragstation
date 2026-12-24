import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, describe, it } from "node:test";
import { Document } from "@langchain/core/documents";
import type { EmbeddingsInterface } from "@langchain/core/embeddings";
import pg from "pg";
import { config, type ResolvedConfig } from "../../src/config.js";
import { jsonMetadataKey } from "../../src/ingestion/jsonMapping.js";
import type { NormalizedMetadataFilter } from "../../src/metadataFilter.js";
import { createPgvectorVectorStoreAdapter, pgvectorTableName } from "../../src/vectorStores/pgvector.js";
import { CollectionNotFoundError, type VectorStoreAdapter } from "../../src/vectorStores/types.js";
import { runVectorStoreConformance } from "../helpers/vectorStoreConformance.js";
import { deadPort } from "../helpers/unreachableStore.js";

// The conformance suite (test/helpers/vectorStoreConformance.ts) against a real PostgreSQL with pgvector. It needs
// one, named by RAG_TEST_PGVECTOR_URL (CI starts the `pgvector` service of docker-compose.yml and sets it); without
// it the file is skipped, so `npm run test:integration` on a machine with only Chroma still passes.
const url = process.env.RAG_TEST_PGVECTOR_URL?.trim();

describe("vectorStores.pgvector", { skip: url ? false : "RAG_TEST_PGVECTOR_URL is not set" }, () => {
  const runtimeConfig: ResolvedConfig = { ...config, vectorStore: "pgvector", pgvectorUrl: url ?? null };
  const opened: VectorStoreAdapter[] = [];
  const open = (overrides: Partial<ResolvedConfig> = {}) => {
    const adapter = createPgvectorVectorStoreAdapter({ ...runtimeConfig, ...overrides });
    opened.push(adapter);
    return adapter;
  };
  // One adapter (one pool) for every case, as the server has; each opened one is closed at the end.
  const shared = url ? open() : null;
  after(async () => {
    for (const adapter of opened) await adapter.close?.();
  });

  const dummyEmbeddings = {
    embedDocuments: async (texts: string[]) => texts.map(() => [0]),
    embedQuery: async () => [0],
  } as unknown as EmbeddingsInterface;

  runVectorStoreConformance(
    "pgvector",
    () => shared!,
    // The same adapter pointed at a port nothing listens on: the connection is refused at once.
    async () => open({ pgvectorUrl: `postgres://ragstation:ragstation@127.0.0.1:${await deadPort()}/ragstation` }),
  );

  it("maps a long physical collection name to a table name PostgreSQL accepts, one per name", async () => {
    const long = `rag_default_${"x".repeat(300)}-${randomBytes(4).toString("hex")}`;
    const table = pgvectorTableName(long);
    assert.ok(table.length <= 63, `${table} is longer than 63 characters`);
    assert.match(table, /^[a-z_][a-z0-9_]*$/);
    // Names that differ only in characters the mapping replaces still get their own table.
    assert.notEqual(pgvectorTableName("rag_default_a-b_1"), pgvectorTableName("rag_default_a_b_1"));

    const adapter = shared!;
    await adapter.createCollection({ name: long, distanceMetric: "cosine" });
    try {
      await adapter.vectorStore(long, dummyEmbeddings).addVectors(
        [[1, 0]],
        [new Document({ pageContent: "long name", metadata: { chunkIndex: 0 } })],
        { ids: ["long-1"] },
      );
      assert.deepEqual(await adapter.assertReadable({ name: long }), { count: 1 });
    } finally {
      await adapter.deleteCollection({ name: long });
    }
  });

  it("fixes the dimension at the first write, under concurrent writers, with an HNSW index for the metric", async () => {
    const adapter = shared!;
    const name = `rag_default_dims-${randomBytes(4).toString("hex")}`;
    await adapter.createCollection({ name, distanceMetric: "ip" });
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      const store = adapter.vectorStore(name, dummyEmbeddings);
      // Index jobs write slices at once: the first writes of a table race to fix its dimension.
      await Promise.all(Array.from({ length: 4 }, (_unused, slice) => store.addVectors(
        [[slice, 1, 0], [slice, 0, 1]],
        [0, 1].map((offset) => new Document({ pageContent: `s${slice}-${offset}`, metadata: { chunkIndex: slice * 2 + offset } })),
        { ids: [`s${slice}-0`, `s${slice}-1`] },
      )));
      assert.deepEqual(await adapter.assertReadable({ name }), { count: 8 });
      const table = pgvectorTableName(name);
      const { rows: columns } = await client.query(
        "SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = 'embedding'",
        [table],
      );
      assert.equal(columns[0]?.type, "vector(3)");
      const { rows: indexes } = await client.query("SELECT indexdef FROM pg_indexes WHERE tablename = $1", [table]);
      assert.equal(indexes.filter((index) => /USING hnsw \(embedding vector_ip_ops\)/.test(index.indexdef)).length, 1);
    } finally {
      await client.end();
      await adapter.deleteCollection({ name });
    }
  });

  it("a metadata condition compares the value as its type: a number never matches its text, and text never breaks a range", async () => {
    // The two things LangChain's own filter builder gets wrong here (see pgvectorSearchFilterClauses): the text of a
    // number is not the number, and a numeric bound must not be cast onto a chunk that holds text under the key.
    const adapter = shared!;
    const name = `rag_default_meta-${randomBytes(4).toString("hex")}`;
    const year = jsonMetadataKey("year");
    await adapter.createCollection({ name, distanceMetric: "l2" });
    try {
      await adapter.vectorStore(name, dummyEmbeddings).addVectors(
        [[1, 0, 0], [0.9, 0.1, 0], [0.5, 0.866, 0]],
        [
          new Document({ id: "number", pageContent: "a", metadata: { sourcePath: "/data/a.txt", chunkIndex: 0, [year]: 2022 } }),
          new Document({ id: "text", pageContent: "b", metadata: { sourcePath: "/data/a.txt", chunkIndex: 1, [year]: "2022" } }),
          new Document({ id: "other", pageContent: "c", metadata: { sourcePath: "/data/a.txt", chunkIndex: 2, [year]: 2021 } }),
        ],
        { ids: ["number", "text", "other"] },
      );
      const search = async (metadata: NormalizedMetadataFilter) => {
        const filter = await adapter.searchFilter({ collectionName: name, metadata });
        const results = await adapter.vectorStore(name, dummyEmbeddings).similaritySearchVectorWithScore([1, 1, 0], 10, filter);
        return results.map(([document]) => document.id).sort();
      };
      // The number matches the number and not the text that reads alike, and the other way round.
      assert.deepEqual(await search({ [year]: { op: "eq", value: 2022 } }), ["number"]);
      assert.deepEqual(await search({ [year]: { op: "eq", value: "2022" } }), ["text"]);
      // The range walks past the chunk whose field is text instead of failing the whole search on it.
      assert.deepEqual(await search({ [year]: { op: "range", gte: 2020, lt: 2024 } }), ["number", "other"]);
    } finally {
      await adapter.deleteCollection({ name });
    }
  });

  it("a search over-fetches more passages than pgvector's default HNSW scan returns", async () => {
    // hnsw.ef_search defaults to 40; a search asks for up to 150 (overFetchCount), so the adapter raises it.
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

  it("lists an index larger than one page, page by page, and stores no NUL in text or metadata", async () => {
    const adapter = shared!;
    const name = `rag_default_reader-${randomBytes(4).toString("hex")}`;
    await adapter.createCollection({ name, distanceMetric: "l2" });
    try {
      const CHUNK_COUNT = 1_005; // one more than the reader's page size
      await adapter.vectorStore(name, dummyEmbeddings).addVectors(
        Array.from({ length: CHUNK_COUNT }, () => [0.5, 0.25]),
        Array.from({ length: CHUNK_COUNT }, (_unused, index) => new Document({
          pageContent: `text\u0000 of c${index}`,
          metadata: { documentId: "doc-r", sourcePath: "/data/r.txt", chunkIndex: index, section: "a\u0000b" },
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
        section: "ab",
      });
      assert.equal(await reader.count?.(), CHUNK_COUNT);
      assert.deepEqual((await reader.getChunks(["c2"])).get("c2"), { document: "text of c2", embedding: [0.5, 0.25] });
    } finally {
      await adapter.deleteCollection({ name });
    }
  });

  it("a table of the same name that is not a RAGStation collection is never read as one", async () => {
    const adapter = shared!;
    const name = `rag_default_foreign-${randomBytes(4).toString("hex")}`;
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await client.query(`CREATE TABLE ${pgvectorTableName(name)} (id text PRIMARY KEY)`);
      await assert.rejects(
        () => adapter.vectorStore(name, dummyEmbeddings).similaritySearchVectorWithScore([1], 1),
        (error: unknown) => !(error instanceof CollectionNotFoundError) && /does not hold the physical collection/.test(String(error)),
      );
    } finally {
      await client.query(`DROP TABLE IF EXISTS ${pgvectorTableName(name)}`);
      await client.end();
    }
  });

  it("close() ends the pool; closing twice is no error", async () => {
    const adapter = createPgvectorVectorStoreAdapter(runtimeConfig);
    await adapter.heartbeat();
    await adapter.close?.();
    await adapter.close?.();
  });
});
