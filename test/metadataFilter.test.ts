import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  METADATA_FILTER_MAX_IN_VALUES,
  METADATA_FILTER_MAX_KEYS,
  METADATA_FILTER_MAX_NUMBER_MAGNITUDE,
  matchesMetadataFilter,
  normalizeMetadataFilter,
} from "../src/metadataFilter.js";
import { jsonMetadataKey } from "../src/ingestion/jsonMapping.js";

// The validation and normalization of the API's `metadata` object: what is accepted, what is refused with whose
// words, and the one matcher the in-memory store and the keyword post-filter share — the reference semantics every
// database's filter is checked against by the conformance suite.
describe("normalizeMetadataFilter", () => {
  it("translates the field paths to the stored keys and the shorthand to equality", () => {
    assert.deepEqual(normalizeMetadataFilter({ author: "Smith" }), {
      [jsonMetadataKey("author")]: { op: "eq", value: "Smith" },
    });
    assert.deepEqual(normalizeMetadataFilter({ year: 2022, published: true }), {
      [jsonMetadataKey("year")]: { op: "eq", value: 2022 },
      [jsonMetadataKey("published")]: { op: "eq", value: true },
    });
    // A nested field path is one key, dots and all.
    assert.deepEqual(normalizeMetadataFilter({ "author.name": "Smith" }), {
      [jsonMetadataKey("author.name")]: { op: "eq", value: "Smith" },
    });
  });

  it("normalizes the in list and the ranges", () => {
    assert.deepEqual(normalizeMetadataFilter({ kind: { in: ["article", "paper", "article"] } }), {
      [jsonMetadataKey("kind")]: { op: "in", values: ["article", "paper"] },
    });
    assert.deepEqual(normalizeMetadataFilter({ year: { gte: 2020, lt: 2024 } }), {
      [jsonMetadataKey("year")]: { op: "range", gte: 2020, lt: 2024 },
    });
    assert.deepEqual(normalizeMetadataFilter({ year: { gt: 2020 } }), {
      [jsonMetadataKey("year")]: { op: "range", gt: 2020 },
    });
  });

  it("treats no filter and an empty object as no filter at all", () => {
    assert.equal(normalizeMetadataFilter(undefined), undefined);
    assert.equal(normalizeMetadataFilter(null), undefined);
    assert.equal(normalizeMetadataFilter({}), undefined);
  });

  it("refuses what is not an object of field paths and conditions", () => {
    assert.throws(() => normalizeMetadataFilter("author"), /metadata must be an object/);
    assert.throws(() => normalizeMetadataFilter([]), /metadata must be an object/);
    assert.throws(() => normalizeMetadataFilter({ "": "x" }), /field paths/);
    assert.throws(() => normalizeMetadataFilter({ "a..b": "x" }), /field paths/);
    // An object literal cannot hold `__proto__` as a key (it sets the prototype instead), but the wire can:
    // JSON.parse makes it an own property, and it must still be refused as a path.
    assert.throws(() => normalizeMetadataFilter(JSON.parse('{"__proto__": "x"}')), /field paths/);
    // A stored key written as a path is a valid path shape and harmless: it names a field no record carries.
    assert.doesNotThrow(() => normalizeMetadataFilter({ [jsonMetadataKey("author")]: "Smith" }));
  });

  it("refuses conditions that are no operator the databases share", () => {
    assert.throws(() => normalizeMetadataFilter({ author: {} }), /empty condition/);
    assert.throws(() => normalizeMetadataFilter({ author: ["Smith"] }), /scalar.*object of operators/);
    assert.throws(() => normalizeMetadataFilter({ author: { ne: "Smith" } }), /unknown or mixed operators/);
    assert.throws(() => normalizeMetadataFilter({ author: { in: ["a"], gt: 3 } }), /unknown or mixed operators/);
    assert.throws(() => normalizeMetadataFilter({ author: { in: "Smith" } }), /in must be a non-empty list/);
    assert.throws(() => normalizeMetadataFilter({ author: { in: [] } }), /in must be a non-empty list/);
    assert.throws(() => normalizeMetadataFilter({ author: { in: [{ nested: true }] } }), /strings, numbers and booleans/);
  });

  it("refuses ranges that are no range", () => {
    assert.throws(() => normalizeMetadataFilter({ year: { gte: "2020" } }), /gte must be a number/);
    assert.throws(() => normalizeMetadataFilter({ year: { gte: Number.NaN } }), /gte must be a number/);
    assert.throws(() => normalizeMetadataFilter({ year: { gte: 2024, lt: 2020 } }), /lower bound/);
    assert.throws(() => normalizeMetadataFilter({ year: { gte: 2020, lt: 2020 } }), /lower bound/);
    // gt with lte is still a range (2020, 2024].
    assert.doesNotThrow(() => normalizeMetadataFilter({ year: { gt: 2020, lte: 2024 } }));
  });

  it("bounds the keys, the in list and the value length", () => {
    const tooManyKeys = Object.fromEntries(Array.from({ length: METADATA_FILTER_MAX_KEYS + 1 }, (_, index) => [`k${index}`, 1]));
    assert.throws(() => normalizeMetadataFilter(tooManyKeys), /at most/);
    const tooManyValues = { kind: { in: Array.from({ length: METADATA_FILTER_MAX_IN_VALUES + 1 }, (_, index) => `v${index}`) } };
    assert.throws(() => normalizeMetadataFilter(tooManyValues), /at most/);
    assert.throws(() => normalizeMetadataFilter({ author: "x".repeat(513) }), /at most 512/);
  });

  it("refuses the values a database answers differently for, in every place a value can sit", () => {
    // Each of these was found by running the filter against a live database, not reasoned about; the reasons are
    // in `scalarProblem`. The same value is refused as the equality shorthand, in an `in` list and as a bound.
    for (const value of ["x\u0000y", "", 1e308, -1e308]) {
      assert.throws(() => normalizeMetadataFilter({ author: value }), /metadata\.author/, JSON.stringify(value));
      assert.throws(() => normalizeMetadataFilter({ author: { in: [value] } }), /metadata\.author\.in/, JSON.stringify(value));
      assert.throws(() => normalizeMetadataFilter({ year: { gte: value } }), /metadata\.year\.gte/, JSON.stringify(value));
      assert.throws(() => normalizeMetadataFilter({ year: { lt: value } }), /metadata\.year\.lt/, JSON.stringify(value));
    }
    // The words name the character or the limit, so the 400 says what to change.
    assert.throws(() => normalizeMetadataFilter({ author: "x\u0000y" }), /NUL/);
    assert.throws(() => normalizeMetadataFilter({ author: "" }), /may not be empty/);
    assert.throws(() => normalizeMetadataFilter({ year: 1e308 }), /magnitude of at most/);
    // Everything the databases do compare exactly stays: the largest magnitude, negative zero, a fraction.
    assert.doesNotThrow(() => normalizeMetadataFilter({ year: METADATA_FILTER_MAX_NUMBER_MAGNITUDE }));
    assert.doesNotThrow(() => normalizeMetadataFilter({ year: -METADATA_FILTER_MAX_NUMBER_MAGNITUDE }));
    assert.doesNotThrow(() => normalizeMetadataFilter({ score: -0 }));
    assert.doesNotThrow(() => normalizeMetadataFilter({ score: 1.5 }));
    // Other control characters are not the problem: PostgreSQL's jsonb, Qdrant, Weaviate, OpenSearch and Chroma
    // all hold and compare them, and only NUL was run into a database that could not.
    assert.doesNotThrow(() => normalizeMetadataFilter({ author: "a\u0001b\u007fc" }));
  });
});

