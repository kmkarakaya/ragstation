import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { requireVisibleRagCollection } from "../src/collections/resolveReadableCollection.js";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import type { CollectionRegistry, RagCollection } from "../src/collections/types.js";
import { config, type ResolvedConfig } from "../src/config.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";
import { normalizeAllowedOrigin } from "../src/http/accessKeyRoutes.js";
import { createAdminAuthService } from "../src/http/adminAuth.js";
import { openTestAdminAuth } from "./helpers/testAdminAuth.js";
import { seedAdminUsers, TEST_PASSWORD } from "./helpers/authSession.js";
import { waitFor } from "./helpers/waitFor.js";
import type { RequestContext } from "../src/http/requestContext.js";
import { isOriginAllowed, isSameOrigin } from "../src/http/ragAccess.js";
import type { IndexJobRunner } from "../src/indexing/jobRunner.js";
import type { OperationalLogEvent, OperationalLogStatus } from "../src/observability/logger.js";

const stubJobRunner = { start: () => {}, abort: async () => {}, drain: async () => {}, shutdown: async () => {} } as unknown as IndexJobRunner;
const tenantA: RequestContext = { tenantId: "tenant-a", userId: "admin", requestId: "r" };
const tenantB: RequestContext = { tenantId: "tenant-b", userId: "admin", requestId: "r" };
const SITE = "https://shop.example.com";

/** The users of the sign-in tests (tenant-a), added to the registry as in the admin panel. */
const USERS = [
  { username: "viewer", role: "viewer" as const, tenantId: "tenant-a" },
  { username: "operator", role: "operator" as const, tenantId: "tenant-a" },
  { username: "admin", role: "admin" as const, tenantId: "tenant-a" },
];

const builtinCollection = (displayName: string) => ({
  displayName,
  embeddingProvider: "builtin" as const,
  embeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL,
  distanceMetric: "l2" as const,
  chunkSize: 500,
  chunkOverlap: 100,
  retrievalK: 5,
  retrievalDistanceThreshold: 1,
});

describe("collection access keys in the registry", () => {
  it("creates, lists, updates, finds and deletes keys per tenant; deleting the collection deletes its keys", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    const collection = await registry.createCollection(tenantA, builtinCollection("Docs"));
    const key = await registry.createAccessKey(tenantA, collection.id, { name: "Shop", allowedOrigins: [SITE], maxRequestsPerMinute: 60 });
    assert.match(key.key, /^rsk_[A-Za-z0-9_-]{43}$/);
    assert.match(key.id, /^ak_[0-9a-f]{16}$/);
    assert.deepEqual(key.allowedOrigins, [SITE]);
    assert.equal(key.lastUsedAt, null);

    assert.deepEqual((await registry.listAccessKeys(tenantA, collection.id)).map((k) => k.id), [key.id]);
    assert.deepEqual(await registry.listAccessKeys(tenantB, collection.id), [], "another tenant sees none");
    assert.equal(await registry.getAccessKey(tenantB, key.id), null);
    await assert.rejects(() => registry.createAccessKey(tenantB, collection.id, { name: "x", allowedOrigins: [], maxRequestsPerMinute: 1 }));

    const updated = await registry.updateAccessKey(tenantA, key.id, { name: "Shop 2", allowedOrigins: [], maxRequestsPerMinute: 5 });
    assert.equal(updated.name, "Shop 2");
    assert.deepEqual(updated.allowedOrigins, []);
    assert.equal(updated.key, key.key, "the secret never changes");

    assert.equal((await registry.findAccessKeyBySecret(key.key))?.id, key.id);
    assert.equal(await registry.findAccessKeyBySecret("rsk_unknown"), null);
    await registry.touchAccessKey(key.id, "2026-11-27T10:00:00.000Z");
    assert.equal((await registry.getAccessKey(tenantA, key.id))?.lastUsedAt, "2026-11-27T10:00:00.000Z");

    const second = await registry.createAccessKey(tenantA, collection.id, { name: "App", allowedOrigins: [], maxRequestsPerMinute: 60 });
    await registry.deleteAccessKey(tenantA, second.id);
    await assert.rejects(() => registry.deleteAccessKey(tenantA, second.id));

    await registry.deleteCollection(tenantA, collection.id);
    assert.equal(await registry.findAccessKeyBySecret(key.key), null, "a deleted collection's keys stop working");
    registry.close?.();
  });
});

describe("allowed origins and same-origin checks", () => {
  it("normalizes website origins and rejects anything else", () => {
    assert.equal(normalizeAllowedOrigin("https://Shop.Example.com/"), "https://shop.example.com");
    assert.equal(normalizeAllowedOrigin("http://localhost:3040"), "http://localhost:3040");
    assert.equal(normalizeAllowedOrigin(" * "), "*");
    for (const bad of ["shop.example.com", "https://shop.example.com/path", "ftp://x.com", "https://x.com/?a=1", "https://u@x.com", "null"]) {
      assert.equal(normalizeAllowedOrigin(bad), null, bad);
    }
  });

  it("matches a page's origin against the request host or the public address, and keys against their websites", () => {
    assert.equal(isSameOrigin("http://localhost:3010", "localhost:3010", ""), true);
    assert.equal(isSameOrigin("https://rag.example.com", "127.0.0.1:3010", "https://rag.example.com"), true);
    assert.equal(isSameOrigin("https://evil.example.com", "localhost:3010", "https://rag.example.com"), false);
    assert.equal(isSameOrigin("null", "localhost:3010", ""), false);
    assert.equal(isOriginAllowed({ allowedOrigins: [SITE] }, "https://SHOP.example.com"), true);
    assert.equal(isOriginAllowed({ allowedOrigins: [SITE] }, "https://other.example.com"), false);
    assert.equal(isOriginAllowed({ allowedOrigins: ["*"] }, "null"), true);
    assert.equal(isOriginAllowed({ allowedOrigins: [] }, SITE), false);
  });
});

