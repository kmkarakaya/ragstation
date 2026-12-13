import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { config, type ResolvedConfig } from "../src/config.js";
import {
  assertDiskSpaceForBuiltinModel,
  BuiltinEmbeddings,
  builtinModelRuntimeStates,
  clearLoadedBuiltinModels,
  isBuiltinModelCached,
  normalizeVector,
  type BuiltinModelLoader,
} from "../src/embeddings/builtin.js";
import {
  checkEmbeddingTarget,
  clearEmbeddingInstances,
  DEFAULT_BUILTIN_EMBEDDING_MODEL,
  getEmbeddings,
  type EmbeddingConnection,
  type EmbeddingTarget,
} from "../src/embeddings/index.js";
import { getBuiltinEmbeddingModelSpec } from "../src/embeddings/models.js";
import { clearProviderStatusCache } from "../src/providers/openaiCompatible.js";
import { RagQueryError, retrieveSources } from "../src/rag.js";
import { fakeVectorStoreAdapter } from "./helpers/fakeVectorStore.js";

const BUILTIN = DEFAULT_BUILTIN_EMBEDDING_MODEL;

function externalConfig(): ResolvedConfig {
  return config;
}

/** An openai-compatible target with the connection of an embedding service added in the admin panel. */
function externalTarget(model: string, connection: EmbeddingConnection | null = EMBED_SERVICE): EmbeddingTarget {
  return { provider: "openai-compatible", model, serviceId: "embed-1", connection };
}

const EMBED_SERVICE: EmbeddingConnection = {
  serviceId: "embed-1",
  baseUrl: "http://embed.test/v1",
  apiKey: "secret-embed-key",
  version: "v1",
};

afterEach(() => {
  clearLoadedBuiltinModels();
  clearEmbeddingInstances();
  clearProviderStatusCache();
});

