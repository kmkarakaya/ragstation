import type { RequestHandler, Response, Router } from "express";
import { z } from "zod";
import { getSetupWizardState, installedVectorStores } from "../collections/defaults.js";
import { isServerStateStore, SETUP_WIZARD_PENDING, SETUP_WIZARD_STATE_KEY, type CollectionRegistry } from "../collections/types.js";
import type { InstallationService, OllamaServiceHook } from "../installations/service.js";
import type { InstallationRequest } from "../installations/types.js";
import { INSTALLABLE_VECTOR_STORE_KINDS } from "../vectorstores/settings.js";
import type { VectorStoreResolver } from "../vectorstores/types.js";
import { parseBody } from "./collectionDefaultsRoutes.js";
import type { InstallationListing } from "./installationListing.js";
import type { RequestContext } from "./requestContext.js";

/**
 * GET/POST /v1/admin/installations: what can be installed on this server, and installing it (the setup page and Settings;
 * admins only). An installation runs in the background, GET /v1/admin/installations/current has its progress. What is
 * installed already is skipped, so the same request again is a retry.
 */

const modelName = z.string().trim().min(1).max(200);

const choicesSchema = z.object({
  vectorStoreId: z.string().trim().min(1).max(64),
  embedding: z.object({
    // openai-compatible: a model of an embedding service the tenant has already (serviceId); nothing is installed for it.
    provider: z.enum(["builtin", "ollama", "openai-compatible"]),
    model: modelName,
    serviceId: z.string().trim().min(1).max(200).nullable().optional(),
  }).strict(),
  chat: z.object({ model: modelName }).strict().nullable().default(null),
  rerankModel: modelName.nullable().default(null),
  createSample: z.boolean().default(true),
}).strict();

const installationBodySchema: z.ZodType<InstallationRequest, z.ZodTypeDef, unknown> = z.object({
  vectorStores: z.array(z.enum(INSTALLABLE_VECTOR_STORE_KINDS)).max(20).default([]),
  embeddingModels: z.array(z.object({ provider: z.enum(["builtin", "ollama"]), model: modelName }).strict()).max(20).default([]),
  chatModels: z.array(modelName).max(20).default([]),
  rerankModels: z.array(modelName).max(20).default([]),
  ollama: z.enum(["docker", "host"]).optional(),
  choices: choicesSchema.optional(),
}).strict();

export function registerInstallationRoutes(
  router: Router,
  deps: {
    registry?: CollectionRegistry;
    vectorStores?: VectorStoreResolver;
    installations: InstallationService;
    list: InstallationListing;
    /** Adds the Ollama of RAG_OLLAMA_URL to the embedding or chat services when a model was installed into it. */
    ensureOllamaService?: OllamaServiceHook;
  },
  options: { middleware: RequestHandler[] },
) {
  const { installations } = deps;
  const contextOf = (res: Response) => res.locals.requestContext as RequestContext;

  /**
   * An install from before the setup page whose databases are gone shows the page although its state was never stored.
   * Installing a database from it must not end the page halfway: it is "pending" until it is finished.
   */
  async function keepSetupPagePending(context: RequestContext, hadNoStore: boolean): Promise<void> {
    if (!hadNoStore || !isServerStateStore(deps.registry) || (await getSetupWizardState(deps.registry)) !== null) return;
    await deps.registry.setServerState(SETUP_WIZARD_STATE_KEY, SETUP_WIZARD_PENDING, context.userId);
  }

  router.get("/installations", ...options.middleware, async (_req, res, next) => {
    try {
      const { listing } = await deps.list(contextOf(res));
      res.setHeader("Cache-Control", "no-store");
      res.json(listing);
    } catch (error) {
      next(error);
    }
  });

  router.get("/installations/current", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ installation: installations.current() });
  });

  router.post("/installations", ...options.middleware, async (req, res, next) => {
    try {
      const context = contextOf(res);
      const body = parseBody(
        installationBodySchema,
        req.body,
        "Send { vectorStores: [ids], embeddingModels: [{ provider, model }], chatModels: [names], ollama?: \"docker\" | \"host\", choices? }.",
      );
      // What was asked for, also when it is refused.
      res.locals.auditDetails = {
        vectorStores: body.vectorStores,
        embeddingModels: body.embeddingModels.map((model) => `${model.provider}:${model.model}`),
        chatModels: body.chatModels,
        ...(body.ollama ? { ollama: body.ollama } : {}),
      };
      const hadNoStore = installedVectorStores(deps.vectorStores).length === 0;
      const installation = await installations.start(body, context, deps.ensureOllamaService);
      res.locals.auditDetails.installationId = installation.id;
      await keepSetupPagePending(context, hadNoStore);
      res.setHeader("Cache-Control", "no-store");
      res.status(202).json({ installation });
    } catch (error) {
      next(error);
    }
  });
}
