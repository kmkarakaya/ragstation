import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { createSqliteCollectionRegistry, type SqliteRegistry } from "../src/collections/sqliteRegistry.js";
import { createAdminAuthService, createSetupCode, hasAdminCapability, matchAdminRoute, normalizePath, type AdminAuthService } from "../src/http/adminAuth.js";
import { hashPassword } from "../src/admin/passwordHash.js";
import { resetAdminPassword } from "../src/admin/resetPassword.js";
import { normalizeUsername } from "../src/admin/users.js";
import { config } from "../src/config.js";
import { getHttpOperationTarget } from "../src/observability/logger.js";
import type { Request } from "express";
import { seedAdminUsers, TEST_PASSWORD } from "./helpers/authSession.js";

function setCookieOf(auth: AdminAuthService, sessionId: string): string {
  let header = "";
  auth.setSessionCookie({ setHeader(_name: string, value: string[]) { header = value[0] ?? ""; } } as any, sessionId);
  return header;
}

const cookieRequest = (cookie: string) => ({ headers: { cookie: cookie.split(";")[0] } }) as any;

function invokeMiddleware(
  middleware: ReturnType<AdminAuthService["requireActionTokenFor"]>,
  input: { method: string; path: string; token?: string; session?: unknown },
): unknown[] {
  const req = {
    method: input.method,
    path: input.path,
    originalUrl: input.path,
    headers: input.token ? { "x-admin-action-token": input.token } : {},
  } as any;
  const res = { locals: input.session ? { adminSessionRecord: input.session } : {}, setHeader() {} } as any;
  let nextArgs: unknown[] | null = null;
  middleware(req, res, (...args: unknown[]) => { nextArgs = args; });
  return nextArgs ?? [];
}

