import type { RequestHandler, Router } from "express";
import { z } from "zod";
import {
  FALLBACK_EMBEDDING_DEFAULT,
  getSetupWizardState,
  installedVectorStores,
  resolveCollectionDefaults,
  serializeCollectionDefaults,
  type EmbeddingDefault,
  type ResolvedCollectionDefaults,
} from "../collections/defaults.js";
import {
  isServerStateStore,
  SETUP_WIZARD_DONE,
  SETUP_WIZARD_PENDING,
  SETUP_WIZARD_STATE_KEY,
} from "../collections/types.js";
import type { IndexJobRunner } from "../indexing/jobRunner.js";
import type { OperationalLogSink } from "../observability/logger.js";
import {
  ensureSampleCollection,
  findSampleSourcePath,
  SAMPLE_COLLECTION_NAME,
  type SampleCollectionResult,
} from "../samples/sampleCollection.js";
import {
  collectionDefaultsBodySchema,
  defaultsAuditDetails,
  parseBody,
  requireCollectionDefaultsStore,
  validateCollectionDefaultsChoice,
  type CollectionDefaultsRouteDeps,
} from "./collectionDefaultsRoutes.js";
import { HttpError } from "./errors.js";
import type { InstallationListing } from "./installationListing.js";
import type { RequestContext } from "./requestContext.js";

/**
 * GET/POST /v1/admin/setup-wizard: the one-time page after the first admin (POST /v1/admin/setup) that asks which
 * vector database and which embedding model new collections use by default, optionally which chat model of the
 * server's Ollama writes the answers of Query, and whether to create the sample collection with them. GET lists what can
 * be chosen, installed or not; the page has the missing things installed first (POST /v1/admin/installations) and then
 * sends the answers here. Its state is on the server ("pending" is stored with the first admin), so it shows once, in any
 * browser, and never again once an admin finished it; Settings changes the defaults later.
 */

export type SetupWizardRouteDeps = CollectionDefaultsRouteDeps & {
  jobRunner?: IndexJobRunner;
  logEvent?: OperationalLogSink;
  /** What can be chosen and installed (shared with GET /v1/admin/installations). */
  list: InstallationListing;
  /**
   * The Ollama of RAG_OLLAMA_URL as the tenant's chat service (the chat routes'): `checkOllamaModel` applies the
   * rules of PUT /v1/admin/chat-settings and stores nothing, `chooseOllamaModel` creates the service when the tenant
   * has none (named "Ollama", never a second one) and saves the choice.
   */
  chat?: {
    checkOllamaModel(context: RequestContext, model: string): Promise<string[]>;
    chooseOllamaModel(context: RequestContext, model: string): Promise<{ serviceId: string; serviceName: string; model: string }>;
  };
  /** Starts the chosen reranker in the background. */
  prepareRerankModel?: (model: string) => void;
  /** Creates the first-run sample collection (injectable for tests). */
  ensureSampleCollection?: typeof ensureSampleCollection;
};

const setupWizardBodySchema = collectionDefaultsBodySchema.extend({
  /** Default true: create the "Sample documents" collection with the chosen defaults (first start only). */
  createSample: z.boolean().optional(),
  /**
   * The chat model that writes the answers of Query: a model of the Ollama of RAG_OLLAMA_URL, as GET lists it under
   * chatModels. Absent or null: no answers (search only); a chat service can be added later.
   */
  chat: z.object({
    model: z.string().trim().min(1).max(200),
    source: z.literal("ollama"),
  }).strict().nullable().optional(),
}).strict();

export type SetupWizardSampleResult = SampleCollectionResult | { status: "declined" } | { status: "failed"; reason: string };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function notPending(): HttpError {
  return new HttpError(
    409,
    "SETUP_DONE",
    "The setup wizard is done. Change the defaults for new collections under Settings (PUT /v1/admin/collection-defaults).",
  );
}

