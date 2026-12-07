import { createHash } from "node:crypto";
import { QdrantClient, QdrantClientResourceExhaustedError, QdrantClientTimeoutError } from "@qdrant/js-client-rest";
import type { Schemas } from "@qdrant/js-client-rest";
import { isVectorStoreError, looksUnreachable, VectorStoreError } from "./errors.js";
import { chunkIdToUuid, withCallOptions } from "./shared.js";
import type {
  ChunkMetadata,
  CreateIndexSpec,
  VectorDistanceMetric,
  VectorStore,
  VectorStoreCallOptions,
  VectorStoreChunk,
  VectorStoreListedChunk,
  VectorStoreMatch,
  VectorStoreStoredChunk,
} from "./types.js";

/**
 * Qdrant (REST API, @qdrant/js-client-rest) behind the contract in types.ts:
 * - One index is one Qdrant collection with one unnamed vector. It keeps the physical name as it is (Qdrant accepts
 *   `[a-z0-9._-]`); only a name over 255 characters becomes a prefix plus a hash of the full name.
 * - Point ids must be UUIDs or integers, so a chunk's point id is the UUIDv5 of its id (`chunkIdToUuid`) and the payload
 *   keeps the original: `{ chunkId, text, metadata }`. `metadata.sourcePath` has a keyword payload index.
 * - Qdrant scores Euclid as the plain distance and Cosine and Dot as similarities; on Chroma's scale that is score² for
 *   l2 and 1 - score for cosine and ip. An index's metric is read from Qdrant once and cached.
 * - Writes and deletes are sent with `wait: true` and counts with `exact: true`, so a resolved write is visible to the
 *   next count, search and read.
 * - Qdrant normalizes the vectors of a Cosine collection when it stores them: `getByIds` returns unit vectors for
 *   cosine indexes (the cosine distances are the same); l2 and ip indexes return the vectors as written.
 */

const MAX_COLLECTION_NAME = 255;
const SOURCE_PATH_KEY = "metadata.sourcePath";
/** Never created: `ping` asks whether it exists because that, unlike `/`, needs valid credentials. */
const PING_COLLECTION = "ragstation_ping";
/** Qdrant refuses requests over 32 MB by default: 128 chunks of 4096 dimensions and long texts stay well below. */
const LIMITS = { maxWriteBatch: 128, maxIdsPerGet: 128, maxScanPage: 1000, maxTopK: 1000 };
/** Time budget of the drop that undoes a half-made index, independent of the (possibly spent) caller's budget. */
const CLEANUP_TIMEOUT_MS = 30_000;
const DISTANCES: Record<VectorDistanceMetric, Schemas["Distance"]> = { l2: "Euclid", cosine: "Cosine", ip: "Dot" };
const LISTED_PAYLOAD = ["chunkId", "metadata"];

export type QdrantVectorStoreOptions = {
  /** REST URL such as `http://localhost:6333`; without a port the scheme's default applies, a path is kept (proxies). */
  url: string;
  apiKey?: string;
  id?: string;
};

type PointId = Schemas["ExtendedPointId"];
type Payload = Record<string, unknown> | null | undefined;
/** What each request gets: the call's signal (time budget and abort, see withCallOptions). */
type CallInit = { signal: AbortSignal };

function createClient({ url, apiKey }: QdrantVectorStoreOptions): QdrantClient {
  // Not `url` itself: the client drops a URL's path and puts port 6333 where the URL names none.
  const parsed = new URL(url);
  const https = parsed.protocol === "https:";
  const prefix = parsed.pathname.replace(/\/+$/, "");
  return new QdrantClient({
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : https ? 443 : 80,
    https,
    ...(prefix ? { prefix } : {}),
    apiKey,
    // Budgets and aborts come from each call's signal; a finite client timeout would replace that signal.
    timeout: Number.POSITIVE_INFINITY,
    checkCompatibility: false,
  });
}

function collectionName(name: string): string {
  if (name.length <= MAX_COLLECTION_NAME) return name;
  const hash = createHash("sha256").update(name, "utf8").digest("hex").slice(0, 10);
  return `${name.slice(0, MAX_COLLECTION_NAME - hash.length - 1)}_${hash}`;
}

function toDistance(metric: VectorDistanceMetric, score: number): number {
  return metric === "l2" ? score * score : 1 - score;
}

