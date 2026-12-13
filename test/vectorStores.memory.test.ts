import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMemoryVectorStoreAdapter } from "../src/vectorStores/memory.js";
import { canonicalDistance } from "../src/vectorStores/types.js";
import { runVectorStoreConformance } from "./helpers/vectorStoreConformance.js";

// The conformance suite (test/helpers/vectorStoreConformance.ts) against the in-memory adapter: the
// store-independent half of the contract every adapter must pass (issue #44).
describe("vectorStores.memory", () => {
  runVectorStoreConformance(
    "memory",
    () => createMemoryVectorStoreAdapter(),
    // The store in this process has no connection to fail, so the test says the database is not there.
    () => createMemoryVectorStoreAdapter({ unreachable: true }),
  );

  it("canonicalDistance is the scale the adapters return", () => {
    const a = [1, 2, 3];
    const b = [0, 1, 2];
    assert.equal(canonicalDistance("l2", a, b), 3);
    // cosine: 1 - 8 / (sqrt(14) * sqrt(5)); ip: 1 - 8.
    assert.ok(Math.abs(canonicalDistance("cosine", a, b) - (1 - 8 / (Math.sqrt(14) * Math.sqrt(5)))) < 1e-12);
    assert.equal(canonicalDistance("ip", a, b), 1 - 8);
    assert.equal(canonicalDistance("l2", a, a), 0);
    assert.throws(() => canonicalDistance("l2", a, [1, 2]), /same length/);
  });
});
