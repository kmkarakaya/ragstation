import type {
  CollectionRegistry,
  CreateCollectionInput,
  RagCollection,
  RequestContext,
  UpdateCollectionPatch,
} from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { listCollectionFiles, resolveCollectionSource } from "../documents/collectionFiles.js";
import { checkChromaHealth } from "../rag.js";
import {
  checkEmbeddingTarget,
  DEFAULT_BUILTIN_EMBEDDING_MODEL,
  type EmbeddingProvider,
} from "../embeddings/index.js";
import { describeEmbeddingReadiness } from "../readiness.js";
import { resolveEmbeddingTarget } from "../embeddings/services.js";
import { activeVectorStoreId, desiredVectorStoreId, normalizeEmbeddingServiceId } from "../collections/indexState.js";
import { FALLBACK_EMBEDDING_DEFAULT, INSTALL_VECTOR_STORE_ACTION, type EmbeddingDefault } from "../collections/defaults.js";
import { recommendedActionFor, unique } from "../readiness.js";
import { HttpError } from "./errors.js";
import { describeVectorStore, describeVectorStores, vectorStoresFor } from "../vectorstores/resolver.js";
import { LEGACY_VECTOR_STORE_ID } from "../vectorstores/settings.js";
import type { VectorStoreResolver } from "../vectorstores/types.js";

/**
 * A collection may only use an installed store: any other id is refused with 422 VECTOR_STORE_NOT_INSTALLED (the
 * request is well-formed, the server just does not have that store), listing the installed ones. While there is no
 * store at all (a new install before the setup page is done): 409 NO_VECTOR_STORE.
 */
export function assertVectorStoreInstalled(vectorStores: VectorStoreResolver, vectorStoreId: string): void {
  if (describeVectorStore(vectorStores, vectorStoreId)) return;
  const installed = describeVectorStores(vectorStores).map((store) => store.id);
  if (installed.length === 0) {
    throw new HttpError(409, "NO_VECTOR_STORE", `No vector database is installed on this server yet. ${INSTALL_VECTOR_STORE_ACTION}`, {
      recommendedActions: [INSTALL_VECTOR_STORE_ACTION],
    });
  }
  throw new HttpError(
    422,
    "VECTOR_STORE_NOT_INSTALLED",
    `Vector store "${vectorStoreId}" is not installed on this server; choose one of: ${installed.join(", ")} (GET /v1/admin/vector-stores).`,
    { vectorStoreId, installedVectorStores: installed },
  );
}

export type CollectionValidationIssue = {
  code: string;
  message: string;
  recommendedAction?: string;
};

export type CollectionValidationImpact = {
  reindexRequired: boolean;
  immediateFields: string[];
  reindexFields: string[];
  note: string;
};

export type CollectionValidationResult = {
  blockers: CollectionValidationIssue[];
  warnings: CollectionValidationIssue[];
  recommendedActions: string[];
  impact: CollectionValidationImpact;
};

export type CollectionValidationMode = "create" | "update";

export type CollectionValidationDraft = {
  id?: string;
  mode: CollectionValidationMode;
  status: RagCollection["status"];
  displayName: string;
  description?: string;
  embeddingProvider: EmbeddingProvider;
  embeddingModel: string;
  /**
   * The server folder the documents are read from now (null = uploads). A new folder in an update is checked
   * when it is saved (admins only); validation keeps looking at the current one.
   */
  sourceFolder?: string | null;
  /** openai-compatible: the embedding service (null/undefined = none chosen). */
  embeddingServiceId?: string | null;
  /** The store the next re-index builds in (default "chroma"). */
  vectorStoreId?: string;
  /** The store the active index is in. */
  activeVectorStoreId?: string;
  chunkSize: number;
  chunkOverlap: number;
  retrievalK: number;
  retrievalDistanceThreshold: number;
  rerankModel?: string | null;
  rerankCandidates?: number | null;
  rerankMinScore?: number | null;
  hybridSearch?: boolean;
  keywordWeight?: number | null;
  neighbourPassages?: boolean;
  neighbourWindow?: number | null;
  changedFields: string[];
  activePhysicalCollection?: string;
  activeVersion?: string;
};

