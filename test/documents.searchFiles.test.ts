import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { ResolvedConfig } from "../src/config.js";
import { makeTestRuntimeConfig } from "./helpers/collections.js";
import {
  MAX_FILE_SUGGESTIONS,
  SOURCE_PATH_READ_TIMEOUT_MS,
  fileNameMatcher,
  filesStoredUnderAnotherRoot,
  resolveSearchFiles,
  storedUnderAnotherRoot,
  suggestFileNames,
} from "../src/documents/searchFiles.js";
import { HttpError } from "../src/http/errors.js";

// The names a request gives, turned into the paths the chunks store, and the suggestions an unknown name gets.
describe("suggestFileNames", () => {
  const known = [
    "contract.pdf",
    "hr/policies/leave.pdf",
    "çalışan raporu 2026.md",
    "price-list.csv",
    "welcome.txt",
  ];

  it("finds a small spelling difference", () => {
    assert.deepEqual(suggestFileNames("contarct.pdf", known), ["contract.pdf"]);
    assert.deepEqual(suggestFileNames("pricelist.csv", known), ["price-list.csv"]);
  });

  it("is blind to letter case and to Turkish letters", () => {
    // Folded before they are compared, so these are the same name, not near ones.
    assert.deepEqual(suggestFileNames("CONTRACT.PDF", known), ["contract.pdf"]);
    assert.deepEqual(suggestFileNames("Contract.Pdf", known), ["contract.pdf"]);
    assert.deepEqual(suggestFileNames("ÇALIŞAN RAPORU 2026.MD", known), ["çalışan raporu 2026.md"]);
    assert.deepEqual(suggestFileNames("calisan raporu 2026.md", known), ["çalışan raporu 2026.md"]);
  });

  it("finds a name whose sub-folder was forgotten, and one whose extension was", () => {
    assert.deepEqual(suggestFileNames("leave.pdf", known), ["hr/policies/leave.pdf"]);
    assert.deepEqual(suggestFileNames("contract", known), ["contract.pdf"]);
    // Not a substring search: a part of a name is not a small spelling difference, and nothing is offered.
    assert.deepEqual(suggestFileNames("rapor 2026", known), []);
  });

  it("answers at most three, closest first, and nothing when nothing is close", () => {
    const many = Array.from({ length: 8 }, (_, index) => `report${index}.pdf`);
    assert.equal(suggestFileNames("report3.pdf", many).length, MAX_FILE_SUGGESTIONS);
    // The exact name first, then the others one letter apart, in name order.
    assert.deepEqual(suggestFileNames("report3.pdf", many), ["report3.pdf", "report0.pdf", "report1.pdf"]);
    // Nothing in the collection is close to this one.
    assert.deepEqual(suggestFileNames("zzzzqqqq", known), []);
    assert.deepEqual(suggestFileNames("no/such/file/name/at/all.xlsx", known), []);
  });
});

