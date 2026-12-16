import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { after, before, describe, it } from "node:test";
import { normalizeOcrLanguages } from "../src/ocr/settings.js";
import { ensureOcrLanguageData } from "../src/ocr/tesseract.js";

describe("OCR language settings and data cache", () => {
  let dir: string;
  let originalFetch: typeof fetch;

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "rag-ocr-cache-"));
    originalFetch = globalThis.fetch;
  });

  after(async () => {
    globalThis.fetch = originalFetch;
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("normalizes languages deterministically and validates them", () => {
    assert.deepEqual(normalizeOcrLanguages([" TUR", "eng", "tur", "ENG"]), ["eng", "tur"]);
    assert.deepEqual(normalizeOcrLanguages(null), ["eng"]);
    assert.throws(() => normalizeOcrLanguages(["not-a-language"]), /Unknown OCR language/);
    assert.throws(() => normalizeOcrLanguages(["eng", "tur", "fra", "deu", "spa", "ita"]), /At most 5/);
    // These exist in the large legacy tesseract data, but not in the LSTM-only packages this reader downloads.
    for (const unavailable of ["bra", "kur", "tgl", "osd"]) {
      assert.throws(() => normalizeOcrLanguages([unavailable]), /Unknown OCR language/);
    }
    assert.deepEqual(normalizeOcrLanguages(["bre", "cos", "div", "fao"]), ["bre", "cos", "div", "fao"]);
  });

  it("downloads missing traineddata once, uncompressed, and reuses the cache", async () => {
    const cacheDir = path.join(dir, "cache");
    const data = Buffer.alloc(2048, 7);
    let fetches = 0;
    globalThis.fetch = (async () => {
      fetches += 1;
      return new Response(gzipSync(data), { status: 200 });
    }) as typeof fetch;

    await ensureOcrLanguageData(["eng"], cacheDir);
    assert.equal(fetches, 1);
    assert.deepEqual(await fs.readFile(path.join(cacheDir, "eng.traineddata")), data);

    await ensureOcrLanguageData(["eng"], cacheDir);
    assert.equal(fetches, 1, "the cached file is reused");
  });

  it("deduplicates concurrent downloads of the same language", async () => {
    const cacheDir = path.join(dir, "concurrent");
    const data = Buffer.alloc(2048, 8);
    let fetches = 0;
    globalThis.fetch = (async () => {
      fetches += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return new Response(gzipSync(data), { status: 200 });
    }) as typeof fetch;

    await Promise.all([
      ensureOcrLanguageData(["tur"], cacheDir),
      ensureOcrLanguageData(["tur"], cacheDir),
    ]);
    assert.equal(fetches, 1);
    assert.deepEqual(await fs.readFile(path.join(cacheDir, "tur.traineddata")), data);
  });

  it("turns a failed download into a clear error and writes nothing usable", async () => {
    const cacheDir = path.join(dir, "failed");
    globalThis.fetch = (async () => new Response("no", { status: 503 })) as typeof fetch;
    await assert.rejects(
      ensureOcrLanguageData(["eng"], cacheDir),
      /OCR language data for "eng" could not be downloaded \(HTTP 503\).*internet access/,
    );
    await assert.rejects(fs.stat(path.join(cacheDir, "eng.traineddata")));
  });
});
