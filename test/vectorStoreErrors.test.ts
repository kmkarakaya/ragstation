import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { VectorStore } from "@langchain/core/vectorstores";
import { config, type ResolvedConfig } from "../src/config.js";
import { BuiltinEmbeddings } from "../src/embeddings/builtin.js";
import { SqliteKeywordIndex } from "../src/keywordIndex/index.js";
import { buildErrorReply } from "../src/http/errors.js";
import { OperationTimeoutError } from "../src/observability/timeout.js";
import { RagQueryError, addNeighbouringPassages, assertCollectionReadable, checkChromaHealth, retrieveSources } from "../src/rag.js";
import { CollectionNotFoundError, EmbeddingDimensionMismatchError, VectorStoreUnreachableError, type VectorStoreAdapter } from "../src/vectorStores/types.js";
import { fakeVectorStoreAdapter, fakeVectorStore } from "./helpers/fakeVectorStore.js";
import { unreachableChromaAdapter } from "./helpers/unreachableStore.js";

// Query embedding is stubbed: these tests never download the built-in model.
mock.method(BuiltinEmbeddings.prototype, "embedQuery", async () => [0.1, 0.2, 0.3]);

const runtimeConfig: ResolvedConfig = { ...config, ragTimeoutMs: 10_000 };
const PHYSICAL = "rag_default_errors_v1";
const EMBEDDING = { embeddingProvider: "builtin" as const, embeddingModel: "onnx-community/embeddinggemma-2-ONNX" };

const hit = (id: string, distance: number) =>
  [{ metadata: { documentId: id, chunkIndex: 0, sourcePath: `data/${id}.md` }, pageContent: `text of ${id}` }, distance];
const vectorHits = () => [hit("a", 0.1), hit("b", 0.2), hit("c", 0.3)];

/** The API reply a failed search produces, through the central error handler. */
async function replyOfSearch(searchFailure: (vectorStore: VectorStore) => VectorStore) {
  const adapter = { ...fakeVectorStoreAdapter({ count: 3, search: vectorHits() as any }) };
  adapter.vectorStore = () => searchFailure({} as VectorStore);
  const error = await retrieveSources("alpha?", {
    collectionName: PHYSICAL, k: 3, ...EMBEDDING, runtimeConfig, collectionVerified: true,
    context: { tenantId: "t", userId: "u", requestId: "r" }, vectorStoreAdapter: adapter,
  }).then(() => undefined, (thrown: unknown) => thrown);
  assert.ok(error instanceof Error, "the search was expected to fail");
  return { reply: buildErrorReply(error), error };
}

describe("a vector store error becomes the API answer it always was", () => {
  it("a collection dropped between the readability check and the search is 503 COLLECTION_STORAGE_INCONSISTENT", async () => {
    const { reply } = await replyOfSearch(() => ({
      async similaritySearchVectorWithScore() {
        throw new CollectionNotFoundError(PHYSICAL);
      },
    }) as unknown as VectorStore);
    // The one intended change for users: on `main` the community class silently created an empty collection and
    // answered 200 with no sources; before this fix the typed error escaped as 500 INTERNAL_ERROR.
    assert.equal(reply.statusCode, 503);
    assert.equal(reply.body.code, "COLLECTION_STORAGE_INCONSISTENT");
    assert.deepEqual(reply.body.details, { physicalCollection: PHYSICAL });
  });

  it("the check before the request keeps its own answer: a missing collection is COLLECTION_NOT_FOUND 404", async () => {
    await assert.rejects(
      assertCollectionReadable(async () => { throw new CollectionNotFoundError(PHYSICAL); }, { name: PHYSICAL }),
      (error: unknown) => error instanceof RagQueryError && error.code === "COLLECTION_NOT_FOUND" && error.statusCode === 404,
    );
  });

  it("the check before the request keeps its own answer: a timed-out check is 503 COLLECTION_STORAGE_INCONSISTENT", async () => {
    await assert.rejects(
      assertCollectionReadable(async () => { throw new OperationTimeoutError(`Chroma getCollection ${PHYSICAL} timed out after 10000ms.`); }, { name: PHYSICAL }),
      (error: unknown) => error instanceof RagQueryError && error.code === "COLLECTION_STORAGE_INCONSISTENT" && error.statusCode === 503,
    );
  });

  it("the health check reports a collection the store has lost as unreadable", async () => {
    const adapter = { ...fakeVectorStoreAdapter({ count: 1, missing: true }) };
    const health = await checkChromaHealth(runtimeConfig, { collectionName: PHYSICAL, vectorStoreAdapter: adapter });
    assert.equal(health.ok, false);
    assert.equal(health.details?.reachable, true);
    assert.equal(health.details?.collectionReadable, false);
  });
});

