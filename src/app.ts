import fs from "node:fs/promises";
import path from "node:path";
import express, { type Express } from "express";
import type { CollectionRegistry, RequestContext, SystemOperationsAggregateSummary } from "./collections/types.js";
import { resolveReadableCollection } from "./collections/resolveReadableCollection.js";
import { config, type ResolvedConfig } from "./config.js";
import { errorHandler, HttpError, notFoundHandler, sendErrorResponse } from "./http/errors.js";
import { createRequestContext } from "./http/requestContext.js";
import { createRagAccessMiddleware } from "./http/ragAccess.js";
import { createRateLimitMiddleware, createInMemoryRequestRateLimiter, rateLimitSettingsOf, type RequestRateLimiter } from "./http/rateLimit.js";
import { createAdminAuthService, NO_ADMIN_USERS, type AdminAuthService } from "./http/adminAuth.js";
import { isAdminUserStore } from "./admin/users.js";
import { createAdminRouter } from "./http/adminRouter.js";
import type { deleteSourceChunks } from "./http/adminRouter.js";
import { vectorStoreAdapterFor, vectorStoreDisplayUrl } from "./vectorStores/index.js";
import { previousAdapterOf } from "./vectorStores/switching.js";
import type { VectorStoreAdapter } from "./vectorStores/types.js";
import { createRagRouter } from "./http/ragRouter.js";
import { appVersion } from "./version.js";
import { fileURLToPath } from "node:url";
import {
  createConsoleLogSink,
  createOperationalHttpLogger,
  createPersistentOperationalLogSink,
  type OperationalLogSink,
} from "./observability/logger.js";
import { checkChatProvider, listChatConnectionModels, noChatTarget } from "./chat.js";
import { resolveChatTarget } from "./chatServices.js";
import {
  capabilitySummary,
  describeChatReadiness,
  QUERY_DISABLED_SUMMARY,
  recommendedActionFor,
  unique,
  type Capability,
  type ReadinessIssue,
} from "./readiness.js";
import {
  answerQuestion,
  checkChromaHealth,
  retrieveSources,
  type RetrievalResult,
} from "./rag.js";
import { checkEmbeddingTarget, listConnectionModels, listEmbeddingModels } from "./embeddings/index.js";
import type { IndexJobRunner } from "./indexing/jobRunner.js";
import type { prepareRerankModel } from "./reranking/builtinReranker.js";
import type { LocalModelService } from "./localModels/service.js";
import type { KeywordIndex } from "./keywordIndex/index.js";

// The admin panel ships with the code (src/ or dist/ sits next to it), so it is found wherever the server is
// started from; data paths (registry, documents) stay relative to the working directory.
const APP_ROOT = fileURLToPath(new URL("..", import.meta.url));
const ADMIN_DIR = path.join(APP_ROOT, "admin");

