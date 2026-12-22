import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs/promises";
import path from "node:path";
import { after, afterEach, before, describe, it, mock } from "node:test";
import { ChatOpenAICompletions } from "@langchain/openai";
import { createApp, type AppDependencies } from "../../src/app.js";
import { createSqliteCollectionRegistry } from "../../src/collections/sqliteRegistry.js";
import type { CollectionRegistry, RagCollection } from "../../src/collections/types.js";
import { config as loadedConfig, type ResolvedConfig } from "../../src/config.js";
import { BuiltinEmbeddings, type QueryEmbeddingHooks } from "../../src/embeddings/builtin.js";
import { EmbeddingScheduler } from "../../src/embeddings/scheduler.js";
import { HttpError } from "../../src/http/errors.js";
import type { OperationalLogEvent } from "../../src/observability/logger.js";
import { answerQuestion, retrieveSources } from "../../src/rag.js";
import { EmbeddingDimensionMismatchError } from "../../src/vectorStores/types.js";
import { chooseTestChat } from "../helpers/chatChoice.js";
import { makeTestRuntimeConfig } from "../helpers/collections.js";
import { fakeVectorStoreAdapter } from "../helpers/fakeVectorStore.js";
import { openTestAdminAuth } from "../helpers/testAdminAuth.js";

// The real retrieveSources / answerQuestion run here; only the edges are stubbed: the vector store, the built-in
// query embedding and the chat LLM. Nothing touches the network or downloads a model.
const MODEL = "onnx-community/embeddinggemma-2-ONNX";
const baseConfig: ResolvedConfig = {
  ...loadedConfig,
  rateLimitEnabled: false,
};

const collection = {
  id: "docs",
  displayName: "Docs",
  status: "ready",
  activePhysicalCollection: "docs_v1",
  activeVersion: "v1",
  retrievalK: 3,
  retrievalDistanceThreshold: 1.2,
  embeddingProvider: "builtin",
  embeddingModel: MODEL,
  activeEmbeddingProvider: "builtin",
  activeEmbeddingModel: MODEL,
} as unknown as RagCollection;

/** How the stubbed query embedding behaves in the current test. */
let embedQuery: (text: string, hooks: QueryEmbeddingHooks) => Promise<number[]>;
let searchError: Error | null = null;
const operationalLogs: OperationalLogEvent[] = [];
let registry: CollectionRegistry;

mock.method(BuiltinEmbeddings.prototype, "embedQuery", async (text: string, hooks: QueryEmbeddingHooks = {}) => embedQuery(text, hooks));
// The vector store the retrieval code searches: readable with two chunks, one search hit.
const vectorStoreAdapter = fakeVectorStoreAdapter({
  count: 2,
  search: () => {
    if (searchError) throw searchError;
    return [[{ metadata: { documentId: "a", chunkIndex: 0 }, pageContent: "Alpha is the first letter." }, 0.2]] as any;
  },
});
let invoke: () => Promise<unknown> = async () => ({ content: "Alpha." });
mock.method(ChatOpenAICompletions.prototype, "invoke", async () => invoke() as any);

const defaultEmbedQuery = async (_text: string, hooks: QueryEmbeddingHooks) => {
  hooks.onStart?.();
  return [0.1, 0.2, 0.3];
};

async function startApp(overrides: Partial<ResolvedConfig> = {}, deps: Partial<AppDependencies> = {}) {
  const app = createApp({
    runtimeConfig: { ...baseConfig, ...overrides },
    registry,
    adminAuth: openTestAdminAuth(),
    logEvent: (event) => { operationalLogs.push(event); },
    vectorStoreAdapter,
    ragHandlers: {
      resolveReadableCollection: async (req) => {
        if (req.params.collectionId !== collection.id) throw new HttpError(404, "COLLECTION_NOT_FOUND", "Collection not found");
        return collection;
      },
    },
    ...deps,
  });
  const server: Server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const { port } = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

let main: { server: Server; baseUrl: string };

before(async () => {
  registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
  // The tenant's chat choice (admin panel: Chat services); one answer at a time.
  await chooseTestChat(registry, { model: "test-chat-model", apiKey: "test-key", maxParallelRequests: 1 });
  main = await startApp();
});

afterEach(() => {
  embedQuery = defaultEmbedQuery;
  searchError = null;
});

after(async () => {
  await new Promise<void>((resolve) => main.server.close(() => resolve()));
  registry.close?.();
});

embedQuery = defaultEmbedQuery;

function post(baseUrl: string, path: string, body: unknown, stream = false) {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(stream ? { accept: "text/event-stream" } : {}) },
    body: JSON.stringify(body),
  });
}

