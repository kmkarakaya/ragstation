import type { Request } from "express";
import type { RequestContext } from "../http/requestContext.js";
import type { CollectionRegistry, RagCollection } from "./types.js";
import { assertChromaCollectionReadable } from "./chromaCollections.js";
import { HttpError } from "../http/errors.js";
import { config, type ResolvedConfig } from "../config.js";
import { emitOperationalLog, type OperationalLogSink } from "../observability/logger.js";
import { isRagQueryError } from "../rag.js";
import { isVectorStoreError } from "../vectorstores/errors.js";
import { vectorStoresFor } from "../vectorstores/resolver.js";
import { LEGACY_VECTOR_STORE_ID } from "../vectorstores/settings.js";
import type { VectorStore, VectorStoreResolver } from "../vectorstores/types.js";
import { activeVectorStoreId } from "./indexState.js";

/**
 * The store that holds the collection's active index. One that is not installed (any more) is a server configuration
 * state: 503 VECTOR_STORE_NOT_INSTALLED with details.vectorStoreId, never a 500.
 */
export function resolveActiveVectorStore(
  vectorStores: VectorStoreResolver,
  collection: Pick<RagCollection, "id" | "activeVectorStoreId" | "activePhysicalCollection">,
): VectorStore {
  const storeId = activeVectorStoreId(collection) ?? LEGACY_VECTOR_STORE_ID;
  try {
    return vectorStores.get(storeId);
  } catch (error) {
    if (!isVectorStoreError(error, "not_configured")) throw error;
    throw new HttpError(
      503,
      "VECTOR_STORE_NOT_INSTALLED",
      `The active index of collection ${collection.id} is in vector store "${storeId}", which is not installed on this server. `
        + `Install it in the admin panel (Settings), or choose an installed store and re-index the collection.`,
      { collectionId: collection.id, vectorStoreId: storeId },
    );
  }
}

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
  /** `vectorStores`: the installed stores (default: the runtime config's). */
  deps: { registry: CollectionRegistry; vectorStores?: VectorStoreResolver },
  runtimeConfig: ResolvedConfig = config,
  options?: {
    timeoutMs?: number;
    abortSignal?: AbortSignal;
    assertChromaCollectionReadable?: typeof assertChromaCollectionReadable;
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
  // The active index is read from its own store (a not-installed one is a 503 with its id).
  const store = resolveActiveVectorStore(vectorStoresFor(runtimeConfig, deps.vectorStores), collection);

  try {
    const assertFn = options?.assertChromaCollectionReadable ?? assertChromaCollectionReadable;
    await assertFn({
      name: activePhysicalCollection,
      runtimeConfig,
      timeoutMs: options?.timeoutMs,
      abortSignal: options?.abortSignal,
      store,
    });
  } catch (error) {
    // Typed, never a message match: a timeout's message can echo a physical name with "404" in its timestamp.
    if ((isRagQueryError(error) && error.code === "COLLECTION_NOT_FOUND") || isVectorStoreError(error, "not_found")) {
      emitOperationalLog(options?.logEvent, {
        tenantId: collection.tenantId,
        collectionId,
        physicalCollection: collection.activePhysicalCollection,
        operation: "collection_readiness",
        status: "failed",
        errorCode: "COLLECTION_STORAGE_INCONSISTENT",
        message: `Active physical collection is missing in its vector store (${store.id}).`,
      });
      throw new HttpError(503, "COLLECTION_STORAGE_INCONSISTENT", `Active physical collection is missing in its vector store (${store.id}).`, {
        collectionId,
        physicalCollection: collection.activePhysicalCollection,
        vectorStoreId: store.id,
      });
    }
    throw error;
  }

  return collection;
}
