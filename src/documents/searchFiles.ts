import path from "node:path";
import type { ResolvedConfig } from "../config.js";
import { HttpError } from "../http/errors.js";
import { normalizeForKeywords } from "../keywordIndex/normalize.js";
import type { RagCollection } from "../collections/types.js";
import type { VectorStoreAdapter } from "../vectorStores/types.js";
import { listCollectionFiles, resolveCollectionSource } from "./collectionFiles.js";

/**
 * The documents a search names: the API's `files` list turned into the `sourcePath` values the chunks store.
 *
 * A client names a document the way the collection's document list names it (the name relative to the
 * collection's own folder, "/" separated — the same string the search results and `ragstation_list_documents`
 * give), or a folder of documents by its path with a trailing slash (`reports/2026/`, every document under it,
 * recursively); the server turns that into the absolute paths each chunk carries in `metadata.sourcePath` by
 * joining the collection's folder, which is the mapping the delete route already uses. A folder is expanded
 * here, against the document list, so the vector stores keep their one exact-match filter shape — no database's
 * filter language offers a portable path-prefix match (docs/architecture.md), and the same list limits the
 * keyword index of hybrid search. Names are checked against the document list, so a wrong name is refused
 * whatever root the index was built under, and an unknown one is answered with the collection's own closest
 * names as suggestions.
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
 * The matcher of one collection's names: the name of the document list a request's name stands for, or undefined
 * when the collection holds nothing like it.
 *
 * A name the list holds **word for word** stands for itself, whatever else folds to it: on a case-sensitive file
 * system a folder can hold `Rapor.md` and `rapor.md` at once, and a request for either one must search that one
 * and not the other. Only when the list holds no such name does the folded match take over (letter case and
 * Turkish letters are not a difference), and then the first of them the folder scan lists is the one.
 */
export function fileNameMatcher(listed: readonly string[]): (requested: string) => string | undefined {
  const exact = new Set(listed.map((name) => name.normalize("NFC")));
  const byFoldedName = new Map<string, string>();
  for (const name of listed) {
    const folded = normalizeForKeywords(name);
    if (!byFoldedName.has(folded)) byFoldedName.set(folded, name);
  }
  return (requested) => {
    const wanted = requested.normalize("NFC");
    return exact.has(wanted) ? wanted : byFoldedName.get(normalizeForKeywords(wanted));
  };
}

/**
 * The folder paths of a collection's document list, each with its trailing slash, in the order the scan first
 * shows them: `hr/policies/leave.pdf` gives `hr/` and `hr/policies/`. A file at the root is in no folder. Empty
 * folders are not here — they hold no document, so a search cannot name them either.
 */
function folderNamesOf(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const folders: string[] = [];
  for (const name of names) {
    const parts = name.split("/");
    let prefix = "";
    for (let index = 0; index < parts.length - 1; index += 1) {
      prefix += `${parts[index]}/`;
      if (!seen.has(prefix)) {
        seen.add(prefix);
        folders.push(prefix);
      }
    }
  }
  return folders;
}

/**
 * The document names under one folder, in the scan's order: every name below `requested` (which ends in `/`),
 * so the trailing slash is also the boundary — `reports/2026/` matches `reports/2026/sub/a.pdf` and never
 * `reports/2026-other/b.pdf`. Empty when the collection holds no document under that folder.
 *
 * Exact and folded matching work as `fileNameMatcher` does for one file: a folder path the list holds word for
 * word is used as it is, whatever else folds to it; only when nothing matches exactly does the folded prefix
 * (letter case and Turkish letters are not a difference) take over. A folded request then names the one folder
 * of its first match, as one folded file name matches one file — on a case-sensitive file system `Rapor/` and
 * `rapor/` can both exist, and a request that is neither must not search both.
 */
function expandFolder(names: readonly string[], requested: string): string[] {
  const wanted = requested.normalize("NFC");
  const exact = names.filter((name) => name.normalize("NFC").startsWith(wanted));
  if (exact.length > 0) return exact;
  const foldedWanted = normalizeForKeywords(wanted);
  const folded = names.filter((name) => normalizeForKeywords(name).startsWith(foldedWanted));
  if (folded.length === 0) return [];
  const depth = wanted.split("/").length - 1;
  const canonical = `${folded[0]!.split("/").slice(0, depth).join("/")}/`;
  return folded.filter((name) => name.startsWith(canonical));
}

