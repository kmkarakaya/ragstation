import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { matchAdminRoute } from "../src/http/adminAuth.js";

/**
 * Keeps docs/openapi.yaml and the admin route table in step with the routes the code registers, so a new or
 * removed endpoint cannot drift from the contract unnoticed. Routes are read from the source (Express does not
 * expose mounted paths); the patterns below are the ways this codebase registers routes.
 */

const root = process.cwd();
const METHODS = ["get", "post", "put", "patch", "delete"] as const;

/** "/collections/:collectionId" and "/collections/{collectionId}" both become "/collections/{}". */
function normalize(routePath: string): string {
  return routePath.replace(/:[A-Za-z]+/g, "{}").replace(/\{[A-Za-z]+\}/g, "{}");
}

async function read(file: string): Promise<string> {
  return fs.readFile(path.resolve(root, file), "utf8");
}

/** `router.get("/path"` (and app.get) calls with a string literal path, prefixed with the router's mount path. */
function literalRoutes(source: string, prefix: string, receiver = "router"): string[] {
  const routes: string[] = [];
  const pattern = new RegExp(`\\b${receiver}\\.(${METHODS.join("|")})\\(\\s*"([^"]+)"`, "g");
  for (const match of source.matchAll(pattern)) {
    routes.push(`${match[1].toUpperCase()} ${normalize(prefix + match[2])}`);
  }
  return routes;
}

/**
 * `router.all("/path"` calls. They register every method, so a documented method of such a path is in the code
 * whichever method it names; the methods the endpoint answers with the protocol's 405 are not routes of the API
 * and are not listed here as routes.
 */
function anyMethodRoutes(source: string, prefix: string, receiver = "router"): string[] {
  return [...source.matchAll(new RegExp(`\\b${receiver}\\.all\\(\\s*"([^"]+)"`, "g"))]
    .map((match) => normalize(prefix + match[1]!));
}

/** The routes the code registers, and the paths it registers for every method (`router.all`). */
async function codeRoutes(): Promise<{ routes: Set<string>; anyMethods: Set<string> }> {
  const routes: string[] = [];
  const anyMethods: string[] = [];
  const adminFiles = [
    "src/http/adminRouter.ts",
    "src/http/userRoutes.ts",
    "src/http/accessKeyRoutes.ts",
    "src/http/snippetRoutes.ts",
    "src/http/settingsRoutes.ts",
    "src/http/chatRoutes.ts",
    "src/http/localModelRoutes.ts",
    "src/http/evaluationRoutes.ts",
    "src/http/rerankServiceRoutes.ts",
  ];
  for (const file of adminFiles) routes.push(...literalRoutes(await read(file), "/v1/admin"));
  routes.push(...literalRoutes(await read("src/http/ragRouter.ts"), "/v1/rag"));
  routes.push(...literalRoutes(await read("src/app.ts"), "", "app"));
  anyMethods.push(...anyMethodRoutes(await read("src/http/ragRouter.ts"), "/v1/rag"));

  // registerServiceConnectionRoutes(router, "<basePath>", ...) adds the same five routes for every kind of service.
  const serviceSources = (await Promise.all(adminFiles.map(read))).join("\n");
  const basePaths = [...serviceSources.matchAll(/registerServiceConnectionRoutes\(\s*router,\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(basePaths.sort(), ["/chat-services", "/embedding-services", "/rerank-services"], "service route registrations");
  const serviceRoutes = await read("src/http/serviceRoutes.ts");
  assert.match(serviceRoutes, /router\.get\(basePath,/);
  assert.match(serviceRoutes, /router\.post\(basePath,/);
  assert.match(serviceRoutes, /router\.post\(`\$\{basePath\}\/test`/);
  assert.match(serviceRoutes, /router\.patch\(`\$\{basePath\}\/:serviceId`/);
  assert.match(serviceRoutes, /router\.delete\(`\$\{basePath\}\/:serviceId`/);
  for (const base of basePaths) {
    const full = `/v1/admin${base}`;
    routes.push(`GET ${full}`, `POST ${full}`, `POST ${full}/test`, `PATCH ${full}/{}`, `DELETE ${full}/{}`);
  }
  return { routes: new Set(routes), anyMethods: new Set(anyMethods) };
}

async function openApiRoutes(): Promise<Set<string>> {
  const lines = (await read("docs/openapi.yaml")).split(/\r?\n/);
  const routes = new Set<string>();
  let inPaths = false;
  let current: string | null = null;
  for (const line of lines) {
    if (/^paths:\s*$/.test(line)) { inPaths = true; continue; }
    if (inPaths && /^\S/.test(line)) break;
    if (!inPaths) continue;
    const pathMatch = /^ {2}(\/[^:]*):\s*$/.exec(line);
    if (pathMatch) { current = normalize(pathMatch[1]); continue; }
    const methodMatch = /^ {4}(get|post|put|patch|delete):\s*$/.exec(line);
    if (methodMatch && current) routes.add(`${methodMatch[1].toUpperCase()} ${current}`);
  }
  return routes;
}

describe("OpenAPI and the admin route table match the routes in the code", () => {
  it("documents every route the code registers, and no route it does not", async () => {
    const { routes: code, anyMethods } = await codeRoutes();
    const documented = await openApiRoutes();
    assert.ok(code.size > 50, `expected the source scan to find the API routes, found ${code.size}`);
    const undocumented = [...code].filter((route) => !documented.has(route)).sort();
    const stale = [...documented].filter((route) => !code.has(route) && !anyMethods.has(route.split(" ")[1]!)).sort();
    assert.deepEqual(undocumented, [], "routes missing from docs/openapi.yaml");
    assert.deepEqual(stale, [], "docs/openapi.yaml paths that the code does not register");
  });

  it("gives every signed-in admin route a capability (ADMIN_ROUTE_PATTERNS), so none skips the role and CSRF checks", async () => {
    // Sign-in and first-run setup are registered before the session check and need no capability.
    const open = new Set(["/v1/admin/auth/login", "/v1/admin/auth/logout", "/v1/admin/auth/session", "/v1/admin/auth/action-token", "/v1/admin/setup"]);
    const missing = [...(await codeRoutes()).routes]
      .filter((route) => route.split(" ")[1].startsWith("/v1/admin/"))
      .filter((route) => !open.has(route.split(" ")[1]))
      .filter((route) => {
        const [method, routePath] = route.split(" ");
        return matchAdminRoute(method, routePath.replace(/\{\}/g, "x")) === null;
      })
      .sort();
    assert.deepEqual(missing, [], "admin routes without an entry in ADMIN_ROUTE_PATTERNS (src/http/adminAuth.ts)");
  });
});
