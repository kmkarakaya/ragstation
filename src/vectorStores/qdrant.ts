import { createHash, randomUUID } from "node:crypto";
import { Document } from "@langchain/core/documents";
import type { EmbeddingsInterface } from "@langchain/core/embeddings";
import type { VectorStore } from "@langchain/core/vectorstores";
import { QdrantVectorStore } from "@langchain/qdrant";
import { QdrantClient, type Schemas } from "@qdrant/js-client-rest";
import type { DistanceMetric, ResolvedConfig } from "../config.js";
import type { MetadataScalar } from "../metadataFilter.js";
import { withTimeoutAndAbort } from "../observability/timeout.js";
import { readAllPages } from "./pagedRead.js";
import { chunkUuid, toSearchedMetadata, toStoredMetadata } from "./storedMetadata.js";
import {
  CHUNK_DISTANCE_KEY,
  CollectionNotFoundError,
  EmbeddingDimensionMismatchError,
  VectorStoreUnreachableError,
  assertSourcePaths,
  type IndexReader,
  type IndexedChunk,
  type StoredChunk,
  type VectorStoreAdapter,
} from "./types.js";

/**
 * The Qdrant adapter. Writing and similarity search go through LangChain's `QdrantVectorStore` (`@langchain/qdrant`);
 * `@qdrant/js-client-rest`, the client that package is built on, is used only for what that class does not offer
 * (creating and dropping collections, counts, reads by id or by payload, stored vectors, the heartbeat), and only in
 * this file.
 *
 * One Qdrant collection per physical collection, with one unnamed vector, the payload `{ content, metadata }` that
 * `QdrantVectorStore` writes, and payload indexes on `metadata.sourcePath` and `metadata.chunkIndex`.
 *
 * - **Point ids.** Qdrant takes only UUIDs or integers, so a chunk's point id is the UUIDv5 of its id (`pointId`),
 *   and the chunk id itself is kept in the metadata under `CHUNK_ID_KEY`, which no caller ever sees: every read of
 *   this file takes it out again and gives the chunk its own id back.
 * - **The dimension at the first write.** A Qdrant collection needs its vector size when it is created, which
 *   `createCollection` is not told. It creates the collection with a 1-dimensional placeholder vector and the
 *   metric; the first write of an empty collection with another dimension recreates it with the right size. That
 *   write's own read of the collection is part of the same one-step-per-collection step as the re-creation
 *   (`ensureDimensions`), because index jobs write slices at once and a writer that read the collection while it
 *   was dropped and made again would be told it does not exist. An empty collection answers a search with nothing,
 *   whatever the query's dimension.
 * - **Scores.** Qdrant returns the Euclidean distance for `Euclid` (squared here) and a similarity for `Cosine` and
 *   `Dot` (1 − it here), so every distance leaving this file is on the `canonicalDistance` scale. Qdrant normalises
 *   the vectors of a `Cosine` collection when it stores them, so the index reader gives unit vectors there (their
 *   cosine distances are the same).
 * - **Errors.** Qdrant's 404 for a collection becomes `CollectionNotFoundError`, its "Vector dimension error"
 *   `EmbeddingDimensionMismatchError`, and a failed connection `VectorStoreUnreachableError`; the client sets no
 *   deadline of its own (the caller's timeouts apply).
 */

/** Qdrant's limit for a collection name. */
const MAX_COLLECTION_NAME = 255;
/** Where the chunk's own id is kept in the stored metadata (never returned to a caller). */
const CHUNK_ID_KEY = "__chunkId";
/** Points read per scroll page while listing an index. */
const INDEX_READ_PAGE_SIZE = 1000;

const DISTANCES: Record<DistanceMetric, Schemas["Distance"]> = { l2: "Euclid", cosine: "Cosine", ip: "Dot" };

/** Qdrant's score of a metric → the `canonicalDistance` scale. */
function toDistance(metric: DistanceMetric, score: number): number {
  return metric === "l2" ? score * score : 1 - score;
}

/** The Qdrant collection of a physical collection: its own name, or a prefix and a hash when it is too long. */
export function qdrantCollectionName(name: string): string {
  if (name.length <= MAX_COLLECTION_NAME) return name;
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 12);
  return `${name.slice(0, MAX_COLLECTION_NAME - hash.length - 1)}_${hash}`;
}

