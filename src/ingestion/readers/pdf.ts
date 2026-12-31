import fs from "node:fs/promises";
import { Document } from "@langchain/core/documents";
import { BaseDocumentLoader } from "@langchain/core/document_loaders/base";
import { PDFParse, type TableArray } from "pdf-parse";
import type { FileReadOptions, FileReadResult, FileWarning } from "../formats.js";
import { tableDocument } from "./rows.js";
import { ocrNeedOfPages, type OcrNeed } from "../ocrNeed.js";
import {
  createTesseractOcrSession,
  OCR_DESIRED_WIDTH,
  OCR_LOW_CONFIDENCE,
  OCR_MAX_FILE_MS,
  OCR_MAX_PAGES_PER_FILE,
  OCR_MAX_RENDER_PIXELS,
  OCR_PAGE_RENDER_TIMEOUT_MS,
  OCR_PAGE_TIMEOUT_MS,
  type OcrRecognition,
} from "../../ocr/tesseract.js";

/**
 * A page with less text than this is treated as a scan and OCR'd. A short heading or page number alone must not stop
 * OCR of a page whose image carries the real text.
 */
export const PDF_OCR_TEXT_THRESHOLD_CHARS = 20;

export type ReadPdfOptions = FileReadOptions & {
  /** Test hooks: replace rendering and the OCR engine without the language-data download or a canvas screenshot. */
  renderPage?: (pageNumber: number) => Promise<Uint8Array>;
  recognizePage?: (image: Uint8Array, pageNumber: number, signal?: AbortSignal) => Promise<OcrRecognition>;
  /** Test hook: the clock of the per-file OCR time limit. */
  now?: () => number;
  /** Test hook: the render timeout of one page (default OCR_PAGE_RENDER_TIMEOUT_MS). */
  renderTimeoutMs?: number;
};

class PageRenderTimeoutError extends Error {
  constructor(pageNumber: number, timeoutMs: number) {
    super(`rendering page ${pageNumber} took longer than ${Math.round(timeoutMs / 1000)} seconds`);
    this.name = "PageRenderTimeoutError";
  }
}

/**
 * The render width of a page of `width` x `height` (PDF units): OCR_DESIRED_WIDTH, or narrower when the page is so
 * tall that the render would exceed OCR_MAX_RENDER_PIXELS. Throws for a page without a usable size.
 */
export function ocrRenderWidth(width: number, height: number): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error("the page has no usable size");
  }
  const widthWithinPixelLimit = Math.floor(Math.sqrt(OCR_MAX_RENDER_PIXELS * (width / height)));
  const renderWidth = Math.min(OCR_DESIRED_WIDTH, widthWithinPixelLimit);
  if (renderWidth < 1) throw new Error("the page is too narrow for its height to be rendered");
  return renderWidth;
}

type PdfTextPage = { num: number; text: string };

/** Whitespace-collapsed comparison form of a line, for matching a text-flow line to a table row. */
function normalizedFlowLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * The line a table row reads as in the page's plain text flow: its cells in reading order, space-joined (verified
 * against the output of real generators — the flow renders one visual row of a table as one such line). Null when
 * a cell spans several lines: the flow then breaks the row across lines that hold pieces of several rows, so no
 * line matches it and the row's text stays in the flow (a documented leftover, never a wrong removal).
 */
function rowAsFlowLine(row: string[]): string | null {
  if (row.some((cell) => cell.includes("\n"))) return null;
  const line = normalizedFlowLine(row.join(" "));
  return line.length > 0 ? line : null;
}

/**
 * The page's text with the lines of its tables taken out: every flow line that is exactly a table row (its cells
 * in order) is removed, so the table's text is indexed once — as the rows of the table document — instead of
 * twice. What does not match exactly stays, erring toward duplication rather than loss.
 */
export function subtractTableRows(text: string, tables: TableArray[]): string {
  const rowLines = new Set<string>();
  for (const table of tables) {
    for (const row of table) {
      const flowLine = rowAsFlowLine(row);
      if (flowLine) rowLines.add(flowLine);
    }
  }
  if (rowLines.size === 0) return text;
  return text
    .split("\n")
    .filter((line) => !rowLines.has(normalizedFlowLine(line)))
    .join("\n");
}

/**
 * The tables of one page as rows-mode documents — the same shape CSV and XLSX tables become (renderTableRows:
 * the first row names the columns, every data row one `Header: value` line), so a question about one row finds it
 * with its column names attached. A table with only one row has no data rows and is skipped. Each document carries
 * the page number, so a chunk of it cites "page N, rows X-Y"; the chunking mode travels in the metadata because a
 * file's pages join into one text document while its tables must stay rows of their own.
 */
