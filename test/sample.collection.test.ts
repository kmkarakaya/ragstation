import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import type { CollectionRegistry } from "../src/collections/types.js";
import { config, type ResolvedConfig } from "../src/config.js";
import { collectionFolder } from "../src/documents/collectionFiles.js";
import type { EmbeddingTargetStatus } from "../src/embeddings/index.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";
import type { IndexJobRunner } from "../src/indexing/jobRunner.js";
import { DEFAULT_BUILTIN_RERANK_MODEL, DEFAULT_RERANK_CANDIDATES } from "../src/reranking/models.js";
import {
  ensureSampleCollection,
  findSampleSourcePath,
  SAMPLE_COLLECTION_NAME,
  SAMPLE_OCR_LANGUAGES,
} from "../src/samples/sampleCollection.js";

const silentLog = { log: () => {}, error: () => {} };

function recordingRunner(started: string[]): IndexJobRunner {
  return {
    start: (jobId: string) => { started.push(jobId); },
    abort: () => false,
    drain: async () => {},
    shutdown: async () => {},
  } as unknown as IndexJobRunner;
}

const availableBuiltin = async (): Promise<EmbeddingTargetStatus> => ({
  provider: "builtin",
  model: DEFAULT_BUILTIN_EMBEDDING_MODEL,
  configured: true,
  supported: true,
  downloaded: false,
  approxDownloadMb: 346,
  ok: true,
  latencyMs: 0,
});

