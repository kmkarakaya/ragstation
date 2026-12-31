import { z } from "zod";
import { builtinEmbeddingModelIds, getBuiltinEmbeddingModelSpec } from "./embeddings/models.js";
import { formatServiceEmbeddingDefault, parseDefaultEmbeddingSetting } from "./embeddings/defaultEmbeddingSetting.js";
import { builtinRerankModelIds, getBuiltinRerankModelSpec } from "./reranking/models.js";
import {
  DISTANCE_METRICS,
  MAX_RETRIEVAL_K,
  MIN_CLEANUP_RETENTION_MS,
  SETTING_DEFAULTS,
  type ResolvedConfig,
  type SettingValues,
} from "./config.js";

/**
 * The server's settings, changed in the admin panel (Settings) and stored in the registry: they apply at once, with
 * no restart. Each has a default (SETTING_DEFAULTS); a stored value replaces it, null goes back to it. Only the
 * machine (port, Chroma address, folders, CPU threads) is set in .env, see src/config.ts.
 */

export type SettingKey = keyof SettingValues;

export type SettingDefinition = {
  key: SettingKey;
  group: SettingGroupId;
  label: string;
  description: string;
  type: "integer" | "number" | "boolean" | "string" | "choice";
  /** Shown after the value, e.g. "ms", "MB". */
  unit?: string;
  min?: number;
  max?: number;
  options?: readonly string[];
  /** Options that change while the server runs (models added under Retrieval models): evaluated per response. */
  dynamicOptions?: () => readonly string[];
  /** What the empty option ("") of a choice means, e.g. "No reranker". */
  emptyOptionLabel?: string;
  /** May be empty (null): the provider's default, or no limit. */
  optional?: boolean;
  schema: z.ZodTypeAny;
};

export const SETTING_GROUPS = [
  { id: "apps", title: "Apps & websites", description: "How apps and websites reach this server's collections (/v1/rag)." },
  { id: "load", title: "Load", description: "How much the server does at once and how long requests may wait." },
  { id: "uploads", title: "Uploads", description: "Documents uploaded to collections." },
  { id: "collections", title: "New collections", description: "The values a new collection starts with; each collection can change its own." },
  { id: "answers", title: "Answers", description: "Model parameters of answer generation (query). Empty: the chat service's model decides." },
  { id: "housekeeping", title: "Housekeeping", description: "How long old indexes and log entries are kept, and whether the panel looks for new versions." },
  { id: "audit", title: "Audit log", description: "What the audit log keeps about the people who use your apps. Both are personal data (GDPR / KVKK): turn them on only with a reason, and set how long log entries are kept (Housekeeping > Keep log entries)." },
] as const;

export type SettingGroupId = (typeof SETTING_GROUPS)[number]["id"];

/** A public address: empty, or http(s) without query, fragment, user or password (code samples call it). */
function isEmptyOrHttpBaseUrl(value: string): boolean {
  if (value === "") return true;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.search && !url.hash && !url.username && !url.password;
  } catch {
    return false;
  }
}

const int = (min: number, max: number) => z.number().int().min(min).max(max);

