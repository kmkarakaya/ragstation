import { ollamaEndpoints } from "../embeddings/ollama.js";
import { OLLAMA_DOCKER_URL, OLLAMA_HOST_URL } from "../installer/protocol.js";
import { requestJson, streamJsonLines } from "./ndjson.js";

/** The Ollama of this server: whether it answers, where it runs, and pulling a model an admin chose into it. */

/** "other": a server of one's own, which RAGStation never installs or starts. */
export type OllamaWhere = "docker" | "host" | "other";

export function ollamaWhere(ollamaUrl: string | null): OllamaWhere | null {
  if (!ollamaUrl) return null;
  const { rootUrl } = ollamaEndpoints(ollamaUrl);
  if (rootUrl === ollamaEndpoints(OLLAMA_DOCKER_URL).rootUrl) return "docker";
  return rootUrl === ollamaEndpoints(OLLAMA_HOST_URL).rootUrl ? "host" : "other";
}

/** GET {root}/api/version: whether an Ollama answers there. Never throws. */
export async function ollamaAnswers(ollamaUrl: string, timeoutMs: number): Promise<boolean> {
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    const url = `${ollamaEndpoints(ollamaUrl).rootUrl}/api/version`;
    const body = await requestJson({ method: "GET", url, idleTimeoutMs: timeoutMs, signal });
    return typeof (body as { version?: unknown } | null)?.version === "string";
  } catch {
    return false;
  }
}

/** Ollama reports often while it downloads; checking a large model's digest can be silent for minutes. */
const PULL_IDLE_TIMEOUT_MS = 10 * 60_000;

export type PullProgress = { percent: number | null; doneBytes?: number; totalBytes?: number };

/**
 * POST {root}/api/pull: downloads a model into the Ollama. A model has several layers (digests), each with its own
 * completed/total: the progress is their sum. Rejects with Ollama's own message; a pull that broke off goes on where it
 * stopped the next time.
 */
export async function pullOllamaModel(
  ollamaUrl: string,
  model: string,
  options: { onProgress: (progress: PullProgress) => void; signal?: AbortSignal; idleTimeoutMs?: number },
): Promise<void> {
  const layers = new Map<string, { done: number; total: number }>();
  let percent = 0;
  const lines = streamJsonLines({
    method: "POST",
    url: `${ollamaEndpoints(ollamaUrl).rootUrl}/api/pull`,
    body: { model, stream: true },
    idleTimeoutMs: options.idleTimeoutMs ?? PULL_IDLE_TIMEOUT_MS,
    signal: options.signal,
  });
  for await (const line of lines) {
    const event = line as { status?: unknown; error?: unknown; digest?: unknown; completed?: unknown; total?: unknown };
    if (typeof event.error === "string") throw new Error(event.error);
    if (event.status === "success") return;
    if (typeof event.digest !== "string" || typeof event.total !== "number" || event.total <= 0) continue;
    // A layer's first line has no `completed` yet.
    layers.set(event.digest, { done: typeof event.completed === "number" ? event.completed : 0, total: event.total });
    const all = [...layers.values()];
    const doneBytes = all.reduce((sum, layer) => sum + Math.min(layer.done, layer.total), 0);
    const totalBytes = all.reduce((sum, layer) => sum + layer.total, 0);
    // A layer that appears later makes the total larger: the bar waits, it never goes back.
    percent = Math.max(percent, Math.floor((doneBytes / totalBytes) * 100));
    options.onProgress({ percent, doneBytes, totalBytes });
  }
  throw new Error("Ollama ended the download before it was complete.");
}
