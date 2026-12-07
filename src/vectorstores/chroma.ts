import { ChromaClient, type Collection, type Metadata } from "chromadb";
import { looksUnreachable, VectorStoreError } from "./errors.js";
import { withCallOptions } from "./shared.js";
import type {
  ChunkMetadata,
  CreateIndexSpec,
  VectorStore,
  VectorStoreCallOptions,
  VectorStoreChunk,
  VectorStoreLimits,
  VectorStoreListedChunk,
  VectorStoreMatch,
  VectorStorePing,
  VectorStoreStoredChunk,
} from "./types.js";

/**
 * The Chroma adapter (chromadb 3.x client, Chroma 1.x server). Chroma's distances are the contract's scale, so they
 * pass through unchanged. Its client cannot cancel a request: a timeout or an abort stops waiting for the answer.
 * Every index is read with getCollection, never getOrCreateCollection, so no call creates one implicitly.
 */

/** Host, port and TLS of a Chroma URL such as http://localhost:8000, as the client takes them. */
export function chromaClientArgs(url: string): { host: string; port: number; ssl: boolean } {
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    port: Number.parseInt(parsed.port || (parsed.protocol === "https:" ? "443" : "80"), 10),
    ssl: parsed.protocol === "https:",
  };
}

/** The create request of an index: no embedding function (RAGStation embeds itself), the metric as the hnsw space. */
export function chromaCreateCollectionRequest(spec: CreateIndexSpec) {
  return {
    name: spec.name,
    embeddingFunction: null,
    configuration: { hnsw: { space: spec.metric } },
  };
}

/**
 * True only when Chroma says the collection does not exist: its client's ChromaNotFoundError (HTTP 404), or the
 * "Collection [...] does not exist" / "collection not found" messages some Chroma versions send with a 400. Never a bare
 * "404" substring: physical collection names contain digits, so an unrelated error that echoes the name must not count.
 */
export function isChromaNotFoundError(error: unknown): boolean {
  if (error instanceof Error && error.name === "ChromaNotFoundError") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /\bcollection\b.*\b(does not exists?|not found)\b/i.test(message) || /requested resource could not be found/i.test(message);
}

/** Chroma: "Collection expecting embedding with dimension of 768, got 1024". */
function dimensionMismatchOf(message: string): { expected: number; got: number } | null {
  const match = /expecting embedding with dimension of (\d+), got (\d+)/i.exec(message);
  return match ? { expected: Number(match[1]), got: Number(match[2]) } : null;
}