export type CollectionValidationHealthChecks = {
  checkChromaHealth?: typeof checkChromaHealth;
  checkVectorStoreHealth?: typeof checkChromaHealth;
  checkEmbeddingTarget?: typeof checkEmbeddingTarget;
};

function makeIssue(
  code: string,
  message: string,
  runtimeConfig: ResolvedConfig,
  recommendedActionOverride?: string,
): CollectionValidationIssue {
  const recommendedAction = recommendedActionOverride ?? recommendedActionFor(code, runtimeConfig);
  return recommendedAction ? { code, message, recommendedAction } : { code, message };
}

const RERANK_FIELDS = ["rerankModel", "rerankCandidates", "rerankMinScore"];

const IMMEDIATE_FIELDS = new Set([
  "displayName",
  "description",
  "retrievalK",
  "retrievalDistanceThreshold",
  "rerankModel",
  "rerankCandidates",
  "rerankMinScore",
  "hybridSearch",
  "keywordWeight",
  "neighbourPassages",
  "neighbourWindow",
]);

const REINDEX_FIELDS = new Set([
  "distanceMetric",
  "chunkSize",
  "chunkOverlap",
  "embeddingProvider",
  "embeddingModel",
  "embeddingServiceId",
  "sourceFolder",
  // A move to another store takes effect with the next re-index (which copies the stored vectors over).
  "vectorStoreId",
]);

const EMBEDDING_FIELDS = new Set([
  "embeddingProvider",
  "embeddingModel",
  "embeddingServiceId",
]);

const VALIDATION_FIELD_ORDER = [
  "displayName",
  "description",
  "distanceMetric",
  "chunkSize",
  "chunkOverlap",
  "retrievalK",
  "retrievalDistanceThreshold",
  "rerankModel",
  "rerankCandidates",
  "rerankMinScore",
  "hybridSearch",
  "keywordWeight",
  "neighbourPassages",
  "neighbourWindow",
  "embeddingProvider",
  "embeddingModel",
  "embeddingServiceId",
  "vectorStoreId",
];

function buildImpact(draft: CollectionValidationDraft): CollectionValidationImpact {
  const changedFields = VALIDATION_FIELD_ORDER.filter((field) => draft.changedFields.includes(field));
  const immediateFields = changedFields.filter((field) => IMMEDIATE_FIELDS.has(field));
  const reindexFields = changedFields.filter((field) => REINDEX_FIELDS.has(field));

  if (draft.mode === "create") {
    const createImmediate = ["displayName", "description", ...RERANK_FIELDS, "hybridSearch", "keywordWeight", "neighbourPassages", "neighbourWindow"];
    const createImmediateFields = changedFields.filter((field) => createImmediate.includes(field));
    const createReindexFields = changedFields.filter((field) => !createImmediate.includes(field));
    return {
      reindexRequired: true,
      immediateFields: createImmediateFields,
      reindexFields: createReindexFields,
      note: "New collections must be re-indexed before indexed settings become active.",
    };
  }

  if (reindexFields.length > 0) {
    const note = immediateFields.length > 0
      ? "Immediate settings were saved. Indexed settings were also saved, but they only take effect after re-index completes."
      : "These settings are saved, but they only take effect after re-index completes.";
    return {
      reindexRequired: true,
      immediateFields,
      reindexFields,
      note,
    };
  }

  if (immediateFields.length > 0) {
    return {
      reindexRequired: false,
      immediateFields,
      reindexFields,
      note: "These settings are saved and take effect immediately without re-index.",
    };
  }

  return {
    reindexRequired: false,
    immediateFields: [],
    reindexFields: [],
    note: "No indexed settings changed.",
  };
}

