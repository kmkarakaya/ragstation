import type { DistanceMetric } from "../config.js";
import { isEmbeddingProvider, type EmbeddingProvider } from "../embeddings/models.js";
import { INDEX_FORMAT_VERSION } from "../ingestion/chunking.js";
import { LEGACY_VECTOR_STORE_ID } from "../vectorstores/settings.js";
import type { CollectionIndexReason, CollectionIndexSnapshot, CollectionIndexState, RagCollection } from "./types.js";

const INDEX_SNAPSHOT_FIELDS = [
  "distanceMetric",
  "chunkSize",
  "chunkOverlap",
  "embeddingProvider",
  "embeddingModel",
  "embeddingServiceId",
  "sourceFolder",
  "vectorStoreId",
] as const satisfies Array<keyof CollectionIndexSnapshot>;

/** The store a collection's next re-index builds in (a missing value is the store every collection used before). */
export function desiredVectorStoreId(collection: Pick<RagCollection, "vectorStoreId">): string {
  return collection.vectorStoreId || LEGACY_VECTOR_STORE_ID;
}

/** The store the collection's active index is in; null while there is no active index. */
export function activeVectorStoreId(collection: Pick<RagCollection, "activeVectorStoreId" | "activePhysicalCollection">): string | null {
  if (!collection.activePhysicalCollection) return null;
  return collection.activeVectorStoreId || LEGACY_VECTOR_STORE_ID;
}

/** Vector length of the active index, when its snapshot recorded one. */
export function activeEmbeddingDimensions(collection: Pick<RagCollection, "indexState">): number | null {
  const dimensions = collection.indexState?.activeSnapshot?.embeddingDimensions;
  return typeof dimensions === "number" && dimensions > 0 ? dimensions : null;
}

/** A snapshot field as compared: a snapshot without a store is in Chroma. */
function snapshotValue(snapshot: CollectionIndexSnapshot, field: (typeof INDEX_SNAPSHOT_FIELDS)[number]): unknown {
  return field === "vectorStoreId" ? snapshot.vectorStoreId || LEGACY_VECTOR_STORE_ID : (snapshot[field] ?? null);
}

/**
 * One value per embedding connection: builtin has no service; an openai-compatible collection names its service
 * (one added in the admin panel). A missing id stays null.
 */
export function normalizeEmbeddingServiceId(provider: EmbeddingProvider, serviceId: string | null | undefined): string | null {
  if (provider !== "openai-compatible") return null;
  return serviceId || null;
}

export function buildCollectionIndexSnapshot(collection: Pick<
  RagCollection,
  "distanceMetric" | "chunkSize" | "chunkOverlap" | "embeddingProvider" | "embeddingModel"
> & { embeddingServiceId?: string | null; sourceFolder?: string | null; vectorStoreId?: string | null }): CollectionIndexSnapshot {
  return {
    distanceMetric: collection.distanceMetric,
    chunkSize: collection.chunkSize,
    chunkOverlap: collection.chunkOverlap,
    embeddingProvider: collection.embeddingProvider,
    embeddingModel: collection.embeddingModel,
    embeddingServiceId: normalizeEmbeddingServiceId(collection.embeddingProvider, collection.embeddingServiceId),
    sourceFolder: collection.sourceFolder ?? null,
    vectorStoreId: collection.vectorStoreId || LEGACY_VECTOR_STORE_ID,
  };
}

