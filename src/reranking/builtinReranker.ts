import type { Callbacks } from "@langchain/core/callbacks/manager";
import type { DocumentInterface } from "@langchain/core/documents";
import { BaseDocumentCompressor } from "@langchain/core/retrievers/document_compressors";
import { assertDiskSpaceForBuiltinModel, isModelCached } from "../embeddings/builtin.js";
import { QueueTimeoutError, Semaphore } from "../http/semaphore.js";
import { isTimeoutOrAbortError, OperationAbortError, withTimeoutAndAbort } from "../observability/timeout.js";
import { startModelWorker, transformersProgressCallback, type ModelLoadProgress } from "../workers/modelWorkerClient.js";
import { workerScriptUrl } from "../workers/spawnWorker.js";
import {
  getBuiltinRerankModelSpec,
  RERANK_BATCH_SIZE,
  type BuiltinRerankModelSpec,
  type RerankModelState,
  type RerankSkipReason,
  builtinRerankModelIds, isCatalogRerankModel,
} from "./models.js";

/**
 * Built-in reranking: a cross-encoder (transformers.js, CPU) in a worker thread, one per model, downloaded into the
 * model cache on first use. One request at a time per model (a Semaphore with one slot, tenants take turns); a search
 * never waits for a download or a model load: it comes back in vector order with the reason (see rerankTexts).
 */

export type RerankPayload = { query: string; texts: string[] };

export type LoadedRerankModel = {
  /** One 0-1 relevance score per text (sigmoid of the model's logit), in input order. */
  score(query: string, texts: string[]): Promise<number[]>;
  onStopped?(listener: () => void): void;
  close?(): Promise<void>;
};

export type RerankModelLoader = (
  spec: BuiltinRerankModelSpec,
  cacheDir: string,
  options?: { threads?: number; signal?: AbortSignal; onProgress?: (progress: ModelLoadProgress) => void },
) => Promise<LoadedRerankModel>;

export const loadRerankModelWithTransformers: RerankModelLoader = async (spec, cacheDir, options) => {
  await assertDiskSpaceForBuiltinModel(spec, cacheDir);
  // Imported lazily: the runtime (onnxruntime-node) is only loaded when a built-in model is used.
  const { AutoModelForSequenceClassification, AutoTokenizer, env } = await import("@huggingface/transformers");
  env.cacheDir = cacheDir;
  const progress_callback = transformersProgressCallback(options?.onProgress);
  const tokenizer = await AutoTokenizer.from_pretrained(spec.id, { cache_dir: cacheDir, progress_callback });
  const model = await AutoModelForSequenceClassification.from_pretrained(spec.id, {
    dtype: spec.dtype,
    device: "cpu",
    cache_dir: cacheDir,
    progress_callback,
    ...(options?.threads ? { session_options: { intraOpNumThreads: options.threads } } : {}),
  });
  return {
    async score(query, texts) {
      const scores: number[] = [];
      for (let start = 0; start < texts.length; start += RERANK_BATCH_SIZE) {
        const batch = texts.slice(start, start + RERANK_BATCH_SIZE);
        const inputs = tokenizer(batch.map(() => query), {
          text_pair: batch,
          padding: true,
          truncation: true,
          max_length: spec.maxLength,
        });
        const { logits } = await model(inputs) as { logits: { sigmoid(): { tolist(): number[][] } } };
        scores.push(...logits.sigmoid().tolist().map((row) => row[0]));
      }
      return scores;
    },
  };
};

/** Loads a rerank model in a worker thread (the default). */
export const loadRerankModelInWorker: RerankModelLoader = async (spec, cacheDir, options) => {
  const worker = await startModelWorker<RerankPayload, number[]>(
    workerScriptUrl(import.meta.url, "rerankWorker"),
    { modelId: spec.id, spec, cacheDir, threads: options?.threads },
    `built-in rerank (${spec.id})`,
    { signal: options?.signal, onProgress: options?.onProgress },
  );
  return {
    score: (query, texts) => worker.run({ query, texts }, { priority: "query" }),
    onStopped: (listener) => worker.onStopped(listener),
    close: () => worker.close(),
  };
};

/** A failed load is tried again by the next request after this long, not by every request. */
const LOAD_RETRY_AFTER_MS = 60_000;

type ModelEntry = {
  spec: BuiltinRerankModelSpec;
  cacheDir: string;
  threads?: number;
  state: "loading" | "ready" | "stopped" | "failed";
  /** Whether the files were already in the cache when the load started (loading vs downloading). */
  cachedAtStart: boolean;
  error?: string;
  failedAt?: number;
  loaded?: LoadedRerankModel;
  semaphore: Semaphore;
};

const entries = new Map<string, ModelEntry>();

function entryKey(model: string, cacheDir: string): string {
  return `${cacheDir}|${model}`;
}

