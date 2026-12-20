import type { VectorStoreAdapter } from "./types.js";

/**
 * The adapter of a server that is switching vector databases (RAG_VECTOR_STORE_PREVIOUS is set): one database is
 * written, the other is only read until every collection is rebuilt.
 *
 * - Everything that creates goes to `current`: a new physical collection is always built there, and the adapter's
 *   `type` is the current one's, so the snapshot of every new index names it.
 * - Everything that names an existing physical collection (readability, searches, chunk reads, the index reader of
 *   an incremental re-index, a file's chunks removed, a retired index dropped) goes to the database that holds it.
 *
 * Which names the previous database holds is known when the server starts (`previousNames`, from the registry's
 * `physical_collections.vector_store`) and never grows while it runs, because nothing is ever created there: the
 * set is fixed for the process. A name outside it is the current database's, as without a switch.
 *
 * `unknownNames` are versions recorded before the registry stored their database that were not a collection's active
 * index then (retired, failed or unfinished builds, possibly from before an earlier RAG_VECTOR_STORE change). Nothing
 * reads them; dropping one drops it in both databases, since every adapter's drop of a missing collection is a no-op.
 */
export type SwitchingVectorStoreAdapter = VectorStoreAdapter & {
  readonly current: VectorStoreAdapter;
  readonly previous: VectorStoreAdapter;
  /** Whether this physical collection lives in the previous database. */
  holdsPrevious(name: string): boolean;
};

export function createSwitchingVectorStoreAdapter(input: {
  current: VectorStoreAdapter;
  previous: VectorStoreAdapter;
  previousNames: Iterable<string>;
  unknownNames?: Iterable<string>;
}): SwitchingVectorStoreAdapter {
  const { current, previous } = input;
  const previousNames = new Set(input.previousNames);
  const unknownNames = new Set(input.unknownNames ?? []);
  const holdsPrevious = (name: string) => previousNames.has(name);
  const storeOf = (name: string) => (holdsPrevious(name) ? previous : current);

  return {
    type: current.type,
    current,
    previous,
    holdsPrevious,
    createCollection: (createInput) => current.createCollection(createInput),
    assertReadable: (readableInput) => storeOf(readableInput.name).assertReadable(readableInput),
    async deleteCollection(deleteInput) {
      if (!unknownNames.has(deleteInput.name) || holdsPrevious(deleteInput.name)) {
        return storeOf(deleteInput.name).deleteCollection(deleteInput);
      }
      // Both are tried even if one fails; the first failure is reported, so the cleanup retries it later.
      await settleBoth([current.deleteCollection(deleteInput), previous.deleteCollection(deleteInput)]);
    },
    heartbeat: (heartbeatInput) => current.heartbeat(heartbeatInput),
    distancesByIds: (distancesInput) => storeOf(distancesInput.collectionName).distancesByIds(distancesInput),
    chunksByIndexes: (chunksInput) => storeOf(chunksInput.collectionName).chunksByIndexes(chunksInput),
    sourcePathFilter: (filterInput) => storeOf(filterInput.collectionName).sourcePathFilter(filterInput),
    distinctSourcePaths: (pathsInput) => storeOf(pathsInput.collectionName).distinctSourcePaths(pathsInput),
    deleteSourceChunks: (deleteInput) => storeOf(deleteInput.collectionName).deleteSourceChunks(deleteInput),
    openIndexReader: (collectionName) => storeOf(collectionName).openIndexReader(collectionName),
    vectorStore: (collectionName, embeddings) => storeOf(collectionName).vectorStore(collectionName, embeddings),
    async close() {
      // Both are closed even if one fails; the first failure is reported.
      await settleBoth([current.close?.(), previous.close?.()]);
    },
  };
}

async function settleBoth(work: Array<Promise<unknown> | undefined>): Promise<void> {
  const results = await Promise.allSettled(work);
  const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failed) throw failed.reason;
}

/** The previous database's adapter of a switching adapter, or null for any other adapter. */
export function previousAdapterOf(adapter: VectorStoreAdapter | undefined): VectorStoreAdapter | null {
  return adapter && isSwitchingAdapter(adapter) ? adapter.previous : null;
}

/**
 * The database an existing index is read from: the previous one when a switching adapter holds it there, else the
 * adapter's own. Undefined without a name.
 */
export function activeIndexVectorStoreOf(adapter: VectorStoreAdapter, name: string | null | undefined): string | undefined {
  if (!name) return undefined;
  return isSwitchingAdapter(adapter) && adapter.holdsPrevious(name) ? adapter.previous.type : adapter.type;
}

function isSwitchingAdapter(adapter: VectorStoreAdapter): adapter is SwitchingVectorStoreAdapter {
  return typeof (adapter as Partial<SwitchingVectorStoreAdapter>).holdsPrevious === "function"
    && (adapter as Partial<SwitchingVectorStoreAdapter>).previous !== undefined;
}

/**
 * The adapter a process uses: `current` alone, or, while a switch is under way (`previous` given), the switching
 * adapter over both, with the index versions the registry records in the previous database.
 */
export async function withPreviousVectorStore(input: {
  current: VectorStoreAdapter;
  previous: VectorStoreAdapter | null;
  registry: {
    listPhysicalCollectionNamesInStore?(vectorStore: string): Promise<string[]>;
    listPhysicalCollectionNamesOfUnknownStore?(): Promise<string[]>;
  };
}): Promise<VectorStoreAdapter> {
  if (!input.previous) return input.current;
  const previousNames = await input.registry.listPhysicalCollectionNamesInStore?.(input.previous.type) ?? [];
  const unknownNames = await input.registry.listPhysicalCollectionNamesOfUnknownStore?.() ?? [];
  return createSwitchingVectorStoreAdapter({ current: input.current, previous: input.previous, previousNames, unknownNames });
}
