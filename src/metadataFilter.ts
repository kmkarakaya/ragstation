/**
 * Metadata filtering of a search: the request's `metadata` object, what it may hold, and the one matcher every
 * adapter-independent consumer shares.
 *
 * What a chunk carries: files of every format give the chunks their location fields (`pageNumber`, `section`,
 * `sheet`, …), every chunk carries its file's `sourceType`, and a chunk read by OCR carries `ocr` and
 * `ocrConfidence`; these are the **intrinsic fields** (`INTRINSIC_METADATA_FIELDS`), stored under their own names
 * for every collection. JSON and JSON Lines records additionally carry the record's own primitive fields, each
 * under the stored key `jsonMetadataKey(path)` produces (`src/ingestion/jsonMapping.ts`). A request names the
 * intrinsic fields as they are and the **field paths** of the records (`author`, `year`, `author.name`); the
 * server, not the caller, turns the paths into stored keys, so the hashing stays an implementation detail. When a
 * name is both — a JSON record with a field called `pageNumber`, say — the intrinsic field wins: the record's own
 * field is still indexed under its hashed key, but no request can name it. Fields that no chunk carries simply
 * match nothing — a filter never errors for naming one.
 *
 * The intrinsic fields are the one place the filter knows a field's type, and the validation uses it: a range on a
 * text field (which the databases do not all answer the same way) is refused rather than shipped, and so is a
 * scalar of a type the field never holds, which could never match anywhere.
 *
 * One key is one condition; keys are AND-ed. The wire shapes:
 *
 * ```json
 * { "author": "Smith" }                      → eq (the shorthand)
 * { "status": { "ne": "draft" } }            → the stored value differs or the chunk lacks the field
 * { "kind": { "in": ["article", "paper"] } } → the stored value is one of these
 * { "kind": { "nin": ["draft"] } }           → it is none of these, or the chunk lacks the field
 * { "year": { "gte": 2020, "lt": 2024 } }    → a numeric range, at least one bound
 * ```
 *
 * The operators are the ones every vector database of RAGStation answers the same way: equality, list membership
 * and their negations of a primitive, numeric ranges. What "not" means on a chunk that lacks the field was the one
 * question the databases had to agree on before `ne`/`nin` could ship, and they do — a shared conformance test asks each live database:
 * Chroma, Qdrant, Weaviate and OpenSearch each admit a chunk that does not carry the field (and every chunk when
 * no chunk carries it), so `ne` means **absent-or-different** everywhere, and pgvector's clauses are written to
 * the same rule. This is what makes `{"ocr": {"ne": true}}` the filter for the text layer: `ocr` is only ever
 * written as `true`, so the chunks absent-or-different from it are exactly the ones no OCR touched. There is no
 * separate existence/absence operator, on purpose: Chroma has none (`$exists` is refused), so one could not be
 * built the same way everywhere — and with absent-or-different negation the uses it would serve are already
 * served. The one exception is Weaviate's, and it is the one equality already carries: a key no chunk of the
 * collection carries errors there instead of matching everything, because the property does not exist in its
 * schema for the filter to negate.
 */

import { jsonMetadataKey, isJsonFieldPath, JSON_FIELD_PATH_MAX_LENGTH } from "./ingestion/jsonMapping.js";

/** A scalar a metadata condition may hold: the primitives the JSON ingestion copies into metadata. */
export type MetadataScalar = string | number | boolean;

/** One key's condition, normalized: the shorthand resolved, the operators validated. */
export type MetadataCondition =
  | { op: "eq"; value: MetadataScalar }
  | { op: "ne"; value: MetadataScalar }
  | { op: "in"; values: MetadataScalar[] }
  | { op: "nin"; values: MetadataScalar[] }
  | { op: "range"; gt?: number; gte?: number; lt?: number; lte?: number };

/**
 * A metadata filter ready for the adapters: keys are **stored keys** (the paths already translated), each with its
 * one condition. The databases' own filter shapes are built from this inside `src/vectorStores/` and nowhere else.
 */
export type NormalizedMetadataFilter = Record<string, MetadataCondition>;

