import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import type { MilvusClient, RowData } from "@zilliz/milvus2-sdk-node";
import { VectorStoreError, looksUnreachable, type VectorStoreErrorKind } from "./errors.js";
import { nativeIndexName, withCallOptions } from "./shared.js";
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
 * Milvus (2.6) adapter over gRPC (@zilliz/milvus2-sdk-node). One Milvus collection per index, named by
 * `milvusCollectionName`, with a fixed schema:
 * - `rs_id` VarChar primary key (the chunk id as written, no auto id), `rs_text` VarChar (the chunk text),
 *   `rs_metadata` VarChar (the flat metadata as JSON, so numbers and booleans keep their types), `source_path` VarChar
 *   (a copy of `metadata.sourcePath`, INVERTED index, for `deleteWhereEquals`), `vector` FloatVector with an HNSW index
 *   in the index's metric.
 * - Distances: Milvus's "L2" score is the squared Euclidean distance (already Chroma's scale); "COSINE" and "IP" scores
 *   are similarities and become `1 - score`.
 * - Every read and count uses Strong consistency (exact counts, read-your-writes). Milvus only searches loaded
 *   collections: an index is loaded when it is created, and before its first use in this process (and again if Milvus
 *   says it is not loaded any more).
 * - VarChar limits are UTF-8 BYTES (65,535 at most), not characters: a chunk whose text or metadata is longer fails
 *   with `invalid_request` before anything is written.
 * - Filters are expression templates (`exprValues`); no value is ever pasted into an expression.
 */

const FIELD_ID = "rs_id";
const FIELD_TEXT = "rs_text";
const FIELD_METADATA = "rs_metadata";
const FIELD_SOURCE_PATH = "source_path";
const FIELD_VECTOR = "vector";

/** Milvus's largest VarChar (bytes). */
const VARCHAR_MAX_BYTES = 65_535;
const ID_MAX_BYTES = 1_024;
/** Milvus collection names: letters, digits and `_`, at most 255 characters (proxy.maxNameLength). */
const NAME_MAX_LENGTH = 255;
const HNSW_PARAMS = { M: 16, efConstruction: 200 };
/** HNSW needs ef >= topK; 64 keeps small searches accurate. */
const MIN_SEARCH_EF = 64;
const DELETE_BATCH = 1_000;

const MILVUS_METRIC: Record<VectorDistanceMetric, string> = { l2: "L2", cosine: "COSINE", ip: "IP" };

export type MilvusVectorStoreOptions = {
  /** gRPC address, e.g. `localhost:19530` (an `https://` address uses TLS). */
  address: string;
  /** Milvus credentials as `user:password`, or a Zilliz Cloud API key; none for a server without authentication. */
  token?: string;
  /** Milvus database; the server's `default` one when not set. */
  database?: string;
  /** Store id; defaults to the kind. */
  id?: string;
};

/** The Milvus collection that holds a RAGStation index (deterministic; names Milvus refuses are mapped). */
export function milvusCollectionName(name: string): string {
  return nativeIndexName(name, "snake", NAME_MAX_LENGTH);
}

type MilvusSdk = typeof import("@zilliz/milvus2-sdk-node");
const requireFromHere = createRequire(import.meta.url);
let loadedSdk: MilvusSdk | undefined;

/**
 * Loads the SDK on first use (it brings gRPC and protobuf; a server without Milvus never loads it). The SDK is CommonJS
 * and require()s the ES module `uuid`; while another import() of `uuid` is still loading (another store's client
 * loading at the same moment), Node refuses that require ("not yet fully loaded"). A failed CommonJS load leaves
 * nothing cached, so it is retried after a short pause instead of failing the call.
 */
export async function loadMilvusSdk(): Promise<MilvusSdk> {
  for (let attempt = 1; ; attempt++) {
    try {
      loadedSdk ??= requireFromHere("@zilliz/milvus2-sdk-node") as MilvusSdk;
      return loadedSdk;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt >= 20 || !/not yet fully loaded|ERR_REQUIRE_CYCLE_MODULE|ERR_REQUIRE_ASYNC_MODULE/.test(message)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
    }
  }
}

