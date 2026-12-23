import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { assertNoRemovedSettings, loadConfig, SETTING_DEFAULTS } from "../src/config.js";
import { detectAvailableCpus, resolveBuiltinThreads } from "../src/embeddings/models.js";

describe("machine settings (.env) and the defaults", () => {
  it("has a default for every machine setting and starts every panel setting at its default", () => {
    const resolved = loadConfig({}, "/srv/rag");
    assert.equal(resolved.port, 3010);
    assert.equal(resolved.chromaUrl, "http://localhost:8000");
    assert.equal(resolved.registryPath, path.resolve("/srv/rag", "data/registry.sqlite"));
    assert.equal(resolved.embedding.cacheDir, path.resolve("/srv/rag", "models"));
    assert.equal(resolved.sampleCollectionEnabled, true);
    assert.equal(resolved.chunkSize, SETTING_DEFAULTS.chunkSize);
    assert.equal(resolved.requireAccessKey, true, "the public API needs a key unless an admin turns it off");
    assert.equal(resolved.rateLimitMaxRequestsPerWindow, 60);
    assert.equal(resolved.uploadMaxFileSizeBytes, 50 * 1024 * 1024);
    assert.deepEqual(resolved.chat, { temperature: undefined, maxTokens: undefined, maxContextTokens: undefined });
    assert.equal("adminAuth" in resolved, false, "admin users live in the registry; sign-in is always on");
  });

  it("reads the machine settings from the environment and rejects bad values", () => {
    const resolved = loadConfig({
      RAG_PORT: "8080",
      RAG_CHROMA_URL: "http://chroma:8000",
      RAG_REGISTRY_PATH: "/data/registry.sqlite",
      RAG_EMBEDDING_CACHE_DIR: "/models",
      RAG_SAMPLE_COLLECTION: "false",
      RAG_EMBEDDING_BUILTIN_THREADS: "3",
    }, "/srv/rag");
    assert.equal(resolved.port, 8080);
    assert.equal(resolved.chromaUrl, "http://chroma:8000");
    assert.equal(resolved.registryPath, path.resolve("/data/registry.sqlite"));
    assert.equal(resolved.embedding.cacheDir, path.resolve("/models"));
    assert.equal(resolved.sampleCollectionEnabled, false);
    assert.equal(resolved.embedding.builtinThreads, 3);
    assert.equal(loadConfig({ RAG_PORT: "  " }).port, 3010, "an empty value counts as unset");
    assert.throws(() => loadConfig({ RAG_PORT: "abc" }), /Invalid RAG_PORT/);
    assert.throws(() => loadConfig({ RAG_SAMPLE_COLLECTION: "yes" }), /RAG_SAMPLE_COLLECTION: expected true or false/);
    assert.throws(() => loadConfig({ RAG_EMBEDDING_BUILTIN_THREADS: "many" }), /RAG_EMBEDDING_BUILTIN_THREADS/);
    assert.throws(() => loadConfig({ RAG_CHROMA_URL: "chroma" }), /Invalid RAG_CHROMA_URL/);
  });

  it("accepts Docker and local host names in RAG_CHROMA_URL", () => {
    for (const url of ["http://chroma:8000", "http://localhost:8000", "http://host.docker.internal:11434/v1"]) {
      assert.equal(loadConfig({ RAG_CHROMA_URL: url }).chromaUrl, url);
    }
    assert.throws(() => loadConfig({ RAG_CHROMA_URL: "not a url" }), /Invalid RAG_CHROMA_URL/);
  });

  it("chooses the vector database: chroma by default, pgvector with its connection string", () => {
    const defaults = loadConfig({});
    assert.equal(defaults.vectorStore, "chroma");
    assert.equal(defaults.pgvectorUrl, null);
    // A connection string is ignored on a Chroma server (only the chosen database's address is read).
    assert.equal(loadConfig({ RAG_PGVECTOR_URL: "postgres://u:p@db:5432/rag" }).pgvectorUrl, null);

    const pgvector = loadConfig({ RAG_VECTOR_STORE: "pgvector", RAG_PGVECTOR_URL: "postgres://u:p@db:5432/rag" });
    assert.equal(pgvector.vectorStore, "pgvector");
    assert.equal(pgvector.pgvectorUrl, "postgres://u:p@db:5432/rag");
    assert.equal(loadConfig({ RAG_VECTOR_STORE: "PgVector", RAG_PGVECTOR_URL: "postgresql://db/rag" }).vectorStore, "pgvector");

    assert.throws(() => loadConfig({ RAG_VECTOR_STORE: "milvus" }), /Invalid RAG_VECTOR_STORE: expected one of chroma, pgvector/);
    assert.throws(() => loadConfig({ RAG_VECTOR_STORE: "pgvector" }), /RAG_VECTOR_STORE=pgvector needs RAG_PGVECTOR_URL/);
    // A bad connection string is refused without echoing it: it may carry a password.
    assert.throws(
      () => loadConfig({ RAG_VECTOR_STORE: "pgvector", RAG_PGVECTOR_URL: "http://u:secret@db/rag" }),
      (error: unknown) => /Invalid RAG_PGVECTOR_URL/.test(String(error)) && !String(error).includes("secret"),
    );
  });

  it("chooses qdrant with its address, which it requires", () => {
    const qdrant = loadConfig({ RAG_VECTOR_STORE: "qdrant", RAG_QDRANT_URL: "http://qdrant:6333" });
    assert.equal(qdrant.vectorStore, "qdrant");
    assert.equal(qdrant.qdrantUrl, "http://qdrant:6333");
    assert.equal(qdrant.pgvectorUrl, null);
    assert.equal(loadConfig({ RAG_QDRANT_URL: "http://qdrant:6333" }).qdrantUrl, null, "ignored on a Chroma server");
    assert.throws(() => loadConfig({ RAG_VECTOR_STORE: "qdrant" }), /RAG_VECTOR_STORE=qdrant needs RAG_QDRANT_URL/);
    assert.throws(() => loadConfig({ RAG_VECTOR_STORE: "qdrant", RAG_QDRANT_URL: "qdrant:6333" }), /Invalid RAG_QDRANT_URL/);
  });

  it("chooses weaviate with its address, which it requires, and a gRPC address that defaults to port 50051", () => {
    const weaviate = loadConfig({ RAG_VECTOR_STORE: "weaviate", RAG_WEAVIATE_URL: "http://weaviate:8080" });
    assert.equal(weaviate.vectorStore, "weaviate");
    assert.equal(weaviate.weaviateUrl, "http://weaviate:8080");
    assert.equal(weaviate.weaviateGrpcUrl, "http://weaviate:50051");
    assert.equal(weaviate.qdrantUrl, null);
    assert.equal(
      loadConfig({ RAG_VECTOR_STORE: "weaviate", RAG_WEAVIATE_URL: "https://[::1]:8443", RAG_WEAVIATE_GRPC_URL: "https://grpc.example:443" }).weaviateGrpcUrl,
      "https://grpc.example:443",
    );
    assert.equal(loadConfig({ RAG_VECTOR_STORE: "weaviate", RAG_WEAVIATE_URL: "https://[::1]:8443" }).weaviateGrpcUrl, "https://[::1]:50051");
    assert.equal(loadConfig({ RAG_WEAVIATE_URL: "http://weaviate:8080" }).weaviateUrl, null, "ignored on a Chroma server");
    assert.throws(() => loadConfig({ RAG_VECTOR_STORE: "weaviate" }), /RAG_VECTOR_STORE=weaviate needs RAG_WEAVIATE_URL/);
    assert.throws(() => loadConfig({ RAG_VECTOR_STORE: "weaviate", RAG_WEAVIATE_URL: "weaviate:8080" }), /Invalid RAG_WEAVIATE_URL/);
    assert.throws(
      () => loadConfig({ RAG_VECTOR_STORE: "weaviate", RAG_WEAVIATE_URL: "http://weaviate:8080", RAG_WEAVIATE_GRPC_URL: "weaviate:50051" }),
      /Invalid RAG_WEAVIATE_GRPC_URL/,
    );
  });

  it("chooses opensearch with its address, which it requires, and never echoes its credentials", () => {
    const opensearch = loadConfig({ RAG_VECTOR_STORE: "opensearch", RAG_OPENSEARCH_URL: "https://user:secret@opensearch.internal:9200/prefix?x=y" });
    assert.equal(opensearch.vectorStore, "opensearch");
    assert.equal(opensearch.opensearchUrl, "https://user:secret@opensearch.internal:9200/prefix?x=y");
    assert.equal(opensearch.weaviateUrl, null);
    assert.equal(loadConfig({ RAG_OPENSEARCH_URL: "http://opensearch:9200" }).opensearchUrl, null, "ignored on a Chroma server");
    assert.throws(() => loadConfig({ RAG_VECTOR_STORE: "opensearch" }), /RAG_VECTOR_STORE=opensearch needs RAG_OPENSEARCH_URL/);
    assert.throws(
      () => loadConfig({ RAG_VECTOR_STORE: "opensearch", RAG_OPENSEARCH_URL: "opensearch:9200" }),
      (error: unknown) => /Invalid RAG_OPENSEARCH_URL/.test(String(error)) && !String(error).includes("opensearch:9200"),
    );
  });

  it("built-in threads: 0 (the default) is automatic, half of the CPUs, 1 to 8", () => {
    assert.equal(resolveBuiltinThreads(0, 12), 6);
    assert.equal(resolveBuiltinThreads(0, 1), 1);
    assert.equal(resolveBuiltinThreads(0, 2), 1);
    assert.equal(resolveBuiltinThreads(0, 64), 8);
    assert.equal(resolveBuiltinThreads(10, 4), 10);
    const readReal = (file: string) => { try { return readFileSync(file, "utf8"); } catch { return null; } };
    assert.equal(loadConfig({}).embedding.builtinThreads, resolveBuiltinThreads(0, detectAvailableCpus(os.availableParallelism(), readReal)));
  });

  it("stops the start when a setting that moved is still set, or the old config file exists, and says where each went", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "rag-removed-"));
    try {
      assert.doesNotThrow(() => assertNoRemovedSettings({ RAG_PORT: "3010", RAG_CHAT_MODEL: "", RAG_TEST_BUILTIN: "1" }, dir));
      assert.throws(
        () => assertNoRemovedSettings({ RAG_CHAT_MODEL: "gemma3", RAG_REQUIRE_ACCESS_KEY: "true", RAG_ADMIN_SESSION_SECRET: "x" }, dir),
        (error: Error) => {
          assert.match(error.message, /RAG_CHAT_MODEL: admin panel → Chat services/);
          assert.match(error.message, /RAG_REQUIRE_ACCESS_KEY: admin panel → Settings → Apps & websites/);
          assert.match(error.message, /RAG_ADMIN_SESSION_SECRET: nothing/);
          return true;
        },
      );
      await mkdir(path.join(dir, "config"));
      await writeFile(path.join(dir, "config", "rag.config.yaml"), "chat: {}\n");
      assert.throws(() => assertNoRemovedSettings({}, dir), /config\/rag\.config\.yaml: settings are in the admin panel/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("detectAvailableCpus respects a container CPU limit (cgroup v2 and v1) and falls back to the machine's CPUs", () => {
    const files = (entries: Record<string, string>) => (file: string) => entries[file] ?? null;
    // cgroup v2
    assert.equal(detectAvailableCpus(16, files({ "/sys/fs/cgroup/cpu.max": "200000 100000\n" })), 2);
    assert.equal(detectAvailableCpus(16, files({ "/sys/fs/cgroup/cpu.max": "150000 100000\n" })), 2, "rounds up");
    assert.equal(detectAvailableCpus(16, files({ "/sys/fs/cgroup/cpu.max": "50000 100000\n" })), 1);
    assert.equal(detectAvailableCpus(4, files({ "/sys/fs/cgroup/cpu.max": "800000 100000\n" })), 4, "never above the machine");
    assert.equal(detectAvailableCpus(16, files({ "/sys/fs/cgroup/cpu.max": "max 100000\n" })), 16, "unlimited");
    // cgroup v1
    const v1 = (quota: string) => files({ "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": quota, "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000\n" });
    assert.equal(detectAvailableCpus(16, v1("300000\n")), 3);
    assert.equal(detectAvailableCpus(16, v1("-1\n")), 16, "unlimited");
    // v2 takes precedence when both exist
    assert.equal(detectAvailableCpus(16, files({
      "/sys/fs/cgroup/cpu.max": "100000 100000", "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "400000", "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000",
    })), 1);
    // missing or unreadable files (Windows, macOS) and garbage
    assert.equal(detectAvailableCpus(12, () => null), 12);
    assert.equal(detectAvailableCpus(12, files({ "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "200000" })), 12, "v1 needs both files");
    assert.equal(detectAvailableCpus(12, files({ "/sys/fs/cgroup/cpu.max": "garbage" })), 12);
    // the automatic thread count follows the limit: half of the CPUs, 1 to 8
    assert.equal(resolveBuiltinThreads(0, detectAvailableCpus(32, files({ "/sys/fs/cgroup/cpu.max": "400000 100000" }))), 2);
  });
});
