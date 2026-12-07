import { builtinRerankModelIds } from "../reranking/models.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL, type EmbeddingProvider } from "../embeddings/models.js";
import type { VectorStoreKind, VectorStoreResolver } from "../vectorstores/types.js";
import {
  isCollectionDefaultsStore,
  isServerStateStore,
  SETUP_WIZARD_DONE,
  SETUP_WIZARD_PENDING,
  SETUP_WIZARD_STATE_KEY,
  type RequestContext,
} from "./types.js";

/**
 * The defaults of new collections (the vector database and the embedding a create request gets when it names none)
 * and the state of the one-time setup wizard that asks for them. Every rule about them lives here, so the HTTP API,
 * the sample collection and the startup lines never disagree.
 */

/** An installed vector store as the defaults, the setup wizard and the panel list it. */
export type InstalledVectorStore = { id: string; kind: VectorStoreKind; label: string };

export const VECTOR_STORE_LABELS: Record<VectorStoreKind, string> = {
  chroma: "Chroma",
  qdrant: "Qdrant",
  pgvector: "pgvector (PostgreSQL)",
  weaviate: "Weaviate",
  milvus: "Milvus",
  lancedb: "LanceDB",
  memory: "In memory (tests only)",
};

/** Without a vector store resolver (today's single-store setup): Chroma at RAG_CHROMA_URL. */
export const FALLBACK_VECTOR_STORE_ID = "chroma";

/**
 * The vector databases this server has, in the order they were installed: the first one is the fallback default. None
 * on a new install, until the setup page installed one. Without a resolver, Chroma alone, as before there was a choice.
 */
export function installedVectorStores(resolver?: Pick<VectorStoreResolver, "list">): InstalledVectorStore[] {
  if (!resolver) return [{ id: FALLBACK_VECTOR_STORE_ID, kind: "chroma", label: VECTOR_STORE_LABELS.chroma }];
  return resolver.list().map((store) => ({ id: store.id, kind: store.kind, label: VECTOR_STORE_LABELS[store.kind] ?? store.kind }));
}

/** What to do while no database is installed; shown wherever one is needed. */
export const INSTALL_VECTOR_STORE_ACTION = "Open the admin panel and finish the setup page, which installs the database you choose "
  + "(later: Settings, or POST /v1/admin/installations).";

/** The embedding a new collection gets when the request names none. */
export type EmbeddingDefault = { provider: EmbeddingProvider; model: string; serviceId: string | null };

/**
 * The built-in model (no setup, nothing leaves the server): the default when nothing is stored and no model is
 * installed, see installedEmbeddingDefault.
 */
export const FALLBACK_EMBEDDING_DEFAULT: Readonly<EmbeddingDefault> = Object.freeze({
  provider: "builtin",
  model: DEFAULT_BUILTIN_EMBEDDING_MODEL,
  serviceId: null,
});

export type ResolvedCollectionDefaults = {
  /** Always an installed store; null while none is installed. */
  vectorStoreId: string | null;
  embedding: EmbeddingDefault;
  /** The reranker of new collections; null: none (nothing chosen, or the chosen one was removed). */
  rerankModel: string | null;
  /** "stored": chosen by an admin (setup wizard, Settings); "fallback": nothing chosen (see resolveCollectionDefaults). */
  source: "stored" | "fallback";
  updatedBy: string | null;
  updatedAt: string | null;
};

/**
 * The tenant's defaults for new collections: the stored choice, else the first installed vector store and
 * `fallbackEmbedding` (the HTTP API passes installedEmbeddingDefault: a model that is on the machine already, so
 * nothing nobody chose is downloaded); without one, the built-in model. A stored store that is no longer installed
 * (the machine changed) gives way to the first installed one.
 */
export async function resolveCollectionDefaults(
  registry: unknown,
  context: RequestContext,
  stores: InstalledVectorStore[],
  fallbackEmbedding?: () => Promise<EmbeddingDefault>,
): Promise<ResolvedCollectionDefaults> {
  const fallbackStoreId = stores[0]?.id ?? null;
  const stored = isCollectionDefaultsStore(registry) ? await registry.getCollectionDefaults(context) : null;
  if (!stored) {
    return {
      vectorStoreId: fallbackStoreId,
      embedding: fallbackEmbedding ? await fallbackEmbedding() : { ...FALLBACK_EMBEDDING_DEFAULT },
      rerankModel: null,
      source: "fallback",
      updatedBy: null,
      updatedAt: null,
    };
  }
  return {
    vectorStoreId: stores.some((store) => store.id === stored.vectorStoreId) ? stored.vectorStoreId : fallbackStoreId,
    embedding: {
      provider: stored.embeddingProvider,
      model: stored.embeddingModel,
      serviceId: stored.embeddingProvider === "openai-compatible" ? stored.embeddingServiceId : null,
    },
    rerankModel: stored.rerankModel && builtinRerankModelIds().includes(stored.rerankModel) ? stored.rerankModel : null,
    source: "stored",
    updatedBy: stored.updatedBy,
    updatedAt: stored.updatedAt,
  };
}

/** The defaults as the API returns them. */
export function serializeCollectionDefaults(defaults: ResolvedCollectionDefaults) {
  return {
    vectorStoreId: defaults.vectorStoreId,
    embedding: { ...defaults.embedding },
    rerankModel: defaults.rerankModel,
    source: defaults.source,
    updatedBy: defaults.updatedBy,
    updatedAt: defaults.updatedAt,
  };
}

export type SetupWizardState = "pending" | "done" | null;

/** "pending" from the first admin until an admin finishes the wizard, "done" after; null when there is none. */
export async function getSetupWizardState(registry: unknown): Promise<SetupWizardState> {
  if (!isServerStateStore(registry)) return null;
  const entry = await registry.getServerState(SETUP_WIZARD_STATE_KEY);
  if (entry?.value === SETUP_WIZARD_PENDING) return "pending";
  if (entry?.value === SETUP_WIZARD_DONE) return "done";
  return null;
}
