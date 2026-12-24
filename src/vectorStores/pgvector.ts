import { createHash, randomUUID } from "node:crypto";
import { Document } from "@langchain/core/documents";
import type { EmbeddingsInterface } from "@langchain/core/embeddings";
import type { VectorStore } from "@langchain/core/vectorstores";
import { PGVectorStore, type DistanceStrategy } from "@langchain/pgvector";
import pg from "pg";
import type { DistanceMetric, ResolvedConfig } from "../config.js";
import type { NormalizedMetadataFilter } from "../metadataFilter.js";
import { withTimeoutAndAbort } from "../observability/timeout.js";
import { toSearchedMetadata, toStoredMetadata } from "./storedMetadata.js";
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
 * The pgvector (PostgreSQL) adapter. Writing and similarity search go through LangChain's `PGVectorStore`
 * (`@langchain/pgvector`); `pg`, the client that package is built on, is used only for what that class does not
 * offer (creating and dropping a collection's table, counts, reads by id or by metadata, stored vectors, the
 * heartbeat), and only in this file.
 *
 * One table per physical collection, in the first schema of the connection's search_path (another schema: add
 * `?options=-c%20search_path%3Dmyschema` to RAG_PGVECTOR_URL): `id` (the chunk id, text, primary key), `text`,
 * `metadata` (jsonb, so numbers and booleans keep their types) and `embedding` (`vector`). The columns are the
 * ones `PGVectorStore` uses by default. The table's comment records the physical collection's name and distance
 * metric; the vector's dimension is the column's own type (`vector(n)`), fixed at the first write (see
 * `fixDimensions`), because `createCollection` is not told it.
 *
 * Scores: pgvector's `<->` is the Euclidean distance (squared here), `<=>` is already 1 − cos, and `<#>` is the
 * negative inner product (1 + it here), so every distance leaving this file is on the `canonicalDistance` scale.
 *
 * Errors: every call converts PostgreSQL's and node-postgres's errors with `toStoreError` before they leave this
 * file (SQLSTATE codes first; message text only for the errors `PGVectorStore.addVectors` re-wraps without a code).
 *
 * node-postgres cannot cancel a running statement from a timeout: a call that times out or is aborted stops waiting,
 * and the statement finishes on the server.
 */

/** PostgreSQL's limit for an identifier (NAMEDATALEN − 1). */
const MAX_IDENTIFIER_LENGTH = 63;
/** pgvector's HNSW index covers `vector` columns of at most this many dimensions; above it a search is an exact scan. */
const HNSW_MAX_DIMENSIONS = 2000;
/**
 * `hnsw.ef_search` of every connection. An HNSW scan returns at most this many rows (pgvector's default is 40), and a
 * search over-fetches up to 150 passages (`overFetchCount` in src/rag.ts), so the default would cut it short.
 */
const HNSW_EF_SEARCH = 200;
/** Rows read per query while listing an index. */
const INDEX_READ_PAGE_SIZE = 1000;
/** How long opening a connection may take before the database counts as unreachable. */
const CONNECTION_TIMEOUT_MS = 10_000;

const METRICS: Record<DistanceMetric, {
  strategy: DistanceStrategy;
  operator: string;
  opclass: string;
  /** pgvector's raw value of `operator` → the `canonicalDistance` scale. */
  toDistance: (raw: number) => number;
}> = {
  l2: { strategy: "euclidean", operator: "<->", opclass: "vector_l2_ops", toDistance: (raw) => raw * raw },
  cosine: { strategy: "cosine", operator: "<=>", opclass: "vector_cosine_ops", toDistance: (raw) => raw },
  ip: { strategy: "innerProduct", operator: "<#>", opclass: "vector_ip_ops", toDistance: (raw) => 1 + raw },
};

/**
 * The table of a physical collection. Physical collection names follow Chroma's rules (up to 512 characters, with
 * `.` and `-`); a PostgreSQL identifier has at most 63, so the name is mapped: `rs_`, the name in lower case with
 * every other character as `_`, cut to fit, and 12 hex digits of its SHA-256, so two names never share a table.
 * The result needs no quoting, which `PGVectorStore` relies on (it writes the table name into its SQL as it is).
 */