type MilvusStatus = { error_code?: unknown; reason?: unknown; code?: unknown; detail?: unknown };
type Connection = { client: MilvusClient; sdk: MilvusSdk };
type IndexInfo = { native: string; dimensions: number; metric: VectorDistanceMetric };
type Row = Record<string, unknown>;

/** A non-success status returned (not thrown) by the SDK; translated into a VectorStoreError by `run`. */
class MilvusStatusFailure extends Error {
  constructor(readonly status: MilvusStatus) {
    super(String(status.reason || status.detail || status.error_code || "Milvus returned an error."));
  }
}

function isSuccess(status: MilvusStatus | undefined): boolean {
  return !status || status.error_code === "Success" || status.error_code === 0;
}

function check(status: MilvusStatus | undefined): void {
  if (!isSuccess(status)) throw new MilvusStatusFailure(status as MilvusStatus);
}

function statusText(status: MilvusStatus): string {
  return [status.error_code, status.reason, status.detail].filter((part) => typeof part === "string" && part).join(" ");
}

function isNotFoundStatus(status: MilvusStatus): boolean {
  return status.error_code === "CollectionNotExists" || status.code === 100
    || /collection not found|can't find collection|collection.*not exist/i.test(statusText(status));
}

function isNotLoaded(error: unknown): boolean {
  return error instanceof MilvusStatusFailure
    && (error.status.code === 101 || /collection not loaded/i.test(statusText(error.status)));
}

/** The status inside whatever the SDK threw or returned: a status, a response with `status`, or an Error saying "ErrorCode: X. Reason: Y". */
function statusOf(error: unknown): MilvusStatus | undefined {
  if (error instanceof MilvusStatusFailure) return error.status;
  if (!error || typeof error !== "object") return undefined;
  const value = error as MilvusStatus & { status?: unknown; message?: unknown };
  if (typeof value.error_code === "string") return value;
  if (value.status && typeof value.status === "object" && typeof (value.status as MilvusStatus).error_code === "string") {
    return value.status as MilvusStatus;
  }
  const match = typeof value.message === "string" ? /ErrorCode: (\w+)\. Reason: ([\s\S]*)/.exec(value.message) : null;
  return match ? { error_code: match[1], reason: match[2] } : undefined;
}

function classifyStatus(status: MilvusStatus): VectorStoreErrorKind {
  const text = statusText(status);
  if (isNotFoundStatus(status)) return "not_found";
  if (/duplicate collection|already exist/i.test(text)) return "already_exists";
  if (/dimension/i.test(text)) return "dimension_mismatch";
  if (/auth|credential|permission denied|privilege|unauthenticated/i.test(text)) return "unauthorized";
  if (status.error_code === "IllegalArgument" || status.code === 1100 || /invalid|illegal|exceeds/i.test(text)) return "invalid_request";
  return "unknown";
}

/** gRPC status codes of a thrown client error (@grpc/grpc-js). */
function classifyGrpc(error: unknown): VectorStoreErrorKind | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  if (looksUnreachable(error) || code === 14) return "unreachable";
  if (code === 4) return "timeout";
  if (code === 1) return "aborted";
  if (code === 16 || code === 7) return "unauthorized";
  return undefined;
}

