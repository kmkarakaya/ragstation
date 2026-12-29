import fs from "node:fs/promises";
import path from "node:path";
import type {
  CollectionRegistry,
  CreateIndexJobEventInput,
  DocumentOcrNeed,
  IndexJob,
  IndexJobChanges,
  IndexJobRequestedMode,
  RequestContext,
  RagCollection,
} from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { emitOperationalLog, type OperationalLogSink } from "../observability/logger.js";
import { buildPhysicalCollection } from "./buildPhysicalCollection.js";
import { resolveCollectionSource, sourceSnapshot, type SourceFileStamp } from "../documents/collectionFiles.js";
import type { OcrNeed } from "../ingestion/ocrNeed.js";
import { diffSourceFiles } from "./sourceChanges.js";
import type { EmbeddingTarget } from "../embeddings/index.js";
import type { KeywordIndex } from "../keywordIndex/index.js";
import { vectorStoreAdapterFor } from "../vectorStores/index.js";
import type { VectorStoreAdapter } from "../vectorStores/types.js";
import { resolveEmbeddingTarget, targetApiKey } from "../embeddings/services.js";
import { redactSecret } from "../providers/openaiCompatible.js";

const JOB_PHASE_COUNT = 6;

/** A running job marks itself alive this often (see recordIndexJobHeartbeat). */
export const JOB_HEARTBEAT_INTERVAL_MS = 30_000;
/** A job without a heartbeat for this long is failed as interrupted (its process stopped or crashed). */
export const STALE_JOB_THRESHOLD_MS = 3 * 60_000;

/** Abort reason when the server stops: the job is failed with this message instead of being cancelled. */
export class JobInterruptedError extends Error {
  constructor() {
    super("Interrupted: the server stopped while this job was running. Re-index again.");
    this.name = "JobInterruptedError";
  }
}

async function recordJobEvent(
  registry: CollectionRegistry,
  jobId: string,
  input: CreateIndexJobEventInput,
): Promise<void> {
  try {
    await registry.appendJobEvent(jobId, input);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`Failed to persist job event for ${jobId}: ${message}`);
  }
}

