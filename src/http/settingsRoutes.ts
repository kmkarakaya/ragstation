import type { Response, Router } from "express";
import { z } from "zod";
import type { ResolvedConfig } from "../config.js";
import type { IndexJobRunner } from "../indexing/jobRunner.js";
import {
  applySettings,
  describeSettings,
  effectiveSettings,
  SettingsValidationError,
  validateSettingsChange,
  type ServerSettingsStore,
  type SettingsDescriptionExtras,
} from "../settings.js";
import type { RequestContext, ServiceConnection } from "../collections/types.js";
import { listConnectionModels } from "../embeddings/index.js";
import { serviceConnection } from "../embeddings/services.js";
import { parseDefaultEmbeddingSetting } from "../embeddings/defaultEmbeddingSetting.js";
import type { AdminSessionRecord } from "./adminAuth.js";
import { auditChange } from "../observability/auditChanges.js";
import { HttpError } from "./errors.js";

/**
 * The shape of the PUT body: `{ values: {...} }` and nothing else. The values themselves are checked by
 * `validateSettingsChange`, which answers with `{ key, message }` issues naming the settings as the panel labels
 * them; this schema only refuses a top-level field that is not `values` (a missing `values` gets the message that says
 * what to send).
 */
const settingsUpdateBodySchema = z.strictObject({ values: z.unknown().optional() });

/**
 * GET/PUT /v1/admin/settings: the server's settings (admin panel: Settings). Everyone signed in reads them, admins
 * change them (manageSettings, action token). A saved value applies at once: it is put on the shared runtime
 * config every reader uses, and waiting index jobs start when the number of jobs at once was raised.
 */
export function registerSettingsRoutes(router: Router, deps: {
  store: ServerSettingsStore | null;
  runtimeConfig: ResolvedConfig;
  jobRunner?: IndexJobRunner;
  /** The tenant's embedding services: the embedding default may name one with a model, so they are its options. */
  embeddingServices?: {
    list: (context: RequestContext) => Promise<ServiceConnection[]>;
    get: (context: RequestContext, serviceId: string) => Promise<ServiceConnection | null>;
  };
}) {
  // One save at a time: each is validated against the values the one before it saved, so two concurrent changes can
  // never add up to an invalid result (for example chunkOverlap >= chunkSize).
  let saving: Promise<unknown> = Promise.resolve();

  function requireStore(): ServerSettingsStore {
    if (!deps.store) throw new HttpError(500, "INTERNAL_ERROR", "Settings are not available.");
    return deps.store;
  }

  /**
   * The service + model pairs the embedding default may name: every model of every embedding service of the
   * tenant, from the cached GET /models checks (an unreachable service contributes no pairs).
   */
  async function settingsExtras(context: RequestContext): Promise<SettingsDescriptionExtras> {
    if (!deps.embeddingServices) return {};
    const services = await deps.embeddingServices.list(context);
    const listed = await Promise.all(services.map(async (service) => {
      try {
        const models = await listConnectionModels(deps.runtimeConfig, serviceConnection(service), service.displayName, { useCache: true });
        return { service, models: models.models };
      } catch {
        return { service, models: [] };
      }
    }));
    return {
      embeddingServicePairs: listed.flatMap(({ service, models }) =>
        models.map((model) => ({ serviceId: service.id, serviceName: service.displayName, model }))),
    };
  }

  router.get("/settings", async (_req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const context = res.locals.requestContext as RequestContext;
      res.json(describeSettings(await requireStore().listServerSettings(), await settingsExtras(context)));
    } catch (error) {
      next(error);
    }
  });

  router.put("/settings", async (req, res: Response, next) => {
    const turn = saving.then(() => saveSettings(req.body, res));
    saving = turn.catch(() => {});
    try {
      res.json(await turn);
    } catch (error) {
      next(error);
    }
  });

  async function saveSettings(requestBody: unknown, res: Response) {
    const store = requireStore();
    // The shape first, so a body that holds nothing but a field this route does not know names that field.
    const parsedBody = settingsUpdateBodySchema.safeParse(requestBody ?? {});
    if (!parsedBody.success) {
      throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid settings payload", { issues: parsedBody.error.issues });
    }
    const body = requestBody as { values?: unknown } | undefined;
    if (!body || typeof body.values !== "object" || body.values === null || Array.isArray(body.values)) {
      throw new HttpError(400, "INVALID_REQUEST_BODY", "Send { values: { <setting>: <value or null> } }.");
    }
    const current = effectiveSettings(await store.listServerSettings());
    let changes;
    try {
      changes = validateSettingsChange(current, body.values as Record<string, unknown>);
    } catch (error) {
      if (error instanceof SettingsValidationError) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", error.message, { issues: error.issues });
      }
      throw error;
    }
    // The embedding default's service pair: the service must exist for the tenant — the synchronous check in
    // validateSettingsChange cannot look it up (async and tenant-scoped), so the route does. null = reset, no check.
    const embeddingChange = changes.find((change) => change.key === "defaultEmbeddingModel");
    if (embeddingChange && embeddingChange.value !== null && deps.embeddingServices) {
      const parsedDefault = parseDefaultEmbeddingSetting(String(embeddingChange.value));
      if (parsedDefault?.kind === "service") {
        const context = res.locals.requestContext as RequestContext;
        if (!(await deps.embeddingServices.get(context, parsedDefault.serviceId))) {
          throw new HttpError(400, "INVALID_REQUEST_BODY", "Invalid settings payload", {
            issues: [{ key: "defaultEmbeddingModel", message: `unknown embedding service "${parsedDefault.serviceId}"` }],
          });
        }
      }
    }
    const session = res.locals.adminSessionRecord as AdminSessionRecord | undefined;
    await store.saveServerSettings(changes, session?.username ?? "unknown");
    const stored = await store.listServerSettings();
    applySettings(deps.runtimeConfig, effectiveSettings(stored));
    deps.jobRunner?.pump?.();
    // The audit log names the changed settings with their old and new effective value (null went back to the default).
    const after = effectiveSettings(stored);
    // Only what really changed: a value saved again, or a default "reset" to the default, is no change.
    const changedKeys = changes.map((change) => change.key)
      .filter((key) => JSON.stringify(current[key]) !== JSON.stringify(after[key]));
    res.locals.auditDetails = {
      changedSettings: changedKeys,
      // No setting holds a secret; one that ever does must be written as "changed", never with its value.
      changes: Object.fromEntries(changedKeys.map((key) => [key, auditChange(current[key], after[key])])),
    };
    return {
      ...describeSettings(stored, await settingsExtras(res.locals.requestContext as RequestContext)),
      changed: changes.map((change) => change.key),
    };
  }
}
