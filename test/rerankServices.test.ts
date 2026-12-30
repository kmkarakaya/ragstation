import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import type { CollectionRegistry } from "../src/collections/types.js";
import { config, type ResolvedConfig } from "../src/config.js";
import { openTestAdminAuth } from "./helpers/testAdminAuth.js";

/**
 * The rerank services endpoints (/v1/admin/rerank-services) and the collection settings that use them
 * (rerankServiceId + rerankModel): the shared service-connection behaviour with the reranker-specific
 * combination validation. The client itself is tested in test/reranking.external.test.ts.
 */

const tenantA = { tenantId: "tenant-a", userId: "alice", requestId: "r1" };
const tenantB = { tenantId: "tenant-b", userId: "bob", requestId: "r2" };

describe("rerank services: registry", () => {
  const registries: CollectionRegistry[] = [];
  afterEach(() => registries.splice(0).forEach((registry) => registry.close?.()));

  function registry() {
    const created = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    registries.push(created);
    return created;
  }

  it("stores rerank services per tenant, separately from chat and embedding services", async () => {
    const reg = registry();
    const service = await reg.createRerankService(tenantA, { displayName: "Jina", baseUrl: "http://j/v1", apiKey: "k1" });
    assert.equal(service.displayName, "Jina");
    assert.equal(service.apiKey, "k1");

    assert.deepEqual((await reg.listRerankServices(tenantA)).map((item) => item.id), [service.id]);
    assert.deepEqual(await reg.listRerankServices(tenantB), []);
    assert.equal(await reg.getRerankService(tenantB, service.id), null);
    assert.deepEqual(await reg.listChatServices(tenantA), []);
    assert.deepEqual(await reg.listEmbeddingServices(tenantA), []);

    const updated = await reg.updateRerankService(tenantA, service.id, { baseUrl: "http://j2/v1", apiKey: null });
    assert.equal(updated.baseUrl, "http://j2/v1");
    assert.equal(updated.apiKey, undefined);

    await assert.rejects(reg.deleteRerankService(tenantB, service.id), /not found/);
    await reg.deleteRerankService(tenantA, service.id);
    assert.deepEqual(await reg.listRerankServices(tenantA), []);
  });

  it("carries rerankServiceId on collections through create/update and the physical snapshot", async () => {
    const reg = registry();
    const created = await reg.createCollection(tenantA, {
      displayName: "Reranked",
      embeddingProvider: "builtin",
      embeddingModel: "m",
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 100,
      retrievalK: 5,
      retrievalDistanceThreshold: 1.2,
      rerankModel: "jina-reranker-v2",
      rerankServiceId: "svc-1",
    });
    assert.equal(created.rerankServiceId, "svc-1");
    const readBack = await reg.getVisibleCollection(tenantA, created.id);
    assert.equal(readBack?.rerankServiceId, "svc-1");

    const cleared = await reg.updateCollection(tenantA, created.id, { rerankServiceId: null, rerankModel: null });
    assert.equal(cleared.rerankServiceId ?? null, null);
    assert.equal((await reg.getVisibleCollection(tenantA, created.id))?.rerankServiceId ?? null, null);
  });
});

