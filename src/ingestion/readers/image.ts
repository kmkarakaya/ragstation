import fs from "node:fs/promises";
import { Document } from "@langchain/core/documents";
import { BaseDocumentLoader } from "@langchain/core/document_loaders/base";
import type { FileReadOptions, FileReadResult, FileWarning } from "../formats.js";
import { imageDimensions } from "../../ocr/imageSize.js";
import {
  createTesseractOcrSession,
  OCR_LOW_CONFIDENCE,
  OCR_MAX_IMAGE_PIXELS,
  OCR_PAGE_TIMEOUT_MS,
  type OcrRecognition,
} from "../../ocr/tesseract.js";

export type ReadImageOptions = FileReadOptions & {
  /** Test hook: replaces the OCR engine; rendering is not needed because the image file itself is the input. */
  recognizeImage?: (image: Buffer, signal?: AbortSignal) => Promise<OcrRecognition>;
};

/**
 * An image file (PNG/JPEG) as one OCR'd document. Without OCR it produces no document: pixels are not text, so the
 * pipeline's FILE_HAS_NO_TEXT warning explains that OCR must be enabled. Recognition failures are warnings rather
 * than a skipped file: the file itself was readable, only this OCR pass did not produce text.
 */
export class ImageDocumentLoader extends BaseDocumentLoader {
  warnings: FileWarning[] = [];

  constructor(
    private readonly filePath: string,
    private readonly options: ReadImageOptions = {},
    private readonly signal?: AbortSignal,
  ) {
    super();
  }

  async load(): Promise<Document[]> {
    if (this.signal?.aborted) throw new Error("Build aborted");
    if (!this.options.ocr) return [];
    const bytes = await fs.readFile(this.filePath);
    // Checked before the engine decodes the pixels, also with the test hook: this is the guard, not the engine's.
    const size = imageDimensions(bytes);
    if (!size) {
      this.warnings.push({
        code: "FILE_OCR_INCOMPLETE",
        message: "This file is not a readable PNG or JPEG image; nothing of it is searchable.",
      });
      return [];
    }
    if (size.width * size.height > OCR_MAX_IMAGE_PIXELS) {
      this.warnings.push({
        code: "FILE_OCR_INCOMPLETE",
        message: `The image is too large for OCR (${size.width} x ${size.height} pixels; at most ${OCR_MAX_IMAGE_PIXELS / 1_000_000} million); nothing of it is searchable.`,
      });
      return [];
    }
    let recognize = this.options.recognizeImage;
    let session: ReturnType<typeof createTesseractOcrSession> | null = null;

    try {
      if (!recognize) {
        session = createTesseractOcrSession(this.options.ocr);
        // Language-data download or engine startup errors throw here and are shown as the file's clear load error.
        await session.start(this.signal);
        recognize = (image) => session!.recognize(image, OCR_PAGE_TIMEOUT_MS, this.signal);
      }

      let recognition: OcrRecognition;
      try {
        recognition = await recognize(bytes, this.signal);
      } catch (error) {
        if (this.signal?.aborted) throw error;
        this.warnings.push({
          code: "FILE_OCR_INCOMPLETE",
          message: `OCR could not read this image (${error instanceof Error ? error.message : String(error)}); nothing of it is searchable.`,
        });
        return [];
      }
      const text = recognition.text.trim();
      if (!text) return [];
      if (recognition.confidence !== null && recognition.confidence < OCR_LOW_CONFIDENCE) {
        this.warnings.push({
          code: "FILE_OCR_LOW_CONFIDENCE",
          message: `OCR confidence is low (${Math.round(recognition.confidence)} of 100); the text may contain mistakes.`,
        });
      }
      return [new Document({
        pageContent: recognition.text,
        metadata: {
          source: this.filePath,
          ocr: true,
          ...(recognition.confidence !== null ? { ocrConfidence: recognition.confidence } : {}),
        },
      })];
    } finally {
      await session?.close().catch(() => undefined);
    }
  }
}

export async function readImage(filePath: string, options: ReadImageOptions = {}, signal?: AbortSignal): Promise<FileReadResult> {
  const loader = new ImageDocumentLoader(filePath, options, signal);
  const documents = await loader.load();
  // Pixels are never text on their own, so an image file needs OCR whatever this read produced (a failed OCR does
  // not make it searchable, it only says the OCR of this file did not work).
  return { documents, warnings: loader.warnings, ocrNeed: { needed: true, reason: "image_file" } };
}