describe("filesStoredUnderAnotherRoot", () => {
  // A collection whose index was built under another root (an index copied from a Docker build, or chunks an
  // incremental re-index copied from such a build) keeps those paths, and a search of this server cannot match them.
  const file = { name: "hr/policies/leave.pdf", sourcePath: "/srv/rag/data/collections/c1/hr/policies/leave.pdf" };

  it("recognises a stored path of the same document under another root, on either machine's separators", () => {
    assert.equal(storedUnderAnotherRoot("/app/data/collections/c1/hr/policies/leave.pdf", file), true);
    assert.equal(storedUnderAnotherRoot("C:/Codes/radar-rag/data/collections/c1/hr/policies/leave.pdf", file), true, "another root spelled the other way");
    assert.equal(storedUnderAnotherRoot("/var/rag/data/collections/c1/hr/policies/leave.pdf", file), true);
  });

  it("does not call this server's own path, or another document, another root", () => {
    assert.equal(storedUnderAnotherRoot(file.sourcePath, file), false, "the path this server builds is not another root");
    assert.equal(storedUnderAnotherRoot("/app/data/collections/c1/hr/policies/contract.pdf", file), false, "another document of the same collection");
    assert.equal(storedUnderAnotherRoot("/app/data/collections/c1/policies/leave.pdf", file), false, "a name of a different length is not this document");
    assert.equal(storedUnderAnotherRoot("/app/hr/policies/leave.pdf.txt", file), false);
  });

  // One collection, two documents whose names end the same way. Only the document the request names stands for a
  // stored path, so no search of one is ever answered with the other's chunks.
  const top = { name: "notes.md", sourcePath: "C:/Codes/radar-rag/data/collections/c1/notes.md" };
  const below = { name: "hr/notes.md", sourcePath: "C:/Codes/radar-rag/data/collections/c1/hr/notes.md" };

  it("never takes another document's path for the document, under this root or under another", () => {
    assert.equal(storedUnderAnotherRoot(below.sourcePath, top), false,
      "the path this server builds for hr/notes.md is that document, not notes.md under another root");
    assert.equal(storedUnderAnotherRoot("C:/Codes/radar-rag/data/collections/c1/hr/notes.md", top), false, "spelled the same way");
    assert.equal(storedUnderAnotherRoot("/app/data/collections/c1/hr/notes.md", top), false, "hr/notes.md under another root");
    assert.equal(storedUnderAnotherRoot("/app/data/collections/c1/notes/notes.md", top), false, "a sub-folder is not part of the name");
    assert.equal(storedUnderAnotherRoot(top.sourcePath, top), false, "the path this server builds for notes.md");
    assert.equal(storedUnderAnotherRoot("/app/data/collections/c1/notes.md", top), true, "notes.md itself under another root");
    assert.equal(storedUnderAnotherRoot("E:/backup/data/collections/c1/hr/notes.md", below), true, "hr/notes.md itself under another root");
  });

  it("recognises a document under another root with Turkish letters, spaces and either separator", () => {
    const turkish = { name: "çalışan raporu 2026.md", sourcePath: "C:\\Codes\\radar-rag\\data\\collections\\c1\\çalışan raporu 2026.md" };
    assert.equal(storedUnderAnotherRoot("/app/data/collections/c1/çalışan raporu 2026.md", turkish), true);
    assert.equal(storedUnderAnotherRoot("C:/Codes/radar-rag/data/collections/c1/çalışan raporu 2026.md", turkish), true, "the other machine's separator");
    assert.equal(storedUnderAnotherRoot("D:\\rag\\data\\collections\\c1\\çalışan raporu 2026.md", turkish), true, "a folder that moved");
    assert.equal(storedUnderAnotherRoot("/app/data/collections/c1/hr/çalışan raporu 2026.md", turkish), false, "the namesake in a sub-folder");
  });

  it("answers the documents of the scope whose chunks are stored under another root, from the adapter's read", async () => {
    const scope = {
      files: ["contract.pdf", "hr/policies/leave.pdf"],
      documents: [
        { name: "contract.pdf", sourcePath: "/srv/rag/data/collections/c1/contract.pdf" },
        file,
      ],
    };
    const reads: Array<{ collectionName: string; timeoutMs?: number; signal?: AbortSignal }> = [];
    const adapter = {
      async distinctSourcePaths(input: { collectionName: string; timeoutMs?: number; signal?: AbortSignal }) {
        reads.push({ collectionName: input.collectionName, timeoutMs: input.timeoutMs, signal: input.signal });
        // What the collection holds: one chunk of each named document, stored under the Docker root.
        return ["/app/data/collections/c1/contract.pdf", "/app/data/collections/c1/hr/policies/leave.pdf"];
      },
    } as unknown as Parameters<typeof filesStoredUnderAnotherRoot>[0]["adapter"];

    const stale = await filesStoredUnderAnotherRoot({ adapter, collectionName: "rag_default_c1", scope });
    assert.deepEqual(stale.map((entry) => entry.document), scope.documents, "both documents are stored under another root");
    assert.deepEqual(stale.map((entry) => entry.storedPaths), [
      ["/app/data/collections/c1/contract.pdf"],
      ["/app/data/collections/c1/hr/policies/leave.pdf"],
    ], "each with the stored paths its chunks carry, which the search can run on");
    assert.equal(reads.length, 1, "one read of the collection's stored paths");
    assert.equal(reads[0]!.collectionName, "rag_default_c1");
    assert.equal(reads[0]!.timeoutMs, SOURCE_PATH_READ_TIMEOUT_MS, "the read has its own deadline");
    assert.ok(reads[0]!.signal instanceof AbortSignal, "and that deadline reaches the adapter as a signal");

    // The same collection with its own paths: nothing to answer, and no read at all when it holds no chunk.
    const own = { ...adapter, async distinctSourcePaths() { return scope.documents.map((document) => document.sourcePath); } };
    assert.deepEqual(await filesStoredUnderAnotherRoot({ adapter: own, collectionName: "rag_default_c1", scope }), []);
    const empty = { ...adapter, async distinctSourcePaths() { return []; } };
    assert.deepEqual(await filesStoredUnderAnotherRoot({ adapter: empty, collectionName: "rag_default_c1", scope }), []);
  });

  it("recognises a document whose chunks come after every other chunk of a large index", async () => {
    // The whole point of reading every stored path: the named document's chunks are the last thing in the index,
    // so a read of the chunks the database gives first would never see them (the first-500-path sample did not).
    const scope = {
      files: ["leave.pdf"],
      documents: [{ name: "leave.pdf", sourcePath: "/srv/rag/data/collections/c1/leave.pdf" }],
    };
    const other = Array.from({ length: 5_000 }, (_, index) => `/app/data/collections/c1/other-${index}.txt`);
    const adapter = {
      async distinctSourcePaths() { return [...other, "/app/data/collections/c1/hr/leave.pdf"]; },
    } as unknown as Parameters<typeof filesStoredUnderAnotherRoot>[0]["adapter"];
    assert.deepEqual(
      (await filesStoredUnderAnotherRoot({ adapter, collectionName: "rag_default_c1", scope })).map((entry) => entry.document),
      scope.documents,
    );
  });

  it("lets a failing read of stored paths through, and stops one that will not finish", async () => {
    const scope = { files: ["leave.pdf"], documents: [{ name: "leave.pdf", sourcePath: "/srv/rag/data/collections/c1/leave.pdf" }] };
    const failing = {
      async distinctSourcePaths() { throw new Error("the database went away"); },
    } as unknown as Parameters<typeof filesStoredUnderAnotherRoot>[0]["adapter"];
    // A read that fails is the caller's to answer: this helper lets the error through, and src/rag.ts keeps the
    // answer the search would have had (test/rag.sourceFiles.test.ts and the acceptance test cover that).
    await assert.rejects(() => filesStoredUnderAnotherRoot({ adapter: failing, collectionName: "rag_default_c1", scope }), /went away/);

    const signal = new AbortController();
    const slow = {
      async distinctSourcePaths(input: { signal?: AbortSignal }) {
        await new Promise((_resolve, reject) => {
          input.signal?.addEventListener("abort", () => reject(input.signal!.reason), { once: true });
        });
        return [];
      },
    } as unknown as Parameters<typeof filesStoredUnderAnotherRoot>[0]["adapter"];
    // A read that never answers is stopped by the deadline the helper gives it, and stops with the caller's abort.
    // The deadline has to be a timer that keeps the process running while the read is pending: this wait is its
    // only pending work, so an unref'd one (`AbortSignal.timeout`) ends the run with the read still pending, which
    // is what cancelled the rest of this file on Linux CI.
    const startedAt = Date.now();
    const stopped = filesStoredUnderAnotherRoot({ adapter: slow, collectionName: "rag_default_c1", scope, timeoutMs: 20 });
    const aborted = filesStoredUnderAnotherRoot({ adapter: slow, collectionName: "rag_default_c1", scope, signal: signal.signal });
    signal.abort(new Error("the request was cut short"));
    const results = await Promise.allSettled([stopped, aborted]);
    assert.equal(results[0]!.status, "rejected", "the deadline stops a read that never answers");
    assert.equal((results[0] as PromiseRejectedResult).reason.name, "TimeoutError", "the deadline stops it, not another failure");
    assert.ok(Date.now() - startedAt >= 15, `the deadline is the timeout asked for, not sooner (${Date.now() - startedAt} ms of 20 ms)`);
    assert.equal(results[1]!.status, "rejected");
    assert.equal((results[1] as PromiseRejectedResult).reason.message, "the request was cut short", "the caller's abort wins");
  });
});

