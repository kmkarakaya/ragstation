import type { Document } from "@langchain/core/documents";
import { readTextFile } from "./readers/text.js";
import { readPdf } from "./readers/pdf.js";
import { readDoc } from "./readers/doc.js";
import { readHtml } from "./readers/html.js";
import { readDocx } from "./readers/docx.js";
import { readPptx } from "./readers/pptx.js";
import { readEpub } from "./readers/epub.js";
import { readCsv } from "./readers/csv.js";
import { readXlsx } from "./readers/xlsx.js";
import { readJson, readJsonLines } from "./readers/json.js";
import { readImage } from "./readers/image.js";
import type { OcrReadOptions } from "../ocr/tesseract.js";
import type { OcrNeed } from "./ocrNeed.js";
import type { JsonMapping } from "./jsonMapping.js";

/**
 * The file formats RAGStation reads: one entry per extension. Everything else derives from this list: the upload
 * check, `uploads.extensions` and `uploads.formats` in GET /v1/admin/server-info, the source type of a chunk, how its
 * text is split (chunking.ts) and which location fields its passages carry (RagSource in rag.ts).
 *
 * A reader returns LangChain documents. Their metadata may carry, by format:
 * - `pageNumber` (number, 1-based): one document per page; with `joinPages` the pipeline joins the pages of a file
 *   into one document so a passage can run across a page break, and chunks get `pageNumber` / `pageEnd`.
 * - `slideNumber` (number, 1-based): one document per slide.
 * - `sheet` (string): the sheet of a workbook.
 * - `rowNumbers` (string, chunking "rows" only): one document per table or sheet, one row per line of its text (no
 *   line breaks inside a row), and `rowNumbers` lists the data row of each line, comma-separated, in order
 *   (1 = the first row after the header). Chunks get `rowStart` / `rowEnd`.
 * - `recordId` (string): the id of a JSON/JSON Lines record, or its position when the record has none.
 * Other primitive metadata is kept; objects are dropped.
 */

/** Source fields (RagSource) a passage of a format can carry. */
export type LocationField = "pageNumber" | "pageEnd" | "slideNumber" | "section" | "sheet" | "rowStart" | "rowEnd" | "recordId";

/** Something about a file that is indexed but may need attention (a FILE_WARNING job event). */
export type FileWarningCode = "FILE_HAS_NO_TEXT" | "FILE_NOT_UTF8" | "FILE_ENCRYPTED_PARTS" | "FILE_OCR_INCOMPLETE" | "FILE_OCR_LOW_CONFIDENCE" | "FILE_RECORDS_SKIPPED";
export type FileWarning = { code: FileWarningCode; message: string };

/**
 * How a format's text is split into chunks (chunking.ts):
 * - "text": the recursive character splitter (paragraphs, lines, words).
 * - "markdown": split at Markdown structure (headings first); chunks get `section` from the headings above them.
 * - "rows": whole rows grouped up to the chunk size, never cutting a row unless it alone is too long.
 */
export type ChunkingMode = "text" | "markdown" | "rows";

export type FileReadResult = {
  documents: Document[];
  warnings?: FileWarning[];
  /**
   * Whether the file needs OCR to be searchable, whatever this read did with OCR (see ocrNeed.ts). A reader that
   * cannot say (it did not look) leaves it out; the image reader always says, and the PDF reader counts its pages
   * without a text layer whether or not OCR is on.
   */
  ocrNeed?: OcrNeed;
};

/** Per-file reading options that must be serializable: they cross into the parsing worker with the file request. */
export type FileReadOptions = {
  /** OCR of scanned PDF pages and image files; absent = pixels are never turned into text. */
  ocr?: OcrReadOptions;
  /** JSON/JSON Lines record mapping; absent = the default mapping (`text`, `id`, primitive top-level metadata). */
  jsonMapping?: JsonMapping;
};

