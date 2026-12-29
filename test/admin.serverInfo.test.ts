import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import { config, type ResolvedConfig } from "../src/config.js";
import { MAX_FILES_PER_UPLOAD } from "../src/documents/collectionFiles.js";
import { capabilitiesForRole, createAdminAuthService } from "../src/http/adminAuth.js";
import { openTestAdminAuth } from "./helpers/testAdminAuth.js";
import { seedAdminUsers, TEST_PASSWORD } from "./helpers/authSession.js";
import { SUPPORTED_EXTENSIONS } from "../src/ingestion/pipeline.js";
import { describeFileFormats } from "../src/ingestion/formats.js";
import type { IndexJobRunner } from "../src/indexing/jobRunner.js";
import { applyLocalModels } from "../src/localModels/catalog.js";
import type { LocalModelRecord } from "../src/localModels/types.js";
import { DEFAULT_OCR_LANGUAGES, MAX_OCR_LANGUAGES, OCR_LANGUAGE_CODES } from "../src/ocr/settings.js";
import { DEFAULT_JSON_MAPPING, JSON_FIELD_PATH_MAX_LENGTH, JSON_METADATA_FIELDS_MAX } from "../src/ingestion/jsonMapping.js";

const stubJobRunner = { start: () => {}, abort: () => false, drain: async () => {}, shutdown: async () => {} } as unknown as IndexJobRunner;
const packageVersion = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

/** The users of the sign-in tests (tenant-a), added to the registry as in the admin panel. */
const USERS = [
  { username: "viewer", role: "viewer" as const, tenantId: "tenant-a" },
  { username: "operator", role: "operator" as const, tenantId: "tenant-a" },
  { username: "admin", role: "admin" as const, tenantId: "tenant-a" },
];