/**
 * The fields every chunk carries for its place in its file, its file's kind and its OCR provenance, stored under
 * these very names — a filter may use them as written, on every collection, whatever its files are (a field the
 * files do not produce simply matches nothing). The types are fixed by the ingestion pipeline
 * (`src/ingestion/chunking.ts`, `src/ingestion/pipeline.ts`), which is what the validation of a condition on one of
 * them rests on:
 *
 * - numbers: `pageNumber`, `pageEnd` (PDF), `slideNumber` (PPTX), `rowStart`, `rowEnd` (CSV, XLSX), `ocrConfidence`
 *   (0-100; OCR'd chunks only);
 * - strings: `section` (Markdown, DOCX, PPTX, HTML, EPUB — the heading path, outermost first, joined with " > "),
 *   `sheet` (XLSX), `recordId` (JSON, JSON Lines), `sourceType` (every chunk: `pdf`, `docx`, `csv`, …);
 * - booleans: `ocr` — written only as `true` and only on chunks read by OCR, so a chunk without the field was not
 *   read by OCR. The negation being absent-or-different, `{"ocr": {"ne": true}}` is the filter for the text
 *   layer: the chunks no OCR touched are exactly the ones absent-or-different from `true`.
 *
 * `pageEnd` exists only on a chunk that spans a page break; a range on `pageNumber` is over each chunk's first
 * page. A JSON record field of the same name is shadowed by the intrinsic field (see the file header).
 */
export const INTRINSIC_METADATA_FIELDS: Readonly<Record<string, "string" | "number" | "boolean">> = Object.freeze({
  pageNumber: "number",
  pageEnd: "number",
  slideNumber: "number",
  rowStart: "number",
  rowEnd: "number",
  ocrConfidence: "number",
  section: "string",
  sheet: "string",
  recordId: "string",
  sourceType: "string",
  ocr: "boolean",
});

/** The most keys one filter may name: each one is a database condition, and a huge object is a slow query. */
export const METADATA_FILTER_MAX_KEYS = 8;
/** The most values one `in` list may hold, bounded like every other list of a search. */
export const METADATA_FILTER_MAX_IN_VALUES = 32;
/** The longest string value a condition may compare with. */
export const METADATA_FILTER_MAX_VALUE_LENGTH = 512;
/**
 * The largest magnitude a number a condition names or bounds with may have. A double past this is no longer an
 * exact integer, and a database that keeps a number in a form of its own stops comparing it exactly: Weaviate
 * answers an equality with `1e300` by returning other chunks (checked against a live 1.41.3; equality is exact up
 * to `1e18` and wrong above). A filter that names such a number is refused rather than answered wrongly.
 */
export const METADATA_FILTER_MAX_NUMBER_MAGNITUDE = Number.MAX_SAFE_INTEGER;

function isScalar(value: unknown): value is MetadataScalar {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class MetadataFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MetadataFilterError";
  }
}

const RANGE_OPERATORS = new Set(["gt", "gte", "lt", "lte"]);

/**
 * Why a scalar the databases cannot all compare the same way is refused, in the words the 400 uses, or null when
 * it is one every database compares exactly. Three of them, each found by running the filter against a live
 * database rather than reasoned about:
 *
 * - **NUL.** PostgreSQL's jsonb, where pgvector keeps the metadata, cannot hold `\u0000`: comparing with one raised
 *   `unsupported Unicode escape sequence` and failed the whole search. RAGStation strips NUL from stored metadata
 *   on that database (`src/vectorStores/storedMetadata.ts`), so a filter naming one could never match there anyway.
 *   A field *path* has been refused for the same characters since the beginning (`isJsonFieldPath`).
 * - **The empty string.** Weaviate searches a text property by its tokens, so `equal("")` failed the query with
 *   `invalid search term, only stopwords provided` and a list holding one dropped it silently.
 * - **A number past `METADATA_FILTER_MAX_NUMBER_MAGNITUDE`.** See that constant.
 */
function scalarProblem(value: MetadataScalar): string | null {
  if (typeof value === "string") {
    if (value.length > METADATA_FILTER_MAX_VALUE_LENGTH) return `a string value may have at most ${METADATA_FILTER_MAX_VALUE_LENGTH} characters.`;
    if (value.length === 0) return "a string value may not be empty: a database that searches text by its tokens cannot be asked for one.";
    if (value.includes("\u0000")) return "a string value may not contain a NUL character: the database that keeps the metadata as JSON cannot hold one.";
    return null;
  }
  if (typeof value === "number" && Math.abs(value) > METADATA_FILTER_MAX_NUMBER_MAGNITUDE) {
    return `a number value may have a magnitude of at most ${METADATA_FILTER_MAX_NUMBER_MAGNITUDE}: past it the databases do not all compare it exactly.`;
  }
  return null;
}

