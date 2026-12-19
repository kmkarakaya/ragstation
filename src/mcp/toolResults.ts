import type { RagCollection } from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { collectionFolder, type CollectionFile } from "../documents/collectionFiles.js";
import { auditErrorMessage, buildErrorReply } from "../http/errors.js";
import type { RequestContext } from "../http/requestContext.js";
import { publicSourcePath } from "../paths.js";
import { describeSourceLocation, type ContextPassage, type RagSource, type RetrievalResult, type SourceLocation } from "../rag.js";

/**
 * What the MCP tools give a language model: the collection search of /v1/rag in a shape made for reading, not for
 * apps. No Express and no MCP SDK here, so it is tested on its own (the SDK is used in src/mcp/server.ts only).
 * Every field is copied one by one from an allow-list: a field added to the retrieval result later does not reach an
 * outside model by itself (the six service fields /retrieve hides from access keys never do).
 */

/** Passage text one search result carries at most; lower-ranked passages beyond it are left out, never cut. */
export const MAX_RESULT_TEXT_CHARS = 20_000;

/** A collection as the list tool shows it: what it holds and whether it can be searched now. */
export type McpCollectionSummary = {
  id: string;
  displayName: string;
  description: string | null;
  status: string;
  /** True when it has an active index (a search then runs); false before its first index. */
  searchable: boolean;
  indexedFileCount: number | null;
  /** Documents were uploaded since the last index: a search does not find them yet. */
  documentsChanged: boolean;
};

/** One passage of a search result, as the search tool returns it. */
export type McpPassage = {
  /** The file, as the collection's document list names it (relative to the collection's folder). */
  file: string | null;
  /** Where it is in the file, for citing it ("page 3", "sheet Offices, rows 2-21"); absent when the format has none. */
  location?: string;
  content: string;
  /** Distance from the question (lower is closer); with neighbouring passages, the closest passage found inside. */
  distanceScore?: number;
  /** 0-1 relevance from the collection's reranker, when it has one. */
  rerankScore?: number;
  /** True when (part of) the text was read from an image by OCR, so letters may be wrong. */
  ocr?: boolean;
  ocrConfidence?: number;
  /** Only for a first passage longer than the whole budget: its text was cut. */
  truncated?: boolean;
};

export type McpSearchResult = {
  collectionId: string;
  collectionDisplayName: string;
  k: number;
  passages: McpPassage[];
  /** Lower-ranked passages left out to keep the result small (MAX_RESULT_TEXT_CHARS), only when there were any. */
  omittedPassages?: number;
  /** Only with no passages: the collection's distance limit, how many it left out, and the nearest of those. */
  distanceScoreThreshold?: number;
  thresholdLeftOut?: number;
  nearestLeftOutDistance?: number;
  /** A factual sentence when passages were left out or none were found. */
  note?: string;
};

export function collectionSummary(collection: RagCollection): McpCollectionSummary {
  return {
    id: collection.id,
    displayName: collection.displayName,
    description: collection.description ?? null,
    status: collection.status,
    searchable: Boolean(collection.activePhysicalCollection),
    indexedFileCount: collection.indexedFileCount ?? null,
    documentsChanged: collection.indexState?.documentsChanged === true,
  };
}

/** How many documents the list-documents tool returns at most; the rest are left out and counted. */
export const MAX_LISTED_DOCUMENTS = 200;

/** A file name as the model reads it, at most this long; uploads are already capped at 255 bytes, folder names are not. */
export const MAX_FILE_NAME_CHARS = 255;

/** One document of a collection, as the list-documents tool shows it: the same name the search results cite by. */
export type McpDocument = {
  /** The file as the collection's document list names it, relative to the collection's folder, one line. */
  file: string;
  sizeBytes: number;
  /** When the file system last saw the file change (ISO 8601). */
  modifiedAt: string;
  /** What RAGStation knows about the file's OCR need, from the job that read it; null when it does not know. */
  ocrNeed: CollectionFile["ocrNeed"];
};