/** The point id of a chunk id (`chunkUuid`, shared with the Weaviate adapter). */
export const pointId = chunkUuid;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The client's HTTP error (`ApiError` of its fetch library): the status and Qdrant's own message. */
function httpFailure(error: unknown): { status: number; message: string } | null {
  if (!(error instanceof Error)) return null;
  const { status, data } = error as Error & { status?: unknown; data?: unknown };
  if (typeof status !== "number") return null;
  const reported = isRecord(data) && isRecord(data.status) && typeof data.status.error === "string" ? data.status.error : "";
  return { status, message: reported || error.message };
}

/** Node's network error codes for a server that is not there, wherever fetch puts them (the error or its cause). */
const UNREACHABLE_CODES = /\b(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)\b/;

function isConnectionError(error: unknown): boolean {
  if (httpFailure(error)) return false;
  const codes = [error, isRecord(error) ? error.cause : undefined]
    .map((value) => (isRecord(value) && typeof value.code === "string" ? value.code : ""))
    .join(" ");
  if (UNREACHABLE_CODES.test(codes)) return true;
  // `fetch failed` is undici's TypeError for every failed connection; LangChain's addVectors re-throws it as text.
  return /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/.test(errorText(error));
}

const QDRANT_DIMENSION_MISMATCH = /expected dim:\s*(\d+),\s*got\s*(\d+)/i;

function toConnectionError(error: unknown): unknown {
  return isConnectionError(error) ? new VectorStoreUnreachableError(errorText(error), { cause: error }) : error;
}

/**
 * A Qdrant error becomes the store-independent error of types.ts when this file recognises it, and stays as it is
 * when it does not (an authentication failure, a rate limit, the caller's timeout).
 */
