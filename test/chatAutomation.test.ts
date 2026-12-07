import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/app.js";
import { CHAT_CATALOG_PATH, loadChatCatalog, parseChatCatalog } from "../src/chatCatalog.js";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import type { RequestContext } from "../src/collections/types.js";
import { config, type ResolvedConfig } from "../src/config.js";
import { loadEmbeddingCatalog } from "../src/embeddings/catalog.js";
import type { EmbeddingTarget, EmbeddingTargetStatus } from "../src/embeddings/index.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";
import { ollamaModelKey } from "../src/embeddings/ollama.js";
import { createAdminAuthService } from "../src/http/adminAuth.js";
import type { IndexJobRunner } from "../src/indexing/jobRunner.js";
import { createModelKindResolver, kindOfCapabilities } from "../src/modelKinds.js";
import type { OperationalLogEvent } from "../src/observability/logger.js";
import { clearProviderStatusCache } from "../src/providers/openaiCompatible.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const SETUP_CODE = "ABCD-EFGH-JKMN-PQRS-TUVW";
const context: RequestContext = { tenantId: "default", userId: "owner", requestId: "req-chat" };

/**
 * A fake Ollama: GET /api/tags and GET /v1/models list the models, POST /api/show { model } answers with the
 * model's capabilities (`show: false`: an Ollama too old for that, 404).
 */