describe("the public RAG API with access keys", () => {
  let server: Server | undefined;
  let registry: SqliteRegistry | undefined;
  let baseUrl = "";
  let logs: OperationalLogEvent[] = [];
  /** A test's own retrieve (the default answers at once). */
  let retrieveOverride: ((options: any) => Promise<any>) | undefined;

  afterEach(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    registry?.close?.();
    registry = undefined;
    logs = [];
    retrieveOverride = undefined;
  });

  async function start(options: { overrides?: Partial<ResolvedConfig>; adminAuth?: boolean } = {}) {
    registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    if (options.adminAuth) await seedAdminUsers(registry, USERS);
    const runtimeConfig: ResolvedConfig = {
      ...config,
      chat: { ...config.chat },
      ...(options.overrides ?? {}),
    };
    // adminAuth: real sign-in with USERS; otherwise every request is an admin of its x-tenant-id.
    const adminAuth = options.adminAuth ? createAdminAuthService({ users: registry }) : openTestAdminAuth();
    const reg = registry;
    const app = createApp({
      runtimeConfig,
      registry: reg,
      jobRunner: stubJobRunner,
      adminAuth,
      logEvent: (event) => { logs.push(event); },
      ragHandlers: {
        resolveReadableCollection: async (req) =>
          requireVisibleRagCollection(reg, req.res!.locals.requestContext as RequestContext, req.params.collectionId as string),
        retrieveSources: async (question, options) => retrieveOverride
          ? retrieveOverride(options)
          : ({ distanceScoreThreshold: 1, sources: [{ content: "Answer text", sourcePath: "data/collections/x/a.md", distanceScore: 0.2 }] }),
        answerQuestion: async () => ({
          answer: "Written answer",
          embeddingProvider: "builtin",
          embeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL,
          chatServiceId: "llm-prod",
          chatModel: "big-model",
          distanceScoreThreshold: 1,
          sources: [{ content: "Answer text", sourcePath: "data/collections/x/a.md", distanceScore: 0.2 }],
        }),
      },
      healthChecks: {
        checkChromaHealth: async () => ({ ok: true, latencyMs: 0, details: { reachable: true, collectionReadable: true } }),
        checkEmbeddingTarget: async (_config, target) => ({
          provider: "builtin", model: target.model, configured: true, supported: true, downloaded: true, ok: true, latencyMs: 0,
        }),
        checkChatProvider: async () => ({ configured: false, baseUrl: null, model: null, reachable: false, authOk: false, modelListed: "unknown", ok: false, latencyMs: 0 }),
      },
    });
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    return { registry: reg, runtimeConfig };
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
    return { status: response.status, headers: response.headers, body };
  }

  async function seed(reg: CollectionRegistry, options: { allowedOrigins?: string[]; maxRequestsPerMinute?: number } = {}) {
    const own = await reg.createCollection(tenantA, builtinCollection("Docs"));
    await reg.updateCollection(tenantA, own.id, { status: "ready", activePhysicalCollection: "phys_own", activeVersion: "v1", activeEmbeddingProvider: "builtin", activeEmbeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL });
    const other = await reg.createCollection(tenantA, builtinCollection("Other"));
    const foreign = await reg.createCollection(tenantB, builtinCollection("Foreign"));
    const key = await reg.createAccessKey(tenantA, own.id, {
      name: "Shop",
      allowedOrigins: options.allowedOrigins ?? [SITE],
      maxRequestsPerMinute: options.maxRequestsPerMinute ?? 60,
    });
    return { own: own as RagCollection, other, foreign, key, bearer: { authorization: `Bearer ${key.key}` } };
  }

  it("a key reads only its collection, as its tenant, whatever the headers say", async () => {
    const { registry: reg } = await start();
    const { own, other, foreign, bearer } = await seed(reg);

    const list = await call("GET", "/v1/rag/collections", { headers: { ...bearer, "x-tenant-id": "tenant-b" } });
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.collections.map((c: any) => c.id), [own.id]);

    const retrieve = await call("POST", `/v1/rag/collections/${own.id}/retrieve`, { body: { question: "q" }, headers: bearer });
    assert.equal(retrieve.status, 200);
    assert.equal(retrieve.body.sources[0].content, "Answer text");

    for (const id of [other.id, foreign.id, "col_missing"]) {
      const denied = await call("POST", `/v1/rag/collections/${id}/retrieve`, { body: { question: "q" }, headers: bearer });
      assert.equal(denied.status, 404, id);
      assert.equal(denied.body.code, "COLLECTION_NOT_FOUND");
    }

    const ready = await call("GET", `/v1/rag/collections/${own.id}/ready`, { headers: bearer });
    assert.equal(ready.status, 200);
    assert.deepEqual(Object.keys(ready.body).sort(), ["activeVersion", "capabilities", "id", "status"], "a key gets the short readiness");
    assert.equal(ready.body.capabilities.retrieve, true);

    const wrong = await call("GET", "/v1/rag/collections", { headers: { authorization: "Bearer rsk_not-a-key" } });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.code, "ACCESS_KEY_INVALID");
    const emptyBearer = await call("GET", "/v1/rag/collections", { headers: { authorization: "Bearer" } });
    assert.equal(emptyBearer.status, 401);
    assert.equal(emptyBearer.body.code, "ACCESS_KEY_INVALID");
    // Another scheme (a proxy's Basic auth) is not an access key: the request is keyless, as without the header.
    const basic = await call("GET", "/v1/rag/collections", { headers: { authorization: "Basic abc", "x-tenant-id": "tenant-a" } });
    assert.equal(basic.status, 200);
  });

  it("paths match exactly: another spelling of a path neither escapes a key's collection nor its limit", async () => {
    const { registry: reg } = await start();
    const { own, other, bearer } = await seed(reg, { maxRequestsPerMinute: 10 });
    for (const path of [`/v1/rag/COLLECTIONS/${other.id}/retrieve`, `/V1/RAG/collections/${other.id}/retrieve`, `/v1/rag/Collections/${own.id}/retrieve`]) {
      const response = await call("POST", path, { body: { question: "q" }, headers: bearer });
      assert.equal(response.status, 404, path);
      assert.equal(response.body?.sources, undefined, path);
    }
    const ok = await call("POST", `/v1/rag/collections/${own.id}/retrieve`, { body: { question: "q" }, headers: bearer });
    assert.equal(ok.status, 200);
    // Requests that reach /v1/rag with the key count, refused ones too; /V1/RAG/... reaches nothing (no work, no count).
    assert.equal(ok.headers.get("x-ratelimit-remaining"), "7");
  });

  it("a key without a limit of its own sends no rate-limit headers, and gets the server's limit once that is on", async () => {
    const { registry: reg } = await start();
    const { own, key, bearer } = await seed(reg, { maxRequestsPerMinute: 0 });
    const response = await call("GET", `/v1/rag/collections/${own.id}`, { headers: bearer });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-ratelimit-limit"), String(config.rateLimitMaxRequestsPerWindow), "the server's limit is on in the shipped config");
    assert.ok(key.maxRequestsPerMinute === 0);
  });

  it("a key without a limit while the server has none sends no rate-limit headers", async () => {
    const { registry: reg } = await start({ overrides: { rateLimitEnabled: false, rateLimitMaxRequestsPerWindow: 0 } });
    const { own, bearer } = await seed(reg, { maxRequestsPerMinute: 0 });
    const response = await call("GET", `/v1/rag/collections/${own.id}`, { headers: bearer });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-ratelimit-limit"), null);
  });

  it("a key gets answers and sources, not which services and models serve the collection", async () => {
    const { registry: reg } = await start();
    const { own, bearer } = await seed(reg);
    const service = await reg.createChatService(tenantA, { displayName: "LLM prod", baseUrl: "http://llm.test/v1" });
    await reg.setChatSettings(tenantA, { serviceId: service.id, model: "big-model" });
    const hidden = ["activeVersion", "chatModel", "chatServiceId", "embeddingProvider", "embeddingModel", "embeddingServiceId"];

    const query = await call("POST", `/v1/rag/collections/${own.id}/query`, { body: { question: "q" }, headers: bearer });
    assert.equal(query.status, 200);
    assert.equal(query.body.answer, "Written answer");
    assert.equal(query.body.sources[0].content, "Answer text");
    assert.equal(query.body.collectionId, own.id);
    assert.ok(query.body.timings === undefined || typeof query.body.timings === "object");
    for (const field of hidden) assert.equal(field in query.body, false, `query ${field}`);

    const retrieve = await call("POST", `/v1/rag/collections/${own.id}/retrieve`, { body: { question: "q" }, headers: bearer });
    assert.equal(retrieve.status, 200);
    assert.deepEqual([retrieve.body.question, retrieve.body.sourceCount], ["q", 1]);
    for (const field of hidden) assert.equal(field in retrieve.body, false, `retrieve ${field}`);

    // The tenant's own clients (no key) still see them.
    const own2 = await call("POST", `/v1/rag/collections/${own.id}/query`, { body: { question: "q" }, headers: { "x-tenant-id": "tenant-a" } });
    assert.equal(own2.body.chatServiceId, "llm-prod");
    assert.equal(own2.body.activeVersion, "v1");
  });

  it("audit rows name the key and its website; admin rows the client address, which follows RAG_TRUST_PROXY", async () => {
    const { registry: reg } = await start({ overrides: { trustProxy: 1 } });
    const { own, bearer, key } = await seed(reg);
    const forwarded = { "x-forwarded-for": "203.0.113.7" };
    const retrieve = await call("POST", `/v1/rag/collections/${own.id}/retrieve`, {
      body: { question: "q" },
      headers: { ...bearer, origin: SITE, "user-agent": "ShopBot/1.0", ...forwarded },
    });
    assert.equal(retrieve.status, 200);
    const row = logs.find((event) => event.operation === "retrieve" && event.details?.method === "POST");
    assert.equal(row?.accessKeyId, key.id);
    assert.equal(row?.userId, undefined, "a key request has no user: the key says who it was");
    assert.equal(row?.details?.accessKeyName, "Shop");
    assert.equal(row?.details?.origin, SITE);
    assert.equal(row?.clientIp, undefined, "an end user's address is kept only with auditClientDetails");
    assert.equal(row?.details?.userAgent, undefined);
    assert.equal(JSON.stringify(row).includes(key.key), false, "never the secret");
    assert.equal(row?.details?.path, `/v1/rag/collections/${own.id}/retrieve`, "the full path");

    const created = await call("POST", `/v1/admin/collections/${own.id}/access-keys`, {
      body: { name: "App" },
      headers: { "x-tenant-id": "tenant-a", ...forwarded },
    });
    assert.equal(created.status, 201);
    assert.equal(logs.find((event) => event.operation === "access_key_create")?.clientIp, "203.0.113.7");

    // The audit log API filters by key and status; the retrieve row above was stored too.
    await reg.appendOperationalLog!({ tenantId: "tenant-a", operation: "query", status: "succeeded", accessKeyId: key.id });
    await reg.appendOperationalLog!({ tenantId: "tenant-a", operation: "query", status: "failed", accessKeyId: key.id });
    await reg.appendOperationalLog!({ tenantId: "tenant-a", operation: "query", status: "succeeded", accessKeyId: "ak_other" });
    const admin = { "x-tenant-id": "tenant-a" };
    const filtered = await call("GET", `/v1/admin/audit-log?accessKeyId=${key.id}&status=succeeded`, { headers: admin });
    assert.equal(filtered.status, 200);
    assert.deepEqual(filtered.body.auditLog.map((entry: any) => [entry.operation, entry.accessKeyId, entry.status]), [
      ["query", key.id, "succeeded"],
      ["retrieve", key.id, "succeeded"],
    ]);
    assert.equal(filtered.body.auditLog[1].details.accessKeyName, "Shop");
    // The keys seen in the log, for the panel's filter: current names, and the logged name of a deleted key.
    await reg.appendOperationalLog!({ tenantId: "tenant-a", operation: "query", status: "succeeded", accessKeyId: "ak_gone", details: { accessKeyName: "Old bot" } });
    await reg.appendOperationalLog!({ tenantId: "tenant-b", operation: "query", status: "succeeded", accessKeyId: "ak_foreign" });
    const keys = await call("GET", "/v1/admin/audit-log/access-keys", { headers: admin });
    assert.equal(keys.status, 200);
    assert.deepEqual(keys.body.accessKeys.map((entry: any) => [entry.id, entry.name, entry.deleted]), [
      ["ak_other", null, true],
      ["ak_gone", "Old bot", true],
      [key.id, "Shop", false],
    ]);
    const badStatus = await call("GET", "/v1/admin/audit-log?status=ok", { headers: admin });
    assert.equal(badStatus.status, 400);
    assert.equal(badStatus.body.code, "INVALID_REQUEST_BODY");
    for (const answered of ["maybe", "true,false", "true&answered=false"]) {
      const bad = await call("GET", `/v1/admin/audit-log?answered=${answered}`, { headers: admin });
      assert.equal(bad.status, 400, `answered=${answered}`);
      assert.equal(bad.body.code, "INVALID_REQUEST_BODY");
    }
    assert.equal((await call("GET", "/v1/admin/audit-log?answered=false", { headers: admin })).status, 200);
  });

  it("the audit settings add the question and the end user's address and agent, applied at once", async () => {
    const { registry: reg, runtimeConfig } = await start();
    const { own, bearer } = await seed(reg);
    const ask = (question: string) => call("POST", `/v1/rag/collections/${own.id}/retrieve`, {
      body: { question },
      headers: { ...bearer, "user-agent": "ShopBot/1.0" },
    });
    await ask("first question");
    runtimeConfig.auditQuestionText = true;
    runtimeConfig.auditClientDetails = true;
    await ask(`second ${"x".repeat(600)}`);
    const rows = logs.filter((event) => event.operation === "retrieve");
    assert.deepEqual([rows[0]!.details?.question, rows[0]!.clientIp, rows[0]!.details?.userAgent], [undefined, undefined, undefined]);
    assert.equal(String(rows[1]!.details?.question).length, 500);
    assert.ok(String(rows[1]!.details?.question).startsWith("second "));
    assert.ok(rows[1]!.clientIp);
    assert.equal(rows[1]!.details?.userAgent, "ShopBot/1.0");
  });

  it("without RAG_TRUST_PROXY a forwarded address is ignored", async () => {
    const { registry: reg } = await start();
    const { own } = await seed(reg);
    await call("POST", `/v1/admin/collections/${own.id}/access-keys`, {
      body: { name: "App" },
      headers: { "x-tenant-id": "tenant-a", "x-forwarded-for": "203.0.113.7" },
    });
    const created = logs.find((event) => event.operation === "access_key_create");
    const clientIp = created?.clientIp;
    assert.ok(clientIp && clientIp !== "203.0.113.7" && clientIp.endsWith("127.0.0.1"), JSON.stringify(created));
  });

  it("refused requests leave one access_denied row per reason, website and caller a minute, never the token", async () => {
    const { registry: reg } = await start();
    const { own, other, bearer, key } = await seed(reg);
    const denied = () => logs.filter((event) => event.operation === "access_denied");
    const wrongToken = "rsk_wrong_token_value";

    for (let i = 0; i < 100; i++) {
      const response = await call("POST", `/v1/rag/collections/${own.id}/retrieve`, {
        body: { question: "q" },
        headers: { authorization: `Bearer ${wrongToken}`, "x-tenant-id": "tenant-b" },
      });
      assert.equal(response.status, 401);
    }
    assert.equal(denied().length, 1, "a flood is one row a minute");
    const invalid = denied()[0]!;
    assert.deepEqual([invalid.status, invalid.errorCode, invalid.tenantId], ["rejected", "ACCESS_KEY_INVALID", "default"],
      "the tenant is never the caller's x-tenant-id");
    assert.match(String(invalid.details?.keyFingerprint), /^[0-9a-f]{8}$/);
    assert.equal(JSON.stringify(invalid).includes(wrongToken), false);
    assert.ok(invalid.clientIp, "a refusal keeps the address");

    await call("POST", `/v1/rag/collections/${own.id}/retrieve`, { body: { question: "q" }, headers: { ...bearer, origin: "https://evil.example.com" } });
    await call("POST", `/v1/rag/collections/${other.id}/retrieve`, { body: { question: "q" }, headers: bearer });
    await call("POST", `/v1/rag/collections/${own.id}/retrieve`, { body: { question: "q" }, headers: { origin: "https://evil.example.com" } });
    await call("OPTIONS", `/v1/rag/collections/${own.id}/retrieve`, { headers: { origin: SITE, "access-control-request-headers": "authorization" } });
    assert.deepEqual(denied().slice(1).map((event) => [event.errorCode, event.accessKeyId, event.tenantId, event.details?.origin]), [
      ["ACCESS_KEY_ORIGIN_NOT_ALLOWED", key.id, "tenant-a", "https://evil.example.com"],
      ["COLLECTION_NOT_FOUND", key.id, "tenant-a", undefined],
      ["ACCESS_KEY_REQUIRED", undefined, "default", "https://evil.example.com"],
    ], "a preflight is not a refusal");
    for (const event of denied()) assert.equal(JSON.stringify(event).includes(key.key), false);
  });

  it("sign-ins, wrong passwords, lockouts and sign-outs are audit rows without passwords", async () => {
    await start({ adminAuth: true });
    const login = (password: string) => call("POST", "/v1/admin/auth/login", { body: { username: "Admin", password } });
    const ok = await login(TEST_PASSWORD);
    assert.equal(ok.status, 200);
    const cookie = (ok.headers.get("set-cookie") ?? "").split(";")[0]!;
    await call("POST", "/v1/admin/auth/logout", { headers: { cookie } });

    for (let i = 0; i < 12; i++) await login("wrong password 123");
    const rows = logs.filter((event) => event.operation.startsWith("login") || event.operation === "logout");
    assert.deepEqual(rows.map((event) => [event.operation, event.status, event.userId, event.tenantId]), [
      ["login_succeeded", "succeeded", "admin", "tenant-a"],
      ["logout", "succeeded", "admin", "tenant-a"],
      ["login_failed", "failed", "admin", "default"],
      ["login_locked", "rejected", "admin", "default"],
    ], "repeated failures and lockouts are one row a minute each");
    assert.equal(rows[3]!.errorCode, "RATE_LIMIT_EXCEEDED");
    for (const row of rows) {
      assert.ok(row.clientIp);
      assert.equal(JSON.stringify(row).includes("wrong password"), false);
      assert.equal(JSON.stringify(row).includes(TEST_PASSWORD), false);
    }
  });

  it("rotating tokens still hits the address limit: at most 20 refusal rows a minute from one address", async () => {
    const { registry: reg } = await start();
    const { own } = await seed(reg);
    for (let i = 0; i < 50; i++) {
      await call("POST", `/v1/rag/collections/${own.id}/retrieve`, { body: { question: "q" }, headers: { authorization: `Bearer rsk_rotating_${i}` } });
    }
    const denied = logs.filter((event) => event.operation === "access_denied");
    assert.equal(denied.length, 20);
    assert.equal(denied[0]!.collectionId, undefined, "an unknown caller's path is a detail, not the collection's log");
    assert.equal(denied[0]!.details?.requestedCollection, own.id);
  });

  it("sign-out without a session leaves no row; names are kept without control characters", async () => {
    await start({ adminAuth: true });
    await call("POST", "/v1/admin/auth/logout");
    await call("POST", "/v1/admin/auth/login", { body: { username: "Evil\nName\u0000", password: "wrong password 123" } });
    const rows = logs.filter((event) => event.operation.startsWith("login") || event.operation === "logout");
    assert.deepEqual(rows.map((event) => [event.operation, event.userId]), [["login_failed", "evil?name?"]]);
  });

  it("a client that goes away leaves one 499 row with what was known by then", async () => {
    const { registry: reg } = await start();
    const { own, bearer } = await seed(reg);
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    retrieveOverride = (options) => new Promise((_resolve, reject) => {
      options.audit.k = 5;
      started();
      options.abortSignal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    const client = new AbortController();
    const pending = fetch(`${baseUrl}/v1/rag/collections/${own.id}/retrieve`, {
      method: "POST",
      headers: { ...bearer, "content-type": "application/json" },
      body: JSON.stringify({ question: "q" }),
      signal: client.signal,
    }).catch(() => null);
    await running;
    client.abort();
    await pending;
    // The row comes when the server notices the client is gone (src/observability/logger.ts writes it on the
    // response's close), which is after the client gave up: wait for the row, not for a fixed time.
    await waitFor(() => logs.some((event) => event.operation === "retrieve"), "the 499 row of the request the client hung up");
    const rows = logs.filter((event) => event.operation === "retrieve");
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0]!.status, rows[0]!.errorCode, rows[0]!.details?.statusCode, rows[0]!.details?.cause, rows[0]!.details?.k],
      ["failed", "CLIENT_CLOSED_REQUEST", 499, "client_closed", 5]);
  });

  it("a client past its limit: one rejected row a minute, the next one counts the rest", async () => {
    const { registry: reg } = await start();
    const { own, bearer } = await seed(reg, { maxRequestsPerMinute: 1 });
    for (let i = 0; i < 5; i++) {
      await call("POST", `/v1/rag/collections/${own.id}/retrieve`, { body: { question: "q" }, headers: bearer });
    }
    const rows = logs.filter((event) => event.operation === "retrieve");
    assert.deepEqual(rows.map((event) => [event.status, event.errorCode ?? null]), [
      ["succeeded", null],
      ["rejected", "RATE_LIMIT_EXCEEDED"],
    ], "4 refusals, one row");
    assert.equal(rows[1]!.message?.startsWith("Rate limit exceeded"), true);
    assert.equal(rows[1]!.accessKeyId !== undefined, true);
  });

  it("an admin request refused for want of a session names no user and no claimed tenant", async () => {
    await start({ adminAuth: true });
    const response = await call("POST", "/v1/admin/collections", {
      body: { displayName: "x" },
      headers: { "x-tenant-id": "tenant-b", "x-user-id": "someone-else" },
    });
    assert.equal(response.status, 401);
    const row = logs.find((event) => event.operation === "collection_create");
    assert.deepEqual([row?.status, row?.userId, row?.tenantId], ["failed", undefined, "default"]);

    // Anyone can send these: from one address at most 20 rows a minute.
    for (let i = 0; i < 40; i++) {
      await call("POST", "/v1/admin/collections", { body: { displayName: "x" }, headers: { "x-user-id": "u".repeat(5000) } });
    }
    const refused = logs.filter((event) => event.operation === "collection_create");
    assert.equal(refused.length, 20);
    assert.ok(refused.every((event) => event.userId === undefined));
  });

  it("a deleted key stops working at once and lastUsedAt records use", async () => {
    const { registry: reg } = await start();
    const { own, key, bearer } = await seed(reg);
    assert.equal((await call("GET", `/v1/rag/collections/${own.id}`, { headers: bearer })).status, 200);
    assert.ok((await reg.getAccessKey(tenantA, key.id))?.lastUsedAt);
    await reg.deleteAccessKey(tenantA, key.id);
    const after = await call("GET", `/v1/rag/collections/${own.id}`, { headers: bearer });
    assert.equal(after.status, 401);
  });

  it("CORS: preflights for keys, the key's websites only, and no keyless requests from other websites", async () => {
    const { registry: reg } = await start();
    const { own, bearer } = await seed(reg);
    const url = `/v1/rag/collections/${own.id}/retrieve`;

    const preflight = await call("OPTIONS", url, { headers: { origin: SITE, "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), SITE);
    assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /Authorization/);
    assert.equal(preflight.headers.get("access-control-allow-credentials"), null);

    const keylessPreflight = await call("OPTIONS", url, { headers: { origin: SITE, "access-control-request-method": "POST", "access-control-request-headers": "content-type" } });
    assert.equal(keylessPreflight.status, 204);
    assert.equal(keylessPreflight.headers.get("access-control-allow-origin"), null, "no key, no CORS");

    const allowed = await call("POST", url, { body: { question: "q" }, headers: { ...bearer, origin: SITE } });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get("access-control-allow-origin"), SITE);
    assert.match(allowed.headers.get("access-control-expose-headers") ?? "", /X-Request-Id/);
    assert.equal(allowed.headers.get("access-control-allow-credentials"), null);

    const badBody = await call("POST", url, { body: { question: "q", k: 99 }, headers: { ...bearer, origin: SITE } });
    assert.equal(badBody.status, 400);
    assert.equal(badBody.headers.get("access-control-allow-origin"), SITE, "errors after the key check are readable too");

    const otherSite = await call("POST", url, { body: { question: "q" }, headers: { ...bearer, origin: "https://evil.example.com" } });
    assert.equal(otherSite.status, 403);
    assert.equal(otherSite.body.code, "ACCESS_KEY_ORIGIN_NOT_ALLOWED");
    assert.equal(otherSite.headers.get("access-control-allow-origin"), "https://evil.example.com", "the reason is readable");

    const keyless = await call("POST", url, { body: { question: "q" }, headers: { origin: SITE } });
    assert.equal(keyless.status, 403);
    assert.equal(keyless.body.code, "ACCESS_KEY_REQUIRED");

    const ownPage = await call("POST", url, { body: { question: "q" }, headers: { origin: baseUrl, "x-tenant-id": "tenant-a" } });
    assert.equal(ownPage.status, 200, "the server's own pages work without a key");
    assert.equal(ownPage.headers.get("access-control-allow-origin"), null);

    const noOrigin = await call("POST", url, { body: { question: "q" }, headers: bearer });
    assert.equal(noOrigin.status, 200, "apps without an Origin need only the key");
  });

  it("a key's requests share its own limit (reads included) that headers cannot reach", async () => {
    const { registry: reg } = await start();
    const { own, key, bearer } = await seed(reg, { maxRequestsPerMinute: 2 });

    assert.equal((await call("GET", `/v1/rag/collections/${own.id}/ready`, { headers: bearer })).status, 200);
    // Another user with the key's tenant and a look-alike user id uses its own bucket.
    assert.equal((await call("POST", `/v1/rag/collections/${own.id}/retrieve`, { body: { question: "q" }, headers: { "x-tenant-id": "tenant-a", "x-user-id": `access-key:${key.id}` } })).status, 200);
    assert.equal((await call("POST", `/v1/rag/collections/${own.id}/retrieve`, { body: { question: "q" }, headers: { ...bearer, "x-user-id": "someone-else" } })).status, 200);
    const limited = await call("GET", "/v1/rag/collections", { headers: bearer });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("x-ratelimit-limit"), "2");
    assert.ok(limited.headers.get("retry-after"));
  });

  it("requireAccessKey: keyless requests need an admin session, and /ready keeps the tenant report for sessions", async () => {
    const { registry: reg } = await start({ adminAuth: true, overrides: { requireAccessKey: true } });
    const { own, bearer } = await seed(reg);

    const keyless = await call("GET", "/v1/rag/collections", { headers: { "x-tenant-id": "tenant-a" } });
    assert.equal(keyless.status, 401);
    assert.equal(keyless.body.code, "ACCESS_KEY_REQUIRED");
    const deniedRow = logs.find((event) => event.operation === "access_denied");
    assert.deepEqual([deniedRow?.errorCode, deniedRow?.tenantId], ["ACCESS_KEY_REQUIRED", "default"]);
    assert.equal((await call("GET", "/v1/rag/collections", { headers: bearer })).status, 200);

    const login = await call("POST", "/v1/admin/auth/login", { body: { username: "viewer", password: TEST_PASSWORD } });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const withSession = await call("GET", "/v1/rag/collections", { headers: { cookie, "x-tenant-id": "tenant-b" } });
    assert.equal(withSession.status, 200);
    assert.deepEqual(withSession.body.collections.map((c: any) => c.id).sort(), [own.id, (await reg.listVisibleCollections(tenantA)).find((c) => c.id !== own.id)!.id].sort(), "the session's tenant, not the header's");

    const anonymousReady = await call("GET", "/ready?details=true");
    assert.deepEqual(Object.keys(anonymousReady.body).sort(), ["message", "ready", "status"]);
    const sessionReady = await call("GET", "/ready", { headers: { cookie } });
    assert.ok(sessionReady.body.config, "an admin session gets the full summary");
  });

  it("admin API: only admins manage keys, with action tokens, validation, no-store and activity log entries", async () => {
    // With the key requirement turned off (Settings), so the server's warning about it is covered too.
    await start({ adminAuth: true, overrides: { requireAccessKey: false } });
    const login = async (username: string) => {
      const response = await call("POST", "/v1/admin/auth/login", { body: { username, password: TEST_PASSWORD } });
      return (response.headers.get("set-cookie") ?? "").split(";")[0]!;
    };
    const token = async (cookie: string, method: string, path: string) =>
      (await call("POST", "/v1/admin/auth/action-token", { body: { method, path }, headers: { cookie } })).body.actionToken as string;
    const collection = await registry!.createCollection(tenantA, builtinCollection("Docs"));
    const listPath = `/v1/admin/collections/${collection.id}/access-keys`;

    for (const role of ["viewer", "operator"]) {
      const cookie = await login(role);
      assert.equal((await call("GET", listPath, { headers: { cookie } })).status, 403, role);
      for (const variant of [listPath.replace("/v1/admin", "/V1/admin"), listPath.replace("/admin/", "/Admin/"), listPath.replace("access-keys", "Access-Keys")]) {
        const response = await call("GET", variant, { headers: { cookie } });
        assert.ok(response.status === 403 || response.status === 404, `${role} ${variant}: ${response.status}`);
        assert.equal(response.body?.accessKeys, undefined, "no keys through another spelling");
      }
    }

    const admin = await login("admin");
    const empty = await call("GET", listPath, { headers: { cookie: admin } });
    assert.deepEqual(empty.body.warnings.map((w: any) => w.code), ["ACCESS_KEY_NOT_REQUIRED", "NO_ACCESS_KEYS"]);
    // It says where the setting is changed: where the server runs, not in the admin panel.
    assert.match(empty.body.warnings[0].message, /Change it in the admin panel: Settings > Apps & websites > Public API needs an access key/);
    const noToken = await call("POST", listPath, { body: { name: "Shop" }, headers: { cookie: admin } });
    assert.equal(noToken.status, 403);

    const invalid = await call("POST", listPath, {
      body: { name: "Shop", allowedOrigins: ["shop.example.com"] },
      headers: { cookie: admin, "x-admin-action-token": await token(admin, "POST", listPath) },
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, "INVALID_REQUEST_BODY");

    const unlimited = await call("POST", listPath, {
      body: { name: "Shop", maxRequestsPerMinute: 0 },
      headers: { cookie: admin, "x-admin-action-token": await token(admin, "POST", listPath) },
    });
    assert.equal(unlimited.status, 400, "no unlimited key while the server limits requests");

    const created = await call("POST", listPath, {
      body: { name: "Shop", allowedOrigins: ["https://Shop.example.com/", SITE] },
      headers: { cookie: admin, "x-admin-action-token": await token(admin, "POST", listPath) },
    });
    assert.equal(created.status, 201);
    assert.equal(created.headers.get("cache-control"), "no-store");
    assert.deepEqual(created.body.accessKey.allowedOrigins, [SITE], "normalized and de-duplicated");
    assert.equal(created.body.accessKey.maxRequestsPerMinute, config.rateLimitMaxRequestsPerWindow);
    assert.match(created.body.accessKey.key, /^rsk_/);
    const keyId = created.body.accessKey.id as string;

    const listed = await call("GET", listPath, { headers: { cookie: admin } });
    assert.ok(listed.body.accessKeys[0].notes.some((note: string) => note.includes('reads only the collection "Docs"')));
    assert.ok(listed.body.accessKeys[0].notes.some((note: string) => note.includes(`${config.rateLimitMaxRequestsPerWindow} requests per minute in total`)));
    assert.equal(listed.headers.get("cache-control"), "no-store");
    assert.equal(listed.body.accessKeys[0].key, created.body.accessKey.key);

    const keyPath = `/v1/admin/access-keys/${keyId}`;
    const patched = await call("PATCH", keyPath, {
      body: { allowedOrigins: [] },
      headers: { cookie: admin, "x-admin-action-token": await token(admin, "PATCH", keyPath) },
    });
    assert.equal(patched.status, 200);
    // The key's texts are written from its new settings.
    assert.ok(patched.body.accessKey.notes.some((note: string) => /No web page may use it/.test(note)));
    assert.ok(patched.body.accessKey.notes.some((note: string) => /Apps outside a browser .* from anywhere/.test(note)));
    assert.deepEqual(patched.body.warnings.map((w: any) => w.code), ["ACCESS_KEY_NOT_REQUIRED"], "server warnings: the key requirement is off here");

    const anyWebsite = await call("PATCH", keyPath, {
      body: { allowedOrigins: ["*"] },
      headers: { cookie: admin, "x-admin-action-token": await token(admin, "PATCH", keyPath) },
    });
    assert.deepEqual(anyWebsite.body.accessKey.warnings.map((w: any) => w.code), ["ACCESS_KEY_ANY_WEBSITE"]);
    assert.ok(anyWebsite.body.accessKey.notes.some((note: string) => /any website/.test(note)));

    const deleted = await call("DELETE", keyPath, { headers: { cookie: admin, "x-admin-action-token": await token(admin, "DELETE", keyPath) } });
    assert.equal(deleted.status, 204);
    const missing = await call("DELETE", keyPath, { headers: { cookie: admin, "x-admin-action-token": await token(admin, "DELETE", keyPath) } });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, "ACCESS_KEY_NOT_FOUND");

    await new Promise((resolve) => setTimeout(resolve, 20));
    const entries = logs.filter((event) => event.operation.startsWith("access_key_") && event.status === "succeeded");
    assert.deepEqual(entries.map((event) => event.operation), ["access_key_create", "access_key_update", "access_key_update", "access_key_delete"]);
    assert.ok(entries.every((event) => event.collectionId === collection.id), "every entry belongs to the collection's activity log");
    assert.equal(entries[1]!.details?.accessKeyId, keyId);
  });

  /** An audit row as the MCP server writes one: operation `retrieve`, the tool in details, the key in its column. */
  async function mcpRow(reg: CollectionRegistry, event: {
    tenantId: string;
    accessKeyId?: string;
    collectionId?: string;
    status?: OperationalLogStatus;
    timestamp?: string;
    tool?: string;
    details?: Record<string, unknown>;
  }) {
    await reg.appendOperationalLog!({
      operation: "retrieve",
      status: event.status ?? "succeeded",
      timestamp: event.timestamp,
      tenantId: event.tenantId,
      accessKeyId: event.accessKeyId,
      collectionId: event.collectionId,
      details: { method: "POST", path: "/v1/rag/mcp", statusCode: 200, transport: "mcp", tool: event.tool ?? "ragstation_search", ...event.details },
    });
  }

  /** Any other key-authenticated call: the same operation, no transport. */
  async function plainRow(reg: CollectionRegistry, event: { tenantId: string; accessKeyId?: string; collectionId?: string }) {
    await reg.appendOperationalLog!({
      operation: "retrieve",
      status: "succeeded",
      tenantId: event.tenantId,
      accessKeyId: event.accessKeyId,
      collectionId: event.collectionId,
      details: { method: "POST", path: "/v1/rag/collections/x/retrieve", statusCode: 200 },
    });
  }

  it("counts each access key's MCP calls over the kept rows, scoped by tenant and by collection", async () => {
    const { registry: reg } = await start();
    const { own, other, foreign, key } = await seed(reg);
    const mcp = "/v1/rag/mcp";
    await mcpRow(reg, { tenantId: "tenant-a", accessKeyId: key.id, collectionId: own.id, timestamp: "2026-12-01T10:00:00.000Z" });
    await mcpRow(reg, { tenantId: "tenant-a", accessKeyId: key.id, collectionId: own.id, timestamp: "2026-12-02T10:00:00.000Z", tool: "ragstation_read_around" });
    await mcpRow(reg, { tenantId: "tenant-a", accessKeyId: key.id, collectionId: own.id, status: "failed", timestamp: "2026-12-03T10:00:00.000Z", tool: "ragstation_read_around" });
    await mcpRow(reg, { tenantId: "tenant-a", accessKeyId: key.id, collectionId: own.id, status: "rejected", timestamp: "2026-12-04T10:00:00.000Z" });
    // The same key in another collection of the tenant, and the same key id in another tenant.
    await mcpRow(reg, { tenantId: "tenant-a", accessKeyId: key.id, collectionId: other.id, timestamp: "2026-12-05T10:00:00.000Z" });
    await mcpRow(reg, { tenantId: "tenant-b", accessKeyId: key.id, collectionId: foreign.id, timestamp: "2026-12-06T10:00:00.000Z" });
    // Not MCP: the key's plain retrieve, and an MCP row of no key at all.
    await plainRow(reg, { tenantId: "tenant-a", accessKeyId: key.id, collectionId: own.id });
    await mcpRow(reg, { tenantId: "tenant-a", collectionId: own.id });
    // A key that no longer exists keeps its last logged name (details.accessKeyName, as the server writes it).
    await mcpRow(reg, {
      tenantId: "tenant-a", accessKeyId: "ak_gone", collectionId: own.id,
      timestamp: "2026-11-30T10:00:00.000Z", details: { accessKeyName: "Old bot" },
    });

    const response = await call("GET", "/v1/admin/audit-log/mcp-usage", { headers: { "x-tenant-id": "tenant-a" } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.body.logRetentionDays, config.logRetentionDays ?? null);
    // Newest last used first. A key whose only rows are not MCP calls is absent; the plain row above is the
    // listed key's own, so it adds nothing here (and no second entry).
    assert.deepEqual(response.body.mcpUsage.map((entry: any) => [entry.accessKeyId, entry.calls, entry.succeeded, entry.failed, entry.refused]), [
      [key.id, 5, 3, 1, 1],
      ["ak_gone", 1, 1, 0, 0],
    ]);
    assert.deepEqual(response.body.mcpUsage[0], {
      accessKeyId: key.id,
      name: "Shop",
      deleted: false,
      calls: 5,
      succeeded: 3,
      failed: 1,
      refused: 1,
      firstKeptAt: "2026-12-01T10:00:00.000Z",
      lastUsedAt: "2026-12-05T10:00:00.000Z",
    }, "the plain retrieve and the other tenant's rows are not counted");
    assert.deepEqual([response.body.mcpUsage[1].name, response.body.mcpUsage[1].deleted], ["Old bot", true]);

    // One collection: only its rows.
    const one = await call("GET", `/v1/admin/audit-log/mcp-usage?collectionId=${encodeURIComponent(own.id)}`, { headers: { "x-tenant-id": "tenant-a" } });
    assert.deepEqual(one.body.mcpUsage.map((entry: any) => [entry.accessKeyId, entry.calls]), [[key.id, 4], ["ak_gone", 1]]);
    assert.equal(one.body.mcpUsage[0].lastUsedAt, "2026-12-04T10:00:00.000Z");

    // Another tenant's own view: its key id and collection, nothing of tenant-a's.
    const other_tenant = await call("GET", "/v1/admin/audit-log/mcp-usage", { headers: { "x-tenant-id": "tenant-b" } });
    assert.deepEqual(other_tenant.body.mcpUsage.map((entry: any) => [entry.accessKeyId, entry.calls, entry.name, entry.deleted]), [[key.id, 1, null, true]]);

    // The collection filter is checked like the audit log's.
    const forbidden = await call("GET", `/v1/admin/audit-log/mcp-usage?collectionId=${encodeURIComponent(foreign.id)}`, { headers: { "x-tenant-id": "tenant-a" } });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.body.code, "COLLECTION_FORBIDDEN");
    const missing = await call("GET", "/v1/admin/audit-log/mcp-usage?collectionId=col_missing", { headers: { "x-tenant-id": "tenant-a" } });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, "COLLECTION_NOT_FOUND");
  });

  it("the MCP usage answer says how long a row is kept, and every signed-in role may read it", async () => {
    await start({ adminAuth: true, overrides: { logRetentionDays: 7 } });
    await registry!.appendOperationalLog!({
      operation: "retrieve", status: "succeeded", tenantId: "tenant-a", accessKeyId: "ak_1",
      details: { transport: "mcp" },
    });
    const login = async (username: string) => {
      const response = await call("POST", "/v1/admin/auth/login", { body: { username, password: TEST_PASSWORD } });
      return (response.headers.get("set-cookie") ?? "").split(";")[0]!;
    };
    const admin = await login("admin");
    const read = await call("GET", "/v1/admin/audit-log/mcp-usage", { headers: { cookie: admin } });
    assert.equal(read.status, 200);
    assert.equal(read.body.logRetentionDays, 7, "the window the count covers is stated");
    // A read like the other audit routes: no action token, and every role that may read the audit log may read this.
    for (const role of ["viewer", "operator", "admin"]) {
      assert.equal((await call("GET", "/v1/admin/audit-log/mcp-usage", { headers: { cookie: await login(role) } })).status, 200, role);
    }
    assert.equal((await call("GET", "/v1/admin/audit-log/mcp-usage")).status, 401, "no session, no numbers");
  });

  it("an empty log answers an empty list with the setting's window", async () => {
    const { registry: reg } = await start({ overrides: { logRetentionDays: null } });
    const response = await call("GET", "/v1/admin/audit-log/mcp-usage", { headers: { "x-tenant-id": "tenant-a" } });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.mcpUsage, []);
    assert.equal(response.body.logRetentionDays, null, "kept for ever: the setting says so");
    await reg.appendOperationalLog!({ operation: "retrieve", status: "succeeded", tenantId: "tenant-a", accessKeyId: "ak_1" });
    assert.deepEqual((await call("GET", "/v1/admin/audit-log/mcp-usage", { headers: { "x-tenant-id": "tenant-a" } })).body.mcpUsage, [],
      "a row without details.transport is not an MCP call");
  });

});
