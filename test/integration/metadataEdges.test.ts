import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { after, before, describe, it } from "node:test";
import { Document } from "@langchain/core/documents";
import type { EmbeddingsInterface } from "@langchain/core/embeddings";
import { config } from "../../src/config.js";
import { jsonMetadataKey } from "../../src/ingestion/jsonMapping.js";
import {
  METADATA_FILTER_MAX_NUMBER_MAGNITUDE,
  METADATA_FILTER_MAX_VALUE_LENGTH,
  matchesMetadataFilter,
  normalizeMetadataFilter,
  type NormalizedMetadataFilter,
} from "../../src/metadataFilter.js";
import { createVectorStoreAdapter } from "../../src/vectorStores/index.js";
import { createMemoryVectorStoreAdapter } from "../../src/vectorStores/memory.js";
import type { VectorStoreAdapter } from "../../src/vectorStores/types.js";

/**
 * The metadata filter at the edges its validation lets through: values a database may store, answer or refuse
 * differently, and keys no database's filter syntax would take. Every case asks the database and compares with
 * `matchesMetadataFilter`, the reference semantics of the conformance suite; a database that answers differently
 * is a difference in retrieval, not a cosmetic one.
 *
 * What the validation refuses is not asked of a database at all (`test/metadataFilter.test.ts`): a NUL or an empty
 * string value and a number past `METADATA_FILTER_MAX_NUMBER_MAGNITUDE` were each found here first — pgvector
 * failed the search on one, Weaviate failed it on another and answered a third with other chunks — and are now
 * `400 INVALID_METADATA_FILTER` on every database rather than a different answer on each.
 *
 * The reference is computed over what the database **stored** (read back with the index reader), not over what the
 * case asked to store: a database that changes a value on the way in (`src/vectorStores/storedMetadata.ts` strips
 * NUL for PostgreSQL's jsonb) is reported as such, and its filter is then judged against its own stored value.
 *
 * Runs against the store the server is configured with (`RAG_VECTOR_STORE`, `RAG_*_URL`) and against the
 * in-memory one, which is Chroma-compatible by design.
 */

/** One stored chunk: the metadata it is written with, and what the database gave back. */
type Case = { id: string; written: Record<string, unknown>; stored?: Record<string, unknown> };

/** One question asked of the database: a normalized filter and what it answered. */
type Probe = {
  name: string;
  filter: NormalizedMetadataFilter;
  answered?: string[];
  error?: string;
};

const LONG = "L".repeat(METADATA_FILTER_MAX_VALUE_LENGTH);

/**
 * The stored keys of the field paths the probes name. A request's paths become stored keys in
 * `normalizeMetadataFilter`, so the chunks carry the same keys: `v`, `n` and `b` stand for a record's string,
 * number and boolean field.
 */
const KV = jsonMetadataKey("v");
const KN = jsonMetadataKey("n");
const KB = jsonMetadataKey("b");
const KW = jsonMetadataKey("w");

