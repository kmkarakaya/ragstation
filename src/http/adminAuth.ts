import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { HttpError } from "./errors.js";
import type { RequestContext } from "./requestContext.js";
import { hashPassword, verifyPasswordHash } from "../admin/passwordHash.js";
import {
  DEFAULT_TENANT_ID,
  normalizeUsername,
  type AdminRole,
  type AdminUser,
  type AdminUserStore,
} from "../admin/users.js";

export type { AdminRole };

/**
 * Admin login is always on. Users live in the registry (admin panel: Users); the first admin is created on the
 * setup page with the one-time code this server prints while there is no user. Sessions and action tokens live in
 * this process's memory and are signed with a secret made at start, so a restart signs everyone out.
 */

export type AdminCapability =
  | "read"
  | "createCollection"
  | "validateCollection"
  | "updateCollection"
  | "reindexCollection"
  | "evaluateCollection"
  | "cancelJob"
  | "deleteCollection"
  | "deleteJob"
  | "bulkDeleteJobs"
  | "manageDocuments"
  | "manageEmbeddingServices"
  | "manageRetrievalModels"
  | "manageChatServices"
  | "manageRerankServices"
  | "manageAccessKeys"
  | "manageUsers"
  | "manageSettings"
  | "manageSourceFolders";

export type AdminSessionSummary = {
  username: string;
  role: AdminRole;
  tenantId: string;
  expiresAt: string;
};

export type AdminSessionRecord = AdminSessionSummary & {
  sessionId: string;
  expiresAtMs: number;
  /** The user's credentialEpoch at sign-in: a password change ends the session. */
  credentialEpoch: number;
  /** The user's createdAt at sign-in: a user removed and created again is another user. */
  userCreatedAt: string;
};

type AdminActionTokenPayload = {
  sessionId: string;
  username: string;
  role: AdminRole;
  tenantId: string;
  method: string;
  path: string;
  nonce: string;
  issuedAtMs: number;
  expiresAtMs: number;
};

type AdminActionTokenRecord = AdminActionTokenPayload & {
  used: boolean;
};

type AdminRouteMatch = {
  capability: AdminCapability;
  actionTokenRequired: boolean;
};

export const ADMIN_SESSION_COOKIE = "rag_admin_session";
export const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
export const ADMIN_ACTION_TOKEN_TTL_MS = 5 * 60 * 1000;
/** Failed sign-ins per client and username before a wait (then LOGIN_WINDOW_MS). */
const MAX_FAILED_LOGINS = 10;
/** Failed sign-ins per client over all names (guessing many names from one address), same window. */
const MAX_FAILED_LOGINS_PER_CLIENT = 100;
/** Wrong current passwords per user when changing one's own password, same window. */
const MAX_FAILED_PASSWORD_CHANGES = 10;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
/** After a wrong setup code, the next attempt waits a second (the code has about 99 bits; this keeps guessing pointless). */
const SETUP_ATTEMPT_INTERVAL_MS = 1000;
/** Most throttle entries kept: beyond it the oldest go first, so the map cannot grow without bound. */
const MAX_THROTTLE_ENTRIES = 10_000;

const READ_ONLY_CAPABILITIES: AdminCapability[] = ["read"];
const OPERATOR_CAPABILITIES: AdminCapability[] = [
  "read",
  "createCollection",
  "validateCollection",
  "updateCollection",
  "reindexCollection",
  "evaluateCollection",
  "cancelJob",
  "manageDocuments",
];
// Embedding and chat services (and the tenant's chat choice) decide where questions and document text are
// sent, retrieval models are files on this server's disk, access keys open a collection to other apps and websites, users decide who signs in and settings apply to
// the whole server, so only admins manage them. Server folders are files on this server's disk: only admins point a
// collection at one (operators may re-index such a collection, not change its folder).
const ADMIN_CAPABILITIES: AdminCapability[] = [
  ...OPERATOR_CAPABILITIES,
  "deleteCollection",
  "deleteJob",
  "bulkDeleteJobs",
  "manageEmbeddingServices",
  "manageRetrievalModels",
  "manageChatServices",
  "manageRerankServices",
  "manageAccessKeys",
  "manageUsers",
  "manageSettings",
  "manageSourceFolders",
];

