import { randomUUID } from "node:crypto";
import { Document } from "@langchain/core/documents";
import type { EmbeddingsInterface } from "@langchain/core/embeddings";
import { VectorStore } from "@langchain/core/vectorstores";
import { ChromaClient, type ChromaClientArgs } from "chromadb";
import type { ResolvedConfig } from "../config.js";
import { assertValidChromaCollectionName } from "../collections/ids.js";
import { isTimeoutOrAbortError, withTimeoutAndAbort } from "../observability/timeout.js";
import { readAllPages } from "./pagedRead.js";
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

/** Connection parameters of the Chroma client, from the machine setting RAG_CHROMA_URL. */
export function chromaClientParams(runtimeConfig: ResolvedConfig): Omit<ChromaClientArgs, "path"> {
  const url = new URL(runtimeConfig.chromaUrl);
  return {
    host: url.hostname,
    port: Number.parseInt(url.port || (url.protocol === "https:" ? "443" : "80"), 10),
    ssl: url.protocol === "https:",
  };
}

export function buildCreateCollectionRequest(input: {
  name: string;
  chromaConfiguration: Record<string, unknown>;
}) {
  assertValidChromaCollectionName(input.name);

  return {
    name: input.name,
    embeddingFunction: null as any,
    configuration: input.chromaConfiguration,
  };
}

export function normalizeChromaCollectionConfiguration(input: {
  distanceMetric: "l2" | "cosine" | "ip";
  chromaConfiguration?: Record<string, unknown>;
}): Record<string, unknown> {
  const normalized = isRecord(input.chromaConfiguration) ? { ...input.chromaConfiguration } : {};
  const existingHnsw = isRecord(normalized.hnsw) ? normalized.hnsw : {};

  return {
    ...normalized,
    hnsw: {
      ...existingHnsw,
      space: input.distanceMetric,
    },
  };
}

/** The distance metric (hnsw space) of a Chroma collection configuration; null when it names none. */
export function distanceMetricOf(chromaConfiguration: Record<string, unknown> | null | undefined): "l2" | "cosine" | "ip" | null {
  const hnsw = isRecord(chromaConfiguration) && isRecord(chromaConfiguration.hnsw) ? chromaConfiguration.hnsw : null;
  const space = hnsw?.space;
  return space === "l2" || space === "cosine" || space === "ip" ? space : null;
}

/**
 * True only when the error says Chroma itself reports the collection as gone. This file is the **only** place that
 * reads a Chroma error, so this is the only place that knows its shapes (chromadb 3.5.0 against Chroma 1.5.9):
 *
 * - the client's `ChromaNotFoundError`, which it raises for every HTTP 404 ("The requested resource could not be
 *   found", with no collection name in it);
 * - a message that says so, for the versions and the endpoints that answer a missing collection with a 400 or a
 *   422 instead — the client then raises a `ChromaClientError` whose message quotes the server ("Bad request to
 *   … with status: Collection [x] does not exist"), so the text is all that is left to go on.
 *
 * Never a bare "404" substring: physical collection names contain digits, so an unrelated error that echoes the name
 * must not count as "gone". Everything outside this file checks `error instanceof CollectionNotFoundError` instead.
 */
export function isChromaCollectionMissingError(error: unknown): boolean {
  if (error instanceof Error && error.name === "ChromaNotFoundError") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /\bcollection\b.*\b(does not exists?|not found)\b/i.test(message) || /requested resource could not be found/i.test(message);
}

/**
 * Chroma on a vector that does not fit the collection's index: "Collection [x] expecting embedding with dimension of
 * 768, got 1024", sent with a 422 (so the client raises a `ChromaClientError` quoting it). The one place this text
 * is parsed; everywhere else the typed `EmbeddingDimensionMismatchError` carries the two numbers.
 */
const CHROMA_DIMENSION_MISMATCH = /expecting embedding with dimension of (\d+), got (\d+)/i;

/**
 * The client's connection error: chromadb 3.5.0 turns every failure to reach the server — refused, reset, an
 * address that does not resolve — into a `ChromaConnectionError` with one fixed message and no cause, so its name
 * is the only thing there is to go on (probed against Chroma 1.5.9; `chromaFetch` in the client bundle wraps the
 * `fetch` rejection before anything else can see it). A store that is **slow** never reaches it: the client sets
 * no deadline of its own, so `chromaCall` stops the call first and the caller gets an `OperationTimeoutError`.
 */