describe("server facts for API clients", () => {
  let server: Server | undefined;
  let registry: SqliteRegistry | undefined;
  let baseUrl = "";

  afterEach(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    registry?.close?.();
    registry = undefined;
  });

  /** signIn: real sign-in with USERS; otherwise every request is an admin (openTestAdminAuth). */
  async function start(options: { signIn?: boolean; overrides?: Partial<ResolvedConfig> } = {}) {
    registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    if (options.signIn) await seedAdminUsers(registry, USERS);
    const runtimeConfig: ResolvedConfig = {
      ...config,
      ...(options.overrides ?? {}),
    };
    const adminAuth = options.signIn ? createAdminAuthService({ users: registry }) : openTestAdminAuth();
    const app = createApp({ runtimeConfig, registry, jobRunner: stubJobRunner, adminAuth });
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    return runtimeConfig;
  }

  async function login(username: string): Promise<{ cookie: string; body: any }> {
    const response = await fetch(`${baseUrl}/v1/admin/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password: TEST_PASSWORD }),
    });
    assert.equal(response.status, 200);
    const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
    return { cookie, body: await response.json() };
  }

  it("returns the version from package.json on / and /health", async () => {
    await start();
    const health = await (await fetch(`${baseUrl}/health`)).json() as any;
    assert.equal(health.version, packageVersion);
    const root = await (await fetch(`${baseUrl}/`)).json() as any;
    assert.equal(root.version, packageVersion);
  });

  it("GET /v1/admin/server-info returns limits, allowed values and presets", async () => {
    const runtimeConfig = await start();
    const response = await fetch(`${baseUrl}/v1/admin/server-info`);
    assert.equal(response.status, 200);
    const body = await response.json() as any;
    assert.equal(body.version, packageVersion);
    assert.deepEqual(body.uploads, {
      extensions: [...SUPPORTED_EXTENSIONS],
      formats: describeFileFormats(),
      maxFileSizeBytes: runtimeConfig.uploadMaxFileSizeBytes,
      maxFilesPerRequest: MAX_FILES_PER_UPLOAD,
    });
    // Pinned to the contract (docs/user_api_endpoints.md, "where a passage is in its file"), not to the code.
    const locations = Object.fromEntries(body.uploads.formats.map((format: any) => [format.extension, format.locations]));
    assert.deepEqual(locations, {
      ".txt": [], ".md": ["section"], ".pdf": ["pageNumber", "pageEnd"], ".png": [], ".jpg": [], ".jpeg": [], ".doc": [], ".docx": ["section"],
      ".pptx": ["slideNumber", "section"], ".html": ["section"], ".htm": ["section"], ".epub": ["section"],
      ".csv": ["rowStart", "rowEnd"], ".xlsx": ["sheet", "rowStart", "rowEnd"],
      ".json": ["recordId"], ".jsonl": ["recordId"],
    });
    assert.deepEqual(body.uploads.formats.map((format: any) => format.extension), body.uploads.extensions);
    assert.ok(body.uploads.formats.every((format: any) => typeof format.label === "string" && format.label.length > 0));
    assert.deepEqual(body.jobStatuses, ["queued", "running", "succeeded", "failed", "cancelled"]);
    assert.deepEqual(body.embeddingProviders, ["builtin", "openai-compatible"]);
    assert.deepEqual(body.distanceMetrics, ["l2", "cosine", "ip"]);
    // The settings are at GET /v1/admin/settings (changed in the panel); server-info only states the LLM limit.
    assert.equal(body.limits, undefined);
    assert.equal(body.publicApi, undefined);
    assert.equal(body.builtinThreads, runtimeConfig.embedding.builtinThreads);
    // The models are in GET /v1/admin/models (rerankModels): they change while the panel is open.
    assert.deepEqual(body.reranking, {
      defaultCandidates: 10,
      minCandidates: 5,
      maxCandidates: 50,
    });
    assert.deepEqual(body.hybridSearch, { defaultKeywordWeight: 1, minKeywordWeight: 0.1, maxKeywordWeight: 10 });
    assert.deepEqual(body.neighbourPassages, { defaultWindow: 1, minWindow: 1, maxWindow: 3 });
    assert.deepEqual(body.mmr, { defaultLambda: 0.5, minLambda: 0, maxLambda: 1 });
    assert.deepEqual(body.ocr, { defaultLanguages: DEFAULT_OCR_LANGUAGES, maxLanguages: MAX_OCR_LANGUAGES, languages: OCR_LANGUAGE_CODES });
    assert.ok(body.ocr.languages.includes("tur"));
    assert.deepEqual(body.jsonMapping, {
      defaultMapping: DEFAULT_JSON_MAPPING,
      maxFieldPathLength: JSON_FIELD_PATH_MAX_LENGTH,
      maxMetadataFields: JSON_METADATA_FIELDS_MAX,
    });
    assert.match(body.generation.note, /LLM server/);
    assert.match(body.generation.note, /maxParallelRequests/);
    const ollama = body.servicePresets.find((preset: any) => preset.id === "ollama");
    assert.deepEqual(ollama.kinds, ["embedding", "chat"]);
    assert.equal(ollama.apiKeyRequired, false);
    assert.match(ollama.baseUrl, /\/v1$/);
    const openrouter = body.servicePresets.find((preset: any) => preset.id === "openrouter");
    assert.deepEqual(openrouter.kinds, ["chat"]);
  });

  it("GET /v1/admin/models lists the rerankers, with an added model once it is ready", async () => {
    await start();
    const read = async () => (await (await fetch(`${baseUrl}/v1/admin/models`)).json() as any).rerankModels;
    const catalog = { id: "Horizon-Labs/multilingual-reranker-small", approxDownloadMb: 303, source: "catalog" };
    assert.deepEqual(await read(), [catalog]);
    const added: LocalModelRecord = {
      id: "owner/added-reranker", kind: "rerank", dtype: "q8", pooling: null, queryPrefix: "", documentPrefix: "", dimensions: null,
      maxLength: 512, files: ["config.json", "tokenizer.json", "onnx/model_quantized.onnx"], sizeMb: 145, license: "apache-2.0",
      state: "downloading", error: null, suggestionsFrom: null, testHitAt1: null, note: null, createdBy: null,
      createdAt: "2026-12-04T00:00:00.000Z", updatedAt: "2026-12-04T00:00:00.000Z",
    };
    try {
      // Still downloading: not a choice yet. Ready: listed on the next request, without a restart or a new server-info.
      applyLocalModels([added]);
      assert.deepEqual(await read(), [catalog]);
      applyLocalModels([{ ...added, state: "ready" }]);
      assert.deepEqual(await read(), [catalog, { id: "owner/added-reranker", approxDownloadMb: 145, source: "added" }]);
    } finally {
      applyLocalModels([]);
    }
  });

  it("GET /v1/admin/server-info returns the release links, and checkForUpdates follows the setting live", async () => {
    const runtimeConfig = await start();
    const read = async () => (await (await fetch(`${baseUrl}/v1/admin/server-info`)).json() as any).release;
    // Pinned to the contract (docs/admin_api_endpoints.md), not to the code.
    assert.deepEqual(await read(), {
      notesUrl: `https://github.com/kmkarakaya/ragstation/releases/tag/v${packageVersion}`,
      releasesUrl: "https://github.com/kmkarakaya/ragstation/releases",
      latestReleaseApi: "https://api.github.com/repos/kmkarakaya/ragstation/releases/latest",
      composeUrl: "https://github.com/kmkarakaya/ragstation/releases/latest/download/docker-compose.yml",
      docsUrl: `https://github.com/kmkarakaya/ragstation/blob/v${packageVersion}/`,
      checkForUpdates: true,
    });
    runtimeConfig.checkForUpdates = false;
    assert.equal((await read()).checkForUpdates, false);
    runtimeConfig.checkForUpdates = true;
    assert.equal((await read()).checkForUpdates, true);
  });

  it("reports the configured upload size limit and complete service presets", async () => {
    await start({ overrides: { uploadMaxFileSizeBytes: 5 * 1024 * 1024 } });
    const body = await (await fetch(`${baseUrl}/v1/admin/server-info`)).json() as any;
    assert.equal(body.uploads.maxFileSizeBytes, 5 * 1024 * 1024);
    assert.deepEqual(body.servicePresets.map((preset: any) => preset.id), ["ollama", "lmstudio", "openai", "openrouter"]);
    for (const preset of body.servicePresets) {
      assert.equal(typeof preset.label, "string");
      assert.equal(typeof preset.name, "string");
      assert.match(preset.baseUrl, /^https?:\/\//);
      assert.equal(typeof preset.apiKeyRequired, "boolean");
      assert.ok(preset.kinds.length > 0 && preset.kinds.every((kind: string) => kind === "embedding" || kind === "chat"));
    }
  });

  it("returns the role's capabilities with login and session", async () => {
    await start({ signIn: true });

    const viewer = await login("viewer");
    assert.deepEqual(viewer.body.capabilities, ["read"]);
    const viewerSession = await (await fetch(`${baseUrl}/v1/admin/auth/session`, { headers: { cookie: viewer.cookie } })).json() as any;
    assert.deepEqual(viewerSession.capabilities, ["read"]);
    // A viewer may read the server facts and the audit operations.
    assert.equal((await fetch(`${baseUrl}/v1/admin/server-info`, { headers: { cookie: viewer.cookie } })).status, 200);
    assert.equal((await fetch(`${baseUrl}/v1/admin/audit-log/operations`, { headers: { cookie: viewer.cookie } })).status, 200);

    const operator = await login("operator");
    assert.deepEqual(operator.body.capabilities, [
      "read", "createCollection", "validateCollection", "updateCollection", "reindexCollection", "evaluateCollection", "cancelJob", "manageDocuments",
    ]);

    const admin = await login("admin");
    assert.deepEqual(admin.body.capabilities, capabilitiesForRole("admin"));
    assert.ok(admin.body.capabilities.includes("manageUsers") && admin.body.capabilities.includes("manageSettings"));

    // Without a session both new routes are protected like the rest of the admin API.
    assert.equal((await fetch(`${baseUrl}/v1/admin/server-info`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/v1/admin/audit-log/operations`)).status, 401);
  });

  it("audit operations are empty for a new log and follow the session's tenant when auth is on", async () => {
    await start({ signIn: true });
    const admin = await login("admin");
    const empty = await (await fetch(`${baseUrl}/v1/admin/audit-log/operations`, { headers: { cookie: admin.cookie } })).json() as any;
    // Signing in may itself be logged; nothing from another tenant may appear.
    assert.ok(Array.isArray(empty.operations));
    await registry!.appendOperationalLog!({ tenantId: "tenant-b", operation: "chat_service_create", status: "succeeded" });
    await registry!.appendOperationalLog!({ tenantId: "tenant-a", operation: "document_upload", status: "succeeded" });
    // A tenant header cannot widen a signed-in session to another tenant.
    const body = await (await fetch(`${baseUrl}/v1/admin/audit-log/operations`, { headers: { cookie: admin.cookie, "x-tenant-id": "tenant-b" } })).json() as any;
    assert.ok(body.operations.includes("document_upload"));
    assert.ok(!body.operations.includes("chat_service_create"));
  });

  it("audit operations are an empty list for an empty log", async () => {
    await start();
    const body = await (await fetch(`${baseUrl}/v1/admin/audit-log/operations`, { headers: { "x-tenant-id": "nobody" } })).json() as any;
    assert.deepEqual(body.operations, []);
  });

  it("GET /v1/admin/audit-log/operations lists the tenant's distinct operations, sorted", async () => {
    await start();
    for (const event of [
      { tenantId: "tenant-a", operation: "reindex" },
      { tenantId: "tenant-a", operation: "document_upload" },
      { tenantId: "tenant-a", operation: "reindex" },
      { tenantId: "tenant-b", operation: "chat_service_create" },
    ]) {
      await registry!.appendOperationalLog!({ ...event, status: "succeeded" });
    }

    const tenantA = await (await fetch(`${baseUrl}/v1/admin/audit-log/operations`, { headers: { "x-tenant-id": "tenant-a" } })).json() as any;
    assert.ok(tenantA.operations.includes("reindex"));
    assert.ok(tenantA.operations.includes("document_upload"));
    assert.ok(!tenantA.operations.includes("chat_service_create"), "another tenant's operations stay hidden");
    assert.equal(new Set(tenantA.operations).size, tenantA.operations.length, "no duplicates");
    assert.deepEqual(tenantA.operations, [...tenantA.operations].sort());

    const tenantB = await (await fetch(`${baseUrl}/v1/admin/audit-log/operations`, { headers: { "x-tenant-id": "tenant-b" } })).json() as any;
    assert.ok(tenantB.operations.includes("chat_service_create"));
    assert.ok(!tenantB.operations.includes("document_upload"));
  });
});
