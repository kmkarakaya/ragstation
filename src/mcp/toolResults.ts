import { createHash } from "node:crypto";
import type { Document } from "@langchain/core/documents";
import type { RagCollection } from "../collections/types.js";
import { MAX_RETRIEVAL_K, type ResolvedConfig } from "../config.js";
import { collectionFolder, type CollectionFile } from "../documents/collectionFiles.js";
import { auditErrorMessage, buildErrorReply } from "../http/errors.js";
import { MCP_TOOL_NAMES } from "./toolNames.js";
import type { RequestContext } from "../http/requestContext.js";
import { joinOverlapping, NEIGHBOUR_WINDOW_MAX } from "../neighbours.js";
import { publicSourcePath } from "../paths.js";
import { describeSourceLocation, sourceLocation, type ContextPassage, type RagSource, type RetrievalResult, type SourceLocation } from "../rag.js";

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
  /**
   * The identifier the read-around tool reads this passage's file around with, when the index can locate the
   * passage (a chunk index): opaque to the model, bound to the passage's text (see passageIdFor). Absent for a
   * passage without a chunk index, which the index cannot position, so nothing can be read around it.
   */
  passageId?: string;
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
  /** The files the call named, in the order it named them; absent when the whole collection was searched. */
  files?: readonly string[];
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

/** A path that still names a whole place after `publicSourcePath`: another machine's root, this machine cannot map. */
const ABSOLUTE_LIKE_PATH = /^(?:[/\\]|[A-Za-z]:[/\\])/;

/**
 * A stored chunk's path as the file name the collection's document list gives it, which is also what the search's
 * `file` carries: the same name for the same file, and never a server path.
 *
 * The indexer stores the absolute path it walked in `metadata.sourcePath` (`sourcePath: filePath`,
 * src/ingestion/pipeline.ts: backslashes and a drive letter on a Windows server, forward slashes on a Linux one),
 * and a chunk an incremental re-index copied keeps the path of the build that last read its file. `publicSourcePath`
 * is the very function /retrieve puts on a source, so the same file gets the same name here as in the search; the
 * prefixes then take the collection's own folder off. A path still absolute after it (a chunk whose index was
 * copied from a database of another machine, whose root this one cannot map) is reduced to its last part: no
 * machine's path reaches a model. A file name of this product never holds a separator of the other platform (an
 * upload forbids "\" and a server folder's parts are joined with "/"), so one left here is another machine's.
 */
function fileName(
  sourcePath: string | undefined,
  prefixes: string[],
  roots: Pick<ResolvedConfig, "uploadsDir" | "projectRoot" | "sourceFoldersDir">,
): string | null {
  if (!sourcePath) return null;
  const relative = publicSourcePath(sourcePath, roots);
  const prefix = prefixes.find((candidate) => relative.startsWith(candidate) && relative.length > candidate.length);
  if (prefix) return relative.slice(prefix.length);
  if (!ABSOLUTE_LIKE_PATH.test(relative)) return relative;
  return relative.split(/[/\\]/).filter((part) => part.length > 0).pop() ?? relative;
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
  /** The passage's chunk range when the index can locate it; it anchors the passageId (computed from the full content). */
  chunk?: { start: number; end: number };
  distanceScore?: number;
  rerankScore?: number;
  ocr?: boolean;
  ocrConfidence?: number;
}, prefixes: string[], roots: Pick<ResolvedConfig, "uploadsDir" | "projectRoot" | "sourceFoldersDir">): McpPassage {
  const location = describeSourceLocation(input.location);
  const distanceScore = round(input.distanceScore, 3);
  const rerankScore = round(input.rerankScore, 3);
  const ocrConfidence = input.ocr ? round(input.ocrConfidence, 0) : undefined;
  return {
    file: fileName(input.sourcePath, prefixes, roots),
    ...(location ? { location } : {}),
    ...(input.chunk ? { passageId: passageIdFor(input.chunk.start, input.chunk.end, input.content) } : {}),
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
  /** The files the call named (the collection's document-list names); absent = the whole collection was searched. */
  files?: readonly string[];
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
        // A context passage always carries its chunk range when the index can locate it (one per side is equal).
        chunk: passage.chunkStart !== undefined && passage.chunkEnd !== undefined
          ? { start: passage.chunkStart, end: passage.chunkEnd }
          : undefined,
        distanceScore: best?.distanceScore,
        rerankScore: best?.rerankScore,
        ocr: passage.ocr,
        ocrConfidence: passage.ocrConfidence,
      }, prefixes, input.runtimeConfig);
    })
    : result.sources.map((source) => passageFrom({
      sourcePath: source.sourcePath,
      location: source,
      content: source.content,
      chunk: source.chunkIndex !== undefined ? { start: source.chunkIndex, end: source.chunkIndex } : undefined,
      distanceScore: source.distanceScore,
      rerankScore: source.rerankScore,
      ocr: source.ocr,
      ocrConfidence: source.ocrConfidence,
    }, prefixes, input.runtimeConfig));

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
    // The files this search read, so a model can see it searched the ones it named and not the whole collection.
    ...(input.files ? { files: input.files } : {}),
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

