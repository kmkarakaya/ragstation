import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createApp, type AppDependencies } from "../src/app.js";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import { config, type ResolvedConfig } from "../src/config.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";
import type { AdminAuthService } from "../src/http/adminAuth.js";
import { openTestAdminAuth } from "./helpers/testAdminAuth.js";
import type { IndexJobRunner } from "../src/indexing/jobRunner.js";
import { VectorStoreUnreachableError } from "../src/vectorStores/types.js";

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

function makeJobRunner(started: string[]) {
  return { start: (id: string) => { started.push(id); }, abort: () => false, drain: async () => {}, shutdown: async () => {} } as unknown as IndexJobRunner;
}

type Upload = { name: string; content: string };

function formWith(files: Upload[]): FormData {
  const form = new FormData();
  for (const file of files) form.append("files", new Blob([file.content]), file.name);
  return form;
}

describe("taking a document out of search (the includeInSearch switch)", () => {
  let projectRoot: string;
  let runtimeConfig: ResolvedConfig;
  let liveConfig: ResolvedConfig;
  let registry: SqliteRegistry;
  let server: Server | undefined;
  let baseUrl: string;

  async function start(
    overrides: Partial<ResolvedConfig> = {},
    adminAuth: AdminAuthService = openTestAdminAuth(),
    extraDeps: Partial<AppDependencies> = {},
    jobRunner?: IndexJobRunner,
  ) {
    liveConfig = { ...runtimeConfig, ...overrides };
    const app = createApp({
      runtimeConfig: liveConfig,
      registry,
      jobRunner: jobRunner ?? makeJobRunner([]),
      adminAuth,
      healthChecks: { checkEmbeddingTarget: stubEmbeddingTarget } as any,
      ...extraDeps,
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  }

  async function createCollection(body: Record<string, unknown> = { displayName: "My docs" }) {
    const response = await fetch(`${baseUrl}/v1/admin/collections`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 201);
    return ((await response.json()) as any).collection.id as string;
  }

  function upload(collectionId: string, files: Upload[]) {
    return fetch(`${baseUrl}/v1/admin/collections/${collectionId}/files`, { method: "POST", body: formWith(files) });
  }

  async function listFiles(collectionId: string) {
    const response = await fetch(`${baseUrl}/v1/admin/collections/${collectionId}/files`);
    assert.equal(response.status, 200);
    return response.json() as Promise<any>;
  }

  function patchFile(collectionId: string, fileName: string, includeInSearch: boolean) {
    return fetch(`${baseUrl}/v1/admin/collections/${collectionId}/files/${encodeURIComponent(fileName)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ includeInSearch }),
    });
  }

  /** The collection as a completed index job leaves it: active index, counts. */
  async function indexTheCollection(collectionId: string, files: { indexedFileCount: number; documentCount: number; chunkCount: number }) {
    const context = { tenantId: "default", userId: "local-dev", requestId: "r" };
    const queued = await registry.beginIndexJob(context, collectionId);
    const running = await registry.markIndexJobRunning(queued.id);
    await registry.createPhysicalCollectionRecord({
      name: running.targetPhysicalCollection,
      tenantId: context.tenantId,
      collectionId,
      version: running.targetVersion,
      storeConfiguration: running.targetStoreConfiguration,
    });
    await registry.completeIndexJob(running.id, {
      activePhysicalCollection: running.targetPhysicalCollection,
      activeVersion: running.targetVersion,
      ...files,
      retentionMs: 1000,
    });
    return running;
  }

  beforeEach(async () => {
    projectRoot = await mkdtemp(path.join(os.tmpdir(), "ragstation-includeInSearch-"));
    await mkdir(path.join(projectRoot, "data"), { recursive: true });
    runtimeConfig = {
      ...config,
      projectRoot,
      registryPath: path.join(projectRoot, "data", "registry.sqlite"),
      uploadsDir: path.join(projectRoot, "data", "collections"),
      uploadMaxFileSizeBytes: 1024,
      rateLimitEnabled: false,
      embedding: { ...config.embedding },
    };
    registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
  });

  afterEach(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    await rm(projectRoot, { recursive: true, force: true });
  });

  it("hiding removes the document from the active index right away, marks it in the listing, and keeps the file", async () => {
    const calls: Array<{ name: string; sourcePath: string }> = [];
    await start({}, undefined, {
      documentIndex: {
        deleteSourceChunks: async (input) => {
          calls.push({ name: input.name, sourcePath: input.sourcePath });
          return { chunkCount: 3, documentCount: 1 };
        },
      },
    });
    const context = { tenantId: "default", userId: "local-dev", requestId: "r" };
    const id = await createCollection();
    const folder = path.join(projectRoot, "data", "collections", id);
    assert.equal((await upload(id, [{ name: "a.md", content: "# A" }, { name: "b.md", content: "# B" }])).status, 201);
    const running = await indexTheCollection(id, { indexedFileCount: 2, documentCount: 2, chunkCount: 5 });

    const everyFile = await listFiles(id);
    assert.ok(everyFile.files.every((file: any) => file.includeInSearch === true), "every file is in search before");

    const hidden = await patchFile(id, "a.md", false);
    assert.equal(hidden.status, 200);
    assert.deepEqual(await hidden.json(), { fileName: "a.md", includeInSearch: false });

    // The chunks are gone at once, exactly like a delete — but the file itself stays.
    assert.deepEqual(calls, [{ name: running.targetPhysicalCollection, sourcePath: path.join(folder, "a.md") }]);
    assert.deepEqual(await readdir(folder), ["a.md", "b.md"].sort());
    const after = await registry.getVisibleCollection(context, id);
    assert.equal(after?.chunkCount, 2);
    assert.equal(after?.documentCount, 1);
    assert.equal(after?.indexedFileCount, 1);
    assert.deepEqual(await registry.listHiddenDocuments(context, id), ["a.md"]);

    const listed = await listFiles(id);
    assert.equal(listed.files.find((file: any) => file.name === "a.md")?.includeInSearch, false);
    assert.equal(listed.files.find((file: any) => file.name === "b.md")?.includeInSearch, true);
  });

  it("hiding is idempotent and never touches the index twice", async () => {
    const calls: string[] = [];
    await start({}, undefined, {
      documentIndex: { deleteSourceChunks: async (input) => { calls.push(input.sourcePath); return { chunkCount: 2, documentCount: 1 }; } },
    });
    const context = { tenantId: "default", userId: "local-dev", requestId: "r" };
    const id = await createCollection();
    assert.equal((await upload(id, [{ name: "a.md", content: "# A" }])).status, 201);
    await indexTheCollection(id, { indexedFileCount: 1, documentCount: 1, chunkCount: 2 });

    assert.equal((await patchFile(id, "a.md", false)).status, 200);
    assert.equal(calls.length, 1);
    const second = await patchFile(id, "a.md", false);
    assert.equal(second.status, 200);
    assert.deepEqual(await second.json(), { fileName: "a.md", includeInSearch: false });
    assert.equal(calls.length, 1, "no second removal");
    const after = await registry.getVisibleCollection(context, id);
    assert.equal(after?.chunkCount, 0, "counts are not decremented twice");
  });

  it("a hidden document of a collection without an active index costs nothing and needs no re-index to come back", async () => {
    const calls: string[] = [];
    await start({}, undefined, {
      documentIndex: { deleteSourceChunks: async (input) => { calls.push(input.sourcePath); return { chunkCount: 0, documentCount: 0 }; } },
    });
    const id = await createCollection();
    assert.equal((await upload(id, [{ name: "a.md", content: "# A" }])).status, 201);

    // Never indexed: hiding is the registry row only.
    assert.equal((await patchFile(id, "a.md", false)).status, 200);
    assert.equal(calls.length, 0, "no active index, no removal");

    // Back again: no job either — the first index will read it like every file.
    const back = await patchFile(id, "a.md", true);
    assert.equal(back.status, 200);
    assert.deepEqual(await back.json(), { fileName: "a.md", includeInSearch: true, reindexJob: null });
  });

  it("showing the document again starts an incremental re-index and the file stays where it is", async () => {
    const started: string[] = [];
    await start({}, undefined, {
      documentIndex: { deleteSourceChunks: async () => ({ chunkCount: 2, documentCount: 1 }) },
    }, makeJobRunner(started));
    const context = { tenantId: "default", userId: "local-dev", requestId: "r" };
    const id = await createCollection();
    const folder = path.join(projectRoot, "data", "collections", id);
    assert.equal((await upload(id, [{ name: "a.md", content: "# A" }, { name: "b.md", content: "# B" }])).status, 201);
    await indexTheCollection(id, { indexedFileCount: 2, documentCount: 2, chunkCount: 4 });
    assert.equal((await patchFile(id, "a.md", false)).status, 200);
    assert.deepEqual(await registry.listHiddenDocuments(context, id), ["a.md"]);

    const back = await patchFile(id, "a.md", true);
    assert.equal(back.status, 200);
    const body = await back.json() as any;
    assert.equal(body.fileName, "a.md");
    assert.equal(body.includeInSearch, true);
    assert.ok(body.reindexJob?.id, "a re-index job comes with the answer");
    assert.deepEqual(started, [body.reindexJob.id], "and the runner was asked to run exactly that job");
    assert.deepEqual(await registry.listHiddenDocuments(context, id), [], "the switch is off");
    assert.deepEqual(await readdir(folder), ["a.md", "b.md"].sort(), "the file never left");
    const job = await registry.getJob(body.reindexJob.id);
    assert.equal(job?.requestedMode, "auto", "incremental: unchanged files are copied, the returning one is read");
  });

  it("an unhide whose re-index fails still asks for a re-index, so the missing document is visible", async () => {
    const started: string[] = [];
    await start({}, undefined, {
      documentIndex: { deleteSourceChunks: async () => ({ chunkCount: 2, documentCount: 1 }) },
    }, makeJobRunner(started));
    const context = { tenantId: "default", userId: "local-dev", requestId: "r" };
    const id = await createCollection();
    assert.equal((await upload(id, [{ name: "a.md", content: "# A" }, { name: "b.md", content: "# B" }])).status, 201);
    await indexTheCollection(id, { indexedFileCount: 2, documentCount: 2, chunkCount: 4 });

    // No index job ran between the hide and the unhide: a.md's chunks left the index when it was hidden and
    // nothing read them back.
    assert.equal((await patchFile(id, "a.md", false)).status, 200);
    const back = await patchFile(id, "a.md", true);
    assert.equal(back.status, 200);
    const jobId = ((await back.json()) as any).reindexJob?.id as string;
    assert.ok(jobId);
    assert.deepEqual(started, [jobId], "the runner was asked to run it — the stub runner runs nothing");

    // The job fails (Chroma down, an embedding error, anything): the document is out of the index and out of the
    // hidden list, so nothing but the listing can say so.
    await registry.failIndexJob(jobId, "The vector store is unreachable");

    const listed = await listFiles(id);
    assert.equal(listed.files.find((file: any) => file.name === "a.md")?.includeInSearch, true, "the switch is off");
    assert.deepEqual(await registry.listHiddenDocuments(context, id), [],
      "no document is hidden, so the next index job reads it back in and is not asked to skip it");
    assert.equal(listed.indexState.status, "reindex_required", JSON.stringify(listed.indexState));
    assert.ok(listed.indexState.reasons.includes("documents_changed"), JSON.stringify(listed.indexState.reasons));
    assert.equal(listed.indexState.documentsChanged, true);
  });

  it("an unhide whose re-index is cancelled asks for a re-index too", async () => {
    const started: string[] = [];
    await start({}, undefined, {
      documentIndex: { deleteSourceChunks: async () => ({ chunkCount: 1, documentCount: 1 }) },
    }, makeJobRunner(started));
    const id = await createCollection();
    assert.equal((await upload(id, [{ name: "a.md", content: "# A" }])).status, 201);
    await indexTheCollection(id, { indexedFileCount: 1, documentCount: 1, chunkCount: 1 });

    assert.equal((await patchFile(id, "a.md", false)).status, 200);
    const back = await patchFile(id, "a.md", true);
    const jobId = ((await back.json()) as any).reindexJob?.id as string;
    await registry.cancelIndexJob(jobId);

    const listed = await listFiles(id);
    assert.equal(listed.indexState.status, "reindex_required");
    assert.ok(listed.indexState.reasons.includes("documents_changed"), JSON.stringify(listed.indexState.reasons));
  });

  it("a server folder collection says the same after a failed unhide, and the folder check stays quiet", async () => {
    const foldersRoot = path.join(projectRoot, "server-folders");
    await mkdir(path.join(foldersRoot, "hr"), { recursive: true });
    await writeFile(path.join(foldersRoot, "hr", "hr-a.md"), "# A");
    await writeFile(path.join(foldersRoot, "hr", "hr-b.md"), "# B");
    const started: string[] = [];
    await start({ sourceFoldersDir: foldersRoot }, undefined, {
      documentIndex: { deleteSourceChunks: async () => ({ chunkCount: 1, documentCount: 1 }) },
    }, makeJobRunner(started));
    const id = await createCollection({ displayName: "HR", sourceFolder: "hr" });
    const running = await indexTheCollection(id, { indexedFileCount: 2, documentCount: 2, chunkCount: 2 });
    const stamp = async (name: string) => {
      const stats = await stat(path.join(foldersRoot, "hr", name));
      return { name, sizeBytes: stats.size, modifiedAt: stats.mtime.toISOString() };
    };
    registry.setIndexJobSourceFingerprint(running.id, "fp", [await stamp("hr-a.md"), await stamp("hr-b.md")]);

    assert.equal((await patchFile(id, "hr-b.md", false)).status, 200);
    const back = await patchFile(id, "hr-b.md", true);
    const jobId = ((await back.json()) as any).reindexJob?.id as string;
    await registry.failIndexJob(jobId, "Cancelled by the operator");

    const listed = await listFiles(id);
    assert.equal(listed.files.find((file: any) => file.name === "hr-b.md")?.includeInSearch, true);
    assert.equal(listed.indexState.status, "reindex_required", JSON.stringify(listed.indexState));
    assert.ok(listed.indexState.reasons.includes("documents_changed"));
    // The folder itself did not change and the last succeeded job saw both files: the folder check has nothing to
    // report and starts nothing (its fingerprint is unchanged), so indexState is where the gap shows.
    assert.equal(listed.folderIndex.status, "in_sync", JSON.stringify(listed.folderIndex));
    assert.deepEqual(listed.folderIndex.pending, { added: [], changed: [], removed: [] });
    assert.equal(listed.folderIndex.lastFinishedJob?.status, "failed");
  });

  it("a visible document asked to be visible changes nothing and starts no job", async () => {
    const started: string[] = [];
    await start({}, undefined, {}, makeJobRunner(started));
    const id = await createCollection();
    assert.equal((await upload(id, [{ name: "a.md", content: "# A" }])).status, 201);
    await indexTheCollection(id, { indexedFileCount: 1, documentCount: 1, chunkCount: 1 });

    const response = await patchFile(id, "a.md", true);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { fileName: "a.md", includeInSearch: true });
    assert.deepEqual(started, []);
  });

  it("hiding what is not there is a 404; a broken vector store hides nothing", async () => {
    let failStore = true;
    await start({}, undefined, {
      documentIndex: {
        deleteSourceChunks: async () => {
          if (failStore) throw new VectorStoreUnreachableError("Failed to connect to chromadb.");
          return { chunkCount: 1, documentCount: 1 };
        },
      },
    });
    const context = { tenantId: "default", userId: "local-dev", requestId: "r" };
    const id = await createCollection();
    assert.equal((await upload(id, [{ name: "a.md", content: "# A" }])).status, 201);

    const missing = await patchFile(id, "nope.md", false);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json() as any).code, "DOCUMENT_NOT_FOUND");

    await indexTheCollection(id, { indexedFileCount: 1, documentCount: 1, chunkCount: 1 });
    const failed = await patchFile(id, "a.md", false);
    assert.equal(failed.status, 503);
    assert.equal((await failed.json() as any).code, "COLLECTION_STORAGE_INCONSISTENT");
    assert.deepEqual(await registry.listHiddenDocuments(context, id), [], "nothing hidden: the request can be retried");

    failStore = false;
    assert.equal((await patchFile(id, "a.md", false)).status, 200, "and it succeeds then");
  });

  it("refuses the switch while an index job is queued or running", async () => {
    await start();
    const context = { tenantId: "default", userId: "local-dev", requestId: "r" };
    const id = await createCollection();
    assert.equal((await upload(id, [{ name: "a.md", content: "# A" }])).status, 201);
    await registry.beginIndexJob(context, id);

    const hide = await patchFile(id, "a.md", false);
    assert.equal(hide.status, 409);
    assert.equal((await hide.json() as any).code, "COLLECTION_INDEX_ALREADY_RUNNING");
    // (Both directions wait: the running job would index what it found when it started.)
    await registry.hideDocument({ tenantId: "default", collectionId: id, fileName: "a.md", hiddenBy: "test" });
    const show = await patchFile(id, "a.md", true);
    assert.equal(show.status, 409);
  });

  it("validates the body", async () => {
    await start();
    const id = await createCollection();
    assert.equal((await upload(id, [{ name: "a.md", content: "# A" }])).status, 201);
    for (const body of [{}, { includeInSearch: "no" }, { includeInSearch: true, extra: 1 }]) {
      const response = await fetch(`${baseUrl}/v1/admin/collections/${id}/files/a.md`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal((await response.json() as any).code, "INVALID_REQUEST_BODY");
    }
  });

  it("refuses the old field name: the switch is includeInSearch, and searchable is not an alias", async () => {
    await start();
    const id = await createCollection();
    assert.equal((await upload(id, [{ name: "a.md", content: "# A" }])).status, 201);
    const response = await fetch(`${baseUrl}/v1/admin/collections/${id}/files/a.md`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ searchable: false }),
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json() as any).code, "INVALID_REQUEST_BODY");
  });

  it("a delete forgets the switch: the same name uploaded again is visible", async () => {
    await start({}, undefined, {
      documentIndex: { deleteSourceChunks: async () => ({ chunkCount: 1, documentCount: 1 }) },
    });
    const context = { tenantId: "default", userId: "local-dev", requestId: "r" };
    const id = await createCollection();
    assert.equal((await upload(id, [{ name: "a.md", content: "# A" }])).status, 201);
    await indexTheCollection(id, { indexedFileCount: 1, documentCount: 1, chunkCount: 1 });
    assert.equal((await patchFile(id, "a.md", false)).status, 200);

    assert.equal((await fetch(`${baseUrl}/v1/admin/collections/${id}/files/a.md`, { method: "DELETE" })).status, 204);
    assert.deepEqual(await registry.listHiddenDocuments(context, id), [], "the hidden row went with the file");

    assert.equal((await upload(id, [{ name: "a.md", content: "# A again" }])).status, 201);
    assert.equal((await listFiles(id)).files[0]?.includeInSearch, true);
  });

  it("a delete that completes while a hide is in flight leaves no switch row: the name comes back visible", async () => {
    // The hide's file check found the file; then a delete completes inside the hide's window (between that check
    // and the hide's registry write): its removal, the file's deletion and its own unhide. The documented rule is
    // that a file uploaded under a deleted name starts visible, so the hide must not leave a row for a file that
    // is gone — and it answers what hiding a missing file answers.
    let collectionId: string | undefined;
    let deleteCompleted = false;
    await start({}, undefined, {
      documentIndex: {
        deleteSourceChunks: async () => {
          if (!deleteCompleted) {
            deleteCompleted = true;
            const response = await fetch(`${baseUrl}/v1/admin/collections/${collectionId}/files/a.md`, { method: "DELETE" });
            assert.equal(response.status, 204, "the delete completes inside the hide's window");
          }
          // Both removals ask for the same sourcePath; the second one finds nothing left.
          return { chunkCount: 0, documentCount: 0 };
        },
      },
    });
    const context = { tenantId: "default", userId: "local-dev", requestId: "r" };
    const id = await createCollection();
    collectionId = id;
    assert.equal((await upload(id, [{ name: "a.md", content: "# A" }])).status, 201);
    await indexTheCollection(id, { indexedFileCount: 1, documentCount: 1, chunkCount: 1 });

    const hidden = await patchFile(id, "a.md", false);
    assert.equal(hidden.status, 404, "the document is gone by the time the switch would land");
    assert.equal((await hidden.json() as any).code, "DOCUMENT_NOT_FOUND");
    assert.deepEqual(await registry.listHiddenDocuments(context, id), [], "no switch row for a deleted file");

    assert.equal((await upload(id, [{ name: "a.md", content: "# A again" }])).status, 201);
    assert.equal((await listFiles(id)).files[0]?.includeInSearch, true, "the name starts visible again");
  });

  it("a replaced upload stays hidden: the switch is a decision, not a property of the bytes", async () => {
    await start({}, undefined, {
      documentIndex: { deleteSourceChunks: async () => ({ chunkCount: 1, documentCount: 1 }) },
    });
    const id = await createCollection();
    assert.equal((await upload(id, [{ name: "a.md", content: "# A" }])).status, 201);
    await indexTheCollection(id, { indexedFileCount: 1, documentCount: 1, chunkCount: 1 });
    assert.equal((await patchFile(id, "a.md", false)).status, 200);

    assert.equal((await upload(id, [{ name: "a.md", content: "# A new version" }])).status, 201);
    assert.equal((await listFiles(id)).files[0]?.includeInSearch, false, "still hidden — unhiding is explicit");
  });

  it("works for a server folder collection, nested documents included, though its files are read-only otherwise", async () => {
    const foldersRoot = path.join(projectRoot, "server-folders");
    const inner = path.join(foldersRoot, "hr", "policies", "2024");
    await mkdir(inner, { recursive: true });
    await writeFile(path.join(foldersRoot, "hr", "welcome.md"), "# Welcome");
    await writeFile(path.join(inner, "leave.md"), "# Leave policy");
    await start({ sourceFoldersDir: foldersRoot }, undefined, {
      documentIndex: { deleteSourceChunks: async () => ({ chunkCount: 2, documentCount: 1 }) },
    });
    const context = { tenantId: "default", userId: "local-dev", requestId: "r" };
    const id = await createCollection({ displayName: "HR", sourceFolder: "hr" });
    const running = await indexTheCollection(id, { indexedFileCount: 2, documentCount: 2, chunkCount: 4 });
    // The job recorded the folder's files, the way a real one does — so the folder check can compare.
    const stamp = async (rel: string) => {
      const s = await stat(path.join(foldersRoot, "hr", ...rel.split("/")));
      return { name: rel, sizeBytes: s.size, modifiedAt: s.mtime.toISOString() };
    };
    registry.setIndexJobSourceFingerprint(running.id, "fp", [
      await stamp("welcome.md"),
      await stamp("policies/2024/leave.md"),
    ]);

    const listed = await listFiles(id);
    const names = listed.files.map((file: any) => file.name);
    assert.ok(names.includes("policies/2024/leave.md"), "the nested document is listed by its relative name");

    // The files API refuses writes for folder collections — but the switch is not a write to the folder.
    assert.equal((await upload(id, [{ name: "x.md", content: "x" }])).status, 409);

    // The nested name travels URL-encoded; the switch lands on exactly that document.
    const hidden = await patchFile(id, "policies/2024/leave.md", false);
    assert.equal(hidden.status, 200, JSON.stringify(await hidden.clone().json().catch(() => null)));
    assert.deepEqual(await registry.listHiddenDocuments(context, id), ["policies/2024/leave.md"]);
    const after = await listFiles(id);
    assert.equal(after.files.find((file: any) => file.name === "policies/2024/leave.md")?.includeInSearch, false);
    assert.equal(after.files.find((file: any) => file.name === "welcome.md")?.includeInSearch, true);
    // And the folder was never touched.
    assert.ok(names.length === after.files.length);

    // A hidden document is no pending change: the folder check compares what a re-index would read, and a re-index
    // skips hidden documents either way — so hiding neither "removes" the document nor leaves it forever "added".
    assert.equal(after.folderIndex.status, "in_sync", JSON.stringify(after.folderIndex));
    assert.deepEqual(after.folderIndex.pending, { added: [], changed: [], removed: [] });
  });

  it("is recorded in the audit log with its collection, nested names included, and the keyword index loses it too", async () => {
    const foldersRoot = path.join(projectRoot, "server-folders");
    const inner = path.join(foldersRoot, "hr", "policies", "2024");
    await mkdir(inner, { recursive: true });
    await writeFile(path.join(inner, "leave.md"), "# Leave policy");
    const keywordCalls: Array<{ name: string; sourcePath: string }> = [];
    await start({ sourceFoldersDir: foldersRoot }, undefined, {
      documentIndex: { deleteSourceChunks: async () => ({ chunkCount: 2, documentCount: 1 }) },
      keywordIndex: {
        deleteBySourcePath: (name: string, sourcePath: string) => { keywordCalls.push({ name, sourcePath }); return 2; },
      } as unknown as AppDependencies["keywordIndex"],
    });
    const id = await createCollection({ displayName: "HR", sourceFolder: "hr" });
    const running = await indexTheCollection(id, { indexedFileCount: 1, documentCount: 1, chunkCount: 2 });

    const hidden = await patchFile(id, "policies/2024/leave.md", false);
    assert.equal(hidden.status, 200, JSON.stringify(await hidden.clone().json().catch(() => null)));

    // The keyword index loses the document with its vector chunks, on the same path string (a folder collection's
    // nested document included), so hybrid search does not answer from a document that is out of search.
    assert.deepEqual(keywordCalls, [{
      name: running.targetPhysicalCollection,
      sourcePath: path.join(foldersRoot, "hr", "policies", "2024", "leave.md"),
    }]);

    // And the switch is audited like an upload or a delete: the row names the collection, however the name travelled.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const audit = await fetch(`${baseUrl}/v1/admin/audit-log?collectionId=${encodeURIComponent(id)}&operation=document_search_update`);
    assert.equal(audit.status, 200);
    const body = await audit.json() as any;
    assert.deepEqual(body.auditLog.map((entry: any) => entry.operation), ["document_search_update"]);
    assert.equal(body.auditLog[0].collectionId, id);

    // The name travels URL-encoded because a raw slash is not one path segment: the router does not match such a
    // request at all, and the audit row above is for the document that exists, not for a malformed path.
    const raw = await fetch(`${baseUrl}/v1/admin/collections/${id}/files/policies/2024/leave.md`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ includeInSearch: false }),
    });
    assert.equal(raw.status, 404);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const again = await fetch(`${baseUrl}/v1/admin/audit-log?collectionId=${encodeURIComponent(id)}&operation=document_search_update`);
    const rows = ((await again.json()) as any).auditLog as any[];
    assert.equal(rows.length, 1, "the request that never reached the route adds no row");
  });

  it("a document hidden before it was ever indexed is not a forever-pending addition either", async () => {
    const foldersRoot = path.join(projectRoot, "server-folders");
    await mkdir(path.join(foldersRoot, "hr"), { recursive: true });
    await writeFile(path.join(foldersRoot, "hr", "hr-a.md"), "# A");
    await writeFile(path.join(foldersRoot, "hr", "hr-b.md"), "# B");
    await start({ sourceFoldersDir: foldersRoot }, undefined, {
      documentIndex: { deleteSourceChunks: async () => ({ chunkCount: 1, documentCount: 1 }) },
    });
    const context = { tenantId: "default", userId: "local-dev", requestId: "r" };
    const id = await createCollection({ displayName: "HR", sourceFolder: "hr" });

    // Hidden before the first index ever read it.
    assert.equal((await patchFile(id, "hr-b.md", false)).status, 200);
    const running = await indexTheCollection(id, { indexedFileCount: 1, documentCount: 1, chunkCount: 1 });
    const s = await stat(path.join(foldersRoot, "hr", "hr-a.md"));
    registry.setIndexJobSourceFingerprint(running.id, "fp", [
      { name: "hr-a.md", sizeBytes: s.size, modifiedAt: s.mtime.toISOString() },
    ]);
    void context;

    const listed = await listFiles(id);
    // The job honestly never saw hr-b.md — and still nothing is pending: a re-index would skip it again.
    assert.equal(listed.folderIndex.status, "in_sync", JSON.stringify(listed.folderIndex));
    assert.deepEqual(listed.folderIndex.pending, { added: [], changed: [], removed: [] });
  });
});