describe("the fallbacks of main survive a store error", () => {
  it("keyword-only distances of a lost collection leave the search on vectors alone", async () => {
    const adapter: VectorStoreAdapter = {
      ...fakeVectorStoreAdapter({ count: 3, search: vectorHits() as any }),
      async distancesByIds() { throw new CollectionNotFoundError(PHYSICAL); },
    };
    const index = new SqliteKeywordIndex(":memory:");
    index.addChunks(PHYSICAL, [{ id: "d:0", sourcePath: "data/d.md", title: "", text: "the product code ZX77 is the spare part" }]);
    const result = await retrieveSources("ZX77", {
      collectionName: PHYSICAL, k: 4, ...EMBEDDING, runtimeConfig, collectionVerified: true,
      hybrid: { weight: 5 }, keywordIndex: index, vectorStoreAdapter: adapter,
    });
    assert.deepEqual(result.keyword, { applied: false, reason: "failed", matches: 0, weight: 5 });
    assert.deepEqual(result.sources.map((source) => source.documentId), ["a", "b", "c"]);
  });

  it("neighbouring passages of a lost collection leave the sources as they were", async () => {
    const adapter: VectorStoreAdapter = {
      ...fakeVectorStoreAdapter({ count: 1, search: [hit("a", 0.1)] as any }),
      async chunksByIndexes() { throw new CollectionNotFoundError(PHYSICAL); },
    };
    const result = await retrieveSources("alpha?", {
      collectionName: PHYSICAL, k: 3, ...EMBEDDING, runtimeConfig, collectionVerified: true,
      neighbours: { window: 2 }, vectorStoreAdapter: adapter,
    });
    assert.deepEqual(result.neighbours, { applied: false, window: 2, added: 0, reason: "fetch_failed" });
    assert.deepEqual(result.sources.map((source) => source.documentId), ["a"]);
  });

  it("the chunk loader behind addNeighbouringPassages reports the store error to its own caller", async () => {
    const adapter: VectorStoreAdapter = {
      ...fakeVectorStoreAdapter({ count: 1, search: [hit("a", 0.1)] as any }),
      async chunksByIndexes() { throw new CollectionNotFoundError(PHYSICAL); },
    };
    const outcome = await addNeighbouringPassages({
      sources: [{ documentId: "a", chunkIndex: 0, sourcePath: "data/a.md", content: "text of a" }] as any,
      window: 2, collectionName: PHYSICAL, runtimeConfig, remainingChars: null, vectorStoreAdapter: adapter,
    });
    assert.equal(outcome.info.reason, "fetch_failed");
  });
});

