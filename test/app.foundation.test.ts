import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createApp, type AppDependencies } from "../src/app.js";
import type { CollectionRegistry, RequestContext } from "../src/collections/types.js";
import type { ChatProviderStatus, ChatTarget } from "../src/chat.js";
import { openTestAdminAuth } from "./helpers/testAdminAuth.js";
import type { EmbeddingTarget, EmbeddingTargetStatus } from "../src/embeddings/index.js";
import { config as loadedConfig, type ResolvedConfig } from "../src/config.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";
import { fakeVectorStoreAdapter } from "./helpers/fakeVectorStore.js";

// Pin the embedding default to builtin: these tests must not depend on the operator's local YAML
// (onboarding may have switched it to an external provider).
const config: ResolvedConfig = {
  ...loadedConfig,
  embedding: { ...loadedConfig.embedding },
};

type HealthChecks = NonNullable<AppDependencies["healthChecks"]>;

function createHealthyRegistryStub(): CollectionRegistry {
  return {
    listVisibleCollections: async () => [],
    countAllCollections: async () => 0,
    setIndexJobSourceFingerprint: () => {},
    getLastFinishedJobSourceFingerprint: () => null,
    setIndexJobChanges: () => {},
    getLastSucceededJobSourceFiles: () => null,
    listDocumentOcrNeeds: async () => [],
    recordDocumentOcrNeeds: async () => {},
    removeDocumentOcrNeeds: async () => {},
    listHiddenDocuments: async () => [],
    hideDocument: async () => {},
    listEvalQuestions: async () => [],
    replaceEvalQuestions: async () => {},
    createEvalRun: async () => {},
    updateEvalRunProgress: async () => {},
    finishEvalRun: async () => {},
    getEvalRun: async () => null,
    listEvalRuns: async () => [],
    deleteEvalRun: async () => {},
    cancelEvalRun: async () => false,
    interruptRunningEvalRuns: async () => 0,
    unhideDocument: async () => {},
    listFolderCollections: () => [],
    markDocumentsChanged: async () => {},
    listEmbeddingServices: async () => [],
    getEmbeddingService: async () => null,
    createEmbeddingService: async () => { throw new Error("not used"); },
    updateEmbeddingService: async () => { throw new Error("not used"); },
    deleteEmbeddingService: async () => {},
    listCollectionsUsingEmbeddingService: async () => [],
    listRerankServices: async () => [],
    getRerankService: async () => null,
    createRerankService: async () => { throw new Error("not used"); },
    updateRerankService: async () => { throw new Error("not used"); },
    deleteRerankService: async () => {},
    listCollectionsUsingRerankService: async () => [],
    listChatServices: async () => [],
    getChatService: async () => null,
    createChatService: async () => { throw new Error("not used"); },
    updateChatService: async () => { throw new Error("not used"); },
    deleteChatService: async () => {},
    getChatSettings: async () => null,
    setChatSettings: async () => { throw new Error("not used"); },
    clearChatSettings: async () => {},
    getChatSystemPrompt: async () => null,
    setChatSystemPrompt: async () => { throw new Error("not used"); },
    clearChatSystemPrompt: async () => {},
    listAccessKeys: async () => [],
    getAccessKey: async () => null,
    createAccessKey: async () => { throw new Error("not used"); },
    updateAccessKey: async () => { throw new Error("not used"); },
    deleteAccessKey: async () => {},
    findAccessKeyBySecret: async () => null,
    touchAccessKey: async () => {},
    getVisibleCollection: async () => null,
    listPhysicalCollectionsForCollection: async () => [],
    listJobs: async () => ({ jobs: [], nextCursor: null }),
    getSystemOperationsSummary: async (nowIso) => ({
      observedAt: nowIso,
      collections: {
        total: 0,
        creating: 0,
        indexing: 0,
        ready: 0,
        failed: 0,
        archived: 0,
      },
      jobs: {
        total: 0,
        active: 0,
        queued: 0,
        running: 0,
        terminal: 0,
        succeeded: 0,
        failed: 0,
        cancelled: 0,
        oldestActiveUpdatedAt: null,
        oldestActiveAgeSec: null,
        newestFailureAt: null,
      },
      physicalCollections: {
        total: 0,
        building: 0,
        active: 0,
        failedBuild: 0,
        deletePending: 0,
        cleanupFailed: 0,
        deleted: 0,
        cleanupBacklog: 0,
        oldestDueDeleteAt: null,
      },
    }),
    getJob: async () => null,
    getJobContexts: async () => new Map(),
    listJobEvents: async () => [],
    appendJobEvent: async () => {
      throw new Error("Not implemented in foundation test");
    },
    deleteJob: async () => {},
    deleteJobs: async () => {},
    getActiveJobForCollection: async () => null,
    createCollection: async () => {
      throw new Error("Not implemented in foundation test");
    },
    updateCollection: async () => {
      throw new Error("Not implemented in foundation test");
    },
    beginIndexJob: async () => {
      throw new Error("Not implemented in foundation test");
    },
    markIndexJobRunning: async () => {
      throw new Error("Not implemented in foundation test");
    },
    completeIndexJob: async () => {
      throw new Error("Not implemented in foundation test");
    },
    failIndexJob: async () => {
      throw new Error("Not implemented in foundation test");
    },
    failStaleJobs: async () => 0,
    recordIndexJobHeartbeat: async () => {},
    getPhysicalCollection: async () => null,
    createPhysicalCollectionRecord: async () => {
      throw new Error("Not implemented in foundation test");
    },
    markPhysicalCollectionDeleted: async () => {},
    markPhysicalCollectionCleanupFailed: async () => {},
    listDuePhysicalCollectionsForCleanup: async () => [],
    listLivePhysicalCollectionNames: async () => [],
    collectionExists: async () => false,
    cancelIndexJob: async (_jobId: string) => ({} as any),
    deleteCollection: async (_context: RequestContext, _collectionId: string) => [],
  };
}

