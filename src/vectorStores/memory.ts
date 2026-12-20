import { Document } from "@langchain/core/documents";
import type { EmbeddingsInterface } from "@langchain/core/embeddings";
import { VectorStore } from "@langchain/core/vectorstores";
import type { DistanceMetric } from "../config.js";
import {
  canonicalDistance,
  CHUNK_DISTANCE_KEY,
  CollectionNotFoundError,
  EmbeddingDimensionMismatchError,
  VectorStoreUnreachableError,
  assertSourcePaths,
  type IndexedChunk,
  type IndexReader,
  type SourcePathFilter,
  type StoredChunk,
  type VectorStoreAdapter,
} from "./types.js";

/** One collection of the in-memory store: its distance metric and its chunks by id. */
type MemoryCollection = {
  distanceMetric: DistanceMetric;
  /** The dimension of the vectors it was written with; a database fixes it at the first write, so does this store. */
  dimensions?: number;
  chunks: Map<string, StoredChunk & { metadata: Record<string, unknown> }>;
};

/** The distance metric the in-memory store uses for a collection that was never created explicitly. */
const DEFAULT_METRIC: DistanceMetric = "l2";

/**
 * The dimension a write fixes for a collection, the way a database does: the first vector names it and every later
 * one must have that length, or the write is refused with the same typed error every database raises
 * (`EmbeddingDimensionMismatchError`).
 */
function rememberDimension(collection: MemoryCollection, vector: number[]): void {
  if (collection.dimensions === undefined) collection.dimensions = vector.length;
  else if (collection.dimensions !== vector.length) {
    throw new EmbeddingDimensionMismatchError(collection.dimensions, vector.length);
  }
}

/**
 * A query vector must fit the dimension the collection was written with, or the query is refused with the typed
 * error every database raises. An empty collection has no dimension yet and simply answers nothing.
 */
function assertQueryDimension(collection: MemoryCollection, query: number[]): void {
  if (collection.dimensions !== undefined && collection.dimensions !== query.length) {
    throw new EmbeddingDimensionMismatchError(collection.dimensions, query.length);
  }
}

/**
 * The file list of a search filter, as the in-memory adapter builds it (`sourcePathFilter` below): the `$in` shape
 * of a "one of these values" filter, the one the Chroma adapter sends to Chroma, so a test of the retrieval code
 * writes the same filter it would write against a database. Null when the filter names no files (every chunk).
 */