function checkedScalar(key: string, where: string, value: MetadataScalar): MetadataScalar {
  const problem = scalarProblem(value);
  if (problem) throw new MetadataFilterError(`metadata.${key}${where}: ${problem}`);
  return value;
}

/**
 * Validates and normalizes the wire shape of one key's condition. Throws `MetadataFilterError` with the reason in
 * plain words; the HTTP layer turns it into the 400 the request earns.
 */
function normalizeCondition(key: string, value: unknown): MetadataCondition {
  if (isScalar(value)) {
    return { op: "eq", value: checkedScalar(key, "", value) };
  }
  if (!isRecord(value)) {
    throw new MetadataFilterError(`metadata.${key}: a condition is a scalar (the equality shorthand) or an object of operators.`);
  }
  const operators = Object.keys(value);
  if (operators.length === 0) throw new MetadataFilterError(`metadata.${key}: an empty condition matches nothing; name an operator.`);

  if (operators.length === 1 && operators[0] === "ne") {
    const operand = (value as { ne: unknown }).ne;
    if (!isScalar(operand)) throw new MetadataFilterError(`metadata.${key}.ne must be a string, a number or a boolean.`);
    return { op: "ne", value: checkedScalar(key, ".ne", operand) };
  }

  if (operators.length === 1 && (operators[0] === "in" || operators[0] === "nin")) {
    const operator = operators[0];
    const list = (value as Record<string, unknown>)[operator];
    if (!Array.isArray(list) || list.length === 0) throw new MetadataFilterError(`metadata.${key}.${operator} must be a non-empty list.`);
    if (list.length > METADATA_FILTER_MAX_IN_VALUES) {
      throw new MetadataFilterError(`metadata.${key}.${operator} may hold at most ${METADATA_FILTER_MAX_IN_VALUES} values.`);
    }
    const values: MetadataScalar[] = [];
    for (const item of list) {
      if (!isScalar(item)) throw new MetadataFilterError(`metadata.${key}.${operator} may hold strings, numbers and booleans only.`);
      values.push(checkedScalar(key, `.${operator}`, item));
    }
    return { op: operator, values: [...new Set(values)] };
  }

  if (operators.every((operator) => RANGE_OPERATORS.has(operator))) {
    const range: { gt?: number; gte?: number; lt?: number; lte?: number } = {};
    for (const operator of operators) {
      const bound = (value as Record<string, unknown>)[operator];
      if (typeof bound !== "number" || !Number.isFinite(bound)) {
        throw new MetadataFilterError(`metadata.${key}.${operator} must be a number.`);
      }
      range[operator as keyof typeof range] = checkedScalar(key, `.${operator}`, bound) as number;
    }
    const lower = range.gt ?? range.gte;
    const upper = range.lt ?? range.lte;
    if (lower !== undefined && upper !== undefined && lower >= upper) {
      throw new MetadataFilterError(`metadata.${key}: the lower bound must be below the upper bound of a range.`);
    }
    return { op: "range", ...range };
  }

  const known = ["ne", "in", "nin", ...RANGE_OPERATORS].join(", ");
  throw new MetadataFilterError(`metadata.${key}: unknown or mixed operators (${operators.join(", ")}); the operators are ${known}, and the equality shorthand is a plain scalar.`);
}

/**
 * The checks the known type of an intrinsic field adds, after the wire shape is normalized: a range is for the
 * numeric fields only, and a scalar of another type can never equal the field anywhere — both refused, because
 * the first is answered differently across the databases and the second is certainly not what the caller meant.
 * (A record field's type is not known at validation time, so neither check applies to one.)
 */
