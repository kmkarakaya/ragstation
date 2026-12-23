import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { Document } from "@langchain/core/documents";
import { ChatOpenAICompletions } from "@langchain/openai";
import { config } from "../src/config.js";
import { BuiltinEmbeddings } from "../src/embeddings/builtin.js";
import { answerQuestion, retrieveSources, type NeighbourChunkFetcher } from "../src/rag.js";
import { fakeVectorStoreAdapter } from "./helpers/fakeVectorStore.js";

// Query embedding is stubbed: these tests never download the built-in model.
mock.method(BuiltinEmbeddings.prototype, "embedQuery", async () => [0.1, 0.2, 0.3]);
const EMBEDDING = { embeddingProvider: "builtin" as const, embeddingModel: "onnx-community/embeddinggemma-2-ONNX" };
const PHYSICAL = "rag_default_neighbours_v1";
const CHAT = {
  chatTarget: {
    source: "tenant" as const,
    serviceId: "llm-1",
    model: "test-model",
    connection: { serviceId: "llm-1", baseUrl: "http://chat.test/v1", apiKey: "secret-key-123", version: "v1" },
  },
};

/** A vector hit as the store returns it: [document, distance]. */
const hit = (documentId: string, chunkIndex: number, distance: number, text: string) =>
  [{ metadata: { documentId, chunkIndex, sourcePath: `data/a.md` }, pageContent: text }, distance];

/** A neighbouring chunk as chunksByIndexes returns it. */
const neighbour = (chunkIndex: number, text: string) => new Document({
  pageContent: text,
  metadata: { documentId: "n42", chunkIndex, sourcePath: "data/a.md" },
});

const FOUND_TEXT = "Annual leave. Employees may take in a calendar year";
const NEIGHBOUR_TEXT = "20 working days, prorated by start year";

const base = {
  collectionName: PHYSICAL, ...EMBEDDING, collectionVerified: true,
  // The vector store every test searches: readable with one chunk, one hit.
  vectorStoreAdapter: fakeVectorStoreAdapter({
    count: 1,
    search: [hit("a", 41, 0.1, FOUND_TEXT)] as any,
  }),
};