export const SETTING_DEFINITIONS: readonly SettingDefinition[] = [
  {
    key: "publicBaseUrl", group: "apps", type: "string",
    label: "Public address",
    description: "The address apps and websites reach this server at, e.g. https://rag.example.com behind a proxy. The code samples use it and pages of the server itself are recognised by it. Empty: the address of each request.",
    schema: z.string().trim().max(300).refine(isEmptyOrHttpBaseUrl, "Enter an http(s) address without a query, like https://rag.example.com, or leave it empty.")
      .transform((value) => value.replace(/\/+$/, "")),
  },
  {
    key: "requireAccessKey", group: "apps", type: "boolean",
    label: "Public API needs an access key",
    description: "On: every /v1/rag request needs a collection access key (or an admin session). Off: anyone who can reach the server reads every collection with just an x-tenant-id header. The MCP server needs a key either way.",
    schema: z.boolean(),
  },
  {
    key: "maxSearchFiles", group: "apps", type: "integer", min: 1, max: 200,
    label: "Files per search",
    description: "The most documents one search may read through its files option (retrieve, query and the MCP search tool); a folder named with a trailing slash counts every document under it.",
    schema: int(1, 200),
  },
  {
    key: "queueTimeoutMs", group: "load", type: "integer", unit: "ms", min: 1000, max: 600_000,
    label: "Longest wait in a queue",
    description: "How long a search or an answer may wait for its embedding model or chat service before 503 MODEL_BACKPRESSURE with Retry-After.",
    schema: int(1000, 600_000),
  },
  {
    key: "maxConcurrentIndexJobs", group: "load", type: "integer", min: 1, max: 32,
    label: "Index jobs at once",
    description: "More jobs wait in a queue. Jobs on the built-in model share one model and do not finish sooner.",
    schema: int(1, 32),
  },
  {
    key: "rateLimitPerMinute", group: "load", type: "integer", min: 0, max: 100_000,
    label: "Requests per minute",
    description: "Per user, collection and operation (an access key has its own limit). 0 turns the limit off.",
    schema: int(0, 100_000),
  },
  {
    key: "stepTimeoutMs", group: "load", type: "integer", unit: "ms", min: 1000, max: 3_600_000,
    label: "Step timeout",
    description: "How long each step of a search or an answer (embedding, search, generation) may take.",
    schema: int(1000, 3_600_000),
  },
  {
    key: "maxUploadFileSizeMb", group: "uploads", type: "integer", unit: "MB", min: 1, max: 1024,
    label: "Largest file",
    description: "Larger uploads are refused with 413 FILE_TOO_LARGE.",
    schema: int(1, 1024),
  },
  {
    key: "chunkSize", group: "collections", type: "integer", unit: "characters", min: 50, max: 20_000,
    label: "Chunk size",
    description: "Characters per chunk of a document (the most; a piece shorter than a fifth of it joins its neighbour, so a chunk can be somewhat longer).",
    schema: int(50, 20_000),
  },
  {
    key: "chunkOverlap", group: "collections", type: "integer", unit: "characters", min: 0, max: 19_999,
    label: "Chunk overlap",
    description: "Characters shared by neighbouring chunks; smaller than the chunk size.",
    schema: int(0, 19_999),
  },
  {
    key: "retrievalK", group: "collections", type: "integer", min: 1, max: MAX_RETRIEVAL_K,
    label: "Passages per search (k)",
    description: `How many passages a search returns, at most ${MAX_RETRIEVAL_K}.`,
    schema: int(1, MAX_RETRIEVAL_K),
  },
  {
    key: "retrievalDistanceThreshold", group: "collections", type: "number", min: 0, max: 10,
    label: "Distance threshold",
    description: "Passages farther than this are left out (smaller = stricter).",
    schema: z.number().min(0).max(10),
  },
  {
    key: "hybridSearch", group: "collections", type: "boolean",
    label: "Hybrid search",
    description: "On: a new collection that does not choose also searches by keywords (exact words, codes, names) and merges that with the vector search. Applies at once, never needs a re-index.",
    schema: z.boolean(),
  },
  {
    key: "neighbourPassages", group: "collections", type: "boolean",
    label: "Neighbouring passages",
    description: "On: a new collection that does not choose also returns, for search (Retrieve) and answers (Query), each passage found together with the passages just before and after it in the same file; Query gives these to the chat model. The passages found and their order do not change. Applies at once, never needs a re-index.",
    schema: z.boolean(),
  },
  {
    key: "distanceMetric", group: "collections", type: "choice", options: DISTANCE_METRICS,
    label: "Distance metric",
    description: "How the vector store measures distance (l2, cosine or ip); fixed for a collection's index.",
    schema: z.enum(DISTANCE_METRICS),
  },
  {
    key: "defaultEmbeddingModel", group: "collections", type: "choice",
    label: "Embedding model",
    description: "The embedding a new collection starts with when its form does not choose one: a model that runs inside the server (the built-in one and models added under Retrieval models), or an embedding service with a model on it. A creation that names its own embedding never uses the default; one that relies on a default whose model or service is gone is refused, never silently fallen back. Changing the embedding of a collection always means a re-index, the default only applies at creation.",
    dynamicOptions: () => ["", ...builtinEmbeddingModelIds()],
    emptyOptionLabel: "The built-in default",
    schema: z.string().trim().max(300),
  },
  {
    key: "defaultRerankModel", group: "collections", type: "choice",
    label: "Reranker",
    description: "The reranker a new collection starts with when its form does not choose one. Reranking is query-time only, so the default never means a re-index; a collection can switch its own off at any time.",
    dynamicOptions: () => ["", ...builtinRerankModelIds()],
    emptyOptionLabel: "No reranker",
    schema: z.string().trim().max(300),
  },
  {
    key: "temperature", group: "answers", type: "number", min: 0, max: 2, optional: true,
    label: "Temperature",
    description: "0 to 2; lower is more literal. Empty: the model's default.",
    schema: z.number().min(0).max(2).nullable(),
  },
  {
    key: "maxTokens", group: "answers", type: "integer", min: 1, max: 1_000_000, optional: true,
    label: "Longest answer",
    description: "Most tokens an answer may have. Empty: the model's default.",
    schema: int(1, 1_000_000).nullable(),
  },
  {
    key: "maxContextTokens", group: "answers", type: "integer", min: 100, max: 10_000_000, optional: true,
    label: "Most passage tokens sent",
    description: "Passages beyond this many tokens (estimated) are not sent to the model. Empty: all retrieved passages.",
    schema: int(100, 10_000_000).nullable(),
  },
  {
    key: "retiredIndexRetentionMinutes", group: "housekeeping", type: "integer", unit: "minutes", min: MIN_CLEANUP_RETENTION_MS / 60_000, max: 7 * 24 * 60,
    label: "Keep replaced indexes",
    description: "After a re-index the old index is kept this long (searches that started on it finish), then deleted.",
    schema: int(MIN_CLEANUP_RETENTION_MS / 60_000, 7 * 24 * 60),
  },
  {
    key: "logRetentionDays", group: "housekeeping", type: "integer", unit: "days", min: 1, max: 3650, optional: true,
    label: "Keep log entries",
    description: "Operational log (and audit log) entries older than this are deleted daily. Empty: kept forever.",
    schema: int(1, 3650).nullable(),
  },
  {
    key: "folderScanIntervalMinutes", group: "housekeeping", type: "integer", unit: "minutes", min: 0, max: 1440,
    label: "Folder check interval",
    description: "How often collections that read a server folder are checked for added, changed or removed files; a change starts an incremental re-index. 0 = never (re-index by hand).",
    schema: int(0, 1440),
  },
  {
    key: "checkForUpdates", group: "housekeeping", type: "boolean",
    label: "Check for new versions",
    description: "Admins see in the panel when a newer RAGStation release is available. The admin's browser asks GitHub's public releases API; the server sends nothing.",
    schema: z.boolean(),
  },
  {
    key: "auditQuestionText", group: "audit", type: "boolean",
    label: "Keep questions",
    description: "The audit log keeps the question of each query and retrieve (apps, websites and the panel's Try it tab; the first 500 characters). Shows what users ask; questions can contain personal data. Answers are never kept.",
    schema: z.boolean(),
  },
  {
    key: "auditClientDetails", group: "audit", type: "boolean",
    label: "Keep users' addresses and browsers",
    description: "The audit log keeps the IP address and user agent (the first 200 characters) of each request from apps and websites. Helps to find misuse; both are personal data. Refused requests and admin actions always keep the address.",
    schema: z.boolean(),
  },
];