/** The fingerprint of a passageId: the first characters of the SHA-256 of the passage's text, in hex. */
const PASSAGE_HASH_CHARS = 16;

function passageHash(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, PASSAGE_HASH_CHARS);
}

/**
 * A passage's id for the read-around tool: base64url of a short JSON (the chunk range `s`..`e` and the fingerprint
 * `h`), opaque to the model and deterministic. The server is stateless — one server object per HTTP request,
 * nothing kept between requests — so the id carries what it needs: a chunk index alone is not safe across re-indexes
 * or files, and there is nowhere to store a mapping. The fingerprint binds the passage's own text, so the read
 * verifies the passage is still the one the search returned: a re-index that changed the chunks, an id from another
 * collection, or one that was never issued all fail the check and answer PASSAGE_NOT_FOUND. A model cannot forge an
 * id for a chunk whose text it has not seen: the fingerprint is a hash of that text, and only the server issues ids
 * (a model can rebuild one for a passage a search already returned, which it may read around anyway).
 */
export function passageIdFor(start: number, end: number, content: string): string {
  return Buffer.from(JSON.stringify({ s: start, e: end, h: passageHash(content) })).toString("base64url");
}

/**
 * The widest chunk range a real passageId can name. A search returns at most `MAX_RETRIEVAL_K` passages of any one
 * file, and with neighbouring passages on the chunks around them are merged into one block: a found passage brings
 * in `NEIGHBOUR_WINDOW_MAX` chunks on each side, so the gap between two found passages of the same file is filled —
 * they land in the one block — exactly while it is at most `2 * NEIGHBOUR_WINDOW_MAX + 1` chunks. The widest block
 * is therefore all of them at that widest gap, spaced apart as well as consecutive: `MAX_RETRIEVAL_K * (2 *
 * NEIGHBOUR_WINDOW_MAX + 1)`. An id wider than this names no passage: it is refused here, because the read builds
 * one chunk index per chunk of the range an id names, and no real read needs more than this.
 */
export const MAX_PASSAGE_RANGE_CHUNKS = MAX_RETRIEVAL_K * (2 * NEIGHBOUR_WINDOW_MAX + 1);

/** How long a passageId may be. One the server issues is about 60 characters; a longer one is refused before it is decoded. */
export const MAX_PASSAGE_ID_CHARS = 128;

/**
 * The id's parts, or null when the id is damaged, was not issued by a search of this server, or names a range no
 * search can issue. Every refusal is the same null, so the caller cannot tell a forged id from one that never was.
 *
 * The id is the caller's input and its range decides how much work the read does, so nothing in it may cost more
 * than a real id does: its length is checked before it is decoded, and its range before anything is built from it.
 */
