import type { NextFunction, Request, Response } from "express";
import { DEFAULT_TENANT_ID } from "../admin/users.js";
import { auditSafeText, createAuditThrottle, takeLayered } from "./auditThrottle.js";
import type { RequestContext } from "../http/requestContext.js";

export const OPERATIONAL_LOG_STATUSES = ["started", "succeeded", "failed", "rejected", "skipped", "cancelled"] as const;
export type OperationalLogStatus = (typeof OPERATIONAL_LOG_STATUSES)[number];

export type OperationalLogEvent = {
  timestamp?: string;
  requestId?: string;
  tenantId?: string;
  userId?: string;
  collectionId?: string;
  physicalCollection?: string;
  jobId?: string;
  operation: string;
  status: OperationalLogStatus;
  latencyMs?: number;
  errorCode?: string;
  message?: string;
  details?: Record<string, unknown>;
  /** The collection access key a public request used (its id, never the secret). */
  accessKeyId?: string;
  /** The client's address (req.ip, which follows RAG_TRUST_PROXY). */
  clientIp?: string;
};

export type OperationalLogSink = (event: OperationalLogEvent) => void;

export type OperationalLogPersistence = {
  appendOperationalLog?: (event: OperationalLogEvent) => Promise<void>;
};

export const noopLogSink: OperationalLogSink = () => {};

export function createConsoleLogSink(): OperationalLogSink {
  return (event) => {
    console.log(JSON.stringify(normalizeLogEvent(event)));
  };
}

export function createPersistentOperationalLogSink(
  baseSink: OperationalLogSink,
  persistence?: OperationalLogPersistence | null,
): OperationalLogSink {
  if (!persistence?.appendOperationalLog) {
    return baseSink;
  }

  return (event) => {
    const normalizedEvent = normalizeLogEvent(event);

    try {
      baseSink(normalizedEvent);
    } finally {
      void Promise.resolve()
        .then(() => persistence.appendOperationalLog?.(normalizedEvent))
        .catch((error) => {
          try {
            console.error("Failed to persist operational log event", {
              operation: normalizedEvent.operation,
              status: normalizedEvent.status,
              error,
            });
          } catch {
            // Persistence is best-effort only.
          }
        });
    }
  };
}

export function emitOperationalLog(
  sink: OperationalLogSink | undefined,
  event: OperationalLogEvent,
): void {
  const target = sink ?? noopLogSink;
  const normalizedEvent = normalizeLogEvent(event);

  try {
    target(normalizedEvent);
  } catch (error) {
    try {
      console.error("Operational log sink failed", {
        operation: normalizedEvent.operation,
        status: normalizedEvent.status,
        error,
      });
    } catch {
      // Best-effort fallback only; logging must not affect the primary workflow.
    }
  }
}

export function normalizeLogEvent(event: OperationalLogEvent): OperationalLogEvent {
  return {
    ...event,
    timestamp: event.timestamp ?? new Date().toISOString(),
  };
}

export type OperationalHttpLoggerOptions = {
  /** Whether public (/v1/rag) rows get the client's address and user agent (the setting auditClientDetails). */
  recordPublicClientDetails?: () => boolean;
};

/**
 * Who sent a request, as audit log fields: the access key (id in its column, name in details), the website (origin),
 * and the client address. Admin requests always carry the address (who changed what, from where); public requests
 * only when recordPublicClientDetails says so, because there it is an end user's personal data.
 */
export function requestSourceFields(
  context: RequestContext | undefined,
  path: string,
  options: OperationalHttpLoggerOptions = {},
): Pick<OperationalLogEvent, "userId" | "accessKeyId" | "clientIp"> & { details: Record<string, unknown> } {
  const accessKey = context?.accessKey;
  const client = context?.client;
  const isAdmin = path.startsWith("/v1/admin");
  const publicDetails = !isAdmin && (options.recordPublicClientDetails?.() ?? false);
  const details: Record<string, unknown> = {};
  if (accessKey) details.accessKeyName = accessKey.name;
  // A public request without a key or session names whoever its x-user-id header claims: say so.
  if (!isAdmin && !accessKey && context?.userClaimed && !context.signedIn) details.userFromHeader = true;
  if (client?.origin) details.origin = client.origin;
  if (publicDetails && client?.userAgent) details.userAgent = client.userAgent;
  return {
    // A key request has no user: the key column says who it was.
    userId: accessKey ? undefined : context?.userId,
    accessKeyId: accessKey?.id,
    clientIp: isAdmin || publicDetails ? client?.ip : undefined,
    details,
  };
}

