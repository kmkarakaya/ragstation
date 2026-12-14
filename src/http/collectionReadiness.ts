import type { CollectionRegistry, IndexJob, RagCollection, RequestContext } from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { checkChatProvider } from "../chat.js";
import { resolveChatTarget } from "../chatServices.js";
import { activeEmbeddingTarget, checkEmbeddingTarget, type EmbeddingProvider } from "../embeddings/index.js";
import { resolveEmbeddingTarget } from "../embeddings/services.js";
import { normalizeEmbeddingServiceId } from "../collections/indexState.js";
import { checkChromaHealth } from "../rag.js";
import { describeChatReadiness, describeEmbeddingReadiness, recommendedActionFor, unique } from "../readiness.js";
import type { VectorStoreAdapter } from "../vectorStores/types.js";

export type CollectionReadinessIssue = {
  code: string;
  message: string;
  recommendedAction?: string;
};

export type CollectionReadinessPayload = {
  id: string;
  status: RagCollection["status"];
  hasActivePhysicalCollection: boolean;
  activeVersion: string | null;
  activeJob: Pick<IndexJob, "id" | "status"> | null;
  vectorStoreReadable: boolean;
  /** Chunks in the active index; null when there is none or it cannot be read. */
  vectorStoreChunkCount: number | null;
  modelAvailability: {
    /** The embedding the active index was built with (what reads use). */
    embeddingProvider: EmbeddingProvider;
    embeddingModel: string;
    /** openai-compatible: the embedding service the active index was built with. */
    embeddingServiceId?: string;
    embeddingModelAvailable: boolean;
    /** The tenant's chat LLM model (its choice), or null when there is none (retrieve-only). */
    chatModel: string | null;
    /** The chat service of that model, or null when there is none. */
    chatServiceId: string | null;
    chatModelAvailable: boolean;
    /** Set when the collection's saved embedding differs from the active one (takes effect after re-index). */
    desiredEmbeddingProvider?: EmbeddingProvider;
    desiredEmbeddingModel?: string;
    desiredEmbeddingServiceId?: string;
  };
  capabilities: {
    query: boolean;
    retrieve: boolean;
    reindex: boolean;
  };
  blockers: CollectionReadinessIssue[];
  warnings: CollectionReadinessIssue[];
  recommendedActions: string[];
};

export type CollectionReadinessHealthChecks = {
  checkChromaHealth?: typeof checkChromaHealth;
  checkEmbeddingTarget?: typeof checkEmbeddingTarget;
  checkChatProvider?: typeof checkChatProvider;
};

function makeIssue(
  code: string,
  message: string,
  runtimeConfig: ResolvedConfig,
  recommendedActionOverride?: string,
): CollectionReadinessIssue {
  const recommendedAction = recommendedActionOverride ?? recommendedActionFor(code, runtimeConfig);
  return recommendedAction
    ? { code, message, recommendedAction }
    : { code, message };
}

