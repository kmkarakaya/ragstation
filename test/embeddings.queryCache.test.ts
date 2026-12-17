import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { config } from "../src/config.js";
import {
  embedQueryWithStages,
  getEmbeddings,
  QueryEmbeddingCache,
} from "../src/embeddings/index.js";

describe("QueryEmbeddingCache", () => {
  it("evicts the least-recently-used entry and refreshes recency on get", () => {
    let clock = 1_000;
    const cache = new QueryEmbeddingCache({ maxEntries: 2, ttlMs: 60_000, now: () => clock });

    cache.set("first", [1, 0]);
    cache.set("second", [0, 1]);
    // Touch "first" so "second" becomes least-recently-used.
    assert.deepEqual(cache.get("first"), [1, 0]);
    cache.set("third", [1, 1]);

    assert.deepEqual(cache.get("first"), [1, 0]);
    assert.equal(cache.get("second"), undefined);
    assert.deepEqual(cache.get("third"), [1, 1]);
    assert.equal(cache.size, 2);
  });

  it("uses exact input, enforces TTL, and returns defensive copies", () => {
    let clock = 1_000;
    const cache = new QueryEmbeddingCache({ maxEntries: 4, ttlMs: 5_000, now: () => clock });

    cache.set("what is RAG?", [0.25, 0.75]);
    const hit = cache.get("what is RAG?");
    assert.deepEqual(hit, [0.25, 0.75]);
    assert.equal(cache.get("  what   is   RAG? "), undefined, "whitespace variants are not silently different embeddings");

    hit![0] = 999;
    assert.deepEqual(cache.get("what is RAG?"), [0.25, 0.75]);

    clock += 5_000;
    assert.equal(cache.get("what is RAG?"), undefined);
  });

  it("bounds retained bytes, prunes expired entries on write, and skips large queries", () => {
    let clock = 1_000;
    const cache = new QueryEmbeddingCache({ maxBytes: 160, maxQueryBytes: 8, ttlMs: 10, now: () => clock });
    cache.set("first", [1, 0]);
    clock += 11;
    cache.set("second", [0, 1]);
    assert.equal(cache.get("first"), undefined);
    assert.equal(cache.size, 1);
    cache.set("third", [1, 1]);
    assert.ok(cache.stats().bytes <= 160);
    cache.set("query too large", [1]);
    assert.equal(cache.get("query too large"), undefined);
  });

  it("caches repeated queries in embedQueryWithStages and still respects AbortSignal", async () => {
    let calls = 0;
    const embeddings = getEmbeddings(
      config,
      {
        provider: "openai-compatible",
        model: "test-embed",
        serviceId: "svc-test",
        connection: {
          serviceId: "svc-test",
          baseUrl: "http://localhost:9999/v1",
          apiKey: "test",
          version: "v1",
        },
      },
      {
        fetch: async () => {
          calls += 1;
          return new Response(
            JSON.stringify({ data: [{ index: 0, embedding: [0.5, 0.5, 0.5] }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    );

    let started = 0;
    const first = await embedQueryWithStages(embeddings, "What is a chunk?", { onStart: () => { started += 1; } });
    const second = await embedQueryWithStages(embeddings, "What is a chunk?", { onStart: () => { started += 1; } });

    assert.deepEqual(first, [0.5, 0.5, 0.5]);
    assert.deepEqual(second, [0.5, 0.5, 0.5]);
    assert.equal(calls, 1, "second identical query hits the LRU cache");
    assert.equal(started, 1, "cache hit skips the embedding stage");

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      embedQueryWithStages(embeddings, "What is a chunk?", { signal: controller.signal }),
      (error: unknown) => error instanceof Error && error.name === "AbortError",
    );
  });

  it("deduplicates an identical query that arrives while the first one is in flight", async () => {
    let calls = 0;
    const embeddings = getEmbeddings(
      config,
      {
        provider: "openai-compatible",
        model: "test-embed-concurrent",
        serviceId: "svc-test",
        connection: {
          serviceId: "svc-test",
          baseUrl: "http://localhost:9999/v1",
          apiKey: "test",
          version: "v1",
        },
      },
      {
        fetch: async () => {
          calls += 1;
          await new Promise((resolve) => setTimeout(resolve, 25));
          return new Response(
            JSON.stringify({ data: [{ index: 0, embedding: [1, 2, 3] }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    );

    const vectors = await Promise.all([
      embeddings.embedQuery("same question"),
      embeddings.embedQuery("same question"),
    ]);
    assert.deepEqual(vectors, [[1, 2, 3], [1, 2, 3]]);
    assert.notEqual(vectors[0], vectors[1], "callers that share one backend row still get independent arrays");
    vectors[0]![0] = 999;
    assert.equal(vectors[1]![0], 1);
    assert.equal(calls, 1);
  });
});
