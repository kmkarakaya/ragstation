import type { RequestHandler, Router } from "express";
import { z } from "zod";
import {
  checkChatProvider,
  listChatConnectionModels,
  type ChatConnection,
  type ChatServiceModels,
  type ChatTarget,
} from "../chat.js";
import { loadChatCatalog } from "../chatCatalog.js";
import { chatServiceConnection, resolveChatTarget } from "../chatServices.js";
import type { ChatService, CollectionRegistry } from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { findServiceByBaseUrl, OLLAMA_SERVICE_NAME, ollamaEndpoints } from "../embeddings/ollama.js";
import { withoutModelsOfKind, type ModelKindResolver } from "../modelKinds.js";
import { emitOperationalLog, type OperationalLogSink } from "../observability/logger.js";
import { describeChatReadiness } from "../readiness.js";
import { auditValue } from "../observability/auditChanges.js";
import { HttpError } from "./errors.js";
import type { RequestContext } from "./requestContext.js";
import { registerServiceConnectionRoutes, type ServiceKind } from "./serviceRoutes.js";
import { forgetGenerationLimit, setGenerationLimit } from "../rag.js";
import {
  BUILTIN_SYSTEM_PROMPT,
  MAX_SYSTEM_PROMPT_CHARS,
  NO_ANSWER_SIGNAL,
  resolveDefaultSystemPrompt,
  storedSystemPrompt,
} from "../systemPrompts.js";

/**
 * Chat services (/v1/admin/chat-services) and the tenant's chat choice (/v1/admin/chat-settings): which chat
 * LLM answers /query. Every rule lives here, so any API client (the admin panel included) gets the same result.
 */

export type ChatRouteDeps = {
  registry: CollectionRegistry;
  runtimeConfig: ResolvedConfig;
  /** What a model can do: an embedding-only model is never saved or suggested as chat model. */
  modelKinds: ModelKindResolver;
  logEvent?: OperationalLogSink;
  healthChecks?: {
    checkChatProvider?: typeof checkChatProvider;
    /** Free GET /models check of one chat service (POST /v1/admin/chat-services/test, GET /v1/admin/models). */
    checkChatConnection?: typeof listChatConnectionModels;
  };
};

const chatSettingsSchema = z.object({
  /** A chat service id (added in the admin panel or with POST /v1/admin/chat-services). */
  serviceId: z.string().trim().min(1),
  model: z.string().trim().min(1).max(200),
}).strict();

const systemPromptSchema = z.object({
  systemPrompt: z.string().trim().min(1).max(MAX_SYSTEM_PROMPT_CHARS),
}).strict();

