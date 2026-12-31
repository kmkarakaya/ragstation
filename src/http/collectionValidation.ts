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
import { normalizeEmbeddingServiceId } from "../collections/indexState.js";
import { getBuiltinEmbeddingModelSpec } from "../embeddings/models.js";
import { parseDefaultEmbeddingSetting } from "../embeddings/defaultEmbeddingSetting.js";
import { getBuiltinRerankModelSpec } from "../reranking/models.js";
import { normalizeOcrLanguages, sameOcrLanguages } from "../ocr/settings.js";
import { normalizeJsonMapping, sameJsonMapping, type JsonMapping } from "../ingestion/jsonMapping.js";
import { recommendedActionFor, unique } from "../readiness.js";
import type { VectorStoreAdapter } from "../vectorStores/types.js";
import { vectorStoreDisplayUrl } from "../vectorStores/index.js";
import { HttpError } from "./errors.js";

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
  mmr?: boolean;
  mmrLambda?: number | null;
  ocr?: boolean;
  ocrLanguages?: string[] | null;
  jsonMapping?: JsonMapping | null;
  changedFields: string[];
  activePhysicalCollection?: string;
  activeVersion?: string;
};

export type CollectionValidationHealthChecks = {
  checkChromaHealth?: typeof checkChromaHealth;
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
  "systemPrompt",
  "retrievalK",
  "retrievalDistanceThreshold",
  "rerankModel",
  "rerankCandidates",
  "rerankMinScore",
  "hybridSearch",
  "keywordWeight",
  "neighbourPassages",
  "neighbourWindow",
  "mmr",
  "mmrLambda",
]);

const REINDEX_FIELDS = new Set([
  "distanceMetric",
  "chunkSize",
  "chunkOverlap",
  "embeddingProvider",
  "embeddingModel",
  "embeddingServiceId",
  "sourceFolder",
  "ocr",
  "ocrLanguages",
  "jsonMapping",
]);

const EMBEDDING_FIELDS = new Set([
  "embeddingProvider",
  "embeddingModel",
  "embeddingServiceId",
]);

const VALIDATION_FIELD_ORDER = [
  "displayName",
  "description",
  "systemPrompt",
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
  "mmr",
  "mmrLambda",
  "embeddingProvider",
  "embeddingModel",
  "embeddingServiceId",
  "ocr",
  "ocrLanguages",
  "jsonMapping",
];