function sourcePathFilterValues(filter: SourcePathFilter | undefined): Set<string> | null {
  const clause = filter?.sourcePath;
  if (!isRecord(clause)) return null;
  const values = clause.$in;
  if (!Array.isArray(values)) return null;
  return new Set(values.map(String));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * The in-memory `VectorStore`: brute force over the collection's chunks with `canonicalDistance`, best first.
 * It exists so unit tests of the retrieval code have a real (tiny) store; the adapter around it
 * (`createMemoryVectorStoreAdapter`) is what the conformance suite runs against.
 *
 * The collection is looked up on every operation, never when the store is built, so a store of a collection that
 * does not exist reports `CollectionNotFoundError` on its first search or write — as `ChromaVectorStore` does.
 */
export class MemoryVectorStore extends VectorStore {
  /** Finds the collection this store reads and writes; throws `CollectionNotFoundError` when it is gone. */
  private readonly resolveCollection: () => MemoryCollection;

  _vectorstoreType(): string {
    return "memory";
  }

  constructor(embeddings: EmbeddingsInterface, resolveCollection: () => MemoryCollection) {
    super(embeddings, {});
    this.resolveCollection = resolveCollection;
  }

  /** The collection of this store, read fresh on every operation (a collection can be dropped in the meantime). */
  private collection(): MemoryCollection {
    return this.resolveCollection();
  }

  async addVectors(
    vectors: number[][],
    documents: Document[],
    options?: { ids?: string[] },
  ): Promise<string[]> {
    if (vectors.length === 0) return [];
    if (vectors.length !== documents.length) throw new Error("Vectors and documents must have the same length");
    const ids = options?.ids ?? vectors.map((_, index) => `memory-${index}-${Date.now()}`);
    const collection = this.collection();
    vectors.forEach((vector, index) => {
      rememberDimension(collection, vector);
      collection.chunks.set(ids[index]!, {
        document: documents[index]!.pageContent,
        embedding: vector,
        metadata: { ...documents[index]!.metadata },
      });
    });
    return ids;
  }

  async addDocuments(documents: Document[], options?: { ids?: string[] }): Promise<string[]> {
    const vectors = await this.embeddings.embedDocuments(documents.map((document) => document.pageContent));
    return this.addVectors(vectors, documents, options);
  }

  async similaritySearchVectorWithScore(query: number[], k: number, filter?: SourcePathFilter): Promise<[Document, number][]> {
    const collection = this.collection();
    assertQueryDimension(collection, query);
    // The file limit is applied to the chunks before they are scored and sorted, so the k returned are the k best
    // of the named files — what a database does with the same filter — and not the first k of the whole collection.
    const allowed = sourcePathFilterValues(filter);
    const scored: Array<[Document, number]> = [];
    for (const [id, chunk] of collection.chunks) {
      if (!chunk.embedding) continue;
      if (allowed !== null && !allowed.has(String(chunk.metadata.sourcePath))) continue;
      const distance = canonicalDistance(collection.distanceMetric, query, chunk.embedding);
      scored.push([new Document({
        id,
        pageContent: chunk.document ?? "",
        metadata: { ...chunk.metadata },
      }), distance]);
    }
    scored.sort((left, right) => left[1] - right[1]);
    return scored.slice(0, k);
  }

  async delete(params: { ids?: string[] }): Promise<void> {
    const collection = this.collection();
    for (const id of params.ids ?? []) collection.chunks.delete(id);
  }
}

/**
 * The in-memory `VectorStoreAdapter`: every operation runs over a `Map` in this process, distances with
 * `canonicalDistance`. Used by the conformance suite (the store-independent half of it) and by unit tests that
 * need a real vector store without a database.
 *
 * `unreachable` makes every operation refuse the way a database that is not running does, with the typed
 * `VectorStoreUnreachableError`: a store in this process has no connection to fail, so a test that needs one says
 * so, and what the callers then do is the same as with any other database.
 */
export function createMemoryVectorStoreAdapter(input: { unreachable?: boolean } = {}): VectorStoreAdapter {
  const collections = new Map<string, MemoryCollection>();
  const refuse = (): void => {
    if (input.unreachable === true) throw new VectorStoreUnreachableError("The vector store is not reachable.");
  };
  const collectionOf = (name: string): MemoryCollection => {
    refuse();
    const collection = collections.get(name);
    if (!collection) throw new CollectionNotFoundError(name);
    return collection;
  };
  const ensureCollection = (name: string, distanceMetric: DistanceMetric = DEFAULT_METRIC): MemoryCollection => {
    let collection = collections.get(name);
    if (!collection) {
      collection = { distanceMetric, chunks: new Map() };
      collections.set(name, collection);
    }
    return collection;
  };

  return {
    type: "memory",

    async createCollection(input) {
      refuse();
      ensureCollection(input.name, input.distanceMetric);
    },

    async assertReadable(input) {
      return { count: collectionOf(input.name).chunks.size };
    },

    async deleteCollection(input) {
      refuse();
      // A collection that does not exist is not an error (the cleanup path relies on it).
      collections.delete(input.name);
    },

    async heartbeat() {
      refuse();
      // Always alive.
    },

    async distancesByIds(input) {
      if (input.ids.length === 0) return [];
      const collection = collectionOf(input.collectionName);
      assertQueryDimension(collection, input.queryVector);
      const docs: Document[] = [];
      for (const id of input.ids) {
        const chunk = collection.chunks.get(id);
        if (!chunk?.embedding) continue;
        const distance = canonicalDistance(collection.distanceMetric, input.queryVector, chunk.embedding);
        docs.push(new Document({
          id,
          pageContent: chunk.document ?? "",
          metadata: { ...chunk.metadata, [CHUNK_DISTANCE_KEY]: distance },
        }));
      }
      return docs;
    },

    async chunksByIndexes(input) {
      if (input.chunkIndexes.length === 0) return [];
      const collection = collectionOf(input.collectionName);
      const wanted = new Set(input.chunkIndexes);
      const docs: Document[] = [];
      for (const [id, chunk] of collection.chunks) {
        if (!wanted.has(chunk.metadata.chunkIndex as number)) continue;
        docs.push(new Document({
          id,
          pageContent: chunk.document ?? "",
          metadata: { ...chunk.metadata },
        }));
      }
      return docs;
    },

    async sourcePathFilter(input) {
      refuse();
      assertSourcePaths(input.sourcePaths);
      // The shape `MemoryVectorStore.similaritySearchVectorWithScore` reads (the one Chroma sends to Chroma).
      return { sourcePath: { $in: [...input.sourcePaths] } };
    },

    async sampleSourcePaths(input) {
      refuse();
      const paths: string[] = [];
      for (const chunk of collectionOf(input.collectionName).chunks.values()) {
        if (paths.length >= input.limit) break;
        const sourcePath = chunk.metadata.sourcePath;
        if (typeof sourcePath === "string") paths.push(sourcePath);
      }
      return paths;
    },

    async deleteSourceChunks(input) {
      const collection = collectionOf(input.collectionName);
      const documentIds = new Set<string>();
      let chunkCount = 0;
      for (const [id, chunk] of collection.chunks) {
        if (chunk.metadata.sourcePath !== input.sourcePath) continue;
        collection.chunks.delete(id);
        chunkCount += 1;
        const documentId = chunk.metadata.documentId;
        if (typeof documentId === "string") documentIds.add(documentId);
      }
      return { chunkCount, documentCount: documentIds.size };
    },

    openIndexReader(collectionName: string): IndexReader {
      return {
        async listChunks() {
          const chunks: IndexedChunk[] = [];
          for (const [id, chunk] of collectionOf(collectionName).chunks) {
            chunks.push({ id, metadata: chunk.metadata as IndexedChunk["metadata"] });
          }
          return chunks;
        },
        async count() {
          return collectionOf(collectionName).chunks.size;
        },
        async getChunks(ids: string[]) {
          const collection = collectionOf(collectionName);
          const stored = new Map<string, StoredChunk>();
          for (const id of ids) {
            const chunk = collection.chunks.get(id);
            if (!chunk) continue;
            stored.set(id, { document: chunk.document, embedding: chunk.embedding });
          }
          return stored;
        },
      };
    },

    vectorStore(collectionName: string, embeddings: EmbeddingsInterface): VectorStore {
      // Mirrors ChromaVectorStore: building the store never touches the database, and the collection must already
      // exist (`createCollection` is the only way to make one). A search or a write of a missing one reports the
      // not-found error at that moment instead of creating it, exactly as Chroma's client does.
      return new MemoryVectorStore(embeddings, () => collectionOf(collectionName));
    },
  };
}