function isChromaConnectionError(error: unknown): boolean {
  return error instanceof Error && error.name === "ChromaConnectionError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The message of an error, whatever it is; the words a typed error of this file carries over unchanged. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The error of a call that names no collection (the heartbeat): only "the server is not there" is typed, because
 * there is no collection to say anything about.
 */
function toConnectionError(error: unknown): unknown {
  return isChromaConnectionError(error)
    ? new VectorStoreUnreachableError(errorText(error), { cause: error })
    : error;
}

/**
 * A Chroma error becomes the store-independent error of types.ts when this file recognises it, and stays as it is
 * when it does not (a rate limit, an authentication failure, a timeout). Every call of this file goes through
 * `chromaCall` or `toConnectionError`, so no caller outside ever sees a Chroma error to recognise.
 */
function toStoreError(error: unknown, collectionName: string): unknown {
  const unreachable = toConnectionError(error);
  if (unreachable !== error) return unreachable;
  if (isChromaCollectionMissingError(error)) return new CollectionNotFoundError(collectionName);
  const mismatch = CHROMA_DIMENSION_MISMATCH.exec(errorText(error));
  return mismatch ? new EmbeddingDimensionMismatchError(Number(mismatch[1]), Number(mismatch[2])) : error;
}

/**
 * One Chroma call, with the caller's deadline when it has one, and with its error converted by `toStoreError`
 * before it leaves this file. `label`/`timeoutMs`/`abortSignal` belong together: a call whose caller owns the
 * deadline (the `VectorStore` methods, `createCollection`) passes none of them.
 */
async function chromaCall<T>(input: {
  collectionName: string;
  promise: Promise<T>;
  timeoutMs?: number;
  label?: string;
  abortSignal?: AbortSignal;
}): Promise<T> {
  const call = input.timeoutMs === undefined
    ? input.promise
    : withTimeoutAndAbort({
      promise: input.promise,
      timeoutMs: input.timeoutMs,
      label: input.label ?? `Chroma ${input.collectionName}`,
      abortSignal: input.abortSignal,
    });
  try {
    return await call;
  } catch (error) {
    throw toStoreError(error, input.collectionName);
  }
}

/**
 * RAGStation's Chroma `VectorStore`, over the official `chromadb` client (LangChain's sunset community `Chroma`
 * class is replaced; issue #44). It writes and searches exactly as that class did, so indexes written before this
 * change are read without a re-index:
 *
 * - `addVectors` upserts `{ids, embeddings, metadatas, documents}`; a metadata `loc.lines.from/to` is stored as
 *   the flat `locFrom`/`locTo` (Chroma metadata is flat), `loc` itself is not stored.
 * - `similaritySearchVectorWithScore` reads `locFrom`/`locTo` back into `metadata.loc.lines`, drops the null
 *   distances guard of the old class, and returns `[Document, distance]` pairs.
 * - Distances are Chroma's own, which for `l2` (squared Euclidean), `cosine` (1 − cos) and `ip` (1 − dot) are
 *   already the scale `canonicalDistance` defines (verified against Chroma 1.5.9); no conversion happens here.
 * - The collection is only opened, never created: `createCollection` below is the one place that makes a physical
 *   collection, with its distance metric. A search or a write that reaches a collection which is gone reports
 *   `CollectionNotFoundError` instead of recreating it with Chroma's default metric.
 *
 * The class itself has no database operations beyond writing and searching; everything else (creating and
 * dropping collections, reads by id and metadata, stored vectors) is the `VectorStoreAdapter` below.
 *
 * Every Chroma call of the class and of that adapter goes through `chromaCall`, which converts the errors this file
 * recognises into the store-independent typed errors of `types.ts`; a caller outside `src/vectorStores/` checks
 * types and never reads a message (issue #44).
 */
export class ChromaVectorStore extends VectorStore {
  private readonly collectionName: string;
  private readonly clientParams: Omit<ChromaClientArgs, "path">;
  private client: ChromaClient | null = null;
  private collection: Awaited<ReturnType<ChromaClient["getCollection"]>> | null = null;
  private numDimensions: number | undefined;

  _vectorstoreType(): string {
    return "chroma";
  }

  constructor(embeddings: EmbeddingsInterface, args: { collectionName: string; clientParams: Omit<ChromaClientArgs, "path"> }) {
    super(embeddings, args);
    this.collectionName = args.collectionName;
    this.clientParams = args.clientParams;
  }

  private chromaClient(): ChromaClient {
    this.client ??= new ChromaClient(this.clientParams);
    return this.client;
  }

  /**
   * The collection, opened on first use. It is never created here: only `VectorStoreAdapter.createCollection` makes
   * a physical collection, with the collection's own distance metric. A store that opens one that is gone (dropped
   * by the cleanup between the readability check and the search, say) reports it instead of silently recreating it
   * with Chroma's default metric.
   */
  async ensureCollection() {
    if (this.collection) return this.collection;
    this.collection = await chromaCall({
      collectionName: this.collectionName,
      promise: this.chromaClient().getCollection({ name: this.collectionName }),
    });
    return this.collection;
  }

  async addDocuments(documents: Document[], options?: { ids?: string[] }): Promise<string[]> {
    const texts = documents.map(({ pageContent }) => pageContent);
    return this.addVectors(await this.embeddings.embedDocuments(texts), documents, options);
  }

  async addVectors(vectors: number[][], documents: Document[], options?: { ids?: string[] }): Promise<string[]> {
    if (vectors.length === 0) return [];
    if (this.numDimensions === undefined) this.numDimensions = vectors[0]!.length;
    if (vectors.length !== documents.length) throw new Error("Vectors and metadatas must have the same length");
    // The store's own check, before the round trip: the typed error, so a caller sees the same one Chroma's refusal
    // of the same write would have become (this.numDimensions is the dimension of the vectors this store wrote first).
    if (vectors[0]!.length !== this.numDimensions) {
      throw new EmbeddingDimensionMismatchError(this.numDimensions, vectors[0]!.length);
    }
    // Indexing always passes explicit ids (`documentId:chunkIndex`); the generated ones only keep the old
    // class's behaviour for callers that pass none (it used uuid v1; a random id is as unique in practice).
    const documentIds = options?.ids ?? vectors.map(() => randomUUID());
    const collection = await this.ensureCollection();
    const mappedMetadatas = documents.map(({ metadata }) => {
      const loc = isRecord(metadata) ? metadata.loc : undefined;
      const locLines = isRecord(loc) ? loc.lines : undefined;
      const locFrom = isRecord(locLines) ? locLines.from : undefined;
      const locTo = isRecord(locLines) ? locLines.to : undefined;
      const newMetadata: Record<string, unknown> = {
        ...(isRecord(metadata) ? metadata : {}),
        ...(locFrom !== undefined ? { locFrom } : {}),
        ...(locTo !== undefined ? { locTo } : {}),
      };
      // The community class deleted `loc` only when it was truthy; the same condition keeps a falsy one stored
      // exactly as that class stored it.
      if (newMetadata.loc) delete newMetadata.loc;
      return newMetadata;
    });
    await chromaCall({
      collectionName: this.collectionName,
      promise: collection.upsert({
        ids: documentIds,
        embeddings: vectors,
        metadatas: mappedMetadatas as any,
        documents: documents.map(({ pageContent }) => pageContent),
      }),
    });
    return documentIds;
  }

  async delete(params: { ids?: string[]; filter?: Record<string, unknown> }): Promise<void> {
    const collection = await this.ensureCollection();
    if (Array.isArray(params.ids)) {
      await chromaCall({ collectionName: this.collectionName, promise: collection.delete({ ids: params.ids }) });
    } else if (params.filter) {
      await chromaCall({ collectionName: this.collectionName, promise: collection.delete({ where: { ...params.filter } as any }) });
    } else {
      throw new Error('You must provide one of "ids" or "filter".');
    }
  }

  async similaritySearchVectorWithScore(
    query: number[],
    k: number,
    filter?: Record<string, unknown>,
  ): Promise<[Document, number][]> {
    const where = filter === undefined ? undefined : { ...filter };
    const collection = await this.ensureCollection();
    const { ids, distances, documents, metadatas } = await chromaCall({
      collectionName: this.collectionName,
      promise: collection.query({
        queryEmbeddings: [query],
        nResults: k,
        where: where as any,
      }),
    });
    if (!ids || !distances || !documents || !metadatas) return [];
    const firstIds = ids[0] ?? [];
    const firstDistances = distances[0] ?? [];
    const firstDocuments = documents[0] ?? [];
    const firstMetadatas = metadatas[0] ?? [];
    if (firstDistances.some((item) => item === null)) return [];
    const results: [Document, number][] = [];
    for (let i = 0; i < firstIds.length; i += 1) {
      const distance = firstDistances[i];
      if (typeof distance !== "number") continue;
      let metadata = (firstMetadatas[i] ?? {}) as Record<string, unknown>;
      // The stored flat locFrom/locTo become metadata.loc.lines again, exactly on the old class's condition
      // (`metadata.locFrom && metadata.locTo`), so what a search returns does not change.
      if (metadata.locFrom && metadata.locTo) {
        metadata = {
          ...metadata,
          loc: { lines: { from: metadata.locFrom, to: metadata.locTo } },
        };
        delete metadata.locFrom;
        delete metadata.locTo;
      }
      results.push([new Document({
        pageContent: (firstDocuments[i] ?? "") as string,
        metadata,
        id: firstIds[i]!,
      }), distance]);
    }
    return results;
  }
}

/**
 * The Chroma `VectorStoreAdapter`: the one file that imports `chromadb` (issue #44). Everything the retrieval
 * code needs beyond LangChain's `VectorStore` lives here, over the official client, with the same behaviour the
 * raw Chroma calls it replaced had (spread over `src/rag.ts` and a former `src/collections/chromaCollections.ts`).
 */
export function createChromaVectorStoreAdapter(runtimeConfig: ResolvedConfig): VectorStoreAdapter {
  const client = new ChromaClient(chromaClientParams(runtimeConfig));

  return {
    type: "chroma",

    async createCollection(input) {
      const chromaConfiguration = normalizeChromaCollectionConfiguration({
        distanceMetric: input.distanceMetric,
        chromaConfiguration: input.storeConfiguration,
      });
      const req = buildCreateCollectionRequest({ name: input.name, chromaConfiguration });
      await chromaCall({ collectionName: input.name, promise: client.createCollection(req) });
    },

    async assertReadable(input) {
      const timeoutMs = input.timeoutMs ?? runtimeConfig.readyTimeoutMs;
      const collection = await chromaCall({
        collectionName: input.name,
        promise: client.getCollection({ name: input.name }),
        timeoutMs,
        label: `Chroma getCollection ${input.name}`,
        abortSignal: input.abortSignal,
      });
      const count = await chromaCall({
        collectionName: input.name,
        promise: collection.count(),
        timeoutMs,
        label: `Chroma count ${input.name}`,
        abortSignal: input.abortSignal,
      });
      return { count };
    },

    async deleteCollection(input) {
      try {
        // Its own deadline: a caller of this call has none to pass (the retired-index sweep), and a database that
        // takes the connection and never answers would otherwise be waited on for as long as the operating system.
        await withTimeoutAndAbort({
          promise: client.deleteCollection({ name: input.name }),
          timeoutMs: runtimeConfig.readyTimeoutMs,
          label: `Chroma deleteCollection ${input.name}`,
        });
      } catch (error) {
        // A collection that does not exist is not an error (the cleanup path relies on it); what is left is
        // converted like every other Chroma error.
        if (isChromaCollectionMissingError(error)) return;
        throw toStoreError(error, input.name);
      }
    },

    async heartbeat(input) {
      // No collection to name, so only "the server is not there" is converted (into the typed error, which the
      // health check reports as `{ ok: false, error }`); a timeout here is the caller's deadline, not a shape.
      try {
        await withTimeoutAndAbort({
          promise: client.heartbeat(),
          timeoutMs: input?.timeoutMs ?? runtimeConfig.readyTimeoutMs,
          label: "Chroma heartbeat",
        });
      } catch (error) {
        throw toConnectionError(error);
      }
    },

    async distancesByIds(input) {
      if (input.ids.length === 0) return [];
      const timeoutMs = input.timeoutMs ?? runtimeConfig.ragTimeoutMs;
      const collection = await chromaCall({
        collectionName: input.collectionName,
        promise: client.getCollection({ name: input.collectionName }),
        timeoutMs,
        label: `Chroma getCollection ${input.collectionName}`,
        abortSignal: input.signal,
      });
      const queryIds = (ids: string[]) => chromaCall({
        collectionName: input.collectionName,
        promise: collection.query({
          queryEmbeddings: [input.queryVector],
          ids,
          nResults: ids.length,
          include: ["documents", "metadatas", "distances"] as any,
        }),
        timeoutMs,
        label: `Chroma query chunks by id in ${input.collectionName}`,
        abortSignal: input.signal,
      });
      let result: Awaited<ReturnType<typeof queryIds>>;
      try {
        result = await queryIds(input.ids);
      } catch (error) {
        // Chroma (1.5) refuses the whole query when one id is not in the collection ("Error finding id"), for example a
        // keyword row of a file deleted a moment ago. Then ask which ids exist and query those once more. `toStoreError`
        // left this one alone (it is neither a missing collection nor a dimension mismatch), so its text is still here.
        if (isTimeoutOrAbortError(error) || !/finding id/i.test(error instanceof Error ? error.message : String(error))) throw error;
        const existing = await chromaCall({
          collectionName: input.collectionName,
          promise: collection.get({ ids: input.ids, include: [] as any }),
          timeoutMs,
          label: `Chroma get chunk ids in ${input.collectionName}`,
          abortSignal: input.signal,
        });
        if (existing.ids.length === 0) return [];
        result = await queryIds(existing.ids);
      }
      const ids = result.ids[0] ?? [];
      const documents = result.documents?.[0] ?? [];
      const metadatas = result.metadatas?.[0] ?? [];
      const distances = result.distances?.[0] ?? [];
      const docs: Document[] = [];
      ids.forEach((id, index) => {
        const distance = distances[index];
        if (typeof distance !== "number") return;
        docs.push(new Document({
          id,
          pageContent: documents[index] ?? "",
          metadata: { ...(metadatas[index] ?? {}), [CHUNK_DISTANCE_KEY]: distance },
        }));
      });
      return docs;
    },

    async chunksByIndexes(input) {
      if (input.chunkIndexes.length === 0) return [];
      const timeoutMs = input.timeoutMs ?? runtimeConfig.ragTimeoutMs;
      const collection = await chromaCall({
        collectionName: input.collectionName,
        promise: client.getCollection({ name: input.collectionName }),
        timeoutMs,
        label: `Chroma getCollection ${input.collectionName}`,
        abortSignal: input.signal,
      });
      const result = await chromaCall({
        collectionName: input.collectionName,
        promise: collection.get({
          where: { chunkIndex: { $in: input.chunkIndexes } } as any,
          include: ["documents", "metadatas"] as any,
        }),
        timeoutMs,
        label: `Chroma get neighbouring chunks in ${input.collectionName}`,
        abortSignal: input.signal,
      });
      return result.ids.map((id, index) => new Document({
        id,
        pageContent: result.documents?.[index] ?? "",
        metadata: { ...((result.metadatas?.[index] ?? {}) as Record<string, unknown>) },
      }));
    },

    async sourcePathFilter(input) {
      assertSourcePaths(input.sourcePaths);
      // Chroma's own "one of these values" where document: one top-level key, `$in` with an array operand. The
      // store's search passes it as `where`, so Chroma filters its rows before it takes the k closest.
      return { sourcePath: { $in: [...input.sourcePaths] } };
    },

    async distinctSourcePaths(input) {
      const collectionName = input.collectionName;
      const timeoutMs = input.timeoutMs ?? runtimeConfig.readyTimeoutMs;
      const collection = await chromaCall({
        collectionName,
        promise: client.getCollection({ name: collectionName }),
        timeoutMs,
        label: `Chroma getCollection ${collectionName}`,
        abortSignal: input.signal,
      });
      // Chroma has no distinct values of a metadata key, so the collection is read page by page, metadata only,
      // and the distinct paths are kept here: every chunk is looked at, whichever ones the database gives first.
      // One deadline for the whole read (readAllPages), the budget this check has (see the adapter interface).
      const label = `Chroma stored paths of ${collectionName}`;
      const paths = await readAllPages<number, string>({
        readPage: async (cursor) => {
          const offset = cursor ?? 0;
          const page = await chromaCall({
            collectionName,
            promise: collection.get({ include: ["metadatas" as any], limit: INDEX_READ_PAGE_SIZE, offset }),
            label,
          });
          const found: string[] = [];
          for (const metadata of page.metadatas ?? []) {
            const sourcePath = (metadata as Record<string, unknown> | null)?.sourcePath;
            if (typeof sourcePath === "string") found.push(sourcePath);
          }
          return { items: found, next: page.ids.length < INDEX_READ_PAGE_SIZE ? null : offset + INDEX_READ_PAGE_SIZE };
        },
        timeoutMs,
        label,
        abortSignal: input.signal,
      });
      return [...new Set(paths)];
    },

    async deleteSourceChunks(input) {
      const timeoutMs = input.timeoutMs ?? runtimeConfig.readyTimeoutMs;
      const collection = await chromaCall({
        collectionName: input.collectionName,
        promise: client.getCollection({ name: input.collectionName }),
        timeoutMs,
        label: `Chroma getCollection ${input.collectionName}`,
      });
      const existing = await chromaCall({
        collectionName: input.collectionName,
        promise: collection.get({ where: { sourcePath: input.sourcePath }, include: ["metadatas" as any] }),
        timeoutMs,
        label: `Chroma get chunks of ${input.sourcePath}`,
      });
      if (existing.ids.length === 0) return { chunkCount: 0, documentCount: 0 };

      const documentIds = new Set(
        (existing.metadatas ?? [])
          .map((metadata) => (metadata as Record<string, unknown> | null)?.documentId)
          .filter((documentId): documentId is string => typeof documentId === "string"),
      );
      await chromaCall({
        collectionName: input.collectionName,
        promise: collection.delete({ ids: existing.ids }),
        timeoutMs,
        label: `Chroma delete chunks of ${input.sourcePath}`,
      });
      return { chunkCount: existing.ids.length, documentCount: documentIds.size };
    },

    openIndexReader(collectionName: string): IndexReader {
      const timeoutMs = runtimeConfig.readyTimeoutMs;
      let collectionPromise: ReturnType<ChromaClient["getCollection"]> | null = null;
      const getCollection = (signal?: AbortSignal) => {
        collectionPromise ??= client.getCollection({ name: collectionName });
        return chromaCall({
          collectionName,
          promise: collectionPromise,
          timeoutMs,
          label: `Chroma getCollection ${collectionName}`,
          abortSignal: signal,
        });
      };

      return {
        async listChunks(signal) {
          const collection = await getCollection(signal);
          const chunks: IndexedChunk[] = [];
          for (let offset = 0; ; offset += INDEX_READ_PAGE_SIZE) {
            const page = await chromaCall({
              collectionName,
              promise: collection.get({ include: ["metadatas" as any], limit: INDEX_READ_PAGE_SIZE, offset }),
              timeoutMs,
              label: `Chroma get chunks of ${collectionName}`,
              abortSignal: signal,
            });
            page.ids.forEach((id, index) => {
              chunks.push({ id, metadata: (page.metadatas?.[index] ?? {}) as IndexedChunk["metadata"] });
            });
            if (page.ids.length < INDEX_READ_PAGE_SIZE) return chunks;
          }
        },
        async count(signal) {
          const collection = await getCollection(signal);
          return chromaCall({
            collectionName,
            promise: collection.count(),
            timeoutMs,
            label: `Chroma count of ${collectionName}`,
            abortSignal: signal,
          });
        },
        async getChunks(ids, signal) {
          const stored = new Map<string, StoredChunk>();
          if (ids.length === 0) return stored;
          const collection = await getCollection(signal);
          const page = await chromaCall({
            collectionName,
            promise: collection.get({ ids, include: ["documents" as any, "embeddings" as any] }),
            timeoutMs,
            label: `Chroma get chunks by id of ${collectionName}`,
            abortSignal: signal,
          });
          page.ids.forEach((id, index) => {
            const document = page.documents?.[index];
            const vector = page.embeddings?.[index];
            stored.set(id, {
              document: typeof document === "string" ? document : null,
              embedding: vector ? Array.from(vector as ArrayLike<number>) : null,
            });
          });
          return stored;
        },
      };
    },

    vectorStore(collectionName: string, embeddings: EmbeddingsInterface): VectorStore {
      return new ChromaVectorStore(embeddings, {
        collectionName,
        clientParams: chromaClientParams(runtimeConfig),
      });
    },
  };
}

/** Chunks read per Chroma `get` while listing an index. */
const INDEX_READ_PAGE_SIZE = 1000;

/**
 * The Chroma adapter of a config, built once per config object (the server's `config` is one object, so the
 * server has one adapter; tests that need their own build `createChromaVectorStoreAdapter` directly).
 */
const adapters = new WeakMap<ResolvedConfig, VectorStoreAdapter>();

export function chromaVectorStoreAdapter(runtimeConfig: ResolvedConfig): VectorStoreAdapter {
  let adapter = adapters.get(runtimeConfig);
  if (!adapter) {
    adapter = createChromaVectorStoreAdapter(runtimeConfig);
    adapters.set(runtimeConfig, adapter);
  }
  return adapter;
}