export function pgvectorTableName(name: string): string {
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 12);
  const readable = name.toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, MAX_IDENTIFIER_LENGTH - "rs_".length - 1 - hash.length);
  return `rs_${readable}_${hash}`;
}

/** What the table's comment records about the physical collection it holds. */
type TableComment = { ragstation: 1; name: string; metric: DistanceMetric };

/** A table as this file knows it: its name, its metric and, once the first write fixed it, its dimension. */
type TableInfo = { table: string; metric: DistanceMetric; dimensions: number | null };

function parseComment(comment: string | null): TableComment | null {
  try {
    const parsed = JSON.parse(comment ?? "") as Partial<TableComment>;
    return parsed.ragstation === 1 && typeof parsed.name === "string"
      && (parsed.metric === "l2" || parsed.metric === "cosine" || parsed.metric === "ip")
      ? (parsed as TableComment)
      : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Network error codes of Node (and so of node-postgres) for a server that is not there. */
const UNREACHABLE_NODE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
  "EPIPE",
]);

/**
 * A connection failure: Node's network codes, SQLSTATE class 08 (connection exception) and 57P01–57P03 (the
 * server is shutting down or starting), node-postgres's own messages for a dropped connection or an expired
 * `connectionTimeoutMillis`, and the same words inside the plain error `PGVectorStore.addVectors` re-throws
 * ("Error inserting: connect ECONNREFUSED …", without the code).
 */
function isConnectionError(error: unknown): boolean {
  const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
  if (UNREACHABLE_NODE_CODES.has(code) || code.startsWith("08") || ["57P01", "57P02", "57P03"].includes(code)) return true;
  return /Connection terminated|timeout expired|\b(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)\b/.test(errorText(error));
}

/** pgvector's refusals of a vector of another dimension: "expected 3 dimensions, not 2" / "different vector dimensions 3 and 2". */
const PG_DIMENSION_MISMATCH = [/expected (\d+) dimensions, not (\d+)/i, /different vector dimensions (\d+) and (\d+)/i];

function toConnectionError(error: unknown): unknown {
  return isConnectionError(error) ? new VectorStoreUnreachableError(errorText(error), { cause: error }) : error;
}

/**
 * A PostgreSQL error becomes the store-independent error of types.ts when this file recognises it, and stays as it
 * is when it does not (an authentication failure, a missing privilege, a timeout of the caller's deadline).
 */
function toStoreError(error: unknown, collectionName: string): unknown {
  if (error instanceof CollectionNotFoundError || error instanceof EmbeddingDimensionMismatchError || error instanceof VectorStoreUnreachableError) {
    return error;
  }
  const unreachable = toConnectionError(error);
  if (unreachable !== error) return unreachable;
  const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
  // 42P01 undefined_table; the text for the re-wrapped insert error, which has lost the code.
  if (code === "42P01" || /relation "[^"]+" does not exist/.test(errorText(error))) return new CollectionNotFoundError(collectionName);
  for (const pattern of PG_DIMENSION_MISMATCH) {
    const match = pattern.exec(errorText(error));
    if (match) return new EmbeddingDimensionMismatchError(Number(match[1]), Number(match[2]));
  }
  return error;
}

type CallOptions = { timeoutMs?: number; label?: string; abortSignal?: AbortSignal };

/** One database call, with the caller's deadline when it has one, and its error converted before it leaves this file. */
async function pgCall<T>(collectionName: string, run: () => Promise<T>, options: CallOptions = {}): Promise<T> {
  try {
    const promise = run();
    return options.timeoutMs === undefined
      ? await promise
      : await withTimeoutAndAbort({
        promise,
        timeoutMs: options.timeoutMs,
        label: options.label ?? `pgvector ${collectionName}`,
        abortSignal: options.abortSignal,
      });
  } catch (error) {
    throw toStoreError(error, collectionName);
  }
}

