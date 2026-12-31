import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { before, describe, it } from "node:test";
import { parseDocument } from "yaml";

/**
 * The Evaluation tab of the collection inspector (admin/js/views/evaluation.js): the pure logic the rendering
 * is built from — the overrides payload's semantics, the question rows' serialization, the alignment of two
 * runs per question and the comparison's numbers — plus the contract pins: the keys the panel offers and shows
 * are the keys docs/openapi.yaml names, never a copy of the panel's own ("API first").
 */

type EvalModule = {
  EVAL_SETTING_KEYS: string[];
  SUMMARY_METRICS: Array<[string, string, string]>;
  buildOverridesPayload: (readings: Record<string, string>) => Record<string, unknown>;
  serializeQuestionRow: (row: Record<string, unknown>) => Record<string, unknown>;
  diffRunSettings: (a: Record<string, unknown> | null, b: Record<string, unknown> | null) => Array<{ key: string; a: unknown; b: unknown }> | null;
  alignRunResults: (runA: unknown, runB: unknown) => Array<{ id: string; question: string; textDiffers: boolean; a: unknown; b: unknown }>;
  compareSummaries: (a: unknown, b: unknown) => Array<{ key: string; kind: string; a: number | null; b: number | null; delta: number | null }>;
  describeRunSetup: (run: unknown) => string;
  formatShare: (value: number) => string;
  formatMetricValue: (kind: string, value: number) => string;
  rankText: (rank: number | null) => string;
};

let mod: EvalModule;

before(async () => {
  const stub = () => null;
  (globalThis as Record<string, unknown>).document = { getElementById: stub, querySelector: stub, querySelectorAll: () => [] };
  const url = pathToFileURL(path.resolve(process.cwd(), "admin", "js", "views", "evaluation.js")).href;
  mod = (await import(url)) as unknown as EvalModule;
});

async function contractSchema(name: string): Promise<Record<string, unknown>> {
  const text = await fs.readFile(path.resolve(process.cwd(), "docs", "openapi.yaml"), "utf8");
  const schemas = (parseDocument(text).toJS() as { components: { schemas: Record<string, { properties?: Record<string, unknown>; required?: string[] }> } }).components.schemas;
  return schemas[name] ?? {};
}

describe("evaluation buildOverridesPayload", () => {
  it("every control at 'as the collection' leaves the key out — the collection's own applies", () => {
    assert.deepEqual(mod.buildOverridesPayload({
      hybridSearch: "as", mmr: "as", rerankModel: "as",
      keywordWeight: "", rerankCandidates: "", rerankMinScore: "", mmrLambda: "", retrievalK: "", retrievalDistanceThreshold: "",
    }), {});
  });

  it("a tri-state at on or off sends the boolean", () => {
    assert.deepEqual(mod.buildOverridesPayload({ hybridSearch: "on", mmr: "off" }), { hybridSearch: true, mmr: false });
  });

  it("the reranker select sends null for off — the API's value for switching it off although the collection has one", () => {
    assert.deepEqual(mod.buildOverridesPayload({ rerankModel: "off" }), { rerankModel: null });
    assert.deepEqual(mod.buildOverridesPayload({ rerankModel: "some-model" }), { rerankModel: "some-model" });
  });

  it("a number field sends its number only when filled; a non-number is never sent", () => {
    assert.deepEqual(mod.buildOverridesPayload({ retrievalK: "8", keywordWeight: "" }), { retrievalK: 8 });
    assert.deepEqual(mod.buildOverridesPayload({ retrievalK: "abc" }), {});
    assert.deepEqual(mod.buildOverridesPayload({ mmrLambda: "0.4" }), { mmrLambda: 0.4 });
  });

  it("offers exactly the keys the API contract names on EvaluationOverrides", async () => {
    const schema = await contractSchema("EvaluationOverrides");
    const contractKeys = Object.keys(schema.properties ?? {}).sort();
    assert.ok(contractKeys.length > 0, "the contract names the overrides");
    assert.deepEqual([...mod.EVAL_SETTING_KEYS].sort(), contractKeys);
  });
});

