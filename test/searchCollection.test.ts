import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveReadableCollectionById } from "../src/collections/resolveReadableCollection.js";
import { collectionSearchSettings, questionAuditDetails, searchCollection } from "../src/collections/searchCollection.js";
import type { CollectionRegistry, RagCollection } from "../src/collections/types.js";
import { config, type ResolvedConfig } from "../src/config.js";
import { BuiltinEmbeddings } from "../src/embeddings/builtin.js";
import { activeEmbeddingTarget, type EmbeddingTarget } from "../src/embeddings/index.js";
import { resolveEmbeddingTarget } from "../src/embeddings/services.js";
import type { KeywordIndex } from "../src/keywordIndex/store.js";
import type { RagAuditDetails, RetrievalResult, retrieveSources } from "../src/rag.js";
import { fakeVectorStoreAdapter } from "./helpers/fakeVectorStore.js";

/**
 * The search of one collection that every caller shares (the /retrieve route today): which settings of the
 * collection reach the search, and that it runs without an Express request.
 */
const runtimeConfig: ResolvedConfig = { ...config, queueTimeoutMs: 2000, ragTimeoutMs: 10_000 };
const context = { tenantId: "default", userId: "u", requestId: "r" };
const BUILTIN_MODEL = "onnx-community/embeddinggemma-2-ONNX";

function collection(overrides: Partial<RagCollection> = {}): RagCollection {
  return {
    id: "handbook",
    tenantId: "default",
    displayName: "Handbook",
    status: "ready",
    activePhysicalCollection: "phys_7",
    retrievalK: 4,
    retrievalDistanceThreshold: 0.8,
    embeddingProvider: "builtin",
    embeddingModel: BUILTIN_MODEL,
    hybridSearch: false,
    keywordWeight: null,
    neighbourPassages: false,
    neighbourWindow: null,
    ...overrides,
  } as RagCollection;
}

type RetrieveOptions = Parameters<typeof retrieveSources>[1];

/** A search double that records what it was called with and answers `result`. */
function recordingRetrieve(result: RetrievalResult) {
  const calls: Array<{ question: string; options: RetrieveOptions }> = [];
  return {
    calls,
    retrieve: async (question: string, options: RetrieveOptions) => {
      calls.push({ question, options });
      return result;
    },
  };
}

describe("collectionSearchSettings", () => {
  it("is empty for a collection with no reranker, hybrid search or neighbouring passages", () => {
    assert.deepEqual(collectionSearchSettings(collection()), {});
  });

  it("carries each setting the collection has on", () => {
    const settings = collectionSearchSettings(collection({
      rerankModel: "cross-encoder",
      rerankCandidates: 30,
      rerankMinScore: 0.2,
      hybridSearch: true,
      keywordWeight: 0.4,
      neighbourPassages: true,
      neighbourWindow: 2,
    }));
    assert.deepEqual(settings, {
      rerank: { model: "cross-encoder", candidates: 30, minScore: 0.2 },
      hybrid: { weight: 0.4 },
      neighbours: { window: 2 },
    });
  });

  it("keeps a null weight or window, so the search applies its default", () => {
    const settings = collectionSearchSettings(collection({ hybridSearch: true, neighbourPassages: true }));
    assert.deepEqual(settings, { hybrid: { weight: null }, neighbours: { window: null } });
  });

  it("leaves out the values of a setting that is switched off", () => {
    const settings = collectionSearchSettings(collection({
      rerankCandidates: 30,
      rerankMinScore: 0.2,
      keywordWeight: 0.9,
      neighbourWindow: 3,
    }));
    assert.deepEqual(settings, {});
  });
});

describe("questionAuditDetails", () => {
  it("keeps the question only with the setting auditQuestionText, read at call time", () => {
    const live: ResolvedConfig = { ...runtimeConfig, auditQuestionText: false };
    assert.deepEqual(questionAuditDetails("how many leave days?", live), {});
    live.auditQuestionText = true;
    assert.deepEqual(questionAuditDetails("how many leave days?", live), { question: "how many leave days?" });
  });

  it("cuts the question to 500 characters and takes control characters out", () => {
    const live: ResolvedConfig = { ...runtimeConfig, auditQuestionText: true };
    const details = questionAuditDetails(`line one\nline two ${"x".repeat(600)}`, live);
    assert.equal(String(details.question).length, 500);
    assert.ok(String(details.question).startsWith("line one?line two "));
  });
});