const ADMIN_ROUTE_PATTERNS: Array<{
  method: string;
  pattern: RegExp;
  capability: AdminCapability;
  actionTokenRequired: boolean;
}> = [
  { method: "GET", pattern: /^\/v1\/admin\/config\/defaults\/?$/, capability: "read", actionTokenRequired: false },
  { method: "GET", pattern: /^\/v1\/admin\/server-info\/?$/, capability: "read", actionTokenRequired: false },
  { method: "GET", pattern: /^\/v1\/admin\/runtime\/?$/, capability: "read", actionTokenRequired: false },
  { method: "GET", pattern: /^\/v1\/admin\/models\/?$/, capability: "read", actionTokenRequired: false },
  { method: "GET", pattern: /^\/v1\/admin\/source-folders\/?$/, capability: "manageSourceFolders", actionTokenRequired: false },
  { method: "POST", pattern: /^\/v1\/admin\/collections\/?$/, capability: "createCollection", actionTokenRequired: true },
  { method: "GET", pattern: /^\/v1\/admin\/collections\/[^/]+\/?$/, capability: "read", actionTokenRequired: false },
  { method: "GET", pattern: /^\/v1\/admin\/collections\/[^/]+\/physical-collections\/?$/, capability: "read", actionTokenRequired: false },
  { method: "POST", pattern: /^\/v1\/admin\/collections\/validate\/?$/, capability: "validateCollection", actionTokenRequired: false },
  { method: "POST", pattern: /^\/v1\/admin\/collections\/[^/]+\/validate\/?$/, capability: "validateCollection", actionTokenRequired: false },
  { method: "PATCH", pattern: /^\/v1\/admin\/collections\/[^/]+\/?$/, capability: "updateCollection", actionTokenRequired: true },
  { method: "DELETE", pattern: /^\/v1\/admin\/collections\/[^/]+\/?$/, capability: "deleteCollection", actionTokenRequired: true },
  { method: "POST", pattern: /^\/v1\/admin\/collections\/[^/]+\/reindex\/?$/, capability: "reindexCollection", actionTokenRequired: true },
  { method: "GET", pattern: /^\/v1\/admin\/collections\/[^/]+\/files\/?$/, capability: "read", actionTokenRequired: false },
  // Opening a document is a read, like the listing: every role that may list may open, no action token.
  { method: "GET", pattern: /^\/v1\/admin\/collections\/[^/]+\/file-content\/?$/, capability: "read", actionTokenRequired: false },
  { method: "POST", pattern: /^\/v1\/admin\/collections\/[^/]+\/files\/?$/, capability: "manageDocuments", actionTokenRequired: true },
  { method: "DELETE", pattern: /^\/v1\/admin\/collections\/[^/]+\/files\/[^/]+\/?$/, capability: "manageDocuments", actionTokenRequired: true },
  // Taking a document out of search (and back) changes what every searcher finds, so it is guarded like a delete:
  // the manageDocuments capability (operator, admin) and an action token for the exact path.
  { method: "PATCH", pattern: /^\/v1\/admin\/collections\/[^/]+\/files\/[^/]+\/?$/, capability: "manageDocuments", actionTokenRequired: true },
  // Access keys (and code samples that show one) are admin-only; samples with a placeholder need read only.
  { method: "GET", pattern: /^\/v1\/admin\/collections\/[^/]+\/access-keys\/?$/, capability: "manageAccessKeys", actionTokenRequired: false },
  { method: "POST", pattern: /^\/v1\/admin\/collections\/[^/]+\/access-keys\/?$/, capability: "manageAccessKeys", actionTokenRequired: true },
  { method: "PATCH", pattern: /^\/v1\/admin\/access-keys\/[^/]+\/?$/, capability: "manageAccessKeys", actionTokenRequired: true },
  { method: "DELETE", pattern: /^\/v1\/admin\/access-keys\/[^/]+\/?$/, capability: "manageAccessKeys", actionTokenRequired: true },
  { method: "GET", pattern: /^\/v1\/admin\/collections\/[^/]+\/snippets\/?$/, capability: "read", actionTokenRequired: false },
  // Evaluation (the owner's own questions measuring retrieval): reads for every role that may read the
  // collection; the question set and the runs change server state, so they take evaluateCollection and an action
  // token — a run searches every question, a cost like a reindex's, which is why it is not a plain read.
  { method: "GET", pattern: /^\/v1\/admin\/collections\/[^/]+\/evaluation\/questions\/?$/, capability: "read", actionTokenRequired: false },
  { method: "PUT", pattern: /^\/v1\/admin\/collections\/[^/]+\/evaluation\/questions\/?$/, capability: "evaluateCollection", actionTokenRequired: true },
  { method: "POST", pattern: /^\/v1\/admin\/collections\/[^/]+\/evaluation\/runs\/?$/, capability: "evaluateCollection", actionTokenRequired: true },
  { method: "GET", pattern: /^\/v1\/admin\/collections\/[^/]+\/evaluation\/runs\/?$/, capability: "read", actionTokenRequired: false },
  { method: "GET", pattern: /^\/v1\/admin\/collections\/[^/]+\/evaluation\/runs\/[^/]+\/?$/, capability: "read", actionTokenRequired: false },
  { method: "POST", pattern: /^\/v1\/admin\/collections\/[^/]+\/evaluation\/runs\/[^/]+\/cancel\/?$/, capability: "evaluateCollection", actionTokenRequired: true },
  { method: "DELETE", pattern: /^\/v1\/admin\/collections\/[^/]+\/evaluation\/runs\/[^/]+\/?$/, capability: "evaluateCollection", actionTokenRequired: true },
  { method: "GET", pattern: /^\/v1\/admin\/embedding-services\/?$/, capability: "read", actionTokenRequired: false },
  // A connection test only reads GET /models (like validate): no action token, but admins only.
  { method: "POST", pattern: /^\/v1\/admin\/embedding-services\/test\/?$/, capability: "manageEmbeddingServices", actionTokenRequired: false },
  { method: "POST", pattern: /^\/v1\/admin\/embedding-services\/?$/, capability: "manageEmbeddingServices", actionTokenRequired: true },
  { method: "PATCH", pattern: /^\/v1\/admin\/embedding-services\/[^/]+\/?$/, capability: "manageEmbeddingServices", actionTokenRequired: true },
  { method: "DELETE", pattern: /^\/v1\/admin\/embedding-services\/[^/]+\/?$/, capability: "manageEmbeddingServices", actionTokenRequired: true },
  // Retrieval models (server-wide): admins only, reads included. A check only reads the hub: no action token.
  { method: "GET", pattern: /^\/v1\/admin\/retrieval-models\/?$/, capability: "manageRetrievalModels", actionTokenRequired: false },
  { method: "POST", pattern: /^\/v1\/admin\/retrieval-models\/check\/?$/, capability: "manageRetrievalModels", actionTokenRequired: false },
  { method: "POST", pattern: /^\/v1\/admin\/retrieval-models\/?$/, capability: "manageRetrievalModels", actionTokenRequired: true },
  { method: "POST", pattern: /^\/v1\/admin\/retrieval-models\/[^/]+\/[^/]+\/retry\/?$/, capability: "manageRetrievalModels", actionTokenRequired: true },
  { method: "DELETE", pattern: /^\/v1\/admin\/retrieval-models\/[^/]+\/[^/]+\/?$/, capability: "manageRetrievalModels", actionTokenRequired: true },
  { method: "GET", pattern: /^\/v1\/admin\/chat-services\/?$/, capability: "read", actionTokenRequired: false },
  { method: "POST", pattern: /^\/v1\/admin\/chat-services\/test\/?$/, capability: "manageChatServices", actionTokenRequired: false },
  { method: "POST", pattern: /^\/v1\/admin\/chat-services\/?$/, capability: "manageChatServices", actionTokenRequired: true },
  { method: "PATCH", pattern: /^\/v1\/admin\/chat-services\/[^/]+\/?$/, capability: "manageChatServices", actionTokenRequired: true },
  { method: "DELETE", pattern: /^\/v1\/admin\/chat-services\/[^/]+\/?$/, capability: "manageChatServices", actionTokenRequired: true },
  { method: "GET", pattern: /^\/v1\/admin\/chat-settings\/?$/, capability: "read", actionTokenRequired: false },
  { method: "PUT", pattern: /^\/v1\/admin\/chat-settings\/?$/, capability: "manageChatServices", actionTokenRequired: true },
  { method: "DELETE", pattern: /^\/v1\/admin\/chat-settings\/?$/, capability: "manageChatServices", actionTokenRequired: true },
  { method: "GET", pattern: /^\/v1\/admin\/chat-settings\/system-prompt\/?$/, capability: "read", actionTokenRequired: false },
  { method: "PUT", pattern: /^\/v1\/admin\/chat-settings\/system-prompt\/?$/, capability: "manageChatServices", actionTokenRequired: true },
  { method: "DELETE", pattern: /^\/v1\/admin\/chat-settings\/system-prompt\/?$/, capability: "manageChatServices", actionTokenRequired: true },
  { method: "GET", pattern: /^\/v1\/admin\/rerank-services\/?$/, capability: "read", actionTokenRequired: false },
  // A connection test only reads GET /models (like the other services): no action token, but admins only.
  { method: "POST", pattern: /^\/v1\/admin\/rerank-services\/test\/?$/, capability: "manageRerankServices", actionTokenRequired: false },
  { method: "POST", pattern: /^\/v1\/admin\/rerank-services\/?$/, capability: "manageRerankServices", actionTokenRequired: true },
  { method: "PATCH", pattern: /^\/v1\/admin\/rerank-services\/[^/]+\/?$/, capability: "manageRerankServices", actionTokenRequired: true },
  { method: "DELETE", pattern: /^\/v1\/admin\/rerank-services\/[^/]+\/?$/, capability: "manageRerankServices", actionTokenRequired: true },
  { method: "GET", pattern: /^\/v1\/admin\/audit-log\/?$/, capability: "read", actionTokenRequired: false },
  { method: "GET", pattern: /^\/v1\/admin\/audit-log\/operations\/?$/, capability: "read", actionTokenRequired: false },
  { method: "GET", pattern: /^\/v1\/admin\/audit-log\/access-keys\/?$/, capability: "read", actionTokenRequired: false },
  { method: "GET", pattern: /^\/v1\/admin\/jobs\/?$/, capability: "read", actionTokenRequired: false },
  { method: "GET", pattern: /^\/v1\/admin\/jobs\/[^/]+\/?$/, capability: "read", actionTokenRequired: false },
  { method: "GET", pattern: /^\/v1\/admin\/jobs\/[^/]+\/events\/?$/, capability: "read", actionTokenRequired: false },
  { method: "POST", pattern: /^\/v1\/admin\/jobs\/[^/]+\/cancel\/?$/, capability: "cancelJob", actionTokenRequired: true },
  { method: "DELETE", pattern: /^\/v1\/admin\/jobs\/[^/]+\/?$/, capability: "deleteJob", actionTokenRequired: true },
  { method: "POST", pattern: /^\/v1\/admin\/jobs\/bulk-delete\/?$/, capability: "bulkDeleteJobs", actionTokenRequired: true },
  // Users (admins) and one's own password (every signed-in user).
  { method: "GET", pattern: /^\/v1\/admin\/users\/?$/, capability: "manageUsers", actionTokenRequired: false },
  { method: "POST", pattern: /^\/v1\/admin\/users\/?$/, capability: "manageUsers", actionTokenRequired: true },
  { method: "PATCH", pattern: /^\/v1\/admin\/users\/[^/]+\/?$/, capability: "manageUsers", actionTokenRequired: true },
  { method: "DELETE", pattern: /^\/v1\/admin\/users\/[^/]+\/?$/, capability: "manageUsers", actionTokenRequired: true },
  { method: "PUT", pattern: /^\/v1\/admin\/account\/password\/?$/, capability: "read", actionTokenRequired: true },
  // Server settings: everyone signed in reads them, admins change them.
  { method: "GET", pattern: /^\/v1\/admin\/settings\/?$/, capability: "read", actionTokenRequired: false },
  { method: "PUT", pattern: /^\/v1\/admin\/settings\/?$/, capability: "manageSettings", actionTokenRequired: true },
];

