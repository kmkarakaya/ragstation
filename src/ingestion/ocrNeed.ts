import type { FileFormat } from "./formats.js";

/**
 * Whether a document can be searched without OCR, and why. Known per file, from the time it is read:
 * an image file can never give text of its own (its extension says so), a PDF's pages may or may not carry a text
 * layer (only reading it says so). The knowledge is kept per document of a collection (see
 * src/documents/collectionFiles.ts), so the documents API can show a file that is not searchable at all while OCR
 * is off, and an OCR change re-reads exactly those files.
 */

/**
 * - `image_file`: a PNG/JPEG; pixels are text only through OCR.
 * - `scanned_pages`: a PDF with at least one page that has no usable text layer (fewer than
 *   PDF_OCR_TEXT_THRESHOLD_CHARS characters). The other pages keep their text; the file as a whole needs OCR.
 * - `has_text`: read, and nothing in it needs OCR.
 */
export type OcrNeedReason = "image_file" | "scanned_pages" | "has_text";

export type OcrNeed = { needed: boolean; reason: OcrNeedReason };

/**
 * What the file type alone says about OCR: a PNG/JPEG gives text only through OCR, so it needs it whether or not
 * the collection has it on (with OCR off the file is not even read, src/ingestion/pipeline.ts). Every other format
 * needs the file read: `null`.
 */
export function ocrNeedFromFormat(format: FileFormat | undefined): OcrNeed | null {
  return format?.ocrOnly ? { needed: true, reason: "image_file" } : null;
}

/** The need of a format whose text layer was read: OCR only where no page carried text of its own. */
export function ocrNeedOfPages(scannedPageCount: number): OcrNeed {
  return scannedPageCount > 0 ? { needed: true, reason: "scanned_pages" } : { needed: false, reason: "has_text" };
}