describe("the store cannot be reached", () => {
  // These run the **real** Chroma adapter against a port nothing listens on, so what they pin is what an
  // unreachable Chroma does to the API today (measured on the base branch, 2026-12-13), not what a fake was told
  // to do. A change in how an unreachable store is recognised has to keep every one of these answers.

  it("the check before the request answers 500 INTERNAL_ERROR, with the store's own words", async () => {
    const adapter = await unreachableChromaAdapter();
    const direct = await adapter.assertReadable({ name: PHYSICAL }).then(() => undefined, (error: unknown) => error as Error);
    assert.ok(direct instanceof Error, "the adapter was expected to fail");
    const checked = await assertCollectionReadable(
      (checkInput) => adapter.assertReadable(checkInput),
      { name: PHYSICAL },
    ).then(() => undefined, (error: unknown) => error);
    const reply = buildErrorReply(checked);
    assert.equal(reply.statusCode, 500);
    assert.equal(reply.body.code, "INTERNAL_ERROR");
    // The client is told the store's words, not one of ours: no code of ours is answered here.
    assert.equal(reply.body.message, direct.message);
  });

  it("the search after the check answers the same 500 when the store went away in between", async () => {
    const adapter = await unreachableChromaAdapter();
    const error = await retrieveSources("alpha?", {
      collectionName: PHYSICAL, k: 3, ...EMBEDDING, runtimeConfig, collectionVerified: true,
      context: { tenantId: "t", userId: "u", requestId: "r" }, vectorStoreAdapter: adapter,
    }).then(() => undefined, (thrown: unknown) => thrown);
    assert.ok(error instanceof Error, "the search was expected to fail");
    const reply = buildErrorReply(error);
    assert.equal(reply.statusCode, 500);
    assert.equal(reply.body.code, "INTERNAL_ERROR");
    assert.equal(reply.body.message, error.message);
  });

  it("the check the search runs itself answers the same 500", async () => {
    const adapter = await unreachableChromaAdapter();
    const error = await retrieveSources("alpha?", {
      collectionName: PHYSICAL, k: 3, ...EMBEDDING, runtimeConfig,
      context: { tenantId: "t", userId: "u", requestId: "r" }, vectorStoreAdapter: adapter,
    }).then(() => undefined, (thrown: unknown) => thrown);
    const reply = buildErrorReply(error);
    assert.equal(reply.statusCode, 500);
    assert.equal(reply.body.code, "INTERNAL_ERROR");
  });

  it("the health check reports the store as not reachable", async () => {
    const adapter = await unreachableChromaAdapter();
    const health = await checkChromaHealth(runtimeConfig, { collectionName: PHYSICAL, vectorStoreAdapter: adapter });
    assert.equal(health.ok, false);
    assert.equal(health.details?.reachable, false);
    assert.equal(typeof health.error, "string");
    assert.ok((health.error as string).length > 0);
  });

  it("keyword-only distances of an unreachable store leave the search on vectors alone", async () => {
    const adapter: VectorStoreAdapter = { ...(await unreachableChromaAdapter()) };
    adapter.vectorStore = () => fakeVectorStore(vectorHits() as any);
    const index = new SqliteKeywordIndex(":memory:");
    index.addChunks(PHYSICAL, [{ id: "d:0", sourcePath: "data/d.md", title: "", text: "the product code ZX77 is the spare part" }]);
    const result = await retrieveSources("ZX77", {
      collectionName: PHYSICAL, k: 4, ...EMBEDDING, runtimeConfig, collectionVerified: true,
      hybrid: { weight: 5 }, keywordIndex: index, vectorStoreAdapter: adapter,
    });
    assert.deepEqual(result.keyword, { applied: false, reason: "failed", matches: 0, weight: 5 });
    assert.deepEqual(result.sources.map((source) => source.documentId), ["a", "b", "c"]);
  });

  it("neighbouring passages of an unreachable store leave the sources as they were", async () => {
    const adapter = await unreachableChromaAdapter();
    const outcome = await addNeighbouringPassages({
      sources: [{ documentId: "a", chunkIndex: 0, sourcePath: "data/a.md", content: "text of a" }] as any,
      window: 2, collectionName: PHYSICAL, runtimeConfig, remainingChars: null, vectorStoreAdapter: adapter,
    });
    assert.equal(outcome.info.reason, "fetch_failed");
  });
});

