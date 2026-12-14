import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import type { CollectionRegistry, RagCollection, RequestContext } from "../src/collections/types.js";
import type { ResolvedConfig } from "../src/config.js";
import { sourceFingerprint } from "../src/documents/collectionFiles.js";
import { createFolderScanCycle } from "../src/indexing/folderScan.js";
import { publicSourcePath } from "../src/paths.js";
import { makeTestRuntimeConfig } from "./helpers/collections.js";

const context: RequestContext = { tenantId: "tenant-a", userId: "admin", requestId: "req-1" };
const INTERVAL_MS = 5 * 60_000;

type CheckStub = NonNullable<Parameters<typeof createFolderScanCycle>[0]["checkEmbedding"]>;
const okCheck: CheckStub = async () => ({ supported: true, configured: true }) as never;

describe("folder check cycle", () => {
  let registry: CollectionRegistry;
  let runtimeConfig: ResolvedConfig;
  let root: string;
  let cleanup: () => Promise<void>;
  let started: string[];
  let clock: number;
  const messages: string[] = [];
  const silentLog = { log: (message?: unknown) => void messages.push(String(message)), error: (message?: unknown) => void messages.push(String(message)) };

  beforeEach(async () => {
    const made = await makeTestRuntimeConfig({ folderScanIntervalMinutes: 5 });
    cleanup = made.cleanup;
    root = await fs.realpath(await fs.mkdtemp(path.join(made.projectRoot, "folders-")));
    runtimeConfig = { ...made.runtimeConfig, sourceFoldersDir: root };
    registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    started = [];
    clock = 1_000_000_000;
    messages.length = 0;
  });

  afterEach(async () => {
    registry.close?.();
    await cleanup();
  });

  function cycle(checkEmbedding: CheckStub = okCheck) {
    return createFolderScanCycle({
      registry,
      jobRunner: { start: (id: string) => void started.push(id) },
      runtimeConfig,
      log: silentLog,
      now: () => clock,
      checkEmbedding,
    });
  }

  async function makeCollection(name: string, sourceFolder: string | null): Promise<RagCollection> {
    return registry.createCollection(context, {
      displayName: name,
      embeddingModel: "test-model",
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 5,
      retrievalDistanceThreshold: 1,
      sourceFolder,
    });
  }

  async function writeFolder(name: string, files: Record<string, string>): Promise<string> {
    const folder = path.join(root, name);
    for (const [file, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(folder, file)), { recursive: true });
      await fs.writeFile(path.join(folder, file), content);
    }
    return folder;
  }

  /** Gives the collection an active index and a finished job that saw `fingerprint`. */
  async function finishJob(collection: RagCollection, fingerprint: string | null, outcome: "succeeded" | "failed"): Promise<void> {
    const queued = await registry.beginIndexJob(context, collection.id, { mode: "auto" });
    const job = await registry.markIndexJobRunning(queued.id);
    if (fingerprint) registry.setIndexJobSourceFingerprint(job.id, fingerprint);
    if (outcome === "failed") {
      await registry.failIndexJob(job.id, "boom");
      return;
    }
    await registry.createPhysicalCollectionRecord({
      name: job.targetPhysicalCollection,
      tenantId: context.tenantId,
      collectionId: collection.id,
      version: job.targetVersion,
      storeConfiguration: job.targetStoreConfiguration,
    });
    await registry.completeIndexJob(job.id, {
      activePhysicalCollection: job.targetPhysicalCollection,
      activeVersion: job.targetVersion,
      documentCount: 1,
      chunkCount: 1,
      retentionMs: 0,
    });
  }

  /** A folder collection that has been indexed from the folder as it is now. */
  async function indexedFolderCollection(files: Record<string, string> = { "a.txt": "alpha", "sub/b.md": "# beta" }) {
    const folder = await writeFolder("docs", files);
    const collection = await makeCollection("Docs", "docs");
    await finishJob(collection, await sourceFingerprint(folder), "succeeded");
    return { collection, folder };
  }

  it("does nothing when the interval is 0", async () => {
    await indexedFolderCollection();
    runtimeConfig.folderScanIntervalMinutes = 0;
    assert.deepEqual(await cycle()(), []);
    assert.deepEqual(started, []);
  });

  it("does nothing when no server folder root is configured", async () => {
    await indexedFolderCollection();
    runtimeConfig.sourceFoldersDir = null;
    assert.deepEqual(await cycle()(), []);
    assert.deepEqual(started, []);
  });

  it("leaves a collection that was never indexed to a person", async () => {
    await writeFolder("docs", { "a.txt": "alpha" });
    const collection = await makeCollection("Docs", "docs");
    const results = await cycle()();
    assert.deepEqual(results, [{ collectionId: collection.id, outcome: "never_indexed" }]);
    assert.deepEqual(started, []);
  });

  it("starts nothing when the folder is unchanged since the last finished job", async () => {
    const { collection } = await indexedFolderCollection();
    const results = await cycle()();
    assert.deepEqual(results, [{ collectionId: collection.id, outcome: "unchanged" }]);
    assert.deepEqual(started, []);
    assert.equal(await registry.getActiveJobForCollection(context, collection.id), null);
  });

  async function assertStartedOnce(collection: RagCollection): Promise<void> {
    const results = await cycle()();
    assert.equal(results.length, 1);
    assert.equal(results[0]?.outcome, "started");
    assert.equal(results[0]?.collectionId, collection.id);
    assert.deepEqual(started, [results[0]?.jobId]);
    const job = await registry.getJob(results[0]!.jobId!);
    assert.equal(job?.requestedMode, "auto");
    assert.equal(job?.status, "queued");
    assert.equal(job?.collectionId, collection.id);
    const updated = await registry.getVisibleCollection(context, collection.id);
    assert.equal(updated?.documentsChanged, true);
  }

  it("starts an incremental re-index when a file was added", async () => {
    const { collection, folder } = await indexedFolderCollection();
    await fs.writeFile(path.join(folder, "sub", "new.txt"), "new file");
    await assertStartedOnce(collection);
  });

  it("starts a re-index when a file was modified (size)", async () => {
    const { collection, folder } = await indexedFolderCollection();
    await fs.writeFile(path.join(folder, "a.txt"), "alpha, longer than before");
    await assertStartedOnce(collection);
  });

  it("starts a re-index when only the modification time changed", async () => {
    const { collection, folder } = await indexedFolderCollection();
    const future = new Date(Date.now() + 60_000);
    await fs.utimes(path.join(folder, "a.txt"), future, future);
    await assertStartedOnce(collection);
  });

  it("starts a re-index when a file was removed", async () => {
    const { collection, folder } = await indexedFolderCollection();
    await fs.rm(path.join(folder, "sub", "b.md"));
    await assertStartedOnce(collection);
  });

  it("ignores files that are not indexable", async () => {
    const { collection, folder } = await indexedFolderCollection();
    await fs.writeFile(path.join(folder, "notes.unknownext"), "nothing");
    const results = await cycle()();
    assert.deepEqual(results, [{ collectionId: collection.id, outcome: "unchanged" }]);
  });

  it("reports job_active while a job is queued or running", async () => {
    const { collection, folder } = await indexedFolderCollection();
    await fs.writeFile(path.join(folder, "extra.txt"), "extra");
    const queued = await registry.beginIndexJob(context, collection.id, { mode: "auto" });
    assert.deepEqual(await cycle()(), [{ collectionId: collection.id, outcome: "job_active" }]);
    await registry.markIndexJobRunning(queued.id);
    clock += INTERVAL_MS;
    assert.deepEqual(await cycle()(), [{ collectionId: collection.id, outcome: "job_active" }]);
    assert.deepEqual(started, []);
  });

  it("does not retry a failed job until the files change again", async () => {
    const { collection, folder } = await indexedFolderCollection();
    await fs.writeFile(path.join(folder, "bad.txt"), "bad");
    await finishJob(collection, await sourceFingerprint(folder), "failed");

    const run = cycle();
    assert.deepEqual(await run(), [{ collectionId: collection.id, outcome: "unchanged" }]);
    clock += INTERVAL_MS;
    assert.deepEqual(await run(), [{ collectionId: collection.id, outcome: "unchanged" }]);
    assert.deepEqual(started, []);

    await fs.writeFile(path.join(folder, "bad.txt"), "fixed and longer");
    clock += INTERVAL_MS;
    const results = await run();
    assert.equal(results[0]?.outcome, "started");
    assert.equal(started.length, 1);
  });

  it("runs at most once per interval", async () => {
    const { collection, folder } = await indexedFolderCollection();
    const run = cycle();
    assert.deepEqual(await run(), [{ collectionId: collection.id, outcome: "unchanged" }]);

    await fs.writeFile(path.join(folder, "late.txt"), "late");
    clock += INTERVAL_MS - 1;
    assert.deepEqual(await run(), []);
    assert.deepEqual(started, []);

    clock += 1;
    const results = await run();
    assert.equal(results[0]?.outcome, "started");
    assert.equal(started.length, 1);
  });

  it("skips the re-index when the embedding is unavailable and starts no job", async () => {
    const { collection, folder } = await indexedFolderCollection();
    await fs.writeFile(path.join(folder, "more.txt"), "more");
    const logged: Array<Record<string, unknown>> = [];
    const run = createFolderScanCycle({
      registry,
      jobRunner: { start: (id: string) => void started.push(id) },
      runtimeConfig,
      log: silentLog,
      logEvent: (event) => void logged.push({ ...event }),
      now: () => clock,
      checkEmbedding: async () => {
        throw new Error("embedding is down");
      },
    });
    const results = await run();
    assert.equal(results.length, 1);
    assert.equal(results[0]?.outcome, "embedding_unavailable");
    assert.match(results[0]?.message ?? "", /embedding is down/);
    assert.deepEqual(started, []);
    assert.equal(await registry.getActiveJobForCollection(context, collection.id), null);
    assert.equal(logged.length, 1);
    assert.equal(logged[0]?.operation, "folder_scan");
    assert.equal(logged[0]?.status, "skipped");
  });

  it("reports folder_unavailable when the folder is gone", async () => {
    const { collection, folder } = await indexedFolderCollection();
    await fs.rm(folder, { recursive: true, force: true });
    const results = await cycle()();
    assert.equal(results.length, 1);
    assert.equal(results[0]?.collectionId, collection.id);
    assert.equal(results[0]?.outcome, "folder_unavailable");
    assert.deepEqual(started, []);
  });

  it("only looks at folder collections, never at uploads collections", async () => {
    const { collection } = await indexedFolderCollection();
    const uploads = await makeCollection("Uploads", null);
    await finishJob(uploads, null, "succeeded");

    assert.deepEqual(registry.listFolderCollections().map((entry) => entry.id), [collection.id]);
    const results = await cycle()();
    assert.deepEqual(results.map((result) => result.collectionId), [collection.id]);
  });
});

