import type { RequestHandler, Router } from "express";
import { z } from "zod";
import {
  installedVectorStores,
  resolveCollectionDefaults,
  serializeCollectionDefaults,
  type EmbeddingDefault,
  type InstalledVectorStore,
} from "../collections/defaults.js";
import {
  isCollectionDefaultsStore,
  type CollectionDefaultsInput,
  type CollectionDefaultsStore,
  type CollectionRegistry,
  type EmbeddingService,
} from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { EMBEDDING_PROVIDERS, type checkEmbeddingTarget, type EmbeddingProvider } from "../embeddings/index.js";
import { ollamaEndpoints } from "../embeddings/ollama.js";
import { resolveEmbeddingTarget, serviceConnection } from "../embeddings/services.js";
import type { VectorStoreResolver } from "../vectorstores/types.js";
import { rerankModelSchema } from "./collectionSchemas.js";
import { HttpError } from "./errors.js";
import { assertEmbeddingAvailable } from "./modelAvailability.js";
import type { RequestContext } from "./requestContext.js";

/**
 * GET/PUT /v1/admin/collection-defaults: what a new collection uses when the request names none, the vector
 * database and the embedding (admin panel: Settings, and the setup wizard). Everyone signed in reads them, admins
 * change them (manageSettings, action token). A collection can still pick any other installed database or model.
 */

export type CollectionDefaultsRouteDeps = {
  registry?: CollectionRegistry;
  runtimeConfig: ResolvedConfig;
  vectorStores?: VectorStoreResolver;
  healthChecks?: { checkEmbeddingTarget?: typeof checkEmbeddingTarget };
  /**
   * The admin router's rule for an embedding's service, the one a collection create uses: a given id must exist
   * for the tenant (and only goes with openai-compatible); none picks the default service.
   */
  chooseEmbeddingService: (
    context: RequestContext,
    provider: EmbeddingProvider,
    requested: string | null | undefined,
    mode: "create",
  ) => Promise<string | null | undefined>;
  /** The embedding while no default is chosen (the admin router's: the first installed model). */
  fallbackEmbedding?: (context: RequestContext) => Promise<EmbeddingDefault>;
  /**
   * The Ollama of RAG_OLLAMA_URL as an embedding service of the tenant (the admin router's): `find` looks it up by
   * its base URL, `ensure` also creates it, named "Ollama", when the tenant has none (never a second one).
   */
  ollamaEmbeddingService?: {
    find: (context: RequestContext) => Promise<EmbeddingService | null>;
    ensure: (context: RequestContext) => Promise<EmbeddingService>;
  };
};

const DEFAULTS_ACTION = "The defaults cannot be saved.";

const embeddingChoiceSchema = z.object({
  provider: z.enum(EMBEDDING_PROVIDERS),
  model: z.string().trim().min(1).max(200),
  /** openai-compatible: an embedding service id; left out, the tenant's default service. */
  serviceId: z.string().trim().min(1).max(200).nullable().optional(),
  /**
   * "ollama" without a serviceId: a model of the Ollama of RAG_OLLAMA_URL, as GET /v1/admin/setup-wizard lists it.
   * Its embedding service is found by its base URL, and created when the tenant has none.
   */
  source: z.literal("ollama").optional(),
}).strict();

export const collectionDefaultsBodySchema = z.object({
  vectorStoreId: z.string().trim().min(1).max(64),
  embedding: embeddingChoiceSchema,
  /** The reranker of new collections; null: none. Left out: the stored one stays. */
  rerankModel: rerankModelSchema.nullable().optional(),
}).strict();

export type CollectionDefaultsBody = z.infer<typeof collectionDefaultsBodySchema>;

export function parseBody<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, body: unknown, message: string): T {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    throw new HttpError(400, "INVALID_REQUEST_BODY", message, { issues: parsed.error.issues });
  }
  return parsed.data;
}

export function requireCollectionDefaultsStore(registry: unknown): CollectionDefaultsStore {
  if (!isCollectionDefaultsStore(registry)) {
    throw new HttpError(500, "INTERNAL_ERROR", "Collection defaults are not available.");
  }
  return registry;
}

/** 422 VECTOR_STORE_NOT_INSTALLED unless the store is one of this server's. */
export function assertVectorStoreInstalled(stores: InstalledVectorStore[], vectorStoreId: string): void {
  if (stores.some((store) => store.id === vectorStoreId)) return;
  const installed = stores.map((store) => store.id);
  throw new HttpError(
    422,
    "VECTOR_STORE_NOT_INSTALLED",
    `The vector database "${vectorStoreId}" is not installed on this server (installed: ${installed.join(", ") || "none"}).`,
    {
      vectorStoreId,
      installed,
      recommendedActions: [
        "Pick one of the installed vector databases, or install this one first (admin panel: setup page or Settings; POST /v1/admin/installations).",
      ],
    },
  );
}

/**
 * Checks a defaults choice like a collection create would: the vector database must be installed, the embedding
 * service (openai-compatible) must exist and the model must be available (free checks, never an embedding).
 */
