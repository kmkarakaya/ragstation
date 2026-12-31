import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { createApp, type AppDependencies } from "../../src/app.js";
import { createSqliteCollectionRegistry } from "../../src/collections/sqliteRegistry.js";
import { resolveReadableCollection as actualResolveReadableCollection } from "../../src/collections/resolveReadableCollection.js";
import type { CollectionRegistry, RagCollection } from "../../src/collections/types.js";
import type { ChatProviderStatus, ChatTarget } from "../../src/chat.js";
import {
  builtinEmbeddingModelIds,
  defaultEmbeddingTarget,
  type EmbeddingModelCatalog,
  type EmbeddingTarget,
  type EmbeddingTargetStatus,
} from "../../src/embeddings/index.js";
import { config as loadedConfig, type ResolvedConfig } from "../../src/config.js";
import type { IndexJobRunner } from "../../src/indexing/jobRunner.js";
import type { RateLimitInput, RequestRateLimiter } from "../../src/http/rateLimit.js";
import type { OperationalLogEvent } from "../../src/observability/logger.js";
import { RagQueryError } from "../../src/rag.js";
import { INDEX_FORMAT_VERSION } from "../../src/ingestion/chunking.js";
import { DEFAULT_JSON_MAPPING, jsonMetadataKey } from "../../src/ingestion/jsonMapping.js";
import { DEFAULT_OCR_LANGUAGES } from "../../src/ocr/settings.js";
import { writeCollectionFiles } from "../helpers/collections.js";
import { addTestEmbeddingService, chooseTestChat } from "../helpers/chatChoice.js";
import { openTestAdminAuth } from "../helpers/testAdminAuth.js";
import { builtinRerankModelIds } from "../../src/reranking/models.js";
import { SqliteKeywordIndex } from "../../src/keywordIndex/index.js";

// These tests exercise the API contract, so they must not depend on settings of this machine (rate limit, admin
// auth). Admin auth itself is covered in test/admin.auth.test.ts. Every `config.*` reference below uses this pinned
// copy. The tenant has an embedding service (EMBED_SERVICE_ID, whose model listing is stubbed:
// availableEmbeddingModels) and a chosen chat service, both added in before() as an admin would in the panel; so no
// test ever downloads a model or calls a real service.
const TEST_CHAT_API_KEY = "test-secret-chat-key";
// Collections keep their uploaded documents under <uploadsDir>/<id>: a temp folder, never the repo's data/.
const TEST_ROOT = mkdtempSync(path.join(os.tmpdir(), "rag-api-endpoints-"));
after(() => rmSync(TEST_ROOT, { recursive: true, force: true }));
const config = {
  ...loadedConfig,
  projectRoot: TEST_ROOT,
  uploadsDir: path.join(TEST_ROOT, "data", "collections"),
  registryPath: path.join(TEST_ROOT, "data", "registry.sqlite"),
  rateLimitEnabled: true,
};
const testRuntimeConfig = config;

let server: Server;
let baseUrl: string;
let registry: CollectionRegistry;
let jobRunner: IndexJobRunner;
const keywordIndex = new SqliteKeywordIndex(":memory:");
const readablePhysicalCollections = new Map<string, number>();
const rerankPrepared: string[] = [];
const retrieveCalls: Array<Record<string, unknown>> = [];
const answerCalls: Array<Record<string, unknown>> = [];
/** The stored paths one recorded search call read (`sourceFiles`), or undefined when it named no document. */
const storedPathsOf = (call: Record<string, unknown> | undefined) =>
  (call?.sourceFiles as { documents: Array<{ sourcePath: string }> } | undefined)?.documents.map((document) => document.sourcePath);
const operationalLogs: OperationalLogEvent[] = [];
let resolveReadableCollectionOverride: typeof actualResolveReadableCollection | undefined;
let retrieveOverride: AppRagRetrieveHandler | undefined;
let answerOverride: AppRagAnswerHandler | undefined;
let availableEmbeddingModels = ["gemma3:4b", "gemma3:4b-cloud", "gpt-oss:120b-cloud", "bge-m3:latest", "glm-5:cloud", "qwen3.5:cloud"];
const ollamaModelCapabilities: Record<string, string[]> = {
  "gemma3:4b": ["completion"],
  "gemma3:4b-cloud": ["completion", "vision"],
  "gpt-oss:120b-cloud": ["completion", "tools", "thinking"],
  "bge-m3": ["embedding"],
  "bge-m3:latest": ["embedding"],
  "glm-5:cloud": ["completion", "tools", "thinking"],
  "qwen3.5:cloud": ["completion", "tools", "thinking", "vision"],
  "chat-collection-specific": ["completion"],
  "embed-collection-specific": ["embedding"],
};
let embeddingServiceReachable = true;
let chromaHealthCalls = 0;
let embeddingCheckCalls = 0;

type AppRagHandlers = NonNullable<AppDependencies["ragHandlers"]>;
type AppRagRetrieveHandler = NonNullable<AppRagHandlers["retrieveSources"]>;
type AppRagAnswerHandler = NonNullable<AppRagHandlers["answerQuestion"]>;

function normalizeTag(model: string): string {
  return model.endsWith(":latest") ? model.slice(0, -":latest".length) : model;
}

/** Stand-in for checkEmbeddingTarget: builtin uses the real catalog; the external service lists availableEmbeddingModels. */
async function stubEmbeddingTarget(runtimeConfig: ResolvedConfig, target: EmbeddingTarget): Promise<EmbeddingTargetStatus> {
  embeddingCheckCalls += 1;
  if (target.provider === "builtin") {
    const supported = builtinEmbeddingModelIds().includes(target.model);
    return { provider: "builtin", model: target.model, configured: true, supported, downloaded: true, ok: supported, latencyMs: 0 };
  }
  if (!target.connection) {
    return { provider: "openai-compatible", model: target.model, configured: false, supported: true, ok: false, latencyMs: 0, ...(target.connectionError ? { error: target.connectionError } : {}) };
  }
  if (!embeddingServiceReachable) {
    return {
      provider: "openai-compatible",
      model: target.model,
      configured: true,
      supported: true,
      reachable: false,
      authOk: false,
      modelListed: "unknown",
      ok: false,
      latencyMs: 1,
      error: "connect ECONNREFUSED",
    };
  }
  const modelListed = availableEmbeddingModels.some((model) => normalizeTag(model) === normalizeTag(target.model));
  return {
    provider: "openai-compatible",
    model: target.model,
    configured: true,
    supported: true,
    reachable: true,
    authOk: true,
    modelListed,
    availableModels: availableEmbeddingModels,
    ok: modelListed,
    latencyMs: 1,
  };
}

/** For fixtures that only need "this embedding works". */
function availableEmbeddingStatus(target: EmbeddingTarget): EmbeddingTargetStatus {
  return {
    provider: target.provider,
    model: target.model,
    configured: true,
    supported: true,
    downloaded: true,
    reachable: true,
    authOk: true,
    modelListed: true,
    ok: true,
    latencyMs: 0,
  };
}

async function stubListEmbeddingModels(
  runtimeConfig: ResolvedConfig,
  options: { services?: Array<{ connection: { serviceId: string }; name: string }> } = {},
): Promise<EmbeddingModelCatalog> {
  return {
    default: defaultEmbeddingTarget(),
    providers: {
      builtin: { models: builtinEmbeddingModelIds(), addedModels: [], cacheDir: runtimeConfig.embedding.cacheDir },
    },
    embeddingServices: (options.services ?? []).map((service) => ({
      id: service.connection.serviceId,
      name: service.name,
      reachable: embeddingServiceReachable,
      authOk: true,
      models: embeddingServiceReachable ? availableEmbeddingModels : [],
    })),
  };
}

/** The chat LLM is global; tests flip this to simulate provider problems. Never touches the network. */
let chatProviderModelListed: boolean | "unknown" = true;
async function stubChatProvider(_runtimeConfig: ResolvedConfig, options: { target?: ChatTarget } = {}): Promise<ChatProviderStatus> {
  const target = options.target;
  const configured = Boolean(target?.connection && target.model);
  return {
    configured,
    baseUrl: target?.connection?.baseUrl ?? null,
    model: target?.model ?? null,
    reachable: configured,
    authOk: configured,
    modelListed: configured ? chatProviderModelListed : "unknown",
    ok: configured && chatProviderModelListed !== false,
    latencyMs: 1,
    ...(configured && chatProviderModelListed === false ? { availableModels: ["other-model"] } : {}),
  };
}

/** The tenant's embedding service (admin panel: Embedding services), added in before(). */
let EMBED_SERVICE_ID = "";
/** The model of the tenant's embedding service that collections in these tests use. */
const EMBED_MODEL = "bge-m3";
/** The tenant's chosen chat service (admin panel: Chat services), added in before(). */
let CHAT_SERVICE_ID = "";
const CHAT_MODEL = "gemma3:4b-cloud";

before(async () => {
  registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
  EMBED_SERVICE_ID = (await addTestEmbeddingService(registry, { displayName: "Test embeddings" })).id;
  CHAT_SERVICE_ID = (await chooseTestChat(registry, { model: CHAT_MODEL, apiKey: TEST_CHAT_API_KEY })).id;
  jobRunner = {
    start: () => {},
    drain: async () => {},
    shutdown: async () => {},
    abort: async (jobId: string) => {
      await registry.cancelIndexJob(jobId);
    },
  };
  const app = createApp({
    runtimeConfig: testRuntimeConfig,
    registry,
    jobRunner,
    keywordIndex,
    adminAuth: openTestAdminAuth(),
    prepareRerankModel: (model) => { rerankPrepared.push(model); },
    ragHandlers: {
      retrieveSources: async (question, options) => {
        if (retrieveOverride) {
          return retrieveOverride(question, options);
        }
        retrieveCalls.push({ ...options });
        return {
          distanceScoreThreshold: options.retrievalDistanceThreshold ?? -1,
          thresholdLeftOut: 2,
          nearestLeftOutDistance: 0.6,
          sources: [],
        };
      },
      answerQuestion: async (question, options) => {
        if (answerOverride) {
          return answerOverride(question, options);
        }
        answerCalls.push({ ...options });
        return {
          answer: "stub-answer",
          embeddingProvider: options.embeddingProvider,
          embeddingModel: options.embeddingModel,
          chatServiceId: options.chatTarget?.serviceId ?? "",
          chatModel: options.chatTarget?.model ?? "",
          distanceScoreThreshold: options.retrievalDistanceThreshold ?? -1,
          thresholdLeftOut: 2,
          nearestLeftOutDistance: 0.6,
          sources: [],
        };
      },
      resolveReadableCollection: async (req, deps, runtimeConfig, options) => {
        if (resolveReadableCollectionOverride) {
          return resolveReadableCollectionOverride(req, deps, runtimeConfig, options);
        }

        return actualResolveReadableCollection(req, deps, runtimeConfig, options);
      },
    },
    healthChecks: {
      checkEmbeddingTarget: stubEmbeddingTarget,
      listEmbeddingModels: stubListEmbeddingModels,
      checkChatProvider: stubChatProvider,
      checkChromaHealth: async (_runtimeConfig, options) => {
        chromaHealthCalls += 1;
        if (!options?.collectionName) {
          return {
            ok: true,
            latencyMs: 1,
            details: {
              reachable: true,
            },
          };
        }

        const count = readablePhysicalCollections.get(options.collectionName);
        if (typeof count === "number") {
          return {
            ok: true,
            latencyMs: 1,
            details: {
              reachable: true,
              collectionReadable: true,
              collectionCount: count,
            },
          };
        }

        return {
          ok: false,
          latencyMs: 1,
          error: "collection not readable",
          details: {
            reachable: true,
            collectionReadable: false,
          },
        };
      },
    },
    logEvent: (event) => {
      operationalLogs.push(event);
    },
  });

  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  baseUrl = `http://127.0.0.1:${(address as AddressInfo).port}`;
});

after(async () => {
  await jobRunner.shutdown();
  registry.close?.();
  keywordIndex.close();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
});

async function request(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${baseUrl}${path}`, init);
}

async function startEphemeralApp(deps: AppDependencies): Promise<{ server: Server; baseUrl: string }> {
  const app = createApp({
    runtimeConfig: testRuntimeConfig,
    adminAuth: openTestAdminAuth(),
    ...deps,
    // Never let model checks reach a real embedding service or chat LLM from tests.
    healthChecks: {
      checkEmbeddingTarget: stubEmbeddingTarget,
      listEmbeddingModels: stubListEmbeddingModels,
      checkChatProvider: stubChatProvider,
      ...deps.healthChecks,
    },
  });
  let ephemeralServer!: Server;
  await new Promise<void>((resolve) => {
    ephemeralServer = app.listen(0, () => resolve());
  });

  const address = ephemeralServer.address();
  assert.ok(address && typeof address !== "string");

  return {
    server: ephemeralServer,
    baseUrl: `http://127.0.0.1:${(address as AddressInfo).port}`,
  };
}

