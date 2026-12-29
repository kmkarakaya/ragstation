import { adminCollectionFileContentUrl, adminCollectionFilesUrl, adminMutationRequest, adminUploadRequest, apiRequest, normalizeError } from "../api.js";
import { canAdminAction } from "../auth.js";
import { confirmDialog } from "../dialog.js";
import { SLOW_SERVER_TEXT, appendChildren, appendText, clearNode, createBadge, createButton, createEl, formatBytes, formatCount, formatDateTime, showErrorToast, showToast, startSlowNotice } from "../dom.js";
import { describeUploadLimits } from "../serverInfo.js";
import { elements, state } from "../state.js";
import { watchJob } from "../jobWatch.js";
import { applyRequestProgress, runUpload, uploadFinishedMessage, uploadReportComplete } from "../uploads.js";
import { loadAdminCollectionDetail, mergeCollectionIntoState } from "./collections.js";
import { reindexCollection, renderCollectionIndexStateBanner } from "./inspector.js";
import { settingValues } from "./settings.js";

// ---- Documents tab (a client of the files API) ----

/**
 * The OCR answer of the documents API for one file (src/ingestion/ocrNeed.ts): a PNG/JPEG (`image_file`), a PDF with
 * a page without a text layer (`scanned_pages`), a file that needs nothing (`has_text`), or nothing at all (`null`):
 * RAGStation has not read this file, or not in this form. The first two are the ones the tab marks while the
 * collection has OCR off; an unknown answer is never guessed at.
 */
function needsOcr(file) {
  return file.ocrNeed === "image_file" || file.ocrNeed === "scanned_pages";
}

// The uploads of the session, tracked here and not in state.files: resetFilesTab() replaces that object
// whenever the selection changes, so an upload keeps its own entries and the collection it was started in finds
// it again when it is opened. An upload that ended stays while a file did not go in, so that opening the
// collection shows its report; one that ended with every file stored is dropped, the document list saying all
// of it. A set and not one variable because a collection switch leaves its upload running while another one may
// start in the collection opened, and a sign-out has to reach every one of them. A collection has at most one
// upload of its own at a time: the tab refuses a second while it shows the first (uploadCollectionDocuments).
const uploads = new Set();

/**
 * The session has ended (sign-out): no further batch of an upload still sending goes out, and the ones that have
 * ended leave the screen with it. What already went up stays in the collection it went to; the files still to
 * come are only marked as not sent in the upload's own report, which is not shown anywhere: a stopped upload
 * draws nothing and toasts nothing (uploadCollectionDocuments), so the next sign-in sees neither that upload
 * nor its report. They leave the set here as well: nothing can show one again (showUploadOf() skips a stopped
 * upload, and the ones that ended have already been through endUpload()), so staying would hold the picked
 * files and their report for the session that follows for nothing.
 */
export function stopUploadsInFlight() {
    // The set is emptied and every upload marked, over a copy: the flag is what keeps a stopped upload from
    // sending its next batch (the loop asks the upload itself), while the set is only what a collection's tab
    // can show again.
    const session = [...uploads];
    uploads.clear();
    for (const upload of session) upload.stopped = true;
}

export function resetFilesTab() {
    // An upload started in the collection that is closing is not stopped here: the user picked those files for
    // that collection, so its remaining batches still go there. It only stops drawing until that collection is
    // opened again, because the state.files it drew into is replaced below.
    state.files = { collectionId: null, data: null, loading: false, uploading: false, error: null, rejected: [], upload: null };
    showUploadOf(state.selectedCollection?.id);
    renderCollectionFiles();
}

/**
 * Shows the collection's upload in the tab just built: the one still sending, whose bars move and which no
 * second upload may run beside, or the last one that ended with a file that did not go in. A collection with
 * neither shows no upload. The entries are the upload's own array, which is what makes uploadIsOnScreen() true
 * again, so the upload goes on as if the user had never left.
 */
function showUploadOf(collectionId) {
    if (!collectionId) return;
    let ended = null;
    for (const upload of uploads) {
        if (upload.collectionId !== collectionId || upload.stopped) continue;
        if (!upload.done) {
            state.files.upload = { entries: upload.entries };
            state.files.uploading = true;
            return;
        }
        ended = upload;
    }
    if (!ended) return;
    state.files.upload = { entries: ended.entries };
    state.files.rejected = [...ended.report.rejected, ...ended.report.notSent];
}