describe("publicSourcePath", () => {
  const projectRoot = path.resolve("/srv/ragstation");
  const sourceFoldersDir = path.resolve("/srv/folders");

  it("returns a path under the server folder root relative to it, with forward slashes", () => {
    const input = path.join(sourceFoldersDir, "hr", "policies", "leave.pdf");
    assert.equal(publicSourcePath(input, { projectRoot, sourceFoldersDir }), "hr/policies/leave.pdf");
  });

  it("returns a project-relative path for files under the project root", () => {
    const input = path.join(projectRoot, "data", "collections", "abc", "x.pdf");
    assert.equal(publicSourcePath(input, { projectRoot, sourceFoldersDir }), "data/collections/abc/x.pdf");
    assert.equal(publicSourcePath(input, { projectRoot, sourceFoldersDir: null }), "data/collections/abc/x.pdf");
    assert.equal(publicSourcePath("data/collections/abc/x.pdf", { projectRoot }), "data/collections/abc/x.pdf");
  });

  it("never returns an absolute path elsewhere: only the file name", () => {
    const input = path.resolve("/somewhere/else/secret.pdf");
    assert.equal(publicSourcePath(input, { projectRoot, sourceFoldersDir }), "secret.pdf");
    assert.equal(publicSourcePath(input, { projectRoot }), "secret.pdf");
  });
});
