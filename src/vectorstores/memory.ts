import { VectorStoreError } from "./errors.js";
import { referenceDistance } from "./shared.js";
import type {
  ChunkMetadata,
  CreateIndexSpec,
  VectorDistanceMetric,
  VectorStore,
  VectorStoreChunk,
  VectorStoreListedChunk,
  VectorStoreMatch,
  VectorStoreStoredChunk,
} from "./types.js";

/**
 * An in-memory vector store: the reference implementation of the contract in types.ts (exact distances on Chroma's
 * scale) and the store the unit and acceptance tests use. Not for production: nothing is persisted.
 */
type MemoryIndex = { metric: VectorDistanceMetric; dimensions?: number; chunks: Map<string, VectorStoreChunk> };

export type MemoryVectorStore = VectorStore & {
  /** The stored indexes, for test assertions. */
  readonly indexes: Map<string, MemoryIndex>;
};

export function createMemoryVectorStore(options: { id?: string } = {}): MemoryVectorStore {
  const id = options.id ?? "memory";
  const indexes = new Map<string, MemoryIndex>();

  const indexOf = (name: string): MemoryIndex => {
    const index = indexes.get(name);
    if (!index) throw new VectorStoreError("not_found", `Index "${name}" does not exist.`, { storeId: id, index: name });
    return index;
  };
  const checkDimensions = (index: MemoryIndex, name: string, length: number) => {
    if (index.dimensions !== undefined && length !== index.dimensions) {
      throw new VectorStoreError(
        "dimension_mismatch",
        `Index "${name}" holds vectors of ${index.dimensions} dimensions, got ${length}.`,
        { storeId: id, index: name, expectedDimensions: index.dimensions, gotDimensions: length },
      );
    }
  };
  const copyMetadata = (metadata: ChunkMetadata): ChunkMetadata => ({ ...metadata });

  return {
    kind: "memory",
    id,
    limits: { maxWriteBatch: 1000, maxIdsPerGet: 1000, maxScanPage: 1000, maxTopK: 1000 },
    indexes,

    async ping() {
      return { latencyMs: 0, version: "memory" };
    },

    async createIndex(spec: CreateIndexSpec) {
      if (indexes.has(spec.name)) {
        throw new VectorStoreError("already_exists", `Index "${spec.name}" already exists.`, { storeId: id, index: spec.name });
      }
      indexes.set(spec.name, { metric: spec.metric, dimensions: spec.dimensions, chunks: new Map() });
    },

    async dropIndex(name: string) {
      indexes.delete(name);
    },

    async hasIndex(name: string) {
      return indexes.has(name);
    },

    async count(name: string) {
      return indexOf(name).chunks.size;
    },

    async upsert(name: string, chunks: VectorStoreChunk[]) {
      const index = indexOf(name);
      for (const chunk of chunks) {
        if (index.dimensions === undefined) index.dimensions = chunk.vector.length;
        checkDimensions(index, name, chunk.vector.length);
      }
      for (const chunk of chunks) {
        index.chunks.set(chunk.id, { id: chunk.id, text: chunk.text, vector: [...chunk.vector], metadata: copyMetadata(chunk.metadata) });
      }
    },

    async query(name: string, vector: number[], topK: number): Promise<VectorStoreMatch[]> {
      const index = indexOf(name);
      checkDimensions(index, name, vector.length);
      return [...index.chunks.values()]
        .map((chunk) => ({
          id: chunk.id,
          text: chunk.text,
          metadata: copyMetadata(chunk.metadata),
          distance: referenceDistance(index.metric, vector, chunk.vector),
        }))
        .sort((a, b) => a.distance - b.distance || a.id.localeCompare(b.id))
        .slice(0, Math.max(0, topK));
    },

    async *scan(name: string, scanOptions?: { pageSize?: number }): AsyncIterable<VectorStoreListedChunk[]> {
      const index = indexOf(name);
      const pageSize = Math.max(1, scanOptions?.pageSize ?? 1000);
      const all = [...index.chunks.values()];
      for (let start = 0; start < all.length; start += pageSize) {
        yield all.slice(start, start + pageSize).map((chunk) => ({ id: chunk.id, metadata: copyMetadata(chunk.metadata) }));
      }
    },

    async getByIds(name: string, ids: string[]) {
      const index = indexOf(name);
      const found = new Map<string, VectorStoreStoredChunk>();
      for (const chunkId of ids) {
        const chunk = index.chunks.get(chunkId);
        if (chunk) found.set(chunkId, { text: chunk.text, vector: [...chunk.vector], metadata: copyMetadata(chunk.metadata) });
      }
      return found;
    },

    async deleteWhereEquals(name: string, field: string, value: string) {
      const index = indexOf(name);
      const ids: string[] = [];
      const metadatas: ChunkMetadata[] = [];
      for (const [chunkId, chunk] of index.chunks) {
        if (chunk.metadata[field] === value) {
          ids.push(chunkId);
          metadatas.push(copyMetadata(chunk.metadata));
        }
      }
      for (const chunkId of ids) index.chunks.delete(chunkId);
      return { ids, metadatas };
    },
  };
}
