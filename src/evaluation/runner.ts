import { randomUUID } from "node:crypto";
import type { ResolvedConfig } from "../config.js";
import { collectionSearchSettings, searchCollection } from "../collections/searchCollection.js";
import type { CollectionRegistry, RagCollection } from "../collections/types.js";
import { activeEmbeddingTarget } from "../embeddings/index.js";
import { resolveEmbeddingTarget } from "../embeddings/services.js";
import { HttpError } from "../http/errors.js";
import type { RequestContext } from "../http/requestContext.js";
import type { KeywordIndex } from "../keywordIndex/store.js";
import { RagQueryError, retrieveSources, vectorStoreErrorToRagQueryError, type RetrievalResult } from "../rag.js";
import { DEFAULT_RERANK_CANDIDATES } from "../reranking/models.js";
import type { VectorStoreAdapter } from "../vectorStores/types.js";
import { resolveRerankRunner } from "../reranking/services.js";
import { erroredQuestionResult, measureQuestion, summarizeResults } from "./measure.js";
import { effectiveSearchSettings } from "./overrides.js";
import { EVAL_CONSECUTIVE_ERROR_LIMIT, EVAL_MEASURE_DEPTH, type EvalOverrides, type EvalQuestionResult, type EvalRun } from "./types.js";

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
    // The settings the run searches with, snapshotted now: the collection may be edited while the run waits in
    // the queue, and two runs are compared by what they searched with — not by what the collection looks like today.
    settings: effectiveSearchSettings(collection, input.overrides ?? {}),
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

/** A reason one question could not be searched that may be shown to the client. */
class EvalQuestionFailure extends Error {}

/**
 * A live search whose reranker, keyword search or MMR could not run answers in plain vector order. A run must not:
 * its numbers would stand for settings that were never measured.
 */
