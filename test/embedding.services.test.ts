import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildCollectionIndexState, normalizeEmbeddingServiceId, parseCollectionIndexSnapshot } from "../src/collections/indexState.js";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import type { CollectionRegistry, CreateCollectionInput } from "../src/collections/types.js";
import { config, type ResolvedConfig } from "../src/config.js";
import {
  checkEmbeddingTarget,
  clearEmbeddingInstances,
  connectionForTarget,
  defaultEmbeddingTarget,
  EmbeddingProviderNotConfiguredError,
  getEmbeddings,
} from "../src/embeddings/index.js";
import { resolveEmbeddingTarget } from "../src/embeddings/services.js";
import { runIndexJob } from "../src/indexing/jobs.js";
import { clearProviderStatusCache } from "../src/providers/openaiCompatible.js";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/app.js";
import { createAdminAuthService } from "../src/http/adminAuth.js";
import { openTestAdminAuth } from "./helpers/testAdminAuth.js";
import { seedAdminUsers, TEST_PASSWORD } from "./helpers/authSession.js";
import type { AdminRole } from "../src/admin/users.js";
import type { OperationalLogEvent } from "../src/observability/logger.js";

const tenantA = { tenantId: "tenant-a", userId: "admin", requestId: "r1" };
const tenantB = { tenantId: "tenant-b", userId: "admin", requestId: "r2" };

const openaiInput = (extra: Partial<CreateCollectionInput> = {}): CreateCollectionInput => ({
  displayName: "External",
  embeddingProvider: "openai-compatible",
  embeddingModel: "bge-m3",
  embeddingServiceId: "ollama-default",
  distanceMetric: "l2",
  chunkSize: 500,
  chunkOverlap: 100,
  retrievalK: 5,
  retrievalDistanceThreshold: 1.2,
  ...extra,
});

async function completeJob(registry: CollectionRegistry, context: typeof tenantA, collectionId: string) {
  const queued = await registry.beginIndexJob(context, collectionId);
  const running = await registry.markIndexJobRunning(queued.id);
  await registry.createPhysicalCollectionRecord({
    name: running.targetPhysicalCollection,
    tenantId: context.tenantId,
    collectionId,
    version: running.targetVersion,
    storeConfiguration: running.targetStoreConfiguration,
  });
  await registry.completeIndexJob(running.id, {
    activePhysicalCollection: running.targetPhysicalCollection,
    activeVersion: running.targetVersion,
    documentCount: 1,
    chunkCount: 1,
    retentionMs: 1000,
  });
  return running;
}

