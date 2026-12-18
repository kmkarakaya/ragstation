import type { Request } from "express";
import type { RequestContext } from "../http/requestContext.js";
import type { CollectionRegistry, RagCollection } from "./types.js";
import { vectorStoreAdapterFor } from "../vectorStores/index.js";
import type { VectorStoreAdapter } from "../vectorStores/types.js";
import { HttpError } from "../http/errors.js";
import { assertCollectionReadable, RagQueryError } from "../rag.js";
import { config, type ResolvedConfig } from "../config.js";
import { emitOperationalLog, type OperationalLogSink } from "../observability/logger.js";

/**
 * The tenant's collection, or the error every /v1/rag route answers with: 403 COLLECTION_FORBIDDEN when the id
 * belongs to another tenant, 404 COLLECTION_NOT_FOUND otherwise (both with details.collectionId).
 */
export async function requireVisibleRagCollection(
  registry: CollectionRegistry,
  context: RequestContext,
  collectionId: string,
): Promise<RagCollection> {
  // A request with an access key reads only the key's collection; any other is "not found" (not revealed).
  if (context.accessKey && context.accessKey.collectionId !== collectionId) {
    throw new HttpError(404, "COLLECTION_NOT_FOUND", `Collection not found: ${collectionId}`, { collectionId });
  }
  const collection = await registry.getVisibleCollection(context, collectionId);
  if (collection) return collection;
  if (await registry.collectionExists(collectionId)) {
    throw new HttpError(403, "COLLECTION_FORBIDDEN", `Collection access forbidden: ${collectionId}`, { collectionId });
  }
  throw new HttpError(404, "COLLECTION_NOT_FOUND", `Collection not found: ${collectionId}`, { collectionId });
}

/**
 * The collections a /v1/rag request may list: the tenant's, and with an access key only the key's own
 * (the same rule `requireVisibleRagCollection` applies to one id).
 */
export async function listVisibleRagCollections(
  registry: CollectionRegistry,
  context: RequestContext,
): Promise<RagCollection[]> {
  const visible = await registry.listVisibleCollections(context);
  return context.accessKey
    ? visible.filter((collection) => collection.id === context.accessKey!.collectionId)
    : visible;
}

/** What the readability check of a collection may use. */
export type ReadableCollectionOptions = {
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  /** The vector store the readability check runs on (tests inject a fake); defaults to the one RAG_VECTOR_STORE names. */
  vectorStoreAdapter?: VectorStoreAdapter;
  logEvent?: OperationalLogSink;
  /** The job runner's queue position of a job (1 = next), for the COLLECTION_INDEXING details. */
  jobQueuePosition?: (jobId: string) => number | null;
};

/** The readable collection of a route with `:collectionId`: the id and the caller come from the Express request. */
export async function resolveReadableCollection(
  req: Request,
  deps: { registry: CollectionRegistry },
  runtimeConfig: ResolvedConfig = config,
  options?: ReadableCollectionOptions,
): Promise<RagCollection> {
  const collectionId = Array.isArray(req.params.collectionId) ? req.params.collectionId[0] : req.params.collectionId;
  if (!collectionId || typeof collectionId !== "string") {
    throw new HttpError(400, "INVALID_REQUEST_BODY", "Collection ID is required.");
  }

  const context = req.res?.locals.requestContext as RequestContext;
  if (!context) {
    throw new HttpError(500, "INTERNAL_ERROR", "Request context is missing.");
  }

  return resolveReadableCollectionById(collectionId, context, deps, runtimeConfig, options);
}

/**
 * A collection the caller may see, with an active index the vector store can read, or the error a search answers
 * with: an HttpError (COLLECTION_NOT_FOUND, COLLECTION_FORBIDDEN, COLLECTION_INDEXING, COLLECTION_NOT_READY,
 * COLLECTION_STORAGE_INCONSISTENT when the store lost the index) or a RagQueryError from the readability check
 * (MODEL_BACKPRESSURE when the store cannot be reached, COLLECTION_STORAGE_INCONSISTENT when the check timed out).
 * Takes the id and the caller as values, so it needs no Express request.
 */
export async function resolveReadableCollectionById(
  collectionId: string,
  context: RequestContext,
  deps: { registry: CollectionRegistry },
  runtimeConfig: ResolvedConfig = config,
  options?: ReadableCollectionOptions,
): Promise<RagCollection> {
  let collection = await requireVisibleRagCollection(deps.registry, context, collectionId);

  if (!collection.activePhysicalCollection) {
    // Only a queued or running job means "indexing, try again later" (503). Without one (never indexed, or the first
    // job was cancelled or failed) nothing is on its way: 404 COLLECTION_NOT_READY, so clients do not retry forever.
    // A registry error here is a server error, not a reason to tell the client to re-index.
    const mayBeIndexing = collection.status === "creating" || collection.status === "indexing";
    const job = mayBeIndexing ? await deps.registry.getActiveJobForCollection(context, collectionId) : null;
    if (job && (job.status === "queued" || job.status === "running")) {
      // Says whether the first index job is running or still waiting for a slot (and its place in the queue).
      const queuePosition = job.status === "queued" ? options?.jobQueuePosition?.(job.id) ?? null : null;
      throw new HttpError(503, "COLLECTION_INDEXING", "Collection has no active indexed version yet and is currently indexing. Try again when the index job finishes.", {
        collectionId,
        jobStatus: job.status,
        queuePosition,
      });
    }
    // The first job may have finished between the two reads: read again before answering "not ready".
    const latest = mayBeIndexing ? await deps.registry.getVisibleCollection(context, collectionId) : null;
    if (!latest?.activePhysicalCollection) {
      throw new HttpError(404, "COLLECTION_NOT_READY", "Collection has no active indexed version yet. Re-index it to make it searchable.", { collectionId });
    }
    collection = latest;
  }
  const activePhysicalCollection = collection.activePhysicalCollection as string;

  try {
    const adapter = options?.vectorStoreAdapter ?? vectorStoreAdapterFor(runtimeConfig);
    // The same mapping every other readability check gets (a timeout stays the 503 it always was, never a 500).
    await assertCollectionReadable((checkInput) => adapter.assertReadable(checkInput), {
      name: activePhysicalCollection,
      timeoutMs: options?.timeoutMs,
      abortSignal: options?.abortSignal,
    });
  } catch (error) {
    // The check answered a collection the store has lost as COLLECTION_NOT_FOUND (the typed CollectionNotFoundError
    // of the adapter, mapped in src/rag.ts). The registry's own "Collection not found" errors never come from here:
    // they are raised before this `try`, by `requireVisibleRagCollection` and the reads above, and are answered as
    // the registry's errors are. A check is a code test, never a message test: a message is not a contract.
    if (error instanceof RagQueryError && error.code === "COLLECTION_NOT_FOUND") {
      emitOperationalLog(options?.logEvent, {
        tenantId: collection.tenantId,
        collectionId,
        physicalCollection: collection.activePhysicalCollection,
        operation: "collection_readiness",
        status: "failed",
        errorCode: "COLLECTION_STORAGE_INCONSISTENT",
        message: "Active physical collection is missing in the vector store.",
      });
      throw new HttpError(503, "COLLECTION_STORAGE_INCONSISTENT", "Active physical collection is missing in the vector store.", {
        collectionId,
        physicalCollection: collection.activePhysicalCollection,
      });
    }
    throw error;
  }

  return collection;
}