function assertRequestedStepsRan(search: RetrievalResult): void {
  if (search.rerank && !search.rerank.applied) {
    // A full queue or a slow answer passes: the question errored, not the settings.
    if (search.rerank.reason === "busy" || search.rerank.reason === "timeout") {
      throw new EvalQuestionFailure(`The reranker did not answer this question in time (${search.rerank.reason}).`);
    }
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
    // Two searches per question. The measured one goes deeper than the settings show and has no distance
    // threshold: hit@1/hit@5/MRR are properties of the ordering (so two runs compare like with like, whatever
    // their k), and hitWithinThreshold is applied in measureQuestion — measured inside the search it could only
    // restate "something came back". The live one is the search /retrieve makes with the run's settings, and
    // hitVisible and correctlyRejected are read from it: a live search applies the threshold before MMR and the
    // reranker and sizes its candidate pools by k, which no arithmetic on the deep ordering reproduces.
    // With a reranker the measured depth is its pool, as a live search sizes it: a deeper k would widen the pool
    // and hide what rerankCandidates does. A pool holds at least 5, so hit@5 stays hit@5.
    // A collection reranking through an external service is measured through it too — never silently in vector
    // order — when the run searches with the collection's own reranker. An override switching the model switches
    // the measurement to the built-in reranker, as the override's promise is. The searched object carries the
    // service only then, so both searches — the measured one (given the runner below) and the live one (whose
    // searchCollection resolves it from the registry) — rerank the same way.
    const useExternalRerank = Boolean(settings.rerankModel
      && settings.rerankModel === collection.rerankModel
      && collection.rerankServiceId);
    const evalRerankRunner = useExternalRerank
      ? await resolveRerankRunner({ registry: deps.registry, context, serviceId: collection.rerankServiceId! })
      : undefined;
    const measureK = settings.rerankModel
      ? Math.max(settings.rerankCandidates ?? DEFAULT_RERANK_CANDIDATES, settings.retrievalK)
      : Math.max(EVAL_MEASURE_DEPTH, settings.retrievalK);
    // Neighbouring passages add context around the passages found and never change them.
    const searched: RagCollection = { ...indexed, ...settings, rerankModel: settings.rerankModel ?? undefined,
      rerankCandidates: settings.rerankCandidates ?? undefined, rerankMinScore: settings.rerankMinScore ?? undefined, neighbourPassages: false,
      rerankServiceId: useExternalRerank ? collection.rerankServiceId : undefined };
    const passagesOf = (search: RetrievalResult) => {
      assertRequestedStepsRan(search);
      return search.sources.flatMap((source) =>
        source.sourcePath === undefined || source.distanceScore === undefined
          ? []
          : [{ sourcePath: source.sourcePath, content: source.content, distance: source.distanceScore }],
      );
    };
    const retrieve = deps.retrieve ?? retrieveSources;
    const results: EvalQuestionResult[] = [];
    let consecutiveErrors = 0;
    for (const question of run.questions) {
      if (!(await stillWanted())) return;
      if ((await readCollection())?.activePhysicalCollection !== indexed.activePhysicalCollection) {
        throw new EvalRunFailure("The collection was re-indexed while the run was going. Start the run again.");
      }
      try {
        const measured = passagesOf(await retrieve(question.question, {
          collectionId: collection.id,
          collectionName: indexed.activePhysicalCollection,
          k: measureK,
          runtimeConfig: deps.runtimeConfig,
          embeddingProvider: embedding.provider,
          embeddingModel: embedding.model,
          embeddingTarget: embedding,
          retrievalDistanceThreshold: Number.MAX_SAFE_INTEGER,
          ...collectionSearchSettings(searched),
          keywordIndex: deps.keywordIndex,
          vectorStoreAdapter: deps.vectorStoreAdapter,
          context,
          collectionVerified: true,
          ...(evalRerankRunner ? { rerankRunner: evalRerankRunner } : {}),
        }));
        const startedAt = Date.now();
        const { result: live } = await searchCollection(question.question, {
          collection: searched,
          embedding,
          runtimeConfig: deps.runtimeConfig,
          context,
          keywordIndex: deps.keywordIndex,
          vectorStoreAdapter: deps.vectorStoreAdapter,
          retrieve,
          registry: deps.registry,
        });
        const elapsed = (live as { timings?: { totalMs?: number } }).timings?.totalMs ?? Date.now() - startedAt;
        results.push(measureQuestion(question, measured, passagesOf(live), settings.retrievalDistanceThreshold, Math.round(elapsed)));
        consecutiveErrors = 0;
      } catch (caught) {
        // A step that cannot run (assertRequestedStepsRan) is not the question's fault: the run's numbers would
        // stand for settings that were never measured, so the run fails.
        if (caught instanceof EvalRunFailure) throw caught;
        // One question that cannot be searched is not a miss and never fails the run: it is recorded with its
        // error and left out of the shares. What fails the run is evidence the breakage is not the question's:
        // several in a row, or nothing measured at all (checked after the loop).
        const message = presentableError(caught, physicalCollection);
        console.error(`[evaluation] run ${run.id}, question ${question.id}:`, caught);
        results.push(erroredQuestionResult(question, message));
        consecutiveErrors += 1;
        if (consecutiveErrors >= EVAL_CONSECUTIVE_ERROR_LIMIT) {
          throw new EvalRunFailure(`${EVAL_CONSECUTIVE_ERROR_LIMIT} questions in a row could not be searched, so the run stops here. The last: ${message}`);
        }
      }
      await deps.registry.updateEvalRunProgress({ id: run.id, progressDone: results.length });
    }
    const firstError = results.find((result) => result.error !== null)?.error;
    if (results.length > 0 && results.every((result) => result.error !== null)) {
      throw new EvalRunFailure(`No question of the run could be searched. The first error: ${firstError}`);
    }
    await deps.registry.finishEvalRun({ id: run.id, status: "done", summary: summarizeResults(results), results });
  } catch (caught) {
    const message = presentableError(caught, physicalCollection);
    console.error(`[evaluation] run ${run.id} failed:`, caught);
    await deps.registry.finishEvalRun({ id: run.id, status: "failed", error: message }).catch((finishError) => {
      console.error(`[evaluation] run ${run.id}: recording the failure failed too:`, finishError);
    });
  }
}

/**
 * The words a run or a question may fail with in front of a client: the domain errors' own messages, and a
 * generic sentence for anything internal (it can carry paths or SQL — the server log has the details).
 */
function presentableError(caught: unknown, physicalCollection: string): string {
  // As a request answers them: a store that cannot be reached or lost the index has its own words.
  const error = vectorStoreErrorToRagQueryError(caught, { stage: "during-request", collectionName: physicalCollection }) ?? caught;
  return error instanceof EvalRunFailure || error instanceof EvalQuestionFailure || error instanceof RagQueryError || error instanceof HttpError
    ? error.message
    : "An internal error; the server log has the details.";
}
