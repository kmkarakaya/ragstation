import { Document } from "@langchain/core/documents";
import type { VectorStore } from "@langchain/core/vectorstores";
import { CollectionNotFoundError, type IndexReader, type VectorStoreAdapter } from "../../src/vectorStores/types.js";

/** What a fake `VectorStore.similaritySearchVectorWithScore` returns: fixed pairs, or built from (query, k). */
export type FakeSearchResults =
  | [Document, number][]
  | ((query: number[], k: number) => [Document, number][] | Promise<[Document, number][]>);

/**
 * A `VectorStore` whose search returns what the test says, fixed pairs or built from (query, k). Records the
 * (query, k) calls for assertions.
 */
export function fakeVectorStore(search: FakeSearchResults): VectorStore & { calls: Array<{ query: number[]; k: number }> } {
  const calls: Array<{ query: number[]; k: number }> = [];
  const store = {
    calls,
    async similaritySearchVectorWithScore(query: number[], k: number): Promise<[Document, number][]> {
      calls.push({ query, k });
      return typeof search === "function" ? await search(query, k) : search;
    },
  };
  return store as unknown as VectorStore & { calls: Array<{ query: number[]; k: number }> };
}

/** One stored chunk of the fake adapter, as `chunksByIndexes` returns it (metadata as the real adapters store it). */
export type FakeChunk = {
  chunkIndex: number;
  sourcePath: string;
  content: string;
  documentId?: string;
  /** Extra metadata (location fields, ocr, ocrConfidence): kept as it is given. */
  metadata?: Record<string, string | number | boolean | null>;
};

/**
 * The `VectorStoreAdapter` the unit tests inject: readable with `count` chunks, and a vector store whose search
 * returns `search`. Everything the retrieval code does not touch stays a harmless default. `readableCalls` counts
 * `assertReadable` calls and `vectorStoreCalls` the vector store requests, for tests that assert the readability
 * check happened (or not); `chunksByIndexesCalls` records the chunk reads the neighbouring passages and the
 * read-around tool make.
 */
export function fakeVectorStoreAdapter(spec: {
  /** The chunk count `assertReadable` reports. */
  count?: number;
  /** The search results of the vector store. */
  search?: FakeSearchResults;
  /** `assertReadable` fails with the not-found error instead (the collection is gone in Chroma). */
  missing?: boolean;
  /** The chunks `chunksByIndexes` reads from: the ones whose `chunkIndex` is asked for, in the order asked. */
  chunks?: FakeChunk[];
} = {}): VectorStoreAdapter & {
  vectorStoreCalls: Array<{ collectionName: string }>;
  readableCalls: number;
  chunksByIndexesCalls: Array<{ collectionName: string; chunkIndexes: number[] }>;
} {
  const vectorStoreCalls: Array<{ collectionName: string }> = [];
  const chunksByIndexesCalls: Array<{ collectionName: string; chunkIndexes: number[] }> = [];
  const store = fakeVectorStore(spec.search ?? []);
  const adapter: VectorStoreAdapter & {
    vectorStoreCalls: typeof vectorStoreCalls;
    readableCalls: number;
    chunksByIndexesCalls: typeof chunksByIndexesCalls;
  } = {
    type: "memory",
    vectorStoreCalls,
    chunksByIndexesCalls,
    readableCalls: 0,
    async createCollection() {},
    async assertReadable() {
      adapter.readableCalls += 1;
      if (spec.missing) throw new CollectionNotFoundError("fake-collection");
      return { count: spec.count ?? 0 };
    },
    async deleteCollection() {},
    async heartbeat() {},
    async distancesByIds() {
      return [];
    },
    async chunksByIndexes(input) {
      chunksByIndexesCalls.push({ collectionName: input.collectionName, chunkIndexes: [...input.chunkIndexes] });
      const wanted = new Set(input.chunkIndexes);
      return (spec.chunks ?? [])
        .filter((chunk) => wanted.has(chunk.chunkIndex))
        .map((chunk) => new Document({
          id: `${chunk.documentId ?? "fake"}:${chunk.chunkIndex}`,
          pageContent: chunk.content,
          metadata: {
            sourcePath: chunk.sourcePath,
            chunkIndex: chunk.chunkIndex,
            ...(chunk.documentId !== undefined ? { documentId: chunk.documentId } : {}),
            ...chunk.metadata,
          },
        }));
    },
    async deleteSourceChunks() {
      return { chunkCount: 0, documentCount: 0 };
    },
    openIndexReader(): IndexReader {
      return {
        async listChunks() {
          return [];
        },
        async getChunks() {
          return new Map();
        },
      };
    },
    vectorStore(collectionName: string) {
      vectorStoreCalls.push({ collectionName });
      return store;
    },
  };
  return adapter;
}