export async function validateCollectionDefaultsChoice(
  deps: CollectionDefaultsRouteDeps,
  context: RequestContext,
  body: CollectionDefaultsBody,
): Promise<CollectionDefaultsInput> {
  assertVectorStoreInstalled(installedVectorStores(deps.vectorStores), body.vectorStoreId);
  const { provider, model } = body.embedding;
  const rerankModel = body.rerankModel !== undefined
    ? body.rerankModel
    : isCollectionDefaultsStore(deps.registry) ? (await deps.registry.getCollectionDefaults(context))?.rerankModel ?? null : null;
  if (body.embedding.source === "ollama" && provider !== "openai-compatible") {
    throw new HttpError(400, "INVALID_REQUEST_BODY", 'The source "ollama" only goes with the openai-compatible provider.');
  }
  if (body.embedding.source === "ollama" && !body.embedding.serviceId) {
    const embeddingServiceId = await ollamaEmbeddingServiceId(deps, context, model);
    return { vectorStoreId: body.vectorStoreId, embeddingProvider: provider, embeddingModel: model, embeddingServiceId, rerankModel };
  }
  const serviceId = (await deps.chooseEmbeddingService(context, provider, body.embedding.serviceId, "create")) ?? null;
  await assertEmbeddingAvailable({
    runtimeConfig: deps.runtimeConfig,
    target: await resolveEmbeddingTarget({
      registry: deps.registry,
      runtimeConfig: deps.runtimeConfig,
      context,
      target: { provider, model, serviceId },
    }),
    action: DEFAULTS_ACTION,
    check: deps.healthChecks?.checkEmbeddingTarget,
  });
  return { vectorStoreId: body.vectorStoreId, embeddingProvider: provider, embeddingModel: model, embeddingServiceId: serviceId, rerankModel };
}

/**
 * An Ollama model chosen without a service (the setup page on a new install): the id of the tenant's embedding
 * service at RAG_OLLAMA_URL, created when there is none. The model is checked first, with the same free GET /models
 * as any other service, so a model that is not pulled or an Ollama that does not answer leaves no service behind.
 */
async function ollamaEmbeddingServiceId(deps: CollectionDefaultsRouteDeps, context: RequestContext, model: string): Promise<string> {
  const { runtimeConfig, ollamaEmbeddingService } = deps;
  if (!runtimeConfig.ollamaUrl || !ollamaEmbeddingService) {
    throw new HttpError(
      422,
      "EMBEDDING_PROVIDER_NOT_CONFIGURED",
      `${DEFAULTS_ACTION} This server has no Ollama address (RAG_OLLAMA_URL is not set).`,
      {
        embeddingProvider: "openai-compatible",
        embeddingModel: model,
        recommendedActions: [
          "Add Ollama as an embedding service (admin panel: Embedding services, or POST /v1/admin/embedding-services) "
            + "and send its id as serviceId, or install one from the setup page or Settings (POST /v1/admin/installations).",
        ],
      },
    );
  }
  const existing = await ollamaEmbeddingService.find(context);
  await assertEmbeddingAvailable({
    runtimeConfig,
    target: {
      provider: "openai-compatible",
      model,
      serviceId: existing?.id ?? null,
      connection: existing
        ? serviceConnection(existing)
        // Not stored yet: a version of its own, so this check is never answered from another one's cache.
        : { serviceId: "ollama", baseUrl: ollamaEndpoints(runtimeConfig.ollamaUrl).baseUrl, version: `not-stored:${Date.now()}` },
    },
    action: DEFAULTS_ACTION,
    check: deps.healthChecks?.checkEmbeddingTarget,
  });
  return (existing ?? await ollamaEmbeddingService.ensure(context)).id;
}

/** What the audit log records about a defaults change (ids and names only). */
export function defaultsAuditDetails(input: CollectionDefaultsInput): Record<string, unknown> {
  return {
    vectorStoreId: input.vectorStoreId,
    embeddingProvider: input.embeddingProvider,
    embeddingModel: input.embeddingModel,
    ...(input.embeddingServiceId ? { embeddingServiceId: input.embeddingServiceId } : {}),
    ...(input.rerankModel ? { rerankModel: input.rerankModel } : {}),
  };
}

export function registerCollectionDefaultsRoutes(
  router: Router,
  deps: CollectionDefaultsRouteDeps,
  options: { middleware: RequestHandler[] },
) {
  async function describe(context: RequestContext) {
    const vectorStores = installedVectorStores(deps.vectorStores);
    const { fallbackEmbedding } = deps;
    const defaults = await resolveCollectionDefaults(
      deps.registry,
      context,
      vectorStores,
      fallbackEmbedding ? () => fallbackEmbedding(context) : undefined,
    );
    return { defaults: serializeCollectionDefaults(defaults), vectorStores };
  }

  router.get("/collection-defaults", ...options.middleware, async (_req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      res.setHeader("Cache-Control", "no-store");
      res.json(await describe(context));
    } catch (error) {
      next(error);
    }
  });

  router.put("/collection-defaults", ...options.middleware, async (req, res, next) => {
    try {
      const store = requireCollectionDefaultsStore(deps.registry);
      const body = parseBody(
        collectionDefaultsBodySchema,
        req.body,
        "Send { vectorStoreId, embedding: { provider, model, serviceId?, source? }, rerankModel? }.",
      );
      const context = res.locals.requestContext as RequestContext;
      const input = await validateCollectionDefaultsChoice(deps, context, body);
      await store.setCollectionDefaults(context, input);
      res.locals.auditDetails = defaultsAuditDetails(input);
      res.json(await describe(context));
    } catch (error) {
      next(error);
    }
  });
}