export type AppDependencies = {
  runtimeConfig?: ResolvedConfig;
  registry?: CollectionRegistry;
  jobRunner?: IndexJobRunner;
  logEvent?: OperationalLogSink;
  rateLimiter?: RequestRateLimiter;
  adminAuth?: AdminAuthService;
  /** Starts a collection's rerank model in the background (tests replace it: the real one downloads the model). */
  prepareRerankModel?: typeof prepareRerankModel;
  /**
   * The keyword index (SQLite FTS5) that hybrid search reads. Without it searches run on vectors only and admin
   * responses show `keywordIndex: "missing"`.
   */
  keywordIndex?: KeywordIndex;
  /** Retrieval models an admin adds (/v1/admin/retrieval-models); without it those routes answer 503. */
  localModels?: LocalModelService;
  /**
   * The vector store adapter (the operations beyond LangChain's `VectorStore`: collection lifecycle, chunk reads,
   * the search store). Built from `vectorStoreDisplayUrl(runtimeConfig)` (the Chroma one) when not given; one per app.
   */
  vectorStoreAdapter?: VectorStoreAdapter;
  ragHandlers?: {
    /** Test doubles may leave out `timings`; the real retrieveSources always returns them. */
    retrieveSources?: (
      question: string,
      options: Parameters<typeof retrieveSources>[1],
    ) => Promise<RetrievalResult>;
    answerQuestion?: typeof answerQuestion;
    resolveReadableCollection?: typeof resolveReadableCollection;
  };
  healthChecks?: {
    checkChromaHealth?: typeof checkChromaHealth;
    /** Cheap embedding availability check (builtin: catalog + cache; openai-compatible: free GET /models). */
    checkEmbeddingTarget?: typeof checkEmbeddingTarget;
    /** Model suggestions for GET /v1/admin/models. */
    listEmbeddingModels?: typeof listEmbeddingModels;
    /** Free GET /models check of one embedding service (POST /v1/admin/embedding-services/test). */
    checkEmbeddingConnection?: typeof listConnectionModels;
    /** Free GET /models check of the optional chat LLM (never a generation). */
    checkChatProvider?: typeof checkChatProvider;
    /** Free GET /models check of one chat service (POST /v1/admin/chat-services/test, GET /v1/admin/models). */
    checkChatConnection?: typeof listChatConnectionModels;
    /** Free GET /models check of one rerank service (POST /v1/admin/rerank-services/test). */
    checkRerankConnection?: typeof import("./http/rerankServiceRoutes.js").listRerankConnectionModels;
  };
  /** Removes a deleted document's chunks from the active index (the vector store). */
  documentIndex?: {
    deleteSourceChunks?: typeof deleteSourceChunks;
  };
  /**
   * Evaluation runs (/v1/admin/collections/:id/evaluation): the search they measure (tests replace it; the real
   * one is retrieveSources) and the queue that serializes them (tests inject direct execution).
   */
  evaluation?: {
    retrieve?: (question: string, options: Parameters<typeof retrieveSources>[1]) => Promise<RetrievalResult>;
    enqueue?: (work: () => Promise<void>) => void;
  };
};

type CheckStatus = "pass" | "fail" | "warn" | "skip";

type ReadinessCheck = {
  code: string;
  name: string;
  status: CheckStatus;
  blocking: boolean;
  capabilities: Capability[];
  message: string;
  details?: Record<string, unknown>;
};

type OperationalAlertCode =
  | "FAILED_COLLECTIONS_PRESENT"
  | "FAILED_JOBS_PRESENT"
  | "CLEANUP_BACKLOG_PRESENT"
  | "CLEANUP_RETRY_REQUIRED";

type OperationalAlert = {
  code: OperationalAlertCode;
  severity: "warn" | "info";
  message: string;
  recommendedAction?: string;
};

type ReadyOperationsSummary = SystemOperationsAggregateSummary & {
  runtime: {
    rateLimit: {
      /** Requests per minute per tenant, user, collection and operation; 0 = off. */
      maxRequestsPerMinute: number;
    };
    concurrency: {
      queueTimeoutMs: number;
      maxConcurrentIndexJobs: number;
    };
    timeouts: {
      readinessMs: number;
      ragMs: number;
    };
  };
};

export function createApp(deps: AppDependencies = {}): Express {
  const app = express();
  app.disable("x-powered-by");
  // Paths match exactly as written (Express ignores case by default): the access checks (/v1/rag access keys,
  // admin capabilities and action tokens, the rate limiter) match lower-case paths, so /V1/... must not route.
  app.set("case sensitive routing", true);
  const runtimeConfig = deps.runtimeConfig ?? config;
  const logEvent = createPersistentOperationalLogSink(deps.logEvent ?? createConsoleLogSink(), deps.registry);
  const rateLimiter = deps.rateLimiter ?? createInMemoryRequestRateLimiter(rateLimitSettingsOf(runtimeConfig));
  // Admin sign-in is always on: users from the registry (none without one, so every admin route answers 401).
  const adminAuth = deps.adminAuth ?? createAdminAuthService({ users: isAdminUserStore(deps.registry) ? deps.registry : NO_ADMIN_USERS });
  // The one adapter of this app: the health checks use it too, so an injected one is the store they talk to.
  const vectorStoreAdapter = deps.vectorStoreAdapter ?? vectorStoreAdapterFor(runtimeConfig);
  app.locals.dependencies = {
    ...deps,
    runtimeConfig,
    logEvent,
    rateLimiter,
    adminAuth,
    vectorStoreAdapter,
  } satisfies AppDependencies;
  configureApp(app);
  return app;
}

