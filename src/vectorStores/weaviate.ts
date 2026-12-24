import { createHash, randomUUID } from "node:crypto";
import { Document } from "@langchain/core/documents";
import type { EmbeddingsInterface } from "@langchain/core/embeddings";
import type { VectorStore } from "@langchain/core/vectorstores";
import { WeaviateStore } from "@langchain/weaviate";
import weaviate, { Filters, configure, dataType, tokenization, vectors, type FilterValue, type WeaviateClient } from "weaviate-client";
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
  type SearchFilter,
  type StoredChunk,
  type VectorStoreAdapter,
} from "./types.js";

/**
 * The Weaviate adapter. Writing and similarity search go through LangChain's `WeaviateStore` (`@langchain/weaviate`);
 * `weaviate-client`, the client that package is built on, is used only for what that class does not offer (creating
 * and dropping collections, counts, reads by id or by property, stored vectors, the heartbeat), and only in this file.
 *
 * One Weaviate collection per physical collection, with one self-provided vector (no vectorizer module) and the
 * properties `WeaviateStore` writes: the text under `content` and each metadata key as a property of its own.
 * `createCollection` declares the properties RAGStation reads by (`chunkId`, `sourcePath`, `documentId`,
 * `chunkIndex`); the other metadata keys are added by Weaviate's auto-schema on the first write that carries them.
 *
 * - **Object ids.** Weaviate takes only UUIDs, so a chunk's object id is the UUIDv5 of its id (`chunkUuid`, as in
 *   the Qdrant adapter), and the chunk id itself is kept in the `chunkId` property, which no caller ever sees: every
 *   read of this file takes it out again and gives the chunk its own id back.
 * - **The dimension.** Weaviate fixes a collection's vector length at its first write, so nothing is recreated; a
 *   collection's dimension is read from a stored object and kept once it has one, and writes and searches with
 *   another length are refused before they reach Weaviate.
 * - **Writes to a collection that is gone.** Weaviate's auto-schema would create a missing collection on a write, so
 *   every write first checks that the collection exists (`CollectionNotFoundError` otherwise).
 * - **Distances.** Weaviate returns a distance for every metric: `cosine` is 1 − cos and `l2-squared` the squared
 *   Euclidean distance, as here; `dot` is the negative dot product, so 1 is added. Every distance leaving this file is
 *   on the `canonicalDistance` scale.
 * - **Errors.** Weaviate's "could not find class" and 404 become `CollectionNotFoundError`, its "vector lengths
 *   don't match" `EmbeddingDimensionMismatchError`, and a failed connection (HTTP or gRPC) `VectorStoreUnreachableError`.
 *   The client's own deadlines are set far beyond any caller's, so the caller's timeouts apply.
 */

/** The longest collection name this adapter makes (Weaviate's own limit is 255). */
const MAX_COLLECTION_NAME = 200;
/** The text property (`WeaviateStore`'s `textKey`). */
const TEXT_KEY = "content";
/** The property that keeps the chunk's own id (never returned to a caller). */
const CHUNK_ID_KEY = "chunkId";
/** Objects read per page while listing an index. */
const INDEX_READ_PAGE_SIZE = 1000;
/** The client's own deadline in seconds: a day, far beyond any caller's timeout. */
const CLIENT_TIMEOUT_SECONDS = 86_400;

type WeaviateDistance = "cosine" | "dot" | "l2-squared";
const DISTANCES: Record<DistanceMetric, WeaviateDistance> = { l2: "l2-squared", cosine: "cosine", ip: "dot" };

/** Weaviate's distance of a metric → the `canonicalDistance` scale. */
function toDistance(metric: DistanceMetric, distance: number): number {
  return metric === "ip" ? 1 + distance : distance;
}

/**
 * The Weaviate collection of a physical collection. Weaviate's names start with a capital letter and hold only
 * letters, digits and `_`, so the name is cleaned and a hash of the original keeps two names apart that clean to the
 * same text.
 */
