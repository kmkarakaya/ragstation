import { mkdirSync } from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { assertDatabaseWritable } from "../db/writableCheck.js";
import { MAX_EVAL_RUNS_KEPT, type EvalQuestion, type EvalQuestionResult, type EvalRun, type EvalSummary } from "../evaluation/types.js";
import type { DistanceMetric } from "../config.js";
import type { SourceFileStamp } from "../documents/collectionFiles.js";
import type { EmbeddingProvider } from "../embeddings/models.js";
import { createPhysicalCollectionName, generateCollectionId } from "./ids.js";
import {
  buildCollectionIndexSnapshot,
  buildCollectionIndexState,
  normalizeEmbeddingServiceId,
  parseCollectionIndexSnapshot,
} from "./indexState.js";
import { LEGACY_OCR_LANGUAGES, normalizeOcrLanguages, storedOcrLanguages } from "../ocr/settings.js";
import { normalizeJsonMapping, parseJsonMappingJson } from "../ingestion/jsonMapping.js";
import type { OcrNeedReason } from "../ingestion/ocrNeed.js";
import { BUILTIN_EMBEDDING_SERVICE_ID } from "../embeddings/models.js";
import { auditChannelCondition, auditChannelOf } from "../observability/auditChannels.js";
import type { OperationalLogEvent } from "../observability/logger.js";
import { AdminUserError, type AdminRole, type AdminUser, type AdminUserStore } from "../admin/users.js";
import type { ServerSettingsStore, StoredSetting } from "../settings.js";
import type {
  LocalModelRecord,
  LocalModelState,
  LocalModelStatePatch,
  LocalModelStore,
  LocalModelUse,
  NewLocalModel,
} from "../localModels/types.js";
import type {
  AccessKey,
  AuditAccessKey,
  AuditLogRecord,
  CreateAccessKeyInput,
  UpdateAccessKeyPatch,
  BeginIndexJobInput,
  CollectionRegistry,
  CollectionStatus,
  CompleteIndexJobResult,
  CreateIndexJobEventInput,
  CreateCollectionInput,
  ChatSettings,
  ChatSystemPrompt,
  CreateServiceConnectionInput,
  DocumentOcrNeed,
  ServiceConnection,
  UpdateServiceConnectionPatch,
  ListAuditLogInput,
  ListAuditLogResult,
  FullReindexReason,
  IndexJob,
  IndexJobMode,
  IndexJobPlan,
  IndexJobChanges,
  IndexJobRequestedMode,
  IndexJobEvent,
  IndexJobEventCode,
  IndexJobEventLevel,
  IndexJobEventProgress,
  IndexJobEventStage,
  IndexJobContext,
  IndexJobListItem,
  IndexJobStatus,
  ListJobsInput,
  ListJobsResult,
  PhysicalCollectionRecord,
  PhysicalCollectionStatus,
  RagCollection,
  RequestContext,
  SystemOperationsAggregateSummary,
  UpdateCollectionPatch,
} from "./types.js";
import { DEFAULT_MAX_PARALLEL_REQUESTS } from "./types.js";

const OCR_NEED_REASONS: readonly string[] = ["image_file", "scanned_pages", "has_text"];

/** A stored reason this version knows; a row from another version is read as "no OCR needed", never as an error. */
function isOcrNeedReason(value: string): value is OcrNeedReason {
  return OCR_NEED_REASONS.includes(value);
}

type SqliteRegistryOptions = {
  dbPath: string;
  /**
   * The vector database this server uses (RAG_VECTOR_STORE; default chroma): the one a collection's desired index
   * snapshot names, so a collection whose active index was built in another shows reindex_required.
   */
  vectorStore?: string;
  /**
   * The database the server is switching away from (RAG_VECTOR_STORE_PREVIOUS), or none: a collection whose active
   * index is still there shows `indexState.readsPreviousVectorStore`.
   */
  previousVectorStore?: string | null;
};

type CollectionRow = {
  id: string;
  tenant_id: string;
  display_name: string;
  description: string | null;
  system_prompt: string | null;
  source_folder: string | null;
  rerank_model: string | null;
  rerank_service_id: string | null;
  rerank_candidates: number | null;
  rerank_min_score: number | null;
  hybrid_search: number;
  keyword_weight: number | null;
  neighbour_passages: number;
  neighbour_window: number | null;
  mmr: number;
  mmr_lambda: number | null;
  ocr: number | null;
  ocr_languages: string | null;
  json_mapping: string | null;
  status: CollectionStatus;
  active_physical_collection: string | null;
  active_version: string | null;
  embedding_provider: EmbeddingProvider;
  embedding_model: string;
  distance_metric: "l2" | "cosine" | "ip";
  chroma_collection_configuration_json: string;
  chunk_size: number;
  chunk_overlap: number;
  retrieval_k: number;
  retrieval_distance_threshold: number;
  active_embedding_provider: EmbeddingProvider | null;
  active_embedding_model: string | null;
  embedding_service_id: string | null;
  active_embedding_service_id: string | null;
  indexed_file_count: number | null;
  document_count: number | null;
  chunk_count: number | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  last_indexed_at: string | null;
  indexed_snapshot_json: string | null;
  documents_changed: number;
};

type IndexJobRow = {
  id: string;
  collection_id: string;
  tenant_id: string;
  status: IndexJobStatus;
  target_physical_collection: string;
  target_version: string;
  target_embedding_provider: EmbeddingProvider;
  target_embedding_model: string;
  target_embedding_service_id: string | null;
  target_chroma_configuration_json: string;
  started_at: string | null;
  finished_at: string | null;
  error: string | null;
  indexed_file_count: number | null;
  document_count: number | null;
  chunk_count: number | null;
  requested_mode: IndexJobRequestedMode | null;
  index_mode: IndexJobMode | null;
  full_reason: FullReindexReason | null;
  reused_file_count: number | null;
  reused_chunk_count: number | null;
  requested_by: string | null;
  changes_json: string | null;
  lock_token: string;
  created_at: string;
  updated_at: string;
};

/** Error of a job whose process stopped or crashed (no heartbeat any more). */
export const STALE_JOB_ERROR = "Interrupted: the job stopped reporting progress because the server stopped or crashed. "
  + "Re-index again.";

type ServiceConnectionRow = {
  id: string;
  tenant_id: string;
  display_name: string;
  base_url: string;
  api_key: string | null;
  max_parallel_requests: number;
  created_by: string;
  created_at: string;
  updated_at: string;
};

type AccessKeyRow = {
  id: string;
  tenant_id: string;
  collection_id: string;
  name: string;
  key: string;
  allowed_origins: string;
  max_requests_per_minute: number;
  created_by: string;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
};

/** Tables of service connections; the name is never taken from input. */
type ServiceConnectionTable = "embedding_services" | "chat_services" | "rerank_services";

type AdminUserRow = {
  username: string;
  password_hash: string;
  role: string;
  tenant_id: string;
  credential_epoch: number;
  created_at: string;
  created_by: string;
  updated_at: string;
};

type ChatSystemPromptRow = {
  tenant_id: string;
  prompt: string;
  updated_by: string;
  updated_at: string;
};

type ChatSettingsRow = {
  tenant_id: string;
  service_id: string;
  model: string;
  updated_by: string;
  updated_at: string;
};

type IndexJobSummaryRow = IndexJobRow & {
  collection_snapshot_id: string | null;
  collection_snapshot_display_name: string | null;
  collection_snapshot_status: CollectionStatus | null;
};

type IndexJobEventRow = {
  id: string;
  job_id: string;
  tenant_id: string;
  collection_id: string;
  sequence: number;
  status: IndexJobStatus;
  stage: IndexJobEventStage;
  code: IndexJobEventCode;
  level: IndexJobEventLevel;
  message: string;
  details_json: string | null;
  progress_json: string | null;
  created_at: string;
};

type PhysicalCollectionRow = {
  name: string;
  tenant_id: string;
  collection_id: string;
  version: string;
  status: PhysicalCollectionStatus;
  chroma_configuration_json: string;
  indexed_file_count: number | null;
  document_count: number | null;
  chunk_count: number | null;
  created_at: string;
  activated_at: string | null;
  retired_at: string | null;
  delete_after: string | null;
  deleted_at: string | null;
  cleanup_error: string | null;
  vector_store: string | null;
};

type OperationalLogRow = {
  id: number;
  timestamp: string;
  tenant_id: string;
  request_id: string | null;
  user_id: string | null;
  collection_id: string | null;
  physical_collection: string | null;
  job_id: string | null;
  operation: string;
  status: string;
  latency_ms: number | null;
  error_code: string | null;
  message: string | null;
  details_json: string | null;
  access_key_id: string | null;
  client_ip: string | null;
};

type SqliteDatabase = Database.Database;

/** The SQLite registry: collections, jobs, services, the admin users and the server settings. */
export type SqliteRegistry = CollectionRegistry & AdminUserStore & ServerSettingsStore & LocalModelStore;


/**
 * A run written before the measurement changed (unreleased builds of main) searched at its own k, inside its
 * threshold: what hit within the threshold was what a live search showed, and no question could error on its own.
 */
function evalSummaryFromRow(stored: EvalSummary | null): EvalSummary | null {
  return stored && { ...stored, hitVisible: stored.hitVisible === undefined ? stored.hitWithinThreshold : stored.hitVisible, errorCount: stored.errorCount ?? 0 };
}

function evalResultsFromRow(stored: EvalQuestionResult[] | null): EvalQuestionResult[] | null {
  return stored && stored.map((result) => ({ ...result, hitVisible: result.hitVisible ?? result.hitWithinThreshold, error: result.error ?? null }));
}

/** The stored JSON of a run row read back into its typed shape (absent/invalid JSON degrades to nulls). */
function evalRunFromRow(row: Record<string, unknown>): EvalRun {
  const parse = <T>(key: string): T | null => {
    const raw = row[key];
    if (typeof raw !== "string") return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  };
  return {
    id: row.id as string,
    collectionId: row.collection_id as string,
    status: row.status as EvalRun["status"],
    overrides: parse<EvalRun["overrides"]>("overrides_json") ?? null,
    settings: parse<EvalRun["settings"]>("settings_json"),
    questions: parse<EvalRun["questions"]>("questions_json") ?? [],
    progressDone: (row.progress_done as number) ?? 0,
    progressTotal: (row.progress_total as number) ?? 0,
    summary: evalSummaryFromRow(parse<EvalSummary>("summary_json")),
    results: evalResultsFromRow(parse<EvalQuestionResult[]>("results_json")),
    error: (row.error as string | null) ?? null,
    startedAt: row.started_at as string,
    finishedAt: (row.finished_at as string | null) ?? null,
  };
}

export function createSqliteCollectionRegistry(options: SqliteRegistryOptions): SqliteRegistry {
  const db = openDatabase(options.dbPath);
  initializeSchema(db);

  return new SqliteCollectionRegistry(db, options.vectorStore ?? "chroma", options.previousVectorStore ?? null);
}

