import assert from "node:assert/strict";
import { Document } from "@langchain/core/documents";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, mock } from "node:test";
import type { RagCollection } from "../src/collections/types.js";
import { listCollectionFiles, resolveCollectionSource, type CollectionFile } from "../src/documents/collectionFiles.js";
import { BuiltinEmbeddings } from "../src/embeddings/builtin.js";
import { DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";
import { config, MAX_RETRIEVAL_K, type ResolvedConfig } from "../src/config.js";
import { HttpError } from "../src/http/errors.js";
import { MAX_FILE_NAME_CHARS, MAX_LISTED_DOCUMENTS, MAX_PASSAGE_ID_CHARS, MAX_PASSAGE_RANGE_CHUNKS, MAX_READ_AROUND_CHUNKS, collectionFilePrefixes, collectionSummary, documentFileName, documentsResultForModel, parsePassageId, passageIdFor, quotedAdminText, readAroundForModel, searchResultForModel, toolError } from "../src/mcp/toolResults.js";
import { buildNeighbourContext, NEIGHBOUR_WINDOW_MAX, neighbourChunkIndexes } from "../src/neighbours.js";
import { RagQueryError, retrieveSources, type RetrievalResult } from "../src/rag.js";
import { fakeVectorStoreAdapter } from "./helpers/fakeVectorStore.js";

// The query embedding is stubbed for the search of one stored chunk's file below: no model is downloaded.
mock.method(BuiltinEmbeddings.prototype, "embedQuery", async () => [0.1, 0.2, 0.3]);

/** How the MCP tools present a collection, a search result and an error to a language model. */
const context = { tenantId: "default", userId: "access-key", requestId: "req-1" };
const projectRoot = path.resolve("/srv/ragstation");
const runtimeConfig = { projectRoot, uploadsDir: path.join(projectRoot, "data", "collections"), sourceFoldersDir: null };
const collection = { id: "handbook", displayName: "Handbook", sourceFolder: null };
const file = (name: string) => `data/collections/handbook/${name}`;

describe("collectionSummary", () => {
  it("names what a collection holds and whether it can be searched", () => {
    const summary = collectionSummary({
      id: "handbook", displayName: "Handbook", description: "Staff rules.", status: "ready", activePhysicalCollection: "phys_1",
      indexedFileCount: 3, chunkCount: 80, embeddingModel: "secret-model", indexState: { documentsChanged: true },
    } as unknown as RagCollection);
    assert.deepEqual(summary, {
      id: "handbook", displayName: "Handbook", description: "Staff rules.", status: "ready", searchable: true,
      indexedFileCount: 3, documentsChanged: true,
    }, "an allow-list: no model, service or physical collection");
  });

  it("is not searchable before its first index, and says null for what it does not know", () => {
    const summary = collectionSummary({ id: "new", displayName: "New", status: "draft" } as unknown as RagCollection);
    assert.deepEqual(summary, {
      id: "new", displayName: "New", description: null, status: "draft", searchable: false, indexedFileCount: null, documentsChanged: false,
    });
  });
});

describe("collectionFilePrefixes", () => {
  it("is the upload folder as /retrieve shows it, and a folder collection's server folder", () => {
    assert.deepEqual(collectionFilePrefixes(collection, runtimeConfig), ["data/collections/handbook/"]);
    assert.deepEqual(
      collectionFilePrefixes({ id: "hr", sourceFolder: "/hr/policies/" }, { ...runtimeConfig, sourceFoldersDir: path.resolve("/srv/folders") }),
      ["data/collections/hr/", "hr/policies/"],
    );
  });

  it("has no upload folder for an id that names none", () => {
    assert.deepEqual(collectionFilePrefixes({ id: "../x", sourceFolder: null }, runtimeConfig), []);
  });
});

describe("searchResultForModel", () => {
  it("gives the found passages best first: the file as the document list names it, a location, rounded numbers", () => {
    const result: RetrievalResult = {
      distanceScoreThreshold: 1,
      thresholdLeftOut: 0,
      sources: [
        { content: "Row text", sourcePath: file("sheets/offices.xlsx"), sheet: "Offices", rowStart: 2, rowEnd: 21, distanceScore: 0.123456, rerankScore: 0.987654, keywordRank: 1 },
        { content: "Slide text", sourcePath: file("deck.pptx"), slideNumber: 7, distanceScore: 0.5, ocr: true, ocrConfidence: 61.4, documentId: "d1", chunkIndex: 3 },
        { content: "Elsewhere", sourcePath: "data/collections/other/x.md", distanceScore: 0.55 },
        { content: "No location", distanceScore: 0.6 },
      ],
      timings: { totalMs: 5 },
    } as RetrievalResult;
    assert.deepEqual(searchResultForModel({ collection, k: 4, result, runtimeConfig }), {
      collectionId: "handbook",
      collectionDisplayName: "Handbook",
      k: 4,
      passages: [
        { file: "sheets/offices.xlsx", location: "sheet Offices, rows 2-21", content: "Row text", distanceScore: 0.123, rerankScore: 0.988 },
        // Only the passage the index can locate (a chunk index) carries a passageId.
        { file: "deck.pptx", location: "slide 7", passageId: passageIdFor(3, 3, "Slide text"), content: "Slide text", distanceScore: 0.5, ocr: true, ocrConfidence: 61 },
        { file: "data/collections/other/x.md", content: "Elsewhere", distanceScore: 0.55 },
        { file: null, content: "No location", distanceScore: 0.6 },
      ],
    });
  });

  it("names a folder collection's files inside its server folder", () => {
    const folder = { id: "hr", displayName: "HR", sourceFolder: "hr" };
    const result: RetrievalResult = { distanceScoreThreshold: 1, sources: [{ content: "t", sourcePath: "hr/policies/leave.pdf", distanceScore: 0.1 }] };
    const shown = searchResultForModel({ collection: folder, k: 1, result, runtimeConfig: { ...runtimeConfig, sourceFoldersDir: path.resolve("/srv/folders") } });
    assert.equal(shown.passages[0]!.file, "policies/leave.pdf");
  });

  it("says why nothing was found: the distance limit, the reranker, or nothing at all", () => {
    const tooFar = searchResultForModel({
      collection, k: 5, runtimeConfig,
      result: { distanceScoreThreshold: 0.5, thresholdLeftOut: 4, nearestLeftOutDistance: 0.70004, sources: [] },
    });
    assert.deepEqual(tooFar, {
      collectionId: "handbook", collectionDisplayName: "Handbook", k: 5, passages: [],
      distanceScoreThreshold: 0.5, thresholdLeftOut: 4, nearestLeftOutDistance: 0.7,
      note: "No passage was close enough: the collection's distance limit (0.5) left out 4, the nearest at 0.7.",
    });

    const reranked = searchResultForModel({
      collection, k: 5, runtimeConfig,
      result: { distanceScoreThreshold: 1, thresholdLeftOut: 0, sources: [], rerank: { applied: true, model: "m", candidates: 20, minScore: 0.5 } } as RetrievalResult,
    });
    assert.equal(reranked.note, "The collection's reranker found no passage relevant enough.");

    // A test double may leave thresholdLeftOut out: then nothing was left out.
    const none = searchResultForModel({ collection, k: 5, runtimeConfig, result: { distanceScoreThreshold: 1, sources: [] } });
    assert.deepEqual([none.thresholdLeftOut, none.nearestLeftOutDistance, none.note], [0, undefined, "The collection returned no passage for this question."]);
  });

  it("with neighbouring passages, gives the context passages with the numbers of the best passage inside each", () => {
    const result: RetrievalResult = {
      distanceScoreThreshold: 1,
      sources: [
        { content: "c", sourcePath: file("a.md"), chunkIndex: 6, distanceScore: 0.2, rerankScore: 0.9, contextChunkStart: 4, contextChunkEnd: 7 },
        { content: "b", sourcePath: file("a.md"), chunkIndex: 5, distanceScore: 0.3, rerankScore: 0.4, contextChunkStart: 4, contextChunkEnd: 7 },
        { content: "x", sourcePath: file("b.pdf"), chunkIndex: 1, distanceScore: 0.5, pageNumber: 2, contextChunkStart: 0, contextChunkEnd: 2 },
        // Same chunk index, other file: not inside the first context passage.
        { content: "y", sourcePath: file("other.md"), chunkIndex: 5, distanceScore: 0.01 },
      ],
      context: [
        { sourcePath: file("a.md"), section: "Leave", chunkStart: 4, chunkEnd: 7, content: "a b c d" },
        { sourcePath: file("b.pdf"), pageNumber: 1, pageEnd: 2, chunkStart: 0, chunkEnd: 2, content: "w x z", ocr: true },
        { sourcePath: file("other.md"), chunkStart: 5, chunkEnd: 5, content: "y" },
        // No chunk numbers: matched by text.
        { sourcePath: file("other.md"), content: "y and more" },
      ],
    };
    assert.deepEqual(searchResultForModel({ collection, k: 4, result, runtimeConfig }).passages, [
      // A context passage is located by its chunk range, so it carries a passageId too; one without numbers has none.
      { file: "a.md", location: "section Leave", passageId: passageIdFor(4, 7, "a b c d"), content: "a b c d", distanceScore: 0.2, rerankScore: 0.9 },
      { file: "b.pdf", location: "pages 1-2", passageId: passageIdFor(0, 2, "w x z"), content: "w x z", distanceScore: 0.5, ocr: true },
      { file: "other.md", passageId: passageIdFor(5, 5, "y"), content: "y", distanceScore: 0.01 },
      { file: "other.md", content: "y and more", distanceScore: 0.01 },
    ]);
  });

  it("takes a found passage's scores into the context passage it was merged into, not a neighbouring one", () => {
    // Chunk 6 is inside both ranges; it was merged into the second passage (contextChunkStart/End say so).
    const result: RetrievalResult = {
      distanceScoreThreshold: 1,
      sources: [
        { content: "six", sourcePath: file("a.md"), chunkIndex: 6, distanceScore: 0.1, contextChunkStart: 6, contextChunkEnd: 8 },
        { content: "four", sourcePath: file("a.md"), chunkIndex: 4, distanceScore: 0.3, contextChunkStart: 3, contextChunkEnd: 7 },
      ],
      context: [
        { sourcePath: file("a.md"), chunkStart: 6, chunkEnd: 8, content: "six seven eight" },
        { sourcePath: file("a.md"), chunkStart: 3, chunkEnd: 7, content: "three four five six seven" },
      ],
    };
    assert.deepEqual(searchResultForModel({ collection, k: 2, result, runtimeConfig }).passages.map((passage) => passage.distanceScore), [0.1, 0.3]);
  });

  it("uses the found passages when neighbouring passages added nothing", () => {
    const result: RetrievalResult = { distanceScoreThreshold: 1, sources: [{ content: "only", sourcePath: file("a.md"), distanceScore: 0.1 }], context: [] };
    assert.deepEqual(searchResultForModel({ collection, k: 1, result, runtimeConfig }).passages, [{ file: "a.md", content: "only", distanceScore: 0.1 }]);
  });

  it("leaves out lower-ranked passages beyond the text budget, and cuts only a first passage longer than all of it", () => {
    const sources = ["aaaa", "bbbb", "cc", "d"].map((content, index) => ({ content, sourcePath: file("a.md"), distanceScore: index / 10 }));
    const kept = searchResultForModel({ collection, k: 4, result: { distanceScoreThreshold: 1, sources }, runtimeConfig, maxTextChars: 9 });
    assert.deepEqual(kept.passages.map((passage) => passage.content), ["aaaa", "bbbb"], "kept in rank order: the third would cross the budget");
    assert.equal(kept.omittedPassages, 2);
    assert.equal(kept.note, "2 lower-ranked passages were left out to keep the result small.");

    const cut = searchResultForModel({ collection, k: 4, result: { distanceScoreThreshold: 1, sources }, runtimeConfig, maxTextChars: 3 });
    assert.deepEqual(cut.passages, [{ file: "a.md", content: "aaa", distanceScore: 0, truncated: true }]);
    assert.equal(cut.omittedPassages, 3);

    const fits = searchResultForModel({ collection, k: 4, result: { distanceScoreThreshold: 1, sources }, runtimeConfig });
    assert.deepEqual([fits.passages.length, fits.omittedPassages, fits.note], [4, undefined, undefined]);
  });
});

describe("passageId and readAroundForModel", () => {
  const chunk = (chunkIndex: number, sourcePath: string, content: string, metadata: Record<string, unknown> = {}) =>
    new Document({ pageContent: content, metadata: { sourcePath, chunkIndex, ...metadata } });
  /** The id's parts for a passage of `content` over chunks `start`..`end`: what a search issues and a read verifies. */
  const anchor = (start: number, end: number, content: string) => parsePassageId(passageIdFor(start, end, content))!;
  const fileA = file("a.md");
  // One file, chunks 0-4 ("c0".."c4"): the index a read-around runs against.
  const aChunks = [0, 1, 2, 3, 4].map((index) => chunk(index, fileA, `c${index}`));

  it("issues a deterministic id per passage and takes it back in parts", () => {
    const id = passageIdFor(2, 4, "some text");
    assert.equal(id, passageIdFor(2, 4, "some text"), "the same passage: the same id");
    assert.notEqual(id, passageIdFor(2, 4, "other text"), "another text: another id (the fingerprint binds it)");
    const parts = parsePassageId(id);
    assert.ok(parts);
    assert.equal(parts.start, 2);
    assert.equal(parts.end, 4);
    assert.match(parts.hash, /^[0-9a-f]{16}$/);
  });

  it("rejects an id a search did not issue", () => {
    assert.equal(parsePassageId("not an issued id"), null);
    const forged = (payload: unknown) => Buffer.from(JSON.stringify(payload)).toString("base64url");
    assert.equal(parsePassageId(forged({ s: -1, e: 0, h: "0123456789abcdef" })), null, "a negative chunk index");
    assert.equal(parsePassageId(forged({ s: 3, e: 1, h: "0123456789abcdef" })), null, "an end before the start");
    assert.equal(parsePassageId(forged({ s: 1, e: 1, h: "abc" })), null, "a fingerprint of the wrong shape");
    assert.equal(parsePassageId(forged([1, 2])), null, "not an object");
  });

  it("refuses a forged id whose range is wider than any a search can issue, before any work", () => {
    // The id is a caller's input: its range decides how many chunk indexes the read builds, so a forged wide one
    // must be refused like an unknown id (the same null, so the same PASSAGE_NOT_FOUND), never read from.
    const forged = (payload: unknown) => Buffer.from(JSON.stringify(payload)).toString("base64url");
    assert.equal(parsePassageId(forged({ s: 0, e: 50_000_000, h: "0123456789abcdef" })), null, "the check's forged id");
    assert.equal(parsePassageId(forged({ s: 0, e: 1_000_000_000, h: "0123456789abcdef" })), null, "a wider one");
    assert.equal(parsePassageId(forged({ s: 0, e: Number.MAX_SAFE_INTEGER, h: "0123456789abcdef" })), null, "the largest one");
    assert.equal(parsePassageId(forged({ s: 2 ** 53, e: 2 ** 53, h: "0123456789abcdef" })), null, "an index past the safe integers, where counting up by one does not end");
    // The widest range a real passage can have is accepted, and one chunk more is not: the bound is the real one.
    assert.ok(parsePassageId(passageIdFor(0, MAX_PASSAGE_RANGE_CHUNKS - 1, "a whole file")), "the widest real range parses");
    assert.equal(parsePassageId(passageIdFor(0, MAX_PASSAGE_RANGE_CHUNKS, "one chunk too wide")), null);
    // An id longer than any the server issues is refused without decoding it.
    assert.equal(parsePassageId(passageIdFor(0, 0, "x").padEnd(MAX_PASSAGE_ID_CHARS + 1, "=")), null);
    assert.ok(parsePassageId(passageIdFor(0, 0, "x")), "and a real id of its own length parses");
  });

  it("reads the widest passage a search can issue, the one the bound is set for", () => {
    // The bound exists so no real id is refused. The widest block the real neighbour code makes is MAX_RETRIEVAL_K
    // found passages of one file at the widest gap that bridges them, with NEIGHBOUR_WINDOW_MAX on each end (the
    // derivation in test/neighbours.test.ts); its id must parse and read, not answer PASSAGE_NOT_FOUND.
    const gap = 2 * NEIGHBOUR_WINDOW_MAX + 1;
    const found = Array.from({ length: MAX_RETRIEVAL_K }, (_, rank) => ({
      sourcePath: fileA, chunkIndex: 100 + rank * gap, content: `chunk ${100 + rank * gap} of the handbook`,
    }));
    const built = buildNeighbourContext({
      found,
      neighbours: neighbourChunkIndexes(found, NEIGHBOUR_WINDOW_MAX).map((chunkIndex) => ({ sourcePath: fileA, chunkIndex, content: `chunk ${chunkIndex} of the handbook` })),
      window: NEIGHBOUR_WINDOW_MAX,
      remainingChars: null,
    });
    const index = built.blockRanges.findIndex((range) => range !== null && range.end - range.start + 1 === MAX_PASSAGE_RANGE_CHUNKS);
    assert.ok(index >= 0, "the real code makes a block as wide as the bound");
    const range = built.blockRanges[index]!;
    // The server's own steps for that id: the read builds one chunk index per chunk of the range plus the sides.
    const chunks = [];
    for (let chunkIndex = range.start - MAX_READ_AROUND_CHUNKS; chunkIndex <= range.end + MAX_READ_AROUND_CHUNKS; chunkIndex += 1) {
      chunks.push(chunk(chunkIndex, fileA, `chunk ${chunkIndex} of the handbook`));
    }
    const outcome = readAroundForModel({ collection, runtimeConfig, passage: parsePassageId(passageIdFor(range.start, range.end, built.blocks[index]!.content))!, chunks, before: MAX_READ_AROUND_CHUNKS, after: MAX_READ_AROUND_CHUNKS });
    assert.ok(outcome.ok, "the widest real passage reads");
    assert.ok(outcome.ok && outcome.result.file === "a.md");
  });

  it("reads before only, after only, and both, each in file order", () => {
    const base = { collection, runtimeConfig, chunks: aChunks };
    const both = readAroundForModel({ ...base, passage: anchor(2, 2, "c2"), before: 2, after: 1 });
    assert.ok(both.ok);
    assert.deepEqual(both.result, {
      collectionId: "handbook",
      file: "a.md",
      before: [{ content: "c0" }, { content: "c1" }],
      after: [{ content: "c3" }],
    });
    const beforeOnly = readAroundForModel({ ...base, passage: anchor(2, 2, "c2"), before: 1, after: 0 });
    assert.deepEqual([beforeOnly.ok && beforeOnly.result.before, beforeOnly.ok && beforeOnly.result.after], [[{ content: "c1" }], []]);
    const afterOnly = readAroundForModel({ ...base, passage: anchor(2, 2, "c2"), before: 0, after: 2 });
    assert.deepEqual([afterOnly.ok && afterOnly.result.before, afterOnly.ok && afterOnly.result.after], [[], [{ content: "c3" }, { content: "c4" }]]);
  });

  it("reads around a merged context passage: its whole chunk range, not one chunk of it", () => {
    // A context passage of chunks 1 and 2: the search merges them (the overlap written once), the read goes
    // beyond the run, so the join the search made is what the fingerprint binds.
    const shown = readAroundForModel({ collection, runtimeConfig, passage: anchor(1, 2, "c1\nc2"), chunks: aChunks, before: 1, after: 1 });
    assert.ok(shown.ok);
    assert.deepEqual(shown.result.before, [{ content: "c0" }]);
    assert.deepEqual(shown.result.after, [{ content: "c3" }]);
  });

  it("reads less at the file's start and end, and says so when there is nothing to read", () => {
    const base = { collection, runtimeConfig, chunks: aChunks };
    const start = readAroundForModel({ ...base, passage: anchor(0, 0, "c0"), before: 2, after: 1 });
    assert.ok(start.ok);
    assert.deepEqual([start.result.before, start.result.after, start.result.note], [[], [{ content: "c1" }], undefined]);
    const end = readAroundForModel({ ...base, passage: anchor(4, 4, "c4"), before: 1, after: 3 });
    assert.ok(end.ok);
    assert.deepEqual([end.result.before, end.result.after, end.result.note], [[{ content: "c3" }], [], undefined]);
    const alone = readAroundForModel({ collection, runtimeConfig, passage: anchor(0, 0, "c0"), chunks: [aChunks[0]!], before: 1, after: 1 });
    assert.ok(alone.ok);
    assert.deepEqual([alone.result.before, alone.result.after], [[], []]);
    assert.match(alone.result.note!, /No passage was found before or after it in the file; the passage may sit at the file's start or end\./);
  });

  it("reads the passage's file only: a neighbouring index of another file is never returned", () => {
    // a.md holds chunks 2 and 3, b.md chunks 0 and 1: around a.md's chunk 2 there is nothing before it in its
    // file (the indexes before it belong to b.md), and b.md's texts never appear.
    const mixed = [chunk(0, file("b.md"), "b0"), chunk(1, file("b.md"), "b1"), chunk(2, fileA, "c2"), chunk(3, fileA, "c3")];
    const shown = readAroundForModel({ collection, runtimeConfig, passage: anchor(2, 2, "c2"), chunks: mixed, before: 2, after: 1 });
    assert.ok(shown.ok);
    assert.deepEqual(shown.result.before, []);
    assert.deepEqual(shown.result.after, [{ content: "c3" }]);
    assert.ok(!JSON.stringify(shown.result).includes("b0"), "the other file's chunks are not in the result");
  });

  it("answers not-found when the anchor does not verify: missing, stale, another collection's, or split", () => {
    const base = { collection, runtimeConfig, chunks: aChunks, before: 1, after: 1 };
    // The index holds no such chunk (the file changed, the index moved): not found, never a guess.
    assert.equal(readAroundForModel({ ...base, passage: anchor(9, 9, "c9") }).ok, false);
    // The text changed under the id (a re-index re-cut the file): not found.
    assert.equal(readAroundForModel({ ...base, passage: anchor(2, 2, "the old text of chunk 2") }).ok, false);
    // An id from another collection: its fingerprint does not match this collection's chunk at that index.
    const foreign = parsePassageId(passageIdFor(0, 0, "the other collection's secret passage"))!;
    assert.equal(readAroundForModel({ ...base, passage: foreign }).ok, false);
    // The anchor's range spans two files: not one passage of one file, not found.
    const split = [chunk(1, fileA, "c1"), chunk(2, file("b.md"), "b2")];
    assert.equal(readAroundForModel({ ...base, passage: anchor(1, 2, "c1\nb2"), chunks: split }).ok, false);
    // A damaged id: not found.
    assert.equal(readAroundForModel({ ...base, passage: { start: -1, end: 0, hash: "x" } }).ok, false);
  });

  it("spends the text budget nearest first, leaves the rest out whole, and counts them", () => {
    assert.equal(MAX_READ_AROUND_CHUNKS, 10, "the bound the tool's schema enforces");
    const chunks = [
      chunk(1, fileA, "before1"), chunk(2, fileA, "before2"), chunk(3, fileA, "before3"),
      chunk(4, fileA, "anchor"),
      chunk(5, fileA, "after1"), chunk(6, fileA, "after2"),
    ];
    // A budget of 14 characters: the two nearest before it fit (7 + 7), the third and both after it do not.
    const shown = readAroundForModel({ collection, runtimeConfig, passage: anchor(4, 4, "anchor"), chunks, before: 3, after: 2, maxTextChars: 14 });
    assert.ok(shown.ok);
    assert.deepEqual(shown.result.before, [{ content: "before2" }, { content: "before3" }], "in file order, whole texts");
    assert.deepEqual(shown.result.after, []);
    assert.equal(shown.result.omittedBefore, 1);
    assert.equal(shown.result.omittedAfter, 2);
    assert.equal(shown.result.note, "1 more passage was left out before it to keep the result small. 2 more passages were left out after it to keep the result small.");
  });

  it("carries the location and the OCR mark of a neighbour, as the search's passages do", () => {
    const chunks = [
      chunk(1, fileA, "c1", { pageNumber: 2 }),
      chunk(2, fileA, "c2"),
      chunk(3, fileA, "c3", { ocr: true, ocrConfidence: 61.4 }),
    ];
    const shown = readAroundForModel({ collection, runtimeConfig, passage: anchor(2, 2, "c2"), chunks, before: 1, after: 1 });
    assert.ok(shown.ok);
    assert.deepEqual(shown.result.before, [{ location: "page 2", content: "c1" }]);
    assert.deepEqual(shown.result.after, [{ content: "c3", ocr: true, ocrConfidence: 61 }]);
  });
});

/**
 * The file name the three tools give one file, from what the index really stores.
 *
 * The indexer writes each chunk's `metadata.sourcePath` as the absolute file path it walked
 * (`sourcePath: filePath` in loadFileDocuments, src/ingestion/pipeline.ts) — backslashes and a drive letter on a
 * Windows server, forward slashes on a Linux one — and a chunk copied by an incremental re-index keeps the path of
 * the build that last read its file. The document list names the same file relative to the collection's folder
 * (`listCollectionFiles`), and the search's `file` is what /retrieve puts on a source. So these tests run on a real
 * temp folder, on this machine's own separators, and compare the three names for one stored path.
 */
describe("the file name the tools give one stored chunk", () => {
  // The query embedding is stubbed: the search here never downloads the built-in model (as test/rag.core.test.ts).
  const EMBEDDING = { embeddingProvider: "builtin" as const, embeddingModel: DEFAULT_BUILTIN_EMBEDDING_MODEL };

  /** The chunks of one file as the index holds them: the absolute path the indexer stored, one chunk index each. */
  const storedChunks = (sourcePath: string, count: number) => Array.from({ length: count }, (unused, chunkIndex) =>
    new Document({ pageContent: `c${chunkIndex}`, metadata: { sourcePath, chunkIndex, documentId: `d:${chunkIndex}` } }));

  /** The name `ragstation_list_documents` gives a file, from the folder the document-list tool reads. */
  const listedName = async (runtimeConfig: ResolvedConfig, collection: { id: string; sourceFolder?: string | null }) => {
    const source = await resolveCollectionSource(runtimeConfig, collection);
    const [file] = await listCollectionFiles(source.folder);
    return file!.name;
  };

  it("names an upload collection's file as the document list does, from the path the indexer stored", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "rag-mcp-path-"));
    try {
      const runtimeConfig: ResolvedConfig = {
        ...config,
        projectRoot: root,
        uploadsDir: path.join(root, "data", "collections"),
        sourceFoldersDir: null,
        retrievalDistanceThreshold: 1,
      };
      const collection = { id: "handbook", displayName: "Handbook", sourceFolder: null };
      mkdirSync(path.join(runtimeConfig.uploadsDir, "handbook"), { recursive: true });
      writeFileSync(path.join(runtimeConfig.uploadsDir, "handbook", "a.md"), "text");
      const stored = path.join(runtimeConfig.uploadsDir, "handbook", "a.md");
      const name = await listedName(runtimeConfig, collection);
      assert.equal(name, "a.md", "the document list names it relative to the collection's folder");

      const chunks = storedChunks(stored, 3);
      const adapter = fakeVectorStoreAdapter({
        count: 3,
        search: [[chunks[1]!, 0.2]],
      });
      const result = await retrieveSources("question", { collectionName: "phys_1", ...EMBEDDING, runtimeConfig, vectorStoreAdapter: adapter });
      const searched = searchResultForModel({ collection, k: 1, result, runtimeConfig });
      assert.equal(searched.passages[0]!.file, name, "the search names it as the document list does");

      const read = readAroundForModel({
        collection, runtimeConfig, chunks,
        passage: parsePassageId(searched.passages[0]!.passageId!)!,
        before: 1, after: 1,
      });
      assert.ok(read.ok);
      assert.equal(read.result.file, name, "the read-around names the same file the search and the list name");
      assert.ok(!JSON.stringify(read.result).includes(runtimeConfig.projectRoot), "and no server path of this machine");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names a folder collection's file inside its server folder, from the path the indexer stored", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "rag-mcp-path-"));
    try {
      const runtimeConfig: ResolvedConfig = {
        ...config,
        projectRoot: root,
        uploadsDir: path.join(root, "data", "collections"),
        sourceFoldersDir: path.join(root, "server-folders"),
        retrievalDistanceThreshold: 1,
      };
      const collection = { id: "hr", displayName: "HR", sourceFolder: "hr" };
      mkdirSync(path.join(runtimeConfig.sourceFoldersDir!, "hr", "policies"), { recursive: true });
      writeFileSync(path.join(runtimeConfig.sourceFoldersDir!, "hr", "policies", "leave.pdf"), "text");
      const stored = path.join(runtimeConfig.sourceFoldersDir!, "hr", "policies", "leave.pdf");
      const name = await listedName(runtimeConfig, collection);
      assert.equal(name, "policies/leave.pdf", "a folder collection's names are relative to the server folders root");

      const chunks = storedChunks(stored, 2);
      const adapter = fakeVectorStoreAdapter({ count: 2, search: [[chunks[0]!, 0.2]] });
      const result = await retrieveSources("question", { collectionName: "phys_1", ...EMBEDDING, runtimeConfig, vectorStoreAdapter: adapter });
      const searched = searchResultForModel({ collection, k: 1, result, runtimeConfig });
      assert.equal(searched.passages[0]!.file, name);

      const read = readAroundForModel({
        collection, runtimeConfig, chunks,
        passage: parsePassageId(searched.passages[0]!.passageId!)!,
        before: 1, after: 1,
      });
      assert.ok(read.ok);
      assert.equal(read.result.file, name, "the read-around names it inside the server folder, like the other two");
      assert.ok(!JSON.stringify(read.result).includes(runtimeConfig.sourceFoldersDir!), "and no server path");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names a chunk whose index came from another machine's root by its file name, and never by that path", async () => {
    // A database copied across machines (a switch, a restored backup) holds chunks whose stored path names the root
    // of the machine that indexed them. This one is a Windows path, so the two platforms read it differently: there
    // it is an absolute path publicSourcePath reduces, here a relative-looking name with backslashes in it.
    const foreign = "C:\\old\\ragstation\\data\\collections\\handbook\\a.md";
    const root = mkdtempSync(path.join(os.tmpdir(), "rag-mcp-path-"));
    try {
      const runtimeConfig: ResolvedConfig = {
        ...config,
        projectRoot: root,
        uploadsDir: path.join(root, "data", "collections"),
        sourceFoldersDir: null,
        retrievalDistanceThreshold: 1,
      };
      const collection = { id: "handbook", displayName: "Handbook", sourceFolder: null };
      const chunks = storedChunks(foreign, 2);
      const adapter = fakeVectorStoreAdapter({ count: 2, search: [[chunks[0]!, 0.2]] });
      const result = await retrieveSources("question", { collectionName: "phys_1", ...EMBEDDING, runtimeConfig, vectorStoreAdapter: adapter });
      const searched = searchResultForModel({ collection, k: 1, result, runtimeConfig });
      assert.equal(searched.passages[0]!.file, "a.md");

      const read = readAroundForModel({
        collection, runtimeConfig, chunks,
        passage: parsePassageId(searched.passages[0]!.passageId!)!,
        before: 1, after: 1,
      });
      assert.ok(read.ok);
      assert.equal(read.result.file, "a.md", "the file's own name, as the document list of this machine gives it");
      assert.ok(!JSON.stringify(read.result).includes("old"), "and no part of that machine's path");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("documentsResultForModel", () => {
  const doc = (name: string, extra: Partial<CollectionFile> = {}): CollectionFile => ({
    name, sizeBytes: 10, modifiedAt: "2026-12-19T00:00:00.000Z", supported: true, ocrNeed: null, ...extra,
  });

  it("gives the documents sorted by file name, each with the four fields and nothing else", () => {
    const shown = documentsResultForModel({ collectionId: "handbook", files: [doc("policies/leave.md"), doc("handbook.pdf")] });
    assert.deepEqual(shown, {
      collectionId: "handbook",
      fileCount: 2,
      documents: [
        { file: "handbook.pdf", sizeBytes: 10, modifiedAt: "2026-12-19T00:00:00.000Z", ocrNeed: null },
        { file: "policies/leave.md", sizeBytes: 10, modifiedAt: "2026-12-19T00:00:00.000Z", ocrNeed: null },
      ],
    }, "no absolute path, no supported flag: the handler lists only what the indexer reads");
  });

  it("folds a file name to one line and bounds it, as the setup samples fold the texts they quote", () => {
    // A folder collection's names carry no rule of their own: quotes stay data, but control characters and the two
    // line separators cannot break the name into lines, and a name cannot grow past the upload limit.
    assert.equal(documentFileName('a"b\nc\u0000d\u2028e'), 'a"b c d e');
    const long = documentFileName("x".repeat(300));
    assert.equal(long.length, MAX_FILE_NAME_CHARS);
    assert.ok(long.endsWith("…"), "cut with an ellipsis");
    const shown = documentsResultForModel({ collectionId: "c", files: [doc("tab\there.md")] });
    assert.equal(shown.documents[0]!.file, "tab here.md", "and the result folds it too");
  });

  it("leaves out documents beyond the bound and counts them, as the search result does with its text budget", () => {
    assert.equal(MAX_LISTED_DOCUMENTS, 200);
    const files = ["a", "b", "c", "d"].map((name) => doc(`${name}.md`));
    const shown = documentsResultForModel({ collectionId: "c", files, maxDocuments: 2 });
    assert.deepEqual(shown.documents.map((entry) => entry.file), ["a.md", "b.md"], "sorted, the first two");
    assert.equal(shown.fileCount, 4, "the total beyond the bound");
    assert.equal(shown.omittedDocuments, 2);
    assert.equal(shown.note, "2 more documents were left out to keep the result small; the list is sorted by file name.");
  });

  it("says when the collection holds no documents, and passes the OCR knowledge through", () => {
    const empty = documentsResultForModel({ collectionId: "c", files: [] });
    assert.deepEqual(empty, { collectionId: "c", fileCount: 0, documents: [], note: "The collection holds no documents yet." });
    const shown = documentsResultForModel({ collectionId: "c", files: [doc("scan.png", { ocrNeed: "image_file" })] });
    assert.equal(shown.documents[0]!.ocrNeed, "image_file");
  });
});

describe("quotedAdminText", () => {
  it("quotes an administrator's text on one line, bounded", () => {
    assert.equal(quotedAdminText("Tax\nrulings\u2028 \"2025\"\u0007", 100), JSON.stringify('Tax rulings "2025"'));
    assert.equal(quotedAdminText("abcdefghij", 5), JSON.stringify("abcd…"));
    assert.equal(quotedAdminText("  ", 5), '""');
  });
});

describe("toolError", () => {
  it("gives the API's code with a fixed sentence and the request id; the audit row keeps the API's message", () => {
    const failure = toolError(new HttpError(404, "COLLECTION_NOT_READY", "Collection has no active indexed version yet."), context);
    assert.deepEqual(failure, {
      code: "COLLECTION_NOT_READY",
      statusCode: 404,
      text: "COLLECTION_NOT_READY: The collection has no index yet, so it cannot be searched. Its owner must add documents and index it. (request id req-1)",
      auditMessage: "Collection has no active indexed version yet.",
    });
  });

  it("says when to try again for a passing overload", () => {
    const busy = toolError(new RagQueryError("MODEL_BACKPRESSURE", "The server is busy.", 503, undefined, { retryAfterSeconds: 12 }), context);
    assert.equal(busy.text, "MODEL_BACKPRESSURE: The server is busy. Try again in 12 seconds. (request id req-1)");
    const indexing = toolError(new HttpError(503, "COLLECTION_INDEXING", "Indexing."), context);
    assert.equal(indexing.text, "COLLECTION_INDEXING: The collection is being indexed for the first time and cannot be searched yet. Try again later. (request id req-1)");
  });

  it("never passes an error's own message to the model", () => {
    const leaky = toolError(new RagQueryError("EMBEDDING_DIMENSION_MISMATCH", "Model bge-m3 at http://10.1.1.1 gives 1024 dimensions, phys_9 has 768.", 500), context);
    assert.equal(leaky.text, "EMBEDDING_DIMENSION_MISMATCH: The collection's index does not fit its embedding model, so it cannot be searched. Its owner must re-index it. (request id req-1)");
    const unknown = toolError(new HttpError(409, "COLLECTION_INDEX_ALREADY_RUNNING", "Job j1 runs on /data/x."), context);
    assert.equal(unknown.text, "COLLECTION_INDEX_ALREADY_RUNNING: The search failed on the server. (request id req-1)");
  });

  it("carries the reason of a refused metadata filter, the one message worded for the caller", () => {
    // The one code whose message the model is given: it is built from the caller's own filter ("metadata.year.gte
    // must be a number"), so it can never name a service or an index — and it names the condition to change.
    const refused = toolError(new HttpError(400, "INVALID_METADATA_FILTER", "metadata.year.gte must be a number."), context);
    assert.deepEqual(refused, {
      code: "INVALID_METADATA_FILTER",
      statusCode: 400,
      text: "INVALID_METADATA_FILTER: The `metadata` filter is not valid, so nothing was searched. Change what the reason names and search again: metadata.year.gte must be a number. (request id req-1)",
      auditMessage: "metadata.year.gte must be a number.",
    });
    // The re-index error of a collection the filter predates: only its owner can act on it, so the sentence says
    // what the owner must do; the API's own message stays out of it, as it stays out of every other code's.
    const reindex = toolError(new RagQueryError("METADATA_FILTER_NEEDS_REINDEX", "This collection was indexed before metadata filtering existed, so its metadata cannot be searched. Re-index this collection to use metadata filters.", 409), context);
    assert.equal(reindex.statusCode, 409);
    assert.equal(reindex.text, "METADATA_FILTER_NEEDS_REINDEX: This collection was indexed before metadata filtering existed, so a search with a `metadata` filter cannot read it. Its owner must re-index the collection; then search again with the filter. (request id req-1)");
    assert.equal(reindex.auditMessage, "This collection was indexed before metadata filtering existed, so its metadata cannot be searched. Re-index this collection to use metadata filters.");
  });

  it("names what failed in the fallback sentence for a tool that is not a search", () => {
    const failure = toolError(new Error("ENOENT: no such file"), context, "document list");
    assert.equal(failure.text, "INTERNAL_ERROR: The document list failed on the server. (request id req-1)");
    assert.equal(toolError(new Error("collection list read failed"), context, "collection list").text, "INTERNAL_ERROR: The collection list failed on the server. (request id req-1)");
    assert.equal(toolError(new Error("ENOENT"), context).text, "INTERNAL_ERROR: The search failed on the server. (request id req-1)", "and the search keeps its own wording");
  });

  it("words the codes a non-search tool shares with the search for that tool, not the search's", () => {
    // The shared table is the search's; the document list and the read answer the codes they share with it in
    // their own words (TOOL_ERROR_TEXT_BY_TOOL), so no sentence tells them they cannot search.
    const documents = toolError(new HttpError(404, "COLLECTION_NOT_FOUND", "The key's collection cannot be read."), context, "document list");
    assert.equal(documents.text, "COLLECTION_NOT_FOUND: This access key cannot list that collection's documents, or it does not exist. (request id req-1)");
    const notFound = toolError(new HttpError(404, "COLLECTION_NOT_FOUND", "Collection not found"), context, "passage read");
    assert.equal(notFound.text, "COLLECTION_NOT_FOUND: This access key cannot read that collection's passages, or it does not exist. (request id req-1)");
    const forbidden = toolError(new HttpError(403, "COLLECTION_FORBIDDEN", "Collection access forbidden"), context, "passage read");
    assert.equal(forbidden.text, "COLLECTION_FORBIDDEN: This access key cannot read that collection's passages, or it does not exist. (request id req-1)");
    const notReady = toolError(new HttpError(404, "COLLECTION_NOT_READY", "Collection has no active indexed version yet."), context, "passage read");
    assert.equal(notReady.text, "COLLECTION_NOT_READY: The collection has no index yet, so there are no passages to read around. Its owner must add documents and index it. (request id req-1)");
    const indexing = toolError(new HttpError(503, "COLLECTION_INDEXING", "Indexing."), context, "passage read");
    assert.equal(indexing.text, "COLLECTION_INDEXING: The collection is being indexed for the first time and has no passages to read around yet. Try again later. (request id req-1)");
    // A code the read does not word for itself keeps the shared sentence (already neutral), and the search keeps
    // its own wording for all of them (pinned above).
    assert.equal(toolError(new HttpError(503, "COLLECTION_STORAGE_INCONSISTENT", "lost"), context, "passage read").text,
      "COLLECTION_STORAGE_INCONSISTENT: The collection's index cannot be read right now. Try again later. (request id req-1)");
    assert.equal(toolError(new HttpError(404, "COLLECTION_NOT_READY", "Collection has no active indexed version yet."), context).text,
      "COLLECTION_NOT_READY: The collection has no index yet, so it cannot be searched. Its owner must add documents and index it. (request id req-1)");
  });

  it("keeps an internal error's own text out of the audit row too", () => {
    const failure = toolError(new Error("ENOENT: /home/someone/data/registry.sqlite"), context);
    assert.deepEqual(failure, {
      code: "INTERNAL_ERROR",
      statusCode: 500,
      text: "INTERNAL_ERROR: The search failed on the server. (request id req-1)",
      auditMessage: undefined,
    });
  });
});