/**
 * True while the tab on screen still shows this upload. A collection switch or a sign-out replaces state.files,
 * so an upload that is no longer the one the tab shows neither draws into it nor writes to it; opening the
 * collection it was started in again puts it back (showUploadOf), except after a sign-out, which takes it for
 * good: the next session sees neither the upload nor its report.
 */
function uploadIsOnScreen(upload) {
    return state.files.upload?.entries === upload.entries;
}

export function setFilesUploadStatus(text) {
    if (!elements.filesUploadStatus) return;
    elements.filesUploadStatus.textContent = text || "";
    elements.filesUploadStatus.classList.toggle("hidden", !text);
}

export async function loadCollectionFiles({ quiet = false } = {}) {
    const id = state.selectedCollection?.id;
    if (!id) return;
    if (!quiet) {
        state.files.loading = true;
        state.files.slow = false;
        renderCollectionFiles();
    }
    // A visible load that takes long says so (the server may be busy indexing); nothing is guessed about why.
    const stopSlowNotice = quiet ? () => {} : startSlowNotice(() => {
        if (state.selectedCollection?.id !== id || !state.files.loading) return;
        state.files.slow = true;
        renderCollectionFiles();
    });
    const before = JSON.stringify([state.files.data, state.files.error ? normalizeError(state.files.error).message : null]);
    try {
        const data = await apiRequest(adminCollectionFilesUrl(id));
        if (state.selectedCollection?.id !== id) return;
        state.files.collectionId = id;
        state.files.data = data;
        state.files.error = null;
        state.files.loadedAt = new Date().toISOString();
    } catch (error) {
        if (state.selectedCollection?.id !== id) return;
        state.files.error = error;
        if (!quiet) showErrorToast(error, "Failed to load documents");
    } finally {
        stopSlowNotice();
        if (state.selectedCollection?.id === id) {
            state.files.loading = false;
            state.files.slow = false;
            const changed = JSON.stringify([state.files.data, state.files.error ? normalizeError(state.files.error).message : null]) !== before;
            if (!quiet || changed) renderCollectionFiles();
            // Kept on screen after a failed refresh: say so, and when the list was loaded.
            if (state.files.error && state.files.data) {
                setFilesUploadStatus(`Could not refresh the documents (${normalizeError(state.files.error).message}). Showing the list loaded at ${formatDateTime(state.files.loadedAt)}.`);
            }
        }
    }
}

/** The note of a server-folder collection; the check interval is the server's setting (loaded for the Settings view). */
function folderFilesNote(sourceFolder) {
    const minutes = settingValues().folderScanIntervalMinutes;
    const base = `Files are read from the server folder ${sourceFolder || "of this collection"}. Add, change or remove them in that folder; `;
    if (minutes === 0) return `${base}re-index to pick up changes.`;
    if (Number.isFinite(minutes)) return `${base}changes are picked up every ${minutes === 1 ? "minute" : `${minutes} minutes`} and re-indexed automatically, or re-index at any time.`;
    return `${base}changes are picked up automatically (Settings > Housekeeping > Folder check interval).`;
}

/**
 * The status line of a server-folder collection: does the index match the folder? Built from the server's
 * `folderIndex` (absent for upload collections and older servers: no line). Returns { text, tone, reindex } or null;
 * `reindex` = offer a Re-index now button next to the line (not needed for a first index: the banner above has one).
 */