function resultOf<T>(response: { data: { result?: T | null } }): T {
  const result = response.data.result;
  if (result === undefined || result === null) throw new VectorStoreError("unknown", "Qdrant answered without a result.");
  return result;
}

function readId(point: { id: PointId; payload?: Payload }): string {
  return typeof point.payload?.chunkId === "string" ? point.payload.chunkId : String(point.id);
}

function readText(payload: Payload): string | null {
  return typeof payload?.text === "string" ? payload.text : null;
}

function readMetadata(payload: Payload): ChunkMetadata {
  const metadata: ChunkMetadata = {};
  const stored = payload?.metadata;
  if (!stored || typeof stored !== "object") return metadata;
  for (const [key, value] of Object.entries(stored)) {
    // The client parses integers beyond 2^53 as BigInt; the contract has numbers only.
    if (typeof value === "bigint") metadata[key] = Number(value);
    else if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") metadata[key] = value;
  }
  return metadata;
}

/** Where the next scroll page starts; none after the last page. */
function nextOffset(page: { next_page_offset?: unknown }): PointId | undefined {
  const offset = page.next_page_offset;
  return typeof offset === "string" || typeof offset === "number" ? offset : undefined;
}

function readVector(vector: unknown): number[] | null {
  return Array.isArray(vector) && vector.every((value) => typeof value === "number") ? vector : null;
}

/** The client's ApiError (not exported): an HTTP error answer, with Qdrant's `{ status: { error } }` body. */
function httpFailure(error: unknown): { status: number; message: string } | undefined {
  if (!(error instanceof Error)) return undefined;
  const { status, data } = error as Error & { status?: unknown; data?: unknown };
  if (typeof status !== "number") return undefined;
  const reported = (data as { status?: { error?: unknown } } | null | undefined)?.status?.error;
  if (typeof reported === "string") return { status, message: reported };
  return { status, message: typeof data === "string" && data.trim() ? data.trim().slice(0, 200) : `HTTP ${status}` };
}

function translate(error: unknown, storeId: string, index: string | undefined): VectorStoreError {
  if (isVectorStoreError(error)) return error;
  const details = { storeId, index, cause: error };
  if (error instanceof QdrantClientTimeoutError) return new VectorStoreError("timeout", "Qdrant did not answer in time.", details);
  if (error instanceof QdrantClientResourceExhaustedError) {
    return new VectorStoreError("unreachable", `Qdrant is overloaded: ${error.message}`, details);
  }
  const failure = httpFailure(error);
  if (failure) {
    const { status, message } = failure;
    const text = `Qdrant answered ${status}: ${message}`;
    const dimensions = /expected dim:\s*(\d+),\s*got\s*(\d+)/i.exec(message);
    if (dimensions || /dimension error/i.test(message)) {
      return new VectorStoreError("dimension_mismatch", text, {
        ...details,
        expectedDimensions: dimensions ? Number(dimensions[1]) : undefined,
        gotDimensions: dimensions ? Number(dimensions[2]) : undefined,
      });
    }
    // Qdrant's own 404 names what is missing; a 404 without that means the URL does not lead to Qdrant's API.
    if (status === 404 && /not found|doesn't exist|does not exist/i.test(message)) {
      return new VectorStoreError("not_found", index ? `Index "${index}" does not exist.` : text, details);
    }
    if (status === 409 || /already exists/i.test(message)) {
      return new VectorStoreError("already_exists", index ? `Index "${index}" already exists.` : text, details);
    }
    if (status === 401 || status === 403) return new VectorStoreError("unauthorized", text, details);
    if (status === 404) return new VectorStoreError("unreachable", `${text} (no Qdrant API at this URL?)`, details);
    if (status === 429 || status >= 502) return new VectorStoreError("unreachable", text, details);
    if (status >= 400 && status < 500) return new VectorStoreError("invalid_request", text, details);
    return new VectorStoreError("unknown", text, details);
  }
  if (looksUnreachable(error)) return new VectorStoreError("unreachable", "Qdrant cannot be reached.", details);
  return new VectorStoreError("unknown", error instanceof Error ? error.message : String(error), details);
}

