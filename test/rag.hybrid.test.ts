import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { Document } from "@langchain/core/documents";
import { ChatOpenAICompletions } from "@langchain/openai";
import { config } from "../src/config.js";
import { BuiltinEmbeddings } from "../src/embeddings/builtin.js";
import { SqliteKeywordIndex } from "../src/keywordIndex/index.js";
import { answerQuestion, retrieveSources, RagQueryError, type KeywordChunkFetcher } from "../src/rag.js";
import { fakeVectorStoreAdapter } from "./helpers/fakeVectorStore.js";

// Query embedding is stubbed: these tests never download the built-in model.
mock.method(BuiltinEmbeddings.prototype, "embedQuery", async () => [0.1, 0.2, 0.3]);
const EMBEDDING = { embeddingProvider: "builtin" as const, embeddingModel: "onnx-community/embeddinggemma-2-ONNX" };
const PHYSICAL = "rag_default_hybrid_v1";
const CHAT = {
  chatTarget: {
    source: "tenant" as const,
    serviceId: "llm-1",
    model: "test-model",
    connection: { serviceId: "llm-1", baseUrl: "http://chat.test/v1", apiKey: "secret-key-123", version: "v1" },
  },
};

/** A vector hit as the store returns it: [document, distance]. */
const hit = (id: string, distance: number, text = `text of ${id}`) =>
  [{ metadata: { documentId: id, chunkIndex: 0, sourcePath: `data/${id}.md` }, pageContent: text }, distance];

/** A chunk of the keyword index and what fetching it from the store by id gives. */
const keywordChunk = (id: string, text: string) => ({ id: `${id}:0`, sourcePath: `data/${id}.md`, title: "", text });
const fetched = (id: string, text: string, distance: number) => new Document({
  id: `${id}:0`,
  pageContent: text,
  metadata: { documentId: id, chunkIndex: 0, sourcePath: `data/${id}.md`, __distance: distance },
});

/** The old Chroma prototype mocks (readable count + search hits), as one injected fake adapter. */
function mockVector(hits: unknown[]) {
  return fakeVectorStoreAdapter({ count: hits.length, search: hits as any });
}

function indexWith(chunks: Array<ReturnType<typeof keywordChunk>>): SqliteKeywordIndex {
  const index = new SqliteKeywordIndex(":memory:");
  index.addChunks(PHYSICAL, chunks);
  return index;
}

const base = { collectionName: PHYSICAL, ...EMBEDDING, collectionVerified: true };
const vectorHits = () => [hit("a", 0.1, "alpha overview"), hit("b", 0.2, "beta notes"), hit("c", 0.3, "gamma notes")];
const ZX_TEXT = "the product code ZX77 is the spare part";

/** With hybrid search on, the keyword part has its own timing next to the vector search, and they do not overlap. */
function assertKeywordTimings(timings: { queueMs: number; embeddingMs: number; searchMs: number; keywordSearchMs?: number; totalMs: number }) {
  assert.equal(typeof timings.keywordSearchMs, "number");
  assert.ok(timings.keywordSearchMs! >= 0);
  assert.ok(timings.searchMs >= 0);
  assert.ok(timings.queueMs + timings.embeddingMs + timings.searchMs + timings.keywordSearchMs! <= timings.totalMs);
}

