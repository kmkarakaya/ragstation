import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, it } from "node:test";
import type { Request } from "express";
import { createApp } from "../src/app.js";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import type { CollectionRegistry, CreateCollectionInput } from "../src/collections/types.js";
import { config, type ResolvedConfig } from "../src/config.js";
import { createAdminAuthService } from "../src/http/adminAuth.js";
import { getHttpOperationTarget, type OperationalLogEvent } from "../src/observability/logger.js";
import {
  BUILTIN_SYSTEM_PROMPT,
  MAX_SYSTEM_PROMPT_CHARS,
  NO_ANSWER_SIGNAL,
  resolveSystemPrompt,
  storedSystemPrompt,
} from "../src/systemPrompts.js";
import { loginAs, mutate, seedAdminUsers } from "./helpers/authSession.js";

const tenantA = { tenantId: "tenant-a", userId: "alice", requestId: "r1" };
const tenantB = { tenantId: "tenant-b", userId: "bob", requestId: "r2" };
const defaultContext = { tenantId: "default", userId: "u", requestId: "r" };

const collectionInput: CreateCollectionInput = {
  displayName: "Docs",
  embeddingProvider: "builtin",
  embeddingModel: "m",
  distanceMetric: "l2",
  chunkSize: 500,
  chunkOverlap: 100,
  retrievalK: 5,
  retrievalDistanceThreshold: 1.2,
};

describe("system prompt resolution", () => {
  it("resolves collection, then tenant, then built-in", () => {
    assert.deepEqual(resolveSystemPrompt("mine", "tenant text"), { text: "mine", source: "collection" });
    assert.deepEqual(resolveSystemPrompt(undefined, "tenant text"), { text: "tenant text", source: "tenant" });
    assert.deepEqual(resolveSystemPrompt(null, null), { text: BUILTIN_SYSTEM_PROMPT, source: "builtin" });
    assert.deepEqual(resolveSystemPrompt("", ""), { text: BUILTIN_SYSTEM_PROMPT, source: "builtin" });
  });

  it("stores null for empty text or text equal to the default it follows, else the canonical text", () => {
    assert.equal(storedSystemPrompt(undefined, BUILTIN_SYSTEM_PROMPT), null);
    assert.equal(storedSystemPrompt(null, BUILTIN_SYSTEM_PROMPT), null);
    assert.equal(storedSystemPrompt("  \r\n ", BUILTIN_SYSTEM_PROMPT), null);
    assert.equal(storedSystemPrompt(BUILTIN_SYSTEM_PROMPT, BUILTIN_SYSTEM_PROMPT), null);
    assert.equal(storedSystemPrompt(`  ${BUILTIN_SYSTEM_PROMPT.replace(/\n/g, "\r\n")}\r\n`, BUILTIN_SYSTEM_PROMPT), null);
    assert.equal(storedSystemPrompt("You are a pirate.\r\nArr.\r\n", BUILTIN_SYSTEM_PROMPT), "You are a pirate.\nArr.");
  });

  it("the built-in prompt carries the no-answer signal and the language rule", () => {
    assert.ok(BUILTIN_SYSTEM_PROMPT.includes(NO_ANSWER_SIGNAL));
    assert.match(BUILTIN_SYSTEM_PROMPT, /language of the question/);
  });

  it("audit operation names for the tenant prompt routes", () => {
    const op = (method: string, path: string) => getHttpOperationTarget({ method, path } as Request)?.operation;
    assert.equal(op("PUT", "/v1/admin/chat-settings/system-prompt"), "chat_system_prompt_update");
    assert.equal(op("DELETE", "/v1/admin/chat-settings/system-prompt"), "chat_system_prompt_reset");
    assert.equal(op("PUT", "/v1/admin/chat-settings"), "chat_settings_update");
    assert.equal(op("DELETE", "/v1/admin/chat-settings"), "chat_settings_reset");
  });
});