export async function checkRegistryHealth(registry?: CollectionRegistry): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const startedAt = Date.now();
  try {
    if (!registry) {
      throw new Error("Registry dependency not provided.");
    }
    
    // Attempt a lightweight operation to verify db access.
    // e.g. list collections with limit 1
    const testContext = { tenantId: "health", userId: "health", requestId: "health" };
    await registry.listVisibleCollections(testContext);
    
    return { ok: true, latencyMs: Date.now() - startedAt };
  } catch (error) {
    return { ok: false, latencyMs: Date.now() - startedAt, error: error instanceof Error ? error.message : String(error) };
  }
}

function emptySystemOperationsAggregateSummary(observedAt: string): SystemOperationsAggregateSummary {
  return {
    observedAt,
    collections: {
      total: 0,
      creating: 0,
      indexing: 0,
      ready: 0,
      failed: 0,
      archived: 0,
    },
    jobs: {
      total: 0,
      active: 0,
      queued: 0,
      running: 0,
      terminal: 0,
      succeeded: 0,
      failed: 0,
      cancelled: 0,
      oldestActiveUpdatedAt: null,
      oldestActiveAgeSec: null,
      newestFailureAt: null,
    },
    physicalCollections: {
      total: 0,
      building: 0,
      active: 0,
      failedBuild: 0,
      deletePending: 0,
      cleanupFailed: 0,
      deleted: 0,
      cleanupBacklog: 0,
      oldestDueDeleteAt: null,
    },
  };
}

function buildReadyOperationsSummary(
  aggregate: SystemOperationsAggregateSummary,
  runtimeConfig: ResolvedConfig,
): ReadyOperationsSummary {
  return {
    ...aggregate,
    runtime: {
      rateLimit: {
        maxRequestsPerMinute: runtimeConfig.rateLimitEnabled ? runtimeConfig.rateLimitMaxRequestsPerWindow : 0,
      },
      concurrency: {
        queueTimeoutMs: runtimeConfig.queueTimeoutMs,
        maxConcurrentIndexJobs: runtimeConfig.maxConcurrentIndexJobs,
      },
      timeouts: {
        readinessMs: runtimeConfig.readyTimeoutMs,
        ragMs: runtimeConfig.ragTimeoutMs,
      },
    },
  };
}

function buildOperationalAlerts(operations: ReadyOperationsSummary): OperationalAlert[] {
  const alerts: OperationalAlert[] = [];

  if (operations.collections.failed > 0) {
    alerts.push({
      code: "FAILED_COLLECTIONS_PRESENT",
      severity: "warn",
      message: `${operations.collections.failed} collections are currently in failed state.`,
      recommendedAction: "Review failed collections in the admin panel and rerun indexing after the underlying dependency or data issue is fixed.",
    });
  }

  if (operations.jobs.failed > 0) {
    alerts.push({
      code: "FAILED_JOBS_PRESENT",
      severity: "warn",
      message: `${operations.jobs.failed} jobs have failed. Latest failure was observed at ${operations.jobs.newestFailureAt ?? "an unknown time"}.`,
      recommendedAction: "Inspect recent failed jobs and retry indexing only after the root cause is understood.",
    });
  }

  if (operations.physicalCollections.cleanupBacklog > 0) {
    alerts.push({
      code: "CLEANUP_BACKLOG_PRESENT",
      severity: "info",
      message: `${operations.physicalCollections.cleanupBacklog} retired physical collections are due for cleanup.`,
      recommendedAction: "Allow startup or maintenance cleanup to run, or inspect cleanup scheduling if backlog keeps growing.",
    });
  }

  if (operations.physicalCollections.cleanupFailed > 0) {
    alerts.push({
      code: "CLEANUP_RETRY_REQUIRED",
      severity: "warn",
      message: `${operations.physicalCollections.cleanupFailed} physical collections are waiting for cleanup retry.`,
      recommendedAction: "Review cleanup errors and retry or manually remove orphaned physical collections if automated cleanup keeps failing.",
    });
  }

  return alerts;
}

