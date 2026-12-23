import type { Document } from "@langchain/core/documents";
import type { EmbeddingsInterface } from "@langchain/core/embeddings";
import type { VectorStore } from "@langchain/core/vectorstores";
import type { DistanceMetric } from "../config.js";
import type { NormalizedMetadataFilter } from "../metadataFilter.js";

/**
 * The one score scale of every adapter: a distance, lower is better, defined per metric from the two vectors:
 *
 * - `l2` → squared Euclidean distance Σ(aᵢ − bᵢ)²
 * - `cosine` → 1 − cos(a, b)
 * - `ip` → 1 − a·b (inner product)
 *
 * The threshold setting (`retrievalDistanceThreshold`, stored per collection) and the API field `distanceScore`
 * are distances on this scale; an adapter whose database returns something else (a similarity, a scaled distance)
 * converts it to this scale in its own file, so the ordering and the threshold mean the same on every database.
 * `canonicalDistance` is the reference implementation the conformance suite checks every adapter against.
 */
export function canonicalDistance(metric: DistanceMetric, a: number[], b: number[]): number {
  if (a.length !== b.length) {
    throw new Error(`Vectors must have the same length to compare (${a.length} vs ${b.length}).`);
  }
  let dot = 0;
  switch (metric) {
    case "l2": {
      let sum = 0;
      for (let i = 0; i < a.length; i += 1) {
        const difference = a[i]! - b[i]!;
        sum += difference * difference;
      }
      return sum;
    }
    case "cosine": {
      let normA = 0;
      let normB = 0;
      for (let i = 0; i < a.length; i += 1) {
        dot += a[i]! * b[i]!;
        normA += a[i]! * a[i]!;
        normB += b[i]! * b[i]!;
      }
      if (normA === 0 || normB === 0) return 1;
      return 1 - dot / (Math.sqrt(normA) * Math.sqrt(normB));
    }
    case "ip": {
      for (let i = 0; i < a.length; i += 1) dot += a[i]! * b[i]!;
      return 1 - dot;
    }
  }
}

/**
 * The collection does not exist: raised by adapters (and only adapters) when a store-independent operation names a
 * missing collection. Adapters convert their database's own "not found" error into this; callers check with
 * `isCollectionNotFoundError` and the API answers it in one place (`vectorStoreErrorToRagQueryError` in src/rag.ts).
 */
export class CollectionNotFoundError extends Error {
  readonly collectionName: string;

  constructor(collectionName: string) {
    super(`Collection not found: ${collectionName}`);
    this.name = "CollectionNotFoundError";
    this.collectionName = collectionName;
  }
}

/**
 * The vector of a query or a write does not fit the dimension the collection's index was built with. Raised by
 * adapters (and only adapters): each one turns its database's own error for it into this, with both numbers, so no
 * caller outside `src/vectorStores/` has to read a database's message text. `src/rag.ts` answers it
 * 409 EMBEDDING_DIMENSION_MISMATCH.
 */
export class EmbeddingDimensionMismatchError extends Error {
  /** The dimension the collection's index was built with. */
  readonly expected: number;
  /** The dimension of the vector that was sent. */
  readonly got: number;

  constructor(expected: number, got: number) {
    super(`The collection's vectors have ${expected} dimensions, but got a ${got}-dimensional one.`);
    this.name = "EmbeddingDimensionMismatchError";
    this.expected = expected;
    this.got = got;
  }
}

/**
 * The store cannot be reached: its database refused the connection, is not running, or its address does not
 * resolve. Raised by adapters (and only adapters), which turn their client's own connection error into this, so no
 * caller outside `src/vectorStores/` has to recognise a connection failure by its text.
 *
 * A store that is **slow** is not this: the client sets no deadline of its own, so a slow store is stopped by the
 * caller's timeout first and rejects with the `OperationTimeoutError` of src/observability/timeout.ts. "Not
 * there" and "not answering in time" are different questions and carry different errors.
 *
 * The message is the database's own words, kept on purpose: the callers outside HTTP (index jobs, the cleanup, the
 * health checks) record them, and they are what an operator reads in a log. No API answer carries them —
 * `vectorStoreErrorToRagQueryError` in src/rag.ts answers an unreachable store 503 MODEL_BACKPRESSURE with a
 * message of ours. The **type** is what a caller checks; the words are for the log.
 */
export class VectorStoreUnreachableError extends Error {
  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message, options);
    this.name = "VectorStoreUnreachableError";
  }
}

/**
 * True when an adapter reports that the collection does not exist. It checks the **type only**: an adapter converts
 * its database's own "not found" error (Chroma's `ChromaNotFoundError`, its 400/422 messages) into a
 * `CollectionNotFoundError` inside `src/vectorStores/`, and nothing outside that folder reads an error's message —
 * a message is not a contract, and a plain error that merely says "Collection not found" (the registry throws one
 * for an unknown collection id) is not a vector store error.
 */