describe("hybrid search in retrieveSources", () => {
  it("fuses the keyword hits with the vector hits, keeps real distances and sets keywordRank", async () => {
    const vectorStoreAdapter = mockVector(vectorHits());
    const index = indexWith([keywordChunk("d", ZX_TEXT), keywordChunk("a", "alpha overview")]);
    const calls: Array<{ ids: string[]; queryVector: number[]; collectionName: string }> = [];
    const fetchKeywordChunks: KeywordChunkFetcher = async (input) => {
      calls.push({ ids: input.ids, queryVector: input.queryVector, collectionName: input.collectionName });
      return [fetched("d", ZX_TEXT, 0.9)];
    };
    const audit: Record<string, unknown> = {};
    const result = await retrieveSources("ZX77", {
      ...base, runtimeConfig: { ...config, retrievalDistanceThreshold: 1.2 }, k: 4,
      hybrid: { weight: 5 }, keywordIndex: index, fetchKeywordChunks, audit, vectorStoreAdapter,
    });
    // The weight 5 puts the keyword-only chunk first; the others keep their vector order.
    assert.deepEqual(result.sources.map((source) => source.documentId), ["d", "a", "b", "c"]);
    assert.deepEqual(result.sources.map((source) => source.distanceScore), [0.9, 0.1, 0.2, 0.3]);
    assert.deepEqual(result.sources.map((source) => source.keywordRank), [1, undefined, undefined, undefined]);
    assert.deepEqual(result.keyword, { applied: true, matches: 1, weight: 5 });
    assert.deepEqual(audit.keyword, { applied: true, matches: 1 });
    assert.deepEqual(calls, [{ ids: ["d:0"], queryVector: [0.1, 0.2, 0.3], collectionName: PHYSICAL }]);
    assert.equal(JSON.stringify(result).includes("__distance"), false, "the internal distance never leaves the search");
    assert.ok(result.timings.searchMs >= 0);
    assertKeywordTimings(result.timings);
  });

  it("a passage found by both rankings rises above the vector order, with its keywordRank", async () => {
    const vectorStoreAdapter = mockVector(vectorHits());
    const index = indexWith([keywordChunk("c", "gamma notes about zx77")]);
    const result = await retrieveSources("zx77", {
      ...base, runtimeConfig: config, k: 3, hybrid: { weight: null }, keywordIndex: index,
      fetchKeywordChunks: async () => [fetched("c", "gamma notes", 0.3)],
      vectorStoreAdapter,
    });
    assert.equal(result.keyword?.weight, 1, "null weight = the default");
    assert.deepEqual(result.sources.map((source) => source.documentId), ["c", "a", "b"]);
    assert.equal(result.sources[0]!.keywordRank, 1);
    assert.equal(result.sources[0]!.distanceScore, 0.3);
  });

  it("does not query the store when every keyword hit is already a vector candidate", async () => {
    const vectorStoreAdapter = mockVector(vectorHits());
    const index = indexWith([keywordChunk("c", "gamma notes about zx77"), keywordChunk("a", "alpha zx77 overview")]);
    let calls = 0;
    const result = await retrieveSources("zx77", {
      ...base, runtimeConfig: config, k: 3, hybrid: { weight: 5 }, keywordIndex: index,
      fetchKeywordChunks: async () => { calls += 1; return []; },
      vectorStoreAdapter,
    });
    assert.equal(calls, 0, "the vector search already has these chunks and their distances");
    assert.equal(result.keyword?.applied, true);
    assert.equal(result.keyword?.matches, 2);
    assert.deepEqual(result.sources.map((source) => source.documentId).sort(), ["a", "b", "c"]);
    const bySource = new Map(result.sources.map((source) => [source.documentId, source]));
    assert.deepEqual([bySource.get("c")!.keywordRank, bySource.get("a")!.keywordRank].sort(), [1, 2], "both carry their keyword rank");
    assert.equal(bySource.get("b")!.keywordRank, undefined);
    assert.equal(bySource.get("a")!.distanceScore, 0.1);
    assert.equal(bySource.get("b")!.distanceScore, 0.2);
    assert.equal(bySource.get("c")!.distanceScore, 0.3);
  });

  it("asks the store only for the keyword hits the vector search did not return", async () => {
    const vectorStoreAdapter = mockVector(vectorHits());
    const index = indexWith([keywordChunk("a", "alpha zx77 overview"), keywordChunk("d", ZX_TEXT), keywordChunk("e", "spare zx77 part list")]);
    const asked: string[][] = [];
    const result = await retrieveSources("zx77", {
      ...base, runtimeConfig: { ...config, retrievalDistanceThreshold: 1.2 }, k: 5, hybrid: { weight: 5 }, keywordIndex: index,
      fetchKeywordChunks: async (input) => {
        asked.push([...input.ids].sort());
        return [fetched("d", ZX_TEXT, 0.8), fetched("e", "spare zx77 part list", 0.7)];
      },
      vectorStoreAdapter,
    });
    assert.deepEqual(asked, [["d:0", "e:0"]], "a:0 is a vector candidate and is not fetched again");
    assert.equal(result.keyword?.matches, 3);
    const bySource = new Map(result.sources.map((source) => [source.documentId, source]));
    assert.equal(bySource.get("a")!.distanceScore, 0.1);
    assert.equal(typeof bySource.get("a")!.keywordRank, "number");
    assert.equal(bySource.get("d")!.distanceScore, 0.8);
    assert.equal(bySource.get("e")!.distanceScore, 0.7);
  });

  it("applies the distance threshold to a keyword-only passage and counts it as left out", async () => {
    const vectorStoreAdapter = mockVector(vectorHits());
    const index = indexWith([keywordChunk("d", ZX_TEXT)]);
    const result = await retrieveSources("ZX77", {
      ...base, runtimeConfig: { ...config, retrievalDistanceThreshold: 0.5 }, k: 3,
      hybrid: { weight: 5 }, keywordIndex: index,
      fetchKeywordChunks: async () => [fetched("d", ZX_TEXT, 0.9)],
      vectorStoreAdapter,
    });
    assert.deepEqual(result.sources.map((source) => source.documentId), ["a", "b", "c"]);
    assert.equal(result.thresholdLeftOut, 1, "d is first in fused order, within the first k, and farther than the threshold");
    assert.equal(result.nearestLeftOutDistance, 0.9);
    assert.equal(result.keyword?.matches, 1);
  });

  it("keyword_index_missing: without a table or without an index the vector order stays", async () => {
    const vectorStoreAdapter = mockVector(vectorHits());
    const noTable = new SqliteKeywordIndex(":memory:");
    for (const keywordIndex of [noTable, undefined]) {
      const audit: Record<string, unknown> = {};
      const result = await retrieveSources("ZX77", {
        ...base, runtimeConfig: config, k: 3, hybrid: { weight: 2 }, keywordIndex, audit,
        fetchKeywordChunks: async () => { throw new Error("must not be called"); },
        vectorStoreAdapter,
      });
      assert.deepEqual(result.keyword, { applied: false, reason: "keyword_index_missing", matches: 0, weight: 2 });
      assert.deepEqual(audit.keyword, { applied: false, reason: "keyword_index_missing", matches: 0 });
      assert.deepEqual(result.sources.map((source) => source.documentId), ["a", "b", "c"]);
      assert.equal(result.sources.some((source) => "keywordRank" in source), false);
      assertKeywordTimings(result.timings);
    }
  });

  it("no_terms: a question without words runs on vectors only", async () => {
    const vectorStoreAdapter = mockVector(vectorHits());
    const index = indexWith([keywordChunk("d", ZX_TEXT)]);
    const result = await retrieveSources("?", {
      ...base, runtimeConfig: config, k: 3, hybrid: { weight: null }, keywordIndex: index,
      vectorStoreAdapter,
    });
    assert.deepEqual(result.keyword, { applied: false, reason: "no_terms", matches: 0, weight: 1 });
    assert.deepEqual(result.sources.map((source) => source.documentId), ["a", "b", "c"]);
    assertKeywordTimings(result.timings);
  });

  it("failed: a keyword search that throws never fails the search", async (t) => {
    const vectorStoreAdapter = mockVector(vectorHits());
    t.mock.method(console, "log", () => {});
    const index = indexWith([keywordChunk("d", ZX_TEXT)]);
    const audit: Record<string, unknown> = {};
    const result = await retrieveSources("ZX77", {
      ...base, runtimeConfig: config, k: 3, hybrid: { weight: null }, keywordIndex: index, audit,
      fetchKeywordChunks: async () => { throw new Error("chroma exploded"); },
      vectorStoreAdapter,
    });
    assert.deepEqual(result.keyword, { applied: false, reason: "failed", matches: 0, weight: 1 });
    assert.deepEqual(audit.keyword, { applied: false, reason: "failed", matches: 0, error: "chroma exploded" });
    assert.deepEqual(result.sources.map((source) => source.documentId), ["a", "b", "c"]);
    assertKeywordTimings(result.timings);
  });

  it("a client abort during the keyword search still aborts the request", async () => {
    const vectorStoreAdapter = mockVector(vectorHits());
    const index = indexWith([keywordChunk("d", ZX_TEXT)]);
    const client = new AbortController();
    await assert.rejects(
      retrieveSources("ZX77", {
        ...base, runtimeConfig: config, k: 3, hybrid: { weight: null }, keywordIndex: index, abortSignal: client.signal,
        fetchKeywordChunks: async () => { client.abort(); throw new Error("aborted"); },
        vectorStoreAdapter,
      }),
      (error) => error instanceof RagQueryError && error.code === "CLIENT_CLOSED_REQUEST",
    );
  });

  it("without hybrid there is no keyword field and no keyword search, even with an index", async () => {
    const vectorStoreAdapter = mockVector(vectorHits());
    const index = indexWith([keywordChunk("d", ZX_TEXT)]);
    const audit: Record<string, unknown> = {};
    const result = await retrieveSources("ZX77", {
      ...base, runtimeConfig: config, k: 3, keywordIndex: index, audit,
      fetchKeywordChunks: async () => { throw new Error("must not be called"); },
      vectorStoreAdapter,
    });
    assert.equal("keyword" in result, false);
    assert.equal("keyword" in audit, false);
    assert.equal("keywordSearchMs" in result.timings, false);
    assert.equal(result.sources.some((source) => "keywordRank" in source), false);
  });

  it("asks the keyword index for as many candidates as the vector search", async () => {
    const vectorStoreAdapter = mockVector(vectorHits());
    const index = indexWith(Array.from({ length: 40 }, (_unused, n) => keywordChunk(`k${n}`, "shared term here")));
    let asked = 0;
    await retrieveSources("shared", {
      ...base, runtimeConfig: config, k: 5, hybrid: { weight: null }, keywordIndex: index,
      fetchKeywordChunks: async (input) => { asked = input.ids.length; return []; },
      vectorStoreAdapter,
    });
    assert.equal(asked, 15, "three times k");
  });
});

