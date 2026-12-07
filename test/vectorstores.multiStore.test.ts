import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it, mock } from "node:test";
import { createApp } from "../src/app.js";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import { config, type ResolvedConfig } from "../src/config.js";
import { BuiltinEmbeddings } from "../src/embeddings/builtin.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";
import { cleanupRetiredPhysicalCollections } from "../src/indexing/cleanup.js";
import { checkChromaHealth } from "../src/rag.js";
import { buildPhysicalCollection } from "../src/indexing/buildPhysicalCollection.js";
import { createIndexJobRunner, type IndexJobRunner } from "../src/indexing/jobRunner.js";
import { inProcessParser } from "../src/ingestion/parsingWorkerHost.js";
import { VectorStoreError } from "../src/vectorstores/errors.js";
import { createMemoryVectorStore, type MemoryVectorStore } from "../src/vectorstores/memory.js";
import { createStaticVectorStoreResolver } from "../src/vectorstores/resolver.js";
import type { CreateIndexSpec, VectorStoreChunk, VectorStoreMatch } from "../src/vectorstores/types.js";
import { openTestAdminAuth } from "./helpers/testAdminAuth.js";

/**
 * Two installed stores ("a" and "b", in memory) behind the real resolver interface, the real registry, routes, job
 * runner and build (only the embedding model and the file parser's worker thread are replaced): a collection is
 * created in "a", moved to "b" with PATCH and a re-index that copies every stored vector (no embedding call), and
 * then searched, edited and cleaned up in its new store.
 */

const DIMENSIONS = 4;

/** A deterministic 4-dimensional vector for a text (the fake model). */
function vectorOf(text: string): number[] {
  const vector = [0, 0, 0, 0];
  for (let index = 0; index < text.length; index++) vector[index % DIMENSIONS]! += text.charCodeAt(index) / 1000;
  return vector;
}

const stubEmbeddingTarget = async () => ({
  provider: "builtin" as const,
  model: DEFAULT_BUILTIN_EMBEDDING_MODEL,
  configured: true,
  supported: true,
  downloaded: true,
  approxDownloadMb: 0,
  ok: true,
  latencyMs: 0,
});

/** About 130 short lines: with chunkSize 100 each becomes a chunk, so step 5 runs in several slices of 64. */
function longDocument(prefix: string): string {
  return Array.from({ length: 130 }, (_, line) => `${prefix} line ${line}: a short sentence about the topic number ${line}.`).join("\n");
}