describe("what the conversion must not catch", () => {
  it("a dimension mismatch raised by the adapter answers 409 EMBEDDING_DIMENSION_MISMATCH with both dimensions", async () => {
    // The adapter raises the typed error (Chroma's message is parsed inside src/vectorStores/chroma.ts); src/rag.ts
    // checks the type and answers it. The answer is the one pinned before the carrier changed.
    const { reply } = await replyOfSearch(() => ({
      async similaritySearchVectorWithScore() {
        throw new EmbeddingDimensionMismatchError(768, 3072);
      },
    }) as unknown as VectorStore);
    assert.equal(reply.statusCode, 409);
    assert.equal(reply.body.code, "EMBEDDING_DIMENSION_MISMATCH");
    assert.equal(reply.body.message, "The collection was indexed with 768-dimensional vectors, but builtin/onnx-community/embeddinggemma-2-ONNX produces 3072. Re-index this collection.");
    assert.deepEqual(reply.body.details, {
      collectionName: PHYSICAL,
      embeddingProvider: "builtin",
      embeddingModel: EMBEDDING.embeddingModel,
      expectedDimensions: 768,
      gotDimensions: 3072,
    });
  });

  it("a store the search cannot reach is answered as it always was: the error itself", async () => {
    // What an adapter raises for a database that is not there — the typed error, not a message. The search used to
    // read the message for "fetch failed"/ECONNREFUSED and answer 503 MODEL_BACKPRESSURE, texts the client's own
    // connection error does not carry: it wraps every connection failure in its own error (measured against the
    // real adapter in the describe above, where an unreachable store answers 500 INTERNAL_ERROR).
    const { reply } = await replyOfSearch(() => ({
      async similaritySearchVectorWithScore() {
        throw new VectorStoreUnreachableError("Failed to connect to chromadb.", { cause: new Error("connect ECONNREFUSED") });
      },
    }) as unknown as VectorStore);
    assert.equal(reply.statusCode, 500);
    assert.equal(reply.body.code, "INTERNAL_ERROR");
    assert.equal(reply.body.message, "Failed to connect to chromadb.");
    // The error handler never had that 503 branch: it answered any other error 500 too, before and after.
    assert.equal(buildErrorReply(new Error("fetch failed")).body.code, "INTERNAL_ERROR");
  });

  it("a plain error whose message only sounds like a store error is not converted (the registry's own errors)", async () => {
    // The registry throws `new Error("Collection not found: <id>")` (src/collections/sqliteRegistry.ts) for a
    // collection id it does not know. It is not a vector store error, so the conversion must leave it alone: it is
    // answered 500 INTERNAL_ERROR, as it was on main.
    const reply = buildErrorReply(new Error("Collection not found: abc"));
    assert.notEqual(reply.body.code, "COLLECTION_STORAGE_INCONSISTENT");
    assert.equal(reply.statusCode, 500);
    assert.equal(reply.body.code, "INTERNAL_ERROR");
    assert.equal(reply.body.message, "Collection not found: abc");

    // The same for the other message shapes `isCollectionNotFoundError` used to match.
    for (const message of [
      "Collection [rag_default_x_v1] does not exist.",
      "collection not found",
      "The requested resource could not be found",
    ]) {
      const other = buildErrorReply(new Error(message));
      assert.notEqual(other.body.code, "COLLECTION_STORAGE_INCONSISTENT", message);
      assert.equal(other.statusCode, 500, message);
    }
  });

  it("an abort by the client stays CLIENT_CLOSED_REQUEST", async () => {
    const controller = new AbortController();
    controller.abort();
    const adapter = fakeVectorStoreAdapter({ count: 3, search: vectorHits() as any });
    const error = await retrieveSources("alpha?", {
      collectionName: PHYSICAL, k: 3, ...EMBEDDING, runtimeConfig, collectionVerified: true, abortSignal: controller.signal,
      context: { tenantId: "t", userId: "u", requestId: "r" }, vectorStoreAdapter: adapter,
    }).then(() => undefined, (thrown: unknown) => thrown);
    assert.ok(error instanceof RagQueryError);
    assert.equal(error.code, "CLIENT_CLOSED_REQUEST");
    assert.equal(error.statusCode, 499);
  });
});
