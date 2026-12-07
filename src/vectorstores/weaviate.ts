import weaviate, { ApiKey, type WeaviateClient } from "weaviate-client";
import { looksUnreachable, VectorStoreError, type VectorStoreErrorKind } from "./errors.js";
import { chunkIdToUuid, nativeIndexName, withCallOptions } from "./shared.js";
import type {
  ChunkMetadata,
  CreateIndexSpec,
  VectorDistanceMetric,
  VectorStore,
  VectorStoreCallOptions,
  VectorStoreChunk,
  VectorStoreListedChunk,
  VectorStoreMatch,
  VectorStorePing,
  VectorStoreStoredChunk,
} from "./types.js";

/**
 * Weaviate adapter (weaviate-client v3: REST for the schema, gRPC for searches and reads).
 *
 * - One Weaviate collection per index, named by `nativeIndexName(name, "pascal", …)`; the description keeps the
 *   original name, the metric and the dimensions.
 * - Each chunk is an object whose id is the chunk id's UUIDv5. The chunk id, the text and the metadata (as JSON, so
 *   numbers and booleans keep their types) are unindexed text properties; `sourcePath` is also a filterable property
 *   with "field" tokenization (the whole value is one case-sensitive token) for `deleteWhereEquals`; it holds the path
 *   in brackets, because Weaviate trims the white space around a token (see `sourcePathToken`).
 * - Distances: "l2" is Weaviate's "l2-squared" and "cosine" its "cosine", both already on Chroma's scale; "ip" is
 *   "dot", which Weaviate reports as -dot, so the Chroma distance 1 - dot is 1 + d.
 * - Writes go to the REST batch endpoint, not the client's insertMany: insertMany serializes one object per timer tick
 *   and checks for the end every 500 ms, so every write of two or more objects took at least 500 ms (64 chunks over
 *   REST: ~10 ms). A batch answers 200 even when objects fail, so every object's result is checked.
 * - A write into a missing collection creates it (Weaviate's auto-schema), so `upsert` checks that the index exists
 *   first: the contract forbids creating an index implicitly.
 */

export type WeaviateVectorStoreOptions = {
  /** Store id (default "weaviate"). */
  id?: string;
  /** REST endpoint, e.g. http://localhost:8080 (a path after the host is kept, for proxies). */
  url: string;
  /** gRPC endpoint, e.g. http://localhost:50051 (https for TLS); default: the REST host on port 50051. */
  grpcUrl?: string;
  /** API key, when the server requires one. */
  apiKey?: string;
};

const VECTOR = "default";
const WEAVIATE_DISTANCES: Record<VectorDistanceMetric, "l2-squared" | "cosine" | "dot"> = {
  l2: "l2-squared",
  cosine: "cosine",
  ip: "dot",
};
/** Well under Weaviate's 255 characters, so the on-disk shard paths made from the name stay short. */
const MAX_CLASS_NAME = 128;
/** Matching objects fetched and deleted per round of `deleteWhereEquals`. */
const DELETE_PAGE = 1000;

const PROPERTIES = [
  { name: "rsId", dataType: weaviate.configure.dataType.TEXT, indexFilterable: false, indexSearchable: false },
  { name: "rsText", dataType: weaviate.configure.dataType.TEXT, indexFilterable: false, indexSearchable: false },
  { name: "rsMetadata", dataType: weaviate.configure.dataType.TEXT, indexFilterable: false, indexSearchable: false },
  {
    name: "sourcePath",
    dataType: weaviate.configure.dataType.TEXT,
    tokenization: weaviate.configure.tokenization.FIELD,
    indexFilterable: true,
    indexSearchable: false,
  },
];

type IndexInfo = { metric?: VectorDistanceMetric; dimensions?: number };
type Endpoint = { host: string; port: number; secure: boolean; path: string };
type BatchResult = { result?: { status?: string; errors?: { error?: Array<{ message?: string }> } } };

function parseEndpoint(value: string, defaultProtocol: string, defaultPort: (secure: boolean) => number): Endpoint {
  const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `${defaultProtocol}//${value}`);
  const secure = url.protocol === "https:";
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : defaultPort(secure),
    secure,
    path: url.pathname.replace(/\/+$/, ""),
  };
}