function hasChangedField(draft: CollectionValidationDraft, fields: Set<string>): boolean {
  return draft.changedFields.some((field) => fields.has(field));
}

/**
 * A create request with the server's defaults filled in. `embeddingDefault` is the tenant's default embedding
 * (resolveCollectionDefaults: the setup wizard's or Settings' choice, else the built-in model).
 */
export function buildCreateCollectionInput(
  input: Partial<CreateCollectionInput>,
  runtimeConfig: ResolvedConfig,
  embeddingDefault: EmbeddingDefault = FALLBACK_EMBEDDING_DEFAULT,
): CreateCollectionInput {
  // The collection's documents are uploaded into its own folder (data/collections/<id>) once it exists.
  return {
    displayName: input.displayName as string,
    description: input.description,
    systemPrompt: input.systemPrompt,
    rerankModel: input.rerankModel,
    rerankCandidates: input.rerankCandidates,
    rerankMinScore: input.rerankMinScore,
    hybridSearch: input.hybridSearch ?? runtimeConfig.collectionDefaults.hybridSearch,
    keywordWeight: input.keywordWeight,
    neighbourPassages: input.neighbourPassages ?? runtimeConfig.collectionDefaults.neighbourPassages,
    neighbourWindow: input.neighbourWindow,
    // Not named: the first installed store (the routes pass the tenant's default store explicitly).
    vectorStoreId: input.vectorStoreId || runtimeConfig.vectorStores?.[0]?.id || LEGACY_VECTOR_STORE_ID,
    distanceMetric: input.distanceMetric ?? runtimeConfig.collectionDefaults.distanceMetric,
    chunkSize: input.chunkSize ?? runtimeConfig.collectionDefaults.chunkSize,
    chunkOverlap: input.chunkOverlap ?? runtimeConfig.collectionDefaults.chunkOverlap,
    retrievalK: input.retrievalK ?? runtimeConfig.collectionDefaults.retrievalK,
    retrievalDistanceThreshold:
      input.retrievalDistanceThreshold ?? runtimeConfig.collectionDefaults.retrievalDistanceThreshold,
    ...defaultEmbeddingForCreate(input, embeddingDefault),
  };
}

/**
 * The embedding of a new collection. A request that names no provider gets the default's provider. The default's
 * model (and, for openai-compatible, its service) fill in what the request leaves out, as long as the request does
 * not pick another provider or service. Otherwise the built-in provider falls back to its default model, and
 * openai-compatible needs the model in the request (it depends on the chosen embedding service).
 */
function defaultEmbeddingForCreate(
  input: Partial<CreateCollectionInput>,
  embeddingDefault: EmbeddingDefault,
): { embeddingProvider: EmbeddingProvider; embeddingModel: string; embeddingServiceId?: string } {
  const provider = input.embeddingProvider ?? embeddingDefault.provider;
  const followsDefault = provider === embeddingDefault.provider
    && (provider !== "openai-compatible" || !input.embeddingServiceId || input.embeddingServiceId === embeddingDefault.serviceId);
  const embeddingServiceId = input.embeddingServiceId
    ?? (provider === "openai-compatible" && followsDefault ? embeddingDefault.serviceId ?? undefined : undefined);
  const embeddingModel = input.embeddingModel
    || (followsDefault ? embeddingDefault.model : provider === "builtin" ? DEFAULT_BUILTIN_EMBEDDING_MODEL : "");
  return { embeddingProvider: provider, embeddingModel, ...(embeddingServiceId ? { embeddingServiceId } : {}) };
}

