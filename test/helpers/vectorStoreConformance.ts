import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { Document } from "@langchain/core/documents";
import type { EmbeddingsInterface } from "@langchain/core/embeddings";
import type { DistanceMetric } from "../../src/config.js";
import {
  canonicalDistance,
  CHUNK_DISTANCE_KEY,
  CollectionNotFoundError,
  EmbeddingDimensionMismatchError,
  isCollectionNotFoundError,
  isVectorStoreUnreachableError,
  type VectorStoreAdapter,
} from "../../src/vectorStores/types.js";

/**
 * The conformance suite every `VectorStoreAdapter` must pass (issue #44): one score scale
 * (`canonicalDistance`), the operations the retrieval code uses, the "collection not found" contract and the
 * "the store cannot be reached" one. It is not a `*.test.ts` file: a store's test file calls
 * `runVectorStoreConformance(name, makeAdapter, makeUnreachableAdapter?)` inside its own `describe` (the in-memory
 * store: test/vectorStores.memory.test.ts; Chroma: test/integration/vectorStores.chroma.test.ts, which needs a
 * live Chroma). `makeUnreachableAdapter` is optional: a store that cannot be made unreachable in a test skips the
 * case rather than faking one.
 */
export function runVectorStoreConformance(
  name: string,
  makeAdapter: () => VectorStoreAdapter | Promise<VectorStoreAdapter>,
  makeUnreachableAdapter?: () => VectorStoreAdapter | Promise<VectorStoreAdapter>,
): void {
  /** A physical collection name no other run uses (valid per assertValidChromaCollectionName). */
  const collectionName = (tag: string) => `rag_default_conf-${tag}-${randomBytes(5).toString("hex")}`;

  // Writing goes through the adapter's own VectorStore, so a fake embeddings suffices (addVectors takes vectors).
  const dummyEmbeddings = {
    embedDocuments: async (texts: string[]) => texts.map(() => [0]),
    embedQuery: async () => [0],
  } as unknown as EmbeddingsInterface;

  describe(`vector store conformance: ${name}`, () => {
    it("creates a collection, reads and counts it, deletes it; deleting twice is no error", async () => {
      const adapter = await makeAdapter();
      const name = collectionName("lifecycle");
      await adapter.createCollection({ name, distanceMetric: "l2" });
      assert.deepEqual(await adapter.assertReadable({ name }), { count: 0 });
      await adapter.deleteCollection({ name });
      await adapter.deleteCollection({ name });
      await assert.rejects(() => adapter.assertReadable({ name }), (error: unknown) => {
        assert.ok(error instanceof CollectionNotFoundError, `expected a CollectionNotFoundError, got ${String(error)}`);
        assert.equal(error.collectionName, name);
        return true;
      });
    });

    it("reading a collection that never existed gives the not-found error", async () => {
      const adapter = await makeAdapter();
      await assert.rejects(
        () => adapter.assertReadable({ name: collectionName("never") }),
        (error: unknown) => isCollectionNotFoundError(error) && error instanceof CollectionNotFoundError,
      );
    });

    it("searching or writing a collection that does not exist reports it and does not create it", async () => {
      // Only `createCollection` makes a physical collection: a store that created one on first use would leave an
      // empty collection behind with the database's default metric, and the search would look readable afterwards.
      const adapter = await makeAdapter();
      const name = collectionName("missing-search");
      // Building the store must not touch the database: the not-found error comes from the first search or write,
      // so a caller that holds the store and a caller that builds one later see the same thing.
      const store = adapter.vectorStore(name, dummyEmbeddings);
      await assert.rejects(
        () => store.similaritySearchVectorWithScore([0], 1),
        (error: unknown) => isCollectionNotFoundError(error),
      );
      await assert.rejects(
        () => store.addDocuments([new Document({ pageContent: "one", metadata: {} })]),
        (error: unknown) => isCollectionNotFoundError(error),
      );
      await assert.rejects(
        () => adapter.assertReadable({ name }),
        (error: unknown) => error instanceof CollectionNotFoundError,
      );
    });

    it("every operation of a collection that does not exist reports the typed not-found error", async () => {
      // What keeps an unwrapped database call from slipping past the type checks outside src/vectorStores/: every
      // method, not only the readability check and the store's search, must report a missing collection the same way.
      const adapter = await makeAdapter();
      const name = collectionName("every-method");
      const notFound = (error: unknown) => {
        assert.ok(error instanceof CollectionNotFoundError, `expected a CollectionNotFoundError, got ${String(error)}`);
        assert.equal(error.collectionName, name);
        return true;
      };
      await assert.rejects(() => adapter.distancesByIds({ collectionName: name, queryVector: [0], ids: ["x"] }), notFound);
      await assert.rejects(() => adapter.chunksByIndexes({ collectionName: name, chunkIndexes: [0] }), notFound);
      await assert.rejects(() => adapter.deleteSourceChunks({ collectionName: name, sourcePath: "/data/a.txt" }), notFound);

      const reader = adapter.openIndexReader(name);
      await assert.rejects(() => reader.listChunks(), notFound);
      await assert.rejects(async () => { await reader.count?.(); }, notFound);
      await assert.rejects(() => reader.getChunks(["x"]), notFound);

      // The store's own operations too (building the store never touches the database).
      const store = adapter.vectorStore(name, dummyEmbeddings);
      await assert.rejects(() => store.similaritySearchVectorWithScore([0], 1), notFound);
      await assert.rejects(() => store.addVectors([[0]], [new Document({ pageContent: "one", metadata: {} })], { ids: ["x"] }), notFound);
      await assert.rejects(() => store.delete({ ids: ["x"] }), notFound);

      // `deleteCollection` is the exception the interface states: a collection that does not exist is not an error.
      await adapter.deleteCollection({ name });
    });

    it("every operation of a store that cannot be reached reports the typed unreachable error", async (t) => {
      // The other half of the same promise: an adapter that lets its database's connection error through would make
      // every caller outside src/vectorStores/ recognise it by its text, which is what the typed error is for.
      // A store that cannot be made unreachable in a test skips this one case rather than faking one; every other
      // case runs either way (pinned by test/vectorStores.memory.test.ts, which runs the suite without the factory).
      if (!makeUnreachableAdapter) {
        t.skip("this store cannot be made unreachable in a test");
        return;
      }
      const adapter = await makeUnreachableAdapter();
      const unreachable = (error: unknown) => {
        assert.ok(
          isVectorStoreUnreachableError(error),
          `expected a VectorStoreUnreachableError, got ${String(error)}`,
        );
        return true;
      };
      await assert.rejects(() => adapter.heartbeat(), unreachable);
      await assert.rejects(
        () => adapter.createCollection({ name: collectionName("unreachable"), distanceMetric: "l2" }),
        unreachable,
      );
      await assert.rejects(() => adapter.assertReadable({ name: collectionName("unreachable") }), unreachable);
      await assert.rejects(() => adapter.deleteCollection({ name: collectionName("unreachable") }), unreachable);
      await assert.rejects(
        () => adapter.distancesByIds({ collectionName: collectionName("unreachable"), queryVector: [0], ids: ["x"] }),
        unreachable,
      );
      await assert.rejects(() => adapter.chunksByIndexes({ collectionName: collectionName("unreachable"), chunkIndexes: [0] }), unreachable);
      await assert.rejects(
        () => adapter.deleteSourceChunks({ collectionName: collectionName("unreachable"), sourcePath: "/data/a.txt" }),
        unreachable,
      );

      const reader = adapter.openIndexReader(collectionName("unreachable"));
      await assert.rejects(() => reader.listChunks(), unreachable);
      await assert.rejects(async () => { await reader.count?.(); }, unreachable);
      await assert.rejects(() => reader.getChunks(["x"]), unreachable);

      const store = adapter.vectorStore(collectionName("unreachable"), dummyEmbeddings);
      await assert.rejects(() => store.similaritySearchVectorWithScore([0], 1), unreachable);
      await assert.rejects(() => store.addVectors([[0]], [new Document({ pageContent: "one", metadata: {} })], { ids: ["x"] }), unreachable);
      await assert.rejects(() => store.delete({ ids: ["x"] }), unreachable);
    });

    it("a vector that does not fit the collection's dimension is the typed dimension error", async () => {
      const adapter = await makeAdapter();
      const name = collectionName("dimension");
      await adapter.createCollection({ name, distanceMetric: "l2" });
      const store = adapter.vectorStore(name, dummyEmbeddings);
      await store.addVectors([[1, 0, 0]], [new Document({ id: "dim-1", pageContent: "three numbers", metadata: { chunkIndex: 0 } })], { ids: ["dim-1"] });

      const mismatch = (expected: number, got: number) => (error: unknown) => {
        assert.ok(
          error instanceof EmbeddingDimensionMismatchError,
          `expected an EmbeddingDimensionMismatchError, got ${String(error)}`,
        );
        assert.equal(error.expected, expected);
        assert.equal(error.got, got);
        return true;
      };

      // A search, a write and a load by id all refuse the vector, with both numbers on the typed error.
      await assert.rejects(() => store.similaritySearchVectorWithScore([0, 0], 1), mismatch(3, 2));
      await assert.rejects(
        () => store.addVectors([[0, 0]], [new Document({ id: "dim-2", pageContent: "two", metadata: {} })], { ids: ["dim-2"] }),
        mismatch(3, 2),
      );
      await assert.rejects(
        () => adapter.distancesByIds({ collectionName: name, queryVector: [0, 0], ids: ["dim-1"] }),
        mismatch(3, 2),
      );
      // The collection is still readable and its chunks untouched by the refusals.
      assert.deepEqual(await adapter.assertReadable({ name }), { count: 1 });
      await adapter.deleteCollection({ name });
    });

    for (const metric of ["l2", "cosine", "ip"] as DistanceMetric[]) {
      it(`${metric}: search distances equal canonicalDistance, best first`, async () => {
        const adapter = await makeAdapter();
        const name = collectionName(`metric-${metric}`);
        await adapter.createCollection({ name, distanceMetric: metric });
        const vectors = { a: [1, 0, 0], b: [0, 1, 0], c: [0.6, 0.8, 0] };
        const query = [1, 1, 0];
        const documents = Object.entries(vectors).map(([key, vector], index) => new Document({
          id: `${metric}-${key}`,
          pageContent: `vector ${key}`,
          metadata: { sourcePath: `/data/${metric}.txt`, sourceType: "txt", documentId: `doc-${metric}`, chunkIndex: index },
        }));
        const ids = Object.keys(vectors).map((key) => `${metric}-${key}`);
        const store = adapter.vectorStore(name, dummyEmbeddings);
        await store.addVectors(Object.values(vectors), documents, { ids });

        const results = await store.similaritySearchVectorWithScore(query, 3);
        assert.equal(results.length, 3);
        let previous = Number.NEGATIVE_INFINITY;
        for (const [document, distance] of results) {
          const expected = canonicalDistance(metric, query, vectors[document.id!.replace(`${metric}-`, "") as keyof typeof vectors]);
          assert.ok(
            Math.abs(distance - expected) <= 1e-5,
            `${metric}: distance of ${document.id} is ${distance}, expected ${expected}`,
          );
          assert.ok(distance >= previous, `${metric}: results are not ascending (${previous} then ${distance})`);
          previous = distance;
        }
        await adapter.deleteCollection({ name });
      });
    }

    it("round-trips metadata, including loc.lines.from/to", async () => {
      const adapter = await makeAdapter();
      const name = collectionName("metadata");
      await adapter.createCollection({ name, distanceMetric: "l2" });
      const store = adapter.vectorStore(name, dummyEmbeddings);
      await store.addVectors([[1, 0]], [new Document({
        id: "meta-1",
        pageContent: "chunk text",
        metadata: {
          sourcePath: "/data/notes.md",
          sourceType: "md",
          documentId: "doc-meta",
          chunkIndex: 2,
          section: "Intro",
          loc: { lines: { from: 3, to: 5 } },
        },
      })], { ids: ["meta-1"] });

      const [[document]] = await store.similaritySearchVectorWithScore([1, 0], 1);
      assert.equal(document.pageContent, "chunk text");
      assert.equal(document.id, "meta-1");
      assert.deepEqual(document.metadata.loc, { lines: { from: 3, to: 5 } });
      assert.equal(document.metadata.sourcePath, "/data/notes.md");
      assert.equal(document.metadata.sourceType, "md");
      assert.equal(document.metadata.documentId, "doc-meta");
      assert.equal(document.metadata.chunkIndex, 2);
      assert.equal(document.metadata.section, "Intro");
      // The flattened storage keys never leak back to the caller.
      assert.equal("locFrom" in document.metadata, false);
      assert.equal("locTo" in document.metadata, false);
      await adapter.deleteCollection({ name });
    });

    it("returns distances by id, leaving out ids that do not exist", async () => {
      const adapter = await makeAdapter();
      const name = collectionName("by-id");
      await adapter.createCollection({ name, distanceMetric: "cosine" });
      const vectors = [[1, 0], [0, 1]];
      const store = adapter.vectorStore(name, dummyEmbeddings);
      await store.addVectors(vectors, [
        new Document({ id: "by-id-1", pageContent: "one", metadata: { chunkIndex: 0 } }),
        new Document({ id: "by-id-2", pageContent: "two", metadata: { chunkIndex: 1 } }),
      ], { ids: ["by-id-1", "by-id-2"] });

      const query = [1, 1];
      const docs = await adapter.distancesByIds({ collectionName: name, queryVector: query, ids: ["by-id-1", "missing-id", "by-id-2"] });
      assert.deepEqual(new Set(docs.map((document) => document.id)), new Set(["by-id-1", "by-id-2"]));
      for (const document of docs) {
        const index = document.id === "by-id-1" ? 0 : 1;
        const expected = canonicalDistance("cosine", query, vectors[index]!);
        const distance = document.metadata[CHUNK_DISTANCE_KEY];
        assert.equal(typeof distance, "number");
        assert.ok(Math.abs((distance as number) - expected) <= 1e-5, `${document.id}: ${distance} != ${expected}`);
      }
      assert.deepEqual(await adapter.distancesByIds({ collectionName: name, queryVector: query, ids: [] }), []);
      await adapter.deleteCollection({ name });
    });

    it("reads chunks by chunkIndex", async () => {
      const adapter = await makeAdapter();
      const name = collectionName("by-index");
      await adapter.createCollection({ name, distanceMetric: "l2" });
      const store = adapter.vectorStore(name, dummyEmbeddings);
      await store.addVectors([[1, 0], [0, 1], [1, 1]], [
        new Document({ id: "by-index-0", pageContent: "first", metadata: { sourcePath: "/data/a.txt", chunkIndex: 0 } }),
        new Document({ id: "by-index-1", pageContent: "second", metadata: { sourcePath: "/data/a.txt", chunkIndex: 1 } }),
        new Document({ id: "by-index-2", pageContent: "third", metadata: { sourcePath: "/data/b.txt", chunkIndex: 2 } }),
      ], { ids: ["by-index-0", "by-index-1", "by-index-2"] });

      const docs = await adapter.chunksByIndexes({ collectionName: name, chunkIndexes: [0, 2] });
      assert.deepEqual(new Set(docs.map((document) => document.metadata.chunkIndex)), new Set([0, 2]));
      assert.deepEqual(
        docs.map((document) => document.pageContent).sort(),
        ["first", "third"],
      );
      assert.deepEqual(await adapter.chunksByIndexes({ collectionName: name, chunkIndexes: [] }), []);
      await adapter.deleteCollection({ name });
    });

    it("deletes one file's chunks and leaves the other files alone", async () => {
      const adapter = await makeAdapter();
      const name = collectionName("delete-source");
      await adapter.createCollection({ name, distanceMetric: "l2" });
      const store = adapter.vectorStore(name, dummyEmbeddings);
      await store.addVectors([[1, 0], [0, 1], [1, 1]], [
        new Document({ id: "del-1", pageContent: "a1", metadata: { sourcePath: "/data/a.txt", documentId: "doc-a", chunkIndex: 0 } }),
        new Document({ id: "del-2", pageContent: "a2", metadata: { sourcePath: "/data/a.txt", documentId: "doc-a", chunkIndex: 1 } }),
        new Document({ id: "del-3", pageContent: "b1", metadata: { sourcePath: "/data/b.txt", documentId: "doc-b", chunkIndex: 0 } }),
      ], { ids: ["del-1", "del-2", "del-3"] });

      const removed = await adapter.deleteSourceChunks({ collectionName: name, sourcePath: "/data/a.txt" });
      assert.equal(removed.chunkCount, 2);
      assert.equal(removed.documentCount, 1);
      assert.deepEqual(await adapter.assertReadable({ name }), { count: 1 });
      const empty = await adapter.deleteSourceChunks({ collectionName: name, sourcePath: "/data/missing.txt" });
      assert.deepEqual(empty, { chunkCount: 0, documentCount: 0 });
      await adapter.deleteCollection({ name });
    });

    it("reads stored texts and vectors with the index reader", async () => {
      const adapter = await makeAdapter();
      const name = collectionName("index-reader");
      await adapter.createCollection({ name, distanceMetric: "l2" });
      const store = adapter.vectorStore(name, dummyEmbeddings);
      const vectors = [[1, 2], [3, 4]];
      await store.addVectors(vectors, [
        new Document({ id: "reader-1", pageContent: "stored one", metadata: { sourcePath: "/data/a.txt", chunkIndex: 0 } }),
        new Document({ id: "reader-2", pageContent: "stored two", metadata: { sourcePath: "/data/a.txt", chunkIndex: 1 } }),
      ], { ids: ["reader-1", "reader-2"] });

      const reader = adapter.openIndexReader(name);
      const listed = await reader.listChunks();
      assert.deepEqual(new Set(listed.map((chunk) => chunk.id)), new Set(["reader-1", "reader-2"]));
      for (const chunk of listed) {
        assert.equal(chunk.metadata.sourcePath, "/data/a.txt");
      }
      assert.equal(await reader.count?.(), 2);
      const stored = await reader.getChunks(["reader-1", "reader-2", "missing"]);
      assert.deepEqual([...stored.keys()], ["reader-1", "reader-2"]);
      assert.equal(stored.get("reader-1")?.document, "stored one");
      assert.deepEqual(stored.get("reader-1")?.embedding, vectors[0]);
      assert.equal(stored.get("reader-2")?.document, "stored two");
      assert.deepEqual(stored.get("reader-2")?.embedding, vectors[1]);
      assert.equal(stored.has("missing"), false);
      await adapter.deleteCollection({ name });
    });

    it("answers a heartbeat", async () => {
      const adapter = await makeAdapter();
      await adapter.heartbeat();
      await adapter.heartbeat({ timeoutMs: 5_000 });
    });
  });
}
