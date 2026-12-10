import type { Request, Response, Router } from "express";
import { z } from "zod";
import { hashPassword, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, verifyPasswordHash } from "../admin/passwordHash.js";
import {
  ADMIN_ROLES,
  AdminUserError,
  normalizeUsername,
  USERNAME_RULE,
  type AdminUser,
  type AdminUserStore,
} from "../admin/users.js";
import { capabilitiesForRole, type AdminAuthService, type AdminSessionRecord } from "./adminAuth.js";
import { HttpError } from "./errors.js";

/**
 * Setup (the first admin), users and one's own password. Setup runs before sign-in exists, so its routes are
 * registered before the session guard; the others are behind it (ADMIN_ROUTE_PATTERNS: manageUsers, or read for
 * one's own password) and need an action token.
 */

const passwordSchema = z.string()
  .min(MIN_PASSWORD_LENGTH, `The password needs at least ${MIN_PASSWORD_LENGTH} characters.`)
  .max(MAX_PASSWORD_LENGTH, `The password may have at most ${MAX_PASSWORD_LENGTH} characters.`);
const usernameSchema = z.string().trim().min(1).max(64)
  .refine((value) => normalizeUsername(value) !== null, { message: `Username: ${USERNAME_RULE}.` });
const roleSchema = z.enum(ADMIN_ROLES);

const setupSchema = z.object({ setupCode: z.string().trim().min(1).max(64), username: usernameSchema, password: passwordSchema }).strict();
const createUserSchema = z.object({ username: usernameSchema, password: passwordSchema, role: roleSchema }).strict();
const updateUserSchema = z.object({ role: roleSchema.optional(), password: passwordSchema.optional() }).strict()
  .refine((value) => value.role !== undefined || value.password !== undefined, { message: "Send role or password." });
const passwordChangeSchema = z.object({ currentPassword: z.string().min(1).max(MAX_PASSWORD_LENGTH), newPassword: passwordSchema }).strict();

function parse<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, body: unknown, message: string): T {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    throw new HttpError(400, "INVALID_REQUEST_BODY", parsed.error.issues[0]?.message && parsed.error.issues.length === 1
      ? parsed.error.issues[0].message
      : message, { issues: parsed.error.issues });
  }
  return parsed.data;
}

/** A user as the API returns it: never the password hash. */
export function serializeAdminUser(user: AdminUser) {
  return {
    username: user.username,
    role: user.role,
    capabilities: capabilitiesForRole(user.role),
    createdAt: user.createdAt,
    createdBy: user.createdBy,
    updatedAt: user.updatedAt,
  };
}

function toHttpError(error: unknown): unknown {
  if (!(error instanceof AdminUserError)) return error;
  const status = error.code === "USER_NOT_FOUND" ? 404 : 409;
  return new HttpError(status, error.code, error.message);
}

/** The answer of a successful sign-in or setup: the session and what it may do. */
export function sessionResponse(session: AdminSessionRecord) {
  return {
    session: { username: session.username, role: session.role, tenantId: session.tenantId, expiresAt: session.expiresAt },
    capabilities: capabilitiesForRole(session.role),
  };
}

/** GET/POST /setup: before the session guard. */
export function registerSetupRoutes(router: Router, adminAuth: AdminAuthService) {
  router.get("/setup", async (_req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      res.json({ required: await adminAuth.setup.isRequired() });
    } catch (error) {
      next(error);
    }
  });

  router.post("/setup", async (req, res, next) => {
    try {
      const input = parse(setupSchema, req.body, "Send { setupCode, username, password }.");
      const session = await adminAuth.setup.complete(input);
      // The audit log names the first admin (the request has no signed-in user yet).
      res.locals.requestContext = { ...res.locals.requestContext, userId: session.username, tenantId: session.tenantId };
      res.locals.auditDetails = { username: session.username };
      adminAuth.setSessionCookie(res, session.sessionId);
      res.setHeader("Cache-Control", "no-store");
      res.status(201).json(sessionResponse(session));
    } catch (error) {
      if (error instanceof HttpError && error.statusCode === 429) {
        res.setHeader("Retry-After", "1");
      }
      next(error);
    }
  });
}