export function buildCreateValidationDraft(
  input: CreateCollectionInput,
): CollectionValidationDraft {
  const changedFields = VALIDATION_FIELD_ORDER.filter((field) => {
    if (field === "description") return input.description !== undefined;
    if (RERANK_FIELDS.includes(field)) return input[field as keyof CreateCollectionInput] != null;
    if (field === "hybridSearch") return input.hybridSearch === true;
    if (field === "keywordWeight") return input.keywordWeight != null;
    if (field === "neighbourPassages") return input.neighbourPassages === true;
    if (field === "neighbourWindow") return input.neighbourWindow != null;
    return true;
  });

  return {
    mode: "create",
    status: "creating",
    displayName: input.displayName,
    description: input.description,
    embeddingProvider: input.embeddingProvider ?? "builtin",
    embeddingModel: input.embeddingModel,
    embeddingServiceId: input.embeddingServiceId ?? null,
    vectorStoreId: input.vectorStoreId || LEGACY_VECTOR_STORE_ID,
    chunkSize: input.chunkSize,
    chunkOverlap: input.chunkOverlap,
    retrievalK: input.retrievalK,
    retrievalDistanceThreshold: input.retrievalDistanceThreshold,
    rerankModel: input.rerankModel ?? null,
    rerankCandidates: input.rerankCandidates ?? null,
    rerankMinScore: input.rerankMinScore ?? null,
    hybridSearch: input.hybridSearch ?? false,
    keywordWeight: input.keywordWeight ?? null,
    neighbourPassages: input.neighbourPassages ?? false,
    neighbourWindow: input.neighbourWindow ?? null,
    changedFields,
  };
}

function buildChangedFields(collection: RagCollection, patch: UpdateCollectionPatch): string[] {
  const changed: string[] = [];
  const pushIfChanged = <K extends keyof UpdateCollectionPatch>(field: K, current: UpdateCollectionPatch[K]) => {
    if (patch[field] !== undefined && patch[field] !== current) {
      changed.push(String(field));
    }
  };

  pushIfChanged("displayName", collection.displayName);
  if (patch.description !== undefined && patch.description !== collection.description) changed.push("description");
  pushIfChanged("distanceMetric", collection.distanceMetric);
  pushIfChanged("sourceFolder", collection.sourceFolder ?? undefined);
  pushIfChanged("chunkSize", collection.chunkSize);
  pushIfChanged("chunkOverlap", collection.chunkOverlap);
  pushIfChanged("retrievalK", collection.retrievalK);
  pushIfChanged("retrievalDistanceThreshold", collection.retrievalDistanceThreshold);
  for (const field of RERANK_FIELDS as ("rerankModel" | "rerankCandidates" | "rerankMinScore")[]) {
    if (patch[field] !== undefined && (patch[field] ?? null) !== (collection[field] ?? null)) changed.push(field);
  }
  if (patch.hybridSearch !== undefined && patch.hybridSearch !== collection.hybridSearch) changed.push("hybridSearch");
  if (patch.keywordWeight !== undefined && patch.keywordWeight !== collection.keywordWeight) changed.push("keywordWeight");
  if (patch.neighbourPassages !== undefined && patch.neighbourPassages !== collection.neighbourPassages) changed.push("neighbourPassages");
  if (patch.neighbourWindow !== undefined && patch.neighbourWindow !== collection.neighbourWindow) changed.push("neighbourWindow");
  pushIfChanged("embeddingProvider", collection.embeddingProvider);
  pushIfChanged("embeddingModel", collection.embeddingModel);
  if (patch.embeddingServiceId !== undefined) {
    const nextProvider = patch.embeddingProvider ?? collection.embeddingProvider;
    if (normalizeEmbeddingServiceId(nextProvider, patch.embeddingServiceId)
      !== normalizeEmbeddingServiceId(collection.embeddingProvider, collection.embeddingServiceId)) {
      changed.push("embeddingServiceId");
    }
  }
  if (patch.vectorStoreId !== undefined && patch.vectorStoreId !== desiredVectorStoreId(collection)) {
    changed.push("vectorStoreId");
  }

  return changed;
}