/** Translates a chromadb client error into a typed VectorStoreError (see errors.ts). */
export function toChromaVectorStoreError(error: unknown, context: { storeId: string; url: string; index?: string }): VectorStoreError {
  if (error instanceof VectorStoreError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : "";
  const details = { storeId: context.storeId, ...(context.index ? { index: context.index } : {}), cause: error };
  const mismatch = dimensionMismatchOf(message);
  if (mismatch) {
    return new VectorStoreError("dimension_mismatch", message, { ...details, expectedDimensions: mismatch.expected, gotDimensions: mismatch.got });
  }
  // A proxy in front of a stopped Chroma answers 502/503/504 (the client's message is then "<status>: <text>").
  if (looksUnreachable(error) || (name === "ChromaServerError" && /^(502|503|504)\b/.test(message))) {
    return new VectorStoreError("unreachable", `Could not connect to Chroma at ${context.url}.`, details);
  }
  if (isChromaNotFoundError(error)) {
    return new VectorStoreError("not_found", context.index ? `Index "${context.index}" does not exist.` : message, details);
  }
  if (name === "ChromaUniqueError" || /already exists/i.test(message)) {
    return new VectorStoreError("already_exists", context.index ? `Index "${context.index}" already exists.` : message, details);
  }
  if (name === "ChromaAuthError" || name === "ChromaForbiddenError") return new VectorStoreError("unauthorized", message, details);
  if (["ChromaClientError", "ChromaValueError", "InvalidArgumentError", "InvalidCollectionError"].includes(name)) {
    return new VectorStoreError("invalid_request", message, details);
  }
  return new VectorStoreError("unknown", message, details);
}

/** Chroma metadata as the contract keeps it: flat primitives (Chroma's sparse vectors and lists are never written). */
function chunkMetadataOf(metadata: Metadata | null | undefined): ChunkMetadata {
  const flat: ChunkMetadata = {};
  for (const [key, value] of Object.entries(metadata ?? {})) {
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") flat[key] = value;
  }
  return flat;
}

export type ChromaVectorStoreOptions = {
  /** Chroma's address, e.g. http://localhost:8000 (RAG_CHROMA_URL). */
  url: string;
  /** Store id; defaults to the kind, "chroma". */
  id?: string;
};

export class ChromaVectorStore implements VectorStore {
  readonly kind = "chroma" as const;
  readonly id: string;
  readonly url: string;
  /** Chroma's own default max batch is far above these; they keep single requests small. */
  readonly limits: VectorStoreLimits = { maxWriteBatch: 1000, maxIdsPerGet: 1000, maxScanPage: 1000, maxTopK: 1000 };
  private readonly client: ChromaClient;

  constructor(options: ChromaVectorStoreOptions) {
    this.id = options.id ?? "chroma";
    this.url = options.url;
    this.client = new ChromaClient(chromaClientArgs(options.url));
  }

  /** Runs one client call within the call options and translates its errors. */
  private call<T>(index: string | undefined, options: VectorStoreCallOptions | undefined, run: () => Promise<T>): Promise<T> {
    return withCallOptions(this.id, options, async () => {
      try {
        return await run();
      } catch (error) {
        throw toChromaVectorStoreError(error, { storeId: this.id, url: this.url, index });
      }
    });
  }

  private collection(name: string): Promise<Collection> {
    return this.client.getCollection({ name });
  }

  async ping(options?: VectorStoreCallOptions): Promise<VectorStorePing> {
    return this.call(undefined, options, async () => {
      const startedAt = Date.now();
      await this.client.heartbeat();
      const latencyMs = Date.now() - startedAt;
      const version = await this.client.version().catch(() => undefined);
      return { latencyMs, ...(version ? { version } : {}) };
    });
  }

  async createIndex(spec: CreateIndexSpec, options?: VectorStoreCallOptions): Promise<void> {
    await this.call(spec.name, options, () => this.client.createCollection(chromaCreateCollectionRequest(spec)));
  }

  async dropIndex(name: string, options?: VectorStoreCallOptions): Promise<void> {
    try {
      await this.call(name, options, () => this.client.deleteCollection({ name }));
    } catch (error) {
      if (!(error instanceof VectorStoreError && error.kind === "not_found")) throw error;
    }
  }

  async hasIndex(name: string, options?: VectorStoreCallOptions): Promise<boolean> {
    try {
      await this.call(name, options, () => this.collection(name));
      return true;
    } catch (error) {
      if (error instanceof VectorStoreError && error.kind === "not_found") return false;
      throw error;
    }
  }

  async count(name: string, options?: VectorStoreCallOptions): Promise<number> {
    return this.call(name, options, async () => (await this.collection(name)).count());
  }

  async upsert(name: string, chunks: VectorStoreChunk[], options?: VectorStoreCallOptions): Promise<void> {
    await this.call(name, options, async () => {
      const collection = await this.collection(name);
      if (chunks.length === 0) return;
      // The client refuses vectors of different lengths itself, as a plain value error: name it for what it is.
      const odd = chunks.find((chunk) => chunk.vector.length !== chunks[0].vector.length);
      if (odd) {
        throw new VectorStoreError(
          "dimension_mismatch",
          `The vectors of one write have different lengths (${chunks[0].vector.length} and ${odd.vector.length}).`,
          { storeId: this.id, index: name, expectedDimensions: chunks[0].vector.length, gotDimensions: odd.vector.length },
        );
      }
      await collection.upsert({
        ids: chunks.map((chunk) => chunk.id),
        embeddings: chunks.map((chunk) => chunk.vector),
        // Chroma refuses an empty metadata object; null stores none.
        metadatas: chunks.map((chunk) => (Object.keys(chunk.metadata).length > 0 ? chunk.metadata : null)) as Metadata[],
        documents: chunks.map((chunk) => chunk.text),
      });
    });
  }

  async query(name: string, vector: number[], topK: number, options?: VectorStoreCallOptions): Promise<VectorStoreMatch[]> {
    return this.call(name, options, async () => {
      const collection = await this.collection(name);
      if (topK <= 0) return [];
      const result = await collection.query({
        queryEmbeddings: [vector],
        nResults: Math.min(topK, this.limits.maxTopK),
        include: ["documents", "metadatas", "distances"],
      });
      const ids = result.ids[0] ?? [];
      const matches: VectorStoreMatch[] = [];
      ids.forEach((id, index) => {
        const distance = result.distances[0]?.[index];
        if (typeof distance !== "number") return;
        matches.push({
          id,
          text: result.documents[0]?.[index] ?? "",
          metadata: chunkMetadataOf(result.metadatas[0]?.[index]),
          distance,
        });
      });
      return matches.sort((a, b) => a.distance - b.distance);
    });
  }

  async *scan(name: string, options?: VectorStoreCallOptions & { pageSize?: number }): AsyncIterable<VectorStoreListedChunk[]> {
    const pageSize = Math.max(1, Math.min(options?.pageSize ?? this.limits.maxScanPage, this.limits.maxScanPage));
    const collection = await this.call(name, options, () => this.collection(name));
    for (let offset = 0; ; offset += pageSize) {
      const page = await this.call(name, options, () => collection.get({ include: ["metadatas"], limit: pageSize, offset }));
      if (page.ids.length > 0) {
        yield page.ids.map((id, index) => ({ id, metadata: chunkMetadataOf(page.metadatas[index]) }));
      }
      if (page.ids.length < pageSize) return;
    }
  }

  async getByIds(name: string, ids: string[], options?: VectorStoreCallOptions): Promise<Map<string, VectorStoreStoredChunk>> {
    return this.call(name, options, async () => {
      const collection = await this.collection(name);
      const found = new Map<string, VectorStoreStoredChunk>();
      // Chroma refuses repeated ids in one get.
      const unique = [...new Set(ids)];
      for (let start = 0; start < unique.length; start += this.limits.maxIdsPerGet) {
        const page = await collection.get({ ids: unique.slice(start, start + this.limits.maxIdsPerGet), include: ["documents", "metadatas", "embeddings"] });
        page.ids.forEach((id, index) => {
          const text = page.documents[index];
          const vector = page.embeddings[index];
          found.set(id, {
            text: typeof text === "string" ? text : null,
            vector: vector ? Array.from(vector as ArrayLike<number>) : null,
            metadata: chunkMetadataOf(page.metadatas[index]),
          });
        });
      }
      return found;
    });
  }

  async deleteWhereEquals(
    name: string,
    field: string,
    value: string,
    options?: VectorStoreCallOptions,
  ): Promise<{ ids: string[]; metadatas: ChunkMetadata[] }> {
    return this.call(name, options, async () => {
      const collection = await this.collection(name);
      const existing = await collection.get({ where: { [field]: value }, include: ["metadatas"] });
      if (existing.ids.length === 0) return { ids: [], metadatas: [] };
      await collection.delete({ ids: existing.ids });
      return { ids: existing.ids, metadatas: existing.ids.map((_, index) => chunkMetadataOf(existing.metadatas[index])) };
    });
  }
}

export function createChromaVectorStore(options: ChromaVectorStoreOptions): ChromaVectorStore {
  return new ChromaVectorStore(options);
}
