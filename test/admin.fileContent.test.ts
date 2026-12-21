import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import { config, type ResolvedConfig } from "../src/config.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";
import { contentDispositionFor } from "../src/http/adminRouter.js";
import { createAdminAuthService, type AdminAuthService } from "../src/http/adminAuth.js";
import { openTestAdminAuth } from "./helpers/testAdminAuth.js";
import { actionToken, loginAs, mutate, seedAdminUsers } from "./helpers/authSession.js";
import { writeCollectionFiles } from "./helpers/collections.js";
import type { IndexJobRunner } from "../src/indexing/jobRunner.js";

/**
 * The route that opens one document (GET /v1/admin/collections/:id/file-content?name=...), the panel's
 * Documents tab Open link. What it must never do: serve anything the collection's file listing would not
 * show, serve HTML (or anything else) inline, or answer without its security headers. The route is admin
 * session only — an access key gets nothing — and reading it is never blocked by a job or an upload.
 */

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

type Upload = { name: string; content: string | Uint8Array };

function formWith(files: Upload[]): FormData {
  const form = new FormData();
  for (const file of files) form.append("files", new Blob([file.content]), file.name);
  return form;
}

/** The three headers every answer of the route carries, errors included. */
function assertDocumentSecurityHeaders(response: Response, what: string) {
  assert.equal(response.headers.get("content-security-policy"), "sandbox", `${what}: the sandbox CSP`);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff", `${what}: nosniff`);
  assert.equal(response.headers.get("cache-control"), "no-store", `${what}: no shared caching`);
}

/** Decodes the RFC 5987 filename* of a Content-Disposition value. */
function decodedFileName(disposition: string): string {
  const match = /filename\*=UTF-8''([^;]+)/.exec(disposition);
  assert.ok(match, `the answer carries filename*: ${disposition}`);
  return decodeURIComponent(match[1] ?? "");
}