export function normalizePath(path: string): string {
  if (!path) {
    return "/";
  }
  const normalized = path.trim();
  if (!normalized) {
    return "/";
  }
  // Trailing slashes come off in one linear pass (a regex on a long run of slashes is quadratic); "/" stays "/".
  let end = normalized.length;
  while (end > 1 && normalized.charCodeAt(end - 1) === 47) end -= 1;
  return end === normalized.length ? normalized : normalized.slice(0, end);
}

function createSignature(secret: string, input: string): string {
  return createHmac("sha256", secret).update(input).digest("base64url");
}

function safeEqual(expected: string, actual: string): boolean {
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(actual, "utf8");
  if (left.length !== right.length) {
    return false;
  }
  return timingSafeEqual(left, right);
}

function toSummary(record: AdminSessionRecord): AdminSessionSummary {
  return {
    username: record.username,
    role: record.role,
    tenantId: record.tenantId,
    expiresAt: new Date(record.expiresAtMs).toISOString(),
  };
}

/** What a role may do. The API returns it with the session so clients never keep their own copy. */
export function capabilitiesForRole(role: AdminRole): AdminCapability[] {
  if (role === "admin") {
    return [...ADMIN_CAPABILITIES];
  }
  if (role === "operator") {
    return [...OPERATOR_CAPABILITIES];
  }
  return [...READ_ONLY_CAPABILITIES];
}

