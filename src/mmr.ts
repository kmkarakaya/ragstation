import { maximalMarginalRelevance } from "@langchain/core/utils/math";

/** The lambda a collection's MMR uses when it does not set one: half relevance, half diversity. */
export const MMR_LAMBDA_DEFAULT = 0.5;
export const MMR_LAMBDA_MIN = 0;
export const MMR_LAMBDA_MAX = 1;

/** A collection's MMR settings, as retrieveSources takes them; present only when the collection has it on. */
export type MmrSettings = { lambda?: number | null };

/**
 * MMR on one search: applied, or not (vector order kept) and why. `candidates` is how many passages the pool
 * held, `selected` how many of them MMR picked (k, or the reranker's candidate count when both are on).
 */
export type MmrInfo = {
  applied: boolean;
  lambda: number;
  candidates: number;
  selected: number;
  reason?: "failed";
};

/**
 * Picks `count` of a pool's passages by Maximal Marginal Relevance (LangChain's implementation): the first pick is
 * the query's closest passage, each next one the best trade-off of closeness to the query (lambda) against
 * resemblance to the passages already picked (1 - lambda). Similarity is cosine over the passages' stored vectors —
 * the vectors the index itself was built with, read back from the store, so picking never re-embeds a passage.
 *
 * `poolVectors` aligns with the pool by index; null where a passage's vector could not be read. Such a passage
 * cannot take part in the trade-off and is not in the result (the caller appends it after the picks, so it is
 * not lost). Returns indexes into the pool, in pick order.
 */
export function mmrPickIndexes(input: {
  queryVector: number[];
  poolVectors: (number[] | null)[];
  lambda: number;
  count: number;
}): number[] {
  const withVectors: Array<{ poolIndex: number; vector: number[] }> = [];
  input.poolVectors.forEach((vector, poolIndex) => {
    if (vector) withVectors.push({ poolIndex, vector });
  });
  if (withVectors.length === 0 || input.count <= 0) return [];
  const picked = maximalMarginalRelevance(
    input.queryVector,
    withVectors.map((entry) => entry.vector),
    input.lambda,
    Math.min(input.count, withVectors.length),
  );
  return picked.map((index: number) => withVectors[index]!.poolIndex);
}
