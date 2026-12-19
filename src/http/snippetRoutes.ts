import type { Request, RequestHandler, Response, Router } from "express";
import { isChatTargetReady } from "../chat.js";
import { resolveChatTarget } from "../chatServices.js";
import type { CollectionRegistry, RagCollection } from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { buildCollectionSnippets, type SnippetMode } from "../snippets/collectionSnippets.js";
import { hasAdminCapability, type AdminRole } from "./adminAuth.js";
import { isLocalAddress, settingHowTo } from "./accessKeyText.js";
import { HttpError } from "./errors.js";
import type { RequestContext } from "./requestContext.js";

/**
 * GET /v1/admin/collections/:collectionId/snippets: code that asks the collection through /v1/rag (chat widget,
 * JavaScript, curl, PowerShell, Python) and the agent-neutral setup of an AI assistant for its MCP server (the
 * server's connection details, and a prompt the user pastes into any coding assistant), filled in with the server's
 * address, the collection and, with ?accessKeyId, one of its access keys. Generated here so the admin panel and any
 * other client show the same thing.
 */

export type SnippetWarning = { code: string; message: string };

export type SnippetRouteDeps = {
  registry: CollectionRegistry;
  runtimeConfig: ResolvedConfig;
  requireVisibleCollection: (context: RequestContext, collectionId: string) => Promise<RagCollection>;
};

/** The address clients use: the configured public address, else the one this request was sent to. */
export function clientBaseUrl(req: Request, runtimeConfig: ResolvedConfig): { baseUrl: string; source: "setting" | "request" } {
  if (runtimeConfig.publicBaseUrl) return { baseUrl: runtimeConfig.publicBaseUrl, source: "setting" };
  return { baseUrl: `${req.protocol}://${req.get("host") ?? `localhost:${runtimeConfig.port}`}`, source: "request" };
}

export function registerSnippetRoutes(
  router: Router,
  deps: SnippetRouteDeps,
  options: { middleware: RequestHandler[] },
) {
  /** Whether the caller may see access keys (admins). */
  function canSeeKeys(res: Response): boolean {
    const role = (res.locals.adminSession as { role?: AdminRole } | undefined)?.role;
    return role !== undefined && hasAdminCapability(role, "manageAccessKeys");
  }

  router.get("/collections/:collectionId/snippets", ...options.middleware, async (req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      const collection = await deps.requireVisibleCollection(context, req.params.collectionId as string);
      res.setHeader("Cache-Control", "no-store");

      const requestedMode = req.query.mode;
      if (requestedMode !== undefined && requestedMode !== "query" && requestedMode !== "retrieve") {
        throw new HttpError(400, "INVALID_REQUEST_BODY", "mode must be query or retrieve.", { mode: requestedMode });
      }

      const accessKeyId = typeof req.query.accessKeyId === "string" && req.query.accessKeyId.trim()
        ? req.query.accessKeyId.trim()
        : null;
      let accessKey = null;
      if (accessKeyId) {
        if (!canSeeKeys(res)) {
          throw new HttpError(403, "FORBIDDEN", "Only admins may see access keys (manageAccessKeys).");
        }
        accessKey = await deps.registry.getAccessKey(context, accessKeyId);
        if (!accessKey || accessKey.collectionId !== collection.id) {
          throw new HttpError(404, "ACCESS_KEY_NOT_FOUND", `Access key not found for this collection: ${accessKeyId}`, { keyId: accessKeyId });
        }
      }

      // Whether /query would answer now: the same test /query uses. It decides the default, the caller may choose.
      const chatTarget = await resolveChatTarget({ registry: deps.registry, runtimeConfig: deps.runtimeConfig, context });
      const queryAvailable = isChatTargetReady(chatTarget);
      const defaultMode: SnippetMode = queryAvailable ? "query" : "retrieve";
      const mode: SnippetMode = requestedMode ?? defaultMode;
      const { baseUrl, source } = clientBaseUrl(req, deps.runtimeConfig);

      const warnings: SnippetWarning[] = [];
      if (!collection.activePhysicalCollection) {
        warnings.push({ code: "COLLECTION_NOT_INDEXED", message: "The collection has no index yet: upload documents and re-index it before the code can find anything." });
      }
      if (!queryAvailable && mode === "retrieve") {
        warnings.push({ code: "CHAT_NOT_CONFIGURED", message: "No chat LLM is chosen, so the code returns the matching passages (retrieve) instead of a written answer. Choose one in Chat services to get answers (query)." });
      }
      if (!queryAvailable && mode === "query") {
        warnings.push({ code: "CHAT_NOT_CONFIGURED", message: "No chat LLM is chosen: /query answers 503 CHAT_NOT_CONFIGURED until one is. The chat widget, the JavaScript and the PowerShell script then show the matching passages instead; curl and Python say how to use /retrieve." });
      }
      if (!accessKey) {
        warnings.push({
          code: "ACCESS_KEY_NOT_SELECTED",
          message: canSeeKeys(res)
            ? "No access key is in the code: choose one (or create one above), or replace YOUR_ACCESS_KEY by hand."
            : "Only admins can see access keys: replace YOUR_ACCESS_KEY with a key an admin gives you.",
        });
      }
      // Which apps reach the server at this address (server-wide state; what a key allows is said with each key).
      if (isLocalAddress(baseUrl)) {
        warnings.push({
          code: "BASE_URL_LOCALHOST",
          message: `The code calls ${baseUrl}: on any other computer that is the visitor's own machine, so the code works only on this computer. Give the address other computers reach this server at (e.g. https://rag.example.com). ${settingHowTo("Apps & websites", "Public address")}`,
        });
      } else if (source === "request") {
        warnings.push({
          code: "BASE_URL_FROM_REQUEST",
          message: `The code calls ${baseUrl}, the address this request used. If apps reach the server at another address (a proxy, a domain), give that address. ${settingHowTo("Apps & websites", "Public address")}`,
        });
      }

      res.json({
        baseUrl,
        baseUrlSource: source,
        collection: { id: collection.id, displayName: collection.displayName },
        mode,
        defaultMode,
        queryAvailable,
        accessKey: accessKey ? { id: accessKey.id, name: accessKey.name, allowedOrigins: accessKey.allowedOrigins } : null,
        requireAccessKey: deps.runtimeConfig.requireAccessKey,
        warnings,
        snippets: buildCollectionSnippets({
          baseUrl,
          collectionId: collection.id,
          displayName: collection.displayName,
          description: collection.description ?? null,
          mode,
          accessKey: accessKey?.key ?? null,
          allowedOrigins: accessKey?.allowedOrigins ?? null,
        }),
      });
    } catch (error) {
      next(error);
    }
  });
}