export function hasAdminCapability(role: AdminRole, capability: AdminCapability): boolean {
  return capabilitiesForRole(role).includes(capability);
}

export function matchAdminRoute(method: string, path: string): AdminRouteMatch | null {
  const normalizedPath = normalizePath(path);
  // Express answers HEAD with the GET handler, so HEAD is checked like GET.
  const upperMethod = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  for (const route of ADMIN_ROUTE_PATTERNS) {
    if (route.method === upperMethod && route.pattern.test(normalizedPath)) {
      return {
        capability: route.capability,
        actionTokenRequired: route.actionTokenRequired,
      };
    }
  }
  return null;
}

/** A route's own capability check (besides the global guard): the signed-in session must allow it. */
export function requireCapability(capability: AdminCapability) {
  return (_req: Request, res: Response, next: NextFunction): void => {
    const session = res.locals.adminSessionRecord as AdminSessionRecord | undefined;
    if (!session) {
      next(new HttpError(401, "UNAUTHORIZED", "Admin session required."));
      return;
    }
    if (!hasAdminCapability(session.role, capability)) {
      next(new HttpError(403, "FORBIDDEN", "Admin role does not allow this operation."));
      return;
    }
    next();
  };
}

export function isAdminActionTokenRequired(method: string, path: string): boolean {
  return matchAdminRoute(method, path)?.actionTokenRequired ?? false;
}