function buildImpact(draft: CollectionValidationDraft): CollectionValidationImpact {
  const changedFields = VALIDATION_FIELD_ORDER.filter((field) => draft.changedFields.includes(field));
  const immediateFields = changedFields.filter((field) => IMMEDIATE_FIELDS.has(field));
  const reindexFields = changedFields.filter((field) => REINDEX_FIELDS.has(field));

  if (draft.mode === "create") {
    const createImmediate = ["displayName", "description", "systemPrompt", ...RERANK_FIELDS, "hybridSearch", "keywordWeight", "neighbourPassages", "neighbourWindow", "mmr", "mmrLambda"];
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

export function buildCreateCollectionInput(
  input: Partial<CreateCollectionInput>,
  runtimeConfig: ResolvedConfig,
): CreateCollectionInput {
  // The collection's documents are uploaded into its own folder (data/collections/<id>) once it exists.
  return {
    displayName: input.displayName as string,
    description: input.description,
    embeddingServiceId: input.embeddingServiceId,
    systemPrompt: input.systemPrompt,
    // undefined = not chosen: the server-wide default applies — a configured default whose model is gone refuses
    // the creation (defaultRerankForCreate), never a silent fallback; null stays the explicit "no reranker".
    rerankModel: input.rerankModel !== undefined ? input.rerankModel : defaultRerankForCreate(runtimeConfig),
    rerankCandidates: input.rerankCandidates,
    rerankMinScore: input.rerankMinScore,
    hybridSearch: input.hybridSearch ?? runtimeConfig.collectionDefaults.hybridSearch,
    keywordWeight: input.keywordWeight,
    neighbourPassages: input.neighbourPassages ?? runtimeConfig.collectionDefaults.neighbourPassages,
    neighbourWindow: input.neighbourWindow,
    mmr: input.mmr ?? false,
    mmrLambda: input.mmrLambda,
    ocr: input.ocr ?? false,
    ocrLanguages: normalizeOcrLanguages(input.ocrLanguages),
    jsonMapping: normalizeJsonMapping(input.jsonMapping),
    distanceMetric: input.distanceMetric ?? runtimeConfig.collectionDefaults.distanceMetric,
    chunkSize: input.chunkSize ?? runtimeConfig.collectionDefaults.chunkSize,
    chunkOverlap: input.chunkOverlap ?? runtimeConfig.collectionDefaults.chunkOverlap,
    retrievalK: input.retrievalK ?? runtimeConfig.collectionDefaults.retrievalK,
    retrievalDistanceThreshold:
      input.retrievalDistanceThreshold ?? runtimeConfig.collectionDefaults.retrievalDistanceThreshold,
    ...defaultEmbeddingForCreate(input),
  };
}

/**
 * A creation request "names its own embedding" when it carries any of the three embedding fields; the server-wide
 * default never overrides an explicit choice, not even a partial one.
 */
function namesOwnEmbedding(request: {
  embeddingProvider?: EmbeddingProvider;
  embeddingModel?: string;
  embeddingServiceId?: string;
}): boolean {
  return request.embeddingProvider !== undefined || request.embeddingModel !== undefined || request.embeddingServiceId !== undefined;
}

const MISSING_DEFAULT_SUFFIX = " Change the default under Settings → New collections, or name the collection's own in the creation request.";

/**
 * The embedding a new collection inherits from the server-wide default (the setting `defaultEmbeddingModel`):
 * the target it encodes — or null when no default applies, because none is configured or the request names an
 * embedding of its own. A default whose target is gone refuses the creation with a 422 naming the missing default
 * and where to change it; there is never a silent fallback.
 */
export async function creationEmbeddingDefault(
  request: {
    embeddingProvider?: EmbeddingProvider;
    embeddingModel?: string;
    embeddingServiceId?: string;
  },
  runtimeConfig: ResolvedConfig,
  deps: {
    registry?: Pick<CollectionRegistry, "getEmbeddingService">;
    context?: RequestContext;
  },
): Promise<{ provider: EmbeddingProvider; model: string; serviceId?: string } | null> {
  if (namesOwnEmbedding(request)) return null;
  const setting = parseDefaultEmbeddingSetting(runtimeConfig.collectionDefaults.defaultEmbeddingModel ?? "");
  if (setting === null) {
    throw new HttpError(
      422,
      "DEFAULT_EMBEDDING_MODEL_MISSING",
      `The default embedding model of new collections, "${runtimeConfig.collectionDefaults.defaultEmbeddingModel}", is neither a model id nor a service pair.${MISSING_DEFAULT_SUFFIX}`,
    );
  }
  if (setting.kind === "none") return null;
  if (setting.kind === "local") {
    if (!getBuiltinEmbeddingModelSpec(setting.model)) {
      throw new HttpError(
        422,
        "DEFAULT_EMBEDDING_MODEL_MISSING",
        `The default embedding model of new collections, "${setting.model}", is not a model this server knows.${MISSING_DEFAULT_SUFFIX}`,
      );
    }
    return { provider: "builtin", model: setting.model };
  }
  const service = deps.registry && deps.context
    ? await deps.registry.getEmbeddingService(deps.context, setting.serviceId)
    : null;
  if (!service) {
    throw new HttpError(
      422,
      "DEFAULT_EMBEDDING_SERVICE_MISSING",
      `The default embedding of new collections is the model "${setting.model}" on the embedding service "${setting.serviceId}", which does not exist.${MISSING_DEFAULT_SUFFIX}`,
    );
  }
  return { provider: "openai-compatible", model: setting.model, serviceId: setting.serviceId };
}

/**
 * The reranker a creation inherits when it names none: the server-wide default (the setting `defaultRerankModel`).
 * A configured default whose model is gone refuses the creation — never a silent fallback; an explicit rerankModel
 * (null included) always bypasses the default.
 */
function defaultRerankForCreate(runtimeConfig: ResolvedConfig): string | undefined {
  const configured = runtimeConfig.collectionDefaults.defaultRerankModel;
  if (!configured) return undefined;
  if (!getBuiltinRerankModelSpec(configured)) {
    throw new HttpError(
      422,
      "DEFAULT_RERANK_MODEL_MISSING",
      `The default reranker of new collections, "${configured}", is not a model this server knows. Change the default under Settings → New collections, or choose the collection's own reranker.`,
    );
  }
  return configured;
}

/**
 * What the server-wide model defaults resolve to for a creation that names nothing of its own, for clients that
 * build a creation form (GET /v1/admin/config/defaults): the target as configured, plus a missing note when its
 * target is gone — the creation of a collection relying on it is refused with a 422, so the client can warn
 * before the attempt.
 */
export type CreationModelDefaultsDescription = {
  embeddingProvider: EmbeddingProvider;
  embeddingModel: string;
  embeddingServiceId?: string;
  embeddingServiceName?: string;
  /** Which default target is gone (set only then): the creation of a collection relying on it is refused. */
  embeddingDefaultMissing?: string;
  /** "" = no reranker default. */
  rerankModel: string;
  rerankDefaultMissing?: string;
};

export async function describeCreationModelDefaults(
  runtimeConfig: ResolvedConfig,
  deps: {
    registry?: Pick<CollectionRegistry, "getEmbeddingService">;
    context?: RequestContext;
  },
): Promise<CreationModelDefaultsDescription> {
  const description: CreationModelDefaultsDescription = {
    embeddingProvider: "builtin",
    embeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL,
    rerankModel: "",
  };
  const embeddingSetting = parseDefaultEmbeddingSetting(runtimeConfig.collectionDefaults.defaultEmbeddingModel ?? "");
  if (embeddingSetting === null) {
    description.embeddingDefaultMissing = `the setting value "${runtimeConfig.collectionDefaults.defaultEmbeddingModel}" is neither a model id nor a service pair`;
  } else if (embeddingSetting.kind === "local") {
    description.embeddingModel = embeddingSetting.model;
    if (!getBuiltinEmbeddingModelSpec(embeddingSetting.model)) {
      description.embeddingDefaultMissing = `the model "${embeddingSetting.model}" is not a model this server knows`;
    }
  } else if (embeddingSetting.kind === "service") {
    description.embeddingProvider = "openai-compatible";
    description.embeddingModel = embeddingSetting.model;
    description.embeddingServiceId = embeddingSetting.serviceId;
    const service = deps.registry && deps.context
      ? await deps.registry.getEmbeddingService(deps.context, embeddingSetting.serviceId)
      : null;
    if (service) description.embeddingServiceName = service.displayName;
    else description.embeddingDefaultMissing = `the embedding service "${embeddingSetting.serviceId}" does not exist`;
  }
  const rerankDefault = runtimeConfig.collectionDefaults.defaultRerankModel;
  if (rerankDefault) {
    description.rerankModel = rerankDefault;
    if (!getBuiltinRerankModelSpec(rerankDefault)) {
      description.rerankDefaultMissing = `the model "${rerankDefault}" is not a model this server knows`;
    }
  }
  return description;
}

/**
 * The legacy resolution of a creation's embedding when no server-wide default applies: the built-in provider and
 * its model unless the request says otherwise. The server-wide default is applied by the caller
 * (creationEmbeddingDefault), never here.
 */
function defaultEmbeddingForCreate(
  input: Partial<CreateCollectionInput>,
): { embeddingProvider: EmbeddingProvider; embeddingModel: string } {
  const provider = input.embeddingProvider ?? "builtin";
  if (input.embeddingModel) {
    return { embeddingProvider: provider, embeddingModel: input.embeddingModel };
  }
  return {
    embeddingProvider: provider,
    embeddingModel: provider === "builtin" ? DEFAULT_BUILTIN_EMBEDDING_MODEL : "",
  };
}

export function buildCreateValidationDraft(
  input: CreateCollectionInput,
): CollectionValidationDraft {
  const changedFields = VALIDATION_FIELD_ORDER.filter((field) => {
    if (field === "description") return input.description !== undefined;
    // A prompt equal to the default it would follow is stored as none, so an unchanged one is not a change.
    if (field === "systemPrompt") return input.systemPrompt != null;
    if (RERANK_FIELDS.includes(field)) return input[field as keyof CreateCollectionInput] != null;
    if (field === "hybridSearch") return input.hybridSearch === true;
    if (field === "keywordWeight") return input.keywordWeight != null;
    if (field === "neighbourPassages") return input.neighbourPassages === true;
    if (field === "neighbourWindow") return input.neighbourWindow != null;
    if (field === "mmr") return input.mmr === true;
    if (field === "mmrLambda") return input.mmrLambda != null;
    if (field === "ocr") return input.ocr === true;
    if (field === "ocrLanguages") return input.ocr === true;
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
    mmr: input.mmr ?? false,
    mmrLambda: input.mmrLambda ?? null,
    ocr: input.ocr ?? false,
    ocrLanguages: input.ocr === true ? normalizeOcrLanguages(input.ocrLanguages) : null,
    jsonMapping: normalizeJsonMapping(input.jsonMapping),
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
  if (patch.systemPrompt !== undefined && (patch.systemPrompt ?? null) !== (collection.systemPrompt ?? null)) {
    changed.push("systemPrompt");
  }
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
  if (patch.mmr !== undefined && patch.mmr !== collection.mmr) changed.push("mmr");
  if (patch.mmrLambda !== undefined && (patch.mmrLambda ?? null) !== (collection.mmrLambda ?? null)) changed.push("mmrLambda");
  if (patch.ocr !== undefined && patch.ocr !== collection.ocr) changed.push("ocr");
  if (patch.ocrLanguages !== undefined) {
    const nextLanguages = normalizeOcrLanguages(patch.ocrLanguages);
    // While OCR is off the languages have no effect on the index (they are kept for when it is switched on).
    if ((patch.ocr ?? collection.ocr) === true && !sameOcrLanguages(nextLanguages, collection.ocrLanguages)) changed.push("ocrLanguages");
  }
  if (patch.jsonMapping !== undefined && !sameJsonMapping(normalizeJsonMapping(patch.jsonMapping), collection.jsonMapping)) {
    changed.push("jsonMapping");
  }
  pushIfChanged("embeddingProvider", collection.embeddingProvider);
  pushIfChanged("embeddingModel", collection.embeddingModel);
  if (patch.embeddingServiceId !== undefined) {
    const nextProvider = patch.embeddingProvider ?? collection.embeddingProvider;
    if (normalizeEmbeddingServiceId(nextProvider, patch.embeddingServiceId)
      !== normalizeEmbeddingServiceId(collection.embeddingProvider, collection.embeddingServiceId)) {
      changed.push("embeddingServiceId");
    }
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
    mmr: patch.mmr ?? collection.mmr,
    mmrLambda: patch.mmrLambda !== undefined ? patch.mmrLambda : collection.mmrLambda,
    ocr: patch.ocr ?? collection.ocr,
    ocrLanguages: (patch.ocr ?? collection.ocr) === true
      ? normalizeOcrLanguages(patch.ocrLanguages !== undefined ? patch.ocrLanguages : collection.ocrLanguages)
      : null,
    jsonMapping: normalizeJsonMapping(patch.jsonMapping !== undefined ? patch.jsonMapping : collection.jsonMapping),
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
  /**
   * The app's one vector store adapter, so the reachability and readability checks talk to the store the app was
   * given; the config-built one is only a fallback for a caller that has none.
   */
  vectorStoreAdapter?: VectorStoreAdapter,
): Promise<CollectionValidationResult> {
  const blockers: CollectionValidationIssue[] = [];
  const warnings: CollectionValidationIssue[] = [];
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
    requiresChromaChecks
      ? (healthChecks.checkChromaHealth ?? checkChromaHealth)(runtimeConfig, { vectorStoreAdapter }).catch((error) => ({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        details: {
          reachable: false,
        },
      }))
      : Promise.resolve(null),
    requiresChromaChecks && draft.activePhysicalCollection
      ? (healthChecks.checkChromaHealth ?? checkChromaHealth)(runtimeConfig, {
        collectionName: draft.activePhysicalCollection,
        vectorStoreAdapter,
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

  if (chromaResult) {
    if (!chromaResult.ok) {
      blockers.push(makeIssue(
        "VECTOR_STORE_UNREACHABLE",
        `The vector store is not reachable at ${vectorStoreDisplayUrl(runtimeConfig)}. ${chromaResult.error ?? ""}`.trim(),
        runtimeConfig,
      ));
    }
  }

  if (draft.activePhysicalCollection && activePhysicalResult && chromaResult?.ok) {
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