/** /users and /account/password: behind the session guard. */
export function registerUserRoutes(router: Router, deps: { users: AdminUserStore; adminAuth: AdminAuthService }) {
  const { users, adminAuth } = deps;
  const session = (res: Response) => res.locals.adminSessionRecord as AdminSessionRecord;

  router.get("/users", async (_req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      res.json({
        users: (await users.listAdminUsers(session(res).tenantId)).map(serializeAdminUser),
        // The roles a user can have and what each may do, so clients never keep their own list.
        roles: ADMIN_ROLES.map((role) => ({ role, capabilities: capabilitiesForRole(role) })),
        passwordRule: { minLength: MIN_PASSWORD_LENGTH, maxLength: MAX_PASSWORD_LENGTH },
        usernameRule: USERNAME_RULE,
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/users", async (req, res, next) => {
    try {
      const input = parse(createUserSchema, req.body, "Send { username, password, role }.");
      res.locals.auditDetails = { username: normalizeUsername(input.username), role: input.role };
      const user = await users.createAdminUser({
        username: normalizeUsername(input.username)!,
        passwordHash: await hashPassword(input.password),
        role: input.role,
        tenantId: session(res).tenantId,
        createdBy: session(res).username,
      });
      res.status(201).json({ user: serializeAdminUser(user) });
    } catch (error) {
      next(toHttpError(error));
    }
  });

  router.patch("/users/:username", async (req: Request, res, next) => {
    try {
      const input = parse(updateUserSchema, req.body, "Send { role } and/or { password }.");
      const username = normalizeUsername(String(req.params.username)) ?? String(req.params.username);
      res.locals.auditDetails = { username, ...(input.role ? { role: input.role } : {}), ...(input.password ? { password: "changed" } : {}) };
      if (input.password && username === session(res).username) {
        // One's own password needs the current one (a borrowed session must not lock the owner out).
        throw new HttpError(400, "INVALID_REQUEST_BODY", "Change your own password with PUT /v1/admin/account/password (it asks for the current one).");
      }
      const user = await users.updateAdminUser(session(res).tenantId, username, {
        ...(input.role ? { role: input.role } : {}),
        ...(input.password ? { passwordHash: await hashPassword(input.password) } : {}),
      });
      // A new password ends that user's sessions (checked per request too); a role change applies at once anyway.
      if (input.password) adminAuth.endUserSessions(user.username);
      res.json({ user: serializeAdminUser(user) });
    } catch (error) {
      next(toHttpError(error));
    }
  });

  router.delete("/users/:username", async (req: Request, res, next) => {
    try {
      const username = normalizeUsername(String(req.params.username)) ?? String(req.params.username);
      res.locals.auditDetails = { username };
      await users.deleteAdminUser(session(res).tenantId, username);
      adminAuth.endUserSessions(username);
      res.status(204).send();
    } catch (error) {
      next(toHttpError(error));
    }
  });

  router.put("/account/password", async (req, res, next) => {
    try {
      const input = parse(passwordChangeSchema, req.body, "Send { currentPassword, newPassword }.");
      const current = session(res);
      // Counted before the current password is checked (429 after too many wrong ones); cleared once it was right.
      adminAuth.takePasswordChangeAttempt(current.username);
      const user = await users.getAdminUser(current.username);
      if (!user || !(await verifyPasswordHash(input.currentPassword, user.passwordHash).catch(() => false))) {
        throw new HttpError(403, "PASSWORD_INVALID", "The current password is not right.");
      }
      adminAuth.clearPasswordChangeFailures(current.username);
      const updated = await users.updateAdminUser(user.tenantId, user.username, { passwordHash: await hashPassword(input.newPassword) });
      // Every other session of this user ends; this one continues with a new session.
      adminAuth.endUserSessions(updated.username);
      const fresh = adminAuth.startSession(updated);
      adminAuth.setSessionCookie(res, fresh.sessionId);
      res.setHeader("Cache-Control", "no-store");
      res.json(sessionResponse(fresh));
    } catch (error) {
      if (error instanceof HttpError && error.statusCode === 429) {
        const retryAfterMs = Number((error.details as { retryAfterMs?: number } | undefined)?.retryAfterMs ?? 60_000);
        res.setHeader("Retry-After", String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
      }
      next(toHttpError(error));
    }
  });
}