/**
 * The connection string with `hnsw.ef_search` set for every connection it opens (see HNSW_EF_SEARCH), added to the
 * `options` the operator's own string may already carry (a search_path, for example).
 */
export function withEfSearch(connectionString: string): string {
  const url = new URL(connectionString);
  const existing = url.searchParams.get("options");
  url.searchParams.set("options", `${existing ? `${existing} ` : ""}-c hnsw.ef_search=${HNSW_EF_SEARCH}`);
  return url.toString();
}

function vectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

/**
 * The filter the pgvector store searches with: the files it is limited to, and the metadata conditions its chunks
 * must satisfy. Both optional; neither present is no filter at all.
 */
export type PgvectorSearchFilter = {
  sourcePath?: { in: string[] };
  metadata?: NormalizedMetadataFilter;
};

/**
 * The WHERE clauses of a pgvector search filter and the parameters they bind, for the metadata column's name.
 *
 * RAGStation's own builder, not LangChain's `buildFilterClauses`, for two reasons this database's contract cannot
 * live with (`src/metadataFilter.ts`: "values … compare as what they are"; a condition a chunk cannot satisfy
 * matches nothing rather than failing):
 *
 * - LangChain compares `metadata ->> key`, the value's **text**, so the number `2022` would equal the text
 *   `"2022"`. The table's `metadata` is jsonb precisely so the types survive; the clauses below compare the JSON
 *   values (`metadata -> key`), where a number never equals its text.
 * - LangChain casts the extracted text to `::numeric` for a range bound without checking it, so one chunk holding
 *   a non-numeric string under the key (`{"year": "n/a"}`) makes PostgreSQL raise `invalid input syntax for type
 *   numeric` and fails the whole search. Below, a bound is applied only where the stored value is a JSON number.
 *
 * Every key and every value is a bound parameter: they come from a request.
 */
export function pgvectorSearchFilterClauses(
  column: string,
  filter: PgvectorSearchFilter,
  paramOffset = 0,
): { whereClauses: string[]; parameters: unknown[]; paramCount: number } {
  for (const key of Object.keys(filter)) {
    if (key !== "sourcePath" && key !== "metadata") {
      // The store installs this over the one LangChain calls for every search *and* for `delete({ filter })`; an
      // unknown shape must be an error, or its clauses would be empty and the delete would take the whole table.
      throw new Error(`RAGStation's pgvector search filter holds "sourcePath" and "metadata" only; got "${key}".`);
    }
  }
  const whereClauses: string[] = [];
  const parameters: unknown[] = [];
  let paramCount = paramOffset;
  const bind = (value: unknown): string => {
    paramCount += 1;
    parameters.push(value);
    return `$${paramCount}`;
  };
  if (filter.sourcePath !== undefined) {
    // The same SQL LangChain's builder writes for `{ sourcePath: { in: [...] } }`, so the table's
    // `(metadata ->> 'sourcePath')` index keeps serving a search within given documents.
    const key = bind("sourcePath");
    const values = filter.sourcePath.in.map((path) => bind(path));
    whereClauses.push(`${column} ->> ${key} IN (${values.join(", ")})`);
  }
  for (const [key, condition] of Object.entries(filter.metadata ?? {})) {
    const keyPlaceholder = bind(key);
    const value = `${column} -> ${keyPlaceholder}`;
    const text = `${column} ->> ${keyPlaceholder}`;
    switch (condition.op) {
      case "eq":
        whereClauses.push(`${value} = ${bind(JSON.stringify(condition.value))}::jsonb`);
        break;
      case "ne":
        // `IS DISTINCT FROM` reads SQL NULL (a chunk that does not carry the key) as different from every value,
        // which is exactly the absent-or-different rule of `ne` (`src/metadataFilter.ts`) in one operator.
        whereClauses.push(`${value} IS DISTINCT FROM ${bind(JSON.stringify(condition.value))}::jsonb`);
        break;
      case "in":
        whereClauses.push(`${value} = ANY(ARRAY[${condition.values.map((item) => `${bind(JSON.stringify(item))}::jsonb`).join(", ")}]::jsonb[])`);
        break;
      case "nin":
        // No `IS DISTINCT FROM ALL` exists, so the absent half is written out: the extraction is SQL NULL when
        // the chunk does not carry the key, and `NOT (NULL = ANY …)` would stay NULL and exclude it wrongly.
        whereClauses.push(`((${value} IS NULL) OR NOT (${value} = ANY(ARRAY[${condition.values.map((item) => `${bind(JSON.stringify(item))}::jsonb`).join(", ")}]::jsonb[])))`);
        break;
      case "range": {
        for (const [operator, sqlOperator] of [["gt", ">"], ["gte", ">="], ["lt", "<"], ["lte", "<="]] as const) {
          const bound = condition[operator];
          if (bound === undefined) continue;
          // A CASE, not a second condition of the WHERE: PostgreSQL may evaluate a WHERE's conditions in any order,
          // so the type check has to guard the cast itself. What is not a JSON number reads as NULL, and a NULL
          // comparison excludes the row — a chunk whose field is text never matches a numeric range.
          whereClauses.push(`(CASE WHEN jsonb_typeof(${value}) = 'number' THEN (${text})::numeric END) ${sqlOperator} ${bind(bound)}`);
        }
        break;
      }
    }
  }
  return { whereClauses, parameters, paramCount };
}