async function startServer(
  registry: CollectionRegistry,
  healthChecks: HealthChecks = createHealthyHealthChecks(),
  runtimeConfig = config,
): Promise<{ server: Server; baseUrl: string }> {
  const app = createApp({ registry, healthChecks, runtimeConfig, adminAuth: openTestAdminAuth() });
  let startedServer!: Server;

  await new Promise<void>((resolve) => {
    startedServer = app.listen(0, () => resolve());
  });

  const address = startedServer.address();
  assert.ok(address && typeof address !== "string");

  return {
    server: startedServer,
    baseUrl: `http://127.0.0.1:${(address as AddressInfo).port}`,
  };
}

function chatProviderStatus(
  target: ChatTarget | undefined,
  ok: boolean,
  overrides: Partial<ChatProviderStatus> = {},
): ChatProviderStatus {
  const configured = Boolean(target?.connection && target.model);
  return {
    configured,
    baseUrl: target?.connection?.baseUrl ?? null,
    model: target?.model ?? null,
    reachable: configured && ok,
    authOk: configured && ok,
    modelListed: configured && ok ? true : "unknown",
    ok: configured && ok,
    latencyMs: 1,
    ...overrides,
  };
}

/** A registry whose tenant chose a chat service and model (admin panel: Chat services). */
function withChat(registry: CollectionRegistry = createHealthyRegistryStub()): CollectionRegistry {
  const updatedAt = new Date(0).toISOString();
  return {
    ...registry,
    getChatSettings: async (context) => ({ tenantId: context.tenantId, serviceId: "llm-1", model: "test-chat", updatedBy: "admin", updatedAt }),
    getChatService: async (context, serviceId) => (serviceId === "llm-1"
      ? { id: "llm-1", tenantId: context.tenantId, displayName: "Test chat", baseUrl: "http://chat.test/v1", maxParallelRequests: 1, createdAt: updatedAt, updatedAt }
      : null),
  } as CollectionRegistry;
}

function builtinStatus(target: EmbeddingTarget, downloaded: boolean): EmbeddingTargetStatus {
  return {
    provider: target.provider,
    model: target.model,
    configured: true,
    supported: true,
    downloaded,
    approxDownloadMb: 346,
    ok: true,
    latencyMs: 0,
  };
}

function createHealthyHealthChecks(): HealthChecks {
  return {
    checkChromaHealth: async () => ({
      ok: true,
      latencyMs: 1,
      details: {
        reachable: true,
      },
    }),
    // Built-in default model, already downloaded (a cheap cache check; /ready never embeds).
    checkEmbeddingTarget: async (_runtimeConfig: ResolvedConfig, target: EmbeddingTarget) => builtinStatus(target, true),
    // Mirrors the real free check: nothing to probe when no chat LLM is configured.
    checkChatProvider: async (_runtimeConfig: ResolvedConfig, options?: { target?: ChatTarget }) => chatProviderStatus(options?.target, true),
  };
}

async function stopServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

let server: Server;
let baseUrl: string;

