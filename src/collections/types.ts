import type { DistanceMetric } from "../config.js";
import type { SourceFileStamp } from "../documents/collectionFiles.js";
import type { EmbeddingProvider } from "../embeddings/models.js";
import type { LocalModelStore } from "../localModels/types.js";
import type { OperationalLogEvent, OperationalLogStatus } from "../observability/logger.js";

export type RequestContext = {
  requestId: string;
  tenantId: string;
  userId: string;
};

export type CollectionStatus = "creating" | "indexing" | "ready" | "failed" | "archived";
export type IndexJobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";
export type PhysicalCollectionStatus = "building" | "failed_build" | "active" | "retired" | "delete_pending" | "deleted" | "cleanup_failed";
export type IndexJobEventLevel = "info" | "warning" | "error";
export type IndexJobEventStage =
  | "queued"
  | "running"
  | "preparing_target"
  | "loading_source"
  | "chunking"
  | "indexing"
  | "verifying"
  | "succeeded"
  | "failed"
  | "cancelled";
export type IndexJobEventCode =
  | "JOB_QUEUED"
  | "JOB_WAITING_FOR_SLOT"
  | "JOB_RUNNING"
  | "TARGET_RECORD_CREATED"
  | "PHYSICAL_COLLECTION_CREATING"
  | "SOURCE_ANALYSIS_STARTED"
  | "SOURCE_ANALYSIS_COMPLETED"
  | "CHUNKING_STARTED"
  | "CHUNKING_COMPLETED"
  | "INDEX_MODE_SELECTED"
  | "CHUNKS_REUSED"
  | "CHUNK_COPY_FALLBACK"
  | "VECTOR_INDEXING_STARTED"
  | "CHUNKS_EMBEDDED"
  | "CHUNKS_WRITTEN"
  | "VECTOR_INDEXING_COMPLETED"
  | "READABILITY_CHECK_STARTED"
  | "READABILITY_CHECK_COMPLETED"
  | "JOB_SUCCEEDED"
  | "JOB_FAILED"
  | "JOB_CANCELLED"
  | "FILE_SKIPPED"
  | "FILE_WARNING";
export type IndexJobEventProgressUnit = "files" | "documents" | "chunks";

export type IndexJobEventProgress = {
  phase: number;
  phaseCount: number;
  itemsCompleted?: number;
  itemsTotal?: number;
  unit?: IndexJobEventProgressUnit;
};

export type CollectionIndexSnapshot = {
  distanceMetric: DistanceMetric;
  chunkSize: number;
  chunkOverlap: number;
  embeddingProvider: EmbeddingProvider;
  embeddingModel: string;
  /** Normalized: null for builtin, the service id for openai-compatible. */
  embeddingServiceId: string | null;
  /**
   * The vector store (an installed store's id) the index is in. Parsed snapshots always carry it ("chroma" for indexes
   * built before stores were selectable); a missing value means "chroma".
   */
  vectorStoreId?: string;
  /**
   * Vector length of the index (recorded when it was built; absent for older indexes). Not a setting, so it is never
   * a "changed field"; searches compare the query vector with it before calling the store.
   */
  embeddingDimensions?: number;
  /**
   * INDEX_FORMAT_VERSION of the loaders and chunker the index was built with (src/ingestion/chunking.ts).
   * Only on snapshots of indexes built since incremental re-index; not a saved setting, so it is never compared
   * as a "changed field" (see indexState.ts), only by the incremental re-index check.
   */
  formatVersion?: number;
  /**
   * indexFormatFingerprint(): the format version plus the versions of the packages that read and split files. Like
   * formatVersion, only compared by the incremental re-index check.
   */
  formatFingerprint?: string;
  /**
   * openai-compatible: the base URL the vectors came from (normalized, never a key); null for builtin. An edited
   * service (or a changed server URL) with the same id and model makes the next re-index rebuild everything.
   * Only compared by the incremental re-index check.
   */
  embeddingEndpoint?: string | null;
  /** Source folder the index was built from (null = uploaded documents). Absent in older snapshots = null. */
  sourceFolder?: string | null;
};

export type CollectionIndexState = {
  status: "no_active_index" | "synced" | "reindex_required";
  reindexRequired: boolean;
  activeSnapshot: CollectionIndexSnapshot | null;
  desiredSnapshot: CollectionIndexSnapshot;
  changedFields: Array<keyof CollectionIndexSnapshot>;
  /** Documents were uploaded (added or replaced) through the API since the last successful index; deletes apply to the index at once. */
  documentsChanged: boolean;
  /** Why a re-index is required, in machine-readable form (empty when the index is in sync). */
  reasons: CollectionIndexReason[];
  note: string;
};