/**
 * Starts loading (and on first use downloading) a rerank model in the background unless it is loading, ready or
 * failed less than a minute ago. Never throws: a failure is kept on the entry (rerankModelState shows it).
 */
export function prepareRerankModel(
  model: string,
  cacheDir: string,
  options: { threads?: number; loader?: RerankModelLoader; onProgress?: (progress: ModelLoadProgress) => void } = {},
): void {
  const spec = getBuiltinRerankModelSpec(model);
  if (!spec) return;
  const key = entryKey(model, cacheDir);
  const existing = entries.get(key);
  if (existing && (existing.state === "loading" || existing.state === "ready")) return;
  if (existing?.state === "failed" && Date.now() - (existing.failedAt ?? 0) < LOAD_RETRY_AFTER_MS) return;
  const entry: ModelEntry = {
    spec,
    cacheDir,
    threads: options.threads,
    state: "loading",
    cachedAtStart: isModelCached(spec, cacheDir),
    semaphore: existing?.semaphore ?? new Semaphore(1),
  };
  entries.set(key, entry);
  const loader = options.loader ?? loadRerankModelInWorker;
  loader(spec, cacheDir, { threads: options.threads, onProgress: options.onProgress }).then((loaded) => {
    if (entries.get(key) !== entry) {
      void loaded.close?.();
      return;
    }
    entry.state = "ready";
    entry.loaded = loaded;
    loaded.onStopped?.(() => {
      if (entries.get(key) !== entry) return;
      entry.state = "stopped";
      entry.loaded = undefined;
    });
  }, (error: unknown) => {
    if (entries.get(key) !== entry) return;
    entry.state = "failed";
    entry.failedAt = Date.now();
    entry.error = `Built-in rerank model ${spec.id} could not be loaded: ${error instanceof Error ? error.message : String(error)}`;
    console.error(`[rerank] ${entry.error}`);
  });
}

/** Whether a reranker is on this machine: its files are there (the one that comes with RAGStation), or it was added and is ready. */
export function isRerankModelInstalled(model: string, cacheDir: string): boolean {
  const spec = getBuiltinRerankModelSpec(model);
  if (!spec) return false;
  return isCatalogRerankModel(model) ? isModelCached(spec, cacheDir) : builtinRerankModelIds().includes(model);
}

/** What a rerank model is doing, for a collection that uses it (the model is not started by asking). */
export function rerankModelState(model: string, cacheDir: string): { state: RerankModelState; error?: string } {
  const spec = getBuiltinRerankModelSpec(model);
  if (!spec) return { state: "failed", error: `${model} is not a supported built-in rerank model.` };
  const entry = entries.get(entryKey(model, cacheDir));
  if (entry?.state === "ready") return { state: "ready" };
  if (entry?.state === "loading") return { state: entry.cachedAtStart ? "loading" : "downloading" };
  if (entry?.state === "failed") return { state: "failed", error: entry.error };
  return { state: isModelCached(spec, cacheDir) ? "loading" : "not_downloaded" };
}

export type RerankRuntimeState = { model: string; threads: number | null; state: ModelEntry["state"]; inUse: number; waiting: number };

/** Every rerank model this process has started, for GET /v1/admin/runtime. */
export function rerankRuntimeStates(): RerankRuntimeState[] {
  return [...entries.values()].map((entry) => ({
    model: entry.spec.id,
    threads: entry.threads ?? null,
    state: entry.state,
    inUse: entry.semaphore.inUse,
    waiting: entry.semaphore.waiting,
  }));
}

/** Stops every rerank model (server shutdown, tests); their workers stop with closeModelWorkers. */
export async function closeRerankModels(): Promise<void> {
  const loaded = [...entries.values()].map((entry) => entry.loaded).filter((model): model is LoadedRerankModel => Boolean(model));
  entries.clear();
  await Promise.allSettled(loaded.map((model) => model.close?.()));
}

export type RerankOutcome =
  | { applied: true; scores: number[] }
  | { applied: false; reason: RerankSkipReason; error?: string };

export type RerankRequest = {
  model: string;
  query: string;
  texts: string[];
  cacheDir: string;
  threads?: number;
  /** Bounds the wait for the model (queueTimeoutMs, Settings > Load). */
  queueTimeoutMs: number;
  /** Bounds the scoring itself (stepTimeoutMs). */
  timeoutMs: number;
  /** The client went away: rejects with an abort error (never a fallback). */
  signal?: AbortSignal;
  /** Tenants take turns for the model. */
  fairnessKey?: string;
  loader?: RerankModelLoader;
};

/** Scores texts against a query, or says why it could not (the caller then keeps the vector order). */
export type RerankRunner = (request: RerankRequest) => Promise<RerankOutcome>;