export function parseCollectionIndexSnapshot(input: unknown): CollectionIndexSnapshot | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const value = input as Partial<Record<keyof CollectionIndexSnapshot, unknown>>;

  // A snapshot from before collections stopped reading server folders also carries sourcePath; it is ignored.
  if (
    !isDistanceMetric(value.distanceMetric)
    || typeof value.chunkSize !== "number"
    || typeof value.chunkOverlap !== "number"
    || !isEmbeddingProvider(value.embeddingProvider)
    || typeof value.embeddingModel !== "string"
  ) {
    return null;
  }

  return {
    distanceMetric: value.distanceMetric,
    chunkSize: value.chunkSize,
    chunkOverlap: value.chunkOverlap,
    embeddingProvider: value.embeddingProvider,
    embeddingModel: value.embeddingModel,
    // A snapshot without a service id names none (old indexes of the removed "server" service): such a collection
    // shows re-index required once its embedding service is chosen.
    embeddingServiceId: normalizeEmbeddingServiceId(
      value.embeddingProvider,
      typeof value.embeddingServiceId === "string" && value.embeddingServiceId ? value.embeddingServiceId : null,
    ),
    // Snapshots from before folder collections have none: uploaded documents.
    sourceFolder: typeof value.sourceFolder === "string" && value.sourceFolder ? value.sourceFolder : null,
    // Indexes built before stores were selectable are in Chroma.
    vectorStoreId: typeof value.vectorStoreId === "string" && value.vectorStoreId ? value.vectorStoreId : LEGACY_VECTOR_STORE_ID,
    ...(typeof value.embeddingDimensions === "number" && value.embeddingDimensions > 0
      ? { embeddingDimensions: value.embeddingDimensions }
      : {}),
    // Only indexes built since incremental re-index carry it (older ones are rebuilt fully once).
    ...(typeof value.formatVersion === "number" ? { formatVersion: value.formatVersion } : {}),
    ...(typeof value.formatFingerprint === "string" ? { formatFingerprint: value.formatFingerprint } : {}),
    ...(typeof value.embeddingEndpoint === "string" || value.embeddingEndpoint === null
      ? { embeddingEndpoint: value.embeddingEndpoint as string | null }
      : {}),
  };
}

export function buildCollectionIndexState(
  collection: Pick<
    RagCollection,
    "distanceMetric" | "chunkSize" | "chunkOverlap" | "embeddingProvider" | "embeddingModel" | "activePhysicalCollection"
  > & { documentsChanged?: boolean; embeddingServiceId?: string | null; sourceFolder?: string | null; vectorStoreId?: string | null },
  activeSnapshot: CollectionIndexSnapshot | null,
  currentFormatVersion: number = INDEX_FORMAT_VERSION,
): CollectionIndexState {
  const desiredSnapshot = buildCollectionIndexSnapshot(collection);
  const documentsChanged = collection.documentsChanged === true;
  const state = (
    status: CollectionIndexState["status"],
    reasons: CollectionIndexReason[],
    changedFields: CollectionIndexState["changedFields"],
    note: string,
  ): CollectionIndexState => ({
    status,
    reindexRequired: status !== "synced",
    activeSnapshot,
    desiredSnapshot,
    changedFields,
    documentsChanged,
    reasons,
    note,
  });

  if (!collection.activePhysicalCollection) {
    return state("no_active_index", ["no_active_index"], [...INDEX_SNAPSHOT_FIELDS],
      "Not indexed yet. Add documents, then re-index to make the collection searchable.");
  }
  if (!activeSnapshot) {
    return state("reindex_required", ["settings_changed"], [...INDEX_SNAPSHOT_FIELDS],
      "The settings of the current index are not known. Re-index to apply the saved settings.");
  }

  // Every reason is listed; the note explains the first one.
  // An absent value (a snapshot from before folder collections) counts as null (uploaded documents).
  const changedFields = INDEX_SNAPSHOT_FIELDS.filter(
    (field) => snapshotValue(activeSnapshot, field) !== snapshotValue(desiredSnapshot, field),
  );
  const reasons: CollectionIndexReason[] = [];
  if (changedFields.length > 0) reasons.push("settings_changed");
  if (documentsChanged) reasons.push("documents_changed");
  // Built by a version that read or split documents less well. Every index since 0.1.0 records its format version;
  // one without it is left alone here (its next re-index is a full rebuild anyway).
  if (typeof activeSnapshot.formatVersion === "number" && activeSnapshot.formatVersion < currentFormatVersion) {
    reasons.push("reading_improved");
  }

  if (reasons.length === 0) {
    return state("synced", [], [], "The index matches the saved settings.");
  }
  return state("reindex_required", reasons, changedFields, REASON_NOTES[reasons[0]]);
}

const REASON_NOTES: Record<CollectionIndexReason, string> = {
  no_active_index: "Not indexed yet. Add documents, then re-index to make the collection searchable.",
  settings_changed:
    "Some saved settings differ from the ones the current index was built with. Re-index to apply them; until then searches use the current index.",
  documents_changed: "Documents changed since the last index. Re-index to search the current documents.",
  reading_improved:
    "An improved way of reading documents is available. Re-index to use it; until then searches use the current index.",
};

export function isCollectionIndexState(value: unknown): value is CollectionIndexState {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
    && typeof (value as CollectionIndexState).status === "string"
    && typeof (value as CollectionIndexState).reindexRequired === "boolean";
}

function isDistanceMetric(value: unknown): value is DistanceMetric {
  return value === "l2" || value === "cosine" || value === "ip";
}
