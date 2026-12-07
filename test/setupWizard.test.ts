import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { Request } from "express";
import { hashPassword } from "../src/admin/passwordHash.js";
import { createApp } from "../src/app.js";
import {
  getSetupWizardState,
  installedVectorStores,
  resolveCollectionDefaults,
} from "../src/collections/defaults.js";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import { SETUP_WIZARD_STATE_KEY, type RequestContext } from "../src/collections/types.js";
import { config, type ResolvedConfig } from "../src/config.js";
import { EMBEDDING_CATALOG_PATH } from "../src/embeddings/catalog.js";
import type { EmbeddingModelCatalog, EmbeddingTarget, EmbeddingTargetStatus } from "../src/embeddings/index.js";
import { installedEmbeddingDefault } from "../src/embeddings/installed.js";
import { BUILTIN_EMBEDDING_MODELS, DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";
import { findServiceByBaseUrl, listOllamaModels, ollamaEndpoints, ollamaModelKey } from "../src/embeddings/ollama.js";
import { createAdminAuthService } from "../src/http/adminAuth.js";
import type { IndexJobRunner } from "../src/indexing/jobRunner.js";
import { getHttpOperationTarget, type OperationalLogEvent } from "../src/observability/logger.js";
import { clearProviderStatusCache } from "../src/providers/openaiCompatible.js";
import { SAMPLE_COLLECTION_NAME } from "../src/samples/sampleCollection.js";
import { shouldCreateSampleAtStartup, startServer } from "../src/server.js";
import type { VectorStore, VectorStoreResolver } from "../src/vectorstores/types.js";
import { loginAs, seedAdminUsers } from "./helpers/authSession.js";

const SETUP_CODE = "ABCD-EFGH-JKMN-PQRS-TUVW";
const context: RequestContext = { tenantId: "default", userId: "owner", requestId: "req-wizard" };
const silentLog = { log: () => {}, error: () => {} };
const SHIPPED_CATALOG = fileURLToPath(new URL(`../${EMBEDDING_CATALOG_PATH}`, import.meta.url));

/**
 * A fake Ollama: GET /api/tags and GET /v1/models list `models` (push a name to "pull" it); `tags: false` leaves
 * only the OpenAI-compatible listing.
 */
async function fakeOllama(models: string[], options: { tags?: boolean } = {}) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const send = (body: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/api/tags" && options.tags !== false) send({ models: models.map((name) => ({ name, model: name })) });
    else if (req.url === "/v1/models") send({ object: "list", data: models.map((id) => ({ id, object: "model" })) });
    else res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    models,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

function recordingRunner(started: string[]): IndexJobRunner {
  return {
    start: (jobId: string) => { started.push(jobId); },
    abort: () => false,
    drain: async () => {},
    shutdown: async () => {},
  } as unknown as IndexJobRunner;
}

/** Every embedding works (free checks only; nothing is downloaded or embedded in these tests). */
const availableEmbedding = async (_config: ResolvedConfig, target: EmbeddingTarget): Promise<EmbeddingTargetStatus> => ({
  provider: target.provider,
  model: target.model,
  configured: true,
  supported: true,
  reachable: true,
  authOk: true,
  modelListed: true,
  ok: true,
  latencyMs: 0,
});

/** Every embedding service lists two models. */
const listModels = async (
  _config: ResolvedConfig,
  options: { services?: Array<{ connection: { serviceId: string }; name: string }> } = {},
): Promise<EmbeddingModelCatalog> => ({
  default: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL },
  providers: { builtin: { models: [DEFAULT_BUILTIN_EMBEDDING_MODEL], addedModels: [], cacheDir: "models" } },
  embeddingServices: (options.services ?? []).map((service) => ({
    id: service.connection.serviceId,
    name: service.name,
    reachable: true,
    authOk: true,
    models: ["bge-m3", "nomic-embed-text"],
  })),
});

/** Two installed stores; pgvector does not answer. */
function twoStores(): VectorStoreResolver {
  const store = (id: "chroma" | "pgvector", ping: VectorStore["ping"]) => ({ id, kind: id, ping }) as unknown as VectorStore;
  const stores = [
    store("chroma", async () => ({ latencyMs: 3, version: "1.5.9" })),
    store("pgvector", async () => { throw new Error("connection refused"); }),
  ];
  return {
    list: () => stores,
    get: (id: string) => {
      const found = stores.find((entry) => entry.id === id);
      if (!found) throw new Error(`not installed: ${id}`);
      return found;
    },
  };
}

describe("defaults for new collections and the setup wizard state in the registry", () => {
  it("is pending only for the first admin created through setup, stored in the same step", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    try {
      assert.equal(await registry.getServerState(SETUP_WIZARD_STATE_KEY), null);
      const passwordHash = await hashPassword("owner-password-1", { cost: 1024 });
      assert.ok(await registry.createFirstAdminUser({ username: "owner", passwordHash, tenantId: "default" }));
      assert.equal((await registry.getServerState(SETUP_WIZARD_STATE_KEY))?.value, "pending");
      assert.equal(await getSetupWizardState(registry), "pending");
      // A second setup creates nobody and changes nothing.
      assert.equal(await registry.createFirstAdminUser({ username: "other", passwordHash, tenantId: "default" }), null);

      // From "pending" to "done" once: the second attempt finds no "pending" any more.
      assert.equal(await registry.setServerState(SETUP_WIZARD_STATE_KEY, "done", "owner", "pending"), true);
      assert.equal(await registry.setServerState(SETUP_WIZARD_STATE_KEY, "done", "someone", "pending"), false);
      const entry = await registry.getServerState(SETUP_WIZARD_STATE_KEY);
      assert.deepEqual([entry?.value, entry?.updatedBy], ["done", "owner"]);
      assert.equal(await getSetupWizardState(registry), "done");
    } finally {
      registry.close?.();
    }
  });

  it("starts no wizard for admins added any other way (seeded users, registries of older releases)", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    try {
      await seedAdminUsers(registry, [{ username: "admin", role: "admin" }]);
      assert.equal(await registry.getServerState(SETUP_WIZARD_STATE_KEY), null);
      assert.equal(await getSetupWizardState(registry), null);
    } finally {
      registry.close?.();
    }
  });

  it("stores the defaults per tenant, else falls back to the built-in model and the first installed store", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    try {
      const chromaOnly = installedVectorStores();
      assert.deepEqual(chromaOnly, [{ id: "chroma", kind: "chroma", label: "Chroma" }]);
      assert.deepEqual(await resolveCollectionDefaults(registry, context, chromaOnly), {
        vectorStoreId: "chroma",
        embedding: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL, serviceId: null },
        rerankModel: null,
        source: "fallback",
        updatedBy: null,
        updatedAt: null,
      });

      // The service id only goes with openai-compatible.
      const saved = await registry.setCollectionDefaults(context, {
        vectorStoreId: "pgvector",
        embeddingProvider: "builtin",
        embeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL,
        embeddingServiceId: "svc-ignored",
        rerankModel: null,
      });
      assert.deepEqual([saved.vectorStoreId, saved.embeddingServiceId, saved.updatedBy], ["pgvector", null, "owner"]);

      // A store that is not installed (any more) gives way to the first installed one; installed, it is kept.
      assert.equal((await resolveCollectionDefaults(registry, context, chromaOnly)).vectorStoreId, "chroma");
      const both = installedVectorStores(twoStores());
      assert.deepEqual(both.map((store) => [store.id, store.label]), [["chroma", "Chroma"], ["pgvector", "pgvector (PostgreSQL)"]]);
      const resolved = await resolveCollectionDefaults(registry, context, both);
      assert.deepEqual([resolved.vectorStoreId, resolved.source], ["pgvector", "stored"]);

      // Other tenants keep the fallbacks.
      const other = await resolveCollectionDefaults(registry, { ...context, tenantId: "tenant-b" }, both);
      assert.deepEqual([other.vectorStoreId, other.source], ["chroma", "fallback"]);
    } finally {
      registry.close?.();
    }
  });
});

