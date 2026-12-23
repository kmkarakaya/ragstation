import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_RETRIEVAL_K } from "../src/config.js";
import { MAX_PASSAGE_RANGE_CHUNKS } from "../src/mcp/toolResults.js";
import { buildNeighbourContext, joinOverlapping, NEIGHBOUR_WINDOW_MAX, NEIGHBOUR_WINDOW_MIN, neighbourChunkIndexes } from "../src/neighbours.js";
import type { RagSource } from "../src/rag.js";

const src = (sourcePath: string, chunkIndex: number, content: string, extra: Record<string, unknown> = {}): RagSource => ({
  sourcePath,
  chunkIndex,
  content,
  ...extra,
});

/** The chunks the real loader fetches for these found passages: the indexes within `window` of one of them. */
const around = (found: RagSource[], window: number): RagSource[] =>
  neighbourChunkIndexes(found, window).map((chunkIndex) => src("a", chunkIndex, `chunk ${chunkIndex}`));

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
    // A search issues a passageId for the range of the block its passage sits in, so the bound the read-around tool
    // allows (MAX_PASSAGE_RANGE_CHUNKS) must be the widest block the real code makes. The widest one is the most
    // passages of one file (MAX_RETRIEVAL_K, the largest k) at the widest gap that bridges them into a single
    // block, with the widest window (NEIGHBOUR_WINDOW_MAX) merged onto each end of the run.
    const widest = (found: RagSource[], window: number) => {
      const built = buildNeighbourContext({ found, neighbours: around(found, window), window, remainingChars: null });
      const ranges = built.blockRanges.filter((range): range is { start: number; end: number } => range !== null);
      return Math.max(...ranges.map((range) => range.end - range.start + 1));
    };
    const spaced = (count: number, gap: number) =>
      Array.from({ length: count }, (_, rank) => src("a", 100 + rank * gap, `found ${100 + rank * gap}`));

    // Consecutive found chunks: their own count plus the window on each end.
    const consecutive = spaced(MAX_RETRIEVAL_K, 1);
    assert.equal(widest(consecutive, NEIGHBOUR_WINDOW_MAX), MAX_RETRIEVAL_K + 2 * NEIGHBOUR_WINDOW_MAX);
    // Spaced at the widest gap that still bridges (2 * window + 1): every passage joins the one block, so the
    // widest real range is k * (2 * window + 1) — exactly the bound, and no real id is wider than it.
    const bridging = 2 * NEIGHBOUR_WINDOW_MAX + 1;
    const worst = spaced(MAX_RETRIEVAL_K, bridging);
    assert.equal(widest(worst, NEIGHBOUR_WINDOW_MAX), MAX_PASSAGE_RANGE_CHUNKS, "the widest real range is exactly the bound the tool allows");
    // The same, one window narrower: its own widest bridging gap, so a narrower window cannot ask for more.
    assert.equal(widest(spaced(MAX_RETRIEVAL_K, 2 * (NEIGHBOUR_WINDOW_MAX - 1) + 1), NEIGHBOUR_WINDOW_MAX - 1), MAX_RETRIEVAL_K * (2 * (NEIGHBOUR_WINDOW_MAX - 1) + 1));
    // One chunk wider than the bridging gap: two blocks, each the window plus the passage itself.
    assert.equal(widest(spaced(MAX_RETRIEVAL_K, bridging + 1), NEIGHBOUR_WINDOW_MAX), 2 * NEIGHBOUR_WINDOW_MAX + 1);

    // Every window, every gap up to and past the widest bridging one, the most passages of one file: none is wider.
    for (let window = NEIGHBOUR_WINDOW_MIN; window <= NEIGHBOUR_WINDOW_MAX; window += 1) {
      for (let gap = 1; gap <= 2 * window + 2; gap += 1) {
        const width = widest(spaced(MAX_RETRIEVAL_K, gap), window);
        assert.ok(width <= MAX_PASSAGE_RANGE_CHUNKS, `window ${window}, gap ${gap}: a block of ${width} chunks`);
      }
    }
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

  it("carries the record of a JSON passage into its context block", () => {
    const found = [src("a", 5, "record five", { recordId: "five" })];
    const built = buildNeighbourContext({ found, neighbours: [], window: 1, remainingChars: null });
    assert.equal(built.blocks.length, 1);
    assert.equal(built.blocks[0]!.recordId, "five");
  });

  it("keeps the chunks of one long record in its own block, with the record's id", () => {
    const found = [src("a", 1, "first half of a long record", { recordId: "long" })];
    const built = buildNeighbourContext({
      found,
      neighbours: [
        src("a", 0, "the short record before", { recordId: "before" }),
        src("a", 2, "second half of a long record", { recordId: "long" }),
      ],
      window: 1,
      remainingChars: null,
    });
    assert.equal(built.added, 1, "only the chunk of the same record is added");
    assert.equal(built.blocks.length, 1);
    assert.equal(built.blocks[0]!.content, "first half of a long record\nsecond half of a long record");
    assert.equal(built.blocks[0]!.recordId, "long");
    assert.deepEqual(built.blockRanges, [{ start: 1, end: 2 }]);
  });

  it("never merges the chunk of another record into a JSON passage's block", () => {
    const found = [src("a", 5, "the text of record five", { recordId: "five" })];
    const built = buildNeighbourContext({
      found,
      neighbours: [src("a", 4, "the text of record four", { recordId: "four" }), src("a", 6, "the text of record six", { recordId: "six" })],
      window: 1,
      remainingChars: null,
    });
    assert.equal(built.added, 0, "the neighbouring chunks are other records, not this passage continued");
    assert.equal(built.blocks.length, 1);
    assert.equal(built.blocks[0]!.content, "the text of record five");
    assert.equal(built.blocks[0]!.recordId, "five");
    assert.deepEqual(built.ranges, [null]);
  });

  it("keeps two found records of one file in their own blocks", () => {
    const found = [src("a", 41, "the text of record 41", { recordId: "41" }), src("a", 42, "the text of record 42", { recordId: "42" })];
    const built = buildNeighbourContext({ found, neighbours: [], window: 1, remainingChars: null });
    assert.equal(built.blocks.length, 2);
    assert.deepEqual(built.blocks.map((block) => [block.chunkIndex, block.recordId, block.content]), [
      [41, "41", "the text of record 41"],
      [42, "42", "the text of record 42"],
    ]);
    assert.deepEqual(built.ranges, [null, null]);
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