/** The chunks every case is asked about, in the order they are written. */
const CASES: Case[] = [
  // Strings at the edges: NUL, other control characters, empty, the longest allowed, non-ASCII.
  { id: "str-nul", written: { [KV]: "x\u0000y" } },
  { id: "str-control", written: { [KV]: "a\u0001b\u007fc" } },
  { id: "str-empty", written: { [KV]: "" } },
  { id: "str-long", written: { [KV]: LONG } },
  { id: "str-unicode", written: { [KV]: "ğİş 日本語 — naïve" } },
  { id: "str-plain", written: { [KV]: "plain" } },
  // A chunk with none of the keys at all: no positive condition may ever admit it; the negations do (they are
  // absent-or-different), which is what the `ne`/`nin` probes below ask of it.
  { id: "str-none", written: {} },
  // Numbers: an ordinary year, the largest finite double, negative zero, a fraction, a negative integer.
  { id: "num-year", written: { [KN]: 2022 } },
  { id: "num-huge", written: { [KN]: 1e308 } },
  { id: "num-negzero", written: { [KN]: -0 } },
  { id: "num-fraction", written: { [KN]: 1.5 } },
  { id: "num-negative", written: { [KN]: -7 } },
  { id: "num-none", written: {} },
  // Booleans.
  { id: "bool-true", written: { [KB]: true } },
  { id: "bool-false", written: { [KB]: false } },
  // Keys of awkward field paths, stored under the keys `jsonMetadataKey` gives them (the same translation the
  // server does for a request): dots, a quote, `$`, a space, non-ASCII letters.
  { id: "key-dots", written: { [jsonMetadataKey("author.name")]: "yes" } },
  { id: "key-quote", written: { [jsonMetadataKey('quote"key')]: "yes" } },
  { id: "key-dollar", written: { [jsonMetadataKey("$dollar")]: "yes" } },
  { id: "key-space", written: { [jsonMetadataKey("with space")]: "yes" } },
  { id: "key-unicode", written: { [jsonMetadataKey("şehir")]: "yes" } },
  { id: "key-none", written: {} },
  // Multi-word text values of one key whose tokens overlap: the same words in another order, without the
  // separator, and a longer value the query's words are a subset of. Exact equality tells the four apart;
  // Weaviate's word tokenization does not — see MULTIWORD_EQ_DIVERGES. They stand for `section`'s heading
  // paths, the first long multi-word values a filter can name.
  { id: "words-a-b", written: { [KW]: "Alpha > Beta" } },
  { id: "words-b-a", written: { [KW]: "Beta > Alpha" } },
  { id: "words-ab-nosep", written: { [KW]: "Alpha Beta" } },
  { id: "words-a-b-g", written: { [KW]: "Alpha > Beta > Gamma" } },
];

/** The probes: one question per case, each normalized exactly as a request's `metadata` object is. */
function probes(): Probe[] {
  const ask = (name: string, metadata: object): Probe => ({ name, filter: normalizeMetadataFilter(metadata)! });
  return [
    ask("eq control characters", { v: "a\u0001b\u007fc" }),
    ask("eq 512-character string", { v: LONG }),
    ask("eq non-ASCII string", { v: "ğİş 日本語 — naïve" }),
    ask("eq plain string", { v: "plain" }),
    ask("in [plain, Smith]", { v: { in: ["plain", "Smith"] } }),
    ask("eq a string no chunk holds", { v: "nobody" }),
    ask("eq 2022", { n: 2022 }),
    ask("eq -0", { n: -0 }),
    ask("eq 0", { n: 0 }),
    ask("eq 1.5", { n: 1.5 }),
    ask("eq the largest number a filter may name", { n: METADATA_FILTER_MAX_NUMBER_MAGNITUDE }),
    ask("range gte 0 lt 1 (negative zero)", { n: { gte: 0, lt: 1 } }),
    ask("range gte 1.5 lt 2023 (fractional bounds)", { n: { gte: 1.5, lt: 2023 } }),
    ask("range gt 0", { n: { gt: 0 } }),
    ask("eq true", { b: true }),
    ask("eq false", { b: false }),
    ask("in [true, false]", { b: { in: [true, false] } }),
    ask("in [1.5, 2022] (a float and an integer)", { n: { in: [1.5, 2022] } }),
    ask("eq on author.name", { "author.name": "yes" }),
    ask("eq on quote\"key", { 'quote"key': "yes" }),
    ask("eq on $dollar", { $dollar: "yes" }),
    ask("eq on with space", { "with space": "yes" }),
    ask("eq on şehir", { şehir: "yes" }),
    // A numeric range on a key the collection holds as text: the reference says no chunk matches. Two databases
    // do not answer that; see TEXT_RANGE_DIVERGES.
    ask("range on a text key", { v: { gte: 2020 } }),
    // A key no chunk of the collection carries at all, so no database has a property, a payload key or a field
    // for it. The reference says the search answers empty; Weaviate refuses the query; see MISSING_KEY_DIVERGES.
    ask("eq on a key no chunk carries", { "nobody.holds.this": "yes" }),
    // The negations, absent-or-different as the reference rules (`src/metadataFilter.ts`): every chunk that does
    // not carry the key is admitted, and a value no chunk holds admits everything. The float and the mixed list
    // are the shapes the adapters can only write in pieces (Qdrant's closed range inside `must_not`, Weaviate's
    // OR of equals negated), so they are the ones most worth asking of the live database.
    ask("ne plain string", { v: { ne: "plain" } }),
    ask("ne a string no chunk holds", { v: { ne: "nobody" } }),
    ask("ne 1.5 (a float)", { n: { ne: 1.5 } }),
    ask("ne 2022", { n: { ne: 2022 } }),
    ask("ne true", { b: { ne: true } }),
    ask("ne false", { b: { ne: false } }),
    ask("nin [plain, Smith]", { v: { nin: ["plain", "Smith"] } }),
    ask("nin [1.5, 2022] (a float and an integer)", { n: { nin: [1.5, 2022] } }),
    ask("nin [true, false] (only the absent match)", { b: { nin: [true, false] } }),
    ask("ne on author.name", { "author.name": { ne: "yes" } }),
    // Absent-or-different on a key no chunk carries means *everything* matches — the one case where the negation
    // is a no-op. Weaviate errors all the same; see MISSING_KEY_DIVERGES.
    ask("ne on a key no chunk carries", { "nobody.holds.this": { ne: "yes" } }),
    // Equality of a multi-word text value: the reference admits exactly the chunk whose value it is. Weaviate
    // tokenizes the text property by words and `Equal` is every query token present — order, separators and
    // extra trailing words all lost — so it admits the other three as well; see MULTIWORD_EQ_DIVERGES.
    ask("eq a multi-word text value", { w: "Alpha > Beta" }),
  ];
}

