import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import { INSTALLED_ADDITIONS_KEY } from "../src/collections/types.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { clearLoadedBuiltinModels, type BuiltinModelLoader } from "../src/embeddings/builtin.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";
import type { HttpError } from "../src/http/errors.js";
import { describeInstallationError } from "../src/installations/errors.js";
import { createInstallerClient, InstallerError, type InstallerClient } from "../src/installations/installerClient.js";
import { manualInstallation } from "../src/installations/manual.js";
import { StreamTimeoutError, streamJsonLines } from "../src/installations/ndjson.js";
import { ollamaWhere, pullOllamaModel, type PullProgress } from "../src/installations/ollamaPull.js";
import { createInstallationService, type InstallationServiceDeps } from "../src/installations/service.js";
import type { Installation, InstallationRequest } from "../src/installations/types.js";
import type { OperationalLogEvent } from "../src/observability/logger.js";
import { VectorStoreError } from "../src/vectorstores/errors.js";
import { createMemoryVectorStore } from "../src/vectorstores/memory.js";
import { createVectorStoreResolver, type VectorStoreFactories } from "../src/vectorstores/resolver.js";
import type { VectorStoreSettings } from "../src/vectorstores/settings.js";
import type { VectorStore } from "../src/vectorstores/types.js";
import { COMPOSE_ENV, fakeHelper, fakeOllamaServer } from "./helpers/installations.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const context = { tenantId: "default", userId: "owner", requestId: "req-install" };
const empty: InstallationRequest = { vectorStores: [], embeddingModels: [], chatModels: [], rerankModels: [] };

function failingStore(id: string, error: () => Error): VectorStore {
  return Object.assign(createMemoryVectorStore({ id }), { ping: async () => { throw error(); } });
}

