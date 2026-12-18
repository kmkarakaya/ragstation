import { Embeddings } from "@langchain/core/embeddings";
import type { RagCollection } from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import {
  checkOpenAICompatibleProvider,
  PLACEHOLDER_API_KEY,
  type FetchLike,
} from "../providers/openaiCompatible.js";
import { BuiltinEmbeddings, isBuiltinModelCached, type QueryEmbeddingHooks } from "./builtin.js";
import { createOpenAICompatibleBackend, OpenAICompatibleEmbeddings } from "./openaiCompatibleEmbeddings.js";
import {
  clearEmbeddingSchedulers,
  EmbeddingScheduler,
  embeddingSchedulers,
  getEmbeddingScheduler,
  getServiceDocumentSlots,
  type DocumentRequestOptions,
  type EmbeddingSchedulerStatus,
} from "./scheduler.js";
import type { QueryEmbeddingCacheStats } from "./queryCache.js";
import {
  BUILTIN_EMBEDDING_BATCH_SIZE,
  DEFAULT_BUILTIN_EMBEDDING_MODEL,
  OPENAI_COMPATIBLE_EMBEDDING_BATCH_SIZE,
  builtinEmbeddingModelIds,
  isCatalogEmbeddingModel,
  getBuiltinEmbeddingModelSpec,
  type EmbeddingProvider,
} from "./models.js";

export { EmbeddingHttpError, OpenAICompatibleEmbeddings } from "./openaiCompatibleEmbeddings.js";
export { BuiltinModelLoadError, builtinModelRuntimeStates, clearLoadedBuiltinModels, closeBuiltinModels, isBuiltinModelCached } from "./builtin.js";
export { QueryEmbeddingCache } from "./queryCache.js";
export type { QueryEmbeddingCacheStats } from "./queryCache.js";
export type { BuiltinModelRuntimeState, EmbeddingWaitReason, QueryEmbeddingHooks } from "./builtin.js";
export * from "./models.js";

/** A resolved connection to an OpenAI-compatible embedding API. */
export type EmbeddingConnection = {
  serviceId: string;
  baseUrl: string;
  apiKey?: string;
  /** Index calls in flight at once on this service (its operator's setting); default 1. */
  maxParallelRequests?: number;
  /** Changes whenever the URL or key changes, so cached clients and checks are never reused for a new setting. */
  version: string;
};

/** The embedding a collection is indexed with (and must be queried with). */
export type EmbeddingTarget = {
  provider: EmbeddingProvider;
  model: string;
  /** openai-compatible: the embedding service (a registered service id); required, never implied. */
  serviceId?: string | null;
  /**
   * The resolved connection (see resolveEmbeddingTarget). undefined or null = no usable connection (for example a
   * deleted service): the target must be resolved first.
   */
  connection?: EmbeddingConnection | null;
  /** Why connection is null; shown in the not-configured error. */
  connectionError?: string;
};

const NOT_CONFIGURED_MESSAGE = "No embedding service is configured for this collection: add one in the admin panel "
  + "(Embedding services, or POST /v1/admin/embedding-services) and choose it for the collection.";

/** Thrown when an openai-compatible collection has no usable embedding service. */
export class EmbeddingProviderNotConfiguredError extends Error {
  constructor(message: string = NOT_CONFIGURED_MESSAGE) {
    super(message);
    this.name = "EmbeddingProviderNotConfiguredError";
  }
}

/** The embedding a collection's active index was built with (reads must use exactly this). */
export function activeEmbeddingTarget(
  collection: Pick<
    RagCollection,
    "embeddingProvider" | "embeddingModel" | "activeEmbeddingProvider" | "activeEmbeddingModel" | "embeddingServiceId" | "activeEmbeddingServiceId"
  >,
): EmbeddingTarget {
  const hasActive = Boolean(collection.activeEmbeddingProvider);
  return {
    provider: collection.activeEmbeddingProvider ?? collection.embeddingProvider,
    model: collection.activeEmbeddingModel ?? collection.embeddingModel,
    serviceId: hasActive ? collection.activeEmbeddingServiceId ?? null : collection.embeddingServiceId ?? null,
  };
}