/**
 * Refuses chunk settings that cannot be indexed (the overlap must be smaller than the chunk size), on the values the
 * collection ends up with: a create with the defaults filled in, or an update merged with the stored values. Without
 * it a create or PATCH would save settings that only fail later, in the next index job.
 */
export function assertChunkSettings(settings: { chunkSize: number; chunkOverlap: number }): void {
  if (settings.chunkOverlap >= settings.chunkSize) {
    throw new HttpError(
      400,
      "INVALID_REQUEST_BODY",
      `chunkOverlap (${settings.chunkOverlap}) must be smaller than chunkSize (${settings.chunkSize}).`,
      { issues: [{ path: ["chunkOverlap"], message: "must be smaller than chunkSize" }] },
    );
  }
}

export function buildUpdateValidationDraft(
  collection: RagCollection,
  patch: UpdateCollectionPatch,
): CollectionValidationDraft {
  const changedFields = buildChangedFields(collection, patch);

  return {
    mode: "update",
    id: collection.id,
    status: collection.status,
    sourceFolder: collection.sourceFolder,
    displayName: patch.displayName ?? collection.displayName,
    description: patch.description ?? collection.description,
    embeddingProvider: patch.embeddingProvider ?? collection.embeddingProvider,
    embeddingModel: patch.embeddingModel ?? collection.embeddingModel,
    embeddingServiceId: patch.embeddingServiceId !== undefined ? patch.embeddingServiceId : collection.embeddingServiceId ?? null,
    vectorStoreId: patch.vectorStoreId ?? desiredVectorStoreId(collection),
    activeVectorStoreId: activeVectorStoreId(collection) ?? undefined,
    chunkSize: patch.chunkSize ?? collection.chunkSize,
    chunkOverlap: patch.chunkOverlap ?? collection.chunkOverlap,
    retrievalK: patch.retrievalK ?? collection.retrievalK,
    retrievalDistanceThreshold: patch.retrievalDistanceThreshold ?? collection.retrievalDistanceThreshold,
    rerankModel: patch.rerankModel !== undefined ? patch.rerankModel : collection.rerankModel ?? null,
    rerankCandidates: patch.rerankCandidates !== undefined ? patch.rerankCandidates : collection.rerankCandidates ?? null,
    rerankMinScore: patch.rerankMinScore !== undefined ? patch.rerankMinScore : collection.rerankMinScore ?? null,
    hybridSearch: patch.hybridSearch ?? collection.hybridSearch,
    keywordWeight: patch.keywordWeight !== undefined ? patch.keywordWeight : collection.keywordWeight,
    neighbourPassages: patch.neighbourPassages ?? collection.neighbourPassages,
    neighbourWindow: patch.neighbourWindow !== undefined ? patch.neighbourWindow : collection.neighbourWindow,
    changedFields,
    activePhysicalCollection: collection.activePhysicalCollection,
    activeVersion: collection.activeVersion,
  };
}

const FOLDER_DOCUMENTS_ACTION = "Add supported documents to the collection's server folder, then re-index.";

const UPLOAD_DOCUMENTS_ACTION =
  "Upload documents to this collection (the Documents tab in the admin panel, or POST /v1/admin/collections/<id>/files), then re-index.";

/**
 * Whether the collection has documents to index. Before a re-index (no changes) a missing document blocks; when
 * settings are saved it is only a warning, because settings may be set before documents are uploaded.
 */
