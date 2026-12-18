import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { ChatOpenAICompletions } from "@langchain/openai";
import type { ChatTarget } from "../src/chat.js";
import { config, type ResolvedConfig } from "../src/config.js";
import { BuiltinEmbeddings } from "../src/embeddings/builtin.js";
import { clearEmbeddingInstances, getEmbeddings, type EmbeddingTarget } from "../src/embeddings/index.js";
import { CallSlots, EmbeddingScheduler, embeddingSchedulers, forgetEmbeddingService, setServiceDocumentLimit } from "../src/embeddings/scheduler.js";
import { Semaphore } from "../src/http/semaphore.js";
import { answerQuestion, clearConcurrencyLimits, concurrencyLimitStates, forgetGenerationLimit, RagQueryError, setGenerationLimit } from "../src/rag.js";
import { fakeVectorStoreAdapter } from "./helpers/fakeVectorStore.js";
import { waitFor } from "./helpers/waitFor.js";

/**
 * Per-service maxParallelRequests: a chat service generates at most that many answers at once (the rest wait in
 * RAGStation's queue, bounded by queueTimeoutMs), an external embedding service gets at most that many index calls
 * at once with the search call beside them, and a changed value applies to the next request without a restart.
 * Fake providers only: nothing depends on a real LLM or embedding server.
 */

const runtimeConfig: ResolvedConfig = { ...config, queueTimeoutMs: 2000, ragTimeoutMs: 10_000 };

mock.method(BuiltinEmbeddings.prototype, "embedQuery", async (_text: string, hooks: { onStart?: () => void } = {}) => {
  hooks.onStart?.();
  return [0.1, 0.2, 0.3];
});
// The vector store every request searches: one hit.
const vectorStoreAdapter = fakeVectorStoreAdapter({
  search: [
    [{ metadata: { documentId: "a", chunkIndex: 0 }, pageContent: "Alpha is the first letter." }, 0.2],
  ] as any,
});

/** The fake LLM: counts answers in progress per service URL and holds each until released. */
const inProgress = new Map<string, number>();
const maxInProgress = new Map<string, number>();
const releases: Array<() => void> = [];
mock.method(ChatOpenAICompletions.prototype, "invoke", async function (this: { clientConfig?: { baseURL?: string } }) {
  const url = this.clientConfig?.baseURL ?? "?";
  inProgress.set(url, (inProgress.get(url) ?? 0) + 1);
  maxInProgress.set(url, Math.max(maxInProgress.get(url) ?? 0, inProgress.get(url)!));
  await new Promise<void>((resolve) => releases.push(resolve));
  inProgress.set(url, inProgress.get(url)! - 1);
  return { content: "Alpha." } as any;
});

function chatTarget(serviceId: string, maxParallelRequests: number, version = "v1"): ChatTarget {
  return {
    source: "tenant",
    serviceId,
    model: "fake-llm",
    connection: { serviceId, baseUrl: `http://${serviceId}.test/v1`, version, maxParallelRequests },
  };
}

