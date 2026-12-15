import fs from "node:fs/promises";
import { Document } from "@langchain/core/documents";
import { BaseDocumentLoader } from "@langchain/core/document_loaders/base";
import { PDFParse } from "pdf-parse";
import type { FileReadResult } from "../formats.js";

/**
 * A PDF as one document per page, each carrying `loc.pageNumber` (the pipeline lifts it to the document's
 * `pageNumber`; pipeline.ts joins the pages and chunking.ts turns them into the chunks' `pageNumber` / `pageEnd`).
 * Pages without text are left out, so a file that is only images gives no document and the job's
 * FILE_HAS_NO_TEXT warning.
 */
export class PdfPageLoader extends BaseDocumentLoader {
  constructor(private readonly filePath: string) {
    super();
  }

  async load(): Promise<Document[]> {
    const bytes = await fs.readFile(this.filePath);
    // The view, not `bytes.buffer`: a Buffer read from a file may be a slice of a larger ArrayBuffer.
    const parser = new PDFParse({ data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) });
    try {
      const { pages } = await parser.getText();
      return pages
        .filter((page) => page.text.trim().length > 0)
        .map((page) => new Document({
          pageContent: page.text,
          metadata: { source: this.filePath, loc: { pageNumber: page.num } },
        }));
    } finally {
      await parser.destroy();
    }
  }
}

export async function readPdf(filePath: string): Promise<FileReadResult> {
  return { documents: await new PdfPageLoader(filePath).load() };
}