async function analyzeSourcePath(
  draft: CollectionValidationDraft,
  runtimeConfig: ResolvedConfig,
  settingsChange: boolean,
): Promise<{ blockers: CollectionValidationIssue[]; warnings: CollectionValidationIssue[] }> {
  // A new collection has no documents yet; they are uploaded after it is created.
  if (draft.mode === "create" || !draft.id) return { blockers: [], warnings: [] };
  const issues = (issue: CollectionValidationIssue) =>
    settingsChange ? { blockers: [], warnings: [issue] } : { blockers: [issue], warnings: [] };

  const sourceFolder = draft.sourceFolder ?? null;
  const noDocuments = (): CollectionValidationIssue => sourceFolder === null
    ? makeIssue("NO_INDEXABLE_DOCUMENTS", "This collection has no documents.", runtimeConfig, UPLOAD_DOCUMENTS_ACTION)
    : makeIssue("NO_INDEXABLE_DOCUMENTS", `The server folder "${sourceFolder}" has no indexable documents.`, runtimeConfig, FOLDER_DOCUMENTS_ACTION);

  try {
    // Only whether a supported file is there: reading (and parsing) them is the index job's work, in the parsing
    // worker. A missing folder (nothing uploaded yet) lists no files. A file without text still fails the job.
    const source = await resolveCollectionSource(runtimeConfig, { id: draft.id, sourceFolder });
    const files = await listCollectionFiles(source.folder);
    return files.some((file) => file.supported) ? { blockers: [], warnings: [] } : issues(noDocuments());
  } catch (error) {
    // Our own HttpErrors (INVALID_SOURCE_FOLDER, ...) name only the relative folder; a raw file system error of a
    // server folder would name an absolute server path, so it is not passed on.
    const message = error instanceof HttpError || sourceFolder === null
      ? (error instanceof Error ? error.message : String(error))
      : `The server folder "${sourceFolder}" cannot be read.`;
    return issues(
      makeIssue("INDEXING_SOURCE_UNREADABLE", `The documents of this collection cannot be read. ${message}`.trim(), runtimeConfig),
    );
  }
}

