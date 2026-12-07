import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import express from "express";
import type { Request, Response, NextFunction } from "express";
import multer from "multer";
import { z } from "zod";
import type { AppDependencies } from "../app.js";
import { HttpError } from "./errors.js";
import { DISTANCE_METRICS, config, type ResolvedConfig } from "../config.js";
import { isServerSettingsStore } from "../settings.js";
import { createInstallationService } from "../installations/service.js";
import { createInstallationListing } from "./installationListing.js";
import { registerInstallationRoutes } from "./installationRoutes.js";
import { registerSettingsRoutes } from "./settingsRoutes.js";
import { registerCollectionDefaultsRoutes } from "./collectionDefaultsRoutes.js";
import { registerSetupWizardRoutes } from "./setupWizardRoutes.js";
import {
  installedVectorStores,
  resolveCollectionDefaults,
  type EmbeddingDefault,
  type ResolvedCollectionDefaults,
} from "../collections/defaults.js";
import { isCollectionDefaultsStore } from "../collections/types.js";
import { startReindexJob } from "../indexing/jobs.js";
import type { RequestContext } from "./requestContext.js";
import type {
  CollectionRegistry,
  CreateCollectionInput,
  EmbeddingService,
  IndexJob,
  IndexJobContext,
  IndexJobStatus,
  ListAuditLogInput,
  ListJobsInput,
  RagCollection,
  UpdateCollectionPatch,
} from "../collections/types.js";
import { collectionCreateSchema, collectionUpdateSchema } from "./collectionSchemas.js";
import {
  assertChunkSettings,
  assertVectorStoreInstalled,
  buildCreateCollectionInput,
  buildCreateValidationDraft,
  buildUpdateValidationDraft,
  validateCollectionDraft,
} from "./collectionValidation.js";
import { resolveActiveVectorStore } from "../collections/resolveReadableCollection.js";
import { activeVectorStoreId, desiredVectorStoreId } from "../collections/indexState.js";
import { checkChromaHealth } from "../rag.js";
import { defaultVectorStoreId, describeVectorStores, vectorStoresFor } from "../vectorstores/resolver.js";
import { redactSecretsInText } from "../vectorstores/settings.js";
import { createAdminAuthService, NO_ADMIN_USERS, requireCapability, type AdminAuthService, type AdminSessionRecord } from "./adminAuth.js";
import { DEFAULT_TENANT_ID, isAdminUserStore } from "../admin/users.js";
import { auditChange } from "../observability/auditChanges.js";
import { auditSafeText, createAuditThrottle, takeLayered } from "../observability/auditThrottle.js";
import { registerSetupRoutes, registerUserRoutes, sessionResponse } from "./userRoutes.js";
import {
  BUILTIN_EMBEDDING_SERVICE_ID,
  BUILTIN_EMBEDDING_SERVICE_NAME,
  builtinEmbeddingModelIds,
  desiredEmbeddingTarget,
  listConnectionModels,
  listEmbeddingModels,
  type EmbeddingConnection,
  type EmbeddingProvider,
} from "../embeddings/index.js";
import { resolveEmbeddingTarget, serviceConnection } from "../embeddings/services.js";
import { findServiceByBaseUrl, OLLAMA_SERVICE_NAME, ollamaEndpoints } from "../embeddings/ollama.js";
import { installedEmbeddingDefault } from "../embeddings/installed.js";
import { registerServiceConnectionRoutes, type ServiceKind } from "./serviceRoutes.js";
import {
  builtinRerankModelIds,
  isCatalogRerankModel,
  DEFAULT_RERANK_CANDIDATES,
  getBuiltinRerankModelSpec,
  MAX_RERANK_CANDIDATES,
  MIN_RERANK_CANDIDATES,
} from "../reranking/models.js";
import { registerChatRoutes } from "./chatRoutes.js";
import { registerAccessKeyRoutes } from "./accessKeyRoutes.js";
import { registerLocalModelRoutes } from "./localModelRoutes.js";
import { registerSnippetRoutes } from "./snippetRoutes.js";
import { assertEmbeddingAvailable } from "./modelAvailability.js";
import { deleteSourceChunks } from "../collections/chromaCollections.js";
import {
  MAX_FILES_PER_UPLOAD,
  UPLOAD_TEMP_PREFIX,
  checkUploadName,
  findCollectionFile,
  listCollectionFiles,
  placeUploadedFile,
  removeCollectionFolder,
  collectionFolder,
  listSourceSubfolders,
  resolveCollectionSource,
  resolveSourceFolder,
  type CollectionFile,
  type RejectedUpload,
} from "../documents/collectionFiles.js";
import { diffSourceFiles } from "../indexing/sourceChanges.js";
import { SUPPORTED_EXTENSIONS } from "../ingestion/pipeline.js";
import { describeFileFormats } from "../ingestion/formats.js";
import { concurrencyLimitStates } from "../rag.js";
import { forgetEmbeddingService, setServiceDocumentLimit } from "../embeddings/scheduler.js";
import { builtinModelRuntimeStates } from "../embeddings/builtin.js";
import { rerankRuntimeStates } from "../reranking/builtinReranker.js";
import { KEYWORD_WEIGHT_DEFAULT, KEYWORD_WEIGHT_MAX, KEYWORD_WEIGHT_MIN } from "../keywordIndex/index.js";
import { NEIGHBOUR_WINDOW_DEFAULT, NEIGHBOUR_WINDOW_MAX, NEIGHBOUR_WINDOW_MIN } from "../neighbours.js";
import { externalEmbeddingQueueStates } from "../embeddings/index.js";
import { waitingForSlotMessage } from "../indexing/jobRunner.js";
import { LLM_CONCURRENCY_NOTE } from "../chat.js";
import { createModelKindResolver, withoutModelsOfKind } from "../modelKinds.js";
import { EMBEDDING_PROVIDERS } from "../embeddings/models.js";
import { servicePresetsFor } from "../providers/presets.js";
import { describeRelease } from "../release.js";
import { appVersion } from "../version.js";
import { prepareRerankModel, rerankModelState } from "../reranking/builtinReranker.js";
import { loadCollectionSystemPrompt, loadDefaultSystemPrompt, storedSystemPrompt } from "../systemPrompts.js";
import { processStats } from "../observability/processStats.js";
import { emitOperationalLog, OPERATIONAL_LOG_STATUSES, type OperationalLogStatus } from "../observability/logger.js";
import { isActiveJob, summarizeJobProgress, type IndexJobProgressSummary } from "../indexing/jobProgress.js";

type UploadRequest = Request & { uploadFolder?: string; rejectedUploads?: RejectedUpload[] };

export const JOB_STATUS_VALUES = ["queued", "running", "succeeded", "failed", "cancelled"] as const satisfies readonly IndexJobStatus[];

type SerializedJob = Omit<IndexJob, "lockToken"> & IndexJobContext & {
  /** 1 = next to start; null when the job is not waiting for a slot. */
  queuePosition: number | null;
  progress?: IndexJobProgressSummary;
};

/** Where a queued job stands in the job runner's queue, for the job DTO. */
type JobQueueInfo = { queuePosition: number | null; jobsAhead: number | null; maxConcurrent: number | null };

// Strip the internal concurrency lock token before serializing a job to any API response.
/** Names of the collection fields an update changed, for the audit log (values are not logged). */
export function changedCollectionFields(before: RagCollection, after: RagCollection): string[] {
  const fields: Array<keyof RagCollection> = [
    "displayName", "description", "status", "embeddingProvider", "embeddingModel", "embeddingServiceId", "vectorStoreId",
    "distanceMetric", "chromaCollectionConfiguration", "chunkSize", "chunkOverlap", "retrievalK", "retrievalDistanceThreshold",
    "systemPrompt", "sourceFolder", "rerankModel", "rerankCandidates", "rerankMinScore", "hybridSearch", "keywordWeight",
    "neighbourPassages", "neighbourWindow",
  ];
  return fields.filter((field) => JSON.stringify(before[field] ?? null) !== JSON.stringify(after[field] ?? null));
}

/** Short scalar collection fields whose old and new value the audit log keeps. */
const AUDITED_COLLECTION_VALUES = [
  "displayName", "embeddingProvider", "embeddingModel", "embeddingServiceId", "distanceMetric",
  "chunkSize", "chunkOverlap", "retrievalK", "retrievalDistanceThreshold", "rerankModel", "rerankCandidates", "rerankMinScore",
  "hybridSearch", "keywordWeight", "neighbourPassages", "neighbourWindow",
] as const satisfies ReadonlyArray<keyof RagCollection>;

/**
 * Old and new values of the changed fields, for the audit log. Only short scalar fields carry values; the system
 * prompt and the description are just "changed" (free text is never logged) and the source folder, the Chroma
 * configuration and the status carry nothing.
 */
export function collectionFieldChanges(before: RagCollection, after: RagCollection): Record<string, unknown> {
  const changed = new Set<string>(changedCollectionFields(before, after));
  const changes: Record<string, unknown> = {};
  for (const field of AUDITED_COLLECTION_VALUES) {
    if (changed.has(field)) changes[field] = auditChange(before[field], after[field]);
  }
  if (changed.has("description")) changes.description = "changed";
  if (changed.has("systemPrompt")) changes.systemPrompt = "changed";
  return changes;
}

type FolderIndexStatus = "never_indexed" | "indexing" | "in_sync" | "changes_pending" | "unknown";

/** Whether a folder collection's index matches its folder, from the listing and the files the last succeeded job saw. */
async function describeFolderIndex(
  registry: CollectionRegistry,
  runtimeConfig: { folderScanIntervalMinutes: number },
  context: RequestContext,
  collection: RagCollection,
  files: CollectionFile[],
) {
  const activeJob = await registry.getActiveJobForCollection(context, collection.id);
  const running = activeJob && (activeJob.status === "queued" || activeJob.status === "running") ? activeJob : null;
  const finished = (await registry.listJobs(context, {
    collectionId: collection.id,
    statuses: ["succeeded", "failed", "cancelled"],
    limit: 1,
  })).jobs[0]?.job;
  const previous = collection.activePhysicalCollection
    ? registry.getLastSucceededJobSourceFiles(collection.id)
    : null;
  const supported = files.filter((file) => file.supported);
  const diff = previous ? diffSourceFiles(previous, supported, Infinity) : null;
  const pending = {
    added: diff?.addedFiles ?? [],
    changed: diff?.changedFiles ?? [],
    removed: diff?.removedFiles ?? [],
  };
  let status: FolderIndexStatus;
  if (!collection.activePhysicalCollection) status = "never_indexed";
  else if (running) status = "indexing";
  else if (!diff) status = "unknown";
  else status = diff.added + diff.changed + diff.removed === 0 ? "in_sync" : "changes_pending";
  return {
    status,
    lastIndexedAt: collection.lastIndexedAt ?? null,
    checkIntervalMinutes: runtimeConfig.folderScanIntervalMinutes,
    activeJob: running ? { id: running.id, status: running.status as "queued" | "running" } : null,
    lastFinishedJob: finished
      ? { id: finished.id, status: finished.status as "succeeded" | "failed" | "cancelled", finishedAt: finished.finishedAt ?? null }
      : null,
    pending,
  };
}

