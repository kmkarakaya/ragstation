import { installedVectorStores, type InstalledVectorStore } from "../collections/defaults.js";
import { loadChatCatalog } from "../chatCatalog.js";
import type { ChatService, CollectionRegistry, EmbeddingService } from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { loadEmbeddingCatalog, type EmbeddingCatalogModel } from "../embeddings/catalog.js";
import {
  BUILTIN_EMBEDDING_SERVICE_NAME,
  getBuiltinEmbeddingModelSpec,
  isBuiltinModelCached,
  listEmbeddingModels,
} from "../embeddings/index.js";
import {
  findServiceByBaseUrl,
  listOllamaModels,
  OLLAMA_LIST_TIMEOUT_MS,
  OLLAMA_SERVICE_NAME,
  ollamaEndpoints,
  ollamaModelKey,
  type OllamaModelList,
} from "../embeddings/ollama.js";
import { serviceConnection } from "../embeddings/services.js";
import { ollamaWhere } from "../installations/ollamaPull.js";
import type { InstallationService } from "../installations/service.js";
import { CONTAINER_VECTOR_STORES } from "../installer/protocol.js";
import { withoutModelsOfKind, type ModelKindResolver } from "../modelKinds.js";
import { checkChromaHealth } from "../rag.js";
import { isRerankModelInstalled } from "../reranking/builtinReranker.js";
import { loadRerankerCatalog, RERANKERS_WITHOUT_CATALOG } from "../reranking/catalog.js";
import { builtinRerankModelIds, getBuiltinRerankModelSpec } from "../reranking/models.js";
import { loadVectorStoreCatalog, type VectorStoreCatalog } from "../vectorstores/catalog.js";
import { INSTALLABLE_VECTOR_STORE_KINDS, LEGACY_VECTOR_STORE_ID, VECTOR_STORE_LABELS } from "../vectorstores/settings.js";
import type { VectorStoreResolver } from "../vectorstores/types.js";
import type { RequestContext } from "./requestContext.js";

/**
 * What can be installed and what is installed: every database of the catalog, every model of the catalogs, the server's
 * Ollama and whether the installer helper is there. The setup page (GET /v1/admin/setup-wizard) and Settings
 * (GET /v1/admin/installations) show the same list.
 */

