import { createHash } from "node:crypto";

/**
 * How JSON records become documents. Field paths use dots for nested object fields (`author.name`); a key that
 * itself contains a dot cannot be addressed. Only plain objects are traversed, never arrays.
 */
export type JsonMapping = {
  /** Field path of each record's text. */
  textField: string;
  /** Field path of each record's stable id, exposed as `recordId`; null = records have no id. */
  idField: string | null;
  /**
   * Field paths copied into metadata; null = every primitive top-level field except the text and id fields.
   * An empty array copies none. The stored metadata keys come from jsonMetadataKey, not from the paths verbatim.
   */
  metadataFields: string[] | null;
};

export const JSON_FIELD_PATH_MAX_LENGTH = 128;
export const JSON_METADATA_FIELDS_MAX = 32;

/**
 * The metadata key a record field path is stored under. Vector databases do not share one metadata-key syntax
 * (Weaviate property names are the narrowest: GraphQL names of at most 231 characters, with reserved names and
 * suffixes), and the index's own keys (`sourcePath`, `recordId`, ...) must never be overwritten or read back in
 * another shape. Every record field is therefore put in RAGStation's `json_` namespace: a readable ASCII form of
 * the path, then enough of the path's hash that two paths that clean up alike (`author.name`, `author/name`) still
 * get different keys. The form is stable across every vector database and across re-indexes; the mapping stored on
 * the collection keeps the original paths.
 */
export function jsonMetadataKey(path: string): string {
  const digest = createHash("sha256").update(path, "utf8").digest("hex").slice(0, 10);
  const readable = path
    .replace(/[.\\/\s]+/g, "_")
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_{3,}/g, "__")
    .slice(0, 48)
    .replace(/_+$/g, "") || "field";
  return `json_${readable}_${digest}`;
}

export const DEFAULT_JSON_MAPPING: JsonMapping = Object.freeze({
  textField: "text",
  idField: "id",
  metadataFields: null,
});

const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

export function isJsonFieldPath(value: string): boolean {
  if (value.length === 0 || value.length > JSON_FIELD_PATH_MAX_LENGTH) return false;
  if (/[\x00-\x1f\x7f]/.test(value)) return false;
  return value.split(".").every((segment) => segment.length > 0 && !FORBIDDEN_PATH_SEGMENTS.has(segment));
}

function normalizeFieldPath(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`${field} must be a field path.`);
  const path = value.trim();
  if (!isJsonFieldPath(path)) {
    throw new Error(`${field} must be a non-empty dot-separated field path of at most ${JSON_FIELD_PATH_MAX_LENGTH} characters.`);
  }
  return path;
}

/**
 * The normalized mapping, with omitted values filled from the default. The object is the whole mapping: a PATCH
 * that names it replaces it, it does not merge into the previous one. Metadata order is not meaningful, so the
 * normalized list is deduplicated and sorted (otherwise reordering the same fields would ask for a re-index).
 */
export function normalizeJsonMapping(input?: Partial<JsonMapping> | null): JsonMapping {
  const source = input ?? {};
  const textField = normalizeFieldPath(source.textField ?? DEFAULT_JSON_MAPPING.textField, "jsonMapping.textField");
  const idField = source.idField === null
    ? null
    : normalizeFieldPath(source.idField ?? DEFAULT_JSON_MAPPING.idField, "jsonMapping.idField");
  let metadataFields: string[] | null = null;
  if (source.metadataFields !== undefined && source.metadataFields !== null) {
    if (!Array.isArray(source.metadataFields)) throw new Error("jsonMapping.metadataFields must be an array of field paths or null.");
    if (source.metadataFields.length > JSON_METADATA_FIELDS_MAX) {
      throw new Error(`jsonMapping.metadataFields may name at most ${JSON_METADATA_FIELDS_MAX} fields.`);
    }
    metadataFields = [...new Set(source.metadataFields.map((field) => normalizeFieldPath(field, "jsonMapping.metadataFields")))].sort();
  }
  return { textField, idField, metadataFields };
}

/** A normalized mapping read back from stored JSON; null when the stored value is not one this version accepts. */
export function parseJsonMapping(value: unknown): JsonMapping | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  try {
    return normalizeJsonMapping(value as Partial<JsonMapping>);
  } catch {
    return null;
  }
}

/** The stored JSON form of a collection's mapping (NULL in rows from before JSON records): invalid = default. */
export function parseJsonMappingJson(json: string | null): JsonMapping {
  if (!json) return normalizeJsonMapping(null);
  try {
    return parseJsonMapping(JSON.parse(json)) ?? normalizeJsonMapping(null);
  } catch {
    return normalizeJsonMapping(null);
  }
}

export function sameJsonMapping(left: JsonMapping, right: JsonMapping): boolean {
  return left.textField === right.textField
    && left.idField === right.idField
    && JSON.stringify(left.metadataFields) === JSON.stringify(right.metadataFields);
}
