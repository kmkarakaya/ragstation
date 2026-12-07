import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import { toSql } from "pgvector";
import { createPgvectorVectorStore, pgvectorTableName } from "../../src/vectorstores/pgvector.js";
import { referenceDistance } from "../../src/vectorstores/shared.js";
import type { VectorStore } from "../../src/vectorstores/types.js";
import { describeVectorStoreConformance } from "../helpers/vectorStoreConformance.js";

/**
 * pgvector against a real PostgreSQL, skipped unless RAG_TEST_PGVECTOR_URL is set, e.g.
 * RAG_TEST_PGVECTOR_URL=postgres://ragstation:test@localhost:15432/ragstation npm run test:integration
 */
const url = process.env.RAG_TEST_PGVECTOR_URL ?? "";
const skip = url ? false : "RAG_TEST_PGVECTOR_URL is not set";

describeVectorStoreConformance("pgvector", () => createPgvectorVectorStore({ connectionString: url }), {
  skip,
  makeUnreachable: () => createPgvectorVectorStore({ connectionString: "postgres://ragstation:test@127.0.0.1:1/ragstation" }),
});

const DIMENSIONS = 8;

function vectorFor(seed: number): number[] {
  let state = (seed * 2654435761) >>> 0;
  return Array.from({ length: DIMENSIONS }, () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return ((state >>> 8) / 0xffffff) * 2 - 1;
  });
}

function indexName(suffix: string): string {
  return `rag_default_pgvector-0a1b2c3d4e_${process.hrtime.bigint().toString(36)}_${suffix}`;
}

describe("pgvector specifics", { skip }, () => {
  // With sequential scans off, PostgreSQL searches 150 rows through the HNSW index instead of scanning them exactly,
  // which is what a large collection does.
  const indexOnlyUrl = (() => {
    if (!url) return "";
    const parsed = new URL(url);
    parsed.searchParams.set("options", "-c enable_seqscan=off");
    return parsed.toString();
  })();
  let store: VectorStore;
  const created: string[] = [];

  before(() => {
    store = createPgvectorVectorStore({ connectionString: indexOnlyUrl });
  });

  after(async () => {
    for (const name of created) await store.dropIndex(name).catch(() => undefined);
    await store.close?.();
  });

  it("returns topK = 100 of 150 chunks although an HNSW scan stops at hnsw.ef_search (40) by default", async () => {
    const name = indexName("ef_search");
    created.push(name);
    await store.createIndex({ name, metric: "cosine", dimensions: DIMENSIONS });
    const chunks = Array.from({ length: 150 }, (_, i) => ({
      id: `file:3fa9c2b1d4e5:0:${i}`,
      text: `chunk ${i}`,
      vector: vectorFor(i + 1),
      metadata: { chunkIndex: i },
    }));
    await store.upsert(name, chunks);
    const queryVector = vectorFor(1001);

    // The trap this guards against: the same search without raising ef_search returns 40 rows, not 100.
    const client = new pg.Client({ connectionString: indexOnlyUrl });
    await client.connect();
    try {
      const plain = await client.query(
        `SELECT id FROM ${pg.escapeIdentifier(pgvectorTableName(name))} ORDER BY embedding <=> $1::vector LIMIT 100`,
        [toSql(queryVector)],
      );
      assert.ok(plain.rows.length < 100, `premise: a plain HNSW scan is capped by hnsw.ef_search, got ${plain.rows.length} rows`);
    } finally {
      await client.end();
    }

    const results = await store.query(name, queryVector, 100);
    assert.equal(results.length, 100, "every requested result comes back");
    assert.equal(new Set(results.map((r) => r.id)).size, 100, "no duplicates");
    const byId = new Map(chunks.map((c) => [c.id, c]));
    for (let i = 0; i < results.length; i++) {
      if (i > 0) assert.ok(results[i].distance >= results[i - 1].distance - 2e-4, "ascending distances");
      const expected = referenceDistance("cosine", queryVector, byId.get(results[i].id)!.vector);
      assert.ok(Math.abs(results[i].distance - expected) < 2e-4, `distance of ${results[i].id}`);
    }
  });

  it("stores texts and metadata with NUL characters (PostgreSQL text cannot hold them) without failing", async () => {
    const name = indexName("nul");
    created.push(name);
    await store.createIndex({ name, metric: "l2", dimensions: DIMENSIONS });
    const sourcePath = "/app/data/collections/x/a\u0000.md";
    await store.upsert(name, [{ id: "file:1:0:0", text: "before\u0000after", vector: vectorFor(1), metadata: { sourcePath } }]);
    const stored = await store.getByIds(name, ["file:1:0:0"]);
    assert.equal(stored.get("file:1:0:0")?.text, "beforeafter");
    const deleted = await store.deleteWhereEquals(name, "sourcePath", sourcePath);
    assert.deepEqual(deleted.ids, ["file:1:0:0"], "the same path still finds its chunks");
  });
});
