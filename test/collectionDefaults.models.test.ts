import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import { openTestAdminAuth } from "./helpers/testAdminAuth.js";
import { addTestEmbeddingService } from "./helpers/chatChoice.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/index.js";
import { config, type ResolvedConfig } from "../src/config.js";
import {
  buildCreateCollectionInput,
  creationEmbeddingDefault,
  describeCreationModelDefaults,
} from "../src/http/collectionValidation.js";
import type { ServiceConnection } from "../src/collections/types.js";
import { formatServiceEmbeddingDefault } from "../src/embeddings/defaultEmbeddingSetting.js";

/**
 * The server-wide defaults for the embedding and the reranker of a NEW collection (the settings
 * defaultEmbeddingModel / defaultRerankModel, New collections): inherited when the creation input does not choose,
 * never overriding an explicit choice — and a creation relying on a default whose target is gone is REFUSED
 * (422, naming the missing default and where to change it), never silently fallen back. The embedding default may
 * be an in-server model or an embedding service with a model (service:<id>:<model>).
 */
function runtimeConfigWith(defaults: { embedding?: string; reranker?: string }): ResolvedConfig {
  const runtimeConfig = structuredClone(config);
  runtimeConfig.collectionDefaults.defaultEmbeddingModel = defaults.embedding ?? "";
  runtimeConfig.collectionDefaults.defaultRerankModel = defaults.reranker ?? "";
  return runtimeConfig;
}

const BUILTIN_MODEL = "onnx-community/embeddinggemma-2-ONNX";
const RERANKER = "Horizon-Labs/multilingual-reranker-small";

function fakeService(id: string, displayName = "Office Ollama"): ServiceConnection {
  return {
    id,
    tenantId: "t",
    displayName,
    baseUrl: "http://ollama:11434/v1",
    maxParallelRequests: 4,
    createdBy: "u",
    createdAt: "t",
    updatedAt: "t",
  };
}

function registryWith(services: ServiceConnection[]) {
  return {
    getEmbeddingService: async (_context: never, serviceId: string) =>
      services.find((service) => service.id === serviceId) ?? null,
  };
}

const CONTEXT = { tenantId: "t" } as never;

describe("creation-time reranker default (buildCreateCollectionInput)", () => {
  it("no default configured: exactly the legacy behaviour (built-in embedding, no reranker)", () => {
    const input = buildCreateCollectionInput({ displayName: "c" }, runtimeConfigWith({}));
    assert.equal(input.embeddingModel, BUILTIN_MODEL);
    assert.equal(input.embeddingProvider, "builtin");
    assert.equal(input.rerankModel, undefined);
  });

  it("a configured reranker is inherited when the input does not choose one", () => {
    const input = buildCreateCollectionInput({ displayName: "c" }, runtimeConfigWith({ reranker: RERANKER }));
    assert.equal(input.rerankModel, RERANKER);
  });

  it("an explicit choice always wins: null stays off, a model stays the model", () => {
    const runtimeConfig = runtimeConfigWith({ reranker: RERANKER });
    assert.equal(buildCreateCollectionInput({ displayName: "c", rerankModel: null }, runtimeConfig).rerankModel, null);
    assert.equal(buildCreateCollectionInput({ displayName: "c", rerankModel: RERANKER }, runtimeConfig).rerankModel, RERANKER);
  });

  it("a configured reranker whose model is gone REFUSES the creation (422), never falls back", () => {
    assert.throws(
      () => buildCreateCollectionInput({ displayName: "c" }, runtimeConfigWith({ reranker: "removed/reranker" })),
      (error: any) => {
        assert.equal(error.statusCode, 422);
        assert.equal(error.code, "DEFAULT_RERANK_MODEL_MISSING");
        assert.match(error.message, /removed\/reranker/);
        assert.match(error.message, /New collections/);
        return true;
      },
    );
  });

  it("an explicit reranker bypasses a broken default: null creates fine", () => {
    const input = buildCreateCollectionInput(
      { displayName: "c", rerankModel: null },
      runtimeConfigWith({ reranker: "removed/reranker" }),
    );
    assert.equal(input.rerankModel, null);
  });
});

