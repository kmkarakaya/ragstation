import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfig, MACHINE_ENV } from "../src/config.js";
import { isVectorStoreError, VectorStoreError } from "../src/vectorstores/errors.js";
import { createMemoryVectorStore } from "../src/vectorstores/memory.js";
import {
  createStaticVectorStoreResolver,
  createVectorStoreResolver,
  defaultVectorStoreId,
  describeVectorStores,
} from "../src/vectorstores/resolver.js";
import {
  isComposeVectorStore,
  redactSecrets,
  redactSecretsInText,
  vectorStoreLocation,
  vectorStoreSettingsFor,
  withPgvectorPassword,
  type VectorStoreSettings,
} from "../src/vectorstores/settings.js";
import type { VectorStore } from "../src/vectorstores/types.js";

const cwd = path.resolve("/srv/ragstation");

describe("RAG_VECTOR_STORES and the store connections (machine settings)", () => {
  it("installs only Chroma when unset or empty, at RAG_CHROMA_URL", () => {
    for (const env of [{}, { RAG_VECTOR_STORES: "" }, { RAG_VECTOR_STORES: " , " }]) {
      const resolved = loadConfig(env, cwd);
      assert.deepEqual(resolved.vectorStores, [{ id: "chroma", kind: "chroma", label: "Chroma", url: "http://localhost:8000" }]);
      assert.equal(resolved.chromaUrl, "http://localhost:8000");
    }
    const docker = loadConfig({ RAG_CHROMA_URL: "http://chroma:8000" }, cwd);
    assert.equal(docker.vectorStores[0]?.kind === "chroma" && docker.vectorStores[0].url, "http://chroma:8000");
  });

  it("keeps the configured order (the first is the default), drops duplicates and reads each connection", () => {
    const resolved = loadConfig({
      RAG_VECTOR_STORES: "Qdrant, pgvector,qdrant, lancedb , chroma",
      RAG_QDRANT_URL: "http://qdrant:6333",
      RAG_QDRANT_API_KEY: "qdrant-secret",
      RAG_PGVECTOR_URL: "postgres://rag:pw-secret@db:5432/rag",
      RAG_LANCEDB_DIR: "data/vectors",
    }, cwd);
    assert.deepEqual(resolved.vectorStores.map((store) => store.id), ["qdrant", "pgvector", "lancedb", "chroma"]);
    assert.deepEqual(resolved.vectorStores[0], {
      id: "qdrant", kind: "qdrant", label: "Qdrant", url: "http://qdrant:6333", apiKey: "qdrant-secret",
    });
    assert.deepEqual(resolved.vectorStores[1], {
      id: "pgvector", kind: "pgvector", label: "PostgreSQL (pgvector)", connectionString: "postgres://rag:pw-secret@db:5432/rag",
    });
    // A relative folder is resolved against the working folder.
    assert.deepEqual(resolved.vectorStores[2], { id: "lancedb", kind: "lancedb", label: "LanceDB (embedded)", uri: path.join(cwd, "data/vectors") });
    assert.equal(loadConfig({ RAG_VECTOR_STORES: "lancedb" }, cwd).vectorStores[0]?.kind === "lancedb"
      && (loadConfig({ RAG_VECTOR_STORES: "lancedb" }, cwd).vectorStores[0] as { uri: string }).uri, path.join(cwd, "data/lancedb"));

    const weaviateAndMilvus = loadConfig({
      RAG_VECTOR_STORES: "weaviate,milvus",
      RAG_WEAVIATE_URL: "http://weaviate:8080",
      RAG_WEAVIATE_GRPC_URL: "http://weaviate:50051",
      RAG_MILVUS_ADDRESS: "milvus:19530",
      RAG_MILVUS_TOKEN: "root:Milvus",
    }, cwd);
    assert.deepEqual(weaviateAndMilvus.vectorStores, [
      { id: "weaviate", kind: "weaviate", label: "Weaviate", url: "http://weaviate:8080", grpcUrl: "http://weaviate:50051" },
      { id: "milvus", kind: "milvus", label: "Milvus", address: "milvus:19530", token: "root:Milvus" },
    ]);
  });

  it("has no store with the word none, which means nothing next to a database", () => {
    assert.deepEqual(loadConfig({ RAG_VECTOR_STORES: "none" }, cwd).vectorStores, []);
    assert.deepEqual(loadConfig({ RAG_VECTOR_STORES: " None " }, cwd).vectorStores, []);
    assert.deepEqual(loadConfig({ RAG_VECTOR_STORES: "none,chroma" }, cwd).vectorStores.map((store) => store.id), ["chroma"]);
    assert.equal(loadConfig({}, cwd).installerSocket, null);
    assert.equal(loadConfig({ RAG_INSTALLER_SOCKET: "/run/ragstation/installer.sock" }, cwd).installerSocket, "/run/ragstation/installer.sock");
  });

  it("builds one store's settings later, knows a database of docker-compose.yml and puts a new password into its address", () => {
    const env = { RAG_VECTOR_STORES: "none", RAG_PGVECTOR_URL: "postgres://ragstation:@pgvector:5432/ragstation", RAG_MILVUS_ADDRESS: "milvus:19530" };
    const pgvector = vectorStoreSettingsFor("pgvector", env, cwd, "http://chroma:8000");
    const withPassword = withPgvectorPassword(pgvector, "a/b c");
    assert.equal(withPassword.kind === "pgvector" && withPassword.connectionString, "postgres://ragstation:a%2Fb%20c@pgvector:5432/ragstation");
    assert.equal(withPgvectorPassword(pgvector, null), pgvector);
    assert.equal(isComposeVectorStore(vectorStoreSettingsFor("chroma", env, cwd, "http://chroma:8000")), true);
    assert.equal(isComposeVectorStore(vectorStoreSettingsFor("milvus", env, cwd, "")), true);
    assert.throws(() => vectorStoreSettingsFor("qdrant", env, cwd, ""), /RAG_QDRANT_URL is not set/);

    // A server of one's own: not a container of ours, and its password stays.
    const own = vectorStoreSettingsFor("pgvector", { RAG_PGVECTOR_URL: "postgres://me:mine@db.example.org/rag" }, cwd, "");
    assert.equal(isComposeVectorStore(own), false);
    assert.equal(withPgvectorPassword(own, "other"), own);
    assert.equal(isComposeVectorStore(vectorStoreSettingsFor("lancedb", {}, cwd, "")), false);
  });

  it("accepts the addresses docker-compose.yml gives the backend, for every store at once", () => {
    const compose = fs.readFileSync(path.resolve(process.cwd(), "docker-compose.yml"), "utf8");
    const env: Record<string, string> = { RAG_VECTOR_STORES: "chroma,qdrant,pgvector,weaviate,milvus,lancedb" };
    for (const match of compose.matchAll(/^ {6}(RAG_[A-Z_]+(?:URL|ADDRESS|DIR)): (\S+)$/gm)) {
      env[match[1]!] = match[2]!.replace(/\$\{[A-Z_]+:-([^}]*)\}/g, "$1");
    }
    assert.equal(env.RAG_WEAVIATE_GRPC_URL, "http://weaviate:50051");
    assert.deepEqual(loadConfig(env, cwd).vectorStores.map((store) => store.kind), ["chroma", "qdrant", "pgvector", "weaviate", "milvus", "lancedb"]);
  });

  it("starts Milvus with the settings file of its embedded etcd (without the file it crashes at start)", () => {
    const compose = fs.readFileSync(path.resolve(process.cwd(), "docker-compose.yml"), "utf8");
    const configPath = /ETCD_CONFIG_PATH: (\S+)/.exec(compose)?.[1];
    assert.ok(configPath);
    assert.ok(compose.includes(`cat > ${configPath} <<'EOF'`), "the command writes the file ETCD_CONFIG_PATH names");
    assert.match(compose, /exec milvus run standalone/);
  });

  it("stops the start for an unknown store or a listed store without its address", () => {
    assert.throws(() => loadConfig({ RAG_VECTOR_STORES: "chroma,faiss" }, cwd), /unknown vector store "faiss"/);
    assert.throws(() => loadConfig({ RAG_VECTOR_STORES: "memory" }, cwd), /unknown vector store "memory"/);
    assert.throws(() => loadConfig({ RAG_VECTOR_STORES: "qdrant" }, cwd), /RAG_QDRANT_URL is not set/);
    assert.throws(() => loadConfig({ RAG_VECTOR_STORES: "pgvector" }, cwd), /RAG_PGVECTOR_URL is not set/);
    assert.throws(() => loadConfig({ RAG_VECTOR_STORES: "weaviate" }, cwd), /RAG_WEAVIATE_URL is not set/);
    assert.throws(() => loadConfig({ RAG_VECTOR_STORES: "milvus" }, cwd), /RAG_MILVUS_ADDRESS is not set/);
    assert.throws(() => loadConfig({ RAG_VECTOR_STORES: "qdrant", RAG_QDRANT_URL: "qdrant:6333" }, cwd), /Invalid RAG_QDRANT_URL/);
    // An invalid connection string is reported without its password.
    assert.throws(
      () => loadConfig({ RAG_VECTOR_STORES: "pgvector", RAG_PGVECTOR_URL: "mysql://rag:pw-secret@db/rag" }, cwd),
      (error: Error) => /Invalid RAG_PGVECTOR_URL/.test(error.message) && !error.message.includes("pw-secret"),
    );
    // A store that is not listed needs no address, even when its variable is set.
    assert.doesNotThrow(() => loadConfig({ RAG_QDRANT_URL: "not a url" }, cwd));
  });

  it("reads RAG_OLLAMA_URL (only reported for now) and lists every new variable as a machine setting", () => {
    assert.equal(loadConfig({}, cwd).ollamaUrl, null);
    assert.equal(loadConfig({ RAG_OLLAMA_URL: "http://ollama:11434" }, cwd).ollamaUrl, "http://ollama:11434");
    assert.throws(() => loadConfig({ RAG_OLLAMA_URL: "ollama" }, cwd), /Invalid RAG_OLLAMA_URL/);
    const names = Object.values(MACHINE_ENV);
    for (const name of [
      "RAG_VECTOR_STORES", "RAG_CHROMA_URL", "RAG_QDRANT_URL", "RAG_QDRANT_API_KEY", "RAG_PGVECTOR_URL", "RAG_WEAVIATE_URL",
      "RAG_WEAVIATE_GRPC_URL", "RAG_MILVUS_ADDRESS", "RAG_MILVUS_TOKEN", "RAG_LANCEDB_DIR", "RAG_OLLAMA_URL", "RAG_INSTALLER_SOCKET",
    ]) {
      assert.ok(names.includes(name as never), name);
    }
  });

  it("never reports a secret: passwords in addresses and the stores' keys are redacted", () => {
    assert.equal(redactSecrets("http://localhost:8000"), "http://localhost:8000");
    assert.equal(redactSecrets("postgres://rag:pw-secret@db:5432/rag?sslmode=require"), "postgres://rag:***@db:5432/rag?sslmode=require");
    assert.equal(redactSecrets("http://qdrant:6333/?api-key=abc"), "http://qdrant:6333/?api-key=***");
    assert.equal(redactSecrets("root:Milvus@milvus:19530"), "root:***@milvus:19530");
    const settings: VectorStoreSettings[] = [
      { id: "pgvector", kind: "pgvector", label: "PostgreSQL (pgvector)", connectionString: "postgres://rag:pw-secret@db:5432/rag" },
      { id: "qdrant", kind: "qdrant", label: "Qdrant", url: "http://qdrant:6333", apiKey: "qdrant-secret" },
      { id: "milvus", kind: "milvus", label: "Milvus", address: "milvus:19530", token: "root:milvus-token" },
    ];
    assert.equal(vectorStoreLocation(settings[0]!), "postgres://rag:***@db:5432/rag");
    assert.equal(vectorStoreLocation(settings[1]!), "http://qdrant:6333");
    const message = "connect to postgres://rag:pw-secret@db:5432/rag failed (key qdrant-secret, token root:milvus-token, pw-secret)";
    const redacted = redactSecretsInText(message, settings);
    for (const secret of ["pw-secret", "qdrant-secret", "milvus-token"]) assert.equal(redacted.includes(secret), false, secret);
    assert.match(redacted, /postgres:\/\/rag:\*\*\*@db:5432\/rag/);
  });
});

