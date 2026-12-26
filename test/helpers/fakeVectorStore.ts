import { Document } from "@langchain/core/documents";
import type { VectorStore } from "@langchain/core/vectorstores";
import { CollectionNotFoundError, type IndexReader, type VectorStoreAdapter } from "../../src/vectorStores/types.js";
import { buildChromaStyleFilter } from "../../src/vectorStores/chromaFilter.js";

/** What a fake `VectorStore.similaritySearchVectorWithScore` returns: fixed pairs, or built from (query, k). */
export type FakeSearchResults =
  | [Document, number][]
  | ((query: number[], k: number) => [Document, number][] | Promise<[Document, number][]>);

/**
 * A `VectorStore` whose search returns what the test says, fixed pairs or built from (query, k). Records the
 * (query, k, filter) calls for assertions; `filter` is what the retrieval code passed as the store's filter
 * argument (undefined without a file limit), so a test can check the limit went into the search and not after it.
 */
export function fakeVectorStore(
  search: FakeSearchResults,
): VectorStore & { calls: Array<{ query: number[]; k: number; filter: unknown }> } {
  const calls: Array<{ query: number[]; k: number; filter: unknown }> = [];
  const store = {
    calls,
    async similaritySearchVectorWithScore(query: number[], k: number, filter?: unknown): Promise<[Document, number][]> {
      calls.push({ query, k, filter });
      return typeof search === "function" ? await search(query, k) : search;
    },
  };
  return store as unknown as VectorStore & { calls: Array<{ query: number[]; k: number; filter: unknown }> };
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
  /** The stored `sourcePath` values the root check reads (empty = none stored); repeats are left out. */
  storedSourcePaths?: string[];
  /**
   * The vectors `openIndexReader().getChunks` answers, keyed by chunk id (`<documentId>:<chunkIndex>`); ids it
   * does not name come back without a vector (embedding null), as a store that lost them would answer.
   */
  storedVectors?: Record<string, number[]>;
  /** When set, `getChunks` fails with it instead (the read broke). */
  storedVectorsError?: unknown;
} = {}): VectorStoreAdapter & {
  vectorStoreCalls: Array<{ collectionName: string }>;
  readableCalls: number;
  chunksByIndexesCalls: Array<{ collectionName: string; chunkIndexes: number[] }>;
  /** The collections a filtered search asked this adapter for its filter. */
  searchFilterCalls: string[];
  /** The reads of stored paths the search made (`distinctSourcePaths`): one entry per call. */
  distinctSourcePathsCalls: Array<{ collectionName: string; timeoutMs?: number }>;
  /** The vector store's search calls, each with the filter it was given (`filter` is undefined without a limit). */
  searchCalls: Array<{ query: number[]; k: number; filter: unknown }>;
} {
  const vectorStoreCalls: Array<{ collectionName: string }> = [];
  const chunksByIndexesCalls: Array<{ collectionName: string; chunkIndexes: number[] }> = [];
  const searchFilterCalls: string[] = [];
  const distinctSourcePathsCalls: Array<{ collectionName: string; timeoutMs?: number }> = [];
  const store = fakeVectorStore(spec.search ?? []);
  const adapter: VectorStoreAdapter & {
    vectorStoreCalls: typeof vectorStoreCalls;
    readableCalls: number;
    chunksByIndexesCalls: typeof chunksByIndexesCalls;
    searchFilterCalls: string[];
    distinctSourcePathsCalls: typeof distinctSourcePathsCalls;
    searchCalls: typeof store.calls;
  } = {
    type: "memory",
    vectorStoreCalls,
    chunksByIndexesCalls,
    searchFilterCalls,
    distinctSourcePathsCalls,
    searchCalls: store.calls,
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
    // The same shape the Chroma and the memory adapters build, so a test that asserts the filter the search got
    // asserts what the retrieval code sends to the store, whatever database the server runs.
    async searchFilter(input) {
      searchFilterCalls.push(input.collectionName);
      return buildChromaStyleFilter(input);
    },

    async distinctSourcePaths(input) {
      distinctSourcePathsCalls.push({ collectionName: input.collectionName, timeoutMs: input.timeoutMs });
      // Every stored path the fake holds, each once: what a database answers however many chunks it has.
      return [...new Set(spec.storedSourcePaths ?? [])];
    },

    async deleteSourceChunks() {
      return { chunkCount: 0, documentCount: 0 };
    },
    openIndexReader(): IndexReader {
      return {
        async listChunks() {
          return [];
        },
        async getChunks(ids: string[]) {
          if (spec.storedVectorsError !== undefined) throw spec.storedVectorsError;
          const stored = new Map();
          for (const id of ids) {
            stored.set(id, { document: null, embedding: spec.storedVectors?.[id] ?? null });
          }
          return stored;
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