describe("creation-time embedding default (creationEmbeddingDefault)", () => {
  it("no default configured: null — the legacy resolution applies", async () => {
    assert.equal(await creationEmbeddingDefault({}, runtimeConfigWith({}), {}), null);
  });

  it("a request naming its own embedding bypasses the default — any one of the three fields", async () => {
    const runtimeConfig = runtimeConfigWith({ embedding: BUILTIN_MODEL });
    assert.equal(await creationEmbeddingDefault({ embeddingProvider: "builtin" }, runtimeConfig, {}), null);
    assert.equal(await creationEmbeddingDefault({ embeddingModel: BUILTIN_MODEL }, runtimeConfig, {}), null);
    assert.equal(await creationEmbeddingDefault({ embeddingServiceId: "svc" }, runtimeConfig, {}), null);
  });

  it("an in-server model default resolves to the builtin provider with that model", async () => {
    const resolved = await creationEmbeddingDefault({}, runtimeConfigWith({ embedding: BUILTIN_MODEL }), {});
    assert.deepEqual(resolved, { provider: "builtin", model: BUILTIN_MODEL });
  });

  it("a configured model that is gone REFUSES the creation (422), naming the model and where to change it", async () => {
    await assert.rejects(
      () => creationEmbeddingDefault({}, runtimeConfigWith({ embedding: "removed/model" }), {}),
      (error: any) => {
        assert.equal(error.statusCode, 422);
        assert.equal(error.code, "DEFAULT_EMBEDDING_MODEL_MISSING");
        assert.match(error.message, /removed\/model/);
        assert.match(error.message, /New collections/);
        return true;
      },
    );
  });

  it("a malformed setting value refuses the creation as well", async () => {
    await assert.rejects(
      () => creationEmbeddingDefault({}, runtimeConfigWith({ embedding: "service:no-model-part" }), {}),
      (error: any) => error.code === "DEFAULT_EMBEDDING_MODEL_MISSING",
    );
  });

  it("a service + model default resolves to the openai-compatible triple", async () => {
    const service = fakeService("ollama-office-a1b2c3");
    const runtimeConfig = runtimeConfigWith({
      embedding: formatServiceEmbeddingDefault(service.id, "bge-m3"),
    });
    const resolved = await creationEmbeddingDefault({}, runtimeConfig, {
      registry: registryWith([service]) as never,
      context: CONTEXT,
    });
    assert.deepEqual(resolved, {
      provider: "openai-compatible",
      model: "bge-m3",
      serviceId: "ollama-office-a1b2c3",
    });
  });

  it("a service default whose service is gone REFUSES the creation (422), naming the service", async () => {
    const runtimeConfig = runtimeConfigWith({
      embedding: formatServiceEmbeddingDefault("deleted-service-x1y2z3", "bge-m3"),
    });
    await assert.rejects(
      () => creationEmbeddingDefault({}, runtimeConfig, { registry: registryWith([]) as never, context: CONTEXT }),
      (error: any) => {
        assert.equal(error.statusCode, 422);
        assert.equal(error.code, "DEFAULT_EMBEDDING_SERVICE_MISSING");
        assert.match(error.message, /deleted-service-x1y2z3/);
        assert.match(error.message, /New collections/);
        return true;
      },
    );
  });
});

describe("creation model defaults for clients (describeCreationModelDefaults)", () => {
  it("no default configured: the built-in embedding, no reranker, no missing notes", async () => {
    const description = await describeCreationModelDefaults(runtimeConfigWith({}), {});
    assert.equal(description.embeddingProvider, "builtin");
    assert.equal(description.embeddingModel, BUILTIN_MODEL);
    assert.equal(description.rerankModel, "");
    assert.equal(description.embeddingDefaultMissing, undefined);
    assert.equal(description.rerankDefaultMissing, undefined);
  });

  it("a service pair default describes the triple with the service's name", async () => {
    const service = fakeService("ollama-office-a1b2c3");
    const description = await describeCreationModelDefaults(
      runtimeConfigWith({ embedding: formatServiceEmbeddingDefault(service.id, "bge-m3") }),
      { registry: registryWith([service]) as never, context: CONTEXT },
    );
    assert.equal(description.embeddingProvider, "openai-compatible");
    assert.equal(description.embeddingModel, "bge-m3");
    assert.equal(description.embeddingServiceId, service.id);
    assert.equal(description.embeddingServiceName, "Office Ollama");
    assert.equal(description.embeddingDefaultMissing, undefined);
  });

  it("missing targets come with a missing note, so a client can warn before the creation is refused", async () => {
    const description = await describeCreationModelDefaults(
      runtimeConfigWith({ embedding: "removed/model", reranker: "removed/reranker" }),
      {},
    );
    assert.match(description.embeddingDefaultMissing ?? "", /removed\/model/);
    assert.equal(description.rerankModel, "removed/reranker");
    assert.match(description.rerankDefaultMissing ?? "", /removed\/reranker/);
  });

  it("a missing service is a missing note, not an exception", async () => {
    const description = await describeCreationModelDefaults(
      runtimeConfigWith({ embedding: formatServiceEmbeddingDefault("gone-service-a1b2c3", "bge-m3") }),
      { registry: registryWith([]) as never, context: CONTEXT },
    );
    assert.equal(description.embeddingProvider, "openai-compatible");
    assert.equal(description.embeddingServiceId, "gone-service-a1b2c3");
    assert.match(description.embeddingDefaultMissing ?? "", /gone-service-a1b2c3/);
  });
});