const DEFINITIONS = new Map(SETTING_DEFINITIONS.map((definition) => [definition.key, definition]));

export function isSettingKey(key: string): key is SettingKey {
  return DEFINITIONS.has(key as SettingKey);
}

export class SettingsValidationError extends Error {
  /** issues name the keys (for clients); the message names the settings as the admin panel shows them. */
  constructor(public readonly issues: Array<{ key: string; message: string }>) {
    super(issues.map((issue) => `${labelOf(issue.key)}: ${issue.message}`).join("; "));
    this.name = "SettingsValidationError";
  }
}

function labelOf(key: string): string {
  return SETTING_DEFINITIONS.find((definition) => definition.key === key)?.label ?? key;
}

/** A stored setting with when and by whom it was saved. */
export type StoredSetting = { key: string; value: unknown; updatedAt: string; updatedBy: string };

export interface ServerSettingsStore {
  listServerSettings(): Promise<StoredSetting[]>;
  /** One step: every change, or none. A null value deletes the stored one (back to the default). */
  saveServerSettings(changes: Array<{ key: string; value: unknown }>, updatedBy: string): Promise<void>;
}

export function isServerSettingsStore(value: unknown): value is ServerSettingsStore {
  return Boolean(value) && typeof (value as ServerSettingsStore).listServerSettings === "function";
}

