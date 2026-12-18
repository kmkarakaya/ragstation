import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Document } from "@langchain/core/documents";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import { OCR_LANGUAGE_DATA_VARIANT } from "../ocr/settings.js";

/**
 * Version of how files become chunks: the loaders (pipeline.ts), text normalization and the splitter below.
 * Recorded in the index snapshot; an incremental re-index copies chunks only from an index built with the same
 * version. Raise it whenever a change would turn the same file into different chunks or metadata.
 */
export const INDEX_FORMAT_VERSION = 4;

/**
 * Packages whose code turns a file into chunks: the splitter, the LangChain loaders and the parsers behind them.
 * Their installed versions are part of the index format fingerprint, so a dependency upgrade (which may change how
 * a PDF or DOCX is read) makes the next re-index rebuild everything instead of copying old chunks.
 */
export const CHUNK_SHAPING_PACKAGES = [
  "@langchain/textsplitters",
  "@langchain/classic",
  "pdf-parse",
  "mammoth",
  "word-extractor",
  "turndown",
  "turndown-plugin-gfm",
  "@mixmark-io/domino",
  "d3-dsv",
  "read-excel-file",
  "jszip",
  "@xmldom/xmldom",
] as const;

const requireFromHere = createRequire(import.meta.url);

/** The installed version of a package ("unknown" when it cannot be found). */
export function installedPackageVersion(name: string): string {
  try {
    return (requireFromHere(`${name}/package.json`) as { version?: string }).version ?? "unknown";
  } catch {
    // Packages with an "exports" map may hide package.json: walk up from the resolved entry point instead.
  }
  try {
    let dir = path.dirname(requireFromHere.resolve(name));
    for (;;) {
      const file = path.join(dir, "package.json");
      if (fs.existsSync(file)) {
        const pkg = JSON.parse(fs.readFileSync(file, "utf8")) as { name?: string; version?: string };
        if (pkg.name === name) return pkg.version ?? "unknown";
      }
      const parent = path.dirname(dir);
      if (parent === dir) return "unknown";
      dir = parent;
    }
  } catch {
    return "unknown";
  }
}

let fingerprint: string | null = null;

/**
 * INDEX_FORMAT_VERSION plus the installed versions of CHUNK_SHAPING_PACKAGES, e.g.
 * "1;@langchain/textsplitters@1.0.1;…". Recorded in the index snapshot; incremental re-index copies chunks only from
 * an index with the same fingerprint.
 */
export function indexFormatFingerprint(options: { ocr?: boolean } = {}): string {
  fingerprint ??= [String(INDEX_FORMAT_VERSION), ...CHUNK_SHAPING_PACKAGES.map((name) => `${name}@${installedPackageVersion(name)}`)].join(";");
  // tesseract.js only shapes chunks while OCR is on. It is therefore not in CHUNK_SHAPING_PACKAGES: adding it there
  // would rebuild every existing index, including collections that never use OCR. With OCR on, its version is part
  // of the fingerprint because a recognizer upgrade can change the text of scanned pages. tesseract.js-core (the
  // WASM engine) has its own version range, and the language data variant is chosen in src/ocr.
  return options.ocr
    ? [
      fingerprint,
      `tesseract.js@${installedPackageVersion("tesseract.js")}`,
      `tesseract.js-core@${installedPackageVersion("tesseract.js-core")}`,
      `tessdata@${OCR_LANGUAGE_DATA_VARIANT}`,
    ].join(";")
    : fingerprint;
}

/**
 * The OCR part of a fingerprint: the three tesseract entries indexFormatFingerprint({ ocr: true }) appends, at the
 * end and in this order. Anything after them is not part of it.
 */
const OCR_FINGERPRINT_PART = /;tesseract\.js@[^;]*;tesseract\.js-core@[^;]*;tessdata@[^;]*$/;

/**
 * A fingerprint with its OCR part taken off, for comparing two indexes built with OCR on and off (the incremental
 * re-index does that when only the OCR settings changed: the tesseract versions shape nothing a copied chunk has).
 * A fingerprint that ends with something else (an upgraded reader behind the OCR part) is left as it is, so it does
 * not compare equal to another one. Undefined stays undefined, so a snapshot without a fingerprint is still
 * rebuilt fully.
 */