describe("startup and the setup wizard", () => {
  it("creates the sample at startup only for installs without a pending first admin or wizard", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    try {
      const setup = (required: boolean) => ({ isRequired: async () => required });
      // A new install: the first admin and then the wizard come first (the wizard creates the sample).
      assert.equal(await shouldCreateSampleAtStartup(registry, setup(true)), false);
      const passwordHash = await hashPassword("owner-password-1", { cost: 1024 });
      await registry.createFirstAdminUser({ username: "owner", passwordHash, tenantId: "default" });
      assert.equal(await shouldCreateSampleAtStartup(registry, setup(false)), false, "pending wizard");
      await registry.setServerState(SETUP_WIZARD_STATE_KEY, "done", "owner", "pending");
      assert.equal(await shouldCreateSampleAtStartup(registry, setup(false)), false, "the wizard decided");

      // An install from before the wizard (an admin, no wizard state) keeps the old first start.
      const older = createSqliteCollectionRegistry({ dbPath: ":memory:" });
      await seedAdminUsers(older, [{ username: "admin", role: "admin" }]);
      assert.equal(await shouldCreateSampleAtStartup(older, setup(false)), true);
      older.close?.();
    } finally {
      registry.close?.();
    }
  });

  it("does not start the sample collection while the first admin is still to be created", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    const calls: unknown[] = [];
    const started = await startServer({
      registry,
      jobRunner: recordingRunner([]),
      runtimeConfig: { ...config, port: 0 },
      log: silentLog,
      logEvent: () => {},
      startupMaintenance: async () => {},
      startupSampleCollection: async (input) => { calls.push(input); },
      staleJobCheckIntervalMs: 0,
    });
    try {
      await started.startupMaintenancePromise;
      assert.equal(calls.length, 0);
    } finally {
      started.stopBackgroundChecks();
      started.server.closeAllConnections?.();
      await new Promise<void>((resolve) => started.server.close(() => resolve()));
      registry.close?.();
    }
  });
});

/** Puts the built-in model's files into a model cache: it then counts as downloaded. */
async function installBuiltinModel(cacheDir: string) {
  const spec = BUILTIN_EMBEDDING_MODELS[DEFAULT_BUILTIN_EMBEDDING_MODEL]!;
  for (const file of spec.requiredFiles) {
    const target = path.join(cacheDir, ...spec.id.split("/"), file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, "");
  }
}

