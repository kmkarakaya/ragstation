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

  it("cover every format the sample collection reads (.htm and .html are one format, so one covers both)", async () => {
    const names = await sampleFiles();
    const covered = new Set(names.map((name) => fileFormatFor(path.extname(name).toLowerCase())!.sourceType));
    for (const format of FILE_FORMATS) {
      // An `ocrOnly` format (an image) has no sample on purpose: the sample collection is created with the
      // defaults, OCR off, and without OCR an image is not read at all — a sample of one would be a file the
      // new user cannot search, only a FILE_HAS_NO_TEXT warning in the first index job.
      if (format.ocrOnly) continue;
      assert.ok(covered.has(format.sourceType), `there is a sample for the ${format.extension} (${format.sourceType}) format`);
    }
  });

  it("every file loads with text and no warnings", async () => {
    for (const name of await sampleFiles()) {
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
});