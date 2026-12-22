import fs from "node:fs/promises";
import { Document } from "@langchain/core/documents";
import { BaseDocumentLoader } from "@langchain/core/document_loaders/base";
import { decodeTextFile } from "./text.js";
import type { FileReadOptions, FileReadResult, FileWarning } from "../formats.js";
import { jsonMetadataKey, normalizeJsonMapping, type JsonMapping } from "../jsonMapping.js";

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** The value at a dot-separated object path; arrays are not traversed. */
function valueAtPath(record: JsonObject, path: string): unknown {
  let current: unknown = record;
  for (const segment of path.split(".")) {
    if (!isJsonObject(current)) return undefined;
    current = current[segment];
  }
  return current;
}

const isPrimitiveMetadata = (value: unknown): value is string | number | boolean => (
  typeof value === "string" || (typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean"
);

function topLevelField(path: string | null): string | null {
  return path !== null && !path.includes(".") ? path : null;
}

function metadataFor(record: JsonObject, mapping: JsonMapping): Record<string, string | number | boolean> {
  const metadata: Record<string, string | number | boolean> = {};
  if (mapping.metadataFields === null) {
    const textField = topLevelField(mapping.textField);
    const idField = topLevelField(mapping.idField);
    for (const [key, value] of Object.entries(record)) {
      if (key === textField || key === idField || key === "recordId") continue;
      if (isPrimitiveMetadata(value)) metadata[jsonMetadataKey(key)] = value;
    }
    return metadata;
  }
  // An explicit path is copied even when it is named recordId: its generated json_ key cannot collide with the location.
  for (const path of mapping.metadataFields) {
    const value = valueAtPath(record, path);
    if (isPrimitiveMetadata(value)) metadata[jsonMetadataKey(path)] = value;
  }
  return metadata;
}

type JsonRecordEntry = {
  value: unknown;
  /** 1-based position in the JSON array, or the 1-based line number of JSON Lines. */
  position: number;
};

function documentsFromRecords(
  records: JsonRecordEntry[],
  mapping: JsonMapping,
): { documents: Document[]; skippedRecords: number } {
  const documents: Document[] = [];
  let skippedRecords = 0;
  for (const { value: entry, position } of records) {
    if (!isJsonObject(entry)) {
      skippedRecords += 1;
      continue;
    }
    const text = valueAtPath(entry, mapping.textField);
    if (typeof text !== "string" || text.trim().length === 0) {
      skippedRecords += 1;
      continue;
    }
    const id = mapping.idField === null ? undefined : valueAtPath(entry, mapping.idField);
    const idText = typeof id === "string" && id.trim()
      ? id.trim()
      : typeof id === "number" && Number.isFinite(id)
        ? String(id)
        : undefined;
    // A record without an id is still citeable: its position in the array, or its line in JSON Lines.
    const recordId = idText ?? String(position);
    documents.push(new Document({
      pageContent: text,
      metadata: {
        ...metadataFor(entry, mapping),
        recordId,
      },
    }));
  }
  return { documents, skippedRecords };
}

function skippedRecordsWarning(count: number, mapping: JsonMapping): FileWarning {
  return {
    code: "FILE_RECORDS_SKIPPED",
    message: `${count} JSON record${count === 1 ? "" : "s"} skipped: each record must be an object with text in the configured text field "${mapping.textField}".`,
  };
}

/** A JSON file: either one object (one record) or an array of objects (one record per element). */
export class JsonLoader extends BaseDocumentLoader {
  warnings: FileWarning[] = [];

  constructor(private readonly filePath: string, private readonly mapping: JsonMapping) {
    super();
  }

  async load(): Promise<Document[]> {
    const { text, warnings } = decodeTextFile(await fs.readFile(this.filePath));
    this.warnings = [...warnings];
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch (error) {
      throw new Error(`Invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    const values = Array.isArray(parsed) ? parsed : [parsed];
    const records = values.map((value, index) => ({ value, position: index + 1 }));
    const result = documentsFromRecords(records, this.mapping);
    if (result.skippedRecords > 0) this.warnings.push(skippedRecordsWarning(result.skippedRecords, this.mapping));
    return result.documents;
  }
}

/** A JSON Lines file: every non-empty line is one JSON object, one record per line. */
export class JsonLinesLoader extends BaseDocumentLoader {
  warnings: FileWarning[] = [];

  constructor(private readonly filePath: string, private readonly mapping: JsonMapping) {
    super();
  }

  async load(): Promise<Document[]> {
    const { text, warnings } = decodeTextFile(await fs.readFile(this.filePath));
    this.warnings = [...warnings];
    const records: JsonRecordEntry[] = [];
    const lines = text.split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      if (!line.trim()) continue;
      try {
        records.push({ value: JSON.parse(line) as unknown, position: index + 1 });
      } catch (error) {
        throw new Error(`Invalid JSON on line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const result = documentsFromRecords(records, this.mapping);
    if (result.skippedRecords > 0) this.warnings.push(skippedRecordsWarning(result.skippedRecords, this.mapping));
    return result.documents;
  }
}

export async function readJson(filePath: string, options?: FileReadOptions): Promise<FileReadResult> {
  const loader = new JsonLoader(filePath, normalizeJsonMapping(options?.jsonMapping));
  const documents = await loader.load();
  return { documents, warnings: loader.warnings };
}

export async function readJsonLines(filePath: string, options?: FileReadOptions): Promise<FileReadResult> {
  const loader = new JsonLinesLoader(filePath, normalizeJsonMapping(options?.jsonMapping));
  const documents = await loader.load();
  return { documents, warnings: loader.warnings };
}
