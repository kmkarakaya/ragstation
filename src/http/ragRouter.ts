import express from "express";
import type { Request, Response, NextFunction } from "express";
import { z } from "zod";
import type { AppDependencies } from "../app.js";
import { HttpError } from "./errors.js";
import { config, MAX_RETRIEVAL_K, type ResolvedConfig } from "../config.js";
import type { RequestContext } from "./requestContext.js";
import { listVisibleRagCollections, requireVisibleRagCollection, resolveReadableCollection } from "../collections/resolveReadableCollection.js";
import { collectionRerankRunner, collectionSearchSettings, questionAuditDetails, searchCollection } from "../collections/searchCollection.js";
import { normalizeMetadataFilter } from "../metadataFilter.js";
import { resolveSearchFiles } from "../documents/searchFiles.js";
import { auditSafeText } from "../observability/auditThrottle.js";
import { answerQuestion } from "../rag.js";
import { activeEmbeddingTarget } from "../embeddings/index.js";
import { resolveEmbeddingTarget } from "../embeddings/services.js";
import { chatNotConfiguredMessage, isChatTargetReady } from "../chat.js";
import { resolveChatTarget } from "../chatServices.js";
import { loadCollectionSystemPrompt } from "../systemPrompts.js";
import { buildCollectionReadinessPayload } from "./collectionReadiness.js";
import type { RagCollection } from "../collections/types.js";
import { openStageStream, wantsStageStream, type StageStream } from "./stageStream.js";
import { createMcpEndpoint } from "../mcp/server.js";