/** The state one adapter shares with the stores it builds: the pool and what it knows about each table. */
type PgvectorState = {
  pool: pg.Pool;
  describe(name: string): Promise<TableInfo>;
  fixDimensions(name: string, dimensions: number): Promise<TableInfo>;
  forget(name: string): void;
};

/**
 * RAGStation's pgvector `VectorStore`: LangChain's `PGVectorStore`, which does the writing and the searching, with
 * what RAGStation's contract adds around it:
 *
 * - The table is only opened, never created (`skipInitializationCheck`): `createCollection` is the one place that
 *   makes a physical collection, with its metric. A search or a write of a table that is gone reports
 *   `CollectionNotFoundError`, and the metric of the table chooses `distanceStrategy` before each search.
 * - A write checks the vector's dimension first (and fixes it on the table's first write), so a wrong one is the
 *   typed `EmbeddingDimensionMismatchError` with both numbers; metadata is stored flat as the Chroma adapter stores
 *   it, and a search gives it back the same way.
 * - Distances are converted to the `canonicalDistance` scale.
 * - The search filter is rendered by `pgvectorSearchFilterClauses`, not by LangChain's builder, so a metadata value
 *   compares as the type it is and a numeric range never casts a chunk's text (the reasons are there).
 * - `delete({ ids })` compares the ids as text: the inherited one casts them to `uuid`, and RAGStation's chunk ids
 *   (`documentId:chunkIndex`) are not uuids. `delete({ filter })` is the inherited one, over the same clauses.
 */
export class RagstationPgVectorStore extends PGVectorStore {
  private readonly physicalName: string;
  private readonly state: PgvectorState;

  constructor(embeddings: EmbeddingsInterface, args: { collectionName: string; state: PgvectorState }) {
    super(embeddings, {
      pool: args.state.pool,
      tableName: pgvectorTableName(args.collectionName),
      skipInitializationCheck: true,
    });
    this.physicalName = args.collectionName;
    this.state = args.state;
    // The store's search calls `this.buildFilterClauses(filter, offset)` for its WHERE. It is a public method at
    // runtime but declared `private` in @langchain/pgvector's type file, so overriding it is TS2415; the
    // replacement is put on the instance instead.
    (this as unknown as { buildFilterClauses(filter: PgvectorSearchFilter, paramOffset?: number): unknown }).buildFilterClauses =
      (filter: PgvectorSearchFilter, paramOffset = 0) => pgvectorSearchFilterClauses(this.metadataColumnName, filter, paramOffset);
  }