/**
 * A condition on a key **no chunk of the collection carries**, which the API documents as answering empty
 * (`docs/user_api_endpoints.md`: "A key that no record carries is not an error: it matches nothing"). Four of the
 * five answer that. **Weaviate does not**: it resolves a filter's property names against the class schema, and a
 * name no object ever wrote is not in it, so the whole search fails with
 * `no such prop with name 'json_…' found in class 'Rs_…' in the schema`.
 *
 * Not fixed here, and pinned so a change to it is noticed. Making it exact needs to know whether the collection
 * has the property before the search is built: `weaviate-client` has no filter that matches nothing, and reading
 * the class schema on every filtered search is a design change with a hazard of its own (the property set grows
 * as new keys are written, so a cache that is too stale answers empty for a key the collection does have).
 */
const MISSING_KEY_DIVERGES: Record<string, "error"> = { weaviate: "error" };

/**
 * A numeric range on a key the database holds as text, and does not answer the way the reference does. The other
 * three are exact: Chroma and the in-memory store compare the value's type, pgvector's clauses guard the numeric
 * cast (`pgvectorSearchFilterClauses`), Qdrant's `range` on a keyword field matches nothing.
 *
 * Weaviate and OpenSearch are **not** fixed here, and the difference is pinned so a change to it is noticed:
 *
 * - **Weaviate** refuses the query — `build inverted filter allow list: expected value to be string, got 'int'` —
 *   which fails the whole search. Making it match nothing needs a "no chunk matches" filter, and weaviate-client
 *   has none; the alternative (reading the property's data type before every filtered search) is a design change.
 * - **OpenSearch** compares the `keyword` field lexicographically, so `{"gte": 2020}` admits the chunks whose text
 *   sorts above `"2020"` — wrong passages, not an error. Making it exact needs the field's mapped type, which the
 *   adapter caches once per collection and which only exists after the first document carried the key.
 *
 * Both are the same class as the pgvector fix of `59af3c2` (a text value must never satisfy a numeric range); they
 * are listed for the maintainer in the task report rather than fixed by guesswork here.
 */
const TEXT_RANGE_DIVERGES: Record<string, "error" | "wrong answers"> = {
  weaviate: "error",
  opensearch: "wrong answers",
};

