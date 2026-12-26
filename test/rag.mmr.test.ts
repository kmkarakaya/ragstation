import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { config } from "../src/config.js";
import { BuiltinEmbeddings } from "../src/embeddings/builtin.js";
import { fakeVectorStoreAdapter } from "./helpers/fakeVectorStore.js";
import { retrieveSources } from "../src/rag.js";
import { DEFAULT_RERANK_CANDIDATES } from "../src/reranking/models.js";

// The query embedding is stubbed: these tests never download the built-in model. It points along x, like the
// cluster of near-copy passages below.
mock.method(BuiltinEmbeddings.prototype, "embedQuery", async () => [1, 0, 0]);
const EMBEDDING = { embeddingProvider: "builtin" as const, embeddingModel: "onnx-community/embeddinggemma-2-ONNX" };

const runtimeConfig = { ...config, retrievalDistanceThreshold: 2, retrievalK: 2 };

/**
 * Six passages: a, b, c are near-copies in one cluster by the query; diverse points away from it; small is the
 * cluster's farthest member. Ids and vectors as the store rows would carry them.
 */
const PASSAGES: Array<{ id: string; vector: number[] }> = [
  { id: "a", vector: [0.9, 0.1, 0] },
  { id: "b", vector: [0.89, 0.11, 0.01] },
  { id: "c", vector: [0.88, 0.12, 0.02] },
  { id: "diverse", vector: [0.75, -0.6, 0.2] },
  { id: "small", vector: [0.7, 0.15, 0] },
  { id: "far", vector: [0, 0, 1] },
];

const docOf = (id: string, chunkIndex = 0) => ({
  metadata: { documentId: `doc-${id}`, chunkIndex, sourcePath: `data/${id}.md` },
  pageContent: `text ${id}`,
});

/** The passages in vector order (a closest, far farthest), with increasing distances. */
function vectorOrder() {
  return PASSAGES.map((passage, index) => [docOf(passage.id), 0.1 * (index + 1)]) as any;
}

function storedVectors() {
  return Object.fromEntries(PASSAGES.map((passage) => [`doc-${passage.id}:0`, passage.vector]));
}

describe("retrieveSources with MMR diversity", () => {
  it("re-picks the over-fetched candidates: near-copies of the best passage make room for diverse ones", async () => {
    const vectorStoreAdapter = fakeVectorStoreAdapter({
      count: PASSAGES.length,
      search: () => vectorOrder(),
      storedVectors: storedVectors(),
    });
    const result = await retrieveSources("q", {
      collectionName: "mmr-collection", ...EMBEDDING,
      runtimeConfig,
      mmr: {},
      vectorStoreAdapter,
    });
    assert.equal(result.sources.length, 2, "retrievalK passages");
    assert.equal(result.sources[0]!.content, "text a", "the query's closest passage still leads");
    assert.equal(result.sources[1]!.content, "text diverse", "the near-copies b/c are skipped for the diverse passage");
    assert.deepEqual(
      { applied: result.mmr?.applied, lambda: result.mmr?.lambda, candidates: result.mmr?.candidates, selected: result.mmr?.selected },
      { applied: true, lambda: 0.5, candidates: PASSAGES.length, selected: 2 },
    );
    assert.equal(typeof result.timings?.mmrMs, "number", "the re-picking is timed");
  });

  it("without MMR the same search keeps the vector order (near-copies first)", async () => {
    const vectorStoreAdapter = fakeVectorStoreAdapter({
      count: PASSAGES.length,
      search: () => vectorOrder(),
      storedVectors: storedVectors(),
    });
    const result = await retrieveSources("q", {
      collectionName: "mmr-collection", ...EMBEDDING,
      runtimeConfig,
      vectorStoreAdapter,
    });
    assert.deepEqual(result.sources.map((source) => source.content), ["text a", "text b"]);
    assert.equal(result.mmr, undefined, "no MMR block without the setting");
    assert.equal(result.timings?.mmrMs, undefined);
  });

  it("a lambda of 1 keeps the vector order (pure relevance)", async () => {
    const vectorStoreAdapter = fakeVectorStoreAdapter({
      count: PASSAGES.length,
      search: () => vectorOrder(),
      storedVectors: storedVectors(),
    });
    const result = await retrieveSources("q", {
      collectionName: "mmr-collection", ...EMBEDDING,
      runtimeConfig,
      mmr: { lambda: 1 },
      vectorStoreAdapter,
    });
    assert.deepEqual(result.sources.map((source) => source.content), ["text a", "text b"]);
    assert.equal(result.mmr?.lambda, 1);
  });

  it("a broken vector read never fails the search: vector order, mmr.applied false with the reason", async () => {
    const vectorStoreAdapter = fakeVectorStoreAdapter({
      count: PASSAGES.length,
      search: () => vectorOrder(),
      storedVectorsError: new Error("store read broke"),
    });
    const result = await retrieveSources("q", {
      collectionName: "mmr-collection", ...EMBEDDING,
      runtimeConfig,
      mmr: {},
      vectorStoreAdapter,
    });
    assert.deepEqual(result.sources.map((source) => source.content), ["text a", "text b"], "over-fetched order kept");
    assert.equal(result.mmr?.applied, false);
    assert.equal(result.mmr?.reason, "failed");
  });

  it("with a reranker, MMR picks the pool it scores (its candidate count of varied passages)", async () => {
    const vectorStoreAdapter = fakeVectorStoreAdapter({
      count: PASSAGES.length,
      search: () => vectorOrder(),
      storedVectors: storedVectors(),
    });
    const scoredTexts: string[][] = [];
    const result = await retrieveSources("q", {
      collectionName: "mmr-collection", ...EMBEDDING,
      runtimeConfig,
      mmr: {},
      rerank: { model: "fake-reranker" },
      rerankRunner: async ({ texts }) => {
        scoredTexts.push(texts);
        return { applied: true as const, scores: texts.map(() => 0.5) };
      },
      vectorStoreAdapter,
    });
    assert.equal(result.mmr?.selected, DEFAULT_RERANK_CANDIDATES > PASSAGES.length ? PASSAGES.length : DEFAULT_RERANK_CANDIDATES);
    const scored = scoredTexts[0]!;
    assert.equal(scored[0], "text a", "the closest leads the pool");
    assert.ok(scored.includes("text diverse"), "the pool the reranker scores is the varied one");
    assert.equal(result.rerank?.candidates, scored.length, "the reranker scored the MMR picks");
  });

  it("a passage whose vector the store did not answer is appended after the picks, not lost", async () => {
    // Only a and diverse have a readable vector: MMR picks the two of them, and the vectorless rest fills
    // after the picks in its own order — so b, the best of them, is the third passage.
    const vectors = Object.fromEntries(Object.entries(storedVectors()).filter(([id]) => id === "doc-a:0" || id === "doc-diverse:0"));
    const vectorStoreAdapter = fakeVectorStoreAdapter({
      count: PASSAGES.length,
      search: () => vectorOrder(),
      storedVectors: vectors,
    });
    const result = await retrieveSources("q", {
      collectionName: "mmr-collection", ...EMBEDDING,
      runtimeConfig: { ...runtimeConfig, retrievalK: 3 },
      mmr: {},
      vectorStoreAdapter,
    });
    assert.equal(result.sources[0]!.content, "text a");
    assert.equal(result.sources[1]!.content, "text diverse");
    assert.equal(result.sources[2]!.content, "text b", "the vectorless passage fills after the picks");
    assert.equal(result.sources.length, 3);
  });
});