export function folderIndexStatus(folderIndex, fileCount = 1) {
    if (!folderIndex || typeof folderIndex !== "object") return null;
    const pending = folderIndex.pending || {};
    const pendingCount = ["added", "changed", "removed"].reduce((sum, key) => sum + (Array.isArray(pending[key]) ? pending[key].length : 0), 0);
    switch (folderIndex.status) {
        case "in_sync":
            return {
                tone: "ok",
                text: folderIndex.lastIndexedAt
                    ? `The index matches the folder (indexed ${formatDateTime(folderIndex.lastIndexedAt)}).`
                    : "The index matches the folder.",
            };
        case "changes_pending": {
            const parts = [pendingCount === 1 ? "1 change is not in the index yet." : `${formatCount(pendingCount)} changes are not in the index yet.`];
            const minutes = Number(folderIndex.checkIntervalMinutes);
            if (folderIndex.lastFinishedJob?.status === "failed") {
                parts.push("The last index job failed; the folder check retries when files change again, or re-index now to try again.");
            } else if (minutes === 0) {
                parts.push("Automatic checks are off; re-index now to update the index.");
            } else if (Number.isFinite(minutes) && minutes > 0) {
                parts.push(`The folder check picks them up within ${minutes === 1 ? "1 minute" : `${minutes} minutes`}, or re-index now to update the index at once.`);
            } else {
                parts.push("Re-index now to update the index.");
            }
            return { tone: "warn", text: parts.join(" "), reindex: true };
        }
        case "indexing":
            return { tone: "info", text: folderIndex.activeJob?.status === "queued" ? "Waiting to index the folder." : "Indexing the folder now." };
        case "never_indexed":
            return fileCount > 0 ? { tone: "warn", text: "Not indexed yet. Click Re-index now to index the folder." } : null;
        case "unknown":
            return { tone: "quiet", text: "Re-index once to see whether the index matches the folder.", reindex: true };
        default:
            return null;
    }
}

const FOLDER_STATUS_TONES = {
    ok: "border-emerald-200 bg-emerald-50 text-emerald-800",
    warn: "border-amber-200 bg-amber-50 text-amber-800",
    info: "border-blue-200 bg-blue-50 text-blue-800",
    quiet: "border-slate-200 bg-slate-50 text-slate-600",
};

function renderFolderIndexStatus(folderIndex, fileCount) {
    const status = folderIndexStatus(folderIndex, fileCount);
    if (!status) return;
    const box = createEl("div", `mb-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3 text-xs ${FOLDER_STATUS_TONES[status.tone] || FOLDER_STATUS_TONES.quiet}`);
    box.appendChild(createEl("p", "min-w-0 flex-1", status.text));
    if (status.reindex) {
        const canReindex = canAdminAction("reindexCollection");
        const button = createButton(
            "Re-index now",
            "shrink-0 bg-indigo-600 hover:bg-indigo-700 text-white px-3 py-1.5 rounded-lg text-xs font-bold transition-all shadow-xs disabled:opacity-50 disabled:cursor-not-allowed",
            // Reload the list afterwards, so the line shows the job at once instead of at the next refresh.
            () => reindexCollection().then(() => loadCollectionFiles({ quiet: true })),
            canReindex ? {} : { title: "Your role cannot re-index collections." },
        );
        button.disabled = !canReindex;
        box.appendChild(button);
    }
    elements.filesList.appendChild(box);
}

