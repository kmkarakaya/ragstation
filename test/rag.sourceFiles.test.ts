import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { config } from "../src/config.js";
import { BuiltinEmbeddings } from "../src/embeddings/builtin.js";
import { fakeVectorStoreAdapter } from "./helpers/fakeVectorStore.js";
import { retrieveSources } from "../src/rag.js";

// Query embedding is stubbed: these tests never download the built-in model.
mock.method(BuiltinEmbeddings.prototype, "embedQuery", async () => [0.1, 0.2, 0.3]);
const EMBEDDING = { embeddingProvider: "builtin" as const, embeddingModel: "onnx-community/embeddinggemma-2-ONNX" };

describe("a retrieval limited to given documents", () => {
  it("sends the adapter's file filter into the vector store's search", async () => {
    const vectorStoreAdapter = fakeVectorStoreAdapter({ count: 2, search: [] });
    await retrieveSources("what is the leave policy?", {
      collectionName: "rag_default_c1",
      ...EMBEDDING,
      runtimeConfig: config,
      vectorStoreAdapter,
      sourcePaths: ["/app/data/collections/c1/contract.pdf", "/app/data/collections/c1/hr/izin raporu 2026.pdf"],
    });

    assert.deepEqual(vectorStoreAdapter.sourcePathFilterCalls, ["rag_default_c1"], "the filter came from the adapter");
    assert.deepEqual(vectorStoreAdapter.searchCalls[0]!.filter, {
      sourcePath: { $in: ["/app/data/collections/c1/contract.pdf", "/app/data/collections/c1/hr/izin raporu 2026.pdf"] },
    }, "the filter went into the search, so the database applies it before the top-k");
  });

  it("searches the whole collection when no file is named", async () => {
    const vectorStoreAdapter = fakeVectorStoreAdapter({ count: 2, search: [] });
    await retrieveSources("an ordinary question", {
      collectionName: "rag_default_c1",
      ...EMBEDDING,
      runtimeConfig: config,
      vectorStoreAdapter,
    });
    assert.deepEqual(vectorStoreAdapter.sourcePathFilterCalls, []);
    assert.equal(vectorStoreAdapter.searchCalls[0]!.filter, undefined);
  });
});