export function fingerprintWithoutOcrPart(fingerprint: string | undefined): string | undefined {
  return fingerprint === undefined ? undefined : fingerprint.replace(OCR_FINGERPRINT_PART, "");
}

export type ChunkingOptions = { chunkSize: number; chunkOverlap: number };

/** Document metadata that only guides chunking; chunks do not keep it. */
const CHUNKING_ONLY_METADATA = ["chunking", "pageStartLines", "ocrPageInfo", "rowNumbers"] as const;

/**
 * Splits documents into chunks (in this thread; the parsing worker runs the same function), by each document's
 * `chunking` mode (see formats.ts):
 * - "text": the recursive character splitter.
 * - "markdown": the same splitter with Markdown separators (headings first); each chunk gets `section`.
 * - "rows": whole rows grouped up to the chunk size; each chunk gets `rowStart` / `rowEnd`.
 * A document with `pageStartLines` (a PDF) gives its chunks `pageNumber` and, across a page break, `pageEnd`.
 * In "text" and "markdown" a piece shorter than a fifth of the chunk size joins its neighbour (absorbShortChunks);
 * "rows" is left as it is.
 */
export async function splitDocumentsInProcess(documents: Document[], options: ChunkingOptions): Promise<Document[]> {
  const chunks: Document[] = [];
  for (const document of documents) {
    const mode = document.metadata.chunking;
    let parts: Document[];
    if (mode === "rows") {
      parts = await splitRows(document, options);
    } else if (mode === "markdown") {
      parts = await splitMarkdown(document, options);
    } else {
      parts = absorbShortChunks(await new RecursiveCharacterTextSplitter(options).splitDocuments([document]), options);
      if (typeof document.metadata.pageStartLines === "string") addPages(document.metadata.pageStartLines, parts, document.metadata.ocrPageInfo);
    }
    for (const part of parts) {
      for (const key of CHUNKING_ONLY_METADATA) delete part.metadata[key];
      chunks.push(part);
    }
  }
  return chunks;
}

/** The first line of a chunk (1-based) in its document, from the splitter's `loc.lines`. */
function chunkLines(chunk: Document): { from: number; to: number } | undefined {
  const lines = (chunk.metadata.loc as { lines?: { from?: unknown; to?: unknown } } | undefined)?.lines;
  return typeof lines?.from === "number" && typeof lines.to === "number" ? { from: lines.from, to: lines.to } : undefined;
}

/**
 * Joins pieces that add less than a fifth of `chunkSize` to a neighbour, because they make poor search hits:
 * - A short piece (a heading or an intro line the splitter left next to a paragraph too long to fit) goes in front of
 *   the next one, and the result, if still short, keeps going; a short last piece goes after the one before it; a
 *   lone short piece stays.
 * - A piece that is mostly the previous piece's overlap (the tail of a long line or paragraph, which repeats the end
 *   of the piece before it) goes after that piece, its overlap written once.
 * A merged chunk can be longer than `chunkSize` (up to about 1.6 times when all of these meet). It keeps the first
 * piece's metadata, with `loc.lines` spanning both. Pure: `parts` is not changed.
 */
function absorbShortChunks(parts: Document[], options: ChunkingOptions): Document[] {
  const limit = options.chunkSize / 5;
  const join = (first: Document, second: Document) => joinChunks(first, second, options.chunkOverlap);
  const result: Document[] = [];
  let pending: Document | undefined;
  for (const part of parts) {
    const previous = result.at(-1);
    if (!pending && previous) {
      const overlap = overlapLength(previous, part, options.chunkOverlap);
      if (overlap > 0 && part.pageContent.length - overlap < limit) {
        result[result.length - 1] = join(previous, part);
        continue;
      }
    }
    const current = pending ? join(pending, part) : part;
    pending = current.pageContent.length < limit ? current : undefined;
    if (!pending) result.push(current);
  }
  if (pending) {
    const previous = result.pop();
    result.push(previous ? join(previous, pending) : pending);
  }
  return result;
}

/**
 * How many characters at the start of `second` repeat the end of `first` (the splitter's chunk overlap): the longest
 * end of `first`, at most `chunkOverlap` characters and on word boundaries, that `second` starts with. 0 when the
 * pieces share no line or the splitter had no overlap: then no text is looked for, so a word the document really
 * repeats at the cut ("had had") is kept.
 */