function openDatabase(dbPath: string): SqliteDatabase {
  if (dbPath !== ":memory:") {
    mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new Database(dbPath);
  try {
    // A file SQLite can open but not write (issue #37) would only fail later, in the middle of an index job.
    assertDatabaseWritable(db, dbPath);
  } catch (error) {
    db.close();
    throw error;
  }
  db.pragma("foreign_keys = ON");
  return db;
}

function initializeSchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS collections (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      description TEXT,
      system_prompt TEXT,
      source_folder TEXT,
      rerank_model TEXT,
      rerank_candidates INTEGER,
      rerank_min_score REAL,
      rerank_service_id TEXT,
      hybrid_search INTEGER NOT NULL DEFAULT 0,
      keyword_weight REAL,
      neighbour_passages INTEGER NOT NULL DEFAULT 0,
      neighbour_window INTEGER,
      mmr INTEGER NOT NULL DEFAULT 0,
      mmr_lambda REAL,
      ocr INTEGER NOT NULL DEFAULT 0,
      ocr_languages TEXT,
      json_mapping TEXT,
      status TEXT NOT NULL,
      active_physical_collection TEXT,
      active_version TEXT,
      documents_changed INTEGER NOT NULL DEFAULT 0,
      embedding_provider TEXT NOT NULL DEFAULT 'builtin',
      embedding_model TEXT NOT NULL,
      embedding_service_id TEXT,
      distance_metric TEXT NOT NULL,
      chroma_collection_configuration_json TEXT NOT NULL,
      chunk_size INTEGER NOT NULL,
      chunk_overlap INTEGER NOT NULL,
      retrieval_k INTEGER NOT NULL,
      retrieval_distance_threshold REAL NOT NULL,
      active_embedding_provider TEXT,
      active_embedding_model TEXT,
      active_embedding_service_id TEXT,
      indexed_file_count INTEGER,
      document_count INTEGER,
      chunk_count INTEGER,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_indexed_at TEXT,
      indexed_snapshot_json TEXT
    );

    CREATE TABLE IF NOT EXISTS index_jobs (
      id TEXT PRIMARY KEY,
      collection_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      status TEXT NOT NULL,
      target_physical_collection TEXT NOT NULL,
      target_version TEXT NOT NULL,
      target_embedding_provider TEXT NOT NULL DEFAULT 'builtin',
      target_embedding_model TEXT NOT NULL,
      target_embedding_service_id TEXT,
      target_chroma_configuration_json TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      heartbeat_at TEXT,
      error TEXT,
      indexed_file_count INTEGER,
      document_count INTEGER,
      chunk_count INTEGER,
      requested_mode TEXT NOT NULL DEFAULT 'auto',
      index_mode TEXT,
      full_reason TEXT,
      reused_file_count INTEGER,
      reused_chunk_count INTEGER,
      source_fingerprint TEXT,
      source_files_json TEXT,
      changes_json TEXT,
      requested_by TEXT,
      lock_token TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(collection_id) REFERENCES collections(id)
    );

    CREATE TABLE IF NOT EXISTS physical_collections (
      name TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      collection_id TEXT NOT NULL,
      version TEXT NOT NULL,
      status TEXT NOT NULL,
      chroma_configuration_json TEXT NOT NULL,
      indexed_file_count INTEGER,
      document_count INTEGER,
      chunk_count INTEGER,
      created_at TEXT NOT NULL,
      activated_at TEXT,
      retired_at TEXT,
      delete_after TEXT,
      deleted_at TEXT,
      cleanup_error TEXT,
      vector_store TEXT,
      FOREIGN KEY(collection_id) REFERENCES collections(id)
    );

    CREATE TABLE IF NOT EXISTS collection_documents (
      collection_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      needs_ocr INTEGER NOT NULL,
      ocr_need_reason TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      modified_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (collection_id, file_name)
    );

    CREATE TABLE IF NOT EXISTS collection_hidden_documents (
      collection_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      hidden_at TEXT NOT NULL,
      hidden_by TEXT NOT NULL,
      PRIMARY KEY (collection_id, file_name)
    );

    CREATE TABLE IF NOT EXISTS collection_eval_questions (
      collection_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      question_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      question TEXT NOT NULL,
      expect_file TEXT,
      expect_contains TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (collection_id, question_id)
    );

    CREATE TABLE IF NOT EXISTS collection_eval_runs (
      id TEXT PRIMARY KEY,
      collection_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      status TEXT NOT NULL,
      overrides_json TEXT,
      settings_json TEXT,
      questions_json TEXT NOT NULL,
      progress_done INTEGER NOT NULL DEFAULT 0,
      progress_total INTEGER NOT NULL DEFAULT 0,
      summary_json TEXT,
      results_json TEXT,
      error TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_collection_eval_runs_one_running
      ON collection_eval_runs (collection_id) WHERE status = 'running';

    CREATE TABLE IF NOT EXISTS index_job_events (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      collection_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      status TEXT NOT NULL,
      stage TEXT NOT NULL,
      code TEXT NOT NULL,
      level TEXT NOT NULL,
      message TEXT NOT NULL,
      details_json TEXT,
      progress_json TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(job_id) REFERENCES index_jobs(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS embedding_services (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      base_url TEXT NOT NULL,
      api_key TEXT,
      max_parallel_requests INTEGER NOT NULL DEFAULT 1,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_embedding_services_tenant_name
      ON embedding_services(tenant_id, display_name);

    CREATE TABLE IF NOT EXISTS chat_services (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      base_url TEXT NOT NULL,
      api_key TEXT,
      max_parallel_requests INTEGER NOT NULL DEFAULT 1,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_services_tenant_name
      ON chat_services(tenant_id, display_name);

    CREATE TABLE IF NOT EXISTS rerank_services (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      base_url TEXT NOT NULL,
      api_key TEXT,
      max_parallel_requests INTEGER NOT NULL DEFAULT 1,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_rerank_services_tenant_name
      ON rerank_services(tenant_id, display_name);

    CREATE TABLE IF NOT EXISTS chat_settings (
      tenant_id TEXT PRIMARY KEY,
      service_id TEXT NOT NULL,
      model TEXT NOT NULL,
      updated_by TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_system_prompts (
      tenant_id TEXT PRIMARY KEY,
      prompt TEXT NOT NULL,
      updated_by TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS server_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_by TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS local_models (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      dtype TEXT NOT NULL,
      pooling TEXT,
      query_prefix TEXT NOT NULL DEFAULT '',
      document_prefix TEXT NOT NULL DEFAULT '',
      dimensions INTEGER,
      max_length INTEGER,
      files TEXT NOT NULL,
      size_mb REAL NOT NULL,
      license TEXT,
      state TEXT NOT NULL,
      error TEXT,
      suggestions_from TEXT,
      test_hit_at_1 REAL,
      note TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS admin_users (
      username TEXT PRIMARY KEY,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      credential_epoch INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      created_by TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS access_keys (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      collection_id TEXT NOT NULL,
      name TEXT NOT NULL,
      key TEXT NOT NULL UNIQUE,
      allowed_origins TEXT NOT NULL DEFAULT '[]',
      max_requests_per_minute INTEGER NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_used_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_access_keys_collection
      ON access_keys(tenant_id, collection_id);

    CREATE TABLE IF NOT EXISTS operational_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      request_id TEXT,
      user_id TEXT,
      collection_id TEXT,
      physical_collection TEXT,
      job_id TEXT,
      operation TEXT NOT NULL,
      status TEXT NOT NULL,
      latency_ms INTEGER,
      error_code TEXT,
      message TEXT,
      details_json TEXT,
      access_key_id TEXT,
      client_ip TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_collections_tenant ON collections(tenant_id);
    CREATE INDEX IF NOT EXISTS idx_index_jobs_collection ON index_jobs(collection_id, tenant_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_index_job_events_job_sequence
      ON index_job_events(job_id, sequence);
    CREATE INDEX IF NOT EXISTS idx_index_job_events_job_created
      ON index_job_events(job_id, created_at, sequence);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_index_jobs_one_active_per_collection
      ON index_jobs(collection_id, tenant_id)
      WHERE status IN ('queued', 'running');
    CREATE INDEX IF NOT EXISTS idx_physical_collections_cleanup ON physical_collections(delete_after, status)
      WHERE status IN ('delete_pending', 'cleanup_failed');
    CREATE INDEX IF NOT EXISTS idx_operational_logs_tenant_id_desc
      ON operational_logs(tenant_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_operational_logs_collection_operation_desc
      ON operational_logs(tenant_id, collection_id, operation, id DESC);
    CREATE INDEX IF NOT EXISTS idx_operational_logs_tenant_operation
      ON operational_logs(tenant_id, operation);
  `);

  migrateSchema(db);
}

/**
 * Columns added after a release go here as ensureColumn calls, so registries created by that release open and work.
 * Every current column is also in CREATE TABLE above. Only the repairs for registries older than the last release
 * (the Ozelge era) were dropped; such a registry is recreated (delete data/registry.sqlite).
 */
function migrateSchema(db: SqliteDatabase): void {
  // A collection's own system prompt for answers.
  ensureColumn(db, "collections", "system_prompt", "TEXT");
  // A collection's optional reranker (query time only, never a re-index).
  ensureColumn(db, "collections", "rerank_model", "TEXT");
  // The reranker can be an external service (a rerank_services row) instead of a built-in model.
  ensureColumn(db, "collections", "rerank_service_id", "TEXT");
  ensureColumn(db, "collections", "rerank_candidates", "INTEGER");
  ensureColumn(db, "collections", "rerank_min_score", "REAL");
  // Hybrid search: keyword (BM25) results fused with the vector results at query time, never a re-index.
  ensureColumn(db, "collections", "hybrid_search", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "collections", "keyword_weight", "REAL");
  ensureColumn(db, "collections", "neighbour_passages", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "collections", "neighbour_window", "INTEGER");
  // MMR diversity of the over-fetched candidates (query time only, never a re-index).
  ensureColumn(db, "collections", "mmr", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "collections", "mmr_lambda", "REAL");
  // OCR of scanned PDF pages and image files at indexing time (off for collections that existed before it).
  ensureColumn(db, "collections", "ocr", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "collections", "ocr_languages", "TEXT");
  // JSON/JSON Lines records: how the text, record id and metadata fields of a collection's records are read.
  ensureColumn(db, "collections", "json_mapping", "TEXT");
  // Incremental re-index (mode, full rebuild reason, reuse counts).
  ensureColumn(db, "index_jobs", "requested_mode", "TEXT NOT NULL DEFAULT 'auto'");
  ensureColumn(db, "index_jobs", "index_mode", "TEXT");
  ensureColumn(db, "index_jobs", "full_reason", "TEXT");
  ensureColumn(db, "index_jobs", "reused_file_count", "INTEGER");
  ensureColumn(db, "index_jobs", "reused_chunk_count", "INTEGER");
  // Folder collections: the subfolder read, and the fingerprint of its files each index job saw.
  ensureColumn(db, "collections", "source_folder", "TEXT");
  ensureColumn(db, "index_jobs", "source_fingerprint", "TEXT");
  // Who started a job, the file list it saw and what changed compared with the last succeeded job.
  ensureColumn(db, "index_jobs", "source_files_json", "TEXT");
  ensureColumn(db, "index_jobs", "changes_json", "TEXT");
  ensureColumn(db, "index_jobs", "requested_by", "TEXT");
  // Per-service concurrency.
  ensureColumn(db, "embedding_services", "max_parallel_requests", "INTEGER NOT NULL DEFAULT 1");
  // The effective search settings an evaluation run searched with.
  ensureColumn(db, "collection_eval_runs", "settings_json", "TEXT");
  ensureColumn(db, "local_models", "suggestions_from", "TEXT");
  ensureColumn(db, "local_models", "test_hit_at_1", "REAL");
  ensureColumn(db, "local_models", "note", "TEXT");
  ensureColumn(db, "chat_services", "max_parallel_requests", "INTEGER NOT NULL DEFAULT 1");
  // Audit log: the access key a public request used, and the client address (admin requests; public ones when on).
  ensureColumn(db, "operational_logs", "access_key_id", "TEXT");
  ensureColumn(db, "operational_logs", "client_ip", "TEXT");
  // The vector database each index version lives in, recorded when it is built, so a server switching databases
  // (RAG_VECTOR_STORE_PREVIOUS) reads and drops it there. Of the versions recorded before the column, only a
  // collection's active index is known: its snapshot names the database it was built in (none = chroma, the only one
  // there was before snapshots named it). Any other version (retired, failed, building) may come from before an
  // RAG_VECTOR_STORE change, so its database stays unknown (NULL) rather than guessed from the collection's.
  if (!columnExists(db, "physical_collections", "vector_store")) {
    ensureColumn(db, "physical_collections", "vector_store", "TEXT");
    db.exec(`
      UPDATE physical_collections
      SET vector_store = COALESCE(
        (SELECT json_extract(c.indexed_snapshot_json, '$.vectorStore') FROM collections c
          WHERE c.id = physical_collections.collection_id AND json_valid(c.indexed_snapshot_json)),
        'chroma'
      )
      WHERE vector_store IS NULL
        AND EXISTS (SELECT 1 FROM collections c
          WHERE c.id = physical_collections.collection_id AND c.active_physical_collection = physical_collections.name)
    `);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_operational_logs_access_key_desc
    ON operational_logs(tenant_id, access_key_id, id DESC) WHERE access_key_id IS NOT NULL`);
  // Collections no longer read a folder on the server: each one's documents live in <uploadsDir>/<id>, worked out
  // from the id. The last release stored the folder (NOT NULL, no default), so its column must go, or inserts fail.
  // A collection that read a server folder keeps its index, but its own folder is empty: flag its documents as
  // changed, so it shows "re-index required" (and the Documents tab asks for uploads) instead of looking current.
  if (columnExists(db, "collections", "source_kind")) {
    db.exec("UPDATE collections SET documents_changed = 1 WHERE source_kind = 'folder'");
  }
  dropColumnIfExists(db, "collections", "source_path");
  dropColumnIfExists(db, "collections", "source_kind");
}

function ensureColumn(db: SqliteDatabase, tableName: string, columnName: string, definition: string): void {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
  if (columns.some((column) => column.name === columnName)) {
    return;
  }

  db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
}

function columnExists(db: SqliteDatabase, tableName: string, columnName: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
  return columns.some((column) => column.name === columnName);
}

function dropColumnIfExists(db: SqliteDatabase, tableName: string, columnName: string): void {
  if (!columnExists(db, tableName, columnName)) return;
  db.exec(`ALTER TABLE ${tableName} DROP COLUMN ${columnName}`);
}

class SqliteCollectionRegistry implements CollectionRegistry, AdminUserStore, ServerSettingsStore, LocalModelStore {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly vectorStore: string = "chroma",
    private readonly previousVectorStore: string | null = null,
  ) {}

  // ---- Server settings (admin panel: Settings; see src/settings.ts). A missing row means the default. ----

  async listServerSettings(): Promise<StoredSetting[]> {
    const rows = this.db.prepare("SELECT * FROM server_settings ORDER BY key").all() as Array<{ key: string; value: string; updated_by: string; updated_at: string }>;
    return rows.map((row) => {
      let value: unknown = null;
      try {
        value = JSON.parse(row.value);
      } catch {
        value = row.value;
      }
      return { key: row.key, value, updatedAt: row.updated_at, updatedBy: row.updated_by };
    });
  }

  async saveServerSettings(changes: Array<{ key: string; value: unknown }>, updatedBy: string): Promise<void> {
    const now = new Date().toISOString();
    const upsert = this.db.prepare(`
      INSERT INTO server_settings (key, value, updated_by, updated_at) VALUES (@key, @value, @updatedBy, @now)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at
    `);
    const remove = this.db.prepare("DELETE FROM server_settings WHERE key = ?");
    this.db.transaction(() => {
      for (const change of changes) {
        if (change.value === null || change.value === undefined) remove.run(change.key);
        else upsert.run({ key: change.key, value: JSON.stringify(change.value), updatedBy, now });
      }
    })();
  }

  // ---- Admin users (one organisation per server; see src/admin/users.ts) ----

  async countAdminUsers(): Promise<number> {
    return (this.db.prepare("SELECT COUNT(*) AS count FROM admin_users").get() as { count: number }).count;
  }

  async getAdminUser(username: string): Promise<AdminUser | null> {
    const row = this.db.prepare("SELECT * FROM admin_users WHERE username = ?").get(username) as AdminUserRow | undefined;
    return row ? mapAdminUserRow(row) : null;
  }

  async listAdminUsers(tenantId: string): Promise<AdminUser[]> {
    const rows = this.db
      .prepare("SELECT * FROM admin_users WHERE tenant_id = ? ORDER BY created_at, username")
      .all(tenantId) as AdminUserRow[];
    return rows.map(mapAdminUserRow);
  }

  async createFirstAdminUser(input: { username: string; passwordHash: string; tenantId: string }): Promise<AdminUser | null> {
    const now = new Date().toISOString();
    // One statement: only while there is no user at all, so two setup requests can never both succeed.
    const result = this.db.prepare(`
      INSERT INTO admin_users (username, password_hash, role, tenant_id, credential_epoch, created_at, created_by, updated_at)
      SELECT @username, @passwordHash, 'admin', @tenantId, 0, @now, 'setup', @now
      WHERE NOT EXISTS (SELECT 1 FROM admin_users)
    `).run({ ...input, now });
    return result.changes === 1 ? this.getAdminUser(input.username) : null;
  }

  async createAdminUser(input: { username: string; passwordHash: string; role: AdminRole; tenantId: string; createdBy: string }): Promise<AdminUser> {
    const now = new Date().toISOString();
    try {
      this.db.prepare(`
        INSERT INTO admin_users (username, password_hash, role, tenant_id, credential_epoch, created_at, created_by, updated_at)
        VALUES (@username, @passwordHash, @role, @tenantId, 0, @now, @createdBy, @now)
      `).run({ ...input, now });
    } catch (error) {
      if (error instanceof Error && /UNIQUE|PRIMARY KEY/i.test(error.message)) {
        throw new AdminUserError("USER_EXISTS", `A user named ${input.username} already exists.`);
      }
      throw error;
    }
    return (await this.getAdminUser(input.username))!;
  }

  async updateAdminUser(tenantId: string, username: string, patch: { role?: AdminRole; passwordHash?: string }): Promise<AdminUser> {
    const update = this.db.transaction(() => {
      const row = this.db.prepare("SELECT * FROM admin_users WHERE tenant_id = ? AND username = ?").get(tenantId, username) as AdminUserRow | undefined;
      if (!row) throw new AdminUserError("USER_NOT_FOUND", `User ${username} was not found.`);
      if (patch.role && patch.role !== "admin" && row.role === "admin") this.assertAnotherAdmin(tenantId, username);
      this.db.prepare(`
        UPDATE admin_users SET
          role = COALESCE(@role, role),
          password_hash = COALESCE(@passwordHash, password_hash),
          credential_epoch = credential_epoch + @epochStep,
          updated_at = @now
        WHERE username = @username
      `).run({
        role: patch.role ?? null,
        passwordHash: patch.passwordHash ?? null,
        epochStep: patch.passwordHash ? 1 : 0,
        now: new Date().toISOString(),
        username,
      });
    });
    update();
    return (await this.getAdminUser(username))!;
  }

  async deleteAdminUser(tenantId: string, username: string): Promise<void> {
    this.db.transaction(() => {
      const row = this.db.prepare("SELECT * FROM admin_users WHERE tenant_id = ? AND username = ?").get(tenantId, username) as AdminUserRow | undefined;
      if (!row) throw new AdminUserError("USER_NOT_FOUND", `User ${username} was not found.`);
      if (row.role === "admin") this.assertAnotherAdmin(tenantId, username);
      this.db.prepare("DELETE FROM admin_users WHERE username = ?").run(username);
    })();
  }

  /** Inside a transaction: some other admin of the tenant remains, or LAST_ADMIN. */
  private assertAnotherAdmin(tenantId: string, username: string): void {
    const others = (this.db
      .prepare("SELECT COUNT(*) AS count FROM admin_users WHERE tenant_id = ? AND role = 'admin' AND username != ?")
      .get(tenantId, username) as { count: number }).count;
    if (others === 0) {
      throw new AdminUserError("LAST_ADMIN", "This is the last admin: make another user an admin first.");
    }
  }

  // ---- Retrieval models (server-wide, not per tenant; see src/localModels/types.ts) ----

  async listLocalModels(): Promise<LocalModelRecord[]> {
    const rows = this.db.prepare("SELECT * FROM local_models ORDER BY id COLLATE NOCASE").all() as LocalModelRow[];
    return rows.map(mapLocalModelRow);
  }

  async getLocalModel(id: string): Promise<LocalModelRecord | null> {
    const row = this.db.prepare("SELECT * FROM local_models WHERE id = ?").get(id) as LocalModelRow | undefined;
    return row ? mapLocalModelRow(row) : null;
  }

  async insertLocalModel(model: NewLocalModel, nowIso: string): Promise<LocalModelRecord> {
    // The primary key makes a duplicate id throw (SQLITE_CONSTRAINT_PRIMARYKEY).
    this.db
      .prepare(`
        INSERT INTO local_models (
          id, kind, dtype, pooling, query_prefix, document_prefix, dimensions, max_length, files, size_mb,
          license, state, error, suggestions_from, created_by, created_at, updated_at
        ) VALUES (
          @id, @kind, @dtype, @pooling, @queryPrefix, @documentPrefix, NULL, @maxLength, @files, @sizeMb,
          @license, 'downloading', NULL, @suggestionsFrom, @createdBy, @now, @now
        )
      `)
      .run({
        id: model.id,
        kind: model.kind,
        dtype: model.dtype,
        pooling: model.pooling,
        queryPrefix: model.queryPrefix,
        documentPrefix: model.documentPrefix,
        maxLength: model.maxLength,
        files: JSON.stringify(model.files),
        sizeMb: model.sizeMb,
        license: model.license,
        suggestionsFrom: model.suggestionsFrom,
        createdBy: model.createdBy,
        now: nowIso,
      });
    return (await this.getLocalModel(model.id))!;
  }

  async updateLocalModelState(
    id: string,
    patch: LocalModelStatePatch,
    nowIso: string,
  ): Promise<LocalModelRecord | null> {
    const updates = ["state = @state", "updated_at = @now"];
    const values: Record<string, unknown> = { id, state: patch.state, now: nowIso };
    if (patch.error !== undefined) {
      updates.push("error = @error");
      values.error = patch.error;
    }
    if (patch.dimensions !== undefined) {
      updates.push("dimensions = @dimensions");
      values.dimensions = patch.dimensions;
    }
    const columns: Array<[keyof LocalModelStatePatch, string]> = [
      ["pooling", "pooling"],
      ["queryPrefix", "query_prefix"],
      ["documentPrefix", "document_prefix"],
      ["testHitAt1", "test_hit_at_1"],
      ["note", "note"],
    ];
    for (const [key, column] of columns) {
      if (patch[key] === undefined) continue;
      updates.push(`${column} = @${key}`);
      values[key] = patch[key];
    }
    this.db.prepare(`UPDATE local_models SET ${updates.join(", ")} WHERE id = @id`).run(values);
    return this.getLocalModel(id);
  }

  async deleteLocalModel(id: string): Promise<boolean> {
    return this.db.prepare("DELETE FROM local_models WHERE id = ?").run(id).changes > 0;
  }

  async listLocalModelUses(id: string): Promise<LocalModelUse[]> {
    const embedding = this.db
      .prepare(`
        SELECT tenant_id, id, display_name FROM collections
        WHERE status != 'archived'
          AND ((embedding_provider = 'builtin' AND embedding_model = @id)
            OR (active_embedding_provider = 'builtin' AND active_embedding_model = @id))
        ORDER BY tenant_id, display_name COLLATE NOCASE
      `)
      .all({ id }) as Array<{ tenant_id: string; id: string; display_name: string }>;
    const rerank = this.db
      .prepare("SELECT tenant_id, id, display_name FROM collections WHERE rerank_model = ? AND status != 'archived' ORDER BY tenant_id, display_name COLLATE NOCASE")
      .all(id) as Array<{ tenant_id: string; id: string; display_name: string }>;
    const toUse = (as: "embedding" | "rerank") => (row: { tenant_id: string; id: string; display_name: string }): LocalModelUse => ({
      tenantId: row.tenant_id,
      collectionId: row.id,
      displayName: row.display_name,
      as,
    });
    return [...embedding.map(toUse("embedding")), ...rerank.map(toUse("rerank"))];
  }

  listRerankModelsInUse(): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT rerank_model FROM collections WHERE rerank_model IS NOT NULL AND status != 'archived' ORDER BY rerank_model")
      .all() as Array<{ rerank_model: string }>;
    return rows.map((row) => row.rerank_model);
  }

  setIndexJobSourceFingerprint(jobId: string, fingerprint: string, files?: SourceFileStamp[]): void {
    if (files) {
      this.db
        .prepare("UPDATE index_jobs SET source_fingerprint = ?, source_files_json = ? WHERE id = ?")
        .run(fingerprint, JSON.stringify(files), jobId);
    } else {
      this.db.prepare("UPDATE index_jobs SET source_fingerprint = ? WHERE id = ?").run(fingerprint, jobId);
    }
  }

  setIndexJobChanges(jobId: string, changes: IndexJobChanges | null): void {
    this.db
      .prepare("UPDATE index_jobs SET changes_json = ? WHERE id = ?")
      .run(changes ? JSON.stringify(changes) : null, jobId);
  }

  /**
   * What was learned about each document's OCR (table collection_documents): written by the job that read the file,
   * by an image upload, and removed when the API deletes or replaces the file, or the collection goes. A file taken
   * out of the folder without the API (a folder collection, or a hand deletion) keeps its row until that name goes
   * through the API again. It is stale and harmless: the documents listing comes from the folder, so there is no
   * file for the row to answer for (withOcrNeeds answers a listed file only while its size and modification time
   * still match), and a re-index copies a file only when its current SHA-256 is the one the stored chunks were
   * built from.
   */
  async listDocumentOcrNeeds(context: Pick<RequestContext, "tenantId">, collectionId: string): Promise<DocumentOcrNeed[]> {
    const rows = this.db
      .prepare(
        `SELECT file_name, needs_ocr, ocr_need_reason, size_bytes, modified_at FROM collection_documents
         WHERE collection_id = ? AND tenant_id = ? ORDER BY file_name`,
      )
      .all(collectionId, context.tenantId) as Array<{
      file_name: string;
      needs_ocr: number;
      ocr_need_reason: string;
      size_bytes: number;
      modified_at: string;
    }>;
    return rows.map((row) => ({
      fileName: row.file_name,
      needed: row.needs_ocr === 1,
      reason: isOcrNeedReason(row.ocr_need_reason) ? row.ocr_need_reason : "has_text",
      sizeBytes: row.size_bytes,
      modifiedAt: row.modified_at,
    }));
  }

  async recordDocumentOcrNeeds(input: { tenantId: string; collectionId: string; files: DocumentOcrNeed[] }): Promise<void> {
    if (input.files.length === 0) return;
    const now = new Date().toISOString();
    const statement = this.db.prepare(
      `INSERT INTO collection_documents
         (collection_id, tenant_id, file_name, needs_ocr, ocr_need_reason, size_bytes, modified_at, updated_at)
       VALUES (@collectionId, @tenantId, @fileName, @needsOcr, @reason, @sizeBytes, @modifiedAt, @updatedAt)
       ON CONFLICT(collection_id, file_name) DO UPDATE SET
         tenant_id = @tenantId,
         needs_ocr = @needsOcr,
         ocr_need_reason = @reason,
         size_bytes = @sizeBytes,
         modified_at = @modifiedAt,
         updated_at = @updatedAt`,
    );
    const transaction = this.db.transaction((files: DocumentOcrNeed[]) => {
      for (const file of files) {
        statement.run({
          collectionId: input.collectionId,
          tenantId: input.tenantId,
          fileName: file.fileName,
          needsOcr: file.needed ? 1 : 0,
          reason: file.reason,
          sizeBytes: file.sizeBytes,
          modifiedAt: file.modifiedAt,
          updatedAt: now,
        });
      }
    });
    transaction(input.files);
  }

  async removeDocumentOcrNeeds(input: { tenantId: string; collectionId: string; fileNames: string[] }): Promise<void> {
    if (input.fileNames.length === 0) return;
    const statement = this.db.prepare("DELETE FROM collection_documents WHERE collection_id = ? AND tenant_id = ? AND file_name = ?");
    const transaction = this.db.transaction((fileNames: string[]) => {
      for (const fileName of fileNames) statement.run(input.collectionId, input.tenantId, fileName);
    });
    transaction(input.fileNames);
  }

  async listHiddenDocuments(context: Pick<RequestContext, "tenantId">, collectionId: string): Promise<string[]> {
    const rows = this.db
      .prepare(
        `SELECT file_name FROM collection_hidden_documents
         WHERE collection_id = ? AND tenant_id = ? ORDER BY file_name`,
      )
      .all(collectionId, context.tenantId) as Array<{ file_name: string }>;
    return rows.map((row) => row.file_name);
  }

  async hideDocument(input: { tenantId: string; collectionId: string; fileName: string; hiddenBy: string }): Promise<void> {
    this.db.prepare(
      `INSERT INTO collection_hidden_documents (collection_id, tenant_id, file_name, hidden_at, hidden_by)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(collection_id, file_name) DO UPDATE SET
         tenant_id = excluded.tenant_id,
         hidden_at = excluded.hidden_at,
         hidden_by = excluded.hidden_by`,
    ).run(input.collectionId, input.tenantId, input.fileName, new Date().toISOString(), input.hiddenBy);
  }

  async unhideDocument(input: { tenantId: string; collectionId: string; fileName: string }): Promise<void> {
    this.db.prepare(
      "DELETE FROM collection_hidden_documents WHERE collection_id = ? AND tenant_id = ? AND file_name = ?",
    ).run(input.collectionId, input.tenantId, input.fileName);
  }

  async listEvalQuestions(context: Pick<RequestContext, "tenantId">, collectionId: string): Promise<EvalQuestion[]> {
    const rows = this.db
      .prepare(
        `SELECT question_id, question, expect_file, expect_contains FROM collection_eval_questions
         WHERE collection_id = ? AND tenant_id = ? ORDER BY position`,
      )
      .all(collectionId, context.tenantId) as Array<{ question_id: string; question: string; expect_file: string | null; expect_contains: string | null }>;
    return rows.map((row) => ({ id: row.question_id, question: row.question, expectFile: row.expect_file, expectContains: row.expect_contains }));
  }

  async replaceEvalQuestions(input: { tenantId: string; collectionId: string; questions: EvalQuestion[] }): Promise<void> {
    const transaction = this.db.transaction(() => {
      this.db.prepare("DELETE FROM collection_eval_questions WHERE collection_id = ? AND tenant_id = ?").run(input.collectionId, input.tenantId);
      const insert = this.db.prepare(
        `INSERT INTO collection_eval_questions (collection_id, tenant_id, question_id, position, question, expect_file, expect_contains, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const now = new Date().toISOString();
      input.questions.forEach((q, position) => {
        insert.run(input.collectionId, input.tenantId, q.id, position, q.question, q.expectFile, q.expectContains, now);
      });
    });
    transaction();
  }

  async createEvalRun(run: EvalRun & { tenantId: string }): Promise<void> {
    const transaction = this.db.transaction(() => {
      // The oldest finished runs make room: with the new one, MAX_EVAL_RUNS_KEPT stay.
      this.db.prepare(
        `DELETE FROM collection_eval_runs WHERE collection_id = ? AND status <> 'running' AND id NOT IN (
           SELECT id FROM collection_eval_runs WHERE collection_id = ? AND status <> 'running'
           ORDER BY started_at DESC, rowid DESC LIMIT ?)`,
      ).run(run.collectionId, run.collectionId, MAX_EVAL_RUNS_KEPT - 1);
      this.db.prepare(
        `INSERT INTO collection_eval_runs
           (id, collection_id, tenant_id, status, overrides_json, settings_json, questions_json, progress_done, progress_total, summary_json, results_json, error, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        run.id, run.collectionId, run.tenantId, run.status,
        run.overrides === null ? null : JSON.stringify(run.overrides),
        run.settings === null ? null : JSON.stringify(run.settings),
        JSON.stringify(run.questions),
        run.progressDone, run.progressTotal,
        run.summary === null ? null : JSON.stringify(run.summary),
        run.results === null ? null : JSON.stringify(run.results),
        run.error, run.startedAt, run.finishedAt,
      );
    });
    transaction();
  }

  async updateEvalRunProgress(input: { id: string; progressDone: number }): Promise<void> {
    this.db.prepare("UPDATE collection_eval_runs SET progress_done = ? WHERE id = ? AND status = 'running'").run(input.progressDone, input.id);
  }

  async finishEvalRun(input: {
    id: string;
    status: "done" | "failed" | "interrupted";
    summary?: EvalSummary;
    results?: EvalQuestionResult[];
    error?: string;
  }): Promise<void> {
    // Only a running run is finished: one the shutdown marked interrupted stays that.
    this.db.prepare(
      `UPDATE collection_eval_runs SET status = ?, summary_json = ?, results_json = ?, error = ?, finished_at = ?
       WHERE id = ? AND status = 'running'`,
    ).run(
      input.status,
      input.summary === undefined ? null : JSON.stringify(input.summary),
      input.results === undefined ? null : JSON.stringify(input.results),
      input.error ?? null,
      new Date().toISOString(),
      input.id,
    );
  }

  async getEvalRun(context: Pick<RequestContext, "tenantId">, collectionId: string, runId: string): Promise<EvalRun | null> {
    const row = this.db
      .prepare("SELECT * FROM collection_eval_runs WHERE id = ? AND collection_id = ? AND tenant_id = ?")
      .get(runId, collectionId, context.tenantId) as Record<string, unknown> | undefined;
    return row ? evalRunFromRow(row) : null;
  }

  async listEvalRuns(context: Pick<RequestContext, "tenantId">, collectionId: string): Promise<EvalRun[]> {
    const rows = this.db
      .prepare(
        // Without the results and the questions: they can be large, and a list shows neither.
        `SELECT id, collection_id, status, overrides_json, settings_json, progress_done, progress_total, summary_json, error, started_at, finished_at
         FROM collection_eval_runs WHERE collection_id = ? AND tenant_id = ? ORDER BY started_at DESC, rowid DESC`,
      )
      .all(collectionId, context.tenantId) as Array<Record<string, unknown>>;
    return rows.map((row) => evalRunFromRow(row));
  }

  async deleteEvalRun(input: { tenantId: string; collectionId: string; runId: string }): Promise<void> {
    this.db.prepare("DELETE FROM collection_eval_runs WHERE id = ? AND collection_id = ? AND tenant_id = ?").run(
      input.runId, input.collectionId, input.tenantId,
    );
  }

  async cancelEvalRun(input: { tenantId: string; collectionId: string; runId: string }): Promise<boolean> {
    // Atomic: only a running run is cancelled. The runner reads the row before every question and stops; a
    // question already in flight finishes its search but is never recorded (finishEvalRun writes only a running
    // row), so a cancelled run keeps no half-results — its progress says where it was stopped.
    const result = this.db.prepare(
      "UPDATE collection_eval_runs SET status = 'cancelled', finished_at = ? WHERE id = ? AND collection_id = ? AND tenant_id = ? AND status = 'running'",
    ).run(new Date().toISOString(), input.runId, input.collectionId, input.tenantId);
    return result.changes > 0;
  }

  async interruptRunningEvalRuns(): Promise<number> {
    const result = this.db
      .prepare("UPDATE collection_eval_runs SET status = 'interrupted', finished_at = ? WHERE status = 'running'")
      .run(new Date().toISOString());
    return result.changes;
  }

  getLastSucceededJobSourceFiles(collectionId: string, excludeJobId?: string): SourceFileStamp[] | null {
    const row = this.db
      .prepare(
        `SELECT source_files_json FROM index_jobs
         WHERE collection_id = ? AND status = 'succeeded' AND source_files_json IS NOT NULL AND id != ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(collectionId, excludeJobId ?? "") as { source_files_json: string } | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.source_files_json) as unknown;
      return Array.isArray(parsed) ? (parsed as SourceFileStamp[]) : null;
    } catch {
      return null;
    }
  }

  getLastFinishedJobSourceFingerprint(collectionId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT source_fingerprint FROM index_jobs
         WHERE collection_id = ? AND status NOT IN ('queued', 'running') AND source_fingerprint IS NOT NULL
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(collectionId) as { source_fingerprint: string | null } | undefined;
    return row?.source_fingerprint ?? null;
  }

  listFolderCollections(): RagCollection[] {
    const rows = this.db
      .prepare("SELECT * FROM collections WHERE source_folder IS NOT NULL AND status != 'archived' ORDER BY created_at, id")
      .all() as CollectionRow[];
    return rows.map((row) => mapCollectionRow(row, this.vectorStore, this.previousVectorStore));
  }

  async listVisibleCollections(context: RequestContext): Promise<RagCollection[]> {
    const rows = this.db
      .prepare("SELECT * FROM collections WHERE tenant_id = ? AND status != 'archived' ORDER BY updated_at DESC")
      .all(context.tenantId) as CollectionRow[];

    return rows.map((row) => mapCollectionRow(row, this.vectorStore, this.previousVectorStore));
  }

  async listEmbeddingServices(context: RequestContext): Promise<ServiceConnection[]> {
    return this.listServiceConnections("embedding_services", context);
  }

  async getEmbeddingService(context: RequestContext, serviceId: string): Promise<ServiceConnection | null> {
    return this.getServiceConnection("embedding_services", context, serviceId);
  }

  async createEmbeddingService(context: RequestContext, input: CreateServiceConnectionInput): Promise<ServiceConnection> {
    return this.createServiceConnection("embedding_services", context, input);
  }

  async updateEmbeddingService(
    context: RequestContext,
    serviceId: string,
    patch: UpdateServiceConnectionPatch,
  ): Promise<ServiceConnection> {
    return this.updateServiceConnection("embedding_services", context, serviceId, patch);
  }

  async deleteEmbeddingService(context: RequestContext, serviceId: string): Promise<void> {
    this.deleteServiceConnection("embedding_services", context, serviceId);
  }

  async listChatServices(context: RequestContext): Promise<ServiceConnection[]> {
    return this.listServiceConnections("chat_services", context);
  }

  async getChatService(context: RequestContext, serviceId: string): Promise<ServiceConnection | null> {
    return this.getServiceConnection("chat_services", context, serviceId);
  }

  async createChatService(context: RequestContext, input: CreateServiceConnectionInput): Promise<ServiceConnection> {
    return this.createServiceConnection("chat_services", context, input);
  }

  async updateChatService(
    context: RequestContext,
    serviceId: string,
    patch: UpdateServiceConnectionPatch,
  ): Promise<ServiceConnection> {
    return this.updateServiceConnection("chat_services", context, serviceId, patch);
  }

  async deleteChatService(context: RequestContext, serviceId: string): Promise<void> {
    this.deleteServiceConnection("chat_services", context, serviceId);
  }

  async listRerankServices(context: RequestContext): Promise<ServiceConnection[]> {
    return this.listServiceConnections("rerank_services", context);
  }

  async getRerankService(context: RequestContext, serviceId: string): Promise<ServiceConnection | null> {
    return this.getServiceConnection("rerank_services", context, serviceId);
  }

  async createRerankService(context: RequestContext, input: CreateServiceConnectionInput): Promise<ServiceConnection> {
    return this.createServiceConnection("rerank_services", context, input);
  }

  async updateRerankService(
    context: RequestContext,
    serviceId: string,
    patch: UpdateServiceConnectionPatch,
  ): Promise<ServiceConnection> {
    return this.updateServiceConnection("rerank_services", context, serviceId, patch);
  }

  async deleteRerankService(context: RequestContext, serviceId: string): Promise<void> {
    this.deleteServiceConnection("rerank_services", context, serviceId);
  }

  async getChatSettings(context: RequestContext): Promise<ChatSettings | null> {
    const row = this.db
      .prepare("SELECT * FROM chat_settings WHERE tenant_id = ?")
      .get(context.tenantId) as ChatSettingsRow | undefined;
    return row ? mapChatSettingsRow(row) : null;
  }

  async setChatSettings(context: RequestContext, input: { serviceId: string; model: string }): Promise<ChatSettings> {
    this.db.prepare(`
      INSERT INTO chat_settings (tenant_id, service_id, model, updated_by, updated_at)
      VALUES (@tenantId, @serviceId, @model, @updatedBy, @updatedAt)
      ON CONFLICT(tenant_id) DO UPDATE SET
        service_id = excluded.service_id,
        model = excluded.model,
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at
    `).run({
      tenantId: context.tenantId,
      serviceId: input.serviceId,
      model: input.model,
      updatedBy: context.userId,
      updatedAt: new Date().toISOString(),
    });
    return (await this.getChatSettings(context))!;
  }

  async clearChatSettings(context: RequestContext): Promise<void> {
    this.db.prepare("DELETE FROM chat_settings WHERE tenant_id = ?").run(context.tenantId);
  }

  async getChatSystemPrompt(context: RequestContext): Promise<ChatSystemPrompt | null> {
    const row = this.db
      .prepare("SELECT * FROM chat_system_prompts WHERE tenant_id = ?")
      .get(context.tenantId) as ChatSystemPromptRow | undefined;
    return row ? mapChatSystemPromptRow(row) : null;
  }

  async setChatSystemPrompt(context: RequestContext, prompt: string): Promise<ChatSystemPrompt> {
    this.db.prepare(`
      INSERT INTO chat_system_prompts (tenant_id, prompt, updated_by, updated_at)
      VALUES (@tenantId, @prompt, @updatedBy, @updatedAt)
      ON CONFLICT(tenant_id) DO UPDATE SET
        prompt = excluded.prompt,
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at
    `).run({
      tenantId: context.tenantId,
      prompt,
      updatedBy: context.userId,
      updatedAt: new Date().toISOString(),
    });
    return (await this.getChatSystemPrompt(context))!;
  }

  async clearChatSystemPrompt(context: RequestContext): Promise<void> {
    this.db.prepare("DELETE FROM chat_system_prompts WHERE tenant_id = ?").run(context.tenantId);
  }

  async listAccessKeys(context: RequestContext, collectionId: string): Promise<AccessKey[]> {
    const rows = this.db
      .prepare("SELECT * FROM access_keys WHERE tenant_id = ? AND collection_id = ? ORDER BY created_at, id")
      .all(context.tenantId, collectionId) as AccessKeyRow[];
    return rows.map(mapAccessKeyRow);
  }

  async getAccessKey(context: RequestContext, keyId: string): Promise<AccessKey | null> {
    const row = this.db
      .prepare("SELECT * FROM access_keys WHERE tenant_id = ? AND id = ?")
      .get(context.tenantId, keyId) as AccessKeyRow | undefined;
    return row ? mapAccessKeyRow(row) : null;
  }

  async createAccessKey(context: RequestContext, collectionId: string, input: CreateAccessKeyInput): Promise<AccessKey> {
    if (!this.getCollectionRow(context.tenantId, collectionId)) {
      throw new Error(`Collection not found: ${collectionId}`);
    }
    const now = new Date().toISOString();
    const id = `ak_${randomBytes(8).toString("hex")}`;
    this.db.prepare(`
      INSERT INTO access_keys (id, tenant_id, collection_id, name, key, allowed_origins, max_requests_per_minute, created_by, created_at, updated_at)
      VALUES (@id, @tenantId, @collectionId, @name, @key, @allowedOrigins, @maxRequestsPerMinute, @createdBy, @now, @now)
    `).run({
      id,
      tenantId: context.tenantId,
      collectionId,
      name: input.name,
      // 32 random bytes: a key cannot be guessed, so a lookup by its value is safe.
      key: `rsk_${randomBytes(32).toString("base64url")}`,
      allowedOrigins: JSON.stringify(input.allowedOrigins),
      maxRequestsPerMinute: input.maxRequestsPerMinute,
      createdBy: context.userId,
      now,
    });
    return (await this.getAccessKey(context, id))!;
  }

  async updateAccessKey(context: RequestContext, keyId: string, patch: UpdateAccessKeyPatch): Promise<AccessKey> {
    const existing = await this.getAccessKey(context, keyId);
    if (!existing) throw new Error(`Access key ${keyId} not found.`);
    const updates: string[] = [];
    const values: Record<string, unknown> = { tenantId: context.tenantId, id: keyId };
    if (patch.name !== undefined) { updates.push("name = @name"); values.name = patch.name; }
    if (patch.allowedOrigins !== undefined) {
      updates.push("allowed_origins = @allowedOrigins");
      values.allowedOrigins = JSON.stringify(patch.allowedOrigins);
    }
    if (patch.maxRequestsPerMinute !== undefined) {
      updates.push("max_requests_per_minute = @maxRequestsPerMinute");
      values.maxRequestsPerMinute = patch.maxRequestsPerMinute;
    }
    if (updates.length > 0) {
      updates.push("updated_at = @updatedAt");
      values.updatedAt = new Date().toISOString();
      this.db.prepare(`UPDATE access_keys SET ${updates.join(", ")} WHERE tenant_id = @tenantId AND id = @id`).run(values);
    }
    return (await this.getAccessKey(context, keyId))!;
  }

  async deleteAccessKey(context: RequestContext, keyId: string): Promise<void> {
    const result = this.db.prepare("DELETE FROM access_keys WHERE tenant_id = ? AND id = ?").run(context.tenantId, keyId);
    if (result.changes !== 1) throw new Error(`Access key ${keyId} not found.`);
  }

  async findAccessKeyBySecret(secret: string): Promise<AccessKey | null> {
    const row = this.db.prepare("SELECT * FROM access_keys WHERE key = ?").get(secret) as AccessKeyRow | undefined;
    return row ? mapAccessKeyRow(row) : null;
  }

  async touchAccessKey(keyId: string, at: string): Promise<void> {
    this.db.prepare("UPDATE access_keys SET last_used_at = ? WHERE id = ?").run(at, keyId);
  }

  private listServiceConnections(table: ServiceConnectionTable, context: RequestContext): ServiceConnection[] {
    const rows = this.db
      .prepare(`SELECT * FROM ${table} WHERE tenant_id = ? ORDER BY display_name COLLATE NOCASE`)
      .all(context.tenantId) as ServiceConnectionRow[];
    return rows.map(mapServiceConnectionRow);
  }

  private getServiceConnection(table: ServiceConnectionTable, context: RequestContext, serviceId: string): ServiceConnection | null {
    const row = this.db
      .prepare(`SELECT * FROM ${table} WHERE tenant_id = ? AND id = ?`)
      .get(context.tenantId, serviceId) as ServiceConnectionRow | undefined;
    return row ? mapServiceConnectionRow(row) : null;
  }

  private createServiceConnection(
    table: ServiceConnectionTable,
    context: RequestContext,
    input: CreateServiceConnectionInput,
  ): ServiceConnection {
    const now = new Date().toISOString();
    let id = "";
    for (let attempt = 0; attempt < 5 && !id; attempt += 1) {
      const candidate = generateCollectionId(input.displayName);
      // "builtin" is the reserved id of the read-only entry the API lists.
      const taken = candidate === BUILTIN_EMBEDDING_SERVICE_ID
        || this.db.prepare(`SELECT id FROM ${table} WHERE id = ?`).get(candidate);
      if (!taken) id = candidate;
    }
    if (!id) throw new Error("Could not generate a unique service id.");

    this.db.prepare(`
      INSERT INTO ${table} (id, tenant_id, display_name, base_url, api_key, max_parallel_requests, created_by, created_at, updated_at)
      VALUES (@id, @tenantId, @displayName, @baseUrl, @apiKey, @maxParallelRequests, @createdBy, @createdAt, @updatedAt)
    `).run({
      id,
      tenantId: context.tenantId,
      displayName: input.displayName,
      baseUrl: input.baseUrl,
      apiKey: input.apiKey || null,
      maxParallelRequests: input.maxParallelRequests ?? DEFAULT_MAX_PARALLEL_REQUESTS,
      createdBy: context.userId,
      createdAt: now,
      updatedAt: now,
    });
    return this.getServiceConnection(table, context, id)!;
  }

  private updateServiceConnection(
    table: ServiceConnectionTable,
    context: RequestContext,
    serviceId: string,
    patch: UpdateServiceConnectionPatch,
  ): ServiceConnection {
    const existing = this.getServiceConnection(table, context, serviceId);
    if (!existing) throw new Error(`Service ${serviceId} not found.`);
    const updates: string[] = [];
    const values: Record<string, unknown> = { tenantId: context.tenantId, id: serviceId };
    if (patch.displayName !== undefined) { updates.push("display_name = @displayName"); values.displayName = patch.displayName; }
    if (patch.baseUrl !== undefined) { updates.push("base_url = @baseUrl"); values.baseUrl = patch.baseUrl; }
    if (patch.apiKey !== undefined) { updates.push("api_key = @apiKey"); values.apiKey = patch.apiKey || null; }
    if (patch.maxParallelRequests !== undefined) {
      updates.push("max_parallel_requests = @maxParallelRequests");
      values.maxParallelRequests = patch.maxParallelRequests;
    }
    if (updates.length > 0) {
      // updated_at is part of the connection's cache key: a changed URL, key or limit takes effect at once.
      updates.push("updated_at = @updatedAt");
      values.updatedAt = new Date().toISOString();
      this.db.prepare(`UPDATE ${table} SET ${updates.join(", ")} WHERE tenant_id = @tenantId AND id = @id`).run(values);
    }
    return this.getServiceConnection(table, context, serviceId)!;
  }

  private deleteServiceConnection(table: ServiceConnectionTable, context: RequestContext, serviceId: string): void {
    const result = this.db
      .prepare(`DELETE FROM ${table} WHERE tenant_id = ? AND id = ?`)
      .run(context.tenantId, serviceId);
    if (result.changes !== 1) throw new Error(`Service ${serviceId} not found.`);
  }

  async listCollectionsUsingEmbeddingService(
    context: RequestContext,
    serviceId: string,
  ): Promise<Array<{ id: string; displayName: string }>> {
    if (serviceId === BUILTIN_EMBEDDING_SERVICE_ID) {
      // The built-in model: collections whose saved or active embedding is builtin.
      const builtinRows = this.db.prepare(`
        SELECT id, display_name FROM collections
        WHERE tenant_id = ? AND status != 'archived'
          AND (embedding_provider = 'builtin' OR active_embedding_provider = 'builtin')
        ORDER BY display_name COLLATE NOCASE
      `).all(context.tenantId) as Array<{ id: string; display_name: string }>;
      return builtinRows.map((row) => ({ id: row.id, displayName: row.display_name }));
    }
    const rows = this.db.prepare(`
      SELECT id, display_name FROM collections
      WHERE tenant_id = @tenantId AND status != 'archived' AND (
        (embedding_provider = 'openai-compatible' AND embedding_service_id = @serviceId)
        OR (active_embedding_provider = 'openai-compatible' AND active_embedding_service_id = @serviceId)
      )
      ORDER BY display_name COLLATE NOCASE
    `).all({ tenantId: context.tenantId, serviceId }) as Array<{ id: string; display_name: string }>;
    return rows.map((row) => ({ id: row.id, displayName: row.display_name }));
  }

  async listCollectionsUsingRerankService(
    context: RequestContext,
    serviceId: string,
  ): Promise<Array<{ id: string; displayName: string }>> {
    const rows = this.db.prepare(`
      SELECT id, display_name FROM collections
      WHERE tenant_id = @tenantId AND status != 'archived' AND rerank_service_id = @serviceId
      ORDER BY display_name COLLATE NOCASE
    `).all({ tenantId: context.tenantId, serviceId }) as Array<{ id: string; display_name: string }>;
    return rows.map((row) => ({ id: row.id, displayName: row.display_name }));
  }

  async markDocumentsChanged(context: RequestContext, collectionId: string): Promise<void> {
    this.db.prepare(`
      UPDATE collections
      SET documents_changed = 1, updated_at = @updatedAt
      WHERE tenant_id = @tenantId AND id = @collectionId AND status != 'archived'
    `).run({ tenantId: context.tenantId, collectionId, updatedAt: new Date().toISOString() });
  }

  async countAllCollections(): Promise<number> {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM collections").get() as { count: number };
    return row.count;
  }

  async getVisibleCollection(context: RequestContext, collectionId: string): Promise<RagCollection | null> {
    const row = this.db
      .prepare("SELECT * FROM collections WHERE tenant_id = ? AND id = ? AND status != 'archived'")
      .get(context.tenantId, collectionId) as CollectionRow | undefined;

    return row ? mapCollectionRow(row, this.vectorStore, this.previousVectorStore) : null;
  }

  async listPhysicalCollectionsForCollection(
    context: RequestContext,
    collectionId: string,
  ): Promise<PhysicalCollectionRecord[]> {
    const rows = this.db.prepare(`
      SELECT * FROM physical_collections
      WHERE tenant_id = ? AND collection_id = ?
      ORDER BY created_at DESC, name DESC
    `).all(context.tenantId, collectionId) as PhysicalCollectionRow[];

    return rows.map(mapPhysicalCollectionRow);
  }

  async listJobs(context: RequestContext, filters: ListJobsInput = {}): Promise<ListJobsResult> {
    const limit = clampInteger(filters.limit ?? 25, 1, 100);
    const where: string[] = ["j.tenant_id = @tenantId"];
    const params: Record<string, unknown> = {
      tenantId: context.tenantId,
      limit: limit + 1,
    };

    if (filters.collectionId) {
      where.push("j.collection_id = @collectionId");
      params.collectionId = filters.collectionId;
    }

    if (Array.isArray(filters.statuses) && filters.statuses.length > 0) {
      const statusPlaceholders = filters.statuses.map((_, index) => `@status${index}`);
      where.push(`j.status IN (${statusPlaceholders.join(", ")})`);
      filters.statuses.forEach((status, index) => {
        params[`status${index}`] = status;
      });
    }

    if (filters.cursor) {
      const cursor = decodeJobCursor(filters.cursor);
      where.push("(j.updated_at < @cursorUpdatedAt OR (j.updated_at = @cursorUpdatedAt AND j.id < @cursorId))");
      params.cursorUpdatedAt = cursor.updatedAt;
      params.cursorId = cursor.id;
    }

    const rows = this.db
      .prepare(`
        SELECT
          j.*,
          c.id AS collection_snapshot_id,
          c.display_name AS collection_snapshot_display_name,
          c.status AS collection_snapshot_status
        FROM index_jobs j
        LEFT JOIN collections c
          ON c.id = j.collection_id
         AND c.tenant_id = j.tenant_id
        WHERE ${where.join(" AND ")}
        ORDER BY j.updated_at DESC, j.id DESC
        LIMIT @limit
      `)
      .all(params) as IndexJobSummaryRow[];

    const hasNextPage = rows.length > limit;
    const pageRows = hasNextPage ? rows.slice(0, limit) : rows;

    return {
      jobs: pageRows.map(mapIndexJobSummaryRow),
      nextCursor: hasNextPage ? encodeJobCursor(pageRows[pageRows.length - 1]!) : null,
    };
  }

  async getSystemOperationsSummary(nowIso: string): Promise<SystemOperationsAggregateSummary> {
    const collectionCounts = this.db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'creating' THEN 1 ELSE 0 END) AS creating,
        SUM(CASE WHEN status = 'indexing' THEN 1 ELSE 0 END) AS indexing,
        SUM(CASE WHEN status = 'ready' THEN 1 ELSE 0 END) AS ready,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN status = 'archived' THEN 1 ELSE 0 END) AS archived
      FROM collections
    `).get() as Record<string, unknown>;

    const jobCounts = this.db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status IN ('queued', 'running') THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued,
        SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running,
        SUM(CASE WHEN status IN ('succeeded', 'failed', 'cancelled') THEN 1 ELSE 0 END) AS terminal,
        SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
        MIN(CASE WHEN status IN ('queued', 'running') THEN updated_at END) AS oldest_active_updated_at,
        MAX(CASE WHEN status = 'failed' THEN COALESCE(finished_at, updated_at) END) AS newest_failure_at
      FROM index_jobs
    `).get() as Record<string, unknown>;

    const physicalCollectionCounts = this.db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'building' THEN 1 ELSE 0 END) AS building,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN status = 'failed_build' THEN 1 ELSE 0 END) AS failed_build,
        SUM(CASE WHEN status = 'delete_pending' THEN 1 ELSE 0 END) AS delete_pending,
        SUM(CASE WHEN status = 'cleanup_failed' THEN 1 ELSE 0 END) AS cleanup_failed,
        SUM(CASE WHEN status = 'deleted' THEN 1 ELSE 0 END) AS deleted,
        -- The backlog is retired indexes only: the one pass over a failed build is not counted.
        SUM(
          CASE
            WHEN status IN ('delete_pending', 'cleanup_failed')
             AND delete_after IS NOT NULL
             AND delete_after <= @nowIso
            THEN 1
            ELSE 0
          END
        ) AS cleanup_backlog,
        MIN(
          CASE
            WHEN status IN ('delete_pending', 'cleanup_failed')
             AND delete_after IS NOT NULL
             AND delete_after <= @nowIso
            THEN delete_after
          END
        ) AS oldest_due_delete_at
      FROM physical_collections
    `).get({ nowIso }) as Record<string, unknown>;

    const oldestActiveUpdatedAt = stringOrNull(jobCounts.oldest_active_updated_at);
    const oldestActiveAgeSec = oldestActiveUpdatedAt
      ? Math.max(0, Math.floor((Date.parse(nowIso) - Date.parse(oldestActiveUpdatedAt)) / 1000))
      : null;

    return {
      observedAt: nowIso,
      collections: {
        total: numberOrZero(collectionCounts.total),
        creating: numberOrZero(collectionCounts.creating),
        indexing: numberOrZero(collectionCounts.indexing),
        ready: numberOrZero(collectionCounts.ready),
        failed: numberOrZero(collectionCounts.failed),
        archived: numberOrZero(collectionCounts.archived),
      },
      jobs: {
        total: numberOrZero(jobCounts.total),
        active: numberOrZero(jobCounts.active),
        queued: numberOrZero(jobCounts.queued),
        running: numberOrZero(jobCounts.running),
        terminal: numberOrZero(jobCounts.terminal),
        succeeded: numberOrZero(jobCounts.succeeded),
        failed: numberOrZero(jobCounts.failed),
        cancelled: numberOrZero(jobCounts.cancelled),
        oldestActiveUpdatedAt,
        oldestActiveAgeSec,
        newestFailureAt: stringOrNull(jobCounts.newest_failure_at),
      },
      physicalCollections: {
        total: numberOrZero(physicalCollectionCounts.total),
        building: numberOrZero(physicalCollectionCounts.building),
        active: numberOrZero(physicalCollectionCounts.active),
        failedBuild: numberOrZero(physicalCollectionCounts.failed_build),
        deletePending: numberOrZero(physicalCollectionCounts.delete_pending),
        cleanupFailed: numberOrZero(physicalCollectionCounts.cleanup_failed),
        deleted: numberOrZero(physicalCollectionCounts.deleted),
        cleanupBacklog: numberOrZero(physicalCollectionCounts.cleanup_backlog),
        oldestDueDeleteAt: stringOrNull(physicalCollectionCounts.oldest_due_delete_at),
      },
    };
  }

  async getJob(jobId: string): Promise<IndexJob | null> {
    const row = this.getJobRow(jobId);
    return row ? mapIndexJobRow(row) : null;
  }

  async getJobContexts(
    context: RequestContext,
    jobs: Array<Pick<IndexJob, "id" | "collectionId">>,
  ): Promise<Map<string, IndexJobContext>> {
    const result = new Map<string, IndexJobContext>();
    const collectionIds = [...new Set(jobs.map((job) => job.collectionId))];
    if (collectionIds.length === 0) return result;

    const placeholders = collectionIds.map(() => "?").join(", ");
    const existing = new Set(
      (this.db.prepare(`
        SELECT id FROM collections
        WHERE tenant_id = ? AND status != 'archived' AND id IN (${placeholders})
      `).all(context.tenantId, ...collectionIds) as Array<{ id: string }>).map((row) => row.id),
    );
    // The newest job of each collection: createdAt, ties broken by id (the same order as "latest" everywhere).
    const latestByCollection = new Map(
      (this.db.prepare(`
        SELECT collection_id, id FROM (
          SELECT collection_id, id,
                 ROW_NUMBER() OVER (PARTITION BY collection_id ORDER BY created_at DESC, rowid DESC) AS rank
          FROM index_jobs
          WHERE tenant_id = ? AND collection_id IN (${placeholders})
        ) WHERE rank = 1
      `).all(context.tenantId, ...collectionIds) as Array<{ collection_id: string; id: string }>)
        .map((row) => [row.collection_id, row.id] as const),
    );

    for (const job of jobs) {
      result.set(job.id, {
        collectionExists: existing.has(job.collectionId),
        isLatestForCollection: latestByCollection.get(job.collectionId) === job.id,
      });
    }
    return result;
  }

  async listJobEvents(context: RequestContext, jobId: string): Promise<IndexJobEvent[]> {
    const job = this.getJobRow(jobId);
    if (!job || job.tenant_id !== context.tenantId) {
      throw new Error(`Job not found: ${jobId}`);
    }

    const rows = this.db.prepare(`
      SELECT * FROM index_job_events
      WHERE job_id = ? AND tenant_id = ?
      ORDER BY sequence ASC, created_at ASC
    `).all(jobId, context.tenantId) as IndexJobEventRow[];

    return rows.map(mapIndexJobEventRow);
  }

  async appendJobEvent(jobId: string, input: CreateIndexJobEventInput): Promise<IndexJobEvent> {
    const transaction = this.db.transaction(() => {
      const job = this.getJobRow(jobId);
      if (!job) {
        throw new Error(`Job not found: ${jobId}`);
      }

      const event = this.insertJobEvent(job, input);
      return mapIndexJobEventRow(event);
    });

    return transaction();
  }

  async appendOperationalLog(event: OperationalLogEvent): Promise<void> {
    try {
      this.db.prepare(`
        INSERT INTO operational_logs (
          timestamp,
          tenant_id,
          request_id,
          user_id,
          collection_id,
          physical_collection,
          job_id,
          operation,
          status,
          latency_ms,
          error_code,
          message,
          details_json,
          access_key_id,
          client_ip
        ) VALUES (
          @timestamp,
          @tenantId,
          @requestId,
          @userId,
          @collectionId,
          @physicalCollection,
          @jobId,
          @operation,
          @status,
          @latencyMs,
          @errorCode,
          @message,
          @detailsJson,
          @accessKeyId,
          @clientIp
        )
      `).run({
        timestamp: event.timestamp ?? new Date().toISOString(),
        tenantId: event.tenantId ?? "default",
        requestId: event.requestId ?? null,
        userId: event.userId ?? null,
        collectionId: event.collectionId ?? null,
        physicalCollection: event.physicalCollection ?? null,
        jobId: event.jobId ?? null,
        operation: event.operation,
        status: event.status,
        latencyMs: Number.isFinite(event.latencyMs) ? Math.trunc(event.latencyMs ?? 0) : null,
        errorCode: event.errorCode ?? null,
        message: event.message ?? null,
        detailsJson: event.details ? JSON.stringify(event.details) : null,
        accessKeyId: event.accessKeyId ?? null,
        clientIp: event.clientIp ?? null,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`Failed to persist operational log event: ${message}`);
    }
  }

  async listAuditOperations(context: RequestContext): Promise<string[]> {
    const rows = this.db
      .prepare("SELECT DISTINCT operation FROM operational_logs WHERE tenant_id = @tenantId ORDER BY operation")
      .all({ tenantId: context.tenantId }) as Array<{ operation: string }>;
    return rows.map((row) => row.operation);
  }

  async listAuditAccessKeys(context: RequestContext): Promise<AuditAccessKey[]> {
    const rows = this.db.prepare(`
      SELECT used.access_key_id AS id, keys.name AS currentName, keys.collection_id AS collectionId,
        -- Only a deleted key needs its last logged name.
        CASE WHEN keys.name IS NULL THEN
          (SELECT json_extract(named.details_json, '$.accessKeyName') FROM operational_logs named
            WHERE named.tenant_id = @tenantId AND named.access_key_id = used.access_key_id
              AND json_extract(named.details_json, '$.accessKeyName') IS NOT NULL
            ORDER BY named.id DESC LIMIT 1)
        END AS loggedName
      FROM (SELECT DISTINCT access_key_id FROM operational_logs
        WHERE tenant_id = @tenantId AND access_key_id IS NOT NULL) AS used
      LEFT JOIN access_keys AS keys ON keys.id = used.access_key_id AND keys.tenant_id = @tenantId
    `).all({ tenantId: context.tenantId }) as Array<{ id: string; currentName: string | null; collectionId: string | null; loggedName: unknown }>;
    return rows
      .map((row) => ({
        id: row.id,
        name: row.currentName ?? (typeof row.loggedName === "string" ? row.loggedName : null),
        collectionId: row.collectionId,
        deleted: row.currentName === null,
      }))
      .sort((left, right) => (left.name ?? left.id).localeCompare(right.name ?? right.id));
  }

  async listAuditLog(context: RequestContext, filters: ListAuditLogInput = {}): Promise<ListAuditLogResult> {
    const limit = clampInteger(filters.limit ?? 50, 1, 100);
    const where: string[] = ["tenant_id = @tenantId"];
    const params: Record<string, unknown> = {
      tenantId: context.tenantId,
      limit: limit + 1,
    };

    addInFilter(where, params, "collection_id", "collectionId", filters.collectionId);
    addInFilter(where, params, "operation", "operation", filters.operation);
    addInFilter(where, params, "access_key_id", "accessKeyId", filters.accessKeyId);
    addInFilter(where, params, "status", "status", filters.status);
    if (filters.answered !== undefined) {
      // JSON true/false read as 1/0; rows without the field (not a query) match neither.
      where.push("json_extract(details_json, '$.answered') = @answered");
      params.answered = filters.answered ? 1 : 0;
    }
    // Where a public request came from: the rule of src/observability/auditChannels.ts, said in SQL over the same
    // details_json. One row is in one channel, so several channels are the rows of any of them.
    const channelConditions = (filters.channel ?? []).map(auditChannelCondition);
    if (channelConditions.length > 0) where.push(`(${channelConditions.join(" OR ")})`);

    if (filters.cursor) {
      const cursor = decodeOperationalLogCursor(filters.cursor);
      where.push("id < @cursorId");
      params.cursorId = cursor.id;
    }

    const rows = this.db
      .prepare(`
        SELECT *
        FROM operational_logs
        WHERE ${where.join(" AND ")}
        ORDER BY id DESC
        LIMIT @limit
      `)
      .all(params) as OperationalLogRow[];

    const hasNextPage = rows.length > limit;
    const pageRows = hasNextPage ? rows.slice(0, limit) : rows;

    return {
      auditLog: pageRows.map(mapOperationalLogRow),
      nextCursor: hasNextPage ? encodeOperationalLogCursor(pageRows[pageRows.length - 1]!) : null,
    };
  }

  async deleteJob(context: RequestContext, jobId: string): Promise<void> {
    await this.deleteJobs(context, [jobId]);
  }

  async deleteJobs(context: RequestContext, jobIds: string[]): Promise<void> {
    const uniqueJobIds = [...new Set(jobIds)];
    if (uniqueJobIds.length === 0) {
      return;
    }

    const transaction = this.db.transaction(() => {
      for (const jobId of uniqueJobIds) {
        const existing = this.getJobRow(jobId);
        if (!existing || existing.tenant_id !== context.tenantId) {
          throw new Error(`Job not found: ${jobId}`);
        }

        if (existing.status === "queued" || existing.status === "running") {
          throw new Error(`Job ${jobId} is in status '${existing.status}', cannot be deleted.`);
        }
      }

      const deleteStatement = this.db.prepare(`
        DELETE FROM index_jobs
        WHERE id = @id
          AND tenant_id = @tenantId
          AND status NOT IN ('queued', 'running')
      `);

      for (const jobId of uniqueJobIds) {
        const result = deleteStatement.run({
          id: jobId,
          tenantId: context.tenantId,
        });

        if (result.changes !== 1) {
          throw new Error(`Job not found: ${jobId}`);
        }
      }
    });

    transaction();
  }

  async getActiveJobForCollection(context: RequestContext, collectionId: string): Promise<IndexJob | null> {
    const row = this.db.prepare(`
      SELECT * FROM index_jobs
      WHERE tenant_id = ? AND collection_id = ? AND status IN ('queued', 'running')
      ORDER BY created_at DESC
      LIMIT 1
    `).get(context.tenantId, collectionId) as IndexJobRow | undefined;
    
    return row ? mapIndexJobRow(row) : null;
  }

  async createCollection(context: RequestContext, input: CreateCollectionInput): Promise<RagCollection> {
    assertEmbeddingServiceChosen(input.embeddingProvider ?? "builtin", input.embeddingServiceId);
    const now = new Date().toISOString();
    const id = this.createUniqueCollectionId(input.displayName);
    const chromaConfiguration = normalizeChromaCollectionConfiguration(
      input.distanceMetric,
      input.storeConfiguration,
    );

    this.db.prepare(`
      INSERT INTO collections (
        id,
        tenant_id,
        display_name,
        description,
        system_prompt,
        source_folder,
        rerank_model,
        rerank_candidates,
        rerank_min_score,
        rerank_service_id,
        hybrid_search,
        keyword_weight,
        neighbour_passages,
        neighbour_window,
        mmr,
        mmr_lambda,
        ocr,
        ocr_languages,
        json_mapping,
        status,
        embedding_provider,
        embedding_model,
        embedding_service_id,
        distance_metric,
        chroma_collection_configuration_json,
        chunk_size,
        chunk_overlap,
        retrieval_k,
        retrieval_distance_threshold,
        created_by,
        created_at,
        updated_at
      ) VALUES (
        @id,
        @tenantId,
        @displayName,
        @description,
        @systemPrompt,
        @sourceFolder,
        @rerankModel,
        @rerankCandidates,
        @rerankMinScore,
        @rerankServiceId,
        @hybridSearch,
        @keywordWeight,
        @neighbourPassages,
        @neighbourWindow,
        @mmr,
        @mmrLambda,
        @ocr,
        @ocrLanguages,
        @jsonMapping,
        'creating',
        @embeddingProvider,
        @embeddingModel,
        @embeddingServiceId,
        @distanceMetric,
        @storeConfigurationJson,
        @chunkSize,
        @chunkOverlap,
        @retrievalK,
        @retrievalDistanceThreshold,
        @createdBy,
        @createdAt,
        @updatedAt
      )
    `).run({
      id,
      tenantId: context.tenantId,
      displayName: input.displayName,
      description: input.description ?? null,
      systemPrompt: input.systemPrompt ?? null,
      sourceFolder: input.sourceFolder ?? null,
      rerankModel: input.rerankModel ?? null,
      rerankCandidates: input.rerankCandidates ?? null,
      rerankMinScore: input.rerankMinScore ?? null,
      rerankServiceId: input.rerankServiceId ?? null,
      hybridSearch: input.hybridSearch ? 1 : 0,
      keywordWeight: input.keywordWeight ?? null,
      neighbourPassages: input.neighbourPassages ? 1 : 0,
      neighbourWindow: input.neighbourWindow ?? null,
      mmr: input.mmr ? 1 : 0,
      mmrLambda: input.mmrLambda ?? null,
      ocr: input.ocr ? 1 : 0,
      ocrLanguages: JSON.stringify(normalizeOcrLanguages(input.ocrLanguages)),
      jsonMapping: JSON.stringify(normalizeJsonMapping(input.jsonMapping)),
      embeddingProvider: input.embeddingProvider ?? "builtin",
      embeddingModel: input.embeddingModel,
      embeddingServiceId: input.embeddingProvider === "openai-compatible" ? input.embeddingServiceId ?? null : null,
      distanceMetric: input.distanceMetric,
      storeConfigurationJson: JSON.stringify(chromaConfiguration),
      chunkSize: input.chunkSize,
      chunkOverlap: input.chunkOverlap,
      retrievalK: input.retrievalK,
      retrievalDistanceThreshold: input.retrievalDistanceThreshold,
      createdBy: context.userId,
      createdAt: now,
      updatedAt: now,
    });

    const collection = await this.getVisibleCollection(context, id);
    if (!collection) {
      throw new Error(`Created collection ${id} could not be loaded.`);
    }

    return collection;
  }

  async updateCollection(
    context: RequestContext,
    collectionId: string,
    patch: UpdateCollectionPatch,
  ): Promise<RagCollection> {
    const existing = await this.getVisibleCollection(context, collectionId);
    if (!existing) {
      throw new Error(`Collection not found: ${collectionId}`);
    }
    if (patch.embeddingProvider !== undefined || patch.embeddingServiceId !== undefined) {
      assertEmbeddingServiceChosen(
        patch.embeddingProvider ?? existing.embeddingProvider,
        patch.embeddingServiceId === undefined ? existing.embeddingServiceId : patch.embeddingServiceId,
      );
    }

    const updates: string[] = [];
    const values: Record<string, unknown> = {
      tenantId: context.tenantId,
      id: collectionId,
      updatedAt: new Date().toISOString(),
    };

    addPatch("displayName", "display_name", patch.displayName, updates, values);
    addNullablePatch("description", "description", patch.description, updates, values);
    addNullablePatch("systemPrompt", "system_prompt", patch.systemPrompt, updates, values);
    addPatch("sourceFolder", "source_folder", patch.sourceFolder, updates, values);
    addNullablePatch("rerankModel", "rerank_model", patch.rerankModel, updates, values);
    addNullablePatch("rerankCandidates", "rerank_candidates", patch.rerankCandidates, updates, values);
    addNullablePatch("rerankMinScore", "rerank_min_score", patch.rerankMinScore, updates, values);
    addNullablePatch("rerankServiceId", "rerank_service_id", patch.rerankServiceId, updates, values);
    addPatch("hybridSearch", "hybrid_search", patch.hybridSearch === undefined ? undefined : patch.hybridSearch ? 1 : 0, updates, values);
    addNullablePatch("keywordWeight", "keyword_weight", patch.keywordWeight, updates, values);
    addPatch("neighbourPassages", "neighbour_passages", patch.neighbourPassages === undefined ? undefined : patch.neighbourPassages ? 1 : 0, updates, values);
    addNullablePatch("neighbourWindow", "neighbour_window", patch.neighbourWindow, updates, values);
    addPatch("mmr", "mmr", patch.mmr === undefined ? undefined : patch.mmr ? 1 : 0, updates, values);
    addNullablePatch("mmrLambda", "mmr_lambda", patch.mmrLambda, updates, values);
    addPatch("ocr", "ocr", patch.ocr === undefined ? undefined : patch.ocr ? 1 : 0, updates, values);
    addNullablePatch(
      "ocrLanguages",
      "ocr_languages",
      patch.ocrLanguages === undefined ? undefined : JSON.stringify(normalizeOcrLanguages(patch.ocrLanguages)),
      updates,
      values,
    );
    addPatch(
      "jsonMapping",
      "json_mapping",
      patch.jsonMapping === undefined ? undefined : JSON.stringify(normalizeJsonMapping(patch.jsonMapping)),
      updates,
      values,
    );
    addPatch("status", "status", patch.status, updates, values);
    addPatch("embeddingProvider", "embedding_provider", patch.embeddingProvider, updates, values);
    addPatch("embeddingModel", "embedding_model", patch.embeddingModel, updates, values);
    addNullablePatch("embeddingServiceId", "embedding_service_id", patch.embeddingServiceId, updates, values);
    addPatch("distanceMetric", "distance_metric", patch.distanceMetric, updates, values);
    if (patch.storeConfiguration !== undefined || patch.distanceMetric !== undefined) {
      const nextDistanceMetric = patch.distanceMetric ?? existing.distanceMetric;
      const nextChromaConfiguration = normalizeChromaCollectionConfiguration(
        nextDistanceMetric,
        patch.storeConfiguration ?? existing.storeConfiguration,
      );
      updates.push("chroma_collection_configuration_json = @storeConfigurationJson");
      values.storeConfigurationJson = JSON.stringify(nextChromaConfiguration);
    }
    addPatch("chunkSize", "chunk_size", patch.chunkSize, updates, values);
    addPatch("chunkOverlap", "chunk_overlap", patch.chunkOverlap, updates, values);
    addPatch("retrievalK", "retrieval_k", patch.retrievalK, updates, values);
    addPatch(
      "retrievalDistanceThreshold",
      "retrieval_distance_threshold",
      patch.retrievalDistanceThreshold,
      updates,
      values,
    );
    addNullablePatch(
      "activeEmbeddingProvider",
      "active_embedding_provider",
      patch.activeEmbeddingProvider,
      updates,
      values,
    );
    addNullablePatch(
      "activeEmbeddingModel",
      "active_embedding_model",
      patch.activeEmbeddingModel,
      updates,
      values,
    );
    addNullablePatch(
      "activeEmbeddingServiceId",
      "active_embedding_service_id",
      patch.activeEmbeddingServiceId,
      updates,
      values,
    );
    addNullablePatch(
      "activePhysicalCollection",
      "active_physical_collection",
      patch.activePhysicalCollection,
      updates,
      values,
    );
    addNullablePatch("activeVersion", "active_version", patch.activeVersion, updates, values);
    addNullablePatch("indexedFileCount", "indexed_file_count", patch.indexedFileCount, updates, values);
    addNullablePatch("documentCount", "document_count", patch.documentCount, updates, values);
    addNullablePatch("chunkCount", "chunk_count", patch.chunkCount, updates, values);
    addNullablePatch("lastIndexedAt", "last_indexed_at", patch.lastIndexedAt, updates, values);

    if (updates.length === 0) {
      return existing;
    }

    updates.push("updated_at = @updatedAt");

    this.db.prepare(`
      UPDATE collections
      SET ${updates.join(", ")}
      WHERE tenant_id = @tenantId AND id = @id
    `).run(values);

    const updated = await this.getVisibleCollection(context, collectionId);
    if (!updated) {
      throw new Error(`Updated collection ${collectionId} could not be loaded.`);
    }

    return updated;
  }

  async beginIndexJob(
    context: RequestContext,
    collectionId: string,
    input: BeginIndexJobInput = {},
  ): Promise<IndexJob> {
    const transaction = this.db.transaction(() => {
      const collection = this.getCollectionRow(context.tenantId, collectionId);
      if (!collection || collection.status === "archived") {
        throw new Error(`Collection not found: ${collectionId}`);
      }

      const activeJob = this.db.prepare(`
        SELECT id FROM index_jobs
        WHERE tenant_id = ? AND collection_id = ? AND status IN ('queued', 'running')
        LIMIT 1
      `).get(context.tenantId, collectionId) as { id: string } | undefined;

      if (activeJob) {
        throw new Error(`Collection already has a queued or running index job: ${collectionId}`);
      }

      const nowDate = new Date();
      const now = nowDate.toISOString();
      const version = input.targetVersion ?? this.createUniqueVersionString(context.tenantId, collectionId, nowDate);
      const targetStoreConfiguration = normalizeChromaCollectionConfiguration(
        collection.distance_metric,
        input.targetStoreConfiguration ?? JSON.parse(
          collection.chroma_collection_configuration_json,
        ) as Record<string, unknown>,
      );
      const job: IndexJob = {
        id: `${version}_${randomUUID().slice(0, 8)}`,
        collectionId,
        tenantId: context.tenantId,
        status: "queued",
        targetPhysicalCollection: input.targetPhysicalCollection ?? createPhysicalCollectionName({
          tenantId: context.tenantId,
          collectionId,
          version,
        }),
        targetVersion: version,
        targetEmbeddingProvider: collection.embedding_provider,
        targetEmbeddingModel: collection.embedding_model,
        targetEmbeddingServiceId: normalizeEmbeddingServiceId(collection.embedding_provider, collection.embedding_service_id) ?? undefined,
        targetStoreConfiguration,
        requestedMode: input.mode ?? "auto",
        mode: null,
        fullReason: null,
        reusedFileCount: null,
        reusedChunkCount: null,
        requestedBy: context.userId,
        changes: null,
        lockToken: input.lockToken ?? randomUUID(),
        createdAt: now,
        updatedAt: now,
      };

      this.db.prepare(`
        INSERT INTO index_jobs (
          id,
          collection_id,
          tenant_id,
          status,
          target_physical_collection,
          target_version,
          target_embedding_provider,
          target_embedding_model,
          target_embedding_service_id,
          target_chroma_configuration_json,
          requested_mode,
          requested_by,
          lock_token,
          created_at,
          updated_at
        ) VALUES (
          @id,
          @collectionId,
          @tenantId,
          @status,
          @targetPhysicalCollection,
          @targetVersion,
          @targetEmbeddingProvider,
          @targetEmbeddingModel,
          @targetEmbeddingServiceId,
          @targetStoreConfigurationJson,
          @requestedMode,
          @requestedBy,
          @lockToken,
          @createdAt,
          @updatedAt
        )
      `).run({
        id: job.id,
        collectionId: job.collectionId,
        tenantId: job.tenantId,
        status: job.status,
        targetPhysicalCollection: job.targetPhysicalCollection,
        targetVersion: job.targetVersion,
        targetEmbeddingProvider: job.targetEmbeddingProvider,
        targetEmbeddingModel: job.targetEmbeddingModel,
        targetEmbeddingServiceId: job.targetEmbeddingServiceId ?? null,
        targetStoreConfigurationJson: JSON.stringify(job.targetStoreConfiguration),
        requestedMode: job.requestedMode,
        requestedBy: job.requestedBy,
        lockToken: job.lockToken,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
      });

      this.insertJobEvent(job, {
        status: "queued",
        stage: "queued",
        code: "JOB_QUEUED",
        message: "Job queued for execution.",
        progress: {
          phase: 1,
          phaseCount: 6,
        },
        createdAt: now,
      });

      // Status goes to indexing immediately when queued. We will separate running later if needed.
      this.db.prepare(`
        UPDATE collections
        SET status = 'indexing', updated_at = @updatedAt
        WHERE tenant_id = @tenantId AND id = @id
      `).run({
        tenantId: context.tenantId,
        id: collectionId,
        updatedAt: now,
      });

      return job;
    });

    return transaction();
  }

  async markIndexJobRunning(jobId: string, input?: { lockToken?: string }): Promise<IndexJob> {
    const transaction = this.db.transaction(() => {
      const existing = this.getJobRow(jobId);
      if (!existing) {
        throw new Error(`Index job not found: ${jobId}`);
      }
      
      if (existing.status !== 'queued') {
        throw new Error(`Job ${jobId} is in status '${existing.status}', cannot mark as running`);
      }

      const now = new Date().toISOString();
      this.db.prepare(`
        UPDATE index_jobs
        SET status = 'running', started_at = @startedAt, updated_at = @updatedAt
        WHERE id = @id
      `).run({
        id: jobId,
        startedAt: now,
        updatedAt: now,
      });

      this.insertJobEvent({
        ...existing,
        status: "running",
        started_at: now,
        updated_at: now,
      }, {
        status: "running",
        stage: "running",
        code: "JOB_RUNNING",
        message: "Job is now running.",
        progress: {
          phase: 2,
          phaseCount: 6,
        },
        createdAt: now,
      });

      const updated = this.getJobRow(jobId);
      if (!updated) {
        throw new Error(`Running job ${jobId} could not be loaded.`);
      }

      return mapIndexJobRow(updated);
    });

    return transaction();
  }

  async cancelIndexJob(jobId: string): Promise<IndexJob> {
    const transaction = this.db.transaction(() => {
      const existing = this.getJobRow(jobId);
      if (!existing) {
        throw new Error(`Index job not found: ${jobId}`);
      }

      if (existing.status === "cancelled") {
        return mapIndexJobRow(existing);
      }

      if (existing.status !== "queued" && existing.status !== "running") {
        throw new Error(`Job ${jobId} is in status '${existing.status}', cannot be cancelled.`);
      }

      const now = new Date().toISOString();
      this.db.prepare(`
        UPDATE index_jobs
        SET status = 'cancelled', finished_at = @finishedAt, updated_at = @updatedAt
        WHERE id = @id AND status IN ('queued', 'running')
      `).run({
        id: jobId,
        finishedAt: now,
        updatedAt: now,
      });

      this.insertJobEvent({
        ...existing,
        status: "cancelled",
        finished_at: now,
        updated_at: now,
      }, {
        status: "cancelled",
        stage: "cancelled",
        code: "JOB_CANCELLED",
        message: "Job was cancelled.",
        progress: {
          phase: 6,
          phaseCount: 6,
        },
        createdAt: now,
      });

      this.markTargetBuildFailed(existing, "Cancelled by user", now);

      const collection = this.getCollectionRow(existing.tenant_id, existing.collection_id);
      if (collection && collection.status !== "archived") {
        this.db.prepare(`
          UPDATE collections
          SET status = @status, updated_at = @updatedAt
          WHERE tenant_id = @tenantId AND id = @collectionId
        `).run({
          // A cancel is not a failure: without an active index the collection is simply not indexed yet.
          status: collection.active_physical_collection ? "ready" : "creating",
          tenantId: existing.tenant_id,
          collectionId: existing.collection_id,
          updatedAt: now,
        });
      }

      const updated = this.getJobRow(jobId);
      if (!updated) {
        throw new Error(`Cancelled job ${jobId} could not be loaded.`);
      }

      return mapIndexJobRow(updated);
    });

    return transaction();
  }

  async recordIndexJobPlan(jobId: string, plan: IndexJobPlan): Promise<void> {
    this.db.prepare(`
      UPDATE index_jobs
      SET index_mode = @mode,
          full_reason = @fullReason,
          reused_file_count = COALESCE(@reusedFileCount, reused_file_count),
          reused_chunk_count = COALESCE(@reusedChunkCount, reused_chunk_count),
          updated_at = @now
      WHERE id = @id
    `).run({
      id: jobId,
      mode: plan.mode,
      fullReason: plan.fullReason,
      reusedFileCount: plan.reusedFileCount ?? null,
      reusedChunkCount: plan.reusedChunkCount ?? null,
      now: new Date().toISOString(),
    });
  }

  async completeIndexJob(jobId: string, result: CompleteIndexJobResult): Promise<IndexJob> {
    const transaction = this.db.transaction(() => {
      const existing = this.getJobRow(jobId);
      if (!existing) {
        throw new Error(`Index job not found: ${jobId}`);
      }

      if (existing.status !== "running") {
        throw new Error(`Job ${jobId} is in status '${existing.status}', cannot be completed.`);
      }

      const collection = this.getCollectionRow(existing.tenant_id, existing.collection_id);
      if (!collection) {
        // If collection is gone, just cancel the job and return it.
        // This handles cases where collection was deleted while job was running.
        const now = new Date().toISOString();
        this.db.prepare(`
          UPDATE index_jobs
          SET status = 'cancelled', finished_at = @now, updated_at = @now
          WHERE id = @id AND status = 'running'
        `).run({ id: jobId, now });

        this.insertJobEvent({
          ...existing,
          status: "cancelled",
          finished_at: now,
          updated_at: now,
        }, {
          status: "cancelled",
          stage: "cancelled",
          code: "JOB_CANCELLED",
          message: "Job was cancelled because its collection no longer exists.",
          progress: {
            phase: 6,
            phaseCount: 6,
          },
          createdAt: now,
        });
        
        const cancelledJob = this.getJobRow(jobId);
        return mapIndexJobRow(cancelledJob!);
      }

      const activePhysicalCollection = result.activePhysicalCollection ?? existing.target_physical_collection;
      const activeVersion = result.activeVersion ?? existing.target_version;

      if (activeVersion !== existing.target_version) {
        throw new Error(
          `Job ${jobId} cannot activate version '${activeVersion}' because target version is '${existing.target_version}'.`,
        );
      }

      const physicalRecord = this.getPhysicalCollectionRow(activePhysicalCollection);
      if (!physicalRecord) {
        throw new Error(`Physical collection record not found: ${activePhysicalCollection}`);
      }

      if (
        physicalRecord.tenant_id !== existing.tenant_id
        || physicalRecord.collection_id !== existing.collection_id
        || physicalRecord.version !== existing.target_version
      ) {
        throw new Error(`Physical collection ${activePhysicalCollection} does not match job ${jobId} target.`);
      }

      if (physicalRecord.status !== "building") {
        throw new Error(
          `Physical collection ${activePhysicalCollection} is in status '${physicalRecord.status}', cannot be activated.`,
        );
      }

      const now = new Date().toISOString();
      const activatedResult = this.db.prepare(`
        UPDATE physical_collections
        SET
          status = 'active',
          activated_at = @now,
          indexed_file_count = @indexedFileCount,
          document_count = @documentCount,
          chunk_count = @chunkCount,
          cleanup_error = NULL
        WHERE name = @newName
          AND tenant_id = @tenantId
          AND collection_id = @collectionId
          AND version = @version
          AND status = 'building'
      `).run({
        newName: activePhysicalCollection,
        tenantId: existing.tenant_id,
        collectionId: existing.collection_id,
        version: existing.target_version,
        now,
        indexedFileCount: result.indexedFileCount ?? existing.indexed_file_count,
        documentCount: result.documentCount ?? existing.document_count,
        chunkCount: result.chunkCount ?? existing.chunk_count,
      });

      if (activatedResult.changes !== 1) {
        throw new Error(`Physical collection ${activePhysicalCollection} could not be activated for job ${jobId}.`);
      }

      if (
        collection.active_physical_collection
        && collection.active_physical_collection !== activePhysicalCollection
      ) {
        const deleteAfter = new Date(Date.now() + result.retentionMs).toISOString();
        const retiredResult = this.db.prepare(`
          UPDATE physical_collections
          SET status = 'delete_pending', retired_at = @now, delete_after = @deleteAfter
          WHERE name = @oldName
            AND tenant_id = @tenantId
            AND collection_id = @collectionId
            AND status = 'active'
        `).run({
          oldName: collection.active_physical_collection,
          tenantId: existing.tenant_id,
          collectionId: existing.collection_id,
          now,
          deleteAfter,
        });

        if (retiredResult.changes !== 1) {
          throw new Error(
            `Previous active physical collection ${collection.active_physical_collection} could not be retired for cleanup.`,
          );
        }
      }

      this.db.prepare(`
        UPDATE collections
        SET
          status = 'ready',
          active_physical_collection = @activePhysicalCollection,
          active_version = @activeVersion,
          active_embedding_provider = @activeEmbeddingProvider,
          active_embedding_model = @activeEmbeddingModel,
          active_embedding_service_id = @activeEmbeddingServiceId,
          indexed_file_count = @indexedFileCount,
          document_count = @documentCount,
          chunk_count = @chunkCount,
          last_indexed_at = @lastIndexedAt,
          indexed_snapshot_json = @indexedSnapshotJson,
          documents_changed = 0,
          updated_at = @updatedAt
        WHERE tenant_id = @tenantId AND id = @collectionId AND status != 'archived'
      `).run({
        tenantId: existing.tenant_id,
        collectionId: existing.collection_id,
        activePhysicalCollection,
        activeVersion,
        // The active embedding is what this job built with, not what the collection wants now.
        activeEmbeddingProvider: existing.target_embedding_provider,
        activeEmbeddingModel: existing.target_embedding_model,
        activeEmbeddingServiceId: existing.target_embedding_service_id ?? null,
        indexedFileCount: result.indexedFileCount ?? existing.indexed_file_count,
        documentCount: result.documentCount ?? existing.document_count,
        chunkCount: result.chunkCount ?? existing.chunk_count,
        lastIndexedAt: now,
        indexedSnapshotJson: JSON.stringify({
          ...buildCollectionIndexSnapshot({
            // The settings the build used (when given), not the collection's now: it may have been edited meanwhile.
            distanceMetric: result.indexSettings?.distanceMetric ?? collection.distance_metric,
            chunkSize: result.indexSettings?.chunkSize ?? collection.chunk_size,
            chunkOverlap: result.indexSettings?.chunkOverlap ?? collection.chunk_overlap,
            // Same source as the active embedding above, so the snapshot matches the index that was built.
            embeddingProvider: existing.target_embedding_provider,
            embeddingModel: existing.target_embedding_model,
            embeddingServiceId: existing.target_embedding_service_id,
            sourceFolder: collection.source_folder,
            ocr: result.indexSettings?.ocr ?? (collection.ocr === 1),
            ocrLanguages: result.indexSettings?.ocrLanguages ?? parseOcrLanguagesJson(collection.ocr_languages),
            jsonMapping: result.indexSettings?.jsonMapping ?? parseJsonMappingJson(collection.json_mapping),
            // The database the build wrote to (its adapter's type); a build that reports none is in this server's.
            vectorStore: result.indexSettings?.vectorStore ?? this.vectorStore,
          }),
          ...(result.indexSettings ? { formatVersion: result.indexSettings.formatVersion } : {}),
          ...(result.indexSettings?.formatFingerprint ? { formatFingerprint: result.indexSettings.formatFingerprint } : {}),
          ...(result.indexSettings && result.indexSettings.embeddingEndpoint !== undefined
            ? { embeddingEndpoint: result.indexSettings.embeddingEndpoint }
            : {}),
        }),
        updatedAt: now,
      });

      this.db.prepare(`
        UPDATE index_jobs
        SET
          status = 'succeeded',
          finished_at = @finishedAt,
          error = NULL,
          indexed_file_count = @indexedFileCount,
          document_count = @documentCount,
          chunk_count = @chunkCount,
          updated_at = @updatedAt
        WHERE id = @id AND status = 'running'
      `).run({
        id: jobId,
        finishedAt: now,
        indexedFileCount: result.indexedFileCount ?? existing.indexed_file_count,
        documentCount: result.documentCount ?? existing.document_count,
        chunkCount: result.chunkCount ?? existing.chunk_count,
        updatedAt: now,
      });

      this.insertJobEvent({
        ...existing,
        status: "succeeded",
        finished_at: now,
        updated_at: now,
        indexed_file_count: result.indexedFileCount ?? existing.indexed_file_count,
        document_count: result.documentCount ?? existing.document_count,
        chunk_count: result.chunkCount ?? existing.chunk_count,
      }, {
        status: "succeeded",
        stage: "succeeded",
        code: "JOB_SUCCEEDED",
        message: "Job completed successfully.",
        details: {
          activePhysicalCollection,
          activeVersion,
          indexedFileCount: result.indexedFileCount ?? existing.indexed_file_count ?? undefined,
          documentCount: result.documentCount ?? existing.document_count ?? undefined,
          chunkCount: result.chunkCount ?? existing.chunk_count ?? undefined,
        },
        progress: {
          phase: 6,
          phaseCount: 6,
          itemsCompleted: result.chunkCount ?? existing.chunk_count ?? undefined,
          itemsTotal: result.chunkCount ?? existing.chunk_count ?? undefined,
          unit: "chunks",
        },
        createdAt: now,
      });

      const updated = this.getJobRow(jobId);
      if (!updated) {
        throw new Error(`Completed job ${jobId} could not be loaded.`);
      }

      return mapIndexJobRow(updated);
    });

    return transaction();
  }

  async failIndexJob(jobId: string, error: string): Promise<IndexJob> {
    const transaction = this.db.transaction(() => {
      const existing = this.getJobRow(jobId);
      if (!existing) {
        throw new Error(`Index job not found: ${jobId}`);
      }

      if (existing.status !== "queued" && existing.status !== "running") {
        throw new Error(`Job ${jobId} is in status '${existing.status}', cannot be failed.`);
      }

      const now = new Date().toISOString();
      this.db.prepare(`
        UPDATE index_jobs
        SET status = 'failed', finished_at = @finishedAt, error = @error, updated_at = @updatedAt
        WHERE id = @id AND status IN ('queued', 'running')
      `).run({
        id: jobId,
        finishedAt: now,
        error,
        updatedAt: now,
      });

      this.insertJobEvent({
        ...existing,
        status: "failed",
        finished_at: now,
        updated_at: now,
        error,
      }, {
        status: "failed",
        stage: "failed",
        code: "JOB_FAILED",
        level: "error",
        message: error,
        details: {
          targetPhysicalCollection: existing.target_physical_collection,
          targetVersion: existing.target_version,
        },
        progress: {
          phase: 6,
          phaseCount: 6,
        },
        createdAt: now,
      });

      this.markTargetBuildFailed(existing, error, now);

      const collection = this.getCollectionRow(existing.tenant_id, existing.collection_id);
      if (collection && collection.status !== "archived") {
        this.db.prepare(`
          UPDATE collections
          SET status = @status, updated_at = @updatedAt
          WHERE tenant_id = @tenantId AND id = @collectionId
        `).run({
          status: collection.active_physical_collection ? "ready" : "failed",
          tenantId: existing.tenant_id,
          collectionId: existing.collection_id,
          updatedAt: now,
        });
      }

      const updated = this.getJobRow(jobId);
      if (!updated) {
        throw new Error(`Failed job ${jobId} could not be loaded.`);
      }

      return mapIndexJobRow(updated);
    });

    return transaction();
  }

  async recordIndexJobHeartbeat(jobId: string): Promise<void> {
    // Not updated_at: job lists are ordered and paged by it.
    this.db.prepare(`
      UPDATE index_jobs SET heartbeat_at = ? WHERE id = ? AND status IN ('queued', 'running')
    `).run(new Date().toISOString(), jobId);
  }

  async listQueuedJobIds(options: { staleBefore?: string } = {}): Promise<string[]> {
    const rows = options.staleBefore
      ? this.db.prepare(`
        SELECT id FROM index_jobs
        WHERE status = 'queued' AND COALESCE(heartbeat_at, updated_at) < ?
        ORDER BY created_at ASC, rowid ASC
      `).all(options.staleBefore) as Array<{ id: string }>
      : this.db.prepare(`
        SELECT id FROM index_jobs WHERE status = 'queued' ORDER BY created_at ASC, rowid ASC
      `).all() as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  async deleteOperationalLogsBefore(before: string): Promise<number> {
    return this.db.prepare("DELETE FROM operational_logs WHERE timestamp < ?").run(before).changes;
  }

  async failStaleJobs(staleThresholdMs: number): Promise<number> {
    const thresholdDate = new Date(Date.now() - staleThresholdMs).toISOString();
    const now = new Date().toISOString();

    const transaction = this.db.transaction(() => {
      // Only running jobs: a queued job has not started, and the job runner resumes it (listQueuedJobIds).
      const staleJobs = this.db.prepare(`
        SELECT * FROM index_jobs
        WHERE status = 'running' AND COALESCE(heartbeat_at, updated_at) < ?
      `).all(thresholdDate) as IndexJobRow[];

      if (staleJobs.length === 0) {
        return 0;
      }

      for (const job of staleJobs) {
        this.db.prepare(`
          UPDATE index_jobs
          SET status = 'failed', error = @error, updated_at = @updatedAt, finished_at = @finishedAt
          WHERE id = @id AND status = 'running'
        `).run({
          id: job.id,
          error: STALE_JOB_ERROR,
          updatedAt: now,
          finishedAt: now,
        });

        this.insertJobEvent({
          ...job,
          status: "failed",
          finished_at: now,
          updated_at: now,
          error: STALE_JOB_ERROR,
        }, {
          status: "failed",
          stage: "failed",
          code: "JOB_FAILED",
          level: "error",
          message: STALE_JOB_ERROR,
          details: {
            targetPhysicalCollection: job.target_physical_collection,
            targetVersion: job.target_version,
          },
          progress: {
            phase: 6,
            phaseCount: 6,
          },
          createdAt: now,
        });

        this.markTargetBuildFailed(job, STALE_JOB_ERROR, now);

        const collection = this.getCollectionRow(job.tenant_id, job.collection_id);
        if (collection && collection.status !== "archived") {
          this.db.prepare(`
            UPDATE collections
            SET status = ?, updated_at = ?
            WHERE tenant_id = ? AND id = ? AND status = 'indexing'
          `).run(
            collection.active_physical_collection ? "ready" : "failed",
            now,
            job.tenant_id,
            job.collection_id,
          );
        }
      }

      return staleJobs.length;
    });

    return transaction();
  }

  /**
   * The index a job was building never became active (the job failed, was cancelled or went silent): its record
   * becomes `failed_build` with the reason, and is due for one cleanup pass from now on. The build removes its
   * half-built index itself, but only best effort: not when its vector store cannot be reached at that moment or the
   * process died. Deleting a missing index is not an error, so the pass is harmless when nothing was left.
   */
  private markTargetBuildFailed(job: IndexJobRow, error: string, now: string): void {
    this.db.prepare(`
      UPDATE physical_collections
      SET status = 'failed_build', cleanup_error = @error, delete_after = @now
      WHERE name = @name
        AND tenant_id = @tenantId
        AND collection_id = @collectionId
        AND version = @version
        AND status = 'building'
    `).run({
      name: job.target_physical_collection,
      tenantId: job.tenant_id,
      collectionId: job.collection_id,
      version: job.target_version,
      error,
      now,
    });
  }

  async getPhysicalCollection(name: string): Promise<PhysicalCollectionRecord | null> {
    const row = this.getPhysicalCollectionRow(name);
    return row ? mapPhysicalCollectionRow(row) : null;
  }

  async createPhysicalCollectionRecord(input: {
    name: string;
    tenantId: string;
    collectionId: string;
    version: string;
    storeConfiguration: Record<string, unknown>;
    vectorStore?: string;
  }): Promise<PhysicalCollectionRecord> {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO physical_collections (
        name, tenant_id, collection_id, version, status, chroma_configuration_json, created_at, vector_store
      ) VALUES (
        @name, @tenantId, @collectionId, @version, 'building', @storeConfigurationJson, @now, @vectorStore
      )
    `).run({
      name: input.name,
      tenantId: input.tenantId,
      collectionId: input.collectionId,
      version: input.version,
      storeConfigurationJson: JSON.stringify(input.storeConfiguration),
      now,
      // Every index is built in the server's own database.
      vectorStore: input.vectorStore ?? this.vectorStore,
    });

    const row = this.db.prepare("SELECT * FROM physical_collections WHERE name = ?").get(input.name) as PhysicalCollectionRow;
    return mapPhysicalCollectionRow(row);
  }

  async markPhysicalCollectionDeleted(name: string): Promise<void> {
    // A failed build had its one pass: it stays `failed_build` with the job's error and is never due again.
    const failedBuild = this.db.prepare(`
      UPDATE physical_collections
      SET delete_after = NULL
      WHERE name = @name AND status = 'failed_build' AND delete_after IS NOT NULL
    `).run({ name });
    if (failedBuild.changes === 1) {
      return;
    }

    const result = this.db.prepare(`
      UPDATE physical_collections
      SET status = 'deleted', deleted_at = @now, cleanup_error = NULL
      WHERE name = @name AND status IN ('delete_pending', 'cleanup_failed')
    `).run({ name, now: new Date().toISOString() });

    if (result.changes !== 1) {
      throw new Error(`Physical collection ${name} is not pending cleanup.`);
    }
  }

  async markPhysicalCollectionCleanupFailed(name: string, error: string, retryAfter?: string): Promise<void> {
    // A failed build keeps its status and the job's error (not the cleanup's); only the next attempt moves.
    const result = this.db.prepare(`
      UPDATE physical_collections
      SET status = CASE WHEN status = 'failed_build' THEN status ELSE 'cleanup_failed' END,
          cleanup_error = CASE WHEN status = 'failed_build' THEN cleanup_error ELSE @error END,
          delete_after = COALESCE(@retryAfter, delete_after)
      WHERE name = @name
        AND (status IN ('delete_pending', 'cleanup_failed') OR (status = 'failed_build' AND delete_after IS NOT NULL))
    `).run({ name, error, retryAfter: retryAfter ?? null });

    if (result.changes !== 1) {
      throw new Error(`Physical collection ${name} is not pending cleanup retry.`);
    }
  }

  async listDuePhysicalCollectionsForCleanup(nowIso: string, limit: number) {
    const rows = this.db.prepare(`
      SELECT * FROM physical_collections
      WHERE status IN ('delete_pending', 'cleanup_failed', 'failed_build')
        AND delete_after IS NOT NULL
        AND delete_after <= ?
      ORDER BY delete_after ASC, created_at ASC
      LIMIT ?
    `).all(nowIso, limit) as PhysicalCollectionRow[];

    return rows.map(mapPhysicalCollectionRow);
  }

  async listPhysicalCollectionNamesInStore(vectorStore: string): Promise<string[]> {
    // Every record but a finished deletion: an active index, a retired one waiting for its drop, a failed build.
    const rows = this.db.prepare(`
      SELECT name FROM physical_collections
      WHERE vector_store = ? AND status != 'deleted'
    `).all(vectorStore) as Array<{ name: string }>;
    return rows.map((row) => row.name);
  }

  async listPhysicalCollectionNamesOfUnknownStore(): Promise<string[]> {
    // Versions recorded before physical_collections.vector_store that were not a collection's active index then.
    const rows = this.db.prepare(`
      SELECT name FROM physical_collections
      WHERE vector_store IS NULL AND status != 'deleted'
    `).all() as Array<{ name: string }>;
    return rows.map((row) => row.name);
  }

  async countCollectionsInStore(vectorStore: string): Promise<number> {
    // Server-wide, like the rest of /ready's operations summary: collections whose active index is in this database.
    const row = this.db.prepare(`
      SELECT COUNT(*) AS count FROM collections c
      JOIN physical_collections p ON p.name = c.active_physical_collection
      WHERE p.vector_store = ? AND c.status != 'archived'
    `).get(vectorStore) as { count: number };
    return row.count;
  }

  async listLivePhysicalCollectionNames(): Promise<string[]> {
    const rows = this.db.prepare(`
      SELECT name FROM physical_collections
      WHERE status NOT IN ('deleted', 'failed_build')
    `).all() as Array<{ name: string }>;
    return rows.map((row) => row.name);
  }

  async deleteCollection(context: RequestContext, collectionId: string): Promise<string[]> {
    const transaction = this.db.transaction(() => {
      const collection = this.getCollectionRow(context.tenantId, collectionId);
      if (!collection) {
        throw new Error(`Collection not found: ${collectionId}`);
      }

      const now = new Date().toISOString();

      // Find active jobs to return for aborting in memory
      const activeJobs = this.db.prepare(`
        SELECT * FROM index_jobs
        WHERE collection_id = ? AND status IN ('queued', 'running')
      `).all(collectionId) as IndexJobRow[];
      const activeJobIds = activeJobs.map((job) => job.id);

      // Cancel active jobs
      this.db.prepare(`
        UPDATE index_jobs
        SET status = 'cancelled', finished_at = @now, updated_at = @now
        WHERE collection_id = @collectionId AND status IN ('queued', 'running')
      `).run({ now, collectionId });

      for (const job of activeJobs) {
        this.insertJobEvent({
          ...job,
          status: "cancelled",
          finished_at: now,
          updated_at: now,
        }, {
          status: "cancelled",
          stage: "cancelled",
          code: "JOB_CANCELLED",
          message: "Job was cancelled because the collection was deleted.",
          details: {
            collectionDeleted: true,
          },
          progress: {
            phase: 6,
            phaseCount: 6,
          },
          createdAt: now,
        });
      }

      // Mark all physical collections for cleanup
      this.db.prepare(`
        UPDATE physical_collections
        SET status = 'delete_pending', delete_after = @now
        WHERE collection_id = @collectionId AND status != 'deleted'
      `).run({ now, collectionId });

      // Its access keys stop working at once (the collection row stays, archived, so nothing cascades).
      this.db.prepare("DELETE FROM access_keys WHERE tenant_id = ? AND collection_id = ?").run(context.tenantId, collectionId);
      // What it knew about the OCR of its documents goes with it: no file of an archived collection is listed.
      this.db.prepare("DELETE FROM collection_documents WHERE collection_id = ?").run(collectionId);
      this.db.prepare("DELETE FROM collection_hidden_documents WHERE collection_id = ?").run(collectionId);
      // Its evaluation questions and runs go with it too — they mean nothing without the collection.
      this.db.prepare("DELETE FROM collection_eval_questions WHERE collection_id = ?").run(collectionId);
      this.db.prepare("DELETE FROM collection_eval_runs WHERE collection_id = ?").run(collectionId);

      // Soft delete the collection
      this.db.prepare(`
        UPDATE collections
        SET status = 'archived', updated_at = @now
        WHERE tenant_id = @tenantId AND id = @collectionId
      `).run({ tenantId: context.tenantId, collectionId, now });

      return activeJobIds;
    });

    return transaction();
  }

  async collectionExists(collectionId: string): Promise<boolean> {
    const row = this.db.prepare("SELECT id FROM collections WHERE id = ? AND status != 'archived'").get(collectionId);
    return !!row;
  }

  close(): void {
    this.db.close();
  }

  private insertJobEvent(job: IndexJobRow | IndexJob, input: CreateIndexJobEventInput): IndexJobEventRow {
    const createdAt = input.createdAt ?? new Date().toISOString();
    const jobId = job.id;
    const tenantId = "tenant_id" in job ? job.tenant_id : job.tenantId;
    const collectionId = "collection_id" in job ? job.collection_id : job.collectionId;
    const nextSequenceRow = this.db.prepare(`
      SELECT COALESCE(MAX(sequence), 0) AS max_sequence
      FROM index_job_events
      WHERE job_id = ?
    `).get(jobId) as { max_sequence: number | null };
    const sequence = (nextSequenceRow.max_sequence ?? 0) + 1;
    const id = `${jobId}:evt:${sequence}`;

    this.db.prepare(`
      INSERT INTO index_job_events (
        id,
        job_id,
        tenant_id,
        collection_id,
        sequence,
        status,
        stage,
        code,
        level,
        message,
        details_json,
        progress_json,
        created_at
      ) VALUES (
        @id,
        @jobId,
        @tenantId,
        @collectionId,
        @sequence,
        @status,
        @stage,
        @code,
        @level,
        @message,
        @detailsJson,
        @progressJson,
        @createdAt
      )
    `).run({
      id,
      jobId,
      tenantId,
      collectionId,
      sequence,
      status: input.status,
      stage: input.stage,
      code: input.code,
      level: input.level ?? "info",
      message: input.message,
      detailsJson: input.details ? JSON.stringify(input.details) : null,
      progressJson: input.progress ? JSON.stringify(input.progress) : null,
      createdAt,
    });

    const row = this.db.prepare("SELECT * FROM index_job_events WHERE id = ?").get(id) as IndexJobEventRow | undefined;
    if (!row) {
      throw new Error(`Job event ${id} could not be loaded.`);
    }

    return row;
  }

  private createUniqueCollectionId(displayName: string): string {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const id = generateCollectionId(displayName);
      const existing = this.db.prepare("SELECT id FROM collections WHERE id = ?").get(id);

      if (!existing) {
        return id;
      }
    }

    throw new Error("Could not generate a unique collection id.");
  }

  private createUniqueVersionString(tenantId: string, collectionId: string, startedAt: Date): string {
    const candidateDate = new Date(startedAt.getTime());

    for (let attempt = 0; attempt < 5000; attempt += 1) {
      const version = createVersionString(candidateDate.toISOString());
      const existingJob = this.db.prepare(`
        SELECT 1 FROM index_jobs
        WHERE tenant_id = ? AND collection_id = ? AND target_version = ?
        LIMIT 1
      `).get(tenantId, collectionId, version);
      const existingPhysicalCollection = this.db.prepare(`
        SELECT 1 FROM physical_collections
        WHERE tenant_id = ? AND collection_id = ? AND version = ?
        LIMIT 1
      `).get(tenantId, collectionId, version);

      if (!existingJob && !existingPhysicalCollection) {
        return version;
      }

      candidateDate.setTime(candidateDate.getTime() + 1);
    }

    throw new Error(`Could not generate a unique collection version for ${collectionId}.`);
  }

  private getCollectionRow(tenantId: string, collectionId: string): CollectionRow | null {
    const row = this.db
      .prepare("SELECT * FROM collections WHERE tenant_id = ? AND id = ?")
      .get(tenantId, collectionId) as CollectionRow | undefined;

    return row ?? null;
  }

  private getJobRow(jobId: string): IndexJobRow | null {
    const row = this.db
      .prepare("SELECT * FROM index_jobs WHERE id = ?")
      .get(jobId) as IndexJobRow | undefined;

    return row ?? null;
  }

  private getPhysicalCollectionRow(name: string): PhysicalCollectionRow | null {
    const row = this.db
      .prepare("SELECT * FROM physical_collections WHERE name = ?")
      .get(name) as PhysicalCollectionRow | undefined;

    return row ?? null;
  }

}

/** An openai-compatible collection always names its embedding service. */
function assertEmbeddingServiceChosen(provider: EmbeddingProvider, serviceId: string | null | undefined): void {
  if (provider === "openai-compatible" && !serviceId) {
    throw new Error("An openai-compatible collection needs an embeddingServiceId (the id of an embedding service).");
  }
}

function addPatch(
  key: string,
  column: string,
  value: unknown,
  updates: string[],
  values: Record<string, unknown>,
): void {
  if (value === undefined) {
    return;
  }

  updates.push(`${column} = @${key}`);
  values[key] = value;
}

function addNullablePatch(
  key: string,
  column: string,
  value: unknown,
  updates: string[],
  values: Record<string, unknown>,
): void {
  if (value === undefined) {
    return;
  }

  updates.push(`${column} = @${key}`);
  values[key] = value ?? null;
}

type LocalModelRow = {
  id: string;
  kind: LocalModelRecord["kind"];
  dtype: LocalModelRecord["dtype"];
  pooling: LocalModelRecord["pooling"];
  query_prefix: string;
  document_prefix: string;
  dimensions: number | null;
  max_length: number | null;
  files: string;
  size_mb: number;
  license: string | null;
  state: LocalModelState;
  error: string | null;
  suggestions_from: string | null;
  test_hit_at_1: number | null;
  note: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
};

function mapLocalModelRow(row: LocalModelRow): LocalModelRecord {
  let files: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.files);
    if (Array.isArray(parsed)) files = parsed.filter((item): item is string => typeof item === "string");
  } catch {
    files = [];
  }
  return {
    id: row.id,
    kind: row.kind,
    dtype: row.dtype,
    pooling: row.pooling,
    queryPrefix: row.query_prefix,
    documentPrefix: row.document_prefix,
    dimensions: row.dimensions,
    maxLength: row.max_length,
    files,
    sizeMb: row.size_mb,
    license: row.license,
    state: row.state,
    error: row.error,
    suggestionsFrom: row.suggestions_from,
    testHitAt1: row.test_hit_at_1,
    note: row.note,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseOcrLanguagesJson(json: string | null): string[] {
  if (!json) return [...LEGACY_OCR_LANGUAGES];
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? storedOcrLanguages(parsed.filter((language): language is string => typeof language === "string")) : [...LEGACY_OCR_LANGUAGES];
  } catch {
    return [...LEGACY_OCR_LANGUAGES];
  }
}

function mapCollectionRow(row: CollectionRow, vectorStore: string, previousVectorStore: string | null = null): RagCollection {
  const activeSnapshot = parseCollectionIndexSnapshotJson(row.indexed_snapshot_json);
  const collection: RagCollection = {
    id: row.id,
    tenantId: row.tenant_id,
    displayName: row.display_name,
    description: row.description ?? undefined,
    systemPrompt: row.system_prompt ?? undefined,
    sourceFolder: row.source_folder ?? null,
    rerankModel: row.rerank_model ?? undefined,
    rerankServiceId: row.rerank_service_id ?? undefined,
    rerankCandidates: row.rerank_candidates ?? undefined,
    rerankMinScore: row.rerank_min_score ?? undefined,
    hybridSearch: row.hybrid_search === 1,
    keywordWeight: row.keyword_weight ?? null,
    neighbourPassages: row.neighbour_passages === 1,
    neighbourWindow: row.neighbour_window ?? null,
    mmr: row.mmr === 1,
    mmrLambda: row.mmr_lambda ?? null,
    ocr: row.ocr === 1,
    ocrLanguages: parseOcrLanguagesJson(row.ocr_languages),
    jsonMapping: parseJsonMappingJson(row.json_mapping),
    status: row.status,
    activePhysicalCollection: row.active_physical_collection ?? undefined,
    activeVersion: row.active_version ?? undefined,
    embeddingProvider: row.embedding_provider,
    embeddingModel: row.embedding_model,
    distanceMetric: row.distance_metric,
    storeConfiguration: JSON.parse(row.chroma_collection_configuration_json) as Record<string, unknown>,
    chunkSize: row.chunk_size,
    chunkOverlap: row.chunk_overlap,
    retrievalK: row.retrieval_k,
    retrievalDistanceThreshold: row.retrieval_distance_threshold,
    activeEmbeddingProvider: row.active_embedding_provider ?? undefined,
    activeEmbeddingModel: row.active_embedding_model ?? undefined,
    embeddingServiceId: row.embedding_service_id ?? undefined,
    activeEmbeddingServiceId: row.active_embedding_service_id ?? undefined,
    indexedFileCount: row.indexed_file_count ?? undefined,
    documentCount: row.document_count ?? undefined,
    chunkCount: row.chunk_count ?? undefined,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastIndexedAt: row.last_indexed_at ?? undefined,
    documentsChanged: row.documents_changed === 1,
  };

  return {
    ...collection,
    indexState: buildCollectionIndexState({ ...collection, vectorStore }, activeSnapshot, undefined, previousVectorStore),
  };
}

function parseCollectionIndexSnapshotJson(value: string | null): ReturnType<typeof parseCollectionIndexSnapshot> {
  if (!value) return null;
  try {
    return parseCollectionIndexSnapshot(JSON.parse(value));
  } catch {
    return null;
  }
}

function mapAccessKeyRow(row: AccessKeyRow): AccessKey {
  let allowedOrigins: string[] = [];
  try {
    const parsed = JSON.parse(row.allowed_origins) as unknown;
    if (Array.isArray(parsed)) allowedOrigins = parsed.filter((origin): origin is string => typeof origin === "string");
  } catch {
    // A damaged list allows no website (the safe side).
  }
  return {
    id: row.id,
    tenantId: row.tenant_id,
    collectionId: row.collection_id,
    name: row.name,
    key: row.key,
    allowedOrigins,
    maxRequestsPerMinute: row.max_requests_per_minute,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at,
  };
}

function mapServiceConnectionRow(row: ServiceConnectionRow): ServiceConnection {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    displayName: row.display_name,
    baseUrl: row.base_url,
    apiKey: row.api_key ?? undefined,
    maxParallelRequests: row.max_parallel_requests,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapAdminUserRow(row: AdminUserRow): AdminUser {
  return {
    username: row.username,
    passwordHash: row.password_hash,
    role: row.role as AdminRole,
    tenantId: row.tenant_id,
    credentialEpoch: row.credential_epoch,
    createdAt: row.created_at,
    createdBy: row.created_by,
    updatedAt: row.updated_at,
  };
}

function mapChatSystemPromptRow(row: ChatSystemPromptRow): ChatSystemPrompt {
  return {
    tenantId: row.tenant_id,
    prompt: row.prompt,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

function mapChatSettingsRow(row: ChatSettingsRow): ChatSettings {
  return {
    tenantId: row.tenant_id,
    serviceId: row.service_id,
    model: row.model,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

function parseJobChanges(json: string | null | undefined): IndexJobChanges | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as IndexJobChanges) : null;
  } catch {
    return null;
  }
}

function mapIndexJobRow(row: IndexJobRow): IndexJob {
  return {
    id: row.id,
    collectionId: row.collection_id,
    tenantId: row.tenant_id,
    status: row.status,
    targetPhysicalCollection: row.target_physical_collection,
    targetVersion: row.target_version,
    targetEmbeddingProvider: row.target_embedding_provider,
    targetEmbeddingModel: row.target_embedding_model,
    targetEmbeddingServiceId: row.target_embedding_service_id ?? undefined,
    targetStoreConfiguration: JSON.parse(row.target_chroma_configuration_json) as Record<string, unknown>,
    startedAt: row.started_at ?? undefined,
    finishedAt: row.finished_at ?? undefined,
    error: row.error ?? undefined,
    indexedFileCount: row.indexed_file_count ?? undefined,
    documentCount: row.document_count ?? undefined,
    chunkCount: row.chunk_count ?? undefined,
    requestedMode: row.requested_mode ?? "auto",
    mode: row.index_mode ?? null,
    fullReason: row.full_reason ?? null,
    reusedFileCount: row.reused_file_count ?? null,
    reusedChunkCount: row.reused_chunk_count ?? null,
    requestedBy: row.requested_by ?? null,
    changes: parseJobChanges(row.changes_json),
    lockToken: row.lock_token,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapIndexJobSummaryRow(row: IndexJobSummaryRow): IndexJobListItem {
  return {
    job: mapIndexJobRow(row),
    collection: row.collection_snapshot_id
      ? {
          id: row.collection_snapshot_id,
          displayName: row.collection_snapshot_display_name ?? "",
          status: row.collection_snapshot_status ?? "creating",
        }
      : null,
  };
}

function mapIndexJobEventRow(row: IndexJobEventRow): IndexJobEvent {
  return {
    id: row.id,
    jobId: row.job_id,
    tenantId: row.tenant_id,
    collectionId: row.collection_id,
    sequence: row.sequence,
    status: row.status,
    stage: row.stage,
    code: row.code,
    level: row.level,
    message: row.message,
    details: parseJsonRecord(row.details_json) ?? undefined,
    progress: parseJobEventProgress(row.progress_json) ?? undefined,
    createdAt: row.created_at,
  };
}

function mapPhysicalCollectionRow(row: PhysicalCollectionRow): PhysicalCollectionRecord {
  return {
    name: row.name,
    tenantId: row.tenant_id,
    collectionId: row.collection_id,
    version: row.version,
    status: row.status,
    storeConfiguration: JSON.parse(row.chroma_configuration_json) as Record<string, unknown>,
    indexedFileCount: row.indexed_file_count ?? undefined,
    documentCount: row.document_count ?? undefined,
    chunkCount: row.chunk_count ?? undefined,
    createdAt: row.created_at,
    activatedAt: row.activated_at ?? undefined,
    retiredAt: row.retired_at ?? undefined,
    deleteAfter: row.delete_after ?? undefined,
    deletedAt: row.deleted_at ?? undefined,
    cleanupError: row.cleanup_error ?? undefined,
    vectorStore: row.vector_store ?? undefined,
  };
}

function mapOperationalLogRow(row: OperationalLogRow): AuditLogRecord {
  const details = parseJsonRecord(row.details_json) ?? undefined;
  return {
    timestamp: row.timestamp,
    collectionId: row.collection_id ?? undefined,
    operation: row.operation,
    status: row.status as AuditLogRecord["status"],
    requestId: row.request_id ?? undefined,
    userId: row.user_id ?? undefined,
    jobId: row.job_id ?? undefined,
    physicalCollection: row.physical_collection ?? undefined,
    errorCode: row.error_code ?? undefined,
    message: row.message ?? undefined,
    details,
    latencyMs: row.latency_ms ?? undefined,
    accessKeyId: row.access_key_id ?? undefined,
    clientIp: row.client_ip ?? undefined,
    // Read from the row's own details on every answer, never stored: the same rule the `channel` filter runs in SQL.
    channel: auditChannelOf(details) ?? undefined,
  };
}

/** Adds `column IN (...)` for the non-empty, distinct values (none: no filter). */
function addInFilter(
  where: string[],
  params: Record<string, unknown>,
  column: string,
  prefix: string,
  values: readonly string[] | undefined,
): void {
  const distinct = [...new Set((values ?? []).filter((value) => value.trim() !== ""))];
  if (distinct.length === 0) return;
  where.push(`${column} IN (${distinct.map((_, index) => `@${prefix}${index}`).join(", ")})`);
  distinct.forEach((value, index) => {
    params[`${prefix}${index}`] = value;
  });
}

function createVersionString(isoDate: string): string {
  // Add ms to prevent same-second physical collection name collisions
  return isoDate
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, (match) => `_${match.slice(1)}`)
    .toLowerCase();
}

function clampInteger(value: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value)) {
    return minimum;
  }

  const rounded = Math.trunc(value);
  return Math.min(maximum, Math.max(minimum, rounded));
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function parseJsonRecord(value: string | null): Record<string, unknown> | null {
  if (!value) return null;

  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseJobEventProgress(value: string | null): IndexJobEventProgress | null {
  if (!value) return null;

  try {
    const parsed = JSON.parse(value) as Partial<IndexJobEventProgress>;
    if (
      typeof parsed !== "object"
      || parsed === null
      || typeof parsed.phase !== "number"
      || typeof parsed.phaseCount !== "number"
    ) {
      return null;
    }

    return {
      phase: parsed.phase,
      phaseCount: parsed.phaseCount,
      itemsCompleted: typeof parsed.itemsCompleted === "number" ? parsed.itemsCompleted : undefined,
      itemsTotal: typeof parsed.itemsTotal === "number" ? parsed.itemsTotal : undefined,
      unit: parsed.unit,
    };
  } catch {
    return null;
  }
}

function encodeJobCursor(row: IndexJobSummaryRow): string {
  return Buffer.from(JSON.stringify({
    updatedAt: row.updated_at,
    id: row.id,
  }), "utf8").toString("base64url");
}

function encodeOperationalLogCursor(row: OperationalLogRow): string {
  return Buffer.from(JSON.stringify({
    id: row.id,
  }), "utf8").toString("base64url");
}

function decodeJobCursor(cursor: string): { updatedAt: string; id: string } {
  try {
    const decoded = Buffer.from(cursor, "base64url").toString("utf8");
    const parsed = JSON.parse(decoded) as Record<string, unknown>;
    if (typeof parsed.updatedAt !== "string" || typeof parsed.id !== "string" || !parsed.updatedAt || !parsed.id) {
      throw new Error("Invalid job cursor.");
    }

    return {
      updatedAt: parsed.updatedAt,
      id: parsed.id,
    };
  } catch {
    throw new Error("Invalid job cursor.");
  }
}

function decodeOperationalLogCursor(cursor: string): { id: number } {
  try {
    const decoded = Buffer.from(cursor, "base64url").toString("utf8");
    const parsed = JSON.parse(decoded) as Record<string, unknown>;
    if (typeof parsed.id !== "number" || !Number.isFinite(parsed.id) || parsed.id <= 0) {
      throw new Error("Invalid audit log cursor.");
    }

    return {
      id: parsed.id,
    };
  } catch {
    throw new Error("Invalid audit log cursor.");
  }
}

function normalizeChromaCollectionConfiguration(
  distanceMetric: DistanceMetric,
  chromaConfiguration?: Record<string, unknown>,
): Record<string, unknown> {
  const normalized = isRecord(chromaConfiguration) ? { ...chromaConfiguration } : {};
  const existingHnsw = isRecord(normalized.hnsw) ? normalized.hnsw : {};

  return {
    ...normalized,
    hnsw: {
      ...existingHnsw,
      space: distanceMetric,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}



