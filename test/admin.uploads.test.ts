import assert from "node:assert/strict";
import { before, describe, it } from "node:test";

/**
 * The upload bookkeeping of the admin panel (admin/js/uploads.js). It is a plain ES module with no imports
 * and no DOM, so it is loaded here as it is in the browser and exercised directly; the rest of the panel has
 * no test harness and is checked statically in test/admin.static.test.ts.
 */

type UploadEntry = { file: { name: string; size: number }; status: string; loaded: number; total: number; reason?: string };

type UploadAnswer = { uploaded?: { name: string }[]; rejected?: { name: string; reason: string }[]; reason?: string };

/** What one run of the upload reports: the names the server stored and every file that did not go in. */
type UploadReport = {
  uploaded: string[];
  rejected: { name: string; reason: string }[];
  notSent: { name: string; reason: string }[];
  stopped: boolean;
  error: Error | null;
};

type Uploads = {
  isOverSizeLimit(size: number, maxBytes: number): boolean;
  planUploadBatches(entries: UploadEntry[], maxPerRequest: number): UploadEntry[][];
  applyRequestProgress(batch: UploadEntry[], loaded: number, total: number): void;
  applyUploadAnswer(batch: UploadEntry[], answer: UploadAnswer): { uploaded: string[]; rejections: { name: string; reason: string }[] };
  uploadReportComplete(entries: UploadEntry[]): boolean;
  runUpload(options: {
    entries: UploadEntry[];
    maxPerRequest: number;
    maxBytes?: number;
    formatSize?(size: number): string;
    send(batch: UploadEntry[]): Promise<UploadAnswer>;
    stopped?(): boolean;
    onBatch?(report: UploadReport): void;
  }): Promise<UploadReport>;
  uploadFinishedMessage(collectionName: string, report: UploadReport, errorText?: string): string;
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

/**
 * The control flow of the upload loop (runUpload), which decides what happens when the panel changes
 * underneath it: a collection switch, a sign-out, a batch the server refuses and a request that fails. The
 * request itself is injected, so the loop runs here with no browser and no server.
 */
describe("the upload loop", () => {
  /** One file's answer for a batch that stored everything it was given. */
  function stored(batch: UploadEntry[]): UploadAnswer {
    return { uploaded: batch.map((item) => ({ name: item.file.name })) };
  }

  /** An error carrying the server's list of refused files, as adminUploadRequest throws it. */
  function refusal(names: string[], reason: string): Error {
    const error = new Error("The server refused the request.");
    (error as Error & { details?: unknown }).details = { rejected: names.map((name) => ({ name, reason })) };
    return error;
  }

  it("sends every batch even when the collection the files were picked for is no longer open", async () => {
    // A collection switch replaces state.files, so the upload stops drawing there; the files still go to the
    // collection they were picked for, which means every batch is sent, not only the one in flight.
    const entries = Array.from({ length: 3 }, (_, index) => entry(`file-${index}.txt`, 10));
    const sent: string[] = [];
    const report = await uploads.runUpload({
      entries,
      maxPerRequest: 1,
      send: async (batch) => {
        sent.push(...batch.map((item) => item.file.name));
        return stored(batch);
      },
    });
    assert.deepEqual(sent, ["file-0.txt", "file-1.txt", "file-2.txt"], "all three requests went out");
    assert.deepEqual(report.uploaded, ["file-0.txt", "file-1.txt", "file-2.txt"]);
    assert.deepEqual(entries.map((item) => item.status), ["done", "done", "done"]);
    assert.equal(report.error, null);
    assert.equal(report.stopped, false);
  });

  it("sends no further batch once the upload was stopped, and reports the files it never reached", async () => {
    // Sign-out: the session has ended, so the batch now in flight is the last one.
    const entries = Array.from({ length: 3 }, (_, index) => entry(`file-${index}.txt`, 10));
    const sent: string[] = [];
    let stopped = false;
    const report = await uploads.runUpload({
      entries,
      maxPerRequest: 1,
      send: async (batch) => {
        sent.push(...batch.map((item) => item.file.name));
        stopped = true;
        return stored(batch);
      },
      stopped: () => stopped,
    });
    assert.deepEqual(sent, ["file-0.txt"], "no request goes out after the stop");
    assert.equal(report.stopped, true);
    assert.deepEqual(report.notSent.map((item) => item.name), ["file-1.txt", "file-2.txt"]);
    assert.deepEqual(entries.map((item) => item.status), ["done", "skipped", "skipped"]);
  });

  it("goes on to the next batch after the server refused one", async () => {
    const entries = [entry("good.txt", 10), entry("bad.txt", 10), entry("last.txt", 10)];
    const sent: string[] = [];
    const report = await uploads.runUpload({
      entries,
      maxPerRequest: 1,
      send: async (batch) => {
        sent.push(...batch.map((item) => item.file.name));
        if (batch[0].file.name === "bad.txt") throw refusal(["bad.txt"], "Unsupported file type.");
        return stored(batch);
      },
    });
    assert.deepEqual(sent, ["good.txt", "bad.txt", "last.txt"], "a refusal is reported on its file, not the end of the upload");
    assert.deepEqual(report.uploaded, ["good.txt", "last.txt"]);
    assert.deepEqual(report.rejected, [{ name: "bad.txt", reason: "Unsupported file type." }]);
    assert.deepEqual(entries.map((item) => item.status), ["done", "rejected", "done"]);
    assert.equal(report.error, null);
  });

  it("ends the upload on a request that failed, and reports the files it never reached", async () => {
    const entries = [entry("a.txt", 10), entry("b.txt", 10), entry("c.txt", 10)];
    let calls = 0;
    const report = await uploads.runUpload({
      entries,
      maxPerRequest: 1,
      send: async () => {
        calls += 1;
        throw new Error("The server did not answer.");
      },
    });
    assert.equal(calls, 1, "the upload does not retry a request that failed");
    assert.match(String(report.error?.message), /did not answer/);
    assert.deepEqual(entries.map((item) => item.status), ["failed", "skipped", "skipped"]);
    assert.deepEqual(report.notSent.map((item) => item.name), ["a.txt", "b.txt", "c.txt"]);
    assert.deepEqual(report.uploaded, []);
  });

  it("marks a file over the server's size limit without sending it, and reports it as not sent", async () => {
    const entries = [entry("small.txt", 10), entry("huge.txt", 90 * 1024 * 1024)];
    const sent: string[] = [];
    const report = await uploads.runUpload({
      entries,
      maxPerRequest: 10,
      maxBytes: 50 * 1024 * 1024,
      formatSize: (size) => `${Math.round(size / (1024 * 1024))} MB`,
      send: async (batch) => {
        sent.push(...batch.map((item) => item.file.name));
        return stored(batch);
      },
    });
    assert.deepEqual(sent, ["small.txt"], "the file over the limit never goes up");
    assert.equal(entries[1].status, "failed");
    assert.match(String(entries[1].reason), /Larger than the 50 MB limit/);
    assert.deepEqual(report.notSent.map((item) => item.name), ["huge.txt"]);
  });

  it("lets the caller redraw after every change of the upload", async () => {
    const entries = [entry("a.txt", 10), entry("b.txt", 10)];
    let redraws = 0;
    await uploads.runUpload({
      entries,
      maxPerRequest: 1,
      send: async (batch) => stored(batch),
      onBatch: () => { redraws += 1; },
    });
    // Once before each request (its files are marked as sending) and once after each answer.
    assert.equal(redraws, 4);
  });

  it("names the collection the files went to in the toast of an upload the tab no longer shows", () => {
    const report = (over: Partial<UploadReport>): UploadReport => ({ uploaded: [], rejected: [], notSent: [], stopped: false, error: null, ...over });
    const switched = uploads.uploadFinishedMessage("Alpha", report({
      uploaded: ["a.txt", "b.txt"],
      rejected: [{ name: "c.txt", reason: "Unsupported file type." }],
      notSent: [{ name: "d.txt", reason: "Not uploaded" }],
      stopped: true,
    }));
    assert.match(switched, /"Alpha"/, "the collection the files went to, not the one open now");
    assert.match(switched, /2 documents/);
    assert.match(switched, /1 file refused/);
    assert.match(switched, /1 file not sent/);
    // One of each: a clean upload says only what was stored.
    const clean = uploads.uploadFinishedMessage("Alpha", report({ uploaded: ["a.txt"] }));
    assert.match(clean, /1 document/);
    assert.doesNotMatch(clean, /refused|not sent/);
    // Nothing stored: the message says so instead of reporting a number of documents.
    const none = uploads.uploadFinishedMessage("Alpha", report({ rejected: [{ name: "c.txt", reason: "x" }] }));
    assert.match(none, /No documents were uploaded to "Alpha"/);
    // A request that failed says why, next to what it did store.
    const failed = uploads.uploadFinishedMessage("Alpha", report({ uploaded: ["a.txt"] }), "The server did not answer.");
    assert.match(failed, /"Alpha"/);
    assert.match(failed, /The server did not answer\./);
  });
});