import type { DistanceMetric } from "../config.js";
import type { CollectionIndexSnapshot, FullReindexReason, IndexJobMode, IndexJobRequestedMode } from "../collections/types.js";
import type { IndexedChunk } from "../vectorStores/types.js";
import { normalizeEmbeddingServiceId } from "../collections/indexState.js";
import type { EmbeddingProvider } from "../embeddings/models.js";
import { INDEX_FORMAT_VERSION, fingerprintWithoutOcrPart } from "../ingestion/chunking.js";
import { normalizeOcrLanguages, storedOcrLanguages } from "../ocr/settings.js";
import { normalizeJsonMapping, sameJsonMapping, type JsonMapping } from "../ingestion/jsonMapping.js";

/**
 * Incremental re-index: files whose bytes did not change (same path, same SHA-256) are not read, chunked or
 * embedded again; their chunks and vectors are copied from the active index into the new physical collection.
 * Only safe when everything that turns a file into chunks and vectors is unchanged, which decideIndexMode checks.
 */

export type IndexModeDecision = {
  mode: IndexJobMode;
  fullReason: FullReindexReason | null;
  /**
   * The OCR settings (the switch and, while it is on, its languages) differ from the active index's. An
   * incremental build then reads the files that need OCR again and copies the rest (see buildPhysicalCollection
   * `knownOcrNeeds`); absent or false = the active index was built with these very settings.
   */
  ocrChanged?: boolean;
  /**
   * The JSON/JSON Lines record mapping differs from the active index's. An incremental build then reads JSON files
   * again and copies the rest: the mapping shapes nothing another format carries.
   */
  jsonMappingChanged?: boolean;
};

/** Decides whether a job may copy unchanged files from the active index, or why it must rebuild everything. */
export function decideIndexMode(input: {
  requestedMode: IndexJobRequestedMode;
  activePhysicalCollection: string | null | undefined;
  activeSnapshot: CollectionIndexSnapshot | null | undefined;
  target: { provider: EmbeddingProvider; model: string; serviceId?: string | null };
  chunkSize: number;
  chunkOverlap: number;
  distanceMetric: DistanceMetric;
  formatVersion?: number;
  /** indexFormatFingerprint() of this build; when given, the snapshot must carry the same one. */
  formatFingerprint?: string;
  /** openai-compatible: the normalized base URL this build embeds with; when given, the snapshot must match. */
  embeddingEndpoint?: string | null;
  /** Whether this build OCRs scanned pages/images, and its languages when on. */
  ocr: boolean;
  ocrLanguages: readonly string[] | null;
  /** How JSON/JSON Lines records are read; when given, the snapshot's must match (absent there = the default). */
  jsonMapping?: JsonMapping;
  /** The vector database this build writes to; when given, the snapshot's must match (absent there = chroma). */
  vectorStore?: string;
  /**
   * The database the active index can be read from, when it is not the one this build writes to: the previous one
   * while the server switches (RAG_VECTOR_STORE_PREVIOUS). Its chunks and vectors are then copied across, so a
   * switch re-embeds only what changed.
   */
  activeIndexVectorStore?: string;
}): IndexModeDecision {
  const full = (fullReason: FullReindexReason): IndexModeDecision => ({ mode: "full", fullReason });
  if (input.requestedMode === "full") return full("requested");
  if (!input.activePhysicalCollection) return full("no_active_index");
  const snapshot = input.activeSnapshot;
  if (!snapshot) return full("snapshot_missing");
  // The active index is in another database (the server's RAG_VECTOR_STORE changed): it can be copied from only
  // while the server still reads that database (a switch with RAG_VECTOR_STORE_PREVIOUS); otherwise nothing can.
  const snapshotStore = snapshot.vectorStore ?? "chroma";
  if (input.vectorStore !== undefined && snapshotStore !== input.vectorStore && snapshotStore !== input.activeIndexVectorStore) {
    return full("vector_store_changed");
  }
  if (snapshot.formatVersion !== (input.formatVersion ?? INDEX_FORMAT_VERSION)) return full("format_version_changed");
  const snapshotOcr = snapshot.ocr === true;
  const snapshotLanguages = snapshotOcr ? normalizeStoredOcrLanguages(snapshot.ocrLanguages) : null;
  // Live settings are validated before they reach this decision and may still throw.
  const desiredLanguages = input.ocr ? normalizeOcrLanguages(input.ocrLanguages) : null;
  // OCR changes what the bytes of a file that needs OCR become. The other files are untouched by it, so the job
  // stays incremental and reads only those files again (ocrChanged; the build filters what it copies with the
  // OCR each file needs, which the index jobs keep). A stored list this version cannot read (null while OCR was
  // on) never equals a list it can, so it counts as a change too: no rebuild, the OCR files are read again.
  const ocrChanged = snapshotOcr !== input.ocr || JSON.stringify(snapshotLanguages) !== JSON.stringify(desiredLanguages);
  // A loader or splitter upgrade can turn the same file into other chunks (snapshots without a fingerprint: rebuild).
  // While OCR changed, the fingerprint is compared without its OCR part: the tesseract versions are in it only
  // because OCR was on or off when the index was built, and they shape nothing a copied file carries.
  if (input.formatFingerprint !== undefined && snapshot.formatFingerprint !== input.formatFingerprint) {
    if (!ocrChanged || fingerprintWithoutOcrPart(snapshot.formatFingerprint) !== fingerprintWithoutOcrPart(input.formatFingerprint)) {
      return full("format_version_changed");
    }
  }
  if (
    snapshot.embeddingProvider !== input.target.provider
    || snapshot.embeddingModel !== input.target.model
    || snapshot.embeddingServiceId !== normalizeEmbeddingServiceId(input.target.provider, input.target.serviceId)
  ) {
    return full("embedding_changed");
  }
  // Same service id and model, but another server behind it (an edited service):
  // the stored vectors may come from a different model build, so they are not copied.
  if (
    input.target.provider === "openai-compatible"
    && input.embeddingEndpoint !== undefined
    && (snapshot.embeddingEndpoint ?? undefined) !== (input.embeddingEndpoint ?? undefined)
  ) {
    return full("embedding_changed");
  }
  if (snapshot.chunkSize !== input.chunkSize || snapshot.chunkOverlap !== input.chunkOverlap) return full("chunk_settings_changed");
  if (snapshot.distanceMetric !== input.distanceMetric) return full("distance_metric_changed");
  // The record mapping changes what the bytes of a JSON file become. Every other format is untouched by it, so the
  // job stays incremental and reads only JSON/JSON Lines files again (the build filters what it copies by extension).
  const jsonMappingChanged = input.jsonMapping !== undefined
    && !sameJsonMapping(normalizeJsonMapping(snapshot.jsonMapping), normalizeJsonMapping(input.jsonMapping));
  return {
    mode: "incremental",
    fullReason: null,
    ...(ocrChanged ? { ocrChanged: true } : {}),
    ...(jsonMappingChanged ? { jsonMappingChanged: true } : {}),
  };
}