  /** Resolves with nothing, as the inherited method does (its type says so). */
  async addVectors(vectors: number[][], documents: Document[], options?: { ids?: string[] }): Promise<void> {
    if (vectors.length === 0) return;
    if (vectors.length !== documents.length) throw new Error("Vectors and documents must have the same length");
    const name = this.physicalName;
    let info = await pgCall(name, () => this.state.describe(name));
    if (info.dimensions === null) info = await pgCall(name, () => this.state.fixDimensions(name, vectors[0]!.length));
    for (const vector of vectors) {
      if (vector.length !== info.dimensions) throw new EmbeddingDimensionMismatchError(info.dimensions!, vector.length);
    }
    // Indexing always passes explicit ids (`documentId:chunkIndex`); the generated ones are for callers that pass none.
    const ids = options?.ids ?? vectors.map(() => randomUUID());
    const stored = documents.map((document) => new Document({
      pageContent: document.pageContent,
      metadata: toStoredMetadata(document.metadata, { stripNul: true }),
    }));
    await pgCall(name, () => super.addVectors(vectors, stored, { ids }));
  }

  async similaritySearchVectorWithScore(query: number[], k: number, filter?: Record<string, unknown>): Promise<[Document, number][]> {
    const name = this.physicalName;
    const info = await pgCall(name, () => this.state.describe(name));
    if (info.dimensions !== null && query.length !== info.dimensions) {
      throw new EmbeddingDimensionMismatchError(info.dimensions, query.length);
    }
    const metric = METRICS[info.metric];
    this.distanceStrategy = metric.strategy;
    const results = await pgCall(name, () => super.similaritySearchVectorWithScore(query, k, filter as never));
    return results.map(([document, raw]) => [
      new Document({ id: document.id, pageContent: document.pageContent, metadata: toSearchedMetadata(document.metadata) }),
      metric.toDistance(Number(raw)),
    ]);
  }

  async delete(params: { ids?: string[]; filter?: Record<string, unknown> }): Promise<void> {
    const name = this.physicalName;
    if (Array.isArray(params.ids)) {
      const table = pgvectorTableName(name);
      await pgCall(name, () => this.state.pool.query(`DELETE FROM ${table} WHERE id = ANY($1::text[])`, [params.ids]));
      return;
    }
    await pgCall(name, () => super.delete(params as never));
  }
}

/**
 * The pgvector `VectorStoreAdapter`. One `pg.Pool` per adapter, shared by the stores it builds; `close()` ends it
 * (the server's shutdown calls it).
 */