/** Validates one value; null goes back to the default. */
function parseValue(key: SettingKey, value: unknown): unknown {
  const parsed = DEFINITIONS.get(key)!.schema.safeParse(value);
  if (!parsed.success) throw new SettingsValidationError([{ key, message: parsed.error.issues[0]?.message ?? "invalid value" }]);
  return parsed.data;
}

/** The effective values: the defaults with the stored values over them. Stored values that are no longer valid are skipped (and reported). */
export function effectiveSettings(stored: StoredSetting[], onInvalid?: (key: string, reason: string) => void): SettingValues {
  const values: Record<string, unknown> = { ...SETTING_DEFAULTS };
  for (const entry of stored) {
    if (!isSettingKey(entry.key)) {
      onInvalid?.(entry.key, "unknown setting");
      continue;
    }
    try {
      values[entry.key] = parseValue(entry.key, entry.value);
    } catch (error) {
      onInvalid?.(entry.key, error instanceof Error ? error.message : String(error));
    }
  }
  if ((values.chunkOverlap as number) >= (values.chunkSize as number)) {
    onInvalid?.("chunkOverlap", "must be smaller than chunkSize; the defaults of both are used");
    values.chunkSize = SETTING_DEFAULTS.chunkSize;
    values.chunkOverlap = SETTING_DEFAULTS.chunkOverlap;
  }
  return values as SettingValues;
}

/**
 * Checks a change of settings ({ key: value | null }) against the current values: every key known, every value
 * valid, and the result consistent (chunkOverlap < chunkSize). Returns the changes to store.
 */
