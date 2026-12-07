import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMemoryVectorStore } from "../src/vectorstores/memory.js";
import { chunkIdToUuid, flattenChunkMetadata, nativeIndexName, referenceDistance } from "../src/vectorstores/shared.js";
import { describeVectorStoreConformance } from "./helpers/vectorStoreConformance.js";

describeVectorStoreConformance("memory", () => createMemoryVectorStore());

describe("vector store helpers", () => {
  it("maps chunk ids to stable, distinct UUIDv5 values", () => {
    const a = chunkIdToUuid("file:3fa9c2b1d4e5:0:17");
    assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(chunkIdToUuid("file:3fa9c2b1d4e5:0:17"), a, "deterministic");
    assert.notEqual(chunkIdToUuid("file:3fa9c2b1d4e5:0:18"), a);
  });

  it("makes database-safe index names that never collide", () => {
    const name = "rag_default_my-docs-0a1b2c3d4e_20261201t101530_123z";
    const snake = nativeIndexName(name, "snake", 63);
    assert.match(snake, /^[a-z][a-z0-9_]*$/);
    assert.ok(snake.length <= 63);
    assert.equal(nativeIndexName(name, "snake", 63), snake, "deterministic");
    assert.notEqual(nativeIndexName("rag_default_a-b_v1", "snake", 63), nativeIndexName("rag_default_a_b_v1", "snake", 63));
    const pascal = nativeIndexName(name, "pascal", 255);
    assert.match(pascal, /^[A-Z][A-Za-z0-9_]*$/);
    const long = nativeIndexName(`rag_default_${"x".repeat(200)}-0a1b2c3d4e_20261201t101530_123z`, "snake", 63);
    assert.ok(long.length <= 63);
    assert.equal(nativeIndexName("already_fine_name", "snake", 63), "already_fine_name");
  });

  it("flattens metadata like the old LangChain wrapper", () => {
    assert.deepEqual(
      flattenChunkMetadata({ loc: { lines: { from: 3, to: 9 } }, a: 1, b: "x", c: true, d: null, e: undefined, f: { nested: 1 }, g: [1] }),
      { locFrom: 3, locTo: 9, a: 1, b: "x", c: true, d: null },
    );
  });

  it("computes Chroma-scale reference distances", () => {
    assert.equal(referenceDistance("l2", [0, 0], [3, 4]), 25, "squared L2");
    assert.equal(referenceDistance("ip", [1, 0], [1, 0]), 0, "1 - dot");
    assert.ok(Math.abs(referenceDistance("cosine", [1, 0], [0, 2]) - 1) < 1e-12, "1 - cosine");
  });
});
