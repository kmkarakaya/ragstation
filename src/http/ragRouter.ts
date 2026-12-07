import express from "express";
import type { Request, Response, NextFunction } from "express";
import { z } from "zod";
import type { AppDependencies } from "../app.js";
import { HttpError } from "./errors.js";
import { config, MAX_RETRIEVAL_K, type ResolvedConfig } from "../config.js";
import type { RequestContext } from "./requestContext.js";
import {
  requireVisibleRagCollection,
  resolveActiveVectorStore,
  resolveReadableCollection,
} from "../collections/resolveReadableCollection.js";
import { activeEmbeddingDimensions, desiredVectorStoreId } from "../collections/indexState.js";
import { vectorStoresFor } from "../vectorstores/resolver.js";
import { retrieveSources, answerQuestion, type RagAuditDetails, type HybridSettings, type NeighbourSettings, type RerankSettings } from "../rag.js";
import { auditSafeText } from "../observability/auditThrottle.js";
import { activeEmbeddingTarget } from "../embeddings/index.js";
import { resolveEmbeddingTarget } from "../embeddings/services.js";
import { chatNotConfiguredMessage, isChatTargetReady } from "../chat.js";
import { resolveChatTarget } from "../chatServices.js";
import { loadCollectionSystemPrompt } from "../systemPrompts.js";
import { buildCollectionReadinessPayload } from "./collectionReadiness.js";
import type { RagCollection } from "../collections/types.js";
import { openStageStream, wantsStageStream, type StageStream } from "./stageStream.js";

function mapToPublicCollectionDTO(c: RagCollection) {
  return {
    id: c.id,
    displayName: c.displayName,
    description: c.description ?? null,
    status: c.status,
    indexedFileCount: c.indexedFileCount ?? null,
    chunkCount: c.chunkCount ?? null,
    activeVersion: c.activeVersion ?? null,
    // The store the next re-index builds in, and the one the active index is in (null without one).
    vectorStoreId: desiredVectorStoreId(c),
    activeVectorStoreId: c.activePhysicalCollection ? c.activeVectorStoreId ?? null : null,
    updatedAt: c.updatedAt,
    indexState: c.indexState ?? null,
    readyUrl: `/v1/rag/collections/${c.id}/ready`,
    queryUrl: `/v1/rag/collections/${c.id}/query`,
    retrieveUrl: `/v1/rag/collections/${c.id}/retrieve`,
  };
}

function createRequestAbortSignal(req: Request, res: Response): AbortSignal {
  const controller = new AbortController();

  req.on("aborted", () => controller.abort());
  res.on("close", () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  });

  return controller.signal;
}

/**
 * Fields a request with an access key does not get: which services and models serve the collection, and its index
 * version. A key is publishable (anyone who opens a page that uses it can read these answers) and apps do not need
 * them; the tenant's own clients (admin panel, sessions, header requests) still get them.
 */
const SERVICE_DETAIL_FIELDS = [
  "activeVersion", "chatModel", "chatServiceId", "embeddingProvider", "embeddingModel", "embeddingServiceId",
  "vectorStoreId", "activeVectorStoreId",
] as const;

function forCaller(context: RequestContext, body: Record<string, unknown>): Record<string, unknown> {
  if (!context.accessKey) return body;
  const trimmed = { ...body };
  for (const field of SERVICE_DETAIL_FIELDS) delete trimmed[field];
  return trimmed;
}

/** The same body as JSON, or as the stream's final `result` event. */
function sendResult(res: Response, stream: StageStream | null, body: unknown): void {
  if (stream) stream.result(body);
  else res.json(body);
}

