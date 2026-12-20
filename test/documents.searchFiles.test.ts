import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { ResolvedConfig } from "../src/config.js";
import { makeTestRuntimeConfig } from "./helpers/collections.js";
import { MAX_FILE_SUGGESTIONS, resolveSearchFiles, suggestFileNames } from "../src/documents/searchFiles.js";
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
    assert.deepEqual(resolved.sourcePaths, [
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
    assert.deepEqual(resolved.sourcePaths, [path.join(runtimeConfig.uploadsDir, "col-sub", "hr", "policies", "leave.pdf")]);
    // A backslash separator and spaces work as well; the stored name keeps the folder's own spelling.
    const other = await resolveSearchFiles({
      runtimeConfig,
      collection: { id: "col-sub", sourceFolder: null },
      files: ["hr/notice.md"],
    });
    assert.deepEqual(other.sourcePaths, [path.join(runtimeConfig.uploadsDir, "col-sub", "hr", "notice.md")]);
  });

  it("maps Turkish letters and letter case to the name on disk", async () => {
    await documents("col-tr", { "çalışan raporu 2026.md": "a" });
    for (const name of ["çalışan raporu 2026.md", "ÇALIŞAN RAPORU 2026.MD", "calisan raporu 2026.md"]) {
      const resolved = await resolveSearchFiles({ runtimeConfig, collection: { id: "col-tr", sourceFolder: null }, files: [name] });
      assert.deepEqual(resolved.sourcePaths, [path.join(runtimeConfig.uploadsDir, "col-tr", "çalışan raporu 2026.md")], name);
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
    assert.equal(resolved.sourcePaths.length, 1);
  });
});