/**
 * Equality of a **multi-word text value**. The reference — and the four other databases — admit exactly the
 * chunk whose stored value it is. **Weaviate does not**: a metadata key becomes a text property with the default
 * word tokenization (only `sourcePath` is declared with `field` tokenization, so a whole path is one token), and
 * `Equal` on a word-tokenized property is "every query token present in the value" — case-folded, order lost,
 * separators lost, and a longer value whose tokens are a superset admitted as well. Probed live: of the chunks
 * carrying `Alpha > Beta`, `Beta > Alpha`, `Alpha Beta` and `Alpha > Beta > Gamma`, the equality
 * `{"w": "Alpha > Beta"}` admits all four. This is the store difference `docs/architecture.md` left unpinned,
 * now pinned, and it is easiest to hit on `section` — the first long multi-word value a filter can name, where
 * `A > B` and `B > A` are different heading paths.
 *
 * Not fixed here: the fix is the property's tokenization, which Weaviate fixes at creation — auto-schema creates
 * the metadata properties with the default before the adapter can declare them — so making equality exact means
 * declaring the properties with `field` tokenization, and a collection already indexed keeps its word-tokenized
 * properties until a re-index. That trade-off is the maintainer's to weigh, not guesswork here.
 */
const MULTIWORD_EQ_DIVERGES: Record<string, "wrong answers"> = { weaviate: "wrong answers" };

const dummyEmbeddings = {
  embedDocuments: async (texts: string[]) => texts.map(() => [1, 0, 0]),
  embedQuery: async () => [1, 0, 0],
} as unknown as EmbeddingsInterface;

const results: Array<{ store: string; cases: Case[]; probes: Array<Probe & { expected: string[]; same: boolean }> }> = [];