export type McpDocumentsResult = {
  collectionId: string;
  /** How many documents the collection holds (only the files the indexer reads), beyond the bound. */
  fileCount: number;
  /** Sorted by file name, at most MAX_LISTED_DOCUMENTS. */
  documents: McpDocument[];
  /** Only when documents were left out to keep the result small (MAX_LISTED_DOCUMENTS). */
  omittedDocuments?: number;
  /** A factual sentence when documents were left out or the collection holds none. */
  note?: string;
};

/**
 * A file name as the model reads it: one line, bounded. A file name is data written by whoever uploaded the
 * document (a folder collection's names carry no rule of their own), so control characters and line separators
 * cannot break it into lines, and a name cannot grow past the upload limit.
 */
export function documentFileName(name: string): string {
  const oneLine = name.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim();
  return oneLine.length > MAX_FILE_NAME_CHARS ? `${oneLine.slice(0, MAX_FILE_NAME_CHARS - 1).trimEnd()}…` : oneLine;
}

/**
 * The documents of a collection for a model: the files the indexer reads (the handler filters `supported` out of
 * the folder listing), sorted by name, bounded to MAX_LISTED_DOCUMENTS with the total counted, as the search
 * result bounds its text. The names stay relative to the collection's folder, as the search's `file` does: never
 * an absolute path.
 */
export function documentsResultForModel(input: {
  collectionId: string;
  files: readonly CollectionFile[];
  maxDocuments?: number;
}): McpDocumentsResult {
  const all = input.files
    .map((file) => ({
      file: documentFileName(file.name),
      sizeBytes: file.sizeBytes,
      modifiedAt: file.modifiedAt,
      ocrNeed: file.ocrNeed,
    }))
    .sort((left, right) => (left.file < right.file ? -1 : left.file > right.file ? 1 : 0));
  const budget = input.maxDocuments ?? MAX_LISTED_DOCUMENTS;
  const documents = all.slice(0, budget);
  const omitted = all.length - documents.length;
  const shown: McpDocumentsResult = { collectionId: input.collectionId, fileCount: all.length, documents };
  if (omitted > 0) {
    shown.omittedDocuments = omitted;
    shown.note = `${omitted} more document${omitted === 1 ? " was" : "s were"} left out to keep the result small; the list is sorted by file name.`;
  }
  if (all.length === 0) shown.note = "The collection holds no documents yet.";
  return shown;
}

/**
 * Where a collection's files start in a source path as /retrieve shows it: the upload folder
 * (`data/collections/<id>/`) or the server folder (`<sourceFolder>/`). The tools cite files without it, as the
 * collection's document list does.
 */
export function collectionFilePrefixes(
  collection: Pick<RagCollection, "id" | "sourceFolder">,
  runtimeConfig: Pick<ResolvedConfig, "uploadsDir" | "projectRoot" | "sourceFoldersDir">,
): string[] {
  const prefixes: string[] = [];
  try {
    prefixes.push(`${publicSourcePath(collectionFolder(runtimeConfig, collection.id), runtimeConfig)}/`);
  } catch {
    // An id that names no folder: nothing to take off.
  }
  const folder = collection.sourceFolder?.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (folder) prefixes.push(`${folder}/`);
  return prefixes;
}

function fileName(sourcePath: string | undefined, prefixes: string[]): string | null {
  if (!sourcePath) return null;
  const prefix = prefixes.find((candidate) => sourcePath.startsWith(candidate) && sourcePath.length > candidate.length);
  return prefix ? sourcePath.slice(prefix.length) : sourcePath;
}

