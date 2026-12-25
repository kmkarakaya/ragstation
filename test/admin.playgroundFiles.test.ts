import fs from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

/** The Try it document choice's rules, without a DOM: what the view draws is what these answer. */
const model = (await import(new URL("../admin/js/playgroundFilesModel.js", import.meta.url).href)) as {
  playgroundDocumentList(response: unknown): { names: string[]; total: number; unsupported: number; note: string };
  playgroundFilesLimit(serverLimit: unknown): number | null;
  playgroundFilesBody(body: Record<string, unknown>, chosen: unknown): Record<string, unknown>;
  playgroundSearchBody(input: { question: string; k?: unknown }, chosen: unknown): Record<string, unknown>;
  describeSearchedFiles(files: unknown): string;
};

const file = (name: string, supported = true) => ({ name, supported, sizeBytes: 1, modifiedAt: "2026-12-25", ocrNeed: null });

describe("the Try it document list", () => {
  it("offers only the files the indexer reads, trimmed, unique and sorted", () => {
    const listed = model.playgroundDocumentList({
      collectionId: "col_1",
      fileCount: 5,
      files: [file("handbook.pdf"), file("notes.md"), file("archive.zip", false), file(" notes.md "), file("handbook.pdf")],
    });
    assert.deepEqual(listed.names, ["handbook.pdf", "notes.md"], "the unsupported file is not a document a search can name");
    assert.equal(listed.total, 5);
    assert.equal(listed.unsupported, 1);
    assert.match(listed.note, /2 of 5 files can be searched/);
    assert.match(listed.note, /1 other is not read by the indexer/);
  });

  it("says so when the collection holds no documents", () => {
    const listed = model.playgroundDocumentList({ collectionId: "col_1", fileCount: 0, files: [] });
    assert.deepEqual(listed.names, []);
    assert.equal(listed.note, "This collection has no documents yet.");
  });

  it("reads the limit from the API's setting only", () => {
    assert.equal(model.playgroundFilesLimit(20), 20);
    assert.equal(model.playgroundFilesLimit("20"), 20);
    assert.equal(model.playgroundFilesLimit(null), null, "no setting answer: no cap of the panel's own");
    assert.equal(model.playgroundFilesLimit(0), null);
    assert.equal(model.playgroundFilesLimit(-1), null);
    assert.equal(model.playgroundFilesLimit(Number.NaN), null);
  });
});

describe("the Try it request body", () => {
  it("leaves files out when nothing is chosen, so the whole collection is searched", () => {
    assert.deepEqual(model.playgroundSearchBody({ question: "leave", k: 3 }, []), { question: "leave", k: 3 });
    assert.deepEqual(model.playgroundSearchBody({ question: "leave" }, ["", "  "]), { question: "leave" });
  });

  it("sends the chosen documents in files when there are any", () => {
    assert.deepEqual(model.playgroundSearchBody({ question: "leave" }, ["handbook.pdf", "reports/q1.md"]), {
      question: "leave",
      files: ["handbook.pdf", "reports/q1.md"],
    });
    assert.deepEqual(model.playgroundFilesBody({ question: "leave", k: 2 }, ["notes.md"]), {
      question: "leave",
      k: 2,
      files: ["notes.md"],
    });
  });

  it("says which documents the answer echoed, and nothing when it named none", () => {
    assert.equal(model.describeSearchedFiles(undefined), "");
    assert.equal(model.describeSearchedFiles([]), "");
    assert.equal(model.describeSearchedFiles(["handbook.pdf", "reports/2026/"]), "handbook.pdf, reports/2026/");
  });
});

describe("the Try it document choice and the unsaved-changes guard", () => {
  it("is not a registered form, so choosing documents never asks before a tab change or a sign-out", async () => {
    const view = await fs.readFile(path.resolve(process.cwd(), "admin", "js", "views", "playgroundFiles.js"), "utf8");
    assert.equal(view.includes("registerForm"), false, "the choice is a request parameter, not a form field to guard");
    assert.equal(view.includes("unsavedUi"), false);
    const inspector = await fs.readFile(path.resolve(process.cwd(), "admin", "js", "views", "inspector.js"), "utf8");
    assert.match(inspector, /if \(tabName === "playground"\) \{\s*updatePlaygroundCapabilityState\(\);[\s\S]*loadPlaygroundDocuments\(\);/,
      "the list loads when the tab is opened, through the normal tab switch");
  });
});