export type CollectionIndexReason = "no_active_index" | "settings_changed" | "documents_changed" | "reading_improved";

export type RagCollection = {
  id: string;
  tenantId: string;
  displayName: string;
  description?: string;
  status: CollectionStatus;
  activePhysicalCollection?: string;
  activeVersion?: string;
  /** Embedding for the next re-index (desired). Reads always use the active pair below. */
  embeddingProvider: EmbeddingProvider;
  embeddingModel: string;
  /**
   * Embedding service of an openai-compatible collection (desired): a service from the embedding services
   * API (admin panel: Embedding services). Required for openai-compatible collections.
   */
  embeddingServiceId?: string;
  /**
   * The vector store (id of an installed store) the next re-index builds in (desired). Reads use activeVectorStoreId;
   * a change takes effect with the next re-index, which copies the stored vectors over (no re-embedding).
   * The registry always sets it; a missing value (a hand-made object) means "chroma".
   */
  vectorStoreId?: string;
  /** The vector store the active index is in; unset while there is no active index. */
  activeVectorStoreId?: string;
  distanceMetric: DistanceMetric;
  chromaCollectionConfiguration: Record<string, unknown>;
  chunkSize: number;
  chunkOverlap: number;
  retrievalK: number;
  retrievalDistanceThreshold: number;
  /**
   * The collection's own system prompt for answers (its chatbot's character); absent = it follows the tenant's
   * default, else the built-in prompt (systemPrompts.ts). Never part of the public /v1/rag DTO.
   */
  systemPrompt?: string;
  /**
   * Subfolder of the server's source folders root (RAG_SOURCE_FOLDERS_DIR) this collection reads, relative with "/"
   * separators; null = uploaded documents.
   */
  sourceFolder: string | null;
  /**
   * Optional reranker (query time only, never a re-index): a built-in rerank model id; absent = off.
   * rerankCandidates: passages reranked per search (absent = DEFAULT_RERANK_CANDIDATES);
   * rerankMinScore: 0..1, passages scoring lower are dropped (absent = no filter).
   */
  rerankModel?: string;
  rerankCandidates?: number;
  rerankMinScore?: number;
  /**
   * Hybrid search (query time only, never a re-index): keyword (BM25) results fused with the vector results.
   * keywordWeight: weight of the keyword ranking in the fusion; null = the default (KEYWORD_WEIGHT_DEFAULT).
   */
  hybridSearch: boolean;
  keywordWeight: number | null;
  /**
   * Neighbouring passages (query time only, never a re-index): the passages around each passage found, in the same
   * file, go into the context too.
   * neighbourWindow: passages on each side, null = 1 (NEIGHBOUR_WINDOW_DEFAULT).
   */
  neighbourPassages: boolean;
  neighbourWindow: number | null;
  /** Embedding the active index was built with; queries must use it. */
  activeEmbeddingProvider?: EmbeddingProvider;
  activeEmbeddingModel?: string;
  activeEmbeddingServiceId?: string;
  /** Files with indexable content in the index (documentCount counts loaded parts: a PDF gives one per page). */
  indexedFileCount?: number;
  documentCount?: number;
  chunkCount?: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  lastIndexedAt?: string;
  /** Documents were uploaded (added or replaced) through the API since the last successful index; deletes apply to the index at once. */
  documentsChanged: boolean;
  indexState?: CollectionIndexState;
};

/** What the caller asked for: "auto" re-uses unchanged files when it can, "full" rebuilds everything. */
export type IndexJobRequestedMode = "auto" | "full";
/** How the job builds: "incremental" copies unchanged files from the active index, "full" reads and embeds all. */
export type IndexJobMode = "incremental" | "full";
/** Why a job builds everything (mode "full"). */
export type FullReindexReason =
  | "requested"
  | "no_active_index"
  | "snapshot_missing"
  | "format_version_changed"
  | "embedding_changed"
  | "chunk_settings_changed"
  | "distance_metric_changed"
  | "active_index_unreadable"
  | "active_index_incomplete";

/** The build's plan, recorded on the job as soon as it is known and completed at the end. */
export type IndexJobPlan = {
  mode: IndexJobMode;
  fullReason: FullReindexReason | null;
  reusedFileCount?: number;
  reusedChunkCount?: number;
};

