import { Document } from "@langchain/core/documents";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import type { VectorStore } from "@langchain/core/vectorstores";
import { buildNeighbourContext, NEIGHBOUR_WINDOW_DEFAULT, neighbourChunkIndexes } from "./neighbours.js";
import {
  chatNotConfiguredMessage,
  classifyChatError,
  createChatModel,
  isChatTargetReady,
  noChatTarget,
  type ReadyChatTarget,
  type ChatTarget,
} from "./chat.js";
import { config, type DistanceMetric, type ResolvedConfig } from "./config.js";
import { vectorStoreAdapterFor } from "./vectorStores/index.js";
import { CHUNK_DISTANCE_KEY, CollectionNotFoundError, EmbeddingDimensionMismatchError, MetadataFilterNotSupportedError, isCollectionNotFoundError, isVectorStoreUnreachableError, type SearchFilter, type VectorStoreAdapter } from "./vectorStores/types.js";
import { matchesMetadataFilter, type NormalizedMetadataFilter } from "./metadataFilter.js";
import {
  BuiltinModelLoadError,
  connectionForTarget,
  embedQueryWithStages,
  EmbeddingProviderNotConfiguredError,
  getEmbeddings,
  type EmbeddingProvider,
  type EmbeddingTarget,
} from "./embeddings/index.js";
import {
  chunkKey,
  fuseWithKeywords,
  KEYWORD_WEIGHT_DEFAULT,
  SqliteKeywordRetriever,
  type KeywordIndex,
  type KeywordOutcome,
} from "./keywordIndex/index.js";
import { classifyProviderError } from "./providers/openaiCompatible.js";
import { QueueTimeoutError, Semaphore } from "./http/semaphore.js";
import { abortError } from "./embeddings/scheduler.js";
import { filesStoredUnderAnotherRoot, type FileUnderAnotherRoot, type SearchFile, type SearchFileScope } from "./documents/searchFiles.js";
import { publicSourcePath } from "./paths.js";
import { BUILTIN_SYSTEM_PROMPT, NO_ANSWER_SIGNAL } from "./systemPrompts.js";
import type { RequestContext } from "./http/requestContext.js";
import { auditSafeText } from "./observability/auditThrottle.js";
import { isTimeoutOrAbortError, OperationTimeoutError, withTimeoutAndAbort } from "./observability/timeout.js";
import { rerankTexts, type RerankOutcome, type RerankRunner } from "./reranking/builtinReranker.js";
import { DEFAULT_RERANK_CANDIDATES, type RerankSkipReason } from "./reranking/models.js";
import { MMR_LAMBDA_DEFAULT, mmrPickIndexes, type MmrInfo, type MmrSettings } from "./mmr.js";

/** Where a passage is in its file. Each format carries only the fields it has (see uploads.formats in server-info). */
export type SourceLocation = {
  pageNumber?: number;
  pageEnd?: number;
  slideNumber?: number;
  section?: string;
  sheet?: string;
  rowStart?: number;
  rowEnd?: number;
  recordId?: string;
};

export type RagSource = SourceLocation & {
  documentId?: string;
  sourcePath?: string;
  sourceType?: string;
  chunkIndex?: number;
  distanceScore?: number;
  /** 0-1 relevance from the collection's reranker; only when it ran (see RetrievalResult.rerank). */
  rerankScore?: number;
  /** 1 = best keyword match; only when the collection has hybrid search and the keyword search found this passage. */
  keywordRank?: number;
  /**
   * With neighbouring passages only: the chunkIndex range of the context passage (see ContextPassage) that holds
   * this one (its neighbouring chunks, or adjacent passages found, joined to it). Absent when it stands alone.
   */
  contextChunkStart?: number;
  contextChunkEnd?: number;
  /** True when the passage's text came from OCR; `ocrConfidence` is Tesseract's mean confidence (0-100) when known. */
  ocr?: boolean;
  ocrConfidence?: number;
  content: string;
};

const LOCATION_NUMBER_FIELDS = ["pageNumber", "pageEnd", "slideNumber", "rowStart", "rowEnd"] as const;
const LOCATION_TEXT_FIELDS = ["section", "sheet", "recordId"] as const;

/** The location fields stored on a chunk, kept only when valid (positive whole numbers, non-empty text). */
export function sourceLocation(metadata: Record<string, unknown>): SourceLocation {
  const location: SourceLocation = {};
  for (const field of LOCATION_NUMBER_FIELDS) {
    const value = metadata[field];
    if (typeof value === "number" && Number.isInteger(value) && value >= 1) location[field] = value;
  }
  for (const field of LOCATION_TEXT_FIELDS) {
    const value = metadata[field];
    if (typeof value === "string" && value.trim()) location[field] = value.trim();
  }
  // A passage that ends on its start page has no separate end page.
  if (location.pageEnd !== undefined && (location.pageNumber === undefined || location.pageEnd <= location.pageNumber)) {
    delete location.pageEnd;
  }
  return location;
}

/** "page 3-4", "slide 7", "section A > B", "sheet Offices, rows 2-21": how a source's location reads for people and the LLM. */
export function describeSourceLocation(location: SourceLocation): string | undefined {
  const parts: string[] = [];
  if (location.pageNumber !== undefined) {
    parts.push(location.pageEnd !== undefined ? `pages ${location.pageNumber}-${location.pageEnd}` : `page ${location.pageNumber}`);
  }
  if (location.slideNumber !== undefined) parts.push(`slide ${location.slideNumber}`);
  if (location.sheet !== undefined) parts.push(`sheet ${location.sheet}`);
  if (location.rowStart !== undefined) {
    parts.push(location.rowEnd !== undefined && location.rowEnd !== location.rowStart
      ? `rows ${location.rowStart}-${location.rowEnd}`
      : `row ${location.rowStart}`);
  }
  if (location.recordId !== undefined) parts.push(`record ${location.recordId}`);
  if (location.section !== undefined) parts.push(`section ${location.section}`);
  return parts.length > 0 ? parts.join(", ") : undefined;
}

/**
 * Where a retrieve or query is (streamed to clients that ask for text/event-stream):
 * queued (waiting before the query embedding starts), embedding, searching (Chroma), reranking,
 * neighbours (loading the neighbouring passages, only when the collection has them on), generation_queued
 * (waiting for a chat LLM slot), generating.
 */
export type RequestStage =
  | "queued"
  | "embedding"
  | "searching"
  | "reranking"
  | "neighbours"
  | "generation_queued"
  | "generating";
/**
 * What a queued request waits for: an indexing batch on the same embedding model, other searches or answers,
 * or the built-in model loading (first use after a start; the first use ever also downloads it).
 * Never names other collections or tenants.
 */
export type StageWaitReason = "indexing" | "other_requests" | "model_loading";
export type StageEvent = { stage: RequestStage; waitingFor?: StageWaitReason };
export type StageListener = (event: StageEvent) => void;

/** Where the time of one retrieve went (ms). Always returned. */
export type RetrievalTimings = {
  /** Waiting before the query embedding started: a free slot, the model loading, the model's queue. */
  queueMs: number;
  embeddingMs: number;
  /** The vector search in Chroma (with hybrid search, the keyword part is in keywordSearchMs). */
  searchMs: number;
  /** Only when the collection has hybrid search (also when the keyword search did not apply): the keyword search, loading the passages only it found, merging the two rankings. */
  keywordSearchMs?: number;
  /** Only when the collection has MMR on: reading the candidates' stored vectors and re-picking. */
  mmrMs?: number;
  /** Only when the collection has a reranker: waiting for it and scoring. */
  rerankMs?: number;
  /** Loading the neighbouring passages (only when the collection has them on). */
  neighboursMs?: number;
  totalMs: number;
};

/** Retrieval timings plus the answer generation (query only). */
export type QueryTimings = RetrievalTimings & {
  /** Waiting for a free chat LLM slot. */
  generationQueueMs: number;
  generationMs: number;
};

/**
 * Retry-After (seconds) sent with 503 MODEL_BACKPRESSURE when a request waited longer than queueTimeoutMs (Settings > Load):
 * a tenth of the timeout, at least 1 s and at most 10 s (the header and details.retryAfterSeconds use this one value).
 */
export function retryAfterSeconds(queueTimeoutMs: number): number {
  return Math.min(10, Math.max(1, Math.round(queueTimeoutMs / 10 / 1000)));
}

/** Reports each stage once (repeats are dropped); a failing listener never breaks the request. */
function createStageReporter(listener?: StageListener): StageListener {
  let last = "";
  return (event) => {
    if (!listener) return;
    const key = `${event.stage}|${event.waitingFor ?? ""}`;
    if (key === last) return;
    last = key;
    try {
      listener(event.waitingFor ? { stage: event.stage, waitingFor: event.waitingFor } : { stage: event.stage });
    } catch {
      // Progress reporting is best effort.
    }
  };
}

/** The collection's reranker on one search: applied, or skipped (vector order kept) and why. */
export type RerankInfo = {
  model: string;
  applied: boolean;
  reason?: RerankSkipReason;
  /** Passages it scored (or would have). */
  candidates: number;
};

/** A collection's reranker settings, as retrieveSources takes them. */
export type RerankSettings = { model: string; candidates?: number | null; minScore?: number | null };

/** The keyword half of a hybrid search on one request: applied, or skipped (vector results only) and why. */
export type KeywordInfo = KeywordOutcome & {
  /** The effective keywordWeight. */
  weight: number;
};

/** A collection's hybrid search settings, as retrieveSources takes them; present only when the collection has it on. */
export type HybridSettings = { weight: number | null };

/**
 * Loads chunks by id with their distance (tests inject a fake); defaults to the vector store adapter
 * (`VectorStoreAdapter.distancesByIds`, Chroma today). The shape is the one the keyword fusion calls it with.
 */
export type KeywordChunkFetcher = (input: {
  collectionName: string;
  queryVector: number[];
  ids: string[];
  runtimeConfig: ResolvedConfig;
  timeoutMs?: number;
  signal?: AbortSignal;
}) => Promise<Document[]>;

/** Loads chunks by chunkIndex (tests inject a fake); defaults to the vector store adapter (`chunksByIndexes`). */
export type NeighbourChunkFetcher = (input: {
  collectionName: string;
  chunkIndexes: number[];
  runtimeConfig: ResolvedConfig;
  timeoutMs?: number;
  signal?: AbortSignal;
}) => Promise<Document[]>;
/** The collection's neighbouring passages; window null = NEIGHBOUR_WINDOW_DEFAULT. */
export type NeighbourSettings = { window: number | null };
/** What the neighbouring passages did; only when the collection has them on. */
export type NeighbourInfo = { applied: boolean; window: number; added: number; reason?: "fetch_failed" };

/**
 * One passage of the context with its neighbours: a found passage merged with the chunks just before and after it
 * in the same file (a run of consecutive chunks, joined without their overlap). chunkStart/chunkEnd are the first
 * and last chunkIndex of the run; absent for a source without a chunk index.
 */
