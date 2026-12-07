import { FALLBACK_EMBEDDING_DEFAULT, type EmbeddingDefault } from "../collections/defaults.js";
import type { ResolvedConfig } from "../config.js";
import { isBuiltinModelCached } from "./builtin.js";
import { loadEmbeddingCatalog } from "./catalog.js";
import { findServiceByBaseUrl, listOllamaModels, OLLAMA_LIST_TIMEOUT_MS, ollamaEndpoints, ollamaModelKey } from "./ollama.js";

/**
 * The embedding of new collections while no default is chosen: the first model that is on this machine already, in
 * the order the setup page offers them, so that the server never downloads a model nobody selected.
 *
 * - the built-in model when its files are in the model cache;
 * - else the first of the catalog's Ollama models that the Ollama of RAG_OLLAMA_URL has (with the tenant's embedding
 *   service at that address, or `serviceId: null` while there is none);
 * - else, nothing being installed, the built-in model: it downloads on its first use.
 *
 * Free checks only (files, one GET to Ollama); an Ollama that does not answer counts as having no model.
 */
export async function installedEmbeddingDefault(input: {
  runtimeConfig: ResolvedConfig;
  /** The tenant's embedding services (asked only when an Ollama model is the answer). */
  listServices: () => Promise<Array<{ id: string; baseUrl: string }>>;
}): Promise<EmbeddingDefault> {
  const { runtimeConfig } = input;
  const builtin: EmbeddingDefault = { ...FALLBACK_EMBEDDING_DEFAULT };
  if (!runtimeConfig.ollamaUrl || isBuiltinModelCached(builtin.model, runtimeConfig.embedding.cacheDir)) return builtin;

  const catalog = await loadEmbeddingCatalog(runtimeConfig.projectRoot).catch(() => []);
  const candidates = catalog.filter((entry) => entry.provider === "ollama");
  if (candidates.length === 0) return builtin;
  const listing = await listOllamaModels(
    runtimeConfig.ollamaUrl,
    { timeoutMs: Math.min(runtimeConfig.readyTimeoutMs, OLLAMA_LIST_TIMEOUT_MS) },
  );
  const pulled = new Set(listing.models.map(ollamaModelKey));
  const first = candidates.find((entry) => pulled.has(ollamaModelKey(entry.model)));
  if (!first) return builtin;

  const service = findServiceByBaseUrl(await input.listServices(), ollamaEndpoints(runtimeConfig.ollamaUrl).baseUrl);
  return { provider: "openai-compatible", model: first.model, serviceId: service?.id ?? null };
}
