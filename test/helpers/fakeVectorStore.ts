import type { Document } from "@langchain/core/documents";
import type { VectorStore } from "@langchain/core/vectorstores";
import { CollectionNotFoundError, type IndexReader, type VectorStoreAdapter } from "../../src/vectorStores/types.js";

/** What a fake `VectorStore.similaritySearchVectorWithScore` returns: fixed pairs, or built from (query, k). */
export type FakeSearchResults =
  | [Document, number][]
  | ((query: number[], k: number) => [Document, number][] | Promise<[Document, number][]>);

/**
 * A `VectorStore` whose search returns what the test says (the old `Chroma.prototype.similaritySearchVectorWithScore`
 * mock, now an injected dependency instead of a prototype patch). Records the (query, k) calls for assertions.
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

/**
 * The fake `VectorStoreAdapter` the unit tests inject (the old `ChromaClient.prototype` / `Chroma.prototype` mocks,
 * now a dependency): readable with `count` chunks, and a vector store whose search returns `search`. Everything the
 * retrieval code does not touch stays a harmless default. `readableCalls` counts `assertReadable` calls and
 * `vectorStoreCalls` the vector store requests, for tests that assert the readability check happened (or not).
 */
export function fakeVectorStoreAdapter(spec: {
  /** The chunk count `assertReadable` reports (the old getCollection→count mock). */
  count?: number;
  /** The search results of the vector store (the old similaritySearchVectorWithScore mock). */
  search?: FakeSearchResults;
  /** `assertReadable` fails with the not-found error instead (the collection is gone in Chroma). */
  missing?: boolean;
} = {}): VectorStoreAdapter & { vectorStoreCalls: Array<{ collectionName: string }>; readableCalls: number } {
  const vectorStoreCalls: Array<{ collectionName: string }> = [];
  const store = fakeVectorStore(spec.search ?? []);
  const adapter: VectorStoreAdapter & { vectorStoreCalls: typeof vectorStoreCalls; readableCalls: number } = {
    vectorStoreCalls,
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
    async chunksByIndexes() {
      return [];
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