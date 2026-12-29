import type { NextFunction, Request, RequestHandler, Response, Router } from "express";
import { z } from "zod";
import type { CollectionRegistry, RagCollection } from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { validateEvalOverrides } from "../evaluation/overrides.js";
import { EvalRunRefusedError, startEvalRun, type EvalRunnerDeps } from "../evaluation/runner.js";
import type { EvalQuestion, EvalRun } from "../evaluation/types.js";
import { hasAdminCapability, type AdminRole } from "./adminAuth.js";
import { HttpError } from "./errors.js";
import type { RequestContext } from "./requestContext.js";

/**
 * Evaluation of a collection's retrieval against the owner's own documents
 * (/v1/admin/collections/:id/evaluation/...): a question set (question, the document the answer is in, a phrase
 * the answer must contain) kept per collection, and runs that search every question through the real retrieval
 * path and measure hit@1/hit@5/MRR — the number a retrieval-settings change is judged by, instead of a feeling.
 *
 * Runs are asynchronous: POST starts one and answers it in status running; the client polls GET .../runs/:runId
 * (progress.done/total, then status done with the summary and per-question results, or failed with the error).
 */

export const MAX_EVAL_QUESTIONS = 200;
export const MAX_EVAL_QUESTION_LENGTH = 1000;
export const MAX_EVAL_PHRASE_LENGTH = 500;
/** A file name, or a folder-relative path of a folder collection. */
export const MAX_EVAL_FILE_LENGTH = 1000;

const questionInputSchema = z.strictObject({
  question: z.string().trim().min(1).max(MAX_EVAL_QUESTION_LENGTH),
  /** The document the answer is expected in (as GET .../files names it); null: a no-answer question. */
  expectFile: z.string().trim().min(1).max(MAX_EVAL_FILE_LENGTH).nullable(),
  /** A passage of it the answer must contain; null: being in the right file is enough. Must be null for no-answer questions. */
  expectContains: z.string().trim().min(1).max(MAX_EVAL_PHRASE_LENGTH).nullable(),
});

const replaceQuestionsSchema = z.strictObject({
  questions: z.array(questionInputSchema).max(MAX_EVAL_QUESTIONS),
});

const startRunSchema = z.strictObject({
  /** Retrieval settings to use instead of the collection's own for this run; absent = the collection's own. */
  overrides: z.unknown().optional(),
});

export type EvaluationRouteDeps = Pick<
  EvalRunnerDeps,
  "registry" | "runtimeConfig" | "keywordIndex" | "vectorStoreAdapter" | "retrieve" | "enqueue"
> & {
  registry: CollectionRegistry;
  runtimeConfig: ResolvedConfig;
  requireVisibleCollection: (context: RequestContext, collectionId: string) => Promise<RagCollection>;
};

function serializeQuestion(question: EvalQuestion) {
  return {
    id: question.id,
    question: question.question,
    expectFile: question.expectFile,
    expectContains: question.expectContains,
  };
}

function serializeRun(run: EvalRun, { results = false }: { results?: boolean } = {}) {
  return {
    id: run.id,
    collectionId: run.collectionId,
    status: run.status,
    overrides: run.overrides,
    progress: { done: run.progressDone, total: run.progressTotal },
    summary: run.summary,
    ...(results && run.results ? { results: run.results } : {}),
    error: run.error,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
  };
}

