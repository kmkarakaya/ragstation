import path from "node:path";
import express, { type Express } from "express";
import type { CollectionRegistry, RequestContext, SystemOperationsAggregateSummary } from "./collections/types.js";
import { resolveReadableCollection } from "./collections/resolveReadableCollection.js";
import { config, type ResolvedConfig } from "./config.js";
import { errorHandler, notFoundHandler, sendErrorResponse } from "./http/errors.js";
import { createRequestContext } from "./http/requestContext.js";
import { createRagAccessMiddleware } from "./http/ragAccess.js";
import { createRateLimitMiddleware, createInMemoryRequestRateLimiter, rateLimitSettingsOf, type RequestRateLimiter } from "./http/rateLimit.js";
import { createAdminAuthService, NO_ADMIN_USERS, type AdminAuthService } from "./http/adminAuth.js";
import { isAdminUserStore } from "./admin/users.js";
import { createAdminRouter } from "./http/adminRouter.js";
import type { deleteSourceChunks } from "./collections/chromaCollections.js";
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
import type { ModelKindResolver } from "./modelKinds.js";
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
import { activeVectorStoreId } from "./collections/indexState.js";
import type { InstallationService } from "./installations/service.js";
import { describeVectorStores, vectorStoresFor } from "./vectorstores/resolver.js";
import { redactSecrets, redactSecretsInText } from "./vectorstores/settings.js";
import type { VectorStoreResolver } from "./vectorstores/types.js";

// The admin panel and the browser example ship with the code (src/ or dist/ sits next to them), so they are found
// wherever the server is started from; data paths (registry, documents) stay relative to the working directory.
const APP_ROOT = fileURLToPath(new URL("..", import.meta.url));
const ADMIN_DIR = path.join(APP_ROOT, "admin");
const TEST_FRONTEND_DIR = path.join(APP_ROOT, "test_frontend");

