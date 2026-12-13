import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { config } from "../src/config.js";
import { BuiltinEmbeddings } from "../src/embeddings/builtin.js";
import {
  BuiltinReranker,
  clearRerankModels,
  rerankTexts,
  type LoadedRerankModel,
  type RerankModelLoader,
  type RerankRequest,
  type RerankRunner,
} from "../src/reranking/builtinReranker.js";
import { DEFAULT_BUILTIN_RERANK_MODEL } from "../src/reranking/models.js";
import { overFetchCount, retrieveSources } from "../src/rag.js";
import { fakeVectorStoreAdapter } from "./helpers/fakeVectorStore.js";

mock.method(BuiltinEmbeddings.prototype, "embedQuery", async () => [0.1, 0.2, 0.3]);
const EMBEDDING = { embeddingProvider: "builtin" as const, embeddingModel: "onnx-community/embeddinggemma-2-ONNX" };

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

let cacheDir: string;
beforeEach(() => { cacheDir = mkdtempSync(path.join(tmpdir(), "rerank-test-")); });
afterEach(() => {
  clearRerankModels();
  rmSync(cacheDir, { recursive: true, force: true });
});

const lengthScorer: LoadedRerankModel = { score: async (_query, texts) => texts.map((text) => text.length / 100) };
const readyLoader: RerankModelLoader = async () => lengthScorer;
const hangingLoader: RerankModelLoader = async () => ({ score: () => new Promise<number[]>(() => {}) });

function request(overrides: Partial<RerankRequest> = {}): RerankRequest {
  return {
    model: DEFAULT_BUILTIN_RERANK_MODEL,
    query: "q",
    texts: ["a", "abcd", "ab"],
    cacheDir,
    queueTimeoutMs: 1000,
    timeoutMs: 1000,
    loader: readyLoader,
    ...overrides,
  };
}

describe("rerankTexts", () => {
  it("returns model_loading while the model loads, then scores", async () => {
    let release!: (model: LoadedRerankModel) => void;
    let loads = 0;
    const loader: RerankModelLoader = () => { loads += 1; return new Promise((resolve) => { release = resolve; }); };

    assert.deepEqual(await rerankTexts(request({ loader })), { applied: false, reason: "model_loading" });
    assert.deepEqual(await rerankTexts(request({ loader })), { applied: false, reason: "model_loading" });
    assert.equal(loads, 1, "one load, however many searches wait");

    release(lengthScorer);
    await tick();
    assert.deepEqual(await rerankTexts(request({ loader })), { applied: true, scores: [0.01, 0.04, 0.02] });
  });

  it("returns failed with the error when the model cannot load", async () => {
    const loader: RerankModelLoader = async () => { throw new Error("boom"); };
    await rerankTexts(request({ loader }));
    await tick();
    const outcome = await rerankTexts(request({ loader }));
    assert.ok(!outcome.applied && outcome.reason === "failed");
    assert.match(outcome.error ?? "", /boom/);
  });

  it("returns failed for a model that is not built in", async () => {
    const outcome = await rerankTexts(request({ model: "nope/none" }));
    assert.ok(!outcome.applied && outcome.reason === "failed");
  });

  it("returns timeout when scoring takes longer than timeoutMs", async () => {
    await rerankTexts(request({ loader: hangingLoader }));
    await tick();
    assert.deepEqual(await rerankTexts(request({ loader: hangingLoader, timeoutMs: 30 })), { applied: false, reason: "timeout" });
  });

  it("returns busy when the model stays occupied past queueTimeoutMs", async () => {
    await rerankTexts(request({ loader: hangingLoader }));
    await tick();
    void rerankTexts(request({ loader: hangingLoader, timeoutMs: 500 }));
    assert.deepEqual(await rerankTexts(request({ loader: hangingLoader, queueTimeoutMs: 30 })), { applied: false, reason: "busy" });
  });

  it("rejects when the client aborts", async () => {
    await rerankTexts(request({ loader: hangingLoader }));
    await tick();
    const controller = new AbortController();
    const pending = rerankTexts(request({ loader: hangingLoader, signal: controller.signal }));
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(pending);
  });

  it("returns failed when the model returns the wrong number of scores", async () => {
    const loader: RerankModelLoader = async () => ({ score: async () => [0.5] });
    await rerankTexts(request({ loader }));
    await tick();
    const outcome = await rerankTexts(request({ loader }));
    assert.ok(!outcome.applied && outcome.reason === "failed");
  });
});

describe("BuiltinReranker", () => {
  const documents = [
    { pageContent: "a", metadata: { id: 1 } },
    { pageContent: "abcd", metadata: { id: 2 } },
    { pageContent: "ab", metadata: { id: 3 } },
  ];

  it("orders by score, best first, and writes metadata.relevanceScore", async () => {
    const reranker = new BuiltinReranker({ model: DEFAULT_BUILTIN_RERANK_MODEL, cacheDir, loader: readyLoader });
    const result = await reranker.compressDocuments(documents, "q");
    assert.deepEqual(result.map((document) => document.metadata.id), [2, 3, 1]);
    assert.deepEqual(result.map((document) => document.metadata.relevanceScore), [0.04, 0.02, 0.01]);
  });

  it("keeps the best topN", async () => {
    const reranker = new BuiltinReranker({ model: DEFAULT_BUILTIN_RERANK_MODEL, cacheDir, loader: readyLoader, topN: 2 });
    const result = await reranker.compressDocuments(documents, "q");
    assert.deepEqual(result.map((document) => document.metadata.id), [2, 3]);
  });

  it("returns nothing for no documents", async () => {
    const reranker = new BuiltinReranker({ model: DEFAULT_BUILTIN_RERANK_MODEL, cacheDir, loader: readyLoader });
    assert.deepEqual(await reranker.compressDocuments([], "q"), []);
  });
});