export function parsePassageId(id: string): { start: number; end: number; hash: string } | null {
  if (id.length > MAX_PASSAGE_ID_CHARS) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(id, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { s, e, h } = parsed as Record<string, unknown>;
  // Safe integers only: past them, counting up by one does not reach the end of a range.
  if (!Number.isSafeInteger(s) || !Number.isSafeInteger(e)) return null;
  if ((s as number) < 0 || (e as number) < (s as number)) return null;
  if ((e as number) - (s as number) + 1 > MAX_PASSAGE_RANGE_CHUNKS) return null;
  if (typeof h !== "string" || !/^[0-9a-f]{16}$/.test(h)) return null;
  return { start: s as number, end: e as number, hash: h };
}

/** How many chunks the read-around tool returns at most on each side; the text budget bounds the result as well. */
export const MAX_READ_AROUND_CHUNKS = 10;

/** One passage around the anchor, as the read-around tool returns it: every one is in the anchor's file, which the result names once. */
export type McpNeighbourPassage = {
  /** Where it is in the file, ready to cite; absent when the format has none. */
  location?: string;
  content: string;
  ocr?: boolean;
  ocrConfidence?: number;
};

export type McpReadAroundResult = {
  collectionId: string;
  /** The file the anchor passage is in, as the collection's document list and the search results name it. */
  file: string;
  /** The passages before the anchor, in file order: the one just before it is last. */
  before: McpNeighbourPassage[];
  /** The passages after the anchor, in file order: the one just after it is first. */
  after: McpNeighbourPassage[];
  /** Only when passages were left out for the text budget (MAX_RESULT_TEXT_CHARS), counted per side. */
  omittedBefore?: number;
  omittedAfter?: number;
  /** A factual sentence when passages were left out, or none were found on either side. */
  note?: string;
};

/** A read's outcome: `ok: false` when the anchor did not verify — the id is unknown, stale or from elsewhere. */
export type ReadAroundOutcome = { ok: true; result: McpReadAroundResult } | { ok: false };

function neighbourPassage(doc: Document): McpNeighbourPassage {
  const location = describeSourceLocation(sourceLocation(doc.metadata));
  const ocrConfidence = doc.metadata.ocr === true ? round(doc.metadata.ocrConfidence as number | undefined, 0) : undefined;
  return {
    ...(location ? { location } : {}),
    content: doc.pageContent,
    ...(doc.metadata.ocr === true ? { ocr: true } : {}),
    ...(ocrConfidence !== undefined ? { ocrConfidence } : {}),
  };
}

/**
 * The read-around result for a model, from what the vector store returned for the range around the anchor
 * (`chunksByIndexes` over `start - before` .. `end + after`). The anchor verifies first: every chunk of its range
 * must be there, one file must hold them all, and joining their texts the way the search merges them
 * (`joinOverlapping`) must hash to the id's fingerprint — anything else is `{ ok: false }` (PASSAGE_NOT_FOUND),
 * never a wrong file's text. The neighbours are then the chunks of the same file on each side, nearest first for
 * the text budget and in file order in the result; a passage that does not fit is left out whole and counted, as
 * the search leaves its passages out (never cut). A side without chunks is the file's start or end, not an error.
 */
export function readAroundForModel(input: {
  collection: Pick<RagCollection, "id" | "displayName" | "sourceFolder">;
  runtimeConfig: Pick<ResolvedConfig, "uploadsDir" | "projectRoot" | "sourceFoldersDir">;
  /** The passage's id parts (parsePassageId): the chunk range and the fingerprint of its text. */
  passage: { start: number; end: number; hash: string };
  chunks: readonly Document[];
  before: number;
  after: number;
  maxTextChars?: number;
}): ReadAroundOutcome {
  const byIndex = new Map<number, Document>();
  for (const doc of input.chunks) {
    if (typeof doc.metadata.chunkIndex === "number") byIndex.set(doc.metadata.chunkIndex, doc);
  }

  const anchor: Document[] = [];
  let sourcePath: string | undefined;
  for (let index = input.passage.start; index <= input.passage.end; index += 1) {
    const doc = byIndex.get(index);
    const path = doc?.metadata.sourcePath;
    if (!doc || typeof path !== "string" || path.length === 0) return { ok: false };
    if (sourcePath === undefined) sourcePath = path;
    else if (path !== sourcePath) return { ok: false };
    anchor.push(doc);
  }
  if (sourcePath === undefined) return { ok: false };
  let joined = anchor[0]!.pageContent;
  for (const doc of anchor.slice(1)) joined = joinOverlapping(joined, doc.pageContent);
  if (passageHash(joined) !== input.passage.hash) return { ok: false };

  // The neighbours of the anchor's file only, nearest first (the budget spends it on what is closest).
  const beforeNearest: Document[] = [];
  for (let distance = 1; distance <= input.before; distance += 1) {
    const index = input.passage.start - distance;
    const doc = index >= 0 ? byIndex.get(index) : undefined;
    if (doc && doc.metadata.sourcePath === sourcePath) beforeNearest.push(doc);
  }
  const afterNearest: Document[] = [];
  for (let distance = 1; distance <= input.after; distance += 1) {
    const index = input.passage.end + distance;
    const doc = byIndex.get(index);
    if (doc && doc.metadata.sourcePath === sourcePath) afterNearest.push(doc);
  }

  const budget = input.maxTextChars ?? MAX_RESULT_TEXT_CHARS;
  let used = 0;
  const take = (nearest: Document[]): { kept: Document[]; omitted: number } => {
    const kept: Document[] = [];
    for (const doc of nearest) {
      if (used + doc.pageContent.length > budget) break;
      kept.push(doc);
      used += doc.pageContent.length;
    }
    return { kept, omitted: nearest.length - kept.length };
  };
  const before = take(beforeNearest);
  const after = take(afterNearest);

  const notes: string[] = [];
  if (before.omitted > 0) notes.push(`${before.omitted} more passage${before.omitted === 1 ? " was" : "s were"} left out before it to keep the result small.`);
  if (after.omitted > 0) notes.push(`${after.omitted} more passage${after.omitted === 1 ? " was" : "s were"} left out after it to keep the result small.`);
  if (beforeNearest.length === 0 && afterNearest.length === 0) {
    notes.push("No passage was found before or after it in the file; the passage may sit at the file's start or end.");
  }

  return {
    ok: true,
    result: {
      collectionId: input.collection.id,
      file: fileName(sourcePath, collectionFilePrefixes(input.collection, input.runtimeConfig), input.runtimeConfig)!,
      // The before side was collected nearest first; in the result both sides read in file order.
      before: before.kept.slice().reverse().map(neighbourPassage),
      after: after.kept.map(neighbourPassage),
      ...(before.omitted > 0 ? { omittedBefore: before.omitted } : {}),
      ...(after.omitted > 0 ? { omittedAfter: after.omitted } : {}),
      ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
    },
  };
}

/**
 * What a model is told for each error code: our own fixed sentence, never the error's message. The messages of the
 * REST API are written for the collection's owner and may name the embedding service, its address, a model or a
 * physical collection; a tool result goes to an outside model, so it gets none of that. The request id finds the
 * full error in the audit log. These are the search's sentences: a tool that is not a search but shares a code with
 * it has its own in TOOL_ERROR_TEXT_BY_TOOL, so no sentence tells a tool it cannot do what it never does.
 */
const TOOL_ERROR_TEXT: Record<string, string> = {
  COLLECTION_NOT_FOUND: "This access key cannot search that collection, or it does not exist.",
  COLLECTION_FORBIDDEN: "This access key cannot search that collection, or it does not exist.",
  COLLECTION_NOT_READY: "The collection has no index yet, so it cannot be searched. Its owner must add documents and index it.",
  COLLECTION_INDEXING: "The collection is being indexed for the first time and cannot be searched yet.",
  COLLECTION_STORAGE_INCONSISTENT: "The collection's index cannot be read right now.",
  PASSAGE_NOT_FOUND: "That passage is not in the collection's index: it may have been re-indexed since the search, or the id is not one this collection's search returned. Search again and use the id the search gives now.",
  MODEL_BACKPRESSURE: "The server is busy.",
  EMBEDDING_PROVIDER_NOT_CONFIGURED: "The collection's embedding service is not set up, so it cannot be searched. Its owner must fix that.",
  EMBEDDING_PROVIDER_UNREACHABLE: "The collection's embedding service cannot be reached right now.",
  EMBEDDING_PROVIDER_ERROR: "The collection's embedding service refused the search.",
  EMBEDDING_DIMENSION_MISMATCH: "The collection's index does not fit its embedding model, so it cannot be searched. Its owner must re-index it.",
  INVALID_REQUEST_BODY: "The arguments of the call are not valid.",
  // A search with a `metadata` filter the validation refused: the model can act on this one, so the sentence says
  // what to do next, and the reason — the reply's own message, worded for the caller from the caller's own filter —
  // follows it (metadataReason).
  INVALID_METADATA_FILTER: "The `metadata` filter is not valid, so nothing was searched. Change what the reason names and search again:",
  // A search with a `metadata` filter on a collection indexed before metadata filtering existed: only its owner can
  // act on this one, so the sentence says what the owner must do and what to do after.
  METADATA_FILTER_NEEDS_REINDEX: "This collection was indexed before metadata filtering existed, so a search with a `metadata` filter cannot read it. Its owner must re-index the collection; then search again with the filter.",
  // A search that named documents: the model can act on this one, so the sentence says what to do next.
  SEARCH_FILES_NOT_FOUND: `One of the files or folders you named is not in this collection, so nothing was searched. Call ${MCP_TOOL_NAMES.documents} to read the names the collection holds and search again with one of them.`,
  SEARCH_FILES_TOO_MANY: "The files you named, or the folders you named after their documents are counted, are more than one search may read. Search again with fewer, or search the whole collection by leaving the files out.",
  // Not something the model can work around: the index itself carries the paths of the root it was built in, which
  // may be another server or this one under another root of the same folder (the Docker stack and a checkout).
  SEARCH_FILES_ROOT_MISMATCH: "This collection's index holds those files under the paths of the root the index was built in — another server, container or checkout of the same documents — which this server does not have, so a search here cannot find them. Its owner must re-index the collection, which writes those paths again.",
};

/** What a tool is called in the error sentences: the fallback names it as failing, and its own sentences answer the codes it shares with the search. */
type ToolSubject = "collection list" | "document list" | "search" | "passage read";

/**
 * The sentences the tools that are not a search give the codes they share with the search, worded for their own
 * action: the document list never answers that it cannot search, and the read never answers that the collection
 * cannot be searched. Keyed by the subject in `ToolSubject`; a subject without an entry answers the shared codes
 * with the search's sentences, and a code without one of its own falls to the fallback (which names the subject).
 * A code only one tool can give is in that tool's entry as well: the two server-folder codes come from the document
 * list's read of a folder collection's folder, so no other tool's sentence is written for them.
 */
const TOOL_ERROR_TEXT_BY_TOOL: Partial<Record<ToolSubject, Record<string, string>>> = {
  "document list": {
    COLLECTION_NOT_FOUND: "This access key cannot list that collection's documents, or it does not exist.",
    // A collection that reads a server folder: the machine has no root to read it from, or the folder is gone, is
    // not a folder, or leads out of the root. Each of those is the server's own state, not a failure of the tool,
    // so the fallback ("The document list failed on the server.") would send the model looking in the wrong place.
    // The sentence names neither the root nor the folder (an absolute path is the server's, the relative one is the
    // collection's owner's business), only what its owner has to do.
    SOURCE_FOLDERS_NOT_CONFIGURED: "This server has no document folders it can read, so a collection that reads one cannot list its documents. Its owner must set the server folders up.",
    INVALID_SOURCE_FOLDER: "The collection's document folder is not there or cannot be read on this server, so its documents cannot be listed. Its owner must check that the collection's folder is there.",
  },
  "passage read": {
    COLLECTION_NOT_FOUND: "This access key cannot read that collection's passages, or it does not exist.",
    COLLECTION_FORBIDDEN: "This access key cannot read that collection's passages, or it does not exist.",
    COLLECTION_NOT_READY: "The collection has no index yet, so there are no passages to read around. Its owner must add documents and index it.",
    COLLECTION_INDEXING: "The collection is being indexed for the first time and has no passages to read around yet.",
  },
};

/**
 * A failed tool call as a model reads it: the API's error code, a fixed sentence for it (the search's sentences in
 * TOOL_ERROR_TEXT, the other tools' own in TOOL_ERROR_TEXT_BY_TOOL), when to try again, and the request id.
 * `subject` says which tool failed: the fallback sentence for a code without a sentence of its own names it
 * ("search" by default; the listing tools say "collection list" and "document list", the read "passage read"), and
 * it picks the sentences the shared codes are answered with.
 */
export function toolError(error: unknown, context: RequestContext, subject: ToolSubject = "search"): {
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
  const sentence = TOOL_ERROR_TEXT_BY_TOOL[subject]?.[code] ?? TOOL_ERROR_TEXT[code] ?? `The ${subject} failed on the server.`;
  return {
    code,
    statusCode: reply.statusCode,
    text: `${code}: ${sentence}${fileSuggestions(reply.body.details)}${metadataReason(code, reply.body.message)}${again} (request id ${context.requestId})`,
    auditMessage: auditErrorMessage(code, reply.body.message),
  };
}

/**
 * The reason of a refused `metadata` filter, appended to its sentence when it has one. The other codes' messages
 * may name the embedding service or the index (the reason they stay out of the tool's text); INVALID_METADATA_FILTER's
 * cannot — it is worded for the caller from the caller's own filter ("metadata.year.gte must be a number"), so it is
 * the one message safe and useful to give the model: it names the condition to change, and the model can change it
 * and search again. Like the file suggestions, it is the reply's own text, and the audit row keeps it too.
 */
function metadataReason(code: string, message: string | undefined): string {
  return code === "INVALID_METADATA_FILTER" && message ? ` ${message}` : "";
}

/**
 * The closest names of the collection for a search that named files which are not there: a model can search again
 * with one of them, so the sentence names them ("contarct.pdf" resembles "contract.pdf"). Only for that code, and
 * only what the reply already carries; nothing of the server's own paths is in it.
 */
function fileSuggestions(details: Record<string, unknown> | undefined): string {
  const files = Array.isArray(details?.files) ? details.files : [];
  const parts: string[] = [];
  for (const entry of files) {
    if (typeof entry !== "object" || entry === null) continue;
    const { name, suggestions } = entry as { name?: unknown; suggestions?: unknown };
    if (typeof name !== "string" || !Array.isArray(suggestions)) continue;
    for (const suggestion of suggestions) {
      if (typeof suggestion === "string") parts.push(`${JSON.stringify(name)} resembles ${JSON.stringify(suggestion)}`);
    }
  }
  return parts.length === 0 ? "" : ` ${parts.join("; ")}.`;
}

/** Text an administrator typed (a collection's name or description), fit to quote to a model: one line, bounded. */
export function quotedAdminText(value: string, maxChars: number): string {
  const oneLine = value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  const bounded = oneLine.length > maxChars ? `${oneLine.slice(0, maxChars - 1).trimEnd()}…` : oneLine;
  return JSON.stringify(bounded);
}
