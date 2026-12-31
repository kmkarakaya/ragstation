import type { NextFunction, Request, Response } from "express";
import type { AppDependencies } from "../app.js";
import type { ResolvedConfig } from "../config.js";
import type { RagCollection } from "../collections/types.js";
import { questionAuditDetails, searchCollection } from "../collections/searchCollection.js";
import { activeEmbeddingTarget } from "../embeddings/index.js";
import { resolveEmbeddingTarget } from "../embeddings/services.js";
import { resolveSearchFiles } from "../documents/searchFiles.js";
import { normalizeMetadataFilter } from "../metadataFilter.js";
import { auditSafeText } from "../observability/auditThrottle.js";
import { openStageStream, wantsStageStream, type StageStream } from "./stageStream.js";
import type { RequestContext } from "./requestContext.js";

/**
 * The one retrieval pipeline of the server: what `POST /v1/rag/collections/:id/retrieve` runs for any caller, and
 * what `POST /v1/admin/collections/:id/try` runs for a signed-in panel user (src/http/tryRoutes.ts). The callers
 * differ only in how the collection was resolved (an access key's visibility or the admin session's) and in the
 * collection object they hand over — a try's copy carries the trial settings. Everything from here on is one
 * implementation: the embedding the active index was built with, the documents the request narrows to, the
 * metadata conditions, the stage stream, the audit row and the search itself (searchCollection), and the shape
 * of the answer.
 *
 * Never throws synchronously for a request error: errors found before the stream opens are normal HTTP errors
 * (next), errors after it opens are the stream's error event — the same contract /retrieve has always had.
 */
export async function executeRetrieveSearch(input: {
  req: Request;
  res: Response;
  next: NextFunction;
  deps: Pick<AppDependencies, "registry" | "keywordIndex" | "vectorStoreAdapter" | "ragHandlers">;
  runtimeConfig: ResolvedConfig;
  /** A readable collection (already resolved and verified); a try's copy carries the trial settings. */
  collection: RagCollection;
  question: string;
  k?: number;
  files?: string[];
  metadata?: Record<string, unknown>;
  /** More for the request's one audit row (a try's overrides), beside the question, files and metadata filter. */
  auditExtras?: Record<string, unknown>;
  /** The request's abort signal (the caller created it for the resolution already); a new one when absent. */
  abortSignal?: AbortSignal;
  requestStartedAt: number;
}): Promise<void> {
  const { req, res, next, deps, runtimeConfig, collection, question } = input;
  let stream: StageStream | null = null;
  try {
    const context = res.locals.requestContext as RequestContext;
    const abortSignal = input.abortSignal ?? createRequestAbortSignal(req, res);

    // Reads always use the embedding the active index was built with (and its service), never the default.
    const embedding = await resolveEmbeddingTarget({
      registry: deps.registry,
      runtimeConfig,
      context,
      target: activeEmbeddingTarget(collection),
    });
    res.locals.collectionId = collection.id;
    res.locals.physicalCollection = collection.activePhysicalCollection;

    // The documents this search reads: the request's names, checked against the collection's document list and
    // turned into the paths the chunks store. Before the stream opens, so a name that is not there is a 400 in
    // both modes, not an error event of a stream that already started.
    const searched = input.files
      ? await resolveSearchFiles({ runtimeConfig, collection, files: input.files })
      : undefined;
    // The metadata conditions the chunks must satisfy, validated and translated to the stored keys. Like the file
    // names above, before the stream opens: a malformed condition is a 400 in both modes, not an error event of a
    // stream that already started.
    const metadataFilter = normalizeMetadataFilter(input.metadata);
    if (wantsStageStream(req)) stream = openStageStream(res);

    // What the search learns goes into this request's one audit row (written by the request log, also on failure).
    const audit = questionAuditDetails(question, runtimeConfig);
    // Which documents were searched, so an operator can tell a filtered search from a whole-collection one.
    if (searched) audit.files = searched.files.map((name) => auditSafeText(name, 255));
    // The audit row keeps the request's own field paths (already bounded: few keys, short values), not the hashed
    // keys the search runs on.
    if (metadataFilter && input.metadata) audit.metadataFilter = input.metadata;
    if (input.auditExtras) Object.assign(audit, input.auditExtras);
    res.locals.auditDetails = audit;

    // The resolution already checked that the active physical collection is readable in the vector store.
    // `k` wins over the collection's retrievalK (or a try's overridden one), which searchCollection applies.
    const { k, result } = await searchCollection(question, {
      collection,
      embedding,
      k: input.k,
      sourceFiles: searched,
      metadataFilter,
      runtimeConfig,
      context,
      abortSignal,
      audit,
      onStage: stream?.stage,
      requestStartedAt: input.requestStartedAt,
      keywordIndex: deps.keywordIndex,
      vectorStoreAdapter: deps.vectorStoreAdapter,
      retrieve: deps.ragHandlers?.retrieveSources,
    });

    sendRetrieveResult(res, stream, context, {
      question,
      k,
      ...(searched ? { files: searched.files } : {}),
      sourceCount: result.sources.length,
      ...result,
      collectionId: collection.id,
      collectionDisplayName: collection.displayName,
      activeVersion: collection.activeVersion,
      embeddingProvider: embedding.provider,
      embeddingModel: embedding.model,
      ...(embedding.serviceId ? { embeddingServiceId: embedding.serviceId } : {}),
    });
  } catch (error) {
    if (stream) stream.fail(error);
    else next(error);
  }
}

/**
 * Fields a request with an access key does not get: which services and models serve the collection, and its index
 * version. A key is publishable (anyone who opens a page that uses it can read these answers) and apps do not need
 * them; the tenant's own clients (admin panel, sessions, header requests) still get them.
 */
const SERVICE_DETAIL_FIELDS = ["activeVersion", "chatModel", "chatServiceId", "embeddingProvider", "embeddingModel", "embeddingServiceId"] as const;

function forCaller(context: RequestContext, body: Record<string, unknown>): Record<string, unknown> {
  if (!context.accessKey) return body;
  const trimmed = { ...body };
  for (const field of SERVICE_DETAIL_FIELDS) delete trimmed[field];
  return trimmed;
}

export function createRequestAbortSignal(req: Request, res: Response): AbortSignal {
  const controller = new AbortController();

  req.on("aborted", () => controller.abort());
  res.on("close", () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  });

  return controller.signal;
}

/** The same body as JSON, or as the stream's final `result` event. */
function sendRetrieveResult(res: Response, stream: StageStream | null, context: RequestContext, body: Record<string, unknown>): void {
  const payload = forCaller(context, body);
  if (stream) stream.result(payload);
  else res.json(payload);
}
