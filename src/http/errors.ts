import type { NextFunction, Request, Response } from "express";
import type { RequestContext } from "./requestContext.js";
import { MetadataFilterError } from "../metadataFilter.js";
import { RagQueryError, vectorStoreErrorToRagQueryError } from "../rag.js";

export type ApiErrorCode =
  | "INVALID_REQUEST_BODY"
  | "RETRIEVAL_MODEL_NOT_SUPPORTED"
  | "RETRIEVAL_MODEL_NOT_FOUND"
  | "RETRIEVAL_MODEL_EXISTS"
  | "RETRIEVAL_MODEL_IN_USE"
  | "RETRIEVAL_MODEL_STATE_CONFLICT"
  | "MODEL_HUB_UNREACHABLE"
  | "NOT_ENOUGH_DISK_SPACE"
  | "COLLECTION_FORBIDDEN"
  | "COLLECTION_NOT_FOUND"
  | "COLLECTION_NOT_READY"
  | "COLLECTION_INDEX_ALREADY_RUNNING"
  | "COLLECTION_FILES_READ_ONLY"
  | "COLLECTION_SOURCE_FIXED"
  | "INVALID_SOURCE_FOLDER"
  | "SOURCE_FOLDERS_NOT_CONFIGURED"
  | "NO_RELEVANT_CONTEXT"
  | "ANSWER_NOT_IN_RETRIEVED_CONTEXT"
  | "COLLECTION_INDEXING"
  | "COLLECTION_STORAGE_INCONSISTENT"
  | "MODEL_BACKPRESSURE"
  | "INVALID_JOB_STATUS"
  | "UNAVAILABLE_MODEL"
  | "EMBEDDING_PROVIDER_NOT_CONFIGURED"
  | "DEFAULT_EMBEDDING_MODEL_MISSING"
  | "DEFAULT_EMBEDDING_SERVICE_MISSING"
  | "DEFAULT_RERANK_MODEL_MISSING"
  | "EMBEDDING_PROVIDER_UNREACHABLE"
  | "EMBEDDING_PROVIDER_ERROR"
  | "EMBEDDING_DIMENSION_MISMATCH"
  | "METADATA_FILTER_NEEDS_REINDEX"
  | "INVALID_METADATA_FILTER"
  | "RATE_LIMIT_EXCEEDED"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "EMPTY_MODEL_RESPONSE"
  | "CHAT_NOT_CONFIGURED"
  | "CHAT_PROVIDER_UNREACHABLE"
  | "CHAT_PROVIDER_ERROR"
  | "ROUTE_NOT_FOUND"
  | "FILE_TOO_LARGE"
  | "TOO_MANY_FILES"
  | "UNSUPPORTED_FILE"
  | "DOCUMENT_NOT_FOUND"
  | "SEARCH_FILES_TOO_MANY"
  | "SEARCH_FILES_NOT_FOUND"
  | "SEARCH_FILES_ROOT_MISMATCH"
  | "PASSAGE_NOT_FOUND"
  | "EMBEDDING_SERVICE_NOT_FOUND"
  | "EMBEDDING_SERVICE_IN_USE"
  | "EMBEDDING_SERVICE_READ_ONLY"
  | "CHAT_SERVICE_NOT_FOUND"
  | "CHAT_SERVICE_IN_USE"
  | "CHAT_MODEL_MISSING"
  | "ACCESS_KEY_INVALID"
  | "ACCESS_KEY_REQUIRED"
  | "ACCESS_KEY_ORIGIN_NOT_ALLOWED"
  | "ACCESS_KEY_NOT_FOUND"
  | "CLIENT_CLOSED_REQUEST"
  | "SETUP_DONE"
  | "SETUP_CODE_INVALID"
  | "USER_EXISTS"
  | "USER_NOT_FOUND"
  | "LAST_ADMIN"
  | "PASSWORD_INVALID"
  | "EVALUATION_RUN_REFUSED"
  | "EVALUATION_RUN_NOT_FOUND"
  | "EVALUATION_RUN_ACTIVE"
  | "EVALUATION_RUN_NOT_ACTIVE"
  | "INTERNAL_ERROR";

export type ApiErrorResponse = {
  error: string;
  code: ApiErrorCode;
  message: string;
  /** The HTTP status of the error; also in a text/event-stream `error` event, where the response itself is 200. */
  status: number;
  requestId?: string;
  details?: Record<string, unknown>;
};

/** An error as the API answers it: status, extra headers (Retry-After) and the error envelope. */
export type ApiErrorReply = {
  statusCode: number;
  headers: Record<string, string>;
  body: ApiErrorResponse;
};

export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: ApiErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: ApiErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

