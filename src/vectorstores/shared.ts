import { createHash } from "node:crypto";
import { VectorStoreError } from "./errors.js";
import type { ChunkMetadata, VectorDistanceMetric, VectorStoreCallOptions } from "./types.js";

/**
 * Helpers every adapter uses, so the stores behave identically: id and name mapping, metadata flattening, the
 * reference distances (Chroma scale) and the time budget / abort handling of a call.
 */

/** Namespace of the deterministic chunk UUIDs (UUIDv5, RFC 4122). Never change it: stored ids depend on it. */
const CHUNK_ID_NAMESPACE = "8b1c6a52-7f0e-4c3a-9d2e-5a4b3c2d1e0f";

function uuidBytes(uuid: string): Buffer {
  return Buffer.from(uuid.replace(/-/g, ""), "hex");
}

/** Deterministic UUIDv5 for a chunk id, for databases whose point ids must be UUIDs (Qdrant, Weaviate). */
export function chunkIdToUuid(id: string): string {
  const hash = createHash("sha1").update(uuidBytes(CHUNK_ID_NAMESPACE)).update(id, "utf8").digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50; // version 5
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function shortHash(value: string, length = 10): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, length);
}

/**
 * A database-safe name for a physical collection name, deterministic and collision-resistant:
 * - "snake": lower case `[a-z0-9_]`, starting with a letter (PostgreSQL tables, Milvus collections, LanceDB tables);
 * - "pascal": `^[A-Z][A-Za-z0-9_]*$` (Weaviate classes).
 * Names longer than `maxLength` keep a readable prefix plus a hash of the full name.
 */
export function nativeIndexName(name: string, style: "snake" | "pascal", maxLength: number): string {
  let base = name.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
  if (!/^[a-z]/.test(base)) base = `r_${base}`;
  if (style === "pascal") base = base.charAt(0).toUpperCase() + base.slice(1);
  // Unchanged names that fit are kept as they are; anything rewritten (e.g. `-` → `_`, which could make two names
  // equal) or truncated gets a hash of the full original name.
  if (base === name && base.length <= maxLength) return base;
  const suffix = `_${shortHash(name)}`;
  return `${base.slice(0, Math.max(1, maxLength - suffix.length))}${suffix}`;
}

/**
 * Metadata as every store keeps it: flat primitives only. The text splitter's `loc: { lines: { from, to } }` becomes
 * `locFrom` / `locTo` (what LangChain's Chroma wrapper did, so indexes built before and after look the same); other
 * objects and arrays are dropped, undefined becomes absent.
 */
export function flattenChunkMetadata(metadata: Record<string, unknown>): ChunkMetadata {
  const flat: ChunkMetadata = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (key === "loc") {
      const lines = (value as { lines?: { from?: unknown; to?: unknown } } | null)?.lines;
      if (lines && typeof lines.from === "number") flat.locFrom = lines.from;
      if (lines && typeof lines.to === "number") flat.locTo = lines.to;
      continue;
    }
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      flat[key] = value;
    }
  }
  return flat;
}

/** The distance RAGStation reports, on Chroma's scale (see types.ts): the reference the conformance suite compares with. */
export function referenceDistance(metric: VectorDistanceMetric, a: number[], b: number[]): number {
  if (a.length !== b.length) throw new Error(`Vector lengths differ: ${a.length} vs ${b.length}.`);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  let squared = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
    const diff = a[i] - b[i];
    squared += diff * diff;
  }
  if (metric === "l2") return squared;
  if (metric === "ip") return 1 - dot;
  const denominator = Math.sqrt(normA) * Math.sqrt(normB);
  return denominator === 0 ? 1 : 1 - dot / denominator;
}

/**
 * Runs `operation` within the call's time budget and abort signal. The returned promise rejects with
 * VectorStoreError("timeout" | "aborted"); `operation` receives a signal it should pass to its client so the request
 * itself is cancelled where the client supports it.
 */
export async function withCallOptions<T>(
  storeId: string,
  options: VectorStoreCallOptions | undefined,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const outer = options?.signal;
  if (outer?.aborted) throw new VectorStoreError("aborted", "The request was cancelled.", { storeId });
  let timer: NodeJS.Timeout | undefined;
  let rejectEarly: (error: VectorStoreError) => void = () => undefined;
  const early = new Promise<never>((_, reject) => { rejectEarly = reject; });
  const onAbort = () => {
    controller.abort();
    rejectEarly(new VectorStoreError("aborted", "The request was cancelled.", { storeId }));
  };
  outer?.addEventListener("abort", onAbort, { once: true });
  if (options?.timeoutMs !== undefined && options.timeoutMs > 0) {
    timer = setTimeout(() => {
      controller.abort();
      rejectEarly(new VectorStoreError("timeout", `The vector store did not answer within ${options.timeoutMs} ms.`, { storeId }));
    }, options.timeoutMs);
  }
  try {
    return await Promise.race([operation(controller.signal), early]);
  } finally {
    if (timer) clearTimeout(timer);
    outer?.removeEventListener("abort", onAbort);
  }
}
