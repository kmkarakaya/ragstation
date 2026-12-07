import { normalizeModelId, type FetchLike } from "../providers/openaiCompatible.js";

/**
 * The Ollama of RAG_OLLAMA_URL (the setup page installs it): which models it has, and how its address compares with an
 * embedding service's base URL. Free GET requests only, never an embedding or a generation (a pull is an
 * installation: src/installations/ollamaPull.ts).
 */

/** The name of the embedding service the setup page creates for this Ollama. */
export const OLLAMA_SERVICE_NAME = "Ollama";

/** Listing a local Ollama's models takes milliseconds; a page does not wait longer for one that is down. */
export const OLLAMA_LIST_TIMEOUT_MS = 5_000;

/**
 * A base URL for comparison and for requests: scheme and host in lower case, no trailing slash, and without user,
 * password, query or fragment.
 */
export function normalizeBaseUrl(url: string): string {
  const trimmed = url.trim();
  try {
    const parsed = new URL(trimmed);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

export type OllamaEndpoints = {
  /** Ollama's own address (its /api/tags lists the models). */
  rootUrl: string;
  /** Its OpenAI-compatible base URL, what an embedding service of it uses. */
  baseUrl: string;
};

/** RAG_OLLAMA_URL is accepted with and without /v1, and with trailing slashes. */
export function ollamaEndpoints(ollamaUrl: string): OllamaEndpoints {
  const rootUrl = normalizeBaseUrl(ollamaUrl).replace(/\/v1$/, "");
  return { rootUrl, baseUrl: `${rootUrl}/v1` };
}

/** The first of the services that uses this base URL (compared normalized), or null. */
export function findServiceByBaseUrl<T extends { baseUrl: string }>(services: T[], baseUrl: string): T | null {
  const wanted = normalizeBaseUrl(baseUrl);
  return services.find((service) => normalizeBaseUrl(service.baseUrl) === wanted) ?? null;
}

/** A model name for comparison: lower case, and "name" equals "name:latest" (what Ollama lists for it). */
export function ollamaModelKey(name: string): string {
  return normalizeModelId(name.trim().toLowerCase());
}

export type OllamaModelList = {
  reachable: boolean;
  /** The names as Ollama lists them, with their tags ("bge-m3:latest"). */
  models: string[];
  latencyMs: number;
  /** Why the models could not be listed. */
  error?: string;
};

function failureReason(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (error.name === "TimeoutError") return "no answer in time";
  const cause = (error as { cause?: { code?: unknown; message?: unknown } }).cause;
  const detail = typeof cause?.code === "string" ? cause.code : typeof cause?.message === "string" ? cause.message : "";
  return detail ? `${error.message}: ${detail}` : error.message;
}

function names(items: unknown, key: "name" | "id"): string[] | null {
  if (!Array.isArray(items)) return null;
  return items
    .map((item) => (item as Record<string, unknown> | null)?.[key])
    .filter((value): value is string => typeof value === "string" && value.trim() !== "");
}

/**
 * The models an Ollama has: its own GET {root}/api/tags (every model), else the OpenAI-compatible GET
 * {root}/v1/models (servers that only speak that API). Never throws: an Ollama that does not answer is
 * `reachable: false` with the reason.
 */
export async function listOllamaModels(
  ollamaUrl: string,
  options: { timeoutMs: number; fetch?: FetchLike },
): Promise<OllamaModelList> {
  const { rootUrl, baseUrl } = ollamaEndpoints(ollamaUrl);
  const fetchImpl = options.fetch ?? fetch;
  const startedAt = Date.now();
  const listings = [
    { path: "/api/tags", url: `${rootUrl}/api/tags`, read: (body: unknown) => names((body as { models?: unknown } | null)?.models, "name") },
    { path: "/v1/models", url: `${baseUrl}/models`, read: (body: unknown) => names((body as { data?: unknown } | null)?.data, "id") },
  ];
  let error = "";
  for (const listing of listings) {
    let response: Response;
    try {
      // Redirects are not followed: the address from the server's settings is the only one asked.
      response = await fetchImpl(listing.url, { redirect: "manual", signal: AbortSignal.timeout(options.timeoutMs) });
    } catch (cause) {
      // The server does not answer at all: the other listing is on the same address.
      return { reachable: false, models: [], latencyMs: Date.now() - startedAt, error: failureReason(cause) };
    }
    if (!response.ok) {
      error = `GET ${listing.path} returned HTTP ${response.status}`;
      void response.body?.cancel().catch(() => {});
      continue;
    }
    const models = await response.json().then(listing.read, () => null);
    if (models) return { reachable: true, models, latencyMs: Date.now() - startedAt };
    error = `GET ${listing.path} did not return a model list`;
  }
  return { reachable: false, models: [], latencyMs: Date.now() - startedAt, error };
}
