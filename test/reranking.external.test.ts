import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RerankRequest } from "../src/reranking/builtinReranker.js";
import {
  clearRerankServiceLimits,
  makeExternalRerankRunner,
  setRerankServiceLimit,
  type RerankServiceConnection,
} from "../src/reranking/externalReranker.js";
import { resolveRerankRunner } from "../src/reranking/services.js";

/**
 * The external reranker: a service's client in the shape Jina, Cohere and the OpenAI-compatible serving
 * stacks share, with the built-in reranker's own failure contract — a search is never failed by its
 * reranker, only the client's own abort is thrown.
 */

const CONNECTION: RerankServiceConnection = {
  serviceId: "svc-1",
  baseUrl: "http://reranker.local/v1",
  apiKey: "secret-key-123",
  maxParallelRequests: 1,
  version: "v1",
};

function request(overrides: Partial<RerankRequest> = {}): RerankRequest {
  return {
    model: "jina-reranker-v2-base-multilingual",
    query: "q",
    texts: ["a", "abcd", "ab"],
    cacheDir: "/unused",
    queueTimeoutMs: 50,
    timeoutMs: 200,
    ...overrides,
  };
}

/** A fake fetch answering the shared shape, scoring by text length descending (abcd > ab > a). */
function okFetch(captured: { url?: string; body?: unknown; headers?: unknown } = {}) {
  return async (url: unknown, init?: { body?: unknown; headers?: unknown }) => {
    captured.url = String(url);
    captured.body = JSON.parse(String(init?.body));
    captured.headers = init?.headers;
    return new Response(JSON.stringify({
      results: [
        { index: 1, relevance_score: 0.9 },
        { index: 2, relevance_score: 0.5 },
        { index: 0, relevance_score: 0.1 },
      ],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
}

describe("makeExternalRerankRunner", () => {
  it("POSTs the shared shape to {baseUrl}/rerank and maps scores back to input order", async () => {
    const captured: { url?: string; body?: { model?: string; query?: string; documents?: string[]; top_n?: number }; headers?: { Authorization?: string } } = {};
    const runner = makeExternalRerankRunner(CONNECTION, { fetch: okFetch(captured) as never });
    const outcome = await runner(request());

    assert.equal(captured.url, "http://reranker.local/v1/rerank");
    assert.deepEqual(captured.body, {
      model: "jina-reranker-v2-base-multilingual",
      query: "q",
      documents: ["a", "abcd", "ab"],
      top_n: 3,
    });
    assert.equal(captured.headers?.Authorization, `Bearer secret-key-123`);
    assert.deepEqual(outcome, { applied: true, scores: [0.1, 0.9, 0.5] });
  });

  it("sends no Authorization header without a key", async () => {
    const captured: { headers?: Record<string, string> } = {};
    const runner = makeExternalRerankRunner({ ...CONNECTION, apiKey: undefined }, { fetch: okFetch(captured) as never });
    await runner(request());
    assert.equal(captured.headers && "Authorization" in captured.headers, false);
  });

  it("an unreachable service is a failed outcome, never a thrown search error", async () => {
    const runner = makeExternalRerankRunner(CONNECTION, {
      fetch: (() => Promise.reject(new Error("connect ECONNREFUSED secret-key-123 inside"))) as never,
    });
    const outcome = await runner(request());
    assert.equal(outcome.applied, false);
    if (!outcome.applied) {
      assert.equal(outcome.reason, "failed");
      // The key is redacted from the error text.
      assert.ok(!outcome.error?.includes("secret-key-123"), `key leaked: ${outcome.error}`);
    }
  });

  it("a 401 is a failed outcome naming the key rejection", async () => {
    const runner = makeExternalRerankRunner(CONNECTION, {
      fetch: (() => Promise.resolve(new Response("unauthorized", { status: 401 }))) as never,
    });
    const outcome = await runner(request());
    assert.equal(outcome.applied, false);
    if (!outcome.applied) assert.match(outcome.error ?? "", /rejected the API key/);
  });

  it("a malformed answer is a failed outcome, not a crash", async () => {
    const runner = makeExternalRerankRunner(CONNECTION, {
      fetch: (() => Promise.resolve(new Response(JSON.stringify({ unexpected: true }), { status: 200 }))) as never,
    });
    const outcome = await runner(request());
    assert.equal(outcome.applied, false);
    if (!outcome.applied) assert.match(outcome.error ?? "", /not the shared shape/);
  });

  it("fewer scores than texts is a failed outcome", async () => {
    const runner = makeExternalRerankRunner(CONNECTION, {
      fetch: (() => Promise.resolve(new Response(JSON.stringify({
        results: [{ index: 0, relevance_score: 0.5 }],
      }), { status: 200 }))) as never,
    });
    const outcome = await runner(request());
    assert.equal(outcome.applied, false);
    if (!outcome.applied) assert.match(outcome.error ?? "", /not 3/);
  });

  it("a slow service is the timeout reason", async () => {
    const runner = makeExternalRerankRunner(CONNECTION, {
      fetch: ((url: string, init?: { signal?: AbortSignal }) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
      })) as never,
    });
    const outcome = await runner(request({ timeoutMs: 30 }));
    assert.equal(outcome.applied, false);
    if (!outcome.applied) assert.equal(outcome.reason, "timeout");
  });

  it("the client's own abort is thrown, never a fallback", async () => {
    const controller = new AbortController();
    const runner = makeExternalRerankRunner(CONNECTION, {
      fetch: ((url: string, init?: { signal?: AbortSignal }) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
      })) as never,
    });
    const pending = runner(request({ signal: controller.signal, timeoutMs: 5000 }));
    controller.abort(new Error("client went away"));
    await assert.rejects(pending);
  });

  it("a full queue is the busy reason", async () => {
    clearRerankServiceLimits();
    setRerankServiceLimit("svc-1", 1);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const runner = makeExternalRerankRunner(CONNECTION, {
      fetch: (async () => {
        await gate;
        return new Response(JSON.stringify({ results: [
          { index: 0, relevance_score: 0.1 }, { index: 1, relevance_score: 0.9 }, { index: 2, relevance_score: 0.5 },
        ] }), { status: 200 });
      }) as never,
    });
    const first = runner(request({ queueTimeoutMs: 5000 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await runner(request({ queueTimeoutMs: 20 }));
    assert.deepEqual(second, { applied: false, reason: "busy" });
    release();
    assert.equal((await first).applied, true);
    clearRerankServiceLimits();
  });
});

describe("resolveRerankRunner", () => {
  it("a deleted service reranks nothing: every call is the honest failure outcome", async () => {
    const runner = await resolveRerankRunner({
      registry: { getRerankService: async () => null },
      context: { tenantId: "t", userId: "u" } as never,
      serviceId: "gone",
    });
    const outcome = await runner(request());
    assert.equal(outcome.applied, false);
    if (!outcome.applied) {
      assert.equal(outcome.reason, "failed");
      assert.match(outcome.error ?? "", /does not exist/);
    }
  });
});
