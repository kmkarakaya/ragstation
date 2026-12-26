import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mmrPickIndexes } from "../src/mmr.js";

// Small vectors with a clear geometry: a and aCopy are near-copies of each other in one cluster close to the
// query; diverse is a little farther from the query but points away from the cluster, so only diversity picking
// chooses it over the copy.
const QUERY = [1, 0, 0];
const A = [0.9, 0.1, 0];
const A_COPY = [0.89, 0.11, 0.01];
const DIVERSE = [0.75, -0.6, 0.2];
const FAR = [0, 0, 1];

describe("mmrPickIndexes", () => {
  it("picks the closest passage first, then diversity over near-copies", () => {
    const picks = mmrPickIndexes({
      queryVector: QUERY,
      poolVectors: [A, A_COPY, DIVERSE],
      lambda: 0.5,
      count: 2,
    });
    assert.equal(picks[0], 0, "the query's closest passage leads");
    assert.equal(picks[1], 2, "the near-copy is skipped for the diverse passage");
  });

  it("lambda 1 is pure relevance: near-copies keep their vector order", () => {
    const picks = mmrPickIndexes({
      queryVector: QUERY,
      poolVectors: [A, A_COPY, DIVERSE],
      lambda: 1,
      count: 2,
    });
    assert.deepEqual(picks, [0, 1]);
  });

  it("lambda 0 is pure diversity: the most distant non-duplicate wins", () => {
    const picks = mmrPickIndexes({
      queryVector: QUERY,
      poolVectors: [A, A_COPY, DIVERSE, FAR],
      lambda: 0,
      count: 2,
    });
    assert.equal(picks[0], 0, "the first pick is still the closest");
    assert.equal(picks[1], 3, "then only resemblance counts");
  });

  it("count caps the picks, and a count above the pool takes the whole pool", () => {
    assert.equal(mmrPickIndexes({ queryVector: QUERY, poolVectors: [A, A_COPY, DIVERSE], lambda: 0.5, count: 1 }).length, 1);
    assert.equal(mmrPickIndexes({ queryVector: QUERY, poolVectors: [A, A_COPY], lambda: 0.5, count: 5 }).length, 2);
  });

  it("passages without a vector do not take part, and the indexes are the pool's own", () => {
    const picks = mmrPickIndexes({
      queryVector: QUERY,
      // The diverse passage sits at pool index 0; the copy at index 2 has no readable vector.
      poolVectors: [DIVERSE, A, null],
      lambda: 0.5,
      count: 2,
    });
    assert.deepEqual(picks, [1, 0], "pool indexes, in pick order; the vectorless passage is absent");
  });

  it("empty pool and zero count pick nothing", () => {
    assert.deepEqual(mmrPickIndexes({ queryVector: QUERY, poolVectors: [], lambda: 0.5, count: 4 }), []);
    assert.deepEqual(mmrPickIndexes({ queryVector: QUERY, poolVectors: [A], lambda: 0.5, count: 0 }), []);
    assert.deepEqual(mmrPickIndexes({ queryVector: QUERY, poolVectors: [null], lambda: 0.5, count: 4 }), []);
  });
});
