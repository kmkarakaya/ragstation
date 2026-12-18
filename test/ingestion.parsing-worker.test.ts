import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, it } from "node:test";
import JSZip from "jszip";
import { Document } from "@langchain/core/documents";
import { analyzeIndexingSource } from "../src/ingestion/pipeline.js";
import { closeParsingWorker, createParsingWorkerClient, inProcessParser } from "../src/ingestion/parsingWorkerHost.js";
import { buildPhysicalCollection } from "../src/indexing/buildPhysicalCollection.js";
import { config } from "../src/config.js";

/** A one-page PDF with a line of text (hand-written; pdf.js rebuilds the cross-reference table itself). */
function tinyPdf(text: string): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${`BT /F1 14 Tf 20 100 Td (${text}) Tj ET`.length} >>\nstream\nBT /F1 14 Tf 20 100 Td (${text}) Tj ET\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

async function tinyDocx(text: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file("_rels/.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file("word/document.xml", `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`);
  return zip.generateAsync({ type: "nodebuffer" });
}

describe("document parsing worker", () => {
  const client = createParsingWorkerClient();
  let dir: string;

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "rag-parsing-"));
    await fs.writeFile(path.join(dir, "a.txt"), "Alpha document. ".repeat(60));
    await fs.writeFile(path.join(dir, "b.md"), "# Title\n\nBeta paragraph one.\n\n".repeat(30));
    await fs.writeFile(path.join(dir, "c.pdf"), tinyPdf("Gamma pdf text"));
    await fs.writeFile(path.join(dir, "d.docx"), await tinyDocx("Delta docx text"));
    await fs.writeFile(path.join(dir, "broken.docx"), "This is NOT a docx file.");
    await fs.writeFile(path.join(dir, "ignored.xyz"), "unsupported");
  });

  after(async () => {
    await client.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("loads files and chunks them exactly as the in-process parser does", async () => {
    const inProcess = await analyzeIndexingSource({ sourcePath: dir, loadFile: inProcessParser.loadFile });
    const viaWorker = await analyzeIndexingSource({ sourcePath: dir, loadFile: (file) => client.loadFile(file) });

    assert.ok(inProcess.documents.length >= 4);
    assert.ok(inProcess.documents.some((document) => document.metadata.sourceType === "pdf"));
    assert.ok(inProcess.documents.some((document) => document.metadata.sourceType === "docx"));
    // Same documents: text, ids, metadata (document ids, SHA-256, page numbers), order and file summaries.
    assert.deepEqual(viaWorker.documents.map((d) => ({ ...d })), inProcess.documents.map((d) => ({ ...d })));
    assert.deepEqual(viaWorker.sourceFiles, inProcess.sourceFiles);
    assert.deepEqual(viaWorker.unsupportedFiles, inProcess.unsupportedFiles);
    assert.equal(viaWorker.fileCount, inProcess.fileCount);

    const options = { chunkSize: 120, chunkOverlap: 20 };
    const inProcessChunks = await inProcessParser.splitDocuments(inProcess.documents, options);
    const workerChunks = await client.splitDocuments(viaWorker.documents, options);
    assert.ok(inProcessChunks.length > inProcess.documents.length);
    assert.deepEqual(workerChunks.map((d) => ({ ...d })), inProcessChunks.map((d) => ({ ...d })));
  });

  it("keeps per-file fault tolerance: a broken file is reported with the loader's message and the rest is loaded", async () => {
    const logged: Array<{ operation: string; status?: string; details?: Record<string, unknown> }> = [];
    const analysis = await analyzeIndexingSource({
      sourcePath: dir,
      loadFile: (file) => client.loadFile(file),
      logEvent: (event) => { logged.push(event as never); },
    });
    const inProcess = await analyzeIndexingSource({ sourcePath: dir });

    const broken = analysis.unsupportedFiles.find((file) => file.path.endsWith("broken.docx"));
    assert.ok(broken?.reason.startsWith("Failed to load: "), JSON.stringify(analysis.unsupportedFiles));
    assert.equal(broken?.reason, inProcess.unsupportedFiles.find((file) => file.path.endsWith("broken.docx"))?.reason);
    assert.ok(analysis.unsupportedFiles.some((file) => file.path.endsWith("ignored.xyz") && file.reason === "Unsupported file extension."));
    assert.ok(logged.some((event) => event.operation === "load_file" && event.status === "failed" && String(event.details?.path).endsWith("broken.docx")));
    assert.ok(analysis.sourceFiles.some((file) => file.path.endsWith("a.txt")));
    // The worker is still alive after a failing file.
    assert.equal((await client.loadFile({ filePath: path.join(dir, "a.txt"), extension: ".txt", sourceType: "text" })).documents.length, 1);
  });

  it("stops between files when the signal aborts", async () => {
    const controller = new AbortController();
    const loaded: string[] = [];
    await assert.rejects(
      analyzeIndexingSource({
        sourcePath: dir,
        signal: controller.signal,
        loadFile: async (file) => {
          loaded.push(path.basename(file.filePath));
          controller.abort();
          return client.loadFile(file);
        },
      }),
      /Build aborted/,
    );
    assert.equal(loaded.length, 1, "no further file is read after the abort");
  });

  it("an index build reads and chunks through the parser it is given, and an abort stops it between files", async () => {
    const calls: string[] = [];
    const parser = {
      loadFile: async (file: Parameters<typeof inProcessParser.loadFile>[0]) => { calls.push(`load:${path.basename(file.filePath)}`); return inProcessParser.loadFile(file); },
      splitDocuments: async (...args: Parameters<typeof inProcessParser.splitDocuments>) => { calls.push("split"); return inProcessParser.splitDocuments(...args); },
    };
    const controller = new AbortController();
    // The collection's documents are the files in dir: its id is the folder's name, its uploads root the parent.
    const collection = {
      id: path.basename(dir), tenantId: "default", displayName: "T", status: "indexing", documentsChanged: false,
      embeddingProvider: "builtin", embeddingModel: "m", distanceMetric: "l2", chunkSize: 100, chunkOverlap: 0, retrievalK: 5,
      retrievalDistanceThreshold: 1, createdBy: "t", createdAt: "x", updatedAt: "x",
    } as const;
    const embeddings = { embedDocuments: async (texts: string[]) => texts.map(() => [0]) } as never;
    const written: string[] = [];
    const result = await buildPhysicalCollection({
      collection: collection as never,
      targetPhysicalCollection: "phys",
      targetVersion: "v1",
      runtimeConfig: { ...config, uploadsDir: path.dirname(dir) },
      log: () => {},
      signal: controller.signal,
      deps: {
        parser,
        createCollection: async () => undefined,
        assertReadable: async () => ({ count: 0 }),
        deleteCollection: async () => undefined,
        createVectorStore: () => ({ addVectors: async (_v: unknown, docs: Array<{ metadata: { documentId: string } }>) => { written.push(...docs.map((d) => d.metadata.documentId)); return []; } }) as never,
        getEmbeddings: () => embeddings,
      },
    });
    assert.ok(result.chunkCount > 0 && written.length === result.chunkCount);
    assert.ok(calls.some((call) => call === "load:a.txt") && calls.includes("split"));
    assert.equal(result.indexedFileCount, 4);

    // Aborting while files are being read stops the build before the next file.
    const abortController = new AbortController();
    const readFiles: string[] = [];
    await assert.rejects(buildPhysicalCollection({
      collection: collection as never,
      targetPhysicalCollection: "phys",
      targetVersion: "v1",
      runtimeConfig: { ...config, uploadsDir: path.dirname(dir) },
      log: () => {},
      signal: abortController.signal,
      deps: {
        parser: {
          ...parser,
          loadFile: async (file) => { readFiles.push(path.basename(file.filePath)); abortController.abort(); return inProcessParser.loadFile(file); },
        },
        createCollection: async () => undefined,
        deleteCollection: async () => undefined,
      },
    }), /Build aborted/);
    assert.equal(readFiles.length, 1);
  });

  it("a crash of the worker fails the running request and the next request starts a new worker", async () => {
    const crashing = createParsingWorkerClient();
    try {
      const file = { filePath: path.join(dir, "a.txt"), extension: ".txt", sourceType: "text" };
      assert.equal((await crashing.loadFile(file)).documents.length, 1);
      // A request the worker cannot answer with a message: terminate it from outside while one is waiting.
      const pending = crashing.loadFile({ ...file, filePath: path.join(dir, "c.pdf"), extension: ".pdf", sourceType: "pdf" });
      await crashing.close();
      await assert.rejects(pending, /parsing worker was stopped/);
      assert.equal((await crashing.loadFile(file)).documents.length, 1);
    } finally {
      await crashing.close();
    }
  });

  it("a dead worker's late exit fails only its own requests, not those already sent to the new worker", async () => {
    // A stand-in worker: "crash" files throw (the worker emits "error", and "exit" follows later); other files are
    // answered after a delay, so a request on the new worker is still waiting when the old worker's exit arrives.
    const script = path.join(dir, "fake-parsing-worker.mjs");
    await fs.writeFile(script, `
      import { parentPort } from "node:worker_threads";
      parentPort.on("message", (message) => {
        if (message.file.filePath.includes("crash")) setTimeout(() => { throw new Error("boom"); }, 0);
        else setTimeout(() => parentPort.postMessage({ type: "documents", id: message.id, documents: [{ pageContent: "ok", metadata: {} }] }), 300);
      });
    `);
    const fake = createParsingWorkerClient({ workerUrl: pathToFileURL(script) });
    const file = (name: string) => ({ filePath: path.join(dir, name), extension: ".txt", sourceType: "text" });
    try {
      // It crashes its worker, is retried once on a new one and crashes that too: only then is it this file's failure.
      await assert.rejects(fake.loadFile(file("crash.txt")), /parsing worker stopped while reading this file/);
      // Started right after the "error" event, before the old worker's "exit": goes to a new worker.
      const next = fake.loadFile(file("next.txt"));
      const { documents } = await next;
      assert.equal(documents.length, 1);
      assert.equal(documents[0].pageContent, "ok");
      assert.equal(fake.pending(), 0);
    } finally {
      await fake.close();
    }
  });

  it("a crash caused by one job's file does not fail another job's file that was in flight", async () => {
    const script = path.join(dir, "fake-parsing-worker-2.mjs");
    await fs.writeFile(script, `
      import { parentPort } from "node:worker_threads";
      parentPort.on("message", (message) => {
        if (message.file.filePath.includes("crash")) setTimeout(() => { throw new Error("boom"); }, 20);
        else setTimeout(() => parentPort.postMessage({ type: "documents", id: message.id, documents: [{ pageContent: "ok", metadata: {} }] }), 100);
      });
    `);
    const fake = createParsingWorkerClient({ workerUrl: pathToFileURL(script) });
    const file = (name: string) => ({ filePath: path.join(dir, name), extension: ".txt", sourceType: "text" });
    try {
      // Job A's file kills worker #1 while job B's file is still being read on it.
      const jobA = fake.loadFile(file("crash.pdf"));
      const jobB = fake.loadFile(file("innocent.txt"));
      const [a, b] = await Promise.allSettled([jobA, jobB]);
      assert.equal(a.status, "rejected");
      assert.match(String((a as PromiseRejectedResult).reason), /parsing worker stopped while reading this file/);
      assert.equal(b.status, "fulfilled");
      assert.equal((b as PromiseFulfilledResult<{ documents: unknown[] }>).value.documents.length, 1);
      assert.equal(fake.pending(), 0);
    } finally {
      await fake.close();
    }
  });

  it("a request that cannot be sent to the worker fails and does not stay pending", async () => {
    const client = createParsingWorkerClient();
    try {
      // A function in the metadata cannot be structured-cloned: postMessage throws (DataCloneError).
      const documents = [new Document({ pageContent: "text", metadata: { bad: () => 1 } as Record<string, unknown> })];
      await assert.rejects(client.splitDocuments(documents, { chunkSize: 100, chunkOverlap: 10 }));
      assert.equal(client.pending(), 0);
      const file = { filePath: path.join(dir, "a.txt"), extension: ".txt", sourceType: "text" };
      assert.equal((await client.loadFile(file)).documents.length, 1);
    } finally {
      await client.close();
    }
  });

  it("cancels an active file load and leaves the worker usable", async () => {
    const script = path.join(dir, "fake-parsing-worker-cancel.mjs");
    await fs.writeFile(script, `
      import { parentPort } from "node:worker_threads";
      const active = new Map();
      parentPort.on("message", (message) => {
        if (message.type === "cancel-load-file") {
          clearTimeout(active.get(message.id));
          active.delete(message.id);
          parentPort.postMessage({ type: "error", id: message.id, message: "Build aborted" });
          return;
        }
        const timer = setTimeout(() => {
          active.delete(message.id);
          parentPort.postMessage({ type: "documents", id: message.id, documents: [{ pageContent: "ok", metadata: {} }] });
        }, 1000);
        active.set(message.id, timer);
      });
    `);
    const fake = createParsingWorkerClient({ workerUrl: pathToFileURL(script) });
    const file = { filePath: path.join(dir, "a.txt"), extension: ".txt", sourceType: "text" };
    const controller = new AbortController();
    try {
      const loading = fake.loadFile(file, { signal: controller.signal });
      setTimeout(() => controller.abort(), 20);
      await assert.rejects(loading, /Build aborted/);
      assert.equal(fake.pending(), 0);
      const next = await fake.loadFile(file);
      assert.equal(next.documents[0]?.pageContent, "ok");
    } finally {
      await fake.close();
    }
  });

  it("closeParsingWorker is safe when no shared worker was started", async () => {
    await closeParsingWorker();
  });
});