/** The embedding a collection's next re-index will use. */
export function desiredEmbeddingTarget(
  collection: Pick<RagCollection, "embeddingProvider" | "embeddingModel" | "embeddingServiceId">,
): EmbeddingTarget {
  return {
    provider: collection.embeddingProvider,
    model: collection.embeddingModel,
    serviceId: collection.embeddingServiceId ?? null,
  };
}

/** The embedding of a new collection that names none: the built-in model (no setup, nothing leaves the server). */
export function defaultEmbeddingTarget(): EmbeddingTarget {
  return { provider: "builtin", model: DEFAULT_BUILTIN_EMBEDDING_MODEL };
}

/** The connection an openai-compatible target uses: the one resolveEmbeddingTarget found, never a fallback. */
export function connectionForTarget(_runtimeConfig: ResolvedConfig, target: EmbeddingTarget): EmbeddingConnection | null {
  return target.connection ?? null;
}

function notConfiguredError(target: EmbeddingTarget): EmbeddingProviderNotConfiguredError {
  return new EmbeddingProviderNotConfiguredError(target.connectionError ?? NOT_CONFIGURED_MESSAGE);
}

function createOpenAICompatibleEmbeddings(
  runtimeConfig: ResolvedConfig,
  target: EmbeddingTarget,
  fetchImpl?: FetchLike,
  schedulerKey?: string,
): OpenAICompatibleEmbeddings {
  const connection = connectionForTarget(runtimeConfig, target);
  if (!connection) {
    throw notConfiguredError(target);
  }

  const backend = createOpenAICompatibleBackend({
    model: target.model,
    baseUrl: connection.baseUrl,
    apiKey: connection.apiKey ?? PLACEHOLDER_API_KEY,
    timeoutMs: runtimeConfig.ragTimeoutMs,
    fetch: fetchImpl,
  });
  const maxParallelRequests = connection.maxParallelRequests ?? 1;
  // One scheduler per service and model, shared by every collection that uses them (tests with their own fetch get
  // a private one). Its key has no URL or key version: an edited service keeps its queue, and the scheduler sends the
  // next calls with the new connection. The document slots are per SERVICE: all its models share maxParallelRequests.
  let scheduler: EmbeddingScheduler;
  if (schedulerKey) {
    const documentSlots = getServiceDocumentSlots(connection.serviceId, maxParallelRequests);
    scheduler = getEmbeddingScheduler(
      schedulerKey,
      { provider: "openai-compatible", model: target.model, serviceId: connection.serviceId },
      () => new EmbeddingScheduler(backend, { exclusive: false, documentSlots }),
    );
    // The service's URL or key changed: the next calls use the new ones, the queue stays.
    scheduler.setBackend(backend);
  } else {
    scheduler = new EmbeddingScheduler(backend, { exclusive: false, maxDocumentCalls: maxParallelRequests });
  }
  return new OpenAICompatibleEmbeddings({
    model: target.model,
    baseUrl: connection.baseUrl,
    apiKey: connection.apiKey ?? PLACEHOLDER_API_KEY,
    timeoutMs: runtimeConfig.ragTimeoutMs,
    batchSize: OPENAI_COMPATIBLE_EMBEDDING_BATCH_SIZE,
    scheduler,
    fetch: fetchImpl,
  });
}

/** How many document texts one embedDocuments call to this provider embeds at a time. */
export function documentEmbeddingBatchSize(provider: EmbeddingProvider): number {
  return provider === "builtin" ? BUILTIN_EMBEDDING_BATCH_SIZE : OPENAI_COMPATIBLE_EMBEDDING_BATCH_SIZE;
}

/** One instance per provider/model (a built-in model is loaded once, not on every request). */
const instances = new Map<string, { embeddings: Embeddings; target: RegisteredTarget }>();