function configureApp(app: Express): void {
  const deps = app.locals.dependencies as AppDependencies;
  const runtimeConfig = deps.runtimeConfig ?? config;
  const logEvent = deps.logEvent ?? createConsoleLogSink();
  // createApp always sets it.
  const adminAuth = deps.adminAuth!;
  // The app's one vector store adapter (createApp fills it in); the config-built one is only a fallback.
  const vectorStoreAdapter = deps.vectorStoreAdapter ?? vectorStoreAdapterFor(runtimeConfig);
  const adminShellPath = path.join(ADMIN_DIR, "index.html");
  // Which proxies' X-Forwarded-For names the client (RAG_TRUST_PROXY; off by default): audit log and login lockout.
  app.set("trust proxy", runtimeConfig.trustProxy ?? false);

  app.use((req, res, next) => {
    res.locals.requestContext = createRequestContext(req);
    // Every response names its request id (the caller's x-request-id, or a new one), errors and streams included.
    res.setHeader("X-Request-Id", res.locals.requestContext.requestId);
    next();
  });
  // Access keys and CORS of the public RAG API: before the request log, the body parser and the rate limiter.
  app.use("/v1/rag", createRagAccessMiddleware({ registry: deps.registry, runtimeConfig, adminAuth, logEvent }));

  // Read on every row: the setting applies at once.
  app.use(createOperationalHttpLogger(logEvent, { recordPublicClientDetails: () => runtimeConfig.auditClientDetails === true }));
  app.use(express.json({ limit: "1mb" }));
  app.use(createRateLimitMiddleware({
    limiter: deps.rateLimiter ?? createInMemoryRequestRateLimiter(rateLimitSettingsOf(runtimeConfig)),
    runtimeConfig,
    logEvent,
  }));

  app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    // Check for express.json body parser errors (such as Payload Too Large or Invalid JSON)
    if (err instanceof Error && "status" in err && typeof err.status === "number") {
      if (err.status === 413) {
        sendErrorResponse(res, {
          statusCode: 413,
          error: "Payload Too Large",
          code: "INVALID_REQUEST_BODY",
          message: "Request entity too large.",
          context: res.locals.requestContext,
        });
        return;
      }
      if (err.status === 400 && err instanceof SyntaxError && "body" in err) {
        sendErrorResponse(res, {
          statusCode: 400,
          error: "Invalid JSON body",
          code: "INVALID_REQUEST_BODY",
          message: err.message,
          context: res.locals.requestContext,
        });
        return;
      }
    }

    if (err instanceof SyntaxError && "body" in err) {
      sendErrorResponse(res, {
        statusCode: 400,
        error: "Invalid JSON body",
        code: "INVALID_REQUEST_BODY",
        message: err.message,
        context: res.locals.requestContext,
      });
      return;
    }

    next(err);
  });

  app.get("/", (_req, res) => {
    res.json({
      name: "RAGStation",
      version: appVersion,
      status: "ok",
      message: "Use the versioned multi-collection API under /v1/rag/collections.",
      endpoints: {
        health: "/health",
        ready: "/ready",
        openapi: "/openapi.yaml",
        adminCollections: "/v1/admin/collections",
        collections: "/v1/rag/collections",
        query: "/v1/rag/collections/:collectionId/query",
        retrieve: "/v1/rag/collections/:collectionId/retrieve",
      },
    });
  });

  app.use("/v1/admin", createAdminRouter(app.locals.dependencies, runtimeConfig));
  app.use("/v1/rag", createRagRouter(app.locals.dependencies, runtimeConfig));

  app.get(/^\/admin\/?$/, async (req, res, next) => {
    try {
      // Not signed in (or no user yet: the login page then shows the setup form).
      if (!(await adminAuth.getSessionSummaryFromRequest(req))) {
        res.redirect(302, "/admin/login");
        return;
      }
      res.sendFile(adminShellPath);
    } catch (error) {
      next(error);
    }
  });

  app.get(/^\/admin\/login\/?$/, (_req, res) => {
    res.sendFile(adminShellPath);
  });

  app.use("/admin", express.static(ADMIN_DIR));

