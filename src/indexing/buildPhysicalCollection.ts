import path from "node:path";
import { analyzeIndexingSource, SUPPORTED_EXTENSIONS, type LoadedFile } from "../ingestion/pipeline.js";
import { resolveCollectionSource, sourceSnapshot, type SourceFileStamp } from "../documents/collectionFiles.js";
import { getSharedParser, type SourceParser } from "../ingestion/parsingWorkerHost.js";
import {
  createPhysicalChromaCollection,
  assertChromaCollectionReadable,
  deletePhysicalChromaCollection,
  createChromaIndexReader,
  createChunkWriter,
  distanceMetricOf,
  type ActiveIndexReader,
  type ChunkWriter,
  type StoredChunk,
} from "../collections/chromaCollections.js";
import type { VectorStore, VectorStoreResolver } from "../vectorstores/types.js";
import { activeVectorStoreId, desiredVectorStoreId } from "../collections/indexState.js";
import type {
  CreateIndexJobEventInput,
  FullReindexReason,
  IndexBuildSettings,
  IndexJobMode,
  IndexJobPlan,
  IndexJobRequestedMode,
  RagCollection,
} from "../collections/types.js";
import type { DistanceMetric } from "../config.js";
import { hashSourceFile } from "../ingestion/pipeline.js";
import { chunkTitle, INDEX_FORMAT_VERSION, indexFormatFingerprint } from "../ingestion/chunking.js";
import { decideIndexMode, groupReusableFiles, normalizeEmbeddingEndpoint, type ReusableFile } from "./incremental.js";
import type { ResolvedConfig } from "../config.js";
import {
  connectionForTarget,
  documentCallsAtOnce,
  documentEmbeddingBatchSize,
  embedTitledDocumentBatch,
  getEmbeddings,
  type EmbeddingProvider,
  type EmbeddingTarget,
} from "../embeddings/index.js";
import { emitOperationalLog, type OperationalLogSink } from "../observability/logger.js";
import { Document } from "@langchain/core/documents";
import type { KeywordIndex } from "../keywordIndex/index.js";

/** FILE_SKIPPED and FILE_WARNING events per job; a folder of broken files must not flood the job's events. */
const MAX_FILE_EVENTS = 50;

/** A file's name relative to the collection's folder, as the documents API shows it (no server paths in events). */
function portableFilePath(filePath: string, folder: string): string {
  const relative = path.relative(folder, filePath);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative.split(path.sep).join("/") : path.basename(filePath);
}

const JOB_PHASE_COUNT = 6;
/** A build of a collection without documents (none uploaded yet, or none of a supported type) stops with this. */
export const NO_DOCUMENTS_MESSAGE = `This collection has no indexable documents. Upload documents (${SUPPORTED_EXTENSIONS.join(", ")}), then re-index.`;
export const NO_FOLDER_DOCUMENTS_MESSAGE = `The server folder of this collection has no indexable documents (${SUPPORTED_EXTENSIONS.join(", ")}).`;
/** Chunks embedded and then written together in step 5 (a slice is written only once it is fully embedded). */

export const WRITE_SLICE_SIZE = 64;

/**
 * Runs `run(start, signal)` for each slice start (0, size, 2 * size, ... below `total`), at most `limit()` at once. The
 * limit is read before each slice starts, so a changed limit applies to the next one. The first error stops new slices
 * and aborts `signal` for the ones running (their waiting calls leave the queue); it is thrown once they have ended,
 * so none of them still writes after the build failed.
 */