function errorReply(input: {
  statusCode: number;
  error: string;
  code: ApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
  context?: RequestContext;
  retryAfterSeconds?: number;
}): ApiErrorReply {
  return {
    statusCode: input.statusCode,
    headers: input.retryAfterSeconds !== undefined ? { "Retry-After": String(input.retryAfterSeconds) } : {},
    body: {
      error: input.error,
      code: input.code,
      message: input.message,
      status: input.statusCode,
      requestId: input.context?.requestId,
      details: input.details,
    },
  };
}

/** Errors whose text is not ours: an internal error (paths, SQL) or a provider's own words (may echo the prompt). */
const UNLOGGED_MESSAGE_CODES: ReadonlySet<string> = new Set(["INTERNAL_ERROR", "CHAT_PROVIDER_ERROR", "EMBEDDING_PROVIDER_ERROR"]);

/** The message an audit row keeps for an error reply: the client's message, or none for UNLOGGED_MESSAGE_CODES. */
export function auditErrorMessage(code: string, message: string): string | undefined {
  return UNLOGGED_MESSAGE_CODES.has(code) ? undefined : message;
}

function writeErrorReply(res: Response, reply: ApiErrorReply): void {
  res.locals.errorCode = reply.body.code;
  // The audit row's message: what the client was told (service keys are already redacted), see auditErrorMessage.
  res.locals.errorMessage = auditErrorMessage(reply.body.code, reply.body.message);
  for (const [name, value] of Object.entries(reply.headers)) res.setHeader(name, value);
  res.status(reply.statusCode).json(reply.body);
}

export function sendErrorResponse(
  res: Response,
  input: {
    statusCode: number;
    error: string;
    code: ApiErrorCode;
    message: string;
    details?: Record<string, unknown>;
    context?: RequestContext;
  },
): void {
  writeErrorReply(res, errorReply(input));
}

export function notFoundHandler(req: Request, res: Response): void {
  sendErrorResponse(res, {
    statusCode: 404,
    error: "Route not found",
    code: "ROUTE_NOT_FOUND",
    message: `No route matches ${req.method} ${req.path}.`,
    context: res.locals.requestContext as RequestContext | undefined,
  });
}

/**
 * Turns any error into the API's answer. The central errorHandler and the text/event-stream `error` event both
 * use it, so an error looks the same in both modes.
 */
export function buildErrorReply(error: unknown, context?: RequestContext): ApiErrorReply {
  if (error instanceof HttpError) {
    return errorReply({
      statusCode: error.statusCode,
      error: "Request failed",
      code: error.code,
      message: error.message,
      details: error.details,
      context,
    });
  }

  // Handle generic errors with code property matching ApiErrorCode (e.g. from startReindexJob)
  if (
    error instanceof Error &&
    "code" in error &&
    typeof (error as any).code === "string" &&
    (error as any).code === "COLLECTION_INDEX_ALREADY_RUNNING"
  ) {
    return errorReply({
      statusCode: 409,
      error: "Job Error",
      code: "COLLECTION_INDEX_ALREADY_RUNNING",
      message: error.message,
      context,
    });
  }

  // A metadata filter condition the caller wrote: the error's own message is worded for the caller from the
  // caller's own filter ("metadata.year.gte must be a number"), so it is the answer's message, as an HttpError's
  // is. Mapped here, once: the HTTP routers, the stage stream's `error` event and the MCP tools' `toolError` all
  // answer a refused filter through this function, with the same code and the same words.
  if (error instanceof MetadataFilterError) {
    return errorReply({
      statusCode: 400,
      error: "Request failed",
      code: "INVALID_METADATA_FILTER",
      message: error.message,
      context,
    });
  }

  // A vector store error that reaches the API unmapped — a physical collection the store lost while the request
  // ran, say — is converted here, once: every answer (the central handler and the stream's `error` event) goes
  // through this function, so a caller of a `VectorStoreAdapter` cannot forget to map it. See src/rag.ts.
  const ragError = error instanceof RagQueryError
    ? error
    : vectorStoreErrorToRagQueryError(error, { stage: "during-request", collectionName: "" });
  if (ragError) {
    return errorReply({
      statusCode: ragError.statusCode,
      error: "RAG query failed",
      code: ragError.code as unknown as ApiErrorCode,
      message: ragError.message,
      details: ragError.details,
      context,
      retryAfterSeconds: ragError.retryAfterSeconds,
    });
  }

  const message = error instanceof Error ? error.message : "Unknown error";
  return errorReply({
    statusCode: 500,
    error: "Internal server error",
    code: "INTERNAL_ERROR",
    message,
    context,
  });
}

export function errorHandler(
  error: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (res.headersSent) {
    next(error);
    return;
  }

  writeErrorReply(res, buildErrorReply(error, res.locals.requestContext as RequestContext | undefined));
}
