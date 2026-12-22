import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { after, before, describe, it } from "node:test";
import { normalizeOcrLanguages, storedOcrLanguages } from "../src/ocr/settings.js";
import { assertDiskSpaceForOcrData, ensureOcrLanguageData, WarmWorkerPool } from "../src/ocr/tesseract.js";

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
    assert.deepEqual(normalizeOcrLanguages(null), ["eng", "tur"], "a new collection reads English and Turkish");
    assert.deepEqual(storedOcrLanguages(null), ["eng"], "stored data that names none keeps the older default");
    assert.deepEqual(storedOcrLanguages(["tur", "eng"]), ["eng", "tur"]);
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

  it("refuses to download OCR language data when free disk space is too low", async () => {
    const cacheDir = path.join(dir, "low-disk");
    let fetches = 0;
    globalThis.fetch = (async () => {
      fetches += 1;
      return new Response(gzipSync(Buffer.alloc(2048, 1)), { status: 200 });
    }) as typeof fetch;

    const lowDiskStatfs = async () => ({ bavail: 100n, bsize: 1024n * 1024n }); // 100 MB free
    await assert.rejects(
      ensureOcrLanguageData(["eng"], cacheDir, { statfs: lowDiskStatfs }),
      /Not enough free disk space to download OCR language data/,
    );
    assert.equal(fetches, 0, "no network fetch when disk space is insufficient");

    // A failing statfs skips the check instead of blocking downloads.
    await assert.doesNotReject(assertDiskSpaceForOcrData(1, cacheDir, async () => { throw new Error("unsupported"); }));
  });
});

describe("OCR warm worker pool", () => {
  it("reuses workers per language set and evicts the least recently used idle worker", async () => {
    type FakeWorker = { id: string; terminate(): Promise<void> };
    const created: string[] = [];
    const terminated: string[] = [];
    const pool = new WarmWorkerPool<FakeWorker>(2, 60_000);
    const acquire = async (key: string) => {
      const { worker, entry } = await pool.acquire(key, async () => {
        created.push(key);
        return { id: key, terminate: async () => { terminated.push(key); } };
      });
      pool.release(entry);
      return worker;
    };

    const eng = await acquire("eng");
    await acquire("tur");
    assert.equal(await acquire("eng"), eng, "switching languages must not recreate the English worker");
    assert.deepEqual(created, ["eng", "tur"]);

    await acquire("fra");
    assert.deepEqual(terminated, ["tur"], "the least recently used worker is evicted at the cap");
    await pool.close();
    assert.deepEqual(terminated.sort(), ["eng", "fra", "tur"]);
    assert.equal(pool.size, 0);
  });
});