export function isCollectionNotFoundError(error: unknown): boolean {
  return error instanceof CollectionNotFoundError;
}

/** True when an adapter reports that its database cannot be reached. It checks the **type only**, as above. */
export function isVectorStoreUnreachableError(error: unknown): error is VectorStoreUnreachableError {
  return error instanceof VectorStoreUnreachableError;
}

/** Key of the vector distance on the documents `distancesByIds` returns (never leaves the search). */
export const CHUNK_DISTANCE_KEY = "__distance";

/**
 * A search filter in the words of one database, exactly as the adapter that talks to it builds it: the object goes
 * straight into that database's search (the `filter` argument of `similaritySearchVectorWithScore`), so the
 * database keeps only the rows the filter names and takes the top-k **after** it. Which keys and operators it has
 * is the adapter's business and no caller's; `src/vectorStores/` is the only home of a database's query shape.
 */
export type SearchFilter = Record<string, unknown>;

/**
 * The empty-list rule of `VectorStoreAdapter.searchFilter`, in one place: every adapter calls it first, so
 * "no files" is an error on every database instead of a filter one of them reads as "every file".
 */
/**
 * A metadata-filtered search on a collection whose index was built before metadata became filterable: the rows
 * are there, but the database holds nothing it could match the conditions against, so answering would mean
 * silently ignoring the filter. Re-indexing the collection builds the index in the filterable shape.
 */
export class MetadataFilterNotSupportedError extends Error {
  readonly collectionName: string;

  constructor(collectionName: string) {
    super(`The collection ${collectionName} was indexed before metadata filtering existed; re-index it to search by metadata.`);
    this.name = "MetadataFilterNotSupportedError";
    this.collectionName = collectionName;
  }
}

export function assertSourcePaths(sourcePaths: readonly string[]): void {
  if (sourcePaths.length === 0) {
    throw new Error("A search limited to files needs at least one file name; a request that names none is answered before the search.");
  }
}

/** One stored chunk of an index, as listed for an incremental re-index: id and metadata only (no text, no vector). */
export type IndexedChunk = {
  id: string;
  metadata: Record<string, string | number | boolean | null>;
};

/** The stored text and vector of one chunk; null when the store has none for it. */
export type StoredChunk = { document: string | null; embedding: number[] | null };

/** Reads an existing (active) physical collection, for an incremental re-index. */
export type IndexReader = {
  /**
   * Every chunk's id and metadata, read in pages. No texts and no vectors, so listing a large index stays small;
   * those are read per write slice with getChunks.
   */
  listChunks(signal?: AbortSignal): Promise<IndexedChunk[]>;
  /** How many chunks the index holds, to check that the listing is complete. */
  count?(signal?: AbortSignal): Promise<number>;
  /** The stored text and vector of these chunk ids; ids that are not stored are missing from the map. */
  getChunks(ids: string[], signal?: AbortSignal): Promise<Map<string, StoredChunk>>;
};

/**
 * What RAGStation needs from a vector database beyond what LangChain's `VectorStore` offers: creating and dropping
 * collections, readability and counts, chunk reads by id / metadata / page, stored vectors, and the LangChain
 * `VectorStore` itself. One implementation per database (Chroma: `src/vectorStores/chroma.ts`); every implementation
 * must pass the conformance suite (`test/helpers/vectorStoreConformance.ts`) and return distances on the scale
 * defined by `canonicalDistance`.
 *
 * Timeouts: callers pass `timeoutMs`/`signal` per call where they have one (readiness checks use the configured
 * ready timeout, searches the RAG timeout); an adapter applies its database's own deadline when the caller names
 * none. Every method that names a collection rejects with `CollectionNotFoundError` when it does not exist, unless
 * stated otherwise (`deleteCollection` treats it as done).
 *
 * An adapter rejects with its database's errors nowhere: it converts what it recognises into the typed errors above
 * (`CollectionNotFoundError`, `EmbeddingDimensionMismatchError`, `VectorStoreUnreachableError`) and lets everything
 * else through unchanged. A caller checks types, never messages — the conformance suite
 * (`test/helpers/vectorStoreConformance.ts`) is what checks an adapter keeps that promise.
 */
