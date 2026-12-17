import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import Tesseract from "tesseract.js";
import { normalizeOcrLanguages, OCR_LANGUAGE_DATA_VARIANT } from "./settings.js";

/** One page at a time; a page that needs longer is left out instead of stopping every other file behind it. */
export const OCR_PAGE_TIMEOUT_MS = 30_000;
/**
 * Rendering one PDF page for OCR. A render cannot be stopped from outside pdf-parse, so a page that takes longer
 * ends the file's OCR there; destroying the parser at the end of the file cancels the render that is still running.
 */
export const OCR_PAGE_RENDER_TIMEOUT_MS = 30_000;
/** At most this many pages of one PDF are OCR'd (a scan of a whole book must not monopolise the parsing worker). */
export const OCR_MAX_PAGES_PER_FILE = 100;
/** Screenshots wider than this are scaled to it: small enough for CPU OCR, large enough for ordinary document text. */
export const OCR_DESIRED_WIDTH = 1600;
/** Below this mean confidence (0-100) a warning is raised; the text is still indexed. */
export const OCR_LOW_CONFIDENCE = 60;
/** One recognition at a time in this process: OCR is CPU-heavy, so concurrent index jobs queue here instead of saturating the CPU. */
export const OCR_MAX_CONCURRENT_RECOGNITIONS = 1;
/**
 * The largest page render. A page's height follows its shape at OCR_DESIRED_WIDTH, so a very tall or thin page
 * (a PDF can declare one) is rendered narrower instead of allocating a canvas of gigabytes.
 */
export const OCR_MAX_RENDER_PIXELS = 8_000_000;
/** The largest image file OCR decodes (width x height); a small file can declare a huge image. */
export const OCR_MAX_IMAGE_PIXELS = 40_000_000;
/**
 * OCR time of one file. Pages wait in one queue and the parsing worker cannot stop a file it is reading, so a long
 * scan (or a cancelled job) must not hold OCR for hours; the pages after the limit are reported as left out.
 */
export const OCR_MAX_FILE_MS = 15 * 60_000;


export type OcrReadOptions = {
  languages: readonly string[];
  /** Directory of `<lang>.traineddata` files, normally <models>/ocr. Missing data is downloaded there once. */
  cacheDir: string;
};

export type OcrRecognition = {
  text: string;
  /** Mean confidence, 0-100; null when the engine does not report one. */
  confidence: number | null;
};

export type OcrSession = {
  /** Prepares the engine and language data. Startup errors (a failed download, for example) fail the file clearly. */
  start(): Promise<void>;
  recognize(image: Buffer | Uint8Array, timeoutMs?: number): Promise<OcrRecognition>;
  close(): Promise<void>;
};

export class OcrTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`OCR timed out after ${Math.round(timeoutMs / 1000)} seconds.`);
    this.name = "OcrTimeoutError";
  }
}

function languageDataUrl(language: string): string {
  // The same tesseract.js-data package and LSTM-only variant tesseract.js would use, but downloaded explicitly.
  return `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${language}/${OCR_LANGUAGE_DATA_VARIANT}/${language}.traineddata.gz`;
}

async function hasLanguageData(filePath: string): Promise<boolean> {
  try {
    const stats = await fs.stat(filePath);
    return stats.isFile() && stats.size > 1024;
  } catch {
    return false;
  }
}

async function downloadLanguageData(language: string, target: string): Promise<void> {
  const url = languageDataUrl(language);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const compressed = Buffer.from(await response.arrayBuffer());
    const data = gunzipSync(compressed);
    if (data.length <= 1024) throw new Error("the downloaded language data is invalid");
    await fs.writeFile(temporary, data);
    try {
      await fs.rename(temporary, target);
    } catch (error) {
      // Another RAGStation process may have written the same immutable file first.
      if (!(await hasLanguageData(target))) throw error;
      await fs.rm(temporary, { force: true });
    }
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    const detail = error instanceof Error ? error.message : String(error);
    const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
    throw new Error(
      `OCR language data for "${language}" could not be downloaded (${detail}${cause}). Check the server's internet access; the file is downloaded once into the OCR cache.`,
    );
  } finally {
    clearTimeout(timeout);
  }
}

const downloads = new Map<string, Promise<void>>();

let activeRecognitions = 0;
const recognitionWaiters: Array<() => void> = [];