describe("first-run sample collection", () => {
  let projectRoot: string;
  let registry: CollectionRegistry;
  let runtimeConfig: ResolvedConfig;

  beforeEach(async () => {
    projectRoot = await mkdtemp(path.join(os.tmpdir(), "rag-sample-"));
    await mkdir(path.join(projectRoot, "data", "sample"), { recursive: true });
    await writeFile(path.join(projectRoot, "data", "sample", "doc.md"), "# Sample\nHello.");
    // Neither indexed nor uploadable: skipped by the copy, as an upload would refuse them.
    await writeFile(path.join(projectRoot, "data", "sample", ".hidden.md"), "hidden");
    await writeFile(path.join(projectRoot, "data", "sample", "notes.xyz"), "unsupported");
    registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    runtimeConfig = {
      ...config,
      projectRoot,
      uploadsDir: path.join(projectRoot, "data", "collections"),
      sampleCollectionEnabled: true,
      embedding: { ...config.embedding },
    };
  });

  afterEach(async () => {
    await rm(projectRoot, { recursive: true, force: true });
  });

  it("creates the sample collection, copies data/sample into its folder and starts indexing it on an empty registry", async () => {
    const started: string[] = [];
    const result = await ensureSampleCollection({
      registry, jobRunner: recordingRunner(started), runtimeConfig, log: silentLog, checkEmbedding: availableBuiltin,
    });

    assert.equal(result.status, "created-and-indexing");
    const collections = await registry.listVisibleCollections({ tenantId: "default", userId: "x", requestId: "r" });
    assert.equal(collections.length, 1);
    assert.equal(collections[0].displayName, SAMPLE_COLLECTION_NAME);
    // The sample documents are in the collection's own folder, as if uploaded; the originals stay.
    const folder = collectionFolder(runtimeConfig, collections[0].id);
    assert.deepEqual(await readdir(folder), ["doc.md"]);
    assert.equal(await readFile(path.join(folder, "doc.md"), "utf8"), "# Sample\nHello.");
    assert.deepEqual((await readdir(path.join(projectRoot, "data", "sample"))).sort(), [".hidden.md", "doc.md", "notes.xyz"]);
    assert.equal(collections[0].embeddingProvider, "builtin");
    assert.equal(started.length, 1);
  });

  it("switches every optional feature on, however the server's defaults for new collections are set", async () => {
    // The server setting of a new collection is off here (its default is on), to show the sample collection does
    // not follow it: a new user must be able to try every feature on the sample, whichever way the server is set.
    const defaultsOff = {
      ...runtimeConfig,
      collectionDefaults: { ...runtimeConfig.collectionDefaults, hybridSearch: false, neighbourPassages: false },
    };
    const result = await ensureSampleCollection({
      registry, jobRunner: recordingRunner([]), runtimeConfig: defaultsOff, log: silentLog, checkEmbedding: availableBuiltin,
    });
    assert.equal(result.status, "created-and-indexing");

    const [sample] = await registry.listVisibleCollections({ tenantId: "default", userId: "x", requestId: "r" });
    assert.equal(sample.hybridSearch, true, "hybrid search is on");
    assert.equal(sample.neighbourPassages, true, "neighbouring passages are on");
    assert.equal(sample.mmr, true, "MMR diversity is on");
    assert.equal(sample.mmrLambda, null, "its lambda is the default");
    assert.equal(sample.ocr, true, "OCR is on");
    assert.deepEqual(sample.ocrLanguages, [...SAMPLE_OCR_LANGUAGES], "the sample documents are read in their own language");
    assert.equal(sample.rerankModel, DEFAULT_BUILTIN_RERANK_MODEL, "the reranker is on");
    assert.equal(sample.rerankCandidates, DEFAULT_RERANK_CANDIDATES);
    // What is left to the defaults: the weight of the keyword ranking and the neighbour window (null = default).
    assert.equal(sample.keywordWeight, null);
    assert.equal(sample.neighbourWindow, null);
    assert.equal(sample.rerankMinScore, undefined, "no relevance filter, so nothing is dropped");
  });

  it("never runs again once any collection exists, even if the sample was deleted", async () => {
    const started: string[] = [];
    const first = await ensureSampleCollection({
      registry, jobRunner: recordingRunner(started), runtimeConfig, log: silentLog, checkEmbedding: availableBuiltin,
    });
    assert.equal(first.status, "created-and-indexing");
    const context = { tenantId: "default", userId: "x", requestId: "r" };
    const [sample] = await registry.listVisibleCollections(context);
    await registry.deleteCollection(context, sample.id);
    assert.equal((await registry.listVisibleCollections(context)).length, 0);

    const second = await ensureSampleCollection({
      registry, jobRunner: recordingRunner(started), runtimeConfig, log: silentLog, checkEmbedding: availableBuiltin,
    });
    assert.equal(second.status, "not-first-start");
    assert.equal(started.length, 1);
  });

  it("does nothing when disabled or when there are no sample documents", async () => {
    const disabled = await ensureSampleCollection({
      registry, jobRunner: recordingRunner([]), runtimeConfig: { ...runtimeConfig, sampleCollectionEnabled: false }, log: silentLog,
    });
    assert.equal(disabled.status, "disabled");

    await rm(path.join(projectRoot, "data", "sample"), { recursive: true, force: true });
    const missing = await ensureSampleCollection({ registry, jobRunner: recordingRunner([]), runtimeConfig, log: silentLog });
    assert.equal(missing.status, "no-sample-documents");
    assert.equal(await registry.countAllCollections(), 0);
  });

  it("keeps the collection but does not start indexing when the embedding is unavailable", async () => {
    const started: string[] = [];
    const result = await ensureSampleCollection({
      registry,
      jobRunner: recordingRunner(started),
      runtimeConfig,
      log: silentLog,
      // The built-in model cannot be used here (for example an unsupported model in a test double).
      checkEmbedding: async (_runtimeConfig, target) => ({
        provider: "builtin",
        model: target.model,
        configured: true,
        supported: false,
        ok: false,
        latencyMs: 1,
        error: "not available",
      }),
    });

    assert.equal(result.status, "created-not-indexed");
    assert.equal(await registry.countAllCollections(), 1);
    assert.equal(started.length, 0);
  });

  it("says so and starts no job when the sample documents cannot be copied (for example a read-only ./data)", async () => {
    // The uploads root is a file: no collection folder can be made in it.
    const blocked = path.join(projectRoot, "not-a-folder");
    await writeFile(blocked, "x");
    const started: string[] = [];
    const logged: string[] = [];
    const result = await ensureSampleCollection({
      registry,
      jobRunner: recordingRunner(started),
      runtimeConfig: { ...runtimeConfig, uploadsDir: blocked },
      log: { log: (line: string) => { logged.push(line); }, error: () => {} },
      checkEmbedding: availableBuiltin,
    });

    assert.equal(result.status, "created-not-indexed");
    assert.match((result as { reason: string }).reason, /could not be copied/);
    assert.match(logged.join("\n"), /created without documents.*Upload documents/s);
    assert.equal(started.length, 0);
  });

  it("falls back to samples/ (the Docker image layout) when data/sample does not exist", async () => {
    await rm(path.join(projectRoot, "data", "sample"), { recursive: true, force: true });
    await mkdir(path.join(projectRoot, "samples"), { recursive: true });
    await writeFile(path.join(projectRoot, "samples", "doc.md"), "Hello.");
    assert.equal(findSampleSourcePath(projectRoot), path.join(projectRoot, "samples"));
  });
});