function overlapLength(first: Document, second: Document, chunkOverlap: number): number {
  const linesA = chunkLines(first);
  const linesB = chunkLines(second);
  if (chunkOverlap <= 0 || !linesA || !linesB || linesB.from > linesA.to) return 0;
  const a = first.pageContent;
  const b = second.pageContent;
  for (let length = Math.min(a.length, b.length, chunkOverlap); length > 0; length -= 1) {
    const start = a.length - length;
    if ((start === 0 || /\s/.test(a[start - 1])) && (length === b.length || /\s/.test(b[length])) && a.endsWith(b.slice(0, length))) {
      return length;
    }
  }
  return 0;
}

/**
 * Two consecutive pieces as one: their overlap (overlapLength) is written once; without one they are joined as they
 * stood in the document: a space on the same line, a line break on the next one, a blank line when further apart.
 */
function joinChunks(first: Document, second: Document, chunkOverlap: number): Document {
  const a = first.pageContent;
  const b = second.pageContent;
  const linesA = chunkLines(first);
  const linesB = chunkLines(second);
  const overlap = overlapLength(first, second, chunkOverlap);
  const sameLine = Boolean(linesA && linesB && linesB.from <= linesA.to);
  const text = overlap > 0
    ? a + b.slice(overlap)
    : a + (sameLine ? " " : linesA && linesB && linesB.from === linesA.to + 1 ? "\n" : "\n\n") + b;
  const metadata = { ...first.metadata };
  if (linesA && linesB) metadata.loc = { ...(first.metadata.loc as object), lines: { from: linesA.from, to: linesB.to } };
  return new Document({ pageContent: text, metadata });
}

/** "12:3" pairs (line a page starts on : page number) → the page of a chunk's first and last line. */
function addPages(pageStartLines: string, chunks: Document[], ocrPageInfo?: unknown): void {
  const starts = pageStartLines.split(",")
    .map((pair) => pair.split(":").map(Number))
    .filter(([line, page]) => Number.isInteger(line) && Number.isInteger(page));
  const ocrPages = parseOcrPageInfo(ocrPageInfo);
  const pageAt = (line: number) => {
    let page: number | undefined;
    for (const [start, number] of starts) {
      if (start > line) break;
      page = number;
    }
    return page;
  };
  for (const chunk of chunks) {
    const lines = chunkLines(chunk);
    if (!lines) continue;
    const first = pageAt(lines.from);
    const last = pageAt(lines.to);
    if (first !== undefined) chunk.metadata.pageNumber = first;
    else delete chunk.metadata.pageNumber;
    if (last !== undefined && first !== undefined && last > first) chunk.metadata.pageEnd = last;
    if (first !== undefined) {
      const end = last ?? first;
      const readByOcr = ocrPages.filter((page) => page.page >= first && page.page <= end);
      if (readByOcr.length > 0) {
        chunk.metadata.ocr = true;
        const confidences = readByOcr.map((page) => page.confidence).filter((confidence): confidence is number => typeof confidence === "number");
        // The lowest confidence of the OCR'd pages the chunk touches: a chunk is only as certain as its weakest page.
        if (confidences.length > 0) chunk.metadata.ocrConfidence = Math.min(...confidences);
      }
    }
  }
}

/** `ocrPageInfo` is JSON written by pipeline.joinPages: [{ page, confidence? }]. Invalid metadata is ignored. */
function parseOcrPageInfo(value: unknown): Array<{ page: number; confidence?: number }> {
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const page = (entry as { page?: unknown }).page;
      const confidence = (entry as { confidence?: unknown }).confidence;
      return typeof page === "number" && Number.isInteger(page) && page > 0
        ? [{ page, ...(typeof confidence === "number" && Number.isFinite(confidence) ? { confidence } : {}) }]
        : [];
    });
  } catch {
    return [];
  }
}

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;

