/**
 * The bookkeeping of an upload in the Documents tab: how the picked files are split into requests, what one
 * request's answer does to each file's bar, the loop that sends the batches and stops when the session ends,
 * and when the report can hand over to the document list.
 *
 * It imports nothing and touches no DOM, so it runs in Node and is tested (test/admin.uploads.test.ts);
 * admin/js/views/documents.js draws what comes back and performs the requests it is given.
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

/** The reason a file the upload never reached reports: the session ended before its batch went out. */
const NOT_SENT = "The upload was stopped before this file was sent.";

/**
 * Sends an upload's batches one after another and reports what happened to every file.
 *
 * Nothing here touches the DOM or the network: `send` performs one batch's request (it resolves with the
 * server's answer and rejects with the error), `stopped` is asked before every batch and `onBatch` lets the
 * caller redraw. The loop goes on after the panel opens another collection — the user picked these files for
 * the collection the upload started in, so they still go there — and only a stop keeps it from sending the
 * batch that is next: a stopped upload is the session ending, and nothing may go out after that.
 *
 * `maxBytes` is the server's largest file and `formatSize` prints it (`0` means no limit is known and the
 * server's own answer decides). Returns `{ uploaded, rejected, notSent, stopped, error }`: the names the server
 * stored, and with the reason each of every file that did not go in — one the server refused (`rejected`), one
 * over the size limit, one of a batch that was never sent because the upload stopped or a request failed
 * (`notSent`). `error` is set when a request failed for a reason the server did not answer with; the upload
 * then ends there and the files it never reached are in `notSent`.
 */
export async function runUpload({ entries, maxPerRequest, maxBytes = 0, formatSize = (size) => String(size), send, stopped = () => false, onBatch = () => {} }) {
    const report = { uploaded: [], rejected: [], notSent: [], stopped: false, error: null };
    /** Marks a file that never went up, so the report counts it and its bar says why. */
    const leave = (entry, reason, status = "failed") => {
        entry.status = status;
        entry.reason = reason;
        report.notSent.push({ name: entry.file.name, reason });
    };
    // A file over the server's size limit is marked without being sent; the rest go in batches it accepts.
    const pending = [];
    for (const entry of entries) {
        if (isOverSizeLimit(entry.file.size, maxBytes)) leave(entry, `Larger than the ${formatSize(maxBytes)} limit (Settings > Uploads > Largest file).`);
        else pending.push(entry);
    }
    const batches = planUploadBatches(pending, maxPerRequest);
    for (let index = 0; index < batches.length; index += 1) {
        if (stopped()) {
            report.stopped = true;
            // This batch and every one after it never goes out; each of those files says so.
            for (const entry of batches.slice(index).flat()) leave(entry, NOT_SENT, "skipped");
            onBatch(report);
            break;
        }
        const batch = batches[index];
        for (const entry of batch) {
            entry.status = "uploading";
            entry.loaded = 0;
        }
        onBatch(report);
        try {
            const answer = await send(batch);
            // The panel may have moved to another collection while this request ran. Its answer belongs to the
            // collection the files went to and to this report, and to no tab: it is counted here and reported
            // when the upload ends, wherever the user is by then.
            const applied = applyUploadAnswer(batch, answer);
            report.uploaded.push(...applied.uploaded);
            report.rejected.push(...applied.rejections);
        } catch (error) {
            // A file the server refuses (its type, its name, its size) is reported on its bar; the upload goes on.
            if (Array.isArray(error?.details?.rejected)) {
                report.rejected.push(...applyUploadAnswer(batch, { rejected: error.details.rejected }).rejections);
            } else if (error?.status === 413) {
                applyUploadAnswer(batch, { reason: error.message });
            } else {
                report.error = error;
                break;
            }
        }
        onBatch(report);
    }
    // A request that failed left its own files unfinished and the ones after it untried; the upload ends there.
    if (report.error) {
        for (const entry of entries) {
            if (entry.status === "uploading") leave(entry, "Not uploaded");
            else if (entry.status === "pending") leave(entry, "Not uploaded", "skipped");
        }
        onBatch(report);
    }
    return report;
}

/**
 * The toast of an upload the tab on screen is not showing. The files went to the collection the upload was
 * started in, so the message names that collection and says what became of every file — stored, refused, not
 * sent — because nothing of the upload is drawn where the user is now.
 */
export function uploadFinishedMessage(collectionName, report, errorText = "") {
    const where = `"${collectionName || "the collection"}"`;
    const count = (number, noun) => `${number} ${noun}${number === 1 ? "" : "s"}`;
    const wrong = [];
    if (report.rejected.length > 0) wrong.push(`${count(report.rejected.length, "file")} refused`);
    if (report.notSent.length > 0) wrong.push(`${count(report.notSent.length, "file")} not sent`);
    if (errorText) wrong.push(`the request failed (${errorText})`);
    if (report.uploaded.length === 0) return `No documents were uploaded to ${where}${wrong.length > 0 ? `: ${wrong.join(", ")}` : ""}.`;
    const rest = wrong.length > 0 ? `, but ${wrong.join(", ")}` : "";
    return `${count(report.uploaded.length, "document")} ${report.uploaded.length === 1 ? "was" : "were"} uploaded to ${where}${rest}. `
        + `Open ${where} to see them, and re-index it to make them searchable.`;
}
