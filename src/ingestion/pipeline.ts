import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Document } from "@langchain/core/documents";
import { normalizeText } from "./transformers/normalizeText.js";
import { FILE_FORMATS, fileFormatFor, type FileFormat, type FileReadOptions, type FileWarning } from "./formats.js";
import { ocrNeedFromFormat, type OcrNeed } from "./ocrNeed.js";
import { emitOperationalLog, type OperationalLogSink } from "../observability/logger.js";

export type UnsupportedSourceFile = {
  path: string;
  extension: string;
  reason: string;
};

export type SourceFileSummary = {
  path: string;
  extension: string;
  sourceType: string;
  loadedDocumentCount: number;
  /** Whether the file needs OCR to be searchable (src/ingestion/ocrNeed.ts); absent when the file was not read. */
  ocrNeed?: OcrNeed;
};

/** A warning about one indexed file (a FILE_WARNING job event). */
export type SourceFileWarning = FileWarning & { path: string };

export type IndexingSourceAnalysis = {
  sourcePath: string;
  sourceFiles: SourceFileSummary[];
  fileCount: number;
  /** How many listed files were skipped because they are taken out of search (a subset of `fileCount`). */
  skippedFileCount: number;
  loadedDocumentCount: number;
  documents: Document[];
  unsupportedFiles: UnsupportedSourceFile[];
  fileWarnings: SourceFileWarning[];
};

/** One file read: its documents (normalized, with ids and hash) and what may need attention about it. */
export type LoadedFile = {
  documents: Document[];
  warnings: FileWarning[];
  /** Whether the file needs OCR to be searchable; absent when the reader did not say. */
  ocrNeed?: OcrNeed;
};

export type AnalyzeIndexingSourceOptions = {
  sourcePath: string;
  logEvent?: OperationalLogSink;
  /**
   * Reads, hashes and normalizes one file (default: in this thread). The index build passes the parsing worker's
   * loader, so a large PDF never stops the HTTP thread.
   */
  loadFile?: (file: SourceFileToLoad, options?: { signal?: AbortSignal }) => Promise<LoadedFile>;
  /** Checked before each file: an aborted analysis stops with "Build aborted". */
  signal?: AbortSignal;
  /** Collection OCR settings for every file; the index build usually forwards them through its custom loadFile. */
  ocr?: FileReadOptions["ocr"];
  /** Collection JSON record mapping for every file; the index build usually forwards it through its custom loadFile. */
  jsonMapping?: FileReadOptions["jsonMapping"];
  /**
   * Files not to read or even list, as names relative to sourcePath with "/" separators (the documents API's
   * `name` shape): the documents taken out of search. A skipped file is not read — its bytes never enter the
   * build — and not copied from the active index either, exactly as if it were not in the folder.
   */
  skipSourceFiles?: ReadonlySet<string>;
};

export type SourceFileToLoad = {
  filePath: string;
  extension: string;
  sourceType: string;
  /** Collection OCR settings, forwarded into the parsing worker (plain data only). */
  ocr?: FileReadOptions["ocr"];
  /** Collection JSON record mapping, forwarded into the parsing worker (plain data only). */
  jsonMapping?: FileReadOptions["jsonMapping"];
};

/** File extensions the ingestion pipeline can index (see formats.ts). */
export const SUPPORTED_EXTENSIONS: readonly string[] = FILE_FORMATS.map((format) => format.extension);