export type ContextPassage = SourceLocation & {
  sourcePath?: string;
  sourceType?: string;
  documentId?: string;
  chunkStart?: number;
  chunkEnd?: number;
  /** True when OCR text is part of the passage; confidence is the lowest OCR confidence it carries. */
  ocr?: boolean;
  ocrConfidence?: number;
  content: string;
};

/** What addNeighbouringPassages made of the sources found. */
export type NeighbouringPassages = {
  /** What the chat model reads: the context passages (the found sources when nothing was added). */
  contextSources: RagSource[];
  /** The found sources, each with the chunk range of the context passage that holds it. */
  responseSources: RagSource[];
  /** Only when applied. */
  context: ContextPassage[] | undefined;
  info: NeighbourInfo;
  ms: number;
};

/**
 * Loads the chunks around each source found (same file, chunkIndex within the window) and merges each run of
 * consecutive chunks into one passage. A failed load never fails the request (info.reason fetch_failed, sources
 * unchanged); only the client's own abort is rethrown. remainingChars null = no limit (retrieve has no answer budget).
 */
export async function addNeighbouringPassages(input: {
  sources: RagSource[];
  window: number | null;
  collectionName: string;
  runtimeConfig: ResolvedConfig;
  remainingChars: number | null;
  fetchChunks?: NeighbourChunkFetcher;
  /** The vector store the default chunk loader reads (tests inject a fake); defaults to the Chroma adapter. */
  vectorStoreAdapter?: VectorStoreAdapter;
  signal?: AbortSignal;
  /** For the log line only. */
  requestId?: string;
}): Promise<NeighbouringPassages> {
  const { sources, runtimeConfig } = input;
  const window = input.window ?? NEIGHBOUR_WINDOW_DEFAULT;
  const startedAt = Date.now();
  try {
    const adapter = input.vectorStoreAdapter ?? vectorStoreAdapterFor(runtimeConfig);
    const fetchChunks = input.fetchChunks ?? ((fetchInput: Parameters<NeighbourChunkFetcher>[0]) => adapter.chunksByIndexes({
      collectionName: fetchInput.collectionName,
      chunkIndexes: fetchInput.chunkIndexes,
      timeoutMs: fetchInput.timeoutMs ?? runtimeConfig.ragTimeoutMs,
      signal: fetchInput.signal,
    }));
    const fetched = await fetchChunks({
      collectionName: input.collectionName,
      chunkIndexes: neighbourChunkIndexes(sources, window),
      runtimeConfig,
      timeoutMs: runtimeConfig.ragTimeoutMs,
      signal: input.signal,
    });
    const built = buildNeighbourContext({
      found: sources,
      neighbours: fetched.map((doc) => chunkToSource(doc, runtimeConfig)),
      window,
      remainingChars: input.remainingChars,
    });
    // Each found passage shows which chunks of its file are in the context with it.
    const responseSources = sources.map((source, index) => {
      const range = built.ranges[index];
      return range ? { ...source, contextChunkStart: range.start, contextChunkEnd: range.end } : source;
    });
    const context = built.blocks.map((block, index): ContextPassage => {
      const range = built.blockRanges[index];
      return {
        ...(block.sourcePath !== undefined ? { sourcePath: block.sourcePath } : {}),
        ...(block.sourceType !== undefined ? { sourceType: block.sourceType } : {}),
        ...(block.documentId !== undefined ? { documentId: block.documentId } : {}),
        ...(range ? { chunkStart: range.start, chunkEnd: range.end } : {}),
        ...sourceLocation({ ...block }),
        ...(block.ocr === true ? { ocr: true } : {}),
        ...(typeof block.ocrConfidence === "number" ? { ocrConfidence: block.ocrConfidence } : {}),
        content: block.content,
      };
    });
    return {
      contextSources: built.blocks,
      responseSources,
      context,
      info: { applied: true, window, added: built.added },
      ms: Date.now() - startedAt,
    };
  } catch (error) {
    if (input.signal?.aborted) throw error;
    logStep(`neighbouring passages not added: ${errorMessage(error)}; reqId=${input.requestId || "-"}`);
    return {
      contextSources: sources,
      responseSources: sources,
      context: undefined,
      info: { applied: false, window, added: 0, reason: "fetch_failed" },
      ms: Date.now() - startedAt,
    };
  }
}

export type RetrievalResult = {
  distanceScoreThreshold: number;
  /**
   * Passages that would have been in the result (within the first k, or the reranker's candidates) but were farther
   * than the threshold; repeated texts are not counted. Always set by retrieveSources (optional only so test doubles
   * can leave it out).
   */
  thresholdLeftOut?: number;
  /** The distance of the nearest passage the threshold left out; only when thresholdLeftOut is above 0. */
  nearestLeftOutDistance?: number;
  sources: RagSource[];
  /** Only when the collection has MMR on. */
  mmr?: MmrInfo;
  /** Only when the collection has a reranker. */
  rerank?: RerankInfo;
  /** Only when the collection has hybrid search. */
  keyword?: KeywordInfo;
  /** Only when the collection has neighbouring passages on. */
  neighbours?: NeighbourInfo;
  /** Only when neighbouring passages were applied: the found passages with their neighbours (see ContextPassage). */
  context?: ContextPassage[];
  /** Always set by retrieveSources (optional only so test doubles can leave it out). */
  timings?: RetrievalTimings;
};

export type DependencyHealth = {
  ok: boolean;
  latencyMs: number;
  error?: string;
  details?: Record<string, unknown>;
};

export type ChromaHealthDetails = {
  reachable: boolean;
  collectionReadable?: boolean;
  collectionCount?: number;
};

export type RagQueryErrorCode =
  | "NO_RELEVANT_CONTEXT"
  | "ANSWER_NOT_IN_RETRIEVED_CONTEXT"
  | "EMPTY_MODEL_RESPONSE"
  | "COLLECTION_NOT_FOUND"
  | "COLLECTION_NOT_READY"
  | "COLLECTION_INDEXING"
  | "COLLECTION_STORAGE_INCONSISTENT"
  | "MODEL_BACKPRESSURE"
  | "CHAT_NOT_CONFIGURED"
  | "CHAT_PROVIDER_UNREACHABLE"
  | "CHAT_PROVIDER_ERROR"
  | "EMBEDDING_PROVIDER_NOT_CONFIGURED"
  | "EMBEDDING_PROVIDER_UNREACHABLE"
  | "EMBEDDING_PROVIDER_ERROR"
  | "EMBEDDING_DIMENSION_MISMATCH"
  | "SEARCH_FILES_ROOT_MISMATCH"
  | "METADATA_FILTER_NEEDS_REINDEX"
  | "CLIENT_CLOSED_REQUEST";

/**
 * Why a step stopped before it finished, so the log (and the API) never mix them up:
 * - client_closed: the client closed the connection (a browser, a proxy or a tunnel gave up); nothing could be sent;
 * - step_timeout: the step took longer than RAGStation's step timeout (Settings > Load > Step timeout);
 * - provider_timeout: the model's service stopped it (its own timeout, or it closed the connection).
 */
export type InterruptionCause = "client_closed" | "step_timeout" | "provider_timeout";

/** client_closed when the request's own signal was aborted, step_timeout for RAGStation's timer, else the service. */
export function interruptionCause(error: unknown, clientSignal: AbortSignal | undefined, stepSignal?: AbortSignal): InterruptionCause {
  if (clientSignal?.aborted) return "client_closed";
  if (error instanceof OperationTimeoutError || stepSignal?.aborted) return "step_timeout";
  return "provider_timeout";
}

/** The API error of an interrupted step, worded for its cause; details.cause names it. */
export function interruptedError(
  step: InterruptedStep,
  cause: InterruptionCause,
  stepTimeoutMs: number,
  details: Record<string, unknown>,
): RagQueryError {
  if (cause === "client_closed") {
    // 499 (as proxies log it): the client is gone, so this only reaches the log and the audit log.
    return new RagQueryError("CLIENT_CLOSED_REQUEST", `The client closed the connection during ${step.toLowerCase()}; nothing was sent back.`, 499, { ...details, cause });
  }
  if (cause === "step_timeout") {
    return new RagQueryError(
      "MODEL_BACKPRESSURE",
      `${step} took longer than the step timeout (${Math.round(stepTimeoutMs / 1000)} s, Settings > Load > Step timeout). Try again, or use a faster model.`,
      503,
      { ...details, cause },
    );
  }
  return new RagQueryError(
    "MODEL_BACKPRESSURE",
    `${step} was cut off by the model's service (its own timeout, or it closed the connection). Try again in a moment.`,
    503,
    { ...details, cause },
  );
}

type RagQueryErrorDetails = Record<string, unknown>;

/** The steps an interruption can name. */
type InterruptedStep = "Query embedding" | "Vector search" | "MMR selection" | "Reranking" | "Chat generation" | "Neighbouring passages";

export class RagQueryError extends Error {
  readonly code: RagQueryErrorCode;
  readonly statusCode: number;
  readonly details?: RagQueryErrorDetails;
  /** Sent as the Retry-After header (transient overload only). */
  readonly retryAfterSeconds?: number;

