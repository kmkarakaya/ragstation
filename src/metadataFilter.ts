/**
 * Metadata filtering of a search: the request's `metadata` object, what it may hold, and the one matcher every
 * adapter-independent consumer shares.
 *
 * What a chunk carries: files of every format give the chunks their location fields (`sourcePath`, `pageNumber`,
 * `section`, …); JSON and JSON Lines records additionally carry the record's own primitive fields, each under the
 * stored key `jsonMetadataKey(path)` produces (`src/ingestion/jsonMapping.ts`). A request names the **field paths**
 * of the records (`author`, `year`, `author.name`); the server, not the caller, turns them into stored keys, so
 * the hashing stays an implementation detail. Fields that no chunk carries simply match nothing — a filter never
 * errors for naming one.
 *
 * One key is one condition; keys are AND-ed. The wire shapes:
 *
 * ```json
 * { "author": "Smith" }                      → eq (the shorthand)
 * { "kind": { "in": ["article", "paper"] } } → the stored value is one of these
 * { "year": { "gte": 2020, "lt": 2024 } }    → a numeric range, at least one bound
 * ```
 *
 * The operators are the ones every vector database of RAGStation answers exactly: equality and list membership of
 * a primitive, numeric ranges. There is no `ne`/`nin`: "not" reads differently on a chunk that lacks the field on
 * every database, and ambiguity in a retrieval filter is worse than a missing operator.
 */

import { jsonMetadataKey, isJsonFieldPath, JSON_FIELD_PATH_MAX_LENGTH } from "./ingestion/jsonMapping.js";

/** A scalar a metadata condition may hold: the primitives the JSON ingestion copies into metadata. */
export type MetadataScalar = string | number | boolean;

/** One key's condition, normalized: the shorthand resolved, the operators validated. */
export type MetadataCondition =
  | { op: "eq"; value: MetadataScalar }
  | { op: "in"; values: MetadataScalar[] }
  | { op: "range"; gt?: number; gte?: number; lt?: number; lte?: number };

/**
 * A metadata filter ready for the adapters: keys are **stored keys** (the paths already translated), each with its
 * one condition. The databases' own filter shapes are built from this inside `src/vectorStores/` and nowhere else.
 */
export type NormalizedMetadataFilter = Record<string, MetadataCondition>;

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

  if (operators.length === 1 && operators[0] === "in") {
    const list = (value as { in: unknown }).in;
    if (!Array.isArray(list) || list.length === 0) throw new MetadataFilterError(`metadata.${key}.in must be a non-empty list.`);
    if (list.length > METADATA_FILTER_MAX_IN_VALUES) {
      throw new MetadataFilterError(`metadata.${key}.in may hold at most ${METADATA_FILTER_MAX_IN_VALUES} values.`);
    }
    const values: MetadataScalar[] = [];
    for (const item of list) {
      if (!isScalar(item)) throw new MetadataFilterError(`metadata.${key}.in may hold strings, numbers and booleans only.`);
      values.push(checkedScalar(key, ".in", item));
    }
    return { op: "in", values: [...new Set(values)] };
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

  const known = ["in", ...RANGE_OPERATORS].join(", ");
  throw new MetadataFilterError(`metadata.${key}: unknown or mixed operators (${operators.join(", ")}); the operators are ${known}, and the equality shorthand is a plain scalar.`);
}

/**
 * Validates a request's `metadata` object and normalizes it for the adapters: the field paths become stored keys
 * (`jsonMetadataKey`), the shorthand becomes `eq`, and every operator is checked. Two paths that clean up to the
 * same stored key cannot collide — `jsonMetadataKey` carries the path's hash — but the exact same path written
 * twice in one object is impossible in JSON, so no key is ever lost here.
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
    if (!isJsonFieldPath(path)) {
      throw new MetadataFilterError(
        `metadata keys must be non-empty dot-separated field paths of at most ${JSON_FIELD_PATH_MAX_LENGTH} characters (the paths the JSON records carry); got ${JSON.stringify(path)}.`,
      );
    }
    normalized[jsonMetadataKey(path)] = normalizeCondition(path, condition);
  }
  return normalized;
}

/** True when one scalar satisfies one condition. The in-memory store and the keyword post-filter share this. */
export function scalarMatchesCondition(stored: unknown, condition: MetadataCondition): boolean {
  if (stored === undefined || stored === null) return false;
  switch (condition.op) {
    case "eq":
      return stored === condition.value;
    case "in":
      return condition.values.some((value) => value === stored);
    case "range": {
      if (typeof stored !== "number") return false;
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
