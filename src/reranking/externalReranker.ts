import { z } from "zod";
import { QueueTimeoutError, Semaphore } from "../http/semaphore.js";
import { isTimeoutOrAbortError, OperationAbortError, OperationTimeoutError } from "../observability/timeout.js";
import { redactSecret, type FetchLike } from "../providers/openaiCompatible.js";
import type { RerankOutcome, RerankRequest } from "./builtinReranker.js";

/**
 * Reranking through an external service instead of the in-process cross-encoder: a rerank services entry
 * (name, base URL, key) the collection's rerankServiceId points at, the model one the service hosts.
 *
 * The wire shape is the one Jina, Cohere and the OpenAI-compatible serving stacks (vLLM, infinity, TEI with
 * its compatibility layer) agree on, the roadmap's "Cohere/Jina-style rerank API":
 *
 *   POST {baseUrl}/rerank
 *   → {"model": "...", "query": "...", "documents": ["..."], "top_n": n}
 *   ← {"results": [{"index": 0, "relevance_score": 0.9}, ...]}
 *
 * The base URL is the service root the admin enters, exactly as for embedding and chat services: with Jina
 * that is https://api.jina.ai/v1 (the endpoint is then /v1/rerank), with a local server its own root.
 * No LangChain package offers this generic shape — the sunset @langchain/community's CohereRerank is the
 * Cohere SDK's own client, not an arbitrary endpoint — so the client is project-owned and lives in this
 * one file, as the architecture docs require of provider calls LangChain does not cover.
 *
 * The failure contract is the built-in reranker's: a search is never failed by its reranker. An unreachable
 * service, a refused key, a malformed answer or a slow one ends in vector order with the reason, never in a
 * 5xx of the search itself — only the client's own abort is thrown, exactly as in rerankTexts.
 */

/** A resolved connection to an external rerank service (a rerank_services row). */
export type RerankServiceConnection = {
  serviceId: string;
  baseUrl: string;
  apiKey?: string;
  /** Rerank calls in flight on this service (its operator's setting); default 1. */
  maxParallelRequests?: number;
  /** Changes whenever the URL or key changes, so nothing cached outlives a new setting. */
  version: string;
};

const rerankResponseSchema = z.object({
  results: z.array(z.object({
    index: z.number().int().min(0),
    relevance_score: z.number(),
  })),
});

/**
 * One semaphore per rerank service: at most its maxParallelRequests rerank calls in flight (what the server
 * really handles is its operator's setting; RAGStation cannot check it). Requests beyond it wait bounded by
 * queueTimeoutMs, as the chat services' generation does; a changed limit applies at once, without a restart.
 */
const serviceSemaphores = new Map<string, { semaphore: Semaphore }>();

function getServiceSemaphore(connection: RerankServiceConnection): Semaphore {
  const limit = Math.max(1, connection.maxParallelRequests ?? 1);
  let entry = serviceSemaphores.get(connection.serviceId);
  if (!entry) {
    entry = { semaphore: new Semaphore(limit) };
    serviceSemaphores.set(connection.serviceId, entry);
  } else if (entry.semaphore.limit !== limit) {
    entry.semaphore.setLimit(limit);
  }
  return entry.semaphore;
}

/** Applies a rerank service's new maxParallelRequests at once (created or edited): waiting requests start. */
export function setRerankServiceLimit(serviceId: string, limit: number): void {
  serviceSemaphores.get(serviceId)?.semaphore.setLimit(Math.max(1, limit));
}

/** Forgets a deleted rerank service's limit. */
export function forgetRerankServiceLimit(serviceId: string): void {
  serviceSemaphores.delete(serviceId);
}

/** The live state of every rerank service limit used since the server started (GET /v1/admin/runtime). */
export function rerankServiceLimitStates(): Array<{ serviceId: string; inUse: number; waiting: number; limit: number }> {
  return [...serviceSemaphores.entries()].map(([serviceId, entry]) => ({
    serviceId,
    inUse: entry.semaphore.inUse,
    waiting: entry.semaphore.waiting,
    limit: entry.semaphore.limit,
  }));
}