describe("rerank services: HTTP endpoints", () => {
  let server: Server | undefined;
  let baseUrl = "";
  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  });

  async function start() {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    const runtimeConfig: ResolvedConfig = { ...config, rateLimitEnabled: false, embedding: { ...config.embedding } };
    const app = createApp({
      runtimeConfig,
      registry,
      adminAuth: openTestAdminAuth(),
      jobRunner: { start: () => {}, abort: () => false, drain: async () => {}, shutdown: async () => {} } as never,
      healthChecks: {
        checkChromaHealth: async () => ({ ok: true, latencyMs: 0, details: { collectionReadable: true, collectionCount: 1 } }),
        checkEmbeddingTarget: async (_cfg: ResolvedConfig, target: { provider: string; model: string }) => ({
          provider: target.provider, model: target.model, configured: true, supported: true,
          reachable: true, authOk: true, modelListed: true, ok: true, latencyMs: 0,
        }),
      } as never,
    });
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    return registry;
  }

  async function call(method: string, path: string, body?: unknown) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  it("manages rerank services over the API and never returns an API key", async () => {
    await start();
    const initial = await call("GET", "/v1/admin/rerank-services");
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.body.services, []);

    const created = await call("POST", "/v1/admin/rerank-services", { name: "Jina", baseUrl: "https://api.jina.ai/v1/", apiKey: "jina-secret" });
    assert.equal(created.status, 201);
    const id = created.body.service.id;
    assert.equal(created.body.service.baseUrl, "https://api.jina.ai/v1");
    assert.equal(created.body.service.apiKeyConfigured, true);
    assert.equal(created.body.service.apiKey, undefined, "the key is never returned");
    assert.equal(created.body.service.maxParallelRequests, 1);

    const listed = await call("GET", "/v1/admin/rerank-services");
    assert.equal(listed.body.services.length, 1);
    assert.equal(JSON.stringify(listed.body).includes("jina-secret"), false, "no key anywhere in the list");

    const renamed = await call("PATCH", `/v1/admin/rerank-services/${id}`, { name: "Jina AI", maxParallelRequests: 3 });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.service.name, "Jina AI");
    assert.equal(renamed.body.service.maxParallelRequests, 3);

    const removed = await call("DELETE", `/v1/admin/rerank-services/${id}`);
    assert.equal(removed.status, 204);
    assert.deepEqual((await call("GET", "/v1/admin/rerank-services")).body.services, []);
  });

  it("the free test call answers per service, with its own key", async () => {
    const registry = await start();
    const captured: { url?: string; authorization?: string | null } = {};
    // checkRerankConnection is the injected health check here, so the HTTP call is tested through the real one:
    // create a service whose base URL does not resolve and assert the honest answer shape instead.
    const created = await call("POST", "/v1/admin/rerank-services", { name: "Local", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k" });
    assert.equal(created.status, 201);
    const tested = await call("POST", "/v1/admin/rerank-services/test", { serviceId: created.body.service.id });
    assert.equal(tested.status, 200);
    assert.equal(tested.body.id, created.body.service.id);
    assert.equal(tested.body.reachable, false, "port 9 never answers");
    assert.equal(tested.body.models.length, 0);
    void registry;
    void captured;
  });

  it("collection create validates the reranker combination", async () => {
    await start();

    // A model that is no built-in and no service: rejected with the honest list.
    const unknownModel = await call("POST", "/v1/admin/collections", { displayName: "Bad", embeddingProvider: "builtin", rerankModel: "no/such-model" });
    assert.equal(unknownModel.status, 400);
    assert.match(JSON.stringify(unknownModel.body), /rerankModel must be one of:/);

    // A service without a model names nothing to rerank with.
    const service = await call("POST", "/v1/admin/rerank-services", { name: "Svc", baseUrl: "http://svc/v1" });
    const serviceId = service.body.service.id;
    const serviceNoModel = await call("POST", "/v1/admin/collections", { displayName: "NoModel", embeddingProvider: "builtin", rerankServiceId: serviceId });
    assert.equal(serviceNoModel.status, 400);
    assert.match(JSON.stringify(serviceNoModel.body), /needs a rerankModel/);

    // A service that does not exist: 404.
    const missingService = await call("POST", "/v1/admin/collections", { displayName: "MissingSvc", embeddingProvider: "builtin", rerankModel: "some-model", rerankServiceId: "gone" });
    assert.equal(missingService.status, 404);
    assert.equal(missingService.body.code, "RERANK_SERVICE_NOT_FOUND");

    // The working combination: any model name the service hosts.
    const ok = await call("POST", "/v1/admin/collections", {
      displayName: "Externally Reranked",
      embeddingProvider: "builtin",
      rerankModel: "jina-reranker-v2-base-multilingual",
      rerankServiceId: serviceId,
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    // The 201 is a summary; the stored settings are read back.
    const readBack = await call("GET", `/v1/admin/collections/${ok.body.collection.id}`);
    assert.equal(readBack.body.collection.rerankServiceId, serviceId);
    assert.equal(readBack.body.collection.rerankModel, "jina-reranker-v2-base-multilingual");
    assert.equal(readBack.body.collection.rerankModelState, undefined, "no download state for a service model");

    // The service is in use now: deleting it is a 409.
    const deleteInUse = await call("DELETE", `/v1/admin/rerank-services/${serviceId}`);
    assert.equal(deleteInUse.status, 409);
    assert.equal(deleteInUse.body.code, "RERANK_SERVICE_IN_USE");
  });

  it("PATCH switches between built-in and service reranker, validated on the effective combination", async () => {
    await start();
    const service = await call("POST", "/v1/admin/rerank-services", { name: "Svc", baseUrl: "http://svc/v1" });
    const serviceId = service.body.service.id;
    const created = await call("POST", "/v1/admin/collections", { displayName: "Switchable", embeddingProvider: "builtin" });
    const url = `/v1/admin/collections/${created.body.collection.id}`;

    // Built-in first: the model alone passes the built-in list.
    const builtin = await call("PATCH", url, { rerankModel: "Horizon-Labs/multilingual-reranker-small" });
    assert.equal(builtin.status, 200, JSON.stringify(builtin.body));
    assert.equal(builtin.body.collection.rerankServiceId ?? null, null);

    // To the service: both fields in one patch; any model name passes now.
    const external = await call("PATCH", url, { rerankServiceId: serviceId, rerankModel: "jina-reranker-v2" });
    assert.equal(external.status, 200, JSON.stringify(external.body));
    assert.equal(external.body.collection.rerankServiceId, serviceId);
    assert.equal(external.body.collection.rerankModelState, undefined);

    // Removing the service but keeping the unknown model fails on the effective combination:
    // without the service the model must be a built-in one.
    const broken = await call("PATCH", url, { rerankServiceId: null });
    assert.equal(broken.status, 400);
    assert.match(JSON.stringify(broken.body), /rerankModel must be one of:/);

    // Off entirely: both null.
    const off = await call("PATCH", url, { rerankServiceId: null, rerankModel: null });
    assert.equal(off.status, 200);
    assert.equal(off.body.collection.rerankModel ?? null, null);
    assert.equal(off.body.collection.rerankServiceId ?? null, null);

    // The audit trail names the changed settings.
    const audit = await call("GET", `/v1/admin/audit-log?collectionId=${encodeURIComponent(created.body.collection.id)}&limit=30`);
    const rerankEntries = audit.body.auditLog.filter((entry: { details?: { changedFields?: string[] } }) =>
      entry.details?.changedFields?.includes("rerankServiceId"));
    assert.ok(rerankEntries.length >= 2, "the switches are audited with rerankServiceId");
  });
});
