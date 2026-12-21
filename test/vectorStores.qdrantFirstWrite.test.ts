import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Document } from "@langchain/core/documents";
import type { EmbeddingsInterface } from "@langchain/core/embeddings";
import { QdrantClient } from "@qdrant/js-client-rest";
import { loadConfig } from "../src/config.js";
import { createQdrantVectorStoreAdapter } from "../src/vectorStores/qdrant.js";

// The race behind the Qdrant integration test's occasional failure: two writers meet an empty collection, one
// drops it and makes it again with the write's dimension, and the other's read of the collection lands in that
// gap and is told the collection does not exist. The integration file starts its writers together and reaches
// the window by chance; this file reaches it on every run, because the order is the test's: the stand-in holds
// the re-creation until the second writer has started, so a read that sits outside the one step per collection
// meets a collection that is gone, every time. A stand-in rather than a live Qdrant: the race is the order of
// the adapter's client calls, not the database's answers, so this runs in the unit suite — no Docker, no
// network — on every commit, and the live file keeps checking the real server's shapes.
describe("vectorStores.qdrant: the first write of an empty collection", () => {
  /** The collection as the stand-in holds it: its vector size, its metric's Qdrant name and its point count. */
  type FakeCollection = { size: number; distance: string; points: number };

  /**
   * A stand-in for Qdrant over the handful of client calls the write path makes. It keeps the two things the
   * adapter's contract relies on: a collection that is gone answers `getCollection`, `count` and
   * `deleteCollection` with the 404 the real server answers (the shape the adapter's error conversion reads),
   * and a collection's vector size comes from its creation. The re-creation — any `createCollection` whose size
   * is not the 1-dimensional placeholder — is held on `recreate` until the test releases it, so the collection
   * stays dropped for exactly as long as the test wants.
   */
  function standInQdrant() {
    const collections = new Map<string, FakeCollection>();
    let droppedResolve = () => {};
    let recreateResolve = () => {};
    const dropped = new Promise<void>((resolve) => { droppedResolve = resolve; });
    const recreate = new Promise<void>((resolve) => { recreateResolve = resolve; });
    // The real client's ApiError shape: a status, and the server's message inside it.
    const notFound = (collection: string): Error => Object.assign(
      new Error(`Collection \`${collection}\` doesn't exist!`),
      { status: 404, data: { status: { error: `Collection \`${collection}\` doesn't exist!` } } },
    );
    return {
      collections,
      /** Resolves when the collection has been dropped; the test starts the second writer after it. */
      dropped,
      /** Lets the held re-creation go on. */
      releaseRecreate: recreateResolve,
      client: {
        async getCollection(collection: string) {
          const found = collections.get(collection);
          if (!found) throw notFound(collection);
          return { config: { params: { vectors: { size: found.size, distance: found.distance } } } };
        },
        async count(collection: string) {
          const found = collections.get(collection);
          if (!found) throw notFound(collection);
          return { count: found.points };
        },
        async createCollection(collection: string, config: { vectors: { size: number; distance: string } }) {
          if (config.vectors.size !== 1) await recreate;
          collections.set(collection, { size: config.vectors.size, distance: config.vectors.distance, points: 0 });
        },
        async deleteCollection(collection: string) {
          if (!collections.delete(collection)) throw notFound(collection);
          droppedResolve();
        },
        async createPayloadIndex() {},
        async upsert(collection: string, params: { points: unknown[] }) {
          const found = collections.get(collection);
          if (!found) throw notFound(collection);
          found.points += params.points.length;
        },
      },
    };
  }

  it("a writer that meets the drop and re-make of the collection waits for the step, and every point is written", async () => {
    const stand = standInQdrant();
    // The stand-in takes the place of the client's methods for the run; the real ones go back afterwards.
    const stubbed: Array<[keyof QdrantClient, (...args: never[]) => Promise<unknown>]> = [
      ["getCollection", stand.client.getCollection],
      ["count", stand.client.count],
      ["createCollection", stand.client.createCollection],
      ["deleteCollection", stand.client.deleteCollection],
      ["createPayloadIndex", stand.client.createPayloadIndex],
      ["upsert", stand.client.upsert],
    ];
    const originals = new Map<string, unknown>();
    for (const [method, implementation] of stubbed) {
      originals.set(method as string, QdrantClient.prototype[method] as unknown);
      (QdrantClient.prototype as unknown as Record<string, unknown>)[method as string] = implementation;
    }
    try {
      const adapter = createQdrantVectorStoreAdapter(loadConfig({ RAG_VECTOR_STORE: "qdrant", RAG_QDRANT_URL: "http://qdrant.internal:6333" }));
      const name = "rag_default_firstwrite_v1";
      await adapter.createCollection({ name, distanceMetric: "ip" });
      const embeddings = {
        embedDocuments: async (texts: string[]) => texts.map(() => [0]),
        embedQuery: async () => [0],
      } as unknown as EmbeddingsInterface;
      const store = adapter.vectorStore(name, embeddings);
      const write = (slice: number) => store.addVectors(
        [[slice, 1, 0], [slice, 0, 1]],
        [0, 1].map((offset) => new Document({ pageContent: `s${slice}-${offset}`, metadata: { chunkIndex: slice * 2 + offset } })),
        { ids: [`s${slice}-0`, `s${slice}-1`] },
      );

      // The first writer reaches the dimension step: it reads the empty collection, drops it, and is held
      // before making it again with the write's size — the collection is gone from here on, for as long as
      // the test wants.
      const first = write(0);
      await stand.dropped;
      // The second writer starts inside the gap. A writer whose read of the collection sits outside the one
      // step per collection reads it here and is told it does not exist; the one inside the step waits on the
      // first writer's step. The read is issued as the call starts (the stand-in is already entered), so this
      // does not depend on the machine's speed.
      const second = write(1);
      stand.releaseRecreate();

      const outcomes = await Promise.allSettled([first, second]);
      for (const [writer, outcome] of outcomes.entries()) {
        assert.equal(
          outcome.status,
          "fulfilled",
          `writer ${writer} did not write: ${outcome.status === "rejected" ? `${(outcome.reason as Error).name}: ${(outcome.reason as Error).message}` : "unknown"}`,
        );
      }
      assert.deepEqual(await adapter.assertReadable({ name }), { count: 4 });
      assert.deepEqual(stand.collections.get(name), { size: 3, distance: "Dot", points: 4 });
    } finally {
      for (const [method, original] of originals) {
        (QdrantClient.prototype as unknown as Record<string, unknown>)[method] = original;
      }
    }
  });
});