export function createOperationalHttpLogger(
  logEvent: OperationalLogSink,
  options: OperationalHttpLoggerOptions = {},
): (req: Request, res: Response, next: NextFunction) => void {
  const refusedAdminThrottle = createAuditThrottle();
  return (req, res, next) => {
    const startedAt = Date.now();
    // Read now: once a mounted router has run, req.path is the path inside that router.
    const fullPath = req.path;
    const target = getHttpOperationTarget(req);
    if (!target) {
      next();
      return;
    }

    let written = false;
    const writeRow = (clientClosed: boolean) => {
      if (written) return;
      written = true;
      // Left out by a flood guard (rate limit): an earlier row of the same client counts it as suppressed.
      if (res.locals.skipAudit) return;
      const context = res.locals.requestContext as RequestContext | undefined;
      // A text/event-stream response is 200 even when the request failed; the error event's status counts. A client
      // that went away before the response ended is 499 (as proxies log it), with what was known by then.
      const statusCode = clientClosed
        ? 499
        : typeof res.locals.streamStatusCode === "number" ? res.locals.streamStatusCode : res.statusCode;
      if (clientClosed) res.locals.errorCode ??= "CLIENT_CLOSED_REQUEST";
      const source = requestSourceFields(context, fullPath, options);
      // An admin request refused for want of a session or role names no user: x-user-id / x-tenant-id are the
      // caller's claims, and would let it put its attempts under someone else or in another tenant.
      const refusedAdmin = fullPath.startsWith("/v1/admin") && !res.locals.adminSessionRecord && statusCode >= 400;
      if (refusedAdmin) {
        // Anyone can send these without signing in: the same flood guard as refused public requests.
        const taken = takeLayered(refusedAdminThrottle, [[`addr:${context?.client?.ip ?? ""}`, 20], ["*", 300]]);
        if (!taken.emit) return;
        if (taken.suppressed > 0) res.locals.auditDetails = { ...(res.locals.auditDetails ?? {}), suppressed: taken.suppressed };
      }
      // The documents did not hold the answer: the request worked (no made-up answer), so the row is not a failure.
      // The reason stays in details.noAnswerReason; GET /v1/admin/audit-log?answered=false finds these questions.
      const noAnswer = !clientClosed && res.locals.auditDetails?.answered === false;
      emitOperationalLog(logEvent, {
        requestId: context?.requestId,
        tenantId: refusedAdmin ? DEFAULT_TENANT_ID : context?.tenantId,
        userId: refusedAdmin ? undefined : source.userId,
        accessKeyId: source.accessKeyId,
        clientIp: source.clientIp,
        collectionId: res.locals.collectionId ?? target.collectionId,
        physicalCollection: res.locals.physicalCollection,
        jobId: res.locals.jobId ?? target.jobId,
        operation: target.operation,
        // A rate-limited request was refused, not attempted.
        status: noAnswer ? "succeeded" : statusCode === 429 ? "rejected" : statusCode >= 400 ? "failed" : "succeeded",
        latencyMs: Date.now() - startedAt,
        errorCode: noAnswer ? undefined : res.locals.errorCode,
        ...(typeof res.locals.errorMessage === "string" ? { message: auditSafeText(res.locals.errorMessage, 500) } : {}),
        details: {
          method: req.method,
          path: fullPath,
          statusCode,
          ...(res.locals.stageStream ? { stream: true } : {}),
          ...source.details,
          ...(res.locals.auditDetails ?? {}),
          ...(noAnswer && res.locals.errorCode ? { noAnswerReason: res.locals.errorCode } : {}),
          ...(clientClosed ? { cause: "client_closed" } : {}),
        },
      });
    };
    res.on("finish", () => writeRow(false));
    // No finish when the client went away first (the response could not be completed).
    res.on("close", () => writeRow(!res.writableFinished));

    next();
  };
}