async function stopServer(serverToStop: Server): Promise<void> {
  serverToStop.closeIdleConnections?.();
  serverToStop.closeAllConnections?.();
  await new Promise<void>((resolve, reject) => {
    serverToStop.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

describe("v1 admin and rag api endpoints", () => {
  let createdCollection: RagCollection;
  let activeJobId: string;

  it("POST /v1/admin/collections creates a collection", async () => {
    const response = await request("/v1/admin/collections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        displayName: "API Test Collection",
        description: "Test description",
        distanceMetric: "cosine",
        // The tenant's only embedding service is picked for it (admin panel: Embedding services).
        embeddingProvider: "openai-compatible",
        embeddingModel: EMBED_MODEL,
      }),
    });

    const body = await response.json() as any;
    assert.equal(response.status, 201);
    assert.equal(body.collection.displayName, "API Test Collection");
    assert.equal(body.collection.status, "creating");
    
    // Save for subsequent tests
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "test" };
    const saved = await registry.getVisibleCollection(ctx, body.collection.id);
    assert.ok(saved);
    createdCollection = saved;
  });

  it("POST /v1/admin/collections auto-fills defaults from config", async () => {
    const response = await request("/v1/admin/collections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        displayName: "Defaults Test Collection",
        // No settings given: the server's defaults apply.
      }),
    });

    const body = await response.json() as any;
    assert.equal(response.status, 201);
    
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "test" };
    const saved = await registry.getVisibleCollection(ctx, body.collection.id);
    assert.ok(saved);
    
    assert.equal(saved.displayName, "Defaults Test Collection");
    // The documents folder is worked out from the id; the collection names no folder.
    assert.equal("sourcePath" in saved, false);
    assert.equal("sourceKind" in saved, false);
    assert.equal("ozelgeDataPath" in saved, false);
    
    // Assert defaults from config
    assert.equal(saved.chunkSize, config.collectionDefaults.chunkSize);
    assert.equal(saved.chunkOverlap, config.collectionDefaults.chunkOverlap);
    assert.equal(saved.retrievalK, config.collectionDefaults.retrievalK);
    assert.equal(saved.retrievalDistanceThreshold, config.collectionDefaults.retrievalDistanceThreshold);
    assert.equal(saved.distanceMetric, config.collectionDefaults.distanceMetric);
    assert.equal(saved.ocr, false);
    assert.deepEqual(saved.ocrLanguages, [...DEFAULT_OCR_LANGUAGES]);
    // No embedding named: the built-in model (no setup needed).
    assert.equal(saved.embeddingProvider, "builtin");
    assert.equal(saved.embeddingModel, builtinEmbeddingModelIds()[0]);
    // The chat LLM is the tenant's choice, not stored per collection.
    assert.equal("chatModel" in saved, false);
  });

  it("GET /v1/rag/collections lists collections", async () => {
    retrieveCalls.length = 0;
    answerCalls.length = 0;
    chromaHealthCalls = 0;
    embeddingCheckCalls = 0;
    const response = await request("/v1/rag/collections");
    const body = await response.json() as any;

    assert.equal(response.status, 200);
    assert.ok(Array.isArray(body.collections));
    const found = body.collections.find((c: any) => c.id === createdCollection.id);
    assert.ok(found);
    assert.equal(found.displayName, "API Test Collection");
    assert.equal(found.description, "Test description");
    assert.equal(found.status, "creating");
    assert.equal(found.activeVersion, null);
    assert.equal(found.chunkCount, null);
    assert.equal(found.indexedFileCount, null);
    assert.equal(typeof found.updatedAt, "string");
    assert.equal("capabilities" in found, false);
    assert.equal(found.indexState.status, "no_active_index");
    assert.equal(found.indexState.reindexRequired, true);
    assert.equal(found.readyUrl, `/v1/rag/collections/${createdCollection.id}/ready`);
    assert.equal(found.queryUrl, `/v1/rag/collections/${createdCollection.id}/query`);
    assert.equal(found.retrieveUrl, `/v1/rag/collections/${createdCollection.id}/retrieve`);
    assert.equal(retrieveCalls.length, 0);
    assert.equal(answerCalls.length, 0);
    assert.equal(chromaHealthCalls, 0);
    assert.equal(embeddingCheckCalls, 0);
  });

  it("GET /v1/rag/collections only returns collections visible to the request tenant", async () => {
    const response = await request("/v1/rag/collections", {
      headers: { "x-tenant-id": "other-tenant" },
    });
    const body = await response.json() as any;

    assert.equal(response.status, 200);
    assert.ok(Array.isArray(body.collections));
    assert.equal(body.collections.length, 0);
  });

  it("missing collection query/retrieve -> 404 without calling rag handlers", async () => {
    retrieveCalls.length = 0;
    answerCalls.length = 0;

    for (const endpoint of ["query", "retrieve"]) {
      const response = await request(`/v1/rag/collections/non-existent-123/${endpoint}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "hello?" }),
      });

      const body = await response.json() as any;
      assert.equal(response.status, 404);
      assert.equal(body.code, "COLLECTION_NOT_FOUND");
    }

    assert.equal(retrieveCalls.length, 0);
    assert.equal(answerCalls.length, 0);
  });

  it("existing collection from another tenant -> 403 COLLECTION_FORBIDDEN", async () => {
    const response = await request(`/v1/rag/collections/${createdCollection.id}/query`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tenant-id": "other-tenant",
      },
      body: JSON.stringify({ question: "hello?" }),
    });

    const body = await response.json() as any;
    assert.equal(response.status, 403);
    assert.equal(body.code, "COLLECTION_FORBIDDEN");
  });

  it("collection detail and ready answer 403/404 like retrieve and query, with details.collectionId", async () => {
    for (const suffix of ["", "/ready"]) {
      const forbidden = await request(`/v1/rag/collections/${createdCollection.id}${suffix}`, { headers: { "x-tenant-id": "other-tenant" } });
      const forbiddenBody = await forbidden.json() as any;
      assert.equal(forbidden.status, 403);
      assert.equal(forbiddenBody.code, "COLLECTION_FORBIDDEN");
      assert.equal(forbiddenBody.message, `Collection access forbidden: ${createdCollection.id}`);
      assert.deepEqual(forbiddenBody.details, { collectionId: createdCollection.id });

      const missing = await request(`/v1/rag/collections/col_missing${suffix}`);
      const missingBody = await missing.json() as any;
      assert.equal(missing.status, 404);
      assert.equal(missingBody.code, "COLLECTION_NOT_FOUND");
      assert.deepEqual(missingBody.details, { collectionId: "col_missing" });
    }
  });

  it("every response returns its request id in X-Request-Id and none says X-Powered-By", async () => {
    const own = await request("/v1/rag/collections", { headers: { "x-request-id": "req-echo-1" } });
    assert.equal(own.headers.get("x-request-id"), "req-echo-1");
    assert.equal(own.headers.get("x-powered-by"), null);
    await own.text();

    const generated = await request("/v1/rag/collections/col_missing/ready");
    const generatedBody = await generated.json() as any;
    assert.ok(generated.headers.get("x-request-id"));
    assert.equal(generated.headers.get("x-request-id"), generatedBody.requestId);
  });

  it("retrieve k and a collection's retrievalK are at most 50", async () => {
    const retrieveResponse = await request(`/v1/rag/collections/${createdCollection.id}/retrieve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "hello?", k: 51 }),
    });
    const retrieveBody = await retrieveResponse.json() as any;
    assert.equal(retrieveResponse.status, 400);
    assert.equal(retrieveBody.code, "INVALID_REQUEST_BODY");

    const patchResponse = await request(`/v1/admin/collections/${createdCollection.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ retrievalK: 51 }),
    });
    const patchBody = await patchResponse.json() as any;
    assert.equal(patchResponse.status, 400);
    assert.equal(patchBody.code, "INVALID_REQUEST_BODY");
  });

  it("no active version -> 404 COLLECTION_NOT_READY or 503 COLLECTION_INDEXING", async () => {
    const response = await request(`/v1/rag/collections/${createdCollection.id}/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "hello?" }),
    });

    const body = await response.json() as any;
    // status is 'creating', no active version and no job on its way -> 404 COLLECTION_NOT_READY (re-index it);
    // 503 COLLECTION_INDEXING only while a job is queued or running (tested below), so clients do not retry forever.
    assert.equal(response.status, 404);
    assert.equal(body.code, "COLLECTION_NOT_READY");
  });

  it("old /rag/query and /rag/retrieve -> 404", async () => {
    for (const route of ["/rag/query", "/rag/retrieve"]) {
      const response = await request(route, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "hello?" }),
      });
      assert.equal(response.status, 404);
    }
  });

  it("collection ready reports queued job without an active physical as not queryable", async () => {
    operationalLogs.length = 0;
    const response = await request(`/v1/admin/collections/${createdCollection.id}/reindex`, {
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    const body = await response.json() as any;

    assert.equal(response.status, 202);
    activeJobId = body.job.id;
    const reindexLog = operationalLogs.find((event) => event.operation === "reindex" && event.jobId === activeJobId);
    assert.ok(reindexLog);
    assert.equal(reindexLog.collectionId, createdCollection.id);
    assert.equal(reindexLog.physicalCollection, body.job.targetPhysicalCollection);

    const readyResponse = await request(`/v1/rag/collections/${createdCollection.id}/ready`);
    const readyBody = await readyResponse.json() as any;

    assert.equal(readyResponse.status, 200);
    assert.strictEqual(readyBody.hasActivePhysicalCollection, false);
    assert.ok(!("activePhysicalCollection" in readyBody));
    assert.equal(readyBody.activeVersion, null);
    assert.deepEqual(readyBody.activeJob, { id: activeJobId, status: "queued" });
    assert.equal(readyBody.vectorStoreReadable, false);
    assert.equal(readyBody.vectorStoreChunkCount, null);
    // The first index is on its way: the blocker says so instead of advising a re-index.
    assert.deepEqual(readyBody.blockers, [{
      code: "COLLECTION_NO_ACTIVE_PHYSICAL_COLLECTION",
      message: `No active physical collection exists yet. Index job ${activeJobId} is building the first one.`,
      recommendedAction: "Wait for the current indexing job to finish before changing settings or starting another re-index.",
    }]);
    assert.deepEqual(readyBody.warnings, [{
      code: "COLLECTION_INDEX_JOB_ACTIVE",
      message: `Index job ${activeJobId} is queued.`,
      recommendedAction: "Wait for the current indexing job to finish before changing settings or starting another re-index.",
    }]);
    assert.deepEqual(readyBody.recommendedActions, [
      "Wait for the current indexing job to finish before changing settings or starting another re-index.",
    ]);
    assert.deepEqual(readyBody.capabilities, {
      query: false,
      retrieve: false,
      reindex: true,
    });
  });

  it("collection ready keeps query and retrieve available during rebuild when the active physical stays readable", async () => {
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "ready-test" };
    const activePhysicalCollection = "api-test-active-physical";
    readablePhysicalCollections.set(activePhysicalCollection, 42);

    await registry.updateCollection(ctx, createdCollection.id, {
      status: "indexing",
      activePhysicalCollection,
      activeVersion: "v-active-1",
    });

    const response = await request(`/v1/rag/collections/${createdCollection.id}/ready`);
    const body = await response.json() as any;

    assert.equal(response.status, 200);
    assert.equal(body.status, "indexing");
    assert.strictEqual(body.hasActivePhysicalCollection, true);
    assert.ok(!("activePhysicalCollection" in body));
    assert.equal(body.activeVersion, "v-active-1");
    assert.deepEqual(body.activeJob, { id: activeJobId, status: "queued" });
    assert.equal(body.vectorStoreReadable, true);
    assert.equal(body.vectorStoreChunkCount, 42);
    assert.deepEqual(body.blockers, []);
    assert.deepEqual(body.warnings, [{
      code: "COLLECTION_INDEX_JOB_ACTIVE",
      message: `Index job ${activeJobId} is queued.`,
      recommendedAction: "Wait for the current indexing job to finish before changing settings or starting another re-index.",
    }]);
    assert.deepEqual(body.recommendedActions, [
      "Wait for the current indexing job to finish before changing settings or starting another re-index.",
    ]);
    assert.deepEqual(body.capabilities, {
      query: true,
      retrieve: true,
      reindex: true,
    });
    assert.deepEqual(body.modelAvailability, {
      embeddingProvider: "openai-compatible",
      embeddingModel: createdCollection.embeddingModel,
      embeddingServiceId: EMBED_SERVICE_ID,
      embeddingModelAvailable: true,
      chatModel: CHAT_MODEL,
      chatServiceId: CHAT_SERVICE_ID,
      chatModelAvailable: true,
    });
  });

  it("collection ready disables query capability when the embedding model or the global chat model is unavailable", async () => {
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "ready-models" };
    const activePhysicalCollection = "api-test-missing-models";
    readablePhysicalCollections.set(activePhysicalCollection, 12);

    await registry.updateCollection(ctx, createdCollection.id, {
      status: "ready",
      activePhysicalCollection,
      activeVersion: "v-missing-models",
      embeddingModel: "missing-embed-model",
    });

    availableEmbeddingModels = ["gemma3:4b-cloud", "bge-m3:latest"];
    chatProviderModelListed = false;
    try {
      const response = await request(`/v1/rag/collections/${createdCollection.id}/ready`);
      const body = await response.json() as any;

      assert.equal(response.status, 200);
      assert.deepEqual(body.modelAvailability, {
        embeddingProvider: "openai-compatible",
        embeddingModel: "missing-embed-model",
        embeddingServiceId: EMBED_SERVICE_ID,
        embeddingModelAvailable: false,
        chatModel: CHAT_MODEL,
        chatServiceId: CHAT_SERVICE_ID,
        chatModelAvailable: false,
      });
      assert.deepEqual(body.blockers.map((issue: any) => issue.code), [
        "EMBEDDING_MODEL_MISSING",
        "CHAT_MODEL_MISSING",
      ]);
      assert.deepEqual(body.warnings, [{
        code: "COLLECTION_INDEX_JOB_ACTIVE",
        message: `Index job ${activeJobId} is queued.`,
        recommendedAction: "Wait for the current indexing job to finish before changing settings or starting another re-index.",
      }]);
      assert.deepEqual(body.recommendedActions, [
        "Use a model offered by the embedding service (see details.availableModels), or pull it there (for Ollama: ollama pull <model>).",
        "Use a model offered by the chat service (see details.availableModels) with PUT /v1/admin/chat-settings, or pull it there (for Ollama: ollama pull <model>).",
        "Wait for the current indexing job to finish before changing settings or starting another re-index.",
      ]);
      assert.deepEqual(body.capabilities, {
        query: false,
        retrieve: false,
        reindex: true,
      });
    } finally {
      availableEmbeddingModels = ["gemma3:4b", "gemma3:4b-cloud", "gpt-oss:120b-cloud", "bge-m3:latest", "glm-5:cloud", "qwen3.5:cloud"];
      chatProviderModelListed = true;
    }
  });

  it("query and retrieve forward collection-specific embedding models and thresholds to the rag core", async () => {
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "route-settings" };
    const activePhysicalCollection = "api-test-route-settings";
    readablePhysicalCollections.set(activePhysicalCollection, 7);
    operationalLogs.length = 0;
    retrieveCalls.length = 0;
    answerCalls.length = 0;

    await registry.updateCollection(ctx, createdCollection.id, {
      status: "ready",
      activePhysicalCollection,
      activeVersion: "v-route-settings",
      embeddingModel: "embed-collection-specific",
      retrievalK: 7,
      retrievalDistanceThreshold: 0.42,
    });

    resolveReadableCollectionOverride = async (req, deps, _runtimeConfig) => {
      const collectionId = req.params.collectionId as string;
      const collection = await deps.registry.getVisibleCollection(ctx, collectionId);
      assert.ok(collection);
      return collection;
    };

    try {
      const retrieveResponse = await request(`/v1/rag/collections/${createdCollection.id}/retrieve`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-request-id": "retrieve-log-test",
        },
        body: JSON.stringify({ question: "threshold?", k: 3 }),
      });
      const retrieveBody = await retrieveResponse.json() as any;

      assert.equal(retrieveResponse.status, 200);
      assert.equal(retrieveBody.question, "threshold?");
      assert.equal(retrieveBody.k, 3);
      assert.equal(retrieveBody.sourceCount, 0);
      assert.equal(retrieveBody.distanceScoreThreshold, 0.42);
      assert.equal(retrieveBody.thresholdLeftOut, 2);
      assert.equal(retrieveBody.nearestLeftOutDistance, 0.6);
      assert.equal(retrieveBody.embeddingModel, "embed-collection-specific");
      assert.equal(retrieveBody.collectionId, createdCollection.id);
      assert.equal(retrieveBody.activeVersion, "v-route-settings");
      assert.equal("debug" in retrieveBody, false);
      assert.equal(retrieveCalls.length, 1);
      assert.equal(retrieveCalls[0]?.collectionName, activePhysicalCollection);
      assert.equal(retrieveCalls[0]?.collectionId, createdCollection.id);
      assert.equal(retrieveCalls[0]?.embeddingModel, "embed-collection-specific");
      assert.equal(retrieveCalls[0]?.retrievalDistanceThreshold, 0.42);
      assert.equal(retrieveCalls[0]?.k, 3);

      const queryResponse = await request(`/v1/rag/collections/${createdCollection.id}/query`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-request-id": "query-log-test",
        },
        body: JSON.stringify({ question: "models?" }),
      });
      const queryBody = await queryResponse.json() as any;

      assert.equal(queryResponse.status, 200);
      assert.equal(queryBody.embeddingModel, "embed-collection-specific");
      assert.equal(queryBody.chatModel, CHAT_MODEL);
      assert.equal(queryBody.distanceScoreThreshold, 0.42);
      assert.equal(queryBody.thresholdLeftOut, 2);
      assert.equal(queryBody.nearestLeftOutDistance, 0.6);
      assert.equal(queryBody.collectionId, createdCollection.id);
      assert.equal(queryBody.activeVersion, "v-route-settings");
      assert.equal("debug" in queryBody, false);
      assert.equal(answerCalls.length, 1);
      assert.equal(answerCalls[0]?.collectionName, activePhysicalCollection);
      assert.equal(answerCalls[0]?.collectionId, createdCollection.id);
      assert.equal(answerCalls[0]?.embeddingModel, "embed-collection-specific");
      assert.equal("chatModel" in (answerCalls[0] ?? {}), false);
      assert.equal(answerCalls[0]?.retrievalDistanceThreshold, 0.42);
      assert.equal(answerCalls[0]?.retrievalK, 7);

      const retrieveLog = operationalLogs.find((event) => event.operation === "retrieve" && event.requestId === "retrieve-log-test");
      assert.ok(retrieveLog);
      assert.equal(retrieveLog.collectionId, createdCollection.id);
      assert.equal(retrieveLog.physicalCollection, activePhysicalCollection);
      assert.equal(retrieveLog.status, "succeeded");
      assert.equal(typeof retrieveLog.latencyMs, "number");

      const queryLog = operationalLogs.find((event) => event.operation === "query" && event.requestId === "query-log-test");
      assert.ok(queryLog);
      assert.equal(queryLog.collectionId, createdCollection.id);
      assert.equal(queryLog.physicalCollection, activePhysicalCollection);
      assert.equal(queryLog.status, "succeeded");
      assert.equal(typeof queryLog.latencyMs, "number");
      for (const requestId of ["retrieve-log-test", "query-log-test"]) {
        assert.equal(operationalLogs.filter((event) => event.requestId === requestId).length, 1, `one row per request: ${requestId}`);
      }
    } finally {
      resolveReadableCollectionOverride = undefined;
    }
  });

  it("persists audit log entries, filters them and survives registry reopen", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ragstation-audit-"));
    const dbPath = path.join(tempDir, "audit.sqlite");
    const auditRegistry = createSqliteCollectionRegistry({ dbPath });
    await chooseTestChat(auditRegistry, { model: CHAT_MODEL });
    const auditContext = { tenantId: "default", userId: "local-dev", requestId: "audit-test" };
    const otherTenantContext = { tenantId: "other-tenant", userId: "other-user", requestId: "audit-other" };
    let auditCollection: RagCollection;
    let auditPeerCollection: RagCollection;
    let otherTenantCollection: RagCollection;

    const auditJobRunner: IndexJobRunner = {
      start: (jobId: string) => {
        void (async () => {
          const job = await auditRegistry.getJob(jobId);
          if (!job) return;

          try {
            await auditRegistry.createPhysicalCollectionRecord({
              name: job.targetPhysicalCollection,
              tenantId: job.tenantId,
              collectionId: job.collectionId,
              version: job.targetVersion,
              storeConfiguration: job.targetStoreConfiguration,
            });
          } catch {
            // The target record may already exist if the route retried; continue.
          }

          await auditRegistry.markIndexJobRunning(jobId);
          void auditRegistry.appendOperationalLog?.({
            tenantId: auditContext.tenantId,
            userId: auditContext.userId,
            jobId,
            collectionId: job.collectionId,
            physicalCollection: job.targetPhysicalCollection,
            operation: "index_job",
            status: "started",
            message: "Index job started.",
          });
          await auditRegistry.completeIndexJob(jobId, {
            activePhysicalCollection: job.targetPhysicalCollection,
            activeVersion: job.targetVersion,
            documentCount: 7,
            chunkCount: 14,
            retentionMs: 0,
          });
          void auditRegistry.appendOperationalLog?.({
            tenantId: auditContext.tenantId,
            userId: auditContext.userId,
            jobId,
            collectionId: job.collectionId,
            physicalCollection: job.targetPhysicalCollection,
            operation: "index_job",
            status: "succeeded",
            message: "Index job completed.",
          });
        })().catch(() => {});
      },
      drain: async () => {},
      shutdown: async () => {},
      abort: async (jobId: string) => {
        await auditRegistry.cancelIndexJob(jobId);
      },
    };

    try {
      auditCollection = await auditRegistry.createCollection(auditContext, {
        displayName: "Audit Collection",
        embeddingModel: "embed-audit",
        distanceMetric: "cosine",
        chunkSize: 128,
        chunkOverlap: 16,
        retrievalK: 4,
        retrievalDistanceThreshold: 0.5,
      });

      auditCollection = await auditRegistry.updateCollection(auditContext, auditCollection.id, {
        status: "ready",
        activeEmbeddingModel: "embed-audit",
        documentCount: 7,
        chunkCount: 14,
      });

      otherTenantCollection = await auditRegistry.createCollection(otherTenantContext, {
        displayName: "Other Tenant Audit Collection",
        embeddingModel: "embed-other",
        distanceMetric: "cosine",
        chunkSize: 128,
        chunkOverlap: 16,
        retrievalK: 4,
        retrievalDistanceThreshold: 0.5,
      });

      auditPeerCollection = await auditRegistry.createCollection(auditContext, {
        displayName: "Audit Peer Collection",
        embeddingModel: "embed-peer",
        distanceMetric: "cosine",
        chunkSize: 128,
        chunkOverlap: 16,
        retrievalK: 4,
        retrievalDistanceThreshold: 0.5,
      });

      auditPeerCollection = await auditRegistry.updateCollection(auditContext, auditPeerCollection.id, {
        status: "ready",
        activeEmbeddingModel: "embed-peer",
        documentCount: 3,
        chunkCount: 6,
      });

      const auditApp = await startEphemeralApp({
        registry: auditRegistry,
        jobRunner: auditJobRunner,
        ragHandlers: {
          retrieveSources: async (_question, options) => ({
            distanceScoreThreshold: options.retrievalDistanceThreshold ?? 0.5,
            sources: [],
          }),
          answerQuestion: async (_question, options) => ({
            answer: "audit-answer",
            embeddingProvider: options.embeddingProvider,
            embeddingModel: options.embeddingModel ?? "embed-audit",
            chatServiceId: CHAT_SERVICE_ID,
            chatModel: "chat-audit",
            distanceScoreThreshold: options.retrievalDistanceThreshold ?? 0.5,
            sources: [],
          }),
          resolveReadableCollection: async () => auditCollection,
        },
        // Every embedding these audit fixtures use counts as available.
        healthChecks: {
          checkEmbeddingTarget: async (_runtimeConfig: ResolvedConfig, target: EmbeddingTarget) => availableEmbeddingStatus(target),
        },
        logEvent: () => {},
      });

      try {
        const querySuccess = await fetch(`${auditApp.baseUrl}/v1/rag/collections/${auditCollection.id}/query`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-request-id": "audit-query-ok",
          },
          body: JSON.stringify({ question: "query audit?" }),
        });
        assert.equal(querySuccess.status, 200);
        await querySuccess.text();

        const retrieveSuccess = await fetch(`${auditApp.baseUrl}/v1/rag/collections/${auditCollection.id}/retrieve`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-request-id": "audit-retrieve-ok",
          },
          body: JSON.stringify({ question: "retrieve audit?" }),
        });
        assert.equal(retrieveSuccess.status, 200);
        await retrieveSuccess.text();

        const queryFailure = await fetch(`${auditApp.baseUrl}/v1/rag/collections/${auditCollection.id}/query`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-request-id": "audit-query-fail",
          },
          body: JSON.stringify({}),
        });
        assert.equal(queryFailure.status, 400);
        await queryFailure.text();

        const retrieveFailure = await fetch(`${auditApp.baseUrl}/v1/rag/collections/${auditCollection.id}/retrieve`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-request-id": "audit-retrieve-fail",
          },
          body: JSON.stringify({}),
        });
        assert.equal(retrieveFailure.status, 400);
        await retrieveFailure.text();

        const reindexResponse = await fetch(`${auditApp.baseUrl}/v1/admin/collections/${auditCollection.id}/reindex`, {
          method: "POST",
          headers: {
            "x-request-id": "audit-reindex",
          },
        });
        const reindexBody = await reindexResponse.json() as any;
        assert.equal(reindexResponse.status, 202);
        assert.ok(reindexBody.job?.id);

        await new Promise((resolve) => setTimeout(resolve, 50));

        const peerReindexResponse = await fetch(`${auditApp.baseUrl}/v1/admin/collections/${auditPeerCollection.id}/reindex`, {
          method: "POST",
          headers: {
            "x-request-id": "audit-peer-reindex",
          },
        });
        const peerReindexBody = await peerReindexResponse.json() as any;
        assert.equal(peerReindexResponse.status, 202);
        assert.ok(peerReindexBody.job?.id);

        await new Promise((resolve) => setTimeout(resolve, 50));

        const batchJob1 = await auditRegistry.beginIndexJob(auditContext, auditCollection.id);
        await auditRegistry.failIndexJob(batchJob1.id, "Batch delete job 1 failed for audit test.");
        const batchJob2 = await auditRegistry.beginIndexJob(auditContext, auditCollection.id);
        await auditRegistry.failIndexJob(batchJob2.id, "Batch delete job 2 failed for audit test.");

        const bulkDeleteResponse = await fetch(`${auditApp.baseUrl}/v1/admin/jobs/bulk-delete`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-request-id": "audit-bulk-delete",
          },
          body: JSON.stringify({ jobIds: [batchJob1.id, batchJob2.id] }),
        });
        assert.equal(bulkDeleteResponse.status, 204);

        // A collection's own history: creation, settings changes and job cancels are recorded; reading a job is not.
        const jsonHeaders = { "content-type": "application/json" };
        const createResponse = await fetch(`${auditApp.baseUrl}/v1/admin/collections`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ displayName: "Audit Created" }),
        });
        assert.equal(createResponse.status, 201);
        const createdId = ((await createResponse.json()) as any).collection.id;
        const patchResponse = await fetch(`${auditApp.baseUrl}/v1/admin/collections/${auditCollection.id}`, {
          method: "PATCH",
          headers: jsonHeaders,
          body: JSON.stringify({ retrievalK: 6, displayName: "Audit Collection", description: "d".repeat(300) }),
        });
        assert.equal(patchResponse.status, 200);
        await patchResponse.text();
        const jobReadResponse = await fetch(`${auditApp.baseUrl}/v1/admin/jobs/${reindexBody.job.id}`);
        assert.equal(jobReadResponse.status, 200);
        await jobReadResponse.text();
        const jobEventsResponse = await fetch(`${auditApp.baseUrl}/v1/admin/jobs/${reindexBody.job.id}/events`);
        assert.equal(jobEventsResponse.status, 200);
        await jobEventsResponse.text();
        const cancelJob = await auditRegistry.beginIndexJob(auditContext, auditCollection.id);
        const cancelResponse = await fetch(`${auditApp.baseUrl}/v1/admin/jobs/${cancelJob.id}/cancel`, { method: "POST" });
        assert.equal(cancelResponse.status, 204);
        await new Promise((resolve) => setTimeout(resolve, 50));

        const createdHistory = await fetch(`${auditApp.baseUrl}/v1/admin/audit-log?collectionId=${encodeURIComponent(createdId)}&limit=10`);
        const createdHistoryBody = await createdHistory.json() as any;
        assert.deepEqual(createdHistoryBody.auditLog.map((entry: any) => entry.operation), ["collection_create"]);
        const changeHistory = await fetch(
          `${auditApp.baseUrl}/v1/admin/audit-log?collectionId=${encodeURIComponent(auditCollection.id)}&operation=collection_update&operation=job_cancel&operation=job&operation=job_events&limit=10`,
        );
        const changeHistoryBody = await changeHistory.json() as any;
        assert.deepEqual(changeHistoryBody.auditLog.map((entry: any) => entry.operation), ["job_cancel", "collection_update"]);
        assert.equal(changeHistoryBody.auditLog[0].jobId, cancelJob.id);
        // Only the settings that changed are named (displayName was sent unchanged), with old and new values; free
        // text (the description) is only "changed".
        assert.deepEqual(changeHistoryBody.auditLog[1].details.changedFields, ["description", "retrievalK"]);
        assert.deepEqual(changeHistoryBody.auditLog[1].details.changes, {
          retrievalK: { from: 4, to: 6 },
          description: "changed",
        });
        assert.equal(JSON.stringify(changeHistoryBody.auditLog[1]).includes("dddd"), false);

        const auditResponse =await fetch(`${auditApp.baseUrl}/v1/admin/audit-log?collectionId=${encodeURIComponent(auditCollection.id)}&limit=2`);
        const auditBody = await auditResponse.json() as any;
        assert.equal(auditResponse.status, 200);
        assert.equal(auditResponse.headers.get("cache-control"), "no-store");
        assert.ok(Array.isArray(auditBody.auditLog));
        assert.ok(auditBody.auditLog.length > 0);
        assert.ok(auditBody.nextCursor);

        const queryAuditPage1 = await fetch(`${auditApp.baseUrl}/v1/admin/audit-log?collectionId=${encodeURIComponent(auditCollection.id)}&operation=query&limit=1`);
        const queryAuditBody1 = await queryAuditPage1.json() as any;
        assert.equal(queryAuditPage1.status, 200);
        assert.equal(queryAuditBody1.auditLog.length, 1);
        assert.ok(queryAuditBody1.nextCursor);
        assert.equal(queryAuditBody1.auditLog[0]?.status, "failed");

        const queryAuditPage2 = await fetch(`${auditApp.baseUrl}/v1/admin/audit-log?collectionId=${encodeURIComponent(auditCollection.id)}&operation=query&limit=1&cursor=${encodeURIComponent(queryAuditBody1.nextCursor)}`);
        const queryAuditBody2 = await queryAuditPage2.json() as any;
        assert.equal(queryAuditPage2.status, 200);
        assert.equal(queryAuditBody2.auditLog.length, 1);
        assert.equal(queryAuditBody2.auditLog[0]?.status, "succeeded");

        const retrieveAuditPage1 = await fetch(`${auditApp.baseUrl}/v1/admin/audit-log?collectionId=${encodeURIComponent(auditCollection.id)}&operation=retrieve&limit=1`);
        const retrieveAuditBody1 = await retrieveAuditPage1.json() as any;
        assert.equal(retrieveAuditPage1.status, 200);
        assert.equal(retrieveAuditBody1.auditLog.length, 1);
        assert.ok(retrieveAuditBody1.nextCursor);
        assert.equal(retrieveAuditBody1.auditLog[0]?.status, "failed");

        const retrieveAuditPage2 = await fetch(`${auditApp.baseUrl}/v1/admin/audit-log?collectionId=${encodeURIComponent(auditCollection.id)}&operation=retrieve&limit=1&cursor=${encodeURIComponent(retrieveAuditBody1.nextCursor)}`);
        const retrieveAuditBody2 = await retrieveAuditPage2.json() as any;
        assert.equal(retrieveAuditPage2.status, 200);
        assert.equal(retrieveAuditBody2.auditLog.length, 1);
        assert.equal(retrieveAuditBody2.auditLog[0]?.status, "succeeded");

        const jobAuditResponse = await fetch(`${auditApp.baseUrl}/v1/admin/audit-log?collectionId=${encodeURIComponent(auditCollection.id)}&operation=index_job&limit=10`);
        const jobAuditBody = await jobAuditResponse.json() as any;
        assert.equal(jobAuditResponse.status, 200);
        assert.ok(jobAuditBody.auditLog.some((entry: any) => entry.status === "started" && entry.jobId === reindexBody.job.id));
        assert.ok(jobAuditBody.auditLog.some((entry: any) => entry.status === "succeeded" && entry.jobId === reindexBody.job.id));

        const multiOperationResponse = await fetch(`${auditApp.baseUrl}/v1/admin/audit-log?collectionId=${encodeURIComponent(auditCollection.id)}&operation=query&operation=retrieve&limit=10`);
        const multiOperationBody = await multiOperationResponse.json() as any;
        assert.equal(multiOperationResponse.status, 200);
        assert.ok(multiOperationBody.auditLog.some((entry: any) => entry.operation === "query"));
        assert.ok(multiOperationBody.auditLog.some((entry: any) => entry.operation === "retrieve"));

        const multiCollectionResponse = await fetch(
          `${auditApp.baseUrl}/v1/admin/audit-log?collectionId=${encodeURIComponent(auditCollection.id)}&collectionId=${encodeURIComponent(auditPeerCollection.id)}&operation=index_job&limit=10`,
        );
        const multiCollectionBody = await multiCollectionResponse.json() as any;
        assert.equal(multiCollectionResponse.status, 200);
        assert.ok(multiCollectionBody.auditLog.some((entry: any) => entry.collectionId === auditCollection.id));
        assert.ok(multiCollectionBody.auditLog.some((entry: any) => entry.collectionId === auditPeerCollection.id));

        const multiCollectionOperationResponse = await fetch(
          `${auditApp.baseUrl}/v1/admin/audit-log?collectionId=${encodeURIComponent(auditCollection.id)}&collectionId=${encodeURIComponent(auditPeerCollection.id)}&operation=query&operation=index_job&limit=50`,
        );
        const multiCollectionOperationBody = await multiCollectionOperationResponse.json() as any;
        assert.equal(multiCollectionOperationResponse.status, 200);
        assert.ok(multiCollectionOperationBody.auditLog.some((entry: any) => entry.operation === "query"));
        assert.ok(multiCollectionOperationBody.auditLog.some((entry: any) => entry.operation === "index_job"));

        const forbiddenAuditResponse = await fetch(`${auditApp.baseUrl}/v1/admin/audit-log?collectionId=${encodeURIComponent(otherTenantCollection.id)}&limit=10`);
        const forbiddenAuditBody = await forbiddenAuditResponse.json() as any;
        assert.equal(forbiddenAuditResponse.status, 403);
        assert.equal(forbiddenAuditBody.code, "COLLECTION_FORBIDDEN");

        const missingAuditResponse = await fetch(`${auditApp.baseUrl}/v1/admin/audit-log?collectionId=${encodeURIComponent("col_missing_audit")}&limit=10`);
        const missingAuditBody = await missingAuditResponse.json() as any;
        assert.equal(missingAuditResponse.status, 404);
        assert.equal(missingAuditBody.code, "COLLECTION_NOT_FOUND");

        const invalidCursorResponse = await fetch(`${auditApp.baseUrl}/v1/admin/audit-log?collectionId=${encodeURIComponent(auditCollection.id)}&cursor=not-a-valid-cursor`);
        const invalidCursorBody = await invalidCursorResponse.json() as any;
        assert.equal(invalidCursorResponse.status, 400);
        assert.equal(invalidCursorBody.code, "INVALID_REQUEST_BODY");

        const deleteResponse = await fetch(`${auditApp.baseUrl}/v1/admin/collections/${auditCollection.id}`, {
          method: "DELETE",
          headers: {
            "x-request-id": "audit-delete",
          },
        });
        assert.equal(deleteResponse.status, 204);

        await new Promise((resolve) => setTimeout(resolve, 50));
      } finally {
        auditApp.server.closeIdleConnections?.();
        auditApp.server.closeAllConnections?.();
        auditApp.server.close();
      }

      const reopenedRegistry = createSqliteCollectionRegistry({ dbPath });
      const reopenedApp = await startEphemeralApp({
        registry: reopenedRegistry,
        jobRunner: {
          start: () => {},
          drain: async () => {},
          shutdown: async () => {},
          abort: async () => {},
        },
      });

      try {
        const reopenedResponse = await fetch(`${reopenedApp.baseUrl}/v1/admin/audit-log?limit=100`);
        const reopenedBody = await reopenedResponse.json() as any;
        assert.equal(reopenedResponse.status, 200);
        assert.ok(reopenedBody.auditLog.some((entry: any) => entry.operation === "delete" && entry.collectionId === auditCollection.id));

        const reopenedBulkResponse = await fetch(`${reopenedApp.baseUrl}/v1/admin/audit-log?operation=job_delete_batch&limit=10`);
        const reopenedBulkBody = await reopenedBulkResponse.json() as any;
        assert.equal(reopenedBulkResponse.status, 200);
        assert.ok(reopenedBulkBody.auditLog.some((entry: any) => entry.operation === "job_delete_batch"));
      } finally {
        reopenedApp.server.closeIdleConnections?.();
        reopenedApp.server.closeAllConnections?.();
        reopenedApp.server.close();
        (reopenedRegistry as { close?: () => void }).close?.();
      }
    } finally {
      (auditRegistry as { close?: () => void }).close?.();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rate limits query, retrieve and reindex by tenant, user, collection and operation", async () => {
    const capturedInputs: RateLimitInput[] = [];
    const rateLimitLogs: OperationalLogEvent[] = [];
    const limiter: RequestRateLimiter = {
      check: (input) => {
        capturedInputs.push(input);
        return {
          allowed: false,
          key: `${input.tenantId}:${input.userId}:${input.collectionId}:${input.operation}`,
          limit: 1,
          remaining: 0,
          resetAt: "2026-06-05T12:00:05.000Z",
          retryAfterMs: 5000,
        };
      },
    };
    const started = await startEphemeralApp({
      runtimeConfig: {
        ...testRuntimeConfig,
        rateLimitWindowMs: 5000,
        rateLimitMaxRequestsPerWindow: 1,
      },
      rateLimiter: limiter,
      logEvent: (event) => {
        rateLimitLogs.push(event);
      },
    });

    try {
      const targets = [
        ["/v1/rag/collections/rate-limit-col/query", "query"],
        ["/v1/rag/collections/rate-limit-col/retrieve", "retrieve"],
        ["/v1/admin/collections/rate-limit-col/reindex", "reindex"],
      ] as const;

      for (const [path, operation] of targets) {
        const response = await fetch(`${started.baseUrl}${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-request-id": `rate-${operation}`,
            "x-tenant-id": "tenant-rate",
            "x-user-id": "user-rate",
          },
          body: JSON.stringify({ question: "limited?" }),
        });
        const body = await response.json() as any;

        assert.equal(response.status, 429);
        assert.equal(body.code, "RATE_LIMIT_EXCEEDED");
        assert.equal(response.headers.get("retry-after"), "5");
      }

      assert.deepEqual(capturedInputs.map((input) => ({
        tenantId: input.tenantId,
        userId: input.userId,
        collectionId: input.collectionId,
        operation: input.operation,
      })), [
        {
          tenantId: "tenant-rate",
          userId: "user-rate",
          collectionId: "rate-limit-col",
          operation: "query",
        },
        {
          tenantId: "tenant-rate",
          userId: "user-rate",
          collectionId: "rate-limit-col",
          operation: "retrieve",
        },
        {
          tenantId: "tenant-rate",
          userId: "user-rate",
          collectionId: "rate-limit-col",
          operation: "reindex",
        },
      ]);
      assert.ok(rateLimitLogs.some((event) => (
        event.operation === "query"
        && event.status === "rejected"
        && event.errorCode === "RATE_LIMIT_EXCEEDED"
        && event.collectionId === "rate-limit-col"
        && event.details?.rateLimitKey !== undefined
      )));
      assert.equal(rateLimitLogs.filter((event) => event.operation === "query").length, 1, "one row per refused request");
    } finally {
      await stopServer(started.server);
    }
  });

  it("without a chat LLM, /query returns 503 CHAT_NOT_CONFIGURED while /retrieve and readiness keep working", async () => {
    const retrieveOnlyRegistry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "retrieve-only" };
    let collection = await retrieveOnlyRegistry.createCollection(ctx, {
      displayName: "Retrieve Only",
      embeddingProvider: "builtin",
      embeddingModel: builtinEmbeddingModelIds()[0],
      distanceMetric: "l2",
      chunkSize: 100,
      chunkOverlap: 0,
      retrievalK: 3,
      retrievalDistanceThreshold: 1,
    });
    collection = await retrieveOnlyRegistry.updateCollection(ctx, collection.id, {
      status: "ready",
      activePhysicalCollection: "retrieve-only-physical",
      activeVersion: "retrieve_only_v1",
    });
    let answerCalled = false;
    const started = await startEphemeralApp({
      registry: retrieveOnlyRegistry,
      jobRunner,
      runtimeConfig: {
        ...testRuntimeConfig,
        chat: { ...testRuntimeConfig.chat },
      },
      ragHandlers: {
        resolveReadableCollection: async () => collection,
        retrieveSources: async () => ({ distanceScoreThreshold: 1, sources: [] }),
        answerQuestion: async () => {
          answerCalled = true;
          throw new Error("answerQuestion must not run without a chat LLM");
        },
      },
      healthChecks: {
        checkEmbeddingTarget: async (_runtimeConfig: ResolvedConfig, target: EmbeddingTarget) => availableEmbeddingStatus(target),
        checkChromaHealth: async () => ({
          ok: true,
          latencyMs: 1,
          details: { reachable: true, collectionReadable: true, collectionCount: 5 },
        }),
      },
      logEvent: () => {},
    });

    try {
      const query = await fetch(`${started.baseUrl}/v1/rag/collections/${collection.id}/query`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "anything?" }),
      });
      const queryBody = await query.json() as any;
      assert.equal(query.status, 503);
      assert.equal(queryBody.code, "CHAT_NOT_CONFIGURED");
      assert.equal(query.headers.get("retry-after"), null);
      assert.equal(answerCalled, false);

      const retrieve = await fetch(`${started.baseUrl}/v1/rag/collections/${collection.id}/retrieve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "anything?" }),
      });
      assert.equal(retrieve.status, 200);

      const ready = await (await fetch(`${started.baseUrl}/v1/rag/collections/${collection.id}/ready`)).json() as any;
      assert.deepEqual(ready.capabilities, { query: false, retrieve: true, reindex: true });
      assert.equal(ready.modelAvailability.chatModel, null);
      assert.deepEqual(ready.blockers, []);
      assert.ok(ready.warnings.some((issue: any) => issue.code === "CHAT_NOT_CONFIGURED"));
    } finally {
      await stopServer(started.server);
      retrieveOnlyRegistry.close?.();
    }
  });

  it("admin collection update persists all supported patch fields and returns the updated collection payload", async () => {
    const response = await request(`/v1/admin/collections/${createdCollection.id}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        displayName: "API Patched Collection",
        description: null,
        embeddingModel: "embed-patched-http",
        distanceMetric: "ip",
        chunkSize: 321,
        chunkOverlap: 12,
        retrievalK: 11,
        retrievalDistanceThreshold: 0.33,
      }),
    });

    const body = await response.json() as any;
    assert.equal(response.status, 200);
    assert.equal(body.collection.displayName, "API Patched Collection");
    assert.equal("sourcePath" in body.collection, false);
    assert.equal("ozelgeDataPath" in body.collection, false);
    assert.equal(body.collection.embeddingModel, "embed-patched-http");
    assert.equal("chatModel" in body.collection, false);
    assert.equal(body.collection.distanceMetric, "ip");
    assert.equal(body.collection.chunkSize, 321);
    assert.equal(body.collection.chunkOverlap, 12);
    assert.equal(body.collection.retrievalK, 11);
    assert.equal(body.collection.retrievalDistanceThreshold, 0.33);
    assert.deepEqual(body.collection.storeConfiguration, {
      hnsw: {
        space: "ip",
      },
    });
    assert.equal("description" in body.collection, false);

    const ctx = { tenantId: "default", userId: "local-dev", requestId: "patch-check" };
    const saved = await registry.getVisibleCollection(ctx, createdCollection.id);
    assert.equal(saved?.displayName, "API Patched Collection");
    assert.equal(saved?.description, undefined);
    assert.equal(saved?.embeddingModel, "embed-patched-http");
    assert.equal(saved?.distanceMetric, "ip");
    assert.equal(saved?.chunkSize, 321);
    assert.equal(saved?.chunkOverlap, 12);
    assert.equal(saved?.retrievalK, 11);
    assert.equal(saved?.retrievalDistanceThreshold, 0.33);
  });

  it("admin collection detail returns the full editable collection DTO", async () => {
    const response = await request(`/v1/admin/collections/${createdCollection.id}`);
    const body = await response.json() as any;

    assert.equal(response.status, 200);
    assert.equal(body.collection.id, createdCollection.id);
    assert.equal(body.collection.displayName, "API Patched Collection");
    assert.equal("sourcePath" in body.collection, false);
    assert.equal("ozelgeDataPath" in body.collection, false);
    assert.equal(body.collection.embeddingModel, "embed-patched-http");
    assert.equal("chatModel" in body.collection, false);
    assert.equal(body.collection.distanceMetric, "ip");
    assert.equal(body.collection.chunkSize, 321);
    assert.equal(body.collection.chunkOverlap, 12);
    assert.equal(body.collection.retrievalK, 11);
    assert.equal(body.collection.retrievalDistanceThreshold, 0.33);
    assert.deepEqual(body.collection.storeConfiguration, {
      hnsw: {
        space: "ip",
      },
    });
    assert.equal(body.collection.indexState.status, "reindex_required");
    assert.equal(body.collection.indexState.reindexRequired, true);
  });

  it("admin collection update returns 404 for an unknown collection", async () => {
    const response = await request("/v1/admin/collections/unknown-collection-404", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({ displayName: "Missing" }),
    });

    const body = await response.json() as any;
    assert.equal(response.status, 404);
    assert.equal(body.code, "COLLECTION_NOT_FOUND");
  });

  it("admin collection update rejects unknown body keys with INVALID_REQUEST_BODY", async () => {
    const response = await request(`/v1/admin/collections/${createdCollection.id}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({ displayName: "Valid", unknownPatchKey: true }),
    });

    const body = await response.json() as any;
    assert.equal(response.status, 400);
    assert.equal(body.code, "INVALID_REQUEST_BODY");
    assert.ok(Array.isArray(body.details?.issues));
  });

  it("admin collection detail is tenant-scoped and returns 403 for another tenant", async () => {
    const response = await request(`/v1/admin/collections/${createdCollection.id}`, {
      headers: {
        "x-tenant-id": "other-tenant",
      },
    });

    const body = await response.json() as any;
    assert.equal(response.status, 403);
    assert.equal(body.code, "COLLECTION_FORBIDDEN");
  });

  it("admin collection validation returns issues without mutating state", async () => {
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "validate-create" };
    const beforeCollections = await registry.listVisibleCollections(ctx);
    const beforeJobs = await registry.listJobs(ctx);

    const response = await request("/v1/admin/collections/validate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        displayName: "Validation Draft",
        chunkSize: 64,
        chunkOverlap: 64,
        embeddingProvider: "openai-compatible",
        embeddingModel: "bge-m3",
      }),
    });
    const body = await response.json() as any;

    assert.equal(response.status, 200);
    assert.equal(Array.isArray(body.blockers), true);
    assert.equal(body.blockers.some((issue: any) => issue.code === "COLLECTION_CHUNK_OVERLAP_INVALID"), true);
    assert.equal(Array.isArray(body.warnings), true);
    assert.equal(Array.isArray(body.recommendedActions), true);
    assert.equal(body.impact.reindexRequired, true);
    assert.equal(body.impact.immediateFields.includes("displayName"), true);
    assert.equal(body.impact.reindexFields.includes("chunkSize"), true);
    assert.equal(body.impact.reindexFields.includes("sourcePath"), false);
    assert.equal((await registry.listVisibleCollections(ctx)).length, beforeCollections.length);
    assert.equal((await registry.listJobs(ctx)).jobs.length, beforeJobs.jobs.length);
  });

  it("admin collection validation rejects invalid request bodies with INVALID_REQUEST_BODY", async () => {
    const response = await request("/v1/admin/collections/validate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ unknownPatchKey: true }),
    });

    const body = await response.json() as any;
    assert.equal(response.status, 400);
    assert.equal(body.code, "INVALID_REQUEST_BODY");
    assert.ok(Array.isArray(body.details?.issues));
  });

  it("admin collection validate overlays the persisted collection and respects tenant scope", async () => {
    const createResponse = await request("/v1/admin/collections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        displayName: "Validation Base Collection",
        chunkSize: 128,
        chunkOverlap: 32,
        retrievalK: 5,
        retrievalDistanceThreshold: 0.3,
        embeddingProvider: "openai-compatible",
        embeddingModel: "bge-m3",
      }),
    });
    const createBody = await createResponse.json() as any;
    assert.equal(createResponse.status, 201);
    // A collection with a document to index (as after an upload): nothing blocks a re-index.
    await writeCollectionFiles(config, createBody.collection.id, { "guide.md": "# Guide. Some text." });

    const response = await request(`/v1/admin/collections/${createBody.collection.id}/validate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    const body = await response.json() as any;

    assert.equal(response.status, 200);
    assert.equal(Array.isArray(body.blockers), true);
    assert.equal(body.blockers.length, 0);
    assert.equal(Array.isArray(body.warnings), true);
    assert.equal(Array.isArray(body.recommendedActions), true);
    assert.equal(body.impact.reindexRequired, false);
    assert.deepEqual(body.impact.immediateFields, []);
    assert.deepEqual(body.impact.reindexFields, []);

    const forbiddenResponse = await request(`/v1/admin/collections/${createBody.collection.id}/validate`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tenant-id": "other-tenant",
      },
      body: JSON.stringify({}),
    });
    const forbiddenBody = await forbiddenResponse.json() as any;
    assert.equal(forbiddenResponse.status, 403);
    assert.equal(forbiddenBody.code, "COLLECTION_FORBIDDEN");
  });

  it("admin collection validate classifies immediate and reindex-bound changes", async () => {
    const createResponse = await request("/v1/admin/collections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        displayName: "Impact Test Collection",
        chunkSize: 128,
        chunkOverlap: 32,
        retrievalK: 5,
        retrievalDistanceThreshold: 0.3,
        embeddingProvider: "openai-compatible",
        embeddingModel: "bge-m3",
      }),
    });
    const createBody = await createResponse.json() as any;
    assert.equal(createResponse.status, 201);

    const immediateResponse = await request(`/v1/admin/collections/${createBody.collection.id}/validate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ retrievalK: 11 }),
    });
    const immediateBody = await immediateResponse.json() as any;
    assert.equal(immediateResponse.status, 200);
    assert.equal(immediateBody.impact.reindexRequired, false);
    assert.equal(immediateBody.impact.immediateFields.includes("retrievalK"), true);
    assert.equal(immediateBody.impact.reindexFields.length, 0);

    const reindexResponse = await request(`/v1/admin/collections/${createBody.collection.id}/validate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chunkSize: 256 }),
    });
    const reindexBody = await reindexResponse.json() as any;
    assert.equal(reindexResponse.status, 200);
    assert.equal(reindexBody.impact.reindexRequired, true);
    assert.equal(reindexBody.impact.reindexFields.includes("chunkSize"), true);
  });

  it("rerank settings: PATCH round trip, null clears, validated, applied without re-index", async () => {
    const createResponse = await request("/v1/admin/collections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Rerank Settings Collection", embeddingProvider: "builtin" }),
    });
    const created = await createResponse.json() as any;
    assert.equal(createResponse.status, 201);
    const url = `/v1/admin/collections/${created.collection.id}`;
    const send = (method: string, path: string, body: unknown) => request(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const settings = { rerankModel: builtinRerankModelIds()[0], rerankCandidates: 12, rerankMinScore: 0.2 };

    const impact = await (await send("POST", `${url}/validate`, settings)).json() as any;
    assert.equal(impact.impact.reindexRequired, false);
    assert.deepEqual(impact.impact.immediateFields, ["rerankModel", "rerankCandidates", "rerankMinScore"]);

    rerankPrepared.length = 0;
    const patched = await send("PATCH", url, settings);
    const patchedBody = await patched.json() as any;
    assert.equal(patched.status, 200);
    assert.equal(patchedBody.collection.rerankModel, settings.rerankModel);
    assert.equal(patchedBody.collection.rerankCandidates, 12);
    assert.equal(patchedBody.collection.rerankMinScore, 0.2);
    assert.ok(patchedBody.collection.rerankModelState.state);
    assert.deepEqual(rerankPrepared, [settings.rerankModel]);

    const cleared = await (await send("PATCH", url, { rerankModel: null, rerankCandidates: null, rerankMinScore: null })).json() as any;
    assert.equal(cleared.collection.rerankModel, undefined);
    assert.equal(cleared.collection.rerankCandidates, undefined);
    assert.equal(cleared.collection.rerankMinScore, undefined);
    assert.equal(cleared.collection.rerankModelState, undefined);

    for (const bad of [{ rerankModel: "no/such-model" }, { rerankCandidates: 4 }, { rerankCandidates: 51 }, { rerankMinScore: 1.5 }]) {
      const response = await send("PATCH", url, bad);
      assert.equal(response.status, 400);
      assert.equal(((await response.json()) as any).code, "INVALID_REQUEST_BODY");
    }

    // The unknown model's message names the allowed models, on update and on create.
    const badUpdate = await send("PATCH", url, { rerankModel: "no/such-model" });
    const badUpdateBody = await badUpdate.json() as any;
    assert.equal(badUpdate.status, 400);
    assert.equal(badUpdateBody.code, "INVALID_REQUEST_BODY");
    assert.match(JSON.stringify(badUpdateBody), /rerankModel must be one of:/);
    const badCreate = await send("POST", "/v1/admin/collections", { displayName: "Bad Rerank Model", rerankModel: "no/such-model" });
    const badCreateBody = await badCreate.json() as any;
    assert.equal(badCreate.status, 400);
    assert.equal(badCreateBody.code, "INVALID_REQUEST_BODY");
    assert.match(JSON.stringify(badCreateBody), /rerankModel must be one of:/);
  });

  it("hybrid search settings: create default, PATCH round trip, range, immediate, keywordIndex state", async () => {
    const send = (method: string, path: string, body: unknown) => request(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const createResponse = await send("POST", "/v1/admin/collections", { displayName: "Hybrid Settings Collection", embeddingProvider: "builtin" });
    const created = await createResponse.json() as any;
    assert.equal(createResponse.status, 201);
    // A new collection has no active index: no keywordIndex in the 201 summary.
    assert.equal(created.collection.keywordIndex, undefined);
    const url = `/v1/admin/collections/${created.collection.id}`;

    const fresh = (await (await request(url)).json() as any).collection;
    // A create that names no hybridSearch takes the setting, which is on by default.
    assert.equal(fresh.hybridSearch, true);
    assert.equal(fresh.keywordWeight, null);
    assert.equal(fresh.keywordIndex, undefined);

    const impact = await (await send("POST", `${url}/validate`, { hybridSearch: false, keywordWeight: 2 })).json() as any;
    assert.equal(impact.impact.reindexRequired, false);
    assert.deepEqual(impact.impact.immediateFields, ["hybridSearch", "keywordWeight"]);

    const patched = await send("PATCH", url, { hybridSearch: true, keywordWeight: 2 });
    const patchedBody = await patched.json() as any;
    assert.equal(patched.status, 200);
    assert.equal(patchedBody.collection.hybridSearch, true);
    assert.equal(patchedBody.collection.keywordWeight, 2);

    // Weight null = the default; hybrid search off keeps the weight.
    const weightNull = await (await send("PATCH", url, { keywordWeight: null })).json() as any;
    assert.equal(weightNull.collection.keywordWeight, null);
    const off = await (await send("PATCH", url, { hybridSearch: false, keywordWeight: 0.5 })).json() as any;
    assert.equal(off.collection.hybridSearch, false);
    assert.equal(off.collection.keywordWeight, 0.5);

    for (const bad of [{ keywordWeight: 0.05 }, { keywordWeight: 11 }, { hybridSearch: "yes" }, { keywordWeight: "2" }]) {
      const response = await send("PATCH", url, bad);
      assert.equal(response.status, 400);
      assert.equal(((await response.json()) as any).code, "INVALID_REQUEST_BODY");
    }

    // keywordIndex: only for a collection with an active index, ready when the keyword index has its table.
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "hybrid-keyword-index" };
    await registry.updateCollection(ctx, created.collection.id, {
      status: "ready",
      activePhysicalCollection: "rag_default_hybrid_settings_v1",
      activeVersion: "v1",
    });
    const missing = (await (await request(url)).json() as any).collection;
    assert.equal(missing.keywordIndex, "missing");
    keywordIndex.createTable("rag_default_hybrid_settings_v1");
    const ready = (await (await request(url)).json() as any).collection;
    assert.equal(ready.keywordIndex, "ready");
    // Never in the public DTO.
    const publicBody = await (await request(`/v1/rag/collections/${created.collection.id}`, { headers: { "x-tenant-id": "default", "x-user-id": "local-dev" } })).json() as any;
    assert.equal(publicBody.collection.keywordIndex, undefined);
    assert.equal(publicBody.collection.hybridSearch, undefined);

    // Create with explicit values.
    const explicit = await (await send("POST", "/v1/admin/collections", { displayName: "Hybrid Explicit", embeddingProvider: "builtin", hybridSearch: false, keywordWeight: 4 })).json() as any;
    const explicitBody = (await (await request(`/v1/admin/collections/${explicit.collection.id}`)).json() as any).collection;
    assert.equal(explicitBody.hybridSearch, false);
    assert.equal(explicitBody.keywordWeight, 4);
    assert.equal((await send("POST", "/v1/admin/collections", { displayName: "Hybrid Bad", embeddingProvider: "builtin", keywordWeight: 99 })).status, 400);
  });

  it("neighbouring passages settings: create default, PATCH round trip, range, immediate", async () => {
    const send = (method: string, path: string, body: unknown) => request(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const createResponse = await send("POST", "/v1/admin/collections", { displayName: "Neighbour Settings Collection", embeddingProvider: "builtin" });
    const created = await createResponse.json() as any;
    assert.equal(createResponse.status, 201);
    const url = `/v1/admin/collections/${created.collection.id}`;

    const fresh = (await (await request(url)).json() as any).collection;
    // A create that names no neighbourPassages takes the setting, which is on by default.
    assert.equal(fresh.neighbourPassages, true);
    assert.equal(fresh.neighbourWindow, null);

    const impact = await (await send("POST", `${url}/validate`, { neighbourPassages: false, neighbourWindow: 2 })).json() as any;
    assert.equal(impact.impact.reindexRequired, false);
    assert.deepEqual(impact.impact.immediateFields, ["neighbourPassages", "neighbourWindow"]);

    const patched = await send("PATCH", url, { neighbourPassages: true, neighbourWindow: 2 });
    const patchedBody = await patched.json() as any;
    assert.equal(patched.status, 200);
    assert.equal(patchedBody.collection.neighbourPassages, true);
    assert.equal(patchedBody.collection.neighbourWindow, 2);

    // Window null = the default (1); off keeps the window.
    const windowNull = await (await send("PATCH", url, { neighbourWindow: null })).json() as any;
    assert.equal(windowNull.collection.neighbourWindow, null);
    const off = await (await send("PATCH", url, { neighbourPassages: false, neighbourWindow: 3 })).json() as any;
    assert.equal(off.collection.neighbourPassages, false);
    assert.equal(off.collection.neighbourWindow, 3);

    for (const bad of [{ neighbourWindow: 0 }, { neighbourWindow: 4 }, { neighbourWindow: 1.5 }, { neighbourWindow: "2" }, { neighbourPassages: "yes" }]) {
      const response = await send("PATCH", url, bad);
      assert.equal(response.status, 400);
      assert.equal(((await response.json()) as any).code, "INVALID_REQUEST_BODY");
    }

    // Never in the public collection view.
    const publicBody = await (await request(`/v1/rag/collections/${created.collection.id}`, { headers: { "x-tenant-id": "default", "x-user-id": "local-dev" } })).json() as any;
    assert.equal(publicBody.collection.neighbourPassages, undefined);

    // Create with explicit values.
    const explicit = await (await send("POST", "/v1/admin/collections", { displayName: "Neighbour Explicit", embeddingProvider: "builtin", neighbourPassages: false, neighbourWindow: 3 })).json() as any;
    const explicitBody = (await (await request(`/v1/admin/collections/${explicit.collection.id}`)).json() as any).collection;
    assert.equal(explicitBody.neighbourPassages, false);
    assert.equal(explicitBody.neighbourWindow, 3);
    assert.equal((await send("POST", "/v1/admin/collections", { displayName: "Neighbour Bad", embeddingProvider: "builtin", neighbourWindow: 9 })).status, 400);
  });

  it("MMR settings: create default off, PATCH round trip, range, immediate", async () => {
    const send = (method: string, path: string, body: unknown) => request(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const createResponse = await send("POST", "/v1/admin/collections", { displayName: "MMR Settings Collection", embeddingProvider: "builtin" });
    const created = await createResponse.json() as any;
    assert.equal(createResponse.status, 201);
    const url = `/v1/admin/collections/${created.collection.id}`;

    const fresh = (await (await request(url)).json() as any).collection;
    // A create that names no mmr starts with it off (it is measured on the evaluation before it becomes a default).
    assert.equal(fresh.mmr, false);
    assert.equal(fresh.mmrLambda, null);

    // Query time only: never a re-index.
    const impact = await (await send("POST", `${url}/validate`, { mmr: true, mmrLambda: 0.3 })).json() as any;
    assert.equal(impact.impact.reindexRequired, false);
    assert.deepEqual(impact.impact.immediateFields, ["mmr", "mmrLambda"]);

    const patched = await send("PATCH", url, { mmr: true, mmrLambda: 0.3 });
    const patchedBody = await patched.json() as any;
    assert.equal(patched.status, 200);
    assert.equal(patchedBody.collection.mmr, true);
    assert.equal(patchedBody.collection.mmrLambda, 0.3);

    // Lambda null = the default (0.5); off keeps the lambda.
    const lambdaNull = await (await send("PATCH", url, { mmrLambda: null })).json() as any;
    assert.equal(lambdaNull.collection.mmrLambda, null);
    const off = await (await send("PATCH", url, { mmr: false, mmrLambda: 0.8 })).json() as any;
    assert.equal(off.collection.mmr, false);
    assert.equal(off.collection.mmrLambda, 0.8);

    for (const bad of [{ mmrLambda: -0.1 }, { mmrLambda: 1.1 }, { mmrLambda: "0.5" }, { mmr: "yes" }]) {
      const response = await send("PATCH", url, bad);
      assert.equal(response.status, 400);
      assert.equal(((await response.json()) as any).code, "INVALID_REQUEST_BODY");
    }

    // Never in the public collection view.
    const publicBody = await (await request(`/v1/rag/collections/${created.collection.id}`, { headers: { "x-tenant-id": "default", "x-user-id": "local-dev" } })).json() as any;
    assert.equal(publicBody.collection.mmr, undefined);

    // Create with explicit values.
    const explicit = await (await send("POST", "/v1/admin/collections", { displayName: "MMR Explicit", embeddingProvider: "builtin", mmr: true, mmrLambda: 0.2 })).json() as any;
    const explicitBody = (await (await request(`/v1/admin/collections/${explicit.collection.id}`)).json() as any).collection;
    assert.equal(explicitBody.mmr, true);
    assert.equal(explicitBody.mmrLambda, 0.2);
    assert.equal((await send("POST", "/v1/admin/collections", { displayName: "MMR Bad", embeddingProvider: "builtin", mmrLambda: 2 })).status, 400);
  });

  it("OCR settings: create normalization, PATCH reset, validation and reindex impact", async () => {
    const send = (method: string, path: string, body: unknown) => request(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const createResponse = await send("POST", "/v1/admin/collections", {
      displayName: "OCR Settings Collection",
      embeddingProvider: "builtin",
      ocr: true,
      ocrLanguages: ["TUR", "eng", "tur"],
    });
    const created = await createResponse.json() as any;
    assert.equal(createResponse.status, 201);
    const url = `/v1/admin/collections/${created.collection.id}`;
    const detail = (await (await request(url)).json() as any).collection;
    assert.equal(detail.ocr, true);
    assert.deepEqual(detail.ocrLanguages, ["eng", "tur"]);

    const impact = await (await send("POST", `${url}/validate`, { ocrLanguages: ["fra"] })).json() as any;
    assert.deepEqual(impact.impact.reindexFields, ["ocrLanguages"]);

    const reset = await send("PATCH", url, { ocrLanguages: null });
    const resetBody = await reset.json() as any;
    assert.equal(reset.status, 200);
    assert.deepEqual(resetBody.collection.ocrLanguages, [...DEFAULT_OCR_LANGUAGES]);
    const off = await (await send("PATCH", url, { ocr: false, ocrLanguages: ["tur"] })).json() as any;
    assert.equal(off.collection.ocr, false);
    assert.deepEqual(off.collection.ocrLanguages, ["tur"]);

    for (const bad of [
      { ocrLanguages: [] },
      { ocrLanguages: ["not-a-language"] },
      { ocrLanguages: ["eng", "tur", "fra", "deu", "spa", "ita"] },
      { ocr: "yes" },
    ]) {
      const response = await send("PATCH", url, bad);
      assert.equal(response.status, 400);
      assert.equal(((await response.json()) as any).code, "INVALID_REQUEST_BODY");
    }

    const publicBody = await (await request(`/v1/rag/collections/${created.collection.id}`, { headers: { "x-tenant-id": "default", "x-user-id": "local-dev" } })).json() as any;
    assert.equal(publicBody.collection.ocr, undefined);
  });

  it("JSON mapping: create normalization, replacement on PATCH, validation and reindex impact", async () => {
    const send = (method: string, path: string, body: unknown) => request(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const createResponse = await send("POST", "/v1/admin/collections", {
      displayName: "JSON Mapping Collection",
      embeddingProvider: "builtin",
      jsonMapping: {
        textField: "payload.body",
        idField: "payload.key",
        metadataFields: ["rating", "author.name", "rating"],
      },
    });
    const created = await createResponse.json() as any;
    assert.equal(createResponse.status, 201);
    const url = `/v1/admin/collections/${created.collection.id}`;
    const detail = (await (await request(url)).json() as any).collection;
    assert.deepEqual(detail.jsonMapping, {
      textField: "payload.body",
      idField: "payload.key",
      metadataFields: ["author.name", "rating"],
    });

    const impact = await (await send("POST", `${url}/validate`, { jsonMapping: { textField: "body" } })).json() as any;
    assert.deepEqual(impact.impact.reindexFields, ["jsonMapping"]);
    const unchanged = await (await send("POST", `${url}/validate`, { jsonMapping: detail.jsonMapping })).json() as any;
    assert.deepEqual(unchanged.impact.reindexFields, []);

    // The object is replaced as a whole: parts it does not name are the defaults, not the previous custom values.
    const replaced = await send("PATCH", url, { jsonMapping: { textField: "body" } });
    const replacedBody = await replaced.json() as any;
    assert.equal(replaced.status, 200);
    assert.deepEqual(replacedBody.collection.jsonMapping, { textField: "body", idField: "id", metadataFields: null });
    const reset = await send("PATCH", url, { jsonMapping: null });
    const resetBody = await reset.json() as any;
    assert.equal(reset.status, 200);
    assert.deepEqual(resetBody.collection.jsonMapping, DEFAULT_JSON_MAPPING);

    const tooManyMetadataFields = Array.from({ length: 33 }, (_value, index) => `field${index}`);
    for (const bad of [
      { jsonMapping: [] },
      { jsonMapping: { unknown: "x" } },
      { jsonMapping: { textField: "" } },
      { jsonMapping: { textField: "a..b" } },
      { jsonMapping: { textField: "__proto__" } },
      { jsonMapping: { idField: false } },
      { jsonMapping: { metadataFields: "category" } },
      { jsonMapping: { metadataFields: tooManyMetadataFields } },
    ]) {
      const response = await send("PATCH", url, bad);
      assert.equal(response.status, 400, JSON.stringify(bad));
      assert.equal(((await response.json()) as any).code, "INVALID_REQUEST_BODY");
    }

    const publicBody = await (await request(`/v1/rag/collections/${created.collection.id}`, { headers: { "x-tenant-id": "default", "x-user-id": "local-dev" } })).json() as any;
    assert.equal(publicBody.collection.jsonMapping, undefined);
    assert.deepEqual(publicBody.collection.indexState?.desiredSnapshot?.jsonMapping, DEFAULT_JSON_MAPPING, "the public index state carries it like the other index-shaping settings");
  });

  it("hybrid search: the retrieve and query handlers get the collection's hybrid settings and the keyword index", async () => {
    const send = (method: string, path: string, body: unknown) => request(path, {
      method,
      headers: { "content-type": "application/json", "x-tenant-id": "default", "x-user-id": "local-dev" },
      body: JSON.stringify(body),
    });
    const created = await (await send("POST", "/v1/admin/collections", { displayName: "Hybrid Handler Collection", embeddingProvider: "builtin", hybridSearch: false })).json() as any;
    const id = created.collection.id as string;
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "hybrid-handler" };
    const physical = "rag_default_hybrid_handler_v1";
    await registry.updateCollection(ctx, id, {
      status: "ready",
      activePhysicalCollection: physical,
      activeVersion: "v1",
      activeEmbeddingProvider: "builtin",
      activeEmbeddingModel: builtinEmbeddingModelIds()[0],
    });
    readablePhysicalCollections.set(physical, 3);
    resolveReadableCollectionOverride = async (req, deps) => {
      const collection = await deps.registry.getVisibleCollection(ctx, req.params.collectionId as string);
      assert.ok(collection);
      return collection;
    };

    try {
      retrieveCalls.length = 0;
      await send("POST", `/v1/rag/collections/${id}/retrieve`, { question: "q" });
      assert.equal(retrieveCalls.at(-1)?.hybrid, undefined);

      await send("PATCH", `/v1/admin/collections/${id}`, { hybridSearch: true, keywordWeight: 3 });
      await send("POST", `/v1/rag/collections/${id}/retrieve`, { question: "q" });
      assert.deepEqual(retrieveCalls.at(-1)?.hybrid, { weight: 3 });
      assert.equal(retrieveCalls.at(-1)?.keywordIndex, keywordIndex);

      answerCalls.length = 0;
      await send("PATCH", `/v1/admin/collections/${id}`, { keywordWeight: null });
      await send("POST", `/v1/rag/collections/${id}/query`, { question: "q" });
      assert.deepEqual(answerCalls.at(-1)?.hybrid, { weight: null });
      assert.equal(answerCalls.at(-1)?.keywordIndex, keywordIndex);
    } finally {
      resolveReadableCollectionOverride = undefined;
    }
  });

  it("neighbouring passages: both handlers get the collection's neighbours", async () => {
    const send = (method: string, path: string, body: unknown) => request(path, {
      method,
      headers: { "content-type": "application/json", "x-tenant-id": "default", "x-user-id": "local-dev" },
      body: JSON.stringify(body),
    });
    const created = await (await send("POST", "/v1/admin/collections", { displayName: "Neighbour Handler Collection", embeddingProvider: "builtin", neighbourPassages: false })).json() as any;
    const id = created.collection.id as string;
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "neighbour-handler" };
    const physical = "rag_default_neighbour_handler_v1";
    await registry.updateCollection(ctx, id, {
      status: "ready",
      activePhysicalCollection: physical,
      activeVersion: "v1",
      activeEmbeddingProvider: "builtin",
      activeEmbeddingModel: builtinEmbeddingModelIds()[0],
    });
    readablePhysicalCollections.set(physical, 3);
    resolveReadableCollectionOverride = async (req, deps) => {
      const collection = await deps.registry.getVisibleCollection(ctx, req.params.collectionId as string);
      assert.ok(collection);
      return collection;
    };

    try {
      retrieveCalls.length = 0;
      answerCalls.length = 0;
      await send("PATCH", `/v1/admin/collections/${id}`, { neighbourPassages: true, neighbourWindow: 2 });
      await send("POST", `/v1/rag/collections/${id}/retrieve`, { question: "q" });
      assert.deepEqual(retrieveCalls.at(-1)?.neighbours, { window: 2 });
      await send("POST", `/v1/rag/collections/${id}/query`, { question: "q" });
      assert.deepEqual(answerCalls.at(-1)?.neighbours, { window: 2 });
    } finally {
      resolveReadableCollectionOverride = undefined;
    }
  });

  it("admin collection validate skips Chroma checks for immediate-only changes", async () => {
    const createResponse = await request("/v1/admin/collections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        displayName: "Immediate Impact Collection",
        chunkSize: 128,
        chunkOverlap: 32,
        retrievalK: 5,
        retrievalDistanceThreshold: 0.3,
        embeddingProvider: "openai-compatible",
        embeddingModel: "bge-m3",
      }),
    });
    const createBody = await createResponse.json() as any;
    assert.equal(createResponse.status, 201);

    const ctx = { tenantId: "default", userId: "local-dev", requestId: "immediate-only-validate" };
    await registry.updateCollection(ctx, createBody.collection.id, {
      status: "ready",
      activePhysicalCollection: "unreachable-physical-collection",
      activeVersion: "v-immediate-only",
    });

    const response = await request(`/v1/admin/collections/${createBody.collection.id}/validate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ retrievalK: 11 }),
    });
    const body = await response.json() as any;

    assert.equal(response.status, 200);
    assert.equal(body.impact.reindexRequired, false);
    assert.equal(body.blockers.some((issue: any) => issue.code === "VECTOR_STORE_UNREACHABLE"), false);
    assert.equal(body.blockers.some((issue: any) => issue.code === "COLLECTION_ACTIVE_PHYSICAL_UNREADABLE"), false);
  });

  it("GET /v1/admin/models lists embedding models per provider and the default for new collections", async () => {
    const response = await request("/v1/admin/models", { method: "GET" });
    const body = await response.json() as any;

    assert.equal(response.status, 200);
    // A new collection that names no embedding uses the built-in model.
    assert.deepEqual(body.default, { provider: "builtin", model: builtinEmbeddingModelIds()[0] });
    assert.deepEqual(body.providers.builtin.models, builtinEmbeddingModelIds());
    // The tenant's embedding services (added in the panel) are listed with their models; none comes from config.
    assert.equal("openai-compatible" in body.providers, false);
    assert.deepEqual(body.embeddingServices.map((service: any) => service.id), [EMBED_SERVICE_ID]);
    const service = body.embeddingServices[0];
    assert.equal(service.reachable, true);
    assert.ok(service.models.includes("bge-m3:latest"));
    // The chat LLM is configured globally, not discovered here.
    assert.equal("chatModels" in body, false);
  });

  it("GET /v1/admin/config/defaults returns runtime create defaults", async () => {
    const response = await request("/v1/admin/config/defaults", {
      method: "GET",
      headers: {
        "x-tenant-id": "default",
        "x-user-id": "local-dev",
        "x-request-id": "config-defaults-test",
      },
    });
    const body = await response.json() as any;

    assert.equal(response.status, 200);
    assert.deepEqual(body.collectionDefaults, {
      distanceMetric: config.chromaDistanceMetric,
      chunkSize: config.collectionDefaults.chunkSize,
      chunkOverlap: config.collectionDefaults.chunkOverlap,
      retrievalK: config.collectionDefaults.retrievalK,
      retrievalDistanceThreshold: config.collectionDefaults.retrievalDistanceThreshold,
      hybridSearch: true,
      neighbourPassages: true,
      ocr: false,
      ocrLanguages: [...DEFAULT_OCR_LANGUAGES],
      jsonMapping: DEFAULT_JSON_MAPPING,
    });
    // New collections use the built-in model unless they name an embedding service; no default reranker.
    assert.deepEqual(body.modelDefaults, {
      embeddingProvider: "builtin",
      embeddingModel: builtinEmbeddingModelIds()[0],
      rerankModel: "",
    });
    // The chat LLM is the tenant's choice (GET /v1/admin/chat-settings), not a config default.
    assert.equal("chat" in body, false);
    assert.ok(!JSON.stringify(body).includes(TEST_CHAT_API_KEY));
  });

  it("GET /v1/admin/models soft-fails when the embedding service is unavailable", async () => {
    const previousReachable = embeddingServiceReachable;
    embeddingServiceReachable = false;

    try {
      const response = await request("/v1/admin/models", { method: "GET" });
      const body = await response.json() as any;

      assert.equal(response.status, 200);
      const service = body.embeddingServices.find((entry: any) => entry.id === EMBED_SERVICE_ID);
      assert.equal(service.reachable, false);
      assert.deepEqual(service.models, []);
      // Built-in models are always listed.
      assert.deepEqual(body.providers.builtin.models, builtinEmbeddingModelIds());
    } finally {
      embeddingServiceReachable = previousReachable;
    }
  });

  it("collection create and update reject the removed per-collection chatModel field with 400", async () => {
    const created = await request("/v1/admin/collections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Legacy Chat Client", chatModel: "gemma3:4b" }),
    });
    assert.equal(created.status, 400);
    assert.equal((await created.json() as any).code, "INVALID_REQUEST_BODY");

    const patched = await request(`/v1/admin/collections/${createdCollection.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chatModel: "gemma3:4b" }),
    });
    assert.equal(patched.status, 400);
  });

  it("POST /v1/admin/collections rejects the removed ozelgeDataPath field with 400 INVALID_REQUEST_BODY", async () => {
    const response = await request("/v1/admin/collections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Legacy Ozelge Client", ozelgeDataPath: "data/ozelge_veri.json" }),
    });
    const body = await response.json() as any;

    assert.equal(response.status, 400);
    assert.equal(body.code, "INVALID_REQUEST_BODY");
  });

  describe("Embedding model preflight", () => {
    const preflightCtx = { tenantId: "default", userId: "local-dev", requestId: "model-preflight" };

    async function createRegistryCollection(
      displayName: string,
      embeddingModel: string,
      embeddingProvider: "builtin" | "openai-compatible" = "openai-compatible",
    ) {
      return registry.createCollection(preflightCtx, {
        displayName,
        embeddingProvider,
        embeddingModel,
        ...(embeddingProvider === "openai-compatible" ? { embeddingServiceId: EMBED_SERVICE_ID } : {}),
        distanceMetric: "l2",
        chunkSize: 500,
        chunkOverlap: 50,
        retrievalK: 5,
        retrievalDistanceThreshold: 1,
      });
    }

    async function countVisibleCollections(): Promise<number> {
      return (await registry.listVisibleCollections(preflightCtx)).length;
    }

    it("POST /v1/admin/collections rejects a missing embedding model with 422 UNAVAILABLE_MODEL and creates nothing", async () => {
      const before = await countVisibleCollections();
      const response = await request("/v1/admin/collections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "Preflight Missing Embed", embeddingProvider: "openai-compatible", embeddingModel: "not-pulled-embed" }),
      });
      const body = await response.json() as any;

      assert.equal(response.status, 422);
      assert.equal(body.code, "UNAVAILABLE_MODEL");
      assert.match(body.message, /Collection cannot be created\./);
      assert.match(body.message, /Embedding model 'not-pulled-embed' is not offered by the embedding service/);
      assert.equal(body.details.embeddingProvider, "openai-compatible");
      assert.deepEqual(body.details.availableModels, availableEmbeddingModels);
      assert.equal(await countVisibleCollections(), before);
    });

    it("POST /v1/admin/collections does not depend on the chat LLM (retrieve-only collections)", async () => {
      chatProviderModelListed = false;
      try {
        const response = await request("/v1/admin/collections", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ displayName: "Preflight Without Chat" }),
        });
        assert.equal(response.status, 201);
      } finally {
        chatProviderModelListed = true;
      }
    });

    it("POST /v1/admin/collections accepts ':latest'-tagged models for untagged names", async () => {
      // availableEmbeddingModels contains "bge-m3:latest"; the request uses "bge-m3".
      const response = await request("/v1/admin/collections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "Preflight Latest Tag", embeddingProvider: "openai-compatible", embeddingModel: "bge-m3" }),
      });

      assert.equal(response.status, 201);
    });

    it("POST /v1/admin/collections returns 503 EMBEDDING_PROVIDER_UNREACHABLE when the service is down and creates nothing", async () => {
      const previousReachable = embeddingServiceReachable;
      embeddingServiceReachable = false;
      const before = await countVisibleCollections();

      try {
        const response = await request("/v1/admin/collections", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ displayName: "Preflight Service Down", embeddingProvider: "openai-compatible", embeddingModel: EMBED_MODEL }),
        });
        const body = await response.json() as any;

        assert.equal(response.status, 503);
        assert.equal(body.code, "EMBEDDING_PROVIDER_UNREACHABLE");
        assert.equal(body.details.embeddingBaseUrl, "http://embed.test/v1");
        assert.equal(await countVisibleCollections(), before);
      } finally {
        embeddingServiceReachable = previousReachable;
      }
    });

    it("POST /v1/admin/collections/:id/reindex rejects a missing embedding model with 422 and does not start a job", async () => {
      const collection = await createRegistryCollection("Preflight Reindex Missing Embed", "not-pulled-embed");

      const response = await request(`/v1/admin/collections/${collection.id}/reindex`, { method: "POST" });
      const body = await response.json() as any;

      assert.equal(response.status, 422);
      assert.equal(body.code, "UNAVAILABLE_MODEL");
      assert.match(body.message, /^Re-index cannot start\. Embedding model 'not-pulled-embed' is not offered by the embedding service\./);
      assert.equal(await registry.getActiveJobForCollection(preflightCtx, collection.id), null);
      const unchanged = await registry.getVisibleCollection(preflightCtx, collection.id);
      assert.notEqual(unchanged?.status, "indexing");
    });

    it("POST /v1/admin/collections/:id/reindex returns 503 EMBEDDING_PROVIDER_UNREACHABLE when the service is down", async () => {
      const collection = await createRegistryCollection("Preflight Reindex Service Down", EMBED_MODEL);
      const previousReachable = embeddingServiceReachable;
      embeddingServiceReachable = false;

      try {
        const response = await request(`/v1/admin/collections/${collection.id}/reindex`, { method: "POST" });
        const body = await response.json() as any;

        assert.equal(response.status, 503);
        assert.equal(body.code, "EMBEDDING_PROVIDER_UNREACHABLE");
        assert.equal(await registry.getActiveJobForCollection(preflightCtx, collection.id), null);
      } finally {
        embeddingServiceReachable = previousReachable;
      }
    });

    it("POST /v1/admin/collections accepts the builtin provider without a download and rejects unknown built-in models", async () => {
      const accepted = await request("/v1/admin/collections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "Preflight Builtin", embeddingProvider: "builtin" }),
      });
      assert.equal(accepted.status, 201);
      const createdId = (await accepted.json() as any).collection.id;
      const saved = await registry.getVisibleCollection(preflightCtx, createdId);
      // Another provider than the configured default: its own default model is used.
      assert.equal(saved?.embeddingProvider, "builtin");
      assert.equal(saved?.embeddingModel, builtinEmbeddingModelIds()[0]);

      const rejected = await request("/v1/admin/collections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "Preflight Unknown Builtin", embeddingProvider: "builtin", embeddingModel: "not-in-catalog" }),
      });
      const body = await rejected.json() as any;
      assert.equal(rejected.status, 422);
      assert.equal(body.code, "UNAVAILABLE_MODEL");
      assert.deepEqual(body.details.availableModels, builtinEmbeddingModelIds());
    });

    it("POST /v1/admin/collections rejects openai-compatible when no embedding service is configured", async () => {
      // A tenant that has added no embedding service yet.
      const builtinOnly = await startEphemeralApp({
        registry: createSqliteCollectionRegistry({ dbPath: ":memory:" }),
        jobRunner,
        runtimeConfig: testRuntimeConfig,
        logEvent: () => {},
      });
      try {
        const response = await fetch(`${builtinOnly.baseUrl}/v1/admin/collections`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ displayName: "Needs External", embeddingProvider: "openai-compatible", embeddingModel: "nomic-embed-text" }),
        });
        const body = await response.json() as any;
        assert.equal(response.status, 422);
        assert.equal(body.code, "EMBEDDING_PROVIDER_NOT_CONFIGURED");
      } finally {
        await stopServer(builtinOnly.server);
      }
    });

    it("POST /v1/admin/collections/:id/reindex reports an active job (409) before probing models", async () => {
      const collection = await createRegistryCollection("Preflight Reindex Conflict", EMBED_MODEL);
      const first = await request(`/v1/admin/collections/${collection.id}/reindex`, { method: "POST" });
      assert.equal(first.status, 202);
      const firstBody = await first.json() as any;

      // Even with the embedding model now missing, the in-flight job is the more useful answer.
      await registry.updateCollection(preflightCtx, collection.id, { embeddingModel: "not-pulled-embed" });
      const second = await request(`/v1/admin/collections/${collection.id}/reindex`, { method: "POST" });
      const secondBody = await second.json() as any;

      assert.equal(second.status, 409);
      assert.equal(secondBody.code, "COLLECTION_INDEX_ALREADY_RUNNING");
      assert.equal(secondBody.details.jobId, firstBody.job.id);
      await registry.cancelIndexJob(firstBody.job.id);
    });

    it("POST /v1/admin/collections/:id/reindex validates mode and the job reports mode, full reason and reuse counts", async () => {
      const collection = await createRegistryCollection("Incremental Mode Contract", EMBED_MODEL);
      const post = (body: unknown) => request(`/v1/admin/collections/${collection.id}/reindex`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

      for (const invalid of [{ mode: "turbo" }, { mode: "full", extra: true }]) {
        const response = await post(invalid);
        const body = await response.json() as any;
        assert.equal(response.status, 400);
        assert.equal(body.code, "INVALID_REQUEST_BODY");
      }
      assert.equal(await registry.getActiveJobForCollection(preflightCtx, collection.id), null);

      const started = await post({ mode: "full" });
      const startedBody = await started.json() as any;
      assert.equal(started.status, 202);
      assert.equal(startedBody.job.requestedMode, "full");
      const jobId = startedBody.job.id as string;

      // Before the build decides: requested mode only.
      const queued = await (await request(`/v1/admin/jobs/${jobId}`)).json() as any;
      assert.equal(queued.job.requestedMode, "full");
      assert.equal(queued.job.mode, null);
      assert.equal(queued.job.fullReason, null);
      assert.equal(queued.job.reusedFileCount, null);
      assert.equal(queued.job.reusedChunkCount, null);

      // The build records its plan while it runs; the job API shows it.
      const running = await registry.markIndexJobRunning(jobId);
      await registry.recordIndexJobPlan!(jobId, { mode: "full", fullReason: "requested" });
      await registry.recordIndexJobPlan!(jobId, { mode: "full", fullReason: "requested", reusedFileCount: 0, reusedChunkCount: 0 });
      const planned = await (await request(`/v1/admin/jobs/${jobId}`)).json() as any;
      assert.equal(planned.job.mode, "full");
      assert.equal(planned.job.fullReason, "requested");
      assert.equal(planned.job.reusedFileCount, 0);
      assert.equal(planned.job.reusedChunkCount, 0);
      const listed = await (await request(`/v1/admin/jobs?collectionId=${collection.id}`)).json() as any;
      const listedJob = listed.jobs.find((item: any) => item.job.id === jobId)?.job;
      assert.equal(listedJob?.mode, "full");
      assert.equal(listedJob?.requestedMode, "full");

      // A finished job's snapshot records the settings the build used, with the index format version.
      await registry.createPhysicalCollectionRecord({
        name: running.targetPhysicalCollection,
        tenantId: running.tenantId,
        collectionId: collection.id,
        version: running.targetVersion,
        storeConfiguration: running.targetStoreConfiguration,
      });
      await registry.completeIndexJob(jobId, {
        indexedFileCount: 1,
        documentCount: 1,
        chunkCount: 3,
        activePhysicalCollection: running.targetPhysicalCollection,
        activeVersion: running.targetVersion,
        retentionMs: 1000,
        indexSettings: {
          chunkSize: 500,
          chunkOverlap: 50,
          distanceMetric: "l2",
          formatVersion: INDEX_FORMAT_VERSION,
          formatFingerprint: "1;pkg@1.0.0",
          embeddingEndpoint: null,
          ocr: false,
          ocrLanguages: null,
          jsonMapping: DEFAULT_JSON_MAPPING,
        },
      });
      const indexed = await registry.getVisibleCollection(preflightCtx, collection.id);
      assert.equal(indexed?.indexState?.activeSnapshot?.formatVersion, INDEX_FORMAT_VERSION);
      // The fingerprint and the endpoint are kept for the next incremental check, but never count as changed settings.
      assert.equal(indexed?.indexState?.activeSnapshot?.formatFingerprint, "1;pkg@1.0.0");
      assert.equal(indexed?.indexState?.activeSnapshot?.embeddingEndpoint, null);
      assert.equal(indexed?.indexState?.status, "synced");

      // No body at all is "auto".
      const auto = await request(`/v1/admin/collections/${collection.id}/reindex`, { method: "POST" });
      const autoBody = await auto.json() as any;
      assert.equal(auto.status, 202);
      assert.equal(autoBody.job.requestedMode, "auto");
      await registry.cancelIndexJob(autoBody.job.id);
    });
  });

  it("admin collection update is tenant-scoped and returns 403 for another tenant", async () => {
    const response = await request(`/v1/admin/collections/${createdCollection.id}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        "x-tenant-id": "other-tenant",
      },
      body: JSON.stringify({ displayName: "Should Fail" }),
    });

    const body = await response.json() as any;
    assert.equal(response.status, 403);
    assert.equal(body.code, "COLLECTION_FORBIDDEN");
  });

  it("GET /v1/admin/collections/:collectionId/physical-collections exposes lifecycle visibility for active, failed_build and cleanup-bound records", async () => {
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "physical-visibility" };
    const collection = await registry.createCollection(ctx, {
      displayName: "Physical Visibility",
      embeddingModel: "embed",
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 5,
      retrievalDistanceThreshold: 1,
    });

    const firstQueued = await registry.beginIndexJob(ctx, collection.id, {
      targetVersion: "20260701t110000_000z",
    });
    const firstRunning = await registry.markIndexJobRunning(firstQueued.id);
    await registry.createPhysicalCollectionRecord({
      name: firstRunning.targetPhysicalCollection,
      tenantId: ctx.tenantId,
      collectionId: collection.id,
      version: firstRunning.targetVersion,
      storeConfiguration: firstRunning.targetStoreConfiguration,
    });
    await registry.completeIndexJob(firstRunning.id, {
      activePhysicalCollection: firstRunning.targetPhysicalCollection,
      activeVersion: firstRunning.targetVersion,
      documentCount: 10,
      chunkCount: 40,
      retentionMs: 0,
    });

    const secondQueued = await registry.beginIndexJob(ctx, collection.id, {
      targetVersion: "20260701t111000_000z",
    });
    const secondRunning = await registry.markIndexJobRunning(secondQueued.id);
    await registry.createPhysicalCollectionRecord({
      name: secondRunning.targetPhysicalCollection,
      tenantId: ctx.tenantId,
      collectionId: collection.id,
      version: secondRunning.targetVersion,
      storeConfiguration: secondRunning.targetStoreConfiguration,
    });
    await registry.completeIndexJob(secondRunning.id, {
      activePhysicalCollection: secondRunning.targetPhysicalCollection,
      activeVersion: secondRunning.targetVersion,
      documentCount: 12,
      chunkCount: 48,
      retentionMs: 0,
    });

    const failedQueued = await registry.beginIndexJob(ctx, collection.id, {
      targetVersion: "20260701t112000_000z",
    });
    const failedRunning = await registry.markIndexJobRunning(failedQueued.id);
    await registry.createPhysicalCollectionRecord({
      name: failedRunning.targetPhysicalCollection,
      tenantId: ctx.tenantId,
      collectionId: collection.id,
      version: failedRunning.targetVersion,
      storeConfiguration: failedRunning.targetStoreConfiguration,
    });
    await registry.failIndexJob(failedRunning.id, "Injected failed build");

    const response = await request(`/v1/admin/collections/${collection.id}/physical-collections`, {
      headers: { "x-tenant-id": "default" },
    });
    const body = await response.json() as any;

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(body.collectionId, collection.id);
    assert.deepEqual(
      body.physicalCollections.map((record: any) => ({
        status: record.status,
        version: record.version,
      })),
      [
        { status: "failed_build", version: "20260701t112000_000z" },
        { status: "active", version: "20260701t111000_000z" },
        { status: "delete_pending", version: "20260701t110000_000z" },
      ],
    );
    assert.equal(body.physicalCollections[0].cleanupError, "Injected failed build");
    assert.equal(body.physicalCollections[1].chunkCount, 48);
    assert.equal(typeof body.physicalCollections[2].deleteAfter, "string");
  });

  it("admin physical collection visibility is tenant-scoped and returns 403 for another tenant", async () => {
    const response = await request(`/v1/admin/collections/${createdCollection.id}/physical-collections`, {
      headers: { "x-tenant-id": "other-tenant" },
    });

    const body = await response.json() as any;
    assert.equal(response.status, 403);
    assert.equal(body.code, "COLLECTION_FORBIDDEN");
  });

  it("admin job lookup is tenant-scoped", async () => {
    const response = await request(`/v1/admin/jobs/${activeJobId}`, {
      headers: { "x-tenant-id": "other-tenant" },
    });

    const body = await response.json() as any;
    assert.equal(response.status, 404);
    assert.equal(body.code, "ROUTE_NOT_FOUND");
  });

  it("admin job lookup returns the target physical collection and is not recorded in the audit log", async () => {
    operationalLogs.length = 0;
    const response = await request(`/v1/admin/jobs/${activeJobId}`);
    const body = await response.json() as any;

    assert.equal(response.status, 200);
    assert.equal(body.job.id, activeJobId);
    assert.equal(typeof body.job.targetPhysicalCollection, "string");

    // Reading a job (the panel polls it while a job runs) changes nothing, so it does not fill the audit log.
    assert.equal(operationalLogs.some((event) => event.jobId === activeJobId), false);
  });

  it("GET /v1/admin/jobs lists tenant jobs with filters and cursor pagination", async () => {
    async function createQueuedJob(displayName: string, tenantId = "default") {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (tenantId !== "default") headers["x-tenant-id"] = tenantId;

      const createResponse = await request("/v1/admin/collections", {
        method: "POST",
        headers,
        body: JSON.stringify({ displayName }),
      });
      const createBody = await createResponse.json() as any;
      assert.equal(createResponse.status, 201);

      const reindexResponse = await request(`/v1/admin/collections/${createBody.collection.id}/reindex`, {
        method: "POST",
        headers,
      });
      const reindexBody = await reindexResponse.json() as any;
      assert.equal(reindexResponse.status, 202);

      return {
        collectionId: createBody.collection.id,
        jobId: reindexBody.job.id,
        targetPhysicalCollection: reindexBody.job.targetPhysicalCollection as string,
        targetVersion: reindexBody.job.targetVersion as string,
        tenantId,
      };
    }

    const queuedDefault = await createQueuedJob("Jobs List Queued");
    const runningDefault = await createQueuedJob("Jobs List Running");
    const succeededDefault = await createQueuedJob("Jobs List Succeeded");
    const otherTenantQueued = await createQueuedJob("Jobs List Other Tenant", "other-tenant");

    await registry.markIndexJobRunning(runningDefault.jobId);

    const runningJob = await registry.getJob(runningDefault.jobId);
    assert.ok(runningJob);
    await registry.markIndexJobRunning(succeededDefault.jobId);

    const succeededRunningJob = await registry.getJob(succeededDefault.jobId);
    assert.ok(succeededRunningJob);
    await registry.createPhysicalCollectionRecord({
      name: succeededRunningJob.targetPhysicalCollection,
      tenantId: "default",
      collectionId: succeededDefault.collectionId,
      version: succeededRunningJob.targetVersion,
      storeConfiguration: succeededRunningJob.targetStoreConfiguration,
    });
    await registry.completeIndexJob(succeededDefault.jobId, {
      activePhysicalCollection: succeededRunningJob.targetPhysicalCollection,
      activeVersion: succeededRunningJob.targetVersion,
      documentCount: 3,
      chunkCount: 9,
      retentionMs: 0,
    });

    const syncedCollection = await registry.getVisibleCollection(
      { tenantId: "default", userId: "local-dev", requestId: "jobs-list-sync" },
      succeededDefault.collectionId,
    );
    assert.ok(syncedCollection);
    assert.equal(syncedCollection?.indexState?.status, "synced");
    assert.equal(syncedCollection?.indexState?.reindexRequired, false);

    await registry.updateCollection(
      { tenantId: "default", userId: "local-dev", requestId: "jobs-list-dirty" },
      succeededDefault.collectionId,
      {
        chunkOverlap: 8,
      },
    );

    const dirtyCollection = await registry.getVisibleCollection(
      { tenantId: "default", userId: "local-dev", requestId: "jobs-list-dirty-read" },
      succeededDefault.collectionId,
    );
    assert.ok(dirtyCollection);
    assert.equal(dirtyCollection?.indexState?.status, "reindex_required");
    assert.equal(dirtyCollection?.indexState?.reindexRequired, true);
    assert.ok(dirtyCollection?.indexState?.changedFields.includes("chunkOverlap"));

    const firstPageResponse = await request("/v1/admin/jobs?limit=2");
    const firstPage = await firstPageResponse.json() as any;
    assert.equal(firstPageResponse.status, 200);
    assert.equal(Array.isArray(firstPage.jobs), true);
    assert.equal(firstPage.jobs.length, 2);
    assert.equal(typeof firstPage.nextCursor, "string");
    assert.equal(firstPage.jobs.every((entry: any) => entry.job.tenantId === "default"), true);
    assert.equal(firstPage.jobs.every((entry: any) => entry.collection && entry.collection.id === entry.job.collectionId), true);

    const firstPageIds = new Set(firstPage.jobs.map((entry: any) => entry.job.id));
    assert.equal(firstPageIds.has(succeededDefault.jobId), true);

    const secondPageResponse = await request(`/v1/admin/jobs?limit=2&cursor=${encodeURIComponent(firstPage.nextCursor)}`);
    const secondPage = await secondPageResponse.json() as any;
    assert.equal(secondPageResponse.status, 200);
    assert.equal(Array.isArray(secondPage.jobs), true);
    assert.equal(secondPage.jobs.every((entry: any) => !firstPageIds.has(entry.job.id)), true);

    const combinedIds = new Set([...firstPage.jobs, ...secondPage.jobs].map((entry: any) => entry.job.id));
    assert.equal(combinedIds.has(queuedDefault.jobId), true);
    assert.equal(combinedIds.has(runningDefault.jobId), true);
    assert.equal(combinedIds.has(succeededDefault.jobId), true);

    const runningResponse = await request("/v1/admin/jobs?status=running");
    const runningBody = await runningResponse.json() as any;
    assert.equal(runningResponse.status, 200);
    assert.equal(runningBody.jobs.every((entry: any) => entry.job.status === "running"), true);
    assert.equal(runningBody.jobs.some((entry: any) => entry.job.id === runningDefault.jobId), true);

    const collectionResponse = await request(`/v1/admin/jobs?collectionId=${succeededDefault.collectionId}`);
    const collectionBody = await collectionResponse.json() as any;
    assert.equal(collectionResponse.status, 200);
    assert.equal(collectionBody.jobs.length, 1);
    assert.equal(collectionBody.jobs[0]?.job.collectionId, succeededDefault.collectionId);
    assert.equal(collectionBody.jobs[0]?.collection?.displayName, "Jobs List Succeeded");
    assert.equal(collectionBody.jobs[0]?.collection?.status, "ready");

    const otherTenantResponse = await request("/v1/admin/jobs?limit=10", {
      headers: {
        "x-tenant-id": "other-tenant",
      },
    });
    const otherTenantBody = await otherTenantResponse.json() as any;
    assert.equal(otherTenantResponse.status, 200);
    assert.equal(otherTenantBody.jobs.some((entry: any) => entry.job.id === otherTenantQueued.jobId), true);
    assert.equal(otherTenantBody.jobs.some((entry: any) => entry.job.collectionId === queuedDefault.collectionId), false);
  });

  it("GET /v1/admin/jobs(/:jobId) say whether the collection exists and whether the job is its latest", async () => {
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "job-context-flags" };
    const input = {
      displayName: "Job Flags",
      embeddingModel: "embed",
      distanceMetric: "l2" as const,
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 5,
      retrievalDistanceThreshold: 1,
    };
    const collection = await registry.createCollection(ctx, input);
    const older = await registry.beginIndexJob(ctx, collection.id);
    await registry.failIndexJob(older.id, "first attempt failed");
    // createdAt has millisecond precision; keep the two jobs apart so "latest" does not depend on the id tie-break.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const latest = await registry.beginIndexJob(ctx, collection.id);
    await registry.failIndexJob(latest.id, "second attempt failed");

    const gone = await registry.createCollection(ctx, { ...input, displayName: "Job Flags Gone" });
    const goneJob = await registry.beginIndexJob(ctx, gone.id);
    await registry.failIndexJob(goneJob.id, "failed before the collection was deleted");
    await registry.deleteCollection(ctx, gone.id);

    const flagsOf = async (jobId: string) => {
      const single = await (await request(`/v1/admin/jobs/${jobId}`)).json() as any;
      const list = await (await request("/v1/admin/jobs?limit=100")).json() as any;
      const listed = list.jobs.find((entry: any) => entry.job.id === jobId);
      assert.ok(listed, "the job is on the first page of the list");
      const pick = ({ collectionExists, isLatestForCollection }: any) => ({ collectionExists, isLatestForCollection });
      // The list and the single job agree.
      assert.deepEqual(pick(listed.job), pick(single.job));
      return pick(single.job);
    };

    assert.deepEqual(await flagsOf(latest.id), { collectionExists: true, isLatestForCollection: true });
    assert.deepEqual(await flagsOf(older.id), { collectionExists: true, isLatestForCollection: false });
    assert.deepEqual(await flagsOf(goneJob.id), { collectionExists: false, isLatestForCollection: true });

    // A page that is filtered to hide the newest job still tells the truth about the older one.
    const failedOnly = await (await request(`/v1/admin/jobs?collectionId=${collection.id}&status=failed`)).json() as any;
    assert.equal(failedOnly.jobs.find((entry: any) => entry.job.id === older.id).job.isLatestForCollection, false);

    // Another tenant cannot see the flags (or the job) at all.
    const otherTenant = await request(`/v1/admin/jobs/${latest.id}`, { headers: { "x-tenant-id": "other-tenant" } });
    assert.equal(otherTenant.status, 404);
  });

  it("duplicate reindex -> 409", async () => {

    const res2 = await request(`/v1/admin/collections/${createdCollection.id}/reindex`, {
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    
    assert.equal(res2.status, 409);
    const body2 = await res2.json() as any;
    assert.equal(body2.code, "COLLECTION_INDEX_ALREADY_RUNNING");
  });

  it("DELETE /v1/admin/jobs/:jobId removes terminal jobs and hides them from the list", async () => {
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "job-delete-terminal" };
    const collection = await registry.createCollection(ctx, {
      displayName: "Job Delete Terminal",
      embeddingModel: "embed",
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 5,
      retrievalDistanceThreshold: 1,
    });

    const job = await registry.beginIndexJob(ctx, collection.id);
    await registry.markIndexJobRunning(job.id);
    const running = await registry.getJob(job.id);
    assert.ok(running);
    await registry.createPhysicalCollectionRecord({
      name: running.targetPhysicalCollection,
      tenantId: ctx.tenantId,
      collectionId: collection.id,
      version: running.targetVersion,
      storeConfiguration: running.targetStoreConfiguration,
    });
    await registry.completeIndexJob(job.id, {
      activePhysicalCollection: running.targetPhysicalCollection,
      activeVersion: running.targetVersion,
      documentCount: 2,
      chunkCount: 4,
      retentionMs: 0,
    });

    const deleteResponse = await request(`/v1/admin/jobs/${job.id}`, {
      method: "DELETE",
      headers: { "x-tenant-id": "default" },
    });
    assert.equal(deleteResponse.status, 204);

    const getResponse = await request(`/v1/admin/jobs/${job.id}`, {
      headers: { "x-tenant-id": "default" },
    });
    assert.equal(getResponse.status, 404);

    const listResponse = await request(`/v1/admin/jobs?collectionId=${encodeURIComponent(collection.id)}`, {
      headers: { "x-tenant-id": "default" },
    });
    const listBody = await listResponse.json() as any;
    assert.equal(listResponse.status, 200);
    assert.equal(listBody.jobs.some((entry: any) => entry.job.id === job.id), false);
  });

  it("DELETE /v1/admin/jobs/:jobId rejects queued or running jobs", async () => {
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "job-delete-running" };
    const collection = await registry.createCollection(ctx, {
      displayName: "Job Delete Running",
      embeddingModel: "embed",
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 5,
      retrievalDistanceThreshold: 1,
    });

    const job = await registry.beginIndexJob(ctx, collection.id);
    const deleteResponse = await request(`/v1/admin/jobs/${job.id}`, {
      method: "DELETE",
      headers: { "x-tenant-id": "default" },
    });
    const body = await deleteResponse.json() as any;
    assert.equal(deleteResponse.status, 400);
    assert.equal(body.code, "INVALID_JOB_STATUS");
  });

  it("GET /v1/admin/jobs/:jobId/events returns the persisted job timeline", async () => {
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "job-events" };
    const collection = await registry.createCollection(ctx, {
      displayName: "Job Events",
      embeddingModel: "embed",
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 5,
      retrievalDistanceThreshold: 1,
    });

    const queuedJob = await registry.beginIndexJob(ctx, collection.id);
    await registry.markIndexJobRunning(queuedJob.id);

    const response = await request(`/v1/admin/jobs/${queuedJob.id}/events`, {
      headers: { "x-tenant-id": "default" },
    });
    const body = await response.json() as any;

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(body.jobId, queuedJob.id);
    assert.deepEqual(body.events.map((event: any) => event.code), [
      "JOB_QUEUED",
      "JOB_RUNNING",
    ]);
    assert.deepEqual(body.events.map((event: any) => event.stage), [
      "queued",
      "running",
    ]);
    assert.deepEqual(body.events.map((event: any) => event.sequence), [1, 2]);
  });

  it("GET /v1/admin/jobs(/:jobId) gives running jobs a server-computed progress and finished jobs none", async () => {
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "job-progress" };
    const collection = await registry.createCollection(ctx, {
      displayName: "Job Progress",
      embeddingModel: "embed",
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 5,
      retrievalDistanceThreshold: 1,
    });
    const queued = await registry.beginIndexJob(ctx, collection.id);
    const running = await registry.markIndexJobRunning(queued.id);
    await registry.appendJobEvent(running.id, {
      status: "running",
      stage: "loading_source",
      code: "SOURCE_ANALYSIS_COMPLETED",
      message: "Indexing source analysis completed.",
      details: { fileCount: 2, indexedFileCount: 2, parsedSourceDocumentCount: 22 },
      progress: { phase: 3, phaseCount: 6, itemsCompleted: 22, unit: "documents" },
    });
    await registry.appendJobEvent(running.id, {
      status: "running",
      stage: "chunking",
      code: "CHUNKING_COMPLETED",
      message: "Chunking completed.",
      details: { indexedFileCount: 2, documentCount: 22, chunkCount: 91 },
      progress: { phase: 4, phaseCount: 6, itemsCompleted: 91, itemsTotal: 91, unit: "chunks" },
    });

    const latestProgressEventTime = async (code: string) => {
      const events = (await (await request(`/v1/admin/jobs/${running.id}/events`)).json() as any).events;
      return events.filter((event: any) => event.code === code).at(-1).createdAt as string;
    };
    const expected = {
      step: 4,
      stepCount: 6,
      percent: 67,
      message: "Chunking completed.",
      indexedFileCount: 2,
      chunkCount: 91,
      // Not inside step 5 yet: no sub-stage. The counts and the time come from the latest event with progress.
      stage: null,
      itemsCompleted: 91,
      itemsTotal: 91,
      unit: "chunks",
      updatedAt: await latestProgressEventTime("CHUNKING_COMPLETED"),
    };
    assert.equal(typeof expected.updatedAt, "string");
    const single = await request(`/v1/admin/jobs/${running.id}`);
    assert.equal(single.status, 200);
    const singleJob = (await single.json() as any).job;
    assert.deepEqual(singleJob.progress, expected);
    // The internal lock token is never part of a job response (and not in the IndexJob schema).
    assert.equal("lockToken" in singleJob, false);

    const list = await request(`/v1/admin/jobs?collectionId=${encodeURIComponent(collection.id)}`);
    const listed = (await list.json() as any).jobs.find((item: any) => item.job.id === running.id);
    assert.deepEqual(listed.job.progress, expected);
    assert.equal("lockToken" in listed.job, false);

    // Step 5: the embedding sub-stage, its counts and when it was last reported.
    await registry.appendJobEvent(running.id, {
      status: "running",
      stage: "indexing",
      code: "CHUNKS_EMBEDDED",
      message: "Embedding chunks (16 of 91).",
      details: { chunkCount: 91, chunksEmbedded: 16 },
      progress: { phase: 5, phaseCount: 6, itemsCompleted: 16, itemsTotal: 91, unit: "chunks" },
    });
    const embedding = (await (await request(`/v1/admin/jobs/${running.id}`)).json() as any).job.progress;
    assert.deepEqual(embedding, {
      step: 5,
      stepCount: 6,
      percent: 70,
      message: "Embedding chunks (16 of 91).",
      indexedFileCount: 2,
      chunkCount: 91,
      stage: "embedding",
      itemsCompleted: 16,
      itemsTotal: 91,
      unit: "chunks",
      updatedAt: await latestProgressEventTime("CHUNKS_EMBEDDED"),
    });

    await registry.createPhysicalCollectionRecord({
      name: running.targetPhysicalCollection,
      tenantId: ctx.tenantId,
      collectionId: collection.id,
      version: running.targetVersion,
      storeConfiguration: running.targetStoreConfiguration,
    });
    await registry.completeIndexJob(running.id, { indexedFileCount: 2, documentCount: 22, chunkCount: 91, retentionMs: 0 });

    const finished = await (await request(`/v1/admin/jobs/${running.id}`)).json() as any;
    assert.equal(finished.job.status, "succeeded");
    assert.equal(finished.job.progress, undefined);
    assert.equal(finished.job.indexedFileCount, 2);
    assert.equal(finished.job.documentCount, 22);

    const publicList = await (await request("/v1/rag/collections")).json() as any;
    const publicCollection = publicList.collections.find((item: any) => item.id === collection.id);
    assert.equal(publicCollection.indexedFileCount, 2);
    assert.equal(publicCollection.chunkCount, 91);
  });

  it("POST /v1/admin/jobs/bulk-delete removes terminal jobs and hides them from the list", async () => {
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "job-bulk-delete-terminal" };

    const createTerminalJob = async (displayName: string) => {
      const collection = await registry.createCollection(ctx, {
        displayName,
        embeddingModel: "embed",
        distanceMetric: "l2",
        chunkSize: 500,
        chunkOverlap: 50,
        retrievalK: 5,
        retrievalDistanceThreshold: 1,
      });

      const job = await registry.beginIndexJob(ctx, collection.id);
      await registry.markIndexJobRunning(job.id);
      const running = await registry.getJob(job.id);
      assert.ok(running);
      await registry.createPhysicalCollectionRecord({
        name: running.targetPhysicalCollection,
        tenantId: ctx.tenantId,
        collectionId: collection.id,
        version: running.targetVersion,
        storeConfiguration: running.targetStoreConfiguration,
      });
      await registry.completeIndexJob(job.id, {
        activePhysicalCollection: running.targetPhysicalCollection,
        activeVersion: running.targetVersion,
        documentCount: 2,
        chunkCount: 4,
        retentionMs: 0,
      });

      return job.id;
    };

    const jobIds = [
      await createTerminalJob("Job Bulk Delete Terminal 1"),
      await createTerminalJob("Job Bulk Delete Terminal 2"),
    ];

    const deleteResponse = await request("/v1/admin/jobs/bulk-delete", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tenant-id": "default",
      },
      body: JSON.stringify({ jobIds }),
    });
    assert.equal(deleteResponse.status, 204);

    for (const jobId of jobIds) {
      const getResponse = await request(`/v1/admin/jobs/${jobId}`, {
        headers: { "x-tenant-id": "default" },
      });
      assert.equal(getResponse.status, 404);
    }

    const listResponse = await request("/v1/admin/jobs?limit=25", {
      headers: { "x-tenant-id": "default" },
    });
    const listBody = await listResponse.json() as any;
    assert.equal(listResponse.status, 200);
    assert.equal(listBody.jobs.some((entry: any) => jobIds.includes(entry.job.id)), false);
  });

  it("POST /v1/admin/jobs/bulk-delete rejects queued or running jobs", async () => {
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "job-bulk-delete-running" };

    const terminalCollection = await registry.createCollection(ctx, {
      displayName: "Job Bulk Delete Terminal",
      embeddingModel: "embed",
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 5,
      retrievalDistanceThreshold: 1,
    });
    const terminalJob = await registry.beginIndexJob(ctx, terminalCollection.id);
    await registry.markIndexJobRunning(terminalJob.id);
    const runningTerminal = await registry.getJob(terminalJob.id);
    assert.ok(runningTerminal);
    await registry.createPhysicalCollectionRecord({
      name: runningTerminal.targetPhysicalCollection,
      tenantId: ctx.tenantId,
      collectionId: terminalCollection.id,
      version: runningTerminal.targetVersion,
      storeConfiguration: runningTerminal.targetStoreConfiguration,
    });
    await registry.completeIndexJob(terminalJob.id, {
      activePhysicalCollection: runningTerminal.targetPhysicalCollection,
      activeVersion: runningTerminal.targetVersion,
      documentCount: 2,
      chunkCount: 4,
      retentionMs: 0,
    });

    const queuedCollection = await registry.createCollection(ctx, {
      displayName: "Job Bulk Delete Queued",
      embeddingModel: "embed",
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 5,
      retrievalDistanceThreshold: 1,
    });
    const queuedJob = await registry.beginIndexJob(ctx, queuedCollection.id);

    const deleteResponse = await request("/v1/admin/jobs/bulk-delete", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tenant-id": "default",
      },
      body: JSON.stringify({ jobIds: [terminalJob.id, queuedJob.id] }),
    });
    const body = await deleteResponse.json() as any;

    assert.equal(deleteResponse.status, 400);
    assert.equal(body.code, "INVALID_JOB_STATUS");

    const terminalCheck = await request(`/v1/admin/jobs/${terminalJob.id}`, {
      headers: { "x-tenant-id": "default" },
    });
    const queuedCheck = await request(`/v1/admin/jobs/${queuedJob.id}`, {
      headers: { "x-tenant-id": "default" },
    });
    assert.equal(terminalCheck.status, 200);
    assert.equal(queuedCheck.status, 200);
  });

  it("POST /v1/admin/jobs/bulk-delete refuses a body with a field other than jobIds and deletes nothing", async () => {
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "job-bulk-delete-unknown-field" };
    const collection = await registry.createCollection(ctx, {
      displayName: "Job Bulk Delete Unknown Field",
      embeddingModel: "embed",
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 5,
      retrievalDistanceThreshold: 1,
    });
    const job = await registry.beginIndexJob(ctx, collection.id);
    await registry.markIndexJobRunning(job.id);
    const running = await registry.getJob(job.id);
    assert.ok(running);
    await registry.createPhysicalCollectionRecord({
      name: running.targetPhysicalCollection,
      tenantId: ctx.tenantId,
      collectionId: collection.id,
      version: running.targetVersion,
      storeConfiguration: running.targetStoreConfiguration,
    });
    await registry.completeIndexJob(job.id, {
      activePhysicalCollection: running.targetPhysicalCollection,
      activeVersion: running.targetVersion,
      documentCount: 2,
      chunkCount: 4,
      retentionMs: 0,
    });

    const refused = await request("/v1/admin/jobs/bulk-delete", {
      method: "POST",
      headers: { "content-type": "application/json", "x-tenant-id": "default" },
      body: JSON.stringify({ jobIds: [job.id], dryRun: true }),
    });
    const refusedBody = await refused.json() as any;
    assert.equal(refused.status, 400);
    assert.equal(refusedBody.code, "INVALID_REQUEST_BODY");
    assert.ok(Array.isArray(refusedBody.details.issues), "the issue list names the field");
    assert.equal((await request(`/v1/admin/jobs/${job.id}`, { headers: { "x-tenant-id": "default" } })).status, 200, "nothing was deleted");

    const deleted = await request("/v1/admin/jobs/bulk-delete", {
      method: "POST",
      headers: { "content-type": "application/json", "x-tenant-id": "default" },
      body: JSON.stringify({ jobIds: [job.id] }),
    });
    assert.equal(deleted.status, 204, "the same jobs go with a body that holds only jobIds");
    assert.equal((await request(`/v1/admin/jobs/${job.id}`, { headers: { "x-tenant-id": "default" } })).status, 404);
  });

  it("maps RAG MODEL_BACKPRESSURE errors to HTTP 503", async () => {
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "backpressure" };
    const activePhysicalCollection = "api-test-backpressure";

    await registry.updateCollection(ctx, createdCollection.id, {
      status: "ready",
      activePhysicalCollection,
      activeVersion: "v-backpressure",
      embeddingModel: "embed-collection-specific",
    });

    resolveReadableCollectionOverride = async (req, deps, _runtimeConfig) => {
      const collectionId = req.params.collectionId as string;
      const collection = await deps.registry.getVisibleCollection(ctx, collectionId);
      assert.ok(collection);
      return collection;
    };
    answerOverride = async () => {
      throw new RagQueryError("MODEL_BACKPRESSURE", "model queue timed out", 503);
    };

    try {
      const response = await request(`/v1/rag/collections/${createdCollection.id}/query`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "overload?" }),
      });
      const body = await response.json() as any;

      assert.equal(response.status, 503);
      assert.equal(body.code, "MODEL_BACKPRESSURE");
      assert.equal(body.message, "model queue timed out");
    } finally {
      resolveReadableCollectionOverride = undefined;
      answerOverride = undefined;
    }
  });

  it("maps storage inconsistency errors to HTTP 503", async () => {
    resolveReadableCollectionOverride = async () => {
      throw new RagQueryError(
        "COLLECTION_STORAGE_INCONSISTENT",
        "active physical collection missing",
        503,
        { collectionId: createdCollection.id },
      );
    };

    try {
      const response = await request(`/v1/rag/collections/${createdCollection.id}/retrieve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "storage?" }),
      });
      const body = await response.json() as any;

      assert.equal(response.status, 503);
      assert.equal(body.code, "COLLECTION_STORAGE_INCONSISTENT");
      assert.equal(body.details?.collectionId, createdCollection.id);
    } finally {
      resolveReadableCollectionOverride = undefined;
    }
  });

  it("forbidden collection query/retrieve still returns 403 COLLECTION_FORBIDDEN after Prompt 24", async () => {
    for (const endpoint of ["query", "retrieve"]) {
      const response = await request(`/v1/rag/collections/${createdCollection.id}/${endpoint}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-tenant-id": "other-tenant",
        },
        body: JSON.stringify({ question: "hello?" }),
      });

      const body = await response.json() as any;
      assert.equal(response.status, 403);
      assert.equal(body.code, "COLLECTION_FORBIDDEN");
    }
  });

  // ---------------------------------------------------------------------------
  // Prompt 24: Query Resolve Abort and Timeout Propagation
  // ---------------------------------------------------------------------------

  it('resolveReadableCollection forwards abortSignal to Chroma readability guard', async () => {
    const ctx = { tenantId: 'default', userId: 'local-dev', requestId: 'p24-signal-forward' };
    const activePhysicalCollection = 'p24-signal-forward-physical';
    readablePhysicalCollections.set(activePhysicalCollection, 10);

    // Ensure registry has the collection for this test specifically
    const created = await registry.createCollection(ctx, {
      displayName: 'Signal Test',
      embeddingModel: 'embed-test',
      distanceMetric: 'cosine',
      chunkSize: 1000,
      chunkOverlap: 200,
      retrievalK: 4,
      retrievalDistanceThreshold: 0.5,
    });
    const collectionId = created.id;

    await registry.updateCollection(ctx, collectionId, {
      status: 'ready',
      activePhysicalCollection,
      activeVersion: 'v-p24-signal',
    });

    // Two promises the code path under test resolves, so the test never waits on a clock: `guardEntered`
    // says the guard is running and holds the signal (its abort listeners exist only from this moment),
    // `guardSawAbort` says whether the abort reached that signal.
    let markGuardEntered!: () => void;
    const guardEntered = new Promise<void>((resolve) => { markGuardEntered = resolve; });
    let markGuardSawAbort!: (aborted: boolean) => void;
    const guardSawAbort = new Promise<boolean>((resolve) => { markGuardSawAbort = resolve; });

    let resolveCalled = false;
    let signalCapturedInGuard: AbortSignal | undefined;
    resolveReadableCollectionOverride = async (_req: any, _deps: any, _runtimeConfig: any, options?: any) => {
      resolveCalled = true;
      signalCapturedInGuard = options?.abortSignal;
      markGuardEntered();

      // Stay in flight until the abort reaches the signal, so the abort lands on an open response and
      // `createRequestAbortSignal` in src/http/ragRouter.ts still has somewhere to report it to. The 2 s
      // cap only bounds how long a broken build takes to fail; passing needs the event, not the clock.
      const signal = signalCapturedInGuard;
      const aborted = signal
        ? await Promise.race([
            new Promise<boolean>((resolve) => signal.addEventListener('abort', () => resolve(true), { once: true })),
            new Promise<false>((resolve) => setTimeout(() => resolve(false), 2_000)),
          ])
        : false;
      markGuardSawAbort(aborted);

      return {
        id: collectionId,
        status: 'ready',
        activePhysicalCollection,
        activeVersion: 'v-p24-signal',
      } as any;
    };

    const controller = new AbortController();
    try {
      const fetchPromise = request(`/v1/rag/collections/${collectionId}/retrieve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "signal?" }),
        signal: controller.signal,
      });

      // Abort once the guard holds the signal. A request that answers before it ever reaches the guard
      // settles `fetchPromise` first, and the assertions below then fail instead of the test hanging.
      await Promise.race([guardEntered, fetchPromise.then(() => undefined, () => undefined)]);
      controller.abort();

      await fetchPromise;
    } catch (err: any) {
      if (err.name !== 'AbortError') throw err;
    } finally {
      resolveReadableCollectionOverride = undefined;
    }

    assert.ok(resolveCalled, 'resolveReadableCollectionOverride should have been called');
    assert.ok(signalCapturedInGuard, 'Signal should have been captured in guard (req.signal might be missing in this Node/Express version)');
    assert.ok(await guardSawAbort, 'the abort signal the router passes to the readability guard was never aborted');
  });

  it("normal retrieve requests do not abort RAG work when the request body is closed", async () => {
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "normal-retrieve-signal" };
    const activePhysicalCollection = "normal-retrieve-signal-physical";
    readablePhysicalCollections.set(activePhysicalCollection, 3);

    const created = await registry.createCollection(ctx, {
      displayName: "Normal Signal Test",
      embeddingModel: "embed-test",
      distanceMetric: "cosine",
      chunkSize: 1000,
      chunkOverlap: 200,
      retrievalK: 4,
      retrievalDistanceThreshold: 0.5,
    });

    await registry.updateCollection(ctx, created.id, {
      status: "ready",
      activePhysicalCollection,
      activeVersion: "v-normal-signal",
    });

    let signalAtHandler: AbortSignal | undefined;
    let signalAbortedAfterRequestBodyClose: boolean | undefined;

    resolveReadableCollectionOverride = async (req, deps) => {
      const collection = await deps.registry.getVisibleCollection(ctx, req.params.collectionId as string);
      assert.ok(collection);
      return collection;
    };

    retrieveOverride = async (_question, options) => {
      signalAtHandler = options.abortSignal;
      await new Promise((resolve) => setTimeout(resolve, 50));
      signalAbortedAfterRequestBodyClose = options.abortSignal?.aborted;

      return {
        distanceScoreThreshold: options.retrievalDistanceThreshold ?? -1,
        sources: [],
      };
    };

    try {
      const response = await request(`/v1/rag/collections/${created.id}/retrieve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "normal signal?" }),
      });
      const body = await response.json() as any;

      assert.equal(response.status, 200);
      assert.equal(body.collectionId, created.id);
    } finally {
      retrieveOverride = undefined;
      resolveReadableCollectionOverride = undefined;
    }

    assert.ok(signalAtHandler, "retrieve handler should receive an abort signal");
    assert.equal(signalAtHandler?.aborted, false);
    assert.equal(signalAbortedAfterRequestBodyClose, false);
  });

  // ---------------------------------------------------------------------------
  // Prompt 25: Active Embedding Model Snapshot
  // ---------------------------------------------------------------------------

  it('each collection keeps its own embedding; one that names none uses the built-in model', async () => {
    const ctx = { tenantId: 'default', userId: 'local-dev', requestId: 'default-change' };
    const onService = await request('/v1/admin/collections', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: 'On The Embedding Service', embeddingProvider: 'openai-compatible', embeddingModel: EMBED_MODEL }),
    });
    const onServiceId = (await onService.json() as any).collection.id;
    const plain = await request('/v1/admin/collections', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: 'Names No Embedding' }),
    });
    const plainId = (await plain.json() as any).collection.id;

    const service = await registry.getVisibleCollection(ctx, onServiceId);
    const builtin = await registry.getVisibleCollection(ctx, plainId);
    assert.equal(service?.embeddingProvider, 'openai-compatible');
    assert.equal(service?.embeddingModel, EMBED_MODEL);
    assert.equal(service?.embeddingServiceId, EMBED_SERVICE_ID, "the tenant's only service is picked");
    assert.equal(builtin?.embeddingProvider, 'builtin');
    assert.equal(builtin?.embeddingModel, builtinEmbeddingModelIds()[0]);
  });

  it('query and retrieve use the snapshotted activeEmbeddingModel until a new reindex completes', async () => {
    const ctx = { tenantId: 'default', userId: 'local-dev', requestId: 'p25-test' };
    const activePhysicalCollection = 'p25-active-physical';
    readablePhysicalCollections.set(activePhysicalCollection, 5);
    retrieveCalls.length = 0;

    // 1. Create collection with v1 model
    const created = await registry.createCollection(ctx, {
      displayName: 'Snapshot Test',
      embeddingProvider: 'openai-compatible',
      embeddingServiceId: EMBED_SERVICE_ID,
      embeddingModel: 'embed-v1',
      distanceMetric: 'cosine',
      chunkSize: 1000,
      chunkOverlap: 200,
      retrievalK: 4,
      retrievalDistanceThreshold: 0.5,
    });
    const collectionId = created.id;

    // 2. Mock a successful reindex that was built with v1
    await registry.updateCollection(ctx, collectionId, {
      status: 'ready',
      activePhysicalCollection,
      activeVersion: 'v-p25-1',
      activeEmbeddingProvider: 'openai-compatible',
      activeEmbeddingModel: 'embed-v1', // Snapshot the model used for build
    });
    
    // We need to override resolveReadableCollection to avoid real Chroma calls
    resolveReadableCollectionOverride = async (req: any, deps: any, _runtimeConfig: any) => {
      const collection = await deps.registry.getVisibleCollection(ctx, req.params.collectionId);
      assert.ok(collection);
      return collection;
    };

    try {
      // We need to verify what the router sends to the RAG handler
      const responseV1 = await request(`/v1/rag/collections/${collectionId}/retrieve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "v1?" }),
      });
      assert.equal(responseV1.status, 200);
      assert.equal(retrieveCalls.length, 1);
      assert.equal(retrieveCalls[0].embeddingModel, 'embed-v1');
      assert.equal(retrieveCalls[0].embeddingProvider, 'openai-compatible');

      // 3. Admin PATCH to v2 model
      const patchResponse = await request(`/v1/admin/collections/${collectionId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        // Switch provider and model: neither may affect reads before a re-index.
        body: JSON.stringify({ embeddingProvider: 'builtin', embeddingModel: builtinEmbeddingModelIds()[0] }),
      });
      assert.equal(patchResponse.status, 200);

      // 4. Verify query still uses v1 because reindex hasn't finished
      const responseStillV1 = await request(`/v1/rag/collections/${collectionId}/retrieve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "still v1?" }),
      });
      assert.equal(responseStillV1.status, 200);
      assert.equal(retrieveCalls.length, 2);
      // THIS IS THE FAILING ASSERTION before fix: it will likely be 'embed-v2'
      assert.equal(retrieveCalls[1].embeddingModel, 'embed-v1', 'Should still use v1 model even after patch');
      assert.equal(retrieveCalls[1].embeddingProvider, 'openai-compatible', 'Should still use the provider the index was built with');

      const ready = await (await request(`/v1/rag/collections/${collectionId}/ready`)).json() as any;
      assert.equal(ready.modelAvailability.embeddingProvider, 'openai-compatible');
      assert.equal(ready.modelAvailability.desiredEmbeddingProvider, 'builtin');
    } finally {
      resolveReadableCollectionOverride = undefined;
    }
  });

  // ---------------------------------------------------------------------------
  // Prompt 26: Public Collection Detail DTO Sanitization
  // ---------------------------------------------------------------------------

  it('GET /v1/rag/collections/:collectionId returns a sanitized public DTO', async () => {
    const ctx = { tenantId: 'default', userId: 'local-dev', requestId: 'p26-test' };
    
    // 1. Create a collection with some internal fields
    const created = await registry.createCollection(ctx, {
      displayName: 'Sanitization Test',
      description: 'Public description',
      embeddingModel: 'embed-internal',
      distanceMetric: 'cosine',
      chunkSize: 1000,
      chunkOverlap: 200,
      retrievalK: 4,
      retrievalDistanceThreshold: 0.5,
    });
    const collectionId = created.id;

    // 2. Fetch the collection via public detail endpoint
    const response = await request(`/v1/rag/collections/${collectionId}`);
    assert.equal(response.status, 200);
    
    const body = await response.json() as any;
    const collection = body.collection;

    // 3. Assert public fields exist
    assert.equal(collection.id, collectionId);
    assert.equal(collection.displayName, 'Sanitization Test');
    assert.equal(collection.description, 'Public description');
    assert.equal(collection.status, 'creating');
    assert.ok('chunkCount' in collection);
    assert.ok('activeVersion' in collection);
    assert.ok('updatedAt' in collection);
    assert.equal(collection.indexState.status, 'no_active_index');
    assert.equal(collection.indexState.reindexRequired, true);
    assert.equal(collection.readyUrl, `/v1/rag/collections/${collectionId}/ready`);
    assert.equal(collection.queryUrl, `/v1/rag/collections/${collectionId}/query`);
    assert.equal(collection.retrieveUrl, `/v1/rag/collections/${collectionId}/retrieve`);

    // 4. Assert internal fields are NOT present
    const forbiddenFields = [
      'tenantId',
      'createdBy',
      'sourcePath',
      'ozelgeDataPath',
      'embeddingModel',
      'chatModel',
      'distanceMetric',
      'storeConfiguration',
      'activePhysicalCollection',
      'embeddingProvider',
      'activeEmbeddingProvider',
      'activeEmbeddingModel'
    ];

    for (const field of forbiddenFields) {
      assert.ok(!(field in collection), `Field "${field}" should not be in public response`);
    }
  });

  it("soft-delete: DELETE /v1/admin/collections/:id returns 204 and hides collection from public and admin API", async () => {
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "soft-delete-api" };
    
    // 1. Create a collection
    const createRes = await request("/v1/admin/collections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        displayName: "Soft Delete API Test",
      }),
    });
    const createBody = await createRes.json() as any;
    const collectionId = createBody.collection.id;
    
    // 2. DELETE it
    const deleteRes = await request(`/v1/admin/collections/${collectionId}`, {
      method: "DELETE",
    });
    assert.equal(deleteRes.status, 204);
    
    // 3. Verify subsequent public calls return 404
    const getPublic = await request(`/v1/rag/collections/${collectionId}`);
    assert.equal(getPublic.status, 404);
    const getPublicBody = await getPublic.json() as any;
    assert.equal(getPublicBody.code, "COLLECTION_NOT_FOUND");
    
    const listPublic = await request("/v1/rag/collections");
    const listPublicBody = await listPublic.json() as any;
    assert.ok(!listPublicBody.collections.find((c: any) => c.id === collectionId));
    
    // 4. Verify admin calls also return 404
    const patchAdmin = await request(`/v1/admin/collections/${collectionId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Will Fail" }),
    });
    assert.equal(patchAdmin.status, 404);
  });

  it('DELETE /v1/admin/collections/:collectionId aborts running jobs', async () => {
    const ctx = { tenantId: 'default', userId: 'local-dev', requestId: 'p36-test' };
    const collection = await registry.createCollection(ctx, {
      displayName: 'Abort Test',
      embeddingModel: 'embed',
      distanceMetric: 'l2',
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 5,
      retrievalDistanceThreshold: 1,
    });

    const job = await registry.beginIndexJob(ctx, collection.id);
    await registry.markIndexJobRunning(job.id);

    let abortedJobId: string | undefined;
    const originalAbort = jobRunner.abort;
    jobRunner.abort = async (jobId) => {
      abortedJobId = jobId;
    };

    try {
      const response = await request(`/v1/admin/collections/${collection.id}`, {
        method: "DELETE",
      });
      assert.equal(response.status, 204);
      assert.equal(abortedJobId, job.id, 'Running job should have been aborted');
    } finally {
      jobRunner.abort = originalAbort;
    }
  });

  it('POST /v1/admin/jobs/:jobId/cancel for a queued job restores collection status', async () => {
    const ctx = { tenantId: 'default', userId: 'local-dev', requestId: 'p38-api-test' };
    
    // 1. Create a new collection
    const created = await registry.createCollection(ctx, {
      displayName: 'API Cancel Test',
      embeddingProvider: "openai-compatible",
      embeddingModel: EMBED_MODEL,
      embeddingServiceId: EMBED_SERVICE_ID,
      distanceMetric: 'l2',
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 5,
      retrievalDistanceThreshold: 1,
    });
    
    // 2. Start a job (queued)
    const reindexRes = await request(`/v1/admin/collections/${created.id}/reindex`, {
      method: "POST",
    });
    const reindexBody = await reindexRes.json() as any;
    const jobId = reindexBody.job.id;
    
    const indexing = await registry.getVisibleCollection(ctx, created.id);
    assert.equal(indexing?.status, 'indexing');
    
    // 3. Cancel the job via API
    const cancelRes = await request(`/v1/admin/jobs/${jobId}/cancel`, {
      method: "POST",
    });
    assert.equal(cancelRes.status, 204);
    
    // 4. The first job was cancelled, not failed: the collection is back to "not indexed yet"
    const restored = await registry.getVisibleCollection(ctx, created.id);
    assert.equal(restored?.status, 'creating');
    
    const cancelledJob = await registry.getJob(jobId);
    assert.equal(cancelledJob?.status, 'cancelled');
  });

  // Issue #51: RAGStation runs one of several vector databases, so no answer may name Chroma (0.11.0 is a breaking
  // release: the old names are gone, not aliased). These are the four answers that carry them; a name coming back
  // here means a client that moved to the neutral ones broke again.
  it("names no vector database in /ready, a collection's ready, physical collections or jobs", async () => {
    const forbidden = [
      "chromaReadable",
      "chromaCount",
      "chromaUrl",
      "chromaLatencyMs",
      "chromaCollectionConfiguration",
      "chromaConfiguration",
      "targetChromaConfiguration",
      "CHROMA_REACHABLE",
      "CHROMA_UNREACHABLE",
      "Chroma reachability",
    ];
    const answers: Array<[string, unknown]> = [
      ["/ready?details=true", await (await request("/ready?details=true")).json()],
      [`/v1/rag/collections/${createdCollection.id}/ready`, await (await request(`/v1/rag/collections/${createdCollection.id}/ready`)).json()],
      [`/v1/admin/collections/${createdCollection.id}/physical-collections`, await (await request(`/v1/admin/collections/${createdCollection.id}/physical-collections`)).json()],
      ["/v1/admin/jobs?limit=100", await (await request("/v1/admin/jobs?limit=100")).json()],
    ];

    for (const [route, answer] of answers) {
      // Keys only: a value may name the store's address (RAG_CHROMA_URL stays), a key may not name the database.
      const keys: string[] = [];
      const walk = (value: unknown): void => {
        if (Array.isArray(value)) {
          value.forEach(walk);
          return;
        }
        if (value !== null && typeof value === "object") {
          for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            keys.push(key);
            walk(item);
          }
        }
      };
      walk(answer);
      for (const key of keys) {
        for (const name of forbidden) {
          assert.equal(key.includes(name), false, `${route} still carries the field "${key}"`);
        }
        assert.equal(/chroma/i.test(key), false, `${route} still carries the field "${key}"`);
      }
      for (const name of forbidden) {
        assert.equal(JSON.stringify(answer).includes(name), false, `${route} still carries "${name}"`);
      }
    }

    // The kind of database in use comes from the adapter, not from a constant in the route.
    const ready = await (await request("/ready?details=true")).json() as any;
    assert.equal(typeof ready.dependencies.vectorStore.type, "string");
    assert.ok(ready.dependencies.vectorStore.type.length > 0);
  });

  it("search within given documents: files reach the search, are echoed and are audited", async () => {
    const send = (method: string, route: string, body: unknown, headers: Record<string, string> = {}) => request(route, {
      method,
      headers: { "content-type": "application/json", "x-tenant-id": "default", "x-user-id": "local-dev", ...headers },
      body: JSON.stringify(body),
    });
    const created = await (await send("POST", "/v1/admin/collections", { displayName: "Files Search Collection", embeddingProvider: "builtin" })).json() as any;
    const id = created.collection.id as string;
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "files-search" };
    const physical = "rag_default_files_search_v1";
    await registry.updateCollection(ctx, id, {
      status: "ready",
      activePhysicalCollection: physical,
      activeVersion: "v1",
      activeEmbeddingProvider: "builtin",
      activeEmbeddingModel: builtinEmbeddingModelIds()[0],
    });
    readablePhysicalCollections.set(physical, 3);
    // The documents on disk, as an upload and a sub-folder of a server folder would leave them.
    const folder = path.join(config.uploadsDir, id);
    await fs.mkdir(path.join(folder, "hr", "policies"), { recursive: true });
    await fs.writeFile(path.join(folder, "contract.pdf"), "contract");
    await fs.writeFile(path.join(folder, "hr", "policies", "leave.pdf"), "leave");
    await fs.writeFile(path.join(folder, "hr", "notice.md"), "notice");
    await fs.writeFile(path.join(folder, "çalışan raporu 2026.md"), "rapor");
    resolveReadableCollectionOverride = async (req, deps) => {
      const collection = await deps.registry.getVisibleCollection(ctx, req.params.collectionId as string);
      assert.ok(collection);
      return collection;
    };

    try {
      // /retrieve: the names become the stored paths, and the answer echoes them.
      retrieveCalls.length = 0;
      const retrieved = await send("POST", `/v1/rag/collections/${id}/retrieve`, {
        question: "q", files: ["contract.pdf", "hr/policies/leave.pdf", "ÇALIŞAN RAPORU 2026.MD"],
      });
      assert.equal(retrieved.status, 200);
      const retrievedBody = await retrieved.json() as any;
      assert.deepEqual(retrievedBody.files, ["contract.pdf", "hr/policies/leave.pdf", "ÇALIŞAN RAPORU 2026.MD"]);
      assert.deepEqual(storedPathsOf(retrieveCalls.at(-1)), [
        path.join(folder, "contract.pdf"),
        path.join(folder, "hr", "policies", "leave.pdf"),
        path.join(folder, "çalışan raporu 2026.md"),
      ], "the name on disk is what the chunks store");

      // /query: the same names, and the answer echoes them.
      answerCalls.length = 0;
      const answered = await send("POST", `/v1/rag/collections/${id}/query`, { question: "q", files: ["contract.pdf"] });
      assert.equal(answered.status, 200);
      assert.deepEqual((await answered.json() as any).files, ["contract.pdf"]);
      assert.deepEqual(storedPathsOf(answerCalls.at(-1)), [path.join(folder, "contract.pdf")]);

      // Without files: no filter and nothing echoed (the whole collection, as before).
      retrieveCalls.length = 0;
      const whole = await (await send("POST", `/v1/rag/collections/${id}/retrieve`, { question: "q" })).json() as any;
      assert.equal(retrieveCalls.at(-1)?.sourceFiles, undefined);
      assert.equal("files" in whole, false);

      // A streamed search: the result event carries the files it searched.
      const streamed = await send("POST", `/v1/rag/collections/${id}/retrieve`, { question: "q", files: ["contract.pdf"] }, { accept: "text/event-stream" });
      assert.match(streamed.headers.get("content-type") ?? "", /text\/event-stream/);
      const events = (await streamed.text()).split("\n\n").map((block) => block.trim()).filter((block) => block && !block.startsWith(":"))
        .map((block) => ({ event: /^event: (.*)$/m.exec(block)?.[1] ?? "message", data: JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? "null") }));
      assert.equal(events.at(-1)!.event, "result");
      assert.deepEqual(events.at(-1)!.data.files, ["contract.pdf"]);

      // A folder with its trailing slash: every document under it, recursively, and the echo is the folder itself.
      retrieveCalls.length = 0;
      const foldered = await send("POST", `/v1/rag/collections/${id}/retrieve`, { question: "q", files: ["hr/"] });
      assert.equal(foldered.status, 200);
      assert.deepEqual((await foldered.json() as any).files, ["hr/"]);
      assert.deepEqual(storedPathsOf(retrieveCalls.at(-1))!.sort(), [
        path.join(folder, "hr", "notice.md"),
        path.join(folder, "hr", "policies", "leave.pdf"),
      ].sort(), "the folder expanded to every document under it, recursively");

      // A sub-folder reaches only its own subtree, mixed with a file; the overlap is searched once.
      retrieveCalls.length = 0;
      const mixed = await send("POST", `/v1/rag/collections/${id}/retrieve`, {
        question: "q", files: ["contract.pdf", "hr/policies/", "hr/policies/leave.pdf"],
      });
      assert.equal(mixed.status, 200);
      assert.deepEqual((await mixed.json() as any).files, ["contract.pdf", "hr/policies/", "hr/policies/leave.pdf"]);
      assert.deepEqual(storedPathsOf(retrieveCalls.at(-1)), [
        path.join(folder, "contract.pdf"),
        path.join(folder, "hr", "policies", "leave.pdf"),
      ], "a file inside a named folder is searched once");
    } finally {
      resolveReadableCollectionOverride = undefined;
    }
  });

  it("search within given documents: the refusals are 400 with the closest names, in both modes", async () => {
    const send = (method: string, route: string, body: unknown, headers: Record<string, string> = {}) => request(route, {
      method,
      headers: { "content-type": "application/json", "x-tenant-id": "default", "x-user-id": "local-dev", ...headers },
      body: JSON.stringify(body),
    });
    const created = await (await send("POST", "/v1/admin/collections", { displayName: "Files Search Refusals", embeddingProvider: "builtin" })).json() as any;
    const id = created.collection.id as string;
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "files-search-refusals" };
    const physical = "rag_default_files_search_refusals_v1";
    await registry.updateCollection(ctx, id, {
      status: "ready",
      activePhysicalCollection: physical,
      activeVersion: "v1",
      activeEmbeddingProvider: "builtin",
      activeEmbeddingModel: builtinEmbeddingModelIds()[0],
    });
    readablePhysicalCollections.set(physical, 1);
    const folder = path.join(config.uploadsDir, id);
    await fs.mkdir(path.join(folder, "hr"), { recursive: true });
    await fs.writeFile(path.join(folder, "contract.pdf"), "contract");
    await fs.writeFile(path.join(folder, "hr", "leave.pdf"), "leave");
    await fs.writeFile(path.join(folder, "hr", "notice.md"), "notice");
    await fs.writeFile(path.join(folder, "çalışan raporu 2026.md"), "rapor");
    resolveReadableCollectionOverride = async (req, deps) => {
      const collection = await deps.registry.getVisibleCollection(ctx, req.params.collectionId as string);
      assert.ok(collection);
      return collection;
    };

    const route = `/v1/rag/collections/${id}/retrieve`;
    try {
      // A typo, a forgotten sub-folder: each unknown name comes with the collection's closest names.
      const typo = await send("POST", route, { question: "q", files: ["contarct.pdf", "leave.pdf", "zzzzqqqq.txt"] });
      assert.equal(typo.status, 400);
      const typoBody = await typo.json() as any;
      assert.equal(typoBody.code, "SEARCH_FILES_NOT_FOUND");
      assert.deepEqual(typoBody.details.files, [
        { name: "contarct.pdf", suggestions: ["contract.pdf"] },
        { name: "leave.pdf", suggestions: ["hr/leave.pdf"] },
        // Nothing in the collection is close to this one: an empty list, and the message points to the list.
        { name: "zzzzqqqq.txt", suggestions: [] },
      ]);
      assert.match(typoBody.message, /not a document|are not documents/);
      assert.match(typoBody.message, /details\.files/);
      // When nothing in the collection is close, the message points at the document list instead.
      const nothing = await send("POST", route, { question: "q", files: ["zzzzqqqq.txt"] });
      assert.equal(nothing.status, 400);
      const nothingBody = await nothing.json() as any;
      assert.deepEqual(nothingBody.details.files, [{ name: "zzzzqqqq.txt", suggestions: [] }]);
      assert.match(nothingBody.message, /document list/);
      // A stream client gets the same 400: the name is checked before the stream starts.
      const streamed = await send("POST", route, { question: "q", files: ["contarct.pdf"] }, { accept: "text/event-stream" });
      assert.equal(streamed.status, 400);
      assert.equal((await streamed.json() as any).code, "SEARCH_FILES_NOT_FOUND");
      // /query refuses the same way.
      const queried = await send("POST", `/v1/rag/collections/${id}/query`, { question: "q", files: ["nope.pdf"] });
      assert.equal(queried.status, 400);
      assert.equal((await queried.json() as any).code, "SEARCH_FILES_NOT_FOUND");
      // An empty list is not "every file".
      const empty = await send("POST", route, { question: "q", files: [] });
      assert.equal(empty.status, 400);
      assert.equal((await empty.json() as any).code, "INVALID_REQUEST_BODY");

      // A folder the collection holds no document in is refused like a wrong file name, before the stream starts.
      const noFolder = await send("POST", route, { question: "q", files: ["accounting/"] }, { accept: "text/event-stream" });
      assert.equal(noFolder.status, 400);
      const noFolderBody = await noFolder.json() as any;
      assert.equal(noFolderBody.code, "SEARCH_FILES_NOT_FOUND");
      assert.match(noFolderBody.message, /"accounting\/" is not a folder of this collection\./);
      // The root folder is not a search limit: leaving files out already searches the whole collection.
      const root = await send("POST", route, { question: "q", files: ["/"] });
      assert.equal(root.status, 400);
      assert.equal((await root.json() as any).code, "INVALID_REQUEST_BODY");

      // More names than the setting allows: the setting is the server's, and it applies at once.
      const two = await send("PUT", "/v1/admin/settings", { values: { maxSearchFiles: 2 } });
      assert.equal(two.status, 200);
      assert.equal(testRuntimeConfig.maxSearchFiles, 2);
      try {
        const many = await send("POST", route, { question: "q", files: ["contract.pdf", "leave.pdf", "hr/leave.pdf"] });
        assert.equal(many.status, 400);
        const manyBody = await many.json() as any;
        assert.equal(manyBody.code, "SEARCH_FILES_TOO_MANY");
        assert.deepEqual(manyBody.details, { maxSearchFiles: 2, given: 3 });
        // Two entries that expand to three documents are over the same limit: the documents read are what counts.
        const expanded = await send("POST", route, { question: "q", files: ["contract.pdf", "hr/"] });
        assert.equal(expanded.status, 400);
        const expandedBody = await expanded.json() as any;
        assert.equal(expandedBody.code, "SEARCH_FILES_TOO_MANY");
        assert.deepEqual(expandedBody.details, { maxSearchFiles: 2, documents: 3 });
      } finally {
        await send("PUT", "/v1/admin/settings", { values: { maxSearchFiles: null } });
      }
      assert.equal(testRuntimeConfig.maxSearchFiles, 20);
    } finally {
      resolveReadableCollectionOverride = undefined;
    }
  });

  it("the audit row of a search within given documents records the files it searched", async () => {
    const send = (method: string, route: string, body: unknown) => request(route, {
      method,
      headers: { "content-type": "application/json", "x-tenant-id": "default", "x-user-id": "local-dev", "x-request-id": "files-audit" },
      body: JSON.stringify(body),
    });
    const created = await (await send("POST", "/v1/admin/collections", { displayName: "Files Audit Collection", embeddingProvider: "builtin" })).json() as any;
    const id = created.collection.id as string;
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "files-audit" };
    const physical = "rag_default_files_audit_v1";
    await registry.updateCollection(ctx, id, {
      status: "ready",
      activePhysicalCollection: physical,
      activeVersion: "v1",
      activeEmbeddingProvider: "builtin",
      activeEmbeddingModel: builtinEmbeddingModelIds()[0],
    });
    readablePhysicalCollections.set(physical, 1);
    await fs.mkdir(path.join(config.uploadsDir, id), { recursive: true });
    await fs.writeFile(path.join(config.uploadsDir, id, "contract.pdf"), "contract");
    resolveReadableCollectionOverride = async (req, deps) => {
      const collection = await deps.registry.getVisibleCollection(ctx, req.params.collectionId as string);
      assert.ok(collection);
      return collection;
    };

    try {
      operationalLogs.length = 0;
      const response = await send("POST", `/v1/rag/collections/${id}/retrieve`, { question: "q", files: ["contract.pdf"] });
      assert.equal(response.status, 200);
      const row = operationalLogs.find((event) => event.requestId === "files-audit");
      assert.ok(row, "the request wrote its audit row");
      assert.deepEqual((row.details as any).files, ["contract.pdf"]);
      // A search without files records no file list at all.
      operationalLogs.length = 0;
      await send("POST", `/v1/rag/collections/${id}/retrieve`, { question: "q" });
      const plain = operationalLogs.find((event) => event.operation === "retrieve");
      assert.equal("files" in ((plain?.details ?? {}) as any), false);
    } finally {
      resolveReadableCollectionOverride = undefined;
    }
  });

  it("search by metadata: the conditions reach the search as stored keys, the refusals are 400, and the audit records them", async () => {
    const send = (method: string, route: string, body: unknown, options?: { accept?: string }) => request(route, {
      method,
      headers: {
        "content-type": "application/json",
        "x-tenant-id": "default",
        "x-user-id": "local-dev",
        "x-request-id": "metadata-search",
        ...(options?.accept ? { accept: options.accept } : {}),
      },
      body: JSON.stringify(body),
    });
    const created = await (await send("POST", "/v1/admin/collections", { displayName: "Metadata Search Collection", embeddingProvider: "builtin" })).json() as any;
    const id = created.collection.id as string;
    const ctx = { tenantId: "default", userId: "local-dev", requestId: "metadata-search" };
    const physical = "rag_default_metadata_search_v1";
    await registry.updateCollection(ctx, id, {
      status: "ready",
      activePhysicalCollection: physical,
      activeVersion: "v1",
      activeEmbeddingProvider: "builtin",
      activeEmbeddingModel: builtinEmbeddingModelIds()[0],
    });
    readablePhysicalCollections.set(physical, 3);
    await fs.mkdir(path.join(config.uploadsDir, id), { recursive: true });
    await fs.writeFile(path.join(config.uploadsDir, id, "records.jsonl"), "{}");
    resolveReadableCollectionOverride = async (req, deps) => {
      const collection = await deps.registry.getVisibleCollection(ctx, req.params.collectionId as string);
      assert.ok(collection);
      return collection;
    };

    try {
      // /retrieve: the field paths become the stored keys, the shorthand becomes equality, ranges stay ranges.
      retrieveCalls.length = 0;
      const retrieved = await send("POST", `/v1/rag/collections/${id}/retrieve`, {
        question: "q",
        metadata: { author: "Smith", year: { gte: 2020, lt: 2024 }, kind: { in: ["article", "paper"] } },
      });
      assert.equal(retrieved.status, 200);
      const filter = retrieveCalls.at(-1)?.metadataFilter as Record<string, unknown> | undefined;
      assert.ok(filter, "the search got the metadata filter");
      assert.deepEqual(filter, {
        [jsonMetadataKey("author")]: { op: "eq", value: "Smith" },
        [jsonMetadataKey("year")]: { op: "range", gte: 2020, lt: 2024 },
        [jsonMetadataKey("kind")]: { op: "in", values: ["article", "paper"] },
      });

      // /query: the same filter reaches the answer's retrieval.
      answerCalls.length = 0;
      const answered = await send("POST", `/v1/rag/collections/${id}/query`, { question: "q", metadata: { author: "Smith" } });
      assert.equal(answered.status, 200);
      assert.deepEqual(answerCalls.at(-1)?.metadataFilter, { [jsonMetadataKey("author")]: { op: "eq", value: "Smith" } });

      // The intrinsic fields keep their own names: no hashing for what every chunk already carries, and they sit
      // beside the hashed record keys in one filter.
      retrieveCalls.length = 0;
      const intrinsic = await send("POST", `/v1/rag/collections/${id}/retrieve`, {
        question: "q",
        metadata: { pageNumber: { gte: 10, lte: 20 }, sourceType: { in: ["csv", "xlsx"] }, author: "Smith" },
      });
      assert.equal(intrinsic.status, 200);
      assert.deepEqual(retrieveCalls.at(-1)?.metadataFilter, {
        pageNumber: { op: "range", gte: 10, lte: 20 },
        sourceType: { op: "in", values: ["csv", "xlsx"] },
        [jsonMetadataKey("author")]: { op: "eq", value: "Smith" },
      });

      // The negations pass through as themselves: the server validates and translates, the absent-or-different
      // semantics is the databases' own. `ocr: {ne: true}` is the documented way to ask for the text layer only.
      retrieveCalls.length = 0;
      const negated = await send("POST", `/v1/rag/collections/${id}/retrieve`, {
        question: "q",
        metadata: { status: { ne: "draft" }, kind: { nin: ["archived"] }, ocr: { ne: true } },
      });
      assert.equal(negated.status, 200);
      assert.deepEqual(retrieveCalls.at(-1)?.metadataFilter, {
        [jsonMetadataKey("status")]: { op: "ne", value: "draft" },
        [jsonMetadataKey("kind")]: { op: "nin", values: ["archived"] },
        ocr: { op: "ne", value: true },
      });

      // The type-aware refusals of the intrinsic fields are 400 before the search, like every other refusal.
      for (const [metadata, match] of [
        [{ section: { gte: 3 } }, /a range compares numbers/],
        [{ pageNumber: "5" }, /can never equal it/],
        [{ pageNumber: { ne: "5" } }, /can never equal it/],
        [{ ocr: { gte: 0 } }, /ocr is a boolean field/],
      ] as Array<[Record<string, unknown>, RegExp]>) {
        retrieveCalls.length = 0;
        const refused = await send("POST", `/v1/rag/collections/${id}/retrieve`, { question: "q", metadata });
        assert.equal(refused.status, 400, JSON.stringify(metadata));
        const body = await refused.json() as any;
        assert.equal(body.code, "INVALID_METADATA_FILTER");
        assert.match(body.message, match);
        assert.equal(retrieveCalls.length, 0, "refused before the search ran");
      }

      // Combined with files: both reach the search.
      retrieveCalls.length = 0;
      const combined = await send("POST", `/v1/rag/collections/${id}/retrieve`, {
        question: "q", files: ["records.jsonl"], metadata: { author: "Smith" },
      });
      assert.equal(combined.status, 200);
      assert.ok(retrieveCalls.at(-1)?.sourceFiles, "the file limit is there too");
      assert.ok(retrieveCalls.at(-1)?.metadataFilter, "and the metadata filter");

      // Without metadata: no filter, as before.
      retrieveCalls.length = 0;
      await send("POST", `/v1/rag/collections/${id}/retrieve`, { question: "q" });
      assert.equal(retrieveCalls.at(-1)?.metadataFilter, undefined);

      // The audit row records the request's own field paths, not the hashed keys.
      operationalLogs.length = 0;
      await send("POST", `/v1/rag/collections/${id}/retrieve`, { question: "q", metadata: { author: "Smith", year: { gte: 2020 } } });
      const row = operationalLogs.find((event) => event.operation === "retrieve");
      assert.deepEqual((row?.details as any)?.metadataFilter, { author: "Smith", year: { gte: 2020 } });

      // The refusals: a malformed condition, a key that is no field path, too many keys — all 400 before the search.
      for (const [metadata, match] of [
        [{ author: { exists: true } }, /unknown or mixed operators/],
        [{ author: {} }, /empty condition/],
        [{ year: { gte: "2020" } }, /gte must be a number/],
        [{ "a..b": "x" }, /field paths/],
        [Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`k${index}`, 1])), /at most 8/],
      ] as Array<[Record<string, unknown>, RegExp]>) {
        retrieveCalls.length = 0;
        for (const endpoint of ["retrieve", "query"]) {
          const refused = await send("POST", `/v1/rag/collections/${id}/${endpoint}`, { question: "q", metadata });
          assert.equal(refused.status, 400, `${endpoint}: ${JSON.stringify(metadata)}`);
          const body = await refused.json() as any;
          assert.equal(body.code, "INVALID_METADATA_FILTER");
          assert.match(body.message, match);
        }
        assert.equal(retrieveCalls.length, 0, "refused before the search ran");
      }

      // A stream client gets the same 400: the conditions are checked before the stream opens, exactly as the file
      // names are, and not as an error event of a stream that already started.
      for (const route of [`/v1/rag/collections/${id}/retrieve`, `/v1/rag/collections/${id}/query`]) {
        const streamed = await send("POST", route, { question: "q", metadata: { author: { exists: true } } }, { accept: "text/event-stream" });
        assert.equal(streamed.status, 400, route);
        assert.equal((await streamed.json() as any).code, "INVALID_METADATA_FILTER");
      }
      // And a well-formed condition still streams.
      const okStream = await send("POST", `/v1/rag/collections/${id}/retrieve`, { question: "q", metadata: { author: "Smith" } }, { accept: "text/event-stream" });
      assert.equal(okStream.status, 200);
      assert.match(okStream.headers.get("content-type") ?? "", /text\/event-stream/);
    } finally {
      resolveReadableCollectionOverride = undefined;
    }
  });
});