describe("the embedding of new collections while no default is chosen", () => {
  it("is a model that is on the machine already, and the built-in one to download only when nothing is installed", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "rag-installed-"));
    const ollama = await fakeOllama(["llama3.2:latest"]);
    const down = await fakeOllama(["bge-m3:latest"]);
    await down.close();
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    try {
      await mkdir(path.join(root, "catalog"));
      await copyFile(SHIPPED_CATALOG, path.join(root, EMBEDDING_CATALOG_PATH));
      const cacheDir = path.join(root, "models");
      const services: Array<{ id: string; baseUrl: string }> = [];
      const fallback = (ollamaUrl: string | null = `${ollama.url}/v1`) => installedEmbeddingDefault({
        runtimeConfig: { ...config, projectRoot: root, ollamaUrl, embedding: { ...config.embedding, cacheDir } },
        listServices: async () => services,
      });
      const builtin = { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL, serviceId: null };

      // Nothing installed (Ollama has no embedding model of the catalog, or does not answer): the built-in model.
      assert.deepEqual(await fallback(), builtin);
      assert.deepEqual(await fallback(`${down.url}/v1`), builtin);
      // A pulled model comes before a built-in model that would have to be downloaded: the catalog's first one.
      ollama.models.push("nomic-embed-text:latest", "bge-m3:latest");
      assert.deepEqual(await fallback(), { provider: "openai-compatible", model: "bge-m3", serviceId: null });
      services.push({ id: "svc-ollama", baseUrl: `${ollama.url}/v1/` });
      assert.deepEqual(await fallback(), { provider: "openai-compatible", model: "bge-m3", serviceId: "svc-ollama" });
      assert.deepEqual(await fallback(null), builtin, "no RAG_OLLAMA_URL");

      // resolveCollectionDefaults asks for it while nothing is stored, and never for a stored choice.
      const stores = installedVectorStores();
      const unset = await resolveCollectionDefaults(registry, context, stores, () => fallback());
      assert.deepEqual([unset.source, unset.embedding], ["fallback", { provider: "openai-compatible", model: "bge-m3", serviceId: "svc-ollama" }]);
      await registry.setCollectionDefaults(context, {
        vectorStoreId: "chroma",
        embeddingProvider: "builtin",
        embeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL,
        embeddingServiceId: null,
        rerankModel: null,
      });
      const stored = await resolveCollectionDefaults(registry, context, stores, async () => { throw new Error("not asked"); });
      assert.deepEqual([stored.source, stored.embedding], ["stored", builtin]);

      // Downloaded, the built-in model is the default again; Ollama is not even asked.
      await installBuiltinModel(cacheDir);
      const asked = ollama.requests.length;
      assert.deepEqual(await fallback(), builtin);
      assert.equal(ollama.requests.length, asked);
    } finally {
      registry.close?.();
      await ollama.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("the Ollama of RAG_OLLAMA_URL", () => {
  it("is asked with and without /v1 and a trailing slash, through /api/tags or else /v1/models", async () => {
    assert.deepEqual(
      ["http://ollama:11434/v1", "http://ollama:11434/v1/", "http://ollama:11434", "HTTP://Ollama:11434//"].map(ollamaEndpoints),
      Array(4).fill({ rootUrl: "http://ollama:11434", baseUrl: "http://ollama:11434/v1" }),
    );
    assert.deepEqual(ollamaEndpoints("http://user:secret@host.docker.internal:11434/v1?x=1").baseUrl, "http://host.docker.internal:11434/v1");
    assert.deepEqual(["bge-m3:latest", "BGE-M3", "qwen3-embedding:0.6b"].map(ollamaModelKey), ["bge-m3", "bge-m3", "qwen3-embedding:0.6b"]);
    const services = [{ id: "a", baseUrl: "http://ollama:11434" }, { id: "b", baseUrl: "http://OLLAMA:11434/v1/" }];
    assert.equal(findServiceByBaseUrl(services, "http://ollama:11434/v1")?.id, "b");
    assert.equal(findServiceByBaseUrl(services, "http://other:11434/v1"), null);

    const native = await fakeOllama(["bge-m3:latest", "llama3.2:latest"]);
    const openaiOnly = await fakeOllama(["nomic-embed-text:latest"], { tags: false });
    try {
      for (const url of [native.url, `${native.url}/`, `${native.url}/v1`, `${native.url}/v1/`]) {
        const listed = await listOllamaModels(url, { timeoutMs: 2000 });
        assert.deepEqual([listed.reachable, listed.models], [true, ["bge-m3:latest", "llama3.2:latest"]], url);
      }
      assert.deepEqual(native.requests, Array(4).fill("GET /api/tags"));

      const listed = await listOllamaModels(`${openaiOnly.url}/v1`, { timeoutMs: 2000 });
      assert.deepEqual([listed.reachable, listed.models], [true, ["nomic-embed-text:latest"]]);
      assert.deepEqual(openaiOnly.requests, ["GET /api/tags", "GET /v1/models"]);
    } finally {
      await native.close();
      await openaiOnly.close();
    }
    // Nothing listens there any more: reported, never thrown.
    const down = await listOllamaModels(`${native.url}/v1`, { timeoutMs: 2000 });
    assert.deepEqual([down.reachable, down.models], [false, []]);
    assert.match(down.error ?? "", /ECONNREFUSED|fetch failed/);
  });
});

describe("setup wizard and collection defaults over HTTP", () => {
  let server: Server | undefined;
  let registry: SqliteRegistry | undefined;
  let projectRoot: string | undefined;
  let baseUrl = "";
  let started: string[] = [];
  let ollamas: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    await Promise.all(ollamas.map((ollama) => ollama.close()));
    ollamas = [];
    clearProviderStatusCache();
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    registry?.close?.();
    registry = undefined;
    if (projectRoot) await rm(projectRoot, { recursive: true, force: true });
    projectRoot = undefined;
  });

  /**
   * `ollamaUrl`: RAG_OLLAMA_URL (the shipped model catalog is then in the project root, as in the image). The model
   * cache is an empty folder of the test: the built-in model is not downloaded until installBuiltinModel.
   */
  async function start(options: {
    vectorStores?: VectorStoreResolver;
    ollamaUrl?: string;
    /** The real free GET /models check instead of "every embedding works". */
    realEmbeddingCheck?: boolean;
    logEvent?: (event: OperationalLogEvent) => void;
  } = {}) {
    projectRoot = await mkdtemp(path.join(os.tmpdir(), "rag-wizard-"));
    await mkdir(path.join(projectRoot, "data", "sample"), { recursive: true });
    await writeFile(path.join(projectRoot, "data", "sample", "doc.md"), "# Sample\nHello.");
    if (options.ollamaUrl) {
      await mkdir(path.join(projectRoot, "catalog"));
      await copyFile(SHIPPED_CATALOG, path.join(projectRoot, EMBEDDING_CATALOG_PATH));
    }
    registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    started = [];
    const runtimeConfig: ResolvedConfig = {
      ...config,
      requireAccessKey: false,
      ollamaUrl: options.ollamaUrl ?? null,
      projectRoot,
      uploadsDir: path.join(projectRoot, "data", "collections"),
      sampleCollectionEnabled: true,
      embedding: { ...config.embedding, cacheDir: path.join(projectRoot, "models") },
    };
    const app = createApp({
      runtimeConfig,
      registry,
      adminAuth: createAdminAuthService({ users: registry, setupCode: SETUP_CODE }),
      jobRunner: recordingRunner(started),
      logEvent: options.logEvent ?? (() => {}),
      vectorStores: options.vectorStores,
      healthChecks: {
        checkEmbeddingTarget: options.realEmbeddingCheck ? undefined : availableEmbedding,
        listEmbeddingModels: listModels,
        checkChromaHealth: async () => ({ ok: true, latencyMs: 2 }),
      },
    });
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    return registry;
  }

  async function call(method: string, urlPath: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text.startsWith("{") ? JSON.parse(text) : text };
  }

  async function mutate(cookie: string, method: string, urlPath: string, body?: unknown) {
    const token = (await call("POST", "/v1/admin/auth/action-token", { method, path: urlPath }, { cookie })).body.actionToken;
    return call(method, urlPath, body, { cookie, "x-admin-action-token": token ?? "" });
  }

  async function startOllama(models: string[]) {
    const ollama = await fakeOllama(models);
    ollamas.push(ollama);
    return ollama;
  }

  const ollamaChoice = (model: string) => ({ provider: "openai-compatible", model, serviceId: null, source: "ollama" });

  /** The first admin, through the setup page; returns its session cookie. */
  async function setupFirstAdmin(): Promise<string> {
    const done = await call("POST", "/v1/admin/setup", { setupCode: SETUP_CODE, username: "owner", password: "owner-password-1" });
    assert.equal(done.status, 201, JSON.stringify(done.body));
    return (done.headers.get("set-cookie") ?? "").split(";")[0];
  }

  it("asks once after the first admin, saves the choice and creates the sample collection with it", async () => {
    const reg = await start();
    assert.deepEqual((await call("GET", "/v1/admin/setup")).body, { required: true });
    const owner = await setupFirstAdmin();
    // The setup page's answer keeps its shape; the wizard has its own route.
    assert.deepEqual((await call("GET", "/v1/admin/setup")).body, { required: false });
    const service = await reg.createEmbeddingService(context, { displayName: "Ollama", baseUrl: "http://ollama:11434/v1" });

    const wizard = await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner });
    assert.equal(wizard.status, 200, JSON.stringify(wizard.body));
    assert.equal(wizard.body.required, true);
    // Every database that can be installed, the installed one with its state.
    assert.deepEqual(
      wizard.body.vectorStores.map((store: any) => [store.id, store.installed, store.reachable, store.latencyMs]),
      [["chroma", true, true, 2], ...["qdrant", "pgvector", "weaviate", "milvus", "lancedb"].map((id) => [id, false, undefined, undefined])],
    );
    const builtin = wizard.body.embeddingModels.find((model: any) => model.provider === "builtin");
    assert.equal(builtin.model, DEFAULT_BUILTIN_EMBEDDING_MODEL);
    assert.equal(typeof builtin.downloaded, "boolean");
    assert.ok(builtin.approxDownloadMb > 0);
    assert.ok(wizard.body.embeddingModels.some((model: any) => model.serviceId === service.id && model.model === "bge-m3"));
    assert.deepEqual(wizard.body.embeddingServices.map((entry: any) => [entry.id, entry.reachable, entry.modelCount]), [[service.id, true, 2]]);
    assert.equal(wizard.body.defaults.source, "fallback");
    assert.deepEqual(wizard.body.sample, { name: SAMPLE_COLLECTION_NAME, willCreate: true });
    // No RAG_OLLAMA_URL: an Ollama choice has no address to go to until one is installed. (This project root has no
    // catalog: its Ollama models are missing, the page works.)
    const { hostAvailable, note, ...ollama } = wizard.body.ollama;
    assert.deepEqual(ollama, { configured: false, reachable: false, where: null, baseUrl: null, serviceId: null, imageDownloadMb: null });
    assert.equal(typeof hostAvailable, "boolean");
    assert.match(note, /catalog could not be read/);
    assert.deepEqual([wizard.body.installer.available, wizard.body.current], [false, null]);
    const noOllama = await mutate(owner, "POST", "/v1/admin/setup-wizard", { vectorStoreId: "chroma", embedding: ollamaChoice("bge-m3") });
    assert.deepEqual([noOllama.status, noOllama.body.code], [422, "EMBEDDING_PROVIDER_NOT_CONFIGURED"]);
    const builtinFromOllama = await mutate(owner, "POST", "/v1/admin/setup-wizard", {
      vectorStoreId: "chroma",
      embedding: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL, source: "ollama" },
    });
    assert.equal(builtinFromOllama.status, 400);

    const notInstalled = await mutate(owner, "POST", "/v1/admin/setup-wizard", {
      vectorStoreId: "qdrant",
      embedding: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL },
    });
    assert.equal(notInstalled.status, 422);
    assert.equal(notInstalled.body.code, "VECTOR_STORE_NOT_INSTALLED");
    assert.deepEqual(notInstalled.body.details.installed, ["chroma"]);
    const unknownField = await mutate(owner, "POST", "/v1/admin/setup-wizard", {
      vectorStoreId: "chroma",
      embedding: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL },
      sourcePath: "/etc",
    });
    assert.equal(unknownField.status, 400);
    assert.equal((await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner })).body.required, true, "still pending");

    const done = await mutate(owner, "POST", "/v1/admin/setup-wizard", {
      vectorStoreId: "chroma",
      embedding: { provider: "openai-compatible", model: "bge-m3", serviceId: service.id },
    });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.required, false);
    assert.deepEqual(done.body.defaults.embedding, { provider: "openai-compatible", model: "bge-m3", serviceId: service.id });
    assert.deepEqual([done.body.defaults.vectorStoreId, done.body.defaults.source, done.body.defaults.updatedBy], ["chroma", "stored", "owner"]);
    assert.equal(done.body.sample.status, "created-and-indexing");

    // The sample collection uses the chosen embedding, and its first index job was started.
    const collections = await reg.listVisibleCollections(context);
    assert.equal(collections.length, 1);
    assert.equal(collections[0].displayName, SAMPLE_COLLECTION_NAME);
    assert.deepEqual(
      [collections[0].embeddingProvider, collections[0].embeddingModel, collections[0].embeddingServiceId],
      ["openai-compatible", "bge-m3", service.id],
    );
    assert.deepEqual(started, [done.body.sample.jobId]);

    // Once: the wizard is no longer required and cannot run again.
    assert.equal((await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner })).body.required, false);
    const again = await mutate(owner, "POST", "/v1/admin/setup-wizard", {
      vectorStoreId: "chroma",
      embedding: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL },
    });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "SETUP_DONE");
    assert.equal(getHttpOperationTarget({ method: "POST", path: "/v1/admin/setup-wizard" } as Request)?.operation, "setup_wizard_complete");
  });

  it("lets everyone signed in read the wizard and the defaults, and only admins with an action token change them", async () => {
    const reg = await start();
    const owner = await setupFirstAdmin();
    await seedAdminUsers(reg, [{ username: "viewer", role: "viewer" }, { username: "ops", role: "operator" }]);
    const viewer = await loginAs(baseUrl, "viewer");
    const ops = await loginAs(baseUrl, "ops");

    assert.equal((await call("GET", "/v1/admin/setup-wizard")).status, 401);
    assert.equal((await call("GET", "/v1/admin/collection-defaults")).status, 401);
    assert.equal((await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: viewer })).status, 200);
    const defaults = await call("GET", "/v1/admin/collection-defaults", undefined, { cookie: viewer });
    assert.equal(defaults.status, 200);
    assert.deepEqual(defaults.body.vectorStores, [{ id: "chroma", kind: "chroma", label: "Chroma" }]);

    for (const [method, urlPath] of [["POST", "/v1/admin/setup-wizard"], ["PUT", "/v1/admin/collection-defaults"]]) {
      for (const cookie of [viewer, ops]) {
        const token = await call("POST", "/v1/admin/auth/action-token", { method, path: urlPath }, { cookie });
        assert.equal(token.status, 403, `${method} ${urlPath}: manageSettings only`);
      }
      const body = { vectorStoreId: "chroma", embedding: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL } };
      const noToken = await call(method, urlPath, body, { cookie: owner });
      assert.equal(noToken.status, 403, `${method} ${urlPath}: action token required`);
    }
    assert.equal((await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner })).body.required, true);
  });

  it("gives new collections the defaults, keeps the default service from being deleted and lets Settings change them", async () => {
    const reg = await start();
    const owner = await setupFirstAdmin();
    const service = await reg.createEmbeddingService(context, { displayName: "Ollama", baseUrl: "http://ollama:11434/v1" });

    const before = await mutate(owner, "POST", "/v1/admin/collections", { displayName: "Before" });
    assert.equal(before.status, 201, JSON.stringify(before.body));
    assert.equal((await reg.getVisibleCollection(context, before.body.collection.id))?.embeddingProvider, "builtin");

    // No service named: the tenant's only one, as on a collection create. No sample: collections exist anyway.
    const done = await mutate(owner, "POST", "/v1/admin/setup-wizard", {
      vectorStoreId: "chroma",
      embedding: { provider: "openai-compatible", model: "bge-m3" },
      createSample: false,
    });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.defaults.embedding.serviceId, service.id);
    assert.deepEqual(done.body.sample, { status: "declined" });

    const deleteDefault = await mutate(owner, "DELETE", `/v1/admin/embedding-services/${service.id}`);
    assert.equal(deleteDefault.status, 409);
    assert.equal(deleteDefault.body.code, "EMBEDDING_SERVICE_IN_USE");
    assert.equal(deleteDefault.body.details.collectionDefaults.embeddingServiceId, service.id);

    const configDefaults = await call("GET", "/v1/admin/config/defaults", undefined, { cookie: owner });
    assert.equal(configDefaults.body.collectionDefaults.vectorStoreId, "chroma");
    assert.deepEqual(configDefaults.body.modelDefaults, { embeddingProvider: "openai-compatible", embeddingModel: "bge-m3", embeddingServiceId: service.id });
    const models = await call("GET", "/v1/admin/models", undefined, { cookie: owner });
    assert.deepEqual(models.body.default, { provider: "openai-compatible", model: "bge-m3", serviceId: service.id });
    assert.equal(models.body.defaultEmbeddingServiceId, service.id);

    const after = await mutate(owner, "POST", "/v1/admin/collections", { displayName: "After" });
    assert.equal(after.status, 201, JSON.stringify(after.body));
    const afterCollection = await reg.getVisibleCollection(context, after.body.collection.id);
    assert.deepEqual(
      [afterCollection?.embeddingProvider, afterCollection?.embeddingModel, afterCollection?.embeddingServiceId],
      ["openai-compatible", "bge-m3", service.id],
    );
    // Picking another provider is still possible: the built-in one comes with its default model.
    const builtin = await mutate(owner, "POST", "/v1/admin/collections", { displayName: "Builtin", embeddingProvider: "builtin" });
    assert.equal(builtin.status, 201, JSON.stringify(builtin.body));
    const builtinCollection = await reg.getVisibleCollection(context, builtin.body.collection.id);
    assert.deepEqual([builtinCollection?.embeddingProvider, builtinCollection?.embeddingModel], ["builtin", DEFAULT_BUILTIN_EMBEDDING_MODEL]);

    // Settings: checked like the wizard.
    const notInstalled = await mutate(owner, "PUT", "/v1/admin/collection-defaults", {
      vectorStoreId: "milvus",
      embedding: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL },
    });
    assert.equal(notInstalled.status, 422);
    assert.equal(notInstalled.body.code, "VECTOR_STORE_NOT_INSTALLED");
    const serviceWithBuiltin = await mutate(owner, "PUT", "/v1/admin/collection-defaults", {
      vectorStoreId: "chroma",
      embedding: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL, serviceId: service.id },
    });
    assert.equal(serviceWithBuiltin.status, 400);
    const missingService = await mutate(owner, "PUT", "/v1/admin/collection-defaults", {
      vectorStoreId: "chroma",
      embedding: { provider: "openai-compatible", model: "bge-m3", serviceId: "no-such-service" },
    });
    assert.equal(missingService.status, 404);
    assert.equal(missingService.body.code, "EMBEDDING_SERVICE_NOT_FOUND");

    const changed = await mutate(owner, "PUT", "/v1/admin/collection-defaults", {
      vectorStoreId: "chroma",
      embedding: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL },
    });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.deepEqual(changed.body.defaults.embedding, { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL, serviceId: null });
    assert.equal(changed.body.defaults.source, "stored");
    const back = await mutate(owner, "POST", "/v1/admin/collections", { displayName: "Back" });
    assert.equal((await reg.getVisibleCollection(context, back.body.collection.id))?.embeddingProvider, "builtin");
    assert.equal(getHttpOperationTarget({ method: "PUT", path: "/v1/admin/collection-defaults" } as Request)?.operation, "collection_defaults_update");
  });

  it("offers the catalog models pulled into the Ollama of RAG_OLLAMA_URL, the others with their pull command", async () => {
    const ollama = await startOllama(["bge-m3:latest", "qwen3-embedding:0.6b", "llama3.2:latest"]);
    await start({ ollamaUrl: `${ollama.url}/v1/` });
    const owner = await setupFirstAdmin();

    const wizard = await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner });
    assert.equal(wizard.status, 200, JSON.stringify(wizard.body));
    const { hostAvailable: _host, ...ollamaState } = wizard.body.ollama;
    assert.deepEqual(ollamaState, {
      configured: true, baseUrl: `${ollama.url}/v1`, serviceId: null, reachable: true, where: "other", imageDownloadMb: null,
    });
    const models: any[] = wizard.body.embeddingModels;
    // The built-in model stays first (the page preselects it), with the catalog's facts.
    assert.deepEqual(
      [models[0].provider, models[0].source, models[0].model, models[0].label, models[0].turkish, models[0].dimensions],
      ["builtin", "builtin", DEFAULT_BUILTIN_EMBEDDING_MODEL, "EmbeddingGemma 2", "supported", 768],
    );
    // It is not downloaded here, so the page proposes the first model that is installed: the pulled Ollama model.
    assert.deepEqual([models[0].downloaded, models[0].installed], [false, false]);
    assert.deepEqual(wizard.body.defaults, {
      vectorStoreId: "chroma",
      embedding: { provider: "openai-compatible", model: "bge-m3", serviceId: null },
      rerankModel: null,
      source: "fallback",
      updatedBy: null,
      updatedAt: null,
    });

    const fromOllama = models.filter((model) => model.source === "ollama");
    assert.deepEqual(fromOllama.filter((model) => model.installed).map((model) => model.model), ["bge-m3", "qwen3-embedding:0.6b"]);
    assert.deepEqual(fromOllama.find((model) => model.model === "bge-m3"), {
      provider: "openai-compatible",
      model: "bge-m3",
      serviceId: null,
      serviceName: "Ollama",
      source: "ollama",
      label: "bge-m3",
      downloadMb: 1158,
      dimensions: 1024,
      contextTokens: 8192,
      languages: "multilingual",
      turkish: "supported",
      installed: true,
    });
    const notPulled = fromOllama.find((model) => model.model === "alibayram/embeddingmagibu-200m");
    assert.deepEqual(
      [notPulled.installed, notPulled.pullCommand, notPulled.turkish, notPulled.serviceId],
      [false, "ollama pull alibayram/embeddingmagibu-200m", "focused", null],
    );
    // Pulled ones come before the ones still to pull; a model outside the catalog (a chat model) is not offered.
    const flags = models.map((model) => model.installed);
    assert.ok(flags.lastIndexOf(true) < flags.indexOf(false, 1), JSON.stringify(flags));
    assert.ok(!models.some((model) => model.model.startsWith("llama3.2")));

    // Downloaded, the built-in model is installed too and comes first again.
    await installBuiltinModel(path.join(projectRoot!, "models"));
    const downloaded = await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner });
    assert.deepEqual(
      [downloaded.body.embeddingModels[0].installed, downloaded.body.defaults.embedding],
      [true, { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL, serviceId: null }],
    );
  });

  it("gives a new collection the pulled Ollama model while no default is chosen, not a built-in model to download", async () => {
    const ollama = await startOllama(["bge-m3:latest"]);
    const reg = await start({ ollamaUrl: `${ollama.url}/v1`, realEmbeddingCheck: true });
    const owner = await setupFirstAdmin();

    const defaults = await call("GET", "/v1/admin/collection-defaults", undefined, { cookie: owner });
    assert.deepEqual(
      [defaults.body.defaults.source, defaults.body.defaults.embedding],
      ["fallback", { provider: "openai-compatible", model: "bge-m3", serviceId: null }],
    );
    // Using that default adds the Ollama service, once.
    const first = await mutate(owner, "POST", "/v1/admin/collections", { displayName: "First" });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const second = await mutate(owner, "POST", "/v1/admin/collections", { displayName: "Second" });
    assert.equal(second.status, 201, JSON.stringify(second.body));
    const services = await reg.listEmbeddingServices(context);
    assert.deepEqual(services.map((service) => [service.displayName, service.baseUrl]), [["Ollama", `${ollama.url}/v1`]]);
    for (const created of [first, second]) {
      const collection = await reg.getVisibleCollection(context, created.body.collection.id);
      assert.deepEqual(
        [collection?.embeddingProvider, collection?.embeddingModel, collection?.embeddingServiceId],
        ["openai-compatible", "bge-m3", services[0]!.id],
      );
    }
    const configDefaults = await call("GET", "/v1/admin/config/defaults", undefined, { cookie: owner });
    assert.deepEqual(configDefaults.body.modelDefaults, {
      embeddingProvider: "openai-compatible",
      embeddingModel: "bge-m3",
      embeddingServiceId: services[0]!.id,
    });
    // The built-in model is still there for whoever names it.
    const builtin = await mutate(owner, "POST", "/v1/admin/collections", { displayName: "Builtin", embeddingProvider: "builtin" });
    assert.equal(builtin.status, 201, JSON.stringify(builtin.body));
    assert.equal((await reg.getVisibleCollection(context, builtin.body.collection.id))?.embeddingProvider, "builtin");
  });

  it("adds the Ollama service once when an Ollama model is chosen, and a later default change reuses it", async () => {
    const events: OperationalLogEvent[] = [];
    const ollama = await startOllama(["bge-m3:latest"]);
    const reg = await start({ ollamaUrl: ollama.url, realEmbeddingCheck: true, logEvent: (event) => { events.push(event); } });
    const owner = await setupFirstAdmin();
    const serviceCreations = () => events.filter((event) => event.operation === "embedding_service_create");

    // A model that is not pulled is refused by the usual availability check, and no service is left behind.
    const notPulled = await mutate(owner, "POST", "/v1/admin/setup-wizard", { vectorStoreId: "chroma", embedding: ollamaChoice("qwen3-embedding:0.6b") });
    assert.deepEqual([notPulled.status, notPulled.body.code], [422, "UNAVAILABLE_MODEL"], JSON.stringify(notPulled.body));
    assert.deepEqual(await reg.listEmbeddingServices(context), []);
    assert.equal((await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner })).body.required, true);

    const done = await mutate(owner, "POST", "/v1/admin/setup-wizard", { vectorStoreId: "chroma", embedding: ollamaChoice("bge-m3") });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const services = await reg.listEmbeddingServices(context);
    assert.deepEqual(services.map((service) => [service.displayName, service.baseUrl, service.createdBy]), [["Ollama", `${ollama.url}/v1`, "owner"]]);
    const serviceId = services[0]!.id;
    assert.deepEqual(done.body.defaults.embedding, { provider: "openai-compatible", model: "bge-m3", serviceId });
    assert.equal(done.body.sample.status, "created-and-indexing");
    assert.equal((await reg.listVisibleCollections(context))[0]?.embeddingServiceId, serviceId);
    // Audited like a service added in the panel.
    assert.deepEqual(
      serviceCreations().map((event) => [event.status, event.tenantId, event.userId, event.details?.serviceId, event.details?.source]),
      [["succeeded", "default", "owner", serviceId, "ollama"]],
    );

    // Settings later, again without a service id: the same service.
    ollama.models.push("nomic-embed-text:latest");
    const changed = await mutate(owner, "PUT", "/v1/admin/collection-defaults", {
      vectorStoreId: "chroma",
      embedding: { provider: "openai-compatible", model: "nomic-embed-text", source: "ollama" },
    });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.deepEqual(changed.body.defaults.embedding, { provider: "openai-compatible", model: "nomic-embed-text", serviceId });
    assert.equal((await reg.listEmbeddingServices(context)).length, 1);
    assert.equal(serviceCreations().length, 1);

    // The page now lists the Ollama models with that service, each once (not again among the service's models).
    const wizard = await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner });
    assert.equal(wizard.body.ollama.serviceId, serviceId);
    assert.deepEqual(
      wizard.body.embeddingModels.filter((model: any) => model.model.startsWith("bge-m3")).map((model: any) => [model.model, model.serviceId, model.source, model.serviceName]),
      [["bge-m3", serviceId, "ollama", "Ollama"]],
    );
  });

  it("creates one Ollama service for two requests at once, under a free name", async () => {
    const ollama = await startOllama(["bge-m3:latest"]);
    const reg = await start({ ollamaUrl: `${ollama.url}/v1`, realEmbeddingCheck: true });
    const owner = await setupFirstAdmin();
    // The name is taken by a service at another address.
    await reg.createEmbeddingService(context, { displayName: "ollama", baseUrl: "http://elsewhere.invalid:11434/v1" });

    const body = { vectorStoreId: "chroma", embedding: ollamaChoice("bge-m3") };
    const results = await Promise.all([
      mutate(owner, "PUT", "/v1/admin/collection-defaults", body),
      mutate(owner, "PUT", "/v1/admin/collection-defaults", body),
    ]);
    assert.deepEqual(results.map((result) => result.status), [200, 200], JSON.stringify(results.map((result) => result.body)));
    const services = (await reg.listEmbeddingServices(context)).filter((service) => service.baseUrl === `${ollama.url}/v1`);
    assert.deepEqual(services.map((service) => service.displayName), ["Ollama 2"]);
    assert.deepEqual(results.map((result) => result.body.defaults.embedding.serviceId), [services[0]!.id, services[0]!.id]);
  });

  it("says that Ollama does not answer instead of failing, and adds no service for it", async () => {
    const ollama = await fakeOllama(["bge-m3:latest"]);
    await ollama.close();
    const reg = await start({ ollamaUrl: `${ollama.url}/v1`, realEmbeddingCheck: true });
    const owner = await setupFirstAdmin();

    const wizard = await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner });
    assert.equal(wizard.status, 200, JSON.stringify(wizard.body));
    assert.deepEqual(
      [wizard.body.ollama.configured, wizard.body.ollama.reachable, wizard.body.ollama.serviceId],
      [true, false, null],
    );
    assert.match(wizard.body.ollama.note, /^Ollama at http:\/\/127\.0\.0\.1:\d+ does not answer \(.+\), so it is not known which models it has\./);
    const listed = wizard.body.embeddingModels.filter((model: any) => model.source === "ollama");
    assert.ok(listed.length > 0 && listed.every((model: any) => model.installed === false));
    // Nothing is installed: the built-in model, not downloaded yet, is all there is to propose.
    assert.deepEqual(
      [wizard.body.embeddingModels[0].provider, wizard.body.embeddingModels[0].installed, wizard.body.defaults.embedding.provider],
      ["builtin", false, "builtin"],
    );

    const refused = await mutate(owner, "POST", "/v1/admin/setup-wizard", { vectorStoreId: "chroma", embedding: ollamaChoice("bge-m3") });
    assert.deepEqual([refused.status, refused.body.code], [503, "EMBEDDING_PROVIDER_UNREACHABLE"], JSON.stringify(refused.body));
    assert.deepEqual(await reg.listEmbeddingServices(context), []);
    assert.equal((await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner })).body.required, true);
  });

  it("lists the installed vector stores with their reachability and saves another one as the default", async () => {
    await start({ vectorStores: twoStores() });
    const owner = await setupFirstAdmin();

    const wizard = await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner });
    // Chroma goes through the injectable health check (as in GET /ready); the other stores are pinged.
    const listed = wizard.body.vectorStores.filter((store: any) => store.installed);
    assert.deepEqual(listed.map((store: any) => [store.id, store.reachable, store.error]), [["chroma", true, undefined], ["pgvector", false, "connection refused"]]);
    assert.equal(wizard.body.defaults.vectorStoreId, "chroma", "the first installed store until one is chosen");

    const done = await mutate(owner, "POST", "/v1/admin/setup-wizard", {
      vectorStoreId: "pgvector",
      embedding: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL },
    });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.defaults.vectorStoreId, "pgvector");
    assert.equal(done.body.sample.status, "created-and-indexing");
    const defaults = await call("GET", "/v1/admin/collection-defaults", undefined, { cookie: owner });
    assert.deepEqual(defaults.body.vectorStores.map((store: any) => store.id), ["chroma", "pgvector"]);
    assert.equal(defaults.body.defaults.vectorStoreId, "pgvector");
    assert.equal((await call("GET", "/v1/admin/config/defaults", undefined, { cookie: owner })).body.collectionDefaults.vectorStoreId, "pgvector");
  });
});