export function createRagRouter(deps: AppDependencies, runtimeConfig: ResolvedConfig = deps.runtimeConfig ?? config) {
  const router = express.Router({ caseSensitive: true });
  const retrieve = deps.ragHandlers?.retrieveSources ?? retrieveSources;
  const answer = deps.ragHandlers?.answerQuestion ?? answerQuestion;
  const resolveCollection = deps.ragHandlers?.resolveReadableCollection ?? resolveReadableCollection;
  const vectorStores = vectorStoresFor(runtimeConfig, deps.vectorStores);
  /** A request's audit details; the question only with the setting auditQuestionText (personal data). */
  const auditBag = (question: string): RagAuditDetails =>
    runtimeConfig.auditQuestionText === true ? { question: auditSafeText(question, 500) } : {};

  const requireRegistry = (req: Request, _res: Response, next: NextFunction) => {
    if (!deps.registry) {
      next(new HttpError(500, "INTERNAL_ERROR", "Registry is not available"));
      return;
    }
    next();
  };

  router.get("/collections", requireRegistry, async (req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      const visible = await deps.registry!.listVisibleCollections(context);
      // An access key sees only its own collection.
      const collections = context.accessKey
        ? visible.filter((collection) => collection.id === context.accessKey!.collectionId)
        : visible;

      const mapped = collections.map(mapToPublicCollectionDTO);

      res.json({ collections: mapped });
    } catch (error) {
      next(error);
    }
  });

  router.get("/collections/:collectionId", requireRegistry, async (req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      const collectionId = req.params.collectionId as string;
      const collection = await requireVisibleRagCollection(deps.registry!, context, collectionId);
      res.json({ collection: mapToPublicCollectionDTO(collection) });
    } catch (error) {
      next(error);
    }
  });

  router.get("/collections/:collectionId/ready", requireRegistry, async (req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      const collectionId = req.params.collectionId as string;
      const collection = await requireVisibleRagCollection(deps.registry!, context, collectionId);
      const readiness = await buildCollectionReadinessPayload(
        deps.registry!,
        context,
        collection,
        runtimeConfig,
        deps.healthChecks,
        vectorStores,
      );

      // An app with an access key gets what it needs to enable its buttons; the full report (models, service
      // addresses in messages, blockers) is for the tenant's own tools.
      if (context.accessKey) {
        res.json({
          id: readiness.id,
          status: readiness.status,
          activeVersion: readiness.activeVersion,
          capabilities: readiness.capabilities,
        });
        return;
      }
      res.json(readiness);
    } catch (error) {
      next(error);
    }
  });

  const retrieveSchema = z.object({
    question: z.string().trim().min(1),
    k: z.number().int().positive().max(MAX_RETRIEVAL_K).optional(),
  }).strict();

  // With `Accept: text/event-stream` the work is streamed: stage events, then one result or error event.
  // Errors found before the work starts (body, access, readiness) are normal HTTP errors in both modes.
  router.post("/collections/:collectionId/retrieve", requireRegistry, async (req, res, next) => {
    const requestStartedAt = Date.now();
    let stream: StageStream | null = null;
    try {
      const parsed = retrieveSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid retrieve payload", { issues: parsed.error.issues });
      }

      const context = res.locals.requestContext as RequestContext;
      
      const abortSignal = createRequestAbortSignal(req, res);

      const collection = await resolveCollection(req, { registry: deps.registry!, vectorStores }, runtimeConfig, {
        abortSignal,
        timeoutMs: runtimeConfig.ragTimeoutMs,
        logEvent: deps.logEvent,
        jobQueuePosition: deps.jobRunner?.queuePosition?.bind(deps.jobRunner),
      });
      // Reads always use the embedding the active index was built with (and its service), never the default.
      const embedding = await resolveEmbeddingTarget({
        registry: deps.registry,
        runtimeConfig,
        context,
        target: activeEmbeddingTarget(collection),
      });
      res.locals.collectionId = collection.id;
      res.locals.physicalCollection = collection.activePhysicalCollection;
      if (wantsStageStream(req)) stream = openStageStream(res);

      // What the search learns goes into this request's one audit row (written by the request log, also on failure).
      const audit = auditBag(parsed.data.question);
      res.locals.auditDetails = audit;
      const result = await retrieve(parsed.data.question, {
        collectionId: collection.id,
        collectionName: collection.activePhysicalCollection!,
        k: parsed.data.k ?? collection.retrievalK,
        runtimeConfig,
        embeddingProvider: embedding.provider,
        embeddingModel: embedding.model,
        embeddingTarget: embedding,
        retrievalDistanceThreshold: collection.retrievalDistanceThreshold,
        ...collectionRerank(collection),
        ...collectionHybrid(collection),
        ...collectionNeighbours(collection),
        keywordIndex: deps.keywordIndex,
        context,
        abortSignal,
        audit,
        onStage: stream?.stage,
        // resolveCollection already checked that the active physical collection is readable in its vector store.
        collectionVerified: true,
        // The store of the active index, and its recorded vector length (checked before the search).
        store: resolveActiveVectorStore(vectorStores, collection),
        ...(activeEmbeddingDimensions(collection) !== null ? { expectedDimensions: activeEmbeddingDimensions(collection) } : {}),
        requestStartedAt,
      });
      const publicResult = result;

      sendResult(res, stream, forCaller(context, {
        question: parsed.data.question,
        k: parsed.data.k ?? collection.retrievalK,
        sourceCount: publicResult.sources.length,
        ...publicResult,
        collectionId: collection.id,
        collectionDisplayName: collection.displayName,
        activeVersion: collection.activeVersion,
        embeddingProvider: embedding.provider,
        embeddingModel: embedding.model,
        ...(embedding.serviceId ? { embeddingServiceId: embedding.serviceId } : {}),
      }));
    } catch (error) {
      if (stream) stream.fail(error);
      else next(error);
    }
  });

  const querySchema = z.object({
    question: z.string().trim().min(1),
  }).strict();

  router.post("/collections/:collectionId/query", requireRegistry, async (req, res, next) => {
    const requestStartedAt = Date.now();
    let stream: StageStream | null = null;
    try {
      const context = res.locals.requestContext as RequestContext;
      const parsed = querySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid query payload", { issues: parsed.error.issues });
      }
      
      const abortSignal = createRequestAbortSignal(req, res);

      const collection = await resolveCollection(req, { registry: deps.registry!, vectorStores }, runtimeConfig, {
        abortSignal,
        timeoutMs: runtimeConfig.ragTimeoutMs,
        logEvent: deps.logEvent,
        jobQueuePosition: deps.jobRunner?.queuePosition?.bind(deps.jobRunner),
      });
      res.locals.collectionId = collection.id;
      res.locals.physicalCollection = collection.activePhysicalCollection;
      // Answer generation is optional; without a chat LLM the API is retrieve-only. The chat LLM is the tenant's
      // choice (admin panel: Chat services). Checked after the collection, so another tenant's collection is
      // always 403/404. No Retry-After: this is a configuration state, not a transient overload.
      const chatTarget = await resolveChatTarget({ registry: deps.registry, runtimeConfig, context });
      if (!isChatTargetReady(chatTarget)) {
        throw new HttpError(503, "CHAT_NOT_CONFIGURED", chatNotConfiguredMessage(chatTarget));
      }
      const embedding = await resolveEmbeddingTarget({
        registry: deps.registry,
        runtimeConfig,
        context,
        target: activeEmbeddingTarget(collection),
      });
      // The collection's character: its own prompt, else the tenant's default, else the built-in one.
      const systemPrompt = await loadCollectionSystemPrompt(deps.registry, context, collection);
      if (wantsStageStream(req)) stream = openStageStream(res);

      const audit = auditBag(parsed.data.question);
      res.locals.auditDetails = audit;
      const result = await answer(parsed.data.question, {
        collectionId: collection.id,
        collectionName: collection.activePhysicalCollection!,
        retrievalK: collection.retrievalK,
        runtimeConfig,
        embeddingProvider: embedding.provider,
        embeddingModel: embedding.model,
        embeddingTarget: embedding,
        chatTarget,
        systemPrompt: systemPrompt.text,
        retrievalDistanceThreshold: collection.retrievalDistanceThreshold,
        ...collectionRerank(collection),
        ...collectionHybrid(collection),
        ...collectionNeighbours(collection),
        keywordIndex: deps.keywordIndex,
        context,
        abortSignal,
        audit,
        onStage: stream?.stage,
        // resolveCollection already checked that the active physical collection is readable in its vector store.
        collectionVerified: true,
        // The store of the active index, and its recorded vector length (checked before the search).
        store: resolveActiveVectorStore(vectorStores, collection),
        ...(activeEmbeddingDimensions(collection) !== null ? { expectedDimensions: activeEmbeddingDimensions(collection) } : {}),
        requestStartedAt,
      });
      const { chatModel, chatServiceId, embeddingProvider, embeddingModel, ...publicResult } = result;

      sendResult(res, stream, forCaller(context, {
        ...publicResult,
        collectionId: collection.id,
        collectionDisplayName: collection.displayName,
        activeVersion: collection.activeVersion,
        chatModel,
        chatServiceId,
        embeddingProvider,
        embeddingModel,
        ...(embedding.serviceId ? { embeddingServiceId: embedding.serviceId } : {}),
      }));
    } catch (error) {
      if (stream) stream.fail(error);
      else next(error);
    }
  });

  return router;
}

/** The collection's reranker settings for retrieveSources / answerQuestion; none when it has no reranker. */
function collectionRerank(collection: RagCollection): { rerank?: RerankSettings } {
  return collection.rerankModel
    ? { rerank: { model: collection.rerankModel, candidates: collection.rerankCandidates, minScore: collection.rerankMinScore } }
    : {};
}

/** The collection's hybrid search settings for retrieveSources / answerQuestion; none when it has it off. */
function collectionHybrid(collection: RagCollection): { hybrid?: HybridSettings } {
  if (!collection.hybridSearch) return {};
  // The metric of the active index: a changed one applies only after the re-index.
  const distanceMetric = collection.indexState?.activeSnapshot?.distanceMetric ?? collection.distanceMetric;
  return { hybrid: { weight: collection.keywordWeight, distanceMetric } };
}

/** The collection's neighbouring passages for retrieveSources / answerQuestion; none when it has them off. */
function collectionNeighbours(collection: RagCollection): { neighbours?: NeighbourSettings } {
  return collection.neighbourPassages ? { neighbours: { window: collection.neighbourWindow } } : {};
}
