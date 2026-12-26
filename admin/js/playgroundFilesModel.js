/**
 * Pure rules of the Try it tab's document choice (no DOM), so they can be unit-tested
 * (test/admin.playgroundFiles.test.ts). The list comes from GET /v1/admin/collections/:id/files, which lists every
 * file of the collection folder; only files the indexer reads can be searched, so the others are left out. The MCP
 * list tool bounds its answer to 200 documents in the server (MAX_LISTED_DOCUMENTS); this admin route does not, so
 * the panel shows what the route gives and caps the choice at maxSearchFiles, the setting the API reports.
 */

/**
 * The searchable names of an admin files answer: only `supported` files, trimmed, unique, sorted by name (the order
 * the MCP list tool answers them in). The note says what is not offered, so a collection with unreadable files does
 * not look like a collection that lost them.
 */
export function playgroundDocumentList(response) {
  const files = Array.isArray(response?.files) ? response.files : [];
  const names = [];
  const seen = new Set();
  let unsupported = 0;
  files.forEach((file) => {
    if (!file || typeof file.name !== "string") return;
    const name = file.name.trim();
    if (!name) return;
    if (file.supported !== true) {
      unsupported += 1;
      return;
    }
    if (seen.has(name)) return;
    seen.add(name);
    names.push(name);
  });
  names.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const total = files.length;
  let note = `${names.length} document${names.length === 1 ? "" : "s"}.`;
  if (total === 0) note = "This collection has no documents yet.";
  else if (unsupported > 0) {
    note = `${names.length} of ${total} files can be searched; the ${unsupported} other${unsupported === 1 ? "" : "s"} ${unsupported === 1 ? "is" : "are"} not read by the indexer.`;
  }
  return { names, total, unsupported, note };
}

/** The Files per search setting as the picker's limit: the API's number only, never a default of the panel's own. */
export function playgroundFilesLimit(serverLimit) {
  const limit = Number(serverLimit);
  return Number.isFinite(limit) && limit > 0 ? limit : null;
}

/** The request body with `files` when documents are chosen; an empty choice leaves the field out entirely. */
export function playgroundFilesBody(body, chosen) {
  const next = { ...(body && typeof body === "object" ? body : {}) };
  const files = (Array.isArray(chosen) ? chosen : [])
    .map((name) => (typeof name === "string" ? name.trim() : ""))
    .filter((name) => name !== "");
  if (files.length > 0) next.files = files;
  return next;
}

/** The search body of one run: question, k when the mode takes it, and files when documents are chosen. */
export function playgroundSearchBody({ question, k = null }, chosen) {
  const body = { question };
  if (k !== null && k !== undefined && Number.isFinite(Number(k))) body.k = Number(k);
  return playgroundFilesBody(body, chosen);
}

/** What the result view says about the documents searched: the entries the answer echoed, as it gave them. */
export function describeSearchedFiles(files) {
  if (!Array.isArray(files) || files.length === 0) return "";
  return files
    .map((file) => (typeof file === "string" ? file.trim() : ""))
    .filter((file) => file !== "")
    .join(", ");
}