describe("neighbouring passages in answerQuestion", () => {
  it("gives the chat model the neighbour too; sources and the neighbours block report the found passages", async (t) => {

    const invoke = t.mock.method(ChatOpenAICompletions.prototype, "invoke", async () => ({ content: "An answer." }) as any);
    const audit: Record<string, unknown> = {};
    const result = await answerQuestion("how many days", {
      ...base, ...CHAT, runtimeConfig: config, neighbours: { window: null }, audit,
      fetchNeighbourChunks: async () => [neighbour(42, NEIGHBOUR_TEXT)],
    });
    const messages = invoke.mock.calls[0]!.arguments[0] as Array<{ content: string }>;
    const sent = messages.map((message) => String(message.content)).join("\n");
    assert.ok(sent.includes(NEIGHBOUR_TEXT), "the neighbour is in the context");
    assert.ok(sent.includes(FOUND_TEXT), "the passage found is in the context");
    assert.deepEqual(result.sources.map((source) => source.chunkIndex), [41], "sources list only the passages found");
    assert.equal(result.sources[0]!.contextChunkStart, 41);
    assert.equal(result.sources[0]!.contextChunkEnd, 42);
    assert.deepEqual(result.neighbours, { applied: true, window: 1, added: 1 });
    assert.equal(typeof result.timings?.neighboursMs, "number");
    assert.deepEqual(audit.neighbours, { applied: true, window: 1, added: 1 });
    assert.equal(result.context?.length, 1, "one merged passage");
    assert.equal(result.context![0]!.chunkStart, 41);
    assert.equal(result.context![0]!.chunkEnd, 42);
    assert.equal(result.context![0]!.sourcePath, "data/a.md");
    assert.ok(result.context![0]!.content.includes(NEIGHBOUR_TEXT));
    assert.ok(result.context![0]!.content.includes(FOUND_TEXT));
    assert.ok(sent.includes(result.context![0]!.content), "context is exactly what the model got");
  });

  it("loads the neighbours once: the search inside answerQuestion does not do it again", async (t) => {

    t.mock.method(ChatOpenAICompletions.prototype, "invoke", async () => ({ content: "An answer." }) as any);
    let calls = 0;
    await answerQuestion("how many days", {
      ...base, ...CHAT, runtimeConfig: config, neighbours: { window: 1 },
      fetchNeighbourChunks: async () => { calls += 1; return [neighbour(42, NEIGHBOUR_TEXT)]; },
    });
    assert.equal(calls, 1);
  });

  it("asks for the chunks around the passages found (index ± window)", async (t) => {

    t.mock.method(ChatOpenAICompletions.prototype, "invoke", async () => ({ content: "An answer." }) as any);
    const asked: number[][] = [];
    const fetchNeighbourChunks: NeighbourChunkFetcher = async (input) => {
      asked.push([...input.chunkIndexes]);
      return [neighbour(42, NEIGHBOUR_TEXT)];
    };
    await answerQuestion("how many days", {
      ...base, ...CHAT, runtimeConfig: config, neighbours: { window: 1 }, fetchNeighbourChunks,
    });
    assert.deepEqual(asked, [[40, 42]]);
  });

  it("reports the neighbours stage to stage listeners before the load", async (t) => {

    t.mock.method(ChatOpenAICompletions.prototype, "invoke", async () => ({ content: "An answer." }) as any);
    const stages: string[] = [];
    await answerQuestion("how many days", {
      ...base, ...CHAT, runtimeConfig: config, neighbours: { window: null },
      onStage: (event) => { stages.push(event.stage); },
      fetchNeighbourChunks: async () => [neighbour(42, NEIGHBOUR_TEXT)],
    });
    assert.deepEqual(stages, ["searching", "neighbours", "generating"]);
  });

  it("a failed load never fails the answer: neighbours reports fetch_failed", async (t) => {

    t.mock.method(ChatOpenAICompletions.prototype, "invoke", async () => ({ content: "An answer." }) as any);
    t.mock.method(console, "log", () => {});
    const audit: Record<string, unknown> = {};
    const result = await answerQuestion("how many days", {
      ...base, ...CHAT, runtimeConfig: config, neighbours: { window: null }, audit,
      fetchNeighbourChunks: async () => { throw new Error("boom"); },
    });
    assert.equal(result.answer, "An answer.");
    assert.equal("contextChunkStart" in result.sources[0]!, false);
    assert.deepEqual(result.neighbours, { applied: false, window: 1, added: 0, reason: "fetch_failed" });
    assert.deepEqual(audit.neighbours, { applied: false, window: 1, added: 0 });
  });

  it("without neighbours the loader is never called and nothing extra is reported", async (t) => {

    t.mock.method(ChatOpenAICompletions.prototype, "invoke", async () => ({ content: "An answer." }) as any);
    const result = await answerQuestion("how many days", {
      ...base, ...CHAT, runtimeConfig: config,
      fetchNeighbourChunks: async () => { throw new Error("must not be called"); },
    });
    assert.equal("neighbours" in result, false);
    assert.equal("context" in result, false);
    assert.equal("contextChunkStart" in result.sources[0]!, false);
    assert.equal("neighboursMs" in result.timings!, false);
  });
});