export async function runSlices(
  total: number,
  size: number,
  limit: () => number,
  run: (start: number, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const running = new Set<Promise<void>>();
  const controller = new AbortController();
  let failure: { error: unknown } | null = null;
  const atOnce = () => {
    const value = limit();
    return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 1;
  };
  for (let start = 0; start < total && !failure; start += size) {
    while (running.size >= atOnce()) await Promise.race(running);
    if (failure) break;
    const task: Promise<void> = run(start, controller.signal)
      .catch((error: unknown) => {
        if (!failure) {
          failure = { error };
          controller.abort();
        }
      })
      .finally(() => { running.delete(task); });
    running.add(task);
  }
  await Promise.all(running);
  if (failure) throw (failure as { error: unknown }).error;
}
/** Step 5 progress events: at most one per this many ms, unless progress grew by PROGRESS_EVENT_MIN_GROWTH of the total. */
export const PROGRESS_EVENT_MIN_INTERVAL_MS = 2000;
export const PROGRESS_EVENT_MIN_GROWTH = 0.05;

/** Metadata key of the stand-in documents for unchanged files (incremental re-index); never stored. */
const REUSED_DOCUMENT_MARKER = "__reusedFromActiveIndex";

/** Where a copied chunk comes from: its id in the active index, and its place in its file (to re-read it if needed). */
type ReusedChunkInfo = { id: string; sourcePath: string; documentId: string; position: number };

export function addMetadataToChunks(
  chunks: Document[],
  collection: RagCollection,
  targetPhysicalCollection: string,
  targetVersion: string,
): Document[] {
  return chunks.map((chunk, chunkIndex) => {
    chunk.metadata = {
      ...chunk.metadata,
      chunkIndex,
      collectionId: collection.id,
      collectionVersion: targetVersion,
      physicalCollection: targetPhysicalCollection,
    };
    return chunk;
  });
}

export async function buildPhysicalCollection(input: {
  collection: RagCollection;
  /** The resolved embedding of the job (with its service connection); defaults to the collection's provider/model. */
  embeddingTarget?: EmbeddingTarget;
  targetPhysicalCollection: string;
  targetVersion: string;
  runtimeConfig: ResolvedConfig;
  signal?: AbortSignal;
  jobId?: string;
  log?: (message: string) => void;
  logEvent?: OperationalLogSink;
  onEvent?: (event: CreateIndexJobEventInput) => Promise<void> | void;
  /** "auto" (default): copy unchanged files from the active index when possible; "full": rebuild everything. */
  mode?: IndexJobRequestedMode;
  /** Called when the mode is decided, and again with the reuse counts once chunking is done. */
  onPlan?: (plan: IndexJobPlan) => Promise<void> | void;
  /**
   * The source's indexable files as this build found them (before reading; uploads and server folders alike): the
   * fingerprint lets the folder check tell later whether files changed, the list shows what a job changed.
   */
  onSourceSnapshot?: (snapshot: { fingerprint: string; files: SourceFileStamp[] }) => Promise<void> | void;
  /**
   * The store the job builds in (its targetVectorStoreId); defaults to the collection's desired store. Unchanged files
   * are copied from the active index's own store, so a job that only moves a collection to another store re-uses every
   * stored vector (no embedding).
   */
  targetVectorStoreId?: string;
  deps?: {
    analyzeIndexingSource?: typeof analyzeIndexingSource;
    /** The installed stores: the target and the active store are looked up here by id (the job runner passes it). */
    vectorStores?: VectorStoreResolver;
    /** The store the index is built in (and, without activeVectorStore, the active index read from); overrides vectorStores. */
    vectorStore?: VectorStore;
    /** The store the active index is read from; overrides vectorStores. */
    activeVectorStore?: VectorStore;
    createPhysicalChromaCollection?: typeof createPhysicalChromaCollection;
    assertChromaCollectionReadable?: typeof assertChromaCollectionReadable;
    deletePhysicalChromaCollection?: typeof deletePhysicalChromaCollection;
    /** The writer of embedded chunks; defaults to one over the vector store (createChunkWriter). */
    createVectorStore?: (input: {
      collectionName: string;
      runtimeConfig: ResolvedConfig;
      embeddingProvider: EmbeddingProvider;
      embeddingModel: string;
      embeddingTarget?: EmbeddingTarget;
    }) => ChunkWriter;
    /** The embeddings the build embeds chunks with (same target as the vector store). */
    getEmbeddings?: typeof getEmbeddings;
    /** Clock for the progress throttle (ms); defaults to Date.now. */
    now?: () => number;
    /** Reads files and chunks documents; defaults to the shared parsing worker (tests may pass inProcessParser). */
    parser?: SourceParser;
    splitDocuments?: (documents: Document[], options: { chunkSize: number; chunkOverlap: number }) => Promise<Document[]>;
    /** Reads the active index (incremental re-index); defaults to a reader over the vector store. */
    openActiveIndex?: (input: { name: string; runtimeConfig: ResolvedConfig; store?: VectorStore }) => ActiveIndexReader;
    /**
     * The keyword index (hybrid search): every chunk written to the new index is written there too (copied chunks
     * as well), so an old index gains one by a re-index without re-embedding. Without one, nothing is written.
     */
    keywordIndex?: KeywordIndex;
  };
}): Promise<{
  sourceDocumentCount: number;
  parsedSourceDocumentCount: number;
  /** Files with indexable content (parsedSourceDocumentCount counts loaded parts: a PDF gives one per page). */
  indexedFileCount: number;
  chunkCount: number;
  mode: IndexJobMode;
  fullReason: FullReindexReason | null;
  reusedFileCount: number;
  reusedChunkCount: number;
  /** The settings this index was built with (for its snapshot). */
  indexSettings: IndexBuildSettings;
  /** Vector length of the new index (null only when nothing was written). */
  dimensions: number | null;
}> {
  const { collection, targetPhysicalCollection, targetVersion, runtimeConfig, signal } = input;
  const log = input.log ?? console.log;
  const deps = input.deps ?? {};
  const startedAt = Date.now();
  const loadSource = deps.analyzeIndexingSource ?? analyzeIndexingSource;
  // The target store comes from the job, the active one from the collection (they differ when the collection moves
  // to another store). Without a store or a resolver (callers that inject every store hook), the hooks get none and
  // the defaults use the runtime config's Chroma store.
  const targetVectorStoreId = input.targetVectorStoreId ?? desiredVectorStoreId(collection);
  let targetStore: VectorStore | undefined;
  let targetResolved = !deps.vectorStores && !deps.vectorStore;
  const targetArg = () => (targetStore ? { store: targetStore } : {});
  const createCollection = deps.createPhysicalChromaCollection ?? createPhysicalChromaCollection;
  const assertReadable = deps.assertChromaCollectionReadable ?? assertChromaCollectionReadable;
  const deleteCollection = deps.deletePhysicalChromaCollection ?? deletePhysicalChromaCollection;
  const vectorStoreFactory = deps.createVectorStore ?? createChunkWriter;
  const embeddingsFactory = deps.getEmbeddings ?? getEmbeddings;
  const now = deps.now ?? Date.now;
  // File reading, hashing and chunking run in a worker thread (a large PDF would otherwise stop the HTTP server).
  const parser = deps.parser ?? getSharedParser();
  const splitDocuments = deps.splitDocuments ?? ((documents: Document[], options: { chunkSize: number; chunkOverlap: number }) => (
    parser.splitDocuments(documents, options)
  ));
  const onEvent = input.onEvent;
  const openActiveIndex = deps.openActiveIndex ?? createChromaIndexReader;
  // Read once: the snapshot of the new index records what was really used, even if the collection is edited meanwhile.
  const embeddingTarget: EmbeddingTarget = input.embeddingTarget
    ?? {
      provider: collection.embeddingProvider,
      model: collection.embeddingModel,
      ...(collection.embeddingServiceId ? { serviceId: collection.embeddingServiceId } : {}),
    };
  // The job's own Chroma configuration (fixed when the job was created) decides the metric, so the physical
  // collection and the snapshot agree even if the collection's metric is edited while the job waits.
  const distanceMetric = distanceMetricOf(collection.chromaCollectionConfiguration) ?? collection.distanceMetric;
  const indexSettings: IndexBuildSettings = {
    chunkSize: collection.chunkSize,
    chunkOverlap: collection.chunkOverlap,
    distanceMetric,
    formatVersion: INDEX_FORMAT_VERSION,
    formatFingerprint: indexFormatFingerprint(),
    // Where the vectors come from: an edited service with the same id is a different embedding (never the key).
    embeddingEndpoint: embeddingTarget.provider === "openai-compatible"
      ? normalizeEmbeddingEndpoint(connectionForTarget(runtimeConfig, embeddingTarget)?.baseUrl)
      : null,
  };

  emitOperationalLog(input.logEvent, {
    tenantId: collection.tenantId,
    collectionId: collection.id,
    physicalCollection: targetPhysicalCollection,
    jobId: input.jobId,
    operation: "index_build",
    status: "started",
    details: {
      targetVersion,
    },
  });

  // The new index is created at the first write, when the vector length is known (every store but Chroma needs it).
  // Parallel slices share the one creation; a slice with vectors of another length fails the build.
  let targetDimensions: number | null = null;
  let targetCreation: Promise<void> | null = null;
  const chromaConfiguration = collection.chromaCollectionConfiguration ?? {
    hnsw: {
      space: distanceMetric,
    },
  };
  const ensureTarget = (dimensions: number): Promise<void> => {
    if (targetDimensions !== null && dimensions !== targetDimensions) {
      throw new Error(
        `The vectors of this index have different lengths (${targetDimensions} and ${dimensions}): the embedding changed while the job ran, `
          + "or copied vectors do not match the model. Re-index with mode \"full\".",
      );
    }
    if (!targetCreation) {
      targetDimensions = dimensions;
      log(`Creating physical collection "${targetPhysicalCollection}" (${dimensions} dimensions)`);
      targetCreation = createCollection({
        name: targetPhysicalCollection,
        distanceMetric,
        chromaConfiguration,
        runtimeConfig,
        dimensions,
        ...targetArg(),
      });
    }
    return targetCreation;
  };

  try {
    if (signal?.aborted) throw new Error("Build aborted");
    // A store that is not installed (any more) fails the job here, with the reason (VectorStoreError not_configured).
    targetStore = deps.vectorStore ?? deps.vectorStores?.get(targetVectorStoreId);
    targetResolved = true;
    log(`Preparing physical collection "${targetPhysicalCollection}" (version: ${targetVersion}) in vector store "${targetVectorStoreId}"`);
    await onEvent?.({
      status: "running",
      stage: "preparing_target",
      code: "PHYSICAL_COLLECTION_CREATING",
      message: "Preparing the new index version in the vector store (it is created with the first chunks written).",
      details: {
        targetPhysicalCollection,
        targetVersion,
        vectorStoreId: targetVectorStoreId,
      },
      progress: {
        phase: 2,
        phaseCount: JOB_PHASE_COUNT,
      },
    });
    // Fail fast: an unreachable store stops the job before any file is read or embedded.
    if (targetStore) {
      try {
        await targetStore.ping({ timeoutMs: runtimeConfig.readyTimeoutMs, signal });
      } catch (error) {
        if (signal?.aborted) throw new Error("Build aborted");
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`Vector store "${targetVectorStoreId}" cannot be reached: ${reason}`);
      }
    }
    // An index without chunks still has a keyword index (the table exists from the start).
    deps.keywordIndex?.createTable(targetPhysicalCollection);

    if (signal?.aborted) throw new Error("Build aborted");
    // Incremental or full: unchanged files are copied from the active index only when nothing that shapes their
    // chunks or vectors changed (see incremental.ts).
    let decision = decideIndexMode({
      requestedMode: input.mode ?? "auto",
      activePhysicalCollection: collection.activePhysicalCollection,
      activeSnapshot: collection.indexState?.activeSnapshot,
      target: input.embeddingTarget ?? { ...embeddingTarget, serviceId: collection.embeddingServiceId ?? null },
      ...indexSettings,
    });
    let activeIndex: ActiveIndexReader | null = null;
    let reusableFiles = new Map<string, ReusableFile>();
    if (decision.mode === "incremental") {
      try {
        // The active index is read from its own store (it may be another one than the target: copied, not embedded).
        // A store that is not installed any more cannot be read: everything is rebuilt (active_index_unreadable).
        const activeStoreId = activeVectorStoreId(collection) ?? targetVectorStoreId;
        const activeStore = deps.activeVectorStore
          ?? (deps.vectorStores ? deps.vectorStores.get(activeStoreId) : deps.vectorStore);
        activeIndex = openActiveIndex({
          name: collection.activePhysicalCollection!,
          runtimeConfig,
          ...(activeStore ? { store: activeStore } : {}),
        });
        const listed = await activeIndex.listChunks(signal);
        // A short listing (a page cut off by the server) would copy files with chunks missing: rebuild instead.
        const stored = activeIndex.count ? await activeIndex.count(signal) : listed.length;
        if (stored !== listed.length) {
          log(`Active index lists ${listed.length} of its ${stored} chunks; rebuilding everything.`);
          decision = { mode: "full", fullReason: "active_index_incomplete" };
          activeIndex = null;
        } else {
          reusableFiles = groupReusableFiles(listed);
        }
      } catch (error) {
        if (signal?.aborted) throw new Error("Build aborted");
        log(`Active index could not be read (${error instanceof Error ? error.message : String(error)}); rebuilding everything.`);
        decision = { mode: "full", fullReason: "active_index_unreadable" };
        activeIndex = null;
      }
    }
    await input.onPlan?.({ mode: decision.mode, fullReason: decision.fullReason });
    await onEvent?.({
      status: "running",
      stage: "loading_source",
      code: "INDEX_MODE_SELECTED",
      message: decision.mode === "incremental"
        ? "Incremental re-index: unchanged files are copied from the active index."
        : `Full re-index (${decision.fullReason}).`,
      details: {
        mode: decision.mode,
        fullReason: decision.fullReason,
        ...(decision.mode === "incremental" ? { indexedFileCountInActiveIndex: reusableFiles.size } : {}),
      },
      progress: {
        phase: 3,
        phaseCount: JOB_PHASE_COUNT,
      },
    });

    // Unchanged files (same path and SHA-256 as in the active index) are hashed but not parsed: they become one
    // stand-in document per loaded document, replaced by the stored chunks after chunking.
    const hashFile = parser.hashFile?.bind(parser) ?? hashSourceFile;
    const reusedByDocumentId = new Map<string, ReusableFile["documents"][number]["chunks"]>();
    /** The copied files and the hash they were copied under, to read one again if its stored texts cannot be read. */
    const reusedFiles = new Map<string, { file: Parameters<typeof parser.loadFile>[0]; sourceHash: string }>();
    let reusedFileCount = 0;
    let reusedChunkCount = 0;
    const loadFile = async (file: Parameters<typeof parser.loadFile>[0]): Promise<LoadedFile> => {
      const reusable = reusableFiles.get(file.filePath);
      if (reusable && await hashFile(file.filePath) === reusable.sourceHash) {
        reusedFileCount += 1;
        reusedChunkCount += reusable.chunkCount;
        reusedFiles.set(file.filePath, { file, sourceHash: reusable.sourceHash });
        const documents = reusable.documents.map(({ documentId, chunks }) => {
          reusedByDocumentId.set(documentId, chunks);
          return new Document({
            pageContent: "",
            metadata: { documentId, sourcePath: file.filePath, [REUSED_DOCUMENT_MARKER]: true },
          });
        });
        // A copied file was read before; its warnings were reported by the job that read it.
        return { documents, warnings: [] };
      }
      return parser.loadFile(file);
    };

    // The collection's own folder of uploaded documents (it does not exist until the first upload), or the
    // server folder it reads, checked again against the server folders root.
    const source = await resolveCollectionSource(runtimeConfig, collection);
    const sourceFolder = source.folder;
    if (input.onSourceSnapshot) await input.onSourceSnapshot(await sourceSnapshot(sourceFolder));
    log(`Analyzing indexing source from ${sourceFolder}`);
    await onEvent?.({
      status: "running",
      stage: "loading_source",
      code: "SOURCE_ANALYSIS_STARTED",
      message: "Analyzing indexing source.",
      // Admins see the server folder relative to its root; an uploads folder is the collection's own.
      details: source.kind === "folder" ? { sourceFolder: source.sourceFolder } : { sourcePath: sourceFolder },
      progress: {
        phase: 3,
        phaseCount: JOB_PHASE_COUNT,
      },
    });
    const analysis = await loadSource({
      sourcePath: sourceFolder,
      logEvent: input.logEvent,
      loadFile,
      signal,
    }).catch((error: unknown) => {
      // Only the collection's own folder missing means "nothing uploaded yet"; any other missing path is a real error.
      const missing = error as NodeJS.ErrnoException;
      if (missing?.code === "ENOENT" && missing.path && path.resolve(missing.path) === path.resolve(sourceFolder)) {
        throw new Error(NO_DOCUMENTS_MESSAGE);
      }
      throw error;
    });
    // Files that need attention, each its own event (at most MAX_FILE_EVENTS; the counts below include all).
    let fileEvents = 0;
    for (const skipped of analysis.unsupportedFiles ?? []) {
      if (fileEvents++ >= MAX_FILE_EVENTS) break;
      const file = portableFilePath(skipped.path, sourceFolder);
      // A parser's error may name the file by its server path: events show the name in the collection only.
      const reason = skipped.reason.split(skipped.path).join(file).split(sourceFolder).join(".");
      await onEvent?.({
        status: "running",
        stage: "loading_source",
        code: "FILE_SKIPPED",
        level: "error",
        message: `${path.basename(skipped.path)} is not in the index: ${reason}`,
        details: { file, reason },
      });
    }
    for (const warning of analysis.fileWarnings ?? []) {
      if (fileEvents++ >= MAX_FILE_EVENTS) break;
      await onEvent?.({
        status: "running",
        stage: "loading_source",
        code: "FILE_WARNING",
        level: "warning",
        message: `${path.basename(warning.path)}: ${warning.message}`,
        details: { file: portableFilePath(warning.path, sourceFolder), code: warning.code, message: warning.message },
      });
    }

    await onEvent?.({
      status: "running",
      stage: "loading_source",
      code: "SOURCE_ANALYSIS_COMPLETED",
      message: "Indexing source analysis completed.",
      details: {
        fileCount: analysis.fileCount,
        indexedFileCount: analysis.sourceFiles.length,
        parsedSourceDocumentCount: analysis.loadedDocumentCount,
        unsupportedFileCount: analysis.unsupportedFiles.length,
        fileWarningCount: analysis.fileWarnings?.length ?? 0,
      },
      progress: {
        phase: 3,
        phaseCount: JOB_PHASE_COUNT,
        itemsCompleted: analysis.loadedDocumentCount,
        unit: "documents",
      },
    });

    const documents = analysis.documents;

    if (documents.length === 0) {
      throw new Error(source.kind === "folder" ? NO_FOLDER_DOCUMENTS_MESSAGE : NO_DOCUMENTS_MESSAGE);
    }

    if (signal?.aborted) throw new Error("Build aborted");
    log(`Loaded ${documents.length} indexable documents from ${analysis.loadedDocumentCount} parsed source documents`);
    await onEvent?.({
      status: "running",
      stage: "chunking",
      code: "CHUNKING_STARTED",
      message: "Splitting parsed documents into chunks.",
      details: {
        indexedFileCount: analysis.sourceFiles.length,
        documentCount: documents.length,
      },
      progress: {
        phase: 4,
        phaseCount: JOB_PHASE_COUNT,
        itemsCompleted: documents.length,
        itemsTotal: documents.length,
        unit: "documents",
      },
    });

    const isReused = (document: Document) => document.metadata[REUSED_DOCUMENT_MARKER] === true;
    const documentsToSplit = documents.filter((document) => !isReused(document));
    const splitChunks = documentsToSplit.length > 0
      ? await splitDocuments(documentsToSplit, {
        chunkSize: indexSettings.chunkSize,
        chunkOverlap: indexSettings.chunkOverlap,
      })
      : [];

    // The same order as a full re-index: documents in source order, each with its chunks in order. Copied chunks
    // keep their text and stored metadata (Chroma's flattened locFrom/locTo); chunkIndex, version and physical
    // collection are set below like for new ones, so ids and metadata equal a full re-index.
    const reusedInfoOf = new Map<Document, ReusedChunkInfo>();
    let orderedChunks: Document[] = splitChunks;
    if (reusedChunkCount > 0) {
      const splitByDocument = new Map<unknown, Document[]>();
      for (const chunk of splitChunks) {
        const key = chunk.metadata.documentId;
        const list = splitByDocument.get(key);
        if (list) list.push(chunk);
        else splitByDocument.set(key, [chunk]);
      }
      orderedChunks = [];
      for (const document of documents) {
        const documentId = document.metadata.documentId;
        if (isReused(document)) {
          (reusedByDocumentId.get(documentId as string) ?? []).forEach((stored, position) => {
            // The text is read with the vector, per write slice (the listing holds metadata only).
            const chunk = new Document({ pageContent: "", metadata: { ...stored.metadata } });
            reusedInfoOf.set(chunk, {
              id: stored.id,
              sourcePath: String(document.metadata.sourcePath),
              documentId: documentId as string,
              position,
            });
            orderedChunks.push(chunk);
          });
        } else {
          orderedChunks.push(...(splitByDocument.get(documentId) ?? []));
          splitByDocument.delete(documentId);
        }
      }
      // Never drop a chunk: any the grouping did not place (no documentId) keeps the splitter's order at the end.
      for (const rest of splitByDocument.values()) orderedChunks.push(...rest);
    }

    const indexedChunks = addMetadataToChunks(
      orderedChunks,
      collection,
      targetPhysicalCollection,
      targetVersion,
    );

    if (indexedChunks.length === 0) {
      throw new Error(`No indexable chunks produced from ${documents.length} documents. To prevent empty collections, build is aborted.`);
    }

    await onEvent?.({
      status: "running",
      stage: "chunking",
      code: "CHUNKING_COMPLETED",
      message: decision.mode === "incremental"
        ? `Chunking completed: ${indexedChunks.length} chunks, ${reusedChunkCount} of them copied from ${reusedFileCount} unchanged files.`
        : "Chunking completed.",
      details: {
        indexedFileCount: analysis.sourceFiles.length,
        documentCount: documents.length,
        chunkCount: indexedChunks.length,
        chunkSize: collection.chunkSize,
        chunkOverlap: collection.chunkOverlap,
        ...(decision.mode === "incremental" ? { reusedFileCount, reusedChunkCount } : {}),
      },
      progress: {
        phase: 4,
        phaseCount: JOB_PHASE_COUNT,
        itemsCompleted: indexedChunks.length,
        itemsTotal: indexedChunks.length,
        unit: "chunks",
      },
    });
    await input.onPlan?.({ mode: decision.mode, fullReason: decision.fullReason, reusedFileCount, reusedChunkCount });
    if (signal?.aborted) throw new Error("Build aborted");
    log(`Split documents into ${indexedChunks.length} chunks. Indexing into the vector store...`);
    await onEvent?.({
      status: "running",
      stage: "indexing",
      code: "VECTOR_INDEXING_STARTED",
      message: "Embedding chunks and writing them into the vector store.",
      details: {
        chunkCount: indexedChunks.length,
        targetPhysicalCollection,
      },
      progress: {
        phase: 5,
        phaseCount: JOB_PHASE_COUNT,
        itemsCompleted: 0,
        itemsTotal: indexedChunks.length,
        unit: "chunks",
      },
    });

    const vectorStore = vectorStoreFactory({
      collectionName: targetPhysicalCollection,
      runtimeConfig,
      embeddingProvider: collection.embeddingProvider,
      embeddingModel: collection.embeddingModel,
      embeddingTarget: input.embeddingTarget,
      ...targetArg(),
    });

    // The build embeds the chunks itself (the same instance and target the vector store uses), so it can report
    // progress while a slow model works. Per slice of WRITE_SLICE_SIZE chunks: embed in groups of the provider's
    // batch size, then write the vectors (ids `documentId:chunkIndex`, text without the title). On an
    // external service, as many slices run at once as the service takes calls (its maxParallelRequests), so a single
    // job uses what the service allows; the built-in model takes one slice at a time.
    const embeddings = embeddingsFactory(runtimeConfig, embeddingTarget);
    const groupSize = documentEmbeddingBatchSize(embeddingTarget.provider);
    const total = indexedChunks.length;

    // A copied chunk whose stored text cannot be read is taken from its file again: the file is unchanged (same
    // SHA-256) and the loader and splitter are the same (same fingerprint), so it gives the same chunks. Each file
    // is read at most once, and only when needed.
    const reparsed = new Map<string, Promise<Map<string, string[]>>>();
    const reparsedTextOf = async (info: ReusedChunkInfo): Promise<string> => {
      let texts = reparsed.get(info.sourcePath);
      if (!texts) {
        const reused = reusedFiles.get(info.sourcePath);
        texts = (async () => {
          const byDocument = new Map<string, string[]>();
          if (!reused) return byDocument;
          const { documents: loaded } = await parser.loadFile(reused.file);
          // The file must still be the one whose vectors are copied; edited since it was hashed, its text would be
          // paired with vectors of the old content.
          if (loaded.some((document) => document.metadata.sourceHash !== reused.sourceHash)) {
            throw new Error(`${portableFilePath(info.sourcePath, sourceFolder)} changed during indexing; re-index again.`);
          }
          const chunks = await splitDocuments(loaded, { chunkSize: indexSettings.chunkSize, chunkOverlap: indexSettings.chunkOverlap });
          for (const chunk of chunks) {
            const key = String(chunk.metadata.documentId);
            const list = byDocument.get(key);
            if (list) list.push(chunk.pageContent);
            else byDocument.set(key, [chunk.pageContent]);
          }
          return byDocument;
        })();
        reparsed.set(info.sourcePath, texts);
      }
      const text = (await texts).get(info.documentId)?.[info.position];
      if (text === undefined) {
        throw new Error(`The stored text of ${portableFilePath(info.sourcePath, sourceFolder)} could not be read from the active index, and reading the file again gave different chunks. Re-index with mode "full".`);
      }
      return text;
    };

    // Throttle: an event only when 2 s passed since the previous progress event of this step, or progress grew by
    // 5% of the total since then. Never for the final chunk (VECTOR_INDEXING_COMPLETED covers it).
    let lastEventAt = now();
    let lastEventCount = 0;
    // Chunks copied from the active index, chunks embedded, and copied chunks that had to be embedded instead.
    let copied = 0;
    let embeddedCount = 0;
    let fellBack = 0;
    // Chunks copied or embedded so far (all slices), and chunks written to the vector store.
    let progressed = 0;
    let written = 0;
    /** `count`: chunks done in step 5 (copied or embedded); it moves the progress bar. */
    const reportProgress = async (code: "CHUNKS_REUSED" | "CHUNKS_EMBEDDED" | "CHUNKS_WRITTEN", count: number) => {
      if (count >= total) return;
      const at = now();
      if (at - lastEventAt < PROGRESS_EVENT_MIN_INTERVAL_MS && count - lastEventCount < total * PROGRESS_EVENT_MIN_GROWTH) return;
      lastEventAt = at;
      lastEventCount = count;
      const toCopy = reusedChunkCount - fellBack;
      const toEmbed = total - toCopy;
      await onEvent?.({
        status: "running",
        stage: "indexing",
        code,
        message: code === "CHUNKS_REUSED"
          ? `Copying unchanged chunks (${copied} of ${toCopy}).`
          : code === "CHUNKS_EMBEDDED"
            ? `Embedding chunks (${embeddedCount} of ${toEmbed}).`
            : `Writing chunks into the vector store (${written} of ${total}).`,
        details: code === "CHUNKS_REUSED"
          ? { chunkCount: total, chunksCopied: copied }
          : code === "CHUNKS_EMBEDDED"
            ? { chunkCount: total, chunksEmbedded: embeddedCount }
            : { chunkCount: total, chunksWritten: written },
        progress: {
          phase: 5,
          phaseCount: JOB_PHASE_COUNT,
          itemsCompleted: count,
          itemsTotal: total,
          unit: "chunks",
        },
      });
    };

    // The job's cancel, or a sibling slice that failed (its error is the one the build reports). The pool has one
    // signal for all slices, so the combined signal is made once, not once per slice.
    let combinedSignal: AbortSignal | null = null;
    const processSlice = async (start: number, poolSignal: AbortSignal): Promise<void> => {
      combinedSignal ??= signal ? AbortSignal.any([signal, poolSignal]) : poolSignal;
      const sliceSignal = combinedSignal;
      if (sliceSignal.aborted) throw new Error("Build aborted");
      const slice = indexedChunks.slice(start, start + WRITE_SLICE_SIZE);
      const vectors: Array<number[] | undefined> = new Array(slice.length);
      // Copied chunks: their stored text and vector, read from the active index by id (no model involved).
      const reusedInSlice = slice.flatMap((chunk, index) => {
        const info = reusedInfoOf.get(chunk);
        return info ? [{ index, info }] : [];
      });
      if (reusedInSlice.length > 0) {
        let stored: Map<string, StoredChunk> | null = null;
        let readError: string | null = null;
        try {
          stored = activeIndex ? await activeIndex.getChunks(reusedInSlice.map(({ info }) => info.id), sliceSignal) : null;
        } catch (error) {
          if (sliceSignal.aborted) throw new Error("Build aborted");
          readError = error instanceof Error ? error.message : String(error);
        }
        let notCopied = 0;
        for (const { index, info } of reusedInSlice) {
          const hit = stored?.get(info.id);
          // No stored text (or the read failed): the unchanged file gives the same chunks again (same fingerprint).
          slice[index]!.pageContent = hit?.document ?? await reparsedTextOf(info);
          if (hit?.embedding) {
            vectors[index] = hit.embedding;
            copied += 1;
            progressed += 1;
          } else {
            notCopied += 1;
          }
        }
        if (notCopied > 0) {
          fellBack += notCopied;
          log(`${notCopied} copied chunks could not be read from the active index${readError ? ` (${readError})` : ""}; embedding them.`);
          await onEvent?.({
            status: "running",
            stage: "indexing",
            code: "CHUNK_COPY_FALLBACK",
            message: readError
              ? `Could not read ${notCopied} stored chunks from the active index (${readError}); embedding them instead.`
              : `${notCopied} stored chunks have no vector in the active index; embedding them instead.`,
            details: { chunkCount: notCopied, ...(readError ? { error: readError } : {}) },
          });
        }
        if (sliceSignal.aborted) throw new Error("Build aborted");
        await reportProgress("CHUNKS_REUSED", progressed);
      }
      // The rest (and any copied chunk whose vector was not found) is embedded.
      const toEmbed = slice.map((_, index) => index).filter((index) => !vectors[index]);
      for (let groupStart = 0; groupStart < toEmbed.length; groupStart += groupSize) {
        const group = toEmbed.slice(groupStart, groupStart + groupSize);
        // Through the model's scheduler: batches of concurrent jobs take turns, searches go first, and a cancelled
        // job's waiting batch leaves the queue.
        // Each chunk is embedded with its title (file name, sheet, section); the stored text stays without it.
        const embedded = await embedTitledDocumentBatch(
          embeddings,
          group.map((index) => ({ text: slice[index]!.pageContent, title: chunkTitle(slice[index]!.metadata) })),
          { jobId: input.jobId, signal: sliceSignal },
        );
        group.forEach((index, position) => {
          vectors[index] = embedded[position];
        });
        progressed += group.length;
        embeddedCount += group.length;
        if (sliceSignal.aborted) throw new Error("Build aborted");
        await reportProgress("CHUNKS_EMBEDDED", progressed);
      }
      if (sliceSignal.aborted) throw new Error("Build aborted");
      // Every vector of the index has the same length: the first one written creates the index with it.
      const sliceDimensions = vectors[0]!.length;
      const otherLength = vectors.find((vector) => vector!.length !== sliceDimensions);
      if (otherLength) {
        throw new Error(
          `The vectors of this index have different lengths (${sliceDimensions} and ${otherLength.length}): copied vectors do not `
            + "match the model's. Re-index with mode \"full\".",
        );
      }
      await ensureTarget(sliceDimensions);
      if (sliceSignal.aborted) throw new Error("Build aborted");
      const ids = slice.map((chunk) => `${chunk.metadata.documentId}:${chunk.metadata.chunkIndex}`);
      await vectorStore.addVectors(vectors as number[][], slice, { ids });
      // The same chunks, with the same title the embedding got, into the keyword index (synchronous, milliseconds).
      deps.keywordIndex?.addChunks(
        targetPhysicalCollection,
        slice.map((chunk, index) => ({
          id: ids[index]!,
          sourcePath: String(chunk.metadata.sourcePath),
          title: chunkTitle(chunk.metadata) ?? "",
          text: chunk.pageContent,
        })),
      );
      written += slice.length;
      // The bar follows the chunks done (copied or embedded), so the percent never goes back.
      await reportProgress("CHUNKS_WRITTEN", progressed);
    };
    await runSlices(total, WRITE_SLICE_SIZE, () => documentCallsAtOnce(embeddings), processSlice);
    // Once, after the last write and before the index is checked: the store's own tidying (LanceDB merges the
    // fragments of its many appends); most stores have none. Nothing written = no index to tidy.
    if (written > 0) {
      if (signal?.aborted) throw new Error("Build aborted");
      await vectorStore.finalize?.({ signal });
    }
    if (fellBack > 0) {
      // Copies that were embedded instead do not count as reused.
      reusedChunkCount -= fellBack;
      await input.onPlan?.({ mode: decision.mode, fullReason: decision.fullReason, reusedFileCount, reusedChunkCount });
    }
    await onEvent?.({
      status: "running",
      stage: "indexing",
      code: "VECTOR_INDEXING_COMPLETED",
      message: "Chunk indexing completed.",
      details: {
        chunkCount: indexedChunks.length,
      },
      progress: {
        phase: 5,
        phaseCount: JOB_PHASE_COUNT,
        itemsCompleted: indexedChunks.length,
        itemsTotal: indexedChunks.length,
        unit: "chunks",
      },
    });

    if (signal?.aborted) throw new Error("Build aborted");
    log(`Verifying readability of physical collection "${targetPhysicalCollection}"`);
    await onEvent?.({
      status: "running",
      stage: "verifying",
      code: "READABILITY_CHECK_STARTED",
      message: "Checking that the new index version can be read.",
      details: {
        targetPhysicalCollection,
      },
      progress: {
        phase: 6,
        phaseCount: JOB_PHASE_COUNT,
      },
    });
    await assertReadable({
      name: targetPhysicalCollection,
      runtimeConfig,
      abortSignal: signal,
      timeoutMs: runtimeConfig.readyTimeoutMs,
      ...targetArg(),
    });
    await onEvent?.({
      status: "running",
      stage: "verifying",
      code: "READABILITY_CHECK_COMPLETED",
      message: "The new index version can be read.",
      details: {
        targetPhysicalCollection,
      },
      progress: {
        phase: 6,
        phaseCount: JOB_PHASE_COUNT,
      },
    });

    const output = {
      sourceDocumentCount: documents.length,
      parsedSourceDocumentCount: analysis.loadedDocumentCount,
      indexedFileCount: analysis.sourceFiles.length,
      chunkCount: indexedChunks.length,
      mode: decision.mode,
      fullReason: decision.fullReason,
      reusedFileCount,
      reusedChunkCount,
      indexSettings,
      dimensions: targetDimensions,
    };

    emitOperationalLog(input.logEvent, {
      tenantId: collection.tenantId,
      collectionId: collection.id,
      physicalCollection: targetPhysicalCollection,
      jobId: input.jobId,
      operation: "index_build",
      status: "succeeded",
      latencyMs: Date.now() - startedAt,
      details: {
        targetVersion,
        sourceDocumentCount: output.sourceDocumentCount,
        parsedSourceDocumentCount: output.parsedSourceDocumentCount,
        indexedFileCount: output.indexedFileCount,
        chunkCount: output.chunkCount,
        mode: output.mode,
        fullReason: output.fullReason,
        reusedFileCount,
        reusedChunkCount,
      },
    });

    return output;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`Build failed: ${message}. Attempting to clean up target physical collection...`);
    try {
      // Best effort (the store may be the reason the build failed): the cleanup cycle makes one more pass over the
      // record of a failed build. That pass may also come while a cancelled build is still ending: the index is
      // created once (targetCreation) and no write creates one, so a dropped index stays dropped.
      // Only in the job's own store; a store that is not installed holds nothing of this job.
      if (targetResolved) {
        // A creation still in flight finishes (or fails) first, so the drop cannot run before it.
        await (targetCreation as Promise<void> | null)?.catch(() => {});
        await deleteCollection({
          name: targetPhysicalCollection,
          runtimeConfig,
          ...targetArg(),
        });
      }
    } catch (deleteError) {
      const deleteMessage = deleteError instanceof Error ? deleteError.message : String(deleteError);
      log(`Best-effort target physical cleanup failed: ${deleteMessage}`);
    }
    try {
      deps.keywordIndex?.dropTable(targetPhysicalCollection);
    } catch (dropError) {
      log(`Best-effort keyword index cleanup failed: ${dropError instanceof Error ? dropError.message : String(dropError)}`);
    }
    emitOperationalLog(input.logEvent, {
      tenantId: collection.tenantId,
      collectionId: collection.id,
      physicalCollection: targetPhysicalCollection,
      jobId: input.jobId,
      operation: "index_build",
      status: "failed",
      latencyMs: Date.now() - startedAt,
      errorCode: "INDEX_BUILD_FAILED",
      message,
      details: {
        targetVersion,
      },
    });
    throw error;
  }
}
