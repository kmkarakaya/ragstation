import { createHash, randomUUID } from "node:crypto";
import { Document } from "@langchain/core/documents";
import type { EmbeddingsInterface } from "@langchain/core/embeddings";
import { VectorStore } from "@langchain/core/vectorstores";
import { Client, errors } from "@opensearch-project/opensearch";
import type { DistanceMetric, ResolvedConfig } from "../config.js";
import { withTimeoutAndAbort } from "../observability/timeout.js";
import { readAllPages } from "./pagedRead.js";
import { toSearchedMetadata, toStoredMetadata } from "./storedMetadata.js";
import {
  canonicalDistance,
  CHUNK_DISTANCE_KEY,
  CollectionNotFoundError,
  EmbeddingDimensionMismatchError,
  VectorStoreUnreachableError,
  MetadataFilterNotSupportedError,
  assertSourcePaths,
  type IndexReader,
  type IndexedChunk,
  type StoredChunk,
  type VectorStoreAdapter,
} from "./types.js";

/**
 * The OpenSearch adapter. LangChain has no maintained first-party OpenSearch vector store (the community one is in
 * the sunset `@langchain/community` package), so this file keeps both sides of the integration in one place: a
 * project-owned LangChain `VectorStore` for writing and searching, and the official OpenSearch client for what the
 * `VectorStoreAdapter` contract needs beyond it.
 *
 * One OpenSearch index per physical collection. A chunk is one document whose `_id` is the SHA-256 of its chunk id;
 * the chunk id itself is the keyword field `chunkId`, because OpenSearch document ids are byte-limited and chunk ids
 * are not. `metadata` is stored in `_source` but not indexed (`enabled: false`), so metadata cannot explode or
 * conflict in the index mapping; the fields searches need are duplicated as explicit keyword/integer fields.
 *
 * - **The dimension at the first write.** `knn_vector` needs its dimension when the index is created, which
 *   `createCollection` is not told. The collection starts with a 1-dimensional placeholder; the first write of an
 *   empty collection with another dimension recreates it with the right dimension. As in the Qdrant adapter, the
 *   read/re-create step is one step per collection because index jobs write slices at once.
 * - **Scores.** OpenSearch answers a k-NN search with scores (higher is better), not distances. `toDistance` turns
 *   the documented Faiss/HNSW score of each space into the `canonicalDistance` scale (probed against OpenSearch
 *   3.9.0). Faiss may normalise cosine vectors internally, but `_source` keeps the vectors exactly as written
 *   (probed against OpenSearch 3.9), so the index reader can copy them.
 * - **Refresh.** Writes and bulk deletes use `refresh: "wait_for"`: a resolved write is visible to the count, search
 *   and file-delete calls that follow it, without forcing an extra refresh for every bulk request.
 * - **Errors.** `index_not_found_exception` becomes `CollectionNotFoundError`, OpenSearch's vector dimension
 *   mismatch `EmbeddingDimensionMismatchError`, and a failed connection `VectorStoreUnreachableError`; the client
 *   is given no short deadline of its own, so the caller's timeouts apply.
 */

/** OpenSearch's 255-byte index-name limit. The hash makes long or non-ASCII physical names safe. */
const MAX_INDEX_NAME = 255;
/** Documents read per search-after page while listing an index. */
const INDEX_READ_PAGE_SIZE = 1000;
/** ef_search above the largest over-fetch retrieval uses; higher values only cost search time. */
const KNN_EF_SEARCH = 200;
/** OpenSearch accepts wait_for/true/false for bulk refreshes. */
const WRITE_REFRESH = "wait_for" as const;

const SPACE_TYPES: Record<DistanceMetric, string> = { l2: "l2", cosine: "cosinesimil", ip: "innerproduct" };

/**
 * OpenSearch's k-NN score of a metric → the `canonicalDistance` scale. For Faiss/HNSW the documented scores are:
 * l2 `1 / (1 + d)`, cosine `(2 - d) / 2`, and inner product `1 / (1 + d)` when `d = -dot` is non-negative,
 * `-d + 1` when it is negative. RAGStation's inner-product distance is `1 - dot`, hence the two branches below.
 */
function toDistance(metric: DistanceMetric, score: number): number {
  if (metric === "l2") return 1 / score - 1;
  if (metric === "cosine") return 2 - 2 * score;
  return score <= 1 ? 1 / score : 2 - score;
}

/** The OpenSearch index of a physical collection: readable, lowercase, byte-bounded and collision-safe. */
export function openSearchIndexName(name: string): string {
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 16);
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_+]+/, "")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = `rs-${cleaned || "collection"}`;
  return `${base.slice(0, MAX_INDEX_NAME - hash.length - 1)}-${hash}`;
}