export type InstallationListingDeps = {
  registry?: CollectionRegistry;
  runtimeConfig: ResolvedConfig;
  vectorStores?: VectorStoreResolver;
  installations: InstallationService;
  healthChecks?: {
    checkChromaHealth?: typeof checkChromaHealth;
    listEmbeddingModels?: typeof listEmbeddingModels;
  };
  /** What a model can do (chat, embedding); without it every listed model is offered. */
  modelKinds?: ModelKindResolver;
  /** The Ollama of RAG_OLLAMA_URL as the tenant's chat service. */
  findOllamaChatService?: (context: RequestContext) => Promise<ChatService | null>;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The database step when the catalog file cannot be read: names and sizes are missing, installing works. */
const VECTOR_STORES_WITHOUT_CATALOG: VectorStoreCatalog["vectorStores"] = INSTALLABLE_VECTOR_STORE_KINDS.map((id) => ({
  id,
  label: VECTOR_STORE_LABELS[id],
  description: "",
  container: (CONTAINER_VECTOR_STORES as readonly string[]).includes(id),
  downloadMb: 0,
  recommended: id === LEGACY_VECTOR_STORE_ID,
  note: "",
}));

export type InstallationListing = ReturnType<typeof createInstallationListing>;

export function createInstallationListing(deps: InstallationListingDeps) {
  const { runtimeConfig } = deps;

  /**
   * Reachability of one installed store (never creates anything). Chroma goes through its injectable health check,
   * given the store (the same seam GET /ready uses); every other store is pinged.
   */
  async function probeVectorStore(store: InstalledVectorStore) {
    const startedAt = Date.now();
    try {
      const resolved = deps.vectorStores?.get(store.id);
      if (resolved && store.kind !== "chroma") {
        const ping = await resolved.ping({ timeoutMs: runtimeConfig.readyTimeoutMs });
        return { ...store, reachable: true, latencyMs: ping.latencyMs, ...(ping.version ? { version: ping.version } : {}) };
      }
      const health = await (deps.healthChecks?.checkChromaHealth ?? checkChromaHealth)(runtimeConfig, resolved ? { store: resolved } : undefined);
      return { ...store, reachable: health.ok, latencyMs: health.latencyMs, ...(health.error ? { error: health.error } : {}) };
    } catch (error) {
      return { ...store, reachable: false, latencyMs: Date.now() - startedAt, error: errorMessage(error) };
    }
  }

  /** The model catalog's entries; none (and why) when the file cannot be read: the page works without it. */
  async function readModelCatalog(): Promise<{ models: EmbeddingCatalogModel[]; error?: string }> {
    try {
      return { models: await loadEmbeddingCatalog(runtimeConfig.projectRoot) };
    } catch (error) {
      return { models: [], error: errorMessage(error) };
    }
  }

  /**
   * The catalog's Ollama embedding models, always, each pulled (`installed`) or not (with its pull command, never a
   * default), and the server's Ollama. One that does not answer is a note, never an error. `serviceId` is the tenant's
   * embedding service at its address, or null: finishing the setup page then creates it.
   */
  function describeOllama(
    stored: EmbeddingService[],
    catalog: { models: EmbeddingCatalogModel[]; error?: string },
    listing: OllamaModelList | null,
  ) {
    const endpoints = runtimeConfig.ollamaUrl ? ollamaEndpoints(runtimeConfig.ollamaUrl) : null;
    const service = endpoints ? findServiceByBaseUrl(stored, endpoints.baseUrl) : null;
    const pulled = new Set((listing?.models ?? []).map(ollamaModelKey));
    const models = catalog.models.filter((entry) => entry.provider === "ollama").map((entry) => {
      const installed = pulled.has(ollamaModelKey(entry.model));
      return {
        provider: "openai-compatible" as const,
        model: entry.model,
        serviceId: service?.id ?? null,
        serviceName: service?.displayName ?? OLLAMA_SERVICE_NAME,
        source: "ollama" as const,
        label: entry.label,
        downloadMb: entry.downloadMb,
        dimensions: entry.dimensions ?? null,
        contextTokens: entry.contextTokens,
        languages: entry.languages,
        turkish: entry.turkish,
        installed,
        ...(installed ? {} : { pullCommand: `ollama pull ${entry.model}` }),
      };
    });
    const note = endpoints && listing && !listing.reachable
      ? `Ollama at ${endpoints.rootUrl} does not answer (${listing.error ?? "no answer"}), so it is not known which models it has. `
        + "Start it and open this page again, or finish with the built-in model and change the default under Settings later."
      : catalog.error ? `The model catalog could not be read (${catalog.error}), so its Ollama models are not listed.` : undefined;
    const ollama = {
      configured: endpoints !== null,
      reachable: listing?.reachable ?? false,
      where: ollamaWhere(runtimeConfig.ollamaUrl),
      baseUrl: endpoints?.baseUrl ?? null,
      serviceId: service?.id ?? null,
      ...(note ? { note } : {}),
    };
    return { ollama, models };
  }

  /**
   * What the "Answers" step offers: the chat catalog's models, always, each pulled into the server's Ollama
   * (`installed`) or not (with its pull command), and the other pulled models Ollama itself calls chat models.
   * Installed ones first. `serviceId` is the tenant's chat service at its address, or null: finishing the setup page
   * then creates it.
   */
  async function describeChatModels(context: RequestContext, listing: OllamaModelList | null) {
    const [catalog, service] = await Promise.all([
      loadChatCatalog(runtimeConfig.projectRoot).catch(() => []),
      deps.findOllamaChatService?.(context) ?? null,
    ]);
    const serviceId = service?.id ?? null;
    const pulledModels = listing?.models ?? [];
    const pulled = new Set(pulledModels.map(ollamaModelKey));
    const listed = catalog.map((entry) => {
      const installed = pulled.has(ollamaModelKey(entry.model));
      return {
        model: entry.model,
        label: entry.label,
        downloadMb: entry.downloadMb,
        note: entry.note,
        source: "ollama" as const,
        serviceId,
        installed,
        ...(installed ? {} : { pullCommand: `ollama pull ${entry.model}` }),
      };
    });
    // Pulled models outside the catalog: only those Ollama itself calls chat-only (POST /api/show).
    const inCatalog = new Set(catalog.map((entry) => ollamaModelKey(entry.model)));
    const others = pulledModels.filter((model) => !inCatalog.has(ollamaModelKey(model)));
    const kinds = deps.modelKinds && runtimeConfig.ollamaUrl && others.length > 0
      ? await deps.modelKinds({ baseUrl: ollamaEndpoints(runtimeConfig.ollamaUrl).baseUrl, cacheKey: `ollama|${serviceId ?? ""}` }, others)
      : new Map<string, string>();
    const extra = others.filter((model) => kinds.get(model) === "chat")
      .map((model) => ({ model, label: model, source: "ollama" as const, serviceId, installed: true }));
    return [...listed.filter((model) => model.installed), ...extra, ...listed.filter((model) => !model.installed)];
  }

  /**
   * What the model step offers: the built-in models (size, downloaded or not), the pulled Ollama models of the
   * catalog, the models every embedding service of the tenant lists, and last the catalog's Ollama models that are
   * not pulled yet. `installed`: the model is on this machine already (built-in: its files are in the model cache;
   * Ollama: pulled), so choosing it downloads nothing.
   */
  async function listChoosableModels(context: RequestContext) {
    const stored = deps.registry ? await deps.registry.listEmbeddingServices(context) : [];
    const services = stored.map((service) => ({ connection: serviceConnection(service), name: service.displayName }));
    const facts = await readModelCatalog();
    // Asked once: the embedding step and the "Answers" step list the models of the same Ollama.
    const listing = runtimeConfig.ollamaUrl
      ? listOllamaModels(runtimeConfig.ollamaUrl, { timeoutMs: Math.min(runtimeConfig.readyTimeoutMs, OLLAMA_LIST_TIMEOUT_MS) })
      : Promise.resolve(null);
    const [catalog, ollama, chatModels] = await Promise.all([
      (deps.healthChecks?.listEmbeddingModels ?? listEmbeddingModels)(runtimeConfig, { services }),
      listing.then((models) => describeOllama(stored, facts, models)),
      listing.then((models) => describeChatModels(context, models)),
    ]);
    const builtin = catalog.providers.builtin.models.map((model) => {
      const spec = getBuiltinEmbeddingModelSpec(model);
      const entry = facts.models.find((item) => item.provider === "builtin" && item.model === model);
      const downloaded = isBuiltinModelCached(model, runtimeConfig.embedding.cacheDir);
      return {
        provider: "builtin" as const,
        model,
        serviceId: null,
        serviceName: BUILTIN_EMBEDDING_SERVICE_NAME,
        source: "builtin" as const,
        dimensions: spec?.dimensions ?? null,
        approxDownloadMb: spec?.approxDownloadMb ?? null,
        downloaded,
        installed: downloaded,
        ...(entry ? { label: entry.label, contextTokens: entry.contextTokens, languages: entry.languages, turkish: entry.turkish } : {}),
      };
    });
    // A pulled catalog model is listed once: as the Ollama entry, not again among its service's models.
    const listedAsOllama = new Set(ollama.models
      .filter((model) => model.installed && model.serviceId)
      .map((model) => `${model.serviceId}|${ollamaModelKey(model.model)}`));
    // A chat-only model cannot make vectors: it is not offered as embedding model.
    const embeddingOnly = await Promise.all(catalog.embeddingServices.map(async (service) => {
      const connection = services.find((item) => item.connection.serviceId === service.id)?.connection;
      if (!deps.modelKinds || !connection) return service;
      const kindService = { baseUrl: connection.baseUrl, cacheKey: `${connection.serviceId}|${connection.version}` };
      return { ...service, models: await withoutModelsOfKind(deps.modelKinds, kindService, service.models, "chat") };
    }));
    const offered = embeddingOnly.flatMap((service) => service.models
      .filter((model) => !listedAsOllama.has(`${service.id}|${ollamaModelKey(model)}`))
      .map((model) => ({
        provider: "openai-compatible" as const,
        model,
        serviceId: service.id,
        serviceName: service.name,
        source: "service" as const,
      })));
    return {
      embeddingModels: [
        ...builtin,
        ...ollama.models.filter((model) => model.installed),
        ...offered,
        ...ollama.models.filter((model) => !model.installed),
      ],
      embeddingServices: catalog.embeddingServices.map(({ models, ...service }) => ({ ...service, modelCount: models.length })),
      ollama: ollama.ollama,
      chatModels,
    };
  }

  /** The rerankers of the catalog, each installed or not, and the ready ones an admin added besides. */
  async function listRerankModels() {
    const { cacheDir } = runtimeConfig.embedding;
    const catalog = await loadRerankerCatalog(runtimeConfig.projectRoot).catch(() => RERANKERS_WITHOUT_CATALOG);
    const others = builtinRerankModelIds().filter((id) => !catalog.some((entry) => entry.model === id))
      .map((id) => ({ model: id, label: id, downloadMb: getBuiltinRerankModelSpec(id)?.approxDownloadMb, recommended: false }));
    return [...catalog, ...others].map((entry) => ({ ...entry, installed: isRerankModelInstalled(entry.model, cacheDir) }));
  }

  /** Every database of the catalog, in its order; the installed ones with their state. */
  async function listVectorStores(catalog: VectorStoreCatalog | null) {
    const installed = await Promise.all(installedVectorStores(deps.vectorStores).map(probeVectorStore));
    const offered = (catalog?.vectorStores ?? VECTOR_STORES_WITHOUT_CATALOG).map(({ id, label, ...facts }) => {
      const found = installed.find((store) => store.id === id);
      return { id, kind: id, label, ...facts, installed: found !== undefined, ...(found ? stateOf(found) : {}) };
    });
    // Stores outside the catalog (in-memory ones of tests and tools).
    const others = installed.filter((store) => !offered.some((entry) => entry.id === store.id)).map((store) => ({
      id: store.id,
      kind: store.kind,
      label: store.label,
      description: "",
      container: false,
      downloadMb: 0,
      recommended: false,
      note: "",
      installed: true,
      ...stateOf(store),
    }));
    return [...offered, ...others];
  }

  function stateOf({ id, kind, label, ...state }: Awaited<ReturnType<typeof probeVectorStore>>) {
    return state;
  }

  /** The whole list; `embeddingServices` is only part of the setup page's answer. */
  return async function list(context: RequestContext) {
    const catalog = await loadVectorStoreCatalog(runtimeConfig.projectRoot).catch(() => null);
    const [installer, vectorStores, models, hostAvailable, rerankModels] = await Promise.all([
      deps.installations.installerAvailability(),
      listVectorStores(catalog),
      listChoosableModels(context),
      deps.installations.hostOllamaAvailable(),
      listRerankModels(),
    ]);
    const { ollama, embeddingServices, ...offered } = models;
    return {
      listing: {
        installer,
        vectorStores,
        ...offered,
        rerankModels,
        ollama: { ...ollama, hostAvailable, imageDownloadMb: catalog?.imageDownloadMb ?? null },
        current: deps.installations.current(),
      },
      embeddingServices,
    };
  };
}