describe("neighbouring passages in retrieveSources", () => {
  it("returns the found passages with their ranges, the merged context, neighbours and its timing", async (t) => {

    const audit: Record<string, unknown> = {};
    const result = await retrieveSources("how many days", {
      ...base, runtimeConfig: config, neighbours: { window: null }, audit,
      fetchNeighbourChunks: async () => [neighbour(42, NEIGHBOUR_TEXT)],
    });
    assert.deepEqual(result.sources.map((source) => source.chunkIndex), [41], "sources list only the passages found");
    assert.equal(result.sources[0]!.contextChunkStart, 41);
    assert.equal(result.sources[0]!.contextChunkEnd, 42);
    assert.equal(result.context?.length, 1);
    assert.equal(result.context![0]!.chunkStart, 41);
    assert.equal(result.context![0]!.chunkEnd, 42);
    assert.ok(result.context![0]!.content.includes(FOUND_TEXT));
    assert.ok(result.context![0]!.content.includes(NEIGHBOUR_TEXT));
    assert.deepEqual(result.neighbours, { applied: true, window: 1, added: 1 });
    assert.equal(typeof result.timings.neighboursMs, "number");
    assert.ok(result.timings.neighboursMs! <= result.timings.totalMs);
    assert.deepEqual(audit.neighbours, { applied: true, window: 1, added: 1 });
  });

  it("a lone found passage is its own context passage with its own chunk number", async (t) => {

    const result = await retrieveSources("how many days", {
      ...base, runtimeConfig: config, neighbours: { window: 1 },
      fetchNeighbourChunks: async () => [],
    });
    assert.deepEqual(result.neighbours, { applied: true, window: 1, added: 0 });
    assert.equal(result.context![0]!.chunkStart, 41);
    assert.equal(result.context![0]!.chunkEnd, 41);
    assert.equal(result.context![0]!.content, FOUND_TEXT);
    assert.equal("contextChunkStart" in result.sources[0]!, false);
  });

  it("asks for the chunks around the passages found (index ± window)", async (t) => {

    const asked: number[][] = [];
    await retrieveSources("how many days", {
      ...base, runtimeConfig: config, neighbours: { window: 2 },
      fetchNeighbourChunks: async (input) => { asked.push([...input.chunkIndexes]); return []; },
    });
    assert.deepEqual(asked, [[39, 40, 42, 43]]);
  });

  it("keeps a JSON record's context passage inside its record and names the record", async (t) => {

    // The chunk after a record is the next record, so it is not this passage's context (see src/neighbours.ts).
    const recordHit = [{
      metadata: { documentId: "a", chunkIndex: 1, sourcePath: "data/records.jsonl", recordId: "two" },
      pageContent: "The text of the second record.",
    }, 0.1] as any;
    const result = await retrieveSources("which record", {
      ...base, runtimeConfig: config, neighbours: { window: null },
      vectorStoreAdapter: fakeVectorStoreAdapter({
        count: 3,
        search: [recordHit],
        chunks: [
          { chunkIndex: 0, sourcePath: "data/records.jsonl", content: "The text of the first record.", metadata: { recordId: "one" } },
          { chunkIndex: 2, sourcePath: "data/records.jsonl", content: "The text of the third record.", metadata: { recordId: "three" } },
        ],
      }),
    });
    assert.deepEqual(result.neighbours, { applied: true, window: 1, added: 0 });
    assert.equal(result.context?.length, 1);
    assert.equal(result.context![0]!.recordId, "two");
    assert.equal(result.context![0]!.chunkStart, 1);
    assert.equal(result.context![0]!.chunkEnd, 1);
    assert.equal(result.context![0]!.content, "The text of the second record.");
    assert.equal("contextChunkStart" in result.sources[0]!, false, "the passage was not merged");
  });

  it("reports the neighbours stage to stage listeners before the load", async (t) => {

    const stages: string[] = [];
    await retrieveSources("how many days", {
      ...base, runtimeConfig: config, neighbours: { window: null },
      onStage: (event) => { stages.push(event.stage); },
      fetchNeighbourChunks: async () => [neighbour(42, NEIGHBOUR_TEXT)],
    });
    assert.deepEqual(stages, ["searching", "neighbours"]);
  });

  it("a failed load never fails the search: neighbours reports fetch_failed and there is no context", async (t) => {

    t.mock.method(console, "log", () => {});
    const result = await retrieveSources("how many days", {
      ...base, runtimeConfig: config, neighbours: { window: null },
      fetchNeighbourChunks: async () => { throw new Error("boom"); },
    });
    assert.equal(result.sources.length, 1);
    assert.equal("contextChunkStart" in result.sources[0]!, false);
    assert.deepEqual(result.neighbours, { applied: false, window: 1, added: 0, reason: "fetch_failed" });
    assert.equal("context" in result, false);
  });

  it("without neighbours the loader is never called and nothing extra is reported", async (t) => {

    const result = await retrieveSources("how many days", {
      ...base, runtimeConfig: config,
      fetchNeighbourChunks: async () => { throw new Error("must not be called"); },
    });
    assert.equal("neighbours" in result, false);
    assert.equal("context" in result, false);
    assert.equal("neighboursMs" in result.timings, false);
    assert.equal("contextChunkStart" in result.sources[0]!, false);
  });
});