export function createQdrantVectorStore(options: QdrantVectorStoreOptions): VectorStore {
  const id = options.id ?? "qdrant";
  const api = createClient(options).api();
  /** Metric per Qdrant collection, set by createIndex or read once (an index never changes its metric). */
  const metrics = new Map<string, VectorDistanceMetric>();

  /** One method call: one time budget and abort signal for all its requests, errors as VectorStoreError. */
  const call = <T>(
    index: string | undefined,
    callOptions: VectorStoreCallOptions | undefined,
    operation: (init: CallInit) => Promise<T>,
  ): Promise<T> =>
    withCallOptions(id, callOptions, async (signal) => {
      try {
        return await operation({ signal });
      } catch (error) {
        const translated = translate(error, id, index);
        if (index !== undefined && translated.kind === "not_found") metrics.delete(collectionName(index));
        throw translated;
      }
    });

  const assertExists = async (name: string, init: CallInit): Promise<void> => {
    const { exists } = resultOf(await api.collectionExists({ collection_name: collectionName(name) }, init));
    if (!exists) throw new VectorStoreError("not_found", `Index "${name}" does not exist.`, { storeId: id, index: name });
  };

  const metricOf = async (name: string, init: CallInit): Promise<VectorDistanceMetric> => {
    const collection = collectionName(name);
    const cached = metrics.get(collection);
    if (cached) return cached;
    const info = resultOf(await api.getCollection({ collection_name: collection }, init));
    const distance = (info.config.params.vectors as { distance?: unknown } | undefined)?.distance;
    const metric = (Object.keys(DISTANCES) as VectorDistanceMetric[]).find((key) => DISTANCES[key] === distance);
    if (!metric) {
      throw new VectorStoreError("invalid_request", `Index "${name}" has no single vector with Euclid, Cosine or Dot distance.`, {
        storeId: id,
        index: name,
      });
    }
    metrics.set(collection, metric);
    return metric;
  };

  const scroll = async (name: string, init: CallInit, limit: number, offset: PointId | undefined, filter?: Schemas["Filter"]) =>
    resultOf(
      await api.scrollPoints(
        { collection_name: collectionName(name), limit, offset, filter, with_payload: LISTED_PAYLOAD, with_vector: false },
        init,
      ),
    );

  const dropIndex = async (name: string, callOptions?: VectorStoreCallOptions): Promise<void> => {
    const collection = collectionName(name);
    metrics.delete(collection);
    try {
      await call(name, callOptions, (init) => api.deleteCollection({ collection_name: collection }, init));
    } catch (error) {
      if (!isVectorStoreError(error, "not_found")) throw error;
    }
  };

  return {
    kind: "qdrant",
    id,
    limits: LIMITS,

    ping: (callOptions?: VectorStoreCallOptions) =>
      call(undefined, callOptions, async (init) => {
        const started = Date.now();
        const [root] = await Promise.all([api.root({}, init), api.collectionExists({ collection_name: PING_COLLECTION }, init)]);
        return { latencyMs: Date.now() - started, version: root.data.version };
      }),

    async createIndex(spec: CreateIndexSpec, callOptions?: VectorStoreCallOptions) {
      const { name, metric, dimensions } = spec;
      if (!dimensions || !Number.isInteger(dimensions) || dimensions < 1) {
        throw new VectorStoreError("invalid_request", `Qdrant needs the vector length to create index "${name}".`, {
          storeId: id,
          index: name,
        });
      }
      const collection = collectionName(name);
      let created = false;
      try {
        await call(name, callOptions, async (init) => {
          await api.createCollection({ collection_name: collection, vectors: { size: dimensions, distance: DISTANCES[metric] } }, init);
          created = true;
          metrics.set(collection, metric);
          await api.createFieldIndex(
            { collection_name: collection, wait: true, field_name: SOURCE_PATH_KEY, field_schema: "keyword" },
            init,
          );
        });
      } catch (error) {
        // No half-made index: one without its payload index would scan everything on each delete by sourcePath.
        if (created) await dropIndex(name, { timeoutMs: CLEANUP_TIMEOUT_MS }).catch(() => undefined);
        throw error;
      }
    },

    dropIndex,

    hasIndex: (name: string, callOptions?: VectorStoreCallOptions) =>
      call(name, callOptions, async (init) => resultOf(await api.collectionExists({ collection_name: collectionName(name) }, init)).exists),

    count: (name: string, callOptions?: VectorStoreCallOptions) =>
      call(name, callOptions, async (init) => resultOf(await api.countPoints({ collection_name: collectionName(name), exact: true }, init)).count),

    async upsert(name: string, chunks: VectorStoreChunk[], callOptions?: VectorStoreCallOptions) {
      // One point per id: the last write of an id in a batch wins, as in the reference store.
      const points = new Map<string, Schemas["PointStruct"]>();
      for (const chunk of chunks) {
        const pointId = chunkIdToUuid(chunk.id);
        points.set(pointId, { id: pointId, vector: chunk.vector, payload: { chunkId: chunk.id, text: chunk.text, metadata: chunk.metadata } });
      }
      await call(name, callOptions, async (init) => {
        // Nothing to write still needs the index: a missing one is not_found, never created.
        if (points.size === 0) return assertExists(name, init);
        await api.upsertPoints({ collection_name: collectionName(name), wait: true, points: [...points.values()] }, init);
      });
    },

    query: (name: string, vector: number[], topK: number, callOptions?: VectorStoreCallOptions) =>
      call(name, callOptions, async (init): Promise<VectorStoreMatch[]> => {
        const metric = await metricOf(name, init);
        const { points } = resultOf(
          await api.queryPoints(
            { collection_name: collectionName(name), query: vector, limit: Math.max(1, topK), with_payload: true, with_vector: false },
            init,
          ),
        );
        return points
          .slice(0, Math.max(0, topK))
          .map((point) => ({
            id: readId(point),
            text: readText(point.payload) ?? "",
            metadata: readMetadata(point.payload),
            distance: toDistance(metric, point.score),
          }))
          .sort((a, b) => a.distance - b.distance);
      }),

    async *scan(name: string, scanOptions?: VectorStoreCallOptions & { pageSize?: number }): AsyncIterable<VectorStoreListedChunk[]> {
      const limit = Math.min(Math.max(1, scanOptions?.pageSize ?? LIMITS.maxScanPage), LIMITS.maxScanPage);
      let offset: PointId | undefined;
      do {
        // One time budget per page: the caller decides how long it takes between pages.
        const page = await call(name, scanOptions, (init) => scroll(name, init, limit, offset));
        if (page.points.length > 0) yield page.points.map((point) => ({ id: readId(point), metadata: readMetadata(point.payload) }));
        offset = nextOffset(page);
      } while (offset !== undefined);
    },

    getByIds: (name: string, ids: string[], callOptions?: VectorStoreCallOptions) =>
      call(name, callOptions, async (init) => {
        const chunkIds = new Map(ids.map((chunkId) => [chunkIdToUuid(chunkId), chunkId]));
        const found = new Map<string, VectorStoreStoredChunk>();
        if (chunkIds.size === 0) {
          await assertExists(name, init);
          return found;
        }
        const points = resultOf(
          await api.getPoints(
            { collection_name: collectionName(name), ids: [...chunkIds.keys()], with_payload: ["chunkId", "text", "metadata"], with_vector: true },
            init,
          ),
        );
        for (const point of points) {
          found.set(chunkIds.get(String(point.id)) ?? readId(point), {
            text: readText(point.payload),
            vector: readVector(point.vector),
            metadata: readMetadata(point.payload),
          });
        }
        return found;
      }),

    deleteWhereEquals: (name: string, field: string, value: string, callOptions?: VectorStoreCallOptions) =>
      call(name, callOptions, async (init) => {
        if (!/^[A-Za-z0-9_]+$/.test(field)) {
          throw new VectorStoreError("invalid_request", `"${field}" is not a metadata field name.`, { storeId: id, index: name });
        }
        // List first, then delete exactly what was listed, so the answer names every chunk that is gone.
        const filter: Schemas["Filter"] = { must: [{ key: `metadata.${field}`, match: { value } }] };
        const pointIds: PointId[] = [];
        const ids: string[] = [];
        const metadatas: ChunkMetadata[] = [];
        let offset: PointId | undefined;
        do {
          const page = await scroll(name, init, LIMITS.maxScanPage, offset, filter);
          for (const point of page.points) {
            pointIds.push(point.id);
            ids.push(readId(point));
            metadatas.push(readMetadata(point.payload));
          }
          offset = nextOffset(page);
        } while (offset !== undefined);
        for (let start = 0; start < pointIds.length; start += LIMITS.maxScanPage) {
          const points = pointIds.slice(start, start + LIMITS.maxScanPage);
          await api.deletePoints({ collection_name: collectionName(name), wait: true, points }, init);
        }
        return { ids, metadatas };
      }),
  };
}
