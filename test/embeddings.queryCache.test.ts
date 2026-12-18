import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { config } from "../src/config.js";
import {
  embedQueryWithStages,
  getEmbeddings,
  QueryEmbeddingCache,
} from "../src/embeddings/index.js";
import { EmbeddingScheduler } from "../src/embeddings/scheduler.js";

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

describe("EmbeddingScheduler query cache callbacks", () => {
  it("sends two identical searches that wait together as one text and stores it once", async () => {
    const sent: string[][] = [];
    let releaseDocument!: () => void;
    const heldDocument = new Promise<void>((resolve) => { releaseDocument = resolve; });
    // Exclusive, like the built-in model: the search waits for the index batch that is running.
    const scheduler = new EmbeddingScheduler(async (texts, kind) => {
      sent.push([...texts]);
      if (kind === "document") await heldDocument;
      return texts.map(() => [0.5, 0.5]);
    }, { exclusive: true });

    const document = scheduler.embedDocuments(["a chunk being indexed"]);
    await Promise.resolve();
    let stored = 0;
    const onResolved = () => { stored += 1; };
    const first = scheduler.embedQuery("what is a chunk?", { onResolved });
    const second = scheduler.embedQuery("what is a chunk?", { onResolved });
    assert.deepEqual(sent, [["a chunk being indexed"]], "both searches wait for the index batch");

    releaseDocument();
    const vectors = await Promise.all([first, second, document]);

    assert.deepEqual(sent, [["a chunk being indexed"], ["what is a chunk?"]], "one text went for the two searches");
    assert.deepEqual(vectors[0], [0.5, 0.5]);
    assert.deepEqual(vectors[1], [0.5, 0.5], "the second caller gets its own vector");
    assert.notEqual(vectors[0], vectors[1]);
    assert.equal(stored, 1, "the shared row reaches the cache once, not once per caller");
  });
});