function mapToPublicCollectionDTO(c: RagCollection) {
  return {
    id: c.id,
    displayName: c.displayName,
    description: c.description ?? null,
    status: c.status,
    indexedFileCount: c.indexedFileCount ?? null,
    chunkCount: c.chunkCount ?? null,
    activeVersion: c.activeVersion ?? null,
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
const SERVICE_DETAIL_FIELDS = ["activeVersion", "chatModel", "chatServiceId", "embeddingProvider", "embeddingModel", "embeddingServiceId"] as const;

function forCaller(context: RequestContext, body: Record<string, unknown>): Record<string, unknown> {
  if (!context.accessKey) return body;
  const trimmed = { ...body };
  for (const field of SERVICE_DETAIL_FIELDS) delete trimmed[field];
  return trimmed;
}

// `files` is bounded by the setting maxSearchFiles, which a running server can change, so the count is checked
// in the handler (SEARCH_FILES_TOO_MANY) and not here.
const searchFiles = z.array(z.string().trim().min(1)).min(1).optional();
// `metadata` is validated by normalizeMetadataFilter, not by zod: the conditions' errors are worded for the
// caller ("metadata.year.gte must be a number"), which a zod union of every shape would not survive readably.
// A refused condition (MetadataFilterError) is mapped to the 400 INVALID_METADATA_FILTER by buildErrorReply,
// the one home of the error-to-answer mapping, so the MCP search tool answers it the same way.
const metadataConditions = z.record(z.string(), z.unknown()).optional();

/**
 * What `/retrieve` and `/query` take. Out of `createRagRouter` because their option list is a fact other files
 * need: the generated code samples send the question and name the rest
 * (src/snippets/collectionSnippets.ts), and `test/snippets.test.ts` checks that an option added to a schema and
 * left out of every sample fails a test instead of going unmentioned.
 */
export const retrieveRequestSchema = z.strictObject({
  question: z.string().trim().min(1),
  k: z.number().int().positive().max(MAX_RETRIEVAL_K).optional(),
  files: searchFiles,
  metadata: metadataConditions,
});

export const queryRequestSchema = z.strictObject({
  question: z.string().trim().min(1),
  files: searchFiles,
  metadata: metadataConditions,
});

/** The same body as JSON, or as the stream's final `result` event. */
function sendResult(res: Response, stream: StageStream | null, body: unknown): void {
  if (stream) stream.result(body);
  else res.json(body);
}

export function createRagRouter(deps: AppDependencies, runtimeConfig: ResolvedConfig = deps.runtimeConfig ?? config) {
  const router = express.Router({ caseSensitive: true });
  const answer = deps.ragHandlers?.answerQuestion ?? answerQuestion;
  const resolveCollection = deps.ragHandlers?.resolveReadableCollection ?? resolveReadableCollection;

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
      const collections = await listVisibleRagCollections(deps.registry!, context);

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
        deps.vectorStoreAdapter,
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

  // With `Accept: text/event-stream` the work is streamed: stage events, then one result or error event.
  // Errors found before the work starts (body, access, readiness) are normal HTTP errors in both modes.
  router.post("/collections/:collectionId/retrieve", requireRegistry, async (req, res, next) => {
    const requestStartedAt = Date.now();
    let stream: StageStream | null = null;
    try {
      const parsed = retrieveRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid retrieve payload", { issues: parsed.error.issues });
      }

      const context = res.locals.requestContext as RequestContext;
      
      const abortSignal = createRequestAbortSignal(req, res);

      const collection = await resolveCollection(req, { registry: deps.registry! }, runtimeConfig, {
        abortSignal,
        timeoutMs: runtimeConfig.ragTimeoutMs,
        logEvent: deps.logEvent,
        vectorStoreAdapter: deps.vectorStoreAdapter,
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

      // The documents this search reads: the request's names, checked against the collection's document list and
      // turned into the paths the chunks store. Before the stream opens, so a name that is not there is a 400 in
      // both modes, not an error event of a stream that already started.
      const searched = parsed.data.files
        ? await resolveSearchFiles({ runtimeConfig, collection, files: parsed.data.files })
        : undefined;
      // The metadata conditions the chunks must satisfy, validated and translated to the stored keys. Like the file
      // names above, before the stream opens: a malformed condition is a 400 in both modes, not an error event of a
      // stream that already started.
      const metadataFilter = normalizeMetadataFilter(parsed.data.metadata);
      if (wantsStageStream(req)) stream = openStageStream(res);

      // What the search learns goes into this request's one audit row (written by the request log, also on failure).
      const audit = questionAuditDetails(parsed.data.question, runtimeConfig);
      // Which documents were searched, so an operator can tell a filtered search from a whole-collection one.
      if (searched) audit.files = searched.files.map((name) => auditSafeText(name, 255));
      // The audit row keeps the request's own field paths (already bounded: few keys, short values), not the hashed
      // keys the search runs on.
      if (metadataFilter && parsed.data.metadata) audit.metadataFilter = parsed.data.metadata;
      res.locals.auditDetails = audit;
      // resolveCollection already checked that the active physical collection is readable in the vector store.
      const { k, result } = await searchCollection(parsed.data.question, {
        collection,
        embedding,
        k: parsed.data.k,
        sourceFiles: searched,
        metadataFilter,
        runtimeConfig,
        context,
        abortSignal,
        audit,
        onStage: stream?.stage,
        requestStartedAt,
        keywordIndex: deps.keywordIndex,
        vectorStoreAdapter: deps.vectorStoreAdapter,
        retrieve: deps.ragHandlers?.retrieveSources,
        registry: deps.registry,
      });

      sendResult(res, stream, forCaller(context, {
        question: parsed.data.question,
        k,
        ...(searched ? { files: searched.files } : {}),
        sourceCount: result.sources.length,
        ...result,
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

  router.post("/collections/:collectionId/query", requireRegistry, async (req, res, next) => {
    const requestStartedAt = Date.now();
    let stream: StageStream | null = null;
    try {
      const context = res.locals.requestContext as RequestContext;
      const parsed = queryRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid query payload", { issues: parsed.error.issues });
      }
      
      const abortSignal = createRequestAbortSignal(req, res);

      const collection = await resolveCollection(req, { registry: deps.registry! }, runtimeConfig, {
        abortSignal,
        timeoutMs: runtimeConfig.ragTimeoutMs,
        logEvent: deps.logEvent,
        vectorStoreAdapter: deps.vectorStoreAdapter,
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
      // As /retrieve: the documents this answer is grounded in, checked before the stream opens (a name that is
      // not there is a 400 in both modes).
      const searched = parsed.data.files
        ? await resolveSearchFiles({ runtimeConfig, collection, files: parsed.data.files })
        : undefined;
      // As /retrieve: the conditions are validated before the stream opens, so a malformed one is a 400 in both
      // modes.
      const metadataFilter = normalizeMetadataFilter(parsed.data.metadata);
      if (wantsStageStream(req)) stream = openStageStream(res);

      const audit = questionAuditDetails(parsed.data.question, runtimeConfig);
      if (searched) audit.files = searched.files.map((name) => auditSafeText(name, 255));
      if (metadataFilter && parsed.data.metadata) audit.metadataFilter = parsed.data.metadata;
      res.locals.auditDetails = audit;
      const result = await answer(parsed.data.question, {
        collectionId: collection.id,
        sourceFiles: searched,
        metadataFilter,
        collectionName: collection.activePhysicalCollection!,
        retrievalK: collection.retrievalK,
        runtimeConfig,
        embeddingProvider: embedding.provider,
        embeddingModel: embedding.model,
        embeddingTarget: embedding,
        chatTarget,
        systemPrompt: systemPrompt.text,
        retrievalDistanceThreshold: collection.retrievalDistanceThreshold,
        ...collectionSearchSettings(collection),
        ...(await collectionRerankRunner(collection, deps.registry, context).then((runner) => runner ? { rerankRunner: runner } : {})),
        keywordIndex: deps.keywordIndex,
        vectorStoreAdapter: deps.vectorStoreAdapter,
        context,
        abortSignal,
        audit,
        onStage: stream?.stage,
        // resolveCollection already checked that the active physical collection is readable in the vector store.
        collectionVerified: true,
        requestStartedAt,
      });
      const { chatModel, chatServiceId, embeddingProvider, embeddingModel, ...publicResult } = result;

      sendResult(res, stream, forCaller(context, {
        ...publicResult,
        ...(searched ? { files: searched.files } : {}),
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

  // The MCP server (AI assistants list and search the key's collection as tools). One route for every method, so
  // the handler cannot run twice for one request; the methods that are not POST get the protocol's 405 from the
  // SDK. Only POST reads the registry, so only POST runs requireRegistry.
  const mcp = createMcpEndpoint(deps, runtimeConfig);
  router.all("/mcp", (req, res, next) => {
    if (req.method === "POST") requireRegistry(req, res, next);
    else next();
  }, mcp);

  return router;
}
