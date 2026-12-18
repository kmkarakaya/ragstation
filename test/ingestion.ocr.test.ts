import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Document } from "@langchain/core/documents";
import { PDFParse } from "pdf-parse";
import { indexFormatFingerprint, splitDocumentsInProcess } from "../src/ingestion/chunking.js";
import { fileFormatFor } from "../src/ingestion/formats.js";
import { analyzeIndexingSource, loadFileDocuments, type SourceFileToLoad } from "../src/ingestion/pipeline.js";
import { readImage } from "../src/ingestion/readers/image.js";
import { ocrRenderWidth, readPdf } from "../src/ingestion/readers/pdf.js";
import { imageDimensions, validatePngStructure } from "../src/ocr/imageSize.js";
import { OCR_DESIRED_WIDTH, OCR_MAX_FILE_MS, OCR_MAX_RENDER_PIXELS } from "../src/ocr/tesseract.js";

/** The first bytes of a PNG: signature and an IHDR chunk declaring `width` x `height` (enough for the size check). */
function pngHeader(width: number, height: number): Buffer {
  const header = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write("IHDR", 12, "latin1");
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
}

/** The first bytes of a JPEG: SOI, an APP0 segment, then a baseline SOF0 declaring `width` x `height`. */
function jpegHeader(width: number, height: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]);
  const sof0 = Buffer.alloc(19);
  sof0.writeUInt16BE(0xffc0, 0);
  sof0.writeUInt16BE(17, 2);
  sof0[4] = 8;
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof0]);
}