describe("a collection moves between two installed vector stores", () => {
  let root: string;
  let registry: SqliteRegistry;
  let runtimeConfig: ResolvedConfig;
  let runner: IndexJobRunner;
  let server: Server;
  let baseUrl: string;
  let storeA: MemoryVectorStore;
  let storeB: MemoryVectorStore;
  const createdIndexes: Array<{ store: string; spec: CreateIndexSpec }> = [];
  let embeddingCalls = 0;
  /** Store ids whose health check fails (GET /ready, /vector-stores). */
  const unreachable = new Set<string>();

  before(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "rag-multistore-"));
    registry = createSqliteCollectionRegistry({ dbPath: path.join(root, "registry.sqlite") });
    runtimeConfig = {
      ...config,
      projectRoot: root,
      uploadsDir: path.join(root, "collections"),
      requireAccessKey: false,
      vectorStores: [
        { id: "a", kind: "memory", label: "Store A" },
        { id: "b", kind: "memory", label: "Store B" },
      ],
    };
    storeA = createMemoryVectorStore({ id: "a" });
    storeB = createMemoryVectorStore({ id: "b" });
    for (const store of [storeA, storeB]) {
      const original = store.createIndex.bind(store);
      store.createIndex = async (spec, options) => {
        createdIndexes.push({ store: store.id, spec });
        return original(spec, options);
      };
    }
    const vectorStores = createStaticVectorStoreResolver([storeA, storeB], { labels: { a: "Store A", b: "Store B" } });
    runner = createIndexJobRunner({
      registry,
      runtimeConfig,
      log: () => {},
      vectorStores,
      jobDeps: {
        // The real build, with the stores the job runner resolved; only the model and the parser thread are replaced.
        buildPhysicalCollection: (input) => buildPhysicalCollection({
          ...input,
          log: () => {},
          deps: {
            ...input.deps,
            parser: inProcessParser,
            getEmbeddings: () => ({
              embedDocuments: async (texts: string[]) => {
                embeddingCalls += 1;
                return texts.map(vectorOf);
              },
            }) as never,
          },
        }),
      },
    });
    // The real check (ping, and a collection's count), except for the stores a test marks unreachable.
    const health: typeof checkChromaHealth = async (healthConfig, options) => (
      options?.store && unreachable.has(options.store.id)
        ? { ok: false, latencyMs: 1, error: "connect ECONNREFUSED", details: { reachable: false } }
        : checkChromaHealth(healthConfig, options)
    );
    const app = createApp({
      runtimeConfig,
      registry,
      jobRunner: runner,
      vectorStores,
      adminAuth: openTestAdminAuth(),
      logEvent: () => {},
      healthChecks: { checkEmbeddingTarget: stubEmbeddingTarget, checkVectorStoreHealth: health } as never,
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await runner.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    registry.close?.();
    await rm(root, { recursive: true, force: true });
    mock.restoreAll();
  });

  const json = async (response: Response) => ({ status: response.status, body: (await response.json()) as any });
  const send = (method: string, url: string, body?: unknown) => fetch(`${baseUrl}${url}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).then(json);
  const getCollection = async (id: string) => (await send("GET", `/v1/admin/collections/${id}`)).body.collection;
  async function reindex(id: string) {
    const started = await send("POST", `/v1/admin/collections/${id}/reindex`);
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await runner.drain();
    const job = await registry.getJob(started.body.job.id);
    assert.equal(job?.status, "succeeded", job?.error);
    return job!;
  }

  let collectionId: string;
  let firstIndex: string;
  let secondIndex: string;

  it("lists the installed stores in server-info, the first as the default", async () => {
    const info = await send("GET", "/v1/admin/server-info");
    assert.deepEqual(info.body.vectorStores, [
      { id: "a", kind: "memory", label: "Store A" },
      { id: "b", kind: "memory", label: "Store B" },
    ]);
  });

  it("refuses a store that is not installed with 422 VECTOR_STORE_NOT_INSTALLED", async () => {
    const created = await send("POST", "/v1/admin/collections", { displayName: "Nowhere", vectorStoreId: "qdrant" });
    assert.equal(created.status, 422);
    assert.equal(created.body.code, "VECTOR_STORE_NOT_INSTALLED");
    assert.deepEqual(created.body.details.installedVectorStores, ["a", "b"]);
    const validated = await send("POST", "/v1/admin/collections/validate", { displayName: "Nowhere", vectorStoreId: "qdrant" });
    assert.equal(validated.status, 422);
  });

  it("creates the collection in store a and indexes it there; the index is created with the vector length", async () => {
    const created = await send("POST", "/v1/admin/collections", {
      displayName: "Moving docs",
      vectorStoreId: "a",
      chunkSize: 100,
      chunkOverlap: 0,
      retrievalDistanceThreshold: 1000,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.collection.vectorStoreId, "a");
    collectionId = created.body.collection.id;

    const form = new FormData();
    form.append("files", new Blob([longDocument("Alpha")]), "alpha.txt");
    form.append("files", new Blob(["Beta is the second document. It is short."]), "beta.txt");
    const uploaded = await fetch(`${baseUrl}/v1/admin/collections/${collectionId}/files`, { method: "POST", body: form });
    assert.equal(uploaded.status, 201, await uploaded.text());

    const job = await reindex(collectionId);
    assert.equal(job.targetVectorStoreId, "a");
    assert.ok(embeddingCalls > 0);
    const collection = await getCollection(collectionId);
    firstIndex = collection.activePhysicalCollection;
    assert.equal(collection.vectorStoreId, "a");
    assert.equal(collection.activeVectorStoreId, "a");
    assert.equal(collection.indexState.status, "synced");
    assert.equal(collection.indexState.activeSnapshot.vectorStoreId, "a");
    assert.equal(collection.indexState.activeSnapshot.embeddingDimensions, DIMENSIONS);
    assert.ok(collection.chunkCount > 64, "more than one write slice");
    assert.ok(storeA.indexes.has(firstIndex));
    assert.equal(storeB.indexes.size, 0);
    // Created lazily, at the first write, with the length of the vectors (stores other than Chroma need it).
    assert.deepEqual(createdIndexes, [{ store: "a", spec: { name: firstIndex, metric: "l2", dimensions: DIMENSIONS } }]);
    const physical = await registry.getPhysicalCollection(firstIndex);
    assert.equal(physical?.vectorStoreId, "a");
    assert.equal(physical?.dimensions, DIMENSIONS);
  });

  it("PATCH vectorStoreId=b asks for a re-index and keeps searching the index in a until then", async () => {
    const patched = await send("PATCH", `/v1/admin/collections/${collectionId}`, { vectorStoreId: "b" });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal(patched.body.collection.vectorStoreId, "b");
    assert.equal(patched.body.collection.activeVectorStoreId, "a");
    assert.equal(patched.body.collection.indexState.status, "reindex_required");
    assert.deepEqual(patched.body.collection.indexState.changedFields, ["vectorStoreId"]);

    const refused = await send("PATCH", `/v1/admin/collections/${collectionId}`, { vectorStoreId: "qdrant" });
    assert.equal(refused.status, 422);
    assert.equal(refused.body.code, "VECTOR_STORE_NOT_INSTALLED");

    const validation = await send("POST", `/v1/admin/collections/${collectionId}/validate`, { vectorStoreId: "a" });
    assert.equal(validation.status, 200);
    assert.deepEqual(validation.body.impact.reindexFields, ["vectorStoreId"]);

    const ready = await send("GET", `/v1/rag/collections/${collectionId}/ready`);
    assert.equal(ready.body.vectorStore.id, "a");
    assert.equal(ready.body.desiredVectorStoreId, "b");
  });

  it("re-indexes into b by copying every stored vector: no embedding call, CHUNKS_REUSED, a's index retired", async () => {
    const callsBefore = embeddingCalls;
    const before = await getCollection(collectionId);
    const job = await reindex(collectionId);
    assert.equal(embeddingCalls, callsBefore, "the move re-embeds nothing");
    assert.equal(job.targetVectorStoreId, "b");
    assert.equal(job.mode, "incremental");
    assert.equal(job.reusedChunkCount, before.chunkCount);
    const events = await registry.listJobEvents({ tenantId: "default", userId: "t", requestId: "t" }, job.id);
    assert.ok(events.some((event) => event.code === "CHUNKS_REUSED"), "copy progress is reported");
    assert.equal(events.some((event) => event.code === "CHUNKS_EMBEDDED"), false);

    const collection = await getCollection(collectionId);
    secondIndex = collection.activePhysicalCollection;
    assert.notEqual(secondIndex, firstIndex);
    assert.equal(collection.activeVectorStoreId, "b");
    assert.equal(collection.indexState.status, "synced");
    assert.equal(collection.indexState.activeSnapshot.vectorStoreId, "b");
    assert.equal(await storeB.count(secondIndex), before.chunkCount);
    assert.deepEqual(createdIndexes.at(-1), { store: "b", spec: { name: secondIndex, metric: "l2", dimensions: DIMENSIONS } });
    // Texts and vectors are the ones stored in a.
    const [copied] = [...storeB.indexes.get(secondIndex)!.chunks.values()];
    const original = storeA.indexes.get(firstIndex)!.chunks.get(copied!.id);
    assert.deepEqual(copied!.vector, original?.vector);
    assert.equal(copied!.text, original?.text);

    const retired = await registry.getPhysicalCollection(firstIndex);
    assert.equal(retired?.status, "delete_pending");
    assert.equal(retired?.vectorStoreId, "a");
    const active = await registry.getPhysicalCollection(secondIndex);
    assert.equal(active?.vectorStoreId, "b");
  });

  it("cleanup deletes the retired index in its own store (a)", async () => {
    const cleaned = await cleanupRetiredPhysicalCollections({
      registry,
      runtimeConfig,
      vectorStores: createStaticVectorStoreResolver([storeA, storeB]),
      now: new Date(Date.now() + runtimeConfig.cleanupRetentionMs + 60_000),
      log: () => {},
    });
    assert.equal(cleaned, 1);
    assert.equal(storeA.indexes.has(firstIndex), false);
    assert.ok(storeB.indexes.has(secondIndex));
    assert.equal((await registry.getPhysicalCollection(firstIndex))?.status, "deleted");
  });

  it("searches the index in b", async () => {
    const queried: string[] = [];
    const original = storeB.query.bind(storeB);
    const query = mock.method(storeB, "query", async (name: string, vector: number[], topK: number): Promise<VectorStoreMatch[]> => {
      queried.push(name);
      return original(name, vector, topK);
    });
    const embed = mock.method(BuiltinEmbeddings.prototype, "embedQuery", async (_text: string, hooks: { onStart?: () => void } = {}) => {
      hooks.onStart?.();
      return vectorOf("topic number 7");
    });
    try {
      const result = await send("POST", `/v1/rag/collections/${collectionId}/retrieve`, { question: "Which topic?" });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.ok(result.body.sources.length > 0);
      assert.deepEqual(queried, [secondIndex]);
    } finally {
      query.mock.restore();
      embed.mock.restore();
    }
  });

  it("refuses a query vector of another length with 409 before the store is called", async () => {
    const query = mock.method(storeB, "query");
    const embed = mock.method(BuiltinEmbeddings.prototype, "embedQuery", async (_text: string, hooks: { onStart?: () => void } = {}) => {
      hooks.onStart?.();
      return [0.1, 0.2, 0.3];
    });
    try {
      const result = await send("POST", `/v1/rag/collections/${collectionId}/retrieve`, { question: "Which topic?" });
      assert.equal(result.status, 409);
      assert.equal(result.body.code, "EMBEDDING_DIMENSION_MISMATCH");
      assert.equal(result.body.details.expectedDimensions, DIMENSIONS);
      assert.equal(result.body.details.gotDimensions, 3);
      assert.equal(query.mock.callCount(), 0);
    } finally {
      query.mock.restore();
      embed.mock.restore();
    }
  });

  it("deleting a document removes its chunks from the active index in b", async () => {
    const before = await storeB.count(secondIndex);
    const betaChunks = [...storeB.indexes.get(secondIndex)!.chunks.values()].filter((chunk) => String(chunk.metadata.sourcePath).endsWith("beta.txt"));
    assert.ok(betaChunks.length > 0);
    const response = await fetch(`${baseUrl}/v1/admin/collections/${collectionId}/files/beta.txt`, { method: "DELETE" });
    assert.equal(response.status, 204);
    assert.equal(await storeB.count(secondIndex), before - betaChunks.length);
    assert.equal([...storeB.indexes.get(secondIndex)!.chunks.values()].some((chunk) => String(chunk.metadata.sourcePath).endsWith("beta.txt")), false);
  });

  it("reports every store in /ready and GET /v1/admin/vector-stores; a down store without active indexes only warns", async () => {
    const ready = await send("GET", "/ready?details=true");
    assert.equal(ready.status, 200);
    assert.equal(ready.body.chromaUrl, null, "Chroma is not installed here");
    assert.equal(ready.body.dependencies.chroma, undefined);
    assert.deepEqual(ready.body.vectorStores.map((store: any) => [store.id, store.kind, store.label, store.reachable, store.activeCollections]), [
      ["a", "memory", "Store A", true, 0],
      ["b", "memory", "Store B", true, 1],
    ]);
    assert.ok(ready.body.checks.some((check: any) => check.code === "VECTOR_STORE_REACHABLE" && check.details.vectorStoreId === "b"));

    unreachable.add("a");
    try {
      const degraded = await send("GET", "/ready?details=true");
      const check = degraded.body.checks.find((item: any) => item.details?.vectorStoreId === "a");
      assert.equal(check.code, "VECTOR_STORE_UNREACHABLE");
      assert.equal(check.status, "warn");
      assert.equal(check.blocking, false);
      assert.ok(degraded.body.warningCodes.includes("VECTOR_STORE_UNREACHABLE"));
      assert.equal(degraded.body.blockerCodes.includes("VECTOR_STORE_UNREACHABLE"), false);
      assert.equal(degraded.body.retrieveReady, true);

      const stores = await send("GET", "/v1/admin/vector-stores");
      assert.equal(stores.status, 200);
      assert.equal(stores.body.defaultVectorStoreId, "a");
      assert.deepEqual(stores.body.vectorStores.map((store: any) => [store.id, store.default, store.reachable, store.collectionCount, store.activeCollectionCount]), [
        ["a", true, false, 0, 0],
        ["b", false, true, 1, 1],
      ]);
    } finally {
      unreachable.clear();
    }

    // The store that holds the tenant's active index blocks search when it is down.
    unreachable.add("b");
    try {
      const blocked = await send("GET", "/ready?details=true");
      assert.ok(blocked.body.blockerCodes.includes("VECTOR_STORE_UNREACHABLE"));
      assert.equal(blocked.body.retrieveReady, false);
    } finally {
      unreachable.clear();
    }
  });

  it("reports the active index's store in the collection's /ready (chroma fields kept as aliases)", async () => {
    const ready = await send("GET", `/v1/rag/collections/${collectionId}/ready`);
    assert.equal(ready.status, 200);
    assert.deepEqual(ready.body.vectorStore, {
      id: "b", kind: "memory", label: "Store B", installed: true, readable: true, count: await storeB.count(secondIndex),
    });
    assert.equal(ready.body.desiredVectorStoreId, "b");
    assert.equal(ready.body.chromaReadable, true);
    assert.equal(ready.body.chromaCount, ready.body.vectorStore.count);
  });

  it("answers 503 VECTOR_STORE_NOT_INSTALLED when the active index's store is not installed any more", async () => {
    const onlyA = createApp({
      runtimeConfig,
      registry,
      jobRunner: runner,
      vectorStores: createStaticVectorStoreResolver([storeA]),
      adminAuth: openTestAdminAuth(),
      logEvent: () => {},
    });
    const other = await new Promise<Server>((resolve) => {
      const started = onlyA.listen(0, () => resolve(started));
    });
    try {
      const url = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
      const response = await fetch(`${url}/v1/rag/collections/${collectionId}/retrieve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "Which topic?" }),
      });
      const body = (await response.json()) as any;
      assert.equal(response.status, 503);
      assert.equal(body.code, "VECTOR_STORE_NOT_INSTALLED");
      assert.equal(body.details.vectorStoreId, "b");
      const ready = (await (await fetch(`${url}/v1/rag/collections/${collectionId}/ready`)).json()) as any;
      assert.equal(ready.vectorStore.installed, false);
      assert.ok(ready.blockers.some((issue: any) => issue.code === "VECTOR_STORE_NOT_INSTALLED"));
      assert.equal(ready.capabilities.reindex, false);
      // The system report says so too: an active index of the tenant is in a store that is not installed (a blocker).
      const system = (await (await fetch(`${url}/ready?details=true`)).json()) as any;
      const missing = system.checks.find((check: any) => check.code === "VECTOR_STORE_NOT_INSTALLED");
      assert.deepEqual(missing?.details, { vectorStoreId: "b", activeCollections: 1 });
      assert.ok(system.blockerCodes.includes("VECTOR_STORE_NOT_INSTALLED"));
      assert.equal(system.retrieveReady, false);
      assert.equal(system.indexReady, true, "indexing into an installed store still works");
    } finally {
      await new Promise<void>((resolve) => other.close(() => resolve()));
    }
  });

  it("a move into b that fails while b is unreachable leaves its half-built index; cleanup removes it once b answers again", async () => {
    // A second collection, indexed in a and then moved to b.
    const created = await send("POST", "/v1/admin/collections", {
      displayName: "Interrupted move",
      vectorStoreId: "a",
      chunkSize: 100,
      chunkOverlap: 0,
      retrievalDistanceThreshold: 1000,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id: string = created.body.collection.id;
    const form = new FormData();
    form.append("files", new Blob([longDocument("Gamma")]), "gamma.txt");
    const uploaded = await fetch(`${baseUrl}/v1/admin/collections/${id}/files`, { method: "POST", body: form });
    assert.equal(uploaded.status, 201, await uploaded.text());
    await reindex(id);
    const indexInA: string = (await getCollection(id)).activePhysicalCollection;
    const chunksInA = await storeA.count(indexInA);
    assert.equal((await send("PATCH", `/v1/admin/collections/${id}`, { vectorStoreId: "b" })).status, 200);

    // b takes the first slice of the copy and then stops answering: no further write, and no delete either.
    let down = false;
    let writes = 0;
    const refused = () => new VectorStoreError("unreachable", "connect ECONNREFUSED");
    const upsert = storeB.upsert.bind(storeB);
    const dropIndex = storeB.dropIndex.bind(storeB);
    const mocks = [
      mock.method(storeB, "upsert", async (name: string, chunks: VectorStoreChunk[]): Promise<void> => {
        writes += 1;
        if (writes > 1) down = true;
        if (down) throw refused();
        await upsert(name, chunks);
      }),
      mock.method(storeB, "dropIndex", async (name: string): Promise<void> => {
        if (down) throw refused();
        await dropIndex(name);
      }),
    ];
    const cleanup = (now: Date) => cleanupRetiredPhysicalCollections({
      registry,
      runtimeConfig,
      vectorStores: createStaticVectorStoreResolver([storeA, storeB]),
      now,
      log: () => {},
    });
    try {
      const started = await send("POST", `/v1/admin/collections/${id}/reindex`);
      assert.equal(started.status, 202, JSON.stringify(started.body));
      await runner.drain();
      const job = await registry.getJob(started.body.job.id);
      assert.equal(job?.status, "failed");
      assert.equal(job?.targetVectorStoreId, "b");
      assert.match(job?.error ?? "", /ECONNREFUSED/);
      const halfBuilt = job!.targetPhysicalCollection;

      // The build could not remove what it had written: the half-built index is still in b.
      const left = await storeB.count(halfBuilt);
      assert.ok(left > 0 && left < chunksInA, `${left} of ${chunksInA} chunks`);
      const failed = await registry.getPhysicalCollection(halfBuilt);
      assert.equal(failed?.status, "failed_build");
      assert.equal(failed?.vectorStoreId, "b");
      assert.equal(failed?.cleanupError, job?.error);
      assert.equal(failed?.deleteAfter, job?.finishedAt, "due for one cleanup pass");

      // b is still down: the pass fails and is tried again later (not at the next tick); the record says what happened to the job.
      assert.equal(await cleanup(new Date()), 0);
      assert.ok(storeB.indexes.has(halfBuilt));
      const waiting = await registry.getPhysicalCollection(halfBuilt);
      assert.equal(waiting?.status, "failed_build");
      assert.equal(waiting?.cleanupError, job?.error);
      const nextAttempt = new Date(waiting?.deleteAfter ?? "");
      assert.ok(nextAttempt.getTime() > Date.now() + 5 * 60_000, waiting?.deleteAfter);
      assert.equal(await cleanup(new Date(Date.now() + 60_000)), 0);

      // b answers again: the next attempt removes the half-built index, in b only.
      down = false;
      assert.equal(await cleanup(nextAttempt), 1);
      assert.equal(storeB.indexes.has(halfBuilt), false);
      const cleaned = await registry.getPhysicalCollection(halfBuilt);
      assert.equal(cleaned?.status, "failed_build");
      assert.equal(cleaned?.cleanupError, job?.error);
      assert.equal(cleaned?.deleteAfter, undefined);
      assert.equal(await cleanup(new Date(nextAttempt.getTime() + 24 * 60 * 60_000)), 0, "never due again");

      // Nothing else was touched: the collection still reads its index in a, and the other collection's index in b is there.
      const collection = await getCollection(id);
      assert.equal(collection.activePhysicalCollection, indexInA);
      assert.equal(collection.activeVectorStoreId, "a");
      assert.equal(await storeA.count(indexInA), chunksInA);
      assert.ok(storeB.indexes.has(secondIndex));
    } finally {
      for (const item of mocks) item.mock.restore();
    }
  });
});