export async function analyzeIndexingSource(
  options: AnalyzeIndexingSourceOptions,
): Promise<IndexingSourceAnalysis> {
  const sourcePath = path.resolve(options.sourcePath);
  const sourceFilePaths = await listSourceFilePaths(sourcePath);
  const sourceFiles: SourceFileSummary[] = [];
  const unsupportedFiles: UnsupportedSourceFile[] = [];
  const fileWarnings: SourceFileWarning[] = [];
  const loadedDocuments: Document[] = [];
  let skippedFileCount = 0;
  const loadFile: (file: SourceFileToLoad, loadOptions?: { signal?: AbortSignal }) => Promise<LoadedFile> = options.loadFile
    ?? ((file, loadOptions) => loadFileDocuments(file, loadOptions?.signal));

  for (const filePath of sourceFilePaths) {
    if (options.signal?.aborted) throw new Error("Build aborted");
    if (options.skipSourceFiles?.size) {
      const relativeName = path.relative(sourcePath, filePath).split(path.sep).join("/");
      if (options.skipSourceFiles.has(relativeName)) {
        skippedFileCount += 1;
        continue;
      }
    }
    const extension = path.extname(filePath).toLowerCase();

    const sourceType = sourceTypeForExtension(extension);
    if (!sourceType) {
      unsupportedFiles.push({
        path: filePath,
        extension: extension || "(none)",
        reason: "Unsupported file extension.",
      });
      continue;
    }

    try {
      const { documents, warnings, ocrNeed } = await loadFile(
        {
          filePath,
          extension,
          sourceType,
          ...(options.ocr ? { ocr: options.ocr } : {}),
          ...(options.jsonMapping ? { jsonMapping: options.jsonMapping } : {}),
        },
        { signal: options.signal },
      );
      loadedDocuments.push(...documents);
      for (const warning of warnings) fileWarnings.push({ path: filePath, ...warning });
      sourceFiles.push({
        path: filePath,
        extension,
        sourceType,
        loadedDocumentCount: documents.length,
        ...(ocrNeed ? { ocrNeed } : {}),
      });
    } catch (error: any) {
      if (options.signal?.aborted) throw error;
      emitOperationalLog(options.logEvent, {
        operation: "load_file",
        status: "failed",
        message: `Failed to load file: ${filePath}`,
        details: {
          path: filePath,
          extension,
          error: error.message,
        },
      });
      unsupportedFiles.push({
        path: filePath,
        extension: extension || "(none)",
        reason: `Failed to load: ${error.message}`,
      });
    }
  }

  return {
    sourcePath,
    sourceFiles,
    fileCount: sourceFilePaths.length,
    skippedFileCount,
    loadedDocumentCount: loadedDocuments.length,
    documents: loadedDocuments,
    unsupportedFiles,
    fileWarnings,
  };
}

export async function loadSourceDocuments(
  options: AnalyzeIndexingSourceOptions,
): Promise<Document[]> {
  const analysis = await analyzeIndexingSource(options);
  return analysis.documents;
}

/**
 * Every file an index of `sourcePath` (a collection's folder) would look at, without reading them: hidden
 * entries and node_modules are skipped. Throws when the source does not exist.
 */
export async function listSourceFilePaths(sourcePath: string): Promise<string[]> {
  return collectSourceFiles(path.resolve(sourcePath));
}

async function collectSourceFiles(sourcePath: string): Promise<string[]> {
  const stats = await fs.stat(sourcePath);

  if (stats.isFile()) {
    return [sourcePath];
  }

  if (!stats.isDirectory()) {
    throw new Error(`Indexing source path is neither a file nor a directory: ${sourcePath}`);
  }

  return walkDirectory(sourcePath);
}

async function walkDirectory(dir: string): Promise<string[]> {
  let files: string[] = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.name === "node_modules") continue;

    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files = files.concat(await walkDirectory(fullPath));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }

  return files.sort((left, right) => left.localeCompare(right));
}

export function sourceTypeForExtension(extension: string): string | null {
  return fileFormatFor(extension)?.sourceType ?? null;
}

/** SHA-256 (hex) of a file's bytes: the `sourceHash` its chunks carry. */
export async function hashSourceFile(filePath: string): Promise<string> {
  return createHash("sha256").update(await fs.readFile(filePath)).digest("hex");
}

/**
 * Reads one file: its text parts as documents (normalized; metadata, document ids and the SHA-256 of the file
 * included), and warnings about it. A file without any text gives FILE_HAS_NO_TEXT and no documents.
 */
export async function loadFileDocuments({ filePath, extension, sourceType, ocr, jsonMapping }: SourceFileToLoad, signal?: AbortSignal): Promise<LoadedFile> {
  if (signal?.aborted) throw new Error("Build aborted");
  const format = fileFormatFor(extension);
  if (!format) throw new Error(`Unsupported file extension: ${extension}`);
  if (format.ocrOnly && !ocr) {
    // Not read or hashed: a server folder (a Documents folder, say) can hold many large photos, and without OCR they
    // can never give text. The file type says whether it needs OCR, so nothing is lost by not reading it.
    const ocrNeed = ocrNeedFromFormat(format);
    return { documents: [], warnings: [noTextWarning(format, false)], ...(ocrNeed ? { ocrNeed } : {}) };
  }
  const hash = await hashSourceFile(filePath);
  const read = await format.read(filePath, {
    ...(ocr ? { ocr } : {}),
    ...(jsonMapping ? { jsonMapping } : {}),
  }, signal);
  const warnings = [...(read.warnings ?? [])];

  let parts = read.documents
    .map((document) => normalizeDocument(document, format))
    .filter((document): document is Document => document !== null);
  if (format.joinPages && parts.length > 1) {
    // Only the pages join: a document the reader already shaped for another chunking mode (a PDF's tables are
    // rows-mode, so their rows never spread across a page break) keeps its own document.
    const pages = parts.filter((part) => part.metadata.chunking === undefined);
    const shaped = parts.filter((part) => part.metadata.chunking !== undefined);
    parts = [...(pages.length > 1 ? [joinPages(pages)] : pages), ...shaped];
  }

  const documents = parts.map((document, index) => new Document({
    pageContent: document.pageContent,
    metadata: {
      ...document.metadata,
      chunking: document.metadata.chunking ?? format.chunking,
      documentId: `file:${hashPath(filePath)}:${index}`,
      sourcePath: filePath,
      sourceType,
      sourceHash: hash,
    },
  }));
  // When OCR failed on the file, FILE_OCR_INCOMPLETE already explains that nothing of it is searchable.
  if (documents.length === 0 && !warnings.some((warning) => warning.code === "FILE_OCR_INCOMPLETE")) {
    warnings.push(noTextWarning(format, ocr !== undefined));
  }
  // Only an OCR-capable format can need OCR; the others never do, whatever their reader said about it.
  const ocrNeed = read.ocrNeed ?? (format.ocrCapable ? undefined : { needed: false, reason: "has_text" } as const);
  return { documents, warnings, ...(ocrNeed ? { ocrNeed } : {}) };
}