function checkIntrinsicCondition(key: string, condition: MetadataCondition): MetadataCondition {
  // Object.hasOwn, not truthiness: the frozen map still carries Object.prototype, and "constructor" must not read as intrinsic.
  if (!Object.hasOwn(INTRINSIC_METADATA_FIELDS, key)) return condition;
  const type = INTRINSIC_METADATA_FIELDS[key];
  if (condition.op === "range" && type !== "number") {
    throw new MetadataFilterError(`metadata.${key}: a range compares numbers, and ${key} is a ${type} field.`);
  }
  if ((condition.op === "eq" || condition.op === "ne") && typeof condition.value !== type) {
    // For `ne` the mistyped scalar would not error but do worse: the typed comparison differs on every chunk,
    // so the filter silently matches everything — certainly not what the caller meant, exactly like the `eq` case.
    throw new MetadataFilterError(`metadata.${key}: ${key} is a ${type} field, and a ${typeof condition.value} can never equal it.`);
  }
  if (condition.op === "in" || condition.op === "nin") {
    for (const item of condition.values) {
      if (typeof item !== type) {
        throw new MetadataFilterError(`metadata.${key}.${condition.op}: ${key} is a ${type} field, and a ${typeof item} can never equal it.`);
      }
    }
  }
  return condition;
}

/**
 * Validates a request's `metadata` object and normalizes it for the adapters: the intrinsic fields keep their
 * names (they are the stored keys), the record field paths become stored keys (`jsonMetadataKey`), the shorthand
 * becomes `eq`, and every operator is checked. Two paths that clean up to the same stored key cannot collide —
 * `jsonMetadataKey` carries the path's hash, and its `json_` namespace never meets an intrinsic name — but the
 * exact same path written twice in one object is impossible in JSON, so no key is ever lost here.
 */
export function normalizeMetadataFilter(input: unknown): NormalizedMetadataFilter | undefined {
  if (input === undefined || input === null) return undefined;
  if (!isRecord(input)) throw new MetadataFilterError("metadata must be an object of field paths and conditions.");
  const entries = Object.entries(input);
  if (entries.length === 0) return undefined;
  if (entries.length > METADATA_FILTER_MAX_KEYS) {
    throw new MetadataFilterError(`metadata may name at most ${METADATA_FILTER_MAX_KEYS} fields.`);
  }
  const normalized: NormalizedMetadataFilter = {};
  for (const [path, condition] of entries) {
    if (Object.hasOwn(INTRINSIC_METADATA_FIELDS, path)) {
      normalized[path] = checkIntrinsicCondition(path, normalizeCondition(path, condition));
      continue;
    }
    if (!isJsonFieldPath(path)) {
      throw new MetadataFilterError(
        `metadata keys must be the intrinsic fields (${Object.keys(INTRINSIC_METADATA_FIELDS).join(", ")}) or non-empty dot-separated field paths of at most ${JSON_FIELD_PATH_MAX_LENGTH} characters (the paths the JSON records carry); got ${JSON.stringify(path)}.`,
      );
    }
    normalized[jsonMetadataKey(path)] = normalizeCondition(path, condition);
  }
  return normalized;
}

/**
 * True when one scalar satisfies one condition. The in-memory store and the keyword post-filter share this.
 * The negations are absent-or-different (see the file header): a chunk that does not carry the field satisfies
 * `ne`/`nin`, as it does on every database — the positive operators still ask for the field to be there.
 */
export function scalarMatchesCondition(stored: unknown, condition: MetadataCondition): boolean {
  const missing = stored === undefined || stored === null;
  switch (condition.op) {
    case "eq":
      return !missing && stored === condition.value;
    case "ne":
      return missing || stored !== condition.value;
    case "in":
      return !missing && condition.values.some((value) => value === stored);
    case "nin":
      return missing || !condition.values.some((value) => value === stored);
    case "range": {
      if (missing || typeof stored !== "number") return false;
      if (condition.gt !== undefined && !(stored > condition.gt)) return false;
      if (condition.gte !== undefined && !(stored >= condition.gte)) return false;
      if (condition.lt !== undefined && !(stored < condition.lt)) return false;
      if (condition.lte !== undefined && !(stored <= condition.lte)) return false;
      return true;
    }
  }
}

/**
 * True when a chunk's metadata satisfies every key of the filter (AND). This is the reference semantics every
 * adapter's database-side filter must reproduce exactly; the conformance suite checks them against it.
 */
export function matchesMetadataFilter(metadata: Record<string, unknown>, filter: NormalizedMetadataFilter | undefined): boolean {
  if (!filter) return true;
  for (const [key, condition] of Object.entries(filter)) {
    if (!scalarMatchesCondition(metadata[key], condition)) return false;
  }
  return true;
}
