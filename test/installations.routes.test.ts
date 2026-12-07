import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/app.js";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import { SETUP_WIZARD_STATE_KEY } from "../src/collections/types.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { clearLoadedBuiltinModels, isBuiltinModelCached } from "../src/embeddings/builtin.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";
import { createAdminAuthService } from "../src/http/adminAuth.js";
import type { IndexJobRunner } from "../src/indexing/jobRunner.js";
import { createInstallationService, type InstallationService } from "../src/installations/service.js";
import type { OperationalLogEvent } from "../src/observability/logger.js";
import { createMemoryVectorStore } from "../src/vectorstores/memory.js";
import { createVectorStoreResolver } from "../src/vectorstores/resolver.js";
import { loginAs, seedAdminUsers } from "./helpers/authSession.js";
import { COMPOSE_ENV, fakeHelper, fakeOllamaServer } from "./helpers/installations.js";

const SETUP_CODE = "ABCD-EFGH-JKMN-PQRS-TUVW";
const projectRoot = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const INSTALLATIONS = "/v1/admin/installations";

describe("installing from the setup page and Settings over HTTP", () => {
  let cleanups: Array<() => Promise<unknown> | unknown> = [];
  let registry: SqliteRegistry;
  let installations: InstallationService;
  let runtimeConfig: ResolvedConfig;
  let baseUrl = "";
  let events: OperationalLogEvent[] = [];

  afterEach(async () => {
    installations.close();
    clearLoadedBuiltinModels();
    for (const cleanup of cleanups.reverse()) await cleanup();
    cleanups = [];
  });

  /** A new install: docker-compose.yml's environment, the shipped catalogs, databases in memory. */
  async function start(options: { helper?: Awaited<ReturnType<typeof fakeHelper>>; ollamaHostUrl?: string; env?: NodeJS.ProcessEnv } = {}) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "rag-installations-"));
    const env = options.env ?? COMPOSE_ENV;
    runtimeConfig = {
      ...loadConfig(env, projectRoot),
      uploadsDir: path.join(dir, "collections"),
      embedding: { cacheDir: path.join(dir, "models"), builtinThreads: 1 },
      installerSocket: options.helper?.socketPath ?? null,
    };
    registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    events = [];
    const inMemory = (settings: { id: string }) => createMemoryVectorStore({ id: settings.id });
    const vectorStores = createVectorStoreResolver(runtimeConfig, { chroma: inMemory, qdrant: inMemory, pgvector: inMemory, lancedb: inMemory });
    const logEvent = (event: OperationalLogEvent) => { events.push(event); };
    installations = createInstallationService({
      runtimeConfig,
      vectorStores,
      registry,
      env,
      logEvent,
      log: () => {},
      ollamaHostUrl: options.ollamaHostUrl ?? "http://127.0.0.1:9/v1",
      builtinModelLoader: async () => ({ embed: async () => [] }),
      timings: { retryIntervalMs: 5, readyTimeoutMs: 500, ollamaCheckTimeoutMs: 500 },
    });
    const app = createApp({
      runtimeConfig,
      registry,
      vectorStores,
      installations,
      logEvent,
      adminAuth: createAdminAuthService({ users: registry, setupCode: SETUP_CODE }),
      jobRunner: { start: () => {}, abort: () => false, drain: async () => {}, shutdown: async () => {} } as unknown as IndexJobRunner,
    });
    const server = await new Promise<Server>((resolve) => { const started = app.listen(0, () => resolve(started)); });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    cleanups.push(
      () => rm(dir, { recursive: true, force: true }),
      () => registry.close?.(),
      () => new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
    );
  }

  async function helperWith(...args: Parameters<typeof fakeHelper>) {
    const helper = await fakeHelper(...args);
    cleanups.push(helper.close);
    return helper;
  }

  async function ollamaWith(...args: Parameters<typeof fakeOllamaServer>) {
    const ollama = await fakeOllamaServer(...args);
    cleanups.push(ollama.close);
    return ollama;
  }

  async function call(method: string, urlPath: string, cookie = "", body?: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, headers: response.headers, body: await response.json() as any };
  }

  async function mutate(cookie: string, method: string, urlPath: string, body?: unknown) {
    const token = (await call("POST", "/v1/admin/auth/action-token", cookie, { method, path: urlPath })).body.actionToken;
    return call(method, urlPath, cookie, body, { "x-admin-action-token": token ?? "" });
  }

  async function firstAdmin(): Promise<string> {
    const done = await call("POST", "/v1/admin/setup", "", { setupCode: SETUP_CODE, username: "owner", password: "owner-password-1" });
    assert.equal(done.status, 201, JSON.stringify(done.body));
    return (done.headers.get("set-cookie") ?? "").split(";")[0]!;
  }

  it("sets up a new install: list, install, reload the page, finish", async () => {
    const ollama = await ollamaWith();
    const helper = await helperWith({
      pgvector: [{ type: "done", env: { PGVECTOR_PASSWORD: "pw-secret" } }],
      ollama: [{ type: "done", env: { RAG_OLLAMA_URL: ollama.url } }],
    });
    await start({ helper });
    const owner = await firstAdmin();

    const before = await call("GET", "/v1/admin/setup-wizard", owner);
    assert.equal(before.status, 200, JSON.stringify(before.body));
    assert.deepEqual([before.body.required, before.body.installer, before.body.current], [true, { available: true }, null]);
    assert.deepEqual(
      before.body.vectorStores.map((store: any) => [store.id, store.container, store.downloadMb, store.recommended, store.installed, "reachable" in store]),
      [
        ["chroma", true, 176, true, false, false], ["qdrant", true, 74, false, false, false], ["pgvector", true, 164, false, false, false],
        ["weaviate", true, 89, false, false, false], ["milvus", true, 379, false, false, false], ["lancedb", false, 0, false, false, false],
      ],
    );
    assert.deepEqual(before.body.ollama, {
      configured: false, reachable: false, where: null, hostAvailable: false, imageDownloadMb: 3435, baseUrl: null, serviceId: null,
    });
    const bge = before.body.embeddingModels.find((model: any) => model.model === "bge-m3");
    assert.deepEqual([bge.source, bge.installed, typeof bge.languages], ["ollama", false, "string"]);
    assert.ok(before.body.chatModels.length > 0 && before.body.chatModels.every((model: any) => model.installed === false));
    assert.equal(before.body.defaults.vectorStoreId, null);
    assert.deepEqual(helper.installed, [], "listing installs nothing");

    const choices = { vectorStoreId: "pgvector", embedding: { provider: "ollama", model: "bge-m3" }, chat: { model: "gemma3:4b" }, rerankModel: null, createSample: false };
    const started = await mutate(owner, "POST", INSTALLATIONS, {
      vectorStores: ["pgvector"], embeddingModels: [{ provider: "ollama", model: "bge-m3" }], chatModels: ["gemma3:4b"], ollama: "docker", choices,
    });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    assert.equal(started.headers.get("cache-control"), "no-store");
    await installations.whenIdle();

    // A reloaded page finds the installation and its answers again.
    const current = await call("GET", `${INSTALLATIONS}/current`, owner);
    assert.equal(current.headers.get("cache-control"), "no-store");
    assert.deepEqual(
      [current.body.installation.id, current.body.installation.status, current.body.installation.choices],
      [started.body.installation.id, "succeeded", choices],
      JSON.stringify(current.body),
    );
    const reloaded = await call("GET", "/v1/admin/setup-wizard", owner);
    assert.equal(reloaded.body.required, true, "the page is not finished yet");
    assert.deepEqual(reloaded.body.current, current.body.installation);
    assert.deepEqual([reloaded.body.ollama.configured, reloaded.body.ollama.reachable, reloaded.body.ollama.baseUrl], [true, true, ollama.url]);
    assert.deepEqual(reloaded.body.vectorStores.filter((store: any) => store.installed).map((store: any) => [store.id, store.reachable]), [["pgvector", true]]);

    const finished = await mutate(owner, "POST", "/v1/admin/setup-wizard", {
      vectorStoreId: "pgvector",
      embedding: { provider: "openai-compatible", model: "bge-m3", source: "ollama" },
      chat: { model: "gemma3:4b", source: "ollama" },
      createSample: false,
    });
    assert.equal(finished.status, 200, JSON.stringify(finished.body));
    assert.deepEqual([finished.body.defaults.vectorStoreId, finished.body.chat.model], ["pgvector", "gemma3:4b"]);
    const collection = await mutate(owner, "POST", "/v1/admin/collections", { displayName: "First" });
    assert.deepEqual([collection.status, collection.body.collection?.vectorStoreId], [201, "pgvector"], JSON.stringify(collection.body));

    // The audit log says who asked for what and how it ended; the password is nowhere.
    const audited = events.filter((event) => event.operation.startsWith("installation_"));
    assert.deepEqual(audited.map((event) => [event.operation, event.status, event.userId]).sort(), [
      ["installation_finish", "succeeded", "owner"], ["installation_start", "succeeded", "owner"],
    ]);
    const asked = audited.find((event) => event.operation === "installation_start")!.details!;
    assert.deepEqual([asked.vectorStores, asked.embeddingModels, asked.chatModels, asked.ollama], [["pgvector"], ["ollama:bge-m3"], ["gemma3:4b"], "docker"]);
    const stores = await call("GET", "/v1/admin/vector-stores", owner);
    assert.equal(stores.body.vectorStores[0].url, "postgres://ragstation:***@pgvector:5432/ragstation");
    assert.equal(JSON.stringify([current.body, reloaded.body, stores.body, events]).includes("pw-secret"), false);
  });

  it("is for admins with an action token only", async () => {
    await start({ helper: await helperWith() });
    const owner = await firstAdmin();
    await seedAdminUsers(registry, [{ username: "viewer", role: "viewer" }, { username: "ops", role: "operator" }]);
    for (const urlPath of [INSTALLATIONS, `${INSTALLATIONS}/current`]) {
      assert.equal((await call("GET", urlPath)).status, 401);
      for (const user of ["viewer", "ops"]) assert.equal((await call("GET", urlPath, await loginAs(baseUrl, user))).status, 403);
    }
    const ops = await loginAs(baseUrl, "ops");
    assert.equal((await mutate(ops, "POST", INSTALLATIONS, { vectorStores: ["lancedb"] })).status, 403);
    assert.equal((await call("POST", INSTALLATIONS, owner, { vectorStores: ["lancedb"] })).status, 403, "no action token");
    assert.deepEqual((await call("GET", `${INSTALLATIONS}/current`, owner)).body, { installation: null });

    const listing = await call("GET", INSTALLATIONS, owner);
    assert.equal(listing.headers.get("cache-control"), "no-store");
    assert.deepEqual(Object.keys(listing.body).sort(), ["chatModels", "current", "embeddingModels", "installer", "ollama", "rerankModels", "vectorStores"]);
  });

  it("refuses a second installation, an unknown choice, and an Ollama model without an Ollama", async () => {
    const helper = await helperWith();
    await start({ helper });
    const owner = await firstAdmin();
    const refused = async (body: unknown) => {
      const { status, body: answer } = await mutate(owner, "POST", INSTALLATIONS, body);
      return [status, answer.code];
    };
    const invalid = [400, "INVALID_REQUEST_BODY"];
    assert.deepEqual(await refused({ vectorStores: ["memory"] }), invalid);
    assert.deepEqual(await refused({ vectorStores: [], image: "evil" }), invalid);
    assert.deepEqual(await refused({ chatModels: ["someone/model"], ollama: "docker" }), invalid);
    assert.deepEqual(await refused({ embeddingModels: [{ provider: "openai-compatible", model: "bge-m3" }] }), invalid);
    assert.deepEqual(await refused({ choices: { vectorStoreId: "chroma" } }), invalid);
    assert.deepEqual(await refused({ chatModels: ["gemma3:4b"] }), [422, "OLLAMA_REQUIRED"]);
    assert.deepEqual(helper.installed, []);

    // The helper takes its time: a second request meanwhile is refused.
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    installations.close();
    const slow = createInstallationService({
      runtimeConfig,
      vectorStores: createVectorStoreResolver(runtimeConfig, { qdrant: ({ id }) => createMemoryVectorStore({ id }) }),
      env: COMPOSE_ENV,
      log: () => {},
      installer: { status: async () => ({ ok: true, project: "p", running: null, composeProfiles: [], vectorStores: [] }), install: async () => { await gate; return {}; } },
    });
    const context = { tenantId: "default", userId: "owner", requestId: "r" };
    const request = { vectorStores: ["qdrant" as const], embeddingModels: [], chatModels: [], rerankModels: [] };
    await slow.start(request, context);
    await assert.rejects(slow.start(request, context), { code: "INSTALLATION_RUNNING", statusCode: 409 });
    release();
    await slow.whenIdle();
    assert.equal(slow.current()?.status, "succeeded");
  });

  it("says how to install by hand without the helper; what needs no container is installed anyway", async () => {
    await start();
    const owner = await firstAdmin();
    const listing = await call("GET", INSTALLATIONS, owner);
    assert.equal(listing.body.installer.available, false);
    assert.match(listing.body.installer.reason, /RAG_INSTALLER_SOCKET is not set/);
    assert.deepEqual(listing.body.installer.manual, { env: ["RAG_VECTOR_STORES=chroma", "COMPOSE_PROFILES=chroma"], command: "docker compose up -d" });

    const refused = await mutate(owner, "POST", INSTALLATIONS, { vectorStores: ["qdrant", "lancedb"] });
    assert.deepEqual([refused.status, refused.body.code], [503, "INSTALLER_UNAVAILABLE"]);
    assert.deepEqual(refused.body.details.manual.env, ["RAG_VECTOR_STORES=qdrant,lancedb", "COMPOSE_PROFILES=qdrant"]);

    const started = await mutate(owner, "POST", INSTALLATIONS, {
      vectorStores: ["lancedb"], embeddingModels: [{ provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL }],
    });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await installations.whenIdle();
    assert.equal((await call("GET", `${INSTALLATIONS}/current`, owner)).body.installation.status, "succeeded");
    assert.deepEqual((await call("GET", "/v1/admin/server-info", owner)).body.vectorStores.map((store: any) => store.id), ["lancedb"]);
    assert.equal(isBuiltinModelCached(DEFAULT_BUILTIN_EMBEDDING_MODEL, runtimeConfig.embedding.cacheDir), false, "the test's loader wrote no files");
  });

  it("works without a database: every page answers, and a collection needs one first", async () => {
    await start({ helper: await helperWith() });
    const owner = await firstAdmin();
    const get = async (urlPath: string) => {
      const { status, body } = await call("GET", urlPath, owner);
      assert.equal(status, 200, `${urlPath}: ${JSON.stringify(body)}`);
      return body;
    };
    assert.deepEqual(await get("/v1/admin/vector-stores"), { vectorStores: [], defaultVectorStoreId: null });
    assert.deepEqual((await get("/v1/admin/server-info")).vectorStores, []);
    assert.equal((await get("/v1/admin/config/defaults")).collectionDefaults.vectorStoreId, null);
    const defaults = await get("/v1/admin/collection-defaults");
    assert.deepEqual([defaults.defaults.vectorStoreId, defaults.vectorStores], [null, []]);
    await get("/v1/admin/models");
    const ready = await get("/ready");
    assert.deepEqual([ready.ready, ready.blockerCodes, ready.config.chromaUrl], [false, ["NO_VECTOR_STORE"], null]);

    for (const urlPath of ["/v1/admin/collections", "/v1/admin/collections/validate"]) {
      for (const body of [{ displayName: "Docs" }, { displayName: "Docs", vectorStoreId: "chroma" }]) {
        const refused = await mutate(owner, "POST", urlPath, body);
        assert.deepEqual([refused.status, refused.body.code], [409, "NO_VECTOR_STORE"], `${urlPath} ${JSON.stringify(refused.body)}`);
        assert.match(refused.body.message, /finish the setup page/);
      }
    }
    const builtin = { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL };
    for (const [method, urlPath] of [["POST", "/v1/admin/setup-wizard"], ["PUT", "/v1/admin/collection-defaults"]] as const) {
      const refused = await mutate(owner, method, urlPath, { vectorStoreId: "chroma", embedding: builtin });
      assert.deepEqual([refused.status, refused.body.code], [422, "VECTOR_STORE_NOT_INSTALLED"]);
    }
    assert.equal(await registry.countAllCollections(), 0);
  });

  it("shows the setup page to an install from before it that has no database, until it is finished", async () => {
    await start({ helper: await helperWith() });
    await seedAdminUsers(registry, [{ username: "admin", role: "admin" }]);
    const admin = await loginAs(baseUrl, "admin");
    const required = async () => (await call("GET", "/v1/admin/setup-wizard", admin)).body.required;
    assert.equal(await registry.getServerState(SETUP_WIZARD_STATE_KEY), null);
    assert.equal(await required(), true);

    assert.equal((await mutate(admin, "POST", INSTALLATIONS, { vectorStores: ["chroma"] })).status, 202);
    await installations.whenIdle();
    assert.equal(await required(), true, "the database is there, the page is not finished");
    const done = await mutate(admin, "POST", "/v1/admin/setup-wizard", {
      vectorStoreId: "chroma", embedding: { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL }, createSample: false,
    });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(await required(), false);
  });

  it("does not show it to an install from before it that has its database", async () => {
    await start({ env: { ...COMPOSE_ENV, RAG_VECTOR_STORES: "chroma" }, helper: await helperWith() });
    await seedAdminUsers(registry, [{ username: "admin", role: "admin" }]);
    const admin = await loginAs(baseUrl, "admin");
    assert.equal((await call("GET", "/v1/admin/setup-wizard", admin)).body.required, false);
    assert.equal((await mutate(admin, "POST", INSTALLATIONS, { vectorStores: ["qdrant"] })).status, 202);
    await installations.whenIdle();
    assert.equal((await call("GET", "/v1/admin/setup-wizard", admin)).body.required, false);
  });

  it("installs several models at once and makes their Ollama a service of each kind, once", async () => {
    const ollama = await ollamaWith(["bge-m3", "nomic-embed-text", "gemma3:4b", "gemma3:1b"]);
    await start({ ollamaHostUrl: ollama.url, helper: await helperWith() });
    const owner = await firstAdmin();
    const body = {
      embeddingModels: [{ provider: "ollama", model: "bge-m3" }, { provider: "ollama", model: "nomic-embed-text" }],
      chatModels: ["gemma3:4b", "gemma3:1b"],
      ollama: "host",
    };
    for (let round = 0; round < 2; round += 1) {
      assert.equal((await mutate(owner, "POST", INSTALLATIONS, body)).status, 202);
      await installations.whenIdle();
      const { current } = (await call("GET", INSTALLATIONS, owner)).body;
      assert.deepEqual(current.items.map((item: { status: string }) => item.status), Array(5).fill("ready"), JSON.stringify(current));
    }
    const embedding = (await call("GET", "/v1/admin/embedding-services", owner)).body.services.filter((service: { source: string }) => service.source !== "builtin");
    const chat = (await call("GET", "/v1/admin/chat-services", owner)).body.services;
    assert.deepEqual([embedding.length, embedding[0].name, chat.length, chat[0].name], [1, "Ollama", 1, "Ollama"]);
    // Nobody asked for answers yet: the service is there, the choice is the admin's.
    assert.equal((await call("GET", "/v1/admin/chat-settings", owner)).body.source, "none");
  });

  it("offers the Ollama on this computer when one answers", async () => {
    const ollama = await ollamaWith(["gemma3:4b"]);
    await start({ ollamaHostUrl: ollama.url, helper: await helperWith() });
    const owner = await firstAdmin();
    assert.equal((await call("GET", INSTALLATIONS, owner)).body.ollama.hostAvailable, true);
    assert.equal((await mutate(owner, "POST", INSTALLATIONS, { chatModels: ["gemma3:4b"], ollama: "host" })).status, 202);
    await installations.whenIdle();
    const { current, chatModels } = (await call("GET", INSTALLATIONS, owner)).body;
    assert.deepEqual([current.status, chatModels[0].model, chatModels[0].installed], ["succeeded", "gemma3:4b", true]);
    assert.ok(!ollama.requests.includes("POST /api/pull"), "a model that is there is not pulled again");
  });
});
