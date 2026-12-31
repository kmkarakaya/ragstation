import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Request } from "express";
import { afterEach, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import { config, SETTING_DEFAULTS, type ResolvedConfig } from "../src/config.js";
import { createAdminAuthService } from "../src/http/adminAuth.js";
import { getHttpOperationTarget, type OperationalLogEvent } from "../src/observability/logger.js";
import { effectiveSettings, loadStoredSettings, SETTING_DEFINITIONS, validateSettingsChange } from "../src/settings.js";
import { seedAdminUsers, TEST_PASSWORD } from "./helpers/authSession.js";
import { addTestEmbeddingService } from "./helpers/chatChoice.js";
import { formatServiceEmbeddingDefault } from "../src/embeddings/defaultEmbeddingSetting.js";
import { describeSettings } from "../src/settings.js";

describe("settings (src/settings.ts)", () => {
  it("has a definition for every default, and valid defaults", () => {
    assert.deepEqual(SETTING_DEFINITIONS.map((definition) => definition.key).sort(), Object.keys(SETTING_DEFAULTS).sort());
    for (const definition of SETTING_DEFINITIONS) {
      const value = SETTING_DEFAULTS[definition.key];
      assert.ok(value === null ? definition.optional : definition.schema.safeParse(value).success, definition.key);
    }
  });

  it("validates a change as a whole: unknown keys, bad values and chunkOverlap >= chunkSize are refused", () => {
    const current = effectiveSettings([]);
    assert.deepEqual(validateSettingsChange(current, { rateLimitPerMinute: 0, publicBaseUrl: "https://rag.example.com/" }), [
      { key: "rateLimitPerMinute", value: 0 },
      { key: "publicBaseUrl", value: "https://rag.example.com" },
    ]);
    assert.throws(() => validateSettingsChange(current, { nope: 1 }), /nope: unknown setting/);
    assert.throws(() => validateSettingsChange(current, { retrievalK: 51 }), (error: any) => error.issues[0].key === "retrievalK" && /^Passages per search/.test(error.message));
    assert.throws(() => validateSettingsChange(current, { publicBaseUrl: "ftp://x" }), /Public address: Enter an http\(s\) address/);
    assert.throws(() => validateSettingsChange(current, { publicBaseUrl: "https://x.example/?a=1" }), /Public address/);
    assert.throws(() => validateSettingsChange(current, { chunkSize: 150 }), /Chunk overlap: must be smaller than the chunk size \(150\)/);
    assert.deepEqual(validateSettingsChange(current, { chunkSize: 150, chunkOverlap: 20 }).map((change) => change.key), ["chunkSize", "chunkOverlap"]);
    // null: back to the default (for an optional one: empty).
    assert.deepEqual(validateSettingsChange(current, { queueTimeoutMs: null, temperature: null }), [
      { key: "queueTimeoutMs", value: null },
      { key: "temperature", value: null },
    ]);
  });

  it("falls back to the default for a stored value that is no longer valid, and says so (the server still starts)", async () => {
    const logged: string[] = [];
    const runtimeConfig = structuredClone(config);
    await loadStoredSettings({
      listServerSettings: async () => [
        { key: "retrievalK", value: 500, updatedAt: "t", updatedBy: "u" },
        { key: "rateLimitPerMinute", value: 5, updatedAt: "t", updatedBy: "u" },
        { key: "gone", value: 1, updatedAt: "t", updatedBy: "u" },
      ],
      saveServerSettings: async () => {},
    }, runtimeConfig, (message) => logged.push(message));
    assert.equal(runtimeConfig.retrievalK, SETTING_DEFAULTS.retrievalK);
    assert.equal(runtimeConfig.rateLimitMaxRequestsPerWindow, 5);
    assert.equal(logged.length, 2);
    assert.match(logged[0], /retrievalK is ignored/);
  });

  it("the model defaults take catalog ids or empty, and saving rejects an unknown model", () => {
    const current = effectiveSettings([]);
    assert.deepEqual(validateSettingsChange(current, { defaultRerankModel: "Horizon-Labs/multilingual-reranker-small" }), [
      { key: "defaultRerankModel", value: "Horizon-Labs/multilingual-reranker-small" },
    ]);
    assert.deepEqual(validateSettingsChange(current, { defaultEmbeddingModel: "onnx-community/embeddinggemma-2-ONNX" }), [
      { key: "defaultEmbeddingModel", value: "onnx-community/embeddinggemma-2-ONNX" },
    ]);
    // Empty means: the built-in embedding default / no reranker.
    assert.deepEqual(validateSettingsChange(current, { defaultRerankModel: "", defaultEmbeddingModel: "" }), [
      { key: "defaultRerankModel", value: "" },
      { key: "defaultEmbeddingModel", value: "" },
    ]);
    assert.throws(
      () => validateSettingsChange(current, { defaultRerankModel: "not-a-model" }),
      (error: any) => error.issues[0].key === "defaultRerankModel" && /unknown reranker model/.test(error.message),
    );
    assert.throws(
      () => validateSettingsChange(current, { defaultEmbeddingModel: "not-a-model" }),
      (error: any) => error.issues[0].key === "defaultEmbeddingModel" && /unknown embedding model/.test(error.message),
    );
    assert.throws(
      () => validateSettingsChange(current, { defaultRerankModel: 5 }),
      (error: any) => error.issues[0].key === "defaultRerankModel",
    );
  });

  it("describeSettings lists service + model pairs as labelled options of the embedding default", () => {
    const pairValue = formatServiceEmbeddingDefault("ollama-office-a1b2c3", "bge-m3");
    const described = describeSettings([], {
      embeddingServicePairs: [{ serviceId: "ollama-office-a1b2c3", serviceName: "Office Ollama", model: "bge-m3" }],
    });
    const entry = described.groups.flatMap((group) => group.settings).find((setting) => setting.key === "defaultEmbeddingModel") as any;
    assert.ok(entry.options.includes(pairValue), "the pair is an option");
    assert.equal(entry.optionLabels[pairValue], "Office Ollama · bge-m3");
    // A saved value whose target is gone stays an option, so the dropdown can show what is saved.
    const withMissing = describeSettings(
      [{ key: "defaultEmbeddingModel", value: "service:gone-x1y2z3:bge-m3", updatedAt: "t", updatedBy: "u" }],
      { embeddingServicePairs: [] },
    );
    const missingEntry = withMissing.groups.flatMap((group) => group.settings).find((setting) => setting.key === "defaultEmbeddingModel") as any;
    assert.ok(missingEntry.options.includes("service:gone-x1y2z3:bge-m3"));
  });

  it("the model settings keep a stored value at startup even before the model catalog loads", async () => {
    // effectiveSettings runs before createLocalModelService fills the catalog of added models; the schema checks
    // the shape only (strictness is save-time), so a valid stored value is never dropped there.
    const runtimeConfig = structuredClone(config);
    await loadStoredSettings({
      listServerSettings: async () => [
        { key: "defaultRerankModel", value: "Horizon-Labs/multilingual-reranker-small", updatedAt: "t", updatedBy: "u" },
      ],
      saveServerSettings: async () => {},
    }, runtimeConfig, () => {});
    assert.equal(runtimeConfig.collectionDefaults.defaultRerankModel, "Horizon-Labs/multilingual-reranker-small");
  });
});

describe("settings API (GET/PUT /v1/admin/settings)", () => {
  let server: Server | undefined;
  let registry: SqliteRegistry | undefined;
  let baseUrl = "";
  let runtimeConfig: ResolvedConfig;
  let logs: OperationalLogEvent[] = [];

  afterEach(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    registry?.close?.();
    registry = undefined;
    logs = [];
  });

  async function start() {
    registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    await seedAdminUsers(registry, [{ username: "viewer", role: "viewer" }, { username: "operator", role: "operator" }, { username: "admin", role: "admin" }]);
    runtimeConfig = structuredClone(config);
    let pumped = 0;
    const app = createApp({
      runtimeConfig,
      registry,
      adminAuth: createAdminAuthService({ users: registry }),
      jobRunner: { start: () => {}, abort: async () => {}, drain: async () => {}, shutdown: async () => {}, pump: () => { pumped += 1; } } as any,
      logEvent: (event) => { logs.push(event); },
    });
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    return { pumped: () => pumped };
  }

  async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  const login = async (username: string) => {
    const response = await fetch(`${baseUrl}/v1/admin/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password: TEST_PASSWORD }),
    });
    return (response.headers.get("set-cookie") ?? "").split(";")[0];
  };
  const putBody = async (cookie: string, body: unknown) => {
    const token = (await call("POST", "/v1/admin/auth/action-token", { method: "PUT", path: "/v1/admin/settings" }, { cookie })).body.actionToken;
    return call("PUT", "/v1/admin/settings", body, { cookie, "x-admin-action-token": token ?? "" });
  };
  const put = (cookie: string, values: Record<string, unknown>) => putBody(cookie, { values });
  const setting = (body: any, key: string) => body.groups.flatMap((group: any) => group.settings).find((entry: any) => entry.key === key);

  it("lets everyone read, only admins change; a change applies at once without a restart", async () => {
    const { pumped } = await start();
    const viewer = await login("viewer");
    const operator = await login("operator");
    const admin = await login("admin");

    const read = await call("GET", "/v1/admin/settings", undefined, { cookie: viewer });
    assert.equal(read.status, 200);
    assert.deepEqual(read.body.groups.map((group: any) => group.title), ["Apps & websites", "Load", "Uploads", "New collections", "Answers", "Housekeeping", "Audit log"]);
    const limit = setting(read.body, "rateLimitPerMinute");
    assert.deepEqual([limit.value, limit.default, limit.isDefault, limit.updatedBy], [60, 60, true, null]);
    assert.equal(setting(read.body, "requireAccessKey").value, true);

    assert.equal((await put(viewer, { rateLimitPerMinute: 5 })).status, 403);
    assert.equal((await put(operator, { rateLimitPerMinute: 5 })).status, 403);
    assert.equal((await call("PUT", "/v1/admin/settings", { values: { rateLimitPerMinute: 5 } }, { cookie: admin })).status, 403, "action token required");

    const bad = await put(admin, { rateLimitPerMinute: -1, chunkSize: 100 });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.body.details.issues.map((issue: any) => issue.key), ["rateLimitPerMinute"]);
    assert.equal(runtimeConfig.rateLimitMaxRequestsPerWindow, 60, "a refused change changes nothing");

    const saved = await put(admin, { rateLimitPerMinute: 5, maxConcurrentIndexJobs: 4, maxUploadFileSizeMb: 2, publicBaseUrl: "https://rag.example.com/", temperature: 0.3 });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.changed, ["rateLimitPerMinute", "maxConcurrentIndexJobs", "maxUploadFileSizeMb", "publicBaseUrl", "temperature"]);
    assert.deepEqual([setting(saved.body, "rateLimitPerMinute").value, setting(saved.body, "rateLimitPerMinute").updatedBy], [5, "admin"]);
    // Live: the shared config every reader uses, and waiting index jobs get a nudge.
    assert.equal(runtimeConfig.rateLimitMaxRequestsPerWindow, 5);
    assert.equal(runtimeConfig.maxConcurrentIndexJobs, 4);
    assert.equal(runtimeConfig.uploadMaxFileSizeBytes, 2 * 1024 * 1024);
    assert.equal(runtimeConfig.publicBaseUrl, "https://rag.example.com");
    assert.equal(runtimeConfig.chat.temperature, 0.3);
    assert.equal(pumped(), 1);
    assert.equal((await call("GET", "/v1/admin/server-info", undefined, { cookie: viewer })).body.uploads.maxFileSizeBytes, 2 * 1024 * 1024);

    // Back to the default with null; the stored row is gone.
    const reset = await put(admin, { rateLimitPerMinute: null, temperature: null });
    assert.equal(setting(reset.body, "rateLimitPerMinute").isDefault, true);
    assert.equal(runtimeConfig.rateLimitMaxRequestsPerWindow, 60);
    assert.equal(runtimeConfig.chat.temperature, undefined);
    assert.deepEqual((await registry!.listServerSettings()).map((entry) => entry.key).sort(), ["maxConcurrentIndexJobs", "maxUploadFileSizeMb", "publicBaseUrl"]);

    // A restart (a new config read from the registry) keeps the saved values.
    const restarted = structuredClone(config);
    await loadStoredSettings(registry, restarted, () => {});
    assert.equal(restarted.maxConcurrentIndexJobs, 4);

    await new Promise((resolve) => setTimeout(resolve, 20));
    const audit = logs.find((event) => event.operation === "settings_update" && event.status === "succeeded");
    assert.ok(audit, "the change is in the audit log");
    assert.deepEqual(audit!.details?.changedSettings, ["rateLimitPerMinute", "maxConcurrentIndexJobs", "maxUploadFileSizeMb", "publicBaseUrl", "temperature"]);
    assert.equal(getHttpOperationTarget({ method: "PUT", path: "/v1/admin/settings" } as Request)?.operation, "settings_update");
  });

  it("refuses a body with a field other than values and saves nothing", async () => {
    await start();
    const admin = await login("admin");

    const refused = await putBody(admin, { values: { rateLimitPerMinute: 5 }, dryRun: true });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.code, "INVALID_REQUEST_BODY");
    assert.ok(Array.isArray(refused.body.details.issues), "the issue list names the field");
    // A key this route does not know is an `unrecognized_keys` issue: it names the key, not a path.
    assert.ok(
      refused.body.details.issues.some((issue: any) => JSON.stringify(issue).includes("dryRun")),
      "the issue names the field that is not allowed",
    );
    assert.equal(runtimeConfig.rateLimitMaxRequestsPerWindow, 60, "a refused change changes nothing");
    assert.deepEqual(await registry!.listServerSettings(), [], "nothing was saved");

    // A body with nothing but the unknown field, and a body with no values at all, are refused the same way.
    const onlyUnknown = await putBody(admin, { dryRun: true });
    assert.equal(onlyUnknown.status, 400);
    assert.equal(onlyUnknown.body.code, "INVALID_REQUEST_BODY");
    assert.ok(Array.isArray(onlyUnknown.body.details.issues), "the issue list names the field");
    const noValues = await putBody(admin, {});
    assert.equal(noValues.status, 400);
    assert.equal(noValues.body.code, "INVALID_REQUEST_BODY");
    assert.match(noValues.body.message, /Send \{ values:/, "a body without values is told what to send");
    assert.equal(runtimeConfig.rateLimitMaxRequestsPerWindow, 60, "nothing of the three is saved");
    assert.deepEqual(await registry!.listServerSettings(), [], "nothing was saved");

    assert.equal((await put(admin, { rateLimitPerMinute: 5 })).status, 200, "the same change goes with only values");
    assert.equal(runtimeConfig.rateLimitMaxRequestsPerWindow, 5);
  });

  it("audit rows carry the old and new effective value of every changed setting; null records the default", async () => {
    await start();
    const admin = await login("admin");
    await put(admin, { rateLimitPerMinute: 5, publicBaseUrl: "https://rag.example.com/", requireAccessKey: false });
    // requireAccessKey sent again with its current value is no change.
    await put(admin, { rateLimitPerMinute: null, publicBaseUrl: "https://rag2.example.com", temperature: 0.3, requireAccessKey: false });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const rows = logs.filter((event) => event.operation === "settings_update" && event.status === "succeeded");
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0]!.details?.changes, {
      rateLimitPerMinute: { from: 60, to: 5 },
      publicBaseUrl: { from: SETTING_DEFAULTS.publicBaseUrl, to: "https://rag.example.com" },
      requireAccessKey: { from: true, to: false },
    });
    assert.deepEqual(rows[1]!.details?.changedSettings, ["rateLimitPerMinute", "publicBaseUrl", "temperature"]);
    assert.deepEqual(rows[1]!.details?.changes, {
      rateLimitPerMinute: { from: 5, to: 60 },
      publicBaseUrl: { from: "https://rag.example.com", to: "https://rag2.example.com" },
      temperature: { from: SETTING_DEFAULTS.temperature, to: 0.3 },
    });
  });

  it("saves one change at a time, so two that are valid alone cannot add up to an invalid result", async () => {
    await start();
    const admin = await login("admin");
    const [a, b] = await Promise.all([
      put(admin, { chunkSize: 1000, chunkOverlap: 900 }),
      put(admin, { chunkSize: 800 }),
    ]);
    assert.deepEqual([a.status, b.status], [200, 400], "the second is checked against the first one's result");
    assert.equal(runtimeConfig.chunkSize, 1000);
    assert.equal(runtimeConfig.chunkOverlap, 900);
  });

  it("turning off the access key requirement opens the public API at once", async () => {
    await start();
    const admin = await login("admin");
    assert.equal((await call("GET", "/v1/rag/collections")).status, 401, "a key is needed by default");
    await put(admin, { requireAccessKey: false });
    assert.equal((await call("GET", "/v1/rag/collections")).status, 200);
  });

  it("the audit settings are off by default, in their own group", async () => {
    assert.equal(SETTING_DEFAULTS.auditQuestionText, false);
    assert.equal(SETTING_DEFAULTS.auditClientDetails, false);
    for (const key of ["auditQuestionText", "auditClientDetails"]) {
      const definition = SETTING_DEFINITIONS.find((entry) => entry.key === key);
      assert.deepEqual([definition?.group, definition?.type], ["audit", "boolean"], key);
    }
  });

  it("maxSearchFiles is 20 by default, in Apps & websites, bounded 1 to 200, and applies at once", async () => {
    assert.equal(SETTING_DEFAULTS.maxSearchFiles, 20);
    const definition = SETTING_DEFINITIONS.find((entry) => entry.key === "maxSearchFiles");
    assert.deepEqual([definition?.group, definition?.type, definition?.min, definition?.max], ["apps", "integer", 1, 200]);
    await start();
    const admin = await login("admin");
    const read = await call("GET", "/v1/admin/settings", undefined, { cookie: admin });
    assert.ok(read.body.groups.find((group: any) => group.id === "apps").settings.some((entry: any) => entry.key === "maxSearchFiles"));
    assert.deepEqual([setting(read.body, "maxSearchFiles").value, setting(read.body, "maxSearchFiles").default], [20, 20]);

    assert.equal((await put(admin, { maxSearchFiles: 0 })).status, 400);
    assert.equal((await put(admin, { maxSearchFiles: 201 })).status, 400);
    assert.equal(runtimeConfig.maxSearchFiles, 20, "a refused change changes nothing");

    await put(admin, { maxSearchFiles: 50 });
    assert.equal(runtimeConfig.maxSearchFiles, 50);
    await put(admin, { maxSearchFiles: null });
    assert.equal(runtimeConfig.maxSearchFiles, 20);
  });

  it("hybridSearch is on by default, in New collections, and a change reaches the create defaults at once", async () => {
    assert.equal(SETTING_DEFAULTS.hybridSearch, true);
    const definition = SETTING_DEFINITIONS.find((entry) => entry.key === "hybridSearch");
    assert.deepEqual([definition?.group, definition?.type, definition?.label], ["collections", "boolean", "Hybrid search"]);
    await start();
    const admin = await login("admin");
    const read = await call("GET", "/v1/admin/settings", undefined, { cookie: admin });
    assert.ok(read.body.groups.find((group: any) => group.id === "collections").settings.some((entry: any) => entry.key === "hybridSearch"));
    assert.equal((await call("GET", "/v1/admin/config/defaults", undefined, { cookie: admin })).body.collectionDefaults.hybridSearch, true);

    await put(admin, { hybridSearch: false });
    assert.equal(runtimeConfig.collectionDefaults.hybridSearch, false);
    assert.equal((await call("GET", "/v1/admin/config/defaults", undefined, { cookie: admin })).body.collectionDefaults.hybridSearch, false);
    assert.equal((await put(admin, { hybridSearch: "yes" })).status, 400);
    await put(admin, { hybridSearch: null });
    assert.equal(runtimeConfig.collectionDefaults.hybridSearch, true);
  });

  it("neighbourPassages is on by default, in New collections, and a change reaches the create defaults at once", async () => {
    assert.equal(SETTING_DEFAULTS.neighbourPassages, true);
    const definition = SETTING_DEFINITIONS.find((entry) => entry.key === "neighbourPassages");
    assert.deepEqual([definition?.group, definition?.type, definition?.label], ["collections", "boolean", "Neighbouring passages"]);
    await start();
    const admin = await login("admin");
    const read = await call("GET", "/v1/admin/settings", undefined, { cookie: admin });
    assert.ok(read.body.groups.find((group: any) => group.id === "collections").settings.some((entry: any) => entry.key === "neighbourPassages"));
    assert.equal((await call("GET", "/v1/admin/config/defaults", undefined, { cookie: admin })).body.collectionDefaults.neighbourPassages, true);

    await put(admin, { neighbourPassages: false });
    assert.equal(runtimeConfig.collectionDefaults.neighbourPassages, false);
    assert.equal((await call("GET", "/v1/admin/config/defaults", undefined, { cookie: admin })).body.collectionDefaults.neighbourPassages, false);
    assert.equal((await put(admin, { neighbourPassages: "yes" })).status, 400);
    await put(admin, { neighbourPassages: null });
    assert.equal(runtimeConfig.collectionDefaults.neighbourPassages, true);
  });

  it("defaultRerankModel is empty (no reranker) by default, and a change reaches the create defaults at once", async () => {
    assert.equal(SETTING_DEFAULTS.defaultRerankModel, "");
    const definition = SETTING_DEFINITIONS.find((entry) => entry.key === "defaultRerankModel");
    assert.deepEqual([definition?.group, definition?.type], ["collections", "choice"]);
    await start();
    const admin = await login("admin");
    const read = await call("GET", "/v1/admin/settings", undefined, { cookie: admin });
    const entry = setting(read.body, "defaultRerankModel");
    assert.equal(entry.value, "");
    // The options come from the server's live catalog, empty first; the panel keeps no list of its own.
    assert.equal(entry.options[0], "");
    assert.ok(entry.options.includes("Horizon-Labs/multilingual-reranker-small"));
    assert.equal(entry.emptyOptionLabel, "No reranker");
    assert.equal((await call("GET", "/v1/admin/config/defaults", undefined, { cookie: admin })).body.modelDefaults.rerankModel, "");

    await put(admin, { defaultRerankModel: "Horizon-Labs/multilingual-reranker-small" });
    assert.equal(runtimeConfig.collectionDefaults.defaultRerankModel, "Horizon-Labs/multilingual-reranker-small");
    assert.equal(
      (await call("GET", "/v1/admin/config/defaults", undefined, { cookie: admin })).body.modelDefaults.rerankModel,
      "Horizon-Labs/multilingual-reranker-small",
    );
    assert.equal((await put(admin, { defaultRerankModel: "not-a-model" })).status, 400);
    await put(admin, { defaultRerankModel: null });
    assert.equal(runtimeConfig.collectionDefaults.defaultRerankModel, "");
  });

  it("defaultEmbeddingModel is empty (the built-in default) by default, and a change reaches the create defaults at once", async () => {
    assert.equal(SETTING_DEFAULTS.defaultEmbeddingModel, "");
    const definition = SETTING_DEFINITIONS.find((entry) => entry.key === "defaultEmbeddingModel");
    assert.deepEqual([definition?.group, definition?.type], ["collections", "choice"]);
    await start();
    const admin = await login("admin");
    const read = await call("GET", "/v1/admin/settings", undefined, { cookie: admin });
    const entry = setting(read.body, "defaultEmbeddingModel");
    assert.equal(entry.value, "");
    assert.equal(entry.options[0], "");
    assert.ok(entry.options.includes("onnx-community/embeddinggemma-2-ONNX"));
    assert.equal((await call("GET", "/v1/admin/config/defaults", undefined, { cookie: admin })).body.modelDefaults.embeddingModel, "onnx-community/embeddinggemma-2-ONNX");

    // The only catalog embedding model is the built-in one; the value round-trips and the create default follows it.
    await put(admin, { defaultEmbeddingModel: "onnx-community/embeddinggemma-2-ONNX" });
    assert.equal(runtimeConfig.collectionDefaults.defaultEmbeddingModel, "onnx-community/embeddinggemma-2-ONNX");
    assert.equal((await put(admin, { defaultEmbeddingModel: "not-a-model" })).status, 400);
    await put(admin, { defaultEmbeddingModel: null });
    assert.equal(runtimeConfig.collectionDefaults.defaultEmbeddingModel, "");
  });

  it("defaultEmbeddingModel accepts a service + model pair when the service exists, refuses one when not", async () => {
    await start();
    const admin = await login("admin");
    const service = await addTestEmbeddingService(registry!, { displayName: "Office Ollama" });
    const pairValue = formatServiceEmbeddingDefault(service.id, "bge-m3");

    // An unknown service is refused with an issue on the setting.
    const unknown = await put(admin, { defaultEmbeddingModel: formatServiceEmbeddingDefault("no-such-service-a1b2c3", "bge-m3") });
    assert.equal(unknown.status, 400);
    assert.match(JSON.stringify(unknown.body), /unknown embedding service/);

    // A malformed value is refused too.
    assert.equal((await put(admin, { defaultEmbeddingModel: "service:no-model-part" })).status, 400);

    // An existing service + model pair round-trips, and the create defaults resolve to the triple.
    assert.equal((await put(admin, { defaultEmbeddingModel: pairValue })).status, 200);
    assert.equal(runtimeConfig.collectionDefaults.defaultEmbeddingModel, pairValue);
    const defaults = (await call("GET", "/v1/admin/config/defaults", undefined, { cookie: admin })).body.modelDefaults;
    assert.equal(defaults.embeddingProvider, "openai-compatible");
    assert.equal(defaults.embeddingModel, "bge-m3");
    assert.equal(defaults.embeddingServiceId, service.id);
    assert.equal(defaults.embeddingServiceName, "Office Ollama");
    assert.equal(defaults.embeddingDefaultMissing, undefined);

    // The service deleted: the create defaults carry the missing note instead of resolving.
    const deletePath = "/v1/admin/embedding-services/" + service.id;
    const token = (await call("POST", "/v1/admin/auth/action-token", { method: "DELETE", path: deletePath }, { cookie: admin })).body.actionToken;
    const deleted = await call("DELETE", deletePath, undefined, { cookie: admin, "x-admin-action-token": token ?? "" });
    assert.ok([200, 204].includes(deleted.status), "the service is deleted (got " + deleted.status + ")");
    const missing = (await call("GET", "/v1/admin/config/defaults", undefined, { cookie: admin })).body.modelDefaults;
    assert.match(missing.embeddingDefaultMissing ?? "", new RegExp(service.id));
  });

  it("checkForUpdates is on by default, in Housekeeping, and server-info.release follows it at once", async () => {
    await start();
    const admin = await login("admin");
    const read = await call("GET", "/v1/admin/settings", undefined, { cookie: admin });
    const housekeeping = read.body.groups.find((group: any) => group.id === "housekeeping");
    assert.ok(housekeeping.settings.some((entry: any) => entry.key === "checkForUpdates"));
    const entry = setting(read.body, "checkForUpdates");
    assert.deepEqual([entry.type, entry.label, entry.value, entry.default], ["boolean", "Check for new versions", true, true]);
    assert.equal((await call("GET", "/v1/admin/server-info", undefined, { cookie: admin })).body.release.checkForUpdates, true);

    await put(admin, { checkForUpdates: false });
    assert.equal(runtimeConfig.checkForUpdates, false);
    assert.equal((await call("GET", "/v1/admin/server-info", undefined, { cookie: admin })).body.release.checkForUpdates, false);
    assert.equal((await put(admin, { checkForUpdates: "no" })).status, 400);
    await put(admin, { checkForUpdates: null });
    assert.equal(runtimeConfig.checkForUpdates, true);
  });
});