function round(value: number | undefined, digits: number): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function passageFrom(input: {
  sourcePath: string | undefined;
  location: SourceLocation;
  content: string;
  distanceScore?: number;
  rerankScore?: number;
  ocr?: boolean;
  ocrConfidence?: number;
}, prefixes: string[]): McpPassage {
  const location = describeSourceLocation(input.location);
  const distanceScore = round(input.distanceScore, 3);
  const rerankScore = round(input.rerankScore, 3);
  const ocrConfidence = input.ocr ? round(input.ocrConfidence, 0) : undefined;
  return {
    file: fileName(input.sourcePath, prefixes),
    ...(location ? { location } : {}),
    content: input.content,
    ...(distanceScore !== undefined ? { distanceScore } : {}),
    ...(rerankScore !== undefined ? { rerankScore } : {}),
    ...(input.ocr ? { ocr: true } : {}),
    ...(ocrConfidence !== undefined ? { ocrConfidence } : {}),
  };
}

/**
 * The best found passage inside a context passage: the first in rank order of the same file that was merged into
 * it (its contextChunkStart/End), else whose chunk index is in its range, else whose text it holds (no chunk index).
 */
function bestSourceInside(passage: ContextPassage, sources: RagSource[]): RagSource | undefined {
  return sources.find((source) => {
    if (source.sourcePath !== passage.sourcePath) return false;
    if (source.contextChunkStart !== undefined && passage.chunkStart !== undefined) {
      return source.contextChunkStart === passage.chunkStart && source.contextChunkEnd === passage.chunkEnd;
    }
    if (passage.chunkStart !== undefined && passage.chunkEnd !== undefined && source.chunkIndex !== undefined) {
      return source.chunkIndex >= passage.chunkStart && source.chunkIndex <= passage.chunkEnd;
    }
    return passage.content.includes(source.content);
  });
}

/**
 * The search result for a model. With neighbouring passages on, the passages are the context passages (each found
 * passage with the chunks around it, what /query gives the chat model), each with the scores of the best passage
 * found inside it; otherwise the found passages themselves. Best first in both cases.
 */
export function searchResultForModel(input: {
  collection: Pick<RagCollection, "id" | "displayName" | "sourceFolder">;
  k: number;
  result: RetrievalResult;
  runtimeConfig: Pick<ResolvedConfig, "uploadsDir" | "projectRoot" | "sourceFoldersDir">;
  maxTextChars?: number;
}): McpSearchResult {
  const { result } = input;
  const prefixes = collectionFilePrefixes(input.collection, input.runtimeConfig);
  const all = result.context && result.context.length > 0
    ? result.context.map((passage) => {
      const best = bestSourceInside(passage, result.sources);
      return passageFrom({
        sourcePath: passage.sourcePath,
        location: passage,
        content: passage.content,
        distanceScore: best?.distanceScore,
        rerankScore: best?.rerankScore,
        ocr: passage.ocr,
        ocrConfidence: passage.ocrConfidence,
      }, prefixes);
    })
    : result.sources.map((source) => passageFrom({
      sourcePath: source.sourcePath,
      location: source,
      content: source.content,
      distanceScore: source.distanceScore,
      rerankScore: source.rerankScore,
      ocr: source.ocr,
      ocrConfidence: source.ocrConfidence,
    }, prefixes));

  // Kept in rank order until the budget is spent; a first passage longer than the whole budget is cut.
  const budget = input.maxTextChars ?? MAX_RESULT_TEXT_CHARS;
  const passages: McpPassage[] = [];
  let used = 0;
  for (const passage of all) {
    if (used + passage.content.length <= budget) {
      passages.push(passage);
      used += passage.content.length;
    } else if (passages.length === 0) {
      passages.push({ ...passage, content: passage.content.slice(0, budget), truncated: true });
      used = budget;
    } else {
      break;
    }
  }
  const omitted = all.length - passages.length;

  const shown: McpSearchResult = {
    collectionId: input.collection.id,
    collectionDisplayName: input.collection.displayName,
    k: input.k,
    passages,
  };
  if (omitted > 0) {
    shown.omittedPassages = omitted;
    shown.note = `${omitted} lower-ranked passage${omitted === 1 ? " was" : "s were"} left out to keep the result small.`;
  }
  if (passages.length === 0) {
    const leftOut = result.thresholdLeftOut ?? 0;
    const nearest = leftOut > 0 ? round(result.nearestLeftOutDistance, 3) : undefined;
    shown.distanceScoreThreshold = result.distanceScoreThreshold;
    shown.thresholdLeftOut = leftOut;
    if (nearest !== undefined) shown.nearestLeftOutDistance = nearest;
    shown.note = leftOut > 0
      ? `No passage was close enough: the collection's distance limit (${result.distanceScoreThreshold}) left out ${leftOut}${nearest !== undefined ? `, the nearest at ${nearest}` : ""}.`
      : result.rerank?.applied && result.rerank.candidates > 0
        ? "The collection's reranker found no passage relevant enough."
        : "The collection returned no passage for this question.";
  }
  return shown;
}

