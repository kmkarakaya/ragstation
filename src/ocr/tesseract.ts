import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import Tesseract from "tesseract.js";
import type { StatFs } from "../embeddings/builtin.js";
import { validatePngStructure } from "./imageSize.js";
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
/** Conservative uncompressed size per language pack (4.0.0_best_int is typically 4-16 MB). */
export const OCR_APPROX_LANGUAGE_MB = 20;
/** Room left on top of OCR language-data downloads, matching built-in retrieval model downloads. */
const OCR_DISK_SPACE_MARGIN_MB = 256;
const MB = 1024 * 1024;
/** Idle timeout before a warm Tesseract worker is terminated to free memory. */
export const OCR_WORKER_IDLE_MS = 60_000;
/** Warm workers are kept per language set, with an LRU cap so concurrent multilingual jobs do not restart WASM per page. */
export const OCR_MAX_WARM_WORKERS = 2;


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
  start(signal?: AbortSignal): Promise<void>;
  recognize(image: Buffer | Uint8Array, timeoutMs?: number, signal?: AbortSignal): Promise<OcrRecognition>;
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
type RecognitionWaiter = {
  resolve: (release: () => void) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
};
const recognitionWaiters: RecognitionWaiter[] = [];

function ocrAbortError(): Error {
  const error = new Error("Build aborted");
  error.name = "AbortError";
  return error;
}

/** A small abortable FIFO semaphore; page timeouts measure recognition, never time spent in this queue. */
function acquireRecognitionSlot(signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) return Promise.reject(ocrAbortError());
  if (activeRecognitions < OCR_MAX_CONCURRENT_RECOGNITIONS) {
    activeRecognitions += 1;
    return Promise.resolve(releaseRecognitionSlot);
  }
  return new Promise((resolve, reject) => {
    const waiter: RecognitionWaiter = { resolve, signal };
    if (signal) {
      waiter.onAbort = () => {
        const index = recognitionWaiters.indexOf(waiter);
        if (index !== -1) recognitionWaiters.splice(index, 1);
        reject(ocrAbortError());
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
    }
    recognitionWaiters.push(waiter);
  });
}

function releaseRecognitionSlot(): void {
  const next = recognitionWaiters.shift();
  if (!next) {
    activeRecognitions -= 1;
    return;
  }
  if (next.signal && next.onAbort) next.signal.removeEventListener("abort", next.onAbort);
  next.resolve(releaseRecognitionSlot);
}


/**
 * Throws before downloading OCR language data when the disk under cacheDir cannot hold the missing packs.
 * Matches built-in retrieval-model downloads: a failing statfs skips the check so it never blocks a setup.
 */