export function createPgvectorVectorStoreAdapter(runtimeConfig: ResolvedConfig): VectorStoreAdapter {
  if (!runtimeConfig.pgvectorUrl) throw new Error("The pgvector store needs RAG_PGVECTOR_URL.");
  const pool = new pg.Pool({
    connectionString: withEfSearch(runtimeConfig.pgvectorUrl),
    max: 10,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    idleTimeoutMillis: 30_000,
  });
  // An idle connection that breaks (a database restart) emits "error" on the pool; unhandled, that would end the
  // process. The pool has already dropped it, and the next call opens a new one.
  pool.on("error", () => undefined);

  const infos = new Map<string, TableInfo>();
  const fixing = new Map<string, Promise<TableInfo>>();
  let extensionReady: Promise<void> | null = null;
  let closed = false;

  function ensureExtension(): Promise<void> {
    extensionReady ??= (async () => {
      const installed = await pool.query("SELECT 1 FROM pg_extension WHERE extname = 'vector'");
      if (installed.rowCount) return;
      try {
        await pool.query("CREATE EXTENSION IF NOT EXISTS vector");
      } catch (error) {
        // Another session created it at the same moment.
        if (isRecord(error) && error.code === "23505") return;
        throw error;
      }
    })().catch((error: unknown) => {
      extensionReady = null;
      throw error;
    });
    return extensionReady;
  }

  /** The table, metric and dimension of a physical collection; `CollectionNotFoundError` when it has no table. */
  async function describe(name: string): Promise<TableInfo> {
    const cached = infos.get(name);
    if (cached?.dimensions != null) return cached;
    const table = pgvectorTableName(name);
    const { rows } = await pool.query<{ found: boolean; comment: string | null; typmod: number | null }>(
      `SELECT to_regclass($1) IS NOT NULL AS found,
              obj_description(to_regclass($1), 'pg_class') AS comment,
              (SELECT atttypmod FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = 'embedding' AND NOT attisdropped) AS typmod`,
      [table],
    );
    const row = rows[0];
    if (!row?.found) {
      infos.delete(name);
      throw new CollectionNotFoundError(name);
    }
    const comment = parseComment(row.comment);
    if (!comment || comment.name !== name) {
      throw new Error(`The table ${table} exists but does not hold the physical collection ${name}.`);
    }
    const info: TableInfo = { table, metric: comment.metric, dimensions: row.typmod !== null && row.typmod > 0 ? row.typmod : null };
    infos.set(name, info);
    return info;
  }

  /**
   * Fixes the dimension of a table at its first write: the column becomes `vector(n)` and, up to 2000 dimensions,
   * gets its HNSW index for the table's metric. Index jobs write slices at once, so the change runs under a table
   * lock and checks again inside it; a second writer waits and finds the dimension fixed.
   */
  function fixDimensions(name: string, dimensions: number): Promise<TableInfo> {
    const running = fixing.get(name);
    if (running) return running;
    const work = (async () => {
      const info = await describe(name);
      if (info.dimensions !== null) return info;
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`LOCK TABLE ${info.table} IN ACCESS EXCLUSIVE MODE`);
        const { rows } = await client.query<{ typmod: number }>(
          "SELECT atttypmod AS typmod FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = 'embedding'",
          [info.table],
        );
        const current = rows[0]?.typmod ?? -1;
        if (current <= 0) {
          await client.query(`ALTER TABLE ${info.table} ALTER COLUMN embedding TYPE vector(${dimensions})`);
          if (dimensions <= HNSW_MAX_DIMENSIONS) {
            await client.query(`CREATE INDEX ON ${info.table} USING hnsw (embedding ${METRICS[info.metric].opclass})`);
          }
        }
        await client.query("COMMIT");
        client.release();
        const fixed: TableInfo = { ...info, dimensions: current > 0 ? current : dimensions };
        infos.set(name, fixed);
        return fixed;
      } catch (error) {
        const rollbackError = await client.query("ROLLBACK").then(() => undefined, (failure: unknown) => failure as Error);
        client.release(rollbackError);
        throw error;
      }
    })().finally(() => fixing.delete(name));
    fixing.set(name, work);
    return work;
  }

  const state: PgvectorState = {
    pool,
    describe,
    fixDimensions,
    forget: (name) => infos.delete(name),
  };

  /** The table of a collection that must exist, with the query vector checked against its dimension. */
  async function describeForQuery(name: string, queryVector: number[]): Promise<TableInfo> {
    const info = await describe(name);
    if (info.dimensions !== null && queryVector.length !== info.dimensions) {
      throw new EmbeddingDimensionMismatchError(info.dimensions, queryVector.length);
    }
    return info;
  }

  return {
    type: "pgvector",

    async createCollection(input) {
      // The collection's own database configuration (Chroma's `{ hnsw: { space } }`) names nothing pgvector needs
      // beyond the metric, which comes as distanceMetric.
      const table = pgvectorTableName(input.name);
      const comment: TableComment = { ragstation: 1, name: input.name, metric: input.distanceMetric };
      await pgCall(input.name, async () => {
        await ensureExtension();
        // One simple-protocol query runs as one transaction: a failure leaves no half-made table.
        await pool.query([
          `CREATE TABLE ${table} (id text COLLATE "C" PRIMARY KEY, text text, metadata jsonb, embedding vector)`,
          `COMMENT ON TABLE ${table} IS ${pg.escapeLiteral(JSON.stringify(comment))}`,
          `CREATE INDEX ON ${table} ((metadata ->> 'sourcePath'))`,
          `CREATE INDEX ON ${table} ((metadata ->> 'chunkIndex'))`,
        ].join(";\n"));
      });
      infos.set(input.name, { table, metric: input.distanceMetric, dimensions: null });
    },

    async assertReadable(input) {
      const table = pgvectorTableName(input.name);
      const { rows } = await pgCall(
        input.name,
        () => pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`),
        { timeoutMs: input.timeoutMs ?? runtimeConfig.readyTimeoutMs, label: `pgvector count ${input.name}`, abortSignal: input.abortSignal },
      );
      return { count: Number(rows[0]?.n ?? 0) };
    },

    async deleteCollection(input) {
      infos.delete(input.name);
      // Its own deadline: a caller of this call has none to pass (the retired-index sweep).
      await pgCall(
        input.name,
        () => pool.query(`DROP TABLE IF EXISTS ${pgvectorTableName(input.name)}`),
        { timeoutMs: runtimeConfig.readyTimeoutMs, label: `pgvector drop ${input.name}` },
      );
    },

    async heartbeat(input) {
      try {
        await withTimeoutAndAbort({
          promise: pool.query("SELECT 1"),
          timeoutMs: input?.timeoutMs ?? runtimeConfig.readyTimeoutMs,
          label: "pgvector heartbeat",
        });
      } catch (error) {
        throw toConnectionError(error);
      }
    },

    async distancesByIds(input) {
      if (input.ids.length === 0) return [];
      const name = input.collectionName;
      const options = {
        timeoutMs: input.timeoutMs ?? runtimeConfig.ragTimeoutMs,
        label: `pgvector chunks by id in ${name}`,
        abortSignal: input.signal,
      };
      return pgCall(name, async () => {
        const info = await describeForQuery(name, input.queryVector);
        const { operator, toDistance } = METRICS[info.metric];
        const { rows } = await pool.query<{ id: string; text: string | null; metadata: Record<string, unknown> | null; raw: number }>(
          `SELECT id, text, metadata, embedding ${operator} $1::vector AS raw FROM ${info.table} WHERE id = ANY($2::text[])`,
          [vectorLiteral(input.queryVector), input.ids],
        );
        return rows.map((row) => new Document({
          id: row.id,
          pageContent: row.text ?? "",
          metadata: { ...(row.metadata ?? {}), [CHUNK_DISTANCE_KEY]: toDistance(Number(row.raw)) },
        }));
      }, options);
    },

    async chunksByIndexes(input) {
      if (input.chunkIndexes.length === 0) return [];
      const name = input.collectionName;
      const table = pgvectorTableName(name);
      const { rows } = await pgCall(
        name,
        () => pool.query<{ id: string; text: string | null; metadata: Record<string, unknown> | null }>(
          `SELECT id, text, metadata FROM ${table} WHERE (metadata ->> 'chunkIndex') = ANY($1::text[])`,
          [input.chunkIndexes.map(String)],
        ),
        { timeoutMs: input.timeoutMs ?? runtimeConfig.ragTimeoutMs, label: `pgvector neighbouring chunks in ${name}`, abortSignal: input.signal },
      );
      return rows.map((row) => new Document({ id: row.id, pageContent: row.text ?? "", metadata: { ...(row.metadata ?? {}) } }));
    },

    async searchFilter(input) {
      // The filter `RagstationPgVectorStore` renders (pgvectorSearchFilterClauses): every clause is AND-ed into the
      // WHERE of the ranking query, so PostgreSQL filters the table's rows and the LIMIT takes the k closest of the
      // admitted rows alone. Neither part present is no filter at all.
      const filter: PgvectorSearchFilter = {};
      if (input.sourcePaths !== undefined) {
        assertSourcePaths(input.sourcePaths);
        filter.sourcePath = { in: [...input.sourcePaths] };
      }
      const metadata = Object.keys(input.metadata ?? {});
      if (metadata.length > 0) filter.metadata = input.metadata;
      return Object.keys(filter).length === 0 ? undefined : filter;
    },

    async distinctSourcePaths(input) {
      const name = input.collectionName;
      // PostgreSQL does the distinct itself, on the index createCollection makes on this key, so the read is one
      // query however many chunks the collection holds, and one row per document rather than one per chunk.
      const { rows } = await pgCall(
        name,
        () => pool.query<{ source_path: string }>(
          `SELECT DISTINCT metadata ->> 'sourcePath' AS source_path FROM ${pgvectorTableName(name)}
            WHERE metadata ->> 'sourcePath' IS NOT NULL ORDER BY 1`,
        ),
        { timeoutMs: input.timeoutMs ?? runtimeConfig.ragTimeoutMs, label: `pgvector stored paths of ${name}`, abortSignal: input.signal },
      );
      return rows.map((row) => row.source_path);
    },

    async deleteSourceChunks(input) {
      const name = input.collectionName;
      const table = pgvectorTableName(name);
      const { rows } = await pgCall(
        name,
        () => pool.query<{ document_id: string | null }>(
          `DELETE FROM ${table} WHERE metadata ->> 'sourcePath' = $1 RETURNING metadata ->> 'documentId' AS document_id`,
          [input.sourcePath],
        ),
        { timeoutMs: input.timeoutMs ?? runtimeConfig.readyTimeoutMs, label: `pgvector delete chunks of ${input.sourcePath}` },
      );
      const documentIds = new Set(rows.map((row) => row.document_id).filter((id): id is string => typeof id === "string"));
      return { chunkCount: rows.length, documentCount: documentIds.size };
    },

    openIndexReader(collectionName: string): IndexReader {
      const table = pgvectorTableName(collectionName);
      const options = (signal?: AbortSignal, label = `pgvector read ${collectionName}`) => ({
        timeoutMs: runtimeConfig.readyTimeoutMs,
        label,
        abortSignal: signal,
      });
      return {
        async listChunks(signal) {
          // Pages by id (the primary key, compared byte-wise), so a large index is read in bounded steps.
          const chunks: IndexedChunk[] = [];
          let after: string | null = null;
          for (;;) {
            const { rows } = await pgCall(
              collectionName,
              () => (after === null
                ? pool.query<{ id: string; metadata: IndexedChunk["metadata"] | null }>(`SELECT id, metadata FROM ${table} ORDER BY id LIMIT $1`, [INDEX_READ_PAGE_SIZE])
                : pool.query<{ id: string; metadata: IndexedChunk["metadata"] | null }>(`SELECT id, metadata FROM ${table} WHERE id > $1 ORDER BY id LIMIT $2`, [after, INDEX_READ_PAGE_SIZE])),
              options(signal, `pgvector list chunks of ${collectionName}`),
            );
            for (const row of rows) chunks.push({ id: row.id, metadata: row.metadata ?? {} });
            if (rows.length < INDEX_READ_PAGE_SIZE) return chunks;
            after = rows[rows.length - 1]!.id;
          }
        },
        async count(signal) {
          const { rows } = await pgCall(
            collectionName,
            () => pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`),
            options(signal, `pgvector count of ${collectionName}`),
          );
          return Number(rows[0]?.n ?? 0);
        },
        async getChunks(ids, signal) {
          const stored = new Map<string, StoredChunk>();
          if (ids.length === 0) return stored;
          const { rows } = await pgCall(
            collectionName,
            () => pool.query<{ id: string; text: string | null; embedding: string | null }>(
              `SELECT id, text, embedding::text AS embedding FROM ${table} WHERE id = ANY($1::text[])`,
              [ids],
            ),
            options(signal, `pgvector chunks by id of ${collectionName}`),
          );
          const byId = new Map(rows.map((row) => [row.id, row]));
          // In the order asked for; pgvector's text form of a vector ("[1,2,3]") is JSON.
          for (const id of ids) {
            const row = byId.get(id);
            if (!row) continue;
            stored.set(id, {
              document: row.text,
              embedding: row.embedding === null ? null : (JSON.parse(row.embedding) as number[]),
            });
          }
          return stored;
        },
      };
    },

    vectorStore(collectionName: string, embeddings: EmbeddingsInterface): VectorStore {
      return new RagstationPgVectorStore(embeddings, { collectionName, state });
    },

    async close() {
      if (closed) return;
      closed = true;
      await pool.end();
    },
  };
}
