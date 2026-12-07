import { connect, type Connection, type Table } from "@lancedb/lancedb";
import { DataType, Field, FixedSizeList, Float32, Schema, Utf8 } from "apache-arrow";
import { VectorStoreError } from "./errors.js";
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
 * LanceDB, embedded: every index is a Lance table in a folder on this machine, no server. Columns: `id`, `text`,
 * `metadata` (the flat metadata as JSON, so numbers and booleans keep their types), `source_path` (a copy of
 * metadata.sourcePath, the field deleteWhereEquals filters on) and `vector` (FixedSizeList<Float32> of a fixed length,
 * so createIndex needs `dimensions`). The metric is kept in the table's schema metadata.
 *
 * - LanceDB's distances are already on Chroma's scale: "l2" is the squared Euclidean distance, "cosine" and "dot" are
 *   1 - similarity (the conformance suite checks it). Searches are exact: no ANN index is built.
 * - LanceDB stores a vector of the wrong length without complaint, so upsert checks every length against the schema.
 * - Each write is a commit; concurrent commits to one table conflict and retry, so writes to one table run one at a
 *   time in this process.
 * - Read consistency interval 0: every read sees the latest commit, also one made by another process (`npm run index`).
 */

const METRIC_KEY = "ragstation.metric";
const DISTANCE_TYPE = { l2: "l2", cosine: "cosine", ip: "dot" } as const satisfies Record<VectorDistanceMetric, string>;
/** Table folders are `<name>.lance`; a readable prefix plus a hash stays far below file name limits. */
const MAX_TABLE_NAME = 128;

export type LanceDbVectorStoreOptions = {
  /** The folder the tables live in (created when missing), e.g. `data/lancedb`. */
  uri: string;
  id?: string;
};

type OpenIndex = { table: Table; metric: VectorDistanceMetric; dimensions: number };

function isMetric(value: unknown): value is VectorDistanceMetric {
  return typeof value === "string" && Object.hasOwn(DISTANCE_TYPE, value);
}

/** A string literal for a LanceDB filter: single quotes are doubled, so a value can never end the literal. */
function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function parseMetadata(raw: unknown): ChunkMetadata {
  return typeof raw === "string" ? (JSON.parse(raw) as ChunkMetadata) : {};
}

function tableSchema(metric: VectorDistanceMetric, dimensions: number): Schema {
  return new Schema(
    [
      new Field("id", new Utf8(), false),
      new Field("text", new Utf8(), false),
      new Field("metadata", new Utf8(), false),
      new Field("source_path", new Utf8(), true),
      new Field("vector", new FixedSizeList(dimensions, new Field("item", new Float32(), true)), false),
    ],
    new Map([[METRIC_KEY, metric]]),
  );
}

function isTableNotFound(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Table '[^']*' was not found|Dataset at path .* was not found/i.test(message);
}

