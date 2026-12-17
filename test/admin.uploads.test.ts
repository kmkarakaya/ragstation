import assert from "node:assert/strict";
import { before, describe, it } from "node:test";

/**
 * The upload bookkeeping of the admin panel (admin/js/uploads.js). It is a plain ES module with no imports
 * and no DOM, so it is loaded here as it is in the browser and exercised directly; the rest of the panel has
 * no test harness and is checked statically in test/admin.static.test.ts.
 */

type UploadEntry = { file: { name: string; size: number }; status: string; loaded: number; total: number; reason?: string };

type Uploads = {
  isOverSizeLimit(size: number, maxBytes: number): boolean;
  planUploadBatches(entries: UploadEntry[], maxPerRequest: number): UploadEntry[][];
  applyRequestProgress(batch: UploadEntry[], loaded: number, total: number): void;
  applyUploadAnswer(batch: UploadEntry[], answer: { uploaded?: { name: string }[]; rejected?: { name: string; reason: string }[]; reason?: string }):
    { uploaded: string[]; rejections: { name: string; reason: string }[] };
  uploadReportComplete(entries: UploadEntry[]): boolean;
};

let uploads: Uploads;

/** One picked file, as the Documents tab keeps it: pending, and nothing sent yet. */
function entry(name: string, size: number): UploadEntry {
  return { file: { name, size }, status: "pending", loaded: 0, total: size };
}

/** The entries of a batch that is on its way, as uploadCollectionDocuments leaves them before the request. */
function sending(entries: UploadEntry[]): UploadEntry[] {
  for (const item of entries) {
    item.status = "uploading";
    item.loaded = 0;
  }
  return entries;
}

