import { MAX_RETRIEVAL_K } from "../config.js";
import { KEYWORD_WEIGHT_MAX, KEYWORD_WEIGHT_MIN } from "../keywordIndex/index.js";
import { MMR_LAMBDA_MAX, MMR_LAMBDA_MIN } from "../mmr.js";
import { builtinRerankModelIds, MAX_RERANK_CANDIDATES, MIN_RERANK_CANDIDATES } from "../reranking/models.js";
import type { RagCollection } from "../collections/types.js";
import type { EvalOverrides } from "./types.js";


/**
 * Validates the overrides of an evaluation run against the same ranges a collection's settings carry. Returns
 * the reason text of the first violation, null when the object is a valid EvalOverrides. The keys are the
 * collection's own field names, so a panel can send the settings row it already shows.
 */
export function validateEvalOverrides(raw: unknown): { overrides: EvalOverrides; error: null } | { overrides: null; error: string } {
  if (raw === undefined || raw === null) return { overrides: {}, error: null };
  if (typeof raw !== "object" || Array.isArray(raw)) return { overrides: null, error: "overrides must be an object" };
  const input = raw as Record<string, unknown>;
  const known = new Set([
    "hybridSearch", "keywordWeight", "rerankModel", "rerankCandidates", "rerankMinScore",
    "mmr", "mmrLambda", "retrievalK", "retrievalDistanceThreshold",
  ]);
  for (const key of Object.keys(input)) {
    if (!known.has(key)) return { overrides: null, error: `unknown override: ${key}` };
  }
  const out: EvalOverrides = {};
  const bool = (key: "hybridSearch" | "mmr"): string | null => {
    if (input[key] === undefined) return null;
    if (typeof input[key] !== "boolean") return `${key} must be a boolean`;
    out[key] = input[key] as boolean;
    return null;
  };
  const num = (key: keyof EvalOverrides, min: number, max: number, int = false, nullable = true): string | null => {
    const value = input[key as string];
    if (value === undefined) return null;
    if (value === null) {
      if (!nullable) return `${key} must not be null`;
      (out as Record<string, unknown>)[key] = null;
      return null;
    }
    if (typeof value !== "number" || !Number.isFinite(value)) return `${key} must be a number`;
    if (int && !Number.isInteger(value)) return `${key} must be an integer`;
    if (value < min || value > max) return `${key} must be between ${min} and ${max}`;
    (out as Record<string, unknown>)[key] = value;
    return null;
  };
  for (const check of [bool("hybridSearch"), bool("mmr")]) if (check) return { overrides: null, error: check };
  for (const check of [
    num("keywordWeight", KEYWORD_WEIGHT_MIN, KEYWORD_WEIGHT_MAX),
    num("rerankCandidates", MIN_RERANK_CANDIDATES, MAX_RERANK_CANDIDATES, true),
    num("rerankMinScore", 0, 1),
    num("mmrLambda", MMR_LAMBDA_MIN, MMR_LAMBDA_MAX),
    num("retrievalK", 1, MAX_RETRIEVAL_K, true, false),
    num("retrievalDistanceThreshold", 0, Number.MAX_SAFE_INTEGER, false, false),
  ]) if (check) return { overrides: null, error: check };
  if (input.rerankModel !== undefined) {
    if (input.rerankModel !== null && (typeof input.rerankModel !== "string" || !builtinRerankModelIds().includes(input.rerankModel))) {
      return { overrides: null, error: `rerankModel must be one of: ${builtinRerankModelIds().join(", ")}, or null (reranker off)` };
    }
    out.rerankModel = input.rerankModel as string | null;
  }
  return { overrides: out, error: null };
}

/**
 * The effective search settings of one run: the collection's own, with the run's overrides laid over them, in
 * the shape searchCollection threads into retrieveSources. Overrides never change the embedding — that is the
 * index's, not the search's.
 */
export function effectiveSearchSettings(
  collection: RagCollection,
  overrides: EvalOverrides,
): {
  hybridSearch: boolean;
  keywordWeight: number | null;
  rerankModel: string | null;
  rerankCandidates: number | null;
  rerankMinScore: number | null;
  mmr: boolean;
  mmrLambda: number | null;
  retrievalK: number;
  retrievalDistanceThreshold: number;
} {
  // Only an absent key falls back to the collection's own: an explicit null is a value — the default weight, or
  // the feature off (a run can switch the reranker off even when the collection has one), so nulls are never
  // folded into undefined.
  const pick = <T>(override: T | undefined, own: T): T => (override === undefined ? own : override);
  return {
    hybridSearch: pick(overrides.hybridSearch, collection.hybridSearch),
    keywordWeight: pick<number | null>(overrides.keywordWeight, collection.keywordWeight ?? null),
    rerankModel: pick<string | null>(overrides.rerankModel, collection.rerankModel ?? null),
    rerankCandidates: pick<number | null>(overrides.rerankCandidates, collection.rerankCandidates ?? null),
    rerankMinScore: pick<number | null>(overrides.rerankMinScore, collection.rerankMinScore ?? null),
    mmr: pick(overrides.mmr, collection.mmr),
    mmrLambda: pick<number | null>(overrides.mmrLambda, collection.mmrLambda ?? null),
    retrievalK: pick(overrides.retrievalK, collection.retrievalK),
    retrievalDistanceThreshold: pick(overrides.retrievalDistanceThreshold, collection.retrievalDistanceThreshold),
  };
}