  constructor(
    code: RagQueryErrorCode,
    message: string,
    statusCode: number,
    details?: RagQueryErrorDetails,
    options: { retryAfterSeconds?: number } = {},
  ) {
    super(message);
    this.name = "RagQueryError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

/** 503 for a request that waited longer than queueTimeoutMs (Settings > Load) for a slot; says where and how long. */
function queueTimeoutRagError(
  stage: "queued" | "generation_queued",
  error: QueueTimeoutError,
  details: RagQueryErrorDetails,
  queueTimeoutMs: number,
): RagQueryError {
  const what = stage === "queued" ? "query embedding" : "answer generation";
  const retryAfter = retryAfterSeconds(queueTimeoutMs);
  return new RagQueryError(
    "MODEL_BACKPRESSURE",
    `The server is busy: this request waited ${Math.round(error.waitedMs / 1000)} s in the ${what} queue. Try again in a moment.`,
    503,
    { ...details, stage, waitedMs: error.waitedMs, retryAfterSeconds: retryAfter },
    { retryAfterSeconds: retryAfter },
  );
}

export function isRagQueryError(error: unknown): error is RagQueryError {
  return error instanceof RagQueryError;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string, abortSignal?: AbortSignal): Promise<T> {
  return withTimeoutAndAbort({ promise, timeoutMs, label, abortSignal });
}

/** Generation limit target: the chat service (added in the admin panel). */
export type GenerationLimitTarget = { serviceId: string | null };

/**
 * One semaphore per chat service: at most its maxParallelRequests answers are generated at once (what the LLM server
 * really handles is its operator's setting; RAGStation cannot check it). Requests beyond it wait here, visibly
 * (generation_queued, generationQueueMs) and bounded by queueTimeoutMs (Settings > Load); waiting tenants take turns. A changed
 * maxParallelRequests applies at once (the service routes call setGenerationLimit), without a restart.
 *
 * Query embeddings have no semaphore: the embedding scheduler queues and merges them, bounded by queueTimeoutMs.
 */
const generationSemaphores = new Map<string, { semaphore: Semaphore; target: GenerationLimitTarget }>();

function getGenerationSemaphore(chatTarget: ChatTarget): Semaphore {
  const target: GenerationLimitTarget = { serviceId: chatTarget.serviceId };
  const limit = Math.max(1, chatTarget.connection?.maxParallelRequests ?? 1);
  const key = target.serviceId ?? "";
  let entry = generationSemaphores.get(key);
  if (!entry) {
    entry = { semaphore: new Semaphore(limit), target };
    generationSemaphores.set(key, entry);
  } else if (entry.semaphore.limit !== limit) {
    entry.semaphore.setLimit(limit);
  }
  return entry.semaphore;
}

export type ConcurrencyLimitState = { kind: "generation"; target: GenerationLimitTarget; inUse: number; waiting: number; limit: number };

/** The live state of every chat service's generation limit used since the server started (GET /v1/admin/runtime). */
export function concurrencyLimitStates(): ConcurrencyLimitState[] {
  return [...generationSemaphores.values()].map((entry) => ({
    kind: "generation" as const,
    target: entry.target,
    inUse: entry.semaphore.inUse,
    waiting: entry.semaphore.waiting,
    limit: entry.semaphore.limit,
  }));
}

/** Applies a chat service's new maxParallelRequests at once (created or edited): waiting requests start. */
export function setGenerationLimit(serviceId: string, limit: number): void {
  generationSemaphores.get(serviceId)?.semaphore.setLimit(Math.max(1, limit));
}

/** Forgets a deleted chat service's limit. */
export function forgetGenerationLimit(serviceId: string): void {
  generationSemaphores.delete(serviceId);
}

/** Forgets every limit (tests). */
export function clearConcurrencyLimits(): void {
  generationSemaphores.clear();
}

export type ReadableCheckInput = { name: string; timeoutMs?: number; abortSignal?: AbortSignal };

/**
 * When a store error was seen, which decides its answer:
 * - `readability`: the check that runs before the request does its work (`assertCollectionReadable`);
 * - `during-request`: anything that reaches the API after that check passed.
 */
export type VectorStoreErrorStage = "readability" | "during-request";

/**
 * The one home of "a vector store error becomes an API error". Adapters raise store-independent typed errors only
 * (`CollectionNotFoundError` and `VectorStoreUnreachableError` from src/vectorStores/types.ts, the timeout and
 * abort errors of src/observability/timeout.ts), never their database's own, and this is the only place that turns
 * them into a `RagQueryError`. It returns undefined for everything else, so a conversion layer never catches too
 * much: a dimension mismatch and a client abort keep the answer their own caller gives them.
 *
 * The two stages keep apart the two things a missing collection can mean:
 * - seen by the check before the request, it is answered as it always was: COLLECTION_NOT_FOUND (404), and a
 *   timed-out or aborted check COLLECTION_STORAGE_INCONSISTENT (503);
 * - seen while the request runs, the registry still names the physical collection active while the store has lost
 *   it — a storage inconsistency the client can retry, so COLLECTION_STORAGE_INCONSISTENT (503). It is never a
 *   silent create of an empty collection and never a 500.
 *
 * An unreachable store is the same in both stages, and its answer says so: 503 MODEL_BACKPRESSURE, the code
 * [user_api_endpoints.md](../../docs/user_api_endpoints.md) promises for a connection error reaching the store.
 * The message is ours and carries none of the database's words; no `details` and no `Retry-After` (the documented
 * ones belong to a queue timeout and to a step that was cut off, neither of which happened here). A store that is
 * **slow** is a different error and keeps its own: the caller's deadline raised it, and the search answers that
 * 503 MODEL_BACKPRESSURE with `details.cause`.
 *
 * A timeout mid-request is not mapped here: the callers that have a deadline map it themselves (the vector search
 * answers 503 MODEL_BACKPRESSURE, or 499 when the client closed), and turning an abort into a storage error would
 * hide it. Callers outside HTTP (index jobs, the cleanup, the health checks) keep the typed error on purpose.
 */
export function vectorStoreErrorToRagQueryError(
  error: unknown,
  input: { stage: VectorStoreErrorStage; collectionName: string },
): RagQueryError | undefined {
  if (isCollectionNotFoundError(error)) {
    const name = error instanceof CollectionNotFoundError ? error.collectionName : input.collectionName;
    if (input.stage === "readability") {
      return new RagQueryError("COLLECTION_NOT_FOUND", `Collection not found in the vector store: ${name}`, 404);
    }
    return new RagQueryError(
      "COLLECTION_STORAGE_INCONSISTENT",
      `The physical collection ${name} is missing from the vector store, so this request could not read the index. Try again; if it keeps happening, re-index the collection.`,
      503,
      { physicalCollection: name },
    );
  }
  if (isVectorStoreUnreachableError(error)) {
    // No details and no Retry-After: those belong to a queue timeout and to a step that was cut off, and the
    // store's own words stay in the log (the callers outside HTTP read them), not in a client's reply.
    return new RagQueryError(
      "MODEL_BACKPRESSURE",
      "The vector store cannot be reached: its database is not running, refused the connection, or its address does not resolve. Try again in a moment.",
      503,
    );
  }
  if (input.stage === "readability" && isTimeoutOrAbortError(error)) {
    return new RagQueryError(
      "COLLECTION_STORAGE_INCONSISTENT",
      `The readability check of collection ${input.collectionName} in the vector store timed out or was aborted.`,
      503,
      { physicalCollection: input.collectionName },
    );
  }
  return undefined;
}

/**
 * The readability check of one physical collection, answered through the one home above: a missing collection is
 * COLLECTION_NOT_FOUND (404), a timed-out or aborted check COLLECTION_STORAGE_INCONSISTENT (503). Every caller of
 * `VectorStoreAdapter.assertReadable` runs the check through it (with the check itself as `readable`, so an
 * injected fake goes through the same mapping), because a raw error escaping the adapter would answer a /v1/rag
 * request 500 INTERNAL_ERROR instead of the codes it always was.
 */
export async function assertCollectionReadable(
  readable: (input: ReadableCheckInput) => Promise<{ count: number }>,
  input: ReadableCheckInput,
): Promise<{ count: number }> {
  try {
    return await readable(input);
  } catch (error) {
    throw vectorStoreErrorToRagQueryError(error, { stage: "readability", collectionName: input.name }) ?? error;
  }
}

export async function checkChromaHealth(
  runtimeConfig = config,
  options?: { collectionName?: string; vectorStoreAdapter?: VectorStoreAdapter },
): Promise<DependencyHealth> {
  const startedAt = Date.now();
  const adapter = options?.vectorStoreAdapter ?? vectorStoreAdapterFor(runtimeConfig);
  const details: ChromaHealthDetails = {
    reachable: false,
  };

  try {
    await adapter.heartbeat({ timeoutMs: runtimeConfig.readyTimeoutMs });
    details.reachable = true;

    if (options?.collectionName) {
      try {
        const { count } = await assertCollectionReadable((checkInput) => adapter.assertReadable(checkInput), {
          name: options.collectionName,
          timeoutMs: runtimeConfig.readyTimeoutMs,
        });
        details.collectionReadable = true;
        details.collectionCount = count;
      } catch (error) {
        details.collectionReadable = false;
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          error: errorMessage(error),
          details,
        };
      }
    }

    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      details,
    };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: errorMessage(error),
      details,
    };
  }
}


export function createVectorStore(input: {
  collectionName: string;
  runtimeConfig: ResolvedConfig;
  embeddingProvider: EmbeddingProvider;
  embeddingModel: string;
  /** The resolved embedding (with its service connection); provider/model above are kept for callers and tests. */
  embeddingTarget?: EmbeddingTarget;
  /** The vector store the class comes from (tests inject a fake); defaults to the Chroma adapter. */
  vectorStoreAdapter?: VectorStoreAdapter;
}): VectorStore {
  const runtimeConfig = input.runtimeConfig;
  const embeddings = getEmbeddings(
    runtimeConfig,
    input.embeddingTarget ?? { provider: input.embeddingProvider, model: input.embeddingModel },
  );

  const adapter = input.vectorStoreAdapter ?? vectorStoreAdapterFor(runtimeConfig);
  return adapter.vectorStore(input.collectionName, embeddings);
}

/**
 * Settings for one read. The embedding always comes from the collection (its active provider/model):
 * the configured default only applies to new collections, so there is deliberately no fallback here.
 */
export function resolveCollectionRuntimeSettings(
  runtimeConfig: ResolvedConfig,
  overrides: {
    embeddingProvider: EmbeddingProvider;
    embeddingModel: string;
    retrievalDistanceThreshold?: number;
  },
) {
  return {
    embeddingProvider: overrides.embeddingProvider,
    embeddingModel: overrides.embeddingModel,
    retrievalDistanceThreshold: overrides.retrievalDistanceThreshold ?? runtimeConfig.retrievalDistanceThreshold,
  };
}

function logStep(message: string): void {
  console.log(`[rag] ${new Date().toISOString()} ${message}`);
}

/** How many passages a search asks Chroma for: three times k (at most 150), so repeats can be replaced. */
export function overFetchCount(k: number): number {
  return Math.max(k, Math.min(k * 3, 150));
}

/**
 * Leaves out passages whose text repeats a better-ranked one (sources come best first), such as the same document
 * uploaded twice. Neighbouring chunks that only share their overlap are kept: the evaluation showed that dropping
 * them can drop the one chunk that holds the whole answer. Order is kept.
 */
export function removeOverlappingSources(sources: RagSource[]): RagSource[] {
  const seen = new Set<string>();
  return sources.filter((source) => {
    const text = source.content.replace(/\s+/g, " ").trim();
    if (seen.has(text)) return false;
    seen.add(text);
    return true;
  });
}

/**
 * The label of a source names its file and location only. The reader type (`type=markdown`) is not in it: the file
 * name says as much, and a small chat model answered "Which file formats can I index?" with that label.
 */
function formatContext(sources: RagSource[]): string {
  return sources
    .map((source, index) => {
      const location = describeSourceLocation(source);
      const label = [
        `Source ${index + 1}`,
        source.sourcePath ? `file=${source.sourcePath}` : undefined,
        location ? `location=${location}` : undefined,
      ]
        .filter(Boolean)
        .join(" | ");

      return `${label}\n${source.content}`;
    })
    .join("\n\n---\n\n");
}

/**
 * Optional cap on the retrieved context sent to the chat model (chat.maxContextTokens).
 * Without it every retrieved source is sent: retrievalK x chunkSize already bounds the context.
 */