/**
 * "ABCD-EFGH-…": about 99 random bits (20 characters of 31) in Crockford-like base32 (no 0/O, 1/I/L), easy to type from a log.
 * Each character comes from `randomInt`, which draws without modulo bias (31 does not divide 256).
 */
export function createSetupCode(): string {
  const alphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
  const chars = Array.from({ length: 20 }, () => alphabet[randomInt(alphabet.length)]).join("");
  return chars.match(/.{4}/g)!.join("-");
}

function normalizeSetupCode(code: string): string {
  return code.trim().toUpperCase().replace(/[^0-9A-Z]/g, "");
}

/** What the admin routes need from the sign-in service (the tests use an open double of it). */
export interface AdminAuthService {
  /** The signed-in session of the request, checked against the user (a removed user or a changed password ends it). */
  getSessionRecordFromRequest(req: Request): Promise<AdminSessionRecord | null>;
  getSessionSummaryFromRequest(req: Request): Promise<AdminSessionSummary | null>;
  /** Signs in, or null for a wrong name or password. 429 after too many failures from one client for one name, or over all names. */
  login(username: string, password: string, clientKey: string): Promise<AdminSessionRecord | null>;
  /** A new session for a user (after the first admin is created, or after a password change). */
  startSession(user: AdminUser): AdminSessionRecord;
  /** Ends a user's sessions (it was deleted, or its password changed), except the one given. */
  endUserSessions(username: string, exceptSessionId?: string): void;
  /**
   * Counts an attempt to change one's own password and throws 429 (retryAfterMs) when the user already had too many
   * wrong current passwords. Call it before checking the current password; call clearPasswordChangeFailures once it was right.
   */
  takePasswordChangeAttempt(username: string): void;
  clearPasswordChangeFailures(username: string): void;
  logout(req: Request, res: Response): void;
  setSessionCookie(res: Response, sessionId: string): void;
  clearSessionCookie(res: Response): void;
  requireSession(req: Request, res: Response, next: NextFunction): void;
  createActionToken(session: AdminSessionRecord, input: { method: string; path: string }): { actionToken: string; expiresAt: string };
  requireActionTokenFor(path?: string): (req: Request, res: Response, next: NextFunction) => void;
  matchAdminRoute: typeof matchAdminRoute;
  hasAdminCapability: typeof hasAdminCapability;
  setup: {
    /** True while there is no user: the setup page asks for the code. */
    isRequired(): Promise<boolean>;
    /** The one-time code (printed to the server's log, never returned by the API). */
    code(): string;
    /** Creates the first admin; 403 for a wrong code, 409 once a user exists, 429 when tried too often. */
    complete(input: { setupCode: string; username: string; password: string }): Promise<AdminSessionRecord>;
  };
}

/** A user store with nobody in it and no setup: every admin route answers 401 (fail closed). */
export const NO_ADMIN_USERS: AdminUserStore = {
  countAdminUsers: async () => 1,
  getAdminUser: async () => null,
  listAdminUsers: async () => [],
  createFirstAdminUser: async () => null,
  createAdminUser: async () => { throw new Error("No user store."); },
  updateAdminUser: async () => { throw new Error("No user store."); },
  deleteAdminUser: async () => { throw new Error("No user store."); },
};

