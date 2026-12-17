import type { NextFunction, Request, Response } from "express";
import {
  ADMIN_SESSION_TTL_MS,
  hasAdminCapability,
  matchAdminRoute,
  type AdminAuthService,
  type AdminSessionRecord,
} from "../../src/http/adminAuth.js";
import type { RequestContext } from "../../src/http/requestContext.js";

/**
 * An open stand-in for the admin sign-in, for tests that are about other things (collections, services, jobs): every
 * request counts as an admin of the tenant in x-tenant-id (user from x-user-id), and no action token is needed. It
 * keeps those tests on the request context they always used. Sign-in itself, roles and action tokens are tested
 * with the real service (test/admin.auth.test.ts and the role checks of each feature). Never part of src/.
 */
export function openTestAdminAuth(): AdminAuthService {
  function recordFor(req: Request): AdminSessionRecord {
    const header = (name: string) => {
      const value = req.headers[name];
      return (Array.isArray(value) ? value[0] : value)?.trim() || undefined;
    };
    const expiresAtMs = Date.now() + ADMIN_SESSION_TTL_MS;
    return {
      sessionId: "open-test-session",
      username: header("x-user-id") ?? "local-dev",
      role: "admin",
      tenantId: header("x-tenant-id") ?? "default",
      credentialEpoch: 0,
      userCreatedAt: "",
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
    };
  }

  return {
    getSessionRecordFromRequest: async (req) => recordFor(req),
    getSessionSummaryFromRequest: async (req) => {
      const { sessionId: _sessionId, expiresAtMs: _expiresAtMs, credentialEpoch: _epoch, ...summary } = recordFor(req);
      return summary;
    },
    login: async () => null,
    startSession: () => { throw new Error("openTestAdminAuth: no sessions"); },
    endUserSessions: () => {},
    takePasswordChangeAttempt: () => {},
    clearPasswordChangeFailures: () => {},
    logout: () => {},
    setSessionCookie: () => {},
    clearSessionCookie: () => {},
    requireSession(req: Request, res: Response, next: NextFunction) {
      const record = recordFor(req);
      res.locals.adminSessionRecord = record;
      res.locals.adminSession = { username: record.username, role: record.role, tenantId: record.tenantId, expiresAt: record.expiresAt };
      const context = res.locals.requestContext as RequestContext | undefined;
      if (context) res.locals.requestContext = { ...context, tenantId: record.tenantId, userId: record.username };
      next();
    },
    createActionToken: () => ({ actionToken: "open-test-token", expiresAt: new Date(Date.now() + 60_000).toISOString() }),
    requireActionTokenFor: () => (_req: Request, _res: Response, next: NextFunction) => next(),
    matchAdminRoute,
    hasAdminCapability,
    setup: {
      isRequired: async () => false,
      code: () => "",
      complete: async () => { throw new Error("openTestAdminAuth: no setup"); },
    },
  };
}
