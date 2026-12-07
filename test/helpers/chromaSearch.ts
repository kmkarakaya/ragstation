import { ChromaVectorStore, toChromaVectorStoreError } from "../../src/vectorstores/chroma.js";
import type { ChunkMetadata, VectorStoreMatch } from "../../src/vectorstores/types.js";

/** A passage and its distance, as a fake search returns them. */
export type SearchPair = [{ metadata: Record<string, unknown>; pageContent: string }, number];

type MockTracker = { method: (...args: any[]) => any };

/**
 * Fakes the Chroma search for retrieval tests: the Chroma store's `query` answers with `search(vector, topK)`. An error
 * the fake throws goes through the adapter's error translation, as an error of the Chroma server would.
 * (The readability check still goes through `ChromaClient.prototype.getCollection`, which tests mock with a count.)
 */
export function mockChromaSearch(
  mock: MockTracker,
  search: (vector: number[], topK: number) => SearchPair[] | Promise<SearchPair[]>,
) {
  return mock.method(
    ChromaVectorStore.prototype,
    "query",
    async function (this: ChromaVectorStore, name: string, vector: number[], topK: number): Promise<VectorStoreMatch[]> {
      try {
        const pairs = await search(vector, topK);
        return pairs.map(([document, distance], index) => ({
          id: `${String(document.metadata.documentId ?? "chunk")}:${index}`,
          text: document.pageContent,
          metadata: document.metadata as ChunkMetadata,
          distance,
        }));
      } catch (error) {
        throw toChromaVectorStoreError(error, { storeId: this.id, url: this.url, index: name });
      }
    },
  );
}
