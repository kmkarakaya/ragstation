import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import { INSTALLED_ADDITIONS_KEY, type RequestContext } from "../src/collections/types.js";
import { config, loadConfig, type ResolvedConfig } from "../src/config.js";
import { buildCreateCollectionInput } from "../src/http/collectionValidation.js";
import { runIndexing } from "../src/index.js";
import type { IndexJobRunner } from "../src/indexing/jobRunner.js";
import { applyInstalledAdditions, rememberInstalled } from "../src/installations/additions.js";
import { startServer } from "../src/server.js";
import { COMPOSE_ENV, fakeHelper } from "./helpers/installations.js";
import { loginAs, seedAdminUsers } from "./helpers/authSession.js";

const context: RequestContext = { tenantId: "default", userId: "owner", requestId: "req-additions" };
const root = path.resolve("/srv/ragstation");

describe("what was installed while the server ran", () => {
  let registry: SqliteRegistry;
  beforeEach(() => { registry = createSqliteCollectionRegistry({ dbPath: ":memory:" }); });
  afterEach(() => registry.close?.());

  const stored = async () => (await registry.getServerState(INSTALLED_ADDITIONS_KEY))?.value ?? null;

  async function startWith(env: NodeJS.ProcessEnv, options: { keepOutdated?: boolean; log?: (message: string) => void } = {}) {
    const runtimeConfig = loadConfig(env, root);
    await applyInstalledAdditions({ registry, runtimeConfig, env, ...options });
    return runtimeConfig;
  }

  it("is used again after a restart of the same container", async () => {
    await rememberInstalled(registry, COMPOSE_ENV, { vectorStore: "qdrant" });
    await rememberInstalled(registry, COMPOSE_ENV, { vectorStore: "pgvector", pgvectorPassword: "pw-1" });
    await rememberInstalled(registry, COMPOSE_ENV, { ollamaUrl: "http://ollama:11434/v1" });
    assert.deepEqual(JSON.parse((await stored())!), {
      env: { vectorStores: "none", ollamaUrl: null },
      vectorStores: ["qdrant", "pgvector"],
      ollamaUrl: "http://ollama:11434/v1",
      pgvectorPassword: "pw-1",
    });
    const runtimeConfig = await startWith(COMPOSE_ENV);
    assert.deepEqual(runtimeConfig.vectorStores.map((store) => store.id), ["qdrant", "pgvector"]);
    assert.match(JSON.stringify(runtimeConfig.vectorStores[1]), /ragstation:pw-1@pgvector/);
    assert.equal(runtimeConfig.ollamaUrl, "http://ollama:11434/v1");
  });

  it("is dropped once .env was read again: .env is the truth; only the server drops it", async () => {
    await rememberInstalled(registry, COMPOSE_ENV, { vectorStore: "qdrant", ollamaUrl: "http://ollama:11434/v1" });
    const recreated = { ...COMPOSE_ENV, RAG_VECTOR_STORES: "chroma" };
    const cli = await startWith(recreated, { keepOutdated: true });
    assert.deepEqual([cli.vectorStores.map((store) => store.id), cli.ollamaUrl], [["chroma"], null]);
    assert.match((await stored())!, /qdrant/);

    const server = await startWith(recreated);
    assert.deepEqual(server.vectorStores.map((store) => store.id), ["chroma"]);
    assert.equal(await stored(), "null");
    // Back to the old values: nothing comes back.
    assert.deepEqual((await startWith(COMPOSE_ENV)).vectorStores, []);

    // Something installed in the new environment starts a new list.
    await rememberInstalled(registry, recreated, { vectorStore: "lancedb" });
    assert.deepEqual((await startWith(recreated)).vectorStores.map((store) => store.id), ["chroma", "lancedb"]);
  });

  it("never stops a start: an unreadable entry or a missing address is skipped", async () => {
    await registry.setServerState(INSTALLED_ADDITIONS_KEY, "{broken", "system");
    assert.deepEqual((await startWith(COMPOSE_ENV)).vectorStores, []);
    const env = { ...COMPOSE_ENV, RAG_QDRANT_URL: "" };
    await registry.setServerState(INSTALLED_ADDITIONS_KEY, JSON.stringify({ env: { vectorStores: "none", ollamaUrl: null }, vectorStores: ["qdrant", "faiss", "lancedb"] }), "system");
    const lines: string[] = [];
    assert.deepEqual((await startWith(env, { log: (line) => lines.push(line) })).vectorStores.map((store) => store.id), ["lancedb"]);
    assert.match(lines.join("\n"), /"qdrant" cannot be used: .*RAG_QDRANT_URL is not set/);
  });

  it("uses the databases of an old install when the new docker-compose.yml names none", async () => {
    const create = (displayName: string, vectorStoreId: string) => registry.createCollection(context, buildCreateCollectionInput({ displayName, vectorStoreId }, config));
    await create("Old documents", "chroma");
    const deleted = await create("Deleted", "qdrant");
    await registry.deleteCollection(context, deleted.id);
    assert.deepEqual(registry.listVectorStoresInUse?.(), ["chroma"]);

    const updated = await startWith(COMPOSE_ENV);
    assert.deepEqual(updated.vectorStores, [{ id: "chroma", kind: "chroma", label: "Chroma", url: "http://chroma:8000" }]);
    // A list that names databases is the truth, also when it leaves one out.
    assert.deepEqual((await startWith({ ...COMPOSE_ENV, RAG_VECTOR_STORES: "lancedb" })).vectorStores.map((store) => store.id), ["lancedb"]);
  });
});

