import { randomUUID } from "node:crypto";
import type { ResolvedConfig } from "../config.js";
import type { CollectionRegistry, RagCollection } from "../collections/types.js";
import { activeEmbeddingTarget } from "../embeddings/index.js";
import { resolveEmbeddingTarget } from "../embeddings/services.js";
import { HttpError } from "../http/errors.js";
import type { RequestContext } from "../http/requestContext.js";
import type { KeywordIndex } from "../keywordIndex/store.js";
import { RagQueryError, retrieveSources, vectorStoreErrorToRagQueryError, type RetrievalResult } from "../rag.js";
import type { VectorStoreAdapter } from "../vectorStores/types.js";
import { measureQuestion, summarizeResults } from "./measure.js";
import { effectiveSearchSettings } from "./overrides.js";
import type { EvalOverrides, EvalQuestionResult, EvalRun } from "./types.js";

/**
 * The evaluation runner: executes one run at a time in the background (the questions' searches share the
 * embedding scheduler with live traffic, and a run of many questions takes minutes), like the retrieval-model
 * tests. A run is a row in the registry from the moment it is created, so a client polls it; the process dying
 * mid-run leaves the row running, which the startup sweep (interruptRunningEvalRuns) marks interrupted — a run
 * is never half-finished silently. The row is also how a run is stopped: before each question the runner reads
 * it, and goes no further when it is gone (the collection was deleted) or no longer running (the server is
 * shutting down). A re-index that swaps the collection's index fails the run: its numbers would mix two indexes,
 * and the old one is deleted after its retention.
 *
 * Every question searches through the real retrieval path (retrieveSources, the same function `/retrieve`
 * uses) against the collection's active index, with the run's settings laid over the collection's own — so what
 * is measured is what users of the collection would get, not a reimplementation.
 */

export type EvalRunnerDeps = {
  registry: CollectionRegistry;
  runtimeConfig: ResolvedConfig;
  keywordIndex?: KeywordIndex;
  vectorStoreAdapter?: VectorStoreAdapter;
  /** The search itself (tests inject a fake — it may leave out timings); defaults to retrieveSources. */
  retrieve?: (question: string, options: Parameters<typeof retrieveSources>[1]) => Promise<RetrievalResult>;
  /** Serializes runs: tests inject direct execution. */
  enqueue?: (work: () => Promise<void>) => void;
};

/**
 * One in-process queue for the whole server: evaluation searches share the embedding scheduler with live traffic
 * anyway, so runs search one after another, never concurrently. Module-level — a fresh chain per run would not
 * serialize anything.
 */
let evalRunTail: Promise<void> = Promise.resolve();
function defaultEnqueue(work: () => Promise<void>): void {
  evalRunTail = evalRunTail.then(work).catch((error) => {
    console.error("[evaluation] a run failed outside its own error handling:", error);
  });
}

/**
 * Creates the run row with a snapshot of the collection's current evaluation questions and starts the search
 * in the background. Returns the run as created; the caller answers it and the client polls for progress.
 * Throws when the collection has no questions, no active index or a run that has not finished (one per
 * collection, which also bounds the queue).
 */
export async function startEvalRun(
  deps: EvalRunnerDeps,
  input: {
    collection: RagCollection;
    context: RequestContext;
    overrides: EvalOverrides | null;
  },
): Promise<EvalRun> {
  const { collection, context } = input;
  const questions = await deps.registry.listEvalQuestions(context, collection.id);
  if (questions.length === 0) {
    throw new EvalRunRefusedError("no_questions", "The collection has no evaluation questions. Write them first (PUT .../evaluation/questions).");
  }
  if (!collection.activePhysicalCollection) {
    throw new EvalRunRefusedError("never_indexed", "The collection was never indexed. Index it first.");
  }
  const run: EvalRun = {
    id: randomUUID(),
    collectionId: collection.id,
    status: "running",
    overrides: input.overrides,
    questions,
    progressDone: 0,
    progressTotal: questions.length,
    summary: null,
    results: null,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };
  try {
    await deps.registry.createEvalRun({ ...run, tenantId: context.tenantId });
  } catch (error) {
    // The registry's partial unique index: one running run per collection.
    if ((error as { code?: unknown }).code === "SQLITE_CONSTRAINT_UNIQUE") {
      throw new EvalRunRefusedError("run_active", "An evaluation run of this collection has not finished yet. Wait for it.");
    }
    throw error;
  }
  (deps.enqueue ?? defaultEnqueue)(() => executeEvalRun(deps, input, run));
  return run;
}

/** A reason a run stopped that may be shown to the client (other errors can carry paths or SQL). */
class EvalRunFailure extends Error {}

/**
 * A live search whose reranker, keyword search or MMR could not run answers in plain vector order. A run must not:
 * its numbers would stand for settings that were never measured.
 */