async function getReadinessPayload(registry: CollectionRegistry | undefined, context: RequestContext) {
  const healthChecks = deps.healthChecks;
  const observedAt = new Date().toISOString();
  // While the server switches databases (RAG_VECTOR_STORE_PREVIOUS), the previous one is checked too.
  const previousAdapter = previousAdapterOf(vectorStoreAdapter);
  const previousVectorStoreType = runtimeConfig.previousVectorStore;
  const [vectorStoreHealth, registryHealth, previousVectorStoreHealth, collectionsInPreviousStore] = await Promise.all([
    (healthChecks?.checkChromaHealth ?? checkChromaHealth)(runtimeConfig, { vectorStoreAdapter }),
    checkRegistryHealth(registry),
    previousAdapter && previousVectorStoreType
      ? (healthChecks?.checkChromaHealth ?? checkChromaHealth)(runtimeConfig, { vectorStoreAdapter: previousAdapter })
      : Promise.resolve(null),
    previousAdapter && previousVectorStoreType && registry?.countCollectionsInStore
      ? registry.countCollectionsInStore(previousAdapter.type).catch(() => null)
      : Promise.resolve(null),
  ]);
  const vectorStoreReachable = vectorStoreHealth.ok;
  const operationsAggregate = registry
    ? await registry.getSystemOperationsSummary(observedAt).catch(() => emptySystemOperationsAggregateSummary(observedAt))
    : emptySystemOperationsAggregateSummary(observedAt);
  const operations = buildReadyOperationsSummary(operationsAggregate, runtimeConfig);
  const operationalAlerts = buildOperationalAlerts(operations);

  // The chat LLM of the request's tenant (x-tenant-id): its choice, else none.
  const chatTarget = await resolveChatTarget({ registry, runtimeConfig, context })
    .catch(() => noChatTarget());
  const chatEnabled = chatTarget.source !== "none";
  const chatProvider = await (healthChecks?.checkChatProvider ?? checkChatProvider)(runtimeConfig, { target: chatTarget });
  const checks: ReadinessCheck[] = [];

  checks.push({
    code: vectorStoreReachable ? "VECTOR_STORE_REACHABLE" : "VECTOR_STORE_UNREACHABLE",
    name: "Vector store reachability",
    status: vectorStoreReachable ? "pass" : "fail",
    blocking: true,
    capabilities: ["retrieve", "query", "index"],
    message: vectorStoreReachable
      ? `The vector store is reachable at ${vectorStoreDisplayUrl(runtimeConfig)}.`
      : `The vector store is not reachable at ${vectorStoreDisplayUrl(runtimeConfig)}. ${vectorStoreHealth.error ?? ""}`.trim(),
    details: {
      url: vectorStoreDisplayUrl(runtimeConfig),
      latencyMs: vectorStoreHealth.latencyMs,
      error: vectorStoreHealth.error,
    },
  });

  if (previousVectorStoreHealth && previousVectorStoreType) {
    // Not blocking: only the collections not yet rebuilt read it, and their searches report their own error.
    const previousUrl = vectorStoreDisplayUrl(runtimeConfig, previousVectorStoreType);
    const remaining = collectionsInPreviousStore;
    const unused = previousVectorStoreHealth.ok && remaining === 0;
    checks.push({
      code: !previousVectorStoreHealth.ok
        ? "PREVIOUS_VECTOR_STORE_UNREACHABLE"
        : unused ? "PREVIOUS_VECTOR_STORE_UNUSED" : "PREVIOUS_VECTOR_STORE_REACHABLE",
      name: "Previous vector store (switch)",
      status: previousVectorStoreHealth.ok && !unused ? "pass" : "warn",
      blocking: false,
      capabilities: ["retrieve", "query"],
      message: !previousVectorStoreHealth.ok
        ? `The previous vector store (${previousVectorStoreType}) is not reachable at ${previousUrl}: collections not yet rebuilt in ${runtimeConfig.vectorStore} cannot be searched. ${previousVectorStoreHealth.error ?? ""}`.trim()
        : unused
          ? `No collection reads the previous vector store (${previousVectorStoreType}) any more: the switch to ${runtimeConfig.vectorStore} is complete.`
          : `The server is switching from ${previousVectorStoreType} to ${runtimeConfig.vectorStore}; ${remaining ?? "some"} collection(s) are still searched in the previous vector store at ${previousUrl} until they are re-indexed.`,
      details: {
        type: previousVectorStoreType,
        url: previousUrl,
        latencyMs: previousVectorStoreHealth.latencyMs,
        error: previousVectorStoreHealth.error,
        collectionsRemaining: remaining,
      },
    });
  }

  checks.push({
    code: registryHealth.ok ? "REGISTRY_REACHABLE" : "REGISTRY_UNREACHABLE",
    name: "Registry reachability",
    status: registryHealth.ok ? "pass" : "fail",
    blocking: true,
    capabilities: ["retrieve", "query", "index"],
    message: registryHealth.ok
      ? "SQLite registry is reachable."
      : `SQLite registry is unreachable. ${registryHealth.error ?? ""}`.trim(),
    details: {
      latencyMs: registryHealth.latencyMs,
      error: registryHealth.error,
    }
  });

  // Each collection's embedding (built-in or its embedding service) is checked by GET /v1/rag/collections/:id/ready.

  checks.push({ name: "Chat LLM", capabilities: ["query"], ...describeChatReadiness(chatProvider, chatTarget) });

  const blockers = checks
    .filter((check) => check.status === "fail" && check.blocking)
    .map((check) => ({
      code: check.code,
      capabilities: check.capabilities,
      message: check.message,
      details: check.details,
      recommendedAction: recommendedActionFor(check.code, runtimeConfig),
    } satisfies ReadinessIssue));

  const warnings = checks
    .filter((check) => check.status === "warn")
    .map((check) => ({
      code: check.code,
      capabilities: check.capabilities,
      message: check.message,
      details: check.details,
      recommendedAction: recommendedActionFor(check.code, runtimeConfig),
    } satisfies ReadinessIssue));

  const isBlocked = (capability: Capability) => checks.some(
    (check) => check.blocking && check.status === "fail" && check.capabilities.includes(capability),
  );
  const retrieveReady = !isBlocked("retrieve");
  // /query exists only when a chat LLM is configured; without one the system is retrieve-only.
  const queryReady = chatEnabled && !isBlocked("query");
  const indexReady = !isBlocked("index");
  const ready = retrieveReady && indexReady && (!chatEnabled || queryReady);
  const systemReadyFor = queryReady && indexReady
    ? "query-and-index"
    : retrieveReady && indexReady
      ? "retrieve-and-index"
      : queryReady
        ? "query"
        : retrieveReady
          ? "retrieve"
          : indexReady
            ? "index"
            : "neither";
  const overallSummary = systemReadyFor === "query-and-index"
    ? "System is ready to serve RAG queries and to index uploaded documents."
    : systemReadyFor === "retrieve-and-index"
      ? chatEnabled
        ? "System can retrieve evidence and run indexing, but answer generation (/query) is not ready."
        : "System is ready to retrieve evidence and to run indexing (retrieve-only: no chat LLM configured)."
      : systemReadyFor === "query"
        ? "System can serve RAG queries, but it is not ready to run indexing."
        : systemReadyFor === "retrieve"
          ? "System can retrieve evidence from existing collections, but it is not ready to run indexing."
        : systemReadyFor === "index"
          ? "System can run indexing, but it is not ready to serve retrieval or RAG queries yet."
          : "System is not ready for retrieval, RAG queries or indexing.";
  const querySummary = chatEnabled ? capabilitySummary("query", queryReady, blockers) : QUERY_DISABLED_SUMMARY;

  return {
    ready,
    payload: {
      status: ready ? "ok" : "degraded",
      ready,
      systemReadyFor,
      overallSummary,
      retrieveReady,
      queryEnabled: chatEnabled,
      queryReady,
      indexReady,
      retrieveSummary: capabilitySummary("retrieve", retrieveReady, blockers),
      querySummary,
      indexSummary: capabilitySummary("index", indexReady, blockers),
      blockerCodes: blockers.map((issue) => issue.code),
      warningCodes: warnings.map((issue) => issue.code),
      recommendedActions: unique(
        blockers
          .map((issue) => issue.recommendedAction)
          .filter((action): action is string => Boolean(action)),
      ),
      port: runtimeConfig.port,
      chatModel: chatEnabled ? chatTarget.model : null,
      chatServiceId: chatEnabled ? chatTarget.serviceId : null,
      chatSource: chatTarget.source,
      vectorStoreUrl: vectorStoreDisplayUrl(runtimeConfig),
      vectorStoreLatencyMs: vectorStoreHealth.latencyMs,
      capabilities: {
        retrieve: {
          ready: retrieveReady,
          message: capabilitySummary("retrieve", retrieveReady, blockers),
        },
        query: {
          enabled: chatEnabled,
          ready: queryReady,
          message: querySummary,
        },
        index: {
          ready: indexReady,
          message: capabilitySummary("index", indexReady, blockers),
        },
      },
      blockers,
      warnings,
      checks,
      dependencies: {
        vectorStore: {
          type: vectorStoreAdapter.type,
          url: vectorStoreDisplayUrl(runtimeConfig),
          ...vectorStoreHealth,
        },
        // Only while a switch is under way (RAG_VECTOR_STORE_PREVIOUS); null otherwise. The address carries no password.
        previousVectorStore: previousVectorStoreHealth && previousVectorStoreType
          ? {
            type: previousVectorStoreType,
            url: vectorStoreDisplayUrl(runtimeConfig, previousVectorStoreType),
            ...previousVectorStoreHealth,
            collectionsRemaining: collectionsInPreviousStore,
          }
          : null,
        registry: {
          ok: registryHealth.ok,
          latencyMs: registryHealth.latencyMs,
          error: registryHealth.error,
        },
        // Never includes the API key.
        chat: chatProvider,
      },
      operations,
      operationalAlerts,
    },
  };
}