export function getHttpOperationTarget(req: Request): { operation: string; collectionId?: string; jobId?: string } | null {
  if (req.method === "POST") {
    const ragMatch = /^\/v1\/rag\/collections\/([^/]+)\/(query|retrieve)$/.exec(req.path);
    if (ragMatch) {
      return {
        collectionId: decodeURIComponent(ragMatch[1] ?? ""),
        operation: ragMatch[2] ?? "rag",
      };
    }

    const tryMatch = /^\/v1\/admin\/collections\/([^/]+)\/try$/.exec(req.path);
    if (tryMatch) {
      return {
        collectionId: decodeURIComponent(tryMatch[1] ?? ""),
        operation: "try",
      };
    }

    const reindexMatch = /^\/v1\/admin\/collections\/([^/]+)\/reindex$/.exec(req.path);
    if (reindexMatch) {
      return {
        collectionId: decodeURIComponent(reindexMatch[1] ?? ""),
        operation: "reindex",
      };
    }

    if (/^\/v1\/admin\/embedding-services$/.test(req.path)) {
      return { operation: "embedding_service_create" };
    }

    if (/^\/v1\/admin\/chat-services$/.test(req.path)) {
      return { operation: "chat_service_create" };
    }

    if (/^\/v1\/admin\/retrieval-models$/.test(req.path)) {
      return { operation: "retrieval_model_add" };
    }

    if (/^\/v1\/admin\/retrieval-models\/[^/]+\/[^/]+\/retry$/.test(req.path)) {
      return { operation: "retrieval_model_retry" };
    }

    const uploadMatch = /^\/v1\/admin\/collections\/([^/]+)\/files$/.exec(req.path);
    if (uploadMatch) {
      return {
        collectionId: decodeURIComponent(uploadMatch[1] ?? ""),
        operation: "document_upload",
      };
    }

    const evalRunCancelMatch = /^\/v1\/admin\/collections\/([^/]+)\/evaluation\/runs\/[^/]+\/cancel$/.exec(req.path);
    if (evalRunCancelMatch) {
      return {
        collectionId: decodeURIComponent(evalRunCancelMatch[1] ?? ""),
        operation: "evaluation_run_cancel",
      };
    }

    const evalRunStartMatch = /^\/v1\/admin\/collections\/([^/]+)\/evaluation\/runs$/.exec(req.path);
    if (evalRunStartMatch) {
      return {
        collectionId: decodeURIComponent(evalRunStartMatch[1] ?? ""),
        operation: "evaluation_run_start",
      };
    }

    if (/^\/v1\/admin\/collections$/.test(req.path)) {
      return { operation: "collection_create" };
    }

    const accessKeyCreateMatch = /^\/v1\/admin\/collections\/([^/]+)\/access-keys$/.exec(req.path);
    if (accessKeyCreateMatch) {
      return {
        collectionId: decodeURIComponent(accessKeyCreateMatch[1] ?? ""),
        operation: "access_key_create",
      };
    }

    const jobCancelMatch = /^\/v1\/admin\/jobs\/([^/]+)\/cancel$/.exec(req.path);
    if (jobCancelMatch) {
      return {
        jobId: decodeURIComponent(jobCancelMatch[1] ?? ""),
        operation: "job_cancel",
      };
    }

    if (/^\/v1\/admin\/users$/.test(req.path)) {
      return { operation: "user_create" };
    }

    if (/^\/v1\/admin\/setup$/.test(req.path)) {
      return { operation: "admin_setup" };
    }

    const jobDeleteMatch = /^\/v1\/admin\/jobs\/bulk-delete$/.exec(req.path);
    if (jobDeleteMatch) {
      return {
        operation: "job_delete_batch",
      };
    }
  }

  if (req.method === "PATCH") {
    const collectionMatch = /^\/v1\/admin\/collections\/([^/]+)$/.exec(req.path);
    if (collectionMatch) {
      return {
        collectionId: decodeURIComponent(collectionMatch[1] ?? ""),
        operation: "collection_update",
      };
    }

    // Taking a document out of search changes what every searcher finds, so it is recorded like an upload or a
    // delete. The row names the collection only, never the document. One path segment, like every other branch
    // here and like the route itself: Express does not decode req.path, so a folder collection's nested document
    // arrives URL-encoded ("policies%2F2024%2Fleave.md") and is one segment; a name sent with raw slashes never
    // reaches the route (the router answers 404) and is not this operation.
    const fileMatch = /^\/v1\/admin\/collections\/([^/]+)\/files\/([^/]+)$/.exec(req.path);
    if (fileMatch) {
      return {
        collectionId: decodeURIComponent(fileMatch[1] ?? ""),
        operation: "document_search_update",
      };
    }
  }

  // The key's collection is set by the route (res.locals.collectionId), so the entry shows in its activity log.
  if (req.method === "PATCH" && /^\/v1\/admin\/access-keys\/[^/]+$/.test(req.path)) {
    return { operation: "access_key_update" };
  }

  if (req.method === "PATCH" && /^\/v1\/admin\/embedding-services\/[^/]+$/.test(req.path)) {
    return { operation: "embedding_service_update" };
  }

  if (req.method === "PATCH" && /^\/v1\/admin\/chat-services\/[^/]+$/.test(req.path)) {
    return { operation: "chat_service_update" };
  }

  if (req.method === "PUT" && /^\/v1\/admin\/chat-settings\/?$/.test(req.path)) {
    return { operation: "chat_settings_update" };
  }

  if (req.method === "PUT" && /^\/v1\/admin\/chat-settings\/system-prompt\/?$/.test(req.path)) {
    return { operation: "chat_system_prompt_update" };
  }

  if (req.method === "PATCH" && /^\/v1\/admin\/users\/[^/]+$/.test(req.path)) {
    return { operation: "user_update" };
  }

  if (req.method === "PUT" && /^\/v1\/admin\/account\/password$/.test(req.path)) {
    return { operation: "password_change" };
  }

  const evalQuestionsMatch = /^\/v1\/admin\/collections\/([^/]+)\/evaluation\/questions$/.exec(req.path);
  if (req.method === "PUT" && evalQuestionsMatch) {
    return {
      collectionId: decodeURIComponent(evalQuestionsMatch[1] ?? ""),
      operation: "evaluation_questions_replace",
    };
  }

  if (req.method === "PUT" && /^\/v1\/admin\/settings$/.test(req.path)) {
    return { operation: "settings_update" };
  }

  if (req.method === "DELETE") {
    const evalRunDeleteMatch = /^\/v1\/admin\/collections\/([^/]+)\/evaluation\/runs\/[^/]+$/.exec(req.path);
    if (evalRunDeleteMatch) {
      return {
        collectionId: decodeURIComponent(evalRunDeleteMatch[1] ?? ""),
        operation: "evaluation_run_delete",
      };
    }

    if (/^\/v1\/admin\/embedding-services\/[^/]+$/.test(req.path)) {
      return { operation: "embedding_service_delete" };
    }

    if (/^\/v1\/admin\/chat-services\/[^/]+$/.test(req.path)) {
      return { operation: "chat_service_delete" };
    }

    if (/^\/v1\/admin\/retrieval-models\/[^/]+\/[^/]+$/.test(req.path)) {
      return { operation: "retrieval_model_delete" };
    }

    if (/^\/v1\/admin\/chat-settings\/?$/.test(req.path)) {
      return { operation: "chat_settings_reset" };
    }

    if (/^\/v1\/admin\/chat-settings\/system-prompt\/?$/.test(req.path)) {
      return { operation: "chat_system_prompt_reset" };
    }

    if (/^\/v1\/admin\/access-keys\/[^/]+$/.test(req.path)) {
      return { operation: "access_key_delete" };
    }

    if (/^\/v1\/admin\/users\/[^/]+$/.test(req.path)) {
      return { operation: "user_delete" };
    }

    const documentMatch = /^\/v1\/admin\/collections\/([^/]+)\/files\/([^/]+)$/.exec(req.path);
    if (documentMatch) {
      return {
        collectionId: decodeURIComponent(documentMatch[1] ?? ""),
        operation: "document_delete",
      };
    }

    const collectionMatch = /^\/v1\/admin\/collections\/([^/]+)$/.exec(req.path);
    if (collectionMatch) {
      return {
        collectionId: decodeURIComponent(collectionMatch[1] ?? ""),
        operation: "delete",
      };
    }

    const jobMatch = /^\/v1\/admin\/jobs\/([^/]+)$/.exec(req.path);
    if (jobMatch) {
      return {
        jobId: decodeURIComponent(jobMatch[1] ?? ""),
        operation: "job_delete",
      };
    }
  }

  return null;
}
