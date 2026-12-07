import fs from "node:fs";
import path from "node:path";
import { Embeddings } from "@langchain/core/embeddings";
import { BUILTIN_EMBEDDING_BATCH_SIZE, getBuiltinEmbeddingModelSpec, type BuiltinEmbeddingModelSpec } from "./models.js";
import { closeBuiltinWorkers, loadBuiltinModelInWorker } from "./builtinWorkerHost.js";
import { transformersProgressCallback, type ModelLoadProgress } from "../workers/modelWorkerClient.js";
import {
  abortError as schedulerAbortError,
  clearEmbeddingSchedulers,
  EmbeddingScheduler,
  getEmbeddingScheduler,
  type DocumentRequestOptions,
  type EmbeddingSchedulerStatus,
} from "./scheduler.js";

/**
 * In-process embeddings (transformers.js on CPU). The model is downloaded into cacheDir on first use and
 * reused afterwards. LangChain's HuggingFaceTransformersEmbeddings is not used: it is pinned to
 * transformers.js v3 (EmbeddingGemma 2 needs v4), ignores batchSize and has no query/document prefixes.
 *
 * By default the model runs in a worker thread (builtinWorkerHost.ts), so inference never blocks the HTTP server.
 */

/** Query embeddings (searches) go before queued document batches (indexing). */
export type EmbedPriority = "query" | "document";

/** Why an embedding request cannot start right away. */
export type EmbeddingWaitReason = "indexing" | "other_requests" | "model_loading";

export type EmbedOptions = {
  priority?: EmbedPriority;
  /** Called when the model starts on this request. */
  onStart?: () => void;
};

export type LoadedBuiltinModel = {
  /** Returns one vector per input text. */
  embed(texts: string[], options?: EmbedOptions): Promise<number[][]>;
  /** Called when the model can no longer be used (its worker stopped), so the next request loads it again. */
  onStopped?(listener: () => void): void;
  close?(): Promise<void>;
};

/** Stage callbacks for one query embedding (see BuiltinEmbeddings.embedQuery). */
export type QueryEmbeddingHooks = {
  onWaiting?: (reason: EmbeddingWaitReason) => void;
  onStart?: () => void;
  /** The caller gave up: the query leaves the queue and is never embedded. */
  signal?: AbortSignal;
  /** Wait budget in the model's queue (queueTimeoutMs (Settings > Load)); see QueryRequestOptions.queueTimeout. */
  queueTimeout?: { startedAt: number; timeoutMs: number };
};

