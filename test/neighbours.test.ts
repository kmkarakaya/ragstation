import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_RETRIEVAL_K } from "../src/config.js";
import { MAX_PASSAGE_RANGE_CHUNKS } from "../src/mcp/toolResults.js";
import { buildNeighbourContext, joinOverlapping, NEIGHBOUR_WINDOW_MAX, neighbourChunkIndexes } from "../src/neighbours.js";
import type { RagSource } from "../src/rag.js";

const src = (sourcePath: string, chunkIndex: number, content: string, extra: Record<string, unknown> = {}): RagSource => ({
  sourcePath,
  chunkIndex,
  content,
  ...extra,
});

describe("neighbourChunkIndexes", () => {
  it("lists the indexes around the found ones, excluding the found ones", () => {
    assert.deepEqual(neighbourChunkIndexes([src("a", 5, "x"), src("a", 6, "y")], 1), [4, 7]);
    assert.deepEqual(neighbourChunkIndexes([src("a", 5, "x"), src("a", 6, "y")], 2), [3, 4, 7, 8]);
  });

  it("stays at 0 and does not fail on a source without a chunkIndex", () => {
    assert.deepEqual(neighbourChunkIndexes([src("a", 0, "x")], 1), [1]);
    assert.deepEqual(neighbourChunkIndexes([{ content: "no index" }], 1), []);
  });
});

describe("joinOverlapping", () => {
  it("writes the shared overlap once", () => {
    assert.equal(joinOverlapping("one two three four five", "three four five six"), "one two three four five six");
  });

  it("uses a line break when the overlap is shorter than 10 characters", () => {
    assert.equal(joinOverlapping("apple", "elephant"), "apple\nelephant");
  });

  it("takes the longest common part, so one fully inside the other is not written twice", () => {
    assert.equal(joinOverlapping("the quick brown fox jumps", "brown fox jumps"), "the quick brown fox jumps");
  });
});