/**
 * Checks a request's `files` against the collection's document list and answers the stored `sourcePath` of each.
 *
 * A name ending in `/` is a folder: it stands for every document under it, recursively, as the document list
 * names them. A folder that holds no document of the collection is unknown, as a wrong file name is — an empty
 * scope must never silently search everything or nothing.
 *
 * Throws `HttpError` 400 `SEARCH_FILES_TOO_MANY` when the list is longer than the setting `maxSearchFiles` or the
 * folders it names expand beyond it (the limit counts the documents the search reads, not the entries typed),
 * and 400 `SEARCH_FILES_NOT_FOUND` when a name is not a document or folder of the collection; the second's
 * `details.files` lists every unknown name with up to `MAX_FILE_SUGGESTIONS` similar names of the collection,
 * and the message points to the document list when nothing is close.
 *
 * The returned documents are in the order the request gave them, a folder's documents in the document list's
 * order, with repeats left out — a file named twice, or already inside a named folder, is searched once.
 * A document the collection holds but has never indexed (an unsupported file type, or a change not indexed yet)
 * is a document of the collection: it is accepted and simply has no chunks to return.
 */
export async function resolveSearchFiles(input: {
  runtimeConfig: ResolvedConfig;
  collection: Pick<RagCollection, "id" | "sourceFolder">;
  files: readonly string[];
}): Promise<SearchFileScope> {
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
  // The root as a folder is the whole collection, which is no search limit: `files` left out already means that.
  if (files.some((name) => /^\/+$/.test(name))) {
    throw new HttpError(400, "INVALID_REQUEST_BODY",
      "A folder that means the whole collection is not a search limit: leave `files` out to search the whole collection.");
  }

  const source = await resolveCollectionSource(runtimeConfig, collection);
  const listed = await listCollectionFiles(source.folder);
  const names = listed.map((file) => file.name);
  const matchName = fileNameMatcher(names);

  const documents: SearchFile[] = [];
  const unknown: string[] = [];
  const seen = new Set<string>();
  const addDocument = (listedName: string) => {
    if (seen.has(listedName)) return;
    seen.add(listedName);
    documents.push({ name: listedName, sourcePath: path.join(source.folder, listedName) });
  };
  for (const name of files) {
    if (name.endsWith("/")) {
      const expanded = expandFolder(names, name);
      if (expanded.length === 0) {
        unknown.push(name);
        continue;
      }
      for (const listedName of expanded) addDocument(listedName);
      continue;
    }
    const listedName = matchName(name);
    if (listedName === undefined) {
      unknown.push(name);
      continue;
    }
    addDocument(listedName);
  }

  if (unknown.length > 0) {
    // Folders are offered next to the files: a forgotten sub-folder may be a folder search waiting for its
    // trailing slash, and a folder typo is closest to the folder that exists.
    const suggestions: FileSuggestion[] = unknown.map((name) => ({ name, suggestions: suggestFileNames(name, [...names, ...folderNamesOf(names)]) }));
    const nothingClose = suggestions.every((entry) => entry.suggestions.length === 0);
    const named = unknown.length === 1
      ? unknown[0]!.endsWith("/")
        ? `${JSON.stringify(unknown[0])} is not a folder of this collection.`
        : `${JSON.stringify(unknown[0])} is not a document of this collection.`
      : `${unknown.length} of the names in this request are not documents or folders of this collection.`;
    // With nothing close there is nothing in details to read, so the message says where the names are.
    const message = nothingClose
      ? `${named} Nothing in it is close to ${unknown.length === 1 ? "that name" : "those names"}. See the collection's document list for the names it holds.`
      : `${named} The closest names of the collection are in details.files.`;
    throw new HttpError(400, "SEARCH_FILES_NOT_FOUND", message, { files: suggestions });
  }

  // The limit counts the documents the search reads: one folder entry can stand for many, and the database
  // filter carries every one of them.
  if (documents.length > maxSearchFiles) {
    throw new HttpError(400, "SEARCH_FILES_TOO_MANY",
      `A search reads at most ${maxSearchFiles} documents (the server setting maxSearchFiles); the names given here expand to ${documents.length}.`,
      { maxSearchFiles, documents: documents.length });
  }

  return { documents, files };
}