describe("fileNameMatcher", () => {
  // The two names of one folder can only be written on a case-sensitive file system (Windows and macOS refuse the
  // second), so the collision itself is checked here, on the list of names, and not through the folder scan.
  const both = ["Rapor.md", "rapor.md"];

  it("gives an exact name its own file, when the collection holds two that differ only in case", () => {
    const match = fileNameMatcher(both);
    assert.equal(match("rapor.md"), "rapor.md");
    assert.equal(match("Rapor.md"), "Rapor.md");
  });

  it("falls back to the folded match, and to the first listed name, when no name is exact", () => {
    const match = fileNameMatcher(both);
    assert.equal(match("RAPOR.MD"), "Rapor.md");
    // Turkish letters fold the same way as letter case.
    const turkish = fileNameMatcher(["Çalışan Raporu.md", "çalışan raporu.md"]);
    assert.equal(turkish("ÇALIŞAN RAPORU.MD"), "Çalışan Raporu.md");
    assert.equal(turkish("calisan raporu.md"), "Çalışan Raporu.md");
  });

  it("answers the exact name when the collection holds one file and the request changes its case", () => {
    const match = fileNameMatcher(["çalışan raporu 2026.md"]);
    assert.equal(match("çalışan raporu 2026.md"), "çalışan raporu 2026.md");
    assert.equal(match("ÇALIŞAN RAPORU 2026.MD"), "çalışan raporu 2026.md");
    assert.equal(match("no-such-file.txt"), undefined);
  });
});

