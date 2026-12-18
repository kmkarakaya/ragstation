import { Embeddings } from "@langchain/core/embeddings";
import type { FetchLike } from "../providers/openaiCompatible.js";
import type { QueryEmbeddingHooks } from "./builtin.js";
import { abortError, type DocumentRequestOptions, type EmbeddingScheduler, type EmbedKind } from "./scheduler.js";
import { QueryEmbeddingCache, type QueryEmbeddingCacheStats } from "./queryCache.js";

/**
 * Embeddings from any OpenAI-compatible `/v1/embeddings` API (Ollama, LM Studio, vLLM, OpenAI...). Every call
 * goes through the target's EmbeddingScheduler (queries first and merged, document batches round-robin by job),
 * and every HTTP request carries an abort signal, so a search whose client gave up is never sent, or is cancelled
 * when every search in its merged call gave up.
 *
 * Not LangChain's OpenAIEmbeddings: it cannot take an abort signal per call.
 */

/** Error for a non-2xx answer; `status` makes classifyProviderError report it as the provider's own error. */
export class EmbeddingHttpError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterMs: number | null = null) {
    super(message);
    this.name = "EmbeddingHttpError";
  }
}

/** Longest Retry-After the client waits for before a retry; a longer one fails at once instead of holding the queue. */
export const MAX_RETRY_AFTER_MS = 10_000;

/** Retry-After as milliseconds (delta-seconds or an HTTP date); null when absent or unreadable. */
export function parseRetryAfterMs(value: string | null | undefined, now: number = Date.now()): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

export type OpenAICompatibleEmbeddingsFields = {
  model: string;
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  batchSize: number;
  scheduler: EmbeddingScheduler;
  fetch?: FetchLike;
};

/** One request to POST {baseUrl}/embeddings; vectors come back in input order. */
export async function postEmbeddings(input: {
  baseUrl: string;
  apiKey: string;
  model: string;
  texts: string[];
  timeoutMs: number;
  signal?: AbortSignal;
  fetch?: FetchLike;
}): Promise<number[][]> {
  const fetchImpl = input.fetch ?? fetch;
  const signals = [AbortSignal.timeout(input.timeoutMs), ...(input.signal ? [input.signal] : [])];
  const response = await fetchImpl(`${input.baseUrl.replace(/\/+$/, "")}/embeddings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${input.apiKey}`,
    },
    // float, not base64: some local servers do not support base64.
    body: JSON.stringify({ model: input.model, input: input.texts, encoding_format: "float" }),
    // Redirects are not followed (as in the GET /models checks): document text and the key only go to the URL
    // the admin entered; a redirect fails as an HTTP error instead.
    redirect: "manual",
    signal: AbortSignal.any(signals),
  });
  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try {
      const body = await response.json() as { error?: { message?: unknown } | string; message?: unknown };
      const detail = typeof body?.error === "string" ? body.error : body?.error?.message ?? body?.message;
      if (typeof detail === "string" && detail.trim()) message = detail.trim();
    } catch {
      // Not JSON: keep the status.
    }
    throw new EmbeddingHttpError(message, response.status, parseRetryAfterMs(response.headers?.get?.("retry-after")));
  }
  const body = await response.json() as { data?: Array<{ index?: number; embedding?: unknown }> };
  if (!Array.isArray(body?.data)) throw new Error("The embedding service returned no data array.");
  const vectors: number[][] = new Array(input.texts.length);
  body.data.forEach((item, position) => {
    const index = typeof item.index === "number" ? item.index : position;
    if (Array.isArray(item.embedding)) vectors[index] = item.embedding as number[];
  });
  // A plain loop: some() skips the holes of a sparse array, so a missing vector would go unnoticed.
  let missing = vectors.length !== input.texts.length;
  for (let index = 0; index < input.texts.length && !missing; index += 1) missing = !vectors[index];
  if (missing) {
    throw new Error(`The embedding service returned ${body.data.length} vectors for ${input.texts.length} texts.`);
  }
  return vectors;
}

function isRetryable(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (error instanceof EmbeddingHttpError) {
    if (error.retryAfterMs !== null && error.retryAfterMs > MAX_RETRY_AFTER_MS) return false;
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) return false;
  return true; // network errors
}

