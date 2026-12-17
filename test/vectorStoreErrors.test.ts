import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { VectorStore } from "@langchain/core/vectorstores";
import { config, type ResolvedConfig } from "../src/config.js";
import { BuiltinEmbeddings } from "../src/embeddings/builtin.js";
import { SqliteKeywordIndex } from "../src/keywordIndex/index.js";
import { buildErrorReply, type ApiErrorReply } from "../src/http/errors.js";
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

/**
 * An unreachable store's answer is ours from end to end: the database's words are in the log and nowhere in the
 * reply (body, headers or `details`), and nothing here promises a retry time — the documented `Retry-After` and
 * `details` of MODEL_BACKPRESSURE belong to a queue timeout and to a step that was cut off.
 */
function assertDatabaseWordsStayOut(reply: ApiErrorReply, databaseWords: string): void {
  const body = JSON.stringify(reply.body);
  assert.ok(databaseWords.length > 0, "the adapter was expected to say something");
  assert.equal(body.includes(databaseWords), false, "the database's own message is in the reply");
  // The Chroma client's connection error names its database ("Failed to connect to chromadb. …"); none of it is here.
  assert.equal(/chromadb|failed to connect/i.test(body), false, body);
  assert.equal(reply.body.details, undefined);
  assert.deepEqual(reply.headers, {});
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
  // unreachable Chroma does to the API, not what a fake was told to do. Round 5 measured 500 INTERNAL_ERROR with
  // the database's own words here; the user's decision for round 6 is the 503 MODEL_BACKPRESSURE the API contract
  // has always promised, with a message of ours, so the answers below are the ones after that change.

  /** The reply of an unreachable store's answer, and what the database itself said (checked never to leak). */
  async function unreachableReply(check: (adapter: VectorStoreAdapter) => Promise<unknown>) {
    const adapter = await unreachableChromaAdapter();
    const databaseWords = await adapter.heartbeat().then(() => undefined, (error: unknown) => (error as Error).message);
    assert.equal(typeof databaseWords, "string", "the adapter was expected to fail");
    const reply = buildErrorReply(await check(adapter));
    return { reply, databaseWords: databaseWords as string };
  }

  it("the check before the request answers 503 MODEL_BACKPRESSURE, and none of the database's words", async () => {
    const { reply, databaseWords } = await unreachableReply((adapter) =>
      assertCollectionReadable((checkInput) => adapter.assertReadable(checkInput), { name: PHYSICAL })
        .then(() => undefined, (error: unknown) => error));
    assert.equal(reply.statusCode, 503);
    assert.equal(reply.body.code, "MODEL_BACKPRESSURE");
    assert.equal(reply.body.message, "The vector store cannot be reached: its database is not running, refused the connection, or its address does not resolve. Try again in a moment.");
    assertDatabaseWordsStayOut(reply, databaseWords);
  });

  it("the search after the check answers the same 503 when the store went away in between", async () => {
    const { reply, databaseWords } = await unreachableReply((adapter) =>
      retrieveSources("alpha?", {
        collectionName: PHYSICAL, k: 3, ...EMBEDDING, runtimeConfig, collectionVerified: true,
        context: { tenantId: "t", userId: "u", requestId: "r" }, vectorStoreAdapter: adapter,
      }).then(() => undefined, (thrown: unknown) => thrown));
    assert.equal(reply.statusCode, 503);
    assert.equal(reply.body.code, "MODEL_BACKPRESSURE");
    assertDatabaseWordsStayOut(reply, databaseWords);
  });

  it("the check the search runs itself answers the same 503", async () => {
    const { reply, databaseWords } = await unreachableReply((adapter) =>
      retrieveSources("alpha?", {
        collectionName: PHYSICAL, k: 3, ...EMBEDDING, runtimeConfig,
        context: { tenantId: "t", userId: "u", requestId: "r" }, vectorStoreAdapter: adapter,
      }).then(() => undefined, (thrown: unknown) => thrown));
    assert.equal(reply.statusCode, 503);
    assert.equal(reply.body.code, "MODEL_BACKPRESSURE");
    assertDatabaseWordsStayOut(reply, databaseWords);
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

  it("the store the search cannot reach is 503 MODEL_BACKPRESSURE, decided by the type", async () => {
    // What an adapter raises for a database that is not there — the typed error, not a message.
    const { reply } = await replyOfSearch(() => ({
      async similaritySearchVectorWithScore() {
        throw new VectorStoreUnreachableError("Failed to connect to chromadb.", { cause: new Error("connect ECONNREFUSED") });
      },
    }) as unknown as VectorStore);
    assert.equal(reply.statusCode, 503);
    assert.equal(reply.body.code, "MODEL_BACKPRESSURE");
    assert.equal(reply.body.message, "The vector store cannot be reached: its database is not running, refused the connection, or its address does not resolve. Try again in a moment.");
    assert.deepEqual(reply.headers, {}, "no Retry-After: the store gave no wait to honour");
  });

  it("the same words in a plain error are not a store error, and stay 500 INTERNAL_ERROR", async () => {
    // The type decides, not the text: a store that says "cannot reach chromadb" in an ordinary error (a fake, a
    // third-party adapter, the registry) is not a `VectorStoreUnreachableError`, so nothing maps it.
    const reply = buildErrorReply(new Error("Failed to connect to chromadb. Make sure your server is running and try again."));
    assert.equal(reply.statusCode, 500);
    assert.equal(reply.body.code, "INTERNAL_ERROR");
    assert.equal(reply.body.message, "Failed to connect to chromadb. Make sure your server is running and try again.");
  });

  it("a store that is slow is a timeout, not an unreachable store, and keeps its own answer", async () => {
    // The two answers are both 503 MODEL_BACKPRESSURE for a mid-request failure, and `details.cause` is what tells
    // them apart; in the readability stage they are different codes altogether.
    const { reply } = await replyOfSearch(() => ({
      async similaritySearchVectorWithScore() {
        throw new OperationTimeoutError(`Chroma vector search ${PHYSICAL} timed out after 10000ms.`);
      },
    }) as unknown as VectorStore);
    assert.equal(reply.statusCode, 503);
    assert.equal(reply.body.code, "MODEL_BACKPRESSURE");
    assert.equal((reply.body.details as { cause?: string }).cause, "step_timeout");
    await assert.rejects(
      assertCollectionReadable(async () => { throw new OperationTimeoutError(`Chroma getCollection ${PHYSICAL} timed out after 10000ms.`); }, { name: PHYSICAL }),
      (error: unknown) => error instanceof RagQueryError && error.code === "COLLECTION_STORAGE_INCONSISTENT" && error.statusCode === 503,
    );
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