describe("system prompt registry", () => {
  const registries: CollectionRegistry[] = [];
  afterEach(() => registries.splice(0).forEach((registry) => registry.close?.()));

  function registry() {
    const created = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    registries.push(created);
    return created;
  }

  it("creates a collection with or without its own prompt", async () => {
    const reg = registry();
    assert.equal((await reg.createCollection(tenantA, collectionInput)).systemPrompt, undefined);
    const withPrompt = await reg.createCollection(tenantA, { ...collectionInput, displayName: "Pirates", systemPrompt: "You are a pirate." });
    assert.equal(withPrompt.systemPrompt, "You are a pirate.");
    assert.equal((await reg.getVisibleCollection(tenantA, withPrompt.id))?.systemPrompt, "You are a pirate.");
  });

  it("updates the prompt: a value sets it, undefined leaves it, null clears it", async () => {
    const reg = registry();
    const created = await reg.createCollection(tenantA, collectionInput);
    assert.equal((await reg.updateCollection(tenantA, created.id, { systemPrompt: "Be brief." })).systemPrompt, "Be brief.");
    assert.equal((await reg.updateCollection(tenantA, created.id, { description: "x" })).systemPrompt, "Be brief.");
    assert.equal((await reg.updateCollection(tenantA, created.id, { systemPrompt: undefined })).systemPrompt, "Be brief.");
    assert.equal((await reg.updateCollection(tenantA, created.id, { systemPrompt: null })).systemPrompt, undefined);
  });

  it("stores the tenant default per tenant, upserts it and clears it", async () => {
    const reg = registry();
    assert.equal(await reg.getChatSystemPrompt(tenantA), null);
    const first = await reg.setChatSystemPrompt(tenantA, "First.");
    assert.equal(first.prompt, "First.");
    assert.equal(first.tenantId, "tenant-a");
    assert.equal(first.updatedBy, "alice");
    assert.ok(first.updatedAt);
    const second = await reg.setChatSystemPrompt({ ...tenantA, userId: "carol" }, "Second.");
    assert.equal(second.prompt, "Second.");
    assert.equal(second.updatedBy, "carol");
    assert.equal(await reg.getChatSystemPrompt(tenantB), null, "tenant isolation");
    await reg.setChatSystemPrompt(tenantB, "Prompt of B.");
    await reg.clearChatSystemPrompt(tenantA);
    assert.equal(await reg.getChatSystemPrompt(tenantA), null);
    assert.equal((await reg.getChatSystemPrompt(tenantB))?.prompt, "Prompt of B.");
    await reg.clearChatSystemPrompt(tenantA);
  });

  it("clearChatSettings leaves the tenant prompt alone", async () => {
    const reg = registry();
    const service = await reg.createChatService(tenantA, { displayName: "Ollama", baseUrl: "http://o/v1" });
    await reg.setChatSettings(tenantA, { serviceId: service.id, model: "m" });
    await reg.setChatSystemPrompt(tenantA, "Keep me.");
    await reg.clearChatSettings(tenantA);
    assert.equal(await reg.getChatSettings(tenantA), null);
    assert.equal((await reg.getChatSystemPrompt(tenantA))?.prompt, "Keep me.");
  });
});