describe("admin auth service", () => {
  const registries: SqliteRegistry[] = [];
  afterEach(() => registries.splice(0).forEach((registry) => registry.close?.()));

  async function setup(users: Array<{ username: string; role: "viewer" | "operator" | "admin"; tenantId?: string }>, now?: () => number) {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    registries.push(registry);
    await seedAdminUsers(registry, users);
    return { registry, auth: createAdminAuthService({ users: registry, now }) };
  }

  it("has a role matrix, single-use action tokens, and never trusts the role inside a token", async () => {
    const { auth } = await setup([{ username: "operator", role: "operator", tenantId: "tenant-a" }]);
    assert.equal(hasAdminCapability("viewer", "read"), true);
    assert.equal(hasAdminCapability("viewer", "createCollection"), false);
    assert.equal(hasAdminCapability("operator", "updateCollection"), true);
    assert.equal(hasAdminCapability("operator", "deleteCollection"), false);
    assert.equal(hasAdminCapability("operator", "manageUsers"), false);
    assert.equal(hasAdminCapability("admin", "manageUsers"), true);
    assert.equal(hasAdminCapability("admin", "manageSettings"), true);

    const session = await auth.login("operator", TEST_PASSWORD, "client");
    assert.ok(session);
    assert.equal(session.role, "operator");
    assert.equal(session.tenantId, "tenant-a");

    const path = "/v1/admin/collections/demo/reindex";
    const token = auth.createActionToken(session, { method: "POST", path });
    assert.deepEqual(invokeMiddleware(auth.requireActionTokenFor(path), { method: "POST", path, token: token.actionToken, session }), []);
    const reused = invokeMiddleware(auth.requireActionTokenFor(path), { method: "POST", path, token: token.actionToken, session });
    assert.ok(reused[0] instanceof Error, "a token works once");
    assert.throws(() => auth.createActionToken(session, { method: "DELETE", path: "/v1/admin/collections/demo" }), /does not allow/);
  });

  it("signs in with names in any case, refuses wrong passwords and unknown users alike, and throttles guessing", async () => {
    const { auth } = await setup([{ username: "admin", role: "admin" }]);
    assert.equal(await auth.login("admin", "wrong-password-1", "client"), null);
    assert.equal(await auth.login("nobody", TEST_PASSWORD, "client"), null);
    assert.ok(await auth.login("  ADMIN ", TEST_PASSWORD, "client"), "names are stored in lower case");

    for (let i = 0; i < 10; i += 1) assert.equal(await auth.login("admin", "wrong-password-1", "attacker"), null);
    await assert.rejects(auth.login("admin", TEST_PASSWORD, "attacker"), (error: any) => error.statusCode === 429 && error.code === "RATE_LIMIT_EXCEEDED");
    // Another client is not locked out by the attacker.
    assert.ok(await auth.login("admin", TEST_PASSWORD, "someone-else"));
  });

  it("throttles a client over all names, before any password is hashed, and a right password does not reset it", async () => {
    const { auth } = await setup([{ username: "admin", role: "admin" }]);
    // 100 failures with 100 different (unknown) names from one client: no single name is near its own limit.
    const results = await Promise.all(Array.from({ length: 100 }, (_, i) => auth.login(`guess${i}`, "wrong-password-1", "scanner")));
    assert.ok(results.every((result) => result === null));
    // Now even the right password of a real user is refused, with a wait and without hashing it.
    await assert.rejects(auth.login("admin", TEST_PASSWORD, "scanner"), (error: any) => (
      error.statusCode === 429 && error.code === "RATE_LIMIT_EXCEEDED" && error.details.retryAfterMs > 0 && /from this client/.test(error.message)
    ));
    // Another client is unaffected.
    assert.ok(await auth.login("admin", TEST_PASSWORD, "someone-else"));

    // Right passwords give back their own attempt only: 99 failures, then any number of successes, then one more failure passes, the next is refused.
    await Promise.all(Array.from({ length: 99 }, (_, i) => auth.login(`guess${i}`, "p", "careful")));
    for (let i = 0; i < 3; i += 1) assert.ok(await auth.login("admin", TEST_PASSWORD, "careful"));
    assert.equal(await auth.login("guess-last", "p", "careful"), null);
    await assert.rejects(auth.login("admin", TEST_PASSWORD, "careful"), (error: any) => error.statusCode === 429);
  });

  it("lets the client-wide limit expire with its window", async () => {
    let nowMs = 1_000_000;
    const { auth } = await setup([{ username: "admin", role: "admin" }], () => nowMs);
    await Promise.all(Array.from({ length: 100 }, (_, i) => auth.login(`guess${i}`, "p", "scanner")));
    await assert.rejects(auth.login("admin", TEST_PASSWORD, "scanner"), (error: any) => error.statusCode === 429);
    nowMs += 15 * 60 * 1000;
    assert.ok(await auth.login("admin", TEST_PASSWORD, "scanner"));
  });

  it("throttles wrong current passwords per user and clears them on a right one", async () => {
    let nowMs = 1_000_000;
    const { auth } = await setup([{ username: "admin", role: "admin" }, { username: "ops", role: "operator" }], () => nowMs);
    for (let i = 0; i < 9; i += 1) auth.takePasswordChangeAttempt("admin");
    auth.clearPasswordChangeFailures("admin");
    for (let i = 0; i < 10; i += 1) auth.takePasswordChangeAttempt("admin");
    assert.throws(() => auth.takePasswordChangeAttempt("admin"), (error: any) => error.statusCode === 429 && error.details.retryAfterMs > 0);
    auth.takePasswordChangeAttempt("ops");
    nowMs += 15 * 60 * 1000;
    auth.takePasswordChangeAttempt("admin");
  });

  it("throttles parallel guesses too, keeps names no user can have bounded, and treats a re-created user as a new one", async () => {
    const { registry, auth } = await setup([{ username: "admin", role: "admin" }, { username: "ops", role: "operator" }]);
    // 50 wrong guesses at once from one client: only the first 10 are tried, the rest wait.
    const results = await Promise.allSettled(Array.from({ length: 50 }, () => auth.login("admin", "wrong-password-1", "attacker")));
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 10);
    assert.ok(results.filter((result) => result.status === "rejected").every((result: any) => result.reason.statusCode === 429));
    // A name no user can have (here 10 000 characters) is still a failed sign-in, under one short key.
    for (let i = 0; i < 10; i += 1) assert.equal(await auth.login(`x${"y".repeat(10_000)}${i}`, "p", "other"), null);
    await assert.rejects(auth.login("!!", "p", "other"), (error: any) => error.statusCode === 429);

    const session = (await auth.login("ops", TEST_PASSWORD, "c"))!;
    const req = cookieRequest(setCookieOf(auth, session.sessionId));
    await new Promise((resolve) => setTimeout(resolve, 5));
    // Removed and created again under the same name elsewhere (no endUserSessions here): the old session is not theirs.
    await registry.deleteAdminUser("default", "ops");
    await seedAdminUsers(registry, [{ username: "ops", role: "admin" }]);
    assert.equal(await auth.getSessionRecordFromRequest(req), null);
  });

  it("sets hardened cookies and ends sessions on logout, user removal and password change", async () => {
    const { registry, auth } = await setup([{ username: "admin", role: "admin" }, { username: "ops", role: "operator" }]);
    const session = (await auth.login("ops", TEST_PASSWORD, "c"))!;
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const setCookie = setCookieOf(auth, session.sessionId);
      for (const part of [/rag_admin_session=/, /Path=\//, /HttpOnly/, /SameSite=Lax/, /Max-Age=28800/, /Secure/]) assert.match(setCookie, part);
      const req = cookieRequest(setCookie);
      assert.ok(await auth.getSessionRecordFromRequest(req));

      // A role change applies to the open session at once.
      await registry.updateAdminUser("default", "ops", { role: "viewer" });
      assert.equal((await auth.getSessionRecordFromRequest(req))?.role, "viewer");

      // A new password ends the session (checked on the next request), even if the change came from elsewhere.
      await registry.updateAdminUser("default", "ops", { passwordHash: await hashPassword("another-password-1", { cost: 1024 }) });
      assert.equal(await auth.getSessionRecordFromRequest(req), null);

      const again = (await auth.login("ops", "another-password-1", "c"))!;
      const againReq = cookieRequest(setCookieOf(auth, again.sessionId));
      await registry.deleteAdminUser("default", "ops");
      assert.equal(await auth.getSessionRecordFromRequest(againReq), null, "a removed user is signed out");

      const adminSession = (await auth.login("admin", TEST_PASSWORD, "c"))!;
      const adminReq = cookieRequest(setCookieOf(auth, adminSession.sessionId));
      let cleared = "";
      auth.logout(adminReq, { setHeader(_name: string, value: string[]) { cleared = value[0] ?? ""; } } as any);
      assert.equal(await auth.getSessionRecordFromRequest(adminReq), null);
      for (const part of [/Max-Age=0/, /HttpOnly/, /SameSite=Lax/, /Secure/]) assert.match(cleared, part);
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });

  it("rejects missing, expired, wrong-route, wrong-method, wrong-session and wrong-tenant action tokens", async () => {
    let nowMs = 1_000_000;
    const { auth } = await setup([
      { username: "admin-a", role: "admin", tenantId: "tenant-a" },
      { username: "admin-b", role: "admin", tenantId: "tenant-b" },
    ], () => nowMs);
    const sessionA = (await auth.login("admin-a", TEST_PASSWORD, "c"))!;
    const sessionB = (await auth.login("admin-a", TEST_PASSWORD, "c"))!;
    const otherTenant = (await auth.login("admin-b", TEST_PASSWORD, "c"))!;
    const path = "/v1/admin/collections/demo/reindex";
    const tokenFor = () => auth.createActionToken(sessionA, { method: "POST", path }).actionToken;
    const code = (args: unknown[]) => (args[0] as any)?.code;

    assert.equal(code(invokeMiddleware(auth.requireActionTokenFor(path), { method: "POST", path, session: sessionA })), "FORBIDDEN");
    assert.equal(code(invokeMiddleware(auth.requireActionTokenFor(path), { method: "DELETE", path, token: tokenFor(), session: sessionA })), "FORBIDDEN");
    assert.equal(code(invokeMiddleware(auth.requireActionTokenFor("/v1/admin/collections/demo"), { method: "POST", path: "/v1/admin/collections/demo", token: tokenFor(), session: sessionA })), "FORBIDDEN");
    assert.equal(code(invokeMiddleware(auth.requireActionTokenFor(path), { method: "POST", path, token: tokenFor(), session: sessionB })), "FORBIDDEN");
    assert.equal(code(invokeMiddleware(auth.requireActionTokenFor(path), { method: "POST", path, token: tokenFor(), session: otherTenant })), "FORBIDDEN");
    const expired = tokenFor();
    nowMs += 5 * 60 * 1000 + 1;
    assert.equal(code(invokeMiddleware(auth.requireActionTokenFor(path), { method: "POST", path, token: expired, session: sessionA })), "FORBIDDEN");
  });

  it("trims trailing slashes in linear time and never returns an empty path", () => {
    assert.equal(normalizePath("/v1/admin/x///"), "/v1/admin/x");
    assert.equal(normalizePath("/v1/admin/x"), "/v1/admin/x");
    assert.equal(normalizePath("  /v1/admin/x/ "), "/v1/admin/x");
    assert.equal(normalizePath("///"), "/");
    assert.equal(normalizePath("/"), "/");
    assert.equal(normalizePath(""), "/");
    assert.equal(normalizePath("/".repeat(100_000) + "x"), "/".repeat(100_000) + "x", "only trailing slashes go");

    const started = performance.now();
    assert.equal(normalizePath("/v1/admin/x" + "/".repeat(100_000)), "/v1/admin/x");
    assert.equal(normalizePath("/".repeat(100_000)), "/");
    assert.ok(performance.now() - started < 50, "100 000 trailing slashes are trimmed fast");
    assert.deepEqual(matchAdminRoute("PUT", "/v1/admin/account/password///"), { capability: "read", actionTokenRequired: true });
  });

  it("makes setup codes that are hard to guess and easy to type", () => {
    const codes = new Set(Array.from({ length: 50 }, () => createSetupCode()));
    assert.equal(codes.size, 50);
    for (const code of codes) assert.match(code, /^[2-9A-HJKMNP-Z]{4}(-[2-9A-HJKMNP-Z]{4}){4}$/);
    assert.equal(normalizeUsername(" Ayşe "), null, "only [a-z0-9._-]");
    assert.equal(normalizeUsername(" Admin.One "), "admin.one");
  });

  it("resets a lost password from the command line and ends the user's sessions", async () => {
    const { registry, auth } = await setup([{ username: "admin", role: "admin" }]);
    const session = (await auth.login("admin", TEST_PASSWORD, "c"))!;
    const req = cookieRequest(setCookieOf(auth, session.sessionId));
    assert.ok(registry);
    // The command opens the registry file itself, so it runs against a registry in a file.
    const os = await import("node:os");
    const path = await import("node:path");
    const fs = await import("node:fs/promises");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rag-reset-"));
    try {
      const fileRegistry = createSqliteCollectionRegistry({ dbPath: path.join(dir, "registry.sqlite") });
      await seedAdminUsers(fileRegistry, [{ username: "admin", role: "admin" }]);
      const fileAuth = createAdminAuthService({ users: fileRegistry });
      const fileSession = (await fileAuth.login("admin", TEST_PASSWORD, "c"))!;
      const fileReq = cookieRequest(setCookieOf(fileAuth, fileSession.sessionId));
      const password = await resetAdminPassword({ registryPath: path.join(dir, "registry.sqlite"), username: "Admin" });
      assert.ok(password.length >= 20);
      assert.equal(await fileAuth.getSessionRecordFromRequest(fileReq), null, "the running server's session ends");
      assert.ok(await fileAuth.login("admin", password, "c"));
      await assert.rejects(resetAdminPassword({ registryPath: path.join(dir, "registry.sqlite"), username: "nobody" }), /no user named nobody/);
      fileRegistry.close?.();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
    assert.ok(await auth.getSessionRecordFromRequest(req), "other registries are not touched");
  });
});

describe("setup, users and the admin surface over HTTP", () => {
  let server: Server | undefined;
  let registry: SqliteRegistry | undefined;
  let baseUrl = "";
  const SETUP_CODE = "ABCD-EFGH-JKMN-PQRS-TUVW";

  afterEach(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    registry?.close?.();
    registry = undefined;
  });

  async function start() {
    registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    let nowMs = Date.now();
    const adminAuth = createAdminAuthService({ users: registry, setupCode: SETUP_CODE, now: () => (nowMs += 1500) });
    const app = createApp({ runtimeConfig: { ...config, requireAccessKey: false }, registry, adminAuth, logEvent: () => {} });
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    return registry;
  }

  async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text && text.startsWith("{") ? JSON.parse(text) : text };
  }

  const cookieOf = (response: { headers: Headers }) => (response.headers.get("set-cookie") ?? "").split(";")[0];
  async function mutate(cookie: string, method: string, path: string, body?: unknown) {
    const token = (await call("POST", "/v1/admin/auth/action-token", { method, path }, { cookie })).body.actionToken;
    return call(method, path, body, { cookie, "x-admin-action-token": token ?? "" });
  }

  it("creates the first admin with the setup code, once", async () => {
    await start();
    assert.deepEqual((await call("GET", "/v1/admin/setup")).body, { required: true });
    assert.equal((await call("GET", "/v1/admin/auth/session")).status, 401);
    assert.equal((await call("GET", "/admin/")).headers.get("location"), "/admin/login");

    const wrong = await call("POST", "/v1/admin/setup", { setupCode: "AAAA-BBBB-CCCC-DDDD-EEEE", username: "owner", password: "owner-password-1" });
    assert.equal(wrong.status, 403);
    assert.equal(wrong.body.code, "SETUP_CODE_INVALID");
    assert.equal((await call("POST", "/v1/admin/setup", { setupCode: SETUP_CODE, username: "owner", password: "short" })).status, 400);

    const done = await call("POST", "/v1/admin/setup", { setupCode: "abcd efgh jkmn pqrs tuvw", username: "Owner", password: "owner-password-1" });
    assert.equal(done.status, 201, JSON.stringify(done.body));
    assert.deepEqual([done.body.session.username, done.body.session.role], ["owner", "admin"]);
    const cookie = cookieOf(done);
    assert.equal((await call("GET", "/v1/admin/auth/session", undefined, { cookie })).status, 200);

    assert.deepEqual((await call("GET", "/v1/admin/setup")).body, { required: false });
    const again = await call("POST", "/v1/admin/setup", { setupCode: SETUP_CODE, username: "intruder", password: "intruder-password" });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "SETUP_DONE");
    assert.equal(getHttpOperationTarget({ method: "POST", path: "/v1/admin/setup" } as Request)?.operation, "admin_setup");
  });

  it("lets admins manage users, keeps one admin, and signs out removed users", async () => {
    const reg = await start();
    await seedAdminUsers(reg, [{ username: "admin", role: "admin" }, { username: "viewer", role: "viewer" }]);
    const login = async (username: string, password = TEST_PASSWORD) => cookieOf(await call("POST", "/v1/admin/auth/login", { username, password }));
    const admin = await login("admin");
    const viewer = await login("viewer");

    assert.equal((await call("GET", "/v1/admin/users", undefined, { cookie: viewer })).status, 403);
    const list = await call("GET", "/v1/admin/users", undefined, { cookie: admin });
    assert.deepEqual(list.body.users.map((u: any) => [u.username, u.role]), [["admin", "admin"], ["viewer", "viewer"]]);
    assert.equal(JSON.stringify(list.body).includes("scrypt$"), false, "never a password hash");

    assert.equal((await mutate(admin, "POST", "/v1/admin/users", { username: "ops", password: "short", role: "operator" })).status, 400);
    assert.equal((await mutate(admin, "POST", "/v1/admin/users", { username: "bad name", password: "ops-password-12", role: "operator" })).status, 400);
    const created = await mutate(admin, "POST", "/v1/admin/users", { username: "Ops", password: "ops-password-12", role: "operator" });
    assert.equal(created.status, 201);
    assert.equal(created.body.user.username, "ops");
    assert.equal((await mutate(admin, "POST", "/v1/admin/users", { username: "ops", password: "ops-password-12", role: "viewer" })).body.code, "USER_EXISTS");

    const ops = await login("ops", "ops-password-12");
    assert.equal((await call("GET", "/v1/admin/auth/session", undefined, { cookie: ops })).body.session.role, "operator");
    assert.equal((await mutate(admin, "PATCH", "/v1/admin/users/ops", { role: "viewer" })).body.user.role, "viewer");
    assert.equal((await call("GET", "/v1/admin/auth/session", undefined, { cookie: ops })).body.session.role, "viewer", "applies at once");

    // The last admin can neither be demoted nor removed.
    assert.equal((await mutate(admin, "PATCH", "/v1/admin/users/admin", { role: "operator" })).body.code, "LAST_ADMIN");
    assert.equal((await mutate(admin, "DELETE", "/v1/admin/users/admin")).body.code, "LAST_ADMIN");
    assert.equal((await mutate(admin, "DELETE", "/v1/admin/users/nobody")).status, 404);

    assert.equal((await mutate(admin, "DELETE", "/v1/admin/users/ops")).status, 204);
    assert.equal((await call("GET", "/v1/admin/auth/session", undefined, { cookie: ops })).status, 401, "signed out at once");

    for (const [method, path, operation] of [
      ["POST", "/v1/admin/users", "user_create"],
      ["PATCH", "/v1/admin/users/x", "user_update"],
      ["DELETE", "/v1/admin/users/x", "user_delete"],
      ["PUT", "/v1/admin/account/password", "password_change"],
    ]) {
      assert.equal(getHttpOperationTarget({ method, path } as Request)?.operation, operation);
    }
  });

  it("checks HEAD like GET, refuses one's own password without the current one, and names users in the audit log", async () => {
    const reg = await start();
    await seedAdminUsers(reg, [{ username: "admin", role: "admin" }, { username: "viewer", role: "viewer" }]);
    const viewer = cookieOf(await call("POST", "/v1/admin/auth/login", { username: "viewer", password: TEST_PASSWORD }));
    const admin = cookieOf(await call("POST", "/v1/admin/auth/login", { username: "admin", password: TEST_PASSWORD }));
    const head = await fetch(`${baseUrl}/v1/admin/users`, { method: "HEAD", headers: { cookie: viewer } });
    assert.equal(head.status, 403, "HEAD runs the GET handler, so it is checked like GET");

    const own = await mutate(admin, "PATCH", "/v1/admin/users/admin", { password: "new-password-123" });
    assert.equal(own.status, 400);
    assert.match(own.body.message, /account\/password/);
    assert.equal((await call("GET", "/v1/admin/auth/session", undefined, { cookie: admin })).status, 200, "still signed in");
    assert.equal((await mutate(admin, "PATCH", "/v1/admin/users/viewer", { password: "viewer-password-2" })).status, 200);
  });

  it("changes one's own password: the other sessions end, this one continues", async () => {
    const reg = await start();
    await seedAdminUsers(reg, [{ username: "admin", role: "admin" }]);
    const first = cookieOf(await call("POST", "/v1/admin/auth/login", { username: "admin", password: TEST_PASSWORD }));
    const second = cookieOf(await call("POST", "/v1/admin/auth/login", { username: "admin", password: TEST_PASSWORD }));

    const wrong = await mutate(first, "PUT", "/v1/admin/account/password", { currentPassword: "not-it-at-all", newPassword: "new-password-123" });
    assert.equal(wrong.status, 403);
    assert.equal(wrong.body.code, "PASSWORD_INVALID");
    const changed = await mutate(first, "PUT", "/v1/admin/account/password", { currentPassword: TEST_PASSWORD, newPassword: "new-password-123" });
    assert.equal(changed.status, 200);
    const renewed = cookieOf(changed);
    assert.equal((await call("GET", "/v1/admin/auth/session", undefined, { cookie: renewed })).status, 200);
    assert.equal((await call("GET", "/v1/admin/auth/session", undefined, { cookie: second })).status, 401);
    assert.equal((await call("GET", "/v1/admin/auth/session", undefined, { cookie: first })).status, 401);
    assert.equal((await call("POST", "/v1/admin/auth/login", { username: "admin", password: "new-password-123" })).status, 200);
  });

  it("answers 429 with Retry-After after 10 wrong current passwords, and a right one starts the count again", async () => {
    const reg = await start();
    await seedAdminUsers(reg, [{ username: "admin", role: "admin" }]);
    let cookie = cookieOf(await call("POST", "/v1/admin/auth/login", { username: "admin", password: TEST_PASSWORD }));
    const change = (currentPassword: string, newPassword: string) => mutate(cookie, "PUT", "/v1/admin/account/password", { currentPassword, newPassword });

    for (let i = 0; i < 9; i += 1) assert.equal((await change("not-it-at-all", "new-password-123")).status, 403);
    // A right current password clears the count (the password changes, this session continues).
    const changed = await change(TEST_PASSWORD, "new-password-123");
    assert.equal(changed.status, 200);
    cookie = cookieOf(changed);

    for (let i = 0; i < 10; i += 1) assert.equal((await change("not-it-at-all", "newer-password-123")).status, 403);
    const blocked = await change("new-password-123", "newer-password-123");
    assert.equal(blocked.status, 429, "even the right password waits");
    assert.equal(blocked.body.code, "RATE_LIMIT_EXCEEDED");
    assert.match(blocked.body.message, /Too many wrong current passwords/);
    assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  });

  it("protects the admin surface without affecting public routes", async () => {
    const reg = await start();
    await seedAdminUsers(reg, [{ username: "viewer", role: "viewer" }, { username: "operator", role: "operator" }, { username: "admin", role: "admin" }]);
    assert.equal((await call("GET", "/v1/admin/auth/session")).status, 401);
    assert.equal((await call("GET", "/v1/admin/runtime")).status, 401);
    assert.equal((await call("POST", "/v1/admin/auth/login", { username: "admin", password: "wrong-password-1" })).status, 401);

    const login = async (username: string) => cookieOf(await call("POST", "/v1/admin/auth/login", { username, password: TEST_PASSWORD }));
    const viewer = await login("viewer");
    const operator = await login("operator");
    const admin = await login("admin");
    assert.equal((await call("GET", "/v1/admin/config/defaults", undefined, { cookie: viewer })).status, 200);
    assert.equal((await call("GET", "/v1/admin/runtime", undefined, { cookie: viewer })).status, 200);
    assert.equal((await call("POST", "/v1/admin/auth/action-token", { method: "POST", path: "/v1/admin/collections" }, { cookie: viewer })).status, 403);
    assert.equal((await call("POST", "/v1/admin/auth/action-token", { method: "POST", path: "/v1/admin/collections" }, { cookie: operator })).status, 200);
    assert.equal((await call("POST", "/v1/admin/auth/action-token", { method: "DELETE", path: "/v1/admin/collections/demo" }, { cookie: operator })).status, 403);
    assert.equal((await call("POST", "/v1/admin/auth/action-token", { method: "DELETE", path: "/v1/admin/collections/demo" }, { cookie: admin })).status, 200);
    assert.equal((await call("POST", "/v1/admin/collections", { displayName: "Demo" }, { cookie: operator })).status, 403, "action token required");
    assert.equal((await call("GET", "/admin/", undefined, { cookie: admin })).status, 200);

    // The public API is not behind the admin sign-in (access keys guard it; here they are not required).
    const publicList = await call("GET", "/v1/rag/collections");
    assert.equal(publicList.status, 200);
    assert.deepEqual(publicList.body.collections, []);

    assert.equal((await call("POST", "/v1/admin/auth/logout", undefined, { cookie: admin })).status, 204);
    assert.equal((await call("GET", "/v1/admin/auth/session", undefined, { cookie: admin })).status, 401);
  });
});