/** A factory that records when it ran (start/end), with a pause, so concurrent loads would overlap. */
function recordingFactory(log: string[], pauseMs = 15) {
  return async (settings: VectorStoreSettings): Promise<VectorStore> => {
    log.push(`start ${settings.id}`);
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
    log.push(`end ${settings.id}`);
    return createMemoryVectorStore({ id: settings.id });
  };
}

const memorySettings = (...ids: string[]): VectorStoreSettings[] => ids.map((id) => ({ id, kind: "memory", label: `Store ${id}` }));

describe("vector store resolver", () => {
  it("takes a store while the server runs: listed at once, once, with its secrets redacted from then on", async () => {
    const before = memorySettings("a");
    const runtimeConfig: { vectorStores: VectorStoreSettings[] } = { vectorStores: before };
    const log: string[] = [];
    const resolver = createVectorStoreResolver(runtimeConfig, { memory: recordingFactory(log, 1), pgvector: recordingFactory(log, 1) });
    const added: VectorStoreSettings = { id: "pgvector", kind: "pgvector", label: "PostgreSQL", connectionString: "postgres://rag:pw-secret@pgvector/rag" };

    // Trying the connection installs nothing.
    const candidate = resolver.connect(added);
    await candidate.ping();
    assert.deepEqual(resolver.list().map((store) => store.id), ["a"]);
    assert.deepEqual(log, ["start pgvector", "end pgvector"]);

    assert.equal(resolver.add(added), true);
    const store = resolver.get("pgvector");
    assert.equal(resolver.add({ ...added, connectionString: "postgres://other/rag" }), false, "the first one stays");
    assert.equal(resolver.get("pgvector"), store);
    assert.deepEqual(describeVectorStores(resolver).map((info) => [info.id, info.location]), [["a", null], ["pgvector", "postgres://rag:***@pgvector/rag"]]);
    assert.equal(redactSecretsInText("pw-secret", runtimeConfig.vectorStores), "***");
    assert.equal(before.length, 1, "other copies of the config keep their list");
  });

  it("works without any store", async () => {
    const resolver = createVectorStoreResolver({ vectorStores: [] });
    assert.deepEqual([resolver.list(), resolver.describe(), defaultVectorStoreId(resolver)], [[], [], null]);
    assert.throws(() => resolver.get("chroma"), /not installed on this server \(installed: none\)/);
    await resolver.close();
  });

  it("creates an adapter on its store's first call only, and keeps it", async () => {
    const log: string[] = [];
    const resolver = createVectorStoreResolver({ vectorStores: memorySettings("a", "b") }, { memory: recordingFactory(log, 1) });
    const a = resolver.get("a");
    assert.equal(a.id, "a");
    assert.equal(a.kind, "memory");
    // Looking a store up, listing and describing load nothing.
    resolver.list();
    assert.deepEqual(describeVectorStores(resolver), [
      { id: "a", kind: "memory", label: "Store a", location: null },
      { id: "b", kind: "memory", label: "Store b", location: null },
    ]);
    assert.deepEqual(log, []);
    // Until it is loaded, limits are ones every adapter accepts.
    assert.equal(a.limits.maxWriteBatch, 128);

    await a.createIndex({ name: "rag_x", metric: "l2", dimensions: 2 });
    await a.upsert("rag_x", [{ id: "c1", text: "one", vector: [1, 0], metadata: { sourcePath: "/a" } }]);
    assert.equal(await a.count("rag_x"), 1);
    const listed = [];
    for await (const page of a.scan("rag_x")) listed.push(...page);
    assert.deepEqual(listed.map((chunk) => chunk.id), ["c1"]);
    assert.deepEqual(log, ["start a", "end a"], "one load, however many calls");
    assert.equal(a.limits.maxWriteBatch, 1000, "the adapter's own limits once loaded");
    assert.equal(resolver.get("a"), a, "the same store object every time");
    assert.equal(defaultVectorStoreId(resolver), "a");
    await resolver.close();
  });

  it("refuses a store that is not installed with not_configured", () => {
    const resolver = createVectorStoreResolver({ vectorStores: memorySettings("a") }, { memory: recordingFactory([], 1) });
    assert.throws(() => resolver.get("qdrant"), (error: unknown) => (
      isVectorStoreError(error, "not_configured") && /not installed/.test(error.message) && error.details.storeId === "qdrant"
    ));
    const fixed = createStaticVectorStoreResolver([createMemoryVectorStore({ id: "a" })]);
    assert.throws(() => fixed.get("b"), (error: unknown) => isVectorStoreError(error, "not_configured"));
  });

  it("loads client modules one at a time, even when several stores are used at once", async () => {
    const log: string[] = [];
    const resolver = createVectorStoreResolver({ vectorStores: memorySettings("a", "b", "c") }, { memory: recordingFactory(log) });
    await Promise.all(["a", "b", "c"].map((id) => resolver.get(id).ping()));
    assert.deepEqual(log, ["start a", "end a", "start b", "end b", "start c", "end c"]);
  });

  it("reports a failed load as a store error and tries again on the next call", async () => {
    let attempts = 0;
    const resolver = createVectorStoreResolver({ vectorStores: memorySettings("a") }, {
      memory: async (settings) => {
        attempts += 1;
        if (attempts === 1) throw new Error("Cannot find module 'some-client'");
        return createMemoryVectorStore({ id: settings.id });
      },
    });
    await assert.rejects(resolver.get("a").ping(), (error: unknown) => (
      isVectorStoreError(error, "unknown") && /could not be loaded: Cannot find module/.test(error.message)
    ));
    assert.deepEqual(await resolver.get("a").ping(), { latencyMs: 0, version: "memory" });
    assert.equal(attempts, 2);
  });

  it("redacts the store's secrets from every error its adapter throws (jobs, API answers and logs show them)", async () => {
    // A client that echoes its address, as Chroma's does ("Could not connect to Chroma at <url>").
    const url = "http://rag:chroma-pass@chroma:8000";
    const echoing = (settings: VectorStoreSettings): VectorStore => {
      const store = createMemoryVectorStore({ id: settings.id });
      const fail = async (): Promise<never> => {
        throw new VectorStoreError("unreachable", `Could not connect to Chroma at ${url}.`, { storeId: settings.id });
      };
      return {
        ...store,
        count: fail,
        scan: () => ({
          async *[Symbol.asyncIterator]() {
            yield await fail();
          },
        }),
      };
    };
    const resolver = createVectorStoreResolver({ chromaUrl: url }, { chroma: echoing });
    const store = resolver.get("chroma");
    await assert.rejects(store.count("rag_x"), (error: unknown) => (
      isVectorStoreError(error, "unreachable")
      && error.message === "Could not connect to Chroma at http://rag:***@chroma:8000."
      && !String(error.stack).includes("chroma-pass")
    ));
    await assert.rejects(async () => {
      for await (const page of store.scan("rag_x")) void page;
    }, (error: unknown) => isVectorStoreError(error, "unreachable") && !error.message.includes("chroma-pass"));
  });

  it("closes the adapters it loaded", async () => {
    let closed = 0;
    const resolver = createVectorStoreResolver({ vectorStores: memorySettings("a", "b") }, {
      memory: (settings) => ({ ...createMemoryVectorStore({ id: settings.id }), close: async () => { closed += 1; } }),
    });
    await resolver.get("a").ping();
    await resolver.close();
    assert.equal(closed, 1, "only the store that was used had a client");
  });

  it("defaults to the runtime config's Chroma store and keeps runtimeConfig.chromaUrl authoritative", () => {
    const resolver = createVectorStoreResolver({ chromaUrl: "http://chroma:8000" });
    assert.deepEqual(describeVectorStores(resolver), [{ id: "chroma", kind: "chroma", label: "Chroma", location: "http://chroma:8000" }]);
    const copied = createVectorStoreResolver({
      chromaUrl: "http://other:8000",
      vectorStores: [{ id: "chroma", kind: "chroma", label: "Chroma", url: "http://localhost:8000" }],
    });
    assert.equal(describeVectorStores(copied)[0]?.location, "http://other:8000");
  });
});