/** Forgets every limit (tests). */
export function clearRerankServiceLimits(): void {
  serviceSemaphores.clear();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The rerank runner of one service connection, for retrieveSources' rerankRunner: scores the request's texts
 * at the service. The request's cacheDir and threads are the built-in reranker's own knobs and are ignored.
 */
export function makeExternalRerankRunner(
  connection: RerankServiceConnection,
  options: { fetch?: FetchLike } = {},
): (request: RerankRequest) => Promise<RerankOutcome> {
  const fetchImpl = options.fetch ?? fetch;
  return async (request) => {
    const semaphore = getServiceSemaphore(connection);
    try {
      await semaphore.acquire(request.queueTimeoutMs, { abortSignal: request.signal, fairnessKey: request.fairnessKey });
      let scoring: Promise<number[]>;
      try {
        if (request.signal?.aborted) throw new OperationAbortError("Reranking aborted before it started.");
        scoring = scoreAtService(connection, request, fetchImpl);
      } catch (error) {
        semaphore.release();
        throw error;
      }
      // The slot is held until the answer arrived, also when this request stops waiting (timeout, abort):
      // the call cannot be un-sent, so the next request would otherwise start behind this one.
      scoring.then(() => semaphore.release(), () => semaphore.release());
      const scores = await scoring;
      return { applied: true as const, scores };
    } catch (error) {
      if (request.signal?.aborted) throw error instanceof Error ? error : new OperationAbortError("Reranking aborted.");
      if (error instanceof QueueTimeoutError) return { applied: false as const, reason: "busy" as const };
      if (isTimeoutOrAbortError(error)) return { applied: false as const, reason: "timeout" as const };
      return {
        applied: false as const,
        reason: "failed" as const,
        error: redactSecret(errorMessage(error), connection.apiKey),
      };
    }
  };
}

/**
 * One rerank call: POST {baseUrl}/rerank with the request in the shared shape, the answer checked and mapped
 * back to one score per input text, in input order. The timeout covers the whole call; the client's abort
 * cancels the fetch itself.
 */
async function scoreAtService(
  connection: RerankServiceConnection,
  request: RerankRequest,
  fetchImpl: FetchLike,
): Promise<number[]> {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new OperationTimeoutError(`Reranking took longer than ${request.timeoutMs} ms.`)),
    request.timeoutMs,
  );
  const onAbort = () => controller.abort(request.signal!.reason ?? new Error("Reranking aborted."));
  if (request.signal) {
    if (request.signal.aborted) onAbort();
    else request.signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const response = await fetchImpl(`${connection.baseUrl}/rerank`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(connection.apiKey ? { Authorization: `Bearer ${connection.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: request.model,
        query: request.query,
        documents: request.texts,
        top_n: request.texts.length,
      }),
      // Redirects are not followed (as in every service call): document text and the key only go to the URL
      // the admin entered; a redirect fails as an HTTP error instead.
      redirect: "manual",
      signal: controller.signal,
    });
    if (!response.ok) {
      const detail = await response.text().then((text) => text.slice(0, 300)).catch(() => "");
      throw new Error(
        response.status === 401 || response.status === 403
          ? `The rerank service rejected the API key (HTTP ${response.status}).`
          : `The rerank service answered HTTP ${response.status}.${detail ? ` ${detail}` : ""}`,
      );
    }
    const parsed = rerankResponseSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) {
      throw new Error("The rerank service's answer is not the shared shape ({results: [{index, relevance_score}]}).");
    }
    const scores: number[] = new Array(request.texts.length).fill(Number.NaN);
    for (const result of parsed.data.results) {
      if (result.index < scores.length) scores[result.index] = result.relevance_score;
    }
    if (scores.some((score) => !Number.isFinite(score))) {
      throw new Error(`The rerank service returned scores for ${parsed.data.results.length} passages, not ${request.texts.length}.`);
    }
    return scores;
  } finally {
    clearTimeout(timeout);
    request.signal?.removeEventListener("abort", onAbort);
  }
}