/** File changes of an index job (size/time based, not content). File names are relative to the collection's folder. */
export type IndexJobChanges = {
  added: number;
  changed: number;
  removed: number;
  unchanged: number;
  /** Sorted, at most 20 each (the counts are complete). */
  addedFiles: string[];
  changedFiles: string[];
  removedFiles: string[];
};

export type IndexJob = {
  id: string;
  collectionId: string;
  tenantId: string;
  status: IndexJobStatus;
  targetPhysicalCollection: string;
  targetVersion: string;
  targetEmbeddingProvider: EmbeddingProvider;
  targetEmbeddingModel: string;
  targetEmbeddingServiceId?: string;
  /** The vector store the job builds in (the collection's desired store when the job was created). */
  targetVectorStoreId: string;
  targetChromaConfiguration: Record<string, unknown>;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  /** Files with indexable content in the index (documentCount counts loaded parts: a PDF gives one per page). */
  indexedFileCount?: number;
  documentCount?: number;
  chunkCount?: number;
  /** What the caller asked for (POST .../reindex `mode`); "auto" for jobs created before incremental re-index. */
  requestedMode: IndexJobRequestedMode;
  /** How the job builds; null until the build decided (shortly after it starts). */
  mode: IndexJobMode | null;
  /** Why everything is rebuilt; null for incremental jobs and before the decision. */
  fullReason: FullReindexReason | null;
  /** Files and chunks copied from the active index (incremental); null before the decision, 0 for full jobs. */
  reusedFileCount: number | null;
  reusedChunkCount: number | null;
  /** The user who started the job (`system:folder-scan` for the folder check, `system` for other system starts); null for old jobs. */
  requestedBy: string | null;
  /** Files added/changed/removed compared with the last succeeded job; null when unknown or not recorded yet. */
  changes: IndexJobChanges | null;
  lockToken: string;
  createdAt: string;
  updatedAt: string;
};

export type IndexJobEvent = {
  id: string;
  jobId: string;
  tenantId: string;
  collectionId: string;
  sequence: number;
  status: IndexJobStatus;
  stage: IndexJobEventStage;
  code: IndexJobEventCode;
  level: IndexJobEventLevel;
  message: string;
  details?: Record<string, unknown>;
  progress?: IndexJobEventProgress;
  createdAt: string;
};

export type CreateIndexJobEventInput = {
  status: IndexJobStatus;
  stage: IndexJobEventStage;
  code: IndexJobEventCode;
  message: string;
  level?: IndexJobEventLevel;
  details?: Record<string, unknown>;
  progress?: IndexJobEventProgress;
  createdAt?: string;
};

export type IndexJobCollectionSnapshot = Pick<RagCollection, "id" | "displayName" | "status">;

export type IndexJobListItem = {
  job: IndexJob;
  collection: IndexJobCollectionSnapshot | null;
};

/** What the server knows about a job in relation to its collection; clients show it, they do not recompute it. */
export type IndexJobContext = {
  /** The job's collection still exists for the tenant (not deleted). */
  collectionExists: boolean;
  /** No newer job (by createdAt, ties by id) exists for the same collection. */
  isLatestForCollection: boolean;
};

export type ListJobsInput = {
  collectionId?: string;
  statuses?: IndexJobStatus[];
  limit?: number;
  cursor?: string | null;
};

export type ListJobsResult = {
  jobs: IndexJobListItem[];
  nextCursor: string | null;
};

export type SystemOperationsAggregateSummary = {
  observedAt: string;
  collections: {
    total: number;
    creating: number;
    indexing: number;
    ready: number;
    failed: number;
    archived: number;
  };
  jobs: {
    total: number;
    active: number;
    queued: number;
    running: number;
    terminal: number;
    succeeded: number;
    failed: number;
    cancelled: number;
    oldestActiveUpdatedAt: string | null;
    oldestActiveAgeSec: number | null;
    newestFailureAt: string | null;
  };
  physicalCollections: {
    total: number;
    building: number;
    active: number;
    failedBuild: number;
    deletePending: number;
    cleanupFailed: number;
    deleted: number;
    cleanupBacklog: number;
    oldestDueDeleteAt: string | null;
  };
};

