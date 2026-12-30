import { z } from "zod";
import { MAX_RETRIEVAL_K } from "../config.js";
import { KEYWORD_WEIGHT_MAX, KEYWORD_WEIGHT_MIN } from "../keywordIndex/limits.js";
import { NEIGHBOUR_WINDOW_MAX, NEIGHBOUR_WINDOW_MIN } from "../neighbours.js";
import { MMR_LAMBDA_MAX, MMR_LAMBDA_MIN } from "../mmr.js";
import { EMBEDDING_PROVIDERS } from "../embeddings/models.js";
import { isOcrLanguage, MAX_OCR_LANGUAGES, normalizeOcrLanguages } from "../ocr/settings.js";
import { isJsonFieldPath, JSON_METADATA_FIELDS_MAX, normalizeJsonMapping } from "../ingestion/jsonMapping.js";
import { MAX_SYSTEM_PROMPT_CHARS } from "../systemPrompts.js";
import {
  builtinRerankModelIds,
  MAX_RERANK_CANDIDATES,
  MIN_RERANK_CANDIDATES,
} from "../reranking/models.js";

/** A collection's own system prompt (its chatbot's character); the retrieved context is always added by the server. */
const systemPromptSchema = z.string().trim().min(1).max(MAX_SYSTEM_PROMPT_CHARS);

/** Optional reranker settings (query time only; null = off / default / no filter). The model id itself is only
   length-checked here: with no rerank service it must be a built-in model, with one it is whatever the service
   hosts — the combination is validated against the effective settings in the routes (validateRerankSelection). */
const rerankModelSchema = z.string().trim().min(1);
const rerankCandidatesSchema = z.number().int().min(MIN_RERANK_CANDIDATES).max(MAX_RERANK_CANDIDATES);
const rerankMinScoreSchema = z.number().min(0).max(1);

/** Hybrid search (query time only): the keyword ranking's weight in the fusion; null = the default weight. */
const keywordWeightSchema = z.number().min(KEYWORD_WEIGHT_MIN).max(KEYWORD_WEIGHT_MAX);

/** Neighbouring passages (query time only): passages on each side of a passage found; null = the default window. */
const neighbourWindowSchema = z.number().int().min(NEIGHBOUR_WINDOW_MIN).max(NEIGHBOUR_WINDOW_MAX);

/** MMR diversity (query time only): relevance against diversity in the re-picking; null = the default lambda. */
const mmrLambdaSchema = z.number().min(MMR_LAMBDA_MIN).max(MMR_LAMBDA_MAX);

/** OCR at indexing time: tesseract.js-data language codes, lower case; null on update = the default list. */
const ocrLanguagesSchema = z.array(
  z.string().trim().toLowerCase().refine(isOcrLanguage, {
    error: () => `ocrLanguages entries must be tesseract.js-data language codes (for example eng or tur; see GET /v1/admin/server-info ocr.languages).`,
  }),
).min(1).max(MAX_OCR_LANGUAGES).transform((languages) => normalizeOcrLanguages(languages));

/** A dot-separated object field path of a JSON record (arrays are not traversed). */
const jsonFieldPathSchema = z.string().trim().refine(isJsonFieldPath, {
  error: () => "JSON field paths must be non-empty dot-separated object paths of at most 128 characters.",
});

/**
 * How JSON/JSON Lines records become documents. The object is replaced as a whole on update; its omitted parts take
 * the defaults (text, id, every primitive top-level field as metadata). null on update resets it to the default.
 */
const jsonMappingSchema = z.strictObject({
  textField: jsonFieldPathSchema.optional(),
  idField: jsonFieldPathSchema.nullable().optional(),
  metadataFields: z.array(jsonFieldPathSchema).max(JSON_METADATA_FIELDS_MAX).nullable().optional(),
}).transform((mapping) => normalizeJsonMapping(mapping));

export const collectionCreateSchema = z.strictObject({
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
  systemPrompt: systemPromptSchema.optional(),
  /** Subfolder of the server's source folders root; null/absent = uploaded documents. Content is checked elsewhere. */
  sourceFolder: z.string().trim().min(1).max(1024).nullable().optional(),
  rerankModel: rerankModelSchema.nullable().optional(),
  rerankCandidates: rerankCandidatesSchema.nullable().optional(),
  rerankMinScore: rerankMinScoreSchema.nullable().optional(),
  /** The rerank services entry the model is reranked at (external reranker); null = the built-in reranker. */
  rerankServiceId: z.string().trim().min(1).nullable().optional(),
  hybridSearch: z.boolean().optional(),
  keywordWeight: keywordWeightSchema.nullable().optional(),
  neighbourPassages: z.boolean().optional(),
  neighbourWindow: neighbourWindowSchema.nullable().optional(),
  mmr: z.boolean().optional(),
  mmrLambda: mmrLambdaSchema.nullable().optional(),
  ocr: z.boolean().optional(),
  ocrLanguages: ocrLanguagesSchema.nullable().optional(),
  jsonMapping: jsonMappingSchema.nullable().optional(),
});

export const collectionUpdateSchema = z.strictObject({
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
  /** null: back to the default (the tenant's, else the built-in prompt). */
  systemPrompt: systemPromptSchema.nullable().optional(),
  /** A folder can be changed, not removed. Content is checked elsewhere. */
  sourceFolder: z.string().trim().min(1).max(1024).optional(),
  rerankModel: rerankModelSchema.nullable().optional(),
  rerankCandidates: rerankCandidatesSchema.nullable().optional(),
  rerankMinScore: rerankMinScoreSchema.nullable().optional(),
  /** The rerank services entry the model is reranked at (external reranker); null = the built-in reranker. */
  rerankServiceId: z.string().trim().min(1).nullable().optional(),
  hybridSearch: z.boolean().optional(),
  keywordWeight: keywordWeightSchema.nullable().optional(),
  neighbourPassages: z.boolean().optional(),
  neighbourWindow: neighbourWindowSchema.nullable().optional(),
  mmr: z.boolean().optional(),
  mmrLambda: mmrLambdaSchema.nullable().optional(),
  ocr: z.boolean().optional(),
  ocrLanguages: ocrLanguagesSchema.nullable().optional(),
  jsonMapping: jsonMappingSchema.nullable().optional(),
});
