import { Document } from "@langchain/core/documents";
import type { ResolvedConfig } from "../config.js";
import { RagQueryError } from "../rag.js";
import { assertValidChromaCollectionName } from "./ids.js";
import { isTimeoutOrAbortError } from "../observability/timeout.js";
import { isVectorStoreError } from "../vectorstores/errors.js";
import { vectorStoresFor } from "../vectorstores/resolver.js";
import { LEGACY_VECTOR_STORE_ID } from "../vectorstores/settings.js";
import { flattenChunkMetadata, referenceDistance } from "../vectorstores/shared.js";
import type { ChunkMetadata, VectorStore, VectorStoreCallOptions, VectorStoreStoredChunk } from "../vectorstores/types.js";

/**
 * Physical collections (one index version of a RAGStation collection) in a vector store. Everything here goes
 * through the VectorStore contract (src/vectorstores/types.ts), never a database client. Each function takes the
 * store that holds the index as `store` (the server always passes it: the index's own store, from the resolver);
 * without one, the runtime config's Chroma store (only callers that predate several stores, such as tests).
 */
type StoreInput = { runtimeConfig: ResolvedConfig; store?: VectorStore };

function storeOf(input: StoreInput): VectorStore {
  return input.store ?? vectorStoresFor(input.runtimeConfig).get(LEGACY_VECTOR_STORE_ID);
}

/** The distance metric (hnsw space) of a stored collection configuration; null when it names none. */
export function distanceMetricOf(chromaConfiguration: Record<string, unknown> | null | undefined): "l2" | "cosine" | "ip" | null {
  const hnsw = isRecord(chromaConfiguration) && isRecord(chromaConfiguration.hnsw) ? chromaConfiguration.hnsw : null;
  const space = hnsw?.space;
  return space === "l2" || space === "cosine" || space === "ip" ? space : null;
}

export async function createPhysicalChromaCollection(input: StoreInput & {
  name: string;
  distanceMetric: "l2" | "cosine" | "ip";
  /** The job's stored configuration; the index is created with `distanceMetric`, which always wins over its space. */
  chromaConfiguration?: Record<string, unknown>;
  /** Vector length, when known (Chroma infers it from the first write). */
  dimensions?: number;
}): Promise<void> {
  assertValidChromaCollectionName(input.name);
  await storeOf(input).createIndex({
    name: input.name,
    metric: input.distanceMetric,
    ...(input.dimensions !== undefined ? { dimensions: input.dimensions } : {}),
  });
}

export async function assertChromaCollectionReadable(input: StoreInput & {
  name: string;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
}): Promise<{ count: number }> {
  const timeoutMs = input.timeoutMs ?? input.runtimeConfig.readyTimeoutMs;

  try {
    const count = await storeOf(input).count(input.name, { timeoutMs, signal: input.abortSignal });
    return { count };
  } catch (error) {
    if (isVectorStoreError(error, "not_found")) {
      throw new RagQueryError("COLLECTION_NOT_FOUND", `Physical collection not found in the vector store: ${input.name}`, 404);
    }
    if (isVectorStoreError(error, "timeout") || isVectorStoreError(error, "aborted") || isTimeoutOrAbortError(error)) {
      throw new RagQueryError(
        "COLLECTION_STORAGE_INCONSISTENT",
        `The readability check of physical collection ${input.name} timed out or was aborted.`,
        503,
        { physicalCollection: input.name },
      );
    }
    if (isVectorStoreError(error, "unreachable")) {
      // A stopped vector store is a 503 (a network error, as for a search), never a 500.
      throw new RagQueryError(
        "MODEL_BACKPRESSURE",
        `Network error during the readability check of ${input.name}: ${error.message}`,
        503,
        { physicalCollection: input.name },
      );
    }
    throw error;
  }
}

/** Deletes a physical collection; one that does not exist counts as deleted. */
export async function deletePhysicalChromaCollection(input: StoreInput & { name: string }): Promise<void> {
  await storeOf(input).dropIndex(input.name);
}

/**
 * Removes every chunk of one source file from a physical collection (chunks carry the file's absolute
 * path in metadata.sourcePath). Returns how many chunks and loaded documents were removed.
 */
export async function deleteSourceChunks(input: StoreInput & {
  name: string;
  sourcePath: string;
}): Promise<{ chunkCount: number; documentCount: number }> {
  const deleted = await storeOf(input).deleteWhereEquals(input.name, "sourcePath", input.sourcePath, {
    timeoutMs: input.runtimeConfig.readyTimeoutMs,
  });
  const documentIds = new Set(
    deleted.metadatas
      .map((metadata) => metadata.documentId)
      .filter((documentId): documentId is string => typeof documentId === "string"),
  );
  return { chunkCount: deleted.ids.length, documentCount: documentIds.size };
}

/** Writes embedded chunks into one physical collection (the build's step 5). */
export type ChunkWriter = {
  addVectors(vectors: number[][], documents: Document[], options: { ids: string[] }): Promise<unknown>;
  /** Called once by the build after its last write (the store's optional `finalize`). */
  finalize?(options?: VectorStoreCallOptions): Promise<void>;
};

/**
 * The build's writer: each chunk is stored under its id with its text (without the embedding title), its vector and
 * its metadata flattened as the stores keep it (`loc` becomes locFrom/locTo, as LangChain's Chroma wrapper wrote it).
 */