/**
 * What a model is told for each error code of a search: our own fixed sentence, never the error's message. The
 * messages of the REST API are written for the collection's owner and may name the embedding service, its address,
 * a model or a physical collection; a tool result goes to an outside model, so it gets none of that. The request id
 * finds the full error in the audit log.
 */
const TOOL_ERROR_TEXT: Record<string, string> = {
  COLLECTION_NOT_FOUND: "This access key cannot search that collection, or it does not exist.",
  COLLECTION_FORBIDDEN: "This access key cannot search that collection, or it does not exist.",
  COLLECTION_NOT_READY: "The collection has no index yet, so it cannot be searched. Its owner must add documents and index it.",
  COLLECTION_INDEXING: "The collection is being indexed for the first time and cannot be searched yet.",
  COLLECTION_STORAGE_INCONSISTENT: "The collection's index cannot be read right now.",
  MODEL_BACKPRESSURE: "The server is busy.",
  EMBEDDING_PROVIDER_NOT_CONFIGURED: "The collection's embedding service is not set up, so it cannot be searched. Its owner must fix that.",
  EMBEDDING_PROVIDER_UNREACHABLE: "The collection's embedding service cannot be reached right now.",
  EMBEDDING_PROVIDER_ERROR: "The collection's embedding service refused the search.",
  EMBEDDING_DIMENSION_MISMATCH: "The collection's index does not fit its embedding model, so it cannot be searched. Its owner must re-index it.",
  INVALID_REQUEST_BODY: "The arguments of the call are not valid.",
};
/**
 * A failed tool call as a model reads it: the API's error code, a fixed sentence for it (see TOOL_ERROR_TEXT), when
 * to try again, and the request id. `subject` names what failed in the fallback sentence for a code without one of
 * its own ("search" by default; the list-documents tool says "document list").
 */
export function toolError(error: unknown, context: RequestContext, subject = "search"): {
  code: string;
  statusCode: number;
  text: string;
  /** The message for the audit row: the API's own (for the owner), none for errors whose text is not ours. */
  auditMessage: string | undefined;
} {
  const reply = buildErrorReply(error, context);
  const { code } = reply.body;
  const retryAfter = reply.headers["Retry-After"];
  const again = reply.statusCode === 503 || reply.statusCode === 429
    ? retryAfter ? ` Try again in ${retryAfter} seconds.` : " Try again later."
    : "";
  return {
    code,
    statusCode: reply.statusCode,
    text: `${code}: ${TOOL_ERROR_TEXT[code] ?? `The ${subject} failed on the server.`}${again} (request id ${context.requestId})`,
    auditMessage: auditErrorMessage(code, reply.body.message),
  };
}

/** Text an administrator typed (a collection's name or description), fit to quote to a model: one line, bounded. */
export function quotedAdminText(value: string, maxChars: number): string {
  const oneLine = value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  const bounded = oneLine.length > maxChars ? `${oneLine.slice(0, maxChars - 1).trimEnd()}…` : oneLine;
  return JSON.stringify(bounded);
}