export async function buildCollectionReadinessPayload(
  registry: CollectionRegistry,
  context: RequestContext,
  collection: RagCollection,
  runtimeConfig: ResolvedConfig,
  healthChecks?: CollectionReadinessHealthChecks,
  /**
   * The app's one vector store adapter, so the readability check talks to the store the app was given; the
   * config-built one is only a fallback for a caller that has none.
   */
  vectorStoreAdapter?: VectorStoreAdapter,
): Promise<CollectionReadinessPayload> {
  const activeJob = await registry.getActiveJobForCollection(context, collection.id);
  // Reads use the embedding the active index was built with (and its service), so that is what is checked here.
  const readEmbedding = await resolveEmbeddingTarget({
    registry,
    runtimeConfig,
    context,
    target: activeEmbeddingTarget(collection),
  });
  const desiredServiceId = normalizeEmbeddingServiceId(collection.embeddingProvider, collection.embeddingServiceId);
  const embeddingStatus = await (healthChecks?.checkEmbeddingTarget ?? checkEmbeddingTarget)(runtimeConfig, readEmbedding);
  const hasActivePhysicalCollection = Boolean(collection.activePhysicalCollection);
  const embeddingModelAvailable = embeddingStatus.ok;
  // The chat LLM is per tenant (not per collection) and optional; it only gates /query.
  const chatTarget = await resolveChatTarget({ registry, runtimeConfig, context });
  const chatEnabled = chatTarget.source !== "none";
  const chatProvider = await (healthChecks?.checkChatProvider ?? checkChatProvider)(runtimeConfig, { target: chatTarget });
  const chatModelAvailable = chatProvider.ok;

  let vectorStoreChunkCount: number | null = null;
  let vectorStoreReadable = false;

  if (collection.activePhysicalCollection) {
    const health = await (healthChecks?.checkChromaHealth ?? checkChromaHealth)(
      runtimeConfig,
      { collectionName: collection.activePhysicalCollection, vectorStoreAdapter },
    );
    vectorStoreReadable = health.details?.collectionReadable === true;
    if (vectorStoreReadable) {
      vectorStoreChunkCount = (health.details?.collectionCount as number | undefined) ?? null;
    }
  }

  const blockers: CollectionReadinessIssue[] = [];
  const warnings: CollectionReadinessIssue[] = [];

  const jobInProgress = activeJob && (activeJob.status === "queued" || activeJob.status === "running") ? activeJob : null;
  if (!hasActivePhysicalCollection) {
    // While the first index is being built, "run re-index" would be the wrong advice: say that it is coming.
    blockers.push(jobInProgress
      ? makeIssue(
        "COLLECTION_NO_ACTIVE_PHYSICAL_COLLECTION",
        `No active physical collection exists yet. Index job ${jobInProgress.id} is building the first one.`,
        runtimeConfig,
        recommendedActionFor("COLLECTION_INDEX_JOB_ACTIVE", runtimeConfig),
      )
      : makeIssue(
        "COLLECTION_NO_ACTIVE_PHYSICAL_COLLECTION",
        "No active physical collection exists. Run re-index first.",
        runtimeConfig,
      ));
  } else if (!vectorStoreReadable) {
    blockers.push(makeIssue(
      "COLLECTION_ACTIVE_PHYSICAL_UNREADABLE",
      `Active physical collection ${collection.activePhysicalCollection} is not readable.`,
      runtimeConfig,
    ));
  }

  const embeddingReadiness = describeEmbeddingReadiness(embeddingStatus);
  if (embeddingReadiness.status === "fail") {
    blockers.push(makeIssue(embeddingReadiness.code, embeddingReadiness.message, runtimeConfig));
  } else if (embeddingReadiness.status === "warn") {
    warnings.push(makeIssue(embeddingReadiness.code, embeddingReadiness.message, runtimeConfig));
  }

  const chatReadiness = describeChatReadiness(chatProvider, chatTarget);
  if (chatReadiness.status === "fail") {
    blockers.push(makeIssue(chatReadiness.code, chatReadiness.message, runtimeConfig));
  } else if (chatReadiness.status === "warn" || chatReadiness.status === "skip") {
    // Not configured (retrieve-only) or unverifiable: informational, retrieval is unaffected.
    warnings.push(makeIssue(chatReadiness.code, chatReadiness.message, runtimeConfig));
  }

  if (jobInProgress) {
    warnings.push(makeIssue(
      "COLLECTION_INDEX_JOB_ACTIVE",
      jobInProgress.status === "running"
        ? `Index job ${jobInProgress.id} is running.`
        : `Index job ${jobInProgress.id} is queued.`,
      runtimeConfig,
    ));
  }

  const retrieveReady = vectorStoreReadable && embeddingModelAvailable;
  const queryReady = retrieveReady && chatEnabled && chatModelAvailable;

  return {
    id: collection.id,
    status: collection.status,
    hasActivePhysicalCollection,
    activeVersion: collection.activeVersion ?? null,
    activeJob: activeJob ? { id: activeJob.id, status: activeJob.status } : null,
    vectorStoreReadable,
    vectorStoreChunkCount,
    modelAvailability: {
      embeddingProvider: readEmbedding.provider,
      embeddingModel: readEmbedding.model,
      ...(readEmbedding.serviceId ? { embeddingServiceId: readEmbedding.serviceId } : {}),
      embeddingModelAvailable,
      chatModel: chatEnabled ? chatTarget.model : null,
      chatServiceId: chatEnabled ? chatTarget.serviceId : null,
      chatModelAvailable,
      ...(collection.embeddingProvider !== readEmbedding.provider
        || collection.embeddingModel !== readEmbedding.model
        || desiredServiceId !== (readEmbedding.serviceId ?? null)
        ? {
          desiredEmbeddingProvider: collection.embeddingProvider,
          desiredEmbeddingModel: collection.embeddingModel,
          ...(desiredServiceId ? { desiredEmbeddingServiceId: desiredServiceId } : {}),
        }
        : {}),
    },
    capabilities: {
      query: queryReady,
      retrieve: retrieveReady,
      reindex: true,
    },
    blockers,
    warnings,
    recommendedActions: unique(
      [...blockers, ...warnings]
        .map((issue) => issue.recommendedAction)
        .filter((action): action is string => Boolean(action)),
    ),
  };
}
