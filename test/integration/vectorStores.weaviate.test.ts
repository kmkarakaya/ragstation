import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { Document } from "@langchain/core/documents";
import type { EmbeddingsInterface } from "@langchain/core/embeddings";
import { config, type ResolvedConfig } from "../../src/config.js";
import { createWeaviateVectorStoreAdapter, weaviateCollectionName } from "../../src/vectorStores/weaviate.js";
import { runVectorStoreConformance } from "../helpers/vectorStoreConformance.js";
import { deadPort } from "../helpers/unreachableStore.js";

// The conformance suite (test/helpers/vectorStoreConformance.ts) against a real Weaviate. It needs one, named by
// RAG_TEST_WEAVIATE_URL (and RAG_TEST_WEAVIATE_GRPC_URL when gRPC is not on port 50051 of the same host; CI starts
// the `weaviate` service of docker-compose.yml and sets them); without it the file is skipped, so
// `npm run test:integration` on a machine with only Chroma still passes.
const url = process.env.RAG_TEST_WEAVIATE_URL?.trim();
const grpcUrl = process.env.RAG_TEST_WEAVIATE_GRPC_URL?.trim() || (url ? `${new URL(url).protocol}//${new URL(url).hostname}:50051` : null);

describe("vectorStores.weaviate", { skip: url ? false : "RAG_TEST_WEAVIATE_URL is not set" }, () => {
  const runtimeConfig: ResolvedConfig = { ...config, vectorStore: "weaviate", weaviateUrl: url ?? null, weaviateGrpcUrl: grpcUrl };
  const adapter = () => createWeaviateVectorStoreAdapter(runtimeConfig);
  const dummyEmbeddings = {
    embedDocuments: async (texts: string[]) => texts.map(() => [0]),
    embedQuery: async () => [0],
  } as unknown as EmbeddingsInterface;

  runVectorStoreConformance(
    "weaviate",
    adapter,
    // The same adapter pointed at ports nothing listens on: the connections are refused at once.
    async () => createWeaviateVectorStoreAdapter({
      ...runtimeConfig,
      weaviateUrl: `http://127.0.0.1:${await deadPort()}`,
      weaviateGrpcUrl: `http://127.0.0.1:${await deadPort()}`,
    }),
  );

  it("maps a physical collection name to a valid, distinct Weaviate name", () => {
    assert.match(weaviateCollectionName("rag_default_abc-1"), /^Rs_rag_default_abc_1_[0-9a-f]{12}$/);
    assert.notEqual(weaviateCollectionName("rag_a-b"), weaviateCollectionName("rag_a_b"));
    const long = weaviateCollectionName(`rag_default_${"x".repeat(400)}`);
    assert.ok(long.length <= 200);
    assert.match(long, /^[A-Z][_0-9A-Za-z]*$/);
  });

  it("does not let a write create a collection that is gone, and keeps the dimension of the first write", async () => {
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
      // A new adapter (a restarted server) reads the dimension from the collection.
      const restarted = adapter();
      await assert.rejects(() => restarted.vectorStore(name, dummyEmbeddings).similaritySearchVectorWithScore([1, 2], 1), /3 dimensions, but got a 2-dimensional/);
      await restarted.close?.();
    } finally {
      await store.deleteCollection({ name });
    }
    await assert.rejects(
      () => store.vectorStore(name, dummyEmbeddings).addVectors([[1, 0, 0]], [new Document({ pageContent: "late", metadata: {} })], { ids: ["late"] }),
      { name: "CollectionNotFoundError" },
    );
    await assert.rejects(() => store.assertReadable({ name }), { name: "CollectionNotFoundError" });
    await store.close?.();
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
      assert.equal("chunkId" in (neighbour?.metadata ?? {}), false);
      assert.deepEqual(
        await store.deleteSourceChunks({ collectionName: name, sourcePath: "/data/r.txt" }),
        { chunkCount: CHUNK_COUNT, documentCount: 1 },
      );
      assert.deepEqual(await store.assertReadable({ name }), { count: 0 });
    } finally {
      await store.deleteCollection({ name });
      await store.close?.();
    }
  });
});