export function registerChatRoutes(
  router: Router,
  deps: ChatRouteDeps,
  options: { middleware: RequestHandler[] },
) {
  const { registry, runtimeConfig } = deps;
  const checkProvider = deps.healthChecks?.checkChatProvider ?? checkChatProvider;
  const checkConnection = deps.healthChecks?.checkChatConnection ?? listChatConnectionModels;

  /** The service answering /query for the tenant (its choice), or null. */
  async function effectiveServiceId(context: RequestContext): Promise<string | null> {
    return (await registry.getChatSettings(context))?.serviceId ?? null;
  }

  const kind: ServiceKind = {
    label: "chat service",
    labelWithArticle: "a chat service",
    codes: { notFound: "CHAT_SERVICE_NOT_FOUND", readOnly: "CHAT_SERVICE_READ_ONLY", inUse: "CHAT_SERVICE_IN_USE" },
    reservedNames: [],
    onLimitChanged: (serviceId, maxParallelRequests) => setGenerationLimit(serviceId, maxParallelRequests),
    onDeleted: (serviceId) => forgetGenerationLimit(serviceId),
    store: {
      list: (context) => registry.listChatServices(context),
      get: (context, serviceId) => registry.getChatService(context, serviceId),
      create: (context, input) => registry.createChatService(context, input),
      update: (context, serviceId, patch) => registry.updateChatService(context, serviceId, patch),
      delete: (context, serviceId) => registry.deleteChatService(context, serviceId),
    },
    connectionOf: chatServiceConnection,
    checkConnection: (connection, name) => checkConnection(runtimeConfig, connection, name, { useCache: false }),
    async serialize(context) {
      const services = await registry.listChatServices(context);
      const inUseId = await effectiveServiceId(context);
      return [
        ...services.map((service) => ({
          id: service.id,
          name: service.displayName,
          baseUrl: service.baseUrl,
          apiKeyConfigured: Boolean(service.apiKey),
          maxParallelRequests: service.maxParallelRequests,
          source: "panel" as const,
          readOnly: false,
          configured: true,
          inUse: inUseId === service.id,
          createdAt: service.createdAt,
          updatedAt: service.updatedAt,
        })),
      ];
    },
    async assertDeletable(context, serviceId) {
      const settings = await registry.getChatSettings(context);
      if (settings?.serviceId === serviceId) {
        throw new HttpError(
          409,
          "CHAT_SERVICE_IN_USE",
          `Chat service ${serviceId} answers /query for this tenant. Choose another one (PUT /v1/admin/chat-settings) `
            + "or turn answers off (DELETE /v1/admin/chat-settings) first.",
          { chatSettings: { serviceId: settings.serviceId, model: settings.model } },
        );
      }
    },
  };

  const helpers = registerServiceConnectionRoutes(router, "/chat-services", kind, options);

  /** The tenant's effective chat choice with a free availability check (never a generation). */
  async function describeSettings(context: RequestContext, useCache = true) {
    const [target, settings] = await Promise.all([
      resolveChatTarget({ registry, runtimeConfig, context }),
      registry.getChatSettings(context),
    ]);
    const status = await checkProvider(runtimeConfig, { target, useCache });
    const readiness = describeChatReadiness(status, target);
    return {
      target,
      settings: {
        source: target.source,
        serviceId: target.serviceId,
        serviceName: await serviceName(context, target),
        model: target.model,
        queryEnabled: target.source !== "none",
        status: {
          ok: status.ok,
          code: readiness.code,
          message: readiness.message,
          reachable: status.reachable,
          authOk: status.authOk,
          modelListed: status.modelListed,
          ...(status.availableModels ? { availableModels: status.availableModels } : {}),
        },
        updatedAt: settings?.updatedAt ?? null,
        updatedBy: settings?.updatedBy ?? null,
      },
    };
  }

  async function serviceName(context: RequestContext, target: ChatTarget): Promise<string | null> {
    if (!target.serviceId) return null;
    return (await registry.getChatService(context, target.serviceId))?.displayName ?? null;
  }

  /**
   * May `model` of this chat service answer /query? Every rule of PUT /v1/admin/chat-settings, also used by the
   * setup wizard: a model the service does not list is refused (422 CHAT_MODEL_MISSING, free GET /models), and so is
   * an embedding-only model (422 CHAT_MODEL_EMBEDDING_ONLY). Returns the warnings of a choice that is saved anyway.
   */
  async function checkChatModel(connection: ChatConnection, name: string, model: string): Promise<string[]> {
    const target: ChatTarget = { source: "tenant", serviceId: connection.serviceId, model, connection };
    const status = await checkProvider(runtimeConfig, { target, useCache: false });
    if (status.reachable && status.authOk && status.modelListed === false) {
      throw new HttpError(
        422,
        "CHAT_MODEL_MISSING",
        `Chat model ${model} is not offered by ${name} (${connection.baseUrl}).`,
        { serviceId: connection.serviceId, model, availableModels: status.availableModels ?? [] },
      );
    }
    const kindService = { baseUrl: connection.baseUrl, cacheKey: `${connection.serviceId}|${connection.version}` };
    if ((await deps.modelKinds(kindService, [model])).get(model) === "embedding") {
      const example = (await loadChatCatalog(runtimeConfig.projectRoot).catch(() => []))[0]?.model ?? "gemma3:4b";
      throw new HttpError(
        422,
        "CHAT_MODEL_EMBEDDING_ONLY",
        `${model} is an embedding model: it turns text into vectors and cannot write answers. Choose a chat model of `
          + `${name}, or pull one first (Ollama: ollama pull ${example}).`,
        {
          serviceId: connection.serviceId,
          model,
          availableModels: await withoutModelsOfKind(deps.modelKinds, kindService, status.availableModels ?? [], "embedding"),
        },
      );
    }
    if (!status.reachable || !status.authOk) {
      // Chat is optional: saving while the service is down is allowed; /query reports the problem.
      return [`Saved, but ${name} cannot be used yet: ${describeChatReadiness(status, target).message}`];
    }
    return status.modelListed === "unknown"
      ? [`Saved, but ${name} does not list its models, so ${model} could not be verified.`]
      : [];
  }

  // ---- The Ollama of RAG_OLLAMA_URL as a chat service (the setup wizard's "Answers" step) ----

  /** The tenant's chat service at RAG_OLLAMA_URL (base URLs compared normalized), or null. */
  async function findOllamaService(context: RequestContext): Promise<ChatService | null> {
    if (!runtimeConfig.ollamaUrl) return null;
    return findServiceByBaseUrl(await registry.listChatServices(context), ollamaEndpoints(runtimeConfig.ollamaUrl).baseUrl);
  }

  /** Created through the chat services' own code (same checks, limits and audit operation as the panel's). */
  async function createOllamaServiceIfMissing(context: RequestContext): Promise<ChatService> {
    const existing = await findOllamaService(context);
    if (existing) return existing;
    if (!runtimeConfig.ollamaUrl) throw new HttpError(500, "INTERNAL_ERROR", "RAG_OLLAMA_URL is not set.");
    const taken = new Set((await registry.listChatServices(context)).map((service) => service.displayName.toLowerCase()));
    let name = OLLAMA_SERVICE_NAME;
    for (let count = 2; taken.has(name.toLowerCase()); count += 1) name = `${OLLAMA_SERVICE_NAME} ${count}`;
    const created = await helpers.create(context, { name, baseUrl: ollamaEndpoints(runtimeConfig.ollamaUrl).baseUrl });
    const service = (await registry.getChatService(context, created.service.id))!;
    emitOperationalLog(deps.logEvent, {
      requestId: context.requestId,
      tenantId: context.tenantId,
      userId: context.userId,
      operation: "chat_service_create",
      status: "succeeded",
      details: { serviceId: service.id, name: service.displayName, baseUrl: service.baseUrl, source: "ollama" },
    });
    return service;
  }

  // One at a time per tenant: two requests at once (or a retry) find the service the first one created.
  const ollamaServiceQueue = new Map<string, Promise<void>>();

  function ensureOllamaService(context: RequestContext): Promise<ChatService> {
    const run = (ollamaServiceQueue.get(context.tenantId) ?? Promise.resolve()).then(() => createOllamaServiceIfMissing(context));
    const settled = run.then(() => {}, () => {});
    ollamaServiceQueue.set(context.tenantId, settled);
    void settled.then(() => {
      if (ollamaServiceQueue.get(context.tenantId) === settled) ollamaServiceQueue.delete(context.tenantId);
    });
    return run;
  }

  /**
   * A chat model of the Ollama of RAG_OLLAMA_URL, checked like PUT /v1/admin/chat-settings checks one; nothing is
   * stored (the service may not exist yet). Returns the warnings of a choice that may be saved.
   */
  async function checkOllamaChatModel(context: RequestContext, model: string): Promise<string[]> {
    if (!runtimeConfig.ollamaUrl) {
      throw new HttpError(
        422,
        "CHAT_NOT_CONFIGURED",
        "This server has no Ollama address (RAG_OLLAMA_URL is not set). Add a chat service (admin panel: Chat services, "
          + "or POST /v1/admin/chat-services) and choose its model with PUT /v1/admin/chat-settings.",
      );
    }
    const existing = await findOllamaService(context);
    return existing
      ? checkChatModel(chatServiceConnection(existing), existing.displayName, model)
      // Not stored yet: a version of its own, so this check is never answered from another one's cache.
      : checkChatModel(
        {
          serviceId: "ollama",
          baseUrl: ollamaEndpoints(runtimeConfig.ollamaUrl).baseUrl,
          maxParallelRequests: 1,
          version: `not-stored:${Date.now()}`,
        },
        OLLAMA_SERVICE_NAME,
        model,
      );
  }

  /** Saves the chat choice: the tenant's Ollama chat service (created when there is none) and `model`. */
  async function chooseOllamaChatModel(context: RequestContext, model: string) {
    const service = await ensureOllamaService(context);
    await registry.setChatSettings(context, { serviceId: service.id, model });
    return { serviceId: service.id, serviceName: service.displayName, model };
  }

  router.get("/chat-settings", ...options.middleware, async (_req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      res.json((await describeSettings(context)).settings);
    } catch (error) {
      next(error);
    }
  });

  router.put("/chat-settings", ...options.middleware, async (req, res, next) => {
    try {
      const parsed = chatSettingsSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", "Send { serviceId, model }.", { issues: parsed.error.issues });
      }
      const context = res.locals.requestContext as RequestContext;
      const service = await registry.getChatService(context, parsed.data.serviceId);
      if (!service) throw helpers.notFound(parsed.data.serviceId);
      const warnings = await checkChatModel(chatServiceConnection(service), service.displayName, parsed.data.model);

      const before = await registry.getChatSettings(context);
      await registry.setChatSettings(context, { serviceId: parsed.data.serviceId, model: parsed.data.model });
      // null: answers were off before.
      res.locals.auditDetails = {
        changedFields: [
          ...(before?.serviceId !== parsed.data.serviceId ? ["serviceId"] : []),
          ...(before?.model !== parsed.data.model ? ["model"] : []),
        ],
        from: before ? { serviceId: before.serviceId, model: auditValue(before.model) } : null,
        to: { serviceId: parsed.data.serviceId, model: auditValue(parsed.data.model) },
      };
      res.json({
        settings: (await describeSettings(context)).settings,
        warnings,
      });
    } catch (error) {
      next(error);
    }
  });

  router.delete("/chat-settings", ...options.middleware, async (_req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      await registry.clearChatSettings(context);
      res.json({ settings: (await describeSettings(context)).settings });
    } catch (error) {
      next(error);
    }
  });

  /** The tenant's default system prompt (the one collections without their own follow), with what an editor needs. */
  async function describeSystemPrompt(context: RequestContext) {
    const stored = await registry.getChatSystemPrompt(context);
    const resolved = resolveDefaultSystemPrompt(stored?.prompt);
    return {
      systemPrompt: resolved.text,
      source: resolved.source as "tenant" | "builtin",
      builtinDefault: BUILTIN_SYSTEM_PROMPT,
      noAnswerSignal: NO_ANSWER_SIGNAL,
      maxLength: MAX_SYSTEM_PROMPT_CHARS,
      updatedBy: stored?.updatedBy ?? null,
      updatedAt: stored?.updatedAt ?? null,
    };
  }

  router.get("/chat-settings/system-prompt", ...options.middleware, async (_req, res, next) => {
    try {
      res.json(await describeSystemPrompt(res.locals.requestContext as RequestContext));
    } catch (error) {
      next(error);
    }
  });

  router.put("/chat-settings/system-prompt", ...options.middleware, async (req, res, next) => {
    try {
      const parsed = systemPromptSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new HttpError(
          400,
          "INVALID_REQUEST_BODY",
          `Send { systemPrompt }: 1 to ${MAX_SYSTEM_PROMPT_CHARS} characters.`,
          { issues: parsed.error.issues },
        );
      }
      const context = res.locals.requestContext as RequestContext;
      // The built-in text itself is not stored: the tenant keeps following the built-in prompt.
      const text = storedSystemPrompt(parsed.data.systemPrompt, BUILTIN_SYSTEM_PROMPT);
      if (text === null) {
        await registry.clearChatSystemPrompt(context);
      } else {
        await registry.setChatSystemPrompt(context, text);
      }
      // That it changed, never the text.
      res.locals.auditDetails = { changedFields: ["systemPrompt"], changes: { systemPrompt: "changed" } };
      res.json(await describeSystemPrompt(context));
    } catch (error) {
      next(error);
    }
  });

  router.delete("/chat-settings/system-prompt", ...options.middleware, async (_req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      await registry.clearChatSystemPrompt(context);
      res.json(await describeSystemPrompt(context));
    } catch (error) {
      next(error);
    }
  });

  /** GET /v1/admin/models chatServices: models of every chat service of the tenant. */
  async function listChatServiceModels(context: RequestContext): Promise<ChatServiceModels[]> {
    const services = await registry.listChatServices(context);
    return Promise.all(services.map(async (service) => {
      const listed = await checkConnection(runtimeConfig, chatServiceConnection(service), service.displayName);
      // An embedding-only model cannot write answers: it is not suggested as chat model.
      const kindService = { baseUrl: service.baseUrl, cacheKey: `${service.id}|${service.updatedAt}` };
      return { ...listed, models: await withoutModelsOfKind(deps.modelKinds, kindService, listed.models, "embedding") };
    }));
  }

  return { listChatServiceModels, findOllamaService, ensureOllamaService, checkOllamaChatModel, chooseOllamaChatModel };
}
