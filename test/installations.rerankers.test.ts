import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { resolveCollectionDefaults } from "../src/collections/defaults.js";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import { config, type ResolvedConfig } from "../src/config.js";
import { createInstallationService } from "../src/installations/service.js";
import type { InstallationRequest } from "../src/installations/types.js";
import { clearRerankModels } from "../src/reranking/builtinReranker.js";
import { parseRerankerCatalog } from "../src/reranking/catalog.js";
import { DEFAULT_BUILTIN_RERANK_MODEL } from "../src/reranking/models.js";
import { createStaticVectorStoreResolver } from "../src/vectorstores/resolver.js";

/** The rerankers of the setup page: the catalog, installing them, and the default of new collections. No model is downloaded. */
const context = { tenantId: "default", userId: "admin", requestId: "r1" };
const OTHER = "ytu-ce-cosmos/modernbert-tr-reranker";
const request = (rerankModels: string[]): InstallationRequest => ({ vectorStores: [], embeddingModels: [], chatModels: [], rerankModels });

let folder: string;
let runtimeConfig: ResolvedConfig;
beforeEach(() => {
  folder = mkdtempSync(path.join(os.tmpdir(), "rs-rerank-"));
  runtimeConfig = { ...config, embedding: { ...config.embedding, cacheDir: folder } };
  clearRerankModels();
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

describe("the reranker catalog", () => {
  it("is valid, starts with the one that comes with RAGStation and recommends exactly one", () => {
    const models = parseRerankerCatalog(readFileSync(path.join(config.projectRoot, "catalog", "reranker-models.json"), "utf8"));
    assert.equal(models[0]!.model, DEFAULT_BUILTIN_RERANK_MODEL);
    assert.deepEqual(models.filter((model) => model.recommended).map((model) => model.model), [DEFAULT_BUILTIN_RERANK_MODEL]);
    assert.ok(models.length >= 5);
  });

  it("refuses a model listed twice and a catalog without the built-in one", () => {
    const entry = { model: "a/b", label: "x", downloadMb: 1, languages: "English", turkish: "no", license: "MIT", note: "", recommended: false };
    assert.throws(() => parseRerankerCatalog(JSON.stringify({ description: "", models: [entry, entry] })), /twice.*missing/);
  });
});

describe("installing rerankers", () => {
  it("downloads the one that comes with RAGStation and adds the others like a retrieval model", async () => {
    const added: Array<{ model: string; kind: string; by: string | null }> = [];
    const states = ["downloading", "downloading", "ready"];
    const service = createInstallationService({
      runtimeConfig,
      vectorStores: createStaticVectorStoreResolver([]),
      installer: null,
      log: () => {},
      timings: { retryIntervalMs: 5 },
      rerankModelLoader: (async (_spec: unknown, _dir: unknown, options: { onProgress?: (progress: unknown) => void }) => {
        options.onProgress?.({ file: "onnx/model_quantized.onnx", loaded: 5, total: 10 });
        return { score: async () => [] };
      }) as never,
      localModels: {
        add: async (input: { model: string; kind: string }, by: string | null) => { added.push({ ...input, by }); return {}; },
        retry: async () => ({}),
        list: async () => (added.length === 0 ? [] : [{ id: OTHER, state: states.shift() ?? "ready", error: null, progress: { phase: "downloading", downloadedMb: 10, totalMb: 100 } }]),
      } as never,
    });
    await service.start(request([DEFAULT_BUILTIN_RERANK_MODEL, OTHER]), context as never);
    await service.whenIdle();
    const { status, items } = service.current()!;
    assert.equal(status, "succeeded", JSON.stringify(items));
    assert.deepEqual(items.map((item) => [item.id, item.kind, item.status]), [
      [`rerank:${DEFAULT_BUILTIN_RERANK_MODEL}`, "rerank-model", "ready"], [`rerank:${OTHER}`, "rerank-model", "ready"],
    ]);
    assert.deepEqual(added, [{ model: OTHER, kind: "rerank", by: "admin" }]);
  });

  it("says why one could not be installed, and refuses one outside the catalog", async () => {
    const service = createInstallationService({
      runtimeConfig,
      vectorStores: createStaticVectorStoreResolver([]),
      installer: null,
      log: () => {},
      timings: { retryIntervalMs: 5 },
      localModels: { add: async () => ({}), retry: async () => ({}), list: async () => [{ id: OTHER, state: "failed", error: "Unsupported model type: new", progress: null }] } as never,
    });
    await service.start(request([OTHER]), context as never);
    await service.whenIdle();
    const item = service.current()!.items[0]!;
    assert.deepEqual([item.status, item.error?.message], ["failed", "Unsupported model type: new"]);
    await assert.rejects(service.start(request(["some/model"]), context as never), /not a reranker of the catalog/);
  });
});

describe("the default reranker of new collections", () => {
  it("is stored with the defaults, and none when nothing was chosen or the model is gone", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: path.join(folder, "registry.sqlite") }) as any;
    const stores = [{ id: "chroma", kind: "chroma" as const, label: "Chroma" }];
    const base = { vectorStoreId: "chroma", embeddingProvider: "builtin", embeddingModel: "m", embeddingServiceId: null };
    try {
      assert.equal((await resolveCollectionDefaults(registry, context as never, stores)).rerankModel, null);
      await registry.setCollectionDefaults(context, { ...base, rerankModel: DEFAULT_BUILTIN_RERANK_MODEL });
      assert.equal((await resolveCollectionDefaults(registry, context as never, stores)).rerankModel, DEFAULT_BUILTIN_RERANK_MODEL);
      await registry.setCollectionDefaults(context, { ...base, rerankModel: "removed/model" });
      assert.equal((await resolveCollectionDefaults(registry, context as never, stores)).rerankModel, null);
    } finally {
      registry.close();
    }
  });
});