export function validateSettingsChange(current: SettingValues, change: Record<string, unknown>): Array<{ key: SettingKey; value: unknown }> {
  const issues: Array<{ key: string; message: string }> = [];
  const changes: Array<{ key: SettingKey; value: unknown }> = [];
  const next: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(change)) {
    if (!isSettingKey(key)) {
      issues.push({ key, message: "unknown setting" });
      continue;
    }
    if (value === null && !DEFINITIONS.get(key)!.optional) {
      // null on a required setting means "back to the default".
      changes.push({ key, value: null });
      next[key] = SETTING_DEFAULTS[key];
      continue;
    }
    try {
      const parsed = parseValue(key, value);
      changes.push({ key, value: parsed });
      next[key] = parsed;
    } catch (error) {
      if (error instanceof SettingsValidationError) issues.push(...error.issues);
      else throw error;
    }
  }
  if (issues.length === 0 && (next.chunkOverlap as number) >= (next.chunkSize as number)) {
    issues.push({ key: "chunkOverlap", message: `must be smaller than the chunk size (${next.chunkSize})` });
  }
  // The model defaults must name a target the server knows. The zod shape check cannot say so, and it must not:
  // effectiveSettings runs at startup before the catalog of added models loads, and a strict schema would drop a
  // valid stored value there. Saving is strict instead (the catalog is loaded by then) — but only for the keys
  // being changed: a model removed later must not block saving every other setting (a creation relying on the
  // default is refused instead, src/http/collectionValidation.ts). A service pair's service is checked in the
  // settings route: the lookup is async and tenant-scoped, neither of which this synchronous check has.
  if (issues.length === 0) {
    const changedKeys = new Set(changes.map((change) => change.key));
    if (changedKeys.has("defaultEmbeddingModel")) {
      const embeddingDefault = next.defaultEmbeddingModel as string;
      const parsedDefault = parseDefaultEmbeddingSetting(embeddingDefault);
      if (parsedDefault === null) {
        issues.push({ key: "defaultEmbeddingModel", message: "must be a model id or service:<service-id>:<model>" });
      } else if (parsedDefault.kind === "local" && !getBuiltinEmbeddingModelSpec(parsedDefault.model)) {
        issues.push({ key: "defaultEmbeddingModel", message: `unknown embedding model "${parsedDefault.model}"` });
      }
    }
    if (changedKeys.has("defaultRerankModel")) {
      const rerankDefault = next.defaultRerankModel as string;
      if (rerankDefault !== "" && !getBuiltinRerankModelSpec(rerankDefault)) {
        issues.push({ key: "defaultRerankModel", message: `unknown reranker model "${rerankDefault}"` });
      }
    }
  }
  if (issues.length > 0) throw new SettingsValidationError(issues);
  return changes;
}

/** Puts the values onto the shared runtime config every reader uses, so a saved setting applies at once. */
export function applySettings(runtimeConfig: ResolvedConfig, values: SettingValues): void {
  runtimeConfig.publicBaseUrl = values.publicBaseUrl;
  runtimeConfig.requireAccessKey = values.requireAccessKey;
  runtimeConfig.maxSearchFiles = values.maxSearchFiles;
  runtimeConfig.queueTimeoutMs = values.queueTimeoutMs;
  runtimeConfig.maxConcurrentIndexJobs = values.maxConcurrentIndexJobs;
  runtimeConfig.rateLimitEnabled = values.rateLimitPerMinute > 0;
  runtimeConfig.rateLimitMaxRequestsPerWindow = values.rateLimitPerMinute;
  runtimeConfig.ragTimeoutMs = values.stepTimeoutMs;
  runtimeConfig.uploadMaxFileSizeBytes = values.maxUploadFileSizeMb * 1024 * 1024;
  runtimeConfig.collectionDefaults = {
    distanceMetric: values.distanceMetric,
    chunkSize: values.chunkSize,
    chunkOverlap: values.chunkOverlap,
    retrievalK: values.retrievalK,
    retrievalDistanceThreshold: values.retrievalDistanceThreshold,
    hybridSearch: values.hybridSearch,
    neighbourPassages: values.neighbourPassages,
    defaultEmbeddingModel: values.defaultEmbeddingModel,
    defaultRerankModel: values.defaultRerankModel,
    timeoutMs: values.stepTimeoutMs,
  };
  runtimeConfig.chunkSize = values.chunkSize;
  runtimeConfig.chunkOverlap = values.chunkOverlap;
  runtimeConfig.retrievalK = values.retrievalK;
  runtimeConfig.retrievalDistanceThreshold = values.retrievalDistanceThreshold;
  runtimeConfig.chromaDistanceMetric = values.distanceMetric;
  runtimeConfig.chat = {
    temperature: values.temperature ?? undefined,
    maxTokens: values.maxTokens ?? undefined,
    maxContextTokens: values.maxContextTokens ?? undefined,
  };
  runtimeConfig.cleanupRetentionMs = values.retiredIndexRetentionMinutes * 60_000;
  runtimeConfig.logRetentionDays = values.logRetentionDays;
  runtimeConfig.folderScanIntervalMinutes = values.folderScanIntervalMinutes;
  runtimeConfig.checkForUpdates = values.checkForUpdates;
  runtimeConfig.auditQuestionText = values.auditQuestionText;
  runtimeConfig.auditClientDetails = values.auditClientDetails;
}