export type CreateCollectionInput = {
  displayName: string;
  description?: string;
  /** Defaults to "builtin" when omitted (the HTTP API always fills it from the configured default). */
  embeddingProvider?: EmbeddingProvider;
  embeddingModel: string;
  embeddingServiceId?: string;
  /** An installed store's id; default "chroma" (the HTTP API fills in the server's default). */
  vectorStoreId?: string;
  distanceMetric: DistanceMetric;
  chromaCollectionConfiguration?: Record<string, unknown>;
  chunkSize: number;
  chunkOverlap: number;
  retrievalK: number;
  retrievalDistanceThreshold: number;
  systemPrompt?: string;
  sourceFolder?: string | null;
  rerankModel?: string | null;
  rerankCandidates?: number | null;
  rerankMinScore?: number | null;
  hybridSearch?: boolean;
  keywordWeight?: number | null;
  neighbourPassages?: boolean;
  neighbourWindow?: number | null;
};

export type UpdateCollectionPatch = {
  displayName?: RagCollection["displayName"];
  description?: RagCollection["description"] | null;
  status?: RagCollection["status"];
  embeddingProvider?: RagCollection["embeddingProvider"];
  embeddingModel?: RagCollection["embeddingModel"];
  embeddingServiceId?: RagCollection["embeddingServiceId"] | null;
  vectorStoreId?: string;
  distanceMetric?: RagCollection["distanceMetric"];
  chromaCollectionConfiguration?: RagCollection["chromaCollectionConfiguration"];
  chunkSize?: RagCollection["chunkSize"];
  chunkOverlap?: RagCollection["chunkOverlap"];
  retrievalK?: RagCollection["retrievalK"];
  retrievalDistanceThreshold?: RagCollection["retrievalDistanceThreshold"];
  /** null: back to the default (the tenant's, else the built-in one). */
  systemPrompt?: RagCollection["systemPrompt"] | null;
  /** The source folder cannot be removed once set (no null): a folder collection stays one. */
  sourceFolder?: string;
  /** null: reranker off / back to the default. */
  rerankModel?: RagCollection["rerankModel"] | null;
  rerankCandidates?: RagCollection["rerankCandidates"] | null;
  rerankMinScore?: RagCollection["rerankMinScore"] | null;
  hybridSearch?: RagCollection["hybridSearch"];
  /** null: back to the default weight. */
  keywordWeight?: RagCollection["keywordWeight"];
  neighbourPassages?: RagCollection["neighbourPassages"];
  /** null: back to the default window. */
  neighbourWindow?: RagCollection["neighbourWindow"];
  activeEmbeddingProvider?: RagCollection["activeEmbeddingProvider"] | null;
  activeEmbeddingModel?: RagCollection["activeEmbeddingModel"] | null;
  activeEmbeddingServiceId?: RagCollection["activeEmbeddingServiceId"] | null;
  activePhysicalCollection?: RagCollection["activePhysicalCollection"] | null;
  activeVersion?: RagCollection["activeVersion"] | null;
  indexedFileCount?: RagCollection["indexedFileCount"] | null;
  documentCount?: RagCollection["documentCount"] | null;
  chunkCount?: RagCollection["chunkCount"] | null;
  lastIndexedAt?: RagCollection["lastIndexedAt"] | null;
};

export type BeginIndexJobInput = {
  targetPhysicalCollection?: string;
  targetVersion?: string;
  targetChromaConfiguration?: Record<string, unknown>;
  lockToken?: string;
  /** Default "auto". */
  mode?: IndexJobRequestedMode;
};

export type CompleteIndexJobResult = {
  /** Files with indexable content in the index (documentCount counts loaded parts: a PDF gives one per page). */
  indexedFileCount?: number;
  documentCount?: number;
  chunkCount?: number;
  activePhysicalCollection?: string;
  activeVersion?: string;
  retentionMs: number;
  /**
   * The settings the build really used (read when it started). The new index snapshot records these, not the
   * collection's settings at completion, which may have been edited while the job ran.
   */
  indexSettings?: IndexBuildSettings;
  /** Vector length of the built index; recorded on the physical record and in the new snapshot. */
  dimensions?: number;
};

/** What a build used to turn files into chunks and vectors; recorded in the new index snapshot. */
export type IndexBuildSettings = {
  chunkSize: number;
  chunkOverlap: number;
  distanceMetric: DistanceMetric;
  formatVersion: number;
  formatFingerprint?: string;
  embeddingEndpoint?: string | null;
};

export type PhysicalCollectionRecord = {
  name: string;
  tenantId: string;
  collectionId: string;
  version: string;
  status: PhysicalCollectionStatus;
  chromaConfiguration: Record<string, unknown>;
  /** The vector store the index is in (an installed store's id; "chroma" for older records). */
  vectorStoreId: string;
  /** Vector length, once the build that made it succeeded. */
  dimensions?: number;
  /** Files with indexable content in the index (documentCount counts loaded parts: a PDF gives one per page). */
  indexedFileCount?: number;
  documentCount?: number;
  chunkCount?: number;
  createdAt: string;
  activatedAt?: string;
  retiredAt?: string;
  deleteAfter?: string;
  deletedAt?: string;
  cleanupError?: string;
};