describe("searchCollection", () => {
  it("searches the active index with the collection's own settings and everything the caller gave", async () => {
    const answer: RetrievalResult = { distanceScoreThreshold: 0.8, thresholdLeftOut: 0, sources: [{ content: "Alpha." }] };
    const { calls, retrieve } = recordingRetrieve(answer);
    const searched = collection({ rerankModel: "cross-encoder", hybridSearch: true, keywordWeight: 0.3, neighbourPassages: true });
    const embedding: EmbeddingTarget = { provider: "builtin", model: BUILTIN_MODEL };
    const audit: RagAuditDetails = {};
    const abortSignal = new AbortController().signal;
    const onStage = () => {};
    const keywordIndex = {} as KeywordIndex;
    const vectorStoreAdapter = fakeVectorStoreAdapter();

    const found = await searchCollection("alpha?", {
      collection: searched,
      embedding,
      runtimeConfig,
      context,
      abortSignal,
      audit,
      onStage,
      requestStartedAt: 1234,
      keywordIndex,
      vectorStoreAdapter,
      retrieve,
    });

    assert.equal(found.result, answer);
    assert.equal(found.k, 4);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.question, "alpha?");
    // The whole call: a setting that stops reaching the search, or a new one that is forgotten here, fails this.
    assert.deepEqual(calls[0]!.options, {
      collectionId: "handbook",
      collectionName: "phys_7",
      k: 4,
      runtimeConfig,
      embeddingProvider: "builtin",
      embeddingModel: BUILTIN_MODEL,
      embeddingTarget: embedding,
      retrievalDistanceThreshold: 0.8,
      rerank: { model: "cross-encoder", candidates: undefined, minScore: undefined },
      hybrid: { weight: 0.3 },
      neighbours: { window: null },
      keywordIndex,
      vectorStoreAdapter,
      context,
      abortSignal,
      audit,
      onStage,
      collectionVerified: true,
      requestStartedAt: 1234,
    });
    // The caller's own objects, not copies: the search fills the audit details and listens to the signal.
    assert.equal(calls[0]!.options.audit, audit);
    assert.equal(calls[0]!.options.abortSignal, abortSignal);
    assert.equal(calls[0]!.options.embeddingTarget, embedding);
  });

  it("uses the number of passages the caller asked for, else the collection's", async () => {
    const { calls, retrieve } = recordingRetrieve({ distanceScoreThreshold: 0.8, sources: [] });
    const input = { collection: collection(), embedding: { provider: "builtin", model: BUILTIN_MODEL } as EmbeddingTarget, runtimeConfig, context, retrieve };

    assert.equal((await searchCollection("q", { ...input, k: 9 })).k, 9);
    assert.equal((await searchCollection("q", input)).k, 4);
    assert.deepEqual(calls.map((call) => call.options.k), [9, 4]);
  });

  it("searches with the embedding of the active index and its service connection", async () => {
    const { calls, retrieve } = recordingRetrieve({ distanceScoreThreshold: 0.8, sources: [] });
    const embedding: EmbeddingTarget = {
      provider: "openai-compatible",
      model: "bge-m3",
      serviceId: "svc_1",
      connection: { serviceId: "svc_1", baseUrl: "http://embeddings.test/v1", version: "2026-01-01T00:00:00.000Z" },
    };

    await searchCollection("q", { collection: collection(), embedding, runtimeConfig, context, retrieve });

    assert.equal(calls[0]!.options.embeddingProvider, "openai-compatible");
    assert.equal(calls[0]!.options.embeddingModel, "bge-m3");
    assert.equal(calls[0]!.options.embeddingTarget, embedding);
  });

  it("runs the real search without an Express request, and checks readability once", async (t) => {
    // The built-in model is not loaded: the query vector is fixed (restored when this test ends).
    t.mock.method(BuiltinEmbeddings.prototype, "embedQuery", async (_text: string, hooks: { onStart?: () => void } = {}) => {
      hooks.onStart?.();
      return [0.1, 0.2, 0.3];
    });
    const vectorStoreAdapter = fakeVectorStoreAdapter({
      count: 1,
      search: [[{ metadata: { documentId: "a", chunkIndex: 0, sourcePath: "handbook.md" }, pageContent: "Alpha." }, 0.2]] as any,
    });
    const stored = collection({ retrievalK: 1 });
    const registry = {
      async getVisibleCollection() { return stored; },
      async collectionExists() { return true; },
    } as unknown as CollectionRegistry;
    const audit: RagAuditDetails = {};

    // What a caller does: the readable collection, its active embedding, then the search.
    const readable = await resolveReadableCollectionById("handbook", context, { registry }, runtimeConfig, { vectorStoreAdapter });
    const embedding = await resolveEmbeddingTarget({ registry, runtimeConfig, context, target: activeEmbeddingTarget(readable) });
    const found = await searchCollection("alpha?", { collection: readable, embedding, runtimeConfig, context, audit, vectorStoreAdapter });

    assert.equal(found.k, 1);
    assert.deepEqual(found.result.sources.map((source) => source.content), ["Alpha."]);
    assert.ok(found.result.timings, "the real search reports its timings");
    assert.equal(audit.k, 1);
    assert.deepEqual(vectorStoreAdapter.vectorStoreCalls, [{ collectionName: "phys_7" }]);
    // One check, by resolveReadableCollectionById; the search trusts it (collectionVerified).
    assert.equal(vectorStoreAdapter.readableCalls, 1);
  });
});