/** What a live instance was made for, kept so GET /v1/admin/runtime can show it without naming a collection. */
type RegisteredTarget = { provider: EmbeddingProvider; model: string; serviceId: string | null };

/**
 * Embeds a search query and reports its stage: built-in models say when they wait (model loading, an indexing
 * batch, other searches) and when they start; any other embeddings start as soon as they are called.
 */
export async function embedQueryWithStages(
  embeddings: Embeddings,
  text: string,
  hooks: QueryEmbeddingHooks = {},
): Promise<number[]> {
  if (embeddings instanceof BuiltinEmbeddings || embeddings instanceof OpenAICompatibleEmbeddings) {
    return embeddings.embedQuery(text, hooks);
  }
  hooks.onStart?.();
  return embeddings.embedQuery(text);
}

/**
 * Embeds one document batch of an index job: through the target's scheduler (round-robin between jobs, removed
 * from the queue when `signal` aborts) when the embeddings have one, else a plain embedDocuments call.
 */
export async function embedDocumentBatch(
  embeddings: Embeddings,
  texts: string[],
  options: DocumentRequestOptions = {},
): Promise<number[][]> {
  if (embeddings instanceof BuiltinEmbeddings || embeddings instanceof OpenAICompatibleEmbeddings) {
    return embeddings.embedDocumentBatch(texts, options);
  }
  return embeddings.embedDocuments(texts);
}

/**
 * Like embedDocumentBatch, for chunks with a title (file name and section, see chunkTitle): the built-in model puts
 * it in its prompt's title slot, other models get it as the first line. The stored chunk text has no title.
 */
export async function embedTitledDocumentBatch(
  embeddings: Embeddings,
  documents: Array<{ text: string; title?: string }>,
  options: DocumentRequestOptions = {},
): Promise<number[][]> {
  if (embeddings instanceof BuiltinEmbeddings || embeddings instanceof OpenAICompatibleEmbeddings) {
    return embeddings.embedTitledDocumentBatch(documents, options);
  }
  return embeddings.embedDocuments(documents.map(({ text, title }) => (title ? `${title}\n\n${text}` : text)));
}

/**
 * How many document batches one index job may have in flight: an external service's maxParallelRequests (live),
 * 1 for the built-in model (it runs one call at a time anyway). The scheduler still enforces the service's limit
 * across all jobs; this only lets a single job use what the service allows.
 */
export function documentCallsAtOnce(embeddings: Embeddings): number {
  return embeddings instanceof OpenAICompatibleEmbeddings ? Math.max(1, embeddings.maxDocumentCalls) : 1;
}

export type ExternalEmbeddingQueueState = {
  target: { provider: "openai-compatible"; model: string; serviceId: string | null };
  status: EmbeddingSchedulerStatus;
  /** Index calls allowed in flight at once: the service's maxParallelRequests. */
  maxParallelRequests: number;
};

/** The schedulers of external embedding services (GET /v1/admin/runtime); built-in models are listed separately. */
export function externalEmbeddingQueueStates(): ExternalEmbeddingQueueState[] {
  return embeddingSchedulers()
    .filter((entry) => entry.target.provider === "openai-compatible")
    .map((entry) => ({
      target: { provider: "openai-compatible" as const, model: entry.target.model, serviceId: entry.target.serviceId },
      status: entry.scheduler.status(),
      maxParallelRequests: entry.scheduler.maxDocumentCalls,
    }));
}

export function clearEmbeddingInstances(): void {
  instances.clear();
  clearEmbeddingSchedulers("openai-compatible|");
}

