import { createHash } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { DEFAULT_TENANT_ID } from "../admin/users.js";
import type { AccessKey, CollectionRegistry } from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { auditSafeText, createAuditThrottle, takeLayered } from "../observability/auditThrottle.js";
import { emitOperationalLog, type OperationalLogSink } from "../observability/logger.js";
import type { AdminAuthService } from "./adminAuth.js";
import { HttpError } from "./errors.js";
import type { RequestContext } from "./requestContext.js";

/** Headers a page on another website may read from a /v1/rag response (besides the simple ones). */
const EXPOSED_HEADERS = "X-Request-Id, Retry-After, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset";
const ALLOWED_REQUEST_HEADERS = "Authorization, Content-Type, Accept, X-Request-Id";
/** lastUsedAt is written at most this often per key. */
const TOUCH_INTERVAL_MS = 60_000;

function readHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * A page of this server itself: its origin names the host the request was sent to, or the configured public address.
 * The scheme is not compared: behind a TLS proxy this server only sees http (there is no trust proxy).
 */
export function isSameOrigin(origin: string, requestHost: string | undefined, publicBaseUrl: string): boolean {
  const originHost = hostOf(origin);
  if (!originHost) return false;
  if (requestHost && originHost === requestHost.toLowerCase()) return true;
  return publicBaseUrl !== "" && originHost === hostOf(publicBaseUrl);
}

/** Whether a key may be used by pages of this website ("*" = any website, including file pages). */
export function isOriginAllowed(key: Pick<AccessKey, "allowedOrigins">, origin: string): boolean {
  const normalized = origin.toLowerCase();
  return key.allowedOrigins.some((allowed) => allowed === "*" || allowed.toLowerCase() === normalized);
}

function allowOrigin(res: Response, origin: string): void {
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Expose-Headers", EXPOSED_HEADERS);
  res.append("Vary", "Origin");
}

/**
 * The access layer of the public RAG API (/v1/rag), mounted before the request log, the body parser and the rate
 * limiter, so they all see the identity it sets.
 *
 * - CORS: a preflight that asks for the Authorization header is answered for any website; the real request then
 *   needs an access key whose allowedOrigins name the page's website. Without a key, pages of other websites are
 *   refused (403); the server's own pages (admin panel, test frontend) and clients without an Origin (curl, apps)
 *   are not affected. Access-Control-Allow-Credentials is never sent: cookies never cross websites.
 * - `Authorization: Bearer <access key>`: the request runs as the key's tenant, may read only the key's collection
 *   and is rate limited by the key; the x-tenant-id header is ignored.
 * - Without a key: with "Public API needs an access key" (Settings) only an admin session is accepted (the panel's Try it tab);
 *   otherwise the x-tenant-id header is used, as before.
 */
/** The MCP server's path inside /v1/rag; it takes only access keys. */
const MCP_PATH = /^\/mcp\/?$/;

export const MCP_ACCESS_KEY_REQUIRED_MESSAGE = "The MCP server needs a collection access key: send it as \"Authorization: Bearer rsk_...\". "
  + "Admins create keys in the admin panel (the collection's Access keys tab).";

