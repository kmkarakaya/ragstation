/**
 * The vector store contract. Every backend (Chroma, Qdrant, pgvector, Weaviate, Milvus, LanceDB, and the in-memory one
 * for tests) implements exactly this, so indexing, retrieval, readiness and cleanup never talk to a database client
 * directly. One physical collection ("index") holds one index version of one RAGStation collection (blue/green).
 *
 * Semantics every adapter must keep identical (the conformance suite in test/integration checks them):
 * - Distances are on Chroma's scale, smaller = closer: "l2" = SQUARED Euclidean distance, "cosine" = 1 - cosine
 *   similarity, "ip" = 1 - dot product. The public `distanceScore` and every collection's distance threshold
 *   (default 1.2) depend on it, so an adapter whose database returns a similarity or a plain L2 converts it.
 * - Results of `query` are sorted ascending by that distance.
 * - Ids are opaque strings such as `file:3fa9c2b1d4e5:0:17` (colons included) and come back exactly as written; an
 *   adapter whose database only accepts UUIDs or integers maps them (e.g. UUIDv5) and stores the original.
 * - Index names are RAGStation physical collection names (`rag_<tenant>_<collectionId>_<version>`, `[a-z0-9._-]`, up
 *   to 512 characters); an adapter whose database restricts names maps them deterministically (see `nativeName`).
 * - Metadata is flat (string | number | boolean | null) and comes back with the same types: numbers stay numbers.
 * - Nothing is ever created implicitly: `upsert`, `query`, `count`, `scan`, `getByIds` and `deleteWhereEquals` on a
 *   missing index throw `VectorStoreError("not_found")`, they never create an empty one.
 * - `count` is exact and sees every write that has resolved (read-your-writes).
 */

export const VECTOR_STORE_KINDS = ["chroma", "qdrant", "pgvector", "weaviate", "milvus", "lancedb", "memory"] as const;
export type VectorStoreKind = (typeof VECTOR_STORE_KINDS)[number];

/** Same values as DISTANCE_METRICS in src/config.ts (kept here so this module has no dependencies). */
export type VectorDistanceMetric = "l2" | "cosine" | "ip";

/** Flat metadata, exactly what is stored with a chunk today (the text splitter's `loc` is flattened to locFrom/locTo). */
export type ChunkMetadata = Record<string, string | number | boolean | null>;

/** Per call: an abort signal and a time budget. Adapters stop waiting (and, where the client allows it, cancel). */
export type VectorStoreCallOptions = { signal?: AbortSignal; timeoutMs?: number };

export type VectorStoreChunk = {
  id: string;
  /** The chunk text (without the embedding title). */
  text: string;
  vector: number[];
  metadata: ChunkMetadata;
};

export type VectorStoreMatch = {
  id: string;
  text: string;
  metadata: ChunkMetadata;
  /** Chroma scale, see the module comment; ascending in a result list. */
  distance: number;
};

/** One listed chunk of an index: id and metadata only (no text, no vector), so listing a large index stays small. */
export type VectorStoreListedChunk = { id: string; metadata: ChunkMetadata };

/** The stored text, vector and metadata of one chunk; text and vector are null when the store has none for it. */
export type VectorStoreStoredChunk = { text: string | null; vector: number[] | null; metadata: ChunkMetadata };

export type CreateIndexSpec = {
  name: string;
  metric: VectorDistanceMetric;
  /**
   * Vector length. Only Chroma infers it from the first write; every other store (LanceDB included) needs it here and
   * rejects a missing value with `invalid_request`. Callers pass it whenever they know it (the build creates the index
   * after the first embedding batch, or from the first copied vector).
   */
  dimensions?: number;
};

export type VectorStorePing = { latencyMs: number; version?: string };

/** Sizes the callers respect (they slice their work by these). */
export type VectorStoreLimits = {
  /** Most chunks per `upsert`. */
  maxWriteBatch: number;
  /** Most ids per `getByIds`. */
  maxIdsPerGet: number;
  /** Most chunks per page yielded by `scan`. */
  maxScanPage: number;
  /** Most results per `query`. */
  maxTopK: number;
};

export interface VectorStore {
  readonly kind: VectorStoreKind;
  /** Store id as configured (one store per kind: the id is the kind, e.g. "chroma"). */
  readonly id: string;
  readonly limits: VectorStoreLimits;

  /** Reachability and server version, for /ready, validation and the setup wizard. Throws VectorStoreError. */
  ping(options?: VectorStoreCallOptions): Promise<VectorStorePing>;

  /** Creates an empty index; throws `already_exists` when it exists. */
  createIndex(spec: CreateIndexSpec, options?: VectorStoreCallOptions): Promise<void>;

  /** Deletes an index and everything in it; a missing index counts as deleted (idempotent). */
  dropIndex(name: string, options?: VectorStoreCallOptions): Promise<void>;

  /** Whether the index exists (no exception for a missing one). */
  hasIndex(name: string, options?: VectorStoreCallOptions): Promise<boolean>;

  /** Exact number of chunks in the index. */
  count(name: string, options?: VectorStoreCallOptions): Promise<number>;

  /** Writes (inserts or replaces by id) up to `limits.maxWriteBatch` chunks. */
  upsert(name: string, chunks: VectorStoreChunk[], options?: VectorStoreCallOptions): Promise<void>;

  /** The `topK` nearest chunks to `vector`, ascending by distance (Chroma scale). */
  query(name: string, vector: number[], topK: number, options?: VectorStoreCallOptions): Promise<VectorStoreMatch[]>;

  /** Every chunk's id and metadata, page by page (cursor-based where the database caps offsets). */
  scan(name: string, options?: VectorStoreCallOptions & { pageSize?: number }): AsyncIterable<VectorStoreListedChunk[]>;

  /** Stored text, vector and metadata for these ids; ids that are not stored are absent from the map. */
  getByIds(name: string, ids: string[], options?: VectorStoreCallOptions): Promise<Map<string, VectorStoreStoredChunk>>;

  /**
   * Deletes every chunk whose metadata `field` equals `value` (today only "sourcePath") and returns what was deleted,
   * so callers can count the removed chunks and documents.
   */
  deleteWhereEquals(
    name: string,
    field: string,
    value: string,
    options?: VectorStoreCallOptions,
  ): Promise<{ ids: string[]; metadatas: ChunkMetadata[] }>;

  /**
   * Optional: called once by an index build after its last write, before the index is checked and activated. A store
   * whose writes leave work behind does it here (LanceDB merges the fragment files of its many appends into few);
   * the others have no such method. A missing index is `not_found`. Reads give the same results before and after.
   */
  finalize?(name: string, options?: VectorStoreCallOptions): Promise<void>;

  /** Releases clients and pools (server shutdown, tests). */
  close?(): Promise<void>;
}

/** Looks up an installed store by id; throws VectorStoreError("not_configured") for one that is not installed. */
export interface VectorStoreResolver {
  get(storeId: string): VectorStore;
  /** Every installed store, in the configured order (the first one is the fallback default). */
  list(): VectorStore[];
}