export function createLanceDbVectorStore(options: LanceDbVectorStoreOptions): VectorStore {
  const id = options.id ?? "lancedb";
  const uri = options.uri;
  let connection: Promise<Connection> | undefined;
  /** The tail of each table's write queue (never rejects). */
  const writeTails = new Map<string, Promise<void>>();

  const database = (): Promise<Connection> => {
    connection ??= connect(uri, { readConsistencyInterval: 0 }).catch((error: unknown) => {
      connection = undefined;
      throw error;
    });
    return connection;
  };
  const tableName = (name: string) => nativeIndexName(name, "snake", MAX_TABLE_NAME);

  const toVectorStoreError = (error: unknown, index?: string): VectorStoreError => {
    if (error instanceof VectorStoreError) return error;
    const message = error instanceof Error ? error.message : String(error);
    const details = { storeId: id, index, cause: error };
    if (isTableNotFound(error)) return new VectorStoreError("not_found", `Index "${index}" does not exist.`, details);
    if (/already exists/i.test(message)) return new VectorStoreError("already_exists", `Index "${index}" already exists.`, details);
    if (/query vector dimension/i.test(message)) {
      return new VectorStoreError("dimension_mismatch", `The query vector's length does not match index "${index}".`, details);
    }
    // LanceDB messages carry a chain of "Caused by" lines with Rust source paths; the first part says what happened.
    const summary = message.split(/\s+Caused by:|\n/)[0].trim();
    if (/permission denied|read-only file system|no space left/i.test(message)) {
      return new VectorStoreError("unreachable", `LanceDB cannot use its folder: ${summary}`, details);
    }
    if (/NaN or null values|Invalid user input|sql parser/i.test(message)) {
      return new VectorStoreError("invalid_request", `LanceDB rejected the request: ${summary}`, details);
    }
    return new VectorStoreError("unknown", `LanceDB: ${summary}`, details);
  };

  /** Runs `operation` after the writes queued before it on the same table, whatever their outcome. */
  const serialized = <T>(key: string, operation: () => Promise<T>): Promise<T> => {
    const result = (writeTails.get(key) ?? Promise.resolve()).then(operation);
    const tail = result.then(() => undefined, () => undefined);
    writeTails.set(key, tail);
    void tail.then(() => {
      if (writeTails.get(key) === tail) writeTails.delete(key);
    });
    return result;
  };

  /** One contract call: time budget and abort signal, typed errors, and for writes the table's queue. */
  const call = <T>(
    name: string,
    callOptions: VectorStoreCallOptions | undefined,
    operation: () => Promise<T>,
    write = false,
  ): Promise<T> =>
    withCallOptions(id, callOptions, (signal) => {
      const run = async () => {
        // A write that waited in the queue past its budget or its caller's cancel never starts.
        if (signal.aborted) throw new VectorStoreError("aborted", "The request was cancelled.", { storeId: id, index: name });
        try {
          return await operation();
        } catch (error) {
          throw toVectorStoreError(error, name);
        }
      };
      return write ? serialized(tableName(name), run) : run();
    });

  const openIndex = async (name: string): Promise<OpenIndex> => {
    const table = await (await database()).openTable(tableName(name));
    try {
      const schema = await table.schema();
      const metric = schema.metadata.get(METRIC_KEY);
      const vectorType = schema.fields.find((field) => field.name === "vector")?.type;
      const dimensions = vectorType && DataType.isFixedSizeList(vectorType) ? vectorType.listSize : undefined;
      if (!isMetric(metric) || !dimensions) {
        throw new VectorStoreError("invalid_request", `Table "${tableName(name)}" is not a RAGStation index.`, { storeId: id, index: name });
      }
      return { table, metric, dimensions };
    } catch (error) {
      table.close();
      throw error;
    }
  };

  const withIndex = async <T>(name: string, operation: (index: OpenIndex) => Promise<T>): Promise<T> => {
    const index = await openIndex(name);
    try {
      return await operation(index);
    } finally {
      index.table.close();
    }
  };

  const checkDimensions = (index: OpenIndex, name: string, length: number) => {
    if (length !== index.dimensions) {
      throw new VectorStoreError(
        "dimension_mismatch",
        `Index "${name}" holds vectors of ${index.dimensions} dimensions, got ${length}.`,
        { storeId: id, index: name, expectedDimensions: index.dimensions, gotDimensions: length },
      );
    }
  };

  const limits = { maxWriteBatch: 1000, maxIdsPerGet: 1000, maxScanPage: 1000, maxTopK: 1000 };

  return {
    kind: "lancedb",
    id,
    limits,

    async ping(callOptions?: VectorStoreCallOptions) {
      const started = performance.now();
      return withCallOptions(id, callOptions, async () => {
        try {
          await (await database()).tableNames({ limit: 1 });
        } catch (error) {
          const summary = (error instanceof Error ? error.message : String(error)).split(/\s+Caused by:|\n/)[0];
          throw new VectorStoreError("unreachable", `LanceDB cannot open its folder: ${summary}`, { storeId: id, cause: error });
        }
        return { latencyMs: performance.now() - started };
      });
    },

    async createIndex(spec: CreateIndexSpec, callOptions?: VectorStoreCallOptions) {
      const dimensions = spec.dimensions;
      if (dimensions === undefined || !Number.isInteger(dimensions) || dimensions <= 0) {
        throw new VectorStoreError("invalid_request", "LanceDB needs the vector length (dimensions) to create an index.", {
          storeId: id,
          index: spec.name,
        });
      }
      await call(spec.name, callOptions, async () => {
        const table = await (await database()).createEmptyTable(tableName(spec.name), tableSchema(spec.metric, dimensions), { mode: "create" });
        table.close();
      }, true);
    },

    async dropIndex(name: string, callOptions?: VectorStoreCallOptions) {
      await call(name, callOptions, async () => {
        try {
          await (await database()).dropTable(tableName(name));
        } catch (error) {
          if (!isTableNotFound(error)) throw error;
        }
      }, true);
    },

    async hasIndex(name: string, callOptions?: VectorStoreCallOptions) {
      return call(name, callOptions, async () => {
        try {
          (await (await database()).openTable(tableName(name))).close();
          return true;
        } catch (error) {
          if (isTableNotFound(error)) return false;
          throw error;
        }
      });
    },

    async count(name: string, callOptions?: VectorStoreCallOptions) {
      return call(name, callOptions, () => withIndex(name, ({ table }) => table.countRows()));
    },

    async upsert(name: string, chunks: VectorStoreChunk[], callOptions?: VectorStoreCallOptions) {
      await call(name, callOptions, () =>
        withIndex(name, async (index) => {
          for (const chunk of chunks) checkDimensions(index, name, chunk.vector.length);
          // A batch that repeats an id keeps its last chunk (mergeInsert would insert both).
          const latest = new Map(chunks.map((chunk) => [chunk.id, chunk]));
          if (latest.size === 0) return;
          const rows = [...latest.values()].map((chunk) => ({
            id: chunk.id,
            text: chunk.text,
            metadata: JSON.stringify(chunk.metadata),
            source_path: typeof chunk.metadata.sourcePath === "string" ? chunk.metadata.sourcePath : null,
            vector: chunk.vector,
          }));
          await index.table.mergeInsert("id").whenMatchedUpdateAll().whenNotMatchedInsertAll().execute(rows);
        }), true);
    },

    /**
     * Every upsert is a commit that adds a fragment file and a table version, and a search opens every fragment. After
     * a build's last write the fragments are merged into few, and the versions before that (which nothing reads: the
     * index is not active yet) are removed, so the table does not stay on disk twice. The cutoff lies after the
     * merge's own commit: with "now" the version just before the merge survives (same millisecond as the last write)
     * and keeps every old fragment file. LanceDB always keeps the latest version.
     */
    async finalize(name: string, callOptions?: VectorStoreCallOptions) {
      await call(name, callOptions, () =>
        withIndex(name, async ({ table }) => {
          await table.optimize({ cleanupOlderThan: new Date(Date.now() + 60_000) });
        }), true);
    },

    async query(name: string, vector: number[], topK: number, callOptions?: VectorStoreCallOptions): Promise<VectorStoreMatch[]> {
      return call(name, callOptions, () =>
        withIndex(name, async (index) => {
          checkDimensions(index, name, vector.length);
          if (topK <= 0) return [];
          const rows: Array<Record<string, unknown>> = await index.table
            .vectorSearch(vector)
            .column("vector")
            .distanceType(DISTANCE_TYPE[index.metric])
            .select(["id", "text", "metadata", "_distance"])
            .limit(topK)
            .toArray();
          return rows.map((row) => ({
            id: String(row.id),
            text: String(row.text),
            metadata: parseMetadata(row.metadata),
            distance: Number(row._distance),
          }));
        }));
    },

    async *scan(name: string, scanOptions?: VectorStoreCallOptions & { pageSize?: number }): AsyncIterable<VectorStoreListedChunk[]> {
      const pageSize = Math.min(Math.max(1, scanOptions?.pageSize ?? limits.maxScanPage), limits.maxScanPage);
      const index = await call(name, scanOptions, () => openIndex(name));
      try {
        let page: VectorStoreListedChunk[] = [];
        // One query stream reads one table version, so a scan never lists a chunk twice; no offsets involved.
        const batches = index.table.query().select(["id", "metadata"]);
        try {
          for await (const batch of batches) {
            const ids = batch.getChild("id");
            const metadatas = batch.getChild("metadata");
            for (let row = 0; row < batch.numRows; row++) {
              page.push({ id: String(ids?.get(row)), metadata: parseMetadata(metadatas?.get(row)) });
              if (page.length === pageSize) {
                yield page;
                page = [];
              }
            }
            if (scanOptions?.signal?.aborted) throw new VectorStoreError("aborted", "The request was cancelled.", { storeId: id, index: name });
          }
        } catch (error) {
          throw toVectorStoreError(error, name);
        }
        if (page.length > 0) yield page;
      } finally {
        index.table.close();
      }
    },

    async getByIds(name: string, ids: string[], callOptions?: VectorStoreCallOptions) {
      return call(name, callOptions, () =>
        withIndex(name, async ({ table }) => {
          const found = new Map<string, VectorStoreStoredChunk>();
          const unique = [...new Set(ids)];
          if (unique.length === 0) return found;
          const rows: Array<Record<string, unknown>> = await table
            .query()
            .where(`id IN (${unique.map(sqlString).join(", ")})`)
            .select(["id", "text", "metadata", "vector"])
            .limit(unique.length)
            .toArray();
          for (const row of rows) {
            const vector = row.vector as { toArray(): ArrayLike<number> } | null;
            found.set(String(row.id), {
              text: typeof row.text === "string" ? row.text : null,
              vector: vector ? Array.from(vector.toArray()) : null,
              metadata: parseMetadata(row.metadata),
            });
          }
          return found;
        }));
    },

    async deleteWhereEquals(name: string, field: string, value: string, callOptions?: VectorStoreCallOptions) {
      if (field !== "sourcePath") {
        throw new VectorStoreError("invalid_request", `LanceDB indexes can only delete by sourcePath, not by "${field}".`, {
          storeId: id,
          index: name,
        });
      }
      return call(name, callOptions, () =>
        withIndex(name, async ({ table }) => {
          const filter = `source_path = ${sqlString(value)}`;
          const rows: Array<Record<string, unknown>> = await table.query().where(filter).select(["id", "metadata"]).toArray();
          if (rows.length > 0) await table.delete(filter);
          return { ids: rows.map((row) => String(row.id)), metadatas: rows.map((row) => parseMetadata(row.metadata)) };
        }), true);
    },

    async close() {
      await Promise.allSettled([...writeTails.values()]);
      const pending = connection;
      connection = undefined;
      const db = await pending?.catch(() => undefined);
      db?.close();
    },
  };
}
