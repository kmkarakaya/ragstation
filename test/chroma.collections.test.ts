import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ChromaClientError, ChromaConnectionError, ChromaNotFoundError, ChromaServerError, ChromaUniqueError } from "chromadb";
import {
  assertChromaCollectionReadable,
  createPhysicalChromaCollection,
  deleteSourceChunks,
  distanceMetricOf,
} from "../src/collections/chromaCollections.js";
import { config } from "../src/config.js";
import { RagQueryError } from "../src/rag.js";
import { chromaClientArgs, chromaCreateCollectionRequest, ChromaVectorStore, toChromaVectorStoreError } from "../src/vectorstores/chroma.js";
import { isVectorStoreError } from "../src/vectorstores/errors.js";
import { createMemoryVectorStore } from "../src/vectorstores/memory.js";

const NAME = "rag_default_test-collection-abcdef1234_20260604t120000_001z";

describe("physical collections over the vector store", () => {
  it("creates the index with the selected metric, which wins over the stored configuration's space", async () => {
    const store = createMemoryVectorStore();
    await createPhysicalChromaCollection({
      name: NAME,
      distanceMetric: "cosine",
      chromaConfiguration: { hnsw: { space: "l2", ef_construction: 128 } },
      runtimeConfig: config,
      store,
    });
    assert.equal(store.indexes.get(NAME)?.metric, "cosine");
  });

  it("rejects invalid physical collection names before calling the store", async () => {
    const store = createMemoryVectorStore();
    await assert.rejects(
      createPhysicalChromaCollection({ name: "ab", distanceMetric: "l2", runtimeConfig: config, store }),
      /invalid/i,
    );
    assert.equal(store.indexes.size, 0);
  });

  it("deletes a file's chunks and counts the chunks and documents removed", async () => {
    const store = createMemoryVectorStore();
    await store.createIndex({ name: NAME, metric: "l2" });
    await store.upsert(NAME, [
      { id: "d1:0", text: "a", vector: [1, 0], metadata: { documentId: "d1", sourcePath: "/x/a.pdf" } },
      { id: "d2:0", text: "b", vector: [0, 1], metadata: { documentId: "d2", sourcePath: "/x/a.pdf" } },
      { id: "d3:0", text: "c", vector: [1, 1], metadata: { documentId: "d3", sourcePath: "/x/b.md" } },
    ]);
    assert.deepEqual(
      await deleteSourceChunks({ name: NAME, sourcePath: "/x/a.pdf", runtimeConfig: config, store }),
      { chunkCount: 2, documentCount: 2 },
    );
    assert.equal(await store.count(NAME), 1);
  });

  it("reads the metric of a stored configuration", () => {
    assert.equal(distanceMetricOf({ hnsw: { space: "ip" } }), "ip");
    assert.equal(distanceMetricOf({ hnsw: { space: "dot" } }), null);
    assert.equal(distanceMetricOf({}), null);
  });
});

describe("Chroma adapter", () => {
  it("creates collections without an embedding function and with the metric as hnsw space", () => {
    assert.deepEqual(chromaCreateCollectionRequest({ name: NAME, metric: "ip", dimensions: 768 }), {
      name: NAME,
      embeddingFunction: null,
      configuration: { hnsw: { space: "ip" } },
    });
  });

  it("reads host, port and TLS from the URL", () => {
    assert.deepEqual(chromaClientArgs("http://chroma:8000"), { host: "chroma", port: 8000, ssl: false });
    assert.deepEqual(chromaClientArgs("https://chroma.example.com"), { host: "chroma.example.com", port: 443, ssl: true });
  });

  it("reports a stopped Chroma as unreachable, and its readability check as a 503", async () => {
    const store = new ChromaVectorStore({ url: "http://127.0.0.1:1" });
    await assert.rejects(store.ping(), (error) => isVectorStoreError(error, "unreachable"));
    await assert.rejects(store.count(NAME), (error) => isVectorStoreError(error, "unreachable"));
    await assert.rejects(
      assertChromaCollectionReadable({ name: NAME, runtimeConfig: config, store }),
      (error) => error instanceof RagQueryError && error.statusCode === 503 && error.code === "MODEL_BACKPRESSURE",
    );
  });

  it("translates client errors into typed vector store errors", () => {
    const context = { storeId: "chroma", url: "http://localhost:8000", index: NAME };
    const kind = (error: unknown) => toChromaVectorStoreError(error, context).kind;
    // chromadb 3.x reports a stopped server like this; it used to match no check and became a 500.
    assert.equal(kind(new ChromaConnectionError("Failed to connect to chromadb. Make sure your server is running and try again.")), "unreachable");
    assert.equal(kind(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })), "unreachable");
    assert.equal(kind(new ChromaServerError("503: Service Unavailable")), "unreachable");
    assert.equal(kind(new ChromaNotFoundError("The requested resource could not be found")), "not_found");
    assert.equal(kind(new ChromaClientError("Bad request to Chroma with status: Collection [x] does not exist.")), "not_found");
    assert.equal(kind(new ChromaUniqueError("The resource already exists")), "already_exists");
    assert.equal(kind(new ChromaClientError("Bad request to Chroma with status: Invalid collection name")), "invalid_request");
    assert.equal(kind(new ChromaServerError("500: boom")), "unknown");
    const mismatch = toChromaVectorStoreError(
      new ChromaClientError("Bad request to Chroma with status: Collection expecting embedding with dimension of 768, got 1024"),
      context,
    );
    assert.equal(mismatch.kind, "dimension_mismatch");
    assert.equal(mismatch.details.expectedDimensions, 768);
    assert.equal(mismatch.details.gotDimensions, 1024);
    // A digit run in a name is never read as "not found".
    assert.equal(kind(new Error("Timeout deleting kmk_20261121t140412_404a")), "unknown");
  });
});