/** Reads a whole text/event-stream response into its events. */
async function readEvents(response: Response): Promise<Array<{ event: string; data: any }>> {
  const text = await response.text();
  return text
    .split("\n\n")
    .map((block) => block.trim())
    .filter((block) => block && !block.startsWith(":"))
    .map((block) => {
      const event = /^event: (.*)$/m.exec(block)?.[1] ?? "message";
      const data = JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? "null");
      return { event, data };
    });
}

function assertTimings(timings: any, keys: string[]) {
  assert.ok(timings && typeof timings === "object", "timings are returned");
  assert.deepEqual(Object.keys(timings).sort(), [...keys].sort());
  for (const key of keys) assert.ok(Number.isInteger(timings[key]) && timings[key] >= 0, `${key} = ${timings[key]}`);
  assert.ok(timings.totalMs >= timings.queueMs + timings.embeddingMs + timings.searchMs + (timings.keywordSearchMs ?? 0) - 1);
}

const RETRIEVE_TIMINGS = ["queueMs", "embeddingMs", "searchMs", "totalMs"];
const QUERY_TIMINGS = [...RETRIEVE_TIMINGS, "generationQueueMs", "generationMs"];

describe("retrieve and query report their stages and timings", () => {
  it("JSON mode: the response is unchanged and adds timings (also in the operational log)", async () => {
    const response = await post(main.baseUrl, "/v1/rag/collections/docs/retrieve", { question: "What is alpha?" });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    const body = await response.json() as any;
    assert.equal(body.question, "What is alpha?");
    assert.equal(body.k, 3);
    assert.equal(body.sourceCount, 1);
    assert.equal(body.collectionId, "docs");
    assert.equal(body.embeddingModel, MODEL);
    assertTimings(body.timings, RETRIEVE_TIMINGS);

    const log = operationalLogs.filter((event) => event.operation === "retrieve" && event.status === "succeeded" && event.details?.timings).at(-1);
    assert.ok(log, "the retrieve log has the timings");
    assertTimings(log.details!.timings, RETRIEVE_TIMINGS);

    const query = await post(main.baseUrl, "/v1/rag/collections/docs/query", { question: "What is alpha?" });
    assert.equal(query.status, 200);
    const answer = await query.json() as any;
    assert.equal(answer.answer, "Alpha.");
    assertTimings(answer.timings, QUERY_TIMINGS);
  });

  it("stream mode: stage events in order, then the same body as JSON mode", async () => {
    const response = await post(main.baseUrl, "/v1/rag/collections/docs/retrieve", { question: "What is alpha?" }, true);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    const events = await readEvents(response);
    assert.deepEqual(events.map((event) => event.event), ["stage", "stage", "result"]);
    assert.deepEqual(events.slice(0, 2).map((event) => event.data), [{ stage: "embedding" }, { stage: "searching" }]);

    const json = await (await post(main.baseUrl, "/v1/rag/collections/docs/retrieve", { question: "What is alpha?" })).json() as any;
    const result = events[2].data;
    assert.deepEqual(Object.keys(result).sort(), Object.keys(json).sort());
    assert.deepEqual({ ...result, timings: undefined }, { ...json, timings: undefined });
    assertTimings(result.timings, RETRIEVE_TIMINGS);
  });

  it("stream mode, query: embedding, searching, generating, then the answer", async () => {
    const response = await post(main.baseUrl, "/v1/rag/collections/docs/query", { question: "What is alpha?" }, true);
    const events = await readEvents(response);
    assert.deepEqual(events.map((event) => event.data?.stage ?? event.event), ["embedding", "searching", "generating", "result"]);
    assert.equal(events.at(-1)!.data.answer, "Alpha.");
    assertTimings(events.at(-1)!.data.timings, QUERY_TIMINGS);
  });

  it("says what a queued request waits for (an indexing batch on the same model)", async () => {
    embedQuery = async (_text, hooks) => {
      hooks.onWaiting?.("indexing");
      await new Promise((resolve) => setTimeout(resolve, 30));
      hooks.onStart?.();
      return [0.1, 0.2, 0.3];
    };
    const events = await readEvents(await post(main.baseUrl, "/v1/rag/collections/docs/retrieve", { question: "q" }, true));
    assert.deepEqual(events.map((event) => event.data && event.event === "stage" ? event.data : event.event), [
      { stage: "queued", waitingFor: "indexing" },
      { stage: "embedding" },
      { stage: "searching" },
      "result",
    ]);
    assert.ok(events.at(-1)!.data.timings.queueMs >= 25, "the wait is counted as queue time");
  });

  it("an error is the same envelope in both modes; the stream ends with it", async () => {
    // The dimension error the vector store adapter raises (its database's message never leaves src/vectorStores/).
    searchError = new EmbeddingDimensionMismatchError(768, 1024);
    const jsonResponse = await post(main.baseUrl, "/v1/rag/collections/docs/retrieve", { question: "q" });
    assert.equal(jsonResponse.status, 409);
    const jsonBody = await jsonResponse.json() as any;
    assert.equal(jsonBody.code, "EMBEDDING_DIMENSION_MISMATCH");
    assert.equal(jsonBody.status, 409);

    const streamResponse = await post(main.baseUrl, "/v1/rag/collections/docs/retrieve", { question: "q" }, true);
    assert.equal(streamResponse.status, 200);
    const events = await readEvents(streamResponse);
    const last = events.at(-1)!;
    assert.equal(last.event, "error");
    // A stream also names its request id in the header, the same one as in its error event.
    assert.equal(streamResponse.headers.get("x-request-id"), last.data.requestId);
    assert.deepEqual({ ...last.data, requestId: undefined }, { ...jsonBody, requestId: undefined });

    const log = operationalLogs.filter((event) => event.operation === "retrieve" && event.details?.stream).at(-1);
    assert.equal(log?.status, "failed", "the request log counts a streamed error as a failure");
    assert.equal(log?.details?.statusCode, 409);
  });

  it("a client that disconnects mid-stream aborts the work; nothing is written after close; the server keeps serving", async () => {
    let sawAbort = false;
    let release: () => void = () => {};
    const aborted = new Promise<void>((resolve) => { release = resolve; });
    embedQuery = async (_text: string, hooks: QueryEmbeddingHooks) => {
      hooks.onStart?.();
      // Holds the request until the client goes away, as a long model call would.
      await new Promise<void>((resolve) => {
        if (hooks.signal?.aborted) return resolve();
        hooks.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      sawAbort = Boolean(hooks.signal?.aborted);
      release();
      const error = new Error("aborted");
      error.name = "AbortError";
      throw error;
    };
    const controller = new AbortController();
    const response = await fetch(`${main.baseUrl}/v1/rag/collections/${collection.id}/retrieve`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({ question: "What is alpha?" }),
      signal: controller.signal,
    });
    const reader = response.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    assert.match(first, /event: stage/);
    controller.abort();
    await Promise.race([aborted, new Promise((_, reject) => setTimeout(() => reject(new Error("the work was not aborted")), 3000))]);
    assert.equal(sawAbort, true, "the request's abort signal reached the model call");

    // The failure after the close is not written anywhere (no crash), and the next stream ends with exactly one result.
    embedQuery = defaultEmbedQuery;
    const events = await readEvents(await post(main.baseUrl, `/v1/rag/collections/${collection.id}/retrieve`, { question: "What is alpha?" }, true));
    assert.equal(events.filter((event) => event.event === "result" || event.event === "error").length, 1);
    assert.equal(events.at(-1)?.event, "result");
  });

  it("errors found before the work starts stay normal HTTP errors in stream mode", async () => {
    const missing = await post(main.baseUrl, "/v1/rag/collections/missing/retrieve", { question: "q" }, true);
    assert.equal(missing.status, 404);
    assert.match(missing.headers.get("content-type") ?? "", /application\/json/);
    assert.equal((await missing.json() as any).code, "COLLECTION_NOT_FOUND");

    const invalid = await post(main.baseUrl, "/v1/rag/collections/docs/retrieve", { question: "" }, true);
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json() as any).status, 400);
  });
});