export function createChunkWriter(input: StoreInput & { collectionName: string }): ChunkWriter {
  const store = storeOf(input);
  return {
    async addVectors(vectors, documents, options) {
      if (vectors.length !== documents.length || options.ids.length !== documents.length) {
        throw new Error(`Vectors (${vectors.length}), documents (${documents.length}) and ids (${options.ids.length}) must have the same length.`);
      }
      for (let start = 0; start < documents.length; start += store.limits.maxWriteBatch) {
        const end = Math.min(documents.length, start + store.limits.maxWriteBatch);
        const chunks = [];
        for (let index = start; index < end; index++) {
          chunks.push({
            id: options.ids[index]!,
            text: documents[index]!.pageContent,
            vector: vectors[index]!,
            metadata: flattenChunkMetadata(documents[index]!.metadata),
          });
        }
        await store.upsert(input.collectionName, chunks);
      }
      return options.ids;
    },
    async finalize(options) {
      await store.finalize?.(input.collectionName, options);
    },
  };
}

type ChunksByIdInput = StoreInput & {
  collectionName: string;
  ids: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
};

/** The stored chunks with these ids, in the order asked; ids that do not exist are left out. */
async function loadStoredChunks(input: ChunksByIdInput): Promise<Array<{ id: string; chunk: VectorStoreStoredChunk }>> {
  const store = storeOf(input);
  const ids = [...new Set(input.ids)];
  const options = { timeoutMs: input.timeoutMs ?? input.runtimeConfig.ragTimeoutMs, signal: input.signal };
  const loaded: Array<{ id: string; chunk: VectorStoreStoredChunk }> = [];
  for (let start = 0; start < ids.length; start += store.limits.maxIdsPerGet) {
    const slice = ids.slice(start, start + store.limits.maxIdsPerGet);
    const found = await store.getByIds(input.collectionName, slice, options);
    for (const id of slice) {
      const chunk = found.get(id);
      if (chunk) loaded.push({ id, chunk });
    }
  }
  return loaded;
}

/** Key of the vector distance on the documents `queryChunksByIds` returns (never leaves the search). */
export const CHUNK_DISTANCE_KEY = "__distance";

/**
 * Loads the chunks with these ids from a physical collection, with their distance to the query vector (hybrid search:
 * keyword hits that the vector search did not return). The distance is computed from the stored vector on the scale
 * every store's `query` reports, so it needs the metric the index was built with. Ids that do not exist (for example a
 * keyword row of a file deleted a moment ago) are left out. Each Document has `id` = the chunk id, `pageContent` = the
 * chunk text and `metadata` = the stored metadata plus the distance in `metadata.__distance` (CHUNK_DISTANCE_KEY).
 */
export async function queryChunksByIds(input: ChunksByIdInput & {
  queryVector: number[];
  distanceMetric: "l2" | "cosine" | "ip";
}): Promise<Document[]> {
  const docs: Document[] = [];
  for (const { id, chunk } of await loadStoredChunks(input)) {
    if (!chunk.vector) continue;
    docs.push(new Document({
      id,
      pageContent: chunk.text ?? "",
      metadata: { ...chunk.metadata, [CHUNK_DISTANCE_KEY]: referenceDistance(input.distanceMetric, input.queryVector, chunk.vector) },
    }));
  }
  return docs;
}

/** Loads the chunks with these ids from a physical collection: text and stored metadata (neighbouring passages). */
export async function getChunksByIds(input: ChunksByIdInput): Promise<Document[]> {
  const loaded = await loadStoredChunks(input);
  return loaded.map(({ id, chunk }) => new Document({ id, pageContent: chunk.text ?? "", metadata: { ...chunk.metadata } }));
}

/** One stored chunk of an index, as listed for an incremental re-index: id and metadata only (no text, no vector). */
export type IndexedChunk = {
  id: string;
  metadata: ChunkMetadata;
};

/** The stored text and vector of one chunk; null when the store has none for it. */
export type StoredChunk = { document: string | null; embedding: number[] | null };

/** Reads an existing (active) physical collection, for an incremental re-index. */
export type ActiveIndexReader = {
  /**
   * Every chunk's id and metadata, read in pages. No texts and no vectors, so listing a large index stays small;
   * those are read per write slice with getChunks.
   */
  listChunks(signal?: AbortSignal): Promise<IndexedChunk[]>;
  /** How many chunks the index holds (exact), to check that the listing is complete. */
  count?(signal?: AbortSignal): Promise<number>;
  /** The stored text and vector of these chunk ids; ids that are not stored are missing from the map. */
  getChunks(ids: string[], signal?: AbortSignal): Promise<Map<string, StoredChunk>>;
};

export function createChromaIndexReader(input: StoreInput & { name: string }): ActiveIndexReader {
  const store = storeOf(input);
  const timeoutMs = input.runtimeConfig.readyTimeoutMs;

  return {
    async listChunks(signal) {
      const chunks: IndexedChunk[] = [];
      for await (const page of store.scan(input.name, { timeoutMs, signal })) {
        chunks.push(...page);
      }
      return chunks;
    },
    async count(signal) {
      return store.count(input.name, { timeoutMs, signal });
    },
    async getChunks(ids, signal) {
      const stored = new Map<string, StoredChunk>();
      for (let start = 0; start < ids.length; start += store.limits.maxIdsPerGet) {
        const found = await store.getByIds(input.name, ids.slice(start, start + store.limits.maxIdsPerGet), { timeoutMs, signal });
        for (const [id, chunk] of found) stored.set(id, { document: chunk.text, embedding: chunk.vector });
      }
      return stored;
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
