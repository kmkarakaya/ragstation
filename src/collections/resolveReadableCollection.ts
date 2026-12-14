import type { Request } from "express";
import type { RequestContext } from "../http/requestContext.js";
import type { CollectionRegistry, RagCollection } from "./types.js";
import { chromaVectorStoreAdapter } from "../vectorStores/chroma.js";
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

export async function resolveReadableCollection(
  req: Request,
  deps: { registry: CollectionRegistry },
  runtimeConfig: ResolvedConfig = config,
  options?: {
    timeoutMs?: number;
    abortSignal?: AbortSignal;
    /** The vector store the readability check runs on (tests inject a fake); defaults to the Chroma adapter. */
    vectorStoreAdapter?: VectorStoreAdapter;
    logEvent?: OperationalLogSink;
    /** The job runner's queue position of a job (1 = next), for the COLLECTION_INDEXING details. */
    jobQueuePosition?: (jobId: string) => number | null;
  }
): Promise<RagCollection> {
  const collectionId = Array.isArray(req.params.collectionId) ? req.params.collectionId[0] : req.params.collectionId;
  if (!collectionId || typeof collectionId !== "string") {
    throw new HttpError(400, "INVALID_REQUEST_BODY", "Collection ID is required.");
  }

  const context = req.res?.locals.requestContext as RequestContext;
  if (!context) {
    throw new HttpError(500, "INTERNAL_ERROR", "Request context is missing.");
  }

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
    const adapter = options?.vectorStoreAdapter ?? chromaVectorStoreAdapter(runtimeConfig);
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
