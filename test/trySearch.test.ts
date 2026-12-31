import assert from "node:assert/strict";
import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import type { CollectionRegistry } from "../src/collections/types.js";
import { config, type ResolvedConfig } from "../src/config.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";
import { DEFAULT_BUILTIN_RERANK_MODEL, BUILTIN_RERANK_MODELS } from "../src/reranking/models.js";
import { createAdminAuthService } from "../src/http/adminAuth.js";
import { createMemoryVectorStoreAdapter } from "../src/vectorStores/memory.js";
import { openTestAdminAuth } from "./helpers/testAdminAuth.js";
import { loginAs, seedAdminUsers } from "./helpers/authSession.js";
import type { RequestContext } from "../src/http/requestContext.js";
import type { IndexJobRunner } from "../src/indexing/jobRunner.js";
import type { OperationalLogEvent } from "../src/observability/logger.js";

const stubJobRunner = { start: () => {}, abort: async () => {}, drain: async () => {}, shutdown: async () => {} } as unknown as IndexJobRunner;
const tenantA: RequestContext = { tenantId: "tenant-a", userId: "admin", requestId: "r", signedIn: true };

const USERS = [
  { username: "viewer", role: "viewer" as const, tenantId: "tenant-a" },
  { username: "operator", role: "operator" as const, tenantId: "tenant-a" },
];

const collectionInput = (displayName: string) => ({
  displayName,
  embeddingProvider: "builtin" as const,
  embeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL,
  distanceMetric: "l2" as const,
  chunkSize: 500,
  chunkOverlap: 100,
  retrievalK: 5,
  retrievalDistanceThreshold: 1,
});