describe("a request that waits too long in the model's queue gets 503 with Retry-After", () => {
  it("queueTimeoutMs bounds the wait in the embedding queue, in JSON and stream mode; /runtime shows the state", async () => {
    // A real scheduler with one slot (like the built-in model): the first search holds it, the next ones queue.
    let releaseFirst!: () => void;
    let firstCall = true;
    const scheduler = new EmbeddingScheduler(async (texts) => {
      if (firstCall) {
        firstCall = false;
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      }
      return texts.map(() => [0.1, 0.2, 0.3]);
    }, { exclusive: true });
    let firstStartedResolve!: () => void;
    const firstStarted = new Promise<void>((resolve) => { firstStartedResolve = resolve; });
    embedQuery = (text, hooks) => scheduler.embedQuery(text, {
      ...hooks,
      onStart: () => {
        hooks.onStart?.();
        firstStartedResolve();
      },
    });
    const busy = await startApp({ queueTimeoutMs: 100 }, {
      jobRunner: {
        start: () => {},
        abort: async () => {},
        drain: async () => {},
        shutdown: async () => {},
        status: () => ({ running: 1, queued: 0, maxConcurrent: 2 }),
      },
    });
    try {
      const first = post(busy.baseUrl, "/v1/rag/collections/docs/retrieve", { question: "holds the only slot" });
      await firstStarted;

      // A built-in model that was started shows the onnxruntime threads it runs with.
      await new BuiltinEmbeddings({
        model: MODEL,
        cacheDir: "runtime-threads-test",
        threads: 3,
        loader: async () => ({ embed: async (texts) => texts.map(() => [1, 0]) }),
      }).embedDocumentBatch(["warm up"]);

      const runtime = await (await fetch(`${busy.baseUrl}/v1/admin/runtime`)).json() as any;
      const builtinQueue = runtime.embeddingQueues.find((queue: any) => queue.target.provider === "builtin");
      assert.equal(builtinQueue?.threads, 3, JSON.stringify(runtime.embeddingQueues));

      // A model that is still loading, started without an explicit thread count, shows the configured (resolved) value.
      let releaseLoad!: () => void;
      const loading = new BuiltinEmbeddings({
        model: MODEL,
        cacheDir: "runtime-loading-test",
        loader: async () => {
          await new Promise<void>((resolve) => { releaseLoad = resolve; });
          return { embed: async (texts) => texts.map(() => [1, 0]) };
        },
      }).embedDocumentBatch(["still loading"]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const duringLoad = await (await fetch(`${busy.baseUrl}/v1/admin/runtime`)).json() as any;
      const loadingQueues = duringLoad.embeddingQueues.filter((queue: any) => queue.target.provider === "builtin");
      const loadingQueue = loadingQueues.find((queue: any) => queue.state === "loading");
      assert.equal(loadingQueue?.threads, baseConfig.embedding.builtinThreads, JSON.stringify(loadingQueues));
      releaseLoad();
      await loading;

      assert.deepEqual(Object.keys(runtime).sort(), ["embeddingQueues", "generation", "indexJobs", "process", "queryEmbeddingCache", "rerankModels", "uptimeSec"]);
      assert.ok(Array.isArray(runtime.embeddingQueues));
      assert.ok(Array.isArray(runtime.generation));
      // The query cache of the instance made for the collection's model; embedQuery is stubbed in this file, so
      // nothing was ever stored in it, but the entry is there with its counters.
      const cacheEntry = runtime.queryEmbeddingCache.find((entry: any) => entry.target.model === MODEL);
      assert.deepEqual(Object.keys(cacheEntry).sort(), ["bytes", "hits", "misses", "size", "target"]);
      assert.deepEqual(cacheEntry.target, { provider: "builtin", model: MODEL, serviceId: null });
      assert.equal(cacheEntry.size, 0);
      assert.deepEqual(Object.keys(runtime.queryEmbeddingCache[0]).sort(), ["bytes", "hits", "misses", "size", "target"]);
      assert.deepEqual(runtime.indexJobs, { running: 1, queued: 0, maxConcurrent: 2 });
      assert.ok(Number.isInteger(runtime.uptimeSec));
      assert.deepEqual(Object.keys(runtime.process).sort(), ["cores", "cpuPercent", "eventLoopLagMs", "heapUsedMb", "rssMb"]);
      assert.ok(runtime.process.rssMb > 0 && runtime.process.heapUsedMb > 0 && runtime.process.cores >= 1);
      assert.ok(runtime.process.cpuPercent >= 0);
      assert.deepEqual(Object.keys(runtime.process.eventLoopLagMs).sort(), ["max", "p50", "p99"]);

      const rejected = await post(busy.baseUrl, "/v1/rag/collections/docs/retrieve", { question: "waits" });
      assert.equal(rejected.status, 503);
      assert.equal(rejected.headers.get("retry-after"), "1", "a tenth of queueTimeoutMs (100 ms), at least 1 s");
      const body = await rejected.json() as any;
      assert.equal(body.code, "MODEL_BACKPRESSURE");
      assert.equal(body.details.stage, "queued");
      assert.ok(body.details.waitedMs >= 90, `waitedMs ${body.details.waitedMs}`);
      assert.equal(body.details.retryAfterSeconds, 1);

      const streamed = await readEvents(await post(busy.baseUrl, "/v1/rag/collections/docs/retrieve", { question: "waits" }, true));
      assert.deepEqual(streamed[0], { event: "stage", data: { stage: "queued", waitingFor: "other_requests" } });
      assert.equal(streamed.at(-1)!.event, "error");
      assert.equal(streamed.at(-1)!.data.status, 503);
      assert.equal(streamed.at(-1)!.data.details.stage, "queued");

      releaseFirst();
      assert.equal((await first).status, 200, "the request holding the slot still finishes");
    } finally {
      releaseFirst?.();
      embedQuery = defaultEmbedQuery;
      await new Promise<void>((resolve) => busy.server.close(() => resolve()));
    }
  });
});

describe("waiting for the chat LLM", () => {
  it("reports generation_queued and answers 503 when the wait exceeds queueTimeoutMs", async () => {
    let releaseFirst!: () => void;
    const firstGenerating = new Promise<void>((started) => {
      invoke = async () => {
        started();
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
        invoke = async () => ({ content: "Alpha." });
        return { content: "Alpha." };
      };
    });
    // The chat service's maxParallelRequests is 1 (chooseTestChat), so the second answer waits in RAGStation's queue.
    const busy = await startApp({ queueTimeoutMs: 100 });
    try {
      const first = post(busy.baseUrl, "/v1/rag/collections/docs/query", { question: "holds the chat slot" });
      await firstGenerating;
      const events = await readEvents(await post(busy.baseUrl, "/v1/rag/collections/docs/query", { question: "waits" }, true));
      assert.deepEqual(events.map((event) => event.event === "stage" ? event.data : event.event), [
        { stage: "embedding" },
        { stage: "searching" },
        { stage: "generation_queued", waitingFor: "other_requests" },
        "error",
      ]);
      const error = events.at(-1)!.data;
      assert.equal(error.status, 503);
      assert.equal(error.code, "MODEL_BACKPRESSURE");
      assert.equal(error.details.stage, "generation_queued");
      assert.ok(error.details.waitedMs >= 90);
      releaseFirst();
      assert.equal((await first).status, 200);
    } finally {
      releaseFirst?.();
      await new Promise<void>((resolve) => busy.server.close(() => resolve()));
    }
  });
});

describe("GET /v1/admin/runtime", () => {
  it("never names another tenant's services", async (t) => {
    const serviceA = await registry.createEmbeddingService(
      { tenantId: "tenant-a", userId: "admin", requestId: "r" },
      { displayName: "Tenant A service", baseUrl: "http://a.test/v1" },
    );
    const serviceB = await registry.createEmbeddingService(
      { tenantId: "tenant-b", userId: "admin", requestId: "r" },
      { displayName: "Tenant B private service", baseUrl: "http://b.test/v1" },
    );
    const chatA = await registry.createChatService(
      { tenantId: "tenant-a", userId: "admin", requestId: "r" },
      { displayName: "Tenant A chat", baseUrl: "http://chat-a.test/v1", maxParallelRequests: 3 },
    );
    const chatB = await registry.createChatService(
      { tenantId: "tenant-b", userId: "admin", requestId: "r" },
      { displayName: "Tenant B private chat", baseUrl: "http://chat-b.test/v1", maxParallelRequests: 2 },
    );
    // Use every service once, so each has an embedding queue (scheduler) or generation slots in this process.
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).includes(".test/v1/embeddings")) return realFetch(url, init);
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      return new Response(JSON.stringify({ data: body.input.map((_text, index) => ({ index, embedding: [1, 0, 0] })) }), { status: 200 });
    });
    for (const service of [serviceA, serviceB]) {
      await retrieveSources("warm up", {
        collectionName: "tenant-scope",
        embeddingProvider: "openai-compatible",
        embeddingModel: "scope-model",
        embeddingTarget: {
          provider: "openai-compatible",
          model: "scope-model",
          serviceId: service.id,
          connection: { serviceId: service.id, baseUrl: service.baseUrl, version: "v1", maxParallelRequests: 4 },
        },
        runtimeConfig: baseConfig,
        collectionVerified: true,
        vectorStoreAdapter,
      }).catch(() => undefined); // only the embedding matters here
    }
    for (const chat of [chatA, chatB]) {
      await answerQuestion("warm up", {
        collectionName: "tenant-scope",
        embeddingProvider: "builtin",
        embeddingModel: MODEL,
        runtimeConfig: baseConfig,
        collectionVerified: true,
        vectorStoreAdapter,
        chatTarget: {
          source: "tenant",
          serviceId: chat.id,
          model: "scope-chat",
          connection: { serviceId: chat.id, baseUrl: chat.baseUrl, version: chat.updatedAt, maxParallelRequests: chat.maxParallelRequests },
        },
      });
    }
    const runtimeFor = async (tenantId: string) => {
      const response = await fetch(`${main.baseUrl}/v1/admin/runtime`, { headers: { "x-tenant-id": tenantId } });
      assert.equal(response.status, 200);
      return response.text();
    };
    const forB = JSON.parse(await runtimeFor("tenant-b"));
    assert.ok(forB.embeddingQueues.some((queue: any) => queue.target.serviceId === serviceB.id), "tenant B sees its queue");
    assert.equal(forB.embeddingQueues.find((queue: any) => queue.target.serviceId === serviceB.id).maxParallelRequests, 4);
    assert.deepEqual(forB.generation.find((entry: any) => entry.target.serviceId === chatB.id), {
      target: { serviceId: chatB.id },
      maxParallelRequests: 2,
      inFlight: 0,
      waiting: 0,
    });
    assert.ok(!JSON.stringify(forB).includes(serviceA.id));
    assert.ok(!JSON.stringify(forB).includes(chatA.id));

    const text = await runtimeFor("tenant-a");
    assert.ok(!text.includes(serviceB.id), "tenant A never sees tenant B's service");
    assert.ok(!text.includes("Tenant B private service"));
    assert.ok(!text.includes("b.test"));
    assert.ok(!text.includes(chatB.id), "tenant A never sees tenant B's chat service");
    const body = JSON.parse(text);
    assert.ok(body.embeddingQueues.some((queue: any) => queue.target.serviceId === serviceA.id), "tenant A sees its own queue");
    assert.equal(body.generation.find((entry: any) => entry.target.serviceId === chatA.id)?.maxParallelRequests, 3);
    // Without a job runner nothing is running.
    assert.equal(body.indexJobs.running, 0);
    assert.equal(body.indexJobs.queued, 0);
    assert.ok(Number.isInteger(body.indexJobs.maxConcurrent) && body.indexJobs.maxConcurrent >= 1);
  });
});

