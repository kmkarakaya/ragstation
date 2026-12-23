import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  METADATA_FILTER_MAX_IN_VALUES,
  METADATA_FILTER_MAX_KEYS,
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