export type AuditLogRecord = {
  timestamp: string;
  collectionId?: string;
  operation: string;
  status: OperationalLogStatus;
  requestId?: string;
  userId?: string;
  jobId?: string;
  physicalCollection?: string;
  errorCode?: string;
  message?: string;
  details?: Record<string, unknown>;
  latencyMs?: number;
  /** The collection access key a public request used. */
  accessKeyId?: string;
  /** The client's address: admin requests always; public ones only with the setting auditClientDetails. */
  clientIp?: string;
};

/** An access key that appears in the audit log (it may have been deleted since). */
export type AuditAccessKey = {
  id: string;
  /** The key's name now, or the last name the log recorded for a deleted key; null if neither is known. */
  name: string | null;
  collectionId: string | null;
  deleted: boolean;
};

export type ListAuditLogInput = {
  collectionId?: string[];
  operation?: string[];
  accessKeyId?: string[];
  status?: string[];
  /** false: questions the documents could not answer (details.answered); true: answered ones. */
  answered?: boolean;
  limit?: number;
  cursor?: string | null;
};

export type ListAuditLogResult = {
  auditLog: AuditLogRecord[];
  nextCursor: string | null;
};

/**
 * A tenant's connection to an OpenAI-compatible API (embedding or chat), managed through the
 * embedding services / chat services API.
 */