/**
 * The language list an index snapshot stored, or null when this version cannot read it (a version with other
 * language rules or bounds wrote it). The registry never hands out such a snapshot — parseCollectionIndexSnapshot
 * drops it, and the job then reports `snapshot_missing` — so this only guards another caller.
 */
function normalizeStoredOcrLanguages(value: readonly string[] | null | undefined): string[] | null {
  try {
    return storedOcrLanguages(value);
  } catch {
    return null;
  }
}

/** The chunks of one indexed file, grouped by loaded document (a PDF page...) in their original order. */
export type ReusableFile = {
  sourceHash: string;
  /** Loaded documents in order; each with its chunks in order. */
  documents: Array<{ documentId: string; chunks: IndexedChunk[] }>;
  chunkCount: number;
};

/** The normalized form of an embedding service's base URL kept in the snapshot (no trailing slash, lower-case host). */
export function normalizeEmbeddingEndpoint(baseUrl: string | null | undefined): string | null {
  if (!baseUrl) return null;
  const trimmed = baseUrl.trim();
  try {
    const url = new URL(trimmed);
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

/**
 * Groups an index's chunks by source file. A file is reusable only when every one of its chunks carries the same
 * sourceHash, a documentId and a numeric chunkIndex (the order to copy them in), and its chunk indexes have no gap
 * (a gap means chunks are missing from the listing); anything else is re-read. Texts and vectors are not listed;
 * the build reads them per write slice (and re-reads the file when one of them is gone).
 */
export function groupReusableFiles(chunks: readonly IndexedChunk[]): Map<string, ReusableFile> {
  const byPath = new Map<string, IndexedChunk[]>();
  for (const chunk of chunks) {
    const sourcePath = chunk.metadata.sourcePath;
    if (typeof sourcePath !== "string") continue;
    const list = byPath.get(sourcePath);
    if (list) list.push(chunk);
    else byPath.set(sourcePath, [chunk]);
  }

  const files = new Map<string, ReusableFile>();
  for (const [sourcePath, fileChunks] of byPath) {
    const sourceHash = fileChunks[0]!.metadata.sourceHash;
    const consistent = typeof sourceHash === "string" && fileChunks.every((chunk) => (
      chunk.metadata.sourceHash === sourceHash
      && typeof chunk.metadata.documentId === "string"
      && typeof chunk.metadata.chunkIndex === "number"
    ));
    if (!consistent) continue;

    const ordered = [...fileChunks].sort((left, right) => (left.metadata.chunkIndex as number) - (right.metadata.chunkIndex as number));
    // chunkIndex runs over the whole index in source order, so one file's chunks are one unbroken range.
    const first = ordered[0]!.metadata.chunkIndex as number;
    const contiguous = ordered.every((chunk, position) => chunk.metadata.chunkIndex === first + position);
    if (!contiguous) continue;
    const documents: ReusableFile["documents"] = [];
    const byDocument = new Map<string, IndexedChunk[]>();
    for (const chunk of ordered) {
      const documentId = chunk.metadata.documentId as string;
      let list = byDocument.get(documentId);
      if (!list) {
        list = [];
        byDocument.set(documentId, list);
        documents.push({ documentId, chunks: list });
      }
      list.push(chunk);
    }
    files.set(sourcePath, { sourceHash, documents, chunkCount: ordered.length });
  }
  return files;
}