export function weaviateCollectionName(name: string): string {
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 12);
  const cleaned = name.replace(/[^A-Za-z0-9_]/g, "_").slice(0, MAX_COLLECTION_NAME - hash.length - 4);
  return `Rs_${cleaned}_${hash}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Node's network error codes for a server that is not there, wherever fetch puts them (the error or its cause). */
const UNREACHABLE_CODES = /\b(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)\b/;
/** The same in a message: undici's `fetch failed`, gRPC's UNAVAILABLE, the client's own gRPC error. */
const UNREACHABLE_TEXT = /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|\bUNAVAILABLE\b|No connection established|WeaviateGRPCUnavailableError/;

function isConnectionError(error: unknown): boolean {
  if (isRecord(error) && error.name === "WeaviateGRPCUnavailableError") return true;
  const codes = [error, isRecord(error) ? error.cause : undefined]
    .map((value) => (isRecord(value) && typeof value.code === "string" ? value.code : ""))
    .join(" ");
  if (UNREACHABLE_CODES.test(codes)) return true;
  return UNREACHABLE_TEXT.test(errorText(error));
}

function toConnectionError(error: unknown): unknown {
  return isConnectionError(error) ? new VectorStoreUnreachableError(errorText(error), { cause: error }) : error;
}

/** Weaviate's words for a vector of the wrong length, at a write and at a search. */
const WRITE_DIMENSION_MISMATCH = /vector with length (\d+)\. Existing nodes have vectors with length (\d+)/i;
const SEARCH_DIMENSION_MISMATCH = /(\d+) vs (\d+): vector lengths don't match/i;

/**
 * A Weaviate error becomes the store-independent error of types.ts when this file recognises it, and stays as it is
 * when it does not (an authentication failure, the caller's timeout). `WeaviateStore` re-throws a search's error as
 * text ("Error in similaritySearch …"), so the words are what is read.
 */
function toStoreError(error: unknown, collectionName: string): unknown {
  if (error instanceof CollectionNotFoundError || error instanceof EmbeddingDimensionMismatchError || error instanceof VectorStoreUnreachableError) {
    return error;
  }
  const unreachable = toConnectionError(error);
  if (unreachable !== error) return unreachable;
  const text = errorText(error);
  const written = WRITE_DIMENSION_MISMATCH.exec(text);
  if (written) return new EmbeddingDimensionMismatchError(Number(written[2]), Number(written[1]));
  const searched = SEARCH_DIMENSION_MISMATCH.exec(text);
  if (searched) return new EmbeddingDimensionMismatchError(Number(searched[1]), Number(searched[2]));
  if (/could not find class|no such class|status code: 404/i.test(text)) return new CollectionNotFoundError(collectionName);
  return error;
}

type CallOptions = { timeoutMs?: number; label?: string; abortSignal?: AbortSignal };

/** One Weaviate call, with the caller's deadline when it has one, and its error converted before it leaves this file. */
async function weaviateCall<T>(collectionName: string, run: () => Promise<T>, options: CallOptions = {}): Promise<T> {
  try {
    const promise = run();
    return options.timeoutMs === undefined
      ? await promise
      : await withTimeoutAndAbort({
        promise,
        timeoutMs: options.timeoutMs,
        label: options.label ?? `Weaviate ${collectionName}`,
        abortSignal: options.abortSignal,
      });
  } catch (error) {
    throw toStoreError(error, collectionName);
  }
}

/**
 * The client for RAG_WEAVIATE_URL (REST) and RAG_WEAVIATE_GRPC_URL (gRPC, which `weaviate-client` uses for writes
 * and searches). No checks at connect, so building it never touches the network: a Weaviate that is down is reported
 * by the first call, as with the other stores.
 */
export function createWeaviateClient(weaviateUrl: string, grpcUrl: string): Promise<WeaviateClient> {
  const http = new URL(weaviateUrl);
  const grpc = new URL(grpcUrl);
  const httpSecure = http.protocol === "https:";
  const grpcSecure = grpc.protocol === "https:";
  const httpPath = http.pathname.replace(/\/+$/, "");
  return weaviate.connectToCustom({
    httpHost: http.hostname,
    httpPort: http.port ? Number(http.port) : httpSecure ? 443 : 80,
    httpSecure,
    ...(httpPath ? { httpPath } : {}),
    grpcHost: grpc.hostname,
    grpcPort: grpc.port ? Number(grpc.port) : grpcSecure ? 443 : 80,
    grpcSecure,
    skipInitChecks: true,
    timeout: { init: CLIENT_TIMEOUT_SECONDS, query: CLIENT_TIMEOUT_SECONDS, insert: CLIENT_TIMEOUT_SECONDS },
  });
}

type Properties = Record<string, unknown>;

/** A stored object's metadata as a caller reads it: without the text and the chunk id, scalars only. */
function readMetadata(properties: unknown): Record<string, string | number | boolean | null> {
  const metadata: Record<string, string | number | boolean | null> = {};
  if (!isRecord(properties)) return metadata;
  for (const [key, value] of Object.entries(properties)) {
    if (key === TEXT_KEY || key === CHUNK_ID_KEY) continue;
    // A property the object never had comes back as null (or not at all): it is not part of its metadata.
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") metadata[key] = value;
  }
  return metadata;
}

/** The chunk id of a stored object: the one kept in its `chunkId` property, else the object id. */
function readChunkId(object: { uuid: string; properties?: unknown }): string {
  const stored = isRecord(object.properties) ? object.properties[CHUNK_ID_KEY] : undefined;
  return typeof stored === "string" ? stored : object.uuid;
}

function readText(properties: unknown): string | null {
  return isRecord(properties) && typeof properties[TEXT_KEY] === "string" ? properties[TEXT_KEY] : null;
}

function readVector(vectorsOf: unknown): number[] | null {
  if (!isRecord(vectorsOf)) return null;
  const vector = Object.values(vectorsOf)[0];
  return Array.isArray(vector) && vector.every((value) => typeof value === "number") ? vector as number[] : null;
}

/** What this file knows about a collection: its Weaviate name, metric and, once it holds objects, its dimension. */
type CollectionInfo = { collection: string; metric: DistanceMetric; dimensions: number | null };

/**
 * The kind of a value as Weaviate's filter serialization sees it, which is finer than JavaScript's `typeof`: an
 * integer and a fraction are one `number` here but two types to Weaviate, and a list holding both is refused.
 */
function weaviateValueKind(value: MetadataScalar): string {
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
  return typeof value;
}

/**
 * The filter of one `in` list. `ContainsAny` takes a list of one value type, and Weaviate refuses a list that mixes
 * them with `unknown value type <nil>` — an integer beside a fraction (`[2022, 1.5]`), a string beside a number —
 * which fails the whole search rather than matching less. Such a list is therefore the values OR-ed, one `equal`
 * each; a list of one kind stays the indexed `ContainsAny` it is, which is the cheaper of the two and the one the
 * other adapters write.
 */
function weaviateValuesCondition(
  property: { equal(value: unknown): FilterValue<unknown>; containsAny(value: unknown[]): FilterValue<unknown> },
  values: readonly MetadataScalar[],
): FilterValue<unknown> {
  const oneKind = values.every((value) => weaviateValueKind(value) === weaviateValueKind(values[0]!));
  if (oneKind) return property.containsAny([...values]);
  return Filters.and(Filters.or(...values.map((value) => property.equal(value)))) as FilterValue<unknown>;
}

type WeaviateState = {
  /** The shared client, made on first use. */
  client(): Promise<WeaviateClient>;
  /** The shared client when it is already made. */
  current(): WeaviateClient | null;
  describe(name: string): Promise<CollectionInfo>;
};

/**
 * What a `WeaviateStore` holds as its client until the shared client is made (every call of the subclass sets the
 * real one first, so nothing ever reaches this).
 */
const NOT_CONNECTED = new Proxy({}, {
  get() {
    throw new Error("The Weaviate client is not connected yet.");
  },
}) as WeaviateClient;

/**
 * RAGStation's Weaviate `VectorStore`: LangChain's `WeaviateStore`, which does the writing and the searching, with
 * what RAGStation's contract adds around it:
 *
 * - A write checks that the collection exists (Weaviate would create it) and the dimension first; the documents get
 *   their object id and carry their chunk id in the `chunkId` property; metadata is stored flat as the other adapters
 *   store it.
 * - A search checks the query's dimension, gives each document its chunk id and metadata back, and converts the
 *   distance to the common scale.
 * - `delete({ ids })` takes chunk ids and deletes their objects.
 *
 * `WeaviateStore` takes its client when it is built, but the adapter makes the shared client on first use (making it
 * is asynchronous), so every call here sets the client first.
 */
export class RagstationWeaviateStore extends WeaviateStore {
  private readonly physicalName: string;
  private readonly state: WeaviateState;

  constructor(embeddings: EmbeddingsInterface, args: { collectionName: string; state: WeaviateState }) {
    super(embeddings, { client: args.state.current() ?? NOT_CONNECTED, indexName: weaviateCollectionName(args.collectionName), textKey: TEXT_KEY });
    this.physicalName = args.collectionName;
    this.state = args.state;
  }

  /** The collection's info, with the shared client set (see the class comment). */
  private async prepare(): Promise<CollectionInfo> {
    const name = this.physicalName;
    return weaviateCall(name, async () => {
      // `client` is private in WeaviateStore's typings but a plain field that every method reads at call time.
      Object.assign(this, { client: await this.state.client() });
      return this.state.describe(name);
    });
  }

  async addVectors(vectors: number[][], documents: Document[], options?: { ids?: string[] }): Promise<string[]> {
    if (vectors.length === 0) return [];
    if (vectors.length !== documents.length) throw new Error("Vectors and documents must have the same length");
    const name = this.physicalName;
    const info = await this.prepare();
    const dimensions = info.dimensions ?? vectors[0]!.length;
    for (const vector of vectors) {
      if (vector.length !== dimensions) throw new EmbeddingDimensionMismatchError(dimensions, vector.length);
    }
    // Indexing always passes explicit ids (`documentId:chunkIndex`); the generated ones are for callers that pass none.
    const ids = options?.ids ?? vectors.map(() => randomUUID());
    const stored = documents.map((document, index) => new Document({
      pageContent: document.pageContent,
      metadata: { ...toStoredMetadata(document.metadata), [CHUNK_ID_KEY]: ids[index]! },
    }));
    await weaviateCall(name, () => super.addVectors(vectors, stored, { ids: ids.map(chunkUuid) }));
    return ids;
  }

  async similaritySearchVectorWithScore(query: number[], k: number, filter?: FilterValue): Promise<[Document, number][]> {
    const name = this.physicalName;
    const info = await this.prepare();
    // An empty collection has no vector length yet: nothing to find, whatever the query's dimension.
    if (info.dimensions === null) return [];
    if (query.length !== info.dimensions) throw new EmbeddingDimensionMismatchError(info.dimensions, query.length);
    const results = await weaviateCall(name, () => super.similaritySearchVectorWithScore(query, k, filter));
    return results.map(([document, distance]) => {
      const { [CHUNK_ID_KEY]: chunkId, ...properties } = (document.metadata ?? {}) as Record<string, unknown>;
      return [
        new Document({
          id: typeof chunkId === "string" ? chunkId : document.id,
          pageContent: document.pageContent ?? "",
          metadata: toSearchedMetadata(readMetadata(properties)),
        }),
        toDistance(info.metric, distance),
      ];
    });
  }

  async delete(params: { ids?: string[]; filter?: FilterValue }): Promise<void> {
    const name = this.physicalName;
    const ids = params.ids;
    const filter = params.filter;
    await this.prepare();
    if (Array.isArray(ids)) {
      if (ids.length > 0) await weaviateCall(name, () => super.delete({ ids: ids.map(chunkUuid) }));
    } else if (filter) {
      await weaviateCall(name, () => super.delete({ filter }));
    } else {
      throw new Error('You must provide one of "ids" or "filter".');
    }
  }
}

/** The Weaviate `VectorStoreAdapter`, over one client shared by the stores it builds. */
export function createWeaviateVectorStoreAdapter(runtimeConfig: ResolvedConfig): VectorStoreAdapter {
  const { weaviateUrl, weaviateGrpcUrl } = runtimeConfig;
  if (!weaviateUrl || !weaviateGrpcUrl) throw new Error("The Weaviate store needs RAG_WEAVIATE_URL.");
  let connecting: Promise<WeaviateClient> | null = null;
  let current: WeaviateClient | null = null;
  let closed = false;
  /**
   * The shared client, made on first use and only once it has read Weaviate's version. The client checks the version
   * next to many of its calls, in a promise of its own that nobody awaits when the server is down (an unhandled
   * rejection, which would stop the process); once the version is known it is kept and that check makes no request.
   * A Weaviate that is down when the client is first needed is reported here, and the next call tries again.
   */
  function client(): Promise<WeaviateClient> {
    if (closed) return Promise.reject(new VectorStoreUnreachableError("The Weaviate client is closed."));
    connecting ??= (async () => {
      const made = await createWeaviateClient(weaviateUrl!, weaviateGrpcUrl!);
      try {
        await made.getWeaviateVersion();
      } catch (error) {
        await made.close().catch(() => undefined);
        throw error;
      }
      current = made;
      return made;
    })().catch((error: unknown) => {
      connecting = null;
      throw error;
    });
    return connecting;
  }
  /** Collections whose dimension is fixed (they hold objects); their info changes only by new properties. */
  const fixed = new Map<string, CollectionInfo>();

  /** The collection's metric and, when it holds objects, its dimension; `CollectionNotFoundError` when it is gone. */
  async function describe(name: string): Promise<CollectionInfo> {
    const cached = fixed.get(name);
    if (cached) return cached;
    const collection = weaviateCollectionName(name);
    const handle = (await client()).collections.get(collection);
    const config = await handle.config.get();
    const vectorConfig = Object.values(config.vectorizers ?? {})[0] as { indexConfig?: { distance?: unknown } } | undefined;
    const distance = vectorConfig?.indexConfig?.distance;
    const metric = (Object.keys(DISTANCES) as DistanceMetric[]).find((key) => DISTANCES[key] === distance);
    if (!metric) throw new Error(`The Weaviate collection ${collection} has no single vector with cosine, dot or l2-squared distance.`);
    const { objects } = await handle.query.fetchObjects({ limit: 1, includeVector: true, returnProperties: [] });
    const vector = objects[0] ? readVector(objects[0].vectors) : null;
    const described: CollectionInfo = { collection, metric, dimensions: vector ? vector.length : null };
    if (described.dimensions !== null) fixed.set(name, described);
    return described;
  }

  const state: WeaviateState = { client, current: () => current, describe };

  async function collectionOf(name: string) {
    return (await client()).collections.get(weaviateCollectionName(name));
  }

  /** The metadata properties of a collection as it is now (auto-schema adds some on writes): every one but the text. */
  async function metadataProperties(name: string): Promise<string[]> {
    const config = await (await collectionOf(name)).config.get();
    return config.properties.map((property) => property.name).filter((property) => property !== TEXT_KEY);
  }

  return {
    type: "weaviate",

    async createCollection(input) {
      // The collection's own database configuration (Chroma's `{ hnsw: { space } }`) names nothing Weaviate needs
      // beyond the metric, which comes as distanceMetric.
      await weaviateCall(input.name, async () => (await client()).collections.create({
        name: weaviateCollectionName(input.name),
        vectorizers: vectors.selfProvided({ vectorIndexConfig: configure.vectorIndex.hnsw({ distanceMetric: DISTANCES[input.distanceMetric] }) }),
        properties: [
          { name: TEXT_KEY, dataType: dataType.TEXT, indexFilterable: false, indexSearchable: false },
          { name: CHUNK_ID_KEY, dataType: dataType.TEXT, tokenization: tokenization.FIELD, indexSearchable: false },
          { name: "sourcePath", dataType: dataType.TEXT, tokenization: tokenization.FIELD, indexSearchable: false },
          { name: "documentId", dataType: dataType.TEXT, tokenization: tokenization.FIELD, indexSearchable: false },
          { name: "chunkIndex", dataType: dataType.INT },
        ],
      }));
    },

    async assertReadable(input) {
      const { totalCount } = await weaviateCall(
        input.name,
        async () => (await collectionOf(input.name)).aggregate.overAll(),
        { timeoutMs: input.timeoutMs ?? runtimeConfig.readyTimeoutMs, label: `Weaviate count ${input.name}`, abortSignal: input.abortSignal },
      );
      return { count: totalCount };
    },

    async deleteCollection(input) {
      fixed.delete(input.name);
      // Weaviate answers a collection that does not exist as done (the cleanup relies on it). Its own deadline: a
      // caller of this call has none to pass (the retired-index sweep).
      await weaviateCall(
        input.name,
        async () => (await client()).collections.delete(weaviateCollectionName(input.name)),
        { timeoutMs: runtimeConfig.readyTimeoutMs, label: `Weaviate deleteCollection ${input.name}` },
      );
    },

    async heartbeat(input) {
      try {
        await withTimeoutAndAbort({
          promise: client().then((weaviateClient) => weaviateClient.getMeta()),
          timeoutMs: input?.timeoutMs ?? runtimeConfig.readyTimeoutMs,
          label: "Weaviate heartbeat",
        });
      } catch (error) {
        throw toConnectionError(error);
      }
    },

    async distancesByIds(input) {
      if (input.ids.length === 0) return [];
      const name = input.collectionName;
      return weaviateCall(name, async () => {
        const info = await describe(name);
        if (info.dimensions === null) return [];
        if (input.queryVector.length !== info.dimensions) {
          throw new EmbeddingDimensionMismatchError(info.dimensions, input.queryVector.length);
        }
        const handle = await collectionOf(name);
        // A filter this small is searched exhaustively (below Weaviate's flat-search cutoff): exact distances.
        const { objects } = await handle.query.nearVector(input.queryVector, {
          filters: handle.filter.byId().containsAny(input.ids.map(chunkUuid)),
          limit: input.ids.length,
          returnMetadata: ["distance"],
        });
        return objects.map((object) => new Document({
          id: readChunkId(object),
          pageContent: readText(object.properties) ?? "",
          metadata: { ...readMetadata(object.properties), [CHUNK_DISTANCE_KEY]: toDistance(info.metric, object.metadata?.distance ?? 0) },
        }));
      }, { timeoutMs: input.timeoutMs ?? runtimeConfig.ragTimeoutMs, label: `Weaviate chunks by id in ${name}`, abortSignal: input.signal });
    },

    async chunksByIndexes(input) {
      if (input.chunkIndexes.length === 0) return [];
      const name = input.collectionName;
      const objects = await weaviateCall(name, async () => {
        const handle = await collectionOf(name);
        // chunkIndex is unique within a collection: at most one object per index.
        const result = await handle.query.fetchObjects({
          filters: handle.filter.byProperty("chunkIndex").containsAny(input.chunkIndexes),
          limit: input.chunkIndexes.length,
        });
        return result.objects;
      }, { timeoutMs: input.timeoutMs ?? runtimeConfig.ragTimeoutMs, label: `Weaviate neighbouring chunks in ${name}`, abortSignal: input.signal });
      return objects.map((object) => new Document({ id: readChunkId(object), pageContent: readText(object.properties) ?? "", metadata: readMetadata(object.properties) }));
    },

    async searchFilter(input) {
      // Weaviate's filters are built by a collection handle, so this one needs the client (kept after the first
      // call). `ContainsAny` on the `sourcePath` property (TEXT with FIELD tokenization, so a whole path is one
      // token) keeps the objects whose path is one of these; the metadata keys are the properties auto-schema
      // added on the first write that carried them, so they are filterable like every property. Every condition is
      // one filter, AND-ed with `Filters.and`, and the vector search takes its k from the admitted objects alone.
      // The file list is validated before the handle is built: the refusal is the adapter's own rule and must
      // not depend on the database being reachable.
      if (input.sourcePaths !== undefined) assertSourcePaths(input.sourcePaths);
      const handle = await collectionOf(input.collectionName);
      const conditions: FilterValue<unknown>[] = [];
      if (input.sourcePaths !== undefined) {
        conditions.push(handle.filter.byProperty("sourcePath").containsAny([...input.sourcePaths]));
      }
      for (const [key, condition] of Object.entries(input.metadata ?? {})) {
        // The property is dynamic (a metadata key), so the client's property-typed generics do not apply to it.
        const property = handle.filter.byProperty(key as never) as {
          equal(value: unknown): FilterValue<unknown>;
          containsAny(value: unknown[]): FilterValue<unknown>;
          greaterThan(value: number): FilterValue<unknown>;
          greaterOrEqual(value: number): FilterValue<unknown>;
          lessThan(value: number): FilterValue<unknown>;
          lessOrEqual(value: number): FilterValue<unknown>;
        };
        switch (condition.op) {
          case "eq":
            conditions.push(property.equal(condition.value));
            break;
          case "ne":
            // `Filters.not` of the equality's own shape. An object that does not carry the property does not
            // satisfy the negated condition, so it is admitted — the absent-or-different rule of `ne`, verified
            // against a live server. (A property no object of the collection carries errors instead, the same
            // documented exception equality already has.)
            conditions.push(Filters.not(property.equal(condition.value)) as FilterValue<unknown>);
            break;
          case "in":
            conditions.push(weaviateValuesCondition(property, condition.values));
            break;
          case "nin":
            conditions.push(Filters.not(weaviateValuesCondition(property, condition.values)) as FilterValue<unknown>);
            break;
          case "range":
            if (condition.gt !== undefined) conditions.push(property.greaterThan(condition.gt));
            if (condition.gte !== undefined) conditions.push(property.greaterOrEqual(condition.gte));
            if (condition.lt !== undefined) conditions.push(property.lessThan(condition.lt));
            if (condition.lte !== undefined) conditions.push(property.lessOrEqual(condition.lte));
            break;
        }
      }
      if (conditions.length === 0) return undefined;
      if (conditions.length === 1) return conditions[0] as SearchFilter;
      return Filters.and(...conditions) as SearchFilter;
    },

    async distinctSourcePaths(input) {
      const name = input.collectionName;
      const timeoutMs = input.timeoutMs ?? runtimeConfig.ragTimeoutMs;
      const label = `Weaviate stored paths of ${name}`;
      // Weaviate can group by the property (`aggregate.groupBy`), but it answers at most a fixed number of groups
      // and a collection with more documents than that would come back looking complete. The objects are read page
      // by page with the `sourcePath` property only and the distinct paths kept here, so every object is looked
      // at; one deadline for the whole read (readAllPages), the budget this check has (see the adapter interface).
      const paths = await readAllPages<string, string>({
        readPage: async (cursor) => {
          const { objects } = await weaviateCall(name, async () => {
            const handle = await collectionOf(name);
            return handle.query.fetchObjects({
              limit: INDEX_READ_PAGE_SIZE,
              after: cursor ?? undefined,
              returnProperties: ["sourcePath"],
            });
          }, { label });
          const found: string[] = [];
          for (const object of objects) {
            const sourcePath = readMetadata(object.properties).sourcePath;
            if (typeof sourcePath === "string") found.push(sourcePath);
          }
          return { items: found, next: objects.length < INDEX_READ_PAGE_SIZE ? null : objects[objects.length - 1]!.uuid };
        },
        timeoutMs,
        label,
        abortSignal: input.signal,
      });
      return [...new Set(paths)];
    },

    async deleteSourceChunks(input) {
      const name = input.collectionName;
      return weaviateCall(name, async () => {
        const handle = await collectionOf(name);
        const filters = handle.filter.byProperty("sourcePath").equal(input.sourcePath);
        // The client cannot group nothing (it rejects an empty grouped answer), so the count comes first.
        const { totalCount } = await handle.aggregate.overAll({ filters });
        if (totalCount === 0) return { chunkCount: 0, documentCount: 0 };
        // The files of the chunks (one group per documentId), then the chunks themselves.
        const groups = await handle.aggregate.groupBy.overAll({ filters, groupBy: { property: "documentId" } });
        const { successful } = await handle.data.deleteMany(filters);
        return { chunkCount: successful, documentCount: groups.length };
      }, { timeoutMs: input.timeoutMs ?? runtimeConfig.readyTimeoutMs, label: `Weaviate delete chunks of ${input.sourcePath}` });
    },

    openIndexReader(collectionName: string): IndexReader {
      const options = (signal: AbortSignal | undefined, label: string) => ({ timeoutMs: runtimeConfig.readyTimeoutMs, label, abortSignal: signal });
      return {
        async listChunks(signal) {
          const properties = await weaviateCall(collectionName, () => metadataProperties(collectionName), options(signal, `Weaviate properties of ${collectionName}`));
          // Page by page with Weaviate's cursor, each page with its own deadline: a large index is read in bounded steps.
          const chunks: IndexedChunk[] = [];
          let after: string | undefined;
          for (;;) {
            const { objects } = await weaviateCall(
              collectionName,
              async () => (await collectionOf(collectionName)).query.fetchObjects({ limit: INDEX_READ_PAGE_SIZE, after, returnProperties: properties }),
              options(signal, `Weaviate list chunks of ${collectionName}`),
            );
            for (const object of objects) chunks.push({ id: readChunkId(object), metadata: readMetadata(object.properties) });
            if (objects.length < INDEX_READ_PAGE_SIZE) break;
            after = objects[objects.length - 1]!.uuid;
          }
          return chunks;
        },
        async count(signal) {
          const { totalCount } = await weaviateCall(
            collectionName,
            async () => (await collectionOf(collectionName)).aggregate.overAll(),
            options(signal, `Weaviate count of ${collectionName}`),
          );
          return totalCount;
        },
        async getChunks(ids, signal) {
          const stored = new Map<string, StoredChunk>();
          if (ids.length === 0) return stored;
          const objects = await weaviateCall(collectionName, async () => {
            const handle = await collectionOf(collectionName);
            const result = await handle.query.fetchObjects({
              filters: handle.filter.byId().containsAny(ids.map(chunkUuid)),
              limit: ids.length,
              includeVector: true,
              returnProperties: [TEXT_KEY, CHUNK_ID_KEY],
            });
            return result.objects;
          }, options(signal, `Weaviate chunks by id of ${collectionName}`));
          const byId = new Map(objects.map((object) => [readChunkId(object), object]));
          for (const id of ids) {
            const object = byId.get(id);
            if (!object) continue;
            stored.set(id, { document: readText(object.properties), embedding: readVector(object.vectors) });
          }
          return stored;
        },
      };
    },

    vectorStore(collectionName: string, embeddings: EmbeddingsInterface): VectorStore {
      return new RagstationWeaviateStore(embeddings, { collectionName, state });
    },

    async close() {
      if (closed) return;
      closed = true;
      const pending = connecting;
      connecting = null;
      current = null;
      if (pending) await (await pending.catch(() => null))?.close();
    },
  };
}