export type AppDependencies = {
  runtimeConfig?: ResolvedConfig;
  registry?: CollectionRegistry;
  jobRunner?: IndexJobRunner;
  /**
   * The installed vector stores; every index is read, written and deleted in its own store.
   * Default: a resolver of the runtime config's stores.
   */
  vectorStores?: VectorStoreResolver;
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
  /**
   * Installs databases and models an admin chooses (/v1/admin/installations). Default: one over this app's registry and
   * vector stores; the server passes its own, which also updates old installs.
   */
  installations?: InstallationService;
  /** Retrieval models an admin adds (/v1/admin/retrieval-models); without it those routes answer 503. */
  localModels?: LocalModelService;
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
    /** Reachability (and a collection's readability) of the Chroma store. */
    checkChromaHealth?: typeof checkChromaHealth;
    /** The same check for every other installed store (default: the same generic check, on that store). */
    checkVectorStoreHealth?: typeof checkChromaHealth;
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
    /** What a model of a service can do (chat, embedding): Ollama's POST /api/show, else the model catalogs. */
    modelKinds?: ModelKindResolver;
  };
  /** Removes a deleted document's chunks from the active index (Chroma). */
  documentIndex?: {
    deleteSourceChunks?: typeof deleteSourceChunks;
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
  app.locals.dependencies = {
    ...deps,
    runtimeConfig,
    // One resolver for the app's routes (the server passes the one its job runner uses too).
    vectorStores: vectorStoresFor(runtimeConfig, deps.vectorStores),
    logEvent,
    rateLimiter,
    adminAuth,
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
        adminCollections: "/v1/admin/collections",
        collections: "/v1/rag/collections",
        query: "/v1/rag/collections/:collectionId/query",
        retrieve: "/v1/rag/collections/:collectionId/retrieve",
        testFrontend: "/test-frontend/",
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
  app.use("/test-frontend", express.static(TEST_FRONTEND_DIR));

async function getReadinessPayload(registry: CollectionRegistry | undefined, context: RequestContext) {
  const healthChecks = deps.healthChecks;
  const observedAt = new Date().toISOString();
  const vectorStores = vectorStoresFor(runtimeConfig, deps.vectorStores);
  const installedStores = describeVectorStores(vectorStores);
  const [storeHealth, registryHealth, tenantCollections] = await Promise.all([
    // Every installed store, at once. Chroma keeps its own check (and its legacy codes and fields).
    Promise.all(installedStores.map((info) => {
      const check = info.kind === "chroma"
        ? healthChecks?.checkChromaHealth ?? checkChromaHealth
        : healthChecks?.checkVectorStoreHealth ?? checkChromaHealth;
      return check(runtimeConfig, { store: vectorStores.get(info.id) }).catch((error: unknown) => ({
        ok: false,
        latencyMs: 0,
        error: error instanceof Error ? error.message : String(error),
      }));
    })),
    checkRegistryHealth(registry),
    registry ? registry.listVisibleCollections(context).catch(() => []) : Promise.resolve([]),
  ]);
  // Which stores hold the tenant's active indexes: only those are needed to answer searches.
  const activeIndexes = new Map<string, number>();
  for (const collection of tenantCollections) {
    const storeId = activeVectorStoreId(collection);
    if (storeId) activeIndexes.set(storeId, (activeIndexes.get(storeId) ?? 0) + 1);
  }
  const storeReports = installedStores.map((info, index) => {
    const health = storeHealth[index]!;
    return {
      id: info.id,
      kind: info.kind,
      label: info.label,
      reachable: health.ok,
      latencyMs: health.latencyMs,
      url: info.location,
      activeCollections: activeIndexes.get(info.id) ?? 0,
      ...(health.ok ? {} : { error: health.error ? redactSecretsInText(health.error, runtimeConfig.vectorStores) : undefined }),
    };
  });
  const chromaIndex = installedStores.findIndex((info) => info.kind === "chroma");
  const chroma = chromaIndex === -1 ? null : storeHealth[chromaIndex]!;
  const chromaUrl = chromaIndex === -1 ? null : redactSecrets(runtimeConfig.chromaUrl);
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

  // One check per installed store. A store that is down blocks only when it holds active indexes of the tenant (their
  // searches fail) or when it is the only store; otherwise it is a warning (new collections and jobs there would fail).
  for (const report of storeReports) {
    const isChroma = report.kind === "chroma";
    const blocking = report.activeCollections > 0 || storeReports.length === 1;
    const where = report.url ? ` at ${report.url}` : "";
    checks.push({
      code: report.reachable
        ? isChroma ? "CHROMA_REACHABLE" : "VECTOR_STORE_REACHABLE"
        : isChroma ? "CHROMA_UNREACHABLE" : "VECTOR_STORE_UNREACHABLE",
      name: isChroma ? "Chroma reachability" : `${report.label} reachability`,
      status: report.reachable ? "pass" : blocking ? "fail" : "warn",
      blocking,
      capabilities: ["retrieve", "query", "index"],
      message: report.reachable
        ? `${report.label} is reachable${where}.`
        : `${report.label} is not reachable${where}. ${report.error ?? ""}`.trim()
          + (blocking ? "" : " No active index of yours is in it; collections and jobs that use it fail until it is back."),
      details: {
        vectorStoreId: report.id,
        url: report.url,
        latencyMs: report.latencyMs,
        error: report.error,
        activeCollections: report.activeCollections,
      },
    });
  }
  // A new install has no database until the setup page installed one: say which step is missing.
  if (storeReports.length === 0) {
    const firstAdminMissing = await adminAuth.setup.isRequired().catch(() => false);
    checks.push({
      code: "NO_VECTOR_STORE",
      name: "Vector database",
      status: "fail",
      blocking: true,
      capabilities: ["retrieve", "query", "index"],
      message: firstAdminMissing
        ? "No vector database is installed yet. First step: open /admin and create the first admin with the setup code the server printed; the setup page then installs the database you choose."
        : "No vector database is installed yet. Next step: open /admin and finish the setup page, which installs the database you choose.",
    });
  }
  // Active indexes in a store that is not installed (any more: .env does not name it) cannot be searched at
  // all (503 VECTOR_STORE_NOT_INSTALLED): like a store that is down while it holds active indexes, it blocks.
  for (const [storeId, activeCollections] of activeIndexes) {
    if (installedStores.some((info) => info.id === storeId)) continue;
    checks.push({
      code: "VECTOR_STORE_NOT_INSTALLED",
      name: `Vector store "${storeId}"`,
      status: "fail",
      blocking: true,
      capabilities: ["retrieve", "query"],
      message: `${activeCollections} of your collections have their active index in vector store "${storeId}", which is not installed on this server: their searches fail until it is installed again or they are re-indexed in an installed store.`,
      details: {
        vectorStoreId: storeId,
        activeCollections,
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
      // The Chroma store's (compatibility; null when Chroma is not installed). Every store: vectorStores.
      chromaUrl,
      chromaLatencyMs: chroma ? chroma.latencyMs : null,
      vectorStores: storeReports,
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
        // Only when Chroma is installed; every store is in vectorStores.
        ...(chroma ? { chroma: { url: chromaUrl, ...chroma, ...(chroma.error ? { error: redactSecretsInText(chroma.error, runtimeConfig.vectorStores) } : {}) } } : {}),
        vectorStores: storeReports.map((report) => ({ id: report.id, ok: report.reachable, latencyMs: report.latencyMs })),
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
      ...(payload.dependencies.chroma ? { chroma: { ok: payload.dependencies.chroma.ok } } : {}),
      chat: { ok: payload.dependencies.chat.ok, configured: payload.dependencies.chat.configured },
    },
    vectorStores: payload.vectorStores,
    config: {
      port: payload.port,
      chatModel: payload.chatModel,
      chatServiceId: payload.chatServiceId,
      chatSource: payload.chatSource,
      chromaUrl: payload.chromaUrl,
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
      // A new install: whoever set it up asks here first, and can only be told the next step.
      const setupStep = anonymous.payload.blockers.find((issue) => issue.code === "NO_VECTOR_STORE")?.message;
      res.status(isStrict && !anonymous.ready ? 503 : 200).json({
        status: anonymous.payload.status,
        ready: anonymous.ready,
        message: setupStep ?? "Sign in to the admin panel for the full report (the public API needs an access key: Settings > Apps & websites).",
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

app.use(notFoundHandler);
app.use(errorHandler);
}
