import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { config } from "../src/config.js";
import { BuiltinEmbeddings } from "../src/embeddings/builtin.js";
import { Document } from "@langchain/core/documents";
import { SqliteKeywordIndex } from "../src/keywordIndex/index.js";
import { fakeVectorStoreAdapter } from "./helpers/fakeVectorStore.js";
import { retrieveSources, type KeywordChunkFetcher } from "../src/rag.js";

/** The three files of the keyword index, by the chunk id prefix the fake fetcher uses. */
const SOURCE_PATHS: Record<string, string> = {
  a: "/app/data/collections/c1/a.txt",
  b: "/app/data/collections/c1/b.txt",
  c: "/app/data/collections/c1/hr/izin raporu.txt",
};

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

  it("limits the keyword half of a hybrid search to the same files", async () => {
    // The keyword index holds a chunk of each file, all three matching the question; only the named file's chunk
    // may come back, so the fused list is the vector hits plus that one.
    const index = new SqliteKeywordIndex(":memory:");
    index.addChunks("rag_default_c1", [
      { id: "a:0", sourcePath: "/app/data/collections/c1/a.txt", title: "", text: "the ZX77 spare part" },
      { id: "b:0", sourcePath: "/app/data/collections/c1/b.txt", title: "", text: "the ZX77 spare part too" },
      { id: "c:0", sourcePath: "/app/data/collections/c1/hr/izin raporu.txt", title: "", text: "ZX77 once more" },
    ]);
    const vectorStoreAdapter = fakeVectorStoreAdapter({ count: 1, search: [] });
    const fetchKeywordChunks: KeywordChunkFetcher = async (input) => input.ids.map((id) => new Document({
      id,
      pageContent: `chunk ${id}`,
      metadata: { documentId: id.split(":")[0], chunkIndex: 0, sourcePath: SOURCE_PATHS[id.split(":")[0]!]!, __distance: 0.2 },
    }));

    const result = await retrieveSources("ZX77", {
      collectionName: "rag_default_c1",
      ...EMBEDDING,
      runtimeConfig: { ...config, retrievalDistanceThreshold: 1.2 },
      vectorStoreAdapter,
      hybrid: { weight: 5 },
      keywordIndex: index,
      fetchKeywordChunks,
      sourcePaths: ["/app/data/collections/c1/a.txt", "/app/data/collections/c1/hr/izin raporu.txt"],
    });
    assert.deepEqual(result.sources.map((source) => source.documentId).sort(), ["a", "c"], "no chunk of the unnamed file");
    assert.equal(result.keyword?.applied, true);
    assert.equal(result.keyword?.matches, 2);
    index.close();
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