export function createAdminAuthService(input: {
  users: AdminUserStore;
  now?: () => number;
  /** For tests; a random code otherwise. */
  setupCode?: string;
}): AdminAuthService {
  const users = input.users;
  const now = input.now ?? (() => Date.now());
  // Sessions live in memory, so a secret per process is all they need (a restart signs everyone out anyway).
  const secret = randomBytes(32).toString("base64url");
  const setupCode = input.setupCode ?? createSetupCode();

  const sessions = new Map<string, AdminSessionRecord>();
  const actionTokens = new Map<string, AdminActionTokenRecord>();
  const failedLogins = new Map<string, { count: number; firstAtMs: number }>();
  let lastWrongSetupCodeMs = 0;
  // Unknown users are checked against this, so a wrong name takes as long as a wrong password (made at start, so the
  // first unknown name is not slower either).
  const dummyHash = hashPassword(randomBytes(16).toString("base64url"));
  dummyHash.catch(() => {});

  function signCookie(sessionId: string): string {
    return `${sessionId}.${createSignature(secret, sessionId)}`;
  }

  function parseSignedCookie(value: string | undefined): string | null {
    if (!value) return null;
    const [sessionId, signature] = value.split(".");
    if (!sessionId || !signature) return null;
    return safeEqual(createSignature(secret, sessionId), signature) ? sessionId : null;
  }

  function readCookie(req: Request): string | null {
    const header = Array.isArray(req.headers.cookie) ? req.headers.cookie[0] : req.headers.cookie;
    if (!header) return null;
    for (const pair of header.split(";").map((value: string) => value.trim())) {
      const separatorIndex = pair.indexOf("=");
      if (separatorIndex <= 0) continue;
      if (pair.slice(0, separatorIndex) === ADMIN_SESSION_COOKIE) return parseSignedCookie(pair.slice(separatorIndex + 1));
    }
    return null;
  }

  function prune(): void {
    const nowMs = now();
    for (const [sessionId, record] of sessions) {
      if (record.expiresAtMs <= nowMs) sessions.delete(sessionId);
    }
    for (const [nonce, record] of actionTokens) {
      if (record.expiresAtMs <= nowMs || record.used) actionTokens.delete(nonce);
    }
    for (const [key, entry] of failedLogins) {
      if (entry.firstAtMs + LOGIN_WINDOW_MS <= nowMs) failedLogins.delete(key);
    }
  }

  async function getSessionRecordFromRequest(req: Request): Promise<AdminSessionRecord | null> {
    prune();
    const sessionId = readCookie(req);
    const record = sessionId ? sessions.get(sessionId) : undefined;
    if (!sessionId || !record) return null;
    // Checked on every request: a removed user, or a changed password, ends the session at once.
    const user = await users.getAdminUser(record.username);
    // A removed user, a new password, or a user removed and created again under the same name (another createdAt).
    if (!user || user.credentialEpoch !== record.credentialEpoch || user.createdAt !== record.userCreatedAt) {
      sessions.delete(sessionId);
      return null;
    }
    record.role = user.role;
    record.tenantId = user.tenantId;
    return record;
  }

  function startSession(user: AdminUser): AdminSessionRecord {
    const sessionId = randomBytes(32).toString("base64url");
    const expiresAtMs = now() + ADMIN_SESSION_TTL_MS;
    const record: AdminSessionRecord = {
      sessionId,
      username: user.username,
      role: user.role,
      tenantId: user.tenantId,
      credentialEpoch: user.credentialEpoch,
      userCreatedAt: user.createdAt,
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
    };
    sessions.set(sessionId, record);
    return record;
  }

  function endUserSessions(username: string, exceptSessionId?: string): void {
    for (const [sessionId, record] of sessions) {
      if (record.username === username && sessionId !== exceptSessionId) sessions.delete(sessionId);
    }
  }

  /**
   * Throws 429 when `key` has used up `max` failures in its window; otherwise counts one more attempt and returns its
   * entry. The attempt counts before anything is awaited, so parallel requests cannot all pass the check.
   */
  function takeAttempt(key: string, max: number, message: string): { count: number; firstAtMs: number } {
    const failures = failedLogins.get(key);
    if (failures && failures.count >= max) {
      const retryAfterMs = Math.max(0, failures.firstAtMs + LOGIN_WINDOW_MS - now());
      throw new HttpError(429, "RATE_LIMIT_EXCEEDED", message, { retryAfterMs });
    }
    const entry = failures ?? { count: 0, firstAtMs: now() };
    entry.count += 1;
    if (!failures) {
      if (failedLogins.size >= MAX_THROTTLE_ENTRIES) failedLogins.delete(failedLogins.keys().next().value!);
      failedLogins.set(key, entry);
    }
    return entry;
  }

  async function login(rawUsername: string, password: string, clientKey: string): Promise<AdminSessionRecord | null> {
    prune();
    // A name no user can have is still throttled, under one bounded key.
    const username = normalizeUsername(rawUsername) ?? "(invalid name)";
    const client = clientKey.slice(0, 100);
    // Checked before the password is hashed, so a blocked client costs no scrypt. The prefixes keep the keys apart.
    const clientAttempt = takeAttempt(`c|${client}`, MAX_FAILED_LOGINS_PER_CLIENT, "Too many failed sign-ins from this client. Wait and try again (see Retry-After).");
    const throttleKey = `u|${client}|${username}`;
    try {
      takeAttempt(throttleKey, MAX_FAILED_LOGINS, "Too many failed sign-ins for this user. Wait and try again (see Retry-After).");
    } catch (error) {
      clientAttempt.count -= 1;
      throw error;
    }

    const user = username === "(invalid name)" ? null : await users.getAdminUser(username);
    const valid = user
      ? await verifyPasswordHash(password, user.passwordHash).catch(() => false)
      : await dummyHash.then((hash) => verifyPasswordHash(password, hash)).then(() => false, () => false);
    if (!user || !valid) return null;
    // A right password clears this client's failures for the name (they were all guesses or typos). The client-wide
    // count only gives this attempt back: a valid account must not reset what the client has guessed elsewhere.
    failedLogins.delete(throttleKey);
    clientAttempt.count = Math.max(0, clientAttempt.count - 1);
    return startSession(user);
  }

  function takePasswordChangeAttempt(username: string): void {
    prune();
    takeAttempt(`p|${username}`, MAX_FAILED_PASSWORD_CHANGES, "Too many wrong current passwords. Wait and try again (see Retry-After).");
  }

  function clearPasswordChangeFailures(username: string): void {
    failedLogins.delete(`p|${username}`);
  }

  function cookie(value: string, maxAgeSeconds: number): string {
    return [
      `${ADMIN_SESSION_COOKIE}=${value}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${maxAgeSeconds}`,
      process.env.NODE_ENV === "production" ? "Secure" : null,
    ].filter(Boolean).join("; ");
  }

  function setSessionCookie(res: Response, sessionId: string): void {
    res.setHeader("Set-Cookie", [cookie(signCookie(sessionId), Math.floor(ADMIN_SESSION_TTL_MS / 1000))]);
  }

  function clearSessionCookie(res: Response): void {
    res.setHeader("Set-Cookie", [cookie("", 0)]);
  }

  function createActionToken(session: AdminSessionRecord, request: { method: string; path: string }) {
    const method = request.method.trim().toUpperCase();
    const path = normalizePath(request.path);
    const route = matchAdminRoute(method, path);
    if (!route) {
      throw new HttpError(400, "INVALID_REQUEST_BODY", "Unsupported admin action token target.");
    }
    if (!route.actionTokenRequired) {
      throw new HttpError(400, "INVALID_REQUEST_BODY", "The selected admin route does not require an action token.");
    }
    if (!hasAdminCapability(session.role, route.capability)) {
      throw new HttpError(403, "FORBIDDEN", "Admin role does not allow this operation.");
    }

    prune();
    const issuedAtMs = now();
    const expiresAtMs = issuedAtMs + ADMIN_ACTION_TOKEN_TTL_MS;
    const payload: AdminActionTokenPayload = {
      sessionId: session.sessionId,
      username: session.username,
      role: session.role,
      tenantId: session.tenantId,
      method,
      path,
      nonce: randomBytes(16).toString("base64url"),
      issuedAtMs,
      expiresAtMs,
    };
    const payloadJson = JSON.stringify(payload);
    const token = `${Buffer.from(payloadJson, "utf8").toString("base64url")}.${createSignature(secret, payloadJson)}`;
    actionTokens.set(payload.nonce, { ...payload, used: false });
    return { actionToken: token, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  function consumeActionToken(session: AdminSessionRecord, request: { method: string; path: string; token: string | undefined }): void {
    const token = request.token?.trim();
    if (!token) {
      throw new HttpError(403, "FORBIDDEN", "Missing admin action token.");
    }
    const [payloadPart, signature] = token.split(".");
    if (!payloadPart || !signature) {
      throw new HttpError(403, "FORBIDDEN", "Invalid admin action token.");
    }
    const payloadJson = Buffer.from(payloadPart, "base64url").toString("utf8");
    if (!safeEqual(createSignature(secret, payloadJson), signature)) {
      throw new HttpError(403, "FORBIDDEN", "Invalid admin action token.");
    }
    let payload: AdminActionTokenPayload;
    try {
      payload = JSON.parse(payloadJson) as AdminActionTokenPayload;
    } catch {
      throw new HttpError(403, "FORBIDDEN", "Invalid admin action token.");
    }

    prune();
    const record = actionTokens.get(payload.nonce);
    if (!record || record.used) {
      throw new HttpError(403, "FORBIDDEN", "Admin action token has already been used.");
    }
    if (record.expiresAtMs <= now() || payload.expiresAtMs <= now()) {
      actionTokens.delete(payload.nonce);
      throw new HttpError(403, "FORBIDDEN", "Admin action token expired.");
    }
    const method = request.method.trim().toUpperCase();
    const path = normalizePath(request.path);
    if (record.sessionId !== session.sessionId || payload.sessionId !== session.sessionId) {
      throw new HttpError(403, "FORBIDDEN", "Admin action token does not belong to this session.");
    }
    if (record.tenantId !== session.tenantId || payload.tenantId !== session.tenantId) {
      throw new HttpError(403, "FORBIDDEN", "Admin action token does not belong to this tenant.");
    }
    if (record.method !== method || payload.method !== method || record.path !== path || payload.path !== path) {
      throw new HttpError(403, "FORBIDDEN", "Admin action token cannot be reused on a different route.");
    }
    const route = matchAdminRoute(method, path);
    if (!route || !route.actionTokenRequired) {
      throw new HttpError(403, "FORBIDDEN", "Admin action token is not valid for this route.");
    }
    // The session's current role, never the one in the token.
    if (!hasAdminCapability(session.role, route.capability)) {
      throw new HttpError(403, "FORBIDDEN", "Admin role does not allow this operation.");
    }
    record.used = true;
  }

  function attachSession(res: Response, record: AdminSessionRecord): void {
    res.locals.adminSession = toSummary(record);
    res.locals.adminSessionRecord = record;
    const requestContext = res.locals.requestContext as RequestContext | undefined;
    if (requestContext) {
      res.locals.requestContext = { ...requestContext, tenantId: record.tenantId, userId: record.username };
    }
  }

  function requireSession(req: Request, res: Response, next: NextFunction): void {
    getSessionRecordFromRequest(req).then((record) => {
      if (!record) {
        next(new HttpError(401, "UNAUTHORIZED", "Admin session required."));
        return;
      }
      attachSession(res, record);
      next();
    }, next);
  }

  function requireActionTokenFor(path?: string) {
    return (req: Request, res: Response, next: NextFunction): void => {
      const session = res.locals.adminSessionRecord as AdminSessionRecord | undefined;
      if (!session) {
        next(new HttpError(401, "UNAUTHORIZED", "Admin session required."));
        return;
      }
      try {
        const header = req.headers["x-admin-action-token"];
        consumeActionToken(session, {
          method: req.method,
          path: path ? normalizePath(path) : req.path,
          token: typeof header === "string" ? header : Array.isArray(header) ? header[0] : undefined,
        });
        next();
      } catch (error) {
        next(error);
      }
    };
  }

  const setup = {
    async isRequired(): Promise<boolean> {
      return (await users.countAdminUsers()) === 0;
    },
    code: () => setupCode,
    async complete(request: { setupCode: string; username: string; password: string }): Promise<AdminSessionRecord> {
      if (!(await setup.isRequired())) {
        throw new HttpError(409, "SETUP_DONE", "Setup is done: sign in instead.");
      }
      const nowMs = now();
      if (nowMs - lastWrongSetupCodeMs < SETUP_ATTEMPT_INTERVAL_MS) {
        throw new HttpError(429, "RATE_LIMIT_EXCEEDED", "Wait a second before trying the setup code again.", { retryAfterMs: SETUP_ATTEMPT_INTERVAL_MS });
      }
      if (!safeEqual(normalizeSetupCode(setupCode), normalizeSetupCode(request.setupCode))) {
        lastWrongSetupCodeMs = nowMs;
        console.log("Admin setup: a wrong setup code was entered.");
        throw new HttpError(403, "SETUP_CODE_INVALID", "The setup code is not right. It is in the server's log (docker compose logs backend).");
      }
      const username = normalizeUsername(request.username);
      if (!username) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid username.");
      }
      const created = await users.createFirstAdminUser({
        username,
        passwordHash: await hashPassword(request.password),
        tenantId: DEFAULT_TENANT_ID,
      });
      if (!created) {
        throw new HttpError(409, "SETUP_DONE", "Setup is done: sign in instead.");
      }
      return startSession(created);
    },
  };

  return {
    getSessionRecordFromRequest,
    async getSessionSummaryFromRequest(req) {
      const record = await getSessionRecordFromRequest(req);
      return record ? toSummary(record) : null;
    },
    login,
    startSession,
    endUserSessions,
    takePasswordChangeAttempt,
    clearPasswordChangeFailures,
    logout(req, res) {
      const sessionId = readCookie(req);
      if (sessionId) sessions.delete(sessionId);
      clearSessionCookie(res);
    },
    setSessionCookie,
    clearSessionCookie,
    requireSession,
    createActionToken,
    requireActionTokenFor,
    matchAdminRoute,
    hasAdminCapability,
    setup,
  };
}
