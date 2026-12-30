import type { CollectionRegistry, RequestContext, RerankService } from "../collections/types.js";
import type { RerankOutcome, RerankRequest } from "./builtinReranker.js";
import { makeExternalRerankRunner, type RerankServiceConnection } from "./externalReranker.js";

/**
 * The connection of a service stored through the rerank services API — the same shape every service
 * connection carries, the version being how a cached check or queue never outlives an edit.
 */
export function rerankServiceConnection(service: RerankService): RerankServiceConnection {
  return {
    serviceId: service.id,
    baseUrl: service.baseUrl,
    apiKey: service.apiKey,
    maxParallelRequests: service.maxParallelRequests,
    version: service.updatedAt,
  };
}

export function deletedRerankServiceMessage(serviceId: string): string {
  return `The rerank service "${serviceId}" does not exist (it may have been deleted). `
    + "Pick another rerank service for this collection, or none for the built-in reranker.";
}

/**
 * The rerank runner of a collection that reranks through an external service, for retrieveSources'
 * rerankRunner: the service's client when it is there, and when it is gone a runner that only reports
 * why — a search then keeps its vector order with the reason in the answer, exactly the degradation a
 * built-in reranker that cannot score has. Never another service: document text is never sent somewhere
 * the admin did not choose.
 */
export async function resolveRerankRunner(input: {
  registry?: Pick<CollectionRegistry, "getRerankService">;
  context: RequestContext;
  serviceId: string;
}): Promise<(request: RerankRequest) => Promise<RerankOutcome>> {
  const service = input.registry ? await input.registry.getRerankService(input.context, input.serviceId) : null;
  if (!service) {
    const error = deletedRerankServiceMessage(input.serviceId);
    return async () => ({ applied: false as const, reason: "failed" as const, error });
  }
  return makeExternalRerankRunner(rerankServiceConnection(service));
}
