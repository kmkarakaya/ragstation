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
      await assert.rejects(() => adapter.distinctSourcePaths({ collectionName: name }), notFound);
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
      await assert.rejects(() => adapter.distinctSourcePaths({ collectionName: collectionName("unreachable") }), unreachable);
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

    it("searches within one file and within several, and never returns another file's chunks", async () => {
      // The filter comes from the adapter (`searchFilter`) and goes into the store's search, so what the
      // database keeps is what the search ranks: the k are the k closest of the named files alone.
      const adapter = await makeAdapter();
      const name = collectionName("files");
      await adapter.createCollection({ name, distanceMetric: "cosine" });
      // Five files, the first of them in two chunks, so a file's chunks all come back together. The five vectors
      // are five different distances from the query below, so the closest ones of any set of them are unambiguous.
      const vectors = [[1, 0, 0], [0.9, 0.1, 0], [0.5, 0.866, 0], [0, 0, 1], [0.2, 0.8, 0]];
      const files = ["/data/a.txt", "/data/a.txt", "/data/b.txt", "hr/policies/leave.txt", "/data/ünitled 1.txt"];
      const store = adapter.vectorStore(name, dummyEmbeddings);
      await store.addVectors(
        vectors,
        files.map((sourcePath, index) => new Document({
          id: `files-${index}`,
          pageContent: `chunk of ${sourcePath} ${index}`,
          metadata: { sourcePath, documentId: `doc-${sourcePath}-${index}`, chunkIndex: index },
        })),
        { ids: files.map((_, index) => `files-${index}`) },
      );

      const query = [1, 1, 0];
      const search = async (sourcePaths: readonly string[], k: number) => {
        const filter = await adapter.searchFilter({ collectionName: name, sourcePaths });
        return store.similaritySearchVectorWithScore(query, k, filter);
      };

      // One file: only its chunks, each one present.
      const one = await search(["/data/a.txt"], 10);
      assert.deepEqual(one.map(([document]) => document.id).sort(), ["files-0", "files-1"]);
      // Several files at once: every one of them in the results, no other file.
      const several = await search(["/data/a.txt", "hr/policies/leave.txt"], 10);
      assert.deepEqual(several.map(([document]) => document.id).sort(), ["files-0", "files-1", "files-3"]);
      // A file with no chunks of its own next to files that have some: no error, and nothing of the missing one.
      const withMissing = await search(["/data/a.txt", "/data/nothing-here.txt"], 10);
      assert.deepEqual(withMissing.map(([document]) => document.id).sort(), ["files-0", "files-1"]);
      // Names with spaces, Turkish letters and a sub-folder are matched as they are stored.
      const awkward = await search(["/data/ünitled 1.txt", "hr/policies/leave.txt"], 10);
      assert.deepEqual(awkward.map(([document]) => document.id).sort(), ["files-3", "files-4"]);
      // k and the order by distance are kept: the k closest of the *named* files, ascending — the chunks that
      // really are the closest ones of those files, not the closest ones of the collection and not the last k.
      const distanceOf = (index: number) => canonicalDistance("cosine", query, vectors[index]!);
      /** The chunk indexes of these files, closest first (a tie is broken by the index, so the order is defined). */
      const closestOf = (indexes: readonly number[]) =>
        [...indexes].sort((left, right) => distanceOf(left) - distanceOf(right) || left - right);
      const closestIds = (indexes: readonly number[], k: number) => closestOf(indexes).slice(0, k).map((index) => `files-${index}`);
      // With the query [1,1,0] the five chunks are five distances from it (cosine, 1 − cos): chunk 2 is 0.034,
      // chunk 4 is 0.143, chunk 1 is 0.219, chunk 0 is 0.293 and chunk 3 is 1.000, so the collection's own order
      // is 2, 4, 1, 0, 3. The two cases below ask for k = 2 of files whose two closest are **not** that order.
      // Pinned here, so the comments and the vectors cannot drift apart.
      assert.deepEqual(closestIds([0, 1, 2, 3, 4], 2), ["files-2", "files-4"], "the collection's two closest chunks");
      // b.txt holds chunk 2 (the closest chunk of the collection) and leave.txt holds chunk 3 (the farthest), so
      // asking for two of those two files answers both, 2 then 3. A database that took the collection's two
      // closest first and filtered afterwards would answer one of the two here: chunk 4 is in no named file.
      assert.deepEqual(closestIds([2, 3], 2), ["files-2", "files-3"]);
      const farther = await search(["/data/b.txt", "hr/policies/leave.txt"], 2);
      assert.deepEqual(farther.map(([document]) => document.id), closestIds([2, 3], 2));
      // a.txt, b.txt and leave.txt hold chunks 0, 1, 2 and 3, whose two closest are 2 (0.034) and 1 (0.219): those
      // two come back, 2 then 1 in that order. The collection's second-closest chunk (4, 0.143) is in none of the
      // named files, so the answer is not the collection's top two — and a database that ranked the collection
      // first and filtered afterwards would answer one chunk here, not two.
      assert.deepEqual(closestIds([0, 1, 2, 3], 2), ["files-2", "files-1"]);
      const limited = await search(["/data/a.txt", "/data/b.txt", "hr/policies/leave.txt"], 2);
      assert.deepEqual(limited.map(([document]) => document.id), closestIds([0, 1, 2, 3], 2));
      for (const [document, distance] of [...farther, ...limited]) {
        const index = Number(document.id!.replace("files-", ""));
        const expected = distanceOf(index);
        assert.ok(Math.abs(distance - expected) <= 1e-5, `${document.id}: ${distance} != ${expected}`);
      }
      assert.ok(farther[0]![1] <= farther[1]![1] && limited[0]![1] <= limited[1]![1], "results are not ascending by distance");
      await adapter.deleteCollection({ name });
    });

    it("searches with the largest file list a request may carry, without losing a named file", async () => {
      // `maxSearchFiles` allows 200 names; the filter takes them all and the database still answers with the
      // chunks of the named files that exist.
      const adapter = await makeAdapter();
      const name = collectionName("files-200");
      await adapter.createCollection({ name, distanceMetric: "l2" });
      const named = ["/data/a.txt", "/data/b.txt"];
      const list = [...named, ...Array.from({ length: 198 }, (_, index) => `/data/unnamed-${index}.txt`)];
      assert.equal(list.length, 200);
      const store = adapter.vectorStore(name, dummyEmbeddings);
      await store.addVectors([[1, 0], [0, 1], [1, 1]], [
        new Document({ id: "many-0", pageContent: "a", metadata: { sourcePath: "/data/a.txt", chunkIndex: 0 } }),
        new Document({ id: "many-1", pageContent: "b", metadata: { sourcePath: "/data/b.txt", chunkIndex: 0 } }),
        new Document({ id: "many-2", pageContent: "c", metadata: { sourcePath: "/data/not-named.txt", chunkIndex: 0 } }),
      ], { ids: ["many-0", "many-1", "many-2"] });

      const filter = await adapter.searchFilter({ collectionName: name, sourcePaths: list });
      const results = await store.similaritySearchVectorWithScore([1, 1], 10, filter);
      assert.deepEqual(results.map(([document]) => document.id).sort(), ["many-0", "many-1"]);
      await adapter.deleteCollection({ name });
    });

    it("does not carry a file's chunks from one collection into another with the same name", async () => {
      const adapter = await makeAdapter();
      const first = collectionName("files-a");
      const second = collectionName("files-b");
      for (const name of [first, second]) await adapter.createCollection({ name, distanceMetric: "l2" });
      const storeOf = (name: string) => adapter.vectorStore(name, dummyEmbeddings);
      // Both collections hold a file under the same path; only the first one's chunks may come back.
      await storeOf(first).addVectors([[1, 0]], [new Document({ id: "same-1", pageContent: "of the first", metadata: { sourcePath: "/data/same.txt", chunkIndex: 0 } })], { ids: ["same-1"] });
      await storeOf(second).addVectors([[0, 1]], [new Document({ id: "same-2", pageContent: "of the second", metadata: { sourcePath: "/data/same.txt", chunkIndex: 0 } })], { ids: ["same-2"] });

      const filter = await adapter.searchFilter({ collectionName: second, sourcePaths: ["/data/same.txt"] });
      const results = await storeOf(second).similaritySearchVectorWithScore([1, 0], 5, filter);
      assert.deepEqual(results.map(([document]) => document.id), ["same-2"]);
      const other = await storeOf(first).similaritySearchVectorWithScore([0, 1], 5, filter);
      assert.deepEqual(other.map(([document]) => document.id), ["same-1"]);
      // A file the second collection does not hold answers nothing, not the first collection's chunks.
      const emptyFilter = await adapter.searchFilter({ collectionName: second, sourcePaths: ["/data/only-first.txt"] });
      assert.deepEqual(await storeOf(second).similaritySearchVectorWithScore([1, 0], 5, emptyFilter), []);
      await adapter.deleteCollection({ name: first });
      await adapter.deleteCollection({ name: second });
    });

    it("refuses a search that names no file, on every database", async () => {
      // "These files, none of them" must never become "every file" through a filter a database reads as no filter.
      const adapter = await makeAdapter();
      await assert.rejects(
        () => adapter.searchFilter({ collectionName: collectionName("files-empty"), sourcePaths: [] }),
        /at least one file/,
      );
    });

    it("searches within metadata conditions: equality, lists, ranges and booleans, AND-ed, before the top-k", async () => {
      // The metadata filter is the adapter's second search dimension after the file list: the database narrows the
      // candidates by it and only then ranks them, so the k are the k closest of the chunks that satisfy every
      // condition — never the collection's closest filtered afterwards. The keys here are written verbatim into the
      // chunks' metadata, as the stored keys of a JSON record are in production (the translation is the server's,
      // upstream of the adapter).
      const adapter = await makeAdapter();
      const name = collectionName("metadata");
      await adapter.createCollection({ name, distanceMetric: "cosine" });
      // The five vectors of the file test: distances from [1,1,0] (cosine) are 2: 0.034, 4: 0.143, 1: 0.219,
      // 0: 0.293, 3: 1.000 — so the collection's own order is 2, 4, 1, 0, 3.
      const vectors = [[1, 0, 0], [0.9, 0.1, 0], [0.5, 0.866, 0], [0, 0, 1], [0.2, 0.8, 0]];
      const rows: Array<{ id: string; sourcePath: string; metadata: Record<string, unknown> }> = [
        { id: "meta-0", sourcePath: "/data/a.txt", metadata: { author: "Smith", year: 2022, kind: "article", draft: false } },
        { id: "meta-1", sourcePath: "/data/a.txt", metadata: { author: "Smith", year: 2019, kind: "paper" } },
        // meta-2 is the collection's closest chunk and matches none of the Smith conditions: a database that
        // ranked first and filtered afterwards would answer it or nothing where the matching chunks are the answer.
        { id: "meta-2", sourcePath: "/data/a.txt", metadata: { author: "Jones", year: 2023, kind: "article" } },
        { id: "meta-3", sourcePath: "/data/b.txt", metadata: { author: "Smith", year: 2021, kind: "article" } },
        // meta-4 has no author at all: a condition on author must never return it, whatever the operator.
        { id: "meta-4", sourcePath: "/data/b.txt", metadata: { year: 2022 } },
      ];
      const store = adapter.vectorStore(name, dummyEmbeddings);
      await store.addVectors(
        vectors,
        rows.map((row, index) => new Document({
          id: row.id,
          pageContent: `chunk ${row.id}`,
          metadata: { sourcePath: row.sourcePath, documentId: `doc-${row.id}`, chunkIndex: index, ...row.metadata },
        })),
        { ids: rows.map((row) => row.id) },
      );

      const query = [1, 1, 0];
      const search = async (metadata: Record<string, never> | object, k = 10, sourcePaths?: string[]) => {
        const filter = await adapter.searchFilter({
          collectionName: name,
          metadata: metadata as never,
          ...(sourcePaths ? { sourcePaths } : {}),
        });
        return store.similaritySearchVectorWithScore(query, k, filter);
      };
      const ids = (results: Array<[Document, number]>) => results.map(([document]) => document.id).sort();

      // Equality of a string: the two Smith chunks of the years asked, never Jones, never the chunk without one.
      assert.deepEqual(ids(await search({ author: { op: "eq", value: "Smith" } })), ["meta-0", "meta-1", "meta-3"]);
      // Equality of a number, stored and compared as a number.
      assert.deepEqual(ids(await search({ year: { op: "eq", value: 2022 } })), ["meta-0", "meta-4"]);
      // Equality of a boolean.
      assert.deepEqual(ids(await search({ draft: { op: "eq", value: false } })), ["meta-0"]);
      // A value no chunk carries matches nothing, rather than everything.
      assert.deepEqual(await search({ author: { op: "eq", value: "Nobody" } }), []);
      // List membership.
      assert.deepEqual(ids(await search({ kind: { op: "in", values: ["paper"] } })), ["meta-1"]);
      assert.deepEqual(ids(await search({ kind: { op: "in", values: ["article", "paper"] } })), ["meta-0", "meta-1", "meta-2", "meta-3"]);
      // A range, both bounds: 2021 and 2022 pass, the boundary years 2019 and 2023 do not.
      assert.deepEqual(ids(await search({ year: { op: "range", gte: 2020, lt: 2023 } })), ["meta-0", "meta-3", "meta-4"]);
      // An open range: one bound alone.
      assert.deepEqual(ids(await search({ year: { op: "range", gte: 2023 } })), ["meta-2"]);
      // Several keys are AND-ed: Smith, but only the ones of 2020 on — 2019 falls away.
      assert.deepEqual(ids(await search({ author: { op: "eq", value: "Smith" }, year: { op: "range", gte: 2020 } })), ["meta-0", "meta-3"]);
      // Files and metadata are AND-ed too: Smith across both files, but only a.txt's chunks asked for.
      assert.deepEqual(
        ids(await search({ author: { op: "eq", value: "Smith" } }, 10, ["/data/a.txt"])),
        ["meta-0", "meta-1"],
      );
      // Before the top-k: the closest chunk of the collection is meta-2, which is no Smith chunk. k = 1 with the
      // author condition is meta-1 (the closest *matching* one, at 0.219) — empty or meta-2 would mean the database
      // ranked first and filtered afterwards.
      const first = await search({ author: { op: "eq", value: "Smith" } }, 1);
      assert.deepEqual(first.map(([document]) => document.id), ["meta-1"]);
      const expected = canonicalDistance("cosine", query, vectors[1]!);
      assert.ok(Math.abs(first[0]![1] - expected) <= 1e-5, `meta-1: ${first[0]![1]} != ${expected}`);
      await adapter.deleteCollection({ name });
    });

    it("searches within the negations, absent-or-different on every database", async () => {
      // `ne`/`nin` admit a chunk that does not carry the field at all — the semantics the live databases were
      // probed for before the operators shipped (`src/metadataFilter.ts`). A database that instead asked for the
      // field to be present would answer every case here without meta-4, and one that errored on a present
      // property's negation would fail the search: both are a difference in retrieval, not a cosmetic one.
      const adapter = await makeAdapter();
      const name = collectionName("metadata-negations");
      await adapter.createCollection({ name, distanceMetric: "cosine" });
      const vectors = [[1, 0, 0], [0.9, 0.1, 0], [0.5, 0.866, 0], [0, 0, 1], [0.2, 0.8, 0]];
      const rows: Array<{ id: string; metadata: Record<string, unknown> }> = [
        { id: "neg-0", metadata: { author: "Smith", year: 2022, kind: "article", draft: false } },
        { id: "neg-1", metadata: { author: "Smith", year: 2019, kind: "paper" } },
        { id: "neg-2", metadata: { author: "Jones", year: 2023, kind: "article" } },
        { id: "neg-3", metadata: { author: "Smith", year: 2021, kind: "article" } },
        // neg-4 carries neither author nor kind nor draft: every negation of those keys must admit it.
        { id: "neg-4", metadata: { year: 2022 } },
      ];
      const store = adapter.vectorStore(name, dummyEmbeddings);
      await store.addVectors(
        vectors,
        rows.map((row, index) => new Document({
          id: row.id,
          pageContent: `chunk ${row.id}`,
          metadata: { sourcePath: "/data/a.txt", documentId: `doc-${row.id}`, chunkIndex: index, ...row.metadata },
        })),
        { ids: rows.map((row) => row.id) },
      );
      const query = [1, 1, 0];
      const search = async (metadata: object, k = 10) => {
        const filter = await adapter.searchFilter({ collectionName: name, metadata: metadata as never });
        return store.similaritySearchVectorWithScore(query, k, filter);
      };
      const ids = (results: Array<[Document, number]>) => results.map(([document]) => document.id).sort();

      // ne of a string: Jones differs, the authorless chunk is absent — both admitted; the Smiths are not.
      assert.deepEqual(ids(await search({ author: { op: "ne", value: "Smith" } })), ["neg-2", "neg-4"]);
      // ne of a value no chunk holds admits everything, absent-or-different taken literally.
      assert.deepEqual(ids(await search({ author: { op: "ne", value: "Nobody" } })), ["neg-0", "neg-1", "neg-2", "neg-3", "neg-4"]);
      // ne of a boolean: neg-0 carries draft=false, so it is the one the negation of `false` excludes.
      assert.deepEqual(ids(await search({ draft: { op: "ne", value: false } })), ["neg-1", "neg-2", "neg-3", "neg-4"]);
      // nin: every kind is article or paper, so only the chunk without a kind is none of them.
      assert.deepEqual(ids(await search({ kind: { op: "nin", values: ["article", "paper"] } })), ["neg-4"]);
      // nin of numbers, typed: the years 2019 and 2021 fall away, whatever their type would compare as text.
      assert.deepEqual(ids(await search({ year: { op: "nin", values: [2019, 2021] } })), ["neg-0", "neg-2", "neg-4"]);
      // A negation AND-ed with a positive condition: not Smith *and* the year 2022 — neg-2 fails the year.
      assert.deepEqual(
        ids(await search({ author: { op: "ne", value: "Smith" }, year: { op: "eq", value: 2022 } })),
        ["neg-4"],
      );
      // Before the top-k, as with the positive operators: k = 2 of author≠Smith is the closest *admitted* pair —
      // neg-2 (0.034) and neg-4 (0.143) — never a Smith chunk that happens to be near.
      const first = await search({ author: { op: "ne", value: "Smith" } }, 2);
      assert.deepEqual(first.map(([document]) => document.id), ["neg-2", "neg-4"]);
      await adapter.deleteCollection({ name });
    });

    it("searches with no filter when neither files nor metadata are given", async () => {
      const adapter = await makeAdapter();
      assert.equal(await adapter.searchFilter({ collectionName: collectionName("no-filter") }), undefined);
      assert.equal(await adapter.searchFilter({ collectionName: collectionName("no-filter"), metadata: {} }), undefined);
    });

    it("gives every stored path once, whatever the number of chunks, and nothing from an empty collection", async () => {
      // What the check of a search that found no chunk reads: the collection's own stored paths, each once, and
      // every one of them — the named document's chunks may be the last ones the database holds.
      const adapter = await makeAdapter();
      const name = collectionName("distinct-paths");
      await adapter.createCollection({ name, distanceMetric: "l2" });
      assert.deepEqual(await adapter.distinctSourcePaths({ collectionName: name }), []);
      const store = adapter.vectorStore(name, dummyEmbeddings);
      await store.addVectors([[1, 0], [0, 1]], [
        new Document({ id: "distinct-0", pageContent: "a", metadata: { sourcePath: "/data/a.txt", chunkIndex: 0 } }),
        new Document({ id: "distinct-1", pageContent: "b", metadata: { sourcePath: "/data/hr/b.txt", chunkIndex: 1 } }),
      ], { ids: ["distinct-0", "distinct-1"] });

      const paths = await adapter.distinctSourcePaths({ collectionName: name });
      assert.deepEqual([...paths].sort(), ["/data/a.txt", "/data/hr/b.txt"], "every stored path, once");
      await adapter.deleteCollection({ name });
    });

    it("gives every stored path when the collection holds more chunks than one page", async () => {
      // The other-root check answers "re-index, not nothing" only when it has seen every chunk's path: this
      // collection holds more chunks of the *other* files than any read of one page, and the last chunk written is
      // the one that belongs to the document the search names, under another root.
      const adapter = await makeAdapter();
      const name = collectionName("distinct-paths-many");
      await adapter.createCollection({ name, distanceMetric: "l2" });
      // 2_500 chunks: more than the 1_000 objects one read takes on every database here.
      const count = 2_500;
      const store = adapter.vectorStore(name, dummyEmbeddings);
      for (let start = 0; start < count; start += 100) {
        const documents = Array.from({ length: 100 }, (_, offset) => new Document({
          id: `many-${start + offset}`,
          pageContent: `chunk ${start + offset}`,
          metadata: { sourcePath: `/data/other-${start + offset}.txt`, chunkIndex: start + offset },
        }));
        await store.addVectors(documents.map(() => [1, 0]), documents, { ids: documents.map((document) => document.id!) });
      }
      // The named document's chunks come last, after every other chunk of the collection.
      const last = count;
      const documents = [
        new Document({ id: `many-${last}`, pageContent: "named one", metadata: { sourcePath: "/data/leave.pdf", chunkIndex: last } }),
        new Document({ id: `many-${last + 1}`, pageContent: "named two", metadata: { sourcePath: "/data/leave.pdf", chunkIndex: last + 1 } }),
      ];
      await store.addVectors(documents.map(() => [1, 0]), documents, { ids: documents.map((document) => document.id!) });

      const paths = await adapter.distinctSourcePaths({ collectionName: name });
      assert.equal(paths.length, count + 1, "one path per document, and none of the chunks left out");
      assert.ok(paths.includes("/data/leave.pdf"), "the last-written document's path is there, whatever the index holds");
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
