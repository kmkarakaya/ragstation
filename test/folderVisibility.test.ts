import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import type { IndexJob, RagCollection, RequestContext } from "../src/collections/types.js";
import type { ResolvedConfig } from "../src/config.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";
import { resolveCollectionSource, sourceSnapshot } from "../src/documents/collectionFiles.js";
import { createAdminAuthService } from "../src/http/adminAuth.js";
import type { IndexJobRunner } from "../src/indexing/jobRunner.js";
import { runIndexJob } from "../src/indexing/jobs.js";
import { loginAs, seedAdminUsers } from "./helpers/authSession.js";
import { makeTestRuntimeConfig } from "./helpers/collections.js";

const context: RequestContext = { tenantId: "default", userId: "boss", requestId: "req-1" };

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
const stubJobRunner = { start: () => {}, abort: () => false, drain: async () => {}, shutdown: async () => {} } as unknown as IndexJobRunner;

describe("index jobs and the files route show what changed", () => {
  let projectRoot: string;
  let cleanup: () => Promise<void>;
  let runtimeConfig: ResolvedConfig;
  let sourceRoot: string;
  let registry: SqliteRegistry;
  let server: Server | undefined;
  let baseUrl: string;
  let admin: string;
  let clock: number;

  async function write(relative: string, content: string, mtimeSeconds?: number) {
    const target = path.join(sourceRoot, "docs", relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
    // Distinct, fixed modification times, so the changes are not a matter of file system timestamp resolution.
    const time = new Date((mtimeSeconds ?? ++clock) * 1000);
    await fs.utimes(target, time, time);
  }

  async function makeCollection(sourceFolder: string | null, name = "Docs"): Promise<RagCollection> {
    return registry.createCollection(context, {
      displayName: name,
      embeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL,
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 5,
      retrievalDistanceThreshold: 1,
      sourceFolder,
    });
  }

  /** Runs a whole job with the build replaced by one that reports the source snapshot like the real build does. */
  async function runJob(collection: RagCollection, as: Partial<RequestContext> = {}, outcome: "succeeded" | "failed" = "succeeded"): Promise<IndexJob> {
    const queued = await registry.beginIndexJob({ ...context, ...as }, collection.id, { mode: "auto" });
    return runIndexJob({
      registry,
      jobId: queued.id,
      runtimeConfig,
      log: () => {},
      deps: {
        buildPhysicalCollection: async (input) => {
          const source = await resolveCollectionSource(runtimeConfig, input.collection);
          await input.onSourceSnapshot?.(await sourceSnapshot(source.folder));
          if (outcome === "failed") throw new Error("boom");
          return { sourceDocumentCount: 1, parsedSourceDocumentCount: 1, indexedFileCount: 1, chunkCount: 1 };
        },
      },
    });
  }

  async function startApp() {
    const app = createApp({
      runtimeConfig,
      registry,
      jobRunner: stubJobRunner,
      adminAuth: createAdminAuthService({ users: registry }),
      healthChecks: { checkEmbeddingTarget: stubEmbeddingTarget } as any,
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    admin = await loginAs(baseUrl, "boss");
  }

  async function getJson(requestPath: string): Promise<any> {
    const response = await fetch(`${baseUrl}${requestPath}`, { headers: { cookie: admin } });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }

  beforeEach(async () => {
    const made = await makeTestRuntimeConfig({ rateLimitEnabled: false });
    projectRoot = made.projectRoot;
    cleanup = made.cleanup;
    sourceRoot = path.join(projectRoot, "server-folders");
    await fs.mkdir(path.join(sourceRoot, "docs"), { recursive: true });
    runtimeConfig = { ...made.runtimeConfig, embedding: { ...made.runtimeConfig.embedding }, sourceFoldersDir: sourceRoot, folderScanIntervalMinutes: 5 };
    registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    await seedAdminUsers(registry, [{ username: "boss", role: "admin" }]);
    clock = 1_700_000_000;
  });

  afterEach(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    registry.close?.();
    await cleanup();
  });

  describe("jobs", () => {
    it("the first index of a collection has every file added, and the job says who started it", async () => {
      await write("a.txt", "alpha");
      await write("sub/b.md", "# beta");
      const collection = await makeCollection("docs");
      const job = await runJob(collection, { userId: "system:folder-scan" });
      assert.equal(job.status, "succeeded");
      assert.equal(job.requestedBy, "system:folder-scan");
      assert.deepEqual(job.changes, {
        added: 2, changed: 0, removed: 0, unchanged: 0, addedFiles: ["a.txt", "sub/b.md"], changedFiles: [], removedFiles: [],
      });
    });

    it("a later job records added, changed and removed files compared with the last succeeded job", async () => {
      await write("keep.txt", "same");
      await write("edit.txt", "before");
      await write("gone.txt", "bye");
      const collection = await makeCollection("docs");
      await runJob(collection);

      await write("edit.txt", "after, longer");
      await fs.rm(path.join(sourceRoot, "docs", "gone.txt"));
      await write("new.pdf-not-a-pdf.txt", "fresh");
      await write("ignored.unknownext", "not supported");
      const second = await runJob(collection, { userId: "ayse" });
      assert.equal(second.requestedBy, "ayse");
      assert.deepEqual(second.changes, {
        added: 1, changed: 1, removed: 1, unchanged: 1,
        addedFiles: ["new.pdf-not-a-pdf.txt"], changedFiles: ["edit.txt"], removedFiles: ["gone.txt"],
      });

      // Nothing happened since: all unchanged.
      const third = await runJob(collection);
      assert.deepEqual(third.changes, {
        added: 0, changed: 0, removed: 0, unchanged: 3, addedFiles: [], changedFiles: [], removedFiles: [],
      });
    });

    it("a failed job is not the base of the next comparison", async () => {
      await write("a.txt", "alpha");
      const collection = await makeCollection("docs");
      await runJob(collection);
      await write("b.txt", "beta");
      const failed = await runJob(collection, {}, "failed");
      assert.equal(failed.status, "failed");
      await write("c.txt", "gamma");
      const next = await runJob(collection);
      assert.deepEqual([next.changes?.added, next.changes?.addedFiles], [2, ["b.txt", "c.txt"]]);
    });

    it("records changes for uploads collections too, from the uploads folder", async () => {
      const collection = await makeCollection(null, "Uploads");
      const uploads = path.join(runtimeConfig.uploadsDir, collection.id);
      await fs.mkdir(uploads, { recursive: true });
      await fs.writeFile(path.join(uploads, "one.txt"), "1");
      const first = await runJob(collection);
      assert.deepEqual(first.changes?.addedFiles, ["one.txt"]);
      await fs.writeFile(path.join(uploads, "two.txt"), "2");
      const second = await runJob(collection);
      assert.deepEqual([second.changes?.added, second.changes?.unchanged, second.changes?.addedFiles], [1, 1, ["two.txt"]]);
    });

    it("says unknown (null) when the active index came from jobs that recorded no files", async () => {
      await write("a.txt", "alpha");
      const collection = await makeCollection("docs");
      const old = await registry.beginIndexJob(context, collection.id);
      await registry.markIndexJobRunning(old.id);
      await registry.createPhysicalCollectionRecord({
        name: old.targetPhysicalCollection,
        tenantId: context.tenantId,
        collectionId: collection.id,
        version: old.targetVersion,
        storeConfiguration: old.targetStoreConfiguration,
      });
      await registry.completeIndexJob(old.id, {
        activePhysicalCollection: old.targetPhysicalCollection,
        activeVersion: old.targetVersion,
        documentCount: 1,
        chunkCount: 1,
        retentionMs: 0,
      });
      const job = await runJob(collection);
      assert.equal(job.status, "succeeded");
      assert.equal(job.changes, null);
      // The job after it has a base.
      assert.equal((await runJob(collection)).changes?.unchanged, 1);
    });
  });

  describe("files route folderIndex", () => {
    async function files(collection: RagCollection): Promise<any> {
      return getJson(`/v1/admin/collections/${collection.id}/files`);
    }

    it("is absent for a collection with its own uploads", async () => {
      await startApp();
      const uploads = await makeCollection(null, "Uploads");
      const body = await files(uploads);
      assert.equal("folderIndex" in body, false);
    });

    it("never_indexed before any index exists", async () => {
      await write("a.txt", "alpha");
      await startApp();
      const collection = await makeCollection("docs");
      const { folderIndex } = await files(collection);
      assert.deepEqual(folderIndex, {
        status: "never_indexed",
        lastIndexedAt: null,
        checkIntervalMinutes: 5,
        activeJob: null,
        lastFinishedJob: null,
        pending: { added: [], changed: [], removed: [] },
      });
    });

    it("in_sync after an index, then changes_pending with full lists when files change", async () => {
      await write("a.txt", "alpha");
      await write("b.txt", "beta");
      await startApp();
      const collection = await makeCollection("docs");
      const job = await runJob(collection);
      let { folderIndex } = await files(collection);
      assert.equal(folderIndex.status, "in_sync");
      assert.deepEqual(folderIndex.pending, { added: [], changed: [], removed: [] });
      assert.equal(folderIndex.activeJob, null);
      assert.equal(folderIndex.lastFinishedJob.id, job.id);
      assert.equal(folderIndex.lastFinishedJob.status, "succeeded");
      assert.equal(typeof folderIndex.lastFinishedJob.finishedAt, "string");

      await write("a.txt", "alpha changed");
      await fs.rm(path.join(sourceRoot, "docs", "b.txt"));
      await write("c.txt", "gamma");
      await write("ignored.unknownext", "not supported");
      ({ folderIndex } = await files(collection));
      assert.equal(folderIndex.status, "changes_pending");
      assert.deepEqual(folderIndex.pending, { added: ["c.txt"], changed: ["a.txt"], removed: ["b.txt"] });
    });

    it("lists more than 20 pending files in full", async () => {
      await write("base.txt", "base");
      await startApp();
      const collection = await makeCollection("docs");
      await runJob(collection);
      for (let index = 0; index < 25; index += 1) await write(`new-${String(index).padStart(2, "0")}.txt`, "x");
      const { folderIndex } = await files(collection);
      assert.equal(folderIndex.pending.added.length, 25);
    });

    it("shows the last job as failed while the index still matches the folder it last built", async () => {
      await write("a.txt", "alpha");
      await startApp();
      const collection = await makeCollection("docs");
      await runJob(collection);
      await write("b.txt", "beta");
      const failed = await runJob(collection, {}, "failed");
      const { folderIndex } = await files(collection);
      assert.equal(folderIndex.status, "changes_pending");
      assert.deepEqual(folderIndex.pending.added, ["b.txt"]);
      assert.deepEqual(
        { id: folderIndex.lastFinishedJob.id, status: folderIndex.lastFinishedJob.status },
        { id: failed.id, status: "failed" },
      );
    });

    it("indexing while a job is queued or running", async () => {
      await write("a.txt", "alpha");
      await startApp();
      const collection = await makeCollection("docs");
      await runJob(collection);
      await write("b.txt", "beta");
      const queued = await registry.beginIndexJob(context, collection.id, { mode: "auto" });
      let { folderIndex } = await files(collection);
      assert.equal(folderIndex.status, "indexing");
      assert.deepEqual(folderIndex.activeJob, { id: queued.id, status: "queued" });
      assert.deepEqual(folderIndex.pending.added, ["b.txt"]);

      await registry.markIndexJobRunning(queued.id);
      ({ folderIndex } = await files(collection));
      assert.deepEqual(folderIndex.activeJob, { id: queued.id, status: "running" });
    });

    it("unknown when the index exists but no job recorded its files", async () => {
      await write("a.txt", "alpha");
      await startApp();
      const collection = await makeCollection("docs");
      const old = await registry.beginIndexJob(context, collection.id);
      await registry.markIndexJobRunning(old.id);
      await registry.createPhysicalCollectionRecord({
        name: old.targetPhysicalCollection,
        tenantId: context.tenantId,
        collectionId: collection.id,
        version: old.targetVersion,
        storeConfiguration: old.targetStoreConfiguration,
      });
      await registry.completeIndexJob(old.id, {
        activePhysicalCollection: old.targetPhysicalCollection,
        activeVersion: old.targetVersion,
        documentCount: 1,
        chunkCount: 1,
        retentionMs: 0,
      });
      const { folderIndex } = await files(collection);
      assert.equal(folderIndex.status, "unknown");
      assert.deepEqual(folderIndex.pending, { added: [], changed: [], removed: [] });
      assert.equal(typeof folderIndex.lastIndexedAt, "string");
    });

    it("reports 0 minutes when the automatic check is off", async () => {
      await write("a.txt", "alpha");
      runtimeConfig.folderScanIntervalMinutes = 0;
      await startApp();
      const collection = await makeCollection("docs");
      assert.equal((await files(collection)).folderIndex.checkIntervalMinutes, 0);
    });
  });

  describe("jobs API", () => {
    it("returns requestedBy and changes on job responses and never the stored file list", async () => {
      await write("a.txt", "alpha");
      await startApp();
      const collection = await makeCollection("docs");
      const job = await runJob(collection, { userId: "system:folder-scan" });

      const single = await getJson(`/v1/admin/jobs/${job.id}`);
      assert.equal(single.job.requestedBy, "system:folder-scan");
      assert.equal(single.job.changes.added, 1);
      assert.equal(JSON.stringify(single).includes("sourceFiles"), false);
      assert.equal(JSON.stringify(single).includes("source_files"), false);

      const list = await getJson("/v1/admin/jobs");
      const listed = list.jobs.find((item: any) => item.job.id === job.id);
      assert.equal(listed.job.requestedBy, "system:folder-scan");
      assert.deepEqual(listed.job.changes.addedFiles, ["a.txt"]);

      const forCollection = await getJson(`/v1/admin/jobs?collectionId=${collection.id}`);
      assert.equal(forCollection.jobs[0].job.requestedBy, "system:folder-scan");
    });
  });
});