describe("embedding services in the registry", () => {
  it("creates, lists, updates and deletes a tenant's services; other tenants never see them", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    const created = await registry.createEmbeddingService(tenantA, {
      displayName: "Ollama",
      baseUrl: "http://host.docker.internal:11434/v1",
    });
    assert.match(created.id, /^ollama-[a-f0-9]{10}$/);
    assert.equal(created.apiKey, undefined);

    assert.deepEqual((await registry.listEmbeddingServices(tenantA)).map((service) => service.id), [created.id]);
    assert.deepEqual(await registry.listEmbeddingServices(tenantB), []);
    assert.equal(await registry.getEmbeddingService(tenantB, created.id), null);

    await new Promise((resolve) => setTimeout(resolve, 5));
    const updated = await registry.updateEmbeddingService(tenantA, created.id, { apiKey: "sk-test", displayName: "Ollama local" });
    assert.equal(updated.apiKey, "sk-test");
    assert.equal(updated.displayName, "Ollama local");
    assert.notEqual(updated.updatedAt, created.updatedAt, "a changed key must change updatedAt (cache key)");

    const cleared = await registry.updateEmbeddingService(tenantA, created.id, { apiKey: null });
    assert.equal(cleared.apiKey, undefined);

    await assert.rejects(() => registry.deleteEmbeddingService(tenantB, created.id));
    await registry.deleteEmbeddingService(tenantA, created.id);
    assert.deepEqual(await registry.listEmbeddingServices(tenantA), []);
  });

  it("finds the collections that use a service", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    const service = await registry.createEmbeddingService(tenantA, { displayName: "OpenAI", baseUrl: "https://api.openai.com/v1" });
    const withService = await registry.createCollection(tenantA, openaiInput({ displayName: "Uses service", embeddingServiceId: service.id }));
    const viaServer = await registry.createCollection(tenantA, openaiInput({ displayName: "Other service" }));
    // An openai-compatible collection always names its service; none means none.
    await assert.rejects(
      registry.createCollection(tenantA, openaiInput({ displayName: "No service", embeddingServiceId: undefined })),
      /needs an embeddingServiceId/,
    );
    await registry.createCollection(tenantA, openaiInput({ displayName: "Builtin", embeddingProvider: "builtin", embeddingModel: "m" }));

    assert.equal(withService.embeddingServiceId, service.id);
    assert.equal(viaServer.embeddingServiceId, "ollama-default");
    assert.deepEqual((await registry.listCollectionsUsingEmbeddingService(tenantA, service.id)).map((c) => c.id), [withService.id]);
    assert.deepEqual((await registry.listCollectionsUsingEmbeddingService(tenantA, "ollama-default")).map((c) => c.id), [viaServer.id]);
    assert.deepEqual(await registry.listCollectionsUsingEmbeddingService(tenantB, service.id), []);

    // The active embedding also counts: switching a collection away keeps the old service in use until re-index.
    await completeJob(registry, tenantA, withService.id);
    await registry.updateCollection(tenantA, withService.id, { embeddingProvider: "builtin", embeddingModel: "m", embeddingServiceId: null });
    assert.deepEqual((await registry.listCollectionsUsingEmbeddingService(tenantA, service.id)).map((c) => c.id), [withService.id]);
  });

  it("copies the service to the index job and makes it the active service when the job succeeds", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    const service = await registry.createEmbeddingService(tenantA, { displayName: "Ollama", baseUrl: "http://ollama:11434/v1" });
    const collection = await registry.createCollection(tenantA, openaiInput({ embeddingServiceId: service.id }));

    const job = await completeJob(registry, tenantA, collection.id);
    assert.equal(job.targetEmbeddingServiceId, service.id);
    const indexed = await registry.getVisibleCollection(tenantA, collection.id);
    assert.equal(indexed?.activeEmbeddingServiceId, service.id);
    assert.equal(indexed?.indexState?.status, "synced");

    // Switching the service needs a re-index, like switching the model.
    await registry.updateCollection(tenantA, collection.id, { embeddingServiceId: "ollama-default" });
    const switched = await registry.getVisibleCollection(tenantA, collection.id);
    assert.equal(switched?.indexState?.status, "reindex_required");
    assert.deepEqual(switched?.indexState?.changedFields, ["embeddingServiceId"]);
  });

  it("normalizes service ids: builtin has none, a missing id stays missing", () => {
    assert.equal(normalizeEmbeddingServiceId("builtin", "anything"), null);
    assert.equal(normalizeEmbeddingServiceId("openai-compatible", undefined), null);
    assert.equal(normalizeEmbeddingServiceId("openai-compatible", "ollama-1"), "ollama-1");
    const parsed = parseCollectionIndexSnapshot({
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 100,
      embeddingProvider: "builtin",
      embeddingModel: "m",
    });
    assert.equal(parsed?.embeddingServiceId, null);
    const state = buildCollectionIndexState(
      { distanceMetric: "l2", chunkSize: 500, chunkOverlap: 100, embeddingProvider: "builtin", embeddingModel: "m", activePhysicalCollection: "x" },
      parsed,
    );
    assert.equal(state.status, "synced");
  });
});


