import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { isVectorStoreError } from "../../src/vectorstores/errors.js";
import { createMilvusVectorStore, loadMilvusSdk, milvusCollectionName } from "../../src/vectorstores/milvus.js";
import type { VectorStore } from "../../src/vectorstores/types.js";
import { describeVectorStoreConformance } from "../helpers/vectorStoreConformance.js";

/**
 * The Milvus adapter against a real Milvus 2.6: set RAG_TEST_MILVUS_URL (e.g. `localhost:19530`), otherwise skipped.
 */
const address = process.env.RAG_TEST_MILVUS_URL;
const skip = address ? false : "RAG_TEST_MILVUS_URL is not set";

describeVectorStoreConformance("milvus", () => createMilvusVectorStore({ address: address ?? "" }), {
  skip,
  makeUnreachable: () => createMilvusVectorStore({ address: "127.0.0.1:1" }),
});

describe("milvus adapter", { skip }, () => {
  const DIMENSIONS = 4;
  let store: VectorStore;
  const created: string[] = [];

  before(() => {
    store = createMilvusVectorStore({ address: address ?? "" });
  });

  after(async () => {
    for (const name of created) await store.dropIndex(name).catch(() => undefined);
    await store.close?.();
  });

  async function createIndex(suffix: string): Promise<string> {
    const name = `rag_default_milvus-0a1b2c3d4e_${process.hrtime.bigint().toString(36)}_${suffix}`;
    created.push(name);
    await store.createIndex({ name, metric: "cosine", dimensions: DIMENSIONS });
    return name;
  }

  const chunk = (id: string, text: string, vector = [1, 0, 0, 0]) => ({
    id,
    text,
    vector,
    metadata: { sourcePath: "/app/data/collections/milvus-0a1b2c3d4e/a.md", chunkIndex: 0 },
  });

  it("limits text by UTF-8 bytes: 20,000 multi-byte characters fit up to 65,535 bytes, longer text is invalid_request", async () => {
    const name = await createIndex("bytes");
    await store.upsert(name, [chunk("two-byte", "ç".repeat(20_000)), chunk("three-byte", "語".repeat(20_000))]);
    await assert.rejects(store.upsert(name, [chunk("four-byte", "😀".repeat(20_000)), chunk("fine", "fine")]), (error: unknown) => {
      assert.ok(isVectorStoreError(error, "invalid_request"), String(error));
      assert.match(error.message, /80000 bytes of text/);
      return true;
    });
    assert.equal(await store.count(name), 2, "nothing of the refused batch was written");
    const stored = await store.getByIds(name, ["three-byte"]);
    assert.equal(stored.get("three-byte")?.text, "語".repeat(20_000));
  });

  // The adapter searches with ef = max(64, topK); Milvus 2.6 itself raises a smaller ef to topK, so this only checks
  // that large topK searches work and come back in order.
  it("returns topK results above 64, ascending", async () => {
    const name = await createIndex("topk");
    const chunks = Array.from({ length: 150 }, (_, i) => chunk(`c:${i}`, `text ${i}`, [1, i / 150, (i % 7) / 7, 0.5]));
    await store.upsert(name, chunks.slice(0, 100));
    await store.upsert(name, chunks.slice(100));
    const results = await store.query(name, [1, 0.5, 0.5, 0.5], 120);
    assert.equal(results.length, 120);
    for (let i = 1; i < results.length; i++) assert.ok(results[i].distance >= results[i - 1].distance - 2e-4, "ascending");
  });

  it("loads a released index again before reading it", async () => {
    const name = await createIndex("released");
    await store.upsert(name, [chunk("a", "alpha")]);
    const { MilvusClient } = await loadMilvusSdk();
    const admin = new MilvusClient({ address: address ?? "" });
    try {
      await admin.releaseCollection({ collection_name: milvusCollectionName(name) });
      assert.equal((await store.query(name, [1, 0, 0, 0], 1))[0]?.id, "a", "the same store reloads it");
      await admin.releaseCollection({ collection_name: milvusCollectionName(name) });
      const fresh = createMilvusVectorStore({ address: address ?? "" });
      try {
        assert.equal(await fresh.count(name), 1, "a new store loads it before its first read");
      } finally {
        await fresh.close?.();
      }
    } finally {
      await admin.closeConnection();
    }
  });

  it("deletes by a sourcePath that needs escaping", async () => {
    const name = await createIndex("escape");
    const path = `/app/data/collections/x/a "quoted" \\ {b} 'c' && rs_id != "".md`;
    await store.upsert(name, [{ ...chunk("q", "quoted"), metadata: { sourcePath: path } }, chunk("other", "other")]);
    const deleted = await store.deleteWhereEquals(name, "sourcePath", path);
    assert.deepEqual(deleted.ids, ["q"]);
    assert.equal(await store.count(name), 1);
  });

  it("reports an unreachable server as unreachable", async () => {
    const offline = createMilvusVectorStore({ address: "127.0.0.1:1" });
    try {
      await assert.rejects(offline.ping({ timeoutMs: 10_000 }), (error: unknown) => isVectorStoreError(error, "unreachable"));
    } finally {
      await offline.close?.();
    }
  });
});