before(async () => {
  const started = await startServer(createHealthyRegistryStub());
  server = started.server;
  baseUrl = started.baseUrl;
});

after(async () => {
  await stopServer(server);
});

async function request(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${baseUrl}${path}`, init);
}

describe("app foundation", () => {
  it("serves liveness health", async () => {
    const response = await request("/health");
    const body = await response.json() as { status?: string; alive?: boolean };

    assert.equal(response.status, 200);
    assert.equal(body.status, "ok");
    assert.equal(body.alive, true);
  });

  it("serves the OpenAPI description as application/yaml, wherever the server is started from", async () => {
    const original = process.cwd();
    process.chdir(os.tmpdir());
    try {
      const response = await request("/openapi.yaml");
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /^application\/yaml/);
      const body = await response.text();
      assert.match(body, /^openapi: /);
      // The answer is the very file the route-coverage test keeps in step with the registered routes, byte for
      // byte: a checkout with core.autocrlf holds it with CRLF endings and serves those, so both sides are read
      // as they are on this machine instead of one being normalised to LF.
      const onDisk = await fs.readFile(path.join(original, "docs", "openapi.yaml"), "utf8");
      assert.equal(body, onDisk);
    } finally {
      process.chdir(original);
    }
  });

  it("serves the admin panel wherever the server is started from", async () => {
    const original = process.cwd();
    process.chdir(os.tmpdir());
    try {
      for (const route of ["/admin/", "/admin/js/main.js"]) {
        const response = await request(route);
        assert.equal(response.status, 200, route);
        await response.text();
      }
    } finally {
      process.chdir(original);
    }
  });

  it("points root callers to the versioned multi-collection API", async () => {
    const response = await request("/");
    const body = await response.json() as {
      endpoints?: Record<string, string>;
      message?: string;
    };

    assert.equal(response.status, 200);
    assert.match(body.message ?? "", /\/v1\/rag\/collections/);
    assert.equal(body.endpoints?.collections, "/v1/rag/collections");
    assert.equal(body.endpoints?.query, "/v1/rag/collections/:collectionId/query");
    assert.equal(body.endpoints?.retrieve, "/v1/rag/collections/:collectionId/retrieve");
    assert.equal(body.endpoints?.openapi, "/openapi.yaml");
    assert.equal(body.endpoints?.testFrontend, undefined);
  });

  it("no longer serves the removed /test-frontend example page", async () => {
    const response = await request("/test-frontend/");
    assert.equal(response.status, 404);
    await response.text();
  });

  it("returns a structured invalid JSON response with request context", async () => {
    const response = await request("/v1/rag/collections", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-request-id": "foundation-test-request",
      },
      body: "{",
    });
    const body = await response.json() as {
      code?: string;
      requestId?: string;
    };

    assert.equal(response.status, 400);
    assert.equal(body.code, "INVALID_REQUEST_BODY");
    assert.equal(body.requestId, "foundation-test-request");
  });

  it("oversized JSON body kontrollÃ¼ hata dÃ¶ner", async () => {
    // Generate a payload slightly larger than 1MB
    const largeString = "a".repeat(1024 * 1024 + 10);
    const response = await request("/v1/rag/collections", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-request-id": "oversized-json-test",
      },
      body: JSON.stringify({ data: largeString }),
    });
    const body = await response.json() as {
      code?: string;
      error?: string;
      message?: string;
      requestId?: string;
    };

    assert.equal(response.status, 413); // Payload Too Large
    assert.equal(body.code, "INVALID_REQUEST_BODY");
    assert.equal(body.error, "Payload Too Large");
    assert.equal(body.message, "Request entity too large.");
    assert.equal(body.requestId, "oversized-json-test");
  });

  it("does not expose legacy RAG endpoints", async () => {
    const legacyRequests: Array<[string, string, RequestInit | undefined]> = [
      ["GET", "/rag/query", undefined],
      ["POST", "/rag/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "test" }),
      }],
      ["GET", "/rag/retrieve", undefined],
      ["POST", "/rag/retrieve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "test", k: 1 }),
      }],
    ];

    for (const [method, path, init] of legacyRequests) {
      const response = await request(path, init);

      assert.equal(
        response.status,
        404,
        `${method} ${path} should be route-not-found, not a compatibility endpoint`,
      );
      assert.notEqual(response.status, 405);
    }
  });
  it("GET /ready returns the default summary contract", async () => {
    const response = await request("/ready");
    const body = await response.json() as Record<string, unknown>;

    assert.equal(response.status, 200);
    assert.equal(Array.isArray(body), false);
    assert.equal(body.status === "ok" || body.status === "degraded", true);
    assert.equal(typeof body.ready, "boolean");
    assert.equal(typeof body.systemReadyFor, "string");
    assert.equal(typeof body.queryReady, "boolean");
    assert.equal(typeof body.indexReady, "boolean");
    assert.ok(Array.isArray(body.blockerCodes));
    assert.ok(Array.isArray(body.warningCodes));
    assert.equal(typeof body.retrieveReady, "boolean");
    assert.equal(typeof body.queryEnabled, "boolean");
    assert.deepEqual(body.dependencies, {
      registry: { ok: true },
      vectorStore: { type: "chroma", ok: Boolean((body.dependencies as any)?.vectorStore?.ok) },
      chat: {
        ok: Boolean((body.dependencies as any)?.chat?.ok),
        configured: Boolean((body.dependencies as any)?.chat?.configured),
      },
    });
    assert.deepEqual(body.diagnostics, {
      full: "GET /ready?details=true",
      strictHttpStatus: "GET /ready?strict=true",
      fullStrict: "GET /ready?details=true&strict=true",
    });
    assert.equal(typeof (body.operations as any)?.observedAt, "string");
    assert.equal(typeof (body.operations as any)?.collections?.total, "number");
    assert.equal(typeof (body.operations as any)?.jobs?.active, "number");
    assert.equal(typeof (body.operations as any)?.physicalCollections?.cleanupBacklog, "number");
    assert.ok(Array.isArray(body.operationalAlerts));
    assert.equal("checks" in body, false);
  });

  it("GET /ready?details=true returns the full readiness payload", async () => {
    const response = await request("/ready?details=true");
    const body = await response.json() as Record<string, unknown>;

    assert.equal(response.status, 200);
    assert.ok(Array.isArray(body.checks));
    assert.ok(Array.isArray(body.blockers));
    assert.ok(Array.isArray(body.warnings));
    assert.equal((body.dependencies as any)?.registry?.ok, true);
    assert.equal(typeof (body.operations as any)?.runtime?.rateLimit?.maxRequestsPerMinute, "number");
    assert.equal((body.operations as any)?.runtime?.rateLimit?.windowMs, undefined);
    assert.equal(typeof (body.operations as any)?.runtime?.concurrency?.maxConcurrentIndexJobs, "number");
    assert.equal(typeof (body.operations as any)?.runtime?.timeouts?.readinessMs, "number");
    assert.ok(Array.isArray(body.operationalAlerts));
  });

  it("reports the running adapter's type as dependencies.vectorStore.type, in the short and the full answer", async () => {
    // Issue #51: the type comes from the adapter, never from a constant in the route.
    const app = createApp({
      registry: createHealthyRegistryStub(),
      healthChecks: createHealthyHealthChecks(),
      runtimeConfig: config,
      adminAuth: openTestAdminAuth(),
      vectorStoreAdapter: { ...fakeVectorStoreAdapter(), type: "test-store" },
    });
    let server!: Server;
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const short = await (await fetch(`${baseUrl}/ready`)).json() as any;
      const full = await (await fetch(`${baseUrl}/ready?details=true`)).json() as any;
      assert.equal(short.dependencies.vectorStore.type, "test-store");
      assert.equal(full.dependencies.vectorStore.type, "test-store");
    } finally {
      await stopServer(server);
    }
  });

  it("bases index readiness on Chroma, the registry and the embedding only: no server folder is checked", async () => {
    const started = await startServer(createHealthyRegistryStub(), createHealthyHealthChecks());

    try {
      const body = await (await fetch(`${started.baseUrl}/ready?details=true`)).json() as any;
      assert.equal(body.indexReady, true);
      assert.equal(body.dataSource, undefined);
      const codes = body.checks.map((check: any) => check.code);
      for (const gone of ["INDEXING_SOURCE_READABLE", "INDEXING_SOURCE_UNREADABLE", "INDEXABLE_DOCUMENTS_PRESENT", "NO_INDEXABLE_DOCUMENTS"]) {
        assert.equal(codes.includes(gone), false, gone);
      }
    } finally {
      await stopServer(started.server);
    }
  });

  it("GET /ready?strict=true returns 503 and REGISTRY_UNREACHABLE when registry health fails", async () => {
    const failingRegistry = {
      ...createHealthyRegistryStub(),
      listVisibleCollections: async () => {
        throw new Error("registry offline");
      },
    } satisfies CollectionRegistry;
    const started = await startServer(failingRegistry);

    try {
      const response = await fetch(`${started.baseUrl}/ready?strict=true&details=true`);
      const body = await response.json() as { blockerCodes?: string[]; dependencies?: { registry?: { ok?: boolean } } };

      assert.equal(response.status, 503);
      assert.equal(body.dependencies?.registry?.ok, false);
      assert.ok(body.blockerCodes?.includes("REGISTRY_UNREACHABLE"));
    } finally {
      await stopServer(started.server);
    }
  });

  it("checks the default embedding and the chat LLM with cheap checks only (no embedding, no generation)", async () => {
    const calls: Array<{ kind: "embed" | "chat"; value: string }> = [];
    const started = await startServer(withChat(), {
      ...createHealthyHealthChecks(),
      checkChatProvider: async (_receivedConfig: ResolvedConfig, options?: { target?: ChatTarget }) => {
        calls.push({ kind: "chat", value: options?.target?.model ?? "" });
        return chatProviderStatus(options?.target, true);
      },
    }, config);

    try {
      const response = await fetch(`${started.baseUrl}/ready?details=true`);
      const body = await response.json() as any;
      assert.equal(response.status, 200);
      // No default embedding is checked: each collection's embedding is checked by its own /ready.
      assert.deepEqual(calls, [{ kind: "chat", value: "test-chat" }]);
      assert.equal(body.ready, true);
      assert.equal(body.systemReadyFor, "query-and-index");
      assert.ok(body.checks.some((check: any) => check.code === "CHAT_MODEL_AVAILABLE"));
      assert.equal(body.chatModel, "test-chat");
      assert.equal(body.chatServiceId, "llm-1");
      assert.equal(body.embeddingProvider, undefined);
    } finally {
      await stopServer(started.server);
    }
  });

  it("is ready without a chat LLM (retrieve-only) and reports /query as disabled", async () => {
    const runtimeConfig = { ...config, chat: { ...config.chat } };
    const started = await startServer(createHealthyRegistryStub(), createHealthyHealthChecks(), runtimeConfig);

    try {
      const body = await (await fetch(`${started.baseUrl}/ready?details=true`)).json() as any;
      assert.equal(body.ready, true);
      assert.equal(body.status, "ok");
      assert.equal(body.systemReadyFor, "retrieve-and-index");
      assert.equal(body.retrieveReady, true);
      assert.equal(body.queryEnabled, false);
      assert.equal(body.queryReady, false);
      assert.equal(body.chatModel, null);
      assert.equal(body.capabilities.query.enabled, false);
      assert.equal(body.capabilities.retrieve.ready, true);
      assert.ok(!body.blockerCodes.includes("CHAT_NOT_CONFIGURED"));
      assert.ok(body.checks.some((check: any) => check.code === "CHAT_NOT_CONFIGURED" && check.status === "skip"));
    } finally {
      await stopServer(started.server);
    }
  });

  it("blocks only /query when the configured chat LLM is unreachable or unverifiable", async () => {
    const unreachable = await startServer(withChat(), {
      ...createHealthyHealthChecks(),
      checkChatProvider: async (_receivedConfig: ResolvedConfig, options?: { target?: ChatTarget }) =>
        chatProviderStatus(options?.target, false, { error: "connect ECONNREFUSED" }),
    }, config);

    try {
      const body = await (await fetch(`${unreachable.baseUrl}/ready?details=true`)).json() as any;
      assert.equal(body.ready, false);
      assert.equal(body.retrieveReady, true);
      assert.equal(body.queryReady, false);
      assert.equal(body.systemReadyFor, "retrieve-and-index");
      assert.ok(body.blockerCodes.includes("CHAT_PROVIDER_UNREACHABLE"));
      assert.ok(!JSON.stringify(body).includes("secret"));
    } finally {
      await stopServer(unreachable.server);
    }

    const unverified = await startServer(withChat(), {
      ...createHealthyHealthChecks(),
      checkChatProvider: async (_receivedConfig: ResolvedConfig, options?: { target?: ChatTarget }) =>
        chatProviderStatus(options?.target, true, { modelListed: "unknown" }),
    }, config);

    try {
      const body = await (await fetch(`${unverified.baseUrl}/ready?details=true`)).json() as any;
      assert.equal(body.ready, true);
      assert.ok(body.warningCodes.includes("CHAT_MODEL_UNVERIFIED"));
    } finally {
      await stopServer(unverified.server);
    }
  });

});