export function renderCollectionFiles() {
    if (!elements.tabFiles) return;
    // Drawn before anything else: this function returns early for a collection with no documents yet and for one
    // still loading, and the upload report has to disappear or stay in those cases too. The panel is a sibling
    // of the file list, not a child of it, so clearing the list does not touch it.
    renderUploadProgress();
    const files = state.files || {};
    const data = files.data;
    const canManage = canAdminAction("manageDocuments");
    clearNode(elements.filesList);
    clearNode(elements.filesRejected);
    elements.filesRejected.classList.add("hidden");

    if (!data) {
        elements.filesIntro.textContent = files.loading
            ? (files.slow ? `Loading documents... ${SLOW_SERVER_TEXT}` : "Loading documents...")
            : files.error ? "The documents could not be loaded." : "";
        elements.filesDropZone.classList.add("hidden");
        elements.filesChangedBanner.classList.add("hidden");
        return;
    }

    // A collection that reads a server folder is read-only here: its files change in that folder.
    const sourceFolder = data.sourceFolder || state.selectedCollection?.sourceFolder || "";
    const writable = data.writable !== false && !sourceFolder;
    elements.filesIntro.textContent = writable
        ? "Documents of this collection. Uploading a file with an existing name replaces it. Re-index after changes to make them searchable."
        : folderFilesNote(sourceFolder);

    elements.filesDropZone.classList.toggle("hidden", !canManage || !writable);
    elements.filesDropZone.classList.toggle("opacity-50", Boolean(files.uploading));
    elements.filesDropZone.classList.toggle("pointer-events-none", Boolean(files.uploading));
    elements.filesDropHint.textContent = describeUploadLimits();

    const indexState = data.indexState || state.selectedCollection?.indexState;
    const fileCount = Array.isArray(data.files) ? data.files.length : 0;
    const needsIndex = fileCount > 0 && (indexState?.documentsChanged || indexState?.status === "no_active_index");
    elements.filesChangedBanner.classList.toggle("hidden", !needsIndex);
    if (needsIndex) {
        elements.filesChangedText.textContent = indexState?.status === "no_active_index"
            ? "These documents are not indexed yet. Re-index to make them searchable."
            : "Documents changed since the last index. Re-index to search the current documents.";
        const canReindex = canAdminAction("reindexCollection");
        elements.btnFilesReindex.disabled = !canReindex;
        elements.btnFilesReindex.classList.toggle("opacity-50", !canReindex);
        if (!canReindex) elements.btnFilesReindex.title = "Your role cannot re-index collections.";
        else elements.btnFilesReindex.removeAttribute("title");
    }

    if (files.rejected?.length) {
        elements.filesRejected.classList.remove("hidden");
        elements.filesRejected.appendChild(createEl("p", "font-semibold mb-1", "Not uploaded:"));
        const list = createEl("ul", "list-disc pl-4 space-y-1");
        files.rejected.forEach((item) => list.appendChild(createEl("li", "", `${item.name}: ${item.reason}`)));
        elements.filesRejected.appendChild(list);
    }

    // Only a folder collection has this (the server omits it for uploads).
    const folderIndex = !writable ? data.folderIndex : null;
    renderFolderIndexStatus(folderIndex, fileCount);
    const pendingOf = (key) => (Array.isArray(folderIndex?.pending?.[key]) ? folderIndex.pending[key].filter((name) => typeof name === "string") : []);
    const pendingAdded = new Set(pendingOf("added"));
    const pendingChanged = new Set(pendingOf("changed"));
    const pendingRemoved = pendingOf("removed");

    if (fileCount === 0) {
        elements.filesList.appendChild(createEl(
            "p",
            "text-sm text-slate-500 italic",
            !writable ? "No files were found in this folder."
                : canManage ? "No documents yet. Drop files above to upload them." : "No documents yet.",
        ));
        if (pendingRemoved.length > 0) {
            elements.filesList.appendChild(createEl("p", "mt-3 text-xs text-slate-600", `Removed from the folder, still in the index: ${pendingRemoved.join(", ")}`));
        }
        return;
    }

    elements.filesList.appendChild(createEl("p", "text-xs text-slate-500", `${formatCount(fileCount)} files · ${formatBytes(data.totalBytes)}`));

    // Files this collection cannot search because its OCR is off. What a file needs is the documents API's answer
    // (the job that read it, or its type); nothing here works it out, and an unknown answer stays unmarked.
    const unreadable = state.selectedCollection?.ocr === true ? [] : data.files.filter(needsOcr);
    if (unreadable.length > 0) {
        elements.filesList.appendChild(createEl("p", "text-xs text-amber-700",
            `${formatCount(unreadable.length)} ${unreadable.length === 1 ? "file cannot" : "files cannot"} be searched while OCR is off. `
            + "Turn OCR on in this collection's Settings, then re-index."));
    }

    const wrapper = createEl("div", "overflow-x-auto rounded-lg border border-slate-200");
    const table = createEl("table", "w-full text-sm");
    const head = createEl("thead", "bg-slate-50 text-xs uppercase text-slate-500");
    const headRow = createEl("tr");
    ["Name", "Size", "Modified", ""].forEach((label) => headRow.appendChild(createEl("th", "px-3 py-2 text-left font-semibold", label)));
    head.appendChild(headRow);
    table.appendChild(head);
    const body = createEl("tbody", "divide-y divide-slate-100");
    data.files.forEach((file) => {
        const row = createEl("tr", "hover:bg-slate-50");
        // A document taken out of search keeps its place in the listing: the dimming sits on the
        // row's text cells and not on the row, because opacity on the row would dim the row's own
        // buttons (Open, Back in search, Delete) as well, and those stay fully readable in both
        // screens. Deliberate state, not a failure, so slate rather than the amber of "not
        // searchable yet"; the switch never hides a document from the people who manage it.
        const dimmed = file.includeInSearch === false ? " opacity-60" : "";
        const nameCell = createEl("td", `px-3 py-2 text-slate-800 break-all${dimmed}`);
        appendText(nameCell, file.name);
        if (!file.supported) nameCell.appendChild(createEl("span", "ml-2 text-xs text-amber-600", "(not indexed)"));
        if (unreadable.includes(file)) {
            // Amber like the other "not searchable yet" marks (the summary line above, "(not indexed)",
            // "Not indexed yet"): a setting to turn on, not a failure, which is what rose is for here.
            const badge = createBadge("Needs OCR", "ml-2 bg-amber-100 text-amber-700");
            badge.title = "No text of its own: turn OCR on in this collection's Settings to read it.";
            nameCell.appendChild(badge);
        }
        if (pendingAdded.has(file.name)) nameCell.appendChild(createBadge("Not indexed yet", "ml-2 bg-amber-100 text-amber-700"));
        else if (pendingChanged.has(file.name)) nameCell.appendChild(createBadge("Changed since indexing", "ml-2 bg-sky-100 text-sky-700"));
        if (file.includeInSearch === false) {
            const outOfSearch = createBadge("Out of search", "ml-2 bg-slate-200 text-slate-600");
            outOfSearch.title = "Its passages are out of the index and index jobs skip it. Use Back in search to read it back in.";
            nameCell.appendChild(outOfSearch);
        }
        row.appendChild(nameCell);
        row.appendChild(createEl("td", `px-3 py-2 text-slate-500 whitespace-nowrap${dimmed}`, formatBytes(file.sizeBytes)));
        row.appendChild(createEl("td", `px-3 py-2 text-slate-500 whitespace-nowrap${dimmed}`, formatDateTime(file.modifiedAt)));
        const actionCell = createEl("td", "px-3 py-2 text-right whitespace-nowrap");
        // Open: the document itself in a new browser tab (the route streams the file with its own security
        // headers — inline for PDF/PNG/JPEG/TXT/MD, a download for everything else). Every role that may
        // list the files may open them, so the link has no capability gate of its own, like the tab itself.
        const openLink = createEl("a", "text-indigo-600 hover:text-indigo-800 text-xs font-bold whitespace-nowrap", "Open");
        openLink.href = adminCollectionFileContentUrl(data.collectionId, file.name);
        openLink.target = "_blank";
        openLink.rel = "noopener noreferrer";
        openLink.title = `Open ${file.name} in a new tab`;
        actionCell.appendChild(openLink);
        if (canManage) {
            // The includeInSearch switch is the one document mutation that is not a write to the files, so a
            // server-folder collection — read-only otherwise — offers it too.
            // The desired state is the opposite of what the document is: the hidden one is read back in (true),
            // the visible one is taken out (false) — which is exactly the hidden flag itself.
            const isOutOfSearch = file.includeInSearch === false;
            actionCell.appendChild(createButton(
                isOutOfSearch ? "Back in search" : "Out of search",
                "ml-2 text-slate-500 hover:text-slate-700 text-xs font-bold",
                () => patchDocumentIncludeInSearch(file.name, isOutOfSearch),
                { title: isOutOfSearch ? `Read ${file.name} back into search` : `Take ${file.name} out of search without deleting it` },
            ));
        }
        if (canManage && writable) {
            actionCell.appendChild(createButton(
                "Delete",
                "ml-2 text-red-500 hover:text-red-700 text-xs font-bold",
                () => deleteCollectionDocument(file.name),
                { title: `Delete ${file.name}` },
            ));
        }
        row.appendChild(actionCell);
        body.appendChild(row);
    });
    table.appendChild(body);
    wrapper.appendChild(table);
    elements.filesList.appendChild(wrapper);
    if (pendingRemoved.length > 0) {
        elements.filesList.appendChild(createEl("p", "mt-3 text-xs text-slate-600", `Removed from the folder, still in the index: ${pendingRemoved.join(", ")}`));
    }
}

