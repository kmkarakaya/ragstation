import type { RagSource } from "./rag.js";

/** Chunks on each side of a found passage (collection field neighbourWindow; null = the default). */
export const NEIGHBOUR_WINDOW_DEFAULT = 1;
export const NEIGHBOUR_WINDOW_MIN = 1;
export const NEIGHBOUR_WINDOW_MAX = 3;

/** Shorter common text is not treated as chunk overlap (it could be a chance match such as one letter). */
const MIN_OVERLAP_CHARS = 10;

type IndexedSource = RagSource & { sourcePath: string; chunkIndex: number };

function isIndexed(source: RagSource): source is IndexedSource {
  return typeof source.sourcePath === "string" && Number.isInteger(source.chunkIndex);
}

function keyOf(sourcePath: string, chunkIndex: number): string {
  return JSON.stringify([sourcePath, chunkIndex]);
}

/** The chunkIndex values within `window` of each found passage (>= 0, not found themselves); unique, ascending. */
export function neighbourChunkIndexes(found: RagSource[], window: number): number[] {
  const own = new Set(found.filter(isIndexed).map((source) => source.chunkIndex));
  const wanted = new Set<number>();
  for (const source of found) {
    if (!isIndexed(source)) continue;
    for (let distance = 1; distance <= window; distance += 1) {
      for (const index of [source.chunkIndex - distance, source.chunkIndex + distance]) {
        if (index >= 0 && !own.has(index)) wanted.add(index);
      }
    }
  }
  return [...wanted].sort((left, right) => left - right);
}

/**
 * Joins b after a. Neighbouring chunks share their overlap: when the end of a equals the start of b (at least
 * MIN_OVERLAP_CHARS characters, the longest such part), it is written once. Without one: a, a line break, b.
 */
export function joinOverlapping(a: string, b: string): string {
  for (let length = Math.min(a.length, b.length); length >= MIN_OVERLAP_CHARS; length -= 1) {
    if (a.endsWith(b.slice(0, length))) return a + b.slice(length);
  }
  return `${a}\n${b}`;
}

type Entry = { source: IndexedSource; rank: number | null };

/**
 * Two chunks may become one block only while they are the same passage continued: for a JSON record file the chunk
 * after a record is the *next* record, which is another passage, not more of this one. Every other format leaves
 * `recordId` undefined on every chunk, so this never fires for them.
 */
function samePassage(left: IndexedSource, right: IndexedSource): boolean {
  return left.recordId === right.recordId;
}

/** One context block from a run of consecutive chunks of one file (rank null = an added neighbour). */
function blockOf(run: Entry[]): { block: RagSource; rank: number } {
  const best = run
    .filter((entry): entry is { source: IndexedSource; rank: number } => entry.rank !== null)
    .sort((left, right) => left.rank - right.rank)[0]!;
  if (run.length === 1) return { block: best.source, rank: best.rank };
  const first = run[0]!.source;
  const last = run[run.length - 1]!.source;
  let content = first.content;
  for (const entry of run.slice(1)) content = joinOverlapping(content, entry.source.content);
  const block: RagSource = {
    documentId: best.source.documentId,
    sourcePath: best.source.sourcePath,
    sourceType: best.source.sourceType,
    chunkIndex: best.source.chunkIndex,
    content,
  };
  if (first.pageNumber !== undefined) {
    block.pageNumber = first.pageNumber;
    const end = Math.max(...run.map((entry) => entry.source.pageEnd ?? entry.source.pageNumber ?? first.pageNumber!));
    if (end > first.pageNumber) block.pageEnd = end;
  }
  if (first.rowStart !== undefined) {
    block.rowStart = first.rowStart;
    const rowEnd = last.rowEnd ?? last.rowStart;
    if (rowEnd !== undefined) block.rowEnd = rowEnd;
  }
  // A run never mixes two records, so this is the record the whole block is from.
  if (best.source.recordId !== undefined) block.recordId = best.source.recordId;
  // A block reads as one place: the slide, sheet and section of its best passage.
  if (best.source.slideNumber !== undefined) block.slideNumber = best.source.slideNumber;
  if (best.source.sheet !== undefined) block.sheet = best.source.sheet;
  if (best.source.section !== undefined) block.section = best.source.section;
  const ocrParts = run.map((entry) => entry.source).filter((source) => source.ocr === true);
  if (ocrParts.length > 0) {
    block.ocr = true;
    const confidences = ocrParts.map((source) => source.ocrConfidence).filter((confidence): confidence is number => typeof confidence === "number");
    if (confidences.length > 0) block.ocrConfidence = Math.min(...confidences);
  }
  return { block, rank: best.rank };
}

