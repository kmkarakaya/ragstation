import pg from "pg";
import type { PoolClient } from "pg";
import { fromSql, toSql } from "pgvector";
import { VectorStoreError, looksUnreachable } from "./errors.js";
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
 * pgvector (PostgreSQL) implementation of the contract in types.ts.
 *
 * One table per index, created in the first schema of the connection's search_path (another schema:
 * `?options=-c%20search_path%3Dmyschema` in the URL): `id` (the chunk id as written, primary key), `text`, `metadata`
 * (jsonb, so numbers and booleans keep their types) and `embedding vector(n)`. The table's comment keeps the index name,
 * metric and vector length. pgvector's distances are converted to Chroma's scale: `<->` is the Euclidean distance
 * (squared here), `<#>` the negative dot product (1 + it here), `<=>` already 1 - cosine.
 *
 * Searches use an HNSW index. An HNSW scan returns at most `hnsw.ef_search` rows (default 40) while retrieval
 * over-fetches up to 150, so every query raises it to topK for its own transaction (SET LOCAL). Above 2000 dimensions
 * (pgvector's HNSW limit for `vector`) there is no index and every query is an exact scan.
 *
 * PostgreSQL text cannot hold the NUL character: it is removed from texts and metadata strings (one extracted NUL
 * would otherwise fail the whole index job). node-postgres cannot cancel a running statement: an aborted or timed-out
 * call stops waiting and the statement finishes on the server.
 */

export type PgvectorStoreOptions = {
  /** postgres://user:password@host:5432/database */
  connectionString: string;
  id?: string;
};

const MAX_IDENTIFIER_LENGTH = 63;
const HNSW_MAX_DIMENSIONS = 2000;
const DEFAULT_EF_SEARCH = 40;
const LIMITS = { maxWriteBatch: 1000, maxIdsPerGet: 1000, maxScanPage: 1000, maxTopK: 1000 } as const; // ef_search <= 1000

const METRICS: Record<VectorDistanceMetric, { operator: string; opclass: string; toDistance: (raw: number) => number }> = {
  l2: { operator: "<->", opclass: "vector_l2_ops", toDistance: (raw) => raw * raw },
  cosine: { operator: "<=>", opclass: "vector_cosine_ops", toDistance: (raw) => raw },
  ip: { operator: "<#>", opclass: "vector_ip_ops", toDistance: (raw) => 1 + raw },
};

/** The table that holds an index: deterministic, at most 63 characters (PostgreSQL's identifier limit). */
export function pgvectorTableName(name: string): string {
  return nativeIndexName(name, "snake", MAX_IDENTIFIER_LENGTH);
}

type IndexInfo = { table: string; metric: VectorDistanceMetric; dimensions: number };
type IndexComment = { ragstation: 1; name: string; metric: VectorDistanceMetric; dimensions: number };

const NUL = /\u0000/g;
const withoutNul = (value: string): string => value.replace(NUL, "");

function storedMetadata(metadata: ChunkMetadata): string {
  const clean: ChunkMetadata = {};
  for (const [key, value] of Object.entries(metadata)) clean[key] = typeof value === "string" ? withoutNul(value) : value;
  return JSON.stringify(clean);
}

function parseComment(comment: string | null): IndexComment | null {
  try {
    const parsed = JSON.parse(comment ?? "") as Partial<IndexComment>;
    const valid = parsed.ragstation === 1 && typeof parsed.name === "string" && Number.isInteger(parsed.dimensions)
      && (parsed.metric === "l2" || parsed.metric === "cosine" || parsed.metric === "ip");
    return valid ? (parsed as IndexComment) : null;
  } catch {
    return null;
  }
}

/** PostgreSQL / node-postgres failures as VectorStoreError kinds (SQLSTATE first, then the network checks). */
function toStoreError(error: unknown, storeId: string, index?: string): VectorStoreError {
  if (error instanceof VectorStoreError) return error;
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  const state = typeof code === "string" ? code : "";
  const text = typeof message === "string" ? message : String(error);
  const details = { storeId, index, cause: error };
  if (state === "42P01") return new VectorStoreError("not_found", `Index "${index}" does not exist.`, details);
  if (state === "42P07" || (state === "23505" && /pg_type|pg_class/.test(text))) {
    return new VectorStoreError("already_exists", `Index "${index}" already exists.`, details);
  }
  if (state === "22000" && /dimensions/.test(text)) return new VectorStoreError("dimension_mismatch", `PostgreSQL: ${text}`, details);
  if (state === "28P01" || state === "28000" || state === "42501") return new VectorStoreError("unauthorized", `PostgreSQL: ${text}`, details);
  if (state === "57014") return new VectorStoreError("timeout", `PostgreSQL: ${text}`, details);
  if (state.startsWith("08") || ["57P01", "57P02", "57P03"].includes(state) || looksUnreachable(error)
    || /Connection terminated|timeout expired|connection timeout/i.test(text)) {
    return new VectorStoreError("unreachable", `PostgreSQL cannot be reached: ${text}`, details);
  }
  if (/^(22|42|54)/.test(state)) return new VectorStoreError("invalid_request", `PostgreSQL: ${text}`, details);
  return new VectorStoreError("unknown", `PostgreSQL: ${text}`, details);
}

export function createPgvectorVectorStore(options: PgvectorStoreOptions): VectorStore {
  const id = options.id ?? "pgvector";
  const pool = new pg.Pool({ connectionString: options.connectionString, max: 10, connectionTimeoutMillis: 10_000, idleTimeoutMillis: 30_000 });
  // An idle connection that breaks (e.g. a database restart) emits "error" on the pool; unhandled, that would end the
  // process. The pool has already dropped it, and the next call opens a new one.
  pool.on("error", () => undefined);
  const infos = new Map<string, IndexInfo>();
  let extensionReady: Promise<void> | undefined;
  let closed = false;

  const tableOf = (name: string) => pg.escapeIdentifier(pgvectorTableName(name));

  const run = <T>(callOptions: VectorStoreCallOptions | undefined, index: string, operation: () => Promise<T>): Promise<T> =>
    withCallOptions(id, callOptions, async () => {
      try {
        return await operation();
      } catch (error) {
        const storeError = toStoreError(error, id, index);
        if (storeError.kind === "not_found") infos.delete(index);
        throw storeError;
      }
    });

  /** Runs `work` in one transaction on one connection; a connection whose ROLLBACK fails is closed, not reused. */
  async function inTransaction<T>(begin: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query(begin);
      const result = await work(client);
      await client.query("COMMIT");
      client.release();
      return result;
    } catch (error) {
      const rollbackError = await client.query("ROLLBACK").then(() => undefined, (failure: unknown) => failure as Error);
      client.release(rollbackError);
      throw error;
    }
  }

  /** Metric and vector length of an index (cached; dropped when the index turns out to be gone). */
  async function describe(name: string): Promise<IndexInfo> {
    const cached = infos.get(name);
    if (cached) return cached;
    const table = tableOf(name);
    const { rows } = await pool.query<{ found: boolean; comment: string | null }>(
      "SELECT to_regclass($1) IS NOT NULL AS found, obj_description(to_regclass($1), 'pg_class') AS comment",
      [table],
    );
    if (!rows[0]?.found) throw new VectorStoreError("not_found", `Index "${name}" does not exist.`, { storeId: id, index: name });
    const comment = parseComment(rows[0].comment);
    if (!comment || comment.name !== name) {
      throw new VectorStoreError("invalid_request", `Table ${table} exists but is not the RAGStation index "${name}".`, { storeId: id, index: name });
    }
    const info = { table, metric: comment.metric, dimensions: comment.dimensions };
    infos.set(name, info);
    return info;
  }

  function checkDimensions(info: IndexInfo, name: string, length: number): void {
    if (length !== info.dimensions) {
      throw new VectorStoreError(
        "dimension_mismatch",
        `Index "${name}" holds vectors of ${info.dimensions} dimensions, got ${length}.`,
        { storeId: id, index: name, expectedDimensions: info.dimensions, gotDimensions: length },
      );
    }
  }

  function ensureExtension(): Promise<void> {
    extensionReady ??= (async () => {
      const installed = await pool.query("SELECT 1 FROM pg_extension WHERE extname = 'vector'");
      if (installed.rowCount) return;
      try {
        await pool.query("CREATE EXTENSION IF NOT EXISTS vector");
      } catch (error) {
        if ((error as { code?: unknown }).code === "23505") return; // another session created it at the same moment
        const storeError = toStoreError(error, id);
        throw new VectorStoreError(
          storeError.kind,
          `The pgvector extension is not installed in this database and could not be created (CREATE EXTENSION vector): ${storeError.message}`,
          storeError.details,
        );
      }
    })().catch((error: unknown) => {
      extensionReady = undefined;
      throw error;
    });
    return extensionReady;
  }

  return {
    kind: "pgvector",
    id,
    limits: LIMITS,

    async ping(callOptions) {
      return run(callOptions, "", async () => {
        const started = performance.now();
        const { rows } = await pool.query<{ server: string; vector: string | null }>(
          "SELECT current_setting('server_version') AS server, (SELECT extversion FROM pg_extension WHERE extname = 'vector') AS vector",
        );
        const { server, vector } = rows[0];
        return {
          latencyMs: Math.round(performance.now() - started),
          version: `PostgreSQL ${server}, ${vector ? `pgvector ${vector}` : "pgvector not installed yet"}`,
        };
      });
    },

    async createIndex(spec: CreateIndexSpec, callOptions) {
      return run(callOptions, spec.name, async () => {
        const dimensions = spec.dimensions;
        if (!METRICS[spec.metric]) {
          throw new VectorStoreError("invalid_request", `Unknown distance metric "${spec.metric}".`, { storeId: id, index: spec.name });
        }
        if (dimensions === undefined || !Number.isInteger(dimensions) || dimensions <= 0) {
          throw new VectorStoreError("invalid_request", "pgvector needs the vector length (dimensions) to create an index.", { storeId: id, index: spec.name });
        }
        await ensureExtension();
        const table = tableOf(spec.name);
        const comment: IndexComment = { ragstation: 1, name: spec.name, metric: spec.metric, dimensions };
        // One simple-protocol query: its statements run as one transaction, so a failure leaves no half-made index.
        await pool.query([
          `CREATE TABLE ${table} (id text COLLATE "C" PRIMARY KEY, text text NOT NULL, metadata jsonb NOT NULL, embedding vector(${dimensions}) NOT NULL)`,
          `COMMENT ON TABLE ${table} IS ${pg.escapeLiteral(JSON.stringify(comment))}`,
          `CREATE INDEX ON ${table} ((metadata ->> 'sourcePath'))`,
          ...(dimensions <= HNSW_MAX_DIMENSIONS ? [`CREATE INDEX ON ${table} USING hnsw (embedding ${METRICS[spec.metric].opclass})`] : []),
        ].join(";\n"));
        infos.set(spec.name, { table, metric: spec.metric, dimensions });
      });
    },

    async dropIndex(name, callOptions) {
      return run(callOptions, name, async () => {
        infos.delete(name);
        await pool.query(`DROP TABLE IF EXISTS ${tableOf(name)}`);
      });
    },

    async hasIndex(name, callOptions) {
      return run(callOptions, name, async () => {
        const { rows } = await pool.query<{ found: boolean }>("SELECT to_regclass($1) IS NOT NULL AS found", [tableOf(name)]);
        return rows[0]?.found === true;
      });
    },

    async count(name, callOptions) {
      return run(callOptions, name, async () => {
        const { rows } = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${tableOf(name)}`);
        return Number(rows[0].n);
      });
    },

    async upsert(name, chunks: VectorStoreChunk[], callOptions) {
      return run(callOptions, name, async () => {
        const info = await describe(name);
        for (const chunk of chunks) checkDimensions(info, name, chunk.vector.length);
        // One INSERT cannot touch a row twice: when a batch repeats an id, its last chunk wins (as a second write would).
        const latest = [...new Map(chunks.map((chunk) => [chunk.id, chunk])).values()];
        if (latest.length === 0) return;
        await pool.query(
          `INSERT INTO ${info.table} (id, text, metadata, embedding)
           SELECT * FROM unnest($1::text[], $2::text[], $3::jsonb[], $4::vector[])
           ON CONFLICT (id) DO UPDATE SET text = EXCLUDED.text, metadata = EXCLUDED.metadata, embedding = EXCLUDED.embedding`,
          [
            latest.map((chunk) => chunk.id),
            latest.map((chunk) => withoutNul(chunk.text)),
            latest.map((chunk) => storedMetadata(chunk.metadata)),
            latest.map((chunk) => toSql(chunk.vector)),
          ],
        );
      });
    },

    async query(name, vector, topK, callOptions): Promise<VectorStoreMatch[]> {
      return run(callOptions, name, async () => {
        const info = await describe(name);
        checkDimensions(info, name, vector.length);
        const limit = Math.min(Math.floor(topK), LIMITS.maxTopK);
        if (!(limit > 0)) return [];
        const { operator, toDistance } = METRICS[info.metric];
        const sql = `SELECT id, text, metadata, embedding ${operator} $1::vector AS raw FROM ${info.table}
          ORDER BY embedding ${operator} $1::vector LIMIT $2`;
        const params = [toSql(vector), limit];
        type Row = { id: string; text: string; metadata: ChunkMetadata; raw: number };
        const rows = info.dimensions > HNSW_MAX_DIMENSIONS
          ? (await pool.query<Row>(sql, params)).rows // no HNSW index: an exact scan
          : await inTransaction(
            `BEGIN; SET LOCAL hnsw.ef_search = ${Math.max(DEFAULT_EF_SEARCH, limit)}`,
            async (client) => (await client.query<Row>(sql, params)).rows,
          );
        return rows.map((row) => ({ id: row.id, text: row.text, metadata: row.metadata, distance: toDistance(Number(row.raw)) }));
      });
    },

    async *scan(name, scanOptions): AsyncIterable<VectorStoreListedChunk[]> {
      const table = tableOf(name);
      const pageSize = Math.min(LIMITS.maxScanPage, Math.max(1, Math.floor(scanOptions?.pageSize ?? LIMITS.maxScanPage)));
      let after: string | undefined;
      for (;;) {
        const rows = await run(scanOptions, name, async () => {
          const result = after === undefined
            ? await pool.query<VectorStoreListedChunk>(`SELECT id, metadata FROM ${table} ORDER BY id LIMIT $1`, [pageSize])
            : await pool.query<VectorStoreListedChunk>(`SELECT id, metadata FROM ${table} WHERE id > $1 ORDER BY id LIMIT $2`, [after, pageSize]);
          return result.rows;
        });
        if (rows.length > 0) yield rows.map((row) => ({ id: row.id, metadata: row.metadata }));
        if (rows.length < pageSize) return;
        after = rows[rows.length - 1].id;
      }
    },

    async getByIds(name, ids, callOptions) {
      return run(callOptions, name, async () => {
        const { rows } = await pool.query<{ id: string; text: string; metadata: ChunkMetadata; embedding: string }>(
          `SELECT id, text, metadata, embedding::text AS embedding FROM ${tableOf(name)} WHERE id = ANY($1::text[])`,
          [ids],
        );
        const found = new Map<string, VectorStoreStoredChunk>();
        for (const row of rows) found.set(row.id, { text: row.text, vector: fromSql(row.embedding) as number[], metadata: row.metadata });
        return found;
      });
    },

    async deleteWhereEquals(name, field, value, callOptions) {
      return run(callOptions, name, async () => {
        // The field is a literal (not a parameter) so that "sourcePath" uses the index made for it in createIndex.
        const { rows } = await pool.query<{ id: string; metadata: ChunkMetadata }>(
          `DELETE FROM ${tableOf(name)} WHERE metadata ->> ${pg.escapeLiteral(field)} = $1 RETURNING id, metadata`,
          [withoutNul(value)],
        );
        return { ids: rows.map((row) => row.id), metadatas: rows.map((row) => row.metadata) };
      });
    },

    async close() {
      if (closed) return;
      closed = true;
      await pool.end();
    },
  };
}
