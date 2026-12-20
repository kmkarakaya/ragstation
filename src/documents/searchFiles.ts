import path from "node:path";
import type { ResolvedConfig } from "../config.js";
import { HttpError } from "../http/errors.js";
import { normalizeForKeywords } from "../keywordIndex/normalize.js";
import type { RagCollection } from "../collections/types.js";
import { listCollectionFiles, resolveCollectionSource } from "./collectionFiles.js";

/**
 * The documents a search names: the API's `files` list turned into the `sourcePath` values the chunks store.
 *
 * A client names a document the way the collection's document list names it (the name relative to the
 * collection's own folder, "/" separated — the same string the search results and `ragstation_list_documents`
 * give); the server turns that into the absolute path each chunk carries in `metadata.sourcePath` by joining the
 * collection's folder, which is the mapping the delete route already uses. Names are checked against the document
 * list, so a wrong name is refused whatever root the index was built under, and an unknown one is answered with
 * the collection's own closest names as suggestions.
 */

/** How many similar names of the collection one unknown name is answered with. */
export const MAX_FILE_SUGGESTIONS = 3;

/** A name of the collection offered for one that is not there. */
export type FileSuggestion = { name: string; suggestions: string[] };

/**
 * How far two names may be apart and still be offered: nothing at all under five characters (only a case,
 * diacritic or Turkish-letter difference then matches), one up to eight, two up to sixteen, three above.
 */
function toleranceFor(length: number): number {
  if (length < 5) return 0;
  if (length < 9) return 1;
  if (length < 17) return 2;
  return 3;
}

/**
 * Levenshtein distance, stopped at `limit`: a name further apart than the limit is never a suggestion, and the
 * comparison of a long collection against one unknown name stays cheap.
 */
function distanceWithin(a: string, b: string, limit: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let rowMinimum = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const value = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + cost);
      current.push(value);
      if (value < rowMinimum) rowMinimum = value;
    }
    if (rowMinimum > limit) return limit + 1;
    previous = current;
  }
  return previous[b.length]!;
}

const baseNameOf = (name: string) => name.slice(name.lastIndexOf("/") + 1);
const withoutExtension = (name: string) => name.replace(/\.[^./\\]+$/, "");

/**
 * The collection's names that look like `unknown`, closest first and at most `limit` of them: the same name in
 * another letter case or with Turkish letters (both folded before they are compared), a small spelling difference,
 * a forgotten sub-folder (the file's own name compared) or a forgotten extension (the name without it). Empty when
 * nothing in the collection is close enough.
 */
export function suggestFileNames(unknown: string, known: readonly string[], limit: number = MAX_FILE_SUGGESTIONS): string[] {
  const wanted = normalizeForKeywords(unknown.normalize("NFC"));
  if (wanted === "") return [];
  const scored: Array<{ name: string; distance: number }> = [];
  for (const candidate of known) {
    const full = normalizeForKeywords(candidate);
    const base = normalizeForKeywords(baseNameOf(candidate));
    const stem = normalizeForKeywords(withoutExtension(baseNameOf(candidate)));
    const wantedStem = normalizeForKeywords(withoutExtension(baseNameOf(unknown)));
    const distance = Math.min(
      distanceWithin(wanted, full, 3),
      distanceWithin(wanted, base, 3),
      wantedStem === "" ? Infinity : distanceWithin(wantedStem, stem, 3),
    );
    const tolerance = toleranceFor(Math.max(wanted.length, full.length));
    if (distance <= tolerance) scored.push({ name: candidate, distance });
  }
  scored.sort((left, right) => left.distance - right.distance || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  return scored.slice(0, limit).map((entry) => entry.name);
}

/**
 * Checks a request's `files` against the collection's document list and answers the stored `sourcePath` of each.
 *
 * Throws `HttpError` 400 `SEARCH_FILES_TOO_MANY` when the list is longer than the setting `maxSearchFiles`, and
 * 400 `SEARCH_FILES_NOT_FOUND` when a name is not a document of the collection; the second's `details.files` lists
 * every unknown name with up to `MAX_FILE_SUGGESTIONS` similar names of the collection, and the message points to
 * the document list when nothing is close.
 *
 * The returned `sourcePaths` are in the order the request gave them, with repeats left out. A document the
 * collection holds but has never indexed (an unsupported file type, or a change not indexed yet) is a document of
 * the collection: it is accepted and simply has no chunks to return.
 */
export async function resolveSearchFiles(input: {
  runtimeConfig: ResolvedConfig;
  collection: Pick<RagCollection, "id" | "sourceFolder">;
  files: readonly string[];
}): Promise<{ files: string[]; sourcePaths: string[] }> {
  const { runtimeConfig, collection } = input;
  const files = input.files.map((name) => name.normalize("NFC").trim()).filter((name) => name !== "");
  if (files.length === 0) {
    throw new HttpError(400, "INVALID_REQUEST_BODY", "Name at least one document in `files`, or leave it out to search the whole collection.");
  }
  const maxSearchFiles = runtimeConfig.maxSearchFiles;
  if (files.length > maxSearchFiles) {
    throw new HttpError(400, "SEARCH_FILES_TOO_MANY",
      `A search names at most ${maxSearchFiles} documents (the server setting maxSearchFiles); this one named ${files.length}.`,
      { maxSearchFiles, given: files.length });
  }

  const source = await resolveCollectionSource(runtimeConfig, collection);
  const listed = await listCollectionFiles(source.folder);
  const names = listed.map((file) => file.name);
  // Names are matched the way suggestions are: folded, so a letter case or a Turkish letter is not a difference.
  const byFoldedName = new Map<string, string>();
  for (const name of names) {
    const folded = normalizeForKeywords(name);
    if (!byFoldedName.has(folded)) byFoldedName.set(folded, name);
  }

  const sourcePaths: string[] = [];
  const unknown: string[] = [];
  const seen = new Set<string>();
  for (const name of files) {
    const listedName = byFoldedName.get(normalizeForKeywords(name));
    if (listedName === undefined) {
      unknown.push(name);
      continue;
    }
    if (seen.has(listedName)) continue;
    seen.add(listedName);
    sourcePaths.push(path.join(source.folder, listedName));
  }

  if (unknown.length > 0) {
    const suggestions: FileSuggestion[] = unknown.map((name) => ({ name, suggestions: suggestFileNames(name, names) }));
    const nothingClose = suggestions.every((entry) => entry.suggestions.length === 0);
    const named = unknown.length === 1
      ? `${JSON.stringify(unknown[0])} is not a document of this collection.`
      : `${unknown.length} of the documents named in this request are not documents of this collection.`;
    // With nothing close there is nothing in details to read, so the message says where the names are.
    const message = nothingClose
      ? `${named} Nothing in it is close to ${unknown.length === 1 ? "that name" : "those names"}. See the collection's document list for the names it holds.`
      : `${named} The closest names of the collection are in details.files.`;
    throw new HttpError(400, "SEARCH_FILES_NOT_FOUND", message, { files: suggestions });
  }

  return { files, sourcePaths };
}