describe("the installer helper's client", () => {
  it("reads the status and the events of an install over the unix socket", async () => {
    const helper = await fakeHelper({
      pgvector: [
        { type: "progress", phase: "downloading", percent: 40, doneBytes: 4, totalBytes: 10 },
        { type: "progress", phase: "starting", percent: null },
        { type: "done", env: { PGVECTOR_PASSWORD: "abc123" } },
      ],
      qdrant: [{ type: "error", code: "no_space", message: "no space left on device" }],
      milvus: [{ type: "progress", phase: "downloading", percent: 1 }, "break"],
    }, { composeProfiles: ["chroma"] });
    try {
      const client = createInstallerClient(helper.socketPath);
      assert.deepEqual((await client.status()).composeProfiles, ["chroma"]);
      const phases: unknown[] = [];
      assert.deepEqual(await client.install("pgvector", (event) => phases.push([event.phase, event.percent])), { PGVECTOR_PASSWORD: "abc123" });
      assert.deepEqual(phases, [["downloading", 40], ["starting", null]]);
      await assert.rejects(client.install("qdrant", () => {}), (error: InstallerError) => error instanceof InstallerError && error.code === "no_space");
      await assert.rejects(client.install("milvus", () => {}), (error: InstallerError) => error instanceof InstallerError && error.code === "helper");
    } finally {
      await helper.close();
    }
    await assert.rejects(createInstallerClient(helper.socketPath).status(), /ENOENT|ECONNREFUSED/);
  });

  it("gives up on a stream that stays silent", async () => {
    const { createServer } = await import("node:http");
    const server = createServer((_req, res) => { res.writeHead(200); res.write('{"a":1}\n'); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const seen: unknown[] = [];
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
      await assert.rejects(async () => {
        for await (const line of streamJsonLines({ method: "GET", url, idleTimeoutMs: 50 })) seen.push(line);
      }, StreamTimeoutError);
      assert.deepEqual(seen, [{ a: 1 }]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("pulling a model into Ollama", () => {
  it("adds up the layers, and the percentage never goes back", async () => {
    const ollama = await fakeOllamaServer([], {
      "bge-m3": [
        { status: "pulling manifest" },
        { status: "pulling a", digest: "sha256:a", total: 100 },
        { status: "pulling a", digest: "sha256:a", total: 100, completed: 60 },
        { status: "pulling b", digest: "sha256:b", total: 100 },
        { status: "pulling b", digest: "sha256:b", total: 100, completed: 100 },
        { status: "verifying sha256 digest" },
        { status: "success" },
      ],
      broken: [{ error: "pull model manifest: file does not exist" }],
      short: [{ status: "pulling manifest" }],
    });
    try {
      const seen: PullProgress[] = [];
      await pullOllamaModel(ollama.url, "bge-m3", { onProgress: (progress) => seen.push(progress) });
      assert.deepEqual(seen.map((progress) => [progress.percent, progress.doneBytes, progress.totalBytes]), [
        [0, 0, 100], [60, 60, 100], [60, 60, 200], [80, 160, 200],
      ]);
      await assert.rejects(pullOllamaModel(ollama.url, "broken", { onProgress: () => {} }), /file does not exist/);
      await assert.rejects(pullOllamaModel(ollama.url, "short", { onProgress: () => {} }), /before it was complete/);
    } finally {
      await ollama.close();
    }
  });

  it("knows where an Ollama runs from its address", () => {
    assert.deepEqual(
      [null, "http://ollama:11434/v1", "http://ollama:11434", "http://host.docker.internal:11434/v1", "http://gpu-server:11434"].map(ollamaWhere),
      [null, "docker", "docker", "host", "other"],
    );
  });
});

describe("what a failed step says", () => {
  it("maps errors to the API's codes", () => {
    const fetchFailed = (code: string) => new TypeError("fetch failed", { cause: Object.assign(new Error("reason"), { code }) });
    const codes = (errors: unknown[]) => errors.map((error) => describeInstallationError(error).code);
    assert.deepEqual(codes([
      fetchFailed("SELF_SIGNED_CERT_IN_CHAIN"),
      fetchFailed("UNABLE_TO_VERIFY_LEAF_SIGNATURE"),
      fetchFailed("UNABLE_TO_GET_ISSUER_CERT_LOCALLY"),
      new Error("pull model manifest: tls: failed to verify certificate: x509: certificate signed by unknown authority"),
      new InstallerError("network", "x509: certificate signed by unknown authority"),
    ]), Array(5).fill("tls_inspection"));
    assert.deepEqual(codes([
      Object.assign(new Error("write"), { code: "ENOSPC" }),
      new Error("Not enough free disk space to download it: about 600 MB is needed"),
      new InstallerError("no_space", "disk full"),
      fetchFailed("ENOTFOUND"),
      new InstallerError("network", "no such host"),
      new StreamTimeoutError(1000),
      new InstallerError("docker", "Cannot connect to the Docker daemon"),
      new InstallerError("env_file", "EACCES"),
      new InstallerError("helper", "The installer helper stopped before it was done."),
      new InstallerError("failed", "boom"),
      new Error("boom"),
    ]), ["no_space", "no_space", "no_space", "network", "network", "timeout", "installer", "installer", "installer", "failed", "failed"]);
  });

  it("names the line of .env for a proxy that re-signs the connection, and Docker's own certificates for an image", () => {
    const { hint } = describeInstallationError(new Error("x509: certificate signed by unknown authority"));
    assert.match(hint ?? "", /EXTRA_CA_CERTS=<path of this computer's CA bundle>/);
    assert.match(hint ?? "", /`docker compose up -d`/);
    assert.doesNotMatch(hint ?? "", /COMPOSE_FILE/);
    assert.doesNotMatch(describeInstallationError(new InstallerError("network", "x509: unknown authority")).hint ?? "", /EXTRA_CA_CERTS/);
  });
});

describe("installing by hand", () => {
  it("gives the .env lines for what is wanted, next to what is there, and no secret", () => {
    assert.deepEqual(manualInstallation({ vectorStores: [], ollamaUrl: null }), {
      env: ["RAG_VECTOR_STORES=chroma", "COMPOSE_PROFILES=chroma"],
      command: "docker compose up -d",
    });
    const installed = loadConfig({ ...COMPOSE_ENV, RAG_VECTOR_STORES: "chroma", RAG_OLLAMA_URL: "http://user:secret@gpu:11434" }, projectRoot);
    assert.deepEqual(manualInstallation(installed, { vectorStores: ["pgvector", "lancedb"] }).env, [
      "RAG_VECTOR_STORES=chroma,pgvector,lancedb",
      "COMPOSE_PROFILES=chroma,pgvector",
      "PGVECTOR_PASSWORD=<a long password of letters and digits>",
      "RAG_OLLAMA_URL=http://gpu:11434/v1",
    ]);
    assert.deepEqual(manualInstallation({ vectorStores: [], ollamaUrl: null }, { ollama: "docker" }).env, [
      "COMPOSE_PROFILES=ollama",
      "RAG_OLLAMA_URL=http://ollama:11434/v1",
    ]);
  });
});

describe("the installation service", () => {
  let registry: SqliteRegistry;
  let cacheDir: string;
  let cleanups: Array<() => Promise<void>> = [];
  let events: OperationalLogEvent[] = [];

  beforeEach(async () => {
    registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    cacheDir = await mkdtemp(path.join(os.tmpdir(), "rag-install-models-"));
    events = [];
  });

  afterEach(async () => {
    clearLoadedBuiltinModels();
    await Promise.all(cleanups.map((cleanup) => cleanup()));
    cleanups = [];
    registry.close?.();
    await rm(cacheDir, { recursive: true, force: true });
  });

  /** A server as the new docker-compose.yml starts it; the databases are in memory and `connected` has their settings. */
  function setup(options: Partial<InstallationServiceDeps> & { factories?: VectorStoreFactories; env?: NodeJS.ProcessEnv } = {}) {
    const { factories, ...deps } = options;
    const env = options.env ?? COMPOSE_ENV;
    const runtimeConfig: ResolvedConfig = loadConfig(env, projectRoot);
    runtimeConfig.embedding = { ...runtimeConfig.embedding, cacheDir };
    const connected: VectorStoreSettings[] = [];
    const inMemory = (settings: VectorStoreSettings) => {
      connected.push(settings);
      return createMemoryVectorStore({ id: settings.id });
    };
    const vectorStores = createVectorStoreResolver(runtimeConfig, {
      chroma: inMemory, qdrant: inMemory, pgvector: inMemory, weaviate: inMemory, milvus: inMemory, lancedb: inMemory, ...factories,
    });
    const service = createInstallationService({
      runtimeConfig,
      vectorStores,
      registry,
      installer: null,
      log: () => {},
      logEvent: (event) => { events.push(event); },
      ollamaHostUrl: "http://127.0.0.1:9/v1",
      timings: { readyTimeoutMs: 60, retryIntervalMs: 5, ollamaCheckTimeoutMs: 500, helperStartTimeoutMs: 30 },
      ...deps,
      env,
    });
    return { service, vectorStores, runtimeConfig, connected };
  }

  async function helperWith(...args: Parameters<typeof fakeHelper>) {
    const helper = await fakeHelper(...args);
    cleanups.push(helper.close);
    return { helper, installer: createInstallerClient(helper.socketPath) };
  }

  async function ollamaWith(...args: Parameters<typeof fakeOllamaServer>) {
    const ollama = await fakeOllamaServer(...args);
    cleanups.push(ollama.close);
    return ollama;
  }

  async function run(service: ReturnType<typeof setup>["service"], request: Partial<InstallationRequest>): Promise<Installation> {
    await service.start({ ...empty, ...request }, context);
    await service.whenIdle();
    return service.current()!;
  }

  const additions = async () => JSON.parse((await registry.getServerState(INSTALLED_ADDITIONS_KEY))?.value ?? "null");

  it("installs databases, Ollama and models in this order, uses them at once and remembers them", async () => {
    const ollama = await ollamaWith();
    const { helper, installer } = await helperWith({
      qdrant: [{ type: "progress", phase: "downloading", percent: 50, doneBytes: 5, totalBytes: 10 }, { type: "done", env: {} }],
      pgvector: [{ type: "done", env: { PGVECTOR_PASSWORD: "pw-1234" } }],
      ollama: [{ type: "done", env: { RAG_OLLAMA_URL: ollama.url } }],
    });
    const loaded: string[] = [];
    const loader: BuiltinModelLoader = async (spec, _dir, options) => {
      loaded.push(spec.id);
      options?.onProgress?.({ file: "config.json", loaded: 10, total: 10 });
      return { embed: async () => [] };
    };
    const { service, vectorStores, runtimeConfig, connected } = setup({ installer, builtinModelLoader: loader });
    const choices = { vectorStoreId: "qdrant", embedding: { provider: "builtin" as const, model: DEFAULT_BUILTIN_EMBEDDING_MODEL }, chat: { model: "gemma3:4b" }, rerankModel: null, createSample: true };

    const started = await service.start({
      vectorStores: ["qdrant", "pgvector", "qdrant"],
      embeddingModels: [{ provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL }, { provider: "ollama", model: "bge-m3:latest" }],
      chatModels: ["gemma3:4b"],
      rerankModels: [],
      ollama: "docker",
      choices,
    }, context);
    assert.equal(started.status, "running");
    assert.equal(vectorStores.list().length, 0, "nothing is installed before it answers");
    await assert.rejects(service.start(empty, context), (error: HttpError) => error.statusCode === 409 && error.code === "INSTALLATION_RUNNING");
    await service.whenIdle();

    const done = service.current()!;
    assert.deepEqual([done.id, done.status, done.choices], [started.id, "succeeded", choices], JSON.stringify(done));
    assert.ok(done.finishedAt);
    assert.deepEqual(done.items.map((item) => [item.id, item.kind, item.label, item.status, item.percent]), [
      ["store:qdrant", "vector-store", "Qdrant", "ready", 100],
      ["store:pgvector", "vector-store", "pgvector (PostgreSQL)", "ready", 100],
      ["ollama", "ollama", "Ollama", "ready", 100],
      [`embedding:builtin:${DEFAULT_BUILTIN_EMBEDDING_MODEL}`, "embedding-model", "EmbeddingGemma 2", "ready", 100],
      ["embedding:ollama:bge-m3", "embedding-model", "bge-m3", "ready", 100],
      ["chat:gemma3:4b", "chat-model", "Gemma 3 4B", "ready", 100],
    ]);
    // Only what was chosen.
    assert.deepEqual(helper.installed, ["qdrant", "pgvector", "ollama"]);
    assert.deepEqual(ollama.models, ["bge-m3:latest", "gemma3:4b"]);
    assert.deepEqual(loaded, [DEFAULT_BUILTIN_EMBEDDING_MODEL]);

    // Used at once: everyone who holds the resolver or the config sees them.
    assert.deepEqual(vectorStores.list().map((store) => store.id), ["qdrant", "pgvector"]);
    assert.deepEqual(runtimeConfig.vectorStores.map((store) => store.id), ["qdrant", "pgvector"]);
    assert.equal(runtimeConfig.ollamaUrl, ollama.url);
    const pgvector = connected.find((settings) => settings.kind === "pgvector");
    assert.equal(pgvector?.kind === "pgvector" && pgvector.connectionString, "postgres://ragstation:pw-1234@pgvector:5432/ragstation");
    assert.deepEqual(await additions(), {
      env: { vectorStores: "none", ollamaUrl: null }, vectorStores: ["qdrant", "pgvector"], ollamaUrl: ollama.url, pgvectorPassword: "pw-1234",
    });
    // Neither the progress nor the log has the password.
    assert.equal(JSON.stringify([done, events]).includes("pw-1234"), false);
    const finish = events.find((event) => event.operation === "installation_finish");
    assert.deepEqual([finish?.status, finish?.userId], ["succeeded", "owner"]);

    // The same request again skips everything.
    const pulls = ollama.requests.filter((request) => request === "POST /api/pull").length;
    const again = await run(service, { vectorStores: ["qdrant"], chatModels: ["gemma3:4b"] });
    assert.equal(again.status, "succeeded");
    assert.deepEqual(helper.installed, ["qdrant", "pgvector", "ollama"]);
    assert.equal(ollama.requests.filter((request) => request === "POST /api/pull").length, pulls);
  });

  it("goes on after a failed database, and the same request again is a retry", async () => {
    const { helper, installer } = await helperWith({
      qdrant: [{ type: "error", code: "network", message: "dial tcp: lookup registry-1.docker.io: no such host" }],
    });
    const { service, vectorStores } = setup({ installer });
    const failed = await run(service, { vectorStores: ["qdrant", "lancedb"] });
    assert.equal(failed.status, "failed");
    assert.deepEqual(failed.items.map((item) => [item.id, item.status, item.error?.code]), [
      ["store:qdrant", "failed", "network"],
      ["store:lancedb", "ready", undefined],
    ]);
    assert.ok(failed.items[0]!.error?.hint);
    assert.deepEqual(vectorStores.list().map((store) => store.id), ["lancedb"]);

    helper.answers.qdrant = [{ type: "done", env: {} }];
    const retried = await run(service, { vectorStores: ["qdrant", "lancedb"] });
    assert.deepEqual([retried.status, retried.items.map((item) => item.status)], ["succeeded", ["ready", "ready"]]);
    assert.deepEqual(helper.installed, ["qdrant", "lancedb", "qdrant"], "LanceDB was not installed twice");
  });

  it("waits until a database answers, and does not install one that never does", async () => {
    const { installer } = await helperWith();
    let pings = 0;
    const slow = (settings: VectorStoreSettings) => Object.assign(createMemoryVectorStore({ id: settings.id }), {
      ping: async () => {
        pings += 1;
        if (pings < 3) throw new VectorStoreError("unreachable", "connection refused");
        return { latencyMs: 1 };
      },
    });
    const { service, vectorStores } = setup({
      installer,
      factories: {
        chroma: slow,
        milvus: (settings) => failingStore(settings.id, () => new VectorStoreError("unreachable", "connection refused")),
        pgvector: (settings) => failingStore(settings.id, () => new VectorStoreError("unauthorized", "password authentication failed")),
      },
    });
    const done = await run(service, { vectorStores: ["chroma", "milvus", "pgvector"] });
    assert.deepEqual(done.items.map((item) => [item.status, item.error?.code]), [["ready", undefined], ["failed", "timeout"], ["failed", "failed"]]);
    assert.match(done.items[1]!.error!.message, /Milvus was started, but it does not answer: connection refused/);
    assert.match(done.items[2]!.error!.hint!, /another password/);
    assert.deepEqual(vectorStores.list().map((store) => store.id), ["chroma"]);
    assert.deepEqual((await additions()).vectorStores, ["chroma"]);
  });

  it("fails the models of an Ollama that failed, not the others", async () => {
    const { installer } = await helperWith({ ollama: [{ type: "error", code: "no_space", message: "no space left on device" }] });
    const { service, runtimeConfig } = setup({ installer, builtinModelLoader: async () => ({ embed: async () => [] }) });
    const done = await run(service, {
      embeddingModels: [{ provider: "ollama", model: "bge-m3" }, { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL }],
      ollama: "docker",
    });
    assert.deepEqual(done.items.map((item) => [item.status, item.error?.code, item.error?.message]), [
      ["failed", "no_space", "no space left on device"],
      ["failed", "failed", "Ollama is not ready."],
      ["ready", undefined, undefined],
    ]);
    assert.equal(runtimeConfig.ollamaUrl, null);
  });

  it("uses an Ollama on this computer only when one answers there", async () => {
    const { helper, installer } = await helperWith();
    const missing = await run(setup({ installer }).service, { chatModels: ["gemma3:4b"], ollama: "host" });
    assert.deepEqual(missing.items.map((item) => [item.status, item.error?.code]), [["failed", "network"], ["failed", "failed"]]);
    assert.deepEqual(helper.installed, [], ".env does not name an Ollama that is not there");

    const ollama = await ollamaWith([], { "gemma3:4b": [{ error: "tls: failed to verify certificate: x509: certificate signed by unknown authority" }] });
    const { service, runtimeConfig } = setup({ installer, ollamaHostUrl: ollama.url });
    const done = await run(service, { chatModels: ["gemma3:4b"], ollama: "host" });
    assert.deepEqual(helper.installed, ["ollama-host"]);
    assert.equal(runtimeConfig.ollamaUrl, ollama.url);
    assert.deepEqual(done.items.map((item) => [item.status, item.error?.code]), [["ready", undefined], ["failed", "tls_inspection"]]);
    assert.match(done.items[1]!.error!.hint!, /EXTRA_CA_CERTS=/);
  });

  it("shows the progress of a built-in model and ends a download that stalls", async () => {
    const seen: Array<[string, number | null]> = [];
    let service: ReturnType<typeof setup>["service"];
    const loader: BuiltinModelLoader = async (_spec, _dir, options) => {
      options?.onProgress?.({ file: "config.json", loaded: 1000, total: 1000 });
      options?.onProgress?.({ file: "model.onnx_data", loaded: 200 * 1024 * 1024, total: 346 * 1024 * 1024 });
      const item = service.current()!.items[0]!;
      seen.push([item.status, item.percent]);
      await new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      });
      throw new Error("not reached");
    };
    service = setup({ builtinModelLoader: loader, timings: { modelIdleTimeoutMs: 30 } }).service;
    const done = await run(service, { embeddingModels: [{ provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL }] });
    assert.deepEqual(seen, [["downloading", 57]]);
    assert.deepEqual([done.items[0]!.status, done.items[0]!.error?.code], ["failed", "timeout"]);
  });

  it("refuses what cannot be installed here", async () => {
    const { service } = setup();
    const refused = async (request: Partial<InstallationRequest>) => {
      const error = await service.start({ ...empty, ...request }, context).then(() => null, (reason: HttpError) => reason);
      return [error?.statusCode, error?.code, error?.details?.manual ?? null];
    };
    assert.deepEqual(await refused({ chatModels: ["gemma3:4b"] }), [422, "OLLAMA_REQUIRED", null]);
    assert.deepEqual(await refused({ chatModels: ["evil:latest"], ollama: "host" }), [400, "INVALID_REQUEST_BODY", null]);
    assert.deepEqual(await refused({ embeddingModels: [{ provider: "ollama", model: "gemma3:4b" }], ollama: "host" }), [400, "INVALID_REQUEST_BODY", null]);
    assert.deepEqual(await refused({ embeddingModels: [{ provider: "builtin", model: "someone/else" }] }), [400, "INVALID_REQUEST_BODY", null]);
    assert.deepEqual(await refused({ vectorStores: ["qdrant"] }), [503, "INSTALLER_UNAVAILABLE", {
      env: ["RAG_VECTOR_STORES=qdrant", "COMPOSE_PROFILES=qdrant"], command: "docker compose up -d",
    }]);
    assert.deepEqual(await refused({ ollama: "docker" }), [503, "INSTALLER_UNAVAILABLE", {
      env: ["COMPOSE_PROFILES=ollama", "RAG_OLLAMA_URL=http://ollama:11434/v1"], command: "docker compose up -d",
    }]);
    assert.equal(service.current(), null, "a refused request is no installation");

    // LanceDB runs inside the server: no helper is needed.
    assert.equal((await run(service, { vectorStores: ["lancedb"] })).status, "succeeded");
  });

  describe("after an update", () => {
    const recordingInstaller = (status: { composeProfiles: string[]; vectorStores: string[] }, installed: string[]): InstallerClient => ({
      status: async () => ({ ok: true, project: "test", running: null, ...status }),
      install: async (target) => { installed.push(target); return {}; },
    });

    it("adds the databases in use that .env does not start or name, and never one on another host", async () => {
      const installed: string[] = [];
      const env = { ...COMPOSE_ENV, RAG_VECTOR_STORES: "chroma,qdrant,milvus,lancedb", RAG_MILVUS_ADDRESS: "milvus.example.org:19530" };
      const { service } = setup({ env, installer: recordingInstaller({ composeProfiles: ["qdrant"], vectorStores: ["chroma", "qdrant", "milvus", "lancedb"] }, installed) });
      await service.reconcile();
      assert.deepEqual(installed, ["chroma"], "qdrant is started already, milvus is a server of one's own, lancedb has no container");
    });

    it("does nothing without a database or a helper, and never throws", async () => {
      const installed: string[] = [];
      await setup({ installer: recordingInstaller({ composeProfiles: [], vectorStores: [] }, installed) }).service.reconcile();
      const env = { ...COMPOSE_ENV, RAG_VECTOR_STORES: "chroma" };
      await setup({ env }).service.reconcile();
      const lines: string[] = [];
      const down: InstallerClient = { status: async () => { throw new Error("ECONNREFUSED"); }, install: async () => ({}) };
      await setup({ env, installer: down, log: (line) => lines.push(line) }).service.reconcile();
      assert.deepEqual(installed, []);
      assert.match(lines.join("\n"), /RAG_VECTOR_STORES=chroma and COMPOSE_PROFILES=chroma/);
    });
  });
});