export function registerEvaluationRoutes(
  router: Router,
  deps: EvaluationRouteDeps,
  options: { middleware: RequestHandler[] },
) {
  const context = (res: Response) => res.locals.requestContext as RequestContext;
  // Besides the admin route guard: only a session whose role may evaluate collections gets past (fail closed).
  const requireEvaluate: RequestHandler = (_req: Request, res: Response, next: NextFunction) => {
    const role = (res.locals.adminSession as { role?: AdminRole } | undefined)?.role;
    if (role && hasAdminCapability(role, "evaluateCollection")) return next();
    next(new HttpError(403, "FORBIDDEN", "Admin role does not allow this operation."));
  };
  const readMiddleware = options.middleware;
  const writeMiddleware = [...options.middleware, requireEvaluate];

  function parse<T>(schema: z.ZodType<T, unknown>, body: unknown, message: string): T {
    const parsed = schema.safeParse(body ?? {});
    if (!parsed.success) throw new HttpError(400, "INVALID_REQUEST_BODY", message, { issues: parsed.error.issues });
    return parsed.data;
  }

  async function requireCollection(res: Response, collectionId: string): Promise<RagCollection> {
    const collection = await deps.requireVisibleCollection(context(res), collectionId);
    res.locals.collectionId = collection.id;
    return collection;
  }

  router.get("/collections/:collectionId/evaluation/questions", ...readMiddleware, async (req, res, next) => {
    try {
      const collection = await requireCollection(res, req.params.collectionId as string);
      const questions = await deps.registry.listEvalQuestions(context(res), collection.id);
      res.setHeader("Cache-Control", "no-store");
      res.json({ questions: questions.map(serializeQuestion) });
    } catch (error) {
      next(error);
    }
  });

  router.put("/collections/:collectionId/evaluation/questions", ...writeMiddleware, async (req, res, next) => {
    try {
      const input = parse(replaceQuestionsSchema, req.body, "Invalid evaluation questions");
      const collection = await requireCollection(res, req.params.collectionId as string);
      // The shape rule of the types: a no-answer question has no passage to expect (there is nothing to hit).
      // The message names the question by its position: it goes into the audit row, and a question's text is
      // personal data the audit log only keeps with the setting auditQuestionText.
      for (const [index, question] of input.questions.entries()) {
        if (question.expectFile === null && question.expectContains !== null) {
          throw new HttpError(400, "INVALID_REQUEST_BODY",
            `A question without an expected file cannot expect a passage (questions[${index}]): expectContains must be null for a no-answer question.`);
        }
      }
      // The questions the set is replaced with: their order is the array order, ids are new (a run snapshot keeps
      // its own copy, so a replaced set never reaches into a past or running run).
      const questions: EvalQuestion[] = input.questions.map((question, index) => ({
        id: `${collection.id}-${Date.now().toString(36)}-${index}`,
        question: question.question,
        expectFile: question.expectFile,
        expectContains: question.expectContains,
      }));
      await deps.registry.replaceEvalQuestions({ tenantId: context(res).tenantId, collectionId: collection.id, questions });
      res.locals.auditDetails = { evaluationQuestionCount: questions.length };
      res.setHeader("Cache-Control", "no-store");
      res.json({ questions: questions.map(serializeQuestion) });
    } catch (error) {
      next(error);
    }
  });

  router.post("/collections/:collectionId/evaluation/runs", ...writeMiddleware, async (req, res, next) => {
    try {
      const input = parse(startRunSchema, req.body ?? {}, "Invalid evaluation run request");
      let overrides = null;
      if (input.overrides !== undefined) {
        const validation = validateEvalOverrides(input.overrides);
        if (validation.error) throw new HttpError(400, "INVALID_REQUEST_BODY", validation.error);
        // Nothing overridden is the same as no overrides: the run row and the answer say null.
        overrides = Object.keys(validation.overrides!).length > 0 ? validation.overrides : null;
      }
      const collection = await requireCollection(res, req.params.collectionId as string);
      const run = await startEvalRun(deps, { collection, context: context(res), overrides });
      res.locals.auditDetails = { evaluationRunId: run.id, evaluationQuestionCount: run.progressTotal };
      res.setHeader("Cache-Control", "no-store");
      res.status(201).json({ run: serializeRun(run) });
    } catch (error) {
      if (error instanceof EvalRunRefusedError) {
        next(new HttpError(409, "EVALUATION_RUN_REFUSED", error.message, { reason: error.code }));
        return;
      }
      next(error);
    }
  });

  router.get("/collections/:collectionId/evaluation/runs", ...readMiddleware, async (req, res, next) => {
    try {
      const collection = await requireCollection(res, req.params.collectionId as string);
      const runs = await deps.registry.listEvalRuns(context(res), collection.id);
      res.setHeader("Cache-Control", "no-store");
      res.json({ runs: runs.map((run) => serializeRun(run)) });
    } catch (error) {
      next(error);
    }
  });

  router.get("/collections/:collectionId/evaluation/runs/:runId", ...readMiddleware, async (req, res, next) => {
    try {
      const collection = await requireCollection(res, req.params.collectionId as string);
      const run = await deps.registry.getEvalRun(context(res), collection.id, req.params.runId as string);
      if (!run) throw new HttpError(404, "EVALUATION_RUN_NOT_FOUND", `Evaluation run not found: ${req.params.runId}`);
      res.setHeader("Cache-Control", "no-store");
      res.json({ run: serializeRun(run, { results: true }) });
    } catch (error) {
      next(error);
    }
  });

  router.delete("/collections/:collectionId/evaluation/runs/:runId", ...writeMiddleware, async (req, res, next) => {
    try {
      const collection = await requireCollection(res, req.params.collectionId as string);
      const run = await deps.registry.getEvalRun(context(res), collection.id, req.params.runId as string);
      if (!run) throw new HttpError(404, "EVALUATION_RUN_NOT_FOUND", `Evaluation run not found: ${req.params.runId}`);
      if (run.status === "running") {
        throw new HttpError(409, "EVALUATION_RUN_ACTIVE", "A running evaluation cannot be deleted; it finishes on its own.");
      }
      await deps.registry.deleteEvalRun({ tenantId: context(res).tenantId, collectionId: collection.id, runId: run.id });
      res.locals.auditDetails = { evaluationRunId: run.id };
      res.setHeader("Cache-Control", "no-store");
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });
}