function ask(target: ChatTarget, tenantId = "t1", abortSignal?: AbortSignal) {
  return answerQuestion("What is alpha?", {
    collectionName: "limits",
    embeddingProvider: "builtin",
    embeddingModel: "onnx-community/embeddinggemma-2-ONNX",
    runtimeConfig,
    collectionVerified: true,
    chatTarget: target,
    context: { tenantId, userId: "u", requestId: "r" },
    abortSignal,
    vectorStoreAdapter,
  });
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

/** How many answers wait in one chat service's generation queue. */
const waitingCount = (serviceId: string) => concurrencyLimitStates().find((entry) => entry.target.serviceId === serviceId)?.waiting ?? 0;

/**
 * One turn of the event loop, not a budget: the promise chain of a released call reaches the scheduler in
 * microtasks, so a turn is always enough for it. Used only where there is no count to wait for.
 */
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

async function releaseAll() {
  while (releases.length > 0) {
    releases.shift()!();
    await nextTurn();
  }
}

afterEach(async () => {
  await releaseAll();
  clearConcurrencyLimits();
  inProgress.clear();
  maxInProgress.clear();
});

describe("chat service maxParallelRequests", () => {
  it("generates at most maxParallelRequests answers at once per service; another service is not affected", async () => {
    const slow = chatTarget("svc-two", 2);
    const other = chatTarget("svc-one", 1);
    const answers = [ask(slow), ask(slow), ask(slow), ask(slow), ask(other)];
    // The fake LLM records every answer that reaches it, so wait for the three the limits admit instead of
    // for a fixed time: the counts below are then about the limits and not about the machine's speed.
    await waitFor(() => releases.length === 3, "the three answers the two limits admit to reach the fake LLM");
    assert.equal(inProgress.get("http://svc-two.test/v1"), 2, "two at once on the service that allows two");
    assert.equal(inProgress.get("http://svc-one.test/v1"), 1, "the other service runs beside it");
    const state = concurrencyLimitStates().find((entry) => entry.target.serviceId === "svc-two")!;
    assert.deepEqual([state.limit, state.inUse, state.waiting], [2, 2, 2]);
    await releaseAll();
    await Promise.all(answers);
    assert.equal(maxInProgress.get("http://svc-two.test/v1"), 2);
  });

  it("applies a changed maxParallelRequests to the next request, without a restart", async () => {
    const first = [ask(chatTarget("svc-live", 1)), ask(chatTarget("svc-live", 1))];
    await waitFor(() => releases.length === 1, "the first answer to reach the fake LLM");
    assert.equal(inProgress.get("http://svc-live.test/v1"), 1);
    // The admin raised it to 3 (the service's version changes with every edit).
    const more = [ask(chatTarget("svc-live", 3, "v2")), ask(chatTarget("svc-live", 3, "v2"))];
    await waitFor(() => releases.length === 3, "the raised limit to start the waiting and the new answers");
    assert.equal(inProgress.get("http://svc-live.test/v1"), 3, "the waiting request and the new ones start");
    await releaseAll();
    await Promise.all([...first, ...more]);
  });

  it("answers 503 MODEL_BACKPRESSURE (stage generation_queued) after queueTimeoutMs, and an aborted request leaves the queue", async () => {
    const shortConfig = { ...runtimeConfig, queueTimeoutMs: 80 };
    const target = chatTarget("svc-timeout", 1);
    const holder = answerQuestion("hold", {
      collectionName: "limits",
      embeddingProvider: "builtin",
      embeddingModel: "onnx-community/embeddinggemma-2-ONNX",
      runtimeConfig: shortConfig,
      collectionVerified: true,
      chatTarget: target,
      vectorStoreAdapter,
    });
    await waitFor(() => releases.length === 1, "the holding answer to reach the fake LLM");
    const waiting = answerQuestion("wait", {
      collectionName: "limits",
      embeddingProvider: "builtin",
      embeddingModel: "onnx-community/embeddinggemma-2-ONNX",
      runtimeConfig: shortConfig,
      collectionVerified: true,
      chatTarget: target,
      vectorStoreAdapter,
    });
    const error = await waiting.then(() => null, (caught: unknown) => caught);
    assert.ok(error instanceof RagQueryError, String(error));
    assert.equal(error.code, "MODEL_BACKPRESSURE");
    assert.equal(error.statusCode, 503);
    assert.equal(error.details?.stage, "generation_queued");

    const controller = new AbortController();
    const aborted = ask(target, "t1", controller.signal).then(() => null, (caught: unknown) => caught);
    await waitFor(() => waitingCount("svc-timeout") === 1, "the request to reach the generation queue");
    assert.equal(concurrencyLimitStates().find((entry) => entry.target.serviceId === "svc-timeout")!.waiting, 1);
    controller.abort();
    await aborted;
    assert.equal(concurrencyLimitStates().find((entry) => entry.target.serviceId === "svc-timeout")!.waiting, 0, "it left the queue");
    await releaseAll();
    await holder;
  });

  it("lets waiting tenants take turns on a shared service", async () => {
    const target = chatTarget("svc-shared", 1);
    const order: string[] = [];
    const holder = ask(target, "a");
    await waitFor(() => releases.length === 1, "the holding answer to reach the fake LLM");
    const queued = [
      ask(target, "a").then(() => order.push("a2")),
      ask(target, "a").then(() => order.push("a3")),
      ask(target, "b").then(() => order.push("b1")),
    ];
    // The order below is only about the queue's order once all three are in it.
    await waitFor(() => waitingCount("svc-shared") === 3, "the three answers to reach the generation queue");
    await releaseAll();
    await Promise.all([holder, ...queued]);
    assert.equal(order.indexOf("b1") < order.indexOf("a3"), true, `tenant b is not behind all of tenant a: ${order.join(",")}`);
  });
});

describe("Semaphore.setLimit", () => {
  it("gives new slots to waiting callers at once, and lets a lowered limit drain", async () => {
    const semaphore = new Semaphore(1);
    await semaphore.acquire(1000);
    const waiting = [semaphore.acquire(1000), semaphore.acquire(1000)];
    semaphore.setLimit(3);
    await Promise.all(waiting);
    assert.equal(semaphore.inUse, 3);
    semaphore.setLimit(1);
    semaphore.release();
    semaphore.release();
    assert.equal(semaphore.inUse, 1, "released slots above the new limit are gone");
    let started = false;
    const next = semaphore.acquire(1000).then(() => { started = true; });
    await tick();
    assert.equal(started, false, "no new slot while at the limit");
    semaphore.release();
    await next;
    assert.equal(started, true);
  });
});

describe("embedding service maxParallelRequests", () => {
  function embeddingTarget(maxParallelRequests: number, version: string): EmbeddingTarget {
    return {
      provider: "openai-compatible",
      model: "limit-model",
      serviceId: "svc-embed",
      connection: { serviceId: "svc-embed", baseUrl: "http://embed-limit.test/v1", version, maxParallelRequests },
    };
  }

  it("sends at most maxParallelRequests index calls at once, the search call beside them, and picks up a change", async () => {
    const calls: Array<{ input: string[]; release: () => void }> = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      await new Promise<void>((resolve) => calls.push({ input: body.input, release: resolve }));
      return new Response(JSON.stringify({ data: body.input.map((_text, index) => ({ index, embedding: [1, 0] })) }), { status: 200 });
    }) as typeof fetch;
    try {
      const embeddings = getEmbeddings(runtimeConfig, embeddingTarget(2, "v1"), { fetch: fetchImpl }) as any;
      const documents = ["d1", "d2", "d3", "d4"].map((text, index) => embeddings.embedDocumentBatch([text], { jobId: `job-${index}` }));
      // The fake endpoint records every call it gets, so each step waits for the calls it expects to have
      // arrived instead of for a fixed time.
      await waitFor(() => calls.length === 2, "the service's two index calls to arrive");
      assert.equal(calls.length, 2, "two index calls at once");
      const query = embeddings.embedQuery("q");
      await waitFor(() => calls.length === 3, "the search call to arrive");
      assert.equal(calls.length, 3, "the search call goes beside them");
      assert.deepEqual(calls[2].input, ["q"]);
      calls[2].release();
      await query;
      for (const call of calls.splice(0)) call.release();
      await waitFor(() => calls.length === 2, "the last two index calls to arrive");
      for (const call of calls.splice(0)) call.release();
      await Promise.all(documents);
    } finally {
      clearEmbeddingInstances();
    }
  });

  it("the shared scheduler of a service takes the new maxParallelRequests when the service changes", () => {
    try {
      getEmbeddings(runtimeConfig, embeddingTarget(1, "v1"));
      const entry = () => embeddingSchedulers().find((item) => item.target.serviceId === "svc-embed")!;
      assert.equal(entry().scheduler.maxDocumentCalls, 1);
      getEmbeddings(runtimeConfig, embeddingTarget(4, "v2"));
      assert.equal(entry().scheduler.maxDocumentCalls, 4, "same queue, new limit");
      assert.equal(embeddingSchedulers().filter((item) => item.target.serviceId === "svc-embed").length, 1);
    } finally {
      clearEmbeddingInstances();
    }
  });
});