export async function validateCollectionDraft(
  draft: CollectionValidationDraft,
  runtimeConfig: ResolvedConfig,
  registry?: CollectionRegistry,
  context?: RequestContext,
  healthChecks: CollectionValidationHealthChecks = {},
  vectorStores?: VectorStoreResolver,
): Promise<CollectionValidationResult> {
  const blockers: CollectionValidationIssue[] = [];
  const warnings: CollectionValidationIssue[] = [];
  const stores = vectorStoresFor(runtimeConfig, vectorStores);
  // The store the next re-index builds in, and the one the active index is read from (installed ones only).
  const targetStoreId = draft.vectorStoreId || LEGACY_VECTOR_STORE_ID;
  const targetStore = describeVectorStore(stores, targetStoreId);
  const activeStore = draft.activePhysicalCollection
    ? describeVectorStore(stores, draft.activeVectorStoreId || LEGACY_VECTOR_STORE_ID)
    : null;
  const healthCheckFor = (kind: string) => (kind === "chroma"
    ? healthChecks.checkChromaHealth ?? checkChromaHealth
    : healthChecks.checkVectorStoreHealth ?? checkChromaHealth);
  const hasAnyChanges = draft.changedFields.length > 0;
  const requiresReindexChecks = draft.mode === "create" || !hasAnyChanges || hasChangedField(draft, REINDEX_FIELDS);
  const requiresEmbeddingChecks = draft.mode === "create" || !hasAnyChanges || hasChangedField(draft, EMBEDDING_FIELDS);
  const requiresChromaChecks = draft.mode === "create" || !hasAnyChanges || hasChangedField(draft, REINDEX_FIELDS);

  if (draft.chunkOverlap >= draft.chunkSize) {
    blockers.push(makeIssue(
      "COLLECTION_CHUNK_OVERLAP_INVALID",
      `chunkOverlap (${draft.chunkOverlap}) must be smaller than chunkSize (${draft.chunkSize}).`,
      runtimeConfig,
    ));
  }

  const [sourceResult, embeddingResult, chromaResult, activePhysicalResult, activeJob] = await Promise.all([
    requiresReindexChecks
      ? analyzeSourcePath(draft, runtimeConfig, hasAnyChanges)
      : Promise.resolve({ blockers: [], warnings: [] }),
    requiresEmbeddingChecks && draft.embeddingModel
      ? resolveEmbeddingTarget({
        registry,
        runtimeConfig,
        context: context ?? { tenantId: "default", userId: "local-dev", requestId: "validate" },
        target: { provider: draft.embeddingProvider, model: draft.embeddingModel, serviceId: draft.embeddingServiceId },
      }).then((target) => (healthChecks.checkEmbeddingTarget ?? checkEmbeddingTarget)(runtimeConfig, target))
      : Promise.resolve(null),
    requiresChromaChecks && targetStore
      ? healthCheckFor(targetStore.kind)(runtimeConfig, { store: stores.get(targetStore.id) }).catch((error) => ({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        details: {
          reachable: false,
        },
      }))
      : Promise.resolve(null),
    requiresChromaChecks && draft.activePhysicalCollection && activeStore
      ? healthCheckFor(activeStore.kind)(runtimeConfig, {
        collectionName: draft.activePhysicalCollection,
        store: stores.get(activeStore.id),
      }).catch((error) => ({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        details: {
          reachable: false,
          collectionReadable: false,
        },
      }))
      : Promise.resolve(null),
    draft.id && registry && context
      ? registry.getActiveJobForCollection(context, draft.id)
      : Promise.resolve(null),
  ]);

  blockers.push(...sourceResult.blockers);
  warnings.push(...sourceResult.warnings);

  if (requiresEmbeddingChecks && !draft.embeddingModel) {
    blockers.push(makeIssue(
      "EMBEDDING_MODEL_MISSING",
      `An embedding model is required for the ${draft.embeddingProvider} provider.`,
      runtimeConfig,
    ));
  }

  if (embeddingResult) {
    const embedding = describeEmbeddingReadiness(embeddingResult);
    if (embedding.status === "fail") {
      blockers.push(makeIssue(embedding.code, embedding.message, runtimeConfig));
    } else if (embedding.status === "warn") {
      warnings.push(makeIssue(embedding.code, embedding.message, runtimeConfig));
    }
  }

  if (requiresChromaChecks && !targetStore) {
    blockers.push(makeIssue(
      "VECTOR_STORE_NOT_INSTALLED",
      `Vector store "${targetStoreId}" is not installed on this server.`,
      runtimeConfig,
    ));
  }

  if (chromaResult && targetStore) {
    if (!chromaResult.ok) {
      const where = targetStore.location ? ` at ${targetStore.location}` : "";
      blockers.push(makeIssue(
        targetStore.kind === "chroma" ? "CHROMA_UNREACHABLE" : "VECTOR_STORE_UNREACHABLE",
        `${targetStore.label} is not reachable${where}. ${chromaResult.error ?? ""}`.trim(),
        runtimeConfig,
      ));
    }
  }

  // (In the target store, an unreachable store is already a blocker above; another store's index is checked alone.)
  if (draft.activePhysicalCollection && activePhysicalResult && (activeStore?.id !== targetStore?.id || chromaResult?.ok)) {
    const readable = activePhysicalResult?.details?.collectionReadable === true;
    if (!readable) {
      warnings.push(makeIssue(
        "COLLECTION_ACTIVE_PHYSICAL_UNREADABLE",
        `Active physical collection ${draft.activePhysicalCollection} is not readable.`,
        runtimeConfig,
      ));
    }
  }

  if (activeJob && (activeJob.status === "queued" || activeJob.status === "running")) {
    blockers.push(makeIssue(
      "COLLECTION_INDEX_JOB_ACTIVE",
      activeJob.status === "running"
        ? `Index job ${activeJob.id} is running.`
        : `Index job ${activeJob.id} is queued.`,
      runtimeConfig,
    ));
  }

  return {
    blockers,
    warnings,
    recommendedActions: unique(
      [...blockers, ...warnings]
        .map((issue) => issue.recommendedAction)
        .filter((action): action is string => Boolean(action)),
    ),
    impact: buildImpact(draft),
  };
}