/**
 * The context for the chat LLM: the found passages (best first) with their neighbouring chunks in the same file.
 * Neighbours are added nearest first (distance 1 for every found passage, then distance 2, ...), the one before
 * then the one after, only next to a chunk already in, and only while `remainingChars` allows (null = no limit).
 * Consecutive chunks of a file become one block, joined without their overlap, and a block stops where the record
 * changes (a JSON record file's chunks carry `recordId`; two records never become one block). Blocks keep the order
 * of their best found passage. `added` counts the neighbouring chunks added. `ranges` is aligned with `found`: the
 * chunkIndex range of the block that holds each found passage when that block covers more than the passage itself,
 * else null.
 * `blockRanges` is aligned with `blocks`: the first and last chunkIndex of each block (also a block of one
 * passage), null for a found passage without a chunk index.
 */
export function buildNeighbourContext(input: {
  found: RagSource[];
  neighbours: RagSource[];
  window: number;
  remainingChars: number | null;
}): {
  blocks: RagSource[];
  added: number;
  ranges: Array<{ start: number; end: number } | null>;
  blockRanges: Array<{ start: number; end: number } | null>;
} {
  const candidates = new Map<string, IndexedSource>();
  for (const neighbour of input.neighbours) {
    if (isIndexed(neighbour)) candidates.set(keyOf(neighbour.sourcePath, neighbour.chunkIndex), neighbour);
  }
  const included = new Map<string, Entry>();
  const unindexed: Array<{ block: RagSource; rank: number }> = [];
  input.found.forEach((source, rank) => {
    if (isIndexed(source)) included.set(keyOf(source.sourcePath, source.chunkIndex), { source, rank });
    else unindexed.push({ block: source, rank });
  });

  let remaining = input.remainingChars;
  let added = 0;
  for (let distance = 1; distance <= input.window; distance += 1) {
    for (const source of input.found) {
      if (!isIndexed(source)) continue;
      for (const index of [source.chunkIndex - distance, source.chunkIndex + distance]) {
        const key = keyOf(source.sourcePath, index);
        if (included.has(key)) continue;
        const inner = index < source.chunkIndex ? index + 1 : index - 1;
        if (!included.has(keyOf(source.sourcePath, inner))) continue;
        const neighbour = candidates.get(key);
        if (!neighbour) continue;
        // A chunk of another record cannot join this passage's block, so it is not spent on.
        if (!samePassage(source, neighbour)) continue;
        const cost = neighbour.content.length + 6;
        if (remaining !== null && cost > remaining) continue;
        if (remaining !== null) remaining -= cost;
        included.set(key, { source: neighbour, rank: null });
        added += 1;
      }
    }
  }

  const byFile = new Map<string, Entry[]>();
  for (const entry of included.values()) {
    const list = byFile.get(entry.source.sourcePath);
    if (list) list.push(entry);
    else byFile.set(entry.source.sourcePath, [entry]);
  }
  type BlockRange = { start: number; end: number } | null;
  const blocks: Array<{ block: RagSource; rank: number; range: BlockRange }> = unindexed.map((entry) => ({ ...entry, range: null }));
  const ranges: BlockRange[] = input.found.map(() => null);
  const closeRun = (run: Entry[]) => {
    const range = { start: run[0]!.source.chunkIndex, end: run[run.length - 1]!.source.chunkIndex };
    blocks.push({ ...blockOf(run), range });
    if (run.length < 2) return;
    for (const entry of run) {
      if (entry.rank !== null) ranges[entry.rank] = range;
    }
  };
  for (const list of byFile.values()) {
    list.sort((left, right) => left.source.chunkIndex - right.source.chunkIndex);
    let run: Entry[] = [];
    for (const entry of list) {
      const previous = run[run.length - 1];
      if (previous && (!samePassage(previous.source, entry.source) || entry.source.chunkIndex !== previous.source.chunkIndex + 1)) {
        closeRun(run);
        run = [];
      }
      run.push(entry);
    }
    if (run.length > 0) closeRun(run);
  }
  blocks.sort((left, right) => left.rank - right.rank);
  return {
    blocks: blocks.map((entry) => entry.block),
    added,
    ranges,
    blockRanges: blocks.map((entry) => entry.range),
  };
}