function serializeJob(
  { lockToken, ...job }: IndexJob,
  jobContext: IndexJobContext,
  progress?: IndexJobProgressSummary,
  queue?: JobQueueInfo,
): SerializedJob {
  const queuePosition = job.status === "queued" ? queue?.queuePosition ?? null : null;
  const serialized = { ...job, ...jobContext, queuePosition };
  if (!progress) return serialized;
  // A waiting job's message is live (jobs ahead change as others finish), not the one recorded when it was queued.
  const message = queuePosition !== null && queue?.jobsAhead != null && queue.maxConcurrent
    ? waitingForSlotMessage(queue.jobsAhead, queue.maxConcurrent)
    : progress.message;
  return { ...serialized, progress: { ...progress, message } };
}

export function createAdminRouter(deps: AppDependencies, runtimeConfig: ResolvedConfig = deps.runtimeConfig ?? config) {
  const router = express.Router({ caseSensitive: true });
  // The installed vector stores: collections may only use these; each index is changed in its own store.
  const vectorStores = vectorStoresFor(runtimeConfig, deps.vectorStores);

  /** Server-side progress of a queued or running job (from its events); finished jobs have none. */
  async function loadActiveJobProgress(context: RequestContext, job: IndexJob): Promise<IndexJobProgressSummary | undefined> {
    if (!isActiveJob(job)) return undefined;
    return summarizeJobProgress(await deps.registry!.listJobEvents(context, job.id));
  }

  /** The job's place in the job runner's queue (live; the runner is the only source). */
  function jobQueueInfo(job: IndexJob): JobQueueInfo {
    const runner = deps.jobRunner;
    const queuePosition = job.status === "queued" ? runner?.queuePosition?.(job.id) ?? null : null;
    const status = runner?.status?.();
    return {
      queuePosition,
      jobsAhead: queuePosition !== null && status ? status.running + queuePosition - 1 : null,
      maxConcurrent: status?.maxConcurrent ?? null,
    };
  }
  const adminUsers = isAdminUserStore(deps.registry) ? deps.registry : NO_ADMIN_USERS;
  const adminAuth: AdminAuthService = deps.adminAuth ?? createAdminAuthService({ users: adminUsers });
  const adminLoginSchema = z.object({
    username: z.string().trim().min(1).max(64),
    password: z.string().min(1).max(256),
  }).strict();
  const adminActionTokenSchema = z.object({
    method: z.string().trim().min(1),
    path: z.string().trim().min(1),
  }).strict();

  const requireRegistry = (req: Request, _res: Response, next: NextFunction) => {
    if (!deps.registry) {
      next(new HttpError(500, "INTERNAL_ERROR", "Registry is not available"));
      return;
    }
    next();
  };

  const requireJobRunner = (req: Request, _res: Response, next: NextFunction) => {
    if (!deps.jobRunner) {
      next(new HttpError(500, "INTERNAL_ERROR", "Job Runner is not available"));
      return;
    }
    next();
  };

  const requireRead = requireCapability("read");
  const requireCreateCollection = requireCapability("createCollection");
  const requireValidateCollection = requireCapability("validateCollection");
  const requireUpdateCollection = requireCapability("updateCollection");
  const requireReindexCollection = requireCapability("reindexCollection");
  const requireCancelJob = requireCapability("cancelJob");
  const requireDeleteCollection = requireCapability("deleteCollection");
  const requireDeleteJob = requireCapability("deleteJob");
  const requireBulkDeleteJobs = requireCapability("bulkDeleteJobs");

  async function requireVisibleCollection(context: RequestContext, collectionId: string) {
    const collection = await deps.registry!.getVisibleCollection(context, collectionId);
    if (collection) {
      return collection;
    }

    const exists = await deps.registry!.collectionExists(collectionId);
    if (exists) {
      throw new HttpError(403, "COLLECTION_FORBIDDEN", "Collection access forbidden");
    }

    throw new HttpError(404, "COLLECTION_NOT_FOUND", "Collection not found");
  }

  function parseJobStatuses(input: unknown): IndexJobStatus[] {
    const rawValues = Array.isArray(input) ? input : input ? [input] : [];
    const statuses = rawValues
      .flatMap((value) => String(value).split(","))
      .map((value) => value.trim())
      .filter(Boolean);
    const valid = new Set<IndexJobStatus>();

    for (const status of statuses) {
      if (!JOB_STATUS_VALUES.includes(status as IndexJobStatus)) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", `Invalid job status filter: ${status}`);
      }
      valid.add(status as IndexJobStatus);
    }

    return [...valid];
  }

  function parseJobListQuery(query: Record<string, unknown>): ListJobsInput {
    const collectionId = typeof query.collectionId === "string" ? query.collectionId.trim() : undefined;
    const cursor = typeof query.cursor === "string" ? query.cursor.trim() : undefined;
    const limitRaw = query.limit;
    const limit = typeof limitRaw === "string" && limitRaw.trim() !== ""
      ? Number(limitRaw)
      : Array.isArray(limitRaw) && typeof limitRaw[0] === "string"
        ? Number(limitRaw[0])
        : undefined;

    if (limit !== undefined && (!Number.isFinite(limit) || !Number.isInteger(limit) || limit <= 0)) {
      throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid job list limit.");
    }

    return {
      collectionId: collectionId || undefined,
      cursor: cursor || undefined,
      limit,
      statuses: parseJobStatuses(query.status),
    };
  }

  function parseAuditLogQuery(query: Record<string, unknown>): ListAuditLogInput {
    const cursor = typeof query.cursor === "string" ? query.cursor.trim() : undefined;
    const limitRaw = query.limit;
    const limit = typeof limitRaw === "string" && limitRaw.trim() !== ""
      ? Number(limitRaw)
      : Array.isArray(limitRaw) && typeof limitRaw[0] === "string"
        ? Number(limitRaw[0])
        : undefined;
    const collectionIds = normalizeStringList(query.collectionId);
    const operationValues = normalizeStringList(query.operation);
    const accessKeyIds = normalizeStringList(query.accessKeyId);
    const statuses = normalizeStringList(query.status);
    const unknownStatus = statuses.find((status) => !(OPERATIONAL_LOG_STATUSES as readonly string[]).includes(status));
    if (unknownStatus !== undefined) {
      throw new HttpError(400, "INVALID_REQUEST_BODY",
        `Invalid audit log status: ${unknownStatus}. Use ${OPERATIONAL_LOG_STATUSES.join(", ")}.`);
    }

    const answeredRaw = normalizeStringList(query.answered);
    if (answeredRaw.length > 1 || (answeredRaw.length === 1 && !["true", "false"].includes(answeredRaw[0]!))) {
      throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid audit log answered filter. Use true or false.");
    }

    if (limit !== undefined && (!Number.isFinite(limit) || !Number.isInteger(limit) || limit <= 0)) {
      throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid audit log limit.");
    }

    return {
      collectionId: collectionIds.length > 0 ? collectionIds : undefined,
      operation: operationValues.length > 0 ? operationValues : undefined,
      // Another tenant's key id matches nothing: every audit query is scoped by the tenant.
      accessKeyId: accessKeyIds.length > 0 ? accessKeyIds : undefined,
      status: statuses.length > 0 ? statuses : undefined,
      answered: answeredRaw.length === 1 ? answeredRaw[0] === "true" : undefined,
      cursor: cursor || undefined,
      limit,
    };
  }

  function normalizeStringList(input: unknown): string[] {
    const rawValues = Array.isArray(input) ? input : input ? [input] : [];
    return [...new Set(
      rawValues
        .flatMap((value) => String(value).split(","))
        .map((value) => value.trim())
        .filter(Boolean),
    )];
  }

  function parseJobDeleteBody(body: unknown): string[] {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid job delete payload.");
    }

    const rawJobIds = (body as { jobIds?: unknown }).jobIds;
    if (!Array.isArray(rawJobIds)) {
      throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid job delete payload.");
    }

    const jobIds = rawJobIds.map((value) => {
      if (typeof value !== "string") {
        throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid job delete payload.");
      }

      const trimmed = value.trim();
      if (!trimmed) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid job delete payload.");
      }
      return trimmed;
    });

    const uniqueJobIds = [...new Set(jobIds)];
    if (uniqueJobIds.length === 0) {
      throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid job delete payload.");
    }

    return uniqueJobIds;
  }

  // Failed and refused sign-ins of one name from one address: at most one audit row a minute (a guessing loop).
  const signInThrottle = createAuditThrottle();

  /** The audit row of a sign-in or sign-out: the name (never the password) and the address. */
  function logSignIn(
    res: express.Response,
    entry: { operation: string; status: OperationalLogStatus; username: string; tenantId?: string; errorCode?: string },
  ): void {
    if (!deps.logEvent) return;
    const context = res.locals.requestContext as RequestContext | undefined;
    const clientIp = context?.client?.ip;
    let suppressed = 0;
    if (entry.status !== "succeeded") {
      // This name from this address once a minute; the address 20 and everyone 300 times, whatever names are tried.
      const taken = takeLayered(signInThrottle, [
        [`${entry.operation}|${clientIp ?? ""}|${entry.username}`, 1],
        [`addr:${clientIp ?? ""}`, 20],
        ["*", 300],
      ]);
      if (!taken.emit) return;
      suppressed = taken.suppressed;
    }
    emitOperationalLog(deps.logEvent, {
      requestId: context?.requestId,
      // The user's tenant once known; never the x-tenant-id header.
      tenantId: entry.tenantId ?? DEFAULT_TENANT_ID,
      userId: entry.username,
      operation: entry.operation,
      status: entry.status,
      errorCode: entry.errorCode,
      clientIp,
      details: {
        ...(context?.client?.userAgent ? { userAgent: context.client.userAgent } : {}),
        ...(suppressed > 0 ? { suppressed } : {}),
      },
    });
  }

  router.post("/auth/login", async (req, res, next) => {
    // What was typed as the name, as the audit log shows it (lower case, bounded).
    let attemptedName: string | undefined;
    try {
      const parsed = adminLoginSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid admin login payload.", {
          issues: parsed.error.issues,
        });
      }
      attemptedName = auditSafeText(parsed.data.username.trim().toLowerCase(), 64);

      const session = await adminAuth.login(parsed.data.username, parsed.data.password, req.ip ?? req.socket.remoteAddress ?? "");
      if (!session) {
        logSignIn(res, { operation: "login_failed", status: "failed", username: attemptedName, errorCode: "UNAUTHORIZED" });
        throw new HttpError(401, "UNAUTHORIZED", "Invalid admin credentials.");
      }

      logSignIn(res, { operation: "login_succeeded", status: "succeeded", username: session.username, tenantId: session.tenantId });
      adminAuth.setSessionCookie(res, session.sessionId);
      res.setHeader("Cache-Control", "no-store");
      res.json(sessionResponse(session));
    } catch (error) {
      if (error instanceof HttpError && error.statusCode === 429) {
        if (attemptedName !== undefined) {
          logSignIn(res, { operation: "login_locked", status: "rejected", username: attemptedName, errorCode: error.code });
        }
        const retryAfterMs = Number((error.details as { retryAfterMs?: number } | undefined)?.retryAfterMs ?? 60_000);
        res.setHeader("Retry-After", String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
      }
      next(error);
    }
  });

  router.post("/auth/logout", async (req, res, next) => {
    try {
      // Signing out never depends on the audit row: a failed lookup only leaves the row out.
      const session = await adminAuth.getSessionSummaryFromRequest(req).catch(() => null);
      adminAuth.logout(req, res);
      if (session) logSignIn(res, { operation: "logout", status: "succeeded", username: session.username, tenantId: session.tenantId });
      res.status(204).send();
    } catch (error) {
      next(error);
    }
  });

  router.get("/auth/session", async (req, res, next) => {
    try {
      const session = await adminAuth.getSessionRecordFromRequest(req);
      if (!session) {
        throw new HttpError(401, "UNAUTHORIZED", "Admin session required.");
      }

      res.setHeader("Cache-Control", "no-store");
      res.json({ authenticated: true, ...sessionResponse(session) });
    } catch (error) {
      next(error);
    }
  });

  router.post("/auth/action-token", requireSession, async (req, res, next) => {
    try {
      const parsed = adminActionTokenSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid admin action token payload.", {
          issues: parsed.error.issues,
        });
      }

      const session = res.locals.adminSessionRecord;
      if (!session) {
        throw new HttpError(401, "UNAUTHORIZED", "Admin session required.");
      }

      const token = adminAuth.createActionToken(session, parsed.data);
      res.setHeader("Cache-Control", "no-store");
      res.json(token);
    } catch (error) {
      next(error);
    }
  });

  function requireSession(req: Request, res: Response, next: NextFunction): void {
    adminAuth.requireSession(req, res, next);
  }

  // The first admin is created before anyone can sign in.
  registerSetupRoutes(router, adminAuth);

  router.use(requireSession);
  router.use((req, res, next) => {
    const requestPath = req.originalUrl.split("?")[0] || req.path;
    const match = adminAuth.matchAdminRoute(req.method, requestPath);
    if (!match) {
      next();
      return;
    }

    const session = res.locals.adminSessionRecord as AdminSessionRecord | undefined;
    if (!session) {
      next(new HttpError(401, "UNAUTHORIZED", "Admin session required."));
      return;
    }
    if (!adminAuth.hasAdminCapability(session.role, match.capability)) {
      next(new HttpError(403, "FORBIDDEN", "Admin role does not allow this operation."));
      return;
    }

    const requestContext = res.locals.requestContext as RequestContext | undefined;
    if (requestContext) {
      res.locals.requestContext = {
        ...requestContext,
        tenantId: session.tenantId,
        userId: session.username,
        signedIn: true,
      };
    }
    res.locals.adminSessionRecord = session;
    res.locals.adminSession = {
      username: session.username,
      role: session.role,
      tenantId: session.tenantId,
      expiresAt: session.expiresAt,
    };

    if (match.actionTokenRequired) {
      adminAuth.requireActionTokenFor(requestPath)(req, res, next);
      return;
    }

    next();
  });

  /**
   * The embedding while no default is chosen: a model that is on the machine already (the built-in one when it is
   * downloaded, else a pulled Ollama model), so nothing nobody selected is downloaded; the built-in model when
   * nothing is installed.
   */
  function fallbackEmbeddingFor(context: RequestContext): Promise<EmbeddingDefault> {
    return installedEmbeddingDefault({
      runtimeConfig,
      listServices: async () => (deps.registry ? deps.registry.listEmbeddingServices(context) : []),
    });
  }

  /** The tenant's defaults for new collections (setup wizard, Settings), else the first store and installed model. */
  function collectionDefaultsFor(context: RequestContext): Promise<ResolvedCollectionDefaults> {
    return resolveCollectionDefaults(deps.registry, context, installedVectorStores(vectorStores), () => fallbackEmbeddingFor(context));
  }

  async function getConfigDefaults(context: RequestContext) {
    const defaults = await collectionDefaultsFor(context);
    return {
      collectionDefaults: {
        distanceMetric: runtimeConfig.chromaDistanceMetric,
        chunkSize: runtimeConfig.collectionDefaults.chunkSize,
        chunkOverlap: runtimeConfig.collectionDefaults.chunkOverlap,
        retrievalK: runtimeConfig.collectionDefaults.retrievalK,
        retrievalDistanceThreshold: runtimeConfig.collectionDefaults.retrievalDistanceThreshold,
        hybridSearch: runtimeConfig.collectionDefaults.hybridSearch,
        neighbourPassages: runtimeConfig.collectionDefaults.neighbourPassages,
        // The vector database of a NEW collection (GET/PUT /v1/admin/collection-defaults lists the installed ones).
        vectorStoreId: defaults.vectorStoreId,
        // The reranker of a NEW collection; null: none.
        rerankModel: defaults.rerankModel,
      },
      // The embedding of a NEW collection that names none: the tenant's default (setup wizard, Settings), else the
      // built-in model. Others come from /embedding-services.
      modelDefaults: {
        embeddingProvider: defaults.embedding.provider,
        embeddingModel: defaults.embedding.model,
        ...(defaults.embedding.serviceId ? { embeddingServiceId: defaults.embedding.serviceId } : {}),
      },
    };
  }

  // ---- Users and one's own password (/v1/admin/users, /v1/admin/account/password) ----

  registerUserRoutes(router, { users: adminUsers, adminAuth });

  // ---- Server settings (/v1/admin/settings) ----

  registerSettingsRoutes(router, {
    store: isServerSettingsStore(deps.registry) ? deps.registry : null,
    runtimeConfig,
    jobRunner: deps.jobRunner,
  });

  // ---- Defaults for new collections and the one-time setup wizard (/v1/admin/collection-defaults, /setup-wizard) ----

  // What a model of a service can do (chat, embedding): asked once per service and model, then cached.
  const modelKinds = deps.healthChecks?.modelKinds ?? createModelKindResolver({ runtimeConfig });

  const defaultsRouteDeps = {
    registry: deps.registry,
    runtimeConfig,
    // The resolver the app was given (the server always passes one); without it the routes list Chroma alone.
    vectorStores: deps.vectorStores,
    chooseEmbeddingService: (context: RequestContext, provider: EmbeddingProvider, requested: string | null | undefined) =>
      chooseEmbeddingService(context, provider, requested, "create"),
    fallbackEmbedding: fallbackEmbeddingFor,
    ollamaEmbeddingService: { find: findOllamaEmbeddingService, ensure: ensureOllamaEmbeddingService },
  };
  registerCollectionDefaultsRoutes(router, {
    ...defaultsRouteDeps,
    healthChecks: { checkEmbeddingTarget: deps.healthChecks?.checkEmbeddingTarget },
  }, { middleware: [requireRegistry] });

  // ---- Installing databases and models (/v1/admin/installations, and what the setup wizard lists) ----

  const installations = deps.installations
    ?? createInstallationService({ runtimeConfig, vectorStores, registry: deps.registry, localModels: deps.localModels, logEvent: deps.logEvent });
  const listInstallations = createInstallationListing({
    registry: deps.registry,
    runtimeConfig,
    vectorStores: deps.vectorStores,
    installations,
    modelKinds,
    // The chat routes are registered below; this runs per request.
    findOllamaChatService: (context) => chatRoutes.findOllamaService(context),
    healthChecks: {
      checkChromaHealth: deps.healthChecks?.checkChromaHealth,
      listEmbeddingModels: deps.healthChecks?.listEmbeddingModels,
    },
  });
  registerInstallationRoutes(router, {
    registry: deps.registry,
    vectorStores: deps.vectorStores,
    installations,
    list: listInstallations,
    // The chat routes are registered below; this runs during an installation.
    ensureOllamaService: (kind, context) => (kind === "chat" ? chatRoutes.ensureOllamaService(context) : ensureOllamaEmbeddingService(context)),
  }, { middleware: [requireRegistry] });
  registerSetupWizardRoutes(router, {
    ...defaultsRouteDeps,
    prepareRerankModel: (model) => (deps.prepareRerankModel ?? prepareRerankModel)(model, runtimeConfig.embedding.cacheDir, {
      threads: runtimeConfig.embedding.builtinThreads,
    }),
    jobRunner: deps.jobRunner,
    logEvent: deps.logEvent,
    list: listInstallations,
    chat: {
      checkOllamaModel: (context, model) => chatRoutes.checkOllamaChatModel(context, model),
      chooseOllamaModel: (context, model) => chatRoutes.chooseOllamaChatModel(context, model),
    },
    healthChecks: { checkEmbeddingTarget: deps.healthChecks?.checkEmbeddingTarget },
  }, { middleware: [requireRegistry] });

  // ---- Embedding services (/v1/admin/embedding-services, routes shared with chat services) ----

  const embeddingServiceKind: ServiceKind = {
    label: "embedding service",
    labelWithArticle: "an embedding service",
    codes: { notFound: "EMBEDDING_SERVICE_NOT_FOUND", readOnly: "EMBEDDING_SERVICE_READ_ONLY", inUse: "EMBEDDING_SERVICE_IN_USE" },
    reservedNames: [BUILTIN_EMBEDDING_SERVICE_NAME],
    onLimitChanged: (serviceId, maxParallelRequests) => setServiceDocumentLimit(serviceId, maxParallelRequests),
    onDeleted: (serviceId) => forgetEmbeddingService(serviceId),
    store: {
      list: (context) => deps.registry!.listEmbeddingServices(context),
      get: (context, serviceId) => deps.registry!.getEmbeddingService(context, serviceId),
      create: (context, input) => deps.registry!.createEmbeddingService(context, input),
      update: (context, serviceId, patch) => deps.registry!.updateEmbeddingService(context, serviceId, patch),
      delete: (context, serviceId) => deps.registry!.deleteEmbeddingService(context, serviceId),
    },
    connectionOf: serviceConnection,
    checkConnection: (connection, name) => (deps.healthChecks?.checkEmbeddingConnection ?? listConnectionModels)(
      runtimeConfig,
      connection,
      name,
      { useCache: false },
    ),
    serialize: serializeEmbeddingServices,
    async assertDeletable(context, serviceId) {
      const users = await deps.registry!.listCollectionsUsingEmbeddingService(context, serviceId);
      if (users.length > 0) {
        throw new HttpError(
          409,
          "EMBEDDING_SERVICE_IN_USE",
          `Embedding service ${serviceId} is used by ${users.length} collection(s); switch them to another service (and re-index) or delete them first.`,
          { collections: users },
        );
      }
      const defaults = isCollectionDefaultsStore(deps.registry) ? await deps.registry.getCollectionDefaults(context) : null;
      if (defaults?.embeddingProvider === "openai-compatible" && defaults.embeddingServiceId === serviceId) {
        throw new HttpError(
          409,
          "EMBEDDING_SERVICE_IN_USE",
          `Embedding service ${serviceId} is the default for new collections. Choose another default `
            + "(Settings, or PUT /v1/admin/collection-defaults) first.",
          {
            collectionDefaults: {
              vectorStoreId: defaults.vectorStoreId,
              embeddingProvider: defaults.embeddingProvider,
              embeddingModel: defaults.embeddingModel,
              embeddingServiceId: defaults.embeddingServiceId,
            },
          },
        );
      }
    },
    specialEntry: (serviceId) => serviceId === BUILTIN_EMBEDDING_SERVICE_ID
      ? {
        readOnlyMessage: "The built-in model is part of the backend; it cannot be changed or deleted.",
        testMessage: "The built-in model runs inside the backend; there is no connection to test.",
      }
      : undefined,
  };

  async function serializeEmbeddingServices(context: RequestContext) {
    const services = await deps.registry!.listEmbeddingServices(context);
    const builtinUsers = await deps.registry!.listCollectionsUsingEmbeddingService(context, BUILTIN_EMBEDDING_SERVICE_ID);
    const stored = await Promise.all(services.map(async (service) => ({
      id: service.id,
      name: service.displayName,
      baseUrl: service.baseUrl,
      apiKeyConfigured: Boolean(service.apiKey),
      // Index calls the service handles at once (set by the admin; RAGStation cannot check it).
      maxParallelRequests: service.maxParallelRequests,
      source: "panel" as const,
      readOnly: false,
      configured: true,
      collectionCount: (await deps.registry!.listCollectionsUsingEmbeddingService(context, service.id)).length,
      createdAt: service.createdAt,
      updatedAt: service.updatedAt,
    })));
    return [
      {
        // The built-in model runs inside the backend: no URL or key. Listed so its models and users are visible;
        // collections pick it with embeddingProvider "builtin", not with embeddingServiceId.
        id: BUILTIN_EMBEDDING_SERVICE_ID,
        name: BUILTIN_EMBEDDING_SERVICE_NAME,
        baseUrl: null,
        apiKeyConfigured: false,
        source: "builtin" as const,
        readOnly: true,
        configured: true,
        collectionCount: builtinUsers.length,
        models: builtinEmbeddingModelIds(),
      },
      ...stored,
    ];
  }

  const embeddingServiceHelpers = registerServiceConnectionRoutes(router, "/embedding-services", embeddingServiceKind, {
    middleware: [requireRegistry],
  });

  // ---- The Ollama of RAG_OLLAMA_URL as an embedding service (setup wizard, defaults for new collections) ----

  /** The tenant's embedding service at RAG_OLLAMA_URL (base URLs compared normalized), or null. */
  async function findOllamaEmbeddingService(context: RequestContext): Promise<EmbeddingService | null> {
    if (!runtimeConfig.ollamaUrl) return null;
    const services = await deps.registry!.listEmbeddingServices(context);
    return findServiceByBaseUrl(services, ollamaEndpoints(runtimeConfig.ollamaUrl).baseUrl);
  }

  /** Created through the embedding services' own code (same checks, limits and audit operation as the panel's). */
  async function createOllamaEmbeddingServiceIfMissing(context: RequestContext): Promise<EmbeddingService> {
    const existing = await findOllamaEmbeddingService(context);
    if (existing) return existing;
    if (!runtimeConfig.ollamaUrl) throw new HttpError(500, "INTERNAL_ERROR", "RAG_OLLAMA_URL is not set.");
    const taken = new Set((await deps.registry!.listEmbeddingServices(context)).map((service) => service.displayName.toLowerCase()));
    let name = OLLAMA_SERVICE_NAME;
    for (let count = 2; taken.has(name.toLowerCase()); count += 1) name = `${OLLAMA_SERVICE_NAME} ${count}`;
    const { service } = await embeddingServiceHelpers.create(context, {
      name,
      baseUrl: ollamaEndpoints(runtimeConfig.ollamaUrl).baseUrl,
    });
    emitOperationalLog(deps.logEvent, {
      requestId: context.requestId,
      tenantId: context.tenantId,
      userId: context.userId,
      operation: "embedding_service_create",
      status: "succeeded",
      details: { serviceId: service.id, name: service.displayName, baseUrl: service.baseUrl, source: "ollama" },
    });
    return service;
  }

  // One at a time per tenant: two requests at once (or a retry) find the service the first one created.
  const ollamaServiceQueue = new Map<string, Promise<void>>();

  function ensureOllamaEmbeddingService(context: RequestContext): Promise<EmbeddingService> {
    const run = (ollamaServiceQueue.get(context.tenantId) ?? Promise.resolve())
      .then(() => createOllamaEmbeddingServiceIfMissing(context));
    const settled = run.then(() => {}, () => {});
    ollamaServiceQueue.set(context.tenantId, settled);
    void settled.then(() => {
      if (ollamaServiceQueue.get(context.tenantId) === settled) ollamaServiceQueue.delete(context.tenantId);
    });
    return run;
  }

  // ---- Chat services and the tenant's chat choice (/v1/admin/chat-services, /v1/admin/chat-settings) ----

  const chatRoutes = registerChatRoutes(router, {
    registry: deps.registry!,
    runtimeConfig,
    modelKinds,
    logEvent: deps.logEvent,
    healthChecks: deps.healthChecks,
  }, { middleware: [requireRegistry] });

  // ---- Retrieval models (/v1/admin/retrieval-models) ----

  registerLocalModelRoutes(router, { localModels: deps.localModels });

  // ---- Collection access keys (/v1/admin/collections/:id/access-keys, /v1/admin/access-keys/:keyId) ----

  registerAccessKeyRoutes(router, {
    registry: deps.registry!,
    runtimeConfig,
    requireVisibleCollection,
  }, { middleware: [requireRegistry] });

  // ---- Code samples that use a collection through /v1/rag (/v1/admin/collections/:id/snippets) ----

  registerSnippetRoutes(router, {
    registry: deps.registry!,
    runtimeConfig,
    requireVisibleCollection,
  }, { middleware: [requireRegistry] });

  /**
   * The embedding service a new openai-compatible collection gets when the request names none: the service of the
   * tenant's default embedding (setup wizard, Settings) when that is one, else the tenant's only service. null when
   * the client must choose (several services) or when there is none. GET /v1/admin/models reports it, so clients
   * never re-implement this rule.
   */
  async function defaultEmbeddingServiceId(context: RequestContext): Promise<string | null> {
    const defaults = await collectionDefaultsFor(context);
    if (defaults.embedding.provider === "openai-compatible" && defaults.embedding.serviceId) return defaults.embedding.serviceId;
    const services = await deps.registry!.listEmbeddingServices(context);
    return services.length === 1 ? services[0].id : null;
  }

  /**
   * The embedding service a collection uses. Given: it must exist for the tenant.
   * Not given, on create: defaultEmbeddingServiceId; with several services the client must choose (400); with
   * none, 422 EMBEDDING_PROVIDER_NOT_CONFIGURED (add one first).
   */
  async function chooseEmbeddingService(
    context: RequestContext,
    provider: EmbeddingProvider,
    requested: string | null | undefined,
    mode: "create" | "update",
  ): Promise<string | null | undefined> {
    if (provider !== "openai-compatible") {
      if (requested) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", "embeddingServiceId only applies to the openai-compatible provider.");
      }
      return mode === "create" ? undefined : requested;
    }
    if (requested === BUILTIN_EMBEDDING_SERVICE_ID) {
      throw new HttpError(
        400,
        "INVALID_REQUEST_BODY",
        'The built-in model is not an embedding service: use "embeddingProvider": "builtin" without embeddingServiceId.',
      );
    }
    if (requested) {
      if (!(await deps.registry!.getEmbeddingService(context, requested))) {
        throw new HttpError(404, "EMBEDDING_SERVICE_NOT_FOUND", `Embedding service ${requested} was not found.`);
      }
      return requested;
    }
    if (mode === "update") return requested;
    const chosen = await defaultEmbeddingServiceId(context);
    if (chosen) return chosen;
    const services = await deps.registry!.listEmbeddingServices(context);
    if (services.length > 1) {
      throw new HttpError(
        400,
        "INVALID_REQUEST_BODY",
        `Choose the embedding service with embeddingServiceId: ${services.map((service) => service.id).join(", ")}.`,
      );
    }
    throw new HttpError(
      422,
      "EMBEDDING_PROVIDER_NOT_CONFIGURED",
      "There is no embedding service yet: add one first, or use the builtin provider.",
      { recommendedActions: ["Add an embedding service in the admin panel (Embedding services) or with POST /v1/admin/embedding-services, or use the builtin provider."] },
    );
  }

  /**
   * A collection for the admin API: with the prompt it answers with and where that comes from (its own, the
   * tenant's default or the built-in one), so the panel never works the chain out itself.
   */
  async function withSystemPrompt(context: RequestContext, collection: RagCollection) {
    const resolved = await loadCollectionSystemPrompt(deps.registry, context, collection);
    return {
      ...collection,
      effectiveSystemPrompt: resolved.text,
      systemPromptSource: resolved.source,
      ...rerankModelStateFields(collection),
      ...keywordIndexFields(collection),
    };
  }

  /** Whether the active index has a keyword index (hybrid search), for every collection that has an active index. */
  function keywordIndexFields(collection: RagCollection) {
    if (!collection.activePhysicalCollection) return {};
    const ready = deps.keywordIndex?.hasTable(collection.activePhysicalCollection) === true;
    return { keywordIndex: ready ? ("ready" as const) : ("missing" as const) };
  }

  /** The state of a collection's rerank model (download/load), omitted when it has none. */
  function rerankModelStateFields(collection: RagCollection) {
    if (!collection.rerankModel) return {};
    return { rerankModelState: rerankModelState(collection.rerankModel, runtimeConfig.embedding.cacheDir) };
  }

  /** Starts downloading/loading a collection's rerank model in the background so the first search is not slow. */
  function prepareCollectionRerankModel(collection: RagCollection): void {
    if (!collection.rerankModel) return;
    (deps.prepareRerankModel ?? prepareRerankModel)(collection.rerankModel, runtimeConfig.embedding.cacheDir, {
      threads: runtimeConfig.embedding.builtinThreads,
    });
  }

  /** A prompt equal to the default it would follow is stored as null, so it keeps following that default live. */
  async function storedCollectionSystemPrompt(context: RequestContext, prompt: string | null | undefined) {
    if (prompt === undefined) return undefined;
    return storedSystemPrompt(prompt, (await loadDefaultSystemPrompt(deps.registry, context)).text);
  }

  /**
   * Checks an update's embedding service like a create: a given id must exist for the tenant and only goes with
   * openai-compatible. Switching a collection to openai-compatible without an id picks the default the same way
   * a create does, so PATCH and POST never disagree.
   */
  async function withUpdateEmbeddingService(
    context: RequestContext,
    existing: RagCollection,
    patch: UpdateCollectionPatch,
  ): Promise<UpdateCollectionPatch> {
    if (patch.embeddingServiceId === undefined && patch.embeddingProvider === undefined) return patch;
    const provider = patch.embeddingProvider ?? existing.embeddingProvider;
    const switchingToExternal = provider === "openai-compatible" && existing.embeddingProvider !== "openai-compatible";
    const chosen = await chooseEmbeddingService(
      context,
      provider,
      patch.embeddingServiceId,
      switchingToExternal ? "create" : "update",
    );
    const next = chosen && chosen !== patch.embeddingServiceId ? { ...patch, embeddingServiceId: chosen } : patch;
    // An openai-compatible collection always names its service: a validation error here, never a registry 500.
    const effectiveServiceId = next.embeddingServiceId !== undefined ? next.embeddingServiceId : existing.embeddingServiceId;
    if (provider === "openai-compatible" && !effectiveServiceId) {
      throw new HttpError(
        400,
        "INVALID_REQUEST_BODY",
        "An openai-compatible collection needs an embeddingServiceId (the id of one of your embedding services).",
      );
    }
    return next;
  }

  /**
   * A server folder a create or update names, checked: only admins choose one (manageSourceFolders), and it must be a
   * real subfolder of RAG_SOURCE_FOLDERS_DIR. Returns its normalised relative path, or null for uploads.
   */
  async function chosenSourceFolder(res: Response, value: string | null | undefined): Promise<string | null> {
    if (value === undefined || value === null) return null;
    const session = res.locals.adminSessionRecord as AdminSessionRecord | undefined;
    if (!session || !adminAuth.hasAdminCapability(session.role, "manageSourceFolders")) {
      throw new HttpError(403, "FORBIDDEN", "Only admins can point a collection at a server folder.");
    }
    return (await resolveSourceFolder(runtimeConfig, value)).relative;
  }

  /**
   * A new server folder for an existing collection: only for collections that already read one (uploads and server
   * folders are fixed at creation), only by admins, and not while a job reads the folder.
   */
  async function changedSourceFolder(
    res: Response,
    context: RequestContext,
    existing: RagCollection,
    value: string | undefined,
  ): Promise<string | undefined> {
    if (value === undefined) return undefined;
    if (!existing.sourceFolder) {
      throw new HttpError(400, "COLLECTION_SOURCE_FIXED", "This collection holds uploaded documents; create a new collection to read a server folder.");
    }
    const relative = await chosenSourceFolder(res, value);
    if (relative === existing.sourceFolder) return undefined;
    const activeJob = await deps.registry!.getActiveJobForCollection(context, existing.id);
    if (activeJob && (activeJob.status === "queued" || activeJob.status === "running")) {
      throw new HttpError(
        409,
        "COLLECTION_INDEX_ALREADY_RUNNING",
        `Index job ${activeJob.id} is ${activeJob.status}; change the folder after it finishes.`,
        { jobId: activeJob.id, status: activeJob.status },
      );
    }
    return relative ?? undefined;
  }

  // Subfolders of the server folders root, for choosing a collection's folder (admins only).
  router.get("/source-folders", async (req, res, next) => {
    try {
      if (runtimeConfig.sourceFoldersDir === null) {
        res.json({ configured: false, path: "", folders: [] });
        return;
      }
      const requested = typeof req.query.path === "string" ? req.query.path : "";
      res.json({ configured: true, ...(await listSourceSubfolders(runtimeConfig, requested)) });
    } catch (error) {
      next(error);
    }
  });

  router.post("/collections", requireRegistry, async (req, res, next) => {
    try {
      const parsed = collectionCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid collection configuration", {
          issues: parsed.error.issues,
        });
      }

      const context = res.locals.requestContext as RequestContext;

      // What the request leaves out comes from the tenant's defaults (setup wizard, Settings); a named store must be
      // installed (422 otherwise).
      const defaults = await collectionDefaultsFor(context);
      const input: CreateCollectionInput = buildCreateCollectionInput(
        {
          ...parsed.data,
          vectorStoreId: parsed.data.vectorStoreId ?? defaults.vectorStoreId ?? undefined,
          // null is a choice (no reranker); only a request that says nothing gets the default one.
          rerankModel: parsed.data.rerankModel !== undefined ? parsed.data.rerankModel : defaults.rerankModel,
        },
        runtimeConfig,
        defaults.embedding,
      );
      input.sourceFolder = await chosenSourceFolder(res, parsed.data.sourceFolder);
      input.systemPrompt = (await storedCollectionSystemPrompt(context, parsed.data.systemPrompt)) ?? undefined;
      assertChunkSettings(input);
      assertVectorStoreInstalled(vectorStores, input.vectorStoreId!);
      const provider = input.embeddingProvider ?? defaults.embedding.provider;
      // Nothing chosen and the installed model is the server's Ollama's, without a service yet: using it adds the
      // service, as the setup page does.
      const ollamaFallback = defaults.source === "fallback" && defaults.embedding.provider === "openai-compatible"
        && !defaults.embedding.serviceId && provider === "openai-compatible" && input.embeddingModel === defaults.embedding.model;
      if (ollamaFallback && !input.embeddingServiceId) {
        input.embeddingServiceId = (await ensureOllamaEmbeddingService(context)).id;
      }
      input.embeddingServiceId = (await chooseEmbeddingService(context, provider, input.embeddingServiceId, "create")) ?? undefined;

      await assertEmbeddingAvailable({
        runtimeConfig,
        target: await resolveEmbeddingTarget({
          registry: deps.registry,
          runtimeConfig,
          context,
          target: { provider, model: input.embeddingModel, serviceId: input.embeddingServiceId },
        }),
        action: "Collection cannot be created.",
        check: deps.healthChecks?.checkEmbeddingTarget,
      });

      const collection = await deps.registry!.createCollection(context, input);
      res.locals.collectionId = collection.id;
      prepareCollectionRerankModel(collection);
      res.status(201).json({
        collection: {
          id: collection.id,
          displayName: collection.displayName,
          status: collection.status,
          ...(collection.embeddingServiceId ? { embeddingServiceId: collection.embeddingServiceId } : {}),
          ...rerankModelStateFields(collection),
          vectorStoreId: desiredVectorStoreId(collection),
        },
      });
    } catch (error) {
      next(error);
    }
  });

  // Server facts a client needs to build its UI (limits, allowed values, presets), so it never keeps its own copy.
  router.get("/server-info", async (_req, res, next) => {
    try {
      res.json({
        version: appVersion,
        release: describeRelease(appVersion, runtimeConfig.checkForUpdates),
        uploads: {
          extensions: [...SUPPORTED_EXTENSIONS],
          formats: describeFileFormats(),
          maxFileSizeBytes: runtimeConfig.uploadMaxFileSizeBytes,
          maxFilesPerRequest: MAX_FILES_PER_UPLOAD,
        },
        jobStatuses: [...JOB_STATUS_VALUES],
        embeddingProviders: [...EMBEDDING_PROVIDERS],
        distanceMetrics: [...DISTANCE_METRICS],
        // With RAG_OLLAMA_URL (the Ollama the setup page installed), the Ollama preset points at it.
        servicePresets: servicePresetsFor(runtimeConfig.ollamaUrl ? ollamaEndpoints(runtimeConfig.ollamaUrl).baseUrl : null),
        // The vector databases installed on this server, in order: the first is the default of new collections; none
        // on a new install. Their state and use: GET /v1/admin/vector-stores.
        vectorStores: describeVectorStores(vectorStores).map(({ id, kind, label }) => ({ id, kind, label })),
        // The limit of answer generation, stated by the server (the LLM runs outside RAGStation). The settings
        // themselves are at GET /v1/admin/settings.
        generation: { note: LLM_CONCURRENCY_NOTE },
        // Whether collections can read a server folder (RAG_SOURCE_FOLDERS_DIR); the paths stay on the server.
        sourceFolders: { configured: runtimeConfig.sourceFoldersDir !== null },
        builtinThreads: runtimeConfig.embedding.builtinThreads,
        // The allowed range of passages scored per search (collection settings). The models a collection can choose
        // change when an admin adds one under Retrieval models, so they are in GET /v1/admin/models (rerankModels).
        reranking: {
          defaultCandidates: DEFAULT_RERANK_CANDIDATES,
          minCandidates: MIN_RERANK_CANDIDATES,
          maxCandidates: MAX_RERANK_CANDIDATES,
        },
        // The allowed range of a collection's keywordWeight (hybrid search).
        hybridSearch: {
          defaultKeywordWeight: KEYWORD_WEIGHT_DEFAULT,
          minKeywordWeight: KEYWORD_WEIGHT_MIN,
          maxKeywordWeight: KEYWORD_WEIGHT_MAX,
        },
        // The allowed range of a collection's neighbourWindow (neighbouring passages).
        neighbourPassages: {
          defaultWindow: NEIGHBOUR_WINDOW_DEFAULT,
          minWindow: NEIGHBOUR_WINDOW_MIN,
          maxWindow: NEIGHBOUR_WINDOW_MAX,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  // The installed vector databases (the first is the default of new collections; none on a new install), each with its
  // reachability and how many of the tenant's collections use it. Addresses are shown with secrets redacted.
  router.get("/vector-stores", async (_req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      const collections = deps.registry ? await deps.registry.listVisibleCollections(context) : [];
      const installed = describeVectorStores(vectorStores);
      const stores = await Promise.all(installed.map(async (info, index) => {
        const check = info.kind === "chroma"
          ? deps.healthChecks?.checkChromaHealth ?? checkChromaHealth
          : deps.healthChecks?.checkVectorStoreHealth ?? checkChromaHealth;
        const health = await check(runtimeConfig, { store: vectorStores.get(info.id) }).catch((error: unknown) => ({
          ok: false,
          latencyMs: 0,
          error: error instanceof Error ? error.message : String(error),
        }));
        const using = collections.filter((collection) => (
          desiredVectorStoreId(collection) === info.id || activeVectorStoreId(collection) === info.id
        ));
        return {
          id: info.id,
          kind: info.kind,
          label: info.label,
          url: info.location,
          default: index === 0,
          reachable: health.ok,
          latencyMs: health.latencyMs,
          ...(health.ok || !health.error ? {} : { error: redactSecretsInText(health.error, runtimeConfig.vectorStores) }),
          // Collections that build in it (desired) or whose active index is in it.
          collectionCount: using.length,
          activeCollectionCount: collections.filter((collection) => activeVectorStoreId(collection) === info.id).length,
        };
      }));
      res.setHeader("Cache-Control", "no-store");
      res.json({ vectorStores: stores, defaultVectorStoreId: defaultVectorStoreId(vectorStores) });
    } catch (error) {
      next(error);
    }
  });

  // What the server is busy with right now: the embedding queues (one per model / service), index jobs and the
  // chat services' generation slots. Read from the live schedulers, semaphores and job runner (no copy). Shared
  // resources (the built-in models) are listed with counts only; another tenant's
  // services are not listed at all, and nothing names another tenant's collections or jobs.
  router.get("/runtime", async (_req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      const jobs = deps.jobRunner?.status?.() ?? { running: 0, queued: 0, maxConcurrent: runtimeConfig.maxConcurrentIndexJobs };
      const [embeddingServiceIds, chatServiceIds] = deps.registry
        ? await Promise.all([
          deps.registry.listEmbeddingServices(context).then((services) => new Set(services.map((service) => service.id))),
          deps.registry.listChatServices(context).then((services) => new Set(services.map((service) => service.id))),
        ])
        : [new Set<string>(), new Set<string>()];
      const visibleEmbeddingService = (serviceId: string | null) => (
        serviceId === null || embeddingServiceIds.has(serviceId)
      );
      const visibleChatService = (serviceId: string | null) => (
        serviceId === null || chatServiceIds.has(serviceId)
      );
      res.json({
        // Built-in rerank models this process has started (state, slot in use, searches waiting).
        rerankModels: rerankRuntimeStates(),
        embeddingQueues: [
          ...builtinModelRuntimeStates().map((model) => ({
            target: { provider: "builtin", model: model.model, serviceId: null },
            // onnxruntime threads the model runs with (embedding.builtinThreads, resolved).
            threads: model.threads ?? runtimeConfig.embedding.builtinThreads,
            state: model.state,
            busyWith: model.busyWith,
            queued: model.queued,
            waitingJobs: model.waitingJobs,
          })),
          ...externalEmbeddingQueueStates()
            .filter((queue) => visibleEmbeddingService(queue.target.serviceId))
            .map((queue) => ({
              target: queue.target,
              state: "ready",
              busyWith: queue.status.busyWith,
              queued: queue.status.queued,
              inFlight: queue.status.inFlight,
              // Index calls this service handles at once (its maxParallelRequests); the search call goes beside them.
              maxParallelRequests: queue.maxParallelRequests,
              waitingJobs: queue.status.waitingJobs,
            })),
        ],
        indexJobs: jobs,
        // One entry per chat service used since the start: answers being generated and waiting, and its
        // maxParallelRequests. Waiting inside the LLM server itself is not visible here.
        generation: concurrencyLimitStates()
          .filter((limit) => visibleChatService(limit.target.serviceId))
          .map((limit) => ({
            target: limit.target,
            maxParallelRequests: limit.limit,
            inFlight: limit.inUse,
            waiting: limit.waiting,
          })),
        process: processStats.read(),
        uptimeSec: Math.floor(process.uptime()),
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/config/defaults", async (_req, res, next) => {
    try {
      res.json(await getConfigDefaults(res.locals.requestContext as RequestContext));
    } catch (error) {
      next(error);
    }
  });

  router.get("/models", async (_req, res, next) => {
    try {
      // Embedding model suggestions: builtin catalog plus GET /models of every embedding service of the tenant.
      const context = res.locals.requestContext as RequestContext;
      const services = deps.registry
        ? (await deps.registry.listEmbeddingServices(context)).map((service) => ({
          connection: serviceConnection(service),
          name: service.displayName,
        }))
        : [];
      /** A chat-only model cannot make vectors: it is not suggested as embedding model. */
      const withoutChatModels = async <T extends { embeddingServices: Array<{ id: string; models: string[] }> }>(listed: T): Promise<T> => ({
        ...listed,
        embeddingServices: await Promise.all(listed.embeddingServices.map(async (service) => {
          const connection = services.find((item) => item.connection.serviceId === service.id)?.connection;
          if (!connection) return service;
          const kindService = { baseUrl: connection.baseUrl, cacheKey: `${connection.serviceId}|${connection.version}` };
          return { ...service, models: await withoutModelsOfKind(modelKinds, kindService, service.models, "chat") };
        })),
      });
      const [catalog, chatServices, defaultServiceId, defaults] = await Promise.all([
        (deps.healthChecks?.listEmbeddingModels ?? listEmbeddingModels)(runtimeConfig, { services }).then(withoutChatModels),
        // Models of every chat service of the tenant, for choosing the chat model (PUT /v1/admin/chat-settings).
        deps.registry ? chatRoutes.listChatServiceModels(context) : Promise.resolve([]),
        // The service a new openai-compatible collection gets without embeddingServiceId (null: the client must choose).
        deps.registry ? defaultEmbeddingServiceId(context) : Promise.resolve(null),
        collectionDefaultsFor(context),
      ]);
      // The rerankers a collection can choose (rerankModel): the catalog, then the ready models added under Retrieval
      // models. Here and not in server-info, because an added model becomes ready while the panel is open.
      const rerankModels = builtinRerankModelIds().map((id) => ({
        id,
        approxDownloadMb: getBuiltinRerankModelSpec(id)?.approxDownloadMb ?? null,
        source: isCatalogRerankModel(id) ? "catalog" : "added",
      }));
      res.json({
        ...catalog,
        // The embedding a new collection gets when it names none: the tenant's default, else the built-in model.
        default: {
          provider: defaults.embedding.provider,
          model: defaults.embedding.model,
          ...(defaults.embedding.serviceId ? { serviceId: defaults.embedding.serviceId } : {}),
        },
        defaultEmbeddingServiceId: defaultServiceId,
        chatServices,
        rerankModels,
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/collections/:collectionId", requireRegistry, async (req, res, next) => {
    try {
      const collectionId = req.params.collectionId as string;
      const context = res.locals.requestContext as RequestContext;
      const collection = await requireVisibleCollection(context, collectionId);
      res.json({ collection: await withSystemPrompt(context, collection) });
    } catch (error) {
      next(error);
    }
  });

  router.get("/collections/:collectionId/physical-collections", requireRegistry, async (req, res, next) => {
    try {
      const collectionId = req.params.collectionId as string;
      const context = res.locals.requestContext as RequestContext;
      await requireVisibleCollection(context, collectionId);
      const physicalCollections = await deps.registry!.listPhysicalCollectionsForCollection(context, collectionId);
      res.setHeader("Cache-Control", "no-store");
      res.locals.collectionId = collectionId;
      res.json({
        collectionId,
        physicalCollections,
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/audit-log/operations", requireRegistry, async (_req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      const listAuditOperations = deps.registry!.listAuditOperations;
      if (!listAuditOperations) {
        throw new HttpError(500, "INTERNAL_ERROR", "Audit log persistence is not available");
      }
      const operations = await listAuditOperations.call(deps.registry, context);
      res.setHeader("Cache-Control", "no-store");
      res.json({ operations });
    } catch (error) {
      next(error);
    }
  });

  router.get("/audit-log/access-keys", requireRegistry, async (_req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      const listAuditAccessKeys = deps.registry!.listAuditAccessKeys;
      if (!listAuditAccessKeys) {
        throw new HttpError(500, "INTERNAL_ERROR", "Audit log persistence is not available");
      }
      const accessKeys = await listAuditAccessKeys.call(deps.registry, context);
      res.setHeader("Cache-Control", "no-store");
      res.json({ accessKeys });
    } catch (error) {
      next(error);
    }
  });

  router.get("/audit-log", requireRegistry, async (req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      const filters = parseAuditLogQuery(req.query as Record<string, unknown>);
      const listAuditLog = deps.registry!.listAuditLog;

      if (filters.collectionId && filters.collectionId.length > 0) {
        for (const collectionId of filters.collectionId) {
          await requireVisibleCollection(context, collectionId);
        }
      }

      if (!listAuditLog) {
        throw new HttpError(500, "INTERNAL_ERROR", "Audit log persistence is not available");
      }

      const result = await deps.registry!.listAuditLog!(context, filters);
      res.setHeader("Cache-Control", "no-store");
      res.json({
        auditLog: result.auditLog,
        nextCursor: result.nextCursor,
      });
    } catch (error) {
      if (error instanceof Error && error.message === "Invalid audit log cursor.") {
        next(new HttpError(400, "INVALID_REQUEST_BODY", "Invalid audit log cursor."));
        return;
      }
      next(error);
    }
  });

  router.post("/collections/validate", requireRegistry, async (req, res, next) => {
    try {
      const parsed = collectionCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid collection configuration", {
          issues: parsed.error.issues,
        });
      }

      const context = res.locals.requestContext as RequestContext;
      const defaults = await collectionDefaultsFor(context);
      const input = buildCreateCollectionInput(
        {
          ...parsed.data,
          vectorStoreId: parsed.data.vectorStoreId ?? defaults.vectorStoreId ?? undefined,
          // null is a choice (no reranker); only a request that says nothing gets the default one.
          rerankModel: parsed.data.rerankModel !== undefined ? parsed.data.rerankModel : defaults.rerankModel,
        },
        runtimeConfig,
        defaults.embedding,
      );
      assertVectorStoreInstalled(vectorStores, input.vectorStoreId!);
      input.embeddingServiceId = (await chooseEmbeddingService(
        context,
        input.embeddingProvider ?? defaults.embedding.provider,
        input.embeddingServiceId,
        "create",
      )) ?? undefined;
      const validation = await validateCollectionDraft(
        buildCreateValidationDraft(input),
        runtimeConfig,
        deps.registry!,
        context,
        deps.healthChecks,
        vectorStores,
      );
      res.json(validation);
    } catch (error) {
      next(error);
    }
  });

  router.post("/collections/:collectionId/validate", requireRegistry, async (req, res, next) => {
    try {
      const collectionId = req.params.collectionId as string;
      const context = res.locals.requestContext as RequestContext;
      const collection = await requireVisibleCollection(context, collectionId);
      const parsed = collectionUpdateSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid collection update payload", {
          issues: parsed.error.issues,
        });
      }
      if (parsed.data.vectorStoreId !== undefined) assertVectorStoreInstalled(vectorStores, parsed.data.vectorStoreId);

      const validation = await validateCollectionDraft(
        buildUpdateValidationDraft(collection, await withUpdateEmbeddingService(context, collection, parsed.data)),
        runtimeConfig,
        deps.registry!,
        context,
        deps.healthChecks,
        vectorStores,
      );
      res.json(validation);
    } catch (error) {
      next(error);
    }
  });

  router.patch("/collections/:collectionId", requireRegistry, async (req, res, next) => {
    try {
      const collectionId = req.params.collectionId as string;
      const parsed = collectionUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid collection update payload", {
          issues: parsed.error.issues,
        });
      }

      const context = res.locals.requestContext as RequestContext;
      const existing = await requireVisibleCollection(context, collectionId);
      assertChunkSettings({
        chunkSize: parsed.data.chunkSize ?? existing.chunkSize,
        chunkOverlap: parsed.data.chunkOverlap ?? existing.chunkOverlap,
      });
      // Another store takes effect with the next re-index (it copies the stored vectors over); only installed ones.
      if (parsed.data.vectorStoreId !== undefined) assertVectorStoreInstalled(vectorStores, parsed.data.vectorStoreId);
      const patch = await withUpdateEmbeddingService(context, existing, {
        ...parsed.data,
        sourceFolder: await changedSourceFolder(res, context, existing, parsed.data.sourceFolder),
        systemPrompt: await storedCollectionSystemPrompt(context, parsed.data.systemPrompt),
      });
      const collection = await deps.registry!.updateCollection(context, collectionId, patch);
      // The audit log names the settings that changed, with old and new values for the short ones.
      res.locals.auditDetails = {
        changedFields: changedCollectionFields(existing, collection),
        changes: collectionFieldChanges(existing, collection),
      };
      prepareCollectionRerankModel(collection);
      res.json({ collection: await withSystemPrompt(context, collection) });
    } catch (error) {
      next(error);
    }
  });

  router.delete("/collections/:collectionId", requireRegistry, requireJobRunner, async (req, res, next) => {
    try {
      const collectionId = req.params.collectionId as string;
      const context = res.locals.requestContext as RequestContext;
      const collection = await requireVisibleCollection(context, collectionId);

      const cancelledJobIds = await deps.registry!.deleteCollection(context, collectionId);
      for (const jobId of cancelledJobIds) {
        await deps.jobRunner!.abort(jobId);
      }

      // The uploaded documents belong to the collection and go with it. A server folder is never touched: this
      // only removes data/collections/<id>.
      await removeCollectionFolder(runtimeConfig, collection.id);

      res.locals.collectionId = collectionId;
      res.status(204).send();
    } catch (error) {
      next(error);
    }
  });

  // ---- Documents of a collection (files API) ----

  router.get("/collections/:collectionId/files", requireRegistry, async (req, res, next) => {
    try {
      const collectionId = req.params.collectionId as string;
      const context = res.locals.requestContext as RequestContext;
      const collection = await requireVisibleCollection(context, collectionId);
      const source = await resolveCollectionSource(runtimeConfig, collection);
      const files = await listCollectionFiles(source.folder);
      res.json({
        collectionId,
        // A server-folder collection is read-only here: its files are changed in the folder itself.
        sourceFolder: source.kind === "folder" ? source.sourceFolder : null,
        writable: source.writable,
        files,
        fileCount: files.length,
        totalBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0),
        indexState: collection.indexState,
        // Only for folder collections: does the index match the folder (nothing is read, only the listing above).
        ...(source.kind === "folder"
          ? { folderIndex: await describeFolderIndex(deps.registry!, runtimeConfig, context, collection, files) }
          : {}),
      });
    } catch (error) {
      next(error);
    }
  });

  /** Checks shared by upload and delete: visible, and no index job reading the folder. */
  async function requireWritableCollection(context: RequestContext, collectionId: string) {
    const collection = await requireVisibleCollection(context, collectionId);
    // Never write to or delete from a server folder: its files are managed there, not through RAGStation.
    if (collection.sourceFolder) {
      throw new HttpError(
        409,
        "COLLECTION_FILES_READ_ONLY",
        `This collection reads the server folder "${collection.sourceFolder}"; add, change or remove its files in that folder.`,
        { sourceFolder: collection.sourceFolder },
      );
    }
    const activeJob = await deps.registry!.getActiveJobForCollection(context, collectionId);
    if (activeJob && (activeJob.status === "queued" || activeJob.status === "running")) {
      throw new HttpError(
        409,
        "COLLECTION_INDEX_ALREADY_RUNNING",
        `Index job ${activeJob.id} is ${activeJob.status}; change documents after it finishes.`,
        { jobId: activeJob.id, status: activeJob.status },
      );
    }
    return { collection, folder: collectionFolder(runtimeConfig, collection.id) };
  }

  // Built per request: the size limit is a setting that changes at runtime in the admin panel.
  const uploadParser = () => multer({
    storage: multer.diskStorage({
      destination: (req, _file, callback) => callback(null, (req as UploadRequest).uploadFolder as string),
      // Hidden temp name: scans skip it, and a failed upload never replaces an existing document.
      filename: (_req, _file, callback) => callback(null, `${UPLOAD_TEMP_PREFIX}${randomUUID()}`),
    }),
    // File names are sent as UTF-8 by browsers and curl; the multer default (latin1) garbles e.g. Turkish names.
    defParamCharset: "utf8",
    limits: {
      fileSize: runtimeConfig.uploadMaxFileSizeBytes,
      files: MAX_FILES_PER_UPLOAD,
      fields: 10,
    },
    fileFilter: (req, file, callback) => {
      const checked = checkUploadName(file.originalname);
      if (!checked.ok) {
        const uploadReq = req as UploadRequest;
        (uploadReq.rejectedUploads ??= []).push({ name: file.originalname, code: checked.code, reason: checked.reason });
        callback(null, false);
        return;
      }
      callback(null, true);
    },
  }).array("files", MAX_FILES_PER_UPLOAD);

  function parseUpload(req: Request, res: Response): Promise<void> {
    return new Promise((resolve, reject) => {
      uploadParser()(req, res, (error: unknown) => {
        if (!error) {
          resolve();
          return;
        }
        if (error instanceof multer.MulterError) {
          if (error.code === "LIMIT_FILE_SIZE") {
            const limitMb = Math.round(runtimeConfig.uploadMaxFileSizeBytes / (1024 * 1024));
            reject(new HttpError(413, "FILE_TOO_LARGE", `A file is larger than the limit of ${limitMb} MB (Settings > Uploads > Largest file).`));
            return;
          }
          if (error.code === "LIMIT_FILE_COUNT") {
            reject(new HttpError(400, "TOO_MANY_FILES", `Send at most ${MAX_FILES_PER_UPLOAD} files per request.`));
            return;
          }
          if (error.code === "LIMIT_UNEXPECTED_FILE") {
            reject(new HttpError(400, "INVALID_REQUEST_BODY", `Send the documents as multipart/form-data in the "files" field.`));
            return;
          }
          reject(new HttpError(400, "INVALID_REQUEST_BODY", `Invalid upload: ${error.message}`));
          return;
        }
        reject(error);
      });
    });
  }

  router.post("/collections/:collectionId/files", requireRegistry, async (req, res, next) => {
    const uploadReq = req as UploadRequest;
    let received: Express.Multer.File[] = [];
    try {
      const collectionId = req.params.collectionId as string;
      const context = res.locals.requestContext as RequestContext;
      if (!req.is("multipart/form-data")) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", `Send the documents as multipart/form-data in the "files" field.`);
      }
      const { folder } = await requireWritableCollection(context, collectionId);
      await fs.mkdir(folder, { recursive: true });
      uploadReq.uploadFolder = folder;

      await parseUpload(req, res);
      received = (req.files as Express.Multer.File[] | undefined) ?? [];
      const rejected = uploadReq.rejectedUploads ?? [];
      if (received.length === 0) {
        if (rejected.length > 0) {
          throw new HttpError(400, "UNSUPPORTED_FILE", "None of the files can be indexed.", { rejected });
        }
        throw new HttpError(400, "INVALID_REQUEST_BODY", `No files received. Send them as multipart/form-data in the "files" field.`);
      }

      const uploaded: Array<{ name: string; sizeBytes: number; replaced: boolean }> = [];
      for (const file of received) {
        const checked = checkUploadName(file.originalname);
        if (!checked.ok) continue; // already filtered by fileFilter; kept for type narrowing
        const replaced = await fs.stat(path.join(folder, checked.name)).then(() => true, () => false);
        await placeUploadedFile(folder, file.path, checked.name);
        uploaded.push({ name: checked.name, sizeBytes: file.size, replaced });
      }

      await deps.registry!.markDocumentsChanged(context, collectionId);
      const collection = await requireVisibleCollection(context, collectionId);
      res.locals.collectionId = collectionId;
      res.status(201).json({ collectionId, uploaded, rejected, indexState: collection.indexState });
    } catch (error) {
      next(error);
    } finally {
      // Temp files that were not renamed (an error part-way) are removed; renamed ones are already gone.
      await Promise.all(received.map((file) => fs.rm(file.path, { force: true }).catch(() => {})));
    }
  });

  router.delete("/collections/:collectionId/files/:fileName", requireRegistry, async (req, res, next) => {
    try {
      const collectionId = req.params.collectionId as string;
      const fileName = req.params.fileName as string;
      const context = res.locals.requestContext as RequestContext;
      const { collection, folder } = await requireWritableCollection(context, collectionId);
      const filePath = await findCollectionFile(folder, fileName);
      if (!filePath) {
        throw new HttpError(404, "DOCUMENT_NOT_FOUND", `Document ${fileName} was not found in this collection.`);
      }

      // A deleted document must leave search results right away, not only after the next re-index
      // (which is impossible once the last document is gone). Remove its chunks from the active index
      // first; if that fails, nothing is deleted and the request can be retried.
      let removed = { chunkCount: 0, documentCount: 0 };
      if (collection.activePhysicalCollection) {
        // In the active index's own store (a store that is not installed: 503 VECTOR_STORE_NOT_INSTALLED, nothing deleted).
        const store = resolveActiveVectorStore(vectorStores, collection);
        try {
          removed = await (deps.documentIndex?.deleteSourceChunks ?? deleteSourceChunks)({
            name: collection.activePhysicalCollection,
            sourcePath: filePath,
            runtimeConfig,
            store,
          });
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new HttpError(
            503,
            "COLLECTION_STORAGE_INCONSISTENT",
            `The document could not be removed from the search index, so it was not deleted. Check that the vector store (${store.id}) is running and try again. (${redactSecretsInText(reason, runtimeConfig.vectorStores)})`,
            { physicalCollection: collection.activePhysicalCollection, vectorStoreId: store.id },
          );
        }
      }

      // The keyword index (hybrid search) loses the file's chunks too; same sourcePath string as the Chroma delete.
      // Best effort: the vector chunks are already gone, and rows left behind are harmless (a keyword hit whose chunk
      // is not in Chroma is skipped) and disappear with the next re-index, so the delete goes on.
      if (collection.activePhysicalCollection) {
        try {
          deps.keywordIndex?.deleteBySourcePath(collection.activePhysicalCollection, filePath);
        } catch (error) {
          console.warn(
            `Removing ${fileName} from the keyword index of ${collection.activePhysicalCollection} failed; its rows stay until the next re-index: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      await fs.rm(filePath);
      if (removed.chunkCount > 0) {
        await deps.registry!.updateCollection(context, collectionId, {
          chunkCount: Math.max(0, (collection.chunkCount ?? 0) - removed.chunkCount),
          documentCount: Math.max(0, (collection.documentCount ?? 0) - removed.documentCount),
          // The file is no longer in the index; an unknown count (older index) stays unknown.
          ...(typeof collection.indexedFileCount === "number"
            ? { indexedFileCount: Math.max(0, collection.indexedFileCount - 1) }
            : {}),
        });
      }
      res.locals.collectionId = collectionId;
      res.status(204).send();
    } catch (error) {
      next(error);
    }
  });

  const reindexBodySchema = z.object({
    mode: z.enum(["auto", "full"]).optional(),
  }).strict();

  router.post("/collections/:collectionId/reindex", requireRegistry, requireJobRunner, async (req, res, next) => {
    try {
      const collectionId = req.params.collectionId as string;
      const context = res.locals.requestContext as RequestContext;
      // Optional body: { mode: "auto" | "full" }. No body (or {}) is "auto".
      const parsedBody = reindexBodySchema.safeParse(req.body ?? {});
      if (!parsedBody.success) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid reindex payload", { issues: parsedBody.error.issues });
      }
      const collection = await requireVisibleCollection(context, collectionId);

      // Report an in-flight job before probing Ollama. beginIndexJob still enforces this atomically.
      const activeJob = await deps.registry!.getActiveJobForCollection(context, collectionId);
      if (activeJob && (activeJob.status === "queued" || activeJob.status === "running")) {
        throw new HttpError(
          409,
          "COLLECTION_INDEX_ALREADY_RUNNING",
          `Collection ${collectionId} already has a ${activeJob.status} index job (${activeJob.id}).`,
          { jobId: activeJob.id, status: activeJob.status },
        );
      }

      // Indexing only needs the embedding model; the optional chat LLM is never involved.
      // The job builds with the collection's desired (saved) embedding.
      await assertEmbeddingAvailable({
        runtimeConfig,
        // The job builds with the collection's saved embedding and its service.
        target: await resolveEmbeddingTarget({
          registry: deps.registry,
          runtimeConfig,
          context,
          target: desiredEmbeddingTarget(collection),
        }),
        action: "Re-index cannot start.",
        check: deps.healthChecks?.checkEmbeddingTarget,
      });

      const job = await startReindexJob({
        registry: deps.registry!,
        collectionId,
        context,
        runtimeConfig,
        mode: parsedBody.data.mode ?? "auto",
      });

      deps.jobRunner!.start(job.id);
      res.locals.collectionId = collectionId;
      res.locals.jobId = job.id;
      res.locals.physicalCollection = job.targetPhysicalCollection;

      res.status(202).json({
        job: {
          id: job.id,
          collectionId: job.collectionId,
          status: job.status,
          targetPhysicalCollection: job.targetPhysicalCollection,
          requestedMode: job.requestedMode,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/jobs", requireRegistry, async (req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      const filters = parseJobListQuery(req.query as Record<string, unknown>);
      const result = await deps.registry!.listJobs(context, filters);
      const jobContexts = await deps.registry!.getJobContexts(context, result.jobs.map((item) => item.job));
      res.setHeader("Cache-Control", "no-store");
      res.json({
        jobs: await Promise.all(result.jobs.map(async (item) => ({
          ...item,
          job: serializeJob(item.job, jobContexts.get(item.job.id)!, await loadActiveJobProgress(context, item.job), jobQueueInfo(item.job)),
        }))),
        nextCursor: result.nextCursor,
      });
    } catch (error) {
      if (error instanceof Error && error.message === "Invalid job cursor.") {
        next(new HttpError(400, "INVALID_REQUEST_BODY", "Invalid job cursor."));
        return;
      }
      next(error);
    }
  });

  router.get("/jobs/:jobId", requireRegistry, async (req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      const job = await deps.registry!.getJob(req.params.jobId as string);
      if (!job || job.tenantId !== context.tenantId) {
        throw new HttpError(404, "ROUTE_NOT_FOUND", "Job not found.");
      }
      res.setHeader("Cache-Control", "no-store");
      res.locals.collectionId = job.collectionId;
      res.locals.jobId = job.id;
      res.locals.physicalCollection = job.targetPhysicalCollection;
      const jobContext = (await deps.registry!.getJobContexts(context, [job])).get(job.id)!;
      res.json({ job: serializeJob(job, jobContext, await loadActiveJobProgress(context, job), jobQueueInfo(job)) });
    } catch (error) {
      next(error);
    }
  });

  router.get("/jobs/:jobId/events", requireRegistry, async (req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      const jobId = req.params.jobId as string;
      const job = await deps.registry!.getJob(jobId);
      if (!job || job.tenantId !== context.tenantId) {
        throw new HttpError(404, "ROUTE_NOT_FOUND", "Job not found.");
      }

      const events = await deps.registry!.listJobEvents(context, jobId);
      res.setHeader("Cache-Control", "no-store");
      res.locals.collectionId = job.collectionId;
      res.locals.jobId = job.id;
      res.locals.physicalCollection = job.targetPhysicalCollection;
      res.json({
        jobId: job.id,
        events,
      });
    } catch (error) {
      next(error);
    }
  });

  router.delete("/jobs/:jobId", requireRegistry, async (req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      const jobId = req.params.jobId as string;
      const job = await deps.registry!.getJob(jobId);
      if (!job || job.tenantId !== context.tenantId) {
        throw new HttpError(404, "ROUTE_NOT_FOUND", "Job not found.");
      }

      if (job.status === "queued" || job.status === "running") {
        throw new HttpError(400, "INVALID_JOB_STATUS", "Only terminal jobs can be deleted.");
      }

      res.locals.collectionId = job.collectionId;
      res.locals.jobId = job.id;
      res.locals.physicalCollection = job.targetPhysicalCollection;

      await deps.registry!.deleteJob(context, jobId);
      res.status(204).send();
    } catch (error) {
      next(error);
    }
  });

  router.post("/jobs/bulk-delete", requireRegistry, async (req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      const jobIds = parseJobDeleteBody(req.body);
      const jobs = await Promise.all(jobIds.map((jobId) => deps.registry!.getJob(jobId)));

      for (let index = 0; index < jobs.length; index += 1) {
        const job = jobs[index];
        const jobId = jobIds[index]!;
        if (!job || job.tenantId !== context.tenantId) {
          throw new HttpError(404, "ROUTE_NOT_FOUND", "Job not found.");
        }

        if (job.status === "queued" || job.status === "running") {
          throw new HttpError(400, "INVALID_JOB_STATUS", "Only terminal jobs can be deleted.");
        }
      }

      await deps.registry!.deleteJobs(context, jobIds);
      res.status(204).send();
    } catch (error) {
      next(error);
    }
  });

  router.post("/jobs/:jobId/cancel", requireRegistry, requireJobRunner, async (req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      const jobId = req.params.jobId as string;
      const job = await deps.registry!.getJob(jobId);
      if (!job || job.tenantId !== context.tenantId) {
        throw new HttpError(404, "ROUTE_NOT_FOUND", "Job not found.");
      }

      if (job.status !== "queued" && job.status !== "running") {
        throw new HttpError(400, "INVALID_JOB_STATUS", "Only queued or running jobs can be cancelled.");
      }

      res.locals.collectionId = job.collectionId;
      res.locals.jobId = job.id;
      res.locals.physicalCollection = job.targetPhysicalCollection;

      await deps.jobRunner!.abort(jobId);
      res.status(204).send();
    } catch (error) {
      next(error);
    }
  });

  return router;
}