describe("retrieveSources with a reranker", () => {
  const runtimeConfig = { ...config, retrievalDistanceThreshold: 1 };
  const rerank = { model: DEFAULT_BUILTIN_RERANK_MODEL };
  const doc = (id: string) => ({ metadata: { documentId: id, sourcePath: `data/${id}.md` }, pageContent: `text ${id}` });

  /** The old Chroma prototype mocks (readable count + ten passages a..j in vector order), as one injected fake adapter. */
  function mockStore(asked?: { k?: number }) {
    return fakeVectorStoreAdapter({
      count: 20,
      search: (_vector: number[], k: number) => {
        if (asked) asked.k = k;
        return "abcdefghij".split("").map((id, index) => [doc(id), 0.05 * (index + 1)]) as any;
      },
    });
  }

  function runner(scoreOf: (text: string) => number, seen: RerankRequest[] = []): RerankRunner {
    return async (req) => {
      seen.push(req);
      return { applied: true, scores: req.texts.map(scoreOf) };
    };
  }

  const letterScore = (text: string) => text.charCodeAt(text.length - 1) / 200;

  it("reorders by score, sets rerankScore, rerank info and rerankMs", async () => {
    const vectorStoreAdapter = mockStore();
    const seen: RerankRequest[] = [];
    const result = await retrieveSources("q", {
      collectionName: "c", ...EMBEDDING, runtimeConfig, k: 3, rerank,
      rerankRunner: runner(letterScore, seen),
      vectorStoreAdapter,
    });
    assert.deepEqual(result.sources.map((source) => source.documentId), ["j", "i", "h"]);
    assert.ok(result.sources.every((source) => typeof source.rerankScore === "number"));
    assert.deepEqual(result.rerank, { model: DEFAULT_BUILTIN_RERANK_MODEL, applied: true, candidates: 10 });
    assert.equal(typeof result.timings?.rerankMs, "number");
    assert.equal(seen[0].query, "q");
  });

  it("filters passages under minScore", async () => {
    const vectorStoreAdapter = mockStore();
    const result = await retrieveSources("q", {
      collectionName: "c", ...EMBEDDING, runtimeConfig, k: 5, rerank: { ...rerank, minScore: 0.5 },
      rerankRunner: runner((text) => (text === "text c" ? 0.9 : text === "text e" ? 0.6 : 0.1)),
      vectorStoreAdapter,
    });
    assert.deepEqual(result.sources.map((source) => source.documentId), ["c", "e"]);
  });

  it("scores only `candidates` passages (never fewer than k) and over-fetches for them", async () => {
    const asked: { k?: number } = {};
    const vectorStoreAdapter = mockStore(asked);
    const seen: RerankRequest[] = [];
    const result = await retrieveSources("q", {
      collectionName: "c", ...EMBEDDING, runtimeConfig, k: 2, rerank: { ...rerank, candidates: 6 },
      rerankRunner: runner(letterScore, seen),
      vectorStoreAdapter,
    });
    assert.equal(asked.k, overFetchCount(6));
    assert.deepEqual(seen[0].texts, ["text a", "text b", "text c", "text d", "text e", "text f"]);
    assert.deepEqual(result.sources.map((source) => source.documentId), ["f", "e"]);
    assert.equal(result.rerank?.candidates, 6);

    const small: RerankRequest[] = [];
    await retrieveSources("q", {
      collectionName: "c", ...EMBEDDING, runtimeConfig, k: 8, rerank: { ...rerank, candidates: 5 },
      rerankRunner: runner(() => 0.5, small),
      vectorStoreAdapter,
    });
    assert.equal(small[0].texts.length, 8, "k wins over a smaller candidates value");
  });

  it("keeps vector order and reports the reason when the reranker is skipped", async () => {
    const vectorStoreAdapter = mockStore();
    const result = await retrieveSources("q", {
      collectionName: "c", ...EMBEDDING, runtimeConfig, k: 3, rerank,
      rerankRunner: async () => ({ applied: false, reason: "busy" }),
      vectorStoreAdapter,
    });
    assert.deepEqual(result.sources.map((source) => source.documentId), ["a", "b", "c"]);
    assert.ok(result.sources.every((source) => !("rerankScore" in source)));
    assert.deepEqual(result.rerank, { model: DEFAULT_BUILTIN_RERANK_MODEL, applied: false, reason: "busy", candidates: 10 });
  });

  it("has no rerank key and no rerankMs without a reranker", async () => {
    const vectorStoreAdapter = mockStore();
    const result = await retrieveSources("q", { collectionName: "c", ...EMBEDDING, runtimeConfig, k: 3, vectorStoreAdapter });
    assert.equal("rerank" in result, false);
    assert.equal(result.timings && "rerankMs" in result.timings, false);
    assert.deepEqual(result.sources.map((source) => source.documentId), ["a", "b", "c"]);
  });
});