export type FileFormat = {
  extension: string;
  sourceType: string;
  label: string;
  locations: LocationField[];
  chunking: ChunkingMode;
  /** Pages (documents with pageNumber) are joined into one document per file before chunking. */
  joinPages?: boolean;
  /** Hyphenated line breaks ("infor-\nmation") are joined: right for PDF text, wrong for typed text ("e-\nmail"). */
  joinHyphenatedLineBreaks?: boolean;
  read(filePath: string, options?: FileReadOptions, signal?: AbortSignal): Promise<FileReadResult>;
  /** OCR can turn this format's pixels into text (scanned PDF pages or an image file). */
  ocrCapable?: boolean;
  /** Only OCR gives this format text (an image): with OCR off the file is not even read. */
  ocrOnly?: boolean;
};

export const FILE_FORMATS: readonly FileFormat[] = [
  {
    extension: ".txt",
    sourceType: "text",
    label: "Text file",
    locations: [],
    chunking: "text",
    read: readTextFile,
  },
  {
    extension: ".md",
    sourceType: "markdown",
    label: "Markdown document",
    locations: ["section"],
    chunking: "markdown",
    read: readTextFile,
  },
  {
    extension: ".pdf",
    sourceType: "pdf",
    label: "PDF document",
    locations: ["pageNumber", "pageEnd"],
    chunking: "text",
    joinPages: true,
    joinHyphenatedLineBreaks: true,
    ocrCapable: true,
    read: readPdf,
  },
  {
    extension: ".png",
    sourceType: "image",
    label: "PNG image",
    locations: [],
    chunking: "text",
    ocrCapable: true,
    ocrOnly: true,
    read: readImage,
  },
  {
    extension: ".jpg",
    sourceType: "image",
    label: "JPEG image",
    locations: [],
    chunking: "text",
    ocrCapable: true,
    ocrOnly: true,
    read: readImage,
  },
  {
    extension: ".jpeg",
    sourceType: "image",
    label: "JPEG image",
    locations: [],
    chunking: "text",
    ocrCapable: true,
    ocrOnly: true,
    read: readImage,
  },
  {
    extension: ".doc",
    sourceType: "doc",
    label: "Word 97-2003 document",
    locations: [],
    chunking: "text",
    read: readDoc,
  },
  {
    extension: ".docx",
    sourceType: "docx",
    label: "Word document",
    locations: ["section"],
    chunking: "markdown",
    read: readDocx,
  },
  {
    extension: ".pptx",
    sourceType: "pptx",
    label: "PowerPoint presentation",
    locations: ["slideNumber", "section"],
    chunking: "markdown",
    read: readPptx,
  },
  {
    extension: ".html",
    sourceType: "html",
    label: "Web page",
    locations: ["section"],
    chunking: "markdown",
    read: readHtml,
  },
  {
    extension: ".htm",
    sourceType: "html",
    label: "Web page",
    locations: ["section"],
    chunking: "markdown",
    read: readHtml,
  },
  {
    extension: ".epub",
    sourceType: "epub",
    label: "EPUB e-book",
    locations: ["section"],
    chunking: "markdown",
    read: readEpub,
  },
  {
    extension: ".csv",
    sourceType: "csv",
    label: "CSV table",
    locations: ["rowStart", "rowEnd"],
    chunking: "rows",
    read: readCsv,
  },
  {
    extension: ".xlsx",
    sourceType: "xlsx",
    label: "Excel workbook",
    locations: ["sheet", "rowStart", "rowEnd"],
    chunking: "rows",
    read: readXlsx,
  },
  {
    extension: ".json",
    sourceType: "json",
    label: "JSON records",
    locations: ["recordId"],
    chunking: "text",
    read: readJson,
  },
  {
    extension: ".jsonl",
    sourceType: "jsonl",
    label: "JSON Lines records",
    locations: ["recordId"],
    chunking: "text",
    read: readJsonLines,
  },
];

const BY_EXTENSION = new Map(FILE_FORMATS.map((format) => [format.extension, format]));

/** The format of an extension (lower case, with the dot), or undefined when it is not supported. */
export function fileFormatFor(extension: string): FileFormat | undefined {
  return BY_EXTENSION.get(extension.toLowerCase());
}

/** For GET /v1/admin/server-info: `uploads.formats`. */
export function describeFileFormats(): Array<{ extension: string; label: string; locations: LocationField[] }> {
  return FILE_FORMATS.map(({ extension, label, locations }) => ({ extension, label, locations: [...locations] }));
}