/** A progress bar: a track with a colored fill at the given width (0 to 100). */
function createProgressBar(percent, fillClass) {
    const track = createEl("div", "h-2 overflow-hidden rounded-full bg-slate-200");
    const fill = createEl("div", `h-full rounded-full transition-all duration-150 ${fillClass}`);
    fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
    track.appendChild(fill);
    return track;
}

/** The fill color of a file's bar: indigo while sending, green when done, red when refused or failed. */
function uploadBarClass(status) {
    if (status === "done") return "bg-emerald-500";
    if (status === "rejected" || status === "failed") return "bg-rose-500";
    if (status === "skipped") return "bg-slate-400";
    if (status === "pending") return "bg-slate-300";
    return "bg-indigo-600";
}

/** The color of a file's status text, matching its bar. */
function uploadStatusClass(status) {
    if (status === "done") return "text-emerald-700";
    if (status === "rejected" || status === "failed") return "text-rose-700";
    if (status === "uploading") return "text-slate-600";
    return "text-slate-500";
}

function uploadStatusText(entry, percent) {
    if (entry.status === "uploading") return `${percent}% · ${formatBytes(entry.loaded)} of ${formatBytes(entry.total)}`;
    if (entry.status === "done") return "Done";
    if (entry.status === "pending") return "Waiting";
    if (entry.status === "skipped") return "Not uploaded";
    return entry.reason || "Not uploaded";
}