function assertRequestedStepsRan(search: RetrievalResult): void {
  if (search.rerank && !search.rerank.applied) {
    throw new EvalRunFailure(`The reranker did not run (${search.rerank.reason}). Start the run again once it is ready, or set the override rerankModel to null.`);
  }
  // no_terms: the question has no word to search for, which a live search of it has not either.
  if (search.keyword && !search.keyword.applied && search.keyword.reason !== "no_terms") {
    throw new EvalRunFailure(`The keyword search did not run (${search.keyword.reason}). Re-index the collection, or set the override hybridSearch to false.`);
  }
  if (search.mmr && !search.mmr.applied) {
    throw new EvalRunFailure("MMR could not be applied. Start the run again, or set the override mmr to false.");
  }
}

/** The run could not start, with the reason a client can act on (mapped to a 409 by the route). */
export class EvalRunRefusedError extends Error {
  constructor(
    public readonly code: "no_questions" | "never_indexed" | "run_active",
    message: string,
  ) {
    super(message);
  }
}

async function executeEvalRun(
  deps: EvalRunnerDeps,
  input: { collection: RagCollection; context: RequestContext; overrides: EvalOverrides | null },
  run: EvalRun,
): Promise<void> {
  const { collection, context } = input;
  const stillWanted = async () => (await deps.registry.getEvalRun(context, collection.id, run.id))?.status === "running";
  const readCollection = () => deps.registry.getVisibleCollection(context, collection.id);
  let physicalCollection = collection.activePhysicalCollection!;
  try {
    if (!(await stillWanted())) return;
    // The index measured is the one active when the run's turn comes (it may have waited behind other runs); the
    // search settings are the ones of the moment the run was started.
    const indexed = await readCollection();
    if (!indexed?.activePhysicalCollection) throw new EvalRunFailure("The collection has no active index any more.");
    physicalCollection = indexed.activePhysicalCollection;
    const embedding = await resolveEmbeddingTarget({
      registry: deps.registry,
      runtimeConfig: deps.runtimeConfig,
      context,
      target: activeEmbeddingTarget(indexed),
    });
    const settings = effectiveSearchSettings(collection, input.overrides ?? {});
    const results: EvalQuestionResult[] = [];
    for (const question of run.questions) {
      if (!(await stillWanted())) return;
      if ((await readCollection())?.activePhysicalCollection !== indexed.activePhysicalCollection) {
        throw new EvalRunFailure("The collection was re-indexed while the run was going. Start the run again.");
      }
      const startedAt = Date.now();
      const search = await (deps.retrieve ?? retrieveSources)(question.question, {
        collectionId: collection.id,
        collectionName: indexed.activePhysicalCollection,
        k: settings.retrievalK,
        runtimeConfig: deps.runtimeConfig,
        embeddingProvider: embedding.provider,
        embeddingModel: embedding.model,
        embeddingTarget: embedding,
        retrievalDistanceThreshold: settings.retrievalDistanceThreshold,
        ...(settings.mmr ? { mmr: { lambda: settings.mmrLambda ?? undefined } } : {}),
        ...(settings.rerankModel
          ? { rerank: { model: settings.rerankModel, candidates: settings.rerankCandidates ?? undefined, minScore: settings.rerankMinScore ?? undefined } }
          : {}),
        ...(settings.hybridSearch ? { hybrid: { weight: settings.keywordWeight ?? null } } : {}),
        keywordIndex: deps.keywordIndex,
        vectorStoreAdapter: deps.vectorStoreAdapter,
        context,
        collectionVerified: true,
      });
      assertRequestedStepsRan(search);
      const passages = search.sources.flatMap((source) =>
        source.sourcePath === undefined || source.distanceScore === undefined
          ? []
          : [{ sourcePath: source.sourcePath, content: source.content, distance: source.distanceScore }],
      );
      const elapsed = (search as { timings?: { totalMs?: number } }).timings?.totalMs ?? Date.now() - startedAt;
      results.push(measureQuestion(question, passages, settings.retrievalDistanceThreshold, Math.round(elapsed), search.nearestLeftOutDistance));
      await deps.registry.updateEvalRunProgress({ id: run.id, progressDone: results.length });
    }
    await deps.registry.finishEvalRun({ id: run.id, status: "done", summary: summarizeResults(results), results });
  } catch (caught) {
    // As a request answers them: a store that cannot be reached or lost the index has its own words.
    const error = vectorStoreErrorToRagQueryError(caught, { stage: "during-request", collectionName: physicalCollection }) ?? caught;
    const message = error instanceof EvalRunFailure || error instanceof RagQueryError || error instanceof HttpError
      ? error.message
      : "The run failed with an internal error; the server log has the details.";
    console.error(`[evaluation] run ${run.id} failed:`, error);
    await deps.registry.finishEvalRun({ id: run.id, status: "failed", error: message }).catch((finishError) => {
      console.error(`[evaluation] run ${run.id}: recording the failure failed too:`, finishError);
    });
  }
}