/** Waits for `promise`, but rejects with an AbortError as soon as `signal` aborts (the promise itself goes on). */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(schedulerAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(schedulerAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

/** Settings for one model load. */
export type BuiltinModelLoadOptions = {
  /** onnxruntime intra-op threads (embedding.builtinThreads); unset = onnxruntime decides (all cores). */
  threads?: number;
  /** Aborts a load that is still running (the worker is stopped); used to cancel a model download. */
  signal?: AbortSignal;
  /** Download progress of one file while the model loads. */
  onProgress?: (progress: ModelLoadProgress) => void;
};

export type BuiltinModelLoader = (
  spec: BuiltinEmbeddingModelSpec,
  cacheDir: string,
  options?: BuiltinModelLoadOptions,
) => Promise<LoadedBuiltinModel>;

/** Thrown when a built-in model cannot be downloaded or loaded (offline, disk full, corrupted cache...). */
export class BuiltinModelLoadError extends Error {
  constructor(message: string, readonly model: string) {
    super(message);
    this.name = "BuiltinModelLoadError";
  }
}

/** Room left on top of the download itself (temporary files, the runtime's own files). */
const DISK_SPACE_MARGIN_MB = 256;
const MB = 1024 * 1024;

export type StatFs = (dir: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;

/**
 * Throws before a download starts when the disk under cacheDir cannot hold the model. transformers.js crashes
 * the whole process when a cache write fails (unhandled stream error), so a full disk must be caught here.
 * A failing statfs skips the check: the check itself must never block a setup.
 */
export async function assertDiskSpaceForBuiltinModel(
  spec: DownloadableModelSpec,
  cacheDir: string,
  statfs: StatFs = fs.promises.statfs,
): Promise<void> {
  if (isModelCached(spec, cacheDir)) return;
  // On the first start cacheDir may not exist yet: measure the nearest folder that does.
  let dir = path.resolve(cacheDir);
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  let freeMb: number;
  try {
    const stats = await statfs(dir);
    freeMb = Math.floor(Number(BigInt(stats.bavail) * BigInt(stats.bsize) / BigInt(MB)));
  } catch {
    return;
  }
  const neededMb = spec.approxDownloadMb + DISK_SPACE_MARGIN_MB;
  if (freeMb < neededMb) {
    throw new Error(
      `Not enough free disk space to download it: about ${neededMb} MB is needed in ${cacheDir}, ${freeMb} MB is free. Free up disk space, then re-index.`,
    );
  }
}

export const loadBuiltinModelWithTransformers: BuiltinModelLoader = async (spec, cacheDir, loadOptions) => {
  await assertDiskSpaceForBuiltinModel(spec, cacheDir);
  // Imported lazily: the runtime (onnxruntime-node) is only loaded when a built-in model is used.
  const { AutoConfig, AutoModel, AutoTokenizer, env, pipeline } = await import("@huggingface/transformers");
  env.cacheDir = cacheDir;
  const progress_callback = transformersProgressCallback(loadOptions?.onProgress);

  if (spec.pooling !== "model") {
    // A model an admin added: a plain encoder, pooled and normalized by the feature-extraction pipeline.
    const extractor = await pipeline("feature-extraction", spec.id, {
      dtype: spec.dtype,
      device: "cpu",
      cache_dir: cacheDir,
      progress_callback,
      // Large models keep their weights in onnx/*.onnx_data next to the graph.
      ...(spec.requiredFiles.some((file) => file.endsWith("_data")) ? { use_external_data_format: true } : {}),
      ...(loadOptions?.threads ? { session_options: { intraOpNumThreads: loadOptions.threads } } : {}),
    });
    const pooling = spec.pooling;
    return {
      async embed(texts) {
        const output = await extractor(texts, { pooling, normalize: true });
        return output.tolist() as number[][];
      },
    };
  }

  const config = await AutoConfig.from_pretrained(spec.id, { cache_dir: cacheDir, progress_callback }) as unknown as Record<string, unknown>;
  // The repository also ships vision and audio encoders; dropping their configs loads only the text model.
  config.vision_config = null;
  config.audio_config = null;

  const tokenizer = await AutoTokenizer.from_pretrained(spec.id, { cache_dir: cacheDir, progress_callback });
  const model = await AutoModel.from_pretrained(spec.id, {
    config: config as never,
    // Always explicit: without a dtype, transformers.js loads full precision on CPU (~1.1 GB).
    dtype: spec.dtype,
    device: "cpu",
    cache_dir: cacheDir,
    progress_callback,
    // onnxruntime uses every core unless told otherwise, which oversubscribes the CPU next to the HTTP thread, the
    // parsing worker and Chroma; a smaller pool keeps a search's latency steadier under load.
    ...(loadOptions?.threads ? { session_options: { intraOpNumThreads: loadOptions.threads } } : {}),
  });

  return {
    async embed(texts) {
      const inputs = tokenizer(texts, { padding: true, truncation: true });
      const output = await model(inputs) as { sentence_embedding?: { tolist(): number[][] } };
      if (!output.sentence_embedding) {
        throw new Error(`Model ${spec.id} did not return a sentence_embedding output.`);
      }
      return output.sentence_embedding.tolist();
    },
  };
};

/** Scales a vector to unit length, so distances do not depend on how the model scaled its output. */
export function normalizeVector(vector: number[]): number[] {
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  return norm > 0 ? vector.map((value) => value / norm) : vector;
}

/** One load per model and cache folder; concurrent requests wait for the same download. */
const loadedModels = new Map<string, Promise<LoadedBuiltinModel>>();

type ModelState = { model: string; cacheDir: string; threads?: number; state: "loading" | "ready" | "stopped"; loaded?: LoadedBuiltinModel };
/** What each model is doing, for GET /v1/admin/runtime (the same objects loadOnce uses, no copy). */
const modelStates = new Map<string, ModelState>();

const BUILTIN_SCHEDULER_PREFIX = "builtin|";

/** Forgets loaded models and stops their workers (tests). */
export function clearLoadedBuiltinModels(): void {
  loadedModels.clear();
  modelStates.clear();
  clearEmbeddingSchedulers(BUILTIN_SCHEDULER_PREFIX);
  void closeBuiltinWorkers();
}

/** Stops every built-in model worker (server shutdown). Requests still waiting are rejected. */
export async function closeBuiltinModels(): Promise<void> {
  loadedModels.clear();
  modelStates.clear();
  clearEmbeddingSchedulers(BUILTIN_SCHEDULER_PREFIX, new Error("The built-in embedding model was stopped (the server is shutting down)."));
  await closeBuiltinWorkers();
}

export type BuiltinModelRuntimeState = {
  model: string;
  /** onnxruntime intra-op threads the model was started with; null when onnxruntime picked (all cores). */
  threads: number | null;
  state: "loading" | "ready" | "stopped";
  busyWith: EmbedPriority | null;
  queued: { query: number; document: number };
  /** Jobs with document batches waiting for this model. */
  waitingJobs: number;
};

function builtinSchedulerKey(spec: BuiltinEmbeddingModelSpec, cacheDir: string): string {
  return `${BUILTIN_SCHEDULER_PREFIX}${cacheDir}|${spec.id}`;
}

/** The scheduler of every built-in model, by model state key (`cacheDir|model`). */
const builtinSchedulers = new Map<string, EmbeddingScheduler>();

/** Every built-in model this process has started, with its queue (the model's scheduler). */
export function builtinModelRuntimeStates(): BuiltinModelRuntimeState[] {
  return [...modelStates.entries()].map(([key, entry]) => {
    const status: EmbeddingSchedulerStatus | undefined = builtinSchedulers.get(key)?.status();
    return {
      model: entry.model,
      threads: entry.threads ?? null,
      state: entry.state,
      busyWith: status?.busyWith ?? null,
      queued: status?.queued ?? { query: 0, document: 0 },
      waitingJobs: status?.waitingJobs ?? 0,
    };
  });
}

/** Unloads one model and stops its worker (a retrieval model that was removed). */
export async function forgetBuiltinModel(model: string, cacheDir: string): Promise<void> {
  const key = `${cacheDir}|${model}`;
  const pending = loadedModels.get(key);
  loadedModels.delete(key);
  modelStates.delete(key);
  clearEmbeddingSchedulers(`${BUILTIN_SCHEDULER_PREFIX}${cacheDir}|${model}`);
  if (pending) await pending.then((loaded) => loaded.close?.(), () => undefined);
}

function isModelReady(spec: BuiltinEmbeddingModelSpec, cacheDir: string): boolean {
  return modelStates.get(`${cacheDir}|${spec.id}`)?.state === "ready";
}

function loadOnce(spec: BuiltinEmbeddingModelSpec, cacheDir: string, loader: BuiltinModelLoader, loadOptions?: BuiltinModelLoadOptions): Promise<LoadedBuiltinModel> {
  const key = `${cacheDir}|${spec.id}`;
  let pending = loadedModels.get(key);
  if (!pending) {
    const entry: ModelState = { model: spec.id, cacheDir, threads: loadOptions?.threads, state: "loading" };
    modelStates.set(key, entry);
    pending = loader(spec, cacheDir, loadOptions).then((model) => {
      entry.state = "ready";
      entry.loaded = model;
      return model;
    }, (error: unknown) => {
      loadedModels.delete(key); // allow a retry after a failed download
      if (modelStates.get(key) === entry) modelStates.delete(key);
      const message = error instanceof Error ? error.message : String(error);
      throw new BuiltinModelLoadError(`Built-in embedding model ${spec.id} could not be loaded: ${message}`, spec.id);
    });
    loadedModels.set(key, pending);
    // A model whose worker stopped (crash, out of memory) is loaded again by the next request.
    const loaded = pending;
    loaded.then((model) => model.onStopped?.(() => {
      if (loadedModels.get(key) === loaded) loadedModels.delete(key);
      entry.state = "stopped";
      entry.loaded = undefined;
    }), () => undefined);
  }
  return pending;
}

/**
 * Downloads a built-in model (what is in the cache already is not downloaded again) and loads it once, which shows that it
 * works. It stays loaded for its first use; a load that another request started already is waited for.
 */
export async function prepareBuiltinModel(
  model: string,
  cacheDir: string,
  options: BuiltinModelLoadOptions & { loader?: BuiltinModelLoader } = {},
): Promise<void> {
  const spec = getBuiltinEmbeddingModelSpec(model);
  if (!spec) throw new BuiltinModelLoadError(`${model} is not a supported built-in embedding model.`, model);
  const { loader = loadBuiltinModelInWorker, ...loadOptions } = options;
  await loadOnce(spec, cacheDir, loader, loadOptions);
}

/** What the download checks need to know about a retrieval model (embedding or rerank). */
export type DownloadableModelSpec = { id: string; requiredFiles: string[]; approxDownloadMb: number };

/** True when every file the model needs is already in the cache, so no download will happen. */
export function isModelCached(spec: Pick<DownloadableModelSpec, "id" | "requiredFiles">, cacheDir: string): boolean {
  const modelDir = path.join(cacheDir, ...spec.id.split("/"));
  return spec.requiredFiles.every((file) => fs.existsSync(path.join(modelDir, file)));
}

/** True when every file the built-in embedding model needs is already in the cache. */
export function isBuiltinModelCached(model: string, cacheDir: string): boolean {
  const spec = getBuiltinEmbeddingModelSpec(model);
  return spec ? isModelCached(spec, cacheDir) : false;
}

export class BuiltinEmbeddings extends Embeddings {
  private readonly spec: BuiltinEmbeddingModelSpec;
  private readonly cacheDir: string;
  private readonly loader: BuiltinModelLoader;
  private readonly batchSize: number;
  private readonly loadOptions: BuiltinModelLoadOptions;

  constructor(fields: { model: string; cacheDir: string; loader?: BuiltinModelLoader; batchSize?: number; threads?: number }) {
    super({});
    const spec = getBuiltinEmbeddingModelSpec(fields.model);
    if (!spec) {
      throw new BuiltinModelLoadError(`${fields.model} is not a supported built-in embedding model.`, fields.model);
    }
    this.spec = spec;
    this.cacheDir = fields.cacheDir;
    this.loader = fields.loader ?? loadBuiltinModelInWorker;
    this.loadOptions = { threads: fields.threads };
    // Small sequential batches keep memory bounded (padding grows with the longest text in a batch) and keep a
    // search waiting at most for one short batch while a collection is being indexed.
    this.batchSize = fields.batchSize ?? BUILTIN_EMBEDDING_BATCH_SIZE;
  }

  /**
   * The model's scheduler (one per model and cache folder, shared by every collection): one call at a time, since
   * the model runs in one worker thread. Queries go first and are merged; document batches take turns by job.
   */
  private scheduler(): EmbeddingScheduler {
    const { spec, cacheDir, loader, loadOptions } = this;
    const stateKey = `${cacheDir}|${spec.id}`;
    const scheduler = getEmbeddingScheduler(
      builtinSchedulerKey(spec, cacheDir),
      { provider: "builtin", model: spec.id, serviceId: null },
      () => new EmbeddingScheduler(async (texts, kind) => {
        const model = await loadOnce(spec, cacheDir, loader, loadOptions);
        // Documents arrive with their prompt (embedDocumentBatch adds it, with a title when there is one).
        const prefix = kind === "query" ? spec.queryPrefix : "";
        const vectors = await model.embed(texts.map((text) => `${prefix}${text}`), { priority: kind });
        return vectors.map(normalizeVector);
      }, { exclusive: true }),
    );
    builtinSchedulers.set(stateKey, scheduler);
    return scheduler;
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    const vectors: number[][] = [];
    for (let start = 0; start < texts.length; start += this.batchSize) {
      vectors.push(...await this.embedDocumentBatch(texts.slice(start, start + this.batchSize)));
    }
    return vectors;
  }

  /** One document batch, queued by job (round-robin between jobs); `signal` takes it out of the queue. */
  async embedDocumentBatch(texts: string[], options: DocumentRequestOptions = {}): Promise<number[][]> {
    return this.embedTitledDocumentBatch(texts.map((text) => ({ text })), options);
  }

  /**
   * One document batch with titles: the model's document prompt carries each title (EmbeddingGemma:
   * "title: <title> | text: <text>", "title: none" without one).
   */
  async embedTitledDocumentBatch(documents: EmbeddingDocument[], options: DocumentRequestOptions = {}): Promise<number[][]> {
    // A cancelled job stops waiting for a first load or download at once (the load itself goes on for others).
    await abortable(loadOnce(this.spec, this.cacheDir, this.loader, this.loadOptions), options.signal);
    return this.scheduler().embedDocuments(documents.map((document) => builtinDocumentInput(this.spec, document)), options);
  }

  /**
   * `hooks` (optional, used by retrieve/query to report their stage) say when the request has to wait (for the
   * model to load, for an indexing batch, for other searches) and when the model starts on it; `hooks.signal`
   * takes the query out of the queue.
   */
  async embedQuery(text: string, hooks: QueryEmbeddingHooks = {}): Promise<number[]> {
    let queueTimeout = hooks.queueTimeout;
    if (!isModelReady(this.spec, this.cacheDir)) {
      hooks.onWaiting?.("model_loading");
      // The first load (or download) does not count against the queue budget: the budget restarts once it is done.
      const loadStartedAt = Date.now();
      await abortable(loadOnce(this.spec, this.cacheDir, this.loader, this.loadOptions), hooks.signal);
      if (queueTimeout) queueTimeout = { ...queueTimeout, startedAt: queueTimeout.startedAt + (Date.now() - loadStartedAt) };
    }
    return this.scheduler().embedQuery(text, {
      signal: hooks.signal,
      onWaiting: hooks.onWaiting,
      onStart: hooks.onStart,
      queueTimeout,
    });
  }
}

/** A text to embed as a document, with the title it is about (a file name and section) when there is one. */
export type EmbeddingDocument = { text: string; title?: string };

/** The model's document prompt with the title in its title slot (when the prompt has one), then the text. */
export function builtinDocumentInput(spec: Pick<BuiltinEmbeddingModelSpec, "documentPrefix">, document: EmbeddingDocument): string {
  // A "|" or a line break in a title would end the title slot early.
  const title = document.title?.replace(/[|\s]+/g, " ").trim();
  if (spec.documentPrefix.includes("title: none")) {
    const prefix = title ? spec.documentPrefix.replace("title: none", `title: ${title}`) : spec.documentPrefix;
    return `${prefix}${document.text}`;
  }
  // A prompt without a title slot (models an admin added): the title is the first line, as for external services.
  return `${spec.documentPrefix}${title ? `${title}\n\n` : ""}${document.text}`;
}