describe("per-service limits: shared by models, applied at once, forgotten on delete", () => {
  it("two models of one service share its maxParallelRequests for index calls", async () => {
    const slots = new CallSlots(2);
    const held: Array<() => void> = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const backend = async (texts: string[]) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>((resolve) => held.push(resolve));
      inFlight -= 1;
      return texts.map(() => [1, 0]);
    };
    const modelA = new EmbeddingScheduler(backend, { exclusive: false, documentSlots: slots });
    const modelB = new EmbeddingScheduler(backend, { exclusive: false, documentSlots: slots });
    const batches = [
      modelA.embedDocuments(["a1"], { jobId: "ja" }),
      modelA.embedDocuments(["a2"], { jobId: "ja" }),
      modelB.embedDocuments(["b1"], { jobId: "jb" }),
      modelB.embedDocuments(["b2"], { jobId: "jb" }),
    ];
    await waitFor(() => held.length === 2, "the service's two index calls to start");
    assert.equal(inFlight, 2, "the service gets 2 index calls at once, whatever the models");
    // A raised limit starts a waiting call at once, without waiting for a call to finish or a new request.
    slots.setLimit(3);
    await waitFor(() => held.length === 3, "the raised limit to start the third call");
    assert.equal(inFlight, 3);
    // Every call is released; each finish lets the scheduler start the next one, so the loop waits for the
    // call that is held rather than ticking and hoping it got there.
    let finished = 0;
    batches.forEach((batch) => void batch.then(() => { finished += 1; }));
    while (finished < batches.length) {
      await waitFor(() => held.length > 0, "a call to be held");
      held.splice(0).forEach((release) => release());
      await nextTurn();
    }
    await Promise.all(batches);
    assert.equal(maxInFlight, 3);
  });

  it("registered schedulers of one service share one limit; an edit applies at once; a delete forgets them", () => {
    try {
      const target = (model: string): EmbeddingTarget => ({
        provider: "openai-compatible",
        model,
        serviceId: "svc-shared",
        connection: { serviceId: "svc-shared", baseUrl: "http://shared.test/v1", version: "v1", maxParallelRequests: 2 },
      });
      getEmbeddings(runtimeConfig, target("model-a"));
      getEmbeddings(runtimeConfig, target("model-b"));
      const entries = () => embeddingSchedulers().filter((item) => item.target.serviceId === "svc-shared");
      assert.equal(entries().length, 2);
      setServiceDocumentLimit("svc-shared", 5);
      assert.deepEqual(entries().map((item) => item.scheduler.maxDocumentCalls), [5, 5]);
      forgetEmbeddingService("svc-shared");
      assert.equal(entries().length, 0);
    } finally {
      clearEmbeddingInstances();
    }
  });

  it("a chat service's edited maxParallelRequests starts waiting answers at once; a delete forgets its limit", async () => {
    const target = chatTarget("svc-live", 1);
    const first = ask(target);
    await waitFor(() => releases.length === 1, "the first answer to reach the fake LLM");
    const waiting = [ask(target), ask(target)];
    await waitFor(() => waitingCount("svc-live") === 2, "the two answers to reach the generation queue");
    assert.equal(inProgress.get("http://svc-live.test/v1"), 1);
    setGenerationLimit("svc-live", 3);
    await waitFor(() => releases.length === 3, "the new limit to start the waiting answers");
    assert.equal(inProgress.get("http://svc-live.test/v1"), 3, "the waiting answers started without a new request");
    await releaseAll();
    await Promise.all([first, ...waiting]);
    forgetGenerationLimit("svc-live");
    assert.equal(concurrencyLimitStates().some((state) => state.target.serviceId === "svc-live"), false);
  });
});