describe("matchesMetadataFilter: the reference semantics every adapter reproduces", () => {
  const key = jsonMetadataKey("author");
  const year = jsonMetadataKey("year");

  it("equality is strict equality of the stored scalar", () => {
    const filter = { [key]: { op: "eq", value: "Smith" } as const };
    assert.equal(matchesMetadataFilter({ [key]: "Smith" }, filter), true);
    assert.equal(matchesMetadataFilter({ [key]: "smith" }, filter), false, "case matters");
    assert.equal(matchesMetadataFilter({}, filter), false, "a chunk without the field never matches");
    assert.equal(matchesMetadataFilter({ [key]: null }, filter), false);
    // Numbers are numbers: the text of a number is not the number.
    assert.equal(matchesMetadataFilter({ [year]: 2022 }, { [year]: { op: "eq", value: 2022 } }), true);
    assert.equal(matchesMetadataFilter({ [year]: "2022" }, { [year]: { op: "eq", value: 2022 } }), false);
  });

  it("in is membership, range is numeric and its bounds are inclusive or exclusive as written", () => {
    assert.equal(matchesMetadataFilter({ [key]: "a" }, { [key]: { op: "in", values: ["a", "b"] } }), true);
    assert.equal(matchesMetadataFilter({ [key]: "c" }, { [key]: { op: "in", values: ["a", "b"] } }), false);
    const range = { [year]: { op: "range", gte: 2020, lt: 2024 } as const };
    assert.equal(matchesMetadataFilter({ [year]: 2020 }, range), true, "gte includes its bound");
    assert.equal(matchesMetadataFilter({ [year]: 2024 }, range), false, "lt excludes its bound");
    assert.equal(matchesMetadataFilter({ [year]: 2022 }, range), true);
    // A range on a non-number never matches, even when the text would compare fine.
    assert.equal(matchesMetadataFilter({ [year]: "2022" }, range), false);
  });

  it("keys are AND-ed and no filter admits everything", () => {
    const filter = { [key]: { op: "eq", value: "Smith" } as const, [year]: { op: "range", gte: 2020 } as const };
    assert.equal(matchesMetadataFilter({ [key]: "Smith", [year]: 2021 }, filter), true);
    assert.equal(matchesMetadataFilter({ [key]: "Smith", [year]: 2019 }, filter), false);
    assert.equal(matchesMetadataFilter({ [key]: "Smith" }, filter), false);
    assert.equal(matchesMetadataFilter({}, undefined), true);
    assert.equal(matchesMetadataFilter({ anything: 1 }, undefined), true);
  });
});