async function runStore(store: string, makeAdapter: () => VectorStoreAdapter): Promise<void> {
  const adapter = makeAdapter();
  const name = `rag_default_edges_${store}_${randomBytes(4).toString("hex")}`;
  await adapter.createCollection({ name, distanceMetric: "cosine" });
  const vectors = adapter.vectorStore(name, dummyEmbeddings);
  try {
    await vectors.addVectors(
      CASES.map(() => [1, 0, 0]),
      CASES.map((entry, index) => new Document({
        id: entry.id,
        pageContent: `chunk ${entry.id}`,
        metadata: { sourcePath: "/data/a.txt", documentId: `doc-${entry.id}`, chunkIndex: index, ...entry.written },
      })),
      { ids: CASES.map((entry) => entry.id) },
    );
    // What the database stored, read back: the reference the answers are judged against.
    const listed = adapter.openIndexReader(name).listChunks();
    const byId = new Map((await listed).map((chunk) => [chunk.id, chunk.metadata]));
    for (const entry of CASES) entry.stored = byId.get(entry.id) ?? {};

    const answered: Array<Probe & { expected: string[]; same: boolean }> = [];
    for (const probe of probes()) {
      let result: Probe;
      try {
        const filter = await adapter.searchFilter({ collectionName: name, metadata: probe.filter });
        const found = await vectors.similaritySearchVectorWithScore([1, 0, 0], 100, filter);
        result = { ...probe, answered: found.map(([document]) => document.id ?? "").sort() };
      } catch (error) {
        result = { ...probe, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
      }
      const expected = CASES.filter((entry) => matchesMetadataFilter(entry.stored ?? {}, probe.filter)).map((entry) => entry.id).sort();
      answered.push({ ...result, expected, same: result.answered !== undefined && JSON.stringify(result.answered) === JSON.stringify(expected) });
    }
    results.push({ store, cases: CASES.map((entry) => ({ ...entry })), probes: answered });
  } finally {
    await adapter.deleteCollection({ name });
    await adapter.close?.();
  }
}

describe("metadata filter at the edges its validation allows", () => {
  before(async () => {
    await runStore("memory", () => createMemoryVectorStoreAdapter());
    await runStore(config.vectorStore, () => createVectorStoreAdapter(config));
  });

  after(() => {
    const out = process.env.EDGE_PROBE_OUT?.trim();
    if (out) fs.writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`);
  });

  const differences = (run: { store: string; probes: Array<Probe & { expected: string[]; same: boolean }> }): string[] =>
    run.probes
      .filter((probe) => !probe.same && !pinned(run.store, probe))
      .map((probe) => `${probe.name}: reference ${JSON.stringify(probe.expected)}, database answered ${probe.error ? `ERROR ${probe.error}` : JSON.stringify(probe.answered)}`);

  it("the in-memory store answers every edge exactly as the reference does", () => {
    assert.deepEqual(differences(results.find((entry) => entry.store === "memory")!), []);
  });

  it("the configured database answers every edge exactly as the reference does", () => {
    assert.deepEqual(differences(results.find((entry) => entry.store === config.vectorStore)!), []);
  });

  it("the databases that do not answer a range on a text key still do not, and say how", () => {
    for (const [store, kind] of Object.entries(TEXT_RANGE_DIVERGES)) {
      const run = results.find((entry) => entry.store === store);
      if (!run) continue; // the run of another database on this machine
      const probe = run.probes.find((entry) => entry.name === "range on a text key")!;
      assert.equal(probe.same, false, `${store} now answers the reference; remove it from TEXT_RANGE_DIVERGES`);
      assert.equal(kind === "error" ? probe.error !== undefined : probe.error === undefined, true, `${store}: ${JSON.stringify(probe)}`);
    }
  });

  it("the database that refuses a key no chunk carries still does, and the others still answer empty", () => {
    for (const run of results) {
      const probe = run.probes.find((entry) => entry.name === "eq on a key no chunk carries")!;
      assert.deepEqual(probe.expected, [], "the reference: no chunk carries the key, so nothing matches");
      if (run.store in MISSING_KEY_DIVERGES) {
        assert.equal(probe.error !== undefined, true, `${run.store} now answers the reference; remove it from MISSING_KEY_DIVERGES`);
      } else {
        assert.equal(probe.same, true, `${run.store}: ${JSON.stringify(probe)}`);
      }
    }
  });

  it("Weaviate's token equality of a multi-word text value still admits the same words in any order", () => {
    const run = results.find((entry) => entry.store === "weaviate");
    if (!run) return; // the run of another database on this machine
    const probe = run.probes.find((entry) => entry.name === "eq a multi-word text value")!;
    assert.deepEqual(probe.expected, ["words-a-b"], "the reference: exactly the chunk whose value it is");
    assert.equal(probe.same, false, "weaviate now answers exactly; remove it from MULTIWORD_EQ_DIVERGES");
    assert.ok(probe.answered?.includes("words-b-a"), "the same words in the other order are admitted");
    assert.ok(probe.answered?.includes("words-a-b-g"), "a longer value with one more word is admitted");
    for (const other of results.filter((entry) => entry.store !== "weaviate")) {
      const theirs = other.probes.find((entry) => entry.name === "eq a multi-word text value")!;
      assert.equal(theirs.same, true, `${other.store}: ${JSON.stringify(theirs)}`);
    }
  });

  it("the negation of a key no chunk carries is everything — except where the schema does not have the property", () => {
    for (const run of results) {
      const probe = run.probes.find((entry) => entry.name === "ne on a key no chunk carries")!;
      assert.equal(probe.expected.length, run.cases.length, "the reference: absent-or-different admits every chunk");
      if (run.store in MISSING_KEY_DIVERGES) {
        assert.equal(probe.error !== undefined, true, `${run.store} now answers the reference; remove it from MISSING_KEY_DIVERGES`);
      } else {
        assert.equal(probe.same, true, `${run.store}: ${JSON.stringify(probe)}`);
      }
    }
  });
});

/** True when this probe's difference is one the divergence tables say the database has and this task leaves. */
function pinned(store: string, probe: { name: string }): boolean {
  if (probe.name === "range on a text key") return store in TEXT_RANGE_DIVERGES;
  if (probe.name === "eq on a key no chunk carries" || probe.name === "ne on a key no chunk carries") return store in MISSING_KEY_DIVERGES;
  if (probe.name === "eq a multi-word text value") return store in MULTIWORD_EQ_DIVERGES;
  return false;
}