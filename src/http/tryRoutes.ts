import type { NextFunction, Request, RequestHandler, Response, Router } from "express";
import { z } from "zod";
import type { AppDependencies } from "../app.js";
import { MAX_RETRIEVAL_K, type ResolvedConfig } from "../config.js";
import type { RagCollection } from "../collections/types.js";
import { resolveReadableCollectionById } from "../collections/resolveReadableCollection.js";
import { effectiveSearchSettings, validateEvalOverrides } from "../evaluation/overrides.js";
import type { EvalOverrides } from "../evaluation/types.js";
import { rerankModelState } from "../reranking/builtinReranker.js";
import { HttpError } from "./errors.js";
import type { RequestContext } from "./requestContext.js";
import { createRequestAbortSignal, executeRetrieveSearch } from "./retrieveExecution.js";

/**
 * Trying search settings in the panel's Try it tab: `POST /v1/admin/collections/:id/try` runs one search with
 * other query-time settings than the collection's own and writes nothing — saving the values that worked is a
 * separate, explicit collection update. The search is the one retrieval pipeline of /retrieve
 * (executeRetrieveSearch), never a second implementation: the only difference is the collection object the
 * search runs with, a copy carrying the trial settings exactly as an evaluation run builds it
 * (effectiveSearchSettings), so a try and a measured run can never drift apart in meaning.
 *
 * Signed-in panel users only (the admin route guard), never an access key: the public /retrieve and /query do
 * not change shape depending on who calls them. Every role that may read the collection may try it — a try is
 * one read-only search, the same cost as the retrieve the role already runs in the Try it tab, and it can
 * neither write nor download: an override naming a reranker that is not downloaded is an error, because a try
 * has no side effects (downloading stays under Retrieval models).
 */

const tryRequestSchema = z.strictObject({
  question: z.string().trim().min(1),
  k: z.number().int().positive().max(MAX_RETRIEVAL_K).optional(),
  files: z.array(z.string().trim().min(1)).min(1).optional(),
  // As in /retrieve: validated by normalizeMetadataFilter, not by zod, for the caller-worded errors.
  metadata: z.record(z.string(), z.unknown()).optional(),
  /**
   * Query-time settings to use instead of the collection's own for this one search: the evaluation overrides'
   * own object (same keys, ranges and errors — validateEvalOverrides). Absent: the collection's own settings,
   * which makes the try exactly the retrieve the public API answers.
   */
  overrides: z.unknown().optional(),
});

export type TryRouteDeps = Pick<
  AppDependencies,
  "registry" | "keywordIndex" | "vectorStoreAdapter" | "jobRunner" | "logEvent" | "ragHandlers"
> & {
  runtimeConfig: ResolvedConfig;
};

/**
 * The collection the trial search runs with: the collection's own settings with the validated overrides laid
 * over them, in the copy shape an evaluation run uses — an explicit null is a real value (the feature off), only
 * an absent key falls back to the collection.
 */
export function collectionWithTrialSettings(collection: RagCollection, overrides: EvalOverrides): RagCollection {
  const settings = effectiveSearchSettings(collection, overrides);
  return {
    ...collection,
    ...settings,
    rerankModel: settings.rerankModel ?? undefined,
    rerankCandidates: settings.rerankCandidates ?? undefined,
    rerankMinScore: settings.rerankMinScore ?? undefined,
  };
}

export function registerTryRoutes(
  router: Router,
  deps: TryRouteDeps,
  options: { middleware: RequestHandler[] },
) {
  const runtimeConfig = deps.runtimeConfig;

  router.post("/collections/:collectionId/try", ...options.middleware, async (req: Request, res: Response, next: NextFunction) => {
    const requestStartedAt = Date.now();
    try {
      const parsed = tryRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid try payload", { issues: parsed.error.issues });
      }
      const context = res.locals.requestContext as RequestContext;
      const collectionId = Array.isArray(req.params.collectionId) ? req.params.collectionId[0] : req.params.collectionId;
      const abortSignal = createRequestAbortSignal(req, res);

      // The same resolution /retrieve runs: another tenant's collection is 403/404 before anything else, and an
      // unreadable index is the same error a search of it would be.
      const collection = await resolveReadableCollectionById(collectionId, context, { registry: deps.registry! }, runtimeConfig, {
        abortSignal,
        timeoutMs: runtimeConfig.ragTimeoutMs,
        logEvent: deps.logEvent,
        vectorStoreAdapter: deps.vectorStoreAdapter,
        jobQueuePosition: deps.jobRunner?.queuePosition?.bind(deps.jobRunner),
      });

      // The trial settings, validated exactly as an evaluation run's: unknown keys and out-of-range values are a
      // 400 that names the problem before any search runs.
      let effective = collection;
      let overrides: EvalOverrides | null = null;
      if (parsed.data.overrides !== undefined) {
        const validation = validateEvalOverrides(parsed.data.overrides);
        if (validation.error) {
          throw new HttpError(400, "INVALID_REQUEST_BODY", `Invalid overrides: ${validation.error}`);
        }
        overrides = validation.overrides;
        // A try has no side effects: a reranker that is not on this server is never downloaded for one. The
        // collection's own model is not checked — searching with it behaves exactly as /retrieve does.
        if (typeof overrides!.rerankModel === "string") {
          const state = rerankModelState(overrides!.rerankModel, runtimeConfig.embedding.cacheDir);
          if (state.state === "not_downloaded") {
            throw new HttpError(
              422,
              "RERANK_MODEL_NOT_DOWNLOADED",
              `Rerank model ${overrides!.rerankModel} is not downloaded on this server. A try never downloads anything: download it under Retrieval models first, or try rerankModel null (reranker off).`,
            );
          }
        }
        effective = collectionWithTrialSettings(collection, overrides!);
      }

      // The one retrieval pipeline, with the trial copy: everything from here is exactly /retrieve.
      await executeRetrieveSearch({
        req, res, next, deps, runtimeConfig,
        collection: effective,
        question: parsed.data.question,
        k: parsed.data.k,
        files: parsed.data.files,
        metadata: parsed.data.metadata,
        // The audit row says this was a try with these settings (the operation "try" comes from the path).
        ...(overrides ? { auditExtras: { overrides } } : {}),
        abortSignal,
        requestStartedAt,
      });
    } catch (error) {
      next(error);
    }
  });
}
