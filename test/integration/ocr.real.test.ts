import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { config } from "../../src/config.js";
import { fileFormatFor } from "../../src/ingestion/formats.js";
import { loadFileDocuments } from "../../src/ingestion/pipeline.js";
import { readImage } from "../../src/ingestion/readers/image.js";
import { readPdf } from "../../src/ingestion/readers/pdf.js";
import { closeOcrWorkers, OCR_LOW_CONFIDENCE } from "../../src/ocr/tesseract.js";

const ocr = () => ({ languages: ["eng", "tur"], cacheDir: path.join(config.embedding.cacheDir, "ocr") });
const corpus = (file: string) => path.resolve("test/eval/corpus", file);

/** PNG signature and IHDR, but no pixel data: enough to pass the size guard, impossible for the engine to decode. */
function truncatedPng(width: number, height: number): Buffer {
  const header = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write("IHDR", 12, "latin1");
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
}

// The real Tesseract.js engine, real page rendering and real language data. The data is small (about 10 MB for two
// languages) and is cached under the embedding model cache, exactly as in production; the first run downloads it once.
describe("real OCR", () => {
  after(async () => {
    await closeOcrWorkers();
  });

  it("reads the image-only pages of the scanned eval PDF, with their page numbers", async () => {
    const result = await readPdf(corpus("scanned-travel-guide.pdf"), { ocr: ocr() });

    assert.equal(result.warnings?.length ?? 0, 0);
    assert.equal(result.documents.length, 2);
    assert.deepEqual(result.documents.map((document) => document.metadata.loc), [{ pageNumber: 1 }, { pageNumber: 2 }]);
    assert.match(result.documents[0].pageContent, /TRAVEL-ORCHID-42/);
    assert.match(result.documents[1].pageContent, /reimbursed only after 22:00/);
    for (const document of result.documents) {
      assert.equal(document.metadata.ocr, true);
      assert.ok(document.metadata.ocrConfidence >= OCR_LOW_CONFIDENCE);
    }
  });

  it("reports an undecodable image as incomplete instead of killing the parsing worker", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rag-ocr-corrupt-"));
    try {
      const file = path.join(dir, "truncated.png");
      await fs.writeFile(file, truncatedPng(100, 80));
      const result = await readImage(file, { ocr: ocr() });

      assert.equal(result.documents.length, 0);
      assert.deepEqual((result.warnings ?? []).map((warning) => warning.code), ["FILE_OCR_INCOMPLETE"]);
      assert.match((result.warnings ?? [])[0]?.message ?? "", /OCR could not read this image/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("reads Turkish text from the eval PNG", async () => {
    const result = await readImage(corpus("saha-notu.png"), { ocr: ocr() });

    assert.equal(result.warnings?.length ?? 0, 0);
    assert.equal(result.documents.length, 1);
    assert.match(result.documents[0].pageContent, /güvenlik kodu LMN-7419 kullanılır/);
    assert.match(result.documents[0].pageContent, /Arıza bildirimleri vardiya defterine yazılır/);
    assert.equal(result.documents[0].metadata.ocr, true);
    assert.ok(result.documents[0].metadata.ocrConfidence >= OCR_LOW_CONFIDENCE);
  });

  it("reports a truncated copy of the eval PNG with only FILE_OCR_INCOMPLETE through loadFileDocuments", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rag-ocr-trunc-"));
    try {
      const full = await fs.readFile(corpus("saha-notu.png"));
      const file = path.join(dir, "truncated-eval.png");
      await fs.writeFile(file, full.subarray(0, Math.floor(full.length / 2)));
      const format = fileFormatFor(".png")!;
      const loaded = await loadFileDocuments({ filePath: file, extension: ".png", sourceType: format.sourceType, ocr: ocr() });

      assert.equal(loaded.documents.length, 0);
      assert.deepEqual(loaded.warnings.map((warning) => warning.code), ["FILE_OCR_INCOMPLETE"]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
