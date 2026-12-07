import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { QdrantClient } from "@qdrant/js-client-rest";
import { isVectorStoreError } from "../../src/vectorstores/errors.js";
import { createQdrantVectorStore } from "../../src/vectorstores/qdrant.js";
import { chunkIdToUuid } from "../../src/vectorstores/shared.js";
import { describeVectorStoreConformance } from "../helpers/vectorStoreConformance.js";

/**
 * The vector store contract against a real Qdrant (opt-in, like the other database containers):
 *   docker run -d --name rs-test-qdrant -p 16333:6333 qdrant/qdrant:v1.20.2
 *   RAG_TEST_QDRANT_URL=http://localhost:16333 npm run test:integration
 * RAG_TEST_QDRANT_API_KEY is sent when the server requires a key.
 */
const url = process.env.RAG_TEST_QDRANT_URL ?? "";
const apiKey = process.env.RAG_TEST_QDRANT_API_KEY || undefined;
const skip = !url && "set RAG_TEST_QDRANT_URL (e.g. http://localhost:6333) to run against a Qdrant server";

describeVectorStoreConformance("qdrant", () => createQdrantVectorStore({ url, apiKey }), {
  skip,
  makeUnreachable: () => createQdrantVectorStore({ url: "http://127.0.0.1:1" }),
});

describe("qdrant adapter", () => {
  it("keeps the original chunk id in the payload and indexes metadata.sourcePath", { skip }, async () => {
    const store = createQdrantVectorStore({ url, apiKey });
    const name = `rag_default_qdrant-0a1b2c3d4e_${process.hrtime.bigint().toString(36)}_layout`;
    const chunkId = "file:3fa9c2b1d4e5:0:1";
    await store.createIndex({ name, metric: "cosine", dimensions: 2 });
    try {
      await store.upsert(name, [{ id: chunkId, text: "t", vector: [1, 0], metadata: { sourcePath: "/a.md" } }]);
      const client = new QdrantClient({ url, apiKey, checkCompatibility: false });
      const [point] = await client.retrieve(name, { ids: [chunkIdToUuid(chunkId)], with_payload: true });
      assert.equal(point?.payload?.chunkId, chunkId);
      const info = await client.getCollection(name);
      assert.equal(info.payload_schema["metadata.sourcePath"]?.data_type, "keyword");
    } finally {
      await store.dropIndex(name);
    }
  });

  it("reports a server that cannot be reached as unreachable", async () => {
    const store = createQdrantVectorStore({ url: "http://127.0.0.1:1" });
    await assert.rejects(store.ping({ timeoutMs: 5000 }), (error: unknown) => isVectorStoreError(error, "unreachable"));
  });
});
