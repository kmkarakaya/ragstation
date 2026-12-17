import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { Document } from "@langchain/core/documents";
import type { EmbeddingsInterface } from "@langchain/core/embeddings";
import { config, type ResolvedConfig } from "../../src/config.js";
import { createQdrantClient, createQdrantVectorStoreAdapter, pointId, qdrantCollectionName } from "../../src/vectorStores/qdrant.js";
import { runVectorStoreConformance } from "../helpers/vectorStoreConformance.js";
import { deadPort } from "../helpers/unreachableStore.js";

// The conformance suite (test/helpers/vectorStoreConformance.ts) against a real Qdrant. It needs one, named by
// RAG_TEST_QDRANT_URL (CI starts the `qdrant` service of docker-compose.yml and sets it); without it the file is
// skipped, so `npm run test:integration` on a machine with only Chroma still passes.
const url = process.env.RAG_TEST_QDRANT_URL?.trim();

describe("vectorStores.qdrant", { skip: url ? false : "RAG_TEST_QDRANT_URL is not set" }, () => {
  const runtimeConfig: ResolvedConfig = { ...config, vectorStore: "qdrant", qdrantUrl: url ?? null };
  const adapter = () => createQdrantVectorStoreAdapter(runtimeConfig);
  const dummyEmbeddings = {
    embedDocuments: async (texts: string[]) => texts.map(() => [0]),
    embedQuery: async () => [0],
  } as unknown as EmbeddingsInterface;

  runVectorStoreConformance(
    "qdrant",
    adapter,
    // The same adapter pointed at a port nothing listens on: the connection is refused at once.
    async () => createQdrantVectorStoreAdapter({ ...runtimeConfig, qdrantUrl: `http://127.0.0.1:${await deadPort()}` }),
  );

  it("maps chunk ids to stable UUID point ids and a long name to a valid collection name", () => {
    assert.match(pointId("file:abc:0:12"), /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(pointId("file:abc:0:12"), pointId("file:abc:0:12"));
    assert.notEqual(pointId("file:abc:0:12"), pointId("file:abc:0:13"));
    const long = `rag_default_${"x".repeat(400)}`;
    assert.equal(qdrantCollectionName(long).length, 255);
    assert.notEqual(qdrantCollectionName(`${long}a`), qdrantCollectionName(`${long}b`));
    assert.equal(qdrantCollectionName("rag_default_short_1"), "rag_default_short_1");
  });

  it("gives an empty collection the dimension of its first write, once, under concurrent writers", async () => {
    const store = adapter();
    const name = `rag_default_dims-${randomBytes(4).toString("hex")}`;
    await store.createCollection({ name, distanceMetric: "ip" });
    try {
      // Before the first write: an empty collection answers a search with nothing, whatever the dimension.
      assert.deepEqual(await store.vectorStore(name, dummyEmbeddings).similaritySearchVectorWithScore([1, 2, 3, 4], 3), []);
      await Promise.all(Array.from({ length: 4 }, (_unused, slice) => store.vectorStore(name, dummyEmbeddings).addVectors(
        [[slice, 1, 0], [slice, 0, 1]],
        [0, 1].map((offset) => new Document({ pageContent: `s${slice}-${offset}`, metadata: { chunkIndex: slice * 2 + offset } })),
        { ids: [`s${slice}-0`, `s${slice}-1`] },
      )));
      assert.deepEqual(await store.assertReadable({ name }), { count: 8 });
      const info = await createQdrantClient(url!).getCollection(qdrantCollectionName(name));
      assert.deepEqual(info.config.params.vectors, { size: 3, distance: "Dot" });
      assert.deepEqual(Object.keys(info.payload_schema ?? {}).sort(), ["metadata.chunkIndex", "metadata.sourcePath"]);
      // A new adapter (a restarted server) reads the dimension from the collection.
      await assert.rejects(() => adapter().vectorStore(name, dummyEmbeddings).similaritySearchVectorWithScore([1, 2], 1), /3 dimensions, but got a 2-dimensional/);
    } finally {
      await store.deleteCollection({ name });
    }
  });

  it("lists an index larger than one page and keeps the chunk id out of the metadata", async () => {
    const store = adapter();
    const name = `rag_default_reader-${randomBytes(4).toString("hex")}`;
    await store.createCollection({ name, distanceMetric: "l2" });
    try {
      const CHUNK_COUNT = 1_005; // one more than the reader's page size
      await store.vectorStore(name, dummyEmbeddings).addVectors(
        Array.from({ length: CHUNK_COUNT }, () => [0.5, 0.25]),
        Array.from({ length: CHUNK_COUNT }, (_unused, index) => new Document({
          pageContent: `text of c${index}`,
          metadata: { documentId: "doc-r", sourcePath: "/data/r.txt", chunkIndex: index },
        })),
        { ids: Array.from({ length: CHUNK_COUNT }, (_unused, index) => `c${index}`) },
      );
      const reader = store.openIndexReader(name);
      const listed = await reader.listChunks();
      assert.equal(listed.length, CHUNK_COUNT);
      assert.deepEqual(listed.find((chunk) => chunk.id === "c999")?.metadata, { documentId: "doc-r", sourcePath: "/data/r.txt", chunkIndex: 999 });
      assert.equal(await reader.count?.(), CHUNK_COUNT);
      assert.deepEqual((await reader.getChunks(["c2"])).get("c2"), { document: "text of c2", embedding: [0.5, 0.25] });
      const [neighbour] = await store.chunksByIndexes({ collectionName: name, chunkIndexes: [7] });
      assert.equal(neighbour?.id, "c7");
      assert.equal("__chunkId" in (neighbour?.metadata ?? {}), false);
    } finally {
      await store.deleteCollection({ name });
    }
  });
});