/** Reads the stored settings and applies them (the server and the CLI at start). */
export async function loadStoredSettings(
  store: unknown,
  runtimeConfig: ResolvedConfig,
  log: (message: string) => void = console.log,
): Promise<void> {
  if (!isServerSettingsStore(store)) return;
  const values = effectiveSettings(await store.listServerSettings(), (key, reason) => {
    log(`Setting ${key} is ignored (${reason}); its default is used. Change it in the admin panel (Settings).`);
  });
  applySettings(runtimeConfig, values);
}

/** GET /v1/admin/settings: every setting by group, with its value, default and who changed it last. */
export type SettingsDescriptionExtras = {
  /**
   * The service + model pairs of the requester's embedding services: the embedding default may name one, so they
   * are options of defaultEmbeddingModel with a human label (`<service name> · <model>`) next to the value.
   */
  embeddingServicePairs?: Array<{ serviceId: string; serviceName: string; model: string }>;
};

export function describeSettings(stored: StoredSetting[], extras: SettingsDescriptionExtras = {}) {
  const values = effectiveSettings(stored);
  const storedByKey = new Map(stored.map((entry) => [entry.key, entry]));
  return {
    groups: SETTING_GROUPS.map((group) => ({
      ...group,
      settings: SETTING_DEFINITIONS.filter((definition) => definition.group === group.id).map((definition) => {
        const saved = storedByKey.get(definition.key);
        const value = values[definition.key];
        let options = definition.options
          ? [...definition.options]
          : definition.dynamicOptions
            ? [...definition.dynamicOptions()]
            : undefined;
        let optionLabels: Record<string, string> | undefined;
        if (definition.key === "defaultEmbeddingModel" && options) {
          // Service + model pairs are options next to the in-server models; the value encodes the service id
          // (services can be renamed), the label is what the user knows. The current value is always an option,
          // even when its target is gone — the dropdown must be able to show what is saved.
          optionLabels = {};
          for (const pair of extras.embeddingServicePairs ?? []) {
            const pairValue = formatServiceEmbeddingDefault(pair.serviceId, pair.model);
            if (!options.includes(pairValue)) options.push(pairValue);
            optionLabels[pairValue] = `${pair.serviceName} · ${pair.model}`;
          }
          if (typeof value === "string" && value !== "" && !options.includes(value)) {
            // A target that is gone stays an option so the dropdown can show what is saved (its label stays the
            // value itself: whether a service is unreachable right now or really gone is not decidable here).
            options.push(value);
          }
          if (Object.keys(optionLabels).length === 0) optionLabels = undefined;
        }
        return {
          key: definition.key,
          label: definition.label,
          description: definition.description,
          type: definition.type,
          ...(definition.unit ? { unit: definition.unit } : {}),
          ...(definition.min !== undefined ? { min: definition.min } : {}),
          ...(definition.max !== undefined ? { max: definition.max } : {}),
          ...(options ? { options } : {}),
          ...(optionLabels ? { optionLabels } : {}),
          ...(definition.emptyOptionLabel ? { emptyOptionLabel: definition.emptyOptionLabel } : {}),
          optional: Boolean(definition.optional),
          value,
          default: SETTING_DEFAULTS[definition.key],
          isDefault: JSON.stringify(value) === JSON.stringify(SETTING_DEFAULTS[definition.key]),
          updatedAt: saved?.updatedAt ?? null,
          updatedBy: saved?.updatedBy ?? null,
        };
      }),
    })),
  };
}