export type VectorStoreAdapter = {
  /**
   * The kind of database this adapter talks to (`"chroma"`, `"memory"`, …). Each adapter sets it, so what
   * `GET /ready` reports as `dependencies.vectorStore.type` is the store actually in use and never a constant of
   * the route.
   */
  readonly type: string;
  /**
   * Creates a physical collection with the given distance metric, and the collection's own database configuration
   * when it has one: what the database needs beyond the metric (the settings of its distance index, for example).
   * The shape belongs to the adapter that receives it; nothing here names a database.
   */
  createCollection(input: {
    name: string;
    distanceMetric: DistanceMetric;
    storeConfiguration?: Record<string, unknown>;
  }): Promise<void>;
  /** Resolves with the chunk count when the collection can be read; rejects with `CollectionNotFoundError` when it does not exist. */
  assertReadable(input: { name: string; timeoutMs?: number; abortSignal?: AbortSignal }): Promise<{ count: number }>;
  /** Deletes a collection; a collection that does not exist is not an error. */
  deleteCollection(input: { name: string }): Promise<void>;
  /** The database is alive. */
  heartbeat(input?: { timeoutMs?: number }): Promise<void>;
  /**
   * Loads the chunks with these ids from a collection, with their distance (on the `canonicalDistance` scale, in
   * `metadata.__distance`) to the query vector. Ids that do not exist are left out; the order is the store's.
   */
  distancesByIds(input: {
    collectionName: string;
    queryVector: number[];
    ids: string[];
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<Document[]>;
  /**
   * Loads the chunks with these chunkIndex values from a collection (any file; the caller keeps those of the right
   * file): text and stored metadata, no vectors. chunkIndex is unique within a collection.
   */
  chunksByIndexes(input: {
    collectionName: string;
    chunkIndexes: number[];
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<Document[]>;
  /**
   * The filter that limits a search, **in the words of this adapter's database**: each adapter builds it in its
   * own file and its database applies it to its own rows before the top-k, so a search over a few files of a large
   * index still returns k passages of those files, and a metadata condition narrows the candidates inside the
   * database rather than after them. The retrieval code hands it to the store's `similaritySearchVectorWithScore`
   * as that store's own `filter` argument; nothing outside `src/vectorStores/` reads what it holds.
   *
   * `sourcePaths` limits the search to those files, `metadata` to the chunks whose stored metadata satisfies every
   * condition (`src/metadataFilter.ts`; the keys are already stored keys, the conditions already validated); both
   * present are AND-ed. Neither present resolves to `undefined` — no filter — so the caller can pass the result
   * straight through. A store with no database of its own (the in-memory one, used by tests) filters the chunks it
   * holds the same way, before it ranks them.
   *
   * An empty file list is refused with an error: "these files, none of them" must never turn into "every file"
   * through an adapter whose database reads an empty filter as no filter at all. A caller that has no file to
   * search answers before it searches.
   */
  searchFilter(input: {
    collectionName: string;
    sourcePaths?: readonly string[];
    metadata?: NormalizedMetadataFilter;
  }): Promise<SearchFilter | undefined>;
  /**
   * Every distinct `sourcePath` value the collection stores, each one once, in no particular order: what the
   * collection's chunks say about where they were indexed from, however many chunks there are. Where the database
   * has no distinct aggregation of its own (Chroma, Qdrant, Weaviate, OpenSearch) the adapter reads its rows in pages,
   * metadata only, and keeps the distinct values; where it has one (PostgreSQL) it lets the database do it.
   *
   * An empty collection gives an empty list; a collection that does not exist is the typed not-found error, as
   * everywhere else here.
   *
   * One caller needs it, and only when a search has already come back empty: a search limited to files that found
   * no chunk reads the collection's stored paths to tell "this index was built under another root, so its chunks
   * carry paths this server does not have" from "there is nothing here" (see `filesStoredUnderAnotherRoot` in
   * src/documents/searchFiles.ts). That caller gives the whole read one deadline (`timeoutMs` with a `signal`), so
   * a huge index stops the read rather than the request; a read that stops answers the search as it would have
   * without the check. A paged adapter spends that budget on the **whole** read and not on each page of it
   * (`readAllPages` in src/vectorStores/pagedRead.ts is where the pages and the deadline live), and stops asking
   * for pages when it runs out, so it does not carry on through the collection in the background. A search that
   * finds chunks never pays for it.
   */
  distinctSourcePaths(input: {
    collectionName: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<string[]>;
  /**
   * Removes every chunk of one source file (chunks carry the file's path in metadata.sourcePath). Returns how many
   * chunks and loaded documents were removed.
   */
  deleteSourceChunks(input: {
    collectionName: string;
    sourcePath: string;
    timeoutMs?: number;
  }): Promise<{ chunkCount: number; documentCount: number }>;
  /** Reads an existing collection for an incremental re-index: paged listing, count, stored texts and vectors. */
  openIndexReader(collectionName: string): IndexReader;
  /** The LangChain `VectorStore` of a collection: writing (addVectors/addDocuments) and similarity search. */
  vectorStore(collectionName: string, embeddings: EmbeddingsInterface): VectorStore;
  /**
   * Releases what the adapter holds open (a connection pool, for example); the server's shutdown calls it once,
   * after the jobs and the HTTP server have stopped. An adapter that holds nothing (Chroma, the in-memory one) has
   * none.
   */
  close?(): Promise<void>;
};