describe("evaluation serializeQuestionRow", () => {
  it("keeps the id of a question the last GET returned — run comparison survives the edit", () => {
    const row = mod.serializeQuestionRow({ id: "q1", question: "  What?  ", expectFile: "a.md", expectContains: "x" });
    assert.deepEqual(row, { id: "q1", question: "What?", expectFile: "a.md", expectContains: "x" });
  });

  it("leaves the id out of a new row, so the server generates one", () => {
    assert.equal("id" in mod.serializeQuestionRow({ question: "What?", expectFile: "a.md" }), false);
  });

  it("empties become null, and a no-answer row nulls both — the API's shape rule", () => {
    assert.deepEqual(mod.serializeQuestionRow({ question: "Q", expectFile: "  ", expectContains: "" }),
      { question: "Q", expectFile: null, expectContains: null });
    assert.deepEqual(mod.serializeQuestionRow({ question: "Q", expectFile: "a.md", expectContains: "x", noAnswer: true }),
      { question: "Q", expectFile: null, expectContains: null });
  });
});

describe("evaluation diffRunSettings", () => {
  const base = {
    hybridSearch: true, keywordWeight: 1, rerankModel: null, rerankCandidates: null, rerankMinScore: null,
    mmr: false, mmrLambda: null, retrievalK: 4, retrievalDistanceThreshold: 1.5,
  };

  it("names the keys that differ, in the form's order", () => {
    const diff = mod.diffRunSettings(base, { ...base, retrievalK: 8, hybridSearch: false })!;
    assert.deepEqual(diff.map((row) => row.key), ["hybridSearch", "retrievalK"]);
    assert.equal(diff[0]!.a, true);
    assert.equal(diff[0]!.b, false);
  });

  it("is empty when the two runs searched alike", () => {
    assert.deepEqual(mod.diffRunSettings(base, { ...base }), []);
  });

  it("null and undefined are not a difference — both read as the default", () => {
    assert.deepEqual(mod.diffRunSettings({ ...base, keywordWeight: null }, { ...base, keywordWeight: undefined }), []);
    // but a real value against the default is a difference
    assert.equal(mod.diffRunSettings(base, { ...base, keywordWeight: null })!.length, 1);
  });

  it("null settings give null: the panel marks the run not comparable instead of guessing", () => {
    assert.equal(mod.diffRunSettings(null, base), null);
    assert.equal(mod.diffRunSettings(base, null), null);
  });
});

describe("evaluation alignRunResults", () => {
  const result = (id: string, question: string, rank: number | null) => ({
    id, question, expectFile: "a.md", expectContains: null,
    firstHitRank: rank, bestDistance: 0.5, hitWithinThreshold: true, hitVisible: true,
    correctlyRejected: null, passages: [], searchMs: 10, error: null,
  });

  it("aligns two runs per question id — the rank transition is one row", () => {
    const runA = { results: [result("q1", "One", 3), result("q2", "Two", null)] };
    const runB = { results: [result("q2", "Two", 2), result("q1", "One", 1)] };
    const rows = mod.alignRunResults(runA, runB);
    assert.equal(rows.length, 2);
    const q1 = rows.find((row) => row.id === "q1")!;
    assert.equal((q1.a as { firstHitRank: number }).firstHitRank, 3);
    assert.equal((q1.b as { firstHitRank: number }).firstHitRank, 1);
  });

  it("a question only one run has appears on its own side", () => {
    const runA = { results: [result("q1", "One", 1)] };
    const runB = { results: [result("q1", "One", 1), result("q3", "Three", 2)] };
    const rows = mod.alignRunResults(runA, runB);
    assert.equal(rows.length, 2);
    const added = rows.find((row) => row.id === "q3")!;
    assert.equal(added.a, null);
    assert.ok(added.b);
    const removed = mod.alignRunResults(runB, runA).find((row) => row.id === "q3")!;
    assert.equal(removed.b, null);
    assert.ok(removed.a);
  });

  it("the newer text wins for an edited question, and the difference is marked", () => {
    const runA = { results: [result("q1", "Old text", 1)] };
    const runB = { results: [result("q1", "New text", 1)] };
    const rows = mod.alignRunResults(runA, runB);
    assert.equal(rows[0]!.question, "New text");
    assert.equal(rows[0]!.textDiffers, true);
    const same = mod.alignRunResults(runA, { results: [result("q1", "Old text", 2)] });
    assert.equal(same[0]!.textDiffers, false);
  });

  it("keeps the first run's order, then what only the second has", () => {
    const runA = { results: [result("q2", "Two", 1), result("q1", "One", 1)] };
    const runB = { results: [result("q1", "One", 1), result("q3", "Three", 1)] };
    assert.deepEqual(mod.alignRunResults(runA, runB).map((row) => row.id), ["q2", "q1", "q3"]);
  });

  it("a run without results (running, failed) gives rows of the other side only", () => {
    const rows = mod.alignRunResults({ results: null }, { results: [result("q1", "One", 1)] });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.a, null);
  });
});