/** A small FIFO semaphore for the recognition itself; page timeouts measure recognition, never time spent in this queue. */
function acquireRecognitionSlot(): Promise<() => void> {
  if (activeRecognitions < OCR_MAX_CONCURRENT_RECOGNITIONS) {
    activeRecognitions += 1;
    return Promise.resolve(releaseRecognitionSlot);
  }
  return new Promise((resolve) => {
    recognitionWaiters.push(() => resolve(releaseRecognitionSlot));
  });
}

function releaseRecognitionSlot(): void {
  const next = recognitionWaiters.shift();
  if (!next) {
    activeRecognitions -= 1;
    return;
  }
  next();
}


/**
 * Makes sure `<cacheDir>/<lang>.traineddata` exists, uncompressed. tesseract.js itself is run with a local langPath,
 * cacheMethod "readOnly" and gzip false, so a missing file can never make it fall back to a CDN silently.
 */
export async function ensureOcrLanguageData(languages: readonly string[], cacheDir: string): Promise<void> {
  const normalized = normalizeOcrLanguages(languages);
  await fs.mkdir(cacheDir, { recursive: true });
  await Promise.all(normalized.map(async (language) => {
    const target = path.join(cacheDir, `${language}.traineddata`);
    if (await hasLanguageData(target)) return;
    const key = `${cacheDir}:${language}`;
    let download = downloads.get(key);
    if (!download) {
      download = downloadLanguageData(language, target).finally(() => downloads.delete(key));
      downloads.set(key, download);
    }
    await download;
    if (!(await hasLanguageData(target))) {
      throw new Error(`OCR language data for "${language}" is missing or invalid in the OCR cache.`);
    }
  }));
}

class TesseractOcrSession implements OcrSession {
  private workerPromise: Promise<Tesseract.Worker> | null = null;
  private closed = false;
  private readonly languages: string[];

  constructor(private readonly options: OcrReadOptions) {
    this.languages = normalizeOcrLanguages(options.languages);
  }

  async start(): Promise<void> {
    await this.worker();
  }

  private async worker(): Promise<Tesseract.Worker> {
    if (this.closed) throw new Error("The OCR session is closed.");
    this.workerPromise ??= (async () => {
      await ensureOcrLanguageData(this.languages, this.options.cacheDir);
      try {
        return await Tesseract.createWorker(this.languages, Tesseract.OEM.LSTM_ONLY, {
          cachePath: this.options.cacheDir,
          langPath: this.options.cacheDir,
          cacheMethod: "readOnly",
          gzip: false,
          legacyCore: false,
          legacyLang: false,
          // tesseract.js both rejects a job and rethrows its error from the worker message handler when no
          // errorHandler is set. The promise rejection already reaches the reader; the second throw must not
          // kill the parsing worker because one image could not be decoded.
          errorHandler: () => undefined,
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`OCR could not start (${detail}).`);
      }
    })().catch((error: unknown) => {
      this.workerPromise = null;
      throw error;
    });
    return this.workerPromise;
  }

  async recognize(image: Buffer | Uint8Array, timeoutMs = OCR_PAGE_TIMEOUT_MS): Promise<OcrRecognition> {
    const worker = await this.worker();
    const input = Buffer.isBuffer(image) ? image : Buffer.from(image.buffer, image.byteOffset, image.byteLength);
    const timeoutError = new OcrTimeoutError(timeoutMs);
    let timer: NodeJS.Timeout | undefined;
    const releaseSlot = await acquireRecognitionSlot();
    try {
      const result = await Promise.race([
        worker.recognize(input, {}, { text: true }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(timeoutError), timeoutMs);
        }),
      ]);
      return {
        text: result.data.text ?? "",
        confidence: typeof result.data.confidence === "number" && Number.isFinite(result.data.confidence) ? result.data.confidence : null,
      };
    } catch (error) {
      if (error === timeoutError) {
        // A recognition that never finishes can keep the WASM worker busy. Throw the worker away; the next page
        // starts a fresh one, and the parsing worker itself keeps serving other files.
        await this.restart();
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      releaseSlot();
    }
  }

  private async restart(): Promise<void> {
    const workerPromise = this.workerPromise;
    this.workerPromise = null;
    if (!workerPromise) return;
    try {
      const worker = await workerPromise;
      await worker.terminate();
    } catch {
      // The worker may already have failed; a fresh one is created for the next recognition.
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.restart();
  }
}

/** One session per file: pages of that file reuse the loaded language data, and no worker outlives the file read. */
export function createTesseractOcrSession(options: OcrReadOptions): OcrSession {
  return new TesseractOcrSession(options);
}