function toStoreError(error: unknown, collectionName: string): unknown {
  if (error instanceof CollectionNotFoundError || error instanceof EmbeddingDimensionMismatchError || error instanceof VectorStoreUnreachableError) {
    return error;
  }
  const unreachable = toConnectionError(error);
  if (unreachable !== error) return unreachable;
  const failure = httpFailure(error);
  const text = failure?.message ?? errorText(error);
  const dimensions = QDRANT_DIMENSION_MISMATCH.exec(text);
  if (dimensions) return new EmbeddingDimensionMismatchError(Number(dimensions[1]), Number(dimensions[2]));
  // Qdrant's 404 names the collection ("Collection `x` doesn't exist!"); LangChain's addVectors re-throws it as text.
  if ((failure?.status === 404 || !failure) && /Collection `[^`]*` (doesn't|does not) exist/i.test(text)) {
    return new CollectionNotFoundError(collectionName);
  }
  if (failure?.status === 404 && /not found/i.test(text)) return new CollectionNotFoundError(collectionName);
  return error;
}

type CallOptions = { timeoutMs?: number; label?: string; abortSignal?: AbortSignal };

/** One Qdrant call, with the caller's deadline when it has one, and its error converted before it leaves this file. */
async function qdrantCall<T>(collectionName: string, run: () => Promise<T>, options: CallOptions = {}): Promise<T> {
  try {
    const promise = run();
    return options.timeoutMs === undefined
      ? await promise
      : await withTimeoutAndAbort({
        promise,
        timeoutMs: options.timeoutMs,
        label: options.label ?? `Qdrant ${collectionName}`,
        abortSignal: options.abortSignal,
      });
  } catch (error) {
    throw toStoreError(error, collectionName);
  }
}

/** The client for RAG_QDRANT_URL. Not `url` itself: the client would drop a path and put port 6333 where none is named. */
export function createQdrantClient(qdrantUrl: string): QdrantClient {
  const parsed = new URL(qdrantUrl);
  const https = parsed.protocol === "https:";
  const prefix = parsed.pathname.replace(/\/+$/, "");
  return new QdrantClient({
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : https ? 443 : 80,
    https,
    ...(prefix ? { prefix } : {}),
    // No deadline of the client's own: the caller's timeouts apply, as with the other stores.
    timeout: Number.POSITIVE_INFINITY,
    checkCompatibility: false,
  });
}

/** A stored point's metadata as a caller reads it: without the chunk id key, numbers as numbers. */
function readMetadata(payload: unknown): Record<string, string | number | boolean | null> {
  const metadata: Record<string, string | number | boolean | null> = {};
  const stored = isRecord(payload) ? payload.metadata : undefined;
  if (!isRecord(stored)) return metadata;
  for (const [key, value] of Object.entries(stored)) {
    if (key === CHUNK_ID_KEY) continue;
    // The client parses integers beyond 2^53 as BigInt; metadata holds numbers only.
    if (typeof value === "bigint") metadata[key] = Number(value);
    else if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") metadata[key] = value;
  }
  return metadata;
}

/** The chunk id of a stored point: the one kept in its metadata, else the point id. */
function readChunkId(point: { id: string | number; payload?: unknown }): string {
  const stored = isRecord(point.payload) && isRecord(point.payload.metadata) ? point.payload.metadata[CHUNK_ID_KEY] : undefined;
  return typeof stored === "string" ? stored : String(point.id);
}

function readText(payload: unknown): string | null {
  return isRecord(payload) && typeof payload.content === "string" ? payload.content : null;
}

/** What this file knows about a collection: its Qdrant name, metric and, once it holds points, its dimension. */
type CollectionInfo = { collection: string; metric: DistanceMetric; dimensions: number | null };

/**
 * One value of an equality or of a list. Qdrant's `match` holds a keyword, an integer or a boolean and **no
 * float** — `{"match": {"value": 1.5}}` is refused with a 400 that fails the whole search — while its `range`
 * takes one, so a non-integer number is a range closed on both sides at that value: it admits exactly the points
 * whose payload holds it.
 */
function qdrantValueCondition(field: string, value: MetadataScalar): Record<string, unknown> {
  return typeof value === "number" && !Number.isInteger(value)
    ? { key: field, range: { gte: value, lte: value } }
    : { key: field, match: { value } };
}

/**
 * The condition of one `in` list. Qdrant's `match: {"any": [...]}` takes keywords and integers of one kind and
 * refuses both a float and a boolean, so a list it cannot take is the values OR-ed: one nested `should` among the
 * `must` conditions, the shape Qdrant 1.20 accepts for a set of values no single condition can hold. One value is
 * that value's own condition, and a list Qdrant can take stays the indexed `any` it is.
 */
function qdrantValuesCondition(field: string, values: readonly MetadataScalar[]): Record<string, unknown> {
  if (values.every((value) => typeof value === "string" || (typeof value === "number" && Number.isInteger(value)))) {
    return { key: field, match: { any: [...values] } };
  }
  if (values.length === 1) return qdrantValueCondition(field, values[0]!);
  return { should: values.map((value) => qdrantValueCondition(field, value)) };
}

type QdrantState = {
  client: QdrantClient;
  describe(name: string): Promise<CollectionInfo>;
  /** The collection's info with the dimension of this write, under one step per collection (`ensureDimensions`). */
  ensureDimensions(name: string, dimensions: number): Promise<CollectionInfo>;
};

/**
 * RAGStation's Qdrant `VectorStore`: LangChain's `QdrantVectorStore`, which does the writing and the searching, with
 * what RAGStation's contract adds around it:
 *
 * - `ensureCollection` never creates a collection (the inherited one would, with `Cosine` and the size of an
 *   embedded test text): `createCollection` is the one place that makes one, and a collection that is gone is
 *   `CollectionNotFoundError`.
 * - A write fixes or checks the dimension first; the documents get their point id and carry their chunk id in the
 *   metadata; metadata is stored flat as the other adapters store it.
 * - A search checks the query's dimension, gives each document its chunk id and metadata back, and converts the
 *   score to the common distance.
 * - `delete({ ids })` takes chunk ids and deletes their points.
 */
export class RagstationQdrantVectorStore extends QdrantVectorStore {
  private readonly physicalName: string;
  private readonly state: QdrantState;

  constructor(embeddings: EmbeddingsInterface, args: { collectionName: string; state: QdrantState }) {
    super(embeddings, { client: args.state.client, collectionName: qdrantCollectionName(args.collectionName) });
    this.physicalName = args.collectionName;
    this.state = args.state;
  }

  async ensureCollection(): Promise<void> {
    const name = this.physicalName;
    await qdrantCall(name, () => this.state.describe(name));
  }

  async addVectors(vectors: number[][], documents: Document[], options?: { ids?: string[] }): Promise<void> {
    if (vectors.length === 0) return;
    if (vectors.length !== documents.length) throw new Error("Vectors and documents must have the same length");
    const name = this.physicalName;
    // One step for the read and, on an empty collection, the re-creation: a concurrent writer waits on this one.
    const info = await qdrantCall(name, () => this.state.ensureDimensions(name, vectors[0]!.length));
    for (const vector of vectors) {
      if (vector.length !== info.dimensions) throw new EmbeddingDimensionMismatchError(info.dimensions!, vector.length);
    }
    // Indexing always passes explicit ids (`documentId:chunkIndex`); the generated ones are for callers that pass none.
    const ids = options?.ids ?? vectors.map(() => randomUUID());
    const points = documents.map((document, index) => new Document({
      id: pointId(ids[index]!),
      pageContent: document.pageContent,
      metadata: { ...toStoredMetadata(document.metadata), [CHUNK_ID_KEY]: ids[index]! },
    }));
    await qdrantCall(name, () => super.addVectors(vectors, points));
  }

  async similaritySearchVectorWithScore(query: number[], k: number, filter?: Schemas["Filter"]): Promise<[Document, number][]> {
    const name = this.physicalName;
    const info = await qdrantCall(name, () => this.state.describe(name));
    // An empty collection holds its placeholder vector: nothing to find, whatever the query's dimension.
    if (info.dimensions === null) return [];
    if (query.length !== info.dimensions) throw new EmbeddingDimensionMismatchError(info.dimensions, query.length);
    const results = await qdrantCall(name, () => super.similaritySearchVectorWithScore(query, k, filter));
    return results.map(([document, score]) => {
      const { [CHUNK_ID_KEY]: chunkId, ...metadata } = (document.metadata ?? {}) as Record<string, unknown>;
      return [
        new Document({
          id: typeof chunkId === "string" ? chunkId : document.id,
          pageContent: document.pageContent ?? "",
          metadata: toSearchedMetadata(metadata),
        }),
        toDistance(info.metric, score),
      ];
    });
  }

  async delete(params: { ids?: string[]; filter?: Schemas["Filter"] }): Promise<void> {
    const name = this.physicalName;
    const ids = params.ids;
    const filter = params.filter;
    if (Array.isArray(ids)) await qdrantCall(name, () => super.delete({ ids: ids.map(pointId) }));
    else if (filter) await qdrantCall(name, () => super.delete({ filter }));
    else throw new Error('You must provide one of "ids" or "filter".');
  }
}

/** The Qdrant `VectorStoreAdapter`, over one client shared by the stores it builds. */
export function createQdrantVectorStoreAdapter(runtimeConfig: ResolvedConfig): VectorStoreAdapter {
  if (!runtimeConfig.qdrantUrl) throw new Error("The Qdrant store needs RAG_QDRANT_URL.");
  const client = createQdrantClient(runtimeConfig.qdrantUrl);
  /** Collections whose dimension is known (they hold points); their info never changes, so it is kept. */
  const fixed = new Map<string, CollectionInfo>();
  /** The step running for a collection: the writers of that collection wait on it (see `ensureDimensions`). */
  const fixing = new Map<string, Promise<CollectionInfo>>();

  async function createWithIndexes(collection: string, metric: DistanceMetric, size: number): Promise<void> {
    await client.createCollection(collection, { vectors: { size, distance: DISTANCES[metric] } });
    await client.createPayloadIndex(collection, { field_name: "metadata.sourcePath", field_schema: "keyword", wait: true });
    await client.createPayloadIndex(collection, { field_name: "metadata.chunkIndex", field_schema: "integer", wait: true });
  }

  /** The collection's metric and, when it holds points, its dimension; `CollectionNotFoundError` when it is gone. */
  async function describe(name: string): Promise<CollectionInfo> {
    const cached = fixed.get(name);
    if (cached) return cached;
    const collection = qdrantCollectionName(name);
    const info = await client.getCollection(collection);
    const vectors = info.config.params.vectors as { size?: unknown; distance?: unknown } | undefined;
    const metric = (Object.keys(DISTANCES) as DistanceMetric[]).find((key) => DISTANCES[key] === vectors?.distance);
    if (!metric || typeof vectors?.size !== "number") {
      throw new Error(`The Qdrant collection ${collection} has no single vector with Euclid, Cosine or Dot distance.`);
    }
    const { count } = await client.count(collection, { exact: true });
    const described: CollectionInfo = { collection, metric, dimensions: count > 0 ? vectors.size : null };
    if (described.dimensions !== null) fixed.set(name, described);
    return described;
  }

  /**
   * The collection's info and its dimension: read, and on an empty collection given — the collection is recreated
   * with that vector size (and its payload indexes) unless it already has it.
   *
   * The read and the re-creation are **one step per collection**, and every writer of that collection waits on the
   * step that is running. Qdrant has no other way to change a vector's size, so a collection that holds no point
   * is dropped and made again, and a writer that read it in between would be told it does not exist; index jobs
   * write their slices at once (`runSlices`), so the writers share the step: the first makes the collection, the
   * rest wait and find it fixed.
   */
  function ensureDimensions(name: string, dimensions: number): Promise<CollectionInfo> {
    const running = fixing.get(name);
    if (running) return running;
    const work = (async () => {
      const info = await describe(name);
      if (info.dimensions !== null) return info;
      const current = await client.getCollection(info.collection);
      const size = (current.config.params.vectors as { size?: unknown } | undefined)?.size;
      if (size !== dimensions) {
        await client.deleteCollection(info.collection);
        await createWithIndexes(info.collection, info.metric, dimensions);
      }
      const result: CollectionInfo = { ...info, dimensions };
      fixed.set(name, result);
      return result;
    })().finally(() => fixing.delete(name));
    fixing.set(name, work);
    return work;
  }

  const state: QdrantState = { client, describe, ensureDimensions };

  /** Every point of a collection matching a filter, page by page (payload only, no vectors). */
  async function scrollAll(collection: string, filter: Schemas["Filter"] | undefined, withPayload: string[]) {
    const points: Array<{ id: string | number; payload?: unknown }> = [];
    let offset: string | number | undefined;
    do {
      const page = await client.scroll(collection, { filter, limit: INDEX_READ_PAGE_SIZE, offset, with_payload: withPayload, with_vector: false });
      points.push(...page.points);
      const next = page.next_page_offset;
      offset = typeof next === "string" || typeof next === "number" ? next : undefined;
    } while (offset !== undefined);
    return points;
  }

  return {
    type: "qdrant",

    async createCollection(input) {
      // The collection's own database configuration (Chroma's `{ hnsw: { space } }`) names nothing Qdrant needs
      // beyond the metric, which comes as distanceMetric. The 1-dimensional vector is a placeholder (see ensureDimensions).
      await qdrantCall(input.name, () => createWithIndexes(qdrantCollectionName(input.name), input.distanceMetric, 1));
    },

    async assertReadable(input) {
      const { count } = await qdrantCall(
        input.name,
        () => client.count(qdrantCollectionName(input.name), { exact: true }),
        { timeoutMs: input.timeoutMs ?? runtimeConfig.readyTimeoutMs, label: `Qdrant count ${input.name}`, abortSignal: input.abortSignal },
      );
      return { count };
    },

    async deleteCollection(input) {
      fixed.delete(input.name);
      try {
        // Its own deadline: a caller of this call has none to pass (the retired-index sweep).
        await qdrantCall(
          input.name,
          () => client.deleteCollection(qdrantCollectionName(input.name)),
          { timeoutMs: runtimeConfig.readyTimeoutMs, label: `Qdrant deleteCollection ${input.name}` },
        );
      } catch (error) {
        // A collection that does not exist is not an error (the cleanup relies on it).
        if (!(error instanceof CollectionNotFoundError)) throw error;
      }
    },

    async heartbeat(input) {
      try {
        await withTimeoutAndAbort({
          promise: client.versionInfo(),
          timeoutMs: input?.timeoutMs ?? runtimeConfig.readyTimeoutMs,
          label: "Qdrant heartbeat",
        });
      } catch (error) {
        throw toConnectionError(error);
      }
    },

    async distancesByIds(input) {
      if (input.ids.length === 0) return [];
      const name = input.collectionName;
      return qdrantCall(name, async () => {
        const info = await describe(name);
        if (info.dimensions === null) return [];
        if (input.queryVector.length !== info.dimensions) {
          throw new EmbeddingDimensionMismatchError(info.dimensions, input.queryVector.length);
        }
        const { points } = await client.query(info.collection, {
          query: input.queryVector,
          filter: { must: [{ has_id: input.ids.map(pointId) }] },
          limit: input.ids.length,
          // Exact: the distances of named points, not an approximate neighbourhood.
          params: { exact: true },
          with_payload: true,
          with_vector: false,
        });
        return points.map((point) => new Document({
          id: readChunkId(point),
          pageContent: readText(point.payload) ?? "",
          metadata: { ...readMetadata(point.payload), [CHUNK_DISTANCE_KEY]: toDistance(info.metric, point.score) },
        }));
      }, { timeoutMs: input.timeoutMs ?? runtimeConfig.ragTimeoutMs, label: `Qdrant chunks by id in ${name}`, abortSignal: input.signal });
    },

    async chunksByIndexes(input) {
      if (input.chunkIndexes.length === 0) return [];
      const name = input.collectionName;
      const points = await qdrantCall(
        name,
        () => scrollAll(qdrantCollectionName(name), { must: [{ key: "metadata.chunkIndex", match: { any: input.chunkIndexes } }] }, ["content", "metadata"]),
        { timeoutMs: input.timeoutMs ?? runtimeConfig.ragTimeoutMs, label: `Qdrant neighbouring chunks in ${name}`, abortSignal: input.signal },
      );
      return points.map((point) => new Document({ id: readChunkId(point), pageContent: readText(point.payload) ?? "", metadata: readMetadata(point.payload) }));
    },

    async searchFilter(input) {
      // Qdrant's own filter: every condition one entry of `must`, all AND-ed, so the k are the k closest of the
      // admitted points alone. `metadata.sourcePath` is served by the payload index createCollection makes; the
      // metadata keys of a JSON/JSONL file are not indexed (there is no fixed list of them), which costs scan time
      // on a large collection but never correctness — Qdrant filters any payload key, indexed or not.
      const must: Array<Record<string, unknown>> = [];
      const mustNot: Array<Record<string, unknown>> = [];
      if (input.sourcePaths !== undefined) {
        assertSourcePaths(input.sourcePaths);
        must.push({ key: "metadata.sourcePath", match: { any: [...input.sourcePaths] } });
      }
      for (const [key, condition] of Object.entries(input.metadata ?? {})) {
        const field = `metadata.${key}`;
        switch (condition.op) {
          case "eq":
            must.push(qdrantValueCondition(field, condition.value));
            break;
          case "ne":
            // The negation of the very shape the equality writes (a float is still a closed range): a point that
            // does not carry the key does not satisfy the inner condition, so `must_not` admits it — the
            // absent-or-different rule of `ne` is Qdrant's own (verified against a live server).
            mustNot.push(qdrantValueCondition(field, condition.value));
            break;
          case "in":
            must.push(qdrantValuesCondition(field, condition.values));
            break;
          case "nin":
            mustNot.push(qdrantValuesCondition(field, condition.values));
            break;
          case "range": {
            const bounds: Record<string, number> = {};
            if (condition.gt !== undefined) bounds.gt = condition.gt;
            if (condition.gte !== undefined) bounds.gte = condition.gte;
            if (condition.lt !== undefined) bounds.lt = condition.lt;
            if (condition.lte !== undefined) bounds.lte = condition.lte;
            must.push({ key: field, range: bounds });
            break;
          }
        }
      }
      if (must.length === 0 && mustNot.length === 0) return undefined;
      return { ...(must.length > 0 ? { must } : {}), ...(mustNot.length > 0 ? { must_not: mustNot } : {}) };
    },

    async distinctSourcePaths(input) {
      const name = input.collectionName;
      const collection = qdrantCollectionName(name);
      const timeoutMs = input.timeoutMs ?? runtimeConfig.ragTimeoutMs;
      const label = `Qdrant stored paths of ${name}`;
      // Qdrant has no distinct values of a payload key either, so the points are scrolled page by page, payload
      // only and no vectors, and the distinct paths are kept here: every point is looked at. One deadline for the
      // whole read (readAllPages), the budget this check has (see the adapter interface), so a huge collection
      // stops the read and not the request that asked for it.
      const paths = await readAllPages<string | number, string>({
        readPage: async (cursor) => {
          const page = await qdrantCall(name, () => client.scroll(collection, {
            limit: INDEX_READ_PAGE_SIZE,
            offset: cursor ?? undefined,
            with_payload: ["metadata.sourcePath"],
            with_vector: false,
          }));
          const found: string[] = [];
          for (const point of page.points) {
            const sourcePath = readMetadata(point.payload).sourcePath;
            if (typeof sourcePath === "string") found.push(sourcePath);
          }
          const next = page.next_page_offset;
          return { items: found, next: typeof next === "string" || typeof next === "number" ? next : null };
        },
        timeoutMs,
        label,
        abortSignal: input.signal,
      });
      return [...new Set(paths)];
    },

    async deleteSourceChunks(input) {
      const name = input.collectionName;
      const collection = qdrantCollectionName(name);
      return qdrantCall(name, async () => {
        // List first, then delete exactly what was listed, so the counts name what is gone.
        const points = await scrollAll(collection, { must: [{ key: "metadata.sourcePath", match: { value: input.sourcePath } }] }, ["metadata"]);
        if (points.length === 0) return { chunkCount: 0, documentCount: 0 };
        for (let start = 0; start < points.length; start += INDEX_READ_PAGE_SIZE) {
          await client.delete(collection, { wait: true, points: points.slice(start, start + INDEX_READ_PAGE_SIZE).map((point) => point.id) });
        }
        const documentIds = new Set(points
          .map((point) => readMetadata(point.payload).documentId)
          .filter((documentId): documentId is string => typeof documentId === "string"));
        return { chunkCount: points.length, documentCount: documentIds.size };
      }, { timeoutMs: input.timeoutMs ?? runtimeConfig.readyTimeoutMs, label: `Qdrant delete chunks of ${input.sourcePath}` });
    },

    openIndexReader(collectionName: string): IndexReader {
      const collection = qdrantCollectionName(collectionName);
      const options = (signal: AbortSignal | undefined, label: string) => ({ timeoutMs: runtimeConfig.readyTimeoutMs, label, abortSignal: signal });
      return {
        async listChunks(signal) {
          // Page by page, each page with its own deadline: a large index is read in bounded steps.
          const chunks: IndexedChunk[] = [];
          let offset: string | number | undefined;
          do {
            const page = await qdrantCall(
              collectionName,
              () => client.scroll(collection, { limit: INDEX_READ_PAGE_SIZE, offset, with_payload: ["metadata"], with_vector: false }),
              options(signal, `Qdrant list chunks of ${collectionName}`),
            );
            for (const point of page.points) chunks.push({ id: readChunkId(point), metadata: readMetadata(point.payload) });
            const next = page.next_page_offset;
            offset = typeof next === "string" || typeof next === "number" ? next : undefined;
          } while (offset !== undefined);
          return chunks;
        },
        async count(signal) {
          const { count } = await qdrantCall(
            collectionName,
            () => client.count(collection, { exact: true }),
            options(signal, `Qdrant count of ${collectionName}`),
          );
          return count;
        },
        async getChunks(ids, signal) {
          const stored = new Map<string, StoredChunk>();
          if (ids.length === 0) return stored;
          const points = await qdrantCall(
            collectionName,
            () => client.retrieve(collection, { ids: ids.map(pointId), with_payload: ["content", "metadata"], with_vector: true }),
            options(signal, `Qdrant chunks by id of ${collectionName}`),
          );
          const byId = new Map(points.map((point) => [readChunkId(point), point]));
          for (const id of ids) {
            const point = byId.get(id);
            if (!point) continue;
            const vector = Array.isArray(point.vector) && point.vector.every((value) => typeof value === "number") ? point.vector as number[] : null;
            stored.set(id, { document: readText(point.payload), embedding: vector });
          }
          return stored;
        },
      };
    },

    vectorStore(collectionName: string, embeddings: EmbeddingsInterface): VectorStore {
      return new RagstationQdrantVectorStore(embeddings, { collectionName, state });
    },
  };
}
