import type { CollectionRegistry } from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { deletePhysicalChromaCollection } from "../collections/chromaCollections.js";
import { isVectorStoreError } from "../vectorstores/errors.js";
import { vectorStoresFor } from "../vectorstores/resolver.js";
import { LEGACY_VECTOR_STORE_ID } from "../vectorstores/settings.js";
import type { VectorStore, VectorStoreResolver } from "../vectorstores/types.js";
import { emitOperationalLog, type OperationalLogSink } from "../observability/logger.js";
import type { KeywordIndex } from "../keywordIndex/index.js";

export type DeletePhysicalCollectionFn = (input: {
  name: string;
  runtimeConfig: ResolvedConfig;
  /** The store the index is in (its record's vectorStoreId). */
  store?: VectorStore;
}) => Promise<void>;

/**
 * Deletes the indexes whose records are due (see listDuePhysicalCollectionsForCleanup), each in its own store:
 * retired ones after their retention, and once what a failed build may have left (the build removes its half-built
 * index itself, but not when its store was unreachable or the process died). A retired record becomes `deleted`; a
 * failed build's record stays `failed_build` with the job's error. Returns how many were cleaned up.
 */
export async function cleanupRetiredPhysicalCollections(input: {
  registry: CollectionRegistry;
  runtimeConfig: ResolvedConfig;
  now?: Date;
  limit?: number;
  log?: (message: string) => void;
  logEvent?: OperationalLogSink;
  deletePhysicalCollection?: DeletePhysicalCollectionFn;
  /** Its table of a retired collection is dropped with the index in its store (hybrid search). */
  keywordIndex?: KeywordIndex;
  /** The installed stores; each index is deleted in its own record's store (default: the runtime config's stores). */
  vectorStores?: VectorStoreResolver;
}): Promise<number> {
  const { registry, runtimeConfig } = input;
  const nowIso = (input.now ?? new Date()).toISOString();
  const limit = input.limit ?? 10;
  const log = input.log ?? console.log;
  const deletePhysicalCollection = input.deletePhysicalCollection ?? deletePhysicalChromaCollection;
  const vectorStores = vectorStoresFor(runtimeConfig, input.vectorStores);

  // Never throws: a keyword index problem must not block the cleanup bookkeeping.
  const dropKeywordTable = (name: string) => {
    try {
      input.keywordIndex?.dropTable(name);
    } catch (error) {
      log(`Dropping the keyword index of ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const dueCollections = await registry.listDuePhysicalCollectionsForCleanup(nowIso, limit);
  if (dueCollections.length === 0) {
    return 0;
  }

  let cleanedCount = 0;

  for (const record of dueCollections) {
    const startedAt = Date.now();
    const storeId = record.vectorStoreId || LEGACY_VECTOR_STORE_ID;
    const failedBuild = record.status === "failed_build";
    log(failedBuild
      ? `Attempting to clean up what a failed build left of physical collection: ${record.name}`
      : `Attempting to clean up retired physical collection: ${record.name}`);
    try {
      let store: VectorStore;
      try {
        store = vectorStores.get(storeId);
      } catch (error) {
        // Never a crash, never a silent "deleted": the index stays listed until its store is installed again.
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Cannot delete ${record.name}: its vector store "${storeId}" is not installed on this server. Install it in the admin `
            + `panel (Settings) to delete it, or remove the index in that database by hand. (${reason})`,
        );
      }
      await deletePhysicalCollection({
        name: record.name,
        runtimeConfig,
        store,
      });
      dropKeywordTable(record.name);
      await registry.markPhysicalCollectionDeleted(record.name);
      log(`Successfully cleaned up: ${record.name}`);
      emitOperationalLog(input.logEvent, {
        tenantId: record.tenantId,
        collectionId: record.collectionId,
        physicalCollection: record.name,
        operation: "cleanup",
        status: "succeeded",
        latencyMs: Date.now() - startedAt,
        details: {
          previousStatus: record.status,
          vectorStoreId: storeId,
          idempotentStorageMissing: false,
        },
      });
      cleanedCount++;
    } catch (error) {
      if (isPhysicalCollectionMissingError(error)) {
        log(`Physical collection ${record.name} was already missing in storage. ${failedBuild ? "The failed build left nothing." : "Marking as deleted."}`);
        dropKeywordTable(record.name);
        await registry.markPhysicalCollectionDeleted(record.name);
        emitOperationalLog(input.logEvent, {
          tenantId: record.tenantId,
          collectionId: record.collectionId,
          physicalCollection: record.name,
          operation: "cleanup",
          status: "succeeded",
          latencyMs: Date.now() - startedAt,
          details: {
            previousStatus: record.status,
            vectorStoreId: storeId,
            idempotentStorageMissing: true,
          },
        });
        cleanedCount++;
        continue;
      }

      const message = error instanceof Error ? error.message : String(error);
      log(`Failed to clean up ${record.name}: ${message}`);
      // A failed build was never retired: its wait grows with the age of its record.
      const since = failedBuild ? record.createdAt : record.retiredAt;
      await registry.markPhysicalCollectionCleanupFailed(record.name, message, nextCleanupAttempt(new Date(), since));
      emitOperationalLog(input.logEvent, {
        tenantId: record.tenantId,
        collectionId: record.collectionId,
        physicalCollection: record.name,
        operation: "cleanup",
        status: "failed",
        latencyMs: Date.now() - startedAt,
        errorCode: "PHYSICAL_CLEANUP_FAILED",
        message,
        details: {
          previousStatus: record.status,
          vectorStoreId: storeId,
        },
      });
    }
  }

  return cleanedCount;
}