describe("embedding service connections", () => {
  const runtimeConfig: ResolvedConfig = {
    ...config,
    embedding: { ...config.embedding },
  };

  afterEach(() => {
    clearEmbeddingInstances();
    clearProviderStatusCache();
  });

  function recordingFetch(requests: Array<{ url: string; auth: string | null; redirect?: RequestInit["redirect"] }>) {
    return (async (url: string | URL, init?: RequestInit) => {
      requests.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), redirect: init?.redirect });
      if (String(url).endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "bge-m3" }] }), { status: 200 });
      }
      return new Response(JSON.stringify({
        object: "list",
        data: [{ object: "embedding", index: 0, embedding: [0.5, 0.5] }],
        model: "bge-m3",
        usage: { prompt_tokens: 1, total_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
  }

  it("resolves a stored service and a missing one (never another service)", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    const service = await registry.createEmbeddingService(tenantA, { displayName: "OpenAI", baseUrl: "https://api.openai.test/v1", apiKey: "sk-service" });

    // "server" is not a service any more: like any unknown id, it has no connection.
    const server = await resolveEmbeddingTarget({ registry, runtimeConfig, context: tenantA, target: { provider: "openai-compatible", model: "m", serviceId: "server" } });
    assert.equal(server.connection, null);
    assert.match(server.connectionError ?? "", /does not exist/);

    // No service id: no connection.
    const none = await resolveEmbeddingTarget({ registry, runtimeConfig, context: tenantA, target: { provider: "openai-compatible", model: "m" } });
    assert.equal(none.connection, null);
    assert.equal(connectionForTarget(runtimeConfig, { provider: "openai-compatible", model: "m" }), null);

    const stored = await resolveEmbeddingTarget({ registry, runtimeConfig, context: tenantA, target: { provider: "openai-compatible", model: "m", serviceId: service.id } });
    assert.equal(stored.connection?.baseUrl, "https://api.openai.test/v1");
    assert.equal(stored.connection?.apiKey, "sk-service");

    // Another tenant's service, or a deleted one, is not usable.
    const otherTenant = await resolveEmbeddingTarget({ registry, runtimeConfig, context: tenantB, target: { provider: "openai-compatible", model: "m", serviceId: service.id } });
    assert.equal(otherTenant.connection, null);
    assert.throws(() => getEmbeddings(runtimeConfig, otherTenant), EmbeddingProviderNotConfiguredError);
    const status = await checkEmbeddingTarget(runtimeConfig, otherTenant);
    assert.equal(status.configured, false);
    assert.match(status.error ?? "", /does not exist/);

    // An unresolved target has no connection.
    assert.equal(connectionForTarget(runtimeConfig, { provider: "openai-compatible", model: "m", serviceId: service.id }), null);

    const builtin = await resolveEmbeddingTarget({ registry, runtimeConfig, context: tenantA, target: { provider: "builtin", model: "x", serviceId: service.id } });
    assert.equal(builtin.connection, undefined);
  });

  it("uses the built-in model for a new collection that names no embedding", () => {
    assert.deepEqual(defaultEmbeddingTarget(), { provider: "builtin", model: "onnx-community/embeddinggemma-2-ONNX" });
  });

  it("embeds and checks through the service's own URL and key, without following redirects", async () => {
    const requests: Array<{ url: string; auth: string | null; redirect?: RequestInit["redirect"] }> = [];
    const target = {
      provider: "openai-compatible" as const,
      model: "bge-m3",
      serviceId: "openai-1",
      connection: { serviceId: "openai-1", baseUrl: "https://api.openai.test/v1", apiKey: "sk-service", version: "v1" },
    };
    const embeddings = getEmbeddings(runtimeConfig, target, { fetch: recordingFetch(requests) });
    assert.deepEqual(await embeddings.embedQuery("hello"), [0.5, 0.5]);
    const status = await checkEmbeddingTarget(runtimeConfig, target, { fetch: recordingFetch(requests) });
    assert.equal(status.ok, true);
    assert.deepEqual(requests.map((request) => [request.url, request.auth]), [
      ["https://api.openai.test/v1/embeddings", "Bearer sk-service"],
      ["https://api.openai.test/v1/models", "Bearer sk-service"],
    ]);
    // Document text and the key only go to the URL the admin entered.
    assert.deepEqual(requests.map((request) => request.redirect), ["manual", "manual"]);
  });

  it("uses a new client when a service's URL or key changes (no restart)", () => {
    const base = { provider: "openai-compatible" as const, model: "bge-m3", serviceId: "svc" };
    const first = getEmbeddings(runtimeConfig, { ...base, connection: { serviceId: "svc", baseUrl: "http://a/v1", apiKey: "k1", version: "1" } });
    const same = getEmbeddings(runtimeConfig, { ...base, connection: { serviceId: "svc", baseUrl: "http://a/v1", apiKey: "k1", version: "1" } });
    const changed = getEmbeddings(runtimeConfig, { ...base, connection: { serviceId: "svc", baseUrl: "http://a/v1", apiKey: "k2", version: "2" } });
    assert.equal(first, same);
    assert.notEqual(first, changed);
  });

  it("never stores a service's API key in an index job error", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    const service = await registry.createEmbeddingService(tenantA, { displayName: "Cloud", baseUrl: "https://cloud.test/v1", apiKey: "sk-very-secret-key" });
    const collection = await registry.createCollection(tenantA, openaiInput({ embeddingServiceId: service.id }));
    const job = await registry.beginIndexJob(tenantA, collection.id);

    const failed = await runIndexJob({
      registry,
      jobId: job.id,
      runtimeConfig,
      log: () => {},
      deps: {
        buildPhysicalCollection: async (input) => {
          assert.equal(input.embeddingTarget?.connection?.baseUrl, "https://cloud.test/v1");
          throw new Error("401 Unauthorized: invalid key sk-very-secret-key");
        },
      },
    });
    assert.equal(failed.status, "failed");
    assert.doesNotMatch(failed.error ?? "", /sk-very-secret-key/);
    assert.match(failed.error ?? "", /401 Unauthorized/);
  });
});