/** Heading text without Markdown marks: links keep their text, emphasis and code marks go. */
function plainHeading(text: string): string {
  return text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`]+/g, "").replace(/\s+/g, " ").trim();
}

/**
 * Markdown split at its headings first (outside code fences), then each section on its own with the Markdown
 * splitter, so a chunk never spans two sections and its `section` (the heading path, outermost first, joined with
 * " > ") is the one its text is really under. Its first chunk starts with the heading line. Short pieces join their
 * neighbour only inside their section (absorbShortChunks).
 */
async function splitMarkdown(document: Document, options: ChunkingOptions): Promise<Document[]> {
  const sections: Array<{ path: string | undefined; lines: string[] }> = [{ path: undefined, lines: [] }];
  const stack: Array<{ level: number; title: string }> = [];
  let inFence = false;
  for (const line of document.pageContent.split("\n")) {
    if (FENCE.test(line)) inFence = !inFence;
    const heading = inFence ? null : HEADING.exec(line);
    if (heading) {
      const level = heading[1].length;
      while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop();
      const title = plainHeading(heading[2]);
      if (title) stack.push({ level, title });
      sections.push({ path: stack.length > 0 ? stack.map((entry) => entry.title).join(" > ") : undefined, lines: [] });
    }
    sections[sections.length - 1].lines.push(line);
  }

  const splitter = RecursiveCharacterTextSplitter.fromLanguage("markdown", options);
  const chunks: Document[] = [];
  for (const section of sections) {
    const text = section.lines.join("\n").trim();
    // A heading with nothing under it is not a passage; its title still reaches the sections below it.
    if (!text || (section.lines.filter((line) => line.trim()).length === 1 && HEADING.test(text))) continue;
    const { section: _previous, ...metadata } = document.metadata;
    const parts = await splitter.splitDocuments([new Document({
      pageContent: text,
      metadata: section.path ? { ...metadata, section: section.path } : metadata,
    })]);
    chunks.push(...absorbShortChunks(parts, options));
  }
  return chunks;
}

/**
 * Rows (one per line, `rowNumbers` naming each line's row) grouped into chunks of whole rows up to the chunk size,
 * without overlap. A row longer than the chunk size alone is split like text; its pieces keep its row number.
 */
async function splitRows(document: Document, options: ChunkingOptions): Promise<Document[]> {
  const rows = document.pageContent.split("\n");
  const numbers = String(document.metadata.rowNumbers ?? "").split(",").map(Number);
  const rowNumber = (index: number) => (Number.isInteger(numbers[index]) && numbers[index] >= 1 ? numbers[index] : index + 1);
  const metadata = { ...document.metadata };
  const chunks: Document[] = [];
  const chunk = (text: string, first: number, last: number) => chunks.push(new Document({
    pageContent: text,
    metadata: { ...metadata, rowStart: first, rowEnd: last },
  }));

  let group: string[] = [];
  let groupStart = 0;
  let length = 0;
  const flush = (endIndex: number) => {
    if (group.length > 0) chunk(group.join("\n"), rowNumber(groupStart), rowNumber(endIndex));
    group = [];
    length = 0;
  };
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (!row.trim()) continue;
    if (row.length > options.chunkSize) {
      flush(index - 1);
      const pieces = await new RecursiveCharacterTextSplitter(options).splitText(row);
      for (const piece of pieces) chunk(piece, rowNumber(index), rowNumber(index));
      continue;
    }
    if (group.length > 0 && length + 1 + row.length > options.chunkSize) flush(index - 1);
    if (group.length === 0) groupStart = index;
    group.push(row);
    length += (group.length > 1 ? 1 : 0) + row.length;
  }
  flush(rows.length - 1);
  return chunks;
}

/**
 * The title a chunk is embedded with (EmbeddingGemma's `title:` slot, a first line for other models): the
 * document's own title when it has one (a web page's `<title>`), else the words of its file name; then its sheet
 * and section when it has them. Search then also matches what a passage is about, not only
 * its words; the stored chunk text stays as it is.
 */
export function chunkTitle(metadata: Record<string, unknown>): string | undefined {
  const sourcePath = typeof metadata.sourcePath === "string" ? metadata.sourcePath : undefined;
  const parts = [
    typeof metadata.title === "string" && metadata.title.trim() ? metadata.title.trim() : sourcePath ? readableFileName(sourcePath) : undefined,
    typeof metadata.sheet === "string" && metadata.sheet ? metadata.sheet : undefined,
    typeof metadata.section === "string" && metadata.section ? metadata.section : undefined,
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(" — ") : undefined;
}

/** "employee-handbook.pdf" → "employee handbook": the words of a file name, without its extension. */
function readableFileName(sourcePath: string): string {
  const name = path.basename(sourcePath, path.extname(sourcePath)).replace(/[-_.]+/g, " ").replace(/\s+/g, " ").trim();
  return name || path.basename(sourcePath);
}