describe("a process with RAG_VECTOR_STORES=none", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), "rag-none-")); });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const jobRunner = { start: () => {}, abort: () => false, drain: async () => {}, shutdown: async () => {} } as unknown as IndexJobRunner;

  async function withServer(
    registry: SqliteRegistry,
    runtimeConfig: ResolvedConfig,
    run: (started: Awaited<ReturnType<typeof startServer>>, lines: string[]) => Promise<void>,
  ) {
    const lines: string[] = [];
    const started = await startServer({
      registry,
      jobRunner,
      runtimeConfig: { ...runtimeConfig, port: 0, projectRoot: dir },
      env: COMPOSE_ENV,
      log: { log: (line: string) => { lines.push(line); }, error: () => {} },
      logEvent: () => {},
      startupMaintenance: async () => {},
      staleJobCheckIntervalMs: 0,
    });
    try {
      await started.startupMaintenancePromise;
      await run(started, lines);
    } finally {
      started.stopBackgroundChecks();
      started.server.closeAllConnections?.();
      await new Promise<void>((resolve) => started.server.close(() => resolve()));
      registry.close?.();
    }
  }

  it("starts as a server without a database and says what is next", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    // An install from before the setup page: its sample collection must wait for a database too.
    await seedAdminUsers(registry, [{ username: "admin", role: "admin" }]);
    await withServer(registry, loadConfig(COMPOSE_ENV, dir), async (started, lines) => {
      assert.deepEqual(started.vectorStores.list(), []);
      assert.match(lines.join("\n"), /Vector DB: +none installed yet; the setup page/);
      assert.equal(await registry.countAllCollections(), 0);
      const base = `http://127.0.0.1:${(started.server.address() as { port: number }).port}`;
      assert.equal((await fetch(`${base}/health`)).status, 200);
      type Ready = { ready: boolean; message?: string; blockerCodes: string[]; blockers: Array<{ message: string }>; recommendedActions: string[]; vectorStores: unknown[] };
      const ask = async (headers: Record<string, string> = {}) => await (await fetch(`${base}/ready`, { headers })).json() as Ready;
      const anonymous = await ask();
      assert.deepEqual([anonymous.ready, anonymous.blockerCodes], [false, undefined]);
      assert.match(anonymous.message!, /Next step: open \/admin and finish the setup page/);
      const ready = await ask({ cookie: await loginAs(base, "admin") });
      assert.deepEqual([ready.ready, ready.blockerCodes, ready.vectorStores], [false, ["NO_VECTOR_STORE"], []]);
      assert.match(ready.recommendedActions.join(" "), /setup page/);
    });
  });

  it("uses an old install's Chroma at once and has the helper write it to .env", async () => {
    const helper = await fakeHelper();
    try {
      const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
      await registry.createCollection(context, buildCreateCollectionInput({ displayName: "Old documents", vectorStoreId: "chroma" }, config));
      await withServer(registry, { ...loadConfig(COMPOSE_ENV, dir), installerSocket: helper.socketPath }, async (started) => {
        assert.deepEqual(started.vectorStores.list().map((store) => store.id), ["chroma"]);
        for (let tries = 0; tries < 100 && (await registry.getServerState(INSTALLED_ADDITIONS_KEY)) === null; tries += 1) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.deepEqual(helper.installed, ["chroma"]);
        assert.deepEqual(JSON.parse((await registry.getServerState(INSTALLED_ADDITIONS_KEY))!.value).vectorStores, ["chroma"]);
      });
    } finally {
      await helper.close();
    }
  });

  it("indexes from the command line into a database that was installed from the panel", async () => {
    const env = { ...COMPOSE_ENV, RAG_REGISTRY_PATH: path.join(dir, "registry.sqlite") };
    const registry = createSqliteCollectionRegistry({ dbPath: env.RAG_REGISTRY_PATH });
    await rememberInstalled(registry, env, { vectorStore: "lancedb" });
    const collection = await registry.createCollection(context, buildCreateCollectionInput({ displayName: "Files", vectorStoreId: "lancedb" }, config));
    registry.close?.();
    const runtimeConfig = loadConfig(env, dir);
    const installed: string[][] = [];
    await assert.rejects(runIndexing(runtimeConfig, {
      collectionId: collection.id,
      env,
      log: () => {},
      logEvent: () => {},
      deps: {
        buildPhysicalCollection: async (input: { deps: { vectorStores: { list(): Array<{ id: string }> } } }) => {
          installed.push(input.deps.vectorStores.list().map((store) => store.id));
          throw new Error("seen enough");
        },
      },
    }), /seen enough/);
    assert.deepEqual(installed, [["lancedb"]]);
  });
});