/**
 * Drops the keyword index tables that belong to no live physical collection (a crash between steps, a registry
 * restored from a backup, a deleted collection whose cleanup record is gone). Live = still has or will soon have
 * data (see listLivePhysicalCollectionNames), so a collection that is building is never touched. Never throws.
 * Returns how many tables were dropped.
 */
export async function sweepOrphanKeywordTables(input: {
  registry: Pick<CollectionRegistry, "listLivePhysicalCollectionNames">;
  keywordIndex: KeywordIndex | undefined;
  log?: (message: string) => void;
}): Promise<number> {
  const { registry, keywordIndex } = input;
  if (!keywordIndex) return 0;
  const log = input.log ?? console.log;
  let dropped = 0;
  try {
    const live = new Set(await registry.listLivePhysicalCollectionNames());
    for (const name of keywordIndex.listTables()) {
      if (live.has(name)) continue;
      keywordIndex.dropTable(name);
      dropped += 1;
    }
    if (dropped > 0) {
      log(`Dropped ${dropped} orphaned keyword index table(s).`);
    }
  } catch (error) {
    log(`Sweeping orphaned keyword index tables failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return dropped;
}

/** First retry 10 minutes after a failed cleanup; the wait grows with the record's age (about doubling), up to 6 h. */
export const CLEANUP_RETRY_MIN_MS = 10 * 60 * 1000;
export const CLEANUP_RETRY_MAX_MS = 6 * 60 * 60 * 1000;

/**
 * When to try again after a failed cleanup, so an unreachable vector store is not retried every minute: the wait is the
 * time since the collection was retired (`since`; for a failed build, since its record was created), so each failure
 * roughly doubles its age, between 10 minutes and 6 hours.
 */
export function nextCleanupAttempt(now: Date, since: string | undefined): string {
  const start = since ? Date.parse(since) : Number.NaN;
  const age = Number.isFinite(start) ? Math.max(0, now.getTime() - start) : 0;
  const wait = Math.min(CLEANUP_RETRY_MAX_MS, Math.max(CLEANUP_RETRY_MIN_MS, age));
  return new Date(now.getTime() + wait).toISOString();
}

/** The store's own delete is idempotent; an injected one may still report the index as missing. */
function isPhysicalCollectionMissingError(error: unknown): boolean {
  return isVectorStoreError(error, "not_found");
}