describe("a search within given documents whose chunks are stored under another root", () => {
  // The collection's documents on disk (the names the request gives), and one server per test with a vector store
  // that answers as the test says.
  const names = ["contract.pdf", "hr/izin raporu.pdf"];
  /** The paths this server builds for them, as the index of this machine would store them. */
  const thisRoot = () => names.map((name) => path.join(documents.runtimeConfig.uploadsDir, collection.id, ...name.split("/")));
  /** The same documents as an index built in Docker stores them. */
  const otherRoot = () => names.map((name) => path.posix.join("/app/data/collections", collection.id, name));
  let documents: { runtimeConfig: ResolvedConfig; cleanup: () => Promise<void> };

  before(async () => {
    documents = await makeTestRuntimeConfig();
    const folder = path.join(documents.runtimeConfig.uploadsDir, collection.id, "hr");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, "izin raporu.pdf"), "bb");
    await fs.writeFile(path.join(documents.runtimeConfig.uploadsDir, collection.id, "contract.pdf"), "aa");
  });

  after(async () => {
    await documents.cleanup();
  });

  /** A server whose vector store finds `hits` and whose chunks carry `storedSourcePaths`. */
  async function serverWith(hits: unknown, storedSourcePaths: string[]) {
    const vectorStoreAdapter = fakeVectorStoreAdapter({ count: 2, search: hits as any, storedSourcePaths });
    const started = await startApp({ uploadsDir: documents.runtimeConfig.uploadsDir }, { vectorStoreAdapter });
    return {
      ...started,
      adapter: vectorStoreAdapter,
      close: async () => { await new Promise<void>((resolve) => started.server.close(() => resolve())); },
    };
  }

  it("/retrieve answers the error, and a stream ends with it", async () => {
    const server = await serverWith([], otherRoot());
    try {
      const response = await post(server.baseUrl, "/v1/rag/collections/docs/retrieve", { question: "How many leave days?", files: names });
      assert.equal(response.status, 409);
      const body = await response.json() as any;
      assert.equal(body.code, "SEARCH_FILES_ROOT_MISMATCH");
      assert.equal(body.status, 409);
      assert.deepEqual(body.details.files, names);
      assert.equal(body.details.documents, 2);
      assert.match(body.message, /re-index/i, "the message names the fix");
      assert.equal(body.message.includes("/app/data"), false, "no server path in the answer");
      // The two roots are often one machine: the Docker stack indexes this repository's ./data as /app/data while
      // `npm run dev` reads it as a Windows path. A text that says "another machine" would be false for that.
      assert.equal(/machine/i.test(body.message), false, "the index was not necessarily built on another machine");
      assert.deepEqual(server.adapter.distinctSourcePathsCalls, [{ collectionName: "docs_v1", timeoutMs: baseConfig.ragTimeoutMs }],
        "the read of stored paths happened, on the search that found nothing");

      const stream = await post(server.baseUrl, "/v1/rag/collections/docs/retrieve", { question: "How many leave days?", files: names }, true);
      const events = await readEvents(stream);
      assert.equal(events.at(-1)!.event, "error");
      assert.equal(events.at(-1)!.data.code, "SEARCH_FILES_ROOT_MISMATCH");
      assert.equal(events.at(-1)!.data.status, 409);
    } finally {
      await server.close();
    }
  });

  it("/query answers the same error, streamed as well", async () => {
    const server = await serverWith([], otherRoot());
    try {
      const response = await post(server.baseUrl, "/v1/rag/collections/docs/query", { question: "How many leave days?", files: names });
      assert.equal(response.status, 409);
      assert.equal(((await response.json() as any).code), "SEARCH_FILES_ROOT_MISMATCH");

      const events = await readEvents(await post(server.baseUrl, "/v1/rag/collections/docs/query", { question: "How many leave days?", files: names }, true));
      assert.equal(events.at(-1)!.event, "error");
      assert.equal(events.at(-1)!.data.code, "SEARCH_FILES_ROOT_MISMATCH");
      assert.equal(events.some((event) => event.data?.answer !== undefined), false, "no answer was generated");
    } finally {
      await server.close();
    }
  });

  it("answers the search as before when the chunks are under this server's root", async () => {
    // Valid names, the collection holds them under this root, and the search finds nothing: nothing to say.
    const server = await serverWith([], thisRoot());
    try {
      const response = await post(server.baseUrl, "/v1/rag/collections/docs/retrieve", { question: "an unrelated question", files: names });
      assert.equal(response.status, 200);
      const body = await response.json() as any;
      assert.equal(body.sourceCount, 0);
      assert.deepEqual(body.files, names, "the answer still echoes what it searched");
    } finally {
      await server.close();
    }
  });

  it("leaves a search whose chunks are all above the distance threshold alone", async () => {
    // The chunks came back (so the filter matched and the index is this server's) and the threshold left them out.
    const hits = [[{ metadata: { documentId: "a", chunkIndex: 0, sourcePath: thisRoot()[0] }, pageContent: "Alpha." }, 2.5]];
    const server = await serverWith(hits, otherRoot());
    try {
      const response = await post(server.baseUrl, "/v1/rag/collections/docs/retrieve", { question: "an unrelated question", files: names });
      assert.equal(response.status, 200);
      const body = await response.json() as any;
      assert.equal(body.sourceCount, 0);
      assert.equal(body.thresholdLeftOut, 1);
      assert.deepEqual(server.adapter.distinctSourcePathsCalls, [], "a search that found chunks is never slowed by the check");
    } finally {
      await server.close();
    }
  });
});
