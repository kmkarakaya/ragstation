import type { RequestHandler, Router } from "express";
import type { CollectionRegistry } from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { checkOpenAICompatibleProvider, type FetchLike } from "../providers/openaiCompatible.js";
import { forgetRerankServiceLimit, setRerankServiceLimit } from "../reranking/externalReranker.js";
import { rerankServiceConnection } from "../reranking/services.js";
import { HttpError } from "./errors.js";
import type { RequestContext } from "./requestContext.js";
import { registerServiceConnectionRoutes, type ServiceKind, type ServiceConnectionModels } from "./serviceRoutes.js";

/**
 * Rerank services (/v1/admin/rerank-services): the external rerankers a collection can rerank through
 * (its rerankServiceId), managed exactly like embedding and chat services — the routes are the shared
 * ones of every service kind; what is specific to reranking lives here.
 */

export type RerankServiceRouteDeps = {
  registry: CollectionRegistry;
  runtimeConfig: ResolvedConfig;
  healthChecks?: {
    /** Free GET /models check of one rerank service (POST /v1/admin/rerank-services/test). */
    checkRerankConnection?: typeof listRerankConnectionModels;
  };
};

/** Reachability and model list of one rerank service (free GET /models; never runs a rerank). */
export async function listRerankConnectionModels(
  runtimeConfig: ResolvedConfig,
  connection: { serviceId: string; baseUrl: string; apiKey?: string; version: string },
  name: string,
  options: { fetch?: FetchLike; useCache?: boolean } = {},
): Promise<ServiceConnectionModels> {
  const status = await checkOpenAICompatibleProvider(
    {
      baseUrl: connection.baseUrl,
      model: "",
      apiKey: connection.apiKey,
      apiKeySource: `${connection.serviceId}|${connection.version}`,
    },
    { timeoutMs: runtimeConfig.readyTimeoutMs, fetch: options.fetch, useCache: options.useCache, serviceLabel: "rerank service" },
  );
  return {
    id: connection.serviceId,
    name,
    reachable: status.reachable,
    authOk: status.authOk,
    models: status.availableModels ?? [],
    ...(status.error ? { error: status.error } : {}),
  };
}

export function registerRerankServiceRoutes(
  router: Router,
  deps: RerankServiceRouteDeps,
  options: { middleware: RequestHandler[] },
) {
  const { registry, runtimeConfig } = deps;
  const checkConnection = deps.healthChecks?.checkRerankConnection ?? listRerankConnectionModels;

  async function serialize(context: RequestContext) {
    const services = await registry.listRerankServices(context);
    return Promise.all(services.map(async (service) => ({
      id: service.id,
      name: service.displayName,
      baseUrl: service.baseUrl,
      apiKeyConfigured: Boolean(service.apiKey),
      // Rerank calls in flight on the service (set by the admin; RAGStation cannot check it).
      maxParallelRequests: service.maxParallelRequests,
      source: "panel" as const,
      readOnly: false,
      configured: true,
      collections: await registry.listCollectionsUsingRerankService(context, service.id),
      createdAt: service.createdAt,
      updatedAt: service.updatedAt,
    })));
  }

  const kind: ServiceKind = {
    label: "rerank service",
    labelWithArticle: "a rerank service",
    codes: { notFound: "RERANK_SERVICE_NOT_FOUND", inUse: "RERANK_SERVICE_IN_USE" },
    reservedNames: [],
    onLimitChanged: (serviceId, maxParallelRequests) => setRerankServiceLimit(serviceId, maxParallelRequests),
    onDeleted: (serviceId) => forgetRerankServiceLimit(serviceId),
    store: {
      list: (context) => registry.listRerankServices(context),
      get: (context, serviceId) => registry.getRerankService(context, serviceId),
      create: (context, input) => registry.createRerankService(context, input),
      update: (context, serviceId, patch) => registry.updateRerankService(context, serviceId, patch),
      delete: (context, serviceId) => registry.deleteRerankService(context, serviceId),
    },
    connectionOf: rerankServiceConnection,
    checkConnection: (connection, name) => checkConnection(runtimeConfig, connection, name, { useCache: false }),
    serialize,
    async assertDeletable(context, serviceId) {
      const users = await registry.listCollectionsUsingRerankService(context, serviceId);
      if (users.length > 0) {
        throw new HttpError(
          409,
          "RERANK_SERVICE_IN_USE",
          `Rerank service ${serviceId} is the reranker of ${users.length} collection(s); switch them to another reranker or delete them first.`,
          { collections: users },
        );
      }
    },
  };

  registerServiceConnectionRoutes(router, "/rerank-services", kind, options);
}