describe("trying search settings: POST /v1/admin/collections/:id/try", () => {
  let server: Server | undefined;
  let registry: SqliteRegistry | undefined;
  let baseUrl = "";
  let logs: OperationalLogEvent[] = [];
  let tempDirs: string[] = [];
  /** What the search itself saw, captured from the injected retrieve. */
  let lastRetrieveOptions: any;

  afterEach(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    registry?.close?.();
    registry = undefined;
    logs = [];
    lastRetrieveOptions = undefined;
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
    tempDirs = [];
  });

  /** A cache dir that makes the catalog reranker count as downloaded (its required files exist, contents fake). */
  function cacheDirWithReranker(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "try-cache-"));
    tempDirs.push(dir);
    const spec = BUILTIN_RERANK_MODELS[DEFAULT_BUILTIN_RERANK_MODEL];
    const modelDir = path.join(dir, ...spec.id.split("/"));
    for (const file of spec.requiredFiles) {
      const target = path.join(modelDir, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "test");
    }
    return dir;
  }

  function emptyCacheDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "try-cache-"));
    tempDirs.push(dir);
    return dir;
  }

  async function start(options: { adminAuth?: boolean; cacheDir?: string } = {}) {
    registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    if (options.adminAuth) await seedAdminUsers(registry, USERS);
    const runtimeConfig: ResolvedConfig = {
      ...config,
      chat: { ...config.chat },
      embedding: { ...config.embedding, ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}) },
    };
    const adminAuth = options.adminAuth ? createAdminAuthService({ users: registry }) : openTestAdminAuth();
    const reg = registry;
    // The readability check before the search runs against this store, exactly as against the real one.
    const vectorStore = createMemoryVectorStoreAdapter();
    const app = createApp({
      runtimeConfig,
      registry: reg,
      jobRunner: stubJobRunner,
      adminAuth,
      vectorStoreAdapter: vectorStore,
      logEvent: (event) => { logs.push(event); },
      ragHandlers: {
        retrieveSources: async (_question: string, options: any) => {
          lastRetrieveOptions = options;
          return { distanceScoreThreshold: options.retrievalDistanceThreshold, sources: [{ content: "Answer text", sourcePath: "data/collections/x/a.md", distanceScore: 0.2 }] };
        },
      },
      healthChecks: {
        checkEmbeddingTarget: async (_cfg: unknown, target: any) => ({
          provider: "builtin", model: target.model, configured: true, supported: true, downloaded: true, ok: true, latencyMs: 0,
        }),
        checkChatProvider: async () => ({ configured: false, baseUrl: null, model: null, reachable: false, authOk: false, modelListed: "unknown", ok: false, latencyMs: 0 }),
      },
    });
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    return { registry: reg, vectorStore };
  }

  async function call(method: string, path: string, options: { body?: unknown; headers?: Record<string, string> } = {}) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { ...(options.body !== undefined ? { "content-type": "application/json" } : {}), ...(options.headers ?? {}) },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const text = await response.text();
    let body: any = text;
    try { body = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    return { status: response.status, body };
  }

  async function seed(reg: CollectionRegistry) {
    const own = await reg.createCollection(tenantA, {
      ...collectionInput("Docs"),
      retrievalK: 7,
      retrievalDistanceThreshold: 0.5,
      rerankModel: "collection-reranker",
      rerankCandidates: 12,
      rerankMinScore: 0.1,
    } as any);
    await reg.updateCollection(tenantA, own.id, { status: "ready", activePhysicalCollection: "phys_own", activeVersion: "v1", activeEmbeddingProvider: "builtin", activeEmbeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL });
    return { own, admin: { "x-tenant-id": "tenant-a", "x-user-id": "admin" } };
  }

  async function seedReady(reg: CollectionRegistry, vectorStore: ReturnType<typeof createMemoryVectorStoreAdapter>) {
    const seeded = await seed(reg);
    await vectorStore.createCollection({ name: "phys_own", distanceMetric: "l2" });
    return seeded;
  }

  const tryUrl = (id: string) => `/v1/admin/collections/${id}/try`;

  it("overrides reach the one retrieval pipeline for this search, and change nothing stored", async () => {
    const { registry: reg, vectorStore } = await start({ cacheDir: cacheDirWithReranker() });
    const { own, admin } = await seedReady(reg, vectorStore);

    const response = await call("POST", tryUrl(own.id), {
      headers: admin,
      body: { question: "q", overrides: { retrievalDistanceThreshold: 0.9, retrievalK: 20, rerankCandidates: 8 } },
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(lastRetrieveOptions.retrievalDistanceThreshold, 0.9, "the override, not the collection's 0.5");
    assert.equal(lastRetrieveOptions.k, 20, "no explicit k: the overridden retrievalK is the window, not the collection's 7");
    assert.equal(response.body.k, 20, "and the answer says so, exactly as /retrieve would");
    assert.equal(lastRetrieveOptions.rerank.candidates, 8, "the override, not the collection's 12");
    assert.equal(lastRetrieveOptions.rerank.model, "collection-reranker", "what is not overridden comes from the collection");
    assert.equal(response.body.distanceScoreThreshold, 0.9, "the result's own echo is the overridden threshold");

    const stored = await reg.getVisibleCollection(tenantA, own.id);
    assert.equal(stored!.retrievalK, 7, "the collection itself is untouched");
    assert.equal(stored!.retrievalDistanceThreshold, 0.5);
    assert.equal(stored!.rerankCandidates, 12);
  });

  it("without overrides the try is exactly the retrieve: the collection's own settings", async () => {
    const { registry: reg, vectorStore } = await start({ cacheDir: cacheDirWithReranker() });
    const { own, admin } = await seedReady(reg, vectorStore);

    const response = await call("POST", tryUrl(own.id), { headers: admin, body: { question: "q" } });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(lastRetrieveOptions.retrievalDistanceThreshold, 0.5);
    assert.equal(lastRetrieveOptions.k, 7);
    assert.equal(lastRetrieveOptions.rerank.model, "collection-reranker");
    assert.equal(lastRetrieveOptions.rerank.candidates, 12);
  });

  it("rerankModel null turns the reranker off for the search; another model keeps the depth settings", async () => {
    const { registry: reg, vectorStore } = await start({ cacheDir: cacheDirWithReranker() });
    const { own, admin } = await seedReady(reg, vectorStore);

    const off = await call("POST", tryUrl(own.id), {
      headers: admin,
      body: { question: "q", overrides: { rerankModel: null } },
    });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal(lastRetrieveOptions.rerank, undefined, "null is a real value: the reranker is off, not inherited");

    const swap = await call("POST", tryUrl(own.id), {
      headers: admin,
      body: { question: "q", overrides: { rerankModel: DEFAULT_BUILTIN_RERANK_MODEL } },
    });
    assert.equal(swap.status, 200, JSON.stringify(swap.body));
    assert.equal(lastRetrieveOptions.rerank.model, DEFAULT_BUILTIN_RERANK_MODEL);
    assert.equal(lastRetrieveOptions.rerank.candidates, 12, "candidates are the search's depth, not the old model's: they carry over unless overridden");
    assert.equal(lastRetrieveOptions.rerank.minScore, 0.1);
  });

  it("a reranker that is not downloaded is a 422, never a download — before any search runs", async () => {
    const { registry: reg, vectorStore } = await start({ cacheDir: emptyCacheDir() });
    const { own, admin } = await seedReady(reg, vectorStore);
    lastRetrieveOptions = undefined;

    const response = await call("POST", tryUrl(own.id), {
      headers: admin,
      body: { question: "q", overrides: { rerankModel: DEFAULT_BUILTIN_RERANK_MODEL } },
    });
    assert.equal(response.status, 422, JSON.stringify(response.body));
    assert.equal(response.body.code, "RERANK_MODEL_NOT_DOWNLOADED");
    assert.match(response.body.message, /Retrieval models/);
    assert.equal(lastRetrieveOptions, undefined, "nothing was searched");
  });

  it("k wins over an overridden retrievalK", async () => {
    const { registry: reg, vectorStore } = await start({ cacheDir: cacheDirWithReranker() });
    const { own, admin } = await seedReady(reg, vectorStore);

    const response = await call("POST", tryUrl(own.id), {
      headers: admin,
      body: { question: "q", k: 3, overrides: { retrievalK: 20 } },
    });
    assert.equal(response.status, 200);
    assert.equal(lastRetrieveOptions.k, 3, "an explicit k is the window: the overridden retrievalK does not apply");
    assert.equal(response.body.k, 3);
  });

  it("invalid overrides are a 400 that names the problem, before any search runs", async () => {
    const { registry: reg, vectorStore } = await start({ cacheDir: cacheDirWithReranker() });
    const { own, admin } = await seedReady(reg, vectorStore);
    lastRetrieveOptions = undefined;

    const unknownKey = await call("POST", tryUrl(own.id), {
      headers: admin,
      body: { question: "q", overrides: { retrievalK: 20, nonsense: 1 } },
    });
    assert.equal(unknownKey.status, 400);
    assert.match(unknownKey.body.message, /unknown override: nonsense/);
    assert.equal(lastRetrieveOptions, undefined, "nothing was searched");

    const badValue = await call("POST", tryUrl(own.id), {
      headers: admin,
      body: { question: "q", overrides: { retrievalDistanceThreshold: -2 } },
    });
    assert.equal(badValue.status, 400);
    assert.match(badValue.body.message, /retrievalDistanceThreshold/);
    assert.equal(lastRetrieveOptions, undefined);
  });

  it("the audit row is the operation try, with the overrides, told apart from an ordinary search", async () => {
    const { registry: reg, vectorStore } = await start({ cacheDir: cacheDirWithReranker() });
    const { own, admin } = await seedReady(reg, vectorStore);

    const response = await call("POST", tryUrl(own.id), {
      headers: admin,
      body: { question: "q", overrides: { retrievalK: 20 } },
    });
    assert.equal(response.status, 200);
    const row = logs.find((event) => event.operation === "try");
    assert.ok(row, `an audit row with operation try exists (operations: ${logs.map((e) => e.operation).join(",")})`);
    assert.equal((row as any).collectionId, own.id);
    assert.deepEqual((row as any).details?.overrides, { retrievalK: 20 }, "the row carries what was tried");
  });

  it("another tenant's collection is 403/404 before any override is looked at", async () => {
    const { registry: reg, vectorStore } = await start({ cacheDir: cacheDirWithReranker() });
    const { own } = await seedReady(reg, vectorStore);
    lastRetrieveOptions = undefined;

    const response = await call("POST", tryUrl(own.id), {
      headers: { "x-tenant-id": "tenant-b", "x-user-id": "admin" },
      body: { question: "q", overrides: { nonsense: 1 } },
    });
    assert.ok([403, 404].includes(response.status), `tenant isolation first (got ${response.status})`);
    assert.equal(lastRetrieveOptions, undefined);
  });

  it("a signed-in viewer may try (read), a request without a session may not", async () => {
    const { registry: reg, vectorStore } = await start({ adminAuth: true, cacheDir: cacheDirWithReranker() });
    const { own } = await seedReady(reg, vectorStore);

    const viewer = await loginAs(baseUrl, "viewer");
    const tried = await call("POST", tryUrl(own.id), {
      headers: { cookie: viewer },
      body: { question: "q", overrides: { retrievalK: 20 } },
    });
    assert.equal(tried.status, 200, `a viewer reads, and a try is one read-only search: ${JSON.stringify(tried.body)}`);
    assert.equal(lastRetrieveOptions.k, 20);

    const anonymous = await call("POST", tryUrl(own.id), { body: { question: "q" } });
    assert.equal(anonymous.status, 401, "no session, no try");
  });

  it("an access key cannot reach the endpoint at all", async () => {
    const { registry: reg, vectorStore } = await start({ cacheDir: cacheDirWithReranker() });
    const { own } = await seedReady(reg, vectorStore);
    const key = await reg.createAccessKey(tenantA, own.id, { name: "Shop", allowedOrigins: [], maxRequestsPerMinute: 60 });

    const response = await call("POST", tryUrl(own.id), {
      headers: { authorization: `Bearer ${key.key}` },
      body: { question: "q", overrides: { retrievalK: 20 } },
    });
    assert.ok([401, 403].includes(response.status), `the admin API knows no access keys: the public /retrieve is a key's only search (got ${response.status})`);
  });
});