/** The upload progress: one bar for the whole upload and, for more than one file, one bar per file. */
export function renderUploadProgress() {
    const panel = elements.filesUploadProgress;
    if (!panel) return;
    const entries = state.files.upload?.entries;
    if (!entries || entries.length === 0) {
        panel.classList.add("hidden");
        clearNode(panel);
        return;
    }
    panel.classList.remove("hidden");
    clearNode(panel);

    const totalBytes = entries.reduce((sum, entry) => sum + entry.total, 0);
    const loadedBytes = entries.reduce((sum, entry) => sum + (entry.status === "done" ? entry.total : entry.loaded), 0);
    const totalPercent = totalBytes > 0 ? Math.floor((loadedBytes / totalBytes) * 100) : 0;
    const finished = entries.filter((entry) => entry.status !== "pending" && entry.status !== "uploading").length;

    const header = createEl("div", "flex items-center justify-between text-xs");
    appendChildren(header, [
        createEl("span", "font-semibold text-slate-700", `Uploading documents: ${finished} of ${entries.length} files`),
        createEl("span", "text-slate-500", `${formatBytes(loadedBytes)} of ${formatBytes(totalBytes)} · ${totalPercent}%`),
    ]);
    const total = createEl("div", "space-y-1");
    appendChildren(total, [header, createProgressBar(totalPercent, "bg-indigo-600")]);
    panel.appendChild(total);

    if (entries.length > 1) {
        const list = createEl("ul", "mt-3 max-h-56 space-y-2 overflow-y-auto");
        for (const entry of entries) {
            const percent = entry.total > 0 ? Math.floor((entry.loaded / entry.total) * 100) : 0;
            const row = createEl("div", "flex items-center justify-between gap-2 text-xs");
            const name = createEl("span", "truncate text-slate-700", entry.file.name);
            name.title = entry.file.name;
            appendChildren(row, [
                name,
                createEl("span", `shrink-0 ${uploadStatusClass(entry.status)}`, uploadStatusText(entry, percent)),
            ]);
            const item = createEl("li", "space-y-1");
            appendChildren(item, [row, createProgressBar(percent, uploadBarClass(entry.status))]);
            list.appendChild(item);
        }
        panel.appendChild(list);
    }
}

let uploadProgressFrameRequested = false;

/** Progress events arrive many times a second; one redraw per animation frame is plenty. */
function scheduleUploadProgressRender() {
    if (uploadProgressFrameRequested) return;
    uploadProgressFrameRequested = true;
    requestAnimationFrame(() => {
        uploadProgressFrameRequested = false;
        renderUploadProgress();
    });
}

export async function refreshSelectedCollectionAfterFileChange() {
    const id = state.selectedCollection?.id;
    if (!id) return;
    try {
        const detail = await loadAdminCollectionDetail(id);
        if (state.selectedCollection?.id === id) {
            state.selectedCollection = mergeCollectionIntoState(detail);
            renderCollectionIndexStateBanner();
        }
    } catch (error) {
        console.warn("Failed to refresh the collection after a document change", error);
    }
    await loadCollectionFiles({ quiet: true });
}