/**
 * The same refusals end to end through POST /v1/admin/collections (and what the validate route predicts):
 * the refusal names the missing default, nothing is created, and a request naming its own embedding is
 * not affected. The embedding preflight is stubbed; every other check is the real one.
 */
describe("creation-time model defaults through the admin API", () => {
  const stubEmbeddingTarget = async () => ({
    provider: "builtin" as const,
    model: DEFAULT_BUILTIN_EMBEDDING_MODEL,
    configured: true,
    supported: true,
    downloaded: true,
    approxDownloadMb: 0,
    ok: true,
    latencyMs: 0,
    reachable: true,
    authOk: true,
    modelListed: true,
  });

  let server: Server | undefined;
  let registry: SqliteRegistry | undefined;
  let baseUrl = "";
  let liveConfig: ResolvedConfig;

  afterEach(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    registry?.close?.();
    registry = undefined;
  });

  async function start(defaults: { embedding?: string; reranker?: string }) {
    registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    liveConfig = structuredClone(config);
    liveConfig.collectionDefaults.defaultEmbeddingModel = defaults.embedding ?? "";
    liveConfig.collectionDefaults.defaultRerankModel = defaults.reranker ?? "";
    const app = createApp({
      runtimeConfig: liveConfig,
      registry,
      adminAuth: openTestAdminAuth(),
      jobRunner: { start: () => {}, abort: async () => {}, drain: async () => {}, shutdown: async () => {} } as never,
      healthChecks: { checkEmbeddingTarget: stubEmbeddingTarget } as never,
      logEvent: () => {},
    });
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  }

  async function post(path: string, body: unknown) {
    const response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  it("a creation relying on a missing embedding default is refused: 422 naming the default, nothing created", async () => {
    await start({ embedding: "removed/model" });
    const refused = await post("/v1/admin/collections", { displayName: "c" });
    assert.equal(refused.status, 422);
    assert.equal(refused.body.code, "DEFAULT_EMBEDDING_MODEL_MISSING");
    assert.match(refused.body.message, /removed\/model/);
    assert.match(refused.body.message, /New collections/);
    assert.equal(await registry!.countAllCollections(), 0);
    // The validate route predicts the same refusal.
    const validation = await post("/v1/admin/collections/validate", { displayName: "c" });
    assert.equal(validation.status, 422);
    assert.equal(validation.body.code, "DEFAULT_EMBEDDING_MODEL_MISSING");
  });

  it("a creation relying on a missing reranker default is refused with its own code", async () => {
    await start({ reranker: "removed/reranker" });
    const refused = await post("/v1/admin/collections", { displayName: "c" });
    assert.equal(refused.status, 422);
    assert.equal(refused.body.code, "DEFAULT_RERANK_MODEL_MISSING");
    assert.equal(await registry!.countAllCollections(), 0);
  });

  it("a request naming its own embedding creates fine however broken the defaults are", async () => {
    await start({ embedding: "removed/model", reranker: "removed/reranker" });
    const created = await post("/v1/admin/collections", {
      displayName: "c",
      embeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL,
      rerankModel: null,
    });
    assert.equal(created.status, 201);
    assert.equal(await registry!.countAllCollections(), 1);
  });

  it("a service + model default creates an openai-compatible collection with the pair", async () => {
    await start({});
    const service = await addTestEmbeddingService(registry!, { displayName: "Office Ollama" });
    liveConfig.collectionDefaults.defaultEmbeddingModel = formatServiceEmbeddingDefault(service.id, "bge-m3");
    const created = await post("/v1/admin/collections", { displayName: "c" });
    assert.equal(created.status, 201);
    assert.equal(created.body.collection.embeddingServiceId, service.id);
    const stored = await registry!.getVisibleCollection(
      { tenantId: "default", userId: "test", requestId: "t" } as never,
      created.body.collection.id,
    );
    assert.equal(stored?.embeddingProvider, "openai-compatible");
    assert.equal(stored?.embeddingModel, "bge-m3");
    assert.equal(stored?.embeddingServiceId, service.id);
  });

  it("an in-server model default creates a builtin collection with that model", async () => {
    await start({ embedding: DEFAULT_BUILTIN_EMBEDDING_MODEL, reranker: RERANKER });
    const created = await post("/v1/admin/collections", { displayName: "c" });
    assert.equal(created.status, 201);
    const stored = await registry!.getVisibleCollection(
      { tenantId: "default", userId: "test", requestId: "t" } as never,
      created.body.collection.id,
    );
    assert.equal(stored?.embeddingModel, DEFAULT_BUILTIN_EMBEDDING_MODEL);
    assert.equal(stored?.rerankModel, RERANKER);
  });
});