export type ServiceConnection = {
  id: string;
  tenantId: string;
  displayName: string;
  baseUrl: string;
  /** Stored as plain text in the registry; never returned by the API. */
  apiKey?: string;
  /**
   * How many requests the service really handles at once (its operator's setting; RAGStation cannot check it).
   * Embedding: index calls in flight (the merged search call goes beside them). Chat: answers generated at once.
   */
  maxParallelRequests: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

export type CreateServiceConnectionInput = { displayName: string; baseUrl: string; apiKey?: string; maxParallelRequests?: number };
export type UpdateServiceConnectionPatch = { displayName?: string; baseUrl?: string; apiKey?: string | null; maxParallelRequests?: number };

/** Default and upper bound of a service's maxParallelRequests. 1: extra requests wait in RAGStation's visible queue. */
export const DEFAULT_MAX_PARALLEL_REQUESTS = 1;
export const MAX_PARALLEL_REQUESTS_LIMIT = 64;

export type EmbeddingService = ServiceConnection;
export type CreateEmbeddingServiceInput = CreateServiceConnectionInput;
export type UpdateEmbeddingServicePatch = UpdateServiceConnectionPatch;

export type ChatService = ServiceConnection;
export type CreateChatServiceInput = CreateServiceConnectionInput;
export type UpdateChatServicePatch = UpdateServiceConnectionPatch;

/** A tenant's choice of chat service and model for answer generation (/query). */
export type ChatSettings = {
  tenantId: string;
  /** A chat service id (added in the admin panel). */
  serviceId: string;
  model: string;
  updatedBy: string;
  updatedAt: string;
};

/**
 * A tenant's default system prompt for answer generation (Chat services); collections without their own prompt
 * follow it (systemPrompts.ts). Kept apart from ChatSettings so that turning answers off does not lose it.
 */
export type ChatSystemPrompt = {
  tenantId: string;
  prompt: string;
  updatedBy: string;
  updatedAt: string;
};

/**
 * What a new collection of the tenant uses when the request names none: the vector database and the embedding
 * (chosen in the setup wizard, changed under Settings). Without a stored row: the built-in model and the first
 * installed vector database (src/collections/defaults.ts).
 */
export type CollectionDefaults = {
  tenantId: string;
  /** An installed vector store id (one store per kind, so the id is the kind: "chroma", "pgvector", ...). */
  vectorStoreId: string;
  embeddingProvider: EmbeddingProvider;
  embeddingModel: string;
  /** openai-compatible: the embedding service; null for the built-in model. */
  embeddingServiceId: string | null;
  /** The reranker of new collections; null: none. */
  rerankModel: string | null;
  updatedBy: string;
  updatedAt: string;
};

export type CollectionDefaultsInput = Pick<
  CollectionDefaults,
  "vectorStoreId" | "embeddingProvider" | "embeddingModel" | "embeddingServiceId" | "rerankModel"
>;

export interface CollectionDefaultsStore {
  /** The tenant's stored defaults, or null (then the built-in fallbacks apply). */
  getCollectionDefaults(context: RequestContext): Promise<CollectionDefaults | null>;
  setCollectionDefaults(context: RequestContext, input: CollectionDefaultsInput): Promise<CollectionDefaults>;
}

export function isCollectionDefaultsStore(value: unknown): value is CollectionDefaultsStore {
  return Boolean(value) && typeof (value as CollectionDefaultsStore).getCollectionDefaults === "function"
    && typeof (value as CollectionDefaultsStore).setCollectionDefaults === "function";
}

/** A server-wide state value, for example the setup wizard ("pending" from the first admin until it is finished). */
export type ServerStateEntry = { key: string; value: string; updatedBy: string; updatedAt: string };

/**
 * The one-time setup wizard: "pending" is stored together with the first admin (POST /v1/admin/setup), "done" when
 * an admin finishes it. No row (older registries, admins added another way) means there is no wizard.
 */
export const SETUP_WIZARD_STATE_KEY = "setup_wizard";
export const SETUP_WIZARD_PENDING = "pending";
export const SETUP_WIZARD_DONE = "done";
/** What was installed while the server ran and its environment does not say yet (src/installations/additions.ts). */
export const INSTALLED_ADDITIONS_KEY = "installed_additions";

export interface ServerStateStore {
  getServerState(key: string): Promise<ServerStateEntry | null>;
  /**
   * Stores a value. With `expected`, only while the stored value is that one, in one statement (two requests can
   * never both move "pending" on). Returns whether the value was stored.
   */
  setServerState(key: string, value: string, updatedBy: string, expected?: string): Promise<boolean>;
}

export function isServerStateStore(value: unknown): value is ServerStateStore {
  return Boolean(value) && typeof (value as ServerStateStore).getServerState === "function"
    && typeof (value as ServerStateStore).setServerState === "function";
}

/**
 * A collection access key: lets an app read one collection through /v1/rag (list, detail, ready, retrieve, query)
 * with `Authorization: Bearer <key>`. It is a publishable key (a web page that uses it shows it), so it is stored
 * and shown in plain text; what protects it is its scope: one collection, read only, the websites it may be used
 * from and its own request limit. Deleting it revokes it.
 */
export type AccessKey = {
  id: string;
  tenantId: string;
  collectionId: string;
  name: string;
  key: string;
  /** Websites (origins like https://example.com) whose pages may use the key; "*" = any. Empty = no web pages. */
  allowedOrigins: string[];
  /** Requests per minute with this key, for all its users together; 0 = no limit of its own. */
  maxRequestsPerMinute: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
};

export type CreateAccessKeyInput = { name: string; allowedOrigins: string[]; maxRequestsPerMinute: number };
export type UpdateAccessKeyPatch = { name?: string; allowedOrigins?: string[]; maxRequestsPerMinute?: number };

/** The local-model methods are optional here so test doubles can leave them out; the SQLite registry has them all. */
export interface CollectionRegistry extends Partial<LocalModelStore> {
  listVisibleCollections(context: RequestContext): Promise<RagCollection[]>;
  /** Every collection ever created, across tenants and including archived (deleted) ones. */
  countAllCollections(): Promise<number>;
  getVisibleCollection(context: RequestContext, collectionId: string): Promise<RagCollection | null>;
  listPhysicalCollectionsForCollection(
    context: RequestContext,
    collectionId: string,
  ): Promise<PhysicalCollectionRecord[]>;
  listJobs(context: RequestContext, filters?: ListJobsInput): Promise<ListJobsResult>;
  getSystemOperationsSummary(nowIso: string): Promise<SystemOperationsAggregateSummary>;
  getJob(jobId: string): Promise<IndexJob | null>;
  /** Collection-relative facts for the given jobs (keyed by job id), in two queries however many jobs there are. */
  getJobContexts(context: RequestContext, jobs: Array<Pick<IndexJob, "id" | "collectionId">>): Promise<Map<string, IndexJobContext>>;
  listJobEvents(context: RequestContext, jobId: string): Promise<IndexJobEvent[]>;
  appendJobEvent(jobId: string, input: CreateIndexJobEventInput): Promise<IndexJobEvent>;
  appendOperationalLog?(event: OperationalLogEvent): Promise<void>;
  listAuditLog?(context: RequestContext, filters?: ListAuditLogInput): Promise<ListAuditLogResult>;
  /** The distinct operation names in the tenant's audit log, for filters. */
  listAuditOperations?(context: RequestContext): Promise<string[]>;
  /** The access keys in the tenant's audit log, for filters: the current name, else the last logged one (deleted keys). */
  listAuditAccessKeys?(context: RequestContext): Promise<AuditAccessKey[]>;
  deleteJob(context: RequestContext, jobId: string): Promise<void>;
  deleteJobs(context: RequestContext, jobIds: string[]): Promise<void>;
  getActiveJobForCollection(context: RequestContext, collectionId: string): Promise<IndexJob | null>;
  createCollection(context: RequestContext, input: CreateCollectionInput): Promise<RagCollection>;
  listEmbeddingServices(context: RequestContext): Promise<EmbeddingService[]>;
  getEmbeddingService(context: RequestContext, serviceId: string): Promise<EmbeddingService | null>;
  createEmbeddingService(context: RequestContext, input: CreateEmbeddingServiceInput): Promise<EmbeddingService>;
  updateEmbeddingService(context: RequestContext, serviceId: string, patch: UpdateEmbeddingServicePatch): Promise<EmbeddingService>;
  /** Deletes a service; throws when it does not exist. Callers check that no collection uses it. */
  deleteEmbeddingService(context: RequestContext, serviceId: string): Promise<void>;
  /** Visible collections whose desired or active embedding uses the service ("builtin" = the built-in model). */
  listCollectionsUsingEmbeddingService(context: RequestContext, serviceId: string): Promise<Array<{ id: string; displayName: string }>>;
  listChatServices(context: RequestContext): Promise<ChatService[]>;
  getChatService(context: RequestContext, serviceId: string): Promise<ChatService | null>;
  createChatService(context: RequestContext, input: CreateChatServiceInput): Promise<ChatService>;
  updateChatService(context: RequestContext, serviceId: string, patch: UpdateChatServicePatch): Promise<ChatService>;
  /** Deletes a service; throws when it does not exist. Callers check that the tenant's chat settings do not use it. */
  deleteChatService(context: RequestContext, serviceId: string): Promise<void>;
  /** The tenant's chat choice, or null when it follows the server's chat LLM (.env / config). */
  getChatSettings(context: RequestContext): Promise<ChatSettings | null>;
  setChatSettings(context: RequestContext, input: { serviceId: string; model: string }): Promise<ChatSettings>;
  clearChatSettings(context: RequestContext): Promise<void>;
  /** The tenant's default system prompt, or null when it follows the built-in one. Not touched by clearChatSettings. */
  getChatSystemPrompt(context: RequestContext): Promise<ChatSystemPrompt | null>;
  setChatSystemPrompt(context: RequestContext, prompt: string): Promise<ChatSystemPrompt>;
  /** Back to the built-in prompt; a no-op when none is stored. */
  clearChatSystemPrompt(context: RequestContext): Promise<void>;
  /** The access keys of a collection of the tenant, oldest first. */
  listAccessKeys(context: RequestContext, collectionId: string): Promise<AccessKey[]>;
  /** One of the tenant's access keys, or null. */
  getAccessKey(context: RequestContext, keyId: string): Promise<AccessKey | null>;
  createAccessKey(context: RequestContext, collectionId: string, input: CreateAccessKeyInput): Promise<AccessKey>;
  updateAccessKey(context: RequestContext, keyId: string, patch: UpdateAccessKeyPatch): Promise<AccessKey>;
  /** Deletes (revokes) a key; throws when the tenant has no such key. */
  deleteAccessKey(context: RequestContext, keyId: string): Promise<void>;
  /** The key with this secret, of any tenant (only for authenticating /v1/rag requests), or null. */
  findAccessKeyBySecret(secret: string): Promise<AccessKey | null>;
  /** Records that a key was used (lastUsedAt). */
  touchAccessKey(keyId: string, at: string): Promise<void>;
  /** Records that documents were uploaded; cleared when the next index job succeeds. */
  markDocumentsChanged(context: RequestContext, collectionId: string): Promise<void>;
  updateCollection(
    context: RequestContext,
    collectionId: string,
    patch: UpdateCollectionPatch,
  ): Promise<RagCollection>;
  beginIndexJob(
    context: RequestContext,
    collectionId: string,
    input?: BeginIndexJobInput,
  ): Promise<IndexJob>;
  markIndexJobRunning(jobId: string, input?: { lockToken?: string }): Promise<IndexJob>;
  cancelIndexJob(jobId: string): Promise<IndexJob>;
  completeIndexJob(jobId: string, result: CompleteIndexJobResult): Promise<IndexJob>;
  failIndexJob(jobId: string, error: string): Promise<IndexJob>;
  /** Records the build's mode, full reason and reuse counts (optional so test doubles can leave it out). */
  recordIndexJobPlan?(jobId: string, plan: IndexJobPlan): Promise<void>;
  /** A running job's "still alive" mark (every JOB_HEARTBEAT_INTERVAL_MS); no-op once the job has finished. */
  recordIndexJobHeartbeat(jobId: string): Promise<void>;
  /**
   * Fails running jobs with no heartbeat (or, for older rows, no update) for staleThresholdMs: their process
   * stopped or crashed. The collection goes back to its active index. Queued jobs are never failed here: they
   * have not started, and the job runner resumes them (listQueuedJobIds).
   */
  failStaleJobs(staleThresholdMs: number): Promise<number>;
  /**
   * Queued jobs of every tenant, oldest first. `staleBefore` (ISO time): only those with no heartbeat (or, without
   * one, no update) since then, i.e. not held by a running job runner. Optional so test doubles can leave it out.
   */
  listQueuedJobIds?(options?: { staleBefore?: string }): Promise<string[]>;
  /** Deletes operational log entries (also the audit log's source) older than `before` (ISO time); returns how many. */
  deleteOperationalLogsBefore?(before: string): Promise<number>;
  getPhysicalCollection(name: string): Promise<PhysicalCollectionRecord | null>;
  
  createPhysicalCollectionRecord(input: {
    name: string;
    tenantId: string;
    collectionId: string;
    version: string;
    chromaConfiguration: Record<string, unknown>;
    /** The store the index is built in; default "chroma". */
    vectorStoreId?: string;
  }): Promise<PhysicalCollectionRecord>;
  /**
   * Records a finished cleanup: a `delete_pending` or `cleanup_failed` record becomes `deleted`. A due `failed_build`
   * record keeps its status and the job's error (`cleanupError`); only its `deleteAfter` is cleared, so it is never
   * due again. Any other record is an error.
   */
  markPhysicalCollectionDeleted(name: string): Promise<void>;
  /**
   * Records a failed cleanup; `retryAfter` (ISO) postpones the next attempt (backoff), else it stays due. The record
   * becomes `cleanup_failed` with the error, except a due `failed_build` one: it keeps its status and the job's error.
   */
  markPhysicalCollectionCleanupFailed(name: string, error: string, retryAfter?: string): Promise<void>;
  /**
   * What the cleanup has to delete now, oldest due first: `delete_pending` and `cleanup_failed` records, and
   * `failed_build` records that have not had their one pass yet (a build that failed may have left its index).
   */
  listDuePhysicalCollectionsForCleanup(nowIso: string, limit: number): Promise<PhysicalCollectionRecord[]>;
  /**
   * Names of the physical collections that still have (or are about to have) data: every status except `deleted` and
   * `failed_build`, across all tenants (maintenance). The keyword index sweep keeps exactly these tables.
   */
  listLivePhysicalCollectionNames(): Promise<string[]>;
  deleteCollection(context: RequestContext, collectionId: string): Promise<string[]>;
  collectionExists(collectionId: string): Promise<boolean>;
  /** Distinct rerank models of all tenants' live collections (to start them at server start). */
  listRerankModelsInUse?(): string[];
  /** Vector store ids that a live collection uses or that still hold an index (all tenants); for an update of an old install. */
  listVectorStoresInUse?(): string[];
  /** Records the fingerprint (and, when given, the file list) of the source an index job saw. */
  setIndexJobSourceFingerprint(jobId: string, fingerprint: string, files?: SourceFileStamp[]): void;
  /** Records what the job changed in the file set compared with the last succeeded job (null = unknown). */
  setIndexJobChanges(jobId: string, changes: IndexJobChanges | null): void;
  /** File list of the collection's newest succeeded job (other than `excludeJobId`) that recorded one, null if none. */
  getLastSucceededJobSourceFiles(collectionId: string, excludeJobId?: string): SourceFileStamp[] | null;
  /** source_fingerprint of the collection's most recent finished job (any finished status) that recorded one (a job cancelled before it ran did not), null if none. */
  getLastFinishedJobSourceFingerprint(collectionId: string): string | null;
  /** Live folder collections (sourceFolder set) of all tenants. */
  listFolderCollections(): RagCollection[];

  close?(): void;
}