export async function uploadCollectionDocuments(fileList) {
    const collection = state.selectedCollection;
    const files = Array.from(fileList || []);
    if (!collection || files.length === 0) return;
    if (!canAdminAction("manageDocuments")) {
        showToast("Your role cannot upload documents.", "error");
        return;
    }
    // One upload at a time in this tab: a second one while a batch is running would mix the two reports. This
    // is also what keeps an upload of the collection open from being started twice: showUploadOf() set the flag
    // when the tab came back to it. An upload of another collection does not block one here.
    if (state.files.uploading) return;
    const entries = files.map((file) => ({ file, status: "pending", loaded: 0, total: file.size }));
    // The name the toast uses when this tab is gone: the collection these files were picked for, which is not
    // the one open when the upload ends. It is taken now, while the selection is still the one that picked them.
    const upload = { collectionId: collection.id, collectionName: collection.displayName || collection.id, entries, stopped: false };
    // These files replace what this collection's tab showed before: a report of an earlier upload is not shown
    // again once the user has moved on to a new one. (An upload of the collection still sending cannot be here,
    // the guard above refuses it.)
    for (const earlier of uploads) {
        if (earlier.collectionId === collection.id && earlier.done) uploads.delete(earlier);
    }
    uploads.add(upload);
    state.files.uploading = true;
    state.files.rejected = [];
    // Both limits are the server's, read from GET /v1/admin/server-info; the panel keeps no copy of them.
    // Until the server has answered (or if it could not) one file goes per request and the size check is off,
    // so the server's own answer says what the limits are instead of a number guessed here.
    const maxPerRequest = Number(state.serverInfo?.uploads?.maxFilesPerRequest);
    const maxBytes = Number(state.serverInfo?.uploads?.maxFileSizeBytes);
    state.files.upload = { entries };
    renderCollectionFiles();
    let report = null;
    try {
        report = await runUpload({
            entries,
            maxPerRequest,
            maxBytes,
            formatSize: formatBytes,
            stopped: () => upload.stopped,
            // A collection switch took the tab away: the upload goes on, but nothing of it is drawn any more.
            onBatch: () => {
                if (uploadIsOnScreen(upload)) renderUploadProgress();
            },
            send: (batch) => {
                const form = new FormData();
                for (const entry of batch) form.append("files", entry.file, entry.file.name);
                return adminUploadRequest(adminCollectionFilesUrl(upload.collectionId), form, {
                    onProgress: (loaded, total) => {
                        applyRequestProgress(batch, loaded, total);
                        scheduleUploadProgressRender();
                    },
                });
            },
        });
        if (uploadIsOnScreen(upload)) {
            // Reported where the server's refusals are, so the list and the toast count every file that did not go up.
            state.files.rejected.push(...report.rejected, ...report.notSent);
            if (report.error) showErrorToast(report.error, "Upload failed");
            if (report.uploaded.length > 0) {
                showToast(report.uploaded.length === 1 ? "Uploaded 1 document. Re-index to make it searchable." : `Uploaded ${report.uploaded.length} documents. Re-index to make them searchable.`, "success");
            }
            if (state.files.rejected.length > 0) {
                showToast(`${state.files.rejected.length} file(s) were not uploaded. See the Documents tab.`, "error");
            }
        } else if (!upload.stopped) {
            // A collection switch took the tab away, and nothing of this upload is on screen, so the toast is the
            // whole report: it names the collection the files went to and what became of each of them.
            const errorText = report.error ? normalizeError(report.error).message : "";
            showToast(uploadFinishedMessage(upload.collectionName, report, errorText), report.error || report.uploaded.length === 0 ? "error" : "success");
        }
        // Stopped means the session ended: the report would land over the login screen, so it is not shown.
    } finally {
        endUpload(upload, report);
        await finishUploadOnScreen(upload);
    }
}

/**
 * The upload has ended. It stays with the collection only while it has something to show there: the report of
 * the files that did not go in, which the "Not uploaded" list gives with their reasons and a toast that has
 * gone away does not. A clean upload is dropped — its documents are in the list — and so is a stopped one
 * (sign-out): the session is over and its reports go with it.
 */
function endUpload(upload, report) {
    upload.done = true;
    upload.report = report;
    if (!report || upload.stopped || uploadReportComplete(upload.entries)) uploads.delete(upload);
}

/**
 * Ends the upload in the tab that shows it: the drop zone is usable again and a clean report hands over to the
 * document list. An upload left behind by a collection switch or by a sign-out is not in that tab any more, so
 * it says nothing about the one that is open now; the collection it belongs to finds it again through
 * showUploadOf(), while its upload is running or its report is one worth keeping.
 */