/** The stored path of each document the resolution answered, in the order it answered them. */
const storedPathsOf = (scope: { documents: Array<{ sourcePath: string }> }) => scope.documents.map((document) => document.sourcePath);

describe("resolveSearchFiles", () => {
  // A temp project root, so no test writes into the repository's data/ folder.
  let runtimeConfig: ResolvedConfig;
  let cleanup: (() => Promise<void>) | undefined;
  before(async () => {
    ({ runtimeConfig, cleanup } = await makeTestRuntimeConfig());
  });
  after(async () => {
    await cleanup?.();
  });

  /** Writes documents into a collection's folder, sub-folders included. */
  async function documents(collectionId: string, files: Record<string, string>): Promise<void> {
    const folder = path.join(runtimeConfig.uploadsDir, collectionId);
    for (const [name, content] of Object.entries(files)) {
      const target = path.join(folder, ...name.split("/"));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content);
    }
  }

  it("maps the document-list names of an upload collection to the paths the chunks store", async () => {
    await documents("col-upload", { "contract.pdf": "a", "welcome.txt": "b" });
    const resolved = await resolveSearchFiles({
      runtimeConfig,
      collection: { id: "col-upload", sourceFolder: null },
      files: ["contract.pdf", "welcome.txt"],
    });
    assert.deepEqual(resolved.files, ["contract.pdf", "welcome.txt"]);
    assert.deepEqual(storedPathsOf(resolved), [
      path.join(runtimeConfig.uploadsDir, "col-upload", "contract.pdf"),
      path.join(runtimeConfig.uploadsDir, "col-upload", "welcome.txt"),
    ]);
  });

  it("maps a file in a sub-folder, and takes the name as the document list gives it", async () => {
    await documents("col-sub", { "hr/policies/leave.pdf": "a", "hr/notice.md": "b" });
    const resolved = await resolveSearchFiles({
      runtimeConfig,
      collection: { id: "col-sub", sourceFolder: null },
      files: ["hr/policies/leave.pdf"],
    });
    assert.deepEqual(storedPathsOf(resolved), [path.join(runtimeConfig.uploadsDir, "col-sub", "hr", "policies", "leave.pdf")]);
    // A backslash separator and spaces work as well; the stored name keeps the folder's own spelling.
    const other = await resolveSearchFiles({
      runtimeConfig,
      collection: { id: "col-sub", sourceFolder: null },
      files: ["hr/notice.md"],
    });
    assert.deepEqual(storedPathsOf(other), [path.join(runtimeConfig.uploadsDir, "col-sub", "hr", "notice.md")]);
  });

  it("maps Turkish letters and letter case to the name on disk", async () => {
    await documents("col-tr", { "çalışan raporu 2026.md": "a" });
    for (const name of ["çalışan raporu 2026.md", "ÇALIŞAN RAPORU 2026.MD", "calisan raporu 2026.md"]) {
      const resolved = await resolveSearchFiles({ runtimeConfig, collection: { id: "col-tr", sourceFolder: null }, files: [name] });
      assert.deepEqual(storedPathsOf(resolved), [path.join(runtimeConfig.uploadsDir, "col-tr", "çalışan raporu 2026.md")], name);
    }
  });

  it("refuses more names than the setting allows", async () => {
    await documents("col-many", { "a.md": "a", "b.md": "b", "c.md": "c" });
    runtimeConfig.maxSearchFiles = 2;
    try {
      await assert.rejects(
        () => resolveSearchFiles({ runtimeConfig, collection: { id: "col-many", sourceFolder: null }, files: ["a.md", "b.md", "c.md"] }),
        (error: unknown) => {
          assert.ok(error instanceof HttpError);
          assert.equal(error.statusCode, 400);
          assert.equal(error.code, "SEARCH_FILES_TOO_MANY");
          assert.deepEqual(error.details, { maxSearchFiles: 2, given: 3 });
          return true;
        },
      );
    } finally {
      runtimeConfig.maxSearchFiles = 20;
    }
  });

  it("refuses a name that is not in the collection, with the closest names as suggestions", async () => {
    await documents("col-unknown", { "contract.pdf": "a", "hr/policies/leave.pdf": "b", "çalışan raporu 2026.md": "c" });
    await assert.rejects(
      () => resolveSearchFiles({
        runtimeConfig,
        collection: { id: "col-unknown", sourceFolder: null },
        files: ["contract.pdf", "contarct.pdf", "leave.pdf", "zzzzqqqq.txt"],
      }),
      (error: unknown) => {
        assert.ok(error instanceof HttpError);
        assert.equal(error.statusCode, 400);
        assert.equal(error.code, "SEARCH_FILES_NOT_FOUND");
        assert.deepEqual(error.details, {
          files: [
            { name: "contarct.pdf", suggestions: ["contract.pdf"] },
            { name: "leave.pdf", suggestions: ["hr/policies/leave.pdf"] },
            { name: "zzzzqqqq.txt", suggestions: [] },
          ],
        });
        return true;
      },
    );
  });

  it("refuses an empty list instead of searching everything", async () => {
    await assert.rejects(
      () => resolveSearchFiles({ runtimeConfig, collection: { id: "col-unknown", sourceFolder: null }, files: [] }),
      (error: unknown) => error instanceof HttpError && error.code === "INVALID_REQUEST_BODY",
    );
  });

  it("leaves repeats out of the paths but keeps them in what it echoes", async () => {
    await documents("col-repeat", { "a.md": "a" });
    const resolved = await resolveSearchFiles({
      runtimeConfig,
      collection: { id: "col-repeat", sourceFolder: null },
      files: ["a.md", "a.md"],
    });
    assert.deepEqual(resolved.files, ["a.md", "a.md"]);
    assert.equal(resolved.documents.length, 1);
  });
});