describe("system prompt API", () => {
  let server: Server | undefined;
  let baseUrl = "";
  let logs: OperationalLogEvent[] = [];

  afterEach(async () => {
    logs = [];
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  async function start() {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    await seedAdminUsers(registry, [
      { username: "viewer", role: "viewer" },
      { username: "operator", role: "operator" },
      { username: "admin", role: "admin" },
    ]);
    const queries: Array<Record<string, any>> = [];
    const runtimeConfig: ResolvedConfig = { ...config, rateLimitEnabled: false, embedding: { ...config.embedding } };
    const app = createApp({
      runtimeConfig,
      registry,
      adminAuth: createAdminAuthService({ users: registry }),
      jobRunner: { start: () => {}, abort: () => false, drain: async () => {}, shutdown: async () => {} } as any,
      logEvent: (event) => { logs.push(event); },
      ragHandlers: {
        resolveReadableCollection: async (req: any) => registry.getVisibleCollection(defaultContext, req.params.collectionId),
        answerQuestion: async (_question: string, opts: any) => {
          queries.push(opts);
          return {
            answer: "stub",
            embeddingProvider: opts.embeddingProvider,
            embeddingModel: opts.embeddingModel,
            chatModel: opts.chatTarget.model,
            chatServiceId: opts.chatTarget.serviceId,
            distanceScoreThreshold: 1,
            sources: [],
          };
        },
      } as any,
      healthChecks: {
        checkChromaHealth: async () => ({ ok: true, latencyMs: 0, details: { collectionReadable: true, collectionCount: 1 } }),
        checkEmbeddingTarget: async (_cfg: ResolvedConfig, target: any) => ({
          provider: target.provider, model: target.model, configured: true, supported: true,
          reachable: true, authOk: true, modelListed: true, ok: true, latencyMs: 0,
        }),
      } as any,
    });
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    return {
      registry,
      queries,
      viewer: await loginAs(baseUrl, "viewer"),
      operator: await loginAs(baseUrl, "operator"),
      admin: await loginAs(baseUrl, "admin"),
    };
  }

  async function read(cookie: string, path: string) {
    const response = await fetch(`${baseUrl}${path}`, { headers: { cookie } });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  /** A state-changing request with a fresh action token; a role without the capability gets 403 at the token. */
  async function write(cookie: string, method: string, path: string, body?: unknown) {
    const tokenResponse = await fetch(`${baseUrl}/v1/admin/auth/action-token`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ method, path: path.split("?")[0] }),
    });
    if (tokenResponse.status === 403) return { status: 403, body: null as any };
    const response = await mutate(baseUrl, cookie, method, path, body);
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  async function collectionWithIndex(registry: CollectionRegistry) {
    const collection = await registry.createCollection(defaultContext, collectionInput);
    await registry.updateCollection(defaultContext, collection.id, {
      status: "ready",
      activePhysicalCollection: "docs-v1",
      activeVersion: "v1",
      activeEmbeddingProvider: "builtin",
      activeEmbeddingModel: "m",
    });
    return collection.id;
  }

  it("collection prompt: validated, role-checked, equal-to-default stored as none, reported with its source", async () => {
    const { registry, viewer, operator } = await start();
    const created = await write(operator, "POST", "/v1/admin/collections", {
      displayName: "Docs", embeddingModel: "m", systemPrompt: "You are a pirate.",
    });
    assert.equal(created.status, 201);
    const id = created.body.collection.id as string;

    const got = await read(viewer, `/v1/admin/collections/${id}`);
    assert.equal(got.body.collection.systemPrompt, "You are a pirate.");
    assert.equal(got.body.collection.effectiveSystemPrompt, "You are a pirate.");
    assert.equal(got.body.collection.systemPromptSource, "collection");

    const tooLong = await write(operator, "PATCH", `/v1/admin/collections/${id}`, { systemPrompt: "x".repeat(MAX_SYSTEM_PROMPT_CHARS + 1) });
    assert.equal(tooLong.status, 400);
    assert.equal(tooLong.body.code, "INVALID_REQUEST_BODY");
    assert.equal((await write(operator, "PATCH", `/v1/admin/collections/${id}`, { systemPrompt: "   " })).status, 400);
    assert.equal((await registry.getVisibleCollection(defaultContext, id))?.systemPrompt, "You are a pirate.", "a rejected patch changes nothing");

    assert.equal((await write(viewer, "PATCH", `/v1/admin/collections/${id}`, { systemPrompt: "Hijack." })).status, 403);

    const same = await write(operator, "PATCH", `/v1/admin/collections/${id}`, { systemPrompt: `${BUILTIN_SYSTEM_PROMPT}\n` });
    assert.equal(same.status, 200);
    assert.equal(same.body.collection.systemPrompt, undefined, "equal to the default: stored as none");
    assert.notEqual(same.body.collection.systemPromptSource, "collection");
    assert.equal(same.body.collection.systemPromptSource, "builtin");
    assert.equal(same.body.collection.effectiveSystemPrompt, BUILTIN_SYSTEM_PROMPT);

    const set = await write(operator, "PATCH", `/v1/admin/collections/${id}`, { systemPrompt: "Be a poet." });
    assert.equal(set.body.collection.systemPromptSource, "collection");
    const cleared = await write(operator, "PATCH", `/v1/admin/collections/${id}`, { systemPrompt: null });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.collection.systemPrompt, undefined);
    assert.equal(cleared.body.collection.systemPromptSource, "builtin");
  });

  it("the validation impact names a changed prompt as immediate, on create and on update, never as a re-index", async () => {
    const { registry, operator } = await start();
    const validate = async (path: string, body: unknown) => {
      const response = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { cookie: operator, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    };

    const onCreate = await validate("/v1/admin/collections/validate", {
      displayName: "Docs", embeddingModel: "m", systemPrompt: "You are a pirate.",
    });
    assert.equal(onCreate.status, 200);
    assert.ok(onCreate.body.impact.immediateFields.includes("systemPrompt"), "a new collection's prompt needs no re-index of its own");
    assert.equal(onCreate.body.impact.reindexFields.includes("systemPrompt"), false);

    const id = await collectionWithIndex(registry);

    const alone = await validate(`/v1/admin/collections/${id}/validate`, { systemPrompt: "Be a poet." });
    assert.deepEqual(alone.body.impact, {
      reindexRequired: false,
      immediateFields: ["systemPrompt"],
      reindexFields: [],
      note: "These settings are saved and take effect immediately without re-index.",
    });

    const withIndexedField = await validate(`/v1/admin/collections/${id}/validate`, { systemPrompt: "Be a poet.", chunkSize: 600 });
    assert.equal(withIndexedField.body.impact.reindexRequired, true);
    assert.deepEqual(withIndexedField.body.impact.immediateFields, ["systemPrompt"]);
    assert.deepEqual(withIndexedField.body.impact.reindexFields, ["chunkSize"]);

    assert.equal((await write(operator, "PATCH", `/v1/admin/collections/${id}`, { systemPrompt: "You are a pirate." })).status, 200);
    const again = await validate(`/v1/admin/collections/${id}/validate`, { systemPrompt: "You are a pirate." });
    assert.deepEqual(again.body.impact, {
      reindexRequired: false,
      immediateFields: [],
      reindexFields: [],
      note: "No indexed settings changed.",
    }, "sending the stored prompt back changes nothing");

    // A prompt equal to the default it follows is stored as none, so sending that text back is no change either.
    assert.equal((await write(operator, "PATCH", `/v1/admin/collections/${id}`, { systemPrompt: null })).status, 200);
    const followsDefault = await validate(`/v1/admin/collections/${id}/validate`, { systemPrompt: `${BUILTIN_SYSTEM_PROMPT}\n` });
    assert.deepEqual(followsDefault.body.impact.immediateFields, []);
  });

  it("audit rows say a system prompt changed, never what it says", async () => {
    const { operator, admin } = await start();
    const COLLECTION_TEXT = "Collection prompt: speak like a pirate, secret-phrase-one.";
    const TENANT_TEXT = "Tenant prompt: be terse, secret-phrase-two.";
    const created = await write(operator, "POST", "/v1/admin/collections", { displayName: "Docs", embeddingModel: "m" });
    const id = created.body.collection.id as string;

    assert.equal((await write(operator, "PATCH", `/v1/admin/collections/${id}`, { systemPrompt: COLLECTION_TEXT, retrievalK: 7 })).status, 200);
    assert.equal((await write(admin, "PUT", "/v1/admin/chat-settings/system-prompt", { systemPrompt: TENANT_TEXT })).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const collectionRow = logs.find((event) => event.operation === "collection_update" && event.status === "succeeded");
    assert.deepEqual(collectionRow?.details?.changedFields, ["retrievalK", "systemPrompt"]);
    assert.deepEqual(collectionRow?.details?.changes, { systemPrompt: "changed", retrievalK: { from: 5, to: 7 } });
    const tenantRow = logs.find((event) => event.operation === "chat_system_prompt_update" && event.status === "succeeded");
    assert.deepEqual(tenantRow?.details?.changedFields, ["systemPrompt"]);
    assert.deepEqual(tenantRow?.details?.changes, { systemPrompt: "changed" });

    const written = JSON.stringify(logs);
    assert.equal(written.includes("secret-phrase-one"), false);
    assert.equal(written.includes("secret-phrase-two"), false);
  });

  it("tenant prompt: admin only, source tenant after PUT, builtin after DELETE, kept by DELETE /chat-settings", async () => {
    const { registry, viewer, operator, admin } = await start();

    const initial = await read(viewer, "/v1/admin/chat-settings/system-prompt");
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.body, {
      systemPrompt: BUILTIN_SYSTEM_PROMPT,
      source: "builtin",
      builtinDefault: BUILTIN_SYSTEM_PROMPT,
      noAnswerSignal: NO_ANSWER_SIGNAL,
      maxLength: MAX_SYSTEM_PROMPT_CHARS,
      updatedBy: null,
      updatedAt: null,
    });

    assert.equal((await write(operator, "PUT", "/v1/admin/chat-settings/system-prompt", { systemPrompt: "x" })).status, 403);
    const noToken = await fetch(`${baseUrl}/v1/admin/chat-settings/system-prompt`, {
      method: "PUT",
      headers: { cookie: admin, "content-type": "application/json" },
      body: JSON.stringify({ systemPrompt: "x" }),
    });
    assert.equal(noToken.status, 403, "no action token");

    for (const bad of [{}, { systemPrompt: "" }, { systemPrompt: "x".repeat(MAX_SYSTEM_PROMPT_CHARS + 1) }, { systemPrompt: "x", extra: 1 }]) {
      const rejected = await write(admin, "PUT", "/v1/admin/chat-settings/system-prompt", bad);
      assert.equal(rejected.status, 400);
      assert.equal(rejected.body.code, "INVALID_REQUEST_BODY");
    }

    const put = await write(admin, "PUT", "/v1/admin/chat-settings/system-prompt", { systemPrompt: "  You are the house bot.  " });
    assert.equal(put.status, 200);
    assert.equal(put.body.source, "tenant");
    assert.equal(put.body.systemPrompt, "You are the house bot.");
    assert.equal(put.body.updatedBy, "admin");
    assert.ok(put.body.updatedAt);
    assert.equal((await read(viewer, "/v1/admin/chat-settings/system-prompt")).body.source, "tenant");

    // Turning answers off does not remove the tenant prompt.
    assert.equal((await write(admin, "DELETE", "/v1/admin/chat-settings")).status, 200);
    assert.equal((await read(viewer, "/v1/admin/chat-settings/system-prompt")).body.source, "tenant");

    // A collection without its own prompt reports the tenant prompt as effective; one with its own keeps it.
    const plain = await registry.createCollection(defaultContext, collectionInput);
    const own = await registry.createCollection(defaultContext, { ...collectionInput, displayName: "Own", systemPrompt: "Mine." });
    const plainView = (await read(viewer, `/v1/admin/collections/${plain.id}`)).body.collection;
    assert.equal(plainView.systemPromptSource, "tenant");
    assert.equal(plainView.effectiveSystemPrompt, "You are the house bot.");
    assert.equal((await read(viewer, `/v1/admin/collections/${own.id}`)).body.collection.systemPromptSource, "collection");

    // The built-in text itself is not stored: the tenant keeps following the built-in prompt.
    const builtinPut = await write(admin, "PUT", "/v1/admin/chat-settings/system-prompt", { systemPrompt: BUILTIN_SYSTEM_PROMPT });
    assert.equal(builtinPut.body.source, "builtin");
    assert.equal(await registry.getChatSystemPrompt(defaultContext), null);

    await write(admin, "PUT", "/v1/admin/chat-settings/system-prompt", { systemPrompt: "Again." });
    assert.equal((await write(operator, "DELETE", "/v1/admin/chat-settings/system-prompt")).status, 403);
    const deleted = await write(admin, "DELETE", "/v1/admin/chat-settings/system-prompt");
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.source, "builtin");
    assert.equal(deleted.body.systemPrompt, BUILTIN_SYSTEM_PROMPT);
    assert.equal(deleted.body.updatedAt, null);
  });

  it("query answers with the collection prompt, else the tenant prompt, else the built-in one; /v1/rag never shows prompts", async () => {
    const { registry, queries, admin } = await start();
    const service = await registry.createChatService(defaultContext, { displayName: "Ollama", baseUrl: "http://ollama.test/v1" });
    await registry.setChatSettings(defaultContext, { serviceId: service.id, model: "gemma3:4b" });
    const id = await collectionWithIndex(registry);
    const ask = async () => {
      const response = await fetch(`${baseUrl}/v1/rag/collections/${id}/query`, {
        method: "POST",
        headers: { cookie: admin, "content-type": "application/json" },
        body: JSON.stringify({ question: "hi" }),
      });
      assert.equal(response.status, 200);
    };

    await ask();
    assert.equal(queries.at(-1)?.systemPrompt, BUILTIN_SYSTEM_PROMPT);

    await registry.setChatSystemPrompt(defaultContext, "Tenant voice.");
    await ask();
    assert.equal(queries.at(-1)?.systemPrompt, "Tenant voice.");

    await registry.updateCollection(defaultContext, id, { systemPrompt: "Collection voice." });
    await ask();
    assert.equal(queries.at(-1)?.systemPrompt, "Collection voice.");

    for (const path of [`/v1/rag/collections/${id}`, "/v1/rag/collections", `/v1/rag/collections/${id}/ready`]) {
      const text = await (await fetch(`${baseUrl}${path}`, { headers: { cookie: admin } })).text();
      assert.doesNotMatch(text, /systemPrompt|Collection voice|Tenant voice/i, path);
    }
  });
});
