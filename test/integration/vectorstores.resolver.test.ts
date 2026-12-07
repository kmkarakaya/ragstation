import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { createVectorStoreResolver } from "../../src/vectorstores/resolver.js";
import type { VectorStoreSettings } from "../../src/vectorstores/settings.js";
import type { VectorStore, VectorStoreChunk } from "../../src/vectorstores/types.js";

/**
 * The resolver with the REAL Milvus and Weaviate clients, both used for the first time at the same moment (a server
 * whose first requests after a start hit two stores at once). Both clients are gRPC libraries that load on first use:
 * set RAG_TEST_MILVUS_URL and RAG_TEST_WEAVIATE_URL (+ RAG_TEST_WEAVIATE_GRPC_URL), otherwise skipped.
 *
 * This file must not import an adapter: node:test runs each file in its own process, so here the client modules are
 * really loaded by the resolver's first calls.
 */
const milvusAddress = process.env.RAG_TEST_MILVUS_URL;
const weaviateUrl = process.env.RAG_TEST_WEAVIATE_URL;
const weaviateGrpcUrl = process.env.RAG_TEST_WEAVIATE_GRPC_URL;
const skip = milvusAddress && weaviateUrl ? false : "RAG_TEST_MILVUS_URL and RAG_TEST_WEAVIATE_URL are not both set";

describe("resolver: Milvus and Weaviate first used at the same moment", { skip }, () => {
  const settings: VectorStoreSettings[] = [
    { id: "milvus", kind: "milvus", label: "Milvus", address: milvusAddress ?? "" },
    { id: "weaviate", kind: "weaviate", label: "Weaviate", url: weaviateUrl ?? "", ...(weaviateGrpcUrl ? { grpcUrl: weaviateGrpcUrl } : {}) },
  ];
  const resolver = createVectorStoreResolver({ vectorStores: settings });
  const stamp = process.hrtime.bigint().toString(36);
  const names = [0, 1, 2].map((n) => `rag_default_resolver-0a1b2c3d4e_${stamp}_${n}`);
  const stores = (): VectorStore[] => [resolver.get("milvus"), resolver.get("weaviate")];

  after(async () => {
    for (const store of stores()) for (const name of names) await store.dropIndex(name, { timeoutMs: 30_000 }).catch(() => undefined);
    await resolver.close();
  });

  const chunk = (i: number): VectorStoreChunk => ({
    id: `file:3fa9c2b1d4e5:0:${i}`,
    text: `chunk ${i}`,
    vector: [1, i / 10, 0.5, -0.25],
    metadata: { sourcePath: `/data/file-${i % 2}.md`, chunkIndex: i },
  });

  it("loads both clients on concurrent first calls and keeps every call's answer with its own store", async () => {
    const budget = { timeoutMs: 60_000 };
    // First use of both stores, several calls each, all started in the same tick.
    const first = await Promise.all(stores().flatMap((store) => [
      store.ping(budget),
      store.hasIndex(names[0], budget),
      store.ping(budget),
    ]));
    assert.equal(typeof (first[0] as { latencyMs: number }).latencyMs, "number", "Milvus answers");
    assert.equal(typeof (first[3] as { latencyMs: number }).latencyMs, "number", "Weaviate answers");
    assert.equal(first[1], false);
    assert.equal(first[4], false);
    assert.deepEqual(stores().map((store) => store.kind), ["milvus", "weaviate"]);

    // The same indexes in both stores, written and read at once: a different number of chunks per store and index.
    await Promise.all(stores().flatMap((store) => names.map((name) => store.createIndex({ name, metric: "cosine", dimensions: 4 }, budget))));
    const sizes = (store: VectorStore, n: number) => (store.kind === "milvus" ? 3 : 7) + n;
    await Promise.all(stores().flatMap((store) => names.map((name, n) => (
      store.upsert(name, Array.from({ length: sizes(store, n) }, (_, i) => chunk(i)), budget)
    ))));
    const counts = await Promise.all(stores().flatMap((store) => names.map((name) => store.count(name, budget))));
    assert.deepEqual(counts, stores().flatMap((store) => names.map((_, n) => sizes(store, n))));
    const nearest = await Promise.all(stores().flatMap((store) => names.map((name) => store.query(name, chunk(2).vector, 1, budget))));
    for (const result of nearest) assert.equal(result[0]?.id, chunk(2).id);
    const deleted = await Promise.all(stores().map((store) => store.deleteWhereEquals(names[0], "sourcePath", "/data/file-1.md", budget)));
    assert.deepEqual(deleted.map((result) => result.ids.length), [1, 3]);
  });

  it("a missing index is not_found in both, asked at the same moment", async () => {
    const results = await Promise.allSettled(stores().map((store) => store.count(`rag_default_resolver-0a1b2c3d4e_${stamp}_none`, { timeoutMs: 30_000 })));
    assert.deepEqual(results.map((result) => (result.status === "rejected" ? (result.reason as { kind?: string }).kind : "resolved")), ["not_found", "not_found"]);
  });
});

describe("resolver: an unreachable Milvus next to a working Weaviate, first used at the same moment", { skip }, () => {
  const resolver = createVectorStoreResolver({
    vectorStores: [
      { id: "milvus", kind: "milvus", label: "Milvus", address: "127.0.0.1:1" },
      { id: "weaviate", kind: "weaviate", label: "Weaviate", url: weaviateUrl ?? "", ...(weaviateGrpcUrl ? { grpcUrl: weaviateGrpcUrl } : {}) },
    ],
  });
  after(() => resolver.close());

  it("fails one as unreachable within its budget and answers the other", async () => {
    const started = Date.now();
    const [milvus, weaviate] = await Promise.allSettled([
      resolver.get("milvus").ping({ timeoutMs: 5_000 }),
      resolver.get("weaviate").ping({ timeoutMs: 5_000 }),
    ]);
    assert.equal(milvus.status === "rejected" ? (milvus.reason as { kind?: string }).kind : "resolved", "unreachable");
    assert.equal(weaviate.status, "fulfilled", weaviate.status === "rejected" ? String(weaviate.reason) : "");
    assert.ok(Date.now() - started <= 5_500, `answered after ${Date.now() - started} ms`);
  });
});
