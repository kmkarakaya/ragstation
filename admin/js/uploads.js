/**
 * The bookkeeping of an upload in the Documents tab: how the picked files are split into requests, what one
 * request's answer does to each file's bar, and when the report can hand over to the document list.
 *
 * It imports nothing and touches no DOM, so it runs in Node and is tested (test/admin.uploads.test.ts);
 * admin/js/views/documents.js draws what comes back.
 */

/**
 * The file name the server stores and answers with. Every upload goes through the same normalisation there
 * (`checkUploadName` in src/documents/collectionFiles.ts), so an answer has to be matched in that form: a
 * name written in NFD, the way macOS writes it, or with spaces at the ends is stored trimmed and normalised,
 * and would never find its own entry back under the text the browser sent.
 */
export function normalizeUploadName(name) {
    return String(name ?? "").normalize("NFC").trim();
}

/** A file over the server's size limit is marked without being sent. No limit known (0) means no pre-check. */
export function isOverSizeLimit(size, maxBytes) {
    return maxBytes > 0 && size > maxBytes;
}

/** The entries split into batches of at most `maxPerRequest`, in the order they were picked. */
export function planUploadBatches(entries, maxPerRequest) {
    const size = Math.max(1, Math.trunc(Number(maxPerRequest)) || 1);
    const batches = [];
    for (let start = 0; start < entries.length; start += size) {
        batches.push(entries.slice(start, start + size));
    }
    return batches;
}

/**
 * Spreads the bytes one request has sent over the files of its batch, in the order they were sent: each file
 * takes the bytes that arrive after the ones before it.
 *
 * `loaded` counts the whole multipart body and `total` is that body's length, boundaries and part headers
 * included, so it is scaled onto the files' own bytes first. Unscaled, a bar reads 100% while its file still
 * has bytes to send and the last one only reaches the end at the trailing boundary.
 */
export function applyRequestProgress(batch, loaded, total) {
    const bytes = batch.reduce((sum, entry) => sum + entry.file.size, 0);
    const scale = total > 0 ? bytes / total : 1;
    let offset = 0;
    for (const entry of batch) {
        entry.loaded = Math.max(0, Math.min(entry.file.size, loaded * scale - offset));
        offset += entry.file.size;
    }
}

/**
 * Applies one request's answer to the entries of its batch and returns what the toast and the "Not uploaded"
 * list need: `uploaded`, the names the server stored, and `rejections`.
 *
 * `answer` is `{ uploaded, rejected, reason }`: the server's own lists when it answered 201, its
 * `details.rejected` when it refused the request, and `reason` for the files of the batch that its answer
 * named in neither list — those were not stored. Names are matched the way the server writes them
 * (normalizeUploadName), and two files can share one, so a name's entries are handed out in the order they
 * were sent.
 */
export function applyUploadAnswer(batch, answer) {
    const queues = new Map();
    for (const entry of batch) {
        const name = normalizeUploadName(entry.file.name);
        if (!queues.has(name)) queues.set(name, []);
        queues.get(name).push(entry);
    }
    const take = (name) => {
        const queue = queues.get(normalizeUploadName(name));
        return queue && queue.length > 0 ? queue.shift() : null;
    };
    const uploaded = [];
    const rejections = [];
    for (const item of answer?.uploaded || []) {
        const entry = take(item.name);
        if (!entry) continue;
        entry.status = "done";
        entry.loaded = entry.total;
        uploaded.push(item.name);
    }
    for (const rejection of answer?.rejected || []) {
        const entry = take(rejection.name);
        rejections.push({ name: rejection.name, reason: rejection.reason });
        if (!entry) continue;
        entry.status = "rejected";
        entry.reason = rejection.reason;
        entry.loaded = entry.total;
    }
    for (const entry of batch) {
        if (entry.status !== "uploading") continue;
        entry.status = "failed";
        entry.reason = answer?.reason || "Not uploaded";
    }
    return { uploaded, rejections };
}

/**
 * True when every file of the upload was stored, so the report can hand over to the document list. A file
 * refused, one dropped for being over the size limit and one never tried all stay on screen: the user asked
 * for those files and has to be told what happened to them.
 */
export function uploadReportComplete(entries) {
    return entries.length > 0 && entries.every((entry) => entry.status === "done");
}