export function getEmbeddings(
  runtimeConfig: ResolvedConfig,
  target: EmbeddingTarget,
  options: { fetch?: FetchLike } = {},
): Embeddings {
  const embedding = runtimeConfig.embedding;

  if (options.fetch) {
    return target.provider === "builtin"
      ? new BuiltinEmbeddings({ model: target.model, cacheDir: embedding.cacheDir, threads: embedding.builtinThreads })
      : createOpenAICompatibleEmbeddings(runtimeConfig, target, options.fetch);
  }

  let key: string;
  let schedulerKey: string | undefined;
  if (target.provider === "builtin") {
    key = `builtin|${target.model}|${embedding.cacheDir}`;
  } else {
    const connection = connectionForTarget(runtimeConfig, target);
    if (!connection) throw notConfiguredError(target);
    schedulerKey = `openai-compatible|${target.model}|${connection.serviceId}`;
    // The version makes a changed URL or key take effect at once (no restart).
    key = `${schedulerKey}|${connection.baseUrl}|${connection.version}`;
  }

  const registered = instances.get(key);
  if (registered) return registered.embeddings;
  if (schedulerKey) {
    // Forget the instances of this service's earlier URL/key versions (their scheduler is shared and stays).
    for (const existing of instances.keys()) {
      if (existing.startsWith(`${schedulerKey}|`)) instances.delete(existing);
    }
  }
  const embeddings = target.provider === "builtin"
    ? new BuiltinEmbeddings({ model: target.model, cacheDir: embedding.cacheDir, threads: embedding.builtinThreads })
    : createOpenAICompatibleEmbeddings(runtimeConfig, target, undefined, schedulerKey);
  instances.set(key, {
    embeddings,
    target: { provider: target.provider, model: target.model, serviceId: target.serviceId ?? null },
  });
  return embeddings;
}

export type QueryEmbeddingCacheState = RegisteredTarget & QueryEmbeddingCacheStats;

/**
 * The query-embedding cache of every embeddings instance this process has made (GET /v1/admin/runtime): how much
 * it holds and how often a search was answered from it instead of the model. Nothing here names a question.
 */
export function queryEmbeddingCacheStates(): QueryEmbeddingCacheState[] {
  const states: QueryEmbeddingCacheState[] = [];
  for (const { embeddings, target } of instances.values()) {
    // Only the two classes that have a cache; a test double passed in by hand has none.
    if (!(embeddings instanceof BuiltinEmbeddings) && !(embeddings instanceof OpenAICompatibleEmbeddings)) continue;
    states.push({ ...target, ...embeddings.queryCacheStats });
  }
  return states;
}

export type EmbeddingTargetStatus = {
  provider: EmbeddingProvider;
  model: string;
  /** builtin: always true; openai-compatible: a base URL is configured. */
  configured: boolean;
  /** builtin: the model is in the built-in catalog; openai-compatible: always true. */
  supported: boolean;
  /** builtin only: the model files are already in the cache. */
  downloaded?: boolean;
  approxDownloadMb?: number;
  /** openai-compatible only (free GET /models check). */
  reachable?: boolean;
  authOk?: boolean;
  modelListed?: boolean | "unknown";
  availableModels?: string[];
  httpStatus?: number;
  /** Usable now. A built-in model that is not downloaded yet is still usable (it downloads on first use). */
  ok: boolean;
  latencyMs: number;
  error?: string;
};

/**
 * Cheap availability check for readiness and preflight: never downloads a model and never runs an
 * embedding. builtin = catalog + cache check; openai-compatible = free, cached GET /models.
 */