export function createMilvusVectorStore(options: MilvusVectorStoreOptions): VectorStore {
  const id = options.id ?? "milvus";
  const limits = { maxWriteBatch: 256, maxIdsPerGet: 256, maxScanPage: 1000, maxTopK: 16_384 };
  let connecting: Promise<Connection> | undefined;
  /** Indexes known to exist and be loaded in this process, by Milvus collection name. */
  const prepared = new Map<string, Promise<IndexInfo>>();

  const connection = (): Promise<Connection> => {
    if (!connecting) {
      const attempt = loadMilvusSdk().then((sdk) => ({
        sdk,
        client: new sdk.MilvusClient({
          address: options.address,
          ...(options.token ? { token: options.token } : {}),
          ...(options.database ? { database: options.database } : {}),
          logLevel: "error",
        }),
      }));
      connecting = attempt;
      attempt.catch(() => { if (connecting === attempt) connecting = undefined; });
    }
    return connecting;
  };

  const translate = (error: unknown, index: string | undefined): VectorStoreError => {
    if (error instanceof VectorStoreError) return error;
    const details = { storeId: id, ...(index !== undefined ? { index } : {}), cause: error };
    const status = statusOf(error);
    if (status) {
      const kind = classifyStatus(status);
      const reason = statusText(status) || "unknown error";
      if (kind === "not_found" && index !== undefined) return new VectorStoreError(kind, `Index "${index}" does not exist.`, details);
      return new VectorStoreError(kind, `Milvus refused the request: ${reason}`, details);
    }
    const kind = classifyGrpc(error) ?? "unknown";
    const message = error instanceof Error ? error.message : String(error);
    if (kind === "unreachable") return new VectorStoreError(kind, `Milvus cannot be reached at ${options.address}: ${message}`, details);
    return new VectorStoreError(kind, `Milvus request failed: ${message}`, details);
  };

  const notFound = (index: string) => new VectorStoreError("not_found", `Index "${index}" does not exist.`, { storeId: id, index });

  /** Whether the collection exists (load state "LoadStateNotExist" or a not-found status means no). */
  const exists = async ({ client }: Connection, native: string, timeout?: number): Promise<boolean> => {
    const state = await client.getLoadState({ collection_name: native, timeout });
    if (!isSuccess(state.status)) {
      if (isNotFoundStatus(state.status)) return false;
      check(state.status);
    }
    return String(state.state) !== "LoadStateNotExist";
  };

  /** Dimensions and metric of an existing index, loading it into memory when it is not. Cached per process. */
  const prepare = (conn: Connection, index: string, timeout?: number): Promise<IndexInfo> => {
    const native = milvusCollectionName(index);
    let info = prepared.get(native);
    if (!info) {
      info = (async () => {
        const { client } = conn;
        const state = await client.getLoadState({ collection_name: native, timeout });
        if (!isSuccess(state.status) && isNotFoundStatus(state.status)) throw notFound(index);
        check(state.status);
        if (String(state.state) === "LoadStateNotExist") throw notFound(index);
        const described = await client.describeCollection({ collection_name: native, timeout });
        if (isNotFoundStatus(described.status)) throw notFound(index);
        check(described.status);
        const vectorField = described.schema.fields.find((field) => field.name === FIELD_VECTOR);
        const dimensions = Number(vectorField?.dim);
        const indexes = await client.describeIndex({ collection_name: native, field_name: FIELD_VECTOR, timeout });
        check(indexes.status);
        const params = indexes.index_descriptions[0]?.params ?? [];
        const metricType = String(params.find((param) => param.key === "metric_type")?.value ?? "").toUpperCase();
        const metric = (Object.keys(MILVUS_METRIC) as VectorDistanceMetric[]).find((key) => MILVUS_METRIC[key] === metricType);
        if (!metric || !Number.isInteger(dimensions) || dimensions < 1) {
          throw new VectorStoreError("unknown", `Milvus collection "${native}" is not a RAGStation index (metric ${metricType || "none"}, ${vectorField?.dim ?? "no"} dimensions).`, { storeId: id, index });
        }
        if (String(state.state) !== "LoadStateLoaded") check(await client.loadCollection({ collection_name: native, timeout }));
        return { native, dimensions, metric };
      })();
      prepared.set(native, info);
      info.catch(() => { if (prepared.get(native) === info) prepared.delete(native); });
    }
    return info;
  };

  /**
   * Runs a call within its time budget and translates failures. When Milvus says the collection is not loaded (released
   * or restarted since it was prepared), the index is loaded again and the call retried once.
   */
  const run = <T>(
    index: string | undefined,
    callOptions: VectorStoreCallOptions | undefined,
    operation: (conn: Connection, timeout: number | undefined) => Promise<T>,
  ): Promise<T> =>
    withCallOptions(id, callOptions, async () => {
      const timeout = callOptions?.timeoutMs;
      try {
        const conn = await connection();
        try {
          return await operation(conn, timeout);
        } catch (error) {
          if (index === undefined || !isNotLoaded(error)) throw error;
          prepared.delete(milvusCollectionName(index));
          return await operation(conn, timeout);
        }
      } catch (error) {
        const translated = translate(error, index);
        if (index !== undefined && translated.kind === "not_found") prepared.delete(milvusCollectionName(index));
        throw translated;
      }
    });

  const dimensionMismatch = (index: string, expected: number, got: number) => new VectorStoreError(
    "dimension_mismatch",
    `Index "${index}" holds vectors of ${expected} dimensions, got ${got}.`,
    { storeId: id, index, expectedDimensions: expected, gotDimensions: got },
  );

  const checkBytes = (index: string, chunkId: string, what: string, value: string, max: number) => {
    const bytes = Buffer.byteLength(value, "utf8");
    if (bytes > max) {
      throw new VectorStoreError(
        "invalid_request",
        `Chunk "${chunkId.slice(0, 200)}" has ${bytes} bytes of ${what} (UTF-8); Milvus stores at most ${max} bytes there. Use a smaller chunk size for this collection.`,
        { storeId: id, index },
      );
    }
  };

  const toRow = (index: string, info: IndexInfo, chunk: VectorStoreChunk): Row => {
    if (chunk.vector.length !== info.dimensions) throw dimensionMismatch(index, info.dimensions, chunk.vector.length);
    const metadata = JSON.stringify(chunk.metadata ?? {});
    const sourcePath = typeof chunk.metadata?.sourcePath === "string" ? chunk.metadata.sourcePath : "";
    checkBytes(index, chunk.id, "id", chunk.id, ID_MAX_BYTES);
    checkBytes(index, chunk.id, "text", chunk.text, VARCHAR_MAX_BYTES);
    checkBytes(index, chunk.id, "metadata", metadata, VARCHAR_MAX_BYTES);
    checkBytes(index, chunk.id, "sourcePath", sourcePath, VARCHAR_MAX_BYTES);
    return {
      [FIELD_ID]: chunk.id,
      [FIELD_TEXT]: chunk.text,
      [FIELD_METADATA]: metadata,
      [FIELD_SOURCE_PATH]: sourcePath,
      [FIELD_VECTOR]: chunk.vector,
    };
  };

  const parseMetadata = (raw: unknown): ChunkMetadata => {
    if (typeof raw !== "string" || !raw) return {};
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as ChunkMetadata) : {};
    } catch {
      return {};
    }
  };

  /** One page of rows ordered by id (Milvus returns a limited query in primary key order), after `after`. */
  const queryPage = async (
    { client, sdk }: Connection,
    info: IndexInfo,
    after: string,
    limit: number,
    outputFields: string[],
    timeout: number | undefined,
    where?: { expression: string; values: Record<string, unknown> },
  ): Promise<Row[]> => {
    const result = await client.query({
      collection_name: info.native,
      filter: where ? `(${where.expression}) && ${FIELD_ID} > {rs_after}` : `${FIELD_ID} > {rs_after}`,
      exprValues: { ...where?.values, rs_after: after },
      output_fields: outputFields,
      limit,
      consistency_level: sdk.ConsistencyLevelEnum.Strong,
      timeout,
    });
    check(result.status);
    return result.data as Row[];
  };

  const toDistance = (metric: VectorDistanceMetric, score: number): number => (metric === "l2" ? score : 1 - score);

  return {
    kind: "milvus",
    id,
    limits,

    async ping(callOptions) {
      return run(undefined, callOptions, async ({ client }) => {
        const started = performance.now();
        // The typings omit the status the server sends with the version.
        const result = (await client.getVersion()) as { status?: MilvusStatus; version?: string };
        check(result.status);
        return { latencyMs: Math.round(performance.now() - started), version: result.version };
      });
    },

    async createIndex(spec: CreateIndexSpec, callOptions) {
      await run(spec.name, callOptions, async (conn, timeout) => {
        const { client, sdk } = conn;
        const dimensions = spec.dimensions;
        if (dimensions === undefined || !Number.isInteger(dimensions) || dimensions < 1) {
          throw new VectorStoreError("invalid_request", "Milvus needs the vector length (dimensions) to create an index.", { storeId: id, index: spec.name });
        }
        const native = milvusCollectionName(spec.name);
        if (await exists(conn, native, timeout)) {
          throw new VectorStoreError("already_exists", `Index "${spec.name}" already exists.`, { storeId: id, index: spec.name });
        }
        const { VarChar, FloatVector } = sdk.DataType;
        check(await client.createCollection({
          collection_name: native,
          // Unique per call: Milvus answers a second create with identical parameters with success, a different
          // description makes a concurrent duplicate fail ("duplicate collection") instead.
          description: `RAGStation index ${spec.name} (${randomUUID()})`,
          fields: [
            { name: FIELD_ID, data_type: VarChar, is_primary_key: true, autoID: false, max_length: ID_MAX_BYTES },
            { name: FIELD_TEXT, data_type: VarChar, max_length: VARCHAR_MAX_BYTES },
            { name: FIELD_METADATA, data_type: VarChar, max_length: VARCHAR_MAX_BYTES },
            { name: FIELD_SOURCE_PATH, data_type: VarChar, max_length: VARCHAR_MAX_BYTES },
            { name: FIELD_VECTOR, data_type: FloatVector, dim: dimensions },
          ],
          consistency_level: "Strong",
          enable_dynamic_field: false,
          timeout,
        }));
        try {
          check(await client.createIndex({
            collection_name: native,
            field_name: FIELD_VECTOR,
            index_name: FIELD_VECTOR,
            index_type: "HNSW",
            metric_type: MILVUS_METRIC[spec.metric],
            params: HNSW_PARAMS,
            timeout,
          }));
          check(await client.createIndex({ collection_name: native, field_name: FIELD_SOURCE_PATH, index_name: FIELD_SOURCE_PATH, index_type: "INVERTED", timeout }));
          check(await client.loadCollection({ collection_name: native, timeout }));
        } catch (error) {
          await client.dropCollection({ collection_name: native }).catch(() => undefined);
          throw error;
        }
        prepared.set(native, Promise.resolve({ native, dimensions, metric: spec.metric }));
      });
    },

    async dropIndex(name, callOptions) {
      const native = milvusCollectionName(name);
      prepared.delete(native);
      await run(name, callOptions, async ({ client }, timeout) => {
        const result = await client.dropCollection({ collection_name: native, timeout });
        if (!isNotFoundStatus(result)) check(result);
      });
      prepared.delete(native);
    },

    async hasIndex(name, callOptions) {
      return run(name, callOptions, (conn, timeout) => exists(conn, milvusCollectionName(name), timeout));
    },

    async count(name, callOptions) {
      return run(name, callOptions, async (conn, timeout) => {
        const info = await prepare(conn, name, timeout);
        const result = await conn.client.count({ collection_name: info.native, consistency_level: conn.sdk.ConsistencyLevelEnum.Strong, timeout });
        check(result.status);
        return Number(result.data);
      });
    },

    async upsert(name, chunks, callOptions) {
      await run(name, callOptions, async (conn, timeout) => {
        const info = await prepare(conn, name, timeout);
        // The last write of an id wins, as in every other store (Milvus would keep duplicates of one batch).
        const unique = [...new Map(chunks.map((chunk) => [chunk.id, chunk])).values()];
        if (unique.length === 0) return;
        const data = unique.map((chunk) => toRow(name, info, chunk));
        const result = await conn.client.upsert({ collection_name: info.native, data: data as RowData[], timeout });
        check(result.status);
      });
    },

    async query(name, vector, topK, callOptions): Promise<VectorStoreMatch[]> {
      return run(name, callOptions, async (conn, timeout) => {
        const info = await prepare(conn, name, timeout);
        if (vector.length !== info.dimensions) throw dimensionMismatch(name, info.dimensions, vector.length);
        const limit = Math.min(Math.floor(topK), limits.maxTopK);
        if (!(limit > 0)) return [];
        const result = await conn.client.search({
          collection_name: info.native,
          anns_field: FIELD_VECTOR,
          data: vector,
          limit,
          output_fields: [FIELD_ID, FIELD_TEXT, FIELD_METADATA],
          params: { ef: Math.max(MIN_SEARCH_EF, limit) },
          consistency_level: conn.sdk.ConsistencyLevelEnum.Strong,
          timeout,
        });
        check(result.status);
        const rows = (Array.isArray(result.results[0]) ? result.results[0] : result.results) as Row[];
        return rows
          .map((row) => ({
            id: String(row[FIELD_ID]),
            text: typeof row[FIELD_TEXT] === "string" ? row[FIELD_TEXT] : "",
            metadata: parseMetadata(row[FIELD_METADATA]),
            distance: toDistance(info.metric, Number(row.score)),
          }))
          .sort((a, b) => a.distance - b.distance);
      });
    },

    async *scan(name, scanOptions): AsyncIterable<VectorStoreListedChunk[]> {
      const pageSize = Math.min(Math.max(1, Math.floor(scanOptions?.pageSize ?? limits.maxScanPage)), limits.maxScanPage);
      let after = "";
      for (;;) {
        const rows = await run(name, scanOptions, async (conn, timeout) => {
          const info = await prepare(conn, name, timeout);
          return queryPage(conn, info, after, pageSize, [FIELD_ID, FIELD_METADATA], timeout);
        });
        if (rows.length === 0) return;
        yield rows.map((row) => ({ id: String(row[FIELD_ID]), metadata: parseMetadata(row[FIELD_METADATA]) }));
        if (rows.length < pageSize) return;
        after = String(rows[rows.length - 1][FIELD_ID]);
      }
    },

    async getByIds(name, ids, callOptions) {
      return run(name, callOptions, async (conn, timeout) => {
        const info = await prepare(conn, name, timeout);
        const found = new Map<string, VectorStoreStoredChunk>();
        const unique = [...new Set(ids)];
        for (let start = 0; start < unique.length; start += limits.maxIdsPerGet) {
          const batch = unique.slice(start, start + limits.maxIdsPerGet);
          const result = await conn.client.query({
            collection_name: info.native,
            filter: `${FIELD_ID} in {rs_ids}`,
            exprValues: { rs_ids: batch },
            output_fields: [FIELD_ID, FIELD_TEXT, FIELD_METADATA, FIELD_VECTOR],
            limit: batch.length,
            consistency_level: conn.sdk.ConsistencyLevelEnum.Strong,
            timeout,
          });
          check(result.status);
          for (const row of result.data as Row[]) {
            const vector = row[FIELD_VECTOR];
            found.set(String(row[FIELD_ID]), {
              text: typeof row[FIELD_TEXT] === "string" ? row[FIELD_TEXT] : null,
              vector: Array.isArray(vector) ? vector.map(Number) : null,
              metadata: parseMetadata(row[FIELD_METADATA]),
            });
          }
        }
        return found;
      });
    },

    async deleteWhereEquals(name, field, value, callOptions) {
      return run(name, callOptions, async (conn, timeout) => {
        const info = await prepare(conn, name, timeout);
        if (field !== "sourcePath") {
          throw new VectorStoreError("invalid_request", `The Milvus store deletes by "sourcePath" only, not by "${field}".`, { storeId: id, index: name });
        }
        const ids: string[] = [];
        const metadatas: ChunkMetadata[] = [];
        const where = { expression: `${FIELD_SOURCE_PATH} == {rs_value}`, values: { rs_value: value } };
        for (let after = ""; ;) {
          const rows = await queryPage(conn, info, after, limits.maxScanPage, [FIELD_ID, FIELD_METADATA], timeout, where);
          for (const row of rows) {
            const metadata = parseMetadata(row[FIELD_METADATA]);
            if (metadata[field] !== value) continue; // the column holds "" for chunks without a sourcePath
            ids.push(String(row[FIELD_ID]));
            metadatas.push(metadata);
          }
          if (rows.length < limits.maxScanPage) break;
          after = String(rows[rows.length - 1][FIELD_ID]);
        }
        for (let start = 0; start < ids.length; start += DELETE_BATCH) {
          const result = await conn.client.delete({
            collection_name: info.native,
            filter: `${FIELD_ID} in {rs_ids}`,
            exprValues: { rs_ids: ids.slice(start, start + DELETE_BATCH) },
            consistency_level: "Strong",
            timeout,
          });
          check(result.status);
        }
        return { ids, metadatas };
      });
    },

    async close() {
      const pending = connecting;
      connecting = undefined;
      prepared.clear();
      if (!pending) return;
      const conn = await pending.catch(() => undefined);
      await conn?.client.closeConnection().catch(() => undefined);
    },
  };
}
