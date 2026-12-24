import { assertSourcePaths, type SearchFilter } from "./types.js";
import type { NormalizedMetadataFilter } from "../metadataFilter.js";

/**
 * Chroma's where document for a combined file/metadata search filter: one top-level key per clause, one
 * `$`-operator with its operand each (Chroma's validator refuses an expression of two operators, so a range's
 * bounds are one clause apiece), several clauses AND-ed with `$and`. Chroma filters its rows with it before it
 * takes the k closest.
 *
 * Shared with the in-memory store, which is deliberately Chroma-compatible so a test of the retrieval code reads
 * the same filter it would read against the database. Every adapter builds its own database's shape in its own
 * file; this one exists twice in spirit, once here.
 */
export function buildChromaStyleFilter(input: {
  sourcePaths?: readonly string[];
  metadata?: NormalizedMetadataFilter;
}): SearchFilter | undefined {
  const clauses: Record<string, unknown>[] = [];
  if (input.sourcePaths !== undefined) {
    assertSourcePaths(input.sourcePaths);
    clauses.push({ sourcePath: { $in: [...input.sourcePaths] } });
  }
  for (const [key, condition] of Object.entries(input.metadata ?? {})) {
    switch (condition.op) {
      case "eq":
        clauses.push({ [key]: { $eq: condition.value } });
        break;
      case "ne":
        clauses.push({ [key]: { $ne: condition.value } });
        break;
      case "in":
        clauses.push({ [key]: { $in: [...condition.values] } });
        break;
      case "nin":
        clauses.push({ [key]: { $nin: [...condition.values] } });
        break;
      case "range": {
        // Chroma's operator expression holds exactly one operator (its validator refuses two), so a range of
        // several bounds is one clause per bound; Chroma AND-s the clauses of the `$and` as the range intends.
        if (condition.gt !== undefined) clauses.push({ [key]: { $gt: condition.gt } });
        if (condition.gte !== undefined) clauses.push({ [key]: { $gte: condition.gte } });
        if (condition.lt !== undefined) clauses.push({ [key]: { $lt: condition.lt } });
        if (condition.lte !== undefined) clauses.push({ [key]: { $lte: condition.lte } });
        break;
      }
    }
  }
  if (clauses.length === 0) return undefined;
  if (clauses.length === 1) return clauses[0];
  return { $and: clauses };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function matchesOperators(stored: unknown, operators: Record<string, unknown>): boolean {
  // Chroma's own rule for a row that lacks the key, verified against a live server: the positive operators miss
  // it, but `$ne`/`$nin` admit it — the negations are absent-or-different on the database itself, which is what
  // `src/metadataFilter.ts` documents as the semantics of `ne`/`nin` on every database.
  const missing = stored === undefined || stored === null;
  for (const [op, operand] of Object.entries(operators)) {
    if (missing && (op === "$ne" || op === "$nin")) continue;
    if (missing) return false;
    switch (op) {
      case "$eq":
        if (stored !== operand) return false;
        break;
      case "$ne":
        if (stored === operand) return false;
        break;
      case "$in":
        if (!Array.isArray(operand) || !operand.some((value) => value === stored)) return false;
        break;
      case "$nin":
        if (Array.isArray(operand) && operand.some((value) => value === stored)) return false;
        break;
      case "$gt":
        if (typeof stored !== "number" || typeof operand !== "number" || !(stored > operand)) return false;
        break;
      case "$gte":
        if (typeof stored !== "number" || typeof operand !== "number" || !(stored >= operand)) return false;
        break;
      case "$lt":
        if (typeof stored !== "number" || typeof operand !== "number" || !(stored < operand)) return false;
        break;
      case "$lte":
        if (typeof stored !== "number" || typeof operand !== "number" || !(stored <= operand)) return false;
        break;
      default:
        return false;
    }
  }
  return true;
}

/**
 * Reads one row of metadata against a Chroma where document, exactly as Chroma would: `$and`/`$or` logical clauses,
 * every key/operator clause AND-ed, a bare value shorthand for equality. The in-memory store filters with this so
 * its semantics are the database's, not a second dialect.
 */
export function matchesChromaStyleFilter(metadata: Record<string, unknown>, filter: SearchFilter | undefined): boolean {
  if (filter === undefined || filter === null) return true;
  if (!isRecord(filter)) return false;
  for (const [key, clause] of Object.entries(filter)) {
    if (key === "$and") {
      if (!Array.isArray(clause) || !clause.every((sub) => matchesChromaStyleFilter(metadata, sub as SearchFilter))) return false;
      continue;
    }
    if (key === "$or") {
      if (!Array.isArray(clause) || !clause.some((sub) => matchesChromaStyleFilter(metadata, sub as SearchFilter))) return false;
      continue;
    }
    const stored = metadata[key];
    if (isRecord(clause) && Object.keys(clause).every((op) => op.startsWith("$"))) {
      if (!matchesOperators(stored, clause)) return false;
    } else if (stored !== clause) {
      return false;
    }
  }
  return true;
}