/**
 * Scores `texts` for `query` with a built-in rerank model. A model that is not loaded yet starts loading and the
 * call returns model_loading at once; a full queue returns busy, a slow model timeout, an error failed. Only the
 * client's own abort is thrown.
 */
export const rerankTexts: RerankRunner = async (request) => {
  const spec = getBuiltinRerankModelSpec(request.model);
  if (!spec) return { applied: false, reason: "failed", error: `${request.model} is not a supported built-in rerank model.` };
  prepareRerankModel(request.model, request.cacheDir, { threads: request.threads, loader: request.loader });
  const entry = entries.get(entryKey(request.model, request.cacheDir));
  if (!entry || entry.state !== "ready" || !entry.loaded) {
    return entry?.state === "failed"
      ? { applied: false, reason: "failed", error: entry.error }
      : { applied: false, reason: "model_loading" };
  }
  const loaded = entry.loaded;
  try {
    await entry.semaphore.acquire(request.queueTimeoutMs, { abortSignal: request.signal, fairnessKey: request.fairnessKey });
    let scoring: Promise<number[]>;
    try {
      if (request.signal?.aborted) throw new OperationAbortError("Reranking aborted before it started.");
      scoring = loaded.score(request.query, request.texts);
    } catch (error) {
      entry.semaphore.release();
      throw error;
    }
    // The slot is held until the worker is done, also when this request stops waiting (timeout, abort): the worker
    // cannot be interrupted, so the next request would otherwise start its timer behind this batch.
    scoring.then(() => entry.semaphore.release(), () => entry.semaphore.release());
    const scores = await withTimeoutAndAbort({
      promise: scoring,
      timeoutMs: request.timeoutMs,
      label: "Reranking",
      abortSignal: request.signal,
    });
    if (scores.length !== request.texts.length || scores.some((score) => !Number.isFinite(score))) {
      return { applied: false, reason: "failed", error: `Rerank model ${spec.id} returned ${scores.length} scores for ${request.texts.length} passages.` };
    }
    return { applied: true, scores };
  } catch (error) {
    if (request.signal?.aborted) throw error instanceof Error ? error : new OperationAbortError("Reranking aborted.");
    if (error instanceof QueueTimeoutError) return { applied: false, reason: "busy" };
    if (isTimeoutOrAbortError(error)) return { applied: false, reason: "timeout" };
    return { applied: false, reason: "failed", error: error instanceof Error ? error.message : String(error) };
  }
};

/** Unloads one rerank model and stops its worker (a retrieval model that was removed). */
export async function forgetRerankModel(model: string, cacheDir: string): Promise<void> {
  const key = entryKey(model, cacheDir);
  const entry = entries.get(key);
  entries.delete(key);
  await entry?.loaded?.close?.();
}

/** Forgets every rerank model state (tests). */
export function clearRerankModels(): void {
  entries.clear();
}

/**
 * The built-in reranker as a LangChain document compressor: orders documents by relevance to the query, best first,
 * keeps the best `topN` and writes each score to metadata.relevanceScore (LangChain's rerank convention). Throws when
 * the model cannot score (the RAG path uses rerankTexts and falls back instead).
 */
export class BuiltinReranker extends BaseDocumentCompressor {
  constructor(private readonly fields: {
    model: string;
    cacheDir: string;
    threads?: number;
    topN?: number;
    queueTimeoutMs?: number;
    timeoutMs?: number;
    loader?: RerankModelLoader;
  }) {
    super();
  }

  async compressDocuments(documents: DocumentInterface[], query: string, _callbacks?: Callbacks): Promise<DocumentInterface[]> {
    if (documents.length === 0) return [];
    const { model, cacheDir, threads, loader } = this.fields;
    prepareRerankModel(model, cacheDir, { threads, loader });
    const outcome = await waitForScores(() => rerankTexts({
      model,
      query,
      texts: documents.map((document) => document.pageContent),
      cacheDir,
      threads,
      loader,
      queueTimeoutMs: this.fields.queueTimeoutMs ?? 60_000,
      timeoutMs: this.fields.timeoutMs ?? 120_000,
    }));
    if (!outcome.applied) throw new Error(outcome.error ?? `Reranking was not possible (${outcome.reason}).`);
    return documents
      .map((document, index) => ({ ...document, metadata: { ...document.metadata, relevanceScore: outcome.scores[index] } }))
      .sort((left, right) => right.metadata.relevanceScore - left.metadata.relevanceScore)
      .slice(0, this.fields.topN ?? documents.length);
  }
}

/** Unlike a search, a direct compressor call waits for the model to load (polling the model state). */
async function waitForScores(run: () => Promise<RerankOutcome>): Promise<RerankOutcome> {
  for (;;) {
    const outcome = await run();
    if (outcome.applied || outcome.reason !== "model_loading") return outcome;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