describe("hybrid search in answerQuestion", () => {
  it("passes keyword through to the answer, and the chat model never sees it", async (t) => {
    const vectorStoreAdapter = mockVector([hit("a", 0.1, "alpha overview")]);
    const invoke = t.mock.method(ChatOpenAICompletions.prototype, "invoke", async () => ({ content: "An answer." }) as any);
    const index = indexWith([keywordChunk("a", "alpha overview"), keywordChunk("d", ZX_TEXT)]);
    const result = await answerQuestion("ZX77", {
      ...base, ...CHAT, runtimeConfig: config, hybrid: { weight: 2 }, keywordIndex: index,
      fetchKeywordChunks: async () => [fetched("d", ZX_TEXT, 0.9)],
      vectorStoreAdapter,
    });
    assert.deepEqual(result.keyword, { applied: true, matches: 1, weight: 2 });
    assertKeywordTimings(result.timings!);
    assert.equal(result.sources[0]!.documentId, "d");
    assert.equal(result.sources[0]!.keywordRank, 1);
    const messages = invoke.mock.calls[0]!.arguments[0] as Array<{ content: string }>;
    const sent = messages.map((message) => message.content).join("\n");
    assert.equal(/keyword/i.test(sent), false, "no keyword information in the prompt");
    assert.ok(sent.includes(ZX_TEXT), "the passage itself is in the context");
  });

  it("has no keyword field for a collection without hybrid search", async (t) => {
    const vectorStoreAdapter = mockVector([hit("a", 0.1, "alpha overview")]);
    t.mock.method(ChatOpenAICompletions.prototype, "invoke", async () => ({ content: "An answer." }) as any);
    const result = await answerQuestion("alpha", { ...base, ...CHAT, runtimeConfig: config, vectorStoreAdapter });
    assert.equal("keyword" in result, false);
    assert.equal("keywordSearchMs" in result.timings!, false);
  });
});