export async function assertDiskSpaceForOcrData(
  missingLanguages: number,
  cacheDir: string,
  statfs: StatFs = fs.statfs,
): Promise<void> {
  if (missingLanguages <= 0) return;
  let dir = path.resolve(cacheDir);
  while (!fsSync.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  let freeMb: number;
  try {
    const stats = await statfs(dir);
    freeMb = Math.floor(Number(BigInt(stats.bavail) * BigInt(stats.bsize) / BigInt(MB)));
  } catch {
    return;
  }
  const neededMb = missingLanguages * OCR_APPROX_LANGUAGE_MB + OCR_DISK_SPACE_MARGIN_MB;
  if (freeMb < neededMb) {
    throw new Error(
      `Not enough free disk space to download OCR language data: about ${neededMb} MB is needed in ${cacheDir}, ${freeMb} MB is free. Free up disk space, then re-index.`,
    );
  }
}

/**
 * Makes sure `<cacheDir>/<lang>.traineddata` exists, uncompressed. tesseract.js itself is run with a local langPath,
 * cacheMethod "readOnly" and gzip false, so a missing file can never make it fall back to a CDN silently.
 */
export async function ensureOcrLanguageData(
  languages: readonly string[],
  cacheDir: string,
  options: { statfs?: StatFs } = {},
): Promise<void> {
  const normalized = normalizeOcrLanguages(languages);
  const missing: string[] = [];
  for (const language of normalized) {
    const target = path.join(cacheDir, `${language}.traineddata`);
    if (!(await hasLanguageData(target))) missing.push(language);
  }
  if (missing.length === 0) return;
  await assertDiskSpaceForOcrData(missing.length, cacheDir, options.statfs);
  await fs.mkdir(cacheDir, { recursive: true });
  await Promise.all(missing.map(async (language) => {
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

type PooledWorker<T> = {
  workerPromise: Promise<T>;
  idleTimer: NodeJS.Timeout | null;
  busy: boolean;
};

/** A small keyed LRU of warm workers. Exported so lifecycle and eviction are tested without the real WASM engine. */
export class WarmWorkerPool<T extends { terminate(): Promise<unknown> }> {
  private readonly entries = new Map<string, PooledWorker<T>>();

  constructor(
    private readonly maxWorkers = OCR_MAX_WARM_WORKERS,
    private readonly idleMs = OCR_WORKER_IDLE_MS,
  ) {}

  async acquire(key: string, create: () => Promise<T>): Promise<{ worker: T; entry: PooledWorker<T> }> {
    let entry = this.entries.get(key);
    if (entry) {
      this.entries.delete(key);
      this.entries.set(key, entry);
      this.clearIdleTimer(entry);
    } else {
      if (this.entries.size >= this.maxWorkers) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) await this.discard(this.entries.get(oldest)!);
      }
      entry = { workerPromise: create(), idleTimer: null, busy: true };
      this.entries.set(key, entry);
    }
    try {
      const worker = await entry.workerPromise;
      entry.busy = true;
      return { worker, entry };
    } catch (error) {
      this.delete(key, entry);
      throw error;
    }
  }

  release(entry: PooledWorker<T>): void {
    entry.busy = false;
    this.clearIdleTimer(entry);
    if (!this.has(entry)) return;
    entry.idleTimer = setTimeout(() => {
      if (!entry.busy) void this.discard(entry);
    }, this.idleMs);
    entry.idleTimer.unref();
  }

  async discard(entry: PooledWorker<T>): Promise<void> {
    entry.busy = false;
    this.clearIdleTimer(entry);
    this.delete(undefined, entry);
    try {
      const worker = await entry.workerPromise;
      await worker.terminate();
    } catch {
      // A failed or already stopped worker is gone either way.
    }
  }

  async close(): Promise<void> {
    await Promise.all([...this.entries.values()].map((entry) => this.discard(entry)));
  }

  get size(): number {
    return this.entries.size;
  }

  private has(entry: PooledWorker<T>): boolean {
    return [...this.entries.values()].includes(entry);
  }

  private delete(key: string | undefined, entry: PooledWorker<T>): void {
    if (key !== undefined) {
      if (this.entries.get(key) === entry) this.entries.delete(key);
      return;
    }
    for (const [candidateKey, candidate] of this.entries) {
      if (candidate === entry) this.entries.delete(candidateKey);
    }
  }

  private clearIdleTimer(entry: PooledWorker<T>): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
}

const workerPool = new WarmWorkerPool<Tesseract.Worker>();

function workerPoolKey(cacheDir: string, languages: readonly string[]): string {
  return `${path.resolve(cacheDir)}\0${languages.join("+")}`;
}

/** Terminates every warm OCR worker held in the pool (for in-process callers, tests and graceful shutdown). */
export async function closeOcrWorkers(): Promise<void> {
  await workerPool.close();
}

async function acquirePooledWorker(cacheDir: string, languages: readonly string[]) {
  return workerPool.acquire(workerPoolKey(cacheDir, languages), async () => {
    await ensureOcrLanguageData(languages, cacheDir);
    try {
      return await Tesseract.createWorker([...languages], Tesseract.OEM.LSTM_ONLY, {
        cachePath: cacheDir,
        langPath: cacheDir,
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
  });
}

class TesseractOcrSession implements OcrSession {
  private closed = false;
  private readonly languages: string[];

  constructor(private readonly options: OcrReadOptions) {
    this.languages = normalizeOcrLanguages(options.languages);
  }

  async start(signal?: AbortSignal): Promise<void> {
    if (this.closed) throw new Error("The OCR session is closed.");
    const releaseSlot = await acquireRecognitionSlot(signal);
    try {
      if (signal?.aborted) throw ocrAbortError();
      const { entry } = await acquirePooledWorker(this.options.cacheDir, this.languages);
      workerPool.release(entry);
    } finally {
      releaseSlot();
    }
  }

  async recognize(image: Buffer | Uint8Array, timeoutMs = OCR_PAGE_TIMEOUT_MS, signal?: AbortSignal): Promise<OcrRecognition> {
    if (this.closed) throw new Error("The OCR session is closed.");
    const input = Buffer.isBuffer(image) ? image : Buffer.from(image.buffer, image.byteOffset, image.byteLength);
    // Reject truncated/structurally-corrupt PNGs before Tesseract/libpng decodes them (avoids noisy stderr).
    const pngError = validatePngStructure(input);
    if (pngError) throw new Error(pngError);
    const timeoutError = new OcrTimeoutError(timeoutMs);
    const abortError = signal ? ocrAbortError() : null;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const releaseSlot = await acquireRecognitionSlot(signal);
    let entry: Awaited<ReturnType<typeof acquirePooledWorker>>["entry"] | null = null;
    try {
      if (signal?.aborted) throw abortError;
      const acquired = await acquirePooledWorker(this.options.cacheDir, this.languages);
      entry = acquired.entry;
      if (signal?.aborted) throw abortError;
      const recognition = acquired.worker.recognize(input, {}, { text: true });
      // When timeout or abort wins the race and discards the worker, the losing promise may reject later.
      recognition.catch(() => undefined);
      const result = await Promise.race([
        recognition,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(timeoutError), timeoutMs);
          if (signal && abortError) {
            onAbort = () => reject(abortError);
            signal.addEventListener("abort", onAbort, { once: true });
          }
        }),
      ]);
      workerPool.release(entry);
      return {
        text: result.data.text ?? "",
        confidence: typeof result.data.confidence === "number" && Number.isFinite(result.data.confidence) ? result.data.confidence : null,
      };
    } catch (error) {
      if (error === timeoutError || error === abortError) {
        // A recognition that never finishes can keep the WASM worker busy. Throw the worker away; the next page
        // starts a fresh one, and the parsing worker itself keeps serving other files.
        if (entry) await workerPool.discard(entry);
      } else if (entry) {
        workerPool.release(entry);
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      releaseSlot();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // The warm worker stays pooled across files until idle timeout or language change.
  }
}

/** One session per file; the underlying Tesseract worker is reused across files with the same language set. */
export function createTesseractOcrSession(options: OcrReadOptions): OcrSession {
  return new TesseractOcrSession(options);
}
