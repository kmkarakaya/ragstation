import { createHash } from "node:crypto";

export const DEFAULT_QUERY_CACHE_MAX_ENTRIES = 512;
export const DEFAULT_QUERY_CACHE_MAX_BYTES = 32 * 1024 * 1024;
export const DEFAULT_QUERY_CACHE_MAX_QUERY_BYTES = 16 * 1024;
export const DEFAULT_QUERY_CACHE_TTL_MS = 10 * 60_000;

export type QueryEmbeddingCacheOptions = {
  maxEntries?: number;
  maxBytes?: number;
  maxQueryBytes?: number;
  ttlMs?: number;
  now?: () => number;
};

/** Counters of one query-embedding cache; `size`/`bytes` are what it holds now, `hits`/`misses` since it was made. */
export type QueryEmbeddingCacheStats = {
  /** Entries held now, within the limits above. */
  size: number;
  /** Estimated bytes of the vectors held now (`bytes` counts the vectors and a little per entry, not the keys). */
  bytes: number;
  /** Searches answered from the cache since the cache was made. */
  hits: number;
  /** Searches that were not in the cache (also the ones too long to cache). */
  misses: number;
};

type CacheEntry = {
  vector: readonly number[];
  expiresAt: number;
  bytes: number;
};

function queryCacheKey(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export class QueryEmbeddingCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly maxQueryBytes: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private bytes = 0;
  private hits = 0;
  private misses = 0;

  constructor(options: QueryEmbeddingCacheOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_QUERY_CACHE_MAX_ENTRIES);
    this.maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_QUERY_CACHE_MAX_BYTES);
    this.maxQueryBytes = Math.max(1, options.maxQueryBytes ?? DEFAULT_QUERY_CACHE_MAX_QUERY_BYTES);
    this.ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_QUERY_CACHE_TTL_MS);
    this.now = options.now ?? Date.now;
  }

  /** A search's own lookup: counted as one hit or one miss, whatever the answer. */
  get(text: string): number[] | undefined {
    const vector = this.peek(text);
    if (vector === undefined) this.misses += 1;
    else this.hits += 1;
    return vector;
  }

  /**
   * The same lookup without counting it. The scheduler looks a query up again just before it dispatches the call,
   * which is the search that already counted its miss, not a second search.
   */
  peek(text: string): number[] | undefined {
    if (Buffer.byteLength(text) > this.maxQueryBytes) return undefined;
    const key = queryCacheKey(text);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.delete(key, entry);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.vector.slice();
  }

  set(text: string, vector: readonly number[]): void {
    if (vector.length === 0 || Buffer.byteLength(text) > this.maxQueryBytes) return;
    this.pruneExpired();
    const key = queryCacheKey(text);
    const existing = this.entries.get(key);
    if (existing) this.delete(key, existing);
    const bytes = 64 + vector.length * 8;
    if (bytes > this.maxBytes) return;
    this.entries.set(key, { vector: vector.slice(), expiresAt: this.now() + this.ttlMs, bytes });
    this.bytes += bytes;
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.delete(oldestKey, this.entries.get(oldestKey)!);
    }
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }

  get size(): number {
    return this.entries.size;
  }

  /** What GET /v1/admin/runtime shows. Counters are for the life of the cache, not per window. */
  stats(): QueryEmbeddingCacheStats {
    return { size: this.entries.size, bytes: this.bytes, hits: this.hits, misses: this.misses };
  }

  private pruneExpired(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (now >= entry.expiresAt) this.delete(key, entry);
    }
  }

  private delete(key: string, entry: CacheEntry): void {
    if (this.entries.delete(key)) this.bytes -= entry.bytes;
  }
}
