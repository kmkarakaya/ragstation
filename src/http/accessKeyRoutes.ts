import type { NextFunction, Request, RequestHandler, Response, Router } from "express";
import { z } from "zod";
import type { AccessKey, CollectionRegistry, RagCollection } from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { hasAdminCapability, type AdminRole } from "./adminAuth.js";
import { accessKeyServerWarnings, describeAccessKey } from "./accessKeyText.js";
import { HttpError } from "./errors.js";
import type { RequestContext } from "./requestContext.js";

/**
 * Collection access keys (/v1/admin/collections/:id/access-keys, /v1/admin/access-keys/:keyId): the publishable
 * keys apps and web pages use to read one collection through /v1/rag. Every rule lives here, so any API client
 * (the admin panel included) gets the same result.
 */

export const MAX_ALLOWED_ORIGINS = 20;
export const MAX_KEY_REQUESTS_PER_MINUTE = 10_000;

/** A website origin as browsers send it (scheme://host[:port], no path), lower-cased; or "*" for any website. */
export function normalizeAllowedOrigin(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "*") return "*";
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) return null;
    if (trimmed.replace(/\/$/, "").toLowerCase() !== url.origin.toLowerCase()) return null;
    return url.origin.toLowerCase();
  } catch {
    return null;
  }
}

const allowedOriginsSchema = z.array(z.string()).max(MAX_ALLOWED_ORIGINS).transform((values, ctx) => {
  const normalized: string[] = [];
  for (const value of values) {
    const origin = normalizeAllowedOrigin(value);
    if (!origin) {
      ctx.addIssue({
        code: "custom",
        message: `"${value}" is not a website origin: use https://example.com (scheme, host and port only) or *.`,
      });
      continue;
    }
    if (!normalized.includes(origin)) normalized.push(origin);
  }
  return normalized;
});

const nameSchema = z.string().trim().min(1).max(80);
const maxRequestsSchema = z.number().int().min(0).max(MAX_KEY_REQUESTS_PER_MINUTE);

const createSchema = z.object({
  name: nameSchema,
  allowedOrigins: allowedOriginsSchema.optional(),
  maxRequestsPerMinute: maxRequestsSchema.optional(),
}).strict();

const updateSchema = z.object({
  name: nameSchema.optional(),
  allowedOrigins: allowedOriginsSchema.optional(),
  maxRequestsPerMinute: maxRequestsSchema.optional(),
}).strict();

export type AccessKeyRouteDeps = {
  registry: CollectionRegistry;
  runtimeConfig: ResolvedConfig;
  requireVisibleCollection: (context: RequestContext, collectionId: string) => Promise<RagCollection>;
};

/** A key as the API returns it, with what it can do (notes) and what to watch out for (warnings), in words. */
export function serializeAccessKey(key: AccessKey, collectionName: string, serverLimit: number) {
  return {
    ...describeAccessKey(key, collectionName, serverLimit),
    id: key.id,
    collectionId: key.collectionId,
    name: key.name,
    key: key.key,
    allowedOrigins: key.allowedOrigins,
    maxRequestsPerMinute: key.maxRequestsPerMinute,
    createdBy: key.createdBy,
    createdAt: key.createdAt,
    updatedAt: key.updatedAt,
    lastUsedAt: key.lastUsedAt,
  };
}