describe("collection file-content API (opening a document)", () => {
  let projectRoot: string;
  let runtimeConfig: ResolvedConfig;
  let registry: SqliteRegistry;
  let server: Server | undefined;
  let baseUrl: string;

  async function start(
    overrides: Partial<ResolvedConfig> = {},
    adminAuth: AdminAuthService = openTestAdminAuth(),
  ) {
    const liveConfig = { ...runtimeConfig, ...overrides };
    const app = createApp({
      runtimeConfig: liveConfig,
      registry,
      jobRunner: stubJobRunner,
      adminAuth,
      healthChecks: { checkEmbeddingTarget: stubEmbeddingTarget } as any,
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

  /** Opens a document; rawName sends the query value as it is (an attack arrives pre-encoded or not at all). */
  function open(collectionId: string, name: string, options: { headers?: Record<string, string>; rawName?: string } = {}) {
    const query = options.rawName !== undefined ? `name=${options.rawName}` : `name=${encodeURIComponent(name)}`;
    return fetch(`${baseUrl}/v1/admin/collections/${collectionId}/file-content?${query}`, { headers: options.headers });
  }

  beforeEach(async () => {
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ragstation-filecontent-"));
    await fs.mkdir(path.join(projectRoot, "data"), { recursive: true });
    runtimeConfig = {
      ...config,
      projectRoot,
      registryPath: path.join(projectRoot, "data", "registry.sqlite"),
      uploadsDir: path.join(projectRoot, "data", "collections"),
      uploadMaxFileSizeBytes: 1024 * 1024,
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
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  it("shows PDF, PNG, JPEG, TXT and MD in the browser, inline, with the content type the server chooses", async () => {
    await start();
    const id = await createCollection();
    const files: Upload[] = [
      { name: "handbook.pdf", content: "%PDF-1.4\n% fake pdf bytes" },
      { name: "photo.png", content: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
      { name: "photo.jpg", content: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]) },
      { name: "photo.jpeg", content: new Uint8Array([0xff, 0xd8, 0xff, 0xe1]) },
      { name: "notes.txt", content: "Merhaba — şğü belge.\nSecond line." },
      { name: "readme.md", content: "# Guide\n\nFirst version." },
    ];
    assert.equal((await upload(id, files)).status, 201);

    const expected: Record<string, string> = {
      "handbook.pdf": "application/pdf",
      "photo.png": "image/png",
      "photo.jpg": "image/jpeg",
      "photo.jpeg": "image/jpeg",
      "notes.txt": "text/plain; charset=utf-8",
      "readme.md": "text/plain; charset=utf-8",
    };
    for (const [name, contentType] of Object.entries(expected)) {
      const response = await open(id, name);
      assert.equal(response.status, 200, `${name} opens`);
      assertDocumentSecurityHeaders(response, name);
      assert.equal(response.headers.get("content-type"), contentType, `${name}: the server's own type`);
      const disposition = response.headers.get("content-disposition") ?? "";
      assert.match(disposition, /^inline; filename="[^"]*"; filename\*=UTF-8''[^;]+$/, `${name}: inline, RFC 6266 encoded`);
      assert.equal(decodedFileName(disposition), name, `${name}: the name round-trips`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      const sent = files.find((file) => file.name === name)!.content;
      assert.deepEqual(bytes, typeof sent === "string" ? new Uint8Array(Buffer.from(sent, "utf8")) : sent, `${name}: the file's own bytes`);
    }
    // The text types are UTF-8 all the way through.
    const text = await (await open(id, "notes.txt")).text();
    assert.match(text, /Merhaba — şğü belge\./);
  });

  it("downloads every other supported type — HTML above all — as an attachment", async () => {
    await start();
    const id = await createCollection();
    const html = "<html><body><script>alert('stored xss with the admin session')</script></body></html>";
    const files: Upload[] = [
      { name: "page.html", content: html },
      { name: "page.htm", content: html },
      { name: "report.docx", content: "not a real docx, but a supported name" },
      { name: "sheet.xlsx", content: "not a real xlsx" },
      { name: "book.epub", content: "not a real epub" },
      { name: "data.csv", content: "a,b\n1,2\n" },
      { name: "old.doc", content: "not a real doc" },
      { name: "deck.pptx", content: "not a real pptx" },
    ];
    assert.equal((await upload(id, files)).status, 201);

    for (const file of files) {
      const response = await open(id, file.name);
      assert.equal(response.status, 200, `${file.name} opens`);
      assertDocumentSecurityHeaders(response, file.name);
      // Never a type the browser would render: HTML (or anything guessed from the content) stays a download.
      assert.equal(response.headers.get("content-type"), "application/octet-stream", `${file.name}: a download`);
      const disposition = response.headers.get("content-disposition") ?? "";
      assert.match(disposition, /^attachment; filename="[^"]*"; filename\*=UTF-8''[^;]+$/, `${file.name}: attachment`);
      assert.equal(decodedFileName(disposition), file.name);
      const sent = typeof file.content === "string" ? file.content : Buffer.from(file.content).toString("utf8");
      assert.equal(await response.text(), sent, `${file.name}: the file's own bytes`);
    }
  });

  it("carries the security headers on its errors too, and 404s what the listing does not show", async () => {
    await start();
    const id = await createCollection();
    const folder = path.join(projectRoot, "data", "collections", id);
    // The upload route creates the folder; the decoys below are written before any upload, so it comes first.
    await fs.mkdir(folder, { recursive: true });
    // Files next to the collection's own that the listing would never show.
    await fs.writeFile(path.join(folder, ".hidden.txt"), "TOP SECRET hidden");
    await fs.writeFile(path.join(folder, "archive.zip"), "TOP SECRET unsupported");
    await fs.mkdir(path.join(folder, "node_modules"), { recursive: true });
    await fs.writeFile(path.join(folder, "node_modules", "x.txt"), "TOP SECRET dependency");
    await fs.mkdir(path.join(folder, "sub"), { recursive: true });
    // A file outside the collection folder, one ".." away.
    await fs.writeFile(path.join(projectRoot, "data", "secret.txt"), "TOP SECRET outside");
    assert.equal((await upload(id, [{ name: "notes.txt", content: "open me" }])).status, 201);

    // The happy path still works, so the 404s below are the route choosing, not a broken route.
    assert.equal((await open(id, "notes.txt")).status, 200);

    const refusals: Array<{ what: string; rawName?: string; name?: string }> = [
      { what: "a parent escape", rawName: "../secret.txt" },
      { what: "an encoded parent escape", rawName: "..%2Fsecret.txt" },
      { what: "a backslash escape", rawName: "..\\secret.txt" },
      { what: "an encoded backslash escape", rawName: "..%5Csecret.txt" },
      { what: "an absolute path", rawName: "/etc/passwd" },
      { what: "an absolute path that is a name here", rawName: "C%3A%5CWindows%5Cwin.ini" },
      { what: "a NUL in the name", rawName: "notes%00.txt" },
      { what: "a name that is a folder", name: "sub" },
      { what: "a folder with a trailing slash", rawName: "sub/" },
      { what: "a hidden file", name: ".hidden.txt" },
      { what: "an unsupported file", name: "archive.zip" },
      { what: "a file under node_modules", rawName: "node_modules/x.txt" },
      { what: "a name with a trailing slash", rawName: "notes.txt/" },
      { what: "a name the listing does not hold with that case", name: "NOTES.TXT" },
      { what: "an unknown file", name: "nope.md" },
      { what: "a two-step escape", rawName: "sub/../../secret.txt" },
    ];
    for (const refusal of refusals) {
      const response = await open(id, refusal.name ?? "", { rawName: refusal.rawName });
      const body = await response.text();
      assert.equal(response.status, 404, `${refusal.what}: 404, got ${response.status}: ${body}`);
      assertDocumentSecurityHeaders(response, refusal.what);
      assert.equal((JSON.parse(body) as any).code, "DOCUMENT_NOT_FOUND", refusal.what);
      assert.ok(!body.includes("TOP SECRET"), `${refusal.what}: no file content leaks`);
    }

    // No name at all, and a name given twice: both are malformed requests.
    const missing = await fetch(`${baseUrl}/v1/admin/collections/${id}/file-content`);
    assert.equal(missing.status, 400);
    assertDocumentSecurityHeaders(missing, "no name");
    assert.equal((await missing.json() as any).code, "INVALID_REQUEST_BODY");
    const twice = await fetch(`${baseUrl}/v1/admin/collections/${id}/file-content?name=a&name=b`);
    assert.equal(twice.status, 400);
    assertDocumentSecurityHeaders(twice, "a name twice");

    // An unknown collection, and another tenant's collection: the listing's own answers.
    const unknownCollection = await open("ghost-0000000000", "notes.txt");
    assert.equal(unknownCollection.status, 404);
    assertDocumentSecurityHeaders(unknownCollection, "unknown collection");
    assert.equal((await unknownCollection.json() as any).code, "COLLECTION_NOT_FOUND");
    const otherTenant = await open(id, "notes.txt", { headers: { "x-tenant-id": "other-tenant" } });
    assert.equal(otherTenant.status, 403);
    assertDocumentSecurityHeaders(otherTenant, "another tenant's collection");
    assert.equal((await otherTenant.json() as any).code, "COLLECTION_FORBIDDEN");

    // A file removed after the listing is a 404 too.
    assert.equal((await fetch(`${baseUrl}/v1/admin/collections/${id}/files/notes.txt`, { method: "DELETE" })).status, 204);
    assert.equal((await open(id, "notes.txt")).status, 404);
  });

  it("names the file safely in Content-Disposition: quotes, Turkish letters, spaces, line breaks", async () => {
    await start();
    const id = await createCollection();
    const name = "Türkçe belge şğü.txt";
    assert.equal((await upload(id, [{ name, content: "Merhaba" }])).status, 201);

    const response = await open(id, name);
    assert.equal(response.status, 200);
    const disposition = response.headers.get("content-disposition") ?? "";
    // The exact name comes back through filename*; the fallback stays ASCII-safe.
    assert.equal(decodedFileName(disposition), name);
    const fallback = /^inline; filename="([^"]*)"/.exec(disposition)?.[1] ?? "";
    assert.match(fallback, /^[\x20-\x7e]*$/, "the fallback is printable ASCII");
    assert.ok(!disposition.includes("\r") && !disposition.includes("\n"), "no line break in the header");

    // The header builder itself, for names the file system here cannot hold (a quote, a line break).
    const quoted = contentDispositionFor('we"ird.txt', "attachment");
    assert.match(quoted, /^attachment; filename="we_ird\.txt"; filename\*=UTF-8''we%22ird\.txt$/);
    const broken = contentDispositionFor("line\nbreak.txt", "inline");
    assert.ok(!broken.includes("\n") && !broken.includes("\r"), "the line break is encoded, never raw");
    assert.equal(decodedFileName(broken), "line\nbreak.txt");
    // A subfolder name sends the file's own name, never a path.
    const nested = contentDispositionFor("2026/leave.pdf", "inline");
    assert.ok(!nested.includes("2026"), "the header carries no path");
    assert.equal(decodedFileName(nested), "leave.pdf");
  });

  it("opens for every role that may list the files, and 401s anyone not signed in", async () => {
    await seedAdminUsers(registry, [
      { username: "viewer", role: "viewer" },
      { username: "operator", role: "operator" },
      { username: "boss", role: "admin" },
    ]);
    await start({}, createAdminAuthService({ users: registry }));

    const boss = await loginAs(baseUrl, "boss");
    const created = await mutate(baseUrl, boss, "POST", "/v1/admin/collections", { displayName: "Auth docs" });
    assert.equal(created.status, 201);
    const id = ((await created.json()) as any).collection.id as string;
    const filesPath = `/v1/admin/collections/${id}/files`;
    const token = await actionToken(baseUrl, boss, "POST", filesPath);
    const uploaded = await fetch(`${baseUrl}${filesPath}`, {
      method: "POST",
      headers: { cookie: boss, "x-admin-action-token": token },
      body: formWith([{ name: "a.txt", content: "read me" }]),
    });
    assert.equal(uploaded.status, 201);

    // Whoever may list may open: viewer, operator and admin alike.
    for (const username of ["viewer", "operator", "boss"]) {
      const cookie = await loginAs(baseUrl, username);
      const response = await open(id, "a.txt", { headers: { cookie } });
      assert.equal(response.status, 200, `${username} may open`);
      assertDocumentSecurityHeaders(response, username);
      assert.equal(await response.text(), "read me");
    }

    // No session: 401 — and the route's security headers are on it too, before the sign-in check runs.
    const anonymous = await open(id, "a.txt");
    assert.equal(anonymous.status, 401);
    assertDocumentSecurityHeaders(anonymous, "no session");
    assert.equal((await anonymous.json() as any).code, "UNAUTHORIZED");
  });

  it("gives an access key nothing from this route, and no /v1/rag path serves documents", async () => {
    // The real sign-in service: openTestAdminAuth would call every request an admin session, Bearer or not.
    await seedAdminUsers(registry, [{ username: "boss", role: "admin" }]);
    await start({}, createAdminAuthService({ users: registry }));
    const context = { tenantId: "default", userId: "local-dev", requestId: "r" } as const;
    const collection = await registry.createCollection(context, {
      displayName: "Key docs",
      embeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL,
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 50,
      retrievalK: 5,
      retrievalDistanceThreshold: 1,
    });
    const id = collection.id;
    await writeCollectionFiles(runtimeConfig, id, { "a.txt": "read me" });
    const key = await registry.createAccessKey(context, id, { name: "App", allowedOrigins: [], maxRequestsPerMinute: 60 });

    // The key guards /v1/rag only: the admin route answers 401 to a Bearer key and no cookie.
    const withKey = await fetch(`${baseUrl}/v1/admin/collections/${id}/file-content?name=a.txt`, {
      headers: { authorization: `Bearer ${key.key}` },
    });
    assert.equal(withKey.status, 401);
    assertDocumentSecurityHeaders(withKey, "an access key");

    // There is no documents route under /v1/rag either: the key finds nothing there.
    const ragPath = await fetch(`${baseUrl}/v1/rag/collections/${id}/file-content?name=a.txt`, {
      headers: { authorization: `Bearer ${key.key}` },
    });
    assert.equal(ragPath.status, 404);
  });

  it("reads while a reindex job runs: opening is never blocked by the collection being busy", async () => {
    await start();
    const id = await createCollection();
    assert.equal((await upload(id, [{ name: "a.txt", content: "read me" }])).status, 201);

    await registry.beginIndexJob({ tenantId: "default", userId: "local-dev", requestId: "r" }, id);
    const during = await open(id, "a.txt");
    assert.equal(during.status, 200, "a running job does not block a read, like the listing neither");
    assert.equal(await during.text(), "read me");
  });

  it("opens a server-folder collection's files, subfolders included, and nothing it hides", async (t) => {
    const sourceRoot = path.join(projectRoot, "server-folders");
    const docs = path.join(sourceRoot, "docs");
    const outside = path.join(projectRoot, "outside");
    await fs.mkdir(path.join(docs, "2026"), { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(docs, "readme.md"), "# Folder collection");
    await fs.writeFile(path.join(docs, "2026", "leave.pdf"), "%PDF-1.4\n% nested");
    await fs.writeFile(path.join(docs, ".hidden.txt"), "TOP SECRET hidden");
    await fs.writeFile(path.join(docs, "note.zip"), "TOP SECRET unsupported");
    await fs.writeFile(path.join(outside, "secret.txt"), "TOP SECRET outside");
    await fs.writeFile(path.join(outside, "inside.pdf"), "%PDF-1.4\n% escaped");

    // A symlink inside the folder that leads outside: the listing never shows it, so the route never opens it.
    // Junctions need no special rights on Windows; elsewhere a directory symlink. File symlinks may need rights.
    let canLinkDir = true;
    try {
      await fs.symlink(outside, path.join(docs, "escape"), process.platform === "win32" ? "junction" : "dir");
    } catch {
      canLinkDir = false;
    }
    let canLinkFile = true;
    try {
      await fs.symlink(path.join(outside, "secret.txt"), path.join(docs, "link.txt"));
    } catch {
      canLinkFile = false;
    }

    const collection = await registry.createCollection(
      { tenantId: "default", userId: "local-dev", requestId: "r" },
      {
        displayName: "Folder docs",
        embeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL,
        distanceMetric: "l2",
        chunkSize: 500,
        chunkOverlap: 50,
        retrievalK: 5,
        retrievalDistanceThreshold: 1,
        sourceFolder: "docs",
      },
    );
    await start({ sourceFoldersDir: sourceRoot });

    // The listing the Open link mirrors: the walk's files, subfolder names and all — the unsupported one is
    // listed (marked supported: false) but never opens; hidden files and the links are not in it at all.
    const listed = await fetch(`${baseUrl}/v1/admin/collections/${collection.id}/files`, { headers: {} });
    const listing = (await listed.json()) as any;
    assert.deepEqual(
      listing.files.map((file: any) => [file.name, file.supported]),
      [["2026/leave.pdf", true], ["note.zip", false], ["readme.md", true]],
    );

    // A real file opens, a subfolder name opens, and its Content-Disposition names the file, not the path.
    const md = await open(collection.id, "readme.md");
    assert.equal(md.status, 200);
    assert.equal(md.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(await md.text(), "# Folder collection");
    const pdf = await open(collection.id, "2026/leave.pdf");
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get("content-type"), "application/pdf");
    assert.equal(decodedFileName(pdf.headers.get("content-disposition") ?? ""), "leave.pdf");

    // Everything the folder holds that the listing does not show is a 404.
    for (const name of [".hidden.txt", "link.txt", "secret.txt", "../outside/secret.txt", "2026/../../outside/secret.txt"]) {
      const response = await open(collection.id, name);
      assert.equal(response.status, 404, `${name}: 404, got ${response.status}`);
      assertDocumentSecurityHeaders(response, name);
      assert.ok(!(await response.text()).includes("TOP SECRET"), `${name}: no file content leaks`);
    }
    // An unsupported file is listed but never opens.
    assert.equal((await open(collection.id, "note.zip")).status, 404);
    if (canLinkFile) {
      const linked = await open(collection.id, "link.txt");
      assert.equal(linked.status, 404, "a symlink to a file outside is not in the walk, so it does not open");
    } else {
      t.diagnostic("cannot create a file symlink here; the linked-file case is not checked");
    }
    if (canLinkDir) {
      const escaped = await open(collection.id, "escape/inside.pdf");
      assert.equal(escaped.status, 404, "a symlinked folder is not in the walk, so nothing under it opens");
    } else {
      t.diagnostic("cannot create symlinks here; the escaped-folder case is not checked");
    }
  });
});