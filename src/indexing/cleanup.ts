import type { CollectionRegistry } from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { chromaVectorStoreAdapter } from "../vectorStores/chroma.js";
import { isCollectionNotFoundError, type VectorStoreAdapter } from "../vectorStores/types.js";
import { emitOperationalLog, type OperationalLogSink } from "../observability/logger.js";
import type { KeywordIndex } from "../keywordIndex/index.js";

export type DeletePhysicalCollectionFn = (input: {
  name: string;
  runtimeConfig: ResolvedConfig;
}) => Promise<void>;

export async function cleanupRetiredPhysicalCollections(input: {
  registry: CollectionRegistry;
  runtimeConfig: ResolvedConfig;
  now?: Date;
  limit?: number;
  log?: (message: string) => void;
  logEvent?: OperationalLogSink;
  deletePhysicalCollection?: DeletePhysicalCollectionFn;
  /** Its table of a retired collection is dropped with the Chroma collection (hybrid search). */
  keywordIndex?: KeywordIndex;
  /**
   * The vector store adapter the server or job runner was given (one per process); the config-built one is only a
   * fallback for a caller that has none.
   */
  vectorStoreAdapter?: VectorStoreAdapter;
}): Promise<number> {
  const { registry, runtimeConfig } = input;
  const nowIso = (input.now ?? new Date()).toISOString();
  const limit = input.limit ?? 10;
  const log = input.log ?? console.log;
  // Named `target` so nothing here shadows the `runtimeConfig` the rest of the function reads.
  const deletePhysicalCollection = input.deletePhysicalCollection ?? ((target) => (
    (input.vectorStoreAdapter ?? chromaVectorStoreAdapter(target.runtimeConfig)).deleteCollection({ name: target.name })
  ));

  // Never throws: a keyword index problem must not block the Chroma cleanup bookkeeping.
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
    log(`Attempting to clean up retired physical collection: ${record.name}`);
    try {
      await deletePhysicalCollection({
        name: record.name,
        runtimeConfig,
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
          idempotentStorageMissing: false,
        },
      });
      cleanedCount++;
    } catch (error) {
      if (isPhysicalCollectionMissingError(error)) {
        log(`Physical collection ${record.name} was already missing in storage. Marking as deleted.`);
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
            idempotentStorageMissing: true,
          },
        });
        cleanedCount++;
        continue;
      }

      const message = error instanceof Error ? error.message : String(error);
      log(`Failed to clean up ${record.name}: ${message}`);
      await registry.markPhysicalCollectionCleanupFailed(record.name, message, nextCleanupAttempt(new Date(), record.retiredAt));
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
 * When to try again after a failed cleanup, so an unreachable Chroma is not retried every minute: the wait is the
 * time since the collection was retired (each failure roughly doubles its age), between 10 minutes and 6 hours.
 */
export function nextCleanupAttempt(now: Date, retiredAt: string | undefined): string {
  const retired = retiredAt ? Date.parse(retiredAt) : Number.NaN;
  const age = Number.isFinite(retired) ? Math.max(0, now.getTime() - retired) : 0;
  const wait = Math.min(CLEANUP_RETRY_MAX_MS, Math.max(CLEANUP_RETRY_MIN_MS, age));
  return new Date(now.getTime() + wait).toISOString();
}

function isPhysicalCollectionMissingError(error: unknown): boolean {
  return isCollectionNotFoundError(error);
}