function noTextWarning(format: FileFormat, ocrOn: boolean): FileWarning {
  const ocrHint = format.ocrCapable && !ocrOn ? " Turn on OCR in the collection settings to read scanned pages and images." : "";
  return {
    code: "FILE_HAS_NO_TEXT",
    message: format.joinPages
      ? `No text could be read from this file. It may be scanned (an image of text without a text layer); nothing of it is searchable.${ocrHint}`
      : `No text could be read from this file; nothing of it is searchable.${ocrHint}`,
  };
}

/** Normalized text and primitive metadata (a PDF page number lifted from `loc.pageNumber`), or null without text. */
function normalizeDocument(document: Document, format: FileFormat): Document | null {
  const pageContent = normalizeText(document.pageContent, { joinHyphenatedLineBreaks: format.joinHyphenatedLineBreaks === true });
  if (pageContent.length === 0) return null;
  const pageNumber = extractPageNumber(document.metadata);
  return new Document({
    pageContent,
    metadata: { ...sanitizeMetadata(document.metadata), ...(pageNumber === undefined ? {} : { pageNumber }) },
  });
}

/**
 * The pages of a file as one document, so a chunk can run across a page break. `pageStartLines` records the line
 * (1-based) each page starts on, comma-separated; chunking turns it into the chunk's pageNumber / pageEnd.
 */
function joinPages(pages: Document[]): Document {
  const starts: string[] = [];
  let line = 1;
  for (const page of pages) {
    starts.push(`${line}:${page.metadata.pageNumber ?? starts.length + 1}`);
    line += page.pageContent.split("\n").length;
  }
  // `ocr` and `ocrConfidence` belong to one page, not to the joined file. They become page-aware chunking metadata
  // (a string, because only primitive metadata survives) and chunking marks every chunk that touches an OCR'd page.
  const ocrPages = pages
    .filter((page) => page.metadata.ocr === true)
    .map((page) => ({
      page: typeof page.metadata.pageNumber === "number" ? page.metadata.pageNumber : 0,
      ...(typeof page.metadata.ocrConfidence === "number" && Number.isFinite(page.metadata.ocrConfidence) ? { confidence: page.metadata.ocrConfidence } : {}),
    }))
    .filter((page) => page.page > 0);
  const { pageNumber: _first, ocr: _ocr, ocrConfidence: _ocrConfidence, ...metadata } = pages[0].metadata;
  return new Document({
    // A single line break, not a blank line: the splitter cuts at blank lines first, and a page break usually falls
    // inside a paragraph, often inside a sentence. Paragraph breaks within pages stay blank lines.
    pageContent: pages.map((page) => page.pageContent).join("\n"),
    metadata: {
      ...metadata,
      pageStartLines: starts.join(","),
      ...(ocrPages.length > 0 ? { ocrPageInfo: JSON.stringify(ocrPages) } : {}),
    },
  });
}

function hashPath(sourcePath: string): string {
  return createHash("sha1")
    .update(path.resolve(sourcePath).toLowerCase())
    .digest("hex")
    .slice(0, 12);
}

function sanitizeMetadata(metadata: Document["metadata"]): Record<string, string | number | boolean | null> {
  return Object.fromEntries(
    Object.entries(metadata)
      .filter(([, value]) => (
        value === null
        || typeof value === "string"
        || typeof value === "number"
        || typeof value === "boolean"
      )),
  ) as Record<string, string | number | boolean | null>;
}

function extractPageNumber(metadata: Document["metadata"]): number | undefined {
  const loc = metadata.loc;
  if (typeof loc !== "object" || loc === null || Array.isArray(loc)) {
    return undefined;
  }

  const pageNumber = (loc as { pageNumber?: unknown }).pageNumber;
  return typeof pageNumber === "number" ? pageNumber : undefined;
}
