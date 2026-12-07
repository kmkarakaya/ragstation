import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { ChatOpenAICompletions } from "@langchain/openai";
import { config } from "../src/config.js";
import { BuiltinEmbeddings } from "../src/embeddings/builtin.js";
import { SqliteKeywordIndex } from "../src/keywordIndex/index.js";
import { answerQuestion, retrieveSources } from "../src/rag.js";
import { createMemoryVectorStore } from "../src/vectorstores/memory.js";

// Hybrid search and neighbouring passages use only the VectorStore contract, so they work on every store. The query
// embedding is stubbed: no model is downloaded.
const QUERY = [1, 0, 0];
mock.method(BuiltinEmbeddings.prototype, "embedQuery", async () => QUERY);

const NAME = "rag_default_docs_v1";
const FILE = "/data/parts.xlsx";
/** A file with two sheets: chunkIndex runs through both, each sheet is a document of its own. */
const CHUNKS = [
  { document: 0, vector: [1, 0, 0], text: "alpha overview of the parts" },
  { document: 0, vector: [0, 1, 0], text: "beta notes at the end of the first sheet" },
  { document: 1, vector: [0, 0.6, 0.8], text: "gamma row with the code ZX77" },
  { document: 1, vector: [0, 0, 1], text: "delta row after it" },
].map((chunk, chunkIndex) => {
  const documentId = `file:3fa9c2b1d4e5:${chunk.document}`;
  return {
    id: `${documentId}:${chunkIndex}`,
    text: chunk.text,
    vector: chunk.vector,
    metadata: { documentId, chunkIndex, sourcePath: FILE, sourceType: "xlsx", sheet: `Sheet ${chunk.document + 1}` },
  };
});

async function setUp(metric: "l2" | "cosine" | "ip") {
  const store = createMemoryVectorStore();
  await store.createIndex({ name: NAME, metric, dimensions: 3 });
  await store.upsert(NAME, CHUNKS);
  const keywordIndex = new SqliteKeywordIndex(":memory:");
  keywordIndex.addChunks(NAME, CHUNKS.map((chunk) => ({ id: chunk.id, sourcePath: FILE, title: "parts", text: chunk.text })));
  return { store, keywordIndex };
}

const base = {
  collectionName: NAME,
  embeddingProvider: "builtin" as const,
  embeddingModel: "onnx-community/embeddinggemma-2-ONNX",
  runtimeConfig: config,
  collectionVerified: true,
  k: 1,
  retrievalDistanceThreshold: 10,
};

describe("searching a vector store through the contract", () => {
  for (const metric of ["l2", "cosine", "ip"] as const) {
    it(`gives a passage only the keyword search found the distance the store would report (${metric})`, async (t) => {
      const { store, keywordIndex } = await setUp(metric);
      const expected = (await store.query(NAME, QUERY, 10)).find((match) => match.text.includes("ZX77"))!.distance;
      // The vector search returns the nearest chunk only, so ZX77 has to be loaded by id.
      const query = store.query.bind(store);
      t.mock.method(store, "query", (name: string, vector: number[]) => query(name, vector, 1));
      const result = await retrieveSources("ZX77", { ...base, store, keywordIndex, k: 2, hybrid: { weight: 5, distanceMetric: metric } });
      const found = result.sources.find((source) => source.content.includes("ZX77"));
      assert.equal(result.keyword?.applied, true);
      assert.ok(found, "the keyword-only passage is in the result");
      assert.equal(found.keywordRank, 1);
      assert.equal(found.sheet, "Sheet 2", "with its stored metadata");
      assert.ok(Math.abs(found.distanceScore! - expected) < 1e-9, `${found.distanceScore} vs ${expected}`);
    });
  }

  it("adds the neighbouring chunks of the same file, also those in the sheet before", async () => {
    const { store, keywordIndex } = await setUp("l2");
    const result = await retrieveSources("ZX77", {
      ...base, store, keywordIndex, hybrid: { weight: 5, distanceMetric: "l2" }, neighbours: { window: 1 },
    });
    assert.deepEqual(result.sources.map((source) => source.chunkIndex), [2]);
    assert.deepEqual(result.neighbours, { applied: true, window: 1, added: 2 });
    assert.equal(result.context?.length, 1);
    assert.equal(result.context![0]!.chunkStart, 1);
    assert.equal(result.context![0]!.chunkEnd, 3);
    for (const chunk of CHUNKS.slice(1)) assert.ok(result.context![0]!.content.includes(chunk.text));
  });

  it("gives the chat model the neighbouring chunks from the collection's own store", async (t) => {
    const { store, keywordIndex } = await setUp("l2");
    const invoke = t.mock.method(ChatOpenAICompletions.prototype, "invoke", async () => ({ content: "An answer." }) as any);
    const result = await answerQuestion("ZX77", {
      ...base,
      retrievalK: 1,
      store,
      keywordIndex,
      hybrid: { weight: 5, distanceMetric: "l2" },
      neighbours: { window: 1 },
      chatTarget: {
        source: "tenant",
        serviceId: "llm-1",
        model: "test-model",
        connection: { serviceId: "llm-1", baseUrl: "http://chat.test/v1", apiKey: "secret-key-123", version: "v1" },
      },
    });
    assert.deepEqual(result.neighbours, { applied: true, window: 1, added: 2 });
    const sent = (invoke.mock.calls[0]!.arguments[0] as Array<{ content: string }>).map((message) => String(message.content)).join("\n");
    for (const chunk of CHUNKS.slice(1)) assert.ok(sent.includes(chunk.text));
  });

  it("leaves a keyword hit out whose chunk the store no longer has", async () => {
    const { store, keywordIndex } = await setUp("l2");
    await store.deleteWhereEquals(NAME, "sourcePath", FILE);
    await store.upsert(NAME, [CHUNKS[0]!]);
    const result = await retrieveSources("ZX77", { ...base, store, keywordIndex, hybrid: { weight: 5, distanceMetric: "l2" } });
    assert.deepEqual(result.sources.map((source) => source.chunkIndex), [0]);
  });
});
