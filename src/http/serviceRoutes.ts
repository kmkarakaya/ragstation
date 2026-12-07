import type { RequestHandler, Router } from "express";
import { z } from "zod";
import {
  MAX_PARALLEL_REQUESTS_LIMIT,
  type CreateServiceConnectionInput,
  type ServiceConnection,
  type UpdateServiceConnectionPatch,
} from "../collections/types.js";
import { auditChange, auditUrl } from "../observability/auditChanges.js";
import { HttpError, type ApiErrorCode } from "./errors.js";
import type { RequestContext } from "./requestContext.js";

/**
 * Routes shared by every kind of service connection (embedding services, chat services): list, test,
 * create, update and delete. What differs per kind (read-only entries, what "in use" means, messages) is
 * described by a ServiceKind, so both APIs behave the same way.
 */

export type ServiceConnectionLike = { serviceId: string; baseUrl: string; apiKey?: string; version: string };

export type ServiceConnectionModels = {
  id: string;
  name: string;
  reachable: boolean;
  authOk: boolean;
  models: string[];
  error?: string;
};

export const httpUrlSchema = z.string().trim().url().refine(
  (value) => /^https?:\/\//i.test(value),
  "Use an http:// or https:// URL, for example http://host.docker.internal:11434/v1.",
).transform((value) => value.replace(/\/+$/, ""));

const apiKeySchema = z.string().trim().min(1).max(1000);
/** How many requests the service handles at once: set by whoever runs it; RAGStation cannot check it. */
const maxParallelRequestsSchema = z.number().int().min(1).max(MAX_PARALLEL_REQUESTS_LIMIT);

const createSchema = z.object({
  name: z.string().trim().min(1).max(100),
  baseUrl: httpUrlSchema,
  apiKey: apiKeySchema.optional(),
  maxParallelRequests: maxParallelRequestsSchema.optional(),
}).strict();

const updateSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  baseUrl: httpUrlSchema.optional(),
  /** A new key; null removes it; omitted keeps it. */
  apiKey: apiKeySchema.nullable().optional(),
  /** Applies to the next request, without a restart. */
  maxParallelRequests: maxParallelRequestsSchema.optional(),
}).strict();

const testSchema = z.union([
  z.object({ serviceId: z.string().trim().min(1) }).strict(),
  z.object({ baseUrl: httpUrlSchema, apiKey: apiKeySchema.optional() }).strict(),
]);

export type ServiceKind = {
  /** Lower case, used in messages: "embedding service", "chat service". */
  label: string;
  /** The label with its article: "an embedding service", "a chat service". */
  labelWithArticle: string;
  codes: { notFound: ApiErrorCode; readOnly: ApiErrorCode; inUse: ApiErrorCode };
  /** Names no stored service may take (the read-only entries). */
  reservedNames: string[];
  store: {
    list: (context: RequestContext) => Promise<ServiceConnection[]>;
    get: (context: RequestContext, serviceId: string) => Promise<ServiceConnection | null>;
    create: (context: RequestContext, input: CreateServiceConnectionInput) => Promise<ServiceConnection>;
    update: (context: RequestContext, serviceId: string, patch: UpdateServiceConnectionPatch) => Promise<ServiceConnection>;
    delete: (context: RequestContext, serviceId: string) => Promise<void>;
  };
  connectionOf: (service: ServiceConnection) => ServiceConnectionLike;
  /** Free GET /models check of one connection; never runs an embedding or a generation. */
  checkConnection: (connection: ServiceConnectionLike, name: string) => Promise<ServiceConnectionModels>;
  /** Every entry the list returns, read-only ones first. */
  serialize: (context: RequestContext) => Promise<Array<{ id: string }>>;
  /** Throws (409 inUse) when the service is in use and must not be deleted. */
  assertDeletable: (context: RequestContext, serviceId: string) => Promise<void>;
  /** Other read-only ids (embedding: "builtin"): the error to raise for a change or a connection test. */
  specialEntry?: (serviceId: string) => { readOnlyMessage: string; testMessage: string } | undefined;
  /** A stored service was created or edited: apply its maxParallelRequests at once (queued requests start). */
  onLimitChanged?: (serviceId: string, maxParallelRequests: number) => void;
  /** A stored service was deleted: forget its queues and limits. */
  onDeleted?: (serviceId: string) => void;
};

