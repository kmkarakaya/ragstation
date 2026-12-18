import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createApp, type AppDependencies } from "../src/app.js";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import type { CollectionRegistry } from "../src/collections/types.js";
import { config, type ResolvedConfig } from "../src/config.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";
import { createAdminAuthService, type AdminAuthService } from "../src/http/adminAuth.js";
import { openTestAdminAuth } from "./helpers/testAdminAuth.js";
import { seedAdminUsers, TEST_PASSWORD } from "./helpers/authSession.js";
import { checkUploadName } from "../src/documents/collectionFiles.js";
import type { IndexJobRunner } from "../src/indexing/jobRunner.js";
import { buildKeywordQuery, SqliteKeywordIndex } from "../src/keywordIndex/index.js";
import { VectorStoreUnreachableError } from "../src/vectorStores/types.js";
import { fakeVectorStoreAdapter } from "./helpers/fakeVectorStore.js";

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

type Upload = { name: string; content: string };

function formWith(files: Upload[]): FormData {
  const form = new FormData();
  for (const file of files) form.append("files", new Blob([file.content]), file.name);
  return form;
}

describe("collection files API", () => {
  let projectRoot: string;
  let runtimeConfig: ResolvedConfig;
  /** The config object the running app reads (settings change on it at runtime). */
  let liveConfig: ResolvedConfig;
  let registry: SqliteRegistry;
  let server: Server | undefined;
  let baseUrl: string;

  async function start(
    overrides: Partial<ResolvedConfig> = {},
    adminAuth: AdminAuthService = openTestAdminAuth(),
    extraDeps: Partial<AppDependencies> = {},
  ) {
    liveConfig = { ...runtimeConfig, ...overrides };
    const app = createApp({
      runtimeConfig: liveConfig,
      registry,
      jobRunner: stubJobRunner,
      adminAuth,
      healthChecks: { checkEmbeddingTarget: stubEmbeddingTarget } as any,
      ...extraDeps,
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  }

  async function createCollection(body: Record<string, unknown> = { displayName: "My docs" }, headers: Record<string, string> = {}) {
    const response = await fetch(`${baseUrl}/v1/admin/collections`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 201);
    return ((await response.json()) as any).collection.id as string;
  }

  function upload(collectionId: string, files: Upload[], headers: Record<string, string> = {}) {
    return fetch(`${baseUrl}/v1/admin/collections/${collectionId}/files`, { method: "POST", headers, body: formWith(files) });
  }

  async function listFiles(collectionId: string, headers: Record<string, string> = {}) {
    const response = await fetch(`${baseUrl}/v1/admin/collections/${collectionId}/files`, { headers });
    assert.equal(response.status, 200);
    return response.json() as Promise<any>;
  }

  beforeEach(async () => {
    projectRoot = await mkdtemp(path.join(os.tmpdir(), "ragstation-files-"));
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

  it("creates a collection, uploads, lists, replaces and deletes documents over the API", async () => {
    await start();
    const id = await createCollection();
    const folder = path.join(projectRoot, "data", "collections", id);

    const empty = await listFiles(id);
    assert.deepEqual(empty.files, []);

    const first = await upload(id, [
      { name: "guide.md", content: "# Guide\nFirst version." },
      { name: "Türkçe belge şğü.txt", content: "Merhaba dünya." },
    ]);
    assert.equal(first.status, 201);
    const firstBody = await first.json() as any;
    assert.deepEqual(firstBody.uploaded.map((file: any) => [file.name, file.replaced]), [
      ["guide.md", false],
      ["Türkçe belge şğü.txt", false],
    ]);
    assert.deepEqual(firstBody.rejected, []);
    assert.equal(firstBody.indexState.documentsChanged, true);
    assert.equal(await readFile(path.join(folder, "Türkçe belge şğü.txt"), "utf8"), "Merhaba dünya.");

    const listed = await listFiles(id);
    assert.deepEqual(listed.files.map((file: any) => file.name), ["guide.md", "Türkçe belge şğü.txt"]);
    assert.equal(listed.fileCount, 2);
    assert.ok(listed.files.every((file: any) => file.supported && file.sizeBytes > 0));

    const replaced = await upload(id, [{ name: "guide.md", content: "# Guide\nSecond version." }]);
    assert.equal(replaced.status, 201);
    assert.equal((await replaced.json() as any).uploaded[0].replaced, true);
    assert.equal(await readFile(path.join(folder, "guide.md"), "utf8"), "# Guide\nSecond version.");

    const deleted = await fetch(`${baseUrl}/v1/admin/collections/${id}/files/${encodeURIComponent("Türkçe belge şğü.txt")}`, { method: "DELETE" });
    assert.equal(deleted.status, 204);
    assert.deepEqual((await listFiles(id)).files.map((file: any) => file.name), ["guide.md"]);

    const missing = await fetch(`${baseUrl}/v1/admin/collections/${id}/files/nope.md`, { method: "DELETE" });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json() as any).code, "DOCUMENT_NOT_FOUND");

    // No temp files are left behind.
    const { readdir } = await import("node:fs/promises");
    assert.deepEqual(await readdir(folder), ["guide.md"]);
  });

  it("says for each document whether it needs OCR, and stops saying it for a file it has not read", async () => {
    await start();
    const context = { tenantId: "default", userId: "local-dev", requestId: "r" };
    const id = await createCollection();
    const folder = path.join(projectRoot, "data", "collections", id);
    const stampOf = async (name: string) => {
      const stats = await stat(path.join(folder, name));
      return { sizeBytes: stats.size, modifiedAt: stats.mtime.toISOString() };
    };

    await upload(id, [{ name: "notes.txt", content: "Typed text." }, { name: "photo.png", content: "pixels" }]);
    const ocrNeedOf = (body: any, name: string) => body.files.find((file: any) => file.name === name)?.ocrNeed;
    assert.equal(ocrNeedOf(await listFiles(id), "photo.png"), "image_file", "an uploaded image needs OCR from its type alone");
    assert.equal(ocrNeedOf(await listFiles(id), "notes.txt"), null, "a text file is only known once something read it");

    // What an index job learned about each file (here written the way the job writes it).
    await registry.recordDocumentOcrNeeds({
      tenantId: context.tenantId,
      collectionId: id,
      files: [
        { fileName: "notes.txt", needed: false, reason: "has_text", ...(await stampOf("notes.txt")) },
        { fileName: "photo.png", needed: true, reason: "image_file", ...(await stampOf("photo.png")) },
      ],
    });
    const known = await listFiles(id);
    assert.equal(ocrNeedOf(known, "notes.txt"), "has_text");
    assert.equal(ocrNeedOf(known, "photo.png"), "image_file");

    // A document changed in place (a server folder does this) is unknown again until it is read once more.
    await writeFile(path.join(folder, "notes.txt"), "A text of another length than before.");
    assert.equal(ocrNeedOf(await listFiles(id), "notes.txt"), null);
    assert.equal(ocrNeedOf(await listFiles(id), "photo.png"), "image_file", "the file that did not change keeps its answer");

    // Replaced through the upload API, or deleted, the old answer does not stay.
    assert.equal((await upload(id, [{ name: "notes.txt", content: "Replaced." }])).status, 201);
    assert.equal(ocrNeedOf(await listFiles(id), "notes.txt"), null);
    assert.equal((await fetch(`${baseUrl}/v1/admin/collections/${id}/files/photo.png`, { method: "DELETE" })).status, 204);
    assert.deepEqual(await registry.listDocumentOcrNeeds(context, id), [], "the deleted document's knowledge went with it");

    // Taken out of the folder without the API (a server folder does this, or a hand deletion): the file leaves the
    // listing, its row stays until that name goes through the API, and while it stays it answers nothing.
    await upload(id, [{ name: "photo.png", content: "pixels" }]);
    const photoStamp = await stampOf("photo.png");
    await rm(path.join(folder, "photo.png"));
    assert.equal((await listFiles(id)).files.some((file: any) => file.name === "photo.png"), false);
    assert.deepEqual(await registry.listDocumentOcrNeeds(context, id), [
      { fileName: "photo.png", needed: true, reason: "image_file", ...photoStamp },
    ], "the row of the file that is gone stays; the listing has no file for it to answer");
  });

  it("removes a deleted document from the active index right away and keeps the index in sync", async () => {
    const calls: Array<{ name: string; sourcePath: string }> = [];
    let failChroma = false;
    await start({}, undefined, {
      documentIndex: {
        deleteSourceChunks: async (input) => {
          calls.push({ name: input.name, sourcePath: input.sourcePath });
          // What the adapter raises when Chroma is not there: the typed unreachable error.
          if (failChroma) throw new VectorStoreUnreachableError("Failed to connect to chromadb.");
          return { chunkCount: 3, documentCount: 1 };
        },
      },
    });
    const context = { tenantId: "default", userId: "local-dev", requestId: "r" };
    const id = await createCollection();
    const folder = path.join(projectRoot, "data", "collections", id);

    // Not indexed yet: deleting never touches the index.
    assert.equal((await upload(id, [{ name: "draft.md", content: "x" }])).status, 201);
    assert.equal((await fetch(`${baseUrl}/v1/admin/collections/${id}/files/draft.md`, { method: "DELETE" })).status, 204);
    assert.equal(calls.length, 0);

    assert.equal((await upload(id, [{ name: "a.md", content: "# A" }, { name: "b.md", content: "# B" }])).status, 201);
    const queued = await registry.beginIndexJob(context, id);
    const running = await registry.markIndexJobRunning(queued.id);
    await registry.createPhysicalCollectionRecord({
      name: running.targetPhysicalCollection,
      tenantId: context.tenantId,
      collectionId: id,
      version: running.targetVersion,
      storeConfiguration: running.targetStoreConfiguration,
    });
    await registry.completeIndexJob(running.id, {
      activePhysicalCollection: running.targetPhysicalCollection,
      activeVersion: running.targetVersion,
      indexedFileCount: 2,
      documentCount: 2,
      chunkCount: 5,
      retentionMs: 1000,
    });

    const deleted = await fetch(`${baseUrl}/v1/admin/collections/${id}/files/a.md`, { method: "DELETE" });
    assert.equal(deleted.status, 204);
    assert.deepEqual(calls, [{ name: running.targetPhysicalCollection, sourcePath: path.join(folder, "a.md") }]);
    const after = await registry.getVisibleCollection(context, id);
    assert.equal(after?.chunkCount, 2);
    assert.equal(after?.documentCount, 1);
    assert.equal(after?.indexedFileCount, 1);
    // The index matches the documents again: no re-index needed for a delete.
    assert.equal(after?.indexState?.status, "synced");
    assert.equal(after?.documentsChanged, false);

    // If the index cannot be updated, the document is kept so the request can be retried.
    failChroma = true;
    const failed = await fetch(`${baseUrl}/v1/admin/collections/${id}/files/b.md`, { method: "DELETE" });
    assert.equal(failed.status, 503);
    assert.equal((await failed.json() as any).code, "COLLECTION_STORAGE_INCONSISTENT");
    await stat(path.join(folder, "b.md"));

    // An index built before files were counted has no file count: a delete keeps it unknown.
    failChroma = false;
    await registry.updateCollection(context, id, { indexedFileCount: null });
    assert.equal((await fetch(`${baseUrl}/v1/admin/collections/${id}/files/b.md`, { method: "DELETE" })).status, 204);
    const unknown = await registry.getVisibleCollection(context, id);
    assert.equal(unknown?.indexedFileCount, undefined);
    assert.equal(unknown?.chunkCount, 0);
  });

  it("deletes a document's chunks on the vector store adapter the app was given", async () => {
    const calls: Array<{ collectionName: string; sourcePath: string }> = [];
    await start({}, undefined, {
      vectorStoreAdapter: {
        ...fakeVectorStoreAdapter(),
        deleteSourceChunks: async (input) => {
          calls.push(input);
          return { chunkCount: 1, documentCount: 1 };
        },
      },
    });
    const context = { tenantId: "default", userId: "local-dev", requestId: "r" };
    const id = await createCollection();
    const folder = path.join(projectRoot, "data", "collections", id);
    assert.equal((await upload(id, [{ name: "a.md", content: "# A" }])).status, 201);
    const queued = await registry.beginIndexJob(context, id);
    const running = await registry.markIndexJobRunning(queued.id);
    await registry.createPhysicalCollectionRecord({
      name: running.targetPhysicalCollection,
      tenantId: context.tenantId,
      collectionId: id,
      version: running.targetVersion,
      storeConfiguration: running.targetStoreConfiguration,
    });
    await registry.completeIndexJob(running.id, {
      activePhysicalCollection: running.targetPhysicalCollection,
      activeVersion: running.targetVersion,
      indexedFileCount: 1,
      documentCount: 1,
      chunkCount: 1,
      retentionMs: 1000,
    });

    assert.equal((await fetch(`${baseUrl}/v1/admin/collections/${id}/files/a.md`, { method: "DELETE" })).status, 204);
    assert.deepEqual(calls, [{
      collectionName: running.targetPhysicalCollection,
      sourcePath: path.join(folder, "a.md"),
    }]);
  });

  it("removes a deleted document's chunks from the keyword index too (same source path as the vector index)", async () => {
    const keywordIndex = new SqliteKeywordIndex(":memory:");
    try {
      const calls: string[] = [];
      await start({}, undefined, {
        keywordIndex,
        documentIndex: { deleteSourceChunks: async (input) => { calls.push(input.sourcePath); return { chunkCount: 1, documentCount: 1 }; } },
      });
      const context = { tenantId: "default", userId: "local-dev", requestId: "r" };
      const id = await createCollection();
      const folder = path.join(projectRoot, "data", "collections", id);
      assert.equal((await upload(id, [{ name: "a.md", content: "# A" }, { name: "b.md", content: "# B" }])).status, 201);
      const queued = await registry.beginIndexJob(context, id);
      const running = await registry.markIndexJobRunning(queued.id);
      await registry.createPhysicalCollectionRecord({
        name: running.targetPhysicalCollection,
        tenantId: context.tenantId,
        collectionId: id,
        version: running.targetVersion,
        storeConfiguration: running.targetStoreConfiguration,
      });
      await registry.completeIndexJob(running.id, {
        activePhysicalCollection: running.targetPhysicalCollection,
        activeVersion: running.targetVersion,
        indexedFileCount: 2,
        documentCount: 2,
        chunkCount: 2,
        retentionMs: 1000,
      });
      const active = running.targetPhysicalCollection;
      keywordIndex.addChunks(active, [
        { id: "a:0", sourcePath: path.join(folder, "a.md"), title: "a", text: "zebra" },
        { id: "b:0", sourcePath: path.join(folder, "b.md"), title: "b", text: "zebra" },
      ]);

      assert.equal((await fetch(`${baseUrl}/v1/admin/collections/${id}/files/a.md`, { method: "DELETE" })).status, 204);
      assert.deepEqual(calls, [path.join(folder, "a.md")]);
      assert.deepEqual(keywordIndex.search(active, buildKeywordQuery("zebra")!, 10).map((hit) => hit.id), ["b:0"]);
    } finally {
      keywordIndex.close();
    }
  });

  it("rejects unsupported, hidden and path-like names, and files over the size limit", async () => {
    await start();
    const id = await createCollection();

    const mixed = await upload(id, [
      { name: "ok.md", content: "fine" },
      { name: "scan.png", content: "png bytes" },
      { name: "virus.exe", content: "x" },
      { name: ".hidden.md", content: "x" },
    ]);
    assert.equal(mixed.status, 201);
    const mixedBody = await mixed.json() as any;
    assert.deepEqual(mixedBody.uploaded.map((file: any) => file.name), ["ok.md", "scan.png"]);
    assert.deepEqual(mixedBody.rejected.map((file: any) => [file.name, file.code]), [
      ["virus.exe", "UNSUPPORTED_FILE"],
      [".hidden.md", "INVALID_FILE_NAME"],
    ]);

    const onlyBad = await upload(id, [{ name: "notes.rtf", content: "x" }]);
    assert.equal(onlyBad.status, 400);
    assert.equal((await onlyBad.json() as any).code, "UNSUPPORTED_FILE");

    const tooLarge = await upload(id, [{ name: "big.txt", content: "x".repeat(2048) }]);
    assert.equal(tooLarge.status, 413);
    assert.equal((await tooLarge.json() as any).code, "FILE_TOO_LARGE");
    assert.deepEqual((await listFiles(id)).files.map((file: any) => file.name), ["ok.md", "scan.png"]);

    // The limit is read per upload: a changed setting applies without a restart.
    liveConfig.uploadMaxFileSizeBytes = 4096;
    const nowFits = await upload(id, [{ name: "big.txt", content: "x".repeat(2048) }]);
    assert.equal(nowFits.status, 201);
    await fetch(`${baseUrl}/v1/admin/collections/${id}/files/big.txt`, { method: "DELETE" });

    // Browsers send only the base name, but a hostile client may not.
    assert.equal(checkUploadName("../../etc/passwd.md").ok, false);
    assert.equal(checkUploadName("..\\secret.md").ok, false);
    assert.equal(checkUploadName("a<b>.md").ok, false);
    const traversal = await fetch(`${baseUrl}/v1/admin/collections/${id}/files/${encodeURIComponent("../registry.sqlite")}`, { method: "DELETE" });
    assert.equal(traversal.status, 404);
    await stat(path.join(projectRoot, "data")); // still there
  });

  it("refuses a source path, blocks document changes while an index job is active, and hides other tenants", async () => {
    await start();
    // Collections never read a folder on the server: the field is not accepted at all.
    const withPath = await fetch(`${baseUrl}/v1/admin/collections`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Server folder", sourcePath: "data" }),
    });
    assert.equal(withPath.status, 400);
    assert.equal((await withPath.json() as any).code, "INVALID_REQUEST_BODY");

    const id = await createCollection();
    const patch = await fetch(`${baseUrl}/v1/admin/collections/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourcePath: "data/docs" }),
    });
    assert.equal(patch.status, 400);

    await registry.beginIndexJob({ tenantId: "default", userId: "local-dev", requestId: "r" }, id);
    const during = await upload(id, [{ name: "a.md", content: "x" }]);
    assert.equal(during.status, 409);
    assert.equal((await during.json() as any).code, "COLLECTION_INDEX_ALREADY_RUNNING");

    const otherTenant = await fetch(`${baseUrl}/v1/admin/collections/${id}/files`, { headers: { "x-tenant-id": "other-tenant" } });
    assert.equal(otherTenant.status, 403);
  });

  it("refuses chunk settings with an overlap not smaller than the chunk size, on create and on update", async () => {
    await start();
    const send = (method: string, url: string, body: Record<string, unknown>) => fetch(`${baseUrl}${url}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    // Create: the default chunk size is filled in before the check.
    const create = await send("POST", "/v1/admin/collections", { displayName: "Bad", chunkOverlap: runtimeConfig.collectionDefaults.chunkSize });
    assert.equal(create.status, 400);
    const createBody = await create.json() as any;
    assert.equal(createBody.code, "INVALID_REQUEST_BODY");
    assert.deepEqual(createBody.details.issues[0].path, ["chunkOverlap"]);

    // Update: checked on the merged values, so a smaller chunk size alone can make the stored overlap too large.
    const id = await createCollection({ displayName: "Good", chunkSize: 1000, chunkOverlap: 200 });
    const both = await send("PATCH", `/v1/admin/collections/${id}`, { chunkSize: 100, chunkOverlap: 200 });
    assert.equal(both.status, 400);
    const sizeOnly = await send("PATCH", `/v1/admin/collections/${id}`, { chunkSize: 200 });
    assert.equal(sizeOnly.status, 400);
    assert.equal((await sizeOnly.json() as any).code, "INVALID_REQUEST_BODY");
    const stored = await registry.getVisibleCollection({ tenantId: "default", userId: "local-dev", requestId: "r" }, id);
    assert.equal(stored?.chunkSize, 1000);
    assert.equal(stored?.chunkOverlap, 200);

    const ok = await send("PATCH", `/v1/admin/collections/${id}`, { chunkSize: 300 });
    assert.equal(ok.status, 200);
  });

  it("deletes a collection's folder with it, and only that folder", async () => {
    await start();
    const id = await createCollection();
    const other = await createCollection({ displayName: "Other" });
    assert.equal((await upload(id, [{ name: "a.md", content: "x" }])).status, 201);
    assert.equal((await upload(other, [{ name: "b.md", content: "y" }])).status, 201);

    assert.equal((await fetch(`${baseUrl}/v1/admin/collections/${id}`, { method: "DELETE" })).status, 204);
    await assert.rejects(stat(path.join(projectRoot, "data", "collections", id)), { code: "ENOENT" });
    await stat(path.join(projectRoot, "data", "collections", other, "b.md"));
  });

  it("requires the manageDocuments capability and an action token when admin auth is on", async () => {
    await seedAdminUsers(registry, [{ username: "viewer", role: "viewer" }, { username: "operator", role: "operator" }]);
    await start({}, createAdminAuthService({ users: registry }));

    async function login(username: string): Promise<string> {
      const response = await fetch(`${baseUrl}/v1/admin/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password: TEST_PASSWORD }),
      });
      assert.equal(response.status, 200);
      return response.headers.get("set-cookie")!.split(";")[0];
    }
    async function actionToken(cookie: string, method: string, requestPath: string) {
      const response = await fetch(`${baseUrl}/v1/admin/auth/action-token`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ method, path: requestPath }),
      });
      return { status: response.status, token: ((await response.json()) as any).actionToken as string | undefined };
    }

    const operator = await login("operator");
    const createToken = await actionToken(operator, "POST", "/v1/admin/collections");
    const id = await createCollection({ displayName: "Auth docs" }, { cookie: operator, "x-admin-action-token": createToken.token! });
    const filesPath = `/v1/admin/collections/${id}/files`;

    const viewer = await login("viewer");
    assert.equal((await actionToken(viewer, "POST", filesPath)).status, 403);
    assert.equal((await upload(id, [{ name: "a.md", content: "x" }], { cookie: viewer })).status, 403);
    assert.deepEqual((await listFiles(id, { cookie: viewer })).files, []);

    assert.equal((await upload(id, [{ name: "a.md", content: "x" }], { cookie: operator })).status, 403);
    const uploadToken = await actionToken(operator, "POST", filesPath);
    assert.equal(uploadToken.status, 200);
    const uploaded = await upload(id, [{ name: "a.md", content: "x" }], { cookie: operator, "x-admin-action-token": uploadToken.token! });
    assert.equal(uploaded.status, 201);

    const deleteToken = await actionToken(operator, "DELETE", `${filesPath}/a.md`);
    const deleted = await fetch(`${baseUrl}${filesPath}/a.md`, {
      method: "DELETE",
      headers: { cookie: operator, "x-admin-action-token": deleteToken.token! },
    });
    assert.equal(deleted.status, 204);
  });
});
