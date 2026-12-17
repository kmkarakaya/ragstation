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

  get(text: string): number[] | undefined {
    if (Buffer.byteLength(text) > this.maxQueryBytes) {
      this.misses += 1;
      return undefined;
    }
    const key = queryCacheKey(text);
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    if (this.now() >= entry.expiresAt) {
      this.delete(key, entry);
      this.misses += 1;
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits += 1;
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

  stats(): { size: number; bytes: number; hits: number; misses: number } {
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