function metricOfDistance(distance: unknown): VectorDistanceMetric | undefined {
  if (distance === "l2-squared") return "l2";
  if (distance === "cosine") return "cosine";
  if (distance === "dot") return "ip";
  return undefined;
}

function parseMetadata(value: unknown): ChunkMetadata {
  if (typeof value !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as ChunkMetadata) : {};
  } catch {
    return {};
  }
}

/**
 * The value kept in the filterable `sourcePath` property. "field" tokenization trims the white space around a value,
 * so "a.md " and "a.md" would be one token and deleting one file would delete the other's chunks: the brackets keep
 * every character of the path inside the token.
 */
function sourcePathToken(sourcePath: string): string {
  return `[${sourcePath}]`;
}

function propertiesOf(chunk: VectorStoreChunk): Record<string, string> {
  const properties: Record<string, string> = { rsId: chunk.id, rsText: chunk.text, rsMetadata: JSON.stringify(chunk.metadata) };
  if (typeof chunk.metadata.sourcePath === "string") properties.sourcePath = sourcePathToken(chunk.metadata.sourcePath);
  return properties;
}

/** Translates client, gRPC and HTTP failures into VectorStoreError kinds. */
function toStoreError(error: unknown, storeId: string, index?: string): VectorStoreError {
  if (error instanceof VectorStoreError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  const status = typeof code === "number" ? code : undefined;
  const className = error instanceof Error ? error.constructor.name : "";
  const fail = (kind: VectorStoreErrorKind, text: string) =>
    new VectorStoreError(kind, text, { storeId, ...(index ? { index } : {}), cause: error });
  // gRPC status names are upper case; index names never are (nativeIndexName lowers them), so they cannot match.
  if (status === 401 || status === 403 || /status code: 40[13]\b|Unauthenticated:|Forbidden:|UNAUTHENTICATED|PERMISSION_DENIED/.test(message)) {
    return fail("unauthorized", `Weaviate refused the credentials: ${message}`);
  }
  if (looksUnreachable(error) || className === "WeaviateGRPCUnavailableError" || className === "WeaviateStartUpError"
    || /\bUNAVAILABLE\b|No connection established/.test(message)) {
    return fail("unreachable", `Weaviate cannot be reached: ${message}`);
  }
  if (status === 404 || /could not find class/.test(message)) {
    return fail("not_found", index ? `Index "${index}" does not exist.` : message);
  }
  if (/already exists/.test(message)) return fail("already_exists", index ? `Index "${index}" already exists.` : message);
  if (/vector lengths don't match|dimensions do not match/.test(message)) return fail("dimension_mismatch", message);
  if (className === "WeaviateRequestTimeoutError" || /DEADLINE_EXCEEDED/.test(message)) return fail("timeout", message);
  if ((status !== undefined && status >= 400 && status < 500) || className === "WeaviateInvalidInputError" || /INVALID_ARGUMENT/.test(message)) {
    return fail("invalid_request", message);
  }
  return fail("unknown", message);
}

export function createWeaviateVectorStore(options: WeaviateVectorStoreOptions): VectorStore {
  const id = options.id ?? "weaviate";
  const rest = parseEndpoint(options.url, "http:", (secure) => (secure ? 443 : 80));
  const grpc = options.grpcUrl
    ? parseEndpoint(options.grpcUrl, rest.secure ? "https:" : "http:", (secure) => (secure ? 443 : 50051))
    : { host: rest.host, port: 50051, secure: rest.secure, path: "" };
  const batchUrl = `${rest.secure ? "https" : "http"}://${rest.host}:${rest.port}${rest.path}/v1/batch/objects`;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
  const limits = { maxWriteBatch: 256, maxIdsPerGet: 256, maxScanPage: 1000, maxTopK: 1000 };
  /** Metric and dimensions per native name: an index's never change, and its name is never reused. */
  const known = new Map<string, IndexInfo>();
  const nativeName = (name: string) => nativeIndexName(name, "pascal", MAX_CLASS_NAME);

  // Connected on first use (the server may be down when the store is made), with the client's start-up checks
  // (REST meta and gRPC health), so a wrong gRPC port fails the first call instead of every search later on.
  let clientPromise: Promise<WeaviateClient> | undefined;
  const getClient = (): Promise<WeaviateClient> => {
    clientPromise ??= weaviate.connectToCustom({
      httpHost: rest.host,
      httpPort: rest.port,
      httpSecure: rest.secure,
      ...(rest.path ? { httpPath: rest.path } : {}),
      grpcHost: grpc.host,
      grpcPort: grpc.port,
      grpcSecure: grpc.secure,
      ...(options.apiKey ? { authCredentials: new ApiKey(options.apiKey) } : {}),
    }).catch((error: unknown) => {
      clientPromise = undefined;
      throw error;
    });
    return clientPromise;
  };

  const call = <T>(
    callOptions: VectorStoreCallOptions | undefined,
    index: string | undefined,
    operation: (client: WeaviateClient, signal: AbortSignal) => Promise<T>,
  ): Promise<T> =>
    withCallOptions(id, callOptions, async (signal) => {
      try {
        return await operation(await getClient(), signal);
      } catch (error) {
        throw toStoreError(error, id, index);
      }
    });

  const notFound = (index: string) => new VectorStoreError("not_found", `Index "${index}" does not exist.`, { storeId: id, index });
  const dimensionMismatch = (index: string, expected: number, got: number) =>
    new VectorStoreError("dimension_mismatch", `Index "${index}" holds vectors of ${expected} dimensions, got ${got}.`, {
      storeId: id,
      index,
      expectedDimensions: expected,
      gotDimensions: got,
    });

  /** The index's metric and dimensions read from the server (null when it does not exist); refreshes the cache. */
  async function readIndex(client: WeaviateClient, native: string): Promise<IndexInfo | null> {
    let config: Awaited<ReturnType<WeaviateClient["collections"]["export"]>>;
    try {
      config = await client.collections.export(native);
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 404) return null;
      throw error;
    }
    const vectorizers = config.vectorizers as Record<string, { indexConfig?: { distance?: unknown } } | undefined>;
    const info: IndexInfo = { metric: metricOfDistance(vectorizers[VECTOR]?.indexConfig?.distance) };
    try {
      const described = JSON.parse(config.description ?? "") as { dimensions?: unknown };
      if (typeof described.dimensions === "number") info.dimensions = described.dimensions;
    } catch {
      // Not made by this adapter: dimensions unknown, the server still checks them.
    }
    known.set(native, info);
    return info;
  }

  async function requireIndex(client: WeaviateClient, native: string, index: string): Promise<IndexInfo> {
    const info = await readIndex(client, native);
    if (!info) throw notFound(index);
    return info;
  }

  async function writeBatch(native: string, index: string, chunks: VectorStoreChunk[], signal: AbortSignal): Promise<void> {
    const objects = chunks.map((chunk) => ({
      class: native,
      id: chunkIdToUuid(chunk.id),
      properties: propertiesOf(chunk),
      vectors: { [VECTOR]: chunk.vector },
    }));
    const response = await fetch(batchUrl, { method: "POST", headers, body: JSON.stringify({ objects }), signal });
    const body = await response.text();
    if (!response.ok) {
      const error = Object.assign(new Error(`Weaviate refused the batch write (status ${response.status}): ${body.slice(0, 500)}`), {
        code: response.status,
      });
      throw toStoreError(error, id, index);
    }
    const results: unknown = JSON.parse(body);
    if (!Array.isArray(results) || results.length !== chunks.length) {
      throw new VectorStoreError("unknown", `Weaviate answered a batch of ${chunks.length} chunks with an unexpected reply.`, { storeId: id, index });
    }
    const failed = (results as BatchResult[]).filter((item) => item.result?.status === "FAILED" || (item.result?.errors?.error?.length ?? 0) > 0);
    if (failed.length === 0) return;
    const first = failed[0].result?.errors?.error?.[0]?.message ?? "no message";
    const kind: VectorStoreErrorKind = /dimensions do not match|vector lengths don't match/.test(first)
      ? "dimension_mismatch"
      : /could not find class/.test(first) ? "not_found" : "invalid_request";
    throw new VectorStoreError(kind, `Weaviate refused ${failed.length} of ${chunks.length} chunks for index "${index}": ${first}`, {
      storeId: id,
      index,
    });
  }

  return {
    kind: "weaviate",
    id,
    limits,

    async ping(callOptions): Promise<VectorStorePing> {
      return call(callOptions, undefined, async (client) => {
        const started = performance.now();
        const meta = await client.getMeta();
        return { latencyMs: Math.round(performance.now() - started), version: typeof meta.version === "string" ? meta.version : undefined };
      });
    },

    async createIndex(spec: CreateIndexSpec, callOptions) {
      const native = nativeName(spec.name);
      await call(callOptions, spec.name, async (client) => {
        await client.collections.create({
          name: native,
          description: JSON.stringify({ ragstationIndex: spec.name, metric: spec.metric, dimensions: spec.dimensions ?? null }),
          vectorizers: weaviate.configure.vectors.selfProvided({
            name: VECTOR,
            vectorIndexConfig: weaviate.configure.vectorIndex.hnsw({ distanceMetric: WEAVIATE_DISTANCES[spec.metric] }),
          }),
          properties: PROPERTIES,
        });
      });
      known.set(native, { metric: spec.metric, dimensions: spec.dimensions });
    },

    async dropIndex(name, callOptions) {
      const native = nativeName(name);
      await call(callOptions, name, (client) => client.collections.delete(native));
      known.delete(native);
    },

    async hasIndex(name, callOptions) {
      return call(callOptions, name, async (client) => (await readIndex(client, nativeName(name))) !== null);
    },

    async count(name, callOptions) {
      return call(callOptions, name, async (client) => (await client.collections.get(nativeName(name)).aggregate.overAll()).totalCount);
    },

    async upsert(name, chunks, callOptions) {
      const native = nativeName(name);
      await call(callOptions, name, async (client, signal) => {
        // Checked on every write, never cached: a write into a dropped index would create it again.
        const info = await requireIndex(client, native, name);
        // The same id twice in one call: the last one wins, as in the reference store.
        const unique = [...new Map(chunks.map((chunk) => [chunk.id, chunk])).values()];
        if (unique.length === 0) return;
        const dimensions = info.dimensions ?? unique[0].vector.length;
        const wrong = unique.find((chunk) => chunk.vector.length !== dimensions);
        if (wrong) throw dimensionMismatch(name, dimensions, wrong.vector.length);
        await writeBatch(native, name, unique, signal);
      });
    },

    async query(name, vector, topK, callOptions): Promise<VectorStoreMatch[]> {
      const native = nativeName(name);
      return call(callOptions, name, async (client) => {
        const info = known.get(native) ?? (await requireIndex(client, native, name));
        if (!info.metric) {
          throw new VectorStoreError("invalid_request", `Index "${name}" uses a distance RAGStation does not support.`, { storeId: id, index: name });
        }
        if (info.dimensions !== undefined && vector.length !== info.dimensions) throw dimensionMismatch(name, info.dimensions, vector.length);
        const limit = Math.min(Math.floor(topK), limits.maxTopK);
        if (!(limit > 0)) return [];
        const result = await client.collections.get(native).query.nearVector(vector, {
          limit,
          targetVector: VECTOR,
          returnMetadata: ["distance"],
          returnProperties: ["rsId", "rsText", "rsMetadata"],
        });
        const metric = info.metric;
        return result.objects
          .map((object) => {
            const distance = object.metadata?.distance;
            if (typeof distance !== "number") throw new VectorStoreError("unknown", "Weaviate returned a match without a distance.", { storeId: id, index: name });
            return {
              id: String(object.properties.rsId),
              text: typeof object.properties.rsText === "string" ? object.properties.rsText : "",
              metadata: parseMetadata(object.properties.rsMetadata),
              distance: metric === "ip" ? 1 + distance : distance,
            };
          })
          .sort((a, b) => a.distance - b.distance || a.id.localeCompare(b.id));
      });
    },

    async *scan(name, scanOptions): AsyncIterable<VectorStoreListedChunk[]> {
      const native = nativeName(name);
      const pageSize = Math.min(Math.max(1, Math.floor(scanOptions?.pageSize ?? limits.maxScanPage)), limits.maxScanPage);
      let after: string | undefined;
      for (;;) {
        // Cursor paging (by object id), so a large index is never read with growing offsets.
        const page = await call(scanOptions, name, (client) =>
          client.collections.get(native).query.fetchObjects({ limit: pageSize, ...(after ? { after } : {}), returnProperties: ["rsId", "rsMetadata"] }),
        );
        if (page.objects.length === 0) return;
        yield page.objects.map((object) => ({ id: String(object.properties.rsId), metadata: parseMetadata(object.properties.rsMetadata) }));
        if (page.objects.length < pageSize) return;
        after = page.objects[page.objects.length - 1].uuid;
      }
    },

    async getByIds(name, ids, callOptions) {
      const native = nativeName(name);
      return call(callOptions, name, async (client) => {
        const found = new Map<string, VectorStoreStoredChunk>();
        const wanted = new Map(ids.map((chunkId) => [chunkIdToUuid(chunkId), chunkId]));
        if (wanted.size === 0) {
          await requireIndex(client, native, name);
          return found;
        }
        const collection = client.collections.get(native);
        const uuids = [...wanted.keys()];
        for (let start = 0; start < uuids.length; start += limits.maxIdsPerGet) {
          const slice = uuids.slice(start, start + limits.maxIdsPerGet);
          const result = await collection.query.fetchObjects({
            filters: collection.filter.byId().containsAny(slice),
            limit: slice.length,
            includeVector: [VECTOR],
            returnProperties: ["rsId", "rsText", "rsMetadata"],
          });
          for (const object of result.objects) {
            const chunkId = wanted.get(object.uuid);
            if (chunkId === undefined || object.properties.rsId !== chunkId) continue;
            const vector = (object.vectors as Record<string, unknown> | undefined)?.[VECTOR];
            found.set(chunkId, {
              text: typeof object.properties.rsText === "string" ? object.properties.rsText : null,
              vector: Array.isArray(vector) && vector.every((value) => typeof value === "number") ? (vector as number[]) : null,
              metadata: parseMetadata(object.properties.rsMetadata),
            });
          }
        }
        return found;
      });
    },

    async deleteWhereEquals(name, field, value, callOptions) {
      if (field !== "sourcePath") {
        throw new VectorStoreError("invalid_request", `Weaviate indexes can only be filtered by "sourcePath", not "${field}".`, { storeId: id, index: name });
      }
      const native = nativeName(name);
      return call(callOptions, name, async (client) => {
        const collection = client.collections.get(native);
        const ids: string[] = [];
        const metadatas: ChunkMetadata[] = [];
        // Rounds of "read what matches, delete exactly that": the deleted chunks' ids and metadata are returned, and no
        // offset grows past Weaviate's result cap however many chunks a file has.
        for (;;) {
          const page = await collection.query.fetchObjects({
            filters: collection.filter.byProperty("sourcePath").equal(sourcePathToken(value)),
            limit: DELETE_PAGE,
            returnProperties: ["rsId", "rsMetadata"],
          });
          if (page.objects.length === 0) break;
          const deleted = await collection.data.deleteMany(collection.filter.byId().containsAny(page.objects.map((object) => object.uuid)));
          if (deleted.failed > 0 || deleted.successful === 0) {
            throw new VectorStoreError("unknown", `Weaviate deleted ${deleted.successful} of ${page.objects.length} chunks of "${value}" (${deleted.failed} failed).`, {
              storeId: id,
              index: name,
            });
          }
          for (const object of page.objects) {
            ids.push(String(object.properties.rsId));
            metadatas.push(parseMetadata(object.properties.rsMetadata));
          }
          if (page.objects.length < DELETE_PAGE) break;
        }
        return { ids, metadatas };
      });
    },

    async close() {
      const pending = clientPromise;
      clientPromise = undefined;
      if (pending) await pending.then((client) => client.close(), () => undefined);
    },
  };
}