describe("admin panel upload bookkeeping", () => {
  before(async () => {
    uploads = (await import(new URL("../admin/js/uploads.js", import.meta.url).href)) as Uploads;
  });

  it("sends a file over the server's size limit without sending it, and nothing when the limit is unknown", () => {
    assert.equal(uploads.isOverSizeLimit(60 * 1024 * 1024, 50 * 1024 * 1024), true);
    assert.equal(uploads.isOverSizeLimit(50 * 1024 * 1024, 50 * 1024 * 1024), false);
    // No limit known (GET /v1/admin/server-info has not loaded): the server's own answer decides.
    assert.equal(uploads.isOverSizeLimit(Number.MAX_SAFE_INTEGER, 0), false);
  });

  it("splits the picked files into batches of the server's per-request limit, in order", () => {
    const files = Array.from({ length: 21 }, (_, index) => entry(`file-${index}.txt`, 10));
    const batches = uploads.planUploadBatches(files, 20);
    assert.equal(batches.length, 2);
    assert.equal(batches[0].length, 20);
    assert.equal(batches[1].length, 1);
    assert.deepEqual(batches.flat().map((item) => item.file.name), files.map((item) => item.file.name));
    // No limit: one file per request rather than a batch the server would refuse.
    assert.equal(uploads.planUploadBatches(files, 0).length, files.length);
  });

  it("hands each file the bytes that arrive after the ones before it", () => {
    const batch = sending([entry("a.txt", 100), entry("b.txt", 200)]);
    uploads.applyRequestProgress(batch, 0, 300);
    assert.deepEqual(batch.map((item) => item.loaded), [0, 0]);
    uploads.applyRequestProgress(batch, 150, 300);
    assert.deepEqual(batch.map((item) => item.loaded), [100, 50]);
    // A file never goes past its own size, and one that has not started stays at zero.
    uploads.applyRequestProgress(batch, 10_000, 300);
    assert.deepEqual(batch.map((item) => item.loaded), [100, 200]);
    uploads.applyRequestProgress(batch, -5, 300);
    assert.deepEqual(batch.map((item) => item.loaded), [0, 0]);
  });

  it("counts the multipart body's overhead, so no bar runs ahead of its file", () => {
    // xhr.upload.onprogress reports the whole body: boundaries and part headers are bytes too. Two 100-byte
    // files travel in a 250-byte body, so unscaled the first bar would read 100% at byte 100 of 250.
    const batch = sending([entry("a.txt", 100), entry("b.txt", 100)]);
    uploads.applyRequestProgress(batch, 100, 250);
    assert.deepEqual(batch.map((item) => item.loaded), [80, 0], "byte 100 of the body is not yet the end of the first file");
    uploads.applyRequestProgress(batch, 125, 250);
    assert.deepEqual(batch.map((item) => item.loaded), [100, 0], "the first file ends where its own bytes end");
    uploads.applyRequestProgress(batch, 250, 250);
    assert.deepEqual(batch.map((item) => item.loaded), [100, 100], "the last byte of the body is the last byte of the last file");
    // No total to scale by (the browser could not compute one): the bytes are taken as they are.
    const unknown = sending([entry("a.txt", 100)]);
    uploads.applyRequestProgress(unknown, 40, 0);
    assert.equal(unknown[0].loaded, 40);
  });

  it("marks the files the server stored, the ones it refused, and the ones its answer never named", () => {
    const batch = sending([entry("a.txt", 10), entry("b.txt", 10), entry("c.txt", 10)]);
    const answer = uploads.applyUploadAnswer(batch, {
      uploaded: [{ name: "a.txt" }],
      rejected: [{ name: "b.txt", reason: "Unsupported file type." }],
    });
    assert.deepEqual(batch.map((item) => item.status), ["done", "rejected", "failed"]);
    assert.equal(batch[0].loaded, 10, "a stored file's bar is full");
    assert.equal(batch[1].reason, "Unsupported file type.");
    assert.equal(batch[2].reason, "Not uploaded");
    assert.deepEqual(answer.uploaded, ["a.txt"]);
    assert.deepEqual(answer.rejections, [{ name: "b.txt", reason: "Unsupported file type." }]);
  });

  it("finds a file whose name the server normalises before storing it", () => {
    // The server stores and answers with checkUploadName(original) = original.normalize("NFC").trim()
    // (src/documents/collectionFiles.ts, src/http/adminRouter.ts). A name written in NFD, the way macOS
    // writes it, or with spaces at the ends uploads fine and comes back under a different text than the one
    // the browser sent, so the answer has to be matched in the server's form.
    const nfd = "cafe\u0301.txt"; // "café" as e + a combining acute accent
    const batch = sending([entry(nfd, 10), entry("  notes.txt  ", 10)]);
    const answer = uploads.applyUploadAnswer(batch, { uploaded: [{ name: nfd.normalize("NFC") }, { name: "notes.txt" }] });
    assert.deepEqual(batch.map((item) => item.status), ["done", "done"], "both files were stored, so neither may be reported as failed");
    assert.deepEqual(answer.uploaded, [nfd.normalize("NFC"), "notes.txt"], "the toast counts both");
  });

  it("gives the files of one request a reason when the whole request was refused", () => {
    const batch = sending([entry("a.txt", 10), entry("b.txt", 10)]);
    const answer = uploads.applyUploadAnswer(batch, { reason: "A file is larger than the limit of 50 MB." });
    assert.deepEqual(batch.map((item) => item.status), ["failed", "failed"]);
    assert.deepEqual(batch.map((item) => item.reason), ["A file is larger than the limit of 50 MB.", "A file is larger than the limit of 50 MB."]);
    assert.deepEqual(answer, { uploaded: [], rejections: [] });
  });

  it("hands two files with the same name their answers in the order they were sent", () => {
    const batch = sending([entry("report.txt", 10), entry("report.txt", 20), entry("other.txt", 10)]);
    const answer = uploads.applyUploadAnswer(batch, { uploaded: [{ name: "other.txt" }, { name: "report.txt" }, { name: "report.txt" }] });
    assert.deepEqual(batch.map((item) => item.status), ["done", "done", "done"]);
    assert.deepEqual(answer.uploaded, ["other.txt", "report.txt", "report.txt"]);
  });

  it("hands the report over to the document list only when every file was stored", () => {
    const stored = (name: string): UploadEntry => ({ ...entry(name, 10), status: "done", loaded: 10 });
    assert.equal(uploads.uploadReportComplete([stored("a.txt"), stored("b.txt")]), true);
    // A file dropped for being over the size limit was never sent, and a refused one was not stored: while
    // either is in the upload, its bar has to stay on screen instead of vanishing with the rest.
    assert.equal(uploads.uploadReportComplete([stored("a.txt"), { ...entry("big.txt", 10), status: "failed", reason: "Larger than the 50 MB limit" }]), false);
    assert.equal(uploads.uploadReportComplete([stored("a.txt"), { ...entry("c.txt", 10), status: "rejected", reason: "Unsupported file type." }]), false);
    assert.equal(uploads.uploadReportComplete([stored("a.txt"), { ...entry("d.txt", 10), status: "skipped" }]), false);
    assert.equal(uploads.uploadReportComplete([]), false);
  });
});