export function registerAccessKeyRoutes(
  router: Router,
  deps: AccessKeyRouteDeps,
  options: { middleware: RequestHandler[] },
) {
  const context = (res: Response) => res.locals.requestContext as RequestContext;
  // Besides the admin route guard: only a session whose role may manage keys gets past (fail closed).
  const requireManageKeys: RequestHandler = (_req: Request, res: Response, next: NextFunction) => {
    const role = (res.locals.adminSession as { role?: AdminRole } | undefined)?.role;
    if (role && hasAdminCapability(role, "manageAccessKeys")) return next();
    next(new HttpError(403, "FORBIDDEN", "Admin role does not allow this operation."));
  };
  const middleware = [...options.middleware, requireManageKeys];
  // Read on every request: the server's limit changes at runtime.
  const serverLimit = () => (deps.runtimeConfig.rateLimitEnabled ? deps.runtimeConfig.rateLimitMaxRequestsPerWindow : 0);

  function parse<T>(schema: z.ZodType<T, unknown>, body: unknown, message: string): T {
    const parsed = schema.safeParse(body ?? {});
    if (!parsed.success) throw new HttpError(400, "INVALID_REQUEST_BODY", message, { issues: parsed.error.issues });
    return parsed.data;
  }

  /** Keys bypass the server's own request limit; "no limit" for a key is only allowed when the server has none. */
  function checkLimit(maxRequestsPerMinute: number | undefined): void {
    if (maxRequestsPerMinute === 0 && serverLimit() > 0) {
      throw new HttpError(400, "INVALID_REQUEST_BODY",
        `maxRequestsPerMinute must be at least 1 while the server limits requests (Settings > Load > Requests per minute = ${serverLimit()}).`);
    }
  }

  /** What every key of this server is subject to (and whether the collection has keys at all). */
  function serverWarnings(keyCount: number) {
    return accessKeyServerWarnings({
      requireAccessKey: deps.runtimeConfig.requireAccessKey,
      keyCount,
    });
  }

  /** One key with its texts, and the server's warnings, as every key route answers. */
  async function keyResponse(res: Response, key: AccessKey) {
    const collection = await deps.registry.getVisibleCollection(context(res), key.collectionId);
    return {
      accessKey: serializeAccessKey(key, collection?.displayName ?? key.collectionId, serverLimit()),
      warnings: serverWarnings(1),
    };
  }

  async function requireKey(res: Response, keyId: string): Promise<AccessKey> {
    const key = await deps.registry.getAccessKey(context(res), keyId);
    if (!key) throw new HttpError(404, "ACCESS_KEY_NOT_FOUND", `Access key not found: ${keyId}`, { keyId });
    // Changes to a key show up in its collection's activity log.
    res.locals.collectionId = key.collectionId;
    res.locals.auditDetails = { accessKeyId: key.id, accessKeyName: key.name };
    return key;
  }

  router.get("/collections/:collectionId/access-keys", ...middleware, async (req, res, next) => {
    try {
      const collection = await deps.requireVisibleCollection(context(res), req.params.collectionId as string);
      res.setHeader("Cache-Control", "no-store");
      const keys = await deps.registry.listAccessKeys(context(res), collection.id);
      res.json({
        accessKeys: keys.map((key) => serializeAccessKey(key, collection.displayName, serverLimit())),
        warnings: serverWarnings(keys.length),
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/collections/:collectionId/access-keys", ...middleware, async (req, res, next) => {
    try {
      const input = parse(createSchema, req.body, "Invalid access key");
      checkLimit(input.maxRequestsPerMinute);
      const collection = await deps.requireVisibleCollection(context(res), req.params.collectionId as string);
      res.locals.collectionId = collection.id;
      const key = await deps.registry.createAccessKey(context(res), collection.id, {
        name: input.name,
        allowedOrigins: input.allowedOrigins ?? [],
        maxRequestsPerMinute: input.maxRequestsPerMinute ?? serverLimit(),
      });
      res.locals.auditDetails = { accessKeyId: key.id, accessKeyName: key.name };
      res.setHeader("Cache-Control", "no-store");
      res.status(201).json(await keyResponse(res, key));
    } catch (error) {
      next(error);
    }
  });

  router.patch("/access-keys/:keyId", ...middleware, async (req, res, next) => {
    try {
      const patch = parse(updateSchema, req.body, "Invalid access key update");
      checkLimit(patch.maxRequestsPerMinute);
      const existing = await requireKey(res, req.params.keyId as string);
      const key = await deps.registry.updateAccessKey(context(res), existing.id, patch);
      res.setHeader("Cache-Control", "no-store");
      res.json(await keyResponse(res, key));
    } catch (error) {
      next(error);
    }
  });

  router.delete("/access-keys/:keyId", ...middleware, async (req, res, next) => {
    try {
      const key = await requireKey(res, req.params.keyId as string);
      await deps.registry.deleteAccessKey(context(res), key.id);
      res.status(204).send();
    } catch (error) {
      next(error);
    }
  });
}