function estimateGenerationContextCharBudget(runtimeConfig = config, instructionChars = BUILTIN_SYSTEM_PROMPT.length): number | null {
  const maxContextTokens = runtimeConfig.chat.maxContextTokens;
  if (maxContextTokens === undefined) {
    return null;
  }

  const estimatedCharsPerToken = 2;
  // The system prompt's instructions, plus room for the context heading and the question.
  const reservedPromptChars = instructionChars + 500;

  // No floor from a chunk size: the server default is not the collection's, and the best source is always kept.
  return Math.max(0, maxContextTokens * estimatedCharsPerToken - reservedPromptChars);
}

export function selectSourcesForGeneration(
  sources: RagSource[],
  runtimeConfig = config,
  instructions: string = BUILTIN_SYSTEM_PROMPT,
): RagSource[] {
  const maxContextChars = estimateGenerationContextCharBudget(runtimeConfig, instructions.length);
  if (maxContextChars === null || sources.length <= 1) {
    return sources;
  }

  const selected: RagSource[] = [];
  let usedChars = 0;

  for (const source of sources) {
    const sourceChars = formatContext([source]).length + 6;

    if (selected.length > 0 && usedChars + sourceChars > maxContextChars) {
      break;
    }

    selected.push(source);
    usedChars += sourceChars;
  }

  return selected.length > 0 ? selected : sources.slice(0, 1);
}

/**
 * The system message: the instructions (the collection's resolved prompt, see systemPrompts.ts; by default the
 * built-in domain-neutral grounding prompt), then always the retrieved context, which no prompt can leave out.
 */
export function buildSystemPrompt(sources: RagSource[], instructions: string = BUILTIN_SYSTEM_PROMPT): string {
  return [instructions.trim(), "", "# Retrieved context", formatContext(sources)].join("\n");
}

/** Maps a failed chat call to a clear API error; the API key is never included. */
export function toChatGenerationError(
  error: unknown,
  chatTarget: ReadyChatTarget,
  settings: { embeddingModel: string; chatModel: string },
  interruption: { cause: InterruptionCause; stepTimeoutMs: number } = { cause: "provider_timeout", stepTimeoutMs: 0 },
): unknown {
  // The key of the service that was called is redacted, whichever service it is.
  const classified = classifyChatError(error, chatTarget.connection.apiKey);
  const details = {
    embeddingModel: settings.embeddingModel,
    chatModel: settings.chatModel,
    chatServiceId: chatTarget.connection.serviceId,
  };

  switch (classified.kind) {
    case "timeout":
      return interruptedError("Chat generation", interruption.cause, interruption.stepTimeoutMs, details);
    case "unreachable":
      return new RagQueryError(
        "CHAT_PROVIDER_UNREACHABLE",
        `The chat LLM at ${chatTarget.connection.baseUrl} could not be reached: ${classified.message}`,
        503,
        details,
      );
    case "provider":
      return new RagQueryError(
        "CHAT_PROVIDER_ERROR",
        `The chat LLM returned HTTP ${classified.upstreamStatus}: ${classified.message}`,
        502,
        { ...details, upstreamStatus: classified.upstreamStatus, providerMessage: classified.message },
      );
    default:
      return error;
  }
}

/** The sources of a failed answer without their text: what was found and where (location fields included). */
function summarizeSourcesForError(sources: RagSource[]): Array<Omit<RagSource, "content">> {
  return sources.map(({ content: _content, ...summary }) => summary);
}

// Chunks store the absolute file path seen at indexing time (e.g. /app/data/... in Docker).
// Clients get it relative to the project root (uploads) or to the server folders root, never absolute.
function portableSourcePath(value: unknown, roots: { projectRoot: string; sourceFoldersDir?: string | null }): string | undefined {
  return typeof value === "string" ? publicSourcePath(value, roots) : undefined;
}

/** A stored chunk as a source (location fields, a path relative to the project or folder root). */
function chunkToSource(doc: Document, runtimeConfig: ResolvedConfig, distanceScore?: number, keywordRank?: number): RagSource {
  return {
    documentId: doc.metadata.documentId as string | undefined,
    sourcePath: portableSourcePath(doc.metadata.sourcePath, runtimeConfig),
    sourceType: doc.metadata.sourceType as string | undefined,
    chunkIndex: doc.metadata.chunkIndex as number | undefined,
    ...(distanceScore !== undefined ? { distanceScore } : {}),
    ...(keywordRank !== undefined ? { keywordRank } : {}),
    content: doc.pageContent,
    ...sourceLocation(doc.metadata),
    ...(doc.metadata.ocr === true ? { ocr: true } : {}),
    ...(typeof doc.metadata.ocrConfidence === "number" ? { ocrConfidence: doc.metadata.ocrConfidence } : {}),
  };
}

function contentToString(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }

  return JSON.stringify(content);
}

function normalizeAnswerText(value: string): string {
  return value
    .trim()
    .replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, "")
    .replace(/\s+/g, " ")
    .replace(/[.!?]+$/g, "")
    .toLocaleLowerCase("tr-TR");
}

function isNoAnswerSignal(value: string): boolean {
  return normalizeAnswerText(value) === normalizeAnswerText(NO_ANSWER_SIGNAL);
}

