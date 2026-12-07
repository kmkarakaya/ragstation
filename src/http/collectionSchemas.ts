import { z } from "zod";
import { MAX_RETRIEVAL_K } from "../config.js";
import { KEYWORD_WEIGHT_MAX, KEYWORD_WEIGHT_MIN } from "../keywordIndex/limits.js";
import { NEIGHBOUR_WINDOW_MAX, NEIGHBOUR_WINDOW_MIN } from "../neighbours.js";
import { EMBEDDING_PROVIDERS } from "../embeddings/models.js";
import { MAX_SYSTEM_PROMPT_CHARS } from "../systemPrompts.js";
import {
  builtinRerankModelIds,
  MAX_RERANK_CANDIDATES,
  MIN_RERANK_CANDIDATES,
} from "../reranking/models.js";

/** A collection's own system prompt (its chatbot's character); the retrieved context is always added by the server. */
const systemPromptSchema = z.string().trim().min(1).max(MAX_SYSTEM_PROMPT_CHARS);

/** Optional reranker settings (query time only; null = off / default / no filter). */
/** A reranker a collection can choose: the one that comes with RAGStation, or a ready one that was added. */
export const rerankModelSchema = z.string().trim().refine(
  (model) => builtinRerankModelIds().includes(model),
  // A function: the list includes models added at runtime (Retrieval models).
  () => ({ message: `rerankModel must be one of: ${builtinRerankModelIds().join(", ")}.` }),
);
const rerankCandidatesSchema = z.number().int().min(MIN_RERANK_CANDIDATES).max(MAX_RERANK_CANDIDATES);
const rerankMinScoreSchema = z.number().min(0).max(1);

/** Hybrid search (query time only): the keyword ranking's weight in the fusion; null = the default weight. */
const keywordWeightSchema = z.number().min(KEYWORD_WEIGHT_MIN).max(KEYWORD_WEIGHT_MAX);

/** Neighbouring passages (query time only): passages on each side of a passage found; null = the default window. */
const neighbourWindowSchema = z.number().int().min(NEIGHBOUR_WINDOW_MIN).max(NEIGHBOUR_WINDOW_MAX);

export const collectionCreateSchema = z.object({
  displayName: z.string().trim().min(1),
  description: z.string().optional(),
  distanceMetric: z.enum(["l2", "cosine", "ip"]).optional(),
  chunkSize: z.number().int().positive().optional(),
  chunkOverlap: z.number().int().nonnegative().optional(),
  retrievalK: z.number().int().positive().max(MAX_RETRIEVAL_K).optional(),
  retrievalDistanceThreshold: z.number().nonnegative().optional(),
  embeddingProvider: z.enum(EMBEDDING_PROVIDERS).optional(),
  embeddingModel: z.string().trim().min(1).optional(),
  /** openai-compatible only: the id of an embedding service (admin panel: Embedding services). */
  embeddingServiceId: z.string().trim().min(1).optional(),
  /** An installed vector store's id (GET /v1/admin/vector-stores); default: the server's default store. */
  vectorStoreId: z.string().trim().min(1).max(64).optional(),
  systemPrompt: systemPromptSchema.optional(),
  /** Subfolder of the server's source folders root; null/absent = uploaded documents. Content is checked elsewhere. */
  sourceFolder: z.string().trim().min(1).max(1024).nullable().optional(),
  rerankModel: rerankModelSchema.nullable().optional(),
  rerankCandidates: rerankCandidatesSchema.nullable().optional(),
  rerankMinScore: rerankMinScoreSchema.nullable().optional(),
  hybridSearch: z.boolean().optional(),
  keywordWeight: keywordWeightSchema.nullable().optional(),
  neighbourPassages: z.boolean().optional(),
  neighbourWindow: neighbourWindowSchema.nullable().optional(),
}).strict();

export const collectionUpdateSchema = z.object({
  displayName: z.string().trim().min(1).optional(),
  description: z.string().nullable().optional(),
  distanceMetric: z.enum(["l2", "cosine", "ip"]).optional(),
  chunkSize: z.number().int().positive().optional(),
  chunkOverlap: z.number().int().nonnegative().optional(),
  retrievalK: z.number().int().positive().max(MAX_RETRIEVAL_K).optional(),
  retrievalDistanceThreshold: z.number().nonnegative().optional(),
  embeddingProvider: z.enum(EMBEDDING_PROVIDERS).optional(),
  embeddingModel: z.string().trim().min(1).optional(),
  embeddingServiceId: z.string().trim().min(1).optional(),
  /** Moves the collection to another installed store with the next re-index (its vectors are copied, not re-embedded). */
  vectorStoreId: z.string().trim().min(1).max(64).optional(),
  /** null: back to the default (the tenant's, else the built-in prompt). */
  systemPrompt: systemPromptSchema.nullable().optional(),
  /** A folder can be changed, not removed. Content is checked elsewhere. */
  sourceFolder: z.string().trim().min(1).max(1024).optional(),
  rerankModel: rerankModelSchema.nullable().optional(),
  rerankCandidates: rerankCandidatesSchema.nullable().optional(),
  rerankMinScore: rerankMinScoreSchema.nullable().optional(),
  hybridSearch: z.boolean().optional(),
  keywordWeight: keywordWeightSchema.nullable().optional(),
  neighbourPassages: z.boolean().optional(),
  neighbourWindow: neighbourWindowSchema.nullable().optional(),
}).strict();