/**
 * How long the other-root check may take (`filesStoredUnderAnotherRoot`). The read of the collection's stored
 * paths looks at every chunk, so it has one deadline of its own, whatever the index holds; when it comes the
 * request keeps the answer it would have had. The one caller in src/rag.ts passes the search's own budget instead.
 */
export const SOURCE_PATH_READ_TIMEOUT_MS = 30_000;

/** One document a search reads: the collection's own name for it and the path its chunks carry. */
export type SearchFile = { name: string; sourcePath: string };

/**
 * The documents a search is limited to: what the client named and what the index stores. `files` is what the
 * request gave (its order and its repeats, what the answer echoes and the audit row keeps); `documents` are the
 * documents behind it, without repeats, each with the stored path its chunks carry.
 */
export type SearchFileScope = {
  documents: SearchFile[];
  files: readonly string[];
};

/**
 * A path split into the parts to compare: both separators (a path stored on one machine and read on another
 * carries the other one's) and lower case (the file system of the machine that indexed it may not mind the case).
 */
function pathSegments(value: string): string[] {
  return value.split(/[/\\]/u).filter((segment) => segment !== "").map((segment) => segment.toLowerCase());
}

/**
 * True when `stored` is a chunk of `file` written under **another root**: it ends with the document's own name
 * (so it is that document, and no other document of one collection has that name), and it is not the path this
 * server builds for it — the index was built elsewhere (an index copied from another machine or root, or chunks
 * an incremental re-index copied from such a build), so no filter on this server's path can find those chunks.
 */
export function storedUnderAnotherRoot(stored: string, file: SearchFile): boolean {
  const tail = pathSegments(file.name);
  const segments = pathSegments(stored);
  if (tail.length === 0 || segments.length < tail.length) return false;
  for (let index = 0; index < tail.length; index += 1) {
    if (tail[index] !== segments[segments.length - tail.length + index]) return false;
  }
  return stored !== file.sourcePath;
}

/**
 * What a search limited to documents reads when it found no chunk at all: the documents whose chunks the index
 * stores under another root (`storedUnderAnotherRoot`), so the caller can say so instead of answering nothing.
 *
 * It asks the adapter for **every distinct** stored path of the collection (`VectorStoreAdapter.distinctSourcePaths`,
 * one call, only on this path: a search that finds chunks never comes here) and answers the documents of `scope`
 * whose chunks it finds among them. The answer is the collection's own, not a sample of the chunks the database
 * happens to give first, so a named document is recognised however many chunks the index holds before it.
 *
 * The whole read runs under one deadline (`timeoutMs`, default `SOURCE_PATH_READ_TIMEOUT_MS`), which the caller's
 * `signal` is folded into: an index too large to read in time stops the check, and the caller answers the search as
 * it would have without it rather than failing.
 *
 * The deadline is a timer of this file's own, not `AbortSignal.timeout`, whose timer is **unref'd** and so does not
 * keep the process running: a wait whose only pending work is that deadline never ends — the process ends with the
 * read still pending, which is what cancelled these unit tests on Linux CI. It is not `withTimeoutAndAbort` either:
 * that settles the caller's wait, while the adapter has to be *told* to stop, by the signal, and the caller's own
 * abort reason has to reach the caller. The timer is cleared when the read ends, so none outlives it.
 */
export async function filesStoredUnderAnotherRoot(input: {
  adapter: VectorStoreAdapter;
  collectionName: string;
  scope: SearchFileScope;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<SearchFile[]> {
  const timeoutMs = input.timeoutMs ?? SOURCE_PATH_READ_TIMEOUT_MS;
  const deadlineController = new AbortController();
  const deadlineTimer = setTimeout(() => {
    deadlineController.abort(new DOMException(`Reading the stored paths took longer than ${timeoutMs}ms.`, "TimeoutError"));
  }, timeoutMs);
  const deadline = deadlineController.signal;
  const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
  try {
    const stored = await input.adapter.distinctSourcePaths({
      collectionName: input.collectionName,
      timeoutMs,
      signal,
    });
    if (stored.length === 0) return [];
    return input.scope.documents.filter((file) => stored.some((storedPath) => storedUnderAnotherRoot(storedPath, file)));
  } finally {
    clearTimeout(deadlineTimer);
  }
}