describe("embedding services API", () => {
  const SECRET = "sk-never-returned-123";
  let server: Server | undefined;
  let baseUrl = "";
  const bodies: string[] = [];
  let logs: OperationalLogEvent[] = [];

  afterEach(async () => {
    logs = [];
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  async function start(options: {
    /** Real sign-in with these users (role checks); otherwise every request is an admin. */
    users?: Array<{ username: string; role: AdminRole }>;
    ragHandlers?: any;
  } = {}) {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    if (options.users) await seedAdminUsers(registry, options.users);
    const runtimeConfig: ResolvedConfig = {
      ...config,
      rateLimitEnabled: false,
      embedding: { ...config.embedding },
    };
    const app = createApp({
      runtimeConfig,
      registry,
      adminAuth: options.users ? createAdminAuthService({ users: registry }) : openTestAdminAuth(),
      logEvent: (event) => { logs.push(event); },
      ragHandlers: options.ragHandlers,
      jobRunner: { start: () => {}, abort: () => false, drain: async () => {}, shutdown: async () => {} } as any,
      healthChecks: {
        // Configured when the resolved target has a connection; every model is listed. No network.
        checkEmbeddingTarget: async (cfg: ResolvedConfig, target: any) => {
          const configured = target.provider === "builtin" || Boolean(connectionForTarget(cfg, target));
          return {
            provider: target.provider,
            model: target.model,
            configured,
            supported: true,
            reachable: configured,
            authOk: configured,
            modelListed: configured,
            ok: configured,
            latencyMs: 0,
            ...(configured ? {} : { error: "No embedding service is configured" }),
          };
        },
        listEmbeddingModels: async (_cfg: ResolvedConfig, opts: any = {}) => ({
          default: { provider: "builtin", model: "m" },
          providers: {
            builtin: { models: [], cacheDir: "models" },
            "openai-compatible": { configured: false, baseUrl: null, reachable: false, models: [] },
          },
          embeddingServices: (opts.services ?? []).map((service: any) => ({
            id: service.connection.serviceId,
            name: service.name,
            reachable: true,
            authOk: true,
            models: ["bge-m3"],
          })),
        }),
        checkEmbeddingConnection: async (_cfg: ResolvedConfig, connection: any, name: string) => ({
          id: connection.serviceId,
          name,
          reachable: true,
          authOk: true,
          models: ["bge-m3", "nomic-embed-text"],
        }),
      } as any,
    });
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    return registry;
  }

  async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    bodies.push(text);
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  it("manages services over the API and never returns an API key", async () => {
    await start();
    const initial = await call("GET", "/v1/admin/embedding-services");
    assert.equal(initial.status, 200);
    // Only the built-in model is listed read-only; no service comes from .env / config.
    assert.deepEqual(initial.body.services.map((s: any) => [s.id, s.source, s.readOnly, s.configured]), [
      ["builtin", "builtin", true, true],
    ]);
    assert.deepEqual(initial.body.warnings, [], "sign-in is always on: no warning");

    const created = await call("POST", "/v1/admin/embedding-services", { name: "OpenAI", baseUrl: "https://api.openai.test/v1/", apiKey: SECRET });
    assert.equal(created.status, 201);
    const id = created.body.service.id;
    assert.equal(created.body.service.baseUrl, "https://api.openai.test/v1");
    assert.equal(created.body.service.apiKeyConfigured, true);

    assert.equal((await call("POST", "/v1/admin/embedding-services", { name: "openai", baseUrl: "http://x.test" })).status, 400, "names are unique per tenant");
    assert.equal((await call("POST", "/v1/admin/embedding-services", { name: "Bad", baseUrl: "ftp://x.test" })).status, 400);
    assert.equal((await call("PATCH", "/v1/admin/embedding-services/server", { name: "x" })).body.code, "EMBEDDING_SERVICE_NOT_FOUND");
    assert.equal((await call("DELETE", "/v1/admin/embedding-services/nope")).body.code, "EMBEDDING_SERVICE_NOT_FOUND");

    const cleared = await call("PATCH", `/v1/admin/embedding-services/${id}`, { name: "OpenAI cloud", apiKey: null });
    assert.equal(cleared.body.service.name, "OpenAI cloud");
    assert.equal(cleared.body.service.apiKeyConfigured, false);
    await call("PATCH", `/v1/admin/embedding-services/${id}`, { apiKey: SECRET });

    const tested = await call("POST", "/v1/admin/embedding-services/test", { serviceId: id });
    assert.equal(tested.status, 200);
    assert.deepEqual(tested.body.models, ["bge-m3", "nomic-embed-text"]);
    const adHoc = await call("POST", "/v1/admin/embedding-services/test", { baseUrl: "http://localhost:11434/v1", apiKey: SECRET });
    assert.equal(adHoc.body.ok, true);
    assert.equal((await call("POST", "/v1/admin/embedding-services/test", { serviceId: "nope" })).status, 404);

    const models = await call("GET", "/v1/admin/models");
    assert.deepEqual(models.body.embeddingServices.map((s: any) => s.id), [id]);

    assert.equal(bodies.some((text) => text.includes(SECRET)), false, "no response ever contains the key");
    assert.equal(bodies.some((text) => /"apiKey"\s*:/.test(text)), false, "no response has an apiKey field");
  });

  it("audit rows carry the old and new values of a service update, never a key", async () => {
    await start();
    const created = await call("POST", "/v1/admin/embedding-services", { name: "OpenAI", baseUrl: "https://api.openai.test/v1", apiKey: SECRET });
    const id = created.body.service.id;
    const NEW_SECRET = "sk-embedding-new-secret-789";

    await call("PATCH", `/v1/admin/embedding-services/${id}`, { name: "OpenAI cloud", baseUrl: "https://api2.openai.test/v1", maxParallelRequests: 4, apiKey: NEW_SECRET });
    await call("PATCH", `/v1/admin/embedding-services/${id}`, { apiKey: null });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const updates = logs.filter((event) => event.operation === "embedding_service_update" && event.status === "succeeded");
    assert.equal(updates.length, 2);
    assert.deepEqual(updates[0]!.details?.changedFields, ["displayName", "baseUrl", "maxParallelRequests", "apiKey"]);
    assert.deepEqual(updates[0]!.details?.changes, {
      displayName: { from: "OpenAI", to: "OpenAI cloud" },
      baseUrl: { from: "https://api.openai.test/v1", to: "https://api2.openai.test/v1" },
      maxParallelRequests: { from: 1, to: 4 },
      apiKey: "changed",
    });
    assert.deepEqual(updates[1]!.details?.changes, { apiKey: "removed" });

    const written = JSON.stringify(logs);
    assert.equal(written.includes(SECRET), false);
    assert.equal(written.includes(NEW_SECRET), false);
  });

  it("validates and returns maxParallelRequests (1-64, default 1)", async () => {
    await start();
    const created = await call("POST", "/v1/admin/embedding-services", { name: "Ollama", baseUrl: "http://ollama.test/v1" });
    assert.equal(created.status, 201);
    assert.equal(created.body.service.maxParallelRequests, 1);
    const id = created.body.service.id;
    for (const bad of [0, 65, 1.5, "2"]) {
      const rejected = await call("PATCH", `/v1/admin/embedding-services/${id}`, { maxParallelRequests: bad });
      assert.equal(rejected.status, 400, `maxParallelRequests ${JSON.stringify(bad)}`);
    }
    assert.equal((await call("POST", "/v1/admin/embedding-services", { name: "Too many", baseUrl: "http://many.test/v1", maxParallelRequests: 65 })).status, 400);
    const raised = await call("PATCH", `/v1/admin/embedding-services/${id}`, { maxParallelRequests: 4 });
    assert.equal(raised.status, 200);
    assert.equal(raised.body.service.maxParallelRequests, 4);
    const createdWithLimit = await call("POST", "/v1/admin/embedding-services", { name: "Cloud", baseUrl: "https://cloud.test/v1", maxParallelRequests: 8 });
    assert.equal(createdWithLimit.body.service.maxParallelRequests, 8);
  });

  it("lets collections use a service, chooses a default on the server, and protects services in use", async () => {
    const registry = await start();
    assert.equal((await call("GET", "/v1/admin/models")).body.defaultEmbeddingServiceId, null, "no service: nothing to pick");
    const one = (await call("POST", "/v1/admin/embedding-services", { name: "Ollama", baseUrl: "http://ollama.test/v1" })).body.service.id;
    // Clients learn the default from the API instead of re-implementing the rule.
    assert.equal((await call("GET", "/v1/admin/models")).body.defaultEmbeddingServiceId, one);

    // Exactly one stored service: the server picks it.
    const auto = await call("POST", "/v1/admin/collections", { displayName: "Auto", embeddingProvider: "openai-compatible", embeddingModel: "bge-m3" });
    assert.equal(auto.status, 201);
    assert.equal(auto.body.collection.embeddingServiceId, one);
    const detail = await call("GET", `/v1/admin/collections/${auto.body.collection.id}`);
    assert.equal(detail.body.collection.embeddingServiceId, one);

    const two = (await call("POST", "/v1/admin/embedding-services", { name: "Second", baseUrl: "http://second.test/v1" })).body.service.id;
    const ambiguous = await call("POST", "/v1/admin/collections", { displayName: "Which", embeddingProvider: "openai-compatible", embeddingModel: "bge-m3" });
    assert.equal(ambiguous.status, 400);
    assert.match(ambiguous.body.message, /embeddingServiceId/);
    assert.equal((await call("GET", "/v1/admin/models")).body.defaultEmbeddingServiceId, null, "several services: the client must choose");

    assert.equal(
      (await call("POST", "/v1/admin/collections", { displayName: "Unknown", embeddingProvider: "openai-compatible", embeddingModel: "m", embeddingServiceId: "nope" })).body.code,
      "EMBEDDING_SERVICE_NOT_FOUND",
    );
    assert.equal((await call("POST", "/v1/admin/collections", { displayName: "Builtin", embeddingProvider: "builtin", embeddingServiceId: one })).status, 400);
    assert.equal(
      (await call(
        "POST",
        "/v1/admin/collections",
        { displayName: "Other tenant", embeddingProvider: "openai-compatible", embeddingModel: "m", embeddingServiceId: one },
        { "x-tenant-id": "other" },
      )).body.code,
      "EMBEDDING_SERVICE_NOT_FOUND",
    );

    // Switching service: validate reports it as a re-index field; PATCH checks the id.
    const validation = await call("POST", `/v1/admin/collections/${auto.body.collection.id}/validate`, { embeddingServiceId: two });
    assert.ok(validation.body.impact.reindexFields.includes("embeddingServiceId"));
    assert.equal((await call("PATCH", `/v1/admin/collections/${auto.body.collection.id}`, { embeddingServiceId: "nope" })).status, 404);
    assert.equal((await call("PATCH", `/v1/admin/collections/${auto.body.collection.id}`, { embeddingServiceId: two })).status, 200);
    const switched = await registry.getVisibleCollection({ tenantId: "default", userId: "u", requestId: "r" }, auto.body.collection.id);
    assert.equal(switched?.embeddingServiceId, two);

    const inUse = await call("DELETE", `/v1/admin/embedding-services/${two}`);
    assert.equal(inUse.status, 409);
    assert.equal(inUse.body.code, "EMBEDDING_SERVICE_IN_USE");
    assert.deepEqual(inUse.body.details.collections.map((c: any) => c.id), [auto.body.collection.id]);
    assert.equal((await call("DELETE", `/v1/admin/embedding-services/${one}`)).status, 204);
  });

  it("answers 400, never 500, when an update would leave an openai-compatible collection without a service", async () => {
    const registry = await start();
    const service = (await call("POST", "/v1/admin/embedding-services", { name: "Ollama", baseUrl: "http://ollama.test/v1" })).body.service.id;
    const created = await call("POST", "/v1/admin/collections", {
      displayName: "On a service",
      embeddingProvider: "openai-compatible",
      embeddingModel: "m",
      embeddingServiceId: service,
    });
    assert.equal(created.status, 201);
    // A collection whose stored service id is missing (the registry guard would otherwise throw a plain Error).
    const getVisible = registry.getVisibleCollection.bind(registry);
    registry.getVisibleCollection = async (context, collectionId) => {
      const collection = await getVisible(context, collectionId);
      return collection ? { ...collection, embeddingServiceId: undefined } : collection;
    };
    const patched = await call("PATCH", `/v1/admin/collections/${created.body.collection.id}`, {
      embeddingProvider: "openai-compatible",
      embeddingModel: "m2",
    });
    assert.equal(patched.status, 400);
    assert.equal(patched.body.code, "INVALID_REQUEST_BODY");
    assert.match(patched.body.message, /embeddingServiceId/);
  });

  it("lists the built-in model read-only, with its models and the collections that use it", async () => {
    const registry = await start();
    const context = { tenantId: "default", userId: "u", requestId: "r" };
    await registry.createCollection(context, openaiInput({ displayName: "Inside", embeddingProvider: "builtin", embeddingModel: "m" }));
    await registry.createCollection(context, openaiInput({ displayName: "Outside" }));

    const list = await call("GET", "/v1/admin/embedding-services");
    const builtin = list.body.services.find((service: any) => service.id === "builtin");
    assert.deepEqual(
      { source: builtin.source, readOnly: builtin.readOnly, baseUrl: builtin.baseUrl, apiKeyConfigured: builtin.apiKeyConfigured, collectionCount: builtin.collectionCount },
      { source: "builtin", readOnly: true, baseUrl: null, apiKeyConfigured: false, collectionCount: 1 },
    );
    assert.ok(builtin.models.includes("onnx-community/embeddinggemma-2-ONNX"));

    assert.equal((await call("PATCH", "/v1/admin/embedding-services/builtin", { name: "x" })).body.code, "EMBEDDING_SERVICE_READ_ONLY");
    assert.equal((await call("DELETE", "/v1/admin/embedding-services/builtin")).body.code, "EMBEDDING_SERVICE_READ_ONLY");
    assert.equal((await call("POST", "/v1/admin/embedding-services/test", { serviceId: "builtin" })).status, 400);
    assert.equal((await call("POST", "/v1/admin/embedding-services", { name: "Inside RAGStation (retrieval models)", baseUrl: "http://x.test" })).status, 400);
    // A collection picks the built-in model with its provider, never as a service.
    const misuse = await call("POST", "/v1/admin/collections", { displayName: "Misuse", embeddingProvider: "openai-compatible", embeddingModel: "m", embeddingServiceId: "builtin" });
    assert.equal(misuse.status, 400);
    assert.match(misuse.body.message, /embeddingProvider/);
    // Not offered in the editor's service list (that list is for openai-compatible).
    assert.equal((await call("GET", "/v1/admin/models")).body.embeddingServices.some((service: any) => service.id === "builtin"), false);
  });

  it("warns, without refusing, when another service already uses the same URL", async () => {
    await start();
    const first = await call("POST", "/v1/admin/embedding-services", { name: "Ollama", baseUrl: "http://HOST.docker.internal:11434/v1/" });
    assert.equal(first.status, 201);
    assert.equal(first.body.warnings.some((warning: string) => warning.includes("also used by")), false);

    const other = await call("POST", "/v1/admin/embedding-services", { name: "Cloud", baseUrl: "https://cloud.test/v1" });
    assert.equal(other.body.warnings.some((warning: string) => warning.includes("also used by")), false);

    const moved = await call("PATCH", `/v1/admin/embedding-services/${other.body.service.id}`, { baseUrl: "http://host.docker.internal:11434/v1" });
    assert.equal(moved.status, 200);
    assert.ok(moved.body.warnings.some((warning: string) => warning.includes('also used by "Ollama"')));
    // Renaming alone does not repeat the warning; a service never warns about itself.
    const renamed = await call("PATCH", `/v1/admin/embedding-services/${other.body.service.id}`, { name: "Cloud 2" });
    assert.equal(renamed.body.warnings.some((warning: string) => warning.includes("also used by")), false);
  });

  it("picks the default service when PATCH switches a collection to openai-compatible", async () => {
    await start();
    const service = (await call("POST", "/v1/admin/embedding-services", { name: "Ollama", baseUrl: "http://ollama.test/v1" })).body.service.id;
    const created = await call("POST", "/v1/admin/collections", { displayName: "Starts builtin", embeddingProvider: "builtin" });
    assert.equal(created.status, 201);

    const validation = await call("POST", `/v1/admin/collections/${created.body.collection.id}/validate`, {
      embeddingProvider: "openai-compatible",
      embeddingModel: "bge-m3",
    });
    assert.equal(validation.status, 200);
    assert.equal(validation.body.blockers.some((issue: any) => issue.code.startsWith("EMBEDDING")), false);

    const patched = await call("PATCH", `/v1/admin/collections/${created.body.collection.id}`, {
      embeddingProvider: "openai-compatible",
      embeddingModel: "bge-m3",
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.collection.embeddingServiceId, service);
  });

  it("refuses an openai-compatible collection while no embedding service exists, and says how to add one", async () => {
    await start();
    const refused = await call("POST", "/v1/admin/collections", { displayName: "No service", embeddingProvider: "openai-compatible", embeddingModel: "bge-m3" });
    assert.equal(refused.status, 422);
    assert.equal(refused.body.code, "EMBEDDING_PROVIDER_NOT_CONFIGURED");
    assert.match(refused.body.details.recommendedActions.join(" "), /embedding-services/);
  });

  it("retrieves through the collection's active service and names it in the response", async () => {
    const seen: any[] = [];
    const registry = await start({
      ragHandlers: {
        resolveReadableCollection: async (req: any) =>
          registry.getVisibleCollection({ tenantId: "default", userId: "u", requestId: "r" }, req.params.collectionId),
        retrieveSources: async (_question: string, options: any) => {
          seen.push(options.embeddingTarget);
          return { sources: [], context: "" };
        },
      },
    });
    const context = { tenantId: "default", userId: "u", requestId: "r" };
    const service = (await call("POST", "/v1/admin/embedding-services", { name: "Cloud", baseUrl: "https://cloud.test/v1", apiKey: SECRET })).body.service.id;
    const collection = await registry.createCollection(context, openaiInput({ embeddingServiceId: service }));
    await completeJob(registry, context, collection.id);

    const retrieved = await call("POST", `/v1/rag/collections/${collection.id}/retrieve`, { question: "hello" });
    assert.equal(retrieved.status, 200);
    assert.equal(retrieved.body.embeddingServiceId, service);
    assert.equal(seen[0].connection.baseUrl, "https://cloud.test/v1");
    assert.equal(JSON.stringify(retrieved.body).includes(SECRET), false);
  });

  it("lets only admins manage services when admin auth is on", async () => {
    const users: Array<{ username: string; role: AdminRole }> = [{ username: "operator", role: "operator" }, { username: "admin", role: "admin" }];
    await start({ users });
    const login = async (username: string) => {
      const response = await fetch(`${baseUrl}/v1/admin/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password: TEST_PASSWORD }),
      });
      return response.headers.get("set-cookie")!.split(";")[0];
    };
    const token = (cookie: string, method: string, path: string) => call("POST", "/v1/admin/auth/action-token", { method, path }, { cookie });

    const operator = await login("operator");
    assert.equal((await call("GET", "/v1/admin/embedding-services", undefined, { cookie: operator })).status, 200);
    assert.equal((await token(operator, "POST", "/v1/admin/embedding-services")).status, 403);
    assert.equal((await call("POST", "/v1/admin/embedding-services/test", { baseUrl: "http://x.test/v1" }, { cookie: operator })).status, 403);

    const admin = await login("admin");
    const list = await call("GET", "/v1/admin/embedding-services", undefined, { cookie: admin });
    assert.deepEqual(list.body.warnings, [], "no warning");
    assert.equal((await call("POST", "/v1/admin/embedding-services", { name: "A", baseUrl: "http://a.test/v1" }, { cookie: admin })).status, 403, "action token required");
    const createToken = (await token(admin, "POST", "/v1/admin/embedding-services")).body.actionToken;
    const created = await call("POST", "/v1/admin/embedding-services", { name: "A", baseUrl: "http://a.test/v1" }, { cookie: admin, "x-admin-action-token": createToken });
    assert.equal(created.status, 201);
    assert.equal((await call("POST", "/v1/admin/embedding-services/test", { serviceId: created.body.service.id }, { cookie: admin })).status, 200);
  });
});