type ReadinessPayload = Awaited<ReturnType<typeof getReadinessPayload>>["payload"];

function truthyQuery(value: unknown): boolean {
  return value === "1" || value === "true" || value === "yes";
}

function summarizeReadinessPayload(payload: ReadinessPayload) {
  return {
    status: payload.status,
    ready: payload.ready,
    systemReadyFor: payload.systemReadyFor,
    overallSummary: payload.overallSummary,
    retrieveReady: payload.retrieveReady,
    queryEnabled: payload.queryEnabled,
    queryReady: payload.queryReady,
    indexReady: payload.indexReady,
    retrieveSummary: payload.retrieveSummary,
    querySummary: payload.querySummary,
    indexSummary: payload.indexSummary,
    blockerCodes: payload.blockerCodes,
    warningCodes: payload.warningCodes,
    recommendedActions: payload.recommendedActions,
    blockers: payload.blockers.map((issue) => ({
      code: issue.code,
      message: issue.message,
      recommendedAction: issue.recommendedAction,
    })),
    warnings: payload.warnings.map((issue) => ({
      code: issue.code,
      message: issue.message,
      recommendedAction: issue.recommendedAction,
    })),
    dependencies: {
      registry: { ok: payload.dependencies.registry.ok },
      vectorStore: { type: payload.dependencies.vectorStore.type, ok: payload.dependencies.vectorStore.ok },
      // Only while a switch is under way.
      ...(payload.dependencies.previousVectorStore
        ? {
          previousVectorStore: {
            type: payload.dependencies.previousVectorStore.type,
            ok: payload.dependencies.previousVectorStore.ok,
            collectionsRemaining: payload.dependencies.previousVectorStore.collectionsRemaining,
          },
        }
        : {}),
      chat: { ok: payload.dependencies.chat.ok, configured: payload.dependencies.chat.configured },
    },
    config: {
      port: payload.port,
      chatModel: payload.chatModel,
      chatServiceId: payload.chatServiceId,
      chatSource: payload.chatSource,
      vectorStoreUrl: payload.vectorStoreUrl,
    },
    diagnostics: {
      full: "GET /ready?details=true",
      strictHttpStatus: "GET /ready?strict=true",
      fullStrict: "GET /ready?details=true&strict=true",
    },
    operations: payload.operations,
    operationalAlerts: payload.operationalAlerts,
  };
}

