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
    assert.throws(() => normalizeMetadataFilter({ author: { in: ["a"], gt: 3 } }), /unknown or mixed operators/);
    assert.throws(() => normalizeMetadataFilter({ author: { ne: "a", gt: 3 } }), /unknown or mixed operators/);
    assert.throws(() => normalizeMetadataFilter({ author: { exists: true } }), /unknown or mixed operators/);
    assert.throws(() => normalizeMetadataFilter({ author: { in: "Smith" } }), /in must be a non-empty list/);
    assert.throws(() => normalizeMetadataFilter({ author: { in: [] } }), /in must be a non-empty list/);
    assert.throws(() => normalizeMetadataFilter({ author: { nin: [] } }), /nin must be a non-empty list/);
    assert.throws(() => normalizeMetadataFilter({ author: { in: [{ nested: true }] } }), /strings, numbers and booleans/);
    assert.throws(() => normalizeMetadataFilter({ author: { ne: { nested: true } } }), /ne must be a string, a number or a boolean/);
  });

  it("normalizes the negations beside the positive operators", () => {
    assert.deepEqual(normalizeMetadataFilter({ status: { ne: "draft" } }), {
      [jsonMetadataKey("status")]: { op: "ne", value: "draft" },
    });
    assert.deepEqual(normalizeMetadataFilter({ kind: { nin: ["draft", "archived", "draft"] } }), {
      [jsonMetadataKey("kind")]: { op: "nin", values: ["draft", "archived"] },
    });
    // The refused values are refused in the negations too — a NUL in a `ne` is no more comparable than in an `eq`.
    for (const value of ["x\u0000y", "", 1e308]) {
      assert.throws(() => normalizeMetadataFilter({ status: { ne: value } }), /metadata\.status\.ne/);
      assert.throws(() => normalizeMetadataFilter({ status: { nin: [value] } }), /metadata\.status\.nin/);
    }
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

  it("keeps the intrinsic fields under their own names, beside the hashed record keys", () => {
    // Every chunk carries these under these very names; a request uses them as written, and no hashing applies.
    assert.deepEqual(normalizeMetadataFilter({ pageNumber: { gte: 10, lte: 20 } }), {
      pageNumber: { op: "range", gte: 10, lte: 20 },
    });
    assert.deepEqual(normalizeMetadataFilter({ sourceType: { in: ["csv", "xlsx"] }, author: "Smith" }), {
      sourceType: { op: "in", values: ["csv", "xlsx"] },
      [jsonMetadataKey("author")]: { op: "eq", value: "Smith" },
    });
    assert.deepEqual(normalizeMetadataFilter({ section: "Contract terms > Liability", ocr: true, ocrConfidence: { gte: 80 } }), {
      section: { op: "eq", value: "Contract terms > Liability" },
      ocr: { op: "eq", value: true },
      ocrConfidence: { op: "range", gte: 80 },
    });
    // The intrinsic name wins over a record field of the same name: the record's own `pageNumber` stays indexed
    // under its hashed key, but no request names it — `pageNumber` is the chunk's page.
    const filter = normalizeMetadataFilter({ pageNumber: 5 });
    assert.deepEqual(filter, { pageNumber: { op: "eq", value: 5 } });
    assert.equal(Object.hasOwn(filter as object, jsonMetadataKey("pageNumber")), false);
  });

  it("refuses what the known type of an intrinsic field rules out", () => {
    // A range compares numbers; on a text or boolean field the databases do not all answer it the same way.
    assert.throws(() => normalizeMetadataFilter({ section: { gte: 3 } }), /a range compares numbers, and section is a string field/);
    assert.throws(() => normalizeMetadataFilter({ sourceType: { lt: 5 } }), /sourceType is a string field/);
    assert.throws(() => normalizeMetadataFilter({ recordId: { gt: 1 } }), /recordId is a string field/);
    assert.throws(() => normalizeMetadataFilter({ ocr: { gte: 0 } }), /ocr is a boolean field/);
    // The numeric fields take ranges: pages, rows, slides, confidence.
    for (const key of ["pageNumber", "pageEnd", "slideNumber", "rowStart", "rowEnd", "ocrConfidence"]) {
      assert.doesNotThrow(() => normalizeMetadataFilter({ [key]: { gte: 1, lt: 9 } }), key);
    }
    // A scalar of a type the field never holds can never equal it anywhere — a caller's mistake, not a search.
    assert.throws(() => normalizeMetadataFilter({ pageNumber: "5" }), /pageNumber is a number field, and a string can never equal it/);
    assert.throws(() => normalizeMetadataFilter({ section: 5 }), /section is a string field, and a number can never equal it/);
    assert.throws(() => normalizeMetadataFilter({ ocr: "true" }), /ocr is a boolean field, and a string can never equal it/);
    assert.throws(() => normalizeMetadataFilter({ pageNumber: { in: [3, "4"] } }), /pageNumber is a number field, and a string can never equal it/);
    // The matching types pass: numbers for the numeric fields, strings for the text ones, true/false for ocr.
    assert.doesNotThrow(() => normalizeMetadataFilter({ pageNumber: 5 }));
    assert.doesNotThrow(() => normalizeMetadataFilter({ sheet: { in: ["Offices", "Stores"] } }));
    assert.doesNotThrow(() => normalizeMetadataFilter({ ocr: false }));
    // A record field of the same type mismatch is nobody to judge: its type is not known at validation time.
    assert.doesNotThrow(() => normalizeMetadataFilter({ year: "2022" }));
  });

  it("does not read Object.prototype names as intrinsic fields", () => {
    // "constructor" is no field path either (jsonMapping refuses it), so it is an error — but the right error,
    // not a pass-through of an inherited property.
    assert.throws(() => normalizeMetadataFilter({ constructor: "x" } as Record<string, unknown>), /field paths/);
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

  it("the negations are absent-or-different, the rule every database was verified to share", () => {
    const ne = { [key]: { op: "ne", value: "draft" } as const };
    assert.equal(matchesMetadataFilter({ [key]: "published" }, ne), true, "a different value matches");
    assert.equal(matchesMetadataFilter({ [key]: "draft" }, ne), false, "the value itself does not");
    assert.equal(matchesMetadataFilter({}, ne), true, "a chunk without the field matches — this is what makes ocr.ne(true) the text layer");
    assert.equal(matchesMetadataFilter({ [key]: null }, ne), true, "a stored null reads as absent");
    // Type-strict, exactly like equality: the number 2022 differs from the text "draft", so it matches `ne`.
    assert.equal(matchesMetadataFilter({ [year]: 2022 }, ne), true);
    const nin = { [key]: { op: "nin" as const, values: ["draft", "archived"] } };
    assert.equal(matchesMetadataFilter({ [key]: "published" }, nin), true);
    assert.equal(matchesMetadataFilter({ [key]: "draft" }, nin), false);
    assert.equal(matchesMetadataFilter({ [key]: "archived" }, nin), false);
    assert.equal(matchesMetadataFilter({}, nin), true, "absent is none of the values");
    // And the positive operators keep asking for the field to be there, so ne alone is not eq of everything else:
    assert.equal(matchesMetadataFilter({}, { [key]: { op: "in", values: ["draft"] } }), false);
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