/** Retries after a failed call: a search gets one (a person is waiting for it), a document batch of a job two. */
export const EMBEDDING_RETRIES: Record<EmbedKind, number> = { query: 1, document: 2 };

/** Wait before retry number `attempt` (1-based): the service's Retry-After, else 0.5 s, 1 s, … plus up to 250 ms jitter. */
export function retryDelayMs(error: unknown, attempt: number, random: () => number = Math.random): number {
  if (error instanceof EmbeddingHttpError && error.retryAfterMs !== null) return Math.min(error.retryAfterMs, MAX_RETRY_AFTER_MS);
  return 500 * 2 ** (attempt - 1) + Math.floor(random() * 250);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const aborted = () => (signal.reason instanceof Error ? signal.reason : new Error("The request was aborted."));
    if (signal.aborted) {
      reject(aborted());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(aborted());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * The scheduler's backend for one service + model. Overload (408, 429), server (5xx) and network errors are retried
 * (EMBEDDING_RETRIES times) after retryDelayMs; a Retry-After over 10 s fails at once. Nothing is retried after an
 * abort or a timeout.
 */
export function createOpenAICompatibleBackend(
  fields: Omit<OpenAICompatibleEmbeddingsFields, "scheduler" | "batchSize"> & {
    /** Tests: replaces the wait between attempts. */
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  },
) {
  const wait = fields.sleep ?? sleep;
  return async (texts: string[], kind: EmbedKind, signal: AbortSignal): Promise<number[][]> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await postEmbeddings({ ...fields, texts, signal });
      } catch (error) {
        if (attempt >= EMBEDDING_RETRIES[kind] || !isRetryable(error, signal)) throw error;
        await wait(retryDelayMs(error, attempt + 1), signal);
      }
    }
  };
}

export class OpenAICompatibleEmbeddings extends Embeddings {
  readonly model: string;
  private readonly batchSize: number;
  private readonly scheduler: EmbeddingScheduler;
  private readonly queryCache = new QueryEmbeddingCache();

  constructor(fields: OpenAICompatibleEmbeddingsFields) {
    super({});
    this.model = fields.model;
    this.batchSize = fields.batchSize;
    this.scheduler = fields.scheduler;
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    const vectors: number[][] = [];
    for (let start = 0; start < texts.length; start += this.batchSize) {
      vectors.push(...await this.embedDocumentBatch(texts.slice(start, start + this.batchSize)));
    }
    return vectors;
  }

  /** Document calls the service takes at once (its maxParallelRequests, read live: an edit applies at once). */
  get maxDocumentCalls(): number {
    return this.scheduler.maxDocumentCalls;
  }

  /** One document batch, queued by job (round-robin between jobs); `signal` takes it out of the queue. */
  embedDocumentBatch(texts: string[], options: DocumentRequestOptions = {}): Promise<number[][]> {
    return this.scheduler.embedDocuments(texts, options);
  }

  /** One document batch with titles: a model without a title field gets the title as the text's first line. */
  embedTitledDocumentBatch(documents: Array<{ text: string; title?: string }>, options: DocumentRequestOptions = {}): Promise<number[][]> {
    return this.embedDocumentBatch(documents.map(({ text, title }) => (title ? `${title}\n\n${text}` : text)), options);
  }

  /** What GET /v1/admin/runtime shows for this service's query cache: entries held, bytes and hits/misses. */
  get queryCacheStats(): QueryEmbeddingCacheStats {
    return this.queryCache.stats();
  }

  /** `hooks` report the query's stage (retrieve/query); `hooks.signal` takes it out of the queue. */
  async embedQuery(text: string, hooks: QueryEmbeddingHooks = {}): Promise<number[]> {
    if (hooks.signal?.aborted) throw abortError();
    const cached = this.queryCache.get(text);
    if (cached) return cached;
    return this.scheduler.embedQuery(text, {
      signal: hooks.signal,
      onWaiting: hooks.onWaiting,
      onStart: hooks.onStart,
      queueTimeout: hooks.queueTimeout,
      // Not counted: this is the search above looking again, not a second search.
      getCached: () => this.queryCache.peek(text),
      onResolved: (vector) => this.queryCache.set(text, vector),
    });
  }
}