// A collection that reads a server folder: its documents are named by their path inside that folder, and the same
// two names can end the same way there as in an upload collection.
describe("the other-root check of a folder collection", () => {
  let runtimeConfig: ResolvedConfig;
  let sourceFoldersDir: string;
  let cleanup: (() => Promise<void>) | undefined;
  before(async () => {
    const made = await makeTestRuntimeConfig();
    sourceFoldersDir = path.join(made.projectRoot, "server-folders");
    runtimeConfig = { ...made.runtimeConfig, sourceFoldersDir };
    cleanup = made.cleanup;
    for (const name of ["hr/notes.md", "hr/policies/notes.md"]) {
      const target = path.join(sourceFoldersDir, ...name.split("/"));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, "x");
    }
  });
  after(async () => {
    await cleanup?.();
  });

  it("answers the collection's own document under another root, and not the namesake one folder down", async () => {
    const resolved = await resolveSearchFiles({
      runtimeConfig,
      collection: { id: "col-folder", sourceFolder: "hr" },
      files: ["notes.md"],
    });
    assert.deepEqual(storedPathsOf(resolved), [path.join(sourceFoldersDir, "hr", "notes.md")],
      "the document is the one at the top of the collection's server folder");

    // The same folder as another checkout of the server would see it, with both documents' chunks stored there.
    const otherRoot = path.join(path.dirname(runtimeConfig.projectRoot), "another-checkout", "server-folders");
    const adapter = {
      async distinctSourcePaths() {
        return [
          path.join(otherRoot, "hr", "policies", "notes.md"),
          path.join(otherRoot, "hr", "notes.md"),
        ];
      },
    } as unknown as Parameters<typeof filesStoredUnderAnotherRoot>[0]["adapter"];

    const found = await filesStoredUnderAnotherRoot({ adapter, collectionName: "rag_default_col-folder", scope: resolved });
    assert.deepEqual(found.map((entry) => entry.document), resolved.documents);
    assert.deepEqual(found.map((entry) => entry.storedPaths), [[path.join(otherRoot, "hr", "notes.md")]],
      "the sub-folder's namesake is another document, so its stored path is not answered for notes.md");
  });
});