describe("evaluation compareSummaries", () => {
  const summary = {
    questionCount: 10, answerableCount: 8, hitAt1: 0.5, hitAt5: 0.75, mrr: 0.6,
    hitWithinThreshold: 0.6, hitVisible: 0.5, noAnswerCount: 2, correctlyRejected: 1,
    errorCount: 0, meanSearchMs: 100,
  };

  it("carries every metric the API contract requires on EvaluationSummary", async () => {
    const schema = await contractSchema("EvaluationSummary");
    const required = (schema.required ?? []) as string[];
    assert.ok(required.length > 0);
    const shown = mod.SUMMARY_METRICS.map(([key]) => key);
    // questionCount/answerableCount/noAnswerCount are the shares' denominators, read in the table's head;
    // every rate the run is judged by is a row of the comparison.
    for (const key of ["hitAt1", "hitAt5", "mrr", "hitWithinThreshold", "hitVisible", "correctlyRejected", "errorCount", "meanSearchMs"]) {
      assert.ok(required.includes(key), `${key} is in the contract`);
      assert.ok(shown.includes(key), `${key} is a comparison row`);
    }
  });

  it("the delta of a share is in percentage points, signed", () => {
    const rows = mod.compareSummaries(summary, { ...summary, hitAt1: 0.75 });
    const hit = rows.find((row) => row.key === "hitAt1")!;
    assert.equal(hit.delta, 0.25);
  });

  it("no summary yet gives null values, never a misleading zero", () => {
    const rows = mod.compareSummaries(null, null);
    assert.ok(rows.every((row) => row.a === null && row.b === null && row.delta === null));
  });
});

describe("evaluation display helpers", () => {
  it("describeRunSetup distinguishes runs: collection settings or the overrides in words", () => {
    assert.equal(mod.describeRunSetup({ overrides: null }), "collection settings");
    assert.equal(mod.describeRunSetup({ overrides: {} }), "collection settings");
    const text = mod.describeRunSetup({ overrides: { retrievalK: 8, rerankModel: null } });
    assert.ok(text.includes("8"), "the K override reads");
    assert.ok(text.includes("off"), "the reranker switched off reads");
  });

  it("shares read as percentages, an em dash when nothing was measured", () => {
    assert.equal(mod.formatShare(0.75), "75%");
    assert.equal(mod.formatShare(Number.NaN), "—");
    assert.equal(mod.formatMetricValue("ms", 123.7), "124 ms");
    assert.equal(mod.formatMetricValue("number", 0.6), "0.600");
    assert.equal(mod.rankText(1), "1");
    assert.equal(mod.rankText(null), "—");
  });
});