describe("buildNeighbourContext", () => {
  it("ignores a neighbour of another file", () => {
    const found = [src("a", 5, "text of a5")];
    const built = buildNeighbourContext({ found, neighbours: [src("b", 6, "text of b6")], window: 1, remainingChars: null });
    assert.equal(built.added, 0);
    assert.equal(built.blocks.length, 1);
    assert.equal(built.blocks[0]!.content, "text of a5");
  });

  it("makes one block from consecutive found chunks of the same file", () => {
    const found = [src("a", 42, "text 42"), src("a", 41, "text 41")];
    const built = buildNeighbourContext({ found, neighbours: [], window: 1, remainingChars: null });
    assert.equal(built.added, 0);
    assert.equal(built.blocks.length, 1);
    assert.equal(built.blocks[0]!.content, "text 41\ntext 42");
  });

  it("adds nothing within a zero budget and keeps the found passages as they are", () => {
    const found = [src("a", 5, "a5"), src("b", 9, "b9")];
    const built = buildNeighbourContext({
      found,
      neighbours: [src("a", 4, "a4"), src("b", 10, "b10")],
      window: 1,
      remainingChars: 0,
    });
    assert.equal(built.added, 0);
    assert.deepEqual(built.blocks, found);
  });

  it("adds distance-1 neighbours of both files first and no distance-2 ones within the budget", () => {
    const found = [src("a", 5, "a5"), src("b", 9, "b9")];
    const neighbours = [src("a", 4, "a4"), src("a", 3, "a3"), src("b", 10, "b10")];
    // Enough for exactly two neighbours (a4 and b10), not a third (a3 or b11 if it existed).
    const budget = 2 * (3 + 6) + 1;
    const built = buildNeighbourContext({ found, neighbours, window: 2, remainingChars: budget });
    assert.equal(built.added, 2);
    // The two neighbours merge into the blocks of their runs, in the order of their best found passage.
    assert.deepEqual(
      built.blocks.map((block) => [block.sourcePath, block.chunkIndex, block.content]),
      [
        ["a", 5, "a4\na5"],
        ["b", 9, "b9\nb10"],
      ],
    );
  });

  it("adds both neighbours of one found passage even though each touches the other one", () => {
    const found = [src("a", 41, "found 41")];
    const built = buildNeighbourContext({
      found,
      neighbours: [src("a", 40, "before 40"), src("a", 42, "answer 42")],
      window: 1,
      remainingChars: null,
    });
    assert.equal(built.added, 2);
    assert.equal(built.blocks.length, 1);
    assert.equal(built.blocks[0]!.content, "before 40\nfound 41\nanswer 42");
  });

  it("never merges more chunks into one block than a passageId can name", () => {
    // The widest block one search can make: its most passages (MAX_RETRIEVAL_K, the largest k) in one file, one
    // after another, with the widest window (NEIGHBOUR_WINDOW_MAX) merged onto each end. A search issues a
    // passageId for the range of the block its passage sits in, so this is the widest range that id must carry:
    // the read-around tool refuses a wider one (MAX_PASSAGE_RANGE_CHUNKS), and this is why that is not too tight.
    const found = Array.from({ length: MAX_RETRIEVAL_K }, (_, rank) => src("a", 10 + rank, `found ${10 + rank}`));
    const neighbours = [
      ...Array.from({ length: NEIGHBOUR_WINDOW_MAX }, (_, distance) => src("a", 10 - NEIGHBOUR_WINDOW_MAX + distance, `before ${distance}`)),
      ...Array.from({ length: NEIGHBOUR_WINDOW_MAX }, (_, distance) => src("a", 10 + MAX_RETRIEVAL_K + distance, `after ${distance}`)),
    ];
    const built = buildNeighbourContext({ found, neighbours, window: NEIGHBOUR_WINDOW_MAX, remainingChars: null });
    const ranges = built.blockRanges.filter((range): range is { start: number; end: number } => range !== null);
    const widest = Math.max(...ranges.map((range) => range.end - range.start + 1));
    assert.equal(built.added, 2 * NEIGHBOUR_WINDOW_MAX);
    assert.equal(widest, MAX_PASSAGE_RANGE_CHUNKS, "the widest real range is exactly the bound the tool allows");
  });

  it("keeps blocks in the order of their best found passage", () => {
    const found = [src("b", 10, "b10"), src("a", 3, "a3")];
    const built = buildNeighbourContext({ found, neighbours: [src("a", 4, "a4")], window: 1, remainingChars: null });
    assert.equal(String(built.blocks[0]!.sourcePath), "b");
    assert.equal(built.blocks.length, 2);
  });

  it("covers the pages of the run in one block", () => {
    const found = [src("a", 5, "a5", { pageNumber: 3 })];
    const built = buildNeighbourContext({
      found,
      neighbours: [src("a", 6, "a6", { pageNumber: 4 })],
      window: 1,
      remainingChars: null,
    });
    assert.equal(built.blocks.length, 1);
    assert.equal(built.blocks[0]!.pageNumber, 3);
    assert.equal(built.blocks[0]!.pageEnd, 4);
  });

  it("marks a merged block as OCR when any of its chunks came from OCR, with the lowest confidence", () => {
    const built = buildNeighbourContext({
      found: [src("a", 5, "a5", { ocr: true, ocrConfidence: 91 })],
      neighbours: [src("a", 6, "a6", { ocr: true, ocrConfidence: 68 })],
      window: 1,
      remainingChars: null,
    });
    assert.equal(built.blocks[0]!.ocr, true);
    assert.equal(built.blocks[0]!.ocrConfidence, 68);
  });

  it("reports the chunk range of the block that holds each found passage", () => {
    const built = buildNeighbourContext({
      found: [src("a", 41, "found 41")],
      neighbours: [src("a", 40, "before 40"), src("a", 42, "answer 42")],
      window: 1,
      remainingChars: null,
    });
    assert.deepEqual(built.ranges, [{ start: 40, end: 42 }]);
  });

  it("reports null for a passage that went alone", () => {
    const built = buildNeighbourContext({
      found: [src("a", 5, "a5"), src("b", 9, "b9")],
      neighbours: [src("a", 4, "a4")],
      window: 1,
      remainingChars: null,
    });
    assert.deepEqual(built.ranges, [{ start: 4, end: 5 }, null]);
  });

  it("gives found passages joined to each other the same range", () => {
    const built = buildNeighbourContext({
      found: [src("a", 41, "text 41"), src("a", 42, "text 42")],
      neighbours: [],
      window: 1,
      remainingChars: null,
    });
    assert.deepEqual(built.ranges, [{ start: 41, end: 42 }, { start: 41, end: 42 }]);
  });
});

describe("buildNeighbourContext blockRanges", () => {
  it("is aligned with the blocks (best found passage first), also for a passage that went alone", () => {
    const built = buildNeighbourContext({
      found: [src("b", 10, "b10 text"), src("a", 3, "a3 text")],
      neighbours: [src("a", 4, "a4 text")],
      window: 1,
      remainingChars: null,
    });
    assert.deepEqual(built.blocks.map((block) => block.sourcePath), ["b", "a"]);
    assert.deepEqual(built.blockRanges, [{ start: 10, end: 10 }, { start: 3, end: 4 }]);
  });

  it("is null for a found passage without a chunk index", () => {
    const built = buildNeighbourContext({
      found: [{ content: "no index" }, src("a", 3, "a3 text")],
      neighbours: [],
      window: 1,
      remainingChars: null,
    });
    assert.deepEqual(built.blockRanges, [null, { start: 3, end: 3 }]);
  });
});
