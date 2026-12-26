import type { ResolvedConfig } from "../config.js";
import type { EmbeddingTarget } from "../embeddings/index.js";
import type { RequestContext } from "../http/requestContext.js";
import type { KeywordIndex } from "../keywordIndex/store.js";
import { auditSafeText } from "../observability/auditThrottle.js";
import {
  retrieveSources,
  type HybridSettings,
  type NeighbourSettings,
  type RagAuditDetails,
  type RerankSettings,
  type RetrievalResult,
  type StageListener,
} from "../rag.js";
import type { MmrSettings } from "../mmr.js";
import type { SearchFileScope } from "../documents/searchFiles.js";
import type { NormalizedMetadataFilter } from "../metadataFilter.js";
import type { VectorStoreAdapter } from "../vectorStores/types.js";
import type { RagCollection } from "./types.js";

/**
 * The search settings a collection carries, as retrieveSources / answerQuestion take them: its MMR diversity,
 * reranker, hybrid search and neighbouring passages, each present only when the collection has it on.
 */
export function collectionSearchSettings(collection: RagCollection): {
  mmr?: MmrSettings;
  rerank?: RerankSettings;
  hybrid?: HybridSettings;
  neighbours?: NeighbourSettings;
} {
  return {
    ...(collection.mmr ? { mmr: { lambda: collection.mmrLambda } } : {}),
    ...(collection.rerankModel
      ? { rerank: { model: collection.rerankModel, candidates: collection.rerankCandidates, minScore: collection.rerankMinScore } }
      : {}),
    ...(collection.hybridSearch ? { hybrid: { weight: collection.keywordWeight } } : {}),
    ...(collection.neighbourPassages ? { neighbours: { window: collection.neighbourWindow } } : {}),
  };
}

/**
 * What a search's audit row starts with: the question, and only with the setting auditQuestionText (it is
 * personal data). The search adds what it learns to the same object (see RagAuditDetails).
 */
export function questionAuditDetails(question: string, runtimeConfig: ResolvedConfig): RagAuditDetails {
  return runtimeConfig.auditQuestionText === true ? { question: auditSafeText(question, 500) } : {};
}

/**
 * One search of a collection with the collection's own settings, for any caller: no Express request or response.
 * The caller brings a readable collection (resolveReadableCollection / resolveReadableCollectionById) and the
 * embedding its active index was built with (resolveEmbeddingTarget), and gets the search result with the number
 * of passages that was asked for (`k`, or the collection's own retrievalK).
 */
export async function searchCollection(
  question: string,
  input: {
    /** A readable collection: its active index is the one searched. */
    collection: RagCollection;
    /** The collection's active embedding with its service connection; never the default. */
    embedding: EmbeddingTarget;
    /** How many passages the caller asked for; the collection's retrievalK when it did not say. */
    k?: number;
    /** The documents this search reads (the caller resolved the request's `files`); absent = all. */
    sourceFiles?: SearchFileScope;
    /** The metadata conditions the searched chunks satisfy (the caller validated the request's `metadata`). */
    metadataFilter?: NormalizedMetadataFilter;
    runtimeConfig: ResolvedConfig;
    context: RequestContext;
    abortSignal?: AbortSignal;
    /** Filled with what the search learned, for the caller's one audit row. */
    audit?: RagAuditDetails;
    /** Called as the search moves through its stages. */
    onStage?: StageListener;
    /** When the caller's request started: timings.totalMs then also counts the checks done before the search. */
    requestStartedAt?: number;
    keywordIndex?: KeywordIndex;
    vectorStoreAdapter?: VectorStoreAdapter;
    /** The search itself (tests inject a fake); defaults to retrieveSources. */
    retrieve?: (question: string, options: Parameters<typeof retrieveSources>[1]) => Promise<RetrievalResult>;
  },
): Promise<{ k: number; result: RetrievalResult }> {
  const { collection, embedding } = input;
  const k = input.k ?? collection.retrievalK;
  const result = await (input.retrieve ?? retrieveSources)(question, {
    collectionId: collection.id,
    collectionName: collection.activePhysicalCollection!,
    k,
    ...(input.sourceFiles ? { sourceFiles: input.sourceFiles } : {}),
    ...(input.metadataFilter ? { metadataFilter: input.metadataFilter } : {}),
    runtimeConfig: input.runtimeConfig,
    embeddingProvider: embedding.provider,
    embeddingModel: embedding.model,
    embeddingTarget: embedding,
    retrievalDistanceThreshold: collection.retrievalDistanceThreshold,
    ...collectionSearchSettings(collection),
    keywordIndex: input.keywordIndex,
    vectorStoreAdapter: input.vectorStoreAdapter,
    context: input.context,
    abortSignal: input.abortSignal,
    audit: input.audit,
    onStage: input.onStage,
    // The caller's readability check already found the active physical collection in the vector store.
    collectionVerified: true,
    requestStartedAt: input.requestStartedAt,
  });
  return { k, result };
}