export function registerSetupWizardRoutes(
  router: Router,
  deps: SetupWizardRouteDeps,
  options: { middleware: RequestHandler[] },
) {
  const { runtimeConfig } = deps;

  /** Whether finishing the wizard would create the sample collection (first start, documents present). */
  async function sampleWillBeCreated(): Promise<boolean> {
    if (!runtimeConfig.sampleCollectionEnabled || !deps.registry || !deps.jobRunner) return false;
    if ((await deps.registry.countAllCollections()) > 0) return false;
    return findSampleSourcePath(runtimeConfig.projectRoot) !== null;
  }

  async function createSample(
    context: RequestContext,
    defaults: ResolvedCollectionDefaults,
    wanted: boolean,
  ): Promise<SetupWizardSampleResult> {
    if (!wanted) return { status: "declined" };
    if (!deps.registry || !deps.jobRunner) return { status: "disabled" };
    try {
      return await (deps.ensureSampleCollection ?? ensureSampleCollection)({
        registry: deps.registry,
        jobRunner: deps.jobRunner,
        runtimeConfig,
        logEvent: deps.logEvent,
        checkEmbedding: deps.healthChecks?.checkEmbeddingTarget,
        defaults: { embedding: defaults.embedding, vectorStoreId: defaults.vectorStoreId, rerankModel: defaults.rerankModel },
        vectorStores: deps.vectorStores,
        context,
      });
    } catch (error) {
      // The defaults are saved and the wizard is done either way; the admin can still create collections.
      return { status: "failed", reason: errorMessage(error) };
    }
  }

  router.get("/setup-wizard", ...options.middleware, async (_req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      const stores = installedVectorStores(deps.vectorStores);
      const [state, { listing, embeddingServices }, willCreate] = await Promise.all([
        getSetupWizardState(deps.registry),
        deps.list(context),
        sampleWillBeCreated(),
      ]);
      // Nothing chosen yet: the first installed model of the list (the built-in one first, then Ollama's), so the
      // page never proposes a download while a model is there; the built-in model when nothing is installed.
      const defaults = await resolveCollectionDefaults(deps.registry, context, stores, async (): Promise<EmbeddingDefault> => {
        const installed = listing.embeddingModels.find((model) => "installed" in model && model.installed);
        return installed
          ? { provider: installed.provider, model: installed.model, serviceId: installed.serviceId }
          : { ...FALLBACK_EMBEDDING_DEFAULT };
      });
      res.setHeader("Cache-Control", "no-store");
      res.json({
        // Also for an install from before this page that has no database (any more): nothing works until one is installed.
        required: state === SETUP_WIZARD_PENDING || (state === null && stores.length === 0),
        ...listing,
        embeddingServices,
        defaults: serializeCollectionDefaults(defaults),
        sample: { name: SAMPLE_COLLECTION_NAME, willCreate },
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/setup-wizard", ...options.middleware, async (req, res, next) => {
    try {
      const defaultsStore = requireCollectionDefaultsStore(deps.registry);
      if (!isServerStateStore(deps.registry)) throw new HttpError(500, "INTERNAL_ERROR", "Server state is not available.");
      const stateStore = deps.registry;
      const body = parseBody(
        setupWizardBodySchema,
        req.body,
        "Send { vectorStoreId, embedding: { provider, model, serviceId?, source? }, chat?: { model, source: \"ollama\" } | null, rerankModel?, createSample? }.",
      );
      if ((await getSetupWizardState(deps.registry)) !== SETUP_WIZARD_PENDING) throw notPending();
      const context = res.locals.requestContext as RequestContext;
      // The chat model first: this check stores nothing, so a refused one leaves no embedding service behind.
      if (body.chat && !deps.chat) throw new HttpError(500, "INTERNAL_ERROR", "Chat settings are not available.");
      const chatWarnings = body.chat ? await deps.chat!.checkOllamaModel(context, body.chat.model) : [];
      const input = await validateCollectionDefaultsChoice(deps, context, body);
      // One step from "pending" to "done": of two requests at once, only one gets here (the other: 409).
      if (!(await stateStore.setServerState(SETUP_WIZARD_STATE_KEY, SETUP_WIZARD_DONE, context.userId, SETUP_WIZARD_PENDING))) {
        throw notPending();
      }
      await defaultsStore.setCollectionDefaults(context, input);
      const defaults = await resolveCollectionDefaults(deps.registry, context, installedVectorStores(deps.vectorStores));
      // Absent or null: search only (no chat service is created, an earlier choice is not touched).
      const chat = body.chat
        ? { ...await deps.chat!.chooseOllamaModel(context, body.chat.model), warnings: chatWarnings }
        : null;
      // Loaded now, so the first search is reranked already.
      if (defaults.rerankModel) deps.prepareRerankModel?.(defaults.rerankModel);
      const sample = await createSample(context, defaults, body.createSample !== false);
      res.locals.auditDetails = {
        ...defaultsAuditDetails(input),
        sample: sample.status,
        ...(chat ? { chatServiceId: chat.serviceId, chatModel: chat.model } : {}),
      };
      res.json({ required: false, defaults: serializeCollectionDefaults(defaults), chat, sample });
    } catch (error) {
      next(error);
    }
  });
}
