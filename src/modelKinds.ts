import { loadChatCatalog } from "./chatCatalog.js";
import type { ResolvedConfig } from "./config.js";
import { loadEmbeddingCatalog } from "./embeddings/catalog.js";
import { normalizeBaseUrl, OLLAMA_LIST_TIMEOUT_MS, ollamaEndpoints, ollamaModelKey } from "./embeddings/ollama.js";
import type { FetchLike } from "./providers/openaiCompatible.js";

/**
 * What a model of a service can do, so a chat model is never offered as embedding model and the other way round.
 * An Ollama (the one of RAG_OLLAMA_URL, or a service whose root answers GET /api/tags) says it itself: POST
 * /api/show { model } lists "capabilities" ("completion" = chat, "embedding" = embedding). When that is not
 * available the catalogs decide: a model of catalog/embedding-models.json is an embedding model, one of
 * catalog/chat-models.json a chat model. Anything else is "any": not known, so allowed everywhere.
 * Free requests only (never a pull or a generation), never throws, cached per service like the model lists.
 */

/** chat: writes answers only; embedding: makes vectors only; any: both, or not known. */
export type ModelKind = "chat" | "embedding" | "any";

/** `cacheKey`: the service and its version (id + updatedAt), so a changed service is asked again. */
export type ModelKindService = { baseUrl: string; cacheKey: string };

/** The kind of each of `models` (keyed by the name as given). */
export type ModelKindResolver = (service: ModelKindService, models: string[]) => Promise<Map<string, ModelKind>>;

const MODEL_KIND_CACHE_TTL_MS = 30_000;
/** At most this many POST /api/show requests of one listing run at once. */
const SHOW_CONCURRENCY = 8;

/** The kind Ollama's capability list means; null when it names neither chat nor embedding. */
export function kindOfCapabilities(capabilities: unknown): ModelKind | null {
  if (!Array.isArray(capabilities)) return null;
  const chat = capabilities.includes("completion");
  const embedding = capabilities.includes("embedding");
  if (chat && embedding) return "any";
  return chat ? "chat" : embedding ? "embedding" : null;
}

type CacheEntry = { at: number; ollama: Promise<boolean>; kinds: Map<string, Promise<ModelKind | null>> };

export function createModelKindResolver(options: {
  runtimeConfig: Pick<ResolvedConfig, "projectRoot" | "ollamaUrl" | "readyTimeoutMs">;
  fetch?: FetchLike;
}): ModelKindResolver & { clear(): void } {
  const { runtimeConfig } = options;
  const fetchImpl: FetchLike = (url, init) => (options.fetch ?? fetch)(url, init);
  const cache = new Map<string, CacheEntry>();
  const timeout = () => AbortSignal.timeout(Math.min(runtimeConfig.readyTimeoutMs, OLLAMA_LIST_TIMEOUT_MS));

  async function answersApiTags(rootUrl: string): Promise<boolean> {
    try {
      const response = await fetchImpl(`${rootUrl}/api/tags`, { redirect: "manual", signal: timeout() });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return false;
      }
      return Array.isArray(((await response.json()) as { models?: unknown } | null)?.models);
    } catch {
      return false;
    }
  }

  async function show(rootUrl: string, model: string): Promise<ModelKind | null> {
    try {
      const response = await fetchImpl(`${rootUrl}/api/show`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model }),
        redirect: "manual",
        signal: timeout(),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return null;
      }
      return kindOfCapabilities(((await response.json()) as { capabilities?: unknown } | null)?.capabilities);
    } catch {
      return null;
    }
  }

  /** The catalogs' answer; a catalog that cannot be read knows nothing. */
  async function catalogKinds(): Promise<Map<string, ModelKind>> {
    const [embedding, chat] = await Promise.all([
      loadEmbeddingCatalog(runtimeConfig.projectRoot).catch(() => []),
      loadChatCatalog(runtimeConfig.projectRoot).catch(() => []),
    ]);
    const kinds = new Map<string, ModelKind>();
    for (const entry of chat) kinds.set(ollamaModelKey(entry.model), "chat");
    for (const entry of embedding) if (entry.provider === "ollama") kinds.set(ollamaModelKey(entry.model), "embedding");
    return kinds;
  }

  function entryFor(service: ModelKindService, rootUrl: string): CacheEntry {
    const now = Date.now();
    for (const [key, entry] of cache) if (now - entry.at >= MODEL_KIND_CACHE_TTL_MS) cache.delete(key);
    const key = `${service.cacheKey}|${rootUrl}`;
    let entry = cache.get(key);
    if (!entry) {
      const configured = runtimeConfig.ollamaUrl ? ollamaEndpoints(runtimeConfig.ollamaUrl).rootUrl === rootUrl : false;
      entry = { at: now, ollama: configured ? Promise.resolve(true) : answersApiTags(rootUrl), kinds: new Map() };
      cache.set(key, entry);
    }
    return entry;
  }

  const resolver: ModelKindResolver = async (service, models) => {
    const result = new Map<string, ModelKind>();
    if (models.length === 0) return result;
    const rootUrl = normalizeBaseUrl(service.baseUrl).replace(/\/v1$/, "");
    const entry = entryFor(service, rootUrl);
    const [isOllama, fromCatalogs] = await Promise.all([entry.ollama, catalogKinds()]);
    for (let start = 0; start < models.length; start += SHOW_CONCURRENCY) {
      await Promise.all(models.slice(start, start + SHOW_CONCURRENCY).map(async (model) => {
        const key = ollamaModelKey(model);
        let shown: ModelKind | null = null;
        if (isOllama) {
          let asked = entry.kinds.get(key);
          if (!asked) {
            asked = show(rootUrl, model);
            entry.kinds.set(key, asked);
          }
          shown = await asked;
        }
        result.set(model, shown ?? fromCatalogs.get(key) ?? "any");
      }));
    }
    return result;
  };
  return Object.assign(resolver, { clear: () => cache.clear() });
}

/** `models` without those of the kind `leftOut` ("embedding" for chat suggestions, "chat" for embedding ones). */
export async function withoutModelsOfKind(
  resolve: ModelKindResolver,
  service: ModelKindService,
  models: string[],
  leftOut: Exclude<ModelKind, "any">,
): Promise<string[]> {
  const kinds = await resolve(service, models);
  return models.filter((model) => kinds.get(model) !== leftOut);
}
