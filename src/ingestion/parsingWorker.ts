import { parentPort } from "node:worker_threads";
import { Document } from "@langchain/core/documents";
import { splitDocumentsInProcess } from "./chunking.js";
import { hashSourceFile, loadFileDocuments } from "./pipeline.js";
import type { ParsingRequest, ParsingResponse, PlainDocument } from "./parsingWorkerHost.js";

/**
 * Worker thread that reads files and splits documents into chunks (see parsingWorkerHost.ts for the protocol).
 * PDF/DOCX parsing, hashing and chunking are CPU-bound and synchronous in places, so in the main thread they
 * stopped the HTTP server for hundreds of milliseconds when an index job started.
 */

const port = parentPort;
if (!port) throw new Error("parsingWorker must run as a worker thread.");

const toPlain = (document: Document): PlainDocument => ({ pageContent: document.pageContent, metadata: document.metadata, id: document.id });

const activeLoads = new Map<number, AbortController>();

port.on("message", async (request: ParsingRequest) => {
  if (request.type === "cancel-load-file") {
    activeLoads.get(request.id)?.abort();
    return;
  }
  try {
    if (request.type === "hash-file") {
      port.postMessage({ type: "hash", id: request.id, hash: await hashSourceFile(request.filePath) } satisfies ParsingResponse);
      return;
    }
    if (request.type === "load-file") {
      const controller = new AbortController();
      activeLoads.set(request.id, controller);
      try {
        const loaded = await loadFileDocuments(request.file, controller.signal);
        port.postMessage({
          type: "documents",
          id: request.id,
          documents: loaded.documents.map(toPlain),
          warnings: loaded.warnings,
          ...(loaded.ocrNeed ? { ocrNeed: loaded.ocrNeed } : {}),
        } satisfies ParsingResponse);
      } finally {
        activeLoads.delete(request.id);
      }
      return;
    }
    const chunks = await splitDocumentsInProcess(request.documents.map((document) => new Document(document)), request.options);
    port.postMessage({ type: "documents", id: request.id, documents: chunks.map(toPlain) } satisfies ParsingResponse);
  } catch (error) {
    port.postMessage({ type: "error", id: request.id, message: error instanceof Error ? error.message : String(error) } satisfies ParsingResponse);
  }
});
