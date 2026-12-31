import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { before, describe, it } from "node:test";
import { parseDocument } from "yaml";

// The panel modules are plain browser JavaScript; loaded by URL so the TypeScript check does not need
// declarations for them. state.js looks up the page's elements at import time, so a minimal `document`
// stands in for the browser while loading them.
let readingsToOverrides: (readings: Record<string, string>) => Record<string, unknown>;
let describeTrialOverrides: (overrides: Record<string, unknown> | null) => string;

before(async () => {
  const stub = () => null;
  (globalThis as Record<string, unknown>).document = { getElementById: stub, querySelector: stub, querySelectorAll: () => [] };
  const settingsUrl = pathToFileURL(path.resolve(process.cwd(), "admin", "js", "views", "playgroundSettings.js")).href;
  const playgroundUrl = pathToFileURL(path.resolve(process.cwd(), "admin", "js", "views", "playground.js")).href;
  ({ readingsToOverrides } = await import(settingsUrl) as {
    readingsToOverrides: (readings: Record<string, string>) => Record<string, unknown>;
  });
  ({ describeTrialOverrides } = await import(playgroundUrl) as {
    describeTrialOverrides: (overrides: Record<string, unknown> | null) => string;
  });
});

describe("playground settings readingsToOverrides", () => {
  it("reads only the keys the user set: 'as' and empty fields are absent, never sent", () => {
    assert.deepEqual(readingsToOverrides({
      hybridSearch: "as", mmr: "as", rerankModel: "as",
      keywordWeight: "", rerankCandidates: "", rerankMinScore: "", mmrLambda: "", retrievalK: "", retrievalDistanceThreshold: "",
    }), {});
  });

  it("a tri-state's on and off are real booleans — off is a value, not an absence", () => {
    assert.deepEqual(readingsToOverrides({ hybridSearch: "off", mmr: "on" }), { hybridSearch: false, mmr: true });
  });

  it("numbers become numbers; a non-number input is skipped rather than sent broken", () => {
    assert.deepEqual(readingsToOverrides({ retrievalK: "12", keywordWeight: "0.35", retrievalDistanceThreshold: "abc" }), {
      retrievalK: 12, keywordWeight: 0.35,
    });
  });

  it("the reranker's off is an explicit null (the feature off), a model id passes as it is", () => {
    assert.deepEqual(readingsToOverrides({ rerankModel: "off" }), { rerankModel: null });
    assert.deepEqual(readingsToOverrides({ rerankModel: "some-model-id" }), { rerankModel: "some-model-id" });
  });

  it("never produces a key the try endpoint would reject as unknown", async () => {
    // The contract's own list (docs/openapi.yaml EvaluationOverrides, which TrySearchRequest references): the
    // panel's keys are exactly those — "API first" — so a key the panel invented would fail here, not at runtime.
    const text = await fs.readFile(path.resolve(process.cwd(), "docs/openapi.yaml"), "utf8");
    const schemas = (parseDocument(text).toJS() as { components: { schemas: Record<string, { properties?: Record<string, unknown> }> } }).components.schemas;
    const contractKeys = Object.keys(schemas.EvaluationOverrides?.properties ?? {}).sort();
    assert.ok(contractKeys.length > 0, "the contract names the overrides' keys");
    const panelKeys = ["hybridSearch", "keywordWeight", "rerankModel", "rerankCandidates", "rerankMinScore", "mmr", "mmrLambda", "retrievalK", "retrievalDistanceThreshold"].sort();
    assert.deepEqual(panelKeys, contractKeys);
    // And every one of them is actually read out of the form's readings when set.
    const full = readingsToOverrides({
      hybridSearch: "on", keywordWeight: "0.5", rerankModel: "m", rerankCandidates: "30", rerankMinScore: "0.1",
      mmr: "on", mmrLambda: "0.7", retrievalK: "9", retrievalDistanceThreshold: "0.4",
    });
    assert.deepEqual(Object.keys(full).sort(), contractKeys);
  });
});

describe("playground describeTrialOverrides", () => {
  it("is empty for no trial, so a plain retrieve shows nothing", () => {
    assert.equal(describeTrialOverrides(null), "");
    assert.equal(describeTrialOverrides({}), "");
  });

  it("names the values in the panel's own labels, with booleans and null as on/off", () => {
    const text = describeTrialOverrides({ hybridSearch: false, retrievalK: 12, rerankModel: null, mmr: true });
    assert.match(text, /Hybrid search off/);
    assert.match(text, /Results per search \(K\) 12/);
    assert.match(text, /Reranker model off/);
    assert.match(text, /MMR diversity on/);
  });
});
