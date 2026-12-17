/// <reference path="../../types/word-extractor.d.ts" />
import fs from "node:fs/promises";
import { Document } from "@langchain/core/documents";
import { BaseDocumentLoader } from "@langchain/core/document_loaders/base";
import WordExtractor from "word-extractor";
import type { FileReadResult } from "../formats.js";

/**
 * A Word 97-2003 (.doc) file as one document of its body text, the way `word-extractor` cleans it (Word's
 * paragraph and cell marks become line breaks and tabs, field codes are dropped). One document even when the file
 * holds no text: the pipeline then reports FILE_HAS_NO_TEXT.
 */
export class Word97Loader extends BaseDocumentLoader {
  constructor(private readonly filePath: string) {
    super();
  }

  async load(): Promise<Document[]> {
    const bytes = await fs.readFile(this.filePath);
    const document = await new WordExtractor().extract(bytes);
    return [new Document({ pageContent: document.getBody(), metadata: { source: this.filePath } })];
  }
}

export async function readDoc(filePath: string): Promise<FileReadResult> {
  return { documents: await new Word97Loader(filePath).load() };
}