async function fakeOllama(models: Record<string, string[]>, options: { show?: boolean } = {}) {
  const requests: string[] = [];
  const names = Object.keys(models);
  const server = createServer((req, res) => {
    const send = (body: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    let text = "";
    req.on("data", (chunk) => { text += chunk; });
    req.on("end", () => {
      requests.push(`${req.method} ${req.url}${text ? ` ${JSON.parse(text).model}` : ""}`);
      if (req.url === "/api/tags") send({ models: names.map((name) => ({ name, model: name })) });
      else if (req.url === "/v1/models") send({ object: "list", data: names.map((id) => ({ id, object: "model" })) });
      else if (req.url === "/api/show" && req.method === "POST" && options.show !== false) {
        const name = names.find((item) => ollamaModelKey(item) === ollamaModelKey(String(JSON.parse(text).model)));
        if (name) send({ capabilities: models[name], details: {} });
        else res.writeHead(404).end();
      } else res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

const PULLED = {
  "bge-m3:latest": ["embedding"],
  "gemma3:4b": ["completion", "vision"],
  "mistral:latest": ["completion", "tools"],
};

describe("chat model catalog (catalog/chat-models.json)", () => {
  it("is valid, with every model on a line of its own", async () => {
    const models = await loadChatCatalog(root);
    const text = await readFile(path.join(root, CHAT_CATALOG_PATH), "utf8");
    const lines = text.split("\n").filter((line) => line.includes('"id":'));
    assert.deepEqual(lines.map((line) => JSON.parse(line.trim().replace(/,$/, ""))), models);
    assert.ok(models.length > 0 && models.every((model) => model.provider === "ollama" && model.downloadMb > 0));
    // No model is in both catalogs: the catalogs say what a model is when Ollama does not.
    const embedding = new Set((await loadEmbeddingCatalog(root)).map((model) => ollamaModelKey(model.model)));
    assert.deepEqual(models.filter((model) => embedding.has(ollamaModelKey(model.model))), []);
  });

  it("refuses a model listed twice and a name that breaks the command to copy", () => {
    const entry = { id: "a", provider: "ollama", model: "a:1b", label: "A", downloadMb: 1, note: "" };
    assert.throws(() => parseChatCatalog(JSON.stringify({ description: "", models: [entry, { ...entry, id: "b" }] })), /Listed twice/);
    assert.throws(() => parseChatCatalog(JSON.stringify({ description: "", models: [{ ...entry, model: "a b" }] })), /command to copy/);
  });
});

describe("what a model can do (Ollama's POST /api/show, else the catalogs)", () => {
  const settings = (ollamaUrl: string | null) => ({ projectRoot: root, ollamaUrl, readyTimeoutMs: 2_000 });

  it("reads Ollama's capabilities", () => {
    assert.equal(kindOfCapabilities(["completion", "tools"]), "chat");
    assert.equal(kindOfCapabilities(["embedding"]), "embedding");
    assert.equal(kindOfCapabilities(["completion", "embedding"]), "any");
    assert.equal(kindOfCapabilities(["vision"]), null);
    assert.equal(kindOfCapabilities(undefined), null);
  });

  it("asks an Ollama once per model: the one of RAG_OLLAMA_URL, and a service whose root answers /api/tags", async () => {
    const ollama = await fakeOllama({ ...PULLED, "custom-embed:latest": ["embedding"] });
    try {
      for (const ollamaUrl of [ollama.url, null]) {
        ollama.requests.length = 0;
        const kinds = createModelKindResolver({ runtimeConfig: settings(ollamaUrl) });
        const service = { baseUrl: `${ollama.url}/v1/`, cacheKey: "svc|1" };
        const names = ["bge-m3", "gemma3:4b", "custom-embed:latest", "not-pulled"];
        assert.deepEqual(
          [...await kinds(service, names)],
          [["bge-m3", "embedding"], ["gemma3:4b", "chat"], ["custom-embed:latest", "embedding"], ["not-pulled", "any"]],
        );
        await kinds(service, names);
        assert.equal(ollama.requests.filter((request) => request.startsWith("POST /api/show")).length, 4, "cached");
        assert.equal(ollama.requests.filter((request) => request === "GET /api/tags").length, ollamaUrl ? 0 : 1);
      }
    } finally {
      await ollama.close();
    }
  });

  it("falls back to the catalogs: an Ollama without capabilities, another server, a server that is down", async () => {
    const old = await fakeOllama(PULLED, { show: false });
    const down = await fakeOllama({});
    await down.close();
    try {
      for (const url of [old.url, down.url]) {
        const kinds = createModelKindResolver({ runtimeConfig: settings(null) });
        assert.deepEqual(
          [...await kinds({ baseUrl: `${url}/v1`, cacheKey: url }, ["bge-m3:latest", "gemma3:4b", "mistral:latest"])],
          [["bge-m3:latest", "embedding"], ["gemma3:4b", "chat"], ["mistral:latest", "any"]],
        );
      }
    } finally {
      await old.close();
    }
  });
});

describe("chat model automation over HTTP (setup wizard, chat settings, model suggestions)", () => {
  let server: Server | undefined;
  let registry: SqliteRegistry | undefined;
  let projectRoot: string | undefined;
  let baseUrl = "";
  let events: OperationalLogEvent[] = [];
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

  /** A server with RAG_OLLAMA_URL = `ollamaUrl` and the shipped catalogs; the chat checks are the real ones. */
  async function start(ollamaUrl: string | null) {
    projectRoot = await mkdtemp(path.join(os.tmpdir(), "rag-chat-auto-"));
    await cp(path.join(root, "catalog"), path.join(projectRoot, "catalog"), { recursive: true });
    registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    events = [];
    const app = createApp({
      runtimeConfig: {
        ...config,
        requireAccessKey: false,
        ollamaUrl,
        projectRoot,
        uploadsDir: path.join(projectRoot, "data", "collections"),
        embedding: { ...config.embedding, cacheDir: path.join(projectRoot, "models") },
      },
      registry,
      adminAuth: createAdminAuthService({ users: registry, setupCode: SETUP_CODE }),
      jobRunner: { start: () => {}, abort: () => false, drain: async () => {}, shutdown: async () => {} } as unknown as IndexJobRunner,
      logEvent: (event) => { events.push(event); },
      healthChecks: { checkEmbeddingTarget: availableEmbedding, checkChromaHealth: async () => ({ ok: true, latencyMs: 2 }) },
    });
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    const done = await call("POST", "/v1/admin/setup", { setupCode: SETUP_CODE, username: "owner", password: "owner-password-1" });
    assert.equal(done.status, 201, JSON.stringify(done.body));
    return { reg: registry, owner: (done.headers.get("set-cookie") ?? "").split(";")[0] };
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

  async function startOllama(models: Record<string, string[]>) {
    const ollama = await fakeOllama(models);
    ollamas.push(ollama);
    return ollama;
  }

  const builtin = { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL };
  const wizardBody = (chat?: unknown) => ({
    vectorStoreId: "chroma",
    embedding: builtin,
    createSample: false,
    ...(chat === undefined ? {} : { chat }),
  });

  it("lists the chat models of the server's Ollama: installed first, the others with their pull command", async () => {
    const ollama = await startOllama(PULLED);
    const { owner } = await start(ollama.url);
    const wizard = await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner });
    assert.equal(wizard.status, 200, JSON.stringify(wizard.body));
    const chatModels = wizard.body.chatModels as Array<Record<string, unknown>>;
    const catalog = await loadChatCatalog(root);
    assert.deepEqual(
      chatModels.slice(0, 2).map((model) => [model.model, model.installed, model.source, model.serviceId, model.pullCommand]),
      [["gemma3:4b", true, "ollama", null, undefined], ["mistral:latest", true, "ollama", null, undefined]],
    );
    assert.deepEqual([chatModels[0].label, chatModels[0].downloadMb], ["Gemma 3 4B", 3350]);
    const missing = chatModels.slice(2);
    assert.equal(missing.length, catalog.length - 1);
    assert.ok(missing.every((model) => model.installed === false && model.pullCommand === `ollama pull ${model.model}`));
    // An embedding model is no chat model, and a chat model is no embedding model.
    assert.ok(!chatModels.some((model) => model.model === "bge-m3:latest"));
    assert.ok(!wizard.body.embeddingModels.some((model: any) => /^(gemma3|mistral)/.test(model.model)));
    // Listing downloads nothing: free requests only.
    assert.ok(ollama.requests.every((request) => /^(GET \/api\/tags|GET \/v1\/models|POST \/api\/show )/.test(request)), ollama.requests.join());
  });

  it("is no error when Ollama is down or not configured: nothing is installed, search only stays possible", async () => {
    const down = await fakeOllama(PULLED);
    await down.close();
    const { owner, reg } = await start(down.url);
    const wizard = await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner });
    assert.equal(wizard.status, 200, JSON.stringify(wizard.body));
    assert.equal(wizard.body.ollama.reachable, false);
    assert.ok(wizard.body.chatModels.length > 0 && wizard.body.chatModels.every((model: any) => model.installed === false && model.pullCommand));

    const done = await mutate(owner, "POST", "/v1/admin/setup-wizard", wizardBody(null));
    assert.deepEqual([done.status, done.body.chat], [200, null], JSON.stringify(done.body));
    assert.deepEqual(await reg.listChatServices(context), []);
    assert.equal(await reg.getChatSettings(context), null);
  });

  it("lists the catalog's chat models without an Ollama too, none installed, and refuses a chat choice then", async () => {
    const { owner } = await start(null);
    const wizard = await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner });
    assert.deepEqual(
      wizard.body.chatModels.map((model: any) => [model.model, model.installed]),
      (await loadChatCatalog(root)).map((model) => [model.model, false]),
    );
    const refused = await mutate(owner, "POST", "/v1/admin/setup-wizard", wizardBody({ model: "gemma3:4b", source: "ollama" }));
    assert.deepEqual([refused.status, refused.body.code], [422, "CHAT_NOT_CONFIGURED"], JSON.stringify(refused.body));
    assert.equal((await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner })).body.required, true);
  });

  it("saves the chosen chat model: the Ollama chat service is created once and audited", async () => {
    const ollama = await startOllama(PULLED);
    const { owner, reg } = await start(ollama.url);
    const done = await mutate(owner, "POST", "/v1/admin/setup-wizard", wizardBody({ model: "gemma3:4b", source: "ollama" }));
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const services = await reg.listChatServices(context);
    assert.deepEqual(services.map((service) => [service.displayName, service.baseUrl]), [["Ollama", `${ollama.url}/v1`]]);
    assert.deepEqual(done.body.chat, { serviceId: services[0].id, serviceName: "Ollama", model: "gemma3:4b", warnings: [] });
    const created = events.filter((event) => event.operation === "chat_service_create");
    assert.deepEqual(created.map((event) => [event.status, event.details?.source, event.details?.serviceId]), [["succeeded", "ollama", services[0].id]]);
    // Search only asked for an embedding: no embedding service was created for the chat model.
    assert.deepEqual(await reg.listEmbeddingServices(context), []);

    const settings = await call("GET", "/v1/admin/chat-settings", undefined, { cookie: owner });
    assert.deepEqual(
      [settings.body.serviceId, settings.body.model, settings.body.queryEnabled, settings.body.status.ok],
      [services[0].id, "gemma3:4b", true, true],
      JSON.stringify(settings.body),
    );
    // The existing service is found again: never a second "Ollama".
    assert.equal((await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner })).body.chatModels[0].serviceId, services[0].id);
  });

  it("refuses an embedding-only model as chat model and stores nothing", async () => {
    const ollama = await startOllama(PULLED);
    const { owner, reg } = await start(ollama.url);
    const embedding = { provider: "openai-compatible", model: "bge-m3", serviceId: null, source: "ollama" };
    const refused = await mutate(owner, "POST", "/v1/admin/setup-wizard", {
      vectorStoreId: "chroma",
      embedding,
      createSample: false,
      chat: { model: "bge-m3", source: "ollama" },
    });
    assert.deepEqual([refused.status, refused.body.code], [422, "CHAT_MODEL_EMBEDDING_ONLY"], JSON.stringify(refused.body));
    assert.match(refused.body.message, /^bge-m3 is an embedding model: .* pull one first \(Ollama: ollama pull gemma3:4b\)\.$/);
    assert.deepEqual(refused.body.details.availableModels, ["gemma3:4b", "mistral:latest"]);
    assert.deepEqual([await reg.listChatServices(context), await reg.listEmbeddingServices(context)], [[], []]);
    assert.equal((await call("GET", "/v1/admin/setup-wizard", undefined, { cookie: owner })).body.required, true);

    // A model that is not pulled is refused as PUT /v1/admin/chat-settings refuses it.
    const missing = await mutate(owner, "POST", "/v1/admin/setup-wizard", wizardBody({ model: "qwen3:4b", source: "ollama" }));
    assert.deepEqual([missing.status, missing.body.code], [422, "CHAT_MODEL_MISSING"], JSON.stringify(missing.body));
    assert.deepEqual(await reg.listChatServices(context), []);

    const invalid = await mutate(owner, "POST", "/v1/admin/setup-wizard", wizardBody({ model: "gemma3:4b" }));
    assert.deepEqual([invalid.status, invalid.body.code], [400, "INVALID_REQUEST_BODY"]);
  });

  it("PUT /v1/admin/chat-settings refuses an embedding-only model, and the suggestions leave it out", async () => {
    const ollama = await startOllama(PULLED);
    const { owner, reg } = await start(null);
    // Not the server's Ollama (RAG_OLLAMA_URL is not set): recognized because its root answers /api/tags.
    const chat = await reg.createChatService(context, { displayName: "My Ollama", baseUrl: `${ollama.url}/v1` });
    await reg.createEmbeddingService(context, { displayName: "My Ollama", baseUrl: `${ollama.url}/v1` });

    const refused = await mutate(owner, "PUT", "/v1/admin/chat-settings", { serviceId: chat.id, model: "bge-m3" });
    assert.deepEqual([refused.status, refused.body.code], [422, "CHAT_MODEL_EMBEDDING_ONLY"], JSON.stringify(refused.body));
    assert.match(refused.body.message, /Choose a chat model of My Ollama/);
    assert.equal(await reg.getChatSettings(context), null);

    const saved = await mutate(owner, "PUT", "/v1/admin/chat-settings", { serviceId: chat.id, model: "mistral" });
    assert.deepEqual([saved.status, saved.body.warnings], [200, []], JSON.stringify(saved.body));

    const models = await call("GET", "/v1/admin/models", undefined, { cookie: owner });
    assert.equal(models.status, 200, JSON.stringify(models.body));
    assert.deepEqual(models.body.chatServices[0].models, ["gemma3:4b", "mistral:latest"]);
    assert.deepEqual(models.body.embeddingServices[0].models, ["bge-m3:latest"]);
  });
});