app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    alive: true,
    version: appVersion,
    port: runtimeConfig.port,
    uptimeSec: process.uptime(),
    timestamp: new Date().toISOString(),
  });
});

app.get("/ready", async (req, res) => {
  const isStrict = truthyQuery(req.query.strict);
  const wantsDetails = truthyQuery(req.query.details);

  let context = res.locals.requestContext as RequestContext;
  if (runtimeConfig.requireAccessKey) {
    // The public API is closed to anonymous callers, so is the tenant part of this report (chat model, service
    // ids, addresses): without an admin session only the overall state is returned, for load balancers and probes.
    const session = await adminAuth?.getSessionSummaryFromRequest(req);
    if (!session) {
      const anonymous = await getReadinessPayload(app.locals.dependencies?.registry, { ...context, tenantId: "default" });
      res.status(isStrict && !anonymous.ready ? 503 : 200).json({
        status: anonymous.payload.status,
        ready: anonymous.ready,
        message: "Sign in to the admin panel for the full report (the public API needs an access key: Settings > Apps & websites).",
      });
      return;
    }
    context = { ...context, tenantId: session.tenantId, userId: session.username };
  }

  const payload = await getReadinessPayload(app.locals.dependencies?.registry, context);

  res
    .status(isStrict && !payload.ready ? 503 : 200)
    .json(wantsDetails ? payload.payload : summarizeReadinessPayload(payload.payload));
});

// The OpenAPI description of this API as the server runs it — the very file the route table is tested
// against (test/openapi.routes.test.ts), so what is served cannot drift from what the code does.
app.get("/openapi.yaml", async (_req, res, next) => {
  try {
    const spec = await fs.readFile(path.join(APP_ROOT, "docs", "openapi.yaml"), "utf8");
    res.type("application/yaml").send(spec);
  } catch {
    // The route is public: the file system's own message would name a path of this machine.
    next(new HttpError(500, "INTERNAL_ERROR", "The API description (docs/openapi.yaml) could not be read; this installation is incomplete."));
  }
});

app.use(notFoundHandler);
app.use(errorHandler);
}