export function createRagAccessMiddleware(deps: {
  registry?: CollectionRegistry;
  runtimeConfig: ResolvedConfig;
  adminAuth?: AdminAuthService;
  /** Refused requests become `access_denied` audit rows (at most one a minute per reason, website and caller). */
  logEvent?: OperationalLogSink;
  now?: () => number;
}): (req: Request, res: Response, next: NextFunction) => void {
  const now = deps.now ?? Date.now;
  const lastTouched = new Map<string, number>();
  const deniedThrottle = createAuditThrottle({ now });

  /**
   * The audit row of a refused request. It names the caller by what is safe to keep: a valid key's id, else a short
   * fingerprint of the token sent (never the token), else the address. The tenant is the key's, or the server's
   * organisation, never the x-tenant-id header (which would let a caller hide its attempts in another tenant).
   */
  const logDenied = (req: Request, res: Response, error: HttpError, caller: { keyId?: string; tenantId?: string; token?: string }) => {
    if (!deps.logEvent) return;
    const context = res.locals.requestContext as RequestContext | undefined;
    const origin = context?.client?.origin;
    const clientIp = context?.client?.ip;
    const keyFingerprint = caller.keyId || caller.token === undefined
      ? undefined
      : createHash("sha256").update(caller.token).digest("hex").slice(0, 8);
    const callerKey = caller.keyId ?? (keyFingerprint ? `fp:${keyFingerprint}` : `ip:${clientIp ?? ""}`);
    // This caller once a minute; its address 20 times and everyone 300 times a minute, whatever they rotate.
    const { emit, suppressed } = takeLayered(deniedThrottle, [
      [[error.code, origin ?? "", callerKey].join("|"), 1],
      [`addr:${clientIp ?? ""}`, 20],
      ["*", 300],
    ]);
    if (!emit) return;
    // The collection asked for comes from the caller's path: a column only for a valid key's own tenant (so a
    // stranger cannot put rows into a collection's log), otherwise just a detail.
    const pathMatch = /^\/collections\/([^/]+)/.exec(req.path);
    const requestedCollection = pathMatch ? auditSafeText(safeDecode(pathMatch[1]!), 200) : undefined;
    emitOperationalLog(deps.logEvent, {
      requestId: context?.requestId,
      tenantId: caller.tenantId ?? DEFAULT_TENANT_ID,
      collectionId: caller.keyId ? requestedCollection : undefined,
      operation: "access_denied",
      status: "rejected",
      errorCode: error.code,
      accessKeyId: caller.keyId,
      clientIp,
      details: {
        method: req.method,
        path: auditSafeText(req.originalUrl.split("?")[0]!, 300),
        statusCode: error.statusCode,
        ...(origin ? { origin: auditSafeText(origin, 200) } : {}),
        ...(!caller.keyId && requestedCollection ? { requestedCollection } : {}),
        ...(keyFingerprint ? { keyFingerprint } : {}),
        ...(suppressed > 0 ? { suppressed } : {}),
      },
    });
  };

  const touch = (keyId: string): void => {
    const nowMs = now();
    if (nowMs - (lastTouched.get(keyId) ?? 0) < TOUCH_INTERVAL_MS) return;
    lastTouched.set(keyId, nowMs);
    void deps.registry?.touchAccessKey(keyId, new Date(nowMs).toISOString()).catch(() => {});
  };

  return async (req, res, next) => {
    // Who the refused caller was, for the audit row (filled in as the checks learn it).
    const caller: { keyId?: string; tenantId?: string; token?: string } = {};
    try {
      const origin = readHeader(req.headers.origin);
      const foreignOrigin = origin !== undefined
        && !isSameOrigin(origin, readHeader(req.headers.host), deps.runtimeConfig.publicBaseUrl);

      if (req.method === "OPTIONS" && origin !== undefined) {
        const requested = (readHeader(req.headers["access-control-request-headers"]) ?? "")
          .split(",")
          .map((header) => header.trim().toLowerCase());
        if (requested.includes("authorization")) {
          res.setHeader("Access-Control-Allow-Origin", origin);
          res.setHeader("Access-Control-Allow-Methods", "GET, POST");
          res.setHeader("Access-Control-Allow-Headers", ALLOWED_REQUEST_HEADERS);
          res.setHeader("Access-Control-Max-Age", "600");
          res.append("Vary", "Origin");
        }
        res.status(204).end();
        return;
      }

      const context = res.locals.requestContext as RequestContext;
      const authorization = readHeader(req.headers.authorization);

      // Only a Bearer token is an access key; other schemes (a proxy's Basic auth) are not ours to judge.
      if (authorization !== undefined && /^Bearer(\s|$)/i.test(authorization)) {
        // An access key error is readable by the page that caused it: it says why, and reveals nothing.
        if (origin !== undefined && foreignOrigin) allowOrigin(res, origin);
        const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization);
        caller.token = match?.[1] ?? authorization;
        const key = match && deps.registry ? await deps.registry.findAccessKeyBySecret(match[1]!) : null;
        if (key) {
          caller.keyId = key.id;
          caller.tenantId = key.tenantId;
        }
        if (!key) {
          throw new HttpError(401, "ACCESS_KEY_INVALID", match
            ? "The access key is not valid (it may have been deleted)."
            : "The Authorization header must be 'Bearer <access key>'.");
        }
        if (origin !== undefined && foreignOrigin) {
          if (!isOriginAllowed(key, origin)) {
            throw new HttpError(403, "ACCESS_KEY_ORIGIN_NOT_ALLOWED",
              `This access key may not be used by pages of ${origin}. Add the website to the key's allowed websites.`,
              { origin });
          }
        }

        // A key without a limit of its own (0, allowed only while the server's limit was off) gets the server's
        // limit once that is on.
        const serverLimit = deps.runtimeConfig.rateLimitEnabled ? deps.runtimeConfig.rateLimitMaxRequestsPerWindow : 0;
        const maxRequestsPerMinute = key.maxRequestsPerMinute > 0 ? key.maxRequestsPerMinute : serverLimit;
        res.locals.requestContext = {
          ...context,
          tenantId: key.tenantId,
          userId: "access-key",
          accessKey: { id: key.id, name: key.name, collectionId: key.collectionId, maxRequestsPerMinute },
        } satisfies RequestContext;
        touch(key.id);

        // The key reads only its collection; another one is "not found" (its existence is not revealed).
        const pathMatch = /^\/collections\/([^/]+)/.exec(req.path);
        if (pathMatch) {
          const collectionId = safeDecode(pathMatch[1]!);
          if (collectionId !== key.collectionId) {
            throw new HttpError(404, "COLLECTION_NOT_FOUND", `Collection not found: ${collectionId}`, { collectionId });
          }
        }
        next();
        return;
      }

      if (origin !== undefined && foreignOrigin) {
        allowOrigin(res, origin);
        throw new HttpError(403, "ACCESS_KEY_REQUIRED",
          `Pages of other websites (${origin}) need a collection access key: send 'Authorization: Bearer <access key>'.`,
          { origin });
      }

      // The MCP server searches the key's collection: without a key it has nothing to search, whatever
      // requireAccessKey says, and an admin session does not stand in for one.
      if (MCP_PATH.test(req.path)) {
        throw new HttpError(401, "ACCESS_KEY_REQUIRED", MCP_ACCESS_KEY_REQUIRED_MESSAGE);
      }

      if (deps.runtimeConfig.requireAccessKey) {
        const session = await deps.adminAuth?.getSessionSummaryFromRequest(req);
        if (!session) {
          throw new HttpError(401, "ACCESS_KEY_REQUIRED",
            "This server needs a collection access key: send 'Authorization: Bearer <access key>'.");
        }
        res.locals.requestContext = { ...context, tenantId: session.tenantId, userId: session.username, signedIn: true } satisfies RequestContext;
      }
      next();
    } catch (error) {
      if (error instanceof HttpError) logDenied(req, res, error, caller);
      next(error);
    }
  };
}