async function finishUploadOnScreen(upload) {
    if (!uploadIsOnScreen(upload)) return;
    state.files.uploading = false;
    setFilesUploadStatus("");
    // A clean upload hands over to the document list; a report of refused or unsent files stays until the next upload.
    if (uploadReportComplete(upload.entries)) state.files.upload = null;
    await refreshSelectedCollectionAfterFileChange();
    renderCollectionFiles();
}

export async function deleteCollectionDocument(fileName) {
    const collection = state.selectedCollection;
    if (!collection) return;
    if (!canAdminAction("manageDocuments")) {
        showToast("Your role cannot delete documents.", "error");
        return;
    }
    const confirmed = await confirmDialog({
        title: `Delete "${fileName}"?`,
        message: "The file is removed from the server and its passages are removed from search at once.",
        confirmLabel: "Delete file",
        danger: true,
    });
    if (!confirmed) return;
    try {
        await adminMutationRequest(adminCollectionFilesUrl(collection.id, fileName), { method: "DELETE" });
        showToast(`Deleted ${fileName}. It no longer appears in search results.`, "success");
    } catch (error) {
        showErrorToast(error, "Delete failed");
    } finally {
        await refreshSelectedCollectionAfterFileChange();
    }
}

/**
 * Takes one document out of search or reads it back in (PATCH .../files/:fileName, the includeInSearch switch).
 * Hiding removes its passages from the index at once while the file stays in the collection; showing it again
 * starts the re-index that reads it back (the server answers with the job). Nothing here is written to the files,
 * which is why a server-folder collection offers the switch too.
 */
export async function patchDocumentIncludeInSearch(fileName, includeInSearch) {
    const collection = state.selectedCollection;
    if (!collection) return;
    if (!canAdminAction("manageDocuments")) {
        showToast("Your role cannot change documents.", "error");
        return;
    }
    const confirmed = await confirmDialog(
        includeInSearch
            ? {
                title: `Read "${fileName}" back into search?`,
                message: "A re-index starts that reads the document back in; it answers questions again when the job finishes.",
                confirmLabel: "Back in search",
            }
            : {
                title: `Take "${fileName}" out of search?`,
                message: "Its passages leave the index at once and no re-index brings them back, but the file itself stays in the collection. Use Back in search to read it in again.",
                confirmLabel: "Out of search",
            },
    );
    if (!confirmed) return;
    try {
        const answer = await adminMutationRequest(adminCollectionFilesUrl(collection.id, fileName), {
            method: "PATCH",
            body: JSON.stringify({ includeInSearch }),
        });
        if (includeInSearch) {
            // The job that reads the document back in is followed like one started by hand, so its progress
            // and its end show in the collection's banner.
            if (answer?.reindexJob) watchJob({ ...answer.reindexJob, collectionId: collection.id }, collection.displayName);
            showToast(
                answer?.reindexJob
                    ? `${fileName} is being read back into search (job ${answer.reindexJob.id}).`
                    : `${fileName} is in search again once it is indexed.`,
                "success",
            );
        } else {
            showToast(`${fileName} is out of search. The file itself stayed in the collection.`, "success");
        }
    } catch (error) {
        showErrorToast(error, "The switch failed");
    } finally {
        await refreshSelectedCollectionAfterFileChange();
    }
}

export function bindDocumentsTabEvents() {
    const zone = elements.filesDropZone;
    if (zone) {
        ["dragenter", "dragover"].forEach((type) => zone.addEventListener(type, (event) => {
            event.preventDefault();
            zone.classList.add("border-indigo-500", "bg-indigo-50");
        }));
        ["dragleave", "drop"].forEach((type) => zone.addEventListener(type, () => {
            zone.classList.remove("border-indigo-500", "bg-indigo-50");
        }));
        zone.addEventListener("drop", (event) => {
            event.preventDefault();
            uploadCollectionDocuments(event.dataTransfer?.files);
        });
    }
    elements.filesInput?.addEventListener("change", (event) => {
        const input = event.target;
        uploadCollectionDocuments(input.files).finally(() => {
            input.value = "";
        });
    });
    elements.btnFilesReindex?.addEventListener("click", () => reindexCollection());
}
