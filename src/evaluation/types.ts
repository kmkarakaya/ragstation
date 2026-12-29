/**
 * Evaluation on your own documents: the types. A collection carries a set of evaluation questions (what a user
 * would ask, and which document should answer it); an evaluation run searches every question through the real
 * retrieval path — the same retrieveSources a live `/retrieve` uses — against the collection's active index, and
 * measures how often the right passage would have been found. Runs can override the query-time search settings
 * (hybrid weight, reranker, MMR, k, the distance threshold), so two runs of one question set answer "which
 * setting suits this collection best" — the roadmap's evaluation item. What a run never changes: the embedding —
 * queries must use the model the active index was built with, so comparing embedding models is out of the run's
 * shape (it would need a second index, not a second search).
 */

/**
 * How many runs of one collection are kept, so they can be compared: starting one more sheds the oldest finished
 * run. A run holds up to every question's passages, so without a bound the registry would grow with each run.
 */
export const MAX_EVAL_RUNS_KEPT = 50;

/** One evaluation question of a collection. */
export type EvalQuestion = {
  /** Stable within the collection (client-given or generated), so runs can be compared per question. */
  id: string;
  question: string;
  /**
   * The document that should answer the question, as the documents listing names it (the file name, or the
   * folder-relative path of a folder collection). Null: a no-answer question — the documents hold no answer and
   * the run measures whether the search correctly keeps everything beyond the distance threshold.
   */
  expectFile: string | null;
  /**
   * A phrase the answering passage carries (case-insensitive, whitespace-normalised), the same rule as the
   * retrieval evaluation's. Null: being in the right file is enough — weaker, and the only shape a no-answer
   * question takes.
   */
  expectContains: string | null;
};

/** The query-time search settings a run may override; absent keys keep the collection's own values. */
export type EvalOverrides = {
  hybridSearch?: boolean;
  keywordWeight?: number | null;
  rerankModel?: string | null;
  rerankCandidates?: number | null;
  rerankMinScore?: number | null;
  mmr?: boolean;
  mmrLambda?: number | null;
  retrievalK?: number;
  retrievalDistanceThreshold?: number;
};

/** What one question did in one run. */
export type EvalQuestionResult = {
  id: string;
  question: string;
  expectFile: string | null;
  expectContains: string | null;
  /** 1-based rank of the first hit among the k passages; null when none hit. */
  firstHitRank: number | null;
  /** The best passage's distance, hit or not — for the threshold question. */
  bestDistance: number | null;
  /** A hit lay within the distance threshold (what a real query would pass on). */
  hitWithinThreshold: boolean;
  /** No-answer questions only: every passage stayed beyond the threshold — the correct rejection. */
  correctlyRejected: boolean | null;
  /** The first passages, short form: file, distance, hit — for the detail view. */
  passages: Array<{ sourcePath: string; distance: number; hit: boolean }>;
  /** Milliseconds the search took (timings.totalMs of the retrieval). */
  searchMs: number;
};

/** The summary line of a finished run. */
export type EvalSummary = {
  questionCount: number;
  answerableCount: number;
  /** Share of answerable questions whose first hit is rank 1 / within the first 5. */
  hitAt1: number | null;
  hitAt5: number | null;
  /** Mean reciprocal rank over the answerable questions. */
  mrr: number | null;
  /** Share of answerable questions with a hit inside the distance threshold. */
  hitWithinThreshold: number | null;
  noAnswerCount: number;
  /** Share of no-answer questions correctly rejected. */
  correctlyRejected: number | null;
  meanSearchMs: number;
};

export type EvalRunStatus = "running" | "done" | "failed" | "interrupted";

/** One evaluation run, as the registry stores it. */
export type EvalRun = {
  id: string;
  collectionId: string;
  status: EvalRunStatus;
  /** The overrides the run searched with; null = the collection's own settings. */
  overrides: EvalOverrides | null;
  /** The questions exactly as they ran (a snapshot: later edits do not rewrite history). */
  questions: EvalQuestion[];
  progressDone: number;
  progressTotal: number;
  summary: EvalSummary | null;
  results: EvalQuestionResult[] | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
};