export async function checkEmbeddingTarget(
  runtimeConfig: ResolvedConfig,
  target: EmbeddingTarget,
  options: { fetch?: FetchLike; useCache?: boolean } = {},
): Promise<EmbeddingTargetStatus> {
  if (target.provider === "builtin") {
    const spec = getBuiltinEmbeddingModelSpec(target.model);
    // A model an admin added counts once it is ready (downloaded and tested); until then it is known but not usable.
    const usable = builtinEmbeddingModelIds().includes(target.model);
    return {
      provider: "builtin",
      model: target.model,
      configured: true,
      supported: usable,
      downloaded: spec ? isBuiltinModelCached(target.model, runtimeConfig.embedding.cacheDir) : false,
      approxDownloadMb: spec?.approxDownloadMb,
      ok: usable,
      latencyMs: 0,
      error: usable ? undefined : spec
        ? `${target.model} is not ready yet (see Retrieval models: it is downloading or failed its test).`
        : `${target.model} is not a supported built-in model (supported: ${builtinEmbeddingModelIds().join(", ")}).`,
    };
  }

  const connection = connectionForTarget(runtimeConfig, target);
  if (!connection) {
    return {
      provider: "openai-compatible",
      model: target.model,
      configured: false,
      supported: true,
      ok: false,
      latencyMs: 0,
      error: notConfiguredError(target).message,
    };
  }

  const status = await checkConnection(runtimeConfig, connection, target.model, options);
  return {
    provider: "openai-compatible",
    model: target.model,
    configured: true,
    supported: true,
    reachable: status.reachable,
    authOk: status.authOk,
    modelListed: status.modelListed,
    availableModels: status.availableModels,
    httpStatus: status.httpStatus,
    ok: status.ok,
    latencyMs: status.latencyMs,
    error: status.error,
  };
}

/** Free, cached GET /models check of one connection; the cache is keyed by service and version. */
function checkConnection(
  runtimeConfig: ResolvedConfig,
  connection: EmbeddingConnection,
  model: string,
  options: { fetch?: FetchLike; useCache?: boolean } = {},
) {
  return checkOpenAICompatibleProvider(
    {
      baseUrl: connection.baseUrl,
      model,
      apiKey: connection.apiKey,
      apiKeySource: `${connection.serviceId}|${connection.version}`,
    },
    { timeoutMs: runtimeConfig.readyTimeoutMs, fetch: options.fetch, useCache: options.useCache, serviceLabel: "embedding service" },
  );
}

export type EmbeddingServiceModels = {
  id: string;
  name: string;
  reachable: boolean;
  authOk: boolean;
  models: string[];
  error?: string;
};

/** Reachability and model list of one service (free GET /models; never runs an embedding). */
export async function listConnectionModels(
  runtimeConfig: ResolvedConfig,
  connection: EmbeddingConnection,
  name: string,
  options: { fetch?: FetchLike; useCache?: boolean } = {},
): Promise<EmbeddingServiceModels> {
  const status = await checkConnection(runtimeConfig, connection, "", options);
  return {
    id: connection.serviceId,
    name,
    reachable: status.reachable,
    authOk: status.authOk,
    models: status.availableModels ?? [],
    ...(status.error ? { error: status.error } : {}),
  };
}

export type EmbeddingModelCatalog = {
  default: EmbeddingTarget;
  providers: {
    /** `addedModels`: those of `models` an admin added (Retrieval models); the others come with RAGStation. */
    builtin: { models: string[]; addedModels: string[]; cacheDir: string };
  };
  /** Every embedding service the tenant can use, with its models. */
  embeddingServices: EmbeddingServiceModels[];
};

export const BUILTIN_EMBEDDING_SERVICE_NAME = "Inside RAGStation (retrieval models)";

/** Model suggestions for the admin panel (GET /v1/admin/models). */
export async function listEmbeddingModels(
  runtimeConfig: ResolvedConfig,
  options: { fetch?: FetchLike; services?: Array<{ connection: EmbeddingConnection; name: string }> } = {},
): Promise<EmbeddingModelCatalog> {
  const embedding = runtimeConfig.embedding;
  const others = await Promise.all((options.services ?? []).map(
    (service) => listConnectionModels(runtimeConfig, service.connection, service.name, { fetch: options.fetch }),
  ));

  return {
    default: defaultEmbeddingTarget(),
    providers: {
      builtin: {
        models: builtinEmbeddingModelIds(),
        addedModels: builtinEmbeddingModelIds().filter((model) => !isCatalogEmbeddingModel(model)),
        cacheDir: embedding.cacheDir,
      },
    },
    embeddingServices: others,
  };
}