// Matches __NO_ANSWER_FROM_CONTEXT__ and loose variants such as **NO_ANSWER_FROM_CONTEXT** or "NO ANSWER FROM CONTEXT".
const NO_ANSWER_SIGNAL_PATTERN = /[*_`"'“”]*NO[_ ]ANSWER[_ ]FROM[_ ]CONTEXT[*_`"'“”]*\.?/gi;

export function stripNoAnswerSignal(value: string): string {
  return value.replace(NO_ANSWER_SIGNAL_PATTERN, "").trim();
}

/** Maps a failed query embedding to a clear API error; API keys are never included. */
function toEmbeddingError(
  error: unknown,
  runtimeConfig: ResolvedConfig,
  details: Record<string, unknown>,
  target?: EmbeddingTarget,
  cause: InterruptionCause = "provider_timeout",
): unknown {
  // The collection's own service: its key is redacted and its URL named.
  const connection = target ? connectionForTarget(runtimeConfig, target) : null;
  const apiKey = connection?.apiKey;
  const baseUrl = connection?.baseUrl ?? "";
  if (error instanceof EmbeddingProviderNotConfiguredError) {
    return new RagQueryError("EMBEDDING_PROVIDER_NOT_CONFIGURED", error.message, 503, details);
  }
  if (error instanceof BuiltinModelLoadError) {
    return new RagQueryError("EMBEDDING_PROVIDER_UNREACHABLE", error.message, 503, details);
  }

  const classified = classifyProviderError(error, apiKey);
  switch (classified.kind) {
    case "timeout":
      return interruptedError("Query embedding", cause, runtimeConfig.ragTimeoutMs, details);
    case "unreachable":
      return new RagQueryError(
        "EMBEDDING_PROVIDER_UNREACHABLE",
        `The embedding service at ${baseUrl} could not be reached: ${classified.message}`,
        503,
        details,
      );
    case "provider":
      return new RagQueryError(
        "EMBEDDING_PROVIDER_ERROR",
        `The embedding provider returned HTTP ${classified.upstreamStatus}: ${classified.message}`,
        502,
        { ...details, upstreamStatus: classified.upstreamStatus, providerMessage: classified.message },
      );
    default:
      return error;
  }
}

/** How a failed step ended, for the audit row: why it was interrupted, and which queue it waited in for how long. */
function failureCause(error: unknown): { cause?: unknown; stage?: unknown; waitedMs?: unknown } {
  if (!(error instanceof RagQueryError) || !error.details) return {};
  const { cause, stage, waitedMs } = error.details as { cause?: unknown; stage?: unknown; waitedMs?: unknown };
  return {
    ...(cause !== undefined ? { cause } : {}),
    ...(stage !== undefined ? { stage } : {}),
    ...(waitedMs !== undefined ? { waitedMs } : {}),
  };
}

/**
 * What a retrieve or query learned, for its one audit row: the HTTP request log (createOperationalHttpLogger) adds
 * it to the row's details, also when the request failed half way. No question or answer text: those are personal
 * data, kept only with the setting auditQuestionText (added by the router). Includes thresholdLeftOut: passages the
 * distance threshold left out of the result (0 = it removed nothing).
 */
export type RagAuditDetails = Record<string, unknown>;

/** The no-answer outcomes: nothing close enough was found, or the model found no answer in what was. */
const NO_ANSWER_CODES = new Set(["NO_RELEVANT_CONTEXT", "ANSWER_NOT_IN_RETRIEVED_CONTEXT"]);

/** The best passage's distance and rerank score (absent when there is no such score). */
function topScores(sources: RagSource[]): { topDistance?: number; topRerankScore?: number } {
  const distances = sources.map((source) => source.distanceScore).filter((value): value is number => typeof value === "number");
  const rerankScores = sources.map((source) => source.rerankScore).filter((value): value is number => typeof value === "number");
  return {
    ...(distances.length > 0 ? { topDistance: Math.min(...distances) } : {}),
    ...(rerankScores.length > 0 ? { topRerankScore: Math.max(...rerankScores) } : {}),
  };
}

/** Tokens the chat model reported for one answer (LangChain's usage_metadata); undefined when it reported none. */
function tokenUsage(response: unknown): { input: number; output: number; total: number } | undefined {
  const usage = (response as { usage_metadata?: { input_tokens?: unknown; output_tokens?: unknown; total_tokens?: unknown } })
    ?.usage_metadata;
  if (!usage || typeof usage.input_tokens !== "number" || typeof usage.output_tokens !== "number") return undefined;
  const total = typeof usage.total_tokens === "number" ? usage.total_tokens : usage.input_tokens + usage.output_tokens;
  return { input: usage.input_tokens, output: usage.output_tokens, total };
}

function timeoutError(label: string, timeoutMs: number): Error {
  return new Error(`${label} timed out after ${timeoutMs}ms.`);
}

/** The stored paths of a search limited to documents, in the order the request named them. */
function sourcePathsOf(scope: SearchFileScope): string[] {
  return scope.documents.map((file) => file.sourcePath);
}

/** How many of the documents the other-root answer names; `details.documents` carries the count of all of them. */
const MAX_ROOT_MISMATCH_DOCUMENTS = 20;

/**
 * The named documents whose chunks this collection's index stores under another root, each with the stored paths
 * those chunks carry: the empty search of them is not "there is nothing here", the index holds them under paths
 * this server did not build, and the search can read them by those paths. A check that cannot run (the read of
 * stored paths fails) answers nothing: the request then keeps the answer it would have had, never a failure of
 * the check.
 */
async function documentsStoredUnderAnotherRoot(
  adapter: VectorStoreAdapter,
  runtimeConfig: ResolvedConfig,
  input: { collectionName: string; scope: SearchFileScope; abortSignal?: AbortSignal; requestId?: string },
): Promise<FileUnderAnotherRoot[]> {
  try {
    return await filesStoredUnderAnotherRoot({
      adapter,
      collectionName: input.collectionName,
      scope: input.scope,
      timeoutMs: runtimeConfig.ragTimeoutMs,
      signal: input.abortSignal,
    });
  } catch (error) {
    if (input.abortSignal?.aborted) throw error;
    logStep(`stored-path check failed; collection=${input.collectionName}; reqId=${input.requestId || "-"}; error=${errorMessage(error)}`);
    return [];
  }
}

/** The answer of a search that found no chunk of documents the collection's index stores under another root. */
function rootMismatchError(documents: readonly SearchFile[]): RagQueryError {
  const named = documents.slice(0, MAX_ROOT_MISMATCH_DOCUMENTS).map((file) => file.name);
  const list = named.map((name) => JSON.stringify(name)).join(", ");
  return new RagQueryError(
    "SEARCH_FILES_ROOT_MISMATCH",
    // Both roots are named because both happen: another server, and this one under another root of the same folder
    // (the Docker stack and `npm run dev` on one ./data). "Another machine" would be false for the second.
    `This collection's index holds the chunks of ${list}${documents.length > named.length ? " and others" : ""} under the paths of the root the index was built in — another server, container or checkout of the same documents — which this server does not have, so a search here finds none of them. Re-index the collection: it writes those paths again.`,
    409,
    { documents: documents.length, files: named },
  );
}

export async function retrieveSources(
  question: string,
  options: {
    collectionId?: string;
    collectionName: string;
    k?: number;
    runtimeConfig: ResolvedConfig;
    /** The collection's active embedding: queries must use the provider/model the index was built with. */
    embeddingProvider: EmbeddingProvider;
    embeddingModel: string;
    /** The resolved active embedding with its service connection (see resolveEmbeddingTarget). */
    embeddingTarget?: EmbeddingTarget;
    retrievalDistanceThreshold?: number;
    context?: RequestContext;
    abortSignal?: AbortSignal;
    /** Filled with what this search learned, for the request's one audit row (see RagAuditDetails). */
    audit?: RagAuditDetails;
    /** Called as the request moves through its stages (text/event-stream clients). */
    onStage?: StageListener;
    /**
     * The caller already checked that the physical collection is readable (resolveReadableCollection does), so
     * the check is not repeated (one Chroma round-trip less per request).
     */
    collectionVerified?: boolean;
    /** When the HTTP request started: timings.totalMs then also counts the checks done before this call. */
    requestStartedAt?: number;
    /** The collection's MMR diversity; absent = the over-fetched order as it is. */
    mmr?: MmrSettings;
    /** The collection's reranker; absent = vector order. */
    rerank?: RerankSettings;
    /** Scores passages (tests inject a fake); defaults to the built-in reranker. */
    rerankRunner?: RerankRunner;
    /** The collection's hybrid search; absent = vector search only. */
    hybrid?: HybridSettings;
    /** The keyword index hybrid search reads; without it a hybrid search runs on vectors only. */
    keywordIndex?: KeywordIndex;
    /** Loads the keyword hits the vector search did not return (tests inject a fake); defaults to Chroma. */
    fetchKeywordChunks?: KeywordChunkFetcher;
    /** The collection's neighbouring passages and the chunk loader (tests inject a fake); absent = none. */
    neighbours?: NeighbourSettings;
    fetchNeighbourChunks?: NeighbourChunkFetcher;
    /** The vector store adapter (collection operations, chunk loads, the search store); defaults to the Chroma one. */
    vectorStoreAdapter?: VectorStoreAdapter;
    /**
     * The documents this search reads, as the API's `files` names them (the caller has already checked they are
     * documents of the collection): each one's stored `sourcePath` and the name of the collection. Absent: the
     * whole collection. The limit is built by the vector store adapter and applied inside the database, before the
     * top-k, so the k passages are the k closest of these files alone; an empty list is refused by the adapter (a
     * request that names no file is answered earlier).
     */
    sourceFiles?: SearchFileScope;
    /**
     * The metadata conditions of the API's `metadata` (already validated and translated to the stored keys): every
     * one AND-ed into the vector store's own filter, inside the database, before the top-k — so the k passages are
     * the k closest of the chunks that satisfy them, exactly like the file limit. Keyword-only hits carry no
     * metadata the keyword index could check, so they are checked when they are loaded (see fetchByIds below).
     */
    metadataFilter?: NormalizedMetadataFilter;
  },
): Promise<RetrievalResult & { timings: RetrievalTimings }> {
  const runtimeConfig = options.runtimeConfig;
  const startedAt = options.requestStartedAt ?? Date.now();
  const k = options.k ?? runtimeConfig.retrievalK;
  if (options.audit) options.audit.k = k;
  // With a reranker, at least k and by default DEFAULT_RERANK_CANDIDATES passages are scored.
  const rerankCount = options.rerank ? Math.max(k, options.rerank.candidates ?? DEFAULT_RERANK_CANDIDATES) : k;
  const settings = resolveCollectionRuntimeSettings(runtimeConfig, {
    embeddingProvider: options.embeddingProvider,
    embeddingModel: options.embeddingModel,
    retrievalDistanceThreshold: options.retrievalDistanceThreshold,
  });
  const queryTarget: EmbeddingTarget = options.embeddingTarget
    ?? { provider: settings.embeddingProvider, model: settings.embeddingModel };
  const embeddingDetails = {
    collectionName: options.collectionName,
    embeddingProvider: settings.embeddingProvider,
    embeddingModel: settings.embeddingModel,
    ...(queryTarget.serviceId ? { embeddingServiceId: queryTarget.serviceId } : {}),
  };
  const reportStage = createStageReporter(options.onStage);

  try {
    const adapter = options.vectorStoreAdapter ?? vectorStoreAdapterFor(runtimeConfig);
    if (!options.collectionVerified) {
      await assertCollectionReadable((checkInput) => adapter.assertReadable(checkInput), {
        name: options.collectionName,
        timeoutMs: runtimeConfig.ragTimeoutMs,
      });
    }

    const retrievalStartedAt = Date.now();
    let embeddingStartedAt: number | null = null;
    const markEmbeddingStarted = () => {
      if (embeddingStartedAt !== null) return;
      embeddingStartedAt = Date.now();
      reportStage({ stage: "embedding" });
    };

    let queryVector: number[];
    try {
      const embeddings = getEmbeddings(runtimeConfig, queryTarget);
      // queueTimeoutMs (Settings > Load) bounds the wait in the model's queue (not a first model load); ragTimeoutMs bounds
      // the embedding. The scheduler queues and merges searches; there is no other limit in front of it.
      const queueTimeout = { startedAt: Date.now(), timeoutMs: runtimeConfig.queueTimeoutMs };
      if (options.abortSignal?.aborted) throw abortError("Request aborted before the query embedding.");
      // Aborted on client disconnect AND on timeout, so a query that gave up leaves the model's queue and is never
      // embedded.
      const controller = new AbortController();
      const forwardAbort = () => controller.abort();
      options.abortSignal?.addEventListener("abort", forwardAbort, { once: true });
      try {
        queryVector = await withTimeout(
          embedQueryWithStages(embeddings, question, {
            onWaiting: (reason) => reportStage({ stage: "queued", waitingFor: reason }),
            onStart: markEmbeddingStarted,
            signal: controller.signal,
            queueTimeout,
          }),
          runtimeConfig.ragTimeoutMs,
          "Query embedding",
          options.abortSignal,
        );
      } catch (error) {
        controller.abort();
        throw error;
      } finally {
        options.abortSignal?.removeEventListener("abort", forwardAbort);
      }
    } catch (error) {
      if (error instanceof QueueTimeoutError) throw queueTimeoutRagError("queued", error, embeddingDetails, runtimeConfig.queueTimeoutMs);
      throw toEmbeddingError(error, runtimeConfig, embeddingDetails, queryTarget, interruptionCause(error, options.abortSignal));
    }
    const embeddingFinishedAt = Date.now();
    const embeddingBeganAt = embeddingStartedAt ?? embeddingFinishedAt;

    const vectorStore = createVectorStore({
      collectionName: options.collectionName,
      runtimeConfig,
      embeddingProvider: settings.embeddingProvider,
      embeddingModel: settings.embeddingModel,
      embeddingTarget: queryTarget,
      vectorStoreAdapter: adapter,
    });

    // A search within given documents: the adapter builds its database's own filter, the store hands it to the
    // database, and the database keeps only those files' rows before it takes the closest ones.
    let scopedSourcePaths = options.sourceFiles ? sourcePathsOf(options.sourceFiles) : undefined;
    const searchVectorStore = async (filter: SearchFilter | undefined) => {
      try {
        return await withTimeout(
          // More than k, so passages left out as repeats (removeOverlappingSources) can be replaced.
          vectorStore.similaritySearchVectorWithScore(queryVector, overFetchCount(rerankCount), filter),
          runtimeConfig.ragTimeoutMs,
          "Vector store search",
          options.abortSignal,
        );
      } catch (error) {
        if (isTimeoutOrAbortError(error)) {
          throw interruptedError("Vector search", interruptionCause(error, options.abortSignal), runtimeConfig.ragTimeoutMs, embeddingDetails);
        }
        // The adapter raises the typed error (it is the file that knows its database's message); this only answers it.
        if (error instanceof EmbeddingDimensionMismatchError) {
          throw new RagQueryError(
            "EMBEDDING_DIMENSION_MISMATCH",
            `The collection was indexed with ${error.expected}-dimensional vectors, but ${settings.embeddingProvider}/${settings.embeddingModel} produces ${error.got}. Re-index this collection.`,
            409,
            { ...embeddingDetails, expectedDimensions: error.expected, gotDimensions: error.got },
          );
        }
        // What is left goes out as it is: a store that cannot be reached (`VectorStoreUnreachableError`, the typed
        // error the adapter raises for it — no message is read here; the central handler answers it 503
        // MODEL_BACKPRESSURE through `vectorStoreErrorToRagQueryError`), a rate limit, a rejected key.
        throw error;
      }
    };
    /**
     * A search limited to documents, on a list of stored paths.
     *
     * One list is one file filter, which is one database call, and its length is held to the setting `maxSearchFiles`
     * like every other length of a search: that is the bound a request is refused over and the longest list every
     * adapter is tested with (`files-200` in test/helpers/vectorStoreConformance.ts). The documents a request names
     * are already within it (`resolveSearchFiles` refuses the rest), but the second search below adds the paths the
     * index stores the same documents under, and one document can be stored under several roots — an index built by
     * more than one server, or copied from one to another — so that list can be longer. It is then searched in
     * batches of `maxSearchFiles` paths and the closest `overFetchCount` of all the batches are kept, which is the
     * answer one filter over the whole list gives: the chunks closest of all are among the closest of each batch,
     * since every batch asks for that many or more. One batch is one call, exactly as it was.
     */
    /**
     * The adapter's own filter of the file list and the metadata conditions together. A collection indexed before
     * metadata filtering existed raises the adapter's typed error; the answer is the re-index one, in the words of
     * the other re-index answers of this pipeline (the dimension mismatch above).
     */
    const buildSearchFilter = async (sourcePaths?: readonly string[]) => {
      // Nothing to filter by: no adapter call at all — the search runs without a filter argument, exactly as a
      // whole-collection search always did (an adapter's filter build can cost a round-trip of its own).
      if (!sourcePaths && !options.metadataFilter) return undefined;
      try {
        return await adapter.searchFilter({
          collectionName: options.collectionName,
          ...(sourcePaths ? { sourcePaths: [...sourcePaths] } : {}),
          ...(options.metadataFilter ? { metadata: options.metadataFilter } : {}),
        });
      } catch (error) {
        if (error instanceof MetadataFilterNotSupportedError) {
          throw new RagQueryError(
            "METADATA_FILTER_NEEDS_REINDEX",
            "This collection was indexed before metadata filtering existed, so its metadata cannot be searched. Re-index this collection to use metadata filters.",
            409,
            { collectionName: error.collectionName },
          );
        }
        throw error;
      }
    };
    const searchScopedPaths = async (sourcePaths: readonly string[]) => {
      const batch = Math.max(1, runtimeConfig.maxSearchFiles);
      if (sourcePaths.length <= batch) {
        return searchVectorStore(await buildSearchFilter(sourcePaths));
      }
      const found: Array<[Document, number]> = [];
      for (let start = 0; start < sourcePaths.length; start += batch) {
        found.push(...await searchVectorStore(
          await buildSearchFilter(sourcePaths.slice(start, start + batch)),
        ));
      }
      return found.sort((left, right) => left[1] - right[1]).slice(0, overFetchCount(rerankCount));
    };
    reportStage({ stage: "searching" });
    const searchStartedAt = Date.now();
    let docsWithScores = scopedSourcePaths
      ? await searchScopedPaths(scopedSourcePaths)
      : await searchVectorStore(await buildSearchFilter());

    // A search within given documents that found no chunk at all: the collection may hold none of them, or the
    // index may hold them under the paths of the root it was built in — the same documents under another spelling
    // of the same folder (the Docker stack sees this repository's ./data as /app/data), another checkout, a folder
    // that moved. The second is not "nothing here": the search runs again on the paths the index itself stores, so
    // the named documents' chunks come back whatever root wrote them. Only when the index holds no chunk of them
    // under any path is the re-index answer the honest one. The read of stored paths happens here and only here,
    // so a search that finds chunks never pays for it.
    if (options.sourceFiles && docsWithScores.length === 0) {
      const underAnotherRoot = await documentsStoredUnderAnotherRoot(adapter, runtimeConfig, {
        collectionName: options.collectionName,
        scope: options.sourceFiles,
        abortSignal: options.abortSignal,
        requestId: options.context?.requestId,
      });
      if (underAnotherRoot.length > 0) {
        const storedPaths = underAnotherRoot.flatMap((entry) => entry.storedPaths);
        scopedSourcePaths = [...(scopedSourcePaths ?? []), ...storedPaths];
        const found = await searchScopedPaths(scopedSourcePaths);
        if (found.length > 0) {
          docsWithScores = found;
          logStep(`files search ran on the paths the index stores; collection=${options.collectionName}; documents=${underAnotherRoot.length}; chunks=${found.length}; reqId=${options.context?.requestId || "-"}`);
        } else {
          // The index holds the documents' names under another root and none of their chunks: nothing to search.
          throw rootMismatchError(underAnotherRoot.map((entry) => entry.document));
        }
      }
    }

    const toSource = (doc: Document, distanceScore: number | undefined, keywordRank?: number): RagSource => chunkToSource(doc, options.runtimeConfig, distanceScore, keywordRank);
    const vectorSorted = [...docsWithScores].sort((left, right) => left[1] - right[1]);
    let ranked: RagSource[];
    let keyword: KeywordInfo | undefined;
    let keywordSearchMs: number | undefined;
    if (options.hybrid) {
      const keywordStartedAt = Date.now();
      const weight = options.hybrid.weight ?? KEYWORD_WEIGHT_DEFAULT;
      const vectorDocs: Document[] = vectorSorted.map(([doc, distance]) => new Document({
        id: `${String(doc.metadata.documentId)}:${String(doc.metadata.chunkIndex)}`,
        pageContent: doc.pageContent,
        metadata: { ...doc.metadata, [CHUNK_DISTANCE_KEY]: distance },
      }));
      let fused = vectorDocs;
      let outcome: KeywordOutcome;
      let keywordError: unknown;
      if (!options.keywordIndex) {
        outcome = { applied: false, reason: "keyword_index_missing", matches: 0 };
      } else {
        const fetchChunks = options.fetchKeywordChunks ?? ((fetchInput: Parameters<KeywordChunkFetcher>[0]) => adapter.distancesByIds({
          collectionName: fetchInput.collectionName,
          queryVector: fetchInput.queryVector,
          ids: fetchInput.ids,
          timeoutMs: fetchInput.timeoutMs ?? runtimeConfig.ragTimeoutMs,
          signal: fetchInput.signal,
        }));
        // The vector search already has these chunks with their distance (CHUNK_DISTANCE_KEY): only keyword-only
        // hits need a Chroma query, and when there are none the query is skipped.
        const vectorById = new Map<string, Document>(vectorDocs.map((doc) => [chunkKey(doc), doc]));
        const retriever = new SqliteKeywordRetriever({
          index: options.keywordIndex,
          physicalCollection: options.collectionName,
          // The same number of candidates the vector search fetched.
          limit: overFetchCount(rerankCount),
          // The same files the vector search was limited to (the keyword rows carry the same stored sourcePath),
          // and the same bound on how many of them one statement carries.
          sourcePaths: scopedSourcePaths,
          maxSourcePathsPerQuery: runtimeConfig.maxSearchFiles,
          fetchByIds: async (ids) => {
            const known: Document[] = [];
            const missing: string[] = [];
            for (const id of ids) {
              const doc = vectorById.get(id);
              if (doc) known.push(doc);
              else missing.push(id);
            }
            if (missing.length === 0) return known;
            const loaded = await fetchChunks({
              collectionName: options.collectionName,
              queryVector,
              ids: missing,
              runtimeConfig,
              timeoutMs: runtimeConfig.ragTimeoutMs,
              signal: options.abortSignal,
            });
            // A keyword-only hit is a chunk the vector search did not return, so its own filter never saw it. The
            // keyword index stores no metadata (the schema does not change for this: re-indexing every collection
            // for a filter few searches use costs more than the check), so the metadata conditions are checked
            // here, on the chunk the store answers with. The price is the documented one: keyword candidates that
            // fail the check are gone rather than replaced, so a hybrid search with a narrow metadata filter can
            // fuse fewer keyword hits than its limit — never wrong ones.
            const admitted = options.metadataFilter
              ? loaded.filter((doc) => matchesMetadataFilter(doc.metadata as Record<string, unknown>, options.metadataFilter))
              : loaded;
            return [...known, ...admitted];
          },
        });
        try {
          ({ docs: fused, outcome } = await fuseWithKeywords({ question, vectorDocs, keywordRetriever: retriever, keywordWeight: weight }));
        } catch (error) {
          // A keyword search that breaks never fails the search: vector order stays (only the client's abort ends it).
          if (options.abortSignal?.aborted) {
            throw interruptedError("Vector search", "client_closed", runtimeConfig.ragTimeoutMs, embeddingDetails);
          }
          logStep(`keyword search failed; collection=${options.collectionName}; reqId=${options.context?.requestId || "-"}; error=${errorMessage(error)}`);
          fused = vectorDocs;
          outcome = { applied: false, reason: "failed", matches: 0 };
          keywordError = error;
        }
      }
      keyword = { ...outcome, weight };
      keywordSearchMs = Date.now() - keywordStartedAt;
      if (options.audit) {
        // Like the reranker: a failed keyword search leaves its error (bounded) in the audit row.
        options.audit.keyword = {
          applied: outcome.applied,
          ...(outcome.reason ? { reason: outcome.reason } : {}),
          matches: outcome.matches,
          ...(keywordError !== undefined ? { error: auditSafeText(errorMessage(keywordError), 300) } : {}),
        };
      }
      ranked = fused.map((doc) => {
        const distance = doc.metadata[CHUNK_DISTANCE_KEY];
        const keywordRank = doc.metadata.keywordRank;
        return toSource(
          doc,
          typeof distance === "number" ? distance : undefined,
          typeof keywordRank === "number" ? keywordRank : undefined,
        );
      });
    } else {
      ranked = vectorSorted.map(([doc, distanceScore]) => toSource(doc, distanceScore));
    }
    // Repeated texts first, then the threshold on every passage (also those only the keyword search found).
    const distinctAll = removeOverlappingSources(ranked);
    const withinThreshold = (source: RagSource) => (
      source.distanceScore ?? Number.POSITIVE_INFINITY
    ) <= settings.retrievalDistanceThreshold;
    const distinct = distinctAll.filter(withinThreshold);
    // What the threshold cost: passages that would have made the result (first k, or the reranker's pool).
    const leftOut = distinctAll.slice(0, rerankCount).filter((source) => !withinThreshold(source));
    const thresholdLeftOut = leftOut.length;
    const leftOutDistances = leftOut.map((source) => source.distanceScore).filter((value): value is number => typeof value === "number");
    const nearestLeftOutDistance = leftOutDistances.length > 0 ? Math.min(...leftOutDistances) : undefined;
    const searchFinishedAt = Date.now();

    // MMR diversity: the over-fetched candidates are re-picked by Maximal Marginal Relevance, so the first k
    // passages are not near-copies of one passage. The picks are the whole result when there is no reranker
    // (k passages, in pick order: the closest first, then the best relevance-against-resemblance trade-offs);
    // with a reranker they are the pool it scores (its candidate count of them), so it orders a varied set
    // instead of variations of one passage. The vectors come from the store itself (one read of the candidates'
    // rows) — never a re-embedding. A failure keeps the over-fetched order; it never fails the search.
    let selectionPool = distinct;
    let mmr: MmrInfo | undefined;
    if (options.mmr) {
      const lambda = options.mmr.lambda ?? MMR_LAMBDA_DEFAULT;
      const selectCount = options.rerank ? rerankCount : k;
      try {
        const fetchIds: string[] = [];
        const fetchPositions: number[] = [];
        const poolVectors: (number[] | null)[] = [];
        distinct.forEach((source, index) => {
          if (source.documentId !== undefined && source.chunkIndex !== undefined) {
            fetchIds.push(`${source.documentId}:${source.chunkIndex}`);
            fetchPositions.push(index);
          }
          poolVectors.push(null);
        });
        const stored = fetchIds.length > 0
          ? await adapter.openIndexReader(options.collectionName).getChunks(fetchIds, options.abortSignal)
          : new Map<string, never>();
        fetchPositions.forEach((poolIndex, position) => {
          poolVectors[poolIndex] = stored.get(fetchIds[position]!)?.embedding ?? null;
        });
        const picks = mmrPickIndexes({ queryVector, poolVectors, lambda, count: selectCount });
        const pickedPositions = new Set(picks);
        // A candidate whose vector the store did not answer cannot take part in the trade-off; it is appended
        // in its own order after the picks, so a partial read drops nothing the search found.
        const unpicked = distinct.filter((_, index) => !pickedPositions.has(index));
        selectionPool = [...picks.map((index) => distinct[index]!), ...unpicked].slice(0, selectCount);
        mmr = { applied: true, lambda, candidates: distinct.length, selected: picks.length };
      } catch (error) {
        if (options.abortSignal?.aborted) {
          throw interruptedError("MMR selection", "client_closed", runtimeConfig.ragTimeoutMs, embeddingDetails);
        }
        logStep(`MMR selection failed; collection=${options.collectionName}; reqId=${options.context?.requestId || "-"}; error=${errorMessage(error)}`);
        mmr = { applied: false, lambda, candidates: distinct.length, selected: 0, reason: "failed" };
      }
      if (options.audit) {
        options.audit.mmr = mmr;
      }
    }
    const selectionFinishedAt = Date.now();

    let sources = selectionPool.slice(0, k);
    let rerank: RerankInfo | undefined;
    if (options.rerank) {
      const pool = selectionPool.slice(0, rerankCount);
      if (pool.length > 0) reportStage({ stage: "reranking" });
      let outcome: RerankOutcome;
      try {
        outcome = pool.length === 0 ? { applied: true, scores: [] } : await (options.rerankRunner ?? rerankTexts)({
          model: options.rerank.model,
          query: question,
          texts: pool.map((source) => source.content),
          cacheDir: runtimeConfig.embedding.cacheDir,
          threads: runtimeConfig.embedding.builtinThreads,
          queueTimeoutMs: runtimeConfig.queueTimeoutMs,
          timeoutMs: runtimeConfig.ragTimeoutMs,
          signal: options.abortSignal,
          fairnessKey: options.context?.tenantId,
        });
      } catch (error) {
        // Only the client's own abort ends up here: a reranker that cannot score falls back instead.
        throw interruptedError("Reranking", interruptionCause(error, options.abortSignal), runtimeConfig.ragTimeoutMs, embeddingDetails);
      }
      if (outcome.applied) {
        const minScore = options.rerank.minScore ?? null;
        const scores = outcome.scores;
        sources = pool
          .map((source, index) => ({ ...source, rerankScore: scores[index] }))
          .sort((left, right) => right.rerankScore - left.rerankScore)
          .filter((source) => minScore === null || source.rerankScore >= minScore)
          .slice(0, k);
      }
      rerank = {
        model: options.rerank.model,
        applied: outcome.applied,
        ...(outcome.applied ? {} : { reason: outcome.reason }),
        candidates: pool.length,
      };
      if (options.audit) {
        // A skipped rerank kept vector order: the audit row says why (and the model's error, bounded).
        options.audit.rerank = { ...rerank, ...(!outcome.applied && outcome.error ? { error: auditSafeText(String(outcome.error), 300) } : {}) };
      }
    }

    const rerankFinishedAt = Date.now();

    // Neighbouring passages: the chunks around each passage found, in the same file. `sources` stays the passages
    // found (each with its context range); `context` holds the merged passages. A failed load never fails the search.
    let neighbourInfo: NeighbourInfo | undefined;
    let neighbourContext: ContextPassage[] | undefined;
    let neighboursMs: number | undefined;
    if (options.neighbours && sources.length > 0) {
      reportStage({ stage: "neighbours" });
      try {
        const added = await addNeighbouringPassages({
          sources,
          window: options.neighbours.window,
          collectionName: options.collectionName,
          runtimeConfig,
          remainingChars: null,
          fetchChunks: options.fetchNeighbourChunks,
          vectorStoreAdapter: adapter,
          signal: options.abortSignal,
          requestId: options.context?.requestId,
        });
        sources = added.responseSources;
        neighbourInfo = added.info;
        neighbourContext = added.context;
        neighboursMs = added.ms;
      } catch {
        // Only the client's own abort is rethrown by addNeighbouringPassages.
        throw interruptedError("Neighbouring passages", "client_closed", runtimeConfig.ragTimeoutMs, embeddingDetails);
      }
      if (options.audit) {
        options.audit.neighbours = { applied: neighbourInfo.applied, window: neighbourInfo.window, added: neighbourInfo.added };
      }
    }

    const finishedAt = Date.now();
    const retrievalMs = finishedAt - retrievalStartedAt;
    const totalMs = finishedAt - startedAt;
    const timings: RetrievalTimings = {
      queueMs: embeddingBeganAt - retrievalStartedAt,
      embeddingMs: embeddingFinishedAt - embeddingBeganAt,
      searchMs: (searchFinishedAt - searchStartedAt) - (keywordSearchMs ?? 0),
      ...(keywordSearchMs !== undefined ? { keywordSearchMs } : {}),
      ...(options.mmr ? { mmrMs: selectionFinishedAt - searchFinishedAt } : {}),
      ...(options.rerank ? { rerankMs: rerankFinishedAt - selectionFinishedAt } : {}),
      ...(neighboursMs !== undefined ? { neighboursMs } : {}),
      totalMs,
    };

    if (options.audit) {
      Object.assign(options.audit, {
        k,
        sourceCount: sources.length,
        ...topScores(sources),
        thresholdLeftOut,
        timings,
      });
    }

    return {
      distanceScoreThreshold: settings.retrievalDistanceThreshold,
      thresholdLeftOut,
      ...(thresholdLeftOut > 0 && typeof nearestLeftOutDistance === "number" ? { nearestLeftOutDistance } : {}),
      sources,
      ...(mmr ? { mmr } : {}),
      ...(rerank ? { rerank } : {}),
      ...(keyword ? { keyword } : {}),
      ...(neighbourInfo ? { neighbours: neighbourInfo } : {}),
      ...(neighbourContext ? { context: neighbourContext } : {}),
      timings,
    };
  } catch (error) {
    if (options.audit) Object.assign(options.audit, failureCause(error));
    throw error;
  }
}

export async function answerQuestion(question: string, options: {
  collectionId?: string;
  collectionName: string;
  runtimeConfig: ResolvedConfig;
  retrievalK?: number;
  /** See retrieveSources: the documents the answer is grounded in; absent = the whole collection. */
  sourceFiles?: SearchFileScope;
  /** See retrieveSources: the metadata conditions the searched chunks satisfy. */
  metadataFilter?: NormalizedMetadataFilter;
  embeddingProvider: EmbeddingProvider;
  embeddingModel: string;
  embeddingTarget?: EmbeddingTarget;
  /** The tenant's chat LLM (resolveChatTarget); defaults to no chat target (noChatTarget()). */
  chatTarget?: ChatTarget;
  /** The collection's resolved system prompt (resolveSystemPrompt in systemPrompts.ts); defaults to the built-in one. */
  systemPrompt?: string;
  retrievalDistanceThreshold?: number;
  context?: RequestContext;
  abortSignal?: AbortSignal;
  /** See retrieveSources: filled for the request's one audit row. */
  audit?: RagAuditDetails;
  /** Called as the request moves through its stages (text/event-stream clients). */
  onStage?: StageListener;
  /** See retrieveSources: the physical collection was already checked. */
  collectionVerified?: boolean;
  /** See retrieveSources: the collection's reranker. */
  rerank?: RerankSettings;
  rerankRunner?: RerankRunner;
  /** See retrieveSources: the collection's hybrid search, the keyword index and the chunk fetcher. */
  hybrid?: HybridSettings;
  keywordIndex?: KeywordIndex;
  fetchKeywordChunks?: KeywordChunkFetcher;
  /** The collection's neighbouring passages and the chunk loader (tests inject a fake). */
  neighbours?: NeighbourSettings;
  fetchNeighbourChunks?: NeighbourChunkFetcher;
  /** See retrieveSources: the vector store adapter. */
  vectorStoreAdapter?: VectorStoreAdapter;
  /** See retrieveSources: totalMs counts from the start of the HTTP request. */
  requestStartedAt?: number;
}): Promise<{
  answer: string;
  embeddingProvider: EmbeddingProvider;
  embeddingModel: string;
  chatModel: string;
  chatServiceId: string;
  distanceScoreThreshold: number;
  /** See RetrievalResult (optional only so test doubles can leave them out). */
  thresholdLeftOut?: number;
  nearestLeftOutDistance?: number;
  sources: RagSource[];
  /** Only when the collection has a reranker. */
  rerank?: RerankInfo;
  /** Only when the collection has hybrid search. */
  keyword?: KeywordInfo;
  /** Only when the collection has neighbouring passages on. */
  neighbours?: NeighbourInfo;
  /** Only when neighbouring passages were applied: exactly the passages the chat model read. */
  context?: ContextPassage[];
  /** Always set by answerQuestion (optional only so test doubles can leave it out). */
  timings?: QueryTimings;
}> {
  const runtimeConfig = options.runtimeConfig;
  const startedAt = options.requestStartedAt ?? Date.now();
  const chatTarget = options.chatTarget ?? noChatTarget();
  if (!isChatTargetReady(chatTarget)) {
    throw new RagQueryError("CHAT_NOT_CONFIGURED", chatNotConfiguredMessage(chatTarget), 503);
  }
  const settings = {
    ...resolveCollectionRuntimeSettings(runtimeConfig, {
      embeddingProvider: options.embeddingProvider,
      embeddingModel: options.embeddingModel,
      retrievalDistanceThreshold: options.retrievalDistanceThreshold,
    }),
    chatModel: chatTarget.model,
  };
  const k = options.retrievalK ?? runtimeConfig.retrievalK;
  const reportStage = createStageReporter(options.onStage);
  logStep(`query started; chatModel=${settings.chatModel}; k=${k}; reqId=${options.context?.requestId || "-"}`);
  /** Adds what a failed query learned to its audit row (the HTTP request log writes the row and the error code). */
  const auditQueryFailure = (error: unknown) => {
    if (!options.audit) return;
    Object.assign(options.audit, failureCause(error));
    // A question the documents could not answer: the signal to look for gaps in them.
    if (error instanceof RagQueryError && NO_ANSWER_CODES.has(error.code)) options.audit.answered = false;
  };

  logStep(`retrieval started; reqId=${options.context?.requestId || "-"}`);
  const retrievalStartedAt = Date.now();
  let retrieval: Awaited<ReturnType<typeof retrieveSources>>;
  try {
    retrieval = await retrieveSources(question, {
      collectionName: options.collectionName,
      collectionId: options.collectionId,
      k,
      sourceFiles: options.sourceFiles,
      metadataFilter: options.metadataFilter,
      runtimeConfig,
      embeddingProvider: settings.embeddingProvider,
      embeddingModel: settings.embeddingModel,
      embeddingTarget: options.embeddingTarget,
      retrievalDistanceThreshold: settings.retrievalDistanceThreshold,
      context: options.context,
      abortSignal: options.abortSignal,
      audit: options.audit,
      onStage: reportStage,
      collectionVerified: options.collectionVerified,
      rerank: options.rerank,
      rerankRunner: options.rerankRunner,
      hybrid: options.hybrid,
      keywordIndex: options.keywordIndex,
      fetchKeywordChunks: options.fetchKeywordChunks,
      vectorStoreAdapter: options.vectorStoreAdapter,
    });
  } catch (error) {
    auditQueryFailure(error);
    throw error;
  }
  const retrievalElapsedMs = Date.now() - retrievalStartedAt;
  const retrievedSources = retrieval.sources;

  // What the threshold left out (see RetrievalResult), passed on to the answer and to the no-answer details.
  const leftOutFields = {
    ...(retrieval.thresholdLeftOut !== undefined ? { thresholdLeftOut: retrieval.thresholdLeftOut } : {}),
    ...(retrieval.nearestLeftOutDistance !== undefined ? { nearestLeftOutDistance: retrieval.nearestLeftOutDistance } : {}),
  };
  const nearestLeftOutDistance = retrieval.nearestLeftOutDistance;

  if (retrievedSources.length === 0) {
    if (options.audit) Object.assign(options.audit, { retrievedCount: 0, chatModel: settings.chatModel });
    const error = new RagQueryError(
      "NO_RELEVANT_CONTEXT",
      `No retrieved chunks remained under the configured distance threshold (${retrieval.distanceScoreThreshold}).`
        + (nearestLeftOutDistance !== undefined ? ` The nearest passage was ${Number(nearestLeftOutDistance.toFixed(4))} away.` : ""),
      422,
      {
        question,
        retrievalK: k,
        distanceScoreThreshold: retrieval.distanceScoreThreshold,
        ...leftOutFields,
        embeddingModel: settings.embeddingModel,
        chatModel: settings.chatModel,
      },
    );
    auditQueryFailure(error);
    throw error;
  }

  const instructions = options.systemPrompt || BUILTIN_SYSTEM_PROMPT;
  const sources = selectSourcesForGeneration(retrievedSources, runtimeConfig, instructions);
  if (options.audit) {
    // The passages found, those given to the model (the context cap may leave some out), and who answers.
    Object.assign(options.audit, {
      retrievedCount: retrievedSources.length,
      sourceCount: sources.length,
      chatServiceId: chatTarget.connection.serviceId,
      chatModel: settings.chatModel,
    });
  }
  logStep(
    `retrieval finished; retrievedSources=${retrievedSources.length}; generationSources=${sources.length}; elapsedMs=${Date.now() - startedAt}`,
  );

  // Neighbouring passages: the chunks around each passage found, in the same file, go into the context too;
  // `sources` in the response stays the passages found. A failed load never fails the answer.
  let contextSources = sources;
  let responseSources = sources;
  let neighbourInfo: NeighbourInfo | undefined;
  let neighbourContext: ContextPassage[] | undefined;
  let neighboursMs: number | undefined;
  if (options.neighbours) {
    reportStage({ stage: "neighbours" });
    const budget = estimateGenerationContextCharBudget(runtimeConfig, instructions.length);
    const used = sources.reduce((sum, source) => sum + formatContext([source]).length + 6, 0);
    try {
      const added = await addNeighbouringPassages({
        sources,
        window: options.neighbours.window,
        collectionName: options.collectionName,
        runtimeConfig,
        remainingChars: budget === null ? null : Math.max(0, budget - used),
        fetchChunks: options.fetchNeighbourChunks,
        vectorStoreAdapter: options.vectorStoreAdapter,
        signal: options.abortSignal,
        requestId: options.context?.requestId,
      });
      contextSources = added.contextSources;
      responseSources = added.responseSources;
      neighbourInfo = added.info;
      neighbourContext = added.context;
      neighboursMs = added.ms;
    } catch {
      // Only the client's own abort is rethrown by addNeighbouringPassages.
      const interrupted = interruptedError("Neighbouring passages", "client_closed", runtimeConfig.ragTimeoutMs, {
        embeddingModel: settings.embeddingModel,
        chatModel: settings.chatModel,
      });
      auditQueryFailure(interrupted);
      throw interrupted;
    }
    if (options.audit) {
      options.audit.neighbours = { applied: neighbourInfo.applied, window: neighbourInfo.window, added: neighbourInfo.added };
    }
  }

  const systemPrompt = buildSystemPrompt(contextSources, instructions);
  // Created only when generation is actually needed (after the no-context checks).
  const model = createChatModel(runtimeConfig, { target: chatTarget });

  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  // Set by RAGStation's own step timer (not by the client), to tell a step timeout from a closed connection.
  const stepTimer = new AbortController();
  if (options.abortSignal) {
    if (options.abortSignal.aborted) {
      const error = interruptedError("Chat generation", "client_closed", runtimeConfig.ragTimeoutMs, {
        embeddingModel: settings.embeddingModel,
        chatModel: settings.chatModel,
      });
      auditQueryFailure(error);
      throw error;
    }
    options.abortSignal.addEventListener("abort", onParentAbort);
  }

  // ragTimeoutMs bounds the generation itself, so the timer starts once a slot is free.
  let timer: NodeJS.Timeout | undefined;

  try {
    logStep(`chat generation started; timeoutMs=${runtimeConfig.ragTimeoutMs}; reqId=${options.context?.requestId || "-"}`);
    
    const semaphore = getGenerationSemaphore(chatTarget);
    const generationQueuedAt = Date.now();
    let generationStartedAt: number | null = null;
    let response;

    try {
      response = await semaphore.run(
        () => {
          generationStartedAt = Date.now();
          reportStage({ stage: "generating" });
          timer = setTimeout(() => {
            stepTimer.abort();
            controller.abort(timeoutError("RAG query while waiting for the chat model", runtimeConfig.ragTimeoutMs));
          }, runtimeConfig.ragTimeoutMs);
          return withTimeout(
            model.invoke(
              [new SystemMessage(systemPrompt), new HumanMessage(question)],
              { signal: controller.signal },
            ),
            runtimeConfig.ragTimeoutMs,
            "Chat generation",
            controller.signal,
          );
        },
        runtimeConfig.queueTimeoutMs,
        {
          abortSignal: controller.signal,
          onQueued: () => reportStage({ stage: "generation_queued", waitingFor: "other_requests" }),
          fairnessKey: options.context?.tenantId,
        },
      );
    } catch (error) {
      if (error instanceof QueueTimeoutError) {
        throw queueTimeoutRagError("generation_queued", error, {
          embeddingModel: settings.embeddingModel,
          chatModel: settings.chatModel,
        }, runtimeConfig.queueTimeoutMs);
      }
      const interruption = { cause: interruptionCause(error, options.abortSignal, stepTimer.signal), stepTimeoutMs: runtimeConfig.ragTimeoutMs };
      if (isTimeoutOrAbortError(error)) {
        throw interruptedError("Chat generation", interruption.cause, interruption.stepTimeoutMs, {
          embeddingModel: settings.embeddingModel,
          chatModel: settings.chatModel,
          chatServiceId: chatTarget.connection.serviceId,
        });
      }
      throw toChatGenerationError(error, chatTarget, settings, interruption);
    }
    
    const generationFinishedAt = Date.now();
    const generationBeganAt = generationStartedAt ?? generationFinishedAt;
    const generationElapsedMs = generationFinishedAt - generationBeganAt;
    const totalMs = generationFinishedAt - startedAt;
    const timings: QueryTimings = {
      queueMs: retrieval.timings.queueMs,
      embeddingMs: retrieval.timings.embeddingMs,
      searchMs: retrieval.timings.searchMs,
      ...(retrieval.timings.keywordSearchMs !== undefined ? { keywordSearchMs: retrieval.timings.keywordSearchMs } : {}),
      ...(retrieval.timings.rerankMs !== undefined ? { rerankMs: retrieval.timings.rerankMs } : {}),
      ...(neighboursMs !== undefined ? { neighboursMs } : {}),
      generationQueueMs: generationBeganAt - generationQueuedAt,
      generationMs: generationElapsedMs,
      totalMs,
    };
    logStep(`chat generation finished; totalElapsedMs=${totalMs}; retrievalMs=${retrievalElapsedMs}; generationMs=${generationElapsedMs}; reqId=${options.context?.requestId || "-"}`);

    if (options.audit) {
      // Spent also when the model then finds no answer: tokens and timings go in either way.
      const tokens = tokenUsage(response);
      Object.assign(options.audit, { timings, ...(tokens ? { tokens } : {}) });
    }

    const rawAnswer = contentToString(response.content).trim();

    if (rawAnswer.length === 0) {
      throw new RagQueryError(
        "EMPTY_MODEL_RESPONSE",
        `Chat model ${settings.chatModel} returned an empty response.`,
        502,
        {
          question,
          model: settings.chatModel,
          embeddingModel: settings.embeddingModel,
          chatModel: settings.chatModel,
        },
      );
    }

    // Small models often decorate the signal (bold, missing underscores) or append it to an answer.
    const answer = stripNoAnswerSignal(rawAnswer);

    if (answer.length === 0 || isNoAnswerSignal(answer)) {
      throw new RagQueryError(
        "ANSWER_NOT_IN_RETRIEVED_CONTEXT",
        "Retrieved chunks were found, but they did not contain grounded evidence needed to answer the question.",
        422,
        {
          question,
          retrievedSourceCount: retrievedSources.length,
          generationSourceCount: sources.length,
          distanceScoreThreshold: retrieval.distanceScoreThreshold,
          ...leftOutFields,
          retrievedSources: summarizeSourcesForError(retrievedSources),
          embeddingModel: settings.embeddingModel,
          chatModel: settings.chatModel,
        },
      );
    }

    if (options.audit) options.audit.answered = true;

    return {
      answer,
      embeddingProvider: settings.embeddingProvider,
      embeddingModel: settings.embeddingModel,
      chatModel: settings.chatModel,
      chatServiceId: chatTarget.connection.serviceId,
      distanceScoreThreshold: retrieval.distanceScoreThreshold,
      ...leftOutFields,
      sources: responseSources,
      ...(retrieval.rerank ? { rerank: retrieval.rerank } : {}),
      ...(retrieval.keyword ? { keyword: retrieval.keyword } : {}),
      ...(neighbourInfo ? { neighbours: neighbourInfo } : {}),
      ...(neighbourContext ? { context: neighbourContext } : {}),
      timings,
    };
  } catch (error) {
    auditQueryFailure(error);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    if (options.abortSignal) {
      options.abortSignal.removeEventListener("abort", onParentAbort);
    }
  }
}