/**
 * The audit details of a service update: the fields that changed, with old and new values for the name, the address
 * and the limit. The API key is only ever "changed" or "removed", never its value (nor the old one).
 */
function serviceUpdateAuditDetails(before: ServiceConnection, after: ServiceConnection) {
  const changes: Record<string, unknown> = {};
  for (const field of ["displayName", "baseUrl", "maxParallelRequests"] as const) {
    if (before[field] === after[field]) continue;
    // The address without credentials or query: an API key can be written into a URL.
    changes[field] = field === "baseUrl"
      ? { from: auditUrl(before.baseUrl), to: auditUrl(after.baseUrl) }
      : auditChange(before[field], after[field]);
  }
  if ((before.apiKey ?? null) !== (after.apiKey ?? null)) changes.apiKey = after.apiKey ? "changed" : "removed";
  return { changedFields: Object.keys(changes), changes };
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function createServiceKindHelpers(kind: ServiceKind) {
  function notFound(serviceId: string): HttpError {
    return new HttpError(404, kind.codes.notFound, `${capitalize(kind.label)} ${serviceId} was not found.`);
  }

  /**
   * Warns (never blocks) when another service of the same kind already uses the same URL: legitimate with a
   * different API key (for example two OpenAI projects), otherwise usually a duplicate.
   */
  async function duplicateUrlWarnings(context: RequestContext, baseUrl: string, exceptId?: string): Promise<string[]> {
    const same = (url: string | null | undefined) => Boolean(url) && url!.replace(/\/+$/, "").toLowerCase() === baseUrl.toLowerCase();
    const names = (await kind.store.list(context))
      .filter((service) => service.id !== exceptId && same(service.baseUrl))
      .map((service) => `"${service.displayName}"`);
    return names.length === 0
      ? []
      : [`${baseUrl} is also used by ${names.join(", ")}. That is fine with a different API key; otherwise use the existing service.`];
  }

  async function assertUniqueName(context: RequestContext, name: string, exceptId?: string) {
    const clash = (await kind.store.list(context))
      .find((service) => service.displayName.toLowerCase() === name.toLowerCase() && service.id !== exceptId);
    const reserved = kind.reservedNames.map((item) => item.toLowerCase());
    if (clash || reserved.includes(name.toLowerCase())) {
      throw new HttpError(400, "INVALID_REQUEST_BODY", `${capitalize(kind.labelWithArticle)} named "${name}" already exists.`);
    }
  }

  /** A stored service that may be changed or deleted; read-only entries are refused with 409. */
  async function requireWritable(context: RequestContext, serviceId: string): Promise<ServiceConnection> {
    const special = kind.specialEntry?.(serviceId);
    if (special) throw new HttpError(409, kind.codes.readOnly, special.readOnlyMessage);
    const service = await kind.store.get(context, serviceId);
    if (!service) throw notFound(serviceId);
    return service;
  }

  /** The connection of a stored service; 404 when there is none. */
  async function requireConnection(context: RequestContext, serviceId: string): Promise<{ connection: ServiceConnectionLike; name: string }> {
    const service = await kind.store.get(context, serviceId);
    if (!service) throw notFound(serviceId);
    return { connection: kind.connectionOf(service), name: service.displayName };
  }

  /**
   * Validates and stores a new service: the body is checked like POST {basePath}'s, the name must be free, the limit
   * applies at once. The route and the server's own services (the setup page's Ollama) are created through it.
   */
  async function create(context: RequestContext, body: unknown): Promise<{ service: ServiceConnection; warnings: string[] }> {
    const parsed = createSchema.safeParse(body);
    if (!parsed.success) {
      throw new HttpError(400, "INVALID_REQUEST_BODY", `Invalid ${kind.label}`, { issues: parsed.error.issues });
    }
    await assertUniqueName(context, parsed.data.name);
    const warnings = await duplicateUrlWarnings(context, parsed.data.baseUrl);
    const service = await kind.store.create(context, {
      displayName: parsed.data.name,
      baseUrl: parsed.data.baseUrl,
      apiKey: parsed.data.apiKey,
      maxParallelRequests: parsed.data.maxParallelRequests,
    });
    kind.onLimitChanged?.(service.id, service.maxParallelRequests);
    return { service, warnings };
  }

  return { notFound, duplicateUrlWarnings, assertUniqueName, requireWritable, requireConnection, create };
}

/** Registers GET/POST {basePath}, POST {basePath}/test, PATCH/DELETE {basePath}/:serviceId. */
export function registerServiceConnectionRoutes(
  router: Router,
  basePath: string,
  kind: ServiceKind,
  options: { middleware: RequestHandler[] },
): ReturnType<typeof createServiceKindHelpers> {
  const helpers = createServiceKindHelpers(kind);
  const context = (res: { locals: Record<string, unknown> }) => res.locals.requestContext as RequestContext;
  const serializedOne = async (ctx: RequestContext, serviceId: string) =>
    (await kind.serialize(ctx)).find((item) => item.id === serviceId);

  router.get(basePath, ...options.middleware, async (_req, res, next) => {
    try {
      res.json({ services: await kind.serialize(context(res)), warnings: [] });
    } catch (error) {
      next(error);
    }
  });

  router.post(`${basePath}/test`, ...options.middleware, async (req, res, next) => {
    try {
      const parsed = testSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", "Send { serviceId } or { baseUrl, apiKey? }.", { issues: parsed.error.issues });
      }
      let target: { connection: ServiceConnectionLike; name: string };
      if ("serviceId" in parsed.data) {
        const special = kind.specialEntry?.(parsed.data.serviceId);
        if (special) throw new HttpError(400, "INVALID_REQUEST_BODY", special.testMessage);
        target = await helpers.requireConnection(context(res), parsed.data.serviceId);
      } else {
        target = {
          connection: { serviceId: "test", baseUrl: parsed.data.baseUrl, apiKey: parsed.data.apiKey, version: `test:${Date.now()}` },
          name: "Connection test",
        };
      }
      // A free GET {baseUrl}/models; the key is never part of the response.
      const result = await kind.checkConnection(target.connection, target.name);
      res.json({ ...result, ok: result.reachable && result.authOk });
    } catch (error) {
      next(error);
    }
  });

  router.post(basePath, ...options.middleware, async (req, res, next) => {
    try {
      const ctx = context(res);
      const { service, warnings } = await helpers.create(ctx, req.body);
      res.status(201).json({ service: await serializedOne(ctx, service.id), warnings });
    } catch (error) {
      next(error);
    }
  });

  router.patch(`${basePath}/:serviceId`, ...options.middleware, async (req, res, next) => {
    try {
      const serviceId = req.params.serviceId as string;
      const parsed = updateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", `Invalid ${kind.label} update`, { issues: parsed.error.issues });
      }
      const ctx = context(res);
      const before = await helpers.requireWritable(ctx, serviceId);
      if (parsed.data.name !== undefined) await helpers.assertUniqueName(ctx, parsed.data.name, serviceId);
      const duplicates = parsed.data.baseUrl !== undefined ? await helpers.duplicateUrlWarnings(ctx, parsed.data.baseUrl, serviceId) : [];
      const updated = await kind.store.update(ctx, serviceId, {
        displayName: parsed.data.name,
        baseUrl: parsed.data.baseUrl,
        apiKey: parsed.data.apiKey,
        maxParallelRequests: parsed.data.maxParallelRequests,
      });
      kind.onLimitChanged?.(serviceId, updated.maxParallelRequests);
      res.locals.auditDetails = serviceUpdateAuditDetails(before, updated);
      res.json({ service: await serializedOne(ctx, serviceId), warnings: duplicates });
    } catch (error) {
      next(error);
    }
  });

  router.delete(`${basePath}/:serviceId`, ...options.middleware, async (req, res, next) => {
    try {
      const serviceId = req.params.serviceId as string;
      const ctx = context(res);
      await helpers.requireWritable(ctx, serviceId);
      await kind.assertDeletable(ctx, serviceId);
      await kind.store.delete(ctx, serviceId);
      kind.onDeleted?.(serviceId);
      res.status(204).send();
    } catch (error) {
      next(error);
    }
  });

  return helpers;
}