export async function startReindexJob(input: {
  registry: CollectionRegistry;
  collectionId: string;
  context: RequestContext;
  runtimeConfig: ResolvedConfig;
  /** "auto" (default): incremental when possible; "full": rebuild everything. */
  mode?: IndexJobRequestedMode;
}): Promise<IndexJob> {
  const { registry, collectionId, context } = input;
  
  try {
    return await registry.beginIndexJob(context, collectionId, { mode: input.mode ?? "auto" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("queued or running index job")) {
      const err = new Error(message);
      err.name = "RagQueryError";
      (err as any).code = "COLLECTION_INDEX_ALREADY_RUNNING";
      (err as any).statusCode = 409;
      throw err;
    }
    throw error;
  }
}

export async function runIndexJob(input: {
  registry: CollectionRegistry;
  jobId: string;
  runtimeConfig: ResolvedConfig;
  signal?: AbortSignal;
  log?: (message: string) => void;
  logEvent?: OperationalLogSink;
  /** The keyword index (hybrid search) the build writes every chunk to; none = no keyword index is written. */
  keywordIndex?: KeywordIndex;
  /** The vector store adapter the build works on; defaults to the Chroma one built from runtimeConfig. */
  vectorStoreAdapter?: VectorStoreAdapter;
  deps?: {
    /** Replaces the physical build (tests); the incremental fields of its result may be left out. */
    buildPhysicalCollection?: (input: Parameters<typeof buildPhysicalCollection>[0]) => Promise<
      Pick<Awaited<ReturnType<typeof buildPhysicalCollection>>, "sourceDocumentCount" | "parsedSourceDocumentCount" | "indexedFileCount" | "chunkCount">
      & Partial<Awaited<ReturnType<typeof buildPhysicalCollection>>>
    >;
  };
}): Promise<IndexJob> {
  const { registry, jobId, runtimeConfig, signal } = input;
  const log = input.log ?? console.log;
  const buildCollection = input.deps?.buildPhysicalCollection ?? buildPhysicalCollection;
  const startedAt = Date.now();

  let job = await registry.getJob(jobId);
  if (!job) {
    emitOperationalLog(input.logEvent, {
      jobId,
      operation: "index_job",
      status: "failed",
      latencyMs: Date.now() - startedAt,
      errorCode: "JOB_NOT_FOUND",
      message: `Job not found: ${jobId}`,
    });
    throw new Error(`Job not found: ${jobId}`);
  }

  // Mark job as running
  job = await registry.markIndexJobRunning(jobId);
  emitOperationalLog(input.logEvent, {
    tenantId: job.tenantId,
    collectionId: job.collectionId,
    physicalCollection: job.targetPhysicalCollection,
    jobId,
    operation: "index_job",
    status: "started",
    details: {
      targetVersion: job.targetVersion,
    },
  });

  // Marks the job alive until it ends, so a job whose process dies is failed after STALE_JOB_THRESHOLD_MS.
  const heartbeat = setInterval(() => {
    registry.recordIndexJobHeartbeat(jobId).catch(() => {});
  }, JOB_HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();
  try {
    const collection = await registry.getVisibleCollection({ 
      tenantId: job.tenantId, 
      userId: "system", 
      requestId: `job-${jobId}` 
    }, job.collectionId);

    if (!collection) {
      const message = `Collection not found: ${job.collectionId}`;
      job = await registry.failIndexJob(jobId, message);
      emitOperationalLog(input.logEvent, {
        tenantId: job.tenantId,
        collectionId: job.collectionId,
        physicalCollection: job.targetPhysicalCollection,
        jobId,
        operation: "index_job",
        status: "failed",
        latencyMs: Date.now() - startedAt,
        errorCode: "COLLECTION_NOT_FOUND",
        message,
      });
      return job;
    }

    const targetVersion = job.targetVersion;
    let embeddingTarget: EmbeddingTarget | undefined;

    try {
      // Server folders: record the folder as it is now, so a job that fails early (e.g. Chroma down) is not started
      // again by the folder check until files change. The build records it again right before reading.
      // Also what changed since the last succeeded job (a first index: everything is new).
      const hadActiveIndex = Boolean(collection.activePhysicalCollection);
      const recordSource = async (snapshot: { fingerprint: string; files: SourceFileStamp[] }): Promise<void> => {
        try {
          await registry.setIndexJobSourceFingerprint(jobId, snapshot.fingerprint, snapshot.files);
          let changes: IndexJobChanges | null;
          if (!hadActiveIndex) {
            changes = diffSourceFiles([], snapshot.files);
          } else {
            const previous = await registry.getLastSucceededJobSourceFiles(collection.id, jobId);
            changes = previous ? diffSourceFiles(previous, snapshot.files) : null;
          }
          await registry.setIndexJobChanges(jobId, changes);
        } catch (error) {
          console.warn(`Failed to record the source files of ${jobId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      };
      if (collection.sourceFolder) {
        await resolveCollectionSource(runtimeConfig, collection)
          .then(async (source) => recordSource(await sourceSnapshot(source.folder)))
          .catch(() => {}); // An unusable folder is reported by the build.
      }

      // What the previous jobs learned about each document's OCR, by the absolute path the index stores. The build
      // reads it only when the OCR settings changed (then those files alone are read again), and reports what it
      // learned itself below. Nothing here is fatal: an unusable folder or a missing row means "not known", and a
      // file whose OCR is not known is read again.
      const knownOcrNeeds = new Map<string, boolean>();
      const sourceFolderOf = await resolveCollectionSource(runtimeConfig, collection)
        .then((source) => source.folder)
        .catch(() => null);
      if (sourceFolderOf) {
        try {
          for (const record of await registry.listDocumentOcrNeeds({ tenantId: collection.tenantId }, collection.id)) {
            knownOcrNeeds.set(path.join(sourceFolderOf, record.fileName), record.needed);
          }
        } catch (error) {
          console.warn(`Failed to read the OCR of the documents of ${collection.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      // Documents taken out of search: the build neither reads them nor copies their chunks, exactly as if they
      // were not in the folder. The names are already in the shape the scan compares (relative, "/" separators).
      // Unlike the OCR knowledge above, a failure here is fatal: building without the list would read the hidden
      // documents back into the new index, and the blue/green swap would put them in front of every searcher
      // though nobody asked for that. The job fails instead; the active index is untouched, so the documents stay
      // out of search, and re-indexing again is the retry.
      const hidden = await registry.listHiddenDocuments({ tenantId: collection.tenantId }, collection.id);
      const hiddenSourceFiles = hidden.length > 0 ? new Set(hidden) : undefined;
      const recordOcrNeeds = async (needs: Array<{ filePath: string; ocrNeed: OcrNeed }>): Promise<void> => {
        try {
          const files = [];
          for (const { filePath, ocrNeed } of needs) {
            const stats = await fs.stat(filePath).catch(() => null);
            // No file (deleted while the job read it): nothing to keep. Without a size and time the answer could
            // never be checked against the file it belongs to, so it is not stored either.
            if (!stats) continue;
            files.push({
              fileName: path.relative(sourceFolderOf!, filePath).split(path.sep).join("/"),
              needed: ocrNeed.needed,
              reason: ocrNeed.reason,
              sizeBytes: stats.size,
              modifiedAt: stats.mtime.toISOString(),
            } satisfies DocumentOcrNeed);
          }
          await registry.recordDocumentOcrNeeds({ tenantId: collection.tenantId, collectionId: collection.id, files });
        } catch (error) {
          console.warn(`Failed to record the OCR of the documents of ${collection.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      };
      await registry.createPhysicalCollectionRecord({
        name: job.targetPhysicalCollection,
        tenantId: collection.tenantId,
        collectionId: collection.id,
        version: targetVersion,
        storeConfiguration: job.targetStoreConfiguration,
      });
      await recordJobEvent(registry, jobId, {
        status: "running",
        stage: "preparing_target",
        code: "TARGET_RECORD_CREATED",
        message: "New index version registered.",
        details: {
          targetPhysicalCollection: job.targetPhysicalCollection,
          targetVersion,
        },
        progress: {
          phase: 2,
          phaseCount: JOB_PHASE_COUNT,
        },
      });

      // Override collection settings with job snapshots to ensure consistency
      const collectionForBuild: RagCollection = {
        ...collection,
        embeddingProvider: job.targetEmbeddingProvider,
        embeddingModel: job.targetEmbeddingModel,
        storeConfiguration: job.targetStoreConfiguration,
      };

      // The job builds with the embedding service it was started with (copied from the collection).
      embeddingTarget = await resolveEmbeddingTarget({
        registry,
        runtimeConfig,
        context: { tenantId: job.tenantId, userId: "system", requestId: jobId },
        target: {
          provider: job.targetEmbeddingProvider,
          model: job.targetEmbeddingModel,
          serviceId: job.targetEmbeddingServiceId ?? null,
        },
      });

      const result = await buildCollection({
        collection: collectionForBuild,
        embeddingTarget,
        targetPhysicalCollection: job.targetPhysicalCollection,
        targetVersion,
        runtimeConfig,
        jobId,
        signal,
        log,
        logEvent: input.logEvent,
        onEvent: (event) => recordJobEvent(registry, jobId, event),
        mode: job.requestedMode,
        knownOcrNeeds,
        ...(hiddenSourceFiles ? { hiddenSourceFiles } : {}),
        onOcrNeeds: recordOcrNeeds,
        // The job record shows the mode and the reuse counts while the job runs.
        onPlan: async (plan) => {
          try {
            await registry.recordIndexJobPlan?.(jobId, plan);
          } catch (error) {
            console.warn(`Failed to record the index plan of ${jobId}: ${error instanceof Error ? error.message : String(error)}`);
          }
        },
        // The folder check compares this with the folder later (also after a failed job, so it does not retry in a loop).
        onSourceSnapshot: recordSource,
        ...(input.vectorStoreAdapter ? { vectorStoreAdapter: input.vectorStoreAdapter } : {}),
        ...(input.keywordIndex ? { deps: { keywordIndex: input.keywordIndex } } : {}),
      });

      // A document taken out of search *while* this job ran. The documents API refuses the switch only while a job
      // is queued or running and checks before it acts, so a hide that lands between that check and this job's
      // read above is not in the list the build skipped: its chunks are in the new index and the swap would put
      // them back in front of searchers. They are removed here, before the swap, from the new index alone. If this
      // second read or a removal fails, the job fails with the reason: the swap never happened, the old active
      // index serves as it was, the abandoned target is cleaned up with the retired indexes, the hidden row stays
      // and a re-index is the retry (repeating the hide does nothing: the row is already there).
      const hiddenAfterBuild = await registry.listHiddenDocuments({ tenantId: collection.tenantId }, collection.id);
      const hiddenDuringTheBuild = sourceFolderOf
        ? hiddenAfterBuild.filter((name) => !hiddenSourceFiles?.has(name))
        : [];
      // indexedFileCount counts the files the build read or copied; a document hidden meanwhile that never
      // reached the new index (its load failed, or it was not in the folder at the scan) was never counted, so
      // it is not subtracted. A build result without the list (a test stub) lowers the count as before.
      const indexedDuringTheBuild = result.indexedFileNames ? new Set(result.indexedFileNames) : undefined;
      let indexedFileCount = result.indexedFileCount;
      let documentCount = result.parsedSourceDocumentCount;
      let chunkCount = result.chunkCount;
      for (const name of hiddenDuringTheBuild) {
        const sourcePath = path.join(sourceFolderOf!, ...name.split("/"));
        const removed = await (input.vectorStoreAdapter ?? vectorStoreAdapterFor(runtimeConfig)).deleteSourceChunks({
          collectionName: job.targetPhysicalCollection,
          sourcePath,
        });
        if (input.keywordIndex) {
          try {
            input.keywordIndex.deleteBySourcePath(job.targetPhysicalCollection, sourcePath);
          } catch (error) {
            // The vector chunks are gone; a keyword row whose chunk is missing is skipped and the next build
            // drops it, so the keyword index goes on being out of date rather than the job failing.
            console.warn(`Removing ${name} from the keyword index of ${job.targetPhysicalCollection} failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        if (!indexedDuringTheBuild || indexedDuringTheBuild.has(name)) {
          indexedFileCount = Math.max(0, indexedFileCount - 1);
        }
        documentCount = Math.max(0, documentCount - removed.documentCount);
        chunkCount = Math.max(0, chunkCount - removed.chunkCount);
        log(`Document ${name} was taken out of search while job ${jobId} ran; it is not in the new index.`);
      }

      job = await registry.completeIndexJob(jobId, {
        indexedFileCount,
        documentCount,
        chunkCount,
        activePhysicalCollection: job.targetPhysicalCollection,
        activeVersion: targetVersion,
        retentionMs: runtimeConfig.cleanupRetentionMs,
        indexSettings: result.indexSettings,
      });
    
      log(`Job ${jobId} completed successfully.`);
      emitOperationalLog(input.logEvent, {
        tenantId: job.tenantId,
        collectionId: job.collectionId,
        physicalCollection: job.targetPhysicalCollection,
        jobId,
        operation: "index_job",
        status: "succeeded",
        latencyMs: Date.now() - startedAt,
        details: {
          targetVersion,
          indexedFileCount: result.indexedFileCount,
          documentCount: result.parsedSourceDocumentCount,
          chunkCount: result.chunkCount,
          mode: result.mode,
          fullReason: result.fullReason,
          reusedFileCount: result.reusedFileCount,
          reusedChunkCount: result.reusedChunkCount,
        },
      });
      return job;
    } catch (error) {
      // Job errors are returned by the jobs API: never store an embedding service's API key in them.
      const rawMessage = error instanceof Error ? error.message : String(error);
      const message = embeddingTarget
        ? redactSecret(rawMessage, targetApiKey(runtimeConfig, embeddingTarget))
        : rawMessage;
      const isAbort = rawMessage === "Build aborted" || signal?.aborted;

      if (isAbort) {
        job = await registry.getJob(jobId) || job;
        if (job.status !== "queued" && job.status !== "running") {
          // Already cancelled, or failed by the shutdown (see the job runner).
          return job;
        }
        if (signal?.reason instanceof JobInterruptedError) {
          job = await registry.failIndexJob(jobId, signal.reason.message);
          log(`Job ${jobId} interrupted: the server is stopping.`);
          return job;
        }
        if (job.status === "queued" || job.status === "running") {
          job = await registry.cancelIndexJob(jobId);
          emitOperationalLog(input.logEvent, {
              tenantId: job.tenantId,
              collectionId: job.collectionId,
              physicalCollection: job.targetPhysicalCollection,
              jobId,
              operation: "index_job",
              status: "cancelled",
              latencyMs: Date.now() - startedAt,
          });
          return job;
        }
      }

      job = await registry.failIndexJob(jobId, message);
      log(`Job ${jobId} failed: ${message}`);
      emitOperationalLog(input.logEvent, {
        tenantId: job.tenantId,
        collectionId: job.collectionId,
        physicalCollection: job.targetPhysicalCollection,
        jobId,
        operation: "index_job",
        status: "failed",
        latencyMs: Date.now() - startedAt,
        errorCode: "INDEX_JOB_FAILED",
        message,
        details: {
          targetVersion,
        },
      });
      return job;
    }
  } finally {
    clearInterval(heartbeat);
  }
}