function tableDocumentsOfPage(pageNumber: number, tables: TableArray[], source: string): Document[] {
  const documents: Document[] = [];
  for (const table of tables) {
    if (table.length < 2) continue;
    const [header, ...rows] = table;
    const document = tableDocument(header!, rows, { source, pageNumber, chunking: "rows" });
    if (document) documents.push(document);
  }
  return documents;
}

type RecognizedPage = OcrRecognition & { failed?: false };

/**
 * A PDF as one document per page, each carrying `loc.pageNumber` (the pipeline lifts it to the document's
 * `pageNumber`; pipeline.ts joins the pages and chunking.ts turns them into the chunks' `pageNumber` / `pageEnd`).
 * With OCR enabled, pages with no usable text layer are rendered one at a time and read with Tesseract; pages that
 * already have text keep it. OCR'd pages carry `ocr: true` and `ocrConfidence` metadata.
 */
export class PdfPageLoader extends BaseDocumentLoader {
  warnings: FileWarning[] = [];
  /** Set once the pages are read: whether this PDF has pages without a text layer (see ocrNeed.ts). */
  ocrNeed: OcrNeed | null = null;

  constructor(
    private readonly filePath: string,
    private readonly options: ReadPdfOptions = {},
    private readonly signal?: AbortSignal,
  ) {
    super();
  }

  private async renderPage(parser: PDFParse, pageNumber: number): Promise<Uint8Array> {
    if (this.options.renderPage) return this.options.renderPage(pageNumber);
    // getScreenshot sizes the canvas from desiredWidth and the page's shape; the page size comes first so a page that
    // declares an extreme shape cannot allocate a huge canvas.
    const info = await parser.getInfo({ parsePageInfo: true, partial: [pageNumber] });
    const size = info.pages.find((page) => page.pageNumber === pageNumber);
    if (!size) throw new Error(`page ${pageNumber} has no size`);
    const screenshots = await parser.getScreenshot({
      partial: [pageNumber],
      desiredWidth: ocrRenderWidth(size.width, size.height),
      imageBuffer: true,
      imageDataUrl: false,
    });
    const screenshot = screenshots.pages.find((page) => page.pageNumber === pageNumber);
    if (!screenshot?.data?.length) throw new Error(`page ${pageNumber} could not be rendered`);
    return screenshot.data;
  }