/** A PDF with one page per entry; an empty entry is a page without a text layer. */
function multiPagePdf(pages: string[], mediaBox = "0 0 612 792"): Buffer {
  const objects: string[] = ["<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  const pageIds: number[] = [];
  for (const text of pages) {
    const pageId = objects.length + 1;
    pageIds.push(pageId);
    const body = `BT /F1 10 Tf 40 760 Td (${text}) Tj ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [${mediaBox}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageId + 1} 0 R >>`);
    objects.push(`<< /Length ${body.length} >>\nstream\n${body}\nendstream`);
  }
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

describe("OCR ingestion", () => {
  let dir: string;
  let mixedPdf: string;
  const ocr = () => ({ languages: ["eng"], cacheDir: path.join(dir, "ocr-cache") });

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "rag-ocr-ingestion-"));
    mixedPdf = path.join(dir, "mixed.pdf");
    await fs.writeFile(mixedPdf, multiPagePdf(["This page has a real text layer with enough words.", ""]));
    await fs.writeFile(path.join(dir, "scan.png"), pngHeader(800, 600));
  });

  after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("OCRs only PDF pages without a usable text layer and keeps their page numbers", async () => {
    const rendered: number[] = [];
    const recognized: number[] = [];
    const result = await readPdf(mixedPdf, {
      ocr: ocr(),
      renderPage: async (pageNumber) => {
        rendered.push(pageNumber);
        return new Uint8Array([1]);
      },
      recognizePage: async (_image, pageNumber) => {
        recognized.push(pageNumber);
        return { text: `Recognized scan of page ${pageNumber}`, confidence: 72 };
      },
    });

    assert.deepEqual(rendered, [2]);
    assert.deepEqual(recognized, [2]);
    assert.equal((result.warnings ?? []).length, 0);
    assert.equal(result.documents.length, 2);
    assert.equal(result.documents[0]?.metadata.pageNumber, undefined, "the loader leaves loc.pageNumber for normalization");
    assert.equal(result.documents[0]?.metadata.ocr, undefined);
    assert.equal(result.documents[1]?.pageContent, "Recognized scan of page 2");
    assert.equal(result.documents[1]?.metadata.ocr, true);
    assert.equal(result.documents[1]?.metadata.ocrConfidence, 72);
    assert.equal(result.documents[1]?.metadata.loc.pageNumber, 2);
  });

  it("does not attribute a render of another PDF page to the requested page", async () => {
    const originalGetScreenshot = PDFParse.prototype.getScreenshot;
    PDFParse.prototype.getScreenshot = (async () => ({
      total: 2,
      pages: [{ data: new Uint8Array([1]), dataUrl: "", pageNumber: 1, width: 1, height: 1, scale: 1 }],
    })) as PDFParse["getScreenshot"];

    try {
      let recognized = 0;
      const result = await readPdf(mixedPdf, {
        ocr: ocr(),
        recognizePage: async () => {
          recognized += 1;
          return { text: "text of the wrong page", confidence: 90 };
        },
      });
      assert.equal(recognized, 0);
      assert.equal(result.documents.length, 1, "only the text-layer page remains");
      assert.deepEqual((result.warnings ?? []).map((warning) => warning.code), ["FILE_OCR_INCOMPLETE"]);
      assert.match((result.warnings ?? [])[0]?.message ?? "", /page 2 could not be rendered/);
    } finally {
      PDFParse.prototype.getScreenshot = originalGetScreenshot;
    }
  });

  it("keeps OCR-disabled PDF behavior unchanged", async () => {
    let recognized = 0;
    const result = await readPdf(mixedPdf, {
      renderPage: async () => {
        recognized += 1;
        return new Uint8Array([1]);
      },
    });
    assert.equal(recognized, 0);
    assert.equal(result.documents.length, 1);
    assert.match(result.documents[0]?.pageContent ?? "", /real text layer/);
  });

  it("reports low-confidence OCR text and still indexes it", async () => {
    const result = await readPdf(mixedPdf, {
      ocr: ocr(),
      renderPage: async () => new Uint8Array([1]),
      recognizePage: async () => ({ text: "uncertain scan text", confidence: 42 }),
    });
    assert.equal(result.documents.length, 2);
    assert.deepEqual((result.warnings ?? []).map((warning) => warning.code), ["FILE_OCR_LOW_CONFIDENCE"]);
  });

  it("turns a page recognition failure into FILE_OCR_INCOMPLETE instead of failing the file", async () => {
    const result = await readPdf(mixedPdf, {
      ocr: ocr(),
      renderPage: async () => new Uint8Array([1]),
      recognizePage: async () => { throw new Error("OCR timed out after 30 seconds."); },
    });
    assert.equal(result.documents.length, 1, "the text-layer page remains");
    assert.deepEqual((result.warnings ?? []).map((warning) => warning.code), ["FILE_OCR_INCOMPLETE"]);
  });

  it("OCRs at most 100 pages of one PDF and warns about the rest", async () => {
    const hugePdf = path.join(dir, "huge.pdf");
    await fs.writeFile(hugePdf, multiPagePdf(Array.from({ length: 101 }, () => "")));
    let recognized = 0;
    const result = await readPdf(hugePdf, {
      ocr: ocr(),
      renderPage: async () => new Uint8Array([1]),
      recognizePage: async () => {
        recognized += 1;
        return { text: `scan ${recognized}`, confidence: 90 };
      },
    });
    assert.equal(recognized, 100);
    assert.equal(result.documents.length, 100);
    assert.deepEqual((result.warnings ?? []).map((warning) => warning.code), ["FILE_OCR_INCOMPLETE"]);
    assert.match((result.warnings ?? [])[0]?.message ?? "", /exceeded the per-file OCR limit of 100/);
  });

  it("reads a PNG as one OCR'd document", async () => {
    const result = await readImage(path.join(dir, "scan.png"), {
      ocr: ocr(),
      recognizeImage: async () => ({ text: "text in the image", confidence: 88 }),
    });
    assert.equal(result.documents.length, 1);
    assert.equal(result.documents[0]?.pageContent, "text in the image");
    assert.equal(result.documents[0]?.metadata.ocr, true);
    assert.equal(result.documents[0]?.metadata.ocrConfidence, 88);
  });

  it("warns instead of failing when image OCR fails", async () => {
    const result = await readImage(path.join(dir, "scan.png"), {
      ocr: ocr(),
      recognizeImage: async () => { throw new Error("engine stopped"); },
    });
    assert.equal(result.documents.length, 0);
    assert.deepEqual((result.warnings ?? []).map((warning) => warning.code), ["FILE_OCR_INCOMPLETE"]);
  });

  it("explains FILE_HAS_NO_TEXT with the OCR switch for an image while OCR is off", async () => {
    const format = fileFormatFor(".png")!;
    const loaded = await loadFileDocuments({ filePath: path.join(dir, "scan.png"), extension: ".png", sourceType: format.sourceType });
    assert.equal(loaded.documents.length, 0);
    assert.deepEqual(loaded.warnings.map((warning) => warning.code), ["FILE_HAS_NO_TEXT"]);
    assert.match(loaded.warnings[0]?.message ?? "", /Turn on OCR in the collection settings/);
  });

  it("keeps OCR provenance on the chunks of the OCR'd page after PDF pages are joined", async () => {
    const joinedPdfDocument = new Document({
      pageContent: "text layer line one\ntext layer line two\nrecognized scanned line\nmore scan",
      metadata: {
        chunking: "text",
        pageStartLines: "1:1,3:2",
        ocrPageInfo: JSON.stringify([{ page: 2, confidence: 72 }]),
      },
    });
    const chunks = await splitDocumentsInProcess([joinedPdfDocument], { chunkSize: 60, chunkOverlap: 0 });
    assert.equal(chunks.length, 2);
    assert.equal(chunks[0]?.metadata.pageNumber, 1);
    assert.equal(chunks[0]?.metadata.ocr, undefined);
    assert.equal(chunks[1]?.metadata.pageNumber, 2);
    assert.equal(chunks[1]?.metadata.ocr, true);
    assert.equal(chunks[1]?.metadata.ocrConfidence, 72);
    assert.equal("pageStartLines" in chunks[1]!.metadata, false);
    assert.equal("ocrPageInfo" in chunks[1]!.metadata, false);
  });

  it("names the cause of the first failed page in FILE_OCR_INCOMPLETE", async () => {
    const result = await readPdf(mixedPdf, {
      ocr: ocr(),
      renderPage: async () => { throw new Error("canvas is not available"); },
      recognizePage: async () => ({ text: "never", confidence: 90 }),
    });
    assert.match((result.warnings ?? [])[0]?.message ?? "", /1 page could not be read or timed out \(first: canvas is not available\)/);
  });

  it("stops OCR of one file at the per-file time limit and reports the pages left out", async () => {
    const longPdf = path.join(dir, "long.pdf");
    await fs.writeFile(longPdf, multiPagePdf(["", "", "", ""]));
    let clock = 0;
    let recognized = 0;
    const result = await readPdf(longPdf, {
      ocr: ocr(),
      now: () => clock,
      renderPage: async () => new Uint8Array([1]),
      recognizePage: async () => {
        recognized += 1;
        // Each page takes 60% of the limit: the third page would start after it.
        clock += OCR_MAX_FILE_MS * 0.6;
        return { text: `scan ${recognized}`, confidence: 90 };
      },
    });
    assert.equal(recognized, 2);
    assert.equal(result.documents.length, 2);
    assert.deepEqual((result.warnings ?? []).map((warning) => warning.code), ["FILE_OCR_INCOMPLETE"]);
    assert.match((result.warnings ?? [])[0]?.message ?? "", /2 pages exceeded the per-file OCR time limit of 15 minutes/);
  });

  it("ends a file's OCR at a page whose render times out and keeps the pages read before it", async () => {
    const stuckPdf = path.join(dir, "stuck.pdf");
    await fs.writeFile(stuckPdf, multiPagePdf(["", "", "", ""]));
    const rendered: number[] = [];
    const result = await readPdf(stuckPdf, {
      ocr: ocr(),
      renderTimeoutMs: 20,
      renderPage: (pageNumber) => {
        rendered.push(pageNumber);
        // Page 2 never finishes rendering; it rejects late, after the timeout, which must not surface.
        if (pageNumber === 2) return new Promise((_resolve, reject) => setTimeout(() => reject(new Error("late")), 60));
        return Promise.resolve(new Uint8Array([1]));
      },
      recognizePage: async (_image, pageNumber) => ({ text: `scan ${pageNumber}`, confidence: 90 }),
    });
    assert.deepEqual(rendered, [1, 2], "no page is rendered after the one that timed out");
    assert.deepEqual(result.documents.map((document) => document.pageContent), ["scan 1"]);
    assert.deepEqual((result.warnings ?? []).map((warning) => warning.code), ["FILE_OCR_INCOMPLETE"]);
    const message = (result.warnings ?? [])[0]?.message ?? "";
    assert.match(message, /first: rendering page 2 took longer than 0 seconds/);
    assert.match(message, /OCR stopped at page 2, so 2 later pages were not read/);
    await new Promise((resolve) => setTimeout(resolve, 80));
  });

  it("renders a real scanned page at the OCR width as a PNG", async () => {
    let image: Uint8Array | undefined;
    await readPdf(mixedPdf, {
      ocr: ocr(),
      recognizePage: async (rendered) => {
        image = rendered;
        return { text: "recognized", confidence: 90 };
      },
    });
    assert.deepEqual(imageDimensions(image!)?.width, OCR_DESIRED_WIDTH);
  });

  it("renders an extremely tall page narrower instead of allocating a huge canvas", async () => {
    const tallPdf = path.join(dir, "tall.pdf");
    await fs.writeFile(tallPdf, multiPagePdf([""], "0 0 10 14400"));
    let image: Uint8Array | undefined;
    await readPdf(tallPdf, {
      ocr: ocr(),
      recognizePage: async (rendered) => {
        image = rendered;
        return { text: "recognized", confidence: 90 };
      },
    });
    const size = imageDimensions(image!);
    assert.ok(size, "a PNG was rendered");
    assert.ok(size.width * size.height <= OCR_MAX_RENDER_PIXELS * 1.01, `${size.width} x ${size.height} stays within the render limit`);
  });

  it("chooses the render width from the page shape", () => {
    assert.equal(ocrRenderWidth(595, 842), OCR_DESIRED_WIDTH, "A4 renders at the OCR width");
    const tall = ocrRenderWidth(10, 14400);
    assert.ok(tall < OCR_DESIRED_WIDTH);
    assert.ok(tall * (tall * 1440) <= OCR_MAX_RENDER_PIXELS);
    assert.throws(() => ocrRenderWidth(0, 842), /no usable size/);
    assert.throws(() => ocrRenderWidth(612, Number.NaN), /no usable size/);
    assert.throws(() => ocrRenderWidth(1, 1e12), /too narrow/);
  });

  it("reads PNG and JPEG sizes from the header and refuses other bytes", () => {
    assert.deepEqual(imageDimensions(pngHeader(1234, 567)), { width: 1234, height: 567 });
    assert.deepEqual(imageDimensions(jpegHeader(640, 480)), { width: 640, height: 480 });
    assert.equal(imageDimensions(Buffer.from([1, 2, 3])), null);
    assert.equal(imageDimensions(Buffer.from("GIF89a....", "latin1")), null);
    assert.equal(imageDimensions(pngHeader(0, 10)), null);
  });

  it("refuses an image that declares too many pixels before OCR decodes it", async () => {
    const bomb = path.join(dir, "bomb.png");
    await fs.writeFile(bomb, pngHeader(60_000, 60_000));
    let recognized = 0;
    const result = await readImage(bomb, {
      ocr: ocr(),
      recognizeImage: async () => {
        recognized += 1;
        return { text: "never", confidence: 90 };
      },
    });
    assert.equal(recognized, 0);
    assert.equal(result.documents.length, 0);
    assert.deepEqual((result.warnings ?? []).map((warning) => warning.code), ["FILE_OCR_INCOMPLETE"]);
    assert.match((result.warnings ?? [])[0]?.message ?? "", /too large for OCR \(60000 x 60000 pixels/);
  });

  it("refuses an image file that is not a PNG or JPEG before OCR", async () => {
    const fake = path.join(dir, "fake.jpg");
    await fs.writeFile(fake, Buffer.from("not an image"));
    let recognized = 0;
    const result = await readImage(fake, {
      ocr: ocr(),
      recognizeImage: async () => {
        recognized += 1;
        return { text: "never", confidence: 90 };
      },
    });
    assert.equal(recognized, 0);
    assert.deepEqual((result.warnings ?? []).map((warning) => warning.code), ["FILE_OCR_INCOMPLETE"]);
  });

  it("emits only FILE_OCR_INCOMPLETE (not also FILE_HAS_NO_TEXT) when image OCR fails through loadFileDocuments", async () => {
    const fake = path.join(dir, "broken.png");
    await fs.writeFile(fake, Buffer.from("not a png"));
    const format = fileFormatFor(".png")!;
    const loaded = await loadFileDocuments({
      filePath: fake,
      extension: ".png",
      sourceType: format.sourceType,
      ocr: ocr(),
    });
    assert.equal(loaded.documents.length, 0);
    assert.deepEqual(loaded.warnings.map((warning) => warning.code), ["FILE_OCR_INCOMPLETE"]);
  });

  it("validates PNG framing and checksums to catch corrupt PNGs before libpng", () => {
    assert.equal(validatePngStructure(jpegHeader(640, 480)), null, "non-PNG bytes are ignored");
    const valid = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAAXNSR0IArs4c6QAAAARzQklUCAgICHwIZIgAAAALSURBVAiZY2AAAgAABQABYlUyiAAAAABJRU5ErkJggg==", "base64");
    assert.equal(validatePngStructure(valid), null);
    assert.match(validatePngStructure(valid.subarray(0, 20)) ?? "", /truncated PNG/);
    assert.match(validatePngStructure(valid.subarray(0, valid.length - 4)) ?? "", /truncated PNG/);
    const corrupt = Buffer.from(valid);
    const idat = corrupt.indexOf("IDAT");
    corrupt[idat + 4]! ^= 1;
    assert.match(validatePngStructure(corrupt) ?? "", /CRC mismatch/);
  });

  it("propagates cancellation from an active OCR page instead of reporting an OCR warning", async () => {
    const controller = new AbortController();
    const loading = readPdf(mixedPdf, {
      ocr: ocr(),
      renderPage: async () => new Uint8Array([1]),
      recognizePage: async (_image, _pageNumber, signal) => new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("Build aborted")), { once: true });
        setTimeout(() => controller.abort(), 0);
      }),
    }, controller.signal);
    await assert.rejects(loading, /Build aborted/);
  });

  it("propagates cancellation from an active image OCR pass instead of reporting an OCR warning", async () => {
    const fake = path.join(dir, "cancelled.png");
    await fs.writeFile(fake, pngHeader(64, 64));
    const controller = new AbortController();
    const loading = readImage(fake, {
      ocr: ocr(),
      recognizeImage: async (_image, signal) => new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("Build aborted")), { once: true });
        setTimeout(() => controller.abort(), 0);
      }),
    }, controller.signal);
    await assert.rejects(loading, /Build aborted/);
  });

  it("does not read or hash an image while OCR is off", async () => {
    // A path that does not exist: reading or hashing it would throw.
    const missing = path.join(dir, "not-there.jpg");
    const loaded = await loadFileDocuments({ filePath: missing, extension: ".jpg", sourceType: "image" });
    assert.equal(loaded.documents.length, 0);
    assert.deepEqual(loaded.warnings.map((warning) => warning.code), ["FILE_HAS_NO_TEXT"]);
    assert.match(loaded.warnings[0]?.message ?? "", /Turn on OCR/);
  });

  it("says whether each file needs OCR, with OCR on and with it off", async () => {
    const textPdf = path.join(dir, "text.pdf");
    // Both pages carry more text than PDF_OCR_TEXT_THRESHOLD_CHARS, so neither is a scan.
    await fs.writeFile(textPdf, multiPagePdf([
      "A page with a long enough text layer to be read as it is.",
      "Another page here, also with a text layer of its own.",
    ]));
    const notes = path.join(dir, "notes.md");
    await fs.writeFile(notes, "# Notes\nTyped text of its own.\n");
    // The engine is hooked so no page is really rendered and no language data is downloaded.
    const hooked = { renderPage: async () => new Uint8Array([1]), recognizePage: async () => ({ text: "recognized", confidence: 90 }) };
    const cases: Array<[filePath: string, expected: unknown, withOcr: boolean]> = [
      // A PDF whose pages all have a text layer never needs OCR.
      [textPdf, { needed: false, reason: "has_text" }, false],
      [textPdf, { needed: false, reason: "has_text" }, true],
      // A PDF with a page without a text layer needs OCR, whether or not this read OCRs it.
      [mixedPdf, { needed: true, reason: "scanned_pages" }, false],
      [mixedPdf, { needed: true, reason: "scanned_pages" }, true],
      // A format OCR does not apply to never needs it.
      [notes, { needed: false, reason: "has_text" }, false],
      [notes, { needed: false, reason: "has_text" }, true],
    ];
    for (const [filePath, expected, withOcr] of cases) {
      const extension = path.extname(filePath);
      const format = fileFormatFor(extension)!;
      // With OCR off the file goes through the pipeline (an image is not read at all there); with it on through
      // the reader itself, so the PDF's OCR stays hooked.
      const result = withOcr && extension === ".pdf"
        ? await readPdf(filePath, { ocr: ocr(), ...hooked })
        : await loadFileDocuments({ filePath, extension, sourceType: format.sourceType, ...(withOcr ? { ocr: ocr() } : {}) });
      assert.deepEqual(result.ocrNeed, expected, `${path.basename(filePath)} with OCR ${withOcr ? "on" : "off"}`);
    }

    // An image needs OCR whatever the setting: with OCR off the pipeline says so from the file type, without
    // reading it; with OCR on the reader says it, even when the OCR of that file produced no text at all.
    const scan = path.join(dir, "scan.png");
    assert.deepEqual(
      (await loadFileDocuments({ filePath: scan, extension: ".png", sourceType: "image" })).ocrNeed,
      { needed: true, reason: "image_file" },
      "OCR off",
    );
    assert.deepEqual(
      (await readImage(scan, { ocr: ocr(), recognizeImage: async () => ({ text: "text in the image", confidence: 88 }) })).ocrNeed,
      { needed: true, reason: "image_file" },
      "OCR on",
    );
    assert.deepEqual(
      (await readImage(scan, { ocr: ocr(), recognizeImage: async () => { throw new Error("engine stopped"); } })).ocrNeed,
      { needed: true, reason: "image_file" },
      "a failed OCR does not make the file searchable",
    );
  });

  it("reports the need of every file of a source, including the one it does not read", async () => {
    const source = path.join(dir, "source-needs");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "notes.md"), "# Notes\nTyped text.\n");
    await fs.writeFile(path.join(source, "photo.png"), pngHeader(800, 600));
    const analysis = await analyzeIndexingSource({ sourcePath: source });
    assert.deepEqual(
      analysis.sourceFiles.map((file) => [path.basename(file.path), file.ocrNeed]),
      [
        ["notes.md", { needed: false, reason: "has_text" }],
        ["photo.png", { needed: true, reason: "image_file" }],
      ],
      "the image is known by its type even though OCR is off and it was not read",
    );
  });

  it("puts the OCR engine and language data in the fingerprint only while OCR is on", () => {
    const off = indexFormatFingerprint();
    const on = indexFormatFingerprint({ ocr: true });
    assert.doesNotMatch(off, /tesseract/);
    assert.ok(on.startsWith(`${off};`));
    assert.match(on, /;tesseract\.js@\d/);
    assert.match(on, /;tesseract\.js-core@\d/);
    assert.match(on, /;tessdata@4\.0\.0_best_int$/);
  });

  it("forwards OCR options through source analysis", async () => {
    const source = path.join(dir, "source");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "note.txt"), "ordinary text");
    const seen: SourceFileToLoad[] = [];
    await analyzeIndexingSource({
      sourcePath: source,
      ocr: ocr(),
      loadFile: async (file) => {
        seen.push(file);
        return {
          documents: [new Document({ pageContent: "ordinary text", metadata: { sourcePath: file.filePath, sourceType: file.sourceType } })],
          warnings: [],
        };
      },
    });
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0]?.ocr, ocr());
  });
});