/** The document id of a chunk id: fixed length, ASCII, and stable across re-indexes. */
export function openSearchDocumentId(chunkId: string): string {
  return createHash("sha256").update(chunkId).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Node's network error codes for a server that is not there, wherever the client puts them. */
const UNREACHABLE_CODES = /\b(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)\b/;

function isConnectionError(error: unknown): boolean {
  if (error instanceof errors.ConnectionError || error instanceof errors.NoLivingConnectionsError) return true;
  if (error instanceof errors.ResponseError) return false;
  const values = [error, isRecord(error) ? error.cause : undefined];
  const codes = values.map((value) => (isRecord(value) && typeof value.code === "string" ? value.code : "")).join(" ");
  return UNREACHABLE_CODES.test(codes) || /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up/i.test(errorText(error));
}

function toConnectionError(error: unknown): unknown {
  return isConnectionError(error) ? new VectorStoreUnreachableError(errorText(error), { cause: error }) : error;
}

/** The type/reason chain of an OpenSearch response error, including caused_by (where the dimension mismatch is). */
function responseErrorText(error: errors.ResponseError): string {
  const parts: string[] = [];
  const visit = (value: unknown) => {
    if (!isRecord(value)) return;
    const type = typeof value.type === "string" ? value.type : "";
    const reason = typeof value.reason === "string" ? value.reason : "";
    if (type || reason) parts.push([type, reason].filter(Boolean).join(": "));
    if (Array.isArray(value.root_cause)) value.root_cause.forEach(visit);
    visit(value.caused_by);
  };
  visit(isRecord(error.body) ? error.body.error : undefined);
  return parts.join("; ") || error.message;
}

const OPENSEARCH_DIMENSION_MISMATCH = /Vector dimension mismatch\.\s*Expected:\s*(\d+),\s*Given:\s*(\d+)/i;

/**
 * An OpenSearch error becomes the store-independent error of types.ts when this file recognises it, and stays as it
 * is when it does not (an authentication failure, a rate limit, the caller's timeout).
 */
function toStoreError(error: unknown, collectionName: string): unknown {
  if (error instanceof CollectionNotFoundError || error instanceof EmbeddingDimensionMismatchError || error instanceof VectorStoreUnreachableError) {
    return error;
  }
  const unreachable = toConnectionError(error);
  if (unreachable !== error) return unreachable;
  const text = error instanceof errors.ResponseError ? responseErrorText(error) : errorText(error);
  const dimensions = OPENSEARCH_DIMENSION_MISMATCH.exec(text);
  if (dimensions) return new EmbeddingDimensionMismatchError(Number(dimensions[1]), Number(dimensions[2]));
  const status = error instanceof errors.ResponseError ? error.statusCode : undefined;
  if (status === 404 || /index_not_found_exception|no such index/i.test(text)) return new CollectionNotFoundError(collectionName);
  return error;
}

type CallOptions = { timeoutMs?: number; label?: string; abortSignal?: AbortSignal };

/** One OpenSearch call, with the caller's deadline when it has one, and its error converted before it leaves this file. */
async function openSearchCall<T>(collectionName: string, run: () => Promise<T>, options: CallOptions = {}): Promise<T> {
  try {
    const promise = run();
    return options.timeoutMs === undefined
      ? await promise
      : await withTimeoutAndAbort({
        promise,
        timeoutMs: options.timeoutMs,
        label: options.label ?? `OpenSearch ${collectionName}`,
        abortSignal: options.abortSignal,
      });
  } catch (error) {
    throw toStoreError(error, collectionName);
  }
}

/**
 * The client for RAG_OPENSEARCH_URL. Basic-auth credentials may be part of the URL, as with any database connection
 * string; they are passed as `auth` and removed from the node URL itself. TLS verification is Node's normal one
 * (a private CA can be added with NODE_EXTRA_CA_CERTS); no insecure certificate mode is hidden in this adapter.
 */
export function createOpenSearchClient(openSearchUrl: string): Client {
  const parsed = new URL(openSearchUrl);
  const username = parsed.username ? decodeURIComponent(parsed.username) : "";
  const password = parsed.password ? decodeURIComponent(parsed.password) : "";
  parsed.username = "";
  parsed.password = "";
  return new Client({
    node: parsed.toString(),
    ...(username ? { auth: { username, password } } : {}),
    // No deadline of the client's own: the caller's timeouts apply, as with the other stores.
    requestTimeout: 24 * 60 * 60 * 1000,
  });
}

type CollectionInfo = {
  index: string;
  metric: DistanceMetric;
  /** The vector dimension once the collection holds documents; null while it is empty. */
  dimensions: number | null;
  /** The dimension currently in the mapping, also of the empty placeholder. */
  declaredDimension: number;
  /** The `_meta.ragstation` mapping version: 2 indexes can filter on metadata, 1 indexes predate it. */
  mappingVersion: number;
};

type OpenSearchState = {
  client: Client;
  describe(name: string): Promise<CollectionInfo>;
  /** The collection's info with the dimension of this write, under one step per collection (`ensureDimensions`). */
  ensureDimensions(name: string, dimensions: number): Promise<CollectionInfo>;
};

type StoredHit = {
  id: string;
  score: number | null;
  source: Record<string, unknown>;
  sort: unknown[] | null;
};

function hitsOf(body: unknown): StoredHit[] {
  if (!isRecord(body) || !isRecord(body.hits) || !Array.isArray(body.hits.hits)) return [];
  return body.hits.hits.flatMap((hit) => {
    if (!isRecord(hit) || typeof hit._id !== "string") return [];
    return [{
      id: hit._id,
      score: typeof hit._score === "number" ? hit._score : null,
      source: isRecord(hit._source) ? hit._source : {},
      sort: Array.isArray(hit.sort) ? hit.sort : null,
    }];
  });
}

function readMetadata(source: Record<string, unknown>): Record<string, string | number | boolean | null> {
  const metadata: Record<string, string | number | boolean | null> = {};
  const stored = source.metadata;
  if (!isRecord(stored)) return metadata;
  for (const [key, value] of Object.entries(stored)) {
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") metadata[key] = value;
  }
  return metadata;
}

function readChunkId(hit: StoredHit): string {
  return typeof hit.source.chunkId === "string" ? hit.source.chunkId : hit.id;
}

function readText(source: Record<string, unknown>): string | null {
  return typeof source.content === "string" ? source.content : null;
}

function readVector(source: Record<string, unknown>): number[] | null {
  const vector = source.embedding;
  return Array.isArray(vector) && vector.every((value) => typeof value === "number") ? vector as number[] : null;
}

/** The first failed item of a bulk response, as text the same conversion rules can read. */
function bulkFailureText(body: unknown): string | null {
  if (!isRecord(body) || body.errors !== true || !Array.isArray(body.items)) return null;
  for (const item of body.items) {
    if (!isRecord(item)) continue;
    for (const operation of Object.values(item)) {
      if (!isRecord(operation) || !isRecord(operation.error)) continue;
      const parts: string[] = [];
      const visit = (value: unknown) => {
        if (!isRecord(value)) return;
        const type = typeof value.type === "string" ? value.type : "";
        const reason = typeof value.reason === "string" ? value.reason : "";
        if (type || reason) parts.push([type, reason].filter(Boolean).join(": "));
        visit(value.caused_by);
      };
      visit(operation.error);
      return parts.join("; ") || "bulk item failed";
    }
  }
  return "bulk item failed";
}

/** RAGStation's OpenSearch `VectorStore`: writing and k-NN searching, never creating an index implicitly. */
export class RagstationOpenSearchVectorStore extends VectorStore {
  private readonly physicalName: string;
  private readonly state: OpenSearchState;

  _vectorstoreType(): string {
    return "opensearch";
  }

  constructor(embeddings: EmbeddingsInterface, args: { collectionName: string; state: OpenSearchState }) {
    super(embeddings, args);
    this.physicalName = args.collectionName;
    this.state = args.state;
  }

  async ensureCollection(): Promise<CollectionInfo> {
    const name = this.physicalName;
    return openSearchCall(name, () => this.state.describe(name));
  }

  async addDocuments(documents: Document[], options?: { ids?: string[] }): Promise<string[]> {
    const texts = documents.map(({ pageContent }) => pageContent);
    return this.addVectors(await this.embeddings.embedDocuments(texts), documents, options) as Promise<string[]>;
  }

  async addVectors(vectors: number[][], documents: Document[], options?: { ids?: string[] }): Promise<string[]> {
    if (vectors.length === 0) return [];
    if (vectors.length !== documents.length) throw new Error("Vectors and documents must have the same length");
    const name = this.physicalName;
    // One step for the read and, on an empty collection, the re-creation: a concurrent writer waits on this one.
    const info = await openSearchCall(name, () => this.state.ensureDimensions(name, vectors[0]!.length));
    for (const vector of vectors) {
      if (vector.length !== info.dimensions) throw new EmbeddingDimensionMismatchError(info.dimensions!, vector.length);
    }
    // Indexing always passes explicit ids (`documentId:chunkIndex`); the generated ones are for callers that pass none.
    const ids = options?.ids ?? vectors.map(() => randomUUID());
    const operations = documents.flatMap((document, index) => {
      const storedMetadata = toStoredMetadata(document.metadata);
      const source = {
        content: document.pageContent,
        embedding: vectors[index]!,
        metadata: storedMetadata,
        chunkId: ids[index]!,
        sourcePath: typeof storedMetadata.sourcePath === "string" ? storedMetadata.sourcePath : undefined,
        documentId: typeof storedMetadata.documentId === "string" ? storedMetadata.documentId : undefined,
        chunkIndex: typeof storedMetadata.chunkIndex === "number" ? storedMetadata.chunkIndex : undefined,
      };
      return [
        { index: { _index: info.index, _id: openSearchDocumentId(ids[index]!) } },
        source,
      ];
    });
    await openSearchCall(name, async () => {
      const response = await this.state.client.bulk({ body: operations, refresh: WRITE_REFRESH });
      const failure = bulkFailureText(response.body);
      if (failure) throw new Error(`OpenSearch bulk write failed: ${failure}`);
    });
    return ids;
  }

  async similaritySearchVectorWithScore(
    query: number[],
    k: number,
    filter?: Record<string, unknown>,
  ): Promise<[Document, number][]> {
    const name = this.physicalName;
    const info = await openSearchCall(name, () => this.state.describe(name));
    // An empty collection holds only its placeholder mapping: nothing to find, whatever the query's dimension.
    if (info.dimensions === null) return [];
    if (query.length !== info.dimensions) throw new EmbeddingDimensionMismatchError(info.dimensions, query.length);
    const response = await openSearchCall(name, () => this.state.client.search({
      index: info.index,
      body: {
        size: k,
        query: {
          knn: {
            embedding: {
              vector: query,
              k,
              // Faiss does not reliably apply the index-level ef_search of the mapping here; the query
              // parameter is the one OpenSearch honours. 200 covers retrieval's largest over-fetch (150).
              method_parameters: { ef_search: Math.max(KNN_EF_SEARCH, k) },
              ...(filter ? { filter } : {}),
            },
          },
        },
        _source: ["content", "metadata", "chunkId"],
      },
    } as never));
    return hitsOf(response.body).map((hit) => [
      new Document({
        id: readChunkId(hit),
        pageContent: readText(hit.source) ?? "",
        metadata: toSearchedMetadata(hit.source.metadata),
      }),
      toDistance(info.metric, hit.score ?? 0),
    ]);
  }

  async delete(params: { ids?: string[]; filter?: Record<string, unknown> }): Promise<void> {
    const name = this.physicalName;
    const info = await this.ensureCollection();
    if (Array.isArray(params.ids)) {
      if (params.ids.length === 0) return;
      const operations = params.ids.flatMap((id) => [{ delete: { _index: info.index, _id: openSearchDocumentId(id) } }]);
      await openSearchCall(name, async () => {
        const response = await this.state.client.bulk({ body: operations, refresh: WRITE_REFRESH });
        const failure = bulkFailureText(response.body);
        if (failure) throw new Error(`OpenSearch bulk delete failed: ${failure}`);
      });
    } else if (params.filter) {
      await openSearchCall(name, () => this.state.client.deleteByQuery({
        index: info.index,
        // delete_by_query takes a boolean refresh, unlike bulk's wait_for.
        refresh: true,
        body: { query: params.filter },
      } as never));
    } else {
      throw new Error('You must provide one of "ids" or "filter".');
    }
  }
}

/** The OpenSearch `VectorStoreAdapter`, over one client shared by the stores it builds. */
export function createOpenSearchVectorStoreAdapter(runtimeConfig: ResolvedConfig): VectorStoreAdapter {
  if (!runtimeConfig.opensearchUrl) throw new Error("The OpenSearch store needs RAG_OPENSEARCH_URL.");
  const client = createOpenSearchClient(runtimeConfig.opensearchUrl);
  /** Collections whose dimension is known (they hold documents); their info never changes, so it is kept. */
  const fixed = new Map<string, CollectionInfo>();
  /** The step running for a collection: the writers of that collection wait on it (see `ensureDimensions`). */
  const fixing = new Map<string, Promise<CollectionInfo>>();

  function mapping(input: { name: string; metric: DistanceMetric; dimensions: number }) {
    return {
      settings: {
        index: {
          knn: true,
          "knn.algo_param.ef_search": KNN_EF_SEARCH,
          number_of_shards: 1,
          number_of_replicas: 0,
        },
      },
      mappings: {
        // Version 2: metadata is mapped (dynamic templates below) so a search can filter on it; version 1 indexes
        // hold metadata in _source only, and a metadata filter on one is the typed re-index error, never silence.
        _meta: { ragstation: 2, name: input.name, metric: input.metric },
        dynamic_templates: [
          {
            metadata_strings: {
              path_match: "metadata.*",
              match_mapping_type: "string",
              mapping: { type: "keyword", ignore_above: 8191 },
            },
          },
          {
            metadata_longs: {
              path_match: "metadata.*",
              match_mapping_type: "long",
              mapping: { type: "double" },
            },
          },
          {
            // OpenSearch knows no multi-type match (Elasticsearch's `long|double` is not in its parser), so the
            // integers and the floats are two templates; both become double, so a range query compares numbers as
            // numbers however they were written.
            metadata_doubles: {
              path_match: "metadata.*",
              match_mapping_type: "double",
              mapping: { type: "double" },
            },
          },
        ],
        properties: {
          content: { type: "text", index: false },
          embedding: {
            type: "knn_vector",
            dimension: input.dimensions,
            method: {
              name: "hnsw",
              space_type: SPACE_TYPES[input.metric],
              engine: "faiss",
              parameters: { ef_construction: 128, m: 16 },
            },
          },
          chunkId: { type: "keyword" },
          sourcePath: { type: "keyword" },
          documentId: { type: "keyword" },
          chunkIndex: { type: "integer" },
          // Booleans under metadata map themselves (dynamic mapping's own boolean type); the templates cover the
          // strings and the numbers. Every key stays a scalar — ingestion flattens the JSON fields — so nothing
          // nested is ever created here.
          metadata: { type: "object" },
        },
      },
    };
  }

  async function createIndex(index: string, name: string, metric: DistanceMetric, dimensions: number): Promise<void> {
    await client.indices.create({ index, body: mapping({ name, metric, dimensions }) } as never);
  }

  /** The collection's mapping, or `CollectionNotFoundError` when the index is gone. */
  async function indexEntry(name: string): Promise<{ index: string; entry: Record<string, unknown> }> {
    const index = openSearchIndexName(name);
    const response = await client.indices.get({ index });
    const body = response.body as unknown;
    const entry = isRecord(body) && isRecord(body[index]) ? body[index] : null;
    if (!entry) throw new Error(`OpenSearch returned no mapping for index ${index}.`);
    return { index, entry };
  }

  /** The collection's metric and, when it holds documents, its dimension; `CollectionNotFoundError` when it is gone. */
  async function describe(name: string): Promise<CollectionInfo> {
    const cached = fixed.get(name);
    if (cached) return cached;
    const { index, entry } = await indexEntry(name);
    const mappings = isRecord(entry.mappings) ? entry.mappings : {};
    const meta = isRecord(mappings._meta) ? mappings._meta : {};
    if ((meta.ragstation !== 1 && meta.ragstation !== 2) || meta.name !== name) {
      throw new Error(`The OpenSearch index ${index} exists, but it is not the RAGStation collection ${name}.`);
    }
    const metric = (Object.keys(SPACE_TYPES) as DistanceMetric[]).find((key) => key === meta.metric);
    if (!metric) throw new Error(`The OpenSearch index ${index} has no RAGStation distance metric.`);
    const properties = isRecord(mappings.properties) ? mappings.properties : {};
    const embedding = isRecord(properties.embedding) ? properties.embedding : {};
    const declaredDimension = typeof embedding.dimension === "number" ? embedding.dimension : null;
    if (declaredDimension === null) throw new Error(`The OpenSearch index ${index} has no knn_vector embedding dimension.`);
    const countResponse = await client.count({ index });
    const count = isRecord(countResponse.body) && typeof countResponse.body.count === "number" ? countResponse.body.count : 0;
    const described: CollectionInfo = { index, metric, dimensions: count > 0 ? declaredDimension : null, declaredDimension, mappingVersion: meta.ragstation as number };
    if (described.dimensions !== null) fixed.set(name, described);
    return described;
  }

  /**
   * The collection's info and its dimension: read, and on an empty collection given — the index is recreated with
   * that vector size unless it already has it. The read and re-creation are one step per collection, as in Qdrant:
   * OpenSearch cannot change a knn_vector dimension in place, and concurrent write slices must not observe the
   * moment between delete and create as a missing collection.
   */
  function ensureDimensions(name: string, dimensions: number): Promise<CollectionInfo> {
    const running = fixing.get(name);
    if (running) return running;
    const work = (async () => {
      const info = await describe(name);
      if (info.dimensions !== null) return info;
      if (info.declaredDimension !== dimensions) {
        await client.indices.delete({ index: info.index });
        await createIndex(info.index, name, info.metric, dimensions);
      }
      const result: CollectionInfo = { ...info, dimensions, declaredDimension: dimensions };
      fixed.set(name, result);
      return result;
    })().finally(() => fixing.delete(name));
    fixing.set(name, work);
    return work;
  }

  const state: OpenSearchState = { client, describe, ensureDimensions };
  /** The client's own second close never settles; closing the adapter is idempotent instead. */
  let closing: Promise<void> | null = null;

  /** Every document matching a query, page by page through search_after. The outer read owns the single deadline. */
  async function scanAll(
    name: string,
    info: CollectionInfo,
    query: Record<string, unknown>,
    source: string[],
    input: { timeoutMs?: number; label: string; signal?: AbortSignal },
  ): Promise<StoredHit[]> {
    return readAllPages<unknown[], StoredHit>({
      readPage: async (cursor) => {
        const response = await openSearchCall(name, () => client.search({
          index: info.index,
          body: {
            size: INDEX_READ_PAGE_SIZE,
            query,
            sort: [{ chunkId: { order: "asc" } }],
            ...(cursor ? { search_after: cursor } : {}),
            _source: source,
            track_total_hits: false,
          },
        } as never));
        const hits = hitsOf(response.body);
        const last = hits.at(-1);
        return {
          items: hits,
          next: hits.length > 0 && hits.length === INDEX_READ_PAGE_SIZE && last?.sort ? last.sort : null,
        };
      },
      timeoutMs: input.timeoutMs,
      label: input.label,
      abortSignal: input.signal,
    });
  }

  /** Chunks by chunk id, in bounded batches. The result order is the requested ids' order. */
  async function chunksByIds(name: string, info: CollectionInfo, ids: string[], source: string[]): Promise<Map<string, StoredHit>> {
    const found = new Map<string, StoredHit>();
    for (let start = 0; start < ids.length; start += INDEX_READ_PAGE_SIZE) {
      const batch = ids.slice(start, start + INDEX_READ_PAGE_SIZE);
      const response = await openSearchCall(name, () => client.search({
        index: info.index,
        body: {
          size: batch.length,
          query: { terms: { chunkId: batch } },
          _source: ["chunkId", ...source],
          track_total_hits: false,
        },
      } as never));
      for (const hit of hitsOf(response.body)) found.set(readChunkId(hit), hit);
    }
    return found;
  }

  async function bulkDelete(name: string, info: CollectionInfo, documentIds: string[]): Promise<void> {
    for (let start = 0; start < documentIds.length; start += INDEX_READ_PAGE_SIZE) {
      const operations = documentIds.slice(start, start + INDEX_READ_PAGE_SIZE).map((id) => ({ delete: { _index: info.index, _id: id } }));
      const response = await client.bulk({ body: operations, refresh: WRITE_REFRESH });
      const failure = bulkFailureText(response.body);
      if (failure) throw new Error(`OpenSearch bulk delete failed: ${failure}`);
    }
  }

  return {
    type: "opensearch",

    async createCollection(input) {
      // The 1-dimensional vector is a placeholder (see ensureDimensions); the metric is fixed in the index mapping.
      await openSearchCall(input.name, () => createIndex(openSearchIndexName(input.name), input.name, input.distanceMetric, 1));
    },

    async assertReadable(input) {
      const timeoutMs = input.timeoutMs ?? runtimeConfig.readyTimeoutMs;
      const info = await openSearchCall(input.name, () => describe(input.name), {
        timeoutMs,
        label: `OpenSearch describe ${input.name}`,
        abortSignal: input.abortSignal,
      });
      const response = await openSearchCall(input.name, () => client.count({ index: info.index }), {
        timeoutMs,
        label: `OpenSearch count ${input.name}`,
        abortSignal: input.abortSignal,
      });
      return { count: isRecord(response.body) && typeof response.body.count === "number" ? response.body.count : 0 };
    },

    async deleteCollection(input) {
      fixed.delete(input.name);
      try {
        // Its own deadline: a caller of this call has none to pass (the retired-index sweep).
        await openSearchCall(input.name, () => client.indices.delete({ index: openSearchIndexName(input.name) }), {
          timeoutMs: runtimeConfig.readyTimeoutMs,
          label: `OpenSearch deleteCollection ${input.name}`,
        });
      } catch (error) {
        // A collection that does not exist is not an error (the cleanup relies on it).
        if (!(error instanceof CollectionNotFoundError)) throw error;
      }
    },

    async heartbeat(input) {
      try {
        await withTimeoutAndAbort({
          promise: client.ping(),
          timeoutMs: input?.timeoutMs ?? runtimeConfig.readyTimeoutMs,
          label: "OpenSearch heartbeat",
        });
      } catch (error) {
        throw toConnectionError(error);
      }
    },

    async distancesByIds(input) {
      if (input.ids.length === 0) return [];
      const name = input.collectionName;
      return openSearchCall(name, async () => {
        const info = await describe(name);
        if (info.dimensions === null) return [];
        if (input.queryVector.length !== info.dimensions) {
          throw new EmbeddingDimensionMismatchError(info.dimensions, input.queryVector.length);
        }
        const stored = await chunksByIds(name, info, input.ids, ["content", "metadata", "embedding"]);
        const documents: Document[] = [];
        for (const id of input.ids) {
          const hit = stored.get(id);
          const vector = hit ? readVector(hit.source) : null;
          if (!hit || !vector) continue;
          documents.push(new Document({
            id,
            pageContent: readText(hit.source) ?? "",
            metadata: {
              ...readMetadata(hit.source),
              [CHUNK_DISTANCE_KEY]: canonicalDistance(info.metric, input.queryVector, vector),
            },
          }));
        }
        return documents;
      }, { timeoutMs: input.timeoutMs ?? runtimeConfig.ragTimeoutMs, label: `OpenSearch chunks by id in ${name}`, abortSignal: input.signal });
    },

    async chunksByIndexes(input) {
      if (input.chunkIndexes.length === 0) return [];
      const name = input.collectionName;
      return openSearchCall(name, async () => {
        const info = await describe(name);
        const hits = await scanAll(name, info, { terms: { chunkIndex: input.chunkIndexes } }, ["content", "metadata", "chunkId"], {
          timeoutMs: input.timeoutMs ?? runtimeConfig.ragTimeoutMs,
          label: `OpenSearch neighbouring chunks in ${name}`,
          signal: input.signal,
        });
        return hits.map((hit) => new Document({
          id: readChunkId(hit),
          pageContent: readText(hit.source) ?? "",
          metadata: readMetadata(hit.source),
        }));
      }, { timeoutMs: input.timeoutMs ?? runtimeConfig.ragTimeoutMs, label: `OpenSearch neighbouring chunks in ${name}`, abortSignal: input.signal });
    },

    async searchFilter(input) {
      // Query-DSL clauses AND-ed inside the knn query's filter: OpenSearch applies them during vector search, so
      // the k are the k closest chunks of the admitted rows alone. `sourcePath` is an explicit keyword field; the
      // metadata keys are the dynamic-template fields under `metadata` (keyword for strings, double for numbers),
      // which version-2 indexes carry — a version-1 index holds nothing to match them against, so a metadata
      // filter there is the typed re-index error rather than an empty or unfiltered answer.
      const metadataEntries = Object.entries(input.metadata ?? {});
      if (metadataEntries.length > 0) {
        const info = await describe(input.collectionName);
        if (info.mappingVersion < 2) throw new MetadataFilterNotSupportedError(input.collectionName);
      }
      const clauses: Array<Record<string, unknown>> = [];
      if (input.sourcePaths !== undefined) {
        assertSourcePaths(input.sourcePaths);
        clauses.push({ terms: { sourcePath: [...input.sourcePaths] } });
      }
      const negativeClauses: Array<Record<string, unknown>> = [];
      for (const [key, condition] of metadataEntries) {
        const field = `metadata.${key}`;
        switch (condition.op) {
          case "eq":
            clauses.push({ term: { [field]: condition.value } });
            break;
          case "ne":
            // `must_not` of the equality's own term: a chunk without the field fails the term, so the negation
            // admits it — the absent-or-different rule of `ne` is OpenSearch's own (verified against a live
            // server).
            negativeClauses.push({ term: { [field]: condition.value } });
            break;
          case "in":
            clauses.push({ terms: { [field]: [...condition.values] } });
            break;
          case "nin":
            negativeClauses.push({ terms: { [field]: [...condition.values] } });
            break;
          case "range": {
            const bounds: Record<string, number> = {};
            if (condition.gt !== undefined) bounds.gt = condition.gt;
            if (condition.gte !== undefined) bounds.gte = condition.gte;
            if (condition.lt !== undefined) bounds.lt = condition.lt;
            if (condition.lte !== undefined) bounds.lte = condition.lte;
            clauses.push({ range: { [field]: bounds } });
            break;
          }
        }
      }
      if (clauses.length === 0 && negativeClauses.length === 0) return undefined;
      if (negativeClauses.length === 0) {
        if (clauses.length === 1) return clauses[0];
        // The knn filter takes one query, so several clauses go under a bool's filter context — AND-ed, unscored.
        return { bool: { filter: clauses } };
      }
      // `must_not` entries each exclude their own match, so several of them AND the way the keys of one filter
      // must; the positive clauses keep their filter context beside them.
      return {
        bool: {
          ...(clauses.length > 0 ? { filter: clauses } : {}),
          must_not: negativeClauses,
        },
      };
    },

    async distinctSourcePaths(input) {
      const name = input.collectionName;
      return openSearchCall(name, async () => {
        const info = await describe(name);
        // Every row is looked at, metadata/path only. A terms aggregation could do this server-side, but would need
        // composite-aggregation paging for an unbounded number of paths; the shared paged read already carries the
        // single deadline the contract requires and keeps the empty/other-root check exact.
        const hits = await scanAll(name, info, { match_all: {} }, ["sourcePath", "chunkId"], {
          timeoutMs: input.timeoutMs ?? runtimeConfig.ragTimeoutMs,
          label: `OpenSearch stored paths of ${name}`,
          signal: input.signal,
        });
        return [...new Set(hits.map((hit) => hit.source.sourcePath).filter((sourcePath): sourcePath is string => typeof sourcePath === "string"))];
      }, { timeoutMs: input.timeoutMs ?? runtimeConfig.ragTimeoutMs, label: `OpenSearch stored paths of ${name}`, abortSignal: input.signal });
    },

    async deleteSourceChunks(input) {
      const name = input.collectionName;
      return openSearchCall(name, async () => {
        const info = await describe(name);
        // List first, then delete exactly what was listed, so the counts name what is gone.
        const hits = await scanAll(name, info, { term: { sourcePath: input.sourcePath } }, ["documentId", "chunkId"], {
          timeoutMs: input.timeoutMs ?? runtimeConfig.readyTimeoutMs,
          label: `OpenSearch chunks of ${input.sourcePath}`,
        });
        if (hits.length === 0) return { chunkCount: 0, documentCount: 0 };
        await bulkDelete(name, info, hits.map((hit) => hit.id));
        const documentIds = new Set(hits
          .map((hit) => hit.source.documentId)
          .filter((documentId): documentId is string => typeof documentId === "string"));
        return { chunkCount: hits.length, documentCount: documentIds.size };
      }, { timeoutMs: input.timeoutMs ?? runtimeConfig.readyTimeoutMs, label: `OpenSearch delete chunks of ${input.sourcePath}` });
    },

    openIndexReader(collectionName: string): IndexReader {
      const options = (signal: AbortSignal | undefined, label: string) => ({ timeoutMs: runtimeConfig.readyTimeoutMs, label, abortSignal: signal });
      const describeCollection = (signal?: AbortSignal) => openSearchCall(
        collectionName,
        () => describe(collectionName),
        options(signal, `OpenSearch describe ${collectionName}`),
      );
      return {
        async listChunks(signal) {
          const info = await describeCollection(signal);
          const label = `OpenSearch list chunks of ${collectionName}`;
          const hits = await scanAll(collectionName, info, { match_all: {} }, ["metadata", "chunkId"], {
            timeoutMs: runtimeConfig.readyTimeoutMs,
            label,
            signal,
          });
          return hits.map((hit): IndexedChunk => ({ id: readChunkId(hit), metadata: readMetadata(hit.source) }));
        },
        async count(signal) {
          const info = await describeCollection(signal);
          const response = await openSearchCall(
            collectionName,
            () => client.count({ index: info.index }),
            options(signal, `OpenSearch count of ${collectionName}`),
          );
          return isRecord(response.body) && typeof response.body.count === "number" ? response.body.count : 0;
        },
        async getChunks(ids, signal) {
          const stored = new Map<string, StoredChunk>();
          if (ids.length === 0) return stored;
          const info = await describeCollection(signal);
          for (let start = 0; start < ids.length; start += INDEX_READ_PAGE_SIZE) {
            const batch = ids.slice(start, start + INDEX_READ_PAGE_SIZE);
            const hits = await openSearchCall(collectionName, async () => chunksByIds(collectionName, info, batch, ["content", "embedding"]), options(signal, `OpenSearch chunks by id of ${collectionName}`));
            for (const id of batch) {
              const hit = hits.get(id);
              if (!hit) continue;
              stored.set(id, { document: readText(hit.source), embedding: readVector(hit.source) });
            }
          }
          return stored;
        },
      };
    },

    vectorStore(collectionName: string, embeddings: EmbeddingsInterface): VectorStore {
      return new RagstationOpenSearchVectorStore(embeddings, { collectionName, state });
    },

    async close() {
      closing ??= client.close();
      await closing;
    },
  };
}