  /** renderPage, or PageRenderTimeoutError when it takes too long (the render itself keeps running until destroy). */
  private async renderWithinTimeout(parser: PDFParse, pageNumber: number): Promise<Uint8Array> {
    const timeoutMs = this.options.renderTimeoutMs ?? OCR_PAGE_RENDER_TIMEOUT_MS;
    const render = this.renderPage(parser, pageNumber);
    // The losing render may still reject after the timeout; that is expected and must not become unhandled.
    render.catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        render,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new PageRenderTimeoutError(pageNumber, timeoutMs)), timeoutMs);
          if (this.signal) {
            onAbort = () => reject(new Error("Build aborted"));
            this.signal.addEventListener("abort", onAbort, { once: true });
          }
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (this.signal && onAbort) this.signal.removeEventListener("abort", onAbort);
    }
  }

  async load(): Promise<Document[]> {
    if (this.signal?.aborted) throw new Error("Build aborted");
    const bytes = await fs.readFile(this.filePath);
    // The view, not `bytes.buffer`: a Buffer read from a file may be a slice of a larger ArrayBuffer.
    const parser = new PDFParse({ data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) });
    let session: ReturnType<typeof createTesseractOcrSession> | null = null;
    try {
      const { pages } = await parser.getText();
      const recognized = new Map<number, RecognizedPage>();
      const failedPages: number[] = [];
      let firstFailure: string | undefined;
      let timeLimitedPages = 0;
      let renderStopped: { page: number; laterPages: number } | undefined;
      // Which pages have no usable text layer, counted whether or not OCR is on: that is what the file needs OCR
      // for, and it is reported whatever this read does with it (src/ingestion/ocrNeed.ts).
      const candidates = pages.filter((page: PdfTextPage) => page.text.trim().length < PDF_OCR_TEXT_THRESHOLD_CHARS);
      const pagesToRead = this.options.ocr ? candidates.slice(0, OCR_MAX_PAGES_PER_FILE) : [];
      const omittedPages = this.options.ocr ? candidates.length - pagesToRead.length : 0;

      if (pagesToRead.length > 0) {
        let recognize = this.options.recognizePage;
        if (!recognize) {
          session = createTesseractOcrSession(this.options.ocr!);
          // Language-data download or engine startup errors throw here and are shown as the file's clear load error.
          await session.start(this.signal);
          recognize = (image) => session!.recognize(image, OCR_PAGE_TIMEOUT_MS, this.signal);
        }

        const now = this.options.now ?? Date.now;
        const startedAt = now();
        for (const [index, page] of pagesToRead.entries()) {
          if (this.signal?.aborted) throw new Error("Build aborted");
          if (now() - startedAt >= OCR_MAX_FILE_MS) {
            timeLimitedPages = pagesToRead.length - index;
            break;
          }
          try {
            const image = await this.renderWithinTimeout(parser, page.num);
            recognized.set(page.num, await recognize(image, page.num, this.signal));
          } catch (error) {
            if (this.signal?.aborted) throw error;
            failedPages.push(page.num);
            firstFailure ??= error instanceof Error ? error.message : String(error);
            if (error instanceof PageRenderTimeoutError) {
              // The parser is still busy with that render; starting the next one would only queue behind it.
              renderStopped = { page: page.num, laterPages: pagesToRead.length - index - 1 };
              break;
            }
          }
        }
      }

      const lowConfidencePages = pages
        .filter((page: PdfTextPage) => {
          const result = recognized.get(page.num);
          return Boolean(result && result.text.trim().length > page.text.trim().length
            && result.confidence !== null && result.confidence < OCR_LOW_CONFIDENCE);
        })
        .map((page: PdfTextPage) => page.num);
      if (lowConfidencePages.length > 0) {
        this.warnings.push({
          code: "FILE_OCR_LOW_CONFIDENCE",
          message: `OCR confidence is low on ${lowConfidencePages.length} page${lowConfidencePages.length === 1 ? "" : "s"} (mean below ${OCR_LOW_CONFIDENCE} of 100); the text may contain mistakes.`,
        });
      }
      if (failedPages.length > 0 || omittedPages > 0 || timeLimitedPages > 0) {
        const parts: string[] = [];
        if (failedPages.length > 0) {
          parts.push(`${failedPages.length} page${failedPages.length === 1 ? "" : "s"} could not be read or timed out (first: ${firstFailure})`);
        }
        if (renderStopped && renderStopped.laterPages > 0) {
          parts.push(`OCR stopped at page ${renderStopped.page}, so ${renderStopped.laterPages} later page${renderStopped.laterPages === 1 ? " was" : "s were"} not read`);
        }
        if (timeLimitedPages > 0) {
          parts.push(`${timeLimitedPages} page${timeLimitedPages === 1 ? "" : "s"} exceeded the per-file OCR time limit of ${Math.round(OCR_MAX_FILE_MS / 60_000)} minutes`);
        }
        if (omittedPages > 0) parts.push(`${omittedPages} page${omittedPages === 1 ? "" : "s"} exceeded the per-file OCR limit of ${OCR_MAX_PAGES_PER_FILE}`);
        this.warnings.push({
          code: "FILE_OCR_INCOMPLETE",
          message: `OCR is incomplete: ${parts.join("; ")}. Those pages, or parts of them, may be missing from the index. A full re-index tries them again.`,
        });
      }

      this.ocrNeed = ocrNeedOfPages(candidates.length);

      // The tables of the text layer, per page. The detection reads the page's vector drawing operators, so it
      // finds bordered tables (the two ways real generators draw them: one line grid, or one rectangle per cell)
      // and cannot see a borderless one — its text then simply stays in the flow, as it always has. A failure of
      // the detection itself must never cost the text: the file then reads exactly as before tables were read.
      let tablesByPage = new Map<number, TableArray[]>();
      try {
        const tableResult = await parser.getTable();
        tablesByPage = new Map(tableResult.pages.map((pageTables) => [pageTables.num, pageTables.tables]));
      } catch {
        tablesByPage = new Map();
      }

      const pageDocuments = pages
        .map((page: PdfTextPage) => {
          const ocr = recognized.get(page.num);
          const useOcr = Boolean(ocr && ocr.text.trim().length > page.text.trim().length);
          const text = useOcr ? ocr!.text : page.text;
          return new Document({
            pageContent: subtractTableRows(text, tablesByPage.get(page.num) ?? []),
            metadata: {
              source: this.filePath,
              loc: { pageNumber: page.num },
              ...(useOcr ? {
                ocr: true,
                ...(ocr!.confidence !== null ? { ocrConfidence: ocr!.confidence } : {}),
              } : {}),
            },
          });
        })
        .filter((page) => page.pageContent.trim().length > 0);

      const tableDocuments = pages.flatMap((page: PdfTextPage) =>
        tableDocumentsOfPage(page.num, tablesByPage.get(page.num) ?? [], this.filePath));
      return [...pageDocuments, ...tableDocuments];
    } finally {
      await session?.close().catch(() => undefined);
      await parser.destroy();
    }
  }
}

export async function readPdf(filePath: string, options: ReadPdfOptions = {}, signal?: AbortSignal): Promise<FileReadResult> {
  const loader = new PdfPageLoader(filePath, options, signal);
  const documents = await loader.load();
  return { documents, warnings: loader.warnings, ...(loader.ocrNeed ? { ocrNeed: loader.ocrNeed } : {}) };
}
