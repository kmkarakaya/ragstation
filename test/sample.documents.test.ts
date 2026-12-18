import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { checkUploadName } from "../src/documents/collectionFiles.js";
import { FILE_FORMATS, fileFormatFor } from "../src/ingestion/formats.js";
import { loadFileDocuments } from "../src/ingestion/pipeline.js";

// The bundled sample documents (data/sample) are what the "Sample documents" collection copies on a server's
// first start. These tests keep that folder honest: every file must be one an upload would accept, the folder
// must keep covering every format the sample collection can read, and every file must actually be readable.
const SAMPLE_DIR = path.resolve("data/sample");

async function sampleFiles(): Promise<string[]> {
  const entries = await fs.readdir(SAMPLE_DIR);
  return entries.filter((name) => !name.startsWith(".")).sort();
}

/**
 * The samples that can only be read with OCR switched on: a scanned page and an image. Their names say so, which
 * is how this file tells them from the rest: this suite reads every sample the way a collection with OCR off
 * would, and only OCR reads the two below. What they say when OCR is on is checked with the real engine in
 * test/integration/ocr.real.test.ts, which needs the language data and so is not part of `npm test`.
 */
const NEEDS_OCR = /-ocr\.(pdf|png|jpe?g)$/;

describe("the bundled sample documents", () => {
  it("are all indexable: a supported extension and a name an upload would accept", async () => {
    const names = await sampleFiles();
    assert.ok(names.length > 0, "data/sample is not empty");
    for (const name of names) {
      const extension = path.extname(name).toLowerCase();
      assert.ok(fileFormatFor(extension), `${name} has a supported extension`);
      const checked = checkUploadName(name);
      assert.ok(checked.ok, `${name} must pass the upload name check: ${checked.ok ? "accepted" : checked.reason}`);
    }
  });

  it("cover every format the sample collection reads, the image formats included (.htm and .html are one format)", async () => {
    const names = await sampleFiles();
    const covered = new Set(names.map((name) => fileFormatFor(path.extname(name).toLowerCase())!.sourceType));
    for (const format of FILE_FORMATS) {
      assert.ok(covered.has(format.sourceType), `there is a sample for the ${format.extension} (${format.sourceType}) format`);
    }
  });

  it("every file that OCR is not needed for loads with text and no warnings", async () => {
    for (const name of (await sampleFiles()).filter((name) => !NEEDS_OCR.test(name))) {
      const extension = path.extname(name).toLowerCase();
      const format = fileFormatFor(extension)!;
      const { documents, warnings } = await loadFileDocuments({
        filePath: path.join(SAMPLE_DIR, name),
        extension,
        sourceType: format.sourceType,
      });
      assert.ok(documents.length > 0, `${name} gives documents`);
      assert.deepEqual(warnings, [], `${name} has no warnings`);
      for (const document of documents) {
        assert.ok(document.pageContent.trim().length > 0, `${name} has text`);
      }
    }
  });

  it("the samples that need OCR really do need it: nothing of them is searchable while OCR is off", async () => {
    const names = (await sampleFiles()).filter((name) => NEEDS_OCR.test(name));
    assert.ok(names.length > 0, "there is a sample whose name says it needs OCR");
    for (const name of names) {
      const extension = path.extname(name).toLowerCase();
      const format = fileFormatFor(extension)!;
      const { documents, warnings } = await loadFileDocuments({
        filePath: path.join(SAMPLE_DIR, name),
        extension,
        sourceType: format.sourceType,
      });
      assert.equal(documents.length, 0, `${name} gives nothing without OCR`);
      assert.deepEqual(warnings.map((warning) => warning.code), ["FILE_HAS_NO_TEXT"], `${name} says so`);
      assert.match(warnings[0]?.message ?? "", /Turn on OCR/);
    }
  });
});