describe("BuiltinEmbeddings", () => {
  function recordingLoader(calls: string[][], loads: { count: number }): BuiltinModelLoader {
    return async () => {
      loads.count += 1;
      return {
        async embed(texts) {
          calls.push(texts);
          return texts.map((_, index) => [index, 1]);
        },
      };
    };
  }

  it("adds the model's query and document prefixes and embeds documents in small batches", async () => {
    const calls: string[][] = [];
    const loads = { count: 0 };
    const embeddings = new BuiltinEmbeddings({ model: BUILTIN, cacheDir: "unused", loader: recordingLoader(calls, loads), batchSize: 2 });

    const vectors = await embeddings.embedDocuments(["a", "b", "c"]);
    const query = await embeddings.embedQuery("q");

    assert.equal(vectors.length, 3);
    assert.deepEqual(calls, [
      ["title: none | text: a", "title: none | text: b"],
      ["title: none | text: c"],
      ["task: search result | query: q"],
    ]);
    assert.deepEqual(query, [0, 1]);
    // Outputs are normalized to unit length.
    assert.deepEqual(vectors[1], normalizeVector([1, 1]));
    assert.ok(Math.abs(Math.hypot(...vectors[2]) - 1) < 1e-9);
    assert.equal(loads.count, 1);
  });

  it("a cancelled index job stops waiting for a slow first model load at once", async () => {
    let finishLoad: () => void = () => {};
    const loader: BuiltinModelLoader = () => new Promise((resolve) => {
      finishLoad = () => resolve({ embed: async (texts) => texts.map(() => [1, 0]) });
    });
    const embeddings = new BuiltinEmbeddings({ model: BUILTIN, cacheDir: "slow-load", loader });
    const controller = new AbortController();
    const batch = embeddings.embedDocumentBatch(["a"], { signal: controller.signal });
    controller.abort();
    await assert.rejects(batch, (error: unknown) => (error as Error).name === "AbortError");
    finishLoad(); // the load itself goes on and serves later requests
    assert.deepEqual(await embeddings.embedQuery("q"), [1, 0]);
  });

  it("passes the configured onnxruntime thread count to the model loader", async () => {
    const seen: Array<number | undefined> = [];
    const loader: BuiltinModelLoader = async (_spec, _cacheDir, options) => {
      seen.push(options?.threads);
      return { embed: async (texts) => texts.map(() => [1, 0]) };
    };
    await new BuiltinEmbeddings({ model: BUILTIN, cacheDir: "threads-a", loader, threads: 4 }).embedQuery("q");
    await new BuiltinEmbeddings({ model: BUILTIN, cacheDir: "threads-b", loader }).embedQuery("q");
    assert.deepEqual(seen, [4, undefined]);
    const states = builtinModelRuntimeStates();
    assert.deepEqual(states.map((state) => state.threads).sort(), [4, null]);
  });

  it("loads a model once even when requests arrive together", async () => {
    const loads = { count: 0 };
    const loader = recordingLoader([], loads);
    const a = new BuiltinEmbeddings({ model: BUILTIN, cacheDir: "same", loader });
    const b = new BuiltinEmbeddings({ model: BUILTIN, cacheDir: "same", loader });
    await Promise.all([a.embedQuery("x"), b.embedQuery("y"), a.embedDocuments(["z"])]);
    assert.equal(loads.count, 1);
  });

  it("rejects models outside the built-in catalog", () => {
    assert.throws(() => new BuiltinEmbeddings({ model: "not-in-catalog", cacheDir: "x" }), /not a supported built-in embedding model/);
  });

  it("knows whether a model is already downloaded, without loading it", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "rag-model-cache-"));
    try {
      assert.equal(isBuiltinModelCached(BUILTIN, dir), false);
      const modelDir = path.join(dir, ...BUILTIN.split("/"));
      await mkdir(path.join(modelDir, "onnx"), { recursive: true });
      for (const file of ["config.json", "tokenizer.json", "onnx/model_quantized.onnx", "onnx/model_quantized.onnx_data"]) {
        await writeFile(path.join(modelDir, file), "x");
      }
      assert.equal(isBuiltinModelCached(BUILTIN, dir), true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  describe("free disk space before the download", () => {
    const spec = getBuiltinEmbeddingModelSpec(BUILTIN)!;
    const freeMb = (mb: number) => async () => ({ bavail: BigInt(mb), bsize: BigInt(1024 * 1024) });

    it("refuses to start the download when the disk is too full, naming what is needed", async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "rag-disk-"));
      try {
        await assert.rejects(
          assertDiskSpaceForBuiltinModel(spec, dir, freeMb(412)),
          (error: Error) => error.message.includes("Not enough free disk space")
            && error.message.includes(`${spec.approxDownloadMb + 256} MB is needed`)
            && error.message.includes("412 MB is free")
            && error.message.includes(dir),
        );
        await assertDiskSpaceForBuiltinModel(spec, dir, freeMb(spec.approxDownloadMb + 256));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("skips the check when the model is already downloaded", async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "rag-disk-"));
      try {
        const modelDir = path.join(dir, ...BUILTIN.split("/"));
        await mkdir(path.join(modelDir, "onnx"), { recursive: true });
        for (const file of spec.requiredFiles) await writeFile(path.join(modelDir, file), "x");
        let called = false;
        await assertDiskSpaceForBuiltinModel(spec, dir, async () => { called = true; return { bavail: 0, bsize: 0 }; });
        assert.equal(called, false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("measures the nearest existing folder when cacheDir does not exist yet", async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "rag-disk-"));
      try {
        const measured: string[] = [];
        await assertDiskSpaceForBuiltinModel(spec, path.join(dir, "models", "nested"), async (target) => {
          measured.push(target);
          return { bavail: 10_000, bsize: 1024 * 1024 };
        });
        assert.deepEqual(measured, [path.resolve(dir)]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("never blocks when the free space cannot be read", async () => {
      await assertDiskSpaceForBuiltinModel(spec, os.tmpdir(), async () => { throw new Error("statfs not supported"); });
    });

    it("fails the load with a clear message instead of starting the download", async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "rag-disk-"));
      try {
        const embeddings = new BuiltinEmbeddings({
          model: BUILTIN,
          cacheDir: dir,
          loader: async (loaderSpec, cacheDir) => {
            await assertDiskSpaceForBuiltinModel(loaderSpec, cacheDir, freeMb(10));
            throw new Error("the download must not start");
          },
        });
        await assert.rejects(embeddings.embedQuery("x"), (error: Error) =>
          error.name === "BuiltinModelLoadError" && /could not be loaded: Not enough free disk space/.test(error.message));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("openai-compatible embeddings", () => {
  it("sends float encoding (local servers may not support base64) to the configured base URL", async () => {
    const requests: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
      requests.push({
        url: String(url),
        auth: new Headers(init?.headers).get("authorization"),
        body: JSON.parse(String(init?.body)),
      });
      return new Response(JSON.stringify({
        object: "list",
        data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2] }],
        model: "nomic-embed-text",
        usage: { prompt_tokens: 1, total_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const embeddings = getEmbeddings(externalConfig(), externalTarget("nomic-embed-text"), { fetch: fakeFetch });
    assert.deepEqual(await embeddings.embedQuery("hello"), [0.1, 0.2]);
    assert.equal(requests[0].url, "http://embed.test/v1/embeddings");
    assert.equal(requests[0].auth, "Bearer secret-embed-key");
    assert.equal(requests[0].body.encoding_format, "float");
    assert.equal(requests[0].body.model, "nomic-embed-text");
  });

  it("reports an unconfigured service and a missing model without sending an embedding", async () => {
    const notConfigured = await checkEmbeddingTarget(externalConfig(), externalTarget("m", null));
    assert.equal(notConfigured.configured, false);
    assert.equal(notConfigured.ok, false);

    const listing = (async () => new Response(JSON.stringify({ data: [{ id: "other" }] }), { status: 200 })) as unknown as typeof fetch;
    const missing = await checkEmbeddingTarget(externalConfig(), externalTarget("nomic-embed-text"), { fetch: listing });
    assert.equal(missing.modelListed, false);
    assert.deepEqual(missing.availableModels, ["other"]);

    const builtin = await checkEmbeddingTarget(config, { provider: "builtin", model: BUILTIN });
    assert.equal(builtin.supported, true);
    assert.equal(builtin.ok, true);
  });
});

describe("retrieval error mapping", () => {
  /** The old ChromaClient prototype mock (a stored collection with one chunk), as an injected fake adapter. */
  function mockStoredCollection() {
    return fakeVectorStoreAdapter({ count: 1 });
  }

  it("turns a Chroma dimension mismatch into 409 EMBEDDING_DIMENSION_MISMATCH instead of a 500", async (t) => {
    t.mock.method(BuiltinEmbeddings.prototype, "embedQuery", async () => [0.1, 0.2]);
    // The search itself fails with the store's dimension error (the old Chroma.prototype mock).
    const failing = fakeVectorStoreAdapter({
      count: 1,
      search: () => {
        throw new Error("Bad request to http://localhost:8000/api/v2/.../query with status: Collection expecting embedding with dimension of 768, got 1024");
      },
    });

    await assert.rejects(
      retrieveSources("q", { collectionName: "c", runtimeConfig: config, embeddingProvider: "builtin", embeddingModel: BUILTIN, vectorStoreAdapter: failing }),
      (error) => {
        assert.ok(error instanceof RagQueryError);
        assert.equal(error.code, "EMBEDDING_DIMENSION_MISMATCH");
        assert.equal(error.statusCode, 409);
        assert.equal(error.details?.expectedDimensions, 768);
        assert.equal(error.details?.gotDimensions, 1024);
        return true;
      },
    );
  });

  it("maps embedding service failures and a missing service without leaking the API key", async (t) => {
    const vectorStoreAdapter = mockStoredCollection();
    const runtimeConfig = externalConfig();
    const embeddings = getEmbeddings(runtimeConfig, externalTarget("nomic-embed-text"));
    const embedQuery = t.mock.method(embeddings, "embedQuery", async () => {
      throw Object.assign(new Error("Incorrect API key provided: secret-embed-key"), { status: 401 });
    });

    await assert.rejects(
      retrieveSources("q", { collectionName: "c", runtimeConfig, embeddingProvider: "openai-compatible", embeddingModel: "nomic-embed-text", embeddingTarget: externalTarget("nomic-embed-text"), vectorStoreAdapter }),
      (error) => {
        assert.ok(error instanceof RagQueryError);
        assert.equal(error.code, "EMBEDDING_PROVIDER_ERROR");
        assert.equal(error.statusCode, 502);
        assert.ok(!JSON.stringify({ m: error.message, d: error.details }).includes("secret-embed-key"));
        return true;
      },
    );

    embedQuery.mock.mockImplementation(async () => {
      throw Object.assign(new Error("Connection error."), { name: "APIConnectionError" });
    });
    await assert.rejects(
      retrieveSources("q", { collectionName: "c", runtimeConfig, embeddingProvider: "openai-compatible", embeddingModel: "nomic-embed-text", embeddingTarget: externalTarget("nomic-embed-text"), vectorStoreAdapter }),
      (error) => error instanceof RagQueryError && error.code === "EMBEDDING_PROVIDER_UNREACHABLE" && error.statusCode === 503,
    );

    await assert.rejects(
      retrieveSources("q", {
        collectionName: "c",
        runtimeConfig: externalConfig(),
        embeddingProvider: "openai-compatible",
        embeddingModel: "nomic-embed-text",
        // A deleted embedding service: no connection, never a fallback.
        embeddingTarget: externalTarget("nomic-embed-text", null),
        vectorStoreAdapter,
      }),
      (error) => error instanceof RagQueryError && error.code === "EMBEDDING_PROVIDER_NOT_CONFIGURED",
    );
  });
});
